import fs from "node:fs";
import path from "node:path";
import type { Work } from "./workspace-mail.ts";
import type { Conversation, EntitySpec, Message } from "./types.ts";
import type { NativeQuestion } from "./manager-types.ts";
import { CommandRejectedError } from "./command-errors.ts";
import type { ManagerContext } from "./manager-context.ts";
import { UNSTARTED_STOP_REQUEUE_REASON } from "./workspace-mail.ts";
import { profilesForEngine, entities, bindingToken, requireLocalEntity } from "./catalog.ts";
import { profileCanAttempt } from "./gemini-profiles.ts";
import { findEntitySpec, sameLane } from "./lane-identity.ts";
import {
  bindEntitySession,
  bindUnboundEntityProfile,
  matchesCharterProfileFilter,
  selectDefaultProfileForUnboundEntity,
} from "./entity-session.ts";
import { chooseProfile, quotaCache } from "./quota.ts";
import { evaluateWindows, selectAccount, groupKey } from "./capacity.ts";
import { nextQueued } from "./delivery.ts";
import { autoAdmittedInput } from "./harness-workflow/manual-work.ts";
import { ownerInput as isDirectOwnerInput, explicitAdmissionReason } from "./dispatch-policy.ts";
import { stopRevision, eligibilityDecision, workEligibility, type LaneEligibilityCode } from "./lane-availability.ts";
import { incomingLaneAdmission, boundTaskHoldDetail, admitIncomingDelivery } from "./incoming-admission.ts";
import { reconcileRetiredSelfContinue, latestOwnerInstructionId } from "./manual-self-continue.ts";
import { reconcileRetiredParentWake } from "./manual-parent-wake.ts";
import { settingsIdentity, sameSettingsIdentity } from "./execution-settings.ts";
import { matchesStrictExecutionBinding } from "./workflow/execution-identity.ts";
import { resolveWorkReasonCode } from "./system-facts.ts";

export function createParentWakeAdmission(
  ctx: Pick<ManagerContext, "state" | "dispatcher" | "laneStopDecision" | "lanes">,
) {
  const { state, dispatcher, laneStopDecision, lanes } = ctx;
  return (c: Conversation, _source: unknown, returnInput?: Message) =>
    !state.shuttingDown &&
    !dispatcher.stopped &&
    !laneStopDecision(c, true) &&
    !lanes.isBusy(c.id, {
      ignorePumping: !!returnInput,
      allowStartingForInputId: returnInput?.id,
      includeRequests: true,
    });
}

export function createWorkspaceDispatch(ctx: ManagerContext) {
  const {
    cfg,
    store,
    workspaceMail,
    ownerTasks,
    dispatcher,
    capacity,
    quotaRefresh,
    lanes,
    state,
    entitySpec,
    continuationStopSnapshot,
    laneStopDecision,
    notify,
    patch,
  } = ctx;
  const allEntities = () => (ctx.allEntities ? ctx.allEntities() : entities(cfg));

  function accountChoice(c: Conversation, background: boolean) {
    if (cfg.testMode && !cfg.quotaStateFile) {
      const states = Object.fromEntries(
        c.pool.map((p) => {
          const st = store.profileState(p);
          return [
            p,
            {
              ...st,
              modelUnavailable:
                st.modelUnavailable === true || st.modelUnavailable === c.model,
            },
          ];
        }),
      );
      return {
        ...chooseProfile(
          c.quotaMode === "fixed" ? [c.profile] : c.pool,
          states,
          quotaCache(""),
        ),
        reason: "Test account selection",
      };
    }
    capacity.refresh();
    const all = profilesForEngine(cfg, c.engine),
      accounts = all.map((p) => capacity.account(p));
    const states = Object.fromEntries(
      all.map((p) => {
        const stateEntry = store.profileState(p.id),
          a = accounts.find((a) => a.id === p.id)!;
        const q = evaluateWindows(a.windows, p.engine, c.model);
        if (
          q.known &&
          !q.blockedUntil &&
          a.observedAt > Number(stateEntry.quotaFailedAt || Infinity) &&
          stateEntry.reason === "quota"
        )
          return [p.id, { ...stateEntry, blockedUntil: 0 }];
        return [p.id, stateEntry];
      }),
    );
    const loads = new Map<string, number>();
    for (const other of store.conversations()) {
      if (other.id === c.id) continue;
      const profile =
        lanes.getAssignment(other.id) ||
        (["running", "queued"].includes(other.status) ? other.profile : null);
      const a = accounts.find((a) => a.id === profile);
      if (a) {
        const key = groupKey(a);
        loads.set(key, (loads.get(key) || 0) + 1);
      }
    }
    const choice = selectAccount(c, accounts, states, loads, background);
    if (background && !choice.profile) {
      const pool = c.quotaMode === "fixed" ? [c.profile] : c.pool;
      for (const p of all) {
        const a = accounts.find((a) => a.id === p.id)!;
        if (pool.includes(p.id) && a.policy.enabled && !a.authError && (!a.fresh || !a.known))
          void quotaRefresh
            .refresh(p)
            .then((changed) => {
              if (changed) notify("", false, true);
            })
            .catch(() => {});
      }
    }
    return choice;
  }

  function workspaceMode(spec: Pick<EntitySpec, "project" | "entity"> & { id?: string; entityId?: string | null }) {
    return workspaceMail.projectMode(spec.project) === "paused" ? "paused" : "auto";
  }

  function workspaceBlocked(c: Conversation, m: Message) {
    if (!m.workId) return false;
    const w = workspaceMail.get(m.workId);
    return (
      state.shuttingDown ||
      workspaceMail.stopped ||
      cfg.dispatcherEnabled === false ||
      !!workspaceMail.registryError ||
      !workspaceMail.entity(w.to).present ||
      w.messageId !== m.id ||
      !["dispatched", "running"].includes(w.status) ||
      workspaceMode(c) === "paused"
    );
  }

  function dispatchHeld(c: Conversation, m?: Message): boolean {
    if (m?.workId) return workspaceBlocked(c, m);
    return (
      Boolean(m?.purpose === "dispatcher_bootstrap" || (!m && c.dispatchActivation)) &&
      (dispatcher.stopped || cfg.dispatcherEnabled === false || workspaceMode(c) !== "auto")
    );
  }

  async function workspaceConversation(spec: EntitySpec, _work?: Work) {
    requireLocalEntity(spec);
    const engine = spec.lastEngine || spec.defaultEngine || "codex";
    let c = store
      .conversations()
      .find((v) => sameLane(v, spec) && lanes.isOwnedOrStarting(v.id));
    if (!c)
      c = store
        .conversations()
        .find(
          (v) =>
            sameLane(v, spec) &&
            v.engine === engine &&
            v.canonicalBinding === bindingToken(spec, engine),
        );
    if (c) return c;
    if (!fs.existsSync(spec.cwd)) throw Error("Working directory is unavailable");
    const binding = spec.engines[engine];
    const allProfiles = profilesForEngine(cfg, engine);
    let profile = binding.profile
      ? allProfiles.find((p) => p.id === binding.profile && p.engine === engine)
      : undefined;
    let boundSpec = spec;
    let selectedModel = "";
    if (binding.profile) {
      if (profile && !matchesCharterProfileFilter(profile.id, binding.filter)) {
        throw Error("Profile is excluded by entity charter filter");
      }
      if ((!profile || !profileCanAttempt(profile)) && !cfg.testMode)
        throw Error("Current profile requires login or is missing");
      selectedModel = binding.model || profile?.model || "";
    } else if (binding.sessionId) {
      if (!cfg.testMode)
        throw Error("Entity specifies a session without a profile; set a profile in the charter or open the chat manually");
    } else {
      profile = selectDefaultProfileForUnboundEntity(
        allProfiles,
        engine,
        binding.filter,
        (id) => store.profileState(id),
        profileCanAttempt,
      );
      if (!profile && !cfg.testMode)
        throw Error(`No signed-in profile available for engine ${engine}`);
      selectedModel = binding.model || profile?.model || "";
      if (profile) {
        const bound = bindUnboundEntityProfile(cfg, spec, engine, profile.id, selectedModel);
        boundSpec = bound.spec;
        if (bound.changed) ctx.projectCatalog?.refresh();
      }
    }
    return store.create({
      title: boundSpec.title,
      project: boundSpec.project,
      entity: boundSpec.entity,
      ...(boundSpec.id ? { entityId: boundSpec.id } : {}),
      cwd: boundSpec.cwd,
      engine,
      profile: profile?.id || "mock",
      model: selectedModel,
      effort: profile?.effort || "medium",
      pool: [profile?.id || "mock"],
      quotaMode: "fixed",
      quotaReserve: true,
      canonicalBinding: bindingToken(boundSpec, engine),
      nativeId: binding.sessionId || null,
      testSession: false,
      dispatchActivation: true,
    });
  }

  function assertCurrentEntity(c: Conversation, readSpecs?: EntitySpec[]) {
    if (!c.entity && !c.entityId) return;
    const specList = readSpecs ?? entities(cfg);
    const spec =
      (c.entityId
        ? specList.find((e) => e.id && e.id.toLowerCase() === c.entityId!.toLowerCase())
        : undefined) ??
      specList.find(
        (e) => e.project === c.project && e.entity === c.entity && (!c.entityId || !e.id),
      );
    if (!spec)
      throw new CommandRejectedError("HISTORICAL_CONVERSATION", "Entity charter is unavailable", 409);
    if (c.entityId && spec.id && c.entityId !== spec.id)
      throw new CommandRejectedError(
        "HISTORICAL_CONVERSATION",
        "Entity ID in the charter changed. Open the current entity from the project; previous history is preserved.",
        409,
      );
    // 116-V4-P1-02: Only an actively executing live turn may temporarily lag charter checkpointing;
    // an idle registered adapter on a conversation whose charter already points elsewhere MUST be
    // rejected immediately before any close()/deleteAgent() side effects.
    const activeLiveTurn = lanes.hasActiveTurn(c.id, c.status);
    const binding = spec.engines[c.engine];
    if (
      !c.canonicalBinding &&
      !activeLiveTurn &&
      ((binding.profile && binding.profile !== c.profile) ||
        (binding.model && binding.model !== c.model))
    )
      throw new CommandRejectedError(
        "HISTORICAL_CONVERSATION",
        "Previous chat binding differs from the charter. Open the current entity from the project.",
        409,
      );
    if (
      c.canonicalBinding &&
      c.canonicalBinding !== bindingToken(spec, c.engine) &&
      !activeLiveTurn
    )
      throw new CommandRejectedError(
        "HISTORICAL_CONVERSATION",
        "Entity binding changed. Open the current chat from the entity card; previous history is preserved.",
        409,
      );
    if ((spec.engines[c.engine].sessionId || null) !== c.nativeId && !activeLiveTurn)
      throw new CommandRejectedError(
        "HISTORICAL_CONVERSATION",
        "Current session changed in the charter. Open the entity from the project list: this chat is preserved as previous history.",
        409,
      );
    if (path.resolve(spec.cwd).toLowerCase() !== path.resolve(c.cwd).toLowerCase())
      throw new CommandRejectedError(
        "HISTORICAL_CONVERSATION",
        "Entity working directory changed; reopen it from the project",
        409,
      );
  }

  async function checkpointWorkspace(id: string, _explicitSettings = false) {
    const c = store.get(id);
    const spec = findEntitySpec(entities(cfg), c);
    if (!spec || !c.nativeId) return null;
    const bound = bindEntitySession(cfg, c, spec, c.nativeId);
    store.update(id, { canonicalBinding: bound.CanonicalBinding });
    return bound;
  }

  function incomingEnvironment(
    c: Conversation,
    dispatching = false,
    explicitManualWork = false,
    ownChanging = false,
  ) {
    const id = c.id,
      revision = stopRevision(continuationStopSnapshot(c, explicitManualWork)),
      stopped = laneStopDecision(c, explicitManualWork, undefined, { ownPreparation: ownChanging });
    const account = store.profileState(c.profile);
    const code: LaneEligibilityCode | undefined =
      stopped?.code ||
      (state.shuttingDown ||
      workspaceMail.stopped ||
      dispatcher.stopped ||
      cfg.dispatcherEnabled === false
        ? "DISPATCHER_STOPPED"
        : workspaceMail.registryError
          ? "REGISTRY_ERROR"
          : account.authError === true || account.reason === "auth"
            ? "AUTH_REQUIRED"
            : c.status === "waiting_quota"
              ? "QUOTA_WAIT"
              : lanes.isBusy(id, {
                  ignoreChanging: ownChanging,
                  ignorePumping: dispatching,
                  includeRequests: true,
                })
                ? "BUSY"
                : undefined);
    return { revision, stopped, code };
  }

  function incomingAdmission(
    id: string,
    input?: Message,
    dispatching = false,
    manualAction = false,
    _prior?: unknown,
    ownChanging = false,
    accountSelection = false,
  ) {
    const actual = store.get(id),
      c = accountSelection && actual.status === "waiting_quota" ? { ...actual, status: "idle" as const } : actual;
    const explicitAutoWork = manualAction || (!!input && autoAdmittedInput(store.db, input));
    const environment = incomingEnvironment(c, dispatching, explicitAutoWork, ownChanging);
    const { revision, stopped } = environment;
    const unadmittedInput = !manualAction && (!input || !store.inputDispatchAllowed(input));
    let workForReceipt: Work | undefined;
    if (input?.workId)
      try {
        workForReceipt = workspaceMail.get(input.workId);
      } catch {}
    const autoReceipt =
      input?.workId && workForReceipt?.autoDispatch?.inputId === input.id
        ? workForReceipt.autoDispatch
        : undefined;
    let rootStopped: ReturnType<typeof laneStopDecision> = null;
    if (autoReceipt?.ownerConversationId) {
      try {
        const rootChat = store.get(autoReceipt.ownerConversationId);
        rootStopped = laneStopDecision(rootChat, true);
      } catch {
        rootStopped = eligibilityDecision(
          "OWNER_LANE_STOP",
          null,
          "Root task lane is unavailable; deferred child turn will not start.",
        );
      }
    }
    const staleReceipt = !!autoReceipt && autoReceipt.expectedStopRevision !== revision;
    const code =
      environment.code ||
      rootStopped?.code ||
      (staleReceipt ? "RESULT_UNKNOWN" : undefined) ||
      (unadmittedInput ? "DISPATCHER_STOPPED" : undefined);
    let blockingWork: Work | undefined;
    let detail =
      !environment.code && rootStopped
        ? "Stopped by owner on the root task lane; deferred child turn will not start."
        : !environment.code && unadmittedInput
          ? explicitAdmissionReason
          : environment.code === "QUOTA_WAIT" && typeof c.error === "string" && c.error.trim()
            ? c.error.trim().slice(0, 500)
            : undefined;
    let result = incomingLaneAdmission(store, id, {
      accountSelection,
      blocker: code ? "blocked" : undefined,
      inputId: input?.id,
      stopRevision: revision,
    });
    const effectiveCode = code || (result.allowed ? undefined : result.code);
    if (!input?.workId && (result.allowed || effectiveCode === "DISPATCHER_STOPPED")) {
      const target = workspaceMail.directory().find((entity) => sameLane(entity, c));
      blockingWork = target
        ? workspaceMail.activeWorks().find(
            (w) => w.to === target.id && workspaceMail.blocksRecipient(w),
          )
        : undefined;
      if (blockingWork) {
        const waiting = ["waiting_owner", "waiting_children"].includes(blockingWork.status);
        detail = waiting
          ? "Worker release is not confirmed for this waiting work item; agent must verify the saved wait binding."
          : "Completion of this work item is not confirmed; agent must verify the saved outcome.";
        result = { allowed: false, code: waiting ? "TASK_BLOCKED" : "RESULT_UNKNOWN", reason: detail };
      }
    }
    if (!result.allowed && result.code === "TASK_BLOCKED" && !detail)
      detail = boundTaskHoldDetail(store, workspaceMail, c);
    let eligibility =
      stopped ||
      eligibilityDecision(
        result.allowed ? "READY" : blockingWork ? result.code : code || result.code,
        revision,
        detail,
      );
    if (!stopped && blockingWork) eligibility = workEligibility(eligibility, blockingWork, c);
    return result.allowed
      ? { ...result, eligibility }
      : { ...result, code: eligibility.code, reason: eligibility.reason, eligibility };
  }

  // Protocol binding only. Question presence is not task necessity or permission.
  function nativeQuestionCurrent(c: Conversation, r: NativeQuestion, allowRunning = false): boolean {
    try {
      const e = c.currentExecution,
        b = c.executionBinding,
        input = store.activeInput(c.id);
      const inputRowid = r.inputId ? store.messageRowid(c.id, r.inputId) : null;
      const lastOwner = store.findLastMessageMetadataWithRowid(
        c.id,
        (m) => m.role === "user" && !m.sender && !m.workId,
      );
      const owner = lastOwner?.message.id || null;
      return (
        !state.shuttingDown &&
        !lanes.isChanging(c.id) &&
        !lanes.isFinishing(c.id) &&
        !lanes.isRecovering(c.id) &&
        lanes.getAgent(c.id) === r.agent &&
        r.conversationId === c.id &&
        !!r.identity &&
        sameSettingsIdentity(settingsIdentity(c), r.identity) &&
        !!r.nativeSessionId &&
        r.nativeSessionId === c.nativeId &&
        !!r.turnId &&
        !!r.inputId &&
        inputRowid !== null &&
        (!lastOwner || lastOwner.rowid <= inputRowid) &&
        Object.hasOwn(r, "ownerInputId") &&
        r.ownerInputId === owner &&
        (c.status === "waiting_owner" || (allowRunning && c.status === "running")) &&
        !c.error &&
        store.profileState(c.profile).authError !== true &&
        e?.version === 1 &&
        e.conversationId === c.id &&
        e.phase === "running" &&
        e.nativeSessionId === c.nativeId &&
        e.inputId === r.inputId &&
        e.turnId === r.turnId &&
        !["conflict", "unconfirmed"].includes(e.startStatus) &&
        matchesStrictExecutionBinding(c, b) &&
        !b.pendingInputId &&
        input?.id === r.inputId &&
        input.conversationId === c.id &&
        input.nativeTurnId === r.turnId &&
        ["sending", "accepted"].includes(input.status) &&
        !input.completionPending &&
        (!input.taskId || input.taskId === c.activeTaskId)
      );
    } catch {
      return false;
    }
  }

  async function workspaceTick() {
    if (workspaceMail.busy || workspaceMail.stopped || state.shuttingDown) return;
    workspaceMail.busy = true;
    let changed = false;
    try {
      // Priority 1: Retire obsolete parentWake receipts, then run proven parentWake before scheduled checks and incoming mail.
      const isBusy = (cid: string) => lanes.isRuntimeBusy(cid);
      for (const c of store.conversations()) {
        if (reconcileRetiredParentWake(store, workspaceMail, c.id, { isConversationBusy: isBusy }).length > 0) {
          notify(c.id, true);
          changed = true;
        }
      }
      workspaceMail.unblockParents();
      for (const w of workspaceMail.activeWorks()) {
        if (
          w.origin === "chat" ||
          w.kind !== "task" ||
          w.status !== "dispatched" ||
          !w.autoDispatch ||
          !w.messageId ||
          !w.conversationId
        ) {
          continue;
        }
        if (lanes.isRuntimeBusy(w.conversationId)) continue;
        const queuedMsg = store.message(w.messageId);
        if (
          !queuedMsg ||
          queuedMsg.status !== "queued" ||
          queuedMsg.nativeTurnId ||
          queuedMsg.completionPending === true
        ) {
          continue;
        }
        if (!autoAdmittedInput(store.db, queuedMsg)) {
          if (workspaceMail.requeueUnstartedDispatched(w.id, queuedMsg.id)) {
            const conv = store.get(w.conversationId);
            if (conv.status === "queued" && !nextQueued(store, conv.id)) {
              patch(conv.id, {
                status: conv.ownerStop?.stopped ? "paused_by_owner" : "idle",
                error: null,
                retryAt: null,
              });
            }
            notify(w.conversationId);
            changed = true;
          }
        }
      }
      const handoverFrozen = state.handoverFrozen === true;
      // Priority 2: Due scheduled owner-task checks run before background incoming colleague mail (109-P1-04).
      if (!handoverFrozen) {
        for (const id of ownerTasks.disposition.tick()) {
          notify(id, true);
          setImmediate(() => void ctx.turnEngine.pump(id));
        }
      }
      // Priority 3: Background incoming colleague mail auto-dispatch (skipped while handover is frozen).
      const autoDispatch = dispatcher.autoDispatchState();
      if (!handoverFrozen && autoDispatch.enabled && !dispatcher.stopped && cfg.dispatcherEnabled !== false) {
        const stopRequeueReason = UNSTARTED_STOP_REQUEUE_REASON;
        const autoCandidates = workspaceMail
          .activeWorks()
          .filter(
            (w) =>
              w.origin !== "chat" &&
              w.kind === "task" &&
              w.status === "queued" &&
              ((!w.messageId && !w.autoDispatch) ||
                (!!w.autoDispatch &&
                  !!w.conversationId &&
                  (["continue", "waiting_children"].includes(w.report?.status || "") ||
                    (!w.report &&
                      (resolveWorkReasonCode(w, store.db) === "owner_resume_authorized" ||
                        resolveWorkReasonCode(w, store.db) === "unstarted_stop_requeue" ||
                        w.reason === stopRequeueReason))))) &&
              workspaceMail.workRowId(w.id) > autoDispatch.cutoffWorkRowId,
          )
          .sort(
            (a, b) =>
              workspaceMail.workRowId(a.id) - workspaceMail.workRowId(b.id) ||
              a.createdAt - b.createdAt,
          );
        const dispatchedTargets = new Set<string>();
        for (const candidate of autoCandidates) {
          if (state.shuttingDown || workspaceMail.stopped || dispatcher.stopped) break;
          if (dispatchedTargets.has(candidate.to)) continue;
          try {
            const target = workspaceMail.entity(candidate.to);
            const spec = target.present ? entitySpec(target) : undefined;
            if (!spec || spec.archived || !spec.available) continue;
            if (workspaceMode(spec) !== "auto") continue;
            const effectiveCutoffRowId = autoDispatch.cutoffWorkRowId;
            let ownerConversationId: string | undefined;
            let ownerTaskId: string | undefined;
            let ownerInputId: string | undefined;
            let rootStopped = false;
            if (candidate.parent) {
              let anc: string | null = candidate.parent;
              const seen = new Set<string>();
              while (anc && !seen.has(anc)) {
                seen.add(anc);
                const parentWork = workspaceMail.get(anc);
                if (["completed", "cancelled", "uncertain"].includes(parentWork.status)) {
                  rootStopped = true;
                  break;
                }
                if (parentWork.origin === "chat" && parentWork.conversationId) {
                  const rootChat = store.get(parentWork.conversationId);
                  if (laneStopDecision(rootChat, true)) {
                    rootStopped = true;
                    break;
                  }
                  ownerConversationId = rootChat.id;
                  if (parentWork.id === candidate.parent) {
                    ownerTaskId = parentWork.id;
                    ownerInputId = latestOwnerInstructionId(store, rootChat.id, parentWork.id) || undefined;
                  }
                  break;
                }
                anc = parentWork.parent;
              }
            }
            if (rootStopped) continue;
            const laneChats = store.conversations().filter((v) => sameLane(v, target) && !v.released);
            if (
              laneChats.some(
                (v) =>
                  lanes.isRuntimeBusy(v.id) ||
                  ["running", "queued", "reconciling"].includes(v.status) ||
                  !!laneStopDecision(v, true),
              )
            )
              continue;
            let attachedConversationId: string | null = null;
            {
              const recipient = await workspaceConversation(spec, candidate);
              if (!recipient || lanes.isRuntimeBusy(recipient.id)) continue;
              const postLaneChats = store.conversations().filter((v) => sameLane(v, target) && !v.released);
              if (
                postLaneChats.some(
                  (v) =>
                    lanes.isRuntimeBusy(v.id) ||
                    ["running", "queued", "reconciling"].includes(v.status) ||
                    !!laneStopDecision(v, true),
                )
              )
                continue;
              const freshRecipient = store.get(recipient.id);
              if (!["idle", "completed"].includes(freshRecipient.status)) continue;
              if (store.queuedMessages(freshRecipient.id).length > 0) continue;
              if (laneStopDecision(freshRecipient, true)) continue;
              if (!incomingAdmission(freshRecipient.id, undefined, false, true).allowed) continue;
              const expectedStopRev = stopRevision(continuationStopSnapshot(freshRecipient, true));
              if (!expectedStopRev) continue;
              const mid = workspaceMail.attachAutoDispatch(
                candidate.id,
                freshRecipient.id,
                () => {
                  const freshAuto = dispatcher.autoDispatchState();
                  if (
                    !freshAuto.enabled ||
                    freshAuto.since !== autoDispatch.since ||
                    freshAuto.cutoffWorkRowId !== autoDispatch.cutoffWorkRowId ||
                    dispatcher.stopped ||
                    workspaceMail.stopped
                  )
                    throw Error("Auto-dispatch is disabled");
                  if (workspaceMode(spec) !== "auto") throw Error("Project is paused by owner");
                  const fresh = store.get(freshRecipient.id);
                  if (
                    lanes.isRuntimeBusy(fresh.id) ||
                    !["idle", "completed"].includes(fresh.status) ||
                    store.queuedMessages(fresh.id).length > 0
                  )
                    throw Error("Lane is busy");
                  if (ownerConversationId && laneStopDecision(store.get(ownerConversationId), true))
                    throw Error("Root lane is stopped");
                  if (
                    laneStopDecision(fresh, true) ||
                    stopRevision(continuationStopSnapshot(fresh, true)) !== expectedStopRev
                  )
                    throw Error("Stop state changed");
                  admitIncomingDelivery(
                    store,
                    workspaceMail,
                    fresh.id,
                    () => incomingAdmission(fresh.id, undefined, false, true),
                    () => true,
                  );
                },
                {
                  expectedStopRevision: expectedStopRev,
                  policyUpdatedAt: autoDispatch.updatedAt,
                  autoDispatchSince: autoDispatch.since,
                  cutoffWorkRowId: effectiveCutoffRowId,
                  ownerConversationId,
                  ownerInputId,
                  ownerTaskId,
                },
              );
              if (mid) attachedConversationId = freshRecipient.id;
            }
            if (attachedConversationId) {
              dispatchedTargets.add(candidate.to);
              notify(attachedConversationId);
              setImmediate(() => void ctx.turnEngine.pump(attachedConversationId!));
            }
          } catch (error: any) {
            const message = String(error?.message || error || "").trim();
            if (message) {
              try {
                const current = workspaceMail.get(candidate.id);
                if (
                  current.status === "queued" &&
                  !current.messageId &&
                  !current.autoDispatch &&
                  current.reason !== message
                ) {
                  workspaceMail.save({ ...current, reason: message, updatedAt: Date.now() });
                  changed = true;
                }
              } catch {}
            }
          }
        }
      }
      // Owner continuations use the ordinary durable chat queue, not mail dispatch.
      // Retry the wake after a lost callback/restart; pump enforces pause and single-flight.
      for (const c of store.conversations()) {
        reconcileRetiredSelfContinue(store, c.id);
        if (reconcileRetiredParentWake(store, workspaceMail, c.id, { isConversationBusy: isBusy }).length > 0) {
          notify(c.id, true);
          changed = true;
        }
        const queued = nextQueued(store, c.id);
        if (queued && (!queued.workId || isDirectOwnerInput(queued) || autoAdmittedInput(store.db, queued)))
          setImmediate(() => void ctx.turnEngine.pump(c.id));
      }
      const specs = allEntities();
      workspaceMail.sync(specs);
    } catch (e: any) {
      workspaceMail.registryError = e.message;
      changed = true;
    } finally {
      workspaceMail.busy = false;
      if (changed) notify("", true);
    }
  }

  return {
    accountChoice,
    workspaceMode,
    workspaceBlocked,
    dispatchHeld,
    workspaceConversation,
    assertCurrentEntity,
    checkpointWorkspace,
    incomingEnvironment,
    incomingAdmission,
    nativeQuestionCurrent,
    workspaceTick,
  };
}
