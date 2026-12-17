import {useLayoutEffect} from 'react';

export interface ViewportMetricsInput {
  fixedHeight: number;
  visualHeight: number;
  visualOffsetTop: number;
}

export interface VisibleViewportInsets {
  top: number;
  bottom: number;
  height: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Computes safe fixed-overlay insets (`top`, `bottom`) and `height` so `.workspace`
 * and full-height drawers stay strictly inside the truly visible area across
 * Android Firefox (GeckoView), Android Chrome (`interactive-widget=resizes-content`),
 * and iOS Safari.
 *
 * Uses only the browser's `position: fixed; inset: 0` box and `visualViewport`
 * (avoiding stale `100dvh` probes that lag behind GeckoView dynamic toolbar hides
 * and leave dead gaps beneath the composer). Never allows `bottom < 0`.
 */
export function computeVisibleViewportInsets(input: ViewportMetricsInput): VisibleViewportInsets {
  const fixedH = Number.isFinite(input.fixedHeight) && input.fixedHeight > 0 ? input.fixedHeight : 0;
  const vvH = Number.isFinite(input.visualHeight) && input.visualHeight > 0 ? input.visualHeight : 0;
  const candidates = [fixedH, vvH].filter((v) => v > 0);
  if (!candidates.length) return {top: 0, bottom: 0, height: 0};

  const baseH = fixedH || vvH;
  const visibleH = Math.min(...candidates);
  const rawTop = Number.isFinite(input.visualOffsetTop) ? Math.max(0, input.visualOffsetTop) : 0;

  // Normal state (no keyboard shrink beyond fixed ICB, or GeckoView reporting vvH >= fixedH):
  // keep pure `top: 0; bottom: 0` so the browser's native fixed viewport anchors cleanly.
  if (visibleH >= baseH - 1 && rawTop <= 1) {
    return {top: 0, bottom: 0, height: round2(visibleH)};
  }

  const top = Math.min(rawTop, Math.max(0, baseH - visibleH));
  const bottom = Math.max(0, baseH - top - visibleH);
  return {top: round2(top), bottom: round2(bottom), height: round2(visibleH)};
}

export const COMPOSER_RESIZED_EVENT = 'cohavero:composer-resized';

export function isGeckoEngine(userAgent: string): boolean {
  return /\bGecko\/\d|\bFirefox\/|\bFennec\//i.test(userAgent);
}

/** Keep the app strictly inside the visible viewport across mobile dynamic toolbars
 * and virtual keyboards without mutating 3D compositor transforms on `.composer`
 * (which can cause GeckoView WebRender to blank fixed bottom inputs).
 */
export function useVisibleViewport() {
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return; // Native fixed inset:0 fallback.
    const style = document.documentElement.style;
    const gecko = isGeckoEngine(typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');

    // Lightweight off-flow probe measuring the browser's actual `position: fixed; inset: 0`
    // height without forcing layout on `.workspace`.
    const probeFixed = document.createElement('div');
    probeFixed.setAttribute('aria-hidden', 'true');
    probeFixed.style.cssText =
      'position:fixed;top:0;right:0;bottom:0;left:0;width:0;pointer-events:none;visibility:hidden;contain:layout style paint;';
    document.body.appendChild(probeFixed);

    let frame = 0;
    let geckoFlushFrame = 0;
    let settleTimer1 = 0;
    let settleTimer2 = 0;
    let previousHeight = '';
    let previousTop = '';
    let previousBottom = '';

    const resetElementScroll = (el: HTMLElement | null) => {
      if (!el) return;
      if (el.scrollTop !== 0) el.scrollTop = 0;
      if (el.scrollLeft !== 0) el.scrollLeft = 0;
    };

    const guardScrollPosition = () => {
      if (Math.abs(viewport.scale - 1) > 0.01) return;
      if ((window.scrollY !== 0 || window.scrollX !== 0) && viewport.offsetTop <= 0.5 && viewport.offsetLeft <= 0.5) {
        window.scrollTo(0, 0);
      }
      resetElementScroll(document.documentElement);
      resetElementScroll(document.body);
      resetElementScroll(document.getElementById('root'));
      resetElementScroll(document.querySelector<HTMLElement>('.workspace'));
      resetElementScroll(document.querySelector<HTMLElement>('.workspace > main'));
      resetElementScroll(document.querySelector<HTMLElement>('main > .workspace-stage'));
    };

    // Non-3D GeckoView/WebRender retained display-list clip flush:
    // Fennec WebRender can retain a stale clip rect on `main` / `main > .workspace-stage`
    // after soft-keyboard transitions or multiline composer growth while leaving `.workspace`
    // painted to the full height below the clipped composer. A synchronous sub-pixel padding
    // reflow+restore marks the frames dirty for RetainedDisplayListBuilder without promoting
    // any 3D compositor layer or causing visible movement.
    const flushGeckoClip = () => {
      geckoFlushFrame = 0;
      if (!gecko || Math.abs(viewport.scale - 1) > 0.01) return;
      guardScrollPosition();
      const targets = [
        document.querySelector<HTMLElement>('.workspace > main'),
        document.querySelector<HTMLElement>('main > .workspace-stage'),
      ];
      for (const el of targets) {
        if (!el) continue;
        const prev = el.style.paddingBottom;
        // 0.05px = 3 Gecko app units (guarantees non-zero nscoord delta so RetainedDisplayListBuilder
        // marks the frame dirty, while synchronously restored before paint with zero visible shift).
        el.style.paddingBottom = '0.05px';
        void el.offsetHeight;
        el.style.paddingBottom = prev;
      }
    };

    const scheduleGeckoClipFlush = () => {
      if (!gecko) return;
      if (!geckoFlushFrame) geckoFlushFrame = requestAnimationFrame(flushGeckoClip);
    };

    const update = (forceGeckoFlush = false) => {
      frame = 0;
      // Let the browser magnify and pan normally. Resizing the app at pinch
      // scale would fight zoom and could push the focused control away again.
      if (Math.abs(viewport.scale - 1) > 0.01 || viewport.height <= 0) return;

      const fixedHeight =
        probeFixed.getBoundingClientRect().height || document.documentElement.clientHeight || window.innerHeight;
      const insets = computeVisibleViewportInsets({
        fixedHeight,
        visualHeight: viewport.height,
        visualOffsetTop: viewport.offsetTop,
      });

      const height = `${insets.height}px`;
      const top = `${insets.top}px`;
      const bottom = `${insets.bottom}px`;
      let changed = false;
      if (height !== previousHeight) {
        style.setProperty('--visible-height', height);
        previousHeight = height;
        changed = true;
      }
      if (top !== previousTop) {
        style.setProperty('--visible-top', top);
        previousTop = top;
        changed = true;
      }
      if (bottom !== previousBottom) {
        style.setProperty('--visible-bottom', bottom);
        previousBottom = bottom;
        changed = true;
      }

      guardScrollPosition();
      if (changed || forceGeckoFlush) {
        scheduleGeckoClipFlush();
      }
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => update(false));
    };

    const scheduleAfterSettle = (flushGecko = false) => {
      schedule();
      if (flushGecko) scheduleGeckoClipFlush();
      if (settleTimer1) clearTimeout(settleTimer1);
      if (settleTimer2) clearTimeout(settleTimer2);
      settleTimer1 = window.setTimeout(() => update(flushGecko), 120);
      settleTimer2 = window.setTimeout(() => update(flushGecko), 350);
    };

    const onViewportResize = () => scheduleAfterSettle(true);
    const onFocusChange = () => scheduleAfterSettle(true);
    const onComposerResized = () => {
      guardScrollPosition();
      scheduleAfterSettle(true);
    };

    const onShellScroll = (event: Event) => {
      if (Math.abs(viewport.scale - 1) > 0.01) return;
      const target = event.target;
      if (target === document || target === document.documentElement || target === document.body) {
        if ((window.scrollY !== 0 || window.scrollX !== 0) && viewport.offsetTop <= 0.5 && viewport.offsetLeft <= 0.5) {
          window.scrollTo(0, 0);
        }
        resetElementScroll(document.documentElement);
        resetElementScroll(document.body);
        return;
      }
      if (
        target instanceof HTMLElement &&
        (target.id === 'root' ||
          target.classList.contains('workspace') ||
          target.classList.contains('workspace-stage') ||
          (target.tagName === 'MAIN' && target.parentElement?.classList.contains('workspace')))
      ) {
        resetElementScroll(target);
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') scheduleAfterSettle(true);
    };

    let probeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      probeObserver = new ResizeObserver(onViewportResize);
      probeObserver.observe(probeFixed);
    }

    update(false);
    viewport.addEventListener('resize', onViewportResize);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('resize', onViewportResize);
    window.addEventListener('orientationchange', onViewportResize);
    window.addEventListener('pageshow', onViewportResize);
    window.addEventListener(COMPOSER_RESIZED_EVENT, onComposerResized);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('focusin', onFocusChange);
    document.addEventListener('focusout', onFocusChange);
    document.addEventListener('scroll', onShellScroll, {capture: true, passive: true});

    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(geckoFlushFrame);
      if (settleTimer1) clearTimeout(settleTimer1);
      if (settleTimer2) clearTimeout(settleTimer2);
      probeObserver?.disconnect();
      viewport.removeEventListener('resize', onViewportResize);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('orientationchange', onViewportResize);
      window.removeEventListener('pageshow', onViewportResize);
      window.removeEventListener(COMPOSER_RESIZED_EVENT, onComposerResized);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('focusin', onFocusChange);
      document.removeEventListener('focusout', onFocusChange);
      document.removeEventListener('scroll', onShellScroll, true);
      probeFixed.remove();
      style.removeProperty('--visible-height');
      style.removeProperty('--visible-top');
      style.removeProperty('--visible-bottom');
    };
  }, []);
}
