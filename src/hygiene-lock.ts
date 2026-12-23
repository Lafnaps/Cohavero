/**
 * Manager-side maintenance barrier for Codex session hygiene (Parts A & B)
 * and shared session-reference extractor used by both hygiene and session rotation.
 *
 * Hardened (G159 R2):
 * - Synchronous lock reservation in activeLocks before the first await prevents
 *   concurrent acquire requests from overwriting each other or leaking `changing`.
 * - Supports `verify` action so hygiene scripts confirm active lock ownership before
 *   irreversible unlinks.
 * - Uses real OS process observation (`observeExternalProcesses`) in `compress` mode
 *   and fails closed if external observation is unavailable or sees an active RUN.
 * - Barrier covers BOTH `archive_prune` and `compress` (at commit points of chat
 *   creation, engine switch, profile/model switch, and session rotation).
 * - Protects `nativeHistoryProfiles`, `savedSessionsByEngine.*.historyProfiles`,
 *   cross-engine `canonicalBinding`, and HNS path+pair (even for `dead_leftover`).
 * - Validates HNS column/JSON consistency and relativePath confinement fail-closed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {Config} from './config.ts';
import {header, profiles} from './catalog.ts';
import type {LaneRuntime} from './lane-runtime.ts';
import type {ManagerContext} from './manager-context.ts';
import type {Conversation, Engine} from './types.ts';
import {CommandRejectedError} from './command-errors.ts';
import {nativeBackupRequirements} from './backup-local-native.ts';
import {buildExternalRunSnapshot, observeExternalProcesses} from './external-session-observer.ts';
import {sameFileIdentity} from './native-archive-storage.ts';
import {canonical} from './harness-history/repository.ts';

export interface HygieneBarrierTarget {
  engine?: Engine;
  profile?: string;
  sessionId?: string | null;
}

interface ActiveHygieneLock {
  token: string;
  mode: 'compress' | 'archive_prune';
  status: 'acquiring' | 'active';
  targetPair?: {profile: string; sessionId: string};
  lockedChatIds: string[];
  expiresAt: number;
  timer: NodeJS.Timeout;
}

const activeLocks = new WeakMap<LaneRuntime, ActiveHygieneLock>();

function normPath(p: string): string {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

/**
 * G162: Collect Codex (profile, sessionId) pairs referenced by non-archived Vault entity charters
 * so neither hygiene archive_prune nor sealed HNS retirement ever archives/removes an entity's
 * current charter session even when no web conversation currently exists in workspace.sqlite.
 */
export function collectVaultCharterCodexPairs(cfg?: Config): Set<string> {
  const out = new Set<string>();
  const projectsRoot = typeof cfg?.projects === 'string' ? cfg.projects.trim() : '';
  if (!projectsRoot) return out;
  try {
    const rootStat = fs.lstatSync(projectsRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return out;
  } catch {
    return out;
  }
  let projectDirs: fs.Dirent[];
  try {
    projectDirs = fs.readdirSync(projectsRoot, {withFileTypes: true});
  } catch {
    return out;
  }
  for (const dir of projectDirs) {
    if (!dir.isDirectory() || dir.isSymbolicLink() || dir.name.startsWith('_')) continue;
    const entDir = path.join(projectsRoot, dir.name, 'Entities');
    try {
      const entStat = fs.lstatSync(entDir);
      if (!entStat.isDirectory() || entStat.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(entDir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith('.md')) continue;
      try {
        const h = header(path.join(entDir, file.name));
        if (!h.entity || !h.workdir) continue;
        if (['true', 'archived'].includes((h.archived || h.status || '').trim().toLowerCase())) continue;
        const legacy = (h.engine || 'claude').trim().toLowerCase() === 'codex';
        const sid = (h.codex_session_id || (legacy ? h.session_id : '') || '').trim().toLowerCase();
        const prof = (h.codex_home_profile || (legacy ? h.home_profile : '') || '.codex').trim();
        if (sid && UUID_RE.test(sid) && prof) {
          out.add(`${prof}\0${sid}`);
        }
      } catch {
        continue;
      }
    }
  }
  return out;
}

function profileMatchesEngine(profile: string, engine: Engine, conversationEngine: Engine, cfg?: Config): boolean {
  if (!profile) return false;
  if (profile.startsWith('.codex')) return engine === 'codex';
  if (profile.startsWith('.claude')) return engine === 'claude';
  if (profile.startsWith('.gemini')) return engine === 'gemini';
  if (cfg) {
    try {
      const found = profiles(cfg).find((p) => p.id === profile);
      if (found) return found.engine === engine;
    } catch {}
  }
  return conversationEngine === engine;
}

export function extractCanonicalBindingRef(
  c: Conversation,
  engine: Engine,
  cfg?: Config,
): {profile: string; sessionId: string} | null {
  if (!c.canonicalBinding) return null;
  try {
    const arr = JSON.parse(c.canonicalBinding);
    if (!Array.isArray(arr) || typeof arr[1] !== 'string' || typeof arr[2] !== 'string') return null;
    const sid = arr[1].trim();
    const prof = arr[2].trim();
    if (!sid || !prof) return null;
    if (!profileMatchesEngine(prof, engine, c.engine, cfg)) return null;
    return {profile: prof, sessionId: sid.toLowerCase()};
  } catch {
    return null;
  }
}

/**
 * Shared authoritative extractor of all (profile, sessionId) pairs referenced by a conversation
 * for a given engine across:
 * 1. active `nativeId` + `profile` + `nativeHistoryProfiles`
 * 2. `savedSessionsByEngine[engine]` + its `historyProfiles` + engine-matching `nativeHistoryProfiles`
 * 3. `canonicalBinding` regardless of `c.engine` (e.g. after switching engines)
 */
export function extractConversationSessionRefs(
  c: Conversation,
  engine: Engine,
  cfg?: Config,
): Array<{profile: string; sessionId: string}> {
  const out: Array<{profile: string; sessionId: string}> = [];
  const seen = new Set<string>();
  const add = (profile: string | null | undefined, sessionId: string | null | undefined) => {
    const prof = typeof profile === 'string' ? profile.trim() : '';
    const sid = typeof sessionId === 'string' ? sessionId.trim().toLowerCase() : '';
    if (!prof || !sid) return;
    const key = `${prof}\0${sid}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({profile: prof, sessionId: sid});
  };

  if (c.engine === engine && c.nativeId) {
    add(c.profile, c.nativeId);
    for (const hp of c.nativeHistoryProfiles || []) {
      add(hp, c.nativeId);
    }
  }

  const saved = c.savedSessionsByEngine?.[engine];
  if (saved?.nativeId) {
    add(saved.profile, saved.nativeId);
    for (const hp of saved.historyProfiles || []) {
      add(hp, saved.nativeId);
    }
    // Backward compatibility for conversations switched prior to historyProfiles persistence:
    for (const hp of c.nativeHistoryProfiles || []) {
      if (profileMatchesEngine(hp, engine, engine, cfg)) {
        add(hp, saved.nativeId);
      }
    }
  }

  const canon = extractCanonicalBindingRef(c, engine, cfg);
  if (canon) {
    add(canon.profile, canon.sessionId);
  }

  return out;
}

function clearActiveLock(lanes: LaneRuntime, expectedToken?: string): boolean {
  const cur = activeLocks.get(lanes);
  if (!cur) return false;
  if (expectedToken && cur.token !== expectedToken) return false;
  clearTimeout(cur.timer);
  for (const cid of cur.lockedChatIds) {
    lanes.setChanging(cid, false);
  }
  cur.lockedChatIds.length = 0;
  activeLocks.delete(lanes);
  return true;
}

function getLiveLock(lanes: LaneRuntime): ActiveHygieneLock | undefined {
  const cur = activeLocks.get(lanes);
  if (!cur) return undefined;
  if (Date.now() >= cur.expiresAt) {
    clearActiveLock(lanes, cur.token);
    return undefined;
  }
  return cur;
}

export function isHygieneArchivePruneActive(lanes: LaneRuntime): boolean {
  const cur = getLiveLock(lanes);
  return cur?.mode === 'archive_prune';
}

export function assertNoHygieneBarrier(lanes: LaneRuntime, target?: HygieneBarrierTarget): void {
  const cur = getLiveLock(lanes);
  if (!cur) return;
  if (cur.mode === 'archive_prune') {
    throw new CommandRejectedError(
      'BUSY',
      'Session archive maintenance is in progress; retry in a few seconds',
      409,
    );
  }
  // mode === 'compress'
  if (!target) {
    throw new CommandRejectedError(
      'BUSY',
      'Session file compression is in progress; retry in a few seconds',
      409,
    );
  }
  if (target.engine && target.engine !== 'codex') return;
  const pair = cur.targetPair;
  if (!pair) {
    throw new CommandRejectedError(
      'BUSY',
      'Session file compression is in progress; retry in a few seconds',
      409,
    );
  }
  const targetSid = typeof target.sessionId === 'string' && target.sessionId.trim() ? target.sessionId.trim().toLowerCase() : '';
  const targetProf = typeof target.profile === 'string' && target.profile.trim() ? target.profile.trim() : '';
  if (targetSid && targetSid !== pair.sessionId) return;
  if (targetProf && targetProf !== pair.profile && targetSid) return;
  if (targetProf && targetProf !== pair.profile && !targetSid) return;
  throw new CommandRejectedError(
    'BUSY',
    'Codex session file compression is in progress; retry in a few seconds',
    409,
  );
}

function conversationTouchesCodexPair(c: Conversation, profile: string, sessionId: string, cfg?: Config): boolean {
  const sid = sessionId.toLowerCase();
  return extractConversationSessionRefs(c, 'codex', cfg).some((r) => r.profile === profile && r.sessionId === sid);
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[a-f0-9]{64}$/;

function assertPathNoSymlinks(filePath: string): boolean {
  try {
    const resolved = path.resolve(filePath);
    let cur = path.parse(resolved).root;
    for (const part of resolved.slice(cur.length).split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

interface RetirableSealedHnsOutcome {
  ok: true;
  rows: Array<{id: string; state: any}>;
  paths: Set<string>;
}

function inspectRetirableSealedHns(
  ctx: ManagerContext,
  profile: string,
  sessionId: string,
  expectedLogicalBytes?: number,
): RetirableSealedHnsOutcome | {ok: false; reason: string} {
  const {store, cfg} = ctx;
  const sid = sessionId.trim().toLowerCase();
  const prof = profile.trim();
  if (!prof || !prof.startsWith('.codex') || !UUID_RE.test(sid)) {
    return {ok: false, reason: 'invalid_profile_or_session_id'};
  }
  if (
    expectedLogicalBytes !== undefined &&
    (!Number.isSafeInteger(expectedLogicalBytes) || expectedLogicalBytes <= 0)
  ) {
    return {ok: false, reason: 'invalid_expected_bytes'};
  }

  for (const c of store.conversations()) {
    if (conversationTouchesCodexPair(c, prof, sid, cfg)) {
      return {ok: false, reason: 'bound_to_conversation'};
    }
  }
  if (collectVaultCharterCodexPairs(cfg).has(`${prof}\0${sid}`)) {
    return {ok: false, reason: 'bound_to_entity_charter'};
  }

  const hasTable = (name: string) =>
    !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (
    !hasTable('harness_native_sources') ||
    !hasTable('harness_store_meta') ||
    !hasTable('history_native_archives') ||
    !hasTable('history_native_archive_appends')
  ) {
    return {ok: false, reason: 'required_archive_tables_missing'};
  }

  const rootsRow = store.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any;
  if (!rootsRow || typeof rootsRow.value !== 'string') {
    return {ok: false, reason: 'missing_native_source_roots'};
  }
  let approvedRoots: Record<string, string>;
  try {
    const parsed = JSON.parse(rootsRow.value);
    if (parsed?.version !== 1 || !parsed?.approvedRoots || typeof parsed.approvedRoots !== 'object') {
      return {ok: false, reason: 'invalid_native_source_roots'};
    }
    approvedRoots = parsed.approvedRoots;
  } catch {
    return {ok: false, reason: 'corrupt_native_source_roots'};
  }

  const rawRows = store.db
    .prepare(
      "SELECT id, engine, profile, session_id, data FROM harness_native_sources WHERE engine='codex' AND profile=? AND lower(session_id)=?",
    )
    .all(prof, sid) as Array<{id: string; engine: string; profile: string; session_id: string; data: string}>;

  const localHost = os.hostname().toLowerCase();
  const activeReqs = nativeBackupRequirements(store.db).filter(
    (r) => r.engine === 'codex' && r.profile === prof && r.nativeId.toLowerCase() === sid,
  );
  const activeReqFiles = new Set(activeReqs.map((r) => normPath(r.file)));

  const retirableRows: Array<{id: string; state: any}> = [];
  const paths = new Set<string>();
  let localCount = 0;

  for (const row of rawRows) {
    let state: any;
    try {
      state = JSON.parse(row.data);
    } catch {
      return {ok: false, reason: 'corrupt_hns_row'};
    }
    if (
      !state ||
      typeof state !== 'object' ||
      state.identity?.engine !== row.engine ||
      state.identity?.profile !== row.profile ||
      state.identity?.sessionId?.toLowerCase() !== sid
    ) {
      return {ok: false, reason: 'hns_identity_mismatch'};
    }
    if (state.hostId && String(state.hostId).toLowerCase() !== localHost) continue;
    localCount++;

    const base = approvedRoots[state.rootId];
    const safePath = typeof base === 'string' && base ? validateSafeRelativePath(base, state.relativePath) : null;
    if (!safePath) return {ok: false, reason: 'invalid_hns_relative_path'};
    paths.add(normPath(safePath));

    if (state.status === 'unknown') {
      if (activeReqFiles.has(normPath(safePath))) {
        return {ok: false, reason: 'unknown_source_still_required'};
      }
      continue;
    }

    if (state.unknown) {
      return {ok: false, reason: 'non_unknown_has_unknown_payload'};
    }
    const cursorOffset = Number.isSafeInteger(state.cursor?.offset) && state.cursor.offset >= 0 ? state.cursor.offset : -1;
    if (cursorOffset <= 0) {
      return {ok: false, reason: 'missing_cursor_offset'};
    }
    if (
      state.bootstrap &&
      state.bootstrap.phase !== 'complete' &&
      (!Number.isSafeInteger(state.bootstrap.cutoff) || cursorOffset < state.bootstrap.cutoff)
    ) {
      return {ok: false, reason: 'bootstrap_incomplete'};
    }

    const anchors = [state.cursor?.header, state.cursor?.boundary, ...(state.ranges ?? []).map((x: any) => x?.boundary)].filter(
      Boolean,
    );
    const offsets = [
      cursorOffset,
      ...(state.ranges ?? []).map((x: any) => x?.end),
      state.observation?.bytes,
      state.observation?.maxBytes,
      state.bootstrap?.cutoff,
      ...anchors.map((a: any) => (Number.isSafeInteger(a?.offset) && Number.isSafeInteger(a?.bytes) ? a.offset + a.bytes : -1)),
    ].filter((x) => x !== undefined && x !== null);
    if (!offsets.length || offsets.some((x) => !Number.isSafeInteger(x) || x < 0)) {
      return {ok: false, reason: 'invalid_required_offsets'};
    }
    const requiredBytes = Math.max(...offsets);

    const gen = state.generation || state.seedHash;
    if (!gen) return {ok: false, reason: 'missing_generation'};
    const arch = store.db
      .prepare(
        'SELECT archive_id, file, confirmed_bytes, sealed, sha256, file_identity_json FROM history_native_archives WHERE source_id=? AND generation=?',
      )
      .get(row.id, gen) as
      | {
          archive_id: string;
          file: string;
          confirmed_bytes: number;
          sealed: number;
          sha256: string | null;
          file_identity_json: string | null;
        }
      | undefined;
    if (!arch) return {ok: false, reason: 'missing_canonical_archive'};
    if (Number(arch.sealed) !== 1 || typeof arch.sha256 !== 'string' || !HEX64_RE.test(arch.sha256)) {
      return {ok: false, reason: 'archive_not_sealed_with_sha256'};
    }
    const confirmed = Number(arch.confirmed_bytes);
    if (!Number.isSafeInteger(confirmed) || confirmed <= 0 || confirmed < requiredBytes || confirmed < cursorOffset) {
      return {ok: false, reason: 'archive_coverage_short'};
    }
    if (expectedLogicalBytes !== undefined && confirmed < expectedLogicalBytes) {
      return {ok: false, reason: 'disk_file_exceeds_sealed_archive'};
    }
    const pendingAppend = store.db
      .prepare("SELECT 1 FROM history_native_archive_appends WHERE archive_id=? AND state<>'committed' LIMIT 1")
      .get(arch.archive_id);
    if (pendingAppend) return {ok: false, reason: 'pending_archive_append'};

    if (!arch.file || !assertPathNoSymlinks(arch.file)) {
      return {ok: false, reason: 'archive_path_missing_or_linked'};
    }
    let archIdent: {dev: string; ino: string};
    try {
      const parsed = arch.file_identity_json ? JSON.parse(arch.file_identity_json) : null;
      if (!parsed || typeof parsed.dev !== 'string' || typeof parsed.ino !== 'string' || !parsed.dev || !parsed.ino) {
        return {ok: false, reason: 'archive_identity_incomplete'};
      }
      archIdent = {dev: parsed.dev, ino: parsed.ino};
    } catch {
      return {ok: false, reason: 'archive_identity_corrupt'};
    }
    try {
      const st = fs.lstatSync(arch.file, {bigint: true});
      if (!st.isFile() || st.isSymbolicLink() || !sameFileIdentity(st, archIdent)) {
        return {ok: false, reason: 'archive_physical_identity_mismatch'};
      }
      if (!arch.file.endsWith('.cvo') && Number(st.size) !== confirmed) {
        return {ok: false, reason: 'archive_size_mismatch'};
      }
    } catch {
      return {ok: false, reason: 'archive_stat_failed'};
    }

    retirableRows.push({id: row.id, state});
  }

  if (localCount === 0 || retirableRows.length === 0) {
    return {ok: false, reason: 'no_retirable_local_hns_rows'};
  }
  return {ok: true, rows: retirableRows, paths};
}

function validateSafeRelativePath(rootDir: string, relativePath: string): string | null {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return null;
  if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath) || relativePath.startsWith('\\\\')) {
    return null;
  }
  const parts = relativePath.split(/[\\/]+/);
  if (parts.some((p) => p === '..')) return null;
  const resolvedRoot = path.resolve(rootDir);
  const resolved = path.resolve(resolvedRoot, relativePath);
  const rel = path.relative(resolvedRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

async function checkConversationIdleForHygiene(
  ctx: ManagerContext,
  c: Conversation,
  ignoreChanging = false,
): Promise<string | null> {
  const {store, lanes} = ctx;
  if (lanes.isBusy(c.id, {ignoreChanging, includeLiveTurn: true, includeRequests: true, includeAssignment: true})) {
    return 'lane_busy';
  }
  if (c.status === 'running' || c.status === 'queued' || c.status === 'reconciling') {
    return `status_${c.status}`;
  }
  if (c.currentExecution?.phase === 'running') {
    return 'execution_running';
  }
  if (store.pendingInputMetadata(c.id, true).length > 0 || store.anyPendingControlMetadata(c.id)) {
    return 'pending_input';
  }
  const audit = ctx.sidecarAudit?.activeSummaryForConversation(c.id);
  if (audit && (audit.status === 'running' || audit.status === 'stopping')) {
    return `audit_${audit.status}`;
  }
  const workers = ctx.workerPool?.activeSummaryForConversation(c.id);
  if (workers && (workers.status === 'running' || workers.status === 'stopping')) {
    return `workers_${workers.status}`;
  }
  const obs = await ctx.sessions.currentSessionForConversation(c, true, false, {
    ignoreOwnChanging: ignoreChanging,
    observeExternalProcesses: true,
  });
  if (obs?.execution?.kind === 'external_run') {
    return 'external_run';
  }
  if (obs?.execution?.kind === 'unknown' || obs?.ownership?.mode === 'unknown') {
    return 'observation_unknown';
  }
  return null;
}

async function checkExternalProcessForCodexSession(
  ctx: ManagerContext,
  sessionId: string,
): Promise<string | null> {
  const probe = ctx.observeExternalProcesses ?? observeExternalProcesses;
  const sample = await probe();
  const snapshot = buildExternalRunSnapshot(sample);
  if (snapshot.error) {
    return 'external_observation_unavailable';
  }
  const sid = sessionId.toLowerCase();
  if (
    snapshot.processes.some(
      (p) => p.sessionId && p.sessionId.toLowerCase() === sid && (!p.engine || p.engine === 'codex'),
    )
  ) {
    return 'external_run';
  }
  return null;
}

export async function handleHygieneLockRequest(
  data: any,
  ctx: ManagerContext,
): Promise<{status: number; body: Record<string, unknown>}> {
  const {store, lanes} = ctx;
  const action = typeof data?.action === 'string' ? data.action : '';
  const token = typeof data?.token === 'string' ? data.token.trim() : '';
  if (!token || token.length > 128) {
    return {status: 400, body: {ok: false, error: 'Missing or invalid hygiene lock token'}};
  }

  // Expire any stale lock first
  const existing = getLiveLock(lanes);

  if (action === 'release') {
    const released = clearActiveLock(lanes, token);
    return {status: 200, body: {ok: true, released}};
  }

  if (action === 'verify') {
    if (!existing || existing.token !== token || existing.status !== 'active') {
      return {status: 409, body: {ok: false, held: false, code: 'LOCK_EXPIRED', error: 'Hygiene lock is not held'}};
    }
    return {
      status: 200,
      body: {
        ok: true,
        held: true,
        token,
        mode: existing.mode,
        expiresAt: existing.expiresAt,
        remainingMs: Math.max(0, existing.expiresAt - Date.now()),
      },
    };
  }

  if (action === 'retire_sealed_hns') {
    if (!existing || existing.token !== token || existing.status !== 'active' || existing.mode !== 'archive_prune') {
      return {
        status: 409,
        body: {ok: false, code: 'LOCK_EXPIRED', error: 'Active archive_prune hygiene lock is required'},
      };
    }
    const profile = typeof data?.profile === 'string' ? data.profile.trim() : '';
    const sessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim().toLowerCase() : '';
    const archiveFile = typeof data?.archiveFile === 'string' ? data.archiveFile.trim() : '';
    const sha256 = typeof data?.sha256 === 'string' ? data.sha256.trim().toLowerCase() : '';
    const logicalBytes = Number(data?.bytes);
    if (
      !profile ||
      !UUID_RE.test(sessionId) ||
      !archiveFile ||
      !HEX64_RE.test(sha256) ||
      !Number.isSafeInteger(logicalBytes) ||
      logicalBytes <= 0
    ) {
      return {status: 400, body: {ok: false, error: 'Invalid retire_sealed_hns parameters'}};
    }
    const extBlock = await checkExternalProcessForCodexSession(ctx, sessionId);
    if (extBlock) {
      return {status: 409, body: {ok: false, code: 'LOCK_BUSY', error: extBlock}};
    }
    const stillHeld = getLiveLock(lanes);
    if (!stillHeld || stillHeld.token !== token || stillHeld.status !== 'active' || stillHeld.mode !== 'archive_prune') {
      return {status: 409, body: {ok: false, code: 'LOCK_EXPIRED', error: 'Hygiene lock expired before commit'}};
    }
    try {
      let retiredCount = 0;
      const nowIso = new Date().toISOString();
      store.transaction(() => {
        const check = inspectRetirableSealedHns(ctx, profile, sessionId, logicalBytes);
        if (!check.ok) {
          throw Object.assign(Error(check.reason), {code: 'RETIRE_BLOCKED'});
        }
        for (const item of check.rows) {
          const nextState = {
            ...item.state,
            status: 'unknown',
            unknown: {
              code: 'hygiene_archived',
              at: nowIso,
              archiveFile,
              sha256,
              bytes: logicalBytes,
            },
            revision: Number(item.state.revision || 0) + 1,
          };
          store.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(nextState), item.id);
          retiredCount++;
        }
        const remaining = nativeBackupRequirements(store.db).filter(
          (r) => r.engine === 'codex' && r.profile === profile && r.nativeId.toLowerCase() === sessionId,
        );
        if (remaining.length > 0) {
          throw Object.assign(Error(`remaining_backup_requirements:${remaining.length}`), {code: 'RETIRE_BLOCKED'});
        }
      });
      return {status: 200, body: {ok: true, retiredCount, profile, sessionId}};
    } catch (err: any) {
      return {
        status: 409,
        body: {ok: false, code: err?.code || 'RETIRE_BLOCKED', error: err?.message || 'retire_sealed_hns blocked'},
      };
    }
  }

  if (action !== 'acquire') {
    return {
      status: 400,
      body: {ok: false, error: 'Invalid action; expected acquire, verify, retire_sealed_hns, or release'},
    };
  }

  if (existing && existing.token !== token) {
    return {status: 409, body: {ok: false, code: 'LOCK_HELD', error: 'Another hygiene lock is active'}};
  }
  if (existing && existing.token === token) {
    if (existing.status !== 'active') {
      return {status: 409, body: {ok: false, code: 'LOCK_ACQUIRING', error: 'Hygiene lock acquisition already in progress'}};
    }
    return {
      status: 200,
      body: {ok: true, token, lockedChatIds: existing.lockedChatIds, expiresAt: existing.expiresAt},
    };
  }

  const mode = data?.mode === 'compress' ? 'compress' : data?.mode === 'archive_prune' ? 'archive_prune' : '';
  if (!mode) {
    return {status: 400, body: {ok: false, error: 'Invalid mode; expected compress or archive_prune'}};
  }
  const ttlMs = Math.min(300_000, Math.max(5_000, Number(data?.ttlSeconds || 90) * 1000));

  if (mode === 'compress') {
    const profile = typeof data?.profile === 'string' ? data.profile.trim() : '';
    const sessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim().toLowerCase() : '';
    if (!profile || !sessionId) {
      return {status: 400, body: {ok: false, error: 'profile and sessionId required for compress lock'}};
    }

    // G159-R2-07: Reserve activeLocks SYNCHRONOUSLY before the first await!
    const initialExpiresAt = Date.now() + ttlMs;
    const initialTimer = setTimeout(() => {
      clearActiveLock(lanes, token);
    }, ttlMs);
    initialTimer.unref?.();
    const reservation: ActiveHygieneLock = {
      token,
      mode: 'compress',
      status: 'acquiring',
      targetPair: {profile, sessionId},
      lockedChatIds: [],
      expiresAt: initialExpiresAt,
      timer: initialTimer,
    };
    activeLocks.set(lanes, reservation);

    try {
      const matching = store.conversations().filter((c) => conversationTouchesCodexPair(c, profile, sessionId, ctx.cfg));
      if (matching.length === 0) {
        clearActiveLock(lanes, token);
        return {status: 409, body: {ok: false, code: 'NOT_BOUND', error: 'Session is no longer bound to any conversation'}};
      }

      // Check real external OS process owner for the target Codex sessionId directly
      const extBefore = await checkExternalProcessForCodexSession(ctx, sessionId);
      if (extBefore) {
        throw Object.assign(Error(extBefore), {code: 'LOCK_BUSY'});
      }
      if (activeLocks.get(lanes) !== reservation || Date.now() >= reservation.expiresAt) {
        throw Object.assign(Error('lock_expired_during_acquire'), {code: 'LOCK_EXPIRED'});
      }

      for (const c of matching) {
        const reason = await checkConversationIdleForHygiene(ctx, c, false);
        if (reason) {
          throw Object.assign(Error(reason), {code: 'LOCK_BUSY', chatId: c.id});
        }
      }
      if (activeLocks.get(lanes) !== reservation || Date.now() >= reservation.expiresAt) {
        throw Object.assign(Error('lock_expired_during_acquire'), {code: 'LOCK_EXPIRED'});
      }

      // Re-scan matching conversations synchronously before acquiring per-chat changing locks
      const matchingBeforeLock = store
        .conversations()
        .filter((c) => conversationTouchesCodexPair(c, profile, sessionId, ctx.cfg));
      if (matchingBeforeLock.length === 0) {
        throw Object.assign(Error('not_bound'), {code: 'NOT_BOUND'});
      }

      for (const c of matchingBeforeLock) {
        if (lanes.isChanging(c.id)) {
          throw Object.assign(Error('lane_changing'), {code: 'LOCK_BUSY', chatId: c.id});
        }
        lanes.setChanging(c.id, true);
        reservation.lockedChatIds.push(c.id);
      }

      for (const cid of [...reservation.lockedChatIds]) {
        const agent = lanes.getAgent(cid);
        if (agent) {
          await agent.close();
          lanes.deleteAgent(cid, agent);
        }
      }
      if (activeLocks.get(lanes) !== reservation || Date.now() >= reservation.expiresAt) {
        throw Object.assign(Error('lock_expired_during_acquire'), {code: 'LOCK_EXPIRED'});
      }

      // Re-check external process and every locked chat after closing agents
      const extAfter = await checkExternalProcessForCodexSession(ctx, sessionId);
      if (extAfter) {
        throw Object.assign(Error(extAfter), {code: 'LOCK_BUSY'});
      }
      for (const cid of [...reservation.lockedChatIds]) {
        const fresh = store.get(cid);
        const reason = await checkConversationIdleForHygiene(ctx, fresh, true);
        if (reason) {
          throw Object.assign(Error(reason), {code: 'LOCK_BUSY', chatId: cid});
        }
      }
      if (activeLocks.get(lanes) !== reservation || Date.now() >= reservation.expiresAt) {
        throw Object.assign(Error('lock_expired_during_acquire'), {code: 'LOCK_EXPIRED'});
      }

      // Verify no new conversation appeared touching this pair while closing agents
      const afterMatching = store
        .conversations()
        .filter((c) => conversationTouchesCodexPair(c, profile, sessionId, ctx.cfg));
      const lockedSet = new Set(reservation.lockedChatIds);
      if (afterMatching.length === 0 || afterMatching.some((c) => !lockedSet.has(c.id))) {
        throw Object.assign(Error('binding_changed'), {code: 'LOCK_BUSY'});
      }

      // Promote reservation to active with full fresh TTL from completion of acquire
      clearTimeout(reservation.timer);
      const finalExpiresAt = Date.now() + ttlMs;
      const finalTimer = setTimeout(() => {
        clearActiveLock(lanes, token);
      }, ttlMs);
      finalTimer.unref?.();
      reservation.status = 'active';
      reservation.expiresAt = finalExpiresAt;
      reservation.timer = finalTimer;

      return {
        status: 200,
        body: {ok: true, token, lockedChatIds: [...reservation.lockedChatIds], expiresAt: finalExpiresAt},
      };
    } catch (err: any) {
      clearActiveLock(lanes, token);
      return {
        status: 409,
        body: {ok: false, code: err?.code || 'LOCK_BUSY', chatId: err?.chatId, reason: err?.message || 'busy'},
      };
    }
  }

  // mode === 'archive_prune': verify candidate non-active files against live DB + live HNS requirements synchronously
  const rawCandidates = Array.isArray(data?.candidates) ? data.candidates : [];
  if (rawCandidates.length > 10_000) {
    return {status: 400, body: {ok: false, error: 'Too many archive_prune candidates'}};
  }

  const expiresAt = Date.now() + ttlMs;
  const timer = setTimeout(() => {
    clearActiveLock(lanes, token);
  }, ttlMs);
  timer.unref?.();
  const reservation: ActiveHygieneLock = {
    token,
    mode: 'archive_prune',
    status: 'active',
    lockedChatIds: [],
    expiresAt,
    timer,
  };
  activeLocks.set(lanes, reservation);

  try {
    const activeChatPairs = new Set<string>();
    const hnsProtectedPairs = new Set<string>();
    const protectedPaths = new Set<string>();

    for (const c of store.conversations()) {
      for (const ref of extractConversationSessionRefs(c, 'codex', ctx.cfg)) {
        activeChatPairs.add(`${ref.profile}\0${ref.sessionId}`);
      }
    }
    for (const key of collectVaultCharterCodexPairs(ctx.cfg)) {
      activeChatPairs.add(key);
    }

    const reqs = nativeBackupRequirements(store.db);
    const localHost = os.hostname().toLowerCase();
    for (const r of reqs) {
      if (r.engine === 'codex') {
        hnsProtectedPairs.add(`${r.profile}\0${r.nativeId.toLowerCase()}`);
        protectedPaths.add(normPath(r.file));
        if (r.file.endsWith('.jsonl')) protectedPaths.add(normPath(r.file + '.zst'));
      }
    }

    // Fail-closed validation of harness_native_sources (G159-R2-15)
    if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_native_sources'").get()) {
      const rootsRow = store.db.prepare("SELECT value FROM harness_store_meta WHERE key='native_source_roots'").get() as any;
      if (!rootsRow || typeof rootsRow.value !== 'string') {
        throw Object.assign(Error('Missing harness_store_meta.native_source_roots'), {code: 'HNS_CORRUPT'});
      }
      const approvedRoots = JSON.parse(rootsRow.value)?.approvedRoots;
      if (!approvedRoots || typeof approvedRoots !== 'object') {
        throw Object.assign(Error('Invalid harness_store_meta.native_source_roots'), {code: 'HNS_CORRUPT'});
      }
      const reqKeys = new Set(reqs.map((q) => `${q.engine}\0${q.profile}\0${q.nativeId.toLowerCase()}`));
      for (const row of store.db
        .prepare('SELECT id, engine, profile, session_id, data FROM harness_native_sources')
        .all() as Array<{id: string; engine: string; profile: string; session_id: string; data: string}>) {
        let r: any;
        try {
          r = JSON.parse(row.data);
        } catch {
          throw Object.assign(Error(`Corrupt HNS JSON for row ${row.id}`), {code: 'HNS_CORRUPT'});
        }
        if (
          !r ||
          typeof r !== 'object' ||
          !r.identity ||
          r.identity.engine !== row.engine ||
          r.identity.profile !== row.profile ||
          r.identity.sessionId !== row.session_id
        ) {
          throw Object.assign(Error(`HNS column/identity mismatch for row ${row.id}`), {code: 'HNS_CORRUPT'});
        }
        if (r.hostId && String(r.hostId).toLowerCase() !== localHost) continue;
        if (row.engine !== 'codex') continue;
        const base = approvedRoots[r.rootId];
        if (typeof base !== 'string' || !base) {
          throw Object.assign(Error(`Missing approvedRoot ${String(r.rootId)} for HNS row ${row.id}`), {
            code: 'HNS_CORRUPT',
          });
        }
        const safePath = validateSafeRelativePath(base, r.relativePath);
        if (!safePath) {
          throw Object.assign(Error(`Unsafe relativePath in HNS row ${row.id}`), {code: 'HNS_CORRUPT'});
        }
        if (reqKeys.has(`${row.engine}\0${row.profile}\0${row.session_id.toLowerCase()}`)) {
          hnsProtectedPairs.add(`${row.profile}\0${row.session_id.toLowerCase()}`);
          protectedPaths.add(normPath(safePath));
          if (safePath.endsWith('.jsonl')) protectedPaths.add(normPath(safePath + '.zst'));
        }
      }
    }

    const approvedPaths: string[] = [];
    const rejectedPaths: string[] = [];
    for (const item of rawCandidates) {
      const fp = typeof item?.filePath === 'string' ? item.filePath : '';
      const prof = typeof item?.profile === 'string' ? item.profile : '';
      const sid = typeof item?.sessionId === 'string' && item.sessionId ? item.sessionId.toLowerCase() : '';
      const kind = typeof item?.kind === 'string' ? item.kind : 'archive';
      if (!fp) continue;
      if (kind === 'sealed_hns') {
        const logicalBytes = Number(item?.logicalBytes);
        const isActive = prof && sid && activeChatPairs.has(`${prof}\0${sid}`);
        if (isActive || !prof || !sid || !Number.isSafeInteger(logicalBytes) || logicalBytes <= 0) {
          rejectedPaths.push(fp);
          continue;
        }
        const check = inspectRetirableSealedHns(ctx, prof, sid, logicalBytes);
        if (check.ok && check.paths.has(normPath(fp))) approvedPaths.push(fp);
        else rejectedPaths.push(fp);
        continue;
      }
      // G159-R2-10: HNS path AND (profile, sessionId) pair ALWAYS protect even kind === 'dead'!
      const isHnsProtected =
        protectedPaths.has(normPath(fp)) || (prof && sid && hnsProtectedPairs.has(`${prof}\0${sid}`));
      const isActiveProtected = kind !== 'dead' && prof && sid && activeChatPairs.has(`${prof}\0${sid}`);
      if (isHnsProtected || isActiveProtected) rejectedPaths.push(fp);
      else approvedPaths.push(fp);
    }

    return {
      status: 200,
      body: {ok: true, token, expiresAt, approvedPaths, rejectedPaths},
    };
  } catch (err: any) {
    clearActiveLock(lanes, token);
    return {
      status: 409,
      body: {ok: false, code: err?.code || 'HNS_CORRUPT', error: err?.message || 'archive_prune validation failed'},
    };
  }
}
