import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
// These pure boundary helpers live beside the hook. CSS is not exercised by
// this Node test; production imports remain unchanged.
registerHooks({load(url, context, next) {
  return url.endsWith('.css') ? {format: 'module', source: '', shortCircuit: true} : next(url, context);
}});
const {insightsRoute, scopedInsights, acceptInsights} = await import('../ui/unread-insights.ts');
const {groupUnread} = await import('../ui/unread-groups.ts');

test('summary route carries exact selected chat and valid DB window; full view stays lazy and unscoped', () => {
  assert.equal(insightsRoute(), '/insights?view=summary');
  const route = insightsRoute({chat: 'a/b & c', from: 120});
  const q = new URLSearchParams(route.split('?')[1]);
  assert.equal(q.get('chat'), 'a/b & c'); assert.equal(q.get('from'), '120');
  for (const from of [undefined, 0, -1, NaN, 1.5]) assert(!insightsRoute({chat: 'a', from}).includes('from='));
  assert.equal(insightsRoute({from: 120}), '/insights?view=summary');
  assert.equal(insightsRoute({chat: 'a', from: 120, full: true}), '/insights?limit=150');
});

test('chat switch drops old read receipts but retains global active and all unread/deferred/history buckets', () => {
  const items = [
    {topic: 'read-old', kind: 'result', chat: 'a', unread: false, held: false},
    {topic: 'new', kind: 'result', chat: 'b', unread: true, held: false},
    {topic: 'held', kind: 'result', chat: 'a', unread: true, held: true},
    {topic: 'native:history', kind: 'result', status: 'history', unread: true},
    {topic: 'question', kind: 'question', chat: 'a'},
    {topic: 'blocked', kind: 'blocked', chat: 'c'},
    {topic: 'work', kind: 'work', chat: 'd'},
  ];
  const state = {route: insightsRoute({chat: 'a'}), ready: true, error: 'old error', items};
  const next = scopedInsights(state, insightsRoute({chat: 'b'}));
  assert.deepEqual(next.items.map((item: any) => item.topic), ['new', 'held', 'native:history', 'question', 'blocked', 'work']);
  assert.deepEqual(groupUnread(next.items), groupUnread(items));
  assert.equal(next.ready, false); assert.equal(next.error, ''); assert.equal(state.items, items);
});

test('expanding the same chat window keeps confirmed receipt objects while awaiting the larger page', () => {
  const item = {topic: 'result:x', seq: 8, kind: 'result', chat: 'a', unread: false, held: false};
  const state = {route: insightsRoute({chat: 'a', from: 200}), ready: true, items: [item]};
  assert.equal(scopedInsights(state, state.route), state);
  const next = scopedInsights(state, insightsRoute({chat: 'a', from: 100}));
  assert.equal(next.items, state.items); assert.equal(next.items[0], item); assert.equal(next.ready, false);
});

test('late response from another chat cannot overwrite the current scope or its receipts', () => {
  const a = insightsRoute({chat: 'a'}), b = insightsRoute({chat: 'b'});
  const current = {route: b, ready: true, items: [{topic: 'result:b', seq: 4, unread: false}]};
  assert.equal(acceptInsights(current, {items: [{topic: 'result:a', seq: 5}]}, a), current);
  const receipt = {topic: 'result:b', seq: 6, unread: false, held: true, text: 'Exact result'};
  const accepted = acceptInsights(current, {items: [receipt], indexing: true, indexErrors: {P: 'unavailable'}}, b);
  assert.equal(accepted.items[0], receipt); assert.equal(accepted.ready, true);
  assert.equal(accepted.indexing, true); assert.deepEqual(accepted.indexErrors, {P: 'unavailable'});
});
