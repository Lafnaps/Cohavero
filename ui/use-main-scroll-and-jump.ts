import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type Dispatch, type DOMAttributes, type RefObject, type SetStateAction,
} from 'react';
import {acceptWorkspaceDetail} from './attention-state';
import {
  mergeOlderTaskPageWithBridge, readLocal, saveReadingPosition,
  type PendingOlderTaskBridge, type TaskOlderState,
} from './chat-reading-helpers';
import type {ClockSample} from './execution-clock';
import {captureServerError, useI18n, type StoredUiError} from './i18n/index.ts';
import {
  adjacentMessageWindow, captureReadingAnchor, messageWindowRoute, tailWindow,
  type ChatWindow, type ReadingAnchor,
} from './message-window';
import {nativeReaderKey} from './native-reader';
import type {WorkspaceRefreshQueue} from './refresh';
import {observeFollowBottom} from './scroll-follow';
import {scrollElementToBottom} from './scroll-to-bottom';

interface JumpWindow {
  conversation?: {id: string};
  taskFilterId?: string | null;
  messageWindow?: string;
  messages?: {id: string}[];
}

export function isAcceptedJumpWindow(
  accepted: JumpWindow | null | undefined, page: Pick<JumpWindow, 'messageWindow'> | null | undefined,
  chatId: string, targetMessageId?: string,
) {
  if (!accepted || accepted.conversation?.id !== chatId) return false;
  if (accepted.taskFilterId) return false;
  if (page?.messageWindow && accepted.messageWindow !== page.messageWindow) return false;
  if (targetMessageId) {
    return Array.isArray(accepted.messages) && accepted.messages.some(m => m.id === targetMessageId);
  }
  return true;
}

interface ChatPage extends JumpWindow {
  messages: {id: string; position: number; role?: string}[];
  clockSample?: ClockSample;
  windowAnchor?: number;
  oldestCursor?: number | null;
  hasMore?: boolean;
  hasNewer?: boolean;
}

interface ScrollOptions {
  selected: string;
  selectedRef: RefObject<string>;
  chat?: {id: string; engine: string; profile: string; nativeId?: string; executionHostId?: string};
  detail: ChatPage | null;
  detailRef: RefObject<ChatPage | null>;
  effectiveDetail: ChatPage | null;
  setDetail: Dispatch<SetStateAction<ChatPage | null>>;
  setDetailError: (message: string) => void;
  setError: (error: StoredUiError) => void;
  contentReady: string;
  progressRows: unknown[];
  progressSummary: {chat: string; done?: boolean; failed?: boolean} | null;
  nativeHistoryState: {chat: string; done?: boolean; readerKey?: string; latestAnswerId?: string} | null;
  nativeReady: boolean;
  scroller: RefObject<HTMLDivElement | null>;
  scrollFollow: RefObject<boolean>;
  scrollAnchor: RefObject<(ReadingAnchor & {id: string}) | null>;
  historyWindow: RefObject<ChatWindow>;
  historyContext: unknown;
  setHistoryContext: (context: null) => void;
  savedHistoryView: 'messages' | 'progress' | null;
  setSavedHistoryView: (view: null) => void;
  focusEntry: unknown;
  setFocusEntry: (entry: null) => void;
  taskSelection: string;
  setTaskSelection: (task: string) => void;
  taskOlder: TaskOlderState | null;
  setTaskOlder: Dispatch<SetStateAction<TaskOlderState | null>>;
  taskHistoryEpochRef: RefObject<number>;
  pendingOlderBridgeRef: RefObject<PendingOlderTaskBridge | null>;
  setTailTransitionPending: (pending: boolean) => void;
  refreshQueue: RefObject<Pick<WorkspaceRefreshQueue, 'request'> | null>;
  refreshVersion: RefObject<number>;
  activeFetch: RefObject<AbortController | null>;
  retryRefresh: RefObject<{detail?: number}>;
  api: (url: string) => Promise<ChatPage>;
  dismissOverlayDrawerAfterNav: (focusFilterNotice: boolean) => void;
}

export function useMainScrollAndJump({
  selected, selectedRef, chat: c, detail, detailRef, effectiveDetail, setDetail, setDetailError, setError,
  contentReady, progressRows, progressSummary, nativeHistoryState, nativeReady,
  scroller, scrollFollow, scrollAnchor, historyWindow, historyContext, setHistoryContext,
  savedHistoryView, setSavedHistoryView, focusEntry, setFocusEntry, taskSelection, setTaskSelection,
  taskOlder, setTaskOlder, taskHistoryEpochRef, pendingOlderBridgeRef, setTailTransitionPending,
  refreshQueue, refreshVersion, activeFetch, retryRefresh, api, dismissOverlayDrawerAfterNav,
}: ScrollOptions) {
  const {t} = useI18n();
  const [pendingJump, setPendingJump] = useState<{chat: string; messageId: string} | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const readingRestore = useRef('');
  const scrollInputAt = useRef(0);
  const attachScroller = useCallback((box: HTMLDivElement | null) => {
    scroller.current = box;
    if (box) {
      const disconnect = observeFollowBottom(box, () => scrollFollow.current);
      return () => {
        disconnect();
        if (scroller.current === box) scroller.current = null;
      };
    }
  }, [scroller, scrollFollow]);

  function rememberReading() {
    saveReadingPosition(scroller.current, selectedRef.current, detail, taskSelection, readingRestore.current, scrollFollow.current);
  }
  useLayoutEffect(() => {
    const key = selected + ':' + taskSelection;
    const box = scroller.current;
    if (!box || !c || c.id !== selected || readingRestore.current === key) return;
    const saved = readLocal('aw-reading-' + key, readLocal('aw-reading-' + selected, {}));
    scrollFollow.current = saved.follow !== false;
    if (!scrollFollow.current) {
      const item = [...box.querySelectorAll<HTMLElement>('[data-message-id]')].find(
        e => e.dataset.messageId === saved.anchor && e.getClientRects().length && e.getBoundingClientRect().height > 0,
      );
      if (!item && saved.anchor?.startsWith('native:') && (nativeHistoryState?.chat !== c.id || !nativeHistoryState?.done)) return;
      // Progress and connection rows arrive independently of the message page.
      // Do not consume their saved anchor while that source is still loading.
      if (!item && saved.anchor && (progressSummary?.chat !== c.id || (!progressSummary.done && !progressSummary.failed))) return;
      box.scrollTop = item
        ? box.scrollTop +
          item.getBoundingClientRect().top -
          box.getBoundingClientRect().top -
          (saved.offset || 0)
        : saved.top || 0;
    } else box.scrollTop = box.scrollHeight;
    readingRestore.current = key;
  }, [selected, taskSelection, detail, nativeHistoryState, progressRows, progressSummary]);
  useEffect(() => {
    const save = () => rememberReading();
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [selected, taskSelection, detail]);

  async function moveHistory(direction: 'before' | 'after' | 'tail') {
    if (loadingHistory) return;
    const id = selectedRef.current;
    if (direction === 'before' && historyWindow.current.direction === 'task') {
      const taskId = historyWindow.current.taskId;
      const prior = taskOlder && taskOlder.chat === id && taskOlder.taskId === taskId ? taskOlder : null;
      const cursor = prior ? prior.oldestCursor : detail?.oldestCursor;
      const canLoadMore = prior ? prior.hasMore : detail?.hasMore;
      if (!cursor || !canLoadMore) return;
      const version = refreshVersion.current;
      const startEpoch = taskHistoryEpochRef.current;
      const bridge: PendingOlderTaskBridge | null = prior
        ? null
        : {chat: id, taskId, epoch: startEpoch, evicted: new Map(), attachments: {}, broken: false};
      if (bridge) pendingOlderBridgeRef.current = bridge;
      setLoadingHistory(true);
      try {
        const page = await api(messageWindowRoute(id, {direction: 'task', taskId, before: cursor}));
        if (
          selectedRef.current !== id ||
          version !== refreshVersion.current ||
          startEpoch !== taskHistoryEpochRef.current ||
          bridge?.broken
        ) return;
        if (scroller.current) scrollAnchor.current = {id, ...captureReadingAnchor(scroller.current)};
        else scrollAnchor.current = null;
        scrollFollow.current = false;
        setTaskOlder((old) =>
          mergeOlderTaskPageWithBridge(id, taskId, page, old, bridge, detailRef.current),
        );
      } catch (e) {
        if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
      } finally {
        if (bridge && pendingOlderBridgeRef.current === bridge) pendingOlderBridgeRef.current = null;
        if (selectedRef.current === id) setLoadingHistory(false);
      }
      return;
    }
    if ((direction === 'before' && !detail?.hasMore) || (direction === 'after' && !detail?.hasNewer)) return;
    const window = direction === 'tail' ? tailWindow() : adjacentMessageWindow(detail?.messages || [], direction);
    if (!window) return;
    const version = ++refreshVersion.current;
    activeFetch.current?.abort();
    clearTimeout(retryRefresh.current.detail);
    setLoadingHistory(true);
    try {
      const page = await api(messageWindowRoute(id, window));
      if (selectedRef.current !== id || version !== refreshVersion.current) return;
      // A refresh may have started while this navigation awaited its response.
      // Invalidate that old window before accepting the new one.
      refreshVersion.current++;
      activeFetch.current?.abort();
      scrollAnchor.current = scroller.current && direction !== 'tail'
        ? {id, ...captureReadingAnchor(scroller.current)} : null;
      historyWindow.current = window;
      scrollFollow.current = direction === 'tail';
      setDetail(current => acceptWorkspaceDetail(current, page, performance.now(), {navigation: true}));
      setDetailError('');
    } catch (e) {
      if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
    } finally {
      if (selectedRef.current === id) setLoadingHistory(false);
    }
  }

  const scrollChatToBottomActionRef = useRef<() => void>(() => {});
  scrollChatToBottomActionRef.current = () => {
    scrollInputAt.current = 0;
    scrollAnchor.current = null;
    scrollFollow.current = true;
    const canTailNav = !taskSelection && !historyContext && !savedHistoryView;
    if (canTailNav && detail?.hasNewer) {
      if (focusEntry) setFocusEntry(null);
      void moveHistory('tail');
      return;
    }
    if (canTailNav && !focusEntry && historyWindow.current.direction !== 'tail') {
      historyWindow.current = tailWindow();
      refreshQueue.current?.request({ detail: true });
    }
    scrollElementToBottom(scroller.current);
  };
  const scrollChatToBottom = useCallback(() => {
    scrollChatToBottomActionRef.current();
  }, []);

  function markScrollInput() {
    scrollInputAt.current = Date.now();
  }
  const scrollHandlers = {
    onWheel: markScrollInput,
    onPointerDown(event) {
      if (event.target === event.currentTarget) markScrollInput();
    },
    onTouchStart: markScrollInput,
    onKeyDown(event) {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) markScrollInput();
    },
    onScroll() {
      const box = scroller.current!;
      const bottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 2;
      const top = box.scrollTop <= 60;
      if (Date.now() - scrollInputAt.current < 1500) {
        scrollFollow.current = bottom && !detail?.hasNewer;
        // Only reaching the actual tail resumes follow. Adjacent pages overlap
        // so the visible boundary survives navigation.
        if (bottom && !taskSelection && !focusEntry && !historyContext && !savedHistoryView &&
            (detail?.hasNewer || historyWindow.current.direction !== 'tail')) {
          void moveHistory(detail?.hasNewer ? 'after' : 'tail');
          return;
        }
        if (top && effectiveDetail?.hasMore && !loadingHistory && !focusEntry && !historyContext && !savedHistoryView) {
          void moveHistory('before');
          return;
        }
      }
      if (!scrollFollow.current && historyWindow.current.direction === 'tail' && detail?.messages?.length) {
        const middle = detail.messages[Math.floor(detail.messages.length / 2)];
        historyWindow.current = {direction: 'around', anchor: middle.position};
      }
      rememberReading();
    },
  } satisfies DOMAttributes<HTMLDivElement>;

  function scrollToMessageId(messageId: string, smooth = true, focusTarget = false): boolean {
    const box = scroller.current;
    if (!box || !messageId) return false;
    const target = [
      ...box.querySelectorAll<HTMLElement>("[data-message-id]"),
    ].find((el) => el.dataset.messageId === messageId);
    if (!target) return false;
    scrollFollow.current = false;
    // This scroll is programmatic even immediately after a wheel or drag.
    scrollInputAt.current = 0;
    const top = box.scrollTop + target.getBoundingClientRect().top -
      box.getBoundingClientRect().top - box.clientTop - 16;
    box.scrollTo({top: Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight)), behavior: smooth ? 'smooth' : 'instant'});
    if (focusTarget) {
      if (target.tabIndex < 0) target.tabIndex = -1;
      target.focus({preventScroll: true});
    }
    target.classList.remove("history-jump", "message-jump-highlight");
    void target.offsetWidth;
    target.classList.add("history-jump", "message-jump-highlight");
    setTimeout(() => target.classList.remove("history-jump", "message-jump-highlight"), 2500);
    return true;
  }

  // Message and task jumps must switch the filter and accepted page together.
  function commitJump(id: string, window: ChatWindow, accepted: ChatPage, messageId: string) {
    refreshVersion.current++;
    taskHistoryEpochRef.current++;
    pendingOlderBridgeRef.current = null;
    activeFetch.current?.abort();
    historyWindow.current = window;
    scrollFollow.current = false;
    scrollAnchor.current = null;
    readingRestore.current = id + ':';
    setTailTransitionPending(false);
    setTaskSelection('');
    setTaskOlder(null);
    setFocusEntry(null);
    setHistoryContext(null);
    setSavedHistoryView(null);
    setDetail(accepted);
    setDetailError('');
    dismissOverlayDrawerAfterNav(false);
    if (messageId) setPendingJump({chat: id, messageId});
  }

  async function jumpToMessage(messageId: string) {
    const id = selectedRef.current;
    if (!id || !messageId) return;
    if (!taskSelection && !detailRef.current?.taskFilterId && historyWindow.current.direction !== 'task' && scrollToMessageId(messageId, true, true)) {
      dismissOverlayDrawerAfterNav(false);
      return;
    }
    const version = ++refreshVersion.current;
    activeFetch.current?.abort();
    clearTimeout(retryRefresh.current.detail);
    setLoadingHistory(true);
    try {
      const route = messageWindowRoute(id, {direction: 'around', anchorId: messageId});
      let page = await api(route);
      if (selectedRef.current !== id || version !== refreshVersion.current) return;
      let accepted = acceptWorkspaceDetail(detailRef.current, page, performance.now(), {navigation: true});
      if (!isAcceptedJumpWindow(accepted, page, id, messageId)) {
        page = await api(route);
        if (selectedRef.current !== id || version !== refreshVersion.current) return;
        accepted = acceptWorkspaceDetail(detailRef.current, page, performance.now(), {navigation: true});
      }
      if (!isAcceptedJumpWindow(accepted, page, id, messageId)) {
        throw Error(t('main.reconcileChatFailed'));
      }
      commitJump(id, page.windowAnchor ? {direction: 'around', anchor: page.windowAnchor}
        : {direction: 'around', anchorId: messageId}, accepted, messageId);
    } catch (e) {
      if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
    } finally {
      if (selectedRef.current === id) setLoadingHistory(false);
    }
  }

  useEffect(() => {
    if (!pendingJump) return;
    if (pendingJump.chat !== selected) {
      setPendingJump(null);
      return;
    }
    if (!c || !scroller.current || taskSelection) return;
    if (scrollToMessageId(pendingJump.messageId, true, true)) {
      setPendingJump(null);
    }
  }, [pendingJump, selected, c, effectiveDetail, taskSelection, contentReady]);
  useEffect(() => {
    if (!pendingJump) return;
    const timer = window.setTimeout(() => setPendingJump(null), 5000);
    return () => window.clearTimeout(timer);
  }, [pendingJump]);

  function jump(kind: string) {
    const nativeAnswer = kind === 'result' && nativeReady && nativeHistoryState?.readerKey === nativeReaderKey(c)
      ? nativeHistoryState?.latestAnswerId : undefined;
    const role = kind === 'task' ? 'user' : 'assistant';
    const message = detail?.messages.findLast(m => m.role === role);
    const target = nativeAnswer || message?.id;
    if (target) scrollToMessageId(target, false);
  }

  return {
    attachScroller, scrollHandlers, scrollInputAt, readingRestore, rememberReading, moveHistory,
    loadingHistory, setLoadingHistory, setPendingJump, scrollChatToBottom, scrollToMessageId,
    isAcceptedJumpWindow, commitJump, jumpToMessage, jump,
  };
}
