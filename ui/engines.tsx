import React, {useEffect, useRef, useState} from 'react';
import {engineLabel} from './gemini-state';
import {subscribeTopic} from './resource-refresh';
import {useI18n, type I18nContextValue} from './i18n/index.ts';

function formatShortTime(iso: string | null | undefined, i18n: Pick<I18nContextValue, 't' | 'fmt'>): string {
  if (!iso) return i18n.t('common.none');
  return i18n.fmt.dateTime(iso, 'monthDayTime', iso);
}

function statusBadgeText(status: string | undefined, t: I18nContextValue['t']): string {
  switch (status) {
    case 'updated':
      return t('engines.statusUpdated');
    case 'up_to_date':
      return t('engines.statusUpToDate');
    case 'rolled_back':
      return t('engines.statusRolledBack');
    case 'quarantined':
      return t('engines.statusQuarantined');
    case 'deferred':
      return t('engines.statusDeferred');
    case 'error':
      return t('engines.statusError');
    default:
      return t('engines.statusIdle');
  }
}

export function EnginePanel({api, post}: any) {
  const i18n = useI18n();
  const {t, fmt} = i18n;
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [forms, setForms] = useState<Record<string, {version: string; sourcePath: string; activate: boolean}>>({});
  const readId = useRef(0);

  async function refresh(active: () => boolean = () => true) {
    const id = ++readId.current;
    try {
      const d = await api('/engines');
      if (active() && id === readId.current) {
        setData(d);
        setError('');
      }
    } catch (e: any) {
      if (active() && id === readId.current) setError(e.message);
    }
  }

  useEffect(() => {
    let alive = true;
    void refresh(() => alive);
    const unsub = subscribeTopic(['catalog', 'model_catalog'], () => {
      if (alive) void refresh(() => alive);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  async function act(engine: string, action: string, value: any = {}) {
    setBusy(true);
    setError('');
    try {
      await post(`/engines/${engine}/${action}`, value);
      await refresh();
    } catch (e: any) {
      setError(e.message || t('engines.actionFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function actGlobal(path: string, value: any = {}) {
    setBusy(true);
    setError('');
    try {
      await post(path, value);
      await refresh();
    } catch (e: any) {
      setError(e.message || t('engines.actionFailed'));
    } finally {
      setBusy(false);
    }
  }

  function formFor(engine: string) {
    return forms[engine] || {version: '', sourcePath: '', activate: true};
  }

  function setForm(engine: string, patch: Partial<{version: string; sourcePath: string; activate: boolean}>) {
    setForms((old) => ({...old, [engine]: {...formFor(engine), ...patch}}));
  }

  return (
    <div className="engine-panel">
      <p>
        {t('engines.introPrefix')}
        <code dir="ltr">engines/&lt;engine&gt;/&lt;version&gt;/</code>
        {t('engines.introMid1')}
        <code dir="ltr">.exe</code>
        {t('engines.introMid2')}
        <code dir="ltr">current.json</code>
        {t('engines.introEnd')}
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!data ? (
        <p>{t('common.loading')}</p>
      ) : (
        <>
          {data.autoUpdate && (
            <section className="engine-card" aria-label={t('engines.autoUpdateAria')}>
              <h3>{t('engines.autoUpdateTitle')}</h3>
              <p>
                {t('engines.autoUpdateDescPrefix')}
                <code dir="ltr">--version</code>
                {t('engines.autoUpdateDescSuffix')}
              </p>
              <fieldset disabled={busy}>
                <label className="switch-row">
                  <span>{t('engines.autoUpdateAllLabel')}</span>
                  <input
                    type="checkbox"
                    checked={!!data.autoUpdate.enabled}
                    disabled={!data.autoUpdate.featureAllowed}
                    onChange={(e) => void actGlobal('/engines/auto-update', {enabled: e.target.checked})}
                  />
                </label>
                <div className="engine-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={!data.autoUpdate.featureAllowed}
                    onClick={() => void actGlobal('/engines/check-updates', {})}
                  >
                    {Array.isArray(data.autoUpdate.checkingEngines) && data.autoUpdate.checkingEngines.length > 0
                      ? t('engines.checkingUpdates')
                      : t('engines.checkAndUpdateNow')}
                  </button>
                  <button type="button" onClick={() => void refresh()}>
                    {t('engines.refreshList')}
                  </button>
                </div>
              </fieldset>
            </section>
          )}
          {(data.engines || []).map((s: any) => {
            const f = formFor(s.engine);
            const au = s.autoUpdate;
            const quarantinedEntries = au?.quarantined ? Object.entries(au.quarantined) : [];
            const isChecking =
              Array.isArray(data.autoUpdate?.checkingEngines) && data.autoUpdate.checkingEngines.includes(s.engine);
            return (
              <section className="engine-card" key={s.engine} aria-label={engineLabel(s.engine)}>
                <h3>{engineLabel(s.engine)}</h3>
                <p>
                  {t('engines.activeVersionLabel')}
                  <b>{s.activeVersion || au?.currentVersion || t('engines.systemConfig')}</b>
                  {typeof s.liveChats === 'number' && s.liveChats > 0 ? t('engines.liveChatsSuffix', {count: fmt.number(s.liveChats)}) : ''}
                  {au?.previousVersion ? t('engines.rollbackSuffix', {version: au.previousVersion}) : ''}
                </p>
                {au && (
                  <p>
                    <small>
                      {t('engines.autoUpdateMetaPrefix')}
                      <b>{au.enabled ? t('capacity.stateOn') : t('capacity.stateOff')}</b>
                      {t('engines.statusMetaMid')}
                      <b>{isChecking ? t('engines.checkingShort') : statusBadgeText(au.lastStatus, t)}</b>
                      {t('engines.checkedMetaMid')}
                      {formatShortTime(au.lastCheckAt, i18n)}
                      {au.lastMessage ? ` - ${au.lastMessage}` : ''}
                    </small>
                  </p>
                )}
                {au && Array.isArray(au.lastAddedModels) && au.lastAddedModels.length > 0 && (
                  <p>
                    <small>
                      {t('engines.newModelsAfterUpdate')}
                      <code dir="ltr">{au.lastAddedModels.join(', ')}</code>
                    </small>
                  </p>
                )}
                {quarantinedEntries.length > 0 && (
                  <p>
                    <small>
                      {t('engines.quarantinedLabel')}
                      {quarantinedEntries
                        .map(([ver, info]: [string, any]) => `${ver} (${info?.reason || t('engines.statusError')})`)
                        .join('; ')}
                    </small>
                  </p>
                )}
                <p>
                  <small>{t('engines.executableLabel')}<code dir="ltr">{s.activeExecutable || t('engines.notSet')}</code></small>
                </p>
                <p>
                  <small>{t('engines.versionsDirLabel')}<code dir="ltr">{s.root}</code></small>
                </p>
                <fieldset disabled={busy}>
                  <div className="engine-actions">
                    {data.autoUpdate?.featureAllowed && (
                      <button
                        type="button"
                        onClick={() => void actGlobal('/engines/check-updates', {engine: s.engine})}
                      >
                        {isChecking ? t('engines.checkingShort') : t('engines.checkUpdate')}
                      </button>
                    )}
                    {au && data.autoUpdate?.featureAllowed && (
                      <button
                        type="button"
                        onClick={() => void actGlobal('/engines/auto-update', {engine: s.engine, enabled: !au.enabled})}
                      >
                        {au.enabled ? t('engines.disableAutoUpdate') : t('engines.enableAutoUpdate')}
                      </button>
                    )}
                    {quarantinedEntries.length > 0 && (
                      <button type="button" onClick={() => void act(s.engine, 'clear-quarantine', {})}>
                        {t('engines.clearQuarantine')}
                      </button>
                    )}
                    {s.activeVersion && (
                      <button type="button" onClick={() => void act(s.engine, 'switch', {version: null, closeIdle: true})}>
                        {t('engines.restoreSystem')}
                      </button>
                    )}
                    <button type="button" onClick={() => void refresh()}>
                      {t('engines.refreshList')}
                    </button>
                  </div>
                  {Array.isArray(s.versions) && s.versions.length > 0 ? (
                    <ul className="engine-version-list">
                      {s.versions.map((v: any) => (
                        <li key={v.version} className="engine-version-row">
                          <span>
                            <b>{v.version}</b> {v.active ? t('engines.versionActiveSuffix') : ''}
                            {v.liveCount > 0 ? t('engines.liveProcsSuffix', {count: fmt.number(v.liveCount)}) : ''}
                          </span>
                          <span className="engine-actions">
                            {!v.active && (
                              <button type="button" onClick={() => void act(s.engine, 'switch', {version: v.version, closeIdle: true})}>
                                {t('engines.activate')}
                              </button>
                            )}
                            {!v.active && !v.liveCount && (
                              <button type="button" onClick={() => void act(s.engine, 'remove', {version: v.version})}>
                                {t('common.delete')}
                              </button>
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">{t('engines.noExtraVersions')}</p>
                  )}
                  <details>
                    <summary>{t('engines.addVersionSummary')}</summary>
                    <label>
                      {t('engines.versionNameLabel')}
                      <input
                        value={f.version}
                        placeholder={t('engines.versionPlaceholder')}
                        onChange={(e) => setForm(s.engine, {version: e.target.value})}
                      />
                    </label>
                    <label>
                      {t('engines.sourcePathLabel')}
                      <input
                        value={f.sourcePath}
                        placeholder={t('engines.sourcePathPlaceholder')}
                        onChange={(e) => setForm(s.engine, {sourcePath: e.target.value})}
                      />
                    </label>
                    <label className="switch-row">
                      <span>{t('engines.activateImmediately')}</span>
                      <input
                        type="checkbox"
                        checked={f.activate}
                        onChange={(e) => setForm(s.engine, {activate: e.target.checked})}
                      />
                    </label>
                    <button
                      type="button"
                      className="primary"
                      disabled={!f.version.trim() || !f.sourcePath.trim()}
                      onClick={async () => {
                        await act(s.engine, 'install', {
                          version: f.version.trim(),
                          sourcePath: f.sourcePath.trim(),
                          activate: f.activate,
                          closeIdle: f.activate,
                        });
                        setForm(s.engine, {version: '', sourcePath: ''});
                      }}
                    >
                      {t('engines.installToNewFolder')}
                    </button>
                  </details>
                </fieldset>
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}
