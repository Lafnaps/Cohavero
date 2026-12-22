import React,{useEffect,useRef,useState} from 'react';
import {deliveryLabel} from './delivery';
import {
  canCancelPendingWork,
  createPendingCancelController,
  pendingDeliverySnapshot,
  type PendingCancelController,
  type PendingCancelState,
} from './pending-delivery-state';
import {readPendingInputs} from './pending-read';
import {
  renderStoredUiError,
  useI18n,
} from './i18n/index.ts';

export function PendingDelivery({
  chatId,
  revision,
  api,
  post,
  onCancelled,
  snapshotData,
}: {
  chatId: string;
  revision: any;
  api: any;
  post?: (url: string, value?: unknown) => Promise<any>;
  onCancelled?: () => void;
  snapshotData?: { conversationId?: string; items?: any[]; complete?: boolean } | null;
}) {
  const { fmt, locale, t } = useI18n();
  const inlineItems =
    snapshotData && snapshotData.conversationId === chatId && snapshotData.complete === true
      ? (() => {
          try {
            return pendingDeliverySnapshot(snapshotData, chatId);
          } catch {
            return null;
          }
        })()
      : null;
  const [snapshot, setSnapshot] = useState<{ chat: string; items: any[] } | null>(null);
  const [error, setError] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const controllerRef = useRef<PendingCancelController | null>(null);
  const [cancelState, setCancelState] = useState<PendingCancelState>(() => ({
    chatId,
    inFlightId: null,
    cancelledIds: [],
    actionError: null,
  }));
  if (!controllerRef.current) {
    controllerRef.current = createPendingCancelController(chatId, setCancelState);
  }

  useEffect(() => {
    const activeController = createPendingCancelController(chatId, setCancelState);
    controllerRef.current = activeController;
    setCancelState(activeController.getState());
    return () => {
      activeController.dispose();
    };
  }, [chatId]);

  useEffect(() => {
    if (inlineItems !== null) {
      setError('');
      return;
    }
    let active = true;
    setError('');
    readPendingInputs(api, chatId)
      .then((value: any) => {
        const items = pendingDeliverySnapshot(value, chatId);
        if (active) setSnapshot({ chat: chatId, items });
      })
      .catch((e: any) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [chatId, revision, reloadNonce, api, inlineItems !== null]);

  const items = inlineItems !== null ? inlineItems : snapshot?.chat === chatId ? snapshot.items : null;

  useEffect(() => {
    controllerRef.current?.reconcileItems(items);
  }, [items]);

  async function cancelQueuedWork(m: any) {
    await controllerRef.current?.submit(m, {
      post,
      onCancelled,
      onReload: inlineItems === null ? () => setReloadNonce((n) => n + 1) : undefined,
    });
  }

  const cancelledSet = new Set(cancelState.cancelledIds);
  const renderedActionError = renderStoredUiError(cancelState.actionError, locale, t);
  if (!error && !renderedActionError && (!items || items.length === 0)) return null;
  return <details className="pending-delivery">
    <summary>{t('pendingDeliv.summary')}{items ? ' · ' + fmt.number(items.length) : ''}{error ? ' · ' + t('pendingDeliv.refreshFailed') : ''}</summary>
    {error && <p role="status" className="delivery-error">{t('pendingDeliv.noResendNote', { error })}</p>}
    {renderedActionError && <p role="alert" className="delivery-error">{renderedActionError}</p>}
    {!items && !error && <p>{t('pendingDeliv.loadingList')}</p>}
    {items?.length === 0 && <p>{t('pendingDeliv.empty')}</p>}
    <div className="pending-delivery-list">{items?.map(m => {
      const cancelling = cancelState.inFlightId === m.id || cancelledSet.has(m.id);
      const disabled = cancelState.inFlightId !== null || cancelledSet.has(m.id);
      return <article key={m.id} data-pending-message-id={m.id}>
      <strong>{m.deliveryState === 'queued' ? t('pendingDeliv.stateQueued') : m.deliveryState === 'sending' ? t('pendingDeliv.stateSending') : t('pendingDeliv.stateUncertain')}</strong>
      <small>{deliveryLabel(m.deliveryMode, false, t)}{m.createdAt ? ' · ' + fmt.dateTime(m.createdAt, 'dateTime', '') : ''}</small>
      <p dir="auto">{m.text || t('pendingDeliv.attachmentFallback')}</p>
      {!!m.attachments?.length && <small>{t('pendingDeliv.attachmentsCount', { count: m.attachments.length })}</small>}
      {m.reason && <small>{m.reason}</small>}
      {post && canCancelPendingWork(m) && (
        <div className="pending-delivery-actions">
          <button
            type="button"
            className="pending-delivery-cancel"
            disabled={disabled}
            aria-busy={cancelling}
            title={t('pendingDeliv.cancelWorkTitle')}
            onClick={() => void cancelQueuedWork(m)}
          >
            {cancelling ? t('pendingDeliv.cancelling') : t('work.cancelAssignment')}
          </button>
        </div>
      )}
    </article>;
    })}</div>
  </details>;
}
