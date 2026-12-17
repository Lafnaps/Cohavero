import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {CatalogReadCache,readCatalogBytes,readCatalogText} from '../src/catalog-read-cache.ts';
import {header} from '../src/catalog.ts';
import {WorkspaceMail,type Work} from '../src/workspace-mail.ts';
import {laneResumeBlocker} from '../src/incoming-admission.ts';

function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'read-inputs-')),file=path.join(dir,'db.sqlite');
  const store=new Store(file),c=store.create({engine:'codex',profile:'.codex',cwd:dir});
  return {dir,file,store,c,close(){store.close();fs.rmSync(dir,{recursive:true,force:true});}};
}
test('immutable shared read inputs; action/default gets remain detached and fresh',()=>{
  const f=fixture();try {
    const {store,c}=f;
    store.readInputs.run(()=>{
      assert.equal(store.get(c.id),store.get(c.id));
      assert.throws(()=>{store.get(c.id).pool.push('poison');},TypeError);
      assert.throws(()=>store.update(c.id,{title:'write in GET'}),/read-input projection/);
    });
    const first=store.get(c.id);first.pool.push('detached');assert.equal(store.get(c.id).pool.length,0);
    store.update(c.id,{title:'new',ownerStop:{stopped:true} as any});
    assert.equal(store.readInputs.run(()=>store.get(c.id)).title,'new');
    assert.equal(store.readInputs.run(()=>store.get(c.id)).ownerStop?.stopped,true);
  }finally{f.close();}
});
test('raw same-connection writes, rollback and schema invalidation do not rely on updatedAt',()=>{
  const f=fixture();try {
    const {store,c}=f;store.readInputs.run(()=>store.get(c.id));
    store.db.prepare("UPDATE conversations SET data=json_set(data,'$.title','raw') WHERE id=?").run(c.id);
    assert.equal(store.readInputs.run(()=>store.get(c.id)).title,'raw');
    assert.throws(()=>store.transaction(()=>{store.update(c.id,{title:'rolled'});throw Error('rollback');}));
    assert.equal(store.readInputs.run(()=>store.get(c.id)).title,'raw');
    store.db.exec('CREATE TABLE extra(id TEXT)');assert.equal(store.readInputs.run(()=>store.get(c.id)).title,'raw');
  }finally{f.close();}
});
test('external commit during a projection retries pinned snapshot and publishes fresh exact Stop',()=>{
  const f=fixture(),writer=new DatabaseSync(f.file);try {
    const {store,c}=f;let calls=0;
    store.readInputs.run(()=>store.get(c.id));
    const value=store.readInputs.run(()=>{
      const old=store.get(c.id);calls++;
      if(calls===1)writer.prepare("UPDATE conversations SET data=json_set(data,'$.ownerStop',json(?)) WHERE id=?")
        .run(JSON.stringify({stopped:true,revision:4}),c.id);
      return old;
    });
    assert.equal(calls,2);assert.equal(value.ownerStop?.stopped,true);assert.equal(store.readInputs.counters.retries,1);
  }finally{writer.close();f.close();}
});
test('throw, nesting, existing transaction and async misuse always tear down',()=>{
  const f=fixture();try {
    const {store,c}=f;
    assert.throws(()=>store.readInputs.run(()=>{store.readInputs.run(()=>store.get(c.id));throw Error('read failed');}),/read failed/);
    assert.equal(store.readInputs.active,false);assert.equal(store.db.isTransaction,false);
    assert.throws(()=>store.readInputs.run(()=>Promise.resolve(1)),/synchronous/);
    assert.throws(()=>store.readInputs.run(()=>store.readInputs.run(()=>Promise.resolve(1))),/synchronous/);
    store.transaction(()=>assert.throws(()=>store.readInputs.run(()=>Promise.resolve(1)),/synchronous/));
    let started=false;
    assert.throws(()=>store.readInputs.run(async()=>{started=true;}),/synchronous/);assert.equal(started,false);
    assert.equal(store.readInputs.active,false);
    store.transaction(()=>store.readInputs.run(()=>{assert.equal(store.readInputs.active,false);store.update(c.id,{title:'action'});}));
    assert.equal(store.get(c.id).title,'action');
    assert.throws(()=>store.readInputs.run(()=>store.db.prepare("UPDATE conversations SET data='bad' WHERE id=?").run(c.id)),/readonly/);
    assert.equal(store.get(c.id).title,'action');
  }finally{f.close();}
});
test('malformed data is not cached as empty; non-DB clock and runtime reads stay current',()=>{
  const f=fixture();try {
    const {store,c}=f;let now=1,live=false;
    const read=()=>store.readInputs.run(()=>({c:store.get(c.id),now,live}));
    assert.equal(read().now,1);now=20;live=true;assert.equal(read().now,20);assert.equal(read().live,true);
    store.db.prepare("UPDATE conversations SET data='{' WHERE id=?").run(c.id);
    assert.throws(read,SyntaxError);assert.equal(store.readInputs.active,false);
    store.db.prepare('UPDATE conversations SET data=? WHERE id=?').run(JSON.stringify(c),c.id);
    assert.equal(read().c.id,c.id);
  }finally{f.close();}
});
test('coarse epoch invalidates unrelated writes but nested reuse survives',()=>{
  const f=fixture();try {
    const {store,c}=f;store.readInputs.run(()=>{for(let i=0;i<50;i++)store.get(c.id);});
    const misses=store.readInputs.counters.misses;
    store.readInputs.run(()=>store.get(c.id));assert.equal(store.readInputs.counters.misses,misses);
    store.db.prepare('INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)').run(c.id,'log','','{}','now');
    store.readInputs.run(()=>{for(let i=0;i<50;i++)store.get(c.id);});
    assert.equal(store.readInputs.counters.misses,misses+2);
  }finally{f.close();}
});
test('catalog edit, rename, disappearance, recovery and action fresh bypass',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-inputs-')),file=path.join(dir,'charter.md');
  const cache=new CatalogReadCache();try {
    fs.writeFileSync(file,'---\nentity: A\n---\n');
    assert.equal(cache.run(()=>header(file)).entity,'A');
    const bytes=cache.run(()=>readCatalogBytes(file));bytes.fill(0);
    assert.equal(cache.run(()=>header(file)).entity,'A');
    fs.writeFileSync(file+'.next','---\nentity: B\n---\n');fs.renameSync(file+'.next',file);
    assert.equal(cache.run(()=>header(file)).entity,'B');
    fs.unlinkSync(file);assert.throws(()=>cache.run(()=>header(file)));
    fs.writeFileSync(file,'---\nentity: C\n---\n');assert.equal(cache.run(()=>header(file)).entity,'C');
    assert.throws(()=>cache.run(()=>{throw Error('exit');}));assert.equal(header(file).entity,'C');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('same-stat external edits are bounded to 1s for display; action bypass reads bytes immediately',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-stat-')),file=path.join(dir,'a');let now=0;
  const cache=new CatalogReadCache(()=>now),stat=fs.statSync;
  try {
    fs.writeFileSync(file,'A');const frozen=stat(file,{bigint:true});
    fs.statSync=((p:any,...args:any[])=>String(p)===file?frozen:(stat as any)(p,...args)) as any;
    assert.equal(cache.run(()=>readCatalogText(file)),'A');fs.writeFileSync(file,'B');
    assert.equal(readCatalogText(file),'B');now=999;assert.equal(cache.run(()=>readCatalogText(file)),'A');
    now=1000;assert.equal(cache.run(()=>readCatalogText(file)),'B');
  }finally{fs.statSync=stat;fs.rmSync(dir,{recursive:true,force:true});}
});
test('active Work remains global to recipient; exact terminal input provenance survives filtering',()=>{
  const f=fixture();try {
    const {store,c}=f,mail=new WorkspaceMail(store);
    const insert=(id:string,status:Work['status'],chat:string)=>{
      const w={id,key:id,from:'owner',to:'recipient',origin:undefined,status,conversationId:chat,
        kind:'task',reason:'',updatedAt:1,createdAt:1,attachments:[],root:id,parent:null,text:id,
        fingerprint:'fixture',replyTo:null,depth:0} as Work;
      store.db.prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)').run(id,'owner',id,w.to,null,status,JSON.stringify(w));return w;
    };
    const terminal=insert('terminal','completed',c.id);insert('foreign-active','uncertain','other-chat');
    insert('unrelated-archive','completed','third-chat');
    const pending=[{id:'pending',role:'user' as const,status:'accepted' as const,workId:terminal.id}],context={busy:false};
    const before=laneResumeBlocker(c,pending,mail.list(),'revision',context);
    const after=store.readInputs.run(()=>{
      const active=mail.activeWorks();assert.equal(active.length,1);
      assert.equal(active.find(w=>w.to==='recipient'&&mail.blocksRecipient(w))?.id,'foreign-active');
      const exact=mail.get(terminal.id);assert.equal(exact.status,'completed');
      return laneResumeBlocker(store.get(c.id),pending,[...active,exact],'revision',context);
    });
    assert.deepEqual(after,before);assert.equal(after?.code,'RESULT_UNKNOWN');
    store.db.prepare("UPDATE workspace_work SET status='completed',data=json_set(data,'$.status','completed') WHERE id='foreign-active'").run();
    assert.equal(store.readInputs.run(()=>mail.activeWorks()).length,0);
    assert.equal(mail.get('foreign-active').status,'completed');
  }finally{f.close();}
});
test('catalog nested async misuse rejects and total byte budget evicts without changing reads',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-budget-')),cache=new CatalogReadCache(()=>0,16);
  try {
    assert.throws(()=>cache.run(()=>cache.run(()=>Promise.resolve(1))),/synchronous/);
    for(let i=0;i<5;i++){const file=path.join(dir,String(i));fs.writeFileSync(file,'0123456789');assert.equal(cache.run(()=>readCatalogText(file)),'0123456789');}
    assert.equal(cache.statistics().entries,1);assert.equal(cache.statistics().bytes,10);
    assert.equal(cache.run(()=>readCatalogText(path.join(dir,'0'))),'0123456789');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
