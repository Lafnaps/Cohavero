import assert from 'node:assert/strict';
import test from 'node:test';
import {mergeProgress, needsProgressPage} from '../ui/progress-state';

test('unchanged polls keep identities; native confirmation replaces fallback without duplicates', () => {
  const first = [{id:'a',text:'pending',source:'event',createdAt:'2026-10-24T00:01:00Z'}];
  assert.equal(mergeProgress(first, structuredClone(first)), first);
  const native = {...first[0],text:'confirmed',source:'native'};
  const next = mergeProgress(first, [native]);
  assert.equal(next.length,1);assert.equal(next[0],native);
  assert.equal(mergeProgress(next, first),next);
  const updated = {...native,text:'completed'};
  assert.equal(mergeProgress(next,[updated])[0],updated);
  assert.deepEqual(mergeProgress(next,[],true),[]);
});

test('automatic progress paging stops at displayed history; explicit older pages remain usable', () => {
  const rows=[{id:'b',createdAt:'2026-10-24T00:02:00Z'}];
  const from='2026-10-24T00:01:00Z';
  assert.equal(needsProgressPage(rows,'older',from),true);
  const earlier={id:'a',createdAt:from};
  const next=mergeProgress(rows,[earlier]);
  assert.equal(needsProgressPage(next,'still-older',from),false);
  assert.equal(needsProgressPage(next,'still-older','2026-10-23T23:00:00Z'),true);
  assert.equal(needsProgressPage(rows,null,from),false);
  assert.equal(needsProgressPage(rows,'older','invalid'),false);
  assert.equal(needsProgressPage([{id:'legacy',createdAt:''}],'older',from),true);
  assert.equal(needsProgressPage(Array(5000).fill(rows[0]),'older',from),false);
  assert.equal(mergeProgress(next,[{id:'z',createdAt:'2026-10-23T22:00:00Z'}]).length,3);
});

test('old native rows do not hide recent progress in another independently paged source', () => {
  const from='2026-10-24T00:01:00Z';
  const native={id:'n',source:'native',createdAt:'2026-10-23T00:00:00Z'};
  const recent={id:'event:2',source:'event',createdAt:'2026-10-24T00:02:00Z'};
  assert.equal(needsProgressPage([native,recent],'older',from),true);
  assert.equal(needsProgressPage([native,recent,{id:'event:1',source:'event',createdAt:from}],'older',from),false);
});
