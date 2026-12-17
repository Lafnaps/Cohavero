import test from 'node:test';
import assert from 'node:assert/strict';
import {laneActivity,resumeAction,executionNoticeText} from '../ui/activity-state';
import {sendManualStep} from '../ui/manual-continuation';

function manualChat():any {
 const c:any={id:'chat',nativeId:'native',engine:'codex',profile:'profile',updatedAt:'2026-11-06T14:00:00.000Z',status:'waiting_owner',autoContinue:false,activeTaskId:'task',error:'Continuation held: autocontinue_disabled'};
 c.activity={version:1,conversationId:c.id,nativeSessionId:c.nativeId,engine:c.engine,profile:c.profile,executionHostId:null,revision:'2026-11-06T14:00:00.000Z',conversationUpdatedAt:c.updatedAt,status:c.status,autoContinue:false,execution:{state:'none',inputId:null,turnId:null},queue:[],openTasks:[{id:'task',origin:'owner',status:'waiting_owner'}],incomingQueue:{workIds:[],recipientConversationId:c.id,blockedBy:null}};
 return c;
}
test('automatic policy pause is neutral and offers an explicit owner step, not the no-op resume',()=>{
 const c=manualChat();
 assert.equal(laneActivity(c).kind,'paused');assert.equal(laneActivity(c).label,'Awaiting command');
 assert(!laneActivity(c).detail?.includes('autocontinue_disabled'));
 assert.equal(resumeAction(c)?.kind,'step');
 assert.equal(laneActivity({...c,status:'running',activity:undefined}).kind,'checking');
 assert.equal(resumeAction(c,1),undefined);
 assert.equal(resumeAction({...c,activity:undefined})?.kind,'compose');
 assert.equal(resumeAction({...c,activity:{...c.activity,conversationId:'foreign'}}),undefined);
 assert.equal(resumeAction({...c,status:'paused_by_owner',activity:undefined}),undefined);
 assert(!executionNoticeText('Continuation held: binding_changed').includes('binding_changed'));
});
test('owner Stop, real questions and dependency waits keep distinct actions',()=>{
 const c=manualChat();
 assert.equal(resumeAction({...c,status:'paused_by_owner'})?.label,'Resume');
 assert.equal(resumeAction({...c,status:'waiting_children'}),undefined);
 const summary='Waiting for colleague result.';
 assert.equal(resumeAction({...c,error:summary,taskState:JSON.stringify({status:'waiting_owner',summary,turnId:'turn'})}),undefined);
});
test('one manual command uses messages, keeps settings, draft and stable id after a lost acknowledgement',async()=>{
 const values=new Map([['aw-draft-chat','Unsaved draft text']]);
 const storage={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>{values.set(k,v);},removeItem:(k:string)=>{values.delete(k);}};
 let sequence=0,lose=true;const calls:any[]=[];
 const post=async(path:string,payload:any)=>{calls.push({path,payload});if(lose){lose=false;throw Error('lost ACK');}};
 const chat={id:'chat',activeTaskId:'task',turnId:'old-turn'};
 await assert.rejects(sendManualStep(chat,post,storage,()=>String(++sequence)));
 await sendManualStep(chat,post,storage,()=>String(++sequence));
 await sendManualStep(chat,post,storage,()=>String(++sequence));
 assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);
 assert.equal(calls[0].path,'/conversations/chat/messages');assert.equal(calls[0].payload.mode,'after_step');
 assert(calls[0].payload.text.includes('Do not resume other tasks'));
 assert.equal(values.get('aw-draft-chat'),'Unsaved draft text');
 await sendManualStep({...chat,turnId:'new-turn'},post,storage,()=>String(++sequence));
 assert.equal(calls.length,3);assert.notEqual(calls[2].payload.id,calls[1].payload.id);
});

