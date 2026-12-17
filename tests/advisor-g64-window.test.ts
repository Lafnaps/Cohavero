import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {projectActivity} from '../src/activity-projection.ts';
import {messageWindow} from '../src/message-window.ts';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {mergeChatDelta} from '../ui/chat-delta.ts';
import {acceptWorkspaceDetail,validActivity} from '../ui/attention-state.ts';
function fixture(){
 const store=new Store(':memory:'),mail=new WorkspaceMail(store),cache=new ChatDeltaCache();
 const c=store.create({engine:'gemini',profile:'.fixture',nativeId:'native-fixture',cwd:'.',status:'completed'});
 const runtime:any={agents:new Set(),starting:new Set(),leases:new Set(),pumping:new Set(),finishing:new Set(),changing:new Set(),recovering:new Set(),mailReservations:new Set(),shuttingDown:false,dispatcherStopped:true,dispatcherEnabled:false,engineHeld:false,specs:()=>[]};
 const conversation=()=>{const c=store.get(c0.id),attention=store.ownerAttention.project(c,[]);return {...c,attention,activity:projectActivity(store,mail,c,attention,runtime)};};const c0=c;
 const read=(since='')=>{const page=messageWindow(store,c.id);const {messages,...meta}=page;return {conversation:conversation(),serverNow:'2026-11-18T20:00:00.000Z',...meta,...cache.page(c.id,page.windowKey,messages,since),pendingRequests:[],attachments:{}};};
 return {store,c,read};
}
test('real Store message revision survives independently older activity metadata',()=>{
 const f=fixture();try{
 f.store.reply(f.c.id,'old','old');const before=f.read();
 // Explicit counterfactual transport metadata order; message state/window/delta are actual Store output.
 before.conversation.activity.revision='2026-11-18T19:59:59.900Z';
 f.store.reply(f.c.id,'answer','first');f.store.patchMessage('answer',{text:'complete answer'});
 const wire=f.read(before.messageRevision);wire.conversation.activity.revision='2026-11-18T19:59:59.800Z';
 assert.equal(wire.conversation.updatedAt,before.conversation.updatedAt);
 assert(validActivity(wire.conversation,wire.conversation.activity));assert(wire.messageDelta.upserts.some((x:any)=>x.id==='answer'));
 const incoming=mergeChatDelta(before,wire),after=acceptWorkspaceDetail(before,incoming,10);
 assert.equal(after.messages.find((m:any)=>m.id==='answer')?.text,'complete answer');
 assert.equal(after.messageRevision,wire.messageRevision);
 assert.equal(after.conversation.activity.revision,before.conversation.activity.revision);
 }finally{f.store.close();}
});
test('old response/sample and changed native identity do not combine a foreign timeline with retained metadata',()=>{
 const f=fixture();try{
 f.store.reply(f.c.id,'old','old');const before=f.read();before.conversation.activity.revision='2026-11-18T19:59:59.900Z';
 f.store.reply(f.c.id,'new','new');const incoming=f.read();incoming.conversation.activity.revision='2026-11-18T19:59:59.800Z';
 assert.equal(acceptWorkspaceDetail(before,{...incoming,serverNow:'2026-11-18T19:59:00.000Z'},20).messageRevision,before.messageRevision);
 const foreign=structuredClone(incoming);foreign.conversation.nativeId='different-native';foreign.conversation.activity.nativeSessionId='different-native';
 assert.equal(acceptWorkspaceDetail(before,foreign,30).messageRevision,before.messageRevision);
 }finally{f.store.close();}
});

