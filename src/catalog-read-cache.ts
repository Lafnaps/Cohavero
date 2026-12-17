import fs from 'node:fs';
import path from 'node:path';

type Entry={stamp:string;bytes:Buffer;checkedAt:number};
let current:CatalogReadCache|null=null;
const signature=(s:fs.BigIntStats)=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
function synchronous<T>(read:()=>T):T {
  if(Object.prototype.toString.call(read)==='[object AsyncFunction]')throw Error('Catalog read scope must be synchronous');
  const value=read();if(value && typeof (value as any).then==='function')throw Error('Catalog read scope must be synchronous');
  return value;
}
/** Display input cache only. Default catalog and every action remain uncached.
 * Stat catches ordinary edit/replace. A forced byte reread within 1s bounds
 * same-stat external edits; failures evict instead of preserving success. */
export class CatalogReadCache {
  private entries=new Map<string,Entry>();
  private bytes=0;
  private scope:Map<string,Buffer>|null=null;
  readonly counters={reads:0,hits:0,invalidations:0};
  statistics(){return {...this.counters,entries:this.entries.size,bytes:this.bytes,limitBytes:this.budgetBytes};}
  constructor(private now=()=>performance.now(),private budgetBytes=64*1024*1024){
    if(!Number.isSafeInteger(budgetBytes)||budgetBytes<1)throw Error('Invalid catalog cache budget');
  }
  private evict(key:string){const prior=this.entries.get(key);if(prior)this.bytes-=prior.bytes.length;this.entries.delete(key);}
  run<T>(read:()=>T):T {
    if(this.scope)return synchronous(read);
    const previous=current;current=this;this.scope=new Map();
    try {
      return synchronous(read);
    } finally {this.scope=null;current=previous;}
  }
  read(file:string):Buffer {
    const key=path.resolve(file),inScope=this.scope?.get(key);
    if(inScope){this.counters.hits++;return Buffer.from(inScope);}
    try {
      const stamp=signature(fs.statSync(key,{bigint:true})),now=this.now(),saved=this.entries.get(key);
      if(saved && stamp===saved.stamp && now-saved.checkedAt<1000) {
        this.counters.hits++;this.scope?.set(key,saved.bytes);return Buffer.from(saved.bytes);
      }
      const bytes=fs.readFileSync(key);this.counters.reads++;
      if(signature(fs.statSync(key,{bigint:true}))!==stamp)throw Error('Catalog file changed during observation');
      this.evict(key);
      if(bytes.length<=Math.min(4*1024*1024,this.budgetBytes)) {
        while(this.entries.size&&(this.entries.size>=1024||this.bytes+bytes.length>this.budgetBytes))this.evict(this.entries.keys().next().value!);
        this.entries.set(key,{stamp,bytes,checkedAt:now});this.bytes+=bytes.length;
      }
      this.scope?.set(key,bytes);return Buffer.from(bytes);
    } catch(error){this.evict(key);this.scope?.delete(key);this.counters.invalidations++;throw error;}
  }
}
export function readCatalogBytes(file:string):Buffer {return current?current.read(file):fs.readFileSync(file);}
export function readCatalogText(file:string):string {return readCatalogBytes(file).toString('utf8');}
