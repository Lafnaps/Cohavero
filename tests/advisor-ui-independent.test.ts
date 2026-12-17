import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {projectActivity} from '../src/activity-projection.ts';
import {acceptWorkspaceDetail} from '../ui/attention-state.ts';
test('independent UI merge boundary: stale sample cannot smuggle messages; foreign identity never reuses old activity',()=>{
 const store=new Store(':memory:');try{
 const mail=new WorkspaceMail(store),c=store.create({engine:'gemini',profile:'.private',nativeId:'native',cwd:'.',status:'completed'});
 const runtime:any={agents:new Set(),starting:new Set(),leases:new Set(),pumping:new Set(),finishing:new Set(),changing:new Set(),recovering:new Set(),mailReservations:new Set(),shuttingDown:false,dispatcherStopped:true,dispatcherEnabled:false,engineHeld:false,specs:()=>[]};
 const snapshot=(conversation:any,at:string,text:string)=>{
   const activity=projectActivity(store,mail,conversation,store.ownerAttention.project(conversation,[]),runtime);activity.revision=at;
   return {conversation:{...conversation,activity},messages:[{id:text,text}],serverNow:'2026-11-18T20:00:00Z',messageRevision:text};
 };
 const old=snapshot(c,'2026-11-18T19:59:59Z','old');
 const next=snapshot(c,'2026-11-18T19:59:58Z','new');
 assert.equal(acceptWorkspaceDetail(old,next,1).messageRevision,'new');
 for(const [key,value] of [['nativeId','different'],['profile','.different'],['engine','codex'],['executionHostId','different']]){
   const foreign=snapshot({...c,[key]:value},'2026-11-18T19:59:58Z','foreign');
   assert.equal(acceptWorkspaceDetail(old,foreign,2).messageRevision,'old',key);
 }
 const stale={...next,serverNow:'2026-11-18T19:59:00Z'};
 assert.equal(acceptWorkspaceDetail(old,stale,3).messageRevision,'old');
 const earlier={...next,conversation:{...next.conversation,updatedAt:'2000-01-01T00:00:00Z'}};
 assert.equal(acceptWorkspaceDetail(old,earlier,4).messageRevision,'old');
 }finally{store.close();}
});
