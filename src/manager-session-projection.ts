import os from 'node:os';
import {createHash} from 'node:crypto';
import {localHostIdentity} from './config.ts';
import {entities} from './catalog.ts';
import {findEntitySpec, sameLane} from './lane-identity.ts';
import {projectRootReadScope, type ProjectRootReadScope} from './harness-runtime/project-manifest.ts';
import {describeNativeSource, type NativeBinding} from './harness-workflow/native-bootstrap.ts';
import {
  currentSessionSequencer,
  observeCurrentSession,
  projectSessionActivity,
  selectCurrentConversation,
  semanticCapabilities,
  type CurrentSessionObservation,
  projectCurrentPolicy,
} from './current-session.ts';
import {CommandRejectedError} from './command-errors.ts';
import {isCyberPolicyIncomingWork} from './workflow/cyber-policy.ts';
import {projectBlockingOverrideActions} from './lane-action-guards.ts';
import {projectTaskWait, type BlockingIncomingWorkView, type OwnerReconcileConfirmView} from './lane-view.ts';
import {evaluateOwnerReconcileConfirm} from './owner-reconcile-confirm.ts';
import {isChildWaitOwnedByActiveParent} from './owner-attention.ts';
import {hasActiveTaskContinuation, hasUnknownTaskDispatch} from './task-disposition.ts';
import {blockedChildDecisions} from './blocked-child-decisions.ts';
import {laneDelegation} from './waiting-lanes.ts';
import {eligibilityDecision, validLaneEligibilityAny, validOwnerStop} from './lane-availability.ts';
import {cooperativeReadBatched} from './read-projection.ts';
import {diagnosticMeasure} from './stall-diagnostics.ts';
import {emptyRunSnapshot, type ActiveRun, type RunSnapshot} from './entity-session.ts';
import {buildExternalRunSnapshot, observeExternalProcesses} from './external-session-observer.ts';
import {GeminiAgent} from './gemini.ts';
import type {Conversation, EntitySpec} from './types.ts';
import type {ManagerContext} from './manager-context.ts';

export type SessionReadSnapshot = {
  conversations: Conversation[];
  specs: EntitySpec[];
  projectRoots: ProjectRootReadScope;
};

export type PermissionScope = 'conversation_stop' | 'released_gemini';
export type PermissionRequest = {
  scope: PermissionScope;
  confirm: true;
  expectedConversationId: string;
  expectedRunId: string | null;
  expectedOwnerStopRevision?: number;
};
export type PermissionPreview = {
  scope: PermissionScope;
  allowed: boolean;
  reason: string;
  effects: string[];
  request: PermissionRequest | null;
};

export function createSessionProjector(ctx: ManagerContext) {
  const {
    cfg,
    store,
    workspaceMail,
    ownerTasks,
    insights,
    ownerStops,
    projectCatalog,
    nativeBootstrap,
    lanes,
    state,
    readProjection,
    entitySpec,
    continuationStopRevision,
    resumeExecutionBlocker,
    laneStopDecision,
    publicActivity,
  } = ctx;

  const rawSequenceCurrentSession = currentSessionSequencer(ctx.managerEpoch);
  const laneSemanticVersions = new Map<string, {sig: string; version: number}>();
  const semanticLaneKey = (obs: CurrentSessionObservation): string => {
    const ident = obs?.identity;
    if (!ident) return 'unknown';
    if (ident.scope === 'personal_conversation' && ident.conversationId) {
      return `personal:${ident.conversationId}`;
    }
    if (ident.entityId) return `entity:${ident.entityId.toLowerCase()}:${ident.conversationId || ''}`;
    return `lane:${ident.projectId || ''}/${ident.entityName || ''}:${ident.conversationId || ''}`;
  };
  const semanticDigest = (obs: CurrentSessionObservation): string => {
    const {
      observedAt: _obsAt,
      processObservedAt: _procAt,
      observationOrder: _ord,
      attention: sAtt,
      ...rest
    } = (obs || {}) as any;
    const stableAtt = sAtt && typeof sAtt === 'object' ? {...sAtt, revision: undefined} : sAtt;
    return createHash('sha256').update(JSON.stringify({...rest, attention: stableAtt})).digest('hex');
  };
  const sequenceCurrentSession = (
    observation: CurrentSessionObservation,
    processObservedAt: string,
  ): CurrentSessionObservation => {
    const stamped = rawSequenceCurrentSession(observation, processObservedAt);
    const key = semanticLaneKey(stamped);
    const sig = semanticDigest(stamped);
    const prev = laneSemanticVersions.get(key);
    if (!prev || prev.sig !== sig) {
      laneSemanticVersions.set(key, {sig, version: (prev?.version ?? 0) + 1});
    }
    return stamped;
  };
  function semanticVersionFor(obs: CurrentSessionObservation): number {
    return laneSemanticVersions.get(semanticLaneKey(obs))?.version ?? 0;
  }

  function displayRunSnapshot(): RunSnapshot {
    return emptyRunSnapshot();
  }

  function sessionReadSnapshot(
    selected?: Conversation,
    knownSpec?: EntitySpec,
    projectRoots?: ProjectRootReadScope,
  ): SessionReadSnapshot {
    const scopeKey = knownSpec
      ? `session-inputs:spec:${knownSpec.project}\0${knownSpec.entity}`
      : selected
        ? `session-inputs:conv:${selected.id}`
        : 'session-inputs:all';
    return store.readInputs.once(scopeKey, () =>
      diagnosticMeasure(
        'projection.read_inputs',
        () => {
          let specs: EntitySpec[] = [];
          const spec =
            knownSpec ||
            (selected?.entity || selected?.entityId
              ? findEntitySpec(projectCatalog.value.entities, selected)
              : undefined);
          try {
            specs = selected || knownSpec ? (spec ? entities(cfg, spec) : []) : entities(cfg);
          } catch {
            // Entity capabilities remain unresolved.
          }
          return {
            conversations: store.conversations(),
            specs,
            projectRoots: projectRoots || projectRootReadScope(cfg.projects),
          };
        },
        {},
        {entryStack: true},
      ),
    );
  }

  function currentSessionForSpec(
    spec: EntitySpec,
    snapshot: RunSnapshot,
    fallback?: Conversation,
    read?: SessionReadSnapshot,
    options?: {ignoreOwnChanging?: boolean},
  ): CurrentSessionObservation {
    const ignoreOwnChanging = Boolean(options?.ignoreOwnChanging);
    const provisionalEngine = fallback?.engine || spec.lastEngine || spec.defaultEngine || 'codex';
    const provisionalSid = String(
      fallback?.nativeId || spec.engines[provisionalEngine]?.sessionId || '',
    )
      .trim()
      .toLowerCase();
    const matchedProcess =
      !snapshot.error && provisionalSid && Array.isArray(snapshot.processes) && snapshot.processes.length > 0
        ? snapshot.processes.find(
            (p) =>
              p.sessionId &&
              p.sessionId.toLowerCase() === provisionalSid &&
              (!p.engine || p.engine === provisionalEngine),
          )
        : undefined;
    const active: ActiveRun | null = matchedProcess
      ? {
          engine: matchedProcess.engine || provisionalEngine,
          profile: fallback?.profile || spec.engines[provisionalEngine]?.profile || '',
          sessionId: fallback?.nativeId || matchedProcess.sessionId || '',
          runId: matchedProcess.runId,
          pid: matchedProcess.pid,
          startedAt: matchedProcess.startedAt,
          creationTime: matchedProcess.creationTime,
          executable: matchedProcess.executable,
          runFile: '',
          transport: 'ordinary',
        }
      : null;
    const found = {active, error: snapshot.error};
    const c =
      fallback ||
      selectCurrentConversation(spec, active, read?.conversations ?? store.conversations(), new Set(lanes.agentIds()));
    let decision: any;
    const projectName = c?.project || spec.project;
    const projectStopRecord = projectName ? ownerStops.project(c ? c.project || 'personal:' + c.id : projectName) : null;
    if (c) {
      try {
        decision = c.entity
          ? ctx.dispatch.incomingAdmission(c.id, undefined, false, false, undefined, ignoreOwnChanging).eligibility
          : eligibilityDecision(c.ownerStop?.stopped ? 'OWNER_LANE_STOP' : 'READY', continuationStopRevision(c));
      } catch {
        // Unknown remains explicit.
      }
    } else {
      if (projectStopRecord && (!validOwnerStop(projectStopRecord) || projectStopRecord.stopped)) {
        decision = eligibilityDecision(
          validOwnerStop(projectStopRecord) ? 'OWNER_PROJECT_STOP' : 'LEGACY_PROJECT_PAUSE_UNKNOWN',
          null,
        );
      }
    }
    const engine = c?.engine || spec.lastEngine || spec.defaultEngine || 'codex';
    const binding: NativeBinding = {
      engine,
      profile: c?.profile || spec.engines[engine].profile,
      sessionId: c?.nativeId || spec.engines[engine].sessionId || null,
      ...(c?.executionHostId ? {executionHostId: c.executionHostId} : {}),
    };
    const history = describeNativeSource(store.canonical.history, binding);
    let effectHold: any = null;
    let effectHoldComputed = false;
    if (c) {
      try {
        effectHold = resumeExecutionBlocker(c, {ownPreparation: ignoreOwnChanging});
        effectHoldComputed = true;
      } catch {
        effectHold = eligibilityDecision('AVAILABILITY_UNKNOWN', null, 'Unfinished execution requires verification.');
        effectHoldComputed = true;
      }
    }
    let hold: any;
    if (c) {
      try {
        hold = laneStopDecision(c, false, effectHoldComputed ? effectHold : undefined, {
          ownPreparation: ignoreOwnChanging,
        });
      } catch {
        hold = {reason: 'Admission source is not verified'};
      }
    }
    const activeOwnerWorks = c
      ? store.readInputs.active
        ? store.readInputs
            .once('work-active-owner-by-conv', () => {
              const m = new Map<string, ReturnType<typeof workspaceMail.activeWorks>>();
              for (const w of workspaceMail.activeWorks()) {
                if (w.origin === 'chat' && w.conversationId && w.from === 'chat:' + w.conversationId) {
                  let list = m.get(w.conversationId);
                  if (!list) {
                    list = [];
                    m.set(w.conversationId, list);
                  }
                  list.push(w);
                }
              }
              return m;
            })
            .get(c.id) ?? []
        : workspaceMail
            .activeWorks()
            .filter((w) => w.origin === 'chat' && w.conversationId === c.id && w.from === 'chat:' + c.id)
      : [];
    const policy = projectCurrentPolicy(c || {id: '', status: 'unobserved'}, decision, activeOwnerWorks, {
      laneStop: c?.ownerStop,
      projectStop: projectStopRecord,
      effectBlocker: validLaneEligibilityAny(effectHold) ? effectHold : null,
    });
    let targetError: string | undefined;
    if (c && !active) {
      try {
        ctx.dispatch.assertCurrentEntity(c, read?.specs);
      } catch (error) {
        targetError = (error as Error).message;
      }
    }
    const projectStopped =
      c &&
      (ownerStops.project(c.project || 'personal:' + c.id)?.stopped || workspaceMail.projectMode(c.project) === 'paused');
    const busy = Boolean(c && lanes.isBusy(c.id, {ignorePumping: true, ignoreChanging: ignoreOwnChanging}));
    const stopped = !!(
      c &&
      (c.ownerStop?.stopped ||
        c.status === 'paused_by_owner' ||
        c.released ||
        projectStopped)
    );
    const uncertain = !!(
      c &&
      (c.status === 'reconciling' ||
        (effectHold && ['APPLICATION_UNKNOWN', 'RESULT_UNKNOWN', 'AVAILABILITY_UNKNOWN'].includes(effectHold.code)))
    );
    const available =
      !!c &&
      !found.error &&
      !targetError &&
      !state.shuttingDown &&
      !busy &&
      !active &&
      !stopped &&
      !uncertain;
    const input = c && store.activeInput(c.id);
    const execution = c?.currentExecution;
    const managedAgent = c && lanes.getAgent(c.id);
    const turnIdentity = execution?.turnIdentity;
    const geminiRunning = !!(
      c &&
      managedAgent instanceof GeminiAgent &&
      !managedAgent.closed &&
      c.engine === 'gemini' &&
      c.status === 'running' &&
      !c.error &&
      !c.executionHostId &&
      !!c.nativeId &&
      execution?.startStatus === 'unavailable' &&
      execution.conversationId === c.id &&
      managedAgent.conversation.id === c.id &&
      managedAgent.conversation.nativeId === c.nativeId &&
      managedAgent.conversation.profile === c.profile &&
      input?.conversationId === c.id &&
      managedAgent.profile.id === c.profile &&
      managedAgent.turnId === execution.turnId &&
      input?.status === 'accepted' &&
      !input.completionPending &&
      turnIdentity?.quality === 'adapter_input_id' &&
      turnIdentity.nativeTurnId === null &&
      turnIdentity.inputId === input.id &&
      turnIdentity.adapterTurnId === 'gemini-' + input.id &&
      turnIdentity.adapterTurnId === execution.turnId &&
      input.turnIdentity?.quality === 'adapter_input_id' &&
      input.turnIdentity.nativeTurnId === null &&
      input.turnIdentity.inputId === input.id &&
      input.turnIdentity.adapterTurnId === execution.turnId
    );
    const running = !!(
      c &&
      lanes.hasAgent(c.id) &&
      lanes.hasActiveTurn(c.id, c.status) &&
      execution?.phase === 'running' &&
      (execution.startStatus === 'known' || geminiRunning) &&
      execution.nativeSessionId === c.nativeId &&
      input &&
      execution.inputId === input.id &&
      execution.turnId === input.nativeTurnId &&
      ['sending', 'accepted'].includes(input.status)
    );
    let manualResumeHold: any = null;
    if (c) {
      try {
        manualResumeHold = laneStopDecision(c, true, effectHoldComputed ? effectHold : undefined, {
          ownPreparation: ignoreOwnChanging,
        });
      } catch {
        manualResumeHold = {code: 'AVAILABILITY_UNKNOWN'};
      }
    }
    const resumable =
      !!c &&
      !active &&
      !found.error &&
      !targetError &&
      !busy &&
      !projectStopped &&
      !effectHold &&
      c.status !== 'running' &&
      c.status !== 'reconciling' &&
      !['LEGACY_PAUSE_UNKNOWN', 'LEGACY_PROJECT_PAUSE_UNKNOWN', 'AVAILABILITY_UNKNOWN'].includes(
        manualResumeHold?.code || '',
      );
    const observedInput = c?.currentExecution?.inputId ? store.message(c.currentExecution.inputId) : input;
    const activity = c
      ? (() => {
          const laneFlags = lanes.flags(c.id);
          return projectSessionActivity(c, {
            ...laneFlags,
            ...(ignoreOwnChanging ? {changing: false} : {}),
            stopped,
            uncertain: uncertain || !!found.error || !!targetError,
            running,
            input: observedInput,
            pending: c.executionBinding?.pendingInputId ? store.message(c.executionBinding.pendingInputId) : null,
            agent:
              managedAgent instanceof GeminiAgent
                ? {
                    conversation: managedAgent.conversation,
                    profile: managedAgent.profile.id,
                    turnId: managedAgent.turnId,
                    closed: managedAgent.closed,
                  }
                : undefined,
          });
        })()
      : undefined;
    const reason =
      targetError ||
      (stopped
        ? policy.control.reason
        : uncertain
          ? 'Previous operation requires verification; new input is held.'
          : busy
            ? 'Wait for the current session transition to finish.'
            : undefined);
    const activeOwnerTask = c?.activeTaskId
      ? activeOwnerWorks.find((w) => w.id === c.activeTaskId)
      : undefined;
    const attention = c ? store.ownerAttention.project(c, lanes.requests.values()) : undefined;
    const rawTaskWait = c ? projectTaskWait(c, activeOwnerTask) : undefined;
    const hasBlockingIncomingWork = !!c && !!workspaceMail.blockingIncomingWorkForLane(c);
    const hasLiveRequest = !!c && lanes.hasPendingRequests(c.id);
    // 109-V1-P1-04: Authoritative server-side eligibility for explicit owner task continuation
    // (independent of the empty-queue incoming-mail dispatcher gate, while preserving precedence
    // of Stop, project Stop, unconfirmed execution, live questions, and blocking incoming works).
    const ownerTaskContinueAllowed =
      resumable &&
      !stopped &&
      !uncertain &&
      !state.shuttingDown &&
      !hasLiveRequest &&
      attention?.ownerAction !== 'required' &&
      !hasBlockingIncomingWork;
    const taskWait =
      rawTaskWait && rawTaskWait.canContinue
        ? {...rawTaskWait, canContinue: ownerTaskContinueAllowed}
        : rawTaskWait;
    const continuationMode = activeOwnerTask
      ? hasActiveTaskContinuation(activeOwnerTask)
        ? ('until_done' as const)
        : ('step' as const)
      : undefined;
    const blockingIncomingRows = c
      ? workspaceMail
          .blockingIncomingWorks(c.id)
          .filter(
            (w) =>
              w.origin !== 'chat' &&
              w.conversationId === c.id &&
              (w.status === 'waiting_owner' || w.status === 'uncertain'),
          )
      : [];
    const blockingIncomingRow = blockingIncomingRows[0];
    let blockingIncomingWork: BlockingIncomingWorkView | undefined;
    if (c && blockingIncomingRow) {
      const sender = blockingIncomingRow.from
        ? (store.db
            .prepare(
              `SELECT json_extract(data,'$.entity') AS entity, json_extract(data,'$.project') AS project FROM workspace_entities WHERE id=?`,
            )
            .get(blockingIncomingRow.from) as {entity: string | null; project: string | null} | undefined)
        : undefined;
      const parentRow = blockingIncomingRow.parent
        ? (store.db
            .prepare(
              `SELECT status, json_extract(data,'$.conversationId') AS conversationId FROM workspace_work WHERE id=?`,
            )
            .get(blockingIncomingRow.parent) as {status: string | null; conversationId: string | null} | undefined)
        : undefined;
      let fromConversationId: string | null = null;
      if (parentRow?.conversationId) {
        const parentConv = store.db
          .prepare(
            `SELECT json_extract(data,'$.project') AS project, json_extract(data,'$.entity') AS entity, json_extract(data,'$.entityId') AS entityId FROM conversations WHERE id=?`,
          )
          .get(parentRow.conversationId) as {project: string; entity: string; entityId: string | null} | undefined;
        if (parentConv) {
          if (sender?.project && sender?.entity) {
            if (
              parentConv.project === sender.project &&
              (parentConv.entityId && blockingIncomingRow.from
                ? parentConv.entityId.toLowerCase() === blockingIncomingRow.from.toLowerCase()
                : parentConv.entity === sender.entity)
            ) {
              fromConversationId = parentRow.conversationId;
            }
          } else if (blockingIncomingRow.from === 'chat:' + parentRow.conversationId) {
            fromConversationId = parentRow.conversationId;
          }
        }
      }
      const fromEntity =
        sender?.entity?.trim() ||
        (blockingIncomingRow.from &&
        blockingIncomingRow.from !== 'owner' &&
        !blockingIncomingRow.from.startsWith('chat:')
          ? blockingIncomingRow.from.includes('/')
            ? blockingIncomingRow.from.split('/').pop()!.trim()
            : blockingIncomingRow.from
          : '');
      const rawReason = String(blockingIncomingRow.report?.summary || blockingIncomingRow.reason || '')
        .replace(/\s+/g, ' ')
        .trim();
      const overrideActions = projectBlockingOverrideActions({
        externalActive: Boolean(active),
        historicalError: found.error || targetError || undefined,
        busy: Boolean(running || busy || hasLiveRequest || c.status === 'running'),
        conversationStatus: c.status,
        stopped,
        lanePaused: c.status === 'paused_by_owner' || Boolean(c.ownerStop?.stopped),
        blockingIncomingCount: blockingIncomingRows.length,
      });
      const failureKind: BlockingIncomingWorkView['failureKind'] = isCyberPolicyIncomingWork(
        blockingIncomingRow,
        c,
        blockingIncomingRows,
      )
        ? 'cyberPolicy'
        : blockingIncomingRow.status === 'uncertain' &&
            (blockingIncomingRow.failureKind === 'thirdPartyQuota' ||
              blockingIncomingRow.failureKind === 'geminiApiError')
          ? blockingIncomingRow.failureKind
          : undefined;
      const rawDetail = failureKind ? blockingIncomingRow.failureDetail : undefined;
      const failureDetail: BlockingIncomingWorkView['failureDetail'] =
        rawDetail &&
        (rawDetail.code || rawDetail.summary || rawDetail.resetIn || typeof rawDetail.resetAt === 'number')
          ? {
              ...(typeof rawDetail.code === 'string' && rawDetail.code ? {code: rawDetail.code} : {}),
              ...(typeof rawDetail.summary === 'string' && rawDetail.summary ? {summary: rawDetail.summary} : {}),
              ...(typeof rawDetail.resetIn === 'string' && rawDetail.resetIn ? {resetIn: rawDetail.resetIn} : {}),
              ...(typeof rawDetail.resetAt === 'number' && Number.isFinite(rawDetail.resetAt)
                ? {resetAt: rawDetail.resetAt}
                : {}),
            }
          : undefined;
      blockingIncomingWork = {
        id: blockingIncomingRow.id,
        status: blockingIncomingRow.status === 'uncertain' ? 'uncertain' : 'waiting_owner',
        fromEntity,
        fromConversationId,
        parentWorkId: blockingIncomingRow.parent || null,
        parentStatus: parentRow?.status || null,
        parentOwned: isChildWaitOwnedByActiveParent(store.db, blockingIncomingRow),
        reason: rawReason.length > 512 ? rawReason.slice(0, 511) + '\u2026' : rawReason,
        updatedAt: blockingIncomingRow.updatedAt,
        key: blockingIncomingRow.key,
        root: blockingIncomingRow.root,
        reportStatus: blockingIncomingRow.report?.status || '',
        reportMessageId: blockingIncomingRow.report?.messageId || '',
        nextStep: blockingIncomingRow.report?.nextStep || '',
        ...(failureKind ? {failureKind} : {}),
        ...(failureDetail ? {failureDetail} : {}),
        ...(typeof blockingIncomingRow.hadExternalToolCalls === 'boolean'
          ? {hadExternalToolCalls: blockingIncomingRow.hadExternalToolCalls}
          : {}),
        overrideActions,
      };
    }
    let ownerReconcileConfirm: OwnerReconcileConfirmView | undefined;
    if (c && !active && !found.error && ['reconciling', 'waiting_owner', 'failed'].includes(c.status)) {
      const confirmEval = evaluateOwnerReconcileConfirm({
        store,
        conversation: c,
        externalActive: Boolean(active),
        historicalError: targetError,
        shuttingDown: state.shuttingDown,
        busy: Boolean(running || busy),
        hasLiveRequest,
        stopped,
        manualResumeHoldCode: manualResumeHold?.code || null,
        blockingIncomingWorks: blockingIncomingRows,
        activeIncomingWorks: workspaceMail.activeWorksForConversation(c.id),
      });
      if (confirmEval.allowed) {
        ownerReconcileConfirm = {
          allowed: true,
          messageIds: confirmEval.messageIds,
          ...(confirmEval.detail ? {detail: confirmEval.detail} : {}),
          reconcileAttempted: confirmEval.reconcileAttempted,
        };
      }
    }
    const delegation = c ? laneDelegation(store, c, projectCatalog.value) : undefined;
    const parentId = delegation?.runOrigin?.workId || activeOwnerTask?.id;
    const observation = observeCurrentSession({
      spec,
      conversation: c,
      active,
      discoveryError: found.error,
      observedAt: snapshot.checkedAt,
      localHostId: localHostIdentity(cfg).localHostId,
      managed: !!c && lanes.hasAgent(c.id),
      managedRunning: running,
      activity,
      policy,
      history,
      transferVerified: false,
      attention,
      delegation,
      blockedChildDecisions: c && parentId && !active && !targetError && !found.error
        ? blockedChildDecisions(ctx, c.id, parentId, snapshot) : undefined,
      taskWait,
      continuationMode,
      blockingIncomingWork,
      ownerReconcileConfirm,
      allowed: {
        history: true,
        send: available,
        steer: available && running && engine === 'codex',
        interrupt: !!c && !active && !found.error,
        pauseQueue: !!c && !found.error,
        resume: resumable,
        transfer: false,
      },
      actionReasons: {
        ...(reason ? {send: reason, steer: reason} : {}),
        ...(hold ? {transfer: hold.reason} : {}),
        ...(effectHold ? {resume: effectHold.reason} : {}),
      },
    });
    const view = observation;
    if (snapshot.freshness && snapshot.freshness !== 'current') {
      for (const [action, capability] of Object.entries(view.capabilities)) {
        if (action !== 'history') {
          Object.assign(capability, {
            status: 'unknown',
            allowed: null,
            reason: 'Process observation is refreshing; action requires a fresh check.',
          });
        }
      }
    }
    if (snapshot.freshness) {
      view.revision = createHash('sha256')
        .update(JSON.stringify([view.revision, snapshot.freshness, semanticCapabilities(view.capabilities)]))
        .digest('hex');
    }
    const {processObservedAt: _, ...ordered} = sequenceCurrentSession(view, snapshot.checkedAt);
    return {...ordered, processObservation: 'not_sampled'};
  }

  function personalSessionSpec(c: Conversation): EntitySpec {
    return {
      id: c.entityId,
      project: c.project,
      entity: c.entity || '',
      title: c.title,
      cwd: c.cwd,
      charter: '',
      lastEngine: c.engine,
      defaultEngine: c.engine,
      engines: {
        codex: {profile: c.profile, sessionId: c.nativeId || '', model: c.model},
        claude: {profile: c.profile, sessionId: c.nativeId || '', model: c.model},
        gemini: {profile: c.profile, sessionId: c.nativeId || '', model: c.model},
      },
    } as EntitySpec;
  }

  function projectConversationSession(
    c: Conversation,
    snapshot: RunSnapshot,
    options?: {ignoreOwnChanging?: boolean},
  ) {
    c = store.get(c.id);
    const read = store.readInputs.active ? sessionReadSnapshot(c) : undefined;
    const spec =
      c.entity || c.entityId ? findEntitySpec(read?.specs ?? projectCatalog.value.entities, c) : undefined;
    return currentSessionForSpec(spec || personalSessionSpec(c), snapshot, c, read, options);
  }

  function chatSessionProjection(c: Conversation) {
    const snapshot = displayRunSnapshot();
    return readProjection(() => {
      const current = store.get(c.id);
      return {conversation: current, currentSession: projectConversationSession(current, snapshot), ...publicActivity(current)};
    });
  }

  async function currentSessionForConversation(
    c: Conversation,
    fresh = false,
    preferValidReadCache = false,
    options?: {ignoreOwnChanging?: boolean; observeExternalProcesses?: boolean},
  ) {
    return diagnosticMeasure(
      'read.current_session',
      async () => {
        let snapshot: RunSnapshot;
        if (options?.observeExternalProcesses) {
          const probe = ctx.observeExternalProcesses ?? observeExternalProcesses;
          const sample = await probe();
          snapshot = buildExternalRunSnapshot(sample);
        } else {
          snapshot = displayRunSnapshot();
        }
        const project = () => projectConversationSession(c, snapshot, options);
        return (preferValidReadCache && !fresh) || options?.observeExternalProcesses
          ? readProjection(project)
          : project();
      },
      {},
      {entryStack: false},
    );
  }

  async function currentSessionViews(snapshot?: RunSnapshot, closed: () => boolean = () => false) {
    return diagnosticMeasure(
      'projection.current_sessions',
      async () => {
        const runs = snapshot || displayRunSnapshot();
        const projectRoots = projectRootReadScope(cfg.projects);
        return cooperativeReadBatched(
          projectCatalog.value.entities,
          readProjection,
          (spec) => {
            const read = sessionReadSnapshot(undefined, spec, projectRoots);
            return currentSessionForSpec(
              read.specs[0] || spec,
              read.specs.length ? runs : {...runs, error: 'Entity charter is unavailable'},
              undefined,
              read,
            );
          },
          closed,
        );
      },
      {},
      {entryStack: true},
    );
  }

  async function checkSettingLifecycle(c: Conversation, _data: any) {
    const observed = await currentSessionForConversation(c, true);
    if (observed.identity.conversationId !== c.id) {
      throw new CommandRejectedError(
        'SETTING_LIFECYCLE_CONFLICT',
        'Current conversation changed. Refresh settings before changing model or account.',
        409,
      );
    }
    if (observed.execution.kind === 'unknown') {
      throw new CommandRejectedError(
        'SETTING_LIFECYCLE_CONFLICT',
        'Current session state is not verified. Refresh state before changing model or account.',
        409,
      );
    }
  }

  function continuationPermissions(c: Conversation, current: CurrentSessionObservation): PermissionPreview[] {
    const projectStop = ownerStops.project(c.project || 'personal:' + c.id);
    const scopes: PermissionScope[] = [];
    if (c.ownerStop?.stopped) scopes.push('conversation_stop');
    if (c.released && c.engine === 'gemini' && c.entity && !c.executionHostId) scopes.push('released_gemini');
    return scopes.map((scope) => {
      const effects =
        scope === 'released_gemini'
          ? ['Allow connecting to this same Gemini session on the next owner message.']
          : [
              'Clear only the confirmed Stop for this conversation.',
              'Other Stop records remain active.',
              'No new command or launch is created.',
            ];
      try {
        if (current.identity.conversationId !== c.id || current.execution.kind === 'unknown') {
          throw Error('Current conversation or worker is not verified.');
        }
        if (state.shuttingDown || lanes.isBusy(c.id, {includeAgent: true})) {
          throw Error('Worker or transition is still busy. Permission-only update is unavailable.');
        }
        if (
          (projectStop && (!validOwnerStop(projectStop) || projectStop.stopped)) ||
          workspaceMail.projectMode(c.project) === 'paused'
        ) {
          throw Error('Project restriction remains active. Conversation permission does not clear it.');
        }
        const blocker = resumeExecutionBlocker(c, {allowWaitingRun: true});
        if (blocker) throw Error(blocker.reason);
        if (
          store
            .pendingInputMetadata(c.id, true)
            .some(
              (m) =>
                ['queued', 'sending', 'accepted', 'steering', 'steered', 'steer_uncertain'].includes(m.status) ||
                m.completionPending,
            )
        ) {
          throw Error(
            'A saved queue or unconfirmed delivery exists. Unpausing with continuation requires a separate command.',
          );
        }
        if (scope === 'released_gemini') {
          const spec = entitySpec(c);
          const binding = c.executionBinding;
          if (
            !['idle', 'waiting_owner', 'completed'].includes(c.status) ||
            !c.nativeId ||
            c.newNative ||
            current.execution.state !== 'absent' ||
            current.identity.runId ||
            current.identity.nativeSessionId !== c.nativeId ||
            !spec ||
            spec.engines.gemini.profile !== c.profile ||
            spec.engines.gemini.sessionId !== c.nativeId ||
            !binding ||
            binding.nativeSessionId !== c.nativeId ||
            binding.engine !== 'gemini' ||
            binding.profile !== c.profile ||
            binding.executionHostId
          ) {
            throw Error('Connecting requires an idle original Gemini session with verified binding.');
          }
          ctx.dispatch.assertCurrentEntity(c);
          const hold = laneStopDecision({...c, released: false}, true) || resumeExecutionBlocker(c);
          if (hold) throw Error(hold.reason);
          if (
            hasUnknownTaskDispatch(ownerTasks.current(c.id)?.taskDisposition) ||
            store.conversations().some((other) => other.id !== c.id && sameLane(other, c) && !other.released)
          ) {
            throw Error('Previous transfer outcome or lane ownership requires verification.');
          }
        } else if (
          !validOwnerStop(c.ownerStop) ||
          c.ownerStop.scope !== 'lane' ||
          c.ownerStop.targetId !== c.id ||
          !c.ownerStop.stopped
        ) {
          throw Error('Stop record is not verified for the current conversation.');
        }
        return {
          scope,
          allowed: true,
          reason: 'Permission alone does not launch work. Choose the next action separately.',
          effects,
          request: {
            scope,
            confirm: true,
            expectedConversationId: c.id,
            expectedRunId: current.identity.runId,
            ...(scope === 'conversation_stop'
              ? {expectedOwnerStopRevision: c.ownerStop!.revision}
              : {}),
          },
        };
      } catch (error) {
        return {scope, allowed: false, reason: (error as Error).message, effects, request: null};
      }
    });
  }

  let nativeObservationPending: Promise<void> | null = null;
  let nativeObservationClosed = false;

  async function observeNativeSources() {
    if (nativeObservationClosed || state.shuttingDown || cfg.testMode || !nativeBootstrap) return;
    if (nativeObservationPending) return nativeObservationPending;
    nativeObservationPending = (async () => {
      const bindings: NativeBinding[] = [];
      for (const spec of projectCatalog.value.entities) {
        const engine = spec.lastEngine || spec.defaultEngine || 'codex';
        const saved = spec.engines[engine];
        if (engine !== 'gemini') {
          bindings.push({engine, profile: saved.profile, sessionId: saved.sessionId || null});
        }
      }
      for (const c of store.conversations()) {
        if (nativeObservationClosed || state.shuttingDown) break;
        if (!c.nativeId || c.engine === 'gemini') continue;
        const binding: NativeBinding = {
          engine: c.engine,
          profile: c.profile,
          sessionId: c.nativeId,
          ...(c.executionHostId ? {executionHostId: c.executionHostId} : {}),
        };
        bindings.push(binding);
        const spec = findEntitySpec(projectCatalog.value.entities, c);
        if (!lanes.hasAgent(c.id)) continue;
        if (!c.executionHostId && c.runFile && c.nativePath && spec) {
          try {
            await nativeBootstrap.observeManaged(binding, {
              userRoot: cfg.userRoot,
              spec,
              conversationId: c.id,
              runFile: c.runFile,
              nativePath: c.nativePath,
              nativeSessionId: c.nativeId,
              engine: c.engine,
              profile: c.profile,
              hostId: os.hostname(),
            });
          } catch {}
        }
      }
      if (!nativeObservationClosed && !state.shuttingDown) {
        await nativeBootstrap.refreshRegistered(bindings);
        await insights.indexNative(projectCatalog.value.entities, []);
      }
    })().finally(() => {
      nativeObservationPending = null;
    });
    return nativeObservationPending;
  }

  return {
    displayRunSnapshot,
    sessionReadSnapshot,
    currentSessionForSpec,
    personalSessionSpec,
    projectConversationSession,
    chatSessionProjection,
    currentSessionForConversation,
    currentSessionViews,
    checkSettingLifecycle,
    continuationPermissions,
    observeNativeSources,
    closeNativeObservation: () => {
      nativeObservationClosed = true;
    },
    pendingNativeObservation: () => nativeObservationPending,
    semanticVersionFor,
  };
}
