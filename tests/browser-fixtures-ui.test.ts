import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceConnection} from '../ui/connection.ts';

test('health settings share the existing connection probe and update after a fresh recovery read',async()=>{
  let calls=0,label='Demo Workstation';
  const connection=new WorkspaceConnection((async()=>{calls++;return Response.json(calls===1?{ok:true,manualMode:true,localHostId:'fixture-local',localHostLabel:label}:{ok:true,localHostId:'fixture-local',localHostLabel:label});}) as typeof fetch);
  await connection.connect();assert.equal(calls,1);assert.deepEqual(connection.snapshot().server,{localHostId:'fixture-local',localHostLabel:'Demo Workstation'});
  label='Recovered Workstation';await connection.recover();assert.equal(calls,2);assert.deepEqual(connection.snapshot().server,{localHostId:'fixture-local',localHostLabel:'Recovered Workstation'});assert.equal(connection.snapshot().phase,'ready');
});
