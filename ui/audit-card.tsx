import React, {useEffect, useRef, useState} from 'react';
import type {SidecarAuditCardSummary, SidecarAuditRunRecord} from '../src/sidecar-audit-schema';
import {engineLabel} from './gemini-state';
import {useI18n, type I18nContextValue} from './i18n/index.ts';
import './audit-card.css';

export function isAuditActive(value: Pick<SidecarAuditCardSummary, 'status'>): boolean {
  return value.status === 'running' || value.status === 'stopping';
}

function formatElapsed(
  startedAt: string,
  finishedAt: string | null | undefined,
  nowMs: number | undefined,
  i18n: Pick<I18nContextValue, 't' | 'fmt'>,
): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '';
  const end = finishedAt ? Date.parse(finishedAt) : nowMs ?? Date.now();
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return i18n.t('audit.elapsedSec', {seconds: i18n.fmt.number(secs)});
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function buildFixDraft(card: SidecarAuditCardSummary, t: I18nContextValue['t']): string {
  const lines = [
    t('audit.fixDraftHeader', {
      model: card.modelLabel,
      round: card.round,
      maxRounds: card.maxRounds,
    }),
  ];
  for (const f of card.findings || []) {
    const loc = [f.file, f.lines].filter(Boolean).join(':');
    lines.push(`- [${f.severity}] ${f.title}${loc ? ` (${loc})` : ''}: ${f.issue}`);
  }
  return lines.join('\n');
}

export function ActiveAuditHeaderChip({
  value,
  onJump,
}: {
  value: SidecarAuditCardSummary;
  onJump: (auditId: string) => void;
}) {
  const i18n = useI18n();
  const {t} = i18n;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [value.auditId]);

  const elapsed = formatElapsed(value.startedAt, value.finishedAt, nowMs, i18n);
  const stopping = value.status === 'stopping';
  return (
    <button
      type="button"
      className="header-audit-pill"
      title={t('audit.jumpTitle', {
        model: value.modelLabel,
        round: value.round,
        maxRounds: value.maxRounds,
      })}
      onClick={() => onJump(value.auditId)}
    >
      <span className="sidecar-audit-dot" aria-hidden="true" />
      <span className="header-audit-pill-label">
        {stopping ? t('sessions.auditStopping') : t('audit.label')} &middot; <bdi>{value.modelLabel}</bdi>
      </span>
      {elapsed && <span className="header-audit-pill-timer">{elapsed}</span>}
    </button>
  );
}

type AuditSnapshot = Partial<
  Omit<SidecarAuditCardSummary, 'verdict' | 'workdir'> &
  Pick<SidecarAuditRunRecord, 'id' | 'verdictKind' | 'countP0' | 'countP1' | 'countP2' | 'workdir'>
> & {verdict?: SidecarAuditCardSummary['verdict'] | SidecarAuditRunRecord['verdict']};

function mergeAuditRecordIntoCard(
  base: SidecarAuditCardSummary,
  raw: AuditSnapshot,
): SidecarAuditCardSummary {
  if (!raw || typeof raw !== 'object') return base;
  const counts = {
    p0: typeof raw.countP0 === 'number' ? raw.countP0 : raw.counts?.p0 ?? base.counts.p0,
    p1: typeof raw.countP1 === 'number' ? raw.countP1 : raw.counts?.p1 ?? base.counts.p1,
    p2: typeof raw.countP2 === 'number' ? raw.countP2 : raw.counts?.p2 ?? base.counts.p2,
  };
  const verdict =
    raw.verdictKind !== undefined
      ? raw.verdictKind
      : typeof raw.verdict === 'string' || raw.verdict === null
        ? raw.verdict
        : base.verdict;
  const parsedVerdict = raw.verdict && typeof raw.verdict === 'object' ? raw.verdict : null;
  return {
    ...base,
    status: raw.status || base.status,
    verdict,
    counts,
    summary:
      typeof parsedVerdict?.summary === 'string'
        ? parsedVerdict.summary
        : typeof raw.summary === 'string'
          ? raw.summary
          : base.summary,
    findings: Array.isArray(parsedVerdict?.findings)
      ? parsedVerdict.findings
      : Array.isArray(raw.findings)
        ? raw.findings
        : base.findings,
    checksNotes:
      typeof parsedVerdict?.checksNotes === 'string'
        ? parsedVerdict.checksNotes
        : typeof raw.checksNotes === 'string'
          ? raw.checksNotes
          : base.checksNotes,
    errorMessage:
      raw.errorMessage !== undefined ? raw.errorMessage : base.errorMessage,
    gitDirtyChanged:
      typeof raw.gitDirtyChanged === 'boolean' ? raw.gitDirtyChanged : base.gitDirtyChanged,
    gitCanaryStatus:
      raw.gitCanaryStatus !== undefined ? raw.gitCanaryStatus : base.gitCanaryStatus,
    workdir: raw.workdir !== undefined ? raw.workdir ?? undefined : base.workdir,
    transcriptAttachmentId:
      raw.transcriptAttachmentId !== undefined
        ? raw.transcriptAttachmentId
        : base.transcriptAttachmentId,
    finishedAt: raw.finishedAt !== undefined ? raw.finishedAt : base.finishedAt,
  };
}

export function AuditCard({
  value,
  chatId,
  post,
  onInsertFixDraft,
  onRefreshState,
}: {
  value: SidecarAuditCardSummary;
  chatId: string;
  post?: (url: string, data: unknown) => Promise<{status?: SidecarAuditCardSummary['status']}>;
  onInsertFixDraft?: (text: string) => void;
  onRefreshState?: () => void | Promise<void>;
}) {
  const i18n = useI18n();
  const {t, fmt} = i18n;
  const propLive = isAuditActive(value);
  const [observedCard, setObservedCard] = useState<SidecarAuditCardSummary | null>(null);
  const card = !propLive ? value : observedCard?.auditId === value.auditId ? observedCard : value;
  const isLive = isAuditActive(card);
  const hasFindings = (card.counts.p0 + card.counts.p1 + card.counts.p2) > 0;
  const [open, setOpen] = useState<boolean>(isLive);
  const prevLiveRef = useRef<{auditId: string; isLive: boolean}>({auditId: card.auditId, isLive});
  const requestEpochRef = useRef(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [cancelling, setCancelling] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [cancelFeedback, setCancelFeedback] = useState<{
    message: string;
    retryable: boolean;
    uncertain: boolean;
  } | null>(null);

  useEffect(() => {
    setObservedCard(current => {
      if (!propLive || current?.auditId !== value.auditId) return null;
      // A late live update must not undo an observed finish before the parent catches up.
      return isAuditActive(current) ? null : current;
    });
  }, [value.auditId, value.status, value.finishedAt, value.transcriptAttachmentId, value.verdict, propLive]);

  useEffect(() => () => {
    requestEpochRef.current += 1;
  }, []);

  useEffect(() => {
    requestEpochRef.current += 1;
    setCancelling(false);
    setCancelFeedback(null);
    setRefreshing(false);
  }, [value.auditId, propLive]);

  useEffect(() => {
    const prev = prevLiveRef.current;
    if (prev.auditId !== card.auditId) {
      requestEpochRef.current += 1;
      prevLiveRef.current = {auditId: card.auditId, isLive};
      setOpen(isLive);
      return;
    }
    if (prev.isLive && !isLive) {
      requestEpochRef.current += 1;
      setOpen(false);
    }
    prevLiveRef.current = {auditId: card.auditId, isLive};
  }, [card.auditId, isLive]);

  useEffect(() => {
    if (!isLive) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isLive]);

  const tone = isLive
    ? 'running'
    : card.status === 'completed'
      ? card.verdict === 'approved' && !card.gitDirtyChanged
        ? 'approved'
        : card.verdict === 'blocked' || card.counts.p0 > 0 || card.gitDirtyChanged
          ? 'danger'
          : 'warning'
      : card.status === 'cancelled'
        ? 'muted'
        : 'danger';

  const statusText =
    card.status === 'running'
      ? t('audit.status.running')
      : card.status === 'stopping'
        ? t('audit.status.stopping')
        : card.status === 'cancelled'
          ? t('audit.status.cancelled')
          : card.status === 'timeout'
            ? t('audit.status.timeout')
            : card.status === 'failed_parse'
              ? t('audit.status.failed_parse')
              : card.status === 'failed'
                ? t('audit.status.failed')
                : card.verdict === 'approved'
                  ? t('audit.status.approved')
                  : card.verdict === 'blocked'
                    ? t('audit.status.blocked')
                    : t('audit.status.changes_requested');

  const elapsed = formatElapsed(card.startedAt, card.finishedAt, nowMs, i18n);

  function isCurrentLiveAudit(epoch: number) {
    return (
      epoch === requestEpochRef.current &&
      prevLiveRef.current.auditId === card.auditId &&
      prevLiveRef.current.isLive
    );
  }

  async function refreshAuditState() {
    if (refreshing) return;
    const epoch = requestEpochRef.current;
    setRefreshing(true);
    try {
      if (onRefreshState) {
        await onRefreshState();
      } else if (typeof fetch === 'function') {
        const res = await fetch(`/api/conversations/${encodeURIComponent(chatId)}/audits`, {
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (res.ok) {
          const data: {audits?: AuditSnapshot[]} = await res.json();
          if (!isCurrentLiveAudit(epoch)) return;
          const match = Array.isArray(data?.audits)
            ? data.audits.find((a) => a?.id === card.auditId || a?.auditId === card.auditId)
            : null;
          if (match) {
            const hydrated = mergeAuditRecordIntoCard(card, match);
            setObservedCard(hydrated);
            if (!isAuditActive(hydrated)) {
              setCancelling(false);
              setCancelFeedback(null);
            }
          }
        }
      }
    } catch {
      // Keep feedback visible if refresh fails
    } finally {
      if (epoch === requestEpochRef.current) setRefreshing(false);
    }
  }

  async function cancelAudit() {
    if (!post || cancelling || !isLive) return;
    const epoch = requestEpochRef.current;
    setCancelling(true);
    setCancelFeedback(null);
    try {
      const res = await post(
        `/conversations/${encodeURIComponent(chatId)}/audits/${encodeURIComponent(card.auditId)}/cancel`,
        {},
      );
      if (!isCurrentLiveAudit(epoch)) return;
      if (res?.status && res.status !== 'running') {
        if (res.status === 'stopping' || res.status === 'cancelled') {
          setObservedCard({...card, status: res.status});
          if (res.status !== 'stopping') setCancelling(false);
        } else {
          // Audit already completed/failed before cancel arrived: hydrate full verdict, summary, and transcript!
          setCancelling(false);
          await refreshAuditState();
        }
      }
    } catch (error) {
      if (!isCurrentLiveAudit(epoch)) return;
      const err = error as Record<string, unknown> | null;
      const rawMsg =
        err instanceof Error && err.message
          ? err.message
          : typeof err?.error === 'string' && err.error
            ? err.error
            : t('audit.cancelFailed');
      const notAccepted = Boolean(err?.notAccepted);
      const status = Number(err?.status || 0);
      const retryable = Boolean(err?.retryable) || status === 503 || notAccepted;
      const uncertain =
        !notAccepted &&
        (status === 0 ||
          err?.uncertain === true ||
          Boolean(err?.requestFailure) ||
          err?.name === 'TimeoutError' ||
          err?.name === 'AbortError' ||
          /confirm|unconfirmed|timeout|timed out|network/i.test(rawMsg));
      setCancelFeedback({
        message: rawMsg,
        retryable,
        uncertain,
      });
      setCancelling(false);
      if (uncertain) {
        void refreshAuditState();
      }
    }
  }

  return (
    <section
      className={`sidecar-audit-card tone-${tone}${open ? ' is-open' : ''}${isLive ? ' is-live' : ''}`}
      data-audit-id={card.auditId}
      data-audit-status={card.status}
      aria-label={t('audit.cardAria', {model: card.modelLabel})}
    >
      <div
        className="sidecar-audit-head"
        onClick={(e) => {
          if ((e.target as HTMLElement | null)?.closest('button, a')) return;
          setOpen((v) => !v);
        }}
      >
        <button
          type="button"
          className="sidecar-audit-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="sidecar-audit-dot" aria-hidden="true" />
          <span className="sidecar-audit-title">
            {t('audit.label')} &middot; <bdi>{card.modelLabel}</bdi>
          </span>
          <span className="sidecar-audit-meta">
            {engineLabel(card.engine)}
            {card.effort ? ` \u00b7 ${card.effort}` : ''}
            {t('audit.roundMeta', {round: fmt.number(card.round), maxRounds: fmt.number(card.maxRounds)})}
          </span>
          {elapsed && (
            <span className={`sidecar-audit-timer${isLive ? ' live' : ''}`} aria-label={t('audit.durationAria', {elapsed})}>
              {elapsed}
            </span>
          )}
          <span className="sidecar-audit-badges">
            {card.status === 'completed' && card.verdict === 'approved' && !hasFindings ? (
              <span className="sidecar-audit-badge ok">&#10003; {statusText} &middot; 0/0/0</span>
            ) : (
              <span className={`sidecar-audit-badge ${tone === 'danger' ? 'p0' : tone === 'warning' ? 'p1' : 'p2'}`}>
                {statusText}
              </span>
            )}
            {card.counts.p0 > 0 && <span className="sidecar-audit-badge p0">{fmt.number(card.counts.p0)} P0</span>}
            {card.counts.p1 > 0 && <span className="sidecar-audit-badge p1">{fmt.number(card.counts.p1)} P1</span>}
            {card.counts.p2 > 0 && <span className="sidecar-audit-badge p2">{fmt.number(card.counts.p2)} P2</span>}
            {card.gitDirtyChanged && <span className="sidecar-audit-badge canary">{t('audit.gitDirtyBadge')}</span>}
          </span>
        </button>

        <div className="sidecar-audit-head-actions">
          {isLive && post && (
            <button
              type="button"
              className="sidecar-audit-cancel-btn"
              disabled={cancelling || card.status === 'stopping'}
              onClick={(e) => {
                e.stopPropagation();
                void cancelAudit();
              }}
            >
              {cancelling || card.status === 'stopping' ? t('audit.cancelling') : t('common.cancel')}
            </button>
          )}
          <button
            type="button"
            className="sidecar-audit-chevron-btn"
            aria-expanded={open}
            aria-label={open ? t('audit.collapseAria') : t('audit.expandAria')}
            title={open ? t('audit.collapseTitle') : t('audit.expandTitle')}
            onClick={(e) => {
              e.stopPropagation();
              setOpen((v) => !v);
            }}
          >
            <svg
              className="sidecar-audit-chevron"
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        </div>
      </div>

      {cancelFeedback && isLive && (
        <div className="sidecar-audit-cancel-feedback" role="alert">
          <span className="sidecar-audit-cancel-feedback-text">{cancelFeedback.message}</span>
          <div className="sidecar-audit-cancel-feedback-actions">
            {post && (
              <button
                type="button"
                className="sidecar-audit-action-btn"
                disabled={cancelling}
                onClick={() => void cancelAudit()}
              >
                {t('audit.retryCancel')}
              </button>
            )}
            <button
              type="button"
              className="sidecar-audit-action-btn"
              disabled={refreshing}
              onClick={() => void refreshAuditState()}
            >
              {refreshing ? t('engines.checkingShort') : t('audit.checkState')}
            </button>
          </div>
        </div>
      )}

      {open && (
        <div className="sidecar-audit-body">
          {isLive && (
            <p className="sidecar-audit-live-note">
              {card.initiator === 'agent' ? t('audit.liveNoteAgent') : t('audit.liveNoteManual')}
            </p>
          )}
          {card.goal && (
            <p className="sidecar-audit-meta" style={{margin: 0}}>
              {t('audit.goalMeta', {goal: card.goal})}
            </p>
          )}
          {card.workdir && (
            <p className="sidecar-audit-meta" style={{margin: 0}}>
              {t('audit.workdirMeta')}<code dir="ltr">{card.workdir}</code>
            </p>
          )}
          {card.gitDirtyChanged && (
            <p className="sidecar-audit-canary-warn" role="alert">
              {t('audit.gitCanaryWarn')}
            </p>
          )}
          {!isLive && !card.gitDirtyChanged && card.gitCanaryStatus === 'unavailable' && (
            <p className="sidecar-audit-meta" style={{margin: 0}}>
              {t('audit.gitCanaryUnavailable')}
            </p>
          )}
          {card.summary && <p className="sidecar-audit-summary">{card.summary}</p>}
          {card.errorMessage && <p className="sidecar-audit-error">{card.errorMessage}</p>}
          {card.findings && card.findings.length > 0 && (
            <ul className="sidecar-audit-findings">
              {card.findings.map((f) => {
                const loc = [f.file, f.lines].filter(Boolean).join(':');
                return (
                  <li key={f.id} className="sidecar-audit-finding">
                    <div className="sidecar-audit-finding-head">
                      <span className={`sidecar-audit-badge ${f.severity.toLowerCase()}`}>{f.severity}</span>
                      <strong>{f.title}</strong>
                      {loc && <span className="sidecar-audit-finding-loc" dir="ltr">{loc}</span>}
                    </div>
                    <p>{f.issue}</p>
                    {f.evidence && <p className="sidecar-audit-meta">{t('audit.evidenceMeta', {evidence: f.evidence})}</p>}
                    {f.suggestedFix && <p className="sidecar-audit-finding-fix">{t('audit.suggestedFix', {fix: f.suggestedFix})}</p>}
                  </li>
                );
              })}
            </ul>
          )}
          {card.checksNotes && (
            <p className="sidecar-audit-meta" style={{margin: 0}}>
              {t('audit.checksMeta', {notes: card.checksNotes})}
            </p>
          )}
          <div className="sidecar-audit-footer">
            {card.transcriptAttachmentId ? (
              <a
                className="sidecar-audit-link"
                href={`/api/files/${encodeURIComponent(card.transcriptAttachmentId)}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t('audit.downloadLog')}
              </a>
            ) : (
              <span />
            )}
            {onInsertFixDraft && card.status === 'completed' && hasFindings && (
              <button
                type="button"
                className="sidecar-audit-action-btn"
                onClick={() => onInsertFixDraft(buildFixDraft(card, t))}
              >
                {t('audit.insertFixDraft')}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
