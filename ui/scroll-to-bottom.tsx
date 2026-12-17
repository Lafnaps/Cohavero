import React, { useCallback, useEffect, useState, type RefObject } from 'react';
import { useI18n } from './i18n/index.ts';

export const SCROLL_TO_BOTTOM_THRESHOLD_PX = 140;
export const INSTANT_SCROLL_DISTANCE_PX = 1600;

export interface ScrollBottomMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  hasNewer?: boolean;
  thresholdPx?: number;
}

/**
 * Pure visibility predicate for the floating scroll-to-bottom button.
 * Returns true when either older history pages are loaded (`hasNewer`) or the user
 * has scrolled above the bottom edge by more than `thresholdPx`.
 */
export function shouldShowScrollToBottom(metrics: ScrollBottomMetrics): boolean {
  if (metrics.hasNewer) return true;
  const scrollHeight = Number.isFinite(metrics.scrollHeight) ? metrics.scrollHeight : 0;
  const scrollTop = Number.isFinite(metrics.scrollTop) ? metrics.scrollTop : 0;
  const clientHeight = Number.isFinite(metrics.clientHeight) ? metrics.clientHeight : 0;
  if (scrollHeight <= clientHeight) return false;
  const threshold =
    typeof metrics.thresholdPx === 'number' && Number.isFinite(metrics.thresholdPx)
      ? Math.max(0, metrics.thresholdPx)
      : SCROLL_TO_BOTTOM_THRESHOLD_PX;
  const distanceFromBottom = Math.max(0, scrollHeight - scrollTop - clientHeight);
  return distanceFromBottom > threshold;
}

/**
 * Picks `'instant'` for long jumps (>1600px) or reduced-motion preference so scrolling
 * back down a long conversation happens immediately, and `'smooth'` for short jumps.
 */
export function pickScrollBehavior(
  distanceFromBottom: number,
  prefersReducedMotion = false,
): ScrollBehavior {
  if (prefersReducedMotion || !Number.isFinite(distanceFromBottom)) return 'instant';
  return distanceFromBottom > INSTANT_SCROLL_DISTANCE_PX ? 'instant' : 'smooth';
}

export function scrollElementToBottom(el: HTMLElement | null): void {
  if (!el) return;
  const distance = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const behavior = pickScrollBehavior(distance, reducedMotion);
  if (typeof el.scrollTo === 'function') {
    el.scrollTo({ top: el.scrollHeight, behavior });
  } else {
    el.scrollTop = el.scrollHeight;
  }
}

export interface ScrollToBottomButtonProps {
  scrollerRef: RefObject<HTMLElement | null>;
  onScrollToBottom: () => void;
  hasNewer?: boolean;
  loading?: boolean;
  unreadCount?: number;
  compact?: boolean;
  enableHotkey?: boolean;
}

/**
 * Isolated leaf button floating cleanly above the chat composer.
 * Observes scroll + ResizeObserver locally so scrolling never triggers App-level re-renders.
 */
export const ScrollToBottomButton = React.memo(function ScrollToBottomButton({
  scrollerRef,
  onScrollToBottom,
  hasNewer = false,
  loading = false,
  unreadCount = 0,
  compact = false,
  enableHotkey = false,
}: ScrollToBottomButtonProps) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(hasNewer);

  const sync = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) {
      setVisible(hasNewer);
      return;
    }
    const next = shouldShowScrollToBottom({
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      hasNewer,
    });
    setVisible((prev) => (prev === next ? prev : next));
  }, [scrollerRef, hasNewer]);

  useEffect(() => {
    sync();
    const el = scrollerRef.current;
    if (!el) return;
    let raf = 0;
    const scheduleSync = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        sync();
      });
    };
    el.addEventListener('scroll', scheduleSync, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleSync);
      observer.observe(el);
      if (el.firstElementChild) observer.observe(el.firstElementChild);
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener('scroll', scheduleSync);
      observer?.disconnect();
    };
  }, [scrollerRef, sync]);

  useEffect(() => {
    if (!enableHotkey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.key !== 'End') return;
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      onScrollToBottom();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enableHotkey, onScrollToBottom]);

  if (!visible) return null;

  const badgeCount = unreadCount > 0 ? (unreadCount > 99 ? '99+' : String(unreadCount)) : '';
  const showText = hasNewer;
  const label = hasNewer
    ? loading
      ? t('scroll.loading')
      : t('scroll.toLatest')
    : t('scroll.toBottom');
  const tooltip = hasNewer
    ? enableHotkey
      ? t('scroll.toLatestHotkeyTooltip')
      : t('scroll.toLatestTooltip')
    : enableHotkey
      ? t('scroll.toBottomHotkeyTooltip')
      : t('scroll.toBottomTooltip');
  const ariaLabel = badgeCount
    ? t('scroll.ariaWithUnread', { label, count: badgeCount })
    : label;

  return (
    <div className={'scroll-bottom-anchor' + (compact ? ' is-compact' : '')}>
      <button
        type="button"
        className={
          'scroll-to-bottom-btn' +
          (showText ? ' has-label' : '') +
          (badgeCount ? ' has-unread' : '')
        }
        disabled={loading}
        title={tooltip}
        aria-label={ariaLabel}
        onClick={onScrollToBottom}
      >
        <svg
          aria-hidden="true"
          width={compact ? 13 : 14}
          height={compact ? 13 : 14}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
        {showText && <span className="scroll-to-bottom-label">{label}</span>}
        {badgeCount && <span className="scroll-to-bottom-badge">{badgeCount}</span>}
      </button>
    </div>
  );
});
