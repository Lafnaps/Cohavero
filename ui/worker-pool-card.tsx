import React, {useEffect, useRef, useState} from 'react';
import type {
  ActiveWorkerPoolSummary,
  WorkerBatchCardSummary,
  WorkerCardItemSummary,
  WorkerLiveTelemetry,
  WorkerRevisionVerification,
  WorkerRunStatus,
} from '../src/worker-pool-schema';
import {useI18n, type I18nContextValue, type I18nFormatter} from './i18n/index.ts';
import {workerHint} from './worker-activity';
import './worker-pool-card.css';

export interface BatchTimeWindow {
  start: string;
  end: string | null;
  title: string;
}

export function shortBatchId(batchId: string): string {
  const trimmed = typeof batchId === 'string' ? batchId.trim() : '';
  if (!trimmed) return '';
  const head = trimmed.split('-')[0] || '';
  return '#' + (head.length >= 6 ? head.slice(0, 8) : trimmed.slice(0, 8));
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
}

export function formatBatchTimeWindow(
  createdAt: string,
  finishedAt: string | null | undefined,
  fmt: Pick<I18nFormatter, 'time' | 'dateTime'>,
): BatchTimeWindow | null {
  const startMs = Date.parse(createdAt);
  if (!Number.isFinite(startMs)) return null;
  const startDate = new Date(startMs);
  const endMs = finishedAt ? Date.parse(finishedAt) : NaN;
  if (!Number.isFinite(endMs) || endMs < startMs) {
    const start = fmt.time(startDate, false, '');
    if (!start) return null;
    return {
      start,
      end: null,
      title: fmt.dateTime(startDate, 'dateTimeSeconds', start),
    };
  }
  const endDate = new Date(endMs);
  const sameDay = sameLocalDay(startDate, endDate);
  const start = sameDay ? fmt.time(startDate, false, '') : fmt.dateTime(startDate, 'monthDayTime', '');
  const end = sameDay ? fmt.time(endDate, false, '') : fmt.dateTime(endDate, 'monthDayTime', '');
  if (!start) return null;
  const startFull = fmt.dateTime(startDate, 'dateTimeSeconds', start);
  const endFull = fmt.dateTime(endDate, 'dateTimeSeconds', end || start);
  return {
    start,
    end: end && end !== start ? end : null,
    title: endFull && endFull !== startFull ? `${startFull} → ${endFull}` : startFull,
  };
}

export function formatElapsed(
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

export function formatTelemetryTokens(
  tokens: number | null | undefined,
  fmt: Pick<I18nFormatter, 'number'>,
): string {
  if (tokens == null || !Number.isFinite(tokens) || tokens < 0) return '';
  if (tokens < 1_000) return fmt.number(tokens);
  // At one decimal place, 999.95k rounds up to 1M.
  if (tokens < 999_950) return fmt.number(tokens / 1_000, 1) + 'k';
  return fmt.number(tokens / 1_000_000, 1) + 'M';
}

export function formatTelemetryAge(
  lastActivityAt: string,
  nowMs: number,
  {t, fmt}: Pick<I18nContextValue, 't' | 'fmt'>,
): {text: string; silent: boolean} | null {
  const ageSec = Math.max(0, Math.round((nowMs - Date.parse(lastActivityAt)) / 1000));
  if (!Number.isFinite(ageSec)) return null;
  const silent = ageSec >= 60;
  const s = fmt.number(ageSec % 60);
  const age = silent
    ? t('workers.telemetry.minSec', {m: fmt.number(Math.floor(ageSec / 60)), s})
    : t('workers.telemetry.sec', {s});
  return {text: t(silent ? 'workers.telemetry.silentFor' : 'workers.telemetry.activeAgo', {age}), silent};
}

export function WorkerTelemetryLine({telemetry, nowMs}: {telemetry: WorkerLiveTelemetry; nowMs: number}) {
  const i18n = useI18n();
  const {t, fmt} = i18n;
  const {phase, lastTool, steps, toolCalls, tokens, lastActivityAt} = telemetry;
  const age = formatTelemetryAge(lastActivityAt, nowMs, i18n);
  const tokenCount = formatTelemetryTokens(tokens, fmt);
  return <div className="worker-telemetry-line">
    <span className="worker-telemetry-phase">{t(`workers.telemetry.phase.${phase}`)}</span>
    {lastTool && <bdi className="worker-telemetry-tool" dir="ltr">{lastTool}</bdi>}
    {(steps > 0 || toolCalls > 0 || tokens != null) && <span>{t('workers.telemetry.steps', {count: steps})}</span>}
    {tokenCount && <bdi dir="ltr">{t('workers.telemetry.tokens', {tokens: tokenCount})}</bdi>}
    {age && <span className={'worker-telemetry-age' + (age.silent ? ' is-silent' : '')}>{age.text}</span>}
  </div>;
}

export function workerStatusLabel(status: WorkerRunStatus, t: I18nContextValue['t']): string {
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

export function WorkerChip({value, compact = false}: {value: ActiveWorkerPoolSummary; compact?: boolean}) {
  const {t} = useI18n();
  const hint = workerHint(value, t);
  return <span className={compact ? 'project-worker-chip' : 'lane-worker-chip'} title={hint}
    aria-label={t('workers.label') + ' · ' + hint}>
    <span className="worker-pulse" aria-hidden="true"/>
    {!compact && <span>{value.status === 'stopping' ? t('workers.status.stopping') : t('workers.label')}</span>}
    <bdi dir="ltr">{value.completed}/{value.total}</bdi>
  </span>;
}

export function WorkerActivityCard({value}: {value: ActiveWorkerPoolSummary}) {
  const {t} = useI18n();
  return <section className="worker-activity-card" aria-label={t('workers.monitor.title')}>
    <div><strong>{t('workers.label')}</strong>
      <span>{workerStatusLabel(value.status, t)}</span>
      <bdi dir="ltr">{value.completed}/{value.total}</bdi>
    </div>
    <progress max={Math.max(1, value.total)} value={value.completed} aria-label={t('workers.progress', {completed:value.completed, total:value.total})}/>
    <small>{workerHint(value, t)}</small>
  </section>;
}

export function jumpToWorkerBatch(root: HTMLElement | null, batchId: string) {
  const card = root?.querySelector<HTMLElement>(`[data-worker-batch-id="${CSS.escape(batchId)}"]`);
  if (!card) return false;
  card.scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center'});
  card.classList.remove('is-flash');
  void card.offsetWidth;
  card.classList.add('is-flash');
  return true;
}

export function WorkerMonitorButton({chats, open, onOpen}: {
  chats: {activeWorkers?: ActiveWorkerPoolSummary | null}[]; open: boolean; onOpen: () => void;
}) {
  const {t} = useI18n();
  let running = 0, queued = 0;
  for (const chat of chats) {
    running += chat.activeWorkers?.running ?? 0;
    queued += chat.activeWorkers?.queued ?? 0;
  }
  if (!running && !queued && !open) return null;
  const title = t('workers.monitor.badge', {running, queued});
  return <button type="button" className="worker-monitor-button" onClick={onOpen}
    aria-label={title} title={title} aria-haspopup="dialog" aria-expanded={open}>
    <span className="worker-pulse" aria-hidden="true"/>
    <span className="worker-monitor-label">{t('workers.label')} · </span>
    <bdi className="worker-monitor-compact" dir="ltr">{running || queued}</bdi>
    <bdi className="worker-monitor-count" dir="ltr">{running}{queued > 0 && <span className="worker-monitor-queue"> (+{queued})</span>}</bdi>
  </button>;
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
      className="header-audit-pill header-worker-pill"
      title={t('workers.jumpTitle', {completed: value.completed, total: value.total}) + '\n' + workerHint(value, t)}
      onClick={() => onJump(value.batchId)}
    >
      <span className="sidecar-audit-dot" aria-hidden="true" />
      <span className="header-audit-pill-label">
        {value.status === 'stopping' ? t('workers.status.stopping') : t('workers.label')} · <bdi dir="ltr">{value.completed}/{value.total}</bdi>
      </span>
      {elapsed && <span className="header-audit-pill-timer">{elapsed}</span>}
    </button>
  );
}

function revisionBadge(revision: WorkerRevisionVerification, pending: boolean, t: I18nContextValue['t']) {
  const {actualSha, resolvedSha} = revision;
  if (pending) return {sha: resolvedSha, tone: 'queued'};
  if (revision.verified) return {sha: actualSha ?? resolvedSha, tone: 'completed'};
  if (actualSha === null) return {sha: resolvedSha, tone: 'partial', label: t('workers.revisionUnverified')};
  return {
    sha: actualSha, tone: 'failed',
    label: actualSha === resolvedSha ? t('workers.revisionMutated') : t('workers.revisionMismatch'),
  };
}

export function WorkerIdentityBadges({worker: {role, revision}, pending}: {
  worker: Pick<WorkerCardItemSummary, 'role' | 'revision'>;
  pending: boolean;
}) {
  const {t} = useI18n();
  const badge = revision && revisionBadge(revision, pending, t);
  return <>
    {role && <span className="worker-pool-badge worker-pool-role">{t(`workers.role.${role}`)}</span>}
    {revision && badge && (
      <span className={`worker-pool-badge worker-pool-revision status-${badge.tone}`} title={`${revision.requestedRef} · ${badge.sha}`}>
        <bdi dir="ltr">{badge.sha.slice(0, 8)}</bdi>
        {badge.label && <span>{badge.label}</span>}
      </span>
    )}
  </>;
}

function WorkerChecksBadge({checks}: {checks: NonNullable<WorkerCardItemSummary['checksSummary']>}) {
  const {t, fmt} = useI18n();
  if (checks.schemaError) {
    return <span className="worker-pool-badge status-failed" title={checks.schemaError}>{t('workers.checksSchemaError')}</span>;
  }
  if (!checks.revisionVerified) {
    return <span className="worker-pool-badge status-failed">{t('workers.checksRevisionMismatch')}</span>;
  }
  const tone = checks.failed > 0 ? 'verify_failed' : checks.warned > 0 ? 'partial' : 'completed';
  return <span className={`worker-pool-badge status-${tone}`}>
    <bdi dir="ltr">{t('workers.checksSummary', {passed: fmt.number(checks.passed), total: fmt.number(checks.total)})}</bdi>
  </span>;
}

export function WorkerCheckBadges({worker: {whitespaceOk, checksSummary}}: {
  worker: Pick<WorkerCardItemSummary, 'whitespaceOk' | 'checksSummary'>;
}) {
  const {t} = useI18n();
  return <>
    {whitespaceOk != null && (
      <span className={`worker-pool-badge ${whitespaceOk ? 'status-completed' : 'status-verify_failed'}`}>
        {whitespaceOk ? t('workers.whitespacePass') : t('workers.whitespaceFail')}
      </span>
    )}
    {checksSummary && <WorkerChecksBadge checks={checksSummary} />}
  </>;
}

export function WorkerConfigMeta({config}: {config: NonNullable<WorkerCardItemSummary['resolvedConfig']>}) {
  const {t, fmt} = useI18n();
  const limit = (seconds: number) => seconds > 0 && seconds % 60 === 0
    ? t('taskTime.minutesOnly', {minutes: fmt.number(seconds / 60)})
    : t('workers.telemetry.sec', {s: fmt.number(seconds)});
  return <div className="worker-pool-config-meta">
    {config.wslDistro && <bdi dir="ltr">WSL: {config.wslDistro}</bdi>}
    <span>{t('workers.configTimeout')} <bdi dir="ltr">{limit(config.timeoutSeconds)}</bdi></span>
    <span>{t('workers.configIdle')} <bdi dir="ltr">{limit(config.idleTimeoutSeconds)}</bdi></span>
    <span>{t('workers.configToolIdle')} <bdi dir="ltr">{limit(config.toolIdleTimeoutSeconds)}</bdi></span>
    <bdi dir="ltr">{t('workers.configEnvCount', {count: config.envKeys.length})}</bdi>
  </div>;
}

export function isWorkerBatchActive(
  value: Pick<WorkerBatchCardSummary, 'status' | 'running' | 'queued' | 'workers'>,
): boolean {
  if (value.status === 'running' || value.status === 'stopping') return true;
  if ((value.running ?? 0) > 0 || (value.queued ?? 0) > 0) return true;
  return (
    Array.isArray(value.workers) &&
    value.workers.some(
      (w) => w.status === 'queued' || w.status === 'running' || w.status === 'stopping',
    )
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
  const isLive = isWorkerBatchActive(value);
  const [open, setOpen] = useState<boolean>(isLive);
  const prevLiveRef = useRef<{batchId: string; isLive: boolean}>({batchId: value.batchId, isLive});
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const prev = prevLiveRef.current;
    if (prev.batchId !== value.batchId) {
      prevLiveRef.current = {batchId: value.batchId, isLive};
      setOpen(isLive);
      return;
    }
    if (prev.isLive && !isLive) {
      setOpen(false);
    }
    prevLiveRef.current = {batchId: value.batchId, isLive};
  }, [value.batchId, isLive]);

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
  const batchShortId = shortBatchId(value.batchId);
  const timeWindow = formatBatchTimeWindow(value.createdAt, value.finishedAt, i18n.fmt);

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
          {batchShortId && (
            <span className="worker-pool-code worker-pool-batch-id" title={value.batchId}>
              <bdi dir="ltr">{batchShortId}</bdi>
            </span>
          )}
          <span className="worker-pool-meta">
            {t('workers.progress', {completed: value.completed, total: value.total})}
            {value.failed > 0 ? ` · ${t('workers.failedCount', {count: value.failed})}` : ''}
          </span>
          {timeWindow && (
            <span className="worker-pool-time" title={timeWindow.title}>
              <bdi dir="ltr">{timeWindow.start}</bdi>
              {timeWindow.end && (
                <>
                  <span className="worker-pool-time-arrow" aria-hidden="true">→</span>
                  <bdi dir="ltr">{timeWindow.end}</bdi>
                </>
              )}
            </span>
          )}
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
            const wLive = w.status === 'running' || w.status === 'stopping';
            const pending = wLive || w.status === 'queued';
            return (
              <div key={w.workerId} className="worker-pool-row">
                <div className="worker-pool-row-top">
                  <div className="worker-pool-row-title">
                    <span className="worker-pool-label"><bdi>{w.label}</bdi></span>
                    <span className={`worker-pool-badge status-${w.status}`}>
                      {workerStatusLabel(w.status, t)}
                    </span>
                    <WorkerIdentityBadges worker={w} pending={pending} />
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
                    <WorkerCheckBadges worker={w} />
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
                    {pending && post && (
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
                {w.resolvedConfig && <WorkerConfigMeta config={w.resolvedConfig} />}
                {wLive && w.telemetry && <WorkerTelemetryLine telemetry={w.telemetry} nowMs={nowMs} />}
                {w.errorMessage && <div className="worker-pool-error">{w.errorMessage}</div>}
                {w.summary && !pending && <div className="worker-pool-summary">{w.summary}</div>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
