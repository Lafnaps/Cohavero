import {useEffect, useRef, useState, type RefObject} from 'react';
import {getActiveI18n} from './i18n/index.ts';
import {connectionUnavailableMessage} from './connection';
import {publishInsightsChange, publishInsightsRead} from './resource-refresh';

export type ReadReceipt = {topic: string; seq: number};
export type UnreadItem = ReadReceipt & {
  kind?: string; chat?: string; createdAt?: string; messageId?: string;
  unread?: boolean; held?: boolean;
};

export const receiptKey = (item: ReadReceipt) => `${item.topic}\n${item.seq}`;

// The chat counter counts completed answers/results, not questions or running
// work. Native-only results without this chat identity are a different scope.
export function chatUnread(items: UnreadItem[], chatId: string) {
  return items.filter(item => item.kind === 'result' && item.chat === chatId &&
    item.unread && typeof item.topic === 'string' && Number.isSafeInteger(item.seq) && item.seq > 0);
}

// The latest actually loaded message is a read watermark. A result announced
// by /insights ahead of the next detail response must not be silently consumed.
export function automaticChatReceipts(items: UnreadItem[], chatId: string, loadedThrough: string) {
  const boundary = Date.parse(loadedThrough);
  if (!Number.isFinite(boundary)) return [];
  return chatUnread(items, chatId).filter(item => !item.held &&
    Number.isFinite(Date.parse(item.createdAt || '')) && Date.parse(item.createdAt!) <= boundary);
}

// A fresh event version can be attempted again; an uncertain POST is not
// automatically replayed within the same connection. Definite pre-delivery /
// gateway-restart failures (502/503/504, notSent, offline gate) or an explicit
// recovery reset after server reconnect/epoch change may safely retry because
// WorkspaceInsights.acknowledge is strictly idempotent and preserves hold_seq.
const attemptedAutomatically = new Set<string>();

export function isRetryableReadReceiptFailure(error: any): boolean {
  if (!error) return false;
  if (error.notSent === true || error.notAccepted === true) return true;
  if (error.status === 502 || error.status === 503 || error.status === 504) return true;
  if (typeof error.message === 'string' && error.message === connectionUnavailableMessage) return true;
  return false;
}

export function resetAutomaticReceiptAttempts(items?: ReadReceipt[]) {
  if (!items) {
    attemptedAutomatically.clear();
    return;
  }
  for (const item of items) attemptedAutomatically.delete(receiptKey(item));
}

export async function sendReadReceipts(
  post: (url: string, data: any) => Promise<any>, items: ReadReceipt[],
  options: {automatic?: boolean; preserveHeld?: boolean; unread?: boolean; clearReminders?:boolean; canContinue?: () => boolean} = {},
) {
  const unique = [...new Map(items.map(item => [receiptKey(item), item])).values()];
  const pending = options.automatic
    ? unique.filter(item => !attemptedAutomatically.has(receiptKey(item))) : unique;
  let acknowledged = 0;
  for (let offset = 0; offset < pending.length; offset += 500) {
    if (options.canContinue && !options.canContinue()) break;
    const batch = pending.slice(offset, offset + 500).map(({topic, seq}) => ({topic, seq}));
    if (options.automatic) batch.forEach(item => attemptedAutomatically.add(receiptKey(item)));
    // Explicit bulk reads also preserve a hold added on another device after
    // the snapshot. They must not inherit automatic-attempt deduplication.
    const preserveHeld = !options.clearReminders;
    try {
      await post('/insights/read', {items: batch, unread: !!options.unread, automatic: !!options.automatic, ...(options.clearReminders?{clearReminders:true}:{})});
    } catch (error) {
      if (options.automatic && isRetryableReadReceiptFailure(error)) {
        batch.forEach(item => attemptedAutomatically.delete(receiptKey(item)));
      }
      throw error;
    }
    acknowledged += batch.length;
    publishInsightsRead({items: batch, unread: !!options.unread, automatic: preserveHeld});
    publishInsightsChange();
  }
  return acknowledged;
}

function unobscured(element: HTMLElement, x: number, y: number) {
  const hit = document.elementFromPoint(x, y);
  return !!hit && (hit === element || element.contains(hit));
}

export function isReadableElement(element: HTMLElement | null) {
  if (!element || !element.isConnected || document.visibilityState !== 'visible' || !document.hasFocus()) return false;
  const box = element.getBoundingClientRect();
  const left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
  const top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
  if (right - left < 8 || bottom - top < 2) return false;
  return unobscured(element, (left + right) / 2, (top + bottom) / 2);
}

export function isReadableChatEnd(element: HTMLElement | null) {
  if (!element || !element.isConnected || document.visibilityState !== 'visible' || !document.hasFocus()) return false;
  if (element.scrollHeight - element.scrollTop - element.clientHeight > 8) return false;
  const box = element.getBoundingClientRect();
  const left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
  const top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
  if (right - left < 32 || bottom - top < 32 || element.clientHeight < 32) return false;
  // Check more than one point: a narrow uncovered edge beside a drawer is not
  // enough to acknowledge the whole chat. Mobile progress/settings cover it.
  return [0.25, 0.5, 0.75].every(fraction =>
    unobscured(element, left + (right - left) * fraction, bottom - Math.min(24, (bottom - top) / 2)));
}

export function useChatReadReceipts({
  chatId, items, loadedThrough, scroller, post, enabled = true, recoveryEpoch = 0,
}: {
  chatId: string; items: UnreadItem[]; loadedThrough: string;
  scroller: RefObject<HTMLElement | null>;
  post: (url: string, data: any) => Promise<any>; enabled?: boolean; recoveryEpoch?: number;
}) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const uncertainByChat = useRef(new Map<string, ReadReceipt[]>());
  const errorByChat = useRef(new Map<string, string>());
  const lastRecoveryEpoch = useRef(recoveryEpoch);
  const current = useRef({chatId, items, loadedThrough, enabled});
  current.current = {chatId, items, loadedThrough, enabled};
  const unread = chatUnread(items, chatId);
  const signature = unread.map(item => `${receiptKey(item)}:${!!item.held}`).join('|');

  // Preserve per-chat read failure visibility across chat switches instead of
  // silently hiding stuck items while attemptedAutomatically stays populated.
  useEffect(() => {
    setError(errorByChat.current.get(chatId) || '');
  }, [chatId]);

  // Confirmed reconnect or manager epoch change: clear blocked automatic keys so
  // still-unread receipts can be acknowledged cleanly after a restart.
  useEffect(() => {
    if (recoveryEpoch === lastRecoveryEpoch.current) return;
    lastRecoveryEpoch.current = recoveryEpoch;
    resetAutomaticReceiptAttempts();
    uncertainByChat.current.clear();
    errorByChat.current.clear();
    setError('');
  }, [recoveryEpoch]);

  useEffect(() => {
    const list = uncertainByChat.current.get(chatId);
    if (!list?.length) return;
    // A later read-only refresh can confirm the POST that lost its response.
    const remaining = list.filter(receipt => !items.some(item =>
      item.topic === receipt.topic && item.seq === receipt.seq && item.unread === false));
    if (remaining.length) {
      uncertainByChat.current.set(chatId, remaining);
    } else {
      uncertainByChat.current.delete(chatId);
      errorByChat.current.delete(chatId);
      setError('');
    }
  }, [chatId, items, error]);

  useEffect(() => {
    const element = scroller.current;
    if (!chatId || !enabled || !element) return;
    let disposed = false, running = false, timer: ReturnType<typeof setTimeout> | undefined;
    const candidates = () => automaticChatReceipts(current.current.items,chatId,current.current.loadedThrough);
    const available = () => !disposed && current.current.chatId === chatId && current.current.enabled &&
      candidates().length > 0 && isReadableChatEnd(element);
    const check = () => {
      clearTimeout(timer);
      // DOM mutations are delivered before layout. Scheduling the dwell check
      // must not force a full layout, especially when there is nothing to ACK.
      if (running || disposed || !current.current.enabled || !candidates().length) return;
      timer = setTimeout(async () => {
        if (!available()) return;
        const state = current.current;
        const receipts = automaticChatReceipts(state.items, chatId, state.loadedThrough);
        if (!receipts.length) return;
        running = true;
        try {
          const acked = await sendReadReceipts(post, receipts, {automatic: true, canContinue: available});
          if (acked > 0 && current.current.chatId === chatId) {
            uncertainByChat.current.delete(chatId);
            errorByChat.current.delete(chatId);
            setError('');
          }
        } catch {
          // Preserve failure state per chat until confirmed read, recovery, or explicit click.
          const prev = uncertainByChat.current.get(chatId) || [];
          uncertainByChat.current.set(chatId, [...new Map([...prev, ...receipts]
            .map(item => [receiptKey(item), item])).values()]);
          const msg = getActiveI18n().t('receipts.confirmFailed');
          errorByChat.current.set(chatId, msg);
          if (current.current.chatId === chatId) setError(msg);
        } finally {running = false;}
      }, 1000);
    };
    element.addEventListener('scroll', check, {passive: true});
    const resize = new ResizeObserver(check); resize.observe(element);
    const changes = new MutationObserver(check); changes.observe(element, {childList: true, subtree: true});
    document.addEventListener('visibilitychange', check);
    document.addEventListener('pointerup', check, true);
    document.addEventListener('keyup', check, true);
    window.addEventListener('focus', check); window.addEventListener('blur', check);
    check();
    return () => {
      disposed = true; clearTimeout(timer); resize.disconnect(); changes.disconnect();
      element.removeEventListener('scroll', check);
      document.removeEventListener('visibilitychange', check);
      document.removeEventListener('pointerup', check, true);
      document.removeEventListener('keyup', check, true);
      window.removeEventListener('focus', check); window.removeEventListener('blur', check);
    };
  }, [chatId, signature, loadedThrough, enabled, post, scroller, recoveryEpoch]);

  const markAllRead = async (clearReminders=false) => {
    if (busy) return;
    const selected = current.current.chatId;
    const snapshot = chatUnread(current.current.items, selected).filter(item=>clearReminders?item.held:!item.held);
    if (!snapshot.length) return;
    setBusy(true);
    try {
      await sendReadReceipts(post, snapshot,{clearReminders});
      uncertainByChat.current.delete(selected);
      errorByChat.current.delete(selected);
      if (current.current.chatId === selected) setError('');
    } catch {
      uncertainByChat.current.set(selected, snapshot);
      const msg = getActiveI18n().t('receipts.saveFailed');
      errorByChat.current.set(selected, msg);
      if (current.current.chatId === selected) setError(msg);
    } finally {setBusy(false);}
  };
  return {unreadCount: unread.length, heldCount: unread.filter(item => item.held).length, markAllRead, error, busy};
}
