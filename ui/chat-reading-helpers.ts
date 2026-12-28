import {browserStorage} from './local-store';
import {getActiveI18n} from './i18n/index.ts';
import {captureReadingAnchor} from './message-window';
import {mergeProgressMessage} from './progress-state';

export type RightPanel = 'results' | null;

export function newId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return (
    h.slice(0, 8) +
    '-' +
    h.slice(8, 12) +
    '-' +
    h.slice(12, 16) +
    '-' +
    h.slice(16, 20) +
    '-' +
    h.slice(20)
  );
}

export function readLocal(key: string, fallback: any) {
  try {
    return JSON.parse(browserStorage.getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

export function readRightPanel(chat: string): RightPanel {
  if (!chat) return null;
  const saved = readLocal('aw-pane-' + chat, {});
  if (saved.panel === 'results') return 'results';
  if (saved.panel === null || saved.panel === 'progress') return null;
  return saved.open ? 'results' : null;
}

export function buildChatTimeline(
  progressRows: any[],
  detail: any,
  taskSelection: string,
): any[] {
  const serverTaskFiltered = Boolean(taskSelection && detail?.taskFilterId === taskSelection);
  const earliest = detail?.messages?.[0]?.createdAt || '';
  const latest = detail?.messages?.at(-1)?.createdAt || '';
  const mergedMessages = new Map<string, any>();
  for (const entry of progressRows) {
    if (serverTaskFiltered && entry.taskId !== taskSelection && entry.workId !== taskSelection) continue;
    if (detail?.hasMore && earliest && entry.createdAt < earliest) continue;
    if (detail?.hasNewer && latest && entry.createdAt > latest) continue;
    mergedMessages.set(entry.id, {
      ...entry,
      role: entry.role || (entry.kind ? 'system' : 'assistant'),
      status: entry.status || 'commentary',
      attachments: [],
      sender: entry.kind ? getActiveI18n().t('timeline.connectionStateSender') : '',
    });
  }
  for (const message of detail?.messages || []) {
    mergedMessages.set(message.id, mergeProgressMessage(mergedMessages.get(message.id), message));
  }
  return [...mergedMessages.values()]
    .filter((m) => !taskSelection || serverTaskFiltered || m.taskId === taskSelection || m.workId === taskSelection)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.position || 0) - (b.position || 0));
}

export interface TaskOlderState {
  chat: string;
  taskId: string;
  messages: any[];
  attachments: Record<string, any>;
  oldestCursor: number | null;
  hasMore: boolean;
}

/**
 * Preserves a contiguous loaded task-history range when live tail deltas push earlier
 * messages off the left edge of the 120-message server window, while distinguishing
 * genuine removals inside the live window from window eviction.
 */
export function reconcileTaskOlderOnLiveUpdate(
  prevDetail: any,
  nextDetail: any,
  prevOlder: TaskOlderState | null,
): TaskOlderState | null {
  if (!prevOlder) return null;
  const chatId = nextDetail?.conversation?.id;
  if (!chatId || prevDetail?.conversation?.id !== chatId || prevOlder.chat !== chatId) return null;
  if (prevDetail?.taskFilterId !== prevOlder.taskId || nextDetail?.taskFilterId !== prevOlder.taskId) return null;
  const prevMsgs: any[] = Array.isArray(prevDetail.messages) ? prevDetail.messages : [];
  const nextMsgs: any[] = Array.isArray(nextDetail.messages) ? nextDetail.messages : [];
  if (!nextMsgs.length) return prevOlder;
  const nextMinPos = nextMsgs[0]?.position;
  if (typeof nextMinPos !== 'number' || !Number.isFinite(nextMinPos)) return prevOlder;
  const nextIds = new Set<string>(nextMsgs.map((m) => m.id));

  // If a burst larger than one full window jumped completely past the previous tail with
  // zero overlap, drop stale older history rather than silently concealing an intermediate gap.
  const prevMaxPos = prevMsgs.length ? prevMsgs[prevMsgs.length - 1]?.position : undefined;
  const hasOverlap = prevMsgs.some((m) => nextIds.has(m.id));
  if (
    prevMsgs.length > 0 &&
    !hasOverlap &&
    typeof prevMaxPos === 'number' &&
    prevMaxPos < nextMinPos &&
    Boolean(nextDetail.hasMore)
  ) {
    return null;
  }

  const displaced = prevMsgs.filter(
    (m) => !nextIds.has(m.id) && typeof m.position === 'number' && m.position < nextMinPos,
  );
  const keptOlder = prevOlder.messages.filter(
    (m) => typeof m.position !== 'number' || m.position < nextMinPos || nextIds.has(m.id),
  );
  if (!displaced.length && keptOlder.length === prevOlder.messages.length) return prevOlder;

  const byId = new Map<string, any>();
  for (const m of keptOlder) byId.set(m.id, m);
  for (const m of displaced) byId.set(m.id, m);
  const messages = [...byId.values()].sort((a, b) => (a.position || 0) - (b.position || 0));

  const prevAttachments = prevDetail.attachments || {};
  const attachments: Record<string, any> = {...prevOlder.attachments};
  for (const m of displaced) {
    for (const aid of Array.isArray(m.attachments) ? m.attachments : []) {
      if (aid && Object.hasOwn(prevAttachments, aid)) {
        attachments[aid] = prevAttachments[aid];
      }
    }
  }
  return {
    ...prevOlder,
    messages,
    attachments,
    oldestCursor: messages[0]?.position ?? prevOlder.oldestCursor,
  };
}

export interface PendingOlderTaskBridge {
  chat: string;
  taskId: string;
  epoch: number;
  evicted: Map<string, any>;
  attachments: Record<string, any>;
  broken: boolean;
}

/**
 * Records left-edge tail evictions while the first older-page GET is still in flight (T2-02)
 * so messages pushed out of the 120-message live window before the older page commits are not lost.
 */
export function recordLiveTailIntoPendingBridge(
  prevDetail: any,
  nextDetail: any,
  bridge: PendingOlderTaskBridge | null,
): boolean {
  if (!bridge || bridge.broken) return false;
  const chatId = nextDetail?.conversation?.id;
  if (!chatId || prevDetail?.conversation?.id !== chatId || bridge.chat !== chatId) return false;
  if (prevDetail?.taskFilterId !== bridge.taskId || nextDetail?.taskFilterId !== bridge.taskId) return false;
  const prevMsgs: any[] = Array.isArray(prevDetail.messages) ? prevDetail.messages : [];
  const nextMsgs: any[] = Array.isArray(nextDetail.messages) ? nextDetail.messages : [];
  if (!nextMsgs.length) return false;
  const nextMinPos = nextMsgs[0]?.position;
  if (typeof nextMinPos !== 'number' || !Number.isFinite(nextMinPos)) return false;
  const nextIds = new Set<string>(nextMsgs.map((m) => m.id));
  const prevMaxPos = prevMsgs.length ? prevMsgs[prevMsgs.length - 1]?.position : undefined;
  const hasOverlap = prevMsgs.some((m) => nextIds.has(m.id));
  if (
    prevMsgs.length > 0 &&
    !hasOverlap &&
    typeof prevMaxPos === 'number' &&
    prevMaxPos < nextMinPos &&
    Boolean(nextDetail.hasMore)
  ) {
    bridge.broken = true;
    return true;
  }
  const prevAttachments = prevDetail.attachments || {};
  for (const m of prevMsgs) {
    if (!nextIds.has(m.id) && typeof m.position === 'number' && m.position < nextMinPos) {
      bridge.evicted.set(m.id, m);
      for (const aid of Array.isArray(m.attachments) ? m.attachments : []) {
        if (aid && Object.hasOwn(prevAttachments, aid)) {
          bridge.attachments[aid] = prevAttachments[aid];
        }
      }
    }
  }
  return false;
}

/**
 * Merges a newly fetched older task page with any existing `taskOlder` range and any
 * left-edge live-tail evictions recorded while the request was in flight (T2-02).
 */
export function mergeOlderTaskPageWithBridge(
  chatId: string,
  taskId: string,
  page: any,
  prevOlder: TaskOlderState | null,
  bridge: PendingOlderTaskBridge | null,
  liveDetail: any,
): TaskOlderState {
  const base = prevOlder && prevOlder.chat === chatId && prevOlder.taskId === taskId ? prevOlder : null;
  const liveMsgs: any[] =
    liveDetail?.conversation?.id === chatId && liveDetail?.taskFilterId === taskId && Array.isArray(liveDetail.messages)
      ? liveDetail.messages
      : [];
  const liveMinPos = liveMsgs.length && typeof liveMsgs[0]?.position === 'number' ? liveMsgs[0].position : Infinity;
  const liveIds = new Set<string>(liveMsgs.map((m) => m.id));

  const byId = new Map<string, any>();
  for (const m of page?.messages || []) byId.set(m.id, m);
  if (bridge && !bridge.broken && bridge.chat === chatId && bridge.taskId === taskId) {
    for (const m of bridge.evicted.values()) {
      if (typeof m.position !== 'number' || m.position < liveMinPos || liveIds.has(m.id)) {
        byId.set(m.id, m);
      }
    }
  }
  for (const m of base?.messages || []) {
    if (typeof m.position !== 'number' || m.position < liveMinPos || liveIds.has(m.id)) {
      byId.set(m.id, m);
    }
  }
  const messages = [...byId.values()].sort((a, b) => (a.position || 0) - (b.position || 0));
  const attachments: Record<string, any> = {
    ...(base?.attachments || {}),
    ...(bridge && !bridge.broken && bridge.chat === chatId && bridge.taskId === taskId ? bridge.attachments : {}),
    ...(page?.attachments || {}),
  };
  return {
    chat: chatId,
    taskId,
    messages,
    attachments,
    oldestCursor: page?.oldestCursor ?? messages[0]?.position ?? null,
    hasMore: Boolean(page?.hasMore),
  };
}

/**
 * Merges a capped (`completedLimit <= 1000`) refresh snapshot with previously loaded
 * older terminal works beyond the cap, preserving ALL projected user-task items
 * (including unsatisfied deferred entries) belonging to retained older works (T2-11).
 */
export function mergeCappedTasksRefresh(
  chatId: string,
  oldState: any,
  freshData: any,
  freshProjection: any,
) {
  const isTerminal = (w: any) => w.status === 'completed' || w.status === 'cancelled';
  const refreshedWorkIds = new Set<string>((freshData.tasks || []).map((row: any) => row.id));
  const retainedWorkIds = new Set<string>();
  const mergedMap = new Map<string, any>();
  for (const row of freshData.tasks || []) mergedMap.set(row.id, row);
  for (const row of oldState?.tasks || []) {
    if (isTerminal(row) && !refreshedWorkIds.has(row.id)) {
      mergedMap.set(row.id, row);
      retainedWorkIds.add(row.id);
    }
  }
  const mergedTasks = [...mergedMap.values()];
  let mergedUserTasks = freshProjection;
  if (freshProjection && oldState?.userTasks?.items) {
    const itemMap = new Map<string, any>();
    for (const item of freshProjection.items) itemMap.set(item.id, item);
    for (const item of oldState.userTasks.items) {
      if (retainedWorkIds.has(item.workId) && !itemMap.has(item.id)) {
        itemMap.set(item.id, item);
      }
    }
    const items = [...itemMap.values()];
    mergedUserTasks = items.every((item: any) => mergedMap.has(item.workId))
      ? {...freshProjection, items}
      : null;
  }
  const loadedTerminal = mergedTasks.filter(isTerminal).length;
  const totalWorks = typeof freshData.totalCompletedCount === 'number' ? freshData.totalCompletedCount : loadedTerminal;
  return {
    ...freshData,
    tasks: mergedTasks,
    userTasks: mergedUserTasks,
    userTasksFresh: mergedUserTasks !== null,
    returnedCompletedCount: loadedTerminal,
    hasMoreCompleted: loadedTerminal < totalWorks,
    chat: chatId,
    ready: true,
  };
}

export interface DeferredTurnAnchor {
  inputId: string;
  createdAt: string;
  snippet: string;
  inProgress: boolean;
}

function timelineTurnId(m: any): string {
  if (typeof m?.adapterTurnId === 'string' && m.adapterTurnId.length > 0) return m.adapterTurnId;
  if (typeof m?.nativeTurnId === 'string' && m.nativeTurnId.length > 0) return m.nativeTurnId;
  return '';
}

function summarizeAnchorSnippet(text: unknown, maxLen = 96): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return getActiveI18n().t('timeline.attachmentWithoutText');
  return clean.length > maxLen ? clean.slice(0, maxLen - 1).trimEnd() + '…' : clean;
}

/**
 * Detects turns triggered by a queued ("After step") owner message whose bubble sits earlier in
 * the chronological timeline, separated from its execution/answer by another turn's output.
 * Returns a map from the first visible assistant/progress message ID of that turn to its anchor.
 */
export function deferredTurnAnchors(
  timeline: readonly any[],
  foldedProgress?: ReadonlyMap<string, number>,
): Map<string, DeferredTurnAnchor> {
  const anchors = new Map<string, DeferredTurnAnchor>();
  const isVisible = (m: any) =>
    !foldedProgress || !foldedProgress.has(m.id) || (foldedProgress.get(m.id) || 0) > 0;
  const triggersByTurn = new Map<string, {index: number; msg: any}>();
  for (let i = 0; i < timeline.length; i++) {
    const m = timeline[i];
    const tid = timelineTurnId(m);
    const isDeferredMode =
      m?.deliveryMode === 'after_step' || m?.deliveryMode === 'queue' || m?.deliveryMode === 'after_task';
    if (
      m &&
      tid &&
      m.role === 'user' &&
      isDeferredMode &&
      !m.sender &&
      !m.workId &&
      !m.purpose &&
      !triggersByTurn.has(tid)
    ) {
      triggersByTurn.set(tid, {index: i, msg: m});
    }
  }
  if (!triggersByTurn.size) return anchors;

  const anchoredTurns = new Set<string>();
  for (let i = 0; i < timeline.length; i++) {
    const m = timeline[i];
    if (!m || m.role !== 'assistant' || !isVisible(m)) continue;
    const tid = timelineTurnId(m);
    if (!tid || anchoredTurns.has(tid)) continue;
    const trigger = triggersByTurn.get(tid);
    if (!trigger || trigger.index >= i) continue;

    // Only show a transition anchor when an intervening visible assistant/system item from a
    // DIFFERENT non-empty turn appeared between the queued user message and this turn's start.
    let separatedByOtherTurn = false;
    for (let j = trigger.index + 1; j < i; j++) {
      const between = timeline[j];
      if (!between || !isVisible(between)) continue;
      if (between.role === 'assistant' || (between.role === 'system' && between.purpose !== 'workspace_result')) {
        const betweenTid = timelineTurnId(between);
        if (betweenTid && betweenTid !== tid) {
          separatedByOtherTurn = true;
          break;
        }
      }
    }
    anchoredTurns.add(tid);
    if (!separatedByOtherTurn) continue;
    const u = trigger.msg;
    anchors.set(m.id, {
      inputId: u.id,
      createdAt: u.createdAt || '',
      snippet: summarizeAnchorSnippet(u.text),
      inProgress:
        u.status === 'accepted' ||
        u.status === 'sending' ||
        m.status === 'commentary' ||
        !!m.turnProgress,
    });
  }
  return anchors;
}

export function saveReadingPosition(
  box: HTMLDivElement | null,
  chatId: string,
  detail: any,
  taskSelection: string,
  readingRestoreKey: string,
  follow: boolean,
) {
  if (!box || !chatId || detail?.conversation?.id !== chatId || readingRestoreKey !== chatId + ':' + taskSelection) {
    return;
  }
  const anchor = captureReadingAnchor(box);
  const rows = [...box.querySelectorAll<HTMLElement>('[data-message-position]')];
  const sql = rows.find((e) => e.getBoundingClientRect().bottom > box.getBoundingClientRect().top) || rows.at(-1);
  const value = {
    from: detail?.oldestCursor,
    position: sql ? Number(sql.dataset.messagePosition) : undefined,
    follow,
    anchor: anchor.messageId,
    offset: anchor.offset,
    top: box.scrollTop,
  };
  browserStorage.setItem('aw-reading-' + chatId, JSON.stringify(value));
  browserStorage.setItem('aw-reading-' + chatId + ':' + taskSelection, JSON.stringify(value));
}

export function pickDefaultSplitChat<T extends {id: string}>(
  excludeId: string,
  splitCandidateChats: T[],
  chats: T[],
): string {
  const recent = readLocal('aw-recent-views', []);
  if (Array.isArray(recent)) {
    for (let i = recent.length - 1; i >= 0; i--) {
      const cand = recent[i]?.chat;
      if (cand && cand !== excludeId && splitCandidateChats.some((x) => x.id === cand)) return cand;
    }
  }
  const other = splitCandidateChats.find((x) => x.id !== excludeId) || chats.find((x) => x.id !== excludeId);
  return other?.id || '';
}
