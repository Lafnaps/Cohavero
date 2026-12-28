import type http from 'node:http';
import type {Store} from './store.ts';
import {AttachmentMetadataError} from './store.ts';
import {
  listTaskCheckReports, listTaskCheckReportsForTasks, listTaskCheckReportsSummaryForTasks,
  type StoredTaskCheckReport, type TaskCheckReportsSummary,
} from './checks-v1.ts';
import {findNewerInFamily} from './live-model-catalog.ts';
import {CodexAgent} from './codex.ts';
import {geminiSettingsView} from './gemini-integration.ts';
import {hasQueuedDispatchedWorkCandidate, pendingInputs, resolveActiveOwnerRequest} from './delivery.ts';
import {observeDispatchedLaneAvailability} from './dispatched-lane-guard.ts';
import {conversationHistoryView} from './harness-workflow/conversation-history-view.ts';
import {progressTaskStates} from './progress-task-state.ts';
import {chatProgressVersion, historyRevision} from './history-revision.ts';
import {resolveDisplayMessageOriginCode} from './system-facts.ts';
import {historyPageView, nativeHistoryBinding} from './history-view.ts';
import {messageWindow, resolveTaskAnchorMessage, taskMessageWindow, type WindowDirection} from './message-window.ts';
import {inspectSwitchEngineOptionsAsync, switchProfiles} from './switch-engine.ts';
import {inspectRotateSession} from './session-rotate.ts';
import {buildEmergencyRunCommand} from './entity-session.ts';
import {chatContext, chatMessageState} from './chat-context.ts';
import {chatProgress} from './chat-progress.ts';
import type {ReadQueue} from './read-queue.ts';
import {json, revisionJson, semanticEtag} from './http.ts';
import {
  getCachedTasksResponse,
  projectPublicTaskWork,
  readTaskOrigins,
  setCachedTasksResponse,
  sqliteMutationStamp,
} from './read-cache.ts';
import type {Conversation, Message} from './types.ts';
import type {ManagerContext} from './manager-context.ts';
import type {Work} from './workspace-mail.ts';

function unsignedParam(params: URLSearchParams, name: string, max: number) {
  const values = params.getAll(name);
  if (!values.length) return 0;
  const value = Number(values[0]);
  if (values.length !== 1 || !/^\d+$/.test(values[0]) || !Number.isSafeInteger(value) || value > max) {
    throw Object.assign(Error(`Invalid ${name} parameter`), {status: 400});
  }
  return value;
}

function hasChecks(store: Store) {
  return store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_check_reports'").get();
}

function readChecks(store: Store, filter: Parameters<typeof listTaskCheckReports>[1]) {
  return hasChecks(store) ? listTaskCheckReports(store.db, filter) : [];
}

function readTaskChecks(store: Store, conversationId: string, taskIds: string[]) {
  const result = new Map<string, {checkReports: StoredTaskCheckReport[]; checkReportsMeta: TaskCheckReportsSummary}>();
  if (!taskIds.length || !hasChecks(store)) return result;
  const shownByTask = listTaskCheckReportsForTasks(store.db, {conversationId, taskIds});
  if (!shownByTask.size) return result;
  const summaries = listTaskCheckReportsSummaryForTasks(store.db, {conversationId, taskIds, shownByTask});
  for (const [taskId, checkReports] of shownByTask) {
    result.set(taskId, {checkReports, checkReportsMeta: summaries.get(taskId)!});
  }
  return result;
}

function chatPage(store: Store, id: string, params: URLSearchParams, works: readonly Work[]) {
  const window = params.get('window');
  if (window === 'task') {
    const taskId = params.get('taskId')?.trim();
    if (!taskId) throw Object.assign(Error('Missing taskId parameter'), {status: 400});
    return taskMessageWindow(store, id, taskId, unsignedParam(params, 'before', Number.MAX_SAFE_INTEGER));
  }
  if (window !== 'bounded') {
    return store.messagePage(id, Number(params.get('before') || 0), Number(params.get('from') || 0));
  }
  const anchorTaskId = params.get('anchorTaskId');
  if (anchorTaskId !== null) {
    const matchedWork = works.find(w => w.id === anchorTaskId);
    const anchor = resolveTaskAnchorMessage(store, id, anchorTaskId, matchedWork);
    if (!anchor) {
      throw Object.assign(Error('Task messages not found in this chat'), {status: 404, code: 'TASK_MESSAGES_NOT_FOUND'});
    }
    return {...messageWindow(store, id, anchor.position, 'around'), resolvedAnchorId: anchor.id};
  }
  const anchorId = params.get('anchorId');
  const savedAnchor = anchorId ? store.messageRowid(id, anchorId) : null;
  if (anchorId && savedAnchor === null) {
    throw Object.assign(Error('Saved message not found in this chat'), {status: 404});
  }
  return messageWindow(
    store, id, savedAnchor ?? Number(params.get('anchor') || 0),
    (params.get('direction') || 'tail') as WindowDirection,
  );
}

function safePublicAttachment(store: Store, attachmentId: string): Record<string, unknown> {
  try {
    const {path: _path, storage: _storage, ...file} = store.attachment(attachmentId);
    return file;
  } catch (err: any) {
    if (err instanceof AttachmentMetadataError) {
      return {
        id: attachmentId,
        name: 'Attachment unavailable',
        mime: 'application/octet-stream',
        size: 0,
        unavailable: true,
        errorCode: err.code,
        error: err.message,
      };
    }
    if (/SQLITE_BUSY|database is locked/i.test(String(err?.message || err)) || err?.code === 'SQLITE_BUSY') {
      throw Object.assign(Error('Storage is temporarily busy; retry the read'), {status: 503, code: 'SQLITE_BUSY'});
    }
    throw err;
  }
}

async function runHistoryRead(
  res: http.ServerResponse,
  queue: ReadQueue | undefined,
  action: () => Promise<unknown>,
): Promise<void> {
  if (!queue) {
    await action();
    return;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  const canListen =
    typeof (res as any).once === 'function' && typeof (res as any).removeListener === 'function';
  if (canListen) res.once('close', abort);
  if (res.destroyed) abort();
  try {
    await queue.run(controller.signal, action);
  } finally {
    if (canListen) res.removeListener('close', abort);
  }
}

/**
 * Pure read-only per-conversation HTTP GET routes (`/api/conversations/:id/*`)
 * owned by `manager` so `web.ts` never opens SQLite or reads native JSONL files directly.
 * Flushes pending streaming deltas on history/chat/progress reads so readers always
 * observe the latest accepted assistant text.
 */
export async function handleConversationReadRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  parts: string[],
  c: Conversation,
  ctx: ManagerContext,
): Promise<boolean> {
  if (req.method !== 'GET') return false;
  const id = c.id;
  const {
    cfg,
    store,
    workspaceMail,
    ownerTasks,
    chatDelta,
    liveModelCatalog,
    streamingDeltas,
    lanes,
    historyReadQueue,
  } = ctx;

  if (parts[3] === 'message-state') {
    res.setHeader('Cache-Control', 'no-store');
    json(res, 200, chatMessageState(cfg, id, url.searchParams.get('message') || '', store.db));
    return true;
  }

  if (parts[3] === 'context') {
    res.setHeader('Cache-Control', 'no-store');
    await runHistoryRead(res, historyReadQueue, async () => {
      const data = await chatContext(cfg, id, [], store.db);
      if (!res.destroyed) json(res, 200, data);
    });
    return true;
  }

  if (parts[3] === 'progress') {
    streamingDeltas?.flushConversation(id);
    res.setHeader('Cache-Control', 'no-store');
    await runHistoryRead(res, historyReadQueue, async () => {
      const data = await chatProgress(cfg, id, url.searchParams.get('cursor') || '', store.db);
      if (!res.destroyed) json(res, 200, data);
    });
    return true;
  }

  const readPendingItems = async () => {
    if (!hasQueuedDispatchedWorkCandidate(store, id)) {
      return pendingInputs(store, id);
    }
    const observed = await observeDispatchedLaneAvailability(ctx, store.get(id));
    const freshConv = store.get(id);
    const identityDrifted =
      (freshConv.nativeId || null) !== observed.nativeId ||
      freshConv.engine !== observed.engine ||
      freshConv.profile !== observed.profile ||
      freshConv.project !== observed.project ||
      (freshConv.entity || null) !== observed.entity ||
      (freshConv.entityId || null) !== observed.entityId;
    return pendingInputs(store, id, {
      conversationBusy: lanes.isBusy(id, {includeRequests: true}),
      historical: Boolean(observed.historicalError),
      externalActive: Boolean(observed.externalActive || observed.discoveryError || identityDrifted),
    });
  };

  if (parts[3] === 'pending-inputs') {
    const items = await readPendingItems();
    const files = Object.fromEntries(
      [...new Set(items.flatMap((m) => m.attachments))].map((a) => [a, safePublicAttachment(store, a)]),
    );
    json(res, 200, {conversationId: id, items, files, complete: true});
    return true;
  }

  if (parts[3] === 'history-view') {
    json(
      res,
      200,
      conversationHistoryView(store, id, {
        view: url.searchParams.get('view') || 'messages',
        task: url.searchParams.get('task') || '',
        cursor: url.searchParams.get('cursor') || '',
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 50,
      }),
    );
    return true;
  }

  if (parts.length === 4 && parts[3] === 'checks') {
    res.setHeader('Cache-Control', 'no-store');
    const limits = url.searchParams.getAll('limit');
    const limit = limits.length ? Number(limits[0]) : 50;
    if (limits.length > 1 || (limits.length && !/^\d+$/.test(limits[0])) || limit < 1 || limit > 200) {
      json(res, 400, {error: 'Invalid limit parameter', code: 'CHECKS_INVALID_LIMIT'});
      return true;
    }
    const taskId = url.searchParams.get('taskId')?.trim();
    const workerId = url.searchParams.get('workerId')?.trim();
    if (taskId === '' || workerId === '' || url.searchParams.getAll('taskId').length > 1 ||
        url.searchParams.getAll('workerId').length > 1) {
      json(res, 400, {error: 'Expected a non-empty taskId or workerId', code: 'CHECKS_INVALID_FILTER'});
      return true;
    }
    const checks = readChecks(store, {conversationId: id, limit, taskId, workerId});
    json(res, 200, {conversationId: id, checks});
    return true;
  }

  if (parts[3] === 'tasks') {
    const completedLimit = unsignedParam(url.searchParams, 'completedLimit', 1000) || null;
    const completedOffset = unsignedParam(url.searchParams, 'completedOffset', 100000);
    const rawInclude = (url.searchParams.get('include') || url.searchParams.get('includeTaskId') || '').trim();
    const includeTaskIds = rawInclude
      ? [...new Set(rawInclude.split(',').map((part) => part.trim()).filter(Boolean))].slice(0, 8)
      : [];
    const cacheKey = JSON.stringify([id, completedLimit, completedOffset, includeTaskIds]);
    const stamp = `${ctx.managerEpoch}|${sqliteMutationStamp(store.db)}|${c.activeTaskId || ''}|${c.status}`;
    const cached = getCachedTasksResponse(ctx.state, cacheKey, stamp);
    if (cached) {
      json(res, 200, cached.payload, cached.validator);
      return true;
    }

    const allWorks = ownerTasks.list(id);
    const workOrder = new Map(allWorks.map((w, i) => [w.id, i]));
    const isTerminalWork = (w: {status: string}) => w.status === 'completed' || w.status === 'cancelled';
    const completedTime = (w: Work) => w.completedAt !== undefined && Number.isFinite(w.completedAt)
      ? w.completedAt : w.updatedAt;
    const terminalWorks = allWorks.filter(isTerminalWork)
      .sort((a, b) => completedTime(b) - completedTime(a) || (workOrder.get(b.id)! - workOrder.get(a.id)!) || a.id.localeCompare(b.id));
    let visibleTerminal = terminalWorks;
    let hasMoreCompleted = false;
    if (completedLimit !== null) {
      const sliced = terminalWorks.slice(completedOffset, completedOffset + completedLimit);
      hasMoreCompleted = completedOffset + sliced.length < terminalWorks.length;
      const kept = new Set(sliced.map(w => w.id));
      if (c.activeTaskId) kept.add(c.activeTaskId);
      for (const includeId of includeTaskIds) kept.add(includeId);
      visibleTerminal = terminalWorks.filter(w => kept.has(w.id));
    }
    const returnedCompletedCount = visibleTerminal.length;
    const visibleWorks = [...allWorks.filter(w => !isTerminalWork(w)), ...visibleTerminal];

    const usage = workspaceMail.usageBatch(visibleWorks);
    const origins = readTaskOrigins(store.db, id, visibleWorks);
    const hasRollingMinuteUsage = usage.some((u) => u.createdLastMinute > 0);
    const reports = readTaskChecks(store, id, visibleWorks.map(w => w.id));
    const tasks = visibleWorks.map((w, index) => ({
      ...projectPublicTaskWork(w, workspaceMail.limits(w), usage[index], origins[index]),
      ...reports.get(w.id),
    }));
    const originByWorkId = new Map(visibleWorks.map((w, index) => [w.id, origins[index]?.originMessageId]));
    const visibleUserTasks = ownerTasks.userTasks(id, visibleWorks, originByWorkId);
    const allUserTasks = visibleWorks.length < allWorks.length
      ? ownerTasks.userTasks(id, allWorks, new Map())
      : visibleUserTasks;
    const totalCompletedItemCount = allUserTasks.items.filter((item) => item.section === 'history').length;
    const payload = {
      tasks,
      active: c.activeTaskId || null,
      progressTasks: progressTaskStates(store, c, allWorks),
      userTasks: visibleUserTasks,
      completedOffset,
      totalCompletedCount: terminalWorks.length,
      totalCompletedItemCount,
      returnedCompletedCount,
      hasMoreCompleted,
    };
    // Exact byte-level ETag via semanticEtag(payload) + SQLite total_changes/data_version cache
    // skips serialization on 304 while preserving 115-V2-P2-01 (same-ms renames & rolling 60s window).
    const validator = semanticEtag(res, payload);
    if (!hasRollingMinuteUsage) {
      const afterStamp = `${ctx.managerEpoch}|${sqliteMutationStamp(store.db)}|${c.activeTaskId || ''}|${c.status}`;
      if (afterStamp === stamp) {
        setCachedTasksResponse(ctx.state, cacheKey, {
          stamp,
          capturedAt: Date.now(),
          payload,
          validator,
        });
      }
    }
    json(res, 200, payload, validator);
    return true;
  }

  if (parts[3] === 'history-binding') {
    json(res, 200, {conversation: nativeHistoryBinding(c)});
    return true;
  }

  if (parts[3] === 'history') {
    streamingDeltas?.flushConversation(id);
    const before = Number(url.searchParams.get('before') || 0);
    const from = Number(url.searchParams.get('from') || 0);
    for (const n of [before, from]) {
      if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid history cursor');
    }
    revisionJson(res, ['history-page-v1', id, before, from, historyRevision(store.db, id)], () =>
      historyPageView(store, id, before, from),
    );
    return true;
  }

  if (parts.length === 3 && url.searchParams.get('view') === 'chat') {
    streamingDeltas?.flushConversation(id);
    const ownerWorks = ownerTasks.list(id);
    const page = chatPage(store, id, url.searchParams, ownerWorks);
    const attachments = Object.fromEntries(
      [...new Set<string>(page.messages.flatMap((m: Message) => m.attachments))].map((a) => [
        a,
        safePublicAttachment(store, a),
      ]),
    );
    const pendingRequests = lanes.pendingRequestIds(id);
    const summary = store.activitySummary(id, pendingRequests);
    const projected = ctx.sessions.chatSessionProjection(c);
    const current = projected.conversation;
    const {
      bootstrap: _bootstrap,
      executionBinding: _executionBinding,
      currentExecution: _currentExecution,
      executionSettings: _executionSettings,
      ownerAttentionReport: _ownerAttentionReport,
      ...conversation
    } = current;
    const {messages: rawPageMessages, ...pageMeta} = page;
    // Read-only enrichment: attach verified A' originCode for client-side author localization
    // without mutating message_journal or historical JSON bytes.
    const pageMessages = rawPageMessages.map((m: Message) => {
      if (m.role !== 'system') return m;
      const originCode = resolveDisplayMessageOriginCode(m, store.db);
      return originCode ? {...m, originCode} : m;
    });
    const {currentSession, attention, activity} = projected;
    const pendingItems = await readPendingItems();
    const pendingFiles = Object.fromEntries(
      [...new Set(pendingItems.flatMap((m) => m.attachments))].map((a) => [a, safePublicAttachment(store, a)]),
    );
    const progressTasks = progressTaskStates(store, current, ownerWorks);
    const activeWork = current.activeTaskId ? ownerWorks.find((w) => w.id === current.activeTaskId) || null : null;
    const activeTask = activeWork
      ? {
          ...projectPublicTaskWork(
            activeWork,
            workspaceMail.limits(activeWork),
            workspaceMail.usageBatch([activeWork])[0],
            readTaskOrigins(store.db, id, [activeWork])[0],
          ),
          ...readTaskChecks(store, id, [activeWork.id]).get(activeWork.id),
        }
      : null;
    const taskOptions = ownerWorks.map((w) => ({id: w.id, title: w.title || 'Task'}));
    // 112-V2-P2-02: Only include completed task evidence for currently unread, unheld
    // `work:<id>` result notices so historical completed tasks never bloat `?view=chat`
    // or delta responses (ui/task-result-receipts.ts only links unread, unheld results).
    const unreadCompletedWorkIds = new Set<string>();
    try {
      const rows = store.db
        .prepare(
          `SELECT substr(topic, 6) AS id FROM ux_attention
           WHERE topic LIKE 'work:%'
             AND read_seq < seq
             AND hold_seq <> seq
             AND json_extract(data,'$.chat') = ?
             AND json_extract(data,'$.kind') = 'result'`,
        )
        .all(id) as Array<{id: string}>;
      for (const r of rows) {
        if (r.id) unreadCompletedWorkIds.add(r.id);
      }
    } catch {
      // Stores without ux_attention (isolated unit tests) simply have no unread receipts.
    }
    const completedTaskEvidence =
      unreadCompletedWorkIds.size === 0
        ? []
        : ownerWorks
            .filter(
              (w) =>
                unreadCompletedWorkIds.has(w.id) &&
                w.status === 'completed' &&
                w.report?.status === 'completed',
            )
            .map((w) => ({
              id: w.id,
              origin: w.origin,
              kind: w.kind,
              conversationId: w.conversationId,
              messageId: w.messageId,
              status: w.status,
              updatedAt: w.updatedAt,
              result: w.result,
              report: w.report,
            }));
    const progressVersion = chatProgressVersion(store.db, id);
    const messageView = chatDelta.page(
      id,
      'windowKey' in page ? page.windowKey : Number(url.searchParams.get('from') || 0),
      ctx.workerPool ? ctx.workerPool.overlayLiveTelemetryOnMessages(pageMessages) : pageMessages,
      url.searchParams.get('since') || '',
    );
    const liveAgent = lanes.getAgent(id);
    const activeAudit = ctx.sidecarAudit?.activeSummaryForConversation(id) ?? null;
    const activeWorkers = ctx.workerPool?.activeSummaryForConversation(id) ?? null;
    const chatPayload = {
      currentSession,
      conversation: {...conversation, currentSession, attention, activity, activeAudit, activeWorkers},
      ...(current.engine === 'gemini'
        ? {
            geminiSettings: geminiSettingsView(current),
            geminiContext: store.latestGeminiContext(id, current.nativeId),
          }
        : {}),
      ...store.executionSettings.detail(current, liveAgent),
      ...store.executionTiming.detail(current),
      steerTurnId:
        liveAgent instanceof CodexAgent &&
        current.status === 'running' &&
        !pendingRequests.length
          ? liveAgent.turnId
          : null,
      ...pageMeta,
      ...messageView,
      attachments,
      pendingRequests,
      pendingInputs: {conversationId: id, items: pendingItems, files: pendingFiles, complete: true},
      activeOwnerRequest: resolveActiveOwnerRequest(store, id, current, activeWork),
      activeTask,
      progressTasks,
      taskOptions,
      completedTaskEvidence,
      progressVersion,
      progress: store.progressEvents(id, 30),
      activityCount: summary.count,
      activity: summary.questions.filter((q) => pendingRequests.includes(q.body.requestId)),
    };
    const {
      observedAt: _csObsAt,
      processObservedAt: _csProcAt,
      observationOrder: _csOrd,
      attention: csAtt,
      activity: csAct,
      ...stableCs
    } = (currentSession || {}) as any;
    const stripVolatileActivity = (act: any) => {
      if (!act || typeof act !== 'object') return act;
      return {
        ...act,
        revision: undefined,
        ...(act.resultHandlingWait && typeof act.resultHandlingWait === 'object'
          ? {
              resultHandlingWait: {
                ...act.resultHandlingWait,
                sampledAt: undefined,
                ...(act.resultHandlingWait.age && typeof act.resultHandlingWait.age === 'object'
                  ? {age: {...act.resultHandlingWait.age, elapsedMs: undefined}}
                  : {}),
              },
            }
          : {}),
        ...(Array.isArray(act.queue)
          ? {
              queue: act.queue.map((item: any) =>
                item?.continuationWait && typeof item.continuationWait === 'object'
                  ? {
                      ...item,
                      continuationWait: {
                        ...item.continuationWait,
                        sampledAt: undefined,
                        ageMs: undefined,
                      },
                    }
                  : item,
              ),
            }
          : {}),
      };
    };
    const stableAtt = attention && typeof attention === 'object' ? {...attention, revision: undefined} : attention;
    const stableActivity = stripVolatileActivity(activity);
    const stableCsAtt = csAtt && typeof csAtt === 'object' ? {...csAtt, revision: undefined} : csAtt;
    const stableCurrentSession = {
      ...stableCs,
      attention: stableCsAtt,
      ...(csAct !== undefined ? {activity: stripVolatileActivity(csAct)} : {}),
      _semanticVersion: ctx.sessions.semanticVersionFor?.(currentSession) ?? 0,
    };
    const validator = semanticEtag(res, {
      ...chatPayload,
      // Only a live execution or active owner request clock needs a fresh server time sample on every read.
      ...(chatPayload.execution?.phase === 'running' || chatPayload.activeOwnerRequest ? {} : {serverNow: undefined}),
      currentSession: stableCurrentSession,
      conversation: {
        ...conversation,
        currentSession: stableCurrentSession,
        attention: stableAtt,
        activity: stableActivity,
        activeAudit,
        activeWorkers,
      },
    });
    json(res, 200, chatPayload, validator);
    return true;
  }

  if (parts[3] === 'activity') {
    json(res, 200, {activity: store.events(id)});
    return true;
  }

  if (parts[3] === 'emergency-run') {
    json(res, 200, buildEmergencyRunCommand(cfg, c));
    return true;
  }

  if (parts.length === 3) {
    const {
      bootstrap: _bootstrap,
      executionSettings: _executionSettings,
      ownerAttentionReport: _ownerAttentionReport,
      executionBinding: _executionBinding,
      currentExecution: _currentExecution,
      ...publicConversation
    } = c;
    const messages = store.messages(id);
    const files = Object.fromEntries(
      [...new Set(messages.flatMap((m) => m.attachments))].map((a) => [a, safePublicAttachment(store, a)]),
    );
    const currentSession = await ctx.sessions.currentSessionForConversation(c);
    const activeAudit = ctx.sidecarAudit?.activeSummaryForConversation(id) ?? null;
    const activeWorkers = ctx.workerPool?.activeSummaryForConversation(id) ?? null;
    json(res, 200, {
      currentSession,
      conversation: {...publicConversation, currentSession, activeAudit, activeWorkers, ...ctx.publicActivity(c)},
      ...(c.engine === 'gemini'
        ? {
            geminiSettings: geminiSettingsView(c),
            geminiContext: store.latestGeminiContext(id, c.nativeId),
          }
        : {}),
      ...store.executionSettings.detail(c, lanes.getAgent(id)),
      messages: ctx.workerPool ? ctx.workerPool.overlayLiveTelemetryOnMessages(messages) : messages,
      attachments: files,
      pendingRequests: lanes.pendingRequestIds(id),
      activity:
        url.searchParams.get('includeActivity') === '0'
          ? []
          : store.events(id, Number(url.searchParams.get('after') || 0), Number(url.searchParams.get('activityLimit') || 300)),
    });
    return true;
  }

  if (parts[3] === 'model-catalog') {
    const profileParam = url.searchParams.get('profile') || undefined;
    const refresh = url.searchParams.get('refresh') === '1';
    const catalog = await liveModelCatalog.readForConversation(c, store.conversations(), {
      profileId: profileParam,
      refresh,
      activeAgent: lanes.getAgent(id),
    });
    const curModel = c.geminiModelSelection?.id || c.model || '';
    json(res, 200, {
      catalog,
      newerInFamily: findNewerInFamily(curModel, catalog.models),
    });
    return true;
  }

  if (parts[3] === 'switch-engine-options') {
    const current = store.get(id);
    const session = await ctx.sessions.currentSessionForConversation(current, true, false, {
      observeExternalProcesses: true,
    });
    const options = await inspectSwitchEngineOptionsAsync({
      store,
      cfg,
      chat: current,
      session,
      busy:
        lanes.isBusy(id, {includeLiveTurn: true, includeRequests: true, includeAssignment: true}) ||
        Boolean(ctx.workerPool?.hasActiveForConversation(id)),
      activeAudit: ctx.sidecarAudit?.activeSummaryForConversation(id) ?? null,
      spec: ctx.entitySpec(current),
      profiles: switchProfiles(cfg, ctx.allProfiles),
      isProjectStopped: ctx.isProjectStopped,
    });
    json(res, 200, options);
    return true;
  }

  if (parts[3] === 'rotate-session-options') {
    const current = store.get(id);
    const session = await ctx.sessions.currentSessionForConversation(current, true, false, {
      observeExternalProcesses: true,
    });
    const options = inspectRotateSession({
      store,
      cfg,
      chat: current,
      session,
      busy:
        lanes.isBusy(id, {includeLiveTurn: true, includeRequests: true, includeAssignment: true}) ||
        Boolean(ctx.workerPool?.hasActiveForConversation(id)),
      activeAudit: ctx.sidecarAudit?.activeSummaryForConversation(id) ?? null,
    });
    json(res, 200, options);
    return true;
  }

  return false;
}
