import {nativeChildrenState} from './native-children-state';
type Session = {id:string;status:string;title?:string;entity?:string;project?:string};
// Initial snapshots and repeated polls do not produce alerts. Interrupted/failed
// sessions are not successful completions. Reconnects retain the previous state.
export class CompletionTracker {
  private previous=new Map<string,string>();
  update(sessions:Session[]) {
    const status=(s:Session)=>nativeChildrenState(s)?'waiting_children':s.status;
    const completed=sessions.filter(s=>status(s)==='completed' &&
      ['running','queued','waiting_owner','waiting_children','waiting_quota','retry_wait','reconciling'].includes(this.previous.get(s.id)||''));
    this.previous=new Map(sessions.map(s=>[s.id,status(s)]));
    return completed;
  }
}
