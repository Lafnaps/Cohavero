import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {isImeComposing, useI18n} from './i18n/index.ts';
import {followTerminal, initialView} from './terminal-connection';

const keys = [
  ['Escape', 'Esc', 'terminal.escape'], ['Tab', 'Tab', 'terminal.tab'],
  ['Left', '←', 'terminal.left'], ['Up', '↑', 'terminal.up'],
  ['Down', '↓', 'terminal.down'], ['Right', '→', 'terminal.right'],
] as const;

export default function TerminalView() {
  const {t} = useI18n();
  const [code, setCode] = useState('');
  const [denied, setDenied] = useState(false);
  if (!code) return <form className="terminal-pair" onSubmit={event => {
    event.preventDefault();
    setCode(String(new FormData(event.currentTarget).get('code') || '').trim());
  }}>
    <label htmlFor="terminal-code">{t('terminal.code')}</label>
    <p>{t('terminal.pairHelp')}</p>
    <input id="terminal-code" name="code" type="password" dir="ltr" autoComplete="off"
      required autoCapitalize="off" spellCheck={false} maxLength={64} />
    {denied && <span role="alert">{t('terminal.denied')}</span>}
    <button type="submit" className="primary">{t('terminal.connect')}</button>
  </form>;
  return <Screen code={code} onDenied={() => {setDenied(true); setCode('');}} />;
}

function Screen({code, onDenied}: {code: string; onDenied: () => void}) {
  const {t} = useI18n();
  const [draft, setDraft] = useState('');
  const [view, setView] = useState(initialView);
  const output = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const composing = useRef(false);
  const link = useRef<ReturnType<typeof followTerminal> | null>(null);
  const clearOnAccept = useRef(false);
  const ready = view.status === 'ready' && !view.sending && !view.uncertain;

  useLayoutEffect(() => {
    const active = followTerminal(code, setView, () => {
      if (clearOnAccept.current) setDraft('');
    });
    link.current = active;
    return () => { link.current = null; active.dispose(); };
  }, [code]);
  useEffect(() => {
    if (view.status === 'denied') onDenied();
    if (view.status === 'ended') setDraft('');
  }, [view.status, onDenied]);
  useLayoutEffect(() => {
    const el = output.current;
    if (!el) return;
    let height = el.clientHeight;
    const scrolled = () => {
      // Rotation and keyboard changes can clamp scrollTop before the resize
      // callback. Only a scroll in the same viewport changes follow mode.
      if (el.clientHeight === height)
        follow.current = el.scrollHeight - el.scrollTop - height < 16;
    };
    const resize = new ResizeObserver(() => {
      height = el.clientHeight;
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    el.addEventListener('scroll', scrolled);
    resize.observe(el);
    return () => {
      el.removeEventListener('scroll', scrolled);
      resize.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    const el = output.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [view.screen]);

  const status = view.status === 'ended' ? t('terminal.ended')
    : view.status === 'offline' ? t('app.reconnecting')
    : view.sending ? t('composer.sending')
    : view.status === 'ready' ? t('app.connected') : t('app.connecting');

  return <>
    <div className="terminal-status" role="status">
      <span>{status} <bdi>{view.pane}</bdi></span>
      {view.status === 'offline' &&
        <button type="button" onClick={() => link.current?.retry()}>{t('common.retry')}</button>}
    </div>
    <pre ref={output} className="terminal-screen" tabIndex={0} dir="ltr"
      aria-label={t('terminal.output')}>{view.screen || (view.status === 'ready'
        ? <span dir="auto">{t('terminal.empty')}</span> : null)}</pre>
    {view.uncertain && <div role="alert" className="terminal-uncertain">
      <span>{t('terminal.uncertain')}</span>
      <button type="button" disabled={view.status !== 'ready'}
        onClick={() => link.current?.acknowledge()}>{t('terminal.checked')}</button>
    </div>}
    <div className="terminal-keys" dir="ltr">
      {keys.map(([key, label, title]) =>
        <button key={key} type="button" aria-label={t(title)} disabled={!ready}
          onClick={() => { clearOnAccept.current = false; link.current?.send('', key); }}>{label}</button>)}
    </div>
    <form className="terminal-line" onSubmit={event => {
      event.preventDefault();
      if (!ready || composing.current) return;
      clearOnAccept.current = true;
      follow.current = true;
      link.current?.send(draft);
    }}>
      <input dir="auto" autoComplete="off" autoCapitalize="off" spellCheck={false}
        maxLength={4096} enterKeyHint="send" aria-label={t('terminal.line')} placeholder={t('terminal.line')}
        readOnly={!ready} value={draft} onChange={event => setDraft(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.repeat || composing.current || isImeComposing(event))) event.preventDefault();
        }} />
      <button type="submit" className="primary" disabled={!ready}>
        {draft ? t('composer.send') : t('terminal.enter')}
      </button>
    </form>
  </>;
}
