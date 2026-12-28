import {useCallback, useEffect, useEffectEvent, useMemo, useRef, useState} from 'react';
import {translateServerError, useI18n} from './i18n/index.ts';
import type {ProgressPrefetch} from './navigation-progress';
import {
  isProgressVersionCovered, mergeProgress, mergeProgressVersion, needsProgressPage,
  ProgressHeadScheduler, shouldPollProgress, validProgressVersion, type ProgressVersion,
} from './progress-state';

export interface ProgressFeedState {
  entries: any[];
  cursor: string | null;
  busy: boolean;
  ready: boolean;
  error: string;
  warning: string;
  loadEarlier: () => void;
  refresh: () => void;
}

type ProgressSummary = {
  chat: string;
  latest: any;
  error: string;
  count: number;
  ready: boolean;
  done: boolean;
  failed: boolean;
};

type FeedOptions = {
  chatId: string;
  api: (url: string, init?: RequestInit) => Promise<any>;
  revision?: any;
  signal?: number;
  live?: boolean;
  visible?: boolean;
  timelineFrom?: string;
  initialPage?: ProgressPrefetch | null;
  onEntries?: (entries: any[]) => void;
  onSummary?: (summary: ProgressSummary) => void;
};

type FeedRequests = {
  head: (durable: boolean) => void;
  earlier: () => void;
  update: (revision: any, signal: number, polling: boolean) => void;
};

function emptyFeed(chatId: string) {
  return {
    chatId, entries: [] as any[], ready: false, busy: false, cursor: null as string | null,
    warning: '', rawError: null as unknown,
  };
}

function invalidCursor(error: any) {
  return error?.code === 'INVALID_PROGRESS_CURSOR' || error?.errorKey === 'progress.INVALID_PROGRESS_CURSOR' ||
    /invalid progress cursor/i.test(String(error?.message || ''));
}

// The chat owns one feed. Opening the log only changes polling and presentation.
export function useProgressFeed({
  chatId, api, revision, signal = 0, visible = false, live = false, timelineFrom, initialPage, onEntries, onSummary,
}: FeedOptions): ProgressFeedState {
  const {locale, t} = useI18n();
  const initial = useMemo(() => emptyFeed(chatId), [chatId]);
  const [snapshot, setSnapshot] = useState(initial);
  const {entries, ready, busy, cursor, warning, rawError} = snapshot.chatId === chatId ? snapshot : initial;
  const error = !rawError ? '' : (rawError as Error).name === 'AbortError' ? t('progress.delayed')
    : translateServerError(rawError, 'progress', locale) || t('progress.delayed');
  const requests = useRef<FeedRequests | null>(null);
  const polling = shouldPollProgress(visible, live);
  const loadEarlier = useCallback(() => requests.current?.earlier(), []);
  const refresh = useCallback(() => requests.current?.head(true), []);

  useEffect(() => {
    setSnapshot(initial);
    if (!chatId) return;
    const controller = new AbortController();
    let prefetch = initialPage?.chatId === chatId ? initialPage : null;
    let loading = false, paged = false, source = '';
    let nativeAvailable: boolean | undefined;
    let nextCursor: string | null = null;
    let invalidatedCursor: string | undefined;
    let confirmed: ProgressVersion | null = null, wanted: ProgressVersion | null = null;
    let pendingSignal = false;
    let previous: {revision: any; signal: number; polling: boolean; binding: string} | undefined;
    const scheduler = new ProgressHeadScheduler(() => fetchPage());

    async function fetchPage(older?: string) {
      if (loading || document.visibilityState !== 'visible' || controller.signal.aborted) return;
      loading = true;
      if (older) scheduler.setExternalBusy(true);
      else pendingSignal = false;
      setSnapshot(prev => ({...prev, busy: true}));
      const attempt = new AbortController();
      const timeout = window.setTimeout(() => attempt.abort(), 15000);
      try {
        const first = older ? null : prefetch;
        prefetch = null;
        const result = first ? await first.result : null;
        if (result?.error) throw result.error;
        const data = result ? result.data : await api(
          '/conversations/' + encodeURIComponent(chatId) + '/progress' + (older ? '?cursor=' + encodeURIComponent(older) : ''),
          {signal: AbortSignal.any([controller.signal, attempt.signal])},
        );
        if (controller.signal.aborted) return;
        if (!Array.isArray(data?.entries)) throw new Error(t('progress.delayed'));
        const reset = !!source && data.source !== source;
        const recovered = !older && nativeAvailable === false && data.nativeAvailable === true;
        if (reset || recovered) paged = false;
        source = data.source;
        if (!older) {
          nativeAvailable = data.nativeAvailable;
          if (validProgressVersion(data.progressVersion)) {
            confirmed = mergeProgressVersion(confirmed, data.progressVersion);
            if (!pendingSignal && isProgressVersionCovered(confirmed, wanted)) scheduler.clearPending();
          }
          if (first && wanted && !isProgressVersionCovered(confirmed, wanted)) {
            scheduler.resetThrottle();
            scheduler.request(true);
          }
        }
        // A head poll must not rewind the oldest page the user has loaded.
        if (older || !paged) {
          // A stale head can repeat the rejected cursor. Do not auto-page it in a loop.
          nextCursor = data.cursor && data.cursor !== invalidatedCursor ? data.cursor : null;
          if (nextCursor) invalidatedCursor = undefined;
        }
        if (older) paged = true;
        const pageCursor = nextCursor;
        setSnapshot(prev => ({
          ...prev, entries: mergeProgress(prev.entries, data.entries, reset), ready: true,
          cursor: pageCursor, warning: data.warning || '', rawError: null,
        }));
      } catch (reason) {
        if (controller.signal.aborted) return;
        if (older && invalidCursor(reason)) {
          // Queue the recovery before releasing the scheduler so a simultaneous signal coalesces.
          invalidatedCursor = older;
          nextCursor = null;
          paged = false;
          setSnapshot(prev => ({...prev, cursor: null, rawError: null}));
          scheduler.resetThrottle();
          scheduler.request(true);
        } else setSnapshot(prev => ({...prev, rawError: reason}));
      } finally {
        window.clearTimeout(timeout);
        loading = false;
        if (!controller.signal.aborted) setSnapshot(prev => ({...prev, busy: false}));
        if (older) scheduler.setExternalBusy(false);
      }
    }

    requests.current = {
      head: durable => scheduler.request(durable),
      earlier: () => {if (nextCursor) void fetchPage(nextCursor);},
      update(detail, nextSignal, active) {
        const conversation = detail?.conversation;
        const binding = conversation
          ? JSON.stringify([conversation.engine || '', conversation.profile || '', conversation.nativeId || ''])
          : previous?.binding || '';
        const version = validProgressVersion(detail?.progressVersion) ? detail.progressVersion : null;
        wanted = mergeProgressVersion(wanted, version);
        const prev = previous;
        previous = {revision: detail, signal: nextSignal, polling: active, binding};
        if (!prev) {
          if (confirmed && version && !isProgressVersionCovered(confirmed, version)) {
            scheduler.resetThrottle();
            scheduler.request(true);
          }
          return;
        }
        // A new signal or session cannot be acknowledged by an older in-flight response.
        if (prev.signal !== nextSignal || (prev.binding && binding !== prev.binding) || (active && !prev.polling)) {
          pendingSignal = true;
          scheduler.request(true);
        } else if (prev.revision !== detail && !isProgressVersionCovered(confirmed, version)) {
          if (!version) pendingSignal = true;
          scheduler.request(true);
        }
      },
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') scheduler.onVisible();
    };
    document.addEventListener('visibilitychange', onVisible);
    scheduler.request(true);
    return () => {
      controller.abort();
      scheduler.dispose();
      requests.current = null;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [chatId, api, initialPage, initial]);

  useEffect(() => {
    requests.current?.update(revision, signal, polling);
  }, [chatId, api, initialPage, revision, signal, polling]);

  useEffect(() => {
    if (!chatId || !polling) return;
    const tick = () => {
      if (document.visibilityState === 'visible') requests.current?.head(false);
    };
    const timer = window.setInterval(tick, 3000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('online', tick);
    };
  }, [chatId, polling]);

  const needsEarlier = useMemo(() => needsProgressPage(entries, cursor, timelineFrom), [entries, cursor, timelineFrom]);
  useEffect(() => {
    if (!needsEarlier || busy || error) return;
    const timer = window.setTimeout(loadEarlier, 100);
    const resume = () => {
      if (document.visibilityState === 'visible') loadEarlier();
    };
    document.addEventListener('visibilitychange', resume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [needsEarlier, busy, error, cursor, entries, loadEarlier]);

  const publishRows = useEffectEvent(() => onEntries?.(entries));
  const publishSummary = useEffectEvent(() => onSummary?.({
    chat: chatId, latest: entries.at(-1), error: error || warning, count: entries.length,
    ready, done: ready && !needsEarlier, failed: !!error,
  }));
  useEffect(() => {publishRows();}, [chatId, entries]);
  useEffect(() => {publishSummary();}, [chatId, entries, error, warning, ready, needsEarlier]);

  return {entries, cursor, ready, busy, error, warning, loadEarlier, refresh};
}
