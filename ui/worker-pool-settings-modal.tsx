import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  DiscoveredWorkerProfile,
  NormalizedWorkerPoolSettings,
  WorkerPoolSettingsSnapshot,
} from '../src/worker-pool-settings.ts';
import type { Engine } from '../src/types.ts';
import { isImeComposing, useI18n } from './i18n/index.ts';
import { containModalTab } from './modal-focus.ts';
import './worker-pool-settings-modal.css';

type ProfileMode = 'allow' | 'off' | 'blocked';

interface DraftProfileRow {
  id: string;
  engine: Engine;
  discovered: DiscoveredWorkerProfile | null;
  mode: ProfileMode;
  maxConcurrent: string;
  weight: string;
  model: string;
  effort: string;
  keepWhenOff: boolean;
}

interface DraftState {
  enabled: boolean;
  maxConcurrentGlobal: string;
  defaultTimeoutSeconds: string;
  spawnJitterMinMs: string;
  spawnJitterMaxMs: string;
  auditMaxConcurrentGlobal: string;
  profiles: DraftProfileRow[];
}

interface FeedbackBanner {
  tone: 'ok' | 'error' | 'warn';
  text: string;
  conflict?: boolean;
}

export interface WorkerPoolSettingsModalProps {
  api: (path: string) => Promise<any>;
  post: (path: string, body?: any) => Promise<any>;
  onClose: () => void;
  initialSnapshot?: WorkerPoolSettingsSnapshot;
}

function inferEngineFromId(profileId: string): Engine {
  const lower = profileId.trim().toLowerCase();
  if (lower.startsWith('.gemini') || lower.includes('gemini')) return 'gemini';
  if (lower.startsWith('.claude') || lower.includes('claude')) return 'claude';
  return 'codex';
}

function buildDraftFromSettings(
  workerPool: NormalizedWorkerPoolSettings,
  auditMaxConcurrentGlobal: number,
  discoveredProfiles: readonly DiscoveredWorkerProfile[],
): DraftState {
  const discoveredById = new Map(discoveredProfiles.map((p) => [p.id, p]));
  const disallowedSet = new Set(workerPool.disallowedProfiles);
  const allIds = new Set<string>([
    ...discoveredProfiles.map((p) => p.id),
    ...Object.keys(workerPool.profiles || {}),
    ...workerPool.disallowedProfiles,
  ]);

  const rows: DraftProfileRow[] = Array.from(allIds)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((id) => {
      const disc = discoveredById.get(id) ?? null;
      const cfgEntry = workerPool.profiles?.[id];
      const isBlocked = disallowedSet.has(id);
      const mode: ProfileMode = isBlocked
        ? 'blocked'
        : cfgEntry?.enabled
          ? 'allow'
          : 'off';
      return {
        id,
        engine: disc?.engine ?? cfgEntry?.engine ?? inferEngineFromId(id),
        discovered: disc,
        mode,
        maxConcurrent: String(cfgEntry?.maxConcurrent ?? 3),
        weight: String(cfgEntry?.weight ?? 20),
        model: cfgEntry?.model ?? '',
        effort: cfgEntry?.effort ?? '',
        keepWhenOff: Boolean(cfgEntry && !isBlocked),
      };
    });

  return {
    enabled: Boolean(workerPool.enabled),
    maxConcurrentGlobal: String(workerPool.maxConcurrentGlobal),
    defaultTimeoutSeconds: String(workerPool.defaultTimeoutSeconds),
    spawnJitterMinMs: String(workerPool.spawnJitterMinMs),
    spawnJitterMaxMs: String(workerPool.spawnJitterMaxMs),
    auditMaxConcurrentGlobal: String(auditMaxConcurrentGlobal),
    profiles: rows,
  };
}

function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function serializeDraftComparable(draft: DraftState): string {
  return JSON.stringify({
    enabled: draft.enabled,
    maxConcurrentGlobal: draft.maxConcurrentGlobal.trim(),
    defaultTimeoutSeconds: draft.defaultTimeoutSeconds.trim(),
    spawnJitterMinMs: draft.spawnJitterMinMs.trim(),
    spawnJitterMaxMs: draft.spawnJitterMaxMs.trim(),
    auditMaxConcurrentGlobal: draft.auditMaxConcurrentGlobal.trim(),
    profiles: draft.profiles.map((p) => ({
      id: p.id,
      engine: p.engine,
      mode: p.mode,
      keepWhenOff: p.keepWhenOff,
      maxConcurrent: p.maxConcurrent.trim(),
      weight: p.weight.trim(),
      model: p.model.trim(),
      effort: p.effort.trim(),
    })),
  });
}

const STANDARD_EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh', 'max']);

export function WorkerPoolSettingsModal({
  api,
  post,
  onClose,
  initialSnapshot,
}: WorkerPoolSettingsModalProps) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<WorkerPoolSettingsSnapshot | null>(initialSnapshot ?? null);
  const [draft, setDraft] = useState<DraftState | null>(() =>
    initialSnapshot
      ? buildDraftFromSettings(
          initialSnapshot.workerPool,
          initialSnapshot.auditMaxConcurrentGlobal,
          initialSnapshot.discoveredProfiles,
        )
      : null,
  );
  const [baselineKey, setBaselineKey] = useState<string>(() =>
    initialSnapshot
      ? serializeDraftComparable(
          buildDraftFromSettings(
            initialSnapshot.workerPool,
            initialSnapshot.auditMaxConcurrentGlobal,
            initialSnapshot.discoveredProfiles,
          ),
        )
      : '',
  );
  const [loading, setLoading] = useState(!initialSnapshot);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [newProfileId, setNewProfileId] = useState('');
  const dialogRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const adoptSnapshot = useCallback((next: WorkerPoolSettingsSnapshot) => {
    const nextDraft = buildDraftFromSettings(
      next.workerPool,
      next.auditMaxConcurrentGlobal,
      next.discoveredProfiles,
    );
    setSnapshot(next);
    setDraft(nextDraft);
    setBaselineKey(serializeDraftComparable(nextDraft));
  }, []);

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = (await api('/worker-pool/settings')) as WorkerPoolSettingsSnapshot;
      if (!mountedRef.current) return;
      adoptSnapshot(data);
    } catch (err: any) {
      if (!mountedRef.current) return;
      setLoadError(String(err?.message || err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [api, adoptSnapshot]);

  useEffect(() => {
    if (!initialSnapshot) {
      void loadSnapshot();
    }
  }, [initialSnapshot, loadSnapshot]);

  const dirty = useMemo(() => {
    if (!draft) return false;
    return serializeDraftComparable(draft) !== baselineKey;
  }, [draft, baselineKey]);

  const requestClose = useCallback(() => {
    if (saving) return;
    if (dirty && !window.confirm(t('workerPoolSettings.confirmDiscard'))) return;
    onClose();
  }, [saving, dirty, onClose, t]);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposing(e)) {
        e.preventDefault();
        requestClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [requestClose]);

  const enabledProfilesCount = useMemo(
    () => (draft ? draft.profiles.filter((p) => p.mode === 'allow').length : 0),
    [draft],
  );

  function updateProfile(id: string, patch: Partial<DraftProfileRow>) {
    setFeedback(null);
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        profiles: prev.profiles.map((row) => {
          if (row.id !== id) return row;
          const next = { ...row, ...patch };
          if (patch.mode === 'allow') next.keepWhenOff = true;
          if (patch.mode === 'blocked') next.keepWhenOff = false;
          return next;
        }),
      };
    });
  }

  function removeCustomProfile(id: string) {
    setFeedback(null);
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        profiles: prev.profiles.filter((row) => row.id !== id || Boolean(row.discovered)),
      };
    });
  }

  function addCustomProfile() {
    const trimmed = newProfileId.trim();
    if (!trimmed || trimmed.length > 128 || /[\x00-\x1f\x7f]/.test(trimmed)) {
      setFeedback({ tone: 'error', text: t('workerPoolSettings.validationProfileId') });
      return;
    }
    if (draft?.profiles.some((p) => p.id === trimmed)) {
      setFeedback({ tone: 'error', text: t('workerPoolSettings.validationDuplicateProfile', { id: trimmed }) });
      return;
    }
    setFeedback(null);
    setNewProfileId('');
    setDraft((prev) => {
      if (!prev) return prev;
      const added: DraftProfileRow = {
        id: trimmed,
        engine: inferEngineFromId(trimmed),
        discovered: null,
        mode: 'allow',
        maxConcurrent: '3',
        weight: '20',
        model: '',
        effort: '',
        keepWhenOff: true,
      };
      return {
        ...prev,
        profiles: [...prev.profiles, added].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true })),
      };
    });
  }

  function loadDiskValuesIntoDraft() {
    if (!snapshot?.diskSettings) return;
    setFeedback(null);
    setDraft(
      buildDraftFromSettings(
        snapshot.diskSettings.workerPool,
        snapshot.diskSettings.auditMaxConcurrentGlobal,
        snapshot.discoveredProfiles,
      ),
    );
  }

  function resetDraft() {
    if (!snapshot) return;
    setFeedback(null);
    setDraft(
      buildDraftFromSettings(
        snapshot.workerPool,
        snapshot.auditMaxConcurrentGlobal,
        snapshot.discoveredProfiles,
      ),
    );
  }

  async function saveAndApply() {
    if (!draft || !snapshot || saving || !snapshot.writable) return;

    const maxConcurrentGlobal = parseStrictInt(draft.maxConcurrentGlobal);
    if (maxConcurrentGlobal === null || maxConcurrentGlobal < 1 || maxConcurrentGlobal > 64) {
      setFeedback({
        tone: 'error',
        text: t('workerPoolSettings.validationRange', {
          field: t('workerPoolSettings.maxConcurrentGlobal'),
          min: 1,
          max: 64,
        }),
      });
      return;
    }
    const defaultTimeoutSeconds = parseStrictInt(draft.defaultTimeoutSeconds);
    if (defaultTimeoutSeconds === null || defaultTimeoutSeconds < 60 || defaultTimeoutSeconds > 3600) {
      setFeedback({
        tone: 'error',
        text: t('workerPoolSettings.validationRange', {
          field: t('workerPoolSettings.defaultTimeoutSeconds'),
          min: 60,
          max: 3600,
        }),
      });
      return;
    }
    const spawnJitterMinMs = parseStrictInt(draft.spawnJitterMinMs);
    if (spawnJitterMinMs === null || spawnJitterMinMs < 0 || spawnJitterMinMs > 60_000) {
      setFeedback({
        tone: 'error',
        text: t('workerPoolSettings.validationRange', {
          field: t('workerPoolSettings.spawnJitterMinMs'),
          min: 0,
          max: 60000,
        }),
      });
      return;
    }
    const spawnJitterMaxMs = parseStrictInt(draft.spawnJitterMaxMs);
    if (spawnJitterMaxMs === null || spawnJitterMaxMs < 0 || spawnJitterMaxMs > 60_000) {
      setFeedback({
        tone: 'error',
        text: t('workerPoolSettings.validationRange', {
          field: t('workerPoolSettings.spawnJitterMaxMs'),
          min: 0,
          max: 60000,
        }),
      });
      return;
    }
    if (spawnJitterMinMs > spawnJitterMaxMs) {
      setFeedback({ tone: 'error', text: t('workerPoolSettings.validationJitterOrder') });
      return;
    }
    const auditMaxConcurrentGlobal = parseStrictInt(draft.auditMaxConcurrentGlobal);
    if (auditMaxConcurrentGlobal === null || auditMaxConcurrentGlobal < 1 || auditMaxConcurrentGlobal > 16) {
      setFeedback({
        tone: 'error',
        text: t('workerPoolSettings.validationRange', {
          field: t('workerPoolSettings.auditMaxConcurrentGlobal'),
          min: 1,
          max: 16,
        }),
      });
      return;
    }

    const profilesPayload: Record<string, any> = {};
    const disallowedProfiles: string[] = [];

    for (const row of draft.profiles) {
      if (row.mode === 'blocked') {
        disallowedProfiles.push(row.id);
        continue;
      }
      if (row.mode === 'off' && !row.keepWhenOff) {
        continue;
      }
      const maxConcurrent = parseStrictInt(row.maxConcurrent);
      if (maxConcurrent === null || maxConcurrent < 1 || maxConcurrent > 32) {
        setFeedback({
          tone: 'error',
          text: t('workerPoolSettings.validationRange', {
            field: `${row.id} · ${t('workerPoolSettings.fieldMaxConcurrent')}`,
            min: 1,
            max: 32,
          }),
        });
        return;
      }
      const weight = parseStrictInt(row.weight);
      if (weight === null || weight < 1 || weight > 1000) {
        setFeedback({
          tone: 'error',
          text: t('workerPoolSettings.validationRange', {
            field: `${row.id} · ${t('workerPoolSettings.fieldWeight')}`,
            min: 1,
            max: 1000,
          }),
        });
        return;
      }
      const model = row.model.trim();
      const effort = row.effort.trim();
      profilesPayload[row.id] = {
        enabled: row.mode === 'allow',
        engine: row.engine,
        maxConcurrent,
        weight,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      };
    }

    setSaving(true);
    setFeedback(null);
    try {
      const res = await post('/worker-pool/settings', {
        expectedConfigSha256: snapshot.configSha256,
        auditMaxConcurrentGlobal,
        workerPool: {
          enabled: draft.enabled,
          maxConcurrentGlobal,
          defaultTimeoutSeconds,
          spawnJitterMinMs,
          spawnJitterMaxMs,
          profiles: profilesPayload,
          disallowedProfiles,
        },
      });
      if (!mountedRef.current) return;
      if (res?.settings) {
        adoptSnapshot(res.settings);
      }
      setFeedback({
        tone: 'ok',
        text: res?.persisted
          ? t('workerPoolSettings.savedLive')
          : t('workerPoolSettings.savedInMemory'),
      });
    } catch (err: any) {
      if (!mountedRef.current) return;
      const isConflict = err?.code === 'CONFIG_CAS_CONFLICT';
      setFeedback({
        tone: 'error',
        text: String(err?.message || err),
        conflict: isConflict,
      });
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  return createPortal(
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
              onClick={() => {
                setFeedback(null);
                void loadSnapshot();
              }}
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
              <button type="button" className="wp-settings-btn small" onClick={() => void loadSnapshot()}>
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
                    onClick={loadDiskValuesIntoDraft}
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

              {feedback && (
                <div
                  className={`wp-settings-banner ${feedback.tone}`}
                  role={feedback.tone === 'error' ? 'alert' : 'status'}
                >
                  <span>{feedback.text}</span>
                  {feedback.conflict && (
                    <button
                      type="button"
                      className="wp-settings-btn small"
                      onClick={() => {
                        setFeedback(null);
                        void loadSnapshot();
                      }}
                    >
                      {t('workerPoolSettings.conflictReload')}
                    </button>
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
                    disabled={!snapshot.writable || saving}
                    onChange={(e) => {
                      setFeedback(null);
                      setDraft((prev) => (prev ? { ...prev, enabled: e.target.checked } : prev));
                    }}
                  />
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
                      disabled={!snapshot.writable || saving}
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
                      disabled={!snapshot.writable || saving}
                      value={draft.defaultTimeoutSeconds}
                      onChange={(e) => {
                        setFeedback(null);
                        setDraft((prev) => (prev ? { ...prev, defaultTimeoutSeconds: e.target.value } : prev));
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
                      disabled={!snapshot.writable || saving}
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
                      disabled={!snapshot.writable || saving}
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
                      disabled={!snapshot.writable || saving}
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
                    disabled={!snapshot.writable || saving}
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
                    disabled={!snapshot.writable || saving || !newProfileId.trim()}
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
                      const showFields = row.mode === 'allow' || (row.mode === 'off' && row.keepWhenOff);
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
                              {row.discovered ? (
                                <span
                                  className={`wp-profile-badge ${row.discovered.hasLogin ? 'ready' : 'warn'}`}
                                >
                                  {row.discovered.hasLogin
                                    ? t('workerPoolSettings.statusReady')
                                    : t('workerPoolSettings.statusNoLogin')}
                                </span>
                              ) : (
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
                                  disabled={!snapshot.writable || saving}
                                  onClick={() => updateProfile(row.id, { mode: 'allow' })}
                                >
                                  {t('workerPoolSettings.modeAllow')}
                                </button>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={row.mode === 'off'}
                                  className={row.mode === 'off' ? 'active' : ''}
                                  disabled={!snapshot.writable || saving}
                                  onClick={() => updateProfile(row.id, { mode: 'off' })}
                                >
                                  {t('workerPoolSettings.modeOff')}
                                </button>
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={row.mode === 'blocked'}
                                  className={row.mode === 'blocked' ? 'active blocked' : ''}
                                  disabled={!snapshot.writable || saving}
                                  onClick={() => updateProfile(row.id, { mode: 'blocked' })}
                                >
                                  {t('workerPoolSettings.modeBlocked')}
                                </button>
                              </div>
                              {!row.discovered && (
                                <button
                                  type="button"
                                  className="wp-settings-btn small"
                                  disabled={!snapshot.writable || saving}
                                  onClick={() => removeCustomProfile(row.id)}
                                >
                                  {t('workerPoolSettings.removeProfile')}
                                </button>
                              )}
                            </div>
                          </div>

                          {showFields && (
                            <div className="wp-profile-fields">
                              <label className="wp-settings-field">
                                <span>{t('workerPoolSettings.fieldEngine')}</span>
                                <select
                                  dir="ltr"
                                  value={row.engine}
                                  disabled={!snapshot.writable || saving || Boolean(row.discovered)}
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
                                  disabled={!snapshot.writable || saving}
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
                                  disabled={!snapshot.writable || saving}
                                  value={row.weight}
                                  onChange={(e) => updateProfile(row.id, { weight: e.target.value })}
                                />
                              </label>
                              <label className="wp-settings-field">
                                <span>{t('workerPoolSettings.fieldModel')}</span>
                                <input
                                  type="text"
                                  dir="ltr"
                                  disabled={!snapshot.writable || saving}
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
                                  disabled={!snapshot.writable || saving}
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
              disabled={!dirty || saving}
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
              disabled={(!dirty && !snapshot?.diskDiffersFromLive) || saving || !snapshot?.writable}
              onClick={() => void saveAndApply()}
            >
              {saving ? t('workerPoolSettings.saving') : t('workerPoolSettings.saveApply')}
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
