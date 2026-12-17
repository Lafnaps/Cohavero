import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INSTANT_SCROLL_DISTANCE_PX,
  SCROLL_TO_BOTTOM_THRESHOLD_PX,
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
