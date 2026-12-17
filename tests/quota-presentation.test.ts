import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaReset, quotaSummary, quotaWindowFresh} from '../ui/quota-presentation.ts';

const now = Date.UTC(2026, 10, 7, 12), minute = 60000, hour = 60 * minute, day = 24 * hour;
const window = (extra: any = {}) => ({scopeType:'none', bucket:'codex', duration:10080, window:'weekly', used:70,
  observedAt:now, stale:false, resetAt:now + 2 * day + 3 * hour, ...extra});
const account = (windows = [window()]) => ({engine:'codex', hasLogin:true, windows, policy:{criticalPercent:10, warnPercent:20}});

test('weekly quota shows time to reset, not the seven-day window length', () => {
  const result = quotaSummary(account(), '', now);
  assert.equal(result.compact, '30% · 2d 3h');
  assert.equal(result.state, 'available');
  assert(!result.text.includes('7 days'));
  assert.match(result.detail!, /^Resets /);
});

test('countdown respects day, hour, minute and reset boundaries', () => {
  for (const [left, expected] of [[day,'1d'], [hour,'1h'],
    [65*minute,'1h 5m'], [minute,'1m'], [1,'<1 min']] as const)
    assert.equal(quotaReset(now+left, now).compact, expected);
  assert.equal(quotaReset(now, now).state, 'elapsed');
  assert.equal(quotaReset(now-1, now).state, 'elapsed');
});

test('unknown reset has no invented seven-day countdown', () => {
  for (const resetAt of [null, undefined, 0, NaN, Infinity, -1, 'tomorrow']) {
    assert.equal(quotaReset(resetAt, now).state, 'unknown');
    assert.equal(quotaSummary(account([window({resetAt})]), '', now).compact, '30% · reset unknown');
  }
});

test('elapsed reset never invents a replenished allowance', () => {
  for (const resetAt of [now, now-1]) {
    const w = window({resetAt,used:100});
    assert.equal(quotaWindowFresh(w,now), false);
    const result = quotaSummary(account([w]), '', now);
    assert.equal(result.state, 'unknown');
    assert.equal(result.compact, 'Reset: awaiting data');
    assert(!result.text.includes('%'));
  }
});

test('current time and a new snapshot update the same limiting window', () => {
  const initial = account([window({resetAt:now+65*minute})]);
  assert.equal(quotaSummary(initial, '', now).compact, '30% · 1h 5m');
  assert.equal(quotaSummary(initial, '', now+minute).compact, '30% · 1h 4m');
  const updated = account([window({observedAt:now+minute, resetAt:now+3*hour, used:25})]);
  assert.equal(quotaSummary(updated, '', now+minute).compact, '75% · 2h 59m');
});

test('model scope, limiting window and stale data are preserved', () => {
  const a = account([window({used:40}), window({duration:300, resetAt:now+hour, used:95}),
    window({scopeType:'model',scope:'other',used:100,resetAt:now-1})]);
  assert.equal(quotaSummary(a, '', now).compact, '5% · 1h');
  assert.equal(quotaSummary(a, '', now).state, 'critical');
  assert.equal(quotaSummary(account([window({observedAt:now-10*minute})]), '', now).state, 'unknown');
  assert.equal(quotaSummary(account([window({stale:true})]), '', now).state, 'unknown');
  assert.equal(quotaSummary({...a,local:true},'',now).state,'local');
  assert.equal(quotaSummary({...a,hasLogin:false},'',now).state,'auth');
});
