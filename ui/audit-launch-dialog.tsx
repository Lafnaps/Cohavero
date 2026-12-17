import React, {useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {Engine} from '../src/types';
import {engineLabel} from './gemini-state';
import {containModalTab} from './modal-focus';
import {
  CUSTOM_MODEL_SENTINEL,
  buildModelPickerOptions,
  type RawLiveModel,
} from './model-picker-options';
import {subscribeTopic} from './resource-refresh';
import {isImeComposing, useI18n} from './i18n/index.ts';
import './switch-engine.css';

interface ProfileOption {
  id: string;
  engine: Engine;
  model?: string;
  effort?: string;
  local?: boolean;
  hasLogin?: boolean;
  authStatus?: string | null;
  canAttempt?: boolean;
}

function profileAvailable(p: ProfileOption): boolean {
  return p.canAttempt === true || p.hasLogin === true || (p.engine === 'gemini' && p.authStatus !== 'required');
}

function makeClientAuditKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `manual-${crypto.randomUUID()}`;
    }
  } catch {}
  return `manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function AuditLaunchDialog({
  chatId,
  currentEngine,
  currentModel,
  currentCwd,
  profiles,
  get,
  post,
  onStarted,
  onClose,
}: {
  chatId: string;
  currentEngine: Engine;
  currentModel?: string;
  currentCwd?: string;
  profiles: ProfileOption[];
  get: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, value: unknown) => Promise<any>;
  onStarted?: () => void;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const composingRef = useRef(false);
  const submitting = useRef(false);
  const intentKeyRef = useRef<string>(makeClientAuditKey());

  const groupedEngines = useMemo(() => {
    const engines: Engine[] = ['codex', 'gemini', 'claude'];
    return engines
      .map((eng) => ({
        engine: eng,
        label: engineLabel(eng),
        profiles: profiles.filter((p) => p.engine === eng && profileAvailable(p)),
      }))
      .filter((g) => g.profiles.length > 0);
  }, [profiles]);

  const initialGroup = useMemo(() => {
    const cross = groupedEngines.find((g) => g.engine !== currentEngine);
    return cross || groupedEngines[0];
  }, [groupedEngines, currentEngine]);

  const initialProfile = useMemo(() => {
    if (!initialGroup) return undefined;
    const nonLocal = initialGroup.profiles.filter((p) => !p.local);
    const pool = nonLocal.length ? nonLocal : initialGroup.profiles;
    return pool.find((p) => p.id === '.codex' || p.id === '.codex-work' || p.id === '.gemini') || pool[0];
  }, [initialGroup]);

  const [engine, setEngine] = useState<Engine | ''>(initialGroup?.engine || '');
  const [profileId, setProfileId] = useState<string>(initialProfile?.id || '');
  const [model, setModel] = useState<string>(initialProfile?.model || '');
  const [effort, setEffort] = useState<string>(initialProfile?.effort || 'high');
  const [customMode, setCustomMode] = useState(false);
  const [goal, setGoal] = useState('Independent audit of recent changes and current repository code');
  const [workdir, setWorkdir] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [catalogModels, setCatalogModels] = useState<
    Record<string, {models: RawLiveModel[]; source?: string; local?: boolean; warning?: string}>
  >({});

  useEffect(() => {
    const opener = document.querySelector<HTMLElement>('.chat-actions-menu > summary');
    const dialog = ref.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener?.isConnected && !document.querySelector('dialog[open]')) opener.focus({preventScroll: true});
    };
  }, []);

  const [catalogRev, setCatalogRev] = useState(0);
  useEffect(() => subscribeTopic(['model_catalog'], () => setCatalogRev((n) => n + 1)), []);

  const group = groupedEngines.find((g) => g.engine === engine);
  const profile = group?.profiles.find((p) => p.id === profileId);

  useEffect(() => {
    if (!engine || !profile?.id) return;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]);
    const cacheKey = `${engine}:${profile.id}`;
    get('/model-catalog?engine=' + encodeURIComponent(engine) + '&profile=' + encodeURIComponent(profile.id), {signal})
      .then((res: any) => {
        if (abort.signal.aborted) return;
        const entries: RawLiveModel[] = Array.isArray(res?.catalog?.models) ? res.catalog.models : [];
        setCatalogModels((old) => ({
          ...old,
          [cacheKey]: {
            models: entries,
            source: res?.catalog?.source || 'fallback',
            local: !!res?.catalog?.local,
          },
        }));
      })
      .catch(() => {});
    return () => abort.abort();
  }, [engine, profile?.id, get, catalogRev]);

  const catalogKey = `${engine || ''}:${profileId || ''}`;
  const catalogEntry = catalogModels[catalogKey];
  const isLocalProfile = !!(catalogEntry?.local || profile?.local || profileId.startsWith('.codex-local-'));
  const hasLiveCatalog = !!(catalogEntry && catalogEntry.source !== 'fallback' && catalogEntry.models.length > 0);

  const modelOptions = useMemo(() => {
    if (!engine) return [];
    const live = hasLiveCatalog ? catalogEntry!.models : [];
    return buildModelPickerOptions({
      engine,
      local: isLocalProfile,
      liveModels: live,
      profileModel: profile?.model,
    });
  }, [engine, hasLiveCatalog, catalogEntry, isLocalProfile, profile?.model]);

  const selectedModelOption = useMemo(
    () => (customMode ? undefined : modelOptions.find((o) => o.id === model.trim())),
    [customMode, modelOptions, model],
  );
  const availableEfforts = useMemo(
    () => (Array.isArray(selectedModelOption?.efforts) ? selectedModelOption.efforts : []),
    [selectedModelOption],
  );

  useEffect(() => {
    if (customMode || !modelOptions.length) return;
    if (!model.trim() || !modelOptions.some((o) => o.id === model.trim())) {
      setModel(modelOptions.find((o) => o.isDefault)?.id || modelOptions[0].id);
    }
  }, [customMode, model, modelOptions]);

  useEffect(() => {
    if (customMode || !selectedModelOption || !Array.isArray(selectedModelOption.efforts)) return;
    if (selectedModelOption.efforts.length === 0) {
      if (effort !== '') setEffort('');
      return;
    }
    if (effort && selectedModelOption.efforts.includes(effort)) return;
    const preferred =
      (selectedModelOption.efforts.includes('high') ? 'high' : '') ||
      (profile?.effort && selectedModelOption.efforts.includes(profile.effort) ? profile.effort : '') ||
      selectedModelOption.defaultEffort ||
      selectedModelOption.efforts[0];
    setEffort(preferred);
  }, [customMode, selectedModelOption, effort, profile?.effort]);

  function pickEngine(nextEngine: Engine, nextProfileId?: string) {
    const g = groupedEngines.find((x) => x.engine === nextEngine);
    const pool = g?.profiles || [];
    const nonLocal = pool.filter((p) => !p.local);
    const p =
      (nextProfileId ? pool.find((x) => x.id === nextProfileId) : undefined) ||
      (nonLocal.length ? nonLocal[0] : pool[0]);
    setEngine(nextEngine);
    setProfileId(p?.id || '');
    setModel(p?.model || '');
    setEffort(p?.effort || 'high');
    setCustomMode(false);
  }

  // Preserve the same client idempotency key across network retries for the same
  // user intent, regenerating ONLY when the user explicitly modifies request parameters.
  const intentSignature = JSON.stringify([engine, profileId, model.trim(), effort, goal.trim(), workdir.trim()]);
  const prevSigRef = useRef<string>(intentSignature);
  if (prevSigRef.current !== intentSignature) {
    prevSigRef.current = intentSignature;
    intentKeyRef.current = makeClientAuditKey();
  }

  async function submit() {
    if (submitting.current || !engine || !profile || !model.trim() || !goal.trim()) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await post(`/conversations/${encodeURIComponent(chatId)}/audits`, {
        key: intentKeyRef.current,
        engine,
        profile: profile.id,
        model: model.trim(),
        effort: availableEfforts.length > 0 ? effort : undefined,
        goal: goal.trim(),
        ...(workdir.trim() ? {workdir: workdir.trim()} : {}),
      });
      onStarted?.();
      onClose();
    } catch (e) {
      setError((e as Error).message || t('audit.launchFailed'));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const selectValue = customMode
    ? CUSTOM_MODEL_SENTINEL
    : modelOptions.some((o) => o.id === model.trim())
      ? model.trim()
      : modelOptions[0]?.id || '';

  return createPortal(
    <dialog
      ref={ref}
      className="engine-switch-dialog"
      aria-labelledby="audit-launch-title"
      onCompositionStart={() => { composingRef.current = true; }}
      onCompositionEnd={() => { composingRef.current = false; }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && (composingRef.current || isImeComposing(e))) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        containModalTab(e);
      }}
      onCancel={(e) => {
        e.preventDefault();
        if (composingRef.current) return;
        if (!submitting.current) onClose();
      }}
    >
      <div className="engine-switch-header">
        <div>
          <h2 id="audit-launch-title">{t('audit.launchTitle')}</h2>
          <div className="engine-switch-current">
            {t('audit.currentLanePrefix')}<strong>{[engineLabel(currentEngine), currentModel].filter(Boolean).join(' · ')}</strong>
          </div>
        </div>
        <button type="button" className="engine-switch-close" aria-label={t('audit.closeLaunchAria')} disabled={busy} onClick={onClose}>
          ×
        </button>
      </div>
      {!groupedEngines.length ? (
        <p role="status">{t('audit.noProfiles')}</p>
      ) : (
        <>
          <fieldset disabled={busy}>
            <legend>{t('audit.auditorLegend')}</legend>
            <label>
              {t('newChat.engine')}
              <select aria-label={t('audit.engineAria')} value={engine} onChange={(e) => pickEngine(e.target.value as Engine)}>
                {groupedEngines.map((g) => (
                  <option key={g.engine} value={g.engine}>
                    {g.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('audit.profileLabel')}
              <select
                aria-label={t('audit.profileAria')}
                value={profileId}
                onChange={(e) => engine && pickEngine(engine, e.target.value)}
              >
                {group?.profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('newChat.model')}
              <select
                aria-label={t('audit.modelAria')}
                value={selectValue}
                onChange={(e) => {
                  if (e.target.value === CUSTOM_MODEL_SENTINEL) setCustomMode(true);
                  else {
                    setCustomMode(false);
                    setModel(e.target.value);
                  }
                }}
              >
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                <option value={CUSTOM_MODEL_SENTINEL}>{t('newChat.customModelOption')}</option>
              </select>
            </label>
            {customMode && (
              <label>
                {t('newChat.modelIdLabel')}
                <input
                  aria-label={t('audit.customModelAria')}
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  autoComplete="off"
                />
              </label>
            )}
            {!customMode && availableEfforts.length > 0 && (
              <label>
                {t('audit.effortLabel')}
                <select
                  aria-label={t('audit.effortAria')}
                  value={availableEfforts.includes(effort) ? effort : availableEfforts[0]}
                  onChange={(e) => setEffort(e.target.value)}
                >
                  {availableEfforts.map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {lvl}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              {t('audit.goalLabel')}
              <textarea
                aria-label={t('audit.goalLabel')}
                rows={3}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
              />
            </label>
            <label title={t('audit.workdirTitle')}>
              {t('audit.workdirLabel')}
              <input
                aria-label={t('audit.workdirAria')}
                value={workdir}
                placeholder={currentCwd ? t('audit.workdirDefaultCwd', {cwd: currentCwd}) : t('audit.workdirDefaultFallback')}
                onChange={(e) => setWorkdir(e.target.value)}
                autoComplete="off"
              />
            </label>
          </fieldset>
          <p className="engine-switch-hint">
            {t('audit.launchHint')}
          </p>
          {error && <p role="alert">{error}</p>}
          <div className="engine-switch-actions">
            <button
              type="button"
              className="primary"
              disabled={busy || !engine || !profile || !model.trim() || !goal.trim()}
              onClick={() => void submit()}
            >
              {busy ? t('audit.starting') : t('audit.startBtn')}
            </button>
          </div>
        </>
      )}
    </dialog>,
    document.body,
  );
}
