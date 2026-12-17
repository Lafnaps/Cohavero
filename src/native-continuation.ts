import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createZstdDecompress} from 'node:zlib';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import type {Conversation,Profile} from './types.ts';

type Snapshot={file:string;copy:string;sha256:string;bytes:number;stamp:string;rawHash:string;original?:string};
export type NativeBranchChoice={strategy:'existing_target'|'current_source';fingerprint:string};
type Options={assertCurrent:()=>void|Promise<void>;branchChoice?:NativeBranchChoice;assertSessionsIdle?:(ids:string[])=>void;contextFingerprint?:string};
const digest=(v:string)=>createHash('sha256').update(v).digest('hex');
const fail=(message:string,code='NATIVE_BRANCH_CONFLICT')=>Object.assign(Error(message),{status:409,code});
const stamp=(file:string)=>{const s=fs.statSync(file,{bigint:true});return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');};
function safePath(root:string,file:string) {
  const rel=path.relative(path.resolve(root),path.resolve(file));
  if(rel.startsWith('..')||path.isAbsolute(rel))throw fail('Native path escapes its profile');
  let p=path.resolve(root);
  for(const part of ['',...rel.split(path.sep)]){p=path.join(p,part);if(fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink())throw fail('Linked native path is not writable');}
}
function files(root:string):string[] {
  if(!fs.existsSync(root))return [];
  if(fs.lstatSync(root).isSymbolicLink())throw fail('Linked native tree is not writable');
  return fs.readdirSync(root,{withFileTypes:true}).flatMap(e=>{
    const p=path.join(root,e.name);if(e.isSymbolicLink())throw fail('Linked native tree is not writable');
    return e.isDirectory()?files(p):[p];
  });
}
const matches=(p:Profile,file:string,id:string)=>p.engine==='codex'
  ?path.basename(file).endsWith('-'+id+'.jsonl')||path.basename(file).endsWith('-'+id+'.jsonl.zst')
  :path.basename(file)===id+'.jsonl';
async function rawHash(file:string,guard:Options['assertCurrent']) {
  const h=createHash('sha256');for await(const chunk of fs.createReadStream(file,{highWaterMark:256*1024})){h.update(chunk);await guard();}
  return h.digest('hex');
}
async function snapshot(file:string,copy:string,guard:Options['assertCurrent']):Promise<Snapshot> {
  const before=stamp(file),raw=await rawHash(file,guard),h=createHash('sha256');let bytes=0;
  const stream=fs.createReadStream(file,{highWaterMark:256*1024});
  const input=file.endsWith('.zst')?stream.pipe(createZstdDecompress()):stream;
  const fd=fs.openSync(copy,'wx');
  try {for await(const chunk of input){fs.writeSync(fd,chunk);h.update(chunk);bytes+=chunk.length;await guard();}fs.fsyncSync(fd);}
  finally {stream.destroy();input.destroy();fs.closeSync(fd);}
  if(stamp(file)!==before||await rawHash(file,guard)!==raw)throw fail('Native history changed while reading','NATIVE_HISTORY_CHANGED');
  return {file,copy,sha256:h.digest('hex'),bytes,stamp:before,rawHash:raw};
}
async function unchanged(s:Snapshot,guard:Options['assertCurrent']) {
  if(!fs.existsSync(s.file)||stamp(s.file)!==s.stamp||await rawHash(s.file,guard)!==s.rawHash)
    throw fail('Native history changed before publication','NATIVE_HISTORY_CHANGED');
}
async function prefix(short:Snapshot,long:Snapshot,guard:Options['assertCurrent']) {
  if(short.bytes>long.bytes)return false;
  const a=fs.openSync(short.copy,'r'),b=fs.openSync(long.copy,'r'),x=Buffer.alloc(256*1024),y=Buffer.alloc(x.length);
  try {let offset=0;while(offset<short.bytes){const n=Math.min(x.length,short.bytes-offset);
    if(fs.readSync(a,x,0,n,offset)!==n||fs.readSync(b,y,0,n,offset)!==n||!x.subarray(0,n).equals(y.subarray(0,n)))return false;
    offset+=n;await yieldTurn();await guard();}return true;
  } finally {fs.closeSync(a);fs.closeSync(b);}
}
function header(file:string) {
  const fd=fs.openSync(file,'r'),b=Buffer.alloc(128*1024);let n;
  try {n=fs.readSync(fd,b);}finally {fs.closeSync(fd);}
  const end=b.subarray(0,n).indexOf(10);if(end<0)throw fail('Native header is incomplete');
  try{return JSON.parse(b.subarray(0,end).toString('utf8'));}catch{throw fail('Native header is invalid');}
}
async function discoverHeader(file:string,guard:Options['assertCurrent']) {
  if(!file.endsWith('.zst'))return header(file);
  const raw=fs.createReadStream(file),input=raw.pipe(createZstdDecompress());let head=Buffer.alloc(0);
  try {for await(const chunk of input){await guard();head=Buffer.concat([head,chunk]);const end=head.indexOf(10);
    if(end>=0)return JSON.parse(head.subarray(0,end).toString('utf8'));
    if(head.length>128*1024)throw fail('Native header is too large');}
  }finally{raw.destroy();input.destroy();}
  throw fail('Native header is incomplete');
}
function checkIdentity(s:Snapshot,engine:string,id:string) {
  const h=header(s.copy);
  if(engine==='codex'?h.type!=='session_meta'||h.payload?.id!==id:h.sessionId!==id)
    throw fail('Native history belongs to another session','NATIVE_IDENTITY_CONFLICT');
  // Only complete records can be a prefix of the next writable branch.
  const fd=fs.openSync(s.copy,'r'),last=Buffer.alloc(1);
  try {if(!s.bytes||fs.readSync(fd,last,0,1,s.bytes-1)!==1||last[0]!==10)throw fail('Native history has an incomplete last record');}
  finally {fs.closeSync(fd);}
}

/** Explicit account selection, with bounded memory and complete comparisons.
 * A divergent destination is never replaced. Its fingerprint permits the user
 * to select that existing branch, preserving both originals and their backups.
 * The caller owns native writer admission and keeps its entity lease until Store commit.
 */
async function continuation(c:Conversation,source:Profile,target:Profile,work:string,options:Options,inspectionOnly=false) {
  if(!c.nativeId||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(c.nativeId)||
    source.engine!==c.engine||target.engine!==c.engine||c.engine==='gemini'||source.id===target.id||
    path.resolve(source.path).toLowerCase()===path.resolve(target.path).toLowerCase())
    throw fail('Native account binding is unsupported');
  const guard=options.assertCurrent;await guard();
  const tree=(p:Profile)=>path.join(p.path,p.engine==='codex'?'sessions':'projects');
  safePath(source.path,tree(source));safePath(target.path,tree(target));
  const sourceFiles=files(tree(source)),targetFiles=files(tree(target));
  const rootSources=sourceFiles.filter(f=>matches(source,f,c.nativeId!));
  // A plain source plus its older compressed archive has a single writable root.
  const plain=rootSources.filter(f=>!f.endsWith('.zst'));
  const rootSource=plain.length===1?plain[0]:rootSources.length===1?rootSources[0]:undefined;
  if(!rootSource||plain.length>1)throw fail('Native source missing or ambiguous');
  const evidence=path.join(work,'profile-transfers',randomUUID());fs.mkdirSync(evidence,{recursive:true});
  let serial=0;const snaps:Snapshot[]=[];
  const take=async(file:string)=>{safePath(file.startsWith(source.path)?source.path:target.path,file);
    const s=await snapshot(file,path.join(evidence,String(++serial)+'.jsonl'),guard);snaps.push(s);return s;};
  const src=await take(rootSource);checkIdentity(src,c.engine,c.nativeId);
  const items:Array<{id:string;source:Snapshot;targets:Snapshot[];destination:string;sidecar?:boolean}>=[];
  const add=async(id:string,s:Snapshot,sidecar=false)=>{
    const sideDestination=sidecar?path.join(items[0].destination.slice(0,-6),path.relative(rootSource.slice(0,-6),s.file)):undefined;
    const candidates=sidecar?targetFiles.filter(f=>f===sideDestination):
      targetFiles.filter(f=>matches(target,f,id));
    const bases=new Set(candidates.map(f=>f.replace(/\.zst$/,'')));
    if(bases.size>1)throw fail('Native destination is ambiguous');
    const targets=[];for(const file of candidates){const t=await take(file);if(!sidecar)checkIdentity(t,c.engine,id);targets.push(t);}
    const destination=sideDestination||candidates[0]?.replace(/\.zst$/,'')||path.join(target.path,path.relative(source.path,s.file).replace(/\.zst$/,''));
    safePath(target.path,destination);items.push({id,source:s,targets,destination,sidecar});
  };
  await add(c.nativeId,src);
  if(c.engine==='codex') {
    const family=new Set([c.nativeId]),candidates:Array<{id:string;parent:string;file:string}>=[];
    // Read headers of ordinary descendants only; compressed descendants are also
    // snapshotted so a child cannot silently disappear from the continuation.
    for(const file of sourceFiles.filter(f=>/\.jsonl(?:\.zst)?$/.test(f)&&!rootSources.includes(f))) {
      let h:any;
      try{h=await discoverHeader(file,guard);}catch(error){await guard();continue;}
      const p=h.payload,parent=p?.parent_thread_id||p?.source?.subagent?.thread_spawn?.parent_thread_id;
      if(h.type==='session_meta'&&parent)candidates.push({id:p.id,parent,file});
    }
    let changed=true;while(changed){changed=false;for(const child of candidates)if(family.has(child.parent)&&!family.has(child.id)){family.add(child.id);changed=true;}}
    for(const id of [...family].filter(id=>id!==c.nativeId)) {
      const choices=candidates.filter(x=>x.id===id),plain=choices.filter(x=>!x.file.endsWith('.zst'));
      const child=plain.length===1?plain[0]:choices.length===1?choices[0]:undefined;
      if(!child)throw fail('Native descendant is ambiguous');
      const s=await take(child.file);checkIdentity(s,c.engine,child.id);await add(child.id,s);
    }
  } else {
    const side=rootSource.slice(0,-6);
    for(const file of files(side))await add(path.relative(side,file),await take(file),true);
  }
  // Independent target descendants and sidecars belong to the preserved target
  // branch too. Include them in the fingerprint and quarantine, never mix them
  // into a source continuation merely because their IDs were absent in source.
  const extraTargets:Snapshot[]=[],targetFamily=new Set([c.nativeId]);
  const covered=new Set(items.flatMap(i=>i.targets.map(s=>s.file)));
  if(c.engine==='codex') {
    const candidates:Array<{file:string;id:string;parent:string}>=[];
    for(const file of targetFiles.filter(f=>/\.jsonl(?:\.zst)?$/.test(f))) {
      let h:any;try{h=await discoverHeader(file,guard);}catch{await guard();continue;}
      const p=h.payload,parent=p?.parent_thread_id||p?.source?.subagent?.thread_spawn?.parent_thread_id;
      if(h.type==='session_meta'&&parent)candidates.push({file,id:p.id,parent});
    }
    let changed=true;while(changed){changed=false;for(const child of candidates)if(targetFamily.has(child.parent)&&!targetFamily.has(child.id)){targetFamily.add(child.id);changed=true;}}
    for(const child of candidates.filter(x=>targetFamily.has(x.id)&&!covered.has(x.file))){const s=await take(child.file);checkIdentity(s,c.engine,child.id);extraTargets.push(s);}
  } else for(const file of files(items[0].destination.slice(0,-6)).filter(f=>!covered.has(f)))extraTargets.push(await take(file));
  const sessionIds=[...new Set([...items.filter(i=>!i.sidecar).map(i=>i.id),...targetFamily])];
  options.assertSessionsIdle?.(sessionIds);
  let conflict=false;
  for(const item of items)for(const t of item.targets)if(!await prefix(t,item.source,guard))conflict=true;
  if(extraTargets.length)conflict=true;
  const fingerprint=digest(JSON.stringify([c.id,c.nativeId,source.id,target.id,options.contextFingerprint||null,items.map(i=>[i.id,i.source.sha256,i.targets.map(t=>[t.file,t.sha256])]),extraTargets.map(t=>[t.file,t.sha256])]));
  const selectTarget=options.branchChoice?.strategy==='existing_target'&&options.branchChoice.fingerprint===fingerprint;
  const selectSource=options.branchChoice?.strategy==='current_source'&&options.branchChoice.fingerprint===fingerprint;
  // Explicit target continuation is only offered when the complete target family
  // already exists. It cannot combine divergent root/child/asset branches.
  const targetAvailable=items.every(i=>i.targets.length>0)&&items.every(i=>i.targets.filter(t=>!t.file.endsWith('.zst')).length<=1);
  if(options.branchChoice&&!selectTarget&&!selectSource)throw fail('Native branch selection is stale','NATIVE_HISTORY_CHANGED');
  if(conflict&&!selectTarget&&!selectSource || selectTarget&&!targetAvailable)throw Object.assign(fail('Histories diverge or the selected account contains a newer tail. Choose either the current branch (preserving the account branch) or continue the existing account branch.'),
    {continuation:targetAvailable?{strategy:'existing_target',fingerprint,profile:target.id,sessionId:c.nativeId}:null,
      continuations:[{strategy:'current_source',fingerprint,profile:target.id,sessionId:c.nativeId},
        ...(targetAvailable?[{strategy:'existing_target',fingerprint,profile:target.id,sessionId:c.nativeId}]:[])]});
  if(inspectionOnly){await guard();return;}
  for(const s of snaps)await unchanged(s,guard);
  await guard();
  // Re-enumerate after cooperative IO: a new root/child is a writer/identity race.
  if(JSON.stringify(files(tree(source)))!==JSON.stringify(sourceFiles)||JSON.stringify(files(tree(target)))!==JSON.stringify(targetFiles))
    throw fail('Native family changed before publication','NATIVE_HISTORY_CHANGED');
  const quarantined:Array<{original:string;retained:string;sha256:string}>=[];
  if(selectSource&&conflict) {
    const quarantine=path.join(target.path,'.cohavero-branches',path.basename(evidence));safePath(target.path,quarantine);
    const victims=[...new Set([...items.flatMap(i=>i.targets),...extraTargets])];
    // Persist intent before the first atomic rename. Even an interrupted partial
    // transaction has exact source copies and a location for each old target.
    const plan=victims.map(s=>({original:s.file,retained:path.join(quarantine,path.relative(target.path,s.file)),sha256:s.rawHash}));
    fs.writeFileSync(path.join(evidence,'quarantine-plan.json'),JSON.stringify({state:'prepared',fingerprint,plan},null,2),{flag:'wx'});
    for(let n=0;n<victims.length;n++) {
      const s=victims[n],entry=plan[n];await unchanged(s,guard);await guard();options.assertSessionsIdle?.(sessionIds);
      fs.mkdirSync(path.dirname(entry.retained),{recursive:true});
      if(fs.existsSync(entry.retained)||stamp(s.file)!==s.stamp)throw fail('Quarantine admission changed','NATIVE_HISTORY_CHANGED');
      fs.renameSync(s.file,entry.retained);s.original=s.file;s.file=entry.retained;s.stamp=stamp(s.file);quarantined.push(entry);
    }
    fs.writeFileSync(path.join(quarantine,'receipt.json'),JSON.stringify({state:'retained',fingerprint,source:source.id,target:target.id,sessionId:c.nativeId,files:quarantined},null,2),{flag:'wx'});
  }
  const written:string[]=[];
  // Root publication is the final barrier: no root can resume against a mixed
  // family if source assets/descendants fail partway through preparation.
  for(const item of [...items.slice(1),items[0]]) {
    const selected=selectTarget?(item.targets.find(t=>!t.file.endsWith('.zst'))||item.targets[0]):item.source;
    const existing=item.targets.find(t=>t.file===item.destination);
    if(existing?.sha256===selected.sha256)continue;
    await guard();options.assertSessionsIdle?.(sessionIds);
    // Stage beside the target; no destination mutation occurs before the final
    // fresh guard and stat checks. Backups in evidence are never removed.
    fs.mkdirSync(path.dirname(item.destination),{recursive:true});
    const tmp=item.destination+'.workspace-'+randomUUID();await fs.promises.copyFile(selected.copy,tmp,fs.constants.COPYFILE_EXCL);
    try {
      const fd=fs.openSync(tmp,'r+');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      await guard();
      for(const s of snaps)if(stamp(s.file)!==s.stamp)throw fail('Native writer changed a branch','NATIVE_HISTORY_CHANGED');
      if(!existing&&fs.existsSync(item.destination))throw fail('Native destination appeared','NATIVE_HISTORY_CHANGED');
      if(existing)fs.renameSync(tmp,item.destination);
      else {fs.linkSync(tmp,item.destination);fs.unlinkSync(tmp);} // exclusive promotion; never replace a newly appeared writer
      written.push(item.destination);
      // Updating an older destination was authorized by the proven prefix. Do
      // not mistake our own publication for an external writer on the next file.
      if(existing){existing.stamp=stamp(item.destination);existing.rawHash=selected.sha256;}
    }finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
  }
  // Codex refuses a writable plain file beside a different compressed archive.
  // Retain every target archive byte-for-byte outside the active sessions tree
  // before removing its old name. The source profile is never changed. This is
  // permitted only after prefix proof or an explicit existing-target selection.
  for(const item of items)for(const s of item.targets.filter(t=>t.file.endsWith('.zst')&&!t.original)) {
    const retained=path.join(evidence,'representations',String(++serial)+'-'+path.basename(s.file));
    fs.mkdirSync(path.dirname(retained),{recursive:true});
    await fs.promises.copyFile(s.file,retained,fs.constants.COPYFILE_EXCL);
    const fd=fs.openSync(retained,'r+');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    if(await rawHash(retained,guard)!==s.rawHash)throw fail('Archive retention failed','NATIVE_HISTORY_CHANGED');
    await unchanged(s,guard);await guard();
    if(stamp(s.file)!==s.stamp)throw fail('Archive changed before retention','NATIVE_HISTORY_CHANGED');
    fs.unlinkSync(s.file);s.original=s.file;s.file=retained;s.stamp=stamp(retained);
  }
  await guard();
  const selected=selectTarget?(items[0].targets.find(t=>!t.file.endsWith('.zst'))||items[0].targets[0]):src;
  const expectedFiles=snaps.map(s=>({file:s.file,sha256:s.rawHash}));
  for(const item of items)if(!expectedFiles.some(s=>s.file===item.destination))expectedFiles.push({file:item.destination,
    sha256:selectTarget?(item.targets.find(t=>!t.file.endsWith('.zst'))||item.targets[0]).sha256:item.source.sha256});
  const receipt={sessionId:c.nativeId,engine:c.engine,source:source.id,target:target.id,sourceFile:rootSource,
    destination:items[0].destination,sha256:selected.sha256,bytes:selected.bytes,mode:selectTarget?'existing_target':quarantined.length?'source_quarantine':'source_prefix',
    fingerprint,evidence,expectedFiles,quarantined,inventories:[tree(source),tree(target)].map(root=>({root,files:files(root)})),
    backups:snaps.map(s=>({original:s.original||s.file,snapshot:s.copy,sha256:s.sha256,bytes:s.bytes,...(s.original?{retainedRepresentation:s.file,rawSha256:s.rawHash}:{})})),
    descendants:items.slice(1).map(i=>({id:i.id,destination:i.destination})),written,at:new Date().toISOString()};
  fs.writeFileSync(path.join(evidence,'receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
  return receipt;
}

/** Read-only native preflight before closing the caller's own idle adapter.
 * A branch-choice dialog must not invalidate its own ownership controlRevision.
 */
export async function inspectNativeContinuation(c:Conversation,source:Profile,target:Profile,work:string,options:Options) {
  await continuation(c,source,target,work,options,true);
}
export async function prepareNativeContinuation(c:Conversation,source:Profile,target:Profile,work:string,options:Options) {
  const result=await continuation(c,source,target,work,options);
  if(!result)throw fail('Native preparation did not publish a receipt');
  return result;
}

/** The caller uses this after its last asynchronous lifecycle observation and
 * immediately before the synchronous Store transaction. No retry or overwrite.
 */
export async function verifyNativeContinuation(receipt:Awaited<ReturnType<typeof prepareNativeContinuation>>,guard:Options['assertCurrent']) {
  const stamps=receipt.expectedFiles.map(s=>({file:s.file,stamp:stamp(s.file)}));
  for(const s of receipt.expectedFiles)if(await rawHash(s.file,guard)!==s.sha256)throw fail('Prepared native branch changed','NATIVE_HISTORY_CHANGED');
  await guard();
  for(const s of stamps)if(stamp(s.file)!==s.stamp)throw fail('Prepared native branch is being written','NATIVE_HISTORY_CHANGED');
  for(const tree of receipt.inventories)if(JSON.stringify(files(tree.root))!==JSON.stringify(tree.files))throw fail('Prepared native family changed','NATIVE_HISTORY_CHANGED');
}
