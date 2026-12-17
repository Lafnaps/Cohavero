import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {HistoryRepository,canonical} from '../src/harness-history/repository.ts';
import {createHistoryReadAPI} from '../src/harness-history/read-api.ts';

const schema=fs.readFileSync(new URL('../src/harness-history/schema.sql',import.meta.url),'utf8');
const fixtures=JSON.parse(fs.readFileSync(new URL('./fixtures/harness-history-fixtures.json',import.meta.url),'utf8'));
const root=process.env.AW_HISTORY_TEST_ROOT || process.env.AW_TEST_ROOT || os.tmpdir();
fs.mkdirSync(root,{recursive:true});
function setup(){
  const dir=fs.mkdtempSync(path.join(root!,'history-'));
  fs.writeFileSync(path.join(dir,'.cohavero-offline-copy.json'),JSON.stringify({kind:'cohavero-offline-migration',version:1}));
  const db=new DatabaseSync(path.join(dir,'target.sqlite'));
  HistoryRepository.initialize(db,schema);return {dir,db,repo:new HistoryRepository(db)};
}
function seed(repo:HistoryRepository){
  repo.transaction(()=>{
    for(const p of fixtures.projects)repo.project(p);
    for(const c of fixtures.conversations)repo.conversation(c);
    for(const v of fixtures.versions){const m=fixtures.messages.find((m:any)=>m.ref.namespace===v.ref.namespace&&m.ref.id===v.ref.id);repo.putMessage(m,v);}
    for(const o of fixtures.occurrences)repo.recordOccurrence(o);
    for(const r of fixtures.replies)repo.recordReply(r);
    for(const o of fixtures.observations)repo.recordObservation(o);
  });
}
test('repository: complete fixture is idempotent; immutable drift conflicts and rolls back',()=>{
  const {db,repo}=setup();try{
    seed(repo);const before=canonical(db.prepare('SELECT * FROM history_source_occurrences').all());seed(repo);
    assert.equal(canonical(db.prepare('SELECT * FROM history_source_occurrences').all()),before);
    const source=structuredClone(fixtures.occurrences[0]);source.payload.drift=true;
    assert.throws(()=>repo.recordOccurrence(source),/Immutable history identity conflict/);
    const m=structuredClone(fixtures.messages[0]);m.ref.id='atomic-rollback';m.position=99;
    const v={...structuredClone(fixtures.versions[0]),ref:{...m.ref,version:1}};
    const occurrence={...structuredClone(fixtures.occurrences[0]),message:v.ref};
    assert.throws(()=>repo.recordMessage(m,v,occurrence),/conflict/);
    assert.throws(()=>repo.getMessage(m.ref),/not found/);
    assert.equal(repo.integrity().ok,true);
  }finally{db.close();}
});
test('API: namespaced IDs, versions, multi-input links, bounded keyset pages and authorization',async()=>{
  const {db,repo}=setup();try{
    seed(repo);const api=createHistoryReadAPI(repo,p=>p===fixtures.projects[0].projectId);
    const chat=fixtures.conversations[0].ref;
    const page=await api.listMessages(chat,{limit:2});assert.deepEqual(page.items.map(m=>m.position),[40,50]);assert.equal(page.hasMore,true);
    const next=await api.listMessages(chat,{limit:2,before:page.nextCursor!});assert.deepEqual(next.items.map(m=>m.position),[20,30]);
    assert.equal((await api.getMessage({namespace:'workspace',id:'steer:2'})).current.ref.version,2);
    assert.equal((await api.getMessage({namespace:'workspace',id:'steer:2'},1)).current.ref.version,1);
    assert.equal((await api.getSources(fixtures.versions[0].ref)).length,2);
    assert.equal((await api.getReplyLinks({namespace:'workspace',id:'item_42',version:1})).length,2);
    assert.equal((await api.getMessage({namespace:'legacy:archive-a',id:'owner-old-id'})).ref.namespace,'legacy:archive-a');
    await assert.rejects(()=>api.listMessages(chat,{limit:201}),/Limit/);
    await assert.rejects(()=>api.listMessages(chat,{limit:2,before:'invalid'}),/cursor/i);
    const deny=createHistoryReadAPI(repo,()=>false);await assert.rejects(()=>deny.getMessage(fixtures.messages[0].ref),/not found/);
    const observations=await api.getConversationObservations(chat,{limit:2});assert.equal(observations.items.length,2);assert.equal(observations.hasMore,true);
    const older=await api.getConversationObservations(chat,{limit:2,before:observations.nextCursor!});assert.equal(older.items.length,2);
    assert.equal(new Set([...observations.items,...older.items].map(o=>o.ref.id)).size,4);
    await assert.rejects(()=>deny.getConversationObservations(chat),/not found/);
  }finally{db.close();}
});
test('usage/context/bundle keep zeros, unknown, raw extensions and nonadditive semantics',()=>{
  const {db,repo}=setup();try{
    seed(repo);
    for(const o of fixtures.observations)assert.deepEqual(repo.getObservations(o.scope).find(x=>x.ref.id===o.ref.id)?.payload,o.payload);
    const invalid=structuredClone(fixtures.observations.find((o:any)=>o.kind==='usage'));invalid.ref.id='negative';invalid.payload.normalized.inputTokens=-1;
    assert.throws(()=>repo.recordObservation(invalid),/Invalid usage/);
    const context=fixtures.observations.find((o:any)=>o.kind==='context_snapshot');assert.equal(context.payload.inputTokens,120);
    assert.equal(db.prepare("SELECT count(*) AS n FROM history_observations WHERE kind='human_viewed' OR json_extract(payload_json,'$.fact')='context_included'").get()!.n,0);
  }finally{db.close();}
});
test('observation conversation index preserves rowid cursors, hidden kinds and exact payloads',()=>{
  const {db,repo}=setup();try {
    seed(repo);const chat=fixtures.conversations[0].ref,other={...chat,id:'other-conversation'};
    repo.conversation({...fixtures.conversations[0],ref:other});
    repo.transaction(()=>{for(let i=0;i<120;i++)repo.recordObservation({ref:{namespace:'indexed-observations',id:'record-'+i},
      conversation:i%3?chat:other,kind:i%11===0?'tool':i%13===0?'legacy_event':'run',scope:{kind:'session',...chat},
      observedAt:null,source:{surface:'fixture',adapterVersion:'1'},payload:{ordinal:i,unknown:null,zero:0}});});
    const collect=()=>{const items:any[]=[];let before:string|undefined;do {const page=repo.getConversationObservations(chat,{limit:7,before});items.push(...page.items);before=page.nextCursor??undefined;}while(before);return items;};
    db.exec('DROP INDEX history_observations_conversation');const before=collect();
    db.exec(fs.readFileSync(new URL('../src/harness-history/delta-schema.sql',import.meta.url),'utf8'));
    db.exec(fs.readFileSync(new URL('../src/harness-history/read-indexes.sql',import.meta.url),'utf8'));
    assert.deepEqual(collect(),before);assert(before.every(o=>o.conversation.namespace===chat.namespace&&o.conversation.id===chat.id&&!['tool','legacy_event'].includes(o.kind)));
    const plan=db.prepare("EXPLAIN QUERY PLAN SELECT rowid,* FROM history_observations WHERE conversation_namespace=? AND conversation_id=? AND rowid<? AND kind NOT IN ('legacy_event','tool') ORDER BY rowid DESC LIMIT 8").all(chat.namespace,chat.id,9223372036854775807n) as any[];
    assert(plan.some(row=>row.detail.includes('history_observations_conversation')));assert(!plan.some(row=>row.detail.includes('TEMP B-TREE')));
    const first=repo.getConversationObservations(chat,{limit:7});
    repo.recordObservation({ref:{namespace:'indexed-observations',id:'newest'},conversation:chat,kind:'run',scope:{kind:'session',...chat},observedAt:null,source:{surface:'fixture',adapterVersion:'1'},payload:{afterFirstPage:true}});
    assert.deepEqual(repo.getConversationObservations(chat,{limit:7,before:first.nextCursor!}).items,before.slice(7,14));
  }finally{db.close();}
});
test('project projection CAS includes source hash; rename preserves messages',()=>{
  const {db,repo}=setup();try{
    seed(repo);const p=fixtures.projects[0],renamed={...p,name:'Another name',manifestRevision:'2',manifestSourceHash:'c'.repeat(64)};
    assert.throws(()=>repo.project(renamed,{revision:p.manifestRevision,sourceHash:'wrong'}),/revision conflict/);
    assert.equal(repo.project(renamed,{revision:p.manifestRevision,sourceHash:p.manifestSourceHash}),'updated');
    assert.equal(db.prepare('SELECT count(*) AS n FROM history_messages').get()!.n,5);
  }finally{db.close();}
});
