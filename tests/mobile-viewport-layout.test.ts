import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  COMPOSER_RESIZED_EVENT,
  classifyViewportDensity,
  computeVisibleViewportInsets,
  createTwoFrameClipFlush,
  hasZeroBottomPadding,
  isGeckoEngine,
  isMobileGeckoViewport,
  mountVisibleViewport,
  resolveViewportUpdate,
} from '../ui/viewport.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function createMockViewportEnv(options: {
  fixedHeight: number;
  visualHeight: number;
  visualOffsetTop?: number;
  scale?: number;
  userAgent?: string;
  coarsePointer?: boolean;
  targets?: Array<{id?: string; classes: string[]; paddingBottom?: string; computedPaddingBottom?: string}>;
}) {
  const cssVars = new Map<string, string>();
  const rootAttrs = new Map<string, string>();
  const winListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();
  const vvListeners = new Map<string, Set<EventListener>>();
  const rafQueue = new Map<number, FrameRequestCallback>();
  const timerQueue = new Map<number, {cb: () => void; ms: number}>();
  let nextRafId = 1;
  let nextTimerId = 1;
  let currentFixedHeight = options.fixedHeight;
  let probeRemoved = false;

  const addL = (map: Map<string, Set<EventListener>>, type: string, fn: EventListener) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };
  const remL = (map: Map<string, Set<EventListener>>, type: string, fn: EventListener) => {
    map.get(type)?.delete(fn);
  };
  const emit = (map: Map<string, Set<EventListener>>, type: string, event: any = {}) => {
    for (const fn of Array.from(map.get(type) ?? [])) {
      fn(event);
    }
  };

  const visualViewport: any = {
    height: options.visualHeight,
    offsetTop: options.visualOffsetTop ?? 0,
    offsetLeft: 0,
    scale: options.scale ?? 1,
    addEventListener: (t: string, fn: EventListener) => addL(vvListeners, t, fn),
    removeEventListener: (t: string, fn: EventListener) => remL(vvListeners, t, fn),
  };

  const targetEls = (options.targets ?? [{classes: ['workspace']}, {classes: ['conversation-column']}]).map((t) => ({
    id: t.id ?? '',
    tagName: 'DIV',
    classList: {
      contains: (c: string) => t.classes.includes(c),
    },
    scrollTop: 0,
    scrollLeft: 0,
    style: {
      paddingBottom: t.paddingBottom ?? '',
      cssText: '',
    },
    _computedPaddingBottom: t.computedPaddingBottom ?? (t.paddingBottom || '0px'),
    getBoundingClientRect: () => ({height: currentFixedHeight}),
  }));

  const probeEl: any = {
    style: {cssText: '', paddingBottom: ''},
    setAttribute() {},
    getBoundingClientRect: () => ({height: currentFixedHeight}),
    remove() {
      probeRemoved = true;
    },
  };

  const doc: any = {
    visibilityState: 'visible',
    documentElement: {
      clientHeight: currentFixedHeight,
      scrollTop: 0,
      scrollLeft: 0,
      setAttribute(name: string, value: string) {
        rootAttrs.set(name, value);
      },
      removeAttribute(name: string) {
        rootAttrs.delete(name);
      },
      getAttribute(name: string) {
        return rootAttrs.get(name) ?? null;
      },
      style: {
        setProperty(name: string, value: string) {
          cssVars.set(name, value);
        },
        removeProperty(name: string) {
          cssVars.delete(name);
        },
      },
    },
    body: {
      scrollTop: 0,
      scrollLeft: 0,
      appendChild() {},
    },
    createElement: () => probeEl,
    getElementById: () => null,
    querySelector: (sel: string) => {
      if (sel === '.workspace') return targetEls.find((e) => e.classList.contains('workspace')) ?? null;
      return null;
    },
    querySelectorAll: (sel: string) => {
      if (sel.includes('.workspace')) return targetEls;
      return targetEls.filter((e) => e.classList.contains('conversation-column'));
    },
    addEventListener: (t: string, fn: EventListener) => addL(docListeners, t, fn),
    removeEventListener: (t: string, fn: EventListener) => remL(docListeners, t, fn),
  };

  const win: any = {
    visualViewport,
    innerHeight: currentFixedHeight,
    scrollX: 0,
    scrollY: 0,
    matchMedia(query: string) {
      return {matches: Boolean(options.coarsePointer && query.includes('coarse'))};
    },
    scrollTo(x: number, y: number) {
      win.scrollX = x;
      win.scrollY = y;
    },
    addEventListener: (t: string, fn: EventListener) => addL(winListeners, t, fn),
    removeEventListener: (t: string, fn: EventListener) => remL(winListeners, t, fn),
  };

  const raf = (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelRaf = (id: number) => {
    rafQueue.delete(id);
  };
  const setTimeoutFn = (cb: () => void, ms: number) => {
    const id = nextTimerId++;
    timerQueue.set(id, {cb, ms});
    return id;
  };
  const clearTimeoutFn = (id: number) => {
    timerQueue.delete(id);
  };

  return {
    win,
    doc,
    visualViewport,
    cssVars,
    rootAttrs,
    targetEls,
    rafQueue,
    timerQueue,
    get probeRemoved() {
      return probeRemoved;
    },
    setFixedHeight(h: number) {
      currentFixedHeight = h;
      doc.documentElement.clientHeight = h;
      win.innerHeight = h;
    },
    emitViewport(type: string) {
      emit(vvListeners, type);
    },
    emitWindow(type: string) {
      emit(winListeners, type);
    },
    emitDocument(type: string) {
      emit(docListeners, type);
    },
    flushNextRaf() {
      const first = rafQueue.entries().next().value as [number, FrameRequestCallback] | undefined;
      assert.ok(first, 'expected queued animation frame');
      rafQueue.delete(first[0]);
      first[1](16);
    },
    flushAllRafs() {
      let guard = 0;
      while (rafQueue.size > 0 && guard++ < 50) {
        const first = rafQueue.entries().next().value as [number, FrameRequestCallback];
        rafQueue.delete(first[0]);
        first[1](16);
      }
    },
    flushAllTimers() {
      const entries = Array.from(timerQueue.entries());
      timerQueue.clear();
      for (const [, item] of entries) {
        item.cb();
      }
    },
    mount() {
      return mountVisibleViewport({
        win,
        doc,
        userAgent: options.userAgent ?? 'Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0',
        raf,
        cancelRaf,
        setTimeoutFn,
        clearTimeoutFn,
        ResizeObserverCtor: null,
        getComputedStyleFn: (el: any) => ({paddingBottom: el._computedPaddingBottom ?? '0px'}) as CSSStyleDeclaration,
      });
    },
  };
}

test('computeVisibleViewportInsets keeps pure inset:0 in normal desktop/mobile state', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 840, visualHeight: 840, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 840, shellHeight: 840},
  );
});

test('computeVisibleViewportInsets clamps oversized GeckoView visualViewport.height to fixedHeight (no bottom clip)', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 726, visualHeight: 746, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 726, shellHeight: 726},
  );
});

test('computeVisibleViewportInsets lifts bottom inset when fixedHeight exceeds visualHeight', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 746, visualHeight: 726, visualOffsetTop: 0}),
    {top: 0, bottom: 20, height: 726, shellHeight: 746},
  );
});

test('computeVisibleViewportInsets handles Android resizes-content keyboard shrink cleanly', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 420, visualHeight: 420, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 420, shellHeight: 420},
  );
});

test('computeVisibleViewportInsets handles iOS Safari visual-only keyboard shrink with offsetTop', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 844, visualHeight: 444, visualOffsetTop: 120}),
    {top: 120, bottom: 280, height: 444, shellHeight: 844},
  );
  const clamped = computeVisibleViewportInsets({fixedHeight: 844, visualHeight: 444, visualOffsetTop: 500});
  assert.equal(clamped.top, 400);
  assert.equal(clamped.bottom, 0);
  assert.equal(clamped.height, 444);
  assert.equal(clamped.shellHeight, 844);
});

test('computeVisibleViewportInsets handles toolbar-hidden expansion with zero dead bottom gap', () => {
  assert.deepEqual(
    computeVisibleViewportInsets({fixedHeight: 780, visualHeight: 780, visualOffsetTop: 0}),
    {top: 0, bottom: 0, height: 780, shellHeight: 780},
  );
});

test('classifyViewportDensity and mountVisibleViewport activate ultra-short density for visual-only keyboard shrink (393px fixed / 200px visual)', () => {
  assert.equal(classifyViewportDensity(852), 'normal');
  assert.equal(classifyViewportDensity(500), 'short');
  assert.equal(classifyViewportDensity(393), 'short');
  assert.equal(classifyViewportDensity(360), 'ultra-short');
  assert.equal(classifyViewportDensity(200), 'ultra-short');

  const env = createMockViewportEnv({
    fixedHeight: 393,
    visualHeight: 393,
    scale: 1,
  });
  const unmount = env.mount();
  assert.equal(env.rootAttrs.get('data-viewport-density'), 'short');

  // Visual-only keyboard shrink leaves fixedHeight=393 while visualHeight drops to 200px.
  env.visualViewport.height = 200;
  env.emitViewport('resize');
  env.flushAllRafs();
  assert.equal(env.cssVars.get('--visible-height'), '200px');
  assert.equal(env.cssVars.get('--visible-bottom'), '193px');
  assert.equal(env.cssVars.get('--shell-height'), '393px');
  assert.equal(env.rootAttrs.get('data-viewport-density'), 'ultra-short');

  // Closing keyboard and rotating to 852px portrait clears density attribute.
  env.setFixedHeight(852);
  env.visualViewport.height = 852;
  env.emitWindow('orientationchange');
  env.flushAllRafs();
  assert.equal(env.rootAttrs.has('data-viewport-density'), false);

  unmount();
  assert.equal(env.rootAttrs.has('data-viewport-density'), false);
});

test('resolveViewportUpdate and mountVisibleViewport preserve insets across partial keyboard changes while zoomed and clear on rotation or dismissal', () => {
  const env = createMockViewportEnv({
    fixedHeight: 844,
    visualHeight: 444,
    visualOffsetTop: 120,
    scale: 1,
  });
  const unmount = env.mount();

  assert.equal(env.cssVars.get('--visible-top'), '120px');
  assert.equal(env.cssVars.get('--visible-bottom'), '280px');
  assert.equal(env.cssVars.get('--visible-height'), '444px');
  assert.equal(env.cssVars.get('--shell-height'), '844px');
  env.flushAllRafs();

  // Pinch-zoom to 1.5 with keyboard still open and a small suggestion-bar expansion (296 -> 304)
  // followed by contraction (304 -> 296) must NOT falsely clear keyboard insets.
  env.visualViewport.scale = 1.5;
  env.visualViewport.height = 296;
  env.visualViewport.offsetTop = 150;
  env.emitViewport('resize');
  env.flushAllRafs();
  env.flushAllTimers();
  assert.equal(env.cssVars.get('--visible-top'), '120px');
  assert.equal(env.cssVars.get('--visible-bottom'), '280px');
  assert.equal(env.cssVars.get('--visible-height'), '444px');

  env.visualViewport.height = 304; // normalized 456px, keyboard is still open
  env.emitViewport('resize');
  env.flushAllRafs();
  env.flushAllTimers();
  assert.equal(env.cssVars.get('--visible-top'), '120px');
  assert.equal(env.cssVars.get('--visible-bottom'), '280px');
  assert.equal(env.cssVars.get('--visible-height'), '444px');

  env.visualViewport.height = 296;
  env.emitViewport('resize');
  env.flushAllRafs();
  assert.equal(env.cssVars.get('--visible-top'), '120px');
  assert.equal(env.cssVars.get('--visible-bottom'), '280px');

  // Dismiss keyboard and rotate to 393px landscape while still zoomed at scale 1.5:
  // obsolete keyboard insets and 844px shell height must be invalidated immediately.
  env.setFixedHeight(393);
  env.visualViewport.height = 262;
  env.visualViewport.offsetTop = 0;
  env.emitWindow('orientationchange');
  env.flushAllRafs();
  env.flushAllTimers();
  assert.equal(env.cssVars.get('--visible-top'), '0px');
  assert.equal(env.cssVars.get('--visible-bottom'), '0px');
  assert.equal(env.cssVars.get('--visible-height'), '393px');
  assert.equal(env.cssVars.get('--shell-height'), '393px');

  // Return to scale 1 in portrait with keyboard open, then truly dismiss keyboard while zoomed without rotating (iOS).
  env.visualViewport.scale = 1;
  env.setFixedHeight(844);
  env.visualViewport.height = 444;
  env.visualViewport.offsetTop = 120;
  env.emitViewport('resize');
  env.flushAllRafs();
  assert.equal(env.cssVars.get('--visible-top'), '120px');
  assert.equal(env.cssVars.get('--visible-bottom'), '280px');

  env.visualViewport.scale = 1.5;
  env.visualViewport.height = 562.67; // normalized ~844px (full fixedHeight restored)
  env.visualViewport.offsetTop = 0;
  env.emitViewport('resize');
  env.flushAllRafs();
  assert.equal(env.cssVars.get('--visible-top'), '0px');
  assert.equal(env.cssVars.get('--visible-bottom'), '0px');
  assert.equal(env.cssVars.get('--visible-height'), '844px');
  assert.equal(env.cssVars.get('--shell-height'), '844px');

  const zoomedFirst = resolveViewportUpdate({fixedHeight: 393, visualHeight: 262, visualOffsetTop: 0, scale: 1.5}, null);
  assert.equal(zoomedFirst.shouldApply, true);
  assert.deepEqual(zoomedFirst.insets, {top: 0, bottom: 0, height: 393, shellHeight: 393});

  unmount();
  assert.equal(env.probeRemoved, true);
});

test('mountVisibleViewport cleanup cancels animation frames interleaved with settle timers', () => {
  const env = createMockViewportEnv({
    fixedHeight: 852,
    visualHeight: 852,
    scale: 1,
  });
  const unmount = env.mount();
  env.flushAllRafs();

  env.emitViewport('resize');
  env.flushAllRafs();
  env.emitViewport('scroll');
  assert.ok(env.rafQueue.size >= 1, 'expected pending animation frame before settle timer');

  env.flushAllTimers();
  unmount();

  assert.equal(env.rafQueue.size, 0, 'unmount must leave zero orphaned animation frames');
  assert.equal(env.timerQueue.size, 0, 'unmount must clear all settle timers');
  assert.equal(env.cssVars.size, 0, 'unmount must remove all viewport CSS variables');
  assert.equal(env.rootAttrs.has('data-viewport-density'), false);

  env.setFixedHeight(520);
  env.visualViewport.height = 520;
  env.emitViewport('resize');
  env.flushAllRafs();
  env.flushAllTimers();
  assert.equal(env.cssVars.size, 0);
  for (const el of env.targetEls) {
    assert.equal(el.style.paddingBottom, '');
  }
});

test('hasZeroBottomPadding rejects conflicting inline/computed values and createTwoFrameClipFlush relinquishes ownership on external writes', () => {
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const raf = (cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  };
  const cancelRaf = (id: number) => {
    queue.delete(id);
  };
  const flushNext = () => {
    const first = queue.entries().next().value as [number, FrameRequestCallback] | undefined;
    assert.ok(first, 'expected scheduled animation frame');
    queue.delete(first[0]);
    first[1](16);
  };

  // Conflicting inline='4px' with computed='0px' must be rejected.
  const elConflict = {style: {paddingBottom: '4px'}, _computed: '0px'} as unknown as HTMLElement & {_computed: string};
  assert.equal(
    hasZeroBottomPadding(elConflict, (node: any) => ({paddingBottom: node._computed}) as CSSStyleDeclaration),
    false,
  );

  const elZero = {style: {paddingBottom: ''}, _computed: '0px'} as unknown as HTMLElement & {_computed: string};
  const elComputedNonZero = {style: {paddingBottom: ''}, _computed: '12px'} as unknown as HTMLElement & {_computed: string};
  let beforeCount = 0;
  let afterCount = 0;

  const ctrl = createTwoFrameClipFlush({
    getTargets: () => [elZero, elConflict, elComputedNonZero],
    canRun: () => true,
    isZeroBottomPadding: (el) =>
      hasZeroBottomPadding(el, (node: any) => ({paddingBottom: node._computed}) as CSSStyleDeclaration),
    beforeApply: () => {
      beforeCount += 1;
    },
    afterRestore: () => {
      afterCount += 1;
    },
    raf,
    cancelRaf,
  });

  // Frame 1 applies 0.05px only to elZero and leaves nonzero/conflicting targets untouched.
  ctrl.schedule();
  ctrl.schedule();
  assert.equal(queue.size, 1);
  flushNext();
  assert.equal(beforeCount, 1);
  assert.equal(elZero.style.paddingBottom, '0.05px');
  assert.equal(elConflict.style.paddingBottom, '4px');
  assert.equal(elComputedNonZero.style.paddingBottom, '');
  assert.equal(afterCount, 0);

  // Overlapping schedule before Frame 2 runs restores cleanly without leaking 0.05px.
  ctrl.schedule();
  while (queue.size > 0) flushNext();
  assert.equal(elZero.style.paddingBottom, '');
  assert.equal(elConflict.style.paddingBottom, '4px');
  assert.equal(elComputedNonZero.style.paddingBottom, '');
  assert.ok(afterCount >= 1);

  // External writer updating paddingBottom='12px' between Frame 1 and Frame 2 must NOT be overwritten on restore.
  ctrl.schedule();
  flushNext();
  assert.equal(elZero.style.paddingBottom, '0.05px');
  elZero.style.paddingBottom = '12px';
  flushNext();
  assert.equal(elZero.style.paddingBottom, '12px');

  // External writer updating paddingBottom='14px' before overlapping apply or cancel must NOT be overwritten either.
  elZero.style.paddingBottom = '';
  ctrl.schedule();
  flushNext();
  assert.equal(elZero.style.paddingBottom, '0.05px');
  elZero.style.paddingBottom = '14px';
  ctrl.schedule();
  flushNext();
  assert.equal(elZero.style.paddingBottom, '14px');
  ctrl.cancel();
  assert.equal(elZero.style.paddingBottom, '14px');
  assert.equal(queue.size, 0);

  // Reset and verify normal mid-flight cancel restores owned 0.05px value.
  elZero.style.paddingBottom = '';
  ctrl.schedule();
  flushNext();
  assert.equal(elZero.style.paddingBottom, '0.05px');
  ctrl.cancel();
  assert.equal(elZero.style.paddingBottom, '');
  assert.equal(queue.size, 0);
});

test('mountVisibleViewport Gecko flush skips wrapper elements with nonzero computed bottom padding', () => {
  const env = createMockViewportEnv({
    fixedHeight: 852,
    visualHeight: 852,
    targets: [
      {classes: ['workspace'], paddingBottom: '', computedPaddingBottom: '0px'},
      {classes: ['conversation-column'], paddingBottom: '', computedPaddingBottom: '10px'},
    ],
  });
  const unmount = env.mount();
  env.flushNextRaf();
  assert.equal(env.targetEls[0].style.paddingBottom, '0.05px');
  assert.equal(env.targetEls[1].style.paddingBottom, '');
  env.flushNextRaf();
  assert.equal(env.targetEls[0].style.paddingBottom, '');
  assert.equal(env.targetEls[1].style.paddingBottom, '');
  unmount();
});

test('mobile CSS, HTML, and viewport.ts prevent GeckoView blank composer, root scrollbars, and layout traps', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const baseCss = fs.readFileSync(path.join(ROOT, 'ui/base.css'), 'utf8');
  const themeCss = fs.readFileSync(path.join(ROOT, 'ui/theme.css'), 'utf8');
  const sysCss = fs.readFileSync(path.join(ROOT, 'ui/system-message.css'), 'utf8');
  const tasksCss = fs.readFileSync(path.join(ROOT, 'ui/tasks-drawer.css'), 'utf8');
  const viewportTs = fs.readFileSync(path.join(ROOT, 'ui/viewport.ts'), 'utf8');
  const chatComposerTsx = fs.readFileSync(path.join(ROOT, 'ui/chat-composer.tsx'), 'utf8');
  const workElapsedTsx = fs.readFileSync(path.join(ROOT, 'ui/work-elapsed.tsx'), 'utf8');
  const mainTsx = fs.readFileSync(path.join(ROOT, 'ui/main.tsx'), 'utf8');
  const splitPaneTsx = fs.readFileSync(path.join(ROOT, 'ui/split-pane.tsx'), 'utf8');

  assert.match(html, /interactive-widget=resizes-content/);
  assert.doesNotMatch(html, /viewport-fit=cover/);

  assert.match(sysCss, /\.system-message\s*\{[^}]*position\s*:\s*relative/);
  assert.match(sysCss, /\.system-message-readable\s*\{[^}]*top\s*:\s*0/);
  assert.match(baseCss, /\.messages\s*\{[^}]*position\s*:\s*relative/);

  assert.doesNotMatch(baseCss, /(?<![a-z-])overflow\s*:\s*clip/);
  assert.doesNotMatch(themeCss, /(?<![a-z-])overflow\s*:\s*clip/);
  assert.doesNotMatch(themeCss, /workspace-stage\s*\{[^}]*overflow-y\s*:\s*visible/);
  assert.match(themeCss, /main\s*>\s*\.workspace-stage\s*\{[^}]*overflow\s*:\s*hidden/);

  assert.doesNotMatch(themeCss, /translateZ\(0\)/);
  assert.doesNotMatch(themeCss, /backface-visibility\s*:\s*hidden/);
  assert.doesNotMatch(viewportTs, /translate3d\(/);
  assert.doesNotMatch(viewportTs, /probeDvh|height:\s*100dvh/);

  assert.match(baseCss, /html,\s*body,\s*#root\s*\{[^}]*height\s*:\s*100%[^}]*overflow\s*:\s*hidden/);
  assert.match(baseCss, /\.workspace\s*\{[^}]*bottom\s*:\s*var\(--visible-bottom,\s*0px\)/);
  assert.doesNotMatch(baseCss, /\.workspace\s*\{[^}]*height\s*:\s*var\(--visible-height/);

  assert.match(themeCss, /main\s*>\s*\.workspace-stage\s*>\s*\.home-workspace\s*\{[^}]*min-height\s*:\s*0/);
  assert.match(tasksCss, /\.task-workspace-panel\.result-drawer\s*\{[^}]*display\s*:\s*flex[^}]*flex-direction\s*:\s*column/);
  assert.match(tasksCss, /\.task-workspace-panel\s+\.result-drawer-body\s*\{[^}]*overflow-y\s*:\s*auto/);
  assert.match(tasksCss, /@media\s*\(max-width:\s*1100px\)[\s\S]*?\.task-workspace-panel\.result-drawer\.docked[\s\S]*?position\s*:\s*fixed/);

  assert.match(themeCss, /@media\s*\(max-width:\s*480px\)[\s\S]*?\.split-toggle\s*\{\s*display:\s*none;\s*\}/);
  assert.match(baseCss, /@media\s*\(max-width:\s*780px\),\s*\(pointer:\s*coarse\)[\s\S]*?scrollbar-gutter\s*:\s*auto/);

  const workbenchTsx = fs.readFileSync(path.join(ROOT, 'ui/workbench.tsx'), 'utf8');
  const publishWebPs1 = fs.readFileSync(path.join(ROOT, 'scripts/Publish-WebOnly.ps1'), 'utf8');
  assert.match(viewportTs, /new ResizeObserverCtor\(/);
  assert.match(viewportTs, /addEventListener\('focus'/);
  assert.match(viewportTs, /addEventListener\('focusin'/);
  assert.match(viewportTs, /addEventListener\(COMPOSER_RESIZED_EVENT/);
  assert.match(viewportTs, /addEventListener\('scroll',\s*onShellScroll,\s*\{capture:\s*true,\s*passive:\s*true\}/);
  assert.match(viewportTs, /setProperty\('--shell-height'/);
  assert.match(viewportTs, /data-viewport-density/);
  assert.match(viewportTs, /createTwoFrameClipFlush/);
  assert.match(viewportTs, /FLUSH_PADDING_BOTTOM\s*=\s*'0\.05px'/);
  assert.match(workbenchTsx, new RegExp(COMPOSER_RESIZED_EVENT));
  assert.match(chatComposerTsx, /COMPOSER_RESIZED_EVENT/);
  assert.match(workElapsedTsx, /COMPOSER_RESIZED_EVENT/);
  assert.match(mainTsx, /className="composer-aux-stack"/);
  assert.match(splitPaneTsx, /className="composer-aux-stack"/);
  assert.match(
    themeCss,
    /@media\s*\(max-width:\s*780px\)[\s\S]*?html,\s*body\s*\{\s*height:\s*var\(--shell-height,\s*100%\);\s*\}[\s\S]*?#root\s*\{\s*height:\s*var\(--shell-height,\s*100%\);\s*overflow:\s*visible;\s*\}[\s\S]*?\.workspace\s*\{\s*background:\s*var\(--field-paint\);\s*overflow:\s*visible;\s*\}[\s\S]*?main\s*\{\s*background:\s*transparent;\s*box-shadow:\s*none;\s*max-width:\s*100%;\s*\}[\s\S]*?main\s*>\s*\.workspace-stage\s*\{\s*overflow:\s*visible;\s*overscroll-behavior:\s*none;\s*max-width:\s*100%;\s*\}/,
  );
  assert.match(
    themeCss,
    /:root\[data-viewport-density="ultra-short"\][\s\S]*?\.split-pane-alert[\s\S]*?\.composer-aux-stack[\s\S]*?\.pending-files[\s\S]*?\.composer-entry textarea/,
  );
  assert.match(
    themeCss,
    /\.header-controls-bar:not\(:has\(\.header-popover\)\):not\(:focus-within\)/,
  );
  assert.match(publishWebPs1, /\/internal\/shutdown.*-ContentType\s+'application\/json'/);
});

test('isGeckoEngine accurately identifies Fennec / Firefox Gecko without matching Chromium or WebKit', () => {
  assert.equal(isGeckoEngine('Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0'), true);
  assert.equal(isGeckoEngine('Mozilla/5.0 (Android 15; Mobile; rv:135.0) Gecko/20100101 Fennec/135.0'), true);
  assert.equal(
    isGeckoEngine(
      'Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
    ),
    false,
  );
  assert.equal(
    isGeckoEngine(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
    ),
    false,
  );
});

test('isMobileGeckoViewport targets mobile GeckoView/Fennec and excludes desktop Firefox', () => {
  const coarseWin = {matchMedia: (q: string) => ({matches: q.includes('coarse')}) as MediaQueryList};
  const fineWin = {matchMedia: () => ({matches: false}) as MediaQueryList};

  // Mobile Android Firefox / Fennec / Tablet
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0', fineWin),
    true,
  );
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (Android 15; Tablet; rv:136.0) Gecko/136.0 Firefox/136.0', fineWin),
    true,
  );
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (Android 15; Mobile; rv:135.0) Gecko/20100101 Fennec/135.0', fineWin),
    true,
  );
  // Android Fennec requesting "Desktop site" sends X11 Linux UA with coarse pointer
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0', coarseWin),
    true,
  );

  // Desktop Firefox (Windows, macOS, fine-pointer Linux) must NOT run mobile clip flush
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0', fineWin),
    false,
  );
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0', coarseWin),
    false,
  );
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:148.0) Gecko/20100101 Firefox/148.0', fineWin),
    false,
  );
  assert.equal(
    isMobileGeckoViewport('Mozilla/5.0 (X11; Linux x86_64; rv:148.0) Gecko/20100101 Firefox/148.0', fineWin),
    false,
  );
  // Non-Gecko browsers
  assert.equal(
    isMobileGeckoViewport(
      'Mozilla/5.0 (Linux; Android 15; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
      coarseWin,
    ),
    false,
  );
});

test('mountVisibleViewport produces zero paddingBottom flush mutations on Desktop Windows Firefox', () => {
  const env = createMockViewportEnv({
    fixedHeight: 900,
    visualHeight: 900,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:148.0) Gecko/20100101 Firefox/148.0',
  });
  const writes: string[] = [];
  for (const el of env.targetEls) {
    let val = el.style.paddingBottom;
    Object.defineProperty(el.style, 'paddingBottom', {
      get: () => val,
      set: (next: string) => {
        writes.push(next);
        val = next;
      },
      configurable: true,
    });
  }

  const unmount = env.mount();
  env.flushAllRafs();
  env.emitDocument('focusin');
  env.emitDocument('focusout');
  env.emitWindow('focus');
  env.emitWindow(COMPOSER_RESIZED_EVENT);
  env.emitViewport('resize');
  env.flushAllRafs();
  env.flushAllTimers();
  env.flushAllRafs();

  assert.deepEqual(writes, [], 'Desktop Firefox must never mutate paddingBottom via mobile GeckoView clip flush');
  unmount();
});

test('mountVisibleViewport still runs two-frame clip flush on Android Fennec Desktop-site Linux coarse pointer', () => {
  const env = createMockViewportEnv({
    fixedHeight: 852,
    visualHeight: 852,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
    coarsePointer: true,
  });
  const unmount = env.mount();
  env.flushNextRaf();
  assert.equal(env.targetEls[0].style.paddingBottom, '0.05px');
  env.flushNextRaf();
  assert.equal(env.targetEls[0].style.paddingBottom, '');
  unmount();
});
