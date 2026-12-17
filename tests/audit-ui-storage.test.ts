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
