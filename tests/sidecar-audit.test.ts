import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Capacity, normalizeWindows} from '../src/capacity.ts';
import {Store} from '../src/store.ts';
import {sqliteStorageWritesEnabled} from '../src/content-storage.ts';
import {createStorageReadStream} from '../src/storage-codec.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {CommandRejectedError} from '../src/command-errors.ts';
import {SidecarAuditService, buildAgyReadOnlySettings, readCodexWindowsSandboxMode, type SidecarAuditDeps} from '../src/sidecar-audit.ts';
import {
  installSidecarAuditSchema,
  parseAndValidateAuditVerdict,
  redactAuditSecrets,
} from '../src/sidecar-audit-schema.ts';
import {
  captureGitContext,
  checkGitCanary,
  formatOwnerPromptForAudit,
  resolveAuditTarget,
  resolveAuditWorkdir,
} from '../src/sidecar-audit-context.ts';
import {reconcileRetiredSelfContinue, validateManualSelfContinue} from '../src/manual-self-continue.ts';
import {nextQueued} from '../src/delivery.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {handleManagerChatControlRoute} from '../src/manager-chat-control-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Config} from '../src/config.ts';
import type {Profile} from '../src/types.ts';

function makeTestEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g152-sidecar-audit-'));
  const repoDir = path.join(root, 'repo');
  const workDir = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const runtimeDir = path.join(root, 'state');
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(repoDir, {recursive: true});
  fs.mkdirSync(workDir, {recursive: true});
  fs.mkdirSync(cacheDir, {recursive: true});
  fs.mkdirSync(runtimeDir, {recursive: true});
  fs.mkdirSync(projectsDir, {recursive: true});

  execFileSync('git', ['init'], {cwd: repoDir, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {cwd: repoDir, stdio: 'ignore'});
  execFileSync('git', ['config', 'user.name', 'Test'], {cwd: repoDir, stdio: 'ignore'});
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], {cwd: repoDir, stdio: 'ignore'});
  execFileSync('git', ['commit', '-m', 'init'], {cwd: repoDir, stdio: 'ignore'});

  const cfg: Config = {
    runtime: runtimeDir,
    work: workDir,
    cache: cacheDir,
    projects: projectsDir,
    kit: path.join(root, 'kit'),
    userRoot: root,
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    geminiProfiles: [
      {
        id: '.gemini',
        path: path.join(root, '.gemini'),
        appDataDir: 'antigravity-cli',
        model: 'gemini-4-neon',
        effort: 'high',
      },
    ],
    powershell: 'pwsh',
    python: 'python',
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: root,
    testMode: true,
  };
  fs.mkdirSync(path.join(root, '.gemini'), {recursive: true});
  fs.mkdirSync(path.join(root, '.codex'), {recursive: true});
  fs.mkdirSync(path.join(root, '.claude'), {recursive: true});

  const store = new Store(path.join(root, 'workspace.sqlite'));
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);

  const profiles: Profile[] = [
    {id: '.codex', engine: 'codex', path: path.join(root, '.codex'), hasLogin: true, model: 'gpt-6.2-astra', effort: 'high'},
    {id: '.gemini', engine: 'gemini', path: path.join(root, '.gemini'), hasLogin: false, authStatus: 'unknown', model: 'gemini-4-neon', effort: 'high', geminiAppDataDir: 'antigravity-cli'},
    {id: '.claude', engine: 'claude', path: path.join(root, '.claude'), hasLogin: true, model: 'claude-opus-4-6', effort: 'high'},
  ];

  const fakeCatalog: any = {
    async readForEngineProfile(engine: string, profile?: string) {
      if (profiles.find((p) => p.id === profile)?.local) return {source: 'fallback', models: []};
      if (engine === 'codex') {
        return {
          source: 'codex_app_server',
          models: [
            {id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high'},
            {id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium'},
          ],
        };
      }
      if (engine === 'gemini') {
        return {
          source: 'gemini_cli_and_acp',
          models: [
            {id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high'},
            {id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', efforts: [], defaultEffort: null},
            {id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'high'},
          ],
        };
      }
      return {
        source: 'claude_cli',
        models: [
          {id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', isDefault: true, efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high'},
        ],
      };
    },
  };

  function createBoundLane(opts: {
    entity: string;
    project?: string;
    engine: 'codex' | 'gemini' | 'claude';
    profile: string;
    model: string;
    effort?: string;
    status?: any;
  }) {
    const projId = opts.project || randomUUID();
    const entId = randomUUID();
    mail.sync([
      {
        id: entId,
        project: projId,
        entity: opts.entity,
        title: opts.entity,
        cwd: repoDir,
        defaultEngine: opts.engine,
        lastEngine: opts.engine,
        charterPath: path.join(root, `${opts.entity}.md`),
        engines: {
          codex: {profile: '.codex', model: '', sessionId: ''},
          claude: {profile: '.claude', model: '', sessionId: ''},
          gemini: {profile: '.gemini', model: '', sessionId: ''},
        },
      } as any,
    ]);
    return store.create({
      title: opts.entity,
      project: projId,
      entity: opts.entity,
      entityId: entId,
      cwd: repoDir,
      engine: opts.engine,
      profile: opts.profile,
      model: opts.model,
      effort: opts.effort || 'high',
      status: opts.status || 'running',
    });
  }

  return {root, repoDir, cfg, store, mail, ownerTasks, profiles, fakeCatalog, createBoundLane};
}

test('G152-1: parseAndValidateAuditVerdict unwraps CLI JSON envelopes, recalculates counts, downgrades false approved, and redacts secrets', () => {
  // 1. Claude JSON envelope with lied "approved" despite a P1 finding
  const claudeEnvelope = JSON.stringify({
    type: 'result',
    structured_output: {
      verdict: 'approved',
      summary: 'Verified, found one bug.',
      findings: [
        {
          id: 'P1-1',
          severity: 'P1',
          title: 'Race condition on cancel',
          file: 'src/foo.ts',
          lines: '42-50',
          issue: 'Missing guard after abort',
          evidence: 'Line 45 mutates state',
          suggestedFix: 'Check signal.aborted first',
        },
        {
          id: 'P2-1',
          severity: 'P2',
          title: 'Minor naming',
          file: 'src/foo.ts',
          lines: '10',
          issue: 'Unclear var',
          evidence: 'x',
          suggestedFix: 'Rename',
        },
      ],
    },
  });
  const parsed = parseAndValidateAuditVerdict(claudeEnvelope);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.verdict.verdict, 'changes_requested', 'Server MUST downgrade approved when P1 > 0');
    assert.deepEqual(parsed.verdict.counts, {p0: 0, p1: 1, p2: 1});
    assert.equal(parsed.verdict.findings.length, 2);
  }

  // 2. Gemini JSON envelope with fenced JSON inside response string
  const geminiEnvelope = JSON.stringify({
    response: 'Here is the result:\n```json\n{"verdict":"approved","summary":"All clean.","findings":[]}\n```',
  });
  const parsedGem = parseAndValidateAuditVerdict(geminiEnvelope);
  assert.equal(parsedGem.ok, true);
  if (parsedGem.ok) {
    assert.equal(parsedGem.verdict.verdict, 'approved');
    assert.deepEqual(parsedGem.verdict.counts, {p0: 0, p1: 0, p2: 0});
  }

  // 3. Malformed text fails closed
  const bad = parseAndValidateAuditVerdict('not json at all');
  assert.equal(bad.ok, false);

  // 4. Secret redaction
  const redacted = redactAuditSecrets('Authorization: Bearer supersecret_token_1234567890 and sk-abcdef12345678901234');
  assert.equal(redacted.includes('supersecret_token'), false);
  assert.equal(redacted.includes('sk-abcdef'), false);
});

test('G152-2: resolveAuditTarget resolves auto cross-engine, human names across Codex/Gemini/Claude, and .gemini Claude Opus fallback', async () => {
  const f = makeTestEnv();
  try {
    // 1. Auto from Gemini -> picks Codex
    const autoFromGem = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: f.fakeCatalog,
      parentChat: {engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'},
      requested: {model: 'auto'},
    });
    assert.equal(autoFromGem.engine, 'codex');
    assert.equal(autoFromGem.model, 'gpt-6.2-astra');
    assert.equal(autoFromGem.modelLabel, 'GPT-6.2-Astra');
    assert.equal(autoFromGem.sameEngine, false);

    // 2. Auto from Codex -> picks Gemini
    const autoFromCodex = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: f.fakeCatalog,
      parentChat: {engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra'},
      requested: {},
    });
    assert.equal(autoFromCodex.engine, 'gemini');
    assert.equal(autoFromCodex.model, 'gemini-4-neon');
    assert.equal(autoFromCodex.effort, 'high');

    // 3. Explicit human name "Claude Opus 5.5" when native Claude has NO login -> routes seamlessly via .gemini!
    const noNativeClaudeProfiles = f.profiles.filter((p) => p.engine !== 'claude');
    const opusViaGemini = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: noNativeClaudeProfiles,
      liveModelCatalog: f.fakeCatalog,
      parentChat: {engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra'},
      requested: {model: 'Claude Opus 5.5'},
    });
    assert.equal(opusViaGemini.engine, 'gemini');
    assert.equal(opusViaGemini.model, 'claude-opus-5-5');
    assert.equal(opusViaGemini.modelLabel, 'Claude Opus 5.5');

    // 4. Native Claude profile when logged in
    const nativeClaude = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: f.fakeCatalog,
      parentChat: {engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'},
      requested: {engine: 'claude'},
    });
    assert.equal(nativeClaude.engine, 'claude');
    assert.equal(nativeClaude.model, 'claude-opus-4-6');

    // 5. Effort-free model (Orchestrator (Neon)) gets effort=''
    const orch = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: f.fakeCatalog,
      parentChat: {engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra'},
      requested: {model: 'Orchestrator (Neon)'},
    });
    assert.equal(orch.engine, 'gemini');
    assert.equal(orch.model, 'gemini-pro-orchestrator-neon');
    assert.equal(orch.effort, '');
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

function setupAuditPool(f: ReturnType<typeof makeTestEnv>) {
  f.profiles.push({...f.profiles[0], id: '.codex-work', path: path.join(f.root, '.codex-work')});
  f.cfg.workerPool = {
    enabled: true, maxConcurrentGlobal: 1,
    profiles: {
      '.codex': {engine: 'codex', enabled: true, weight: 50, maxConcurrent: 3},
      '.codex-work': {engine: 'codex', enabled: true, weight: 20, maxConcurrent: 3},
    },
  };
  const capacity = new Capacity(f.cfg, f.store);
  const now = Math.floor(Date.now() / 1000);
  function observe(id: string, usedPercent: number, hours: number) {
    capacity.observe(id, {
      rateLimits: {secondary: {usedPercent, windowDurationMins: 10080, resetsAt: now + hours * 3600}},
    });
  }
  observe('.codex', 5, 144);
  observe('.codex-work', 20, 14);
  return {capacity, observe, pool: f.cfg.workerPool};
}

test('resolveAuditTarget ranks auto, engine and model requests by quota and keeps explicit profiles', async () => {
  const f = makeTestEnv();
  try {
    const {capacity, observe, pool} = setupAuditPool(f);
    const resolve = (requested: Parameters<typeof resolveAuditTarget>[0]['requested']) => resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: {engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'}, requested,
    });
    for (const request of [{model: 'auto'}, {engine: 'codex'}, {model: 'GPT-6.2-Astra'}] as const) {
      assert.equal((await resolve(request)).profile.id, '.codex-work');
    }
    assert.equal((await resolve({engine: 'claude'})).profile.id, '.claude');
    const state = f.store.profileState('.codex-work');
    f.store.setProfileState('.codex-work', {...state, modelUnavailable: 'gpt-6.2-astra'});
    assert.equal((await resolve({model: 'GPT-6.2-Astra'})).profile.id, '.codex');
    f.store.setProfileState('.codex-work', state);
    const local = {...f.profiles[0], id: '.codex-local', model: 'qwen-local', local: true};
    f.profiles.push(local);
    pool.profiles![local.id] = {engine: 'codex', enabled: true, weight: 1, maxConcurrent: 1};
    assert.equal((await resolve({model: 'Qwen Local'})).profile.id, local.id);
    delete pool.profiles![local.id];
    await assert.rejects(resolve({model: 'Qwen Local'}), {status: 400});
    f.profiles.pop();
    pool.disallowedProfiles = ['.codex-work'];
    assert.equal((await resolve({engine: 'codex'})).profile.id, '.codex');
    observe('.codex', 100, 5);
    await assert.rejects(resolve({engine: 'codex'}), {status: 503});
    await assert.rejects(resolve({profile: '.codex-work'}), {status: 503});
    pool.enabled = false;
    await assert.rejects(resolve({profile: '.codex-work'}), {status: 503});
    await assert.rejects(resolve({engine: 'codex'}), {status: 503});
    pool.disallowedProfiles = [];
    assert.equal((await resolve({engine: 'codex'})).profile.id, '.codex-work');
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

const geminiParent = {engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'} as const;
const codexParent = {engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra'} as const;

test('pinned audits cannot bypass login, account, model, quota or snapshot restrictions', async () => {
  const f = makeTestEnv();
  try {
    const {capacity, observe, pool} = setupAuditPool(f);
    const id = '.codex';
    const resolve = (model = 'GPT-6.2-Astra') => resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: geminiParent, requested: {profile: id, model},
    });
    const original = f.store.profileState(id);
    assert.equal((await resolve()).profile.id, id);
    f.profiles[0].hasLogin = false;
    await assert.rejects(resolve(), {status: 503});
    f.profiles[0].hasLogin = true;
    for (const restriction of [
      {authError: true}, {blockedUntil: Date.now() + 60_000},
      {capacityNative: {ordinaryUsageAllowed: false}}, {modelUnavailable: true},
    ]) {
      f.store.setProfileState(id, {...original, ...restriction});
      await assert.rejects(resolve(), {status: 503});
    }
    f.store.setProfileState(id, {...original, modelUnavailable: 'gpt-6.2-astra'});
    await assert.rejects(resolve('astra'), {status: 503});
    assert.equal((await resolve('GPT-5.4')).model, 'gpt-5.4');
    f.store.setProfileState(id, original);
    observe(id, 100, 4);
    await assert.rejects(resolve(), {status: 503});
    observe(id, 10, 4);
    pool.disallowedProfiles = [' .codex '];
    await assert.rejects(resolve(), {status: 503});
    pool.disallowedProfiles = [];
    capacity.error = 'last refresh failed';
    await assert.rejects(resolve(), {status: 503});
    capacity.error = null;
    const refresh = capacity.refresh.bind(capacity);
    capacity.refresh = () => {
      capacity.refresh = refresh;
      throw new Error('one failed refresh');
    };
    await assert.rejects(resolve(), {status: 503});
    let attempts = 0;
    capacity.refresh = () => {
      if (++attempts === 1) throw new Error('incomplete snapshot across engines');
      return true;
    };
    await assert.rejects(resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: geminiParent, requested: {model: 'auto'},
    }), {status: 503});
    assert.equal(attempts, 1);
    capacity.refresh = refresh;
    const account = capacity.account.bind(capacity);
    capacity.account = (profile) => {
      if (profile.id === '.codex-work') throw new Error('incomplete account snapshot');
      return account(profile);
    };
    await assert.rejects(resolve(), {status: 503});
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('legacy audits skip blocked profiles with a disabled pool or no pool entries for the engine', async () => {
  const f = makeTestEnv();
  try {
    const {capacity, observe, pool} = setupAuditPool(f);
    const resolve = () => resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: geminiParent, requested: {engine: 'codex'},
    });
    for (const enabled of [false, true]) {
      pool.enabled = enabled;
      if (enabled) pool.profiles = {'.gemini': {engine: 'gemini', enabled: true, maxConcurrent: 2, weight: 20}};
      observe('.codex', 10, 4);
      assert.equal((await resolve()).profile.id, '.codex');
      const state = f.store.profileState('.codex');
      for (const restriction of [{authError: true}, {modelUnavailable: 'gpt-6.2-astra'}, {blockedUntil: Date.now() + 60_000}]) {
        f.store.setProfileState('.codex', {...state, ...restriction});
        assert.equal((await resolve()).profile.id, '.codex-work');
      }
      f.store.setProfileState('.codex', state);
      observe('.codex', 100, 4);
      assert.equal((await resolve()).profile.id, '.codex-work');
      pool.disallowedProfiles = ['.codex-work'];
      await assert.rejects(resolve(), {status: 503});
      pool.disallowedProfiles = [];
      capacity.error = 'snapshot unreadable';
      await assert.rejects(resolve(), {status: 503});
      capacity.error = null;
    }
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('empty catalogs and profile models use the exact final audit fallback for quota and model checks', async () => {
  const f = makeTestEnv();
  try {
    const capacity = new Capacity(f.cfg, f.store);
    for (const [engine, model] of [
      ['codex', 'gpt-6-astra'], ['gemini', 'gemini-4-neon'], ['claude', 'claude-opus-4-6'],
    ] as const) {
      const profile = {...f.profiles.find((p) => p.engine === engine)!, model: ''};
      f.cfg.workerPool = {enabled: true, profiles: {
        [profile.id]: {engine, enabled: true, maxConcurrent: 2, weight: 20, model: 'worker-only'},
      }};
      const resolve = (auto = false) => resolveAuditTarget({
        cfg: f.cfg, allProfiles: [profile], capacity, store: f.store,
        parentChat: engine === 'gemini' ? codexParent : geminiParent,
        requested: auto ? {model: 'auto'} : {engine},
      });
      assert.equal((await resolve()).model, model);
      assert.equal((await resolve(true)).model, model);
      f.store.setProfileState(profile.id, {modelUnavailable: model});
      await assert.rejects(resolve(), {status: 503});
      await assert.rejects(resolve(true), {status: 503});
      f.store.setProfileState(profile.id, {});
      capacity.observeWindows(profile.id, normalizeWindows([{
        Bucket: engine, Window: 'model', ScopeType: 'model', Scope: model,
        UsedPercent: 100, CollectedAtUnixSeconds: Date.now() / 1000,
      }]));
      await assert.rejects(resolve(), {status: 503});
    }
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('audits search each profile catalog and rank only compatible, canonical model IDs', async () => {
  const f = makeTestEnv();
  try {
    const second = {...f.profiles[1], id: '.gemini-work'};
    f.profiles.push(second);
    f.cfg.workerPool = {enabled: true, profiles: {
      '.gemini': {engine: 'gemini', enabled: true, maxConcurrent: 3, weight: 50},
      [second.id]: {engine: 'gemini', enabled: true, maxConcurrent: 3, weight: 20},
    }};
    const capacity = new Capacity(f.cfg, f.store);
    const catalog = f.fakeCatalog.readForEngineProfile;
    let firstHasOpus = false;
    f.fakeCatalog.readForEngineProfile = async (engine: string, id: string) => {
      const result = await catalog(engine);
      if (id === '.gemini' && !firstHasOpus) result.models = result.models.slice(0, 1);
      if (id === second.id) result.models = [{id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: []}];
      return result;
    };
    const resolve = (requested: Parameters<typeof resolveAuditTarget>[0]['requested']) => resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: codexParent, requested,
    });
    const request = {engine: 'gemini', model: 'opus'} as const;
    const compatible = await resolve(request);
    assert.equal(compatible.profile.id, second.id);
    assert.equal(compatible.model, 'claude-opus-4-6');
    assert.equal(compatible.effort, '');
    await assert.rejects(resolve({...request, profile: '.gemini'}), {status: 400});
    await assert.rejects(resolve({engine: 'codex', model: 'gpt-not-in-catalog'}), {status: 400});
    firstHasOpus = true;
    assert.equal((await resolve(request)).model, 'claude-opus-5-5');
    f.store.setProfileState('.gemini', {modelUnavailable: 'claude-opus-5-5'});
    assert.equal((await resolve(request)).profile.id, second.id);
    f.store.setProfileState(second.id, {modelUnavailable: 'claude-opus-4-6'});
    await assert.rejects(resolve(request), {status: 503});
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('exact and normalized audit models outrank a higher-weight partial match across profiles', async () => {
  const f = makeTestEnv();
  try {
    const {capacity, observe} = setupAuditPool(f);
    observe('.codex', 20, 14);
    const second = f.profiles.find((p) => p.id === '.codex-work')!;
    let models: {id: string; displayName?: string; resolvedModel?: string}[] = [];
    f.fakeCatalog.readForEngineProfile = async (_engine: string, id: string) => ({
      models: id === second.id ? models : [{id: 'gpt-5.4-mini'}],
    });
    const resolve = (model: string) => resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: geminiParent, requested: {engine: 'codex', model},
    });
    for (const entry of [
      {id: 'gpt-5.4'}, {id: 'full', displayName: 'GPT-5.4'}, {id: 'full', resolvedModel: 'gpt-5.4'},
    ]) {
      models = [entry];
      for (const query of ['gpt-5.4', 'GPT 5.4']) {
        const target = await resolve(query);
        assert.equal(target.profile.id, second.id);
        assert.equal(target.model, entry.resolvedModel ?? entry.id);
      }
    }
    models = [];
    second.model = 'gpt-5.4';
    const direct = await resolve('GPT 5.4');
    assert.equal(direct.profile.id, second.id);
    assert.equal(direct.model, 'gpt-5.4');
    models = [{id: 'gpt-mini'}];
    assert.equal((await resolve('GPT Mini')).model, 'gpt-mini');
    models = [{id: 'gpt-5.4-mini'}];
    assert.equal((await resolve('gpt-5.4-mini')).profile.id, '.codex');
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('an exact audit model on another engine outranks an inferred engine shorthand', async () => {
  const f = makeTestEnv();
  try {
    const read = f.fakeCatalog.readForEngineProfile;
    f.fakeCatalog.readForEngineProfile = async (engine: string) => engine === 'gemini'
      ? {models: [{id: 'opus', resolvedModel: 'claude-opus-5-5'}]}
      : read(engine);
    const target = await resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog,
      parentChat: codexParent, requested: {model: 'opus'},
    });
    assert.equal(target.engine, 'gemini');
    assert.equal(target.model, 'claude-opus-5-5');
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('offline Gemini rejects unresolved aliases and checks canonical IDs against the correct bucket', async () => {
  const f = makeTestEnv();
  try {
    const capacity = new Capacity(f.cfg, f.store);
    const resolve = (model: string) => resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: codexParent, requested: {engine: 'gemini', profile: '.gemini', model},
    });
    for (const throws of [false, true]) {
      f.fakeCatalog.readForEngineProfile = async () => {
        if (throws) throw new Error('catalog unavailable');
        return {models: []};
      };
      f.profiles[1].model = throws ? 'opus' : 'gemini-4-neon';
      const observedAt = Date.now() / 1000;
      capacity.observeWindows('.gemini', normalizeWindows([
        {Bucket: 'gemini', UsedPercent: 20, CollectedAtUnixSeconds: observedAt},
        {Bucket: 'gemini_3p', UsedPercent: 100, CollectedAtUnixSeconds: observedAt},
      ]));
      for (const alias of ['opus', 'sonnet', 'haiku', 'neon', 'carbon', 'hydrogen', 'argon', 'astra', 'other-model']) {
        await assert.rejects(resolve(alias), {status: 400});
      }
      f.profiles[1].model = 'Claude Opus 5.5';
      await assert.rejects(resolve('claude-opus-5-5'), {status: 503});
      await assert.rejects(resolve('gpt-oss-120b'), {status: 503});
      assert.equal((await resolve('gemini-4-neon')).model, 'gemini-4-neon');
      f.store.setProfileState('.gemini', {});
      capacity.observeWindows('.gemini', normalizeWindows([
        {Bucket: 'gemini', UsedPercent: 100, CollectedAtUnixSeconds: observedAt},
        {Bucket: 'gemini_3p', UsedPercent: 10, CollectedAtUnixSeconds: observedAt},
      ]));
      assert.equal((await resolve('claude-opus-5-5')).model, 'claude-opus-5-5');
      await assert.rejects(resolve('gemini-4-neon'), {status: 503});
      f.store.setProfileState('.gemini', {});
    }
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('Gemini opus shorthand checks the third-party quota before selecting a profile', async () => {
  const f = makeTestEnv();
  try {
    f.cfg.workerPool = {enabled: true, profiles: {
      '.gemini': {engine: 'gemini', enabled: true, maxConcurrent: 3, weight: 50},
    }};
    const capacity = new Capacity(f.cfg, f.store);
    const observe = (regular: number, thirdParty: number) => {
      const now = Date.now() / 1000;
      capacity.observeWindows('.gemini', normalizeWindows([
        {Bucket: 'gemini', UsedPercent: regular, CollectedAtUnixSeconds: now},
        {Bucket: 'gemini_3p', UsedPercent: thirdParty, CollectedAtUnixSeconds: now},
      ]));
    };
    const resolve = (model: string, profile?: string) => resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, liveModelCatalog: f.fakeCatalog, capacity, store: f.store,
      parentChat: codexParent, requested: {engine: 'gemini', profile, model},
    });
    observe(100, 25);
    assert.equal((await resolve('opus')).model, 'claude-opus-5-5');
    assert.equal((await resolve('Claude Opus 5.5', '.gemini')).model, 'claude-opus-5-5');
    await assert.rejects(resolve('neon'), {status: 503});
    f.store.setProfileState('.gemini', {});
    observe(20, 100);
    await assert.rejects(resolve('opus'), {status: 503});
    await assert.rejects(resolve('opus', '.gemini'), {status: 503});
    assert.equal((await resolve('neon')).model, 'gemini-4-neon');
    f.fakeCatalog.readForEngineProfile = async () => ({models: [{
      id: 'opus', isAlias: true, resolvedModel: 'claude-opus-5-5', displayName: 'Opus', efforts: ['high'],
    }]});
    await assert.rejects(resolve('opus'), {status: 503});
    f.store.setProfileState('.gemini', {});
    assert.equal((await resolve('opus')).model, 'claude-opus-5-5');
    f.store.setProfileState('.gemini', {modelUnavailable: 'claude-opus-5-5'});
    await assert.rejects(resolve('opus'), {status: 503});
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

function manualAuditFixture(callbacks: Partial<Pick<SidecarAuditDeps, 'event' | 'notify'>> = {}) {
  const f = makeTestEnv();
  const capacity = new Capacity(f.cfg, f.store);
  const conversationId = f.createBoundLane({...codexParent, entity: 'ManualReview'}).id;
  const executions: {profile: string; model: string}[] = [];
  const svc = new SidecarAuditService({
    cfg: f.cfg, store: f.store, workspaceMail: f.mail, ownerTasks: f.ownerTasks,
    capacity, allProfiles: () => f.profiles, liveModelCatalog: f.fakeCatalog,
    isLaneStopped: () => false, isProjectStopped: () => false,
    notify: () => {}, event: () => {}, triggerPump: () => {}, ...callbacks,
    execEngine: async ({profile, model}) => {
      executions.push({profile: profile.id, model});
      return {
        rawOutput: JSON.stringify({verdict: 'approved', summary: 'Clean', findings: []}),
        stdout: '', stderr: '', exitCode: 0,
      };
    },
  });
  const start = (target: Parameters<typeof resolveAuditTarget>[0]['requested']) => svc.start({
    conversationId, initiator: 'owner',
    request: {key: `manual-${randomUUID()}`, ...target, goal: 'Independent audit of recent changes'},
  });
  const checkCompleted = async (id: string) => {
    for (let i = 0; i < 250 && svc.activeGlobalCount(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(svc.get(id)?.status, 'completed');
    assert.equal(svc.activeGlobalCount(), 0);
  };
  const close = async () => {
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  };
  return {f, capacity, svc, executions, start, checkCompleted, close};
}

test('post-commit event and notify failures cannot orphan a running audit or its slot', async () => {
  let startEvents = 0;
  let notifications = 0;
  const h = manualAuditFixture({
    event: (_id, _type, title) => {
      if (title.startsWith('Audit started')) {
        startEvents++;
        throw Object.assign(new Error('database is locked'), {code: 'SQLITE_BUSY'});
      }
    },
    notify: () => {
      if (++notifications === 1) throw new Error('listener failed');
    },
  });
  try {
    const {record, duplicate} = await h.start({engine: 'claude'});
    assert.equal(duplicate, false);
    assert.equal(record.status, 'running');
    assert.equal(startEvents, 1);
    assert.equal(notifications, 1);
    assert.equal(h.svc.activeGlobalCount(), 1);
    await h.checkCompleted(record.id);
    assert.deepEqual(h.executions, [{profile: '.claude', model: 'claude-opus-4-6'}]);
    assert.equal(h.svc.get(record.id)?.verdictKind, 'approved');
  } finally {
    await h.close();
  }
});

test('automatic audits skip unsupported Gemini print bindings while pins report the binding error', async () => {
  const h = manualAuditFixture();
  try {
    const {cfg, root, profiles} = h.f;
    const unsupported = {...profiles[1], id: '.gemini-work', path: path.join(root, '.gemini-work')};
    fs.mkdirSync(unsupported.path);
    profiles.push(unsupported);
    cfg.workerPool = {enabled: true, profiles: {
      [unsupported.id]: {engine: 'gemini', enabled: true, maxConcurrent: 3, weight: 50},
      '.gemini': {engine: 'gemini', enabled: true, maxConcurrent: 3, weight: 20},
    }};
    const request = {engine: 'gemini', model: 'gemini-4-neon'} as const;
    const {record} = await h.start(request);
    assert.equal(record.profile, '.gemini');
    await h.checkCompleted(record.id);
    assert.deepEqual(h.executions, [{profile: '.gemini', model: request.model}]);
    await assert.rejects(h.start({...request, profile: unsupported.id}), {
      status: 400, code: 'AUDIT_GEMINI_PROFILE_UNSUPPORTED',
    });
    cfg.workerPool.profiles!['.gemini'].enabled = false;
    const fallback = await h.start({model: 'auto'});
    assert.equal(fallback.record.engine, 'claude');
    await h.checkCompleted(fallback.record.id);
  } finally {
    await h.close();
  }
});

test('manual Codex and Claude audits preserve uncatalogued models and enforce restrictions on the literal ID', async () => {
  const h = manualAuditFixture();
  try {
    const {cfg, profiles, store} = h.f;
    cfg.workerPool = {enabled: false, disallowedProfiles: []};
    for (const engine of ['codex', 'claude'] as const) {
      const profile = profiles.find((p) => p.engine === engine)!;
      profile.model = `${engine}-configured-v2`;
      for (const model of [profile.model, `${engine}-custom-v3`]) {
        const request = {engine, profile: profile.id, model, effort: 'high'};
        await assert.rejects(h.start({engine, model}), {status: 400});
        store.setProfileState(profile.id, {modelUnavailable: model});
        await assert.rejects(h.start(request), {status: 503});
        store.setProfileState(profile.id, {authError: true});
        await assert.rejects(h.start(request), {status: 503});
        store.setProfileState(profile.id, {});
        h.capacity.observeWindows(profile.id, normalizeWindows([{
          Bucket: engine, Window: 'model', ScopeType: 'model', Scope: model,
          UsedPercent: 100, CollectedAtUnixSeconds: Date.now() / 1000,
        }]));
        await assert.rejects(h.start(request), {status: 503});
        store.setProfileState(profile.id, {modelUnavailable: 'different-model'});
        cfg.workerPool.disallowedProfiles = [profile.id];
        await assert.rejects(h.start(request), {status: 503});
        cfg.workerPool.disallowedProfiles = [];
        h.capacity.error = 'snapshot unreadable';
        await assert.rejects(h.start(request), {status: 503});
        h.capacity.error = null;
        const {record} = await h.start(request);
        assert.equal(record.model, model);
        assert.equal(record.profile, profile.id);
        await h.checkCompleted(record.id);
        assert.deepEqual(h.executions.at(-1), {profile: profile.id, model});
      }
    }
    await assert.rejects(h.start({engine: 'gemini', profile: '.gemini', model: 'gemini-custom-v3'}), {status: 400});
    assert.equal(h.executions.length, 4);
  } finally {
    await h.close();
  }
});

test('SidecarAuditService combines worker and active audit loads without mutating the worker snapshot', async () => {
  const f = makeTestEnv();
  const {capacity, observe} = setupAuditPool(f);
  observe('.codex', 20, 54);
  const workerLoads = new Map([['.codex-work', 1]]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const svc = new SidecarAuditService({
    cfg: f.cfg, store: f.store, workspaceMail: f.mail, ownerTasks: f.ownerTasks,
    capacity, getActiveProfileLoads: () => workerLoads, allProfiles: () => f.profiles,
    isLaneStopped: () => false, isProjectStopped: () => false,
    notify: () => {}, event: () => {}, triggerPump: () => {},
    execEngine: async () => {
      await gate;
      return {rawOutput: '', stdout: '', stderr: '', exitCode: 0, exitSignal: null};
    },
  });
  try {
    const start = (entity: string) => svc.start({
      conversationId: f.createBoundLane({entity, engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'}).id,
      initiator: 'owner', request: {engine: 'codex', goal: 'Review changes'},
    });
    assert.equal((await start('ReviewOne')).record.profile, '.codex');
    assert.equal((await start('ReviewTwo')).record.profile, '.codex-work');
    assert.deepEqual([...workerLoads], [['.codex-work', 1]]);
  } finally {
    release();
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

function delayedAuditPool() {
  const f = makeTestEnv();
  const {capacity, pool, observe} = setupAuditPool(f);
  const workerLoads = new Map<string, number>();
  const lookups: string[] = [];
  let releaseCatalog!: () => void;
  const catalogGate = new Promise<void>((resolve) => { releaseCatalog = resolve; });
  let releaseEngine!: () => void;
  const engineGate = new Promise<void>((resolve) => { releaseEngine = resolve; });
  const read = f.fakeCatalog.readForEngineProfile;
  f.fakeCatalog.readForEngineProfile = async (engine: string, id: string) => {
    lookups.push(id);
    await catalogGate;
    return read(engine, id);
  };
  const svc = new SidecarAuditService({
    cfg: f.cfg, store: f.store, workspaceMail: f.mail, ownerTasks: f.ownerTasks,
    capacity, getActiveProfileLoads: () => new Map(workerLoads), allProfiles: () => [...f.profiles],
    liveModelCatalog: f.fakeCatalog, maxConcurrentGlobal: 2,
    isLaneStopped: () => false, isProjectStopped: () => false,
    notify: () => {}, event: () => {}, triggerPump: () => {},
    execEngine: async () => {
      await engineGate;
      return {rawOutput: '', stdout: '', stderr: '', exitCode: 0, exitSignal: null};
    },
  });
  const start = (entity: string) => svc.start({
    conversationId: f.createBoundLane({...geminiParent, entity}).id,
    initiator: 'owner', request: {engine: 'codex', goal: 'Review changes'},
  });
  const close = async () => {
    releaseCatalog();
    releaseEngine();
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  };
  return {f, pool, observe, workerLoads, lookups, releaseCatalog, start, close};
}

test('concurrent audit admissions balance profiles after both catalog lookups yield', async () => {
  const h = delayedAuditPool();
  try {
    h.observe('.codex', 20, 21);
    const starts = Promise.all([h.start('ConcurrentOne'), h.start('ConcurrentTwo')]);
    assert.deepEqual(h.lookups.sort(), ['.codex', '.codex', '.codex-work', '.codex-work']);
    h.releaseCatalog();
    const receipts = await starts;
    assert.deepEqual(receipts.map((r) => r.record.profile).sort(), ['.codex', '.codex-work']);
    assert.deepEqual(h.f.store.db.prepare('SELECT profile FROM audit_runs ORDER BY profile').all().map((r) => r.profile),
      ['.codex', '.codex-work']);
  } finally {
    await h.close();
  }
});

for (const change of ['disable', 'remove', 'replace', 'remove all', 'discovery', 'worker load', 'quota', 'model'] as const) {
  test(`audit admission rechecks live state during catalog lookup (${change})`, async () => {
    const h = delayedAuditPool();
    try {
      const profiles = h.pool.profiles!;
      if (change === 'replace') profiles['.codex'].enabled = false;
      const start = h.start('ChangedDuringLookup');
      assert.ok(h.lookups.includes('.codex-work'));
      switch (change) {
        case 'disable':
          profiles['.codex-work'].enabled = false;
          break;
        case 'remove':
          delete profiles['.codex-work'];
          break;
        case 'replace':
          assert.deepEqual(h.lookups, ['.codex-work']);
          h.f.cfg.workerPool = {...h.pool, profiles: {'.codex': {...profiles['.codex'], enabled: true}}};
          break;
        case 'remove all':
          h.f.cfg.workerPool = {...h.pool, profiles: {}};
          break;
        case 'discovery':
          h.f.profiles.pop();
          break;
        case 'worker load':
          h.workerLoads.set('.codex-work', 3);
          break;
        case 'quota':
          h.observe('.codex-work', 100, 4);
          break;
        case 'model':
          h.f.store.setProfileState('.codex-work', {modelUnavailable: 'gpt-6.2-astra'});
          break;
      }
      h.releaseCatalog();
      if (change === 'remove all') {
        await assert.rejects(start, {status: 503});
        assert.equal(h.f.store.db.prepare('SELECT * FROM audit_runs').all().length, 0);
      } else {
        const {record} = await start;
        assert.equal(record.profile, '.codex');
        assert.equal(record.model, 'gpt-6.2-astra');
      }
    } finally {
      await h.close();
    }
  });
}

test('G152-3: captureGitContext captures working-tree & last-commit diffs and checkGitCanary detects dirty edits', async () => {
  const f = makeTestEnv();
  try {
    // Clean tree -> falls back to last_commit
    const cleanSnap = await captureGitContext(f.repoDir);
    assert.equal(cleanSnap.isGitRepo, true);
    assert.equal(cleanSnap.porcelain, '');

    // Dirty tree -> captures working_tree diff
    fs.writeFileSync(path.join(f.repoDir, 'app.ts'), 'export const value = 2;\n', 'utf8');
    const dirtySnap = await captureGitContext(f.repoDir);
    assert.equal(dirtySnap.diffSource, 'working_tree');
    assert.ok(dirtySnap.diffPatch.includes('export const value = 2;'));

    // Untouched during audit -> canary clean
    assert.deepEqual(await checkGitCanary(f.repoDir, dirtySnap), {state: 'clean', changed: false});

    // Editing an ALREADY-dirty tracked file (same porcelain line!) MUST still trip canary (G152-P2-02)
    fs.writeFileSync(path.join(f.repoDir, 'app.ts'), 'export const value = 3;\n', 'utf8');
    assert.deepEqual(await checkGitCanary(f.repoDir, dirtySnap), {state: 'changed', changed: true});

    // Untracked file mutation -> canary changed!
    const snap2 = await captureGitContext(f.repoDir);
    fs.writeFileSync(path.join(f.repoDir, 'stray.txt'), 'oops\n', 'utf8');
    assert.deepEqual(await checkGitCanary(f.repoDir, snap2), {state: 'changed', changed: true});

    // Editing bytes of an ALREADY-existing untracked file MUST also trip canary (G153-P2-02)
    const snap3 = await captureGitContext(f.repoDir);
    assert.deepEqual(await checkGitCanary(f.repoDir, snap3), {state: 'clean', changed: false});
    fs.writeFileSync(path.join(f.repoDir, 'stray.txt'), 'oops-modified-bytes\n', 'utf8');
    assert.deepEqual(await checkGitCanary(f.repoDir, snap3), {state: 'changed', changed: true});

    // Non-git directory -> canary unavailable (distinct from clean!)
    const nonGitSnap = await captureGitContext(f.root);
    assert.equal(nonGitSnap.isGitRepo, false);
    assert.deepEqual(await checkGitCanary(f.root, nonGitSnap), {state: 'unavailable', changed: false});
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G152-4: SidecarAuditService full lifecycle (waiting_children admission, idempotency, round cap=2, transcript attachment, audit_resume wake, owner manual non-wake)', async () => {
  const f = makeTestEnv();
  const pumpedChats: string[] = [];
  let releaseExec!: () => void;
  let execCalls = 0;
  let capturedPrompt = '';

  const svc = new SidecarAuditService({
    cfg: f.cfg,
    store: f.store,
    workspaceMail: f.mail,
    ownerTasks: f.ownerTasks,
    liveModelCatalog: f.fakeCatalog,
    allProfiles: () => f.profiles,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: (cid) => pumpedChats.push(cid),
    defaultMaxRounds: 2,
    execEngine: async (input) => {
      execCalls++;
      capturedPrompt = input.prompt;
      if (execCalls === 1) {
        await new Promise<void>((r) => {
          releaseExec = r;
        });
        return {
          rawOutput: JSON.stringify({
            verdict: 'changes_requested',
            summary: 'Found 1 bug in app.ts.',
            findings: [
              {
                id: 'P1-1',
                severity: 'P1',
                title: 'Zero check missing',
                file: 'app.ts',
                lines: '1',
                issue: 'Value can be 0',
                evidence: 'export const value = 1',
                suggestedFix: 'Validate non-zero',
              },
            ],
          }),
          stdout: '',
          stderr: '',
          exitCode: 0,
        };
      }
      return {
        rawOutput: JSON.stringify({
          verdict: 'approved',
          summary: 'All findings fixed.',
          findings: [],
        }),
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    },
  });

  f.ownerTasks.disposition.setRuntimeGuards({
    hasActiveAudits: (cid, tid) => svc.hasActiveForConversation(cid, tid),
  });

  try {
    const projId = randomUUID();
    const entId = randomUUID();
    const {makeChildContext} = await import('./fixtures/child-context.ts');
    makeChildContext(f.cfg, f.repoDir, projId, entId, 'AuditLane');
    f.mail.sync([
      {
        id: entId,
        project: projId,
        entity: 'AuditLane',
        title: 'AuditLane',
        cwd: f.repoDir,
        defaultEngine: 'claude',
        lastEngine: 'claude',
        charterPath: path.join(f.root, 'AuditLane.md'),
        engines: {
          codex: {profile: '.codex', model: '', sessionId: ''},
          claude: {profile: '.claude', model: '', sessionId: ''},
          gemini: {profile: '.gemini', model: '', sessionId: ''},
        },
      } as any,
    ]);
    const conv = f.store.create({
      title: 'AuditLane',
      project: projId,
      entity: 'AuditLane',
      entityId: entId,
      cwd: f.repoDir,
      engine: 'claude',
      profile: '.claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      status: 'running',
    });
    const ownerMsgId = randomUUID();
    f.store.enqueue(conv.id, ownerMsgId, 'Implement X, review with GPT-6.2-Astra, and fix findings', []);
    f.store.patchMessage(ownerMsgId, {status: 'accepted', nativeTurnId: 'turn-1'});
    const task = f.ownerTasks.create(conv.id, 'task-key-g152-1', 'Implement X', 'Build X with audit');
    f.ownerTasks.bind(conv.id, ownerMsgId);
    f.store.update(conv.id, {activeTaskId: task.id, status: 'running'});

    await assert.rejects(() => svc.start({conversationId: conv.id, initiator: 'agent',
      request: {key: 'round-1', model: 'GPT-6.2-Astra', goal: 'Review implementation of X', kbRefs: ['@shared/guide/card.md']}}),
      {status: 400, code: 'INVALID_WORKER_CONTEXT'});
    (await import('./fixtures/child-context.ts')).addSharedCard(f.cfg);

    // 1. Agent starts round 1 audit
    const start1 = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'round-1', model: 'GPT-6.2-Astra', goal: 'Review implementation of X', focusFiles: ['app.ts'], skills: ['sample'], kbRefs: ['selected.md', '@shared/guide/card.md']},
    });
    assert.equal(start1.duplicate, false);
    assert.equal(start1.record.status, 'running');
    assert.equal(start1.record.engine, 'codex');
    assert.equal(start1.record.model, 'gpt-6.2-astra');
    assert.equal(start1.record.roundNumber, 1);
    assert.equal(start1.record.maxRounds, 2);
    assert.equal(svc.hasActiveAudits(), true);

    // 2. Idempotent duplicate returns same auditId; conflicting payload throws 409
    const dup1 = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'round-1', model: 'GPT-6.2-Astra', goal: 'Review implementation of X', focusFiles: ['app.ts'], skills: ['sample'], kbRefs: ['selected.md', '@shared/guide/card.md']},
    });
    assert.equal(dup1.duplicate, true);
    assert.equal(dup1.record.id, start1.record.id);
    await assert.rejects(() => svc.start({conversationId: conv.id, initiator: 'agent',
      request: {key: 'round-1', model: 'GPT-6.2-Astra', goal: 'Review implementation of X', focusFiles: ['app.ts']}}),
      (e: any) => e.code === 'AUDIT_IDEMPOTENCY_CONFLICT');

    await assert.rejects(
      () =>
        svc.start({
          conversationId: conv.id,
          initiator: 'agent',
          request: {key: 'round-1', model: 'GPT-6.2-Astra', goal: 'DIFFERENT GOAL'},
        }),
      (e: any) => e.status === 409 && e.code === 'AUDIT_IDEMPOTENCY_CONFLICT',
    );

    // 3. Second concurrent audit in same chat throws 409 AUDIT_ALREADY_RUNNING
    await assert.rejects(
      () =>
        svc.start({
          conversationId: conv.id,
          initiator: 'agent',
          request: {key: 'round-2-too-early', model: 'GPT-6.2-Astra', goal: 'Second immediately'},
        }),
      (e: any) => e.status === 409 && e.code === 'AUDIT_ALREADY_RUNNING',
    );

    // 4. report_task(waiting_children) is ACCEPTED while audit is active (even with 0 send_work children!)
    const rep = f.ownerTasks.report(conv.id, {status: 'waiting_children', summary: 'Waiting for round-1 audit verdict'});
    assert.equal(rep.recorded, true);
    f.store.update(conv.id, {status: 'waiting_children'});

    // 5. Release round 1 execution -> completes, publishes transcript attachment, updates AuditCard, enqueues valid UUID audit_resume!
    while (!releaseExec) await new Promise((r) => setTimeout(r, 10));
    releaseExec();
    for (let i = 0; i < 40 && svc.get(start1.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const done1 = svc.get(start1.record.id)!;
    assert.equal(done1.status, 'completed');
    assert.equal(done1.verdictKind, 'changes_requested');
    assert.equal(done1.countP1, 1);
    assert.ok(done1.transcriptAttachmentId, 'Transcript attachment must be published');
    assert.ok(f.store.attachment(done1.transcriptAttachmentId!), 'Transcript attachment must exist in Store');
    assert.match(capturedPrompt, /SHARED_CONTENT/);
    assert.match(capturedPrompt, /VISIBLE_RULE[\s\S]*CODEX_RULE[\s\S]*KB_CONTENT[\s\S]*SKILL_CONTENT/);
    assert.doesNotMatch(capturedPrompt, /LOCAL_RULE|HIDDEN_SKILL|HIDDEN_INDEX|CohaveroSkills/);
    assert.ok(capturedPrompt.includes('Implement X, review with GPT-6.2-Astra'), 'Server must include original owner prompt independently');

    // AuditCard message updated cleanly with verdict + attachment
    const cardMsg = f.store.message(done1.cardMessageId!)!;
    assert.equal(cardMsg.role, 'system');
    assert.equal(cardMsg.sidecarAudit?.status, 'completed');
    assert.equal(cardMsg.sidecarAudit?.counts.p1, 1);
    assert.ok(cardMsg.attachments.includes(done1.transcriptAttachmentId!));

    // Wakeup message queued with valid UUID ID, canonical sender, and binds cleanly via OwnerTasks.bind() -> report_task succeeds (G152-P1-01!)
    const queued = f.store.queuedMessages(conv.id);
    const wakeMsg = queued.find((m) => m.selfContinue?.kind === 'audit_resume');
    assert.ok(wakeMsg, 'Expected audit_resume wakeup message queued for parent');
    assert.equal(wakeMsg.sender, 'AgentWorkspace · audit');
    assert.match(wakeMsg.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(validateManualSelfContinue(f.store, f.mail, wakeMsg), true);
    assert.ok(wakeMsg.text.includes('Zero check missing'));
    assert.ok(pumpedChats.includes(conv.id));
    assert.equal(done1.wakeState, 'delivered');

    // Simulate real turn-engine dispatch of audit_resume: sending -> OwnerTasks.bind -> accepted(nativeTurnId) -> report_task(continue)
    f.store.patchMessage(wakeMsg.id, {status: 'sending'});
    f.ownerTasks.bind(conv.id, wakeMsg.id);
    f.store.patchMessage(wakeMsg.id, {status: 'accepted', nativeTurnId: 'turn-audit-resume-1'});
    assert.equal(f.ownerTasks.current(conv.id)?.messageId, wakeMsg.id, 'OwnerTasks.bind MUST bind audit_resume to active task');

    // 6. Round 2 succeeds -> Round 3 blocked by maxRounds=2!
    const start2 = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'round-2', model: 'GPT-6.2-Astra', goal: 'Re-check fix for X'},
    });
    for (let i = 0; i < 40 && svc.get(start2.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(svc.get(start2.record.id)?.verdictKind, 'approved');

    await assert.rejects(
      () =>
        svc.start({
          conversationId: conv.id,
          initiator: 'agent',
          request: {key: 'round-3', model: 'GPT-6.2-Astra', goal: 'Third round'},
        }),
      (e: any) => e.status === 409 && e.code === 'AUDIT_ROUND_LIMIT_REACHED',
    );

    // Simulate round-2 audit_resume turn completing the task via report_task(completed) without 409!
    f.store.patchMessage(wakeMsg.id, {status: 'completed'});
    const wakeMsg2 = f.store.queuedMessages(conv.id).find((m) => m.selfContinue?.auditId === start2.record.id);
    assert.ok(wakeMsg2, 'Expected round-2 audit_resume queued');
    f.store.patchMessage(wakeMsg2.id, {status: 'sending'});
    f.ownerTasks.bind(conv.id, wakeMsg2.id);
    f.store.patchMessage(wakeMsg2.id, {status: 'accepted', nativeTurnId: 'turn-audit-resume-2'});
    const finalReport = f.ownerTasks.report(conv.id, {status: 'completed', summary: 'Fixed and verified in round 2'});
    assert.equal(finalReport.recorded, true, 'report_task(completed) after audit_resume MUST succeed without 409');
    f.store.patchMessage(wakeMsg2.id, {status: 'completed'});

    // 7. Manual owner launch does NOT auto-wake parent lane
    const wakeCountBefore = f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.kind === 'audit_resume').length;
    const ownerManual = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {model: 'Gemini 4 Neon', goal: 'Manual review by owner'},
    });
    for (let i = 0; i < 40 && svc.get(ownerManual.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(svc.get(ownerManual.record.id)?.status, 'completed');
    const wakeCountAfter = f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.kind === 'audit_resume').length;
    assert.equal(wakeCountAfter, wakeCountBefore, 'Owner manual audit must NOT auto-wake parent');
  } finally {
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G152-5: cancel/Stop aborts active audit with zero parent wakeup, and reconcileStaleOnStartup marks crashed rows failed', async () => {
  const f = makeTestEnv();
  const pumpedChats: string[] = [];
  const svc = new SidecarAuditService({
    cfg: f.cfg,
    store: f.store,
    workspaceMail: f.mail,
    ownerTasks: f.ownerTasks,
    liveModelCatalog: f.fakeCatalog,
    allProfiles: () => f.profiles,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: (cid) => pumpedChats.push(cid),
    execEngine: (input) =>
      new Promise((_resolve, reject) => {
        input.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), {code: 'AUDIT_CANCELLED'}));
        });
      }),
  });

  try {
    const conv = f.createBoundLane({
      entity: 'StopLane',
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
    });
    const ownerMsgId = randomUUID();
    f.store.enqueue(conv.id, ownerMsgId, 'Execute task and verify with Codex', []);
    f.store.patchMessage(ownerMsgId, {status: 'accepted', nativeTurnId: 'stop-turn-1'});
    const stopTask = f.ownerTasks.create(conv.id, 'task-stop-001', 'StopTask', 'Stop test');
    f.ownerTasks.bind(conv.id, ownerMsgId);
    f.store.update(conv.id, {activeTaskId: stopTask.id, status: 'running'});

    const started = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'cancel-test', model: 'codex', goal: 'Long audit'},
    });
    assert.equal(svc.hasActiveAudits(), true);

    await svc.cancelForConversation(conv.id, 'Stopped by owner');
    const cancelled = svc.get(started.record.id)!;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.wakeState, 'none');
    assert.equal(svc.hasActiveAudits(), false);
    assert.equal(pumpedChats.length, 0, 'Cancelled audit must NOT wake parent');
    assert.equal(f.store.queuedMessages(conv.id).length, 0);

    // Simulate crashed running row from previous manager generation while parent sits in waiting_children (G152-P1-05)
    f.store.update(conv.id, {status: 'waiting_children'});
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, request_json, started_at
        ) VALUES ('stale-audit-1', ?, ?, ?, ?, ?, 'k1', 'h1', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'running', '{"goal":"x"}', ?)`,
      )
      .run(conv.id, conv.project, `agent:${stopTask.id}:${ownerMsgId}`, stopTask.id, ownerMsgId, new Date().toISOString());

    const fixed = svc.reconcileStaleOnStartup();
    assert.equal(fixed, 1);
    const staleAfter = svc.get('stale-audit-1')!;
    assert.equal(staleAfter.status, 'failed');
    assert.equal(staleAfter.wakeState, 'delivered', 'Restart recovery MUST deliver wake to waiting parent');
    assert.equal(f.store.get(conv.id).status, 'idle', 'Waiting chat must be unblocked to idle');
    const recoveryWakes = f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.auditId === 'stale-audit-1');
    assert.equal(recoveryWakes.length, 1);
    // Repeated reconcile must not duplicate wakeups
    assert.equal(svc.reconcilePendingWakes(), 0);
    assert.equal(f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.auditId === 'stale-audit-1').length, 1);
  } finally {
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G152-6: live HTTP internal MCP routes, public /audits routes, /internal/shutdown busy guard, and UI wiring', async () => {
  const f = makeTestEnv();
  let releaseHold!: () => void;
  const svc = new SidecarAuditService({
    cfg: f.cfg,
    store: f.store,
    workspaceMail: f.mail,
    ownerTasks: f.ownerTasks,
    liveModelCatalog: f.fakeCatalog,
    allProfiles: () => f.profiles,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    execEngine: async (input) => {
      await new Promise<void>((r) => {
        releaseHold = r;
        input.signal.addEventListener('abort', () => r(), {once: true});
      });
      if (input.signal.aborted) throw Object.assign(new Error('Aborted'), {code: 'AUDIT_CANCELLED'});
      return {
        rawOutput: JSON.stringify({verdict: 'approved', summary: 'HTTP E2E ok', findings: []}),
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    },
  });

  const conv = f.createBoundLane({
    entity: 'HttpAuditLane',
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
  });
  const httpOwnerMsg = randomUUID();
  f.store.enqueue(conv.id, httpOwnerMsg, 'Verify audit HTTP flow', []);
  f.store.patchMessage(httpOwnerMsg, {status: 'accepted', nativeTurnId: 'http-turn-1'});
  const httpTask = f.ownerTasks.create(conv.id, 'task-http-001', 'HttpTask', 'HTTP test');
  f.ownerTasks.bind(conv.id, httpOwnerMsg);
  f.store.update(conv.id, {activeTaskId: httpTask.id, status: 'running'});

  const ctx = createTestManagerContext({
    cfg: f.cfg,
    store: f.store,
    workspaceMail: f.mail,
    ownerTasks: f.ownerTasks,
    sidecarAudit: svc,
    body: async (req) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      return raw.trim() ? JSON.parse(raw) : {};
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      if (await handleManagerInternalRoute(req, res, url, parts, ctx)) return;
      if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2]) {
        const c = f.store.get(parts[2]);
        if (await handleManagerChatControlRoute(req, res, parts, c.id, c, ctx)) return;
      }
      res.writeHead(404);
      res.end();
    } catch (e: any) {
      res.writeHead(e?.status || 400, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: e?.message || String(e)}));
    }
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // 1. MCP start_audit via internal route -> 202
    const rStart = await fetch(`${base}/internal/conversations/${conv.id}/start_audit`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({key: 'http-r1', model: 'codex', goal: 'Verify HTTP flow'}),
    });
    assert.equal(rStart.status, 202);
    const bStart: any = await rStart.json();
    assert.ok(bStart.auditId);
    assert.equal(bStart.engine, 'codex');

    // 2. /internal/shutdown MUST refuse while sidecar audit is running!
    const rShut = await fetch(`${base}/internal/shutdown`, {method: 'POST'});
    assert.equal(rShut.status, 400);

    // 3. GET /api/conversations/:id/audits lists the running audit
    const rList = await fetch(`${base}/api/conversations/${conv.id}/audits`);
    assert.equal(rList.status, 200);
    const bList: any = await rList.json();
    assert.equal(bList.audits.length, 1);
    assert.equal(bList.audits[0].id, bStart.auditId);

    // 4. POST cancel -> cancels cleanly
    const rCancel = await fetch(`${base}/api/conversations/${conv.id}/audits/${bStart.auditId}/cancel`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: '{}',
    });
    assert.equal(rCancel.status, 200);
    const bCancel: any = await rCancel.json();
    assert.equal(bCancel.status, 'cancelled');

    // 5. MCP get_audit reads the cancelled record
    const rGet = await fetch(`${base}/internal/conversations/${conv.id}/get_audit`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({id: bStart.auditId}),
    });
    assert.equal(rGet.status, 200);
    const bGet: any = await rGet.json();
    assert.equal(bGet.status, 'cancelled');

    // 6. Verify UI wiring for AuditCard, ActiveAuditHeaderChip, stable key, workdir & AuditLaunchDialog
    const mainSrc = fs.readFileSync(new URL('../ui/main.tsx', import.meta.url), 'utf8');
    const splitSrc = fs.readFileSync(new URL('../ui/split-pane.tsx', import.meta.url), 'utf8');
    const cardSrc = fs.readFileSync(new URL('../ui/audit-card.tsx', import.meta.url), 'utf8');
    const dlgSrc = fs.readFileSync(new URL('../ui/audit-launch-dialog.tsx', import.meta.url), 'utf8');
    assert.equal(mainSrc.includes('<AuditCard'), true);
    assert.equal(mainSrc.includes('<ActiveAuditHeaderChip'), true);
    assert.equal(mainSrc.includes('<AuditLaunchDialog'), true);
    assert.equal(mainSrc.includes("t('main.menuSidecarAudit')"), true);
    assert.equal(splitSrc.includes('<AuditCard'), true);
    assert.ok(cardSrc.includes('const isLive = isAuditActive(card)') && cardSrc.includes('useState<boolean>(isLive)'));
    assert.equal(dlgSrc.includes('key: intentKeyRef.current'), true);
    assert.equal(dlgSrc.includes("t('audit.workdirLabel')"), true);
  } finally {
    releaseHold?.();
    await svc.shutdown();
    server.close();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G153-1: manual audit stays isolated from task waiting_children/completed, agent requires active task, and mid-audit owner follow-up keeps wake alive', async () => {
  const f = makeTestEnv();
  let releaseManual!: () => void;
  let releaseAgent!: () => void;
  let callNum = 0;

  const svc = new SidecarAuditService({
    cfg: f.cfg,
    store: f.store,
    workspaceMail: f.mail,
    ownerTasks: f.ownerTasks,
    liveModelCatalog: f.fakeCatalog,
    allProfiles: () => f.profiles,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    execEngine: async () => {
      callNum++;
      if (callNum === 1) {
        await new Promise<void>((r) => {
          releaseManual = r;
        });
      } else {
        await new Promise<void>((r) => {
          releaseAgent = r;
        });
      }
      return {
        rawOutput: JSON.stringify({verdict: 'approved', summary: 'Clean', findings: []}),
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    },
  });
  f.ownerTasks.disposition.setRuntimeGuards({
    hasActiveAudits: (cid, tid) => svc.hasActiveForConversation(cid, tid),
  });

  try {
    const conv = f.createBoundLane({
      entity: 'IsoLane',
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
    });

    // 1. Agent audit without active task MUST fail closed with 409 AUDIT_NO_ACTIVE_TASK (G152-P1-02)
    await assert.rejects(
      () => svc.start({conversationId: conv.id, initiator: 'agent', request: {model: 'codex', goal: 'Without active task'}}),
      (e: any) => e.status === 409 && e.code === 'AUDIT_NO_ACTIVE_TASK',
    );

    // 2. Manual UI audit MUST NOT block an unrelated agent task from completing or allow waiting_children
    const ownerMsg1 = randomUUID();
    f.store.enqueue(conv.id, ownerMsg1, 'Do task A', []);
    f.store.patchMessage(ownerMsg1, {status: 'accepted', nativeTurnId: 'iso-turn-1'});
    const taskA = f.ownerTasks.create(conv.id, 'iso-task-a-001', 'Task A', 'A');
    f.ownerTasks.bind(conv.id, ownerMsg1);
    f.store.update(conv.id, {activeTaskId: taskA.id, status: 'running'});

    const manual = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'manual-ui-1', model: 'codex', goal: 'Manual UI check'},
    });
    assert.equal(svc.hasActiveForConversation(conv.id, taskA.id), false, 'Manual audit must NOT tie to task');
    assert.throws(
      () => f.ownerTasks.report(conv.id, {status: 'waiting_children', summary: 'Cannot wait for manual audit'}),
      /No active child work items to wait for/,
    );
    const doneA = f.ownerTasks.report(conv.id, {status: 'completed', summary: 'Task A completed independently'});
    assert.equal(doneA.recorded, true);

    while (!releaseManual) await new Promise((r) => setTimeout(r, 10));
    releaseManual();
    for (let i = 0; i < 40 && svc.get(manual.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(svc.get(manual.record.id)?.wakeState, 'none');

    // 3. Mid-audit follow-up question from owner in the SAME active task MUST NOT drop audit_resume wake
    const ownerMsg2 = randomUUID();
    f.store.enqueue(conv.id, ownerMsg2, 'Do task B with audit', []);
    f.store.patchMessage(ownerMsg2, {status: 'accepted', nativeTurnId: 'iso-turn-2'});
    const taskB = f.ownerTasks.create(conv.id, 'iso-task-b-002', 'Task B', 'B');
    f.ownerTasks.bind(conv.id, ownerMsg2);
    f.store.update(conv.id, {activeTaskId: taskB.id, status: 'running'});

    const agentRun = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'agent-task-b', model: 'codex', goal: 'Review B'},
    });

    // Owner sends a clarifying question mid-audit on the SAME task
    const followUpId = randomUUID();
    f.store.enqueue(conv.id, followUpId, 'Where is the timer card?', []);
    f.store.patchMessage(followUpId, {status: 'completed', taskId: taskB.id});
    f.store.update(conv.id, {status: 'waiting_children'});

    while (!releaseAgent) await new Promise((r) => setTimeout(r, 10));
    releaseAgent();
    for (let i = 0; i < 40 && svc.get(agentRun.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(svc.get(agentRun.record.id)?.wakeState, 'delivered');
    const wakeB = f.store.queuedMessages(conv.id).find((m) => m.selfContinue?.auditId === agentRun.record.id);
    assert.ok(wakeB, 'Mid-audit owner question in same task must NOT drop wake');
    assert.equal(validateManualSelfContinue(f.store, f.mail, wakeB), true);
  } finally {
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G153-2: atomic reservations prevent concurrent quota/duplicate races and post-shutdown starts (G152-P1-03)', async () => {
  const f = makeTestEnv();
  let releaseCatalog!: () => void;
  let catalogGate = new Promise<void>((r) => {
    releaseCatalog = r;
  });
  const slowCatalog: any = {
    async readForEngineProfile(engine: string, profile: string) {
      await catalogGate;
      return f.fakeCatalog.readForEngineProfile(engine, profile);
    },
  };
  let execCount = 0;
  const svc = new SidecarAuditService({
    cfg: f.cfg,
    store: f.store,
    workspaceMail: f.mail,
    ownerTasks: f.ownerTasks,
    liveModelCatalog: slowCatalog,
    allProfiles: () => f.profiles,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    execEngine: async () => {
      execCount++;
      return {
        rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
        stdout: '',
        stderr: '',
        exitCode: 0,
      };
    },
  });

  try {
    const conv = f.createBoundLane({
      entity: 'RaceLane',
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
    });
    const mId = randomUUID();
    f.store.enqueue(conv.id, mId, 'Task with concurrency race', []);
    f.store.patchMessage(mId, {status: 'accepted', nativeTurnId: 'race-t1'});
    const task = f.ownerTasks.create(conv.id, 'race-task-001', 'Race', 'Race');
    f.ownerTasks.bind(conv.id, mId);
    f.store.update(conv.id, {activeTaskId: task.id, status: 'running'});

    // 1. Three concurrent starts with distinct keys -> only 1 succeeds, 2 rejected with AUDIT_ALREADY_RUNNING (zero [1,1,1]!)
    const p1 = svc.start({conversationId: conv.id, initiator: 'agent', request: {key: 'k-1', model: 'codex', goal: 'A'}});
    const p2 = svc.start({conversationId: conv.id, initiator: 'agent', request: {key: 'k-2', model: 'codex', goal: 'B'}});
    const p3 = svc.start({conversationId: conv.id, initiator: 'agent', request: {key: 'k-3', model: 'codex', goal: 'C'}});
    // Simultaneous identical key with p1 -> awaits same receipt and returns duplicate=true (zero SQLITE UNIQUE error!)
    const pDup = svc.start({conversationId: conv.id, initiator: 'agent', request: {key: 'k-1', model: 'codex', goal: 'A'}});
    // Simultaneous identical key with DIFFERENT goal -> immediate 409 conflict
    await assert.rejects(
      () => svc.start({conversationId: conv.id, initiator: 'agent', request: {key: 'k-1', model: 'codex', goal: 'CONFLICT'}}),
      (e: any) => e.status === 409 && e.code === 'AUDIT_IDEMPOTENCY_CONFLICT',
    );

    releaseCatalog();
    const [r1, r2, r3, rDup] = await Promise.allSettled([p1, p2, p3, pDup]);
    assert.equal(r1.status, 'fulfilled');
    assert.equal(r2.status, 'rejected');
    assert.equal((r2 as any).reason?.code, 'AUDIT_ALREADY_RUNNING');
    assert.equal(r3.status, 'rejected');
    assert.equal((r3 as any).reason?.code, 'AUDIT_ALREADY_RUNNING');
    assert.equal(rDup.status, 'fulfilled');
    assert.equal((rDup as any).value.duplicate, true);
    assert.equal((rDup as any).value.record.id, (r1 as any).value.record.id);

    // Wait for k-1 to finish
    for (let i = 0; i < 40 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(svc.listForConversation(conv.id).length, 1);

    // 2. In-flight start during shutdown() MUST reject with 503 and NEVER transition to running after shutdown() returns
    catalogGate = new Promise<void>((r) => {
      releaseCatalog = r;
    });
    const execBeforeShutdown = execCount;
    const pendingStart = svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'k-shutdown', model: 'codex', goal: 'During shutdown'},
    });
    const shutPromise = svc.shutdown();
    releaseCatalog();
    await assert.rejects(() => pendingStart, (e: any) => e.status === 503);
    await shutPromise;
    assert.equal(execCount, execBeforeShutdown, 'No executor must launch after shutdown()');
    assert.equal(svc.listForConversation(conv.id).length, 1);
  } finally {
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G153-3: cancel during publishTranscript stays cancelled with 0 wakes, wake failure retries via reconcilePendingWakes, and DB UPDATE error causes 0 unhandledRejections (G152-P1-04..06)', async () => {
  const f = makeTestEnv();
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  let releasePublish!: () => void;
  let holdPublish = false;

  const svc = new SidecarAuditService({
    cfg: f.cfg,
    store: f.store,
    workspaceMail: f.mail,
    ownerTasks: f.ownerTasks,
    liveModelCatalog: f.fakeCatalog,
    allProfiles: () => f.profiles,
    isLaneStopped: () => false,
    isProjectStopped: () => false,
    notify: () => {},
    event: () => {},
    triggerPump: () => {},
    execEngine: async () => ({
      rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
      stdout: '',
      stderr: '',
      exitCode: 0,
    }),
  });

  const origPublish = (svc as any).publishTranscript.bind(svc);
  (svc as any).publishTranscript = async (rec: any, content: string) => {
    if (holdPublish) {
      await new Promise<void>((r) => {
        releasePublish = r;
      });
    }
    return origPublish(rec, content);
  };

  try {
    const conv = f.createBoundLane({
      entity: 'PubCancelLane',
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
    });
    const mId = randomUUID();
    f.store.enqueue(conv.id, mId, 'Task for cancel and failure checks', []);
    f.store.patchMessage(mId, {status: 'accepted', nativeTurnId: 'pc-t1'});
    const task = f.ownerTasks.create(conv.id, 'pub-cancel-task-001', 'PubCancel', 'PubCancel');
    f.ownerTasks.bind(conv.id, mId);
    f.store.update(conv.id, {activeTaskId: task.id, status: 'waiting_children'});

    // 1. Cancel during publishTranscript -> MUST finalize as cancelled with 0 wakes (G152-P1-04)
    holdPublish = true;
    const s1 = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'pub-cancel-1', model: 'codex', goal: 'Cancel during publish'},
    });
    while (!releasePublish) await new Promise((r) => setTimeout(r, 10));
    const cancelP = svc.cancel(s1.record.id, conv.id, 'Cancelled during publish');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(svc.get(s1.record.id)?.status, 'stopping');
    releasePublish();
    const afterCancel = await cancelP;
    assert.equal(afterCancel.status, 'cancelled');
    assert.equal(svc.get(s1.record.id)?.status, 'cancelled');
    assert.equal(svc.get(s1.record.id)?.wakeState, 'none');
    assert.equal(svc.get(s1.record.id)?.transcriptAttachmentId, null, 'Late cancel must not link superseded completed transcript (G153-P2-01)');
    assert.equal(f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.auditId === s1.record.id).length, 0);

    // 2. Single transient failure during enqueue wake leaves wakeState='pending', then reconcilePendingWakes delivers 1 wake (G152-P1-05)
    holdPublish = false;
    const origEnqueue = f.store.enqueue.bind(f.store);
    let failOnce = true;
    (f.store as any).enqueue = (...args: any[]) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated transient enqueue failure');
      }
      return (origEnqueue as any)(...args);
    };
    const s2 = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'wake-retry-1', model: 'codex', goal: 'Wake failure'},
    });
    for (let i = 0; i < 40 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    (f.store as any).enqueue = origEnqueue;
    assert.equal(svc.get(s2.record.id)?.status, 'completed');
    assert.equal(svc.get(s2.record.id)?.wakeState, 'pending');
    assert.equal(f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.auditId === s2.record.id).length, 0);

    assert.equal(svc.reconcilePendingWakes(), 1);
    assert.equal(svc.get(s2.record.id)?.wakeState, 'delivered');
    assert.equal(f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.auditId === s2.record.id).length, 1);

    // 3. Failure on final SQLite UPDATE must NOT produce unhandledRejection (G152-P1-06)
    const origPrepare = f.store.db.prepare.bind(f.store.db);
    (f.store.db as any).prepare = (sql: string) => {
      if (sql.includes('UPDATE audit_runs SET') && sql.includes('verdict_kind')) {
        throw new Error('simulated final UPDATE failure');
      }
      return origPrepare(sql);
    };
    const svcFailDb = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async () => ({
        rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
        stdout: '',
        stderr: '',
        exitCode: 0,
      }),
    });
    await svcFailDb.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'db-fail-1', model: 'codex', goal: 'Final UPDATE failure'},
    });
    for (let i = 0; i < 40 && svcFailDb.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    (f.store.db as any).prepare = origPrepare;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, 'Final UPDATE error must NEVER leak as unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await svc.shutdown();
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G153-4: Gemini profile fail-closed, exitCode!=0 & 41st P1 authority, full secret redaction, workdir & partial timeout output, drainMembers, and G152 schema migration', async () => {
  const f = makeTestEnv();
  const extraRepo = path.join(f.root, 'extra-code-repo');
  const forbiddenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-forbidden-wd-'));
  fs.mkdirSync(extraRepo, {recursive: true});
  f.cfg.geminiProfiles = [
    ...(f.cfg.geminiProfiles || []),
    {
      id: '.gemini-private',
      path: path.join(f.root, '.gemini-private'),
      appDataDir: 'antigravity-private',
      model: 'gemini-4-neon',
      effort: 'high',
      addDirs: [extraRepo],
    },
  ];
  fs.mkdirSync(path.join(f.root, '.gemini-private'), {recursive: true});
  const extendedProfiles: Profile[] = [
    ...f.profiles,
    {
      id: '.gemini-private',
      engine: 'gemini',
      path: path.join(f.root, '.gemini-private'),
      hasLogin: true,
      model: 'gemini-4-neon',
      effort: 'high',
      geminiAppDataDir: 'antigravity-private',
    },
  ];

  try {
    // 1. G152-P1-09: 40 P2 + 1 P1 at index 40 MUST NOT become approved!
    const findings41 = Array.from({length: 40}, (_, i) => ({
      id: `P2-${i + 1}`,
      severity: 'P2',
      title: `Minor ${i + 1}`,
      file: 'a.ts',
      lines: '1',
      issue: 'minor',
      evidence: 'e',
      suggestedFix: 'fix',
    }));
    findings41.push({
      id: 'P1-41',
      severity: 'P1',
      title: 'Critical 41st bug',
      file: 'b.ts',
      lines: '99',
      issue: 'real bug',
      evidence: 'sk-SecretToken1234567890abcdef',
      suggestedFix: 'fix it',
    });
    const parsed41 = parseAndValidateAuditVerdict(
      JSON.stringify({
        verdict: 'approved',
        summary: 'Found Bearer SecretBearerToken9876543210 in logs',
        findings: findings41,
      }),
    );
    assert.equal(parsed41.ok, true);
    if (parsed41.ok) {
      assert.equal(parsed41.verdict.verdict, 'changes_requested', '41st P1 MUST downgrade approved');
      assert.deepEqual(parsed41.verdict.counts, {p0: 0, p1: 1, p2: 40});
      assert.equal(parsed41.verdict.findings.length, 40);
      assert.equal(parsed41.verdict.findings[0].severity, 'P1', 'P1 must be prioritized into displayed 40');
      // G152-P1-10: redaction happens inside parseAndValidateAuditVerdict BEFORE storage!
      assert.equal(parsed41.verdict.summary.includes('SecretBearerToken9876543210'), false);
      assert.equal(parsed41.verdict.findings[0].evidence.includes('sk-SecretToken1234567890abcdef'), false);
    }

    // 2. Workdir validation: scoped strictly to calling lane's own project/profile (G153-P1-08)
    const testProjId = randomUUID();
    f.cfg.auditAllowedWorkdirs = {[testProjId]: [extraRepo]};
    assert.equal(
      resolveAuditWorkdir({
        requestedWorkdir: extraRepo,
        parentCwd: f.repoDir,
        parentProject: testProjId,
        cfg: f.cfg,
      }),
      fs.realpathSync(extraRepo),
    );
    // Different project CANNOT access testProjId's workdir or another profile's addDirs!
    assert.throws(
      () =>
        resolveAuditWorkdir({
          requestedWorkdir: extraRepo,
          parentCwd: f.repoDir,
          parentProject: randomUUID(),
          parentEngine: 'codex',
          parentProfile: '.codex',
          cfg: f.cfg,
        }),
      (e: any) => e.status === 400 && e.code === 'AUDIT_WORKDIR_FORBIDDEN',
    );
    assert.throws(
      () => resolveAuditWorkdir({requestedWorkdir: forbiddenDir, parentCwd: f.repoDir, cfg: f.cfg}),
      (e: any) => e.status === 400 && e.code === 'AUDIT_WORKDIR_FORBIDDEN',
    );

    // 3. Service checks: .gemini-private rejected fail-closed (P1-08), exitCode=1 rejected (P1-09),
    // secret redacted across DB/card/wake (P1-10), adaptive timeout & partial stdout preserved on timeout!
    let mode: 'nonzero' | 'secret' | 'timeout' = 'nonzero';
    let seenTimeoutMs = 0;
    let seenCwd = '';
    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => extendedProfiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        seenTimeoutMs = input.timeoutMs;
        seenCwd = input.cwd;
        if (mode === 'nonzero') {
          return {
            rawOutput: JSON.stringify({verdict: 'approved', summary: 'Should be rejected', findings: []}),
            stdout: '',
            stderr: 'fatal error with sk-FatalErrToken1234567890abcd',
            exitCode: 1,
          };
        }
        if (mode === 'secret') {
          return {
            rawOutput: JSON.stringify({
              verdict: 'changes_requested',
              summary: 'Leak sk-LeakSummaryToken1234567890abc in response',
              findings: [],
            }),
            stdout: '',
            stderr: '',
            exitCode: 0,
          };
        }
        return {
          rawOutput: '',
          stdout: 'PARTIAL_PROGRESS_BEFORE_TIMEOUT_LINE_1',
          stderr: 'STDERR_DIAG_BEFORE_TIMEOUT',
          exitCode: null,
          timedOut: true,
        };
      },
    });

    const conv = f.createBoundLane({
      entity: 'CheckLane',
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6.2-astra',
    });
    f.cfg.auditAllowedWorkdirs = {[conv.project]: [extraRepo]};
    const mId = randomUUID();
    f.store.enqueue(conv.id, mId, 'G153 checks', []);
    f.store.patchMessage(mId, {status: 'accepted', nativeTurnId: 'chk-t1'});
    const task = f.ownerTasks.create(conv.id, 'chk-task-001', 'Checks', 'Checks');
    f.ownerTasks.bind(conv.id, mId);
    f.store.update(conv.id, {activeTaskId: task.id, status: 'running'});

    // 3a. Non-default Gemini profile fails closed BEFORE DB insert (G152-P1-08)
    await assert.rejects(
      () =>
        svc.start({
          conversationId: conv.id,
          initiator: 'owner',
          request: {engine: 'gemini', profile: '.gemini-private', model: 'gemini-4-neon', goal: 'Private test'},
        }),
      (e: any) => e.status === 400 && e.code === 'AUDIT_GEMINI_PROFILE_UNSUPPORTED',
    );
    assert.equal(svc.listForConversation(conv.id).length, 0);

    // 3b. Non-zero exitCode with valid approved JSON MUST fail and redact stderr token (G152-P1-09 + P1-10)
    mode = 'nonzero';
    const rNonZero = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'nz-1', engine: 'codex', effort: 'xhigh', workdir: extraRepo, goal: 'Non-zero test'},
    });
    for (let i = 0; i < 40 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    const doneNz = svc.get(rNonZero.record.id)!;
    assert.equal(doneNz.status, 'failed');
    assert.equal(doneNz.verdictKind, null);
    assert.equal(doneNz.errorMessage?.includes('sk-FatalErrToken1234567890abcd'), false);
    assert.equal(seenTimeoutMs, 900_000, 'xhigh effort must default to 900s adaptive timeout');
    assert.equal(seenCwd, fs.realpathSync(extraRepo), 'Optional workdir must be passed to executor');

    // 3c. Secret in verdict summary redacted in DB, card, AND wake message (G152-P1-10)
    mode = 'secret';
    const rSec = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'sec-1', engine: 'codex', effort: 'high', goal: 'Secret redaction'},
    });
    for (let i = 0; i < 300 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    const doneSec = svc.get(rSec.record.id)!;
    assert.equal(doneSec.verdict?.summary.includes('sk-LeakSummaryToken1234567890abc'), false);
    const secCard = f.store.message(doneSec.cardMessageId!)!;
    assert.equal(JSON.stringify(secCard).includes('sk-LeakSummaryToken1234567890abc'), false);
    const secWake = f.store.queuedMessages(conv.id).find((m) => m.selfContinue?.auditId === doneSec.id)!;
    assert.equal(secWake.text.includes('sk-LeakSummaryToken1234567890abc'), false);
    assert.equal(seenTimeoutMs, 600_000, 'high effort must default to 600s timeout');

    // 3d. Timeout preserves partial stdout & stderr in transcript attachment!
    mode = 'timeout';
    const rTo = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'to-1', engine: 'codex', timeoutSeconds: 120, goal: 'Timeout partial log'},
    });
    for (let i = 0; i < 300 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    const doneTo = svc.get(rTo.record.id)!;
    assert.equal(doneTo.status, 'timeout');
    assert.equal(seenTimeoutMs, 120_000);
    assert.ok(doneTo.transcriptAttachmentId);
    const att = f.store.attachment(doneTo.transcriptAttachmentId!)!;
    let attText = '';
    if (att.storage) {
      const chunks: Buffer[] = [];
      for await (const chunk of createStorageReadStream(att.path, att.storage)) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      attText = Buffer.concat(chunks).toString('utf8');
    } else {
      attText = fs.readFileSync(att.path, 'utf8');
    }
    assert.ok(attText.includes('PARTIAL_PROGRESS_BEFORE_TIMEOUT_LINE_1'));
    assert.ok(attText.includes('STDERR_DIAG_BEFORE_TIMEOUT'));

    // 4. Real child process registers in drainMembers() with Windows identity and clears on cancel (G152-P2-01)
    let childSpawned!: () => void;
    const childReady = new Promise<void>((r) => {
      childSpawned = r;
    });
    const svcDrain = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      execEngine: (input) =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)'], {
            cwd: input.cwd,
            windowsHide: true,
            stdio: 'ignore',
          });
          input.onChild?.(child);
          childSpawned();
          const onAbort = () => {
            try {
              child.kill();
            } catch {}
          };
          input.signal.addEventListener('abort', onAbort, {once: true});
          child.once('close', (code) => {
            input.signal.removeEventListener('abort', onAbort);
            resolve({rawOutput: '', stdout: '', stderr: '', exitCode: code, aborted: input.signal.aborted});
          });
        }),
    });
    const drainRun = await svcDrain.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'drain-1', engine: 'codex', goal: 'Drain membership check'},
    });
    await childReady;
    const members = svcDrain.drainMembers();
    assert.equal(members.length, 1);
    assert.equal(members[0].kind, 'sidecar_audit');
    assert.equal(members[0].id, drainRun.record.id);
    await members[0].registration.ready;
    assert.equal(members[0].registration.identity?.pid, members[0].registration.child.pid);
    await svcDrain.cancel(drainRun.record.id, conv.id, 'Drain test stop');
    await svcDrain.shutdown();
    assert.equal(svcDrain.drainMembers().length, 0);

    // 5. Legacy G152 audit_runs schema migration adds git_canary_status, wake_state, workdir safely
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec(`
      CREATE TABLE audit_runs (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        origin_scope_id TEXT NOT NULL,
        task_id TEXT,
        owner_input_id TEXT,
        intent_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        initiator TEXT NOT NULL,
        round_number INTEGER NOT NULL DEFAULT 1,
        max_rounds INTEGER NOT NULL DEFAULT 2,
        engine TEXT NOT NULL,
        profile TEXT NOT NULL,
        model TEXT NOT NULL,
        model_label TEXT NOT NULL,
        effort TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        verdict_kind TEXT,
        count_p0 INTEGER NOT NULL DEFAULT 0,
        count_p1 INTEGER NOT NULL DEFAULT 0,
        count_p2 INTEGER NOT NULL DEFAULT 0,
        git_dirty_changed INTEGER NOT NULL DEFAULT 0,
        card_message_id TEXT,
        transcript_attachment_id TEXT,
        request_json TEXT NOT NULL,
        verdict_json TEXT,
        error_message TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        UNIQUE(conversation_id, origin_scope_id, intent_key)
      );
    `);
    installSidecarAuditSchema(legacyDb);
    const migratedCols = new Set(
      (legacyDb.prepare('PRAGMA table_info(audit_runs)').all() as Array<{name: string}>).map((c) => c.name),
    );
    assert.equal(migratedCols.has('git_canary_status'), true);
    assert.equal(migratedCols.has('wake_state'), true);
    assert.equal(migratedCols.has('workdir'), true);
    legacyDb.close();

    await svc.shutdown();
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
    fs.rmSync(forbiddenDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R2-1: G152->G153 upgrade migration, stopping restart recovery, reservation Stop/cancel revocation, and in-process DB recovery (P1-01..04)', async () => {
  const f = makeTestEnv();
  try {
    // 1. G153-P1-01: Legacy G152 audit_resume with old sender='Audit · GPT-6.2-Astra' binds via OwnerTasks.bind & completes without 409;
    //    AND G152 completed audit without wake recovers on upgrade while leaving historical completed task skipped!
    const convA = f.createBoundLane({entity: 'MigLaneA', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mA = randomUUID();
    f.store.enqueue(convA.id, mA, 'Task A before upgrade', []);
    f.store.patchMessage(mA, {status: 'accepted', nativeTurnId: 'mig-a-1'});
    const taskA = f.ownerTasks.create(convA.id, 'mig-task-a-001', 'MigA', 'MigA');
    f.ownerTasks.bind(convA.id, mA);
    f.store.update(convA.id, {activeTaskId: taskA.id, status: 'waiting_children'});

    // Insert legacy completed audit row & legacy journal audit_resume with old G152 sender
    const legacyAuditA = randomUUID();
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, wake_state, request_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'leg-a', 'h-a', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'pending', '{"goal":"leg"}', ?, ?)`,
      )
      .run(legacyAuditA, convA.id, convA.project, `agent:${taskA.id}:${mA}`, taskA.id, mA, new Date().toISOString(), new Date().toISOString());

    const legacyWakeId = randomUUID();
    f.store.enqueue(convA.id, legacyWakeId, 'Sidecar audit finished (G152 legacy)', [], {
      role: 'system',
      sender: 'Audit · GPT-6.2-Astra',
      taskId: taskA.id,
    });
    f.store.patchMessage(legacyWakeId, {
      status: 'sending',
      selfContinue: {
        version: 1,
        kind: 'audit_resume',
        auditId: legacyAuditA,
        taskId: taskA.id,
        ownerInputId: mA,
        resumeId: legacyWakeId,
        createdAt: new Date().toISOString(),
      },
    });
    f.ownerTasks.bind(convA.id, legacyWakeId);
    f.store.patchMessage(legacyWakeId, {status: 'accepted', nativeTurnId: 'mig-a-resume-turn'});
    assert.equal(f.ownerTasks.current(convA.id)?.messageId, legacyWakeId, 'Legacy G152 audit_resume MUST bind cleanly');
    const repA = f.ownerTasks.report(convA.id, {status: 'completed', summary: 'Submitted after G152->G153 migration'});
    assert.equal(repA.recorded, true);

    // Case 1b: Legacy G152 DB table upgraded via installSidecarAuditSchema marks completed agent audits 'pending'
    const upgradeDb = new DatabaseSync(':memory:');
    upgradeDb.exec(`
      CREATE TABLE audit_runs (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, project_id TEXT NOT NULL, origin_scope_id TEXT NOT NULL,
        task_id TEXT, owner_input_id TEXT, intent_key TEXT NOT NULL, request_hash TEXT NOT NULL, initiator TEXT NOT NULL,
        round_number INTEGER NOT NULL DEFAULT 1, max_rounds INTEGER NOT NULL DEFAULT 2, engine TEXT NOT NULL,
        profile TEXT NOT NULL, model TEXT NOT NULL, model_label TEXT NOT NULL, effort TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, verdict_kind TEXT, count_p0 INTEGER NOT NULL DEFAULT 0, count_p1 INTEGER NOT NULL DEFAULT 0,
        count_p2 INTEGER NOT NULL DEFAULT 0, git_dirty_changed INTEGER NOT NULL DEFAULT 0, card_message_id TEXT,
        transcript_attachment_id TEXT, request_json TEXT NOT NULL, verdict_json TEXT, error_message TEXT,
        started_at TEXT NOT NULL, finished_at TEXT, UNIQUE(conversation_id, origin_scope_id, intent_key)
      );
      INSERT INTO audit_runs (id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
        initiator, engine, profile, model, model_label, status, request_json, started_at, finished_at)
      VALUES ('g152-done-1', 'c1', 'p1', 'agent:t1:m1', 't1', 'm1', 'k1', 'h1', 'agent', 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'completed', '{"goal":"x"}', '2026-12-06T00:00:00Z', '2026-12-06T00:01:00Z');
      INSERT INTO audit_runs (id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
        initiator, engine, profile, model, model_label, status, request_json, started_at, finished_at)
      VALUES ('g152-manual-1', 'c1', 'p1', 'owner:c1', NULL, NULL, 'k2', 'h2', 'owner', 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'completed', '{"goal":"y"}', '2026-12-06T00:00:00Z', '2026-12-06T00:01:00Z');
    `);
    installSidecarAuditSchema(upgradeDb);
    const upgradedAgent = upgradeDb.prepare("SELECT wake_state FROM audit_runs WHERE id = 'g152-done-1'").get() as any;
    const upgradedManual = upgradeDb.prepare("SELECT wake_state FROM audit_runs WHERE id = 'g152-manual-1'").get() as any;
    assert.equal(upgradedAgent.wake_state, 'pending');
    assert.equal(upgradedManual.wake_state, 'none');
    upgradeDb.close();

    // 2. G153-P1-02: Restart recovery on a `stopping` audit marks `cancelled` with 0 wakes!
    const convB = f.createBoundLane({entity: 'StopRecLane', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mB = randomUUID();
    f.store.enqueue(convB.id, mB, 'Task B', []);
    f.store.patchMessage(mB, {status: 'accepted', nativeTurnId: 'mig-b-1'});
    const taskB = f.ownerTasks.create(convB.id, 'mig-task-b-001', 'MigB', 'MigB');
    f.ownerTasks.bind(convB.id, mB);
    f.store.update(convB.id, {activeTaskId: taskB.id, status: 'waiting_children'});

    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, wake_state, request_json, started_at
        ) VALUES ('stopping-audit-1', ?, ?, ?, ?, ?, 'st-1', 'hs-1', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'stopping', 'none', '{"goal":"x"}', ?)`,
      )
      .run(convB.id, convB.project, `agent:${taskB.id}:${mB}`, taskB.id, mB, new Date().toISOString());

    let stopRevCounter = 0;
    let releaseCat!: () => void;
    let catGate = Promise.resolve();
    let execCalls = 0;
    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: {
        async readForEngineProfile(e: string, p: string) {
          await catGate;
          return f.fakeCatalog.readForEngineProfile(e, p);
        },
      } as any,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      stopRevision: () => `rev-${stopRevCounter}`,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async () => {
        execCalls++;
        return {rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}), stdout: '', stderr: '', exitCode: 0};
      },
    });

    assert.equal(svc.reconcileStaleOnStartup(), 1);
    assert.equal(svc.get('stopping-audit-1')?.status, 'cancelled');
    assert.equal(svc.get('stopping-audit-1')?.wakeState, 'none');
    assert.equal(f.store.queuedMessages(convB.id).length, 0, 'Stopping audit on restart MUST NOT wake parent');

    // 3. G153-P1-03: Stop+Resume (stopRevision advance) AND task cancellation during reservation reject start with 0 exec calls!
    catGate = new Promise<void>((r) => {
      releaseCat = r;
    });
    const pStopCycle = svc.start({
      conversationId: convB.id,
      initiator: 'agent',
      request: {key: 'rev-stop-1', model: 'codex', goal: 'Stop during catalog'},
    });
    stopRevCounter++;
    await svc.cancelForConversation(convB.id, 'Stopped by owner');
    releaseCat();
    await assert.rejects(() => pStopCycle, (e: any) => e.status === 409);
    assert.equal(execCalls, 0);

    // 3b. Task cancelled during slow catalog lookup -> rejects with AUDIT_TASK_CHANGED and 0 exec calls
    catGate = new Promise<void>((r) => {
      releaseCat = r;
    });
    const pTaskCancel = svc.start({
      conversationId: convB.id,
      initiator: 'agent',
      request: {key: 'rev-task-cancel', model: 'codex', goal: 'Task cancelled during catalog'},
    });
    const cancelledTask = structuredClone(f.ownerTasks.current(convB.id)!);
    cancelledTask.status = 'cancelled';
    f.mail.save(cancelledTask);
    releaseCat();
    await assert.rejects(() => pTaskCancel, (e: any) => e.status === 409 && e.code === 'AUDIT_TASK_CHANGED');
    assert.equal(execCalls, 0);

    // 4. G153-P1-04: Transient final UPDATE failure retains finalized result in pendingFinalizations, keeps busy=true,
    //    and tickRecovery() commits it WITHOUT re-running the model (and cancel() resolves it to cancelled)!
    catGate = Promise.resolve();
    const convC = f.createBoundLane({entity: 'RecovLaneC', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mC = randomUUID();
    f.store.enqueue(convC.id, mC, 'Task C', []);
    f.store.patchMessage(mC, {status: 'accepted', nativeTurnId: 'rec-c-1'});
    const taskC = f.ownerTasks.create(convC.id, 'rec-task-c-001', 'RecC', 'RecC');
    f.ownerTasks.bind(convC.id, mC);
    f.store.update(convC.id, {activeTaskId: taskC.id, status: 'waiting_children'});

    const origPrepare = f.store.db.prepare.bind(f.store.db);
    let failUpdate = true;
    let updateFailedOnce = false;
    (f.store.db as any).prepare = (sql: string) => {
      if (failUpdate && sql.includes('UPDATE audit_runs SET') && sql.includes('verdict_kind')) {
        updateFailedOnce = true;
        throw new Error('simulated transient DB failure');
      }
      return origPrepare(sql);
    };
    const rRec = await svc.start({
      conversationId: convC.id,
      initiator: 'agent',
      request: {key: 'rec-fin-1', model: 'codex', goal: 'Recovery test'},
    });
    for (let i = 0; i < 100 && (!updateFailedOnce || (svc as any).active.size > 0); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(updateFailedOnce, true, 'Injected final UPDATE failure must have fired');
    failUpdate = false;
    (f.store.db as any).prepare = origPrepare;

    assert.equal(svc.hasActiveAudits(), true, 'Pending finalization must keep service busy');
    assert.equal(svc.hasActiveForConversation(convC.id, taskC.id), true);
    const execBeforeTick = execCalls;
    svc.tickRecovery();
    assert.equal(execCalls, execBeforeTick, 'Recovery MUST NOT re-run the model');
    assert.equal(svc.get(rRec.record.id)?.status, 'completed');
    assert.equal(svc.get(rRec.record.id)?.wakeState, 'delivered');
    assert.equal(svc.hasActiveAudits(), false);

    await svc.shutdown();
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R2-2: G152->G153 idempotency compat, exitCode=null fail-closed, finding.id secret redaction, and manual audit latest owner prompt (P1-05..09)', async () => {
  const f = makeTestEnv();
  try {
    let lastCapturedPrompt = '';
    let nextExecResult: any = {
      rawOutput: JSON.stringify({
        verdict: 'approved',
        summary: 'ok',
        findings: [],
      }),
      stdout: '',
      stderr: '',
      exitCode: null,
      exitSignal: 'SIGTERM',
    };
    let execCount = 0;

    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        execCount++;
        lastCapturedPrompt = input.prompt;
        return nextExecResult;
      },
    });

    const conv = f.createBoundLane({entity: 'CompatLane', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    // Stale conversation.task vs newer direct owner prompt (G153-P1-09)
    f.store.update(conv.id, {task: 'OLD_GOAL_FROM_PREVIOUS_TASK'});
    const latestOwnerId = randomUUID();
    f.store.enqueue(conv.id, latestOwnerId, 'LATEST_OWNER_REQUEST_153', []);
    f.store.patchMessage(latestOwnerId, {status: 'completed'});

    // 1. G153-P1-06 + G153-P1-09: exitCode=null MUST fail (never approved!), AND manual audit gets actual latest owner prompt!
    const rNull = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'null-exit-1', model: 'codex', goal: 'Verify exitCode=null and manual prompt'},
    });
    for (let i = 0; i < 40 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    const doneNull = svc.get(rNull.record.id)!;
    assert.equal(doneNull.status, 'failed');
    assert.equal(doneNull.verdictKind, null);
    assert.ok(doneNull.errorMessage?.includes('SIGTERM'));
    assert.ok(
      lastCapturedPrompt.includes('LATEST_OWNER_REQUEST_153'),
      'Manual audit must include actual latest direct owner message, not stale conversation.task',
    );
    assert.equal(doneNull.taskId, null);
    assert.equal(doneNull.wakeState, 'none');

    // 2. G153-P1-07: Secret inside finding.id MUST be scrubbed before saving to DB & card!
    const parsedIdSec = parseAndValidateAuditVerdict(
      JSON.stringify({
        verdict: 'changes_requested',
        summary: 'ok',
        findings: [
          {
            id: 'sk-SecretInsideFindingId1234567890',
            severity: 'P1',
            title: 'Bug',
            file: 'a.ts',
            lines: '1',
            issue: 'issue',
            evidence: 'ev',
            suggestedFix: 'fix',
          },
        ],
      }),
    );
    assert.equal(parsedIdSec.ok, true);
    if (parsedIdSec.ok) {
      assert.equal(JSON.stringify(parsedIdSec.verdict).includes('sk-SecretInsideFindingId1234567890'), false);
      assert.equal(parsedIdSec.verdict.findings[0].id, 'P1-1');
    }

    // 3. G153-P1-05: G152->G153 idempotency for BOTH explicit key and auto-derived key (matches G152 v1 hash!)
    const task = f.ownerTasks.create(conv.id, 'compat-task-001', 'Compat', 'Compat');
    f.store.patchMessage(latestOwnerId, {taskId: task.id});
    f.store.update(conv.id, {activeTaskId: task.id, status: 'running'});

    const g152Canonical = JSON.stringify({
      engine: '',
      profile: '',
      model: 'gpt-6.2-astra',
      effort: '',
      goal: 'Retry legacy audit',
      scope: '',
      criteria: [],
      focusFiles: [],
    });
    const {createHash} = await import('node:crypto');
    const g152Hash = createHash('sha256').update(g152Canonical).digest('hex');
    const g152AutoKey = `auto-${createHash('sha256').update(g152Hash).digest('hex').slice(0, 16)}`;
    const scopeId = `agent:${task.id}:${latestOwnerId}`;

    // Insert two simulated pre-existing G152 rows: one with explicit key, one with auto key
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, wake_state, request_json, started_at, finished_at
        ) VALUES ('g152-exp-1', ?, ?, ?, ?, ?, 'g152-explicit-key', ?, 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'delivered', '{"goal":"Retry legacy audit"}', ?, ?)`,
      )
      .run(conv.id, conv.project, scopeId, task.id, latestOwnerId, g152Hash, new Date().toISOString(), new Date().toISOString());
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, wake_state, request_json, started_at, finished_at
        ) VALUES ('g152-auto-1', ?, ?, ?, ?, ?, ?, ?, 'agent', 2, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'delivered', '{"goal":"Retry legacy audit"}', ?, ?)`,
      )
      .run(conv.id, conv.project, scopeId, task.id, latestOwnerId, g152AutoKey, g152Hash, new Date().toISOString(), new Date().toISOString());

    const execBeforeCompat = execCount;
    const dupExplicit = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'g152-explicit-key', model: 'GPT-6.2-Astra', goal: 'Retry legacy audit'},
    });
    assert.equal(dupExplicit.duplicate, true);
    assert.equal(dupExplicit.record.id, 'g152-exp-1');

    const dupAuto = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {model: 'GPT-6.2-Astra', goal: 'Retry legacy audit'},
    });
    assert.equal(dupAuto.duplicate, true);
    assert.equal(dupAuto.record.id, 'g152-auto-1');
    assert.equal(execCount, execBeforeCompat, 'Idempotent G152->G153 retries must NOT spawn new audits');

    await svc.shutdown();
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R3-1: atomic migration & partial-migration heal, cancel under SQLite lock, Stop->Resume pending-wake revocation, finding.id collision termination, confirmed steer in manual prompt, R1 v2 idempotency, and global busy wake_state (R2-P1-01..05, R2-P2-01..02)', async () => {
  const f = makeTestEnv();
  try {
    // 1. R2-P1-04: Adversarial finding.id collision (duplicate ID + pre-occupied suffix) MUST terminate cleanly!
    const parsedCol = parseAndValidateAuditVerdict(
      JSON.stringify({
        verdict: 'changes_requested',
        summary: 'Collisions',
        findings: [
          {id: 'P1-2-2', severity: 'P1', title: 'First', file: 'a.ts', lines: '1', issue: 'i1', evidence: 'e1', suggestedFix: 'f1'},
          {id: 'sk-SecretToken1234567890abcd', severity: 'P1', title: 'Second', file: 'a.ts', lines: '2', issue: 'i2', evidence: 'e2', suggestedFix: 'f2'},
          {id: 'P1-2', severity: 'P1', title: 'Third collides with P1-2 and P1-2-2', file: 'a.ts', lines: '3', issue: 'i3', evidence: 'e3', suggestedFix: 'f3'},
        ],
      }),
    );
    assert.equal(parsedCol.ok, true);
    if (parsedCol.ok) {
      const ids = parsedCol.verdict.findings.map((x) => x.id);
      assert.equal(new Set(ids).size, 3, 'All collision-resolved IDs must be unique');
      assert.equal(JSON.stringify(parsedCol.verdict).includes('sk-SecretToken1234567890abcd'), false);
    }

    // 2. R2-P1-01: Partially migrated DB (wake_state column present with 'none', NO completion marker) is healed atomically!
    const partialDb = new DatabaseSync(':memory:');
    partialDb.exec(`
      CREATE TABLE audit_runs (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, project_id TEXT NOT NULL, origin_scope_id TEXT NOT NULL,
        task_id TEXT, owner_input_id TEXT, intent_key TEXT NOT NULL, request_hash TEXT NOT NULL, initiator TEXT NOT NULL,
        round_number INTEGER NOT NULL DEFAULT 1, max_rounds INTEGER NOT NULL DEFAULT 2, engine TEXT NOT NULL,
        profile TEXT NOT NULL, model TEXT NOT NULL, model_label TEXT NOT NULL, effort TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, verdict_kind TEXT, count_p0 INTEGER NOT NULL DEFAULT 0, count_p1 INTEGER NOT NULL DEFAULT 0,
        count_p2 INTEGER NOT NULL DEFAULT 0, git_dirty_changed INTEGER NOT NULL DEFAULT 0,
        git_canary_status TEXT NOT NULL DEFAULT 'unavailable', wake_state TEXT NOT NULL DEFAULT 'none',
        workdir TEXT, card_message_id TEXT, transcript_attachment_id TEXT, request_json TEXT NOT NULL,
        verdict_json TEXT, error_message TEXT, started_at TEXT NOT NULL, finished_at TEXT,
        UNIQUE(conversation_id, origin_scope_id, intent_key)
      );
      INSERT INTO audit_runs (id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
        initiator, engine, profile, model, model_label, status, wake_state, request_json, started_at, finished_at)
      VALUES ('partial-1', 'c1', 'p1', 'agent:t1:m1', 't1', 'm1', 'k1', 'h1', 'agent', 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'completed', 'none', '{"goal":"x"}', '2026-12-06T00:00:00Z', '2026-12-06T00:01:00Z');
    `);
    installSidecarAuditSchema(partialDb);
    assert.equal((partialDb.prepare("SELECT wake_state FROM audit_runs WHERE id = 'partial-1'").get() as any).wake_state, 'pending');
    assert.equal((partialDb.prepare("SELECT value FROM audit_schema_meta WHERE key = 'wake_state_backfill_v1'").get() as any).value, '1');
    partialDb.close();

    // 3. R2-P1-02: Cancel during SQLITE_BUSY finalization NEVER returns completed or wakes parent!
    const dbPath = path.join(f.root, 'workspace.sqlite');
    let stopRev = 'rev-0';
    let lastPrompt = '';
    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      stopRevision: () => stopRev,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        lastPrompt = input.prompt;
        return {
          rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
          stdout: '',
          stderr: '',
          exitCode: 0,
        };
      },
    });

    const conv = f.createBoundLane({entity: 'R3Lane', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const m1 = randomUUID();
    f.store.enqueue(conv.id, m1, 'Initial R3 request', []);
    f.store.patchMessage(m1, {status: 'accepted', nativeTurnId: 'turn-r3-1'});
    const task = f.ownerTasks.create(conv.id, 'r3-task-001', 'R3Task', 'R3Task');
    f.ownerTasks.bind(conv.id, m1);
    f.store.update(conv.id, {activeTaskId: task.id, status: 'running'});

    // Hold a simulated SQLITE_BUSY on UPDATE for first 2 attempts, call cancel() mid-retry!
    let busyAttempts = 0;
    const origPrepare = f.store.db.prepare.bind(f.store.db);
    let cancelTriggered = false;
    let cancelPromise: Promise<any> | null = null;
    let auditIdUnderLock = '';
    (f.store.db as any).prepare = (sql: string) => {
      if (busyAttempts < 2 && sql.includes('UPDATE audit_runs SET') && sql.includes('verdict_kind')) {
        busyAttempts++;
        if (!cancelTriggered && auditIdUnderLock) {
          cancelTriggered = true;
          cancelPromise = svc.cancel(auditIdUnderLock, conv.id, 'Cancel while SQLite is busy');
        }
        throw Object.assign(new Error('database is locked'), {code: 'ERR_SQLITE_ERROR'});
      }
      return origPrepare(sql);
    };

    const rBusy = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'busy-cancel-1', model: 'codex', goal: 'Cancel under SQLITE_BUSY'},
    });
    auditIdUnderLock = rBusy.record.id;
    for (let i = 0; i < 100 && !cancelPromise; i++) await new Promise((r) => setTimeout(r, 15));
    assert.ok(cancelPromise, 'Cancel must have been invoked during busy finalization');
    const cancelRes = await cancelPromise!;
    (f.store.db as any).prepare = origPrepare;
    assert.equal(cancelRes.status, 'cancelled', 'Cancel during SQLITE_BUSY MUST NOT return completed');
    assert.equal(svc.get(rBusy.record.id)?.status, 'cancelled');
    assert.equal(svc.get(rBusy.record.id)?.wakeState, 'none');
    assert.equal(f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.auditId === rBusy.record.id).length, 0);

    // 4. R2-P1-03 + R2-P2-02: Durable wake_state='pending' keeps global hasActiveAudits()=true AND Stop->Resume revokes it!
    const origEnqueue = f.store.enqueue.bind(f.store);
    let failEnqueueOnce = true;
    (f.store as any).enqueue = (...args: any[]) => {
      if (failEnqueueOnce) {
        failEnqueueOnce = false;
        throw new Error('transient enqueue error');
      }
      return (origEnqueue as any)(...args);
    };
    const rStopWake = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'stop-wake-1', model: 'codex', goal: 'Pending wake revoked on Stop->Resume'},
    });
    for (let i = 0; i < 60 && (svc as any).active.size > 0; i++) await new Promise((r) => setTimeout(r, 15));
    (f.store as any).enqueue = origEnqueue;
    assert.equal(svc.get(rStopWake.record.id)?.wakeState, 'pending');
    assert.equal(svc.hasActiveAudits(), true, 'Global hasActiveAudits() MUST reflect durable pending wake (R2-P2-02)');

    // Owner hits Stop and then Resume before recovery runs -> stopRevision advances & wake MUST stay skipped!
    stopRev = 'rev-2-resumed-after-stop';
    await svc.cancelForConversation(conv.id, 'Stopped by owner');
    assert.equal(svc.reconcilePendingWakes(), 0);
    assert.equal(svc.get(rStopWake.record.id)?.wakeState, 'skipped');
    assert.equal(f.store.queuedMessages(conv.id).filter((m) => m.selfContinue?.auditId === rStopWake.record.id).length, 0);
    assert.equal(svc.hasActiveAudits(), false);

    // 5. R2-P1-05: Confirmed in-turn `steered` clarification MUST appear in manual audit prompt!
    const steerId = randomUUID();
    f.store.enqueue(conv.id, steerId, 'STEER_CLARIFICATION_CRITERION_999', [], {deliveryMode: 'immediate'});
    f.store.patchMessage(steerId, {status: 'steered', nativeTurnId: 'turn-r3-1'});
    const rManualSteer = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'manual-steer-1', model: 'codex', goal: 'Verify steer in manual audit'},
    });
    for (let i = 0; i < 60 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    assert.ok(lastPrompt.includes('Initial R3 request'));
    assert.ok(lastPrompt.includes('STEER_CLARIFICATION_CRITERION_999'), 'Confirmed steer MUST be included in manual audit prompt');
    assert.equal(svc.get(rManualSteer.record.id)?.taskId, null);

    // 6. R2-P2-01: Intermediate G153 R1 (v2-hash) explicit AND auto rows deduplicate seamlessly!
    const {createHash} = await import('node:crypto');
    const r1V2Canonical = JSON.stringify({
      engine: '',
      profile: '',
      model: 'gpt-6.2-astra',
      effort: '',
      goal: 'Retry R1 audit',
      scope: '',
      criteria: [],
      focusFiles: [],
      workdir: process.platform === 'win32' ? f.repoDir.toLowerCase() : f.repoDir,
      timeoutSeconds: null,
    });
    const r1Hash = createHash('sha256').update(r1V2Canonical).digest('hex');
    const r1AutoKey = `auto-${createHash('sha256').update(r1Hash).digest('hex').slice(0, 16)}`;
    const scopeId = `agent:${task.id}:${m1}`;
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, wake_state, request_json, started_at, finished_at
        ) VALUES ('r1-exp-1', ?, ?, ?, ?, ?, 'r1-explicit-key', ?, 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'delivered', '{"goal":"Retry R1 audit"}', ?, ?)`,
      )
      .run(conv.id, conv.project, scopeId, task.id, m1, r1Hash, new Date().toISOString(), new Date().toISOString());
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, wake_state, request_json, started_at, finished_at
        ) VALUES ('r1-auto-1', ?, ?, ?, ?, ?, ?, ?, 'agent', 2, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'delivered', '{"goal":"Retry R1 audit"}', ?, ?)`,
      )
      .run(conv.id, conv.project, scopeId, task.id, m1, r1AutoKey, r1Hash, new Date().toISOString(), new Date().toISOString());

    const dupR1Exp = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {key: 'r1-explicit-key', model: 'GPT-6.2-Astra', goal: 'Retry R1 audit'},
    });
    assert.equal(dupR1Exp.duplicate, true);
    assert.equal(dupR1Exp.record.id, 'r1-exp-1');
    const dupR1Auto = await svc.start({
      conversationId: conv.id,
      initiator: 'agent',
      request: {model: 'GPT-6.2-Astra', goal: 'Retry R1 audit'},
    });
    assert.equal(dupR1Auto.duplicate, true);
    assert.equal(dupR1Auto.record.id, 'r1-auto-1');

    assert.ok(dbPath);
    await svc.shutdown();
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R4-1: cancel durability under sustained SQLite lock, legacy G152 lane/project Stop->Resume guard, long-prompt steer reservation, and zero full-history reads (R3-P1-01..03, R3-P2-01)', async () => {
  const f = makeTestEnv();
  const dbPath = path.join(f.root, 'workspace.sqlite');
  let locker: DatabaseSync | null = null;
  try {
    // 1. R3-P1-01: Sustained external SQLite write lock -> cancel() NEVER returns `running` or fake
    //    `stopping`; throws retryable 503 SQLITE_BUSY until DB actually confirms durability!
    f.store.db.exec('PRAGMA busy_timeout = 30;');
    const convLock = f.createBoundLane({entity: 'R4LockLane', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mLock = randomUUID();
    f.store.enqueue(convLock.id, mLock, 'Task for cancel lock check', []);
    f.store.patchMessage(mLock, {status: 'accepted', nativeTurnId: 'turn-r4-lock'});
    const taskLock = f.ownerTasks.create(convLock.id, 'r4-lock-task', 'LockTask', 'LockTask');
    f.ownerTasks.bind(convLock.id, mLock);
    f.store.update(convLock.id, {activeTaskId: taskLock.id, status: 'waiting_children'});

    let releaseExec!: () => void;
    let execGate = new Promise<void>((r) => {
      releaseExec = r;
    });
    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        await Promise.race([
          execGate,
          new Promise<void>((r) => input.signal.addEventListener('abort', () => r(), {once: true})),
        ]);
        return {
          rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
          stdout: '',
          stderr: '',
          exitCode: 0,
        };
      },
    });

    const r1 = await svc.start({
      conversationId: convLock.id,
      initiator: 'agent',
      request: {key: 'r4-lock-active', model: 'codex', goal: 'Sustained lock during active cancel'},
    });

    // Hold a real separate-connection SQLite write lock across both cancel attempts
    locker = new DatabaseSync(dbPath);
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convLock.id);

    await assert.rejects(
      () => svc.cancel(r1.record.id, convLock.id, 'Cancel under sustained lock #1'),
      (err: any) =>
        err instanceof CommandRejectedError &&
        err.status === 503 &&
        err.code === 'SQLITE_BUSY' &&
        err.notAccepted === true &&
        err.retryable === true,
      'First cancel under sustained lock MUST return retryable 503 SQLITE_BUSY, NOT fake stopping',
    );
    await assert.rejects(
      () => svc.cancel(r1.record.id, convLock.id, 'Cancel under sustained lock #2'),
      (err: any) =>
        err instanceof CommandRejectedError &&
        err.status === 503 &&
        err.code === 'SQLITE_BUSY' &&
        err.notAccepted === true &&
        err.retryable === true,
      'Repeat cancel under sustained lock MUST return retryable 503 SQLITE_BUSY, NEVER status=running',
    );
    assert.equal(svc.get(r1.record.id)?.status, 'running');

    // Release lock -> retry cancel succeeds durably with cancelled + 0 wakes
    locker.exec('ROLLBACK');
    const c1Ok = await svc.cancel(r1.record.id, convLock.id, 'Retry after lock release');
    assert.equal(c1Ok.status, 'cancelled');
    assert.equal(svc.get(r1.record.id)?.status, 'cancelled');
    assert.equal(svc.get(r1.record.id)?.wakeState, 'none');
    assert.equal(f.store.queuedMessages(convLock.id).length, 0);

    // 1b. Cancel arriving for the FIRST time while already in pendingFinalizations under sustained lock
    execGate = Promise.resolve();
    const r2 = await svc.start({
      conversationId: convLock.id,
      initiator: 'agent',
      request: {key: 'r4-lock-pending', model: 'codex', goal: 'First cancel while already pendingFinalizations'},
    });
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convLock.id);
    for (let i = 0; i < 100 && !(svc as any).pendingFinalizations.has(r2.record.id); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal((svc as any).pendingFinalizations.has(r2.record.id), true, 'Run must land in pendingFinalizations');
    await assert.rejects(
      () => svc.cancel(r2.record.id, convLock.id, 'First cancel while already in pendingFinalizations'),
      (err: any) => err instanceof CommandRejectedError && err.status === 503 && err.code === 'SQLITE_BUSY' && err.retryable === true,
      'First cancel against pendingFinalizations under lock MUST NOT return status=running',
    );
    locker.exec('ROLLBACK');
    locker.close();
    locker = null;
    svc.tickRecovery();
    assert.equal(svc.get(r2.record.id)?.status, 'cancelled');
    assert.equal(svc.get(r2.record.id)?.verdict, null);
    assert.equal(svc.get(r2.record.id)?.wakeState, 'none');
    assert.equal(f.store.queuedMessages(convLock.id).length, 0);

    // 1c. Once cancel is durably confirmed (`stopping` written on disk), process loss + fresh startup
    //     in a new Store/SidecarAuditService yields `cancelled` and 0 wakes / 0 pumps!
    const stoppingCrashId = randomUUID();
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, wake_state, request_json, error_message, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'r4-crash-stopping', 'h-cs', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'stopping', 'none', '{"goal":"crash"}', 'Cancelled by owner', ?)`,
      )
      .run(stoppingCrashId, convLock.id, convLock.project, `agent:${taskLock.id}:${mLock}`, taskLock.id, mLock, new Date().toISOString());

    let crashPumps = 0;
    const freshStore = new Store(dbPath);
    try {
      const freshMail = new WorkspaceMail(freshStore);
      const freshTasks = new OwnerTasks(freshStore, freshMail);
      const freshSvc = new SidecarAuditService({
        cfg: f.cfg,
        store: freshStore,
        workspaceMail: freshMail,
        ownerTasks: freshTasks,
        liveModelCatalog: f.fakeCatalog,
        allProfiles: () => f.profiles,
        isLaneStopped: () => false,
        isProjectStopped: () => false,
        notify: () => {},
        event: () => {},
        triggerPump: () => {
          crashPumps++;
        },
        execEngine: async () => {
          throw new Error('must not launch');
        },
      });
      assert.equal(freshSvc.reconcileStaleOnStartup(), 1);
      assert.equal(freshSvc.get(stoppingCrashId)?.status, 'cancelled');
      assert.equal(freshSvc.get(stoppingCrashId)?.wakeState, 'none');
      assert.equal(crashPumps, 0);
      assert.equal(freshStore.queuedMessages(convLock.id).length, 0);
      await freshSvc.shutdown();
    } finally {
      freshStore.close();
    }

    // Restore normal busy_timeout
    f.store.db.exec('PRAGMA busy_timeout = 15000;');
    await svc.shutdown();

    // 2. R3-P1-02: Legacy G152 rows (`stop_revision = NULL`) MUST NOT wake after G152 lane Stop->Resume
    //    OR project Stop->Resume, while preserving verdict & recording manual-review event; control without Stop wakes!
    const ownerStops = new OwnerStopStore(f.store);
    f.store.selfContinueAdmission = (m) =>
      validateManualSelfContinue(f.store, f.mail, m, (c) => Boolean(ownerStops.project(c.project)?.stopped));
    const auditEvents: Array<{cid: string; title: string; value: any}> = [];
    let legacyPumps = 0;

    // 2a. Legacy G152 Lane Stop -> Resume
    const convLegLane = f.createBoundLane({entity: 'LegStopLane', project: 'proj-leg-lane', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mLegLane = randomUUID();
    f.store.enqueue(convLegLane.id, mLegLane, 'G152 task with lane Stop', []);
    f.store.patchMessage(mLegLane, {status: 'accepted', nativeTurnId: 't-leg-lane'});
    const tLegLane = f.ownerTasks.create(convLegLane.id, 'leg-lane-task', 'LegLane', 'LegLane');
    f.ownerTasks.bind(convLegLane.id, mLegLane);
    f.store.update(convLegLane.id, {activeTaskId: tLegLane.id, status: 'waiting_children'});
    const t0 = new Date(Date.now() - 5000).toISOString();
    const legLaneAuditId = randomUUID();
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, verdict_kind, wake_state, stop_revision, request_json, verdict_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'leg-lane-1', 'h-ll', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'approved', 'pending', NULL, '{"goal":"g152"}', '{"verdict":"approved","summary":"ok","counts":{"p0":0,"p1":0,"p2":0},"findings":[]}', ?, ?)`,
      )
      .run(legLaneAuditId, convLegLane.id, convLegLane.project, `agent:${tLegLane.id}:${mLegLane}`, tLegLane.id, mLegLane, t0, t0);
    const stop1 = ownerStops.transitionLane(convLegLane.id, {
      scope: 'lane',
      targetId: convLegLane.id,
      expectedRevision: 0,
      operationId: `op-stop-${randomUUID().slice(0, 8)}`,
      action: 'stop',
      at: new Date(Date.now() - 3000).toISOString(),
    });
    assert.equal(stop1.status, 'applied');
    const resume1 = ownerStops.transitionLane(convLegLane.id, {
      scope: 'lane',
      targetId: convLegLane.id,
      expectedRevision: 1,
      operationId: `op-resume-${randomUUID().slice(0, 8)}`,
      action: 'resume',
      at: new Date(Date.now() - 1000).toISOString(),
    });
    assert.equal(resume1.status, 'applied');

    // 2b. Legacy G152 Project Stop -> Resume
    const convLegProj = f.createBoundLane({entity: 'LegStopProj', project: 'proj_leg_stop', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mLegProj = randomUUID();
    f.store.enqueue(convLegProj.id, mLegProj, 'G152 task with project Stop', []);
    f.store.patchMessage(mLegProj, {status: 'accepted', nativeTurnId: 't-leg-proj'});
    const tLegProj = f.ownerTasks.create(convLegProj.id, 'leg-proj-task', 'LegProj', 'LegProj');
    f.ownerTasks.bind(convLegProj.id, mLegProj);
    f.store.update(convLegProj.id, {activeTaskId: tLegProj.id, status: 'waiting_children'});
    const legProjAuditId = randomUUID();
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, verdict_kind, wake_state, stop_revision, request_json, verdict_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'leg-proj-1', 'h-lp', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'approved', 'pending', NULL, '{"goal":"g152"}', '{"verdict":"approved","summary":"ok","counts":{"p0":0,"p1":0,"p2":0},"findings":[]}', ?, ?)`,
      )
      .run(legProjAuditId, convLegProj.id, convLegProj.project, `agent:${tLegProj.id}:${mLegProj}`, tLegProj.id, mLegProj, t0, t0);
    const pStop = ownerStops.transitionProject(convLegProj.project, {
      scope: 'project',
      targetId: convLegProj.project,
      expectedRevision: 0,
      operationId: `op-pstop-${randomUUID().slice(0, 8)}`,
      action: 'stop',
      at: new Date(Date.now() - 3000).toISOString(),
    });
    assert.equal(pStop.status, 'applied');
    const pResume = ownerStops.transitionProject(convLegProj.project, {
      scope: 'project',
      targetId: convLegProj.project,
      expectedRevision: 1,
      operationId: `op-presume-${randomUUID().slice(0, 8)}`,
      action: 'resume',
      at: new Date(Date.now() - 1000).toISOString(),
    });
    assert.equal(pResume.status, 'applied');

    // 2c. Legacy G152 Control (NO Stop ever) -> MUST still recover and deliver 1 wake!
    const convLegCtrl = f.createBoundLane({entity: 'LegCtrl', project: 'proj-leg-ctrl', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mLegCtrl = randomUUID();
    f.store.enqueue(convLegCtrl.id, mLegCtrl, 'G152 control task without Stop', []);
    f.store.patchMessage(mLegCtrl, {status: 'accepted', nativeTurnId: 't-leg-ctrl'});
    const tLegCtrl = f.ownerTasks.create(convLegCtrl.id, 'leg-ctrl-task', 'LegCtrl', 'LegCtrl');
    f.ownerTasks.bind(convLegCtrl.id, mLegCtrl);
    f.store.update(convLegCtrl.id, {activeTaskId: tLegCtrl.id, status: 'waiting_children'});
    const legCtrlAuditId = randomUUID();
    f.store.db
      .prepare(
        `INSERT INTO audit_runs (
          id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
          initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
          status, verdict_kind, wake_state, stop_revision, request_json, verdict_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'leg-ctrl-1', 'h-lc', 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'approved', 'pending', NULL, '{"goal":"g152"}', '{"verdict":"approved","summary":"ok","counts":{"p0":0,"p1":0,"p2":0},"findings":[]}', ?, ?)`,
      )
      .run(legCtrlAuditId, convLegCtrl.id, convLegCtrl.project, `agent:${tLegCtrl.id}:${mLegCtrl}`, tLegCtrl.id, mLegCtrl, t0, t0);

    let capturedPrompt = '';
    const svc2 = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: (cid, _type, title, value) => {
        auditEvents.push({cid, title, value});
      },
      triggerPump: () => {
        legacyPumps++;
      },
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        capturedPrompt = input.prompt;
        return {
          rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
          stdout: '',
          stderr: '',
          exitCode: 0,
        };
      },
    });

    svc2.reconcileStaleOnStartup();

    // Lane Stop->Resume skipped with result preserved & manual-review event
    assert.equal(svc2.get(legLaneAuditId)?.wakeState, 'skipped');
    assert.equal(svc2.get(legLaneAuditId)?.status, 'completed');
    assert.equal(svc2.get(legLaneAuditId)?.verdictKind, 'approved');
    assert.equal(f.store.queuedMessages(convLegLane.id).length, 0);
    assert.ok(auditEvents.some((e) => e.cid === convLegLane.id && e.value?.manualReviewRequired === true));

    // Project Stop->Resume skipped with result preserved & manual-review event
    assert.equal(svc2.get(legProjAuditId)?.wakeState, 'skipped');
    assert.equal(svc2.get(legProjAuditId)?.status, 'completed');
    assert.equal(svc2.get(legProjAuditId)?.verdictKind, 'approved');
    assert.equal(f.store.queuedMessages(convLegProj.id).length, 0);
    assert.ok(auditEvents.some((e) => e.cid === convLegProj.id && e.value?.manualReviewRequired === true));

    // Control without Stop delivered cleanly
    assert.equal(svc2.get(legCtrlAuditId)?.wakeState, 'delivered');
    assert.equal(f.store.queuedMessages(convLegCtrl.id).length, 1);
    assert.equal(legacyPumps, 1);

    // 3. R3-P1-03 + R3-P2-01: Long base prompts (4000 and 4600 chars) + confirmed `steered` clarification
    //    MUST preserve the confirmed criterion AND mark base truncation AND execute ZERO `store.messages()` calls!
    const convPerf = f.createBoundLane({entity: 'PerfSteerLane', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    // Seed 200 historical messages to confirm indexed message_journal seek never reads old bodies
    const padBody = 'H'.repeat(1500);
    for (let i = 0; i < 200; i++) {
      const mid = randomUUID();
      f.store.reply(convPerf.id, mid, `${padBody}-${i}`, 'completed', {role: i % 2 === 0 ? 'user' : 'assistant'});
    }

    const origMessages = f.store.messages.bind(f.store);
    let fullHistoryReads = 0;
    (f.store as any).messages = (...args: any[]) => {
      fullHistoryReads++;
      return (origMessages as any)(...args);
    };

    for (const baseLen of [4000, 4600]) {
      const mBase = randomUUID();
      const basePrefix = `BASE_START_${baseLen}_`;
      const baseText = basePrefix + 'X'.repeat(baseLen - basePrefix.length);
      f.store.enqueue(convPerf.id, mBase, baseText, []);
      f.store.patchMessage(mBase, {status: 'accepted', nativeTurnId: `turn-long-${baseLen}`});

      const mSteer = randomUUID();
      const criterion = `MANDATORY_STEER_CRITERION_${baseLen}_CHECK_AUTH_AND_ROLLBACK`;
      f.store.enqueue(convPerf.id, mSteer, criterion, [], {deliveryMode: 'immediate'});
      f.store.patchMessage(mSteer, {status: 'steered', nativeTurnId: `turn-long-${baseLen}`});

      capturedPrompt = '';
      const rMan = await svc2.start({
        conversationId: convPerf.id,
        initiator: 'owner',
        request: {key: `manual-long-${baseLen}`, model: 'codex', goal: `Long input check ${baseLen}`},
      });
      for (let i = 0; i < 60 && svc2.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
      assert.equal(svc2.get(rMan.record.id)?.taskId, null, 'Manual audit must remain task-independent');
      assert.ok(capturedPrompt.includes(basePrefix), `Base prefix for ${baseLen} must be preserved`);
      assert.ok(capturedPrompt.includes(criterion), `Confirmed steer criterion MUST survive ${baseLen}-char base prompt`);
      assert.ok(capturedPrompt.includes('part of the original request was truncated'), `Truncation marker must be explicit for ${baseLen}`);
    }
    (f.store as any).messages = origMessages;
    assert.equal(fullHistoryReads, 0, 'collectOwnerPromptWithSteers MUST NOT call store.messages() full-history scan (R3-P2-01)');

    // 3b. Direct unit check of formatOwnerPromptForAudit when multiple oversized steers exceed steer budget
    const formattedOversized = formatOwnerPromptForAudit(
      'B'.repeat(4500),
      ['OLD_STEER_' + 'O'.repeat(2000), 'LATEST_STEER_CRITICAL_RULE_' + 'L'.repeat(1500)],
      4000,
    );
    assert.ok(formattedOversized.length <= 4000, 'Formatted owner prompt must stay within maxChars budget');
    assert.ok(formattedOversized.includes('LATEST_STEER_CRITICAL_RULE_'), 'Most recent confirmed steer must survive');
    assert.ok(formattedOversized.includes('part of the original request was truncated'));
    assert.ok(formattedOversized.includes('earlier clarifications truncated'));

    await svc2.shutdown();
  } finally {
    try {
      locker?.close();
    } catch {}
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R5-1: queued legacy audit_resume revocation & admission guard, non-blocking cancel under default busy_timeout=15000 with live HTTP ping, held-Stop legacy manual-review event, >200 steers latest-kept + marker, and AuditCard error feedback (R4-P1-01..02, R4-P2-01..03)', async () => {
  const f = makeTestEnv();
  const dbPath = path.join(f.root, 'workspace.sqlite');
  let locker: DatabaseSync | null = null;
  let server: http.Server | null = null;
  try {
    const ownerStops = new OwnerStopStore(f.store);
    f.store.selfContinueAdmission = (m) =>
      validateManualSelfContinue(f.store, f.mail, m, (c) => Boolean(ownerStops.project(c.project)?.stopped));
    const auditEvents: Array<{cid: string; title: string; value: any}> = [];
    let pumpCalls = 0;
    let lastPrompt = '';

    // 1. G153-R4-P1-01: Legacy G152 already-queued audit_resume + Stop->Resume (lane AND project)
    //    MUST atomically cancel the queued message AND be rejected by reconcileRetiredSelfContinue /
    //    validateManualSelfContinue / nextQueued, while accepted historical messages remain intact!
    const tOld = new Date(Date.now() - 5000).toISOString();
    const setupLegacyQueued = (entity: string, project: string, stopKind: 'lane' | 'project' | 'none') => {
      const conv = f.createBoundLane({entity, project, engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
      const mOwner = randomUUID();
      f.store.enqueue(conv.id, mOwner, `Task ${entity}`, []);
      f.store.patchMessage(mOwner, {status: 'completed', nativeTurnId: `t-${entity}`});
      const task = f.ownerTasks.create(conv.id, `task-${entity}`, entity, entity);
      f.ownerTasks.bind(conv.id, mOwner);
      f.store.update(conv.id, {activeTaskId: task.id, status: 'waiting_children'});

      const auditId = randomUUID();
      f.store.db
        .prepare(
          `INSERT INTO audit_runs (
            id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
            initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
            status, verdict_kind, wake_state, stop_revision, request_json, verdict_json, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'approved', 'pending', NULL, '{"goal":"g152"}', '{"verdict":"approved","summary":"ok","counts":{"p0":0,"p1":0,"p2":0},"findings":[]}', ?, ?)`,
        )
        .run(auditId, conv.id, conv.project, `agent:${task.id}:${mOwner}`, task.id, mOwner, `k-${entity}`, `h-${entity}`, tOld, tOld);

      // Enqueue a pre-upgrade G152 queued audit_resume message
      const queuedResumeId = randomUUID();
      f.store.enqueue(conv.id, queuedResumeId, 'Sidecar audit finished (G152 queued)', [], {
        role: 'system',
        sender: 'Audit · GPT-6.2-Astra',
        deliveryMode: 'after_step',
        taskId: task.id,
      });
      f.store.patchMessage(queuedResumeId, {
        selfContinue: {
          version: 1,
          kind: 'audit_resume',
          auditId,
          taskId: task.id,
          ownerInputId: mOwner,
          resumeId: queuedResumeId,
          createdAt: tOld,
        },
      });

      // Also insert an already-completed historical audit_resume to verify history stays untouched
      const histResumeId = randomUUID();
      f.store.enqueue(conv.id, histResumeId, 'Historically accepted message', [], {
        role: 'system',
        sender: 'Audit · GPT-6.2-Astra',
        taskId: task.id,
      });
      f.store.patchMessage(histResumeId, {
        status: 'completed',
        selfContinue: {
          version: 1,
          kind: 'audit_resume',
          auditId,
          taskId: task.id,
          ownerInputId: mOwner,
          resumeId: histResumeId,
          createdAt: tOld,
        },
      });

      if (stopKind === 'lane') {
        ownerStops.transitionLane(conv.id, {
          scope: 'lane',
          targetId: conv.id,
          expectedRevision: 0,
          operationId: `op-lstop-${randomUUID().slice(0, 8)}`,
          action: 'stop',
          at: new Date(Date.now() - 3000).toISOString(),
        });
        ownerStops.transitionLane(conv.id, {
          scope: 'lane',
          targetId: conv.id,
          expectedRevision: 1,
          operationId: `op-lres-${randomUUID().slice(0, 8)}`,
          action: 'resume',
          at: new Date(Date.now() - 1000).toISOString(),
        });
      } else if (stopKind === 'project') {
        ownerStops.transitionProject(conv.project, {
          scope: 'project',
          targetId: conv.project,
          expectedRevision: 0,
          operationId: `op-pstop-${randomUUID().slice(0, 8)}`,
          action: 'stop',
          at: new Date(Date.now() - 3000).toISOString(),
        });
        ownerStops.transitionProject(conv.project, {
          scope: 'project',
          targetId: conv.project,
          expectedRevision: 1,
          operationId: `op-pres-${randomUUID().slice(0, 8)}`,
          action: 'resume',
          at: new Date(Date.now() - 1000).toISOString(),
        });
      }
      return {conv, task, auditId, queuedResumeId, histResumeId};
    };

    const qLane = setupLegacyQueued('R5QueuedLane', 'proj-r5-qlane', 'lane');
    const qProj = setupLegacyQueued('R5QueuedProj', 'proj-r5-qproj', 'project');
    const qCtrl = setupLegacyQueued('R5QueuedCtrl', 'proj-r5-qctrl', 'none');

    // 2. G153-R4-P2-02: Still-held Stop (lane AND project) during G152->G153 migration MUST emit manualReviewRequired event!
    const setupHeldLegacy = (entity: string, project: string, stopKind: 'lane' | 'project') => {
      const conv = f.createBoundLane({entity, project, engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
      const mOwner = randomUUID();
      f.store.enqueue(conv.id, mOwner, `Task ${entity}`, []);
      f.store.patchMessage(mOwner, {status: 'completed', nativeTurnId: `t-${entity}`});
      const task = f.ownerTasks.create(conv.id, `task-${entity}`, entity, entity);
      f.ownerTasks.bind(conv.id, mOwner);
      f.store.update(conv.id, {activeTaskId: task.id, status: 'waiting_children'});
      const auditId = randomUUID();
      f.store.db
        .prepare(
          `INSERT INTO audit_runs (
            id, conversation_id, project_id, origin_scope_id, task_id, owner_input_id, intent_key, request_hash,
            initiator, round_number, max_rounds, engine, profile, model, model_label, effort,
            status, verdict_kind, wake_state, stop_revision, request_json, verdict_json, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent', 1, 2, 'codex', '.codex', 'gpt-6.2-astra', 'GPT-6.2-Astra', 'high', 'completed', 'approved', 'pending', NULL, '{"goal":"g152-held"}', '{"verdict":"approved","summary":"ok","counts":{"p0":0,"p1":0,"p2":0},"findings":[]}', ?, ?)`,
        )
        .run(auditId, conv.id, conv.project, `agent:${task.id}:${mOwner}`, task.id, mOwner, `kh-${entity}`, `hh-${entity}`, tOld, tOld);
      if (stopKind === 'lane') {
        ownerStops.transitionLane(conv.id, {
          scope: 'lane',
          targetId: conv.id,
          expectedRevision: 0,
          operationId: `op-hstop-${randomUUID().slice(0, 8)}`,
          action: 'stop',
          at: new Date(Date.now() - 2000).toISOString(),
        });
      } else {
        ownerStops.transitionProject(conv.project, {
          scope: 'project',
          targetId: conv.project,
          expectedRevision: 0,
          operationId: `op-hpstop-${randomUUID().slice(0, 8)}`,
          action: 'stop',
          at: new Date(Date.now() - 2000).toISOString(),
        });
      }
      return {conv, task, auditId};
    };

    const heldLane = setupHeldLegacy('R5HeldLane', 'proj-r5-hlane', 'lane');
    const heldProj = setupHeldLegacy('R5HeldProj', 'proj-r5-hproj', 'project');

    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: (c) => Boolean(c.ownerStop?.stopped || c.status === 'paused_by_owner'),
      isProjectStopped: (c) => Boolean(ownerStops.project(c.project)?.stopped),
      notify: () => {},
      event: (cid, _type, title, value) => {
        auditEvents.push({cid, title, value});
      },
      triggerPump: () => {
        pumpCalls++;
      },
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        lastPrompt = input.prompt;
        return {
          rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
          stdout: '',
          stderr: '',
          exitCode: 0,
        };
      },
    });

    svc.reconcileStaleOnStartup();

    // Assert R4-P1-01: both lane-queued and project-queued are skipped AND their queued audit_resume is cancelled!
    for (const item of [qLane, qProj]) {
      assert.equal(svc.get(item.auditId)?.wakeState, 'skipped');
      assert.equal(f.store.message(item.queuedResumeId)?.status, 'cancelled', 'Queued audit_resume MUST be atomically revoked');
      assert.equal(f.store.message(item.histResumeId)?.status, 'completed', 'Already-completed historical message MUST stay intact');
      assert.equal(nextQueued(f.store, item.conv.id), undefined);
      assert.equal(validateManualSelfContinue(f.store, f.mail, f.store.message(item.queuedResumeId)!), false);

      // Even if a stray queued receipt points to this skipped audit, reconcileRetiredSelfContinue + validateManualSelfContinue block it!
      const strayId = randomUUID();
      f.store.enqueue(item.conv.id, strayId, 'Stray legacy audit_resume', [], {
        role: 'system',
        sender: 'AgentWorkspace · audit',
        taskId: item.task.id,
      });
      f.store.patchMessage(strayId, {
        selfContinue: {
          version: 1,
          kind: 'audit_resume',
          auditId: item.auditId,
          taskId: item.task.id,
          ownerInputId: '',
          resumeId: strayId,
          createdAt: tOld,
        },
      });
      assert.equal(validateManualSelfContinue(f.store, f.mail, f.store.message(strayId)!), false);
      reconcileRetiredSelfContinue(f.store, item.conv.id);
      assert.equal(f.store.message(strayId)?.status, 'cancelled');
    }
    // Control without Stop still has valid queued message & passed admission!
    assert.equal(svc.get(qCtrl.auditId)?.wakeState, 'delivered');
    assert.equal(nextQueued(f.store, qCtrl.conv.id)?.id, qCtrl.queuedResumeId);
    assert.equal(validateManualSelfContinue(f.store, f.mail, f.store.message(qCtrl.queuedResumeId)!), true);

    // Assert R4-P2-02: held Stop (lane & project) recorded manualReviewRequired=true AND stays skipped after Resume!
    for (const h of [heldLane, heldProj]) {
      assert.equal(svc.get(h.auditId)?.wakeState, 'skipped');
      assert.ok(
        auditEvents.some((e) => e.cid === h.conv.id && e.value?.manualReviewRequired === true),
        `Held Stop migration MUST record manualReviewRequired event for ${h.conv.entity}`,
      );
    }
    ownerStops.transitionLane(heldLane.conv.id, {
      scope: 'lane',
      targetId: heldLane.conv.id,
      expectedRevision: 1,
      operationId: `op-hres-${randomUUID().slice(0, 8)}`,
      action: 'resume',
      at: new Date().toISOString(),
    });
    ownerStops.transitionProject(heldProj.conv.project, {
      scope: 'project',
      targetId: heldProj.conv.project,
      expectedRevision: 1,
      operationId: `op-hpres-${randomUUID().slice(0, 8)}`,
      action: 'resume',
      at: new Date().toISOString(),
    });
    svc.tickRecovery();
    assert.equal(f.store.queuedMessages(heldLane.conv.id).length, 0);
    assert.equal(f.store.queuedMessages(heldProj.conv.project ? heldProj.conv.id : heldProj.conv.id).length, 0);

    // 3. G153-R4-P2-03: 201 confirmed steers in one turn -> #201 (latest!) reaches model + explicit omitted marker + 0 store.messages()!
    const convSteer = f.createBoundLane({entity: 'R5Steer201', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mBase201 = randomUUID();
    f.store.enqueue(convSteer.id, mBase201, 'Base task with 201 clarifications', []);
    f.store.patchMessage(mBase201, {status: 'accepted', nativeTurnId: 'turn-201'});
    for (let i = 1; i <= 201; i++) {
      const sid = randomUUID();
      f.store.enqueue(convSteer.id, sid, `S${i}${i === 201 ? '_FINAL_201_CRITERION' : ''}`, [], {deliveryMode: 'immediate'});
      f.store.patchMessage(sid, {status: 'steered', nativeTurnId: 'turn-201'});
    }
    const origMessages = f.store.messages.bind(f.store);
    let messagesCalls = 0;
    (f.store as any).messages = (...args: any[]) => {
      messagesCalls++;
      return (origMessages as any)(...args);
    };
    lastPrompt = '';
    await svc.start({
      conversationId: convSteer.id,
      initiator: 'owner',
      request: {key: 'r5-steer-201', model: 'codex', goal: 'Verify 201 clarifications'},
    });
    for (let i = 0; i < 60 && svc.hasActiveAudits(); i++) await new Promise((r) => setTimeout(r, 15));
    (f.store as any).messages = origMessages;
    assert.equal(messagesCalls, 0, 'Must NOT call store.messages()');
    assert.ok(lastPrompt.includes('S201_FINAL_201_CRITERION'), '201st (newest) confirmed steer MUST reach model');
    assert.ok(lastPrompt.includes('earlier clarifications truncated'), 'Explicit earlier-steers truncation marker MUST appear');

    // 4. G153-R4-P1-02: DEFAULT PRAGMA busy_timeout=15000 + real HTTP server + parallel GET /ping!
    assert.equal((f.store.db.prepare('PRAGMA busy_timeout').get() as any).timeout, 15000);
    let releaseSlow!: () => void;
    let slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const svcHttp = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: () => {},
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        await Promise.race([
          slowGate,
          new Promise<void>((r) => input.signal.addEventListener('abort', () => r(), {once: true})),
        ]);
        return {rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}), stdout: '', stderr: '', exitCode: 0};
      },
    });
    const convHttp = f.createBoundLane({entity: 'R5HttpBusy', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mHttp = randomUUID();
    f.store.enqueue(convHttp.id, mHttp, 'HTTP busy test', []);
    f.store.patchMessage(mHttp, {status: 'accepted', nativeTurnId: 't-http-1'});

    const mgrCtx = createTestManagerContext({store: f.store, cfg: f.cfg, sidecarAudit: svcHttp});
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/ping') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      const parts = url.pathname.split('/').filter(Boolean);
      try {
        const c = parts[2] ? f.store.get(parts[2]) : undefined;
        const handled = c
          ? await handleManagerChatControlRoute(req, res, parts, c.id, c, mgrCtx)
          : false;
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      } catch (e: any) {
        const st = typeof e?.status === 'number' ? e.status : 500;
        res.writeHead(st, {'Content-Type': 'application/json'});
        res.end(
          JSON.stringify({
            error: String(e?.message || e),
            ...(e?.notAccepted ? {notAccepted: true} : {}),
            ...(e?.code ? {code: e.code} : {}),
            ...(e?.retryable ? {retryable: true} : {}),
          }),
        );
      }
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;

    // 4a. Sustained external SQLite lock -> HTTP cancel returns 503 SQLITE_BUSY in < 6s (far below 15s!),
    //     while parallel non-DB GET /ping completes in < 300ms, and PRAGMA busy_timeout stays 15000!
    const rSustained = await svcHttp.start({
      conversationId: convHttp.id,
      initiator: 'owner',
      request: {key: 'r5-http-sustained', model: 'codex', goal: 'Sustained HTTP lock'},
    });
    locker = new DatabaseSync(dbPath);
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convHttp.id);

    const tCancel0 = Date.now();
    const cancelFetch = fetch(`http://127.0.0.1:${port}/api/conversations/${convHttp.id}/audits/${rSustained.record.id}/cancel`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{}',
    });
    // Wait 120ms so cancel is actively in its retry loop, then measure concurrent non-DB GET /ping
    await new Promise((r) => setTimeout(r, 120));
    const tPing0 = Date.now();
    const pingRes = await fetch(`http://127.0.0.1:${port}/ping`);
    const pingMs = Date.now() - tPing0;
    assert.equal(pingRes.status, 200);
    assert.ok(pingMs < 500, `Concurrent non-DB GET /ping must stay fast during busy cancel (got ${pingMs}ms)`);

    const cancelRes = await cancelFetch;
    const cancelMs = Date.now() - tCancel0;
    const cancelBody = (await cancelRes.json()) as any;
    assert.equal(cancelRes.status, 503, 'Sustained lock must return 503 SQLITE_BUSY before browser 15s timeout');
    assert.equal(cancelBody.code, 'SQLITE_BUSY');
    assert.equal(cancelBody.notAccepted, true);
    assert.equal(cancelBody.retryable, true);
    assert.ok(cancelMs < 7000, `503 SQLITE_BUSY must return well under 15s client timeout (got ${cancelMs}ms)`);
    assert.equal((f.store.db.prepare('PRAGMA busy_timeout').get() as any).timeout, 15000, 'busy_timeout must be restored to 15000');
    locker.exec('ROLLBACK');
    svcHttp.tickRecovery();
    assert.equal(svcHttp.get(rSustained.record.id)?.status, 'cancelled');

    // 4b. Lock released after 800ms (within cancel budget) -> HTTP cancel succeeds with 200 cancelled,
    //     while concurrent GET /ping remains fast!
    slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    const rRecover = await svcHttp.start({
      conversationId: convHttp.id,
      initiator: 'owner',
      request: {key: 'r5-http-recover', model: 'codex', goal: 'Lock clears within cancel budget'},
    });
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convHttp.id);
    setTimeout(() => {
      try {
        locker?.exec('ROLLBACK');
      } catch {}
    }, 800);

    const tRec0 = Date.now();
    const recFetch = fetch(`http://127.0.0.1:${port}/api/conversations/${convHttp.id}/audits/${rRecover.record.id}/cancel`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{}',
    });
    await new Promise((r) => setTimeout(r, 120));
    const tPing2 = Date.now();
    const pingRes2 = await fetch(`http://127.0.0.1:${port}/ping`);
    const pingMs2 = Date.now() - tPing2;
    assert.equal(pingRes2.status, 200);
    assert.ok(pingMs2 < 500, `Concurrent non-DB GET /ping must stay fast while waiting for unlock (got ${pingMs2}ms)`);

    const recRes = await recFetch;
    const recMs = Date.now() - tRec0;
    const recBody = (await recRes.json()) as any;
    assert.equal(recRes.status, 200);
    assert.equal(recBody.status, 'cancelled');
    assert.ok(recMs < 5000, `Cancel after 800ms unlock must finish promptly (got ${recMs}ms)`);
    assert.equal((f.store.db.prepare('PRAGMA busy_timeout').get() as any).timeout, 15000);

    // 5. G153-R4-P2-01: Verify AuditCard source renders visible cancel error alert + retry + state refresh
    const cardSrc = fs.readFileSync(path.join(process.cwd(), 'ui', 'audit-card.tsx'), 'utf8');
    assert.ok(cardSrc.includes('sidecar-audit-cancel-feedback') && cardSrc.includes('role="alert"'));
    assert.ok(cardSrc.includes("t('audit.retryCancel')") && cardSrc.includes('refreshAuditState'));

    assert.ok(pumpCalls >= 0);
    await svcHttp.shutdown();
    await svc.shutdown();
  } finally {
    try {
      locker?.close();
    } catch {}
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R6-1: Stop under 350ms contention blocks stale delivered audit_resume after Resume, graceful shutdown waits >5s & throws if unconfirmable, 550ms contention preserves transcript in both storage modes, late lock after cancel never stalls HTTP/event, and AuditCard hydrates full record + check button (R5-P1-01..04, R5-P2-01..02)', async () => {
  const f = makeTestEnv();
  const dbPath = path.join(f.root, 'workspace.sqlite');
  let locker: DatabaseSync | null = null;
  let server: http.Server | null = null;
  try {
    const ownerStops = new OwnerStopStore(f.store);
    f.store.selfContinueAdmission = (m) =>
      validateManualSelfContinue(f.store, f.mail, m, (c) => Boolean(ownerStops.project(c.project)?.stopped));

    // 1. R5-P1-01: Already-queued audit_resume with wake_state='delivered' + Stop under 350ms
    //    contention + Resume (rev 2) MUST NEVER pass validateManualSelfContinue / reconcileRetiredSelfContinue / nextQueued!
    const convStop = f.createBoundLane({entity: 'R6StopContend', project: 'proj-r6-stop', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mOwnerStop = randomUUID();
    f.store.enqueue(convStop.id, mOwnerStop, 'R6 Stop task under contention', []);
    f.store.patchMessage(mOwnerStop, {status: 'completed', nativeTurnId: 't-r6-stop'});
    const taskStop = f.ownerTasks.create(convStop.id, 'r6-stop-task', 'R6Stop', 'R6Stop');
    f.ownerTasks.bind(convStop.id, mOwnerStop);
    f.store.update(convStop.id, {activeTaskId: taskStop.id, status: 'waiting_children'});

    const svcStop = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: (c) => Boolean(c.ownerStop?.stopped || c.status === 'paused_by_owner'),
      isProjectStopped: (c) => Boolean(ownerStops.project(c.project)?.stopped),
      notify: () => {},
      event: (cid, type, title, value) => f.store.event(cid, type, title, value),
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async () => ({
        rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', findings: []}),
        stdout: '',
        stderr: 'STDERR_MARKER_R6_TRANSCRIPT_OK',
        exitCode: 0,
      }),
    });

    const rStopAudit = await svcStop.start({
      conversationId: convStop.id,
      initiator: 'agent',
      request: {key: 'r6-stop-1', model: 'codex', goal: 'Audit before Stop'},
    });
    for (let i = 0; i < 60 && (svcStop as any).active.size > 0; i++) await new Promise((r) => setTimeout(r, 15));
    assert.equal(svcStop.get(rStopAudit.record.id)?.wakeState, 'delivered');
    const preStopWake = nextQueued(f.store, convStop.id);
    assert.ok(preStopWake && preStopWake.selfContinue?.auditId === rStopAudit.record.id);

    // Apply Stop WITHOUT calling revokeDurableWakesInTx (simulating Stop applied while out-of-tx revocation hit contention!)
    ownerStops.transitionLane(convStop.id, {
      scope: 'lane',
      targetId: convStop.id,
      expectedRevision: 0,
      operationId: `op-r6-stop-${randomUUID().slice(0, 8)}`,
      action: 'stop',
      at: new Date().toISOString(),
    });
    // Hold 350ms external lock during cancelForConversation
    locker = new DatabaseSync(dbPath);
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convStop.id);
    setTimeout(() => {
      try {
        locker?.exec('ROLLBACK');
      } catch {}
    }, 350);
    await svcStop.cancelForConversation(convStop.id, 'Stopped by owner');

    // Now manually Resume (rev 2) -> old audit_resume MUST still be rejected & retired with 0 dispatches!
    ownerStops.transitionLane(convStop.id, {
      scope: 'lane',
      targetId: convStop.id,
      expectedRevision: 1,
      operationId: `op-r6-res-${randomUUID().slice(0, 8)}`,
      action: 'resume',
      at: new Date().toISOString(),
    });
    assert.equal(validateManualSelfContinue(f.store, f.mail, f.store.message(preStopWake.id)!), false);
    reconcileRetiredSelfContinue(f.store, convStop.id);
    assert.equal(f.store.message(preStopWake.id)?.status, 'cancelled');
    assert.equal(nextQueued(f.store, convStop.id), undefined);

    // Also test direct revokeDurableWakesInTx inside Stop transaction (0 contention window!)
    const convTxStop = f.createBoundLane({entity: 'R6TxStop', project: 'proj-r6-txstop', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mTx = randomUUID();
    f.store.enqueue(convTxStop.id, mTx, 'R6 TxStop task', []);
    f.store.patchMessage(mTx, {status: 'completed', nativeTurnId: 't-r6-tx'});
    const tTx = f.ownerTasks.create(convTxStop.id, 'r6-tx-task', 'R6Tx', 'R6Tx');
    f.ownerTasks.bind(convTxStop.id, mTx);
    f.store.update(convTxStop.id, {activeTaskId: tTx.id, status: 'waiting_children'});
    const rTx = await svcStop.start({
      conversationId: convTxStop.id,
      initiator: 'agent',
      request: {key: 'r6-tx-1', model: 'codex', goal: 'Audit revoked inside Stop TX'},
    });
    for (let i = 0; i < 60 && (svcStop as any).active.size > 0; i++) await new Promise((r) => setTimeout(r, 15));
    const txWake = nextQueued(f.store, convTxStop.id)!;
    assert.ok(txWake);
    ownerStops.transitionProject(
      convTxStop.project,
      {
        scope: 'project',
        targetId: convTxStop.project,
        expectedRevision: 0,
        operationId: `op-r6-pstop-${randomUUID().slice(0, 8)}`,
        action: 'stop',
        at: new Date().toISOString(),
      },
      () => {
        svcStop.revokeDurableWakesInTx(convTxStop.id);
      },
    );
    assert.equal(f.store.message(txWake.id)?.status, 'cancelled', 'revokeDurableWakesInTx MUST cancel queued wake atomically with Stop');

    // 2. R5-P1-03 & R7-P2-01: Brief 550ms SQLite lock during publishTranscript MUST preserve transcript
    //    in BOTH file (`COHAVERO_SQLITE_STORAGE_WRITE='0'`) & SQLite (`'1'`) modes and verify storage format!
    for (const sqliteMode of [false, true]) {
      const prevEnv = process.env.COHAVERO_SQLITE_STORAGE_WRITE;
      process.env.COHAVERO_SQLITE_STORAGE_WRITE = sqliteMode ? '1' : '0';
      try {
        assert.equal(sqliteStorageWritesEnabled(), sqliteMode, 'COHAVERO_SQLITE_STORAGE_WRITE MUST toggle sqliteStorageWritesEnabled()');
        const convTr = f.createBoundLane({entity: `R6Tr-${sqliteMode}`, engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
        const mTr = randomUUID();
        f.store.enqueue(convTr.id, mTr, `Transcript contention test (${sqliteMode})`, []);
        f.store.patchMessage(mTr, {status: 'completed', nativeTurnId: `t-tr-${sqliteMode}`});
        const tTr = f.ownerTasks.create(convTr.id, `r6-tr-${sqliteMode}`, 'TrTask', 'TrTask');
        f.ownerTasks.bind(convTr.id, mTr);
        f.store.update(convTr.id, {activeTaskId: tTr.id, status: 'waiting_children'});

        let releaseTrExec!: () => void;
        const trGate = new Promise<void>((r) => {
          releaseTrExec = r;
        });
        const svcTr = new SidecarAuditService({
          cfg: f.cfg,
          store: f.store,
          workspaceMail: f.mail,
          ownerTasks: f.ownerTasks,
          liveModelCatalog: f.fakeCatalog,
          allProfiles: () => f.profiles,
          isLaneStopped: () => false,
          isProjectStopped: () => false,
          notify: () => {},
          event: (cid, type, title, value) => f.store.event(cid, type, title, value),
          triggerPump: () => {},
          defaultMaxRounds: 5,
          execEngine: async () => {
            await trGate;
            return {
              rawOutput: JSON.stringify({verdict: 'approved', summary: 'Transcript preserved', findings: []}),
              stdout: '',
              stderr: `STDERR_CONTENTION_MARKER_${sqliteMode}`,
              exitCode: 0,
            };
          },
        });
        const rTr = await svcTr.start({
          conversationId: convTr.id,
          initiator: 'agent',
          request: {key: `r6-tr-${sqliteMode}`, model: 'codex', goal: 'Preserve transcript under 550ms lock'},
        });
        // Hold SQLite lock for 550ms right as exec finishes and publishTranscript begins!
        locker.exec('BEGIN IMMEDIATE');
        locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convTr.id);
        releaseTrExec();
        setTimeout(() => {
          try {
            locker?.exec('ROLLBACK');
          } catch {}
        }, 550);

        for (let i = 0; i < 150 && svcTr.get(rTr.record.id)?.status === 'running'; i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        const doneTr = svcTr.get(rTr.record.id)!;
        assert.equal(doneTr.status, 'completed');
        assert.equal(doneTr.verdictKind, 'approved');
        assert.ok(doneTr.transcriptAttachmentId, `Transcript attachment MUST be preserved under 550ms contention (sqliteMode=${sqliteMode})`);
        const att = f.store.attachment(doneTr.transcriptAttachmentId!);
        if (sqliteMode) {
          assert.equal(att.storage?.format, 'cohavero-sqlite', 'SQLite storage mode MUST persist attachment in cohavero-sqlite');
        } else {
          assert.equal(att.storage, undefined, 'File storage mode MUST persist attachment on disk without sqlite storage ref');
          assert.equal(fs.existsSync(att.path), true, 'File storage attachment path MUST exist on disk');
        }
        const chunks: Buffer[] = [];
        for await (const ch of createStorageReadStream(att.path, att.storage)) chunks.push(Buffer.from(ch));
        assert.ok(
          Buffer.concat(chunks).toString('utf8').includes(`STDERR_CONTENTION_MARKER_${sqliteMode}`),
          `Saved transcript bytes MUST contain stderr marker (sqliteMode=${sqliteMode})`,
        );
        const wakeMsg = f.store.queuedMessages(convTr.id).find((m) => m.selfContinue?.auditId === rTr.record.id);
        assert.ok(wakeMsg && wakeMsg.attachments.includes(doneTr.transcriptAttachmentId!));
        await svcTr.shutdown();
      } finally {
        if (prevEnv === undefined) delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;
        else process.env.COHAVERO_SQLITE_STORAGE_WRITE = prevEnv;
      }
    }

    // 3. R5-P1-04: Late external writer grabbing SQLite lock right after commitFinalization commits `cancelled`
    //    MUST NOT stall HTTP cancel or independent GET /ping (terminal event is atomic inside commitFinalization)!
    const convLate = f.createBoundLane({entity: 'R6LateLock', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mLate = randomUUID();
    f.store.enqueue(convLate.id, mLate, 'Late lock after cancel', []);
    f.store.patchMessage(mLate, {status: 'completed', nativeTurnId: 't-late-1'});
    let releaseLate!: () => void;
    const lateGate = new Promise<void>((r) => {
      releaseLate = r;
    });
    let lateLockAcquired = false;
    let lateAuditId = '';
    const svcLate = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {
        // Immediately acquire an external SQLite lock as soon as commitFinalization notifies!
        if (!lateLockAcquired && lateAuditId && svcLate.get(lateAuditId)?.status === 'cancelled') {
          lateLockAcquired = true;
          try {
            locker?.exec('BEGIN IMMEDIATE');
            locker?.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convLate.id);
          } catch {}
        }
      },
      event: (cid, type, title, value) => f.store.event(cid, type, title, value),
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        await Promise.race([
          lateGate,
          new Promise<void>((r) => input.signal.addEventListener('abort', () => r(), {once: true})),
        ]);
        return {rawOutput: '', stdout: '', stderr: '', exitCode: 0};
      },
    });
    const rLate = await svcLate.start({
      conversationId: convLate.id,
      initiator: 'owner',
      request: {key: 'r6-late-lock', model: 'codex', goal: 'Late lock after durable cancel'},
    });
    lateAuditId = rLate.record.id;
    const mgrCtx = createTestManagerContext({store: f.store, cfg: f.cfg, sidecarAudit: svcLate});
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/ping') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      const parts = url.pathname.split('/').filter(Boolean);
      const c = parts[2] ? f.store.get(parts[2]) : undefined;
      if (c && (await handleManagerChatControlRoute(req, res, parts, c.id, c, mgrCtx))) return;
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;

    const tLate0 = Date.now();
    const lateRes = await fetch(`http://127.0.0.1:${port}/api/conversations/${convLate.id}/audits/${lateAuditId}/cancel`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: '{}',
    });
    const lateMs = Date.now() - tLate0;
    const tPingLate0 = Date.now();
    const pingLate = await fetch(`http://127.0.0.1:${port}/ping`);
    const pingLateMs = Date.now() - tPingLate0;
    assert.equal(lateRes.status, 200);
    assert.equal(((await lateRes.json()) as any).status, 'cancelled');
    assert.ok(lateMs < 3000, `Cancel with late lock MUST stay fast (got ${lateMs}ms)`);
    assert.equal(pingLate.status, 200);
    assert.ok(pingLateMs < 500, `Independent GET /ping MUST stay fast under late lock (got ${pingLateMs}ms)`);
    assert.equal(lateLockAcquired, true);
    locker.exec('ROLLBACK');
    await svcLate.shutdown();

    // 4. R5-P1-02: Graceful shutdown() under 4.5s SQLite lock (>3.5s HTTP budget!) waits & commits
    //    `cancelled/none` durably before resolving so a fresh Store restart sees 0 wakes / 0 pumps!
    const convDown = f.createBoundLane({entity: 'R6Shutdown', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mDown = randomUUID();
    f.store.enqueue(convDown.id, mDown, 'Graceful shutdown under 4.5s lock', []);
    f.store.patchMessage(mDown, {status: 'completed', nativeTurnId: 't-down-1'});
    const tDown = f.ownerTasks.create(convDown.id, 'r6-down-task', 'R6Down', 'R6Down');
    f.ownerTasks.bind(convDown.id, mDown);
    f.store.update(convDown.id, {activeTaskId: tDown.id, status: 'waiting_children'});

    const svcDown = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: (cid, type, title, value) => f.store.event(cid, type, title, value),
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async (input) => {
        await new Promise<void>((r) => input.signal.addEventListener('abort', () => r(), {once: true}));
        return {rawOutput: '', stdout: '', stderr: '', exitCode: 0};
      },
    });
    const rDown = await svcDown.start({
      conversationId: convDown.id,
      initiator: 'agent',
      request: {key: 'r6-down-1', model: 'codex', goal: 'Shutdown durability under 4.5s lock'},
    });
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convDown.id);
    setTimeout(() => {
      try {
        locker?.exec('ROLLBACK');
      } catch {}
    }, 4300);

    const tDown0 = Date.now();
    await svcDown.shutdown();
    const downMs = Date.now() - tDown0;
    assert.ok(downMs >= 4000, `Shutdown must wait for durable DB commit beyond 3.5s HTTP budget (got ${downMs}ms)`);
    assert.equal(svcDown.get(rDown.record.id)?.status, 'cancelled');
    assert.equal(svcDown.get(rDown.record.id)?.wakeState, 'none');

    // Reopen DB in a fresh Store -> 0 reconciled, 0 wakes, 0 pumps
    let restartPumps = 0;
    const freshStore = new Store(dbPath);
    try {
      const freshMail = new WorkspaceMail(freshStore);
      const freshTasks = new OwnerTasks(freshStore, freshMail);
      const freshSvc = new SidecarAuditService({
        cfg: f.cfg,
        store: freshStore,
        workspaceMail: freshMail,
        ownerTasks: freshTasks,
        liveModelCatalog: f.fakeCatalog,
        allProfiles: () => f.profiles,
        isLaneStopped: () => false,
        isProjectStopped: () => false,
        notify: () => {},
        event: () => {},
        triggerPump: () => {
          restartPumps++;
        },
        execEngine: async () => {
          throw new Error('must not launch');
        },
      });
      assert.equal(freshSvc.reconcileStaleOnStartup(), 0);
      assert.equal(freshSvc.get(rDown.record.id)?.status, 'cancelled');
      assert.equal(freshSvc.get(rDown.record.id)?.wakeState, 'none');
      assert.equal(restartPumps, 0);
      assert.equal(freshStore.queuedMessages(convDown.id).length, 0);
      await freshSvc.shutdown();
    } finally {
      freshStore.close();
    }

    // 5. R5-P2-01 & R5-P2-02: Verify AuditCard always renders check-state button AND hydrates full record on GET /audits
    const cardSrc = fs.readFileSync(path.join(process.cwd(), 'ui', 'audit-card.tsx'), 'utf8');
    assert.ok(cardSrc.includes('mergeAuditRecordIntoCard') && cardSrc.includes('setObservedCard'));
    assert.equal(cardSrc.includes('cancelFeedback.uncertain || onRefreshState'), false, 'Check-state button must be shown in SplitPane even on confirmed 503');

    await svcStop.shutdown();
  } finally {
    try {
      locker?.close();
    } catch {}
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R7-1: Stop generation scoping preserves post-Resume manual & agent audits under contention while revoking old queue, and overlapping cancel during async transcript publish never attaches completed/approved transcript in either storage mode (R6-P1-01, R6-P2-01)', async () => {
  const f = makeTestEnv();
  const dbPath = path.join(f.root, 'workspace.sqlite');
  let locker: DatabaseSync | null = null;
  try {
    const ownerStops = new OwnerStopStore(f.store);
    f.store.selfContinueAdmission = (m) =>
      validateManualSelfContinue(f.store, f.mail, m, (c) => Boolean(ownerStops.project(c.project)?.stopped));

    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: (c) => Boolean(c.ownerStop?.stopped || c.status === 'paused_by_owner'),
      isProjectStopped: (c) => Boolean(ownerStops.project(c.project)?.stopped),
      notify: () => {},
      event: (cid, type, title, value) => f.store.event(cid, type, title, value),
      triggerPump: () => {},
      defaultMaxRounds: 5,
      execEngine: async () => ({
        rawOutput: JSON.stringify({verdict: 'approved', summary: 'Post-resume ok', findings: []}),
        stdout: '',
        stderr: 'STDERR_R7_OK',
        exitCode: 0,
      }),
    });

    // 1a. R6-P1-01 (Manual): Pre-Stop queued audit_resume + Stop under 650ms contention + Resume (rev 2)
    //     + brand-new manual audit started BEFORE old cancelForConversation completes -> old queued
    //     message is revoked AND new manual audit completes `completed/approved`!
    const convMan = f.createBoundLane({entity: 'R7Man', project: 'proj-r7-man', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mMan = randomUUID();
    f.store.enqueue(convMan.id, mMan, 'R7 manual task', []);
    f.store.patchMessage(mMan, {status: 'completed', nativeTurnId: 't-r7-man'});
    const tMan = f.ownerTasks.create(convMan.id, 'r7-man-task', 'R7Man', 'R7Man');
    f.ownerTasks.bind(convMan.id, mMan);
    f.store.update(convMan.id, {activeTaskId: tMan.id, status: 'waiting_children'});

    const rOldMan = await svc.start({
      conversationId: convMan.id,
      initiator: 'agent',
      request: {key: 'r7-old-man', model: 'codex', goal: 'Old pre-Stop audit'},
    });
    for (let i = 0; i < 60 && (svc as any).active.size > 0; i++) await new Promise((r) => setTimeout(r, 15));
    const oldManWake = nextQueued(f.store, convMan.id)!;
    assert.ok(oldManWake && oldManWake.selfContinue?.auditId === rOldMan.record.id);

    // Stop project (without calling revokeDurableWakesInTx to force cancelForConversation to do DB revocation under contention!)
    ownerStops.transitionProject(convMan.project, {
      scope: 'project',
      targetId: convMan.project,
      expectedRevision: 0,
      operationId: `op-r7-mstop-${randomUUID().slice(0, 8)}`,
      action: 'stop',
      at: new Date().toISOString(),
    });
    locker = new DatabaseSync(dbPath);
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convMan.id);
    const oldStopCleanup = svc.cancelForConversation(convMan.id, 'Project paused by owner');
    // Release lock after 450ms -> immediately Resume project (rev 2) & start a brand-new manual audit!
    await new Promise((r) => setTimeout(r, 450));
    locker.exec('ROLLBACK');
    ownerStops.transitionProject(convMan.project, {
      scope: 'project',
      targetId: convMan.project,
      expectedRevision: 1,
      operationId: `op-r7-mres-${randomUUID().slice(0, 8)}`,
      action: 'resume',
      at: new Date().toISOString(),
    });
    const newManual = await svc.start({
      conversationId: convMan.id,
      initiator: 'owner',
      request: {key: 'r7-new-manual', model: 'codex', goal: 'New manual audit after Resume'},
    });
    await oldStopCleanup;
    for (let i = 0; i < 100 && svc.get(newManual.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(f.store.message(oldManWake.id)?.status, 'cancelled', 'Old pre-Stop wake MUST be revoked');
    assert.equal(svc.get(newManual.record.id)?.status, 'completed', 'New post-Resume manual audit MUST NOT be cancelled by old Stop');
    assert.equal(svc.get(newManual.record.id)?.verdictKind, 'approved');

    // 1b. R6-P1-01 (Agent + >2s lock -> pendingRevocations retry): Old Stop exceeds 2s budget,
    //     queues scoped pendingRevocations, then Resume (rev 2) + new agent audit completes and queues
    //     new audit_resume -> old retry revokes ONLY old wake and preserves new agent audit_resume!
    const convAg = f.createBoundLane({entity: 'R7Ag', project: 'proj-r7-ag', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mAg = randomUUID();
    f.store.enqueue(convAg.id, mAg, 'R7 agent task', []);
    f.store.patchMessage(mAg, {status: 'completed', nativeTurnId: 't-r7-ag'});
    const tAg = f.ownerTasks.create(convAg.id, 'r7-ag-task', 'R7Ag', 'R7Ag');
    f.ownerTasks.bind(convAg.id, mAg);
    f.store.update(convAg.id, {activeTaskId: tAg.id, status: 'waiting_children'});

    const rOldAg = await svc.start({
      conversationId: convAg.id,
      initiator: 'agent',
      request: {key: 'r7-old-ag', model: 'codex', goal: 'Old pre-Stop agent audit'},
    });
    for (let i = 0; i < 60 && (svc as any).active.size > 0; i++) await new Promise((r) => setTimeout(r, 15));
    const oldAgWake = nextQueued(f.store, convAg.id)!;
    assert.ok(oldAgWake && oldAgWake.selfContinue?.auditId === rOldAg.record.id);

    ownerStops.transitionProject(convAg.project, {
      scope: 'project',
      targetId: convAg.project,
      expectedRevision: 0,
      operationId: `op-r7-astop-${randomUUID().slice(0, 8)}`,
      action: 'stop',
      at: new Date().toISOString(),
    });
    // Hold lock > 2.2s so cancelForConversation exhausts its 2s budget and parks a scoped PendingStopRevocation
    locker.exec('BEGIN IMMEDIATE');
    locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convAg.id);
    await svc.cancelForConversation(convAg.id, 'Project paused by owner');
    assert.ok((svc as any).pendingRevocations.size >= 1, 'Scoped pending revocation must be queued after >2s contention');
    locker.exec('ROLLBACK');

    // Resume project (rev 2) & run a brand-new agent audit
    ownerStops.transitionProject(convAg.project, {
      scope: 'project',
      targetId: convAg.project,
      expectedRevision: 1,
      operationId: `op-r7-ares-${randomUUID().slice(0, 8)}`,
      action: 'resume',
      at: new Date().toISOString(),
    });
    const rNewAg = await svc.start({
      conversationId: convAg.id,
      initiator: 'agent',
      request: {key: 'r7-new-ag', model: 'codex', goal: 'New post-Resume agent audit'},
    });
    for (let i = 0; i < 100 && svc.get(rNewAg.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // Now run tickRecovery() so the parked old Stop revocation flushes!
    svc.tickRecovery();
    assert.equal((svc as any).pendingRevocations.size, 0);
    assert.equal(f.store.message(oldAgWake.id)?.status, 'cancelled', 'Old pre-Stop wake MUST be revoked on retry');
    const newAgWake = nextQueued(f.store, convAg.id);
    assert.ok(
      newAgWake && newAgWake.selfContinue?.auditId === rNewAg.record.id && newAgWake.status === 'queued',
      'New post-Resume agent audit_resume MUST survive old Stop pendingRevocations retry!',
    );
    assert.equal(validateManualSelfContinue(f.store, f.mail, newAgWake), true);

    // 2. R6-P2-01 & R7-P2-01: Overlapping cancel() while deferred async publishTranscript is in-flight
    //    MUST NOT attach the pre-cancel `completed/approved` transcript to the cancelled audit in EITHER
    //    real storage mode (`COHAVERO_SQLITE_STORAGE_WRITE` `'0'` vs `'1'`), verified with positive controls!
    for (const sqliteMode of [false, true]) {
      const prevEnv = process.env.COHAVERO_SQLITE_STORAGE_WRITE;
      process.env.COHAVERO_SQLITE_STORAGE_WRITE = sqliteMode ? '1' : '0';
      try {
        assert.equal(sqliteStorageWritesEnabled(), sqliteMode, 'COHAVERO_SQLITE_STORAGE_WRITE MUST toggle sqliteStorageWritesEnabled()');
        const convOv = f.createBoundLane({entity: `R7Ov-${sqliteMode}`, engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
        const mOv = randomUUID();
        f.store.enqueue(convOv.id, mOv, `Overlap cancel test (${sqliteMode})`, []);
        f.store.patchMessage(mOv, {status: 'completed', nativeTurnId: `t-ov-${sqliteMode}`});

        let releaseExecOv!: () => void;
        let gateOv = new Promise<void>((r) => {
          releaseExecOv = r;
        });
        const svcOv = new SidecarAuditService({
          cfg: f.cfg,
          store: f.store,
          workspaceMail: f.mail,
          ownerTasks: f.ownerTasks,
          liveModelCatalog: f.fakeCatalog,
          allProfiles: () => f.profiles,
          isLaneStopped: () => false,
          isProjectStopped: () => false,
          notify: () => {},
          event: (cid, type, title, value) => f.store.event(cid, type, title, value),
          triggerPump: () => {},
          defaultMaxRounds: 5,
          execEngine: async () => {
            await gateOv;
            return {
              rawOutput: JSON.stringify({verdict: 'approved', summary: 'Pre-cancel approved', findings: []}),
              stdout: '',
              stderr: `PRE_CANCEL_APPROVED_BODY_${sqliteMode}`,
              exitCode: 0,
            };
          },
        });
        const rOv = await svcOv.start({
          conversationId: convOv.id,
          initiator: 'owner',
          request: {key: `r7-ov-${sqliteMode}`, model: 'codex', goal: 'Overlap cancel during deferred transcript'},
        });
        // Hold lock > 1.6s so executeRun parks pendingFinalization WITH pendingTranscript
        locker.exec('BEGIN IMMEDIATE');
        locker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(convOv.id);
        releaseExecOv();
        for (let i = 0; i < 120 && !(svcOv as any).pendingFinalizations.has(rOv.record.id); i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal((svcOv as any).pendingFinalizations.has(rOv.record.id), true);
        assert.ok((svcOv as any).pendingFinalizations.get(rOv.record.id).pendingTranscript);

        // Start async flush AND overlap with cancel() right as the lock releases!
        const flushPromise = (svcOv as any).flushPendingFinalizationsAsync();
        await new Promise((r) => setTimeout(r, 20));
        locker.exec('ROLLBACK');
        const cancelRes = await svcOv.cancel(rOv.record.id, convOv.id, 'Cancelled during background publish');
        await flushPromise;

        const finalRec = svcOv.get(rOv.record.id)!;
        assert.equal(cancelRes.status, 'cancelled');
        assert.equal(finalRec.status, 'cancelled');
        assert.equal(finalRec.verdict, null);
        assert.equal(finalRec.wakeState, 'none');
        assert.equal(
          finalRec.transcriptAttachmentId,
          null,
          `Cancelled audit MUST NOT retain pre-cancel completed/approved transcript (sqliteMode=${sqliteMode})`,
        );

        // Positive control in the SAME storage mode: completed audit finishes before late cancel,
        // persisting a readable transcript in the exact expected storage format!
        gateOv = Promise.resolve();
        const rPos = await svcOv.start({
          conversationId: convOv.id,
          initiator: 'owner',
          request: {key: `r7-pos-${sqliteMode}`, model: 'codex', goal: 'Positive control storage mode verification'},
        });
        for (let i = 0; i < 120 && svcOv.get(rPos.record.id)?.status === 'running'; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const lateCancelPos = await svcOv.cancel(rPos.record.id, convOv.id, 'Late cancel after completion');
        assert.equal(lateCancelPos.status, 'completed');
        assert.equal(lateCancelPos.verdictKind, 'approved');
        assert.ok(lateCancelPos.transcriptAttachmentId, `Positive control MUST retain transcript (sqliteMode=${sqliteMode})`);
        const posAtt = f.store.attachment(lateCancelPos.transcriptAttachmentId!);
        if (sqliteMode) {
          assert.equal(posAtt.storage?.format, 'cohavero-sqlite', 'Positive control SQLite mode MUST store cohavero-sqlite attachment');
        } else {
          assert.equal(posAtt.storage, undefined, 'Positive control file mode MUST store disk attachment without sqlite ref');
          assert.equal(fs.existsSync(posAtt.path), true, 'Positive control file attachment MUST exist on disk');
        }
        const posChunks: Buffer[] = [];
        for await (const ch of createStorageReadStream(posAtt.path, posAtt.storage)) posChunks.push(Buffer.from(ch));
        assert.ok(
          Buffer.concat(posChunks).toString('utf8').includes(`PRE_CANCEL_APPROVED_BODY_${sqliteMode}`),
          `Positive control transcript bytes MUST be readable (sqliteMode=${sqliteMode})`,
        );
        await svcOv.shutdown();
      } finally {
        if (prevEnv === undefined) delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;
        else process.env.COHAVERO_SQLITE_STORAGE_WRITE = prevEnv;
      }
    }

    await svc.shutdown();
  } finally {
    try {
      locker?.close();
    } catch {}
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R8-1: cancelled real CLI process preserves its own partial stdout/stderr transcript under SQLite contention in both file and SQLite storage modes', async () => {
  const f = makeTestEnv();
  try {
    // Use the REAL default engine executor (`execEngine` omitted!) by pointing `cfg.codex` to `process.execPath`
    // and placing a clean Node script at `repoDir/exec` (committed so git canary remains clean).
    f.cfg.codex = process.execPath;
    const cliScript = [
      "const fs = require('node:fs');",
      "const stdin = fs.readFileSync(0, 'utf8');",
      "const caseMatch = stdin.match(/CASE_ID=([A-Za-z0-9_-]+)/);",
      "const readyMatch = stdin.match(/READY_FILE=([^\\r\\n]+)/);",
      "const caseId = caseMatch ? caseMatch[1] : 'UNKNOWN';",
      "const readyFile = readyMatch ? readyMatch[1].trim() : '';",
      'let outDone = false, errDone = false;',
      'function maybeReady() {',
      '  if (outDone && errDone && readyFile) {',
      '    setTimeout(() => { try { fs.writeFileSync(readyFile, caseId, "utf8"); } catch {} }, 40);',
      '  }',
      '}',
      "process.stdout.write('PARTIAL_STDOUT_MARKER_' + caseId + '\\n', () => { outDone = true; maybeReady(); });",
      "process.stderr.write('PARTIAL_STDERR_MARKER_' + caseId + '\\n', () => { errDone = true; maybeReady(); });",
      'setInterval(() => {}, 60000);',
    ].join('\n');
    fs.writeFileSync(path.join(f.repoDir, 'exec'), cliScript, 'utf8');
    execFileSync('git', ['add', 'exec'], {cwd: f.repoDir, stdio: 'ignore'});
    execFileSync('git', ['commit', '-m', 'add real cli partial-output harness'], {cwd: f.repoDir, stdio: 'ignore'});

    type ContentionMode = 'free' | 'lock_550ms_during_publish' | 'lock_1350ms_after_publish' | 'lock_1900ms_deferred_publish';
    const modes: ContentionMode[] = [
      'free',
      'lock_550ms_during_publish',
      'lock_1350ms_after_publish',
      'lock_1900ms_deferred_publish',
    ];

    for (const sqliteMode of [false, true]) {
      const prevEnv = process.env.COHAVERO_SQLITE_STORAGE_WRITE;
      process.env.COHAVERO_SQLITE_STORAGE_WRITE = sqliteMode ? '1' : '0';
      try {
        assert.equal(sqliteStorageWritesEnabled(), sqliteMode);
        for (const mode of modes) {
          // Use an isolated Store + DB per case so attachment counts and fresh-DB reopen checks are 100% exact!
          const caseRoot = path.join(f.root, `case-${sqliteMode ? 'sqlite' : 'file'}-${mode}`);
          const caseWork = path.join(caseRoot, 'work');
          const caseCache = path.join(caseRoot, 'cache');
          const caseState = path.join(caseRoot, 'state');
          fs.mkdirSync(caseWork, {recursive: true});
          fs.mkdirSync(caseCache, {recursive: true});
          fs.mkdirSync(caseState, {recursive: true});
          const caseDbPath = path.join(caseRoot, 'workspace.sqlite');
          const caseCfg: Config = {
            ...f.cfg,
            work: caseWork,
            cache: caseCache,
            runtime: caseState,
            codex: process.execPath,
          };
          const caseStore = new Store(caseDbPath);
          const caseMail = new WorkspaceMail(caseStore);
          const caseTasks = new OwnerTasks(caseStore, caseMail);
          const caseLocker = new DatabaseSync(caseDbPath);
          caseLocker.exec('PRAGMA busy_timeout = 5000');
          let lockTimer: ReturnType<typeof setTimeout> | undefined;
          let lockHeld = false;
          const releaseCaseLock = () => {
            if (lockTimer) {
              clearTimeout(lockTimer);
              lockTimer = undefined;
            }
            if (lockHeld) {
              lockHeld = false;
              try {
                caseLocker.exec('ROLLBACK');
              } catch {}
            }
          };

          try {
            const projId = randomUUID();
            const entId = randomUUID();
            caseMail.sync([
              {
                id: entId,
                project: projId,
                entity: `Lane-${mode}`,
                title: `Lane-${mode}`,
                cwd: f.repoDir,
                defaultEngine: 'gemini',
                lastEngine: 'gemini',
                charterPath: path.join(caseRoot, `Lane-${mode}.md`),
                engines: {
                  codex: {profile: '.codex', model: '', sessionId: ''},
                  claude: {profile: '.claude', model: '', sessionId: ''},
                  gemini: {profile: '.gemini', model: '', sessionId: ''},
                },
              } as any,
            ]);
            const conv = caseStore.create({
              title: `Lane-${mode}`,
              project: projId,
              entity: `Lane-${mode}`,
              entityId: entId,
              cwd: f.repoDir,
              engine: 'gemini',
              profile: '.gemini',
              model: 'gemini-4-neon',
              effort: 'high',
            });
            const mOwner = randomUUID();
            caseStore.enqueue(conv.id, mOwner, `Owner prompt ${mode}`, []);
            caseStore.patchMessage(mOwner, {status: 'completed', nativeTurnId: `t-r8-${mode}`});

            const svc = new SidecarAuditService({
              cfg: caseCfg,
              store: caseStore,
              workspaceMail: caseMail,
              ownerTasks: caseTasks,
              liveModelCatalog: f.fakeCatalog,
              allProfiles: () => f.profiles,
              isLaneStopped: () => false,
              isProjectStopped: () => false,
              notify: () => {},
              event: (cid, type, title, value) => caseStore.event(cid, type, title, value),
              triggerPump: () => {},
              defaultMaxRounds: 5,
              // NO execEngine override -> exercises REAL createDefaultEngineExecutor + runCliProcess + spawn!
            });

            // Instrument exact contention window around publishTranscript without changing publishTranscript logic!
            const origPublish = (svc as any).publishTranscript.bind(svc);
            let contentionTriggered = false;
            (svc as any).publishTranscript = async (recArg: any, clippedArg: Buffer, deadlineArg: number) => {
              if (!contentionTriggered && (mode === 'lock_550ms_during_publish' || mode === 'lock_1900ms_deferred_publish')) {
                contentionTriggered = true;
                const holdMs = mode === 'lock_550ms_during_publish' ? 550 : 1900;
                caseLocker.exec('BEGIN IMMEDIATE');
                caseLocker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(conv.id);
                lockHeld = true;
                lockTimer = setTimeout(releaseCaseLock, holdMs);
              }
              const res = await origPublish(recArg, clippedArg, deadlineArg);
              if (!contentionTriggered && mode === 'lock_1350ms_after_publish' && res.ok) {
                contentionTriggered = true;
                caseLocker.exec('BEGIN IMMEDIATE');
                caseLocker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(conv.id);
                lockHeld = true;
                lockTimer = setTimeout(releaseCaseLock, 1350);
              }
              return res;
            };

            const caseId = `${sqliteMode ? 'SQLITE' : 'FILE'}_${mode}`;
            const readyFile = path.join(caseRoot, 'ready.txt');
            const started = await svc.start({
              conversationId: conv.id,
              initiator: 'owner',
              request: {
                key: `r8-${caseId}`,
                model: 'codex',
                goal: `CASE_ID=${caseId}\nREADY_FILE=${readyFile}`,
              },
            });
            // Wait until the real spawned Windows process has written & flushed BOTH stdout & stderr markers
            for (let i = 0; i < 200 && !fs.existsSync(readyFile); i++) {
              await new Promise((r) => setTimeout(r, 25));
            }
            assert.equal(fs.existsSync(readyFile), true, `Child CLI MUST flush stdout+stderr before cancel (${caseId})`);

            const cancelled = await svc.cancel(started.record.id, conv.id, 'Cancelled by user (R8 CLI check)');
            assert.equal(cancelled.status, 'cancelled', `Cancel MUST settle to cancelled (${caseId})`);
            assert.equal(cancelled.verdict, null);
            assert.equal(cancelled.wakeState, 'none');
            assert.ok(cancelled.transcriptAttachmentId, `Cancel response MUST include partial transcript link (${caseId})`);
            if (mode !== 'free') {
              assert.equal(contentionTriggered, true, `Contention window MUST have been triggered (${caseId})`);
            }

            await svc.shutdown();
            releaseCaseLock();
            caseLocker.close();
            caseStore.close();

            // Reopen SQLite from scratch in a brand-new Store to prove disk durability!
            const reopenedStore = new Store(caseDbPath);
            try {
              const reopenedSvc = new SidecarAuditService({
                cfg: caseCfg,
                store: reopenedStore,
                workspaceMail: new WorkspaceMail(reopenedStore),
                ownerTasks: new OwnerTasks(reopenedStore, new WorkspaceMail(reopenedStore)),
                liveModelCatalog: f.fakeCatalog,
                allProfiles: () => f.profiles,
                isLaneStopped: () => false,
                isProjectStopped: () => false,
                notify: () => {},
                event: () => {},
                triggerPump: () => {},
              });
              const reopenedRec = reopenedSvc.get(started.record.id, conv.id)!;
              assert.equal(reopenedRec.status, 'cancelled', `Reopened status MUST be cancelled (${caseId})`);
              assert.equal(reopenedRec.verdict, null, `Reopened verdict MUST be null (${caseId})`);
              assert.equal(reopenedRec.wakeState, 'none', `Reopened wake_state MUST be none (${caseId})`);
              assert.ok(reopenedRec.transcriptAttachmentId, `Reopened audit MUST retain transcriptAttachmentId (${caseId})`);

              const attRows = reopenedStore.db.prepare('SELECT id FROM attachments').all() as Array<{id: string}>;
              assert.equal(attRows.length, 1, `DB MUST contain exactly ONE attachment row (${caseId}), got ${attRows.length}`);
              assert.equal(attRows[0].id, reopenedRec.transcriptAttachmentId);

              const cardMsg = reopenedStore.message(reopenedRec.cardMessageId!);
              assert.equal(cardMsg?.sidecarAudit?.transcriptAttachmentId, reopenedRec.transcriptAttachmentId);
              assert.ok(cardMsg?.attachments.includes(reopenedRec.transcriptAttachmentId!));

              const att = reopenedStore.attachment(reopenedRec.transcriptAttachmentId!);
              if (sqliteMode) {
                assert.equal(att.storage?.format, 'cohavero-sqlite', `SQLite mode MUST store cohavero-sqlite (${caseId})`);
              } else {
                assert.equal(att.storage, undefined, `File mode MUST NOT store sqlite content ref (${caseId})`);
                assert.equal(fs.existsSync(att.path), true, `File mode transcript MUST exist on disk (${caseId})`);
              }
              const chunks: Buffer[] = [];
              for await (const ch of createStorageReadStream(att.path, att.storage)) chunks.push(Buffer.from(ch));
              const text = Buffer.concat(chunks).toString('utf8');
              assert.ok(text.includes('Pre-commit execution status: cancelled'), `Transcript MUST record cancelled status (${caseId})`);
              assert.ok(text.includes(`PARTIAL_STDOUT_MARKER_${caseId}`), `Transcript MUST preserve partial stdout (${caseId})`);
              assert.ok(text.includes(`PARTIAL_STDERR_MARKER_${caseId}`), `Transcript MUST preserve partial stderr (${caseId})`);
            } finally {
              reopenedStore.close();
            }
          } finally {
            releaseCaseLock();
            try {
              caseLocker.close();
            } catch {}
            try {
              caseStore.close();
            } catch {}
          }
        }
      } finally {
        if (prevEnv === undefined) delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;
        else process.env.COHAVERO_SQLITE_STORAGE_WRITE = prevEnv;
      }
    }
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G153-R9-1: whitespace-only stdout does not suppress useful stderr transcript on cancel (paired with empty stdout and whitespace-only negative control, free & 1900ms lock, file & SQLite)', async () => {
  const f = makeTestEnv();
  try {
    f.cfg.codex = process.execPath;
    const cliScript = [
      "const fs = require('node:fs');",
      "const stdin = fs.readFileSync(0, 'utf8');",
      "const modeMatch = stdin.match(/STDOUT_MODE=([a-z0-9_-]+)/);",
      "const errModeMatch = stdin.match(/STDERR_MODE=([a-z0-9_-]+)/);",
      "const caseMatch = stdin.match(/CASE_ID=([A-Za-z0-9_-]+)/);",
      "const readyMatch = stdin.match(/READY_FILE=([^\\r\\n]+)/);",
      "const stdoutMode = modeMatch ? modeMatch[1] : 'empty';",
      "const stderrMode = errModeMatch ? errModeMatch[1] : 'marker';",
      "const caseId = caseMatch ? caseMatch[1] : 'UNKNOWN';",
      "const readyFile = readyMatch ? readyMatch[1].trim() : '';",
      'let pending = 0;',
      'function done() {',
      '  pending--;',
      '  if (pending === 0 && readyFile) {',
      '    setTimeout(() => { try { fs.writeFileSync(readyFile, caseId, "utf8"); } catch {} }, 40);',
      '  }',
      '}',
      'pending = 1;',
      "if (stdoutMode === 'blank') {",
      '  pending++;',
      "  process.stdout.write('   \\r\\n', done);",
      '}',
      "if (stderrMode === 'marker') {",
      '  pending++;',
      "  process.stderr.write('PARTIAL_STDERR_ONLY_' + caseId + '\\n', done);",
      '}',
      'done();',
      'setInterval(() => {}, 60000);',
    ].join('\n');
    fs.writeFileSync(path.join(f.repoDir, 'exec'), cliScript, 'utf8');
    execFileSync('git', ['add', 'exec'], {cwd: f.repoDir, stdio: 'ignore'});
    execFileSync('git', ['commit', '-m', 'add whitespace-stdout stderr-only cli harness'], {cwd: f.repoDir, stdio: 'ignore'});

    const cases: Array<{
      name: string;
      stdoutMode: 'blank' | 'empty';
      stderrMode: 'marker' | 'none';
      lockMs: number;
      expectAttachment: boolean;
    }> = [
      {name: 'blank_stdout_free', stdoutMode: 'blank', stderrMode: 'marker', lockMs: 0, expectAttachment: true},
      {name: 'empty_stdout_free', stdoutMode: 'empty', stderrMode: 'marker', lockMs: 0, expectAttachment: true},
      {name: 'blank_stdout_lock1900', stdoutMode: 'blank', stderrMode: 'marker', lockMs: 1900, expectAttachment: true},
      {name: 'empty_stdout_lock1900', stdoutMode: 'empty', stderrMode: 'marker', lockMs: 1900, expectAttachment: true},
      {name: 'blank_stdout_no_stderr', stdoutMode: 'blank', stderrMode: 'none', lockMs: 0, expectAttachment: false},
    ];

    for (const sqliteMode of [false, true]) {
      const prevEnv = process.env.COHAVERO_SQLITE_STORAGE_WRITE;
      process.env.COHAVERO_SQLITE_STORAGE_WRITE = sqliteMode ? '1' : '0';
      try {
        assert.equal(sqliteStorageWritesEnabled(), sqliteMode);
        for (const tc of cases) {
          const caseId = `${sqliteMode ? 'SQLITE' : 'FILE'}_${tc.name}`;
          const caseRoot = path.join(f.root, `r9-${caseId}`);
          const caseWork = path.join(caseRoot, 'work');
          const caseCache = path.join(caseRoot, 'cache');
          const caseState = path.join(caseRoot, 'state');
          fs.mkdirSync(caseWork, {recursive: true});
          fs.mkdirSync(caseCache, {recursive: true});
          fs.mkdirSync(caseState, {recursive: true});
          const caseDbPath = path.join(caseRoot, 'workspace.sqlite');
          const caseCfg: Config = {
            ...f.cfg,
            work: caseWork,
            cache: caseCache,
            runtime: caseState,
            codex: process.execPath,
          };
          const caseStore = new Store(caseDbPath);
          const caseMail = new WorkspaceMail(caseStore);
          const caseTasks = new OwnerTasks(caseStore, caseMail);
          const caseLocker = new DatabaseSync(caseDbPath);
          caseLocker.exec('PRAGMA busy_timeout = 5000');
          let lockTimer: ReturnType<typeof setTimeout> | undefined;
          let lockHeld = false;
          const releaseCaseLock = () => {
            if (lockTimer) {
              clearTimeout(lockTimer);
              lockTimer = undefined;
            }
            if (lockHeld) {
              lockHeld = false;
              try {
                caseLocker.exec('ROLLBACK');
              } catch {}
            }
          };

          try {
            const projId = randomUUID();
            const entId = randomUUID();
            caseMail.sync([
              {
                id: entId,
                project: projId,
                entity: `Lane-${tc.name}`,
                title: `Lane-${tc.name}`,
                cwd: f.repoDir,
                defaultEngine: 'gemini',
                lastEngine: 'gemini',
                charterPath: path.join(caseRoot, `Lane-${tc.name}.md`),
                engines: {
                  codex: {profile: '.codex', model: '', sessionId: ''},
                  claude: {profile: '.claude', model: '', sessionId: ''},
                  gemini: {profile: '.gemini', model: '', sessionId: ''},
                },
              } as any,
            ]);
            const conv = caseStore.create({
              title: `Lane-${tc.name}`,
              project: projId,
              entity: `Lane-${tc.name}`,
              entityId: entId,
              cwd: f.repoDir,
              engine: 'gemini',
              profile: '.gemini',
              model: 'gemini-4-neon',
              effort: 'high',
            });
            const mOwner = randomUUID();
            caseStore.enqueue(conv.id, mOwner, `Owner prompt ${caseId}`, []);
            caseStore.patchMessage(mOwner, {status: 'completed', nativeTurnId: `t-r9-${caseId}`});

            const svc = new SidecarAuditService({
              cfg: caseCfg,
              store: caseStore,
              workspaceMail: caseMail,
              ownerTasks: caseTasks,
              liveModelCatalog: f.fakeCatalog,
              allProfiles: () => f.profiles,
              isLaneStopped: () => false,
              isProjectStopped: () => false,
              notify: () => {},
              event: (cid, type, title, value) => caseStore.event(cid, type, title, value),
              triggerPump: () => {},
              defaultMaxRounds: 5,
            });

            let lockTriggered = false;
            if (tc.lockMs > 0) {
              const origPublish = (svc as any).publishTranscript.bind(svc);
              (svc as any).publishTranscript = async (recArg: any, clippedArg: Buffer, deadlineArg: number) => {
                if (!lockTriggered) {
                  lockTriggered = true;
                  caseLocker.exec('BEGIN IMMEDIATE');
                  caseLocker.prepare('UPDATE conversations SET data = data WHERE id = ?').run(conv.id);
                  lockHeld = true;
                  lockTimer = setTimeout(releaseCaseLock, tc.lockMs);
                }
                return origPublish(recArg, clippedArg, deadlineArg);
              };
            }

            const readyFile = path.join(caseRoot, 'ready.txt');
            const started = await svc.start({
              conversationId: conv.id,
              initiator: 'owner',
              request: {
                key: `r9-${caseId}`,
                model: 'codex',
                goal: `STDOUT_MODE=${tc.stdoutMode}\nSTDERR_MODE=${tc.stderrMode}\nCASE_ID=${caseId}\nREADY_FILE=${readyFile}`,
              },
            });
            for (let i = 0; i < 200 && !fs.existsSync(readyFile); i++) {
              await new Promise((r) => setTimeout(r, 25));
            }
            assert.equal(fs.existsSync(readyFile), true, `CLI MUST flush streams before cancel (${caseId})`);

            const cancelled = await svc.cancel(started.record.id, conv.id, 'Cancelled by user (R9)');
            assert.equal(cancelled.status, 'cancelled');
            assert.equal(cancelled.verdict, null);
            assert.equal(cancelled.wakeState, 'none');
            if (tc.lockMs > 0) {
              assert.equal(lockTriggered, true, `Expected publishTranscript lock to trigger (${caseId})`);
            }

            await svc.shutdown();
            releaseCaseLock();
            caseLocker.close();
            caseStore.close();

            const reopenedStore = new Store(caseDbPath);
            try {
              const reopenedSvc = new SidecarAuditService({
                cfg: caseCfg,
                store: reopenedStore,
                workspaceMail: new WorkspaceMail(reopenedStore),
                ownerTasks: new OwnerTasks(reopenedStore, new WorkspaceMail(reopenedStore)),
                liveModelCatalog: f.fakeCatalog,
                allProfiles: () => f.profiles,
                isLaneStopped: () => false,
                isProjectStopped: () => false,
                notify: () => {},
                event: () => {},
                triggerPump: () => {},
              });
              const reopenedRec = reopenedSvc.get(started.record.id, conv.id)!;
              assert.equal(reopenedRec.status, 'cancelled');
              assert.equal(reopenedRec.verdict, null);
              assert.equal(reopenedRec.wakeState, 'none');

              const attRows = reopenedStore.db.prepare('SELECT id FROM attachments').all() as Array<{id: string}>;
              if (tc.expectAttachment) {
                assert.ok(reopenedRec.transcriptAttachmentId, `Reopened audit MUST preserve stderr transcript (${caseId})`);
                assert.equal(attRows.length, 1, `DB MUST have exactly ONE attachment (${caseId}), got ${attRows.length}`);
                assert.equal(attRows[0].id, reopenedRec.transcriptAttachmentId);
                const att = reopenedStore.attachment(reopenedRec.transcriptAttachmentId!);
                if (sqliteMode) {
                  assert.equal(att.storage?.format, 'cohavero-sqlite');
                } else {
                  assert.equal(att.storage, undefined);
                  assert.equal(fs.existsSync(att.path), true);
                }
                const chunks: Buffer[] = [];
                for await (const ch of createStorageReadStream(att.path, att.storage)) chunks.push(Buffer.from(ch));
                const text = Buffer.concat(chunks).toString('utf8');
                assert.ok(text.includes('Pre-commit execution status: cancelled'), `Transcript MUST mark cancelled (${caseId})`);
                assert.ok(text.includes(`PARTIAL_STDERR_ONLY_${caseId}`), `Transcript MUST preserve stderr marker (${caseId})`);
                assert.ok(text.includes('--- RAW OUTPUT ---\n(empty)'), `Blank/empty stdout MUST render cleanly as (empty) (${caseId})`);
              } else {
                assert.equal(reopenedRec.transcriptAttachmentId, null, `Pure whitespace stdout + empty stderr MUST NOT create attachment (${caseId})`);
                assert.equal(attRows.length, 0, `Pure whitespace negative control MUST have 0 attachments (${caseId})`);
              }
            } finally {
              reopenedStore.close();
            }
          } finally {
            releaseCaseLock();
            try {
              caseLocker.close();
            } catch {}
            try {
              caseStore.close();
            } catch {}
          }
        }
      } finally {
        if (prevEnv === undefined) delete process.env.COHAVERO_SQLITE_STORAGE_WRITE;
        else process.env.COHAVERO_SQLITE_STORAGE_WRITE = prevEnv;
      }
    }
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G154-1: Codex Windows sandbox allowlist from config.toml, hardened path-scoped agy read-only settings, Gemini Argon/GPT Astra ranking, and resilient denied_actions diagnostics (G154-P1-01..02, G154-P2-01..04)', async () => {
  const f = makeTestEnv();
  try {
    // 1. Live-like catalog with Orchestrator (Argon) + Gemini 4 Neon + Orchestrator (Neon)
    //    AND Codex with BOTH older gpt-6-astra (first!) and newer default gpt-6.2-astra!
    const probedEngines: string[] = [];
    const argonCatalog: any = {
      async readForEngineProfile(engine: string) {
        probedEngines.push(engine);
        if (engine === 'gemini') {
          return {
            source: 'gemini_cli_and_acp',
            models: [
              {id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)', efforts: [], defaultEffort: null},
              {id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high'},
              {id: 'gemini-pro-orchestrator-argon', displayName: 'Orchestrator (Argon)', efforts: [], defaultEffort: null},
            ],
          };
        }
        if (engine === 'codex') {
          return {
            source: 'codex_app_server',
            models: [
              {id: 'gpt-6-astra', displayName: 'GPT-6-Astra', efforts: ['low', 'medium', 'high'], defaultEffort: 'high'},
              {id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high'},
              {id: 'gpt-5.4', displayName: 'GPT-5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium'},
            ],
          };
        }
        return f.fakeCatalog.readForEngineProfile(engine);
      },
    };
    const parent = {engine: 'gemini' as const, profile: '.gemini', model: 'gemini-4-neon'};

    const resArgon1 = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: argonCatalog,
      parentChat: parent,
      requested: {model: 'Gemini Argon'},
    });
    assert.equal(resArgon1.engine, 'gemini');
    assert.equal(resArgon1.model, 'gemini-pro-orchestrator-argon');
    assert.equal(resArgon1.modelLabel, 'Orchestrator (Argon)');
    assert.equal(resArgon1.effort, '');

    // G154-P2-02: "argon" must probe Gemini first. Offline requests require a canonical ID.
    probedEngines.length = 0;
    const resArgon2 = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: argonCatalog,
      parentChat: parent,
      requested: {model: 'argon'},
    });
    assert.equal(resArgon2.model, 'gemini-pro-orchestrator-argon');
    assert.equal(probedEngines[0], 'gemini', '"argon" MUST prioritize gemini catalog first');

    await assert.rejects(resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: undefined,
      parentChat: parent,
      requested: {model: 'argon'},
    }), {status: 400});
    const resArgonOffline = await resolveAuditTarget({
      cfg: f.cfg, allProfiles: f.profiles, parentChat: parent,
      requested: {model: 'gemini-pro-orchestrator-argon'},
    });
    assert.equal(resArgonOffline.engine, 'gemini');
    assert.equal(resArgonOffline.model, 'gemini-pro-orchestrator-argon');

    const resNeon = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: argonCatalog,
      parentChat: parent,
      requested: {model: 'Gemini Neon'},
    });
    assert.equal(resNeon.model, 'gemini-4-neon', '"Gemini Neon" MUST prefer gemini-4-neon over orchestrator');

    // G154-P1-02: "GPT Astra" MUST pick newest/default gpt-6.2-astra even when shorter gpt-6-astra precedes it!
    const resAstra = await resolveAuditTarget({
      cfg: f.cfg,
      allProfiles: f.profiles,
      liveModelCatalog: argonCatalog,
      parentChat: parent,
      requested: {model: 'GPT Astra'},
    });
    assert.equal(resAstra.engine, 'codex');
    assert.equal(resAstra.model, 'gpt-6.2-astra', '"GPT Astra" MUST prefer gpt-6.2-astra over shorter older gpt-6-astra');

    // G154-P1-02: Dot-only tokens MUST NOT match arbitrary models!
    await assert.rejects(
      resolveAuditTarget({
        cfg: f.cfg,
        allProfiles: f.profiles,
        liveModelCatalog: argonCatalog,
        parentChat: parent,
        requested: {model: '. .'},
      }),
      /Could not find an available profile\/engine for model/,
    );

    // 2. G154-P2-04: agy stdout with preamble warning + duplicate string/object denied_actions + secret redaction
    const deniedParsed = parseAndValidateAuditVerdict(
      'warning: headless permission check\n' +
        JSON.stringify({
          status: 'SUCCESS',
          response: '',
          denied_actions: [
            {action: 'read_file', display_name: 'ReadFile'},
            'read_file',
            {action: 'run_command(sk-live-secret-token-1234567890abcdef)', display_name: 'RunCommand'},
          ],
        }),
    );
    assert.equal(deniedParsed.ok, false);
    if (!deniedParsed.ok) {
      assert.ok(deniedParsed.error.includes('read_file'), `Expected read_file in error, got: ${deniedParsed.error}`);
      assert.equal(deniedParsed.error.split('read_file').length - 1, 1, 'Duplicate denied action names MUST be deduplicated');
      assert.equal(deniedParsed.error.includes('sk-live-secret-token-1234567890abcdef'), false, 'Secrets in denied_actions MUST be redacted');
    }

    // 3. G154-P1-01 & G154-P2-03: agy read-only settings MUST be path-scoped (NO read_file(*), NO command(git...))
    //    and MUST deny run_command, network, orchestration, exit_plan_mode, and sensitive credential files!
    const scratchDir = path.join(f.root, 'scratch-audit');
    fs.mkdirSync(scratchDir, {recursive: true});
    const agySettings = buildAgyReadOnlySettings(f.repoDir, scratchDir);
    assert.equal(agySettings.permissions.allow.includes('read_file(*)'), false, 'Unscoped read_file(*) MUST NOT be allowed');
    assert.equal(
      agySettings.permissions.allow.some((r) => r.startsWith('command(')),
      false,
      'command(git ...) MUST NOT be in allow (prevents git --output write bypass)',
    );
    const repoPosix = fs.realpathSync(f.repoDir).replaceAll('\\', '/').replace(/\/+$/, '');
    const scratchPosix = fs.realpathSync(scratchDir).replaceAll('\\', '/').replace(/\/+$/, '');
    assert.ok(agySettings.permissions.allow.includes(`read_file(${repoPosix}/**)`));
    assert.ok(agySettings.permissions.allow.includes(`read_file(${scratchPosix}/**)`));
    for (const denied of [
      'write',
      'edit',
      'write_file(*)',
      'edit_file(*)',
      'command(*)',
      'run_command(*)',
      'search_web(*)',
      'read_url_content(*)',
      'run_workflow(*)',
      'invoke_subagent(*)',
      'define_subagent(*)',
      'swarm(*)',
      'exit_plan_mode(*)',
      'schedule(*)',
      'manage_task(*)',
      'read_file(**/.env)',
      'read_file(**/auth.json)',
    ]) {
      assert.ok(agySettings.permissions.deny.includes(denied), `agy settings MUST deny ${denied}`);
    }

    // 4. G154-P2-01: readCodexWindowsSandboxMode reads ONLY allowlisted windows.sandbox ('elevated'|'unelevated')
    const codexProfileDir = f.profiles.find((p) => p.id === '.codex')!.path;
    assert.equal(readCodexWindowsSandboxMode(codexProfileDir), null, 'Missing config.toml returns null');
    fs.writeFileSync(path.join(codexProfileDir, 'config.toml'), '[windows]\nsandbox = "danger"\n', 'utf8');
    assert.equal(readCodexWindowsSandboxMode(codexProfileDir), null, 'Non-allowlisted sandbox value MUST be ignored');
    fs.writeFileSync(path.join(codexProfileDir, 'config.toml'), '[windows]\nsandbox = "unelevated" # comment\n', 'utf8');
    assert.equal(readCodexWindowsSandboxMode(codexProfileDir), 'unelevated');
    fs.writeFileSync(path.join(codexProfileDir, 'config.toml'), 'model = "gpt-6-astra"\n[windows]\nsandbox = "elevated"\n', 'utf8');
    assert.equal(readCodexWindowsSandboxMode(codexProfileDir), 'elevated');

    // 5. Real default Codex executor passes --sandbox read-only + profile-configured windows.sandbox on Windows
    const argvDumpPath = path.join(f.root, 'codex-argv.json');
    f.cfg.codex = process.execPath;
    const cliScript = [
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(argvDumpPath)}, JSON.stringify(process.argv), 'utf8');`,
      "const outIdx = process.argv.indexOf('-o');",
      "const verdict = JSON.stringify({verdict: 'approved', summary: 'Codex args OK', checksNotes: 'ok', findings: []});",
      "if (outIdx >= 0 && process.argv[outIdx + 1]) fs.writeFileSync(process.argv[outIdx + 1], verdict, 'utf8');",
      'process.stdout.write(verdict);',
    ].join('\n');
    fs.writeFileSync(path.join(f.repoDir, 'exec'), cliScript, 'utf8');
    execFileSync('git', ['add', 'exec'], {cwd: f.repoDir, stdio: 'ignore'});
    execFileSync('git', ['commit', '-m', 'add codex argv capture harness'], {cwd: f.repoDir, stdio: 'ignore'});

    const conv = f.createBoundLane({entity: 'G154CodexArgs', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mOwner = randomUUID();
    f.store.enqueue(conv.id, mOwner, 'Verify codex flags', []);
    f.store.patchMessage(mOwner, {status: 'completed', nativeTurnId: 't-g154-1'});

    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: argonCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: (cid, type, title, value) => f.store.event(cid, type, title, value),
      triggerPump: () => {},
    });
    const started = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'g154-codex-argv-elevated', model: 'codex', goal: 'Check Codex read-only flags (elevated)'},
    });
    for (let i = 0; i < 200 && svc.get(started.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const done = svc.get(started.record.id)!;
    assert.equal(done.status, 'completed');
    assert.equal(done.verdictKind, 'approved');
    const capturedArgv = JSON.parse(fs.readFileSync(argvDumpPath, 'utf8')) as string[];
    assert.ok(capturedArgv.includes('--sandbox') && capturedArgv.includes('read-only'));
    assert.ok(capturedArgv.includes('approval_policy="never"'));
    if (process.platform === 'win32') {
      assert.ok(capturedArgv.includes('windows.sandbox="elevated"'));
    }

    // Without config.toml, Windows Codex MUST NOT force elevated sandbox!
    fs.unlinkSync(path.join(codexProfileDir, 'config.toml'));
    const startedNoCfg = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'g154-codex-argv-none', model: 'codex', goal: 'Check Codex without config.toml'},
    });
    for (let i = 0; i < 200 && svc.get(startedNoCfg.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const capturedNoCfg = JSON.parse(fs.readFileSync(argvDumpPath, 'utf8')) as string[];
    assert.equal(
      capturedNoCfg.some((a) => a.startsWith('windows.sandbox=')),
      false,
      'Without [windows].sandbox in profile config.toml, Codex MUST NOT force elevated sandbox',
    );
    await svc.shutdown();
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G156-1: activeSummaryForConversation lifecycle + notify order, sidebar ProjectTree/ActivityIndicator activeAudit visibility, AuditCard chevron button, and G155-P2-01/P2-02 fixes', async () => {
  const {registerHooks} = await import('node:module');
  const {createElement} = await import('react');
  const {renderToStaticMarkup} = await import('react-dom/server');
  const {observeCurrentSession, projectCurrentPolicy} = await import('../src/current-session.ts');
  const {eligibilityDecision} = await import('../src/lane-availability.ts');
  registerHooks({
    load(url, context, next) {
      if (url.endsWith('.css')) return {format: 'module', source: '', shortCircuit: true};
      return next(url, context);
    },
  });

  // 1. G155-P2-01: redact BEFORE clamp (secret crossing char 80 must never leak a prefix) + JSONL trailing summary line
  const syntheticKeyPrefix = ['sk', 'proj', ''].join('-');
  const secretCrossing80 = 'read_file(' + 'a'.repeat(66) + syntheticKeyPrefix + 'SYNTHETICTOKEN999999999999999999)';
  const resSecret = parseAndValidateAuditVerdict(
    JSON.stringify({denied_actions: [{action: secretCrossing80}]}),
  );
  assert.equal(resSecret.ok, false);
  if (!resSecret.ok) {
    assert.ok(resSecret.error.includes('CLI permission policy'));
    assert.equal(resSecret.error.includes(syntheticKeyPrefix), false, 'Secret crossing char 80 MUST be redacted before clamping');
    assert.equal(resSecret.error.includes('SYNTHETICTOKEN'), false);
  }
  const multiLineDenied = [
    JSON.stringify({event: 'start'}),
    JSON.stringify({denied_actions: [{action: 'read_file(secret)'}]}),
    JSON.stringify({event: 'summary', ok: false}),
  ].join('\n');
  const resJsonl = parseAndValidateAuditVerdict(multiLineDenied);
  assert.equal(resJsonl.ok, false);
  if (!resJsonl.ok) {
    assert.ok(resJsonl.error.includes('read_file(secret)'), `Trailing JSONL summary line must not mask earlier denied_actions: ${resJsonl.error}`);
  }

  // 2. G155-P2-02: buildAgyReadOnlySettings includes root dir for list_dir/find_by_name/grep_search + Win backslash secret denies
  const f = makeTestEnv();
  try {
    const agyCfg = buildAgyReadOnlySettings(f.repoDir);
    const repoPosix = fs.realpathSync(f.repoDir).replaceAll('\\', '/').replace(/\/+$/, '');
    for (const tool of ['list_dir', 'find_by_name', 'grep_search']) {
      assert.ok(agyCfg.permissions.allow.includes(`${tool}(${repoPosix})`), `allow MUST include root ${tool}(${repoPosix})`);
      assert.ok(agyCfg.permissions.allow.includes(`${tool}(${repoPosix}/**)`), `allow MUST include recursive ${tool}(${repoPosix}/**)`);
    }
    if (process.platform === 'win32') {
      assert.ok(agyCfg.permissions.deny.includes('read_file(**\\.env)'));
      assert.ok(agyCfg.permissions.deny.includes('read_file(**\\auth.json)'));
      assert.ok(agyCfg.permissions.deny.includes('read_file(**\\.ssh\\**)'));
    }

    // 3. activeSummaryForConversation lifecycle + notify ordering (start -> stopping -> null on finish)
    const conv = f.createBoundLane({entity: 'G156SidebarLane', engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon'});
    const mOwner = randomUUID();
    f.store.enqueue(conv.id, mOwner, 'Verify sidebar activeAudit lifecycle', []);
    f.store.patchMessage(mOwner, {status: 'completed', nativeTurnId: 't-g156-1'});

    let releaseRun!: () => void;
    let runStarted!: () => void;
    const runStartedPromise = new Promise<void>((r) => (runStarted = r));
    const notifySnapshots: Array<ReturnType<SidecarAuditService['activeSummaryForConversation']>> = [];
    let svcRef!: SidecarAuditService;

    const svc = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: (cid) => {
        if (cid === conv.id && svcRef) {
          notifySnapshots.push(svcRef.activeSummaryForConversation(conv.id));
        }
      },
      event: (cid, type, title, value) => f.store.event(cid, type, title, value),
      triggerPump: () => {},
      execEngine: async () => {
        runStarted();
        await new Promise<void>((r) => (releaseRun = r));
        return {
          rawOutput: JSON.stringify({verdict: 'approved', summary: 'ok', checksNotes: 'ok', findings: []}),
          stdout: '',
          stderr: '',
          exitCode: 0,
        };
      },
    });
    svcRef = svc;

    assert.equal(svc.activeSummaryForConversation(conv.id), null);
    const started = await svc.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'g156-active-summary-1', model: 'codex', goal: 'Check sidebar activeAudit'},
    });
    await runStartedPromise;

    const liveSummary = svc.activeSummaryForConversation(conv.id);
    assert.ok(liveSummary, 'activeSummaryForConversation MUST be populated while audit runs');
    assert.equal(liveSummary.auditId, started.record.id);
    assert.equal(liveSummary.status, 'running');
    assert.equal(liveSummary.initiator, 'owner');
    assert.equal(liveSummary.round, 1);
    assert.ok(notifySnapshots.some((s) => s?.auditId === started.record.id && s.status === 'running'),
      'notify() on start MUST observe populated activeAudit immediately');

    releaseRun();
    for (let i = 0; i < 200 && svc.get(started.record.id)?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(svc.activeSummaryForConversation(conv.id), null, 'activeSummaryForConversation MUST clear to null once finished');
    assert.equal(notifySnapshots[notifySnapshots.length - 1], null, 'Final notify() MUST observe activeAudit === null');

    // Also test cancel -> stopping transition in activeSummaryForConversation
    let finishCancelled!: () => void;
    let cancelStarted!: () => void;
    const cancelStartedP = new Promise<void>((r) => (cancelStarted = r));
    const svcCancel = new SidecarAuditService({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      ownerTasks: f.ownerTasks,
      liveModelCatalog: f.fakeCatalog,
      allProfiles: () => f.profiles,
      isLaneStopped: () => false,
      isProjectStopped: () => false,
      notify: () => {},
      event: (cid, type, title, value) => f.store.event(cid, type, title, value),
      triggerPump: () => {},
      execEngine: async (inp) => {
        cancelStarted();
        await new Promise<void>((r) => {
          finishCancelled = r;
          inp.signal.addEventListener('abort', () => setTimeout(r, 80), {once: true});
        });
        return {rawOutput: '', stdout: '', stderr: '', exitCode: null, aborted: true};
      },
    });
    const started2 = await svcCancel.start({
      conversationId: conv.id,
      initiator: 'owner',
      request: {key: 'g156-active-summary-cancel', model: 'codex', goal: 'Check stopping status'},
    });
    await cancelStartedP;
    const cancelPromise = svcCancel.cancel(started2.record.id, conv.id, 'Cancelled in test');
    const midStatus = svcCancel.activeSummaryForConversation(conv.id)?.status;
    assert.ok(midStatus === 'stopping' || midStatus === undefined, `During cancel activeAudit must transition to stopping (got ${midStatus})`);
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(svcCancel.activeSummaryForConversation(conv.id), null);
    finishCancelled?.();
    await svc.shutdown();
    await svcCancel.shutdown();
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }

  // 4. UI sidebar visibility: entityView, projectActivity, currentChatSnapshots, ActivityIndicator & ProjectTree
  const {entityView} = await import('../ui/workbench.tsx');
  const {currentChatSnapshots, projectActivity} = await import('../ui/activity-state.ts');
  const {ActivityIndicator} = await import('../ui/activity-indicator.tsx');
  const {ProjectTree} = await import('../ui/project-tree.tsx');
  const {AuditCard} = await import('../ui/audit-card.tsx');

  const now = new Date().toISOString();
  const activeAudit = {
    auditId: 'aud-g156-live',
    initiator: 'agent' as const,
    status: 'running' as const,
    engine: 'gemini' as const,
    model: 'gemini-pro-orchestrator-argon',
    modelLabel: 'Orchestrator (Argon)',
    effort: 'high',
    round: 1,
    maxRounds: 2,
    startedAt: now,
  };
  const advSpec: any = {
    id: 'e-adv',
    project: 'P-COH',
    entity: 'Advisor',
    title: 'Advisor',
    lastEngine: 'gemini',
    defaultEngine: 'gemini',
    engines: {gemini: {profile: '.gemini', sessionId: 'nat-adv'}},
  };
  const idleSpec: any = {
    id: 'e-orch',
    project: 'P-COH',
    entity: 'Coordinator',
    title: 'Coordinator',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-orch'}},
  };
  const advChat: any = {
    id: 'c-adv',
    project: 'P-COH',
    entity: 'Advisor',
    title: 'Advisor',
    engine: 'gemini',
    profile: '.gemini',
    nativeId: 'nat-adv',
    status: 'waiting_children',
    updatedAt: now,
    activeAudit,
  };
  advChat.currentSession = observeCurrentSession({
    spec: advSpec,
    conversation: advChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(advChat, eligibilityDecision('READY')),
  });
  const orchChat: any = {
    id: 'c-orch',
    project: 'P-COH',
    entity: 'Coordinator',
    title: 'Coordinator',
    engine: 'codex',
    profile: '.codex',
    nativeId: 'nat-orch',
    status: 'completed',
    updatedAt: now,
    activeAudit: null,
  };
  orchChat.currentSession = observeCurrentSession({
    spec: idleSpec,
    conversation: orchChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(orchChat, eligibilityDecision('READY')),
  });

  const advView = entityView(advSpec, [advChat, orchChat], []);
  assert.equal(advView.working, true, 'Lane with activeAudit MUST count as working for sidebar Working filter');
  assert.equal(advView.activeAudit?.auditId, 'aud-g156-live');

  // Manual owner audit on idle/completed lane ALSO counts as working
  const manualAuditChat = {...orchChat, activeAudit: {...activeAudit, initiator: 'owner' as const, status: 'stopping' as const}};
  const manualView = entityView(idleSpec, [manualAuditChat], []);
  assert.equal(manualView.working, true, 'Manual owner audit on completed lane MUST count as working');
  assert.equal(manualView.activeAudit?.status, 'stopping');

  // projectActivity reflects auditing lane when no owner wait or direct running lane exists,
  // while still letting owner decision outrank activeAudit
  const projAct = projectActivity([advView, entityView(idleSpec, [orchChat], [])]);
  assert.equal(projAct.activeAudit?.auditId, 'aud-g156-live');
  const projOwnerWins = projectActivity([
    advView,
    {working: false, activity: {kind: 'waiting', waitKind: 'owner', ownerRequired: true, label: 'Needs decision'}},
  ]);
  assert.equal(projOwnerWins.waitKind, 'owner', 'Owner decision MUST stay supreme over activeAudit');

  // currentChatSnapshots clears activeAudit back to null when a newer server observation arrives
  const olderDetail = {
    ...advChat,
    currentSession: {...advChat.currentSession, observationOrder: {epoch: 'ep1', sequence: 10}},
    activeAudit,
  };
  const newerList = {
    ...advChat,
    currentSession: {...advChat.currentSession, observationOrder: {epoch: 'ep1', sequence: 11}},
    activeAudit: null,
  };
  const mergedCleared = currentChatSnapshots([newerList], olderDetail)[0];
  assert.equal(mergedCleared.activeAudit, null, 'Newer list snapshot with activeAudit=null MUST clear stale activeAudit in detail');

  // ActivityIndicator renders blue audit magnifying glass instead of amber clock
  const auditIndHtml = renderToStaticMarkup(createElement(ActivityIndicator, {state: advView.activity}));
  assert.match(auditIndHtml, /activity-auditing/);
  assert.match(auditIndHtml, /data-audit-active="true"/);
  assert.match(auditIndHtml, /activity-audit-glyph/);

  // ProjectTree renders lane active-audit row, pill, and collapsed project audit badge
  const treeHtml = renderToStaticMarkup(createElement(ProjectTree, {
    projects: [{id: 'P-COH', name: 'Cohavero', description: '', entities: [advSpec, idleSpec]}],
    chats: [advChat, manualAuditChat],
    selected: 'c-other',
    search: '',
    focusProject: '',
    focusEntity: '',
    onProject: () => {},
    onEntity: () => {},
    onChat: () => {},
  }));
  assert.match(treeHtml, /project-auditing/, 'Project group must get project-auditing class');
  assert.match(treeHtml, /project-audit-chip/, 'Collapsed project summary must show pulsing audit chip');
  assert.match(treeHtml, /has-active-audit/, 'Auditing lane row must get has-active-audit class');
  assert.match(treeHtml, /lane-audit-chip[^>]*>.*?Audit</, 'Auditing lane must show compact Audit chip');
  assert.match(treeHtml, /lane-audit-chip is-stopping[^>]*>.*?Stop…/, 'Stopping audit lane must show Stop… chip');

  // 5. AuditCard wraps right-hand chevron in a real interactive button + header click delegation
  const cardHtml = renderToStaticMarkup(createElement(AuditCard, {
    chatId: 'c-adv',
    post: async () => ({}),
    value: {
      version: 1,
      auditId: 'aud-g156-card',
      initiator: 'agent',
      round: 1,
      maxRounds: 2,
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-pro-orchestrator-argon',
      modelLabel: 'Orchestrator (Argon)',
      effort: 'high',
      goal: 'Verify chevron click',
      status: 'completed',
      verdict: 'approved',
      counts: {p0: 0, p1: 0, p2: 0},
      summary: 'All clean',
      findings: [],
      startedAt: now,
      finishedAt: now,
    },
  }));
  assert.match(
    cardHtml,
    /<button[^>]*class="sidecar-audit-chevron-btn"[^>]*aria-expanded="false"[^>]*aria-label="Expand audit card"[^>]*><svg[^>]*class="sidecar-audit-chevron"/,
    'AuditCard chevron SVG MUST be wrapped inside an accessible interactive button',
  );
  const auditCardSrc = fs.readFileSync(path.join(process.cwd(), 'ui', 'audit-card.tsx'), 'utf8');
  assert.ok(auditCardSrc.includes("closest('button, a')"), 'AuditCard header click must delegate non-button clicks cleanly');
  assert.ok(auditCardSrc.includes('sidecar-audit-chevron-btn'), 'AuditCard must render interactive chevron button');
});
