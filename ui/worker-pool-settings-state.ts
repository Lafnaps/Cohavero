import type { WorkerPoolProfileConfig } from '../src/config.ts';
import type { Engine } from '../src/types.ts';
import type { WorkerServiceTier } from '../src/worker-pool-constants.ts';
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
  serviceTier: string;
  /**
   * True when this profile already has stored configuration metadata in workerPool.profiles
   * (including disabled or blocked entries). Preserved across mode toggles and unrelated saves;
   * only explicit removal drops it.
   */
  hasStoredEntry: boolean;
}

export interface DraftState {
  enabled: boolean;
  useEphemeralScratch: boolean;
  maxConcurrentGlobal: string;
  defaultTimeoutSeconds: string;
  idleTimeoutSeconds: string;
  toolIdleTimeoutSeconds: string;
  spawnJitterMinMs: string;
  spawnJitterMaxMs: string;
  auditMaxConcurrentGlobal: string;
  profiles: DraftProfileRow[];
}

const globalFields = [
  'enabled', 'useEphemeralScratch',
  'maxConcurrentGlobal',
  'defaultTimeoutSeconds',
  'idleTimeoutSeconds',
  'toolIdleTimeoutSeconds',
  'spawnJitterMinMs',
  'spawnJitterMaxMs',
  'auditMaxConcurrentGlobal',
] as const;
export type GlobalMergeField = (typeof globalFields)[number];

export type ProfileMergeField =
  | 'mode'
  | 'hasStoredEntry'
  | 'engine'
  | 'maxConcurrent'
  | 'weight'
  | 'model'
  | 'effort'
  | 'serviceTier';

export type MergeConflict =
  | {
      kind: 'global';
      field: GlobalMergeField;
      label: string;
      localValue: boolean | string;
      remoteValue: boolean | string;
    }
  | {
      kind: 'profile_field';
      profileId: string;
      field: ProfileMergeField;
      remoteServiceTier?: string;
      label: string;
      localValue: boolean | string;
      remoteValue: boolean | string;
    }
  | {
      kind: 'profile_presence';
      profileId: string;
      label: string;
      localRow: DraftProfileRow | null;
      remoteRow: DraftProfileRow | null;
    };

export const STANDARD_EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh', 'max']);
export const STANDARD_SERVICE_TIERS = new Set(['', 'default', 'fast', 'ultrafast']);

function parseProfileServiceTier(raw: string): WorkerServiceTier | undefined {
  const tier = raw.trim().toLowerCase();
  return tier === 'default' || tier === 'fast' || tier === 'ultrafast' ? tier : undefined;
}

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
 * R2-02: Returns true when a profile's configured engine disagrees with the host-discovered engine.
 */
export function hasProfileEngineMismatch(row: Pick<DraftProfileRow, 'engine' | 'discovered'>): boolean {
  return Boolean(row.discovered && row.engine !== row.discovered.engine);
}

/**
 * Builds an editable draft while preserving configured workerPool.profiles insertion order
 * (the scheduler's final tie-break priority) first, followed by newly discovered host profiles
 * sorted deterministically, then any remaining disallowed profile IDs in configured order.
 * R2-02: Stored configured engine ALWAYS takes precedence over discovered engine.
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
      // R2-02: Preserve stored configured engine over host discovery; never silently rewrite bindings.
      engine: cfgEntry?.engine ?? disc?.engine ?? inferEngineFromId(id),
      discovered: disc,
      mode,
      maxConcurrent: String(cfgEntry?.maxConcurrent ?? 3),
      weight: String(cfgEntry?.weight ?? 20),
      model: cfgEntry?.model ?? '',
      effort: cfgEntry?.effort ?? '',
      serviceTier: cfgEntry?.serviceTier ?? '',
      // F9: preserve stored entry metadata even when the profile is also listed in disallowedProfiles
      hasStoredEntry: Boolean(cfgEntry),
    };
  });

  return {
    enabled: Boolean(workerPool.enabled),
    useEphemeralScratch: workerPool.useEphemeralScratch ?? true,
    maxConcurrentGlobal: String(workerPool.maxConcurrentGlobal),
    defaultTimeoutSeconds: String(workerPool.defaultTimeoutSeconds),
    idleTimeoutSeconds: String(workerPool.idleTimeoutSeconds ?? 240),
    toolIdleTimeoutSeconds: String(workerPool.toolIdleTimeoutSeconds ?? 480),
    spawnJitterMinMs: String(workerPool.spawnJitterMinMs),
    spawnJitterMaxMs: String(workerPool.spawnJitterMaxMs),
    auditMaxConcurrentGlobal: String(auditMaxConcurrentGlobal),
    profiles: rows,
  };
}

/**
 * Refreshes discovered host metadata on an existing user draft without altering any stored or edited engines (R2-02).
 */
export function mergeDiscoveredIntoDraft(
  currentDraft: DraftState,
  discoveredProfiles: readonly DiscoveredWorkerProfile[],
): DraftState {
  const discoveredById = new Map(discoveredProfiles.map((p) => [p.id, p]));
  const existingIds = new Set(currentDraft.profiles.map((p) => p.id));

  const updatedRows = currentDraft.profiles.map((row) => ({
    ...row,
    discovered: discoveredById.get(row.id) ?? null,
  }));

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
        serviceTier: '',
        hasStoredEntry: false,
      }),
    );

  return {
    ...currentDraft,
    profiles: [...updatedRows, ...extraDiscovered],
  };
}

function rowPersistedSignature(row: DraftProfileRow | null | undefined): string {
  if (!row) return 'ABSENT';
  if (row.mode === 'off' && !row.hasStoredEntry) return 'UNCONFIGURED';
  return JSON.stringify({
    mode: row.mode,
    hasStoredEntry: row.hasStoredEntry,
    engine: row.engine,
    maxConcurrent: row.maxConcurrent.trim(),
    weight: row.weight.trim(),
    model: row.model.trim(),
    effort: row.effort.trim(),
    serviceTier: row.serviceTier.trim(),
  });
}

function samePersistedRow(a: DraftProfileRow | null | undefined, b: DraftProfileRow | null | undefined): boolean {
  return rowPersistedSignature(a) === rowPersistedSignature(b);
}

function normalizeGlobalValue(field: GlobalMergeField, draft: DraftState): boolean | string {
  if (field === 'enabled' || field === 'useEphemeralScratch') return draft[field];
  return draft[field].trim();
}

function normalizeProfileField(field: ProfileMergeField, row: DraftProfileRow): boolean | string {
  if (field === 'hasStoredEntry') return row.hasStoredEntry;
  if (field === 'mode' || field === 'engine') return row[field];
  return row[field].trim();
}

/**
 * R2-01: True three-way merge between the original baseline draft, the user's local edits, and
 * the latest persisted server snapshot. Untouched local fields automatically adopt remote changes
 * (preventing silent overwrites of concurrent edits); genuine both-sides conflicts are reported
 * explicitly so the user must resolve them before saving.
 */
export function threeWayMergeDraft(
  baseDraft: DraftState,
  localDraft: DraftState,
  remoteSnapshot: WorkerPoolSettingsSnapshot,
): { mergedDraft: DraftState; conflicts: MergeConflict[]; remoteBaselineDraft: DraftState } {
  const persistedRemote =
    remoteSnapshot.diskDiffersFromLive && remoteSnapshot.diskSettings
      ? remoteSnapshot.diskSettings
      : {
          workerPool: remoteSnapshot.workerPool,
          auditMaxConcurrentGlobal: remoteSnapshot.auditMaxConcurrentGlobal,
        };

  const remoteDraft = buildDraftFromSettings(
    persistedRemote.workerPool,
    persistedRemote.auditMaxConcurrentGlobal,
    remoteSnapshot.discoveredProfiles,
  );
  const discoveredById = new Map(remoteSnapshot.discoveredProfiles.map((p) => [p.id, p]));
  const conflicts: MergeConflict[] = [];

  const mergedGlobals = { ...localDraft };
  globalFields.forEach(<K extends GlobalMergeField>(field: K) => {
    const base = normalizeGlobalValue(field, baseDraft);
    const local = normalizeGlobalValue(field, localDraft);
    const remote = normalizeGlobalValue(field, remoteDraft);
    if (local === remote || remote === base) return;
    if (local === base) {
      mergedGlobals[field] = remoteDraft[field];
    } else {
      conflicts.push({
        kind: 'global',
        field,
        label: field,
        localValue: localDraft[field],
        remoteValue: remoteDraft[field],
      });
    }
  });

  const baseById = new Map(baseDraft.profiles.map((p) => [p.id, p]));
  const localById = new Map(localDraft.profiles.map((p) => [p.id, p]));
  const remoteById = new Map(remoteDraft.profiles.map((p) => [p.id, p]));

  // Preserve remote configured tie-break order first, then append any local-only custom profiles (F11)
  const orderedIds: string[] = [];
  const seenIds = new Set<string>();
  for (const row of remoteDraft.profiles) {
    if (!seenIds.has(row.id)) {
      seenIds.add(row.id);
      orderedIds.push(row.id);
    }
  }
  for (const row of localDraft.profiles) {
    if (!seenIds.has(row.id)) {
      seenIds.add(row.id);
      orderedIds.push(row.id);
    }
  }

  const profileFields: ProfileMergeField[] = [
    'mode',
    'hasStoredEntry',
    'engine',
    'maxConcurrent',
    'weight',
    'model',
    'effort',
    'serviceTier',
  ];

  const mergedProfiles: DraftProfileRow[] = [];
  for (const id of orderedIds) {
    const b = baseById.get(id) ?? null;
    const l = localById.get(id) ?? null;
    const r = remoteById.get(id) ?? null;
    const freshDisc = discoveredById.get(id) ?? null;

    const localChanged = !samePersistedRow(b, l);
    const remoteChanged = !samePersistedRow(b, r);

    if (!localChanged) {
      if (r) mergedProfiles.push({ ...r, discovered: freshDisc });
      continue;
    }
    if (!remoteChanged) {
      // Only local edited/added/removed this row; preserve local engine untouched (R2-02).
      if (l) mergedProfiles.push({ ...l, discovered: freshDisc });
      continue;
    }
    if (samePersistedRow(l, r)) {
      const chosen = l ?? r;
      if (chosen) mergedProfiles.push({ ...chosen, discovered: freshDisc });
      continue;
    }

    // Both sides changed this profile to different persisted states!
    if (l && r) {
      const mergedRow: DraftProfileRow = { ...r, discovered: freshDisc };
      for (const field of profileFields) {
        const bv = b ? normalizeProfileField(field, b) : undefined;
        const lv = normalizeProfileField(field, l);
        const rv = normalizeProfileField(field, r);
        if (lv === rv) {
          (mergedRow as any)[field] = l[field];
        } else if (b && lv === bv) {
          (mergedRow as any)[field] = r[field];
        } else if (b && rv === bv) {
          (mergedRow as any)[field] = l[field];
        } else {
          (mergedRow as any)[field] = l[field];
          conflicts.push({
            kind: 'profile_field',
            profileId: id,
            field,
            // A provisional non-Codex engine clears the tier until the user chooses the server engine.
            ...(field === 'engine' && r.serviceTier ? { remoteServiceTier: r.serviceTier } : {}),
            label: `${id}.${field}`,
            localValue: l[field],
            remoteValue: r[field],
          });
        }
      }
      if (mergedRow.engine !== 'codex') mergedRow.serviceTier = '';
      mergedProfiles.push(mergedRow);
    } else {
      // Delete-vs-modify conflict
      if (l) mergedProfiles.push({ ...l, discovered: freshDisc });
      conflicts.push({
        kind: 'profile_presence',
        profileId: id,
        label: id,
        localRow: l ? { ...l, discovered: freshDisc } : null,
        remoteRow: r ? { ...r, discovered: freshDisc } : null,
      });
    }
  }

  return {
    mergedDraft: {
      ...mergedGlobals,
      profiles: mergedProfiles,
    },
    conflicts,
    remoteBaselineDraft: remoteDraft,
  };
}

/**
 * R2-01: Applies an explicit user conflict resolution choice ('mine' or 'server').
 */
export function resolveMergeConflicts(
  draft: DraftState,
  conflicts: readonly MergeConflict[],
  choice: 'mine' | 'server',
): DraftState {
  if (choice === 'mine' || conflicts.length === 0) {
    return draft;
  }
  const next: DraftState = {
    ...draft,
    profiles: draft.profiles.map((p) => ({ ...p })),
  };
  for (const conflict of conflicts) {
    if (conflict.kind === 'global') {
      (next as any)[conflict.field] = conflict.remoteValue;
    } else if (conflict.kind === 'profile_field') {
      const row = next.profiles.find((p) => p.id === conflict.profileId);
      if (row) {
        (row as any)[conflict.field] = conflict.remoteValue;
        if (row.engine !== 'codex') row.serviceTier = '';
        else if (conflict.remoteServiceTier) row.serviceTier = conflict.remoteServiceTier;
      }
    } else if (conflict.kind === 'profile_presence') {
      const idx = next.profiles.findIndex((p) => p.id === conflict.profileId);
      if (conflict.remoteRow) {
        if (idx >= 0) next.profiles[idx] = { ...conflict.remoteRow };
        else next.profiles.push({ ...conflict.remoteRow });
      } else if (idx >= 0) {
        next.profiles.splice(idx, 1);
      }
    }
  }
  return next;
}

export function serializeDraftComparable(draft: DraftState): string {
  return JSON.stringify({
    enabled: draft.enabled,
    useEphemeralScratch: draft.useEphemeralScratch,
    maxConcurrentGlobal: draft.maxConcurrentGlobal.trim(),
    defaultTimeoutSeconds: draft.defaultTimeoutSeconds.trim(),
    idleTimeoutSeconds: draft.idleTimeoutSeconds.trim(),
    toolIdleTimeoutSeconds: draft.toolIdleTimeoutSeconds.trim(),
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
      serviceTier: p.serviceTier.trim(),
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
      if (next.engine !== 'codex') next.serviceTier = '';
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
    serviceTier: '',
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
  | { ok: false; kind: 'idleOrder' }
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
  const idleTimeoutSeconds = parseStrictInt(draft.idleTimeoutSeconds);
  if (idleTimeoutSeconds === null || idleTimeoutSeconds < 30 || idleTimeoutSeconds > 1800) {
    return { ok: false, kind: 'range', fieldKey: 'workerPoolSettings.idleTimeoutSeconds', min: 30, max: 1800 };
  }
  const toolIdleTimeoutSeconds = parseStrictInt(draft.toolIdleTimeoutSeconds);
  if (toolIdleTimeoutSeconds === null || toolIdleTimeoutSeconds < 60 || toolIdleTimeoutSeconds > 1800) {
    return { ok: false, kind: 'range', fieldKey: 'workerPoolSettings.toolIdleTimeoutSeconds', min: 60, max: 1800 };
  }
  if (toolIdleTimeoutSeconds < idleTimeoutSeconds) {
    return { ok: false, kind: 'idleOrder' };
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
    const serviceTier = row.engine === 'codex' ? parseProfileServiceTier(row.serviceTier) : undefined;
    profilesPayload[row.id] = {
      enabled: row.mode === 'allow',
      engine: row.engine,
      maxConcurrent,
      weight,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(serviceTier ? { serviceTier } : {}),
    };
  }

  return {
    ok: true,
    payload: {
      expectedConfigSha256,
      auditMaxConcurrentGlobal,
      // Omit host-only WSL settings. The server preserves them under the config lock.
      // Host-only settings, including allowedWorktreeLinkDirs, stay out of the
      // draft and merge. The server carries them forward from the matched disk revision.
      workerPool: {
        enabled: draft.enabled,
        useEphemeralScratch: draft.useEphemeralScratch,
        maxConcurrentGlobal,
        defaultTimeoutSeconds,
        idleTimeoutSeconds,
        toolIdleTimeoutSeconds,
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
 * CAS conflict recovery (true 3-way merge preserving local edits while adopting untouched
 * concurrent remote changes and surfacing same-field conflicts) (F7 + R2-01 + R2-02).
 */
export function applyFetchedSnapshot(
  baseDraft: DraftState | null,
  currentDraft: DraftState | null,
  nextSnapshot: WorkerPoolSettingsSnapshot,
  preserveDraft: boolean,
): {
  snapshot: WorkerPoolSettingsSnapshot;
  draft: DraftState;
  baseDraft: DraftState;
  baselineKey: string;
  conflicts: MergeConflict[];
} {
  const serverDraft = buildDraftFromSettings(
    nextSnapshot.workerPool,
    nextSnapshot.auditMaxConcurrentGlobal,
    nextSnapshot.discoveredProfiles,
  );
  if (preserveDraft && currentDraft && baseDraft) {
    const merged = threeWayMergeDraft(baseDraft, currentDraft, nextSnapshot);
    return {
      snapshot: nextSnapshot,
      draft: merged.mergedDraft,
      baseDraft: merged.remoteBaselineDraft,
      baselineKey: serializeDraftComparable(serverDraft),
      conflicts: merged.conflicts,
    };
  }
  return {
    snapshot: nextSnapshot,
    draft: serverDraft,
    baseDraft: serverDraft,
    baselineKey: serializeDraftComparable(serverDraft),
    conflicts: [],
  };
}
