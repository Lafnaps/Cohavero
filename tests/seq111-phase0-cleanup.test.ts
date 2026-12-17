import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {SearchIndex} from '../src/search-index.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {projectActivity} from '../src/activity-projection.ts';
import {readActiveWorksForConversation} from '../src/workflow/workspace-mail-reads.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {isLiveProgressStatus, ProgressHeadScheduler, shouldPollProgress} from '../ui/progress-state.ts';

function mkTemp(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

function makeRes() {
  let status = 200;
  let raw = '';
  const res: any = {
    writeHead(code: number) {
      status = code;
    },
    end(chunk = '') {
      raw += String(chunk);
    },
  };
  return {
    res,
    result: () => ({status, body: raw ? JSON.parse(raw) : null}),
  };
}

test('SEQ111-P0-1 (110-V3-P2-01): depth>=2 cancellation notifies root chat A and requeueUnstartedDispatched notifies previous recipient chat', (t) => {
  const dir = mkTemp('cohavero-seq111-p2-01-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const entityA = randomUUID();
  const entityB = randomUUID();
  const entityC = randomUUID();
  mail.sync([
    {id: entityA, project: 'proj-p', entity: 'Alpha', title: 'Alpha', cwd: dir, charter: path.join(dir, 'Alpha.md')} as any,
    {id: entityB, project: 'proj-p', entity: 'Beta', title: 'Beta', cwd: dir, charter: path.join(dir, 'Beta.md')} as any,
    {id: entityC, project: 'proj-p', entity: 'Gamma', title: 'Gamma', cwd: dir, charter: path.join(dir, 'Gamma.md')} as any,
  ]);
  const chatA = store.create({
    id: randomUUID(), title: 'Alpha', project: 'proj-p', entity: 'Alpha', entityId: entityA,
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });
  const chatB = store.create({
    id: randomUUID(), title: 'Beta', project: 'proj-p', entity: 'Beta', entityId: entityB,
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });
  const chatC = store.create({
    id: randomUUID(), title: 'Gamma', project: 'proj-p', entity: 'Gamma', entityId: entityC,
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });

  const notifications: string[][] = [];
  mail.onWorkChanged = (ids) => notifications.push([...ids]);

  // Root owner task in A
  const rootTask = ownerTasks.create(chatA.id, 'owner-root-a-001', 'Root task A', 'Root task A');

  // Depth 1: A -> B, bound to chatB
  const {work: workB} = mail.submit(entityA, {
    to: entityB,
    key: 'work-a-to-b-001',
    text: 'Work B',
    kind: 'task',
    parent: rootTask.id,
  });
  const msgB = mail.attachAutoDispatch(workB.id, chatB.id, () => {}, {
    expectedStopRevision: 'rev-1',
    policyUpdatedAt: Date.now(),
    autoDispatchSince: Date.now() - 1000,
    cutoffWorkRowId: 0,
    ownerConversationId: chatA.id,
  });
  assert.ok(msgB);
  mail.started(store.message(msgB!)!);

  // Depth 2: B -> C (queued, not yet dispatched)
  const {work: workC} = mail.submit(entityB, {
    to: entityC,
    key: 'work-b-to-c-001',
    text: 'Work C',
    kind: 'task',
    parent: workB.id,
  });

  notifications.length = 0;
  mail.cancel(workC.id, {reason: 'Cancelled grandchild'});
  const cancelIds = new Set(notifications.flat());
  assert.ok(cancelIds.has(chatB.id), `expected parent chatB ${chatB.id} in ${[...cancelIds]}`);
  assert.ok(cancelIds.has(chatA.id), `expected root chatA ${chatA.id} in ${[...cancelIds]}`);

  // Now dispatch another work to chatC and requeueUnstartedDispatched -> chatC must be notified even though conversationId becomes undefined
  const {work: workC2} = mail.submit(entityB, {
    to: entityC,
    key: 'work-b-to-c-002',
    text: 'Work C2',
    kind: 'task',
    parent: workB.id,
  });
  const msgC2 = mail.attachAutoDispatch(workC2.id, chatC.id, () => {}, {
    expectedStopRevision: 'rev-1',
    policyUpdatedAt: Date.now(),
    autoDispatchSince: Date.now() - 1000,
    cutoffWorkRowId: 0,
    ownerConversationId: chatA.id,
  });
  assert.ok(msgC2);

  notifications.length = 0;
  const requeued = mail.requeueUnstartedDispatched(workC2.id, msgC2!);
  assert.equal(requeued, true);
  assert.equal(mail.get(workC2.id).conversationId, undefined);
  const requeueIds = new Set(notifications.flat());
  assert.ok(requeueIds.has(chatC.id), `expected previous recipient chatC ${chatC.id} in ${[...requeueIds]}`);
  assert.ok(requeueIds.has(chatB.id), `expected parent chatB ${chatB.id} in ${[...requeueIds]}`);
  assert.ok(requeueIds.has(chatA.id), `expected root chatA ${chatA.id} in ${[...requeueIds]}`);
});

test('SEQ111-P0-2 (110-V3-P2-02): Store.afterCommit refuses unmanaged external SQLite BEGIN and Dispatcher uses managed Store.transaction', (t) => {
  const dir = mkTemp('cohavero-seq111-p2-02-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());

  let fired = 0;
  // Direct raw BEGIN followed by afterCommit directly -> fail-closed
  store.db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(
      () => store.afterCommit(() => { fired++; }),
      /unmanaged SQLite transaction/i,
    );
    // Nested Store.transaction inside raw BEGIN -> afterCommit still fails closed and rolls back savepoint
    assert.throws(
      () => store.transaction(() => {
        store.afterCommit(() => { fired++; });
      }),
      /unmanaged SQLite transaction/i,
    );
  } finally {
    store.db.exec('ROLLBACK');
  }
  assert.equal(fired, 0, 'unmanaged transaction must never fire afterCommit');

  // After rollback, normal managed Store.transaction works cleanly
  store.transaction(() => {
    store.afterCommit(() => { fired++; });
  }, true);
  assert.equal(fired, 1);

  // Dispatcher uses Store.transaction cleanly (allows afterCommit inside if composed)
  const dispatcher = new Dispatcher({work: dir, projects: dir} as any, store, {specs: () => [], changed() {}});
  const state = dispatcher.setAutoDispatch(true);
  assert.equal(state.enabled, true);
});

test('SEQ111-P0-3: POST /api/insights/read triggers SSE notifyInsights only when rows actually change', async (t) => {
  const dir = mkTemp('cohavero-seq111-insights-read-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const insights = new WorkspaceInsights(store, mail);
  t.after(() => insights.close());

  insights.notice('result:msg-1', {kind: 'result', chat: 'c1', text: 'Done'}, 'rev-1');
  const row = store.db.prepare("SELECT topic, seq FROM ux_attention WHERE topic='result:msg-1'").get() as {topic: string; seq: number};
  assert.ok(row && row.seq > 0);

  let insightsNotifications = 0;
  const postRead = async (payload: any) => {
    const {res, result} = makeRes();
    const handled = await handleManagerWorkspaceRoute(
      {method: 'POST', socket: {remoteAddress: '127.0.0.1'}} as any,
      res,
      new URL('http://127.0.0.1/api/insights/read'),
      ['api', 'insights', 'read'],
      createTestManagerContext({
        insights,
        body: async () => payload,
        notifyInsights: () => { insightsNotifications++; },
      }),
    );
    assert.equal(handled, true);
    return result();
  };

  // First read mutates ux_attention -> emits SSE insights notification
  const first = await postRead({items: [{topic: row.topic, seq: row.seq}]});
  assert.equal(first.status, 200);
  assert.equal(insightsNotifications, 1);

  // Idempotent repeat -> 0 rows changed -> 0 redundant SSE notifications
  const repeat = await postRead({items: [{topic: row.topic, seq: row.seq}]});
  assert.equal(repeat.status, 200);
  assert.equal(insightsNotifications, 1);

  // Marking unread mutates ux_attention -> emits SSE insights notification
  const unread = await postRead({items: [{topic: row.topic, seq: row.seq}], unread: true});
  assert.equal(unread.status, 200);
  assert.equal(insightsNotifications, 2);

  // Repeat unread -> 0 redundant notifications
  const unreadRepeat = await postRead({items: [{topic: row.topic, seq: row.seq}], unread: true});
  assert.equal(unreadRepeat.status, 200);
  assert.equal(insightsNotifications, 2);

  // clearReminders -> mutates -> emits SSE
  const cleared = await postRead({items: [{topic: row.topic, seq: row.seq}], clearReminders: true});
  assert.equal(cleared.status, 200);
  assert.equal(insightsNotifications, 3);
});

test('SEQ111-P0-4: readActiveWorksForConversation and projectActivity have identical results with readInputs active vs inactive', (t) => {
  const dir = mkTemp('cohavero-seq111-readinputs-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const entityA = randomUUID();
  const entityB = randomUUID();
  mail.sync([
    {id: entityA, project: 'proj-p', entity: 'Alpha', title: 'Alpha', cwd: dir, charter: path.join(dir, 'Alpha.md')} as any,
    {id: entityB, project: 'proj-p', entity: 'Beta', title: 'Beta', cwd: dir, charter: path.join(dir, 'Beta.md')} as any,
  ]);
  const chatA = store.create({
    id: randomUUID(), title: 'Alpha', project: 'proj-p', entity: 'Alpha', entityId: entityA,
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });
  const {work: activeWork} = mail.submit(entityB, {to: entityA, key: 'k-active-0001', text: 'Active', kind: 'task'});
  const {work: doneWork} = mail.submit(entityB, {to: entityA, key: 'k-done-00001', text: 'Done', kind: 'task'});
  doneWork.conversationId = chatA.id;
  doneWork.status = 'completed';
  mail.save(doneWork);
  activeWork.conversationId = chatA.id;
  mail.save(activeWork);

  const direct = readActiveWorksForConversation(store, chatA.id);
  const scoped = store.readInputs.run(() => readActiveWorksForConversation(store, chatA.id));
  assert.deepEqual(direct.map((w) => w.id), [activeWork.id]);
  assert.deepEqual(scoped.map((w) => w.id), direct.map((w) => w.id));

  const runtime = {
    agents: new Set<string>(),
    starting: new Set<string>(),
    pumping: new Set<string>(),
    finishing: new Set<string>(),
    changing: new Set<string>(),
    recovering: new Set<string>(),
    shuttingDown: false,
    dispatcherStopped: false,
    dispatcherEnabled: true,
    engineHeld: false,
    specs: () => [],
  };
  const attention = store.ownerAttention.project(chatA, []);
  const actDirect = projectActivity(store, mail, chatA, attention, runtime);
  const actScoped = store.readInputs.run(() => projectActivity(store, mail, chatA, attention, runtime));
  assert.deepEqual(actScoped, actDirect);
});

test('SEQ111-P0-5: retired GET /api/entities/terminal is unhandled, SearchIndex rejects legacy non-external-content schema without ux_search_rows, and shouldPollProgress gates hidden idle polling', async (t) => {
  const dir = mkTemp('cohavero-seq111-retired-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const {res} = makeRes();
  const handled = await handleManagerWorkspaceRoute(
    {method: 'GET', socket: {remoteAddress: '127.0.0.1'}} as any,
    res,
    new URL('http://127.0.0.1/api/entities/terminal?project=p&entity=e'),
    ['api', 'entities', 'terminal'],
    createTestManagerContext({
      cfg: {work: dir, projects: dir} as any,
    }),
  );
  assert.equal(handled, false);

  // Fresh SearchIndex uses external-content FTS5 and creates zero ux_search_rows table
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());
  const searchPath = path.join(dir, 'search-index.sqlite');
  const idx = new SearchIndex(store, searchPath);
  t.after(() => idx.close());
  assert.equal(idx.externalContentFts, true);
  assert.equal(
    idx.searchDb.prepare("SELECT 1 FROM sqlite_master WHERE name='ux_search_rows'").get(),
    undefined,
  );

  // Legacy ux_documents schema without doc_rowid fails closed instead of rebuilding ux_search_rows
  const legacyPath = path.join(dir, 'legacy-search.sqlite');
  const legacyDb = new DatabaseSync(legacyPath);
  legacyDb.exec('CREATE TABLE ux_documents(id TEXT PRIMARY KEY,scope TEXT,project TEXT,entity TEXT,kind TEXT,created_at TEXT,fingerprint TEXT,data TEXT);');
  legacyDb.close();
  assert.throws(() => new SearchIndex(store, legacyPath), /external-content FTS5/i);

  // ChatProgress polling gate: idle + hidden => false (0 background /progress requests!)
  assert.equal(shouldPollProgress(false, false), false);
  assert.equal(shouldPollProgress(true, false), true);
  assert.equal(shouldPollProgress(false, true), true);
  assert.equal(shouldPollProgress(true, true), true);
});

test('SEQ111-P0-6 (111-P1-01): ProgressHeadScheduler delivers one deferred catch-up after throttle, in-flight read, or hidden tab, coalesces bursts, and cancels on dispose', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let clock = 10_000;
  let visible = true;
  let calls = 0;
  let releaseInFlight: (() => void) | null = null;
  const scheduler = new ProgressHeadScheduler(
    () => {
      calls++;
      if (calls === 2) {
        return new Promise<void>((resolve) => {
          releaseInFlight = resolve;
        });
      }
    },
    () => visible,
    () => clock,
    1500,
  );

  // 1. Initial load runs immediately
  scheduler.request(false);
  await Promise.resolve();
  assert.equal(calls, 1);

  // 2. Fast completion arrives 474ms after initial start + burst of 3 durable revisions -> coalesced into ONE deferred catch-up at +1026ms
  clock += 474;
  scheduler.request(true);
  scheduler.request(true);
  scheduler.request(true);
  assert.equal(calls, 1);
  clock += 1025;
  t.mock.timers.tick(1025);
  assert.equal(calls, 1);
  clock += 1;
  t.mock.timers.tick(1);
  assert.equal(calls, 2, 'one catch-up fetch must fire after minGap');

  // 3. While call #2 is still in flight, a durable revision (e.g. engine error or report) arrives
  clock += 2000;
  scheduler.request(true);
  assert.equal(calls, 2);
  releaseInFlight!();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 3, 'in-flight durable revision must trigger immediate catch-up upon settlement');

  // 4. Hidden tab latches revision without firing, then catches up once on visibility restore
  clock += 2000;
  visible = false;
  scheduler.request(true);
  assert.equal(calls, 3);
  visible = true;
  scheduler.onVisible();
  await Promise.resolve();
  assert.equal(calls, 4);
  // No pending revision -> onVisible fires 0 extra requests
  clock += 5000;
  scheduler.onVisible();
  assert.equal(calls, 4);

  // 5. Dispose cancels pending deferred timer (chat switch)
  scheduler.request(false);
  await Promise.resolve();
  assert.equal(calls, 5);
  clock += 200;
  scheduler.request(true);
  scheduler.dispose();
  clock += 5000;
  t.mock.timers.tick(5000);
  assert.equal(calls, 5);
});

test('SEQ111-P0-7 (111-P2-01 & 111-P2-02): isLiveProgressStatus matches server Status reconciling and WorkspaceMail reconciles status column drift before using partial index', (t) => {
  // 111-P2-01: server uses reconciling, never recovering
  assert.equal(isLiveProgressStatus('running'), true);
  assert.equal(isLiveProgressStatus('reconciling'), true);
  assert.equal(isLiveProgressStatus('recovering'), false);
  assert.equal(isLiveProgressStatus('idle'), false);
  assert.equal(isLiveProgressStatus('completed'), false);
  assert.equal(isLiveProgressStatus(undefined), false);

  // 111-P2-02: drifted row with terminal column status='completed' but active JSON $.status='waiting_owner'
  const dir = mkTemp('cohavero-seq111-drift-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store = new Store(dbPath);
  t.after(() => store.close());
  const mail0 = new WorkspaceMail(store);
  const entityA = randomUUID();
  const entityB = randomUUID();
  mail0.sync([
    {id: entityA, project: 'proj-p', entity: 'Alpha', title: 'Alpha', cwd: dir, charter: path.join(dir, 'Alpha.md')} as any,
    {id: entityB, project: 'proj-p', entity: 'Beta', title: 'Beta', cwd: dir, charter: path.join(dir, 'Beta.md')} as any,
  ]);
  const chatA = store.create({
    id: randomUUID(), title: 'Alpha', project: 'proj-p', entity: 'Alpha', entityId: entityA,
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });
  const driftedId = randomUUID();
  const driftedWork = {
    id: driftedId, key: 'drifted-key-0001', fingerprint: 'fp-drift', from: entityB, to: entityA,
    kind: 'task', text: 'Drifted work', attachments: [], parent: null, replyTo: null,
    root: driftedId, depth: 0, status: 'waiting_owner', reason: 'Needs owner',
    createdAt: Date.now(), updatedAt: Date.now(), conversationId: chatA.id,
  };
  // Inject corrupted/legacy row where SQL column is 'completed' while JSON says 'waiting_owner'
  store.db
    .prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)')
    .run(driftedId, entityB, driftedWork.key, entityA, null, 'completed', JSON.stringify(driftedWork));

  // Re-opening WorkspaceMail reconciles column drift before partial index reads
  const mail = new WorkspaceMail(store);
  const colRow = store.db.prepare('SELECT status FROM workspace_work WHERE id=?').get(driftedId) as {status: string};
  assert.equal(colRow.status, 'waiting_owner');
  assert.ok(mail.activeWorks().some((w) => w.id === driftedId));
  assert.equal(mail.blockingIncomingWorkForLane(chatA)?.id, driftedId);
  assert.ok(readActiveWorksForConversation(store, chatA.id).some((w) => w.id === driftedId));
});
