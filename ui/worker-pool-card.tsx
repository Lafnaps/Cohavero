import React, {useEffect, useState} from 'react';
import type {
  ActiveWorkerPoolSummary,
  WorkerBatchCardSummary,
  WorkerRunStatus,
} from '../src/worker-pool-schema';
import {useI18n, type I18nContextValue} from './i18n/index.ts';
import './worker-pool-card.css';

function formatElapsed(
  startedAt: string,
  finishedAt: string | null | undefined,
  nowMs: number,
  i18n: Pick<I18nContextValue, 't' | 'fmt'>,
): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '';
  const end = finishedAt ? Date.parse(finishedAt) : nowMs;
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return i18n.t('audit.elapsedSec', {seconds: i18n.fmt.number(secs)});
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function workerStatusLabel(status: WorkerRunStatus, t: I18nContextValue['t']): string {
  switch (status) {
    case 'queued':
      return t('workers.status.queued');
    case 'running':
      return t('workers.status.running');
    case 'stopping':
      return t('workers.status.stopping');
    case 'completed':
      return t('workers.status.completed');
    case 'scope_violation':
      return t('workers.status.scope_violation');
    case 'verify_failed':
      return t('workers.status.verify_failed');
    case 'timeout':
      return t('workers.status.timeout');
    case 'cancelled':
      return t('workers.status.cancelled');
    default:
      return t('workers.status.failed');
  }
}

export function ActiveWorkersHeaderChip({
  value,
  onJump,
}: {
  value: ActiveWorkerPoolSummary;
  onJump: (batchId: string) => void;
}) {
  const i18n = useI18n();
  const {t} = i18n;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [value.batchId]);

  const elapsed = formatElapsed(value.startedAt, null, nowMs, i18n);
  return (
    <button
      type="button"
      className="header-audit-pill"
      title={t('workers.jumpTitle', {completed: value.completed, total: value.total})}
      onClick={() => onJump(value.batchId)}
    >
      <span className="sidecar-audit-dot" aria-hidden="true" />
      <span className="header-audit-pill-label">
        {t('workers.label')} · {value.completed}/{value.total}
      </span>
      {elapsed && <span className="header-audit-pill-timer">{elapsed}</span>}
    </button>
  );
}

export function WorkerBatchCard({
  value,
  chatId,
  post,
  onRefreshState,
}: {
  value: WorkerBatchCardSummary;
  chatId: string;
  post?: (url: string, data: unknown) => Promise<any>;
  onRefreshState?: () => void | Promise<void>;
}) {
  const i18n = useI18n();
  const {t} = i18n;
  const isLive = value.status === 'running' || value.status === 'stopping';
  const hasAttention = value.failed > 0 || value.status === 'failed' || value.status === 'partial';
  const [open, setOpen] = useState<boolean>(isLive || hasAttention);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isLive) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isLive]);

  const tone = isLive
    ? 'running'
    : value.status === 'completed'
      ? 'completed'
      : value.status === 'partial'
        ? 'partial'
        : value.status === 'cancelled'
          ? 'muted'
          : 'danger';

  const batchStatusLabel =
    value.status === 'running'
      ? t('workers.status.running')
      : value.status === 'stopping'
        ? t('workers.status.stopping')
        : value.status === 'completed'
          ? t('workers.status.completed')
          : value.status === 'partial'
            ? t('workers.status.partial')
            : value.status === 'cancelled'
              ? t('workers.status.cancelled')
              : t('workers.status.failed');

  const elapsed = formatElapsed(value.createdAt, value.finishedAt, nowMs, i18n);

  async function handleCancel(workerId?: string) {
    if (!post || busyId) return;
    const key = workerId || 'batch';
    setBusyId(key);
    setErrorMsg(null);
    try {
      await post(
        `/conversations/${encodeURIComponent(chatId)}/workers/${encodeURIComponent(value.batchId)}/cancel`,
        workerId ? {workerId} : {},
      );
      if (onRefreshState) await onRefreshState();
    } catch (err: any) {
      setErrorMsg(String(err?.message || t('workers.cancelFailed')));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section
      className={`worker-pool-card tone-${tone}`}
      data-worker-batch-id={value.batchId}
      aria-label={t('workers.cardAria', {completed: value.completed, total: value.total})}
    >
      <div
        className="worker-pool-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
      >
        <div className="worker-pool-head-left">
          <span className="worker-pool-label">{t('workers.label')}</span>
          <span className={`worker-pool-badge status-${value.status}`}>{batchStatusLabel}</span>
          <span className="worker-pool-meta">
            {t('workers.progress', {completed: value.completed, total: value.total})}
            {value.failed > 0 ? ` · ${t('workers.failedCount', {count: value.failed})}` : ''}
          </span>
          {elapsed && (
            <span className={'sidecar-audit-timer' + (isLive ? ' live' : '')}>{elapsed}</span>
          )}
        </div>
        <div
          className="worker-pool-head-right"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {isLive && post && (
            <button
              type="button"
              className="worker-pool-btn danger"
              disabled={busyId !== null}
              onClick={() => void handleCancel()}
            >
              {busyId === 'batch' ? t('workers.cancelling') : t('workers.cancelBatch')}
            </button>
          )}
          <button
            type="button"
            className="worker-pool-btn"
            aria-label={open ? t('workers.collapseAria') : t('workers.expandAria')}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? '▴' : '▾'}
          </button>
        </div>
      </div>

      {errorMsg && <div className="worker-pool-body"><div className="worker-pool-error">{errorMsg}</div></div>}

      {open && (
        <div className="worker-pool-body">
          {value.workers.map((w) => {
            const wLive = w.status === 'queued' || w.status === 'running' || w.status === 'stopping';
            return (
              <div key={w.workerId} className="worker-pool-row">
                <div className="worker-pool-row-top">
                  <div className="worker-pool-row-title">
                    <span className="worker-pool-label"><bdi>{w.label}</bdi></span>
                    <span className={`worker-pool-badge status-${w.status}`}>
                      {workerStatusLabel(w.status, t)}
                    </span>
                    {(w.profile || w.model) && (
                      <span className="worker-pool-code">
                        <bdi>{[w.profile, w.model].filter(Boolean).join(' · ')}</bdi>
                      </span>
                    )}
                    {w.branch && (
                      <span className="worker-pool-code">
                        <bdi>{w.branch}</bdi>
                      </span>
                    )}
                    {w.changedFilesCount > 0 && (
                      <span className="worker-pool-meta">
                        {t('workers.filesCount', {count: w.changedFilesCount})}
                      </span>
                    )}
                    {w.verifyOk !== null && (
                      <span className={`worker-pool-badge ${w.verifyOk ? 'status-completed' : 'status-verify_failed'}`}>
                        {w.verifyOk ? t('workers.verifyPass') : t('workers.verifyFail')}
                      </span>
                    )}
                  </div>
                  <div className="worker-pool-actions">
                    {w.transcriptAttachmentId && (
                      <a
                        className="worker-pool-link"
                        href={`/api/files/${encodeURIComponent(w.transcriptAttachmentId)}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {t('workers.downloadLog')}
                      </a>
                    )}
                    {wLive && post && (
                      <button
                        type="button"
                        className="worker-pool-btn danger"
                        disabled={busyId !== null}
                        onClick={() => void handleCancel(w.workerId)}
                      >
                        {busyId === w.workerId ? t('workers.cancelling') : t('workers.cancelOne')}
                      </button>
                    )}
                  </div>
                </div>
                {w.errorMessage && <div className="worker-pool-error">{w.errorMessage}</div>}
                {w.summary && !wLive && <div className="worker-pool-summary">{w.summary}</div>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
