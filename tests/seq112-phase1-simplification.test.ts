import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {resourceChanged, publishResourceChange, subscribeTopic} from '../ui/resource-refresh.ts';
import {
  isProgressVersionCovered,
  mergeProgressVersion,
  ProgressHeadScheduler,
} from '../ui/progress-state.ts';

function makeTempDir(t: any, prefix: string, onCleanup?: () => void) {
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), prefix));
  t.after(() => {
    try { onCleanup?.(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return dir;
}

function registerEntity(mail: WorkspaceMail, dir: string, project: string, entity: string) {
  const charter = path.join(dir, `${entity}.md`);
  fs.writeFileSync(charter, `# ${entity}\n`, 'utf8');
  mail.sync([
    {
      id: '11111111-1111-4111-8111-111111111111',
      project,
      entity,
      title: entity,
      cwd: dir,
      charter,
      engines: {},
    } as any,
  ]);
}

function mockRes(req?: any) {
  let statusCode = 200;
  let body = '';
  const headers: Record<string, any> = {};
  const res: any = {
    req,
    destroyed: false,
    headersSent: false,
    setHeader(k: string, v: any) { headers[k.toLowerCase()] = v; },
    getHeader(k: string) { return headers[k.toLowerCase()]; },
    writeHead(code: number, hdrs?: Record<string, any>) {
      statusCode = code;
      if (hdrs) for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
      res.headersSent = true;
      return res;
    },
    end(chunk?: any) {
      if (chunk !== undefined) body += String(chunk);
    },
  };
  return {
    res: res as http.ServerResponse,
    headers,
    status: () => statusCode,
    json: () => (body ? JSON.parse(body) : null),
  };
}

test('SEQ112-1A-1: Store + UnreadTracker drop legacy ux_insights_changes triggers/tables and prune stale cancelled works with 0 WAL bytes on clean reopen', (t) => {
  const dir = makeTempDir(t, 'seq112-1a-cleanup-');
  const dbPath = path.join(dir, 'workspace.sqlite');
  let store = new Store(dbPath);
  let mail = new WorkspaceMail(store);
  let insights = new WorkspaceInsights(store, mail);

  // Inject legacy ux_insights_changes table/trigger + durable read receipt + stale cancelled ghost work notice.
  store.db.exec(`
    CREATE TABLE ux_insights_changes(kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(kind, id));
    CREATE TABLE ux_insights_projection(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
    CREATE TRIGGER ux_insights_changes_conversations_INSERT AFTER INSERT ON conversations BEGIN
      INSERT OR IGNORE INTO ux_insights_changes VALUES('chat', NEW.id);
    END;
  `);
  insights.notice('result:keep-me', {kind: 'result', text: 'kept', chat: 'c1'}, 'v1');
  const keptBefore = insights.attention().find((i) => i.topic === 'result:keep-me')!;
  insights.acknowledge([keptBefore]);
  store.db
    .prepare('INSERT INTO ux_attention(topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,0)')
    .run('work:ghost-cancelled', 'fp-ghost', JSON.stringify({kind: 'work', status: 'cancelled', workId: 'ghost-cancelled'}), 0);
  store.db
    .prepare('INSERT INTO ux_attention(topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,0)')
    .run('chat:ghost-running', 'fp-chat', JSON.stringify({kind: 'work', status: 'running', chat: 'ghost'}), 0);

  insights.close();
  store.close();

  // Reopen: drops legacy triggers/tables and prunes stale ephemeral rows while preserving durable result receipt.
  store = new Store(dbPath);
  mail = new WorkspaceMail(store);
  insights = new WorkspaceInsights(store, mail);
  const triggers = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'ux_insights_changes_%'")
    .all();
  assert.equal(triggers.length, 0, 'all ux_insights_changes_* triggers must be dropped');
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ux_insights_changes','ux_insights_projection')")
    .all();
  assert.equal(tables.length, 0, 'legacy dirty tracking tables must be dropped');
  const rows = store.db.prepare('SELECT topic, seq, read_seq FROM ux_attention').all() as any[];
  assert.deepEqual(
    rows.map((r) => r.topic),
    ['result:keep-me'],
    'durable result receipt preserved while ghost cancelled/running rows pruned',
  );
  assert.equal(rows[0].read_seq, keptBefore.seq, 'read_seq preserved intact');
  insights.close();
  store.close();

  // Checkpoint WAL and reopen again: clean DB must produce 0 bytes in WAL.
  const walCheck = new DatabaseSync(dbPath);
  walCheck.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  walCheck.close();

  store = new Store(dbPath);
  mail = new WorkspaceMail(store);
  insights = new WorkspaceInsights(store, mail);
  const walPath = dbPath + '-wal';
  const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
  assert.equal(walSize, 0, 'clean DB reopen must write 0 bytes to WAL');
  insights.close();
  store.close();
});

test('SEQ112-1A-2: live attention projects work/question/blocked synchronously with 0ms lag, 0 SQLite writes on read, and 0 ghost cancelled works', (t) => {
  let store!: Store;
  let insights!: WorkspaceInsights;
  const dir = makeTempDir(t, 'seq112-1a-live-', () => {
    insights?.close();
    store?.close();
  });
  store = new Store(path.join(dir, 'workspace.sqlite'));
  const mail = new WorkspaceMail(store);
  registerEntity(mail, dir, 'Demo', 'Alpha');
  const ownerTasks = new OwnerTasks(store, mail);
  insights = new WorkspaceInsights(store, mail);
  let receiptNotifications = 0;
  insights.onReceiptChanged = () => { receiptNotifications++; };
  const requests = new Map<string, any>();
  insights.setPendingRequestsProvider(() => requests);

  const chat = store.create({
    engine: 'codex',
    profile: 'test',
    cwd: dir,
    title: 'Alpha',
    project: 'Demo',
    entity: 'Alpha',
  });

  // 1) Status -> running appears IMMEDIATELY without calling insights.sync()!
  store.update(chat.id, {status: 'running', task: 'Build release'});
  const liveRun = insights.attentionSummary(chat.id);
  const chatNotice = liveRun.items.find((i) => i.topic === 'chat:' + chat.id);
  assert.equal(chatNotice?.kind, 'work');
  assert.equal(liveRun.counts.active, 1);

  // 2) Live question in pendingRequests appears IMMEDIATELY!
  store.event(chat.id, 'question', 'Need answer', {
    requestId: 'req-1',
    params: {questions: [{question: 'Deploy now?'}]},
  });
  requests.set('req-1', {conversationId: chat.id});
  const liveQ = insights.attentionSummary(chat.id);
  const qNotice = liveQ.items.find((i) => i.topic === 'chat:' + chat.id);
  assert.equal(qNotice?.kind, 'question');
  assert.equal(qNotice?.text, 'Deploy now?');

  // 3) Clear question, create owner task, then cancel it -> ZERO ghost cancelled works!
  requests.clear();
  store.update(chat.id, {status: 'idle'});
  const work = ownerTasks.create(chat.id, 'task-key-cancel-1', 'Temporary task', 'Goal');
  assert.ok(
    insights.attentionSummary(chat.id).items.some((i) => i.topic === 'work:' + work.id && i.kind === 'work'),
    'active owner task is visible synchronously',
  );
  mail.save({...work, status: 'cancelled'});
  assert.equal(
    insights.attentionSummary(chat.id).items.some((i) => i.topic === 'work:' + work.id),
    false,
    'cancelled work disappears immediately and never lingers as ghost kind=work',
  );

  // 4) Completed primary answer immediately creates durable result receipt without calling sync()!
  store.reply(chat.id, 'primary-ans-1', 'Final report ready', 'completed', {authorKind: 'primary'});
  assert.ok(receiptNotifications >= 1, 'onReceiptChanged fired immediately on primary reply');
  assert.ok(
    insights.attentionSummary(chat.id).items.some((i) => i.topic === 'result:primary-ans-1' && i.unread === true),
    'primary answer result receipt available immediately',
  );

  // 5) Read-only guarantee: attentionSummary / attention / attentionPage / liveStateSignature work under PRAGMA query_only=ON!
  store.db.exec('PRAGMA query_only = ON');
  try {
    const roSummary = insights.attentionSummary(chat.id);
    assert.ok(roSummary.items.some((i) => i.topic === 'result:primary-ans-1'));
    assert.ok(Array.isArray(insights.attention()));
    assert.ok(Array.isArray(insights.attentionPage({limit: 10}).items));
    assert.ok(Array.isArray(insights.liveStateSignature()));
  } finally {
    store.db.exec('PRAGMA query_only = OFF');
  }
});

test('SEQ112-1A-3: decoupled SearchIndex.syncSearch() indexes incrementally without write-locking workspace.sqlite', (t) => {
  let store!: Store;
  let insights!: WorkspaceInsights;
  const dir = makeTempDir(t, 'seq112-1a-fts-', () => {
    insights?.close();
    store?.close();
  });
  const wsPath = path.join(dir, 'workspace.sqlite');
  const searchPath = path.join(dir, 'search-index.sqlite');
  store = new Store(wsPath);
  const mail = new WorkspaceMail(store);
  insights = new WorkspaceInsights(store, mail, searchPath);

  const chat = store.create({
    engine: 'codex',
    profile: 'test',
    cwd: dir,
    title: 'SearchChat',
    project: 'Demo',
    entity: 'Indexer',
  });
  store.reply(chat.id, 'msg-1', 'Quantum synchrotron alpha', 'completed', {authorKind: 'primary'});

  // Enforce query_only=ON on workspace.sqlite during syncSearch() to prove ZERO write lock on workspace.sqlite!
  store.db.exec('PRAGMA query_only = ON');
  try {
    insights.syncSearch();
  } finally {
    store.db.exec('PRAGMA query_only = OFF');
  }
  assert.equal(insights.search('synchrotron').length, 1);

  // Incremental update: patch message text, run syncSearch() again under query_only=ON on workspace.sqlite
  store.patchMessage('msg-1', {text: 'Quantum resonator beta'});
  store.db.exec('PRAGMA query_only = ON');
  try {
    insights.syncSearch();
  } finally {
    store.db.exec('PRAGMA query_only = OFF');
  }
  assert.equal(insights.search('synchrotron').length, 0);
  assert.equal(insights.search('resonator').length, 1);
});

test('SEQ112-1B: GET /conversations/:id?view=chat returns activeTask/progressTasks/pendingInputs/taskOptions/progressVersion and /workspace?view=summary omits currentSession', async (t) => {
  let store!: Store;
  let insights!: WorkspaceInsights;
  const dir = makeTempDir(t, 'seq112-1b-', () => {
    insights?.close();
    store?.close();
  });
  const wsPath = path.join(dir, 'workspace.sqlite');
  store = new Store(wsPath);
  const mail = new WorkspaceMail(store);
  registerEntity(mail, dir, 'Demo', 'Worker');
  const ownerTasks = new OwnerTasks(store, mail);
  insights = new WorkspaceInsights(store, mail);
  const chatDelta = new ChatDeltaCache();

  const chat = store.create({
    engine: 'codex',
    profile: 'test',
    cwd: dir,
    title: 'Consolidated',
    project: 'Demo',
    entity: 'Worker',
  });
  const task = ownerTasks.create(chat.id, 'task-key-1b-001', 'Phase 1 Goal', 'Deliver Phase 1');
  store.update(chat.id, {activeTaskId: task.id});
  store.enqueue(chat.id, 'queued-msg-0001', 'Next queued input', []);
  store.event(chat.id, 'progress', 'Step 1', {taskId: task.id});

  const c = store.get(chat.id);
  const chatRes = mockRes();
  const handledChat = await handleConversationReadRoute(
    {method: 'GET', headers: {}} as any,
    chatRes.res,
    new URL(`http://127.0.0.1/api/conversations/${chat.id}?view=chat&window=bounded&direction=tail`),
    ['api', 'conversations', chat.id],
    c,
    createTestManagerContext({
      cfg: {work: dir, runtime: dir, projects: dir, databasePath: wsPath} as any,
      store,
      workspaceMail: mail,
      ownerTasks,
      chatDelta,
    }),
  );
  assert.equal(handledChat, true);
  assert.equal(chatRes.status(), 200);
  const body = chatRes.json();
  assert.equal(body.activeTask?.id, task.id);
  assert.equal(body.activeTask?.title, 'Phase 1 Goal');
  assert.ok(Array.isArray(body.progressTasks) && body.progressTasks.some((p: any) => p.id === task.id));
  assert.deepEqual(body.taskOptions, [{id: task.id, title: 'Phase 1 Goal'}]);
  assert.ok(Array.isArray(body.completedTaskEvidence));
  assert.equal(body.pendingInputs?.complete, true);
  assert.equal(body.pendingInputs?.items?.length, 1);
  assert.equal(body.pendingInputs?.items?.[0]?.id, 'queued-msg-0001');
  assert.ok(body.progressVersion && body.progressVersion.messages >= 1 && body.progressVersion.events >= 1);

  // chatProgress() returns the exact same progressVersion!
  const prog = await chatProgress({work: dir, runtime: dir, projects: dir, databasePath: wsPath} as any, chat.id);
  assert.deepEqual(prog.progressVersion, body.progressVersion);

  // GET /api/workspace?view=summary must NOT invoke currentSessionViews and must omit currentSession!
  let sessionViewsCalls = 0;
  const wsRes = mockRes();
  const handledWs = await handleManagerReadRoute(
    {method: 'GET', headers: {}} as any,
    wsRes.res,
    new URL('http://127.0.0.1/api/workspace?view=summary'),
    ['api', 'workspace'],
    createTestManagerContext({
      cfg: {work: dir, runtime: dir, projects: dir, databasePath: wsPath} as any,
      store,
      workspaceMail: mail,
      insights,
      sessions: {
        currentSessionViews: async () => {
          sessionViewsCalls++;
          return [];
        },
      },
    }),
  );
  assert.equal(handledWs, true);
  assert.equal(wsRes.status(), 200);
  assert.equal(sessionViewsCalls, 0, '/api/workspace?view=summary must not compute currentSessionViews');
  const wsBody = wsRes.json();
  assert.equal(wsBody.version, 1);
  for (const row of Object.values<any>(wsBody.summary || {})) {
    assert.equal(Object.hasOwn(row, 'currentSession'), false);
  }
});

test('SEQ112-1C & 111-V2-P2-01: topic routing isolates subscribers and progressVersion deduplicates detail follow-up while preserving catch-up races', async (t) => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1000});

  // 1) Topic isolation
  assert.equal(resourceChanged({topics: ['chat:A'], ids: ['A'], list: false}, '', false, ['insights']), false);
  assert.equal(resourceChanged({topics: ['chat:A'], ids: ['A'], list: false}, '', false, ['workspace']), false);
  assert.equal(resourceChanged({topics: ['chat:A'], ids: ['A'], list: false}, '', false, ['chat:B']), false);
  assert.equal(resourceChanged({topics: ['chat:A'], ids: ['A'], list: false}, '', false, ['chat:A']), true);
  assert.equal(resourceChanged({topics: ['insights'], insights: true, list: false}, '', false, ['insights', 'conversations']), true);
  assert.equal(resourceChanged({topics: ['workspace', 'insights', 'tasks:A'], workspace: true, insights: true, taskIds: ['A'], list: false}, '', false, ['workspace']), true);
  assert.equal(resourceChanged({topics: ['workspace', 'insights', 'tasks:A'], workspace: true, insights: true, taskIds: ['A'], list: false}, '', false, ['conversations']), false);

  let catalogHits = 0;
  const unsub = subscribeTopic(['catalog'], () => { catalogHits++; });
  publishResourceChange({topics: ['insights'], insights: true, list: false});
  assert.equal(catalogHits, 0);
  publishResourceChange({topics: ['catalog'], catalog: true, list: false});
  assert.equal(catalogHits, 1);
  unsub();

  // 2) progressVersion coverage + ProgressHeadScheduler.clearPending() (111-V2-P2-01 vs 111-P1-01)
  assert.equal(isProgressVersionCovered({messages: 6, events: 11}, {messages: 6, events: 11}), true);
  assert.equal(isProgressVersionCovered({messages: 7, events: 12}, {messages: 6, events: 11}), true);
  assert.equal(isProgressVersionCovered({messages: 5, events: 11}, {messages: 6, events: 11}), false);
  assert.equal(isProgressVersionCovered({messages: 6, events: 10}, {messages: 6, events: 11}), false);
  assert.equal(isProgressVersionCovered(null, {messages: 6, events: 11}), false);
  assert.deepEqual(mergeProgressVersion({messages: 5, events: 12}, {messages: 7, events: 10}), {messages: 7, events: 12});

  // In-flight /progress already confirms {6,11} after detail arrived mid-flight -> clearPending suppresses redundant 2nd GET!
  let fetches = 0;
  let releaseFirst!: () => void;
  const scheduler = new ProgressHeadScheduler(
    async () => {
      fetches++;
      if (fetches === 1) await new Promise<void>((r) => { releaseFirst = r; });
    },
    () => true,
    () => Date.now(),
    1500,
  );
  scheduler.request(true); // SSE-triggered GET #1 starts immediately
  assert.equal(fetches, 1);
  scheduler.request(true); // detail arrived mid-flight with same target version -> marks pending
  scheduler.clearPending(); // GET #1 returned >= wanted version & no new SSE arrived -> clear pending!
  releaseFirst();
  await new Promise<void>((r) => setImmediate(r));
  t.mock.timers.tick(5000);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(fetches, 1, '111-V2-P2-01: covered detail must NOT trigger a 2nd identical GET /progress');

  // Conversely, when a stale response does NOT cover wanted version, pending is NOT cleared and exact 1 catch-up runs!
  scheduler.request(true); // GET #2 starts
  assert.equal(fetches, 2);
  scheduler.request(true); // newer version arrives inside throttle window -> NOT cleared
  t.mock.timers.tick(1500);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(fetches, 3, '111-P1-01: uncovered newer version still triggers exact 1 catch-up GET');
  scheduler.dispose();

  // 3) Removed obsolete files/classes verification
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  assert.equal(fs.existsSync(path.join(repoRoot, 'src/insights-dirty.ts')), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'ui/first-content.ts')), false);
  assert.equal(fs.existsSync(path.join(repoRoot, 'ui/read-bootstrap.ts')), false);
  const refreshSrc = fs.readFileSync(path.join(repoRoot, 'ui/refresh.ts'), 'utf8');
  assert.equal(refreshSrc.includes('NavigationTaskGate'), false);
});

test('SEQ112-1A-resilience: liveNotices and syncWorkById never throw 404 when a work targets an unregistered/removed entity', (t) => {
  let store!: Store;
  const dir = makeTempDir(t, 'seq112-1a-unreg-', () => store?.close());
  const wsPath = path.join(dir, 'workspace.sqlite');
  store = new Store(wsPath);
  const mail = new WorkspaceMail(store);
  const insights = new WorkspaceInsights(store, mail);

  // Insert an active non-chat work whose target UUID is NOT in workspace_entities.
  const ghostEntId = '00000000-0000-4000-8000-000000000999';
  const workId = '11111111-1111-4111-8111-111111111999';
  const now = Date.now();
  const activeWork = {
    id: workId,
    key: 'ghost-entity-work-1',
    fingerprint: 'fp-ghost',
    from: 'owner',
    to: ghostEntId,
    kind: 'task',
    text: 'Work targeting removed entity',
    attachments: [],
    parent: null,
    replyTo: null,
    root: workId,
    depth: 0,
    status: 'running',
    reason: '',
    createdAt: now,
    updatedAt: now,
  };
  store.db
    .prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)')
    .run(workId, activeWork.from, activeWork.key, activeWork.to, null, activeWork.status, JSON.stringify(activeWork));

  const live = insights.attentionSummary();
  assert.ok(live.items.some((i: any) => i.topic === `work:${workId}` && i.kind === 'work'));
  assert.ok(insights.liveStateSignature().length >= 1);

  // Completing that work also builds a durable result receipt without throwing 404.
  const doneWork = {...activeWork, status: 'completed', result: 'Done without catalog entry', updatedAt: now + 5};
  store.db
    .prepare('UPDATE workspace_work SET status=?, data=? WHERE id=?')
    .run('completed', JSON.stringify(doneWork), workId);
  insights.sync(new Map());
  const afterDone = insights.attentionSummary();
  assert.ok(afterDone.items.some((i: any) => i.topic === `work:${workId}` && i.kind === 'result'));
});

test('SEQ112-v2-P1-01 & P2-01: upgrade from SEQ 111 drains pending ux_insights_changes into durable results and preserves active held=true marks idempotently with 0 WAL on reopen', (t) => {
  let store!: Store;
  const dir = makeTempDir(t, 'seq112-v2-p1-01-', () => store?.close());
  const wsPath = path.join(dir, 'workspace.sqlite');

  // Step 1: Prepare DB representing SEQ 111 v2 right before shutdown:
  // - 1 already-read durable result (result:old-msg)
  // - 1 active running owner task (W_held) pinned with hold_seq=seq ("Remind")
  // - 1 completed primary assistant reply (M_pending) + 1 completed root task (W_pending) queued in ux_insights_changes (NOT yet in ux_attention!)
  const s1 = new Store(wsPath);
  const m1 = new WorkspaceMail(s1);
  registerEntity(m1, dir, 'proj-up', 'Alpha');
  const chat = s1.create({
    id: '22222222-2222-4222-8222-222222222001',
    title: 'Upgrade Chat',
    project: 'proj-up',
    entity: 'Alpha',
    entityId: '11111111-1111-4111-8111-111111111111',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });
  const oldMsgId = 'old-result-msg-0001';
  s1.enqueue(chat.id, 'user-old-msg-0001', 'Old request', []);
  s1.reply(chat.id, oldMsgId, 'Old read answer', 'completed', {authorKind: 'primary'});
  const pendingMsgId = 'pending-result-msg-0002';
  s1.enqueue(chat.id, 'user-new-msg-0002', 'New request', []);
  s1.reply(chat.id, pendingMsgId, 'New completed answer after last sync', 'completed', {authorKind: 'primary'});

  const now = Date.now();
  const heldWorkId = '33333333-3333-4333-8333-333333333001';
  const heldWork = {
    id: heldWorkId,
    key: 'held-work-0001',
    fingerprint: 'fp-held',
    from: `chat:${chat.id}`,
    to: '11111111-1111-4111-8111-111111111111',
    kind: 'task',
    origin: 'chat',
    text: 'Active task with reminder',
    title: 'Active task with reminder',
    attachments: [],
    parent: null,
    replyTo: null,
    root: heldWorkId,
    depth: 0,
    status: 'running',
    reason: '',
    createdAt: now - 5000,
    updatedAt: now - 5000,
    conversationId: chat.id,
  };
  const pendingWorkId = '33333333-3333-4333-8333-333333333002';
  const pendingWork = {
    id: pendingWorkId,
    key: 'pending-work-0002',
    fingerprint: 'fp-pend',
    from: `chat:${chat.id}`,
    to: '11111111-1111-4111-8111-111111111111',
    kind: 'task',
    origin: 'chat',
    text: 'Completed root task before sync',
    title: 'Completed root task before sync',
    attachments: [],
    parent: null,
    replyTo: null,
    root: pendingWorkId,
    depth: 0,
    status: 'completed',
    result: 'Summary of completed root task',
    report: {status: 'completed', summary: 'Summary of completed root task'},
    reason: '',
    createdAt: now - 2000,
    updatedAt: now,
    conversationId: chat.id,
  };
  s1.db
    .prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)')
    .run(heldWorkId, heldWork.from, heldWork.key, heldWork.to, null, heldWork.status, JSON.stringify(heldWork));
  s1.db
    .prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)')
    .run(pendingWorkId, pendingWork.from, pendingWork.key, pendingWork.to, null, pendingWork.status, JSON.stringify(pendingWork));

  // Create SEQ 111 legacy tables & rows directly (simulating SEQ 111 v2 right before handover).
  s1.db.exec(`
    CREATE TABLE IF NOT EXISTS ux_attention(seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, data TEXT NOT NULL, read_seq INTEGER NOT NULL DEFAULT 0, hold_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS ux_insights_changes(kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(kind, id));
    CREATE TABLE IF NOT EXISTS ux_insights_projection(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
    INSERT OR REPLACE INTO ux_insights_projection(id, version) VALUES(1, 1);
  `);
  s1.db
    .prepare('INSERT INTO ux_attention(seq,topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,?,?)')
    .run(
      10,
      `result:${oldMsgId}`,
      'old-fp',
      JSON.stringify({kind: 'result', chat: chat.id, messageId: oldMsgId, text: 'Old read answer', status: 'completed'}),
      10,
      0,
    );
  s1.db
    .prepare('INSERT INTO ux_attention(seq,topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,?,?)')
    .run(
      11,
      `work:${heldWorkId}`,
      'held-fp',
      JSON.stringify({
        kind: 'work',
        title: heldWork.title,
        task: heldWork.title,
        text: heldWork.text,
        project: 'proj-up',
        entity: 'Alpha',
        chat: chat.id,
        workId: heldWorkId,
        taskId: heldWorkId,
        status: 'running',
      }),
      0,
      11,
    );
  // Queue the two newly completed items as SEQ 111 triggers would have done before shutdown:
  s1.db.prepare('INSERT INTO ux_insights_changes(kind, id) VALUES(?, ?)').run('message', pendingMsgId);
  s1.db.prepare('INSERT INTO ux_insights_changes(kind, id) VALUES(?, ?)').run('work', pendingWorkId);
  s1.close();

  // Step 2: Open with SEQ 112 (NO manual insights.sync()!)
  store = new Store(wsPath);
  const mail = new WorkspaceMail(store);
  const insights = new WorkspaceInsights(store, mail);

  // Verify immediately: BOTH pending results materialized (2/2), old read receipt untouched, held=true preserved!
  const summary = insights.attentionSummary(chat.id);
  const msgNotice = summary.items.find((i: any) => i.topic === `result:${pendingMsgId}`);
  const workNotice = summary.items.find((i: any) => i.topic === `work:${pendingWorkId}`);
  const oldNotice = summary.items.find((i: any) => i.topic === `result:${oldMsgId}`);
  const heldNotice = summary.items.find((i: any) => i.topic === `work:${heldWorkId}`);
  assert.ok(msgNotice && msgNotice.kind === 'result' && msgNotice.unread === true, '112-P1-01: pending message result must appear immediately after upgrade');
  assert.ok(workNotice && workNotice.kind === 'result' && workNotice.unread === true, '112-P1-01: pending root work result must appear immediately after upgrade');
  assert.ok(oldNotice && oldNotice.seq === 10 && oldNotice.unread === false, 'existing durable receipt must preserve seq/read_seq');
  assert.ok(heldNotice && heldNotice.kind === 'work' && heldNotice.held === true, '112-P2-01: held=true on active card must survive upgrade');

  // Verify legacy tables are dropped.
  const leftover = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ux_insights_changes','ux_insights_projection')")
    .all();
  assert.equal(leftover.length, 0);

  const msgSeqBefore = msgNotice.seq;
  const workSeqBefore = workNotice.seq;
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  store.close();

  // Step 3: Reopen a second time and verify idempotency (1 exact copy, identical seq, held=true still intact, 0 WAL bytes!)
  store = new Store(wsPath);
  const mail2 = new WorkspaceMail(store);
  const insights2 = new WorkspaceInsights(store, mail2);
  const walSize = fs.existsSync(wsPath + '-wal') ? fs.statSync(wsPath + '-wal').size : 0;
  assert.equal(walSize, 0, 'clean reopen after upgrade must write 0 bytes to WAL');
  const summary2 = insights2.attentionSummary(chat.id);
  assert.equal(summary2.items.filter((i: any) => i.topic === `result:${pendingMsgId}`).length, 1);
  assert.equal(summary2.items.filter((i: any) => i.topic === `work:${pendingWorkId}`).length, 1);
  assert.equal(summary2.items.find((i: any) => i.topic === `result:${pendingMsgId}`)?.seq, msgSeqBefore);
  assert.equal(summary2.items.find((i: any) => i.topic === `work:${pendingWorkId}`)?.seq, workSeqBefore);
  assert.equal(summary2.items.find((i: any) => i.topic === `work:${heldWorkId}`)?.held, true);
});

test('SEQ112-v2-P2-02 & P2-03: active task rename invalidates /api/insights ETag and attentionPage cursor paginates live + live->durable cleanly', async (t) => {
  let store!: Store;
  const dir = makeTempDir(t, 'seq112-v2-p2-02-03-', () => store?.close());
  const wsPath = path.join(dir, 'workspace.sqlite');
  store = new Store(wsPath);
  const mail = new WorkspaceMail(store);
  registerEntity(mail, dir, 'proj-p2', 'Alpha');
  const ownerTasks = new OwnerTasks(store, mail);
  const insights = new WorkspaceInsights(store, mail);

  const chat = store.create({
    id: '22222222-2222-4222-8222-222222222002',
    title: 'Rename & Page Chat',
    project: 'proj-p2',
    entity: 'Alpha',
    entityId: '11111111-1111-4111-8111-111111111111',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });
  const t1 = ownerTasks.create(chat.id, 'rename-task-1', 'First title', 'Goal');

  const routeDeps = createTestManagerContext({
    cfg: {work: dir, runtime: dir, projects: dir, databasePath: wsPath} as any,
    store,
    workspaceMail: mail,
    insights,
  });

  const getInsights = async (qs: string, inm?: string) => {
    const req = {method: 'GET', headers: inm ? {'if-none-match': inm} : {}} as any;
    const r = mockRes(req);
    await handleManagerReadRoute(
      req,
      r.res,
      new URL(`http://127.0.0.1/api/insights?${qs}`),
      ['api', 'insights'],
      routeDeps,
    );
    return {status: r.status(), etag: r.headers['etag'], body: r.status() === 304 ? null : r.json()};
  };

  // 112-P2-02: Two consecutive renames of an active root task must invalidate HTTP 304 ETag BOTH times!
  const r0 = await getInsights(`view=summary&chat=${chat.id}`);
  assert.equal(r0.status, 200);
  assert.ok(r0.etag);
  assert.equal(r0.body.items.find((i: any) => i.workId === t1.id)?.title, 'First title');

  // Unchanged -> 304
  const r0NotMod = await getInsights(`view=summary&chat=${chat.id}`, r0.etag);
  assert.equal(r0NotMod.status, 304);

  // Rename #1 -> 200 with new ETag + updated title
  ownerTasks.update(chat.id, {title: 'Second title'}, true);
  const r1 = await getInsights(`view=summary&chat=${chat.id}`, r0.etag);
  assert.equal(r1.status, 200, 'first rename must invalidate ETag');
  assert.notEqual(r1.etag, r0.etag);
  assert.equal(r1.body.items.find((i: any) => i.workId === t1.id)?.title, 'Second title');

  // Rename #2 (same status/order!) -> 200 with new ETag + updated title
  ownerTasks.update(chat.id, {title: 'Third title'}, true);
  const r2 = await getInsights(`view=summary&chat=${chat.id}`, r1.etag);
  assert.equal(r2.status, 200, 'second rename must ALSO invalidate ETag (112-P2-02)');
  assert.notEqual(r2.etag, r1.etag);
  assert.equal(r2.body.items.find((i: any) => i.workId === t1.id)?.title, 'Third title');

  // Unchanged after rename #2 -> 304
  const r2NotMod = await getInsights(`view=summary&chat=${chat.id}`, r2.etag);
  assert.equal(r2NotMod.status, 304);

  // 112-P2-03: 4 live cards + 1 durable result (total = 5) paginated with limit=1, limit=4, limit=3, limit=10!
  ownerTasks.create(chat.id, 'live-task-2', 'Task 2', 'Goal 2');
  ownerTasks.create(chat.id, 'live-task-3', 'Task 3', 'Goal 3');
  ownerTasks.create(chat.id, 'live-task-4', 'Task 4', 'Goal 4');
  store.reply(chat.id, 'dur-msg-p203', 'Durable result', 'completed', {authorKind: 'primary'});

  // limit=1: must step through all 5 items without dropping any!
  const seen1: string[] = [];
  let cursor1: string | null = null;
  for (let page = 0; page < 10; page++) {
    const res = await getInsights(`limit=1${cursor1 ? `&cursor=${encodeURIComponent(cursor1)}` : ''}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 5);
    assert.equal(res.body.items.length, 1);
    seen1.push(res.body.items[0].topic);
    if (!res.body.hasMore) {
      assert.equal(res.body.nextCursor, null);
      break;
    }
    assert.ok(typeof res.body.nextCursor === 'string' && res.body.nextCursor.length > 0, 'hasMore=true requires non-null nextCursor');
    cursor1 = res.body.nextCursor;
  }
  assert.equal(seen1.length, 5);
  assert.equal(new Set(seen1).size, 5);
  assert.ok(seen1.includes('result:dur-msg-p203'));

  // limit=4: exact boundary between 4 live items and 1 durable item!
  const p4a = await getInsights('limit=4');
  assert.equal(p4a.status, 200);
  assert.equal(p4a.body.total, 5);
  assert.equal(p4a.body.items.length, 4);
  assert.equal(p4a.body.hasMore, true, 'limit=4 with 4 live + 1 durable must report hasMore=true');
  assert.equal(p4a.body.nextCursor, 'durable');
  const p4b = await getInsights(`limit=4&cursor=${encodeURIComponent(p4a.body.nextCursor)}`);
  assert.equal(p4b.status, 200);
  assert.equal(p4b.body.items.length, 1);
  assert.equal(p4b.body.items[0].topic, 'result:dur-msg-p203');
  assert.equal(p4b.body.hasMore, false);
  assert.equal(p4b.body.nextCursor, null);

  // limit=3: crosses live->durable boundary inside page 2!
  const p3a = await getInsights('limit=3');
  assert.equal(p3a.body.items.length, 3);
  assert.equal(p3a.body.hasMore, true);
  assert.equal(p3a.body.nextCursor, 'live:3');
  const p3b = await getInsights('limit=3&cursor=live:3');
  assert.equal(p3b.body.items.length, 2);
  assert.equal(p3b.body.hasMore, false);
  assert.equal(p3b.body.nextCursor, null);

  // Invalid cursors reject with 400
  for (const bad of ['live:0', 'live:-1', 'abc', '0']) {
    await assert.rejects(() => getInsights(`limit=2&cursor=${encodeURIComponent(bad)}`), (e: any) => e?.status === 400);
  }
});

test('SEQ112-v2-P2-04: FTS5 syncSearch indexes BOTH local-Store and external-Store messages written to the same chat between sync ticks', (t) => {
  let store1!: Store;
  let store2!: Store;
  let insights!: WorkspaceInsights;
  const dir = makeTempDir(t, 'seq112-v2-p2-04-', () => {
    try { insights?.close(); } catch {}
    try { store2?.close(); } catch {}
    try { store1?.close(); } catch {}
  });
  const wsPath = path.join(dir, 'workspace.sqlite');
  const searchPath = path.join(dir, 'search-index.sqlite');
  store1 = new Store(wsPath);
  const mail1 = new WorkspaceMail(store1);
  insights = new WorkspaceInsights(store1, mail1, searchPath);
  const chat = store1.create({
    id: '22222222-2222-4222-8222-222222222004',
    title: 'Dual Writer Chat',
    project: 'proj-p204',
    entity: 'Alpha',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });
  insights.syncSearch(); // baseline cursor established

  // Write message 1 via local store1 (generates in-process dirty hint) AND message 2 via separate store2 (no hint in store1!)
  store2 = new Store(wsPath);
  store1.reply(chat.id, 'dual-local-1', 'Unique local token p204_local_alpha', 'completed', {authorKind: 'primary'});
  store2.reply(chat.id, 'dual-external-2', 'Unique external token p204_external_beta', 'completed', {authorKind: 'primary'});

  insights.syncSearch();
  const hitLocal = insights.searchPage('p204_local_alpha');
  const hitExternal = insights.searchPage('p204_external_beta');
  assert.equal(hitLocal.items.length, 1, 'local-Store reply must be searchable');
  assert.equal(hitExternal.items.length, 1, '112-P2-04: external-Store reply in same chat must NOT be skipped');
});
