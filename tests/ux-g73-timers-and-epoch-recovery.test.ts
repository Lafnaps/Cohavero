import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Store} from '../src/store.ts';
import {workElapsedState} from '../ui/work-elapsed-state.ts';
import {WorkElapsed} from '../ui/work-elapsed.tsx';
import {currentChatSnapshots} from '../ui/activity-state.ts';
import {conversationControlState} from '../ui/lane-status-view.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';

test('G73 Timers: ExecutionTiming records dispatchedAt for all engines; UI shows BOTH clocks for Codex and ONE clock for Gemini/Claude without "start time unavailable"', () => {
  const baseSec = Math.floor((Date.now() - 120_000) / 1000);
  const baseMs = baseSec * 1000;
  let now = baseMs;
  const store = new Store(':memory:');
  (store.executionTiming as any).now = () => now;

  // 1. Codex chat: has BOTH native startedAt (base - 5s) and dispatchedAt (base)
  const codex = store.create({
    engine: 'codex',
    profile: '.codex',
    cwd: '.',
    nativeId: 'codex-native-1',
    model: 'gpt-6.2-astra',
    effort: 'high',
    status: 'running',
  });
  const m1 = store.enqueue(codex.id, '11111111-1111-4111-8111-111111111111', 'Run Codex', []).message;
  store.patchMessage(m1.id, {status: 'accepted'});
  const codexBinding = {nativeSessionId: 'codex-native-1', engine: 'codex' as const, profile: '.codex', executionHostId: null};
  store.executionTiming.begin(codex.id, m1.id);
  store.executionTiming.started(codex.id, 'codex-native-1', {id: 'turn-codex-1', startedAt: baseSec - 5}, codexBinding);

  // 2. Gemini chat: native startedAt unavailable, but dispatchedAt recorded (base)
  const geminiProfilePath = path.join(os.tmpdir(), 'cohavero-test-gemini');
  const profileBinding = {id: '.gemini', path: geminiProfilePath, appDataDir: path.join(geminiProfilePath, 'antigravity-cli')};
  const gemini = store.create({
    engine: 'gemini',
    profile: '.gemini',
    profileBinding,
    cwd: '.',
    nativeId: 'gemini-native-1',
    model: 'gemini-4-neon',
    effort: 'high',
    status: 'running',
  });
  const m2 = store.enqueue(gemini.id, '22222222-2222-4222-8222-222222222222', 'Run Gemini', []).message;
  store.patchMessage(m2.id, {status: 'accepted'});
  const geminiBinding = {nativeSessionId: 'gemini-native-1', engine: 'gemini' as const, profile: '.gemini', profileBinding, executionHostId: null};
  store.executionTiming.begin(gemini.id, m2.id);
  store.executionTiming.started(gemini.id, 'gemini-native-1', {id: 'turn-gemini-1'}, geminiBinding);

  // Advance clock by 65 seconds
  now = baseMs + 65_000;
  const codexDetail = store.executionTiming.detail(store.get(codex.id));
  const geminiDetail = store.executionTiming.detail(store.get(gemini.id));

  assert.equal(codexDetail.execution?.startStatus, 'known');
  assert.equal(codexDetail.execution?.startedAt, new Date((baseSec - 5) * 1000).toISOString());
  assert.equal(codexDetail.execution?.dispatchedAt, new Date(baseMs).toISOString());

  assert.equal(geminiDetail.execution?.startStatus, 'unavailable');
  assert.equal(geminiDetail.execution?.startedAt, null);
  assert.equal(geminiDetail.execution?.dispatchedAt, new Date(baseMs).toISOString());

  // Codex UI state: BOTH clocks shown!
  const codexState = workElapsedState({
    chat: store.get(codex.id),
    phase: 'ready',
    execution: codexDetail.execution,
    serverNow: codexDetail.serverNow,
    now,
  })!;
  assert.equal(codexState.hasBothClocks, true);
  assert.equal(codexState.elapsed, '01:09'); // 70s - 999ms uncertainty -> 69s
  assert.equal(codexState.dispatchedElapsed, '01:05');

  // Gemini UI state: SINGLE clock shown from dispatchedAt!
  const geminiState = workElapsedState({
    chat: store.get(gemini.id),
    phase: 'ready',
    execution: geminiDetail.execution,
    serverNow: geminiDetail.serverNow,
    now,
  })!;
  assert.equal(geminiState.hasBothClocks, false);
  assert.equal(geminiState.elapsed, '01:05');
  assert.equal(geminiState.dispatchedElapsed, '');

  const geminiHtml = renderToStaticMarkup(
    React.createElement(WorkElapsed, {
      chat: store.get(gemini.id),
      phase: 'ready',
      execution: geminiDetail.execution,
      serverNow: geminiDetail.serverNow,
      onProgress: () => {},
    }),
  );
  assert.doesNotMatch(geminiHtml, /start time unavailable/i);
});

test('G73 Epoch recovery & clear control states: null currentSession recovers on next valid snapshot and avoids cryptic "Help needed"', () => {
  const spec: any = {
    id: 'ent-1',
    project: 'Proj',
    entity: 'Advisor',
    lastEngine: 'gemini',
    defaultEngine: 'gemini',
    engines: {gemini: {sessionId: 'sess-1', profile: '.gemini'}},
  };
  const chat: any = {
    id: 'chat-1',
    project: 'Proj',
    entity: 'Advisor',
    engine: 'gemini',
    profile: '.gemini',
    nativeId: 'sess-1',
    status: 'completed',
    autoContinue: false,
    updatedAt: '2026-11-19T22:05:00Z',
  };
  const policy = projectCurrentPolicy(chat, eligibilityDecision('READY'));
  const makeObs = (epoch: string, seq: number, rev: string) => ({
    ...observeCurrentSession({
      spec,
      conversation: chat,
      active: null,
      observedAt: '2026-11-19T22:05:52Z',
      localHostId: 'host-alpha',
      managed: true,
      policy,
      history: {state: 'current', revision: rev},
      allowed: {history: true, send: true, interrupt: true},
    }),
    revision: rev,
    observationOrder: {epoch, sequence: seq},
  });

  const oldSnap = {...chat, currentSession: makeObs('manager-1', 5, 'rev-1')};
  const newSnap = {...chat, currentSession: makeObs('manager-2', 1, 'rev-2')};

  // Single mixed frame still fails closed (preserves current-session-state.test.ts contract)
  const mixed = currentChatSnapshots([oldSnap], newSnap)[0];
  assert.equal(mixed.currentSession, null);

  // Control state for null currentSession is "syncing", NOT cryptic "Help needed"
  const syncing = conversationControlState(mixed);
  assert.equal(syncing.kind, 'syncing');
  assert.equal(syncing.label, 'Updating status');

  // Next valid frame from manager-2 IMMEDIATELY recovers from null without F5!
  const recovered = currentChatSnapshots([mixed], newSnap)[0];
  assert.equal(recovered.currentSession?.observationOrder?.epoch, 'manager-2');
  assert.equal(conversationControlState(recovered).kind, 'ready');

  // Genuine historical chat gets clear "Archived chat" label
  const otherChat = {...chat, id: 'chat-old', currentSession: newSnap.currentSession};
  const hist = conversationControlState(otherChat);
  assert.equal(hist.kind, 'historical');
  assert.equal(hist.label, 'Archived chat');
});
