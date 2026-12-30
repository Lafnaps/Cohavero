/**
 * Direct, history-preserving engine switch for Cohavero web chats.
 * Preserves the entire web conversation history, snapshots per-engine sessions
 * into conversation.savedSessionsByEngine for instant return, updates charter
 * frontmatter atomically for named entities, and appends a clear system divider.
 */
import fs from 'node:fs';
import type {Config} from './config.ts';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {Store} from './store.ts';
import {allActiveDispatches} from './task-disposition.ts';
import {parseWorkRow, type RawWorkRow} from './workflow/work-row.ts';
import type {Conversation, Engine, EntitySpec, Profile, SavedEngineSession} from './types.ts';
import type {CurrentSessionObservation} from './current-session.ts';
import type {LiveLaneCatalog} from './live-model-catalog.ts';
import type {ActiveSidecarAuditSummary} from './sidecar-audit-schema.ts';
import {bindingToken, header as readCharterHeader, profiles as discoverProfiles} from './catalog.ts';
import {updateCharterFrontmatter} from './entity-session.ts';
import {profileCanAttempt, resolveGeminiProfileById} from './gemini-profiles.ts';
import {
  confirmedMissing, probeSavedNativeSessionSync, recheckVerifiedReceiptSync, unavailableProfileReason,
  verifyConversationOutgoingHistoryAsync, verifyConversationOutgoingHistorySync,
  verifySavedNativeSessionAsync, verifySavedNativeSessionSync,
  type NativeSessionCheck, type SavedSessionUnavailableReason,
} from './native-session-verify.ts';

export {verifySavedNativeSessionSync as verifySavedNativeSessionOnDisk};
export type SwitchEngineSessionMode = 'fresh' | 'resume_saved';

export interface SwitchEngineRequest {
  operationId?: string;
  targetEngine: Engine;
  targetProfile: string;
  targetModel: string;
  targetEffort?: string;
  preserveSessionMode?: SwitchEngineSessionMode;
  expectedSavedSessionId?: string;
}

export interface SwitchEngineOptionProfile {
  id: string;
  model: string;
  effort: string;
  available: boolean;
  local?: boolean;
  hasSavedSession: boolean;
  savedSessionId?: string;
  missingSavedSessionId?: string;
  savedSessionUnavailableReason?: SavedSessionUnavailableReason;
}

export interface SwitchEngineOptionsView {
  allowed: boolean;
  reason?: string;
  controlRevision: string;
  current: {
    engine: Engine;
    profile: string;
    model: string;
    effort: string;
    nativeId: string | null;
    hasCharter: boolean;
  };
  options: Array<{
    engine: Engine;
    label: string;
    profiles: SwitchEngineOptionProfile[];
  }>;
}

export interface SwitchEngineResult {
  ok: true;
  duplicate: boolean;
  stage: 'switched';
  queuedInputsPending?: boolean;
  switched: {
    from: {engine: Engine; profile: string; model: string; nativeId: string | null};
    to: {
      engine: Engine;
      profile: string;
      model: string;
      effort?: string;
      requestedModel?: string;
      nativeId: string | null;
    };
    charterUpdated: boolean;
  };
  conversation: Conversation;
  currentSession: CurrentSessionObservation;
}

const VALID_ENGINES: readonly Engine[] = ['codex', 'gemini', 'claude'];
const ENGINE_LABELS: Record<Engine, string> = {
  codex: 'Codex (OpenAI)',
  gemini: 'Gemini (Google)',
  claude: 'Claude (Anthropic)',
};

const inFlightSwitches = new Set<string>();

const GEMINI_EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh)$/i;
const GEMINI_FAMILY_SUFFIX_RE = /^(gemini-\d+(?:\.\d+)?-[a-z0-9-]+)-(low|medium|high|xhigh)$/i;

/**
 * Normalizes and validates a Gemini target model + effort for switch-engine.
 * Because switch-engine clears `geminiModelSelection = null`, GeminiAgent.configure()
 * applies `model` and `thought_level` through ACP `configOptions`, which only accept
 * base model IDs (e.g. `gemini-4-neon` + `xhigh`), never effort-suffixed CLI variants
 * like `gemini-4-neon-xhigh`.
 */
export function resolveGeminiSwitchModelAndEffort(params: {
  rawModel: string;
  rawEffort?: string;
  profileEffort?: string;
  targetProfile: string;
  catalog?: Pick<LiveLaneCatalog, 'source' | 'models'> | null;
}): {model: string; effort: string; requestedModel?: string} {
  const rawModel = params.rawModel.trim();
  const explicitEffort = typeof params.rawEffort === 'string' ? params.rawEffort.trim() : undefined;
  const profileEffort = typeof params.profileEffort === 'string' ? params.profileEffort.trim() : '';
  const catalog = params.catalog;
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const hasLiveCatalog = !!catalog && catalog.source !== 'fallback' && models.length > 0;

  if (models.length > 0) {
    const exact = models.find((m) => m.id === rawModel);
    if (exact) {
      if (exact.efforts.length === 0) {
        return {model: exact.id, effort: ''};
      }
      if (explicitEffort) {
        if (exact.efforts.includes(explicitEffort)) {
          return {model: exact.id, effort: explicitEffort};
        }
        if (hasLiveCatalog) {
          throw httpError(
            `Reasoning effort "${explicitEffort}" is not supported by model ${exact.id} (available: ${exact.efforts.join(', ')}).`,
            400,
          );
        }
      }
      const fallbackEffort =
        (profileEffort && exact.efforts.includes(profileEffort) ? profileEffort : '') ||
        (exact.defaultEffort && exact.efforts.includes(exact.defaultEffort) ? exact.defaultEffort : '') ||
        exact.efforts[0];
      return {model: exact.id, effort: fallbackEffort};
    }

    const suffixMatch = GEMINI_EFFORT_SUFFIX_RE.exec(rawModel);
    if (suffixMatch) {
      const baseId = suffixMatch[1];
      const suffixEffort = suffixMatch[2].toLowerCase();
      const baseEntry = models.find((m) => m.id === baseId);
      if (baseEntry && baseEntry.efforts.includes(suffixEffort)) {
        return {
          model: baseEntry.id,
          effort: suffixEffort,
          requestedModel: rawModel,
        };
      }
      if (baseEntry && hasLiveCatalog) {
        const hint =
          baseEntry.efforts.length > 0
            ? ` (available efforts for ${baseEntry.id}: ${baseEntry.efforts.join(', ')})`
            : '';
        throw httpError(
          `Model "${rawModel}" is not supported in the Gemini catalog for profile ${params.targetProfile}${hint}.`,
          400,
        );
      }
    }

    if (hasLiveCatalog) {
      throw httpError(
        `Model "${rawModel}" was not found in the Gemini catalog for profile ${params.targetProfile}. Choose an available base model.`,
        400,
      );
    }
  }

  // Fallback without a live catalog: still normalize effort-suffixed Gemini family variants
  // (e.g. `gemini-4-neon-xhigh` -> `gemini-4-neon` + `xhigh`) while preserving single-preset
  // non-gemini IDs such as `gpt-oss-120b-medium`.
  const familyMatch = GEMINI_FAMILY_SUFFIX_RE.exec(rawModel);
  if (familyMatch) {
    return {
      model: familyMatch[1],
      effort: familyMatch[2].toLowerCase(),
      requestedModel: rawModel,
    };
  }

  const fallbackEffort =
    explicitEffort !== undefined
      ? explicitEffort
      : profileEffort || 'medium';
  return {model: rawModel, effort: fallbackEffort};
}

function httpError(message: string, status: number) {
  return Object.assign(Error(message), {status, notAccepted: true});
}

export class SavedSessionChangedError extends Error {
  readonly status = 409;
  readonly notAccepted = true;
  readonly code = 'SAVED_SESSION_CHANGED';

  constructor() {
    super('Saved target session changed since options were loaded; refresh options and retry.');
  }
}

export class SavedSessionUnavailableError extends Error {
  readonly status = 409;
  readonly notAccepted = true;
  readonly code = 'SAVED_SESSION_UNAVAILABLE';
  readonly reason: SavedSessionUnavailableReason;

  constructor(reason: SavedSessionUnavailableReason, detail: string) {
    super(reason === 'archived' ? `${detail} Restore it in Codex or switch with a new session.`
      : `${detail} Switch with a new session instead.`);
    this.reason = reason;
  }
}

function resolveSavedSessionId(
  chat: Conversation,
  spec: EntitySpec | undefined,
  engine: Engine,
  profileId: string,
): string | null {
  const saved = chat.savedSessionsByEngine?.[engine];
  if (saved?.nativeId && saved.profile === profileId) {
    return saved.nativeId;
  }
  const charterEntry = spec?.engines?.[engine];
  if (charterEntry?.sessionId && charterEntry.profile === profileId) {
    return charterEntry.sessionId;
  }
  return null;
}

function profileAvailable(p: Profile): boolean {
  if (p.engine === 'gemini') return profileCanAttempt(p);
  return !!p.hasLogin || !!p.local;
}

/** Discover local profiles independently when a bad Gemini entry breaks the combined catalog. */
export function switchProfiles(cfg: Config, read?: () => Profile[]): Profile[] {
  try { return read ? read() : discoverProfiles(cfg); } catch {}
  let result: Profile[] = [];
  try { result = discoverProfiles({...cfg, geminiProfiles: []}); } catch {}
  for (const entry of cfg.geminiProfiles || []) {
    try {
      const resolved = resolveGeminiProfileById(cfg, entry.id);
      if (resolved.ok) result.push({engine: 'gemini', id: entry.id, path: resolved.binding.path,
        geminiAppDataDir: resolved.binding.appDataDir, model: entry.model, effort: entry.effort,
        hasLogin: false, authStatus: 'unknown', provider: 'gemini'});
    } catch {}
  }
  return result;
}

function unstartedWork(store: Store, chatId: string, id: string, workId: string): boolean {
  try {
    return !!store.db.prepare(`
      SELECT 1 FROM workspace_work w JOIN workspace_attempts a ON a.work_id=w.id
      WHERE w.id=? AND w.status='dispatched' AND json_extract(w.data,'$.id')=w.id
        AND json_extract(w.data,'$.conversationId')=? AND json_extract(w.data,'$.messageId')=?
        AND a.id=? AND json_extract(a.data,'$.id')=a.id AND json_extract(a.data,'$.workId')=w.id
        AND json_extract(a.data,'$.conversationId')=? AND json_extract(a.data,'$.status')='queued'
        AND json_extract(a.data,'$.startedAt') IS NULL AND json_extract(a.data,'$.finishedAt') IS NULL
        AND json_extract(a.data,'$.nativeTurnId') IS NULL
        AND NOT EXISTS (SELECT 1 FROM workspace_attempts other WHERE other.work_id=w.id AND other.id<>a.id
          AND json_extract(other.data,'$.status') IN ('running','sending','uncertain'))
    `).get(workId, chatId, id, id, chatId);
  } catch {
    // Missing work tables or unreadable receipts cannot establish an unstarted attempt.
    return false;
  }
}

function ownerTaskDispatches(store: Store, chatId: string, taskId?: string) {
  if (!taskId) return;
  try {
    const row = store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(taskId) as RawWorkRow | undefined;
    if (!row) return;
    const work = parseWorkRow(row);
    if (work.origin !== 'chat' || work.conversationId !== chatId) return;
    return {
      revoked: work.continuationAuth?.revokedAt !== undefined,
      dispatches: allActiveDispatches(work.taskDisposition),
    };
  } catch {
    // An unreadable disposition cannot establish that delivery has settled.
    return null;
  }
}

/** Both binding changes require a queue of strictly unstarted inputs. */
export function unstartedSessionQueueSize(store: Store, chat: Conversation): number | null {
  if (store.anyPendingControlMetadata(chat.id) || chat.executionBinding?.pendingInputId ||
      chat.currentExecution?.phase === 'running') return null;
  const task = ownerTaskDispatches(store, chat.id, chat.activeTaskId);
  if (task === null || task?.dispatches.some(d => d.state === 'sending' || d.state === 'unknown')) return null;
  const active = store.db.prepare(`
    SELECT 1 FROM (
      SELECT data FROM message_journal WHERE conversation_id=?
      UNION ALL SELECT data_json FROM message_streaming_drafts WHERE conversation_id=?
    ) WHERE json_extract(data,'$.role') IS NOT 'assistant'
      AND json_extract(data,'$.status') IN ('running','sending','accepted','steering','steered','steer_uncertain','uncertain')
    LIMIT 1
  `).get(chat.id, chat.id);
  if (active) return null;
  const inputs = store.pendingInputMetadata(chat.id, true);
  let queuedCount = 0;
  for (const meta of inputs) {
    const m = store.message(meta.id);
    if (!m || m.conversationId !== chat.id || m.status !== 'queued' || m.nativeTurnId != null ||
        m.turnIdentity || m.completionPending === true || chat.currentExecution?.inputId === m.id) return null;
    if (m.workId && !unstartedWork(store, chat.id, m.id, m.workId)) return null;
    const dispatch = m.taskDispatch;
    if (dispatch) {
      if (dispatch.state !== 'queued' || dispatch.nativeTurnId || dispatch.nativeStartConfirmed) return null;
      const taskId = dispatch.taskId || m.taskId;
      const work = taskId === chat.activeTaskId ? task : ownerTaskDispatches(store, chat.id, taskId);
      if (work === null) return null;
      const receipt = work?.dispatches.find(d => d.id === m.id);
      if (receipt?.state === 'sending' || receipt?.state === 'unknown') return null;
      // Recovery keeps the original journal receipt after revoking its authority.
      if (work?.revoked || receipt?.state === 'cancelled') continue;
    }
    queuedCount++;
  }
  return queuedCount;
}

export function sessionExternalOrUnknown(obs?: CurrentSessionObservation | null): boolean {
  return obs?.execution?.kind === 'external_run' || obs?.execution?.kind === 'unknown' || obs?.ownership?.mode === 'unknown';
}

function assertSessionNotExternalOrUnknown(obs: CurrentSessionObservation | undefined, label: string) {
  if (!sessionExternalOrUnknown(obs)) return;
  throw httpError(obs?.execution?.kind === 'external_run'
    ? `${label} is open in an external terminal. Close it before switching engines.`
    : `Could not verify ownership of the ${label.toLowerCase()}. Engine switch held.`, 409);
}

function switchBlockReason(params: {
  chat: Conversation;
  busy: boolean;
  session?: CurrentSessionObservation | null;
  activeAudit?: ActiveSidecarAuditSummary | null;
  queuedCount: number | null;
  outgoing?: NativeSessionCheck;
}): string | undefined {
  const {chat, busy, session, activeAudit, queuedCount, outgoing} = params;
  if (chat.released) return 'Engine switching is only available on an active chat.';
  if (chat.executionHostId) return 'Remote LAN chats are deprecated.';
  if (sessionExternalOrUnknown(session)) {
    if (session?.execution?.kind === 'external_run') return 'Close the external terminal before switching engines.';
    return session?.execution?.reason || 'Could not verify executor state. Engine switch held.';
  }
  if (busy || chat.status === 'running' || chat.status === 'reconciling' || chat.currentExecution?.phase === 'running') {
    return 'Wait for the current turn to finish before switching engines.';
  }
  const effectiveAudit = activeAudit ?? chat.activeAudit ?? null;
  if (effectiveAudit && (effectiveAudit.status === 'running' || effectiveAudit.status === 'stopping')) {
    return 'Wait for the audit to finish before switching engines.';
  }
  if (queuedCount === 0) return undefined;
  if (queuedCount !== null && chat.status === 'failed' && chat.nativeId && confirmedMissing(outgoing)) return undefined;
  return 'Chat has unsettled queued messages. Wait for them to finish or clear the queue.';
}

interface OptionsParams {
  store: Store;
  cfg?: Config;
  chat: Conversation;
  session: CurrentSessionObservation;
  busy: boolean;
  spec: EntitySpec | undefined;
  profiles: Profile[];
  isProjectStopped?: (c: any) => boolean;
  activeAudit?: ActiveSidecarAuditSummary | null;
}

function optionsView(params: OptionsParams, checks: Map<Profile, NativeSessionCheck>, outgoing?: NativeSessionCheck): SwitchEngineOptionsView {
  const {store, chat, session, spec, profiles} = params;
  const reason = switchBlockReason({...params, queuedCount: unstartedSessionQueueSize(store, chat), outgoing});
  const options = VALID_ENGINES.map((engine) => ({
    engine,
    label: ENGINE_LABELS[engine],
    profiles: profiles
      .filter((p) => p.engine === engine)
      .map((p) => {
        const savedId = resolveSavedSessionId(chat, spec, engine, p.id);
        const check = checks.get(p);
        return {
          id: p.id,
          model: p.model || '',
          effort: p.effort || 'medium',
          available: profileAvailable(p),
          local: !!p.local,
          hasSavedSession: check?.available === true,
          ...(savedId && check?.available ? {savedSessionId: savedId} : {}),
          ...(savedId && check && !check.available
            ? {missingSavedSessionId: savedId, savedSessionUnavailableReason: check.reason}
            : {}),
        };
      }),
  }));

  return {
    allowed: !reason,
    ...(reason ? {reason} : {}),
    controlRevision: session.controlRevision,
    current: {
      engine: chat.engine,
      profile: chat.profile,
      model: chat.model || '',
      effort: chat.effort || 'medium',
      nativeId: chat.nativeId || null,
      hasCharter: !!(spec?.charter && fs.existsSync(spec.charter)),
    },
    options,
  };
}

export function inspectSwitchEngineOptions(params: OptionsParams): SwitchEngineOptionsView {
  const {chat, spec, profiles, cfg} = params;
  const checks = new Map<Profile, NativeSessionCheck>();
  for (const p of profiles) {
    const id = resolveSavedSessionId(chat, spec, p.engine, p.id);
    if (id) checks.set(p, verifySavedNativeSessionSync(p, id, cfg));
  }
  return optionsView(params, checks, chat.nativeId ? verifyConversationOutgoingHistorySync(chat, cfg, profiles) : undefined);
}

export async function inspectSwitchEngineOptionsAsync(params: OptionsParams): Promise<SwitchEngineOptionsView> {
  const {chat, spec, profiles, cfg} = params;
  const checks = new Map<Profile, NativeSessionCheck>();
  for (const p of profiles) {
    const id = resolveSavedSessionId(chat, spec, p.engine, p.id);
    if (id) checks.set(p, await verifySavedNativeSessionAsync(p, id, cfg));
  }
  return optionsView(params, checks, chat.nativeId ? await verifyConversationOutgoingHistoryAsync(chat, cfg, profiles) : undefined);
}

function charterBinding(header: Record<string, string>, engine: Engine, includeFilter = false) {
  const legacy = (header.engine || 'claude') === engine;
  const read = (key: string) => header[engine + '_' + key] ?? (legacy ? header[key] : '') ?? '';
  return {sessionId: read('session_id'), profile: read('home_profile'), model: read('model'),
    ...(includeFilter ? {filter: read('profile_filter')} : {})};
}

function charterSnapshot(spec: EntitySpec | undefined, target: Engine, outgoing: Engine) {
  if (!spec?.charter || !fs.existsSync(spec.charter)) return;
  const header = readCharterHeader(spec.charter);
  return {charter: spec.charter, lastEngine: header.last_engine, workdir: header.workdir,
    target: charterBinding(header, target, true), outgoing: charterBinding(header, outgoing)};
}

type CharterSnapshot = ReturnType<typeof charterSnapshot>;
function sameCharterBindings(a: CharterSnapshot, b: CharterSnapshot): boolean {
  return isDeepStrictEqual(a, b);
}

function requireVerified(check: NativeSessionCheck) {
  if (!check.available) throw new SavedSessionUnavailableError(check.reason, check.detail);
  return check.receipt;
}

export async function executeSwitchEngine(params: {
  store: Store;
  cfg?: Config;
  chatId: string;
  request: Partial<SwitchEngineRequest>;
  isBusy: (chatId: string) => boolean;
  entitySpec: (chat: Conversation) => EntitySpec | undefined;
  allProfiles: () => Profile[];
  readCurrentSession: (chat: Conversation) => Promise<CurrentSessionObservation>;
  readTargetSession?: (target: {engine: Engine; profile: string; nativeId: string}) => Promise<CurrentSessionObservation>;
  onCommitInTransaction?: (ctx: {queuedInputsPending: boolean}) => void;
  closeIdleAgent: (chatId: string) => Promise<void>;
  refreshCatalog: () => void;
  readTargetModelCatalog?: (
    engine: Engine,
    profileId: string,
  ) => Promise<Pick<LiveLaneCatalog, 'source' | 'models'> | null>;
  startHandoffTurn?: (chatId: string) => void;
  isProjectStopped?: (c: any) => boolean;
  activeAudit?: (chatId: string) => ActiveSidecarAuditSummary | null;
  assertNoHygieneBarrier?: (target?: {engine?: Engine; profile?: string; sessionId?: string | null}) => void;
}): Promise<SwitchEngineResult> {
  const {
    store,
    cfg,
    chatId,
    request,
    isBusy,
    entitySpec,
    allProfiles,
    readCurrentSession,
    readTargetSession,
    onCommitInTransaction,
    closeIdleAgent,
    refreshCatalog,
    readTargetModelCatalog,
    activeAudit,
    assertNoHygieneBarrier,
  } = params;

  if (inFlightSwitches.has(chatId)) {
    throw httpError('Engine switch is already in progress for this chat.', 409);
  }
  inFlightSwitches.add(chatId);
  try {
    const chat = store.get(chatId);
    const initialSession = await readCurrentSession(chat);
    const profiles = allProfiles();
    const initialQueuedCount = unstartedSessionQueueSize(store, chat);
    const isRecovery = Boolean(initialQueuedCount);
    const initialOutgoing = chat.nativeId ? await verifyConversationOutgoingHistoryAsync(chat, cfg, profiles) : undefined;
    function assertSwitchAllowed(current: Conversation, session: CurrentSessionObservation, queuedCount: number | null,
      outgoing?: NativeSessionCheck) {
      const reason = switchBlockReason({chat: current, session, queuedCount, outgoing,
        busy: isBusy(chatId), activeAudit: activeAudit?.(chatId)});
      if (reason) throw httpError(reason, 409);
      if (current.engine !== chat.engine || current.profile !== chat.profile || current.nativeId !== chat.nativeId ||
          Boolean(queuedCount) !== isRecovery || current.canonicalBinding !== chat.canonicalBinding) {
        throw httpError('Chat session or queue changed during the engine switch. Please retry.', 409);
      }
    }
    assertSwitchAllowed(chat, initialSession, initialQueuedCount, initialOutgoing);

    const targetEngine = request.targetEngine;
    if (!targetEngine || !VALID_ENGINES.includes(targetEngine)) {
      throw httpError('Specify a valid target engine (codex, gemini, or claude).', 400);
    }
    const targetProfile = typeof request.targetProfile === 'string' ? request.targetProfile.trim() : '';
    const spec = entitySpec(chat);
    const preserveMode: SwitchEngineSessionMode =
      request.preserveSessionMode === 'resume_saved' ? 'resume_saved' : 'fresh';
    const missingBinding = () => new SavedSessionUnavailableError('missing',
      `No saved ${targetEngine} session is available for profile ${targetProfile}.`);
    const savedTargetSessionId = preserveMode === 'resume_saved'
      ? resolveSavedSessionId(chat, spec, targetEngine, targetProfile) : null;
    const expectedId = preserveMode === 'resume_saved' && typeof request.expectedSavedSessionId === 'string'
      ? request.expectedSavedSessionId.trim().toLowerCase() : '';
    const assertExpectedId = (id: string | null) => {
      if (expectedId && id?.toLowerCase() !== expectedId) throw new SavedSessionChangedError();
    };
    assertExpectedId(savedTargetSessionId);
    if (preserveMode === 'resume_saved' && !savedTargetSessionId) throw missingBinding();
    const initialCharter = charterSnapshot(spec, targetEngine, chat.engine);
    const savedEntry = chat.savedSessionsByEngine?.[targetEngine];
    const fromSavedEntry = Boolean(savedEntry?.nativeId && savedEntry.profile === targetProfile);

    const selectTarget = (inventory: Profile[], initial = false) => {
      const matches = inventory.filter(p => p.engine === targetEngine && p.id === targetProfile);
      if (matches.length === 1 && profileAvailable(matches[0])) return matches[0];
      const detail = `Profile ${targetProfile || '(not specified)'} is unavailable for ${targetEngine}.`;
      if (savedTargetSessionId) {
        const reason = matches.length > 1 ? 'ambiguous' : unavailableProfileReason(cfg, targetEngine, targetProfile);
        throw new SavedSessionUnavailableError(reason, detail);
      }
      throw httpError(detail, initial ? 400 : 409);
    };
    const profileObj = selectTarget(profiles, true);
    const initialReceipt = savedTargetSessionId
      ? requireVerified(await verifySavedNativeSessionAsync(profileObj, savedTargetSessionId, cfg)) : undefined;
    const rawTargetModel =
      typeof request.targetModel === 'string' && request.targetModel.trim()
        ? request.targetModel.trim()
        : profileObj.model || '';
    if (!rawTargetModel) {
      throw httpError('Specify a target engine model.', 400);
    }
    const rawTargetEffort =
      typeof request.targetEffort === 'string' ? request.targetEffort.trim() : undefined;

    let targetModel = rawTargetModel;
    let targetEffort =
      rawTargetEffort !== undefined
        ? (rawTargetEffort || (profileObj.local ? '' : profileObj.effort || 'medium'))
        : (profileObj.local ? '' : profileObj.effort || 'medium');
    let normalizedRequestedModel: string | undefined;

    if (targetEngine === 'gemini') {
      let targetCatalog: Pick<LiveLaneCatalog, 'source' | 'models'> | null = null;
      if (readTargetModelCatalog) {
        try {
          targetCatalog = await readTargetModelCatalog('gemini', targetProfile);
        } catch {
          targetCatalog = null;
        }
      }
      const resolved = resolveGeminiSwitchModelAndEffort({
        rawModel: rawTargetModel,
        rawEffort: rawTargetEffort,
        profileEffort: profileObj.effort,
        targetProfile,
        catalog: targetCatalog,
      });
      targetModel = resolved.model;
      targetEffort = resolved.effort;
      normalizedRequestedModel = resolved.requestedModel;
    }

    if (
      chat.engine === targetEngine &&
      chat.profile === targetProfile &&
      (chat.model || '') === targetModel
    ) {
      throw httpError('Selected engine, profile, and model are already active.', 409);
    }

    const observeBindings = async () => {
      const [current, target] = await Promise.all([
        readCurrentSession(store.get(chatId)),
        savedTargetSessionId && readTargetSession
          ? readTargetSession({engine: targetEngine, profile: targetProfile, nativeId: savedTargetSessionId})
          : undefined,
      ]);
      assertSessionNotExternalOrUnknown(current, 'Outgoing session');
      assertSessionNotExternalOrUnknown(target, 'Saved target session');
      return current;
    };
    await observeBindings();
    if (expectedId) {
      const beforeClose = store.get(chatId);
      assertExpectedId(resolveSavedSessionId(beforeClose, entitySpec(beforeClose), targetEngine, targetProfile));
    }
    await closeIdleAgent(chatId);
    const preCommitProfiles = allProfiles();
    const preCommitTarget = selectTarget(preCommitProfiles);
    const receipt = savedTargetSessionId
      ? requireVerified(await verifySavedNativeSessionAsync(preCommitTarget, savedTargetSessionId, cfg)) : undefined;
    if (receipt && (receipt.profilePath !== initialReceipt?.profilePath ||
        receipt.geminiBinding?.appDataDir !== initialReceipt?.geminiBinding?.appDataDir)) {
      throw new SavedSessionUnavailableError('invalid', 'Saved target profile binding changed during the engine switch.');
    }
    const afterClose = store.get(chatId);
    const outgoing = afterClose.nativeId
      ? await verifyConversationOutgoingHistoryAsync(afterClose, cfg, preCommitProfiles) : undefined;

    const now = new Date().toISOString();
    const fromSnapshot = {
      engine: chat.engine,
      profile: chat.profile,
      model: chat.model || '',
      nativeId: chat.nativeId || null,
    };
    const toSnapshot = {
      engine: targetEngine,
      profile: targetProfile,
      model: targetModel,
      effort: targetEffort,
      ...(normalizedRequestedModel ? {requestedModel: normalizedRequestedModel} : {}),
      nativeId: savedTargetSessionId,
    };

    const dividerId = randomUUID();
    const fromLabel = `${chat.engine}${chat.model ? ' · ' + chat.model : ''}`;
    const toLabel = `${targetEngine}${targetModel ? ' · ' + targetModel : ''}`;
    const sessionNote = savedTargetSessionId
      ? `Resumed saved ${targetEngine} session.`
      : `Started a fresh ${ENGINE_LABELS[targetEngine]} session.`;
    const dividerText = `Engine switched: ${fromLabel} -> ${toLabel}. ${sessionNote}`;

    let updated!: Conversation;
    let outgoingMissingOnDisk = false;
    let freshSpec: EntitySpec | undefined;
    let expectedCharter: CharterSnapshot;
    const preCommitSession = await observeBindings();
    const preCommitChat = store.get(chatId);
    assertSwitchAllowed(preCommitChat, preCommitSession, unstartedSessionQueueSize(store, preCommitChat), outgoing);
    store.transaction(() => {
      assertNoHygieneBarrier?.({engine: chat.engine, profile: chat.profile, sessionId: chat.nativeId});
      assertNoHygieneBarrier?.({engine: targetEngine, profile: targetProfile, sessionId: savedTargetSessionId});
      const fresh = store.get(chatId);
      const currentProfiles = allProfiles();
      freshSpec = entitySpec(fresh);
      if (freshSpec?.cwd && freshSpec.cwd !== fresh.cwd) {
        throw httpError('Charter working directory changed during the engine switch. Please retry.', 409);
      }
      if (preserveMode === 'resume_saved') {
        const freshSavedId = resolveSavedSessionId(fresh, freshSpec, targetEngine, targetProfile);
        assertExpectedId(freshSavedId);
        const currentEntry = fresh.savedSessionsByEngine?.[targetEngine];
        if (!freshSavedId || (fromSavedEntry && (!currentEntry?.nativeId || currentEntry.profile !== targetProfile))) {
          throw missingBinding();
        }
        if (freshSavedId.toLowerCase() !== savedTargetSessionId!.toLowerCase()) {
          throw httpError('Saved target session binding changed during the engine switch. Please retry.', 409);
        }
      }
      expectedCharter = charterSnapshot(freshSpec, targetEngine, fresh.engine);
      if (!sameCharterBindings(initialCharter, expectedCharter)) {
        if (savedTargetSessionId && !fromSavedEntry && initialCharter?.target.sessionId && !expectedCharter?.target.sessionId) {
          throw missingBinding();
        }
        throw httpError('Charter session binding changed during the engine switch. Please retry.', 409);
      }
      const target = selectTarget(currentProfiles);
      if (receipt) requireVerified(recheckVerifiedReceiptSync(receipt, cfg, target));
      const nextSavedByEngine: Partial<Record<Engine, SavedEngineSession>> = {...fresh.savedSessionsByEngine};
      const saved = nextSavedByEngine[targetEngine];
      if (preserveMode === 'fresh' && targetEngine !== fresh.engine) {
        if (saved?.profile === targetProfile && saved.nativeId &&
            confirmedMissing(probeSavedNativeSessionSync(target, saved.nativeId, cfg))) {
          delete nextSavedByEngine[targetEngine];
        }
        const charterEntry = freshSpec?.engines?.[targetEngine];
        if (!nextSavedByEngine[targetEngine]?.nativeId && charterEntry?.profile === targetProfile &&
            charterEntry.sessionId && charterEntry.sessionId !== saved?.nativeId &&
            !confirmedMissing(probeSavedNativeSessionSync(target, charterEntry.sessionId, cfg))) {
          nextSavedByEngine[targetEngine] = {
            profile: targetProfile, model: charterEntry.model, nativeId: charterEntry.sessionId, savedAt: now,
          };
        }
      }
      const restoredHistoryProfiles = savedTargetSessionId && saved?.profile === targetProfile &&
          saved.nativeId?.toLowerCase() === savedTargetSessionId.toLowerCase() && saved.historyProfiles?.length
        ? [...new Set([targetProfile, ...saved.historyProfiles])] : undefined;
      const nextHistory = [...(fresh.engineHistory || []), {
        ...fromSnapshot, switchedAt: now, archivedReason: 'owner_switch_engine',
      }];
      const nextCanonicalBinding = freshSpec && fresh.entity
        ? bindingToken({...freshSpec, engines: {...freshSpec.engines,
            [targetEngine]: {profile: targetProfile, model: targetModel, sessionId: savedTargetSessionId || '',
              filter: freshSpec.engines[targetEngine]?.filter || ''}}}, targetEngine)
        : fresh.canonicalBinding;

      const queuedCount = unstartedSessionQueueSize(store, fresh);
      const outgoingCheck = fresh.nativeId ? verifyConversationOutgoingHistorySync(fresh, cfg, currentProfiles) : undefined;
      assertSwitchAllowed(fresh, preCommitSession, queuedCount, outgoingCheck);
      outgoingMissingOnDisk = confirmedMissing(outgoingCheck);
      const outgoingId = outgoingMissingOnDisk ? null : fresh.nativeId || null;
      if (fresh.nativeId || !nextSavedByEngine[fresh.engine]?.nativeId) {
        nextSavedByEngine[fresh.engine] = {
          profile: fresh.profile,
          model: fresh.model || '',
          effort: fresh.effort || 'medium',
          nativeId: outgoingId,
          savedAt: now,
          historyProfiles: [...new Set([fresh.profile, ...(fresh.nativeHistoryProfiles || [])].filter(Boolean))],
        };
      }

      updated = store.update(chatId, {
        engine: targetEngine,
        profile: targetProfile,
        model: targetModel,
        effort: targetEffort,
        pool: [targetProfile],
        nativeId: savedTargetSessionId,
        nativePath: null,
        ...(restoredHistoryProfiles ? {nativeHistoryProfiles: restoredHistoryProfiles} : {}),
        newNative: !savedTargetSessionId,
        canonicalBinding: nextCanonicalBinding,
        executionBinding: undefined,
        currentExecution: null,
        executionSettings: null,
        laneStartReceipt: undefined,
        profileBinding: undefined,
        geminiCatalog: undefined,
        geminiModelSelection: null,
        pendingEngineSwitch: null,
        savedSessionsByEngine: nextSavedByEngine,
        engineHistory: nextHistory,
        status: fresh.ownerStop?.stopped ? 'paused_by_owner' : 'idle',
        error: null,
        retryAt: null,
      });

      store.enqueue(chatId, dividerId, dividerText, [], {
        role: 'system',
        sender: 'Engine switch',
      });
      store.patchMessage(dividerId, {
        status: 'completed',
        completionPending: false,
        engineSwitch: {
          from: fromSnapshot,
          to: toSnapshot,
          switchedAt: now,
          charterUpdated: false,
        },
      });
      store.event(chatId, 'owner_switch_engine', `Engine switched: ${fromLabel} -> ${toLabel}`, {
        from: fromSnapshot,
        to: toSnapshot,
        preserveSessionMode: preserveMode,
      });
      onCommitInTransaction?.({queuedInputsPending: store.pendingInputMetadata(chatId, true).some(m => m.status === 'queued')});
    });

    // S1S8-P1-02 & S1S8-P1-03: Update charter frontmatter strictly AFTER the DB transaction commits
    // (never before a possible 409 rejection), and explicitly clear target session_id in `fresh` mode.
    let charterUpdated = false;
    if (freshSpec?.charter && expectedCharter) {
      try {
        const updates: Record<string, string> = {
          last_engine: targetEngine,
          [`${targetEngine}_home_profile`]: targetProfile,
          [`${targetEngine}_model`]: targetModel,
          [`${targetEngine}_session_id`]: savedTargetSessionId || '',
        };
        const previous = expectedCharter.outgoing;
        if (outgoingMissingOnDisk && targetEngine !== chat.engine && chat.nativeId &&
            previous.sessionId.toLowerCase() === chat.nativeId.toLowerCase() &&
            (!previous.profile || previous.profile === chat.profile)) {
          updates[`${chat.engine}_session_id`] = '';
        }
        const current = charterSnapshot(freshSpec, targetEngine, chat.engine);
        if (!sameCharterBindings(current, expectedCharter)) throw Error('Charter binding changed after commit');
        updateCharterFrontmatter(freshSpec.charter, updates);
        charterUpdated = true;
      } catch {
        charterUpdated = false;
      }
    }
    if (charterUpdated) {
      store.patchMessage(dividerId, {
        engineSwitch: {
          from: fromSnapshot,
          to: toSnapshot,
          switchedAt: now,
          charterUpdated: true,
        },
      });
      try {
        refreshCatalog();
      } catch {}
    }

    const currentSession = await readCurrentSession(updated);
    return {
      ok: true,
      duplicate: false,
      stage: 'switched',
      queuedInputsPending: store.pendingInputMetadata(chatId, true).some((m) => m.status === 'queued'),
      switched: {
        from: fromSnapshot,
        to: toSnapshot,
        charterUpdated,
      },
      conversation: updated,
      currentSession,
    };
  } finally {
    inFlightSwitches.delete(chatId);
  }
}
