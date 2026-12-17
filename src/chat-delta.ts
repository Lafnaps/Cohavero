import {createHash} from 'node:crypto';

const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_key,v)=>
  v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])) : v)).digest('hex');
type Version={fingerprints:Map<string,string>};

/** Read projection only. Cached versions contain IDs/hashes, never message text or objects. */
export class ChatDeltaCache {
  private windows=new Map<string,Map<string,Version>>();
  private count=0;
  private limits:{maxKeys:number;maxFingerprints:number;maxVersions:number};
  constructor(limits:Partial<{maxKeys:number;maxFingerprints:number;maxVersions:number}>={}) {
    this.limits={maxKeys:32,maxFingerprints:50000,maxVersions:3,...limits};
    for(const n of Object.values(this.limits))if(!Number.isSafeInteger(n)||n<1)throw Error('Invalid chat delta cache limit');
  }
  private drop(key:string) {
    const versions=this.windows.get(key);if(!versions)return;
    for(const version of versions.values())this.count-=version.fingerprints.size;
    this.windows.delete(key);
  }
  stats() {return {keys:this.windows.size,fingerprints:this.count,versions:[...this.windows.values()].reduce((n,v)=>n+v.size,0)};}
  page(chat:string,from:number|string,messages:any[],since=''):any {
    if(!chat || !(typeof from==='string'?from.length>0&&from.length<=256:Number.isSafeInteger(from)&&from>=0) || !Array.isArray(messages))throw Error('Invalid chat delta page');
    const key=JSON.stringify([chat,from]),ordered=messages.map(m=>[m?.id,fingerprint(m)] as const);
    const revision=fingerprint([chat,from,ordered]),meta={messageChat:chat,messageWindow:from,messageRevision:revision};
    const full={...meta,messages},current=new Map(ordered as [string,string][]);
    if(ordered.some(([id])=>typeof id!=='string'||!id) || current.size!==messages.length || current.size>this.limits.maxFingerprints){this.drop(key);return full;}
    let versions=this.windows.get(key);
    const base=since?versions?.get(since):undefined;
    const answer=base ? {...meta,messageDelta:{base:since,
      upserts:messages.filter(m=>base.fingerprints.get(m.id)!==current.get(m.id)),
      removed:[...base.fingerprints.keys()].filter(id=>!current.has(id)),
    }} : full;
    if(!versions)versions=new Map();
    this.windows.delete(key);this.windows.set(key,versions);
    const existing=versions.get(revision);
    if(existing){versions.delete(revision);versions.set(revision,existing);}
    else {versions.set(revision,{fingerprints:current});this.count+=current.size;}
    while(versions.size>this.limits.maxVersions) {
      const oldest=versions.keys().next().value!;this.count-=versions.get(oldest)!.fingerprints.size;versions.delete(oldest);
    }
    // Prefer losing old bases of the current window over retaining an over-budget cache.
    while(this.count>this.limits.maxFingerprints && this.windows.size===1 && versions.size>1) {
      const oldest=versions.keys().next().value!;this.count-=versions.get(oldest)!.fingerprints.size;versions.delete(oldest);
    }
    while(this.windows.size>this.limits.maxKeys || this.count>this.limits.maxFingerprints)this.drop(this.windows.keys().next().value!);
    return answer;
  }
}
