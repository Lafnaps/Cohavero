import {browserStorage} from './local-store';
import {getActiveI18n} from './i18n/index.ts';
import {captureReadingAnchor} from './message-window';
import {mergeProgressMessage} from './progress-state';

export type RightPanel = 'progress' | 'results' | null;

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
  if (saved.panel === null || saved.panel === 'progress' || saved.panel === 'results') {
    return saved.panel;
  }
  // Legacy preferences were independent. Progress may have hidden a stale open task.
  if (readLocal('aw-progress-open', false) === true) return 'progress';
  return saved.open ? 'results' : null;
}

export function buildChatTimeline(
  progressRows: any[],
  detail: any,
  taskSelection: string,
): any[] {
  const earliest = detail?.messages?.[0]?.createdAt || '';
  const latest = detail?.messages?.at(-1)?.createdAt || '';
  const mergedMessages = new Map<string, any>();
  for (const entry of progressRows) {
    if (detail?.hasMore && entry.createdAt < earliest) continue;
    if (detail?.hasNewer && entry.createdAt > latest) continue;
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
    .filter((m) => !taskSelection || m.taskId === taskSelection || m.workId === taskSelection)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.position || 0) - (b.position || 0));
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
