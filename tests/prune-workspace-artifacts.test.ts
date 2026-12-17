import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PRUNE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'Prune-WorkspaceArtifacts.ps1');

const sha256File = (filePath: string) =>
  createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

function findPython(): string {
  return process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

function setMtimeDaysAgo(targetPath: string, daysAgo: number): void {
  const ts = new Date(Date.now() - daysAgo * 86_400_000);
  fs.utimesSync(targetPath, ts, ts);
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function createMinimalSqlite(
  dbPath: string,
  options: {
    omitConversations?: boolean;
    omitAttachments?: boolean;
    omitWorkspaceWork?: boolean;
    corruptConversationJson?: boolean;
    emptyConversationJson?: boolean;
    arrayConversationJson?: boolean;
    corruptNativeRootsJson?: boolean;
    harnessMetaWithoutTable?: boolean;
    corruptHnsSchema?: boolean;
    nativeRoots?: Record<string, string>;
    nativeSources?: Array<{id: string; rootId: string; relativePath: string}>;
    protectedConversationPath?: string;
    protectedAttachmentPath?: string;
    protectedWorkPath?: string;
    protectedArchivePath?: string;
    protectedAuditWorkdir?: string;
    protectedColdStorePath?: string;
  } = {},
): void {
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  const db = new DatabaseSync(dbPath);
  try {
    if (!options.omitConversations) {
      db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, data TEXT)');
      if (options.corruptConversationJson) {
        db.prepare('INSERT INTO conversations (id, data) VALUES (?, ?)').run('bad', '{not-json');
      } else if (options.emptyConversationJson) {
        db.prepare('INSERT INTO conversations (id, data) VALUES (?, ?)').run('empty', '');
      } else if (options.arrayConversationJson) {
        db.prepare('INSERT INTO conversations (id, data) VALUES (?, ?)').run('arr', '["not-an-object"]');
      } else if (options.protectedConversationPath) {
        db.prepare('INSERT INTO conversations (id, data) VALUES (?, ?)').run(
          'c1',
          JSON.stringify({cwd: options.protectedConversationPath}),
        );
      }
    }
    if (!options.omitAttachments) {
      db.exec('CREATE TABLE attachments (id TEXT PRIMARY KEY, data TEXT)');
      if (options.protectedAttachmentPath) {
        db.prepare('INSERT INTO attachments (id, data) VALUES (?, ?)').run(
          'att1',
          JSON.stringify({path: options.protectedAttachmentPath}),
        );
      }
    }
    if (!options.omitWorkspaceWork) {
      db.exec('CREATE TABLE workspace_work (id TEXT PRIMARY KEY, data TEXT)');
      if (options.protectedWorkPath) {
        db.prepare('INSERT INTO workspace_work (id, data) VALUES (?, ?)').run(
          'w1',
          JSON.stringify({ref: options.protectedWorkPath}),
        );
      }
    }
    if (options.harnessMetaWithoutTable) {
      db.exec('CREATE TABLE harness_store_meta (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO harness_store_meta VALUES (?, ?)').run(
        'native_source_roots',
        JSON.stringify({version: 1, approvedRoots: {}}),
      );
    } else if (options.corruptHnsSchema) {
      db.exec('CREATE TABLE harness_store_meta (key TEXT PRIMARY KEY, value TEXT)');
      db.exec('CREATE TABLE harness_native_sources (id TEXT PRIMARY KEY, broken_col TEXT)');
    } else if (options.corruptNativeRootsJson) {
      db.exec('CREATE TABLE harness_store_meta (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO harness_store_meta VALUES (?, ?)').run('native_source_roots', '{"version":999}');
      db.exec('CREATE TABLE harness_native_sources (id TEXT PRIMARY KEY, data TEXT)');
    } else {
      db.exec('CREATE TABLE harness_store_meta (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO harness_store_meta VALUES (?, ?)').run(
        'native_source_roots',
        JSON.stringify({version: 1, approvedRoots: options.nativeRoots ?? {}}),
      );
      db.exec('CREATE TABLE harness_native_sources (id TEXT PRIMARY KEY, data TEXT)');
      for (const ns of options.nativeSources ?? []) {
        db.prepare('INSERT INTO harness_native_sources (id, data) VALUES (?, ?)').run(
          ns.id,
          JSON.stringify({id: ns.id, rootId: ns.rootId, relativePath: ns.relativePath}),
        );
      }
    }
    db.exec('CREATE TABLE history_native_archives (archive_id TEXT PRIMARY KEY, file TEXT)');
    if (options.protectedArchivePath) {
      db.prepare('INSERT INTO history_native_archives (archive_id, file) VALUES (?, ?)').run(
        'a1',
        options.protectedArchivePath,
      );
    }
    db.exec('CREATE TABLE audit_runs (id TEXT PRIMARY KEY, workdir TEXT)');
    if (options.protectedAuditWorkdir) {
      db.prepare('INSERT INTO audit_runs (id, workdir) VALUES (?, ?)').run('aud1', options.protectedAuditWorkdir);
    }
    db.exec('CREATE TABLE storage_cold_store (id TEXT PRIMARY KEY, database_path TEXT)');
    if (options.protectedColdStorePath) {
      db.prepare('INSERT INTO storage_cold_store (id, database_path) VALUES (?, ?)').run(
        'cs1',
        options.protectedColdStorePath,
      );
    }
  } finally {
    db.close();
  }
}

function createGenerationChain(
  runtimeDir: string,
  generations: Array<{
    generation: string;
    recoveryControllerDir?: string;
    sourceScriptsDir?: string;
    anchors?: string[];
    taskShas?: Partial<Record<'manager' | 'web' | 'backup' | 'recovery', string>>;
  }>,
): void {
  const genRoot = path.join(runtimeDir, 'task-generations');
  const bindingsDir = path.join(genRoot, 'bindings');
  fs.mkdirSync(bindingsDir, {recursive: true});
  let prevSha = '';
  generations.forEach((entry, idx) => {
    const seq = idx + 1;
    const rcDir = entry.recoveryControllerDir;
    if (rcDir && entry.sourceScriptsDir) {
      fs.mkdirSync(rcDir, {recursive: true});
      writeJson(path.join(rcDir, 'controller.json'), {
        sourceScripts: entry.sourceScriptsDir,
      });
    }
    const manifestPath = path.join(genRoot, entry.generation, 'manifest.json');
    const makeTaskRef = (role: 'manager' | 'web' | 'backup' | 'recovery') => ({
      Name: `Agent Workspace ${role} ${entry.generation}`,
      Role: role,
      Exists: true,
      Sha256: entry.taskShas?.[role] ?? `sha-${entry.generation}-${role}`,
      Disabled: role === 'recovery',
    });
    const manifest = {
      Version: 2,
      Generation: entry.generation,
      Installed: true,
      RecoveryController: rcDir ?? null,
      Tasks: {
        manager: makeTaskRef('manager'),
        web: makeTaskRef('web'),
        backup: makeTaskRef('backup'),
        recovery: makeTaskRef('recovery'),
      },
      Anchors: (entry.anchors ?? []).map((name) => ({Name: name, Role: 'manager'})),
    };
    writeJson(manifestPath, manifest);
    const bindingPath = path.join(bindingsDir, `${String(seq).padStart(8, '0')}.json`);
    writeJson(bindingPath, {
      Version: 1,
      Sequence: seq,
      Parent: prevSha,
      Generation: entry.generation,
      ManifestSha256: sha256File(manifestPath),
    });
    prevSha = sha256File(bindingPath);
  });
}

async function runPrune(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{stdout: string; stderr: string; json?: any; code: number}> {
  try {
    const {stdout, stderr} = await execFileAsync(
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-File', PRUNE_SCRIPT, ...args],
      {
        env: {...process.env, ...extraEnv},
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const jsonStart = stdout.indexOf('{');
    const parsed = jsonStart >= 0 ? JSON.parse(stdout.slice(jsonStart)) : undefined;
    return {stdout, stderr, json: parsed, code: 0};
  } catch (err: any) {
    return {
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message ?? ''),
      code: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

test(
  'Prune-WorkspaceArtifacts (G164-01..05): protects plain-path SQLite refs, nested markers/containers, Work, web-only .building/fresh, uncommitted/tampered tasks, and prunes only eligible legacy items',
  {skip: process.platform !== 'win32'},
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-prune-p0-'));
    try {
      const cacheDir = path.join(root, 'cache');
      const workDir = path.join(root, 'work');
      const runtimeDir = path.join(root, 'state');
      const releasesDir = path.join(root, 'releases');
      const dbPath = path.join(root, 'data', 'workspace.sqlite');
      const externalTarget = path.join(root, 'external-junction-target');

      for (const d of [cacheDir, workDir, runtimeDir, releasesDir, externalTarget]) {
        fs.mkdirSync(d, {recursive: true});
      }
      fs.writeFileSync(path.join(externalTarget, 'precious.txt'), 'do-not-delete', 'utf8');

      // Releases: rel1 (protected via sourceScripts), rel2 (cold -> prune), rel3 & rel4 (newest 2 -> keep),
      // webOnlyBuilding (old + .building -> keep), webOnlyFresh (recent <24h -> keep), webOnlyOld (5d old, no .building -> prune)
      const rel1 = path.join(releasesDir, 'cohavero-g161-20261201-aaaa11111111');
      const rel2 = path.join(releasesDir, 'cohavero-g162-20261202-bbbb22222222');
      const rel3 = path.join(releasesDir, 'cohavero-g163-20261203-cccc33333333');
      const rel4 = path.join(releasesDir, 'cohavero-g164-20261204-dddd44444444');
      for (const [idx, r] of [rel1, rel2, rel3, rel4].entries()) {
        fs.mkdirSync(path.join(r, 'scripts'), {recursive: true});
        fs.mkdirSync(path.join(r, 'web'), {recursive: true});
        fs.writeFileSync(path.join(r, 'web', 'index.html'), `rel-${idx + 1}`, 'utf8');
        writeJson(path.join(r, 'release-manifest.json'), {
          version: '1.12.0',
          generation: path.basename(r),
          commit: `sha${idx + 1}`,
          builtAt: '2026-12-01T00:00:00Z',
        });
        setMtimeDaysAgo(r, 20 - idx * 3);
      }

      const webOnlyBuilding = path.join(releasesDir, 'web-only-20261201-aaaa-ui');
      fs.mkdirSync(path.join(webOnlyBuilding, 'web'), {recursive: true});
      fs.writeFileSync(path.join(webOnlyBuilding, '.building'), '2026-12-01T00:00:00Z', 'utf8');
      setMtimeDaysAgo(path.join(webOnlyBuilding, '.building'), 10);
      setMtimeDaysAgo(webOnlyBuilding, 10);

      const webOnlyFresh = path.join(releasesDir, 'web-only-20261213-bbbb-ui');
      fs.mkdirSync(path.join(webOnlyFresh, 'web'), {recursive: true});
      fs.writeFileSync(path.join(webOnlyFresh, 'web', 'index.html'), 'fresh', 'utf8');

      const webOnlyOld = path.join(releasesDir, 'web-only-20261205-cccc-ui');
      fs.mkdirSync(path.join(webOnlyOld, 'web'), {recursive: true});
      fs.writeFileSync(path.join(webOnlyOld, 'web', 'index.html'), 'old', 'utf8');
      setMtimeDaysAgo(path.join(webOnlyOld, 'web', 'index.html'), 5);
      setMtimeDaysAgo(path.join(webOnlyOld, 'web'), 5);
      setMtimeDaysAgo(webOnlyOld, 5);

      // Generation chain: g161 (committed obsolete), g162 (kept by KeepReleases=2 + anchor), g163 (active)
      createGenerationChain(runtimeDir, [
        {
          generation: 'cohavero-g161-20261201-aaaa11111111',
          taskShas: {
            manager: 'sha-g161-manager-expected',
            web: 'sha-g161-web-expected',
            backup: 'sha-g161-backup-expected',
            recovery: 'sha-g161-recovery-expected',
          },
        },
        {
          generation: 'cohavero-g162-20261202-bbbb22222222',
          recoveryControllerDir: path.join(runtimeDir, 'controllers', 'g162'),
          sourceScriptsDir: path.join(rel1, 'scripts'),
        },
        {
          generation: 'cohavero-g163-20261203-cccc33333333',
          anchors: ['Agent Workspace manager cohavero-g162-20261202-bbbb22222222'],
        },
      ]);

      // G164-04: Uncommitted/aborted generation directory NOT in bindings (has manifest.json + unknown.json)
      const uncommittedDir = path.join(runtimeDir, 'task-generations', 'cohavero-g999-20261213-ffff99999999');
      writeJson(path.join(uncommittedDir, 'manifest.json'), {
        Version: 2,
        Generation: 'cohavero-g999-20261213-ffff99999999',
        Installed: true,
        Tasks: {
          manager: {
            Name: 'Agent Workspace manager cohavero-g999-20261213-ffff99999999',
            Role: 'manager',
            Sha256: 'sha-g999',
          },
        },
      });
      writeJson(path.join(uncommittedDir, 'unknown.json'), {State: 'unknown', ReplayAllowed: false});

      // --- Cache fixtures ---
      // Managed top-level containers
      for (const name of ['_tmp', '_scratch', '_runs', '_quarantine', '_custom']) {
        const d = path.join(cacheDir, name);
        fs.mkdirSync(d, {recursive: true});
        const f = path.join(d, 'data.txt');
        fs.writeFileSync(f, 'managed', 'utf8');
        setMtimeDaysAgo(f, 30);
        setMtimeDaysAgo(d, 30);
      }

      // G164-02: Old cache dir with NESTED workspace-meta.json & NESTED _scratch container
      const nestedMetaParent = path.join(cacheDir, 'old-nested-meta-parent');
      const nestedMetaSub = path.join(nestedMetaParent, 'deep', 'sub');
      fs.mkdirSync(nestedMetaSub, {recursive: true});
      const nestedMetaFile = path.join(nestedMetaSub, 'workspace-meta.json');
      writeJson(nestedMetaFile, {version: 1, state: 'active'});
      setMtimeDaysAgo(nestedMetaFile, 30);
      setMtimeDaysAgo(nestedMetaSub, 30);
      setMtimeDaysAgo(nestedMetaParent, 30);

      const nestedScratchParent = path.join(cacheDir, 'old-nested-scratch-parent');
      const nestedScratchSub = path.join(nestedScratchParent, 'deep', '_scratch');
      fs.mkdirSync(nestedScratchSub, {recursive: true});
      fs.writeFileSync(path.join(nestedScratchSub, 'work.tmp'), 'managed', 'utf8');
      setMtimeDaysAgo(path.join(nestedScratchSub, 'work.tmp'), 30);
      setMtimeDaysAgo(nestedScratchSub, 30);
      setMtimeDaysAgo(nestedScratchParent, 30);

      // G164-01: Plain Windows path refs in history_native_archives.file, audit_runs.workdir, storage_cold_store.database_path
      const archiveRefDir = path.join(cacheDir, 'plain-path-archive-ref');
      fs.mkdirSync(archiveRefDir, {recursive: true});
      const archiveRefFile = path.join(archiveRefDir, 'native.jsonl.zst');
      fs.writeFileSync(archiveRefFile, 'archive', 'utf8');
      setMtimeDaysAgo(archiveRefFile, 30);
      setMtimeDaysAgo(archiveRefDir, 30);

      const auditWorkdirRef = path.join(cacheDir, 'plain-path-audit-workdir');
      fs.mkdirSync(auditWorkdirRef, {recursive: true});
      fs.writeFileSync(path.join(auditWorkdirRef, 'diff.txt'), 'audit', 'utf8');
      setMtimeDaysAgo(path.join(auditWorkdirRef, 'diff.txt'), 30);
      setMtimeDaysAgo(auditWorkdirRef, 30);

      const coldStoreDir = path.join(cacheDir, 'plain-path-cold-store');
      fs.mkdirSync(coldStoreDir, {recursive: true});
      const coldStoreFile = path.join(coldStoreDir, 'cold.sqlite');
      fs.writeFileSync(coldStoreFile, 'sqlite', 'utf8');
      setMtimeDaysAgo(coldStoreFile, 30);
      setMtimeDaysAgo(coldStoreDir, 30);

      const convRefDir = path.join(cacheDir, 'json-path-conv-ref');
      fs.mkdirSync(convRefDir, {recursive: true});
      const convRefFile = path.join(convRefDir, 'ref.json');
      fs.writeFileSync(convRefFile, '{}', 'utf8');
      setMtimeDaysAgo(convRefFile, 30);
      setMtimeDaysAgo(convRefDir, 30);

      // Runtime cache + fresh + nested-fresh + junction
      for (const name of ['tsx-A', 'native-reading', 'node-compile-cache', 'claude', 'backup-restore']) {
        const d = path.join(cacheDir, name);
        fs.mkdirSync(d, {recursive: true});
        setMtimeDaysAgo(d, 30);
      }
      const freshTmp = path.join(cacheDir, '.tmpFreshLive');
      fs.mkdirSync(freshTmp, {recursive: true});

      const cacheWithJunction = path.join(cacheDir, 'old-with-junction');
      fs.mkdirSync(cacheWithJunction, {recursive: true});
      fs.symlinkSync(externalTarget, path.join(cacheWithJunction, 'link-out'), 'junction');
      setMtimeDaysAgo(cacheWithJunction, 30);

      // Genuinely stale unmanaged legacy cache dir -> SHOULD be pruned!
      const staleCacheDir = path.join(cacheDir, 'stale-legacy-test-dir');
      fs.mkdirSync(staleCacheDir, {recursive: true});
      fs.writeFileSync(path.join(staleCacheDir, 'old.txt'), 'old-junk', 'utf8');
      setMtimeDaysAgo(path.join(staleCacheDir, 'old.txt'), 15);
      setMtimeDaysAgo(staleCacheDir, 15);

      // Work fixtures (ALL preserved!)
      const workLegacy = path.join(workDir, '2026-11-10-Unmarked-Legacy');
      fs.mkdirSync(workLegacy, {recursive: true});
      fs.writeFileSync(path.join(workLegacy, 'report.md'), 'legacy', 'utf8');
      setMtimeDaysAgo(path.join(workLegacy, 'report.md'), 30);
      setMtimeDaysAgo(workLegacy, 30);

      createMinimalSqlite(dbPath, {
        protectedConversationPath: convRefFile,
        protectedArchivePath: archiveRefFile,
        protectedAuditWorkdir: auditWorkdirRef,
        protectedColdStorePath: coldStoreFile,
      });

      const cfgPath = path.join(root, 'config.json');
      writeJson(cfgPath, {
        python: findPython(),
        databasePath: dbPath,
        work: workDir,
        cache: cacheDir,
        runtime: runtimeDir,
        assets: path.join(rel4, 'web'),
      });

      // Scheduled tasks fixture
      const tasksFixturePath = path.join(root, 'tasks-fixture.json');
      const removedTasksOutPath = path.join(root, 'removed-tasks.json');
      writeJson(tasksFixturePath, [
        {TaskPath: '\\', TaskName: 'Agent Workspace manager cohavero-g163-20261203-cccc33333333', State: 'Running', Sha256: 'x'},
        {TaskPath: '\\', TaskName: 'Agent Workspace manager cohavero-g162-20261202-bbbb22222222', State: 'Ready', Sha256: 'x'},
        // Obsolete committed g161 manager with EXACT matching SHA -> ONLY pruned task!
        {TaskPath: '\\', TaskName: 'Agent Workspace manager cohavero-g161-20261201-aaaa11111111', State: 'Ready', Sha256: 'sha-g161-manager-expected'},
        // Obsolete committed g161 backup whose SHA was edited by owner -> MUST keep!
        {TaskPath: '\\', TaskName: 'Agent Workspace backup cohavero-g161-20261201-aaaa11111111', State: 'Ready', Sha256: 'sha-modified-by-owner'},
        // Obsolete committed g161 recovery with OwnerMismatch -> MUST keep!
        {TaskPath: '\\', TaskName: 'Agent Workspace recovery cohavero-g161-20261201-aaaa11111111', State: 'Disabled', Sha256: 'sha-g161-recovery-expected', OwnerMismatch: true},
        // Obsolete committed g161 web but Running -> MUST keep!
        {TaskPath: '\\', TaskName: 'Agent Workspace web cohavero-g161-20261201-aaaa11111111', State: 'Running', Sha256: 'sha-g161-web-expected'},
        // Uncommitted g999 manifest task -> MUST keep!
        {TaskPath: '\\', TaskName: 'Agent Workspace manager cohavero-g999-20261213-ffff99999999', State: 'Ready', Sha256: 'sha-g999'},
        // Non-root task with same g161 name -> MUST keep!
        {TaskPath: '\\Cohavero-Lanes\\Cohavero\\Advisor\\', TaskName: 'Agent Workspace manager cohavero-g161-20261201-aaaa11111111', State: 'Ready', Sha256: 'sha-g161-manager-expected'},
      ]);

      const res = await runPrune(
        ['-Config', cfgPath, '-Repo', '', '-KeepReleases', '2', '-KeepWorkDays', '7', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply'],
        {AW_TEST_PRUNE_TASKS_JSON: tasksFixturePath, AW_TEST_PRUNE_REMOVED_TASKS_JSON: removedTasksOutPath},
      );

      assert.equal(res.code, 0, `Prune failed: ${res.stderr}\n${res.stdout}`);
      assert.deepEqual(res.json.Errors, []);

      // Verify G164-01 plain-path SQLite refs + JSON ref survived!
      for (const p of [archiveRefDir, auditWorkdirRef, coldStoreDir, convRefDir]) {
        assert.ok(fs.existsSync(p), `SQLite-protected path must survive: ${p}`);
      }
      // Verify G164-02 nested workspace-meta.json & nested _scratch survived!
      assert.ok(fs.existsSync(nestedMetaParent), 'Nested workspace-meta.json must protect parent dir');
      assert.ok(fs.existsSync(nestedScratchParent), 'Nested _scratch must protect parent dir');
      // Verify stale legacy cache dir was pruned
      assert.ok(!fs.existsSync(staleCacheDir));
      // Verify Work survived
      assert.ok(fs.existsSync(workLegacy));
      // Verify G164-05 releases: webOnlyBuilding & webOnlyFresh survived, rel2 & webOnlyOld pruned
      assert.ok(fs.existsSync(rel1));
      assert.ok(!fs.existsSync(rel2));
      assert.ok(fs.existsSync(rel3));
      assert.ok(fs.existsSync(rel4));
      assert.ok(fs.existsSync(webOnlyBuilding), '.building web-only release must survive');
      assert.ok(fs.existsSync(webOnlyFresh), 'fresh <24h web-only release must survive');
      assert.ok(!fs.existsSync(webOnlyOld), 'old completed web-only release should be pruned');

      // Verify G164-04 tasks: ONLY the 1 committed, matching-SHA, matching-owner, non-Running root task was removed
      assert.equal(res.json.RemovedTasks, 1);
      const removedTasks = JSON.parse(fs.readFileSync(removedTasksOutPath, 'utf8'));
      assert.deepEqual(removedTasks, [
        {TaskPath: '\\', TaskName: 'Agent Workspace manager cohavero-g161-20261201-aaaa11111111'},
      ]);
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  },
);

test(
  'Prune-WorkspaceArtifacts (G164-03, G164-05, G164-06): fails closed on root junctions, overlapping Cache/Work, incomplete DB schema, corrupt JSON, and skips releases when task-installation.lock is held',
  {skip: process.platform !== 'win32'},
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-prune-failclosed-'));
    try {
      const cacheDir = path.join(root, 'cache');
      const workDir = path.join(root, 'work');
      const runtimeDir = path.join(root, 'state');
      const releasesDir = path.join(root, 'releases');
      const relA = path.join(releasesDir, 'cohavero-g162-20261201-aaaa11111111');
      const relB = path.join(releasesDir, 'cohavero-g163-20261202-bbbb22222222');
      const relC = path.join(releasesDir, 'cohavero-g164-20261203-cccc33333333');
      for (const d of [cacheDir, workDir, runtimeDir, path.join(relA, 'web'), path.join(relB, 'web'), path.join(relC, 'web')]) {
        fs.mkdirSync(d, {recursive: true});
      }
      for (const r of [relA, relB, relC]) {
        fs.writeFileSync(path.join(r, 'web', 'index.html'), 'ok', 'utf8');
        writeJson(path.join(r, 'release-manifest.json'), {version: '1.12.0', generation: path.basename(r), builtAt: '2026-12-01T00:00:00Z'});
      }
      setMtimeDaysAgo(relA, 20);
      setMtimeDaysAgo(relB, 10);
      setMtimeDaysAgo(relC, 2);

      const victim = path.join(cacheDir, 'old-victim');
      fs.mkdirSync(victim, {recursive: true});
      setMtimeDaysAgo(victim, 30);

      const validDb = path.join(root, 'data', 'valid.sqlite');
      createMinimalSqlite(validDb);

      // 1. G164-06: Missing attachments table -> fail-closed
      const dbNoAtt = path.join(root, 'data', 'no-att.sqlite');
      createMinimalSqlite(dbNoAtt, {omitAttachments: true});
      const cfgNoAtt = path.join(root, 'cfg-noatt.json');
      writeJson(cfgNoAtt, {python: findPython(), databasePath: dbNoAtt, work: workDir, cache: cacheDir, runtime: runtimeDir, assets: path.join(relC, 'dist')});
      const rNoAtt = await runPrune(['-Config', cfgNoAtt, '-Repo', '', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply']);
      assert.notEqual(rNoAtt.code, 0);
      assert.ok(fs.existsSync(victim));

      // 2. G164-06: harness_store_meta without harness_native_sources -> fail-closed
      const dbPartialHns = path.join(root, 'data', 'partial-hns.sqlite');
      createMinimalSqlite(dbPartialHns, {harnessMetaWithoutTable: true});
      const cfgPartialHns = path.join(root, 'cfg-hns.json');
      writeJson(cfgPartialHns, {python: findPython(), databasePath: dbPartialHns, work: workDir, cache: cacheDir, runtime: runtimeDir, assets: path.join(relC, 'dist')});
      const rPartialHns = await runPrune(['-Config', cfgPartialHns, '-Repo', '', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply']);
      assert.notEqual(rPartialHns.code, 0);
      assert.ok(fs.existsSync(victim));

      // 3. G164-06: Corrupt JSON in conversations.data -> fail-closed
      const dbBadJson = path.join(root, 'data', 'bad-json.sqlite');
      createMinimalSqlite(dbBadJson, {corruptConversationJson: true});
      const cfgBadJson = path.join(root, 'cfg-badjson.json');
      writeJson(cfgBadJson, {python: findPython(), databasePath: dbBadJson, work: workDir, cache: cacheDir, runtime: runtimeDir, assets: path.join(relC, 'dist')});
      const rBadJson = await runPrune(['-Config', cfgBadJson, '-Repo', '', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply']);
      assert.notEqual(rBadJson.code, 0);
      assert.ok(fs.existsSync(victim));

      // 4. G164-03: Cache == Work (overlapping roots) -> fail-closed
      const cfgOverlap = path.join(root, 'cfg-overlap.json');
      writeJson(cfgOverlap, {python: findPython(), databasePath: validDb, work: workDir, cache: workDir, runtime: runtimeDir, assets: path.join(relC, 'dist')});
      const rOverlap = await runPrune(['-Config', cfgOverlap, '-Repo', '', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply']);
      assert.notEqual(rOverlap.code, 0);

      // 5. G164-03: Junction on Cache root itself AND junction on ancestor of Cache -> both fail-closed!
      const linkedCache = path.join(root, 'linked-cache');
      fs.symlinkSync(cacheDir, linkedCache, 'junction');
      const cfgLinkedCache = path.join(root, 'cfg-linked-cache.json');
      writeJson(cfgLinkedCache, {python: findPython(), databasePath: validDb, work: workDir, cache: linkedCache, runtime: runtimeDir, assets: path.join(relC, 'dist')});
      const rLinkedCache = await runPrune(['-Config', cfgLinkedCache, '-Repo', '', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply']);
      assert.notEqual(rLinkedCache.code, 0);
      assert.ok(fs.existsSync(victim));

      const linkedAncestor = path.join(root, 'linked-ancestor');
      const realAncTarget = path.join(root, 'real-anc-target');
      fs.mkdirSync(path.join(realAncTarget, 'cache'), {recursive: true});
      fs.symlinkSync(realAncTarget, linkedAncestor, 'junction');
      const cfgLinkedAnc = path.join(root, 'cfg-linked-anc.json');
      writeJson(cfgLinkedAnc, {python: findPython(), databasePath: validDb, work: workDir, cache: path.join(linkedAncestor, 'cache'), runtime: runtimeDir, assets: path.join(relC, 'dist')});
      const rLinkedAnc = await runPrune(['-Config', cfgLinkedAnc, '-Repo', '', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply']);
      assert.notEqual(rLinkedAnc.code, 0);
      assert.ok(fs.existsSync(victim));

      // 6. G164-05: Concurrent task-installation.lock held -> releases are skipped cleanly without deleting relA!
      const lockPath = path.join(runtimeDir, 'task-installation.lock');
      const holder = spawn('pwsh', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$fs = [IO.File]::Open('${lockPath.replace(/'/g, "''")}', [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); Write-Output 'LOCKED'; Start-Sleep -Seconds 15; $fs.Dispose()`,
      ], {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('lock holder timed out')), 5000);
          holder.stdout.on('data', (chunk) => {
            if (String(chunk).includes('LOCKED')) {
              clearTimeout(timer);
              resolve();
            }
          });
        });
        const cfgLocked = path.join(root, 'cfg-locked.json');
        writeJson(cfgLocked, {python: findPython(), databasePath: validDb, work: workDir, cache: cacheDir, runtime: runtimeDir, assets: path.join(relC, 'web')});
        const rLocked = await runPrune(['-Config', cfgLocked, '-Repo', '', '-KeepReleases', '2', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply']);
        assert.equal(rLocked.code, 0, rLocked.stderr);
        assert.equal(rLocked.json.InstallLockSkipped, true);
        assert.ok(fs.existsSync(relA), 'Cold release must be skipped while task-installation.lock is held');
      } finally {
        const closed = new Promise<void>((resolve) => holder.once('close', () => resolve()));
        holder.kill();
        await closed;
      }
      fs.unlinkSync(linkedCache);
      fs.unlinkSync(linkedAncestor);
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  },
);

test(
  'Prune-WorkspaceArtifacts (G164-R2-01, R2-02, R2-03, R2-04, R2-06): blocks CodexHygiene -Apply without userRoot, protects starter sibling repos & COMPACT-INCOMPLETE, preserves punctuation paths & literal %VAR% names, and enforces strict JSON/native_source_roots',
  {skip: process.platform !== 'win32'},
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-prune-r2-'));
    try {
      const cacheDir = path.join(root, 'cache');
      const workDir = path.join(root, 'work');
      const runtimeDir = path.join(root, 'state');
      const workspaceRepos = path.join(root, 'repos');
      const myRepoDist = path.join(workspaceRepos, 'Cohavero', 'dist');
      const siblingRepo = path.join(workspaceRepos, 'OtherUserRepo');
      const releasesDir = path.join(root, 'releases');
      for (const d of [cacheDir, workDir, runtimeDir, myRepoDist, siblingRepo, releasesDir]) {
        fs.mkdirSync(d, {recursive: true});
      }
      fs.writeFileSync(path.join(myRepoDist, 'index.html'), 'starter', 'utf8');
      fs.writeFileSync(path.join(siblingRepo, 'README.md'), 'do-not-delete-sibling-repo', 'utf8');
      setMtimeDaysAgo(siblingRepo, 30);

      // G164-R2-02: Starter config (assets = <repo>\dist) MUST NEVER delete sibling repos!
      const dbStarter = path.join(root, 'data', 'starter.sqlite');
      createMinimalSqlite(dbStarter);
      const cfgStarter = path.join(root, 'cfg-starter.json');
      writeJson(cfgStarter, {
        python: findPython(),
        databasePath: dbStarter,
        work: workDir,
        cache: cacheDir,
        runtime: runtimeDir,
        assets: myRepoDist,
      });
      const rStarter = await runPrune([
        '-Config', cfgStarter, '-Repo', '', '-KeepReleases', '1', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply',
      ]);
      assert.equal(rStarter.code, 0, rStarter.stderr);
      assert.ok(fs.existsSync(siblingRepo), 'Starter config must NEVER prune sibling repository!');

      // G164-R2-02: Inside real releasesRoot, unconfirmed folder AND COMPACT-INCOMPLETE.json must survive!
      const relActive = path.join(releasesDir, '1.12.0-active');
      const relIncomplete = path.join(releasesDir, '1.12.0-building-compact');
      const relForeign = path.join(releasesDir, 'unconfirmed-custom-dir');
      for (const d of [path.join(relActive, 'web'), path.join(relIncomplete, 'web'), relForeign]) {
        fs.mkdirSync(d, {recursive: true});
      }
      fs.writeFileSync(path.join(relActive, 'web', 'index.html'), 'active', 'utf8');
      writeJson(path.join(relActive, 'release-manifest.json'), {version: '1.12.0', generation: 'g-active', builtAt: '2026-12-12T00:00:00Z'});
      writeJson(path.join(relIncomplete, 'release-manifest.json'), {version: '1.12.0', generation: 'g-inc', builtAt: '2026-12-01T00:00:00Z'});
      writeJson(path.join(relIncomplete, 'COMPACT-INCOMPLETE.json'), {startedAt: '2026-12-01T00:00:00Z'});
      fs.writeFileSync(path.join(relForeign, 'notes.txt'), 'not-a-release', 'utf8');
      setMtimeDaysAgo(relIncomplete, 30);
      setMtimeDaysAgo(relForeign, 30);

      // G164-R2-03: Valid Windows names ending with ), ], ,, ; protected by SQLite + native_source_roots!
      const parenDir = path.join(cacheDir, 'Report (1)');
      const bracketDir = path.join(cacheDir, 'Export [final]');
      const commaDir = path.join(cacheDir, 'Notes,');
      const semiDir = path.join(cacheDir, 'Archive;');
      const hnsRootDir = path.join(cacheDir, 'HnsRoot');
      const hnsRelFile = path.join(hnsRootDir, 'sub', 'session.jsonl');
      for (const d of [parenDir, bracketDir, commaDir, semiDir, path.dirname(hnsRelFile)]) {
        fs.mkdirSync(d, {recursive: true});
      }
      fs.writeFileSync(path.join(parenDir, 'p.txt'), 'keep', 'utf8');
      fs.writeFileSync(path.join(bracketDir, 'b.txt'), 'keep', 'utf8');
      fs.writeFileSync(path.join(commaDir, 'c.txt'), 'keep', 'utf8');
      fs.writeFileSync(path.join(semiDir, 's.txt'), 'keep', 'utf8');
      fs.writeFileSync(hnsRelFile, '{}\n', 'utf8');
      for (const d of [parenDir, bracketDir, commaDir, semiDir, hnsRootDir]) {
        setMtimeDaysAgo(d, 30);
      }

      // G164-R2-04: Directory whose name contains %AW_PRUNE_REDIRECT% must be deleted literally without touching redirect target!
      const redirectProtected = path.join(cacheDir, 'protected-redirect-target');
      fs.mkdirSync(redirectProtected, {recursive: true});
      fs.writeFileSync(path.join(redirectProtected, 'precious.txt'), 'must-survive', 'utf8');
      const percentDir = path.join(cacheDir, '%AW_PRUNE_REDIRECT%');
      fs.mkdirSync(percentDir, {recursive: true});
      fs.writeFileSync(path.join(percentDir, 'junk.txt'), 'delete-me-literally', 'utf8');
      setMtimeDaysAgo(path.join(percentDir, 'junk.txt'), 30);
      setMtimeDaysAgo(percentDir, 30);

      const dbRich = path.join(root, 'data', 'rich.sqlite');
      createMinimalSqlite(dbRich, {
        protectedAuditWorkdir: parenDir,
        protectedArchivePath: path.join(bracketDir, 'b.txt'),
        protectedConversationPath: commaDir,
        protectedWorkPath: semiDir,
        nativeRoots: {r1: hnsRootDir},
        nativeSources: [{id: 'hns-1', rootId: 'r1', relativePath: path.join('sub', 'session.jsonl')}],
      });

      const cfgRich = path.join(root, 'cfg-rich.json');
      writeJson(cfgRich, {
        python: findPython(),
        databasePath: dbRich,
        work: workDir,
        cache: cacheDir,
        runtime: runtimeDir,
        assets: path.join(relActive, 'web'),
      });

      // Run with -SkipCodexHygiene so we test R2-02/R2-03/R2-04 cleanly first
      const rRich = await runPrune(
        ['-Config', cfgRich, '-Repo', '', '-KeepReleases', '1', '-KeepWorkDays', '7', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply'],
        {AW_PRUNE_REDIRECT: 'protected-redirect-target'},
      );
      assert.equal(rRich.code, 0, `${rRich.stderr}\n${rRich.stdout}`);
      assert.deepEqual(rRich.json.Errors, []);
      assert.ok(fs.existsSync(relIncomplete), 'COMPACT-INCOMPLETE release must survive');
      assert.ok(fs.existsSync(relForeign), 'Unconfirmed directory inside releasesRoot must survive');
      for (const p of [parenDir, bracketDir, commaDir, semiDir, hnsRootDir]) {
        assert.ok(fs.existsSync(p), `Punctuation/native_source_roots protected dir must survive: ${p}`);
      }
      assert.ok(!fs.existsSync(percentDir), 'Literal %AW_PRUNE_REDIRECT% stale cache dir should be deleted');
      assert.ok(fs.existsSync(path.join(redirectProtected, 'precious.txt')), 'Protected sibling target must NEVER be deleted via cmd.exe env expansion');

      // G164-R2-01: Running Prune -Apply WITHOUT userRoot (and without -SkipCodexHygiene) MUST refuse Codex hygiene!
      const rNoUserRoot = await runPrune([
        '-Config', cfgRich, '-Repo', '', '-KeepReleases', '1', '-SkipTasks', '-SkipBackupRetention', '-Apply',
      ]);
      assert.equal(rNoUserRoot.code, 0, rNoUserRoot.stderr);
      assert.ok(
        rNoUserRoot.json.Errors.some((e: string) => /userRoot/i.test(e)),
        `Expected explicit userRoot refusal error, got: ${JSON.stringify(rNoUserRoot.json.Errors)}`,
      );
      assert.equal(rNoUserRoot.json.CodexHygiene, null);

      // G164-R2-06: Empty JSON, array JSON, and corrupt native_source_roots MUST all fail closed!
      for (const [label, opts] of [
        ['empty-json', {emptyConversationJson: true}],
        ['array-json', {arrayConversationJson: true}],
        ['bad-nsr', {corruptNativeRootsJson: true}],
      ] as const) {
        const dbBad = path.join(root, 'data', `${label}.sqlite`);
        createMinimalSqlite(dbBad, opts);
        const cfgBad = path.join(root, `cfg-${label}.json`);
        writeJson(cfgBad, {
          python: findPython(),
          databasePath: dbBad,
          work: workDir,
          cache: cacheDir,
          runtime: runtimeDir,
          assets: path.join(relActive, 'web'),
        });
        const rBad = await runPrune([
          '-Config', cfgBad, '-Repo', '', '-SkipTasks', '-SkipBackupRetention', '-SkipCodexHygiene', '-Apply',
        ]);
        assert.notEqual(rBad.code, 0, `Expected fail-closed exit for ${label}`);
      }
    } finally {
      fs.rmSync(root, {recursive: true, force: true});
    }
  },
);
