import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {childEnv, laneChildEnv, type Config} from '../src/config.ts';
import {
  allocateLaneRunTemp,
  allocateTaskWorkDir,
  closeLaneRunTemp,
  loadValidatedStoragePaths,
  renderStorageContextBlock,
  resolveLaneStorageProfile,
  resolveManagedPublishRoots,
  resolveProjectStorageIdentity,
  sanitizeStorageSegment,
} from '../src/storage-routing.ts';
import {
  collectHygieneDriftReportAsync,
  scanVaultHygieneAsync,
  summarizeEntityStorageProfiles,
} from '../src/hygiene-audit.ts';
import {prepareHarnessPromptContext} from '../src/harness-v2/resolver.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {EntitySpec} from '../src/types.ts';

function findPython(): string {
  if (process.env.AW_PYTHON && fs.existsSync(process.env.AW_PYTHON)) return process.env.AW_PYTHON;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function makeFixture(prefix = 'cohavero-step1-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const aiRoot = path.join(root, 'AI');
  const work = path.join(aiRoot, 'Work');
  const cache = path.join(aiRoot, 'Cache');
  const runtime = path.join(aiRoot, 'Runtime');
  const archives = path.join(aiRoot, 'Archives');
  const knowledge = path.join(root, 'Vault');
  const projects = path.join(knowledge, 'Projects');
  const helper = path.join(aiRoot, 'Tools', 'workspace-helper.ps1');
  const mgrRuntime = path.join(root, 'mgr-state');
  const mgrCache = path.join(root, 'mgr-cache');
  const mgrWork = path.join(root, 'mgr-work');

  for (const d of [work, cache, runtime, archives, projects, path.dirname(helper), mgrRuntime, mgrCache, mgrWork]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(helper, '# stub helper\n', 'utf8');

  // Create Orchestration project dir whose manifest name is "Cohavero" (tests Vault vs Work key split)
  const orchVaultDir = path.join(projects, 'Orchestration');
  const cohMetaDir = path.join(orchVaultDir, '.cohavero');
  const entitiesDir = path.join(orchVaultDir, 'Entities');
  fs.mkdirSync(cohMetaDir, {recursive: true});
  fs.mkdirSync(entitiesDir, {recursive: true});
  const projectUuid = '11111111-1111-4111-8111-111111111111';
  fs.writeFileSync(
    path.join(cohMetaDir, 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: projectUuid, name: 'Cohavero', description: 'Main', revision: 1}),
    'utf8',
  );
  const charterPath = path.join(entitiesDir, 'Advisor.md');
  fs.writeFileSync(charterPath, '---\nentity_id: 22222222-2222-4222-8222-222222222222\n---\n# Advisor\n', 'utf8');

  const storagePathsFile = path.join(aiRoot, 'storage-paths.json');
  const hostName = os.hostname().toUpperCase();
  fs.writeFileSync(
    storagePathsFile,
    JSON.stringify(
      {
        Version: 1,
        Directive: 'POLICY-DEMO',
        HostName: hostName,
        Knowledge: knowledge,
        Root: aiRoot,
        Work: work,
        Runtime: runtime,
        Cache: cache,
        Archives: archives,
        Helper: helper,
        ArchivesDelivery: 'not-configured-pass1',
        ExistingProcesses: 'keep-current-paths',
      },
      null,
      2,
    ),
    'utf8',
  );

  const cfg: Config = {
    runtime: mgrRuntime,
    work: mgrWork,
    cache: mgrCache,
    projects,
    kit: path.join(root, 'kit'),
    userRoot: path.join(root, 'profiles'),
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    powershell: 'pwsh',
    python: findPython(),
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: path.join(root, 'web'),
    testMode: true,
    storagePathsFile,
  };

  const spec: EntitySpec = {
    id: '22222222-2222-4222-8222-222222222222',
    project: projectUuid,
    entity: 'Advisor',
    title: 'Advisor',
    cwd: orchVaultDir,
    charter: charterPath,
    memory: '',
    restore: '',
    engines: {
      codex: {sessionId: '', profile: '.codex', model: '', filter: ''},
      claude: {sessionId: '', profile: '.claude', model: '', filter: ''},
      gemini: {sessionId: '', profile: '.gemini', model: '', filter: ''},
    },
  };

  return {root, aiRoot, work, cache, runtime, archives, knowledge, projects, orchVaultDir, storagePathsFile, cfg, spec, projectUuid, hostName};
}

test('Step 1.1: validates storage-paths.json, rejects host mismatch / missing volume / reparse, and never falls back to cfg.work/cache/projects', () => {
  const fx = makeFixture();
  try {
    const okRes = loadValidatedStoragePaths(fx.cfg, {allowCustomRoots: true});
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.paths.directive, 'POLICY-DEMO');
      assert.equal(okRes.paths.hostName, fx.hostName);
    }

    // Host mismatch -> fail-safe, no fallback to cfg.work/cache
    const mismatch = loadValidatedStoragePaths(fx.cfg, {hostNameOverride: 'OTHER-HOST', allowCustomRoots: true});
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) assert.equal(mismatch.reason, 'host_mismatch');

    // Missing / unavailable volume -> fail-safe graceful warning
    const brokenPath = path.join(fx.root, 'missing-vol.json');
    fs.writeFileSync(
      brokenPath,
      JSON.stringify({
        Version: 1,
        Directive: 'POLICY-DEMO',
        HostName: fx.hostName,
        Knowledge: fx.knowledge,
        Root: path.join(fx.root, 'OfflineDrive'),
        Work: path.join(fx.root, 'OfflineDrive', 'Work'),
        Runtime: path.join(fx.root, 'OfflineDrive', 'Runtime'),
        Cache: path.join(fx.root, 'OfflineDrive', 'Cache'),
        Archives: path.join(fx.root, 'OfflineDrive', 'Archives'),
        Helper: path.join(fx.root, 'OfflineDrive', 'Tools', 'workspace-helper.ps1'),
      }),
      'utf8',
    );
    const offlineRes = loadValidatedStoragePaths({...fx.cfg, storagePathsFile: brokenPath}, {allowCustomRoots: true});
    assert.equal(offlineRes.ok, false);
    if (!offlineRes.ok) assert.equal(offlineRes.reason, 'cache_root_unavailable');

    // Reparse/junction in Cache root -> rejected fail-closed (Windows junction test)
    if (process.platform === 'win32') {
      const realTarget = path.join(fx.root, 'real-cache-target');
      fs.mkdirSync(realTarget, {recursive: true});
      const linkedCache = path.join(fx.aiRoot, 'LinkedCache');
      fs.symlinkSync(realTarget, linkedCache, 'junction');
      const reparseCfgFile = path.join(fx.root, 'reparse-paths.json');
      fs.writeFileSync(
        reparseCfgFile,
        JSON.stringify({
          Version: 1,
          Directive: 'POLICY-DEMO',
          HostName: fx.hostName,
          Knowledge: fx.knowledge,
          Root: fx.aiRoot,
          Work: fx.work,
          Runtime: fx.runtime,
          Cache: linkedCache,
          Archives: fx.archives,
          Helper: path.join(fx.aiRoot, 'Tools', 'workspace-helper.ps1'),
        }),
        'utf8',
      );
      const reparseRes = loadValidatedStoragePaths({...fx.cfg, storagePathsFile: reparseCfgFile}, {allowCustomRoots: true});
      assert.equal(reparseRes.ok, false);
      if (!reparseRes.ok) assert.equal(reparseRes.reason, 'reparse_in_cache');
    }

    // Vault Orchestration vs Work Cohavero distinction + safe segment sanitization
    const identity = resolveProjectStorageIdentity(fx.cfg, fx.projectUuid, fx.spec);
    assert.equal(identity.projectKey, 'Cohavero');
    assert.equal(identity.vaultDir, fx.orchVaultDir);

    assert.match(sanitizeStorageSegment('CON', 'id1'), /^x-CON-[a-f0-9]{6}$/i);
    assert.match(sanitizeStorageSegment('bad/name:with*chars.. ', 'id2'), /^bad-name-with-chars-[a-f0-9]{6}$/);
    assert.equal(sanitizeStorageSegment('Cohavero', 'id3'), 'Cohavero');
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('Step 1.2: enforces external policy profile matrix with exact entityId isolation and zero built-in privileges', () => {
  const sysEntries = Array.from({length: 4}, (_, i) => ({
    id: `10000000-0000-4000-8000-00000000000${i + 1}`,
    project: 'aaaaaaaa-0000-4000-8000-000000000001',
    entity: `SysLane-${i + 1}`,
  }));
  const scopedEntries = Array.from({length: 12}, (_, i) => ({
    id: `20000000-0000-4000-8000-0000000000${String(i + 1).padStart(2, '0')}`,
    project: 'bbbbbbbb-0000-4000-8000-000000000002',
    entity: `ScopedLane-${i + 1}`,
  }));
  const standardEntries = Array.from({length: 31}, (_, i) => ({
    id: `30000000-0000-4000-8000-0000000000${String(i + 1).padStart(2, '0')}`,
    project: 'cccccccc-0000-4000-8000-000000000003',
    entity: `StandardLane-${i + 1}`,
  }));
  const all47 = [...sysEntries, ...scopedEntries, ...standardEntries];
  assert.equal(all47.length, 47);

  // Without external policy, every lane defaults to standard with allowPermanentScheduledTasks=false
  const noPolicySummary = summarizeEntityStorageProfiles(all47, null);
  assert.equal(noPolicySummary.total, 47);
  assert.equal(noPolicySummary.system.length, 0);
  assert.equal(noPolicySummary.standardScoped.length, 0);
  assert.equal(noPolicySummary.standardCount, 47);
  assert.equal(noPolicySummary.allowPermanentCount, 0);

  // With external policy pinned by exact entityId + projectId
  const policy = {
    version: 1 as const,
    hosts: {},
    entityProfiles: [
      ...sysEntries.map((e) => ({
        entityId: e.id,
        projectId: e.project,
        entityName: e.entity,
        tier: 'system' as const,
        allowPermanentScheduledTasks: false as const,
        scopeNote: 'Synthetic system scope',
      })),
      ...scopedEntries.map((e) => ({
        entityId: e.id,
        projectId: e.project,
        entityName: e.entity,
        tier: 'standard_scoped' as const,
        allowPermanentScheduledTasks: false as const,
        scopeNote: 'Synthetic scoped exception',
      })),
    ],
  };

  const summary = summarizeEntityStorageProfiles(all47, policy);
  assert.equal(summary.total, 47);
  assert.equal(summary.system.length, 4);
  assert.equal(summary.standardScoped.length, 12);
  assert.equal(summary.standardCount, 31);
  assert.equal(summary.allowPermanentCount, 0);
  for (const e of all47) {
    assert.equal(
      resolveLaneStorageProfile(e.entity, {entityId: e.id, projectId: e.project, policy}).allowPermanentScheduledTasks,
      false,
    );
  }
  // A new lane reusing the same display name with a different entityId must NOT inherit system tier
  const impostor = resolveLaneStorageProfile('SysLane-1', {
    entityId: '99999999-0000-4000-8000-000000000099',
    projectId: 'dddddddd-0000-4000-8000-000000000004',
    policy,
  });
  assert.equal(impostor.tier, 'standard');
});

test('Step 1.3: isolates TEMP/TMP per lane launch across Codex/Claude/Gemini without altering shared childEnv, handles 2 concurrent runs, restart, disconnect, and long paths', () => {
  const fx = makeFixture();
  try {
    const convBase = {
      id: 'chat-1',
      project: fx.projectUuid,
      entity: 'Advisor',
      entityId: fx.spec.id,
      cwd: fx.orchVaultDir,
    };

    // Two concurrent launches of the SAME lane -> distinct runIds & TEMP dirs, zero collisions
    const r1 = allocateLaneRunTemp(fx.cfg, convBase, fx.spec, {allowCustomRoots: true});
    const r2 = allocateLaneRunTemp(fx.cfg, {...convBase, id: 'chat-2'}, fx.spec, {allowCustomRoots: true});
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    if (!r1.ok || !r2.ok) throw new Error('expected ok');

    assert.notEqual(r1.allocation.runId, r2.allocation.runId);
    assert.notEqual(r1.allocation.runTempDir, r2.allocation.runTempDir);
    assert.ok(fs.existsSync(r1.allocation.runTempDir));
    assert.ok(fs.existsSync(r2.allocation.runTempDir));
    assert.equal(r1.allocation.env.TEMP, r1.allocation.runTempDir);
    assert.equal(r1.allocation.env.TMP, r1.allocation.runTempDir);

    // Shared childEnv for backup/quota/sidecar remains untouched
    const sharedEnv = childEnv(fx.cfg);
    assert.equal(sharedEnv.TEMP, fx.cfg.cache);
    assert.equal(sharedEnv.TMP, fx.cfg.cache);

    // All 3 engines receive isolated TEMP/TMP via laneChildEnv while preserving profile vars
    const codexProfileDir = path.join(fx.root, 'p', '.codex');
    const codexEnv = laneChildEnv(fx.cfg, codexProfileDir, 'codex', r1.allocation.env);
    assert.equal(codexEnv.TEMP, r1.allocation.runTempDir);
    assert.equal(codexEnv.TMP, r1.allocation.runTempDir);
    assert.equal(codexEnv.CODEX_HOME, codexProfileDir);

    const claudeProfileDir = path.join(fx.root, 'p', '.claude');
    const claudeEnv = laneChildEnv(fx.cfg, claudeProfileDir, 'claude', r1.allocation.env);
    assert.equal(claudeEnv.TEMP, r1.allocation.runTempDir);
    assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, claudeProfileDir);

    const geminiEnv = laneChildEnv(fx.cfg, undefined, 'gemini', r1.allocation.env);
    assert.equal(geminiEnv.TEMP, r1.allocation.runTempDir);
    assert.equal(geminiEnv.TMP, r1.allocation.runTempDir);

    // Harness prompt context is identical/deterministic across turns for all 3 engines (no respawn churn)
    for (const engine of ['codex', 'claude', 'gemini'] as const) {
      const h1 = prepareHarnessPromptContext(fx.cfg, {...convBase, engine}, fx.spec);
      const h2 = prepareHarnessPromptContext(fx.cfg, {...convBase, engine}, fx.spec);
      assert.ok(h1 && h2);
      assert.equal(h1.appendHash, h2.appendHash);
      assert.ok(h1.appendText.includes('<CohaveroStorage'));
      assert.ok(h1.appendText.includes(path.join(fx.work, 'Cohavero')));
      assert.ok(h1.appendText.includes(fx.orchVaultDir));
    }

    // Close run 1 cleanly and run 2 with disconnect/error -> metadata transitions, ZERO files deleted
    closeLaneRunTemp(fx.cfg, r1.allocation, 'closed');
    closeLaneRunTemp(fx.cfg, r2.allocation, 'closed_error');
    const meta1 = JSON.parse(fs.readFileSync(r1.allocation.metaPath, 'utf8'));
    const meta2 = JSON.parse(fs.readFileSync(r2.allocation.metaPath, 'utf8'));
    assert.equal(meta1.state, 'closed');
    assert.ok(meta1.closedAtUtc);
    assert.equal(meta2.state, 'closed_error');
    assert.ok(fs.existsSync(r1.allocation.runTempDir), 'Step 1 must never delete run temp dir');
    assert.ok(fs.existsSync(r2.allocation.runTempDir), 'Step 1 must never delete run temp dir');

    // Restart gets a fresh 3rd runId
    const r3 = allocateLaneRunTemp(fx.cfg, convBase, fx.spec, {allowCustomRoots: true});
    assert.equal(r3.ok, true);
    if (r3.ok) {
      assert.notEqual(r3.allocation.runId, r1.allocation.runId);
      assert.notEqual(r3.allocation.runId, r2.allocation.runId);
    }

    // Long path compaction keeps TEMP path safely bounded
    const longConv = {
      id: 'chat-long',
      project: 'VeryLongProjectNameExceedingNormalLimitsForWindowsPaths1234567890',
      entity: 'VeryLongEntityNameAlsoExceedingNormalLimits1234567890',
      entityId: 'ent-long-id',
      cwd: fx.orchVaultDir,
    };
    const rLong = allocateLaneRunTemp(fx.cfg, longConv, undefined, {allowCustomRoots: true});
    assert.equal(rLong.ok, true);
    if (rLong.ok) {
      assert.ok(
        rLong.allocation.runTempDir.length <= Math.max(136, fx.cache.length + 45),
        `Expected compacted short temp path, got len=${rLong.allocation.runTempDir.length}: ${rLong.allocation.runTempDir}`,
      );
      assert.ok(fs.existsSync(rLong.allocation.runTempDir));
    }
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('Step 1.4: allocateTaskWorkDir reuses Work on retry, separates multi-lane subdirs, protects unmarked legacy folders, and feeds publish roots', () => {
  const fx = makeFixture();
  try {
    const conv = {
      id: 'chat-a',
      project: fx.projectUuid,
      entity: 'Advisor',
      entityId: fx.spec.id,
      cwd: fx.orchVaultDir,
      activeTaskId: 'task-9999',
    };
    const run1 = allocateLaneRunTemp(fx.cfg, conv, fx.spec, {allowCustomRoots: true});
    const run2 = allocateLaneRunTemp(fx.cfg, conv, fx.spec, {allowCustomRoots: true});
    assert.equal(run1.ok && run2.ok, true);
    if (!run1.ok || !run2.ok) throw new Error('expected ok');

    const w1 = allocateTaskWorkDir(
      fx.cfg,
      conv,
      {topic: 'Step1-Pilot', retention: '30d', summary: 'Pilot run', activeRun: run1.allocation},
      fx.spec,
      {allowCustomRoots: true},
    );
    assert.equal(w1.reused, false);
    assert.ok(fs.existsSync(w1.metaPath));
    const meta = JSON.parse(fs.readFileSync(w1.metaPath, 'utf8'));
    assert.equal(meta.protection, 'work_preserved_default');
    assert.equal(meta.allocationId, w1.allocationId);
    assert.ok(meta.reviewAfterUtc);

    // Retry on same task -> SAME Work dir, NEW scratch dir!
    const w2 = allocateTaskWorkDir(
      fx.cfg,
      conv,
      {topic: 'Step1-Pilot', retention: '30d', activeRun: run2.allocation},
      fx.spec,
      {allowCustomRoots: true},
    );
    assert.equal(w2.reused, true);
    assert.equal(w2.workDir, w1.workDir);
    assert.equal(w2.laneWorkDir, w1.workDir);
    assert.notEqual(w2.scratchDir, w1.scratchDir);

    // Second lane joining same task -> gets its own subdirectory inside Work
    const wPeer = allocateTaskWorkDir(
      fx.cfg,
      {...conv, id: 'chat-b', entity: 'Orchestration', entityId: 'peer-entity-id'},
      {topic: 'Step1-Pilot', taskId: 'task-9999'},
      undefined,
      {allowCustomRoots: true},
    );
    assert.equal(wPeer.reused, true);
    assert.equal(wPeer.workDir, w1.workDir);
    assert.equal(wPeer.laneWorkDir, path.join(w1.workDir, 'Orchestration'));
    assert.ok(fs.existsSync(wPeer.laneWorkDir));

    // Tampered/forged workspace-meta.json (different allocationId) does NOT hijack reuse
    const forgedMeta = {...meta, allocationId: 'forged-0000'};
    fs.writeFileSync(w1.metaPath, JSON.stringify(forgedMeta), 'utf8');
    const w3 = allocateTaskWorkDir(
      fx.cfg,
      conv,
      {topic: 'Step1-Pilot', retention: 'keep'},
      fx.spec,
      {allowCustomRoots: true},
    );
    assert.equal(w3.reused, false);
    assert.notEqual(w3.workDir, w1.workDir, 'Must never overwrite folder with mismatched allocationId');

    // Managed publish roots include project Work and Archives
    const pubRoots = resolveManagedPublishRoots(fx.cfg, fx.projectUuid, fx.spec, {allowCustomRoots: true});
    assert.deepEqual(pubRoots, [path.join(fx.work, 'Cohavero'), path.join(fx.archives, 'Cohavero')]);
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('Step 1.5: real tool output verification (pwsh, python, node, git) honors isolated TEMP/TMP without touching cwd', {skip: process.platform !== 'win32'}, () => {
  const fx = makeFixture();
  try {
    const conv = {
      id: 'chat-tools',
      project: fx.projectUuid,
      entity: 'Advisor',
      entityId: fx.spec.id,
      cwd: fx.orchVaultDir,
    };
    const r = allocateLaneRunTemp(fx.cfg, conv, fx.spec, {allowCustomRoots: true});
    assert.equal(r.ok, true);
    if (!r.ok) throw new Error('expected ok');
    const env = laneChildEnv(fx.cfg, undefined, 'codex', r.allocation.env);
    const normTemp = path.resolve(r.allocation.runTempDir).toLowerCase();

    // 1. Node os.tmpdir()
    const nodeTmp = execFileSync(process.execPath, ['-e', 'console.log(require("os").tmpdir())'], {env, encoding: 'utf8'}).trim();
    assert.equal(path.resolve(nodeTmp).toLowerCase(), normTemp);

    // 2. Python tempfile.gettempdir()
    const pyTmp = execFileSync(fx.cfg.python, ['-c', 'import tempfile; print(tempfile.gettempdir())'], {env, encoding: 'utf8'}).trim();
    assert.equal(path.resolve(pyTmp).toLowerCase(), normTemp);

    // 3. PowerShell [IO.Path]::GetTempPath()
    const pwshTmp = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '[IO.Path]::GetTempPath().TrimEnd("\\")'], {env, encoding: 'utf8'}).trim();
    assert.equal(path.resolve(pwshTmp).toLowerCase(), normTemp);

    // 4. Git init/add/commit in isolated repo with isolated TEMP/TMP
    const repoDir = path.join(fx.root, 'sample-git-repo');
    fs.mkdirSync(repoDir, {recursive: true});
    execFileSync('git', ['init', '-q'], {cwd: repoDir, env});
    execFileSync('git', ['config', 'user.email', 'test@local'], {cwd: repoDir, env});
    execFileSync('git', ['config', 'user.name', 'Test'], {cwd: repoDir, env});
    fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'ok\n', 'utf8');
    execFileSync('git', ['add', 'hello.txt'], {cwd: repoDir, env});
    execFileSync('git', ['commit', '-q', '-m', 'init'], {cwd: repoDir, env});
    const rev = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {cwd: repoDir, env, encoding: 'utf8'}).trim();
    assert.ok(rev.length >= 7);
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('Step 1.6: advisory vaultGuard respects large legitimate PDFs, flags binaries/raw JSON/extensionless files, skips junctions, and drift report never invents authors', async () => {
  const fx = makeFixture();
  try {
    // Legitimate large PDF (>2 MiB) -> info, NOT warning
    const bigPdf = path.join(fx.knowledge, 'Projects', 'ProjectAlpha', 'drawing.pdf');
    fs.mkdirSync(path.dirname(bigPdf), {recursive: true});
    fs.writeFileSync(bigPdf, Buffer.alloc(2 * 1024 * 1024 + 128, 0x25));

    // Suspect binary, raw JSON dump, and extensionless stray file -> warnings
    const strayExe = path.join(fx.knowledge, 'Projects', 'ProjectBeta', 'tool.exe');
    const strayJson = path.join(fx.knowledge, 'Projects', 'ProjectBeta', 'raw-dump.json');
    const strayNoExt = path.join(fx.knowledge, 'Projects', 'Orchestration', '--journal');
    fs.mkdirSync(path.dirname(strayExe), {recursive: true});
    fs.writeFileSync(strayExe, 'MZ', 'utf8');
    fs.writeFileSync(strayJson, '{"raw":true}', 'utf8');
    fs.writeFileSync(strayNoExt, '', 'utf8');

    // Allowed .obsidian and .cohavero/project.json must NOT be flagged
    fs.mkdirSync(path.join(fx.knowledge, '.obsidian'), {recursive: true});
    fs.writeFileSync(path.join(fx.knowledge, '.obsidian', 'workspace.json'), '{}', 'utf8');

    // Reparse/junction inside Vault must be skipped without traversal
    if (process.platform === 'win32') {
      const outside = path.join(fx.root, 'outside-vault');
      fs.mkdirSync(outside, {recursive: true});
      fs.writeFileSync(path.join(outside, 'secret.zip'), 'PK', 'utf8');
      fs.symlinkSync(outside, path.join(fx.knowledge, 'Projects', 'linked-out'), 'junction');
    }

    const v = await scanVaultHygieneAsync(fx.knowledge);
    assert.equal(v.infoCount, 1);
    assert.equal(v.byCategory.advisory_large_doc.count, 1);
    assert.equal(v.byCategory.suspect_extension.count, 1);
    assert.equal(v.byCategory.raw_json.count, 1);
    assert.equal(v.byCategory.extensionless.count, 1);
    assert.equal(v.warningsCount, 3);
    if (process.platform === 'win32') {
      assert.ok(v.reparseSkipped >= 1, 'Vault junction must be skipped, not traversed');
    }

    // Create 1 confirmed allocation and 1 unattributed unmanaged cache item
    const alloc = allocateLaneRunTemp(
      fx.cfg,
      {id: 'c-drift', project: fx.projectUuid, entity: 'Advisor', entityId: fx.spec.id, cwd: fx.orchVaultDir},
      fx.spec,
      {allowCustomRoots: true},
    );
    assert.equal(alloc.ok, true);
    const foreignCacheFile = path.join(fx.cache, 'Cohavero', 'mystery-file.tmp');
    fs.mkdirSync(path.dirname(foreignCacheFile), {recursive: true});
    fs.writeFileSync(foreignCacheFile, 'mystery', 'utf8');

    const drift = await collectHygieneDriftReportAsync(fx.cfg, {
      allowCustomRoots: true,
      includeVaultScan: true,
      persistLog: true,
      userTempDir: path.join(fx.root, 'fake-user-temp'),
      cTempDir: path.join(fx.root, 'fake-c-temp'),
    });
    assert.equal(drift.mode, 'observe_only_no_delete');
    assert.equal(drift.storage.ok, true);
    assert.equal(drift.zones.cacheActiveRuns, 1);
    assert.equal(drift.allocationsSummary.activeRunTemps, 1);
    assert.equal(drift.allocationsSummary.recentPaths[0]?.author, 'confirmed_allocation');
    assert.ok(
      drift.unattributedCacheSample.some((e: {path: string; author: string}) => e.path === foreignCacheFile && e.author === 'unknown'),
      'Unattributed files must be marked author=unknown, never falsely attributed',
    );
    assert.ok(fs.existsSync(path.join(fx.cfg.runtime, 'hygiene-drift.jsonl')));
    // Confirm ZERO deletion occurred
    assert.ok(fs.existsSync(foreignCacheFile));
    assert.ok(fs.existsSync(strayExe));
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('Step 1.7: HTTP routes allocate_work_dir, publish_result (from routed Work), and GET /api/hygiene/status work end-to-end', async () => {
  const fx = makeFixture();
  const store = new Store(path.join(fx.cfg.runtime, 'workspace.sqlite'));
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const chat = store.create({
      title: 'Advisor',
      project: fx.projectUuid,
      entity: 'Advisor',
      entityId: fx.spec.id,
      engine: 'codex',
      profile: '.codex',
      cwd: fx.orchVaultDir,
    });
    const runAlloc = allocateLaneRunTemp(fx.cfg, chat, fx.spec, {allowCustomRoots: true});
    assert.equal(runAlloc.ok, true);
    if (!runAlloc.ok) throw new Error('expected ok');

    const ctx = createTestManagerContext({
      cfg: fx.cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      body: async (req: any) => req._body ?? {},
    });
    const nativeSessionId = 'sess-step1-e2e';
    const {message: userInput} = store.enqueue(chat.id, 'msg-step1-e2e', 'Run Step 1 e2e', []);
    store.patchMessage(userInput.id, {status: 'accepted', nativeTurnId: 'turn-1'});
    ownerTasks.bind(chat.id, userInput.id);
    store.update(chat.id, {
      status: 'running',
      nativeId: nativeSessionId,
      executionBinding: {
        nativeSessionId,
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        pendingInputId: null,
      },
      currentExecution: {
        version: 1,
        conversationId: chat.id,
        nativeSessionId,
        engine: 'codex',
        profile: '.codex',
        executionHostId: null,
        inputId: userInput.id,
        turnId: 'turn-1',
        phase: 'running',
        startStatus: 'confirmed',
        startedAt: new Date().toISOString(),
      } as any,
    });
    const fakeAgent: any = {turnId: 'turn-1', laneRunAllocation: runAlloc.allocation, close: async () => {}};
    ctx.lanes.setStartingAgent(chat.id, fakeAgent);
    ctx.lanes.promoteStartedAgent(chat.id, fakeAgent);

    const invoke = async (
      handler: typeof handleManagerInternalRoute,
      method: string,
      pathname: string,
      reqBody?: any,
    ) => {
      let status = 0;
      let payload = '';
      const req: any = {method, headers: {}, socket: {remoteAddress: '127.0.0.1'}, _body: reqBody ?? {}};
      const res: any = {
        headersSent: false,
        destroyed: false,
        writeHead(code: number) {
          status = code;
        },
        end(chunk?: string) {
          if (chunk) payload += chunk;
          this.headersSent = true;
        },
      };
      const url = new URL(`http://127.0.0.1:47831${pathname}`);
      const parts = url.pathname.split('/').filter(Boolean);
      const handled = await handler(req, res, url, parts, ctx);
      assert.equal(handled, true);
      return {status, json: JSON.parse(payload)};
    };

    // 1. Allocate Work dir via internal MCP HTTP route
    const allocRes = await invoke(
      handleManagerInternalRoute,
      'POST',
      `/internal/conversations/${chat.id}/allocate_work_dir`,
      {topic: 'HTTP-EndToEnd', retention: '30d', summary: 'Route test'},
    );
    assert.equal(allocRes.status, 200);
    assert.equal(allocRes.json.reused, false);
    assert.equal(allocRes.json.projectKey, 'Cohavero');
    assert.ok(fs.existsSync(allocRes.json.workDir));
    assert.ok(fs.existsSync(allocRes.json.metaPath));

    // 2. Write a real deliverable inside the allocated Work dir and publish it via publish_result
    const resultFile = path.join(allocRes.json.workDir, 'deliverable.txt');
    fs.writeFileSync(resultFile, 'verified step 1 deliverable\n', 'utf8');
    const pubRes = await invoke(
      handleManagerInternalRoute,
      'POST',
      `/internal/conversations/${chat.id}/publish_result`,
      {path: resultFile},
    );
    assert.equal(pubRes.status, 200);
    assert.ok(pubRes.json.id);
    assert.equal(pubRes.json.name, 'deliverable.txt');
    // G164-20: verify publish_result recorded resultRef on Work metadata
    const metaAfterPublish = JSON.parse(fs.readFileSync(allocRes.json.metaPath, 'utf8'));
    assert.ok(metaAfterPublish.resultRefs.includes(`attachment:${pubRes.json.id}:deliverable.txt`));

    // 3. Preliminary report_task(completed) keeps Work OPEN until turn actually finishes (G164-R2-12);
    // once ownerTasks.finished + finalizeTaskWorkDir commits confirmed completion, Work closes with reviewAfterUtc & zero deletions!
    const reportRes = await invoke(
      handleManagerInternalRoute,
      'POST',
      `/internal/conversations/${chat.id}/report_task`,
      {status: 'completed', summary: 'Step 1 e2e completed'},
    );
    assert.equal(reportRes.status, 200);
    assert.equal(reportRes.json.finalAfterTurn, true);
    const metaStillOpen = JSON.parse(fs.readFileSync(allocRes.json.metaPath, 'utf8'));
    assert.equal(metaStillOpen.state, 'open', 'Work must stay open until confirmed turn completion (G164-R2-12)');

    // 4. Query read-only GET /api/hygiene/status (no side-effect writes!)
    const statusRes = await invoke(handleManagerWorkspaceRoute, 'GET', '/api/hygiene/status?vault=1');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.driftReport.mode, 'observe_only_no_delete');
    assert.equal(statusRes.json.driftReport.storage.ok, true);
    assert.equal(statusRes.json.activeLaneTempRuns.length, 1);
    assert.equal(statusRes.json.activeLaneTempRuns[0].runId, runAlloc.allocation.runId);
    assert.equal(statusRes.json.profilesSummary.allowPermanentCount, 0);
    assert.equal(fs.existsSync(path.join(fx.cfg.runtime, 'hygiene-drift.jsonl')), false, 'GET must remain strictly read-only');
  } finally {
    store.close();
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('Ephemeral role keeps strict storage available and separate across volume failure and recovery', async t => {
  const {createHash} = await import('node:crypto');
  const {resolveEffectiveEphemeralRoot, renderDynamicTurnStorageNote} = await import('../src/storage-routing.ts');
  const {resolveWorkerPoolScratchBase} = await import('../src/worker-pool-exec.ts');
  const {resolveAuditScratchRoot} = await import('../src/ephemeral-scratch.ts');
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, {recursive: true, force: true}));
  const chat = {id: 'turn', project: fx.projectUuid, entity: fx.spec.entity, entityId: fx.spec.id, cwd: fx.orchVaultDir};
  const raw = JSON.parse(fs.readFileSync(fx.storagePathsFile, 'utf8'));
  const root = path.join(fx.root, 'transient');
  const setRoot = (value: string) => fs.writeFileSync(fx.storagePathsFile, JSON.stringify({...raw, EphemeralScratch: value}));
  for (const bad of [fx.work, fx.cache, fx.aiRoot, fx.archives, fx.runtime, fx.knowledge, fx.root, raw.Helper]) {
    setRoot(bad);
    assert.equal(loadValidatedStoragePaths(fx.cfg).ok, false);
  }
  const spec = {root: fx.aiRoot, cache: fx.cache, work: fx.work, runtime: fx.runtime, archives: fx.archives,
    helper: raw.Helper, ephemeralScratch: root};
  const policy = JSON.stringify({version: 1, hosts: {[fx.hostName]: spec}});
  fx.cfg.storagePolicyFile = path.join(fx.root, 'policy.json');
  fs.writeFileSync(fx.cfg.storagePolicyFile, policy);
  fx.cfg.storagePolicySha256 = createHash('sha256').update(policy).digest('hex');
  setRoot(root + '-other');
  const mismatch = loadValidatedStoragePaths(fx.cfg);
  assert.ok(!mismatch.ok && mismatch.reason === 'ephemeral_policy_mismatch');
  const custom = loadValidatedStoragePaths(fx.cfg, {allowCustomRoots: true});
  assert.ok(custom.ok && custom.paths.ephemeralScratch === root + '-other');
  setRoot(fx.cache);
  const overlap = loadValidatedStoragePaths(fx.cfg, {allowCustomRoots: true});
  assert.ok(!overlap.ok && overlap.reason === 'ephemeral_role_overlap');
  setRoot(root);
  const loaded = loadValidatedStoragePaths(fx.cfg);
  assert.ok(loaded.ok && loaded.mode === 'strict', JSON.stringify(loaded));
  assert.equal(fs.existsSync(root), false);
  const storage = loaded.paths;
  const before = renderStorageContextBlock(fx.cfg, chat, fx.spec, {minFreeBytes: 0});
  assert.deepEqual(resolveEffectiveEphemeralRoot(storage, {ensureDir: false, minFreeBytes: 0}), {root});
  assert.equal(fs.existsSync(root), false);
  assert.ok(before.includes(root));
  const readable = await collectHygieneDriftReportAsync(fx.cfg, {
    persistLog: false, includeVaultScan: false, userTempDir: fx.cache, cTempDir: fx.cache,
  });
  assert.equal(readable.storage.ok, true);
  assert.deepEqual(readable.ephemeralScratch, resolveEffectiveEphemeralRoot(storage, {ensureDir: false}));
  assert.notEqual(readable.ephemeralScratch?.fallbackReason, 'directory_unavailable');
  assert.equal(fs.existsSync(root), false);
  assert.equal(resolveEffectiveEphemeralRoot(storage, {minFreeBytes: 0}).root, root);
  assert.equal(renderStorageContextBlock(fx.cfg, chat, fx.spec, {minFreeBytes: 0}), before);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(resolveEffectiveEphemeralRoot(storage, {minFreeBytes: Number.MAX_SAFE_INTEGER}).fallbackReason, 'insufficient_space');
  const turn = allocateLaneRunTemp(fx.cfg, chat, fx.spec, {minFreeBytes: 0});
  assert.ok(turn.ok);
  assert.equal(turn.allocation.env.AI_EPHEMERAL_SCRATCH, root);
  for (const key of ['TEMP','TMP','AI_LANE_SCRATCH']) assert.ok(turn.allocation.env[key].startsWith(root + path.sep));
  assert.ok(turn.allocation.env.AI_PROJECT_CACHE.startsWith(fx.cache));
  assert.match(renderDynamicTurnStorageNote(fx.cfg, chat, {activeRun: turn.allocation}, fx.spec), /AI_EPHEMERAL_SCRATCH=/);
  closeLaneRunTemp(fx.cfg, turn.allocation);
  const actual = resolveEffectiveEphemeralRoot(storage).root;
  assert.equal(resolveWorkerPoolScratchBase(fx.cfg), path.join(actual, 'worker-pool'));
  assert.equal(resolveAuditScratchRoot(fx.cfg, 'audit'), path.join(actual, 'sidecar-audit', 'audit'));
  fx.cfg.workerPool = {enabled: true, useEphemeralScratch: false};
  assert.equal(resolveWorkerPoolScratchBase(fx.cfg), path.join(fx.cache, 'worker-pool'));
  fs.renameSync(root, root + '-old');
  fs.symlinkSync(fx.work, root, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(renderStorageContextBlock(fx.cfg, chat, fx.spec, {minFreeBytes: 0}), before);
  const drift = await collectHygieneDriftReportAsync(fx.cfg, {userTempDir: fx.cache, cTempDir: fx.cache});
  assert.ok(drift.storage.ok && drift.storage.mode === 'strict');
  assert.equal(drift.ephemeralScratch?.fallbackReason, 'unsafe_path');
  const fallback = allocateLaneRunTemp(fx.cfg, chat, fx.spec);
  assert.ok(fallback.ok);
  assert.equal(fallback.allocation.env.AI_EPHEMERAL_SCRATCH, fx.cache);
  assert.match(renderDynamicTurnStorageNote(fx.cfg, chat, {activeRun: fallback.allocation}, fx.spec), /fallbackReason=unsafe_path/);
  closeLaneRunTemp(fx.cfg, fallback.allocation);
  assert.deepEqual(fs.readdirSync(fx.work), []);
});

test('Ephemeral maintenance retires reset records, skips active and linked leaves, and expires only owned idle data', async t => {
  const {randomUUID} = await import('node:crypto');
  const {readDurableStorageIndexStrict} = await import('../src/storage-routing.ts');
  const {reconcileEphemeralScratch, trackChildScratch} = await import('../src/ephemeral-scratch.ts');
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, {recursive: true, force: true}));
  const root = path.join(fx.root, 'volatile');
  const raw = JSON.parse(fs.readFileSync(fx.storagePathsFile, 'utf8'));
  fs.writeFileSync(fx.storagePathsFile, JSON.stringify({...raw, EphemeralScratch: root}));
  const chat: any = {id: 'turn', project: fx.projectUuid, entity: fx.spec.entity, entityId: fx.spec.id, cwd: fx.orchVaultDir};
  const launch = () => {
    const run = allocateLaneRunTemp(fx.cfg, chat, fx.spec, {minFreeBytes: 0});
    assert.ok(run.ok);
    return run.allocation;
  };
  const closed = launch(), live = launch();
  const storage = closed.storage;
  closeLaneRunTemp(fx.cfg, closed);
  const id = randomUUID();
  const audit = path.join(root, 'sidecar-audit', id);
  const workerId = randomUUID();
  const worker = path.join(root, 'worker-pool', randomUUID().slice(0,12), workerId.slice(0,12));
  fs.mkdirSync(audit, {recursive: true});
  fs.mkdirSync(worker, {recursive: true});
  trackChildScratch(fx.cfg, chat, audit, id, 'sidecar-audit');
  trackChildScratch(fx.cfg, chat, worker, workerId, 'worker-pool');
  fs.mkdirSync(path.join(root, 'unowned'));
  fs.symlinkSync(fx.work, path.join(closed.runScratchDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage), 0);
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage, Date.now() + 90_000_000), 1);
  assert.ok(!fs.existsSync(closed.runTempDir));
  for (const leaf of [live.runTempDir, live.runScratchDir, closed.runScratchDir, audit, worker, path.join(root,'unowned')])
    assert.ok(fs.existsSync(leaf));
  fs.renameSync(root, root + '-old');
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage), 5);
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage), 0);
  const rows = Object.values(readDurableStorageIndexStrict(fx.cfg).allocations);
  assert.ok(rows.every(r => r.state === 'purged'));
  assert.equal(rows.filter(r => r.purgeReason === 'ephemeral_volume_reset').length, 5);
});

test('G180 read-only probes tolerate missing descendants and reject files or full volumes', async t => {
  const {resolveEffectiveEphemeralRoot} = await import('../src/storage-routing.ts');
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, {recursive: true, force: true}));
  const root = path.join(fx.root, 'transient', 'fresh');
  const roles = {cache: fx.cache, ephemeralScratch: root};
  const probe = (minFreeBytes: number) => resolveEffectiveEphemeralRoot(roles, {ensureDir: false, minFreeBytes});
  assert.deepEqual(probe(0), {root});
  assert.deepEqual(probe(Number.MAX_SAFE_INTEGER), {root: fx.cache, fallbackReason: 'insufficient_space'});
  assert.equal(fs.existsSync(path.dirname(root)), false);
  fs.mkdirSync(path.dirname(root));
  fs.writeFileSync(root, 'keep');
  assert.deepEqual(probe(0), {root: fx.cache, fallbackReason: 'directory_unavailable'});
  assert.equal(fs.readFileSync(root, 'utf8'), 'keep');
});

test('G180 task scratch honors the requested threshold and retries Cache on a late allocation error', t => {
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, {recursive: true, force: true}));
  const root = path.join(fx.root, 'volatile');
  const raw = JSON.parse(fs.readFileSync(fx.storagePathsFile, 'utf8'));
  fs.writeFileSync(fx.storagePathsFile, JSON.stringify({...raw, EphemeralScratch: root}));
  const chat = {id: 'task', project: fx.projectUuid, entity: fx.spec.entity, entityId: fx.spec.id, cwd: fx.orchVaultDir};
  const allocate = (taskId: string) => allocateTaskWorkDir(fx.cfg, chat, {taskId, topic: taskId}, fx.spec, {minFreeBytes: 0});
  const realStatfs = fs.statfsSync;
  const mock = t.mock.method(fs, 'statfsSync', (file: fs.PathLike, ...args: unknown[]) =>
    file === root ? {bsize: 4096, bavail: 1} : Reflect.apply(realStatfs, fs, [file, ...args]));
  const first = allocate('first');
  assert.ok(first.scratchDir.startsWith(root + path.sep));
  mock.mock.restore();
  // Simulate a writable volume whose per-project subdirectory cannot be created.
  fs.renameSync(root, root + '-old');
  fs.mkdirSync(root);
  const blocked = path.join(root, path.relative(root, first.scratchDir).split(path.sep)[0]);
  fs.writeFileSync(blocked, 'occupied');
  const second = allocate('second');
  assert.ok(second.scratchDir.startsWith(fx.cache + path.sep));
  assert.ok(second.workDir.startsWith(fx.work + path.sep));
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'occupied');
  assert.equal(JSON.parse(fs.readFileSync(path.join(second.scratchDir, 'workspace-meta.json'), 'utf8')).taskId, 'second');
});

test('G180 abandoned lanes require a manager snapshot, matching metadata, no live PID and an idle tree', async t => {
  const {reconcileEphemeralScratch, trackChildScratch} = await import('../src/ephemeral-scratch.ts');
  const {mutateDurableStorageIndex, readDurableStorageIndexStrict} = await import('../src/storage-routing.ts');
  const {randomUUID} = await import('node:crypto');
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, {recursive: true, force: true}));
  const root = path.join(fx.root, 'transient');
  const raw = JSON.parse(fs.readFileSync(fx.storagePathsFile, 'utf8'));
  fs.writeFileSync(fx.storagePathsFile, JSON.stringify({...raw, EphemeralScratch: root}));
  const chat: any = {id: 'task', project: fx.projectUuid, entity: fx.spec.entity, entityId: fx.spec.id, cwd: fx.orchVaultDir};
  function launch() {
    const run = allocateLaneRunTemp(fx.cfg, chat, fx.spec, {minFreeBytes: 0});
    assert.ok(run.ok);
    return run.allocation;
  }
  const gone = launch(), uncertain = launch(), live = launch(), child = launch(), mismatch = launch();
  const storage = gone.storage;
  closeLaneRunTemp(fx.cfg, uncertain, 'uncertain_reconcile');
  mutateDurableStorageIndex(fx.cfg, idx => { idx.allocations[child.allocationId].childPid = process.pid; });
  fs.writeFileSync(mismatch.metaPath, JSON.stringify({allocationId: 'other', state: 'active'}));
  const later = Date.now() + 90_000_000;
  fs.writeFileSync(path.join(mismatch.runScratchDir, 'recent'), 'keep');
  fs.utimesSync(path.join(mismatch.runScratchDir, 'recent'), later / 1000, later / 1000);
  const {LaneRuntime} = await import('../src/lane-runtime.ts');
  const lanes = new LaneRuntime();
  const agent = {laneRunAllocation: live} as any;
  lanes.setStartingAgent(chat.id, agent);
  assert.ok(lanes.activeStorageRunIds().has(live.runId));
  lanes.promoteStartedAgent(chat.id, agent);
  const protectedRuns = lanes.activeStorageRunIds();
  assert.ok(protectedRuns.has(live.runId));
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage, later), 0);
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage, Date.now(), protectedRuns), 0);
  const batch = path.join(root, 'worker-pool', randomUUID().slice(0,12));
  const id = randomUUID();
  const dir = path.join(batch, id.slice(0,12));
  fs.mkdirSync(dir, {recursive: true});
  const worktreePath = path.join(dir, 'wt');
  const targetRealPath = path.join(fx.root, 'dependencies');
  fs.mkdirSync(worktreePath);
  fs.mkdirSync(targetRealPath);
  fs.writeFileSync(path.join(targetRealPath, 'marker'), 'keep');
  const mounted = path.join(worktreePath, 'deps');
  fs.symlinkSync(targetRealPath, mounted, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(dir, 'worktree-links.json'), JSON.stringify({
    version: 1, worktreePath, links: [{relPath: 'deps', targetRealPath}],
  }));
  trackChildScratch(fx.cfg, chat, dir, id, 'worker-pool')();
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage, Date.now(), protectedRuns), 0);
  assert.ok(fs.lstatSync(mounted).isSymbolicLink());
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage, later, protectedRuns), 5);
  assert.equal(fs.readFileSync(path.join(targetRealPath, 'marker'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(batch), false);
  const rows = readDurableStorageIndexStrict(fx.cfg).allocations;
  for (const run of [gone, uncertain]) {
    assert.equal(rows[run.allocationId].purgeReason, 'ephemeral_expired');
    assert.equal(rows[run.scratchAllocationId].state, 'purged');
    assert.ok(!fs.existsSync(run.runTempDir) && !fs.existsSync(run.runScratchDir));
  }
  for (const run of [live, child, mismatch]) {
    assert.ok(fs.existsSync(run.runTempDir) && fs.existsSync(run.runScratchDir));
  }
  assert.equal(reconcileEphemeralScratch(fx.cfg, storage, later, protectedRuns), 0);
});
