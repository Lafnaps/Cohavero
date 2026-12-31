import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProfileQuotaSchedulingSummary } from '../src/worker-pool-scheduler.ts';
import type { WorkerPoolSettingsSnapshot } from '../src/worker-pool-settings.ts';
import type { Engine } from '../src/types.ts';
import { isImeComposing, useI18n, type I18nContextValue } from './i18n/index.ts';
import { containModalTab } from './modal-focus.ts';
import {
  addCustomProfileToDraft,
  applyFetchedSnapshot,
  buildDraftFromSettings,
  buildSavePayloadFromDraft,
  confirmDiscardIfDirty,
  createSettingsRequestGate,
  hasProfileEngineMismatch,
  profileDiscoveryBadge,
  removeCustomProfileFromDraft,
  resolveMergeConflicts,
  serializeDraftComparable,
  STANDARD_EFFORTS,
  STANDARD_SERVICE_TIERS,
  updateDraftProfile,
  type DraftProfileRow,
  type DraftState,
  type MergeConflict,
} from './worker-pool-settings-state.ts';
import './worker-pool-settings-modal.css';

interface FeedbackBanner {
  tone: 'ok' | 'error' | 'warn';
  text: string;
  conflict?: boolean;
}

export function formatResetCountdown(resetAt: number, nowMs: number, t: I18nContextValue['t']): string {
  const minutes = Math.ceil((resetAt - nowMs) / 60_000);
  if (!Number.isFinite(minutes) || minutes <= 0) return t('quota.resetElapsedCompact');
  const hours = Math.floor(minutes / 60);
  const time = hours >= 24
    ? t('workerPoolSettings.quotaDurationDaysHours', { days: Math.floor(hours / 24), hours: hours % 24 })
    : hours > 0
      ? t('workerPoolSettings.quotaDurationHours', { hours })
      : t('workerPoolSettings.quotaDurationMinutes', { minutes });
  return t('workerPoolSettings.quotaResetIn', { time });
}

const quotaStateKeys = {
  available: 'workerPoolSettings.quotaAvailable',
  low: 'workerPoolSettings.quotaLow',
  exhausted: 'workerPoolSettings.quotaExhausted',
  auth: 'quota.loginRequired',
  restricted: 'quota.restricted',
  local: 'quota.localModel',
  unknown: 'quota.noData',
} as const;

function ProfileQuotaBadges({ quota, showBurnRate, nowMs }: {
  quota: ProfileQuotaSchedulingSummary;
  showBurnRate: boolean;
  nowMs: number;
}) {
  const { t, fmt } = useI18n();
  const { state, remainingPercent, resetAt, fiveHourRemainingPercent, burnRatePerHour } = quota;
  const danger = state === 'exhausted' || state === 'auth' || state === 'restricted';
  const warn = state === 'low' || (remainingPercent !== null && remainingPercent <= 20);
  const details = [];
  if (danger || remainingPercent === null) details.push(t(quotaStateKeys[state]));
  if (remainingPercent !== null) {
    details.push(t('workerPoolSettings.quotaRemaining', { percent: fmt.number(remainingPercent, 1) }));
  }
  if (resetAt) {
    details.push(quota.windowResetsSoon && resetAt > nowMs
      ? t('workerPoolSettings.quotaResetSoon')
      : formatResetCountdown(resetAt, nowMs, t));
  }
  return (
    <div className="wp-profile-quota">
      {quota.plan && <bdi className="wp-profile-badge" dir="ltr">{quota.plan}</bdi>}
      <span className={'wp-profile-badge' + (danger ? ' danger' : warn ? ' warn' : '')}>
        {details.join(' · ')}
      </span>
      {fiveHourRemainingPercent !== null && (
        <span className={'wp-profile-badge' + (fiveHourRemainingPercent <= 20 ? ' warn' : '')}>
          {t('workerPoolSettings.quotaFiveHour', { percent: fmt.number(fiveHourRemainingPercent, 1) })}
        </span>
      )}
      {quota.effectiveMaxConcurrent < quota.configuredMaxConcurrent && (
        <span className="wp-profile-badge warn">
          {t('workerPoolSettings.quotaCapThrottled', {
            effective: quota.effectiveMaxConcurrent, configured: quota.configuredMaxConcurrent,
          })}
        </span>
      )}
      {showBurnRate && burnRatePerHour !== null && (
        <bdi className="wp-profile-badge" dir="ltr">
          {t('workerPoolSettings.quotaBurnRate', { rate: fmt.number(burnRatePerHour, 2) })}
        </bdi>
      )}
    </div>
  );
}

export interface WorkerPoolSettingsModalProps {
  api: (path: string) => Promise<any>;
  post: (path: string, body?: any) => Promise<any>;
  onClose: () => void;
  initialSnapshot?: WorkerPoolSettingsSnapshot;
  confirmFn?: (message: string) => boolean;
}

export function WorkerPoolSettingsModal({
  api,
  post,
  onClose,
  initialSnapshot,
  confirmFn,
}: WorkerPoolSettingsModalProps) {
  const { t } = useI18n();
  const initialDraft = useMemo(
    () =>
      initialSnapshot
        ? buildDraftFromSettings(
            initialSnapshot.workerPool,
            initialSnapshot.auditMaxConcurrentGlobal,
            initialSnapshot.discoveredProfiles,
          )
        : null,
    [initialSnapshot],
  );

  const [snapshot, setSnapshot] = useState<WorkerPoolSettingsSnapshot | null>(initialSnapshot ?? null);
  const [nowMs, setNowMs] = useState(Date.now);
  const [draft, setDraft] = useState<DraftState | null>(initialDraft);
  const [baseDraft, setBaseDraft] = useState<DraftState | null>(initialDraft);
  const [baselineKey, setBaselineKey] = useState<string>(() =>
    initialDraft ? serializeDraftComparable(initialDraft) : '',
  );
  const [mergeConflicts, setMergeConflicts] = useState<MergeConflict[]>([]);
  const [loading, setLoading] = useState(!initialSnapshot);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [newProfileId, setNewProfileId] = useState('');
  const dialogRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  const gateRef = useRef(createSettingsRequestGate());
  const draftRef = useRef<DraftState | null>(draft);
  const baseDraftRef = useRef<DraftState | null>(baseDraft);
  draftRef.current = draft;
  baseDraftRef.current = baseDraft;

  const confirmDiscard = useCallback(
    (message: string) => (confirmFn ? confirmFn(message) : window.confirm(message)),
    [confirmFn],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const adoptSnapshot = useCallback(
    (next: WorkerPoolSettingsSnapshot, preserveDraft = false): MergeConflict[] => {
      const applied = applyFetchedSnapshot(baseDraftRef.current, draftRef.current, next, preserveDraft);
      setSnapshot(applied.snapshot);
      setDraft(applied.draft);
      setBaseDraft(applied.baseDraft);
      setBaselineKey(applied.baselineKey);
      setMergeConflicts(applied.conflicts);
      return applied.conflicts;
    },
    [],
  );

  const loadSnapshot = useCallback(
    async (options: { preserveDraft?: boolean } = {}) => {
      const token = gateRef.current.beginLoad();
      if (token === null) return;
      setLoading(true);
      setLoadError(null);
      try {
        const data = (await api('/worker-pool/settings')) as WorkerPoolSettingsSnapshot;
        if (!mountedRef.current || !gateRef.current.isCurrent(token)) return;
        const conflicts = adoptSnapshot(data, Boolean(options.preserveDraft));
        if (options.preserveDraft) {
          if (conflicts.length > 0) {
            setFeedback(null);
          } else {
            setFeedback({
              tone: 'warn',
              text: t('workerPoolSettings.conflictMergedClean'),
            });
          }
        }
      } catch (err: any) {
        if (!mountedRef.current || !gateRef.current.isCurrent(token)) return;
        setLoadError(String(err?.message || err));
      } finally {
        if (gateRef.current.endLoad(token) && mountedRef.current) {
          setLoading(false);
        }
      }
    },
    [api, adoptSnapshot, t],
  );

  useEffect(() => {
    if (!initialSnapshot) {
      void loadSnapshot();
    }
  }, [initialSnapshot, loadSnapshot]);

  useEffect(() => {
    if (!snapshot?.discoveredProfiles.some((profile) => profile.quota?.resetAt)) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [snapshot]);

  const dirty = useMemo(() => {
    if (!draft) return false;
    return serializeDraftComparable(draft) !== baselineKey;
  }, [draft, baselineKey]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (!confirmDiscardIfDirty(dirty, confirmDiscard, t('workerPoolSettings.confirmDiscard'))) return;
    onClose();
  }, [saving, dirty, confirmDiscard, onClose, t]);

  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  // F8: Place initial focus ONCE when the dialog mounts; never steal focus on dirty transitions.
  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposing(e)) {
        e.preventDefault();
        requestCloseRef.current();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const enabledProfilesCount = useMemo(
    () => (draft ? draft.profiles.filter((p) => p.mode === 'allow').length : 0),
    [draft],
  );

  const controlsDisabled = !snapshot?.writable || saving || loading;

  function requestRefresh() {
    if (loading || saving) return;
    if (!confirmDiscardIfDirty(dirty, confirmDiscard, t('workerPoolSettings.confirmDiscard'))) return;
    setFeedback(null);
    setMergeConflicts([]);
    void loadSnapshot({ preserveDraft: false });
  }

  function requestRefreshPreservingDraft() {
    if (loading || saving) return;
    setFeedback(null);
    void loadSnapshot({ preserveDraft: true });
  }

  function applyConflictResolution(choice: 'mine' | 'server') {
    if (!draft || loading || saving) return;
    const resolved = resolveMergeConflicts(draft, mergeConflicts, choice);
    setDraft(resolved);
    setMergeConflicts([]);
    setFeedback({
      tone: 'warn',
      text: t('workerPoolSettings.conflictMergedClean'),
    });
  }

  function requestLoadDiskValues() {
    if (!snapshot?.diskSettings || loading || saving) return;
    if (!confirmDiscardIfDirty(dirty, confirmDiscard, t('workerPoolSettings.confirmDiscard'))) return;
    setFeedback(null);
    setMergeConflicts([]);
    const diskDraft = buildDraftFromSettings(
      snapshot.diskSettings.workerPool,
      snapshot.diskSettings.auditMaxConcurrentGlobal,
      snapshot.discoveredProfiles,
    );
    setDraft(diskDraft);
    setBaseDraft(diskDraft);
  }

  function updateProfile(id: string, patch: Partial<DraftProfileRow>) {
    if (controlsDisabled) return;
    setFeedback(null);
    setDraft((prev) => (prev ? updateDraftProfile(prev, id, patch) : prev));
  }

  function removeCustomProfile(id: string) {
    if (controlsDisabled) return;
    setFeedback(null);
    setDraft((prev) => (prev ? removeCustomProfileFromDraft(prev, id) : prev));
  }

  function addCustomProfile() {
    if (controlsDisabled || !draft) return;
    const res = addCustomProfileToDraft(draft, newProfileId);
    if (!res.ok) {
      setFeedback({
        tone: 'error',
        text:
          res.reason === 'duplicate'
            ? t('workerPoolSettings.validationDuplicateProfile', { id: res.id })
            : t('workerPoolSettings.validationProfileId'),
      });
      return;
    }
    setFeedback(null);
    setNewProfileId('');
    setDraft(res.draft);
  }

  function resetDraft() {
    if (!snapshot || loading || saving) return;
    setFeedback(null);
    setMergeConflicts([]);
    const fresh = buildDraftFromSettings(
      snapshot.workerPool,
      snapshot.auditMaxConcurrentGlobal,
      snapshot.discoveredProfiles,
    );
    setDraft(fresh);
    setBaseDraft(fresh);
  }

  async function saveAndApply() {
    if (!draft || !snapshot || !snapshot.writable || loading || saving || mergeConflicts.length > 0) return;

    const built = buildSavePayloadFromDraft(draft, snapshot.configSha256);
    if (!built.ok) {
      if (built.kind === 'jitterOrder') {
        setFeedback({ tone: 'error', text: t('workerPoolSettings.validationJitterOrder') });
      } else if (built.kind === 'idleOrder') {
        setFeedback({ tone: 'error', text: t('workerPoolSettings.validationIdleOrder') });
      } else {
        const fieldLabel = built.profileId
          ? `${built.profileId} · ${t(built.fieldKey as any)}`
          : t(built.fieldKey as any);
        setFeedback({
          tone: 'error',
          text: t('workerPoolSettings.validationRange', {
            field: fieldLabel,
            min: built.min,
            max: built.max,
          }),
        });
      }
      return;
    }

    const token = gateRef.current.beginSave();
    if (token === null) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await post('/worker-pool/settings', built.payload);
      if (!mountedRef.current || !gateRef.current.isCurrent(token)) return;
      if (res?.settings) {
        adoptSnapshot(res.settings, false);
      }
      if (Array.isArray(res?.warnings) && res.warnings.length > 0) {
        setFeedback({
          tone: 'warn',
          text: t('workerPoolSettings.savedWithWarning', { warning: res.warnings.join('; ') }),
        });
      } else {
        setFeedback({
          tone: 'ok',
          text: res?.persisted
            ? t('workerPoolSettings.savedLive')
            : t('workerPoolSettings.savedInMemory'),
        });
      }
    } catch (err: any) {
      if (!mountedRef.current || !gateRef.current.isCurrent(token)) return;
      const isConflict = err?.code === 'CONFIG_CAS_CONFLICT';
      setFeedback({
        tone: 'error',
        text: String(err?.message || err),
        conflict: isConflict,
      });
    } finally {
      if (gateRef.current.endSave(token) && mountedRef.current) {
        setSaving(false);
      }
    }
  }

  const content = (
    <div
      className="wp-settings-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <section
        ref={dialogRef}
        className="wp-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('workerPoolSettings.title')}
        tabIndex={-1}
        onKeyDown={containModalTab}
      >
        <header className="wp-settings-head">
          <div className="wp-settings-head-title">
            <h2>{t('workerPoolSettings.title')}</h2>
            <div className="wp-settings-head-sub">
              <span className="wp-settings-pill live">{t('workerPoolSettings.liveBadge')}</span>
              {snapshot?.configFileName && (
                <span className="wp-settings-pill mono" dir="ltr">
                  {snapshot.configFileName}
                </span>
              )}
            </div>
          </div>
          <div className="wp-settings-head-actions">
            <button
              type="button"
              className="wp-settings-btn"
              disabled={loading || saving}
              onClick={requestRefresh}
            >
              {t('workerPoolSettings.refresh')}
            </button>
            <button
              type="button"
              className="wp-settings-btn"
              aria-label={t('workerPoolSettings.closeAria')}
              disabled={saving}
              onClick={requestClose}
            >
              ×
            </button>
          </div>
        </header>

        <div className="wp-settings-body">
          {loading && !draft && (
            <div className="wp-settings-banner">{t('workerPoolSettings.loading')}</div>
          )}

          {loadError && (
            <div className="wp-settings-banner error" role="alert">
              <span>{t('workerPoolSettings.loadError', { message: loadError })}</span>
              <button
                type="button"
                className="wp-settings-btn small"
                disabled={loading || saving}
                onClick={requestRefresh}
              >
                {t('workerPoolSettings.refresh')}
              </button>
            </div>
          )}

          {snapshot && draft && (
            <>
              <div className="wp-settings-stats">
                <div className="wp-settings-stat">
                  <span>{t('workerPoolSettings.statActiveWorkers')}</span>
                  <strong dir="ltr">
                    {snapshot.runtime.activeGlobalCount} / {snapshot.workerPool.maxConcurrentGlobal}
                  </strong>
                </div>
                <div className="wp-settings-stat">
                  <span>{t('workerPoolSettings.statQueued')}</span>
                  <strong dir="ltr">{snapshot.runtime.queuedCount}</strong>
                </div>
                <div className="wp-settings-stat">
                  <span>{t('workerPoolSettings.statActiveAudits')}</span>
                  <strong dir="ltr">
                    {snapshot.runtime.activeAudits} / {snapshot.runtime.auditMaxConcurrentGlobal}
                  </strong>
                </div>
                <div className="wp-settings-stat">
                  <span>{t('workerPoolSettings.statEnabledProfiles')}</span>
                  <strong dir="ltr">{enabledProfilesCount}</strong>
                </div>
              </div>

              {!snapshot.writable && (
                <div className="wp-settings-banner warn" role="status">
                  <span>
                    {t('workerPoolSettings.readOnlyNotice', {
                      reason: snapshot.writableReason || '',
                    })}
                  </span>
                </div>
              )}

              {snapshot.diskDiffersFromLive && snapshot.diskSettings && (
                <div className="wp-settings-banner warn" role="status">
                  <span>{t('workerPoolSettings.diskDiffersNotice')}</span>
                  <button
                    type="button"
                    className="wp-settings-btn small"
                    disabled={loading || saving}
                    onClick={requestLoadDiskValues}
                  >
                    {t('workerPoolSettings.loadFromDisk')}
                  </button>
                </div>
              )}

              {draft.enabled && enabledProfilesCount === 0 && (
                <div className="wp-settings-banner warn" role="status">
                  <span>{t('workerPoolSettings.noEnabledProfilesWarn')}</span>
                </div>
              )}

              {mergeConflicts.length > 0 && (
                <div className="wp-settings-banner error" role="alert">
                  <span>
                    {t('workerPoolSettings.conflictNeedsResolution', {
                      fields: mergeConflicts.map((c) => c.label).join(', '),
                    })}
                  </span>
                  <div className="wp-settings-banner-actions">
                    <button
                      type="button"
                      className="wp-settings-btn small primary"
                      disabled={loading || saving}
                      onClick={() => applyConflictResolution('mine')}
                    >
                      {t('workerPoolSettings.conflictKeepMine')}
                    </button>
                    <button
                      type="button"
                      className="wp-settings-btn small"
                      disabled={loading || saving}
                      onClick={() => applyConflictResolution('server')}
                    >
                      {t('workerPoolSettings.conflictTakeServer')}
                    </button>
                  </div>
                </div>
              )}

              {feedback && (
                <div
                  className={`wp-settings-banner ${feedback.tone}`}
                  role={feedback.tone === 'error' ? 'alert' : 'status'}
                >
                  <span>{feedback.text}</span>
                  {feedback.conflict && (
                    <div className="wp-settings-banner-actions">
                      <button
                        type="button"
                        className="wp-settings-btn small primary"
                        disabled={loading || saving}
                        onClick={requestRefreshPreservingDraft}
                      >
                        {t('workerPoolSettings.conflictKeepEdits')}
                      </button>
                      <button
                        type="button"
                        className="wp-settings-btn small"
                        disabled={loading || saving}
                        onClick={requestRefresh}
                      >
                        {t('workerPoolSettings.conflictReload')}
                      </button>
                    </div>
                  )}
                </div>
              )}

              <section className="wp-settings-section">
                <h3>{t('workerPoolSettings.sectionGlobal')}</h3>
                <label className="wp-settings-toggle-row">
                  <div className="wp-settings-toggle-text">
                    <strong>{t('workerPoolSettings.enableLabel')}</strong>
                    <p className="wp-settings-hint">{t('workerPoolSettings.enableHint')}</p>
                  </div>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={draft.enabled}
                    disabled={controlsDisabled}
                    onChange={(e) => {
                      setFeedback(null);
                      setDraft((prev) => (prev ? { ...prev, enabled: e.target.checked } : prev));
                    }}
                  />
                </label>

                <label className="wp-settings-toggle-row">
                  <strong>{t('workerPoolSettings.ephemeral')}</strong>
                  <input type="checkbox" role="switch" checked={draft.useEphemeralScratch}
                    disabled={controlsDisabled} onChange={(e) => {
                      const useEphemeralScratch = e.target.checked;
                      setFeedback(null);
                      setDraft(prev => prev ? {...prev, useEphemeralScratch} : prev);
                    }} />
                </label>

                <div className="wp-settings-grid">
                  <label className="wp-settings-field">
                    <span>{t('workerPoolSettings.maxConcurrentGlobal')}</span>
                    <input
                      type="number"
                      min={1}
                      max={64}
                      step={1}
                      dir="ltr"
                      disabled={controlsDisabled}
                      value={draft.maxConcurrentGlobal}
                      onChange={(e) => {
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, maxConcurrentGlobal: e.target.value } : prev));
                      }}
                    />
                  </label>
                  <label className="wp-settings-field">
                    <span>{t('workerPoolSettings.defaultTimeoutSeconds')}</span>
                    <input
                      type="number"
                      min={60}
                      max={3600}
                      step={30}
                      dir="ltr"
                      disabled={controlsDisabled}
                      value={draft.defaultTimeoutSeconds}
                      onChange={(e) => {
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, defaultTimeoutSeconds: e.target.value } : prev));
                      }}
                    />
                  </label>
                  <label className="wp-settings-field">
                    <span>{t('workerPoolSettings.idleTimeoutSeconds')}</span>
                    <input
                      type="number"
                      min={30}
                      max={1800}
                      step={30}
                      dir="ltr"
                      disabled={controlsDisabled}
                      value={draft.idleTimeoutSeconds}
                      onChange={(e) => {
                        const idleTimeoutSeconds = e.target.value;
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, idleTimeoutSeconds } : prev));
                      }}
                    />
                  </label>
                  <label className="wp-settings-field">
                    <span>{t('workerPoolSettings.toolIdleTimeoutSeconds')}</span>
                    <input
                      type="number"
                      min={60}
                      max={1800}
                      step={30}
                      dir="ltr"
                      disabled={controlsDisabled}
                      value={draft.toolIdleTimeoutSeconds}
                      onChange={(e) => {
                        const toolIdleTimeoutSeconds = e.target.value;
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, toolIdleTimeoutSeconds } : prev));
                      }}
                    />
                  </label>
                  <label className="wp-settings-field">
                    <span>{t('workerPoolSettings.spawnJitterMinMs')}</span>
                    <input
                      type="number"
                      min={0}
                      max={60000}
                      step={100}
                      dir="ltr"
                      disabled={controlsDisabled}
                      value={draft.spawnJitterMinMs}
                      onChange={(e) => {
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, spawnJitterMinMs: e.target.value } : prev));
                      }}
                    />
                  </label>
                  <label className="wp-settings-field">
                    <span>{t('workerPoolSettings.spawnJitterMaxMs')}</span>
                    <input
                      type="number"
                      min={0}
                      max={60000}
                      step={100}
                      dir="ltr"
                      disabled={controlsDisabled}
                      value={draft.spawnJitterMaxMs}
                      onChange={(e) => {
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, spawnJitterMaxMs: e.target.value } : prev));
                      }}
                    />
                  </label>
                  <label className="wp-settings-field">
                    <span>{t('workerPoolSettings.auditMaxConcurrentGlobal')}</span>
                    <input
                      type="number"
                      min={1}
                      max={16}
                      step={1}
                      dir="ltr"
                      disabled={controlsDisabled}
                      value={draft.auditMaxConcurrentGlobal}
                      onChange={(e) => {
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, auditMaxConcurrentGlobal: e.target.value } : prev));
                      }}
                    />
                  </label>
                </div>
              </section>

              <section className="wp-settings-section">
                <h3>{t('workerPoolSettings.sectionProfiles')}</h3>
                <p className="wp-settings-hint">{t('workerPoolSettings.profilesHint')}</p>

                <div className="wp-settings-add-row">
                  <input
                    type="text"
                    dir="ltr"
                    value={newProfileId}
                    disabled={controlsDisabled}
                    placeholder={t('workerPoolSettings.addProfilePlaceholder')}
                    onChange={(e) => setNewProfileId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isImeComposing(e)) {
                        e.preventDefault();
                        addCustomProfile();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="wp-settings-btn"
                    disabled={controlsDisabled || !newProfileId.trim()}
                    onClick={addCustomProfile}
                  >
                    {t('workerPoolSettings.addProfileButton')}
                  </button>
                </div>

                {draft.profiles.length === 0 ? (
                  <p className="wp-settings-hint">{t('workerPoolSettings.noProfiles')}</p>
                ) : (
                  <div className="wp-settings-profiles">
                    {draft.profiles.map((row) => {
                      const activeCount = snapshot.runtime.activeByProfile[row.id] || 0;
                      const showFields = row.mode === 'allow' || row.hasStoredEntry;
                      const badge = profileDiscoveryBadge(row.discovered);
                      const engineMismatch = hasProfileEngineMismatch(row);
                      return (
                        <div key={row.id} className={`wp-profile-card mode-${row.mode}`}>
                          <div className="wp-profile-top">
                            <div className="wp-profile-ident">
                              <span className="wp-profile-id" dir="ltr">
                                {row.id}
                              </span>
                              <span className="wp-profile-badge" dir="ltr">
                                {row.engine}
                              </span>
                              {engineMismatch && row.discovered && (
                                <span className="wp-profile-badge warn">
                                  {t('workerPoolSettings.engineMismatchBadge', {
                                    engine: row.discovered.engine,
                                  })}
                                </span>
                              )}
                              {badge === 'ready' && (
                                <span className="wp-profile-badge ready">
                                  {t('workerPoolSettings.statusReady')}
                                </span>
                              )}
                              {badge === 'auth_unknown' && (
                                <span className="wp-profile-badge unverified">
                                  {t('workerPoolSettings.statusAuthUnknown')}
                                </span>
                              )}
                              {badge === 'no_login' && (
                                <span className="wp-profile-badge warn">
                                  {t('workerPoolSettings.statusNoLogin')}
                                </span>
                              )}
                              {badge === 'not_found' && (
                                <span className="wp-profile-badge warn">
                                  {t('workerPoolSettings.statusNotFound')}
                                </span>
                              )}
                              {activeCount > 0 && (
                                <span className="wp-profile-badge active">
                                  {t('workerPoolSettings.activeSlots', { count: activeCount })}
                                </span>
                              )}
                            </div>

                            <div className="wp-profile-controls">
                              <div
                                className="wp-segmented"
                                role="radiogroup"
                                aria-label={t('workerPoolSettings.modeAria', { id: row.id })}
                              >
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={row.mode === 'allow'}
                                  className={row.mode === 'allow' ? 'active allow' : ''}
                                  disabled={controlsDisabled}
                                  onClick={() => updateProfile(row.id, { mode: 'allow' })}
                                >
                                  {t('workerPoolSettings.modeAllow')}
                                </button>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={row.mode === 'off'}
                                  className={row.mode === 'off' ? 'active' : ''}
                                  disabled={controlsDisabled}
                                  onClick={() => updateProfile(row.id, { mode: 'off' })}
                                >
                                  {t('workerPoolSettings.modeOff')}
                                </button>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={row.mode === 'blocked'}
                                  className={row.mode === 'blocked' ? 'active blocked' : ''}
                                  disabled={controlsDisabled}
                                  onClick={() => updateProfile(row.id, { mode: 'blocked' })}
                                >
                                  {t('workerPoolSettings.modeBlocked')}
                                </button>
                              </div>
                              {!row.discovered && (
                                <button
                                  type="button"
                                  className="wp-settings-btn small"
                                  disabled={controlsDisabled}
                                  onClick={() => removeCustomProfile(row.id)}
                                >
                                  {t('workerPoolSettings.removeProfile')}
                                </button>
                              )}
                            </div>
                          </div>

                          {row.discovered?.quota && (
                            <ProfileQuotaBadges quota={row.discovered.quota} showBurnRate={row.mode === 'allow'} nowMs={nowMs} />
                          )}

                          {showFields && (
                            <div className="wp-profile-fields">
                              <label className="wp-settings-field">
                                <span>{t('workerPoolSettings.fieldEngine')}</span>
                                <select
                                  dir="ltr"
                                  value={row.engine}
                                  disabled={controlsDisabled || (Boolean(row.discovered) && !engineMismatch)}
                                  onChange={(e) =>
                                    updateProfile(row.id, { engine: e.target.value as Engine })
                                  }
                                >
                                  <option value="codex">codex</option>
                                  <option value="gemini">gemini</option>
                                  <option value="claude">claude</option>
                                </select>
                              </label>
                              <label className="wp-settings-field">
                                <span>{t('workerPoolSettings.fieldMaxConcurrent')}</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={32}
                                  step={1}
                                  dir="ltr"
                                  disabled={controlsDisabled}
                                  value={row.maxConcurrent}
                                  onChange={(e) =>
                                    updateProfile(row.id, { maxConcurrent: e.target.value })
                                  }
                                />
                              </label>
                              <label className="wp-settings-field">
                                <span>{t('workerPoolSettings.fieldWeight')}</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={1000}
                                  step={5}
                                  dir="ltr"
                                  disabled={controlsDisabled}
                                  value={row.weight}
                                  onChange={(e) => updateProfile(row.id, { weight: e.target.value })}
                                />
                              </label>
                              <label className="wp-settings-field">
                                <span>{t('workerPoolSettings.fieldModel')}</span>
                                <input
                                  type="text"
                                  dir="ltr"
                                  disabled={controlsDisabled}
                                  placeholder={
                                    row.discovered?.model ||
                                    t('workerPoolSettings.fieldModelPlaceholder')
                                  }
                                  value={row.model}
                                  onChange={(e) => updateProfile(row.id, { model: e.target.value })}
                                />
                              </label>
                              <label className="wp-settings-field">
                                <span>{t('workerPoolSettings.fieldEffort')}</span>
                                <select
                                  value={row.effort}
                                  disabled={controlsDisabled}
                                  onChange={(e) => updateProfile(row.id, { effort: e.target.value })}
                                >
                                  <option value="">{t('workerPoolSettings.effortDefault')}</option>
                                  {row.effort && !STANDARD_EFFORTS.has(row.effort) && (
                                    <option value={row.effort}>{row.effort}</option>
                                  )}
                                  <option value="low">low</option>
                                  <option value="medium">medium</option>
                                  <option value="high">high</option>
                                  <option value="xhigh">xhigh</option>
                                  <option value="max">max</option>
                                </select>
                              </label>
                              {row.engine === 'codex' && (!row.discovered?.local || Boolean(row.serviceTier)) && (
                                <label className="wp-settings-field">
                                  <span>{t('workerPoolSettings.fieldSpeed')}</span>
                                  <select
                                    value={row.serviceTier}
                                    disabled={controlsDisabled}
                                    onChange={(e) => updateProfile(row.id, { serviceTier: e.target.value })}
                                  >
                                    <option value="">{t('workerPoolSettings.speedDefault')}</option>
                                    {row.serviceTier && !STANDARD_SERVICE_TIERS.has(row.serviceTier) && (
                                      <option value={row.serviceTier}>{row.serviceTier}</option>
                                    )}
                                    <option value="default">{t('workerPoolSettings.speedStandard')}</option>
                                    <option value="fast">{t('workerPoolSettings.speedFast')}</option>
                                    <option value="ultrafast">{t('workerPoolSettings.speedUltrafast')}</option>
                                  </select>
                                </label>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>

        <footer className="wp-settings-foot">
          <span className="wp-settings-foot-status">
            {dirty ? t('workerPoolSettings.unsavedChanges') : t('workerPoolSettings.inSync')}
          </span>
          <div className="wp-settings-foot-actions">
            <button
              type="button"
              className="wp-settings-btn"
              disabled={!dirty || saving || loading}
              onClick={resetDraft}
            >
              {t('workerPoolSettings.reset')}
            </button>
            <button
              type="button"
              className="wp-settings-btn"
              disabled={saving}
              onClick={requestClose}
            >
              {t('workerPoolSettings.cancel')}
            </button>
            <button
              type="button"
              className="wp-settings-btn primary"
              disabled={
                (!dirty && !snapshot?.diskDiffersFromLive) ||
                saving ||
                loading ||
                !snapshot?.writable ||
                mergeConflicts.length > 0
              }
              onClick={() => void saveAndApply()}
            >
              {saving ? t('workerPoolSettings.saving') : t('workerPoolSettings.saveApply')}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
