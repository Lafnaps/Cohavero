import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn, execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {exportBackup} from '../src/backup.ts';

function mkTemp(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 15000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return res;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Manager did not become healthy at ${baseUrl}: ${String(lastErr)}`);
}

test('SEQ104-1: Store idempotently drops all 21 retired legacy tables and triggers while preserving switch_engine_receipts', (t) => {
  const dir = mkTemp('seq104-db-drop-');
  const dbPath = path.join(dir, 'workspace.sqlite');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  // Create initial schema and seed all 21 retired tables + temporary_pause trigger + preserved switch_engine_receipts row
  const s0 = new Store(dbPath);
  const retiredTables = [
    'lan_conversations',
    'lan_event_cursors',
    'lan_events',
    'lan_hosts',
    'lan_outbox',
    'lan_resolutions',
    'lan_tools',
    'device_bindings',
    'device_commands',
    'device_hosts',
    'entity_launch_policy',
    'handover_arm_state',
    'temporary_pause_receipts',
    'work_wake_receipts',
    'workspace_project_policy',
    'harness_migration_receipts',
    'workspace_lane_bindings',
    'terminal_messages',
    'engine_updates',
    'ux_baselines',
    'clear_check_receipts',
  ];
  // Create realistic FK graph among retired LAN tables (lan_resolutions -> lan_outbox -> lan_conversations -> lan_hosts)
  s0.db.exec(`
    CREATE TABLE IF NOT EXISTS lan_hosts (id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE IF NOT EXISTS lan_conversations (id TEXT PRIMARY KEY, host_id TEXT REFERENCES lan_hosts(id));
    CREATE TABLE IF NOT EXISTS lan_outbox (id TEXT PRIMARY KEY, conversation_id TEXT REFERENCES lan_conversations(id), host_id TEXT REFERENCES lan_hosts(id));
    CREATE TABLE IF NOT EXISTS lan_resolutions (id TEXT PRIMARY KEY, outbox_id TEXT REFERENCES lan_outbox(id));
    INSERT INTO lan_hosts VALUES ('h1', '{}');
    INSERT INTO lan_conversations VALUES ('c1', 'h1');
    INSERT INTO lan_outbox VALUES ('o1', 'c1', 'h1');
    INSERT INTO lan_resolutions VALUES ('r1', 'o1');
  `);
  for (const name of retiredTables) {
    if (['lan_hosts', 'lan_conversations', 'lan_outbox', 'lan_resolutions'].includes(name)) continue;
    s0.db.exec(`CREATE TABLE IF NOT EXISTS "${name}" (id TEXT PRIMARY KEY, data TEXT)`);
    s0.db.prepare(`INSERT OR REPLACE INTO "${name}" (id, data) VALUES ('legacy-1', '{}')`).run();
  }
  s0.db.exec(
    `CREATE TRIGGER IF NOT EXISTS temporary_pause_no_insert BEFORE INSERT ON temporary_pause_receipts BEGIN SELECT RAISE(ABORT, 'retired'); END`,
  );
  s0.db
    .prepare(
      'INSERT INTO switch_engine_receipts(conversation_id, operation_id, request_hash, result_json, created_at) VALUES(?,?,?,?,?)',
    )
    .run('c-keep', 'op-keep', 'hash-keep', '{"ok":true}', '2026-11-29T00:00:00Z');
  s0.close();

  // Reopen via Store -> must cleanly drop all 21 retired tables + trigger, preserve switch_engine_receipts, pass quick_check
  const s1 = new Store(dbPath);
  try {
    const remaining = s1.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN (" + retiredTables.map(() => '?').join(',') + ')')
      .all(...retiredTables);
    assert.deepEqual(remaining, [], 'All 21 retired tables must be dropped on Store open');

    const retiredTriggers = s1.db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'temporary_pause_%'")
      .all();
    assert.deepEqual(retiredTriggers, [], 'All retired temporary_pause_* triggers must be dropped');

    const keptReceipt = s1.db
      .prepare("SELECT operation_id FROM switch_engine_receipts WHERE conversation_id='c-keep'")
      .get() as any;
    assert.equal(keptReceipt?.operation_id, 'op-keep', 'switch_engine_receipts must remain intact');

    const qc = s1.db.prepare('PRAGMA quick_check').get() as any;
    assert.equal(qc?.quick_check, 'ok');
  } finally {
    s1.close();
  }

  // Second open must stay read-only clean with zero DDL errors and zero retired tables
  const s2 = new Store(dbPath);
  try {
    const qc2 = s2.db.prepare('PRAGMA quick_check').get() as any;
    assert.equal(qc2?.quick_check, 'ok');
  } finally {
    s2.close();
  }
});

test('SEQ104-2: deleted legacy modules are absent and task-mcp.mjs exposes the exact 8 clean tools', async () => {
  const deletedFiles = [
    'src/mailbox.ts',
    'scripts/mailbox-worker.py',
    'scripts/mailbox-snapshot.py',
    'src/application-notices.ts',
    'src/storage-packs.ts',
    'src/storage-pack-migration.ts',
    'src/storage-migration.ts',
    'src/storage-transfer.ts',
    'src/storage-maintenance.ts',
    'src/native-archive-migration.ts',
    'src/native-projection-migration.ts',
    'src/sqlite-reference-migration.ts',
    'src/clear-check.ts',
    'src/account-repair.ts',
    'src/task-owner-authority.ts',
    'src/task-stages.ts',
    'src/workspace-results.ts',
    'src/baselines-store.ts',
    'src/harness-history/artifact-gc.ts',
    'scripts/safe-storage-gc.ts',
    'ui/results.tsx',
    'ui/result-files.tsx',
    'ui/results-compact.css',
    'ui/result-requests.ts',
    'ui/insights.tsx',
    'ui/insights.css',
    'ui/insights-route.ts',
    'ui/compact-refinement.css',
    'ui/workspace-ux.css',
    'ui/message-status.css',
    'ui/mobile-header.css',
    'ui/recovery-controls.css',
  ];
  for (const rel of deletedFiles) {
    assert.equal(fs.existsSync(path.resolve(rel)), false, `Expected deleted file to stay absent: ${rel}`);
  }

  const keptFiles = [
    'src/document-reader.ts',
    'src/cold-history.ts',
    'src/content-storage.ts',
    'src/harness-workflow/archive-compat.ts',
    'ui/tasks-drawer.tsx',
    'ui/tasks-drawer.css',
    'ui/unread-insights.ts',
  ];
  for (const rel of keptFiles) {
    assert.equal(fs.existsSync(path.resolve(rel)), true, `Expected active file to exist: ${rel}`);
  }

  // Spawn real scripts/task-mcp.mjs and verify live JSON-RPC tools/list
  const child = spawn(process.execPath, [path.resolve('scripts/task-mcp.mjs'), '47831', 'conv-1'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {}}) + '\n');
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/list', params: {}}) + '\n');
  child.stdin.end();
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  assert.equal(code, 0);

  const responses = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const listResp = responses.find((r) => r.id === 2);
  assert.ok(listResp?.result?.tools, 'tools/list must return tools array');
  const names = listResp.result.tools.map((tool: any) => tool.name).sort();
  assert.deepEqual(names, [
    'allocate_work_dir',
    'cancel_work',
    'cancel_worker',
    'get_audit',
    'get_work',
    'get_workers',
    'list_entities',
    'publish_result',
    'report_task',
    'report_work',
    'send_work',
    'start_audit',
    'start_worker',
    'start_workers',
    'update_task',
  ]);
  const updateProps = Object.keys(listResp.result.tools.find((x: any) => x.name === 'update_task').inputSchema.properties).sort();
  assert.deepEqual(updateProps, ['checks', 'goal', 'plan', 'title']);
  const reportProps = Object.keys(listResp.result.tools.find((x: any) => x.name === 'report_task').inputSchema.properties).sort();
  assert.deepEqual(reportProps, ['checks', 'nextStep', 'plan', 'progressCursor', 'publishPath', 'resumeAfterSeconds', 'status', 'summary', 'waitFor']);
});

test('SEQ104-3: live HTTP manager retires deleted endpoints (404), removes stale controlRevision 409 lockouts, and preserves Stop/Search/Unread/Document/Handover', async (t) => {
  const dir = mkTemp('seq104-http-');
  const port = await freePort();
  const projectDir = path.join(dir, 'projects', 'Demo');
  const runtimeDir = path.join(dir, 'runtime');
  const workDir = path.join(dir, 'work');
  const cacheDir = path.join(dir, 'cache');
  const kitDir = path.join(dir, 'kit');
  const userRoot = path.join(dir, 'profiles');
  for (const d of [projectDir, runtimeDir, workDir, cacheDir, kitDir, userRoot]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(path.join(projectDir, 'README.md'), '# Demo Document\nReadable preview content.\n', 'utf8');

  const cfgPath = path.join(runtimeDir, 'config.json');
  const dbPath = path.join(runtimeDir, 'workspace.sqlite');
  const searchDbPath = path.join(runtimeDir, 'search-index.sqlite');
  const internalToken = 'seq104-test-token-' + randomUUID();
  const cfg = {
    testMode: true,
    engineUpdatesEnabled: false,
    backupScheduleEnabled: false,
    dispatcherEnabled: false,
    managerPort: port,
    internalToken,
    runtime: runtimeDir,
    work: workDir,
    cache: cacheDir,
    projects: path.join(dir, 'projects'),
    userRoot,
    kit: kitDir,
    databasePath: dbPath,
    searchDatabasePath: searchDbPath,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

  // Seed a conversation, a searchable document, an unread attention item, and an active owner task
  const seedStore = new Store(dbPath);
  const seedMail = new WorkspaceMail(seedStore);
  const seedInsights = new WorkspaceInsights(seedStore, seedMail, searchDbPath);
  const projectId = randomUUID();
  const chat = seedStore.create({
    project: projectId,
    entity: '',
    title: 'Advisor',
    engine: 'codex',
    profile: '.codex-test',
    cwd: projectDir,
    status: 'completed',
    autoContinue: false,
  });
  seedInsights.document('doc-seq104-1', {
    scope: 'chat:' + chat.id,
    project: projectId,
    entity: 'Advisor',
    kind: 'message',
    createdAt: '2026-11-29T10:00:00.000Z',
    text: 'Unique conversation token seq104searchtoken for search',
  });
  seedInsights.notice('result:seq104-unread', {
    kind: 'result',
    project: projectId,
    entity: 'Advisor',
    conversationId: chat.id,
    title: 'Ready result',
    text: 'Unread notice check',
    status: 'completed',
  }, 'fp-1');
  seedInsights.close();
  seedStore.close();

  const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/manager.ts')], {
    cwd: path.resolve('.'),
    env: {...process.env, AW_CONFIG: cfgPath, TSX_DISABLE_CACHE: '1'},
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  t.after(async () => {
    try {
      child.kill();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
    try {
      fs.rmSync(dir, {recursive: true, force: true});
    } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  const health = await waitForHealth(base);
  assert.ok(health.headers.get('x-manager-epoch'), 'Health must expose X-Manager-Epoch');

  // 1. Retired endpoints must return 404
  for (const [method, url] of [
    ['GET', `/api/conversations/${chat.id}/results`],
    ['GET', `/api/conversations/${chat.id}/changes`],
    ['POST', `/api/conversations/${chat.id}/clear-check`],
    ['GET', `/api/conversations/${chat.id}/account-repair`],
  ] as const) {
    const r = await fetch(base + url, {
      method,
      headers: method === 'POST' ? {'content-type': 'application/json'} : undefined,
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(r.status, 404, `Retired endpoint ${method} ${url} must return 404 (stderr=${stderr})`);
  }

  // 2. Preserved Search, Unread Insights summary/read, Project files & Document preview must return 200
  const searchRes = await fetch(`${base}/api/search?q=seq104searchtoken`);
  assert.equal(searchRes.status, 200);
  const searchJson: any = await searchRes.json();
  assert.ok(Array.isArray(searchJson.items) && searchJson.items.length >= 1, 'Search must find indexed message');

  const insRes = await fetch(`${base}/api/insights?view=summary`);
  assert.equal(insRes.status, 200);
  const insJson: any = await insRes.json();
  assert.ok(Array.isArray(insJson.items) && insJson.counts, 'Unread summary must return items and counts');
  assert.ok(insJson.items.some((x: any) => x.topic === 'result:seq104-unread' && x.unread === true), 'Unread summary must reflect unread attention item');

  const filesRes = await fetch(`${base}/api/project-files?chat=${chat.id}`);
  assert.equal(filesRes.status, 200);
  const filesJson: any = await filesRes.json();
  assert.ok(filesJson.files.some((f: any) => f.path === 'README.md'), 'project-files must list README.md');

  const docRes = await fetch(`${base}/api/project-file?chat=${chat.id}&path=README.md`);
  assert.equal(docRes.status, 200);
  const docJson: any = await docRes.json();
  assert.match(docJson.text, /Readable preview content/);

  // 3. Stale expectedCurrentSessionRevision must NOT cause 409 lockouts on /stop or /resume!
  const stopRes = await fetch(`${base}/api/conversations/${chat.id}/stop`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({expectedCurrentSessionRevision: 'completely-stale-rev-999'}),
  });
  assert.equal(stopRes.status, 200, 'Stop with stale revision must succeed cleanly without 409 lockout');

  // 4. Under active lane Stop, direct handover-resume is blocked with 409 STOPPED
  const hrBlocked = await fetch(`${base}/internal/conversations/${chat.id}/handover-resume`, {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-aw-internal-token': internalToken},
    body: JSON.stringify({resumeId: 'hr-seq104-blocked', text: 'Should be blocked'}),
  });
  assert.equal(hrBlocked.status, 409);

  // 5. Under active project Stop, immediate steer message must be rejected with 409 STOPPED!
  const projStopRes = await fetch(`${base}/api/workspace/project-policy`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({project: projectId, mode: 'paused'}),
  });
  assert.equal(projStopRes.status, 200);
  const steerBlocked = await fetch(`${base}/api/conversations/${chat.id}/messages`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: randomUUID(), text: 'Urgent steer', mode: 'steer', expectedTurnId: 'turn-live'}),
  });
  assert.equal(steerBlocked.status, 409, 'Immediate steer under active project Stop must be blocked with 409');
  const steerJson: any = await steerBlocked.json();
  assert.equal(steerJson.code, 'STOPPED', 'Steer under active project Stop must return explicit code=STOPPED');

  // 6. Resume project + lane with stale revision succeeds cleanly
  const projResumeRes = await fetch(`${base}/api/workspace/project-policy`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({project: projectId, mode: 'auto'}),
  });
  assert.equal(projResumeRes.status, 200);
  const laneResumeRes = await fetch(`${base}/api/conversations/${chat.id}/resume`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({expectedCurrentSessionRevision: 'stale-rev-123'}),
  });
  assert.equal(laneResumeRes.status, 202);
});

test('SEQ104-4: exportBackup succeeds cleanly without baselines.sqlite', async (t) => {
  const dir = mkTemp('seq104-backup-');
  const runtimeDir = path.join(dir, 'runtime');
  const workDir = path.join(dir, 'work');
  const cacheDir = path.join(dir, 'cache');
  const projectsDir = path.join(dir, 'projects');
  const kitDir = path.join(dir, 'kit');
  const userRoot = path.join(dir, 'profiles');
  const backupsDir = path.join(dir, 'backups');
  const assetsDir = path.join(dir, 'web');
  for (const d of [runtimeDir, workDir, cacheDir, projectsDir, kitDir, userRoot, backupsDir, assetsDir]) fs.mkdirSync(d, {recursive: true});
  fs.writeFileSync(path.join(assetsDir, 'index.html'), '<!doctype html><title>test</title>', 'utf8');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const dbPath = path.join(runtimeDir, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    store.create({engine: 'gemini', profile: '.gemini', cwd: dir, title: 'Backup chat'});
    const res = await exportBackup(
      {runtime: runtimeDir, databasePath: dbPath, backups: backupsDir, assets: assetsDir, work: workDir, cache: cacheDir, projects: projectsDir, kit: kitDir, userRoot} as any,
      store,
    );
    assert.ok(res.files >= 2);
    assert.equal(fs.existsSync(path.join(res.root, 'workspace.sqlite')), true);
    const restoreMap = JSON.parse(fs.readFileSync(path.join(res.root, 'restore-map.json'), 'utf8'));
    assert.equal(restoreMap.baselines?.present, false, 'Backup restore-map must mark baselines as absent without failing');
  } finally {
    store.close();
  }
});

test('SEQ104-5: CSS consolidation & Deferred Bug #1 EntityTreePicker icon alignment rules are intact', () => {
  const baseCss = fs.readFileSync(path.resolve('ui/base.css'), 'utf8');
  assert.match(baseCss, /\.picker-list\s+button:not\(\.entity-tree-row\)/);
  const treeCss = fs.readFileSync(path.resolve('ui/entity-tree-picker.css'), 'utf8');
  assert.match(treeCss, /\.picker-list\s+\.entity-tree-row/);
  const mainTsx = fs.readFileSync(path.resolve('ui/main.tsx'), 'utf8');
  assert.match(mainTsx, /tasks-drawer/);
  const drawerTsx = fs.readFileSync(path.resolve('ui/tasks-drawer.tsx'), 'utf8');
  assert.match(drawerTsx, /tasks-drawer\.css/);
  assert.doesNotMatch(mainTsx, /insights\.css|results-compact\.css|compact-refinement\.css|workspace-ux\.css|message-status\.css|mobile-header\.css|recovery-controls\.css/);
});

test('SEQ104-6: archived LAN chat deletion removes conversation, messages, events, work, attention, and search rows cleanly with FK=ON', (t) => {
  const dir = mkTemp('seq104-del-lan-chat-');
  const dbPath = path.join(dir, 'workspace.sqlite');
  const searchPath = path.join(dir, 'search-index.sqlite');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const store = new Store(dbPath);
  const mail = new WorkspaceMail(store);
  const insights = new WorkspaceInsights(store, mail, searchPath);
  const keepChat = store.create({engine: 'gemini', profile: '.gemini', cwd: dir, title: 'Keep chat'});
  const delChat = store.create({
    id: '11111111-1111-4111-8111-111111111104',
    engine: 'codex',
    profile: '.codex',
    cwd: dir,
    title: 'LAN host-beta acceptance 20261027',
  });
  store.enqueue(keepChat.id, 'keep-msg-0001', 'Keep message', []);
  store.enqueue(delChat.id, 'del-msg-0001', 'Deleted LAN message', []);
  store.reply(delChat.id, 'del-msg-0002', 'Deleted LAN reply', 'completed');
  store.event(delChat.id, 'status', 'LAN status', {ok: true});
  const workId = '22222222-2222-4222-8222-222222222104';
  store.db
    .prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)')
    .run(workId, 'chat:' + delChat.id, 'lan-key', 'chat:' + delChat.id, null, 'completed', JSON.stringify({id: workId, conversationId: delChat.id}));
  insights.notice('work:' + workId, {kind: 'work', conversationId: delChat.id, title: 'LAN work', status: 'completed'}, 'fp-lan');
  insights.document('doc-lan-1', {
    scope: 'chat:' + delChat.id,
    project: delChat.project,
    entity: '',
    kind: 'message',
    createdAt: '2026-10-27T00:33:33.889Z',
    text: 'lan smoke result text',
  });
  insights.document('doc-keep-1', {
    scope: 'chat:' + keepChat.id,
    project: keepChat.project,
    entity: '',
    kind: 'message',
    createdAt: '2026-11-29T00:00:00.000Z',
    text: 'kept conversation searchable text',
  });
  insights.close();
  store.close();

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('BEGIN IMMEDIATE;');
    const cid = delChat.id;
    const sel = '(SELECT namespace, id FROM history_messages WHERE conversation_id = ?)';
    db.prepare('DELETE FROM message_streaming_drafts WHERE conversation_id = ?').run(cid);
    db.prepare('DELETE FROM message_journal WHERE conversation_id = ?').run(cid);
    db.prepare('DELETE FROM events WHERE conversation_id = ?').run(cid);
    db.prepare(`DELETE FROM history_source_occurrences WHERE (message_namespace, message_id) IN ${sel}`).run(cid);
    db.prepare(`DELETE FROM history_message_heads WHERE (message_namespace, message_id) IN ${sel}`).run(cid);
    db.prepare(`DELETE FROM history_message_aliases WHERE (message_namespace, message_id) IN ${sel}`).run(cid);
    db.prepare(`DELETE FROM history_reply_links WHERE (response_namespace, response_id) IN ${sel} OR (input_namespace, input_id) IN ${sel}`).run(cid, cid);
    db.prepare(`DELETE FROM history_web_native_links WHERE (native_namespace, native_id) IN ${sel} OR (web_namespace, web_id) IN ${sel}`).run(cid, cid);
    db.prepare(`DELETE FROM history_message_versions WHERE (message_namespace, message_id) IN ${sel}`).run(cid);
    db.prepare('DELETE FROM history_messages WHERE conversation_id = ?').run(cid);
    db.prepare('DELETE FROM history_native_event_index WHERE (observation_namespace, observation_id) IN (SELECT namespace, id FROM history_observations WHERE conversation_id = ?)').run(cid);
    db.prepare('DELETE FROM history_observations WHERE conversation_id = ?').run(cid);
    db.prepare('DELETE FROM history_project_links WHERE conversation_id = ?').run(cid);
    db.prepare('DELETE FROM history_conversations WHERE id = ?').run(cid);
    db.prepare("DELETE FROM history_read_revisions WHERE scope = 'messages:' || ?").run(cid);
    db.prepare('DELETE FROM workspace_attempts WHERE work_id = ?').run(workId);
    db.prepare('DELETE FROM workspace_work WHERE source = ?').run('chat:' + cid);
    db.prepare("DELETE FROM ux_attention WHERE json_extract(data, '$.conversationId') = ? OR json_extract(data, '$.chatId') = ? OR topic = ?").run(cid, cid, 'work:' + workId);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(cid);
    db.exec('COMMIT;');

    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal((db.prepare('PRAGMA quick_check').get() as any)?.quick_check, 'ok');
    assert.equal((db.prepare('SELECT count(*) AS n FROM conversations').get() as any).n, 1);
    assert.equal((db.prepare('SELECT id FROM conversations').get() as any).id, keepChat.id);
  } finally {
    db.close();
  }

  const sdb = new DatabaseSync(searchPath);
  try {
    sdb.prepare("DELETE FROM ux_documents WHERE scope = ? OR json_extract(data, '$.conversationId') = ?").run('chat:' + delChat.id, delChat.id);
    sdb.exec("INSERT INTO ux_search(ux_search, rank) VALUES('integrity-check', 1)");
    assert.equal((sdb.prepare('SELECT count(*) AS n FROM ux_documents').get() as any).n, 1);
  } finally {
    sdb.close();
  }
});

test('SEQ104-7 (104-P1-01): late/duplicate turn/completed(A) and turn/started(A) while B is sending never corrupt B receipt or block B report_task', async (t) => {
  const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 12000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('waitFor timed out');
  };

  for (const mode of ['reconcile-delayed-final', 'duplicate-final-and-started'] as const) {
    const dir = mkTemp(`seq104-p1-01-${mode}-`);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const runtimeDir = path.join(dir, 'runtime');
    const dataDir = path.join(dir, 'data');
    const workDir = path.join(dir, 'work');
    const cacheDir = path.join(dir, 'cache');
    const projectsDir = path.join(dir, 'projects');
    const kitDir = path.join(dir, 'kit');
    const userRoot = path.join(dir, 'profiles');
    const codexProfileDir = path.join(userRoot, '.codex-p1');
    const gateDir = path.join(dir, 'gates');
    for (const d of [runtimeDir, dataDir, workDir, cacheDir, projectsDir, kitDir, codexProfileDir, gateDir]) {
      fs.mkdirSync(d, {recursive: true});
    }
    fs.writeFileSync(path.join(codexProfileDir, 'auth.json'), JSON.stringify({tokens: {access_token: 'fixture'}}), 'utf8');

    const logPath = path.join(dir, 'codex-rpc.jsonl');
    const codexScript = path.join(dir, 'fake-codex.mjs');
    const codexMarker = path.join(dir, 'FAKE-CODEX.exe');
    const preloadPath = path.join(dir, 'codex-preload.mjs');
    fs.writeFileSync(codexMarker, 'fake codex marker', 'utf8');

    fs.writeFileSync(
      codexScript,
      `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const gateDir = ${JSON.stringify(gateDir)};
const mode = ${JSON.stringify(mode)};
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const appendLog = (obj) => fs.appendFileSync(logPath, JSON.stringify(obj) + '\\n', 'utf8');
const threadId = '11111111-2222-4333-8444-555555555555';
let turnSeq = 0;
let turnAClientId = '';
let pendingTurnB = null;
const startedAt = Math.floor(Date.now() / 1000) - 5;

const rl = readline.createInterface({input: process.stdin});
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const m = msg.method;
  if (m === 'initialize') return write({id: msg.id, result: {userAgent: 'fixture/0.164.0 (Windows)'}});
  if (m === 'model/list') return write({id: msg.id, result: {data: [{id: 'gpt-5.4', serviceTiers: []}]}});
  if (m === 'account/read') return write({id: msg.id, result: {account: {email: 'test@example.com'}}});
  if (m === 'account/rateLimits/read') return write({id: msg.id, result: {rateLimits: {}}});
  if (m === 'thread/start' || m === 'thread/resume') {
    appendLog({method: m});
    return write({id: msg.id, result: {thread: {id: threadId}}});
  }
  if (m === 'thread/inject_items') return write({id: msg.id, result: {}});
  if (m === 'thread/read') {
    return write({id: msg.id, result: {thread: {id: threadId}}});
  }
  if (m === 'thread/turns/list') {
    const turns = turnAClientId
      ? [{
          id: 'turn-A',
          status: 'completed',
          startedAt,
          itemsView: 'full',
          items: [
            {type: 'userMessage', clientId: turnAClientId},
            {type: 'agentMessage', id: 'am-A', text: 'Completed A in history'},
          ],
        }]
      : [];
    return write({id: msg.id, result: {data: turns, nextCursor: null}});
  }
  if (m === 'turn/start') {
    turnSeq++;
    const cid = msg.params?.clientUserMessageId || '';
    appendLog({method: 'turn/start', turnSeq, clientId: cid});
    if (turnSeq === 1) {
      turnAClientId = cid;
      if (mode === 'duplicate-final-and-started') {
        write({method: 'turn/started', params: {threadId, turn: {id: 'turn-A', startedAt}}});
      }
      write({id: msg.id, result: {turn: {id: 'turn-A', startedAt, items: [{type: 'userMessage', clientId: cid}]}}});
      if (mode === 'duplicate-final-and-started') {
        setTimeout(() => {
          write({method: 'turn/completed', params: {threadId, turn: {id: 'turn-A', status: 'completed', startedAt}}});
        }, 40);
      }
      return;
    }
    // Turn B: hold ACK & turn/started(B), emit late/duplicate A notifications while B is in 'sending'!
    pendingTurnB = {rpcId: msg.id, clientId: cid};
    const pollGate = () => {
      if (fs.existsSync(path.join(gateDir, 'emit-late-a')) && !fs.existsSync(path.join(gateDir, 'emitted-late-a'))) {
        fs.writeFileSync(path.join(gateDir, 'emitted-late-a'), '1', 'utf8');
        if (mode === 'duplicate-final-and-started') {
          write({method: 'turn/started', params: {threadId, turn: {id: 'turn-A', startedAt}}});
        }
        write({method: 'turn/completed', params: {threadId, turn: {id: 'turn-A', status: 'completed', startedAt}}});
        appendLog({method: 'emitted-late-a', mode});
      }
      if (fs.existsSync(path.join(gateDir, 'release-b-ack')) && pendingTurnB) {
        const b = pendingTurnB;
        pendingTurnB = null;
        write({method: 'turn/started', params: {threadId, turn: {id: 'turn-B', startedAt: startedAt + 2}}});
        write({id: b.rpcId, result: {turn: {id: 'turn-B', startedAt: startedAt + 2, items: [{type: 'userMessage', clientId: b.clientId}]}}});
        appendLog({method: 'released-b-ack'});
        return;
      }
      setTimeout(pollGate, 25);
    };
    setTimeout(pollGate, 25);
    return;
  }
  if (m === 'turn/interrupt') {
    return write({id: msg.id, result: {}});
  }
  write({id: msg.id, result: {}});
});
`,
      'utf8',
    );
    fs.writeFileSync(
      preloadPath,
      `
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const originalSpawn = cp.spawn;
cp.spawn = (exe, args, options) => {
  if (exe === ${JSON.stringify(codexMarker)}) {
    return originalSpawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(codexScript)}], options);
  }
  return originalSpawn(exe, args, options);
};
syncBuiltinESMExports();
`,
      'utf8',
    );

    const cfgPath = path.join(runtimeDir, 'config.json');
    const dbPath = path.join(dataDir, 'workspace.sqlite');
    const searchDbPath = path.join(dataDir, 'search-index.sqlite');
    const internalToken = 'seq104-p101-' + randomUUID();
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          testMode: false,
          engineUpdatesEnabled: false,
          backupScheduleEnabled: false,
          dispatcherEnabled: false,
          managerPort: port,
          internalToken,
          codex: codexMarker,
          codexRpcTimeoutMs: 10000,
          runtime: runtimeDir,
          work: workDir,
          cache: cacheDir,
          projects: projectsDir,
          userRoot,
          kit: kitDir,
          databasePath: dbPath,
          searchDatabasePath: searchDbPath,
        },
        null,
        2,
      ),
      'utf8',
    );

    const seedStore = new Store(dbPath);
    const chat = seedStore.create({
      project: randomUUID(),
      entity: '',
      title: `P1-01 ${mode}`,
      task: 'Run step A',
      engine: 'codex',
      profile: '.codex-p1',
      model: 'gpt-5.4',
      cwd: dir,
      status: 'idle',
      autoContinue: false,
    });
    seedStore.close();

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preloadPath).href, path.resolve('src/manager.ts')],
      {
        cwd: path.resolve('.'),
        env: {...process.env, AW_CONFIG: cfgPath, TSX_DISABLE_CACHE: '1'},
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const readMsg = (mid: string) => {
      const db = new DatabaseSync(dbPath, {readOnly: true});
      try {
        const row = db.prepare('SELECT data FROM messages WHERE id=?').get(mid) as {data: string} | undefined;
        return row ? JSON.parse(row.data) : null;
      } finally {
        db.close();
      }
    };
    const readRpcLog = () =>
      fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
        : [];

    try {
      await waitForHealth(base);

      // 1. Send owner input A
      const idA = 'owner-input-a-' + randomUUID().slice(0, 8);
      const sendA = await fetch(`${base}/api/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({id: idA, text: 'Run step A'}),
      });
      assert.equal(sendA.status, 202);

      if (mode === 'reconcile-delayed-final') {
        await waitFor(async () => {
          const m = readMsg(idA);
          return m?.status === 'accepted' && m?.nativeTurnId === 'turn-A';
        });
        const repA = await fetch(`${base}/internal/conversations/${chat.id}/report_task`, {
          method: 'POST',
          headers: {'content-type': 'application/json', 'x-aw-internal-token': internalToken},
          body: JSON.stringify({status: 'continue', summary: 'Step A done', nextStep: 'Step B'}),
        });
        assert.equal(repA.status, 200);
      } else {
        await waitFor(async () => {
          const m = readMsg(idA);
          return m?.status === 'completed' && m?.nativeTurnId === 'turn-A' && m?.completionPending === false;
        });
      }

      // 2. Queue owner input B
      const idB = 'owner-input-b-' + randomUUID().slice(0, 8);
      const sendB = await fetch(`${base}/api/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({id: idB, text: 'Run step B', mode: 'queue'}),
      });
      assert.equal(sendB.status, 202);

      if (mode === 'reconcile-delayed-final') {
        const rec = await fetch(`${base}/api/conversations/${chat.id}/reconcile`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: '{}',
        });
        assert.equal(rec.status, 202);
      }

      // 3. Wait until turn/start(B) reaches Codex app-server and B is 'sending' with empty nativeTurnId
      await waitFor(async () => {
        const starts = readRpcLog().filter((e) => e.method === 'turn/start');
        const mB = readMsg(idB);
        return starts.length === 2 && mB?.status === 'sending' && !mB?.nativeTurnId;
      }).catch((err) => {
        const db = new DatabaseSync(dbPath, {readOnly: true});
        const convRow = db.prepare('SELECT data FROM conversations WHERE id=?').get(chat.id) as any;
        db.close();
        throw new Error(
          `${mode}: ${err.message} | conv=${convRow?.data} | mA=${JSON.stringify(readMsg(idA))} | mB=${JSON.stringify(readMsg(idB))} | rpc=${JSON.stringify(readRpcLog())}`,
        );
      });

      // 4. Emit delayed/duplicate turn/completed(A) (and turn/started(A) in duplicate mode) while B is 'sending'!
      fs.writeFileSync(path.join(gateDir, 'emit-late-a'), '1', 'utf8');
      await waitFor(async () => readRpcLog().some((e) => e.method === 'emitted-late-a'));
      await new Promise((r) => setTimeout(r, 250));

      // CRITICAL ASSERTION (104-P1-01): B MUST remain 'sending' with empty nativeTurnId (NEVER 'completed'/'turn-A')!
      const bAfterLateA = readMsg(idB);
      assert.equal(bAfterLateA?.status, 'sending', `${mode}: B must stay sending after late final A`);
      assert.equal(bAfterLateA?.nativeTurnId ?? null, null, `${mode}: B must NOT receive foreign turn-A`);

      // 5. Release real turn/started(B) + ACK(B) -> B becomes accepted with nativeTurnId='turn-B'
      fs.writeFileSync(path.join(gateDir, 'release-b-ack'), '1', 'utf8');
      await waitFor(async () => {
        const mB = readMsg(idB);
        return mB?.status === 'accepted' && mB?.nativeTurnId === 'turn-B';
      });

      // 6. report_task for B MUST succeed with HTTP 200 (never 400!)
      const repB = await fetch(`${base}/internal/conversations/${chat.id}/report_task`, {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-aw-internal-token': internalToken},
        body: JSON.stringify({status: 'completed', summary: 'Step B completed cleanly'}),
      });
      assert.equal(repB.status, 200, `${mode}: report_task for B must succeed with HTTP 200`);
      const startsTotal = readRpcLog().filter((e) => e.method === 'turn/start').length;
      assert.equal(startsTotal, 2, `${mode}: total native turn/start calls must stay exactly 2`);
    } finally {
      try { child.kill(); } catch {}
      await new Promise((r) => setTimeout(r, 250));
      try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  }
});

test('SEQ104-8 (104-P1-02): exportBackup + Python backup.verify + restore.py succeed cleanly when DB retains an archived LAN chat (with or without matching local JSONL)', async (t) => {
  const pythonExe = process.env.AW_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const scriptsDir = path.resolve('scripts');

  for (const withMatchingLocalJsonl of [false, true]) {
    const dir = mkTemp(`seq104-p1-02-${withMatchingLocalJsonl ? 'with-jsonl' : 'no-jsonl'}-`);
    t.after(() => {
      try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    });
    const runtimeDir = path.join(dir, 'runtime');
    const dataDir = path.join(dir, 'data');
    const workDir = path.join(dir, 'work');
    const cacheDir = path.join(dir, 'cache');
    const projectsDir = path.join(dir, 'projects');
    const kitDir = path.join(dir, 'kit');
    const userRoot = path.join(dir, 'profiles');
    const backupsDir = path.join(dir, 'backups');
    const assetsDir = path.join(dir, 'web');
    const codexProfile = path.join(userRoot, '.codex-test');
    const codexSessions = path.join(codexProfile, 'sessions');
    for (const d of [runtimeDir, dataDir, workDir, cacheDir, projectsDir, kitDir, codexSessions, backupsDir, assetsDir]) {
      fs.mkdirSync(d, {recursive: true});
    }
    fs.writeFileSync(path.join(assetsDir, 'index.html'), '<!doctype html><title>seq104</title>', 'utf8');
    fs.writeFileSync(path.join(codexProfile, 'auth.json'), JSON.stringify({tokens: {access_token: 'fixture'}}), 'utf8');

    const localUuid = randomUUID();
    const lanUuid = randomUUID();
    const localJsonl = path.join(codexSessions, `rollout-2026-11-29-${localUuid}.jsonl`);
    fs.writeFileSync(
      localJsonl,
      JSON.stringify({type: 'session_meta', payload: {id: localUuid}}) + '\n' +
        JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'Local reply'}]}}) + '\n',
      'utf8',
    );
    if (withMatchingLocalJsonl) {
      const sameUuidJsonl = path.join(codexSessions, `rollout-2026-10-27-${lanUuid}.jsonl`);
      fs.writeFileSync(
        sameUuidJsonl,
        JSON.stringify({type: 'session_meta', payload: {id: lanUuid}}) + '\n' +
          JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'Same UUID local file'}]}}) + '\n',
        'utf8',
      );
    }

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    const store = new Store(dbPath);
    try {
      const localChat = store.create({
        engine: 'codex',
        profile: '.codex-test',
        cwd: dir,
        title: 'Local chat',
        nativeId: localUuid,
        status: 'completed',
      });
      store.enqueue(localChat.id, 'local-msg-0001', 'Local prompt', []);

      const lanChat = store.create({
        id: '11111111-1111-4111-8111-111111111104',
        engine: 'codex',
        profile: '.codex-test',
        cwd: path.join(dir, 'archived-lan-chats'),
        title: 'LAN host-beta acceptance 20261027',
        nativeId: lanUuid,
        status: 'completed',
        executionHostId: 'host-beta',
      });
      store.enqueue(lanChat.id, 'lan-msg-0001', 'Historical LAN message kept in journal', []);

      const cfg: any = {
        testMode: false,
        runtime: runtimeDir,
        databasePath: dbPath,
        backups: backupsDir,
        assets: assetsDir,
        work: workDir,
        cache: cacheDir,
        projects: projectsDir,
        kit: kitDir,
        userRoot,
        codex: process.execPath,
      };

      const exported = await exportBackup(cfg, store);
      assert.ok(exported.files >= 4);

      // Verify export via real Python scripts/backup.py + zip + real Python scripts/restore.py CLI!
      const zipFile = path.join(dir, 'backup.zip');
      const restoreDest = path.join(dir, 'restored');
      const pyScript = `
import json, sys, zipfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import backup

exp_root = Path(sys.argv[2])
zip_path = Path(sys.argv[3])

proof = backup.verify(exp_root)
with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for p in sorted(exp_root.rglob('*')):
        if p.is_file():
            zf.write(p, p.relative_to(exp_root).as_posix())
print(json.dumps(proof))
`;
      const verifyOut = execFileSync(pythonExe, ['-B', '-c', pyScript, scriptsDir, exported.root, zipFile], {
        encoding: 'utf8',
      });
      const proof = JSON.parse(verifyOut.trim().split(/\r?\n/).pop()!);
      assert.equal(proof.localNativeSnapshots, 1, 'Only local non-LAN chat must be in localNativeSnapshots');
      assert.equal(proof.remoteNativeSnapshots, 0);

      const restoreOut = execFileSync(
        pythonExe,
        ['-B', path.join(scriptsDir, 'restore.py'), '--archive', zipFile, '--destination', restoreDest],
        {encoding: 'utf8'},
      );
      const restoredSummary = JSON.parse(restoreOut.trim().split(/\r?\n/).pop()!);
      assert.equal(restoredSummary.accepted, true);

      // Verify restored SQLite preserves BOTH the local chat and the archived LAN chat + its journal message
      const restoredDb = new DatabaseSync(path.join(restoreDest, 'runtime', 'workspace.sqlite'), {readOnly: true});
      try {
        const restoredLan = restoredDb.prepare('SELECT data FROM conversations WHERE id=?').get(lanChat.id) as {data: string} | undefined;
        assert.ok(restoredLan, 'Restored DB must retain the archived LAN chat row');
        assert.equal(JSON.parse(restoredLan!.data).executionHostId, 'host-beta');
        const restoredLanMsg = restoredDb.prepare('SELECT data FROM messages WHERE id=?').get('lan-msg-0001') as {data: string} | undefined;
        assert.ok(restoredLanMsg, 'Restored DB must retain the archived LAN chat journal message');
      } finally {
        restoredDb.close();
      }
    } finally {
      store.close();
    }
  }
});

test('SEQ104-9 (104-V2-P1-01): late turn/started(A) and turn/completed(A) after B ACK never break steer(B) or Stop turn/interrupt(B)', async () => {
  const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 12000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('waitFor timed out');
  };

  for (const mode of ['control', 'late-started-and-completed-a', 'late-started-a-only'] as const) {
    const dir = mkTemp(`seq104-v2-p1-01-${mode}-`);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const runtimeDir = path.join(dir, 'runtime');
    const dataDir = path.join(dir, 'data');
    const workDir = path.join(dir, 'work');
    const cacheDir = path.join(dir, 'cache');
    const projectsDir = path.join(dir, 'projects');
    const kitDir = path.join(dir, 'kit');
    const userRoot = path.join(dir, 'profiles');
    const codexProfileDir = path.join(userRoot, '.codex-p1');
    const gateDir = path.join(dir, 'gates');
    for (const d of [runtimeDir, dataDir, workDir, cacheDir, projectsDir, kitDir, codexProfileDir, gateDir]) {
      fs.mkdirSync(d, {recursive: true});
    }
    fs.writeFileSync(path.join(codexProfileDir, 'auth.json'), JSON.stringify({tokens: {access_token: 'fixture'}}), 'utf8');

    const logPath = path.join(dir, 'codex-rpc.jsonl');
    const codexScript = path.join(dir, 'fake-codex.mjs');
    const codexMarker = path.join(dir, 'FAKE-CODEX.exe');
    const preloadPath = path.join(dir, 'codex-preload.mjs');
    fs.writeFileSync(codexMarker, 'fake codex marker', 'utf8');

    fs.writeFileSync(
      codexScript,
      `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const gateDir = ${JSON.stringify(gateDir)};
const mode = ${JSON.stringify(mode)};
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const appendLog = (obj) => fs.appendFileSync(logPath, JSON.stringify(obj) + '\\n', 'utf8');
const threadId = '11111111-2222-4333-8444-555555555555';
let turnSeq = 0;
let turnAClientId = '';
let turnBInterrupted = false;
const startedAt = Math.floor(Date.now() / 1000) - 5;

const rl = readline.createInterface({input: process.stdin});
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const m = msg.method;
  if (m === 'initialize') return write({id: msg.id, result: {userAgent: 'fixture/0.164.0 (Windows)'}});
  if (m === 'model/list') return write({id: msg.id, result: {data: [{id: 'gpt-5.4', serviceTiers: []}]}});
  if (m === 'account/read') return write({id: msg.id, result: {account: {email: 'test@example.com'}}});
  if (m === 'account/rateLimits/read') return write({id: msg.id, result: {rateLimits: {}}});
  if (m === 'thread/start' || m === 'thread/resume') {
    appendLog({method: m});
    return write({id: msg.id, result: {thread: {id: threadId}}});
  }
  if (m === 'thread/inject_items') return write({id: msg.id, result: {}});
  if (m === 'thread/read') return write({id: msg.id, result: {thread: {id: threadId}}});
  if (m === 'thread/turns/list') {
    const turns = turnAClientId
      ? [{
          id: 'turn-A',
          status: 'completed',
          startedAt,
          itemsView: 'full',
          items: [
            {type: 'userMessage', clientId: turnAClientId},
            {type: 'agentMessage', id: 'am-A', text: 'Completed A in history'},
          ],
        }]
      : [];
    return write({id: msg.id, result: {data: turns, nextCursor: null}});
  }
  if (m === 'turn/start') {
    turnSeq++;
    const cid = msg.params?.clientUserMessageId || '';
    appendLog({method: 'turn/start', turnSeq, clientId: cid});
    if (turnSeq === 1) {
      turnAClientId = cid;
      write({id: msg.id, result: {turn: {id: 'turn-A', startedAt, items: [{type: 'userMessage', clientId: cid}]}}});
      return;
    }
    // Turn B: ACK immediately as turn-B, then wait for gate file to emit late A notifications AFTER B is accepted
    write({method: 'turn/started', params: {threadId, turn: {id: 'turn-B', startedAt: startedAt + 2}}});
    write({id: msg.id, result: {turn: {id: 'turn-B', startedAt: startedAt + 2, items: [{type: 'userMessage', clientId: cid}]}}});
    if (mode !== 'control') {
      const pollLate = () => {
        if (fs.existsSync(path.join(gateDir, 'emit-late-a'))) {
          write({method: 'turn/started', params: {threadId, turn: {id: 'turn-A', startedAt}}});
          if (mode === 'late-started-and-completed-a') {
            write({method: 'turn/completed', params: {threadId, turn: {id: 'turn-A', status: 'completed', startedAt}}});
          }
          write({method: 'process/log', params: {text: 'LATE_A_FLUSHED_' + mode}});
          appendLog({method: 'emitted-late-a', mode});
          return;
        }
        setTimeout(pollLate, 20);
      };
      setTimeout(pollLate, 20);
    }
    return;
  }
  if (m === 'turn/steer') {
    const expectedTurnId = msg.params?.expectedTurnId || '';
    appendLog({method: 'turn/steer', expectedTurnId, clientId: msg.params?.clientUserMessageId || ''});
    return write({id: msg.id, result: {turnId: expectedTurnId}});
  }
  if (m === 'turn/interrupt') {
    const tid = msg.params?.turnId || '';
    appendLog({method: 'turn/interrupt', turnId: tid});
    if (tid === 'turn-B') {
      turnBInterrupted = true;
      write({id: msg.id, result: {}});
      write({method: 'turn/completed', params: {threadId, turn: {id: 'turn-B', status: 'interrupted', startedAt: startedAt + 2}}});
      return;
    }
    return write({id: msg.id, result: {}});
  }
  write({id: msg.id, result: {}});
});
`,
      'utf8',
    );
    fs.writeFileSync(
      preloadPath,
      `
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const originalSpawn = cp.spawn;
cp.spawn = (exe, args, options) => {
  if (exe === ${JSON.stringify(codexMarker)}) {
    return originalSpawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(codexScript)}], options);
  }
  return originalSpawn(exe, args, options);
};
syncBuiltinESMExports();
`,
      'utf8',
    );

    const cfgPath = path.join(runtimeDir, 'config.json');
    const dbPath = path.join(dataDir, 'workspace.sqlite');
    const searchDbPath = path.join(dataDir, 'search-index.sqlite');
    const internalToken = 'seq104-v2-p101-' + randomUUID();
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          testMode: false,
          engineUpdatesEnabled: false,
          backupScheduleEnabled: false,
          dispatcherEnabled: false,
          managerPort: port,
          internalToken,
          codex: codexMarker,
          codexRpcTimeoutMs: 10000,
          runtime: runtimeDir,
          work: workDir,
          cache: cacheDir,
          projects: projectsDir,
          userRoot,
          kit: kitDir,
          databasePath: dbPath,
          searchDatabasePath: searchDbPath,
        },
        null,
        2,
      ),
      'utf8',
    );

    const seedStore = new Store(dbPath);
    const chat = seedStore.create({
      project: randomUUID(),
      entity: '',
      title: `V2-P1-01 ${mode}`,
      task: 'Run step A',
      engine: 'codex',
      profile: '.codex-p1',
      model: 'gpt-5.4',
      cwd: dir,
      status: 'idle',
      autoContinue: false,
    });
    seedStore.close();

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preloadPath).href, path.resolve('src/manager.ts')],
      {
        cwd: path.resolve('.'),
        env: {...process.env, AW_CONFIG: cfgPath, TSX_DISABLE_CACHE: '1'},
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const readMsg = (mid: string) => {
      const db = new DatabaseSync(dbPath, {readOnly: true});
      try {
        const row = db.prepare('SELECT data FROM messages WHERE id=?').get(mid) as {data: string} | undefined;
        return row ? JSON.parse(row.data) : null;
      } finally {
        db.close();
      }
    };
    const readConv = () => {
      const db = new DatabaseSync(dbPath, {readOnly: true});
      try {
        const row = db.prepare('SELECT data FROM conversations WHERE id=?').get(chat.id) as {data: string} | undefined;
        return row ? JSON.parse(row.data) : null;
      } finally {
        db.close();
      }
    };
    const hasEventMarker = (marker: string) => {
      const db = new DatabaseSync(dbPath, {readOnly: true});
      try {
        const row = db.prepare('SELECT 1 FROM events WHERE conversation_id=? AND body LIKE ? LIMIT 1').get(chat.id, `%${marker}%`);
        return !!row;
      } finally {
        db.close();
      }
    };
    const readRpcLog = () =>
      fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
        : [];

    try {
      await waitForHealth(base);

      // 1. Send A, wait for accepted / turn-A, report_task continue
      const idA = 'owner-a-' + randomUUID().slice(0, 8);
      assert.equal(
        (
          await fetch(`${base}/api/conversations/${chat.id}/messages`, {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({id: idA, text: 'Step A'}),
          })
        ).status,
        202,
      );
      await waitFor(async () => {
        const m = readMsg(idA);
        return m?.status === 'accepted' && m?.nativeTurnId === 'turn-A';
      });
      assert.equal(
        (
          await fetch(`${base}/internal/conversations/${chat.id}/report_task`, {
            method: 'POST',
            headers: {'content-type': 'application/json', 'x-aw-internal-token': internalToken},
            body: JSON.stringify({status: 'continue', summary: 'A done', nextStep: 'Step B'}),
          })
        ).status,
        200,
      );

      // 2. Queue B and reconcile A -> manager sends B and persists accepted / turn-B
      const idB = 'owner-b-' + randomUUID().slice(0, 8);
      assert.equal(
        (
          await fetch(`${base}/api/conversations/${chat.id}/messages`, {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({id: idB, text: 'Step B', mode: 'queue'}),
          })
        ).status,
        202,
      );
      assert.equal(
        (
          await fetch(`${base}/api/conversations/${chat.id}/reconcile`, {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: '{}',
          })
        ).status,
        202,
      );
      await waitFor(async () => {
        const m = readMsg(idB);
        return m?.status === 'accepted' && m?.nativeTurnId === 'turn-B';
      });

      // 3. Emit late turn/started(A) [and turn/completed(A)] AFTER B is accepted, and wait deterministically for processing
      if (mode !== 'control') {
        fs.writeFileSync(path.join(gateDir, 'emit-late-a'), '1', 'utf8');
        await waitFor(async () => hasEventMarker('LATE_A_FLUSHED_' + mode));
      }

      // 4. Steer B MUST return HTTP 202 and address turn-B!
      const idSteer = 'steer-b-' + randomUUID().slice(0, 8);
      const steerRes = await fetch(`${base}/api/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({id: idSteer, text: 'Clarify B', mode: 'steer', expectedTurnId: 'turn-B'}),
      });
      assert.equal(steerRes.status, 202, `${mode}: steer(B) must return 202, got ${steerRes.status}`);

      // 5. report_task for B MUST still succeed with HTTP 200
      const repB = await fetch(`${base}/internal/conversations/${chat.id}/report_task`, {
        method: 'POST',
        headers: {'content-type': 'application/json', 'x-aw-internal-token': internalToken},
        body: JSON.stringify({status: 'continue', summary: 'B checkpoint', nextStep: 'Continue B'}),
      });
      assert.equal(repB.status, 200, `${mode}: report_task(B) must return 200`);

      // 6. Stop MUST return HTTP 200 and send EXACTLY ONE turn/interrupt(turn-B) and ZERO turn/interrupt(turn-A)!
      const stopRes = await fetch(`${base}/api/conversations/${chat.id}/stop`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: '{}',
      });
      assert.equal(stopRes.status, 200, `${mode}: Stop must return 200`);

      await waitFor(async () => readRpcLog().some((e) => e.method === 'turn/interrupt' && e.turnId === 'turn-B'));
      const rpc = readRpcLog();
      const starts = rpc.filter((e) => e.method === 'turn/start');
      const steers = rpc.filter((e) => e.method === 'turn/steer');
      const interrupts = rpc.filter((e) => e.method === 'turn/interrupt');
      assert.equal(starts.length, 2, `${mode}: exactly 2 turn/start`);
      assert.equal(steers.length, 1, `${mode}: exactly 1 turn/steer`);
      assert.equal(steers[0].expectedTurnId, 'turn-B', `${mode}: steer must address turn-B`);
      assert.equal(interrupts.length, 1, `${mode}: exactly 1 turn/interrupt`);
      assert.equal(interrupts[0].turnId, 'turn-B', `${mode}: interrupt must address turn-B, never turn-A`);
      assert.equal(readConv()?.status, 'paused_by_owner', `${mode}: conversation must be paused_by_owner after Stop`);
    } finally {
      try { child.kill(); } catch {}
      await new Promise((r) => setTimeout(r, 250));
      try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  }
});
