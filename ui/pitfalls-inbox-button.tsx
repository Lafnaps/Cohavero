import React, {useState} from 'react';
import {useI18n} from './i18n/index.ts';
import {lazyPanel} from './lazy-panel';
import type {PitfallsInboxProps} from './pitfalls-inbox-modal';

const LazyPitfallsInboxModal = lazyPanel(() =>
  import('./pitfalls-inbox-modal').then(m => ({default: m.PitfallsInboxModal})),
);

export function PitfallsInboxButton(props: PitfallsInboxProps) {
  const {t} = useI18n();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {t('pitfallsInbox.button')}
    </button>
    {open && <LazyPitfallsInboxModal {...props} onClose={() => setOpen(false)} />}
  </>;
}
