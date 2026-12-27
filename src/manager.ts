import http from "node:http";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { startStallDiagnostics, diagnosticRequest } from "./stall-diagnostics.ts";
import { checkManagerRequestSecurity } from "./http-security.ts";
import { GeminiCliCatalogReader } from "./gemini-cli-catalog.ts";
import { LiveModelCatalogService, buildTurnModelSignature } from "./live-model-catalog.ts";
import { attachManagerEngineAutomation } from "./model-catalog-watcher.ts";
import { StreamingDeltaCoalescer } from "./streaming-delta-coalescer.ts";
import { NativeBootstrap } from "./harness-workflow/native-bootstrap.ts";
import {
  ownerInput as isDirectOwnerInput,
  isExplicitlyAdmittedManualInput as checkExplicitlyAdmittedManualInput,
  buildContinuationStopSnapshot,
} from "./dispatch-policy.ts";
import { OwnerStopStore } from "./owner-stop-store.ts";
import { classifyLaneStop, stopRevision, validOwnerStop } from "./lane-availability.ts";
import { isApplicationOrEffectUnknownHold, resolveEventKindCode } from "./system-facts.ts";
import { laneResumeBlocker } from "./incoming-admission.ts";
import { safeAutoReconcileSettledChats } from "./safe-reconcile.ts";
import {
  validateManualSelfContinue,
  readConfirmedActiveGeneration,
  latestOwnerInstructionId,
} from "./manual-self-continue.ts";
import { validateTaskDispatchRecord } from "./task-disposition.ts";
import { projectActivity, type ActivitySnapshot } from "./activity-projection.ts";
import { WorkspaceInsights } from "./workspace-insights.ts";
import { ChatDeltaCache } from "./chat-delta.ts";
import { nextQueued } from "./delivery.ts";
import { readConfig, ensureConfigDirs, workspaceDatabase } from "./config.ts";
import { dataLimits } from "./data-limits.ts";
import { ReadQueue } from "./read-queue.ts";
import { acquireManagerStorageLocks } from "./store-lock.ts";
import { QuotaRefresh } from "./quota-refresh.ts";
import { Store, type MessageMetadata } from "./store.ts";
import { profiles, profilesForEngine, entities, ProjectCatalog } from "./catalog.ts";
import { CatalogReadCache } from "./catalog-read-cache.ts";
import { findEntitySpec } from "./lane-identity.ts";
import { NetworkRecovery } from "./network-recovery.ts";
import { ClaudeAgent } from "./claude-sdk.ts";
import { Capacity } from "./capacity.ts";
import { AccountResets } from "./account-resets.ts";
import { MockAgent } from "./mock-agent.ts";
import { body as readBody, json, writeManagerRouteError } from "./http.ts";
import { Dispatcher } from "./dispatcher.ts";
import { BackupScheduler } from "./backup-scheduler.ts";
import { WorkspaceMail } from "./workspace-mail.ts";
import { OwnerTasks } from "./owner-tasks.ts";
import { CommandRejectedError } from "./command-errors.ts";
import { LaneRuntime } from "./lane-runtime.ts";
import type { ManagerContext, ManagerRuntimeState } from "./manager-context.ts";
import type { Conversation, Message } from "./types.ts";
import { handleManagerReadRoute } from "./manager-read-routes.ts";
import { handleHarnessRoute } from "./harness-v2/routes.ts";
import { createSessionProjector } from "./manager-session-projection.ts";
import { createAccountOps } from "./manager-account-ops.ts";
import { createReconciler } from "./manager-reconcile.ts";
import { createShutdownController, writeShutdownFailureResponse } from "./manager-shutdown.ts";
import { createParentWakeAdmission, createWorkspaceDispatch } from "./manager-dispatch-loop.ts";
import { createAgentPool } from "./manager-agent-pool.ts";
import { createTurnEngine } from "./manager-turn-engine.ts";
import { handleManagerWorkspaceRoute } from "./manager-workspace-routes.ts";
import { handleManagerChatRoute } from "./manager-chat-routes.ts";
import { SidecarAuditService } from "./sidecar-audit.ts";
import { WorkerPoolService } from "./worker-pool.ts";
import { maintainEphemeralScratch } from "./ephemeral-scratch.ts";
import { startHygieneDriftObserver } from "./hygiene-audit.ts";
import { recordNativeWriterHold, type RunConflictErrorInput } from "./progress-events.ts";

const cfg = readConfig({ createDirs: false });
const managerEpoch = randomUUID();
const managerLocks = await acquireManagerStorageLocks(cfg);
ensureConfigDirs(cfg);

const geminiCliCatalog = new GeminiCliCatalogReader(cfg);
const liveModelCatalog = new LiveModelCatalogService(cfg, geminiCliCatalog);
startStallDiagnostics({
  directory: path.join(cfg.runtime, "stall-diagnostics"),
  role: "manager",
  enabled: !cfg.testMode,
});
const backupScheduler = new BackupScheduler(cfg);
const streamingDeltas = new StreamingDeltaCoalescer(cfg.testMode ? 0 : 250, (entry) => {
  let nextPatch = entry.patch;
  if (nextPatch.modelSignature) {
    const existingSig = store.message(entry.messageId)?.modelSignature;
    const mergedExisting = existingSig
      ? {
          ...nextPatch.modelSignature,
          requestedModel: existingSig.requestedModel ?? nextPatch.modelSignature.requestedModel,
          sentModel: existingSig.sentModel ?? nextPatch.modelSignature.sentModel,
          observedModel: existingSig.observedModel ?? nextPatch.modelSignature.observedModel,
        }
      : nextPatch.modelSignature;
    nextPatch = {
      ...nextPatch,
      modelSignature: buildTurnModelSignature(
        store.get(entry.chatId),
        nextPatch.nativeTurnId,
        mergedExisting,
      ),
    };
  }
  store.reply(entry.chatId, entry.messageId, entry.text, entry.status, nextPatch, { draft: true });
  notify(entry.chatId);
});

const store = new Store(workspaceDatabase(cfg), cfg);
const catalogReadCache = new CatalogReadCache();
function readProjection<T>(project: () => T): T {
  return store.readInputs.run(() => catalogReadCache.run(project));
}
const nativeBootstrap = new NativeBootstrap(
  store.canonical.history,
  path.dirname(workspaceDatabase(cfg)),
);
const workspaceMail = new WorkspaceMail(store);
const ownerTasks = new OwnerTasks(store, workspaceMail);
const insights = new WorkspaceInsights(store, workspaceMail, cfg.searchDatabasePath);
const chatDelta = new ChatDeltaCache();
workspaceMail.recover();
workspaceMail.unblockParents();

const capacity = new Capacity(cfg, store);
let capacityRevision = capacity.revision;
const accountResets = new AccountResets(cfg, store, capacity);
const quotaRefresh = new QuotaRefresh(cfg, capacity);
const projectCatalog = new ProjectCatalog(cfg);
const lanes = new LaneRuntime();
const laneMembership = lanes.activityMembership();
const networkRecovery = new NetworkRecovery();
const clients = new Set<http.ServerResponse>();
const archiveListCache = new Map<string, { rev: number; value: unknown }>();
const recentlyAnsweredRequests = new Map<
  string,
  { conversationId: string; resultHash: string; at: number }
>();
const historyReadQueue = new ReadQueue(dataLimits(cfg).historyReadConcurrency);

const state: ManagerRuntimeState = {
  shuttingDown: false,
  shutdownFailure: null,
  identityPublishing: false,
  backupRunning: false,
  handoverFrozen: false,
  activeStorageOps: 0,
  summaryListVersion: 0,
  summaryListCache: null,
  notificationSeq: 0,
};

const notificationIds = new Set<string>();
const notificationTaskIds = new Set<string>();
let notificationList = false;
let notificationCatalog = false;
let notificationInsights = false;
let notificationWorkspace = false;
let notificationWorkers = false;
let notificationModelCatalog = false;
let notificationTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleNotificationFlush() {
  if (notificationTimer) return;
  notificationTimer = setTimeout(() => {
    state.notificationSeq++;
    const ids = [...notificationIds];
    const taskIds = [...notificationTaskIds];
    const topics: string[] = [];
    if (notificationList) topics.push("conversations");
    if (notificationCatalog) topics.push("catalog");
    if (notificationInsights) topics.push("insights");
    if (notificationWorkspace) topics.push("workspace");
    if (notificationWorkers) topics.push("workers");
    if (notificationModelCatalog) topics.push("model_catalog");
    for (const cid of ids) topics.push("chat:" + cid);
    for (const tid of taskIds) topics.push("tasks:" + tid);
    const data =
      "data: " +
      JSON.stringify({
        seq: state.notificationSeq,
        topics,
        ids,
        list: notificationList,
        catalog: notificationCatalog,
        ...(taskIds.length ? { taskIds } : {}),
        ...(notificationInsights ? { insights: true } : {}),
        ...(notificationWorkspace ? { workspace: true } : {}),
        ...(notificationWorkers ? { workers: true } : {}),
        ...(notificationModelCatalog
          ? { modelCatalog: true, modelCatalogVersion: liveModelCatalog.revision }
          : {}),
      }) +
      "\n\n";
    notificationIds.clear();
    notificationTaskIds.clear();
    notificationList = false;
    notificationCatalog = false;
    notificationInsights = false;
    notificationWorkspace = false;
    notificationWorkers = false;
    notificationModelCatalog = false;
    notificationTimer = undefined;
    for (const res of clients) {
      // An offline/slow browser must not accumulate unbounded socket buffers.
      if (res.writableLength > 65536) {
        res.destroy();
        clients.delete(res);
      } else res.write(data);
    }
  }, 160);
}

function notify(id: string, list = false, catalog = false) {
  state.summaryListVersion++;
  state.summaryListCache = null;
  if (id) notificationIds.add(id);
  notificationList ||= list;
  notificationCatalog ||= catalog;
  if (list) notificationInsights = true;
  scheduleNotificationFlush();
}

function notifyWorkers(id: string) {
  if (id) notificationIds.add(id);
  notificationWorkers = true;
  scheduleNotificationFlush();
}

function notifyInsights() {
  notificationInsights = true;
  scheduleNotificationFlush();
}

function notifyModelCatalog() {
  notificationModelCatalog = true;
  scheduleNotificationFlush();
}

liveModelCatalog.onChanged = () => notifyModelCatalog();

insights.setPendingRequestsProvider(() => lanes.requests);
insights.onReceiptChanged = () => notifyInsights();
workspaceMail.onWorkChanged = (chatIds) => {
  for (const cid of chatIds) if (cid) notificationTaskIds.add(cid);
  notificationWorkspace = true;
  notificationInsights = true;
  notify("", false, false);
};
workspaceMail.addWorkChangeListener((chatIds, workId) => {
  if (!chatIds.length && workId) {
    notificationWorkspace = true;
    notificationInsights = true;
    scheduleNotificationFlush();
  }
});

const dispatcher = new Dispatcher(cfg, store, {
  specs: () => entities(cfg),
  changed: () => {
    notificationWorkspace = true;
    notify("", true);
  },
});
const ownerStops = new OwnerStopStore(store);

async function body(req: http.IncomingMessage) {
  const data = await readBody(req);
  if (state.shuttingDown)
    throw Object.assign(Error("Manager is shutting down; request not accepted"), { status: 503 });
  return data;
}

function conversationProfile(c: Conversation) {
  return profilesForEngine(cfg, c.engine).find((p) => p.id === c.profile);
}

function event(id: string, type: string, title: string, value: any = {}) {
  store.event(id, type, title, {
    ...value,
    taskId: value.taskId || ownerTasks.current(id)?.id,
  });
  notify(id);
}

function patch(id: string, value: Partial<Conversation>, ownerResume = false) {
  if (
    !ownerResume &&
    store.get(id).status === "paused_by_owner" &&
    value.status &&
    value.status !== "paused_by_owner"
  )
    return;
  store.update(id, value);
  notify(id, true);
}

const holdNativeWriter = (id: string, error: RunConflictErrorInput) =>
  void recordNativeWriterHold({ get: (cid) => store.get(cid), patch, event }, id, error);

function isExplicitlyAdmittedManualInput(_c: Conversation, input: Message): boolean {
  return checkExplicitlyAdmittedManualInput(store, input);
}

function assertNotChanging(id: string) {
  if (lanes.isChanging(id))
    throw new CommandRejectedError(
      "BUSY",
      "Session is updating settings or releasing; wait for it to finish",
      409,
    );
}

function entitySpec(
  c: Pick<Conversation, "project" | "entity"> & { entityId?: string | null; id?: string },
) {
  return findEntitySpec(entities(cfg), c);
}

function submitWorkspaceWork(from: string, input: Parameters<WorkspaceMail["submit"]>[1]) {
  return workspaceMail.submit(from, input);
}

function accountSelectionPendingInput(c: Conversation): MessageMetadata | undefined {
  return store.anyPendingControlMetadata(c.id);
}

function maintenanceInputPending(c: Conversation): boolean {
  const agent = lanes.getAgent(c.id),
    a = agent as any;
  if (agent) {
    const turn =
      agent instanceof MockAgent
        ? a.history.turns.find((t: any) => t.id === a.turn)?.status === "inProgress"
          ? a.turn
          : ""
        : agent instanceof ClaudeAgent
          ? a.running || a.active
            ? a.turnId
            : ""
          : typeof a.turnId === "string"
            ? a.turnId
            : null;
    const pending =
      agent instanceof MockAgent
        ? 0
        : agent instanceof ClaudeAgent
          ? a.running || a.active
            ? 1
            : 0
          : a.pending instanceof Map
            ? a.pending.size
            : null;
    if (turn !== "" || pending !== 0 || c.nativeId !== (a.conversation || a.c)?.nativeId)
      return true;
  }
  if (lanes.isBusy(c.id, { includeRequests: true })) return true;
  return store
    .pendingInputMetadata(c.id)
    .some(
      (m) =>
        ["sending", "accepted", "steering", "steer_uncertain"].includes(m.status) ||
        m.completionPending,
    );
}

function continuationStopSnapshot(c: Conversation, _explicitManualWork = false) {
  return buildContinuationStopSnapshot(ownerStops, c, workspaceMail.projectMode(c.project));
}

function continuationStopRevision(c: Conversation) {
  return stopRevision(continuationStopSnapshot(c));
}

function resumeExecutionBlocker(
  c: Conversation,
  options: { ownPreparation?: boolean; ignoreWorkIds?: ReadonlySet<string> } = {},
) {
  const callbacks = lanes.pendingRequestsFor(c.id);
  let effectHold: "APPLICATION_WAIT" | "APPLICATION_UNKNOWN" | undefined;
  const source = c.currentExecution?.inputId
    ? store.message(c.currentExecution.inputId)
    : store.activeInput(c.id);
  if (
    isApplicationOrEffectUnknownHold(c, store.db) ||
    (c.currentExecution?.inputId && !source)
  )
    effectHold = "APPLICATION_UNKNOWN";
  const pending = store.pendingInputMetadata(c.id);
  const works = workspaceMail
    .activeWorksForConversation(c.id)
    .filter((w) => !options.ignoreWorkIds?.has(w.id));
  // Even a terminal Work can carry the exact pending input's identity. Do not
  // erase that provenance when replacing the full journal with active inputs.
  for (const m of pending)
    if (
      m.workId &&
      m.role !== "assistant" &&
      (["sending", "accepted", "steering", "steered", "steer_uncertain"].includes(m.status) ||
        m.completionPending === true) &&
      !works.some((w) => w.id === m.workId)
    ) {
      try {
        const w = workspaceMail.get(m.workId);
        if (w.conversationId === c.id) works.push(w);
      } catch (error) {
        if ((error as any).status !== 404) throw error;
      }
    }
  return laneResumeBlocker(c, pending, works, continuationStopRevision(c), {
    effectHold,
    busy: lanes.isBusy(c.id, { ignoreChanging: !!options.ownPreparation }),
    callback: callbacks.some((r) => r.delivery === "unknown") ? "unknown" : callbacks[0]?.delivery,
  });
}

function laneStopDecision(
  c: Conversation,
  explicitManualWork = false,
  precomputedBlocker?: ReturnType<typeof resumeExecutionBlocker>,
  options?: { ownPreparation?: boolean },
) {
  const snapshot = continuationStopSnapshot(c, explicitManualWork);
  const events =
    c.released || c.status === "paused_by_owner"
      ? (store.db
          .prepare(
            "SELECT seq,conversation_id AS conversationId,type,title,body FROM events WHERE conversation_id=? AND type IN ('status','session','model') ORDER BY seq DESC LIMIT 128",
          )
          .all(c.id) as any[]).map((e) => ({...e, factCode: resolveEventKindCode(e, store.db)}))
      : [];
  const stopped = classifyLaneStop(snapshot, {
    status: c.status,
    released: c.released,
    autoContinue: c.autoContinue,
    events,
  });
  return stopped && ["OWNER_LANE_STOP", "SESSION_RELEASED", "MODEL_CHANGED"].includes(stopped.code)
    ? (precomputedBlocker !== undefined ? precomputedBlocker : resumeExecutionBlocker(c, options)) || stopped
    : stopped;
}

function ownerControlCommand(c: Conversation, action: "stop" | "resume") {
  return {
    scope: "lane" as const,
    targetId: c.id,
    expectedRevision: c.ownerStop?.revision || 0,
    operationId: randomUUID(),
    action,
    at: new Date().toISOString(),
  };
}

function checkedOwnerControl<T extends { status: string }>(result: T): T {
  if (!["applied", "duplicate"].includes(result.status))
    throw Object.assign(
      Error(
        "Lane control state changed or its record requires verification. Refresh the state before sending another command.",
      ),
      { status: 409 },
    );
  return result;
}

function isProjectStopped(c: Pick<Conversation, "id" | "project">): boolean {
  const projectStop = ownerStops.project(c.project || "personal:" + c.id);
  return (
    !!(projectStop && (!validOwnerStop(projectStop) || projectStop.stopped)) ||
    workspaceMail.projectMode(c.project) === "paused"
  );
}

function publicActivity(c: Conversation, snapshot?: ActivitySnapshot) {
  const attention = store.ownerAttention.project(c, lanes.requests.values());
  return {
    attention,
    activity: projectActivity(
      store,
      workspaceMail,
      c,
      attention,
      {
        ...laneMembership,
        shuttingDown: state.shuttingDown,
        dispatcherStopped: dispatcher.stopped,
        dispatcherEnabled: cfg.dispatcherEnabled !== false,
        engineHeld: false,
        specs: () => (store.readInputs.active ? ctx.sessions.sessionReadSnapshot().specs : entities(cfg)),
        incomingEligibility: (chat) => {
          if (!chat.entity) return undefined;
          const next = nextQueued(store, chat.id);
          return ctx.dispatch.incomingAdmission(
            chat.id,
            next?.workId || next?.purpose === "dispatcher_bootstrap" ? next : undefined,
          ).eligibility;
        },
      },
      snapshot,
    ),
  };
}

// Single typed ManagerContext shared by every domain controller and HTTP route handler.
const ctx: ManagerContext = {
  cfg,
  managerEpoch,
  store,
  workspaceMail,
  ownerTasks,
  insights,
  dispatcher,
  capacity,
  accountResets,
  quotaRefresh,
  backupScheduler,
  ownerStops,
  projectCatalog,
  geminiCliCatalog,
  liveModelCatalog,
  chatDelta,
  streamingDeltas,
  nativeBootstrap,
  networkRecovery,
  lanes,
  clients,
  archiveListCache,
  recentlyAnsweredRequests,
  historyReadQueue,
  managerLocks,
  state,
  body,
  readProjection,
  notify,
  notifyModelCatalog,
  notifyInsights,
  event,
  patch,
  holdNativeWriter,
  assertNotChanging,
  entitySpec,
  conversationProfile,
  isProjectStopped,
  continuationStopSnapshot,
  continuationStopRevision,
  resumeExecutionBlocker,
  laneStopDecision,
  ownerControlCommand,
  checkedOwnerControl,
  submitWorkspaceWork,
  publicActivity,
  maintenanceInputPending,
  accountSelectionPendingInput,
  isExplicitlyAdmittedManualInput,
  setHandoverFrozen: (frozen) => {
    state.handoverFrozen = frozen;
    if (!frozen && !state.shuttingDown && !dispatcher.stopped) {
      void ctx.dispatch.workspaceTick();
      for (const c of store.conversations()) {
        if (store.queuedMessages(c.id).some((m) => !!m.taskDispatch)) {
          void ctx.turnEngine.pump(c.id);
        }
      }
    }
  },
  onProjectStopped: (project) => {
    for (const conv of store.conversations()) {
      if (conv.project === project) {
        ownerTasks.disposition.revokeContinuation(conv.id, "project_stop");
        void ctx.sidecarAudit?.cancelForConversation(conv.id, "Project paused by owner");
        void ctx.workerPool?.cancelForConversation(conv.id, "Project paused by owner");
      }
    }
  },
  onProfileSwitched: (cid) => {
    ownerTasks.disposition.revokeContinuation(cid, "profile_switch");
    for (const childCid of workspaceMail.dependentWaitingChildConversations([cid])) {
      if (childCid !== cid) notify(childCid, true);
    }
  },
  // Wired directly below during startup (zero circular lazy-getters).
  dispatch: null as any,
  sessions: null as any,
  pool: null as any,
  turnEngine: null as any,
  accountOps: null as any,
  reconciler: null as any,
  shutdown: null as any,
};

// Parent result review uses the ordinary owner queue. The mail dispatcher may
// remain disabled; explicit Stop, native questions and unknown effects still win.
workspaceMail.setParentWakeAdmission(createParentWakeAdmission(ctx));
workspaceMail.setConversationBusyCheck((cid) => lanes.isRuntimeBusy(cid));
store.activeGeneration = () => readConfirmedActiveGeneration(cfg.runtime);
store.selfContinueAdmission = (m) => {
  try {
    const c = store.get(m.conversationId);
    return (
      !state.shuttingDown &&
      !dispatcher.stopped &&
      !laneStopDecision(c, true) &&
      !lanes.isBusy(c.id, {
        ignorePumping: true,
        allowStartingForInputId: m.id,
        includeRequests: true,
      }) &&
      validateManualSelfContinue(store, workspaceMail, m, isProjectStopped, store.activeGeneration)
    );
  } catch {
    return false;
  }
};
const sidecarAudit = new SidecarAuditService({
  cfg,
  store,
  capacity,
  getActiveProfileLoads: () => new Map(Object.entries(ctx.workerPool?.getRuntimeStats().activeByProfile ?? {})),
  workspaceMail,
  ownerTasks,
  liveModelCatalog,
  allProfiles: () => profiles(cfg),
  isLaneStopped: (c) => !!laneStopDecision(c, true),
  isProjectStopped,
  stopRevision: (c) => continuationStopRevision(c),
  notify,
  event,
  maxConcurrentGlobal: cfg.auditMaxConcurrentGlobal ?? 4,
  triggerPump: (cid) => {
    setImmediate(() => void ctx.turnEngine?.pump(cid));
  },
});
ctx.sidecarAudit = sidecarAudit;
const workerPool = new WorkerPoolService({
  cfg, store, workspaceMail, ownerTasks, capacity,
  allProfiles: () => profiles(cfg),
  isLaneStopped: (c) => !!laneStopDecision(c, true),
  isProjectStopped,
  hasPendingRequests: (cid) => lanes.hasPendingRequests(cid),
  hasOtherActiveChildren: (cid, tid) => sidecarAudit.hasActiveForConversation(cid, tid),
  stopRevision: (c) => continuationStopRevision(c),
  notify, event, notifyTelemetry: notifyWorkers,
  triggerPump: (cid) => { setImmediate(() => void ctx.turnEngine?.pump(cid)); },
});
ctx.workerPool = workerPool;

const taskDispositionGuards = {
  isProjectStopped,
  continuationStopRevision,
  isHandoverFrozen: () => state.handoverFrozen,
  isConversationBusy: (cid: string) => lanes.isRuntimeBusy(cid),
  hasPendingRequests: (cid: string) => lanes.hasPendingRequests(cid),
  hasActiveAudits: (cid: string, taskId?: string) =>
    sidecarAudit.hasActiveForConversation(cid, taskId) || workerPool.hasActiveForConversation(cid, taskId),
  laneStopped: (c: Conversation) => !!laneStopDecision(c, true),
  getMessage: (msgId: string) => store.message(msgId),
};
ownerTasks.disposition.setRuntimeGuards(taskDispositionGuards);
store.taskDispatchAdmission = (m) => {
  try {
    if (state.shuttingDown || state.handoverFrozen || dispatcher.stopped) return false;
    const c = store.get(m.conversationId);
    if (
      lanes.isBusy(c.id, {
        ignorePumping: true,
        allowStartingForInputId: m.id,
        includeRequests: true,
      })
    ) {
      return false;
    }
    const taskId = m.taskDispatch?.taskId || m.taskId;
    if (!taskId) return false;
    const w = workspaceMail.get(taskId);
    const latestOwnerId = latestOwnerInstructionId(store, c.id, taskId);
    return validateTaskDispatchRecord(c, w, m, latestOwnerId, {...taskDispositionGuards, db: store.db});
  } catch {
    return false;
  }
};

ctx.dispatch = createWorkspaceDispatch(ctx);
ctx.sessions = createSessionProjector(ctx);
ctx.pool = createAgentPool(ctx);
ctx.turnEngine = createTurnEngine(ctx);
ctx.accountOps = createAccountOps(ctx);
ctx.reconciler = createReconciler(ctx);
ctx.reconciler.reconcileOnStartup();
sidecarAudit.reconcileStaleOnStartup();
workerPool.reconcileStaleOnStartup();
maintainEphemeralScratch(cfg, lanes.activeStorageRunIds());
setInterval(() => { if (!state.shuttingDown) maintainEphemeralScratch(cfg, lanes.activeStorageRunIds()); }, 6 * 3600_000).unref();
const engineAutomation = attachManagerEngineAutomation(ctx);

const harnessDeps = {
  cfg,
  store,
  body,
  onHarnessMutated: async () => {
    await ctx.pool.closeIdleAgentsForEngine("codex");
    await ctx.pool.closeIdleAgentsForEngine("claude");
    await ctx.pool.closeIdleAgentsForEngine("gemini");
  },
};

const server = http.createServer((req, res) =>
  diagnosticRequest("manager", req, res, async () => {
    res.setHeader("X-Manager-Epoch", managerEpoch);
    res.setHeader("X-Event-Seq", String(state.notificationSeq));
    try {
      const sec = checkManagerRequestSecurity(req);
      if (!sec.ok) {
        return json(res, sec.status, {
          error: sec.error,
          code: sec.code,
          notAccepted: true,
        });
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${cfg.managerPort}`);
      if (state.shutdownFailure) {
        writeShutdownFailureResponse(req, res, url, state.shutdownFailure);
        return;
      }
      const parts = url.pathname.split("/").filter(Boolean);
      if (await handleHarnessRoute(req, res, url, parts, harnessDeps)) return;
      if (await handleManagerReadRoute(req, res, url, parts, ctx)) return;
      if (await handleManagerWorkspaceRoute(req, res, url, parts, ctx)) return;
      if (await handleManagerChatRoute(req, res, url, parts, ctx)) return;
      json(res, 404, { error: "Route not found" });
    } catch (e) {
      writeManagerRouteError(res, e);
    }
  }),
);

server.listen(cfg.managerPort, "127.0.0.1", async () => {
  console.log(
    JSON.stringify({
      service: "manager",
      port: cfg.managerPort,
      pid: process.pid,
      managerEpoch,
    }),
  );
  try {
    const settled = safeAutoReconcileSettledChats(
      store,
      workspaceMail,
      ownerTasks,
      isProjectStopped,
      (conv) => {
        try {
          return !!resumeExecutionBlocker({ ...conv, status: "idle" });
        } catch {
          return true;
        }
      },
      () => false,
    );
    if (settled.length)
      console.log(
        JSON.stringify({
          event: "safe_auto_reconcile_settled",
          count: settled.length,
          chats: settled,
        }),
      );
  } catch {}
  for (const c of store.conversations())
    if (
      ["idle", "completed"].includes(c.status) &&
      store
        .queuedMessages(c.id)
        .some((m) => store.inputDispatchAllowed(m) && (!m.workId || isDirectOwnerInput(m)))
    )
      void ctx.turnEngine.pump(c.id);
  void dispatcher.tick();
  void ctx.dispatch.workspaceTick();
  void backupScheduler.tick();
});

setInterval(() => {
  if (!state.shuttingDown) void backupScheduler.tick();
}, 60000).unref();
setInterval(() => {
  if (state.shuttingDown) return;
  void dispatcher.tick();
  void ctx.dispatch.workspaceTick();
  sidecarAudit.tickRecovery();
  workerPool.tickRecovery();
}, 3000).unref();
store.pruneActivity();
setInterval(() => {
  if (!state.shuttingDown) store.pruneActivity();
}, 3600000).unref();
setInterval(() => {
  if (state.shuttingDown) return;
  if (projectCatalog.refresh()) notify("", false, true);
  capacity.refresh();
  if (capacityRevision !== capacity.revision) {
    capacityRevision = capacity.revision;
    notify("", false, true);
    for (const conv of store.conversations()) {
      if (conv.status === "waiting_quota" && nextQueued(store, conv.id)) {
        setImmediate(() => void ctx.turnEngine.pump(conv.id, true));
      }
    }
  }
}, 5000).unref();

const indexHistories = async () => {
  if (state.shuttingDown || insights.indexing) return;
  insights.syncSearch();
  const specs = entities(cfg).map((s) => ({ ...s, engines: { ...s.engines } }));
  await insights.indexNative(specs, () => profiles(cfg));
};
const insightsTimer = setInterval(() => {
  void indexHistories().catch(() => {});
}, 30000);
if (!cfg.testMode) void indexHistories().catch(() => {});
const nativeObservationTimer = setInterval(
  () => void ctx.sessions.observeNativeSources().catch(() => {}),
  2000,
);
nativeObservationTimer.unref();
if (!cfg.testMode) void ctx.sessions.observeNativeSources().catch(() => {});

const hygieneObserver = startHygieneDriftObserver(cfg, { isShuttingDown: () => state.shuttingDown });
ctx.shutdown = createShutdownController(ctx, server, () => {
  clearInterval(insightsTimer);
  clearInterval(nativeObservationTimer);
  hygieneObserver.stop();
  engineAutomation.dispose();
});
const launcherManaged = process.env.COHAVERO_LAUNCHER_MANAGED === "1" && typeof process.send === "function";
process.on("SIGINT", () => { if (!launcherManaged || !process.connected) void ctx.shutdown.shutdown(); });
process.on("SIGTERM", () => { if (!launcherManaged || !process.connected) void ctx.shutdown.shutdown(); });
process.on("message", (msg) => { if (msg === "cohavero:shutdown") void ctx.shutdown.shutdown(); });
