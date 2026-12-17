/**
 * Direct, history-preserving engine switch for Cohavero web chats.
 * Preserves the entire web conversation history, snapshots per-engine sessions
 * into conversation.savedSessionsByEngine for instant return, updates charter
 * frontmatter atomically for named entities, and appends a clear system divider.
 */
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import type {Store} from './store.ts';
import type {Conversation, Engine, EntitySpec, Profile, SavedEngineSession} from './types.ts';
import type {CurrentSessionObservation} from './current-session.ts';
import type {LiveLaneCatalog} from './live-model-catalog.ts';
import {bindingToken} from './catalog.ts';
import {hasUnsettledMessages} from './workflow/execution-identity.ts';
import {updateCharterFrontmatter} from './entity-session.ts';
import {profileCanAttempt} from './gemini-profiles.ts';

export type SwitchEngineSessionMode = 'fresh' | 'resume_saved';

export interface SwitchEngineRequest {
  operationId?: string;
  targetEngine: Engine;
  targetProfile: string;
  targetModel: string;
  targetEffort?: string;
  preserveSessionMode?: SwitchEngineSessionMode;
}

export interface SwitchEngineOptionProfile {
  id: string;
  model: string;
  effort: string;
  available: boolean;
  local?: boolean;
  hasSavedSession: boolean;
  savedSessionId?: string;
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

function switchBlockReason(params: {
  store: Store;
  chat: Conversation;
  busy: boolean;
}): string | undefined {
  const {store, chat, busy} = params;
  if (chat.released) return 'Chat is already archived; engine switching is only available on an active chat.';
  if (chat.executionHostId) return 'Remote LAN chats are deprecated.';
  if (busy || chat.status === 'running' || chat.status === 'reconciling') {
    return 'Wait for the current turn to finish before switching engines.';
  }
  if (hasUnsettledMessages(store, chat.id)) {
    return 'Chat has unsettled queued messages; wait for them to finish or clear the queue.';
  }
  return undefined;
}

export function inspectSwitchEngineOptions(params: {
  store: Store;
  chat: Conversation;
  session: CurrentSessionObservation;
  busy: boolean;
  spec: EntitySpec | undefined;
  profiles: Profile[];
  isProjectStopped?: (c: any) => boolean;
}): SwitchEngineOptionsView {
  const {store, chat, session, busy, spec, profiles} = params;
  const reason = switchBlockReason({store, chat, busy});
  const options = VALID_ENGINES.map((engine) => ({
    engine,
    label: ENGINE_LABELS[engine],
    profiles: profiles
      .filter((p) => p.engine === engine)
      .map((p) => {
        const savedId = resolveSavedSessionId(chat, spec, engine, p.id);
        return {
          id: p.id,
          model: p.model || '',
          effort: p.effort || 'medium',
          available: profileAvailable(p),
          local: !!p.local,
          hasSavedSession: !!savedId,
          ...(savedId ? {savedSessionId: savedId} : {}),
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

export async function executeSwitchEngine(params: {
  store: Store;
  chatId: string;
  request: Partial<SwitchEngineRequest>;
  isBusy: (chatId: string) => boolean;
  entitySpec: (chat: Conversation) => EntitySpec | undefined;
  allProfiles: () => Profile[];
  readCurrentSession: (chat: Conversation) => Promise<CurrentSessionObservation>;
  closeIdleAgent: (chatId: string) => Promise<void>;
  refreshCatalog: () => void;
  readTargetModelCatalog?: (
    engine: Engine,
    profileId: string,
  ) => Promise<Pick<LiveLaneCatalog, 'source' | 'models'> | null>;
  startHandoffTurn?: (chatId: string) => void;
  isProjectStopped?: (c: any) => boolean;
  assertNoHygieneBarrier?: (target?: {engine?: Engine; profile?: string; sessionId?: string | null}) => void;
}): Promise<SwitchEngineResult> {
  const {
    store,
    chatId,
    request,
    isBusy,
    entitySpec,
    allProfiles,
    readCurrentSession,
    closeIdleAgent,
    refreshCatalog,
    readTargetModelCatalog,
    assertNoHygieneBarrier,
  } = params;

  if (inFlightSwitches.has(chatId)) {
    throw httpError('Engine switch is already in progress for this chat.', 409);
  }
  inFlightSwitches.add(chatId);
  try {
    const chat = store.get(chatId);
    const blockReason = switchBlockReason({store, chat, busy: isBusy(chatId)});
    if (blockReason) throw httpError(blockReason, 409);

    const targetEngine = request.targetEngine;
    if (!targetEngine || !VALID_ENGINES.includes(targetEngine)) {
      throw httpError('Specify a valid target engine (codex, gemini, or claude).', 400);
    }
    const targetProfile = typeof request.targetProfile === 'string' ? request.targetProfile.trim() : '';
    const profileObj = allProfiles().find((p) => p.engine === targetEngine && p.id === targetProfile);
    if (!profileObj || !profileAvailable(profileObj)) {
      throw httpError(`Profile ${targetProfile || '(not specified)'} is unavailable for ${targetEngine}.`, 400);
    }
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

    // Close any idle live agent process before switching engine binding.
    await closeIdleAgent(chatId);

    const spec = entitySpec(chat);
    const preserveMode: SwitchEngineSessionMode =
      request.preserveSessionMode === 'resume_saved' ? 'resume_saved' : 'fresh';
    const savedTargetSessionId =
      preserveMode === 'resume_saved'
        ? resolveSavedSessionId(chat, spec, targetEngine, targetProfile)
        : null;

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

    const prevHistoryProfiles = [...new Set([chat.profile, ...(chat.nativeHistoryProfiles || [])].filter(Boolean))];
    const nextSavedByEngine: Partial<Record<Engine, SavedEngineSession>> = {
      ...(chat.savedSessionsByEngine || {}),
      [chat.engine]: {
        profile: chat.profile,
        model: chat.model || '',
        effort: chat.effort || 'medium',
        nativeId: chat.nativeId || null,
        savedAt: now,
        ...(prevHistoryProfiles.length ? {historyProfiles: prevHistoryProfiles} : {}),
      },
    };
    const savedTargetEntry = chat.savedSessionsByEngine?.[targetEngine];
    const restoredHistoryProfiles =
      savedTargetSessionId &&
      savedTargetEntry?.nativeId === savedTargetSessionId &&
      Array.isArray(savedTargetEntry.historyProfiles) &&
      savedTargetEntry.historyProfiles.length > 0
        ? [...new Set([targetProfile, ...savedTargetEntry.historyProfiles])]
        : undefined;
    const nextHistory = [
      ...(Array.isArray(chat.engineHistory) ? chat.engineHistory : []),
      {
        ...fromSnapshot,
        switchedAt: now,
        archivedReason: 'owner_switch_engine',
      },
    ];

    const nextCanonicalBinding =
      spec && chat.entity
        ? bindingToken(
            {
              ...spec,
              engines: {
                ...spec.engines,
                [targetEngine]: {
                  profile: targetProfile,
                  model: targetModel,
                  sessionId: savedTargetSessionId || '',
                  filter: spec.engines[targetEngine]?.filter || '',
                },
              },
            },
            targetEngine,
          )
        : chat.canonicalBinding;

    const dividerId = randomUUID();
    const fromLabel = `${chat.engine}${chat.model ? ' · ' + chat.model : ''}`;
    const toLabel = `${targetEngine}${targetModel ? ' · ' + targetModel : ''}`;
    const sessionNote = savedTargetSessionId
      ? `Resumed saved ${targetEngine} session.`
      : `Started a fresh ${ENGINE_LABELS[targetEngine]} session; previous ${chat.engine} session was saved for return.`;
    const dividerText = `Engine switched: ${fromLabel} -> ${toLabel}. ${sessionNote}`;

    let updated!: Conversation;
    store.transaction(() => {
      const fresh = store.get(chatId);
      const recheck = switchBlockReason({store, chat: fresh, busy: isBusy(chatId)});
      if (recheck) throw httpError(recheck, 409);
      // G159-R2-08: Verify hygiene barrier inside transaction for both source and target bindings
      assertNoHygieneBarrier?.({engine: fresh.engine, profile: fresh.profile, sessionId: fresh.nativeId});
      assertNoHygieneBarrier?.({engine: targetEngine, profile: targetProfile, sessionId: savedTargetSessionId});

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
        status: 'idle',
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
    });

    // S1S8-P1-02 & S1S8-P1-03: Update charter frontmatter strictly AFTER the DB transaction commits
    // (never before a possible 409 rejection), and explicitly clear target session_id in `fresh` mode.
    let charterUpdated = false;
    if (spec?.charter && fs.existsSync(spec.charter)) {
      try {
        const updates: Record<string, string> = {
          last_engine: targetEngine,
          [`${targetEngine}_home_profile`]: targetProfile,
          [`${targetEngine}_model`]: targetModel,
          [`${targetEngine}_session_id`]: savedTargetSessionId || '',
        };
        updateCharterFrontmatter(spec.charter, updates);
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
