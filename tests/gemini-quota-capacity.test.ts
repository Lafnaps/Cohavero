import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Capacity, geminiBucketForModel, relevantWindows, selectAccount} from '../src/capacity.ts';
import type {Config} from '../src/config.ts';
import {QuotaRefresh, parseGeminiUsagePayload} from '../src/quota-refresh.ts';
import {Store} from '../src/store.ts';
import {quotaSummary} from '../ui/quota-presentation.ts';
import type {Conversation, Profile} from '../src/types.ts';

const futureIso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  num_turns: 0,
  usage: {input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0},
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9426, reset_time: futureIso(5 * 86400_000)},
            {id: 'gemini-5h', window: '5h', remaining_fraction: 0.985, reset_time: futureIso(2 * 3600_000)},
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {id: '3p-weekly', window: 'weekly', remaining_fraction: 0.35, reset_time: futureIso(6 * 86400_000)},
            {id: '3p-5h', window: '5h', remaining_fraction: 0.2, reset_time: futureIso(4 * 3600_000)},
          ],
        },
      ],
    },
  },
});

test('parseGeminiUsagePayload splits Gemini and 3p buckets and rejects LLM turns', () => {
  const now = Date.UTC(2026, 10, 19, 14, 0, 0);
  const windows = parseGeminiUsagePayload(SAMPLE_USAGE_JSON, now);
  assert.equal(windows.length, 4);
  const g7 = windows.find((w) => w.bucket === 'gemini' && w.window === 'seven_day');
  const g5 = windows.find((w) => w.bucket === 'gemini' && w.window === 'five_hour');
  const tp5 = windows.find((w) => w.bucket === 'gemini_3p' && w.window === 'five_hour');
  assert(g7 && g5 && tp5);
  assert.equal(g7.used, 5.74);
  assert.equal(g7.duration, 10080);
  assert.equal(g5.used, 1.5);
  assert.equal(g5.duration, 300);
  assert.equal(tp5.used, 80);

  // Reject if CLI accidentally executed a model turn
  const bad = JSON.parse(SAMPLE_USAGE_JSON);
  bad.num_turns = 1;
  assert.throws(() => parseGeminiUsagePayload(JSON.stringify(bad), now), /model turn/);
});

test('geminiBucketForModel and relevantWindows isolate Gemini vs 3p buckets', () => {
  const now = Date.UTC(2026, 10, 19, 14, 0, 0);
  const windows = parseGeminiUsagePayload(SAMPLE_USAGE_JSON, now);
  assert.equal(geminiBucketForModel('gemini-4-neon'), 'gemini');
  assert.equal(geminiBucketForModel('gemini-pro-orchestrator-neon'), 'gemini');
  assert.equal(geminiBucketForModel('claude-opus-5-5'), 'gemini_3p');
  assert.equal(geminiBucketForModel('gpt-oss-120b-medium'), 'gemini_3p');

  const forGemini = relevantWindows(windows, 'gemini', 'gemini-4-neon');
  assert.deepEqual(forGemini.map((w) => w.bucket), ['gemini', 'gemini']);

  const forClaude = relevantWindows(windows, 'gemini', 'claude-opus-5-5');
  assert.deepEqual(forClaude.map((w) => w.bucket), ['gemini_3p', 'gemini_3p']);
});

test('Capacity reads monitoring Gemini windows, promotes AuthValid, and separates UI summary by model', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-gemini-cap-'));
  const stateFile = path.join(dir, 'ai-quotas-state.json');
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  fs.writeFileSync(stateFile, JSON.stringify({
    Accounts: [
      {
        Provider: 'gemini',
        Profile: '.gemini',
        Plan: '',
        AuthValid: true,
        LastSuccessTimestampSeconds: nowSec,
        Windows: [
          {Bucket: 'gemini', Window: 'seven_day', ScopeType: 'none', Scope: '', UsedPercent: 5.74, WindowDurationMinutes: 10080, ResetsAtUnixSeconds: nowSec + 5 * 86400 + 3600, CollectedAtUnixSeconds: nowSec, Source: 'agy-cli', Stale: false},
          {Bucket: 'gemini', Window: 'five_hour', ScopeType: 'none', Scope: '', UsedPercent: 1.5, WindowDurationMinutes: 300, ResetsAtUnixSeconds: nowSec + 7200, CollectedAtUnixSeconds: nowSec, Source: 'agy-cli', Stale: false},
          {Bucket: 'gemini_3p', Window: 'five_hour', ScopeType: 'none', Scope: '', UsedPercent: 85, WindowDurationMinutes: 300, ResetsAtUnixSeconds: nowSec + 3600, CollectedAtUnixSeconds: nowSec, Source: 'agy-cli', Stale: false},
        ],
      },
    ],
  }));

  const store = new Store(path.join(dir, 'db.sqlite'));
  try {
    const cap = new Capacity({quotaStateFile: stateFile, userRoot: dir, testMode: false} as any, store);
    const geminiProfile: Profile = {
      id: '.gemini',
      engine: 'gemini',
      provider: 'gemini',
      path: path.join(dir, '.gemini'),
      model: 'gemini-4-neon',
      effort: 'high',
      hasLogin: false,
      authStatus: 'unknown',
    };
    const snap = cap.snapshot([geminiProfile], [], [], null);
    const acc = snap.accounts[0];
    assert.equal(acc.hasLogin, true);
    assert.equal(acc.authStatus, 'ok');
    assert.equal(acc.known, true);
    assert.equal(acc.state, 'available');
    assert.equal(Math.round(acc.remaining), 94);

    // Header summary rounds cleanly (no 94.25999999999999%) and selects right bucket per model
    const geminiUi = quotaSummary(acc, 'gemini-4-neon', now);
    assert.equal(geminiUi.state, 'available');
    assert.match(geminiUi.compact!, /^94% · 5d 1h$/);

    const thirdPartyUi = quotaSummary(acc, 'claude-opus-5-5', now);
    assert.equal(thirdPartyUi.state, 'low');
    assert.match(thirdPartyUi.compact!, /^15% · 1h$/);
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

const nowSec = Math.floor(Date.now() / 1000);
const fallbackWindow = {
  Bucket: 'gemini', Window: 'seven_day', UsedPercent: 20, WindowDurationMinutes: 10080,
  CollectedAtUnixSeconds: nowSec - 120, ResetsAtUnixSeconds: nowSec + 3600,
};
const fallback = {
  AuthValid: false, CollectorSuccess: false, FallbackActive: true,
  LastSuccessTimestampSeconds: nowSec - 120, Windows: [fallbackWindow],
};
const coldStart = {
  AuthValid: false, CollectorSuccess: false, FallbackActive: false,
  LastSuccessTimestampSeconds: 0, Windows: [],
};
const logout = {...fallback, CollectorSuccess: true, FallbackActive: false};

for (const [scenario, cache, expected, runtimeError = false] of [
  ['fallback with fresh windows', fallback, 'available'],
  ['fallback with stale windows', {...fallback, Windows: [{...fallbackWindow, Stale: true}]}, 'unknown'],
  ['fallback with empty windows', {...fallback, Windows: []}, 'unknown'],
  ['cold-start collector failure', coldStart, 'unknown'],
  ['confirmed logout', logout, 'auth'],
  ['runtime auth error during fallback', fallback, 'auth', true],
  ['runtime auth error with valid cached login', {...logout, AuthValid: true}, 'auth', true],
] as const) {
  test(`Gemini ${scenario} keeps login unconfirmed and reports ${expected}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-gemini-auth-'));
    const store = new Store(':memory:');
    try {
      const profile: Profile = {
        id: '.gemini', engine: 'gemini', provider: 'gemini', path: path.join(dir, '.gemini'),
        model: 'gemini-4-neon', effort: 'high', hasLogin: false, authStatus: 'unknown',
      };
      const quotaStateFile = path.join(dir, 'quotas.json');
      fs.writeFileSync(quotaStateFile, JSON.stringify({
        Accounts: [{Provider: profile.engine, Profile: profile.id, ...cache}],
      }));
      const capacity = new Capacity({quotaStateFile} as Config, store);
      if (runtimeError) store.setProfileState(profile.id, {authError: true});
      const {accounts, sourceError} = capacity.snapshot([profile], [], [], null);
      assert.equal(sourceError, null);
      const acc = accounts[0];
      assert.equal(acc.authError, expected === 'auth');
      assert.equal(acc.hasLogin, false);
      assert.equal(acc.authStatus, 'unknown');
      assert.equal(acc.state, expected);
      assert.equal(quotaSummary(acc, profile.model).state, expected);
      const chat = {
        engine: profile.engine, profile: profile.id, pool: [profile.id], model: profile.model,
      } as Conversation;
      const choice = selectAccount(chat, accounts, {}, new Map<string, number>(), true);
      assert.equal(choice.profile, expected === 'auth' ? undefined : '.gemini');
    } finally {
      store.close();
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });
}

test('QuotaRefresh supports Gemini with cooldown and observeWindows without touching Codex path', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-gemini-qr-'));
  const store = new Store(path.join(dir, 'db.sqlite'));
  try {
    const cap = new Capacity({userRoot: dir, testMode: true} as any, store);
    let calls = 0;
    const reader = new QuotaRefresh(
      {testMode: false, gemini: 'agy.exe', userRoot: dir} as any,
      cap,
      undefined,
      async () => {
        calls++;
        return parseGeminiUsagePayload(SAMPLE_USAGE_JSON, Date.now());
      },
    );
    const p: Profile = {
      id: '.gemini',
      engine: 'gemini',
      provider: 'gemini',
      path: path.join(dir, '.gemini'),
      model: 'gemini-4-neon',
      effort: 'high',
      hasLogin: false,
      authStatus: 'unknown',
    };
    const [r1, r2] = await Promise.all([reader.refresh(p), reader.refresh(p)]);
    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(calls, 1);
    // Cooldown prevents immediate second call
    assert.equal(await reader.refresh(p), false);
    assert.equal(calls, 1);

    const acc = cap.account(p);
    assert.equal(acc.hasLogin, true);
    assert.equal(acc.known, true);
    assert.equal(acc.windows.length, 4);
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
