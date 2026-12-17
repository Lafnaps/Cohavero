import React,{useEffect,useState} from 'react';
import {deliveryLabel} from './delivery';
import {pendingDeliverySnapshot} from './pending-delivery-state';
import {readPendingInputs} from './pending-read';
import {useI18n} from './i18n/index.ts';
export function PendingDelivery({
  chatId,
  revision,
  api,
  snapshotData,
}: {
  chatId: string;
  revision: any;
  api: any;
  snapshotData?: { conversationId?: string; items?: any[]; complete?: boolean } | null;
}) {
  const { fmt, t } = useI18n();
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
  }, [chatId, revision, api, inlineItems !== null]);
  const items = inlineItems !== null ? inlineItems : snapshot?.chat === chatId ? snapshot.items : null;
  if(!error && (!items || items.length===0))return null;
  return <details className="pending-delivery">
    <summary>{t('pendingDeliv.summary')}{items?' · '+fmt.number(items.length):''}{error?' · '+t('pendingDeliv.refreshFailed'):''}</summary>
    {error && <p role="status" className="delivery-error">{t('pendingDeliv.noResendNote', { error })}</p>}
    {!items && !error && <p>{t('pendingDeliv.loadingList')}</p>}
    {items?.length===0 && <p>{t('pendingDeliv.empty')}</p>}
    <div className="pending-delivery-list">{items?.map(m=><article key={m.id} data-pending-message-id={m.id}>
      <strong>{m.deliveryState==='queued'?t('pendingDeliv.stateQueued'):m.deliveryState==='sending'?t('pendingDeliv.stateSending'):t('pendingDeliv.stateUncertain')}</strong>
      <small>{deliveryLabel(m.deliveryMode, false, t)}{m.createdAt?' · '+fmt.dateTime(m.createdAt,'dateTime',''):''}</small>
      <p dir="auto">{m.text || t('pendingDeliv.attachmentFallback')}</p>
      {!!m.attachments?.length && <small>{t('pendingDeliv.attachmentsCount', { count: m.attachments.length })}</small>}
      {m.reason && <small>{m.reason}</small>}
    </article>)}</div>
  </details>;
}
