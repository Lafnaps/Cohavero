import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LocalStore} from '../ui/local-store.ts';
function fixture(){
  const rows=new Map<string,string>();let failure=false;
  const s=new LocalStore(()=>{if(failure)throw Error('denied');return {getItem:(k:string)=>rows.get(k)??null,setItem:(k:string,v:string)=>{rows.set(k,v);},removeItem:(k:string)=>{rows.delete(k);}};});
  return {s,rows,deny:()=>{failure=true;},allow:()=>{failure=false;}};
}
test('quota failure retains a new draft independently for each chat',()=>{
  const f=fixture();f.s.setItem('a','old');f.deny();f.s.setItem('a','new');f.s.setItem('b','other');assert.equal(f.s.getItem('a'),'new');assert.equal(f.s.getItem('b'),'other');assert.equal(f.rows.get('a'),'old');assert(f.s.warning());
});
test('denied reads use last confirmed value without throwing',()=>{
  const f=fixture();f.rows.set('draft','saved');assert.equal(f.s.getItem('draft'),'saved');f.deny();assert.equal(f.s.getItem('draft'),'saved');assert.equal(f.s.getItem('missing'),null);
});
test('failed deletion never resurrects an acknowledged intent in this tab',()=>{
  const f=fixture();f.s.setItem('intent','same-id');f.deny();f.s.removeItem('intent');f.allow();assert.equal(f.s.getItem('intent'),null);assert.equal(f.rows.get('intent'),'same-id');f.s.removeItem('intent');assert(!f.rows.has('intent'));
});
test('recovering storage does not replace unsaved content with older bytes',()=>{
  const f=fixture();f.s.setItem('draft','old');f.deny();f.s.setItem('draft','new');f.allow();assert.equal(f.s.getItem('draft'),'new');f.s.setItem('draft','edited');assert.equal(f.rows.get('draft'),'edited');f.rows.set('draft','another tab');assert.equal(f.s.getItem('draft'),'another tab');
});
test('uncertain intent ID remains available across local storage failure',()=>{
  const f=fixture();f.deny();f.s.setItem('intent',JSON.stringify({id:'request-1',text:'sent'}));assert.equal(JSON.parse(f.s.getItem('intent')!).id,'request-1');f.allow();assert.equal(JSON.parse(f.s.getItem('intent')!).id,'request-1');
});
test('storage warning is asynchronous and issued once per tab',async()=>{
  const f=fixture();let count=0;const dispose=f.s.subscribe(()=>count++);f.deny();f.s.getItem('a');f.s.setItem('b','x');assert.equal(count,0);await Promise.resolve();assert.equal(count,1);dispose();f.s.removeItem('a');await Promise.resolve();assert.equal(count,1);
});

function enumerableStore() {
  const rows = new Map<string, string>();
  const mode = {full: false, denied: false};
  function checkWrite() {
    if (mode.full) throw new DOMException('Full', 'QuotaExceededError');
  }
  const store = new LocalStore(() => {
    if (mode.denied) throw new DOMException('Denied', 'SecurityError');
    return {
      get length() { return rows.size; },
      key: i => [...rows.keys()][i] ?? null,
      getItem: k => rows.get(k) ?? null,
      setItem(k, v) { checkWrite(); rows.set(k, v); },
      removeItem(k) { checkWrite(); rows.delete(k); },
    };
  });
  return {store, rows, mode};
}

test('listKeys uses live storage for the exact prefix, ignoring stale cached rows', () => {
  const {store, rows} = enumerableStore();
  store.setItem('work:old', 'cached');
  rows.delete('work:old');
  rows.set('work:active', '');
  rows.set('worker:other', 'unrelated');
  assert.deepEqual(store.listKeys('work:'), {ok: true, supported: true, keys: ['work:active']});
  assert.equal(store.warning(), false);
});

test('listKeys overlays quota failures without duplicating updates or reviving deletions', () => {
  const {store, rows, mode} = enumerableStore();
  rows.set('work:update', 'old');
  rows.set('work:remove', 'old');
  mode.full = true;
  assert.equal(store.setItem('work:new', ''), false);
  assert.equal(store.setItem('work:update', 'new'), false);
  assert.equal(store.removeItem('work:remove'), false);
  store.setItem('other:new', 'unrelated');
  assert.deepEqual(store.listKeys('work:'), {ok: true, supported: true, keys: ['work:update', 'work:new']});
  assert.equal(store.getItem('work:remove'), null);
  assert.equal(store.getItem('work:update'), 'new');
  assert.equal(rows.get('work:remove'), 'old');
  assert.equal(rows.has('work:new'), false);
  mode.full = false;
  assert.equal(store.setItem('work:new', 'saved'), true);
  assert.equal(store.removeItem('work:remove'), true);
  rows.delete('work:new');
  rows.set('work:remove', 'another tab');
  assert.deepEqual(store.listKeys('work:').keys, ['work:update', 'work:remove']);
});

test('listKeys on SecurityError overlays pending changes even after readLatest refreshed the cache', () => {
  const {store, mode} = enumerableStore();
  store.setItem('work:keep', 'cached');
  store.setItem('work:remove', 'old');
  store.setItem('other:keep', 'cached');
  mode.full = true;
  store.removeItem('work:remove');
  store.setItem('work:new', 'pending');
  assert.deepEqual(store.readLatest('work:remove'), {ok: true, value: 'old'});
  assert.deepEqual(store.readLatest('work:new'), {ok: true, value: null});
  mode.denied = true;
  assert.deepEqual(store.listKeys('work:'), {ok: false, supported: true, keys: ['work:keep', 'work:new']});
  assert.equal(store.getItem('work:new'), 'pending');
  assert.equal(store.getItem('work:remove'), null);
});

test('listKeys discards partial enumeration if key access is revoked mid-read', () => {
  const store = new LocalStore(() => ({
    length: 2,
    key(i) {
      if (i === 0) return 'work:partial';
      throw new DOMException('Denied', 'SecurityError');
    },
    getItem: () => 'saved',
    setItem() {},
    removeItem() {},
  }));
  assert.equal(store.getItem('work:cached'), 'saved');
  assert.deepEqual(store.listKeys('work:'), {ok: false, supported: true, keys: ['work:cached']});
  assert.equal(store.warning(), true);
});

test('failed atomic composer operations leave listKeys and live values unchanged', () => {
  const {store, rows, mode} = enumerableStore();
  rows.set('item:old', 'saved');
  mode.full = true;
  assert.equal(store.trySetItem('item:new', 'unsaved'), false);
  assert.equal(store.tryRemoveItem('item:old'), false);
  assert.deepEqual(store.listKeys('item:').keys, ['item:old']);
  assert.equal(store.getItem('item:new'), null);
  assert.equal(store.getItem('item:old'), 'saved');
});

test('listKeys preserves the legacy composer fallback without length/key even with pending writes', () => {
  const f = fixture();
  const unsupported = {ok: true, supported: false, keys: []};
  assert.deepEqual(f.s.listKeys('item:'), unsupported);
  f.deny();
  f.s.setItem('item:pending', 'pending');
  f.allow();
  assert.deepEqual(f.s.listKeys('item:'), unsupported);
  assert.equal(f.s.getItem('item:pending'), 'pending');
});
