import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from './i18n/index.ts';
import { lazyPanel } from './lazy-panel';
import type { TerminalHost } from './terminal-connection';

declare global {
  interface Window { cohaveroTerminal?: TerminalHost }
}

const TerminalView = lazyPanel(() => import('./terminal-view'));

export function TerminalTool({host, openerRef}: {
  host: TerminalHost;
  openerRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useI18n();
  const session = useSyncExternalStore(host.subscribe, host.getSnapshot);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  const visible = open && !!session;
  useLayoutEffect(() => {
    if (!visible) { setOpen(false); return; }
    const el = dialog.current;
    if (!el) return;
    el.showModal();
    return () => {
      el.close();
      // The nested launcher is hidden when the Tools menu closes.
      openerRef.current?.focus({preventScroll: true});
    };
  }, [visible, openerRef]);

  if (!session) return null;
  return <>
    <button type="button" aria-haspopup="dialog" aria-label={t('terminal.open')} onClick={() => setOpen(true)}>
      {t('terminal.open')}
    </button>
    {open && createPortal(
      <dialog ref={dialog} className="terminal-dialog" aria-label={t('terminal.open')}
        onCancel={() => setOpen(false)}>
        <div className="terminal-heading">
          <strong><bdi>{session.label}</bdi></strong>
          <button type="button" onClick={() => setOpen(false)}>{t('common.close')}</button>
        </div>
        <TerminalView key={session.id} host={host} session={session} />
      </dialog>, document.body)}
  </>;
}
