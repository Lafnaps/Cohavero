import React, {useEffect, useMemo, useState} from 'react';
import {GeminiFields} from './gemini-fields';
import {validGeminiVariant} from './gemini-cli-catalog';
import {entityWebLaunchBlocked} from './entity-launch';
import {EntityTreePicker} from './entity-tree-picker';
import {
  CUSTOM_MODEL_SENTINEL,
  buildModelPickerOptions,
  resolveModelSelectValue,
  type RawLiveModel,
} from './model-picker-options';
import {subscribeTopic} from './resource-refresh';
import {getActiveI18n, useI18n} from './i18n/index.ts';

export function newChatEntityOptions(catalog: {projects?: Array<{id: string; name?: string}>; entities?: Array<{project: string; entity: string; title?: string}>}) {
  const projectNames = new Map((catalog?.projects || []).map((p) => [p.id, p.name?.trim() || p.id]));
  const sortLocale = getActiveI18n().fmt.intlLocale;
  return (catalog?.entities || [])
    .map((x) => {
      const key = x.project + '/' + x.entity;
      const projectLabel = projectNames.get(x.project) || x.project;
      const entityLabel = x.title?.trim() || x.entity;
      return {
        key,
        value: key,
        projectLabel,
        entityLabel,
        label: `${projectLabel} · ${entityLabel}`,
      };
    })
    .sort(
      (a, b) =>
        a.projectLabel.localeCompare(b.projectLabel, sortLocale) ||
        a.entityLabel.localeCompare(b.entityLabel, sortLocale),
    );
}

export function NewChatModal({
  entity,
  title,
  setTitle,
  setEntity,
  catalog,
  engine,
  setEngine,
  setModel,
  openEntity,
  setProfile,
  setError,
  openingChat,
  profile,
  available,
  setCreationEffort,
  setLaunchCheck,
  setLaunchNotice,
  model,
  creationEffort,
  creationSelection,
  setCreationSelection,
  creationCatalog,
  setCreationCatalog,
  api,
  creationProfiles,
  launchNotice,
  launchCheck,
  error,
  create,
  onClose,
}: any) {
  const { t } = useI18n();
  const [customModelMode, setCustomModelMode] = useState(false);
  const [catalogByKey, setCatalogByKey] = useState<
    Record<string, {models: RawLiveModel[]; source?: string; warning?: string | boolean}>
  >({});
  const [loadingModelCatalog, setLoadingModelCatalog] = useState(false);

  const selectedEntitySpec = useMemo(
    () =>
      entity
        ? (catalog?.entities || []).find((x: any) => x.project + '/' + x.entity === entity) || null
        : null,
    [catalog?.entities, entity],
  );
  const savedEngine = selectedEntitySpec?.engines?.[engine];
  const unboundNewEngine = !!savedEngine && !savedEngine.profile && !savedEngine.sessionId;
  const charterBoundProfile: string =
    selectedEntitySpec && savedEngine && !unboundNewEngine && typeof savedEngine.profile === 'string' && savedEngine.profile.trim()
      ? savedEngine.profile.trim()
      : '';
  const charterProfileAvailable = !charterBoundProfile || available.some((p: any) => p.id === charterBoundProfile);
  const effectiveProfile = charterBoundProfile || profile;

  useEffect(() => {
    if (charterBoundProfile && charterProfileAvailable && profile !== charterBoundProfile) {
      setProfile(charterBoundProfile);
    }
  }, [charterBoundProfile, charterProfileAvailable, profile, setProfile]);

  const selectedProfile = useMemo(
    () => available.find((p: any) => p.id === effectiveProfile),
    [available, effectiveProfile],
  );
  const isLocalProfile = !!selectedProfile?.local;
  const modelCatalogKey = `local:${engine}:${effectiveProfile || ''}`;

  const [catalogRev, setCatalogRev] = useState(0);
  useEffect(() => subscribeTopic(['model_catalog'], () => setCatalogRev((n) => n + 1)), []);

  useEffect(() => {
    setCustomModelMode(false);
  }, [engine, effectiveProfile]);

  useEffect(() => {
    if (engine === 'gemini' || !selectedProfile || isLocalProfile || typeof api !== 'function') {
      setLoadingModelCatalog(false);
      return;
    }
    const abort = new AbortController();
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([abort.signal, AbortSignal.timeout(10000)])
        : abort.signal;
    setLoadingModelCatalog(true);
    api(
      '/model-catalog?engine=' +
        encodeURIComponent(engine) +
        '&profile=' +
        encodeURIComponent(selectedProfile.id),
      {signal},
    )
      .then((res: any) => {
        if (abort.signal.aborted) return;
        const models: RawLiveModel[] = Array.isArray(res?.catalog?.models) ? res.catalog.models : [];
        const source = typeof res?.catalog?.source === 'string' ? res.catalog.source : 'fallback';
        const warning =
          (typeof res?.warning === 'string' && res.warning.trim()) ||
          (typeof res?.catalog?.warning === 'string' && res.catalog.warning.trim()) ||
          undefined;
        setCatalogByKey((old) => ({...old, [modelCatalogKey]: {models, source, warning}}));
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setCatalogByKey((old) => ({
          ...old,
          [modelCatalogKey]: {models: [], source: 'fallback', warning: true},
        }));
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoadingModelCatalog(false);
      });
    return () => abort.abort();
  }, [engine, selectedProfile, isLocalProfile, api, modelCatalogKey, catalogRev]);

  const currentCatalog = isLocalProfile ? undefined : catalogByKey[modelCatalogKey];
  const modelOptions = useMemo(() => {
    if (engine === 'gemini') return [];
    // Local connections enforce their exact pinned profile model in POST /api/conversations.
    if (isLocalProfile) {
      return buildModelPickerOptions({
        engine,
        local: true,
        liveModels: [],
        profileModel: selectedProfile?.model,
      });
    }
    const live =
      currentCatalog && currentCatalog.source !== 'fallback' ? currentCatalog.models : [];
    const fallbackExtra = [
      ...(currentCatalog?.models || []).map((m) => (typeof m === 'string' ? m : m?.id || m?.model)),
      ...creationProfiles
        .filter((p: any) => p.engine === engine && !p.local)
        .map((p: any) => p.model),
    ];
    return buildModelPickerOptions({
      engine,
      local: false,
      liveModels: live,
      profileModel: selectedProfile?.model,
      currentModel: customModelMode ? undefined : typeof model === 'string' ? model : undefined,
      extraProfileModels: fallbackExtra,
    });
  }, [
    engine,
    isLocalProfile,
    currentCatalog,
    creationProfiles,
    selectedProfile?.model,
    customModelMode,
    model,
  ]);

  const modelSelectValue = isLocalProfile
    ? typeof model === 'string' && model.trim() && modelOptions.some((o) => o.id === model.trim())
      ? model.trim()
      : ''
    : resolveModelSelectValue({
        model: typeof model === 'string' ? model : '',
        options: modelOptions,
        customMode: customModelMode,
        allowProfileDefault: true,
      });

  const customModelInvalid =
    engine !== 'gemini' &&
    !isLocalProfile &&
    modelSelectValue === CUSTOM_MODEL_SENTINEL &&
    !(typeof model === 'string' && model.trim());

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="modal new-chat-dialog" role="dialog" aria-label={t('newChat.title')}>
        <div className="modal-title">
          <h2>{entity ? t('newChat.openWebChat') : t('newChat.title')}</h2>
          <button className="icon" aria-label={t('common.close')} onClick={onClose}>
            ×
          </button>
        </div>
        <label>
          {t('newChat.chatTitle')}
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('newChat.titlePlaceholder')}
          />
        </label>
        <label>
          {t('newChat.projectAndEntity')}
          <EntityTreePicker
            value={entity}
            projects={catalog?.projects}
            entities={catalog?.entities}
            emptyOption={{label: t('newChat.personalOption')}}
            title={t('newChat.projectAndEntity')}
            ariaLabel={t('newChat.projectAndEntity')}
            onChange={(nextValue) => {
              setEntity(nextValue);
              const spec = catalog.entities.find(
                (x: any) => x.project + '/' + x.entity === nextValue,
              );
              if (spec?.engines[engine]?.model) setModel(spec.engines[engine].model);
              if (spec) openEntity(spec, engine);
            }}
          />
        </label>
        <div className="two-columns">
          <label>
            {t('newChat.engine')}
            <select
              value={engine}
              onChange={(e) => {
                setEngine(e.target.value);
                setLaunchCheck(null);
                setLaunchNotice('');
                setError('');
              }}
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
              <option value="gemini">Gemini</option>
            </select>
          </label>
          <label>
            {engine === 'gemini' ? t('newChat.geminiProfileLabel') : t('newChat.accountOrLocalLabel')}
            <select
              value={charterBoundProfile || profile}
              disabled={!!charterBoundProfile}
              onChange={(e) => {
                if (charterBoundProfile) return;
                setProfile(e.target.value);
                setCreationEffort(available.find((p: any) => p.id === e.target.value)?.effort || '');
                setModel(available.find((p: any) => p.id === e.target.value)?.model || '');
              }}
            >
              {charterBoundProfile && !charterProfileAvailable && (
                <option value={charterBoundProfile}>
                  {t('newChat.charterBoundUnavailable', {profile: charterBoundProfile})}
                </option>
              )}
              {!charterBoundProfile && !available.length && (
                <option value="">
                  {engine === 'gemini' ? t('newChat.noProfileAvailable') : t('newChat.noLoginAvailable')}
                </option>
              )}
              {!charterBoundProfile && !!available.length && !profile && (
                <option value="">
                  {engine === 'gemini' ? t('newChat.selectProfile') : t('newChat.selectAccount')}
                </option>
              )}
              {available.map((p: any) => (
                <option key={p.id} value={p.id}>
                  {p.label || p.id}
                  {p.local ? t('newChat.localSuffix') : ''}
                </option>
              ))}
            </select>
            {charterBoundProfile && (
              <small className="muted">
                {charterProfileAvailable
                  ? t('newChat.charterPinnedHint', {profile: charterBoundProfile})
                  : t('newChat.charterUnavailableHint', {profile: charterBoundProfile})}
              </small>
            )}
          </label>
        </div>
        {engine === 'gemini' ? (
          <GeminiFields
            profile={available.find((p: any) => p.id === effectiveProfile)}
            model={model}
            effort={creationEffort}
            onModel={setModel}
            onEffort={setCreationEffort}
            selection={creationSelection}
            onSelection={setCreationSelection}
            onCatalog={setCreationCatalog}
            get={api}
          />
        ) : (
          <>
            <label>
              {t('newChat.model')}
              <select
                aria-label={t('newChat.model')}
                value={modelSelectValue}
                disabled={openingChat}
                onChange={(e) => {
                  const next = e.target.value;
                  if (next === CUSTOM_MODEL_SENTINEL) {
                    setCustomModelMode(true);
                  } else {
                    setCustomModelMode(false);
                    setModel(next);
                  }
                }}
              >
                <option value="">
                  {selectedProfile?.model
                    ? t('newChat.profileDefaultModel', {model: selectedProfile.model})
                    : t('newChat.profileDefaultModelBare')}
                </option>
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                {!isLocalProfile && (
                  <option value={CUSTOM_MODEL_SENTINEL}>{t('newChat.customModelOption')}</option>
                )}
              </select>
            </label>
            {!isLocalProfile && modelSelectValue === CUSTOM_MODEL_SENTINEL && (
              <label>
                {t('newChat.modelIdLabel')}
                <input
                  aria-label={t('newChat.customModelAria')}
                  value={model}
                  disabled={openingChat}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={engine === 'claude' ? t('newChat.placeholderClaude') : t('newChat.placeholderCodex')}
                  autoComplete="off"
                />
              </label>
            )}
            {customModelInvalid && (
              <small className="muted" role="status">
                {t('newChat.customModelInvalid')}
              </small>
            )}
            {isLocalProfile && (
              <small className="muted">
                {t('newChat.localPinnedHint')}
              </small>
            )}
            {loadingModelCatalog && !currentCatalog?.models?.length && (
              <small className="muted" role="status">
                {t('newChat.loadingModels')}
              </small>
            )}
            {!loadingModelCatalog && currentCatalog?.warning && (
              <small className="muted" role="status">
                {t('newChat.catalogUnavailable')}
              </small>
            )}
          </>
        )}
        {!available.length && (
          <p className="muted">
            {engine === 'gemini'
              ? t('newChat.noGeminiOnHost')
              : t('newChat.noEngineLoginOnHost')}
          </p>
        )}
        {entity && (
          <div className="launch-readiness" role="status">
            {launchNotice && <p>{launchNotice}</p>}
            {!launchCheck ? (
              <p>{t('newChat.checkingLaunch')}</p>
            ) : launchCheck.discoveryError ? (
              <p>{launchCheck.discoveryError}</p>
            ) : launchCheck.error ? (
              <p>
                {launchCheck.activeRun
                  ? t('newChat.activeRunHistoryUnavailable', {error: launchCheck.error})
                  : t('newChat.cannotResumeOldSession', {error: launchCheck.error})}
              </p>
            ) : launchCheck.activeRun ||
              launchCheck.currentSession?.execution.kind === 'external_run' ? (
              <p>
                {t('newChat.externalRunReadOnly')}
              </p>
            ) : (
              <p>
                {launchCheck.sessionId
                  ? t('newChat.willResumeSaved')
                  : t('newChat.willStartNew')}
              </p>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="alert">
            {error}
          </p>
        )}
        <button
          className="primary"
          disabled={
            openingChat ||
            !charterProfileAvailable ||
            customModelInvalid ||
            (engine === 'gemini' &&
              !!creationSelection &&
              !validGeminiVariant(creationSelection, creationCatalog, effectiveProfile)) ||
            (engine === 'gemini' && !available.some((p: any) => p.id === effectiveProfile)) ||
            (!effectiveProfile && !catalog.testMode) ||
            !!(entity && entityWebLaunchBlocked(launchCheck, engine, effectiveProfile))
          }
          onClick={() => void create()}
        >
          {openingChat ? t('newChat.opening') : t('newChat.open')}
        </button>
      </section>
    </div>
  );
}
