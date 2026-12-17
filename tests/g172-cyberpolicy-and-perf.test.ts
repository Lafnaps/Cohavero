import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {NetworkRecovery} from '../src/network-recovery.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {createParentWakeAdmission} from '../src/manager-dispatch-loop.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerChatSettingsRoute} from '../src/manager-chat-settings-routes.ts';
import {createAccountOps} from '../src/manager-account-ops.ts';
import {chatHistory} from '../src/chat-history.ts';
import {GeminiCliCatalogReader} from '../src/gemini-cli-catalog.ts';
import {executeRotateSession} from '../src/session-rotate.ts';
import {continuationWait, resultHandlingWait} from '../src/continuation-wait.ts';
import {laneResumeBlocker} from '../src/incoming-admission.ts';
import {isCyberPolicyIncomingWork} from '../src/workflow/cyber-policy.ts';
import {CommandRejectedError} from '../src/command-errors.ts';
import {collapsedSystemPreview, SystemMessage} from '../ui/system-message.tsx';
import {ChatComposer} from '../ui/chat-composer.tsx';
import {SessionStatus} from '../ui/session-status.tsx';
import {I18nProvider} from '../ui/i18n/index.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {BlockingIncomingWorkView} from '../src/lane-view.ts';

function makeTmpDir(t: {after: (fn: () => void) => void}, prefix = 'g172-'): {dir: string; cleanup: (fn: () => void) => void} {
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
  return {dir, cleanup: (fn) => fns.push(fn)};
}

function fakeHttpPair(
  method: string,
  urlPath: string,
  opts: {ifNoneMatch?: string; body?: unknown} = {},
) {
  const headers: Record<string, string> = {
    'accept-encoding': 'identity',
    ...(opts.ifNoneMatch ? {'if-none-match': opts.ifNoneMatch} : {}),
  };
  let statusCode = 0;
  const resHeaders: Record<string, string | number> = {};
  const chunks: Buffer[] = [];
  const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : '';
  const req: any = {
    method,
    url: urlPath,
    headers,
    async *[Symbol.asyncIterator]() {
      if (rawBody) yield Buffer.from(rawBody, 'utf8');
    },
  };
  const res: any = {
    req,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader(k: string, v: string | number) {
      resHeaders[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return resHeaders[k.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string | number>) {
      statusCode = code;
      this.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
      }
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
    url: new URL(`http://127.0.0.1:47831${urlPath}`),
    status: () => statusCode,
    etag: () => String(resHeaders['etag'] || ''),
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
}

test('G172-A1: unblockWaitingParents sends only newly completed colleague delta (no O(N^2) snowball)', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const project = 'DeltaWake-' + randomUUID();
  const specs = ['Parent', 'Child'].map((entity) => ({project, entity, charter: entity + '.md', cwd: '.'})) as any;
  mail.sync(specs);
  const root = mail.resolve(project + '/Parent');
  const worker = mail.resolve(project + '/Child');
  const parentChat = store.create({
    engine: 'gemini',
    profile: '.gemini',
    cwd: '.',
    project,
    entity: 'Parent',
    nativeId: 'parent-native',
    autoContinue: true,
  });
  const childChat = store.create({
    engine: 'codex',
    profile: '.codex',
    cwd: '.',
    project,
    entity: 'Child',
    nativeId: 'child-native',
  });

  const ownerMid = 'owner-' + randomUUID();
  const ownerText = 'Coordinate 3 sequential audits';
  store.enqueue(parentChat.id, ownerMid, ownerText, []);
  store.patchMessage(ownerMid, {status: 'accepted', nativeTurnId: 'parent-turn-0'});
  const parentTask = tasks.bind(parentChat.id, ownerMid)!;

  const lanes = new LaneRuntime();
  const wakeCtx = createTestManagerContext({
    cfg: {manualMode: true, automaticIntervention: false, dispatcherEnabled: false} as any,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    dispatcher,
    lanes,
    networkRecovery: new NetworkRecovery(),
    laneStopDecision: (_c: any, explicit?: boolean) => (explicit ? null : {code: 'OWNER_LANE_STOP'}),
  });
  mail.setParentWakeAdmission(createParentWakeAdmission(wakeCtx));

  const settle = (chatId: string, inputId: string, turnId: string) => {
    const actual = store.get(chatId);
    store.patchMessage(inputId, {status: 'completed', completionPending: false});
    store.update(chatId, {
      status: 'completed',
      error: null,
      executionBinding: {
        engine: actual.engine,
        profile: actual.profile,
        nativeSessionId: actual.nativeId!,
        executionHostId: null,
      },
      currentExecution: {
        version: 1,
        conversationId: chatId,
        inputId,
        turnId,
        nativeSessionId: actual.nativeId!,
        phase: 'finished',
        startStatus: 'known',
        startedAt: '2026-12-17T08:00:00.000Z',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
  };

  let currentParentInputId = ownerMid;
  let currentParentTurnId = 'parent-turn-0';
  const childMarkers = ['UNIQUE_CHILD_RESULT_ONE', 'UNIQUE_CHILD_RESULT_TWO', 'UNIQUE_CHILD_RESULT_THREE'];
  const wakeMessages: Array<{id: string; text: string}> = [];

  for (let i = 0; i < childMarkers.length; i++) {
    const marker = childMarkers[i];
    const child = mail.submit(root.id, {
      to: worker.id,
      key: `round-${i}-${randomUUID()}`,
      parent: parentTask.id,
      text: `Audit round ${i + 1}`,
    }).work;
    const peerStopRev = stopRevision(
      new OwnerStopStore(store).snapshot(childChat, {laneControl: 'open', projectControl: 'open'}),
    )!;
    const childMid = mail.attachAutoDispatch(child.id, childChat.id, () => {}, {
      ownerConversationId: parentChat.id,
      ownerInputId: ownerMid,
      ownerTaskId: parentTask.id,
      expectedStopRevision: peerStopRev,
      policyUpdatedAt: 1,
      autoDispatchSince: autoMeta.since,
      cutoffWorkRowId: autoMeta.cutoffWorkRowId,
    })!;
    const childTurnId = `child-turn-${i}`;
    store.patchMessage(childMid, {status: 'accepted', nativeTurnId: childTurnId});
    mail.started(store.message(childMid)!);
    store.update(childChat.id, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: childChat.id,
        inputId: childMid,
        turnId: childTurnId,
        nativeSessionId: 'child-native',
        phase: 'running',
        startStatus: 'known',
        startedAt: '2026-12-17T08:00:00.000Z',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });

    // Parent enters waiting_children on its current turn
    tasks.report(parentChat.id, {status: 'waiting_children', summary: `Waiting on round ${i + 1}`});
    settle(parentChat.id, currentParentInputId, currentParentTurnId);
    tasks.finished(parentChat.id, currentParentInputId, 'completed');

    // Child completes with distinct payload
    mail.report(childChat.id, {status: 'completed', summary: `${marker} ${'x'.repeat(2000)}`});
    settle(childChat.id, childMid, childTurnId);
    mail.finished(store.message(childMid)!, 'completed');
    mail.unblockParents();

    const queuedWake = store
      .messages(parentChat.id)
      .find((m) => m.id.startsWith('children-') && m.status === 'queued');
    assert.ok(queuedWake, `round ${i + 1} must enqueue a children-* wake message`);
    wakeMessages.push({id: queuedWake.id, text: queuedWake.text});

    // Verify parent wake admission accepts the delta-bound queued wake
    assert.ok(
      mail.parentWake(mail.get(parentTask.id), queuedWake),
      `round ${i + 1} queued delta wake must pass manualParentWake validation`,
    );

    // Simulate parent executing the wake turn so next round advances
    const nextParentTurnId = `parent-turn-${i + 1}`;
    store.patchMessage(queuedWake.id, {status: 'accepted', nativeTurnId: nextParentTurnId});
    tasks.bind(parentChat.id, queuedWake.id);
    currentParentInputId = queuedWake.id;
    currentParentTurnId = nextParentTurnId;
  }

  assert.equal(wakeMessages.length, 3);
  assert.ok(wakeMessages[0].text.includes('UNIQUE_CHILD_RESULT_ONE'));
  assert.ok(wakeMessages[1].text.includes('UNIQUE_CHILD_RESULT_TWO'));
  assert.ok(!wakeMessages[1].text.includes('UNIQUE_CHILD_RESULT_ONE'), 'wake #2 must NOT repeat child #1');
  assert.ok(wakeMessages[2].text.includes('UNIQUE_CHILD_RESULT_THREE'));
  assert.ok(!wakeMessages[2].text.includes('UNIQUE_CHILD_RESULT_ONE'), 'wake #3 must NOT repeat child #1');
  assert.ok(!wakeMessages[2].text.includes('UNIQUE_CHILD_RESULT_TWO'), 'wake #3 must NOT repeat child #2');
  assert.ok(
    wakeMessages[2].text.length < wakeMessages[0].text.length + 200,
    'wake payload size must remain O(1) instead of growing linearly with prior children',
  );
});

test('G172-A2: collapsedSystemPreview caps huge system messages and collapsed SystemMessage keeps full payload out of DOM', () => {
  const shortText = 'Short line 1\nShort line 2';
  const shortRes = collapsedSystemPreview(shortText);
  assert.equal(shortRes.truncated, false);
  assert.equal(shortRes.preview, shortText);

  const hugeTail = 'TAIL_MUST_NOT_APPEAR_WHEN_COLLAPSED';
  const hugeText = Array.from({length: 400}, (_, i) => `Line ${i + 1}: ${'A'.repeat(350)}`).join('\n') + '\n' + hugeTail;
  const hugeRes = collapsedSystemPreview(hugeText);
  assert.equal(hugeRes.truncated, true);
  assert.ok(hugeRes.preview.length <= 601, `preview length ${hugeRes.preview.length} must be <= 601`);
  assert.ok(hugeRes.preview.split('\n').length <= 6, 'preview lines must be <= 6');
  assert.ok(!hugeRes.preview.includes(hugeTail));

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SystemMessage, {
        source: 'chat',
        messageId: 'children-huge-1',
        text: hugeText,
        children: React.createElement('p', null, hugeText),
      }),
    ),
  );
  assert.ok(!html.includes(hugeTail), 'collapsed SSR markup must not embed full 140KB system payload');
  assert.ok(html.includes('system-message-toggle'), 'collapsed huge message must show Expand toggle immediately');
  assert.ok(html.length < 4000, `collapsed markup should stay compact (got ${html.length} bytes)`);
});

test('G172-A3: GET ?view=chat semanticEtag strips volatile resultHandlingWait/continuationWait sampledAt for HTTP 304', async (t) => {
  const {dir, cleanup} = makeTmpDir(t, 'g172-etag-');
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const c = store.create({
    title: 'Worker-Dev',
    project: 'DemoProject',
    entity: 'Worker-Dev',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    nativeId: 'native-worker-dev',
  });
  const msg1 = 'msg-' + randomUUID();
  store.enqueue(c.id, msg1, 'Work on feature', []);
  store.patchMessage(msg1, {status: 'completed', completionPending: false, nativeTurnId: 't-1'});
  store.update(c.id, {status: 'waiting_children'});

  let sampleTick = 0;
  let overdue = false;
  const cfg: any = {
    work: dir,
    projects: [],
    testMode: true,
    runtime: dir,
  };
  const ctx = createTestManagerContext({
    managerEpoch: 'epoch-g172-etag',
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    chatDelta: {page: (_id: string, _w: any, msgs: any[]) => ({messages: msgs, delta: false, version: 'v1'})} as any,
    publicActivity: () => {
      sampleTick++;
      return {
        attention: {revision: `att-${sampleTick}`, ownerAction: 'none', waitKind: 'children'},
        activity: {
          version: 1,
          conversationId: c.id,
          revision: `rev-${sampleTick}`,
          status: 'waiting_children',
          resultHandlingWait: {
            taskId: 't-1',
            inputId: msg1,
            turnId: 't-1',
            sampledAt: `2026-12-17T09:00:0${sampleTick}.000Z`,
            phase: 'after_start',
            handling: 'unknown',
            reportObserved: false,
            reason: 'unverified',
            age: {source: 'result_receipt', since: '2026-12-17T08:55:00.000Z', elapsedMs: 300_000 + sampleTick * 1000},
          },
          queue: [
            {
              source: 'message',
              id: 'q-1',
              inputId: 'q-1',
              workId: null,
              answersOwnerWait: false,
              deliveryMode: 'after_step',
              eligibility: 'unverified',
              blockedBy: null,
              continuationWait: {
                inputId: 'q-1',
                taskId: 't-1',
                sampledAt: `2026-12-17T09:00:0${sampleTick}.500Z`,
                noticeAfterMs: 120000,
                state: 'known',
                priorInputId: msg1,
                priorTurnId: 't-1',
                queuedAt: '2026-12-17T08:59:00.000Z',
                ageMs: 60_000 + sampleTick * 1000,
                overdue,
              },
            },
          ],
        },
      };
    },
  });
  ctx.sessions = createSessionProjector(ctx as any);

  const req1 = fakeHttpPair('GET', `/api/conversations/${c.id}?view=chat`);
  const handled1 = await handleConversationReadRoute(
    req1.req,
    req1.res,
    req1.url,
    ['api', 'conversations', c.id],
    store.get(c.id),
    ctx as any,
  );
  assert.equal(handled1, true);
  assert.equal(req1.status(), 200);
  const etag1 = req1.etag();
  assert.ok(etag1.startsWith('W/"'));

  // Poll again with newer sampledAt, elapsedMs, ageMs & revision -> MUST return 304 Not Modified!
  const req2 = fakeHttpPair('GET', `/api/conversations/${c.id}?view=chat`, {ifNoneMatch: etag1});
  await handleConversationReadRoute(
    req2.req,
    req2.res,
    req2.url,
    ['api', 'conversations', c.id],
    store.get(c.id),
    ctx as any,
  );
  assert.equal(req2.status(), 304, 'volatile sampledAt/elapsedMs/ageMs ticks must not break HTTP 304 on ?view=chat');

  // Semantic flip (continuationWait.overdue false -> true) MUST bust ETag!
  overdue = true;
  const reqOverdue = fakeHttpPair('GET', `/api/conversations/${c.id}?view=chat`, {ifNoneMatch: etag1});
  await handleConversationReadRoute(
    reqOverdue.req,
    reqOverdue.res,
    reqOverdue.url,
    ['api', 'conversations', c.id],
    store.get(c.id),
    ctx as any,
  );
  assert.equal(reqOverdue.status(), 200, 'overdue flip must immediately bust ETag');
  const etagOverdue = reqOverdue.etag();
  assert.notEqual(etagOverdue, etag1);

  // Real change (new message) -> MUST bust ETag and return 200!
  store.enqueue(c.id, 'msg-' + randomUUID(), 'Real update', []);
  const req3 = fakeHttpPair('GET', `/api/conversations/${c.id}?view=chat`, {ifNoneMatch: etagOverdue});
  await handleConversationReadRoute(
    req3.req,
    req3.res,
    req3.url,
    ['api', 'conversations', c.id],
    store.get(c.id),
    ctx as any,
  );
  assert.equal(req3.status(), 200);
  assert.notEqual(req3.etag(), etagOverdue);
});

test('G172-A4: chatHistory progress cache hits on unchanged JSONL, isolates returned arrays, and invalidates on append', async (t) => {
  const {dir} = makeTmpDir(t, 'g172-hist-');
  const sessionId = randomUUID();
  const sessDir = path.join(dir, '.codex', 'sessions', '2026', '12', '17');
  fs.mkdirSync(sessDir, {recursive: true});
  const jsonlPath = path.join(sessDir, `rollout-2026-12-17T08-00-00-${sessionId}.jsonl`);
  const line = (obj: unknown) => JSON.stringify(obj) + '\n';
  fs.writeFileSync(
    jsonlPath,
    line({type: 'session_meta', timestamp: '2026-12-17T08:00:00.000Z', payload: {id: sessionId, cwd: dir}}) +
      line({
        type: 'response_item',
        timestamp: '2026-12-17T08:00:02.000Z',
        payload: {
          type: 'message',
          id: 'item-1',
          role: 'assistant',
          phase: 'commentary',
          content: [{type: 'output_text', text: 'First progress step'}],
        },
      }),
    'utf8',
  );

  const cfg: any = {userRoot: dir};
  const conv: any = {
    id: 'conv-hist-1',
    engine: 'codex',
    profile: '.codex',
    nativeId: sessionId,
    nativePath: jsonlPath,
    createdAt: '2026-12-17T07:59:00.000Z',
  };

  const first = await chatHistory(cfg, conv, '', 16 * 1024 * 1024, 'progress');
  assert.ok(first.messages.some((m: any) => m.text.includes('First progress step')));
  const initialCount = first.messages.length;
  const origFirstText = first.messages[0].text;
  const origOrder0 = Array.isArray((first.messages[0] as any).order) ? (first.messages[0] as any).order[0] : undefined;

  // Mutate returned array AND nested message fields (G172-R1-07) to confirm deep isolation
  first.messages[0].text = 'MUTATED_TEXT';
  if (Array.isArray((first.messages[0] as any).order)) (first.messages[0] as any).order[0] = 999999;
  first.messages.push({id: 'poison', role: 'assistant', text: 'POISONED', createdAt: ''});

  const second = await chatHistory(cfg, conv, '', 16 * 1024 * 1024, 'progress');
  assert.equal(second.messages.length, initialCount, 'cached progress page must not be poisoned by caller mutation');
  assert.equal(second.messages[0].text, origFirstText, 'nested message.text mutation must not poison cache');
  if (origOrder0 !== undefined) {
    assert.equal((second.messages[0] as any).order[0], origOrder0, 'nested order[] mutation must not poison cache');
  }
  assert.ok(!second.messages.some((m: any) => m.text === 'POISONED'));

  // Append a new line -> stat size changes -> cache MUST invalidate immediately
  fs.appendFileSync(
    jsonlPath,
    line({
      type: 'response_item',
      timestamp: '2026-12-17T08:00:05.000Z',
      payload: {
        type: 'message',
        id: 'item-2',
        role: 'assistant',
        phase: 'commentary',
        content: [{type: 'output_text', text: 'Second appended step'}],
      },
    }),
    'utf8',
  );

  const third = await chatHistory(cfg, conv, '', 16 * 1024 * 1024, 'progress');
  assert.ok(third.messages.some((m: any) => m.text.includes('Second appended step')), 'cache must bust on JSONL append');
});

test('G172-A5: GeminiCliCatalogReader defaults to 20-minute TTL and turn engine ignores skills/changed + thread/readState/changed noise', () => {
  const catalog = new GeminiCliCatalogReader({} as any);
  assert.equal((catalog as any).ttl, 1_200_000, 'default GeminiCliCatalogReader TTL should be 20 minutes (1200000 ms)');

  const store = new Store(':memory:');
  try {
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);
    const c = store.create({
      title: 'Worker-Codex',
      project: 'DemoProject',
      entity: 'Worker-Codex',
      cwd: '.',
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6.3-astra',
      effort: 'xhigh',
      nativeId: 'thread-noise',
    });
    const events: Array<{type: string; title: string}> = [];
    const ctx = createTestManagerContext({
      store,
      workspaceMail: mail,
      ownerTasks: tasks,
      event: (_id, type, title) => events.push({type, title}),
      patch: (id, p) => store.update(id, p),
    });
    const engine = createTurnEngine(ctx as any);
    engine.onEvent(c.id, 'skills/changed', {});
    engine.onEvent(c.id, 'thread/readState/changed', {unread: false});
    assert.equal(events.length, 0, 'skills/changed and thread/readState/changed must not spam events');
  } finally {
    store.close();
  }
});

test('G172-B1/B2/B3: cyberPolicy work stays uncertain (no auto-replay), unlocks same-profile POST /model, preserves waiting_owner on rotate, and stays strict for non-cyberPolicy', async (t) => {
  const {dir, cleanup} = makeTmpDir(t, 'g172-cyber-');
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const project = 'DemoProject';
  const specs = ['Worker-Dev', 'Worker-Codex'].map((entity) => ({project, entity, charter: path.join(dir, entity + '.md'), cwd: dir})) as any;
  mail.sync(specs);
  const devEnt = mail.resolve(project + '/Worker-Dev');
  const codexEnt = mail.resolve(project + '/Worker-Codex');

  const sessionId = randomUUID();
  const sessDir = path.join(dir, '.codex', 'sessions', '2026', '12', '17');
  fs.mkdirSync(sessDir, {recursive: true});
  const nativeFile = path.join(sessDir, `rollout-2026-12-17T09-00-00-${sessionId}.jsonl`);
  fs.writeFileSync(
    nativeFile,
    JSON.stringify({type: 'session_meta', timestamp: '2026-12-17T09:00:00.000Z', payload: {id: sessionId, cwd: dir}}) + '\n',
    'utf8',
  );

  const parentChat = store.create({
    title: 'Worker-Dev',
    project,
    entity: 'Worker-Dev',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    nativeId: 'dev-native',
  });
  const childChat = store.create({
    title: 'Worker-Codex',
    project,
    entity: 'Worker-Codex',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
    nativeId: sessionId,
    nativePath: nativeFile,
  });

  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const devOwnerId = 'owner-' + randomUUID();
  store.enqueue(parentChat.id, devOwnerId, 'Audit Round 11', []);
  store.patchMessage(devOwnerId, {status: 'completed', completionPending: false, nativeTurnId: 'dev-t-1'});
  const parentWork = tasks.bind(parentChat.id, devOwnerId)!;
  const incoming = mail.submit(devEnt.id, {
    to: codexEnt.id,
    key: 'r11-' + randomUUID(),
    parent: parentWork.id,
    text: 'Audit WebSocket connect token',
  }).work;
  const childStopRev = stopRevision(
    new OwnerStopStore(store).snapshot(childChat, {laneControl: 'open', projectControl: 'open'}),
  )!;
  const workMsgId = mail.attachAutoDispatch(incoming.id, childChat.id, () => {}, {
    ownerConversationId: parentChat.id,
    ownerInputId: devOwnerId,
    ownerTaskId: parentWork.id,
    expectedStopRevision: childStopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  store.patchMessage(workMsgId, {status: 'accepted', nativeTurnId: 'turn-cyber-1'});
  mail.started(store.message(workMsgId)!);
  store.update(childChat.id, {
    status: 'running',
    currentExecution: {
      version: 1,
      conversationId: childChat.id,
      inputId: workMsgId,
      turnId: 'turn-cyber-1',
      nativeSessionId: sessionId,
      phase: 'running',
      startStatus: 'known',
      startedAt: '2026-12-17T09:20:15.000Z',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });

  // Trigger real turn-engine cyberPolicy failure with 0 external tool calls
  const lanes = new LaneRuntime();
  const cfg: any = {
    work: dir,
    userRoot: dir,
    databasePath: path.join(dir, 'store.sqlite'),
    projects: [],
    testMode: true,
    runtime: dir,
    profiles: [
      {id: '.codex', engine: 'codex', model: 'gpt-6.3-astra', hasLogin: true},
      {id: '.codex-alt', engine: 'codex', model: 'gpt-6.3-astra', hasLogin: true},
    ],
  };
  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    lanes,
    allEntities: () => specs,
    allProfiles: () => cfg.profiles,
    patch: (cid, p) => store.update(cid, p),
    notify: () => {},
    event: (cid, type, title, body) => store.event(cid, type, title, body),
  });
  ctx.sessions = createSessionProjector(ctx as any);
  ctx.accountOps = createAccountOps(ctx as any);

  const turnEngine = createTurnEngine(ctx as any);
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-cyber-1'}});
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    turn: {
      id: 'turn-cyber-1',
      status: 'failed',
      error: {
        codexErrorInfo: 'cyberPolicy',
        message: 'This content was flagged for possible cybersecurity risk.',
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));

  const wAfter = mail.get(incoming.id);
  const cAfter = store.get(childChat.id);
  assert.equal(wAfter.status, 'uncertain', 'cyberPolicy failure must remain uncertain (no auto-replay)');
  assert.equal(wAfter.failureKind, 'cyberPolicy');
  assert.equal(wAfter.hadExternalToolCalls, false, '0 external tools were executed before cyberPolicy failure');
  assert.match(wAfter.reason, /cyberPolicy/);
  assert.equal(cAfter.status, 'waiting_owner');
  assert.match(cAfter.error || '', /cyberPolicy/);
  assert.equal(
    store.messages(parentChat.id).filter((m) => m.id.startsWith('children-')).length,
    0,
    'uncertain child must NEVER auto-wake parent',
  );

  // Projection exposes failureKind & hadExternalToolCalls AND SessionStatus renders cyberpolicy-status-hint
  const projected = await ctx.sessions.currentSessionForConversation(store.get(childChat.id), false, false);
  assert.equal(projected.laneView?.blockingIncomingWork?.failureKind, 'cyberPolicy');
  assert.equal(projected.laneView?.blockingIncomingWork?.hadExternalToolCalls, false);
  const liveStatusHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SessionStatus, {
        chat: {...store.get(childChat.id), currentSession: projected},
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
  assert.ok(liveStatusHtml.includes('cyberpolicy-status-hint'), 'SessionStatus must show cyberPolicy hint on projected session');
  assert.ok(liveStatusHtml.includes('OpenAI cyberPolicy filter triggered'));

  // B2-a: Same-profile no-resume POST /model SUCCEEDS and preserves waiting_owner + error!
  const prevExec = store.get(childChat.id).currentExecution;
  const okModelReq = fakeHttpPair('POST', `/api/conversations/${childChat.id}/model`, {
    body: {profile: '.codex', model: 'gpt-6.2-astra'},
  });
  // Inject profiles via cfg/catalog stub: handleChatSettingsRoute uses profiles(cfg), so also test applyAccountSelection + route!
  // Let's verify via applyAccountSelection directly AND via route guard behavior:
  await ctx.accountOps.applyAccountSelection(
    store.get(childChat.id),
    {id: '.codex', engine: 'codex', model: 'gpt-6.2-astra', hasLogin: true} as any,
    'gpt-6.2-astra',
    {profile: '.codex', model: 'gpt-6.2-astra'},
  );
  const cModelSwitched = store.get(childChat.id);
  assert.equal(cModelSwitched.model, 'gpt-6.2-astra', 'same-profile model change must apply during cyberPolicy waiting_owner');
  assert.equal(cModelSwitched.status, 'waiting_owner', 'status must remain waiting_owner after model switch');
  assert.match(cModelSwitched.error || '', /cyberPolicy/, 'error must remain intact after model switch');
  assert.deepEqual(cModelSwitched.currentExecution, prevExec, 'currentExecution must remain intact after model switch');

  // B2-b: Cross-profile switch on that same cyberPolicy waiting_owner chat MUST still be rejected (409)!
  await assert.rejects(
    () =>
      ctx.accountOps.applyAccountSelection(
        store.get(childChat.id),
        {id: '.codex-alt', engine: 'codex', model: 'gpt-6.2-astra', hasLogin: true} as any,
        'gpt-6.2-astra',
        {profile: '.codex-alt', model: 'gpt-6.2-astra'},
      ),
    (err: any) => err?.status === 409,
    'cross-profile switch must remain rejected on uncertain cyberPolicy work',
  );

  // B3: executeRotateSession preserves waiting_owner + cyberPolicy error while resetting nativeId!
  const rotRes = await executeRotateSession({
    store,
    cfg,
    chatId: childChat.id,
    request: {removeNativeFile: false},
    isBusy: () => false,
    entitySpec: () => undefined,
    readCurrentSession: (conv) => ctx.sessions.currentSessionForConversation(conv, false, false),
    closeIdleAgent: async () => true,
    refreshCatalog: () => {},
  });
  assert.equal(rotRes.ok, true);
  const cRotated = store.get(childChat.id);
  assert.equal(cRotated.nativeId, null);
  assert.equal(cRotated.newNative, true);
  assert.equal(cRotated.status, 'waiting_owner', 'rotate-session must preserve waiting_owner when holding incoming work');
  assert.match(cRotated.error || '', /cyberPolicy/, 'rotate-session must preserve cyberPolicy error until owner resolves work');

  // Explicit owner resume clears failureKind & hadExternalToolCalls
  const curIncoming = mail.get(incoming.id);
  const resumed = mail.resume(incoming.id, 'Retry after fresh session in neutral phrasing', {
    updatedAt: curIncoming.updatedAt,
    key: curIncoming.key,
    root: curIncoming.root,
    reportStatus: curIncoming.report?.status || '',
    reportMessageId: curIncoming.report?.messageId || '',
    nextStep: curIncoming.report?.nextStep || '',
  });
  assert.equal(resumed.failureKind, undefined);
  assert.equal(resumed.hadExternalToolCalls, undefined);

  // B1-external-tools + legacy fallback: tool call before cyberPolicy sets hadExternalToolCalls=true
  const toolWork = mail.submit(devEnt.id, {
    to: codexEnt.id,
    key: 'r11-tool-' + randomUUID(),
    parent: parentWork.id,
    text: 'Run read-only audit with command',
  }).work;
  const toolMsgId = mail.attachAutoDispatch(toolWork.id, childChat.id, () => {}, {
    ownerConversationId: parentChat.id,
    ownerInputId: devOwnerId,
    ownerTaskId: parentWork.id,
    expectedStopRevision: childStopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  store.patchMessage(toolMsgId, {status: 'accepted', nativeTurnId: 'turn-cyber-tool'});
  mail.started(store.message(toolMsgId)!);
  store.update(childChat.id, {status: 'running', nativeId: 'sess-tool'});
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: 'sess-tool', turn: {id: 'turn-cyber-tool'}});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: 'sess-tool',
    turnId: 'turn-cyber-tool',
    item: {type: 'commandExecution', id: 'cmd-1', command: 'git status'},
  });
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: 'sess-tool',
    turn: {
      id: 'turn-cyber-tool',
      status: 'failed',
      error: {codexErrorInfo: 'cyberPolicy', message: 'Flagged for cybersecurity risk'},
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  const wTool = mail.get(toolWork.id);
  assert.equal(wTool.status, 'uncertain');
  assert.equal(wTool.failureKind, 'cyberPolicy');
  assert.equal(wTool.hadExternalToolCalls, true, 'external commandExecution before cyberPolicy must record hadExternalToolCalls=true');
  // Also simulate pre-G172 legacy row (no failureKind on work, cyberPolicy only in conversation.error)
  wTool.failureKind = undefined;
  wTool.reason = 'Turn interrupted: result verification required before continuing';
  mail.save(wTool);
  const legacyProjected = await ctx.sessions.currentSessionForConversation(store.get(childChat.id), false, false);
  assert.equal(
    legacyProjected.laneView?.blockingIncomingWork?.failureKind,
    'cyberPolicy',
    'legacy pre-G172 uncertain work must infer cyberPolicy from conversation.error',
  );
  // Cancel toolWork before testing non-cyberPolicy work
  mail.cancel(toolWork.id, {reason: 'cleanup'});

  // B2-c: Non-cyberPolicy uncertain work MUST STILL reject same-profile POST /model!
  const otherWork = mail.submit(devEnt.id, {
    to: codexEnt.id,
    key: 'non-cyber-' + randomUUID(),
    parent: parentWork.id,
    text: 'Non-cyberPolicy task',
  }).work;
  const otherMsgId = mail.attachAutoDispatch(otherWork.id, childChat.id, () => {}, {
    ownerConversationId: parentChat.id,
    ownerInputId: devOwnerId,
    ownerTaskId: parentWork.id,
    expectedStopRevision: childStopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  store.patchMessage(otherMsgId, {status: 'accepted', nativeTurnId: 'turn-other-1'});
  mail.started(store.message(otherMsgId)!);
  mail.finished(store.message(otherMsgId)!, 'failed');
  store.update(childChat.id, {
    status: 'waiting_owner',
    error: 'Generic network crash',
    currentExecution: {
      version: 1,
      conversationId: childChat.id,
      inputId: otherMsgId,
      turnId: 'turn-other-1',
      nativeSessionId: 'new-sess',
      phase: 'finished',
      startStatus: 'known',
      startedAt: '2026-12-17T09:25:00.000Z',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  await assert.rejects(
    () =>
      ctx.accountOps.applyAccountSelection(
        store.get(childChat.id),
        {id: '.codex', engine: 'codex', model: 'gpt-6.3-astra', hasLogin: true} as any,
        'gpt-6.3-astra',
        {profile: '.codex', model: 'gpt-6.3-astra'},
      ),
    (err: any) => err?.status === 409,
    'non-cyberPolicy uncertain work must remain strictly blocked on model change',
  );
  // Also verify route-level rejection when blockingWorks is non-cyberPolicy
  const badRouteReq = fakeHttpPair('POST', `/api/conversations/${childChat.id}/model`, {
    body: {profile: '.codex', model: 'gpt-6.3-astra'},
  });
  await assert.rejects(
    () =>
      handleManagerChatSettingsRoute(
        badRouteReq.req,
        badRouteReq.res,
        ['api', 'conversations', childChat.id, 'model'],
        childChat.id,
        store.get(childChat.id),
        ctx as any,
      ),
    /Finish the current turn and queued messages first/,
  );
  void okModelReq;
});

test('G172-B4: ChatComposer and SessionStatus render cyberPolicy recovery actions', () => {
  const blockingWork: BlockingIncomingWorkView = {
    id: 'w-cyber-1',
    status: 'uncertain',
    failureKind: 'cyberPolicy',
    hadExternalToolCalls: false,
    fromEntity: 'Worker-Dev',
    fromConversationId: 'conv-dev',
    parentWorkId: 'pw-1',
    parentStatus: 'waiting_children',
    reason: 'Blocked by cyberPolicy',
    updatedAt: 1700000000,
    key: 'k-1',
    root: 'r-1',
    reportStatus: '',
    reportMessageId: '',
    nextStep: '',
    parentOwned: false,
    overrideActions: {
      canResume: true,
      canCancel: true,
      canCancelAndSend: true,
    },
  };

  const baseProps = {
    chatId: 'conv-codex',
    chatTitle: 'Worker-Codex',
    subscribeDraft: () => () => {},
    files: [],
    sendMode: 'now',
    uploading: false,
    sending: false,
    sendAllowed: false,
    blockingIncomingWork: blockingWork,
    onOpenParentChat: () => {},
    onRotateSession: () => {},
    onResumeBlockingWork: () => {},
    onQuickRetryCyberPolicy: () => {},
    onCancelBlockingWork: () => {},
    onCancelAndSendBlockingWork: () => {},
    onEditDraft: () => {},
    onEditFiles: () => {},
    onUpload: () => {},
    onSendModeChange: () => {},
    onSend: () => {},
  };

  // Empty draft -> shows Retry assignment + New session + clean cyberPolicy text, NO empty-draft hint
  const emptyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatComposer, {...baseProps, getDraft: () => ''}),
    ),
  );
  assert.ok(emptyHtml.includes('data-blocking-failure-kind="cyberPolicy"'));
  assert.ok(emptyHtml.includes('before any external commands ran'));
  assert.ok(emptyHtml.includes('Retry assignment'));
  assert.ok(emptyHtml.includes('New session') && emptyHtml.includes('archive'));
  assert.ok(!emptyHtml.includes('blocking-resume-input-hint'), 'empty draft hint must hide when quick retry is enabled');

  // Non-empty draft -> switches primary button back to custom resume ("After check: resume assignment")
  const draftHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ChatComposer, {...baseProps, getDraft: () => 'Rephrased instructions'}),
    ),
  );
  assert.ok(draftHtml.includes('After check: resume assignment'));
  assert.ok(draftHtml.includes('New session') && draftHtml.includes('archive'));
});

test('G172-R1-01 & R1-06: stale/duplicate turn/started, child tools, late tools, and agent exit never corrupt hadExternalToolCalls', async (t) => {
  const {dir, cleanup} = makeTmpDir(t, 'g172-r1-tools-');
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const project = 'DemoProject';
  const specs = ['Worker-Dev', 'Worker-Codex'].map((entity) => ({project, entity, charter: path.join(dir, entity + '.md'), cwd: dir})) as any;
  mail.sync(specs);
  const devEnt = mail.resolve(project + '/Worker-Dev');
  const codexEnt = mail.resolve(project + '/Worker-Codex');

  const sessionId = 'root-thread-' + randomUUID();
  const parentChat = store.create({
    title: 'Worker-Dev',
    project,
    entity: 'Worker-Dev',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    nativeId: 'dev-root-' + randomUUID(),
  });
  const childChat = store.create({
    title: 'Worker-Codex',
    project,
    entity: 'Worker-Codex',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.3-astra',
    nativeId: sessionId,
  });
  const ctx = createTestManagerContext({
    cfg: {work: dir, userRoot: dir, projects: [], testMode: true, runtime: dir} as any,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    patch: (cid, p) => store.update(cid, p),
    notify: () => {},
    event: (cid, type, title, body) => store.event(cid, type, title, body),
  });
  const turnEngine = createTurnEngine(ctx as any);

  const ownerMid = 'owner-' + randomUUID();
  store.enqueue(parentChat.id, ownerMid, 'Audit parent task', []);
  store.patchMessage(ownerMid, {status: 'completed', completionPending: false, nativeTurnId: 'dev-turn-0'});
  const parentTask = tasks.bind(parentChat.id, ownerMid)!;

  // Completed prior turn A on child
  const msgA = 'msg-' + randomUUID();
  store.enqueue(childChat.id, msgA, 'Prior turn A', []);
  store.patchMessage(msgA, {status: 'completed', completionPending: false, nativeTurnId: 'turn-A'});

  // Active incoming work on turn B (autoDispatch must be armed BEFORE submit so workRowId > cutoffWorkRowId)
  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const workB = mail.submit(devEnt.id, {to: codexEnt.id, key: 'r1-01-' + randomUUID(), parent: parentTask.id, text: 'Audit B'}).work;
  const childStopRev = stopRevision(new OwnerStopStore(store).snapshot(childChat, {laneControl: 'open', projectControl: 'open'}))!;
  const msgB = mail.attachAutoDispatch(workB.id, childChat.id, () => {}, {
    ownerConversationId: parentChat.id,
    ownerInputId: ownerMid,
    ownerTaskId: parentTask.id,
    expectedStopRevision: childStopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  assert.ok(msgB);
  store.patchMessage(msgB, {status: 'accepted', nativeTurnId: 'turn-B'});
  mail.started(store.message(msgB)!);
  store.update(childChat.id, {status: 'running'});

  // 1) Turn B starts and executes a real external command
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-B'}});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: 'turn-B',
    item: {type: 'commandExecution', id: 'cmd-b1', command: 'git diff'},
  });
  // 2) Stale turn/started for old turn A AND duplicate turn/started for turn B arrive!
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-A'}});
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-B'}});
  // 3) Turn B fails with cyberPolicy -> MUST preserve hadExternalToolCalls=true!
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    turn: {id: 'turn-B', status: 'failed', error: {codexErrorInfo: 'cyberPolicy', message: 'flagged'}},
  });
  await new Promise((r) => setTimeout(r, 40));
  const wB = mail.get(workB.id);
  assert.equal(wB.failureKind, 'cyberPolicy');
  assert.equal(wB.hadExternalToolCalls, true, 'stale turn/started(A) & duplicate turn/started(B) must NOT clear tool flag');

  // R1-06: late item/completed after finish + child subagent tool + agent exit cleanup must NOT pollute next turn C!
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: 'turn-B',
    item: {type: 'commandExecution', id: 'cmd-late', command: 'echo late'},
  });
  mail.cancel(workB.id, {reason: 'cleanup'});

  // Simulate aborted turn C that ran a tool then exited without turn/completed -> clearTurnTracking cleans up
  const workC = mail.submit(devEnt.id, {to: codexEnt.id, key: 'r1-06c-' + randomUUID(), parent: parentTask.id, text: 'Audit C'}).work;
  const msgC = mail.attachAutoDispatch(workC.id, childChat.id, () => {}, {
    ownerConversationId: parentChat.id,
    ownerInputId: ownerMid,
    ownerTaskId: parentTask.id,
    expectedStopRevision: childStopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  assert.ok(msgC);
  store.patchMessage(msgC, {status: 'accepted', nativeTurnId: 'turn-C'});
  mail.started(store.message(msgC)!);
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-C'}});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: 'turn-C',
    item: {type: 'commandExecution', id: 'cmd-c1', command: 'ls'},
  });
  // Agent crashes/exits without turn/completed
  turnEngine.clearTurnTracking(childChat.id);
  store.update(childChat.id, {status: 'waiting_owner'});
  store.patchMessage(msgC, {status: 'failed'});
  mail.finished(store.message(msgC)!, 'failed');
  mail.cancel(workC.id, {reason: 'aborted'});

  // Turn D runs ONLY a child subagent tool (non-root threadId) and fails with cyberPolicy -> hadExternalToolCalls=false
  const workD = mail.submit(devEnt.id, {to: codexEnt.id, key: 'r1-06d-' + randomUUID(), parent: parentTask.id, text: 'Audit D'}).work;
  const msgD = mail.attachAutoDispatch(workD.id, childChat.id, () => {}, {
    ownerConversationId: parentChat.id,
    ownerInputId: ownerMid,
    ownerTaskId: parentTask.id,
    expectedStopRevision: childStopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  assert.ok(msgD);
  store.patchMessage(msgD, {status: 'accepted', nativeTurnId: 'turn-D'});
  mail.started(store.message(msgD)!);
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-D'}});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: 'subagent-thread-other',
    turnId: 'turn-D',
    item: {type: 'commandExecution', id: 'cmd-child', command: 'git status'},
  });
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    turn: {id: 'turn-D', status: 'failed', error: {codexErrorInfo: 'cyberPolicy', message: 'flagged'}},
  });
  await new Promise((r) => setTimeout(r, 40));
  const wD = mail.get(workD.id);
  assert.equal(wD.failureKind, 'cyberPolicy');
  assert.equal(wD.hadExternalToolCalls, false, 'child subagent tools & cleared prior exit must not taint root turn D');
});

test('G172-R1-02, R1-03, R1-05: real HTTP 200/409 route checks, narrow RESULT_UNKNOWN re-check, and mixed uncertain classification', async (t) => {
  const {dir, cleanup} = makeTmpDir(t, 'g172-r1-model-');
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const project = 'DemoProject';
  const specs = ['Worker-Dev', 'Worker-Codex'].map((entity) => ({project, entity, charter: path.join(dir, entity + '.md'), cwd: dir})) as any;
  mail.sync(specs);
  const devEnt = mail.resolve(project + '/Worker-Dev');
  const codexEnt = mail.resolve(project + '/Worker-Codex');

  // Create real auth.json files so catalog.profiles(cfg) recognizes both .codex and .codex-alt
  fs.mkdirSync(path.join(dir, '.codex'), {recursive: true});
  fs.writeFileSync(path.join(dir, '.codex', 'auth.json'), '{"tokens":{"access_token":"tok1"}}', 'utf8');
  fs.mkdirSync(path.join(dir, '.codex-alt'), {recursive: true});
  fs.writeFileSync(path.join(dir, '.codex-alt', 'auth.json'), '{"tokens":{"access_token":"tok2"}}', 'utf8');

  const parentChat = store.create({
    title: 'Worker-Dev',
    project,
    entity: 'Worker-Dev',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    nativeId: 'dev-r1-model',
  });
  const chat = store.create({
    title: 'Worker-Codex',
    project,
    entity: 'Worker-Codex',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
    nativeId: 'sess-r1-model',
  });
  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const stopRev = stopRevision(new OwnerStopStore(store).snapshot(chat, {laneControl: 'open', projectControl: 'open'}))!;
  const seedId = 'msg-' + randomUUID();
  store.enqueue(parentChat.id, seedId, 'seed', []);
  store.patchMessage(seedId, {status: 'completed', completionPending: false, nativeTurnId: 't-seed'});
  const parentTask = tasks.bind(parentChat.id, seedId)!;

  const wCyber = mail.submit(devEnt.id, {to: codexEnt.id, key: 'cy-' + randomUUID(), parent: parentTask.id, text: 'Cyber work'}).work;
  const msgCyber = mail.attachAutoDispatch(wCyber.id, chat.id, () => {}, {
    ownerConversationId: parentChat.id,
    ownerInputId: seedId,
    ownerTaskId: parentTask.id,
    expectedStopRevision: stopRev,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  assert.ok(msgCyber);
  store.patchMessage(msgCyber, {status: 'failed', nativeTurnId: 't-cyber'});
  mail.started(store.message(msgCyber)!);
  mail.finished(store.message(msgCyber)!, 'failed', {failureKind: 'cyberPolicy', hadExternalToolCalls: false});

  const baseExecBinding = {
    nativeSessionId: 'sess-r1-model',
    engine: 'codex' as const,
    profile: '.codex',
    executionHostId: null,
    pendingInputId: null,
    previousTurnId: 't-cyber',
  };
  const baseCurExec = {
    version: 1 as const,
    conversationId: chat.id,
    inputId: msgCyber,
    turnId: 't-cyber',
    nativeSessionId: 'sess-r1-model',
    phase: 'finished' as const,
    startStatus: 'known' as const,
    startedAt: '2026-12-17T09:20:15.000Z',
    startSource: 'native_turn_started_at' as const,
    precision: 'seconds' as const,
  };
  store.update(chat.id, {
    status: 'waiting_owner',
    error: 'Mail turn was blocked by the OpenAI safety filter (cyberPolicy)',
    executionBinding: baseExecBinding,
    currentExecution: baseCurExec,
  });

  const lanes = new LaneRuntime();
  let laneStoppedFlag = false;
  let pendingPostBody: Record<string, unknown> = {};
  const cfg: any = {work: dir, userRoot: dir, projects: [], testMode: true, runtime: dir};
  const ctx = createTestManagerContext({
    cfg,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    lanes,
    body: async () => pendingPostBody,
    allEntities: () => specs,
    continuationStopRevision: () => stopRev,
    laneStopDecision: (_c: any, _exp?: boolean, precomputed?: any) => {
      if (!laneStoppedFlag) return null;
      return precomputed !== undefined
        ? precomputed || {code: 'OWNER_LANE_STOP', reason: 'Stopped by owner'}
        : ctx.resumeExecutionBlocker(_c, {ownPreparation: true}) || {code: 'OWNER_LANE_STOP', reason: 'Stopped by owner'};
    },
    // Real laneResumeBlocker-backed resumeExecutionBlocker (G172-R1-02)
    resumeExecutionBlocker: (conv: any, opts?: {ownPreparation?: boolean; ignoreWorkIds?: ReadonlySet<string>}) => {
      const works = mail.activeWorksForConversation(conv.id).filter((w) => !opts?.ignoreWorkIds?.has(w.id));
      const cbs = lanes.pendingRequestsFor(conv.id);
      return laneResumeBlocker(conv, store.pendingInputMetadata(conv.id), works, stopRev, {
        busy: lanes.isBusy(conv.id, {ignoreChanging: !!opts?.ownPreparation}),
        callback: cbs.some((r) => r.delivery === 'unknown') ? 'unknown' : cbs[0]?.delivery,
      });
    },
    patch: (cid, p) => store.update(cid, p),
    notify: () => {},
  });
  ctx.sessions = createSessionProjector(ctx as any);
  ctx.accountOps = createAccountOps(ctx as any);

  const postModel = async (payload: Record<string, unknown>) => {
    pendingPostBody = payload;
    const pair = fakeHttpPair('POST', `/api/conversations/${chat.id}/model`, {body: payload});
    await handleManagerChatSettingsRoute(
      pair.req,
      pair.res,
      ['api', 'conversations', chat.id, 'model'],
      chat.id,
      store.get(chat.id),
      ctx as any,
    );
    return {status: pair.status(), json: pair.json()};
  };

  // 1) Pure cyberPolicy same-profile no-resume POST /model -> REAL HTTP 200!
  const ok = await postModel({profile: '.codex', model: 'gpt-6.2-astra'});
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(store.get(chat.id).model, 'gpt-6.2-astra');
  assert.equal(store.get(chat.id).status, 'waiting_owner');
  assert.deepEqual(store.get(chat.id).executionBinding, baseExecBinding);

  // 2) Cross-profile POST /model -> HTTP 409 CommandRejectedError (G172-R1-05)
  await assert.rejects(
    () => postModel({profile: '.codex-alt', model: 'gpt-6.2-astra'}),
    (err: any) => err instanceof CommandRejectedError && err.status === 409 && err.code === 'INCOMING_WORK_UNCONFIRMED',
  );

  // 3) resumeInputId POST /model -> HTTP 409 CommandRejectedError (G172-R1-05)
  await assert.rejects(
    () => postModel({profile: '.codex', model: 'gpt-6.3-astra', resumeInputId: msgCyber}),
    (err: any) => err instanceof CommandRejectedError && err.status === 409,
  );

  // 4) Independent executionBinding.pendingInputId -> MUST stay blocked 409 CommandRejectedError (G172-R1-02 & R2-03)!
  store.update(chat.id, {executionBinding: {...baseExecBinding, pendingInputId: 'stray-pending-id'}});
  await assert.rejects(
    () => postModel({profile: '.codex', model: 'gpt-6.3-astra'}),
    (err: any) =>
      err instanceof CommandRejectedError &&
      err.status === 409 &&
      err.notAccepted === true &&
      err.code === 'NEEDS_RECOVERY',
    'independent executionBinding.pendingInputId must block model change with 409 NEEDS_RECOVERY',
  );
  assert.equal(store.get(chat.id).executionBinding?.pendingInputId, 'stray-pending-id', 'pendingInputId must NOT be cleared');
  store.update(chat.id, {executionBinding: baseExecBinding});

  // 5) Independent unknown callback / pending request -> MUST stay blocked 409 CommandRejectedError (G172-R1-02 & R2-03)!
  lanes.requests.set('req-unk', {
    id: 'req-unk',
    conversationId: chat.id,
    method: 'approval',
    params: {},
    respond: () => {},
    delivery: 'unknown',
  } as any);
  await assert.rejects(
    () => postModel({profile: '.codex', model: 'gpt-6.3-astra'}),
    (err: any) =>
      err instanceof CommandRejectedError &&
      err.status === 409 &&
      err.notAccepted === true &&
      ['BUSY', 'NEEDS_RECOVERY'].includes(err.code),
    'unknown callback request must block model change with 409 CommandRejectedError',
  );
  lanes.clearRequests(chat.id);

  // 6) Independent OWNER_LANE_STOP masked behind RESULT_UNKNOWN -> MUST stay blocked 409 STOPPED (G172-R1-02 & R2-03)!
  laneStoppedFlag = true;
  await assert.rejects(
    () => postModel({profile: '.codex', model: 'gpt-6.3-astra'}),
    (err: any) =>
      err instanceof CommandRejectedError &&
      err.status === 409 &&
      err.notAccepted === true &&
      err.code === 'STOPPED',
    'OWNER_LANE_STOP must NOT be bypassed by cyberPolicy exception',
  );
  laneStoppedFlag = false;

  // 6b) Independent running currentExecution -> MUST stay blocked 409 BUSY (G172-R2-03)!
  store.update(chat.id, {currentExecution: {...baseCurExec, phase: 'running'}});
  await assert.rejects(
    () => postModel({profile: '.codex', model: 'gpt-6.3-astra'}),
    (err: any) =>
      err instanceof CommandRejectedError &&
      err.status === 409 &&
      err.notAccepted === true &&
      err.code === 'BUSY',
    'running currentExecution must block model change with 409 BUSY',
  );
  store.update(chat.id, {currentExecution: baseCurExec});

  // 6c) G172-R2-02: Sequence cyberPolicy -> rotate-session (nativeId=null, currentExecution=null) -> same-profile POST /model MUST SUCCEED (200)!
  const sessDir = path.join(dir, '.codex', 'sessions', '2026', '12', '17');
  fs.mkdirSync(sessDir, {recursive: true});
  const rotSessionId = randomUUID();
  const rotFile = path.join(sessDir, `rollout-2026-12-17T09-20-00-${rotSessionId}.jsonl`);
  fs.writeFileSync(
    rotFile,
    JSON.stringify({type: 'session_meta', timestamp: '2026-12-17T09:20:00.000Z', payload: {id: rotSessionId, cwd: dir}}) + '\n',
    'utf8',
  );
  store.update(chat.id, {
    nativeId: rotSessionId,
    nativePath: rotFile,
    executionBinding: {...baseExecBinding, nativeSessionId: rotSessionId},
    currentExecution: {...baseCurExec, nativeSessionId: rotSessionId},
  });
  const rotOut = await executeRotateSession({
    store,
    cfg: {...cfg, databasePath: path.join(dir, 'store.sqlite')},
    chatId: chat.id,
    request: {removeNativeFile: false},
    isBusy: () => false,
    entitySpec: () => undefined,
    readCurrentSession: (conv) => ctx.sessions.currentSessionForConversation(conv, false, false),
    closeIdleAgent: async () => true,
    refreshCatalog: () => {},
  });
  assert.equal(rotOut.ok, true);
  assert.equal(store.get(chat.id).nativeId, null);
  assert.equal(store.get(chat.id).currentExecution, null);
  assert.equal(store.get(chat.id).status, 'waiting_owner');
  const postRotateModel = await postModel({profile: '.codex', model: 'gpt-6.3-astra'});
  assert.equal(postRotateModel.status, 200, 'same-profile POST /model MUST succeed right after rotate-session on cyberPolicy lane');
  assert.equal(store.get(chat.id).model, 'gpt-6.3-astra');
  assert.equal(store.get(chat.id).status, 'waiting_owner');

  // 7) Mixed cyberPolicy + ordinary uncertain work on same lane (G172-R1-03) -> MUST NOT classify ordinary work as cyberPolicy & MUST reject 409!
  const wOther = mail.submit(devEnt.id, {to: codexEnt.id, key: 'ord-' + randomUUID(), parent: parentTask.id, text: 'Ordinary work'}).work;
  const msgOther = 'msg-' + randomUUID();
  store.enqueue(chat.id, msgOther, 'Ordinary work envelope', [], {role: 'system'});
  store.patchMessage(msgOther, {status: 'failed', nativeTurnId: 't-ord', workId: wOther.id, purpose: 'workspace_work'});
  wOther.conversationId = chat.id;
  wOther.messageId = msgOther;
  wOther.status = 'uncertain';
  wOther.reason = 'Turn interrupted: result verification required before continuing';
  mail.save(wOther);

  const mixedWorks = [mail.get(wCyber.id), mail.get(wOther.id)];
  const curConv = store.get(chat.id);
  assert.equal(isCyberPolicyIncomingWork(mixedWorks[0], curConv, mixedWorks), true);
  assert.equal(
    isCyberPolicyIncomingWork(mixedWorks[1], curConv, mixedWorks),
    false,
    'ordinary uncertain work must NOT inherit cyberPolicy from conversation.error',
  );
  // Fail-closed when both are legacy (no failureKind/reason) and currentExecution is null (post-rotate)
  const legacyPair = mixedWorks.map((w) => ({...w, failureKind: undefined, reason: 'Turn interrupted'}));
  assert.equal(
    isCyberPolicyIncomingWork(legacyPair[0], {error: curConv.error, currentExecution: null}, legacyPair),
    false,
    'ambiguous multi-work legacy lane without currentExecution must fail closed',
  );
  await assert.rejects(
    () => postModel({profile: '.codex', model: 'gpt-6.3-astra'}),
    (err: any) => err instanceof CommandRejectedError && err.status === 409 && err.code === 'INCOMING_WORK_UNCONFIRMED',
    'mixed cyberPolicy + non-cyberPolicy uncertain works must reject POST /model with 409',
  );
});

test('G172-R1-04: real continuationWait and resultHandlingWait recognize G172 delta children-* IDs on sequential and mixed-cancelled wakes', (t) => {
  const {dir, cleanup} = makeTmpDir(t, 'g172-r1-wait-');
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const project = 'WaitDiag-' + randomUUID();
  const specs = ['Parent', 'Parent2', 'Child'].map((entity) => ({project, entity, charter: path.join(dir, entity + '.md'), cwd: dir})) as any;
  mail.sync(specs);
  const root = mail.resolve(project + '/Parent');
  const worker = mail.resolve(project + '/Child');
  const parentChat = store.create({
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    cwd: dir,
    project,
    entity: 'Parent',
    nativeId: 'parent-native',
    autoContinue: true,
  });
  const childChat = store.create({
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
    cwd: dir,
    project,
    entity: 'Child',
    nativeId: 'child-native',
  });
  const lanes = new LaneRuntime();
  const wakeCtx = createTestManagerContext({
    cfg: {manualMode: true, automaticIntervention: false, dispatcherEnabled: false} as any,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    dispatcher,
    lanes,
    networkRecovery: new NetworkRecovery(),
    laneStopDecision: (_c: any, explicit?: boolean) => (explicit ? null : {code: 'OWNER_LANE_STOP'}),
  });
  mail.setParentWakeAdmission(createParentWakeAdmission(wakeCtx));

  const ownerMid = 'owner-' + randomUUID();
  store.enqueue(parentChat.id, ownerMid, 'Run two sequential audits plus one cancelled', []);
  store.patchMessage(ownerMid, {status: 'accepted', nativeTurnId: 'p-turn-0'});
  const parentTask = tasks.bind(parentChat.id, ownerMid)!;

  const settle = (chatId: string, inputId: string, turnId: string) => {
    const actual = store.get(chatId);
    store.patchMessage(inputId, {status: 'completed', completionPending: false});
    store.update(chatId, {
      status: 'completed',
      error: null,
      executionBinding: {
        engine: actual.engine,
        profile: actual.profile,
        nativeSessionId: actual.nativeId!,
        executionHostId: null,
      },
      currentExecution: {
        version: 1,
        conversationId: chatId,
        inputId,
        turnId,
        nativeSessionId: actual.nativeId!,
        phase: 'finished',
        startStatus: 'known',
        startedAt: new Date(Date.now() - 10_000).toISOString().replace(/\.\d{3}Z$/, '.000Z'),
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
  };

  const startChild = (keyPrefix: string, turnId: string, summary: string) => {
    const ch = mail.submit(root.id, {to: worker.id, key: keyPrefix + '-' + randomUUID(), parent: parentTask.id, text: summary}).work;
    const rev = stopRevision(new OwnerStopStore(store).snapshot(childChat, {laneControl: 'open', projectControl: 'open'}))!;
    const mid = mail.attachAutoDispatch(ch.id, childChat.id, () => {}, {
      ownerConversationId: parentChat.id,
      ownerInputId: ownerMid,
      ownerTaskId: parentTask.id,
      expectedStopRevision: rev,
      policyUpdatedAt: 1,
      autoDispatchSince: autoMeta.since,
      cutoffWorkRowId: autoMeta.cutoffWorkRowId,
    })!;
    assert.ok(mid);
    store.patchMessage(mid, {status: 'accepted', nativeTurnId: turnId});
    mail.started(store.message(mid)!);
    store.update(childChat.id, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: childChat.id,
        inputId: mid,
        turnId,
        nativeSessionId: 'child-native',
        phase: 'running',
        startStatus: 'known',
        startedAt: new Date(Date.now() - 5_000).toISOString().replace(/\.\d{3}Z$/, '.000Z'),
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
    return {
      ch,
      complete: () => {
        mail.report(childChat.id, {status: 'completed', summary});
        settle(childChat.id, mid, turnId);
        mail.finished(store.message(mid)!, 'completed');
      },
    };
  };

  // Round 1: child 1 dispatched -> parent reports waiting_children -> child 1 completes -> wake1 runs turn 1
  const c1 = startChild('c1', 'c-turn-1', 'Result 1');
  tasks.report(parentChat.id, {status: 'waiting_children', summary: 'Waiting round 1'});
  settle(parentChat.id, ownerMid, 'p-turn-0');
  tasks.finished(parentChat.id, ownerMid, 'completed');
  c1.complete();
  mail.unblockParents();
  const wake1 = store.messages(parentChat.id).find((m) => m.id.startsWith('children-') && m.status === 'queued')!;
  assert.ok(wake1);
  store.patchMessage(wake1.id, {status: 'accepted', nativeTurnId: 'p-turn-1'});
  tasks.bind(parentChat.id, wake1.id);

  // Round 2: child 2 dispatched & child 3 cancelled -> parent waits -> dispatcher temporarily stopped -> child 2 completes ->
  // FIRST check G172-R2-05 (before_enqueue when dispatcher stopped, BEFORE wake2 is enqueued!)
  const chCancelled = mail.submit(root.id, {to: worker.id, key: 'c3-' + randomUUID(), parent: parentTask.id, text: 'Obsolete'}).work;
  mail.cancel(chCancelled.id, {reason: 'no longer needed'});
  const c2 = startChild('c2', 'c-turn-2', 'Result 2');
  tasks.report(parentChat.id, {status: 'waiting_children', summary: 'Waiting round 2'});
  settle(parentChat.id, wake1.id, 'p-turn-1');
  tasks.finished(parentChat.id, wake1.id, 'completed');
  mail.stopped = true;
  c2.complete();
  const beforeRhw = resultHandlingWait(store, store.get(parentChat.id), Date.now() + 2000, {
    stopped: true,
    registry: false,
    projectPaused: false,
  });
  assert.ok(beforeRhw, 'G172-R2-05: resultHandlingWait must report before_enqueue on Round 2');
  assert.equal(beforeRhw.phase, 'before_enqueue', `expected phase='before_enqueue', got ${JSON.stringify(beforeRhw)}`);
  assert.equal(beforeRhw.reason, 'dispatcher_stopped');
  assert.equal(beforeRhw.age?.source, 'result_receipt');

  mail.stopped = false;
  mail.unblockParents();

  const wake2 = store.messages(parentChat.id).find((m) => m.id.startsWith('children-') && m.status === 'queued')!;
  assert.ok(wake2 && wake2.id !== wake1.id);

  // 1) continuationWait MUST recognize delta wake2 as state='known' with real ageMs/overdue!
  const nowQueued = Date.parse(wake2.createdAt) + 125_000;
  const cw = continuationWait(store, store.get(parentChat.id), wake2, nowQueued);
  assert.ok(cw, 'continuationWait must return observation for queued delta children-* wake');
  assert.equal(cw.state, 'known', `expected state='known', got ${JSON.stringify(cw)}`);
  if (cw.state === 'known') {
    assert.equal(cw.priorInputId, wake1.id);
    assert.equal(cw.ageMs, 125_000);
    assert.equal(cw.overdue, true);
  }

  // 2) Start wake2 -> resultHandlingWait MUST recognize phase='after_start'!
  const startedSec = Math.ceil((Date.parse(wake2.createdAt) + 1000) / 1000) * 1000;
  store.patchMessage(wake2.id, {status: 'accepted', nativeTurnId: 'p-turn-2'});
  tasks.bind(parentChat.id, wake2.id);
  store.update(parentChat.id, {
    status: 'running',
    currentExecution: {
      version: 1,
      conversationId: parentChat.id,
      inputId: wake2.id,
      turnId: 'p-turn-2',
      nativeSessionId: 'parent-native',
      phase: 'running',
      startStatus: 'known',
      startedAt: new Date(startedSec).toISOString(),
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  const rhw = resultHandlingWait(store, store.get(parentChat.id), startedSec + 5000, {
    stopped: false,
    registry: false,
    projectPaused: false,
  });
  assert.ok(rhw, 'resultHandlingWait must return observation for running delta children-* wake');
  assert.equal(rhw.phase, 'after_start', `expected phase='after_start', got ${JSON.stringify(rhw)}`);
  assert.equal(rhw.age?.source, 'native_start');
  assert.equal(rhw.age?.elapsedMs, 5000);

  // G172-R2-04 negative test (after_start): tampering parentWake.sourceInputId MUST return phase='unknown'
  const origWake2Pw = store.message(wake2.id)!.parentWake!;
  store.patchMessage(wake2.id, {parentWake: {...origWake2Pw, sourceInputId: ownerMid}});
  const rhwTampered = resultHandlingWait(store, store.get(parentChat.id), startedSec + 5000, {
    stopped: false,
    registry: false,
    projectPaused: false,
  });
  assert.equal(rhwTampered?.phase, 'unknown', 'tampered sourceInputId on running delta wake must fail binding');
  assert.equal(rhwTampered?.reason, 'binding');
  store.patchMessage(wake2.id, {parentWake: origWake2Pw});

  // G172-R2-04 negative test (first wake where delta ID === full children ID): tampered parentWake MUST fail binding!
  const parentChat2 = store.create({
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    cwd: dir,
    project,
    entity: 'Parent2',
    nativeId: 'parent2-native',
    autoContinue: true,
  });
  const owner2 = 'owner-' + randomUUID();
  store.enqueue(parentChat2.id, owner2, 'Single child wake', []);
  store.patchMessage(owner2, {status: 'accepted', nativeTurnId: 'p2-turn-0'});
  const p2Task = tasks.bind(parentChat2.id, owner2)!;
  const root2 = mail.resolve(project + '/Parent2');
  const chSingle = mail.submit(root2.id, {to: worker.id, key: 's1-' + randomUUID(), parent: p2Task.id, text: 'Single'}).work;
  const rev2 = stopRevision(new OwnerStopStore(store).snapshot(childChat, {laneControl: 'open', projectControl: 'open'}))!;
  const singleMid = mail.attachAutoDispatch(chSingle.id, childChat.id, () => {}, {
    ownerConversationId: parentChat2.id,
    ownerInputId: owner2,
    ownerTaskId: p2Task.id,
    expectedStopRevision: rev2,
    policyUpdatedAt: 1,
    autoDispatchSince: autoMeta.since,
    cutoffWorkRowId: autoMeta.cutoffWorkRowId,
  })!;
  store.patchMessage(singleMid, {status: 'accepted', nativeTurnId: 'c-single-1'});
  mail.started(store.message(singleMid)!);
  tasks.report(parentChat2.id, {status: 'waiting_children', summary: 'Waiting single'});
  settle(parentChat2.id, owner2, 'p2-turn-0');
  tasks.finished(parentChat2.id, owner2, 'completed');
  mail.report(childChat.id, {status: 'completed', summary: 'Single done'});
  settle(childChat.id, singleMid, 'c-single-1');
  mail.finished(store.message(singleMid)!, 'completed');
  mail.unblockParents();
  const singleWake = store.messages(parentChat2.id).find((m) => m.id.startsWith('children-') && m.status === 'queued')!;
  assert.ok(singleWake && singleWake.parentWake);
  const tamperedSingle = {...singleWake, parentWake: {...singleWake.parentWake, sourceInputId: 'forged-input-id'}};
  const cwTampered = continuationWait(store, store.get(parentChat2.id), tamperedSingle, Date.parse(singleWake.createdAt) + 5000);
  assert.equal(cwTampered?.state, 'unknown', 'first wake with tampered parentWake must NOT bypass via legacy full ID');
  assert.equal(cwTampered?.reason, 'binding');
});

test('G172-R2-01, R2-06, R2-07: late tool during sending B, real lanes.deleteAgent cleanup, item/started, and unobserved turn=undefined', async (t) => {
  const {dir, cleanup} = makeTmpDir(t, 'g172-r2-tools-');
  const store = new Store(path.join(dir, 'store.sqlite'));
  cleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const project = 'DemoProject';
  const specs = ['Worker-Dev', 'Worker-Codex'].map((entity) => ({project, entity, charter: path.join(dir, entity + '.md'), cwd: dir})) as any;
  mail.sync(specs);
  const devEnt = mail.resolve(project + '/Worker-Dev');
  const codexEnt = mail.resolve(project + '/Worker-Codex');

  const sessionId = 'root-r2-' + randomUUID();
  const parentChat = store.create({
    title: 'Worker-Dev',
    project,
    entity: 'Worker-Dev',
    cwd: dir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    nativeId: 'dev-r2',
  });
  const childChat = store.create({
    title: 'Worker-Codex',
    project,
    entity: 'Worker-Codex',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.3-astra',
    nativeId: sessionId,
  });
  const lanes = new LaneRuntime();
  const ctx = createTestManagerContext({
    cfg: {work: dir, userRoot: dir, projects: [], testMode: true, runtime: dir} as any,
    store,
    workspaceMail: mail,
    ownerTasks: tasks,
    lanes,
    patch: (cid, p) => store.update(cid, p),
    notify: () => {},
    event: (cid, type, title, body) => store.event(cid, type, title, body),
  });
  const turnEngine = createTurnEngine(ctx as any);

  const ownerMid = 'owner-' + randomUUID();
  store.enqueue(parentChat.id, ownerMid, 'Parent task', []);
  store.patchMessage(ownerMid, {status: 'completed', completionPending: false, nativeTurnId: 'dev-t-0'});
  const parentTask = tasks.bind(parentChat.id, ownerMid)!;
  const dispatcher = new Dispatcher({manualMode: true} as any, store, {specs: () => [], changed: () => {}});
  const autoMeta = dispatcher.setAutoDispatch(true);
  const stopRev = stopRevision(new OwnerStopStore(store).snapshot(childChat, {laneControl: 'open', projectControl: 'open'}))!;

  const attachWork = (key: string, status: 'sending' | 'accepted', nativeTurnId?: string) => {
    const w = mail.submit(devEnt.id, {to: codexEnt.id, key: key + '-' + randomUUID(), parent: parentTask.id, text: key}).work;
    const mid = mail.attachAutoDispatch(w.id, childChat.id, () => {}, {
      ownerConversationId: parentChat.id,
      ownerInputId: ownerMid,
      ownerTaskId: parentTask.id,
      expectedStopRevision: stopRev,
      policyUpdatedAt: 1,
      autoDispatchSince: autoMeta.since,
      cutoffWorkRowId: autoMeta.cutoffWorkRowId,
    })!;
    assert.ok(mid);
    store.patchMessage(mid, {status, ...(nativeTurnId ? {nativeTurnId} : {})});
    mail.started(store.message(mid)!);
    store.update(childChat.id, {status: 'running'});
    return {w, mid};
  };

  // G172-R2-01: Turn A completed; Turn B is in 'sending' (nativeTurnId=null); late tool from A arrives before B starts!
  const msgA = 'msg-' + randomUUID();
  store.enqueue(childChat.id, msgA, 'Prior A', []);
  store.patchMessage(msgA, {status: 'completed', completionPending: false, nativeTurnId: 'turn-A-done'});
  const {w: wB, mid: midB} = attachWork('r2-01-b', 'sending');
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: 'turn-A-done',
    item: {type: 'commandExecution', id: 'late-cmd-a', command: 'echo stale'},
  });
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-B-live'}});
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    turn: {id: 'turn-B-live', status: 'failed', error: {codexErrorInfo: 'cyberPolicy', message: 'flagged'}},
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(mail.get(wB.id).hadExternalToolCalls, false, 'late tool from completed Turn A must NOT taint sending Turn B');
  assert.equal(store.message(midB)!.nativeTurnId, 'turn-B-live');
  mail.cancel(wB.id, {reason: 'cleanup'});

  // G172-R2-06: Real lanes.deleteAgent(chatId) clears tracked tools automatically (no manual clearTurnTracking call!)
  const fakeAgent = {closed: false, close: async () => {}} as any;
  lanes.setAgent(childChat.id, fakeAgent);
  const {w: wC, mid: midC} = attachWork('r2-06-c', 'accepted', 'turn-C-abort');
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-C-abort'}});
  turnEngine.onEvent(childChat.id, 'item/completed', {
    threadId: sessionId,
    turnId: 'turn-C-abort',
    item: {type: 'commandExecution', id: 'cmd-c', command: 'dir'},
  });
  // Force-remove agent via real LaneRuntime.deleteAgent without turn/completed
  assert.equal(lanes.deleteAgent(childChat.id, fakeAgent), true);
  store.update(childChat.id, {status: 'waiting_owner'});
  store.patchMessage(midC, {status: 'failed'});
  mail.finished(store.message(midC)!, 'failed');
  mail.cancel(wC.id, {reason: 'cleanup'});

  // Next turn D without turn/started should see undefined (proving C's entry was cleared by lanes.deleteAgent)
  const {w: wD} = attachWork('r2-06-d', 'accepted', 'turn-D-unobserved');
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    turn: {id: 'turn-D-unobserved', status: 'failed', error: {codexErrorInfo: 'cyberPolicy', message: 'flagged'}},
  });
  await new Promise((r) => setTimeout(r, 40));
  const wDAfter = mail.get(wD.id);
  assert.equal(wDAfter.failureKind, 'cyberPolicy');
  assert.equal(
    wDAfter.hadExternalToolCalls,
    undefined,
    'G172-R2-07: unobserved turn (no turn/started) must remain undefined rather than claiming false',
  );
  assert.ok(
    !wDAfter.reason.includes('before external commands ran'),
    'unknown tool state must NOT claim abort happened before external commands',
  );
  mail.cancel(wD.id, {reason: 'cleanup'});

  // G172-R2-07: item/started (without item/completed) BEFORE cyberPolicy abort MUST mark hadExternalToolCalls=true!
  const {w: wE} = attachWork('r2-07-e', 'accepted', 'turn-E-started');
  turnEngine.onEvent(childChat.id, 'turn/started', {threadId: sessionId, turn: {id: 'turn-E-started'}});
  turnEngine.onEvent(childChat.id, 'item/started', {
    threadId: sessionId,
    turnId: 'turn-E-started',
    item: {type: 'commandExecution', id: 'cmd-started-only'},
  });
  turnEngine.onEvent(childChat.id, 'turn/completed', {
    threadId: sessionId,
    turn: {id: 'turn-E-started', status: 'failed', error: {codexErrorInfo: 'cyberPolicy', message: 'flagged'}},
  });
  await new Promise((r) => setTimeout(r, 40));
  const wEAfter = mail.get(wE.id);
  assert.equal(wEAfter.failureKind, 'cyberPolicy');
  assert.equal(wEAfter.hadExternalToolCalls, true, 'item/started external tool without item/completed must record hadExternalToolCalls=true');
  assert.ok(!wEAfter.reason.includes('before external commands ran'));
});

test('G172-R1-08: short 2-line and 3-line SystemMessage stay non-compact with inline formatting; 4-line switches to compact', () => {
  const twoLine = 'First line with **bold**\nSecond line';
  const twoHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SystemMessage, {
        source: 'chat',
        messageId: 'short-2-line',
        text: twoLine,
        children: React.createElement('p', null, 'First line with ', React.createElement('strong', null, 'bold'), ' Second line'),
      }),
    ),
  );
  assert.ok(twoHtml.includes('data-collapsed="false"'), '2-line notice must NOT collapse');
  assert.ok(!twoHtml.includes('system-message-readable'), 'non-compact notice must not render sr-only preview');
  assert.ok(twoHtml.includes('<strong>bold</strong>'), '2-line notice must keep formatted children');

  const threeLine = 'Line 1\nLine 2\nLine 3';
  const threeHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SystemMessage, {
        source: 'chat',
        messageId: 'short-3-line',
        text: threeLine,
        children: React.createElement('p', null, threeLine),
      }),
    ),
  );
  assert.ok(threeHtml.includes('data-collapsed="false"'), '3-line notice (2 newlines) must NOT collapse');

  const fourLine = 'Line 1\nLine 2\nLine 3\nLine 4';
  const fourHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SystemMessage, {
        source: 'chat',
        messageId: 'short-4-line',
        text: fourLine,
        children: React.createElement('p', null, fourLine),
      }),
    ),
  );
  assert.ok(fourHtml.includes('data-collapsed="true"'), '4-line notice (3 newlines) must collapse');
});
