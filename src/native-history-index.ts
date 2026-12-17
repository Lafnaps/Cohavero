import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import type {FileHandle} from 'node:fs/promises';
import {transcriptMessage} from './workspace-insights.ts';

const format='native-public-offsets-v1',sampleBytes=64*1024,maxLine=2*1024*1024;
const maxRecords=100000,maxMetadata=16*1024*1024,saveEvery=32*1024*1024;
const sha=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
type Signature={identity:string;size:number;mtime:string;ctime:string;head:string;tail:string};
type RecordOffset={start:number;end:number;time:number;commentary:boolean;sha:string};
type Saved={format:typeof format;key:string;epoch:string;source:Signature;checkpoint:number;checkpointTail:string;records:RecordOffset[];complete:boolean;skippedOversized:number};
type Entry=Saved&{file:string;cacheFile:string;scanned:number;pending:Buffer;lineStart:number;discard:boolean;watcher?:fs.FSWatcher;generation:number;verifiedGeneration:number;disabled:string;used:number;savedAt:number;lock:Promise<void>};
export type NativeIndexStatus={state:'ready'|'indexing'|'unavailable';scannedBytes:number;totalBytes:number;epoch?:string;reason?:string};
export type NativeIndexedPage={status:NativeIndexStatus;lines?:{start:number;line:string}[];resume?:number;skippedOversized?:number};

async function bytes(fd:FileHandle,start:number,length:number) {
  const data=Buffer.alloc(Math.max(0,length));let offset=0;
  while(offset<data.length){const read=await fd.read(data,offset,data.length-offset,start+offset);if(!read.bytesRead)throw Error('History changed during index read');offset+=read.bytesRead;}
  return data;
}
async function signature(file:string,fd:FileHandle):Promise<Signature> {
  const stat=await fd.stat({bigint:true}),size=Number(stat.size);
  if(!Number.isSafeInteger(size)||size<0)throw Error('Invalid native history size');
  const length=Math.min(size,sampleBytes),head=await bytes(fd,0,length),tail=await bytes(fd,size-length,length);
  const after=await fd.stat({bigint:true});
  const named=await fs.promises.stat(file,{bigint:true});
  if(stat.size!==after.size||stat.mtimeNs!==after.mtimeNs||stat.ctimeNs!==after.ctimeNs||named.ino!==stat.ino||named.dev!==stat.dev)throw Error('History changed during index fingerprint');
  return {identity:JSON.stringify([fs.realpathSync(file),String(stat.dev),String(stat.ino),String(stat.birthtimeNs)]),size,mtime:String(stat.mtimeNs),ctime:String(stat.ctimeNs),head:sha(head),tail:sha(tail)};
}
function same(a:unknown,b:unknown){return JSON.stringify(a)===JSON.stringify(b);}
function folder(cache:string) {
  const root=path.resolve(cache,'native-history-index-v1');
  if(fs.existsSync(root)&&fs.lstatSync(root).isSymbolicLink())throw Error('Linked native index cache');
  fs.mkdirSync(root,{recursive:true});return fs.realpathSync(root);
}
function validSaved(value:any,key:string):value is Saved {
  const {checksum,...payload}=value||{};
  if(typeof checksum!=='string'||checksum!==sha(JSON.stringify(payload)))return false;
  if(value?.format!==format||value.key!==key||typeof value.epoch!=='string'||value.epoch.length>100||
    !value.source||!Number.isSafeInteger(value.source.size)||value.source.size<0||
    !['identity','mtime','ctime','head','tail'].every(k=>typeof value.source[k]==='string')||
    !Number.isSafeInteger(value.checkpoint)||value.checkpoint<0||value.checkpoint>value.source.size||!/^[a-f0-9]{64}$/.test(value.checkpointTail)||
    !Array.isArray(value.records)||value.records.length>maxRecords||typeof value.complete!=='boolean'||
    !Number.isSafeInteger(value.skippedOversized)||value.skippedOversized<0)return false;
  let last=-1;
  for(const r of value.records){if(!Number.isSafeInteger(r.start)||r.start<0||r.start<=last||!Number.isSafeInteger(r.end)||r.end<=r.start||r.end>=value.checkpoint||r.end-r.start>maxLine||!Number.isFinite(r.time)||typeof r.commentary!=='boolean'||!/^[a-f0-9]{64}$/.test(r.sha))return false;last=r.start;}
  return true;
}

/** Disposable offset metadata. Source files are opened read-only. A GET only
 * verifies small fingerprints/selected records; full discovery is sliced in the
 * background. Watchers and fingerprints catch ordinary replacement/rewrite,
 * not an adversary rewriting unsampled bytes while preserving all metadata. */
export class NativeHistoryIndexes {
  private entries=new Map<string,Entry>();
  private opening=new Map<string,Promise<Entry>>();
  private queued=new Set<string>();
  private timer:ReturnType<typeof setTimeout>|undefined;
  private running=false;
  private closed=false;
  constructor(private options:{auto?:boolean;sliceBytes?:number;delayMs?:number;maxEntries?:number}={}){}
  private status(e:Entry):NativeIndexStatus{return {state:e.disabled?'unavailable':e.complete?'ready':'indexing',scannedBytes:e.complete?e.source.size:e.scanned,totalBytes:e.source.size,epoch:e.epoch,...(e.disabled?{reason:e.disabled}:{})};}
  private reset(e:Entry,source:Signature) {
    e.epoch=randomUUID();e.source=source;e.checkpoint=0;e.checkpointTail=sha('');e.scanned=0;e.records=[];e.complete=false;e.pending=Buffer.alloc(0);e.lineStart=0;e.discard=false;e.skippedOversized=0;e.disabled='';e.savedAt=0;
  }
  private save(e:Entry) {
    const value:Saved={format,key:e.key,epoch:e.epoch,source:e.source,checkpoint:e.checkpoint,checkpointTail:e.checkpointTail,records:e.records,complete:e.complete,skippedOversized:e.skippedOversized};
    const raw=JSON.stringify({...value,checksum:sha(JSON.stringify(value))});
    if(Buffer.byteLength(raw)>maxMetadata){e.disabled='index_metadata_limit';return;}
    if(fs.existsSync(e.cacheFile)&&fs.lstatSync(e.cacheFile).isSymbolicLink())throw Error('Linked native index file');
    const tmp=e.cacheFile+'.'+randomUUID()+'.tmp';
    try{fs.writeFileSync(tmp,raw,{flag:'wx'});fs.renameSync(tmp,e.cacheFile);e.savedAt=e.checkpoint;}
    finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
  }
  private schedule(e:Entry) {
    if(this.closed||e.complete||e.disabled)return;
    this.queued.add(e.key);
    if(this.options.auto===false||this.timer||this.running)return;
    this.timer=setTimeout(()=>{this.timer=undefined;void this.tick();},this.options.delayMs??20);this.timer.unref();
  }
  private async tick(){if(this.running||this.closed)return;this.running=true;
    try{const key=this.queued.values().next().value;if(key){this.queued.delete(key);const e=this.entries.get(key);if(e)await this.advanceEntry(e);}}
    finally{this.running=false;const next=this.queued.values().next().value;if(next){const e=this.entries.get(next);if(e)this.schedule(e);}}
  }
  private async refresh(e:Entry,fd:FileHandle) {
    const current=await signature(e.file,fd);
    if(same(current,e.source)&&e.generation===e.verifiedGeneration)return;
    let append=current.identity===e.source.identity&&current.size>e.source.size;
    if(append){const length=Math.min(e.source.size,sampleBytes),checkpointLength=Math.min(e.checkpoint,sampleBytes);append=sha(await bytes(fd,0,length))===e.source.head&&sha(await bytes(fd,e.source.size-length,length))===e.source.tail&&sha(await bytes(fd,e.checkpoint-checkpointLength,checkpointLength))===e.checkpointTail;}
    if(append){
      // A previous EOF may contain a partial JSON line. Re-read it once the
      // writer appends its remainder, including after a process restart.
      if(e.complete){e.scanned=e.checkpoint;e.pending=Buffer.alloc(0);e.lineStart=e.checkpoint;e.discard=false;}
      e.source=current;e.complete=false;
    }
    else this.reset(e,current);
    e.verifiedGeneration=e.generation;
  }
  private async entry(cache:string,file:string,engine:string,nativeId:string) {
    const real=fs.realpathSync(file),root=folder(cache),key=sha(JSON.stringify([format,real,engine,nativeId]));
    let e=this.entries.get(key);
    if(!e){
      let opening=this.opening.get(key);
      if(!opening){opening=this.createEntry(real,root,key);this.opening.set(key,opening);}
      try{e=await opening;}finally{this.opening.delete(key);}
    }
    this.entries.delete(key);this.entries.set(key,e);e.used=Date.now();return e;
  }
  private async createEntry(real:string,root:string,key:string):Promise<Entry> {
      const cacheFile=path.join(root,key+'.json');let saved:Saved|undefined;
      try{const st=fs.lstatSync(cacheFile);if(st.isFile()&&!st.isSymbolicLink()&&st.size<=maxMetadata){const value=JSON.parse(fs.readFileSync(cacheFile,'utf8'));if(validSaved(value,key))saved=value;}}catch{/* rebuild disposable invalid metadata */}
      const fd=await fs.promises.open(real,'r');let source:Signature;try{source=await signature(real,fd);}finally{await fd.close();}
      const e:Entry={...(saved||{format,key,epoch:randomUUID(),source,checkpoint:0,checkpointTail:sha(''),records:[],complete:false,skippedOversized:0}),file:real,cacheFile,scanned:saved?.checkpoint||0,pending:Buffer.alloc(0),lineStart:saved?.checkpoint||0,discard:false,generation:0,verifiedGeneration:0,disabled:'',used:Date.now(),savedAt:saved?.checkpoint||0,lock:Promise.resolve()};
      if(saved?.complete)e.scanned=saved.source.size;
      // A reopened process verifies source identity, head and checkpoint tail;
      // a same-sized metadata change is never accepted as append.
      if(!same(source,e.source)){
        const check=await fs.promises.open(real,'r');try{await this.refresh(e,check);}finally{await check.close();}
      }
      if(saved){const check=await fs.promises.open(real,'r');try{const length=Math.min(e.checkpoint,sampleBytes);if(sha(await bytes(check,e.checkpoint-length,length))!==e.checkpointTail)this.reset(e,await signature(real,check));}finally{await check.close();}}
      try{e.watcher=fs.watch(real,{persistent:false},()=>{e!.generation++;});e.watcher.on('error',()=>{e!.generation++;e!.watcher?.close();e!.watcher=undefined;});}catch{/* fingerprints still checked on every access/slice */}
      this.entries.set(key,e);
      // Bound persisted metadata across process restarts too. These names are
      // exclusively derived cache keys; source files and linked entries stay untouched.
      const protectedFiles=new Set([...this.entries.values()].map(x=>x.cacheFile));
      const disk=fs.readdirSync(root).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).flatMap(name=>{
        const file=path.join(root,name);try{const s=fs.lstatSync(file);return s.isFile()&&!s.isSymbolicLink()?[{file,time:s.mtimeMs}]:[];}catch{return [];}
      }).sort((a,b)=>a.time-b.time);
      let count=disk.length;
      for(const item of disk)if(count>=32&&!protectedFiles.has(item.file)){try{fs.unlinkSync(item.file);count--;}catch{}}
      while(this.entries.size>(this.options.maxEntries??8)){
        const victim=[...this.entries.values()].find(x=>x.key!==key);if(!victim)break;
        victim.watcher?.close();this.queued.delete(victim.key);this.entries.delete(victim.key);
        // Metadata is disposable, owned by this exact cache key. Never remove a source.
        try{if(!fs.lstatSync(victim.cacheFile).isSymbolicLink())fs.unlinkSync(victim.cacheFile);}catch{}
      }
    return e;
  }
  private async locked<T>(e:Entry,fn:()=>Promise<T>):Promise<T> {
    const before=e.lock;let release!:()=>void;e.lock=new Promise<void>(r=>{release=r;});
    await before;try{return await fn();}finally{release();}
  }
  private consume(e:Entry,chunk:Buffer,start:number) {
    let left=0;
    for(let i=0;i<chunk.length;i++)if(chunk[i]===10){
      const part=chunk.subarray(left,i),end=start+i;
      if(!e.discard&&e.pending.length+part.length<=maxLine){
        const line=e.pending.length?Buffer.concat([e.pending,part]):part;
        try{const row=JSON.parse(line.toString('utf8')),message=transcriptMessage(row,true),time=Date.parse(message?.createdAt||'');
          if(message&&Number.isFinite(time))e.records.push({start:e.lineStart,end,time,commentary:message.phase==='commentary',sha:sha(line)});
        }catch{/* same incomplete/non-public filtering as the normal reader */}
      }else e.skippedOversized++;
      e.pending=Buffer.alloc(0);e.discard=false;e.checkpoint=end+1;e.lineStart=end+1;left=i+1;
    }
    if(left<chunk.length&&!e.discard){const tail=chunk.subarray(left);if(e.pending.length+tail.length>maxLine){e.discard=true;e.pending=Buffer.alloc(0);}else e.pending=Buffer.concat([e.pending,tail]);}
    e.scanned=start+chunk.length;
    if(e.records.length>maxRecords)e.disabled='index_record_limit';
  }
  private async advanceEntry(e:Entry) {return this.locked(e,()=>this.scan(e));}
  private async scan(e:Entry) {
    if(this.closed||e.disabled||this.entries.get(e.key)!==e)return;
    let fd:FileHandle|undefined;
    try {
      fd=await fs.promises.open(e.file,'r');await this.refresh(e,fd);if(e.complete)return;
      const epoch=e.epoch,start=e.scanned,source=e.source;
      const amount=Math.min(Math.max(256*1024,this.options.sliceBytes??2*1024*1024),4*1024*1024,source.size-start);
      const chunk=await bytes(fd,start,Math.max(0,amount));
      const newline=chunk.lastIndexOf(10),checkpoint=newline<0?e.checkpoint:start+newline+1,checkpointLength=Math.min(checkpoint,sampleBytes);
      const checkpointTail=sha(await bytes(fd,checkpoint-checkpointLength,checkpointLength));
      const after=await signature(e.file,fd);
      if(this.closed||this.entries.get(e.key)!==e||e.epoch!==epoch)return;
      if(!same(after,source)){
        await this.refresh(e,fd);
        // An authenticated append does not invalidate the already-read prefix.
        // Keep its bounded progress even when the active writer keeps appending.
        if(e.epoch!==epoch||e.scanned!==start){this.schedule(e);return;}
      }
      this.consume(e,chunk,start);
      e.checkpointTail=checkpointTail;
      e.complete=e.scanned>=e.source.size;
      if(e.complete||e.checkpoint-e.savedAt>=saveEvery)this.save(e);
      this.schedule(e);
    }catch{e.disabled='index_read_unavailable';}
    finally{await fd?.close();}
  }
  /** Manual bounded slice for tests/diagnostics; production uses the same queue. */
  async advance(){const key=this.queued.values().next().value;if(!key)return false;this.queued.delete(key);const e=this.entries.get(key);if(e)await this.advanceEntry(e);return !!e;}
  async page(spec:{cache:string;file:string;engine:string;nativeId:string},query:{end:number;size:number;cutoff:number;mode:'history'|'timeline';budget:number;epoch?:string;statusOnly?:boolean}):Promise<NativeIndexedPage> {
    if(this.closed)return {status:{state:'unavailable',scannedBytes:0,totalBytes:query.size}};
    let selected:Entry|undefined,fd:FileHandle|undefined;
    try{
      const e=await this.entry(spec.cache,spec.file,spec.engine,spec.nativeId);selected=e;
      return await this.locked(e,async()=>{
      fd=await fs.promises.open(e.file,'r');await this.refresh(e,fd);
      if(e.disabled==='index_read_unavailable')e.disabled='';
      if(query.epoch&&query.epoch!==e.epoch)throw Object.assign(Error('History file changed. Refresh history from the beginning.'),{historyIndexChanged:true});
      this.schedule(e);
      if(query.statusOnly)return {status:this.status(e)};
      if(!e.complete||e.disabled||e.source.size<query.size)return {status:this.status(e)};
      const eligible=e.records.filter(r=>r.end<query.end&&r.end<query.size&&r.time<query.cutoff&&(query.mode==='timeline'||!r.commentary));
      const chosen:RecordOffset[]=[];let total=0;
      for(let i=eligible.length-1;i>=0;i--){const r=eligible[i];if(chosen.length&&total+r.end-r.start>query.budget)break;chosen.push(r);total+=r.end-r.start;if(chosen.length===60)break;}
      const lines:{start:number;line:string}[]=[];
      for(const r of chosen){
        const raw=await bytes(fd,r.start,r.end-r.start),line=raw.toString('utf8');
        let valid=sha(raw)===r.sha;
        try{const message=transcriptMessage(JSON.parse(line),true);valid=valid&&!!message&&Date.parse(message.createdAt)===r.time&&(message.phase==='commentary')===r.commentary;}catch{valid=false;}
        if(!valid){this.reset(e,await signature(e.file,fd));this.schedule(e);return {status:this.status(e)};}
        lines.push({start:r.start,line});
      }
      const after=await signature(e.file,fd);if(!same(after,e.source)){await this.refresh(e,fd);this.schedule(e);return {status:this.status(e)};}
      return {status:this.status(e),lines,resume:chosen.length<eligible.length?chosen.at(-1)!.start:0,skippedOversized:e.skippedOversized};
      });
    }catch(error:any){if(error?.historyIndexChanged)throw error;return {status:{state:'unavailable',scannedBytes:selected?.scanned||0,totalBytes:query.size,reason:'index_unavailable'}};}
    finally{await fd?.close();}
  }
  close(){this.closed=true;if(this.timer)clearTimeout(this.timer);this.timer=undefined;this.queued.clear();for(const e of this.entries.values()){e.watcher?.close();try{this.save(e);}catch{}}this.entries.clear();}
}

export const nativeHistoryIndexes=new NativeHistoryIndexes();
