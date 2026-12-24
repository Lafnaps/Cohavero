import React, { useState } from 'react';
import { lazyPanel } from './lazy-panel';
import { useI18n } from './i18n/index.ts';

const LazyWorkerPoolSettingsModal = lazyPanel(() =>
  import('./worker-pool-settings-modal').then((m) => ({ default: m.WorkerPoolSettingsModal })),
);

export function WorkerPoolSettingsButton({
  api,
  post,
}: {
  api: (path: string) => Promise<any>;
  post: (path: string, body?: any) => Promise<any>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {t('workerPoolSettings.button')}
      </button>
      {open && (
        <LazyWorkerPoolSettingsModal
          api={api}
          post={post}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
