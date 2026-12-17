import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {allocateLaneRunTemp, isStrictStorageConfigured, loadValidatedStoragePaths, renderStorageContextBlock, resolveLaneStorageProfile} from '../src/storage-routing.ts';
import {readDocument, readDocumentImage} from '../src/document-reader.ts';
import {createAgentPool, createBeforeTurnGuard} from '../src/manager-agent-pool.ts';
import {ClaudeAgent, ClaudeTurnNotSubmitted} from '../src/claude-sdk.ts';
import {CodexTurnNotSubmitted} from '../src/codex-speed.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {
  eligibilityDecision,
  eligibilityDecisionV2,
  validLaneEligibility,
  validLaneEligibilityAny,
  validLaneEligibilityV2,
  workEligibility,
  workEligibilityV2,
  type LaneEligibilityCode,
} from '../src/lane-availability.ts';
import {parseEligibility, sameWorkInspection, workInspectionEligibility} from '../ui/connection.ts';
import {translateLaneEligibility} from '../ui/i18n/server-messages.ts';
import {buildEntityBootstrap} from '../src/entity-session.ts';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {insertWorkRow} from '../src/workflow/mail-store.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {readConfig, type Config} from '../src/config.ts';

function createTestConfig(root: string): Config {
  return {
    runtime: path.join(root, 'state'),
    databasePath: path.join(root, 'data', 'workspace.sqlite'),
    logsPath: path.join(root, 'logs'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'vault'),
    kit: path.resolve('scripts'),
    userRoot: path.join(root, 'home'),
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    powershell: 'pwsh',
    python: process.platform === 'win32' ? 'python' : 'python3',
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: path.resolve('dist'),
    testMode: true,
    taskProxyToken: 'stage1-token',
  };
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeTempDir(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

function invokeInternal(ctx: any, method: string, routePath: string, bodyObj: any = {}) {
  const raw = JSON.stringify(bodyObj);
  const req: any = {
    method,
    _body: bodyObj,
    headers: {
      'content-type': 'application/json',
      'x-aw-task-token': ctx.cfg.taskProxyToken || '',
    },
    socket: {remoteAddress: '127.0.0.1'},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(raw, 'utf8');
    },
  };
  let status = 0;
  let body = '';
  const res: any = {
    setHeader() {},
    writeHead(code: number) {
      status = code;
    },
    end(chunk?: any) {
      if (chunk) body += String(chunk);
    },
  };
  const url = new URL(`http://127.0.0.1:47831${routePath}`);
  const parts = url.pathname.split('/').filter(Boolean);
  return handleManagerInternalRoute(req, res, url, parts, ctx).then(() => ({
    status,
    json: body ? JSON.parse(body) : null,
  }));
}

function makeStrictFixture(root: string, hostName = 'SYNTH-HOST-A', opts: {requireSeparateArchivesVolume?: boolean} = {}) {
  const vaultRoot = path.join(root, 'Vault');
  const projects = path.join(vaultRoot, 'Projects');
  const aiRoot = path.join(root, 'Managed');
  const work = path.join(aiRoot, 'Work');
  const appWork = path.join(work, 'Cohavero');
  const cache = path.join(aiRoot, 'Cache');
  const runtime = path.join(aiRoot, 'Runtime');
  const archives = path.join(aiRoot, 'Archives');
  const tools = path.join(aiRoot, 'Tools');
  const state = path.join(root, 'InstanceState');
  for (const d of [projects, appWork, cache, runtime, archives, tools, state]) {
    fs.mkdirSync(d, {recursive: true});
  }
  const helper = path.join(tools, 'workspace-helper.ps1');
  fs.writeFileSync(helper, '# synthetic helper\n', 'utf8');

  const sysEntityId = randomUUID();
  const projId = randomUUID();
  const policyFile = path.join(root, 'storage-policy.json');
  const pathsFile = path.join(aiRoot, 'storage-paths.json');
  const trustFile = path.join(state, 'storage-policy-trust.json');

  const policyDoc = {
    version: 1,
    directive: 'POLICY-STAGE1',
    hosts: {
      [hostName]: {
        root: aiRoot,
        work,
        cache,
        runtime,
        archives,
        helper,
        ...(opts.requireSeparateArchivesVolume ? {requireSeparateArchivesVolume: true} : {}),
      },
    },
    canonicalProjectKeys: {
      [projId]: 'AlphaCanonical',
    },
    entityProfiles: [
      {
        entityId: sysEntityId,
        projectId: projId,
        entityName: 'OpsLane',
        tier: 'system',
        allowPermanentScheduledTasks: false,
        scopeNote: 'Pinned system host operations',
      },
    ],
  };
  fs.writeFileSync(policyFile, JSON.stringify(policyDoc, null, 2), 'utf8');
  const policySha = sha256File(policyFile);

  fs.writeFileSync(
    pathsFile,
    JSON.stringify(
      {
        Version: 1,
        Directive: 'POLICY-STAGE1',
        HostName: hostName,
        Knowledge: vaultRoot,
        Root: aiRoot,
        Work: work,
        Cache: cache,
        Runtime: runtime,
        Archives: archives,
        Helper: helper,
        ArchivesDelivery: 'local',
      },
      null,
      2,
    ),
    'utf8',
  );

  fs.writeFileSync(
    trustFile,
    JSON.stringify(
      {
        version: 1,
        mode: 'strict',
        policyPath: policyFile,
        policySha256: policySha,
        pathsPath: pathsFile,
      },
      null,
      2,
    ),
    'utf8',
  );

  const cfg: Config = {
    ...createTestConfig(root),
    testMode: false,
    projects,
    work: appWork,
    cache,
    runtime: state,
    storagePolicyMode: 'strict',
    storagePolicyFile: policyFile,
    storagePolicySha256: policySha,
    storagePathsFile: pathsFile,
  };

  return {
    cfg,
    hostName,
    vaultRoot,
    projects,
    aiRoot,
    work,
    appWork,
    cache,
    runtime,
    archives,
    helper,
    policyFile,
    policySha,
    pathsFile,
    trustFile,
    sysEntityId,
    projId,
  };
}

test('Stage 1 P1-3: portable mode stays strictly inside instance roots with Knowledge = cfg.projects and zero parent discovery', () => {
  const root = makeTempDir('stage1-portable-');
  try {
    // Place an unrelated storage-paths.json in a parent directory to verify portable mode ignores it
    const parentPaths = path.join(root, 'storage-paths.json');
    fs.writeFileSync(parentPaths, JSON.stringify({Version: 1, HostName: os.hostname().toUpperCase()}), 'utf8');

    const inst = path.join(root, 'instance');
    const vault = path.join(inst, 'vault');
    const work = path.join(inst, 'work');
    const cache = path.join(inst, 'cache');
    const state = path.join(inst, 'state');
    const archives = path.join(inst, 'archives');
    for (const d of [vault, work, cache, state, archives]) fs.mkdirSync(d, {recursive: true});

    const cfg: Config = {
      ...createTestConfig(inst),
      testMode: false,
      projects: vault,
      work,
      cache,
      runtime: state,
      archivesPath: archives,
    };

    const res = loadValidatedStoragePaths(cfg);
    assert.equal(res.ok, true);
    if (!res.ok) throw new Error('expected portable ok');
    assert.equal(res.mode, 'portable');
    assert.equal(path.resolve(res.paths.knowledge), path.resolve(vault));
    assert.notEqual(path.resolve(res.paths.knowledge), path.resolve(inst));
    assert.equal(path.resolve(res.paths.work), path.resolve(work));
    assert.equal(path.resolve(res.paths.archives), path.resolve(archives));
    assert.equal(res.paths.directive, null);
    assert.equal(res.paths.policy, null);

    const projDir = path.join(vault, 'Sample');
    fs.mkdirSync(path.join(projDir, 'Entities'), {recursive: true});
    const charter = path.join(projDir, 'Entities', 'Worker.md');
    fs.writeFileSync(charter, '---\nentity: Worker\n---\n', 'utf8');
    const block = renderStorageContextBlock(
      cfg,
      {project: 'Sample', entity: 'Worker', entityId: randomUUID(), cwd: projDir},
      {id: randomUUID(), project: 'Sample', entity: 'Worker', charter, cwd: projDir},
    );
    assert.match(block, /mode="portable"/);
    assert.doesNotMatch(block, /directive="/);
    assert.doesNotMatch(block, /[\u2013\u2014]/);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 1 P1-3: strict mode validates trust SHA-256, fails closed without portable fallback, checks separate files and separate archives volume', () => {
  const root = makeTempDir('stage1-strict-');
  try {
    const fx = makeStrictFixture(root, 'SYNTH-HOST-A');

    // 1. Valid strict setup succeeds and honors pinned entityId profile
    const okRes = loadValidatedStoragePaths(fx.cfg, {hostNameOverride: fx.hostName});
    assert.equal(okRes.ok, true);
    if (!okRes.ok) throw new Error('expected strict ok');
    assert.equal(okRes.mode, 'strict');
    assert.equal(okRes.paths.directive, 'POLICY-STAGE1');
    assert.equal(okRes.paths.policySha256, fx.policySha);
    assert.equal(
      resolveLaneStorageProfile('OpsLane', {
        entityId: fx.sysEntityId,
        projectId: fx.projId,
        policy: okRes.paths.policy,
      }).tier,
      'system',
    );
    assert.equal(
      resolveLaneStorageProfile('OpsLane', {
        entityId: randomUUID(),
        projectId: fx.projId,
        policy: okRes.paths.policy,
      }).tier,
      'standard',
    );

    // 2. Policy SHA-256 tamper fails closed in strict mode (never portable)
    const origPolicy = fs.readFileSync(fx.policyFile, 'utf8');
    fs.writeFileSync(fx.policyFile, origPolicy + '\n', 'utf8');
    const tamperRes = loadValidatedStoragePaths(fx.cfg, {hostNameOverride: fx.hostName});
    assert.equal(tamperRes.ok, false);
    if (!tamperRes.ok) {
      assert.equal(tamperRes.mode, 'strict');
      assert.equal(tamperRes.strictFailed, true);
      assert.equal(tamperRes.reason, 'policy_sha256_mismatch');
    }
    fs.writeFileSync(fx.policyFile, origPolicy, 'utf8');

    // 3. Missing policy file fails closed in strict mode (never portable)
    fs.unlinkSync(fx.policyFile);
    const missingPolRes = loadValidatedStoragePaths(fx.cfg, {hostNameOverride: fx.hostName});
    assert.equal(missingPolRes.ok, false);
    if (!missingPolRes.ok) {
      assert.equal(missingPolRes.mode, 'strict');
      assert.equal(missingPolRes.strictFailed, true);
      assert.equal(missingPolRes.reason, 'policy_unavailable');
    }
    fs.writeFileSync(fx.policyFile, origPolicy, 'utf8');

    // 4. Attempting to set storagePolicyMode=portable while trust record exists fails closed
    const conflictRes = loadValidatedStoragePaths(
      {...fx.cfg, storagePolicyMode: 'portable'},
      {hostNameOverride: fx.hostName},
    );
    assert.equal(conflictRes.ok, false);
    if (!conflictRes.ok) {
      assert.equal(conflictRes.strictFailed, true);
      assert.equal(conflictRes.reason, 'policy_mode_conflict');
    }

    // 5. storagePolicyFile === storagePathsFile is rejected (tested with a clean runtime without trust override)
    const noTrustRuntime = path.join(root, 'no-trust-state');
    fs.mkdirSync(noTrustRuntime, {recursive: true});
    const sameFileRes = loadValidatedStoragePaths(
      {...fx.cfg, runtime: noTrustRuntime, storagePathsFile: fx.policyFile},
      {hostNameOverride: fx.hostName},
    );
    assert.equal(sameFileRes.ok, false);
    if (!sameFileRes.ok) {
      assert.equal(sameFileRes.strictFailed, true);
      assert.equal(sameFileRes.reason, 'policy_and_paths_must_differ');
    }

    // 6. restorePendingEnvironmentConfirm blocks managed storage until explicitly confirmed
    const pendingConfirm = loadValidatedStoragePaths(
      {...fx.cfg, restorePendingEnvironmentConfirm: true},
      {hostNameOverride: fx.hostName},
    );
    assert.equal(pendingConfirm.ok, false);
    if (!pendingConfirm.ok) {
      assert.equal(pendingConfirm.strictFailed, true);
      assert.equal(pendingConfirm.reason, 'restore_environment_unconfirmed');
    }

    // 7. requireSeparateArchivesVolume rejects Archives on the same physical volume as Root
    const root2 = path.join(root, 'sep-vol');
    const fxSep = makeStrictFixture(root2, 'SYNTH-HOST-SEP', {requireSeparateArchivesVolume: true});
    const sameVolRes = loadValidatedStoragePaths(fxSep.cfg, {hostNameOverride: fxSep.hostName});
    assert.equal(sameVolRes.ok, false);
    if (!sameVolRes.ok) {
      assert.equal(sameVolRes.strictFailed, true);
      assert.equal(sameVolRes.reason, 'archives_separate_volume_required');
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 1 P1-4: publish_result blocks sibling data/state escape in portable mode, blocks config/policy/DB/profiles, and fails closed on broken strict policy', async () => {
  const root = makeTempDir('stage1-publish-');
  const inst = path.join(root, 'instance');
  const dataDir = path.join(inst, 'data');
  const stateDir = path.join(inst, 'state');
  const logsDir = path.join(inst, 'logs');
  const workDir = path.join(inst, 'work');
  const cacheDir = path.join(inst, 'cache');
  const vaultDir = path.join(inst, 'vault');
  const userHome = path.join(root, 'home');
  const codexDir = path.join(userHome, '.codex');
  for (const d of [dataDir, stateDir, logsDir, workDir, cacheDir, vaultDir, codexDir]) {
    fs.mkdirSync(d, {recursive: true});
  }

  // Create a project deliberately named "data" to verify sibling inference cannot expose <instance>/data
  const projectDataDir = path.join(vaultDir, 'data');
  fs.mkdirSync(path.join(projectDataDir, 'Entities'), {recursive: true});
  const charter = path.join(projectDataDir, 'Entities', 'Worker.md');
  fs.writeFileSync(charter, `---\nentity: Worker\nworkdir: ${projectDataDir}\n---\n`, 'utf8');

  const dbPath = path.join(dataDir, 'workspace.sqlite');
  const cfgPath = path.join(inst, 'config.json');
  const stateSecret = path.join(stateDir, 'token.txt');
  const logFile = path.join(logsDir, 'manager.log');
  const codexAuth = path.join(codexDir, 'auth.json');
  const allowedDeliverable = path.join(workDir, 'data', 'report.md');
  fs.mkdirSync(path.dirname(allowedDeliverable), {recursive: true});
  fs.writeFileSync(cfgPath, '{"taskProxyToken":"secret"}', 'utf8');
  fs.writeFileSync(stateSecret, 'state-secret', 'utf8');
  fs.writeFileSync(logFile, 'log-line', 'utf8');
  fs.writeFileSync(codexAuth, '{"token":"x"}', 'utf8');
  fs.writeFileSync(allowedDeliverable, '# Deliverable\n', 'utf8');

  const cfg: Config = {
    ...createTestConfig(inst),
    testMode: false,
    runtime: stateDir,
    databasePath: dbPath,
    logsPath: logsDir,
    work: workDir,
    cache: cacheDir,
    projects: vaultDir,
    userRoot: userHome,
    taskProxyToken: 'stage1-token',
  };

  const store = new Store(dbPath);
  const mail = new WorkspaceMail(store);
  mail.sync([{project: 'data', entity: 'Worker', title: 'Worker', charter, cwd: projectDataDir, engines: {}} as any]);
  const ownerTasks = new OwnerTasks(store, mail);
  const conv = store.create({
    project: 'data',
    entity: 'Worker',
    title: 'Worker',
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5',
    effort: 'medium',
    cwd: projectDataDir,
  });
  const {message: input} = store.enqueue(conv.id, 'msg-stage1-pub', 'Generate report', []);
  store.patchMessage(input.id, {status: 'accepted', nativeTurnId: 'turn-1'});
  ownerTasks.bind(conv.id, input.id);
  store.update(conv.id, {
    status: 'running',
    nativeId: 'sess-1',
    executionBinding: {
      engine: 'codex',
      profile: '.codex',
      nativeSessionId: 'sess-1',
      executionHostId: null,
      pendingInputId: null,
    } as any,
    currentExecution: {
      version: 1,
      conversationId: conv.id,
      nativeSessionId: 'sess-1',
      inputId: input.id,
      turnId: 'turn-1',
      phase: 'running',
      startStatus: 'confirmed',
    } as any,
  });

  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks,
    body: async (req: any) => req._body ?? {},
  });
  try {
    // 1. Forbidden paths must all be rejected with 403
    for (const forbidden of [dbPath, stateSecret, logFile, cfgPath, codexAuth]) {
      await assert.rejects(
        () => invokeInternal(ctx, 'POST', `/internal/conversations/${conv.id}/publish_result`, {path: forbidden}),
        (err: any) => err?.status === 403,
        `Expected 403 for ${forbidden}`,
      );
    }

    // 2. Valid deliverable inside cfg.work succeeds
    const okRes = await invokeInternal(ctx, 'POST', `/internal/conversations/${conv.id}/publish_result`, {
      path: allowedDeliverable,
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json?.name, 'report.md');

    // 3. Broken strict policy fails closed with 403 even for a file inside cfg.work
    ctx.cfg.storagePolicyMode = 'strict';
    ctx.cfg.storagePolicyFile = path.join(root, 'missing-policy.json');
    await assert.rejects(
      () => invokeInternal(ctx, 'POST', `/internal/conversations/${conv.id}/publish_result`, {path: allowedDeliverable}),
      (err: any) => err?.status === 403 && /Storage policy validation failed/.test(String(err?.message || '')),
    );
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 1 P1-3: restore.py uses config allowlist, strips live policy/native sources, and marks restorePendingEnvironmentConfirm', async () => {
  const root = makeTempDir('stage1-restore-');
  const srcRoot = path.join(root, 'src-inst');
  const dst = path.join(root, 'restored');
  for (const d of ['data', 'state', 'work', 'cache', 'logs', 'vault', 'home']) {
    fs.mkdirSync(path.join(srcRoot, d), {recursive: true});
  }
  fs.mkdirSync(dst, {recursive: true});

  const srcCfg: Config = {
    ...createTestConfig(srcRoot),
    localHostId: 'synth-live-host',
    storagePolicyMode: 'strict',
    storagePolicyFile: 'X:\\Private\\storage-policy.json',
    storagePolicySha256: 'a'.repeat(64),
    storagePathsFile: 'X:\\Private\\storage-paths.json',
    backupNativeSources: [{hostId: 'remote', installationId: 'i1', engine: 'codex', profile: '.codex', root: '\\\\Remote\\C$\\x'}],
    legacyApplicationReceipts: {ownerAccount: 'HOST\\User', remoteProofFile: 'proof.json'},
    ownerLanguage: 'en',
  };
  const srcStore = new Store(srcCfg.databasePath!);
  try {
    const exported = await exportBackup(srcCfg, srcStore);
    try {
      const zipPath = path.join(root, 'sample-backup.zip');
      const pyScript = `
import sys, pathlib, zipfile, json
sys.path.insert(0, sys.argv[1])
from restore import restore_archive
src = pathlib.Path(sys.argv[2])
zpath = pathlib.Path(sys.argv[3])
dst = pathlib.Path(sys.argv[4])
with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as zf:
    for f in src.rglob('*'):
        if f.is_file():
            zf.write(f, f.relative_to(src).as_posix())
restore_archive(zpath, dst)
`;
      const pythonExe = process.platform === 'win32' ? 'python' : 'python3';
      execFileSync(
        pythonExe,
        ['-c', pyScript, path.resolve('scripts'), exported.root, zipPath, dst],
        {encoding: 'utf8'},
      );
      const receipt = JSON.parse(fs.readFileSync(path.join(dst, 'restore-receipt.json'), 'utf8'));
      assert.equal(receipt.strictPolicyRebindRequired, true);
      assert.equal(receipt.sourceStoragePolicyStripped, true);

      const restoredCfg = JSON.parse(fs.readFileSync(path.join(dst, 'runtime', 'config.json'), 'utf8'));
      assert.equal(restoredCfg.storagePolicyMode, 'strict');
      assert.equal(restoredCfg.restorePendingEnvironmentConfirm, true);
      assert.equal(restoredCfg.storagePolicyFile, undefined);
      assert.equal(restoredCfg.storagePathsFile, undefined);
      assert.equal(restoredCfg.storagePolicySha256, undefined);
      assert.equal(restoredCfg.backupNativeSources, undefined);
      assert.equal(restoredCfg.legacyApplicationReceipts, undefined);
      assert.equal(restoredCfg.ownerLanguage, 'en');
      assert.ok(restoredCfg.work.startsWith(dst));
      assert.ok(restoredCfg.runtime.startsWith(dst));

      // Restored strict config must fail closed rather than silently dropping to portable
      const loaded = loadValidatedStoragePaths({...createTestConfig(dst), ...restoredCfg, testMode: false});
      assert.equal(loaded.ok, false);
      if (!loaded.ok) {
        assert.equal(loaded.strictFailed, true);
        assert.equal(loaded.reason, 'restore_environment_unconfirmed');
      }
    } finally {
      fs.rmSync(exported.root, {recursive: true, force: true});
    }
  } finally {
    srcStore.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 1 P2-1: buildEntityBootstrap uses neutral English by default and honors optional ownerLanguage without long dashes', () => {
  const root = makeTempDir('stage1-lang-');
  try {
    const cfg = createTestConfig(root);
    const spec = {
      id: randomUUID(),
      project: 'Demo',
      entity: 'Builder',
      charter: path.join(cfg.projects, 'Demo', 'Entities', 'Builder.md'),
      cwd: root,
    } as any;

    const neutral = buildEntityBootstrap(cfg, spec, 'codex', '.codex');
    assert.match(neutral, /Reply in the owner language\./);
    assert.doesNotMatch(neutral, /\p{Script=Cyrillic}/u);
    assert.doesNotMatch(neutral, /[\u2013\u2014]/);

    const withRu = buildEntityBootstrap({...cfg, ownerLanguage: 'ru'}, spec, 'codex', '.codex');
    assert.match(withRu, /The owner communicates in Russian\./);
    assert.doesNotMatch(withRu, /\p{Script=Cyrillic}/u);

    const withCustom = buildEntityBootstrap({...cfg, ownerLanguage: 'Japanese'}, spec, 'codex', '.codex');
    assert.match(withCustom, /The owner communicates in Japanese\./);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Stage 1 P1-1: LaneEligibility v2 validates native English contract, detail/detailKey, sameWorkInspection, and dual v1/v2 parsing without mutating v1', () => {
  const codes: LaneEligibilityCode[] = [
    'READY', 'OWNER_LANE_STOP', 'OWNER_PROJECT_STOP', 'LEGACY_PAUSE_UNKNOWN', 'LEGACY_PROJECT_PAUSE_UNKNOWN',
    'SESSION_RELEASED', 'MODEL_CHANGED', 'TASK_AUTOCONTINUE_DISABLED', 'BUSY', 'RESULT_UNKNOWN', 'APPLICATION_UNKNOWN',
    'APPLICATION_WAIT', 'QUOTA_WAIT', 'AUTH_REQUIRED', 'HOST_UNAVAILABLE', 'LEASE_BUSY', 'OWNER_RESPONSE_REQUIRED',
    'TASK_BLOCKED', 'DISPATCHER_STOPPED', 'REGISTRY_ERROR', 'REVISION_CHANGED', 'AVAILABILITY_UNKNOWN',
  ];

  for (const code of codes) {
    const v2 = eligibilityDecisionV2(code, 'rev-1');
    assert.equal(v2.version, 2);
    assert.equal(validLaneEligibilityV2(v2), true);
    assert.equal(validLaneEligibilityAny(v2), true);
    assert.equal(validLaneEligibility(v2), true);
    assert.doesNotMatch(JSON.stringify(v2), /\p{Script=Cyrillic}|[\u2013\u2014]/u);
    assert.deepEqual(parseEligibility(JSON.parse(JSON.stringify(v2))), v2);

    // Mutating title/reason/version fails validation
    assert.equal(validLaneEligibilityV2({...v2, title: 'Tampered'}), false);
    assert.equal(validLaneEligibilityV2({...v2, version: 1}), false);
    assert.equal(validLaneEligibilityV2({...v2, detailKey: null, detailParams: {a: 1}}), false);

    // Post-validation localization works cleanly in en
    const localized = translateLaneEligibility(v2, 'en');
    assert.ok(localized);
    assert.equal(localized.title, v2.title);
    assert.equal(localized.reason, v2.reason);
  }

  // Detail and typed detailKey separation
  const d1 = eligibilityDecisionV2('RESULT_UNKNOWN', 'rev-2', {detail: 'receipt mismatch', detailKey: 'command.STOPPED'});
  const d2 = eligibilityDecisionV2('RESULT_UNKNOWN', 'rev-2', {detail: 'different detail', detailKey: 'command.STOPPED'});
  const w1 = workEligibilityV2(d1, {id: 'work-1', conversationId: 'chat-1', updatedAt: 42}, {id: 'chat-1', nativeId: 'nat-1'});
  const w2 = workEligibilityV2(d2, {id: 'work-1', conversationId: 'chat-1', updatedAt: 42}, {id: 'chat-1', nativeId: 'nat-1'});
  assert.equal(validLaneEligibilityV2(w1), true);
  assert.equal(w1.action.label, 'View launch blockers');

  const wi1 = workInspectionEligibility(w1);
  const wi2 = workInspectionEligibility(w2);
  assert.ok(wi1 && wi2);
  assert.equal(sameWorkInspection(wi1, wi1), true);
  assert.equal(sameWorkInspection(wi1, wi2), false, 'Detail change must invalidate work inspection match');

  // Same-work inspection rejects different detail or workId
  const otherWork = workEligibility(
    eligibilityDecision('RESULT_UNKNOWN', 'rev-2'),
    {id: 'work-2', conversationId: 'chat-1', updatedAt: 42},
    {id: 'chat-1', nativeId: 'nat-1'},
  );
  const wiOther = workInspectionEligibility(otherWork);
  assert.ok(wiOther);
  assert.equal(sameWorkInspection(wiOther, wi1), false);

  // Translating detailKey uses server catalog cleanly without prefix slicing
  const locWithKey = translateLaneEligibility(d1, 'en');
  assert.ok(locWithKey);
  assert.match(locWithKey.reason, /Execution has been stopped\./);
});

test('Audit R1-01/R1-02/R1-03: strict policy failure blocks all 3 engines, beforeTurn guard, and document previews; missing SHA-256 fails closed', async () => {
  const root = makeTempDir('audit-r1-strict-');
  try {
    const fx = makeStrictFixture(root, 'SYNTH-R1-HOST');

    // R1-03: strict mode without pinned SHA-256 (no trust file, no storagePolicySha256) fails closed
    const noTrustState = path.join(root, 'state-no-trust');
    fs.mkdirSync(noTrustState, {recursive: true});
    const noShaCfg: Config = {
      ...fx.cfg,
      runtime: noTrustState,
      storagePolicySha256: undefined,
    };
    const noShaRes = loadValidatedStoragePaths(noShaCfg, {hostNameOverride: fx.hostName});
    assert.equal(noShaRes.ok, false);
    if (!noShaRes.ok) {
      assert.equal(noShaRes.strictFailed, true);
      assert.equal(noShaRes.reason, 'strict_policy_sha_missing');
    }

    // Prepare a real project document and PNG image inside cfg.projects to verify R1-02 fail-closed
    const projDir = path.join(fx.cfg.projects, 'Sample');
    fs.mkdirSync(projDir, {recursive: true});
    const noteFile = path.join(projDir, 'note.md');
    const pngFile = path.join(projDir, 'pixel.png');
    fs.writeFileSync(noteFile, '# Note\n', 'utf8');
    // Minimal valid 1x1 PNG header/body
    fs.writeFileSync(
      pngFile,
      Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      ),
    );

    // R1-02: missing policy and restorePendingEnvironmentConfirm BOTH fail closed in readDocument AND readDocumentImage
    const brokenPolicyCfg: Config = {
      ...fx.cfg,
      runtime: noTrustState,
      storagePolicyFile: path.join(root, 'missing-policy.json'),
    };
    const pendingConfirmCfg: Config = {
      ...fx.cfg,
      restorePendingEnvironmentConfirm: true,
    };
    for (const badCfg of [brokenPolicyCfg, pendingConfirmCfg]) {
      assert.throws(
        () => readDocument(badCfg, noteFile, 'Sample'),
        (err: any) => err?.status === 503 && err?.code === 'DOCUMENT_LINK_UNAVAILABLE',
      );
      assert.throws(
        () => readDocumentImage(badCfg, pngFile, 'Sample'),
        (err: any) => err?.status === 503 && err?.code === 'DOCUMENT_LINK_UNAVAILABLE',
      );
    }

    // R1-01: allocateLaneRunTemp preserves strictFailed; all 3 engines (codex/gemini/claude) fail closed in agent pool + beforeTurn + ClaudeAgent.send
    const tamperedPolicyCfg: Config = {
      ...fx.cfg,
      runtime: noTrustState,
      storagePolicySha256: '0'.repeat(64),
    };
    const routedMissing = allocateLaneRunTemp(brokenPolicyCfg, {
      id: 'c-1',
      project: 'Sample',
      entity: 'Worker',
      entityId: fx.sysEntityId,
      cwd: projDir,
    });
    assert.equal(routedMissing.ok, false);
    if (!routedMissing.ok) assert.equal(routedMissing.strictFailed, true);

    const dbPath = path.join(root, 'strict-pool.sqlite');
    const store = new Store(dbPath);
    const mail = new WorkspaceMail(store);
    try {
      for (const badCfg of [brokenPolicyCfg, tamperedPolicyCfg]) {
        const ctx = createTestManagerContext({cfg: badCfg, store, workspaceMail: mail});
        const pool = createAgentPool(ctx);
        for (const engine of ['codex', 'gemini', 'claude'] as const) {
          const conv = store.create({
            project: 'Sample',
            entity: '',
            title: `Strict-${engine}`,
            engine,
            profile: engine === 'codex' ? '.codex' : engine === 'gemini' ? '.gemini' : '.claude',
            cwd: projDir,
          });
          await assert.rejects(
            () => pool.ensureAgent(conv.id),
            (err: any) => err?.status === 503 && err?.code === 'STRICT_STORAGE_POLICY_FAILED',
          );
          const guard = createBeforeTurnGuard(ctx, conv.id, {} as any);
          assert.throws(
            () => guard({threadId: 't-1'}),
            (err: any) => err?.status === 503 && err?.code === 'STRICT_STORAGE_POLICY_FAILED',
          );
        }
      }

      // Direct ClaudeAgent per-query strict failure gate (queryFn must never be called)
      let queryCalled = false;
      const claude = new ClaudeAgent(brokenPolicyCfg, (() => {
        queryCalled = true;
        throw new Error('queryFn must not be invoked on strict policy failure');
      }) as any);
      const claudeConv = {
        id: 'c-claude',
        project: 'Sample',
        entity: '',
        engine: 'claude',
        profile: '.claude',
        nativeId: 'sess-claude-1',
        newNative: true,
        cwd: projDir,
      } as any;
      await claude.start(claudeConv, {id: '.claude', engine: 'claude', path: path.join(root, '.claude')} as any, {
        event() {},
        done() {},
        error() {},
        status() {},
      } as any);
      claude.allocatePerQueryRun = () => ({
        ok: false,
        strictFailed: true,
        reason: 'policy_sha256_mismatch',
        warning: 'Strict storage policy digest mismatch',
      });
      await assert.rejects(
        () => claude.send({id: 'm-1', text: 'hello', attachments: []} as any, []),
        (err: any) => err?.status === 503 && err?.code === 'STRICT_STORAGE_POLICY_FAILED',
      );
      assert.equal(queryCalled, false);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Audit R1-04: backup and restore preserve strict posture when strict mode was enabled solely via storage-policy-trust.json', async () => {
  const root = makeTempDir('audit-r1-trust-restore-');
  const srcRoot = path.join(root, 'src-inst');
  const dst = path.join(root, 'restored');
  for (const d of ['data', 'state', 'work', 'cache', 'logs', 'vault', 'home']) {
    fs.mkdirSync(path.join(srcRoot, d), {recursive: true});
  }
  fs.mkdirSync(dst, {recursive: true});

  // Config has NO storagePolicyMode/storagePolicyFile/storagePathsFile; strict comes ONLY from storage-policy-trust.json
  const policyFile = path.join(root, 'ext-policy.json');
  const pathsFile = path.join(root, 'ext-paths.json');
  fs.writeFileSync(policyFile, JSON.stringify({version: 1, directive: 'TRUST-ONLY'}), 'utf8');
  fs.writeFileSync(pathsFile, JSON.stringify({Version: 1, HostName: 'TRUST-HOST'}), 'utf8');
  const policySha = createHash('sha256').update(fs.readFileSync(policyFile)).digest('hex');
  const srcConfigPath = path.join(srcRoot, 'config.json');
  fs.writeFileSync(srcConfigPath, '{}', 'utf8');
  fs.writeFileSync(
    path.join(srcRoot, 'storage-policy-trust.json'),
    JSON.stringify({version: 1, mode: 'strict', policyPath: policyFile, policySha256: policySha, pathsPath: pathsFile}),
    'utf8',
  );

  const srcCfg: Config = {
    ...createTestConfig(srcRoot),
    testMode: false,
    localHostId: 'trust-only-host',
  };
  const prevAwConfig = process.env.AW_CONFIG;
  process.env.AW_CONFIG = srcConfigPath;
  const srcStore = new Store(srcCfg.databasePath!);
  try {
    const exported = await exportBackup(srcCfg, srcStore);
    try {
      const rmap = JSON.parse(fs.readFileSync(path.join(exported.root, 'restore-map.json'), 'utf8'));
      assert.equal(rmap.sourceStorageMode, 'strict');
      assert.ok(!JSON.stringify(rmap).includes(policyFile), 'restore-map must not leak private policy path');

      const zipPath = path.join(root, 'trust-only-backup.zip');
      const pyScript = `
import sys, pathlib, zipfile
sys.path.insert(0, sys.argv[1])
from restore import restore_archive
src = pathlib.Path(sys.argv[2])
zpath = pathlib.Path(sys.argv[3])
dst = pathlib.Path(sys.argv[4])
with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as zf:
    for f in src.rglob('*'):
        if f.is_file():
            zf.write(f, f.relative_to(src).as_posix())
restore_archive(zpath, dst)
`;
      const pythonExe = process.platform === 'win32' ? 'python' : 'python3';
      execFileSync(
        pythonExe,
        ['-c', pyScript, path.resolve('scripts'), exported.root, zipPath, dst],
        {encoding: 'utf8'},
      );
      const receipt = JSON.parse(fs.readFileSync(path.join(dst, 'restore-receipt.json'), 'utf8'));
      assert.equal(receipt.strictPolicyRebindRequired, true);
      const restoredCfg = JSON.parse(fs.readFileSync(path.join(dst, 'runtime', 'config.json'), 'utf8'));
      assert.equal(restoredCfg.storagePolicyMode, 'strict');
      assert.equal(restoredCfg.restorePendingEnvironmentConfirm, true);

      // Clear AW_CONFIG so loadValidatedStoragePaths evaluates the restored config independently
      delete process.env.AW_CONFIG;
      const loaded = loadValidatedStoragePaths({...createTestConfig(dst), ...restoredCfg, testMode: false});
      assert.equal(loaded.ok, false);
      if (!loaded.ok) {
        assert.equal(loaded.strictFailed, true);
        assert.equal(loaded.reason, 'restore_environment_unconfirmed');
      }
    } finally {
      fs.rmSync(exported.root, {recursive: true, force: true});
    }
  } finally {
    if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prevAwConfig;
    srcStore.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Audit R2-01/R2-02/R2-03/R2-07: ensureAgent rechecks strict policy for cached/pending agents, Claude strict failure rolls back cleanly without uncertain/reconciling, AW_ROOT trust record survives backup/restore, and docs strict schema validates', async () => {
  const root = makeTempDir('audit-r2-strict-');
  const prevAwConfig = process.env.AW_CONFIG;
  const prevAwRoot = process.env.AW_ROOT;
  try {
    // R2-01: Cached already-running agent AND pending-start agent must BOTH fail closed when strict policy breaks
    const fx = makeStrictFixture(path.join(root, 'r2-01'), os.hostname());
    const dbPath = path.join(root, 'r2-01', 'pool.sqlite');
    const store = new Store(dbPath);
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    try {
      const conv = store.create({
        project: 'Sample',
        entity: '',
        title: 'CachedStrict',
        engine: 'codex',
        profile: '.codex',
        cwd: fx.cfg.projects,
      });
      const ctx = createTestManagerContext({cfg: fx.cfg, store, workspaceMail: mail, ownerTasks});
      const pool = createAgentPool(ctx);
      let readCalled = false;
      const cachedAgent: any = {
        read: async () => {
          readCalled = true;
          return [];
        },
        close: async () => {},
      };
      ctx.lanes.setAgent(conv.id, cachedAgent);

      // Healthy strict policy returns cached agent
      const healthy = await pool.ensureAgent(conv.id);
      assert.equal(healthy, cachedAgent);

      // Delete policy file -> cached agent MUST NOT be returned (blocks reconciliation/read too)
      const origPolicy = fs.readFileSync(fx.policyFile, 'utf8');
      fs.unlinkSync(fx.policyFile);
      await assert.rejects(
        () => pool.ensureAgent(conv.id),
        (err: any) => err?.status === 503 && err?.code === 'STRICT_STORAGE_POLICY_FAILED',
      );
      assert.equal(readCalled, false);

      // Pending start that settles AFTER policy is broken -> ensureAgent MUST recheck after await pending
      ctx.lanes.deleteAgent(conv.id, cachedAgent);
      fs.writeFileSync(fx.policyFile, origPolicy, 'utf8');
      let resolveStart!: (a: any) => void;
      const pendingPromise = new Promise<any>((resolve) => {
        resolveStart = resolve;
      });
      ctx.lanes.setStarting(conv.id, pendingPromise);
      const waitCall = pool.ensureAgent(conv.id);
      fs.unlinkSync(fx.policyFile);
      resolveStart(cachedAgent);
      await assert.rejects(
        () => waitCall,
        (err: any) => err?.status === 503 && err?.code === 'STRICT_STORAGE_POLICY_FAILED',
      );
      ctx.lanes.clearStarting(conv.id);
      fs.writeFileSync(fx.policyFile, origPolicy, 'utf8');

      // R2-02: Claude pre-submit strict failure (both beforeTurn and allocatePerQueryRun) throws
      // ClaudeTurnNotSubmitted (instanceof CodexTurnNotSubmitted) and manager turn-engine rolls back
      // message, incoming work, and execution state cleanly without uncertain/reconciling or auto-retry
      fs.mkdirSync(fx.cfg.userRoot, {recursive: true});
      const claudeConv = store.create({
        project: 'Sample',
        entity: '',
        title: 'ClaudeStrictRollback',
        engine: 'claude',
        profile: '.claude',
        nativeId: 'sess-claude-r202',
        cwd: fx.cfg.projects,
      });
      let queryFnInvoked = false;
      const claudeAgent = new ClaudeAgent(fx.cfg, (() => {
        queryFnInvoked = true;
        throw new Error('queryFn must not be called');
      }) as any);
      await claudeAgent.start(
        store.get(claudeConv.id),
        {id: '.claude', engine: 'claude', path: path.join(root, '.claude')} as any,
        {event() {}, done() {}, error() {}, status() {}} as any,
      );
      claudeAgent.fresh = true;
      // 1) beforeTurn strict failure must also wrap in ClaudeTurnNotSubmitted
      claudeAgent.beforeTurn = () => {
        throw Object.assign(Error('Strict policy failed in beforeTurn'), {
          status: 503,
          code: 'STRICT_STORAGE_POLICY_FAILED',
          notAccepted: true,
        });
      };
      const beforeTurnErr = await claudeAgent
        .send({id: 'm-before-turn', text: 'ping', attachments: []} as any, [])
        .catch((e) => e);
      assert.ok(beforeTurnErr instanceof ClaudeTurnNotSubmitted);
      assert.ok(beforeTurnErr instanceof CodexTurnNotSubmitted);
      assert.equal(beforeTurnErr.status, 503);
      assert.equal(beforeTurnErr.code, 'STRICT_STORAGE_POLICY_FAILED');
      assert.equal(queryFnInvoked, false);

      // 2) allocatePerQueryRun strict failure must throw ClaudeTurnNotSubmitted
      claudeAgent.beforeTurn = undefined;
      claudeAgent.allocatePerQueryRun = () => ({
        ok: false,
        strictFailed: true,
        reason: 'policy_sha256_mismatch',
        warning: 'Strict storage policy digest mismatch',
      });
      const directErr = await claudeAgent
        .send({id: 'm-direct', text: 'ping', attachments: []} as any, [])
        .catch((e) => e);
      assert.ok(directErr instanceof ClaudeTurnNotSubmitted);
      assert.ok(directErr instanceof CodexTurnNotSubmitted);
      assert.equal(directErr.status, 503);
      assert.equal(directErr.code, 'STRICT_STORAGE_POLICY_FAILED');
      assert.equal(queryFnInvoked, false);

      // 3) Drive real turnEngine.pump() against claudeAgent with queued message + bound incoming work
      const nowMs = Date.now();
      const workId = 'work-claude-r202';
      const msgId = 'msg-claude-r202';
      insertWorkRow(mail, {
        id: workId,
        key: 'k-claude-r202',
        origin: 'work',
        from: 'Sample/Lead',
        to: claudeConv.id,
        toName: 'ClaudeStrictRollback',
        parent: null,
        root: workId,
        conversationId: claudeConv.id,
        messageId: msgId,
        status: 'dispatched',
        title: 'Strict rollback test work',
        goal: 'Verify clean rollback on Claude pre-submit strict failure',
        createdAt: nowMs,
        updatedAt: nowMs,
      } as any);
      store.db
        .prepare('INSERT INTO workspace_attempts VALUES(?,?,?)')
        .run(
          msgId,
          workId,
          JSON.stringify({id: msgId, workId, conversationId: claudeConv.id, status: 'dispatched', createdAt: nowMs}),
        );
      const {message: queuedMsg} = store.enqueue(claudeConv.id, msgId, 'Run task', [], {
        role: 'user',
      });
      store.patchMessage(queuedMsg.id, {workId});
      const beforeConv = store.get(claudeConv.id);
      const turnCtx = createTestManagerContext({
        cfg: fx.cfg,
        store,
        workspaceMail: mail,
        ownerTasks,
      });
      turnCtx.pool = {...turnCtx.pool, ensureAgent: async () => claudeAgent};
      turnCtx.lanes.setAgent(claudeConv.id, claudeAgent);
      const turnEngine = createTurnEngine(turnCtx);
      await turnEngine.pump(claudeConv.id);

      assert.equal(queryFnInvoked, false, 'Claude SDK queryFn must never be called on strict failure');
      const afterMsg = store.message(queuedMsg.id)!;
      const afterWork = mail.get(workId);
      const afterAttempt = JSON.parse(
        (store.db.prepare('SELECT data FROM workspace_attempts WHERE id=?').get(msgId) as {data: string}).data,
      );
      const afterConv = store.get(claudeConv.id);
      assert.equal(afterMsg.status, 'queued', 'Message must roll back from sending to queued');
      assert.equal(afterWork.status, 'dispatched', 'Work must roll back from running to dispatched, not uncertain');
      assert.equal(afterAttempt.status, 'dispatched', 'Attempt receipt must roll back from running to dispatched');
      assert.equal(afterConv.status, 'waiting_owner', `Conversation must wait for owner, got ${afterConv.status} (${afterConv.error})`);
      assert.equal(afterConv.retryAt ?? null, null, 'No automatic retry should be scheduled');
      assert.deepEqual(afterConv.currentExecution ?? null, beforeConv.currentExecution ?? null, 'currentExecution must roll back');
      assert.deepEqual(afterConv.executionBinding ?? null, beforeConv.executionBinding ?? null, 'executionBinding must roll back');
    } finally {
      store.close();
    }

    // R2-03: Launching via AW_ROOT (WITHOUT AW_CONFIG!) discovers adjacent storage-policy-trust.json
    // and preserves strict posture across readConfig -> loadValidatedStoragePaths -> exportBackup -> restore.py
    const awRootDir = path.join(root, 'r2-03-awroot');
    const restoreDst = path.join(root, 'r2-03-restored');
    for (const d of ['data', 'state', 'work', 'cache', 'logs', 'vault', 'home']) {
      fs.mkdirSync(path.join(awRootDir, d), {recursive: true});
    }
    fs.mkdirSync(restoreDst, {recursive: true});
    const r203Fx = makeStrictFixture(path.join(root, 'r2-03-policy'), os.hostname());
    // Write config.json with NO storagePolicyMode/storagePolicyFile/storagePathsFile
    fs.writeFileSync(
      path.join(awRootDir, 'config.json'),
      JSON.stringify(
        {
          runtime: path.join(awRootDir, 'state'),
          databasePath: path.join(awRootDir, 'data', 'workspace.sqlite'),
          logsPath: path.join(awRootDir, 'logs'),
          work: path.join(awRootDir, 'work'),
          cache: path.join(awRootDir, 'cache'),
          projects: r203Fx.cfg.projects,
          userRoot: path.join(awRootDir, 'home'),
          localHostId: 'awroot-trust-host',
          localHostLabel: 'AWRoot Trust Host',
          assets: path.resolve('dist'),
          testMode: false,
        },
        null,
        2,
      ),
      'utf8',
    );
    fs.writeFileSync(
      path.join(awRootDir, 'storage-policy-trust.json'),
      JSON.stringify({
        version: 1,
        mode: 'strict',
        policyPath: r203Fx.policyFile,
        policySha256: r203Fx.policySha,
        pathsPath: r203Fx.pathsFile,
      }),
      'utf8',
    );

    delete process.env.AW_CONFIG;
    process.env.AW_ROOT = awRootDir;
    const loadedFromAwRoot = readConfig({createDirs: false});
    assert.equal(isStrictStorageConfigured(loadedFromAwRoot), true);
    const pathsRes = loadValidatedStoragePaths(loadedFromAwRoot, {hostNameOverride: os.hostname()});
    assert.equal(pathsRes.ok, true);
    if (pathsRes.ok) assert.equal(pathsRes.mode, 'strict');

    const awStore = new Store(loadedFromAwRoot.databasePath!);
    try {
      const exported = await exportBackup(loadedFromAwRoot, awStore);
      try {
        const rmap = JSON.parse(fs.readFileSync(path.join(exported.root, 'restore-map.json'), 'utf8'));
        assert.equal(rmap.sourceStorageMode, 'strict', 'Backup via AW_ROOT must record sourceStorageMode=strict');
        const zipPath = path.join(root, 'r2-03-awroot.zip');
        const pyScript = `
import sys, pathlib, zipfile
sys.path.insert(0, sys.argv[1])
from restore import restore_archive
src = pathlib.Path(sys.argv[2])
zpath = pathlib.Path(sys.argv[3])
dst = pathlib.Path(sys.argv[4])
with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED) as zf:
    for f in src.rglob('*'):
        if f.is_file():
            zf.write(f, f.relative_to(src).as_posix())
restore_archive(zpath, dst)
`;
        execFileSync(
          process.platform === 'win32' ? 'python' : 'python3',
          ['-c', pyScript, path.resolve('scripts'), exported.root, zipPath, restoreDst],
          {encoding: 'utf8'},
        );
        const restoredCfg = JSON.parse(fs.readFileSync(path.join(restoreDst, 'runtime', 'config.json'), 'utf8'));
        assert.equal(restoredCfg.storagePolicyMode, 'strict');
        assert.equal(restoredCfg.restorePendingEnvironmentConfirm, true);
      } finally {
        fs.rmSync(exported.root, {recursive: true, force: true});
      }
    } finally {
      awStore.close();
    }

    // R2-07: Strict docs layout (Helper as an existing file strictly inside Root) validates cleanly
    const docsRoot = path.join(root, 'r2-07-docs');
    const dataRoot = path.join(docsRoot, 'Data');
    const docWork = path.join(dataRoot, 'Work');
    const docCache = path.join(dataRoot, 'Cache');
    const docState = path.join(dataRoot, 'State');
    const docHelperDir = path.join(dataRoot, 'Helpers');
    const docHelperFile = path.join(docHelperDir, 'storage-helper.ps1');
    const docVault = path.join(docsRoot, 'Vault', 'Projects');
    const docArchives = path.join(docsRoot, 'Archives');
    for (const d of [docWork, docCache, docState, docHelperDir, docVault, docArchives]) {
      fs.mkdirSync(d, {recursive: true});
    }
    fs.writeFileSync(docHelperFile, '# helper\n', 'utf8');
    const docsPolicyFile = path.join(docsRoot, 'storage-policy.json');
    const docsPathsFile = path.join(docsRoot, 'storage-paths.json');
    fs.writeFileSync(
      docsPolicyFile,
      JSON.stringify({
        version: 1,
        directive: 'STORAGE-POLICY-V1',
        requireSeparateArchivesVolume: false,
        hosts: {
          'WORKSTATION-01': {
            knowledge: docVault,
            root: dataRoot,
            work: docWork,
            cache: docCache,
            runtime: docState,
            archives: docArchives,
            helper: docHelperFile,
          },
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      docsPathsFile,
      JSON.stringify({
        Version: 1,
        Directive: 'STORAGE-POLICY-V1',
        HostName: 'WORKSTATION-01',
        Knowledge: docVault,
        Root: dataRoot,
        Work: docWork,
        Cache: docCache,
        Runtime: docState,
        Archives: docArchives,
        Helper: docHelperFile,
      }),
      'utf8',
    );
    const docsPolicySha = createHash('sha256').update(fs.readFileSync(docsPolicyFile)).digest('hex');
    delete process.env.AW_ROOT;
    delete process.env.AW_CONFIG;
    const docsStrictRes = loadValidatedStoragePaths(
      {
        ...createTestConfig(docsRoot),
        projects: docVault,
        testMode: false,
        storagePolicyMode: 'strict',
        storagePolicyFile: docsPolicyFile,
        storagePolicySha256: docsPolicySha,
        storagePathsFile: docsPathsFile,
      },
      {hostNameOverride: 'WORKSTATION-01'},
    );
    assert.equal(docsStrictRes.ok, true, JSON.stringify(docsStrictRes));
  } finally {
    if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
    else process.env.AW_CONFIG = prevAwConfig;
    if (prevAwRoot === undefined) delete process.env.AW_ROOT;
    else process.env.AW_ROOT = prevAwRoot;
    fs.rmSync(root, {recursive: true, force: true});
  }
});
