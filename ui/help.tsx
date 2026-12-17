import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { lazyPanel } from './lazy-panel';
import { useI18n } from './i18n/index.ts';
const HelpDialog = lazyPanel(() => import('./help-dialog').then((m) => ({ default: m.HelpDialog })));
import './help.css';

type OpenHelp = (topic: string, opener: HTMLElement) => void;
const HelpContext = createContext<OpenHelp | null>(null);

export function HelpButton({
  topic = 'home',
  children,
  className = '',
  openerRef,
}: {
  topic?: string;
  children?: React.ReactNode;
  className?: string;
  openerRef?: React.RefObject<HTMLElement | null>;
}) {
  const open = useContext(HelpContext);
  const { t } = useI18n();
  if (!open) return null;
  return (
    <button
      type="button"
      className={'help-launch ' + className}
      aria-label={topic === 'home' ? t('sidebar.help') : undefined}
      title={topic === 'home' ? t('sidebar.help') : undefined}
      onClick={(e) => {
        const details = e.currentTarget.closest('details');
        const opener = openerRef?.current || details?.querySelector<HTMLElement>('summary') || e.currentTarget;
        details?.removeAttribute('open');
        open(topic, opener);
      }}
    >
      {children ?? t('sidebar.help')}
    </button>
  );
}

export function HelpProvider({ children }: { children: React.ReactNode }) {
  const [topic, setTopic] = useState<string | null>(null),
    opener = useRef<HTMLElement | null>(null);
  const open = useCallback<OpenHelp>((value, element) => {
    opener.current = element;
    setTopic(value);
  }, []);
  const close = useCallback(() => setTopic(null), []);
  return (
    <HelpContext.Provider value={open}>
      {children}
      {topic !== null &&
        createPortal(<HelpDialog initial={topic} onClose={close} opener={opener.current} />, document.body)}
    </HelpContext.Provider>
  );
}
