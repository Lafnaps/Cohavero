import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail, type Work} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {readWorkspaceSummary} from '../src/workspace-summary.ts';
import {TaskRefresh} from '../ui/task-refresh.ts';

function mkTemp(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

test('SEQ110-PERF-1: workspace_work_active_status partial index is created idempotently, used BEFORE ANALYZE by EXPLAIN QUERY PLAN, and preserves exact parity on activeWorks/pending/unblockParents/recover/summary', (t) => {
  const dir = mkTemp('cohavero-seq110-idx-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store = new Store(dbPath);
  t.after(() => store.close());

  // Simulate pre-SEQ110 DB: create mail, then drop workspace_work_active_status and verify re-init restores it cleanly
  const mail0 = new WorkspaceMail(store);
  assert.ok(mail0);
  store.db.exec('DROP INDEX IF EXISTS workspace_work_active_status');
  const beforeReinit = store.db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='workspace_work_active_status'")
    .get();
  assert.equal(beforeReinit, undefined);

  const mail = new WorkspaceMail(store);
  const idxRow = store.db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='workspace_work_active_status'")
    .get() as {sql?: string} | undefined;
  assert.ok(idxRow?.sql, 'workspace_work_active_status partial index must be created on startup');
  assert.match(idxRow!.sql!, /WHERE status NOT IN \('completed','cancelled'\)/i);

  const entityA = randomUUID();
  const entityB = randomUUID();
  mail.sync([
    {id: entityA, project: 'proj-p', entity: 'Alpha', title: 'Alpha', cwd: dir, charter: path.join(dir, 'Alpha.md')} as any,
    {id: entityB, project: 'proj-p', entity: 'Beta', title: 'Beta', cwd: dir, charter: path.join(dir, 'Beta.md')} as any,
  ]);

  const chatA = store.create({
    id: randomUUID(),
    title: 'Alpha',
    project: 'proj-p',
    entity: 'Alpha',
    entityId: entityA,
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });
  const chatB = store.create({
    id: randomUUID(),
    title: 'Beta',
    project: 'proj-p',
    entity: 'Beta',
    entityId: entityB,
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });

  // Seed 1000 terminal rows (completed/cancelled) + 4 active rows across non-terminal statuses
  const ins = store.db.prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)');
  const now = Date.now();
  store.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      const status = i % 4 === 0 ? 'cancelled' : 'completed';
      const id = `term-${i}`;
      const w: Work = {
        id,
        key: `key-term-${i}`,
        fingerprint: 'f'.repeat(64),
        from: entityA,
        to: entityB,
        kind: 'task',
        text: `Terminal work ${i}`,
        attachments: [],
        parent: null,
        replyTo: null,
        root: id,
        depth: 0,
        status,
        reason: 'done',
        createdAt: now - 10_000 + i,
        updatedAt: now - 10_000 + i,
      };
      ins.run(id, w.from, w.key, w.to, null, status, JSON.stringify(w));
    }
    const msgWait = 'msg-wait-' + randomUUID();
    store.enqueue(chatB.id, msgWait, 'Incoming work for waiting_children', []);
    store.patchMessage(msgWait, {status: 'completed', workId: 'act-waiting-children'});
    const activeSpecs: Array<{id: string; status: Work['status']; from: string; to: string; origin?: 'chat'; conversationId?: string; messageId?: string; parent?: string | null; autoDispatch?: any}> = [
      {id: 'act-running', status: 'running', from: `chat:${chatA.id}`, to: entityA, origin: 'chat', conversationId: chatA.id},
      {id: 'act-waiting-children', status: 'waiting_children', from: entityA, to: entityB, conversationId: chatB.id, messageId: msgWait, autoDispatch: {ownerConversationId: chatA.id, ownerTaskId: 'act-running'}},
      {id: 'act-queued-a', status: 'queued', from: entityB, to: entityA},
      {id: 'act-waiting-owner', status: 'waiting_owner', from: `chat:${chatB.id}`, to: entityB, origin: 'chat', conversationId: chatB.id},
    ];
    for (const spec of activeSpecs) {
      const w: Work = {
        id: spec.id,
        key: `key-${spec.id}`,
        fingerprint: 'a'.repeat(64),
        from: spec.from,
        to: spec.to,
        kind: 'task',
        ...(spec.origin ? {origin: spec.origin} : {}),
        ...(spec.conversationId ? {conversationId: spec.conversationId} : {}),
        ...(spec.messageId ? {messageId: spec.messageId} : {}),
        ...(spec.autoDispatch ? {autoDispatch: spec.autoDispatch} : {}),
        text: `Active ${spec.id}`,
        attachments: [],
        parent: spec.parent ?? null,
        replyTo: null,
        root: spec.id,
        depth: 0,
        status: spec.status,
        reason: '',
        createdAt: now,
        updatedAt: now,
      };
      ins.run(w.id, w.from, w.key, w.to, w.parent, w.status, JSON.stringify(w));
    }
    const doneChild: Work = {
      id: 'child-done-1',
      key: 'key-child-done-1',
      fingerprint: 'b'.repeat(64),
      from: entityB,
      to: entityA,
      kind: 'task',
      text: 'Child done',
      attachments: [],
      parent: 'act-waiting-children',
      replyTo: null,
      root: 'act-waiting-children',
      depth: 1,
      status: 'completed',
      reason: 'ok',
      createdAt: now,
      updatedAt: now,
    };
    ins.run(doneChild.id, doneChild.from, doneChild.key, doneChild.to, doneChild.parent, doneChild.status, JSON.stringify(doneChild));
  });

  // Verify sqlite_stat1 is ABSENT (no ANALYZE has ever run) and ALL hot queries use workspace_work_active_status!
  const stat1 = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_stat1'").get();
  assert.equal(stat1, undefined, 'Precondition: sqlite_stat1 must not exist before ANALYZE');

  for (const [label, sql, params] of [
    ['readActiveWorks', "SELECT data FROM workspace_work WHERE status NOT IN ('completed','cancelled') ORDER BY +rowid", []],
    ['readWorkspaceSummary', "SELECT target AS \"to\", status FROM workspace_work WHERE status NOT IN ('completed', 'cancelled') ORDER BY +rowid", []],
    ['activityProjection', "SELECT data FROM workspace_work WHERE status NOT IN ('completed','cancelled') AND (target=? OR json_extract(data,'$.conversationId')=?)", [entityA, chatA.id]],
  ] as const) {
    const plan = (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{detail: string}>).map((r) => r.detail);
    assert.ok(
      plan.some((line) => line.includes('workspace_work_active_status')),
      `${label} must use partial index workspace_work_active_status BEFORE ANALYZE, got: ${JSON.stringify(plan)}`,
    );
  }
  const entitySummaryPlan = (
    store.db
      .prepare("EXPLAIN QUERY PLAN SELECT target AS \"to\", status FROM workspace_work WHERE status NOT IN ('completed', 'cancelled') AND (target=? OR source=?) ORDER BY +rowid")
      .all(entityA, entityA) as Array<{detail: string}>
  ).map((r) => r.detail);
  assert.ok(
    !entitySummaryPlan.includes('SCAN workspace_work'),
    `readWorkspaceSummary(entity) must not full-scan workspace_work BEFORE ANALYZE, got: ${JSON.stringify(entitySummaryPlan)}`,
  );

  // Parity checks: activeWorks() matches list().filter(!terminal) in exact rowid ascending order
  const active = mail.activeWorks();
  const fullActive = mail.list().filter((w) => !['completed', 'cancelled'].includes(w.status));
  assert.deepEqual(active.map((w) => w.id), fullActive.map((w) => w.id));
  assert.equal(active.length, 4);

  const pendingBefore = mail.pending();
  assert.deepEqual(pendingBefore.map((w) => w.id), ['act-queued-a']);

  const summary = readWorkspaceSummary(mail);
  assert.equal(summary.error, '');
  assert.ok(summary.summary);

  mail.unblockParents();
  assert.equal(mail.get('act-waiting-children').status, 'queued');

  const msgDispatched = 'msg-disp-' + randomUUID();
  store.enqueue(chatB.id, msgDispatched, 'Dispatched mail', []);
  store.patchMessage(msgDispatched, {status: 'accepted'});
  const dispWork: Work = {
    id: 'act-dispatched-rec',
    key: 'key-act-dispatched-rec',
    fingerprint: 'c'.repeat(64),
    from: entityA,
    to: entityB,
    kind: 'task',
    text: 'Recover test',
    attachments: [],
    parent: null,
    replyTo: null,
    root: 'act-dispatched-rec',
    depth: 0,
    status: 'dispatched',
    reason: '',
    conversationId: chatB.id,
    messageId: msgDispatched,
    createdAt: now,
    updatedAt: now,
  };
  ins.run(dispWork.id, dispWork.from, dispWork.key, dispWork.to, null, dispWork.status, JSON.stringify(dispWork));
  mail.recover();
  assert.equal(mail.get('act-dispatched-rec').status, 'uncertain');
});

test('SEQ110-PERF-2: Store.afterCommit and WorkspaceMail.onWorkChanged fire ONLY after commit for create/update/cancel/child-send and discard rolled-back transactions', (t) => {
  const dir = mkTemp('cohavero-seq110-sse-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const entityA = randomUUID();
  const entityB = randomUUID();
  mail.sync([
    {id: entityA, project: 'p1', entity: 'Alpha', title: 'Alpha', cwd: dir, charter: path.join(dir, 'Alpha.md')} as any,
    {id: entityB, project: 'p1', entity: 'Beta', title: 'Beta', cwd: dir, charter: path.join(dir, 'Beta.md')} as any,
  ]);
  const chatA = store.create({
    id: randomUUID(),
    title: 'Alpha',
    project: 'p1',
    entity: 'Alpha',
    entityId: entityA,
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });

  const events: string[][] = [];
  mail.onWorkChanged = (ids) => events.push([...ids]);

  // 1. Rolled-back transaction (both savepoint and BEGIN IMMEDIATE) must NEVER emit onWorkChanged
  assert.throws(() => {
    store.transaction(() => {
      ownerTasks.create(chatA.id, 'key-rolled-back-1', 'Ghost', 'Ghost');
      throw new Error('force rollback');
    });
  }, /force rollback/);
  assert.throws(() => {
    store.transaction(() => {
      const tmp = ownerTasks.create(chatA.id, 'key-rolled-back-imm', 'GhostImm', 'GhostImm');
      mail.save(tmp);
      throw new Error('force immediate rollback');
    }, true);
  }, /force immediate rollback/);
  assert.equal(events.length, 0, 'Rolled-back transactions must discard afterCommit callbacks');

  // 2. Committed OwnerTasks.create emits chatA
  const w = ownerTasks.create(chatA.id, 'key-committed-1', 'First audit', 'Goal');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], [chatA.id]);

  // 3. OwnerTasks.update (rename) emits chatA
  ownerTasks.update(chatA.id, {id: w.id, title: 'Renamed audit'}, true);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], [chatA.id]);

  // 4. Child colleague submit under parent owner task notifies parent's chatA!
  const sent = mail.submit(entityA, {to: entityB, key: 'key-child-1', kind: 'task', text: 'Check sub', parent: w.id});
  assert.equal(events.length, 3);
  assert.ok(events[2].includes(chatA.id), `Parent chat must be notified on child send_work: ${JSON.stringify(events[2])}`);

  // 5. Cancel child notifies parent's chatA; cancel owner task notifies chatA
  mail.cancel(sent.work.id, {reason: 'cancel child'});
  assert.equal(events.length, 4);
  assert.ok(events[3].includes(chatA.id));

  mail.cancel(w.id, {reason: 'cancel owner', assertConversationInactive: () => {}});
  assert.equal(events.length, 5);
  assert.deepEqual(events[4], [chatA.id]);
});

test('SEQ110-PERF-3: direct SSE taskIds invalidation drives TaskRefresh for both idle and in-flight /tasks races with ZERO coupling to /api/insights', async (t) => {
  const dir = mkTemp('cohavero-seq110-tr-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const eid = randomUUID();
  mail.sync([{id: eid, project: 'p1', entity: 'Alpha', title: 'Alpha', cwd: dir, charter: path.join(dir, 'Alpha.md')} as any]);
  const chat = store.create({
    id: randomUUID(),
    title: 'Alpha',
    project: 'p1',
    entity: 'Alpha',
    entityId: eid,
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });

  const t1 = ownerTasks.create(chat.id, 'key-open-t1', 'First audit', 'First');
  const t2 = ownerTasks.create(chat.id, 'key-open-t2', 'Second audit', 'Second');
  const t3 = ownerTasks.create(chat.id, 'key-open-t3', 'Third audit', 'Third');
  assert.ok(t1 && t2 && t3);

  const snapshotNow = () => {
    const list = ownerTasks.list(chat.id);
    return {tasks: list, userTasks: ownerTasks.userTasks(chat.id, list)};
  };
  const unfinishedCount = (s: any) => s.userTasks.items.filter((i: any) => i.section === 'unfinished').length;

  // Case 1: Normal unchanged load + unrelated chat SSE event => exact 1 GET /tasks
  {
    let reads = 0;
    let shown: any = null;
    const tr = new TaskRefresh(
      async () => { reads++; shown = snapshotNow(); },
      () => true,
      () => 30_000,
      10,
    );
    t.after(() => tr.dispose());
    const onSse = (taskIds: string[]) => { if (taskIds.includes(chat.id)) tr.request(); };
    tr.request();
    await new Promise((r) => setTimeout(r, 40));
    onSse(['other-chat-id']); // unrelated chat must NOT refresh
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(reads, 1);
    assert.equal(unfinishedCount(shown), 3);
    tr.dispose();
  }

  // Case 2: Forward race (open panel loaded -> another window cancels+renames t1 -> SSE taskIds arrives)
  {
    let reads = 0;
    let shown: any = null;
    const tr = new TaskRefresh(
      async () => { reads++; shown = snapshotNow(); },
      () => true,
      () => 30_000,
      10,
    );
    t.after(() => tr.dispose());
    mail.onWorkChanged = (ids) => { if (ids.includes(chat.id)) tr.request(); };
    tr.request();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(reads, 1);
    assert.equal(unfinishedCount(shown), 3);

    mail.cancel(t1.id, {reason: 'cancelled in other tab', assertConversationInactive: () => {}});
    ownerTasks.update(chat.id, {id: t1.id, title: 'Audit closed in another window'}, true);
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(reads, 2, 'Coalesced SSE invalidation must trigger immediate refresh');
    assert.equal(unfinishedCount(shown), 2);
    assert.equal(shown.tasks.find((x: any) => x.id === t1.id)?.status, 'cancelled');
    assert.equal(shown.tasks.find((x: any) => x.id === t1.id)?.title, 'Audit closed in another window');
    tr.dispose();
  }

  // Case 3: Reverse race (initial stale GET /tasks is in flight while another window cancels t2 -> SSE arrives mid-flight!)
  {
    let reads = 0;
    let shown: any = null;
    const staleSnap = snapshotNow(); // still has 2 unfinished (t2, t3)
    assert.equal(unfinishedCount(staleSnap), 2);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const tr = new TaskRefresh(
      async () => {
        reads++;
        tr.coverPending();
        if (reads === 1) {
          await firstGate;
          shown = staleSnap;
          return;
        }
        shown = snapshotNow();
      },
      () => true,
      () => 30_000,
      10,
    );
    t.after(() => tr.dispose());
    mail.onWorkChanged = (ids) => { if (ids.includes(chat.id)) tr.request(); };
    tr.request();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reads, 1, 'Initial GET /tasks is in flight');

    // Mutation commits while first GET /tasks is still in flight -> SSE marks TaskRefresh.pending = true
    mail.cancel(t2.id, {reason: 'cancelled mid-flight', assertConversationInactive: () => {}});
    releaseFirst();
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(reads, 2, 'In-flight SSE invalidation must immediately schedule catch-up GET /tasks');
    assert.equal(unfinishedCount(shown), 1);
    assert.equal(shown.tasks.find((x: any) => x.id === t2.id)?.status, 'cancelled');
    tr.dispose();
  }
});
