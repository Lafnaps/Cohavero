import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {PitfallInboxRecord, PitfallsInboxListResult, PitfallStatus} from '../src/pitfalls-inbox';
import {isImeComposing, useI18n} from './i18n/index.ts';
import {containModalTab} from './modal-focus.ts';
import './pitfalls-inbox-modal.css';

type Project = {id: string; name: string};
type InboxPage = PitfallsInboxListResult & {projects?: Project[]};
type StatusFilter = PitfallStatus | 'all';
const filters = ['pending', 'promoted', 'dismissed', 'all'] as const;

export interface PitfallsInboxProps {
  api: (path: string) => Promise<InboxPage>;
  post: (path: string, body: {status: PitfallStatus; kbTargetRef?: string | null}) => Promise<unknown>;
  projects: Project[];
  defaultProjectId?: string;
}

function PitfallItem({item, project, post, onResolved}: {
  item: PitfallInboxRecord;
  project: string;
  post: PitfallsInboxProps['post'];
  onResolved: () => void;
}) {
  const {t, fmt} = useI18n();
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function resolve(status: PitfallStatus) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await post(`/pitfalls-inbox/${encodeURIComponent(item.id)}/resolve`, {
        status,
        ...(status === 'promoted' ? {kbTargetRef: target.trim() || null} : {}),
      });
      onResolved();
    } catch (err) {
      setError(err instanceof Error && err.message || t('pitfallsInbox.resolveError'));
      setBusy(false);
    }
  }

  return <li className="pitfalls-inbox-item" tabIndex={-1} aria-busy={busy}>
    <div className="pitfalls-inbox-meta">
      <span className="pitfalls-inbox-source">{t(`pitfallsInbox.source.${item.sourceKind}`)}</span>
      {item.sourceLabel && <bdi>{item.sourceLabel}</bdi>}
      <bdi className="pitfalls-inbox-project">{project}</bdi>
      <span className={`pitfalls-inbox-status status-${item.status}`}>{t(`pitfallsInbox.status.${item.status}`)}</span>
    </div>
    <p dir="auto">{item.text}</p>
    <div className="pitfalls-inbox-meta">
      {item.occurrencesCount > 1 && (
        <bdi className="pitfalls-inbox-occurrences" dir="ltr">{t('pitfallsInbox.occurrences', {count: item.occurrencesCount})}</bdi>
      )}
      <span>{t('pitfallsInbox.lastSeen')} <time dateTime={item.lastSeenAt}>
        <bdi dir="ltr">{fmt.dateTime(item.lastSeenAt, 'dateTimeShort')}</bdi>
      </time></span>
      {item.kbTargetRef && <bdi dir="ltr"><code dir="ltr">{item.kbTargetRef}</code></bdi>}
    </div>
    <div className="pitfalls-inbox-actions">
      {item.status === 'pending' ? <>
        <input type="text" dir="ltr" maxLength={256} value={target} disabled={busy}
          aria-label={t('pitfallsInbox.kbTargetPlaceholder')} placeholder={t('pitfallsInbox.kbTargetPlaceholder')}
          onChange={event => setTarget(event.target.value)} />
        <button type="button" className="primary" disabled={busy} onClick={() => void resolve('promoted')}>
          {t('pitfallsInbox.promote')}
        </button>
        <button type="button" disabled={busy} onClick={() => void resolve('dismissed')}>{t('pitfallsInbox.dismiss')}</button>
      </> : (
        <button type="button" disabled={busy} onClick={() => void resolve('pending')}>{t('pitfallsInbox.reopen')}</button>
      )}
    </div>
    {error && <p role="alert" dir="auto">{error}</p>}
  </li>;
}

export function PitfallsInboxPagination({nextCursor, loadingMore, loadError, onLoadMore}: {
  nextCursor: InboxPage['nextCursor'];
  loadingMore: boolean;
  loadError: boolean;
  onLoadMore: () => void;
}) {
  const {t} = useI18n();
  return <>
    {loadError && <p role="alert">{t('pitfallsInbox.loadError')}</p>}
    {typeof nextCursor === 'string' && nextCursor.length > 0 && (
      <button type="button" className="pitfalls-inbox-more" disabled={loadingMore} onClick={onLoadMore}>
        {t(loadingMore ? 'pitfallsInbox.loadingMore' : 'pitfallsInbox.loadMore')}
      </button>
    )}
  </>;
}

export function PitfallsInboxModal({api, post, projects, defaultProjectId, onClose}: PitfallsInboxProps & {onClose: () => void}) {
  const {t, fmt, dir} = useI18n();
  const dialog = useRef<HTMLElement>(null);
  const [status, setStatus] = useState<StatusFilter>('pending');
  const [projectId, setProjectId] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<(InboxPage & {url: string; refresh: number}) | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const generation = useRef(0);
  const firstNewIndex = useRef<number | null>(null);

  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus({preventScroll: true});
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll: true});
    };
  }, []);

  const query = new URLSearchParams({status});
  if (projectId) query.set('projectId', projectId);
  query.set('limit', '50');
  const url = '/pitfalls-inbox?' + query;
  const page = !loading && result?.url === url && result.refresh === refresh ? result : null;
  const nextCursor = page?.nextCursor;
  useEffect(() => {
    const version = generation.current;
    firstNewIndex.current = null;
    setLoading(true);
    setLoadingMore(false);
    setLoadError(false);
    api(url).then(data => {
      if (version === generation.current) setResult({...data, url, refresh});
    }).catch(() => {
      if (version !== generation.current) return;
      setResult(null);
      setLoadError(true);
    }).finally(() => {
      if (version === generation.current) setLoading(false);
    });
    // Invalidate both the first page and any pending continuation, even on a same-URL refresh.
    return () => { generation.current++; };
  }, [api, url, refresh]);

  useEffect(() => {
    const index = firstNewIndex.current;
    if (loadingMore || index === null) return;
    firstNewIndex.current = null;
    // Disabling Load more moves focus out of the list. Resume at the first new item or the retry button.
    if (document.activeElement === dialog.current || document.activeElement === document.body) {
      dialog.current?.querySelector<HTMLElement>(`.pitfalls-inbox-item:nth-child(${index + 1}), .pitfalls-inbox-more`)?.focus();
    }
  }, [loadingMore, page, loadError]);

  async function loadMore() {
    if (!page || !nextCursor || loadingMore) return;
    const version = generation.current;
    firstNewIndex.current = page.items.length;
    setLoadingMore(true);
    setLoadError(false);
    try {
      const data = await api(`${url}&cursor=${encodeURIComponent(nextCursor)}`);
      if (version !== generation.current) return;
      const items = new Map(page.items.map(item => [item.id, item]));
      for (const item of data.items) items.set(item.id, item);
      setResult({...data, url, refresh, items: [...items.values()], projects: data.projects ?? page.projects});
    } catch {
      if (version === generation.current) setLoadError(true);
    } finally {
      if (version === generation.current) setLoadingMore(false);
    }
  }

  function reload() {
    setRefresh(n => n + 1);
    if (document.activeElement === document.body) dialog.current?.focus({preventScroll: true});
  }

  // Keep the current project easy to find, while opening on all projects.
  const names = new Map<string, string>();
  if (defaultProjectId) names.set(defaultProjectId, defaultProjectId);
  for (const project of [...projects, ...(result?.projects || [])]) names.set(project.id, project.name || project.id);
  if (projectId && !names.has(projectId)) names.set(projectId, projectId);
  const counts = page?.counts;
  const content = <div className="modal-backdrop pitfalls-inbox-backdrop" dir={dir}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section ref={dialog} className="pitfalls-inbox-dialog" role="dialog" aria-modal="true"
      aria-labelledby="pitfalls-inbox-title" aria-describedby="pitfalls-inbox-notice" tabIndex={-1}
      onBlur={event => {
        if (!event.relatedTarget && event.target.matches(':disabled')) event.currentTarget.focus({preventScroll: true});
      }}
      onKeyDown={event => {
        if (isImeComposing(event)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        } else containModalTab(event);
      }}>
      <header className="pitfalls-inbox-head">
        <h2 id="pitfalls-inbox-title">{t('pitfallsInbox.title')}</h2>
        <button type="button" onClick={reload} disabled={loading}>{t('common.refresh')}</button>
        <button type="button" className="pitfalls-inbox-close" onClick={onClose} aria-label={t('common.close')}>×</button>
      </header>
      <p id="pitfalls-inbox-notice">{t('pitfallsInbox.manualOnlyNotice')}</p>
      <div className="pitfalls-inbox-filters">
        <div className="pitfalls-inbox-segments" role="group" aria-label={t('pitfallsInbox.statusFilter')}>
          {filters.map(filter => (
            <button type="button" key={filter} aria-pressed={status === filter}
              onClick={() => setStatus(filter)}>
              {t(`pitfallsInbox.status.${filter}`)}{' '}
              <bdi dir="ltr">{fmt.number(counts?.[filter === 'all' ? 'total' : filter] ?? 0)}</bdi>
            </button>
          ))}
        </div>
        <select aria-label={t('pitfallsInbox.project')} value={projectId} onChange={event => setProjectId(event.target.value)}>
          <option value="">{t('pitfallsInbox.allProjects')}</option>
          {[...names].map(([id, name]) => <option key={id} value={id} dir="auto">{name}</option>)}
        </select>
      </div>
      <div className="pitfalls-inbox-body" aria-busy={loading || loadingMore}>
        {loading && <p role="status">{t('common.loading')}</p>}
        {page && (
          page.items.length === 0 && !nextCursor ? <p role="status">{t('pitfallsInbox.empty')}</p> :
          <ul className="pitfalls-inbox-list">
            {page.items.map(item => (
              <PitfallItem key={item.id + ':' + item.status} item={item} project={names.get(item.projectId) || item.projectId}
                post={post} onResolved={reload} />
            ))}
          </ul>
        )}
        <PitfallsInboxPagination nextCursor={nextCursor} loadingMore={loadingMore}
          loadError={loadError} onLoadMore={loadMore} />
      </div>
    </section>
  </div>;
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
