import React,{useEffect,useRef,useState} from 'react';
import {deliveryLabel} from './delivery';
import {
  canCancelPendingWork,
  pendingDeliverySnapshot,
  pendingWorkCancelPayload,
} from './pending-delivery-state';
import {readPendingInputs} from './pending-read';
import {
  captureServerError,
  renderStoredUiError,
  useI18n,
  type StoredUiError,
} from './i18n/index.ts';

const STALE_CANCEL_CODES = new Set([
  'INCOMING_WORK_CHANGED',
  'INCOMING_WORK_UNCONFIRMED',
  'BUSY',
  'NEEDS_RECOVERY',
  'REVISION_CHANGED',
]);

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
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<StoredUiError | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const activeChatRef = useRef(chatId);
  const mountedRef = useRef(true);
  activeChatRef.current = chatId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCancellingId(null);
    setActionError(null);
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

  async function cancelQueuedWork(m: any) {
    if (!post || cancellingId !== null || !canCancelPendingWork(m)) return;
    const targetChatId = chatId;
    setCancellingId(m.id);
    setActionError(null);
    try {
      await post(
        '/workspace/work/' + encodeURIComponent(m.workId) + '/cancel',
        pendingWorkCancelPayload(targetChatId, m),
      );
      if (!mountedRef.current || activeChatRef.current !== targetChatId) return;
      onCancelled?.();
      if (inlineItems === null) setReloadNonce((n) => n + 1);
    } catch (e: any) {
      if (!mountedRef.current || activeChatRef.current !== targetChatId) return;
      setActionError(captureServerError(e, 'command', { key: 'composerAct.cancelFailed' }));
      if (STALE_CANCEL_CODES.has(e?.code)) {
        onCancelled?.();
        if (inlineItems === null) setReloadNonce((n) => n + 1);
      }
    } finally {
      if (mountedRef.current && activeChatRef.current === targetChatId) {
        setCancellingId(null);
      }
    }
  }

  const items = inlineItems !== null ? inlineItems : snapshot?.chat === chatId ? snapshot.items : null;
  const renderedActionError = renderStoredUiError(actionError, locale, t);
  if (!error && !renderedActionError && (!items || items.length === 0)) return null;
  return <details className="pending-delivery">
    <summary>{t('pendingDeliv.summary')}{items ? ' · ' + fmt.number(items.length) : ''}{error ? ' · ' + t('pendingDeliv.refreshFailed') : ''}</summary>
    {error && <p role="status" className="delivery-error">{t('pendingDeliv.noResendNote', { error })}</p>}
    {renderedActionError && <p role="alert" className="delivery-error">{renderedActionError}</p>}
    {!items && !error && <p>{t('pendingDeliv.loadingList')}</p>}
    {items?.length === 0 && <p>{t('pendingDeliv.empty')}</p>}
    <div className="pending-delivery-list">{items?.map(m => <article key={m.id} data-pending-message-id={m.id}>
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
            disabled={cancellingId !== null}
            aria-busy={cancellingId === m.id}
            title={t('pendingDeliv.cancelWorkTitle')}
            onClick={() => void cancelQueuedWork(m)}
          >
            {cancellingId === m.id ? t('pendingDeliv.cancelling') : t('work.cancelAssignment')}
          </button>
        </div>
      )}
    </article>)}</div>
  </details>;
}
