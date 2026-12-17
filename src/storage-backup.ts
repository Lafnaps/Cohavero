import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {mainEventBodyStorage} from './harness-history/event-body-reference.ts';
import {retainedObject,eventBodyPath,eventBodyStorage} from './storage-objects.ts';
import {verifyEncodedFile,type EncodedStorage} from './storage-codec.ts';
import {backupDiagnosticSync,backupCopyProgress} from './backup-diagnostics.ts';

const digest=(v:string)=>createHash('sha256').update(v).digest('hex');
const key=(v:string)=>path.resolve(v).toLowerCase();
function noLinks(file:string) {
  let current=path.parse(path.resolve(file)).root;
  for(const part of path.resolve(file).slice(current.length).split(path.sep).filter(Boolean)) {
    current=path.join(current,part);if(fs.lstatSync(current).isSymbolicLink())throw Error('Linked canonical backup source');
  }
}
function identity(s:fs.BigIntStats){return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String).join(':');}
function retainedProof(file:string) {
  noLinks(file);const fd=fs.openSync(file,'r');
  try {
    const before=fs.fstatSync(fd,{bigint:true});if(!before.isFile())throw Error('Canonical backup source is not a file');
    const hash=createHash('sha256'),buffer=Buffer.alloc(Number(before.size<1048576n?before.size:1048576n)||1);let bytes=0,n:number;
    while((n=fs.readSync(fd,buffer,0,buffer.length,null))>0){hash.update(buffer.subarray(0,n));bytes+=n;}
    noLinks(file);if(identity(before)!==identity(fs.fstatSync(fd,{bigint:true}))||identity(before)!==identity(fs.statSync(file,{bigint:true})))throw Error('Canonical backup source changed');
    return {bytes,sha256:hash.digest('hex'),stamp:identity(before)};
  }finally{fs.closeSync(fd);}
}
export function retainedDigest(file:string) {const {bytes,sha256}=retainedProof(file);return {bytes,sha256};}
function unchanged(file:string,stamp:string) {
  noLinks(file);const stat=fs.lstatSync(file,{bigint:true});
  if(!stat.isFile()||identity(stat)!==stamp)throw Error('Previously copied canonical file changed');
}
export interface CanonicalBackupFile {original:string;relative:string;bytes:number;sha256:string;storage?:EncodedStorage;}
export interface CanonicalBackupLocator {ref:{namespace:string;id:string};field:string;original:string;relative:string;directory?:boolean;}
export interface CanonicalBackupEvent {seq:number;conversationId:string;url:string;original:string;relative:string;locatorRelative?:string;logicalBytes:number;logicalSha256:string;storage?:EncodedStorage;}
export interface CanonicalBackupAttachment {id:string;original:string;relative:string;locatorRelative:string;logicalBytes:number;logicalSha256:string;rowSha256:string;storage?:EncodedStorage;}
export interface CanonicalBackup {version:1;present:boolean;files:CanonicalBackupFile[];locators:CanonicalBackupLocator[];eventBodies:CanonicalBackupEvent[];attachments:CanonicalBackupAttachment[];}
/** Enumerate retained locators from the immutable DB snapshot, never the provider's current session. */
export function exportCanonicalStorage(db:DatabaseSync,root:string,dataRoot:string,inventory:{original:string;relative:string}[]):CanonicalBackup {
  return backupDiagnosticSync('backup.canonical_storage',()=>{
  const result:CanonicalBackup={version:1,present:!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_artifacts'").get(),files:[],locators:[],eventBodies:[],attachments:[]};
  const existing=new Map(inventory.map(x=>[key(x.original),x.relative]));
  const saved=new Map<string,{entry:CanonicalBackupFile;sourceStamp:string;target:string;targetStamp:string}>();
  const started=Date.now();let copiedBytes=0,reusedChecks=0,lastProgress=started,operations=0;
  const progress=(final=false)=>{if(!final&&++operations%256!==0)return;const now=Date.now();
    if(final||now-lastProgress>=10000){backupCopyProgress(saved.size,copiedBytes,reusedChecks,now-started);lastProgress=now;}};
  function copy(file:string,relative?:string,storage?:EncodedStorage,expected?:{bytes?:number;sha256?:string}) {
    const k=key(file),prior=saved.get(k);
    if(prior) {
      unchanged(file,prior.sourceStamp);unchanged(prior.target,prior.targetStamp);
      // A recipe may first occur as a page dependency and later as an exported
      // logical source (or in the reverse order). Physical dependency promises
      // remain physical; retain the logical descriptor when it becomes a root.
      if(storage) {
        if(prior.entry.storage) {
          if(['version','format','codec','logicalBytes','logicalSha256','indexSha256','storedBytes'].some(k=>(prior.entry.storage as any)[k]!==(storage as any)[k]))throw Error('Conflicting canonical encoded identity');
        } else {
          verifyEncodedFile(storage);verifyEncodedFile({...storage,file:prior.target});
          unchanged(file,prior.sourceStamp);unchanged(prior.target,prior.targetStamp);prior.entry.storage=storage;
        }
      }
      const bytes=storage?.logicalBytes??prior.entry.bytes,sha256=storage?.logicalSha256??prior.entry.sha256;
      if(expected?.bytes!==undefined&&expected.bytes!==bytes||expected?.sha256&&expected.sha256!==sha256)throw Error('Conflicting canonical reference identity');
      reusedChecks++;progress();
      return prior.entry;
    }
    const physical=retainedProof(file),raw=storage?verifyEncodedFile(storage):physical;
    if(expected?.bytes!==undefined&&raw.bytes!==expected.bytes||expected?.sha256&&raw.sha256!==expected.sha256)throw Error('Canonical retained identity mismatch');
    relative=existing.get(k)??relative??path.join('canonical-artifacts',digest(k),path.basename(file));
    const target=path.resolve(root,relative),rel=path.relative(root,target);
    if(!rel||rel.startsWith('..'+path.sep)||rel==='..'||path.isAbsolute(rel))throw Error('Unsafe canonical backup target');
    if(!existing.has(k)){fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(file,target,fs.constants.COPYFILE_EXCL);inventory.push({original:file,relative});existing.set(k,relative);}
    const copied=retainedProof(target),after=retainedProof(file);
    if(copied.bytes!==physical.bytes||copied.sha256!==physical.sha256||after.sha256!==physical.sha256||after.bytes!==physical.bytes||after.stamp!==physical.stamp)throw Error('Canonical backup byte copy differs');
    if(storage)verifyEncodedFile({...storage,file:target});
    unchanged(target,copied.stamp);
    const entry={original:file,relative,bytes:physical.bytes,sha256:physical.sha256,...(storage?{storage}:{})};
    saved.set(k,{entry,sourceStamp:after.stamp,target,targetStamp:copied.stamp});result.files.push(entry);copiedBytes+=physical.bytes;progress();return entry;
  }
  backupDiagnosticSync('backup.canonical_storage.artifacts_copy',()=>{for(const row of (result.present?db.prepare('SELECT namespace,id,kind,metadata_json FROM history_artifacts ORDER BY namespace,id').iterate():[]) as Iterable<any>) {
    const m=JSON.parse(row.metadata_json),ref={namespace:row.namespace,id:row.id};
    const item=retainedObject(row.kind,m,dataRoot);
    if(item && item.storage?.version!==4 && item.storage?.version!==5) {
      const physical=item.storage?.file??item.file;
      const preferred=row.kind==='event_body'?path.join('runtime-state','event-bodies',path.relative(path.join(dataRoot,'event-bodies'),item.file))+(item.storage?'.cvo':''):
        m.legacyAttachment?path.join('attachments',m.legacyAttachment.id,m.legacyAttachment.name)+(item.storage?'.cvo':''):undefined;
      const entry=copy(physical,preferred,item.storage,{bytes:item.bytes,sha256:item.sha256});
      const field=m.nativeSnapshot?'nativeSnapshot':m.nativeAppend?'nativeAppend':m.legacyAttachment?'legacyAttachment':'';
      // Preserve raw identity/path in snapshots, but rebase it to the restored tree too.
      const rawRelative=item.storage?entry.relative.replace(/\.cvo$/,''):entry.relative;
      result.locators.push({ref,field:field?(field+'.'+(field==='legacyAttachment'?'path':'file')):row.kind==='event_body'?'eventBody':'file',original:item.file,relative:rawRelative});
      if(item.storage)result.locators.push({ref,field:(field?field+'.':'')+'storage.file',original:item.storage.file,relative:entry.relative});
    }
    const collection=m.legacyCollection;
    if(collection?.original_root) {
      if(collection.metadata_json) {
        const metadata=JSON.parse(collection.metadata_json);
        if(metadata.originalRoot&&key(metadata.originalRoot)!==key(collection.original_root))throw Error('Canonical collection roots disagree');
      }
      const original=collection.original_root,relative=path.join('canonical-artifacts','collections',digest(key(original)));
      const visit=(folder:string,sub:string)=>{
        noLinks(folder);
        for(const entry of fs.readdirSync(folder,{withFileTypes:true})) {
          if(entry.isSymbolicLink())throw Error('Linked canonical original');
          const from=path.join(folder,entry.name),to=path.join(sub,entry.name);
          if(entry.isDirectory())visit(from,to);else if(entry.isFile())copy(from,path.join(relative,to));else throw Error('Unsupported retained original');
        }
      };
      visit(original,'');result.locators.push({ref,field:'legacyCollection.original_root',original,relative,directory:true});
    }
  }});
  // An operational attachment has its own logical row even when another row or
  // historical artifact shares the same physical recipe. Its raw path is only
  // provenance when a descriptor is present and need not exist in this snapshot.
  backupDiagnosticSync('backup.canonical_storage.attachments_copy',()=>{for(const row of (db.prepare("SELECT 1 FROM sqlite_master WHERE name='attachments'").get()?db.prepare('SELECT id,data FROM attachments ORDER BY id').iterate():[]) as Iterable<any>) {
    const a=JSON.parse(row.data);if(a.id!==row.id)throw Error('Attachment row identity differs');
    if(a.storage?.version===4||a.storage?.version===5)continue; // Separate typed closure, never raw provenance fallback.
    const relative=path.join('attachments',a.id,a.name),entry=copy(a.storage?.file??a.path,relative,a.storage,{bytes:a.size,sha256:a.sha256});
    result.attachments.push({id:a.id,original:a.path,relative:entry.relative,locatorRelative:relative,rowSha256:digest(row.data),
      logicalBytes:a.size,logicalSha256:a.sha256,...(a.storage?{storage:a.storage}:{})});
  }});
  // New operational events need not have existed during the canonical import.
  // Bind their exact seq/conversation/URL even when there is no artifact row.
  backupDiagnosticSync('backup.canonical_storage.event_bodies_copy',()=>{for(const row of db.prepare("SELECT seq,conversation_id,json_extract(body,'$.fullBody') AS url FROM events WHERE json_type(body,'$.fullBody')='text' ORDER BY seq").iterate() as Iterable<any>) {
    const mainStorage=mainEventBodyStorage(db,row.url);
    if(mainStorage?.version===4||mainStorage?.version===5)continue;
    const file=eventBodyPath(dataRoot,row.url);
    if(!row.url.startsWith('/api/conversations/'+row.conversation_id+'/event-body/'))throw Error('Event body conversation differs');
    const storage=mainStorage??eventBodyStorage(file),physical=storage?.file??file;
    const relative=path.join('runtime-state','event-bodies',path.relative(path.join(dataRoot,'event-bodies'),file))+(storage?'.cvo':'');
    const entry=copy(physical,relative,storage);
    result.eventBodies.push({seq:row.seq,conversationId:row.conversation_id,url:row.url,original:file,relative:entry.relative,
      logicalBytes:storage?.logicalBytes??entry.bytes,logicalSha256:storage?.logicalSha256??entry.sha256,...(storage?{storage}:{})});
  }});
  progress(true);return result;
  });
}
