import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';

function fixture(t:any) {
  const store=new Store(':memory:'),mail=new WorkspaceMail(store),service=new WorkspaceInsights(store,mail);
  t.after(()=>store.close());
  const put=(id:string,overrides:Record<string,unknown>={})=>service.document(id,{
    scope:'chat:fixture',project:'Demo',entity:'Writer',kind:'message',createdAt:'2026-10-01T12:00:00.000Z',
    text:'Network check completed',...overrides,
  });
  return {store,mail,service,put};
}

test('search migration preserves indexed history and is safe on repeated initialization',t=>{
  const f=fixture(t);f.put('saved');
  f.store.db.exec('DROP INDEX ux_documents_search_lookup');
  const original=f.store.db.prepare('SELECT data FROM ux_documents ORDER BY id').all();
  const first=new WorkspaceInsights(f.store,f.mail),second=new WorkspaceInsights(f.store,f.mail);
  assert.deepEqual(first.search('check').map(x=>x.id),['saved']);
  assert.deepEqual(second.search('check').map(x=>x.id),['saved']);
  assert.deepEqual(f.store.db.prepare('SELECT data FROM ux_documents ORDER BY id').all(),original);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='ux_documents_search_lookup'").get()!.n,1);
});

test('search page retains prefix AND matching, all filters and the latest 100 limit',t=>{
  const f=fixture(t);
  for(let i=0;i<130;i++)f.put('item-'+i,{createdAt:new Date(Date.UTC(2026,9,1,12,0,i)).toISOString()});
  f.put('other-project',{project:'Other',createdAt:'2026-10-03T12:00:00.000Z'});
  f.put('other-entity',{entity:'Reader',createdAt:'2026-10-02T13:00:00.000Z'});
  f.put('other-kind',{kind:'result',createdAt:'2026-10-02T12:00:00.000Z'});
  f.put('other-term',{text:'Disk check',createdAt:'2026-10-03T14:00:00.000Z'});
  const filtered=f.service.search('che net',{project:'Demo',entity:'Writer',kind:'message',after:'2026-10-01',before:'2026-10-01'});
  assert.equal(filtered.length,100);
  assert.deepEqual(filtered.map(x=>x.id),Array.from({length:100},(_,i)=>'item-'+(129-i)));
  assert.deepEqual(f.service.search('che net',{project:'Other'}).map(x=>x.id),['other-project']);
  assert.deepEqual(f.service.search('che net',{entity:'Reader'}).map(x=>x.id),['other-entity']);
  assert.deepEqual(f.service.search('che net',{kind:'result'}).map(x=>x.id),['other-kind']);
  assert.deepEqual(f.service.search('che net',{after:'2026-10-03'}).map(x=>x.id),['other-project']);
  assert.equal(f.service.search('nonexistentsearchtoken').length,0);
  assert.equal(f.service.search(' ! * ').length,0);
});

test('search reflects changed metadata, removed text and excerpts without returning full text',t=>{
  const f=fixture(t);const text='x'.repeat(120)+' Network check '+'y'.repeat(900);
  f.put('moving',{text});
  const found=f.service.search('che',{project:'Demo'})[0];
  assert.equal(found.id,'moving');assert.equal(found.text,undefined);assert.equal(found.excerpt.length,700);
  assert.ok(found.excerpt.includes('Network check'));
  f.put('moving',{project:'Other',entity:'Reader',kind:'result',text:'Update completed',createdAt:'2026-10-03T12:00:00.000Z'});
  assert.equal(f.service.search('che').length,0);
  assert.deepEqual(f.service.search('upd',{project:'Other',entity:'Reader',kind:'result'}).map(x=>x.id),['moving']);
  f.put('moving',{text:''});assert.equal(f.service.search('upd').length,0);
});
