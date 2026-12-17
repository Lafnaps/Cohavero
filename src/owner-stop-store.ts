import type {DatabaseSync} from 'node:sqlite';
import type {Store} from './store.ts';
import type {Conversation} from './types.ts';
import {ownerStopTransition,projectStopKey,validOwnerStop,type OwnerStopCommand,type OwnerStopRecord,
  type StopControl,type StopSnapshot} from './lane-availability.ts';

/**
 * Single fail-closed SQLite check for whether a project (or `personal:<chatId>`) is
 * currently stopped by the owner in `dispatcher_meta`. Malformed records fail closed (`true`).
 */
export function isProjectStoppedInDb(
  db: Pick<DatabaseSync, 'prepare'>,
  project: string | null | undefined,
): boolean {
  if (!project) return false;
  let row: {data: string} | undefined;
  try {
    row = db.prepare('SELECT data FROM dispatcher_meta WHERE id=?').get(projectStopKey(project)) as
      | {data: string}
      | undefined;
  } catch (e: any) {
    if (/no such table:\s*dispatcher_meta/i.test(String(e?.message || e))) return false;
    return true;
  }
  if (!row) return false;
  try {
    const parsed = JSON.parse(row.data);
    return !validOwnerStop(parsed) || parsed.stopped === true;
  } catch {
    return true;
  }
}

/**
 * Single fail-closed SSOT predicate deciding whether a conversation is effectively stopped
 * (lane Stop, paused_by_owner, released session, or parent project Stop in `dispatcher_meta`).
 */
export function isLaneEffectivelyStopped(
  db: Pick<DatabaseSync, 'prepare'>,
  conv: Pick<Conversation, 'id' | 'project' | 'status' | 'ownerStop' | 'released'>,
): boolean {
  return (
    conv.status === 'paused_by_owner' ||
    conv.ownerStop?.stopped === true ||
    conv.released === true ||
    isProjectStoppedInDb(db, conv.project || 'personal:' + conv.id)
  );
}

type Transition=ReturnType<typeof ownerStopTransition>;
type Apply=(record:OwnerStopRecord)=>unknown;
/** Uses the already installed conversations/events/dispatcher_meta tables.
 * Policy/status mutations stay in the existing route's synchronous callback. */
export class OwnerStopStore {
  constructor(private store:Store) {}
  /** Durable external fence first. Failure must roll back the main-DB transition;
   * an already committed conservative external hold is never silently removed. */
  beforeStop?:(record:OwnerStopRecord)=>void;
  project(project:string):OwnerStopRecord|null {
    return this.store.readInputs.memo('project-stop:'+project,()=>{
    let row:{data:string}|undefined;
    try{row=this.store.db.prepare('SELECT data FROM dispatcher_meta WHERE id=?').get(projectStopKey(project)) as {data:string}|undefined;}
    catch(e:any){if(/no such table:\s*dispatcher_meta/i.test(String(e?.message||e)))return null;throw e;}
    if(!row)return null;
    try{return JSON.parse(row.data);}
    catch{return {version:0,invalid:'malformed_owner_stop_json'} as unknown as OwnerStopRecord;}
    });
  }
  snapshot(c:Conversation,controls:{laneControl:StopControl;projectControl:StopControl}):StopSnapshot {
    return {laneId:c.id,projectId:c.project,lane:c.ownerStop??null,project:this.project(c.project),...controls};
  }
  private apply(callback:Apply|undefined,record:OwnerStopRecord):void {
    if(callback && Object.prototype.toString.call(callback)==='[object AsyncFunction]')
      throw Error('Owner Stop transaction callback must be synchronous');
    const value=callback?.(structuredClone(record));
    if(value && typeof (value as any).then==='function')throw Error('Owner Stop transaction callback must be synchronous');
  }
  transitionLane(chatId:string,command:OwnerStopCommand,apply?:Apply):Transition {
    return this.store.transaction(()=>{
      const c=this.store.get(chatId);
      if(command.scope!=='lane' || command.targetId!==chatId)return {status:'invalid',reason:'owner_stop_target_mismatch'};
      const result=ownerStopTransition(c.ownerStop,command);
      if(result.status!=='applied')return result;
      if(result.record.stopped)this.beforeStop?.(result.record);
      this.store.update(chatId,{ownerStop:result.record});
      this.store.event(chatId,'owner_stop',result.record.stopped?'Lane stopped by owner':'Lane stop cleared by owner',result.audit);
      this.apply(apply,result.record);
      return result;
    });
  }
  transitionProject(project:string,command:OwnerStopCommand,apply?:Apply):Transition {
    return this.store.transaction(()=>{
      if(command.scope!=='project' || command.targetId!==project)return {status:'invalid',reason:'owner_stop_target_mismatch'};
      const key=projectStopKey(project),result=ownerStopTransition(this.project(project),command);
      if(result.status!=='applied')return result;
      if(result.record.stopped)this.beforeStop?.(result.record);
      this.store.db.prepare('INSERT INTO dispatcher_meta(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
        .run(key,JSON.stringify(result.record));
      this.store.db.prepare('INSERT INTO dispatcher_meta(id,data) VALUES(?,?)')
        .run(key+':audit:'+result.record.revision,JSON.stringify(result.audit));
      this.apply(apply,result.record);
      return result;
    });
  }
}
