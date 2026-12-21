import React, { useState } from 'react';
import { lazyPanel } from './lazy-panel';
import { useI18n } from './i18n/index.ts';

const LazyStorageUsageModal = lazyPanel(() =>
  import('./storage-usage-modal').then((m) => ({ default: m.StorageUsageModal })),
);

export function StorageUsageButton({
  api,
  post,
  onOpenChat,
}: {
  api: (path: string) => Promise<any>;
  post: (path: string, body?: any) => Promise<any>;
  onOpenChat?: (conversationId: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {t('storageUsage.button')}
      </button>
      {open && (
        <LazyStorageUsageModal
          api={api}
          post={post}
          onOpenChat={onOpenChat}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
