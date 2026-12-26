import test from 'node:test';
import assert from 'node:assert/strict';
import type {Capacity, QuotaWindow} from '../src/capacity.ts';
import type {WorkerPoolConfig} from '../src/config.ts';
import type {Profile} from '../src/types.ts';
import {
  computeProfileScheduleMetrics,
  inspectWorkerPoolProfileQuotas,
  selectPreferredProfileForAudit,
  selectWorkerTarget,
  type WorkerPoolQuotaView,
} from '../src/worker-pool-scheduler.ts';

const now = 1_800_000_000_000;
const hour = 3_600_000;
const primary = '.codex';
const secondary = '.codex-work';

function quotaWindow(remaining: number, hours: number, duration = 10080): QuotaWindow {
  return {
    key: String(duration), bucket: 'codex', window: String(duration), scopeType: 'none', scope: '',
    used: 100 - remaining, duration, resetAt: now + hours * hour, observedAt: now,
    source: 'native', stale: false,
  };
}

function setup(first: QuotaWindow[], second: QuotaWindow[] = []) {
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
  const context = {cfg: {workerPool}, allProfiles, capacity, activeByProfile, now};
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
