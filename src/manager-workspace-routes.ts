import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { randomUUID } from "node:crypto";
import { MAX_WORK_RESOLUTION_CHARS, type Work } from "./workspace-mail.ts";
import {
  assertIncomingWorkCas,
  pendingInputForWorkCancellation,
  releaseIncomingWorkConversationHold,
  settleUnsettledIncomingWorkMessage,
} from "./workflow/mail-lifecycle.ts";
import type { Engine, Message } from "./types.ts";
import {
  CommandRejectedError,
  isCommandRejectedError,
  isSqliteBusyError,
  tryAttachmentOrBusyRejection,
} from "./command-errors.ts";
import { assertLaneActionAllowed, type LaneGuardAction } from "./lane-action-guards.ts";
import {
  assertObservedDispatchedLane,
  assertScopedCurrentEntity,
  observeDispatchedLaneAvailability,
  type ObservedDispatchedLane,
} from "./dispatched-lane-guard.ts";
import { isLaneEffectivelyStopped } from "./owner-stop-store.ts";
import type { ManagerContext } from "./manager-context.ts";
import { json, semanticEtag } from "./http.ts";
import {
  getCachedConversationsSummary,
  readCachedHygieneDriftReport,
  runtimeProjectionFingerprint,
  setCachedConversationsSummary,
} from "./read-cache.ts";
import { workspaceDatabase, localHostIdentity } from "./config.ts";
import { dataLimits } from "./data-limits.ts";
import { profiles, entities } from "./catalog.ts";
import { findEntitySpec, sameLane } from "./lane-identity.ts";
import { createEntity } from "./entity-create.ts";
import { setEntityDisplayName } from "./entity-display-name.ts";
import { updateCharterFrontmatter } from "./entity-session.ts";
import { sessionOverview } from "./session-overview.ts";
import { modelConnections, saveConnection, probeConnection } from "./models.ts";
import { safeProjectFile } from "./document-reader.ts";
import { receiveAttachment } from "./attachment-storage.ts";
import { contentDatabasePath } from "./storage-objects.ts";
import { sqliteStorageWritesEnabled } from "./content-storage.ts";
import { sqliteStorageWriterEnabled } from "./storage-main-binding.ts";
import { requireProjectRoot, saveProjectProperties, projectRootReadScope } from "./harness-runtime/project-manifest.ts";
import { updateProjectProjection } from "./harness-workflow/canonical-projects.ts";
import { refreshBoundNative } from "./harness-workflow/native-read-adapter.ts";
import { nativeHistoryPage } from "./harness-workflow/native-history-store.ts";
import { bootstrapPresentation, registeredNativeSource, describeNativeSource } from "./harness-workflow/native-bootstrap.ts";
import { inspectRegisteredDrain } from "./service-lifecycle.ts";
import { drainLoopback } from "./manager-shutdown.ts";
import {getMaxConcurrentGlobal} from './worker-pool-scheduler.ts';
import type {ActiveWorkersSnapshot} from './worker-pool-schema.ts';
import {
  installPitfallsInboxSchema, listPitfallsInbox, PITFALL_STATUSES, resolvePitfallInboxItem,
} from "./pitfalls-inbox.ts";
import { diagnosticStatus } from "./stall-diagnostics.ts";
import { buildManagerHealthPayload, sanitizeExternalWorkIntent } from "./same-task-authority.ts";
import {
  MANAGED_ENGINES,
  installEngineVersionFromPath,
  listEngineVersions,
  removeEngineVersion,
  switchEngineVersion,
} from "./engine-versions.ts";
import {
  applyWorkerPoolSettingsUpdate,
  readWorkerPoolSettingsSnapshot,
} from "./worker-pool-settings.ts";
import {
  assignProjectsToFolder,
  createProjectFolder,
  deleteProjectFolder,
  renameProjectFolder,
  reorderProjectFolders,
  verifyAssignableVaultProjects,
} from "./project-folders.ts";
import { projectStopKey, validOwnerStop } from "./lane-availability.ts";
import { nextQueued } from "./delivery.ts";
import { cooperativeReadBatched } from "./read-projection.ts";
import { handleManagerInternalRoute } from "./manager-internal-routes.ts";
import { collectHygieneDriftReportAsync, summarizeEntityStorageProfiles } from "./hygiene-audit.ts";
import { canonicalizeProtectedPath } from "./store-lock.ts";
import { getStorageJobManager, type StorageJobAction } from "./storage-jobs.ts";
import { isValidSingleStorageSegment } from "./storage-routing.ts";
import {
  collectStorageUsageSnapshot,
  invalidateSizeCachePaths,
  invalidateStorageUsageCache,
  readCachedStorageUsageSnapshot,
} from "./storage-usage.ts";
import {
  executeManagedCacheQuarantine,
  planManagedCacheQuarantine,
  purgeExpiredQuarantine,
  restoreQuarantinedItem,
  type QuarantineBarriers,
} from "./storage-quarantine.ts";

// Both cancellation routes must verify the same adapter and native session before settling an input.
export async function withIncomingWorkCancellation<T>(
  ctx: ManagerContext,
  work: Work,
  guard: (cid: string, ignoreChanging: boolean) => void,
  commit: (ignoreChanging: boolean) => T,
): Promise<T> {
  const { store, workspaceMail } = ctx;
  const cid = work.conversationId;
  const pending = (w: Work) =>
    w.origin !== "chat" && w.status === "uncertain" ? pendingInputForWorkCancellation(store, w) : null;
  if (!cid || !pending(work)) {
    return store.transaction(() => {
      if (pending(workspaceMail.get(work.id)))
        throw new CommandRejectedError("INCOMING_WORK_CHANGED", "Work input changed before cancellation.", 409);
      return commit(false);
    }, true);
  }
  return withIncomingWorkTeardown(ctx, cid, (ignoreChanging) => {
    guard(cid, ignoreChanging);
    const live = workspaceMail.get(work.id);
    assertIncomingWorkCas(live, cid, { expectedUpdatedAt: work.updatedAt, expectedStatus: "uncertain" });
    const input = pending(live);
    if (!input || input.id !== work.messageId)
      throw new CommandRejectedError("BUSY", "Pending input changed. Verify the work before cancelling.", 409);
    return input;
  }, () => commit(true));
}

// Validate the live work before teardown and again under the write lock after the last await.
async function withIncomingWorkTeardown<T>(
  ctx: ManagerContext,
  cid: string,
  validate: (ignoreChanging: boolean) => Message | null,
  commit: (input: Message | null) => T,
): Promise<T> {
  const { lanes, store } = ctx;
  ctx.assertNotChanging(cid);
  const agent = lanes.getAgent(cid);
  const observe = typeof ctx.sessions?.currentSessionForConversation === "function";
  const check = (ignoreChanging: boolean) => {
    const input = validate(ignoreChanging);
    if (lanes.isBusy(cid, { includeRequests: true, includeLiveTurn: true, includeAssignment: true, ignoreChanging }))
      throw new CommandRejectedError("BUSY", "Wait for the current operation to finish.", 409);
    return input;
  };
  check(false);
  const before = store.get(cid);
  let observed: ObservedDispatchedLane | undefined;
  lanes.setChanging(cid, true);
  try {
    if (observe) {
      observed = await observeDispatchedLaneAvailability(ctx, before, { ignoreChanging: true });
      assertObservedDispatchedLane(ctx, cid, observed, { ignoreChanging: true });
    }
    if (agent) {
      check(true);
      if (lanes.getAgent(cid) !== agent)
        throw new CommandRejectedError("BUSY", "Lane agent changed during verification.", 409);
      await agent.close();
      lanes.deleteAgent(cid, agent);
      if (observe) {
        observed = await observeDispatchedLaneAvailability(ctx, before, { ignoreChanging: true });
        assertObservedDispatchedLane(ctx, cid, observed, { ignoreChanging: true });
      }
    }
  } finally {
    // No await before the write lock. The transaction's unlock check counts changing as busy.
    lanes.setChanging(cid, false);
  }
  return store.transaction(() => {
    if (lanes.hasAgent(cid) || lanes.isRuntimeBusy(cid))
      throw new CommandRejectedError("BUSY", "Lane became active during verification.", 409);
    if (observed) assertObservedDispatchedLane(ctx, cid, observed, { ignoreChanging: true });
    return commit(check(true));
  }, true);
}

export async function handleManagerWorkspaceRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  parts: string[],
  ctx: ManagerContext,
): Promise<boolean> {
  const {
    cfg,
    managerEpoch,
    store,
    workspaceMail,
    insights,
    dispatcher,
    capacity,
    accountResets,
    quotaRefresh,
    backupScheduler,
    ownerStops,
    projectCatalog,
    liveModelCatalog,
    engineAutoUpdater,
    lanes,
    clients,
    state,
    body,
    readProjection,
    entitySpec,
    checkedOwnerControl,
    submitWorkspaceWork,
    publicActivity,
    notify,
    notifyInsights,
    event,
  } = ctx;

  if (url.pathname === "/api/hygiene/status" && req.method === "GET") {
    const includeVaultScan = url.searchParams.get("vault") !== "0";
    const forceRefresh = url.searchParams.get("refresh") === "1";
    const cacheKey = includeVaultScan ? "with_vault" : "no_vault";
    const { report: driftReport, hit } = await readCachedHygieneDriftReport(
      state,
      cacheKey,
      () => collectHygieneDriftReportAsync(cfg, { includeVaultScan, persistLog: false }),
      { forceRefresh },
    );
    if (typeof res.setHeader === "function") res.setHeader("X-Hygiene-Cache", hit ? "hit" : "miss");
    const allEntities = entities(cfg).map((e) => ({id: e.id, project: e.project, entity: e.entity}));
    const activeLaneTempRuns: Array<{ conversationId: string; runId: string; projectKey: string; laneKey: string; runTempDir: string }> = [];
    for (const [cid, agent] of lanes.agentEntries()) {
      const alloc = (agent as any)?.laneRunAllocation;
      if (alloc?.runId) {
        activeLaneTempRuns.push({
          conversationId: cid,
          runId: alloc.runId,
          projectKey: alloc.projectKey,
          laneKey: alloc.laneKey,
          runTempDir: alloc.runTempDir,
        });
      }
    }
    const loadedPolicy = driftReport.storage.ok ? driftReport.storage.paths.policy : null;
    json(res, 200, {
      driftReport,
      profilesSummary: summarizeEntityStorageProfiles(allEntities, loadedPolicy),
      activeLaneTempRuns,
    });
    return true;
  }

  const assertExpectedManagerEpoch = (request: http.IncomingMessage): void => {
    const raw = request.headers?.["x-cohavero-expected-manager-epoch"];
    if (raw === undefined) return;
    const expected = String(Array.isArray(raw) ? raw[0] : raw).trim();
    if (!expected || expected !== managerEpoch) {
      throw Object.assign(Error("Manager instance epoch mismatch; refusing storage operation"), {
        status: 409,
        code: "MANAGER_EPOCH_MISMATCH",
      });
    }
  };

  const buildQuarantineBarriers = (
    failClosed = false,
    extraShouldStop?: () => boolean,
  ): QuarantineBarriers => {
    const activeRunIds = new Set<string>();
    const activePaths = new Set<string>();
    let barriersUnavailable = false;
    const normBarrierPath = (p: string) => {
      const full = path.resolve(p).replace(/[\\/]+$/, "");
      return process.platform === "win32" ? full.toLowerCase() : full;
    };
    for (const [, agent] of lanes.agentEntries()) {
      const alloc = (agent as any)?.laneRunAllocation;
      if (alloc?.runId) activeRunIds.add(String(alloc.runId));
      if (alloc?.runTempDir) activePaths.add(normBarrierPath(String(alloc.runTempDir)));
      if (alloc?.runScratchDir) activePaths.add(normBarrierPath(String(alloc.runScratchDir)));
    }
    const activeWorkIds = new Set<string>();
    try {
      for (const w of workspaceMail.activeWorks()) {
        if (w?.id) activeWorkIds.add(w.id);
      }
    } catch (err) {
      if (failClosed) {
        throw Object.assign(Error("Cannot verify active works; storage mutation refused fail-closed"), {
          status: 503,
          code: "BARRIERS_UNAVAILABLE",
          cause: err,
        });
      }
      barriersUnavailable = true;
    }
    const activeConversationIds = new Set<string>();
    const stoppedConversationIds = new Set<string>();
    const stoppedProjectIds = new Set<string>();
    try {
      for (const c of store.conversations()) {
        if (c.status === "running" || c.status === "reconciling" || lanes.isRuntimeBusy(c.id)) {
          activeConversationIds.add(c.id);
        }
        if (isLaneEffectivelyStopped(store.db, c)) {
          stoppedConversationIds.add(c.id);
        }
      }
    } catch (err) {
      if (failClosed) {
        throw Object.assign(Error("Cannot verify active conversations; storage mutation refused fail-closed"), {
          status: 503,
          code: "BARRIERS_UNAVAILABLE",
          cause: err,
        });
      }
      barriersUnavailable = true;
    }
    try {
      const stopRows = store.db
        .prepare(
          "SELECT id,data FROM dispatcher_meta WHERE id LIKE 'owner-stop:project:%' AND id NOT LIKE '%:audit:%'",
        )
        .all() as Array<{ id: string; data: string }>;
      for (const row of stopRows) {
        let stopped = false;
        try {
          const parsed = JSON.parse(row.data);
          stopped = !validOwnerStop(parsed) || parsed.stopped === true;
        } catch {
          stopped = true;
        }
        if (stopped) {
          const rawKey = row.id.slice("owner-stop:project:".length);
          let decoded: string;
          try {
            decoded = decodeURIComponent(rawKey);
          } catch {
            if (failClosed) {
              throw Object.assign(Error("Malformed project owner-stop key; refusing fail-closed"), {
                status: 503,
                code: "BARRIERS_UNAVAILABLE",
              });
            }
            barriersUnavailable = true;
            continue;
          }
          if (decoded) stoppedProjectIds.add(decoded);
        }
      }
    } catch (err: any) {
      if (!/no such table:\s*dispatcher_meta/i.test(String(err?.message || err))) {
        if (failClosed) {
          throw Object.assign(Error("Cannot verify owner project Stop controls; refusing fail-closed"), {
            status: 503,
            code: "BARRIERS_UNAVAILABLE",
            cause: err,
          });
        }
        barriersUnavailable = true;
      }
    }
    try {
      for (const p of projectCatalog.value.projects) {
        if (workspaceMail.projectMode(p.id) === "paused") {
          stoppedProjectIds.add(p.id);
        }
      }
    } catch {
      if (failClosed) {
        throw Object.assign(Error("Cannot verify catalog project Stop mode; refusing fail-closed"), {
          status: 503,
          code: "BARRIERS_UNAVAILABLE",
        });
      }
      barriersUnavailable = true;
    }
    return {
      activeRunIds,
      activePaths,
      activeWorkIds,
      activeConversationIds,
      stoppedConversationIds,
      stoppedProjectIds,
      ...(barriersUnavailable ? { barriersUnavailable: true } : {}),
      shouldStop: () =>
        state.shuttingDown ||
        state.handoverFrozen ||
        workspaceMail.stopped ||
        Boolean(extraShouldStop?.()),
      refreshBarriers: () => buildQuarantineBarriers(true, extraShouldStop),
    };
  };

  const withTrackedStorageOp = async <T>(fn: () => Promise<T>): Promise<T> => {
    state.activeStorageOps = (state.activeStorageOps || 0) + 1;
    try {
      return await fn();
    } finally {
      state.activeStorageOps = Math.max(0, (state.activeStorageOps || 1) - 1);
    }
  };

  const parseQuarantineFilterBody = (data: any) => {
    const out: {
      projectKey?: string;
      allocationIds?: string[];
      minClosedAgeDays?: number;
      quarantineTtlDays?: number;
      maxQuarantineBytes?: number;
    } = {};
    if (data && typeof data === "object") {
      if (data.projectKey !== undefined) {
        if (
          typeof data.projectKey !== "string" ||
          !data.projectKey.trim() ||
          !isValidSingleStorageSegment(data.projectKey.trim())
        ) {
          throw Object.assign(Error("projectKey must be a valid non-empty storage segment"), {
            status: 400,
            code: "INVALID_PROJECT_FILTER",
          });
        }
        out.projectKey = data.projectKey.trim();
      }
      if (data.allocationIds !== undefined) {
        if (
          !Array.isArray(data.allocationIds) ||
          data.allocationIds.some((v: unknown) => typeof v !== "string" || !v.trim())
        ) {
          throw Object.assign(Error("allocationIds must be an array of strings"), { status: 400, code: "INVALID_PARAM" });
        }
        out.allocationIds = data.allocationIds.map((v: string) => v.trim());
      }
      if (data.minClosedAgeDays !== undefined) {
        const n = Number(data.minClosedAgeDays);
        if (!Number.isFinite(n) || n < 1 || n > 3650) {
          throw Object.assign(Error("minClosedAgeDays must be between 1 and 3650"), { status: 400, code: "INVALID_PARAM" });
        }
        out.minClosedAgeDays = Math.floor(n);
      }
      if (data.quarantineTtlDays !== undefined) {
        const n = Number(data.quarantineTtlDays);
        if (!Number.isFinite(n) || n < 1 || n > 3650) {
          throw Object.assign(Error("quarantineTtlDays must be between 1 and 3650"), { status: 400, code: "INVALID_PARAM" });
        }
        out.quarantineTtlDays = Math.floor(n);
      }
      if (data.maxQuarantineBytes !== undefined) {
        const n = Number(data.maxQuarantineBytes);
        if (!Number.isFinite(n) || n < 1) {
          throw Object.assign(Error("maxQuarantineBytes must be a positive number"), { status: 400, code: "INVALID_PARAM" });
        }
        out.maxQuarantineBytes = Math.floor(n);
      }
    }
    return out;
  };

  const parseQuarantinePurgeBody = (data: any) => {
    let projectKey: string | undefined;
    if (data && data.projectKey !== undefined) {
      if (
        typeof data.projectKey !== "string" ||
        !data.projectKey.trim() ||
        !isValidSingleStorageSegment(data.projectKey.trim())
      ) {
        throw Object.assign(Error("projectKey must be a valid non-empty storage segment"), {
          status: 400,
          code: "INVALID_PROJECT_FILTER",
        });
      }
      projectKey = data.projectKey.trim();
    }
    let quarantineIds: string[] | undefined;
    if (data && data.quarantineIds !== undefined) {
      if (
        !Array.isArray(data.quarantineIds) ||
        data.quarantineIds.length === 0 ||
        data.quarantineIds.some((v: unknown) => typeof v !== "string" || !v.trim())
      ) {
        throw Object.assign(Error("quarantineIds must be a non-empty array of strings"), {
          status: 400,
          code: "INVALID_PARAM",
        });
      }
      quarantineIds = data.quarantineIds.map((v: string) => v.trim());
    }
    const confirmEarly = data?.confirmEarlyPurge === true;
    if (confirmEarly && (!quarantineIds || quarantineIds.length === 0)) {
      throw Object.assign(Error("Early purge requires an explicit non-empty quarantineIds selection"), {
        status: 400,
        code: "EARLY_PURGE_SELECTION_REQUIRED",
      });
    }
    return { projectKey, quarantineIds, confirmEarly };
  };

  if (url.pathname === "/api/storage/quarantine/capabilities" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    json(res, 200, {
      ok: true,
      protocolVersion: 2,
      managerEpoch,
      dbKey: canonicalizeProtectedPath(workspaceDatabase(cfg), "file"),
      runtimeKey: canonicalizeProtectedPath(cfg.runtime, "dir"),
      capabilities: {
        projectScopedPurge: true,
        earlyPurgeRequiresIds: true,
        trackedJobs: true,
        jobCancellation: true,
        ownerStopBarriers: true,
      },
    });
    return true;
  }

  if (url.pathname === "/api/storage/quarantine/jobs" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    assertExpectedManagerEpoch(req);
    if (state.shuttingDown) {
      throw Object.assign(Error("Manager is shutting down"), { status: 503, code: "SHUTTING_DOWN" });
    }
    if (state.handoverFrozen || workspaceMail.stopped) {
      throw Object.assign(Error("Storage mutation blocked while global Stop or handover freeze is active"), {
        status: 409,
        code: "STOPPED",
      });
    }
    const data = await body(req);
    const action = String(data?.action || "") as StorageJobAction;
    if (!["apply", "restore", "purge"].includes(action)) {
      throw Object.assign(Error("action must be one of apply, restore, purge"), {
        status: 400,
        code: "INVALID_PARAM",
      });
    }
    // Validate inputs and barriers synchronously before admitting the tracked background job.
    const applyFilter = action === "apply" ? parseQuarantineFilterBody(data) : null;
    const restoreQid =
      action === "restore"
        ? (() => {
            if (!data || typeof data.quarantineId !== "string" || !data.quarantineId.trim()) {
              throw Object.assign(Error("quarantineId is required"), {
                status: 400,
                code: "INVALID_QUARANTINE_ID",
              });
            }
            return data.quarantineId.trim();
          })()
        : null;
    const purgeOpts = action === "purge" ? parseQuarantinePurgeBody(data) : null;
    buildQuarantineBarriers(true);

    const job = getStorageJobManager(state).start(
      action,
      async ({ isCancelled }) => {
        const jobBarriers = buildQuarantineBarriers(true, isCancelled);
        if (action === "apply" && applyFilter) {
          const result = await executeManagedCacheQuarantine(cfg, {
            ...applyFilter,
            barriers: jobBarriers,
          });
          invalidateSizeCachePaths(
            cfg,
            result.quarantined.map((q) => q.originalPath),
          );
          invalidateStorageUsageCache(state, cfg);
          return result;
        }
        if (action === "restore" && restoreQid) {
          const result = await restoreQuarantinedItem(cfg, restoreQid, {
            barriers: jobBarriers,
            shouldStop: jobBarriers.shouldStop,
          });
          invalidateSizeCachePaths(cfg, [result.restoredPath]);
          invalidateStorageUsageCache(state, cfg);
          return result;
        }
        const result = await purgeExpiredQuarantine(cfg, {
          projectKey: purgeOpts?.projectKey,
          quarantineIds: purgeOpts?.quarantineIds,
          expiredOnly: !purgeOpts?.confirmEarly,
          barriers: jobBarriers,
          shouldStop: jobBarriers.shouldStop,
        });
        invalidateStorageUsageCache(state, cfg);
        return result;
      },
      {
        onStart: () => {
          state.activeStorageOps = (state.activeStorageOps || 0) + 1;
        },
        onFinish: () => {
          state.activeStorageOps = Math.max(0, (state.activeStorageOps || 1) - 1);
          invalidateStorageUsageCache(state, cfg);
        },
      },
    );
    json(res, 202, job);
    return true;
  }

  if (
    parts[1] === "storage" &&
    parts[2] === "quarantine" &&
    parts[3] === "jobs" &&
    parts[4] &&
    !parts[5] &&
    req.method === "GET"
  ) {
    res.setHeader("Cache-Control", "no-store");
    const job = getStorageJobManager(state).get(decodeURIComponent(parts[4]));
    if (!job) {
      json(res, 404, { error: "Storage job not found", code: "STORAGE_JOB_NOT_FOUND" });
      return true;
    }
    json(res, 200, job);
    return true;
  }

  if (
    parts[1] === "storage" &&
    parts[2] === "quarantine" &&
    parts[3] === "jobs" &&
    parts[4] &&
    parts[5] === "cancel" &&
    !parts[6] &&
    req.method === "POST"
  ) {
    res.setHeader("Cache-Control", "no-store");
    assertExpectedManagerEpoch(req);
    const job = getStorageJobManager(state).cancel(decodeURIComponent(parts[4]));
    if (!job) {
      json(res, 404, { error: "Storage job not found", code: "STORAGE_JOB_NOT_FOUND" });
      return true;
    }
    json(res, 200, job);
    return true;
  }

  if (url.pathname === "/api/storage/usage" && req.method === "GET") {
    res.setHeader("Cache-Control", "no-store");
    const includeVaultScan = url.searchParams.get("vault") !== "0";
    const forceRefresh = url.searchParams.get("refresh") === "1";
    const forceDeepRescan = url.searchParams.get("deep") === "1";
    const cacheKey = includeVaultScan ? "with_vault" : "no_vault";
    const barriers = buildQuarantineBarriers(false);
    const catalogProjects = projectCatalog.value.projects.map((p) => ({
      id: p.id,
      name: p.name,
      dir: p.entry ? path.basename(path.dirname(p.entry)) : undefined,
    }));
    const { snapshot, hit } = await readCachedStorageUsageSnapshot(
      state,
      cacheKey,
      () =>
        collectStorageUsageSnapshot(cfg, {
          includeVaultScan,
          forceDeepRescan,
          catalogProjects,
          barriers,
        }),
      { forceRefresh: forceRefresh || forceDeepRescan },
    );
    if (typeof res.setHeader === "function") res.setHeader("X-Storage-Usage-Cache", hit ? "hit" : "miss");
    json(res, 200, snapshot);
    return true;
  }

  if (url.pathname === "/api/storage/quarantine/plan" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    assertExpectedManagerEpoch(req);
    const data = await body(req);
    const filter = parseQuarantineFilterBody(data);
    const plan = await planManagedCacheQuarantine(cfg, {
      ...filter,
      barriers: buildQuarantineBarriers(true),
    });
    json(res, 200, plan);
    return true;
  }

  if (url.pathname === "/api/storage/quarantine/apply" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    assertExpectedManagerEpoch(req);
    if (state.shuttingDown) {
      throw Object.assign(Error("Manager is shutting down"), { status: 503, code: "SHUTTING_DOWN" });
    }
    if (state.handoverFrozen || workspaceMail.stopped) {
      throw Object.assign(Error("Quarantine blocked while global Stop or handover freeze is active"), {
        status: 409,
        code: "STOPPED",
      });
    }
    const data = await body(req);
    const filter = parseQuarantineFilterBody(data);
    const result = await withTrackedStorageOp(() =>
      executeManagedCacheQuarantine(cfg, {
        ...filter,
        barriers: buildQuarantineBarriers(true),
      }),
    );
    invalidateSizeCachePaths(
      cfg,
      result.quarantined.map((q) => q.originalPath),
    );
    invalidateStorageUsageCache(state, cfg);
    json(res, 200, result);
    return true;
  }

  if (url.pathname === "/api/storage/quarantine/restore" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    assertExpectedManagerEpoch(req);
    if (state.shuttingDown) {
      throw Object.assign(Error("Manager is shutting down"), { status: 503, code: "SHUTTING_DOWN" });
    }
    if (state.handoverFrozen || workspaceMail.stopped) {
      throw Object.assign(Error("Quarantine restore blocked while global Stop or handover freeze is active"), {
        status: 409,
        code: "STOPPED",
      });
    }
    const data = await body(req);
    if (!data || typeof data.quarantineId !== "string" || !data.quarantineId.trim()) {
      throw Object.assign(Error("quarantineId is required"), { status: 400, code: "INVALID_QUARANTINE_ID" });
    }
    const restoreBarriers = buildQuarantineBarriers(true);
    const result = await withTrackedStorageOp(() =>
      restoreQuarantinedItem(cfg, data.quarantineId.trim(), {
        barriers: restoreBarriers,
        shouldStop: restoreBarriers.shouldStop,
      }),
    );
    invalidateSizeCachePaths(cfg, [result.restoredPath]);
    invalidateStorageUsageCache(state, cfg);
    json(res, 200, result);
    return true;
  }

  if (url.pathname === "/api/storage/quarantine/purge" && req.method === "POST") {
    res.setHeader("Cache-Control", "no-store");
    assertExpectedManagerEpoch(req);
    if (state.shuttingDown) {
      throw Object.assign(Error("Manager is shutting down"), { status: 503, code: "SHUTTING_DOWN" });
    }
    if (state.handoverFrozen || workspaceMail.stopped) {
      throw Object.assign(Error("Quarantine purge blocked while global Stop or handover freeze is active"), {
        status: 409,
        code: "STOPPED",
      });
    }
    const data = await body(req);
    const { projectKey, quarantineIds, confirmEarly } = parseQuarantinePurgeBody(data);
    const purgeBarriers = buildQuarantineBarriers(true);
    const result = await withTrackedStorageOp(() =>
      purgeExpiredQuarantine(cfg, {
        projectKey,
        quarantineIds,
        expiredOnly: !confirmEarly,
        barriers: purgeBarriers,
        shouldStop: purgeBarriers.shouldStop,
      }),
    );
    invalidateStorageUsageCache(state, cfg);
    json(res, 200, result);
    return true;
  }

  if (url.pathname === "/api/history/v1/native-refresh" && req.method === "POST") {
    if (!store.canonical) throw Error("Canonical history migration is not installed");
    const request = await body(req);
    if (
      Object.keys(request).some((k) => !["sourceId", "budget"].includes(k)) ||
      typeof request.sourceId !== "string" ||
      request.budget !== "expanded"
    )
      throw Error("Exact registered source and expanded read budget required");
    const source = store.db
      .prepare("SELECT engine,profile,session_id FROM harness_native_sources WHERE id=?")
      .get(request.sourceId) as any;
    if (!source) {
      json(res, 404, { error: "Registered native source not found" });
      return true;
    }
    json(
      res,
      200,
      refreshBoundNative(
        store.canonical.history,
        path.dirname(workspaceDatabase(cfg)),
        { engine: source.engine, profile: source.profile, sessionId: source.session_id },
        true,
      ),
    );
    return true;
  }

  const projectProperties = url.pathname.match(/^\/api\/projects\/([0-9a-f-]{36})\/properties$/i);
  if (projectProperties && ["GET", "PATCH"].includes(req.method || "")) {
    res.setHeader("Cache-Control", "no-store");
    try {
      const selected = requireProjectRoot(cfg.projects, projectProperties[1]);
      if (req.method === "GET") {
        json(res, 200, selected.passport);
        return true;
      }
      const saved = saveProjectProperties(selected.projectRoot, projectProperties[1], await body(req));
      if (store.canonical) updateProjectProjection(store.db, saved);
      projectCatalog.refresh();
      notify("", false, true);
      json(res, 200, saved);
      return true;
    } catch (error: any) {
      const status =
        error.code === "project_missing"
          ? "missing"
          : error.code === "project_conflict"
            ? "conflict"
            : "invalid";
      json(res, error.status || 400, {
        status,
        sourcePath: "",
        sourceHash: null,
        reason: error.message,
        code: error.code || "project_properties_error",
      });
      return true;
    }
  }

  if (req.method === "GET" && url.pathname === "/internal/drain-snapshot") {
    drainLoopback(req);
    const drain = await inspectRegisteredDrain(cfg.python, ctx.shutdown.registeredDrainMembers);
    drain.assertCurrent();
    json(res, 200, drain.snapshot);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/limits") {
    json(res, 200, dataLimits(cfg));
    return true;
  }

  if (url.pathname === "/api/project-file/attach" && req.method === "POST") {
    const data = await body(req);
    const target = data.chat
      ? store.get(data.chat)
      : entities(cfg).find((e) => e.project === data.project && e.entity === data.entity);
    if (!target) throw Error("Project or chat not found");
    const file = safeProjectFile(target.cwd, data.path),
      stat = fs.statSync(file);
    if (stat.size > dataLimits(cfg).attachmentBytes)
      throw Error(`File exceeds ${dataLimits(cfg).attachmentMiB} MiB`);
    const mime =
      (
        {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".gif": "image/gif",
          ".pdf": "application/pdf",
        } as Record<string, string>
      )[path.extname(file).toLowerCase()] || "application/octet-stream";
    const item = await receiveAttachment(
      store,
      cfg.work,
      path.basename(file),
      mime,
      dataLimits(cfg).attachmentBytes,
      fs.createReadStream(file),
      cfg.attachmentsPath,
      sqliteStorageWritesEnabled()
        ? contentDatabasePath(store.db, cfg.work)
        : undefined,
    );
    const { path: _discard, storage: _discardStorage, ...visible } = item;
    json(res, 201, visible);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/pitfalls-inbox") {
    res.setHeader("Cache-Control", "no-store");
    const params = url.searchParams;
    const requested = params.get("status") ?? "pending";
    const status = requested === "all" ? "all" : PITFALL_STATUSES.find(value => value === requested);
    if (!status || params.getAll("status").length > 1) {
      json(res, 400, {error: "Invalid pitfall status", code: "PITFALL_INVALID_STATUS"});
      return true;
    }
    const projectId = params.get("projectId")?.trim();
    const taskId = params.get("taskId")?.trim();
    if (projectId === "" || taskId === "" || params.getAll("projectId").length > 1 || params.getAll("taskId").length > 1) {
      json(res, 400, {error: "Expected a non-empty projectId or taskId", code: "PITFALL_INVALID_FILTER"});
      return true;
    }
    const limits = params.getAll("limit");
    const limit = limits.length ? Number(limits[0]) : 50;
    if (limits.length > 1 || (limits.length && !/^\d+$/.test(limits[0])) || limit < 1 || limit > 200) {
      json(res, 400, {error: "Invalid limit parameter", code: "PITFALL_INVALID_LIMIT"});
      return true;
    }
    const projects = projectCatalog.value.projects.map(p => ({id: p.id, name: p.name}));
    const cursors = params.getAll("cursor");
    if (cursors.length > 1) {
      json(res, 400, {error: "Invalid pitfall cursor", code: "PITFALL_INVALID_CURSOR"});
      return true;
    }
    try {
      const result = listPitfallsInbox(store.db, {projectId, status, taskId, limit, cursor: cursors[0]});
      json(res, 200, {...result, projects});
    } catch (error: any) {
      if (error?.code !== "PITFALL_INVALID_CURSOR") throw error;
      json(res, 400, {error: error.message, code: error.code});
    }
    return true;
  }

  if (req.method === "POST" && parts.length === 4 && parts[0] === "api" &&
      parts[1] === "pitfalls-inbox" && parts[3] === "resolve") {
    if (state.shuttingDown) {
      json(res, 503, {error: "Manager is shutting down", code: "MANAGER_SHUTTING_DOWN"});
      return true;
    }
    let id = "";
    try { id = decodeURIComponent(parts[2]); } catch { /* Invalid percent encoding. */ }
    if (!id.trim()) {
      json(res, 400, {error: "Invalid pitfall ID", code: "PITFALL_INVALID_ID"});
      return true;
    }
    let data;
    try {
      data = await body(req);
    } catch (error: any) {
      if (error?.status !== 400) throw error;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      json(res, 400, {error: "Invalid request body", code: "PITFALL_INVALID_STATUS"});
      return true;
    }
    if (state.shuttingDown) {
      json(res, 503, {error: "Manager is shutting down", code: "MANAGER_SHUTTING_DOWN"});
      return true;
    }
    installPitfallsInboxSchema(store.db);
    try {
      const item = resolvePitfallInboxItem(store.db, {
        id, status: data.status, kbTargetRef: data.kbTargetRef ?? null,
        reviewedBy: typeof data.reviewedBy === "string" ? data.reviewedBy : "owner",
      });
      json(res, 200, {item});
    } catch (error: any) {
      if (error?.status !== 400 && error?.status !== 404) throw error;
      json(res, error.status, {error: error.message, code: error.code});
    }
    return true;
  }

  if (url.pathname === "/api/insights/read" && req.method === "POST") {
    const data = await body(req);
    const changed = insights.acknowledge(
      data.items,
      data.unread === true,
      data.automatic === true,
      data.clearReminders === true,
    );
    if (changed !== 0 && Array.isArray(data.items) && data.items.length > 0) {
      notifyInsights();
    }
    json(res, 200, { ok: true });
    return true;
  }

  if (
    state.shuttingDown &&
    req.method === "POST" &&
    !(url.pathname === "/internal/backup" && backupScheduler.busy) &&
    url.pathname !== "/api/worker-pool/settings"
  )
    throw Error("Manager is shutting down");

  if (url.pathname === "/api/workspace/send" && req.method === "POST") {
    const intent = await body(req);
    try {
      const result = submitWorkspaceWork("owner", {
        ...sanitizeExternalWorkIntent(intent),
        parent: undefined,
        cause: undefined,
      });
      json(res, result.duplicate ? 200 : 201, result);
      setImmediate(() => void ctx.dispatch.workspaceTick());
      return true;
    } catch (e: any) {
      // Synchronous transaction failed; pre-write CommandRejectedError or absent receipt proves notAccepted.
      const busy = isSqliteBusyError(e);
      let notAccepted = isCommandRejectedError(e) || e?.notAccepted === true;
      if (!notAccepted) {
        try {
          notAccepted = !workspaceMail.receipt("owner", String(intent.key || ""));
        } catch {
          notAccepted = false;
        }
      }
      const status =
        Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599
          ? e.status
          : busy
            ? 503
            : 400;
      const code = busy
        ? "SQLITE_BUSY"
        : typeof e?.code === "string" && e.code
          ? e.code
          : undefined;
      const retryable = e?.retryable === true || busy;
      json(res, status, {
        error: e.message,
        notAccepted,
        ...(code ? { code } : {}),
        ...(typeof e?.attachmentId === "string" && e.attachmentId ? { attachmentId: e.attachmentId } : {}),
        ...(retryable ? { retryable: true } : {}),
      });
      return true;
    }
  }

  if (url.pathname === "/api/workspace/publish-identities" && req.method === "POST") {
    if (state.identityPublishing) throw Error("Identity publication is already running");
    state.identityPublishing = true;
    try {
      const result: any[] = [];
      workspaceMail.sync(entities(cfg));
      for (const item of workspaceMail.directory().filter((e) => e.present && !e.declared)) {
        if (state.shuttingDown) break;
        const spec = entitySpec(item);
        if (!spec) continue;
        if (
          store
            .conversations()
            .some((c) => sameLane(c, item) && lanes.isOwnedOrStarting(c.id))
        ) {
          result.push({
            address: item.project + "/" + item.entity,
            published: false,
            reason:
              "Entity is already open; ID will be published on the next managed start",
          });
          continue;
        }
        try {
          const found = entities(cfg).find((e) => sameLane(e, item));
          if (!found?.charter || !fs.existsSync(found.charter))
            throw Error("Entity charter not found");
          updateCharterFrontmatter(found.charter, { entity_id: item.id });
          result.push({
            address: item.project + "/" + item.entity,
            published: true,
            entityId: item.id,
          });
        } catch (e: any) {
          result.push({
            address: item.project + "/" + item.entity,
            published: false,
            reason: e.message,
          });
        }
      }
      workspaceMail.sync(entities(cfg));
      json(res, 200, { entities: result });
      return true;
    } finally {
      state.identityPublishing = false;
    }
  }

  if (url.pathname === "/api/workspace/project-policy" && req.method === "POST") {
    const projectControls = new Map(
      (
        store.db
          .prepare(
            "SELECT id,data FROM dispatcher_meta WHERE id LIKE 'owner-stop:project:%' AND id NOT LIKE '%:audit:%'",
          )
          .all() as { id: string; data: string }[]
      ).map((r) => [r.id, r.data]),
    );
    const data = await body(req);
    const project = String(data.project),
      mode = String(data.mode),
      prior = ownerStops.project(project);
    if (!["paused", "auto"].includes(mode)) throw Error("Unknown project mode");
    let observedRevision = 0;
    const observed = projectControls.get(projectStopKey(project));
    if (observed)
      try {
        const record = JSON.parse(observed);
        observedRevision = validOwnerStop(record) ? record.revision : NaN;
      } catch {
        observedRevision = NaN;
      }
    checkedOwnerControl(
      ownerStops.transitionProject(
        project,
        {
          scope: "project",
          targetId: project,
          expectedRevision:
            data.expectedStopRevision ?? (mode === "paused" ? prior?.revision || 0 : observedRevision),
          operationId: data.operationId || randomUUID(),
          action: mode === "paused" ? "stop" : "resume",
          at: new Date().toISOString(),
        },
        mode === "paused"
          ? () => {
              for (const conv of store.conversations()) {
                if (conv.project === project) {
                  ctx.ownerTasks.disposition.revokeContinuation(conv.id, "project_stop");
                  ctx.sidecarAudit?.revokeDurableWakesInTx(conv.id);
                  ctx.workerPool?.revokeDurableWakesInTx(conv.id);
                }
              }
            }
          : undefined,
      ),
    );
    if (mode === "paused") {
      ctx.onProjectStopped(project);
    }
    const projectChatIds = store
      .conversations()
      .filter((c) => c.project === project)
      .map((c) => c.id);
    const dependentChildIds = workspaceMail.dependentWaitingChildConversations(projectChatIds);
    notify("", true);
    for (const cid of new Set([...projectChatIds, ...dependentChildIds])) {
      notify(cid, true);
    }
    json(res, 200, { ok: true });
    setImmediate(() => void ctx.dispatch.workspaceTick());
    return true;
  }

  if (parts[1] === "workspace" && parts[2] === "work" && parts[3] && req.method === "POST") {
    const data = await body(req);
    let result: Work | null = null;
    let rearmedParentConversationId: string | null = null;
    let cancelledParentConversationId: string | null = null;
    const checkLaneAction = (
      action: LaneGuardAction,
      cid: string,
      options?: { ignoreChanging?: boolean },
    ) => {
      const conv = store.get(cid);
      let historicalError: string | undefined;
      try {
        assertScopedCurrentEntity(ctx, conv);
      } catch (err: any) {
        historicalError = err?.message || "Conversation is no longer the current session of this entity";
      }
      assertLaneActionAllowed(action, {
        historicalError,
        busy: lanes.isBusy(cid, { includeRequests: true, ignoreChanging: options?.ignoreChanging }),
        conversationStatus: conv.status,
        stopped: isLaneEffectivelyStopped(store.db, conv),
        lanePaused: conv.status === "paused_by_owner" || Boolean(conv.ownerStop?.stopped),
      });
    };
    if (parts[4] === "resume") {
      if (
        data.attachments !== undefined &&
        (!Array.isArray(data.attachments) ||
          data.attachments.some((v: unknown) => typeof v !== "string" || !v))
      ) {
        throw new CommandRejectedError("INVALID_INPUT", "Invalid attachments list", 400);
      }
      if (data.rearmParent !== undefined && typeof data.rearmParent !== "boolean") {
        throw new CommandRejectedError("INVALID_INPUT", "Invalid rearmParent flag", 400);
      }
      if (
        data.expectedConversationId !== undefined &&
        (typeof data.expectedConversationId !== "string" || !data.expectedConversationId.trim())
      ) {
        throw new CommandRejectedError("INVALID_INPUT", "Invalid conversation ID", 400);
      }
      const trimmedResolution = String(data.resolution || "").trim();
      if (trimmedResolution.length > MAX_WORK_RESOLUTION_CHARS) {
        throw new CommandRejectedError(
          "RESOLUTION_TOO_LONG",
          `Work resolution is too long (maximum ${MAX_WORK_RESOLUTION_CHARS} characters). Shorten the text or attach it as a file.`,
          400,
        );
      }
      const resumeAttachments: string[] = Array.isArray(data.attachments) ? data.attachments : [];
      const w = workspaceMail.get(parts[3]);
      if (
        data.expectedConversationId !== undefined &&
        data.expectedConversationId.trim() !== (w.conversationId || "")
      ) {
        throw new CommandRejectedError(
          "INCOMING_WORK_CHANGED",
          "Work item belongs to a different conversation; continuation aborted",
          409,
        );
      }
      if (
        !["waiting_owner", "uncertain"].includes(w.status) ||
        (!trimmedResolution && resumeAttachments.length === 0)
      )
        throw new CommandRejectedError("INVALID_INPUT", "Owner decision after verification is required", 400);
      if (
        data.expected &&
        (data.expected.updatedAt !== w.updatedAt ||
          data.expected.key !== w.key ||
          data.expected.root !== w.root ||
          (data.expected.reason !== undefined && data.expected.reason !== w.reason) ||
          data.expected.reportStatus !== (w.report?.status || "") ||
          data.expected.reportMessageId !== (w.report?.messageId || "") ||
          data.expected.nextStep !== (w.report?.nextStep || ""))
      ) {
        throw new CommandRejectedError(
          "INCOMING_WORK_CHANGED",
          "Work item changed after inspection; continuation aborted",
          409,
        );
      }
      for (const aid of resumeAttachments) {
        try {
          store.attachment(aid);
        } catch (err) {
          const rejected = tryAttachmentOrBusyRejection(err, aid);
          if (rejected) throw rejected;
          throw err;
        }
      }
      const resumeOptions = {
        attachments: resumeAttachments,
        rearmParent: data.rearmParent === true,
        canRearmParent: (parentChat: any) =>
          !lanes.isBusy(parentChat.id, { includeRequests: true }) &&
          !["running", "reconciling", "paused_by_owner"].includes(parentChat.status) &&
          !ctx.laneStopDecision(parentChat, true),
        onParentRearmed: (parentCid: string) => {
          rearmedParentConversationId = parentCid;
        },
      };
      const cid = w.conversationId;
      if (cid) {
        result = await withIncomingWorkTeardown(ctx, cid, (ignoreChanging) => {
          checkLaneAction("resume_incoming_work", cid, { ignoreChanging });
          const live = workspaceMail.get(w.id);
          if (live.conversationId !== cid || live.messageId !== w.messageId || live.updatedAt !== w.updatedAt ||
              live.status !== w.status || live.origin !== w.origin)
            throw new CommandRejectedError("INCOMING_WORK_CHANGED", "Work changed during resume.", 409);
          const unsettledMsg = pendingInputForWorkCancellation(store, live);
          const prevMsg = unsettledMsg ?? (live.messageId ? store.message(live.messageId) : null);
          if (live.messageId && (!prevMsg || prevMsg.conversationId !== cid ||
              (live.origin !== "chat" && prevMsg.workId !== live.id)))
            throw new CommandRejectedError("INCOMING_WORK_CHANGED", "Work input changed during resume.", 409);
          return unsettledMsg;
        }, (unsettledMsg) => {
          const resumed = workspaceMail.resume(w.id, data.resolution || "", data.expected, resumeOptions);
          if (unsettledMsg) settleUnsettledIncomingWorkMessage(store, cid, unsettledMsg);
          releaseIncomingWorkConversationHold(workspaceMail, cid, w.id);
          return resumed;
        });
        event(
          cid,
          "work_resolution",
          "Owner authorized work continuation after verification",
          { workId: w.id, resolution: data.resolution || "", attachments: resumeAttachments },
        );
      } else result = workspaceMail.resume(w.id, data.resolution || "", data.expected, resumeOptions);
    } else if (parts[4] === "cancel") {
      const hasCas =
        data.expectedConversationId !== undefined ||
        data.expectedUpdatedAt !== undefined ||
        data.expectedStatus !== undefined ||
        data.expectedMessageId !== undefined;
      const assertInactive = (cid: string) => {
        if (lanes.isBusy(cid, { includeRequests: true }) || store.get(cid).status === "running")
          throw new CommandRejectedError(
            "BUSY",
            "Task is still running; stop the worker in chat first",
            409,
          );
      };
      const guard = (cid: string, ignoreChanging: boolean) =>
        checkLaneAction("cancel_incoming_work", cid, { ignoreChanging });
      if (hasCas) {
        const isDispatchedCas =
          data.expectedStatus === "dispatched" || data.expectedMessageId !== undefined;
        if (isDispatchedCas) {
          if (
            typeof data.expectedConversationId !== "string" ||
            !data.expectedConversationId.trim() ||
            typeof data.expectedMessageId !== "string" ||
            !data.expectedMessageId.trim() ||
            (data.expectedStatus !== undefined && data.expectedStatus !== "dispatched") ||
            (data.expectedUpdatedAt !== undefined &&
              (typeof data.expectedUpdatedAt !== "number" ||
                !Number.isSafeInteger(data.expectedUpdatedAt)))
          ) {
            throw new CommandRejectedError(
              "INVALID_INPUT",
              "Invalid work version check fields",
              400,
            );
          }
          const expectedConvId = data.expectedConversationId.trim();
          let observedLane: ObservedDispatchedLane | null = null;
          try {
            observedLane = await observeDispatchedLaneAvailability(ctx, store.get(expectedConvId));
          } catch {
            observedLane = null;
          }
          const cancelled = workspaceMail.cancelDispatchedQueued(
            parts[3],
            expectedConvId,
            data.expectedMessageId.trim(),
            {
              expectedUpdatedAt: data.expectedUpdatedAt,
              reason: typeof data.reason === "string" ? data.reason : undefined,
              assertConversationInactive: (cid) => assertObservedDispatchedLane(ctx, cid, observedLane),
            },
          );
          result = cancelled.work;
          cancelledParentConversationId = cancelled.parentConversationId;
        } else {
          if (
            typeof data.expectedConversationId !== "string" ||
            !data.expectedConversationId.trim() ||
            (data.expectedUpdatedAt !== undefined &&
              (typeof data.expectedUpdatedAt !== "number" ||
                !Number.isSafeInteger(data.expectedUpdatedAt))) ||
            (data.expectedStatus !== undefined &&
              !["waiting_owner", "uncertain"].includes(data.expectedStatus))
          ) {
            throw new CommandRejectedError(
              "INVALID_INPUT",
              "Invalid work version check fields",
              400,
            );
          }
          const cid = data.expectedConversationId.trim();
          const work = workspaceMail.blockingIncomingWorks(cid).find((w) => w.id === parts[3]);
          if (!work) throw new CommandRejectedError("INCOMING_WORK_CHANGED", "Incoming work not found or already closed", 409);
          assertIncomingWorkCas(work, cid, data);
          const cancelled = await withIncomingWorkCancellation(ctx, work, guard, (ignoreChanging) =>
            workspaceMail.cancelForOwnerOverride(parts[3], cid, {
              expectedUpdatedAt: data.expectedUpdatedAt,
              expectedStatus: data.expectedStatus,
              reason: typeof data.reason === "string" ? data.reason : undefined,
              requireSingleBlocker: false,
              // 116-V3-P1-01: Re-verify charter current-session, idle lane & reconciling atomically inside cancel tx.
              assertConversationInactive: (id) => guard(id, ignoreChanging),
            }),
          );
          result = cancelled.work;
          cancelledParentConversationId = cancelled.parentConversationId;
        }
      } else {
        const preWork = workspaceMail.get(parts[3]);
        let observedLegacyLane: ObservedDispatchedLane | null = null;
        try {
          if (preWork.status === "dispatched" && preWork.conversationId) {
            observedLegacyLane = await observeDispatchedLaneAvailability(
              ctx,
              store.get(preWork.conversationId),
            );
          }
        } catch {
          observedLegacyLane = null;
        }
        result = await withIncomingWorkCancellation(ctx, preWork, guard, (ignoreChanging) =>
          workspaceMail.cancel(parts[3], {
            reason: typeof data.reason === "string" ? data.reason : undefined,
            assertConversationInactive: (cid, work) => {
              if (work?.status === "dispatched") {
                assertObservedDispatchedLane(ctx, cid, observedLegacyLane);
              } else if (work?.status === "uncertain" && work.origin !== "chat") {
                guard(cid, ignoreChanging);
              } else {
                assertInactive(cid);
              }
            },
          }),
        );
        if (result.parent) {
          try {
            cancelledParentConversationId = workspaceMail.get(result.parent).conversationId || null;
          } catch {}
        }
      }
    }
    if (!result) throw Error("Unknown work action");
    if (result.conversationId) notify(result.conversationId, true);
    // A sibling may still need a decision even if the parent's own status did not change.
    if (parts[4] === "resume" && !rearmedParentConversationId && result.parent) {
      try { rearmedParentConversationId = workspaceMail.get(result.parent).conversationId || null; } catch {}
    }
    if (rearmedParentConversationId && rearmedParentConversationId !== result.conversationId)
      notify(rearmedParentConversationId, true);
    if (cancelledParentConversationId && cancelledParentConversationId !== result.conversationId)
      notify(cancelledParentConversationId, true);
    json(res, 200, result);
    if (result.conversationId && (result.origin === "chat" || nextQueued(store, result.conversationId)))
      setImmediate(() => void ctx.turnEngine.pump(result!.conversationId!));
    setImmediate(() => void ctx.dispatch.workspaceTick());
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/dispatcher/auto-dispatch") {
    const data = await body(req);
    if (typeof data.enabled !== "boolean") throw Error("Specify a boolean enabled value");
    const autoDispatch = dispatcher.setAutoDispatch(data.enabled);
    json(res, 200, { ok: true, autoDispatch });
    void dispatcher.tick();
    setImmediate(() => void ctx.dispatch.workspaceTick());
    return true;
  }

  if (await handleManagerInternalRoute(req, res, url, parts, ctx)) return true;

  if (req.method === "GET" && url.pathname === "/api/health") {
    json(
      res,
      200,
      buildManagerHealthPayload({
        cfg,
        store,
        diagnostics: diagnosticStatus(),
        localHost: localHostIdentity(cfg),
        sqliteWrites: sqliteStorageWritesEnabled() && sqliteStorageWriterEnabled(store.db),
        backupScheduler,
        managerEpoch,
        eventSeq: state.notificationSeq,
      }),
    );
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/worker-pool/active") {
    const stats = ctx.workerPool?.getRuntimeStats();
    const snapshot: ActiveWorkersSnapshot = {
      runtime: {
        activeGlobalCount: stats?.activeGlobalCount ?? 0,
        queuedCount: stats?.queuedCount ?? 0,
        pendingFinalizationsCount: stats?.pendingFinalizationsCount ?? 0,
        maxConcurrentGlobal: getMaxConcurrentGlobal(cfg.workerPool ?? {enabled: false}),
        activeAudits: ctx.sidecarAudit?.activeGlobalCount() ?? 0,
        shuttingDown: Boolean(state.shuttingDown || stats?.shuttingDown),
      },
      batches: ctx.workerPool?.activeBatches(new Map(projectCatalog.value.projects.map(p => [p.id, p.name]))) ?? [],
    };
    res.setHeader("Cache-Control", "no-store");
    json(res, 200, snapshot);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/worker-pool/settings") {
    const snap = readWorkerPoolSettingsSnapshot({
      cfg,
      capacity,
      store,
      allProfiles: () => (ctx.allProfiles ? ctx.allProfiles() : profiles(cfg)),
      workerPool: ctx.workerPool,
      sidecarAudit: ctx.sidecarAudit,
      notify,
      shuttingDown: () => state.shuttingDown,
    });
    json(res, 200, snap);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/worker-pool/settings") {
    state.activeSettingsOps = (state.activeSettingsOps || 0) + 1;
    try {
      if (state.shuttingDown) {
        json(res, 503, {
          error: "Manager is shutting down; settings cannot be modified.",
          code: "MANAGER_SHUTTING_DOWN",
          notAccepted: true,
        });
        return true;
      }
      const data = await body(req);
      if (state.shuttingDown) {
        json(res, 503, {
          error: "Manager is shutting down; settings cannot be modified.",
          code: "MANAGER_SHUTTING_DOWN",
          notAccepted: true,
        });
        return true;
      }
      const updated = await applyWorkerPoolSettingsUpdate(
        {
          cfg,
          capacity,
          store,
          allProfiles: () => (ctx.allProfiles ? ctx.allProfiles() : profiles(cfg)),
          workerPool: ctx.workerPool,
          sidecarAudit: ctx.sidecarAudit,
          notify,
          shuttingDown: () => state.shuttingDown,
        },
        data,
      );
      json(res, 200, updated);
    } catch (err: any) {
      const shutdownErr =
        state.shuttingDown ||
        err?.code === "MANAGER_SHUTTING_DOWN" ||
        /manager is shutting down/i.test(String(err?.message || ""));
      if (shutdownErr) {
        json(res, 503, {
          error: "Manager is shutting down; settings cannot be modified.",
          code: "MANAGER_SHUTTING_DOWN",
          notAccepted: true,
        });
        return true;
      }
      const status =
        Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599
          ? err.status
          : err?.code === "ERR_BODY_TOO_LARGE"
            ? 413
            : err instanceof SyntaxError
              ? 400
              : 500;
      json(res, status, {
        error: String(err?.message || err),
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.notAccepted || status < 500 ? { notAccepted: true } : {}),
        ...(err?.settings ? { settings: err.settings } : {}),
      });
    } finally {
      state.activeSettingsOps = Math.max(0, (state.activeSettingsOps || 1) - 1);
    }
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/engines") {
    const conversations = store.conversations();
    const autoUpdate = engineAutoUpdater?.getStatusSnapshot() ?? null;
    json(res, 200, {
      enabled: true,
      modelCatalogRevision: liveModelCatalog.revision,
      autoUpdate,
      engines: MANAGED_ENGINES.map((engine) => {
        const snap = listEngineVersions(cfg, engine);
        const liveOfEngine = conversations.filter((c) => c.engine === engine && lanes.hasAgent(c.id));
        return {
          ...snap,
          liveChats: liveOfEngine.length,
          autoUpdate: autoUpdate?.engines?.[engine] ?? null,
          versions: snap.versions.map((v) => ({
            ...v,
            liveCount: liveOfEngine.filter((c) => c.engineReleaseId === v.version).length,
          })),
        };
      }),
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/engines/check-updates") {
    if (!cfg.testMode && cfg.engineUpdatesEnabled === false) {
      json(res, 403, {
        error: "Engine version management is disabled in configuration",
        code: "ENGINE_UPDATES_DISABLED",
        notAccepted: true,
      });
      return true;
    }
    const data = await body(req);
    const engineParam = typeof data?.engine === "string" && data.engine.trim() ? data.engine.trim() : null;
    if (engineParam && !MANAGED_ENGINES.includes(engineParam as Engine)) {
      throw Object.assign(Error("Unsupported engine"), { status: 400 });
    }
    if (!engineAutoUpdater) {
      throw Object.assign(Error("Engine auto-update service is unavailable"), { status: 503 });
    }
    const results = engineParam
      ? [await engineAutoUpdater.checkEngine(engineParam as Engine, { manual: true })]
      : await engineAutoUpdater.checkAll({ manual: true });
    notify("", false, true);
    json(res, 200, { ok: true, results, autoUpdate: engineAutoUpdater.getStatusSnapshot() });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/engines/auto-update") {
    if (!cfg.testMode && cfg.engineUpdatesEnabled === false) {
      json(res, 403, {
        error: "Engine version management is disabled in configuration",
        code: "ENGINE_UPDATES_DISABLED",
        notAccepted: true,
      });
      return true;
    }
    const data = await body(req);
    if (typeof data?.enabled !== "boolean") {
      throw Object.assign(Error("Specify a boolean enabled value"), { status: 400 });
    }
    const engineParam = typeof data?.engine === "string" && data.engine.trim() ? data.engine.trim() : undefined;
    if (engineParam && !MANAGED_ENGINES.includes(engineParam as Engine)) {
      throw Object.assign(Error("Unsupported engine"), { status: 400 });
    }
    if (!engineAutoUpdater) {
      throw Object.assign(Error("Engine auto-update service is unavailable"), { status: 503 });
    }
    const autoUpdate = engineAutoUpdater.setAutoUpdateEnabled(data.enabled, engineParam as Engine | undefined);
    notify("", false, true);
    json(res, 200, { ok: true, autoUpdate });
    return true;
  }

  if (
    req.method === "POST" &&
    parts[1] === "engines" &&
    MANAGED_ENGINES.includes(parts[2] as Engine)
  ) {
    const engine = parts[2] as Engine;
    if (!cfg.testMode && cfg.engineUpdatesEnabled === false) {
      json(res, 403, {
        error: "Engine version management is disabled in configuration",
        code: "ENGINE_UPDATES_DISABLED",
        notAccepted: true,
      });
      return true;
    }
    const data = await body(req);
    const action = parts[3];
    let snapshot;
    let activatedChanged = false;
    if (action === "switch") {
      const targetVersion =
        data.version === null || data.version === undefined || data.version === ""
          ? null
          : String(data.version);
      snapshot = await switchEngineVersion(cfg, engine, targetVersion);
      if (data.closeIdle) await ctx.pool.closeIdleAgentsForEngine(engine);
      activatedChanged = true;
    } else if (action === "install") {
      snapshot = await installEngineVersionFromPath(
        cfg,
        engine,
        data.version,
        data.sourcePath,
        !!data.activate,
      );
      if (data.activate && data.closeIdle) await ctx.pool.closeIdleAgentsForEngine(engine);
      activatedChanged = !!data.activate;
    } else if (action === "remove") {
      const inUse = new Set<string>();
      for (const cid of lanes.agentIds()) {
        try {
          const conv = store.get(cid);
          if (conv.engine === engine && conv.engineReleaseId) inUse.add(conv.engineReleaseId);
        } catch {}
      }
      snapshot = removeEngineVersion(cfg, engine, data.version, inUse);
    } else if (action === "clear-quarantine") {
      if (!engineAutoUpdater) {
        throw Object.assign(Error("Engine auto-update service is unavailable"), { status: 503 });
      }
      const ver = typeof data?.version === "string" && data.version.trim() ? data.version.trim() : undefined;
      const autoUpdate = engineAutoUpdater.clearQuarantine(engine, ver);
      notify("", false, true);
      json(res, 200, { ok: true, autoUpdate, snapshot: listEngineVersions(cfg, engine) });
      return true;
    } else {
      throw Object.assign(Error("Unknown engine version management action"), { status: 400 });
    }
    if (activatedChanged) {
      liveModelCatalog.invalidateEngine(engine, { emit: true });
      void liveModelCatalog
        .refreshEngineRepresentative(engine, () => store.conversations(), { force: true })
        .catch(() => {});
    }
    notify("", false, true);
    json(res, 200, { ok: true, snapshot });
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/capacity") {
    const allProfiles = profiles(cfg);
    if (url.searchParams.get("refresh") === "1") {
      for (const p of allProfiles) {
        if (!p.local && (p.engine === "codex" || p.engine === "gemini")) {
          void quotaRefresh
            .refresh(p)
            .then((changed) => {
              if (changed) notify("", false, true);
            })
            .catch(() => {});
        }
      }
    }
    const overview = sessionOverview(cfg, projectCatalog.value.entities, ctx.sessions.displayRunSnapshot());
    json(res, 200, {
      ...capacity.snapshot(
        allProfiles,
        store.conversations(),
        overview.terminals,
        overview.error,
      ),
      resets: accountResets.list(),
    });
    return true;
  }

  if (req.method === "POST" && parts[1] === "accounts" && parts[2]) {
    const p = profiles(cfg).find((p) => p.id === decodeURIComponent(parts[2]));
    if (!p) throw Error("Account not found");
    const data = await body(req);
    if (parts[3] === "policy") {
      if (accountResets.busy.size) throw Error("Wait for the rate-limit reset to finish");
      const value = capacity.setPolicy(p, data);
      notify("", false, true);
      if (value.enabled) {
        for (const conv of store.conversations()) {
          if (
            conv.status === "waiting_quota" &&
            (conv.profile === p.id || conv.pool.includes(p.id)) &&
            nextQueued(store, conv.id)
          ) {
            setImmediate(() => void ctx.turnEngine.pump(conv.id, true));
          }
        }
      }
      json(res, 200, value);
      return true;
    }
    if (parts[3] === "reset") {
      try {
        const receipt = await accountResets.consume(p, data.id, data.group);
        notify("", false, true);
        json(res, 200, { receipt });
        return true;
      } catch (e: any) {
        json(res, 400, {
          error: e.message,
          notSent: !accountResets.get(data.id),
        });
        return true;
      }
    }
  }

  if (req.method === "POST" && url.pathname === "/api/catalog/refresh") {
    if (projectCatalog.refresh()) notify("", false, true);
    json(res, 200, {
      sync: {
        revision: projectCatalog.value.revision,
        checkedAt: projectCatalog.value.checkedAt,
        error: projectCatalog.value.error,
      },
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/project-folders") {
    const data = await body(req);
    const result = createProjectFolder(
      store.db,
      data,
      (ids) => verifyAssignableVaultProjects(cfg, ids, projectCatalog.value.projects),
      { readInputsActive: store.readInputs.active },
    );
    notify("", false, true);
    json(res, 201, result);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/project-folders/assign") {
    const data = await body(req);
    const result = assignProjectsToFolder(
      store.db,
      data,
      (ids) => verifyAssignableVaultProjects(cfg, ids, projectCatalog.value.projects),
      { readInputsActive: store.readInputs.active },
    );
    if (result.changedCount > 0) notify("", false, true);
    json(res, 200, result);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/project-folders/reorder") {
    const data = await body(req);
    const result = reorderProjectFolders(store.db, data, {
      readInputsActive: store.readInputs.active,
    });
    if (result.changed) notify("", false, true);
    json(res, 200, { ok: true, order: result.order });
    return true;
  }

  const folderRenameRoute = url.pathname.match(/^\/api\/project-folders\/([^/]+)\/rename$/);
  if (req.method === "POST" && folderRenameRoute) {
    const data = await body(req);
    const result = renameProjectFolder(store.db, decodeURIComponent(folderRenameRoute[1]), data, {
      readInputsActive: store.readInputs.active,
    });
    if (result.changed) notify("", false, true);
    json(res, 200, result);
    return true;
  }

  const folderDeleteRoute = url.pathname.match(/^\/api\/project-folders\/([^/]+)\/delete$/);
  if (req.method === "POST" && folderDeleteRoute) {
    const data = await body(req);
    const result = deleteProjectFolder(store.db, decodeURIComponent(folderDeleteRoute[1]), data, {
      readInputsActive: store.readInputs.active,
    });
    notify("", false, true);
    json(res, 200, result);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/entities") {
    const created = createEntity(cfg, await body(req));
    projectCatalog.refresh();
    notify("", false, true);
    json(res, created.duplicate ? 200 : 201, created);
    return true;
  }

  const entityDisplayNameRoute = url.pathname.match(
    /^\/api\/entities\/([0-9a-f-]{36})\/(display-name|rename)$/i,
  );
  if ((req.method === "PATCH" || req.method === "POST") && entityDisplayNameRoute) {
    const data = await body(req);
    const targetEntityId = entityDisplayNameRoute[1];
    if (data?.mode === "slug") {
      json(res, 410, {
        error:
          "Renaming technical slugs is disabled; change the lane display name in the UI.",
      });
      return true;
    }
    const result = setEntityDisplayName(cfg, store, targetEntityId, {
      displayName: data?.displayName,
      title: data?.title,
      reset: data?.reset,
    });
    notify("", false, true);
    json(res, 200, result);
    return true;
  }

  if (
    req.method === "GET" &&
    ["/api/entities/session", "/api/entities/history"].includes(url.pathname)
  ) {
    const spec = findEntitySpec(entities(cfg), {
      entityId: url.searchParams.get("entityId") || undefined,
      project: url.searchParams.get("project") || "",
      entity: url.searchParams.get("entity") || "",
    });
    if (!spec) throw Error("Entity not found");
    const selected = url.searchParams.get("engine");
    const resolvedEngine =
      selected === "claude" || selected === "codex" || selected === "gemini"
        ? selected
        : spec.lastEngine || spec.defaultEngine || "codex";
    const engineInfo = spec.engines[resolvedEngine];
    const binding = {
      engine: resolvedEngine,
      profile: engineInfo?.profile || "",
      sessionId: engineInfo?.sessionId || null,
    };
    if (url.pathname === "/api/entities/history") {
      if (!store.canonical) throw Error("Canonical history migration is not installed");
      const observed = ctx.sessions.displayRunSnapshot();
      if (url.searchParams.get("session") && url.searchParams.get("session") !== binding.sessionId)
        throw Error("Session changed. Refresh history.");
      if (url.searchParams.get("profile") && url.searchParams.get("profile") !== binding.profile)
        throw Error("Profile changed. Refresh history.");
      const bootstrap = bootstrapPresentation(
        registeredNativeSource(store.canonical.history, binding),
      );
      const page = nativeHistoryPage(
        store.canonical.history,
        {
          engine: binding.engine,
          profile: binding.profile,
          nativeId: binding.sessionId,
          createdAt: "9999-12-31T00:00:00.000Z",
        },
        url.searchParams.get("cursor") || "",
        true,
      );
      const source = describeNativeSource(store.canonical.history, binding),
        warning = bootstrap?.warning;
      json(res, 200, {
        ...page,
        source,
        currentSession: ctx.sessions.currentSessionForSpec(spec, observed),
        ...(bootstrap ? { nativeIndex: bootstrap.nativeIndex } : {}),
        ...(warning ? { warning } : {}),
      });
      return true;
    }
    const observed = ctx.sessions.displayRunSnapshot();
    json(res, 200, {
      engine: binding.engine,
      profile: binding.profile,
      sessionId: binding.sessionId,
      source: "saved",
      activeRun: null,
      messages: [],
      currentSession: ctx.sessions.currentSessionForSpec(spec, observed),
    });
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/models") {
    const data = await body(req),
      profile = ".codex-local-" + String(data.id);
    if (
      store
        .conversations()
        .some(
          (c) =>
            c.profile === profile &&
            (lanes.isOwnedOrStarting(c.id) || lanes.isPumping(c.id)),
        )
    )
      throw Error("Connection is in use by an open session; release it first");
    // Existing definitions are immutable in this revision: Terminal may be using the same profile.
    const connection = saveConnection(cfg, data);
    notify("", false, true);
    json(res, 201, connection);
    return true;
  }

  if (req.method === "POST" && url.pathname === "/api/models/probe") {
    const data = await body(req),
      connection = modelConnections(cfg).find((c) => c.id === data.id);
    if (!connection) throw Error("Connection not found");
    json(res, 200, await probeConnection(connection));
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.write(
      `data: ${JSON.stringify({
        connected: true,
        seq: state.notificationSeq,
        managerEpoch,
      })}\n\n`,
    );
    clients.add(res);
    const cleanup = () => {
      clearInterval(timer);
      clients.delete(res);
    };
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }
      if (res.writableLength > 64 * 1024) return;
      try {
        res.write(": keepalive\n\n");
      } catch {
        cleanup();
      }
    }, 20000);
    timer.unref?.();
    req.on("close", cleanup);
    res.on("close", cleanup);
    return true;
  }

  if (req.method === "GET" && url.pathname === "/api/conversations") {
    const isSummary = url.searchParams.get("view") === "summary";
    const startFp = isSummary ? runtimeProjectionFingerprint(ctx) : "";
    if (isSummary) {
      const cached = getCachedConversationsSummary(state, startFp);
      if (cached) {
        json(res, 200, cached.value, cached.validator);
        return true;
      }
    }
    const startVersion = state.summaryListVersion;
    const observed = ctx.sessions.displayRunSnapshot();
    const conversations = store.conversations();
    const workerSummaries = ctx.workerPool?.activeSummaries();
    const directory = workspaceMail.directory();
    const projectRoots = projectRootReadScope(cfg.projects);
    const value = await cooperativeReadBatched(
      conversations,
      readProjection,
      (original) => {
        const current = store.get(original.id),
          read = ctx.sessions.sessionReadSnapshot(current, undefined, projectRoots);
        const snapshot = { conversations: read.conversations, directory, specs: read.specs };
        const {
          bootstrap: _b,
          executionSettings: _es,
          ownerAttentionReport: _oar,
          executionBinding: _eb,
          currentExecution: _ce,
          ...c
        } = current;
        // Entity rows still describe the selected current lane, including when
        // this list row is an older conversation. Recompose after each yield.
        const spec = read.specs[0];
        const currentSession = ctx.sessions.currentSessionForSpec(
          spec || ctx.sessions.personalSessionSpec(current),
          observed,
          spec ? undefined : current,
          read,
        );
        const activeAudit = ctx.sidecarAudit?.activeSummaryForConversation(current.id) ?? null;
        const activeWorkers = workerSummaries?.get(current.id) ?? null;
        return isSummary
          ? {
              id: c.id,
              title: c.title,
              project: c.project,
              entity: c.entity,
              ...(c.entityId ? { entityId: c.entityId } : {}),
              engine: c.engine,
              profile: c.profile,
              model: c.model,
              error: c.error?.slice(0, 500),
              nativeId: c.nativeId,
              autoContinue: c.autoContinue,
              status: c.status,
              updatedAt: c.updatedAt,
              pinned: !!c.pinned,
              currentSession,
              activeAudit,
              activeWorkers,
              ...publicActivity(current, snapshot),
            }
          : { ...c, currentSession, activeAudit, activeWorkers, ...publicActivity(current, snapshot) };
      },
      () => res.destroyed,
    );
    if (res.destroyed) return true;
    if (isSummary) {
      const validator = semanticEtag(
        res,
        value.map((row: any) => {
          const {
            currentSession: cs,
            attention: rowAtt,
            activity: rowAct,
            ...restRow
          } = row || {};
          const {
            observedAt: _csObsAt,
            processObservedAt: _csProcAt,
            observationOrder: _csOrd,
            attention: csAtt,
            ...stableCs
          } = (cs || {}) as any;
          const stableCsAtt = csAtt && typeof csAtt === "object" ? { ...csAtt, revision: undefined } : csAtt;
          const stableRowAtt = rowAtt && typeof rowAtt === "object" ? { ...rowAtt, revision: undefined } : rowAtt;
          const stableRowAct = rowAct && typeof rowAct === "object" ? { ...rowAct, revision: undefined } : rowAct;
          return {
            ...restRow,
            currentSession: {
              ...stableCs,
              attention: stableCsAtt,
              _semanticVersion: ctx.sessions.semanticVersionFor?.(cs) ?? 0,
            },
            attention: stableRowAtt,
            activity: stableRowAct,
          };
        }),
      );
      if (state.summaryListVersion === startVersion && runtimeProjectionFingerprint(ctx) === startFp) {
        state.summaryListCache = { version: startVersion, at: Date.now(), value };
        setCachedConversationsSummary(state, {
          fingerprint: startFp,
          at: Date.now(),
          value,
          validator,
        });
      }
      json(res, 200, value, validator);
      return true;
    }
    json(res, 200, value);
    return true;
  }

  return false;
}
