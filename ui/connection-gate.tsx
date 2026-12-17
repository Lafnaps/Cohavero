import React, {useEffect, useSyncExternalStore} from 'react';
import {connection,connectionErrorText} from './connection';
import './connection.css';
import {HelpButton} from './help';
import {useI18n} from './i18n/index.ts';

export function ConnectionDiagnostics() {
  const {t} = useI18n();
  return <button type="button" onClick={() => {
    const blob = new Blob([JSON.stringify({version:1,events:connection.diagnostics()},null,2)],
      {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = 'workspace-connection.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  }}>{t('conn.downloadLog')}</button>;
}

export function ConnectionErrorText({message}:{message:string}) {
  const state=useSyncExternalStore(connection.subscribe,connection.snapshot);
  return <>{connectionErrorText(message,state.phase)}</>;
}

export function ConnectionGate({children}: {children: React.ReactNode}) {
  const {t} = useI18n();
  const state = useSyncExternalStore(connection.subscribe, connection.snapshot);
  useEffect(() => {
    void connection.connect();
    window.addEventListener('online', connection.online);
    return () => window.removeEventListener('online', connection.online);
  }, []);
  const pending = state.phase === 'connecting' || state.phase === 'idle';
  const message = state.message || t('conn.connecting');
  const connectionAction = pending
    ? <button type="button" onClick={connection.cancel}>{t('conn.cancelConnect')}</button>
    : <button type="button" onClick={() => void connection.connect()}>{t('conn.connect')}</button>;
  return <>
    {state.everReady && children}
    {state.phase !== 'ready' && <section className={state.everReady ? 'network-banner' : 'network-start'} aria-label={t('conn.sectionAria')}>
      {state.everReady ? <div className="network-banner-row">
        <strong className="network-banner-status" role="status" title={message}>{message}</strong>
        <div className="network-banner-action">{connectionAction}</div>
        <details className="network-details" onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }}>
          <summary aria-label={t('conn.detailsAria')} title={t('conn.detailsTitle')}>
            <span>{t('common.details')}</span>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>
          </summary>
          <div className="network-details-body">
            <p className="network-details-message">{message}</p>
            {state.phase === 'paused' && <p>{t('conn.pausedHint')}</p>}
            <p>{t('conn.draftSafeHint')}</p>
            <ConnectionDiagnostics />
            <HelpButton topic="troubleshooting">{t('conn.helpLink')}</HelpButton>
          </div>
        </details>
      </div> : <>
      <h1>{t('app.title')}</h1>
      <strong role="status">{message}</strong>
      {(pending || state.phase === 'paused') && <p>
        {t('conn.localNetHint')}
        {state.phase === 'paused' && t('conn.localNetPausedSuffix')}
      </p>}
      <div>{connectionAction}
      <HelpButton topic="troubleshooting">{t('conn.helpLink')}</HelpButton></div>
      </>}
    </section>}
  </>;
}
