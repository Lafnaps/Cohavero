import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {useI18n} from './i18n/index.ts';
import {lazyPanel} from './lazy-panel';
import {containModalTab} from './modal-focus';
import './terminal.css';

const Panel = lazyPanel(() => import('./terminal-view'));

export function TerminalTool({toolsOpen, openerRef}: {
  toolsOpen: boolean;
  openerRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const {t} = useI18n();
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!toolsOpen) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    fetch('/api/terminal', {cache: 'no-store', signal: controller.signal})
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (!controller.signal.aborted) setAvailable(data?.enabled === true); })
      .catch(() => {})
      .finally(() => clearTimeout(timeout));
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [toolsOpen]);

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!open || !el) return;
    el.showModal();
    return () => {
      el.close();
      const trigger = openerRef.current;
      const rect = trigger?.getBoundingClientRect();
      if (trigger && rect?.width && rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight) {
        trigger.focus({preventScroll: true});
      } else {
        document.querySelector<HTMLElement>('.mobile-menu')?.focus({preventScroll: true});
      }
    };
  }, [open, openerRef]);

  return <>
    {available && <button type="button" aria-haspopup="dialog" aria-label={t('terminal.open')}
      onClick={() => setOpen(true)}>{t('terminal.open')}</button>}
    {open && createPortal(
      <dialog ref={dialog} className="terminal-dialog" aria-label={t('terminal.open')}
        onKeyDown={containModalTab} onCancel={() => setOpen(false)}
        onClick={event => {
          if (event.target !== event.currentTarget) return;
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom)
            setOpen(false);
        }}>
        <div className="terminal-heading">
          <strong>{t('terminal.open')}</strong>
          <button type="button" onClick={() => setOpen(false)}>{t('common.close')}</button>
        </div>
        <Panel />
      </dialog>, document.body)}
  </>;
}
