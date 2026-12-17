// Disposable v2 projections only. Legacy files and original history are never
// retention targets. A source uses one stable projection path across revisions.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const format='agent-workspace-native-cache-v2';
const grace=60*60*1000,expiry=7*24*grace,budget=512*1024*1024,maxEntries=64;
const sweeps=new Map<string,number>();
type Meta={format:string;key:string;sourceStamp:string[];usedAt:number;fileStamp:string[]};
export const cacheStamp=(stat:fs.BigIntStats)=>[stat.size,stat.mtimeNs,stat.ctimeNs,stat.ino,stat.dev].map(String);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function paths(folder:string,key:string){
  if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid projection key');
  return {file:path.join(folder,'v2-'+key+'.jsonl'),meta:path.join(folder,'v2-'+key+'.meta.json')};
}
function safeFolder(folder:string){
  if(fs.existsSync(folder)&&fs.lstatSync(folder).isSymbolicLink())throw Error('Linked history cache directory');
  fs.mkdirSync(folder,{recursive:true});return fs.realpathSync(folder);
}
function readMeta(folder:string,key:string):Meta|undefined {
  const p=paths(folder,key);
  try {
    const ms=fs.lstatSync(p.meta),st=fs.lstatSync(p.file,{bigint:true});
    if(ms.isSymbolicLink()||!ms.isFile()||ms.size>16384||st.isSymbolicLink()||!st.isFile())return;
    const m=JSON.parse(fs.readFileSync(p.meta,'utf8'));
    if(m.format===format&&m.key===key&&Number.isFinite(m.usedAt)&&Array.isArray(m.sourceStamp)&&same(m.fileStamp,cacheStamp(st)))return m;
  }catch{/* Invalid cache is rebuilt, never accepted as history. */}
}
function atomic(file:string,data:string|Buffer){
  if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw Error('Linked history cache file');
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(tmp,data,{flag:'wx'});fs.renameSync(tmp,file);}
  finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
}
function sweep(folder:string,current:string,now:number){
  if(now-(sweeps.get(folder)??0)<60000)return;
  sweeps.set(folder,now);while(sweeps.size>16)sweeps.delete(sweeps.keys().next().value!);
  const real=fs.realpathSync(folder),rows:{key:string;meta:Meta;size:number}[]=[];
  for(const name of fs.readdirSync(folder)) {
    const match=/^v2-([a-f0-9]{64})\.meta\.json$/.exec(name);if(!match)continue;
    const meta=readMeta(folder,match[1]);if(meta)rows.push({key:match[1],meta,size:Number(meta.fileStamp[0])});
  }
  let count=rows.length,bytes=rows.reduce((sum,r)=>sum+r.size,0);
  for(const r of rows.sort((a,b)=>a.meta.usedAt-b.meta.usedAt)) {
    if(r.key===current||now-r.meta.usedAt<grace)continue;
    if(count<=maxEntries&&bytes<=budget&&now-r.meta.usedAt<expiry)continue;
    const p=paths(folder,r.key),fresh=readMeta(folder,r.key);
    if(!fresh||!same(fresh,r.meta)||fs.lstatSync(folder).isSymbolicLink()||fs.realpathSync(folder)!==real)continue;
    try{fs.unlinkSync(p.file);fs.unlinkSync(p.meta);count--;bytes-=r.size;}
    catch{/* An open or concurrently refreshed projection can be retried later. */}
  }
}
export function nativeProjection(cache:string,key:string,sourceStamp:string[],decode:()=>Buffer) {
  const folder=path.join(cache,'native-reading');safeFolder(folder);
  const p=paths(folder,key),now=Date.now(),meta=readMeta(folder,key);
  if(meta&&same(meta.sourceStamp,sourceStamp)) {
    if(now-meta.usedAt>=60000)atomic(p.meta,JSON.stringify({...meta,usedAt:now}));
  }else{
    const bytes=decode();atomic(p.file,bytes);
    atomic(p.meta,JSON.stringify({format,key,sourceStamp,usedAt:now,fileStamp:cacheStamp(fs.statSync(p.file,{bigint:true}))} satisfies Meta));
  }
  sweep(folder,key,now);return p.file;
}
