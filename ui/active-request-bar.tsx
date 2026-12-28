import React, {useEffect, useId, useMemo, useRef, useState} from 'react';
import {laneActivity} from './activity-state';
import {observeActivityIntersection} from './activity-intersection';
import {deliveryLabel} from './delivery';
import {ExecutionClock, executionDispatchedStart, executionStart} from './execution-clock';
import {captureServerError, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';
import {
  canCancelPendingWork, createPendingCancelController, pendingDeliverySnapshot,
  type PendingCancelController, type PendingCancelState,
} from './pending-delivery-state';
import {readPendingInputs} from './pending-read';
import {useExecutionClock} from './use-execution-clock';
import {COMPOSER_RESIZED_EVENT} from './viewport';
import {elapsedClock, workElapsedState} from './work-elapsed-state';
import './activity-indicator.css';
import './active-request-bar.css';

export interface ActiveOwnerRequestInfo {
  messageId: string;
  text?: string;
  startedAt?: string | number | null;
}

type PendingOrigin = {
  isOwnerMessage?: boolean;
  role?: string;
  sender?: string | null;
  workId?: string | null;
  purpose?: string | null;
};

export function partitionPendingItems<T extends PendingOrigin>(items: readonly T[]) {
  const owner: T[] = [], system: T[] = [];
  for (const m of items) {
    const fromOwner = m.isOwnerMessage === true || (m.role === 'user' && !m.sender && !m.workId && !m.purpose);
    (fromOwner ? owner : system).push(m);
  }
  return {owner, system};
}

type BarProps = Omit<Parameters<typeof workElapsedState>[0], 'now' | 't' | 'phase'> & {
  phase?: string;
  clock?: ExecutionClock;
  activeOwnerRequest?: ActiveOwnerRequestInfo | null;
  onJumpToMessage?: (messageId: string) => void;
  pendingSnapshot?: {conversationId?: string; complete?: boolean; items?: readonly unknown[]} | null;
  revision?: unknown;
  api?: Parameters<typeof readPendingInputs>[0];
  post?: (url: string, value?: unknown) => Promise<any>;
  onCancelled?: () => void;
};

function usePendingQueue({chat, pendingSnapshot, revision, api, post, onCancelled}: BarProps) {
  const chatId: string = chat.id;
  const inline = useMemo(() => {
    if (!pendingSnapshot?.complete || pendingSnapshot.conversationId !== chatId) return null;
    try {
      return pendingDeliverySnapshot(pendingSnapshot, chatId);
    } catch {
      return null;
    }
  }, [pendingSnapshot, chatId]);
  const [fetched, setFetched] = useState<any[]>([]);
  const [readError, setReadError] = useState<StoredUiError | null>(null);
  const [reload, setReload] = useState(0);
  const [cancel, setCancel] = useState<PendingCancelState>();
  const controller = useRef<PendingCancelController | null>(null);
  const needsRead = inline === null;
  const items = inline ?? fetched;

  useEffect(() => {
    const active = createPendingCancelController(chatId, setCancel);
    controller.current = active;
    return () => active.dispose();
  }, [chatId]);

  useEffect(() => {
    setReadError(null);
    if (!needsRead || !api || !chatId) return;
    const abort = new AbortController();
    void readPendingInputs(api, chatId, {signal: abort.signal}).then(value => {
      if (!abort.signal.aborted) setFetched(pendingDeliverySnapshot(value, chatId));
    }).catch(error => {
      if (!abort.signal.aborted) setReadError(captureServerError(error, 'web', {key: 'pendingDeliv.refreshFailed'}));
    });
    return () => abort.abort();
  }, [api, chatId, needsRead, revision, reload]);

  useEffect(() => {
    controller.current?.reconcileItems(items);
  }, [items]);

  const submit = (item: any) => controller.current?.submit(item, {
    post, onCancelled, onReload: needsRead ? () => setReload(n => n + 1) : undefined,
  });
  return {items, readError: needsRead ? readError : null, cancel, submit};
}

function resized() {
  window.dispatchEvent(new Event(COMPOSER_RESIZED_EVENT));
}

function RequestBarChevron() {
  return <svg
    className="request-bar-chevron"
    aria-hidden="true"
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>;
}

// Key all local state, including in-flight cancellation and expansion, to this conversation.
export function ActiveRequestBar(props: BarProps) {
  return props.chat?.id ? <RequestBar key={props.chat.id} {...props}/> : null;
}

function RequestBar(props: BarProps) {
  const {chat, activity = laneActivity(chat), phase = 'ready', execution, serverNow, clock,
    activeOwnerRequest: request, onJumpToMessage, messages, authors, post} = props;
  const {t, locale, fmt, dir} = useI18n();
  const {items, readError, cancel, submit} = usePendingQueue(props);
  const {owner, system} = useMemo(() => partitionPendingItems(items), [items]);
  const [expanded, setExpanded] = useState(false);
  const trayId = useId();
  const indicator = useRef<HTMLSpanElement>(null);
  const [inViewport, setInViewport] = useState(true);
  const sampleClock = useMemo(() => clock ?? new ExecutionClock({serverNow, receivedAt: performance.now()}), [clock, serverNow]);
  const hasStart = request?.startedAt != null || executionStart(chat, execution, serverNow) || executionDispatchedStart(chat, execution, serverNow);
  const {now, visible} = useExecutionClock(sampleClock, phase === 'ready' && activity.kind === 'running' && !!hasStart);
  const state = workElapsedState({chat, activity, phase, execution, serverNow, messages, authors, now, t});
  const running = state?.kind === 'running';
  const refreshError = renderStoredUiError(readError, locale, t);
  const actionError = renderStoredUiError(cancel?.actionError, locale, t);
  const shown = !!(state || items.length || refreshError || actionError);
  useEffect(() => {
    if (!running || !indicator.current) return;
    return observeActivityIntersection(indicator.current, setInViewport);
  }, [running]);
  useEffect(() => {
    if (!shown) setExpanded(false);
    resized();
  }, [shown, expanded, items.length, running, refreshError, actionError]);
  useEffect(() => () => resized(), []);
  if (!shown) return null;

  const turn = state?.elapsed || '';
  const total = running ? elapsedClock(request?.startedAt, now) || turn : '';
  const totalLabel = total && t('requestBar.totalElapsedTitle', {total});
  const turnLabel = turn && t('requestBar.turnElapsedTitle', {turn});
  const timing = [totalLabel, turnLabel].filter(Boolean).join(' · ');
  const queueLabel = t('requestBar.queueButton', {count: fmt.number(items.length)});
  const jump = request?.messageId && onJumpToMessage ? () => onJumpToMessage(request.messageId) : undefined;
  const preview = request?.text?.trim() || t('requestBar.attachmentOnly');
  const toggle = () => setExpanded(open => !open);

  function queueSection(rows: any[], own: boolean) {
    if (!rows.length) return null;
    return <section className="request-queue" data-queue={own ? 'owner' : 'system'}>
      <h4>{t(own ? 'requestBar.ownerQueueHeading' : 'requestBar.systemQueueHeading', {count: fmt.number(rows.length)})}</h4>
      <ol>{rows.map((m, index) => {
        const cancelled = !!cancel?.cancelledIds.includes(m.id);
        const busy = cancel?.inFlightId === m.id || cancelled;
        const created = fmt.dateTime(m.createdAt, 'monthDayTime');
        return <li key={m.id} data-pending-message-id={m.id}>
          <div className="request-queue-meta">
            {own && <bdi dir="ltr">#{fmt.number(index + 1)}</bdi>}
            <strong>{t(m.deliveryState === 'queued' ? 'pendingDeliv.stateQueued'
              : m.deliveryState === 'sending' ? 'pendingDeliv.stateSending' : 'pendingDeliv.stateUncertain')}</strong>
            <span>{deliveryLabel(m.deliveryMode, false, t)}</span>
            {created && <time dir="ltr">{created}</time>}
            {post && canCancelPendingWork(m) && <button type="button" disabled={!!cancel?.inFlightId || cancelled}
              aria-busy={busy} title={t('pendingDeliv.cancelWorkTitle')} onClick={() => void submit(m)}>
              {busy ? t('pendingDeliv.cancelling') : t('work.cancelAssignment')}
            </button>}
          </div>
          <p dir="auto">{m.text || t('requestBar.attachmentOnly')}</p>
          {!!m.attachments?.length && <small>{t('pendingDeliv.attachmentsCount', {count: fmt.number(m.attachments.length)})}</small>}
        </li>;
      })}</ol>
    </section>;
  }

  return <section className="active-request-bar" dir={dir} aria-label={t('requestBar.aria')}>
    {(state || items.length > 0) && <div className="request-bar-row">
      {state && <button type="button" className="request-bar-clock" data-work-clock={state.kind}
        title={timing || state.detail} aria-expanded={expanded} aria-controls={trayId} onClick={toggle}>
        {running && <span ref={indicator} className={`activity-indicator activity-running${visible && inViewport ? '' : ' activity-hidden'}`} aria-hidden="true">
          <span className="activity-glyph"/>
        </span>}
        <span>{running ? t('requestBar.workingLabel') : state.label}</span>
        {total && <time dir="ltr">{total}</time>}
        {!items.length && <RequestBarChevron />}
      </button>}
      {running && request && <button type="button" className="request-bar-preview" dir="auto"
        title={jump ? t('requestBar.jumpToActiveTitle') : t('requestBar.activeDetailsHeading')}
        onClick={jump || toggle}>{preview}</button>}
      {items.length > 0 && <button type="button" className="request-bar-toggle"
        aria-label={queueLabel + ' · ' + t('requestBar.queueExpandAria')} aria-expanded={expanded} aria-controls={trayId} onClick={toggle}>
        <span>{queueLabel}</span>
        <RequestBarChevron />
      </button>}
    </div>}
    {refreshError && <p role="status">{t('pendingDeliv.noResendNote', {error: refreshError})}</p>}
    {actionError && <p role="alert">{actionError}</p>}
    <div id={trayId} className="request-bar-tray" hidden={!expanded}>
      {running && <section>
        <h4>{t('requestBar.activeDetailsHeading')}</h4>
        {request && <p dir="auto">{preview}</p>}
        <div className="request-queue-meta">
          <span>{timing || state.detail}</span>
          {jump && <button type="button" onClick={jump}>{t('taskCard.jumpToChat')}</button>}
        </div>
      </section>}
      {state && !running && <p>{state.detail}</p>}
      {queueSection(owner, true)}
      {queueSection(system, false)}
    </div>
  </section>;
}
