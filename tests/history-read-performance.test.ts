import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../src/store.ts';
import {historyRevision} from '../src/history-revision.ts';
import {historyPageView,nativeHistoryBinding} from '../src/history-view.ts';
import {revisionJson} from '../src/http.ts';

test('empty pending questions skip the question query while real pending questions still resolve',()=>{
 const s=new Store(':memory:');try {
 const c=s.create({engine:'codex',profile:'test',cwd:'.'});s.event(c.id,'question','Question',{requestId:'pending'});
 const prepare=s.db.prepare.bind(s.db);let queries=0;
 s.db.prepare=((sql:string)=>{if(sql.includes("type='question'"))queries++;return prepare(sql);}) as any;
 assert.deepEqual(s.activitySummary(c.id),{count:1,questions:[]});assert.equal(queries,0);
 assert.equal(s.activitySummary(c.id,['pending']).questions[0].body.requestId,'pending');assert.equal(queries,1);
 }finally{s.close();}
});

test('history validator changes only for relevant messages or attachments and rolls back atomically',()=>{
 const s=new Store(':memory:');try {
 const c=s.create({engine:'codex',profile:'test',cwd:'.'}),other=s.create({engine:'codex',profile:'test',cwd:'.'});
 const rev=()=>JSON.stringify(historyRevision(s.db,c.id));let previous=rev();
 s.event(c.id,'progress','Progress',{});s.reply(other.id,'other-message','other');s.update(c.id,{title:'rename'});assert.equal(rev(),previous);
 s.reply(c.id,'target-message','original');assert.notEqual(rev(),previous);previous=rev();
 s.patchMessage('target-message',{text:'edited'});assert.notEqual(rev(),previous);previous=rev();
 assert.throws(()=>s.transaction(()=>{s.patchMessage('target-message',{text:'rollback'});throw Error('rollback');}));assert.equal(rev(),previous);
 s.db.prepare('DELETE FROM message_journal WHERE id=?').run('target-message');assert.notEqual(rev(),previous);previous=rev();
 s.db.prepare('INSERT INTO attachments VALUES (?,?)').run('file','{}');assert.notEqual(rev(),previous);
 }finally{s.close();}
});

test('stable older page does not contain live clock/notices and native binding omits private task data',()=>{
 const s=new Store(':memory:');try {
 const c=s.create({engine:'codex',profile:'test',cwd:'.',bootstrap:'private',task:'private',nativeId:'native'});
 s.reply(c.id,'some-message','body');const page=historyPageView(s,c.id);
 assert.deepEqual(Object.keys(page).sort(),['attachments','hasMore','messages','oldestCursor']);
 assert.deepEqual(page,historyPageView(s,c.id));const binding=nativeHistoryBinding(c);
 assert.equal(binding.nativeId,'native');assert(!('bootstrap' in binding));assert(!('task' in binding));
 }finally{s.close();}
});

test('conditional history request skips its producer, then reads after an actual edit',async t=>{
 let calls=0,version=1;const server=http.createServer((_req,res)=>revisionJson(res,['history-test',version],()=>{calls++;return {text:'hello'};}));
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 const url='http://127.0.0.1:'+(server.address() as any).port;
 const first=await fetch(url);const tag=first.headers.get('etag')!;assert.deepEqual(await first.json(),{text:'hello'});
 const same=await fetch(url,{headers:{'If-None-Match':tag}});assert.equal(same.status,304);assert.equal(await same.text(),'');assert.equal(calls,1);
 version++;const changed=await fetch(url,{headers:{'If-None-Match':tag}});assert.equal(changed.status,200);await changed.text();assert.equal(calls,2);
});
