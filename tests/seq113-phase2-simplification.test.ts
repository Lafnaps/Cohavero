import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {LaneRuntime, isLaneBusy} from '../src/lane-runtime.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {UnreadTracker} from '../src/unread-tracker.ts';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function mkTemp(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

function mockRes(reqHeaders: Record<string, string> = {}) {
  let statusCode = 200;
  let body = '';
  const headers: Record<string, string> = {};
  const res: any = {
    req: {headers: reqHeaders},
    destroyed: false,
    setHeader(k: string, v: any) {
      headers[k.toLowerCase()] = String(v);
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    writeHead(code: number, h?: Record<string, any>) {
      statusCode = code;
      if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
    },
    end(chunk?: any) {
      if (chunk !== undefined) body += String(chunk);
    },
  };
  return {
    res,
    status: () => statusCode,
    headers,
    raw: () => body,
    json: () => JSON.parse(body),
  };
}

async function freePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as any).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('SEQ113-2A: LaneRuntime + isLaneBusy unify all 10+1 lane states, preserve 102-P1-04/07 isolation, and auto-prune idle entries', () => {
  const lanes = new LaneRuntime();
  const cid = randomUUID();
  const fakeAgent: any = {turnId: ''};
  const startingAgent: any = {turnId: ''};

  assert.equal(lanes.activeLaneCount(), 0);
  assert.equal(lanes.isBusy(cid), false);
  assert.equal(isLaneBusy(lanes, cid), false);
  assert.equal(lanes.isRuntimeBusy(cid), false);
  assert.equal(lanes.hasAnyTransition(), false);

  // 102-P1-04: Unstarted agent in startingAgent is isolated from getAgent/hasAgent, yet isOwnAgent is true
  lanes.setStartingAgent(cid, startingAgent);
  assert.equal(lanes.hasAgent(cid), false);
  assert.equal(lanes.getAgent(cid), undefined);
  assert.equal(lanes.isOwnAgent(cid, startingAgent), true);
  assert.equal(lanes.isOwnAgent(cid, fakeAgent), false);

  const startPromise = Promise.resolve(startingAgent);
  lanes.setStarting(cid, startPromise, 'input-1');
  assert.equal(lanes.isStarting(cid), true);
  assert.equal(lanes.isOwnedOrStarting(cid), true);
  assert.equal(lanes.hasAnyTransition(), true);
  assert.equal(lanes.isBusy(cid), true);
  assert.equal(lanes.isBusy(cid, {allowStartingForInputId: 'input-1'}), false);
  assert.equal(lanes.isBusy(cid, {allowStartingForInputId: 'input-other'}), true);

  // Promotion moves startingAgent -> agent atomically
  lanes.promoteStartedAgent(cid, startingAgent);
  lanes.clearStarting(cid, 'input-1');
  assert.equal(lanes.getStartingAgent(cid), undefined);
  assert.equal(lanes.getAgent(cid), startingAgent);
  assert.equal(lanes.isBusy(cid), false);
  assert.equal(lanes.isBusy(cid, {includeAgent: true}), true);

  // Live turnId makes isRuntimeBusy true even with no transition flags
  startingAgent.turnId = 'turn-live-1';
  assert.equal(lanes.isBusy(cid), false);
  assert.equal(lanes.isRuntimeBusy(cid), true);
  startingAgent.turnId = '';
  assert.equal(lanes.isRuntimeBusy(cid), false);

  // 102-P1-07: Pump attempt token guard + ignorePumping / ignoreChanging semantics
  const tokA = Symbol('A');
  const tokB = Symbol('B');
  lanes.setPumping(cid, true);
  lanes.setPumpAttempt(cid, {token: tokA, inputId: 'msg-a'});
  assert.equal(lanes.isBusy(cid), true);
  assert.equal(lanes.isBusy(cid, {ignorePumping: true}), false);
  lanes.clearPumpAttempt(cid, tokB); // wrong token must NOT clear tokA
  assert.equal(lanes.getPumpAttempt(cid)?.token, tokA);
  lanes.clearPumpAttempt(cid, tokA);
  assert.equal(lanes.getPumpAttempt(cid), undefined);
  lanes.setPumping(cid, false);

  lanes.setChanging(cid, true);
  assert.equal(lanes.isBusy(cid), true);
  assert.equal(lanes.isBusy(cid, {ignoreChanging: true}), false);
  lanes.setChanging(cid, false);

  lanes.setAssignment(cid, '.codex-work');
  assert.equal(lanes.isBusy(cid), false);
  assert.equal(lanes.isBusy(cid, {includeAssignment: true}), true);
  assert.equal(lanes.isRuntimeBusy(cid), true);
  lanes.clearAssignment(cid);

  // Requests queries + clearRequests
  lanes.requests.set('req-1', {conversationId: cid, respond: () => {}, agent: startingAgent, delivery: 'pending'});
  assert.equal(lanes.hasPendingRequests(cid), true);
  assert.deepEqual(lanes.pendingRequestIds(cid), ['req-1']);
  assert.equal(lanes.isBusy(cid), false);
  assert.equal(lanes.isBusy(cid, {includeRequests: true}), true);
  assert.equal(lanes.isRuntimeBusy(cid), true);
  lanes.clearRequests(cid);
  assert.equal(lanes.hasPendingRequests(cid), false);

  // Activity membership zero-copy adapter matches state
  const membership = lanes.activityMembership();
  assert.equal(membership.agents.has(cid), true);
  lanes.setFinishing(cid, true);
  assert.equal(membership.finishing.has(cid), true);
  lanes.setFinishing(cid, false);

  // Deleting final field prunes the idle LaneState completely (0 memory leak)
  assert.equal(lanes.deleteAgent(cid, fakeAgent), false, 'mismatched expected agent must not delete');
  assert.equal(lanes.deleteAgent(cid, startingAgent), true);
  assert.equal(lanes.activeLaneCount(), 0, 'idle lane entry must be auto-pruned');
  assert.equal(lanes.hasAnyTransition(), false);
});

test('SEQ113-2B: ManagerContext removes all 6 circular lazy-getters, callback bags, and direct SQLite/JSONL reads in web.ts', () => {
  const managerSrc = fs.readFileSync(path.resolve('src/manager.ts'), 'utf8');
  const webSrc = fs.readFileSync(path.resolve('src/web.ts'), 'utf8');
  const managerLineCount = managerSrc.split('\n').length;
  assert.ok(managerLineCount < 850, `src/manager.ts should be slim (<850 lines, down from 1161), got ${managerLineCount}`);

  // All 6 circular lazy-getters & scattered sets/maps are gone from src/manager.ts
  for (const banned of [
    'getPump',
    'getSyncTurnModelSignatures',
    'getOnEvent',
    'getReconcile',
    'getObserveNativeSources',
    'getSwitchProfile',
    'startingAgents',
    'activePumpAttempts',
    'startingInputByChat',
  ]) {
    assert.equal(managerSrc.includes(banned), false, `src/manager.ts must not contain retired symbol: ${banned}`);
  }

  // No 25-56 field *Deps interfaces remain across manager-*.ts
  const managerFiles = fs
    .readdirSync(path.resolve('src'))
    .filter((f) => f.startsWith('manager-') && f.endsWith('.ts'));
  for (const file of managerFiles) {
    const src = fs.readFileSync(path.resolve('src', file), 'utf8');
    assert.doesNotMatch(
      src,
      /export interface \w+(?:RouteDeps|TurnEngineDeps|AgentPoolDeps|SessionProjectorDeps|AccountOpsDeps|ReconcilerDeps|WorkspaceDispatchDeps|ShutdownControllerDeps)\b/,
      `${file} must use ManagerContext instead of legacy callback-bag Deps interface`,
    );
  }

  // src/web.ts has ZERO direct SQLite / JSONL / chat-progress / chat-context imports
  const webCodeOnly = webSrc.replace(/\/\/.*$/gm, '');
  for (const banned of [
    'node:sqlite',
    'read-only-db',
    'ReadOnlyDbManager',
    'chat-context',
    'chat-progress',
    'native-history',
    'ReadQueue',
  ]) {
    assert.equal(webCodeOnly.includes(banned), false, `src/web.ts must not import or open ${banned}`);
  }
});

test('SEQ113-2C: live web proxies /message-state, /context, and /progress through manager with X-Manager-Epoch and X-Event-Seq', async (t) => {
  const root = mkTemp('seq113-web-proxy-');
  t.after(() => {
    try {
      fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
    } catch {}
  });
  const managerPort = await freePort();
  const webPort = await freePort();
  const cfg: any = {
    testMode: true,
    engineUpdatesEnabled: false,
    backupScheduleEnabled: false,
    dispatcherEnabled: false,
    host: '127.0.0.1',
    port: webPort,
    managerPort,
    node: process.execPath,
    runtime: path.join(root, 'runtime'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'projects'),
    userRoot: path.join(root, 'profiles'),
    kit: path.join(root, 'kit'),
    assets: path.join(root, 'assets'),
  };
  for (const k of ['runtime', 'work', 'cache', 'projects', 'userRoot', 'kit', 'assets']) {
    fs.mkdirSync(cfg[k], {recursive: true});
  }
  fs.mkdirSync(path.join(cfg.userRoot, '.codex-test'), {recursive: true});
  fs.writeFileSync(path.join(cfg.userRoot, '.codex-test', 'auth.json'), '{}');
  fs.writeFileSync(path.join(cfg.assets, 'index.html'), '<!doctype html><title>SEQ113</title>');
  const cfgPath = path.join(root, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));

  const env = {...process.env, AW_CONFIG: cfgPath, TSX_DISABLE_CACHE: '1'};
  const mgr = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/manager.ts')], {
    cwd: path.resolve('.'),
    env,
    windowsHide: true,
    stdio: 'pipe',
  });
  const web = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/web.ts')], {
    cwd: path.resolve('.'),
    env,
    windowsHide: true,
    stdio: 'pipe',
  });
  let logs = '';
  mgr.stdout?.on('data', (d) => (logs += '[mgr] ' + d));
  mgr.stderr?.on('data', (d) => (logs += '[mgr:err] ' + d));
  web.stdout?.on('data', (d) => (logs += '[web] ' + d));
  web.stderr?.on('data', (d) => (logs += '[web:err] ' + d));

  t.after(async () => {
    try {
      await fetch(`http://127.0.0.1:${webPort}/internal/shutdown`, {method: 'POST', body: '{}', signal: AbortSignal.timeout(3000)});
    } catch {}
    try {
      await fetch(`http://127.0.0.1:${managerPort}/internal/shutdown`, {method: 'POST', body: '{}', signal: AbortSignal.timeout(3000)});
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
    if (web.exitCode === null) web.kill();
    if (mgr.exitCode === null) mgr.kill();
  });

  const waitReady = async (url: string) => {
    for (let i = 0; i < 150; i++) {
      try {
        const res = await fetch(url, {signal: AbortSignal.timeout(1000)});
        if (res.status === 200) return res;
      } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
    throw Error(`Service did not become ready at ${url}\n${logs}`);
  };

  await waitReady(`http://127.0.0.1:${managerPort}/api/health`);
  await waitReady(`http://127.0.0.1:${webPort}/internal/health`);

  const healthRes = await fetch(`http://127.0.0.1:${webPort}/api/health`);
  assert.equal(healthRes.status, 200);
  const managerEpoch = healthRes.headers.get('x-manager-epoch');
  assert.ok(managerEpoch && managerEpoch.length > 10, 'health must expose X-Manager-Epoch');

  // Create a conversation through web -> manager
  const createRes = await fetch(`http://127.0.0.1:${webPort}/api/conversations`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({engine: 'codex', profile: '.codex-test', title: 'Proxy Check'}),
  });
  assert.equal(createRes.status, 201);
  const chat: any = await createRes.json();

  // Enqueue a user message via web -> manager
  const msgId = 'msg-proxy-check-0001';
  const sendRes = await fetch(`http://127.0.0.1:${webPort}/api/conversations/${chat.id}/messages`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({id: msgId, text: 'Hello proxy check', attachments: [], mode: 'queue', continuationMode: 'single_step'}),
  });
  assert.equal(sendRes.status, 202);

  // 1) GET /progress via web -> proxied to manager with X-Manager-Epoch & X-Event-Seq & Cache-Control: no-store
  const progRes = await fetch(`http://127.0.0.1:${webPort}/api/conversations/${chat.id}/progress`);
  assert.equal(progRes.status, 200);
  assert.equal(progRes.headers.get('x-manager-epoch'), managerEpoch, '/progress must be proxied from manager');
  assert.ok(progRes.headers.get('x-event-seq') !== null, '/progress must include X-Event-Seq from manager');
  assert.equal(progRes.headers.get('cache-control'), 'no-store');
  const progBody: any = await progRes.json();
  assert.ok(Array.isArray(progBody.entries));
  assert.ok(progBody.progressVersion && typeof progBody.progressVersion.messages === 'number');

  // 2) GET /context via web -> proxied to manager
  const ctxRes = await fetch(`http://127.0.0.1:${webPort}/api/conversations/${chat.id}/context`);
  assert.equal(ctxRes.status, 200);
  assert.equal(ctxRes.headers.get('x-manager-epoch'), managerEpoch, '/context must be proxied from manager');
  assert.equal(ctxRes.headers.get('cache-control'), 'no-store');
  const ctxBody: any = await ctxRes.json();
  assert.equal(typeof ctxBody.messages, 'object');
  assert.ok(Array.isArray(ctxBody.tasks));

  // 3) GET /message-state via web -> proxied to manager
  const stateRes = await fetch(
    `http://127.0.0.1:${webPort}/api/conversations/${chat.id}/message-state?message=${encodeURIComponent(msgId)}`,
  );
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.headers.get('x-manager-epoch'), managerEpoch, '/message-state must be proxied from manager');
  assert.equal(stateRes.headers.get('cache-control'), 'no-store');
  const stateBody: any = await stateRes.json();
  assert.equal(stateBody.message?.id, msgId);

  // 4) Error parity: invalid message ID -> 400; missing conversation UUID -> 404
  const badMsgRes = await fetch(`http://127.0.0.1:${webPort}/api/conversations/${chat.id}/message-state?message=../bad`);
  assert.equal(badMsgRes.status, 400);
  const missingChatRes = await fetch(`http://127.0.0.1:${webPort}/api/conversations/${randomUUID()}/progress`);
  assert.equal(missingChatRes.status, 404);
});

test('SEQ113-2D (112-V2-P2-01): pre-migration chat rename preserves seq/read_seq/hold_seq of legacy chat:* result even after earlier primary reply', (t) => {
  const dir = mkTemp('seq113-p2-01-');
  t.after(() => {
    try {
      fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
    } catch {}
  });
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);

  const createMixedChat = (title: string) => {
    const c = store.create({engine: 'codex', profile: 'test', cwd: dir, title, status: 'completed'});
    // Earlier primary reply
    store.reply(c.id, `native-primary-${c.id}`, 'Earlier primary answer', 'completed', {authorKind: 'primary'});
    // Later legacy non-primary reply (authorKind omitted)
    const legacy = store.reply(c.id, `legacy-final-${c.id}`, 'Later legacy answer', 'completed');
    return {c, legacy};
  };

  const readChat = createMixedChat('Read Chat Renamed');
  const heldChat = createMixedChat('Held Chat Renamed');
  const primaryLatestChat = store.create({engine: 'codex', profile: 'test', cwd: dir, title: 'Primary Latest', status: 'completed'});
  store.reply(primaryLatestChat.id, `legacy-old-${primaryLatestChat.id}`, 'Old legacy', 'completed');
  store.reply(primaryLatestChat.id, `native-new-${primaryLatestChat.id}`, 'Newer primary', 'completed', {authorKind: 'primary'});

  // Seed legacy SEQ 111 tables + ux_attention rows with explicit read/hold receipts + pending metadata rename queue rows
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS ux_attention(seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, data TEXT NOT NULL, read_seq INTEGER NOT NULL DEFAULT 0, hold_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS ux_insights_projection(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ux_insights_changes(kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(kind, id));
    INSERT OR REPLACE INTO ux_insights_projection(id, version) VALUES(1, 1);
  `);

  const fpFor = (id: string, text: string) =>
    createHash('sha256').update(JSON.stringify(['result', id, text])).digest('hex');

  store.db
    .prepare('INSERT INTO ux_attention(seq, topic, fingerprint, data, read_seq, hold_seq) VALUES(?,?,?,?,?,?)')
    .run(
      4,
      'chat:' + readChat.c.id,
      fpFor(readChat.legacy.id, 'Later legacy answer'),
      JSON.stringify({kind: 'result', title: 'Old Read Title', chat: readChat.c.id, messageId: readChat.legacy.id, text: 'Later legacy answer'}),
      4,
      0,
    );
  store.db
    .prepare('INSERT INTO ux_attention(seq, topic, fingerprint, data, read_seq, hold_seq) VALUES(?,?,?,?,?,?)')
    .run(
      2,
      'chat:' + heldChat.c.id,
      fpFor(heldChat.legacy.id, 'Later legacy answer'),
      JSON.stringify({kind: 'result', title: 'Old Held Title', chat: heldChat.c.id, messageId: heldChat.legacy.id, text: 'Later legacy answer'}),
      0,
      2,
    );
  store.db
    .prepare('INSERT INTO ux_attention(seq, topic, fingerprint, data, read_seq, hold_seq) VALUES(?,?,?,?,?,?)')
    .run(
      5,
      'chat:' + primaryLatestChat.id,
      fpFor(`legacy-old-${primaryLatestChat.id}`, 'Old legacy'),
      JSON.stringify({kind: 'result', title: 'Primary Latest', chat: primaryLatestChat.id, messageId: `legacy-old-${primaryLatestChat.id}`, text: 'Old legacy'}),
      0,
      0,
    );

  // Queue metadata rename events for all 3 chats (reproducing pre-upgrade chat rename)
  const insChange = store.db.prepare('INSERT INTO ux_insights_changes(kind, id) VALUES(?,?)');
  insChange.run('metadata', readChat.c.id);
  insChange.run('metadata', heldChat.c.id);
  insChange.run('metadata', primaryLatestChat.id);

  // Constructing UnreadTracker runs migrateLegacyInsights()
  const tracker = new UnreadTracker(store, mail);

  const readRow = store.db
    .prepare('SELECT seq, read_seq, hold_seq, data FROM ux_attention WHERE topic=?')
    .get('chat:' + readChat.c.id) as any;
  assert.ok(readRow, 'read legacy chat:* row must survive rename migration');
  assert.equal(readRow.seq, 4, '112-V2-P2-01: read chat:* must keep original seq=4');
  assert.equal(readRow.read_seq, 4, '112-V2-P2-01: read chat:* must stay read (read_seq=4)');
  assert.equal(readRow.hold_seq, 0);
  assert.equal(JSON.parse(readRow.data).title, 'Read Chat Renamed');

  const heldRow = store.db
    .prepare('SELECT seq, read_seq, hold_seq, data FROM ux_attention WHERE topic=?')
    .get('chat:' + heldChat.c.id) as any;
  assert.ok(heldRow, 'held legacy chat:* row must survive rename migration');
  assert.equal(heldRow.seq, 2, '112-V2-P2-01: held chat:* must keep original seq=2');
  assert.equal(heldRow.read_seq, 0);
  assert.equal(heldRow.hold_seq, 2, '112-V2-P2-01: held chat:* must stay held (hold_seq=2)');
  assert.equal(JSON.parse(heldRow.data).title, 'Held Chat Renamed');

  // Control: when latest result IS primary, obsolete legacy chat:* IS removed and result:* exists
  const obsoleteRow = store.db
    .prepare('SELECT 1 FROM ux_attention WHERE topic=?')
    .get('chat:' + primaryLatestChat.id);
  assert.equal(obsoleteRow, undefined, 'obsolete legacy chat:* superseded by newer primary reply must be removed');
  const primaryResultRow = store.db
    .prepare('SELECT 1 FROM ux_attention WHERE topic=?')
    .get('result:native-new-' + primaryLatestChat.id);
  assert.ok(primaryResultRow, 'newer primary result:* receipt must be present');

  // Confirm public attention view reflects read/held states accurately
  const allItems = tracker.attention();
  const readItem = allItems.find((i: any) => i.topic === 'chat:' + readChat.c.id);
  const heldItem = allItems.find((i: any) => i.topic === 'chat:' + heldChat.c.id);
  assert.equal(readItem?.unread, false);
  assert.equal(heldItem?.held, true);
});

test('SEQ113-2D (112-V2-P2-02): GET /conversations/:id?view=chat returns completedTaskEvidence ONLY for unread, unheld completed work notices', async (t) => {
  const dir = mkTemp('seq113-p2-02-');
  t.after(() => {
    try {
      fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
    } catch {}
  });
  const wsPath = path.join(dir, 'workspace.sqlite');
  const store = new Store(wsPath);
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
  t.after(() => insights.close());
  const chatDelta = new ChatDeltaCache();

  const chat = store.create({engine: 'codex', profile: 'test', cwd: dir, title: '147 Tasks Chat'});

  const makeCompletedTask = (idx: number) => {
    const task = ownerTasks.create(chat.id, `task-key-${idx}`, `Task #${idx}`, `Goal #${idx}`);
    const inputId = `input-task-${idx}`;
    store.enqueue(chat.id, inputId, `Run task ${idx}`, []);
    store.patchMessage(inputId, {status: 'accepted', nativeTurnId: `turn-${idx}`, taskId: task.id});
    ownerTasks.bind(chat.id, inputId);
    ownerTasks.report(chat.id, {
      status: 'completed',
      summary: `Detailed completion summary #${idx}: ` + 'x'.repeat(2000),
    });
    store.patchMessage(inputId, {status: 'completed', completionPending: false});
    ownerTasks.finished(chat.id, inputId, 'completed');
    return task;
  };

  // Create 147 completed tasks and acknowledge all of them as read
  const historicalTasks = [];
  for (let i = 1; i <= 147; i++) {
    historicalTasks.push(makeCompletedTask(i));
  }
  const allWorkReceipts = store.db
    .prepare("SELECT topic, seq FROM ux_attention WHERE topic LIKE 'work:%'")
    .all() as Array<{topic: string; seq: number}>;
  assert.equal(allWorkReceipts.length, 147);
  insights.acknowledge(allWorkReceipts);

  const ctx = createTestManagerContext({
    cfg: {work: dir, runtime: dir, projects: dir, databasePath: wsPath} as any,
    store,
    workspaceMail: mail,
    ownerTasks,
    chatDelta,
  });

  const fetchChatView = async (since = '') => {
    const out = mockRes();
    const qs = since ? `view=chat&window=bounded&direction=tail&since=${encodeURIComponent(since)}` : 'view=chat&window=bounded&direction=tail';
    const handled = await handleConversationReadRoute(
      {method: 'GET', headers: {}} as any,
      out.res,
      new URL(`http://127.0.0.1/api/conversations/${chat.id}?${qs}`),
      ['api', 'conversations', chat.id],
      store.get(chat.id),
      ctx,
    );
    assert.equal(handled, true);
    assert.equal(out.status(), 200);
    return {body: out.json(), bytes: Buffer.byteLength(out.raw(), 'utf8')};
  };

  // All 147 tasks read -> completedTaskEvidence MUST be empty [] (0 bloat!)
  const initial = await fetchChatView();
  assert.deepEqual(initial.body.completedTaskEvidence, []);
  assert.ok(typeof initial.body.messageRevision === 'string' && initial.body.messageRevision.length > 10);
  const delta = await fetchChatView(initial.body.messageRevision);
  assert.deepEqual(delta.body.completedTaskEvidence, []);
  assert.ok(delta.body.messageDelta && Array.isArray(delta.body.messageDelta.upserts));
  assert.ok(delta.bytes < 65_000, `112-V2-P2-02: delta response must stay lean without 337KB historical task bloat, got ${delta.bytes} bytes`);

  // Complete task #148 (unread) -> completedTaskEvidence includes ONLY task #148
  const freshTask = makeCompletedTask(148);
  const withUnread = await fetchChatView();
  assert.equal(withUnread.body.completedTaskEvidence.length, 1);
  assert.equal(withUnread.body.completedTaskEvidence[0].id, freshTask.id);

  // Mark task #148 held -> omitted (taskResultCompanions skips held notices)
  const freshRow = store.db
    .prepare('SELECT topic, seq FROM ux_attention WHERE topic=?')
    .get('work:' + freshTask.id) as {topic: string; seq: number};
  insights.acknowledge([freshRow], true);
  const withHeld = await fetchChatView();
  assert.deepEqual(withHeld.body.completedTaskEvidence, []);

  // Clear reminder & mark read -> remains empty []
  insights.acknowledge([freshRow], false, false, true);
  const afterRead = await fetchChatView();
  assert.deepEqual(afterRead.body.completedTaskEvidence, []);
});

test('SEQ113-2D (112-V2-P2-03): clean reopen + CanonicalSearchProjection.step() writes 0 WAL bytes when already up-to-date', async (t) => {
  const dir = mkTemp('seq113-p2-03-');
  t.after(() => {
    try {
      fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
    } catch {}
  });
  const wsPath = path.join(dir, 'workspace.sqlite');
  const searchPath = path.join(dir, 'search-index.sqlite');

  // First boot: create chat + message, complete initial search indexing, checkpoint & close cleanly
  {
    const store = new Store(wsPath);
    const mail = new WorkspaceMail(store);
    const insights = new WorkspaceInsights(store, mail, searchPath);
    const chat = store.create({engine: 'codex', profile: 'test', cwd: dir, title: 'Zero WAL Restart'});
    store.reply(chat.id, 'native-msg-wal-1', 'Indexed once before restart', 'completed', {authorKind: 'primary'});
    insights.syncSearch();
    await insights.indexNative([], []);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    insights.close();
    store.close();
  }

  const walPath = wsPath + '-wal';
  const walSizeBefore = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
  assert.equal(walSizeBefore, 0, 'WAL must be truncated to 0 bytes before restart check');

  // Second boot (clean restart): open Store + WorkspaceMail + WorkspaceInsights and run indexHistories() steps
  {
    const store = new Store(wsPath);
    t.after(() => store.close());
    const mail = new WorkspaceMail(store);
    const insights = new WorkspaceInsights(store, mail, searchPath);
    t.after(() => insights.close());

    const changesBefore = Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n);
    insights.syncSearch();
    await insights.indexNative([], []);
    const changesAfter = Number((store.db.prepare('SELECT total_changes() AS n').get() as any).n);

    assert.equal(changesAfter - changesBefore, 0, '112-V2-P2-03: clean startup indexing must execute 0 main-DB writes');
    const walSizeAfter = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assert.equal(walSizeAfter, 0, `112-V2-P2-03: main workspace.sqlite-wal must remain 0 bytes on clean restart, got ${walSizeAfter}`);
  }
});
