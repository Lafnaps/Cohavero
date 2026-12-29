import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {spawn, execFileSync} from 'node:child_process';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {SearchIndex} from '../src/search-index.ts';
import {UnreadTracker} from '../src/unread-tracker.ts';
import {projectLaneView} from '../src/lane-view.ts';
import {exportBackup} from '../src/backup.ts';
import {projectLaneStatusView, conversationControlState} from '../ui/lane-status-view.ts';
import {
  createDraftStore,
  syncDraftStores,
  subscribeComposerIntentSync,
  syncComposerIntent,
} from '../ui/draft-storage.ts';

function mkTemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

test('SEQ105-1: Part 1 dead modules/scripts removed while Part 2 modules and config compatibility remain intact', () => {
  const removedFiles = [
    'src/entity-history.ts',
    'src/history-archives.ts',
    'src/history-catalog.ts',
    'src/history-catalog-backup.ts',
    'src/harness-history/importer.ts',
    'ui/file-lines.ts',
    'scripts/history-catalog.ts',
    'scripts/check-backup-scope.mjs',
    'scripts/check-read-perf.mjs',
    'scripts/migrate-shared-storage.ts',
  ];
  for (const rel of removedFiles) {
    assert.equal(fs.existsSync(path.resolve(rel)), false, `${rel} must be removed in SEQ 105 Part 1`);
  }

  // Part 2.1 (harness-runtime / harness-project) preserved pending owner decision;
  // Part 2.2 (storage-catalog) and Part 2.3 (shared-storage v2/v3) removed cleanly.
  const removedPart2 = [
    'ui/storage-catalog.tsx',
    'ui/storage-catalog-data.ts',
    'ui/storage-catalog.css',
    'src/storage-catalog.ts',
    'src/storage-object-index.ts',
    'src/native-media-storage.ts',
  ];
  for (const rel of removedPart2) {
    assert.equal(fs.existsSync(path.resolve(rel)), false, `${rel} must be removed in Part 2.2/2.3`);
  }

  const storageCodecs = ['src/storage-codec.ts', 'src/storage-block-codec.ts'];
  const preservedPart2 = [
    'src/harness-runtime/project-manifest.ts',
    'src/harness-v2/resolver.ts',
    'ui/harness-project.tsx',
    ...storageCodecs,
    'src/harness-history/schema.sql',
    'src/chat-history.ts',
    'ui/assets/running-static.png',
  ];
  for (const rel of preservedPart2) {
    assert.equal(fs.existsSync(path.resolve(rel)), true, `${rel} must be preserved`);
  }

  for (const rel of storageCodecs) {
    const storageCodecTs = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.doesNotMatch(storageCodecTs, /cohavero-shared/, rel);
    assert.doesNotMatch(storageCodecTs, /publishShared/, rel);
    assert.doesNotMatch(storageCodecTs, /CVPK0001/, rel);
  }

  const configTs = fs.readFileSync(path.resolve('src/config.ts'), 'utf8');
  assert.match(configTs, /historyCatalog\?:/);
  assert.match(configTs, /backupNativeSources\?:/);
  assert.match(configTs, /legacyApplicationReceipts\?:/);
  assert.match(configTs, /sharedStorageWrites\?:/);
});

test('SEQ105-2: Part 3A unified LaneView status projection removes duplicate client/policy layers', () => {
  assert.equal(fs.existsSync(path.resolve('ui/conversation-control-state.ts')), false);
  assert.equal(fs.existsSync(path.resolve('src/current-session-policy.ts')), false);

  const mkObs = (executionState: 'running' | 'idle', controlState: 'open' | 'held', blockers: any[] = [], chatPatch: any = {}) => {
    const caps = Object.fromEntries(
      ['history', 'send', 'steer', 'interrupt', 'pauseQueue', 'resume', 'transfer'].map((k) => [
        k,
        {status: 'supported', allowed: true, reason: ''},
      ]),
    );
    const obs: any = {
      schemaVersion: 1,
      revision: 'rev-1',
      controlRevision: 'crev-1',
      observedAt: new Date().toISOString(),
      identity: {
        scope: 'entity_lane',
        projectId: 'p1',
        entityId: 'e1',
        entityName: 'Lead',
        conversationId: 'c1',
        runId: null,
        engine: 'codex',
        profile: '.codex',
        hostId: 'h1',
        nativeSessionId: null,
      },
      execution: {kind: 'managed', state: executionState, reason: ''},
      ownership: {mode: 'managed'},
      policy: {
        control: {
          code: blockers[0]?.code || 'OPEN',
          state: controlState,
          title: controlState === 'held' ? 'Stopped' : 'Ready',
          reason: blockers[0]?.reason || '',
          autoContinue: false,
        },
        blockers,
        task: {activeTaskId: null, items: []},
      },
      attention: {ownerAction: 'none'},
      capabilities: caps,
    };
    const chat = {id: 'c1', project: 'p1', entity: 'Lead', entityId: 'e1', status: executionState, ...chatPatch};
    const laneView = projectLaneView(obs, chat);
    obs.laneView = laneView;
    return {obs, chat: {...chat, currentSession: obs}, laneView};
  };

  const running = mkObs('running', 'open');
  assert.equal(running.laneView.runState, 'running');
  const clientRunning = projectLaneStatusView(running.obs, running.chat);
  assert.equal(clientRunning.kind, 'running');
  assert.equal(clientRunning.treeKind, 'running');

  const paused = mkObs(
    'idle',
    'held',
    [{code: 'OWNER_LANE_STOP', title: 'Stopped', reason: 'Stopped by owner', targetId: 'c1'}],
    {status: 'paused_by_owner', ownerStop: {stopped: true, at: new Date().toISOString()}},
  );
  assert.equal(paused.laneView.paused, true);
  const control = conversationControlState(paused.chat);
  assert.equal(control.kind, 'stopped');
  assert.equal(projectLaneStatusView(paused.obs, paused.chat).treeKind, 'paused');
});

test('SEQ105-3: Part 3B Primary and SplitPane share unified composer, message item, pending inputs, and instanceId sync', () => {
  const splitSrc = fs.readFileSync(path.resolve('ui/split-pane.tsx'), 'utf8');
  const splitLines = splitSrc.split('\n').length;
  assert.ok(splitLines < 450, `ui/split-pane.tsx should stay compact (<450 lines), got ${splitLines}`);
  assert.match(splitSrc, /useChatComposer/);
  assert.match(splitSrc, /ChatComposer/);
  assert.match(splitSrc, /ChatMessageItem/);
  assert.match(splitSrc, /PendingInputsSection/);
  assert.match(splitSrc, /useBoundConversationSession/);
  const boundSessionSrc = fs.readFileSync(path.resolve('ui/use-bound-conversation-session.ts'), 'utf8');
  assert.match(boundSessionSrc, /scopedChatCapability/);

  // Cross-remount sync with instanceId distinguishes same-source remount vs peer pane
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); return true; },
    removeItem: (k: string) => { mem.delete(k); return true; },
  };
  const storeA = createDraftStore(storage, randomUUID, 'chat-1');
  const storeB = createDraftStore(storage, randomUUID, 'chat-1');
  const detachA = storeA.attachLifecycleFlush();
  const detachB = storeB.attachLifecycleFlush();
  storeA.edit('chat-1', 'Primary Draft');
  storeA.flush('chat-1');
  syncDraftStores(storage, 'chat-1', 'Primary Draft', storeA);
  assert.equal(storeB.readLatest('chat-1'), 'Primary Draft');
  detachA();
  detachB();
  storeA.dispose();
  storeB.dispose();

  const received: Array<{source: string; instanceId?: string; phase: string}> = [];
  const unsub = subscribeComposerIntentSync(storage, (ev) => {
    received.push({source: ev.source, instanceId: ev.instanceId, phase: ev.phase});
  });
  syncComposerIntent(storage, {
    chatId: 'chat-1',
    id: 'msg-1',
    source: 'split',
    instanceId: 'inst-split-1',
    phase: 'accepted',
  });
  unsub();
  assert.deepEqual(received, [{source: 'split', instanceId: 'inst-split-1', phase: 'accepted'}]);
});

test('SEQ105-4: Part 3C decomposed manager.ts + SearchIndex/UnreadTracker split + live HTTP smoke', async (t) => {
  const managerLines = fs.readFileSync(path.resolve('src/manager.ts'), 'utf8').split('\n').length;
  assert.ok(managerLines < 1200, `src/manager.ts must remain a slim composition root (<1200 lines, down from 3,786), got ${managerLines}`);
  for (const mod of [
    'src/manager-types.ts',
    'src/manager-dispatch-loop.ts',
    'src/manager-agent-pool.ts',
    'src/manager-turn-engine.ts',
    'src/manager-read-routes.ts',
    'src/manager-workspace-routes.ts',
    'src/manager-chat-routes.ts',
    'src/search-index.ts',
    'src/unread-tracker.ts',
  ]) {
    assert.equal(fs.existsSync(path.resolve(mod)), true, `${mod} must exist`);
  }

  // Unit check of split SearchIndex + UnreadTracker + WorkspaceInsights facade
  const dir = mkTemp('seq105-part3c-');
  const runtimeDir = path.join(dir, 'runtime');
  const projectsDir = path.join(dir, 'projects');
  fs.mkdirSync(runtimeDir, {recursive: true});
  fs.mkdirSync(projectsDir, {recursive: true});
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 150}); } catch {}
  });

  const dbPath = path.join(runtimeDir, 'workspace.sqlite');
  const searchPath = path.join(runtimeDir, 'search-index.sqlite');
  const store = new Store(dbPath);
  const mail = new WorkspaceMail(store);
  const insights = new WorkspaceInsights(store, mail, searchPath);
  try {
    const chat = store.create({engine: 'codex', profile: '.codex', cwd: dir, title: 'Search & Unread Test'});
    const u1 = randomUUID();
    const a1 = randomUUID();
    store.enqueue(chat.id, u1, 'Verifying split FTS5 indexing', []);
    store.patchMessage(u1, {status: 'completed'});
    const replyMsg = store.reply(chat.id, a1, 'Unique marker seq105_fts_token confirmed', 'completed');

    // Sync via WorkspaceInsights facade (populates SearchIndex + UnreadTracker)
    insights.sync(new Map());
    assert.ok(replyMsg.id);

    const directSearch = new SearchIndex(store, searchPath);
    const hits = directSearch.search('seq105_fts_token', {limit: '10'});
    assert.equal(hits.length, 1);
    assert.equal(hits[0].conversationId, chat.id);
    directSearch.close();

    const tracker = new UnreadTracker(store, mail);
    tracker.notice(`chat:${chat.id}`, {chat: chat.id, kind: 'result', title: 'Test'}, {rev: 1});
    const beforeAck = tracker.attentionSummary(chat.id);
    assert.ok(beforeAck.items.length >= 1);
    const topicItem = beforeAck.items.find((i: any) => i.topic === `chat:${chat.id}`);
    assert.ok(topicItem);
    tracker.acknowledge([{topic: topicItem.topic, seq: topicItem.seq}]);
    const afterAck = tracker.attentionSummary(chat.id);
    assert.equal(afterAck.items.some((i: any) => i.topic === `chat:${chat.id}`), false);

    // Facade parity
    const facadeHits = insights.search('seq105_fts_token', {limit: '10'});
    assert.equal(facadeHits.length, 1);
  } finally {
    insights.close();
    store.close();
  }

  // Live spawned manager HTTP smoke
  const port = await freePort();
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    managerPort: port,
    port: await freePort(),
    host: '127.0.0.1',
    runtime: runtimeDir,
    searchDatabasePath: searchPath,
    projects: projectsDir,
    work: path.join(dir, 'work'),
    cache: path.join(dir, 'cache'),
    kit: path.join(dir, 'kit'),
    userRoot: dir,
    assets: path.join(dir, 'assets'),
    testMode: true,
  }));
  const proc = spawn(process.execPath, ['--import', 'tsx', 'scripts/bootstrap.mjs', 'manager'], {
    cwd: process.cwd(),
    env: {...process.env, AW_CONFIG: cfgPath, AW_OWNED_STDIN: '1'},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stdin.write('OWNED\n');
  t.after(async () => {
    try {
      await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({reason: 'seq105-test-done'}),
      });
    } catch {}
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
      proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  });

  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  let epoch = '';
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        healthy = true;
        epoch = r.headers.get('x-manager-epoch') || '';
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(healthy, true, 'Decomposed manager must become healthy');
  assert.ok(epoch.length > 0, 'Manager must return X-Manager-Epoch header');

  const convsRes = await fetch(`${base}/api/conversations?view=summary`);
  assert.equal(convsRes.status, 200);
  const insightsRes = await fetch(`${base}/api/insights?view=summary`);
  assert.equal(insightsRes.status, 200);
  const searchRes = await fetch(`${base}/api/search?q=seq105_fts_token`);
  assert.equal(searchRes.status, 200);
  const searchJson: any = await searchRes.json();
  assert.equal(Array.isArray(searchJson.items) ? searchJson.items.length >= 1 : Array.isArray(searchJson.hits) && searchJson.hits.length >= 1, true);
  const retiredRes = await fetch(`${base}/api/results`);
  assert.equal(retiredRes.status, 404);
  const retiredCatalogRes = await fetch(`${base}/api/storage/objects`);
  assert.equal(retiredCatalogRes.status, 404);
  const healthJson: any = await (await fetch(`${base}/api/health`)).json();
  assert.deepEqual(healthJson.storage.readableFormats, [
    'raw',
    'cohavero-blocks-v1',
    'cohavero-sqlite-v4',
    'cohavero-native-archive-v5',
  ]);
  assert.equal('sharedWritesEnabled' in healthJson.storage, false);
});

test('SEQ105-5: Part 3D consolidates 10 overlapping base CSS layers into base.css + theme.css with EntityTreePicker intact', () => {
  const retiredCss = [
    'ui/tokens.css',
    'ui/style.css',
    'ui/workbench.css',
    'ui/usability.css',
    'ui/composer-delivery.css',
    'ui/compact-layout.css',
    'ui/task-workspace.css',
    'ui/archive-mobile.css',
    'ui/interface-shell.css',
    'ui/visual-redesign.css',
  ];
  for (const rel of retiredCss) {
    assert.equal(fs.existsSync(path.resolve(rel)), false, `${rel} must be replaced by base.css/theme.css`);
  }

  const baseCss = fs.readFileSync(path.resolve('ui/base.css'), 'utf8');
  const themeCss = fs.readFileSync(path.resolve('ui/theme.css'), 'utf8');
  const mainTsx = fs.readFileSync(path.resolve('ui/main.tsx'), 'utf8');

  assert.match(mainTsx, /import\s+["']\.\/base\.css["']/);
  assert.match(mainTsx, /import\s+['"]\.\/theme\.css['"]/);
  assert.match(baseCss, /\.picker-list\s+button:not\(\.entity-tree-row\)/);
  assert.doesNotMatch(baseCss, /\.picker-list\s+button\s*\{[^}]*display:\s*block/);

  // Single canonical :root block in theme.css with key dark-glass tokens
  const rootMatches = themeCss.match(/^:root\s*\{/gm) || [];
  assert.equal(rootMatches.length, 1, 'theme.css must contain exactly one canonical :root block');
  assert.match(themeCss, /--border:\s*#8ab6e024/);
  assert.match(themeCss, /--green:\s*#a1d5bf/);
  assert.match(themeCss, /--selected:\s*#253b57/);
  assert.match(themeCss, /--panel-paint:/);
  assert.match(themeCss, /--cohavero-text-placeholder:/);
});

test('SEQ105-6: exportBackup writes historyCatalog present=false for absent catalog and enforces fail-closed check for active/retired catalogs (105-P1-02)', async (t) => {
  const dir = mkTemp('seq105-backup-');
  const runtimeDir = path.join(dir, 'runtime');
  const workDir = path.join(dir, 'work');
  const cacheDir = path.join(dir, 'cache');
  const projectsDir = path.join(dir, 'projects');
  const kitDir = path.join(dir, 'kit');
  const userRoot = path.join(dir, 'profiles');
  const backupsDir = path.join(dir, 'backups');
  const assetsDir = path.join(dir, 'web');
  for (const d of [runtimeDir, workDir, cacheDir, projectsDir, kitDir, userRoot, backupsDir, assetsDir]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(path.join(assetsDir, 'index.html'), '<!doctype html><title>seq105</title>', 'utf8');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 150}); } catch {}
  });

  const dbPath = path.join(runtimeDir, 'workspace.sqlite');
  const store = new Store(dbPath);
  const baseCfg = {
    runtime: runtimeDir,
    databasePath: dbPath,
    backups: backupsDir,
    assets: assetsDir,
    work: workDir,
    cache: cacheDir,
    projects: projectsDir,
    kit: kitDir,
    userRoot,
  };
  try {
    store.create({engine: 'gemini', profile: '.gemini', cwd: dir, title: 'SEQ105 backup smoke'});

    // 1. Truly absent historyCatalog -> export succeeds cleanly with present=false
    const absentRes = await exportBackup({...baseCfg} as any, store);
    assert.ok(absentRes.files >= 2);
    assert.equal(fs.existsSync(path.join(absentRes.root, 'workspace.sqlite')), true);
    const restoreMap = JSON.parse(fs.readFileSync(path.join(absentRes.root, 'restore-map.json'), 'utf8'));
    assert.equal(restoreMap.baselines?.present, false);
    assert.equal(restoreMap.historyCatalog?.present, false);

    // 2. Explicit string historyCatalog pointing to an existing unretired file -> fail-closed (no silent skip, no partial export left behind)
    const activeCatalogPath = path.join(dir, 'legacy-history-catalog.sqlite');
    fs.writeFileSync(activeCatalogPath, 'active-catalog-placeholder', 'utf8');
    const exportsDir = path.join(workDir, 'backup-exports');
    const beforeExports = fs.readdirSync(exportsDir);
    await assert.rejects(
      () => exportBackup({...baseCfg, historyCatalog: activeCatalogPath} as any, store),
      (err: any) => err?.code === 'HISTORY_CATALOG_NOT_RETIRED' && err?.status === 409,
    );
    assert.deepEqual(fs.readdirSync(exportsDir), beforeExports, 'Failed export must clean up its export directory');

    // 3. Default-path history-catalog.sqlite beside workspace.sqlite without retirement -> fail-closed
    const defaultCatalogPath = path.join(runtimeDir, 'history-catalog.sqlite');
    fs.writeFileSync(defaultCatalogPath, 'default-catalog-placeholder', 'utf8');
    await assert.rejects(
      () => exportBackup({...baseCfg} as any, store),
      (err: any) => err?.code === 'HISTORY_CATALOG_NOT_RETIRED' && err?.status === 409,
    );
    fs.rmSync(defaultCatalogPath, {force: true});

    // 4. Retired config without receipt in workspace.sqlite -> fail-closed
    const receiptId = 'seq105-retire-receipt-01';
    const verifiedSha256 = 'a'.repeat(64);
    await assert.rejects(
      () => exportBackup({...baseCfg, historyCatalog: {mode: 'retired', receiptId, verifiedSha256}} as any, store),
      (err: any) => err?.code === 'HISTORY_CATALOG_RETIREMENT_MISSING' && err?.status === 409,
    );

    // 5. Verified retirement receipt in harness_store_meta -> mismatch (sha or mainUuid) fails closed, matching receipt succeeds
    store.db.exec('CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const contentMeta = store.db.prepare('SELECT main_uuid FROM storage_content_store WHERE id=1').get() as {main_uuid?: string} | undefined;
    const realMainUuid = contentMeta?.main_uuid || randomUUID();

    // 5a-null (105-V2-P2-02): JSON null / non-object receipt returns 409 HISTORY_CATALOG_RETIREMENT_INVALID (not 400)
    store.db
      .prepare("INSERT OR REPLACE INTO harness_store_meta(key, value) VALUES('history_catalog_retirement', ?)")
      .run('null');
    await assert.rejects(
      () =>
        exportBackup(
          {...baseCfg, historyCatalog: {mode: 'retired', receiptId, verifiedSha256}} as any,
          store,
        ),
      (err: any) => err?.code === 'HISTORY_CATALOG_RETIREMENT_INVALID' && err?.status === 409,
    );

    // 5a. Wrong mainUuid fails closed
    store.db
      .prepare("INSERT OR REPLACE INTO harness_store_meta(key, value) VALUES('history_catalog_retirement', ?)")
      .run(JSON.stringify({mode: 'retired', receiptId, verifiedSha256, mainUuid: randomUUID(), retiredAt: new Date().toISOString()}));
    await assert.rejects(
      () =>
        exportBackup(
          {...baseCfg, historyCatalog: {mode: 'retired', receiptId, verifiedSha256}} as any,
          store,
        ),
      (err: any) => err?.code === 'HISTORY_CATALOG_RETIREMENT_MISMATCH' && err?.status === 409,
    );

    // 5b. Real mainUuid, wrong SHA fails closed
    store.db
      .prepare("INSERT OR REPLACE INTO harness_store_meta(key, value) VALUES('history_catalog_retirement', ?)")
      .run(JSON.stringify({mode: 'retired', receiptId, verifiedSha256, mainUuid: realMainUuid, retiredAt: new Date().toISOString()}));
    await assert.rejects(
      () =>
        exportBackup(
          {...baseCfg, historyCatalog: {mode: 'retired', receiptId, verifiedSha256: 'b'.repeat(64)}} as any,
          store,
        ),
      (err: any) => err?.code === 'HISTORY_CATALOG_RETIREMENT_MISMATCH' && err?.status === 409,
    );

    // 5c. Exact verified retirement receipt succeeds cleanly and passes Python backup.verify + restore.py
    const retiredRes = await exportBackup(
      {...baseCfg, historyCatalog: {mode: 'retired', receiptId, verifiedSha256}} as any,
      store,
    );
    const retiredMap = JSON.parse(fs.readFileSync(path.join(retiredRes.root, 'restore-map.json'), 'utf8'));
    assert.equal(retiredMap.historyCatalog?.present, false);

    // 5d (105-V2-P2-01): If independent main_uuid is absent from storage_content_store/storage_cold_store, fail closed with 409
    store.db.exec('DELETE FROM storage_content_store');
    await assert.rejects(
      () =>
        exportBackup(
          {...baseCfg, historyCatalog: {mode: 'retired', receiptId, verifiedSha256}} as any,
          store,
        ),
      (err: any) => err?.code === 'HISTORY_CATALOG_RETIREMENT_MISMATCH' && err?.status === 409,
    );

    const pythonExe = fs.existsSync('C:\\Program Files\\Python314\\python.exe')
      ? 'C:\\Program Files\\Python314\\python.exe'
      : 'python';
    const scriptsDir = path.resolve('scripts');
    const zipFile = path.join(dir, 'retired-backup.zip');
    const restoreDest = path.join(dir, 'retired-restored');
    const pyVerify = `
import json, sys, zipfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import backup
exp_root, zip_path = Path(sys.argv[2]), Path(sys.argv[3])
proof = backup.verify(exp_root)
with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for p in sorted(exp_root.rglob('*')):
        if p.is_file():
            zf.write(p, p.relative_to(exp_root).as_posix())
print(json.dumps(proof))
`;
    const verifyOut = execFileSync(pythonExe, ['-B', '-c', pyVerify, scriptsDir, retiredRes.root, zipFile], {
      encoding: 'utf8',
    });
    const proof = JSON.parse(verifyOut.trim().split(/\r?\n/).pop()!);
    assert.ok(proof.files >= 2);
    const restoreOut = execFileSync(
      pythonExe,
      ['-B', path.join(scriptsDir, 'restore.py'), '--archive', zipFile, '--destination', restoreDest],
      {encoding: 'utf8'},
    );
    const restoredSummary = JSON.parse(restoreOut.trim().split(/\r?\n/).pop()!);
    assert.equal(restoredSummary.accepted, true);
    const restoredCfg = JSON.parse(fs.readFileSync(path.join(restoreDest, 'runtime', 'config.json'), 'utf8'));
    assert.equal(restoredCfg.historyCatalog?.mode, 'retired');
    assert.equal(restoredCfg.historyCatalog?.receiptId, receiptId);
  } finally {
    store.close();
  }
});

test('SEQ105-7 (105-P1-01): SplitPane composer never inherits hidden recipient from prior UNKNOWN delegated intent', () => {
  const hookSrc = fs.readFileSync(path.resolve('ui/use-chat-composer.ts'), 'utf8');
  const actionsSrc = fs.readFileSync(path.resolve('ui/use-composer-actions.ts'), 'utf8');
  assert.match(hookSrc, /const allowRecipient = source === 'primary';/);
  assert.match(hookSrc, /useComposerActions\(/);
  assert.match(actionsSrc, /const effectiveRecipient = allowRecipient \? recipient : '';/);
  assert.match(hookSrc, /setRecipient\(allowRecipient \? matchingIntent\?\.to \|\| '' : ''\)/);
  assert.match(hookSrc, /recipient: allowRecipient \? recipient : ''/);
  const compSrc = fs.readFileSync(path.resolve('ui/chat-composer.tsx'), 'utf8');
  assert.match(compSrc, /!compact && recipient/);
});
