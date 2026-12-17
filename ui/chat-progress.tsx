import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChatMarkdown } from "./chat-markdown";
import {
  isProgressVersionCovered,
  mergeProgress,
  mergeProgressVersion,
  needsProgressPage,
  ProgressHeadScheduler,
  shouldPollProgress,
  validProgressVersion,
  type ProgressVersion,
} from './progress-state';
import type { ProgressPrefetch } from './navigation-progress';
import {browserStorage} from './local-store';
import {progressHeading} from './progress-presentation';
import {serviceAuthorLabel} from './message-author';
import {progressRequestTurn} from '../src/public-progress';
import {useI18n, translateProgressEventI18n, translateServerError, translateServerKey} from './i18n/index.ts';

export const ProgressTime = React.memo(function ProgressTime({ value }: { value: string }) {
  const { fmt, t } = useI18n();
  const full = fmt.dateTime(value, 'dateTimeSeconds', t('common.dateUnknown'));
  const compact = fmt.dateTime(value, 'monthDayTime', t('common.dateUnknown'));
  return (
    <time dateTime={value} title={full} dir="ltr">
      {compact}
    </time>
  );
});

export const ChatProgress = React.memo(function ChatProgress({
  chatId,
  api,
  revision,
  signal = 0,
  onSummary,
  context = { messages: {}, tasks: [] },
  visible = true,
  live = false,
  onEntries,
  timelineFrom,
  initialPage,
  focusRequest,
}: any) {
  const { locale, fmt, t: tI18n } = useI18n();
  const [entries, setEntries] = useState<any[]>([]),
    [rawError, setRawError] = useState<unknown>(null),
    [warning, setWarning] = useState(""),
    [cursor, setCursor] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [ready, setReady] = useState(false);
  const error = React.useMemo(() => {
    if (!rawError) return "";
    if (rawError === "abort") return tI18n('progress.delayed');
    return translateServerError(rawError, 'progress', locale, typeof (rawError as any)?.message === 'string' ? (rawError as any).message : '');
  }, [rawError, locale, tI18n]);
  const [following, setFollowing] = useState(true),
    [unread, setUnread] = useState(0),
    [task, setTask] = useState("all");
  const [helpOpen,setHelpOpen]=useState(false);
  const [dismissedWarning,setDismissedWarning]=useState(()=>browserStorage.getItem('aw-progress-warning-'+chatId) || '');
  const [dismissedErrors,setDismissedErrors]=useState<string[]>(()=>{
    try { return JSON.parse(browserStorage.getItem('aw-progress-errors-'+chatId) || '[]'); } catch { return []; }
  });
  const dismissError = (entryId: string) => {
    setDismissedErrors(prev => {
      const next = prev.includes(entryId) ? prev : [...prev, entryId];
      browserStorage.setItem('aw-progress-errors-'+chatId, JSON.stringify(next));
      return next;
    });
  };
  const restoreDismissedErrors = () => {
    setDismissedErrors([]);
    browserStorage.removeItem('aw-progress-errors-'+chatId);
  };
  const shownWarning = warning;
  const inputAt = useRef(0),
    known = useRef(new Set<string>()),
    reading = useRef<{ id: string; offset: number } | null>(null);
  const olderPage = useRef(false);
  const taskFor = (entry: any) => progressRequestTurn(entry, context);
  const filteredTask=task==='latest' ? context.tasks?.at(-1)?.id : task;
  const dismissedErrorSet = React.useMemo(() => new Set(dismissedErrors), [dismissedErrors]);
  const shown = (task === "all" ? entries : entries.filter((e) => taskFor(e) === filteredTask))
    .filter((e) => !(e.kind === "error" && dismissedErrorSet.has(e.id)));
  const viewport = useRef<HTMLDivElement>(null),
    follow = useRef(true),
    anchor = useRef<{ height: number; top: number } | null>(null);
  const request = useRef<(older?: string, durable?: boolean) => void>(() => {}),
    currentCursor = useRef(cursor);
  const focusedRequest = useRef<number | undefined>(undefined);
  const confirmedVersionRef = useRef<{ chatId: string; version: ProgressVersion | null }>({
    chatId: '',
    version: null,
  });
  const wantedVersionRef = useRef<{ chatId: string; version: ProgressVersion | null }>({
    chatId: '',
    version: null,
  });
  const pendingSignalRef = useRef(false);
  const confirmedBindingRef = useRef('');
  const prevRevision = useRef<{ chatId: string; revision: any; signal: number }>({
    chatId: '',
    revision: undefined,
    signal: 0,
  });
  const prevPoll = useRef<{ chatId: string; active: boolean }>({ chatId: '', active: false });
  currentCursor.current = cursor;
  useEffect(() => {
    const controller = new AbortController();
    confirmedVersionRef.current = { chatId, version: null };
    wantedVersionRef.current = { chatId, version: null };
    pendingSignalRef.current = false;
    confirmedBindingRef.current = '';
    let loading = false,
      source = "",
      paged = false,
      nativeAvailable: boolean | undefined;
    let prefetched: ProgressPrefetch | undefined = initialPage?.chatId === chatId ? initialPage : undefined;
    let scheduler: ProgressHeadScheduler;
    const executeFetch = async (older?: string) => {
      if (
        loading ||
        document.visibilityState !== 'visible' ||
        controller.signal.aborted
      )
        return;
      loading = true;
      if (older) scheduler.setExternalBusy(true);
      else pendingSignalRef.current = false;
      setBusy(true);
      const attempt = new AbortController(),
        abort = () => attempt.abort();
      controller.signal.addEventListener("abort", abort, { once: true });
      const timeout = window.setTimeout(() => attempt.abort(), 15000);
      let reloadFirstPage = false;
      try {
        const first = !older ? prefetched : undefined;
        prefetched = undefined;
        const initial = first ? await first.result : undefined;
        if (initial?.error) throw initial.error;
        const data = first ? initial!.data : await api(
          "/conversations/" +
            chatId +
            "/progress" +
            (older ? "?cursor=" + encodeURIComponent(older) : ""),
          { signal: attempt.signal },
        );
        if (controller.signal.aborted) return;
        const reset = !!source && data.source !== source;
        const recovered =
          !older && nativeAvailable === false && data.nativeAvailable === true;
        if (!older) {
          nativeAvailable = data.nativeAvailable;
          if (validProgressVersion(data.progressVersion)) {
            confirmedVersionRef.current = {
              chatId,
              version: mergeProgressVersion(
                confirmedVersionRef.current.chatId === chatId ? confirmedVersionRef.current.version : null,
                data.progressVersion,
              ),
            };
          }
          if (
            !pendingSignalRef.current &&
            wantedVersionRef.current.chatId === chatId &&
            wantedVersionRef.current.version &&
            isProgressVersionCovered(confirmedVersionRef.current.version, wantedVersionRef.current.version)
          ) {
            scheduler.clearPending();
          }
        }
        if (reset || recovered) paged = false;
        source = data.source;
        olderPage.current = !!older;
        if (reset) {
          known.current.clear();
          setUnread(0);
        }
        if (older && viewport.current)
          anchor.current = {
            height: viewport.current.scrollHeight,
            top: viewport.current.scrollTop,
          };
        setEntries(previous => mergeProgress(previous, data.entries, reset));
        if (older) paged = true;
        if (reset || older || !paged) setCursor(data.cursor);
        setWarning(data.warning || "");
        setRawError(null);
        setReady(true);
      } catch (e: any) {
        if (!controller.signal.aborted) {
          if (
            older &&
            (e.code === "INVALID_PROGRESS_CURSOR" ||
              e.errorKey === "progress.INVALID_PROGRESS_CURSOR" ||
              /invalid progress cursor/i.test(String(e.message || "")))
          ) {
            // A deployment can invalidate an already paged projection. Stop
            // automatic retries of that cursor and fetch a fresh head once.
            currentCursor.current = null;
            setCursor(null);
            paged = false;
            scheduler.resetThrottle();
            setRawError(null);
            reloadFirstPage = true;
          } else setRawError(e?.name === "AbortError" ? "abort" : e);
        }
      } finally {
        loading = false;
        clearTimeout(timeout);
        controller.signal.removeEventListener("abort", abort);
        if (!controller.signal.aborted) setBusy(false);
        if (older) scheduler.setExternalBusy(false);
        if (reloadFirstPage && !controller.signal.aborted) scheduler.request(true);
      }
    };
    scheduler = new ProgressHeadScheduler(() => executeFetch());
    const onVisible = () => {
      if (document.visibilityState === "visible") scheduler.onVisible();
    };
    document.addEventListener("visibilitychange", onVisible);
    request.current = (older, durable = false) => {
      if (older) void executeFetch(older);
      else scheduler.request(durable);
    };
    scheduler.request(false);
    return () => {
      controller.abort();
      scheduler.dispose();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [chatId, api, initialPage]);
  useEffect(() => {
    const active = shouldPollProgress(visible, live);
    const prev = prevPoll.current;
    prevPoll.current = { chatId, active };
    if (!active) return;
    const tick = () => {
      if (document.visibilityState === "visible") request.current(undefined, false);
    };
    if (prev.chatId === chatId && !prev.active) {
      request.current(undefined, true);
    }
    const timer = window.setInterval(tick, 3000);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("online", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("online", tick);
    };
  }, [chatId, visible, live]);
  useEffect(() => {
    const prev = prevRevision.current;
    prevRevision.current = { chatId, revision, signal };
    const binding = revision?.conversation
      ? JSON.stringify([
          revision.conversation.engine || '',
          revision.conversation.profile || '',
          revision.conversation.nativeId || '',
        ])
      : '';
    const detailVersion = validProgressVersion(revision?.progressVersion) ? revision.progressVersion : null;
    if (detailVersion) {
      wantedVersionRef.current = {
        chatId,
        version: mergeProgressVersion(
          wantedVersionRef.current.chatId === chatId ? wantedVersionRef.current.version : null,
          detailVersion,
        ),
      };
    }
    if (prev.chatId !== chatId) {
      confirmedBindingRef.current = binding;
      return;
    }
    const signalChanged = prev.signal !== signal;
    const bindingChanged = !!binding && !!confirmedBindingRef.current && binding !== confirmedBindingRef.current;
    if (binding) confirmedBindingRef.current = binding;
    if (signalChanged) {
      pendingSignalRef.current = true;
      request.current(undefined, true);
      return;
    }
    if (prev.revision !== revision) {
      // 111-V2-P2-01: Skip a redundant /progress fetch when an earlier SSE-triggered or
      // initial head fetch already confirmed a version >= detail.progressVersion.
      const confirmed = confirmedVersionRef.current.chatId === chatId ? confirmedVersionRef.current.version : null;
      if (!bindingChanged && detailVersion && isProgressVersionCovered(confirmed, detailVersion)) {
        return;
      }
      request.current(undefined, true);
    }
  }, [chatId, revision, signal]);
  useEffect(() => {
    onEntries?.(entries);
  }, [entries, onEntries]);
  useEffect(() => {
    if (!busy && needsProgressPage(entries, cursor, timelineFrom)) {
      const timer = setTimeout(() => request.current(cursor!), 100);
      return () => clearTimeout(timer);
    }
  }, [cursor, busy, timelineFrom, entries]);
  useEffect(() => {
    onSummary?.({
      chat: chatId,
      latest: entries.at(-1),
      error: error || shownWarning,
      count: entries.length,
      ready,
      done: ready && !needsProgressPage(entries, cursor, timelineFrom),
      failed: !!error,
    });
  }, [entries, error, shownWarning, chatId, onSummary, ready, cursor, timelineFrom]);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    if (anchor.current) {
      node.scrollTop =
        anchor.current.top + node.scrollHeight - anchor.current.height;
      anchor.current = null;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
    const added = olderPage.current
      ? 0
      : entries.filter((e) => !known.current.has(e.id)).length;
    if (known.current.size && !follow.current) setUnread((n) => n + added);
    known.current = new Set(entries.map((e) => e.id));
  }, [entries, task]);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!visible || !node) return;
    const maintain = () => {
      if (!node.clientHeight) return;
      inputAt.current = 0; // Resize-induced scrolling is not a request to stop following.
      if (follow.current) node.scrollTop = node.scrollHeight;
      else if (reading.current) {
        const item = [
          ...node.querySelectorAll<HTMLElement>("[data-progress-id]"),
        ].find((e) => e.dataset.progressId === reading.current!.id);
        if (item)
          node.scrollTop +=
            item.getBoundingClientRect().top -
            node.getBoundingClientRect().top -
            reading.current.offset;
      }
    };
    const observer = new ResizeObserver(maintain);
    observer.observe(node);
    const content = node.firstElementChild;
    if (content) observer.observe(content);
    maintain();
    return () => observer.disconnect();
  }, [visible, task]);
  useLayoutEffect(() => {
    if (!visible || !focusRequest || focusedRequest.current===focusRequest.revision) return;
    follow.current=false;
    setFollowing(false);
    setUnread(0);
    // A collapsed chat link must remain useful even after selecting another
    // request in this pane. Its record is already loaded before it can fold.
    if (task!=='all') {setTask('all');return;}
    const node=viewport.current;
    const item=node && [...node.querySelectorAll<HTMLElement>('[data-progress-id]')].find(e=>e.dataset.progressId===focusRequest.id);
    if (!node || !item || !node.clientHeight) return;
    inputAt.current=0;
    node.scrollTop+=item.getBoundingClientRect().top-node.getBoundingClientRect().top-8;
    reading.current={id:focusRequest.id,offset:item.getBoundingClientRect().top-node.getBoundingClientRect().top};
    focusedRequest.current=focusRequest.revision;
  }, [focusRequest,visible,task,entries]);
  function toLatest() {
    setTask("all");
    follow.current = true;
    setFollowing(true);
    setUnread(0);
    reading.current = null;
    if (viewport.current)
      viewport.current.scrollTop = viewport.current.scrollHeight;
  }
  const renderedEntries = React.useMemo(() => !visible ? null : shown.map((e, i) => (
            <React.Fragment key={e.id}>
              {task === "all" &&
                taskFor(e) &&
                taskFor(shown[i - 1] || {}) !== taskFor(e) && (
                  <h3 className="progress-group">
                    {context.tasks.find((t: any) => t.id === taskFor(e))
                      ?.title ||
                      fmt.dateTime(
                        context.tasks.find((t: any) => t.id === taskFor(e))
                          ?.createdAt || e.createdAt,
                        'dateTime',
                      )}
                  </h3>
                )}
              <article
                className={
                  "progress-entry" + (e.kind === "error" ? " alert" : "")
                }
                key={e.id}
                data-progress-id={e.id}
              >
                {(e.authorKind === 'child' || context.messages[e.id]?.kind === "child") ? (
                  <div className="progress-entry-meta">
                    <ProgressTime value={e.createdAt} />
                    <strong className="progress-entry-author">{e.authorPath || context.messages[e.id]?.author || tI18n('common.assistant')}{e.status==='completed' ? tI18n('progress.resultSuffix') : ''}</strong>
                  </div>
                ) : e.role === 'system' && (e.sender || e.originCode || e.factCode) ? (
                  <div className="progress-entry-meta">
                    <ProgressTime value={e.createdAt} />
                    <strong className="progress-entry-author">
                      {serviceAuthorLabel(
                        {role: e.role, sender: e.sender, text: e.text || '', originCode: e.originCode || e.factCode},
                        tI18n,
                      ) || e.sender}
                      {e.purpose === 'workspace_result' ? tI18n('progress.resultSuffix') : ''}
                    </strong>
                  </div>
                ) : (
                  <div className="progress-entry-meta" style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:'6px'}}>
                    <ProgressTime value={e.createdAt} />
                    {e.kind === "error" && (
                      <button
                        type="button"
                        className="icon"
                        aria-label={tI18n('progress.hideArchiveErrorAria')}
                        title={tI18n('progress.hideArchiveErrorTitle')}
                        style={{width:'20px',height:'20px',minHeight:'20px',padding:0,opacity:0.7}}
                        onClick={() => dismissError(e.id)}
                      >
                        ×
                      </button>
                    )}
                  </div>
                )}
                <div>
                  {(() => {
                    const localizedBody = e.i18n ? translateProgressEventI18n(e.i18n, locale) : null;
                    const localizedTitle = e.i18n?.titleKey
                      ? translateProgressEventI18n({key: e.i18n.titleKey, params: e.i18n.titleParams}, locale)
                      : (localizedBody && e.i18n?.key === 'progress.RUN_CONFLICT'
                          ? translateServerKey('progress.runTitle', undefined, locale)
                          : null);
                    let renderedText = localizedBody || e.text;
                    const conflictRepeats = Number.isSafeInteger(e.repeats) && e.repeats >= 0
                      ? e.repeats
                      : (Number.isSafeInteger(e.runConflict?.repeats) && e.runConflict.repeats >= 0 ? e.runConflict.repeats : null);
                    const conflictLastAt = e.lastAt || e.runConflict?.lastAt;
                    if (localizedBody && e.i18n?.key === 'progress.RUN_CONFLICT' && conflictRepeats !== null) {
                      const repeatPart = translateServerKey('progress.repeats', {count: conflictRepeats}, locale);
                      const lastFormatted = conflictLastAt ? fmt.dateTime(conflictLastAt, 'dateTimeSeconds', '') : '';
                      const lastPart = lastFormatted ? `${translateServerKey('progress.lastAttempt', undefined, locale)}: ${lastFormatted}` : '';
                      const diagPart = translateServerKey('progress.diagnostics', undefined, locale);
                      renderedText = [localizedBody, [repeatPart, lastPart].filter(Boolean).join(' · '), diagPart].filter(Boolean).join('\n');
                    }
                    const heading = progressHeading(localizedTitle || e.title, renderedText);
                    return <>
                      {heading && <strong>{heading}</strong>}
                      <ChatMarkdown text={renderedText} />
                    </>;
                  })()}
                  {e.truncated && <p className="muted">{tI18n('progress.truncatedPrefix')} <a href={e.fullText} download>{tI18n('progress.downloadFullText')}</a></p>}
                </div>
              </article>
            </React.Fragment>
          )), [visible, entries, task, context, dismissedErrorSet, fmt, locale, tI18n]);
  const taskOptions = React.useMemo(() => [...(context.tasks || [])].reverse().map((t: any) => {
    return <option key={t.id} value={t.id}>
      {fmt.dateTime(t.createdAt, 'monthDayTime', '')}{' '}
      · {String(t.title || tI18n('progress.workProgress')).slice(0,90)}
    </option>;
  }), [context.tasks, fmt, tI18n]);
  return (
    <section className="chat-progress" aria-label={tI18n('progress.panelAria')}>
      <div className="progress-toolbar">
      {!!context.tasks?.length ? (
        <label>
          <select
            aria-label={tI18n('progress.requestFilterAria')}
            title={tI18n('progress.requestFilterTitle')}
            value={task}
            onChange={(e) => {
              setTask(e.target.value);
              follow.current = true;
              setFollowing(true);
              setUnread(0);
            }}
          >
            <option value="all">{tI18n('progress.allRequests')}</option>
            <option value="latest">{tI18n('progress.latestRequest')}</option>
            {taskOptions}
          </select>
        </label>
      ) : <span className="muted">{tI18n('progress.latestActions')}</span>}
      <button aria-label={tI18n('progress.aboutAria')} aria-expanded={helpOpen} onClick={()=>setHelpOpen(v=>!v)} title={shownWarning?tI18n('progress.aboutTitleSources'):tI18n('progress.aboutTitleUsage')}>ⓘ</button>
      </div>
      {helpOpen && <div className="progress-help">
        <p>{tI18n('progress.aboutLine1')}</p>
        <p>{tI18n('progress.aboutLine2')}</p>
        {shownWarning && dismissedWarning===shownWarning && <details><summary>{tI18n('progress.hiddenSourceNotice')}</summary><p>{shownWarning}</p><button onClick={()=>{setDismissedWarning('');browserStorage.removeItem('aw-progress-warning-'+chatId);}}>{tI18n('progress.showNoticeAgain')}</button></details>}
        {dismissedErrors.length > 0 && <p>{tI18n('progress.dismissedErrorsCount', {count: fmt.number(dismissedErrors.length)})} <button type="button" onClick={restoreDismissedErrors}>{tI18n('progress.restoreErrors')}</button></p>}
      </div>}
      {error && (
        <p className="alert" role="alert">
          {error} <button onClick={() => request.current()}>{tI18n('common.retry')}</button>
        </p>
      )}
      {shownWarning && dismissedWarning!==shownWarning && <div className="progress-source-note">
        <details><summary>{tI18n('progress.partialSourceSummary')}</summary><p>{shownWarning}</p></details>
        <button aria-label={tI18n('progress.hideSourceNoticeAria')} title={tI18n('progress.hideSourceNoticeTitle')} onClick={()=>{setDismissedWarning(shownWarning);browserStorage.setItem('aw-progress-warning-'+chatId,shownWarning);}}>×</button>
      </div>}
      <div
        ref={viewport}
        className="progress-scroll"
        tabIndex={0}
        onWheel={() => {
          inputAt.current = Date.now();
        }}
        onTouchStart={() => {
          inputAt.current = Date.now();
        }}
        onPointerDown={() => {
          inputAt.current = Date.now();
        }}
        onKeyDown={(e) => {
          if (
            [
              "ArrowUp",
              "ArrowDown",
              "PageUp",
              "PageDown",
              "Home",
              "End",
              " ",
            ].includes(e.key)
          )
            inputAt.current = Date.now();
        }}
        onScroll={(e) => {
          const n = e.currentTarget;
          if (Date.now() - inputAt.current > 1500) return;
          follow.current = n.scrollHeight - n.scrollTop - n.clientHeight < 40;
          setFollowing(follow.current);
          if (follow.current) {
            setUnread(0);
            reading.current = null;
          } else {
            const item = [
              ...n.querySelectorAll<HTMLElement>("[data-progress-id]"),
            ].find(
              (el) =>
                el.getBoundingClientRect().bottom >
                n.getBoundingClientRect().top,
            );
            if (item)
              reading.current = {
                id: item.dataset.progressId!,
                offset:
                  item.getBoundingClientRect().top -
                  n.getBoundingClientRect().top,
              };
          }
        }}
      >
        <div className="progress-content">
          {cursor && (
            <button
              className="older-progress"
              disabled={busy}
              onClick={() => request.current(currentCursor.current!)}
            >
              {tI18n('progress.loadEarlier')}
            </button>
          )}
          {renderedEntries}
          {!entries.length && (
            <p className="muted">
              {ready
                ? tI18n('progress.emptyReady')
                : tI18n('progress.loading')}
            </p>
          )}
          {entries.length > 0 && !shown.length && (
            <p className="muted">
              {tI18n('progress.emptyForFilter')}
            </p>
          )}
        </div>
      </div>
      {!following && (
        <button className="progress-latest" onClick={toLatest}>
          {unread ? tI18n('progress.toLatestNew', {count: fmt.number(unread)}) : tI18n('progress.toLatest')} ↓
        </button>
      )}
    </section>
  );
});
