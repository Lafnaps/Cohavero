import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTANT_SCROLL_DISTANCE_PX,
  MIN_COMPACT_SCROLL_BUTTON_CLIENT_HEIGHT_PX,
  MIN_SCROLL_BUTTON_CLIENT_HEIGHT_PX,
  SCROLL_TO_BOTTOM_THRESHOLD_PX,
  attachScrollToBottomObserver,
  pickScrollBehavior,
  scrollElementToBottom,
  shouldShowScrollToBottom,
} from '../ui/scroll-to-bottom.tsx';

test('shouldShowScrollToBottom stays hidden at bottom and on non-scrollable short chats', () => {
  assert.equal(
    shouldShowScrollToBottom({ scrollHeight: 600, scrollTop: 0, clientHeight: 600 }),
    false,
  );
  assert.equal(
    shouldShowScrollToBottom({ scrollHeight: 400, scrollTop: 0, clientHeight: 600 }),
    false,
  );
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 2000,
      scrollTop: 2000 - 600,
      clientHeight: 600,
    }),
    false,
  );
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 2000,
      scrollTop: 2000 - 600 - SCROLL_TO_BOTTOM_THRESHOLD_PX,
      clientHeight: 600,
    }),
    false,
  );
});

test('shouldShowScrollToBottom appears once scrolled above threshold or when hasNewer is true', () => {
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 2000,
      scrollTop: 2000 - 600 - (SCROLL_TO_BOTTOM_THRESHOLD_PX + 1),
      clientHeight: 600,
    }),
    true,
  );
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 600,
      scrollTop: 0,
      clientHeight: 600,
      hasNewer: true,
    }),
    true,
  );
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 2000,
      scrollTop: 1400,
      clientHeight: 600,
      hasNewer: true,
    }),
    true,
  );
});

test('shouldShowScrollToBottom suppresses the floating button when clientHeight is too short to contain it', () => {
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 2000,
      scrollTop: 0,
      clientHeight: 25,
      hasNewer: true,
      minClientHeightPx: MIN_SCROLL_BUTTON_CLIENT_HEIGHT_PX,
    }),
    false,
  );
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 2000,
      scrollTop: 0,
      clientHeight: MIN_COMPACT_SCROLL_BUTTON_CLIENT_HEIGHT_PX - 1,
      hasNewer: true,
      minClientHeightPx: MIN_COMPACT_SCROLL_BUTTON_CLIENT_HEIGHT_PX,
    }),
    false,
  );
  assert.equal(
    shouldShowScrollToBottom({
      scrollHeight: 2000,
      scrollTop: 0,
      clientHeight: MIN_SCROLL_BUTTON_CLIENT_HEIGHT_PX,
      hasNewer: true,
      minClientHeightPx: MIN_SCROLL_BUTTON_CLIENT_HEIGHT_PX,
    }),
    true,
  );
});

test('attachScrollToBottomObserver suppresses button synchronously on resize before next animation frame while throttling scroll', () => {
  const scrollListeners = new Set<EventListener>();
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  const observerState: { callback: ResizeObserverCallback | null; disconnected: boolean } = {
    callback: null,
    disconnected: false,
  };

  const fakeEl: any = {
    scrollHeight: 2000,
    scrollTop: 0,
    clientHeight: 500,
    firstElementChild: {},
    addEventListener(type: string, fn: EventListener) {
      if (type === 'scroll') scrollListeners.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      if (type === 'scroll') scrollListeners.delete(fn);
    },
  };

  class FakeResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      observerState.callback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {
      observerState.disconnected = true;
    }
  }

  let visible = false;
  const sync = () => {
    visible = shouldShowScrollToBottom({
      scrollHeight: fakeEl.scrollHeight,
      scrollTop: fakeEl.scrollTop,
      clientHeight: fakeEl.clientHeight,
      hasNewer: true,
      minClientHeightPx: MIN_COMPACT_SCROLL_BUTTON_CLIENT_HEIGHT_PX,
    });
  };

  const cleanup = attachScrollToBottomObserver({
    el: fakeEl as HTMLElement,
    sync,
    raf: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelRaf: (id) => {
      rafQueue.delete(id);
    },
    ResizeObserverCtor: FakeResizeObserver as unknown as typeof ResizeObserver,
  });

  // Initial sync shows the button while clientHeight=500.
  assert.equal(visible, true);

  // Scroll event schedules a throttled rAF rather than running synchronously.
  for (const fn of scrollListeners) fn({} as Event);
  assert.equal(rafQueue.size, 1);

  // Shrinking scroller to 25px triggers ResizeObserver synchronously before any rAF runs,
  // cancelling the pending scroll rAF and hiding the button immediately.
  fakeEl.clientHeight = 25;
  assert.ok(observerState.callback, 'expected ResizeObserver callback');
  observerState.callback([], {} as ResizeObserver);
  assert.equal(visible, false);
  assert.equal(rafQueue.size, 0);

  // Restoring scroller height shows the button synchronously again.
  fakeEl.clientHeight = 500;
  observerState.callback([], {} as ResizeObserver);
  assert.equal(visible, true);

  cleanup();
  assert.equal(observerState.disconnected, true);
  assert.equal(scrollListeners.size, 0);
});

test('pickScrollBehavior chooses smooth for short distances and instant for long jumps or reduced motion', () => {
  assert.equal(pickScrollBehavior(200, false), 'smooth');
  assert.equal(pickScrollBehavior(INSTANT_SCROLL_DISTANCE_PX, false), 'smooth');
  assert.equal(pickScrollBehavior(INSTANT_SCROLL_DISTANCE_PX + 1, false), 'instant');
  assert.equal(pickScrollBehavior(200, true), 'instant');
  assert.equal(pickScrollBehavior(Number.NaN, false), 'instant');
});

test('scrollElementToBottom invokes scrollTo with scrollHeight and adaptive behavior', () => {
  const calls: Array<{ top?: number; behavior?: ScrollBehavior }> = [];
  const fakeEl = {
    scrollHeight: 5000,
    scrollTop: 100,
    clientHeight: 600,
    scrollTo(opts: { top?: number; behavior?: ScrollBehavior }) {
      calls.push(opts);
    },
  } as unknown as HTMLElement;
  scrollElementToBottom(fakeEl);
  assert.deepEqual(calls, [{ top: 5000, behavior: 'instant' }]);

  calls.length = 0;
  (fakeEl as any).scrollTop = 3800; // distance = 5000 - 3800 - 600 = 600 <= 1600
  scrollElementToBottom(fakeEl);
  assert.deepEqual(calls, [{ top: 5000, behavior: 'smooth' }]);

  // Fallback when scrollTo is absent
  const legacyEl = { scrollHeight: 1200, scrollTop: 0, clientHeight: 400 } as unknown as HTMLElement;
  scrollElementToBottom(legacyEl);
  assert.equal(legacyEl.scrollTop, 1200);
});
