import React, { useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from './i18n/index.ts';
import { attachTerminal, type TerminalHost, type TerminalSession, type TerminalStatus } from './terminal-connection';
import './terminal-view.css';

export default function TerminalView({host, session}: {host: TerminalHost; session: TerminalSession}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [view, setView] = useState<{status: TerminalStatus; screen: string}>({status: 'connecting', screen: ''});
  const connection = useRef<ReturnType<typeof attachTerminal> | null>(null);

  useLayoutEffect(() => {
    const link = attachTerminal(session, (status, screen) => setView({status, screen}));
    connection.current = link;
    const wake = () => { if (!document.hidden) link.wake(); };
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      connection.current = null;
      link.dispose();
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [session]);

  const ready = view.status === 'connected';
  const status = view.status === 'ended' ? t('terminal.ended')
    : ready ? t('app.connected')
    : view.status === 'connecting' ? t('app.connecting') : t('app.reconnecting');
  return <>
    <div className="terminal-status">
      <span role="status">{status}</span>
      {view.status === 'reconnecting' &&
        <button type="button" onClick={() => connection.current?.retry()}>{t('common.retry')}</button>}
    </div>
    <pre className="terminal-screen" dir="ltr" tabIndex={0} aria-label={t('terminal.output')}>{view.screen}</pre>
    <div className="terminal-line">
      <input dir="auto" autoComplete="off" autoCapitalize="off" spellCheck={false}
        aria-label={t('terminal.line')} placeholder={t('terminal.line')}
        disabled={!ready} value={draft} onChange={event => setDraft(event.currentTarget.value)} />
      <button type="button" className="primary" disabled={!ready || !draft.trim()} onClick={() => {
        if (host.getSnapshot() === session && connection.current?.send(draft)) setDraft('');
      }}>{t('composer.send')}</button>
    </div>
  </>;
}
