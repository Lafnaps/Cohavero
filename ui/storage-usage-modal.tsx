import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  ManagedAllocationUsage,
  ProjectStorageUsage,
  SharedZoneUsage,
  StorageUsageSnapshot,
} from '../src/storage-usage.ts';
import type {
  QuarantineApplyResult,
  QuarantineListItem,
  QuarantinePurgeResult,
  QuarantineRestoreResult,
} from '../src/storage-quarantine.ts';
import { isImeComposing, useI18n } from './i18n/index.ts';
import { containModalTab } from './modal-focus.ts';
import './storage-usage-modal.css';

export type StorageTabId = 'projects' | 'outside' | 'quarantine';
type SortMode = 'total' | 'reclaimable' | 'work' | 'alerts';

type ConfirmState =
  | { kind: 'quarantine-item'; allocationId: string; label: string }
  | { kind: 'quarantine-project'; projectKey: string; allocationIds: string[]; count: number; bytes: number }
  | { kind: 'purge-expired'; quarantineIds: string[]; count: number; bytes: number }
  | { kind: 'purge-early'; quarantineId: string }
  | null;

interface FeedbackState {
  tone: 'ok' | 'error';
  text: string;
}

export interface StorageUsageModalProps {
  api: (path: string) => Promise<any>;
  post: (path: string, body?: any) => Promise<any>;
  onClose: () => void;
  onOpenChat?: (conversationId: string) => void;
  initialSnapshot?: StorageUsageSnapshot;
  initialTab?: StorageTabId;
}

function projectAlertCount(p: ProjectStorageUsage): number {
  return p.outOfBoundsWrites.length + p.vault.warningsCount + p.unmarkedWork.items.length;
}

function barPercent(part: number, total: number): string {
  if (!total || part <= 0) return '0%';
  const pct = Math.max(0.5, (part / total) * 100);
  return `${Math.min(100, pct).toFixed(2)}%`;
}

export function StorageUsagePanel({
  api,
  post,
  onClose,
  onOpenChat,
  initialSnapshot,
  initialTab = 'projects',
}: StorageUsageModalProps) {
  const { t, fmt: format } = useI18n();
  const [snapshot, setSnapshot] = useState<StorageUsageSnapshot | null>(initialSnapshot ?? null);
  const [loading, setLoading] = useState(!initialSnapshot);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<StorageTabId>(initialTab);
  const [search, setSearch] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('total');
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const first = initialSnapshot?.projects[0]?.projectKey;
    return first ? { [first]: true } : {};
  });
  const [matchesOnlyByZone, setMatchesOnlyByZone] = useState<Record<string, boolean>>({});
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSnapshot = useCallback(
    async (opts?: { refresh?: boolean; deep?: boolean }) => {
      setLoading(true);
      setLoadError(null);
      setConfirmState(null);
      try {
        const qs = new URLSearchParams();
        if (opts?.refresh) qs.set('refresh', '1');
        if (opts?.deep) qs.set('deep', '1');
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const data = (await api(`/storage/usage${suffix}`)) as StorageUsageSnapshot;
        setSnapshot(data);
        if (data?.projects?.length) {
          setExpanded((prev) =>
            Object.keys(prev).length === 0 ? { [data.projects[0].projectKey]: true } : prev,
          );
        }
      } catch (err: any) {
        setLoadError(String(err?.message || err));
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    if (!initialSnapshot) {
      void loadSnapshot();
    }
  }, [initialSnapshot]);

  const copyPath = useCallback((filePath: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(filePath);
      }
      setCopiedPath(filePath);
      setTimeout(() => {
        setCopiedPath((prev) => (prev === filePath ? null : prev));
      }, 1500);
    } catch {}
  }, []);

  const openChat = useCallback(
    (conversationId: string) => {
      if (!onOpenChat || !conversationId) return;
      onOpenChat(conversationId);
      onClose();
    },
    [onOpenChat, onClose],
  );

  const executeTrackedStorageJob = useCallback(
    async <T,>(
      jobPayload: Record<string, unknown>,
    ): Promise<{ status: 'completed'; result: T } | { status: 'cancelled'; result?: T }> => {
      const started = await post('/storage/quarantine/jobs', jobPayload);
      const jobId = typeof started?.jobId === 'string' && started.jobId ? started.jobId : null;
      if (!jobId) {
        return { status: 'completed', result: started as T };
      }
      if (mountedRef.current) setActiveJobId(jobId);
      try {
        while (mountedRef.current) {
          if (started?.status && started.status !== 'running' && started.jobId === jobId) {
            if (started.status === 'completed') return { status: 'completed', result: started.result as T };
            if (started.status === 'cancelled') return { status: 'cancelled', result: started.result as T };
            throw new Error(String(started.error || 'Storage job failed'));
          }
          await new Promise((r) => setTimeout(r, 350));
          if (!mountedRef.current) return { status: 'cancelled' };
          const cur = await api(`/storage/quarantine/jobs/${encodeURIComponent(jobId)}`);
          if (cur?.status === 'completed') {
            return { status: 'completed', result: cur.result as T };
          }
          if (cur?.status === 'cancelled') {
            return { status: 'cancelled', result: cur.result as T };
          }
          if (cur?.status === 'failed') {
            throw new Error(String(cur?.error || 'Storage job failed'));
          }
        }
        return { status: 'cancelled' };
      } finally {
        if (mountedRef.current) setActiveJobId(null);
      }
    },
    [api, post],
  );

  const cancelActiveJob = useCallback(async () => {
    if (!activeJobId) return;
    try {
      await post(`/storage/quarantine/jobs/${encodeURIComponent(activeJobId)}/cancel`, {});
    } catch {}
  }, [activeJobId, post]);

  const runQuarantineApply = useCallback(
    async (payload: { allocationIds?: string[]; projectKey?: string }) => {
      setBusyAction('quarantine');
      setFeedback(null);
      setConfirmState(null);
      try {
        const outcome = await executeTrackedStorageJob<QuarantineApplyResult>({
          action: 'apply',
          ...payload,
        });
        if (!mountedRef.current) return;
        if (outcome.status === 'cancelled') {
          setFeedback({ tone: 'error', text: t('storageUsage.jobCancelled') });
        } else {
          const res = outcome.result;
          setFeedback({
            tone: res.errors.length > 0 && res.quarantined.length === 0 ? 'error' : 'ok',
            text: t('storageUsage.feedbackQuarantined', {
              count: format.number(res.quarantined.length),
              size: format.bytes(res.totalQuarantinedBytes),
              skipped: format.number(res.skipped.length),
              errors: format.number(res.errors.length),
            }),
          });
        }
        await loadSnapshot({ refresh: true });
      } catch (err: any) {
        if (mountedRef.current) {
          setFeedback({
            tone: 'error',
            text: t('storageUsage.reconcilingState', { error: String(err?.message || err) }),
          });
          await loadSnapshot({ refresh: true });
        }
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [executeTrackedStorageJob, loadSnapshot, t, format],
  );

  const runRestore = useCallback(
    async (quarantineId: string) => {
      setBusyAction(`restore:${quarantineId}`);
      setFeedback(null);
      setConfirmState(null);
      try {
        const outcome = await executeTrackedStorageJob<QuarantineRestoreResult>({
          action: 'restore',
          quarantineId,
        });
        if (!mountedRef.current) return;
        if (outcome.status === 'cancelled') {
          setFeedback({ tone: 'error', text: t('storageUsage.jobCancelled') });
        } else {
          const res = outcome.result;
          setFeedback({
            tone: 'ok',
            text: t('storageUsage.feedbackRestored', {
              path: res.restoredPath,
              files: format.number(res.files),
              hashes: format.number(res.verifiedFileHashes),
            }),
          });
        }
        await loadSnapshot({ refresh: true });
      } catch (err: any) {
        if (mountedRef.current) {
          setFeedback({
            tone: 'error',
            text: t('storageUsage.reconcilingState', { error: String(err?.message || err) }),
          });
          await loadSnapshot({ refresh: true });
        }
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [executeTrackedStorageJob, loadSnapshot, t, format],
  );

  const runPurge = useCallback(
    async (payload: { quarantineIds?: string[]; confirmEarlyPurge?: boolean }) => {
      setBusyAction('purge');
      setFeedback(null);
      setConfirmState(null);
      try {
        const outcome = await executeTrackedStorageJob<QuarantinePurgeResult>({
          action: 'purge',
          ...payload,
        });
        if (!mountedRef.current) return;
        if (outcome.status === 'cancelled') {
          setFeedback({ tone: 'error', text: t('storageUsage.jobCancelled') });
        } else {
          const res = outcome.result;
          setFeedback({
            tone: res.errors.length > 0 && res.purged.length === 0 ? 'error' : 'ok',
            text: t('storageUsage.feedbackPurged', {
              count: format.number(res.purged.length),
              size: format.bytes(res.freedBytes),
              skipped: format.number(res.skipped.length),
              errors: format.number(res.errors.length),
            }),
          });
        }
        await loadSnapshot({ refresh: true });
      } catch (err: any) {
        if (mountedRef.current) {
          setFeedback({
            tone: 'error',
            text: t('storageUsage.reconcilingState', { error: String(err?.message || err) }),
          });
          await loadSnapshot({ refresh: true });
        }
      } finally {
        if (mountedRef.current) setBusyAction(null);
      }
    },
    [executeTrackedStorageJob, loadSnapshot, t, format],
  );

  const filteredProjects = useMemo(() => {
    const list = snapshot?.projects ?? [];
    const q = search.trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (p) =>
            p.projectKey.toLowerCase().includes(q) ||
            p.displayName.toLowerCase().includes(q),
        )
      : list;
    return [...filtered].sort((a, b) => {
      if (sortMode === 'reclaimable') {
        return b.reclaimableCacheBytes - a.reclaimableCacheBytes || b.totalBytes - a.totalBytes;
      }
      if (sortMode === 'work') {
        return (
          b.managedWorkBytes +
          b.unmarkedWorkBytes -
          (a.managedWorkBytes + a.unmarkedWorkBytes) || b.totalBytes - a.totalBytes
        );
      }
      if (sortMode === 'alerts') {
        return projectAlertCount(b) - projectAlertCount(a) || b.totalBytes - a.totalBytes;
      }
      return b.totalBytes - a.totalBytes || a.projectKey.localeCompare(b.projectKey);
    });
  }, [snapshot, search, sortMode]);

  const outsideCount = useMemo(() => {
    if (!snapshot) return 0;
    return snapshot.summary.totalSharedZoneMatches + snapshot.summary.totalUnmatchedCacheDirs;
  }, [snapshot]);

  const modeLabel =
    snapshot?.storageMode === 'strict'
      ? t('storageUsage.modeStrict')
      : t('storageUsage.modePortable');

  const renderAllocationRow = (item: ManagedAllocationUsage, isCache: boolean) => {
    const classLabel =
      item.dataClass === 'cache_run_temp'
        ? t('storageUsage.classRunTemp')
        : item.dataClass === 'cache_task_scratch'
          ? t('storageUsage.classScratch')
          : t('storageUsage.classWork');
    const stateLabel = item.eligibleForQuarantine
      ? t('storageUsage.stateReady')
      : item.state === 'active'
        ? t('storageUsage.stateActive')
        : item.state === 'open'
          ? t('storageUsage.stateOpen')
          : item.state === 'uncertain_reconcile'
            ? t('storageUsage.stateUncertain')
            : item.state === 'closed_error'
              ? t('storageUsage.stateClosedError')
              : item.state === 'quarantined'
                ? t('storageUsage.stateQuarantined')
                : item.state === 'rollback_recovery'
                  ? t('storageUsage.stateRollbackRecovery')
                  : item.state === 'purged'
                    ? t('storageUsage.statePurged')
                    : t('storageUsage.stateClosed');
    const stateTone = item.eligibleForQuarantine
      ? ' ready'
      : item.state === 'uncertain_reconcile' ||
          item.state === 'closed_error' ||
          item.state === 'rollback_recovery'
        ? ' warn'
        : item.state === 'open' || item.state === 'active'
          ? ' good'
          : '';
    const isConfirming =
      confirmState?.kind === 'quarantine-item' && confirmState.allocationId === item.allocationId;

    return (
      <div className="storage-item-row" key={item.allocationId}>
        <div className="storage-item-top">
          <div className="storage-item-meta">
            <strong>{item.laneKey}</strong>
            <span className="storage-pill">{classLabel}</span>
            <span className={`storage-pill${stateTone}`}>
              {stateLabel}
            </span>
            {item.ageDays !== null && (
              <span className="storage-pill">
                {t('storageUsage.ageDays', { days: format.number(item.ageDays) })}
              </span>
            )}
            {item.reviewDue && (
              <span className="storage-pill warn">
                {t('storageUsage.badgeReviewDue', { count: '1' })}
              </span>
            )}
            {isCache && !item.eligibleForQuarantine && item.quarantineBlockedReason && (
              <span className="storage-pill">
                {t('storageUsage.blockedPrefix', { reason: item.quarantineBlockedReason })}
              </span>
            )}
          </div>
          <div className="storage-item-size">
            {format.bytes(item.bytes)} · {t('storageUsage.filesCount', { count: format.number(item.files) })}
          </div>
        </div>

        <div className="storage-path-row">
          <code className="storage-path" dir="ltr">
            <bdi>{item.path}</bdi>
          </code>
          <div className="storage-item-actions">
            <button
              type="button"
              className="storage-action-btn"
              onClick={() => copyPath(item.path)}
            >
              {copiedPath === item.path ? t('common.copied') : t('storageUsage.copyPath')}
            </button>
            {onOpenChat && item.conversationId && (
              <button
                type="button"
                className="storage-action-btn"
                onClick={() => openChat(item.conversationId)}
              >
                {t('storageUsage.openChat')}
              </button>
            )}
            {isCache && item.eligibleForQuarantine && (
              <button
                type="button"
                className="storage-action-btn primary"
                disabled={busyAction !== null}
                onClick={() =>
                  setConfirmState({
                    kind: 'quarantine-item',
                    allocationId: item.allocationId,
                    label: item.path,
                  })
                }
              >
                {t('storageUsage.quarantineBtn')}
              </button>
            )}
          </div>
        </div>

        {isConfirming && (
          <div className="storage-confirm-inline">
            <span>{t('storageUsage.confirmQuarantine')}</span>
            <div className="storage-item-actions">
              <button
                type="button"
                className="storage-action-btn primary"
                disabled={busyAction !== null}
                onClick={() => void runQuarantineApply({ allocationIds: [item.allocationId] })}
              >
                {busyAction ? t('storageUsage.working') : t('storageUsage.confirmAction')}
              </button>
              <button
                type="button"
                className="storage-action-btn"
                onClick={() => setConfirmState(null)}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderZone = (zone: SharedZoneUsage) => {
    const onlyMatches = matchesOnlyByZone[zone.id] ?? zone.probableMatchCount > 0;
    const shownItems = onlyMatches
      ? zone.items.filter((it) => it.attribution === 'heuristic_name_match')
      : zone.items;

    return (
      <section className="storage-zone-card" key={zone.id}>
        <div className="storage-zone-head">
          <div>
            <strong>{zone.label}</strong>
            <div className="storage-head-sub">
              <code className="storage-path" dir="ltr">
                <bdi>{zone.path}</bdi>
              </code>
            </div>
            <div className="storage-note">
              {zone.exists
                ? t('storageUsage.zoneMeta', {
                    items: format.number(zone.totalItems),
                    size: format.bytes(zone.totalBytes),
                    recent: format.number(zone.recent7dCount),
                    matches: format.number(zone.probableMatchCount),
                  })
                : t('storageUsage.zoneMissing')}
            </div>
          </div>
          <div className="storage-item-actions">
            {zone.exists && zone.probableMatchCount > 0 && (
              <button
                type="button"
                className="storage-action-btn"
                onClick={() =>
                  setMatchesOnlyByZone((prev) => ({ ...prev, [zone.id]: !onlyMatches }))
                }
              >
                {onlyMatches ? t('storageUsage.outsideShowAll') : t('storageUsage.outsideMatchesOnly')}
              </button>
            )}
            <button
              type="button"
              className="storage-action-btn"
              onClick={() => copyPath(zone.path)}
            >
              {copiedPath === zone.path ? t('common.copied') : t('storageUsage.copyPath')}
            </button>
          </div>
        </div>
        {zone.exists && (
          <div className="storage-zone-body">
            {shownItems.length === 0 ? (
              <div className="storage-note">{t('storageUsage.zoneEmpty')}</div>
            ) : (
              shownItems.map((it) => {
                const originLabel =
                  it.originHint === 'browser_download'
                    ? t('storageUsage.originBrowser')
                    : it.originHint === 'local_write'
                      ? t('storageUsage.originLocal')
                      : t('storageUsage.originUnknown');
                return (
                  <div className="storage-item-row" key={it.path}>
                    <div className="storage-item-top">
                      <div className="storage-item-meta">
                        <strong>{it.name}</strong>
                        <span
                          className={`storage-pill${it.attribution === 'heuristic_name_match' ? ' warn' : ''}`}
                        >
                          {it.attribution === 'heuristic_name_match' && it.probableProjectKey
                            ? t('storageUsage.attrHeuristic', { project: it.probableProjectKey })
                            : t('storageUsage.attrUnknown')}
                        </span>
                        <span className="storage-pill">{originLabel}</span>
                      </div>
                      <div className="storage-item-size">
                        {format.bytes(it.bytes)} · {format.dateTime(it.mtimeUtc, 'shortDate')}
                      </div>
                    </div>
                    <div className="storage-path-row">
                      <code className="storage-path" dir="ltr">
                        <bdi>{it.path}</bdi>
                      </code>
                      <button
                        type="button"
                        className="storage-action-btn"
                        onClick={() => copyPath(it.path)}
                      >
                        {copiedPath === it.path ? t('common.copied') : t('storageUsage.copyPath')}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>
    );
  };

  const renderQuarantineItem = (item: QuarantineListItem) => {
    const isConfirmEarly =
      confirmState?.kind === 'purge-early' && confirmState.quarantineId === item.quarantineId;
    return (
      <div className="storage-q-card" key={item.quarantineId}>
        <div className="storage-item-top">
          <div className="storage-item-meta">
            <strong>
              {item.projectKey} / {item.laneKey}
            </strong>
            <span className="storage-pill">
              {item.dataClass === 'cache_run_temp'
                ? t('storageUsage.classRunTemp')
                : t('storageUsage.classScratch')}
            </span>
            {item.recoveryProtected && (
              <span className="storage-pill warn">
                {t('storageUsage.quarantineRecoveryBadge')}
              </span>
            )}
            {item.expired && (
              <span className="storage-pill warn">{t('storageUsage.quarantineExpiredBadge')}</span>
            )}
            {!item.payloadExists && (
              <span className="storage-pill danger">
                {t('storageUsage.quarantineMissingPayload')}
              </span>
            )}
            <span className="storage-pill">
              {t('storageUsage.quarantineMovedAt', {
                date: format.dateTime(item.quarantinedAtUtc, 'shortDate'),
              })}
            </span>
            <span className="storage-pill">
              {t('storageUsage.quarantineExpiresAt', {
                date: format.dateTime(item.expiresAtUtc, 'shortDate'),
              })}
            </span>
          </div>
          <div className="storage-item-size">
            {format.bytes(item.bytes)} · {t('storageUsage.filesCount', { count: format.number(item.files) })}
          </div>
        </div>
        <div className="storage-path-row">
          <code className="storage-path" dir="ltr">
            <bdi>{item.originalPath}</bdi>
          </code>
          <div className="storage-item-actions">
            <button
              type="button"
              className="storage-action-btn"
              onClick={() => copyPath(item.originalPath)}
            >
              {copiedPath === item.originalPath ? t('common.copied') : t('storageUsage.copyPath')}
            </button>
            <button
              type="button"
              className="storage-action-btn success"
              disabled={busyAction !== null || !item.payloadExists}
              onClick={() => void runRestore(item.quarantineId)}
            >
              {busyAction === `restore:${item.quarantineId}`
                ? t('storageUsage.working')
                : t('storageUsage.restoreBtn')}
            </button>
            <button
              type="button"
              className="storage-action-btn danger"
              disabled={busyAction !== null || item.recoveryProtected}
              onClick={() =>
                setConfirmState({ kind: 'purge-early', quarantineId: item.quarantineId })
              }
            >
              {t('storageUsage.purgeNowBtn')}
            </button>
          </div>
        </div>
        {isConfirmEarly && (
          <div className="storage-confirm-inline">
            <span>{t('storageUsage.confirmPurgeEarly')}</span>
            <div className="storage-item-actions">
              <button
                type="button"
                className="storage-action-btn danger"
                disabled={busyAction !== null}
                onClick={() =>
                  void runPurge({
                    quarantineIds: [item.quarantineId],
                    confirmEarlyPurge: true,
                  })
                }
              >
                {busyAction ? t('storageUsage.working') : t('storageUsage.confirmAction')}
              </button>
              <button
                type="button"
                className="storage-action-btn"
                onClick={() => setConfirmState(null)}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="storage-head">
        <div className="storage-head-title">
          <h2>{t('storageUsage.title')}</h2>
          {snapshot && (
            <div className="storage-head-sub">
              <span>
                {t('storageUsage.subtitle', {
                  host: snapshot.host,
                  mode: modeLabel,
                  time: format.dateTime(snapshot.capturedAtUtc, 'dateTimeShort'),
                })}
              </span>
              {snapshot.truncated && (
                <span className="storage-pill warn">{t('storageUsage.truncatedBadge')}</span>
              )}
            </div>
          )}
        </div>
        <div className="storage-head-actions">
          {activeJobId && (
            <button
              type="button"
              className="storage-action-btn danger"
              onClick={() => void cancelActiveJob()}
            >
              {t('storageUsage.cancelJob')}
            </button>
          )}
          <button
            type="button"
            disabled={loading || busyAction !== null}
            onClick={() => void loadSnapshot({ refresh: true })}
          >
            {t('storageUsage.refresh')}
          </button>
          <button
            type="button"
            disabled={loading || busyAction !== null}
            onClick={() => void loadSnapshot({ refresh: true, deep: true })}
          >
            {t('storageUsage.deepScan')}
          </button>
          <button type="button" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>

      <div className="storage-body">
        {loadError && (
          <div role="alert" className="storage-banner error">
            {t('storageUsage.loadError', { error: loadError })}
          </div>
        )}

        {snapshot?.storageWarning && (
          <div role="alert" className="storage-banner warn">
            {t('storageUsage.policyWarning', { warning: snapshot.storageWarning })}
          </div>
        )}

        {feedback && (
          <div role="status" className={`storage-banner ${feedback.tone}`}>
            {feedback.text}
          </div>
        )}

        {loading && !snapshot && (
          <div role="status" className="storage-empty">
            {t('storageUsage.scanning')}
          </div>
        )}

        {snapshot && (
          <>
            <div className="storage-kpis">
              <div className="storage-kpi">
                <div className="storage-kpi-label">{t('storageUsage.kpiManagedCache')}</div>
                <div className="storage-kpi-value">
                  {format.bytes(snapshot.summary.totalManagedCacheBytes)}
                </div>
                <div className="storage-kpi-sub">
                  {t('storageUsage.kpiReclaimable', {
                    size: format.bytes(snapshot.summary.totalReclaimableCacheBytes),
                    count: format.number(snapshot.summary.totalReclaimableCacheCount),
                  })}
                </div>
              </div>

              <div className="storage-kpi">
                <div className="storage-kpi-label">{t('storageUsage.kpiManagedWork')}</div>
                <div className="storage-kpi-value">
                  {format.bytes(snapshot.summary.totalManagedWorkBytes)}
                </div>
                <div className="storage-kpi-sub">
                  {t('storageUsage.kpiWorkPreserved', {
                    count: format.number(snapshot.summary.totalUnmarkedWorkCount),
                  })}
                </div>
              </div>

              <div className="storage-kpi">
                <div className="storage-kpi-label">{t('storageUsage.kpiQuarantine')}</div>
                <div className="storage-kpi-value">
                  {format.bytes(snapshot.quarantine.usedBytes)}
                </div>
                <div className="storage-kpi-sub">
                  {t('storageUsage.kpiQuarantineSub', {
                    count: format.number(snapshot.quarantine.itemCount),
                    expired: format.number(snapshot.quarantine.expiredCount),
                    cap: format.bytes(snapshot.quarantine.maxQuarantineBytes),
                  })}
                </div>
              </div>

              <div className="storage-kpi">
                <div className="storage-kpi-label">{t('storageUsage.kpiOutside')}</div>
                <div className="storage-kpi-value">
                  {format.bytes(snapshot.summary.totalSharedZoneBytes)}
                </div>
                <div className="storage-kpi-sub">
                  {t('storageUsage.kpiOutsideSub', {
                    matches: format.number(snapshot.summary.totalSharedZoneMatches),
                    unmatched: format.number(snapshot.summary.totalUnmatchedCacheDirs),
                  })}
                </div>
              </div>

              <div className="storage-kpi">
                <div className="storage-kpi-label">{t('storageUsage.kpiAlerts')}</div>
                <div className="storage-kpi-value">
                  {format.number(
                    snapshot.summary.totalOutOfBoundsWrites + snapshot.summary.totalVaultWarnings,
                  )}
                </div>
                <div className="storage-kpi-sub">
                  {t('storageUsage.kpiAlertsSub', {
                    oob: format.number(snapshot.summary.totalOutOfBoundsWrites),
                    vault: format.number(snapshot.summary.totalVaultWarnings),
                  })}
                </div>
              </div>
            </div>

            <div className="storage-tabs" role="tablist" aria-label={t('storageUsage.title')}>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'projects'}
                className={`storage-tab${tab === 'projects' ? ' active' : ''}`}
                onClick={() => setTab('projects')}
              >
                {t('storageUsage.tabProjects', {
                  count: format.number(snapshot.projects.length),
                })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'outside'}
                className={`storage-tab${tab === 'outside' ? ' active' : ''}`}
                onClick={() => setTab('outside')}
              >
                {t('storageUsage.tabOutside', { count: format.number(outsideCount) })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'quarantine'}
                className={`storage-tab${tab === 'quarantine' ? ' active' : ''}`}
                onClick={() => setTab('quarantine')}
              >
                {t('storageUsage.tabQuarantine', {
                  count: format.number(snapshot.quarantine.itemCount),
                })}
              </button>
            </div>

            {tab === 'projects' && (
              <>
                <div className="storage-toolbar">
                  <input
                    type="search"
                    value={search}
                    placeholder={t('storageUsage.searchPlaceholder')}
                    aria-label={t('storageUsage.searchPlaceholder')}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <label>
                    <span>{t('storageUsage.sortLabel')}</span>
                    <select
                      value={sortMode}
                      onChange={(e) => setSortMode(e.target.value as SortMode)}
                    >
                      <option value="total">{t('storageUsage.sortTotal')}</option>
                      <option value="reclaimable">{t('storageUsage.sortReclaimable')}</option>
                      <option value="work">{t('storageUsage.sortWork')}</option>
                      <option value="alerts">{t('storageUsage.sortAlerts')}</option>
                    </select>
                  </label>
                </div>

                {filteredProjects.length === 0 ? (
                  <div className="storage-empty">{t('storageUsage.noProjects')}</div>
                ) : (
                  <div className="storage-project-list">
                    {filteredProjects.map((proj) => {
                      const isOpen = Boolean(expanded[proj.projectKey]);
                      const isConfirmProj =
                        confirmState?.kind === 'quarantine-project' &&
                        confirmState.projectKey === proj.projectKey;
                      const otherBytes = proj.archivesBytes + proj.runtimeBytes;
                      return (
                        <article className="storage-project-card" key={proj.projectKey}>
                          <button
                            type="button"
                            className="storage-project-summary"
                            aria-expanded={isOpen}
                            onClick={() =>
                              setExpanded((prev) => ({
                                ...prev,
                                [proj.projectKey]: !isOpen,
                              }))
                            }
                          >
                            <div className="storage-project-top">
                              <span className="storage-project-name">
                                <span>{isOpen ? '▾' : '▸'}</span>
                                <span>{proj.displayName}</span>
                                {proj.displayName !== proj.projectKey && (
                                  <span className="storage-project-key">({proj.projectKey})</span>
                                )}
                              </span>
                              <span className="storage-project-size">
                                {format.bytes(proj.totalBytes)}
                              </span>
                            </div>

                            <div className="storage-bar" aria-hidden="true">
                              {proj.managedCacheBytes > 0 && (
                                <span
                                  className="storage-bar-seg cache"
                                  style={{ width: barPercent(proj.managedCacheBytes, proj.totalBytes) }}
                                />
                              )}
                              {proj.legacyCacheBytes > 0 && (
                                <span
                                  className="storage-bar-seg legacy"
                                  style={{ width: barPercent(proj.legacyCacheBytes, proj.totalBytes) }}
                                />
                              )}
                              {proj.managedWorkBytes > 0 && (
                                <span
                                  className="storage-bar-seg work"
                                  style={{ width: barPercent(proj.managedWorkBytes, proj.totalBytes) }}
                                />
                              )}
                              {proj.unmarkedWorkBytes > 0 && (
                                <span
                                  className="storage-bar-seg unmarked"
                                  style={{ width: barPercent(proj.unmarkedWorkBytes, proj.totalBytes) }}
                                />
                              )}
                              {proj.vaultBytes > 0 && (
                                <span
                                  className="storage-bar-seg vault"
                                  style={{ width: barPercent(proj.vaultBytes, proj.totalBytes) }}
                                />
                              )}
                              {otherBytes > 0 && (
                                <span
                                  className="storage-bar-seg other"
                                  style={{ width: barPercent(otherBytes, proj.totalBytes) }}
                                />
                              )}
                            </div>

                            <div className="storage-badges">
                              {proj.reclaimableCacheBytes > 0 && (
                                <span className="storage-pill ready">
                                  {t('storageUsage.badgeReclaimable', {
                                    size: format.bytes(proj.reclaimableCacheBytes),
                                  })}
                                </span>
                              )}
                              {proj.managedWork.reviewDueCount > 0 && (
                                <span className="storage-pill warn">
                                  {t('storageUsage.badgeReviewDue', {
                                    count: format.number(proj.managedWork.reviewDueCount),
                                  })}
                                </span>
                              )}
                              {proj.unmarkedWork.items.length > 0 && (
                                <span className="storage-pill warn">
                                  {t('storageUsage.badgeUnmarked', {
                                    count: format.number(proj.unmarkedWork.items.length),
                                  })}
                                </span>
                              )}
                              {proj.outOfBoundsWrites.length > 0 && (
                                <span className="storage-pill danger">
                                  {t('storageUsage.badgeOob', {
                                    count: format.number(proj.outOfBoundsWrites.length),
                                  })}
                                </span>
                              )}
                              {proj.vault.warningsCount > 0 && (
                                <span className="storage-pill warn">
                                  {t('storageUsage.badgeVaultWarn', {
                                    count: format.number(proj.vault.warningsCount),
                                  })}
                                </span>
                              )}
                            </div>
                          </button>

                          {isOpen && (
                            <div className="storage-project-detail">
                              {proj.managedCache.items.length > 0 && (
                                <section className="storage-section">
                                  <div className="storage-section-head">
                                    <h4>
                                      {t('storageUsage.sectionManagedCache')} ·{' '}
                                      {format.bytes(proj.managedCacheBytes)}
                                    </h4>
                                    {proj.managedCache.quarantineEligibleCount > 0 && (
                                      <button
                                        type="button"
                                        className="storage-action-btn primary"
                                        disabled={busyAction !== null}
                                        onClick={() => {
                                          const eligibleItems = proj.managedCache.items.filter(
                                            (x) => x.eligibleForQuarantine,
                                          );
                                          setConfirmState({
                                            kind: 'quarantine-project',
                                            projectKey: proj.projectKey,
                                            allocationIds: eligibleItems.map((x) => x.allocationId),
                                            count: eligibleItems.length,
                                            bytes: eligibleItems.reduce((s, x) => s + x.bytes, 0),
                                          });
                                        }}
                                      >
                                        {t('storageUsage.quarantineAllBtn', {
                                          count: format.number(
                                            proj.managedCache.quarantineEligibleCount,
                                          ),
                                          size: format.bytes(
                                            proj.managedCache.quarantineEligibleBytes,
                                          ),
                                        })}
                                      </button>
                                    )}
                                  </div>
                                  {isConfirmProj && confirmState?.kind === 'quarantine-project' && (
                                    <div className="storage-confirm-inline">
                                      <span>{t('storageUsage.confirmQuarantine')}</span>
                                      <div className="storage-item-actions">
                                        <button
                                          type="button"
                                          className="storage-action-btn primary"
                                          disabled={busyAction !== null || confirmState.allocationIds.length === 0}
                                          onClick={() =>
                                            void runQuarantineApply({
                                              allocationIds: confirmState.allocationIds,
                                            })
                                          }
                                        >
                                          {busyAction
                                            ? t('storageUsage.working')
                                            : t('storageUsage.confirmAction')}
                                        </button>
                                        <button
                                          type="button"
                                          className="storage-action-btn"
                                          onClick={() => setConfirmState(null)}
                                        >
                                          {t('common.cancel')}
                                        </button>
                                      </div>
                                    </div>
                                  )}
                                  <div className="storage-item-list">
                                    {proj.managedCache.items.map((it) =>
                                      renderAllocationRow(it, true),
                                    )}
                                  </div>
                                </section>
                              )}

                              {proj.legacyCache.items.length > 0 && (
                                <section className="storage-section">
                                  <div className="storage-section-head">
                                    <h4>
                                      {t('storageUsage.sectionLegacyCache')} ·{' '}
                                      {format.bytes(proj.legacyCacheBytes)}
                                    </h4>
                                  </div>
                                  <p className="storage-note">
                                    {t('storageUsage.legacyReadOnlyNote')}
                                  </p>
                                  <div className="storage-item-list">
                                    {proj.legacyCache.items.map((it) => (
                                      <div className="storage-item-row" key={it.path}>
                                        <div className="storage-item-top">
                                          <div className="storage-item-meta">
                                            <strong>{it.name}</strong>
                                          </div>
                                          <div className="storage-item-size">
                                            {format.bytes(it.bytes)} ·{' '}
                                            {t('storageUsage.filesCount', {
                                              count: format.number(it.files),
                                            })}
                                          </div>
                                        </div>
                                        <div className="storage-path-row">
                                          <code className="storage-path" dir="ltr">
                                            <bdi>{it.path}</bdi>
                                          </code>
                                          <button
                                            type="button"
                                            className="storage-action-btn"
                                            onClick={() => copyPath(it.path)}
                                          >
                                            {copiedPath === it.path
                                              ? t('common.copied')
                                              : t('storageUsage.copyPath')}
                                          </button>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </section>
                              )}

                              {proj.managedWork.items.length > 0 && (
                                <section className="storage-section">
                                  <div className="storage-section-head">
                                    <h4>
                                      {t('storageUsage.sectionManagedWork')} ·{' '}
                                      {format.bytes(proj.managedWorkBytes)}
                                    </h4>
                                  </div>
                                  <p className="storage-note">
                                    {t('storageUsage.workPreservedNote')}
                                  </p>
                                  <div className="storage-item-list">
                                    {proj.managedWork.items.map((it) =>
                                      renderAllocationRow(it, false),
                                    )}
                                  </div>
                                </section>
                              )}

                              {proj.unmarkedWork.items.length > 0 && (
                                <section className="storage-section">
                                  <div className="storage-section-head">
                                    <h4>
                                      {t('storageUsage.sectionUnmarkedWork')} ·{' '}
                                      {format.bytes(proj.unmarkedWorkBytes)}
                                    </h4>
                                  </div>
                                  <div className="storage-item-list">
                                    {proj.unmarkedWork.items.map((it) => (
                                      <div className="storage-item-row" key={it.path}>
                                        <div className="storage-item-top">
                                          <div className="storage-item-meta">
                                            <strong>{it.name}</strong>
                                            <span className="storage-pill warn">
                                              {t('storageUsage.attrUnmarked')}
                                            </span>
                                          </div>
                                          <div className="storage-item-size">
                                            {format.bytes(it.bytes)} ·{' '}
                                            {t('storageUsage.filesCount', {
                                              count: format.number(it.files),
                                            })}
                                          </div>
                                        </div>
                                        <div className="storage-path-row">
                                          <code className="storage-path" dir="ltr">
                                            <bdi>{it.path}</bdi>
                                          </code>
                                          <button
                                            type="button"
                                            className="storage-action-btn"
                                            onClick={() => copyPath(it.path)}
                                          >
                                            {copiedPath === it.path
                                              ? t('common.copied')
                                              : t('storageUsage.copyPath')}
                                          </button>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </section>
                              )}

                              {proj.outOfBoundsWrites.length > 0 && (
                                <section className="storage-section">
                                  <div className="storage-section-head">
                                    <h4>{t('storageUsage.sectionOob')}</h4>
                                  </div>
                                  <div className="storage-item-list">
                                    {proj.outOfBoundsWrites.map((oob) => (
                                      <div className="storage-item-row" key={oob.id}>
                                        <div className="storage-item-top">
                                          <div className="storage-item-meta">
                                            <strong>{oob.laneKey}</strong>
                                            <span className="storage-pill danger">
                                              {t('storageUsage.attrConfirmedTool')}
                                            </span>
                                            <span className="storage-pill">
                                              {oob.engine} · {oob.toolName}
                                            </span>
                                            <span className="storage-pill">
                                              {format.dateTime(oob.recordedAtUtc, 'dateTimeShort')}
                                            </span>
                                          </div>
                                          <div className="storage-item-size">
                                            {oob.exists ? format.bytes(oob.bytes) : '-'}
                                          </div>
                                        </div>
                                        <div className="storage-path-row">
                                          <code className="storage-path" dir="ltr">
                                            <bdi>{oob.path}</bdi>
                                          </code>
                                          <div className="storage-item-actions">
                                            <button
                                              type="button"
                                              className="storage-action-btn"
                                              onClick={() => copyPath(oob.path)}
                                            >
                                              {copiedPath === oob.path
                                                ? t('common.copied')
                                                : t('storageUsage.copyPath')}
                                            </button>
                                            {onOpenChat && oob.conversationId && (
                                              <button
                                                type="button"
                                                className="storage-action-btn"
                                                onClick={() => openChat(oob.conversationId)}
                                              >
                                                {t('storageUsage.openChat')}
                                              </button>
                                            )}
                                          </div>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </section>
                              )}

                              <section className="storage-section">
                                <div className="storage-section-head">
                                  <h4>{t('storageUsage.sectionOther')}</h4>
                                </div>
                                <div className="storage-badges">
                                  <span className="storage-pill">
                                    {t('storageUsage.archivesLabel', {
                                      size: format.bytes(proj.archivesBytes),
                                    })}
                                  </span>
                                  <span className="storage-pill">
                                    {t('storageUsage.runtimeLabel', {
                                      size: format.bytes(proj.runtimeBytes),
                                    })}
                                  </span>
                                  <span
                                    className={`storage-pill${proj.vault.warningsCount > 0 ? ' warn' : ''}`}
                                  >
                                    {t('storageUsage.vaultLabel', {
                                      size: format.bytes(proj.vaultBytes),
                                      warnings: format.number(proj.vault.warningsCount),
                                    })}
                                  </span>
                                </div>
                                {proj.vault.topWarnings.length > 0 && (
                                  <div className="storage-item-list">
                                    {proj.vault.topWarnings.slice(0, 5).map((w) => (
                                      <div className="storage-item-row" key={w.relPath}>
                                        <div className="storage-item-top">
                                          <span className="storage-pill warn">{w.category}</span>
                                          <span className="storage-item-size">
                                            {format.bytes(w.bytes)}
                                          </span>
                                        </div>
                                        <code className="storage-path" dir="ltr">
                                          <bdi>{w.relPath}</bdi>
                                        </code>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </section>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {tab === 'outside' && (
              <>
                <div className="storage-banner">{t('storageUsage.outsideDisclaimer')}</div>
                <div className="storage-zone-list">
                  {snapshot.sharedZones.map((zone) => renderZone(zone))}

                  <section className="storage-zone-card">
                    <div className="storage-zone-head">
                      <strong>{t('storageUsage.unmatchedCacheTitle')}</strong>
                      <span className="storage-pill">
                        {format.number(snapshot.unmatchedCacheDirs.length)}
                      </span>
                    </div>
                    <div className="storage-zone-body">
                      {snapshot.unmatchedCacheDirs.length === 0 ? (
                        <div className="storage-note">{t('storageUsage.unmatchedCacheEmpty')}</div>
                      ) : (
                        snapshot.unmatchedCacheDirs.map((dir) => (
                          <div className="storage-item-row" key={dir.path}>
                            <div className="storage-item-top">
                              <div className="storage-item-meta">
                                <strong>{dir.name}</strong>
                                <span className="storage-pill">{t('storageUsage.attrUnknown')}</span>
                              </div>
                              <div className="storage-item-size">
                                {format.bytes(dir.bytes)} ·{' '}
                                {t('storageUsage.filesCount', {
                                  count: format.number(dir.files),
                                })}
                              </div>
                            </div>
                            <div className="storage-path-row">
                              <code className="storage-path" dir="ltr">
                                <bdi>{dir.path}</bdi>
                              </code>
                              <button
                                type="button"
                                className="storage-action-btn"
                                onClick={() => copyPath(dir.path)}
                              >
                                {copiedPath === dir.path
                                  ? t('common.copied')
                                  : t('storageUsage.copyPath')}
                              </button>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </section>
                </div>
              </>
            )}

            {tab === 'quarantine' && (
              <>
                <div className="storage-zone-card">
                  <div className="storage-zone-head">
                    <div>
                      <div className="storage-note">
                        {t('storageUsage.quarantinePolicyLine', {
                          minAge: format.number(snapshot.quarantine.minClosedAgeDays),
                          ttl: format.number(snapshot.quarantine.quarantineTtlDays),
                          cap: format.bytes(snapshot.quarantine.maxQuarantineBytes),
                        })}
                      </div>
                      {snapshot.quarantine.quarantineRoot && (
                        <code className="storage-path" dir="ltr">
                          <bdi>{snapshot.quarantine.quarantineRoot}</bdi>
                        </code>
                      )}
                    </div>
                    {snapshot.quarantine.expiredCount > 0 && (
                      <button
                        type="button"
                        className="storage-action-btn danger"
                        disabled={busyAction !== null}
                        onClick={() => {
                          const expiredItems = snapshot.quarantine.items.filter((x) => x.expired);
                          setConfirmState({
                            kind: 'purge-expired',
                            quarantineIds: expiredItems.map((x) => x.quarantineId),
                            count: expiredItems.length,
                            bytes: expiredItems.reduce((s, x) => s + x.bytes, 0),
                          });
                        }}
                      >
                        {t('storageUsage.purgeExpiredBtn', {
                          count: format.number(snapshot.quarantine.expiredCount),
                          size: format.bytes(snapshot.quarantine.expiredBytes),
                        })}
                      </button>
                    )}
                  </div>
                  {confirmState?.kind === 'purge-expired' && (
                    <div className="storage-zone-body">
                      <div className="storage-confirm-inline">
                        <span>
                          {t('storageUsage.confirmPurgeExpired', {
                            count: format.number(confirmState.count),
                            size: format.bytes(confirmState.bytes),
                          })}
                        </span>
                        <div className="storage-item-actions">
                          <button
                            type="button"
                            className="storage-action-btn danger"
                            disabled={busyAction !== null || confirmState.quarantineIds.length === 0}
                            onClick={() =>
                              void runPurge({
                                quarantineIds: confirmState.quarantineIds,
                              })
                            }
                          >
                            {busyAction
                              ? t('storageUsage.working')
                              : t('storageUsage.confirmAction')}
                          </button>
                          <button
                            type="button"
                            className="storage-action-btn"
                            onClick={() => setConfirmState(null)}
                          >
                            {t('common.cancel')}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {snapshot.quarantine.items.length === 0 ? (
                  <div className="storage-empty">{t('storageUsage.quarantineEmpty')}</div>
                ) : (
                  <div className="storage-quarantine-list">
                    {snapshot.quarantine.items.map((item) => renderQuarantineItem(item))}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}

export function StorageUsageModal(props: StorageUsageModalProps) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposing(e)) {
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  return createPortal(
    <div
      className="storage-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="storage-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('storageUsage.title')}
        tabIndex={-1}
        onKeyDown={(e) => containModalTab(e)}
      >
        <StorageUsagePanel {...props} />
      </section>
    </div>,
    document.body,
  );
}
