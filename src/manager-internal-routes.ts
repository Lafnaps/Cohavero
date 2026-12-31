import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import {validateTaskReportContinuationOptions} from './owner-tasks.ts';
import {validateWaitFor} from './owner-attention.ts';
import {validateReportText} from './task-limits.ts';
import {json, body as readBody} from './http.ts';
import {CommandRejectedError} from './command-errors.ts';
import {nextQueued} from './delivery.ts';
import {checkUnstartedDispatchedWorkCancel} from './workflow/mail-lifecycle.ts';
import {exportBackup} from './backup.ts';
import {dataLimits} from './data-limits.ts';
import {receiveAttachment} from './attachment-storage.ts';
import {captureResultPublication, commitResultPublication} from './result-publication.ts';
import {sqliteStorageWritesEnabled} from './content-storage.ts';
import {contentDatabasePath} from './storage-objects.ts';
import {enumerateStorageReferences} from './storage-references.ts';
import {enumerateColdReferences, mainColdBinding} from './cold-history.ts';
import {diagnosticMeasure} from './stall-diagnostics.ts';
import {registeredDrainRevision} from './service-lifecycle.ts';
import {drainLoopback} from './manager-shutdown.ts';
import {verifyTaskProxyToken} from './http-security.ts';
import {entities} from './catalog.ts';
import {listProjectManifestReads, resolveProjectIdentity} from './harness-runtime/project-manifest.ts';
import {
  isInternalWorkPath,
  isProtectedPath,
  rejectSymlinkPath,
  verifyPhysicalRootBoundary,
  within,
} from './document-reader.ts';
import {
  enqueueHandoverResume,
  readConfirmedActiveGeneration,
} from './manual-self-continue.ts';
import {allPendingScheduled} from './task-disposition.ts';
import {buildValidatedSendWorkInput, resolveSameTaskOwnerId} from './same-task-authority.ts';
import {handleHygieneLockRequest} from './hygiene-lock.ts';
import {workspaceDatabase} from './config.ts';
import {
  allocateTaskWorkDir,
  loadValidatedStoragePaths,
  recordWorkResultRef,
  resolveManagedPublishRoots,
  resolveSharedWorkTaskKey,
} from './storage-routing.ts';
import type {ManagerContext} from './manager-context.ts';

export async function handleManagerInternalRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  parts: string[],
  ctx: ManagerContext,
): Promise<boolean> {
  const {
    cfg,
    store,
    workspaceMail,
    ownerTasks,
    dispatcher,
    backupScheduler,
    accountResets,
    quotaRefresh,
    lanes,
    state,
    body,
    maintenanceInputPending,
    isProjectStopped,
    laneStopDecision,
    submitWorkspaceWork,
    notify,
    event,
    patch,
  } = ctx;

  if (req.method === 'POST' && url.pathname === '/internal/maintenance/hygiene-lock') {
    drainLoopback(req);
    const data = await readBody(req);
    const out = await handleHygieneLockRequest(data, ctx);
    json(res, out.status, out.body);
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/internal/handover-freeze') {
    drainLoopback(req);
    const data = await readBody(req);
    const frozen = data?.frozen !== false;
    ctx.setHandoverFrozen(frozen);
    let activeScheduledCount = 0;
    const busyChats: string[] = [];
    for (const c of store.conversations()) {
      if (
        c.status === 'running' ||
        c.status === 'reconciling' ||
        (c.status === 'queued' && maintenanceInputPending(c)) ||
        lanes.isRuntimeBusy(c.id)
      ) {
        busyChats.push(c.id);
      }
      if (c.activeTaskId) {
        try {
          const w = workspaceMail.get(c.activeTaskId);
          if (w.origin === 'chat' && w.conversationId === c.id) {
            activeScheduledCount += allPendingScheduled(w.taskDisposition).length;
          }
        } catch {}
      }
    }
    json(res, 200, {
      ok: true,
      handoverFrozen: state.handoverFrozen,
      activeScheduledCount,
      busyChats,
    });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/internal/backup') {
    drainLoopback(req);
    if (state.backupRunning) throw new Error('Backup is already running');
    state.backupRunning = true;
    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    if (typeof res.on === 'function') res.on('close', onClose);
    try {
      const data = await readBody(req);
      json(
        res,
        200,
        await diagnosticMeasure(
          'backup.internal_export',
          () => exportBackup(cfg, store, data.recoveryOwner, abortController.signal),
          {},
          {entryStack: true},
        ),
      );
      return true;
    } finally {
      if (typeof res.off === 'function') res.off('close', onClose);
      state.backupRunning = false;
    }
  }

  if (req.method === 'POST' && url.pathname === '/internal/shutdown') {
    drainLoopback(req);
    const revision = req.headers['x-workspace-drain-revision'];
    let drainDeadline: number | undefined;
    if (revision !== undefined) {
      if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) {
        throw Error('Invalid drain revision');
      }
      const deadline = req.headers['x-workspace-drain-deadline'];
      if (
        typeof deadline !== 'string' ||
        !/^[0-9]+(?:\.[0-9]+)?$/.test(deadline) ||
        !Number.isFinite(Number(deadline)) ||
        Date.now() / 1000 >= Number(deadline)
      ) {
        throw Error('Original drain deadline expired');
      }
      drainDeadline = Number(deadline);
      if (registeredDrainRevision(ctx.shutdown.registeredDrainMembers()).revision !== revision) {
        throw Error('Drain set changed before shutdown');
      }
    }
    if (
      store
        .conversations()
        .some(
          (c) =>
            c.status === 'running' ||
            (c.status === 'queued' && maintenanceInputPending(c)) ||
            (c.status === 'waiting_owner' &&
              (lanes.hasPendingRequests(c.id) ||
                (lanes.hasAgent(c.id) &&
                  c.currentExecution?.phase !== 'finished' &&
                  !workspaceMail
                    .activeWorksForConversation(c.id)
                    .some((w) => ['uncertain', 'waiting_owner'].includes(w.status))))),
        ) ||
      lanes.hasAnyTransition() ||
      state.identityPublishing ||
      (state.activeStorageOps || 0) > 0 ||
      state.backupRunning ||
      backupScheduler.busy ||
      ctx.sidecarAudit?.hasActiveAudits() ||
      ctx.workerPool?.hasActiveWorkers() ||
      accountResets.busy.size ||
      quotaRefresh.busy.size
    ) {
      throw new Error('Manager is busy');
    }
    if (drainDeadline !== undefined && Date.now() / 1000 >= drainDeadline) {
      throw Error('Original drain deadline expired');
    }
    accountResets.accepting = false;
    quotaRefresh.accepting = false;
    state.shuttingDown = true;
    dispatcher.stopped = true;
    workspaceMail.stopped = true;
    json(res, 200, {ok: true});
    setImmediate(() => void ctx.shutdown.shutdown());
    return true;
  }

  if (req.method === 'POST' && parts[0] === 'internal' && parts[1] === 'conversations' && parts[2]) {
    drainLoopback(req);
    if (parts[3] !== 'handover-resume') {
      verifyTaskProxyToken(req, cfg.taskProxyToken);
    }
    const id = parts[2];
    const c = store.get(id);
    const agentBeforeBody = lanes.getAgent(id);
    const inputBeforeBody = store.activeInput(id);
    const data = await body(req);

    if (parts[3] === 'handover-resume') {
      const result = enqueueHandoverResume({
        store,
        mail: workspaceMail,
        chatId: id,
        request: data,
        isProjectStopped,
        isBusy: (cid) => lanes.isBusy(cid, {includeRequests: true}),
        laneStopReason: (chat) => laneStopDecision(chat, true)?.reason || null,
        expectedActiveGeneration: () => readConfirmedActiveGeneration(cfg.runtime),
      });
      if (!result.ok) {
        json(res, result.status, {error: result.error, code: result.code, notAccepted: true});
        return true;
      }
      json(res, result.duplicate ? 200 : 202, result);
      if (!result.duplicate) {
        notify(id, true);
        setImmediate(() => void ctx.turnEngine.pump(id));
      }
      return true;
    }

    if (c.status !== 'running') throw new Error('Task is not currently running');

    const resolveLaneSpec = (conv: ReturnType<typeof store.get>) => {
      let catalog: ReturnType<typeof entities> = [];
      try {
        catalog = entities(cfg);
      } catch {}
      return conv.entityId
        ? catalog.find((e) => (e.id || '').toLowerCase() === conv.entityId!.toLowerCase())
        : catalog.find((e) => e.project === conv.project && e.entity === conv.entity);
    };
    const isConversationOrRootStopped = (
      convId: string,
      incoming?: ReturnType<typeof workspaceMail.current>,
    ): boolean => {
      try {
        const conv = store.get(convId);
        if (conv.ownerStop?.stopped || conv.status === 'paused_by_owner') return true;
        if (isProjectStopped(conv) || !!laneStopDecision(conv, true)) return true;
        const work = incoming ?? workspaceMail.current(convId);
        if (work) {
          if (['cancelled', 'uncertain', 'completed'].includes(work.status)) return true;
          const rootConvIds = new Set<string>();
          if (work.autoDispatch?.ownerConversationId) {
            rootConvIds.add(work.autoDispatch.ownerConversationId);
          }
          // G164-R2-08: Fail CLOSED on unreadable root, unreadable parent, cycle, or truncated ancestor chain!
          if (work.root && work.root !== work.id) {
            let rw: ReturnType<typeof workspaceMail.get>;
            try {
              rw = workspaceMail.get(work.root);
            } catch {
              return true;
            }
            if (['cancelled', 'uncertain'].includes(rw.status)) return true;
            if (rw.origin === 'chat' && !rw.conversationId) return true;
            if (rw.conversationId) rootConvIds.add(rw.conversationId);
          }
          let anc: string | null | undefined = work.parent;
          const seen = new Set<string>([work.id]);
          let hops = 0;
          while (anc) {
            if (seen.has(anc) || ++hops > 32) return true;
            seen.add(anc);
            let pw: ReturnType<typeof workspaceMail.get>;
            try {
              pw = workspaceMail.get(anc);
            } catch {
              return true;
            }
            if (['cancelled', 'uncertain'].includes(pw.status)) return true;
            if (pw.origin === 'chat' && !pw.conversationId) return true;
            if (pw.conversationId) rootConvIds.add(pw.conversationId);
            anc = pw.parent;
          }
          for (const rcid of rootConvIds) {
            if (rcid === convId) continue;
            try {
              const rootConv = store.get(rcid);
              if (rootConv.ownerStop?.stopped || rootConv.status === 'paused_by_owner') return true;
              if (isProjectStopped(rootConv) || !!laneStopDecision(rootConv, true)) return true;
            } catch {
              return true;
            }
          }
        }
        return false;
      } catch {
        return true;
      }
    };
    const computeSharedTaskKey = (
      conv: ReturnType<typeof store.get>,
      ownerTask?: ReturnType<typeof ownerTasks.current>,
      incoming?: ReturnType<typeof workspaceMail.current>,
    ) =>
      resolveSharedWorkTaskKey({
        conversationProject: conv.project,
        activeTaskId: conv.activeTaskId,
        ownerTaskId: ownerTask?.id || null,
        incomingWork: incoming ?? null,
        getWorkById: (wid) => {
          try {
            return workspaceMail.get(wid);
          } catch {
            return null;
          }
        },
        getConversationProject: (cid) => {
          try {
            return store.get(cid).project;
          } catch {
            return null;
          }
        },
      });

    if (['list_entities', 'send_work', 'report_work', 'get_work', 'cancel_work'].includes(parts[3])) {
      const currentSenderChat = store.get(id);
      if (!currentSenderChat.entity) throw Error('Workspace mail is only available in a project entity chat');
      const sender = workspaceMail.resolve(currentSenderChat.project + '/' + currentSenderChat.entity);
      if (parts[3] === 'list_entities') {
        json(res, 200, {
          entities: workspaceMail
            .directory()
            .filter((e) => e.present)
            .map((e) => ({id: e.id, address: e.project + '/' + e.entity})),
        });
        return true;
      }
      const checkCancelWorkAuthority = (work: ReturnType<typeof workspaceMail.get>): string | null => {
        const senderChat = store.get(id);
        const task = ownerTasks.current(id);
        const input = store.activeInput(id);
        const sameTaskOwnerId = resolveSameTaskOwnerId({
          input,
          task,
          work,
          conversation: senderChat,
          store,
          workspaceMail,
          laneStopDecision,
          expectedActiveGeneration: () => readConfirmedActiveGeneration(cfg.runtime),
        });
        if (work.origin === 'chat') return 'Cannot cancel a root owner task via cancel_work';
        if (task && input && sameTaskOwnerId && input.taskId === task.id && senderChat.activeTaskId === task.id && task.origin === 'chat' && !laneStopDecision(senderChat, true)) {
          let ancestor = work.parent;
          let related = false;
          const seen = new Set<string>();
          while (ancestor && !seen.has(ancestor)) {
            seen.add(ancestor);
            if (ancestor === task.id) {
              related = true;
              break;
            }
            try {
              ancestor = workspaceMail.get(ancestor).parent;
            } catch {
              break;
            }
          }
          if (!related) return 'Work item is outside the current authorized branch';
        } else {
          const incoming = workspaceMail.current(id);
          const ar = incoming?.autoDispatch;
          if (!incoming || !input || input.workId !== incoming.id || !ar || work.from !== sender.id || work.parent !== incoming.id) {
            return 'Cancelling work requires an active owner task without Stop';
          }
          if (laneStopDecision(senderChat, true)) {
            return 'Lane is stopped (Stop)';
          }
          // R2-01: Nested autoDispatch receipts may set ownerConversationId without ownerTaskId;
          // resolve the root owner task along the ancestor chain and enforce Stop/active checks for both.
          let rootTask: ReturnType<typeof workspaceMail.get> | null = null;
          if (ar.ownerTaskId) {
            try {
              rootTask = workspaceMail.get(ar.ownerTaskId);
            } catch {
              return 'Root owner task is inactive or stopped (Stop)';
            }
          } else {
            let anc: string | null = incoming.parent;
            const seenAnc = new Set<string>();
            while (anc && !seenAnc.has(anc)) {
              seenAnc.add(anc);
              let parentWork: ReturnType<typeof workspaceMail.get>;
              try {
                parentWork = workspaceMail.get(anc);
              } catch {
                return 'Root owner task is inactive or stopped (Stop)';
              }
              if (['completed', 'cancelled', 'uncertain'].includes(parentWork.status)) {
                return 'Root owner task is inactive or stopped (Stop)';
              }
              if (parentWork.origin === 'chat') {
                rootTask = parentWork;
                break;
              }
              anc = parentWork.parent;
            }
          }
          const rootChatId = ar.ownerConversationId || rootTask?.conversationId || null;
          if (rootChatId) {
            try {
              const rootChat = store.get(rootChatId);
              if (laneStopDecision(rootChat, true)) {
                return 'Root owner task is inactive or stopped (Stop)';
              }
              if (
                rootTask &&
                (rootTask.origin !== 'chat' ||
                  ['completed', 'cancelled', 'uncertain'].includes(rootTask.status) ||
                  rootChat.activeTaskId !== rootTask.id)
              ) {
                return 'Root owner task is inactive or stopped (Stop)';
              }
            } catch {
              return 'Root owner task is inactive or stopped (Stop)';
            }
          } else if (
            rootTask &&
            (rootTask.origin !== 'chat' || ['completed', 'cancelled', 'uncertain'].includes(rootTask.status))
          ) {
            return 'Root owner task is inactive or stopped (Stop)';
          }
        }
        if (work.status === 'dispatched') {
          if (work.conversationId && lanes.isBusy(work.conversationId, {includeRequests: true})) {
            return 'Delivery is currently in progress on the recipient lane; wait or stop the worker first';
          }
          const check = checkUnstartedDispatchedWorkCancel(workspaceMail, work);
          if (!check.ok) return check.error;
          return null;
        }
        if (!['queued', 'waiting_children', 'waiting_owner', 'cancelled'].includes(work.status)) {
          return 'cancel_work can only cancel queued, unstarted dispatched, waiting_children, or waiting_owner work items';
        }
        return null;
      };
      if (parts[3] === 'cancel_work') {
        if (Object.keys(data).some((k) => !['id', 'cancelQueuedChildren', 'reason'].includes(k)) || typeof data.id !== 'string' || !data.id.trim()) {
          throw Error('Exact work ID is required for cancellation');
        }
        const workId = String(data.id).trim();
        const work = workspaceMail.get(workId);
        const denial = checkCancelWorkAuthority(work);
        if (denial) throw Error(denial);
        const reason = typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim().slice(0, 500) : undefined;
        const assertInactive = (cid: string) => {
          if (lanes.isBusy(cid, {includeRequests: true}) || store.get(cid).status === 'running') {
            throw new CommandRejectedError(
              'BUSY',
              'Task is still running; stop the worker in chat first',
              409,
            );
          }
        };
        const {work: cancelled, cancelledChildren, affectedConversationIds} = workspaceMail.cancelTree(work.id, {
          cancelQueuedChildren: data.cancelQueuedChildren === true,
          reason,
          assertBeforeCancel: () => {
            const freshDenial = checkCancelWorkAuthority(workspaceMail.get(workId));
            if (freshDenial) throw Error(freshDenial);
          },
          assertConversationInactive: assertInactive,
        });
        notify(id, true);
        const notified = new Set<string>([id]);
        for (const cid of affectedConversationIds) {
          if (cid && !notified.has(cid)) {
            notified.add(cid);
            notify(cid, true);
          }
          if (cid && nextQueued(store, cid)) {
            setImmediate(() => void ctx.turnEngine.pump(cid));
          }
        }
        setImmediate(() => void ctx.dispatch.workspaceTick());
        json(res, 200, {ok: true, work: cancelled, cancelledChildren});
        return true;
      }
      if (parts[3] === 'get_work') {
        const currentOwnerTask = ownerTasks.current(id);
        const w = data.id ? workspaceMail.get(data.id) : workspaceMail.current(id) || currentOwnerTask;
        let inOwnerTree = false;
        if (w && currentOwnerTask) {
          let anc: string | null | undefined = w.id;
          const seen = new Set<string>();
          while (anc && !seen.has(anc)) {
            seen.add(anc);
            if (anc === currentOwnerTask.id) {
              inOwnerTree = true;
              break;
            }
            try {
              anc = workspaceMail.get(anc).parent;
            } catch {
              break;
            }
          }
        }
        if (!w || (w.from !== sender.id && w.to !== sender.id && !inOwnerTree)) {
          throw Error('Work item does not belong to this entity');
        }
        json(res, 200, {
          work: {...w, execution: workspaceMail.execution(w)},
          children: workspaceMail.children(w.id).map((child) => ({...child, execution: workspaceMail.execution(child)})),
          userTasks: ownerTasks.userTasks(id),
        });
        return true;
      }
      const currentContextWork = workspaceMail.current(id) || ownerTasks.current(id);
      const activeSendInput = store.activeInput(id);
      const result =
        parts[3] === 'report_work'
          ? workspaceMail.report(id, data)
          : submitWorkspaceWork(sender.id, {
              ...buildValidatedSendWorkInput({
                store,
                task: currentContextWork,
                input: activeSendInput,
                data,
              }),
              cause: currentContextWork?.id,
              parent: data.kind === 'note' ? undefined : currentContextWork?.kind === 'task' ? currentContextWork.id : undefined,
              rejectWaitingOwnerDeadlock: true,
              canCancelBlockingWork: (blocking) => checkCancelWorkAuthority(blocking) === null,
            });
      // G164-R2-12: Never finalize Work prematurely in report_work (finalAfterTurn=true);
      // actual Work closure happens exclusively in manager-turn-engine.finish() after confirmed completion!
      json(res, 200, result);
      setImmediate(() => void ctx.dispatch.workspaceTick());
      return true;
    }

    if (parts[3] === 'update_task') {
      const input = store.activeInput(id);
      if (!input || input.workId) throw Error('Task card updates are only available during an owner task turn');
      ownerTasks.bind(id, input.id);
      const task = ownerTasks.update(id, data);
      notify(id);
      json(res, 200, {task});
      return true;
    }

    const publishChatFile = async (filePath: string) => {
      const checkStopped = () => isConversationOrRootStopped(id);
      const storageRes = loadValidatedStoragePaths(cfg);
      if (!storageRes.ok && storageRes.strictFailed) {
        throw Object.assign(
          new Error(`Storage policy validation failed (${storageRes.reason}); publication blocked`),
          {status: 403, notAccepted: true},
        );
      }
      const captureStorageFingerprint = (resObj: ReturnType<typeof loadValidatedStoragePaths>) =>
        resObj.ok
          ? JSON.stringify({
              mode: resObj.mode,
              policySha256: resObj.paths.policySha256,
              policyVersion: resObj.paths.policyVersion,
              configPath: resObj.paths.configPath,
              work: resObj.paths.work,
              archives: resObj.paths.archives,
            })
          : JSON.stringify({mode: resObj.mode, strictFailed: resObj.strictFailed, reason: resObj.reason});
      const initialStorageFingerprint = captureStorageFingerprint(storageRes);
      const publication = captureResultPublication(store, id, ownerTasks.current(id), workspaceMail.current(id), {
        stopped: checkStopped(),
      });
      const assertPublicationStillValid = () => {
        const current = captureResultPublication(store, id, ownerTasks.current(id), workspaceMail.current(id), {
          stopped: checkStopped(),
        });
        if (JSON.stringify(current) !== JSON.stringify(publication)) {
          throw Object.assign(Error('[RESULT_BINDING] Context changed while reading file'), {status: 409});
        }
        const currentStorage = loadValidatedStoragePaths(cfg);
        if (!currentStorage.ok && currentStorage.strictFailed) {
          throw Object.assign(
            Error(`[STORAGE_POLICY] Storage policy validation failed during publication (${currentStorage.reason})`),
            {status: 409},
          );
        }
        if (captureStorageFingerprint(currentStorage) !== initialStorageFingerprint) {
          throw Object.assign(
            Error('[STORAGE_POLICY] Storage policy changed during publication'),
            {status: 409},
          );
        }
      };
      const isForbiddenPublishTarget = (candidate: string): boolean => {
        const resolved = path.resolve(candidate);
        const workRoot = path.resolve(cfg.work);
        const samePath = (a: string, b: string) =>
          process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
        const isUnder = (rootDir: string | undefined | null): boolean => {
          if (!rootDir || !rootDir.trim()) return false;
          return within(path.resolve(rootDir), resolved);
        };
        const dbPath = path.resolve(workspaceDatabase(cfg));
        const dbDir = path.dirname(dbPath);
        if (!samePath(dbDir, workRoot)) {
          if (isUnder(dbDir)) return true;
        } else {
          const base = path.basename(resolved).toLowerCase();
          if (
            base.endsWith('.sqlite') ||
            base.endsWith('.sqlite-wal') ||
            base.endsWith('.sqlite-shm') ||
            base.endsWith('.sqlite-journal') ||
            base.startsWith('event-bodies')
          ) {
            return true;
          }
        }
        if (cfg.searchDatabasePath) {
          const searchFile = path.resolve(cfg.searchDatabasePath);
          const searchDir = path.dirname(searchFile);
          if (!samePath(searchDir, workRoot) && isUnder(searchDir)) return true;
          if (samePath(searchFile, resolved)) return true;
        }
        for (const dir of [cfg.runtime, cfg.logsPath, cfg.backupRoot, cfg.attachmentsPath]) {
          if (dir && dir.trim() && !samePath(path.resolve(dir), workRoot) && isUnder(dir)) {
            return true;
          }
        }
        const runtimeDir = path.resolve(cfg.runtime);
        const configDir = process.env.AW_CONFIG
          ? path.dirname(path.resolve(process.env.AW_CONFIG))
          : path.dirname(runtimeDir);
        const forbiddenFiles = [
          process.env.AW_CONFIG ? path.resolve(process.env.AW_CONFIG) : path.join(configDir, 'config.json'),
          path.join(configDir, 'storage-policy-trust.json'),
          path.join(runtimeDir, 'storage-policy-trust.json'),
          cfg.storagePolicyFile ? path.resolve(cfg.storagePolicyFile) : null,
          cfg.storagePathsFile ? path.resolve(cfg.storagePathsFile) : null,
          cfg.quotaStateFile ? path.resolve(cfg.quotaStateFile) : null,
        ].filter((p): p is string => Boolean(p));
        if (forbiddenFiles.some((f) => samePath(f, resolved))) return true;
        if (cfg.userRoot && cfg.userRoot.trim()) {
          const userRootAbs = path.resolve(cfg.userRoot);
          if (within(userRootAbs, resolved) && !samePath(userRootAbs, resolved)) {
            const rel = path.relative(userRootAbs, resolved);
            const firstSeg = rel.split(/[\\/]/)[0]?.toLowerCase() || '';
            if (
              firstSeg.startsWith('.codex') ||
              firstSeg.startsWith('.claude') ||
              firstSeg.startsWith('.gemini') ||
              firstSeg === '.ssh' ||
              firstSeg === '.aws' ||
              firstSeg === '.gnupg'
            ) {
              return true;
            }
          }
        }
        for (const gp of cfg.geminiProfiles || []) {
          if (gp.path && isUnder(gp.path)) return true;
          if (gp.appDataDir && isUnder(gp.appDataDir)) return true;
        }
        return false;
      };
      const isContentObjectReferenced = (objectId: string) => {
        for (const root of enumerateStorageReferences(store.db)) {
          if (root.ref.version === 4 && root.ref.objectId === objectId) return true;
        }
        if (mainColdBinding(store.db)) {
          for (const coldRef of enumerateColdReferences(store.db)) {
            if (coldRef.refKind === 'v4' && coldRef.ref.objectId === objectId) return true;
          }
        }
        return false;
      };
      const rawPath = typeof filePath === 'string' ? filePath.trim() : '';
      if (!rawPath || rawPath.length > 4096 || /[\0\r\n]/.test(rawPath)) {
        throw Object.assign(new Error('Invalid path for published file'), {status: 400, notAccepted: true});
      }
      if (/^(?:\\\\|\/\/)/.test(rawPath)) {
        throw Object.assign(new Error('Network UNC paths are not allowed for result publication'), {status: 403, notAccepted: true});
      }
      const source = path.resolve(rawPath);
      let catalog: ReturnType<typeof entities> = [];
      try {
        catalog = entities(cfg);
      } catch {}
      // Sibling project Work roots are only derived from a validated strict policy Work root.
      // In portable mode, cfg.work (<instance>/work) is already an allowed root, and deriving
      // siblings from dirname(cfg.work) would expose <instance>/data or <instance>/state.
      const projectWorkRoots: string[] = [];
      if (storageRes.ok && storageRes.mode === 'strict') {
        const strictWorkRoot = path.resolve(storageRes.paths.work);
        const projectWorkNames = new Set<string>();
        const addWorkName = (name: string | undefined | null) => {
          const clean = typeof name === 'string' ? name.trim() : '';
          const low = clean.toLowerCase();
          if (
            !clean ||
            clean === '.' ||
            clean === '..' ||
            /[\\/:]/.test(clean) ||
            low === 'backup-exports' ||
            low === 'profile-transfers'
          ) {
            return;
          }
          projectWorkNames.add(clean);
        };
        addWorkName(c.project);
        const targetProj = (c.project || '').trim().toLowerCase();
        if (targetProj) {
          const projectsRoot = path.resolve(cfg.projects);
          const isUuidProj = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetProj);
          if (isUuidProj) {
            try {
              const resolved = resolveProjectIdentity(listProjectManifestReads(cfg.projects), c.project);
              if (resolved.status === 'known') {
                const manifestProjectDir = path.dirname(path.dirname(path.resolve(resolved.sourcePath)));
                if (within(projectsRoot, manifestProjectDir)) {
                  addWorkName(path.basename(manifestProjectDir));
                }
                addWorkName(resolved.manifest.name);
              }
            } catch {}
          } else {
            try {
              for (const proj of ctx.projectCatalog.value.projects) {
                const entryDir = proj.entry ? path.dirname(path.resolve(proj.entry)) : '';
                const dirName = entryDir && within(projectsRoot, entryDir) ? path.basename(entryDir) : '';
                if (
                  proj.id.toLowerCase() === targetProj ||
                  proj.name.toLowerCase() === targetProj ||
                  (dirName && dirName.toLowerCase() === targetProj)
                ) {
                  addWorkName(dirName);
                  addWorkName(proj.name);
                }
              }
            } catch {}
            for (const e of catalog) {
              if (e.project.toLowerCase() === targetProj && e.charter) {
                const projDir = path.dirname(path.dirname(path.resolve(e.charter)));
                if (within(projectsRoot, projDir)) {
                  addWorkName(path.basename(projDir));
                }
              }
            }
          }
        }
        for (const name of projectWorkNames) {
          projectWorkRoots.push(path.join(strictWorkRoot, name));
        }
      }
      const matchedSpec = c.entityId
        ? catalog.find((e) => (e.id || '').toLowerCase() === c.entityId!.toLowerCase())
        : catalog.find((e) => e.project === c.project && e.entity === c.entity);
      const managedRoots = resolveManagedPublishRoots(cfg, c.project, matchedSpec);
      const legacyArchiveRoot =
        storageRes.ok && storageRes.mode === 'strict'
          ? path.join(path.dirname(path.resolve(cfg.projects)), '_archive')
          : null;
      const allowedRoots = [
        ...new Set(
          [
            cfg.work,
            cfg.projects,
            legacyArchiveRoot,
            cfg.cache,
            c.cwd,
            ...projectWorkRoots,
            ...managedRoots,
            ...catalog.map((e) => e.cwd),
          ]
            .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
            .map((r) => path.resolve(r)),
        ),
      ];
      const root = allowedRoots.filter((r) => within(r, source)).sort((a, b) => b.length - a.length)[0];
      if (!root) {
        throw Object.assign(new Error('Published file is outside allowed working directories'), {
          status: 403,
          notAccepted: true,
        });
      }
      if (isForbiddenPublishTarget(source) || isInternalWorkPath(cfg, source) || isProtectedPath(root, source)) {
        throw Object.assign(new Error('Protected and internal files cannot be published'), {
          status: 403,
          notAccepted: true,
        });
      }
      verifyPhysicalRootBoundary(root);
      rejectSymlinkPath(source);
      const stat = fs.statSync(source);
      if (!stat.isFile() || stat.size > dataLimits(cfg).attachmentBytes) {
        throw new Error(`File must be up to ${dataLimits(cfg).attachmentMiB} MiB`);
      }
      const realRoot = fs.realpathSync(root);
      const realSource = fs.realpathSync(source);
      if (
        !within(realRoot, realSource) ||
        isForbiddenPublishTarget(realSource) ||
        isInternalWorkPath(cfg, realSource) ||
        isProtectedPath(realRoot, realSource)
      ) {
        throw Object.assign(new Error('Published file escapes the allowed directory'), {
          status: 403,
          notAccepted: true,
        });
      }
      const a = await receiveAttachment(
        store,
        cfg.work,
        path.basename(realSource),
        'application/octet-stream',
        dataLimits(cfg).attachmentBytes,
        fs.createReadStream(realSource),
        cfg.attachmentsPath,
        sqliteStorageWritesEnabled() ? contentDatabasePath(store.db, cfg.work) : undefined,
        {
          validate: assertPublicationStillValid,
          isContentObjectReferenced,
          commit: (attachment, bindContentStore) => {
            commitResultPublication(
              store,
              id,
              publication,
              attachment,
              () => ({
                ownerTask: ownerTasks.current(id),
                incomingTask: workspaceMail.current(id),
              }),
              {
                stopped: checkStopped,
                registerAttachment: () => {
                  bindContentStore();
                  store.addAttachment(attachment);
                },
              },
            );
          },
        },
      );
      // G164-20: Record published attachment reference onto open task Work metadata + durable index.
      try {
        const freshAfterPublish = store.get(id);
        const sharedKey = computeSharedTaskKey(
          freshAfterPublish,
          ownerTasks.current(id),
          workspaceMail.current(id),
        );
        recordWorkResultRef(
          cfg,
          freshAfterPublish.project,
          sharedKey,
          `attachment:${a.id}:${a.name}`,
          matchedSpec,
        );
      } catch {}
      notify(id);
      return {id: a.id, url: '/api/files/' + a.id, name: a.name};
    };

    if (parts[3] === 'report_task') {
      if (
        !['continue', 'completed', 'waiting_owner', 'waiting_children'].includes(data.status) ||
        !String(data.summary || '').trim()
      ) {
        throw Object.assign(new Error('Invalid task status or empty summary'), {status: 400});
      }
      if (data.status === 'continue' && !String(data.nextStep || '').trim()) {
        throw Object.assign(new Error('Specify a concrete next step'), {status: 400});
      }
      // 109-P2-02: Validate waitFor, report text, resumeAfterSeconds, and progressCursor
      // BEFORE publishing any file or writing task state so invalid calls fail cleanly with 400.
      validateWaitFor(data);
      validateReportText(data, 4000);
      validateTaskReportContinuationOptions(data);
      ownerTasks.assertScheduledCapacity(id, data);
      const published =
        typeof data.publishPath === 'string' && data.publishPath.trim()
          ? await publishChatFile(data.publishPath)
          : undefined;
      const m = store.activeInput(id);
      if (!m?.nativeTurnId) throw new Error('Native turn is not yet confirmed');
      const {publishPath: _pub, plan: inlinePlan, checks: inlineChecks, ...reportData} = data;
      const result = store.transaction(() => {
        if (inlinePlan !== undefined || inlineChecks !== undefined) {
          ownerTasks.bind(id, m.id);
          ownerTasks.update(id, {
            ...(inlinePlan !== undefined ? {plan: inlinePlan} : {}),
            ...(inlineChecks !== undefined ? {checks: inlineChecks} : {}),
          });
        }
        const accepted = ownerTasks.report(id, reportData, false);
        const effective = ownerTasks.current(id)!.report!;
        const report = {
          status: effective.status,
          summary: effective.summary,
          nextStep: effective.nextStep || '',
          turnId: m.nativeTurnId,
          ...(effective.waitFor === undefined ? {} : {waitFor: effective.waitFor}),
          ...(effective.resumeAfterSeconds === undefined ? {} : {resumeAfterSeconds: effective.resumeAfterSeconds}),
          ...(effective.progressCursor === undefined ? {} : {progressCursor: effective.progressCursor}),
        };
        patch(id, {taskState: JSON.stringify(report)});
        return {accepted, report};
      });
      // G164-R2-12: Never finalize Work prematurely in report_task (finalAfterTurn=true);
      // actual Work closure happens exclusively in manager-turn-engine.finish() once task status commits to 'completed'.
      event(id, 'task', result.report.summary, result.report);
      if (inlinePlan !== undefined || inlineChecks !== undefined) notify(id);
      json(res, 200, {
        ...result.accepted,
        effectiveReport: result.report,
        ...(published ? {published} : {}),
      });
      return true;
    }

    if (parts[3] === 'publish_result') {
      json(res, 200, await publishChatFile(data.path));
      return true;
    }
    if (parts[3] === 'start_audit') {
      if (!ctx.sidecarAudit) {
        throw Object.assign(new Error('Sidecar audit service is unavailable'), {status: 503});
      }
      const {record, duplicate} = await ctx.sidecarAudit.start({
        conversationId: id,
        initiator: 'agent',
        request: {
          key: data.key,
          engine: data.engine,
          profile: data.profile,
          model: data.model,
          effort: data.effort,
          serviceTier: data.serviceTier,
          goal: data.goal,
          scope: data.scope,
          criteria: data.criteria,
          focusFiles: data.focusFiles,
          skills: data.skills,
          kbRefs: data.kbRefs,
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
        note:
          'Sidecar audit started asynchronously. End the current turn with agent_workspace.report_task(status="waiting_children", summary="..."); the manager will automatically wake this lane with the verdict once the audit completes.',
      });
      return true;
    }
    if (parts[3] === 'get_audit') {
      if (!ctx.sidecarAudit) {
        throw Object.assign(new Error('Sidecar audit service is unavailable'), {status: 503});
      }
      const auditId = typeof data.id === 'string' ? data.id.trim() : '';
      if (!auditId) {
        json(res, 200, {
          audits: ctx.sidecarAudit.listForConversation(id, 10).map((r) => ({
            auditId: r.id,
            status: r.status,
            engine: r.engine,
            model: r.model,
            modelLabel: r.modelLabel,
            effort: r.effort,
            round: r.roundNumber,
            maxRounds: r.maxRounds,
            verdict: r.verdictKind,
            counts: {p0: r.countP0, p1: r.countP1, p2: r.countP2},
            gitDirtyChanged: r.gitDirtyChanged,
            gitCanaryStatus: r.gitCanaryStatus,
            workdir: r.workdir,
            wakeState: r.wakeState,
            transcriptAttachmentId: r.transcriptAttachmentId,
            errorMessage: r.errorMessage,
            startedAt: r.startedAt,
            finishedAt: r.finishedAt,
          })),
        });
        return true;
      }
      const rec = ctx.sidecarAudit.get(auditId, id);
      if (!rec) throw Object.assign(new Error('Audit not found in this chat'), {status: 404});
      json(res, 200, {
        auditId: rec.id,
        status: rec.status,
        engine: rec.engine,
        profile: rec.profile,
        model: rec.model,
        modelLabel: rec.modelLabel,
        effort: rec.effort,
        round: rec.roundNumber,
        maxRounds: rec.maxRounds,
        verdict: rec.verdict,
        counts: {p0: rec.countP0, p1: rec.countP1, p2: rec.countP2},
        gitDirtyChanged: rec.gitDirtyChanged,
        gitCanaryStatus: rec.gitCanaryStatus,
        workdir: rec.workdir,
        wakeState: rec.wakeState,
        transcriptAttachmentId: rec.transcriptAttachmentId,
        errorMessage: rec.errorMessage,
        startedAt: rec.startedAt,
        finishedAt: rec.finishedAt,
      });
      return true;
    }
    if (parts[3] === 'start_workers' || parts[3] === 'start_worker') {
      if (!ctx.workerPool) {
        throw Object.assign(new Error('Worker pool service is unavailable'), {status: 503});
      }
      // P1-03: Verify live running caller turn, active input, nativeTurnId, agent, and task binding
      // AFTER await body(req) so a superseded/changed task turn can never launch a stale wave.
      const freshConv = store.get(id);
      if (freshConv.status !== 'running' || lanes.isChanging(id)) {
        throw Object.assign(new Error('Task is not running or lane is being reconfigured'), {status: 409});
      }
      const activeInput = store.activeInput(id);
      const activeTask = ownerTasks.current(id);
      const liveAgent = lanes.getAgent(id);
      if (
        !activeInput ||
        activeInput.workId ||
        activeInput.conversationId !== id ||
        !['sending', 'accepted'].includes(activeInput.status) ||
        !activeInput.nativeTurnId ||
        !activeTask ||
        activeTask.id !== freshConv.activeTaskId ||
        activeInput.taskId !== activeTask.id ||
        activeTask.messageId !== activeInput.id ||
        !liveAgent ||
        (liveAgent as any).closed ||
        (inputBeforeBody &&
          (inputBeforeBody.id !== activeInput.id ||
            (inputBeforeBody.nativeTurnId && inputBeforeBody.nativeTurnId !== activeInput.nativeTurnId))) ||
        (agentBeforeBody && liveAgent !== agentBeforeBody)
      ) {
        throw Object.assign(
          new Error('Worker launch requires an unchanged active owner task turn that can report on the parent task'),
          {status: 409, code: 'STALE_CALLER_TURN'},
        );
      }

      const reqPayload =
        parts[3] === 'start_worker'
          ? {
              key: data.key,
              wakeOn: 'all' as const,
              workdir: data.workdir,
              baseRef: data.baseRef,
              workers: [
                {
                  label: data.label,
                  goal: data.goal,
                  prompt: data.prompt,
                  role: data.role,
                  env: data.env,
                  checkWhitespace: data.checkWhitespace,
                  engine: data.engine,
                  profile: data.profile,
                  model: data.model,
                  effort: data.effort,
                  serviceTier: data.serviceTier,
                  workspace: data.workspace,
                  workdir: data.workdir,
                  baseRef: data.baseRef,
                  allowedPaths: data.allowedPaths,
                  verifyCommand: data.verifyCommand,
                  linkIgnoredDirs: data.linkIgnoredDirs,
                  wslDistro: data.wslDistro,
                  verifyTimeoutSeconds: data.verifyTimeoutSeconds,
                  skills: data.skills,
                  kbRefs: data.kbRefs,
                  timeoutSeconds: data.timeoutSeconds,
                  idleTimeoutSeconds: data.idleTimeoutSeconds,
                  toolIdleTimeoutSeconds: data.toolIdleTimeoutSeconds,
                },
              ],
            }
          : data;
      const {batch, workers, duplicate} = await ctx.workerPool.startBatch({
        conversationId: id,
        request: reqPayload,
        callerTurn: {
          inputId: activeInput.id,
          nativeTurnId: activeInput.nativeTurnId,
          taskId: activeTask.id,
          agentRef: liveAgent,
          getCurrentAgent: () => lanes.getAgent(id),
          isLaneChanging: () => lanes.isChanging(id),
        },
      });
      const view = ctx.workerPool.formatBatchView(batch, workers);
      const batchFinished = !['running', 'stopping'].includes(batch.status);
      json(res, duplicate ? 200 : 202, {
        ...view,
        ...(parts[3] === 'start_worker' && workers[0] ? {workerId: workers[0].id} : {}),
        duplicate,
        note:
          duplicate && batchFinished
            ? 'Duplicate key matched an already finished worker batch. Inspect the returned results directly without calling waiting_children.'
            : 'Workers started asynchronously. End the current turn with agent_workspace.report_task(status="waiting_children", summary="..."); the manager will automatically wake this lane with structured results.',
      });
      return true;
    }
    if (parts[3] === 'get_workers') {
      if (!ctx.workerPool) {
        throw Object.assign(new Error('Worker pool service is unavailable'), {status: 503});
      }
      const workerId = typeof data.workerId === 'string' ? data.workerId.trim() : '';
      const batchId = typeof data.batchId === 'string' ? data.batchId.trim() : '';
      if (workerId) {
        const w = ctx.workerPool.getWorker(workerId, id);
        if (!w) throw Object.assign(new Error('Worker not found in this chat'), {status: 404});
        const b = ctx.workerPool.getBatch(w.batchId, id);
        json(res, 200, {
          batchId: w.batchId,
          batchStatus: b?.status ?? null,
          worker: ctx.workerPool.formatBatchView(b!, [w]).workers[0],
        });
        return true;
      }
      if (batchId) {
        const b = ctx.workerPool.getBatch(batchId, id);
        if (!b) throw Object.assign(new Error('Worker batch not found in this chat'), {status: 404});
        json(res, 200, ctx.workerPool.formatBatchView(b, ctx.workerPool.listWorkersForBatch(b.id)));
        return true;
      }
      const batches = ctx.workerPool.listBatchesForConversation(id, 15);
      json(res, 200, {
        batches: batches.map(({batch, workers}) => ctx.workerPool!.formatBatchView(batch, workers)),
      });
      return true;
    }
    if (parts[3] === 'cancel_worker') {
      if (!ctx.workerPool) {
        throw Object.assign(new Error('Worker pool service is unavailable'), {status: 503});
      }
      const result = await ctx.workerPool.cancelWorker({
        conversationId: id,
        workerId: typeof data.workerId === 'string' ? data.workerId.trim() || undefined : undefined,
        batchId: typeof data.batchId === 'string' ? data.batchId.trim() || undefined : undefined,
        reason: typeof data.reason === 'string' ? data.reason : undefined,
      });
      json(res, 200, {
        ok: true,
        cancelledWorkerIds: result.cancelledWorkerIds,
        ...(result.batch && result.workers ? ctx.workerPool.formatBatchView(result.batch, result.workers) : {}),
      });
      return true;
    }
    if (parts[3] === 'allocate_work_dir') {
      // G164-07 & G164-R2-07: Strictly verify fresh server state, Stop (lane/project/root), active input,
      // unchanged live agent & native turn, executionBinding (no pendingInputId), currentExecution,
      // Gemini profile/turn identity, and confirmed task/work binding AFTER await body(req) and BEFORE any disk write!
      const freshConv = store.get(id);
      if (freshConv.status !== 'running' || lanes.isChanging(id)) {
        throw Object.assign(new Error('Task is not running or lane is being reconfigured'), {status: 409});
      }
      const incoming = workspaceMail.current(id);
      const ownerTask = ownerTasks.current(id);
      if (isConversationOrRootStopped(id, incoming)) {
        throw Object.assign(new Error('Lane, project, or root task is stopped by owner (Stop)'), {
          status: 409,
        });
      }
      const activeInputs = store
        .pendingInputMetadata(id)
        .filter((m) => ['sending', 'accepted'].includes(m.status));
      const activeInput = store.activeInput(id);
      if (
        !activeInput ||
        activeInput.conversationId !== id ||
        !['sending', 'accepted'].includes(activeInput.status) ||
        !activeInput.nativeTurnId ||
        activeInputs.length !== 1 ||
        activeInputs[0].id !== activeInput.id ||
        (inputBeforeBody &&
          (inputBeforeBody.id !== activeInput.id ||
            (inputBeforeBody.nativeTurnId && inputBeforeBody.nativeTurnId !== activeInput.nativeTurnId)))
      ) {
        throw Object.assign(
          new Error('Work directory allocation requires a uniquely confirmed active input and turn'),
          {status: 409},
        );
      }
      const liveAgent = lanes.getAgent(id);
      if (
        !liveAgent ||
        (liveAgent as any).closed ||
        (agentBeforeBody && liveAgent !== agentBeforeBody)
      ) {
        throw Object.assign(new Error('Work directory allocation requires an unchanged live lane agent'), {
          status: 409,
        });
      }
      const agentTurnId = typeof (liveAgent as any).turnId === 'string' ? (liveAgent as any).turnId : '';
      if (!agentTurnId || agentTurnId !== activeInput.nativeTurnId) {
        throw Object.assign(new Error('Live agent turn does not match the confirmed input'), {status: 409});
      }
      const agentConv = (liveAgent as any).conversation || (liveAgent as any).c;
      if (
        agentConv &&
        (agentConv.id !== id || (agentConv.nativeId && agentConv.nativeId !== freshConv.nativeId))
      ) {
        throw Object.assign(new Error('Live agent native session does not match this chat'), {status: 409});
      }
      const run = freshConv.currentExecution;
      const binding = freshConv.executionBinding;
      const geminiBindingOk =
        freshConv.engine !== 'gemini' ||
        (!!freshConv.profileBinding &&
          JSON.stringify(binding?.profileBinding) === JSON.stringify(freshConv.profileBinding) &&
          (!run?.turnIdentity ||
            (run.turnIdentity.quality === 'adapter_input_id' &&
              run.turnIdentity.adapterTurnId === activeInput.nativeTurnId &&
              run.turnIdentity.inputId === activeInput.id)));
      if (
        !freshConv.nativeId ||
        !binding ||
        binding.nativeSessionId !== freshConv.nativeId ||
        binding.engine !== freshConv.engine ||
        binding.profile !== freshConv.profile ||
        binding.executionHostId !== (freshConv.executionHostId || null) ||
        !!binding.pendingInputId ||
        !run ||
        run.version !== 1 ||
        run.conversationId !== id ||
        run.nativeSessionId !== freshConv.nativeId ||
        run.inputId !== activeInput.id ||
        run.turnId !== activeInput.nativeTurnId ||
        run.phase !== 'running' ||
        ['unconfirmed', 'conflict'].includes(run.startStatus) ||
        !geminiBindingOk
      ) {
        throw Object.assign(new Error('Current turn and native session binding is unconfirmed or changed'), {
          status: 409,
        });
      }
      if (activeInput.workId) {
        if (
          !incoming ||
          incoming.id !== activeInput.workId ||
          incoming.conversationId !== id ||
          !['running', 'dispatched', 'waiting_owner', 'waiting_children'].includes(incoming.status)
        ) {
          throw Object.assign(new Error('Incoming work is inactive or does not match the current input'), {
            status: 409,
          });
        }
      } else {
        if (
          !ownerTask ||
          ownerTask.origin !== 'chat' ||
          ownerTask.kind !== 'task' ||
          ownerTask.conversationId !== id ||
          ownerTask.messageId !== activeInput.id ||
          ownerTask.id !== activeInput.taskId ||
          freshConv.activeTaskId !== ownerTask.id ||
          ['completed', 'cancelled', 'uncertain'].includes(ownerTask.status)
        ) {
          throw Object.assign(new Error('Work directory allocation requires a confirmed active task and messageId'), {
            status: 409,
          });
        }
        if (
          ownerTask.continuationAuth?.revokedReason === 'stop' ||
          ownerTask.continuationAuth?.revokedReason === 'project_stop'
        ) {
          throw Object.assign(new Error('Task authority was revoked by owner Stop'), {status: 409});
        }
      }
      const spec = resolveLaneSpec(freshConv);
      const sharedTaskKey = computeSharedTaskKey(
        freshConv,
        activeInput.workId ? undefined : ownerTask,
        activeInput.workId ? incoming : undefined,
      );
      const activeRun = (liveAgent as any)?.laneRunAllocation ?? null;
      const allocStorage = loadValidatedStoragePaths(cfg);
      if (!allocStorage.ok && allocStorage.strictFailed) {
        throw Object.assign(
          new Error(`Storage policy validation failed (${allocStorage.reason}); work allocation blocked`),
          {status: 403},
        );
      }
      if (
        allocStorage.ok &&
        activeRun?.storage &&
        (activeRun.storage.mode !== allocStorage.mode ||
          (activeRun.storage.policySha256 && activeRun.storage.policySha256 !== allocStorage.paths.policySha256))
      ) {
        throw Object.assign(new Error('Storage policy changed during active run'), {status: 409});
      }
      const result = allocateTaskWorkDir(
        cfg,
        freshConv,
        {
          topic: typeof data.topic === 'string' ? data.topic : '',
          retention: data.retention,
          summary: typeof data.summary === 'string' ? data.summary : undefined,
          reproducibilityBasis:
            typeof data.reproducibilityBasis === 'string' ? data.reproducibilityBasis : undefined,
          sharedTaskKey,
          taskId: activeInput.workId ? sharedTaskKey : ownerTask?.id || freshConv.activeTaskId || null,
          workId: activeInput.workId ? incoming?.id || null : null,
          activeRun,
          laneSubdir: data.laneSubdir === true,
        },
        spec,
      );
      json(res, 200, result);
      return true;
    }
    throw new Error('Unknown tool');
  }

  return false;
}
