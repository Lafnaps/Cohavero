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
  shellHeight: number;
}

export interface ViewportUpdateInput extends ViewportMetricsInput {
  scale: number;
}

export interface ViewportSyncState {
  fixedHeight: number;
  insets: VisibleViewportInsets;
}

export interface ViewportUpdateResult {
  shouldApply: boolean;
  insets: VisibleViewportInsets;
  nextState: ViewportSyncState | null;
  isZoomed: boolean;
}

export type ViewportDensity = 'normal' | 'short' | 'ultra-short';

const ZERO_INSETS: VisibleViewportInsets = {top: 0, bottom: 0, height: 0, shellHeight: 0};
const FLUSH_PADDING_BOTTOM = '0.05px';
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Classifies the measured visible viewport height so compact touch layouts
 * activate reliably even when a mobile keyboard shrinks only `visualViewport`
 * without resizing the CSS layout viewport.
 */
export function classifyViewportDensity(visibleHeight: number): ViewportDensity {
  if (!Number.isFinite(visibleHeight) || visibleHeight <= 0) return 'normal';
  if (visibleHeight <= 360) return 'ultra-short';
  if (visibleHeight <= 500) return 'short';
  return 'normal';
}

/**
 * Computes safe fixed-overlay insets (`top`, `bottom`), visible `height`, and
 * root `shellHeight` so `.workspace` and full-height drawers stay strictly inside
 * the truly visible area across Android Firefox (GeckoView), Android Chrome
 * (`interactive-widget=resizes-content`), and iOS Safari.
 *
 * Uses only the browser's `position: fixed; inset: 0` box and `visualViewport`
 * (avoiding stale `100dvh` probes that lag behind GeckoView dynamic toolbar hides
 * and leave dead gaps beneath the composer). Never allows `bottom < 0`.
 */
export function computeVisibleViewportInsets(input: ViewportMetricsInput): VisibleViewportInsets {
  const fixedH = Number.isFinite(input.fixedHeight) && input.fixedHeight > 0 ? input.fixedHeight : 0;
  const vvH = Number.isFinite(input.visualHeight) && input.visualHeight > 0 ? input.visualHeight : 0;
  const candidates = [fixedH, vvH].filter((v) => v > 0);
  if (!candidates.length) return {...ZERO_INSETS};

  const baseH = fixedH || vvH;
  const visibleH = Math.min(...candidates);
  const rawTop = Number.isFinite(input.visualOffsetTop) ? Math.max(0, input.visualOffsetTop) : 0;

  // Normal state (no keyboard shrink beyond fixed ICB, or GeckoView reporting vvH >= fixedH):
  // keep pure `top: 0; bottom: 0` so the browser's native fixed viewport anchors cleanly,
  // while syncing `--shell-height` to the live fixed viewport height so `html, body, #root`
  // do not stay stuck at the shorter `100svh` height on GeckoView.
  if (visibleH >= baseH - 1 && rawTop <= 1) {
    const h = round2(visibleH);
    return {top: 0, bottom: 0, height: h, shellHeight: h};
  }

  const top = Math.min(rawTop, Math.max(0, baseH - visibleH));
  const bottom = Math.max(0, baseH - top - visibleH);
  const shellHeight = round2(Math.max(baseH, top + visibleH));
  return {top: round2(top), bottom: round2(bottom), height: round2(visibleH), shellHeight};
}

/**
 * Resolves viewport CSS metrics across both unzoomed and pinch-zoomed states.
 * While zoomed (`|scale - 1| > 0.01`), native zoom and pan are preserved when
 * the layout viewport is unchanged and cached keyboard insets remain valid
 * (including across minor suggestion-bar height changes). A layout viewport
 * change (such as rotation) or convincing keyboard dismissal (normalized visual
 * height returning near `fixedHeight`) invalidates obsolete insets and refreshes
 * shell dimensions to match the new fixed viewport.
 */
export function resolveViewportUpdate(
  input: ViewportUpdateInput,
  previous: ViewportSyncState | null,
): ViewportUpdateResult {
  const fixedH = Number.isFinite(input.fixedHeight) && input.fixedHeight > 0 ? input.fixedHeight : 0;
  const vvH = Number.isFinite(input.visualHeight) && input.visualHeight > 0 ? input.visualHeight : 0;
  const scale = Number.isFinite(input.scale) && input.scale > 0 ? input.scale : 1;
  const isZoomed = Math.abs(scale - 1) > 0.01;

  if (!isZoomed) {
    if (vvH <= 0 && fixedH <= 0) {
      return {
        shouldApply: false,
        insets: previous?.insets ?? {...ZERO_INSETS},
        nextState: previous,
        isZoomed: false,
      };
    }
    const insets = computeVisibleViewportInsets({
      fixedHeight: fixedH,
      visualHeight: vvH,
      visualOffsetTop: input.visualOffsetTop,
    });
    return {
      shouldApply: true,
      insets,
      nextState: {fixedHeight: round2(fixedH || vvH), insets},
      isZoomed: false,
    };
  }

  if (fixedH <= 0) {
    return {
      shouldApply: false,
      insets: previous?.insets ?? {...ZERO_INSETS},
      nextState: previous,
      isZoomed: true,
    };
  }

  const fixedChanged = !previous || Math.abs(fixedH - previous.fixedHeight) > 1;
  const cachedInsetSum = previous ? previous.insets.top + previous.insets.bottom : 0;
  const insetsExceedFixed = cachedInsetSum > 0 && cachedInsetSum >= fixedH - 1;
  const unzoomedVisualH = vvH > 0 ? vvH * scale : 0;
  const dismissTolerance = Math.min(24, cachedInsetSum * 0.25);
  const keyboardReleasedWhileZoomed =
    cachedInsetSum > 1 && unzoomedVisualH > 0 && unzoomedVisualH >= fixedH - dismissTolerance;

  if (fixedChanged || insetsExceedFixed || keyboardReleasedWhileZoomed) {
    const h = round2(fixedH);
    const insets: VisibleViewportInsets = {top: 0, bottom: 0, height: h, shellHeight: h};
    return {
      shouldApply: true,
      insets,
      nextState: {fixedHeight: h, insets},
      isZoomed: true,
    };
  }

  return {
    shouldApply: false,
    insets: previous.insets,
    nextState: previous,
    isZoomed: true,
  };
}

export const COMPOSER_RESIZED_EVENT = 'cohavero:composer-resized';

export function isGeckoEngine(userAgent: string): boolean {
  return /\bGecko\/\d|\bFirefox\/|\bFennec\//i.test(userAgent);
}

/**
 * Identifies mobile GeckoView / Fennec environments that suffer from WebRender
 * dynamic-toolbar retained display-list clipping. Desktop Firefox on Windows,
 * macOS, and fine-pointer Linux does not have GeckoView's dynamic chrome bar
 * and must not run the two-frame `0.05px` padding flush (which causes subtle
 * 1-2px vertical layout jitter across nested flex containers on desktop).
 */
export function isMobileGeckoViewport(
  userAgent: string,
  win?: Pick<Window, 'matchMedia'>,
): boolean {
  if (!isGeckoEngine(userAgent)) return false;
  if (/\b(?:Android|Mobile|Tablet|Fennec)\b/i.test(userAgent)) return true;
  if (/\b(?:Windows NT|Macintosh|Mac OS X)\b/i.test(userAgent)) return false;
  try {
    return typeof win?.matchMedia === 'function' && win.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

function isOwnedFlushValue(value: string | undefined): boolean {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return false;
  if (trimmed === FLUSH_PADDING_BOTTOM) return true;
  if (!trimmed.endsWith('px')) return false;
  const parsed = parseFloat(trimmed);
  return Number.isFinite(parsed) && Math.abs(parsed - 0.05) < 0.0005;
}

/**
 * Checks whether both the inline and effective computed bottom padding of an
 * element are zero so the Gecko two-frame clip flush never overwrites layout or
 * safe-area bottom padding.
 */
export function hasZeroBottomPadding(
  el: HTMLElement,
  getComputed?: (element: Element) => CSSStyleDeclaration,
): boolean {
  const inlineRaw = (el.style?.paddingBottom ?? '').trim();
  if (inlineRaw) {
    const inlinePx = parseFloat(inlineRaw);
    if (!Number.isFinite(inlinePx) || Math.abs(inlinePx) >= 0.001) {
      return false;
    }
  }
  const computedFn =
    getComputed ??
    (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle.bind(window)
      : null);
  const canUseComputed =
    Boolean(computedFn) && (Boolean(getComputed) || (typeof Element !== 'undefined' && el instanceof Element));
  if (canUseComputed && computedFn) {
    const computedRaw = (computedFn(el)?.paddingBottom ?? '').trim();
    if (computedRaw) {
      const computedPx = parseFloat(computedRaw);
      return Number.isFinite(computedPx) && Math.abs(computedPx) < 0.001;
    }
  }
  return true;
}

export interface TwoFrameClipFlushController {
  schedule: () => void;
  cancel: () => void;
}

/**
 * Schedules a non-3D two-frame padding invalidation (`0.05px` across one real
 * animation frame, then restored on the next frame) so GeckoView WebRender's
 * RetainedDisplayListBuilder commits a fresh clip chain instead of coalescing
 * a same-tick style toggle before paint. Only targets elements whose inline and
 * computed bottom padding are zero, and relinquishes ownership if another writer
 * updates `paddingBottom` before restoration or cancellation.
 */
export function createTwoFrameClipFlush(options: {
  getTargets: () => HTMLElement[];
  canRun: () => boolean;
  isZeroBottomPadding?: (el: HTMLElement) => boolean;
  beforeApply?: () => void;
  afterRestore?: () => void;
  raf?: (cb: FrameRequestCallback) => number;
  cancelRaf?: (id: number) => void;
}): TwoFrameClipFlushController {
  const raf = options.raf ?? ((cb) => requestAnimationFrame(cb));
  const cancelRaf = options.cancelRaf ?? ((id) => cancelAnimationFrame(id));
  const isZeroPadding = options.isZeroBottomPadding ?? ((el) => hasZeroBottomPadding(el));
  const savedPadding = new Map<HTMLElement, string>();
  let applyFrame = 0;
  let restoreFrame = 0;

  const restoreOne = (el: HTMLElement, prev: string) => {
    if (isOwnedFlushValue(el.style.paddingBottom)) {
      el.style.paddingBottom = prev;
    }
    savedPadding.delete(el);
  };

  const restore = () => {
    for (const [el, prev] of Array.from(savedPadding.entries())) {
      restoreOne(el, prev);
    }
  };

  const apply = () => {
    applyFrame = 0;
    if (!options.canRun()) {
      if (restoreFrame) {
        cancelRaf(restoreFrame);
        restoreFrame = 0;
      }
      restore();
      return;
    }
    options.beforeApply?.();
    if (restoreFrame) {
      cancelRaf(restoreFrame);
      restoreFrame = 0;
    }
    const targets = options.getTargets();
    const activeTargets = new Set<HTMLElement>();
    for (const el of targets) {
      let alreadyTracked = savedPadding.has(el);
      if (alreadyTracked && !isOwnedFlushValue(el.style.paddingBottom)) {
        // Another writer updated paddingBottom between frames; relinquish ownership.
        savedPadding.delete(el);
        alreadyTracked = false;
      }
      if (!alreadyTracked && !isZeroPadding(el)) {
        continue;
      }
      if (!alreadyTracked) {
        savedPadding.set(el, el.style.paddingBottom);
      }
      activeTargets.add(el);
      // 0.05px = 3 Gecko app units: non-zero nscoord delta without visible shift
      // or 3D compositor layer promotion.
      el.style.paddingBottom = FLUSH_PADDING_BOTTOM;
    }
    for (const [el, prev] of Array.from(savedPadding.entries())) {
      if (!activeTargets.has(el)) {
        restoreOne(el, prev);
      }
    }
    if (savedPadding.size > 0) {
      restoreFrame = raf(() => {
        restoreFrame = 0;
        restore();
        options.afterRestore?.();
      });
    }
  };

  return {
    schedule() {
      if (!applyFrame) {
        applyFrame = raf(apply);
      }
    },
    cancel() {
      if (applyFrame) {
        cancelRaf(applyFrame);
        applyFrame = 0;
      }
      if (restoreFrame) {
        cancelRaf(restoreFrame);
        restoreFrame = 0;
      }
      restore();
    },
  };
}

export interface VisibleViewportEnv {
  win?: Window;
  doc?: Document;
  userAgent?: string;
  raf?: (cb: FrameRequestCallback) => number;
  cancelRaf?: (id: number) => void;
  setTimeoutFn?: (cb: () => void, ms: number) => number;
  clearTimeoutFn?: (id: number) => void;
  ResizeObserverCtor?: typeof ResizeObserver | null;
  getComputedStyleFn?: (el: Element) => CSSStyleDeclaration;
}

/**
 * Mounts the mobile visible-viewport controller onto the document and returns
 * a deterministic cleanup function. Exported separately from the React hook so
 * lifecycle races (zoom + rotation, settle timers, unmount cleanup, Gecko clip
 * flush) can be tested directly without relying only on static assertions.
 */
export function mountVisibleViewport(env: VisibleViewportEnv = {}): () => void {
  const win = env.win ?? window;
  const doc = env.doc ?? document;
  const viewport = win.visualViewport;
  if (!viewport) return () => {}; // Native fixed inset:0 fallback.

  const raf = env.raf ?? ((cb) => win.requestAnimationFrame(cb));
  const cancelRaf = env.cancelRaf ?? ((id) => win.cancelAnimationFrame(id));
  const setTimeoutFn = env.setTimeoutFn ?? ((cb, ms) => win.setTimeout(cb, ms));
  const clearTimeoutFn = env.clearTimeoutFn ?? ((id) => win.clearTimeout(id));
  const ResizeObserverCtor =
    env.ResizeObserverCtor !== undefined
      ? env.ResizeObserverCtor
      : typeof ResizeObserver === 'function'
        ? ResizeObserver
        : null;
  const getComputedStyleFn =
    env.getComputedStyleFn ??
    (typeof win.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : undefined);

  const rootEl = doc.documentElement;
  const style = rootEl.style;
  const userAgent = env.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');
  const gecko = isMobileGeckoViewport(userAgent, win);

  // Lightweight off-flow probe measuring the browser's actual `position: fixed; inset: 0`
  // height without forcing layout on `.workspace`.
  const probeFixed = doc.createElement('div');
  probeFixed.setAttribute('aria-hidden', 'true');
  probeFixed.style.cssText =
    'position:fixed;top:0;right:0;bottom:0;left:0;width:0;pointer-events:none;visibility:hidden;contain:layout style paint;';
  doc.body.appendChild(probeFixed);

  let disposed = false;
  let frame = 0;
  let settleTimer1 = 0;
  let settleTimer2 = 0;
  let settleTimer3 = 0;
  let syncState: ViewportSyncState | null = null;
  let previousHeight = '';
  let previousShellHeight = '';
  let previousTop = '';
  let previousBottom = '';
  let previousDensity: ViewportDensity | '' = '';
  let lastObservedProbeHeight = -1;
  let lastObservedWorkspaceHeight = -1;

  const resetElementScroll = (el: HTMLElement | null) => {
    if (!el) return;
    if (el.scrollTop !== 0) el.scrollTop = 0;
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
  };

  const guardScrollPosition = () => {
    if (disposed || Math.abs(viewport.scale - 1) > 0.01) return;
    if ((win.scrollY !== 0 || win.scrollX !== 0) && viewport.offsetTop <= 0.5 && viewport.offsetLeft <= 0.5) {
      win.scrollTo(0, 0);
    }
    resetElementScroll(rootEl);
    resetElementScroll(doc.body);
    resetElementScroll(doc.getElementById('root'));
    resetElementScroll(doc.querySelector<HTMLElement>('.workspace'));
    resetElementScroll(doc.querySelector<HTMLElement>('.workspace > main'));
    resetElementScroll(doc.querySelector<HTMLElement>('main > .workspace-stage'));
    doc.querySelectorAll<HTMLElement>('.chat-body, .conversation-column').forEach(resetElementScroll);
  };

  // Non-3D GeckoView/WebRender two-frame retained display-list clip flush:
  // Fennec WebRender can retain a stale clip rect on `.workspace`, `main`,
  // `main > .workspace-stage`, or `.conversation-column` after dynamic-toolbar
  // transitions, app resume, chat switches, or soft-keyboard animations.
  // Targets strictly zero-bottom-padding shell wrappers (never `footer`, which
  // owns safe-area bottom padding).
  const geckoClipFlush = createTwoFrameClipFlush({
    canRun: () => !disposed && gecko && Math.abs(viewport.scale - 1) <= 0.01,
    getTargets: () =>
      Array.from(
        doc.querySelectorAll<HTMLElement>(
          '.workspace, .workspace > main, main > .workspace-stage, .conversation-column',
        ),
      ),
    isZeroBottomPadding: (el) => hasZeroBottomPadding(el, getComputedStyleFn),
    beforeApply: guardScrollPosition,
    afterRestore: guardScrollPosition,
    raf,
    cancelRaf,
  });

  const scheduleGeckoClipFlush = () => {
    if (disposed || !gecko) return;
    geckoClipFlush.schedule();
  };

  const update = (forceGeckoFlush = false) => {
    if (disposed) return;

    const fixedHeight =
      probeFixed.getBoundingClientRect().height || rootEl.clientHeight || win.innerHeight;
    const resolved = resolveViewportUpdate(
      {
        fixedHeight,
        visualHeight: viewport.height,
        visualOffsetTop: viewport.offsetTop,
        scale: viewport.scale,
      },
      syncState,
    );
    if (!resolved.shouldApply) return;
    syncState = resolved.nextState;

    const height = `${resolved.insets.height}px`;
    const shellHeight = resolved.insets.shellHeight > 0 ? `${resolved.insets.shellHeight}px` : '';
    const top = `${resolved.insets.top}px`;
    const bottom = `${resolved.insets.bottom}px`;
    const density = classifyViewportDensity(resolved.insets.height);
    let changed = false;
    if (height !== previousHeight) {
      style.setProperty('--visible-height', height);
      previousHeight = height;
      changed = true;
    }
    if (shellHeight && shellHeight !== previousShellHeight) {
      style.setProperty('--shell-height', shellHeight);
      previousShellHeight = shellHeight;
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
    if (density !== previousDensity) {
      if (density === 'normal') {
        rootEl.removeAttribute?.('data-viewport-density');
      } else {
        rootEl.setAttribute?.('data-viewport-density', density);
      }
      previousDensity = density;
      changed = true;
    }

    if (!resolved.isZoomed) {
      guardScrollPosition();
      if (changed || forceGeckoFlush) {
        scheduleGeckoClipFlush();
      }
    }
  };

  const schedule = () => {
    if (disposed || frame) return;
    frame = raf(() => {
      frame = 0;
      if (disposed) return;
      update(false);
    });
  };

  const runDirectUpdate = (flushGecko: boolean) => {
    if (disposed) return;
    if (frame) {
      cancelRaf(frame);
      frame = 0;
    }
    update(flushGecko);
  };

  const scheduleAfterSettle = (flushGecko = false) => {
    if (disposed) return;
    schedule();
    if (flushGecko) scheduleGeckoClipFlush();
    if (settleTimer1) clearTimeoutFn(settleTimer1);
    if (settleTimer2) clearTimeoutFn(settleTimer2);
    if (settleTimer3) clearTimeoutFn(settleTimer3);
    settleTimer1 = setTimeoutFn(() => {
      settleTimer1 = 0;
      runDirectUpdate(flushGecko);
    }, 120);
    settleTimer2 = setTimeoutFn(() => {
      settleTimer2 = 0;
      runDirectUpdate(flushGecko);
    }, 350);
    settleTimer3 = setTimeoutFn(() => {
      settleTimer3 = 0;
      runDirectUpdate(flushGecko);
    }, 650);
  };

  const onViewportResize = () => scheduleAfterSettle(true);
  const onViewportScroll = () => {
    if (disposed) return;
    schedule();
    if (gecko) scheduleGeckoClipFlush();
  };
  const onFocusChange = () => scheduleAfterSettle(true);
  const onComposerResized = () => {
    if (disposed) return;
    guardScrollPosition();
    scheduleAfterSettle(true);
  };

  const onShellScroll = (event: Event) => {
    if (disposed || Math.abs(viewport.scale - 1) > 0.01) return;
    const target = event.target;
    if (target === doc || target === rootEl || target === doc.body) {
      if ((win.scrollY !== 0 || win.scrollX !== 0) && viewport.offsetTop <= 0.5 && viewport.offsetLeft <= 0.5) {
        win.scrollTo(0, 0);
      }
      resetElementScroll(rootEl);
      resetElementScroll(doc.body);
      return;
    }
    if (
      target &&
      typeof target === 'object' &&
      'classList' in target &&
      'tagName' in target
    ) {
      const el = target as HTMLElement;
      if (
        el.id === 'root' ||
        el.classList.contains('workspace') ||
        el.classList.contains('workspace-stage') ||
        el.classList.contains('chat-body') ||
        el.classList.contains('conversation-column') ||
        (el.tagName === 'MAIN' && el.parentElement?.classList.contains('workspace'))
      ) {
        resetElementScroll(el);
      }
    }
  };

  const onVisibility = () => {
    if (!disposed && doc.visibilityState === 'visible') scheduleAfterSettle(true);
  };

  let probeObserver: ResizeObserver | null = null;
  if (ResizeObserverCtor) {
    const workspaceEl = doc.querySelector<HTMLElement>('.workspace');
    lastObservedProbeHeight = Math.round(probeFixed.getBoundingClientRect().height);
    if (workspaceEl) {
      lastObservedWorkspaceHeight = Math.round(workspaceEl.getBoundingClientRect().height);
    }
    probeObserver = new ResizeObserverCtor((entries) => {
      if (disposed) return;
      let significant = false;
      for (const entry of entries) {
        const borderH = Math.round(entry.target.getBoundingClientRect().height);
        if (entry.target === probeFixed) {
          if (Math.abs(borderH - lastObservedProbeHeight) >= 1) {
            lastObservedProbeHeight = borderH;
            significant = true;
          }
        } else if (Math.abs(borderH - lastObservedWorkspaceHeight) >= 1) {
          lastObservedWorkspaceHeight = borderH;
          significant = true;
        }
      }
      if (significant) onViewportResize();
    });
    probeObserver.observe(probeFixed);
    if (workspaceEl) probeObserver.observe(workspaceEl);
  }

  update(false);
  viewport.addEventListener('resize', onViewportResize);
  viewport.addEventListener('scroll', onViewportScroll);
  win.addEventListener('resize', onViewportResize);
  win.addEventListener('orientationchange', onViewportResize);
  win.addEventListener('pageshow', onViewportResize);
  win.addEventListener('focus', onViewportResize);
  win.addEventListener(COMPOSER_RESIZED_EVENT, onComposerResized);
  doc.addEventListener('visibilitychange', onVisibility);
  doc.addEventListener('focusin', onFocusChange);
  doc.addEventListener('focusout', onFocusChange);
  doc.addEventListener('scroll', onShellScroll, {capture: true, passive: true});

  return () => {
    disposed = true;
    if (frame) {
      cancelRaf(frame);
      frame = 0;
    }
    geckoClipFlush.cancel();
    if (settleTimer1) {
      clearTimeoutFn(settleTimer1);
      settleTimer1 = 0;
    }
    if (settleTimer2) {
      clearTimeoutFn(settleTimer2);
      settleTimer2 = 0;
    }
    if (settleTimer3) {
      clearTimeoutFn(settleTimer3);
      settleTimer3 = 0;
    }
    probeObserver?.disconnect();
    viewport.removeEventListener('resize', onViewportResize);
    viewport.removeEventListener('scroll', onViewportScroll);
    win.removeEventListener('resize', onViewportResize);
    win.removeEventListener('orientationchange', onViewportResize);
    win.removeEventListener('pageshow', onViewportResize);
    win.removeEventListener('focus', onViewportResize);
    win.removeEventListener(COMPOSER_RESIZED_EVENT, onComposerResized);
    doc.removeEventListener('visibilitychange', onVisibility);
    doc.removeEventListener('focusin', onFocusChange);
    doc.removeEventListener('focusout', onFocusChange);
    doc.removeEventListener('scroll', onShellScroll, true);
    probeFixed.remove();
    rootEl.removeAttribute?.('data-viewport-density');
    style.removeProperty('--visible-height');
    style.removeProperty('--shell-height');
    style.removeProperty('--visible-top');
    style.removeProperty('--visible-bottom');
  };
}

/** Keep the app strictly inside the visible viewport across mobile dynamic toolbars
 * and virtual keyboards without mutating 3D compositor transforms on `.composer`
 * (which can cause GeckoView WebRender to blank fixed bottom inputs).
 */
export function useVisibleViewport() {
  useLayoutEffect(() => mountVisibleViewport(), []);
}
