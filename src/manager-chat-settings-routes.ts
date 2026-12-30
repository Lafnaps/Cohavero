import type http from "node:http";
import { randomUUID } from "node:crypto";
import type { LiveModelEntry } from "./live-model-catalog.ts";
import type { Conversation } from "./types.ts";
import type { ManagerContext } from "./manager-context.ts";
import { hasActiveTaskContinuation } from "./task-disposition.ts";
import { json } from "./http.ts";
import { profilesForEngine } from "./catalog.ts";
import { buildExternalRunSnapshot, observeExternalProcesses } from "./external-session-observer.ts";
import { profileCanAttempt } from "./gemini-profiles.ts";
import {
  geminiProfileBinding,
  sameGeminiProfile,
  geminiSettingsView,
  geminiProfileCatalog,
  geminiRequestedPatch,
} from "./gemini-integration.ts";
import { CodexAgent } from "./codex.ts";
import { ClaudeAgent } from "./claude-sdk.ts";
import { checkedEffort } from "./effort.ts";
import { checkedCodexSpeed, codexSpeedLabels, requestedTier, type SpeedCatalog } from "./codex-speed.ts";
import { planModelChange } from "./live-model-catalog.ts";
import { accountQueuedInput } from "./account-queued-input.ts";
import { nextQueued } from "./delivery.ts";
import { isLaneEffectivelyStopped } from "./owner-stop-store.ts";
import {
  executeSwitchEngine, SavedSessionChangedError, SavedSessionUnavailableError, sessionExternalOrUnknown, switchProfiles,
  unstartedSessionQueueSize,
} from "./switch-engine.ts";
import { executeRotateSession } from "./session-rotate.ts";
import { executeUnarchiveCodexSession } from "./codex-unarchive.ts";
import { assertNoHygieneBarrier } from "./hygiene-lock.ts";
import { CommandRejectedError } from "./command-errors.ts";
import { isCyberPolicyIncomingWork } from "./workflow/cyber-policy.ts";

/**
 * Handles per-conversation settings, model/effort/speed, account/profile selection,
 * and engine-switch routes delegated from `handleManagerChatRoute`.
 */
export async function handleManagerChatSettingsRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  parts: string[],
  id: string,
  c: Conversation,
  ctx: ManagerContext,
): Promise<boolean> {
  const {
    cfg,
    store,
    workspaceMail,
    ownerTasks,
    projectCatalog,
    geminiCliCatalog,
    liveModelCatalog,
    lanes,
    body,
    conversationProfile,
    assertNotChanging,
    entitySpec,
    isProjectStopped,
    continuationStopRevision,
    laneStopDecision,
    accountSelectionPendingInput,
    notify,
    event,
    patch,
  } = ctx;
  const codexAgentClass = ctx.codexAgentClass ?? CodexAgent;
  const resumeQueuedInputs = () => {
    const current = store.get(id);
    const next = nextQueued(store, id);
    if (!next || next.taskDispatch) return;
    if (!isLaneEffectivelyStopped(store.db, current) && !isProjectStopped(current)) {
      setImmediate(() => {
        if (parts[3] === "unarchive-native-session") {
          const latest = store.get(id);
          if (latest.status !== "idle" || latest.engine !== current.engine || latest.profile !== current.profile ||
              latest.nativeId !== current.nativeId || isLaneEffectivelyStopped(store.db, latest) || isProjectStopped(latest) ||
              !unstartedSessionQueueSize(store, latest)) return;
        }
        const ready = nextQueued(store, id);
        if (ready?.id === next.id && !ready.taskDispatch) void ctx.turnEngine.pump(id);
      });
    }
  };

  if (req.method === "POST" && parts[3] === "settings") {
    assertNotChanging(id);
    if (lanes.isStarting(id) || lanes.isRecovering(id))
      throw new Error("Session connection or recovery is still in progress");
    const data = await body(req);
    assertNotChanging(id);
    if (lanes.isStarting(id) || lanes.isRecovering(id))
      throw new Error("Session connection or recovery is still in progress");
    // This route changes future policy only. Re-read after body(), since the
    // active session, policy or task may have changed while awaiting bytes.
    const current = store.get(id);
    if (data.gemini !== undefined) {
      if (Object.keys(data).some((key) => key !== "gemini"))
        throw Error("Save Gemini settings separately from work policy");
      const roots = geminiProfileBinding(cfg, current);
      if (current.profileBinding && !sameGeminiProfile(current.profileBinding, roots))
        throw Object.assign(Error("Gemini configured profile roots changed"), { status: 409 });
      const changes = geminiRequestedPatch(
        current,
        data.gemini,
        geminiProfileCatalog(store.conversations(), roots),
        { reader: geminiCliCatalog, profile: roots },
      );
      patch(id, {
        ...changes,
        ...(changes.geminiModelSelection ? { profileBinding: roots } : {}),
        geminiSettingsRevision: randomUUID(),
      });
      // Metadata only. A later separately admitted prompt reads fresh requested settings.
      json(res, 200, {
        ok: true,
        applies: "next_turn",
        geminiSettings: geminiSettingsView(store.get(id)),
      });
      return true;
    }
    const identity = (value: typeof c) => ({
      engine: value.engine,
      profile: value.profile,
      nativeId: value.nativeId,
    });
    const settings = (value: typeof c) => ({
      ...identity(value),
      pool: value.pool,
      quotaMode: value.quotaMode || "pool",
      quotaReserve: value.quotaReserve !== false,
      // Read-only transition compatibility field for open legacy clients; continuation is task-scoped (SEQ 109).
      autoContinue: value.activeTaskId ? hasActiveTaskContinuation(ownerTasks.current(value.id)) : false,
    });
    // SEQ 109: Stale clients attempting to toggle chat-level autoContinue receive an atomic 409
    // with zero partial writes to pool/quotaMode/quotaReserve.
    if (data.autoContinue !== undefined) {
      json(res, 409, {
        ok: false,
        code: "CONTINUATION_MOVED_TO_TASK",
        errorKey: "settings.CONTINUATION_MOVED_TO_TASK",
        errorParams: {},
        error:
          "Continuation mode moved from chat settings to the task (chosen when sending a message). Refresh the page; pool and quota settings were not changed.",
        capabilities: { perInputContinuation: true, scheduledContinue: true },
        settings: settings(current),
        notAccepted: true,
      });
      return true;
    }
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const conflict = () =>
      Object.assign(
        Error("Settings or session changed. Check saved state before retrying."),
        { status: 409 },
      );
    if (!same(identity(c), identity(current))) throw conflict();
    const prior = settings(c),
      fresh = settings(current);
    for (const key of ["pool", "quotaMode", "quotaReserve"] as const)
      if (data[key] !== undefined && !same(prior[key], fresh[key])) throw conflict();
    if (data.previous !== undefined) {
      if (!data.previous || typeof data.previous !== "object") throw conflict();
      for (const key of ["engine", "profile", "nativeId", "pool", "quotaMode", "quotaReserve"] as const)
        if (!same(data.previous[key], fresh[key])) throw conflict();
    }
    const all = ctx.allProfiles ? ctx.allProfiles() : profilesForEngine(cfg, current.engine);
    const allowed =
      current.engine === "gemini"
        ? [current.profile]
        : all
            .filter(
              (p) =>
                p.engine === current.engine &&
                p.hasLogin &&
                p.provider === all.find((x) => x.id === current.profile)?.provider,
            )
            .map((p) => p.id);
    if (data.pool !== undefined && !Array.isArray(data.pool))
      throw Error("Invalid account pool");
    const pool = data.pool !== undefined ? ([...new Set(data.pool)] as string[]) : current.pool;
    if (!pool.length || pool.some((p) => !allowed.includes(p)))
      throw Error("Invalid account pool");
    if (!pool.includes(current.profile))
      throw Error("Current account must remain in the pool until switched");
    // Goals belong to owner tasks; saving policy must never rewrite/reopen one.
    if (data.task !== undefined && data.task !== current.task)
      throw Error("Change the goal in the task card or with a new message");
    if (data.quotaMode !== undefined && !["fixed", "pool"].includes(data.quotaMode))
      throw Error("Unknown quota mode");
    if (current.engine === "gemini" && data.quotaMode !== undefined && data.quotaMode !== "fixed")
      throw Error("Automatic account pooling is not enabled for Gemini");
    if (data.quotaReserve !== undefined && typeof data.quotaReserve !== "boolean")
      throw Error("Invalid quota reserve value");
    // No await or execution side effect between validation and this narrow
    // atomic update: running/queued/pumping/finishing and owner pauses are preserved.
    store.update(id, {
      pool,
      quotaMode: data.quotaMode ?? current.quotaMode ?? "pool",
      quotaReserve: data.quotaReserve ?? current.quotaReserve ?? true,
    });
    notify(id, true);
    json(res, 200, { ok: true, settings: settings(store.get(id)), applies: "future_policy" });
    return true;
  }

  if (req.method === "POST" && parts[3] === "next-model") {
    const data = await body(req);
    const current = store.get(id);
    assertNotChanging(id);
    const prof = conversationProfile(current);
    let catalogModels: LiveModelEntry[] = [];
    try {
      const cat = await liveModelCatalog.readForConversation(current, store.conversations(), {
        activeAgent: lanes.getAgent(id),
      });
      catalogModels = cat.models;
    } catch {}

    const nextModel = data.model !== undefined ? String(data.model || "").trim() : current.model;
    if (!nextModel || nextModel.length > 240 || /[\x00-\x1f]/.test(nextModel))
      throw Object.assign(Error("Specify a valid model ID"), { status: 400 });
    if (prof?.local && nextModel !== prof.model && !catalogModels.some((m) => m.id === nextModel))
      throw Object.assign(Error("Model ID was not found on the local server"), { status: 400 });

    const entry = catalogModels.find((m) => m.id === nextModel);
    const currentEntry = catalogModels.find((m) => m.id === current.model) || null;
    let nextEffort = current.effort;
    let nextSpeed: Conversation["codexSpeed"] | undefined;
    let adjustments: ReturnType<typeof planModelChange>["changes"] = [];
    if (data.effort !== undefined) {
      const reqEff = String(data.effort ?? "").trim();
      if (reqEff === "" && entry && entry.efforts.length === 0) {
        nextEffort = "";
      } else if (entry && entry.efforts.length > 0) {
        if (!entry.efforts.includes(reqEff))
          throw Object.assign(Error(`Effort ${reqEff} is not supported by model ${nextModel}`), {
            status: 400,
            errorKey: "settings.effort",
            errorParams: { model: nextModel, effort: reqEff },
          });
        nextEffort = reqEff;
      } else if (prof?.local) {
        throw Object.assign(Error(`Local model ${nextModel} does not support effort configuration`), {
          status: 400,
          errorKey: "settings.noEffort",
          errorParams: { model: nextModel },
        });
      } else {
        nextEffort = checkedEffort(current.engine, reqEff);
      }
    } else if (entry) {
      const plan = planModelChange(current, entry, currentEntry);
      nextEffort = plan.nextEffort;
      nextSpeed = plan.nextSpeed;
      adjustments = plan.changes;
    }

    const updates: Partial<Conversation> = {
      model: nextModel,
      effort: nextEffort,
      ...(nextSpeed !== undefined ? { codexSpeed: nextSpeed } : {}),
      ...(current.engine === "gemini"
        ? {
            geminiModelSelection: null,
            geminiSettingsRevision: randomUUID(),
            ...(current.profileBinding ? {} : { profileBinding: geminiProfileBinding(cfg, current) }),
          }
        : {}),
    };
    store.update(id, updates);
    notify(id, true);
    event(
      id,
      "settings",
      `Next turn settings: ${nextModel}${nextEffort ? " · " + nextEffort : ""}`,
    );
    json(res, 200, {
      ok: true,
      applies: "next_turn",
      model: nextModel,
      effort: nextEffort,
      ...(nextSpeed !== undefined ? { codexSpeed: nextSpeed } : {}),
      adjustments,
      ...(current.engine === "gemini" ? { geminiSettings: geminiSettingsView(store.get(id)) } : {}),
    });
    return true;
  }

  if (req.method === "POST" && parts[3] === "effort") {
    const data = await body(req);
    if (c.engine === "gemini") throw Error("Use exact Gemini settings revision");
    const effort = checkedEffort(c.engine, data.effort);
    store.update(id, { effort });
    notify(id);
    event(id, "settings", "Next step effort: " + effort);
    json(res, 200, { effort, applies: "next_turn" });
    return true;
  }

  if (parts[3] === "speed" && ["GET", "POST"].includes(req.method || "")) {
    if (c.engine !== "codex" && c.engine !== "claude")
      throw Object.assign(Error("Speed selection is only available for Codex and Claude"), {
        status: 400,
      });
    const profile = conversationProfile(c);
    const agent = lanes.getAgent(id);
    const catalog = async (): Promise<SpeedCatalog> => {
      if (profile?.local) return { status: "local", tiers: [] };
      if (c.engine === "claude") {
        try {
          const live = await liveModelCatalog.readForConversation(c, store.conversations());
          const entry = live.models.find((m) => m.id === c.model);
          if (entry) {
            return entry.speedTiers.some((t) => t.id === "fast")
              ? { status: "advertised", tiers: ["fast"] }
              : { status: "advertised", tiers: [] };
          }
        } catch {}
        return { status: "unverified", tiers: [], reason: "Claude catalog is temporarily unavailable." };
      }
      if (agent instanceof codexAgentClass && !agent.closed) return agent.speedCatalog(c.model);
      return {
        status: "unverified",
        tiers: [],
        reason:
          "Availability will be checked before the next turn; session is not currently connected in web.",
      };
    };
    if (req.method === "GET") {
      let info: SpeedCatalog;
      try {
        info = await catalog();
      } catch (error: any) {
        info = { status: "unverified", tiers: [], reason: String(error.message) };
      }
      json(res, 200, {
        ...info,
        selected: c.codexSpeed ?? "inherit",
        model: c.model,
        profile: c.profile,
      });
      return true;
    }
    const data = await body(req);
    if (c.engine === "claude" && data.codexSpeed === "ultrafast")
      throw Object.assign(Error("Ultrafast is not supported for Claude"), { status: 400 });
    const speed =
      c.engine === "claude"
        ? ["inherit", "default", "fast"].includes(String(data.codexSpeed ?? "inherit"))
          ? (String(data.codexSpeed ?? "inherit") as "inherit" | "default" | "fast")
          : (() => {
              throw Object.assign(Error("Unsupported Claude speed mode"), {
                status: 400,
              });
            })()
        : checkedCodexSpeed(c.engine, data.codexSpeed);
    assertNotChanging(id);
    if (
      data.profile !== c.profile ||
      data.model !== c.model ||
      data.previous !== (c.codexSpeed ?? "inherit")
    )
      throw Object.assign(Error("Settings changed. Reopen chat settings."), {
        status: 409,
      });
    if (!profile && !cfg.testMode) throw Error("Profile is unavailable");
    // Saving an offline preference does not start a model or change a RUN.
    // A live, known catalog rejects an unsupported accelerated selection.
    const info = speed === "fast" || speed === "ultrafast" ? await catalog() : null;
    if (info && info.status !== "unverified") {
      if (c.engine === "claude") {
        if (!info.tiers.includes("fast"))
          throw Object.assign(Error(`Fast mode is not supported by model ${c.model}`), {
            status: 400,
            errorKey: "settings.fast",
            errorParams: { model: c.model },
          });
      } else {
        requestedTier(speed, info);
      }
    }
    const current = store.get(id);
    assertNotChanging(id);
    if (
      current.profile !== c.profile ||
      current.model !== c.model ||
      (current.codexSpeed ?? "inherit") !== (c.codexSpeed ?? "inherit")
    )
      throw Object.assign(
        Error("Settings changed during verification. Reopen chat settings."),
        { status: 409 },
      );
    store.update(id, { codexSpeed: speed });
    // Existing native turns retain their tier; the next start reads this value.
    if (agent instanceof codexAgentClass || agent instanceof ClaudeAgent) {
      agent.conversation.codexSpeed = speed;
    }
    notify(id);
    event(id, "settings", "Next web turn speed selected: " + codexSpeedLabels[speed]);
    json(res, 200, {
      codexSpeed: speed,
      applies: "next_web_turn",
      verified: info?.status === "advertised",
    });
    return true;
  }

  if (req.method === "GET" && parts[3] === "account-selection") {
    const before = store.get(id),
      observed = await ctx.sessions.currentSessionForConversation(before, true),
      actual = store.get(id);
    let currentInput: { inputId: string; workId: string } | null = null,
      resumeAllowed = false,
      reason: string | undefined;
    try {
      if (
        JSON.stringify(actual) !== JSON.stringify(before) ||
        observed.identity.conversationId !== id ||
        observed.execution.kind === "unknown"
      )
        throw Error("Current conversation or worker changed. Refresh details.");
      if (accountSelectionPendingInput(actual))
        throw Error(
          "Previous input has no confirmed worker completion; account change held.",
        );
      const queued = accountQueuedInput(store, actual, undefined, continuationStopRevision(actual));
      if (queued) {
        const hold = laneStopDecision(actual, true),
          admission = ctx.dispatch.incomingAdmission(id, queued, false, false, undefined, false, true);
        if (hold) throw Error(hold.reason);
        if (!admission.allowed) throw Error(admission.reason);
        currentInput = { inputId: queued.id, workId: queued.workId! };
        resumeAllowed = true;
      }
    } catch (error) {
      reason = (error as Error).message;
    }
    json(res, 200, {
      conversationId: id,
      controlRevision: observed.controlRevision,
      currentInput,
      resumeAllowed,
      ...(reason ? { reason } : {}),
    });
    return true;
  }

  if (req.method === "POST" && parts[3] === "model") {
    const data = await body(req),
      cur = store.get(id);
    await ctx.sessions.checkSettingLifecycle(cur, data);
    assertNotChanging(id);
    ctx.dispatch.assertCurrentEntity(cur);
    const sameProfileNoResume = !data.resumeInputId && String(data.profile || cur.profile) === cur.profile;
    const blockingWorks = workspaceMail
      .activeWorksForConversation(id)
      .filter((w) => w.status === "uncertain" || (w.origin !== "chat" && w.status === "waiting_owner"));
    const blockingWorkPreventsModelChange =
      blockingWorks.length > 0 &&
      !(sameProfileNoResume && blockingWorks.every((w) => isCyberPolicyIncomingWork(w, cur, blockingWorks)));
    const waitingOwnerBlocked =
      cur.status === "waiting_owner" &&
      (lanes.hasPendingRequests(id) ||
        store.hasActiveOrQueuedMessage(id) ||
        blockingWorkPreventsModelChange);
    if (
      lanes.isBusy(id, { includeRequests: true }) ||
      ["running", "reconciling", "retry_wait"].includes(cur.status) ||
      waitingOwnerBlocked ||
      accountSelectionPendingInput(cur)
    )
      throw new CommandRejectedError(
        blockingWorkPreventsModelChange ? "INCOMING_WORK_UNCONFIRMED" : "BUSY",
        "Finish the current turn and queued messages first",
        409,
      );
    const all = profilesForEngine(cfg, cur.engine),
      from = all.find((p) => p.id === cur.profile),
      to = all.find((p) => p.id === data.profile && p.engine === cur.engine);
    if (!to || !profileCanAttempt(to) || !from) throw Error("Profile is unavailable");
    if (cur.engine === "gemini") throw Error("Use exact Gemini settings revision");
    const model = String(data.model || to.model || "");
    if (!model || model.length > 240 || /[\x00-\x1f]/.test(model)) throw Error("Specify a model ID");
    if (to.local && model !== to.model)
      throw Error("Model ID must match the connection");
    await ctx.accountOps.applyAccountSelection(cur, to, model, data);
    json(res, 200, {
      ok: true,
      conversationId: id,
      ...(!data.resumeInputId ? { nativeStarted: false } : {}),
      resumeRequested: !!data.resumeInputId,
      inputId: data.resumeInputId || null,
    });
    return true;
  }

  if (req.method === "POST" && parts[3] === "switch-profile") {
    assertNotChanging(id);
    if (lanes.isStarting(id)) throw new Error("Session connection is still in progress");
    const data = await body(req);
    await ctx.sessions.checkSettingLifecycle(store.get(id), data);
    assertNotChanging(id);
    const current = store.get(id);
    if (["running", "queued", "waiting_owner"].includes(current.status) || lanes.isBusy(id))
      throw new Error("Stop the current task first");
    const all = profilesForEngine(cfg, current.engine);
    const target = all.find((p) => p.id === data.profile);
    const from = all.find((p) => p.id === current.profile);
    if (
      !target ||
      !from ||
      !profileCanAttempt(target) ||
      !current.pool.includes(target.id) ||
      target.provider !== from.provider
    )
      throw Error("Pool account binding is unavailable");
    await ctx.accountOps.applyAccountSelection(current, target, current.model, data, true);
    json(res, 200, { ok: true });
    return true;
  }

  if (req.method === "POST" && parts[3] === "switch-engine") {
    assertNotChanging(id);
    assertNoHygieneBarrier(lanes);
    if (lanes.isStarting(id) || lanes.isRecovering(id))
      throw Object.assign(Error("Session connection or recovery is still in progress"), { status: 409, notAccepted: true });
    const data = await body(req);
    assertNotChanging(id);
    assertNoHygieneBarrier(lanes);
    if (lanes.isStarting(id) || lanes.isRecovering(id))
      throw Object.assign(Error("Session connection or recovery is still in progress"), { status: 409, notAccepted: true });
    lanes.setChanging(id, true);
    let result;
    try {
      result = await executeSwitchEngine({
        store,
        cfg,
        chatId: id,
        request: data,
        isBusy: (cid) =>
          lanes.isBusy(cid, {
            ignoreChanging: cid === id,
            includeLiveTurn: true,
            includeRequests: true,
            includeAssignment: true,
          }) || Boolean(ctx.workerPool?.hasActiveForConversation(cid)),
        activeAudit: (cid) => ctx.sidecarAudit?.activeSummaryForConversation(cid) ?? null,
        entitySpec,
        allProfiles: () => switchProfiles(cfg, ctx.allProfiles),
        readCurrentSession: (conv) =>
          ctx.sessions.currentSessionForConversation(conv, true, false, {
            ignoreOwnChanging: conv.id === id,
            observeExternalProcesses: true,
          }),
        readTargetSession: async (target) => {
          const candidate = {...store.get(id), ...target};
          const observed = await ctx.sessions.currentSessionForConversation(candidate, true, false, {
            ignoreOwnChanging: true, observeExternalProcesses: true,
          });
          // The conversation projector reloads the stored binding. If it observed the outgoing
          // session, project a fresh process sample with the saved binding as the explicit fallback.
          const identity = observed.identity;
          if (sessionExternalOrUnknown(observed) || !identity ||
              (identity.engine === target.engine && identity.profile === target.profile &&
               identity.nativeSessionId?.toLowerCase() === target.nativeId.toLowerCase())) return observed;
          const sample = await (ctx.observeExternalProcesses ?? observeExternalProcesses)();
          return ctx.readProjection(() => ctx.sessions.currentSessionForSpec(
            entitySpec(candidate) ?? ctx.sessions.personalSessionSpec(candidate),
            buildExternalRunSnapshot(sample), candidate, undefined, {ignoreOwnChanging: true},
          ));
        },
        onCommitInTransaction: ({queuedInputsPending}) => {
          ownerTasks.disposition.revokeContinuation(id, "engine_switch",
            queuedInputsPending ? {preserveQueuedJournal: true} : undefined);
        },
        closeIdleAgent: async (cid) => {
          // S1S8-P1-04: Await full adapter close BEFORE deleting from LaneRuntime; propagate errors cleanly.
          const existing = lanes.getAgent(cid);
          if (existing) {
            await existing.close();
            lanes.deleteAgent(cid, existing);
          }
        },
        refreshCatalog: () => {
          projectCatalog.refresh();
        },
        readTargetModelCatalog: async (engine, profileId) => {
          try {
            return await liveModelCatalog.readForEngineProfile(engine, profileId, store.conversations());
          } catch {
            return null;
          }
        },
        startHandoffTurn: (cid) => {
          setImmediate(() => void ctx.turnEngine.pump(cid));
        },
        isProjectStopped,
        assertNoHygieneBarrier: (target) => assertNoHygieneBarrier(lanes, target),
      }).catch((error: unknown) => {
        if (!(error instanceof SavedSessionUnavailableError || error instanceof SavedSessionChangedError)) throw error;
        // The generic HTTP failure response omits the native lookup reason.
        json(res, error.status, {
          error: error.message, code: error.code, notAccepted: error.notAccepted,
          ...(error instanceof SavedSessionUnavailableError ? {reason: error.reason} : {}),
        });
        return null;
      });
    } finally {
      lanes.setChanging(id, false);
    }
    if (!result) return true;
    if (!result.duplicate) {
      notify(id, true, result.stage === "switched");
      if (result.stage === "switched" && result.queuedInputsPending && !sessionExternalOrUnknown(result.currentSession)) {
        resumeQueuedInputs();
      }
      for (const childCid of workspaceMail.dependentWaitingChildConversations([id])) {
        if (childCid !== id) notify(childCid, true);
      }
    }
    json(res, 200, result);
    return true;
  }

  if (req.method === "POST" && (parts[3] === "rotate-session" || parts[3] === "unarchive-native-session")) {
    assertNotChanging(id);
    assertNoHygieneBarrier(lanes, {engine: c.engine, profile: c.profile, sessionId: c.nativeId});
    if (lanes.isStarting(id) || lanes.isRecovering(id))
      throw Object.assign(Error("Session connection or recovery is still in progress"), { status: 409, notAccepted: true });
    const data = await body(req);
    const beforeLock = store.get(id);
    assertNotChanging(id);
    assertNoHygieneBarrier(lanes, {engine: beforeLock.engine, profile: beforeLock.profile, sessionId: beforeLock.nativeId});
    if (lanes.isStarting(id) || lanes.isRecovering(id))
      throw Object.assign(Error("Session connection or recovery is still in progress"), { status: 409, notAccepted: true });
    lanes.setChanging(id, true);
    let result;
    try {
      const options: Omit<Parameters<typeof executeUnarchiveCodexSession>[0], "request"> = {
        store,
        cfg,
        chatId: id,
        isBusy: (cid) =>
          lanes.isBusy(cid, {
            ignoreChanging: cid === id,
            includeLiveTurn: true,
            includeRequests: true,
            includeAssignment: true,
          }) || Boolean(ctx.workerPool?.hasActiveForConversation(cid)),
        activeAudit: (cid) => ctx.sidecarAudit?.activeSummaryForConversation(cid) ?? null,
        // G159-R2-02 & G159-R2-03: Observe real external OS processes AND exclude our own changing lock
        // so controlRevision matches GET rotate-session-options on idle entity lanes.
        readCurrentSession: (conv) =>
          ctx.sessions.currentSessionForConversation(conv, true, false, {
            ignoreOwnChanging: conv.id === id,
            observeExternalProcesses: true,
          }),
        assertNoHygieneBarrier: (target) => assertNoHygieneBarrier(lanes, target),
        closeIdleAgent: async (cid) => {
          const existing = lanes.getAgent(cid);
          if (existing) {
            await existing.close();
            lanes.deleteAgent(cid, existing);
            return true;
          }
          return false;
        },
      };
      result = parts[3] === "unarchive-native-session"
        ? await executeUnarchiveCodexSession({ ...options, request: data, isProjectStopped })
        : await executeRotateSession({
            ...options, request: data, entitySpec,
            onCommitInTransaction: ({queuedInputsPending}) => {
              ownerTasks.disposition.revokeContinuation(id, "session_rotate",
                queuedInputsPending ? {preserveQueuedJournal: true} : undefined);
            },
            refreshCatalog: () => { projectCatalog.refresh(); },
          });
    } finally {
      lanes.setChanging(id, false);
    }
    notify(id, true, true);
    if (result.queuedInputsPending && !sessionExternalOrUnknown(result.currentSession)) resumeQueuedInputs();
    if (parts[3] === "rotate-session") {
      for (const childCid of workspaceMail.dependentWaitingChildConversations([id])) {
        if (childCid !== id) notify(childCid, true);
      }
    }
    json(res, 200, result);
    return true;
  }

  return false;
}
