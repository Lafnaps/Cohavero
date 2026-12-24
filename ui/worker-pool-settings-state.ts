import type { WorkerPoolProfileConfig } from '../src/config.ts';
import type { Engine } from '../src/types.ts';
import type {
  DiscoveredWorkerProfile,
  NormalizedWorkerPoolSettings,
  WorkerPoolSettingsSnapshot,
  WorkerPoolSettingsUpdateRequest,
} from '../src/worker-pool-settings.ts';

export type ProfileMode = 'allow' | 'off' | 'blocked';
export type ProfileDiscoveryBadge = 'ready' | 'auth_unknown' | 'no_login' | 'not_found';

export interface DraftProfileRow {
  id: string;
  engine: Engine;
  discovered: DiscoveredWorkerProfile | null;
  mode: ProfileMode;
  maxConcurrent: string;
  weight: string;
  model: string;
  effort: string;
  /**
   * True when this profile already has stored configuration metadata in workerPool.profiles
   * (including disabled or blocked entries). Preserved across mode toggles and unrelated saves;
   * only explicit removal drops it.
   */
  hasStoredEntry: boolean;
}

export interface DraftState {
  enabled: boolean;
  maxConcurrentGlobal: string;
  defaultTimeoutSeconds: string;
  spawnJitterMinMs: string;
  spawnJitterMaxMs: string;
  auditMaxConcurrentGlobal: string;
  profiles: DraftProfileRow[];
}

export const STANDARD_EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh', 'max']);

export function inferEngineFromId(profileId: string): Engine {
  const lower = profileId.trim().toLowerCase();
  if (lower.startsWith('.gemini') || lower.includes('gemini')) return 'gemini';
  if (lower.startsWith('.claude') || lower.includes('claude')) return 'claude';
  return 'codex';
}

export function profileDiscoveryBadge(discovered: DiscoveredWorkerProfile | null): ProfileDiscoveryBadge {
  if (!discovered) return 'not_found';
  if (discovered.hasLogin) return 'ready';
  if (discovered.canAttempt) return 'auth_unknown';
  return 'no_login';
}

/**
 * Builds an editable draft while preserving configured workerPool.profiles insertion order
 * (the scheduler's final tie-break priority) first, followed by newly discovered host profiles
 * sorted deterministically, then any remaining disallowed profile IDs in configured order.
 */
export function buildDraftFromSettings(
  workerPool: NormalizedWorkerPoolSettings,
  auditMaxConcurrentGlobal: number,
  discoveredProfiles: readonly DiscoveredWorkerProfile[],
): DraftState {
  const discoveredById = new Map(discoveredProfiles.map((p) => [p.id, p]));
  const disallowedSet = new Set(workerPool.disallowedProfiles);

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  };

  // 1. Existing configured profiles in exact tie-break order (F11)
  for (const id of Object.keys(workerPool.profiles || {})) {
    pushUnique(id);
  }
  // 2. Remaining discovered host profiles sorted alphabetically
  const remainingDiscovered = discoveredProfiles
    .map((p) => p.id)
    .filter((id) => !seen.has(id))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const id of remainingDiscovered) {
    pushUnique(id);
  }
  // 3. Remaining disallowed profile IDs in configured order
  for (const id of workerPool.disallowedProfiles || []) {
    pushUnique(id);
  }

  const rows: DraftProfileRow[] = orderedIds.map((id) => {
    const disc = discoveredById.get(id) ?? null;
    const cfgEntry = workerPool.profiles?.[id];
    const isBlocked = disallowedSet.has(id);
    const mode: ProfileMode = isBlocked ? 'blocked' : cfgEntry?.enabled ? 'allow' : 'off';
    return {
      id,
      engine: disc?.engine ?? cfgEntry?.engine ?? inferEngineFromId(id),
      discovered: disc,
      mode,
      maxConcurrent: String(cfgEntry?.maxConcurrent ?? 3),
      weight: String(cfgEntry?.weight ?? 20),
      model: cfgEntry?.model ?? '',
      effort: cfgEntry?.effort ?? '',
      // F9: preserve stored entry metadata even when the profile is also listed in disallowedProfiles
      hasStoredEntry: Boolean(cfgEntry),
    };
  });

  return {
    enabled: Boolean(workerPool.enabled),
    maxConcurrentGlobal: String(workerPool.maxConcurrentGlobal),
    defaultTimeoutSeconds: String(workerPool.defaultTimeoutSeconds),
    spawnJitterMinMs: String(workerPool.spawnJitterMinMs),
    spawnJitterMaxMs: String(workerPool.spawnJitterMaxMs),
    auditMaxConcurrentGlobal: String(auditMaxConcurrentGlobal),
    profiles: rows,
  };
}

/**
 * Refreshes discovered host metadata on an existing user draft without discarding any unsaved edits.
 * Used during CAS conflict recovery ("Refresh base (keep edits)").
 */
export function mergeDiscoveredIntoDraft(
  currentDraft: DraftState,
  discoveredProfiles: readonly DiscoveredWorkerProfile[],
): DraftState {
  const discoveredById = new Map(discoveredProfiles.map((p) => [p.id, p]));
  const existingIds = new Set(currentDraft.profiles.map((p) => p.id));

  const updatedRows = currentDraft.profiles.map((row) => {
    const disc = discoveredById.get(row.id) ?? null;
    return {
      ...row,
      discovered: disc,
      ...(disc ? { engine: disc.engine } : {}),
    };
  });

  const extraDiscovered = discoveredProfiles
    .filter((p) => !existingIds.has(p.id))
    .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
    .map(
      (disc): DraftProfileRow => ({
        id: disc.id,
        engine: disc.engine,
        discovered: disc,
        mode: 'off',
        maxConcurrent: '3',
        weight: '20',
        model: '',
        effort: '',
        hasStoredEntry: false,
      }),
    );

  return {
    ...currentDraft,
    profiles: [...updatedRows, ...extraDiscovered],
  };
}

export function serializeDraftComparable(draft: DraftState): string {
  return JSON.stringify({
    enabled: draft.enabled,
    maxConcurrentGlobal: draft.maxConcurrentGlobal.trim(),
    defaultTimeoutSeconds: draft.defaultTimeoutSeconds.trim(),
    spawnJitterMinMs: draft.spawnJitterMinMs.trim(),
    spawnJitterMaxMs: draft.spawnJitterMaxMs.trim(),
    auditMaxConcurrentGlobal: draft.auditMaxConcurrentGlobal.trim(),
    profiles: draft.profiles.map((p) => ({
      id: p.id,
      engine: p.engine,
      mode: p.mode,
      hasStoredEntry: p.hasStoredEntry,
      maxConcurrent: p.maxConcurrent.trim(),
      weight: p.weight.trim(),
      model: p.model.trim(),
      effort: p.effort.trim(),
    })),
  });
}

export function updateDraftProfile(
  draft: DraftState,
  id: string,
  patch: Partial<DraftProfileRow>,
): DraftState {
  return {
    ...draft,
    profiles: draft.profiles.map((row) => {
      if (row.id !== id) return row;
      const next = { ...row, ...patch };
      if (patch.mode === 'allow') {
        next.hasStoredEntry = true;
      }
      // Note: switching to 'blocked' or 'off' intentionally preserves hasStoredEntry (F9).
      return next;
    }),
  };
}

export function addCustomProfileToDraft(
  draft: DraftState,
  rawProfileId: string,
): { ok: true; draft: DraftState } | { ok: false; reason: 'invalid' | 'duplicate'; id: string } {
  const trimmed = rawProfileId.trim();
  if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, reason: 'invalid', id: trimmed };
  }
  if (draft.profiles.some((p) => p.id === trimmed)) {
    return { ok: false, reason: 'duplicate', id: trimmed };
  }
  const added: DraftProfileRow = {
    id: trimmed,
    engine: inferEngineFromId(trimmed),
    discovered: null,
    mode: 'allow',
    maxConcurrent: '3',
    weight: '20',
    model: '',
    effort: '',
    hasStoredEntry: true,
  };
  // Append new custom profile at the end to preserve existing configured tie-break order (F11).
  return {
    ok: true,
    draft: {
      ...draft,
      profiles: [...draft.profiles, added],
    },
  };
}

export function removeCustomProfileFromDraft(draft: DraftState, id: string): DraftState {
  return {
    ...draft,
    profiles: draft.profiles.filter((row) => row.id !== id || Boolean(row.discovered)),
  };
}

export function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

export type SavePayloadValidationFailure =
  | { ok: false; kind: 'range'; fieldKey: string; profileId?: string; min: number; max: number }
  | { ok: false; kind: 'jitterOrder' };

export function buildSavePayloadFromDraft(
  draft: DraftState,
  expectedConfigSha256: string,
): { ok: true; payload: WorkerPoolSettingsUpdateRequest } | SavePayloadValidationFailure {
  const maxConcurrentGlobal = parseStrictInt(draft.maxConcurrentGlobal);
  if (maxConcurrentGlobal === null || maxConcurrentGlobal < 1 || maxConcurrentGlobal > 64) {
    return { ok: false, kind: 'range', fieldKey: 'workerPoolSettings.maxConcurrentGlobal', min: 1, max: 64 };
  }
  const defaultTimeoutSeconds = parseStrictInt(draft.defaultTimeoutSeconds);
  if (defaultTimeoutSeconds === null || defaultTimeoutSeconds < 60 || defaultTimeoutSeconds > 3600) {
    return { ok: false, kind: 'range', fieldKey: 'workerPoolSettings.defaultTimeoutSeconds', min: 60, max: 3600 };
  }
  const spawnJitterMinMs = parseStrictInt(draft.spawnJitterMinMs);
  if (spawnJitterMinMs === null || spawnJitterMinMs < 0 || spawnJitterMinMs > 60_000) {
    return { ok: false, kind: 'range', fieldKey: 'workerPoolSettings.spawnJitterMinMs', min: 0, max: 60000 };
  }
  const spawnJitterMaxMs = parseStrictInt(draft.spawnJitterMaxMs);
  if (spawnJitterMaxMs === null || spawnJitterMaxMs < 0 || spawnJitterMaxMs > 60_000) {
    return { ok: false, kind: 'range', fieldKey: 'workerPoolSettings.spawnJitterMaxMs', min: 0, max: 60000 };
  }
  if (spawnJitterMinMs > spawnJitterMaxMs) {
    return { ok: false, kind: 'jitterOrder' };
  }
  const auditMaxConcurrentGlobal = parseStrictInt(draft.auditMaxConcurrentGlobal);
  if (auditMaxConcurrentGlobal === null || auditMaxConcurrentGlobal < 1 || auditMaxConcurrentGlobal > 16) {
    return { ok: false, kind: 'range', fieldKey: 'workerPoolSettings.auditMaxConcurrentGlobal', min: 1, max: 16 };
  }

  const profilesPayload: Record<string, WorkerPoolProfileConfig> = {};
  const disallowedProfiles: string[] = [];

  // Preserve draft row order (which starts with configured tie-break order) (F11).
  for (const row of draft.profiles) {
    if (row.mode === 'blocked') {
      disallowedProfiles.push(row.id);
      if (!row.hasStoredEntry) continue;
    } else if (row.mode === 'off' && !row.hasStoredEntry) {
      continue;
    }

    const maxConcurrent = parseStrictInt(row.maxConcurrent);
    if (maxConcurrent === null || maxConcurrent < 1 || maxConcurrent > 32) {
      return {
        ok: false,
        kind: 'range',
        fieldKey: 'workerPoolSettings.fieldMaxConcurrent',
        profileId: row.id,
        min: 1,
        max: 32,
      };
    }
    const weight = parseStrictInt(row.weight);
    if (weight === null || weight < 1 || weight > 1000) {
      return {
        ok: false,
        kind: 'range',
        fieldKey: 'workerPoolSettings.fieldWeight',
        profileId: row.id,
        min: 1,
        max: 1000,
      };
    }
    const model = row.model.trim();
    const effort = row.effort.trim();
    profilesPayload[row.id] = {
      enabled: row.mode === 'allow',
      engine: row.engine,
      maxConcurrent,
      weight,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  return {
    ok: true,
    payload: {
      expectedConfigSha256,
      auditMaxConcurrentGlobal,
      workerPool: {
        enabled: draft.enabled,
        maxConcurrentGlobal,
        defaultTimeoutSeconds,
        spawnJitterMinMs,
        spawnJitterMaxMs,
        profiles: profilesPayload,
        disallowedProfiles,
      },
    },
  };
}

/**
 * Shared dirty-draft guard for Close, Refresh, Load-from-disk, and Discard-and-reload (F7).
 */
export function confirmDiscardIfDirty(
  dirty: boolean,
  confirmFn: (message: string) => boolean,
  message: string,
): boolean {
  if (!dirty) return true;
  return Boolean(confirmFn(message));
}

/**
 * Coordinates overlapping GET/POST operations and discards stale delayed GET responses (F7).
 */
export interface SettingsRequestGate {
  beginLoad: () => number | null;
  isCurrent: (seq: number) => boolean;
  endLoad: (seq: number) => boolean;
  beginSave: () => number | null;
  endSave: (seq: number) => boolean;
  state: () => { loading: boolean; saving: boolean; seq: number };
}

export function createSettingsRequestGate(): SettingsRequestGate {
  let seq = 0;
  let loading = false;
  let saving = false;

  return {
    beginLoad() {
      if (saving) return null;
      seq += 1;
      loading = true;
      return seq;
    },
    isCurrent(token: number) {
      return token === seq;
    },
    endLoad(token: number) {
      if (token !== seq) return false;
      loading = false;
      return true;
    },
    beginSave() {
      if (loading || saving) return null;
      seq += 1;
      saving = true;
      return seq;
    },
    endSave(token: number) {
      if (token !== seq) return false;
      saving = false;
      return true;
    },
    state() {
      return { loading, saving, seq };
    },
  };
}

/**
 * Applies a newly fetched snapshot during either normal load (replace draft) or
 * CAS conflict recovery (preserve user edits while adopting the latest server base) (F7).
 */
export function applyFetchedSnapshot(
  currentDraft: DraftState | null,
  nextSnapshot: WorkerPoolSettingsSnapshot,
  preserveDraft: boolean,
): { snapshot: WorkerPoolSettingsSnapshot; draft: DraftState; baselineKey: string } {
  const serverDraft = buildDraftFromSettings(
    nextSnapshot.workerPool,
    nextSnapshot.auditMaxConcurrentGlobal,
    nextSnapshot.discoveredProfiles,
  );
  const baselineKey = serializeDraftComparable(serverDraft);
  if (preserveDraft && currentDraft) {
    return {
      snapshot: nextSnapshot,
      draft: mergeDiscoveredIntoDraft(currentDraft, nextSnapshot.discoveredProfiles),
      baselineKey,
    };
  }
  return {
    snapshot: nextSnapshot,
    draft: serverDraft,
    baselineKey,
  };
}
