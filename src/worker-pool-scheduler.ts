import type {Config, WorkerPoolConfig, WorkerPoolProfileConfig} from './config.ts';
import type {Capacity} from './capacity.ts';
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

function readQuotaView(
  profile: Profile,
  capacity: Capacity | undefined,
  now: number,
): WorkerPoolQuotaView {
  if (!capacity) {
    return {state: 'unknown', remaining: null, blockedUntil: 0, ordinaryUsageAllowed: null};
  }
  try {
    const acc = capacity.account(profile);
    const blockedUntil = Number(acc?.blockedUntil || 0);
    const remaining = typeof acc?.remaining === 'number' && Number.isFinite(acc.remaining) ? acc.remaining : null;
    const state = (acc?.state || 'unknown') as WorkerPoolQuotaView['state'];
    const ordinaryUsageAllowed =
      typeof acc?.ordinaryUsageAllowed === 'boolean' ? acc.ordinaryUsageAllowed : null;
    if (blockedUntil > now) {
      return {state: 'exhausted', remaining, blockedUntil, ordinaryUsageAllowed};
    }
    return {state, remaining, blockedUntil, ordinaryUsageAllowed};
  } catch {
    return {state: 'unknown', remaining: null, blockedUntil: 0, ordinaryUsageAllowed: null};
  }
}

function profileIsUsable(profile: Profile): boolean {
  if (profile.engine === 'gemini') {
    return profileCanAttempt(profile);
  }
  return Boolean(profile.hasLogin);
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
}): {ok: true} | {ok: false; code: string; status: number; reason: string} {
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
    return {ok: true};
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
  return {ok: true};
}

/**
 * Weighted least-loaded profile selector (`weight / (activeCount + 1)`) strictly constrained
 * to `workerPool.profiles` (excluding `disallowedProfiles`), per-profile `maxConcurrent`,
 * `maxConcurrentGlobal`, and live `Capacity` quota windows.
 */
export function selectWorkerTarget(params: {
  cfg: Pick<Config, 'workerPool'>;
  allProfiles: readonly Profile[];
  capacity?: Capacity;
  activeByProfile: ReadonlyMap<string, number>;
  activeGlobalCount: number;
  requestedEngine: Engine | 'auto';
  requestedProfile: string;
  requestedModel: string;
  requestedEffort: string;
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
    const runtimeProf = profileMap.get(pid);
    if (!runtimeProf || runtimeProf.engine !== entry.engine || !profileIsUsable(runtimeProf)) {
      blockedReasons.push(`${pid}: profile missing or not logged in`);
      continue;
    }

    const quota = readQuotaView(runtimeProf, params.capacity, now);
    if (quota.state === 'auth' || quota.state === 'restricted' || quota.ordinaryUsageAllowed === false) {
      blockedReasons.push(`${pid}: ${quota.state}`);
      continue;
    }
    if (quota.state === 'exhausted' || quota.blockedUntil > now) {
      blockedReasons.push(`${pid}: quota exhausted`);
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
        model: defaultModelFor(entry, runtimeProf, params.requestedModel),
        effort: defaultEffortFor(entry, runtimeProf, params.requestedEffort),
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

  if (sawAtCapacity) {
    return {kind: 'busy', reason: 'All eligible allowlisted profiles are at maxConcurrent capacity.'};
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
 * launches sharing the same account profile to smooth provider RPM spikes.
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
    // Reserve the next slot timestamp before awaiting so concurrent spawns stagger cleanly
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
