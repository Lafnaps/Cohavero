import type {Config, WorkerPoolConfig, WorkerPoolProfileConfig} from './config.ts';
import {
  evaluateWindows,
  groupKey,
  mergeWindows,
  relevantWindows,
  sharedPermission,
  windowFresh,
  type Capacity,
  type QuotaWindow,
} from './capacity.ts';
import type {Store} from './store.ts';
import type {Engine, Profile} from './types.ts';
import {profileCanAttempt} from './gemini-profiles.ts';
import {effectiveCodexServiceTier, type WorkerServiceTier} from './worker-pool-constants.ts';
import {
  DEFAULT_SPAWN_JITTER_MAX_MS,
  DEFAULT_SPAWN_JITTER_MIN_MS,
  DEFAULT_WORKER_POOL_MAX_CONCURRENT_GLOBAL,
} from './worker-pool-schema.ts';

export interface ResolvedWorkerTarget {
  engine: Engine;
  profile: Profile;
  profileId: string;
  model: string;
  effort: string;
  serviceTier: 'fast' | 'ultrafast' | '';
  maxConcurrent: number;
  weight: number;
}

export interface WorkerPoolQuotaView {
  state: 'available' | 'low' | 'exhausted' | 'restricted' | 'auth' | 'unknown' | 'local';
  remaining: number | null;
  blockedUntil: number;
  ordinaryUsageAllowed: boolean | null;
  modelUnavailable: boolean;
  plan?: string | null;
  longRemaining?: number | null;
  longResetAt?: number | null;
  longDurationMinutes?: number | null;
  shortRemaining?: number | null;
  shortResetAt?: number | null;
}

export interface ProfileQuotaSchedulingSummary {
  plan: string | null;
  state: WorkerPoolQuotaView['state'];
  remainingPercent: number | null;
  resetAt: number | null;
  fiveHourRemainingPercent: number | null;
  fiveHourResetAt: number | null;
  effectiveMaxConcurrent: number;
  configuredMaxConcurrent: number;
  burnRatePerHour: number | null;
  windowResetsSoon: boolean;
}

interface ProfileSchedulingContext {
  cfg: Pick<Config, 'workerPool'>;
  allProfiles: readonly Profile[];
  capacity?: Capacity;
  store?: Pick<Store, 'profileState'>;
  activeByProfile?: ReadonlyMap<string, number>;
  now?: number;
}

type ScheduleOutcome<T> =
  | {kind: 'selected'; target: T}
  | {kind: 'busy'; reason: string}
  | {kind: 'unavailable'; code: string; status: number; reason: string};

export type WorkerScheduleOutcome = ScheduleOutcome<ResolvedWorkerTarget>;

const DEFAULT_MODEL_BY_ENGINE: Record<Engine, string> = {
  codex: 'gpt-5.4',
  gemini: 'gemini-2.5-pro',
  claude: 'claude-sonnet-4-5',
};

const DEFAULT_LONG_WINDOW_HOURS = 168;
const SOON_RESET_THRESHOLD_HOURS = 2;

export function computeProfileScheduleMetrics(params: {
  weight: number;
  maxConcurrent: number;
  activeCount: number;
  quota: WorkerPoolQuotaView;
  now: number;
}) {
  const {weight, maxConcurrent, activeCount, quota, now} = params;
  const windowDurationHours = Math.max(2, (quota.longDurationMinutes ?? DEFAULT_LONG_WINDOW_HOURS * 60) / 60);
  let effectiveHoursLeft = windowDurationHours;
  let windowResetsSoon = false;
  if (quota.longResetAt && quota.longResetAt > now) {
    const rawHoursLeft = (quota.longResetAt - now) / 3_600_000;
    // OD-080: Treat a nearly expired window as refreshed since a long run may cross the reset.
    windowResetsSoon = rawHoursLeft < SOON_RESET_THRESHOLD_HOURS;
    if (!windowResetsSoon) effectiveHoursLeft = Math.min(windowDurationHours, Math.max(2, rawHoursLeft));
  }

  const remFraction = Math.min(1, Math.max(0, (quota.longRemaining ?? 100) / 100));
  const burnRatePerHour = (weight * remFraction) / effectiveHoursLeft;
  let fiveHourFactor = quota.state === 'low' ? 0.5 : 1;
  if (quota.shortRemaining != null) {
    fiveHourFactor = quota.shortRemaining <= 10 ? 0.25 : quota.shortRemaining <= 20 ? 0.5 : 1;
  }

  const quotaCap = quota.state !== 'unknown' && quota.state !== 'local' && quota.remaining !== null && quota.remaining < 16
    ? Math.max(1, Math.floor(quota.remaining / 4))
    : null;
  const effectiveMaxConcurrent = Math.min(maxConcurrent, quotaCap ?? maxConcurrent);
  const score = (burnRatePerHour / (activeCount + 1)) * fiveHourFactor;
  return {score, burnRatePerHour, effectiveHoursLeft, effectiveMaxConcurrent, quotaCap, fiveHourFactor, windowResetsSoon};
}

function defaultEffortFor(poolEntry: WorkerPoolProfileConfig, profile: Profile, requestedEffort: string): string {
  if (requestedEffort) return requestedEffort;
  if (poolEntry.effort) return poolEntry.effort;
  if (profile.effort) return profile.effort;
  return 'high';
}

function defaultModelFor(poolEntry: WorkerPoolProfileConfig | undefined, profile: Profile, requestedModel: string): string {
  if (requestedModel) return requestedModel;
  if (poolEntry?.model) return poolEntry.model;
  if (profile.model) return profile.model;
  return DEFAULT_MODEL_BY_ENGINE[profile.engine];
}

export function getWorkerPoolConfig(cfg: Pick<Config, 'workerPool'>): WorkerPoolConfig | null {
  if (!cfg.workerPool || !cfg.workerPool.enabled) return null;
  return cfg.workerPool;
}

export function getMaxConcurrentGlobal(poolCfg: WorkerPoolConfig): number {
  return Math.max(1, poolCfg.maxConcurrentGlobal ?? DEFAULT_WORKER_POOL_MAX_CONCURRENT_GLOBAL);
}

export function getSpawnJitterRange(poolCfg: WorkerPoolConfig): {minMs: number; maxMs: number} {
  const minMs = Math.max(0, poolCfg.spawnJitterMinMs ?? DEFAULT_SPAWN_JITTER_MIN_MS);
  const maxMs = Math.max(minMs, poolCfg.spawnJitterMaxMs ?? DEFAULT_SPAWN_JITTER_MAX_MS);
  return {minMs, maxMs};
}

function profileIsUsable(profile: Profile): boolean {
  if (profile.engine === 'gemini') {
    return profileCanAttempt(profile);
  }
  return Boolean(profile.hasLogin);
}

// Read-only settings inspections must remember failures from the last scheduling refresh.
const lastRefreshThrew = new WeakMap<object, boolean>();
const everObservedFile = new WeakSet<object>();
const failedAccountEngines = new WeakMap<object, Set<Engine>>();

function readQuotaSnapshot({capacity, allProfiles, activeByProfile}: ProfileSchedulingContext, refresh: boolean) {
  const accounts: ReturnType<Capacity['account']>[] = [];
  const snapshotFailedEngines = new Set<Engine>(capacity && !refresh ? failedAccountEngines.get(capacity) : undefined);
  if (capacity && refresh) {
    try {
      capacity.refresh?.();
      lastRefreshThrew.set(capacity, false);
    } catch {
      lastRefreshThrew.set(capacity, true);
    }
  }
  const refreshThrew = capacity && lastRefreshThrew.get(capacity);
  if (capacity?.file && !capacity.error && !refreshThrew) everObservedFile.add(capacity);
  const groupByProfile = new Map<string, string>();
  const groupActiveByKey = new Map<string, number>();
  // Disabled and disallowed siblings still contribute load and can carry shared restrictions.
  for (const profile of allProfiles) {
    let key = profile.id;
    try {
      const account = capacity?.account(profile);
      if (account) {
        accounts.push(account);
        key = groupKey(account);
      }
    } catch {
      snapshotFailedEngines.add(profile.engine);
    }
    groupByProfile.set(profile.id, key);
    const active = activeByProfile?.get(profile.id) ?? 0;
    groupActiveByKey.set(key, (groupActiveByKey.get(key) ?? 0) + active);
  }
  if (capacity) failedAccountEngines.set(capacity, snapshotFailedEngines);
  // AIQuotaExporter is optional on a new install. Capacity can retain an earlier export
  // after a failed read, even if this scheduler has never seen a successful refresh.
  const missingOptionalFile = capacity?.file && /\bENOENT\b/i.test(capacity.error ?? '') &&
    !everObservedFile.has(capacity) && !accounts.some((a) =>
      Array.isArray(a.windows) && a.windows.some((w: QuotaWindow) => w.source !== 'native'));
  const failed = Boolean(refreshThrew || (capacity?.error && !missingOptionalFile));
  return {
    accounts,
    incomplete: (profile: Profile) => !profile.local && (failed || snapshotFailedEngines.has(profile.engine)),
    groupActiveCount: (id: string) => groupActiveByKey.get(groupByProfile.get(id) ?? id) ?? 0,
  };
}

function mergeFreshWindows(windows: QuotaWindow[]) {
  const merged = new Map<string, QuotaWindow>();
  for (const w of windows) {
    const key = JSON.stringify([w.bucket, w.duration || w.window, w.scopeType, w.scope]);
    const prior = merged.get(key);
    if (prior) {
      const preference = w.observedAt - prior.observedAt ||
        w.used! - prior.used! ||
        (w.resetAt ?? 0) - (prior.resetAt ?? 0);
      if (preference <= 0) continue;
    }
    merged.set(key, w);
  }
  return [...merged.values()];
}

function quotaWindowDetails(fresh: QuotaWindow[]) {
  const earliestReset = (a: QuotaWindow, b: QuotaWindow) =>
    (a.resetAt ?? Number.MAX_SAFE_INTEGER) - (b.resetAt ?? Number.MAX_SAFE_INTEGER);
  // The longest window wins, including when all observed windows are shorter than a day.
  const long = fresh.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0) || earliestReset(a, b))[0];
  const short = fresh
    .filter((w) => w.duration !== null && w.duration > 0 && w.duration <= 360)
    .sort((a, b) => b.used! - a.used! || earliestReset(a, b))[0];
  return {
    minFreshRemaining: fresh.length ? Math.min(...fresh.map((w) => 100 - w.used!)) : null,
    longRemaining: long ? 100 - long.used! : null,
    longResetAt: long?.resetAt ?? null,
    longDurationMinutes: long?.duration ?? null,
    shortRemaining: short ? 100 - short.used! : null,
    shortResetAt: short?.resetAt ?? null,
  };
}

/**
 * Evaluates a candidate profile against BOTH runtime profile state (`blockedUntil`, `modelUnavailable`)
 * and `Capacity` quota windows for the ACTUAL target model (including aliased account groups),
 * matching the standard freshness recovery rules of `manager-dispatch-loop.ts` and `capacity.ts`.
 */
function evaluateProfileQuotaForModel(params: {
  profile: Profile;
  targetModel: string;
  accounts: readonly any[];
  store?: Pick<Store, 'profileState'>;
  now: number;
}): WorkerPoolQuotaView {
  const {profile, targetModel, accounts, store, now} = params;
  const rawState = store ? store.profileState(profile.id) || {} : {};
  const acc = accounts.find((a) => a.id === profile.id);
  const plan = typeof acc?.plan === 'string' && acc.plan.trim() ? acc.plan.trim() : null;
  const modelUnavailable =
    rawState.modelUnavailable === true || rawState.modelUnavailable === targetModel;
  if (modelUnavailable) {
    return {
      plan,
      state: 'restricted',
      remaining: null,
      blockedUntil: 0,
      ordinaryUsageAllowed: null,
      modelUnavailable: true,
    };
  }

  if (acc?.authError || (!profile.local && rawState.authError === true)) {
    return {
      plan,
      state: 'auth',
      remaining: null,
      blockedUntil: 0,
      ordinaryUsageAllowed: null,
      modelUnavailable: false,
    };
  }

  if (!acc) {
    const stateDue = Number(rawState.blockedUntil || 0);
    const denied = rawState.capacityNative?.ordinaryUsageAllowed === false;
    return {
      plan,
      state: denied ? 'restricted' : stateDue > now ? 'exhausted' : profile.local ? 'local' : 'unknown',
      remaining: null,
      blockedUntil: stateDue > now ? stateDue : 0,
      ordinaryUsageAllowed: denied ? false : null,
      modelUnavailable: false,
    };
  }

  const aliases = accounts.filter((x) => groupKey(x) === groupKey(acc));
  const permission = sharedPermission(aliases);
  if (permission?.ordinaryUsageAllowed === false) {
    return {
      plan,
      state: 'restricted',
      remaining: null,
      blockedUntil: 0,
      ordinaryUsageAllowed: false,
      modelUnavailable: false,
    };
  }

  // mergeWindows can prefer a stale observation of the same physical window. Keep
  // a separate view of fresh limits so a stale alias cannot erase them.
  const freshWindows = aliases.flatMap((x) =>
    relevantWindows(Array.isArray(x.windows) ? x.windows : [], profile.engine, targetModel)
      .filter((w) => windowFresh(w, now)));
  const {minFreshRemaining, ...details} = quotaWindowDetails(mergeFreshWindows(freshWindows));
  const groupWindows = aliases.reduce(
    (ws, x) => mergeWindows(ws, Array.isArray(x.windows) ? x.windows : []),
    [] as QuotaWindow[],
  );
  const q = evaluateWindows(groupWindows, profile.engine, targetModel, now);
  // A stale sibling makes evaluateWindows.known false, but cannot lift a fresh limit.
  const effectiveRemaining = q.remaining !== null && minFreshRemaining !== null
    ? Math.min(q.remaining, minFreshRemaining)
    : q.remaining ?? minFreshRemaining;

  // Mirror manager-dispatch-loop.ts: clear a runtime quota block ONLY when fresh quota observation
  // collected AFTER quotaFailedAt proves the window is no longer exhausted.
  const effectiveStateBlockedUntil = (a: any): number => {
    const st = store ? store.profileState(a.id) || {} : {};
    const stateDue = Number(st.blockedUntil || 0);
    if (stateDue <= now) return 0;
    const aq = evaluateWindows(Array.isArray(a.windows) ? a.windows : [], a.engine, targetModel, now);
    if (
      aq.known &&
      !aq.blockedUntil &&
      Number(a.observedAt || 0) > Number(st.quotaFailedAt || Infinity) &&
      st.reason === 'quota'
    ) {
      return 0;
    }
    return stateDue;
  };

  const due = Math.max(q.blockedUntil || 0, ...aliases.map(effectiveStateBlockedUntil));
  const local = profile.local || acc.local;
  if (due > now || (!local && effectiveRemaining !== null && effectiveRemaining <= 0)) {
    return {
      plan,
      ...details,
      state: 'exhausted',
      remaining: effectiveRemaining,
      blockedUntil: due,
      ordinaryUsageAllowed: permission?.ordinaryUsageAllowed ?? null,
      modelUnavailable: false,
    };
  }

  const warnPercent = Number(acc.policy?.warnPercent ?? 20);
  const state: WorkerPoolQuotaView['state'] = local
    ? 'local'
    : effectiveRemaining !== null && effectiveRemaining <= warnPercent
      ? 'low'
      : q.known || effectiveRemaining !== null ? 'available' : 'unknown';

  return {
    plan,
    ...details,
    state,
    remaining: effectiveRemaining,
    blockedUntil: 0,
    ordinaryUsageAllowed: permission?.ordinaryUsageAllowed ?? null,
    modelUnavailable: false,
  };
}

export function inspectWorkerPoolProfileQuotas(
  params: ProfileSchedulingContext,
): Record<string, ProfileQuotaSchedulingSummary> {
  const now = params.now ?? Date.now();
  // Settings inspection is read-only. Honor errors from the most recent refresh.
  const snapshot = readQuotaSnapshot(params, false);
  const configured = params.cfg.workerPool?.profiles;
  const summaries: Record<string, ProfileQuotaSchedulingSummary> = Object.create(null);
  for (const profile of params.allProfiles) {
    const entry = configured && Object.hasOwn(configured, profile.id) ? configured[profile.id] : undefined;
    const maxConcurrent = entry?.maxConcurrent ?? 3;
    let quota: WorkerPoolQuotaView;
    try {
      quota = evaluateProfileQuotaForModel({
        profile,
        targetModel: defaultModelFor(entry, profile, ''),
        accounts: snapshot.accounts,
        store: params.store,
        now,
      });
      if (snapshot.incomplete(profile)) {
        quota = {
          ...quota,
          state: quota.state === 'available' || quota.state === 'low' ? 'unknown' : quota.state,
          remaining: null,
          longRemaining: null,
          longResetAt: null,
          longDurationMinutes: null,
          shortRemaining: null,
          shortResetAt: null,
        };
      }
    } catch {
      quota = {state: 'unknown', remaining: null, blockedUntil: 0, ordinaryUsageAllowed: null, modelUnavailable: false};
    }
    const metrics = computeProfileScheduleMetrics({
      weight: entry?.weight ?? 20,
      maxConcurrent,
      activeCount: snapshot.groupActiveCount(profile.id),
      quota,
      now,
    });
    summaries[profile.id] = {
      plan: quota.plan ?? null,
      state: quota.state,
      remainingPercent: quota.longRemaining ?? quota.remaining,
      resetAt: quota.longResetAt ?? null,
      fiveHourRemainingPercent: quota.shortRemaining ?? null,
      fiveHourResetAt: quota.shortResetAt ?? null,
      effectiveMaxConcurrent: metrics.effectiveMaxConcurrent,
      configuredMaxConcurrent: maxConcurrent,
      burnRatePerHour: entry && quota.state !== 'unknown' && quota.longRemaining != null ? metrics.burnRatePerHour : null,
      windowResetsSoon: metrics.windowResetsSoon,
    };
  }
  return summaries;
}

/**
 * Validates upfront at batch admission time that the worker pool is enabled and that
 * each requested worker's explicit profile/engine constraint is permitted by the strict
 * allowlist (`workerPool.profiles` minus `workerPool.disallowedProfiles`).
 *
 * Fail-closed: disallowed or unlisted profiles are NEVER accepted for explicit or auto requests.
 */
export function validateWorkerPoolRequestEligibility(params: {
  cfg: Pick<Config, 'workerPool'>;
  allProfiles: readonly Profile[];
  requestedEngine: Engine | 'auto';
  requestedProfile: string;
}): {ok: true; engines: Engine[]} | {ok: false; code: string; status: number; reason: string} {
  const poolCfg = getWorkerPoolConfig(params.cfg);
  if (!poolCfg) {
    return {
      ok: false,
      code: 'WORKER_POOL_DISABLED',
      status: 409,
      reason: 'Worker pool is disabled in config.json (workerPool.enabled is false or missing).',
    };
  }
  const disallowed = new Set((poolCfg.disallowedProfiles || []).map((p) => p.trim()));
  const configured = poolCfg.profiles || {};
  const profileMap = new Map(params.allProfiles.map((p) => [p.id, p]));

  if (params.requestedProfile && params.requestedProfile !== 'auto') {
    const pid = params.requestedProfile;
    if (disallowed.has(pid)) {
      return {
        ok: false,
        code: 'WORKER_PROFILE_DISALLOWED',
        status: 403,
        reason: `Profile "${pid}" is explicitly listed in workerPool.disallowedProfiles.`,
      };
    }
    const entry = configured[pid];
    if (!entry || !entry.enabled) {
      return {
        ok: false,
        code: 'WORKER_PROFILE_DISALLOWED',
        status: 403,
        reason: `Profile "${pid}" is not enabled in the workerPool.profiles allowlist.`,
      };
    }
    if (params.requestedEngine !== 'auto' && entry.engine !== params.requestedEngine) {
      return {
        ok: false,
        code: 'WORKER_PROFILE_ENGINE_MISMATCH',
        status: 400,
        reason: `Profile "${pid}" uses engine "${entry.engine}", not "${params.requestedEngine}".`,
      };
    }
    const runtimeProf = profileMap.get(pid);
    if (!runtimeProf || runtimeProf.engine !== entry.engine) {
      return {
        ok: false,
        code: 'WORKER_PROFILE_UNAVAILABLE',
        status: 409,
        reason: `Allowlisted profile "${pid}" (${entry.engine}) is not discovered on this host.`,
      };
    }
    if (!profileIsUsable(runtimeProf)) {
      return {
        ok: false,
        code: 'WORKER_PROFILE_UNAVAILABLE',
        status: 409,
        reason: `Allowlisted profile "${pid}" does not have valid login credentials.`,
      };
    }
    return {ok: true, engines: [entry.engine]};
  }

  // Auto mode: ensure at least one allowlisted, non-disallowed, usable profile matches requestedEngine
  const matching = Object.entries(configured).filter(([pid, entry]) => {
    if (!entry?.enabled || disallowed.has(pid)) return false;
    if (params.requestedEngine !== 'auto' && entry.engine !== params.requestedEngine) return false;
    const runtimeProf = profileMap.get(pid);
    return Boolean(runtimeProf && runtimeProf.engine === entry.engine && profileIsUsable(runtimeProf));
  });

  if (matching.length === 0) {
    return {
      ok: false,
      code: 'WORKER_PROFILE_UNAVAILABLE',
      status: 409,
      reason:
        params.requestedEngine === 'auto'
          ? 'No enabled, logged-in profile is available in workerPool.profiles.'
          : `No enabled, logged-in "${params.requestedEngine}" profile is available in workerPool.profiles.`,
    };
  }
  return {ok: true, engines: [...new Set(matching.map(([, entry]) => entry.engine))]};
}

interface PoolTargetRequest extends ProfileSchedulingContext {
  requestedEngine: Engine | 'auto';
  requestedProfile: string;
  requestedModel: string;
  requestedEffort: string;
  requestedServiceTier?: WorkerServiceTier | '';
  contextEngines?: ReadonlySet<Engine>;
}

export function selectWorkerTarget(params: PoolTargetRequest & {
  activeByProfile: ReadonlyMap<string, number>;
  activeGlobalCount: number;
}): WorkerScheduleOutcome {
  const poolCfg = getWorkerPoolConfig(params.cfg);
  if (!poolCfg) {
    return {
      kind: 'unavailable',
      code: 'WORKER_POOL_DISABLED',
      status: 409,
      reason: 'Worker pool is disabled in config.json.',
    };
  }

  const maxGlobal = getMaxConcurrentGlobal(poolCfg);
  if (params.activeGlobalCount >= maxGlobal) {
    return {kind: 'busy', reason: `Global worker concurrency limit (${maxGlobal}) reached.`};
  }
  const disallowed = new Set((poolCfg.disallowedProfiles || []).map((p) => p.trim()));
  const configured = poolCfg.profiles || {};
  const profileMap = new Map(params.allProfiles.map((p) => [p.id, p]));
  const blockedReasons: string[] = [];
  const targets: ResolvedWorkerTarget[] = [];
  for (const [pid, entry] of Object.entries(configured)) {
    if (params.requestedProfile && params.requestedProfile !== 'auto' && params.requestedProfile !== pid) continue;
    if (!entry?.enabled || disallowed.has(pid)) {
      if (params.requestedProfile === pid) {
        return {
          kind: 'unavailable',
          code: 'WORKER_PROFILE_DISALLOWED',
          status: 403,
          reason: `Profile "${pid}" is disallowed or not enabled in workerPool.profiles.`,
        };
      }
      continue;
    }
    if (params.requestedEngine !== 'auto' && entry.engine !== params.requestedEngine) continue;
    if (params.contextEngines && !params.contextEngines.has(entry.engine)) continue;
    const runtimeProf = profileMap.get(pid);
    if (!runtimeProf || runtimeProf.engine !== entry.engine || !profileIsUsable(runtimeProf)) {
      blockedReasons.push(`${pid}: profile missing or not logged in`);
      continue;
    }

    targets.push({
      engine: entry.engine,
      profile: runtimeProf,
      profileId: pid,
      model: defaultModelFor(entry, runtimeProf, params.requestedModel),
      effort: defaultEffortFor(entry, runtimeProf, params.requestedEffort),
      serviceTier: effectiveCodexServiceTier(entry.engine, runtimeProf.local, params.requestedServiceTier, entry.serviceTier),
      maxConcurrent: entry.maxConcurrent,
      weight: entry.weight,
    });
  }
  return selectPoolTarget(params, readQuotaSnapshot(params, true), targets, 'worker', blockedReasons);
}

interface AuditCandidateRequest extends ProfileSchedulingContext {
  engine: Engine;
  requestedProfile?: string;
}

/** Apply the same discovery and policy filters before catalog reads and again at admission. */
export function auditCandidateProfiles(params: AuditCandidateRequest): Profile[] {
  const {cfg, allProfiles, engine, requestedProfile} = params;
  const disallowed = new Set(cfg.workerPool?.disallowedProfiles?.map((id) => id.trim()));
  const enabled = Object.entries(getWorkerPoolConfig(cfg)?.profiles ?? {})
    .filter(([, entry]) => entry.enabled && entry.engine === engine);
  const allowed = allProfiles.filter((p) => p.engine === engine && !disallowed.has(p.id) && profileIsUsable(p));
  if (requestedProfile) return allowed.filter((p) => p.id === requestedProfile);
  if (enabled.length) {
    const byId = new Map(allowed.map((p) => [p.id, p]));
    return enabled.flatMap(([id]) => byId.get(id) ?? []);
  }
  // Keep the legacy profile preference as a tie-breaker when no pool covers the engine.
  const preference = (p: Profile) => p.local ? 3 : p.id === '.' + engine ? 0 : p.id === '.codex-work' ? 1 : 2;
  return allowed.sort((a, b) => preference(a) - preference(b));
}

/** Rank exact profile/model pairs against one quota snapshot, including cross-engine fallbacks. */
export function createAuditCandidateSelector(params: ProfileSchedulingContext) {
  const configured = getWorkerPoolConfig(params.cfg)?.profiles;
  let snapshot: ReturnType<typeof readQuotaSnapshot> | undefined;
  return function selectAuditCandidate<T extends {model: string}>(
    engine: Engine,
    requestedProfile: string | undefined,
    resolve: (profile: Profile, entry?: WorkerPoolProfileConfig) => T | undefined,
  ): T | undefined {
    const targets = [];
    for (const profile of auditCandidateProfiles({...params, engine, requestedProfile})) {
      const config = configured?.[profile.id];
      const entry = config?.enabled && config.engine === engine ? config : undefined;
      const resolved = resolve(profile, entry);
      if (!resolved?.model) continue;
      targets.push({
        profile, resolved, model: resolved.model,
        weight: entry?.weight ?? 20, maxConcurrent: entry?.maxConcurrent ?? 3,
      });
    }
    if (!targets.length) return undefined;
    snapshot ??= readQuotaSnapshot(params, true);
    const outcome = selectPoolTarget(params, snapshot, targets, 'audit');
    return outcome.kind === 'selected' ? outcome.target.resolved : undefined;
  };
}

export function selectPreferredProfileForAudit(params: ProfileSchedulingContext & {
  engine: Engine;
  requestedModel?: string;
}): Profile | undefined {
  const select = createAuditCandidateSelector(params);
  return select(params.engine, undefined, (profile, entry) => entry
    ? {profile, model: defaultModelFor(entry, profile, params.requestedModel ?? '')}
    : undefined)?.profile;
}

function selectPoolTarget<T extends Pick<ResolvedWorkerTarget, 'profile' | 'model' | 'weight' | 'maxConcurrent'>>(
  params: ProfileSchedulingContext,
  snapshot: ReturnType<typeof readQuotaSnapshot>,
  targets: T[],
  mode: 'worker' | 'audit',
  blockedReasons: string[] = [],
): ScheduleOutcome<T> {
  const now = params.now ?? Date.now();
  interface ScoredCandidate {
    order: number;
    target: T;
    score: number;
    effectiveHoursLeft: number;
    activeCount: number;
    remaining: number;
  }
  const candidates: ScoredCandidate[] = [];
  const auditFallbacks: ScoredCandidate[] = [];
  let sawAtCapacity = false;
  let sawIncompleteSnapshot = false;

  for (const [order, target] of targets.entries()) {
    const {profile: runtimeProf, model: targetModel, maxConcurrent, weight} = target;
    const pid = runtimeProf.id;
    let quota: WorkerPoolQuotaView;
    try {
      quota = evaluateProfileQuotaForModel({
        profile: runtimeProf,
        targetModel,
        accounts: snapshot.accounts,
        store: params.store,
        now,
      });
    } catch {
      sawIncompleteSnapshot = true;
      blockedReasons.push(`${pid}: profile state read error`);
      continue;
    }
    if (quota.modelUnavailable) {
      blockedReasons.push(`${pid}: model "${targetModel}" unavailable`);
      continue;
    }
    if (quota.state === 'auth' || quota.state === 'restricted' || quota.ordinaryUsageAllowed === false) {
      blockedReasons.push(`${pid}: ${quota.state}`);
      continue;
    }
    if (quota.state === 'exhausted' || quota.blockedUntil > now) {
      blockedReasons.push(`${pid}: quota exhausted`);
      continue;
    }

    // F3 (P1-04): If no known restriction already blocked this profile, fail closed (busy)
    // whenever the quota snapshot for this engine is incomplete due to a read error.
    if (snapshot.incomplete(runtimeProf)) {
      sawIncompleteSnapshot = true;
      blockedReasons.push(`${pid}: quota snapshot incomplete`);
      continue;
    }

    const groupActiveCount = snapshot.groupActiveCount(pid);
    const metrics = computeProfileScheduleMetrics({
      weight,
      maxConcurrent,
      activeCount: groupActiveCount,
      quota,
      now,
    });
    const atCapacity = (params.activeByProfile?.get(pid) ?? 0) >= maxConcurrent ||
      (metrics.quotaCap !== null && groupActiveCount >= metrics.quotaCap);
    if (atCapacity && mode === 'worker') {
      sawAtCapacity = true;
      continue;
    }

    // Audits have their own global limit. Prefer spare worker slots, but do not require one.
    const eligible = atCapacity ? auditFallbacks : candidates;
    eligible.push({
      order,
      score: metrics.score,
      effectiveHoursLeft: metrics.effectiveHoursLeft,
      activeCount: groupActiveCount,
      remaining: quota.remaining ?? 100,
      target,
    });
  }

  const ranked = candidates.length ? candidates : auditFallbacks;
  if (ranked.length > 0) {
    ranked.sort(
      (a, b) =>
        b.score - a.score ||
        a.effectiveHoursLeft - b.effectiveHoursLeft ||
        b.remaining - a.remaining ||
        a.activeCount - b.activeCount ||
        b.target.weight - a.target.weight ||
        a.order - b.order,
    );
    return {kind: 'selected', target: ranked[0].target};
  }

  if (sawAtCapacity || sawIncompleteSnapshot) {
    return {
      kind: 'busy',
      reason: sawIncompleteSnapshot
        ? 'Quota snapshot temporarily incomplete; deferring worker launch until next check.'
        : 'All eligible allowlisted profiles are at maxConcurrent capacity.',
    };
  }

  return {
    kind: 'unavailable',
    code: 'WORKER_PROFILE_UNAVAILABLE',
    status: 409,
    reason: blockedReasons.length
      ? `No eligible worker profile available (${blockedReasons.join('; ')})`
      : 'No eligible worker profile available in workerPool.profiles.',
  };
}

/**
 * Enforces a randomized start jitter (`spawnJitterMinMs..spawnJitterMaxMs`) between consecutive
 * provider process launches sharing the same account profile to smooth RPM spikes.
 * Interrupts immediately if the AbortSignal fires (e.g. owner Stop or worker cancel).
 */
export class ProfileSpawnJitterGate {
  private readonly lastStartAt = new Map<string, number>();

  async waitIfNeeded(
    profileId: string,
    minMs: number,
    maxMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (maxMs <= 0) {
      this.lastStartAt.set(profileId, Date.now());
      return;
    }
    const now = Date.now();
    const prev = this.lastStartAt.get(profileId) || 0;
    const span = Math.max(0, maxMs - minMs);
    const targetGap = minMs + (span > 0 ? Math.floor(Math.random() * (span + 1)) : 0);
    const waitMs = prev > 0 ? Math.max(0, prev + targetGap - now) : 0;
    this.lastStartAt.set(profileId, now + waitMs);
    if (waitMs <= 0) return;
    if (signal?.aborted) return;

    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, waitMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, {once: true});
    });
  }
}
