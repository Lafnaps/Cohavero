import React, {useEffect, useMemo, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {SwitchEngineOptionsView, SwitchEngineResult} from '../src/switch-engine';
import type {Engine} from '../src/types';
import {engineLabel} from './gemini-state';
import {containModalTab} from './modal-focus';
import {
  applySavedSessionChangedError,
  applySavedSessionUnavailableError,
  buildSwitchIntent,
  submitEngineSwitch,
  type SavedSessionNotice,
} from './switch-engine-state';
import {
  CUSTOM_MODEL_SENTINEL,
  buildModelPickerOptions,
  type RawLiveModel,
} from './model-picker-options';
import {subscribeTopic} from './resource-refresh';
import {isImeComposing, useI18n} from './i18n/index.ts';
import './switch-engine.css';

type IO = {
  chatId: string;
  revision: string;
  get: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, value: unknown) => Promise<SwitchEngineResult>;
  newId: () => string;
  onResult: (result: SwitchEngineResult) => void;
};

export function SwitchEngineDialog({
  chatId,
  revision,
  get,
  post,
  newId,
  onResult,
  onClose,
  deniedReason,
}: IO & {onClose: () => void; deniedReason?: string}) {
  const {t} = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const composingRef = useRef(false);
  const submitting = useRef(false);
  const [data, setData] = useState<SwitchEngineOptionsView>();
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | (SavedSessionNotice & {requiresReload?: true})>('');
  const hasSessionNotice = typeof error !== 'string';
  const [busy, setBusy] = useState(false);
  const [engine, setEngine] = useState<Engine>();
  const [profileId, setProfile] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [customMode, setCustomMode] = useState(false);
  const userTouchedModel = useRef(false);
  const userTouchedEffort = useRef(false);
  const [saved, setSaved] = useState(true);
  const [catalogModels, setCatalogModels] = useState<
    Record<string, {models: RawLiveModel[]; source?: string; local?: boolean; warning?: string | boolean; version: number}>
  >({});
  const catalogSeqRef = useRef(0);
  const appliedLiveDefaultKey = useRef('');

  useEffect(() => {
    const opener = document.querySelector<HTMLElement>('.chat-actions-menu > summary');
    const dialog = ref.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener?.isConnected && !document.querySelector('dialog[open]')) opener.focus({preventScroll: true});
    };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    setData(undefined);
    setError('');
    get('/conversations/' + encodeURIComponent(chatId) + '/switch-engine-options', {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    })
      .then((value: SwitchEngineOptionsView) => {
        if (abort.signal.aborted) return;
        if (!value?.current || typeof value.allowed !== 'boolean' || !Array.isArray(value.options)) {
          throw Error(t('switchEngine.optionsUnconfirmed'));
        }
        const available = value.options.filter((g) => g.profiles.some((p) => p.available));
        const initial = available.find((g) => g.engine !== value.current.engine) ?? available[0];
        const profile = initial?.profiles.find((p) => p.available);
        setEngine(initial?.engine);
        setProfile(profile?.id ?? '');
        setModel(profile?.model ?? '');
        setEffort(profile?.effort ?? '');
        setCustomMode(false);
        userTouchedModel.current = false;
        userTouchedEffort.current = false;
        appliedLiveDefaultKey.current = '';
        setSaved(!!profile?.hasSavedSession);
        setData(value);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      });
    return () => abort.abort();
  }, [chatId, get, reload]);

  const [catalogRev, setCatalogRev] = useState(0);
  useEffect(() => subscribeTopic(['model_catalog'], () => setCatalogRev((n) => n + 1)), []);

  const group = data?.options.find((g) => g.engine === engine);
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
        const warning =
          (typeof res?.warning === 'string' && res.warning.trim()) ||
          (typeof res?.catalog?.warning === 'string' && res.catalog.warning.trim()) ||
          undefined;
        const nextVersion = ++catalogSeqRef.current;
        setCatalogModels((old) => ({
          ...old,
          [cacheKey]: {
            models: entries,
            source: res?.catalog?.source || 'fallback',
            local: !!res?.catalog?.local,
            warning,
            version: nextVersion,
          },
        }));
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        const nextVersion = ++catalogSeqRef.current;
        setCatalogModels((old) => ({
          ...old,
          [cacheKey]: {
            models: [],
            source: 'fallback',
            local: false,
            warning: true,
            version: nextVersion,
          },
        }));
      });
    return () => abort.abort();
  }, [engine, profile?.id, get, catalogRev]);

  const catalogKey = `${engine || ''}:${profileId || ''}`;
  const catalogEntry = catalogModels[catalogKey];
  const isLocalProfile =
    catalogEntry?.local === true ||
    profile?.local === true ||
    profileId.startsWith('.codex-local-') ||
    profileId.startsWith('local:');
  const hasLiveCatalog = !!(catalogEntry && catalogEntry.source !== 'fallback' && catalogEntry.models.length > 0);

  const modelOptions = useMemo(() => {
    if (!engine) return [];
    const live = hasLiveCatalog ? catalogEntry!.models : [];
    const fallbackExtra = isLocalProfile
      ? [...(catalogEntry?.models || []).map((m) => (typeof m === 'string' ? m : m?.id || m?.model))]
      : [
          ...(catalogEntry?.models || []).map((m) => (typeof m === 'string' ? m : m?.id || m?.model)),
          ...(group?.profiles || [])
            .filter((p) => !(p.local === true || p.id.startsWith('.codex-local-') || p.id.startsWith('local:')))
            .map((p) => p.model),
        ];
    const sameAsCurrent = data?.current.engine === engine && data?.current.profile === profileId;
    return buildModelPickerOptions({
      engine,
      local: isLocalProfile,
      liveModels: live,
      profileModel: profile?.model,
      currentModel: sameAsCurrent ? data?.current.model : undefined,
      extraProfileModels: fallbackExtra,
    });
  }, [
    engine,
    profileId,
    profile?.model,
    group?.profiles,
    data?.current.engine,
    data?.current.profile,
    data?.current.model,
    catalogEntry,
    hasLiveCatalog,
    isLocalProfile,
  ]);

  const denied = deniedReason || (data && !data.allowed ? data.reason || t('switchEngine.unavailable') : '');
  const same = data?.current.engine === engine && data?.current.profile === profileId && data?.current.model === model.trim();
  const controlsDisabled = busy || !!denied || (hasSessionNotice && error.requiresReload);
  const enabled = !!(data?.allowed && !controlsDisabled && profile?.available && model.trim() && !same);

  useEffect(() => {
    if (customMode) return;
    if (!modelOptions.length) {
      if (model) setModel('');
      return;
    }
    const clean = model.trim();
    const hasExplicitProfileModel = !!(profile?.model || '').trim();
    const preferred = modelOptions.find((o) => o.isDefault)?.id || modelOptions[0].id;
    const liveToken = hasLiveCatalog && catalogEntry ? `${catalogKey}@${catalogEntry.version}` : '';
    if (!userTouchedModel.current && hasLiveCatalog && !hasExplicitProfileModel && appliedLiveDefaultKey.current !== liveToken) {
      appliedLiveDefaultKey.current = liveToken;
      if (preferred && preferred !== model) setModel(preferred);
      return;
    }
    if (!clean || !modelOptions.some((o) => o.id === clean)) {
      userTouchedModel.current = false;
      if (liveToken && !hasExplicitProfileModel) appliedLiveDefaultKey.current = liveToken;
      if (preferred && preferred !== model) setModel(preferred);
    }
  }, [customMode, model, modelOptions, profile?.model, hasLiveCatalog, catalogKey, catalogEntry?.version]);

  const selectedModelOption = useMemo(
    () => (customMode ? undefined : modelOptions.find((o) => o.id === model.trim())),
    [customMode, modelOptions, model],
  );
  const availableEfforts = useMemo(
    () => (Array.isArray(selectedModelOption?.efforts) ? selectedModelOption.efforts : []),
    [selectedModelOption],
  );

  useEffect(() => {
    if (customMode) return;
    if (!selectedModelOption || !Array.isArray(selectedModelOption.efforts)) return;
    if (selectedModelOption.efforts.length === 0) {
      if (effort !== '') setEffort('');
      return;
    }
    if (effort && selectedModelOption.efforts.includes(effort)) return;
    const preferredEffort =
      (profile?.effort && selectedModelOption.efforts.includes(profile.effort) ? profile.effort : '') ||
      (selectedModelOption.defaultEffort && selectedModelOption.efforts.includes(selectedModelOption.defaultEffort)
        ? selectedModelOption.defaultEffort
        : '') ||
      selectedModelOption.efforts[0];
    if (preferredEffort !== effort) setEffort(preferredEffort);
  }, [customMode, selectedModelOption, effort, profile?.effort]);

  function selectProfile(targetEngine: Engine, id?: string) {
    const profiles = data?.options.find((g) => g.engine === targetEngine)?.profiles || [];
    const next = id ? profiles.find((p) => p.id === id) : profiles.find((p) => p.available);
    if (hasSessionNotice) setError('');
    setEngine(targetEngine);
    setProfile(next?.id || '');
    setModel(next?.model || '');
    setEffort(next?.effort || '');
    setCustomMode(false);
    userTouchedModel.current = false;
    userTouchedEffort.current = false;
    appliedLiveDefaultKey.current = '';
    setSaved(!!next?.hasSavedSession);
  }

  async function submit() {
    if (!enabled || submitting.current || !data || !engine || !profile) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const targetEffort =
        !customMode && selectedModelOption && Array.isArray(selectedModelOption.efforts)
          ? selectedModelOption.efforts.length > 0
            ? selectedModelOption.efforts.includes(effort)
              ? effort
              : selectedModelOption.defaultEffort || selectedModelOption.efforts[0]
            : ''
          : effort.trim() || profile.effort || undefined;
      const intent = buildSwitchIntent(engine, profile, model.trim(), targetEffort, saved);
      const result = await submitEngineSwitch(chatId, intent, post, newId);
      onResult(result);
      onClose();
    } catch (e) {
      const changed = applySavedSessionChangedError(data, engine, profile.id, e);
      const rejected = changed ?? applySavedSessionUnavailableError(data, engine, profile.id, e);
      if (rejected) {
        setData(rejected.data);
        setSaved(false);
        setError({...rejected.notice, requiresReload: changed?.requiresReload});
      } else {
        setError((e as Error).message);
      }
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
      aria-labelledby="switch-title"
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
          <h2 id="switch-title">{t('switchEngine.title')}</h2>
          {data && (
            <div className="engine-switch-current">
              {t('switchEngine.nowPrefix')}<strong>{[engineLabel(data.current.engine), data.current.profile, data.current.model].filter(Boolean).join(' · ')}</strong>
            </div>
          )}
        </div>
        <button type="button" className="engine-switch-close" aria-label={t('switchEngine.closeAria')} disabled={busy} onClick={onClose}>
          ×
        </button>
      </div>
      {!data && !error && <p role="status">{t('switchEngine.loadingOptions')}</p>}
      {data && (
        <>
          <fieldset disabled={controlsDisabled}>
            <legend>{t('switchEngine.targetLegend')}</legend>
            <label>
              {t('newChat.engine')}
              <select value={engine || ''} onChange={(e) => selectProfile(e.target.value as Engine)}>
                {data.options.map((g) => (
                  <option key={g.engine} value={g.engine} disabled={!g.profiles.some((p) => p.available)}>
                    {g.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('audit.profileLabel')}
              <select value={profileId} onChange={(e) => engine && selectProfile(engine, e.target.value)}>
                {group?.profiles.map((p) => (
                  <option key={p.id} value={p.id} disabled={!p.available}>
                    {p.id}
                    {p.available ? '' : t('switchEngine.profileUnavailableSuffix')}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('newChat.model')}
              <select
                aria-label={t('newChat.model')}
                value={selectValue}
                onChange={(e) => {
                  userTouchedModel.current = true;
                  if (e.target.value === CUSTOM_MODEL_SENTINEL) {
                    setCustomMode(true);
                  } else {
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
                  aria-label={t('newChat.customModelAria')}
                  value={model}
                  placeholder={
                    engine === 'gemini'
                      ? t('switchEngine.placeholderGemini')
                      : engine === 'claude'
                        ? t('newChat.placeholderClaude')
                        : t('switchEngine.placeholderCodex')
                  }
                  onChange={(e) => {
                    userTouchedModel.current = true;
                    setModel(e.target.value);
                  }}
                  autoComplete="off"
                />
              </label>
            )}
            {!customMode && availableEfforts.length > 0 && (
              <label>
                {t('audit.effortLabel')}
                <select
                  aria-label={t('switchEngine.effortAria')}
                  value={availableEfforts.includes(effort) ? effort : availableEfforts[0]}
                  onChange={(e) => {
                    userTouchedEffort.current = true;
                    setEffort(e.target.value);
                  }}
                >
                  {availableEfforts.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {catalogEntry?.warning && (
              <small className="engine-switch-hint" role="status">
                {t('newChat.catalogUnavailable')}
              </small>
            )}
            {profile?.hasSavedSession && (
              <label>
                {t('switchEngine.sessionLabel')}
                <select value={saved ? 'resume_saved' : 'fresh'} onChange={(e) => setSaved(e.target.value === 'resume_saved')}>
                  <option value="resume_saved">{t('switchEngine.resumeSavedOption', {id: profile.savedSessionId?.slice(0, 8) || ''})}</option>
                  <option value="fresh">{t('switchEngine.freshSessionOption')}</option>
                </select>
              </label>
            )}
            {!hasSessionNotice && profile && !profile.hasSavedSession && profile.missingSavedSessionId && (
              <small className="engine-switch-hint" role="status">
                {t('switchEngine.savedSessionMissing', {id: profile.missingSavedSessionId.slice(0, 8)})}
              </small>
            )}
          </fieldset>
          <p className="engine-switch-hint">
            {t('switchEngine.historyPreservedHint', {engine: engineLabel(data.current.engine)})}
          </p>
          {denied && <p role="status">{denied}</p>}
          {!denied && (!profile || same) && (
            <p className="engine-switch-hint">{same ? t('switchEngine.sameSelected') : t('switchEngine.noAvailableProfile')}</p>
          )}
          <div className="engine-switch-actions">
            <button type="button" className="primary" disabled={!enabled} onClick={() => void submit()}>
              {t('switchEngine.title')}
            </button>
          </div>
        </>
      )}
      {busy && <p role="status">{t('switchEngine.switching')}</p>}
      {error && <p role="alert">{hasSessionNotice ? t(error.key, error.params) : error}</p>}
      {(error || denied) && (
        <button type="button" disabled={busy} onClick={() => setReload((n) => n + 1)}>
          {t('switchEngine.refreshOptions')}
        </button>
      )}
    </dialog>,
    document.body,
  );
}
