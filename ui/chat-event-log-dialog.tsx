import React, {useEffect, useId, useMemo, useRef, useState} from 'react';
import {progressRequestTurn} from '../src/public-progress';
import {ChatMarkdown} from './chat-markdown';
import {ProgressTime} from './chat-progress';
import {isImeComposing, translateProgressEventI18n, translateServerKey, useI18n} from './i18n/index.ts';
import {browserStorage} from './local-store';
import {serviceAuthorLabel} from './message-author';
import {containModalTab} from './modal-focus';
import {progressHeading} from './progress-presentation';
import type {ProgressFeedState} from './use-progress-feed';
import './chat-event-log-dialog.css';

export function isTechnicalEventEntry(entry: {kind?: string; role?: string; originCode?: unknown; i18n?: unknown}) {
  return entry.kind === 'error' || entry.kind === 'notice' || entry.role === 'system' ||
    Boolean(entry.originCode) || Boolean(entry.i18n);
}

type LogContext = {
  tasks?: {id: string; createdAt?: string; title?: string}[];
  messages?: Record<string, {kind?: string; author?: string; turnId?: string; parentTurnId?: string; progressScopeConflict?: boolean}>;
};

// Spread the chat's ProgressFeedState here. Filtering and dismissal never mutate the inline feed.
type LogProps = Partial<ProgressFeedState> & {
  chatId: string;
  context?: LogContext;
  onClose: () => void;
};

function readDismissed(key: string): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const ids = JSON.parse(browserStorage.getItem(key) || '[]');
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function LogEntry({entry, context, dismiss}: {entry: any; context?: LogContext; dismiss: () => void}) {
  const {t, locale, fmt} = useI18n();
  const identity = context?.messages?.[entry.id];
  const child = entry.authorKind === 'child' || identity?.kind === 'child';
  const author = child ? entry.authorPath || identity?.author || t('common.assistant')
    : entry.role === 'system' ? serviceAuthorLabel({...entry, originCode: entry.originCode || entry.factCode}, t) ||
      entry.sender || t('common.system') : null;
  const localized = translateProgressEventI18n(entry.i18n, locale);
  const conflict = localized && entry.i18n?.key === 'progress.RUN_CONFLICT';
  const title = entry.i18n?.titleKey
    ? translateProgressEventI18n({key: entry.i18n.titleKey, params: entry.i18n.titleParams}, locale)
    : conflict ? translateServerKey('progress.runTitle', undefined, locale) : null;
  const body = localized || entry.text || '';
  const heading = progressHeading(title || entry.title, body);
  const repeats = entry.repeats ?? entry.runConflict?.repeats;
  const last = fmt.dateTime(entry.lastAt || entry.runConflict?.lastAt, 'dateTimeSeconds');
  return <article className="event-log-entry" data-progress-id={entry.id} data-kind={entry.kind}>
    <div className="event-log-meta">
      {entry.createdAt && <ProgressTime value={entry.createdAt}/>}
      {author && <strong><bdi>{author}</bdi>
        {((child && entry.status === 'completed') || entry.purpose === 'workspace_result') && t('progress.resultSuffix')}
      </strong>}
      {entry.kind === 'error' && <button type="button" aria-label={t('progress.hideArchiveErrorAria')}
        title={t('progress.hideArchiveErrorAria')} onClick={dismiss}>×</button>}
    </div>
    {heading && <strong dir="auto">{heading}</strong>}
    <ChatMarkdown text={body}/>
    {conflict && Number.isSafeInteger(repeats) && repeats >= 0 && <p>
      {translateServerKey('progress.repeats', {count: repeats}, locale)}
      {last && <> · {translateServerKey('progress.lastAttempt', undefined, locale)} <time dir="ltr">{last}</time></>}
      <br/>{translateServerKey('progress.diagnostics', undefined, locale)}
    </p>}
    {entry.truncated && <p>{t('progress.truncatedPrefix')}{' '}
      <a href={entry.fullText} download>{t('progress.downloadFullText')}</a>
    </p>}
  </article>;
}

export function ChatEventLogDialog(props: LogProps) {
  return <EventLog key={props.chatId} {...props}/>;
}

function EventLog({
  chatId, entries = [], cursor, busy, ready = true, error, warning, loadEarlier, refresh, context, onClose,
}: LogProps) {
  const {t, fmt, dir} = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [allSteps, setAllSteps] = useState(false);
  const [request, setRequest] = useState('');
  const storageKey = 'aw-progress-errors-' + chatId;
  const [dismissed, setDismissed] = useState(() => readDismissed(storageKey));
  const tasks = context?.tasks;
  const selected = tasks?.some(task => task.id === request) ? request : '';
  const shown = useMemo(() => {
    const hidden = new Set(dismissed);
    return entries.filter(entry =>
      (allSteps || isTechnicalEventEntry(entry)) &&
      (entry.kind !== 'error' || !hidden.has(entry.id)) &&
      (!selected || progressRequestTurn(entry, context) === selected),
    ).reverse();
  }, [entries, allSteps, dismissed, selected, context]);

  function updateDismissed(ids: string[]) {
    setDismissed(ids);
    if (ids.length) browserStorage.setItem(storageKey, JSON.stringify(ids));
    else browserStorage.removeItem(storageKey);
  }

  useEffect(() => {
    const box = dialog.current!;
    const opener = document.activeElement as HTMLElement | null;
    box.showModal();
    return () => {
      box.close();
      const trigger = opener?.isConnected && opener !== document.body && opener.getClientRects().length
        ? opener : document.querySelector<HTMLElement>('.chat-actions-menu > summary');
      trigger?.focus({preventScroll: true});
    };
  }, []);

  return <dialog ref={dialog} className="chat-event-log-dialog" dir={dir} role="dialog" aria-modal="true" aria-labelledby={titleId}
    onCancel={event => {event.preventDefault(); onClose();}}
    onClick={event => {if (event.target === event.currentTarget) onClose();}}
    onKeyDown={event => {
      if (event.key === 'Escape' && isImeComposing(event)) {
        event.preventDefault();
        event.stopPropagation();
      } else containModalTab(event);
    }}>
    <div className="event-log-shell">
      <header>
        <h2 id={titleId}>{t('eventLog.title')}</h2>
        <button type="button" aria-label={t('eventLog.closeAria')} onClick={onClose}>×</button>
      </header>
      <div className="event-log-filters">
        <button type="button" aria-pressed={!allSteps} onClick={() => setAllSteps(false)}>{t('eventLog.filterEvents')}</button>
        <button type="button" aria-pressed={allSteps} onClick={() => setAllSteps(true)}>{t('eventLog.filterAll')}</button>
        {!!tasks?.length && <select aria-label={t('progress.requestFilterAria')} title={t('progress.requestFilterTitle')}
          value={selected} onChange={event => setRequest(event.target.value)}>
          <option value="">{t('progress.allRequests')}</option>
          {[...tasks].reverse().map(task => <option key={task.id} value={task.id}>
            {[fmt.dateTime(task.createdAt, 'monthDayTime'), (task.title || t('progress.workProgress')).slice(0, 90)].filter(Boolean).join(' · ')}
          </option>)}
        </select>}
      </div>
      <div className="event-log-content" tabIndex={0} key={JSON.stringify([allSteps, selected])}>
        {error && <p role="alert">{error} {refresh && <button type="button" disabled={busy} onClick={refresh}>{t('common.retry')}</button>}</p>}
        {warning && <details><summary>{t('progress.partialSourceSummary')}</summary><p>{warning}</p></details>}
        {dismissed.length > 0 && <p className="event-log-restore">
          {t('progress.dismissedErrorsCount', {count: fmt.number(dismissed.length)})}
          <button type="button" onClick={() => updateDismissed([])}>{t('progress.restoreErrors')}</button>
        </p>}
        {!shown.length && !error && <p role="status">{!ready ? t('progress.loading')
          : selected ? t('progress.emptyForFilter') : allSteps ? t('progress.emptyReady') : t('eventLog.emptyEvents')}</p>}
        {shown.map(entry => <LogEntry entry={entry} key={entry.id} context={context}
          dismiss={() => updateDismissed([...dismissed, entry.id])}/>)}
        {cursor && <button type="button" className="event-log-earlier" disabled={busy || !loadEarlier}
          onClick={loadEarlier}>{t('progress.loadEarlier')}</button>}
      </div>
    </div>
  </dialog>;
}
