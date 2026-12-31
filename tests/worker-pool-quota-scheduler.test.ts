import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Capacity, type QuotaWindow} from '../src/capacity.ts';
import type {Config, WorkerPoolConfig} from '../src/config.ts';
import {Store} from '../src/store.ts';
import type {Profile} from '../src/types.ts';
import {
  computeProfileScheduleMetrics,
  createAuditCandidateSelector,
  inspectWorkerPoolProfileQuotas,
  selectPreferredProfileForAudit,
  selectWorkerTarget,
  type WorkerPoolQuotaView,
} from '../src/worker-pool-scheduler.ts';

const now = 1_800_000_000_000;
const hour = 3_600_000;
const primary = '.codex';
const secondary = '.codex-work';
const hiddenMetrics = {
  remainingPercent: null, resetAt: null, fiveHourRemainingPercent: null, fiveHourResetAt: null,
  burnRatePerHour: null, configuredMaxConcurrent: 6, effectiveMaxConcurrent: 6, windowResetsSoon: false,
};

function quotaWindow(remaining: number, hours: number, duration = 10080): QuotaWindow {
  return {
    key: String(duration), bucket: 'codex', window: String(duration), scopeType: 'none', scope: '',
    used: 100 - remaining, duration, resetAt: now + hours * hour, observedAt: now,
    source: 'native', stale: false,
  };
}

function setup(first: QuotaWindow[], second: QuotaWindow[] = [], store?: Store) {
  const allProfiles: Profile[] = [primary, secondary].map((id) => ({
    id, engine: 'codex', path: id, model: 'gpt-5.4', effort: 'high', hasLogin: true,
  }));
  const workerPool: WorkerPoolConfig = {
    enabled: true,
    maxConcurrentGlobal: 12,
    profiles: {
      [primary]: {engine: 'codex', enabled: true, weight: 50, maxConcurrent: 6},
      [secondary]: {engine: 'codex', enabled: true, weight: 20, maxConcurrent: 6},
    },
  };
  const capacity = {
    account: (p: Profile) => ({
      id: p.id, engine: p.engine, provider: p.engine, policy: {group: p.id},
      plan: p.id === primary ? ' Pro ' : '  ', observedAt: now, windows: p.id === primary ? first : second,
    }),
  } as Capacity;
  const activeByProfile = new Map<string, number>();
  const context = {cfg: {workerPool}, allProfiles, capacity, store, activeByProfile, now};
  const worker = (requestedProfile = 'auto') => selectWorkerTarget({
    ...context, activeGlobalCount: 0, requestedEngine: 'codex', requestedProfile,
    requestedModel: '', requestedEffort: '',
  });
  const audit = () => selectPreferredProfileForAudit({...context, engine: 'codex'})?.id;
  return {context, workerPool, activeByProfile, worker, audit};
}

function metrics(fields: Partial<WorkerPoolQuotaView>, activeCount = 0) {
  return computeProfileScheduleMetrics({
    weight: 50, maxConcurrent: 6, activeCount, now,
    quota: {
      state: 'available', remaining: 80, blockedUntil: 0, ordinaryUsageAllowed: true,
      modelUnavailable: false, longRemaining: 80, longResetAt: now + 10 * hour, ...fields,
    },
  });
}

test('equal resets preserve 50:20 weighting, but a smaller account resetting in 14 hours wins', () => {
  const fresh = setup([quotaWindow(95, 144)], [quotaWindow(95, 144)]);
  const rates = inspectWorkerPoolProfileQuotas(fresh.context);
  assert.equal(rates[primary].burnRatePerHour, 50 * 0.95 / 144);
  assert.equal(rates[secondary].burnRatePerHour, 20 * 0.95 / 144);
  const first = fresh.worker();
  assert.equal(first.kind, 'selected');
  assert.equal(first.target.profileId, primary);

  const expiring = setup([quotaWindow(95, 144)], [quotaWindow(80, 14)]);
  const next = expiring.worker();
  assert.equal(next.kind, 'selected');
  assert.equal(next.target.profileId, secondary);
  assert.equal(inspectWorkerPoolProfileQuotas(expiring.context)[secondary].burnRatePerHour, 16 / 14);
});

test('OD-080 treats less than two hours as a full cycle and keeps the two-hour boundary', () => {
  const {worker, context} = setup([quotaWindow(95, 0.75)], [quotaWindow(80, 10)]);
  const result = worker();
  assert.equal(result.kind, 'selected');
  assert.equal(result.target.profileId, secondary);
  const summaries = inspectWorkerPoolProfileQuotas(context);
  assert.equal(summaries[primary].windowResetsSoon, true);
  assert.equal(summaries[primary].burnRatePerHour, 50 * 0.95 / 168);
  assert.equal(summaries[secondary].windowResetsSoon, false);
  const boundary = metrics({longResetAt: now + 2 * hour});
  assert.equal(boundary.windowResetsSoon, false);
  assert.equal(boundary.effectiveHoursLeft, 2);
  assert.equal(metrics({longDurationMinutes: 1440, longResetAt: now + hour}).effectiveHoursLeft, 24);
  assert.equal(metrics({longDurationMinutes: 300}).effectiveHoursLeft, 5);
});

test('equal scores prefer less time until reset ahead of remaining percentage and weight', () => {
  const {worker, audit} = setup([quotaWindow(80, 40)], [quotaWindow(50, 10)]);
  const result = worker();
  assert.equal(result.kind, 'selected');
  assert.equal(result.target.profileId, secondary);
  assert.equal(audit(), secondary);
});

test('short window thresholds scale the loaded score independently of long-window burn rate', () => {
  for (const [shortRemaining, factor] of [[21, 1], [20, 0.5], [11, 0.5], [10, 0.25]]) {
    const result = metrics({shortRemaining}, 1);
    assert.equal(result.burnRatePerHour, 4);
    assert.equal(result.fiveHourFactor, factor);
    assert.equal(result.score, 2 * factor);
  }
  assert.equal(metrics({state: 'low', shortRemaining: null}).fiveHourFactor, 0.5);
  assert.equal(metrics({state: 'low', shortRemaining: 30}).fiveHourFactor, 1);
  const {worker} = setup([quotaWindow(80, 10), quotaWindow(10, 3, 300)], [quotaWindow(80, 10)]);
  const result = worker();
  assert.equal(result.kind, 'selected');
  assert.equal(result.target.profileId, secondary);
});

test('the tightest window throttles workers below 16 percent without changing configured limits', () => {
  for (const [remaining, cap] of [[16, 6], [14, 3], [10, 2], [5, 1]]) {
    const {context, worker, activeByProfile} = setup([quotaWindow(80, 12), quotaWindow(remaining, 3, 300)]);
    const summary = inspectWorkerPoolProfileQuotas(context)[primary];
    assert.equal(summary.effectiveMaxConcurrent, cap);
    assert.equal(summary.configuredMaxConcurrent, 6);
    activeByProfile.set(primary, cap - 1);
    assert.equal(worker(primary).kind, 'selected');
    activeByProfile.set(primary, cap);
    assert.equal(worker(primary).kind, 'busy');
  }
  assert.equal(setup([quotaWindow(0, 12)]).worker(primary).kind, 'unavailable');
  assert.equal(metrics({state: 'unknown', remaining: 5}).effectiveMaxConcurrent, 6);
  assert.equal(metrics({state: 'local', remaining: 5}).effectiveMaxConcurrent, 6);
});

test('a stale sibling cannot hide a fresh low or exhausted quota window', () => {
  const staleShort = {...quotaWindow(90, 3, 300), stale: true};
  const {context, worker, activeByProfile} = setup([quotaWindow(5, 12), staleShort]);
  const summary = inspectWorkerPoolProfileQuotas(context)[primary];
  assert.equal(summary.state, 'low');
  assert.equal(summary.remainingPercent, 5);
  assert.equal(summary.fiveHourRemainingPercent, null);
  assert.equal(summary.effectiveMaxConcurrent, 1);
  assert.equal(worker(primary).kind, 'selected');
  activeByProfile.set(primary, 1);
  assert.equal(worker(primary).kind, 'busy');
  assert.equal(setup([quotaWindow(0, 12), staleShort]).worker(primary).kind, 'unavailable');

  const shortOnly = setup([{...quotaWindow(0, 12), stale: true}, quotaWindow(10, 3, 300)]);
  assert.equal(inspectWorkerPoolProfileQuotas(shortOnly.context)[primary].effectiveMaxConcurrent, 2);
  shortOnly.activeByProfile.set(primary, 2);
  assert.equal(shortOnly.worker(primary).kind, 'busy');
});

for (const offset of [0, 1000]) {
  test(`stale aliases cannot replace the same fresh weekly or short window (offset ${offset} ms)`, () => {
    for (const remaining of [0, 5]) {
      const weekly = quotaWindow(remaining, 12);
      const short = quotaWindow(40, 3, 300);
      const stale = [weekly, short].map((w) => ({
        ...w, window: 'other-name', stale: true, observedAt: now + offset, used: 10, resetAt: now + hour,
      }));
      const {context, worker, audit, activeByProfile} = setup([weekly, short], stale);
      const account = context.capacity.account;
      context.capacity.account = (p) => ({...account(p), policy: {group: 'shared'}});
      for (const summary of Object.values(inspectWorkerPoolProfileQuotas(context))) {
        assert.equal(summary.state, remaining ? 'low' : 'exhausted');
        assert.equal(summary.remainingPercent, remaining);
        assert.equal(summary.resetAt, weekly.resetAt);
        assert.equal(summary.fiveHourRemainingPercent, 40);
        assert.equal(summary.fiveHourResetAt, short.resetAt);
        assert.equal(summary.effectiveMaxConcurrent, 1);
      }
      if (remaining === 0) {
        assert.equal(worker().kind, 'unavailable');
        assert.equal(audit(), undefined);
      } else {
        assert.equal(worker().kind, 'selected');
        activeByProfile.set(primary, 1);
        assert.equal(worker().kind, 'busy');
        assert.equal(worker(secondary).kind, 'busy');
      }
    }
  });
}

test('fresh aliases use the latest observation, then higher usage and later reset regardless of order', () => {
  for (const [first, second, expected] of [
    [quotaWindow(0, 12), {...quotaWindow(75, 4), observedAt: now + 1}, quotaWindow(75, 4)],
    [quotaWindow(5, 12), quotaWindow(80, 14), quotaWindow(5, 12)],
    [quotaWindow(5, 12), quotaWindow(5, 14), quotaWindow(5, 14)],
  ]) {
    const {context} = setup([first], [{...second, window: 'seven_day'}]);
    const account = context.capacity.account;
    context.capacity.account = (p) => ({...account(p), policy: {group: 'shared'}});
    for (const order of [[primary, secondary], [secondary, primary]]) {
      context.allProfiles.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      const summary = inspectWorkerPoolProfileQuotas(context)[primary];
      assert.equal(summary.remainingPercent, 100 - expected.used!);
      assert.equal(summary.resetAt, expected.resetAt);
    }
  }
});

test('two enabled aliases share the quota cap at 5, 10 and 15 percent remaining', () => {
  for (const [remaining, cap] of [[5, 1], [10, 2], [15, 3]]) {
    const {context, worker, activeByProfile, workerPool} = setup([quotaWindow(remaining, 12)]);
    const account = context.capacity.account;
    context.capacity.account = (p) => ({...account(p), policy: {group: 'shared'}});
    const summaries = inspectWorkerPoolProfileQuotas(context);
    for (const id of [primary, secondary]) {
      assert.equal(summaries[id].effectiveMaxConcurrent, cap);
      assert.equal(summaries[id].configuredMaxConcurrent, 6);
    }
    activeByProfile.set(primary, cap - 1);
    assert.equal(worker(secondary).kind, 'selected');
    activeByProfile.set(secondary, 1);
    assert.equal(worker().kind, 'busy');
    assert.equal(worker(primary).kind, 'busy');
    assert.equal(worker(secondary).kind, 'busy');
    workerPool.profiles![secondary].enabled = false;
    assert.equal(worker(primary).kind, 'busy');
    workerPool.profiles![secondary].enabled = true;
    workerPool.disallowedProfiles = [secondary];
    assert.equal(worker(primary).kind, 'busy');
  }
});

test('shared load affects worker and audit scores without pooling configured profile limits', () => {
  const {context, worker, audit, workerPool, activeByProfile} = setup([quotaWindow(80, 12)], [quotaWindow(80, 12)]);
  const alias = '.codex-alias';
  context.allProfiles.push({...context.allProfiles[0], id: alias});
  const account = context.capacity.account;
  context.capacity.account = (p) => p.id === alias ? {...account(p), policy: {group: primary}} : account(p);
  workerPool.profiles![primary].maxConcurrent = 1;
  assert.equal(audit(), primary);
  activeByProfile.set(alias, 2);
  const selected = worker();
  assert.equal(selected.kind, 'selected');
  assert.equal(selected.target.profileId, secondary);
  assert.equal(audit(), secondary);
  assert.equal(worker(primary).kind, 'selected');
  activeByProfile.set(primary, 1);
  assert.equal(worker(primary).kind, 'busy');
});

test('a smaller configured limit on one alias does not reduce spare quota on another', () => {
  const {context, worker, workerPool, activeByProfile} = setup([quotaWindow(15, 12)]);
  const account = context.capacity.account;
  context.capacity.account = (p) => ({...account(p), policy: {group: 'shared'}});
  workerPool.profiles![primary].maxConcurrent = 1;
  const summaries = inspectWorkerPoolProfileQuotas(context);
  assert.equal(summaries[primary].effectiveMaxConcurrent, 1);
  assert.equal(summaries[secondary].effectiveMaxConcurrent, 3);
  activeByProfile.set(secondary, 1);
  assert.equal(worker(primary).kind, 'selected');
  activeByProfile.set(primary, 1);
  assert.equal(worker(primary).kind, 'busy');
  assert.equal(worker(secondary).kind, 'selected');
  activeByProfile.set(secondary, 2);
  assert.equal(worker(secondary).kind, 'busy');
});

test('audits balance burn rate and load, prefer spare slots, and honor the allowlist even when full', () => {
  const {audit, activeByProfile, workerPool, context} = setup([quotaWindow(80, 60)], [quotaWindow(80, 14)]);
  workerPool.maxConcurrentGlobal = 1;
  assert.equal(audit(), secondary);
  activeByProfile.set(secondary, 1);
  assert.equal(audit(), primary);
  workerPool.profiles![primary].maxConcurrent = 1;
  activeByProfile.set(primary, 1);
  activeByProfile.set(secondary, 4);
  assert.equal(audit(), secondary);
  activeByProfile.set(secondary, 6);
  assert.equal(audit(), primary);
  workerPool.disallowedProfiles = [primary];
  assert.equal(audit(), secondary);
  assert.equal(selectPreferredProfileForAudit({...context, engine: 'gemini'}), undefined);
  workerPool.enabled = false;
  assert.equal(audit(), undefined);
});

test('full worker slots never override model, quota, account or snapshot restrictions for audits', () => {
  const {context, activeByProfile, audit} = setup([quotaWindow(0, 5)], [quotaWindow(90, 20)]);
  activeByProfile.set(secondary, 6);
  assert.equal(audit(), secondary);
  for (const state of [{modelUnavailable: 'custom'}, {blockedUntil: now + hour}]) {
    assert.equal(selectPreferredProfileForAudit({
      ...context, engine: 'codex', requestedModel: 'custom',
      store: {profileState: (id) => id === secondary ? state : {}},
    }), undefined);
  }
  const account = context.capacity.account;
  for (const restriction of [{authError: true}, {ordinaryUsageAllowed: false}]) {
    context.capacity.account = (p) => p.id === secondary ? {...account(p), ...restriction} : account(p);
    assert.equal(audit(), undefined);
  }
  context.capacity.account = (p) => {
    if (p.id === primary) throw new Error('incomplete snapshot');
    return account(p);
  };
  assert.equal(audit(), undefined);
  const failedSummary = inspectWorkerPoolProfileQuotas(context)[secondary];
  assert.equal(failedSummary.state, 'unknown');
  assert.equal(failedSummary.remainingPercent, null);
  assert.equal(failedSummary.resetAt, null);
  assert.equal(failedSummary.fiveHourRemainingPercent, null);
  assert.equal(failedSummary.burnRatePerHour, null);
});

const failedPoll = {AuthValid: false, CollectorSuccess: false, FallbackActive: true};
const confirmedLogout = {AuthValid: false, CollectorSuccess: true, FallbackActive: false};

for (const [engine, scenario, auth, expected] of [
  ['gemini', 'collector fallback', failedPoll, 'available'],
  ['gemini', 'confirmed logout', confirmedLogout, 'auth'],
  ['codex', 'collector fallback', failedPoll, 'available'],
  ['codex', 'confirmed logout', confirmedLogout, 'auth'],
  ['claude', 'confirmed auth failure with fallback', failedPoll, 'auth'],
  ['claude', 'transport fallback', {...failedPoll, AuthValid: true}, 'available'],
] as const) {
  test(`${engine} ${scenario} applies to workers, audits and quota inspection`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-quota-auth-'));
    const store = new Store(':memory:');
    try {
      const id = '.' + engine;
      const profile: Profile = {
        id, engine, path: path.join(root, id), model: engine, effort: 'high',
        hasLogin: engine !== 'gemini', authStatus: engine === 'gemini' ? 'unknown' : undefined,
      };
      const workerPool: WorkerPoolConfig = {
        enabled: true, profiles: {[id]: {engine, enabled: true, weight: 20, maxConcurrent: 2}},
      };
      const quotaStateFile = path.join(root, 'quota.json');
      const collected = now / 1000 - 120;
      fs.writeFileSync(quotaStateFile, JSON.stringify({Accounts: [{
        Provider: engine, Profile: id, ...auth, LastSuccessTimestampSeconds: collected,
        Windows: [{
          Bucket: engine, WindowDurationMinutes: 10080, UsedPercent: 20,
          CollectedAtUnixSeconds: collected, ResetsAtUnixSeconds: (now + 3 * hour) / 1000,
        }],
      }]}));
      const capacity = new Capacity({quotaStateFile} as Config, store);
      const context = {cfg: {workerPool}, allProfiles: [profile], capacity, store, now};
      const checkScheduling = (state: 'available' | 'auth') => {
        const worker = selectWorkerTarget({
          ...context, activeGlobalCount: 0, activeByProfile: new Map<string, number>(),
          requestedEngine: engine, requestedProfile: id, requestedModel: '', requestedEffort: '',
        });
        if (state === 'auth') {
          assert.equal(worker.kind, 'unavailable');
          assert.equal(worker.reason, `No eligible worker profile available (${id}: auth)`);
        } else {
          assert.equal(worker.kind, 'selected');
          assert.equal(worker.target.profileId, id);
        }
        const expectedId = state === 'auth' ? undefined : id;
        const select = createAuditCandidateSelector(context);
        assert.equal(select(engine, id, (p) => p)?.id, expectedId);
        assert.equal(selectPreferredProfileForAudit({...context, engine})?.id, expectedId);
        assert.equal(inspectWorkerPoolProfileQuotas(context)[id].state, state);
      };
      checkScheduling(expected);
      if (expected === 'available') {
        store.setProfileState(id, {authError: true});
        checkScheduling('auth');
      }
    } finally {
      store.close();
      fs.rmSync(root, {recursive: true, force: true});
    }
  });
}

test('a real Capacity parse failure hides cached metrics and preserves known restrictions until recovery', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-quota-error-'));
  const store = new Store(':memory:');
  try {
    const quotaStateFile = path.join(root, 'quota.json');
    const window = (duration: number, used: number) => ({
      Bucket: 'codex', WindowDurationMinutes: duration, UsedPercent: used,
      CollectedAtUnixSeconds: now / 1000, ResetsAtUnixSeconds: (now + 3 * hour) / 1000,
    });
    const data = JSON.stringify({Accounts: [
      {Provider: 'codex', Profile: primary, Windows: [window(10080, 95), window(300, 75)]},
      {Provider: 'codex', Profile: secondary, Windows: [window(10080, 100), window(300, 90)]},
    ]});
    fs.writeFileSync(quotaStateFile, data);
    const {context, worker, audit} = setup([], [], store);
    const capacity = new Capacity({quotaStateFile} as Config, store);
    context.capacity = capacity;
    assert.equal(worker().kind, 'selected');
    assert.equal(audit(), primary);
    const cached = inspectWorkerPoolProfileQuotas(context)[primary];
    assert.equal(cached.effectiveMaxConcurrent, 1);
    assert.equal(cached.fiveHourRemainingPercent, 25);
    assert.ok(cached.burnRatePerHour);

    fs.writeFileSync(quotaStateFile, '{"Accounts":[');
    assert.equal(worker().kind, 'busy');
    assert.ok(capacity.error);
    assert.equal(audit(), undefined);
    const summaries = inspectWorkerPoolProfileQuotas(context);
    assert.deepEqual(summaries[primary], {plan: null, state: 'unknown', ...hiddenMetrics});
    assert.deepEqual(summaries[secondary], {plan: null, state: 'exhausted', ...hiddenMetrics});
    assert.equal(worker(secondary).kind, 'unavailable');
    for (const [restriction, expected] of [
      [{modelUnavailable: 'gpt-5.4'}, 'restricted'], [{blockedUntil: now + hour}, 'exhausted'],
    ] as const) {
      store.setProfileState(primary, restriction);
      assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], {plan: null, state: expected, ...hiddenMetrics});
      assert.equal(worker(primary).kind, 'unavailable');
    }
    store.setProfileState(primary, {authError: true});
    assert.equal(worker(primary).kind, 'unavailable');
    assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], {plan: null, state: 'auth', ...hiddenMetrics});
    store.setProfileState(primary, {capacityNative: {ordinaryUsageAllowed: false}});
    assert.equal(worker(primary).kind, 'unavailable');
    assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], {plan: null, state: 'restricted', ...hiddenMetrics});
    store.setProfileState(primary, {});
    fs.writeFileSync(quotaStateFile, data);
    assert.equal(worker().kind, 'selected');
    assert.equal(capacity.error, null);
    assert.equal(audit(), primary);
    assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], cached);
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('a thrown refresh hides cached metrics in subsequent inspections until a successful refresh', () => {
  const {context, worker} = setup([quotaWindow(5, 1), quotaWindow(20, 2, 300)], [quotaWindow(90, 12)]);
  const healthy = inspectWorkerPoolProfileQuotas(context);
  assert.equal(healthy[primary].windowResetsSoon, true);
  let refreshes = 0;
  context.capacity.refresh = () => {
    if (++refreshes === 1) throw new Error('one failed refresh');
    return false;
  };
  assert.equal(worker().kind, 'busy');
  assert.equal(context.capacity.error, undefined);
  for (let i = 0; i < 2; i++) {
    const summaries = inspectWorkerPoolProfileQuotas(context);
    assert.deepEqual(summaries[primary], {plan: 'Pro', state: 'unknown', ...hiddenMetrics});
    assert.deepEqual(summaries[secondary], {plan: null, state: 'unknown', ...hiddenMetrics});
  }
  assert.equal(refreshes, 1);
  assert.equal(worker().kind, 'selected');
  assert.deepEqual(inspectWorkerPoolProfileQuotas(context), healthy);
});

test('a failed account read hides cached metrics for that engine until the next complete refresh', () => {
  const {context, worker} = setup([quotaWindow(0, 1), quotaWindow(20, 2, 300)]);
  const claude = {...context.allProfiles[1], id: '.claude', engine: 'claude' as const};
  context.allProfiles.push(claude);
  const account = context.capacity.account;
  context.capacity.account = (p) => {
    if (p.id === secondary) throw new Error('account unavailable');
    return p === claude ? {...account(p), windows: [quotaWindow(75, 5)]} : account(p);
  };
  assert.equal(worker().kind, 'busy');
  const summaries = inspectWorkerPoolProfileQuotas(context);
  assert.deepEqual(summaries[primary], {plan: 'Pro', state: 'exhausted', ...hiddenMetrics});
  assert.equal(summaries[claude.id].remainingPercent, 75);
  context.capacity.account = account;
  assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], summaries[primary]);
  assert.equal(worker().kind, 'selected');
  assert.equal(inspectWorkerPoolProfileQuotas(context)[primary].remainingPercent, 0);
});

test('an optional missing exporter permits starter scheduling until a clean file has been observed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-quota-starter-'));
  const store = new Store(':memory:');
  try {
    const quotaStateFile = path.join(root, 'quota.json');
    const {context, worker, audit, activeByProfile} = setup([], [], store);
    const capacity = new Capacity({quotaStateFile} as Config, store);
    context.capacity = capacity;
    assert.match(capacity.error!, /\bENOENT\b/i);
    const result = worker();
    assert.equal(result.kind, 'selected');
    assert.equal(result.target.profileId, primary);
    assert.equal(audit(), primary);
    assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], {plan: null, state: 'unknown', ...hiddenMetrics});
    activeByProfile.set(primary, 6);
    assert.equal(worker(primary).kind, 'busy');
    activeByProfile.clear();
    capacity.observeWindows(primary, [quotaWindow(5, 2)]);
    assert.equal(worker(primary).kind, 'selected');
    assert.equal(inspectWorkerPoolProfileQuotas(context)[primary].effectiveMaxConcurrent, 1);
    const refresh = capacity.refresh.bind(capacity);
    capacity.refresh = () => { throw new Error('refresh failed while file was missing'); };
    assert.equal(worker().kind, 'busy');
    assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], {plan: null, state: 'unknown', ...hiddenMetrics});
    capacity.refresh = refresh;
    assert.equal(worker(primary).kind, 'selected');

    // Even an empty healthy export must make a subsequent disappearance a real failure.
    fs.writeFileSync(quotaStateFile, '{"Accounts":[]}');
    assert.equal(worker().kind, 'selected');
    assert.equal(capacity.error, null);
    fs.unlinkSync(quotaStateFile);
    assert.equal(worker().kind, 'busy');
    assert.match(capacity.error!, /\bENOENT\b/i);
    assert.equal(audit(), undefined);
    assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], {plan: null, state: 'unknown', ...hiddenMetrics});
    fs.writeFileSync(quotaStateFile, '{"Accounts":null}');
    assert.equal(worker().kind, 'busy');
    fs.writeFileSync(quotaStateFile, '{"Accounts": []}');
    assert.equal(worker().kind, 'selected');
    assert.equal(inspectWorkerPoolProfileQuotas(context)[primary].remainingPercent, 5);
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('missing files with cached exporter windows and other initial read failures defer remote launches', () => {
  for (const error of ['ENOENT', 'EACCES', 'Invalid account entry', 'Quota snapshot is too large']) {
    const cached = error === 'ENOENT' ? [{...quotaWindow(90, 12), source: 'monitoring', stale: true}] : [];
    const {context, worker, audit} = setup([quotaWindow(5, 1)], cached);
    Object.assign(context.capacity, {file: 'quota.json', error});
    assert.equal(worker(primary).kind, 'busy', error);
    assert.equal(audit(), undefined);
    assert.deepEqual(inspectWorkerPoolProfileQuotas(context)[primary], {plan: 'Pro', state: 'unknown', ...hiddenMetrics});
  }
});

test('thrown refresh errors defer remote profiles but keep local profiles usable', () => {
  const {context, worker, audit} = setup([]);
  context.capacity.refresh = () => { throw new Error('refresh failed'); };
  assert.equal(worker().kind, 'busy');
  assert.equal(audit(), undefined);
  context.allProfiles[1].local = true;
  assert.equal(worker(secondary).kind, 'selected');
  assert.equal(audit(), secondary);
  context.capacity.error = 'unavailable';
  assert.equal(inspectWorkerPoolProfileQuotas(context)[secondary].state, 'local');
});

test('a shared account contributes windows and quota blocks even when its alias is disallowed', () => {
  const {context, workerPool, audit, worker} = setup([quotaWindow(80, 40)], [quotaWindow(10, 4, 300)]);
  workerPool.disallowedProfiles = [secondary];
  const account = context.capacity.account;
  context.capacity.account = (p) => ({...account(p), policy: {group: 'shared'}});
  const summary = inspectWorkerPoolProfileQuotas(context)[primary];
  assert.equal(summary.fiveHourRemainingPercent, 10);
  assert.equal(summary.effectiveMaxConcurrent, 2);
  context.capacity.account = (p) => ({
    ...account(p), policy: {group: 'shared'}, ordinaryUsageAllowed: p.id !== secondary,
  });
  assert.equal(worker().kind, 'unavailable');
  assert.equal(audit(), undefined);
});

test('summary uses configured model, longest window and lowest short quota with earliest reset ties', () => {
  const {context, workerPool} = setup([
    quotaWindow(90, 50), quotaWindow(70, 9, 1440),
    {...quotaWindow(80, 40), scopeType: 'model', scope: 'custom'},
    {...quotaWindow(0, 4), scopeType: 'model', scope: 'other'},
    quotaWindow(10, 4, 300), quotaWindow(10, 3, 240), quotaWindow(15, 2, 60),
  ], [quotaWindow(5, 3, 300)]);
  workerPool.profiles![primary].model = 'custom';
  delete workerPool.profiles![secondary];
  const summaries = inspectWorkerPoolProfileQuotas(context);
  assert.deepEqual(summaries[primary], {
    plan: 'Pro', state: 'low', remainingPercent: 80, resetAt: now + 40 * hour,
    fiveHourRemainingPercent: 10, fiveHourResetAt: now + 3 * hour,
    configuredMaxConcurrent: 6, effectiveMaxConcurrent: 2, burnRatePerHour: 1, windowResetsSoon: false,
  });
  assert.equal(summaries[secondary].plan, null);
  assert.equal(summaries[secondary].configuredMaxConcurrent, 3);
  assert.equal(summaries[secondary].effectiveMaxConcurrent, 1);
  assert.equal(summaries[secondary].remainingPercent, 5);
  assert.equal(summaries[secondary].burnRatePerHour, null);
});

test('stale or absent windows yield unknown summaries and retain legacy weighting', () => {
  const {context, worker} = setup([{...quotaWindow(0, 4), stale: true}]);
  const summaries = inspectWorkerPoolProfileQuotas(context);
  for (const summary of Object.values(summaries)) {
    assert.equal(summary.state, 'unknown');
    assert.equal(summary.remainingPercent, null);
    assert.equal(summary.burnRatePerHour, null);
    assert.equal(summary.effectiveMaxConcurrent, 6);
  }
  const result = worker();
  assert.equal(result.kind, 'selected');
  assert.equal(result.target.profileId, primary);
  const fallback = metrics({state: 'unknown', remaining: null, longRemaining: null, longResetAt: null}, 1);
  assert.equal(fallback.score, (50 / 168) / 2);
});
