import React, { useEffect, useRef, useState } from "react";
import {isReadableElement, sendReadReceipts} from './chat-read-receipt';
import {useI18n} from './i18n/index.ts';

// Observe the end of the actual result, never just the opened chat or a preview.
// The receipt includes its version; manual unread is held by the server too.
export function ResultSeen({ item, post, related = [] }: any) {
  const { t } = useI18n();
  const marker = useRef<HTMLDivElement>(null),
    busy = useRef(false);
  const [error, setError] = useState("");
  // All consumers receive the shared useInsights state. Its confirmed-read
  // event updates exact topic/seq immediately and rejects older GET responses.
  // A per-marker shadow would retain a hold cleared in another panel.
  const state = item;
  // A task can announce completion after its final answer was already read.
  // These exact versions are linked by the caller to this final, not by time.
  const relatedUnread = related.filter((entry: any) => entry.unread && !entry.held);
  const relatedSignature = relatedUnread.map((entry: any) => `${entry.topic}:${entry.seq}`).join('|');
  async function mark(unread: boolean, automatic = false) {
    if (!item || busy.current) return;
    busy.current = true;
    try {
      const receipts = automatic
        ? [...(item.unread ? [item] : []), ...relatedUnread]
        : [item];
      const acknowledged = await sendReadReceipts(post, receipts, {unread, automatic,clearReminders:!automatic && !unread && !!state.held});
      if (!acknowledged) return;
      setError("");
      return true;
    } catch {
      setError(t('seen.saveFailed'));
      return false;
    } finally {
      busy.current = false;
    }
  }
  useEffect(() => {
    if (!item || item.kind !== "result" || (!state?.unread && !relatedUnread.length) || state?.held)
      return;
    let visible = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      if (visible && isReadableElement(marker.current)) {
        timer = setTimeout(() => {
          if (visible && isReadableElement(marker.current)) void mark(false, true);
        }, 1000);
      }
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting && entry.intersectionRatio >= 0.8;
        check();
      },
      { threshold: [0.8] },
    );
    if (marker.current) observer.observe(marker.current);
    document.addEventListener("visibilitychange", check);
    window.addEventListener('focus', check);
    window.addEventListener('blur', check);
    document.addEventListener('pointerup', check, true);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener('focus', check);
      window.removeEventListener('blur', check);
      document.removeEventListener('pointerup', check, true);
    };
  }, [item?.topic, item?.seq, state?.unread, state?.held, relatedSignature]);
  if (!item || item.kind !== "result") return null;
  return (
    <div ref={marker} className="result-seen" data-read-topic={item.topic} data-read-seq={item.seq}>
      <button
        onClick={() => void mark(!state.unread)}
        title={
          state.held
            ? t('seen.clearBookmarkTitle')
            : state.unread
              ? t('seen.unreadTitle')
              : t('seen.deferTitle')
        }
      >
        {state.held ? t('seen.heldLabel') : state.unread
          ? t('unread.markRead')
          : t('seen.readDeferLabel')}
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
