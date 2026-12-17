import type {DatabaseSync} from 'node:sqlite';

function immutable<T>(value:T):T {
  if(value && typeof value==='object' && !Object.isFrozen(value)) {
    for(const child of Object.values(value))immutable(child);
    Object.freeze(value);
  }
  return value;
}
function synchronous<T>(project:()=>T):T {
  if(Object.prototype.toString.call(project)==='[object AsyncFunction]')throw Error('Read-input projection must be synchronous');
  const value=project();
  if(value && typeof (value as any).then==='function')throw Error('Read-input projection must be synchronous');
  return value;
}

/** Cache persisted inputs, never a permission, clock or runtime observation.
 * Enabled only by an explicit synchronous GET projection. Action/default calls
 * retain their fresh SQL and detached mutable return values. */
export class ReadInputs {
  private epoch='';
  private retained=new Map<string,{value:unknown;bytes:number}>();
  private bytes=0;
  private scope:Map<string,unknown>|null=null;
  readonly counters={scopes:0,hits:0,misses:0,invalidations:0,retries:0};
  constructor(private db:DatabaseSync) {}
  get active(){return this.scope!==null;}
  statistics(){return {...this.counters,entries:this.retained.size,estimatedBytes:this.bytes,limitBytes:64*1024*1024};}
  once<T>(key:string,read:()=>T):T {
    if(!this.scope)return read();
    key='scope:'+key;if(this.scope.has(key))return this.scope.get(key) as T;
    const value=read();this.scope.set(key,value);return value;
  }
  private version() {
    const row=this.db.prepare('SELECT total_changes() AS local, (SELECT data_version FROM pragma_data_version) AS external, (SELECT schema_version FROM pragma_schema_version) AS schema').get() as any;
    return JSON.stringify([row.local,row.external,row.schema]);
  }
  private invalidate(epoch='') {this.retained.clear();this.bytes=0;this.epoch=epoch;this.counters.invalidations++;}
  memo<T>(key:string,read:()=>T):T {
    if(!this.scope)return read();
    if(this.scope.has(key)){this.counters.hits++;return this.scope.get(key) as T;}
    const saved=this.retained.get(key);
    if(saved){this.counters.hits++;this.scope.set(key,saved.value);return saved.value as T;}
    this.counters.misses++;
    // A thrown read/parse never turns into a successful empty cache entry.
    const value=immutable(read());
    this.scope.set(key,value);
    const bytes=(JSON.stringify(value)?.length||0)*2;
    if(bytes<=16*1024*1024) {
      while(this.retained.size && (this.retained.size>=1024 || this.bytes+bytes>64*1024*1024)) {
        const first=this.retained.keys().next().value!;this.bytes-=this.retained.get(first)!.bytes;this.retained.delete(first);
      }
      this.retained.set(key,{value,bytes});this.bytes+=bytes;
    }
    return value;
  }
  /** Small indexed metadata, loaded once per epoch instead of one SELECT per lane. */
  rows(table:'workspace_entities'|'profile_state') {
    return this.memo('table:'+table,()=>this.db.prepare('SELECT * FROM '+table).all());
  }
  run<T>(project:()=>T):T {
    if(this.scope || this.db.isTransaction)return synchronous(project);
    for(let attempt=0;attempt<2;attempt++) {
      const before=this.version();if(before!==this.epoch)this.invalidate(before);
      const queryOnly=(this.db.prepare('PRAGMA query_only').get() as any).query_only;
      this.db.exec('SAVEPOINT projection_inputs; PRAGMA query_only=ON');
      this.scope=new Map();this.counters.scopes++;
      let value:T;
      try {
        value=synchronous(project);
      } catch(error) {this.invalidate();throw error;}
      finally {this.scope=null;this.db.exec('RELEASE projection_inputs; PRAGMA query_only='+(queryOnly?'ON':'OFF'));}
      // External commit between version/read or during the pinned read is not
      // published under an old epoch. No unbounded retry under a busy writer.
      if(this.version()===before)return value;
      this.invalidate();this.counters.retries++;
    }
    throw Object.assign(Error('State changed during read; refresh the view'),{status:409});
  }
}
