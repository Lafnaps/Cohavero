import type {Config, WorkerPoolConfig, WorkerPoolProfileConfig} from './config.ts';
import {
  evaluateWindows,
  groupKey,
  mergeWindows,
  sharedPermission,
  type Capacity,
  type QuotaWindow,
} from './capacity.ts';
import type {Store} from './store.ts';
import type {Engine, Profile} from './types.ts';
import {profileCanAttempt} from './gemini-profiles.ts';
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
  maxConcurrent: number;
  weight: number;
}

export interface WorkerPoolQuotaView {
  state: 'available' | 'low' | 'exhausted' | 'restricted' | 'auth' | 'unknown' | 'local';
  remaining: number | null;
  blockedUntil: number;
  ordinaryUsageAllowed: boolean | null;
  modelUnavailable: boolean;
}

export type WorkerScheduleOutcome =
  | {kind: 'selected'; target: ResolvedWorkerTarget}
  | {kind: 'busy'; reason: string}
  | {kind: 'unavailable'; code: string; status: number; reason: string};

const DEFAULT_MODEL_BY_ENGINE: Record<Engine, string> = {
  codex: 'gpt-5.4',
  gemini: 'gemini-2.5-pro',
  claude: 'claude-sonnet-4-5',
};

function defaultEffortFor(poolEntry: WorkerPoolProfileConfig, profile: Profile, requestedEffort: string): string {
  if (requestedEffort) return requestedEffort;
  if (poolEntry.effort) return poolEntry.effort;
  if (profile.effort) return profile.effort;
  return 'high';
}

function defaultModelFor(poolEntry: WorkerPoolProfileConfig, profile: Profile, requestedModel: string): string {
  if (requestedModel) return requestedModel;
  if (poolEntry.model) return poolEntry.model;
  if (profile.model) return profile.model;
  return DEFAULT_MODEL_BY_ENGINE[poolEntry.engine];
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
  const modelUnavailable =
    rawState.modelUnavailable === true || rawState.modelUnavailable === targetModel;
  if (modelUnavailable) {
    return {
      state: 'restricted',
      remaining: null,
      blockedUntil: 0,
      ordinaryUsageAllowed: null,
      modelUnavailable: true,
    };
  }

  const acc = accounts.find((a) => a.id === profile.id);
  if (!acc) {
    const stateDue = Number(rawState.blockedUntil || 0);
    return {
      state: stateDue > now ? 'exhausted' : 'unknown',
      remaining: null,
      blockedUntil: stateDue > now ? stateDue : 0,
      ordinaryUsageAllowed: null,
      modelUnavailable: false,
    };
  }

  if (acc.authError) {
    return {
      state: 'auth',
      remaining: null,
      blockedUntil: 0,
      ordinaryUsageAllowed: null,
      modelUnavailable: false,
    };
  }

  const aliases = accounts.filter((x) => groupKey(x) === groupKey(acc));
  const permission = sharedPermission(aliases);
  if (permission?.ordinaryUsageAllowed === false) {
    return {
      state: 'restricted',
      remaining: null,
      blockedUntil: 0,
      ordinaryUsageAllowed: false,
      modelUnavailable: false,
    };
  }

  const groupWindows = aliases.reduce(
    (ws, x) => mergeWindows(ws, Array.isArray(x.windows) ? x.windows : []),
    [] as QuotaWindow[],
  );
  const q = evaluateWindows(groupWindows, profile.engine, targetModel, now);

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
  if (due > now) {
    return {
      state: 'exhausted',
      remaining: q.remaining,
      blockedUntil: due,
      ordinaryUsageAllowed: permission?.ordinaryUsageAllowed ?? null,
      modelUnavailable: false,
    };
  }

  const warnPercent = Number(acc.policy?.warnPercent ?? 20);
  const state: WorkerPoolQuotaView['state'] = acc.local
    ? 'local'
    : !q.known
      ? 'unknown'
      : (q.remaining ?? 100) <= warnPercent
        ? 'low'
        : 'available';

  return {
    state,
    remaining: q.remaining,
    blockedUntil: 0,
    ordinaryUsageAllowed: permission?.ordinaryUsageAllowed ?? null,
    modelUnavailable: false,
  };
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

/**
 * Weighted least-loaded profile selector (`weight / (activeCount + 1)`) strictly constrained
 * to `workerPool.profiles` (excluding `disallowedProfiles`), per-profile `maxConcurrent`,
 * `maxConcurrentGlobal`, runtime `profileState` (`blockedUntil` / `modelUnavailable`), and
 * live `Capacity` quota windows for the resolved target model.
 */
export function selectWorkerTarget(params: {
  cfg: Pick<Config, 'workerPool'>;
  allProfiles: readonly Profile[];
  capacity?: Capacity;
  store?: Pick<Store, 'profileState'>;
  activeByProfile: ReadonlyMap<string, number>;
  activeGlobalCount: number;
  requestedEngine: Engine | 'auto';
  requestedProfile: string;
  requestedModel: string;
  requestedEffort: string;
  contextEngines?: ReadonlySet<Engine>;
  now?: number;
}): WorkerScheduleOutcome {
  const now = params.now ?? Date.now();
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

  let accounts: any[] = [];
  const snapshotFailedEngines = new Set<Engine>();
  let snapshotRefreshFailed = false;
  if (params.capacity) {
    try {
      params.capacity.refresh?.();
    } catch {
      snapshotRefreshFailed = true;
    }
    // F3 (P1-04): Read each profile individually so an error on a sibling profile NEVER
    // wipes out already-loaded restrictions on other profiles, and fail closed (busy) if
    // any profile sharing a candidate's engine failed to read (group aliases may hold blocks).
    for (const p of params.allProfiles) {
      try {
        accounts.push(params.capacity.account(p));
      } catch {
        snapshotFailedEngines.add(p.engine);
      }
    }
  }

  const entries =
    params.requestedProfile && params.requestedProfile !== 'auto'
      ? Object.entries(configured).filter(([pid]) => pid === params.requestedProfile)
      : Object.entries(configured);

  interface ScoredCandidate {
    order: number;
    target: ResolvedWorkerTarget;
    score: number;
    activeCount: number;
    remaining: number;
  }

  const candidates: ScoredCandidate[] = [];
  let sawAtCapacity = false;
  let sawIncompleteSnapshot = false;
  const blockedReasons: string[] = [];

  for (let order = 0; order < entries.length; order++) {
    const [pid, entry] = entries[order];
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

    // Resolve target model FIRST so modelUnavailable and model-scoped quota windows are checked accurately.
    const targetModel = defaultModelFor(entry, runtimeProf, params.requestedModel);
    const targetEffort = defaultEffortFor(entry, runtimeProf, params.requestedEffort);

    let quota: WorkerPoolQuotaView;
    try {
      quota = evaluateProfileQuotaForModel({
        profile: runtimeProf,
        targetModel,
        accounts,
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
    if (params.capacity && (snapshotRefreshFailed || snapshotFailedEngines.has(entry.engine))) {
      sawIncompleteSnapshot = true;
      blockedReasons.push(`${pid}: quota snapshot incomplete`);
      continue;
    }

    const activeCount = params.activeByProfile.get(pid) || 0;
    if (activeCount >= entry.maxConcurrent) {
      sawAtCapacity = true;
      continue;
    }

    // Weighted least-loaded score: weight / (activeCount + 1), mildly penalizing low quota
    const quotaFactor = quota.state === 'low' ? 0.5 : 1;
    const score = (entry.weight / (activeCount + 1)) * quotaFactor;

    candidates.push({
      order,
      score,
      activeCount,
      remaining: quota.remaining ?? 100,
      target: {
        engine: entry.engine,
        profile: runtimeProf,
        profileId: pid,
        model: targetModel,
        effort: targetEffort,
        maxConcurrent: entry.maxConcurrent,
        weight: entry.weight,
      },
    });
  }

  if (candidates.length > 0) {
    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        b.remaining - a.remaining ||
        a.activeCount - b.activeCount ||
        b.target.weight - a.target.weight ||
        a.order - b.order,
    );
    return {kind: 'selected', target: candidates[0].target};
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
