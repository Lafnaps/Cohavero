import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {
  detectGeminiApiErrorText,
  extractThirdPartyQuotaInfo,
  parseResetInDuration,
} from '../src/gemini-api-error.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {NetworkRecovery} from '../src/network-recovery.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {projectLaneView, projectTaskWait, type BlockingIncomingWorkView} from '../src/lane-view.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {handleManagerChatSettingsRoute} from '../src/manager-chat-settings-routes.ts';
import {progressEventEntry} from '../src/progress-events.ts';
import {ChatComposer} from '../ui/chat-composer.tsx';
import {SessionStatus} from '../ui/session-status.tsx';
import {describeStatusBanner} from '../ui/status-banner.ts';
import {I18nProvider, createTranslator, defaultCatalogLoader} from '../ui/i18n/index.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function makeTmpDir(t: {after: (fn: () => void) => void}, prefix = 'gemini-inline-err-') {
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), prefix));
  const fns: Array<() => void> = [];
  t.after(() => {
    for (const fn of fns.reverse()) {
      try {
        fn();
      } catch {}
    }
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return {dir, cleanup: (fn: () => void) => fns.push(fn)};
}

function fakeHttpPair(method: string, urlPath: string, bodyObj?: unknown) {
  let statusCode = 0;
  const chunks: Buffer[] = [];
  const rawBody = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const req: any = {
    method,
    url: urlPath,
    headers: {'accept-encoding': 'identity'},
    async *[Symbol.asyncIterator]() {
      if (rawBody) yield Buffer.from(rawBody, 'utf8');
    },
  };
  const res: any = {
    req,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader() {},
    getHeader() {
      return undefined;
    },
    writeHead(code: number) {
      statusCode = code;
      this.headersSent = true;
      return this;
    },
    end(payload?: Buffer | string) {
      if (payload !== undefined) {
        chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)));
      }
      this.writableEnded = true;
    },
  };
  return {
    req,
    res,
    status: () => statusCode,
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
}

test('detectGeminiApiErrorText parses third-party quota, plain quota, wrapped RESOURCE_EXHAUSTED, and rejects false positives', () => {
  const exactLive =
    '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h56m0s.';
  const parsedLive = detectGeminiApiErrorText(exactLive);
  assert.ok(parsedLive);
  assert.equal(parsedLive.code, 'THIRD_PARTY_QUOTA');
  assert.equal(parsedLive.httpStatus, 429);
  assert.equal(parsedLive.kind, 'third_party_quota');
  assert.equal(parsedLive.resetIn, '3h56m0s');
  assert.equal(parsedLive.resetAfterMs, (3 * 3600 + 56 * 60) * 1000);
  assert.equal(parsedLive.summary, 'THIRD_PARTY_QUOTA (HTTP 429)');

  // Variation selector U+FE0F after warning triangle
  const withSelector = detectGeminiApiErrorText(
    '\u26a0\ufe0f 5-hour third-party usage limit reached. Resets in 1h 20m.',
  );
  assert.ok(withSelector);
  assert.equal(withSelector.code, 'THIRD_PARTY_QUOTA');
  assert.equal(withSelector.kind, 'third_party_quota');
  assert.equal(withSelector.resetIn, '1h20m');
  assert.equal(withSelector.resetAfterMs, 80 * 60_000);

  // Wrapped RESOURCE_EXHAUSTED with third-party quota text
  const wrappedThirdParty = detectGeminiApiErrorText(
    '\u26a0 RESOURCE_EXHAUSTED (code 429): 5-hour third-party usage limit reached. Switch to Gemini models. Resets in 2h5m.',
  );
  assert.ok(wrappedThirdParty);
  assert.equal(wrappedThirdParty.code, 'RESOURCE_EXHAUSTED');
  assert.equal(wrappedThirdParty.httpStatus, 429);
  assert.equal(wrappedThirdParty.kind, 'third_party_quota');
  assert.equal(wrappedThirdParty.resetIn, '2h5m');

  // Plain non-third-party quota warning
  const plainQuota = detectGeminiApiErrorText(
    '\u26a0 5-hour usage limit reached. Wait for your limit to reset. Resets in 45m.',
  );
  assert.ok(plainQuota);
  assert.equal(plainQuota.code, 'RESOURCE_EXHAUSTED');
  assert.equal(plainQuota.httpStatus, 429);
  assert.equal(plainQuota.kind, 'quota');
  assert.equal(plainQuota.resetIn, '45m');
  assert.equal(plainQuota.resetAfterMs, 45 * 60_000);

  // Existing structured API error stays compatible
  const invalidArg = detectGeminiApiErrorText(
    '\u26a0 INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
  );
  assert.ok(invalidArg);
  assert.equal(invalidArg.code, 'INVALID_ARGUMENT');
  assert.equal(invalidArg.httpStatus, 400);
  assert.equal(invalidArg.kind, undefined);
  assert.equal(invalidArg.resetIn, undefined);

  // False-positive guards
  assert.equal(
    detectGeminiApiErrorText('\u26a0 Note: verify third-party config before deploying.'),
    null,
  );
  assert.equal(
    detectGeminiApiErrorText('I hit \u26a0 5-hour third-party usage limit reached. Resets in 1h.'),
    null,
  );
  assert.equal(
    detectGeminiApiErrorText(
      '\u26a0 5-hour third-party usage limit reached.\nMore commentary on next line.',
    ),
    null,
  );

  // Duration sanity bounds
  assert.equal(parseResetInDuration('Resets in 0s.'), null);
  assert.equal(parseResetInDuration('Resets in 999d.'), null);
  assert.equal(parseResetInDuration('Resets in 2h3h.'), null);
  assert.deepEqual(parseResetInDuration('Resets in 1d 2h 30m 15s.'), {
    resetIn: '1d2h30m15s',
    resetAfterMs: (86400 + 2 * 3600 + 30 * 60 + 15) * 1000,
  });

  // RPC-style third-party quota extractor
  const rpcQuota = extractThirdPartyQuotaInfo(
    'transport error (ResourceExhausted, HTTP 429): 5-hour third-party usage limit reached. Resets in 3h56m0s.',
  );
  assert.ok(rpcQuota);
  assert.equal(rpcQuota.code, 'THIRD_PARTY_QUOTA');
  assert.equal(rpcQuota.resetIn, '3h56m0s');
  assert.equal(extractThirdPartyQuotaInfo('Regular Gemini quota exceeded'), null);
});

test('Gemini incoming mail inline third-party quota classifies uncertain work without blocking .gemini profile and allows next-model switch', async (t) => {
  const {dir, cleanup} = makeTmpDir(t);
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const project = 'DemoProj';
  const specs = ['Worker-Dev', 'Worker-Opus'].map((entity) => ({
    project,
    entity,
    charter: path.join(dir, entity + '.md'),
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: entity === 'Worker-Opus' ? 'claude-opus-5-5' : 'gemini-4-neon',
  })) as any;
  mail.sync(specs);
  const devEnt = mail.resolve(project + '/Worker-Dev');
  const opusEnt = mail.resolve(project + '/Worker-Opus');

  const sessionId = 'gemini-sess-' + randomUUID();
  const parentChat = store.create({
    title: 'Worker-Dev',
    project,
    entity: 'Worker-Dev',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    nativeId: 'dev-sess-' + randomUUID(),
  });
  const childChat = store.create({
    title: 'Worker-Opus',
    project,
    entity: 'Worker-Opus',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'claude-opus-5-5',
    effort: 'high',
    nativeId: sessionId,
    profileBinding: {
      profile: '.gemini',
      home: path.join(dir, '.gemini'),
      configDir: path.join(dir, '.gemini'),
    } as any,
  });

  const lanes = new LaneRuntime();
  const ctx = createTestManagerContext({
    cfg: {work: dir, userRoot: dir, projects: [], testMode: true, runtime: dir} as any,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    lanes,
    networkRecovery: new NetworkRecovery(),
    liveModelCatalog: {
      readForConversation: async () => ({
        models: [
          {id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], speedTiers: []},
          {id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], speedTiers: []},
        ],
      }),
    } as any,
    patch: (cid, p) => store.update(cid, p),
    notify: () => {},
    event: (cid, type, title, body) => store.event(cid, type, title, body),
    body: async (req: any) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(String(ch)));
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw ? JSON.parse(raw) : {};
    },
  });
  const turnEngine = createTurnEngine(ctx as any);

  const ownerMid = 'owner-' + randomUUID();
  store.enqueue(parentChat.id, ownerMid, 'Run read-only audit', []);
  store.patchMessage(ownerMid, {status: 'completed', completionPending: false, nativeTurnId: 'dev-t0'});
  const parentTask = tasks.bind(parentChat.id, ownerMid)!;

  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const childStopRev = stopRevision(
    new OwnerStopStore(store).snapshot(childChat, {laneControl: 'open', projectControl: 'open'}),
  )!;

  const submitIncoming = (key: string) => {
    const work = mail.submit(devEnt.id, {
      to: opusEnt.id,
      key,
      parent: parentTask.id,
      text: 'Read-only audit ' + key,
    }).work;
    const msgId = mail.attachAutoDispatch(work.id, childChat.id, () => {}, {
      ownerConversationId: parentChat.id,
      ownerInputId: ownerMid,
      ownerTaskId: parentTask.id,
      expectedStopRevision: childStopRev,
      policyUpdatedAt: 1,
      autoDispatchSince: autoMeta.since,
      cutoffWorkRowId: autoMeta.cutoffWorkRowId,
    })!;
    assert.ok(msgId);
    mail.started(store.message(msgId)!);
    store.update(childChat.id, {status: 'running'});
    return {work, msgId};
  };

  // Scenario A: 2 external gemini/tool calls ran, then agy.exe emitted inline 5-hour third-party quota with end_turn
  const runA = submitIncoming('tpq-tools-' + randomUUID());
  const turnA = 'gemini-' + runA.msgId;
  store.patchMessage(runA.msgId, {status: 'sending'});
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: turnA}});
  turnEngine.onEvent(childChat.id, 'gemini/tool', {
    threadId: sessionId,
    turnId: turnA,
    title: 'Inspect patch',
    status: 'completed',
    payload: {sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed'},
  });
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: turnA,
    item: {
      type: 'agentMessage',
      id: turnA + '-assistant',
      phase: 'final_answer',
      text: '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h56m0s.',
    },
  });
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    inputId: runA.msgId,
    turn: {id: turnA, status: 'completed'},
  });
  await new Promise((r) => setTimeout(r, 40));

  const wA = mail.get(runA.work.id);
  assert.equal(wA.status, 'uncertain');
  assert.equal(wA.failureKind, 'thirdPartyQuota');
  assert.equal(wA.hadExternalToolCalls, true);
  assert.equal(wA.failureDetail?.code, 'THIRD_PARTY_QUOTA');
  assert.equal(wA.failureDetail?.resetIn, '3h56m0s');
  assert.ok(typeof wA.failureDetail?.resetAt === 'number' && wA.failureDetail.resetAt > Date.now());
  assert.match(wA.reason, /third-party model usage limit \(resets in 3h56m0s\)/i);

  // Shared .gemini profile quota MUST stay unblocked for native Gemini models
  const profState = store.profileState('.gemini');
  assert.notEqual(profState?.reason, 'quota');

  // Structured progress error event is recorded with validated server i18n
  const errEv = store.events(childChat.id, 0, 20).find((e) => e.type === 'error');
  assert.ok(errEv);
  const projectedEv = progressEventEntry({
    seq: errEv.seq,
    created_at: errEv.createdAt,
    type: errEv.type,
    title: errEv.title,
    body: JSON.stringify(errEv.body),
    repeats: 1,
    lastAt: errEv.createdAt,
    runConflict: 0,
  });
  assert.deepEqual(projectedEv.i18n, {
    key: 'progress.thirdPartyQuotaReset',
    params: {resetIn: '3h56m0s'},
  });

  // Session projection exposes structured failureKind and failureDetail
  const projector = createSessionProjector(ctx as any);
  const obs = await projector.currentSessionForConversation(store.get(childChat.id), false);
  const biw = obs.laneView?.blockingIncomingWork;
  assert.ok(biw);
  assert.equal(biw.failureKind, 'thirdPartyQuota');
  assert.equal(biw.hadExternalToolCalls, true);
  assert.equal(biw.failureDetail?.resetIn, '3h56m0s');

  // Switching Gemini model via POST /next-model succeeds while work is blocked by thirdPartyQuota
  const pair = fakeHttpPair('POST', `/conversations/${childChat.id}/next-model`, {model: 'gemini-4-neon'});
  const handled = await handleManagerChatSettingsRoute(
    pair.req,
    pair.res,
    ['', 'conversations', childChat.id, 'next-model'],
    childChat.id,
    store.get(childChat.id),
    ctx as any,
  );
  assert.equal(handled, true);
  assert.equal(pair.status(), 200);
  assert.equal(store.get(childChat.id).model, 'gemini-4-neon');

  // Resuming via owner decision clears failureKind / hadExternalToolCalls / failureDetail
  mail.resume(wA.id, 'Continue on Gemini 4 Neon without repeating completed reads');
  const resumedA = mail.get(wA.id);
  assert.equal(resumedA.status, 'queued');
  assert.equal(resumedA.failureKind, undefined);
  assert.equal(resumedA.hadExternalToolCalls, undefined);
  assert.equal(resumedA.failureDetail, undefined);
  mail.cancel(wA.id, {reason: 'cleanup'});

  // Scenario B: Clean inline third-party quota with ZERO external tools -> hadExternalToolCalls === false
  const runB = submitIncoming('tpq-clean-' + randomUUID());
  const turnB = 'gemini-' + runB.msgId;
  store.patchMessage(runB.msgId, {status: 'sending'});
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: turnB}});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: turnB,
    item: {
      type: 'agentMessage',
      id: turnB + '-assistant',
      phase: 'final_answer',
      text: '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 1h10m0s.',
    },
  });
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    inputId: runB.msgId,
    turn: {id: turnB, status: 'completed'},
  });
  await new Promise((r) => setTimeout(r, 40));

  const wB = mail.get(runB.work.id);
  assert.equal(wB.status, 'uncertain');
  assert.equal(wB.failureKind, 'thirdPartyQuota');
  assert.equal(wB.hadExternalToolCalls, false);
  assert.equal(wB.failureDetail?.resetIn, '1h10m0s');
  assert.match(wB.reason, /before external commands ran/i);
  mail.cancel(wB.id, {reason: 'cleanup'});

  // Scenario C: Inline INVALID_ARGUMENT (code 400) on incoming work -> failureKind === 'geminiApiError'
  const runC = submitIncoming('gemini-api-' + randomUUID());
  const turnC = 'gemini-' + runC.msgId;
  store.patchMessage(runC.msgId, {status: 'sending'});
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: turnC}});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: turnC,
    item: {
      type: 'agentMessage',
      id: turnC + '-assistant',
      phase: 'final_answer',
      text: '\u26a0 INVALID_ARGUMENT (code 400): Request contains an invalid argument.',
    },
  });
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    inputId: runC.msgId,
    turn: {id: turnC, status: 'completed'},
  });
  await new Promise((r) => setTimeout(r, 40));

  const wC = mail.get(runC.work.id);
  assert.equal(wC.status, 'uncertain');
  assert.equal(wC.failureKind, 'geminiApiError');
  assert.equal(wC.hadExternalToolCalls, false);
  assert.equal(wC.failureDetail?.code, 'INVALID_ARGUMENT');
  assert.equal(wC.failureDetail?.summary, 'INVALID_ARGUMENT (HTTP 400)');
  mail.cancel(wC.id, {reason: 'cleanup'});

  // Scenario D: Accepted report_work ALWAYS wins over trailing inline warning
  const runD = submitIncoming('report-wins-' + randomUUID());
  const turnD = 'gemini-' + runD.msgId;
  store.patchMessage(runD.msgId, {status: 'sending'});
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: turnD}});
  mail.report(childChat.id, {status: 'completed', summary: 'Audit APPROVED'});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: turnD,
    item: {
      type: 'agentMessage',
      id: turnD + '-assistant',
      phase: 'final_answer',
      text: '\u26a0 5-hour third-party usage limit reached. Resets in 2h.',
    },
  });
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    inputId: runD.msgId,
    turn: {id: turnD, status: 'completed'},
  });
  await new Promise((r) => setTimeout(r, 40));

  const wD = mail.get(runD.work.id);
  assert.equal(wD.status, 'completed');
  assert.equal(wD.failureKind, undefined);
  assert.equal(wD.failureDetail, undefined);
});

test('Gemini RPC failed turn with third-party quota does NOT block shared .gemini profile quota', async (t) => {
  const {dir, cleanup} = makeTmpDir(t);
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  mail.sync([
    {
      entityId: randomUUID(),
      project: 'DemoProj',
      entity: 'Opus-Owner',
      title: 'Opus-Owner',
      charter: '',
      cwd: dir,
      engine: 'gemini',
      profile: '.gemini',
      model: 'claude-opus-5-5',
      effort: 'high',
      pool: ['.gemini'],
      autoContinue: false,
      bootstrap: '',
      aliases: [],
    } as any,
  ]);
  const sessionId = 'gemini-owner-sess-' + randomUUID();
  const chat = store.create({
    title: 'Opus-Owner',
    project: 'DemoProj',
    entity: 'Opus-Owner',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'claude-opus-5-5',
    nativeId: sessionId,
    status: 'running',
  });
  const ctx = createTestManagerContext({
    cfg: {work: dir, userRoot: dir, projects: [], testMode: true, runtime: dir} as any,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    patch: (cid, p) => store.update(cid, p),
    notify: () => {},
    event: (cid, type, title, body) => store.event(cid, type, title, body),
    body: async (req: any) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(String(ch)));
      const raw = Buffer.concat(chunks).toString('utf8');
      return raw ? JSON.parse(raw) : {};
    },
  });
  const turnEngine = createTurnEngine(ctx as any);

  const mid = 'owner-msg-' + randomUUID();
  const tid = 'gemini-' + mid;
  store.enqueue(chat.id, mid, 'Analyze patch', []);
  store.patchMessage(mid, {status: 'accepted', nativeTurnId: tid});
  tasks.bind(chat.id, mid);

  turnEngine.onEvent(chat.id, 'turn/completed', {
    threadId: sessionId,
    inputId: mid,
    turn: {
      id: tid,
      status: 'failed',
      error: {
        message: 'transport error (ResourceExhausted, HTTP 429): 5-hour third-party usage limit reached. Resets in 3h10m0s.',
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));

  const after = store.get(chat.id);
  assert.equal(after.status, 'waiting_owner');
  assert.equal(after.retryAt, null);
  assert.match(after.error || '', /third-party model usage limit \(resets in 3h10m0s\)/i);
  assert.notEqual(store.profileState('.gemini')?.reason, 'quota');
});

test('Owner task inline third-party quota projects task_wait_third_party_quota with reset details', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  mail.sync([
    {
      entityId: randomUUID(),
      project: 'DemoProj',
      entity: 'Worker',
      title: 'Worker',
      charter: '',
      cwd: '.',
      engine: 'gemini',
      profile: '.gemini',
      model: 'claude-opus-5-5',
      effort: 'high',
      pool: ['.gemini'],
      autoContinue: false,
      bootstrap: '',
      aliases: [],
    } as any,
  ]);
  const chat = store.create({
    engine: 'gemini',
    profile: '.gemini',
    cwd: '.',
    project: 'DemoProj',
    title: 'Worker',
    entity: 'Worker',
    status: 'running',
  });
  const ownerInputId = 'owner-' + randomUUID().slice(0, 8);
  store.enqueue(chat.id, ownerInputId, 'Review build', []);
  store.patchMessage(ownerInputId, {status: 'accepted', nativeTurnId: 'turn-1', continuationMode: 'continue'});
  const bound = tasks.bind(chat.id, ownerInputId, {continuationMode: 'continue'})!;
  store.patchMessage(ownerInputId, {status: 'completed', completionPending: false});
  store.update(chat.id, {status: 'completed'});
  tasks.finished(chat.id, ownerInputId, 'completed');

  const apiError = detectGeminiApiErrorText(
    '\u26a0 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h56m0s.',
  )!;
  const fixedNow = Date.UTC(2026, 11, 20, 2, 48, 50);
  tasks.disposition.final(chat.id, ownerInputId, 'turn-1', {geminiApiError: apiError, now: fixedNow});
  const wait = projectTaskWait(store.get(chat.id), mail.get(bound.id))!;
  assert.equal(wait.kind, 'missing_report');
  assert.equal(wait.label, 'Third-party model limit');
  assert.equal(wait.isApiError, true);
  assert.equal(wait.apiError?.code, 'THIRD_PARTY_QUOTA');
  assert.equal(wait.apiError?.kind, 'third_party_quota');
  assert.equal(wait.apiError?.resetIn, '3h56m0s');
  assert.equal(wait.apiError?.resetAt, fixedNow + (3 * 3600 + 56 * 60) * 1000);

  const view = projectLaneView(
    {
      identity: {conversationId: chat.id, engine: 'gemini', profile: '.gemini', executionHostId: null, nativeSessionId: 's1'},
      execution: {kind: 'local', state: 'idle', activity: {phase: 'idle', reason: ''}},
      policy: {control: {state: 'idle', code: 'IDLE', title: '', reason: '', autoContinue: false}, blockers: []},
      attention: {ownerAction: 'none'},
    } as any,
    store.get(chat.id),
    undefined,
    {taskWait: wait},
  );
  assert.equal(view.labelCode, 'task_wait_third_party_quota');
  assert.equal(view.label, 'Third-party model limit');
});

test('UI ChatComposer and SessionStatus render thirdPartyQuota and geminiApiError banners cleanly across all 4 locales', async () => {
  const resetAt = Date.UTC(2026, 11, 20, 6, 44, 50);
  const quotaBlocking: BlockingIncomingWorkView = {
    id: 'work-tpq',
    status: 'uncertain',
    fromEntity: 'Worker-Dev',
    fromConversationId: 'conv-dev',
    parentWorkId: 'work-parent',
    parentStatus: 'waiting_children',
    parentOwned: false,
    reason: 'Interrupted by third-party model usage limit (resets in 3h56m0s).',
    updatedAt: 1000,
    key: 'k-tpq',
    root: 'r-tpq',
    reportStatus: '',
    reportMessageId: '',
    nextStep: '',
    failureKind: 'thirdPartyQuota',
    failureDetail: {
      code: 'THIRD_PARTY_QUOTA',
      summary: 'THIRD_PARTY_QUOTA (HTTP 429)',
      resetIn: '3h56m0s',
      resetAt,
    },
    hadExternalToolCalls: true,
    overrideActions: {canResume: true, canCancel: true, canCancelAndSend: true},
  };

  const baseComposerProps = {
    chatId: 'conv-opus',
    subscribeDraft: () => () => {},
    files: [],
    sendMode: 'now',
    uploading: false,
    sending: false,
    sendAllowed: false,
    hasCurrentSession: true,
    blockingIncomingWork: quotaBlocking,
    onOpenParentChat: () => {},
    onRotateSession: () => {},
    onResumeBlockingWork: () => {},
    onQuickRetryFailure: () => {},
    onCancelBlockingWork: () => {},
    onCancelAndSendBlockingWork: () => {},
    onEditDraft: () => {},
    onEditFiles: () => {},
    onUpload: () => {},
    onSendModeChange: () => {},
    onSend: () => {},
  };

  const emptyDraftHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatComposer, {...baseComposerProps, getDraft: () => ''}),
    ),
  );
  assert.ok(emptyDraftHtml.includes('data-blocking-failure-kind="thirdPartyQuota"'));
  assert.ok(emptyDraftHtml.includes('third-party model usage limit'));
  assert.ok(emptyDraftHtml.includes('3h56m0s'));
  assert.ok(emptyDraftHtml.includes('after work had already started'));
  assert.ok(emptyDraftHtml.includes('Retry assignment'));
  assert.ok(!emptyDraftHtml.includes('blocking-resume-input-hint'));

  const cleanQuotaHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatComposer, {
        ...baseComposerProps,
        blockingIncomingWork: {...quotaBlocking, hadExternalToolCalls: false},
        getDraft: () => '',
      }),
    ),
  );
  assert.ok(cleanQuotaHtml.includes('before any external commands ran'));

  const draftHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatComposer, {...baseComposerProps, getDraft: () => 'Switch model and continue'}),
    ),
  );
  assert.ok(draftHtml.includes('After check: resume assignment'));

  // geminiApiError shows New session + Retry assignment + error summary
  const apiErrBlocking: BlockingIncomingWorkView = {
    ...quotaBlocking,
    id: 'work-api',
    failureKind: 'geminiApiError',
    failureDetail: {code: 'INVALID_ARGUMENT', summary: 'INVALID_ARGUMENT (HTTP 400)'},
    hadExternalToolCalls: false,
  };
  const apiErrHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatComposer, {
        ...baseComposerProps,
        blockingIncomingWork: apiErrBlocking,
        getDraft: () => '',
      }),
    ),
  );
  assert.ok(apiErrHtml.includes('data-blocking-failure-kind="geminiApiError"'));
  assert.ok(apiErrHtml.includes('INVALID_ARGUMENT (HTTP 400)'));
  assert.ok(apiErrHtml.includes('New session'));
  assert.ok(apiErrHtml.includes('Retry assignment'));

  // SessionStatus top banner displays third-party quota hint and gemini API error hint
  const makeCurrentSession = (blocking: BlockingIncomingWorkView) => ({
    schemaVersion: 1,
    revision: 'rev-1',
    controlRevision: 'crev-1',
    observedAt: '2026-12-20T06:00:00.000Z',
    identity: {
      scope: 'entity_lane',
      projectId: 'DemoProj',
      entityId: 'ent-opus',
      entityName: 'Worker-Opus',
      conversationId: 'conv-opus',
      runId: null,
      engine: 'gemini',
      profile: '.gemini',
      hostId: 'local',
      executionHostId: null,
      nativeSessionId: 's1',
    },
    execution: {kind: 'managed', state: 'idle', reason: ''},
    ownership: {mode: 'managed'},
    policy: {
      control: {state: 'held', code: 'RESULT_UNKNOWN', title: 'Needs check', reason: 'Check receipt.'},
      blockers: [{code: 'RESULT_UNKNOWN', title: 'Needs check', reason: 'Check receipt.', targetId: blocking.id}],
      task: {items: []},
    },
    attention: {ownerAction: 'none'},
    capabilities: {
      history: {status: 'supported', allowed: true, reason: ''},
      send: {status: 'supported', allowed: false, reason: 'Blocked'},
      steer: {status: 'unsupported', allowed: false, reason: ''},
      interrupt: {status: 'supported', allowed: false, reason: ''},
      pauseQueue: {status: 'supported', allowed: true, reason: ''},
      resume: {status: 'supported', allowed: false, reason: ''},
      transfer: {status: 'unsupported', allowed: false, reason: ''},
    },
    laneView: {
      version: 1,
      runState: 'needs_check',
      paused: false,
      pauseScope: null,
      externalTerminal: false,
      historical: false,
      mode: 'step',
      labelCode: 'needs_check',
      label: 'Needs check',
      pillLabel: 'Needs check',
      reason: 'Check receipt.',
      stopping: false,
      blockers: [{code: 'RESULT_UNKNOWN', title: 'Needs check', reason: 'Check receipt.', targetId: blocking.id}],
      blockingIncomingWork: blocking,
      ownerRequired: false,
      canSwitchEngine: false,
    },
  });

  const statusHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SessionStatus, {
        chat: {
          id: 'conv-opus',
          project: 'DemoProj',
          entity: 'Worker-Opus',
          entityId: 'ent-opus',
          title: 'Worker-Opus',
          engine: 'gemini',
          profile: '.gemini',
          status: 'completed',
          currentSession: makeCurrentSession(quotaBlocking),
        },
        api: async () => ({}),
        post: async () => ({}),
        onResume: () => {},
        onQuestion: () => {},
        onTasks: () => {},
        onStop: () => {},
        onChanged: () => {},
      }),
    ),
  );
  assert.ok(statusHtml.includes('data-testid="third-party-quota-status-hint"'));
  assert.ok(statusHtml.includes('3h56m0s'));

  const statusApiHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SessionStatus, {
        chat: {
          id: 'conv-opus',
          project: 'DemoProj',
          entity: 'Worker-Opus',
          entityId: 'ent-opus',
          title: 'Worker-Opus',
          engine: 'gemini',
          profile: '.gemini',
          status: 'completed',
          currentSession: makeCurrentSession(apiErrBlocking),
        },
        api: async () => ({}),
        post: async () => ({}),
        onResume: () => {},
        onQuestion: () => {},
        onTasks: () => {},
        onStop: () => {},
        onChanged: () => {},
      }),
    ),
  );
  assert.ok(statusApiHtml.includes('data-testid="gemini-api-error-status-hint"'));
  assert.ok(statusApiHtml.includes('INVALID_ARGUMENT (HTTP 400)'));

  // Status banner key updates when failureDetail changes while remaining locale-independent
  const curA = makeCurrentSession(quotaBlocking);
  const curB = makeCurrentSession({
    ...quotaBlocking,
    failureDetail: {...quotaBlocking.failureDetail!, resetIn: '1h0m0s'},
  });
  const baseChat = {
    id: 'conv-opus',
    project: 'DemoProj',
    entity: 'Worker-Opus',
    entityId: 'ent-opus',
    status: 'completed',
  };
  const enBanner = describeStatusBanner(baseChat, curA, 'en');
  const ruBanner = describeStatusBanner(baseChat, curA, 'ru');
  const changedBanner = describeStatusBanner(baseChat, curB, 'en');
  assert.equal(enBanner.key, ruBanner.key);
  assert.notEqual(enBanner.key, changedBanner.key);

  // Verify all 4 client locales render new composer/sessionStatus keys cleanly without raw placeholders or Arabic-Indic digits
  for (const locale of ['en', 'ru', 'ar', 'zh-CN'] as const) {
    const bundle = await defaultCatalogLoader.load(locale);
    const {t} = createTranslator(locale, bundle);
    const rendered = [
      t('composer.blockingThirdPartyQuota', {from: ' (Worker-Dev)', reset: t('composer.resetInSuffix', {resetIn: '3h56m0s'})}),
      t('composer.blockingThirdPartyQuotaClean', {from: '', reset: t('composer.resetInWithTimeSuffix', {resetIn: '3h56m0s', time: '06:44'})}),
      t('composer.blockingThirdPartyQuotaRetryTitle'),
      t('composer.blockingGeminiApiError', {from: '', detail: t('composer.errorDetailSuffix', {detail: 'INVALID_ARGUMENT (HTTP 400)'})}),
      t('composer.blockingGeminiApiErrorClean', {from: '', detail: ''}),
      t('composer.blockingGeminiApiErrorRetryTitle'),
      t('sessionStatus.thirdPartyQuotaHint'),
      t('sessionStatus.thirdPartyQuotaResetHint', {reset: '3h56m0s'}),
      t('sessionStatus.geminiApiErrorHint', {summary: 'INVALID_ARGUMENT (HTTP 400)'}),
      t('sessionStatus.geminiApiErrorHintNoSummary'),
    ];
    for (const s of rendered) {
      assert.ok(s.length > 0, `${locale} rendered empty string`);
      assert.doesNotMatch(s, /[{}]/, `${locale} leaked placeholder in: ${s}`);
      if (locale === 'ar') {
        assert.doesNotMatch(s, /[\u0660-\u0669\u06f0-\u06f9]/u, `Arabic locale used non-Western digits in: ${s}`);
      }
    }
  }
});
