import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import type {Config} from './config.ts';
import type {Conversation} from './types.ts';
import type {NativeBackupOptions} from './backup-local-native.ts';

type Binding={id:string;path:string;appDataDir:string};
const same=(a:any,b:Binding)=>a&&Object.keys(a).sort().join(',')==='appDataDir,id,path'&&a.id===b.id&&a.path===b.path&&a.appDataDir===b.appDataDir;
const sha=(file:string)=>new Promise<string>((resolve,reject)=>{const h=createHash('sha256'),r=fs.createReadStream(file);r.on('data',b=>h.update(b));r.on('error',reject);r.on('end',()=>resolve(h.digest('hex')));});
const captures=new WeakMap<object,Map<string,{sourceIdentity:string;source:string;sha256:string;bytes:number}>>();
const physical=(file:string)=>{const s=fs.lstatSync(file,{bigint:true});if(!s.isFile()||s.isSymbolicLink())throw Error('Gemini backup requires a regular exact DB');return `${s.dev}:${s.ino}:${s.birthtimeNs}`;};

/** Opaque original only, never a JSONL reader or an engine/profile migration. */
export async function backupGeminiNative(cfg:Config,c:Conversation,root:string,options:NativeBackupOptions={}) {
  const profileInventory=(cfg as Config&{geminiProfiles?:Binding[]}).geminiProfiles;
  const chat=c as Conversation&{profileBinding?:Binding;executionBinding?:{profileBinding?:Binding}};
  if(c.executionHostId||!c.nativeId||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(c.nativeId))throw Error('Exact local Gemini native UUID required');
  if(!profileInventory?.length)throw Error('Configured Gemini backup profiles required');
  const ids=new Set(),roots=new Set();let selected:Binding|undefined;
  for(const p of profileInventory){
    if(!/^\.gemini(?:-[A-Za-z0-9_-]+)?$/.test(p.id)||ids.has(p.id)||!path.isAbsolute(p.path)||!p.appDataDir||/[\\/:<>"|?*]/.test(p.appDataDir)||/[ .]$/.test(p.appDataDir))throw Error('Invalid Gemini backup profile');
    const real=fs.realpathSync(p.path),key=process.platform==='win32'?real.toLowerCase():real;
    if(!fs.statSync(real).isDirectory()||roots.has(key))throw Error('Aliased Gemini backup profiles');ids.add(p.id);roots.add(key);
    if(p.id===c.profile)selected={id:p.id,path:real,appDataDir:p.appDataDir};
  }
  const execution=chat.executionBinding;
  if(!selected||!same(chat.profileBinding,selected)||!same(execution?.profileBinding,selected)||
    execution?.nativeSessionId!==c.nativeId||String(execution.engine)!=='gemini'||execution.profile!==c.profile||execution.executionHostId)
    throw Error('Gemini backup binding changed or unverified');
  const sourceRelative=path.join(selected.appDataDir,'conversations',c.nativeId+'.db').replaceAll('\\','/');
  const sourceFile=path.join(selected.path,sourceRelative),destination=path.join(root,'native',selected.id,sourceRelative);
  const deadline=options.deadline??Date.now()+65000,remaining=deadline-Date.now();
  if(!Number.isSafeInteger(deadline)||remaining<=0)throw Error('Gemini backup deadline expired');
  // ACP observations are not byte-offset JSONL cursors. Never discard an
  // unexpected legacy requirement instead of establishing its coverage.
  if(options.requirements?.some(r=>r.engine==='gemini'&&r.profile===c.profile&&r.nativeId===c.nativeId))throw Error('Gemini byte-prefix backup requirement is unsupported');
  const sourceIdentity=physical(sourceFile),capture=options.capture??{},cache=captures.get(capture)??new Map();captures.set(capture,cache);
  const old=cache.get(destination);let bytes:number,digest:string;
  if(old){
    if(old.source!==sourceFile||old.sourceIdentity!==sourceIdentity||await sha(destination)!==old.sha256||fs.statSync(destination).size!==old.bytes)throw Error('Gemini captured original changed');
    bytes=old.bytes;digest=old.sha256;
  }else{
    const {stdout}=await promisify(execFile)(cfg.python,['-B',fileURLToPath(new URL('../scripts/gemini_sqlite_snapshot.py',import.meta.url)),
      '--root',selected.path,'--app-data-dir',selected.appDataDir,'--session',c.nativeId,'--destination',destination],
      {windowsHide:true,timeout:Math.min(35000,remaining),maxBuffer:128*1024,encoding:'utf8'});
    const proof=JSON.parse(stdout);
    if(proof.kind!=='sqlite'||proof.sessionId!==c.nativeId||proof.path!==sourceFile||proof.snapshotPath!==destination||
      proof.consistency!=='sqlite-backup-read-transaction'||proof.integrity!=='ok'||!Number.isSafeInteger(proof.bytes)||proof.bytes<=0||
      !/^[a-f0-9]{64}$/.test(proof.sha256)||physical(sourceFile)!==sourceIdentity||await sha(destination)!==proof.sha256||fs.statSync(destination).size!==proof.bytes)
      throw Error('Gemini backup snapshot receipt mismatch');
    bytes=proof.bytes;digest=proof.sha256;cache.set(destination,{source:sourceFile,sourceIdentity,bytes,sha256:digest});
  }
  if(Date.now()>=deadline)throw Error('Gemini backup deadline expired');
  const relative=path.join('native',selected.id,sourceRelative).replaceAll('\\','/');
  const receipt={version:2,chatId:c.id,sessionId:c.nativeId,nativeId:c.nativeId,engine:'gemini',source:selected.id,target:selected.id,
    profileBinding:selected,sourceRoot:selected.path,sourceFile,destination,sha256:digest,bytes,family:[c.nativeId],descendants:[],
    files:[{nativeId:c.nativeId,parent:null,sourceRelative,relative,format:'sqlite',snapshotMode:'sqlite-read-transaction',consistency:'sqlite-backup-read-transaction',integrity:'ok',bytes,sha256:digest}],at:new Date().toISOString()};
  const evidence=path.join(root,'transfer-receipts','profile-transfers',randomUUID());await fs.promises.mkdir(evidence,{recursive:true});
  await fs.promises.writeFile(path.join(evidence,'receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
  return receipt;
}
