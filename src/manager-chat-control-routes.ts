import type http from "node:http";
import { randomUUID, createHash } from "node:crypto";
import type { Conversation } from "./types.ts";
import type { ManagerContext } from "./manager-context.ts";
import { json } from "./http.ts";
import { CommandRejectedError } from "./command-errors.ts";
import { nextQueued } from "./delivery.ts";
import { eligibilityDecision, validOwnerStop } from "./lane-availability.ts";
import {
  evaluateOwnerReconcileConfirm,
  findOrphanStreamingAssistantIdsForInputs,
} from "./owner-reconcile-confirm.ts";

/**
 * Handles per-conversation lifecycle & control routes delegated from `handleManagerChatRoute`:
 * `/permission`, `/tasks`, `/presentation`, `/steer-reviewed`, `/queue-return`, `/stop`,
 * `/scheduled-resume/now`, `/release`, `/reconcile`, `/resume`, and `/answer`.
 */
export async function handleManagerChatControlRoute(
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
    ownerStops,
    lanes,
    recentlyAnsweredRequests,
    body,
    assertNotChanging,
    ownerControlCommand,
    checkedOwnerControl,
    continuationStopRevision,
    resumeExecutionBlocker,
    notify,
    event,
    patch,
  } = ctx;

  if (parts[3] === "permission" && (req.method === "GET" || req.method === "POST")) {
    const data = req.method === "POST" ? await body(req) : null;
    const currentSession = await ctx.sessions.currentSessionForConversation(store.get(id), true);
    const actual = store.get(id),
      permissions = ctx.sessions.continuationPermissions(actual, currentSession);
    if (req.method === "GET") {
      json(res, 200, { currentSession, permissions });
      return true;
    }
    const permission = permissions.find((p) => p.scope === data.scope),
      request = permission?.request;
    if (!permission?.allowed || !request) {
      json(res, 409, {
        ok: false,
        notAccepted: true,
        error: permission?.reason || "Permission is currently unavailable.",
        currentSession,
        permissions,
      });
      return true;
    }
    // No await, input creation, native call, tick or pump within this transaction.
    store.transaction(() => {
      if (request.scope === "released_gemini") store.update(id, { released: false });
      else
        checkedOwnerControl(
          ownerStops.transitionLane(
            id,
            {
              ...ownerControlCommand(actual, "resume"),
              expectedRevision: request.expectedOwnerStopRevision!,
            },
            () => {
              if (actual.status === "paused_by_owner")
                store.update(id, { status: "idle", retryAt: null });
            },
          ),
        );
      store.event(id, "owner_permission", "Permission updated without launching", {
        scope: request.scope,
        effect: "permission_only",
      });
    });
    notify(id, true);
    json(res, 200, {
      ok: true,
      applies: "permission_only",
      scope: request.scope,
      currentSession: await ctx.sessions.currentSessionForConversation(store.get(id)),
    });
    return true;
  }

  if (parts[3] === "tasks" && req.method === "POST") {
    const data = await body(req);
    if (data.action === "new") {
      if (store.hasActiveOrQueuedMessage(id))
        throw Error("A new task can be started after the current turn finishes or stops");
      const task = ownerTasks.create(id, data.key, data.title, data.goal);
      notify(id);
      json(res, 200, { task });
      return true;
    }
    const task = ownerTasks.update(id, data, true);
    notify(id);
    json(res, 200, { task });
    return true;
  }

  if (req.method === "POST" && parts[3] === "presentation") {
    const data = await body(req);
    const change: Partial<Conversation> = {};
    if (data.title !== undefined) {
      if (
        typeof data.title !== "string" ||
        !data.title.trim() ||
        data.title.trim().length > 120
      )
        throw new CommandRejectedError("INVALID_TITLE", "Title must be between 1 and 120 characters", 400);
      change.title = data.title.trim();
    }
    if (data.pinned !== undefined) {
      if (typeof data.pinned !== "boolean")
        throw new CommandRejectedError("INVALID_INPUT", "Invalid pinned flag", 400);
      change.pinned = data.pinned;
    }
    patch(id, change);
    json(res, 200, { ok: true });
    return true;
  }

  if (req.method === "POST" && parts[3] === "steer-reviewed") {
    const data = await body(req),
      message = store.message(String(data.id));
    if (
      !message ||
      message.conversationId !== id ||
      !["steer_uncertain", "steer_reviewed"].includes(message.status)
    )
      throw Error("No steer message to review");
    store.patchMessage(message.id, { status: "steer_reviewed" });
    store.event(id, "recovery", "Owner reviewed steer message", {
      messageId: message.id,
    });
    notify(id);
    json(res, 200, { reviewed: true });
    return true;
  }

  if (req.method === "POST" && parts[3] === "queue-return") {
    const data = await body(req),
      message = store.message(String(data.id));
    if (
      !message ||
      message.conversationId !== id ||
      message.role !== "user" ||
      message.sender ||
      message.selfContinue ||
      message.taskDispatch ||
      message.purpose ||
      message.workId
    )
      throw Error("This message cannot be returned to the editor");
    if (!["queued", "cancelled"].includes(message.status))
      throw Object.assign(Error("Message is already being sent or accepted by the engine"), { status: 409 });
    store.patchMessage(message.id, { status: "cancelled" });
    notify(id);
    json(res, 200, {
      message,
      files: message.attachments.map((a) => {
        const { path: _p, storage: _s, ...f } = store.attachment(a);
        return f;
      }),
    });
    return true;
  }

  if (req.method === "POST" && parts[3] === "stop") {
    await body(req);
    checkedOwnerControl(
      ownerStops.transitionLane(id, ownerControlCommand(store.get(id), "stop"), () => {
        lanes.clearRequests(id);
        ownerTasks.disposition.revokeContinuation(id, "stop");
        ctx.sidecarAudit?.revokeDurableWakesInTx(id);
        ctx.workerPool?.revokeDurableWakesInTx(id);
        patch(id, { status: "paused_by_owner", autoContinue: false, retryAt: null });
      }),
    );
    // Snapshot & abort pre-Stop audits and workers synchronously BEFORE awaiting interrupt() so a concurrent Resume can never be affected (R6-P1-01)
    const cancelAuditsPromise = ctx.sidecarAudit?.cancelForConversation(id, "Stopped by owner");
    const cancelWorkersPromise = ctx.workerPool?.cancelForConversation(id, "Stopped by owner");
    await lanes.getAgent(id)?.interrupt();
    await cancelAuditsPromise;
    await cancelWorkersPromise;
    event(id, "status", "Paused by owner", { code: "OWNER_PAUSE" });
    for (const childCid of workspaceMail.dependentWaitingChildConversations([id])) {
      if (childCid !== id) notify(childCid, true);
    }
    json(res, 200, { ok: true });
    return true;
  }

  if (req.method === "POST" && parts[3] === "scheduled-resume" && parts[4] === "now") {
    const data = await body(req);
    const expectedTaskId =
      typeof data?.taskId === "string" && data.taskId.trim() ? data.taskId.trim() : "";
    const expectedDecisionKey =
      typeof data?.decisionKey === "string" && data.decisionKey.trim()
        ? data.decisionKey.trim()
        : "";
    // 109-V1-P2-02: Public HTTP endpoint strictly requires both taskId and decisionKey
    // from the current UI card; automatic tick uses internal materializeScheduled().
    if (!expectedTaskId || !expectedDecisionKey) {
      json(res, 400, {
        ok: false,
        code: "INVALID_REQUEST",
        error:
          "Manual launch of a scheduled check requires taskId and decisionKey from the current chat card.",
        notAccepted: true,
      });
      return true;
    }
    const result = ownerTasks.disposition.materializeScheduled(id, {
      expectedTaskId,
      expectedDecisionKey,
      forceNow: true,
    });
    if (!result.ok) {
      if (result.changed) notify(id, true);
      json(res, result.status, {
        ok: false,
        code: result.code,
        error: result.error,
        notAccepted: true,
      });
      return true;
    }
    notify(id, true);
    setImmediate(() => void ctx.turnEngine.pump(id));
    json(res, 202, {
      ok: true,
      duplicate: result.duplicate,
      messageId: result.messageId,
    });
    return true;
  }

  if (req.method === "POST" && parts[3] === "release") {
    assertNotChanging(id);
    if (lanes.isStarting(id))
      throw new Error(
        "Session connection is still in progress; release is available after it finishes",
      );
    if (["running", "queued", "waiting_owner"].includes(c.status) || lanes.isBusy(id))
      throw new Error("Stop the current task first");
    lanes.setChanging(id, true);
    try {
      if (
        c.engine === "gemini" &&
        c.entity &&
        c.nativeId &&
        !cfg.testMode &&
        c.status !== "paused_by_owner"
      )
        await ctx.dispatch.checkpointWorkspace(id);
      lanes.clearRequests(id);
      await lanes.getAgent(id)?.close();
      lanes.deleteAgent(id);
      patch(id, { status: "paused_by_owner", error: null, released: true });
      event(id, "session", "Web session released");
      json(res, 200, { ok: true });
      return true;
    } finally {
      lanes.setChanging(id, false);
    }
  }

  if (req.method === "POST" && parts[3] === "reconcile") {
    assertNotChanging(id);
    json(res, 202, { ok: true });
    void ctx.reconciler.reconcile(id, true);
    return true;
  }

  if (req.method === "POST" && parts[3] === "confirm-reconcile") {
    const data = await body(req);
    const expectedControlRevision =
      typeof data?.expectedControlRevision === "string" ? data.expectedControlRevision.trim() : "";
    const rawIds = Array.isArray(data?.expectedMessageIds) ? data.expectedMessageIds : [];
    const expectedMessageIds = [
      ...new Set(
        rawIds.filter((v: unknown): v is string => typeof v === "string" && v.trim().length > 0).map((v: string) => v.trim()),
      ),
    ].sort();
    if (!expectedControlRevision || expectedMessageIds.length === 0 || expectedMessageIds.length !== rawIds.length) {
      throw new CommandRejectedError(
        "INVALID_INPUT",
        "Reconcile confirmation requires the current state revision and message list.",
        400,
      );
    }
    assertNotChanging(id);
    const preObs = await ctx.sessions.currentSessionForConversation(store.get(id), true);
    if (preObs.controlRevision !== expectedControlRevision) {
      throw new CommandRejectedError(
        "REVISION_CHANGED",
        "Chat state changed. Refresh state and retry.",
        409,
      );
    }
    if (
      preObs.ownership.mode === "external" ||
      preObs.execution.kind === "external_run" ||
      preObs.identity.runId
    ) {
      throw new CommandRejectedError(
        "EXTERNAL_SESSION_ACTIVE",
        "Session is open in an external terminal; web confirmation is unavailable.",
        409,
      );
    }
    const evaluateCurrent = (fresh: Conversation, ignoreChanging: boolean) => {
      let historicalError: string | undefined;
      try {
        ctx.dispatch.assertCurrentEntity(fresh);
      } catch (err: any) {
        historicalError = err?.message || "Conversation is no longer the current session of this entity";
      }
      const projectStopped = ctx.isProjectStopped(fresh);
      const stopped = Boolean(
        fresh.ownerStop?.stopped ||
          fresh.status === "paused_by_owner" ||
          fresh.released ||
          projectStopped,
      );
      let manualResumeHoldCode: string | null = null;
      try {
        manualResumeHoldCode =
          ctx.laneStopDecision(fresh, true, undefined, { ownPreparation: ignoreChanging })?.code ||
          null;
      } catch {
        manualResumeHoldCode = "AVAILABILITY_UNKNOWN";
      }
      return evaluateOwnerReconcileConfirm({
        store,
        conversation: fresh,
        externalActive: false,
        historicalError,
        shuttingDown: ctx.state.shuttingDown,
        busy: lanes.isBusy(id, { includeRequests: true, ignoreChanging }),
        hasLiveRequest: lanes.hasPendingRequests(id),
        stopped,
        manualResumeHoldCode,
        blockingIncomingWorks: workspaceMail.blockingIncomingWorks(id),
        activeIncomingWorks: workspaceMail.activeWorksForConversation(id),
      });
    };
    const sameIdSet = (actualIds: string[]) => {
      const sorted = [...new Set(actualIds)].sort();
      return (
        sorted.length === expectedMessageIds.length &&
        sorted.every((value, idx) => value === expectedMessageIds[idx])
      );
    };
    const preEval = evaluateCurrent(store.get(id), false);
    if (!preEval.allowed) {
      throw new CommandRejectedError(
        "CONFIRM_RECONCILE_DENIED",
        preEval.denyReason || "Reconcile confirmation is currently unavailable.",
        409,
      );
    }
    if (!sameIdSet(preEval.messageIds)) {
      throw new CommandRejectedError(
        "RECONCILE_MESSAGES_CHANGED",
        "List of unconfirmed messages changed. Refresh state and retry.",
        409,
      );
    }
    lanes.setChanging(id, true);
    let result: { confirmedMessageIds: string[]; closedStreamingIds: string[] };
    try {
      const idleAgent = lanes.getAgent(id);
      if (idleAgent) {
        if (lanes.isBusy(id, { includeRequests: true, ignoreChanging: true })) {
          throw new CommandRejectedError(
            "BUSY",
            "Wait for the current operation to finish before confirming reconciliation.",
            409,
            { errorKey: "control.reconcileBusy", errorParams: {} },
          );
        }
        lanes.deleteAgent(id);
        await idleAgent.close();
        const postObs = await ctx.sessions.currentSessionForConversation(store.get(id), true, false, {
          ignoreOwnChanging: true,
        });
        if (
          postObs.ownership.mode === "external" ||
          postObs.execution.kind === "external_run" ||
          postObs.identity.runId
        ) {
          throw new CommandRejectedError(
            "EXTERNAL_SESSION_ACTIVE",
            "Session is open in an external terminal; web confirmation is unavailable.",
            409,
          );
        }
      }
      result = store.transaction(() => {
        const fresh = store.get(id);
        const evalResult = evaluateCurrent(fresh, true);
        if (!evalResult.allowed) {
          throw new CommandRejectedError(
            "CONFIRM_RECONCILE_DENIED",
            evalResult.denyReason || "Reconcile confirmation is currently unavailable.",
            409,
          );
        }
        if (!sameIdSet(evalResult.messageIds)) {
          throw new CommandRejectedError(
            "RECONCILE_MESSAGES_CHANGED",
            "List of unconfirmed messages changed. Refresh state and retry.",
            409,
          );
        }
        const confirmedMessages = evalResult.messageIds
          .map((mid) => store.message(mid))
          .filter((m): m is NonNullable<typeof m> => Boolean(m));
        for (const msg of confirmedMessages) {
          store.patchMessage(msg.id, { status: "owner_reconciled" });
          if (msg.taskDispatch) {
            ownerTasks.disposition.nativeFinished(id, msg.id, msg.nativeTurnId || "", "interrupted");
          }
        }
        const closedStreamingIds = findOrphanStreamingAssistantIdsForInputs(
          store.db,
          id,
          confirmedMessages,
        );
        for (const assistantId of closedStreamingIds) {
          store.patchMessage(assistantId, { status: "interrupted" });
        }
        const convPatch: Partial<Conversation> = {
          status: "idle",
          error: null,
          retryAt: null,
          autoContinue: false,
        };
        if (
          fresh.executionBinding?.pendingInputId &&
          evalResult.messageIds.includes(fresh.executionBinding.pendingInputId)
        ) {
          convPatch.executionBinding = {
            ...fresh.executionBinding,
            pendingInputId: null,
          };
        }
        if (
          fresh.currentExecution &&
          typeof fresh.currentExecution.inputId === "string" &&
          evalResult.messageIds.includes(fresh.currentExecution.inputId) &&
          fresh.currentExecution.phase !== "finished"
        ) {
          convPatch.currentExecution = {
            ...fresh.currentExecution,
            phase: "finished",
          };
        }
        store.update(id, convPatch);
        store.event(id, "recovery", "Owner confirmed reconciliation of interrupted turn", {
          confirmedMessageIds: evalResult.messageIds,
          closedStreamingIds,
          previousStatus: fresh.status,
          reason: evalResult.detail || fresh.error || "",
        });
        return {
          confirmedMessageIds: evalResult.messageIds,
          closedStreamingIds,
        };
      }, true);
    } finally {
      lanes.setChanging(id, false);
    }
    notify(id, true);
    json(res, 200, {
      ok: true,
      confirmedMessageIds: result.confirmedMessageIds,
      closedStreamingIds: result.closedStreamingIds,
      status: "idle",
    });
    return true;
  }

  if (req.method === "POST" && parts[3] === "resume") {
    await body(req);
    const resumeCommand = ownerControlCommand(c, "resume");
    const projectStop = ownerStops.project(c.project || "personal:" + c.id);
    if (
      projectStop &&
      (!validOwnerStop(projectStop) ||
        projectStop.scope !== "project" ||
        projectStop.targetId !== (c.project || "personal:" + c.id))
    ) {
      json(res, 409, {
        ok: false,
        status: "blocked",
        code: "AVAILABILITY_UNKNOWN",
        error:
          "Project control record is corrupt or belongs to another project. Inspection required; launch aborted.",
      });
      return true;
    }
    if (projectStop?.stopped || workspaceMail.projectMode(c.project) === "paused") {
      const eligibility = eligibilityDecision(
        projectStop?.stopped ? "OWNER_PROJECT_STOP" : "LEGACY_PROJECT_PAUSE_UNKNOWN",
        continuationStopRevision(c),
      );
      json(res, 409, {
        ok: false,
        status: "blocked",
        code: eligibility.code,
        error: eligibility.reason,
        eligibility,
      });
      return true;
    }
    const refusal = resumeExecutionBlocker(store.get(id));
    if (refusal) {
      json(res, 409, {
        ok: false,
        status: "blocked",
        code: refusal.code,
        reason: refusal.reason,
        error: refusal.reason,
        eligibility: refusal,
      });
      return true;
    }
    assertNotChanging(id);
    ctx.dispatch.assertCurrentEntity(c);
    if (lanes.isBusy(id, { includeRequests: true }) || c.status === "running")
      throw new Error("Current turn is still running or awaiting a response");
    if (c.status === "reconciling")
      throw new Error(
        "History reconciliation is required first; automatic retry is disabled",
      );
    // 109-V1-P1-04 & 109-V2-P1-03: Fresh entity-wide blocking incoming work check before unpausing.
    const freshForResume = store.get(id);
    const pendingBeforeResume = nextQueued(store, id);
    const blockingIncoming = workspaceMail.blockingIncomingWorkForLane(freshForResume);
    const isResumingSameQueuedDispatchedWork =
      !!blockingIncoming &&
      blockingIncoming.status === "dispatched" &&
      blockingIncoming.conversationId === id &&
      !!pendingBeforeResume?.workId &&
      pendingBeforeResume.workId === blockingIncoming.id;
    if (blockingIncoming && !isResumingSameQueuedDispatchedWork) {
      const waiting = ["waiting_owner", "waiting_children"].includes(blockingIncoming.status);
      const code = waiting ? "TASK_BLOCKED" : "RESULT_UNKNOWN";
      const reason = waiting
        ? "Continuation not started: entity has a waiting incoming work item with unconfirmed worker release."
        : "Continuation not started: entity has an incoming work item with an unconfirmed outcome.";
      const eligibility = eligibilityDecision(
        code,
        continuationStopRevision(freshForResume),
        reason,
      );
      json(res, 409, {
        ok: false,
        status: "blocked",
        code,
        reason,
        error: reason,
        eligibility,
      });
      return true;
    }
    checkedOwnerControl(
      ownerStops.transitionLane(id, resumeCommand, () => {
        store.update(id, { dispatchActivation: false });
        patch(id, { status: "idle", error: null }, true);
      }),
    );
    const pending = nextQueued(store, id);
    const createdOwnerStep = !pending;
    if (!pending) {
      const resumeId = randomUUID();
      store.enqueue(
        id,
        resumeId,
        "Continue the unfinished task taking already completed actions into account.",
        [],
      );
      store.patchMessage(resumeId, { continuationMode: "continue" });
      ownerTasks.bind(id, resumeId, {
        continuationMode: "continue",
        stopRevision: continuationStopRevision(store.get(id)),
      });
    }
    const nextAfterResume = nextQueued(store, id);
    const resumeEligibility =
      createdOwnerStep && nextAfterResume && !nextAfterResume.workId
        ? eligibilityDecision("READY", continuationStopRevision(store.get(id)))
        : ctx.dispatch.incomingAdmission(id, nextAfterResume).eligibility;
    json(res, 202, {
      ok: true,
      status: "accepted",
      eligibility: resumeEligibility,
    });
    void ctx.turnEngine.pump(id);
    return true;
  }

  if (req.method === "POST" && parts[3] === "answer") {
    const data = await body(req);
    const resultHash = createHash("sha256")
      .update(JSON.stringify(data.result ?? null))
      .digest("hex");
    const recent = recentlyAnsweredRequests.get(data.requestId);
    const pending = lanes.requests.get(data.requestId);
    if (!pending || pending.conversationId !== id) {
      if (
        recent &&
        recent.conversationId === id &&
        recent.resultHash === resultHash &&
        Date.now() - recent.at < 60000
      ) {
        json(res, 200, { ok: true, duplicate: true });
        return true;
      }
      throw new Error("Request is already closed");
    }
    if (pending.delivery !== "pending" || !ctx.dispatch.nativeQuestionCurrent(store.get(id), pending))
      throw Object.assign(
        Error(
          "Request is not bound to the current turn or answer outcome is unknown; retry aborted",
        ),
        {
          status: 409,
          ...(pending.delivery === "unknown"
            ? { code: "ANSWER_DELIVERY_UNKNOWN", uncertain: true, errorKey: "control.ANSWER_DELIVERY_UNKNOWN", errorParams: {} }
            : {}),
        },
      );
    pending.delivery = "responding";
    try {
      pending.respond(data.result);
    } catch {
      pending.delivery = "unknown";
      throw Object.assign(
        Error("Answer delivery outcome is unknown; automatic retry is forbidden"),
        { status: 409, code: "ANSWER_DELIVERY_UNKNOWN", uncertain: true, errorKey: "control.ANSWER_DELIVERY_UNKNOWN", errorParams: {} },
      );
    }
    if (lanes.requests.get(data.requestId) === pending) lanes.requests.delete(data.requestId);
    recentlyAnsweredRequests.set(data.requestId, {
      conversationId: id,
      resultHash,
      at: Date.now(),
    });
    if (recentlyAnsweredRequests.size > 200) {
      const oldest = recentlyAnsweredRequests.keys().next().value;
      if (oldest) recentlyAnsweredRequests.delete(oldest);
    }
    const current = store.get(id);
    if (ctx.dispatch.nativeQuestionCurrent(current, pending))
      patch(id, {
        status: [...lanes.requests.values()].some((r) => ctx.dispatch.nativeQuestionCurrent(current, r))
          ? "waiting_owner"
          : "running",
      });
    json(res, 200, { ok: true });
    return true;
  }

  if (parts[3] === "audits" && !parts[4] && req.method === "GET") {
    const audits = ctx.sidecarAudit ? ctx.sidecarAudit.listForConversation(id, 30) : [];
    json(res, 200, { audits });
    return true;
  }

  if (parts[3] === "audits" && !parts[4] && req.method === "POST") {
    if (!ctx.sidecarAudit) {
      throw Object.assign(new Error("Sidecar audit service is unavailable"), { status: 503 });
    }
    const data = await body(req);
    const { record, duplicate } = await ctx.sidecarAudit.start({
      conversationId: id,
      initiator: "owner",
      request: {
        key: data.key,
        engine: data.engine,
        profile: data.profile,
        model: data.model,
        effort: data.effort,
        serviceTier: data.serviceTier,
        goal: data.goal || "Independent audit of current repository changes",
        scope: data.scope,
        criteria: data.criteria,
        focusFiles: data.focusFiles,
        maxRounds: data.maxRounds,
        workdir: data.workdir,
        timeoutSeconds: data.timeoutSeconds,
      },
    });
    json(res, duplicate ? 200 : 202, {
      auditId: record.id,
      duplicate,
      status: record.status,
      engine: record.engine,
      profile: record.profile,
      model: record.model,
      modelLabel: record.modelLabel,
      effort: record.effort,
      round: record.roundNumber,
      maxRounds: record.maxRounds,
      workdir: record.workdir,
    });
    return true;
  }

  if (parts[3] === "audits" && parts[4] && parts[5] === "cancel" && req.method === "POST") {
    if (!ctx.sidecarAudit) {
      throw Object.assign(new Error("Sidecar audit service is unavailable"), { status: 503 });
    }
    await body(req);
    const rec = await ctx.sidecarAudit.cancel(parts[4], id, "Cancelled by owner");
    json(res, 200, { ok: true, auditId: rec.id, status: rec.status });
    return true;
  }

  if (parts[3] === "workers" && !parts[4] && req.method === "GET") {
    const batches = ctx.workerPool
      ? ctx.workerPool.listBatchesForConversation(id, 20).map(({ batch, workers }) =>
          ctx.workerPool!.formatBatchView(batch, workers),
        )
      : [];
    json(res, 200, { batches });
    return true;
  }

  if (parts[3] === "workers" && parts[4] && parts[5] === "cancel" && req.method === "POST") {
    if (!ctx.workerPool) {
      throw Object.assign(new Error("Worker pool service is unavailable"), { status: 503 });
    }
    const data = await body(req);
    const workerId = typeof data?.workerId === "string" && data.workerId.trim() ? data.workerId.trim() : undefined;
    const result = await ctx.workerPool.cancelWorker({
      conversationId: id,
      batchId: parts[4],
      ...(workerId ? { workerId } : {}),
      reason: "Cancelled by owner",
    });
    json(res, 200, {
      ok: true,
      cancelledWorkerIds: result.cancelledWorkerIds,
      ...(result.batch && result.workers ? ctx.workerPool.formatBatchView(result.batch, result.workers) : {}),
    });
    return true;
  }

  return false;
}
