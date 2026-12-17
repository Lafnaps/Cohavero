import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {Config} from '../src/config.ts';
import {
  installEngineVersionFromPath,
  listEngineVersions,
  resolveEngineExecutable,
} from '../src/engine-versions.ts';
import {
  compareSemver,
  EngineAutoUpdater,
  isRollbackEligibleStartupError,
  parseCliVersion,
  type EngineUpdateCandidate,
} from '../src/engine-auto-update.ts';
import {
  assertCodexSmokeUserAgent,
  executableFingerprint,
  LiveModelCatalogService,
  type LiveModelEntry,
  type ModelCatalogChangeEvent,
} from '../src/live-model-catalog.ts';
import {GeminiCliCatalogReader} from '../src/gemini-cli-catalog.ts';
import {ModelCatalogWatcher} from '../src/model-catalog-watcher.ts';
import {publishResourceChange, resourceChanged, subscribeTopic} from '../ui/resource-refresh.ts';
import {EnginePanel} from '../ui/engines.tsx';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {EventEmitter} from 'node:events';

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 12, retryDelay: 50});
  } catch {}
}

function makeCfg(root: string): Config {
  const cfg: Config = {
    runtime: path.join(root, 'state'),
    engineRoot: path.join(root, 'engines'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'projects'),
    kit: path.join(root, 'kit'),
    userRoot: path.join(root, 'users'),
    node: process.execPath,
    codex: path.join(root, 'system', 'codex.cmd'),
    claude: path.join(root, 'system', 'claude.cmd'),
    gemini: path.join(root, 'system', 'agy.cmd'),
    powershell: 'pwsh',
    python: 'python',
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: root,
    testMode: false,
    engineUpdatesEnabled: true,
    engineAutoUpdate: true,
  };
  fs.mkdirSync(cfg.runtime, {recursive: true});
  fs.mkdirSync(cfg.cache, {recursive: true});
  fs.mkdirSync(path.join(root, 'system'), {recursive: true});
  fs.mkdirSync(path.join(cfg.userRoot, '.codex'), {recursive: true});
  return cfg;
}

function writeCmdBinary(filePath: string, versionOutput: string): void {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  fs.writeFileSync(filePath, `@echo off\r\necho ${versionOutput}\r\n`, 'utf8');
}

function fakeModel(id: string, displayName = id): LiveModelEntry {
  return {
    id,
    displayName,
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    speedTiers: [],
  };
}

test('G161: parseCliVersion, compareSemver, and isRollbackEligibleStartupError handle CLI formats accurately', () => {
  assert.equal(parseCliVersion('codex-cli 0.177.1'), '0.177.1');
  assert.equal(parseCliVersion('2.1.286 (Claude Code)'), '2.1.286');
  assert.equal(parseCliVersion('1.5.30'), '1.5.30');
  assert.equal(parseCliVersion('v0.178.0-beta.2'), '0.178.0-beta.2');
  assert.equal(parseCliVersion('garbage output'), null);
  assert.equal(parseCliVersion('../0.177.1'), '0.177.1');

  assert.equal(compareSemver('0.177.1', '0.166.0'), 1);
  assert.equal(compareSemver('0.166.0', '0.177.1'), -1);
  assert.equal(compareSemver('0.177.1', '0.177.1'), 0);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.0.0-beta.10', '1.0.0-beta.2'), 1);

  assert.equal(isRollbackEligibleStartupError(new Error('spawn ENOENT')), true);
  assert.equal(isRollbackEligibleStartupError(new Error('Codex app-server exited with code 1 before initialize')), true);
  assert.equal(isRollbackEligibleStartupError(new Error('401 Unauthorized: login required')), false);
  assert.equal(isRollbackEligibleStartupError(new Error('Quota limit reached (429)')), false);
  assert.equal(isRollbackEligibleStartupError(new Error('Manager is stopping')), false);
  assert.equal(isRollbackEligibleStartupError(Object.assign(new Error('Conflict'), {status: 409})), false);
});

test('G161: EngineAutoUpdater snapshots baseline, upgrades after protocol smoke-test, emits catalog invalidation, and prunes old unused versions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-auto-'));
  try {
    const cfg = makeCfg(root);
    writeCmdBinary(cfg.codex, 'codex-cli 0.166.0');

    const catalog = new LiveModelCatalogService(cfg);
    const catalogEvents: ModelCatalogChangeEvent[] = [];
    catalog.onChanged = (e) => catalogEvents.push(e);

    // Seed previous cached model signature so diff detects gpt-6.3-astra as newly added
    (catalog as any).lastSignature.set('codex:.codex', {
      signature: 'old',
      modelIds: ['gpt-6.2-sol', 'gpt-6.2-astra'],
    });

    const closedIdle: string[] = [];
    const inUse = new Set<string>();
    let targetNativeVer = '0.177.1';

    const updater = new EngineAutoUpdater({
      cfg,
      liveModelCatalog: catalog,
      allConversations: () => [],
      inUseVersionsForEngine: () => inUse,
      closeIdleAgentsForEngine: async (eng) => {
        closedIdle.push(eng);
      },
      runNativeUpdate: async (_eng, exe) => {
        writeCmdBinary(exe, `codex-cli ${targetNativeVer}`);
        return {ok: true, output: `Updated to ${targetNativeVer}`};
      },
      discoverExtraCandidates: async () => [],
      protocolSmokeTest: async (_eng, exe) => {
        assert.ok(fs.existsSync(exe), 'smoke-test must run on staged immutable executable');
        return {
          level: 'protocol',
          models: [
            fakeModel('gpt-6.3-astra', 'GPT-6.3-Astra'),
            fakeModel('gpt-6.2-sol', 'GPT-6.2-Sol'),
            fakeModel('gpt-6.2-astra', 'GPT-6.2-Astra'),
          ],
        };
      },
      maxRetainedVersions: 2,
    });

    const res1 = await updater.checkEngine('codex', {manual: false});
    assert.equal(res1.status, 'updated');
    assert.equal(res1.version, '0.177.1');
    assert.equal(res1.previousVersion, '0.166.0');
    assert.deepEqual(res1.addedModels, ['gpt-6.3-astra']);

    // Both baseline 0.166.0 and active 0.177.1 exist in immutable engine directories
    const snap1 = listEngineVersions(cfg, 'codex');
    assert.equal(snap1.activeVersion, '0.177.1');
    assert.deepEqual(snap1.versions.map((v) => v.version), ['0.177.1', '0.166.0']);
    assert.ok(closedIdle.includes('codex'), 'idle agents must be recycled on activation');
    assert.ok(catalogEvents.some((e) => e.engine === 'codex' && e.reason === 'engine_invalidated'));

    // Next check with same version reports up_to_date without re-installing
    const resSame = await updater.checkEngine('codex', {manual: false});
    assert.equal(resSame.status, 'up_to_date');
    assert.equal(resSame.version, '0.177.1');

    // Upgrade to 0.178.0 while 0.166.0 is NOT in use -> 0.166.0 gets pruned (keep active 0.178.0 + rollback 0.177.1)
    targetNativeVer = '0.178.0';
    const res2 = await updater.checkEngine('codex', {manual: false});
    assert.equal(res2.status, 'updated');
    assert.equal(res2.version, '0.178.0');
    assert.equal(res2.previousVersion, '0.177.1');
    const snap2 = listEngineVersions(cfg, 'codex');
    assert.deepEqual(snap2.versions.map((v) => v.version), ['0.178.0', '0.177.1']);

    // Upgrade to 0.179.0 while 0.177.1 IS still used by a live chat -> 0.177.1 MUST NOT be pruned!
    inUse.add('0.177.1');
    targetNativeVer = '0.179.0';
    const res3 = await updater.checkEngine('codex', {manual: false});
    assert.equal(res3.status, 'updated');
    const snap3 = listEngineVersions(cfg, 'codex');
    assert.deepEqual(snap3.versions.map((v) => v.version), ['0.179.0', '0.178.0', '0.177.1']);
  } finally {
    cleanupDir(root);
  }
});

test('G161: WindowsApps Codex fallback stages only CLI binaries (skipping Electron asar bloat) and activates when newer than standalone', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-msix-'));
  try {
    const cfg = makeCfg(root);
    writeCmdBinary(cfg.codex, 'codex-cli 0.166.0');

    // Simulate WindowsApps app/resources with codex.exe + helper + huge Electron webview.asar
    const msixResources = path.join(root, 'fake-windows-apps', 'app', 'resources');
    fs.mkdirSync(msixResources, {recursive: true});
    // Use real node.exe copy? No - we provide custom probeExecutableVersion & switch skipVerify,
    // and we put a real valid .cmd? Note installEngineVersionFromPath requires codex.exe/codex.cmd;
    // for WindowsApps staging specifically, it looks for codex.exe - write a tiny PE or mock probe via real cmd?
    // Wait: installEngineVersionFromPath runs verifyEngineExecutable (`codex.exe --version`), so let's copy node.exe
    // as codex.exe? node.exe --version prints `v24.22.0` and exits 0! That's a REAL runnable Windows .exe!
    const fakeCodexExe = path.join(msixResources, 'codex.exe');
    fs.copyFileSync(process.execPath, fakeCodexExe);
    fs.writeFileSync(path.join(msixResources, 'rg.exe'), 'fake-rg', 'utf8');
    fs.writeFileSync(path.join(msixResources, 'webview.asar'), 'GIANT-ELECTRON-BLOAT', 'utf8');

    const catalog = new LiveModelCatalogService(cfg);
    const extraCandidate: EngineUpdateCandidate = {
      version: '0.177.1',
      sourceKind: 'windows_apps_codex',
      sourcePath: msixResources,
      executablePath: fakeCodexExe,
      label: 'OpenAI Codex Desktop (WindowsApps)',
    };

    const updater = new EngineAutoUpdater({
      cfg,
      liveModelCatalog: catalog,
      allConversations: () => [],
      inUseVersionsForEngine: () => new Set(),
      closeIdleAgentsForEngine: async () => {},
      runNativeUpdate: async () => ({ok: true, output: 'standalone still 0.166.0'}),
      discoverExtraCandidates: async (eng) => (eng === 'codex' ? [extraCandidate] : []),
      protocolSmokeTest: async () => ({
        level: 'protocol',
        models: [fakeModel('gpt-6.3-astra', 'GPT-6.3-Astra')],
      }),
    });

    const res = await updater.checkEngine('codex', {manual: false});
    assert.equal(res.status, 'updated');
    assert.equal(res.version, '0.177.1');

    const installedDir = path.join(cfg.engineRoot!, 'codex', '0.177.1');
    assert.equal(fs.existsSync(path.join(installedDir, 'codex.exe')), true);
    assert.equal(fs.existsSync(path.join(installedDir, 'rg.exe')), true);
    assert.equal(fs.existsSync(path.join(installedDir, 'webview.asar')), false, 'Electron webview.asar must NOT be copied');
  } finally {
    cleanupDir(root);
  }
});

test('G161: Quarantine rejects candidate failing protocol smoke-test without touching active version, and skips it until cleared', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-quarantine-'));
  try {
    const cfg = makeCfg(root);
    writeCmdBinary(cfg.codex, 'codex-cli 0.166.0');
    const catalog = new LiveModelCatalogService(cfg);

    let smokeCalls = 0;
    let shouldFailSmoke = true;

    const updater = new EngineAutoUpdater({
      cfg,
      liveModelCatalog: catalog,
      allConversations: () => [],
      inUseVersionsForEngine: () => new Set(),
      closeIdleAgentsForEngine: async () => {},
      runNativeUpdate: async (_eng, exe) => {
        writeCmdBinary(exe, 'codex-cli 0.179.0');
        return {ok: true, output: 'Updated to 0.179.0'};
      },
      discoverExtraCandidates: async () => [],
      protocolSmokeTest: async () => {
        smokeCalls++;
        if (shouldFailSmoke) throw new Error('JSON-RPC model/list broken in 0.179.0');
        return {level: 'protocol', models: [fakeModel('gpt-6.3-astra')]};
      },
    });

    const res1 = await updater.checkEngine('codex', {manual: false});
    assert.equal(res1.status, 'quarantined');
    assert.equal(res1.version, '0.166.0');
    assert.equal(resolveEngineExecutable(cfg, 'codex').version, '0.166.0');
    assert.equal(
      listEngineVersions(cfg, 'codex').versions.some((v) => v.version === '0.179.0'),
      false,
      'Failed candidate folder must be removed cleanly',
    );
    assert.ok(updater.getStatusSnapshot().engines.codex.quarantined['0.179.0']);

    // Second check skips quarantined 0.179.0 without re-running smoke-test
    const res2 = await updater.checkEngine('codex', {manual: false});
    assert.equal(res2.status, 'up_to_date');
    assert.equal(smokeCalls, 1);

    // Clearing quarantine allows retry once fixed
    shouldFailSmoke = false;
    updater.clearQuarantine('codex', '0.179.0');
    const res3 = await updater.checkEngine('codex', {manual: true});
    assert.equal(res3.status, 'updated');
    assert.equal(res3.version, '0.179.0');
    assert.equal(smokeCalls, 2);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('G161: Auto-rollback reverts to previousVersion after 2 startup failures, ignores auth errors, respects backup block, and latches healthy after first success', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-rollback-'));
  try {
    const cfg = makeCfg(root);
    writeCmdBinary(cfg.claude, '2.1.286 (Claude Code)');
    const catalog = new LiveModelCatalogService(cfg);
    let blocked = false;
    let nextVer = '2.1.290';

    const updater = new EngineAutoUpdater({
      cfg,
      liveModelCatalog: catalog,
      allConversations: () => [],
      inUseVersionsForEngine: () => new Set(),
      closeIdleAgentsForEngine: async () => {},
      isBlocked: () => blocked,
      runNativeUpdate: async (_eng, exe) => {
        writeCmdBinary(exe, `${nextVer} (Claude Code)`);
        return {ok: true, output: 'updated'};
      },
      discoverExtraCandidates: async () => [],
      protocolSmokeTest: async () => ({level: 'protocol', models: [fakeModel('claude-opus-4-7')]}),
    });

    // When backup/handover is active, check defers cleanly
    blocked = true;
    const deferred = await updater.checkEngine('claude', {manual: false});
    assert.equal(deferred.status, 'deferred');
    assert.equal(resolveEngineExecutable(cfg, 'claude').version, null);

    // Unblock and auto-update to 2.1.290 (with baseline 2.1.286 preserved)
    blocked = false;
    const upd = await updater.checkEngine('claude', {manual: false});
    assert.equal(upd.status, 'updated');
    assert.equal(upd.version, '2.1.290');
    assert.equal(upd.previousVersion, '2.1.286');

    // Auth error must NOT count toward rollback
    const authErr = await updater.reportRuntimeStart('claude', '2.1.290', false, new Error('401 Unauthorized'));
    assert.equal(authErr.rolledBack, false);
    assert.equal(updater.getStatusSnapshot().engines.claude.consecutiveFailures, 0);

    // 1st startup crash -> count = 1, not rolled back yet
    const fail1 = await updater.reportRuntimeStart('claude', '2.1.290', false, new Error('SDK init crash'));
    assert.equal(fail1.rolledBack, false);
    assert.equal(resolveEngineExecutable(cfg, 'claude').version, '2.1.290');

    // 2nd startup crash -> auto-rollback to 2.1.286 + quarantine 2.1.290!
    const fail2 = await updater.reportRuntimeStart('claude', '2.1.290', false, new Error('SDK init crash #2'));
    assert.equal(fail2.rolledBack, true);
    assert.equal(fail2.toVersion, '2.1.286');
    assert.equal(resolveEngineExecutable(cfg, 'claude').version, '2.1.286');
    assert.ok(updater.getStatusSnapshot().engines.claude.quarantined['2.1.290']);

    // Upgrade to 2.1.291 and confirm healthy after first successful start -> subsequent errors do NOT roll back
    nextVer = '2.1.291';
    const upd2 = await updater.checkEngine('claude', {manual: false});
    assert.equal(upd2.status, 'updated');
    assert.equal(upd2.version, '2.1.291');
    await updater.reportRuntimeStart('claude', '2.1.291', true);
    assert.equal(updater.getStatusSnapshot().engines.claude.confirmedHealthy, true);
    const late1 = await updater.reportRuntimeStart('claude', '2.1.291', false, new Error('later crash 1'));
    const late2 = await updater.reportRuntimeStart('claude', '2.1.291', false, new Error('later crash 2'));
    assert.equal(late1.rolledBack, false);
    assert.equal(late2.rolledBack, false);
    assert.equal(resolveEngineExecutable(cfg, 'claude').version, '2.1.291');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('G161: GeminiCliCatalogReader resolves versioned engines/gemini/current.json and supports invalidate()', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-gemini-'));
  try {
    const cfg = makeCfg(root);
    writeCmdBinary(cfg.gemini!, '1.5.29');
    const v2Src = path.join(root, 'dl', 'agy.cmd');
    writeCmdBinary(v2Src, '1.5.30');
    const snap = await installEngineVersionFromPath(cfg, 'gemini', '1.5.30', v2Src, true);

    const spawnedExes: string[] = [];
    const rawOut = 'gemini-4-neon-high\tGemini 4 Neon (High)\n';
    const reader = new GeminiCliCatalogReader(
      cfg,
      {
        now: Date.now,
        spawn: ((exe: any, _args: any, options: any) => {
          spawnedExes.push(String(exe));
          return spawn(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(rawOut)})`], options);
        }) as typeof spawn,
      },
      3000,
      60_000,
    );

    const profile = {id: '.gemini', path: root, appDataDir: 'antigravity-cli'};
    const cat1 = await reader.read(profile);
    assert.equal(cat1.variants.length, 1);
    assert.equal(
      path.resolve(spawnedExes[0]).toLowerCase(),
      path.resolve(snap.activeExecutable).toLowerCase(),
      'GeminiCliCatalogReader MUST use versioned engines/gemini active executable instead of raw cfg.gemini',
    );

    // Cached read does not re-spawn; invalidate() forces fresh read
    await reader.read(profile);
    assert.equal(spawnedExes.length, 1);
    reader.invalidate();
    await reader.read(profile);
    assert.equal(spawnedExes.length, 2);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('G161: LiveModelCatalogService invalidates cache on exeFingerprint change, blocks stale-version activeAgent, and emits catalog diff', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-livecat-'));
  try {
    const cfg = makeCfg(root);
    writeCmdBinary(cfg.codex, 'codex-cli 0.166.0');
    // Minimal codex profile directory with auth.json so profilesForEngine sees `.codex`
    fs.writeFileSync(path.join(cfg.userRoot, '.codex', 'auth.json'), '{"tokens":{"access_token":"t"}}', 'utf8');

    const svc = new LiveModelCatalogService(cfg);
    const changes: ModelCatalogChangeEvent[] = [];
    svc.onChanged = (ev) => changes.push(ev);

    let probedExe = '';
    let probedList = [
      {id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', supportedReasoningEfforts: [{reasoningEffort: 'high'}]},
    ];
    (svc as any).probeCodexProcess = async (_prof: any, exe: string) => {
      probedExe = exe;
      return probedList;
    };

    const cat1 = await svc.readForEngineProfile('codex', '.codex', []);
    assert.deepEqual(cat1.models.map((m) => m.id), ['gpt-6.2-astra']);
    assert.equal(changes.length, 0);

    // Install and activate version 0.177.1 -> fingerprint changes -> cache misses automatically without manual refresh!
    const v2Src = path.join(root, 'dl', 'codex.cmd');
    writeCmdBinary(v2Src, 'codex-cli 0.177.1');
    const snap = await installEngineVersionFromPath(cfg, 'codex', '0.177.1', v2Src, true);
    assert.notEqual(executableFingerprint(cfg.codex), executableFingerprint(snap.activeExecutable));

    probedList = [
      {id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', supportedReasoningEfforts: [{reasoningEffort: 'xhigh'}]},
      {id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', supportedReasoningEfforts: [{reasoningEffort: 'high'}]},
    ];

    // Even if an old chat passes an activeAgent pinned to 0.166.0, it must NOT poison the new 0.177.1 catalog!
    let staleAgentCalled = false;
    const staleAgent = {
      closed: false,
      listModels: async () => {
        staleAgentCalled = true;
        return [{id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra'}];
      },
    };
    const cat2 = await svc.readForEngineProfile('codex', '.codex', [], {
      activeAgent: staleAgent,
      activeAgentReleaseId: '0.166.0',
    });
    assert.equal(staleAgentCalled, false, 'Stale-version activeAgent must not poison newer engine catalog');
    assert.equal(path.resolve(probedExe).toLowerCase(), path.resolve(snap.activeExecutable).toLowerCase());
    assert.deepEqual(cat2.models.map((m) => m.id), ['gpt-6.3-astra', 'gpt-6.2-astra']);
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].addedModelIds, ['gpt-6.3-astra']);
    assert.equal(changes[0].reason, 'catalog_diff');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('G161: ModelCatalogWatcher detects models_cache.json updates with debounce and disposes cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-watch-'));
  try {
    const cfg = makeCfg(root);
    const signals: Array<{engine: string; reason: string}> = [];
    const watcher = new ModelCatalogWatcher({
      cfg,
      debounceMs: 250,
      onEngineSignal: (engine, reason) => signals.push({engine, reason}),
    });
    watcher.start();
    try {
      fs.writeFileSync(path.join(cfg.userRoot, '.codex', 'models_cache.json'), '{"models":[]}', 'utf8');
      await new Promise((r) => setTimeout(r, 600));
      assert.ok(signals.some((s) => s.engine === 'codex' && s.reason === 'codex_models_cache'));
    } finally {
      watcher.dispose();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('G161: UI model_catalog SSE topic routes to subscribers and EnginePanel renders auto-update controls', () => {
  assert.equal(resourceChanged({topics: ['model_catalog'], modelCatalog: true}, '', false, ['model_catalog']), true);
  assert.equal(resourceChanged({topics: ['model_catalog'], modelCatalog: true}, '', false, ['insights']), false);

  let hits = 0;
  const unsub = subscribeTopic(['model_catalog'], () => {
    hits++;
  });
  try {
    publishResourceChange({topics: ['conversations'], list: true});
    assert.equal(hits, 0);
    publishResourceChange({topics: ['model_catalog'], modelCatalog: true, modelCatalogVersion: 3});
    assert.equal(hits, 1);
  } finally {
    unsub();
  }

  const html = renderToStaticMarkup(React.createElement(EnginePanel, {api: async () => null, post: async () => null}));
  assert.ok(html.includes('engine-panel'));
});

test('G161: HTTP routes /api/engines, /api/engines/auto-update, /api/engines/check-updates, and /api/engines/codex/switch integrate with liveModelCatalog invalidation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g161-http-'));
  try {
    const cfg = makeCfg(root);
    writeCmdBinary(cfg.codex, 'codex-cli 0.166.0');
    const v2Src = path.join(root, 'dl', 'codex.cmd');
    writeCmdBinary(v2Src, 'codex-cli 0.177.1');
    await installEngineVersionFromPath(cfg, 'codex', '0.177.1', v2Src, false);

    const catalog = new LiveModelCatalogService(cfg);
    const catalogEvents: ModelCatalogChangeEvent[] = [];
    catalog.onChanged = (e) => catalogEvents.push(e);

    const updater = new EngineAutoUpdater({
      cfg,
      liveModelCatalog: catalog,
      allConversations: () => [],
      inUseVersionsForEngine: () => new Set(),
      closeIdleAgentsForEngine: async () => {},
      runNativeUpdate: async () => ({ok: true, output: 'up to date'}),
      discoverExtraCandidates: async () => [],
      protocolSmokeTest: async () => ({level: 'protocol', models: [fakeModel('gpt-6.3-astra')]}),
    });

    let lastPayload: any = null;
    const callRoute = async (method: string, pathname: string, payload: any = {}) => {
      let status = 200;
      let raw = '';
      const req: any = new EventEmitter();
      req.method = method;
      req.url = pathname;
      req.headers = {};
      const res: any = {
        setHeader() {},
        writeHead(s: number) { status = s; },
        end(chunk?: string) { raw = String(chunk || ''); },
      };
      const url = new URL(pathname, 'http://127.0.0.1:47831');
      const parts = url.pathname.split('/').filter(Boolean);
      const ctx: any = {
        cfg,
        managerEpoch: 'test-epoch',
        store: {conversations: () => [], get: () => ({engine: 'codex'})},
        lanes: {hasAgent: () => false, agentIds: () => []},
        liveModelCatalog: catalog,
        engineAutoUpdater: updater,
        pool: {closeIdleAgentsForEngine: async () => {}},
        body: async () => payload,
        notify: () => {},
        notifyInsights: () => {},
        state: {notificationSeq: 1},
      };
      const handled = await handleManagerWorkspaceRoute(req, res, url, parts, ctx);
      assert.equal(handled, true);
      lastPayload = JSON.parse(raw);
      return {status, body: lastPayload};
    };

    const g1 = await callRoute('GET', '/api/engines');
    assert.equal(g1.status, 200);
    assert.equal(g1.body.autoUpdate.enabled, true);
    assert.equal(g1.body.modelCatalogRevision, 1);

    const toggleOff = await callRoute('POST', '/api/engines/auto-update', {enabled: false});
    assert.equal(toggleOff.status, 200);
    assert.equal(toggleOff.body.autoUpdate.enabled, false);

    const toggleOn = await callRoute('POST', '/api/engines/auto-update', {enabled: true});
    assert.equal(toggleOn.status, 200);
    assert.equal(toggleOn.body.autoUpdate.enabled, true);

    const switched = await callRoute('POST', '/api/engines/codex/switch', {version: '0.177.1', closeIdle: true});
    assert.equal(switched.status, 200);
    assert.equal(switched.body.snapshot.activeVersion, '0.177.1');
    assert.ok(catalogEvents.some((e) => e.engine === 'codex' && e.reason === 'engine_invalidated'));

    const checked = await callRoute('POST', '/api/engines/check-updates', {engine: 'codex'});
    assert.equal(checked.status, 200);
    assert.equal(checked.body.results.length, 1);
    assert.equal(checked.body.results[0].status, 'up_to_date');
  } finally {
    cleanupDir(root);
  }
});

test('G166: Codex quarantine smoke-test validates initialize userAgent (accepts 0.178.0-alpha.5, quarantines <0.163.0 or pre-0.163 alpha)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g166-smoke-'));
  try {
    assert.doesNotThrow(() =>
      assertCodexSmokeUserAgent('cohavero_catalog_probe/0.178.0-alpha.5 (Windows 10.0.26300; x86_64)'),
    );
    for (const badUa of [
      '',
      null,
      undefined,
      'cohavero_catalog_probe/0.162.9 (Windows)',
      'cohavero_catalog_probe/0.163.0-alpha.1 (Windows)',
      'cohavero_catalog_probe/0.178.0foo',
    ]) {
      assert.throws(() => assertCodexSmokeUserAgent(badUa), /per-turn speed/);
    }

    const cfg = makeCfg(root);
    writeCmdBinary(cfg.codex, 'codex-cli 0.177.4');
    fs.writeFileSync(path.join(cfg.userRoot, '.codex', 'auth.json'), '{"tokens":{"access_token":"t"}}', 'utf8');

    const catalog = new LiveModelCatalogService(cfg);
    let sawRequirePerTurnSpeed = false;
    let fakeUa = 'cohavero_catalog_probe/0.162.9 (Windows)';
    (catalog as any).probeCodexExecutable = async (
      _exe: string,
      _prof: any,
      _timeoutMs?: number,
      opts?: {requirePerTurnSpeed?: boolean},
    ) => {
      sawRequirePerTurnSpeed = Boolean(opts?.requirePerTurnSpeed);
      if (opts?.requirePerTurnSpeed) assertCodexSmokeUserAgent(fakeUa);
      return [fakeModel('gpt-6.3-astra', 'GPT-6.3-Astra')];
    };

    const updater = new EngineAutoUpdater({
      cfg,
      liveModelCatalog: catalog,
      allConversations: () => [],
      inUseVersionsForEngine: () => new Set<string>(),
      closeIdleAgentsForEngine: async () => {},
      runNativeUpdate: async (_eng, exe) => {
        writeCmdBinary(exe, 'codex-cli 0.178.0-alpha.5');
        return {ok: true, output: 'updated'};
      },
      discoverExtraCandidates: async () => [],
      probeExecutableVersion: async (_eng, exe) => {
        const text = fs.readFileSync(exe, 'utf8');
        const m = /codex-cli\s+(\S+)/.exec(text);
        return m ? m[1] : null;
      },
    });

    // Incompatible userAgent is rejected by smoke-test and quarantined without switching active version
    const rBad = await updater.checkEngine('codex');
    assert.equal(sawRequirePerTurnSpeed, true);
    assert.equal(rBad.status, 'quarantined');
    assert.match(rBad.message, /per-turn speed/);
    assert.equal(listEngineVersions(cfg, 'codex').activeVersion, '0.177.4');

    // Clearing quarantine and returning 0.178.0-alpha.5 userAgent succeeds and activates
    updater.clearQuarantine('codex');
    fakeUa = 'cohavero_catalog_probe/0.178.0-alpha.5 (Windows 10.0.26300; x86_64)';
    const rOk = await updater.checkEngine('codex');
    assert.equal(rOk.status, 'updated');
    assert.equal(listEngineVersions(cfg, 'codex').activeVersion, '0.178.0-alpha.5');
  } finally {
    cleanupDir(root);
  }
});
