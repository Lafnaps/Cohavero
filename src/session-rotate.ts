/**
 * Safe, history-preserving session rotation (Part C):
 * Detaches a long-lived native session from a Cohavero web chat so the next turn
 * starts a lightweight fresh session while 100% of chat messages and canonical history
 * remain intact in Cohavero's SQLite databases.
 *
 * Fail-closed guarantees (G159 R1 hardened):
 * - Verifies controlRevision, expected session identity, absence of external_run,
 *   in-flight inputs, and running/stopping Sidecar Audit under manager changing lock.
 *   Only a failed chat with missing native history may keep unstarted queued inputs.
 * - Uses shared native history discovery (supporting canonicalBinding fallback and
 *   refusing ambiguity/read errors).
 * - Verifies full zstd decompression + session_meta header for both plain and already-compressed
 *   .jsonl.zst sources, storing container and logical SHA-256 separately.
 * - Verifies full canonical coverage across all HNS generations (including superseded) and
 *   computes verified whole-file SHA-256 before sealing history_native_archives (never NULL),
 *   confirming nativeBackupRequirements(db) leaves zero unsatisfied requirements before commit.
 * - Atomically protects shared files (current, savedSessionsByEngine, canonicalBinding,
 *   nativeHistoryProfiles, HNS) for both parent and subagents inside the SQLite transaction.
 * - Preserves all pre-rotation canonical history scope refs (including nativeHistoryProfiles)
 *   in rotatedNativeSessions.preservedSources, and updates charter frontmatter strictly when
 *   the charter still binds the rotated (profile, sessionId).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {constants as zlibConstants, createZstdCompress, createZstdDecompress} from 'node:zlib';
import type {Config} from './config.ts';
import {workspaceDatabase} from './config.ts';
import type {Store} from './store.ts';
import type {Conversation, Engine, EntitySpec, RotatedNativeSession} from './types.ts';
import type {CurrentSessionObservation} from './current-session.ts';
import type {ActiveSidecarAuditSummary} from './sidecar-audit-schema.ts';
import {bindingToken, header as readCharterHeader} from './catalog.ts';
import {updateCharterFrontmatter} from './entity-session.ts';
import {verifyConversationOutgoingHistoryAsync, verifyConversationOutgoingHistorySync, type NativeSessionCheck} from './native-session-verify.ts';
import {sessionExternalOrUnknown, unstartedSessionQueueSize} from './switch-engine.ts';
import {nativeBackupRequirements} from './backup-local-native.ts';
import {sameFileIdentity} from './native-archive-storage.ts';
import {bumpStorageReferenceRevision} from './storage-reference-revision.ts';
import {resolveConfirmedNativeHistoryRefs} from './harness-workflow/conversation-history-view.ts';
import {
  extractCanonicalBindingRef,
  extractConversationSessionRefs,
  type HygieneBarrierTarget,
} from './hygiene-lock.ts';
import {canonical} from './harness-history/repository.ts';

export interface RotateSessionRequest {
  removeNativeFile?: boolean;
  pruneSubagents?: boolean;
  reason?: string;
  expectedRevision?: string;
  expectedEngine?: Engine;
  expectedProfile?: string;
  expectedNativeId?: string;
}

export interface RotateSessionOptionsView {
  allowed: boolean;
  canUnarchive?: boolean;
  reason?: string;
  recoveryMode?: 'missing_native_file';
  queuedMessagesCount?: number;
  controlRevision: string;
  archiveRoot: string;
  current: {
    engine: Engine;
    profile: string;
    effectiveProfile: string;
    model: string;
    nativeId: string | null;
    archivedInCodex?: boolean;
    archivedFilePath?: string | null;
    filePath: string | null;
    fileBytes: number | null;
    compressed: boolean;
    fileAgeDays: number | null;
    fileLookupError?: string;
    sharedWithChatIds: string[];
    canRemoveFile: boolean;
    removeBlockedReason?: string;
    supportsFileArchive: boolean;
  };
}

export interface RotateSessionResult {
  ok: true;
  queuedInputsPending?: boolean;
  rotated: {
    engine: Engine;
    profile: string;
    effectiveProfile: string;
    oldNativeId: string;
    rotatedAt: string;
    archiveFile: string | null;
    sourceBytes: number | null;
    logicalBytes: number | null;
    rawSha256: string | null;
    containerSha256: string | null;
    fileRemoved: boolean;
    fileRetainedReason?: string;
    fileRemoveError?: string;
    prunedSubagents: number;
    prunedSubagentBytes: number;
    charterUpdated: boolean;
  };
  conversation: Conversation;
  currentSession: CurrentSessionObservation;
}

interface VerifiedArchiveSealPlan {
  archiveId: string;
  sourceId: string;
  generation: string;
  file: string;
  confirmedBytes: number;
  expectedRevision: number;
  sha256: string;
  fileStamp: string;
  expectedIdentity: {dev: string; ino: string};
}

interface NativeProbeOutcome {
  ok: true;
  missing: boolean;
  archivedInCodex?: boolean;
  archivedFilePath?: string | null;
  effectiveProfile: string;
  filePath: string | null;
  fileBytes: number | null;
  compressed: boolean;
  fileAgeDays: number | null;
}

interface NativeProbeFailure {
  ok: false;
  error: string;
}

const inFlightRotations = new Set<string>();
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function httpError(message: string, status: number) {
  return Object.assign(Error(message), {status, notAccepted: true});
}

export function rotatedSessionArchiveRoot(cfg: Config): string {
  const dbDir = path.dirname(path.resolve(workspaceDatabase(cfg)));
  return path.join(path.dirname(dbDir), 'archive', 'rotated-sessions');
}

function isMissingNativeHistoryForRecovery(probe: NativeProbeOutcome | NativeProbeFailure): boolean {
  return probe.ok && probe.missing && !probe.archivedInCodex;
}

export function canRestoreCodexSession(chat: Conversation, busy: boolean, session: CurrentSessionObservation,
  queuedCount: number | null, audit?: ActiveSidecarAuditSummary | null): boolean {
  const status = (audit ?? chat.activeAudit)?.status;
  return chat.engine === 'codex' && !!chat.nativeId && !chat.executionHostId && !busy &&
    chat.status !== 'running' && chat.status !== 'reconciling' && status !== 'running' && status !== 'stopping' &&
    session.execution?.state !== 'running' && session.ownership?.mode !== 'external' &&
    !sessionExternalOrUnknown(session) && (queuedCount === 0 || (queuedCount !== null && chat.status === 'failed'));
}

function rotateBlockReason(params: {
  probe: NativeProbeOutcome | NativeProbeFailure;
  queuedCount: number | null;
  chat: Conversation;
  busy: boolean;
  session?: CurrentSessionObservation | null;
  activeAudit?: ActiveSidecarAuditSummary | null;
}): string | undefined {
  const {probe, queuedCount, chat, busy, session, activeAudit} = params;
  if (chat.executionHostId) return 'Remote LAN chat is deprecated.';
  if (!chat.nativeId) return 'This chat has no active native session to rotate.';
  if (sessionExternalOrUnknown(session)) {
    if (session?.execution?.kind === 'external_run') {
      return 'Session is open in an external terminal; close the terminal before rotating the session.';
    }
    return session?.execution?.reason || 'Could not verify executor state; session rotation held.';
  }
  if (busy || chat.status === 'running' || chat.status === 'reconciling' || chat.status === 'queued') {
    return 'Wait for the current turn and queue to finish before rotating the session.';
  }
  if (chat.currentExecution?.phase === 'running') {
    return 'Wait for the active execution to finish before rotating the session.';
  }
  const effectiveAudit = activeAudit ?? chat.activeAudit ?? null;
  if (effectiveAudit && (effectiveAudit.status === 'running' || effectiveAudit.status === 'stopping')) {
    return 'Wait for the audit to finish before rotating the session.';
  }
  if (queuedCount === 0) return undefined;
  if (queuedCount !== null && !chat.released && chat.status === 'failed' &&
      isMissingNativeHistoryForRecovery(probe)) return undefined;
  return 'This chat has unfinished or queued messages; wait for them to finish or clear the queue.';
}

function findOtherChatsSharingSession(
  store: Store,
  cfg: Config,
  chatId: string,
  engine: Engine,
  profile: string,
  nativeId: string,
): string[] {
  const shared: string[] = [];
  const targetNid = nativeId.toLowerCase();
  for (const other of store.conversations()) {
    if (other.id === chatId) continue;
    // G159-R2-12: Unified extractor checks active, nativeHistoryProfiles, savedSessionsByEngine
    // (incl. historyProfiles), and canonicalBinding regardless of other.engine.
    const refs = extractConversationSessionRefs(other, engine, cfg);
    if (refs.some((r) => r.profile === profile && r.sessionId === targetNid)) {
      shared.push(other.id);
    }
  }
  return shared;
}

function isSubagentReferencedElsewhere(
  store: Store,
  cfg: Config,
  chatId: string,
  engine: Engine,
  profile: string,
  subagentId: string,
): boolean {
  const targetSid = subagentId.toLowerCase();
  if (findOtherChatsSharingSession(store, cfg, chatId, engine, profile, targetSid).length > 0) {
    return true;
  }
  // G159-R2-12: Also check current chat's savedSessionsByEngine (incl. historyProfiles) AND canonicalBinding!
  const self = store.get(chatId);
  const selfSaved = self.savedSessionsByEngine?.[engine];
  if (selfSaved && selfSaved.nativeId?.toLowerCase() === targetSid) {
    if (
      selfSaved.profile === profile ||
      (Array.isArray(selfSaved.historyProfiles) && selfSaved.historyProfiles.includes(profile))
    ) {
      return true;
    }
  }
  const selfCanon = extractCanonicalBindingRef(self, engine, cfg);
  if (selfCanon && selfCanon.profile === profile && selfCanon.sessionId === targetSid) {
    return true;
  }
  if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_native_sources'").get()) {
    const row = store.db
      .prepare('SELECT 1 FROM harness_native_sources WHERE engine=? AND profile=? AND lower(session_id)=? LIMIT 1')
      .get(engine, profile, targetSid);
    if (row) return true;
  }
  return false;
}

function probeNativeFile(cfg: Config, chat: Conversation, check?: NativeSessionCheck): NativeProbeOutcome | NativeProbeFailure {
  const empty = {ok: true as const, missing: true, effectiveProfile: chat.profile,
    filePath: null, fileBytes: null, compressed: false, fileAgeDays: null};
  if (!chat.nativeId) return empty;
  const resolved = check ?? verifyConversationOutgoingHistorySync(chat, cfg);
  if (!resolved.available && resolved.reason === 'archived') {
    const archivedFilePath = resolved.archivedFilePath ?? null;
    const archived = {...empty, effectiveProfile: resolved.archivedProfileId ?? chat.profile, archivedInCodex: true, archivedFilePath,
      compressed: !!archivedFilePath?.toLowerCase().endsWith('.zst')};
    try {
      const st = archivedFilePath && fs.lstatSync(archivedFilePath);
      if (st && st.isFile() && !st.isSymbolicLink()) return {...archived, fileBytes: st.size,
        fileAgeDays: Math.round(Math.max(0, Date.now() - st.mtimeMs) / 8640000) / 10};
    } catch { /* Optional display metadata only. Restore verifies the full source again. */ }
    return archived;
  }
  if (!resolved.available && resolved.reason !== 'missing') return {ok: false, error: resolved.detail};
  const base = {...empty, missing: !resolved.available};
  if (!resolved.available || chat.engine === 'gemini') return base;
  const {filePath, profileId} = resolved.receipt;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return {ok: false, error: 'Invalid native session file.'};
    const ageDays = Math.max(0, (Date.now() - st.mtimeMs) / 86400000);
    return {...base, effectiveProfile: profileId, filePath, fileBytes: st.size,
      compressed: filePath.toLowerCase().endsWith('.zst'), fileAgeDays: Math.round(ageDays * 10) / 10};
  } catch {
    return {ok: false, error: 'Failed to read native session file.'};
  }
}

export function assertNoSymlinksInPath(filePath: string): void {
  const resolved = path.resolve(filePath);
  let cur = path.parse(resolved).root;
  for (const part of resolved.slice(cur.length).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    if (fs.lstatSync(cur).isSymbolicLink()) {
      throw httpError(`Symbolic link detected in archive path: ${cur}`, 409);
    }
  }
}

function hashVerifiedArchiveFd(
  filePath: string,
  expectedBytes: number,
  expectedIdentity: {dev: string; ino: string},
): {sha256: string; stamp: string} {
  assertNoSymlinksInPath(filePath);
  const fd = fs.openSync(filePath, 'r');
  try {
    const stFd = fs.fstatSync(fd, {bigint: true});
    const stPath = fs.lstatSync(filePath, {bigint: true});
    if (!stFd.isFile() || !stPath.isFile() || stPath.isSymbolicLink()) {
      throw httpError(`Canonical archive file ${filePath} is not a regular file.`, 409);
    }
    if (fileStamp(stFd) !== fileStamp(stPath)) {
      throw httpError(`Canonical archive file ${filePath} was replaced while opening.`, 409);
    }
    if (Number(stFd.size) !== expectedBytes) {
      throw httpError(
        `Canonical archive file size (${stFd.size}) does not match confirmed_bytes (${expectedBytes}).`,
        409,
      );
    }
    if (!sameFileIdentity(stFd, expectedIdentity)) {
      throw httpError(`Physical file identity of archive ${filePath} does not match the registry.`, 409);
    }
    const h = createHash('sha256');
    const buf = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (offset < expectedBytes) {
      const toRead = Math.min(buf.length, expectedBytes - offset);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      if (n <= 0) {
        throw httpError(`Unexpected EOF in canonical archive file ${filePath}.`, 409);
      }
      h.update(buf.subarray(0, n));
      offset += n;
    }
    // Verify no extra trailing bytes exist beyond expectedBytes
    const probeBuf = Buffer.allocUnsafe(1);
    if (fs.readSync(fd, probeBuf, 0, 1, offset) !== 0) {
      throw httpError(`Canonical archive file ${filePath} grew during verification.`, 409);
    }
    const stAfterFd = fs.fstatSync(fd, {bigint: true});
    const stAfterPath = fs.lstatSync(filePath, {bigint: true});
    if (fileStamp(stAfterFd) !== fileStamp(stFd) || fileStamp(stAfterPath) !== fileStamp(stFd)) {
      throw httpError(`Canonical archive file ${filePath} changed while computing SHA-256.`, 409);
    }
    return {sha256: h.digest('hex'), stamp: fileStamp(stFd)};
  } finally {
    fs.closeSync(fd);
  }
}

function fileStamp(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
}

async function hashFileStream(filePath: string): Promise<{sha256: string; bytes: number}> {
  const h = createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    h.update(buf);
    bytes += buf.length;
  }
  return {sha256: h.digest('hex'), bytes};
}

async function verifyZstLogicalTranscript(
  filePath: string,
  expectedSessionId: string,
  engine: Engine,
): Promise<{logicalSha256: string; logicalBytes: number}> {
  const h = createHash('sha256');
  let logicalBytes = 0;
  let firstLineBuf = Buffer.alloc(0);
  let headerChecked = false;
  const src = fs.createReadStream(filePath);
  const dec = src.pipe(createZstdDecompress());
  src.on('error', (err) => dec.destroy(err));
  for await (const chunk of dec) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    h.update(buf);
    logicalBytes += buf.length;
    if (!headerChecked) {
      const nl = buf.indexOf(10);
      const take = nl >= 0 ? nl : buf.length;
      if (firstLineBuf.length + take > 256 * 1024) {
        throw Error('Decompressed .zst archive header is corrupted or exceeds size limit');
      }
      firstLineBuf = Buffer.concat([firstLineBuf, buf.subarray(0, take)]);
      if (nl >= 0) {
        const parsed = JSON.parse(firstLineBuf.toString('utf8').replace(/^\uFEFF/, ''));
        if (engine === 'codex') {
          if (parsed?.type !== 'session_meta' || String(parsed?.payload?.id || '').toLowerCase() !== expectedSessionId.toLowerCase()) {
            throw Error('Decompressed .zst header does not match Codex session ID');
          }
        }
        headerChecked = true;
      }
    }
  }
  if (!headerChecked && firstLineBuf.length > 0) {
    const parsed = JSON.parse(firstLineBuf.toString('utf8').replace(/^\uFEFF/, ''));
    if (engine === 'codex') {
      if (parsed?.type !== 'session_meta' || String(parsed?.payload?.id || '').toLowerCase() !== expectedSessionId.toLowerCase()) {
        throw Error('Decompressed .zst header does not match Codex session ID');
      }
    }
    headerChecked = true;
  }
  if (!headerChecked || logicalBytes <= 0) {
    throw Error('Decompressed .zst archive is empty or corrupted');
  }
  return {logicalSha256: h.digest('hex'), logicalBytes};
}

/**
 * Verifies canonical coverage across ALL HNS generations (active + superseded) and prepares
 * verified SHA-256 seal plans for any open history_native_archives (G159-C01 & G159-C02).
 * Never mutates SQLite; returns a failure reason if any unindexed tail or uncovered generation exists.
 */
async function prepareCanonicalSealPlans(
  store: Store,
  engine: Engine,
  profile: string,
  nativeId: string,
  logicalSourceBytes: number | null,
): Promise<{ok: true; plans: VerifiedArchiveSealPlan[]} | {ok: false; reason: string}> {
  const hasHns = !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_native_sources'").get();
  if (!hasHns) return {ok: true, plans: []};

  const hasHna = !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archives'").get();
  const hasAppends = !!store.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archive_appends'")
    .get();
  const localHost = os.hostname().toLowerCase();

  // Inspect EVERY local generation (including supersededBy rows!) for this (engine, profile, nativeId)
  const allRows = store.db
    .prepare('SELECT id, data FROM harness_native_sources WHERE engine=? AND profile=? AND session_id=?')
    .all(engine, profile, nativeId) as Array<{id: string; data: string}>;

  const localRows: Array<{id: string; state: any}> = [];
  for (const row of allRows) {
    let state: any;
    try {
      state = JSON.parse(row.data);
    } catch {
      return {ok: false, reason: `Corrupted harness_native_sources record (${row.id}); file deletion is blocked.`};
    }
    if (state.hostId && String(state.hostId).toLowerCase() !== localHost) continue;
    localRows.push({id: row.id, state});
  }

  if (localRows.length === 0) return {ok: true, plans: []};

  const plans: VerifiedArchiveSealPlan[] = [];
  for (const {id, state} of localRows) {
    const isSuperseded = Boolean(state.supersededBy);
    const cursorOff = Number.isSafeInteger(state.cursor?.offset) ? state.cursor.offset : 0;

    // 1. Refuse deletion while bootstrap indexing is incomplete or canonical cursor lags behind the physical file
    if (!isSuperseded) {
      if (state.bootstrap && state.bootstrap.phase && !['ready', 'complete'].includes(state.bootstrap.phase)) {
        return {
          ok: false,
          reason: `Canonical session import is still in progress (phase ${state.bootstrap.phase}); wait for import to finish before removing the source file.`,
        };
      }
      const cutoff = Number.isSafeInteger(state.bootstrap?.cutoff) ? state.bootstrap.cutoff : 0;
      if (cutoff > cursorOff) {
        return {
          ok: false,
          reason: `Only ${cursorOff} of ${cutoff} bytes are indexed in Cohavero DB; deleting the native file is blocked to prevent history loss.`,
        };
      }
      if (logicalSourceBytes !== null && cursorOff < logicalSourceBytes) {
        return {
          ok: false,
          reason: `Unindexed session file tail (${logicalSourceBytes - cursorOff} bytes not yet saved in Cohavero DB); finish import first or rotate without deleting the file.`,
        };
      }
    }

    // 2. If history_native_archives has an open archive for this generation, verify its physical file and compute real SHA-256!
    if (hasHna) {
      const gen = state.generation || state.seedHash;
      if (gen) {
        const arch = store.db
          .prepare(
            'SELECT archive_id, source_id, generation, file, confirmed_bytes, sealed, sha256, revision, file_identity_json FROM history_native_archives WHERE source_id=? AND generation=?',
          )
          .get(id, gen) as any;
        if (arch && !arch.sealed) {
          if (hasAppends) {
            const pending = store.db
              .prepare("SELECT 1 FROM history_native_archive_appends WHERE archive_id=? AND state<>'committed' LIMIT 1")
              .get(arch.archive_id);
            if (pending) {
              return {
                ok: false,
                reason: `Archive ${arch.archive_id} has an uncommitted append entry; sealing is blocked.`,
              };
            }
          }
          if (!arch.file || !path.isAbsolute(arch.file) || !fs.existsSync(arch.file)) {
            return {
              ok: false,
              reason: `Physical file for canonical archive ${arch.file} is missing; sealing is blocked.`,
            };
          }
          // G159-R2-14: Require complete file_identity_json (dev + ino), walk full path for symlinks,
          // verify sameFileIdentity unconditionally, and hash directly from the verified open fd.
          let expectedIdent: any;
          try {
            expectedIdent = typeof arch.file_identity_json === 'string' && arch.file_identity_json.trim()
              ? JSON.parse(arch.file_identity_json)
              : null;
          } catch {
            return {ok: false, reason: `Invalid file_identity_json for archive ${arch.archive_id}.`};
          }
          if (
            !expectedIdent ||
            typeof expectedIdent !== 'object' ||
            typeof expectedIdent.dev !== 'string' ||
            !expectedIdent.dev ||
            typeof expectedIdent.ino !== 'string' ||
            !expectedIdent.ino
          ) {
            return {
              ok: false,
              reason: `Canonical archive ${arch.archive_id} is missing confirmed physical file identity (file_identity_json); sealing is blocked.`,
            };
          }
          const exactIdentity = {dev: expectedIdent.dev, ino: expectedIdent.ino};
          let verified: {sha256: string; stamp: string};
          try {
            verified = hashVerifiedArchiveFd(arch.file, Number(arch.confirmed_bytes), exactIdentity);
          } catch (err: any) {
            return {ok: false, reason: err?.message || `Archive verification failed for ${arch.archive_id}.`};
          }
          plans.push({
            archiveId: arch.archive_id,
            sourceId: arch.source_id,
            generation: arch.generation,
            file: arch.file,
            confirmedBytes: Number(arch.confirmed_bytes),
            expectedRevision: Number(arch.revision),
            sha256: verified.sha256,
            fileStamp: verified.stamp,
            expectedIdentity: exactIdentity,
          });
        }
      }
    }
  }

  return {ok: true, plans};
}

function quickCheckCanonicalCoverageForInspect(
  store: Store,
  engine: Engine,
  profile: string,
  nativeId: string,
  fileBytes: number | null,
  compressed: boolean,
): string | undefined {
  const hasHns = !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_native_sources'").get();
  if (!hasHns) return undefined;
  const localHost = os.hostname().toLowerCase();
  const rows = store.db
    .prepare('SELECT id, data FROM harness_native_sources WHERE engine=? AND profile=? AND session_id=?')
    .all(engine, profile, nativeId) as Array<{id: string; data: string}>;
  for (const row of rows) {
    let state: any;
    try {
      state = JSON.parse(row.data);
    } catch {
      return 'Corrupted harness_native_sources record.';
    }
    if (state.hostId && String(state.hostId).toLowerCase() !== localHost) continue;
    if (!state.supersededBy) {
      const cursorOff = Number.isSafeInteger(state.cursor?.offset) ? state.cursor.offset : 0;
      if (state.bootstrap && state.bootstrap.phase && !['ready', 'complete'].includes(state.bootstrap.phase)) {
        return `Canonical import is still in progress (${state.bootstrap.phase}).`;
      }
      if (Number.isSafeInteger(state.bootstrap?.cutoff) && state.bootstrap.cutoff > cursorOff) {
        return 'Session history is not fully indexed in Cohavero DB yet.';
      }
      if (!compressed && fileBytes !== null && cursorOff < fileBytes) {
        return `Unindexed tail remains (${fileBytes - cursorOff} B); finish import first or uncheck file deletion.`;
      }
    }
  }
  return undefined;
}

export function inspectRotateSession(params: {
  store: Store;
  cfg: Config;
  chat: Conversation;
  session: CurrentSessionObservation;
  busy: boolean;
  activeAudit?: ActiveSidecarAuditSummary | null;
}): RotateSessionOptionsView {
  const {store, cfg, chat, session, busy, activeAudit} = params;
  const probe = probeNativeFile(cfg, chat);
  const queuedCount = unstartedSessionQueueSize(store, chat);
  const blockReason = rotateBlockReason({probe, queuedCount, chat, busy, session, activeAudit});
  const effectiveProfile = probe.ok ? probe.effectiveProfile : chat.profile;
  const fileLookupError = probe.ok ? undefined : probe.error;
  const sharedWithChatIds = chat.nativeId
    ? findOtherChatsSharingSession(store, cfg, chat.id, chat.engine, effectiveProfile, chat.nativeId)
    : [];
  const supportsFileArchive = chat.engine === 'codex' || chat.engine === 'claude';
  const coverageBlock =
    supportsFileArchive && probe.ok && !probe.missing && chat.nativeId
      ? quickCheckCanonicalCoverageForInspect(store, chat.engine, effectiveProfile, chat.nativeId, probe.fileBytes, probe.compressed)
      : undefined;
  const reason = blockReason || fileLookupError;
  const canRemoveFile =
    !reason && supportsFileArchive && probe.ok && !probe.missing && !!probe.filePath && sharedWithChatIds.length === 0 && !coverageBlock;
  const removeBlockedReason =
    sharedWithChatIds.length > 0
      ? 'File is used by another Cohavero chat.'
      : coverageBlock;
  return {
    allowed: !reason,
    ...(probe.ok && probe.archivedInCodex && {canUnarchive: probe.effectiveProfile === chat.profile &&
      canRestoreCodexSession(chat, busy, session, queuedCount, activeAudit)}),
    ...(reason ? {reason} : {}),
    ...(!reason && queuedCount ? {recoveryMode: 'missing_native_file' as const, queuedMessagesCount: queuedCount} : {}),
    controlRevision: session.controlRevision,
    archiveRoot: rotatedSessionArchiveRoot(cfg),
    current: {
      engine: chat.engine,
      profile: chat.profile,
      effectiveProfile,
      model: chat.model || '',
      nativeId: chat.nativeId || null,
      ...(probe.ok && probe.archivedInCodex && {archivedInCodex: true, archivedFilePath: probe.archivedFilePath}),
      filePath: probe.ok ? probe.filePath : null,
      fileBytes: probe.ok ? probe.fileBytes : null,
      compressed: probe.ok ? probe.compressed : false,
      fileAgeDays: probe.ok ? probe.fileAgeDays : null,
      ...(fileLookupError ? {fileLookupError} : {}),
      sharedWithChatIds,
      canRemoveFile,
      ...(removeBlockedReason ? {removeBlockedReason} : {}),
      supportsFileArchive,
    },
  };
}

async function archiveNativeFileVerified(params: {
  sourcePath: string;
  compressed: boolean;
  archiveRoot: string;
  engine: Engine;
  profile: string;
  chatId: string;
  project: string;
  entity: string;
  nativeId: string;
  rotatedAt: string;
  reason: string;
}): Promise<{
  archiveFile: string;
  archiveBytes: number;
  sourceBytes: number;
  logicalBytes: number;
  rawSha256: string;
  containerSha256: string;
  sourceStamp: string;
}> {
  const {sourcePath, compressed, archiveRoot, engine, profile, chatId, project, entity, nativeId, rotatedAt, reason} =
    params;
  const before = fs.lstatSync(sourcePath, {bigint: true});
  if (!before.isFile() || before.isSymbolicLink()) {
    throw Error('Expected a regular native session file (not a symbolic link)');
  }
  const sourceStamp = fileStamp(before);
  const sourceBytes = Number(before.size);
  const srcDigest = await hashFileStream(sourcePath);
  if (srcDigest.bytes !== sourceBytes) {
    throw Error('Session file size changed while reading');
  }

  const targetDir = path.join(archiveRoot, engine, profile);
  fs.mkdirSync(targetDir, {recursive: true});
  const stampSlug = rotatedAt.replace(/[:.]/g, '-').slice(0, 19);
  const uniq = randomUUID().slice(0, 6);
  const baseName = path.basename(sourcePath);
  const destName = compressed ? `${stampSlug}-${uniq}-${baseName}` : `${stampSlug}-${uniq}-${baseName}.zst`;
  const archiveFile = path.join(targetDir, destName);
  const tmpFile = `${archiveFile}.tmp-${randomUUID().slice(0, 8)}`;

  try {
    let logicalBytes: number;
    let logicalSha256: string;
    let containerSha256: string;

    if (compressed) {
      await pipeline(fs.createReadStream(sourcePath), fs.createWriteStream(tmpFile, {flags: 'wx'}));
      const copyCheck = await hashFileStream(tmpFile);
      if (copyCheck.bytes !== sourceBytes || copyCheck.sha256 !== srcDigest.sha256) {
        throw Error('Archived .zst copy checksum did not match the source file');
      }
      containerSha256 = copyCheck.sha256;
      // G159-C09: Stream-decompress .zst to EOF and verify session_meta header + logical bytes/SHA-256!
      const logical = await verifyZstLogicalTranscript(tmpFile, nativeId, engine);
      logicalBytes = logical.logicalBytes;
      logicalSha256 = logical.logicalSha256;
    } else {
      const zstd = createZstdCompress({params: {[zlibConstants.ZSTD_c_compressionLevel]: 3}});
      await pipeline(fs.createReadStream(sourcePath), zstd, fs.createWriteStream(tmpFile, {flags: 'wx'}));
      const container = await hashFileStream(tmpFile);
      containerSha256 = container.sha256;
      const logical = await verifyZstLogicalTranscript(tmpFile, nativeId, engine);
      if (logical.logicalBytes !== sourceBytes || logical.logicalSha256 !== srcDigest.sha256) {
        throw Error('Round-trip decompression of .zst archive did not match the source file');
      }
      logicalBytes = logical.logicalBytes;
      logicalSha256 = logical.logicalSha256;
    }

    const after = fs.lstatSync(sourcePath, {bigint: true});
    if (fileStamp(after) !== sourceStamp) {
      throw Error('Session file changed during archiving; rotation aborted');
    }

    fs.renameSync(tmpFile, archiveFile);
    const archiveBytes = fs.statSync(archiveFile).size;
    const metaFile = archiveFile + '.meta.json';
    fs.writeFileSync(
      metaFile,
      JSON.stringify(
        {
          version: 2,
          chatId,
          project,
          entity,
          engine,
          profile,
          nativeId,
          sourcePath,
          sourceBytes,
          sourceCompressed: compressed,
          logicalBytes,
          logicalSha256,
          rawSha256: logicalSha256,
          containerBytes: archiveBytes,
          containerSha256,
          archiveFile,
          archiveBytes,
          rotatedAt,
          reason,
        },
        null,
        2,
      ),
      'utf8',
    );
    return {
      archiveFile,
      archiveBytes,
      sourceBytes,
      logicalBytes,
      rawSha256: logicalSha256,
      containerSha256,
      sourceStamp,
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {}
    throw err;
  }
}

function readFirstLineParentId(filePath: string): {id: string | null; parentId: string | null} {
  try {
    if (filePath.endsWith('.zst')) return {id: null, parentId: null};
    const fd = fs.openSync(filePath, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(131072);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const nl = buf.subarray(0, n).indexOf(10);
      text = buf.subarray(0, nl >= 0 ? nl : n).toString('utf8').replace(/^\uFEFF/, '');
    } finally {
      fs.closeSync(fd);
    }
    const row = JSON.parse(text);
    const p = row?.payload;
    if (row?.type !== 'session_meta' || !p || typeof p !== 'object') return {id: null, parentId: null};
    const id = typeof p.id === 'string' && UUID_RE.test(p.id) ? p.id.toLowerCase() : null;
    const parentRaw = p.parent_thread_id || p.source?.subagent?.thread_spawn?.parent_thread_id || null;
    const parentId = typeof parentRaw === 'string' && UUID_RE.test(parentRaw) ? parentRaw.toLowerCase() : null;
    return {id, parentId};
  } catch {
    return {id: null, parentId: null};
  }
}

function findDirectCodexSubagentFiles(
  cfg: Config,
  store: Store,
  chatId: string,
  profile: string,
  parentNativeId: string,
): Array<{id: string; profile: string; file: string; bytes: number; stamp: string}> {
  const root = path.join(cfg.userRoot, profile, 'sessions');
  if (!fs.existsSync(root)) return [];
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
  const targetParent = parentNativeId.toLowerCase();
  const out: Array<{id: string; profile: string; file: string; bytes: number; stamp: string}> = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!d.isFile() || !d.name.endsWith('.jsonl')) continue;
      const {id, parentId} = readFirstLineParentId(full);
      if (!id || parentId !== targetParent) continue;
      if (isSubagentReferencedElsewhere(store, cfg, chatId, 'codex', profile, id)) continue;
      try {
        const st = fs.lstatSync(full, {bigint: true});
        if (st.isFile() && !st.isSymbolicLink()) {
          out.push({id, profile, file: full, bytes: Number(st.size), stamp: fileStamp(st)});
        }
      } catch {}
    }
  }
  return out;
}

function applyCanonicalSealInTransaction(
  store: Store,
  engine: Engine,
  profile: string,
  nativeId: string,
  rotatedAt: string,
  archiveMeta: {archiveFile: string; rawSha256: string; logicalBytes: number},
  sealPlans: VerifiedArchiveSealPlan[],
) {
  const hasHns = !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='harness_native_sources'").get();
  if (!hasHns) return;
  const hasHna = !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archives'").get();
  const hasAppends = !!store.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_native_archive_appends'")
    .get();
  const localHost = os.hostname().toLowerCase();

  // 1. Seal verified open history_native_archives with exact SHA-256 + revision CAS (G159-C01)
  if (hasHna && sealPlans.length > 0) {
    for (const plan of sealPlans) {
      if (hasAppends) {
        const pending = store.db
          .prepare("SELECT 1 FROM history_native_archive_appends WHERE archive_id=? AND state<>'committed' LIMIT 1")
          .get(plan.archiveId);
        if (pending) {
          throw httpError(`An uncommitted append entry appeared for archive ${plan.archiveId} during rotation.`, 409);
        }
      }
      assertNoSymlinksInPath(plan.file);
      const stNow = fs.lstatSync(plan.file, {bigint: true});
      if (!stNow.isFile() || stNow.isSymbolicLink() || !sameFileIdentity(stNow, plan.expectedIdentity) || fileStamp(stNow) !== plan.fileStamp) {
        throw httpError(`Canonical archive file ${plan.archiveId} changed before sealing.`, 409);
      }
      const upd = store.db
        .prepare(
          'UPDATE history_native_archives SET sealed=1, sha256=?, revision=revision+1 WHERE archive_id=? AND revision=? AND confirmed_bytes=? AND sealed=0 AND file=?',
        )
        .run(plan.sha256, plan.archiveId, plan.expectedRevision, plan.confirmedBytes, plan.file);
      if (upd.changes !== 1) {
        throw httpError(`Revision conflict while sealing archive ${plan.archiveId}; please retry.`, 409);
      }
    }
    bumpStorageReferenceRevision(store.db);
  }

  // 2. Mark EVERY local generation (including superseded) as status='unknown' (session_rotated)
  const rows = store.db
    .prepare('SELECT id, data FROM harness_native_sources WHERE engine=? AND profile=? AND session_id=?')
    .all(engine, profile, nativeId) as Array<{id: string; data: string}>;

  for (const row of rows) {
    let state: any;
    try {
      state = JSON.parse(row.data);
    } catch {
      throw httpError(`Corrupted harness_native_sources record (${row.id}).`, 409);
    }
    if (state.hostId && String(state.hostId).toLowerCase() !== localHost) continue;
    if (state.status === 'unknown' && state.unknown?.code === 'session_rotated') continue;
    const nextState = {
      ...state,
      status: 'unknown',
      unknown: {
        code: 'session_rotated',
        at: rotatedAt,
        archiveFile: archiveMeta.archiveFile,
        sha256: archiveMeta.rawSha256,
        bytes: archiveMeta.logicalBytes,
      },
      revision: Number(state.revision || 0) + 1,
    };
    store.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(canonical(nextState), row.id);
  }

  // 3. Authoritative fail-closed proof (G159-C02): verify nativeBackupRequirements leaves ZERO
  // unsatisfied requirements for this (engine, profile, nativeId) across ALL generations!
  const remaining = nativeBackupRequirements(store.db).filter(
    (r) => r.engine === engine && r.profile === profile && r.nativeId.toLowerCase() === nativeId.toLowerCase(),
  );
  if (remaining.length > 0) {
    throw httpError(
      `Session file deletion is blocked: ${remaining.length} unsatisfied archive requirement(s) remain for ${profile}/${nativeId.slice(0, 8)} (finish import first or rotate without deleting the file).`,
      409,
    );
  }
}

function charterMatchesRotatedSession(
  charterPath: string,
  engine: Engine,
  expectedProfiles: string[],
  oldNativeId: string,
): {matched: boolean; clearLegacyKey: boolean} {
  try {
    const h = readCharterHeader(charterPath);
    const legacy = (h.engine || 'claude') === engine;
    const engineSid = h[`${engine}_session_id`];
    const curSid = (engineSid ?? (legacy ? h.session_id : '') ?? '').trim().toLowerCase();
    const curProf = (h[`${engine}_home_profile`] ?? (legacy ? h.home_profile : '') ?? '').trim();
    const matched = curSid === oldNativeId.toLowerCase() && (!curProf || expectedProfiles.includes(curProf));
    return {matched, clearLegacyKey: matched && legacy && engineSid === undefined};
  } catch {
    return {matched: false, clearLegacyKey: false};
  }
}

function clearRotatedCanonicalBinding(
  raw: string | undefined,
  oldNativeId: string,
  expectedProfiles: string[],
): string | undefined {
  if (!raw) return raw;
  try {
    const arr = JSON.parse(raw);
    if (
      Array.isArray(arr) &&
      typeof arr[1] === 'string' &&
      arr[1].trim().toLowerCase() === oldNativeId.toLowerCase() &&
      typeof arr[2] === 'string' &&
      expectedProfiles.includes(arr[2].trim())
    ) {
      const next = [...arr];
      next[1] = '';
      return JSON.stringify(next);
    }
  } catch {}
  return raw;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function controlStateFence(chat: Conversation, obs: CurrentSessionObservation): string {
  return JSON.stringify({
    identity: obs?.identity ?? null,
    policyControl: obs?.policy?.control ?? null,
    ownerStop: chat.ownerStop ?? null,
    agentLaneBinding: chat.agentLaneBinding ?? null,
    canonicalBinding: chat.canonicalBinding ?? null,
    released: Boolean(chat.released),
    autoContinue: Boolean(chat.autoContinue),
    activeTaskId: chat.activeTaskId ?? null,
  });
}

export function assertControlStateUnchanged(
  initialChat: Conversation,
  initialObs: CurrentSessionObservation,
  currentChat: Conversation,
  currentObs: CurrentSessionObservation,
  closedOwnAgent: boolean,
  operation = 'rotation',
): void {
  if (controlStateFence(currentChat, currentObs) !== controlStateFence(initialChat, initialObs)) {
    throw httpError(`Chat control state (Stop, binding, or policy) changed during ${operation}; please retry.`, 409);
  }
  const initMode = initialObs?.ownership?.mode;
  const curMode = currentObs?.ownership?.mode;
  if (initMode !== curMode) {
    const allowedOwnClose = closedOwnAgent && initMode === 'managed' && curMode === 'saved';
    if (!allowedOwnClose) {
      throw httpError(`Session ownership changed during ${operation}; please retry.`, 409);
    }
  }
}

export async function executeRotateSession(params: {
  store: Store;
  cfg: Config;
  chatId: string;
  request?: RotateSessionRequest;
  isBusy: (chatId: string) => boolean;
  activeAudit?: (chatId: string) => ActiveSidecarAuditSummary | null | undefined;
  entitySpec: (chat: Conversation) => EntitySpec | undefined;
  readCurrentSession: (chat: Conversation) => Promise<CurrentSessionObservation>;
  onCommitInTransaction?: (ctx: {queuedInputsPending: boolean}) => void;
  closeIdleAgent: (chatId: string) => Promise<boolean | void>;
  refreshCatalog: () => void;
  assertNoHygieneBarrier?: (target?: HygieneBarrierTarget) => void;
}): Promise<RotateSessionResult> {
  const {
    store,
    cfg,
    chatId,
    request = {},
    isBusy,
    activeAudit,
    entitySpec,
    readCurrentSession,
    onCommitInTransaction,
    closeIdleAgent,
    refreshCatalog,
    assertNoHygieneBarrier,
  } = params;

  if (inFlightRotations.has(chatId)) {
    throw httpError('Session rotation is already in progress for this chat.', 409);
  }
  inFlightRotations.add(chatId);
  const createdArchiveArtifacts: string[] = [];
  let committed = false;
  try {
    const chat = store.get(chatId);
    // Re-read the binding, effective inputs and physical history after each await and at commit.
    const checkRotation = (session: CurrentSessionObservation, expectedRecovery?: boolean, history?: NativeSessionCheck) => {
      const current = store.get(chatId);
      if (current.nativeId !== chat.nativeId || current.engine !== chat.engine || current.profile !== chat.profile) {
        throw httpError('Chat session changed during rotation; please retry.', 409);
      }
      const probe = probeNativeFile(cfg, current, history);
      const queuedCount = unstartedSessionQueueSize(store, current);
      const blockReason = rotateBlockReason({
        probe,
        queuedCount,
        chat: current,
        busy: isBusy(chatId),
        session,
        activeAudit: activeAudit?.(chatId),
      });
      if (blockReason) throw httpError(blockReason, 409);
      if (!probe.ok) throw httpError(probe.error, 409);
      const recovery = Boolean(queuedCount);
      if (expectedRecovery !== undefined && recovery !== expectedRecovery) {
        throw httpError('Chat queue changed during rotation. Please retry.', 409);
      }
      return {current, probe, recovery};
    };

    const initialObs = await readCurrentSession(chat);
    const initialHistory = await verifyConversationOutgoingHistoryAsync(chat, cfg);
    const {probe: fileProbe, recovery} = checkRotation(initialObs, undefined, initialHistory);

    // G159-C04: Verify expected revision & session identity BEFORE closing agent or archiving!
    if (request.expectedRevision && initialObs.controlRevision !== request.expectedRevision) {
      throw httpError('Chat state changed since the dialog was opened; refresh and retry rotation.', 409);
    }
    if (request.expectedEngine && chat.engine !== request.expectedEngine) {
      throw httpError('Chat engine changed since the dialog was opened.', 409);
    }
    if (request.expectedProfile && chat.profile !== request.expectedProfile) {
      throw httpError('Chat profile changed since the dialog was opened.', 409);
    }
    if (request.expectedNativeId && chat.nativeId?.toLowerCase() !== request.expectedNativeId.toLowerCase()) {
      throw httpError('Chat session has already changed; please retry.', 409);
    }

    const oldNativeId = chat.nativeId!;
    const oldEngine = chat.engine;
    const oldProfile = chat.profile;
    const oldModel = chat.model || '';
    const removeRequested = !recovery && request.removeNativeFile !== false;
    const pruneSubagentsRequested = request.pruneSubagents !== false;
    const reasonText =
      typeof request.reason === 'string' && request.reason.trim()
        ? request.reason.trim().slice(0, 200)
        : 'owner_rotate_session';

    const effectiveProfile = fileProbe.effectiveProfile;

    // Close idle live agent process before touching files or DB state.
    const closeResult = await closeIdleAgent(chatId);
    const closedOwnAgent = closeResult === true || (closeResult === undefined && initialObs?.ownership?.mode === 'managed');

    // Re-check external_run, live state & control fence right after closing agent
    const afterCloseObs = await readCurrentSession(store.get(chatId));
    const {current: afterCloseChat} = checkRotation(afterCloseObs, recovery);
    assertControlStateUnchanged(chat, initialObs, afterCloseChat, afterCloseObs, closedOwnAgent);
    const postCloseRevision = afterCloseObs.controlRevision;

    const now = new Date().toISOString();
    const sharedWith = findOtherChatsSharingSession(store, cfg, chatId, oldEngine, effectiveProfile, oldNativeId);
    const archiveRoot = rotatedSessionArchiveRoot(cfg);

    let archiveInfo: Awaited<ReturnType<typeof archiveNativeFileVerified>> | null = null;
    let sealPlans: VerifiedArchiveSealPlan[] = [];
    let fileRetainedReason: string | undefined;

    if (recovery) {
      fileRetainedReason = 'native_file_absent';
    } else if (oldEngine === 'gemini') {
      fileRetainedReason = 'gemini_managed_storage';
    } else if (fileProbe.missing || !fileProbe.filePath) {
      fileRetainedReason = 'native_file_absent';
    } else if (sharedWith.length > 0) {
      fileRetainedReason = 'shared_with_other_conversation';
    } else if (!removeRequested) {
      fileRetainedReason = 'remove_not_requested';
    } else {
      // G159-R2-16: Preflight canonical coverage & archive identity BEFORE copying/compressing to archive storage
      const preflightSeal = await prepareCanonicalSealPlans(
        store,
        oldEngine,
        effectiveProfile,
        oldNativeId,
        fileProbe.compressed ? null : fileProbe.fileBytes,
      );
      if (!preflightSeal.ok) {
        throw httpError(preflightSeal.reason, 409);
      }

      archiveInfo = await archiveNativeFileVerified({
        sourcePath: fileProbe.filePath,
        compressed: fileProbe.compressed,
        archiveRoot,
        engine: oldEngine,
        profile: effectiveProfile,
        chatId,
        project: chat.project,
        entity: chat.entity,
        nativeId: oldNativeId,
        rotatedAt: now,
        reason: reasonText,
      });
      createdArchiveArtifacts.push(archiveInfo.archiveFile, archiveInfo.archiveFile + '.meta.json');

      // G159-C01 & G159-C02: Re-verify canonical coverage with exact logicalBytes and compute verified archive SHA-256
      const sealPrep = await prepareCanonicalSealPlans(
        store,
        oldEngine,
        effectiveProfile,
        oldNativeId,
        archiveInfo.logicalBytes,
      );
      if (!sealPrep.ok) {
        throw httpError(sealPrep.reason, 409);
      }
      sealPlans = sealPrep.plans;
    }

    // Archive direct Codex subagents of this rotated session before DB commit if removing file
    const archivedSubagents: Array<{id: string; profile: string; file: string; bytes: number; stamp: string}> = [];
    if (oldEngine === 'codex' && archiveInfo && pruneSubagentsRequested) {
      const subFiles = findDirectCodexSubagentFiles(cfg, store, chatId, effectiveProfile, oldNativeId);
      for (const sf of subFiles) {
        try {
          const saInfo = await archiveNativeFileVerified({
            sourcePath: sf.file,
            compressed: false,
            archiveRoot: path.join(archiveRoot, 'subagents'),
            engine: oldEngine,
            profile: effectiveProfile,
            chatId,
            project: chat.project,
            entity: chat.entity,
            nativeId: sf.id,
            rotatedAt: now,
            reason: 'rotated_session_subagent',
          });
          createdArchiveArtifacts.push(saInfo.archiveFile, saInfo.archiveFile + '.meta.json');
          archivedSubagents.push({
            id: sf.id,
            profile: sf.profile,
            file: sf.file,
            bytes: saInfo.sourceBytes,
            stamp: saInfo.sourceStamp,
          });
        } catch {
          // Non-fatal: preserve subagent if it changed or failed to archive
        }
      }
    }

    const spec = entitySpec(chat);
    const canonicalSource = extractCanonicalBindingRef(chat, oldEngine, cfg);
    const charterProfiles = [...new Set([oldProfile, effectiveProfile,
      ...(canonicalSource?.sessionId === oldNativeId.toLowerCase() ? [canonicalSource.profile] : [])])];
    // G160: Released/retired chats never claim charter ownership and never modify entity charters.
    const ownsCharterBefore =
      !chat.released &&
      !!spec?.charter &&
      fs.existsSync(spec.charter) &&
      charterMatchesRotatedSession(spec.charter, oldEngine, charterProfiles, oldNativeId).matched;

    const nextCanonicalBinding =
      spec && chat.entity && ownsCharterBefore
        ? bindingToken(
            {
              ...spec,
              engines: {
                ...spec.engines,
                [oldEngine]: {...spec.engines[oldEngine], sessionId: ''},
              },
            },
            oldEngine,
          )
        : clearRotatedCanonicalBinding(chat.canonicalBinding, oldNativeId, charterProfiles);

    const dividerId = randomUUID();
    const shortOld = oldNativeId.slice(0, 8);
    const sizeNote = archiveInfo ? ` (${formatBytes(archiveInfo.sourceBytes)} archived)` : '';
    const dividerText = chat.released
      ? `Archived session ${oldEngine} · ${oldProfile} (${shortOld}${sizeNote}) detached and preserved in Cohavero history; all previous messages remain available.`
      : `Started a fresh ${oldEngine} · ${oldProfile} session. Previous session ${shortOld}${sizeNote} is preserved in Cohavero history; all previous messages remain available.`;

    // G159-R2-04: Final external_run + control-state + controlRevision check immediately before SQLite write transaction!
    const preTxObs = await readCurrentSession(store.get(chatId));
    const {current: preTxChat} = checkRotation(preTxObs, recovery);
    assertControlStateUnchanged(chat, initialObs, preTxChat, preTxObs, closedOwnAgent);
    if (postCloseRevision && preTxObs?.controlRevision && preTxObs.controlRevision !== postCloseRevision) {
      throw httpError('Chat control state changed before committing rotation; please retry.', 409);
    }
    if (
      request.expectedRevision &&
      initialObs?.ownership?.mode === afterCloseObs?.ownership?.mode &&
      preTxObs?.controlRevision !== request.expectedRevision
    ) {
      throw httpError('Chat control revision changed before committing rotation; refresh and retry.', 409);
    }

    let updated!: Conversation;
    let shouldDeleteAfterCommit = false;
    let approvedSubagentsToDelete: Array<{id: string; profile: string; file: string; bytes: number; stamp: string}> = [];

    store.transaction(() => {
      assertNoHygieneBarrier?.({engine: oldEngine, profile: effectiveProfile, sessionId: oldNativeId});
      const {current: fresh} = checkRotation(preTxObs, recovery);
      if (
        JSON.stringify(fresh.ownerStop ?? null) !== JSON.stringify(chat.ownerStop ?? null) ||
        (fresh.canonicalBinding ?? null) !== (chat.canonicalBinding ?? null) ||
        JSON.stringify(fresh.agentLaneBinding ?? null) !== JSON.stringify(chat.agentLaneBinding ?? null) ||
        Boolean(fresh.released) !== Boolean(chat.released) ||
        Boolean(fresh.autoContinue) !== Boolean(chat.autoContinue) ||
        (fresh.activeTaskId ?? null) !== (chat.activeTaskId ?? null)
      ) {
        throw httpError('Chat control state changed before writing rotation; please retry.', 409);
      }

      // G159-C07 & G159-R2-11: Capture EVERY confirmed canonical history source (including profile_switched
      // superseded predecessors and nativeHistoryProfiles/effectiveProfile) via shared resolver BEFORE clearing!
      const preservedSources = resolveConfirmedNativeHistoryRefs(store, {
        engine: oldEngine,
        profile: oldProfile,
        nativeId: oldNativeId,
        nativeHistoryProfiles: [...new Set([effectiveProfile, ...(fresh.nativeHistoryProfiles || [])])],
        hostId: (fresh as any).hostId,
        executionHostId: fresh.executionHostId,
      }).refs;

      const txShared = findOtherChatsSharingSession(store, cfg, chatId, oldEngine, effectiveProfile, oldNativeId);
      if (archiveInfo && txShared.length === 0) {
        shouldDeleteAfterCommit = true;
        applyCanonicalSealInTransaction(
          store,
          oldEngine,
          effectiveProfile,
          oldNativeId,
          now,
          {
            archiveFile: archiveInfo.archiveFile,
            rawSha256: archiveInfo.rawSha256,
            logicalBytes: archiveInfo.logicalBytes,
          },
          sealPlans,
        );
        // G159-C06 & G159-R2-12: Re-verify every subagent under the SAME transaction before approving deletion!
        approvedSubagentsToDelete = archivedSubagents.filter(
          (sf) => !isSubagentReferencedElsewhere(store, cfg, chatId, oldEngine, sf.profile, sf.id),
        );
      } else if (archiveInfo && txShared.length > 0) {
        fileRetainedReason = 'shared_with_other_conversation';
      }

      const rotatedRecord: RotatedNativeSession = {
        engine: oldEngine,
        profile: effectiveProfile,
        nativeId: oldNativeId,
        rotatedAt: now,
        ...(archiveInfo
          ? {
              archiveFile: archiveInfo.archiveFile,
              sourceBytes: archiveInfo.sourceBytes,
              logicalBytes: archiveInfo.logicalBytes,
              sha256: archiveInfo.rawSha256,
              containerSha256: archiveInfo.containerSha256,
            }
          : {}),
        fileRemoved: false,
        ...(preservedSources.length ? {preservedSources} : {}),
      };

      const nextSavedByEngine = {...(fresh.savedSessionsByEngine || {})};
      const savedForEngine = nextSavedByEngine[oldEngine];
      if (
        savedForEngine &&
        (savedForEngine.profile === oldProfile || savedForEngine.profile === effectiveProfile) &&
        savedForEngine.nativeId?.toLowerCase() === oldNativeId.toLowerCase()
      ) {
        delete nextSavedByEngine[oldEngine];
      }

      const prevRotated = Array.isArray(fresh.rotatedNativeSessions) ? fresh.rotatedNativeSessions : [];
      const prevHistory = Array.isArray(fresh.engineHistory) ? fresh.engineHistory : [];

      updated = store.update(chatId, {
        nativeId: null,
        nativePath: null,
        nativeHistoryProfiles: undefined,
        newNative: fresh.released ? Boolean(fresh.newNative) : true,
        canonicalBinding: nextCanonicalBinding,
        executionBinding: undefined,
        currentExecution: null,
        executionSettings: null,
        laneStartReceipt: undefined,
        profileBinding: undefined,
        geminiCatalog: undefined,
        geminiModelSelection: null,
        savedSessionsByEngine: nextSavedByEngine,
        rotatedNativeSessions: [...prevRotated, rotatedRecord],
        engineHistory: [
          ...prevHistory,
          {
            engine: oldEngine,
            profile: effectiveProfile,
            model: oldModel,
            nativeId: oldNativeId,
            switchedAt: now,
            archivedReason: 'owner_rotate_session',
          },
        ],
        status:
          fresh.released || fresh.status === 'waiting_owner' || fresh.status === 'paused_by_owner'
            ? fresh.status
            : fresh.ownerStop?.stopped
              ? 'paused_by_owner'
              : 'idle',
        released: fresh.released,
        error: fresh.status === 'waiting_owner' ? fresh.error : null,
        retryAt: null,
      });

      store.enqueue(chatId, dividerId, dividerText, [], {
        role: 'system',
        sender: 'Session rotation',
      });
      store.patchMessage(dividerId, {
        status: 'completed',
        completionPending: false,
        sessionRotation: {
          engine: oldEngine,
          profile: effectiveProfile,
          oldNativeId,
          rotatedAt: now,
          archiveFile: archiveInfo?.archiveFile ?? null,
          sourceBytes: archiveInfo?.sourceBytes ?? null,
          fileRemoved: false,
          charterUpdated: false,
        },
      });
      store.event(chatId, 'owner_rotate_session', `Rotated native ${oldEngine} session (${shortOld} -> new)`, {
        engine: oldEngine,
        profile: effectiveProfile,
        oldNativeId,
        archiveFile: archiveInfo?.archiveFile ?? null,
        sourceBytes: archiveInfo?.sourceBytes ?? null,
        logicalBytes: archiveInfo?.logicalBytes ?? null,
        reason: reasonText,
      });
      onCommitInTransaction?.({queuedInputsPending: store.pendingInputMetadata(chatId, true).some(m => m.status === 'queued')});
    });
    committed = true;

    // Post-commit: remove verified archived native file(s) from local storage
    let fileRemoved = false;
    let fileRemoveError: string | undefined;
    if (shouldDeleteAfterCommit && archiveInfo && fileProbe.filePath) {
      const recheckShared = findOtherChatsSharingSession(store, cfg, chatId, oldEngine, effectiveProfile, oldNativeId);
      if (recheckShared.length > 0) {
        fileRetainedReason = 'shared_with_other_conversation';
      } else {
        try {
          const curStat = fs.lstatSync(fileProbe.filePath, {bigint: true});
          if (fileStamp(curStat) !== archiveInfo.sourceStamp) {
            fileRetainedReason = 'source_changed_after_archive';
          } else {
            fs.unlinkSync(fileProbe.filePath);
            fileRemoved = true;
          }
        } catch (err: any) {
          fileRemoveError = err?.message || String(err);
        }
      }
    }

    let prunedSubagents = 0;
    let prunedSubagentBytes = 0;
    if (fileRemoved && approvedSubagentsToDelete.length > 0) {
      for (const sf of approvedSubagentsToDelete) {
        if (isSubagentReferencedElsewhere(store, cfg, chatId, oldEngine, sf.profile, sf.id)) continue;
        try {
          const stNow = fs.lstatSync(sf.file, {bigint: true});
          if (fileStamp(stNow) === sf.stamp) {
            fs.unlinkSync(sf.file);
            prunedSubagents++;
            prunedSubagentBytes += sf.bytes;
          }
        } catch {}
      }
    }

    // G159-C05 & G160: Conditionally clear <engine>_session_id in charter ONLY for active (non-released) chats
    // when charter STILL binds the rotated pair!
    let charterUpdated = false;
    const match = !chat.released && spec?.charter
      ? charterMatchesRotatedSession(spec.charter, oldEngine, charterProfiles, oldNativeId) : undefined;
    if (spec?.charter && match?.matched) {
      try {
        updateCharterFrontmatter(spec.charter, {
          [`${oldEngine}_session_id`]: '',
          ...(match.clearLegacyKey ? {session_id: ''} : {}),
        });
        charterUpdated = true;
      } catch {
        charterUpdated = false;
      }
    }

    if (fileRemoved || charterUpdated) {
      const latest = store.get(chatId);
      const nextRotList = (latest.rotatedNativeSessions || []).map((entry) =>
        entry.nativeId === oldNativeId && entry.rotatedAt === now ? {...entry, fileRemoved} : entry,
      );
      updated = store.update(chatId, {rotatedNativeSessions: nextRotList});
      store.patchMessage(dividerId, {
        sessionRotation: {
          engine: oldEngine,
          profile: effectiveProfile,
          oldNativeId,
          rotatedAt: now,
          archiveFile: archiveInfo?.archiveFile ?? null,
          sourceBytes: archiveInfo?.sourceBytes ?? null,
          fileRemoved,
          charterUpdated,
        },
      });
      if (charterUpdated) {
        try {
          refreshCatalog();
        } catch {}
      }
    }

    const currentSession = await readCurrentSession(updated);
    return {
      ok: true,
      queuedInputsPending: store.pendingInputMetadata(chatId, true).some((m) => m.status === 'queued'),
      rotated: {
        engine: oldEngine,
        profile: oldProfile,
        effectiveProfile,
        oldNativeId,
        rotatedAt: now,
        archiveFile: archiveInfo?.archiveFile ?? null,
        sourceBytes: archiveInfo?.sourceBytes ?? fileProbe.fileBytes,
        logicalBytes: archiveInfo?.logicalBytes ?? (fileProbe.compressed ? null : fileProbe.fileBytes),
        rawSha256: archiveInfo?.rawSha256 ?? null,
        containerSha256: archiveInfo?.containerSha256 ?? null,
        fileRemoved,
        ...(fileRetainedReason ? {fileRetainedReason} : {}),
        ...(fileRemoveError ? {fileRemoveError} : {}),
        prunedSubagents,
        prunedSubagentBytes,
        charterUpdated,
      },
      conversation: updated,
      currentSession,
    };
  } catch (err) {
    // G159-R2-16: Clean up any archive files created during this rejected pre-commit attempt
    if (!committed && createdArchiveArtifacts.length > 0) {
      for (const artifactPath of createdArchiveArtifacts) {
        try {
          if (fs.existsSync(artifactPath)) fs.unlinkSync(artifactPath);
        } catch {}
      }
    }
    throw err;
  } finally {
    inFlightRotations.delete(chatId);
  }
}
