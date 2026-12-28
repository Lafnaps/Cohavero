import assert from 'node:assert/strict';
import http from 'node:http';
import test, {type TestContext} from 'node:test';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {pendingInputs, resolveActiveOwnerRequest} from '../src/delivery.ts';
import {writeManagerRouteError} from '../src/http.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {resolveTaskAnchorMessage, taskMessageWindow} from '../src/message-window.ts';
import {projectOwnerTaskList} from '../src/owner-task-list.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail, type Work} from '../src/workspace-mail.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const newChat = () => store.create({engine: 'codex', profile: 'test', cwd: '.'}).id;
  const chat = newChat();
  return {store, mail, tasks, newChat, chat};
}

async function httpFixture(t: TestContext) {
  const f = fixture(t);
  const {chat, store, mail, tasks} = f;
  const ctx = createTestManagerContext({store, workspaceMail: mail, ownerTasks: tasks, chatDelta: new ChatDeltaCache()});
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      if (!await handleConversationReadRoute(req, res, url, parts, store.get(parts[2]), ctx)) {
        res.writeHead(404).end();
      }
    } catch (error) {
      writeManagerRouteError(res, error);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/conversations/${chat}`;
  const get = async (path: string, status = 200, etag?: string) => {
    const res = await fetch(base + path, {headers: etag ? {'If-None-Match': etag} : {}});
    const text = await res.text();
    assert.equal(res.status, status, path + ' ' + text.slice(0, 200));
    if (status === 304) assert.equal(text, '');
    return {body: text ? JSON.parse(text) : null, etag: res.headers.get('etag') || ''};
  };
  return {...f, get};
}

const ids = (rows: {id: string}[]) => rows.map(row => row.id);

test('plan timestamps follow trimmed steps in occurrence order, including reverts and new steps', t => {
  const {tasks, mail, chat} = fixture(t);
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const work = tasks.create(chat, 'plan-test');
  const historical = [{step: 'Legacy', status: 'completed' as const}];
  mail.save({...work, plan: historical});
  tasks.update(chat, {title: 'Renamed'});
  assert.deepEqual(tasks.list(chat)[0].plan, historical);

  const update = (plan: Work['plan']) => tasks.update(chat, {plan}, true).plan;
  assert.deepEqual(update([
    {step: ' Repeat ', status: 'in_progress', startedAt: 1, completedAt: 2},
    {step: 'Repeat', status: 'pending', startedAt: 1},
    {step: 'Check', status: 'completed', startedAt: 2, completedAt: 3},
  ]), [
    {step: ' Repeat ', status: 'in_progress', startedAt: 100},
    {step: 'Repeat', status: 'pending'},
    {step: 'Check', status: 'completed', startedAt: 100, completedAt: 100},
  ]);
  now = 200;
  update([
    {step: 'Check ', status: 'completed'},
    {step: 'Repeat', status: 'completed'},
    {step: ' Repeat', status: 'in_progress'},
  ]);
  assert.deepEqual(mail.get(work.id).plan, [
    {step: 'Check ', status: 'completed', startedAt: 100, completedAt: 100},
    {step: 'Repeat', status: 'completed', startedAt: 100, completedAt: 200},
    {step: ' Repeat', status: 'in_progress', startedAt: 200},
  ]);
  now = 300;
  assert.deepEqual(update([
    {step: 'Repeat', status: 'in_progress'},
    {step: 'Repeat', status: 'completed'},
    {step: 'Repeat', status: 'completed'},
    {step: 'Check', status: 'pending'},
  ]), [
    {step: 'Repeat', status: 'in_progress', startedAt: 100},
    {step: 'Repeat', status: 'completed', startedAt: 200, completedAt: 300},
    {step: 'Repeat', status: 'completed', startedAt: 300, completedAt: 300},
    {step: 'Check', status: 'pending'},
  ]);
  now = 400;
  assert.deepEqual(update([{step: 'Check', status: 'in_progress'}]),
    [{step: 'Check', status: 'in_progress', startedAt: 400}]);
});

test('direct owner origin survives follow-ups and terminal time is committed once per run', t => {
  const {store, mail, tasks, chat} = fixture(t);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const first = 'first-owner', next = 'next-owner';
  store.enqueue(chat, first, 'Start', []);
  const work = tasks.bind(chat, first)!;
  assert.equal(work.originMessageId, first);
  store.patchMessage(first, {status: 'completed'});
  store.enqueue(chat, next, 'Continue', []);
  store.patchMessage(next, {status: 'accepted', nativeTurnId: 'turn-next'});
  assert.equal(tasks.bind(chat, next)!.id, work.id);
  assert.equal(mail.get(work.id).originMessageId, first);
  tasks.report(chat, {status: 'completed', summary: 'Done', plan: [{step: 'Build', status: 'completed'}]});
  assert.equal(mail.get(work.id).completedAt, undefined);
  assert.equal(mail.get(work.id).plan?.[0].completedAt, 1000);
  now = 2000;
  store.patchMessage(next, {status: 'completed'});
  tasks.finished(chat, next, 'completed');
  assert.equal(mail.get(work.id).completedAt, 2000);
  now = 3000;
  tasks.finished(chat, next, 'completed');
  assert.equal(mail.get(work.id).completedAt, 2000);
  store.patchMessage(next, {status: 'sending'});
  assert.equal(tasks.bind(chat, next)!.status, 'running');
  assert.equal(mail.get(work.id).completedAt, undefined);
  mail.save({...mail.get(work.id), status: 'cancelled', report: undefined});
  store.patchMessage(next, {status: 'cancelled'});
  tasks.finished(chat, next, 'cancelled');
  assert.equal(mail.get(work.id).completedAt, 3000);
  store.enqueue(chat, 'fresh-owner', 'New goal', []);
  const fresh = tasks.bind(chat, 'fresh-owner')!;
  assert.notEqual(fresh.id, work.id);
  assert.equal(fresh.originMessageId, 'fresh-owner');
});

test('create verifies direct input keys and bind can attach an origin to an explicit task', t => {
  const {store, tasks, chat, newChat} = fixture(t);
  store.enqueue(chat, 'owner-key', 'Request', []);
  store.enqueue(chat, 'system-key', 'System', [], {role: 'system'});
  store.enqueue(newChat(), 'foreign-key', 'Other chat', []);
  assert.equal(tasks.create(chat, 'input-owner-key').originMessageId, 'owner-key');
  assert.equal(tasks.create(chat, 'input-system-key').originMessageId, undefined);
  assert.equal(tasks.create(chat, 'input-foreign-key').originMessageId, undefined);
  const explicit = tasks.create(chat, 'explicit-task');
  assert.equal(tasks.bind(chat, 'system-key')!.originMessageId, undefined);
  assert.equal(tasks.bind(chat, 'owner-key')!.originMessageId, 'owner-key');
  assert.equal(tasks.current(chat)?.id, explicit.id);
});

test('owner list exposes safe dates and legacy origins on tasks, steps and deferred items', t => {
  const {tasks, chat} = fixture(t);
  const base = tasks.create(chat, 'input-original');
  const works: Work[] = [
    {...base, id: 'legacy', status: 'cancelled', createdAt: 10, updatedAt: 80, completedAt: NaN},
    {...base, id: 'done', status: 'completed', originMessageId: 'explicit', completedAt: 95, updatedAt: 60},
    {...base, id: 'open', key: 'input-', createdAt: NaN, completedAt: 1},
    {...base, id: 'scoped', updatedAt: 20, ownerScope: {
      version: 1, revision: 1, obligations: [
        {id: 'goal', title: 'Goal', kind: 'task', priority: 1, nextStep: '', state: 'open'},
        {id: 'part', title: 'Part', kind: 'step', parentTaskId: 'goal', priority: 2, nextStep: '', state: 'accepted'},
      ],
      deferredTasks: [{id: 'later', title: 'Later', reason: 'Reviewed', satisfiedBy: {taskId: 'scoped', obligationId: 'part'}}],
    }},
  ];
  const {items} = projectOwnerTaskList(works, (_, id) => ({
    status: id === 'part' ? 'completed' : 'pending', reason: 'Waiting',
  }));
  assert.deepEqual(ids(items), ['open', 'scoped:goal', 'legacy', 'done', 'scoped:later']);
  const [open, goal, legacy, done, later] = items;
  assert.equal(open.createdAt, undefined);
  assert.equal(open.completedAt, undefined);
  assert.equal(open.originMessageId, undefined);
  assert.equal(legacy.createdAt, 10);
  assert.equal(legacy.completedAt, undefined);
  assert.equal(legacy.originMessageId, undefined);
  assert.equal(done.completedAt, 95);
  assert.equal(done.originMessageId, 'explicit');
  assert.equal(goal.completedAt, undefined);
  for (const row of [goal.steps![0], later]) {
    assert.equal(row.createdAt, base.createdAt);
    assert.equal(row.completedAt, undefined);
    assert.equal(row.originMessageId, undefined);
  }
});

test('GET tasks batches canonical origins for visible tasks and invalidates cached previews on edit', async t => {
  const {store, mail, tasks, chat, newChat, get} = await httpFixture(t);
  const first = store.enqueue(chat, 'first-origin', 'Raw input', []).message;
  store.patchMessage(first.id, {displayText: '  Display  \n input  '});
  const work = tasks.bind(chat, first.id, {continuationMode: 'continue'})!;
  tasks.update(chat, {plan: [{step: 'Review', status: 'completed'}]});
  mail.save({
    ...mail.get(work.id), status: 'completed', createdAt: 1, completedAt: 50,
    taskDisposition: {version: 1, dispatches: 0},
    progressGuard: {execution: 'test', signature: '', repeated: 0, failures: 0},
  });
  const second = store.enqueue(chat, 'legacy-origin', 'B'.repeat(250), []).message;
  const legacy = tasks.create(chat, 'input-' + second.id);
  mail.save({...legacy, status: 'completed', createdAt: 2, completedAt: 40, originMessageId: undefined});
  store.enqueue(newChat(), 'foreign-origin', 'Other chat text', []);
  const foreign = tasks.create(chat, 'foreign-task');
  mail.save({...foreign, status: 'cancelled', createdAt: 3, completedAt: 30, originMessageId: 'foreign-origin'});

  const prepare = store.db.prepare.bind(store.db);
  const reads: string[] = [];
  t.mock.method(store.db, 'prepare', (sql: string) => {
    if (/\bFROM\s+messages\b/i.test(sql)) reads.push(sql);
    return prepare(sql);
  });
  const {body, etag} = await get('/tasks');
  assert.equal(reads.length, 1, 'all visible origins share one message query');
  assert.ok(etag);
  const [a, b, c] = body.tasks;
  assert.equal(a.originMessageId, first.id);
  assert.equal(a.originPreview, 'Display input');
  assert.equal(a.originCreatedAt, first.createdAt);
  assert.equal(a.plan[0].startedAt, a.plan[0].completedAt);
  assert.ok(Number.isFinite(a.plan[0].startedAt));
  assert.equal(b.originMessageId, second.id);
  assert.equal(b.originPreview, 'B'.repeat(200));
  assert.equal(b.originCreatedAt, second.createdAt);
  assert.equal(c.originPreview, undefined);
  assert.equal(c.originCreatedAt, undefined);
  assert.ok(a.limits && a.limitUsage);
  for (const key of ['taskDisposition', 'continuationAuth', 'progressGuard', 'planProvenance']) {
    assert.ok(!(key in a), key);
  }
  await get('/tasks', 304, etag);
  assert.equal(reads.length, 1);
  store.patchMessage(first.id, {displayText: 'Edited'});
  const changed = await get('/tasks', 200, etag);
  assert.equal(changed.body.tasks[0].originPreview, 'Edited');
  assert.notEqual(changed.etag, etag);
});

test('GET tasks pages by completion time and insertion order, keeping active and requested tasks outside the slice', async t => {
  const {store, mail, tasks, chat, get} = await httpFixture(t);
  const terminal = (key: string, completedAt?: number, status: Work['status'] = 'completed') => {
    const work = tasks.create(chat, key);
    mail.save({...work, status, createdAt: 1, completedAt});
    return work.id;
  };
  const oldest = terminal('old-task', 10);
  const tieFirst = terminal('same-time-a', 30);
  const tieSecond = terminal('same-time-b', 30, 'cancelled');
  const tie = [tieSecond, tieFirst];
  const legacy = terminal('legacy-task');
  const middle = terminal('middle-task', 20);
  const current = tasks.create(chat, 'open-task');
  mail.save({...current, createdAt: 1});
  const order = [legacy, ...tie, middle, oldest];
  const path = '/tasks?completedLimit=2';
  const first = await get(path);
  assert.deepEqual(ids(first.body.tasks), [current.id, ...order.slice(0, 2)]);
  const overlap = await get(path + '&include=' + tie[0]);
  assert.deepEqual(ids(overlap.body.tasks), ids(first.body.tasks));
  assert.equal(overlap.body.returnedCompletedCount, 2);
  const outside = await get(path + '&include=' + tie[1]);
  assert.deepEqual(ids(outside.body.tasks), [current.id, legacy, ...tie]);
  assert.equal(outside.body.returnedCompletedCount, 3);
  assert.equal(first.body.completedOffset, 0);
  assert.equal(first.body.totalCompletedCount, 5);
  assert.equal(first.body.returnedCompletedCount, 2);
  assert.equal(first.body.hasMoreCompleted, true);
  assert.equal(first.body.progressTasks.length, 6);
  assert.deepEqual(ids(first.body.userTasks.items).sort(), ids(first.body.tasks).sort());
  const second = await get(path + '&completedOffset=2', 200, first.etag);
  assert.deepEqual(ids(second.body.tasks), [current.id, ...order.slice(2, 4)]);
  assert.equal(second.body.completedOffset, 2);
  assert.equal(second.body.hasMoreCompleted, true);
  await get(path, 304, first.etag);
  const last = await get(path + '&completedOffset=4');
  assert.deepEqual(ids(last.body.tasks), [current.id, oldest]);
  assert.equal(last.body.hasMoreCompleted, false);
  assert.equal(last.body.returnedCompletedCount, 1);
  const past = await get('/tasks?completedLimit=1000&completedOffset=100000');
  assert.deepEqual(ids(past.body.tasks), [current.id]);
  assert.equal(past.body.hasMoreCompleted, false);
  for (const suffix of ['', '?completedLimit=0&completedOffset=2']) {
    const all = await get('/tasks' + suffix);
    assert.deepEqual(ids(all.body.tasks), [current.id, ...order]);
    assert.equal(all.body.hasMoreCompleted, false);
  }
  store.update(chat, {activeTaskId: legacy});
  const pinned = await get(path + '&completedOffset=2&include=' + oldest);
  assert.deepEqual(ids(pinned.body.tasks), [current.id, legacy, tie[1], middle, oldest]);
  assert.equal(pinned.body.returnedCompletedCount, 4);
  assert.equal(pinned.body.hasMoreCompleted, true);
  const after = await get(path + '&completedOffset=5&include=' + oldest);
  assert.deepEqual(ids(after.body.tasks), [current.id, legacy, oldest]);
  assert.equal(after.body.hasMoreCompleted, false);
});

test('GET tasks strictly validates both pagination parameters even in unlimited mode', async t => {
  const {get} = await httpFixture(t);
  for (const [param, overflow] of [['completedLimit', '1001'], ['completedOffset', '100001']]) {
    for (const value of ['', '-1', '+1', '1.5', '2e1', '0x10', 'NaN', 'Infinity', overflow, '0&' + param + '=1']) {
      await get('/tasks?' + param + '=' + value, 400);
    }
  }
});

test('task anchors use the same-chat origin, earliest owner, then earliest linked message', async t => {
  const {store, mail, tasks, chat, newChat, get} = await httpFixture(t);
  const work = tasks.create(chat, 'anchor-task');
  const other = newChat();
  store.enqueue(other, 'other-owner', 'Elsewhere', [], {taskId: work.id});
  store.reply(other, 'other-only', 'Different chat', 'completed', {taskId: 'absent'});
  store.reply(chat, 'early-reply', 'First linked message', 'completed', {workId: work.id});
  store.enqueue(chat, 'sent-message', 'Sent on behalf', [], {taskId: work.id, sender: 'Worker'});
  const at = (id: string) => ({id, position: store.messageRowid(chat, id)});
  assert.deepEqual(resolveTaskAnchorMessage(store, chat, work.id), at('early-reply'));
  store.enqueue(chat, 'owner-one', 'First owner', [], {taskId: work.id});
  store.enqueue(chat, 'owner-two', 'Second owner', [], {taskId: work.id});
  store.enqueue(chat, 'owner-origin', 'Unlinked origin', []);
  assert.deepEqual(resolveTaskAnchorMessage(store, chat, work.id, 'other-owner'), at('owner-one'));
  assert.deepEqual(resolveTaskAnchorMessage(store, chat, work.id, 'missing'), at('owner-one'));
  assert.equal(resolveTaskAnchorMessage(store, chat, 'absent', 'other-owner'), null);
  const path = '?view=chat&window=bounded&anchorTaskId=' + work.id;
  const fallback = await get(path);
  assert.equal(fallback.body.resolvedAnchorId, 'owner-one');
  mail.save({...work, originMessageId: 'owner-origin'});
  const {body} = await get(path + '&direction=tail');
  assert.equal(body.resolvedAnchorId, 'owner-origin');
  assert.equal(body.windowDirection, 'around');
  assert.equal(body.windowAnchor, at('owner-origin').position);
  assert.equal(body.messageWindow, JSON.stringify(['bounded-v1', 'around', body.windowAnchor]));
  assert.ok(ids(body.messages).includes('owner-origin'));
  assert.ok(!ids(body.messages).includes('other-owner'));
  const saved = await get('?view=chat&window=bounded&direction=around&anchorId=owner-two');
  assert.equal(saved.body.windowAnchor, at('owner-two').position);
  assert.equal(saved.body.resolvedAnchorId, undefined);
  const missing = await get('?view=chat&window=bounded&anchorTaskId=absent', 404);
  assert.equal(missing.body.code, 'TASK_MESSAGES_NOT_FOUND');
});

test('taskMessageWindow validates both bounds and pages by exclusive journal position', t => {
  const {store, chat} = fixture(t);
  const taskId = 'window-test';
  store.reply(chat, 'first', 'First', 'completed', {workId: taskId});
  store.reply(chat, 'unrelated', 'Skip');
  store.reply(chat, 'second', 'Second', 'completed', {taskId, workId: taskId});
  store.reply(chat, 'third', 'Third', 'completed', {taskId});
  const page = taskMessageWindow(store, chat, taskId, 0, 2);
  assert.deepEqual(ids(page.messages), ['second', 'third']);
  assert.equal(page.hasMore, true);
  assert.equal(page.oldestCursor, store.messageRowid(chat, 'second'));
  assert.equal(page.newestCursor, store.messageRowid(chat, 'third'));
  const previous = taskMessageWindow(store, chat, taskId, page.oldestCursor!, 1);
  assert.deepEqual(ids(previous.messages), ['first']);
  assert.equal(previous.hasMore, false);
  const empty = taskMessageWindow(store, chat, taskId, previous.oldestCursor!, 200);
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.oldestCursor, null);
  assert.equal(empty.newestCursor, null);
  assert.equal(empty.hasMore, false);
  for (const before of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => taskMessageWindow(store, chat, taskId, before), /cursor/);
  }
  for (const limit of [0, -1, 201, 1.5, NaN, Infinity]) {
    assert.throws(() => taskMessageWindow(store, chat, taskId, 0, limit), /size/);
  }
});

test('GET chat task windows isolate chats, filters and delta revisions across pages', async t => {
  const {get, store, chat, newChat} = await httpFixture(t);
  const taskId = 'linked-work';
  const linked = Array.from({length: 122}, (_, i) => 'reply-' + i);
  store.transaction(() => {
    linked.forEach((id, i) => {
      store.reply(chat, id, 'Reply ' + i, 'completed', i % 2 ? {taskId} : {workId: taskId});
      if (i % 20 === 0) store.reply(chat, 'skip-' + i, 'Unrelated', 'completed', {taskId: 'other'});
    });
  });
  store.reply(newChat(), 'foreign', 'Other chat', 'completed', {taskId});
  const path = '?view=chat&window=task&taskId=' + taskId;
  const {body} = await get(path);
  assert.deepEqual(ids(body.messages), linked.slice(2));
  assert.equal(body.windowDirection, 'task');
  assert.equal(body.taskFilterId, taskId);
  assert.equal(body.windowAnchor, 0);
  assert.equal(body.hasMore, true);
  assert.equal(body.hasNewer, false);
  assert.equal(body.oldestCursor, body.messages[0].position);
  assert.equal(body.newestCursor, body.messages.at(-1).position);
  assert.equal(body.windowKey, JSON.stringify(['task-v1', taskId, 0]));
  assert.equal(body.messageWindow, body.windowKey);
  const since = '&since=' + body.messageRevision;
  const older = await get(path + '&before=' + body.oldestCursor + since);
  assert.deepEqual(ids(older.body.messages), linked.slice(0, 2));
  assert.equal(older.body.hasMore, false);
  assert.equal(older.body.windowAnchor, body.oldestCursor);
  assert.equal(older.body.messageWindow, JSON.stringify(['task-v1', taskId, body.oldestCursor]));
  const other = await get('?view=chat&window=task&taskId=other' + since);
  assert.ok(other.body.messages.every((m: {taskId: string}) => m.taskId === 'other'));
  store.patchMessage(linked[5], {text: 'Revised'});
  const changed = await get(path + since);
  assert.equal(changed.body.messages, undefined);
  assert.equal(changed.body.messageDelta.base, body.messageRevision);
  assert.deepEqual(ids(changed.body.messageDelta.upserts), [linked[5]]);
  assert.deepEqual(changed.body.messageDelta.removed, []);
  await get('?view=chat&window=task', 400);
  for (const before of ['-1', '1.5', 'x', '9007199254740992']) await get(path + '&before=' + before, 400);
});

test('active owner lookup verifies candidates and falls back to the latest direct input for this task', t => {
  const {store, tasks, chat, newChat} = fixture(t);
  const origin = store.enqueue(chat, 'first-owner', 'Original', []).message;
  const work = tasks.bind(chat, origin.id, {continuationMode: 'continue'})!;
  const resolve = (w: Work | null) => resolveActiveOwnerRequest(store, chat, store.get(chat), w);
  assert.equal(resolve(work), null, 'a queued message alone is idle');
  store.patchMessage(origin.id, {status: 'completed'});
  const latest = store.enqueue(chat, 'latest-owner', 'Update', [], {taskId: work.id}).message;
  store.patchMessage(latest.id, {status: 'completed'});
  store.enqueue(chat, 'other-task', 'Other task', [], {taskId: 'other'});
  store.enqueue(chat, 'sent-input', 'On behalf', [], {sender: 'Worker', taskId: work.id});
  store.enqueue(chat, 'work-input', 'Work reply', [], {taskId: work.id});
  store.patchMessage('work-input', {workId: work.id});
  store.enqueue(chat, 'purpose-input', 'Bootstrap', [], {taskId: work.id});
  store.patchMessage('purpose-input', {purpose: 'dispatcher_bootstrap'});
  store.enqueue(newChat(), 'foreign-input', 'Other chat', [], {taskId: work.id});
  store.update(chat, {status: 'running'});
  const badAuth = {...work.continuationAuth!, ownerInputId: 'foreign-input'};
  assert.equal(resolve({...work, continuationAuth: badAuth})?.messageId, origin.id);
  const fallback = resolve({...work, continuationAuth: badAuth, originMessageId: 'sent-input'});
  assert.equal(fallback?.messageId, latest.id);
  assert.equal(fallback?.startedAt, latest.createdAt);
  assert.equal(resolve({...work, id: 'missing', continuationAuth: undefined, originMessageId: 'work-input'}), null);
  assert.equal(resolve(null), null);
  store.patchMessage(latest.id, {status: 'sending'});
  assert.equal(resolve(work)?.messageId, latest.id, 'direct input takes precedence over authorization');
  assert.equal(resolve(null)?.taskId, work.id);
  store.patchMessage(latest.id, {taskId: undefined});
  assert.equal(resolve(null)?.taskId, null);
});

test('GET chat keeps the owner request and authorization time stable across worker resume and clears on idle', async t => {
  const {store, tasks, chat, get} = await httpFixture(t);
  store.enqueue(chat, 'original-input', 'First', []);
  const work = tasks.bind(chat, 'original-input')!;
  store.patchMessage('original-input', {status: 'completed'});
  const attachment = store.addAttachment({
    id: 'file-ref', name: 'note.txt', path: 'note.txt', mime: 'text/plain', size: 1,
    sha256: '0'.repeat(64), createdAt: new Date().toISOString(),
  });
  const m = store.enqueue(chat, 'direct-input', 'Full text', [attachment.id]).message;
  const text = 'Do this ' + 'x'.repeat(220);
  store.patchMessage(m.id, {status: 'accepted', nativeTurnId: 'turn-one', displayText: ' Do \n this  ' + 'x'.repeat(220)});
  const now = 1700000000000;
  tasks.bind(chat, m.id, {continuationMode: 'continue', now});
  const expected = {
    messageId: m.id, text: text.slice(0, 200), createdAt: m.createdAt, startedAt: new Date(now).toISOString(),
    hasAttachments: true, taskId: work.id,
  };
  const path = '?view=chat&window=bounded';
  const direct = await get(path);
  assert.deepEqual(direct.body.activeOwnerRequest, expected);
  assert.equal(direct.body.activeTask.originMessageId, 'original-input');
  assert.ok(direct.etag);
  store.patchMessage(m.id, {status: 'completed'});
  store.update(chat, {status: 'running'});
  const resume = store.enqueue(chat, 'worker-resume', 'Worker results', [], {role: 'system', taskId: work.id}).message;
  store.patchMessage(resume.id, {
    status: 'accepted', nativeTurnId: 'turn-two',
    selfContinue: {
      version: 1, kind: 'worker_resume', taskId: work.id, batchId: 'worker-batch', ownerInputId: m.id,
      resumeId: resume.id, createdAt: resume.createdAt,
    },
  });
  const resumed = await get(path, 200, direct.etag);
  assert.deepEqual(resumed.body.activeOwnerRequest, expected);
  store.patchMessage(resume.id, {status: 'completed'});
  store.update(chat, {status: 'idle'});
  const idle = await get(path, 200, resumed.etag);
  assert.equal(idle.body.activeOwnerRequest, null);
  await get(path, 304, idle.etag);
});

test('pending inputs and both GET projections distinguish direct owner messages without changing delivery metadata', async t => {
  const {store, chat, get} = await httpFixture(t);
  store.enqueue(chat, 'owner-queued', 'Owner', [], {taskId: 'task', deliveryMode: 'immediate'});
  store.enqueue(chat, 'system-queued', 'System', [], {role: 'system'});
  store.enqueue(chat, 'sender-queued', 'From sender', [], {sender: 'Worker'});
  store.enqueue(chat, 'work-queued', 'Work', []);
  store.patchMessage('work-queued', {workId: 'work'});
  store.enqueue(chat, 'purpose-queued', 'Result', []);
  store.patchMessage('purpose-queued', {purpose: 'workspace_result'});
  store.enqueue(chat, 'owner-sending', 'Sending', []);
  store.patchMessage('owner-sending', {status: 'sending'});
  const items = pendingInputs(store, chat);
  assert.deepEqual(items.map(item => item.isOwnerMessage), [true, false, false, false, false, true]);
  assert.equal(items[0].deliveryMode, 'immediate');
  assert.equal(items[0].deliveryState, 'queued');
  assert.ok(items[0].reason);
  assert.equal(items[0].canCancelWork, undefined);
  assert.equal(items.at(-1)?.deliveryState, 'sending');
  assert.deepEqual((await get('/pending-inputs')).body.items, items);
  const {body} = await get('?view=chat');
  assert.deepEqual(body.pendingInputs.items, items);
  assert.equal(body.activeOwnerRequest.messageId, 'owner-sending');
  assert.equal(body.activeOwnerRequest.hasAttachments, false);
  assert.equal(body.activeOwnerRequest.startedAt, items.at(-1)?.createdAt);
  assert.equal(body.activeOwnerRequest.taskId, null);
});

test('R1 regressions: legacy plan timestamps, terminal completedAt, verified origins, active-only limits, descendant depth, and multi-goal totals', async t => {
  const {store, mail, tasks, chat, get} = await httpFixture(t);

  // T1-05: resubmitting unchanged legacy completed/in_progress steps must not invent timestamps.
  const first = store.enqueue(chat, 'origin-request-a', 'Initial request A', []).message;
  const legacyWork = tasks.create(chat, 'input-' + first.id, 'Legacy task');
  mail.save({
    ...mail.get(legacyWork.id),
    originMessageId: undefined,
    plan: [
      {step: 'Legacy done', status: 'completed'},
      {step: 'Legacy running', status: 'in_progress'},
      {step: 'Sibling pending', status: 'pending'},
    ],
  });
  tasks.update(chat, {
    id: legacyWork.id,
    plan: [
      {step: 'Legacy done', status: 'completed'},
      {step: 'Legacy running', status: 'in_progress'},
      {step: 'Sibling pending', status: 'in_progress'},
    ],
  });
  const afterResubmit = mail.get(legacyWork.id).plan!;
  assert.equal(afterResubmit[0].startedAt, undefined);
  assert.equal(afterResubmit[0].completedAt, undefined);
  assert.equal(afterResubmit[1].startedAt, undefined);
  assert.equal(afterResubmit[1].completedAt, undefined);
  assert.equal(typeof afterResubmit[2].startedAt, 'number');

  // Transitioning legacy in_progress without startedAt -> completed sets completedAt without inventing startedAt.
  tasks.update(chat, {
    id: legacyWork.id,
    plan: [
      {step: 'Legacy done', status: 'completed'},
      {step: 'Legacy running', status: 'completed'},
      {step: 'Sibling pending', status: 'completed'},
    ],
  });
  const afterComplete = mail.get(legacyWork.id).plan!;
  assert.equal(afterComplete[1].startedAt, undefined);
  assert.equal(typeof afterComplete[1].completedAt, 'number');
  assert.equal(typeof afterComplete[2].startedAt, 'number');
  assert.equal(typeof afterComplete[2].completedAt, 'number');

  // T1-09: binding a follow-up direct owner input preserves verified legacy input-<id> origin.
  const followUp = store.enqueue(chat, 'follow-up-b', 'Follow-up B', []).message;
  tasks.bind(chat, followUp.id, {continuationMode: 'continue'});
  assert.equal(mail.get(legacyWork.id).originMessageId, first.id);

  // T1-09: system-keyed legacy work must not expose a system message as origin request.
  const sysMsg = store.enqueue(chat, 'system-msg-1', 'System continuation', [], {role: 'system'}).message;
  const sysWork = tasks.create(chat, 'input-' + sysMsg.id, 'System task');
  mail.save({...mail.get(sysWork.id), status: 'completed', completedAt: 100});
  const sysRes = await get('/tasks');
  const sysProjected = sysRes.body.tasks.find((w: {id: string}) => w.id === sysWork.id);
  assert.equal(sysProjected.originMessageId, undefined);
  assert.equal(sysProjected.originPreview, undefined);

  // LIMITS-02: usageBatch computes actual maximum descendant depth across the task tree.
  const rootWork = mail.get(legacyWork.id);
  const child1: Work = {
    ...rootWork,
    id: 'child-d1',
    key: 'child-d1',
    origin: undefined,
    parent: rootWork.id,
    root: rootWork.id,
    depth: 1,
    status: 'completed',
    completedAt: 150,
  };
  const child2: Work = {
    ...rootWork,
    id: 'child-d2',
    key: 'child-d2',
    origin: undefined,
    parent: child1.id,
    root: rootWork.id,
    depth: 2,
    status: 'running',
    completedAt: undefined,
  };
  for (const ch of [child1, child2]) {
    store.db.prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)').run(
      ch.id, ch.from, ch.key, ch.to, ch.parent, ch.status, JSON.stringify(ch),
    );
  }
  const usageWithTree = mail.usage(rootWork);
  assert.equal(usageWithTree.depth, 2);

  // LIMITS-01: updating limits succeeds for active nonterminal task and throws 409 for inactive or completed tasks.
  store.update(chat, {activeTaskId: legacyWork.id});
  const activeUpdated = tasks.update(chat, {id: legacyWork.id, limits: {maxDepth: 10}}, true);
  assert.equal(activeUpdated.limits?.maxDepth, 10);
  const otherActive = tasks.create(chat, 'other-active-task', 'Newer active');
  assert.throws(
    () => tasks.update(chat, {id: legacyWork.id, limits: {maxDepth: 12}}, true),
    (err: any) => err?.status === 409 && err?.code === 'TASK_LIMITS_NOT_ACTIVE',
  );
  mail.save({...mail.get(otherActive.id), status: 'completed', completedAt: Date.now()});
  assert.throws(
    () => tasks.update(chat, {id: otherActive.id, limits: {maxDepth: 12}}, true),
    (err: any) => err?.status === 409 && err?.code === 'TASK_LIMITS_NOT_ACTIVE',
  );

  // T1-06: re-saving an already-completed legacy task without completedAt does not invent completedAt;
  // cancelling a running task stamps completedAt.
  const noEndWork = tasks.create(chat, 'legacy-no-end', 'Legacy no end');
  store.db.prepare('UPDATE workspace_work SET status=?, data=? WHERE id=?').run(
    'completed',
    JSON.stringify({...mail.get(noEndWork.id), status: 'completed', completedAt: undefined}),
    noEndWork.id,
  );
  const resaved = mail.save({...mail.get(noEndWork.id), title: 'Legacy no end edited'});
  assert.equal(resaved.completedAt, undefined);
  const cancelMe = tasks.create(chat, 'cancel-me-task', 'Cancel me');
  const cancelled = mail.cancel(cancelMe.id, {reason: 'Owner closed', assertConversationInactive: () => {}});
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(typeof cancelled.completedAt, 'number');

  // T1-08 & T1-10: multi-goal completed work + satisfied deferred item + comma-separated include IDs.
  const multi = tasks.create(chat, 'multi-goal-work', 'Multi goal');
  mail.save({
    ...mail.get(multi.id),
    status: 'completed',
    completedAt: 200,
    ownerScope: {
      version: 1,
      revision: 1,
      obligations: [
        {id: 'g1', title: 'Goal 1', kind: 'task', priority: 1, nextStep: '', state: 'accepted'},
        {id: 'g2', title: 'Goal 2', kind: 'task', priority: 2, nextStep: '', state: 'accepted'},
      ],
      deferredTasks: [
        {id: 'd1', title: 'Deferred 1', reason: 'Done', satisfiedBy: {taskId: multi.id, obligationId: 'g1'}},
      ],
    },
  });
  const paged = await get(`/tasks?completedLimit=1&include=${encodeURIComponent(sysWork.id + ',' + multi.id)}`);
  assert.ok(paged.body.totalCompletedItemCount > paged.body.totalCompletedCount);
  assert.ok(paged.body.tasks.some((w: {id: string}) => w.id === sysWork.id));
  assert.ok(paged.body.tasks.some((w: {id: string}) => w.id === multi.id));
});

test('Q1-01: worker_resume keeps request A and original timing when follow-up B is queued, and incoming work never steals active request', async t => {
  const {store, tasks, chat, get} = await httpFixture(t);
  const reqA = store.enqueue(chat, 'owner-request-a', 'Request A', []).message;
  store.patchMessage(reqA.id, {status: 'accepted', nativeTurnId: 'turn-a'});
  const authTimeA = 1700001000000;
  const work = tasks.bind(chat, reqA.id, {continuationMode: 'continue', now: authTimeA})!;
  store.patchMessage(reqA.id, {status: 'completed'});
  store.update(chat, {status: 'running'});

  // Start worker_resume carrying selfContinue.ownerInputId = reqA.id
  const resume = store.enqueue(chat, 'worker-resume-a', 'Worker batch done', [], {role: 'system', taskId: work.id}).message;
  store.patchMessage(resume.id, {
    status: 'accepted',
    nativeTurnId: 'turn-resume',
    selfContinue: {
      version: 1,
      kind: 'worker_resume',
      taskId: work.id,
      batchId: 'batch-1',
      ownerInputId: reqA.id,
      resumeId: resume.id,
      createdAt: resume.createdAt,
    },
  });

  // Queue follow-up owner message B and bind it immediately (replaces continuationAuth with B)
  const reqB = store.enqueue(chat, 'owner-request-b', 'Queued follow-up B', []).message;
  tasks.bind(chat, reqB.id, {continuationMode: 'continue', now: authTimeA + 60_000});

  const activeDuringResume = (await get('?view=chat&window=bounded')).body.activeOwnerRequest;
  assert.equal(activeDuringResume.messageId, reqA.id);
  assert.equal(activeDuringResume.startedAt, new Date(authTimeA).toISOString());

  // Complete resume and start an unrelated incoming workspace_work input -> must return null.
  store.patchMessage(resume.id, {status: 'completed'});
  const incomingWorkMsg = store.enqueue(chat, 'incoming-work-1', 'Colleague assignment', [], {role: 'system'}).message;
  store.patchMessage(incomingWorkMsg.id, {status: 'accepted', workId: 'foreign-work-id', purpose: 'workspace_work'});
  const duringIncoming = (await get('?view=chat&window=bounded')).body.activeOwnerRequest;
  assert.equal(duringIncoming, null);

  // Complete incoming work with no active input while status is still running -> queued reqB must NOT be returned.
  store.patchMessage(incomingWorkMsg.id, {status: 'completed'});
  const fallbackNoInput = (await get('?view=chat&window=bounded')).body.activeOwnerRequest;
  assert.equal(fallbackNoInput.messageId, reqA.id);
});

test('R2 regressions: Q2-01 rebind preserves timing & B auth, T2-07 activeTask origin parity, T2-08 ETag with activeOwnerRequest, T2-09 legacy replay', async t => {
  const {store, mail, tasks, chat, newChat, get} = await httpFixture(t);

  // Q2-01: direct A active -> queue & bind follow-up B -> re-bind active A (update_task / report_task)
  // must preserve B's continuationAuth AND A's original authorization timestamp.
  const msgA = store.enqueue(chat, 'owner-active-a', 'Active request A', []).message;
  store.patchMessage(msgA.id, {status: 'accepted', nativeTurnId: 'turn-a', continuationMode: 'continue'});
  const authA = 1700005000000;
  const work = tasks.bind(chat, msgA.id, {continuationMode: 'continue', now: authA})!;

  const msgB = store.enqueue(chat, 'owner-queued-b', 'Queued follow-up B', []).message;
  const authB = authA + 30_000;
  tasks.bind(chat, msgB.id, {continuationMode: 'continue', now: authB});
  assert.equal(mail.get(work.id).continuationAuth?.ownerInputId, msgB.id);
  assert.equal(mail.get(work.id).continuationAuth?.priorAuthorizedAt?.[msgA.id], authA);

  // Re-bind active A (same call made by update_task and report_task with inline plan/checks)
  tasks.bind(chat, msgA.id, {now: authA + 90_000});
  const afterRebind = mail.get(work.id);
  assert.equal(afterRebind.continuationAuth?.ownerInputId, msgB.id);
  assert.equal(afterRebind.continuationAuth?.authorizedAt, authB);
  assert.equal(afterRebind.continuationAuth?.priorAuthorizedAt?.[msgA.id], authA);

  const liveReq = (await get('?view=chat&window=bounded')).body.activeOwnerRequest;
  assert.equal(liveReq.messageId, msgA.id);
  assert.equal(liveReq.startedAt, new Date(authA).toISOString());

  // T2-08: while activeOwnerRequest is live even with null execution, ETag includes serverNow
  // so subsequent reads across distinct timestamps do not stall on a frozen 304.
  const firstPoll = await get('?view=chat&window=bounded');
  assert.equal(firstPoll.body.execution, null);
  assert.ok(firstPoll.body.activeOwnerRequest);
  await new Promise((r) => setTimeout(r, 15));
  const secondPoll = await get('?view=chat&window=bounded', 200, firstPoll.etag);
  assert.notEqual(secondPoll.body.serverNow, firstPoll.body.serverNow);

  // T2-07: activeTask in GET ?view=chat uses verified public projection (resolves verified legacy input- key,
  // strips foreign/system originMessageId, matches GET /tasks).
  const legacyOwner = store.enqueue(chat, 'legacy-origin-msg', 'Legacy owner prompt', []).message;
  const legacyTask = tasks.create(chat, 'input-' + legacyOwner.id, 'Legacy active');
  mail.save({...mail.get(legacyTask.id), originMessageId: undefined});
  const chatLegacy = (await get('?view=chat&window=bounded')).body.activeTask;
  const listLegacy = (await get('/tasks')).body.tasks.find((w: {id: string}) => w.id === legacyTask.id);
  assert.equal(chatLegacy.originMessageId, legacyOwner.id);
  assert.equal(chatLegacy.originPreview, 'Legacy owner prompt');
  assert.equal(chatLegacy.originMessageId, listLegacy.originMessageId);
  assert.equal(chatLegacy.originPreview, listLegacy.originPreview);

  const foreignMsg = store.enqueue(newChat(), 'foreign-origin-msg', 'Foreign prompt', []).message;
  mail.save({...mail.get(legacyTask.id), originMessageId: foreignMsg.id});
  const chatForeign = (await get('?view=chat&window=bounded')).body.activeTask;
  const listForeign = (await get('/tasks')).body.tasks.find((w: {id: string}) => w.id === legacyTask.id);
  assert.equal(chatForeign.originMessageId, undefined);
  assert.equal(chatForeign.originPreview, undefined);
  assert.equal(listForeign.originMessageId, undefined);

  const sysMsg = store.enqueue(chat, 'system-origin-msg', 'System continuation', [], {role: 'system'}).message;
  mail.save({...mail.get(legacyTask.id), originMessageId: sysMsg.id});
  const chatSys = (await get('?view=chat&window=bounded')).body.activeTask;
  assert.equal(chatSys.originMessageId, undefined);
  assert.equal(chatSys.originPreview, undefined);

  // T2-09: replaying finished() against an already-terminal legacy work without completedAt never invents completedAt.
  const turnMsg = store.enqueue(chat, 'legacy-term-turn', 'Done turn', []).message;
  const legacyTerm = tasks.create(chat, 'legacy-term-work', 'Legacy finished');
  store.patchMessage(turnMsg.id, {taskId: legacyTerm.id, status: 'completed', nativeTurnId: 't-legacy'});
  store.db.prepare('UPDATE workspace_work SET status=?, data=? WHERE id=?').run(
    'completed',
    JSON.stringify({...mail.get(legacyTerm.id), status: 'completed', messageId: turnMsg.id, completedAt: undefined}),
    legacyTerm.id,
  );
  tasks.finished(chat, turnMsg.id, 'completed');
  assert.equal(mail.get(legacyTerm.id).completedAt, undefined);
});
