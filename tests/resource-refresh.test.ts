import test from 'node:test';
import assert from 'node:assert/strict';
import {ResourceRefresh, resourceChanged, stableSnapshot} from '../ui/resource-refresh.ts';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {LazyDetails} from '../ui/lazy-details.tsx';
import {registerHooks} from 'node:module';
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const emit = (target: EventTarget, name: string, detail?: unknown) => target.dispatchEvent(new CustomEvent(name, {detail}));

test('online resources use 30s fallback; lost stream rearms immediate confirmation then 5s fallback', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 0});
  const target = new EventTarget(); let reads = 0;
  const refresh = new ResourceRefresh(async () => {reads++;}, {target, visibility: target, visible: () => true, online: true});
  t.mock.timers.tick(0); await tick(); assert.equal(reads, 1);
  t.mock.timers.tick(29999); await tick(); assert.equal(reads, 1);
  t.mock.timers.tick(1); await tick(); assert.equal(reads, 2);
  emit(target, 'aw-resource-stream', {online: false});
  t.mock.timers.tick(1000); await tick(); assert.equal(reads, 3);
  t.mock.timers.tick(4999); await tick(); assert.equal(reads, 3);
  t.mock.timers.tick(1); await tick(); assert.equal(reads, 4); refresh.dispose();
});

test('global summaries and scoped resources ignore text packets and unrelated chat changes', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 0});
  const target = new EventTarget(); let global = 0, scoped = 0;
  const options = {target, visibility: target, visible: () => true, online: true};
  const a = new ResourceRefresh(async () => {global++;}, options);
  const b = new ResourceRefresh(async () => {scoped++;}, {...options, chat: 'a'});
  t.mock.timers.tick(0); await tick();
  emit(target, 'aw-resource', {ids: ['a'], list: false, catalog: false});
  t.mock.timers.tick(1000); await tick(); assert.deepEqual([global, scoped], [1, 1]);
  emit(target, 'aw-resource', {ids: ['b'], list: true});
  t.mock.timers.tick(0); await tick(); assert.deepEqual([global, scoped], [2, 1]);
  emit(target, 'aw-resource', {ids: ['a'], list: true});
  t.mock.timers.tick(1000); await tick(); assert.deepEqual([global, scoped], [3, 2]);
  assert(resourceChanged({catalog: true}, 'a'));
  assert(resourceChanged({list: true, ids: []}, 'a')); a.dispose(); b.dispose();
});

test('many invalidations in flight become one follow-up; hidden reads wait for visible catch-up', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 0});
  const target = new EventTarget(); let visible = false, reads = 0, release!: () => void;
  const refresh = new ResourceRefresh(async () => {reads++; if (reads === 1) await new Promise<void>(r => release = r);},
    {target, visibility: target, visible: () => visible, online: true});
  t.mock.timers.tick(60000); await tick(); assert.equal(reads, 0);
  visible = true; emit(target, 'visibilitychange'); t.mock.timers.tick(0); await tick();
  for (let i = 0; i < 12; i++) emit(target, 'aw-resource', {list: true});
  t.mock.timers.tick(2000); await tick(); assert.equal(reads, 1);
  release(); await tick(); t.mock.timers.tick(0); await tick(); assert.equal(reads, 2);
  visible = false; t.mock.timers.tick(30000); await tick(); assert.equal(reads, 2);
  visible = true; emit(target, 'focus'); t.mock.timers.tick(0); await tick(); assert.equal(reads, 3);
  refresh.dispose();
});

test('scope disposal removes subscriptions and late pending reads; metadata never acquires a timer', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 0});
  const target = new EventTarget(); let oldReads = 0, reads = 0, release!: () => void;
  const options = {target, visibility: target, visible: () => true, online: true};
  const old = new ResourceRefresh(async () => {oldReads++; await new Promise<void>(r => release = r);}, {...options, chat: 'old'});
  t.mock.timers.tick(0); await tick(); old.request(); old.dispose(); release(); await tick();
  const meta = new ResourceRefresh(async () => {reads++;}, {...options, chat: 'new', poll: false});
  t.mock.timers.tick(0); await tick();
  t.mock.timers.tick(600000); await tick(); assert.deepEqual([oldReads, reads], [1, 1]);
  emit(target, 'aw-resource', {ids: ['old'], list: true}); t.mock.timers.tick(0); await tick(); assert.equal(reads, 1);
  emit(target, 'aw-resource', {ids: ['new'], list: true}); t.mock.timers.tick(0); await tick(); assert.equal(reads, 2);
  meta.dispose(); emit(target, 'focus'); t.mock.timers.tick(600000); await tick(); assert.equal(reads, 2);
});

test('unchanged responses retain arrays and children, but changed receipt/removed fields stay authoritative', () => {
  const previous = {items: [{id: 'a', unread: true}, {id: 'b', unread: false}], indexErrors: {}, error: 'old'};
  assert.equal(stableSnapshot(previous, structuredClone(previous)), previous);
  const next = {items: [{id: 'a', unread: false}, {id: 'b', unread: false}], indexErrors: {}};
  const accepted = stableSnapshot<any>(previous, next);
  assert.notEqual(accepted, previous); assert.notEqual(accepted.items, previous.items);
  assert.equal(accepted.items[0].unread, false); assert.equal(accepted.items[1], previous.items[1]);
  assert.equal(accepted.indexErrors, previous.indexErrors); assert(!Object.hasOwn(accepted, 'error'));
  assert.deepEqual(stableSnapshot({a: undefined}, {b: undefined}), {b: undefined});
});

test('closed details do not construct heavy children; explicitly open details preserve content', () => {
  let renders = 0;
  const body = () => {renders++; return createElement('pre', null, 'heavy command output');};
  const closed = renderToStaticMarkup(createElement(LazyDetails, {summary: 'Commands', children: body}));
  assert.match(closed, /Commands/); assert(!closed.includes('heavy command output')); assert.equal(renders, 0);
  const open = renderToStaticMarkup(createElement(LazyDetails, {summary: 'Commands', open: true, children: body}));
  assert.match(open, /heavy command output/); assert.equal(renders, 1);
});

test('task groups and task card keep visible labels/counts while closed history/stage bodies stay unmounted', async () => {
  registerHooks({load(url, context, next) {
    return url.endsWith('.css') ? {format: 'module', source: '', shortCircuit: true} : next(url, context);
  }});
  const {UserTaskGroups} = await import('../ui/result-summary.tsx');
  const {TaskCard} = await import('../ui/task-card-compact.tsx');
  const groups = renderToStaticMarkup(createElement(UserTaskGroups, {tasks: {
    version: 1, revision: 'one', items: [
      {id: 'a', workId: 'a', title: 'Visible work', status: 'pending', reason: '', updatedAt: 1},
      {id: 'b', workId: 'b', title: 'Archived long task', status: 'completed', reason: '', updatedAt: 1},
    ],
  }}));
  assert.match(groups, /Visible work/); assert.match(groups, /Completed · 1/);
  assert(!groups.includes('Archived long task'));
  const card = renderToStaticMarkup(createElement(TaskCard, {task: {
    id: 't', title: 'Task', text: 'Goal', updatedAt: 1, status: 'completed',
    stages: [{id: 'stage', title: 'Heavy stage', summary: 'Detailed stage summary', startedAt: 1, status: 'completed'}],
  }}));
  assert.match(card, /Technical stages/); assert(!card.includes('Heavy stage')); assert(!card.includes('Detailed stage summary'));
});
