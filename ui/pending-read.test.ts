import test from 'node:test';import assert from 'node:assert/strict';
import {readPendingInputs} from './pending-read';
test('pending display consumers share only one concurrent GET; refresh and other conversations stay independent',async()=>{
 let calls=0,finish!:(v:any)=>void;
 const api=async()=>{calls++;return new Promise(resolve=>{finish=resolve;});};
 const cancel=new AbortController();
 const first=readPendingInputs(api,'A',{signal:cancel.signal});
 const rejected=assert.rejects(first,{name:'AbortError'});
 const second=readPendingInputs(api,'A');assert.equal(calls,1);cancel.abort();finish({items:['A']});
 await rejected;assert.deepEqual(await second,{items:['A']});
 const fresh=readPendingInputs(api,'A');assert.equal(calls,2);finish({items:[]});await fresh;
 const other=readPendingInputs(api,'B');assert.equal(calls,3);finish({items:['B']});await other;
});
test('a failed shared pending read is evicted and never treated as an empty confirmed queue',async()=>{
 let calls=0;const api=async()=>{calls++;throw Error('not confirmed');};
 await Promise.all([assert.rejects(readPendingInputs(api,'A'),/not confirmed/),assert.rejects(readPendingInputs(api,'A'),/not confirmed/)]);
 assert.equal(calls,1);await assert.rejects(readPendingInputs(api,'A'),/not confirmed/);assert.equal(calls,2);
});
