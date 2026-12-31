import assert from 'node:assert/strict';
import test from 'node:test';
import { validateWorkerPoolConfig } from '../src/config.ts';
import {
  WORKER_SERVICE_TIERS, effectiveCodexServiceTier, normalizeWorkerServiceTier,
} from '../src/worker-pool-constants.ts';
import {
  DEFAULT_AUDIT_ROLE_IDLE_TIMEOUT_SECONDS,
  WORKER_ROLES,
  isForbiddenWorkerEnvKey,
  resolveInheritedWorkerConfig,
  validateProjectDefaultsMap,
  validateWorkerDefaultsLayer,
  validateWorkerEnvMap,
  validateWorkerRole,
  validateWorkerScopedDefaults,
} from '../src/worker-pool-defaults.ts';
import { assertLinksAllowed, normalizeStartWorkersRequest } from '../src/worker-pool-schema.ts';
import { validateWorkerPoolRequestEligibility } from '../src/worker-pool-scheduler.ts';
import { assertWslAllowed } from '../src/worker-pool-wsl.ts';

const invalidRequest = { status: 400, code: 'WORKER_REQUEST_INVALID' };
const worktree = { workspace: 'worktree' } as const;
const readOnly = { workspace: 'read_only' } as const;

test('builtin worker preferences and the legacy pool timeouts work without a role or defaults', () => {
  const resolved = resolveInheritedWorkerConfig({ task: worktree });
  const { sources, ...snapshot } = resolved.snapshot;
  assert.deepEqual(snapshot, {
    role: null, engine: 'auto', profile: 'auto', model: '', effort: '', wslDistro: null,
    linkIgnoredDirs: [], checkWhitespace: false, timeoutSeconds: 900, idleTimeoutSeconds: 240,
    toolIdleTimeoutSeconds: 480, envKeys: [],
  });
  assert.ok(Object.values(sources).every(source => source === 'builtin'));
  assert.equal(sources.serviceTier, 'builtin');
  assert.equal(Object.hasOwn(resolved, 'serviceTier'), false);
  assert.deepEqual(resolved.env, {});
  assert.equal(resolved.wslDistro, undefined);
  const legacy = resolveInheritedWorkerConfig({
    poolCfg: { enabled: true, defaultTimeoutSeconds: 750, idleTimeoutSeconds: 300, toolIdleTimeoutSeconds: 550 },
    task: worktree,
  });
  assert.equal(legacy.timeoutSeconds, 750);
  assert.equal(legacy.idleTimeoutSeconds, 300);
  assert.equal(legacy.toolIdleTimeoutSeconds, 550);
});

test('service tiers normalize case and spaces but reject controls and invalid types with a field label', () => {
  assert.deepEqual(WORKER_SERVICE_TIERS, ['default', 'fast', 'ultrafast']);
  assert.equal(normalizeWorkerServiceTier(undefined), undefined);
  for (const tier of WORKER_SERVICE_TIERS) {
    assert.equal(normalizeWorkerServiceTier(' ' + tier.toUpperCase() + ' '), tier);
  }
  for (const raw of [null, 1, false, {}, ['fast'], '', ' ', 'priority', 'fast\n', '\tfast', 'fast\x7f', 'ultra\0fast']) {
    assert.throws(() => normalizeWorkerServiceTier(raw), {
      ...invalidRequest, message: 'serviceTier must be default, fast, or ultrafast',
    });
    assert.throws(() => validateWorkerDefaultsLayer({ serviceTier: raw }, 'task'), {
      ...invalidRequest, message: 'task.serviceTier must be default, fast, or ultrafast',
    });
  }
});

test('only remote Codex uses the first non-empty service tier, including an explicit reset', () => {
  assert.equal(effectiveCodexServiceTier('codex', undefined), '');
  assert.equal(effectiveCodexServiceTier('codex', false, null, '', ' ', undefined, ' FAST ', 'ultrafast'), 'fast');
  assert.equal(effectiveCodexServiceTier('codex', undefined, ' UltraFast ', 'fast'), 'ultrafast');
  for (const reset of [' DEFAULT ', 'unsupported']) {
    assert.equal(effectiveCodexServiceTier('codex', false, reset, 'fast'), '');
  }
  assert.equal(effectiveCodexServiceTier('codex', true, 'fast'), '');
  for (const engine of ['claude', 'gemini']) assert.equal(effectiveCodexServiceTier(engine, false, 'ultrafast'), '');
});

test('only Codex pool profiles accept a service tier, even with relaxed unknown keys', () => {
  const profile = (engine: string, serviceTier: unknown) => validateWorkerPoolConfig({
    enabled: true, profiles: { primary: { engine, serviceTier, enabled: true, maxConcurrent: 1, weight: 10 } },
  }, { strictUnknownKeys: false }).profiles!.primary;
  assert.equal(Object.hasOwn(profile('codex', undefined), 'serviceTier'), false);
  for (const tier of WORKER_SERVICE_TIERS) {
    assert.equal(profile('codex', ' ' + tier.toUpperCase()).serviceTier, tier);
    for (const engine of ['gemini', 'claude']) {
      assert.throws(() => profile(engine, tier), {
        message: 'workerPool.profiles[primary].serviceTier is only supported for codex profiles',
      });
    }
  }
  for (const raw of ['priority', null, 2, 'fast\r']) {
    assert.throws(() => profile('codex', raw), {
      ...invalidRequest, message: 'workerPool.profiles[primary].serviceTier must be default, fast, or ultrafast',
    });
  }
});

test('all six preference layers retain the winning service tier and its source', () => {
  const poolCfg = validateWorkerPoolConfig({
    enabled: true,
    defaults: { serviceTier: 'FAST', roleDefaults: { code: { serviceTier: 'default' } } },
    projectDefaults: {
      alpha: { serviceTier: 'ultrafast', roleDefaults: { code: { serviceTier: 'ultrafast' } } },
      beta: { serviceTier: 'ultrafast' },
    },
  });
  const task = { ...readOnly, role: 'code' } as const;
  const batch = { serviceTier: 'fast' } as const;
  const projectId = 'alpha';
  for (const [options, tier, source] of [
    [{ task: worktree }, 'fast', 'platform'],
    [{ projectId, task: worktree }, 'ultrafast', 'project'],
    [{ projectId: 'beta', task }, 'default', 'role'],
    [{ projectId, task }, 'ultrafast', 'role'],
    [{ projectId, batch, task }, 'fast', 'batch'],
    [{ projectId, batch, task: { ...task, serviceTier: 'default' } }, 'default', 'task'],
  ] as const) {
    const resolved = resolveInheritedWorkerConfig({ poolCfg, ...options });
    assert.equal(resolved.serviceTier, tier);
    assert.equal(resolved.snapshot.serviceTier, tier);
    assert.equal(resolved.snapshot.sources.serviceTier, source);
  }
});

test('each layer overrides the previous one and records the source without exposing environment values', () => {
  const poolCfg = validateWorkerPoolConfig({
    enabled: true,
    defaults: {
      profile: 'primary', model: 'base', engine: 'auto', checkWhitespace: false,
      env: { COLOR: 'value-1', BASE: 'value-base' },
      roleDefaults: {
        audit: { engine: 'codex', model: 'review', effort: 'high', env: { Color: 'value-2', REVIEW: 'value-review' } },
        code: { profile: 'other' },
      },
    },
    projectDefaults: {
      beta: { effort: 'low', env: { color: 'project-only' } },
      alpha: {
        model: 'alpha', effort: 'low', env: { color: 'value-3', PROJECT: 'value-project' },
        roleDefaults: { audit: { model: 'alpha-review', effort: 'xhigh', env: { CoLor: 'value-4', LOCAL: 'value-local' } } },
      },
    },
  });
  const task = { ...worktree, role: 'audit' } as const;
  const base = resolveInheritedWorkerConfig({ poolCfg, task: worktree });
  assert.equal(base.model, 'base');
  assert.equal(base.env.COLOR, 'value-1');
  const review = resolveInheritedWorkerConfig({ poolCfg, projectId: 'beta', task });
  assert.equal(review.model, 'review');
  assert.equal(review.effort, 'high');
  assert.equal(review.env.Color, 'value-2');
  assert.equal(review.env.color, undefined);
  assert.equal(review.snapshot.sources.effort, 'role');
  assert.equal(review.snapshot.sources['env.Color'], 'role');
  const project = resolveInheritedWorkerConfig({ poolCfg, projectId: 'alpha', task });
  assert.equal(project.effort, 'xhigh');
  assert.equal(project.model, 'alpha-review');
  assert.equal(project.env.CoLor, 'value-4');
  const batch = { role: 'audit', effort: 'max', checkWhitespace: true, env: { colOR: 'value-5', BATCH: 'value-batch' } } as const;
  const grouped = resolveInheritedWorkerConfig({ poolCfg, projectId: 'alpha', batch, task: worktree });
  assert.equal(grouped.effort, 'max');
  assert.equal(grouped.snapshot.sources.effort, 'batch');
  assert.equal(grouped.env.colOR, 'value-5');
  assert.equal(grouped.snapshot.sources.role, 'batch');
  const final = resolveInheritedWorkerConfig({
    poolCfg, projectId: 'alpha', batch: { ...batch, role: 'code' },
    task: { ...task, effort: 'medium', timeoutSeconds: 1200, env: { cOLOR: 'value-6', ITEM: 'value-item' } },
  });
  assert.equal(final.role, 'audit');
  assert.equal(final.engine, 'codex');
  assert.equal(final.profile, 'primary');
  assert.equal(final.model, 'alpha-review');
  assert.equal(final.effort, 'medium');
  assert.equal(final.checkWhitespace, true);
  assert.equal(final.timeoutSeconds, 1200);
  assert.deepEqual(final.env, {
    BASE: 'value-base', REVIEW: 'value-review', PROJECT: 'value-project', LOCAL: 'value-local',
    BATCH: 'value-batch', ITEM: 'value-item', cOLOR: 'value-6',
  });
  const { sources } = final.snapshot;
  assert.equal(sources.role, 'task');
  assert.equal(sources.engine, 'role');
  assert.equal(sources.profile, 'platform');
  assert.equal(sources.model, 'role');
  assert.equal(sources.effort, 'task');
  assert.equal(sources.checkWhitespace, 'batch');
  assert.equal(sources.timeoutSeconds, 'task');
  assert.equal(sources.idleTimeoutSeconds, 'role');
  assert.equal(sources.env, 'task');
  assert.equal(sources['env.cOLOR'], 'task');
  assert.equal(sources['env.COLOR'], undefined);
  assert.equal(sources['env.PROJECT'], 'project');
  assert.equal(sources['env.LOCAL'], 'role');
  assert.deepEqual(final.snapshot.envKeys, ['BASE', 'BATCH', 'ITEM', 'LOCAL', 'PROJECT', 'REVIEW', 'cOLOR']);
  assert.equal(Object.hasOwn(final.snapshot, 'env'), false);
  assert.doesNotMatch(JSON.stringify(final.snapshot), /value-/);
  assert.equal(poolCfg.defaults?.env?.COLOR, 'value-1');
});

test('audit and arch raise inherited idle timeouts after merging and require enough total time', () => {
  assert.equal(DEFAULT_AUDIT_ROLE_IDLE_TIMEOUT_SECONDS, 600);
  for (const role of ['audit', 'arch'] as const) {
    const task = { ...readOnly, role };
    const generic = { idleTimeoutSeconds: 240, toolIdleTimeoutSeconds: 480 };
    for (const scope of [generic, { defaults: generic }, { projectDefaults: { alpha: generic } }]) {
      const defaults = resolveInheritedWorkerConfig({
        poolCfg: { enabled: true, defaultTimeoutSeconds: 1800, ...scope }, projectId: 'alpha', batch: { role }, task: readOnly,
      });
      assert.equal(defaults.idleTimeoutSeconds, 600);
      assert.equal(defaults.toolIdleTimeoutSeconds, 600);
      assert.equal(defaults.timeoutSeconds, 1800);
      assert.equal(defaults.snapshot.sources.idleTimeoutSeconds, 'role');
      assert.equal(defaults.snapshot.sources.toolIdleTimeoutSeconds, 'role');
    }
    const longer = resolveInheritedWorkerConfig({
      poolCfg: { enabled: true, idleTimeoutSeconds: 660, toolIdleTimeoutSeconds: 840 },
      task: { ...worktree, role },
    });
    assert.equal(longer.idleTimeoutSeconds, 660);
    assert.equal(longer.toolIdleTimeoutSeconds, 840);
    const poolCfg = { enabled: true, defaultTimeoutSeconds: 120 };
    const short = { ...invalidRequest, message: /audit and arch roles require timeoutSeconds >= 600/ };
    assert.throws(() => resolveInheritedWorkerConfig({ poolCfg, task }), short);
    assert.throws(() => resolveInheritedWorkerConfig({ task: { ...task, timeoutSeconds: 120 } }), short);
    assert.throws(() => resolveInheritedWorkerConfig({ batch: { timeoutSeconds: 599 }, task }), short);
    const capped = resolveInheritedWorkerConfig({
      poolCfg, task: { ...task, timeoutSeconds: 600, idleTimeoutSeconds: 650, toolIdleTimeoutSeconds: 800 },
    });
    assert.equal(capped.idleTimeoutSeconds, 600);
    assert.equal(capped.toolIdleTimeoutSeconds, 600);
  }
});

test('audit and arch reject explicit short role, batch and task timeouts and inconsistent tool idle limits', () => {
  for (const role of ['audit', 'arch'] as const) {
    const task = { ...worktree, role };
    for (const override of [{ idleTimeoutSeconds: 330 }, { toolIdleTimeoutSeconds: 300 }, { timeoutSeconds: 599 }]) {
      const defaults = { roleDefaults: { [role]: override } };
      assert.throws(() => validateWorkerScopedDefaults(defaults, 'defaults'), invalidRequest);
      assert.throws(() => validateProjectDefaultsMap({ alpha: defaults }), invalidRequest);
      assert.throws(() => resolveInheritedWorkerConfig({ poolCfg: { enabled: true, defaults }, task }), invalidRequest);
      assert.throws(() => resolveInheritedWorkerConfig({ batch: override, task }), invalidRequest);
      assert.throws(() => resolveInheritedWorkerConfig({ task: { ...task, ...override } }), invalidRequest);
      if (override.timeoutSeconds === undefined) {
        const validTask = { ...task, idleTimeoutSeconds: 600, toolIdleTimeoutSeconds: 600 };
        assert.throws(() => resolveInheritedWorkerConfig({ batch: override, task: validTask }), invalidRequest);
      }
    }
    const longerIdle = { ...task, idleTimeoutSeconds: 720 };
    const tool = { toolIdleTimeoutSeconds: 660 };
    const defaults = { roleDefaults: { [role]: tool } };
    assert.throws(() => resolveInheritedWorkerConfig({
      poolCfg: { enabled: true, defaults }, task: longerIdle,
    }), invalidRequest);
    assert.throws(() => resolveInheritedWorkerConfig({ batch: tool, task: longerIdle }), invalidRequest);
    assert.throws(() => resolveInheritedWorkerConfig({ task: { ...longerIdle, ...tool } }), invalidRequest);
    assert.equal(resolveInheritedWorkerConfig({
      poolCfg: { enabled: true, defaults: tool }, task: longerIdle,
    }).toolIdleTimeoutSeconds, 720);
  }
});

test('config rejects contradictory timeout limits within each defaults layer', () => {
  for (const [limits, message] of [
    [{ timeoutSeconds: 600, idleTimeoutSeconds: 900 }, 'idleTimeoutSeconds must be <= timeoutSeconds'],
    [{ timeoutSeconds: 600, toolIdleTimeoutSeconds: 900 }, 'toolIdleTimeoutSeconds must be <= timeoutSeconds'],
  ] as const) {
    const error = { ...invalidRequest, message };
    assert.throws(() => validateWorkerDefaultsLayer(limits, 'test'), error);
    for (const scope of [limits, ...WORKER_ROLES.map(role => ({ roleDefaults: { [role]: limits } }))]) {
      assert.throws(() => validateWorkerPoolConfig({ enabled: true, defaults: scope }), error);
      assert.throws(() => validateWorkerPoolConfig({ enabled: true, projectDefaults: { alpha: scope } }), error);
    }
  }
  for (const role of ['audit', 'arch'] as const) {
    const limits = { timeoutSeconds: 1200, idleTimeoutSeconds: 900, toolIdleTimeoutSeconds: 600 };
    const defaults = { roleDefaults: { [role]: limits } };
    const error = { ...invalidRequest, message: 'audit and arch roles require toolIdleTimeoutSeconds >= idleTimeoutSeconds' };
    assert.throws(() => validateWorkerPoolConfig({ enabled: true, defaults }), error);
    assert.throws(() => validateWorkerPoolConfig({ enabled: true, projectDefaults: { alpha: defaults } }), error);
    const poolCfg = validateWorkerPoolConfig({
      enabled: true,
      defaults: { timeoutSeconds: 600, roleDefaults: { [role]: { idleTimeoutSeconds: 900 } } },
      projectDefaults: { alpha: { timeoutSeconds: 1200, roleDefaults: { [role]: { toolIdleTimeoutSeconds: 900 } } } },
    });
    const resolved = resolveInheritedWorkerConfig({ poolCfg, projectId: 'alpha', task: { ...readOnly, role } });
    assert.equal(resolved.idleTimeoutSeconds, 900);
    assert.equal(resolved.toolIdleTimeoutSeconds, 900);
  }
});

test('code and unscoped workers keep the original idle timeout bounds', () => {
  const code = resolveInheritedWorkerConfig({ batch: { role: 'arch' }, task: { ...worktree, role: 'code' } });
  assert.equal(code.idleTimeoutSeconds, 240);
  assert.equal(code.toolIdleTimeoutSeconds, 480);
  const raised = resolveInheritedWorkerConfig({ task: { ...worktree, idleTimeoutSeconds: 360, toolIdleTimeoutSeconds: 60 } });
  assert.equal(raised.toolIdleTimeoutSeconds, 360);
  const capped = resolveInheritedWorkerConfig({ task: { ...worktree, timeoutSeconds: 300, toolIdleTimeoutSeconds: 700 } });
  assert.equal(capped.idleTimeoutSeconds, 240);
  assert.equal(capped.toolIdleTimeoutSeconds, 300);
});

test('read-only workspaces ignore inherited worktree settings and retain explicit link errors', () => {
  const poolCfg = { enabled: true, defaults: { linkIgnoredDirs: ['deps'], checkWhitespace: true } };
  const batch = { linkIgnoredDirs: ['libs'], checkWhitespace: true };
  const resolved = resolveInheritedWorkerConfig({ poolCfg, batch, task: readOnly });
  assert.deepEqual(resolved.linkIgnoredDirs, []);
  assert.equal(resolved.checkWhitespace, false);
  assert.equal(resolved.snapshot.sources.linkIgnoredDirs, 'builtin');
  assert.equal(resolved.snapshot.sources.checkWhitespace, 'builtin');
  const explicit = resolveInheritedWorkerConfig({ poolCfg, batch, task: { ...readOnly, linkIgnoredDirs: ['explicit'] } });
  assert.deepEqual(explicit.linkIgnoredDirs, ['explicit']);
  assert.throws(() => normalizeStartWorkersRequest({
    key: 'test', workers: [{ goal: 'inspect', ...readOnly, linkIgnoredDirs: explicit.linkIgnoredDirs }],
  }), { ...invalidRequest, message: /requires a worktree/ });
  const writable = resolveInheritedWorkerConfig({ poolCfg, batch, task: { ...worktree, checkWhitespace: false } });
  assert.equal(writable.checkWhitespace, false);
  writable.linkIgnoredDirs.push('new');
  assert.deepEqual(writable.snapshot.linkIgnoredDirs, ['libs']);
  assert.deepEqual(batch.linkIgnoredDirs, ['libs']);
  const cleared = resolveInheritedWorkerConfig({ poolCfg, batch, task: { ...worktree, linkIgnoredDirs: [] } });
  assert.deepEqual(cleared.linkIgnoredDirs, []);
  assert.equal(cleared.snapshot.sources.linkIgnoredDirs, 'task');
});

test('WSL drops links at the same or earlier default layer and preserves conflicting explicit requests', () => {
  const links = { linkIgnoredDirs: ['deps'] };
  const wsl = { wslDistro: 'dev' };
  const poolCfg = { enabled: true, defaults: links, projectDefaults: { alpha: wsl } };
  for (const resolved of [
    resolveInheritedWorkerConfig({ poolCfg, projectId: 'alpha', task: worktree }),
    resolveInheritedWorkerConfig({ poolCfg: { enabled: true, defaults: { ...links, ...wsl } }, task: worktree }),
    resolveInheritedWorkerConfig({ poolCfg, batch: wsl, task: worktree }),
    resolveInheritedWorkerConfig({ poolCfg, task: { ...worktree, ...wsl } }),
  ]) {
    assert.equal(resolved.snapshot.wslDistro, 'dev');
    assert.deepEqual(resolved.linkIgnoredDirs, []);
    assert.deepEqual(resolved.snapshot.linkIgnoredDirs, []);
  }
  for (const [batch, item] of [[wsl, links], [links, wsl], [{ ...links, ...wsl }, {}], [{}, { ...links, ...wsl }]]) {
    const resolved = resolveInheritedWorkerConfig({ poolCfg, batch, task: { ...worktree, ...item } });
    assert.deepEqual(resolved.linkIgnoredDirs, ['deps']);
    assert.throws(() => normalizeStartWorkersRequest({
      key: 'test', workers: [{ goal: 'inspect', wslDistro: resolved.wslDistro, linkIgnoredDirs: resolved.linkIgnoredDirs }],
    }), { ...invalidRequest, message: /cannot be combined/ });
  }
});

test('only known worker roles are accepted in requests and scoped defaults', () => {
  assert.deepEqual(WORKER_ROLES, ['code', 'audit', 'arch']);
  for (const role of WORKER_ROLES) assert.equal(validateWorkerRole(role), role);
  assert.equal(validateWorkerRole(undefined), undefined);
  for (const value of [null, '', 'AUDIT', 'code ', 'unknown', 1, [], {}]) {
    assert.throws(() => validateWorkerRole(value, 'task.role'), { ...invalidRequest, message: /task.role/ });
  }
  assert.throws(() => validateWorkerScopedDefaults({ roleDefaults: { review: {} } }, 'defaults'), invalidRequest);
  assert.throws(() => validateWorkerScopedDefaults({ roleDefaults: { code: { roleDefaults: {} } } }, 'defaults'),
    { ...invalidRequest, message: /Unknown field/ });
});

test('environment validation rejects reserved names and prefixes regardless of casing', () => {
  const blocked = [
    'AW_TASK_PROXY_TOKEN', 'COHAVERO_TEST', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_TEST', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_CLI_HOME', 'TEMP', 'TMP', 'TMPDIR', 'HOME',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'WSLENV', 'PYTHONDONTWRITEBYTECODE', 'PYTHONPYCACHEPREFIX',
    'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_TEST', 'OPENSSL_CONF', 'SSL_CERT_FILE',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'GIT_SSH_COMMAND', 'GIT_CONFIG_COUNT', 'GIT_ASKPASS',
    'SSH_ASKPASS', 'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', '__proto__', 'constructor', 'prototype',
    'LANG', 'PYTHONPATH', 'GIT_DIR', 'NODE_PATH', 'COMSPEC', 'NPM_CONFIG_AUDIT',
  ];
  for (const name of blocked) {
    for (const key of [name, name.toLowerCase(), name.toUpperCase()]) {
      assert.equal(isForbiddenWorkerEnvKey(key), true, key);
      assert.throws(() => validateWorkerEnvMap({ [key]: 'unused' }), invalidRequest, key);
    }
  }
  assert.equal(isForbiddenWorkerEnvKey('APP_PATH'), false);
  assert.throws(() => resolveInheritedWorkerConfig({ task: { ...worktree, env: { PaTh: 'blocked' } } }), invalidRequest);
  assert.throws(() => resolveInheritedWorkerConfig({ task: worktree, batch: { env: { Temp: 'blocked' } } }), invalidRequest);
});

test('environment keys and values are bounded, case-unique and screened without echoing sensitive input', () => {
  const accepted = { _flag: '', ['A'.repeat(64)]: 'z'.repeat(512), COLOR_2: ' keep spaces ' };
  assert.equal(validateWorkerEnvMap(undefined), undefined);
  assert.deepEqual(validateWorkerEnvMap(accepted), accepted);
  for (const bad of [
    null, [], 'x', Object.create({ inherited: 'bad' }), { '': 'x' }, { '2NAME': 'x' }, { 'a-b': 'x' },
    { ['X'.repeat(65)]: 'x' }, { Color: 'one', COLOR: 'two' }, { NAME: 'x'.repeat(513) },
    { NAME: 2 }, { NAME: undefined }, { NAME: null }, { NAME: {} },
  ]) {
    assert.throws(() => validateWorkerEnvMap(bad), invalidRequest);
  }
  for (const control of ['\0', '\r', '\n', '\t', '\x1f', '\x7f']) {
    assert.throws(() => validateWorkerEnvMap({ NAME: 'before' + control + 'after' }), invalidRequest);
  }
  const marker = 'x'.repeat(20);
  for (const env of [{ NOTE: 'Bearer ' + marker }, { API_KEY: marker }, { NOTE: 'password=' + marker }]) {
    assert.throws(() => validateWorkerEnvMap(env), (error: Error) => {
      assert.match(error.message, /sensitive/);
      assert.equal(error.message.includes(marker), false);
      return true;
    });
  }
  const full = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['VAR_' + i, 'v']));
  assert.deepEqual(validateWorkerEnvMap(full), full);
  assert.throws(() => validateWorkerEnvMap({ ...full, EXTRA: 'x' }), invalidRequest);
  const poolCfg = { enabled: true, defaults: { env: full } };
  assert.throws(() => resolveInheritedWorkerConfig({ poolCfg, task: { ...worktree, env: { EXTRA: 'x' } } }), invalidRequest);
  const override = resolveInheritedWorkerConfig({ poolCfg, task: { ...worktree, env: { var_0: 'replaced' } } });
  assert.equal(override.snapshot.envKeys.length, 32);
  assert.equal(override.env.var_0, 'replaced');
  assert.equal(override.env.VAR_0, undefined);
});

test('worker defaults validate worker request syntax and timeout ranges at every scope', () => {
  for (const bad of [
    null, [], 'x', { engine: 'other' }, { profile: ' ' }, { profile: 'x'.repeat(65) },
    { model: 4 }, { model: 'x'.repeat(129) }, { model: 'unsafe\n' }, { effort: 'extreme' },
    { wslDistro: '../distro' }, { wslDistro: null }, { linkIgnoredDirs: ['.git'] },
    { linkIgnoredDirs: ['deps', 'Deps'] }, { linkIgnoredDirs: ['a/b'] }, { checkWhitespace: 1 },
    { timeoutSeconds: 59 }, { timeoutSeconds: 3601 }, { timeoutSeconds: '240' },
    { idleTimeoutSeconds: 29 }, { idleTimeoutSeconds: 1801 }, { idleTimeoutSeconds: 60.5 },
    { toolIdleTimeoutSeconds: 59 }, { toolIdleTimeoutSeconds: 1801 }, { toolIdleTimeoutSeconds: NaN },
    { env: { NODE_OPTIONS: 'x' } },
  ]) {
    assert.throws(() => validateWorkerDefaultsLayer(bad, 'test'), invalidRequest);
    assert.throws(() => validateWorkerPoolConfig({
      enabled: true, projectDefaults: { alpha: { roleDefaults: { arch: bad } } },
    }), invalidRequest);
  }
  for (const bad of [false, null, [], { audit: null }]) {
    assert.throws(() => validateWorkerScopedDefaults({ roleDefaults: bad }, 'test'), invalidRequest);
  }
  const layer = {
    engine: 'auto', profile: 'primary', model: 'model', effort: 'xhigh', wslDistro: 'dev-1',
    timeoutSeconds: 3600, idleTimeoutSeconds: 30, toolIdleTimeoutSeconds: 1800, checkWhitespace: false,
    env: { CI: '1' },
  };
  assert.deepEqual(validateWorkerDefaultsLayer({ ...layer, profile: ' primary ', effort: 'XHIGH' }, 'test'), layer);
});

test('project maps accept 64 distinct IDs and guard against unsafe object keys even in relaxed mode', () => {
  const projects = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['project-' + i, {}]));
  assert.deepEqual(validateProjectDefaultsMap(projects), projects);
  for (const bad of [null, [], { ...projects, extra: {} }, { ' ': {} }, { 'a\r': {} }, { a: {}, ' a ': {} }]) {
    assert.throws(() => validateProjectDefaultsMap(bad), invalidRequest);
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const unsafe = { [key]: {} };
    assert.throws(() => validateProjectDefaultsMap(unsafe), invalidRequest);
    assert.throws(() => validateProjectDefaultsMap({ [' ' + key]: {} }), invalidRequest);
    assert.throws(() => validateWorkerScopedDefaults(unsafe, 'test', { strictUnknownKeys: false }), invalidRequest);
    assert.throws(() => validateWorkerDefaultsLayer(unsafe, 'test', { strictUnknownKeys: false }), invalidRequest);
  }
});

test('pool config accepts and clones both defaults sections, omits absent sections and rejects unknown nested options', () => {
  const legacy = validateWorkerPoolConfig({ enabled: true });
  assert.equal(Object.hasOwn(legacy, 'defaults'), false);
  assert.equal(Object.hasOwn(legacy, 'projectDefaults'), false);
  const defaults = { engine: 'gemini', roleDefaults: { code: { linkIgnoredDirs: ['deps'], env: { CI: 'yes' } } } };
  const projectDefaults = { alpha: { roleDefaults: { audit: { engine: 'claude', checkWhitespace: false } } } };
  const pool = validateWorkerPoolConfig({ enabled: true, defaults, projectDefaults });
  assert.deepEqual(pool.defaults, defaults);
  assert.deepEqual(pool.projectDefaults, projectDefaults);
  assert.notEqual(pool.defaults?.roleDefaults?.code?.env, defaults.roleDefaults.code.env);
  assert.notEqual(pool.projectDefaults?.alpha.roleDefaults?.audit, projectDefaults.alpha.roleDefaults.audit);
  for (const unknown of ['allowedPaths', 'allowedWslDistros', 'allowedWorktreeLinkDirs', 'maxConcurrentGlobal',
    'profiles', 'disallowedProfiles', 'typo']) {
    const layer = { [unknown]: [], model: 'valid' };
    for (const scope of [layer, { roleDefaults: { audit: layer } }]) {
      assert.throws(() => validateWorkerPoolConfig({ enabled: true, defaults: scope }), /Unknown field/);
      assert.throws(() => validateWorkerPoolConfig({ enabled: true, projectDefaults: { alpha: scope } }), /Unknown field/);
    }
    const relaxed = validateWorkerPoolConfig({
      enabled: true, defaults: layer, projectDefaults: { alpha: { roleDefaults: { audit: layer } } },
    }, { strictUnknownKeys: false });
    assert.deepEqual(relaxed.defaults, { model: 'valid' });
    assert.deepEqual(relaxed.projectDefaults?.alpha.roleDefaults?.audit, { model: 'valid' });
  }
});

test('inherited preferences cannot expand host permissions, paths, or profile eligibility', () => {
  const poolCfg = validateWorkerPoolConfig({
    enabled: true, allowedWorktreeLinkDirs: [], allowedWslDistros: [], maxConcurrentGlobal: 1,
    profiles: {}, disallowedProfiles: ['restricted'],
    defaults: { linkIgnoredDirs: ['deps'], profile: 'restricted' },
    projectDefaults: { alpha: { wslDistro: 'dev' } },
  });
  const before = structuredClone(poolCfg);
  const task = { ...worktree, allowedPaths: ['src/example.ts'] };
  const linked = resolveInheritedWorkerConfig({ poolCfg, task });
  const wsl = resolveInheritedWorkerConfig({ poolCfg, projectId: 'alpha', task });
  assert.deepEqual(poolCfg, before);
  assert.equal(Object.hasOwn(linked, 'allowedPaths'), false);
  assert.equal(Object.hasOwn(linked, 'maxConcurrentGlobal'), false);
  assert.throws(() => assertLinksAllowed(linked.linkIgnoredDirs, poolCfg.allowedWorktreeLinkDirs), invalidRequest);
  assert.equal(wsl.wslDistro, 'dev');
  assert.throws(() => assertWslAllowed(poolCfg, wsl.wslDistro!, 'win32'), invalidRequest);
  const eligibility = validateWorkerPoolRequestEligibility({
    cfg: { workerPool: poolCfg }, allProfiles: [], requestedProfile: linked.profile, requestedEngine: linked.engine,
  });
  assert.equal(eligibility.ok, false);
  assert.equal(eligibility.code, 'WORKER_PROFILE_DISALLOWED');
});
