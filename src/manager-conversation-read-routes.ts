import type http from 'node:http';
import type {Store} from './store.ts';
import {AttachmentMetadataError} from './store.ts';
import {findNewerInFamily} from './live-model-catalog.ts';
import {CodexAgent} from './codex.ts';
import {geminiSettingsView} from './gemini-integration.ts';
import {hasQueuedDispatchedWorkCandidate, pendingInputs} from './delivery.ts';
import {observeDispatchedLaneAvailability} from './dispatched-lane-guard.ts';
import {conversationHistoryView} from './harness-workflow/conversation-history-view.ts';
import {progressTaskStates} from './progress-task-state.ts';
import {chatProgressVersion, historyRevision} from './history-revision.ts';
import {resolveDisplayMessageOriginCode} from './system-facts.ts';
import {historyPageView, nativeHistoryBinding} from './history-view.ts';
import {messageWindow, type WindowDirection} from './message-window.ts';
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
  setCachedTasksResponse,
  sqliteMutationStamp,
} from './read-cache.ts';
import type {Conversation, Message} from './types.ts';
import type {ManagerContext} from './manager-context.ts';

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

  if (parts[3] === 'tasks') {
    const rawLimit = url.searchParams.get('completedLimit');
    let completedLimit: number | null = null;
    if (rawLimit !== null && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1000) {
        throw Object.assign(Error('Invalid completedLimit parameter'), {status: 400});
      }
      completedLimit = parsed > 0 ? parsed : null;
    }
    const includeTaskId = (url.searchParams.get('include') || '').trim();
    const cacheKey = `${id}:${completedLimit ?? 'all'}:${includeTaskId}`;
    const stamp = `${ctx.managerEpoch}|${sqliteMutationStamp(store.db)}|${c.activeTaskId || ''}|${c.status}`;
    const cached = getCachedTasksResponse(ctx.state, cacheKey, stamp);
    if (cached) {
      json(res, 200, cached.payload, cached.validator);
      return true;
    }

    const allWorks = ownerTasks.list(id);
    const isTerminalWork = (w: {status: string}) => w.status === 'completed' || w.status === 'cancelled';
    const terminalWorks = allWorks.filter(isTerminalWork);
    let visibleWorks = allWorks;
    let hasMoreCompleted = false;
    let returnedCompletedCount = terminalWorks.length;
    if (completedLimit !== null && terminalWorks.length > completedLimit) {
      const keptTerminalIds = new Set(terminalWorks.slice(-completedLimit).map((w) => w.id));
      if (c.activeTaskId) keptTerminalIds.add(c.activeTaskId);
      if (includeTaskId) keptTerminalIds.add(includeTaskId);
      visibleWorks = allWorks.filter((w) => !isTerminalWork(w) || keptTerminalIds.has(w.id));
      returnedCompletedCount = visibleWorks.filter(isTerminalWork).length;
      hasMoreCompleted = returnedCompletedCount < terminalWorks.length;
    }

    const usage = workspaceMail.usageBatch(visibleWorks);
    const hasRollingMinuteUsage = usage.some((u) => u.createdLastMinute > 0);
    const tasks = visibleWorks.map((w, index) =>
      projectPublicTaskWork(w, workspaceMail.limits(w), usage[index]),
    );
    const payload = {
      tasks,
      active: c.activeTaskId || null,
      progressTasks: progressTaskStates(store, c, allWorks),
      userTasks: ownerTasks.userTasks(id, visibleWorks),
      totalCompletedCount: terminalWorks.length,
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
    const bounded = url.searchParams.get('window') === 'bounded';
    const anchorId = url.searchParams.get('anchorId');
    const savedAnchor =
      bounded && anchorId
        ? (store.db
            .prepare('SELECT rowid AS position FROM message_journal WHERE conversation_id=? AND id=?')
            .get(id, anchorId) as {position: number} | undefined)
        : undefined;
    if (bounded && anchorId && !savedAnchor) {
      throw Object.assign(Error('Saved message not found in this chat'), {status: 404});
    }
    const page = bounded
      ? messageWindow(
          store,
          id,
          savedAnchor?.position ?? Number(url.searchParams.get('anchor') || 0),
          (url.searchParams.get('direction') || 'tail') as WindowDirection,
        )
      : store.messagePage(id, Number(url.searchParams.get('before') || 0), Number(url.searchParams.get('from') || 0));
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
    const ownerWorks = ownerTasks.list(id);
    const progressTasks = progressTaskStates(store, current, ownerWorks);
    const activeWork = current.activeTaskId ? ownerWorks.find((w) => w.id === current.activeTaskId) || null : null;
    const activeTask = activeWork
      ? {...activeWork, limits: workspaceMail.limits(activeWork), limitUsage: workspaceMail.usageBatch([activeWork])[0]}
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
      bounded ? (page as ReturnType<typeof messageWindow>).windowKey : Number(url.searchParams.get('from') || 0),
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
      ...(current.status !== 'running' ? {serverNow: undefined} : {}),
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
