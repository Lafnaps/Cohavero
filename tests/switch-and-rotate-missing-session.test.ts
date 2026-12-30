import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {setImmediate as waitForImmediate} from 'node:timers/promises';
import {zstdCompressSync} from 'node:zlib';
import {bindingToken, entities, header, profiles} from '../src/catalog.ts';
import {Capacity, normalizeWindows} from '../src/capacity.ts';
import {prepareCodexNativeFileAsync} from '../src/codex-native-write.ts';
import type {Config} from '../src/config.ts';
import type {CurrentSessionObservation} from '../src/current-session.ts';
import {createAccountOps} from '../src/manager-account-ops.ts';
import {handleManagerChatSettingsRoute} from '../src/manager-chat-settings-routes.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {createWorkspaceDispatch} from '../src/manager-dispatch-loop.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {SYSTEM_SENDER_TASK} from '../src/system-facts.ts';
import {verifySavedNativeSessionAsync} from '../src/native-session-verify.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {executeRotateSession, inspectRotateSession} from '../src/session-rotate.ts';
import {Store} from '../src/store.ts';
import {
  executeSwitchEngine,
  inspectSwitchEngineOptions,
  inspectSwitchEngineOptionsAsync,
  verifySavedNativeSessionOnDisk,
  type SwitchEngineSessionMode,
} from '../src/switch-engine.ts';
import type {Agent, Conversation, Engine, EntitySpec, Profile} from '../src/types.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {createTestManagerContext} from './manager-test-context.ts';

const engines = ['codex', 'claude', 'gemini'] as const;
const ids = {
  codex: '11111111-1234-4000-8000-000000000001',
  claude: '22222222-1234-4000-8000-000000000002',
  gemini: '33333333-1234-4000-8000-000000000003',
};
const inputId = 'queued-input';
const session = {controlRevision: 'rev', ownership: {mode: 'saved'}} as CurrentSessionObservation;
const blocked = {status: 409, notAccepted: true};

function fixture(t: TestContext, active: Engine = 'codex') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-recovery-'));
  const databasePath = path.join(root, 'workspace.sqlite');
  const store = new Store(databasePath);
  t.after(() => {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  });
  const userRoot = path.join(root, 'profiles');
  const gemini = {id: '.gemini', path: path.join(root, 'custom'), appDataDir: 'app', model: 'gemini', effort: 'low'};
  const cfg = {databasePath, userRoot, runtime: root, projects: path.join(root, 'projects'), cache: path.join(root, 'cache'),
    gemini: process.execPath, geminiProfiles: [gemini]} as Config;
  const profiles: Profile[] = engines.map((engine) => ({
    engine, id: '.' + engine, model: engine, effort: 'low', hasLogin: true,
    path: engine === 'gemini' ? gemini.path : path.join(userRoot, '.' + engine),
    ...(engine === 'gemini' ? {geminiAppDataDir: gemini.appDataDir} : {}),
  }));
  const profile = (engine: Engine) => profiles.find((p) => p.engine === engine)!;
  for (const p of profiles) fs.mkdirSync(p.path, {recursive: true});
  const charter = path.join(root, 'Agent.md');
  const spec: EntitySpec = {
    project: '11111111-1111-4111-8111-111111111111', entity: 'Agent', title: 'Agent',
    cwd: root, charter, memory: '', restore: '',
    engines: Object.fromEntries(engines.map((engine) => [
      engine, {profile: profile(engine).id, model: engine, sessionId: ids[engine], filter: ''},
    ])) as EntitySpec['engines'],
  };
  fs.writeFileSync(charter, [
    '---', ...engines.flatMap((e) => [`${e}_home_profile: .${e}`, `${e}_session_id: ${ids[e]}`]),
    '---', 'Agent instructions', '',
  ].join('\n'));
  const saved = (engine: Engine) => ({
    profile: profile(engine).id, model: engine, nativeId: ids[engine], savedAt: '2026-01-01T00:00:00Z',
  });
  const {id: chatId} = store.create({
    cwd: root, project: spec.project, entity: spec.entity,
    engine: active, profile: profile(active).id, model: active, nativeId: ids[active],
    canonicalBinding: bindingToken(spec, active), savedSessionsByEngine: {[active]: saved(active)},
    status: 'failed', error: 'Native history missing',
  });
  const chat = () => store.get(chatId);
  const params = {
    store, cfg, chatId, isBusy: () => false, entitySpec: () => spec, allProfiles: () => profiles,
    readCurrentSession: async () => session, closeIdleAgent: async () => {}, refreshCatalog: () => {},
  };
  const request = (target: Engine, mode: SwitchEngineSessionMode = 'fresh') => ({
    targetEngine: target, targetProfile: profile(target).id, targetModel: target, preserveSessionMode: mode,
  });
  const switchOptions = () => inspectSwitchEngineOptions({store, cfg, chat: chat(), spec, profiles, busy: false, session});
  const rotateOptions = () => inspectRotateSession({store, cfg, chat: chat(), busy: false, session});
  const queue = (role: 'user' | 'system') => {
    store.enqueue(chatId, inputId, 'Deliver this once', [], {role});
    if (role === 'system') {
      new WorkspaceMail(store);
      const work = {id: 'work-item', conversationId: chatId, messageId: inputId};
      const attempt = {id: inputId, workId: work.id, conversationId: chatId, status: 'queued'};
      store.db.prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?,?,?)')
        .run(work.id, 'source', 'intent', 'target', null, 'dispatched', JSON.stringify(work));
      store.db.prepare('INSERT INTO workspace_attempts VALUES(?,?,?)').run(inputId, work.id, JSON.stringify(attempt));
      store.patchMessage(inputId, {sender: 'Dispatcher', workId: 'work-item', purpose: 'workspace_work'});
    }
  };
  const journal = () => store.db.prepare('SELECT * FROM message_journal WHERE id=?').get(inputId);
  const writeNative = (engine: Engine, compressed = false) => {
    const base = profile(engine).path;
    const id = ids[engine];
    const file = engine === 'codex'
      ? path.join(base, 'sessions', '2026', `rollout-test-${id}.jsonl${compressed ? '.zst' : ''}`)
      : engine === 'claude'
        ? path.join(base, 'projects', 'demo', id + '.jsonl')
        : path.join(base, gemini.appDataDir, 'conversations', id + '.db');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    if (engine === 'gemini') {
      const db = new DatabaseSync(file);
      try { db.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, body TEXT)'); }
      finally { db.close(); }
      return file;
    }
    const row = engine === 'codex' ? {type: 'session_meta', payload: {id}} : {sessionId: id};
    const bytes = Buffer.from(JSON.stringify(row) + '\n');
    fs.writeFileSync(file, compressed ? zstdCompressSync(bytes) : bytes);
    return file;
  };
  return {store, cfg, chatId, chat, charter, spec, profile, saved, params, request,
    writeNative, queue, journal, switchOptions, rotateOptions};
}

for (const engine of engines) {
  const active = engine === 'codex' ? 'claude' : 'codex';
  test(`${engine}: resume refuses a missing charter binding before closing the agent or writing state`, async (t) => {
    const f = fixture(t, active);
    const before = f.chat();
    const charter = fs.readFileSync(f.charter);
    const changes = () => f.store.db.prepare('SELECT total_changes() AS n').get();
    const writes = changes();
    const option = f.switchOptions().options.find((o) => o.engine === engine)!.profiles[0];
    assert.equal(option.hasSavedSession, false);
    assert.equal('savedSessionId' in option, false);
    assert.equal(option.missingSavedSessionId, ids[engine]);
    assert.equal(option.savedSessionUnavailableReason, 'missing');
    await assert.rejects(executeSwitchEngine({
      ...f.params, request: f.request(engine, 'resume_saved'),
      closeIdleAgent: async () => assert.fail('Should not close the agent'),
    }), {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason: 'missing', message: /new session/i});
    assert.deepEqual(changes(), writes);
    assert.deepEqual(f.chat(), before);
    assert.deepEqual(fs.readFileSync(f.charter), charter);
  });

  for (const compressed of engine === 'codex' ? [false, true] : [false]) {
    test(`${engine}: resume accepts a verified ${compressed ? 'compressed' : 'native'} session without changing its file`, async (t) => {
      const f = fixture(t, active);
      const file = f.writeNative(engine, compressed);
      const bytes = fs.readFileSync(file);
      f.store.update(f.chatId, {savedSessionsByEngine: {[engine]: f.saved(engine)}});
      f.spec.engines[engine].sessionId = '';
      const option = f.switchOptions().options.find((o) => o.engine === engine)!.profiles[0];
      assert.equal(option.hasSavedSession, true);
      assert.equal(option.savedSessionId, ids[engine]);
      assert.equal(option.missingSavedSessionId, undefined);
      const result = await executeSwitchEngine({...f.params, request: f.request(engine, 'resume_saved')});
      assert.equal(result.conversation.nativeId, ids[engine]);
      assert.equal(result.conversation.newNative, false);
      assert.deepEqual(fs.readFileSync(file), bytes);
      if (compressed) assert.equal(fs.existsSync(file.slice(0, -4)), false);
    });
  }
}

for (const [engine, issue, reason] of [
  ['codex', 'corrupt', 'invalid'], ['codex', 'duplicate', 'ambiguous'], ['codex', 'symlink', 'invalid'],
  ['claude', 'duplicate', 'ambiguous'], ['gemini', 'directory', 'invalid'],
] as const) {
  test(`${engine}: ${issue} history cannot be selected or resumed`, async (t) => {
    const f = fixture(t, engine === 'codex' ? 'claude' : 'codex');
    const p = f.profile(engine);
    if (issue === 'symlink') {
      const target = path.join(p.path, 'archive');
      fs.mkdirSync(target);
      fs.symlinkSync(target, path.join(p.path, 'sessions'), 'junction');
    } else {
      const file = f.writeNative(engine);
      if (issue === 'duplicate') {
        const other = path.join(path.dirname(file), 'other');
        fs.mkdirSync(other);
        fs.copyFileSync(file, path.join(other, path.basename(file)));
      } else if (issue === 'corrupt') {
        fs.writeFileSync(file, JSON.stringify({type: 'session_meta', payload: {id: ids.claude}}));
      } else {
        fs.unlinkSync(file);
        fs.mkdirSync(file);
      }
    }
    const option = f.switchOptions().options.find((o) => o.engine === engine)!.profiles[0];
    assert.equal(option.hasSavedSession, false);
    assert.equal(option.savedSessionUnavailableReason, reason);
    assert.equal(option.missingSavedSessionId, ids[engine]);
    assert.equal('savedSessionId' in option, false);
    await assert.rejects(executeSwitchEngine({...f.params, request: f.request(engine, 'resume_saved')}),
      {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason});
  });
}

test('switch rechecks the saved file after close and leaves DB and charter intact on disappearance', async (t) => {
  const f = fixture(t, 'claude');
  const file = f.writeNative('codex');
  const before = f.chat();
  const charter = fs.readFileSync(f.charter);
  await assert.rejects(executeSwitchEngine({
    ...f.params, request: f.request('codex', 'resume_saved'), closeIdleAgent: async () => fs.unlinkSync(file),
  }), {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason: 'missing'});
  assert.deepEqual(f.chat(), before);
  assert.equal(f.store.messages(f.chatId).length, 0);
  assert.deepEqual(fs.readFileSync(f.charter), charter);
});

test('switch route returns the lookup reason when a previously offered session was archived', async (t) => {
  const f = fixture(t, 'claude');
  f.store.update(f.chatId, {savedSessionsByEngine: {codex: f.saved('codex')}});
  const file = f.writeNative('codex');
  assert.equal(f.switchOptions().options.find((o) => o.engine === 'codex')!.profiles[0].hasSavedSession, true);
  fs.unlinkSync(file);
  const ctx = createTestManagerContext({
    cfg: f.cfg, store: f.store, allProfiles: f.params.allProfiles, entitySpec: f.params.entitySpec,
    body: async () => f.request('codex', 'resume_saved'),
    notify: () => assert.fail('Unexpected notification'),
  });
  let status = 0;
  let response = '';
  const res = {
    writeHead: (code: number) => { status = code; },
    end: (body: Buffer) => { response = body.toString(); },
  } as unknown as http.ServerResponse;
  await handleManagerChatSettingsRoute({method: 'POST'} as http.IncomingMessage, res,
    ['api', 'conversations', f.chatId, 'switch-engine'], f.chatId, f.chat(), ctx);
  assert.equal(status, 409);
  const body = JSON.parse(response);
  assert.equal(body.code, 'SAVED_SESSION_UNAVAILABLE');
  assert.equal(body.reason, 'missing');
  assert.equal(body.notAccepted, true);
  assert.equal(f.chat().nativeId, ids.claude);
});

test('fresh switch drops dead outgoing and target pointers, preserving other bindings and queued work', async (t) => {
  const f = fixture(t);
  f.store.update(f.chatId, {savedSessionsByEngine: {claude: f.saved('claude'), gemini: f.saved('gemini')}});
  f.queue('system');
  const before = f.journal();
  assert.equal(f.switchOptions().allowed, true);
  const result = await executeSwitchEngine({...f.params, request: f.request('claude')});
  const saved = result.conversation.savedSessionsByEngine!;
  assert.equal(saved.codex?.nativeId, null);
  assert.equal(saved.claude, undefined);
  assert.deepEqual(saved.gemini, f.saved('gemini'));
  assert.equal(header(f.charter).claude_session_id, '');
  assert.equal(header(f.charter).codex_session_id, '');
  assert.equal(result.conversation.status, 'idle');
  assert.equal(result.conversation.error, null);
  assert.equal(result.conversation.newNative, true);
  assert.equal(result.queuedInputsPending, true);
  assert.deepEqual(f.journal(), before);
});

async function assertBothBlocked(f: ReturnType<typeof fixture>) {
  const before = f.chat();
  const journal = f.journal();
  const params = {...f.params, closeIdleAgent: async () => assert.fail('Unexpected close')};
  assert.equal(f.switchOptions().allowed, false);
  assert.equal(f.rotateOptions().allowed, false);
  assert.equal(f.rotateOptions().recoveryMode, undefined);
  await assert.rejects(executeSwitchEngine({...params, request: f.request(before.engine === 'claude' ? 'codex' : 'claude')}), blocked);
  await assert.rejects(executeRotateSession(params), blocked);
  assert.deepEqual(f.chat(), before);
  assert.deepEqual(f.journal(), journal);
}

test('active system work and pending assistant controls block both operations, including mixed queues', async (t) => {
  const f = fixture(t);
  f.queue('system');
  for (const status of ['running', 'sending', 'accepted', 'steering', 'steered', 'steer_uncertain']) {
    f.store.patchMessage(inputId, {status});
    await assertBothBlocked(f);
  }
  f.store.enqueue(f.chatId, 'queued-user', 'Also waiting', []);
  await assertBothBlocked(f);
  f.store.patchMessage(inputId, {status: 'queued'});
  assert.equal(f.rotateOptions().queuedMessagesCount, 2);
  f.store.enqueue(f.chatId, 'unfinished-control', 'Reply', [], {role: 'assistant'});
  f.store.patchMessage('unfinished-control', {status: 'completed', completionPending: true});
  await assertBothBlocked(f);
});

test('a queued user message still blocks a healthy, released or running lane', async (t) => {
  const f = fixture(t);
  f.queue('user');
  f.store.update(f.chatId, {status: 'completed', error: null});
  const file = f.writeNative('codex');
  assert.equal(f.rotateOptions().reason,
    'This chat has unfinished or queued messages; wait for them to finish or clear the queue.');
  await assertBothBlocked(f);
  fs.unlinkSync(file);
  await assertBothBlocked(f);
  f.store.update(f.chatId, {status: 'failed', released: true});
  await assertBothBlocked(f);
  f.store.update(f.chatId, {released: false, currentExecution: {phase: 'running'} as Conversation['currentExecution']});
  await assertBothBlocked(f);
});

test('invalid IDs and ambiguous files cannot establish missing history for recovery', async (t) => {
  const f = fixture(t);
  f.queue('user');
  for (const engine of engines) {
    const check = verifySavedNativeSessionOnDisk(f.profile(engine), 'invalid');
    assert.ok(!check.available && check.reason === 'invalid' && check.detail);
  }
  f.store.update(f.chatId, {nativeId: 'invalid'});
  await assertBothBlocked(f);
  f.store.update(f.chatId, {nativeId: ids.codex});
  const file = f.writeNative('codex');
  fs.copyFileSync(file, path.join(path.dirname(file), `rollout-other-${ids.codex}.jsonl`));
  await assertBothBlocked(f);
});

for (const engine of engines) {
  test(`${engine}: existing native history blocks queued recovery even on a failed lane`, async (t) => {
    const f = fixture(t, engine);
    f.queue('system');
    f.writeNative(engine);
    await assertBothBlocked(f);
  });

  for (const role of ['system', 'user'] as const) {
    test(`${engine}: rotation recovers a missing file and preserves unstarted ${role} input`, async (t) => {
      const f = fixture(t, engine);
      f.queue(role);
      const before = f.journal();
      const input = f.store.message(inputId);
      const view = f.rotateOptions();
      assert.equal(view.allowed, true);
      assert.equal(view.recoveryMode, 'missing_native_file');
      assert.equal(view.queuedMessagesCount, 1);
      assert.equal(view.current.supportsFileArchive, engine !== 'gemini');
      assert.equal(view.current.canRemoveFile, false);
      const result = await executeRotateSession({
        ...f.params, request: {removeNativeFile: true, expectedNativeId: ids[engine], expectedRevision: view.controlRevision},
      });
      assert.equal(result.queuedInputsPending, true);
      assert.equal(result.rotated.fileRetainedReason, 'native_file_absent');
      assert.equal(result.rotated.fileRemoved, false);
      assert.equal(result.rotated.archiveFile, null);
      assert.equal(result.rotated.charterUpdated, true);
      assert.equal(header(f.charter)[engine + '_session_id'], '');
      const chat = f.chat();
      assert.equal(chat.nativeId, null);
      assert.equal(chat.newNative, true);
      assert.equal(chat.status, 'idle');
      assert.equal(chat.error, null);
      assert.equal(chat.savedSessionsByEngine?.[engine], undefined);
      assert.equal(JSON.parse(chat.canonicalBinding!)[1], '');
      assert.equal(chat.rotatedNativeSessions?.[0].nativeId, ids[engine]);
      assert.deepEqual(f.journal(), before);
      assert.deepEqual(f.store.message(inputId), input);
    });
  }
}

test('switch refuses queued recovery if the missing current session reappears during close', async (t) => {
  const f = fixture(t);
  f.queue('system');
  await assert.rejects(executeSwitchEngine({
    ...f.params, request: f.request('claude'), closeIdleAgent: async () => { f.writeNative('codex'); },
  }), blocked);
  assert.equal(f.chat().nativeId, ids.codex);
  assert.equal(f.store.message(inputId)?.status, 'queued');
});

for (const stage of ['close', 'transaction'] as const) {
  for (const change of ['sending', 'file reappears'] as const) {
    test(`rotation rechecks recovery at ${stage} when ${change}`, async (t) => {
      const f = fixture(t, 'gemini');
      f.queue('system');
      const charter = fs.readFileSync(f.charter);
      const alter = () => {
        if (change === 'sending') f.store.patchMessage(inputId, {status: 'sending'});
        else f.writeNative('gemini');
      };
      await assert.rejects(executeRotateSession({
        ...f.params,
        closeIdleAgent: async () => { if (stage === 'close') alter(); },
        assertNoHygieneBarrier: () => { if (stage === 'transaction') alter(); },
      }), blocked);
      assert.equal(f.chat().nativeId, ids.gemini);
      assert.equal(f.chat().status, 'failed');
      assert.deepEqual(fs.readFileSync(f.charter), charter);
    });
  }
}

for (const action of ['rotate-session', 'switch-engine'] as const) {
  for (const admission of ['ready', 'stopped', 'ineligible'] as const) {
    test(`${action} route schedules a pump only for dispatchable work (${admission})`, async (t) => {
      const f = fixture(t);
      const {store, cfg, chatId} = f;
      const workspaceMail = new WorkspaceMail(store);
      const ownerStops = new OwnerStopStore(store);
      f.queue(admission === 'ineligible' ? 'system' : 'user');
      if (admission === 'stopped') {
        const stop = ownerStops.transitionLane(chatId, {
          scope: 'lane', targetId: chatId, expectedRevision: 0, operationId: 'stop-before-recovery',
          action: 'stop', at: '2026-01-01T00:00:00Z',
        });
        assert.equal(stop.status, 'applied');
      }
      const calls: string[] = [];
      const ctx = createTestManagerContext({
        cfg, store, workspaceMail, ownerStops, ownerTasks: new OwnerTasks(store, workspaceMail),
        allProfiles: f.params.allProfiles, entitySpec: f.params.entitySpec,
        body: async () => action === 'switch-engine' ? f.request('claude') : {},
        notify: (id) => { calls.push('notify:' + id); },
        turnEngine: {pump: async (id) => { calls.push('pump:' + id); }},
      });
      const req = {method: 'POST'} as http.IncomingMessage;
      const res = {
        writeHead: (code: number) => assert.equal(code, 200),
        end: (body: Buffer) => assert.equal(JSON.parse(body.toString()).queuedInputsPending, true),
      } as unknown as http.ServerResponse;
      await handleManagerChatSettingsRoute(req, res, ['api', 'conversations', chatId, action], chatId, f.chat(), ctx);
      assert.deepEqual(calls, ['notify:' + chatId]);
      await waitForImmediate();
      assert.deepEqual(calls, admission === 'ready' ? ['notify:' + chatId, 'pump:' + chatId] : ['notify:' + chatId]);
      assert.equal(store.message(inputId)?.status, 'queued');
      if (admission === 'stopped') {
        assert.equal(f.chat().status, 'paused_by_owner');
      }
    });
  }
}

test('resume_saved rejects with 409 when no saved session ID exists for target profile', async (t) => {
  const f = fixture(t, 'claude');
  f.store.update(f.chatId, {savedSessionsByEngine: {}});
  f.spec.engines.codex.sessionId = '';
  await assert.rejects(
    executeSwitchEngine({
      ...f.params,
      request: f.request('codex', 'resume_saved'),
      closeIdleAgent: async () => assert.fail('Should not close the agent'),
    }),
    {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason: 'missing'},
  );
  assert.equal(f.chat().engine, 'claude');
  assert.equal(f.chat().nativeId, ids.claude);
});

test('missing profile root directory fails closed as invalid and blocks queued recovery', async (t) => {
  const f = fixture(t, 'codex');
  f.queue('user');
  fs.rmSync(f.profile('codex').path, {recursive: true, force: true});
  const check = verifySavedNativeSessionOnDisk(f.profile('codex'), ids.codex);
  assert.ok(!check.available && check.reason === 'invalid');
  await assertBothBlocked(f);
});

test('gemini rotation blocks queued recovery when geminiProfiles entry is missing or duplicated', async (t) => {
  const f = fixture(t, 'gemini');
  f.queue('user');
  const orig = f.cfg.geminiProfiles!;
  f.cfg.geminiProfiles = [];
  assert.equal(f.rotateOptions().allowed, false);
  await assert.rejects(executeRotateSession(f.params), blocked);
  f.cfg.geminiProfiles = [orig[0], {...orig[0]}];
  assert.equal(f.rotateOptions().allowed, false);
  await assert.rejects(executeRotateSession(f.params), blocked);
});

type RecoveryFixture = ReturnType<typeof fixture>;
function optionsParams(f: RecoveryFixture) {
  return {...f.params, chat: f.chat(), spec: f.spec, profiles: f.params.allProfiles(), busy: false, session};
}

async function assertUnavailable(f: RecoveryFixture, engine: Engine, reason = 'invalid') {
  for (const options of [f.switchOptions(), await inspectSwitchEngineOptionsAsync(optionsParams(f))]) {
    const option = options.options.find(o => o.engine === engine)!.profiles[0];
    assert.equal(option.hasSavedSession, false);
    assert.equal(option.savedSessionId, undefined);
    assert.equal(option.savedSessionUnavailableReason, reason);
  }
  await assert.rejects(executeSwitchEngine({...f.params, request: f.request(engine, 'resume_saved'),
    closeIdleAgent: async () => assert.fail('Invalid resume reached agent shutdown')}),
    {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason});
}

for (const stage of ['initial', 'during close'] as const) {
  test('switch refuses an external run ' + stage, async t => {
    const f = fixture(t);
    const external: CurrentSessionObservation = {...session,
      execution: {kind: 'external_run', state: 'observed', reason: 'external'}};
    const unknown: CurrentSessionObservation = {...session, ownership: {mode: 'unknown', reason: 'unknown'}};
    for (const observation of [external, unknown, {...external, execution: {...external.execution, kind: 'unknown' as const}}]) {
      assert.equal(inspectSwitchEngineOptions({...optionsParams(f), session: observation}).allowed, false);
    }
    const before = f.chat();
    let closed = false;
    await assert.rejects(executeSwitchEngine({...f.params, request: f.request('claude'),
      readCurrentSession: async () => stage === 'initial' || closed ? external : session,
      closeIdleAgent: async () => { closed = true; }}), {...blocked, message: /external terminal/});
    assert.equal(closed, stage === 'during close');
    assert.deepEqual(f.chat(), before);
  });
}

for (const issue of ['empty', 'json', 'corrupt', 'truncated'] as const) {
  test('Gemini database validation rejects ' + issue, async t => {
    const f = fixture(t);
    const file = f.writeNative('gemini');
    if (issue === 'empty') fs.truncateSync(file);
    if (issue === 'json') fs.writeFileSync(file, JSON.stringify({body: 'a'.repeat(150)}));
    if (issue === 'corrupt') {
      const bytes = fs.readFileSync(file);
      bytes.fill(0xff, 100, 160);
      fs.writeFileSync(file, bytes);
    }
    if (issue === 'truncated') fs.truncateSync(file, 150);
    await assertUnavailable(f, 'gemini');
  });
}

for (const issue of ['empty', 'missing id', 'corrupt', 'truncated', 'mismatched', 'two fields'] as const) {
  test('Claude transcript validation rejects ' + issue, async t => {
    const f = fixture(t);
    const file = f.writeNative('claude');
    if (issue === 'empty') fs.writeFileSync(file, '\n \r\n');
    if (issue === 'missing id') fs.writeFileSync(file, '{}\n');
    if (issue === 'corrupt') fs.writeFileSync(file, 'invalid\n' + fs.readFileSync(file, 'utf8'));
    if (issue === 'truncated') fs.appendFileSync(file, '{"message":');
    if (issue === 'mismatched') fs.appendFileSync(file, JSON.stringify({sessionId: ids.codex}));
    if (issue === 'two fields') fs.appendFileSync(file, JSON.stringify({sessionId: ids.claude, session_id: ids.codex}));
    await assertUnavailable(f, 'claude');
  });
}

test('Claude accepts an exact session_id on a later record and a valid final line without newline', async t => {
  const f = fixture(t);
  const id = 'abcdef00-1234-4000-8000-000000000001';
  const file = f.writeNative('claude');
  fs.writeFileSync(path.join(path.dirname(file), id + '.jsonl'), '{}\n\n' + JSON.stringify({session_id: id.toUpperCase()}));
  f.spec.engines.claude.sessionId = id;
  assert.equal((await executeSwitchEngine({...f.params, request: f.request('claude', 'resume_saved')})).conversation.nativeId, id);
});

for (const issue of ['conflict', 'other stem', 'damaged duplicate', 'bad tail', 'compressed bad tail'] as const) {
  test('Codex saved session rejects ' + issue, async t => {
    const f = fixture(t, 'claude');
    const file = f.writeNative('codex');
    const valid = fs.readFileSync(file);
    const broken = Buffer.concat([valid, Buffer.from('{"payload":')]);
    if (issue === 'conflict') fs.writeFileSync(file + '.zst', zstdCompressSync(Buffer.concat([valid, Buffer.from('{}\n')])));
    if (issue === 'other stem') fs.writeFileSync(file.replace('rollout-test', 'rollout-alt') + '.zst', zstdCompressSync(valid));
    if (issue === 'damaged duplicate') {
      fs.unlinkSync(file);
      f.writeNative('codex', true);
      fs.writeFileSync(file.replace('rollout-test', 'rollout-alt') + '.zst', 'bad');
    }
    if (issue === 'bad tail') fs.writeFileSync(file, broken);
    if (issue === 'compressed bad tail') {
      fs.unlinkSync(file);
      fs.writeFileSync(file + '.zst', zstdCompressSync(broken));
    }
    await assertUnavailable(f, 'codex', issue === 'damaged duplicate' ? 'ambiguous' : 'invalid');
  });
}

test('async inspection and resume stream equal Codex siblings and yield before completion', async t => {
  const f = fixture(t, 'claude');
  const file = f.writeNative('codex');
  fs.appendFileSync(file, (JSON.stringify({text: 'a'.repeat(2048)}) + '\n').repeat(1500));
  fs.writeFileSync(file + '.zst', zstdCompressSync(fs.readFileSync(file)));
  const read = fs.readFileSync;
  let syncReads = 0;
  t.mock.method(fs, 'readFileSync', (name: string, ...args: []) => {
    if (name === file || name === file + '.zst') syncReads++;
    return read(name, ...args);
  });
  const create = fs.createReadStream;
  let streams = 0;
  t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof create>) => {
    assert.equal(f.store.db.isTransaction, false);
    streams++;
    return create(...args);
  });
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const view = await inspectSwitchEngineOptionsAsync(optionsParams(f));
  assert.equal(yielded, true);
  assert.equal(view.options.find(o => o.engine === 'codex')!.profiles[0].hasSavedSession, true);
  const switched = await executeSwitchEngine({...f.params, request: f.request('codex', 'resume_saved')});
  assert.equal(switched.conversation.nativeId, ids.codex);
  assert.equal(syncReads, 0);
  assert.equal(streams, 6);
});

for (const change of ['stamp', 'sibling', 'new archive', 'removed archive', 'profile removed'] as const) {
  test('resume transaction rejects changed Codex ' + change, async t => {
    const f = fixture(t, 'claude');
    const file = f.writeNative('codex');
    if (change === 'removed archive') f.writeNative('codex', true);
    const before = f.chat();
    await assert.rejects(executeSwitchEngine({...f.params, request: f.request('codex', 'resume_saved'),
      assertNoHygieneBarrier: target => {
        if (target?.engine !== 'codex') return;
        if (change === 'stamp') fs.appendFileSync(file, '{}\n');
        if (change === 'sibling') fs.copyFileSync(file, file.replace('rollout-test', 'rollout-second'));
        if (change === 'new archive') f.writeNative('codex', true);
        if (change === 'removed archive') fs.unlinkSync(file + '.zst');
        if (change === 'profile removed') fs.rmSync(f.profile('codex').path, {recursive: true});
      }}), {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason: change === 'sibling' ? 'ambiguous' : 'invalid'});
    assert.deepEqual(f.chat(), before);
  });
}

for (const engine of engines) {
  for (const link of ['storage', 'nested', 'file'] as const) {
    test(engine + ' rejects ' + link + ' links for resume and both recovery paths', async t => {
      const f = fixture(t, engine);
      f.queue('user');
      const file = f.writeNative(engine);
      if (link === 'file') {
        // Model the Windows link bit without requiring file symlink privilege.
        const stat = fs.lstatSync;
        const asyncStat = fs.promises.lstat;
        const linked = <T extends fs.Stats | fs.BigIntStats>(name: fs.PathLike, st: T) =>
          name === file ? Object.assign(st, {isSymbolicLink: () => true}) : st;
        t.mock.method(fs, 'lstatSync', (name: fs.PathLike, opts: {bigint: true}) => linked(name, stat(name, opts)));
        t.mock.method(fs.promises, 'lstat', async (name: fs.PathLike, opts: {bigint: true}) => linked(name, await asyncStat(name, opts)));
      } else {
        const dir = link === 'nested' ? path.dirname(file) : path.dirname(path.dirname(file));
        const moved = dir + '-real';
        fs.renameSync(dir, moved);
        fs.symlinkSync(moved, dir, 'junction');
      }
      await assertBothBlocked(f);
      f.store.patchMessage(inputId, {status: 'completed'});
      f.store.update(f.chatId, {model: 'different'});
      await assertUnavailable(f, engine);
    });
  }
}

test('an inaccessible nested transcript directory never establishes absence', async t => {
  const f = fixture(t);
  f.queue('user');
  const dir = path.join(f.profile('codex').path, 'sessions', 'nested');
  fs.mkdirSync(dir, {recursive: true});
  const read = fs.readdirSync;
  const readAsync = fs.promises.readdir;
  const check = (name: fs.PathLike) => {
    if (name === dir) throw Object.assign(Error('access denied'), {code: 'EACCES'});
  };
  t.mock.method(fs, 'readdirSync', (name: fs.PathLike, opts: {withFileTypes: true}) => { check(name); return read(name, opts); });
  t.mock.method(fs.promises, 'readdir', async (name: fs.PathLike, opts: {withFileTypes: true}) => { check(name); return readAsync(name, opts); });
  await assertBothBlocked(f);
  assert.equal(f.switchOptions().options[0].profiles[0].savedSessionUnavailableReason, 'invalid');
});

for (const issue of ['nativeTurnId', 'turnIdentity', 'pendingInputId', 'currentInputId', 'uncertain', 'uncertain draft',
  'started', 'finished', 'attempt native id', 'missing attempt', 'uncertain attempt', 'prior uncertain',
  'work status', 'work binding', 'dispatch started', 'dispatch native id', 'dispatch state'] as const) {
  test('mixed queue rejects ' + issue + ' for both operations', async t => {
    const f = fixture(t);
    const {store, chatId} = f;
    f.queue('system');
    store.enqueue(chatId, 'another-input', 'Waiting', []);
    if (issue === 'nativeTurnId') store.patchMessage(inputId, {nativeTurnId: 'native'});
    if (issue === 'turnIdentity') store.patchMessage(inputId, {
      turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: 'adapter', inputId},
    });
    if (issue === 'pendingInputId') store.update(chatId, {executionBinding: {
      nativeSessionId: ids.codex, engine: 'codex', profile: '.codex', executionHostId: null, pendingInputId: inputId,
    }});
    if (issue === 'currentInputId') store.update(chatId, {currentExecution: {phase: 'finished', inputId} as Conversation['currentExecution']});
    if (issue === 'uncertain') store.patchMessage(inputId, {status: 'uncertain'});
    if (issue === 'uncertain draft') store.db.prepare('INSERT INTO message_streaming_drafts VALUES(?,?,?,?,?)')
      .run(inputId, chatId, '[]', JSON.stringify({...store.message(inputId), status: 'uncertain'}), new Date().toISOString());
    if (issue === 'started' || issue === 'finished' || issue === 'attempt native id' || issue === 'uncertain attempt') {
      const field = issue === 'started' ? 'startedAt' : issue === 'finished' ? 'finishedAt' : issue === 'attempt native id' ? 'nativeTurnId' : 'status';
      store.db.prepare('UPDATE workspace_attempts SET data=json_set(data,?,?) WHERE id=?').run('$.' + field, 'uncertain', inputId);
    }
    if (issue === 'missing attempt') store.db.prepare('DELETE FROM workspace_attempts WHERE id=?').run(inputId);
    if (issue === 'prior uncertain') store.db.prepare('INSERT INTO workspace_attempts VALUES(?,?,?)')
      .run('other', 'work-item', JSON.stringify({id: 'other', workId: 'work-item', conversationId: chatId, status: 'uncertain'}));
    if (issue === 'work status') store.db.exec("UPDATE workspace_work SET status='running'");
    if (issue === 'work binding') store.db.exec("UPDATE workspace_work SET data=json_set(data,'$.messageId','other')");
    if (issue.startsWith('dispatch ')) store.patchMessage('another-input', {taskDispatch: {
      version: 1, taskId: 'task', id: 'another-input', sourceInputId: 'source', sourceTurnId: 'turn',
      state: issue === 'dispatch state' ? 'sending' : 'queued', nativeStartConfirmed: issue === 'dispatch started',
      nativeTurnId: issue === 'dispatch native id' ? 'native' : undefined,
    }});
    await assertBothBlocked(f);
  });
}

for (const engine of ['codex', 'claude'] as const) {
  test(engine + ' canonical source blocks recovery and preserves outgoing pointer', async t => {
    const f = fixture(t, engine);
    const source = '.' + engine + '-source';
    const current = f.profile(engine).path;
    f.writeNative(engine);
    fs.renameSync(current, path.join(f.cfg.userRoot, source));
    fs.mkdirSync(current);
    f.store.update(f.chatId, {canonicalBinding: JSON.stringify([f.chat().cwd, ids[engine], source])});
    f.queue('user');
    await assertBothBlocked(f);
    assert.equal(f.rotateOptions().current.effectiveProfile, source);
    f.store.patchMessage(inputId, {status: 'completed'});
    const result = await executeSwitchEngine({...f.params, request: f.request(engine === 'codex' ? 'claude' : 'codex')});
    assert.equal(result.conversation.savedSessionsByEngine?.[engine]?.nativeId, ids[engine]);
    assert.equal(header(f.charter)[engine + '_session_id'], ids[engine]);
  });
}

for (const issue of ['shared', 'linked', 'missing sibling', 'chat drift', 'execution drift'] as const) {
  test('Gemini ' + issue + ' blocks both queued recovery paths', async t => {
    const f = fixture(t, 'gemini');
    f.queue('user');
    const config = f.cfg.geminiProfiles![0];
    const drift = {path: config.path, id: config.id, appDataDir: 'other'};
    if (issue === 'shared') f.cfg.geminiProfiles!.push({...config, id: '.gemini-other'});
    if (issue === 'missing sibling') f.cfg.geminiProfiles!.push({...config, id: '.gemini-other', path: config.path + '-missing'});
    if (issue === 'linked') {
      fs.renameSync(config.path, config.path + '-real');
      fs.symlinkSync(config.path + '-real', config.path, 'junction');
    }
    if (issue === 'chat drift') f.store.update(f.chatId, {profileBinding: drift});
    if (issue === 'execution drift') f.store.update(f.chatId, {executionBinding: {
      nativeSessionId: ids.gemini, engine: 'gemini', profile: config.id, executionHostId: null, profileBinding: drift,
    }});
    await assertBothBlocked(f);
  });
}

for (const operation of ['rotate', 'switch']) {
  for (const change of ['attempt started', 'Gemini drift', 'file reappears']) {
    test(operation + ' rechecks ' + change + ' after the hygiene barrier', async t => {
      const f = fixture(t, change === 'Gemini drift' ? 'gemini' : 'codex');
      f.queue('system');
      const before = f.chat();
      const charter = fs.readFileSync(f.charter);
      const journal = f.journal();
      const params = {...f.params, assertNoHygieneBarrier: () => {
        if (change === 'file reappears') f.writeNative('codex');
        if (change === 'attempt started') f.store.db.exec("UPDATE workspace_attempts SET data=json_set(data,'$.startedAt',1)");
        if (change === 'Gemini drift') f.store.update(f.chatId, {profileBinding: {
          id: '.gemini', path: f.profile('gemini').path, appDataDir: 'other',
        }});
      }};
      await assert.rejects(operation === 'switch' ? executeSwitchEngine({...params, request: f.request('claude')})
        : executeRotateSession(params), blocked);
      assert.deepEqual(f.chat(), before);
      assert.deepEqual(f.journal(), journal);
      assert.deepEqual(fs.readFileSync(f.charter), charter);
      assert.equal(f.store.messages(f.chatId).length, 1);
    });
  }
}

for (const binding of ['saved', 'charter'] as const) {
  for (const update of ['replace', 'clear'] as const) {
    test('resume refuses ' + binding + ' ' + update + ' during close even while the old file is valid', async t => {
      const f = fixture(t);
      const file = f.writeNative('claude');
      const replacement = update === 'clear' ? '' : ids.gemini;
      if (binding === 'saved') {
        f.spec.engines.claude.sessionId = '';
        f.store.update(f.chatId, {savedSessionsByEngine: {claude: f.saved('claude')}});
      }
      const charter = fs.readFileSync(f.charter, 'utf8');
      await assert.rejects(executeSwitchEngine({...f.params, request: f.request('claude', 'resume_saved'),
        closeIdleAgent: async () => {
          if (binding === 'saved') f.store.update(f.chatId, {
            savedSessionsByEngine: replacement ? {claude: {...f.saved('claude'), nativeId: replacement}} : {},
          });
          else {
            fs.writeFileSync(f.charter, charter.replace(ids.claude, replacement));
            f.spec.engines.claude.sessionId = replacement;
          }
        }}), update === 'clear' ? {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason: 'missing'} :
          {...blocked, message: /binding changed/i});
      assert.equal(f.chat().nativeId, ids.codex);
      assert.equal(f.store.messages(f.chatId).length, 0);
      assert.equal(fs.existsSync(file), true);
      assert.equal(fs.readFileSync(f.charter, 'utf8'), binding === 'charter' ? charter.replace(ids.claude, replacement) : charter);
    });
  }
}

for (const field of ['codex_session_id', 'claude_session_id', 'codex_model', 'claude_model',
  'last_engine', 'workdir', 'claude_profile_filter']) {
  const changeField = (f: RecoveryFixture) => {
    const text = fs.readFileSync(f.charter, 'utf8');
    return field.endsWith('session_id')
      ? text.replace(ids[field.startsWith('codex') ? 'codex' : 'claude'], ids.gemini)
      : text.replace('---\n', '---\n' + field + ': ' + (field === 'last_engine' ? 'gemini' : 'changed') + '\n');
  };
  test('pre-commit charter fence rejects a concurrent ' + field + ' edit', async t => {
    const f = fixture(t);
    const before = f.chat();
    const changed = changeField(f);
    await assert.rejects(executeSwitchEngine({...f.params, request: f.request('claude'),
      closeIdleAgent: async () => fs.writeFileSync(f.charter, changed)}), blocked);
    assert.deepEqual(f.chat(), before);
    assert.equal(f.store.messages(f.chatId).length, 0);
    assert.equal(fs.readFileSync(f.charter, 'utf8'), changed);
  });
  test('post-commit charter fence preserves a concurrent ' + field + ' edit', async t => {
    const f = fixture(t);
    const changed = changeField(f);
    const transaction = f.store.transaction.bind(f.store);
    t.mock.method(f.store, 'transaction', (fn: () => unknown) => {
      const result = transaction(fn);
      if (!f.store.db.isTransaction && f.chat().engine === 'claude') fs.writeFileSync(f.charter, changed);
      return result;
    });
    const result = await executeSwitchEngine({...f.params, request: f.request('claude')});
    assert.equal(result.switched.charterUpdated, false);
    assert.equal(fs.readFileSync(f.charter, 'utf8'), changed);
  });
}

test('switch refuses a fresh entity spec with a different working directory', async t => {
  const f = fixture(t);
  await assert.rejects(executeSwitchEngine({...f.params, request: f.request('claude'),
    closeIdleAgent: async () => { f.spec.cwd = path.join(f.spec.cwd, 'other'); }}), blocked);
  assert.equal(f.chat().nativeId, ids.codex);
});

function catalogCharter(f: RecoveryFixture, fields: string[]) {
  const project = path.join(f.cfg.projects, 'Demo');
  fs.mkdirSync(path.join(project, '.cohavero'), {recursive: true});
  fs.mkdirSync(path.join(project, 'Entities'));
  fs.writeFileSync(path.join(project, '.cohavero', 'project.json'), JSON.stringify({
    schemaVersion: 1, projectId: f.spec.project, name: 'Demo', description: 'Recovery tests', revision: 1,
  }));
  const charter = path.join(project, 'Entities', 'Agent.md');
  fs.writeFileSync(charter, ['---', 'entity: Agent', 'workdir: ' + f.spec.cwd, ...fields, '---', ''].join('\n'));
  return () => entities(f.cfg)[0];
}

for (const binding of ['legacy', 'canonical source'] as const) {
  test('missing-file rotation keeps a ' + binding + ' charter admissible after reload', async t => {
    const f = fixture(t);
    f.queue('user');
    const legacy = binding === 'legacy';
    const profile = legacy ? '.codex' : '.codex-source';
    if (!legacy) fs.mkdirSync(path.join(f.cfg.userRoot, profile));
    const prefix = legacy ? '' : 'codex_';
    const entitySpec = catalogCharter(f, [
      'engine: codex', prefix + 'home_profile: ' + profile, prefix + 'session_id: ' + ids.codex,
      prefix + 'model: charter-model',
    ]);
    f.store.update(f.chatId, {canonicalBinding: bindingToken(entitySpec(), 'codex')});
    const result = await executeRotateSession({...f.params, entitySpec});
    assert.equal(result.rotated.charterUpdated, true);
    const reloaded = entitySpec();
    const h = header(reloaded.charter);
    assert.equal(h.codex_session_id, '');
    if (legacy) assert.equal(h.session_id, '');
    assert.equal(reloaded.engines.codex.profile, profile);
    assert.equal(reloaded.engines.codex.sessionId, '');
    assert.equal(bindingToken(reloaded, 'codex'), f.chat().canonicalBinding);
    createWorkspaceDispatch(recoveryContext(f)).assertCurrentEntity(f.chat());
  });
}

test('a missing canonical source is detached from the stored binding even without a charter', async t => {
  const f = fixture(t);
  const profile = '.codex-source';
  fs.mkdirSync(path.join(f.cfg.userRoot, profile));
  f.store.update(f.chatId, {canonicalBinding: JSON.stringify([f.spec.cwd, ids.codex, profile, 'source-model'])});
  await executeRotateSession({...f.params, entitySpec: () => undefined});
  assert.equal(f.chat().canonicalBinding, JSON.stringify([f.spec.cwd, '', profile, 'source-model']));
});

for (const source of ['database', 'charter'] as const) {
  test('fresh switch retains an invalid ' + source + ' pointer through departure before the first turn', async t => {
    const f = fixture(t, 'claude');
    const entitySpec = catalogCharter(f, ['codex_home_profile: .codex', 'codex_model: saved-model',
      'codex_session_id: ' + (source === 'charter' ? ids.codex : '')]);
    if (source === 'database') f.store.update(f.chatId, {savedSessionsByEngine: {codex: f.saved('codex')}});
    const file = f.writeNative('codex');
    fs.writeFileSync(file, 'unreadable');
    const params = {...f.params, entitySpec};
    const option = inspectSwitchEngineOptions({...optionsParams(f), spec: entitySpec()}).options[0].profiles[0];
    assert.equal(option.savedSessionUnavailableReason, 'invalid');
    await executeSwitchEngine({...params, request: f.request('codex')});
    assert.equal(f.chat().nativeId, null);
    assert.equal(entitySpec().engines.codex.sessionId, '');
    const retained = f.chat().savedSessionsByEngine?.codex;
    assert.equal(retained?.nativeId, ids.codex);
    if (source === 'database') assert.deepEqual(retained, f.saved('codex'));
    await executeSwitchEngine({...params, request: f.request('claude')});
    assert.deepEqual(f.chat().savedSessionsByEngine?.codex, retained);
    f.writeNative('codex');
    const resumed = await executeSwitchEngine({...params, request: f.request('codex', 'resume_saved')});
    assert.equal(resumed.conversation.nativeId, ids.codex);
    assert.equal(entitySpec().engines.codex.sessionId, ids.codex);
  });
}

test('ambiguous outgoing and invalid target history retain pointers until a verified resume', async t => {
  const f = fixture(t);
  const codex = f.writeNative('codex');
  const extra = codex.replace('rollout-test', 'rollout-alt');
  fs.copyFileSync(codex, extra);
  const claude = f.writeNative('claude');
  fs.writeFileSync(claude, 'broken');
  f.store.update(f.chatId, {savedSessionsByEngine: {claude: f.saved('claude')}});
  const first = await executeSwitchEngine({...f.params, request: f.request('claude')});
  assert.equal(first.conversation.savedSessionsByEngine?.codex?.nativeId, ids.codex);
  assert.equal(first.conversation.savedSessionsByEngine?.claude?.nativeId, ids.claude);
  assert.equal(header(f.charter).codex_session_id, ids.codex);
  fs.unlinkSync(extra);
  f.spec.engines.codex.sessionId = '';
  const second = await executeSwitchEngine({...f.params, request: f.request('codex', 'resume_saved')});
  assert.equal(second.conversation.nativeId, ids.codex);
});

function responseRecorder() {
  let status = 0;
  let body: any;
  const res = {
    writeHead: (code: number) => { status = code; },
    end: (data: Buffer) => { body = JSON.parse(data.toString()); },
  } as unknown as http.ServerResponse;
  return {res, read: () => ({status, body})};
}

function recoveryContext(f: RecoveryFixture) {
  const {store, cfg} = f;
  const workspaceMail = new WorkspaceMail(store);
  return createTestManagerContext({
    cfg, store, workspaceMail, ownerTasks: new OwnerTasks(store, workspaceMail), ownerStops: new OwnerStopStore(store),
    allProfiles: f.params.allProfiles, entitySpec: f.params.entitySpec,
    body: async () => f.request('claude'),
  });
}

async function postBinding(f: RecoveryFixture, ctx: ReturnType<typeof recoveryContext>,
  action: 'switch-engine' | 'rotate-session' | 'unarchive-native-session' | 'model') {
  const {res, read} = responseRecorder();
  await handleManagerChatSettingsRoute({method: 'POST'} as http.IncomingMessage, res,
    ['api', 'conversations', f.chatId, action], f.chatId, f.chat(), ctx);
  return read();
}

function archiveCodex(f: RecoveryFixture, compressed = false, profile = '.codex') {
  const file = f.writeNative('codex', compressed);
  const dir = path.join(f.cfg.userRoot, profile, 'archived_sessions');
  fs.mkdirSync(dir, {recursive: true});
  const archived = path.join(dir, path.basename(file).replace('-test-', '-2026-03-19T13-40-45-'));
  fs.renameSync(file, archived);
  return archived;
}

test('switch options and HTTP rejection distinguish an archived Codex target from missing history', async t => {
  const f = fixture(t, 'claude');
  const ctx = recoveryContext(f);
  const archived = archiveCodex(f, true);
  await assertUnavailable(f, 'codex', 'archived');
  const {res, read} = responseRecorder();
  const parts = ['api', 'conversations', f.chatId, 'switch-engine-options'];
  await handleConversationReadRoute({method: 'GET'} as http.IncomingMessage, res,
    new URL('http://localhost/' + parts.join('/')), parts, f.chat(), ctx);
  assert.equal(read().status, 200);
  const option = read().body.options[0].profiles[0];
  assert.equal(option.hasSavedSession, false);
  assert.equal(option.savedSessionUnavailableReason, 'archived');
  ctx.body = async () => f.request('codex', 'resume_saved');
  const response = await postBinding(f, ctx, 'switch-engine');
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'SAVED_SESSION_UNAVAILABLE');
  assert.equal(response.body.reason, 'archived');
  assert.equal(fs.existsSync(archived), true);
});

test('fresh rotation never deletes an archived Codex file, even with removal requested', async t => {
  const f = fixture(t);
  const archived = archiveCodex(f);
  const bytes = fs.readFileSync(archived);
  const view = f.rotateOptions();
  assert.equal(view.allowed, true);
  assert.equal(view.canUnarchive, true);
  assert.equal(view.current.canRemoveFile, false);
  const result = await executeRotateSession({...f.params, request: {removeNativeFile: true}});
  assert.equal(result.rotated.fileRemoved, false);
  assert.deepEqual(fs.readFileSync(archived), bytes);
});

const restoreRequest = {expectedRevision: session.controlRevision, expectedNativeId: ids.codex,
  expectedEngine: 'codex', expectedProfile: '.codex'} as const;

test('fresh rotation with archived history still notifies dependent waiting children once', async t => {
  const f = fixture(t);
  const file = archiveCodex(f);
  const ctx = recoveryContext(f);
  ctx.body = async () => ({removeNativeFile: false});
  ctx.workspaceMail.dependentWaitingChildConversations = () => [f.chatId, 'child'];
  const notify = t.mock.method(ctx, 'notify');
  assert.equal((await postBinding(f, ctx, 'rotate-session')).status, 200);
  assert.deepEqual(notify.mock.calls.map(call => call.arguments), [[f.chatId, true, true], ['child', true]]);
  assert.equal(fs.existsSync(file), true);
});

for (const mode of ['ready', 'project stop', 'late stop', 'external_run', 'unknown', 'unrelated error', 'canonical source'] as const) {
  test('unarchive route preserves the queue and only pumps authorized recovery: ' + mode, async t => {
    const f = fixture(t);
    const ctx = recoveryContext(f);
    const profile = mode === 'canonical source' ? '.codex-source' : '.codex';
    const file = archiveCodex(f, true, profile);
    f.store.update(f.chatId, {error: mode === 'unrelated error' ? 'Other' : 'CodexNativeHistoryMissing: cannot start',
      canonicalBinding: JSON.stringify([f.spec.cwd, ids.codex, profile, 'source-model'])});
    f.queue('user');
    const journal = f.journal();
    const view = f.rotateOptions();
    assert.equal(f.chat().profile, '.codex');
    assert.equal(view.canUnarchive, mode !== 'canonical source');
    assert.equal(view.current.archivedInCodex, true);
    assert.equal(view.current.effectiveProfile, profile);
    assert.equal(view.current.archivedFilePath, file);
    assert.equal(view.current.filePath, null);
    assert.equal(view.current.canRemoveFile, false);
    assert.equal(view.current.compressed, true);
    assert.equal(view.current.fileBytes, fs.statSync(file).size);
    assert.equal(typeof view.current.fileAgeDays, 'number');
    await assertBothBlocked(f);
    const pumps: string[] = [];
    ctx.turnEngine.pump = async id => { pumps.push(id); };
    ctx.isProjectStopped = () => mode === 'project stop';
    ctx.body = async () => restoreRequest;
    ctx.sessions.currentSessionForConversation = async (c, fresh, _cache, flags) => {
      assert.equal(ctx.lanes.isChanging(f.chatId), true);
      assert.equal(fresh, true);
      assert.deepEqual(flags, {ignoreOwnChanging: true, observeExternalProcesses: true});
      if (c.status === 'idle' && (mode === 'external_run' || mode === 'unknown')) {
        return {...session, execution: {kind: mode, state: 'unknown', reason: 'Blocked'}};
      }
      return session;
    };
    const notify = t.mock.method(ctx, 'notify');
    if (mode === 'canonical source') {
      const bytes = fs.readFileSync(file);
      await assert.rejects(postBinding(f, ctx, 'unarchive-native-session'), blocked);
      await waitForImmediate();
      assert.equal(ctx.lanes.isChanging(f.chatId), false);
      assert.deepEqual(pumps, []);
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.equal(fs.existsSync(path.join(f.cfg.userRoot, profile, 'sessions')), false);
      assert.equal(f.chat().status, 'failed');
      assert.equal(f.chat().error, 'CodexNativeHistoryMissing: cannot start');
      assert.deepEqual(f.journal(), journal);
      return;
    }
    const response = await postBinding(f, ctx, 'unarchive-native-session');
    assert.equal(response.status, 200);
    assert.equal(ctx.lanes.isChanging(f.chatId), false);
    assert.deepEqual(notify.mock.calls[0].arguments, [f.chatId, true, true]);
    assert.equal(response.body.unarchived.profile, profile);
    assert.equal(response.body.unarchived.fromPath, file);
    assert.equal(f.chat().nativeId, ids.codex);
    assert.equal(f.chat().status, mode === 'unrelated error' ? 'failed' : 'idle');
    assert.equal(f.chat().error, mode === 'unrelated error' ? 'Other' : '');
    const ready = mode === 'ready';
    if (ready) {
      const prepared = await prepareCodexNativeFileAsync(path.join(f.cfg.userRoot, f.chat().profile), ids.codex, f.cfg.cache);
      assert.equal(prepared + '.zst', response.body.unarchived.toPath);
      assert.ok(fs.statSync(prepared).isFile());
    }
    assert.equal(response.body.queuedInputsPending, ready || mode === 'late stop');
    if (mode === 'late stop') f.store.update(f.chatId, {status: 'paused_by_owner'});
    await waitForImmediate();
    assert.deepEqual(pumps, ready ? [f.chatId] : []);
    assert.deepEqual(f.journal(), journal);
  });
}

test('unarchive route rejects stale control state, recovery and uncertain delivery without changing history', async t => {
  const f = fixture(t);
  const file = archiveCodex(f);
  const ctx = recoveryContext(f);
  ctx.sessions.currentSessionForConversation = async () => session;
  const post = () => postBinding(f, ctx, 'unarchive-native-session');
  ctx.body = async () => ({...restoreRequest, expectedRevision: 'stale'});
  await assert.rejects(post(), blocked);
  ctx.body = async () => restoreRequest;
  ctx.lanes.setRecovering(f.chatId, true);
  await assert.rejects(post(), blocked);
  ctx.lanes.setRecovering(f.chatId, false);
  f.queue('user');
  f.store.patchMessage(inputId, {status: 'uncertain'});
  assert.equal(f.rotateOptions().canUnarchive, false);
  await assert.rejects(post(), blocked);
  assert.equal(ctx.lanes.isChanging(f.chatId), false);
  assert.equal(fs.existsSync(file), true);
  assert.equal(f.store.message(inputId)?.status, 'uncertain');
});

function queueContinuation(f: RecoveryFixture, ctx: ReturnType<typeof recoveryContext>) {
  const {store, chatId} = f;
  store.update(chatId, {entityId: '00000000-0000-4000-8000-000000000001'});
  const sourceInputId = 'owner-input';
  store.enqueue(chatId, sourceInputId, 'Continue this task', []);
  const work = ctx.ownerTasks.bind(chatId, sourceInputId, {continuationMode: 'continue'})!;
  store.patchMessage(sourceInputId, {status: 'completed'});
  const dispatch = {id: inputId, ownerInputId: sourceInputId, authRevision: work.continuationAuth!.revision,
    sourceInputId, sourceTurnId: 'source-turn', state: 'queued' as const};
  work.taskDisposition = {version: 1, dispatches: 1, dispatch: {...dispatch, text: 'Follow up'}};
  ctx.workspaceMail.save(work);
  store.enqueue(chatId, inputId, 'Follow up', [], {role: 'system', sender: SYSTEM_SENDER_TASK, taskId: work.id});
  store.patchMessage(inputId, {taskDispatch: {version: 1, taskId: work.id, ...dispatch}});
  return work;
}

for (const stage of ['before POST', 'during close'] as const) {
  test('resume_saved refuses a valid replacement session ' + stage + ' after loading options', async t => {
    const f = fixture(t, 'claude');
    const {chatId, store} = f;
    const ctx = recoveryContext(f);
    const file = f.writeNative('codex');
    const replacement = 'abcdefab-1234-4000-8000-000000000004';
    fs.writeFileSync(file.replace(ids.codex, replacement), JSON.stringify({type: 'session_meta', payload: {id: replacement}}) + '\n');
    const bind = (nativeId: string) => store.update(chatId, {savedSessionsByEngine: {
      codex: {...f.saved('codex'), nativeId},
    }});
    bind(ids.codex);
    const get = responseRecorder();
    await handleConversationReadRoute({method: 'GET'} as http.IncomingMessage, get.res, new URL('about:blank'),
      ['api', 'conversations', chatId, 'switch-engine-options'], f.chat(), ctx);
    assert.equal(get.read().status, 200);
    const offered = get.read().body.options[0].profiles[0].savedSessionId;
    assert.equal(offered, ids.codex);
    ctx.body = async () => ({...f.request('codex', 'resume_saved'), expectedSavedSessionId: ' ' + offered + ' '});
    let closed = false;
    ctx.lanes.setAgent(chatId, {close: async () => { closed = true; bind(replacement); }} as Agent);
    if (stage === 'before POST') bind(replacement);
    const conflict = await postBinding(f, ctx, 'switch-engine');
    assert.equal(closed, stage === 'during close');
    assert.equal(conflict.status, 409);
    assert.deepEqual(conflict.body, {error: 'Saved target session changed since options were loaded; refresh options and retry.',
      code: 'SAVED_SESSION_CHANGED', notAccepted: true});
    assert.equal(f.chat().nativeId, ids.claude);
    assert.equal(store.messages(chatId).length, 0);
    assert.equal(f.switchOptions().options[0].profiles[0].savedSessionId, replacement);
    ctx.body = async () => ({...f.request('codex', 'resume_saved'), expectedSavedSessionId: ' ' + replacement.toUpperCase() + ' '});
    assert.equal((await postBinding(f, ctx, 'switch-engine')).status, 200);
    assert.equal(f.chat().nativeId, replacement);
  });
}

for (const engine of ['codex', 'claude'] as const) {
  test(engine + ' account selection stays local when Gemini profiles alias each other', async t => {
    const f = fixture(t, engine);
    const {cfg, store, chatId} = f;
    const target = '.' + engine + '-other';
    fs.mkdirSync(path.join(cfg.userRoot, target));
    for (const profile of [f.profile(engine).id, target]) {
      fs.writeFileSync(path.join(cfg.userRoot, profile, engine === 'codex' ? 'auth.json' : '.credentials.json'), '{}');
    }
    cfg.geminiProfiles!.push({...cfg.geminiProfiles![0], id: '.gemini-alias'});
    assert.throws(() => profiles(cfg));
    store.update(chatId, {status: 'idle', nativeId: null, newNative: true, error: null});
    const ctx = recoveryContext(f);
    ctx.allProfiles = undefined;
    ctx.accountOps = createAccountOps(ctx);
    ctx.body = async () => ({profile: target, model: engine});
    assert.equal((await postBinding(f, ctx, 'model')).status, 200);
    assert.equal(f.chat().profile, target);
  });

  test('queued ' + engine + ' recovery selects an account and sends despite a missing Gemini sibling', async t => {
    const f = fixture(t, engine === 'codex' ? 'claude' : 'codex');
    const {cfg, store, chatId} = f;
    const p = f.profile(engine);
    fs.writeFileSync(path.join(p.path, engine === 'codex' ? 'auth.json' : '.credentials.json'), '{}');
    const gemini = cfg.geminiProfiles![0];
    cfg.geminiProfiles!.push({...gemini, id: '.gemini-other', path: gemini.path + '-missing'});
    assert.throws(() => profiles(cfg));
    cfg.quotaStateFile = path.join(cfg.runtime, 'quota.json');
    const ctx = recoveryContext(f);
    ctx.allProfiles = undefined;
    ctx.body = async () => f.request(engine);
    f.queue('user');
    store.update(chatId, {entityId: '00000000-0000-4000-8000-000000000001'});
    // The pump sees exhaustion, then accountChoice refreshes the available quota from disk.
    const now = Date.now() / 1000;
    ctx.capacity = new Capacity(cfg, store);
    ctx.capacity.observeWindows(p.id, normalizeWindows([{Bucket: engine, UsedPercent: 100, CollectedAtUnixSeconds: now - 60}]));
    fs.writeFileSync(cfg.quotaStateFile, JSON.stringify({Accounts: [{
      Profile: p.id, Provider: engine, LastSuccessTimestampSeconds: now,
      Windows: [{Bucket: engine, UsedPercent: 10, CollectedAtUnixSeconds: now}],
    }]}));
    ctx.dispatch = createWorkspaceDispatch(ctx);
    const choice = t.mock.method(ctx.dispatch, 'accountChoice');
    const calls: string[] = [];
    ctx.pool.ensureAgent = async (id, ownerInputId) => {
      calls.push('ensure:' + store.get(id).profile + ':' + ownerInputId);
      return {
        start: async () => assert.fail('Unexpected agent startup'), close: async () => {}, interrupt: async () => {},
        send: async m => { calls.push('send:' + m.id); return 'native-turn'; },
      };
    };
    ctx.turnEngine = createTurnEngine(ctx);
    const pump = t.mock.method(ctx.turnEngine, 'pump');
    const result = await postBinding(f, ctx, 'switch-engine');
    assert.equal(result.status, 200);
    await waitForImmediate();
    assert.equal(pump.mock.callCount(), 1);
    await pump.mock.calls[0].result;
    assert.equal(choice.mock.callCount(), 1, f.chat().error || '');
    assert.equal(choice.mock.calls[0].result?.profile, p.id);
    assert.deepEqual(calls, ['ensure:' + p.id + ':' + inputId, 'send:' + inputId], f.chat().error || '');
    assert.equal(store.message(inputId)?.status, 'accepted');
    assert.equal(store.message(inputId)?.nativeTurnId, 'native-turn');
  });
}

for (const state of ['unknown', 'sending'] as const) {
  test('a failed continuation with work state ' + state + ' blocks both operations even outside the queue', async t => {
    const f = fixture(t);
    const ctx = recoveryContext(f);
    const work = queueContinuation(f, ctx);
    const {store, chatId} = f;
    store.patchMessage(inputId, {status: 'failed', taskDispatch: {...store.message(inputId)!.taskDispatch!, state}});
    store.update(chatId, {status: 'failed', currentExecution: {phase: 'finished', inputId} as Conversation['currentExecution']});
    store.enqueue(chatId, 'user-next', 'Next request', []);
    const receipt = work.taskDisposition!.dispatch!;
    const setState = (value: typeof receipt.state) => {
      work.taskDisposition = {version: 1, dispatches: 2, dispatch: {...receipt, id: 'older', state: 'settled'},
        dispatchQueue: [{...receipt, state: value}]};
      ctx.workspaceMail.save(work);
    };
    setState(state);
    await assertBothBlocked(f);
    setState('settled');
    assert.equal(f.switchOptions().allowed, true);
    assert.equal(f.rotateOptions().allowed, true);
    const params = {...f.params, assertNoHygieneBarrier: () => setState(state)};
    await assert.rejects(executeSwitchEngine({...params, request: f.request('claude')}), blocked);
    await assert.rejects(executeRotateSession(params), blocked);
    assert.equal(f.chat().nativeId, ids.codex);
    assert.equal(store.message('user-next')?.status, 'queued');
  });
}

for (const proof of ['revoked authority', 'cancelled dispatch'] as const) {
  test('a queued receipt with only ' + proof + ' is preserved without blocking the idle lane', async t => {
    const f = fixture(t);
    const ctx = recoveryContext(f);
    const work = queueContinuation(f, ctx);
    const journal = f.journal();
    f.store.update(f.chatId, {status: 'idle', error: null});
    assert.equal(f.switchOptions().allowed, false);
    assert.equal(f.rotateOptions().allowed, false);
    if (proof === 'revoked authority') {
      work.continuationAuth!.revokedAt = Date.now();
      work.taskDisposition = undefined;
    } else {
      work.taskDisposition!.dispatch!.state = 'cancelled';
    }
    ctx.workspaceMail.save(work);
    // The receipt still identifies its own task after the active task has changed.
    f.store.update(f.chatId, {activeTaskId: undefined});
    assert.equal(f.switchOptions().allowed, true);
    assert.equal(f.rotateOptions().allowed, true);
    assert.equal(f.rotateOptions().recoveryMode, undefined);
    await executeRotateSession(f.params);
    assert.deepEqual(f.journal(), journal);
  });
}

for (const stage of ['before close', 'before commit'] as const) {
  test('the real projector detects an external process holding only the saved target ' + stage, async t => {
    const f = fixture(t, 'claude');
    const ctx = recoveryContext(f);
    f.writeNative('codex');
    f.queue('user');
    const before = f.chat();
    const journal = f.journal();
    const charter = fs.readFileSync(f.charter);
    let closed = false;
    let pumps = 0;
    ctx.body = async () => f.request('codex', 'resume_saved');
    ctx.turnEngine.pump = async () => { pumps++; };
    ctx.lanes.setAgent(f.chatId, {close: async () => { closed = true; }} as Agent);
    ctx.observeExternalProcesses = async () => ({
      checkedAt: new Date().toISOString(), error: null,
      processes: stage === 'before close' || closed
        ? [{pid: process.pid + 1, parentPid: 0, name: 'codex.exe', commandLine: 'codex resume ' + ids.codex}] : [],
    });
    ctx.sessions = createSessionProjector(ctx);
    await assert.rejects(postBinding(f, ctx, 'switch-engine'), {...blocked, message: /saved target.*external terminal/i});
    await waitForImmediate();
    assert.equal(closed, stage === 'before commit');
    assert.equal(pumps, 0);
    assert.deepEqual(f.chat(), before);
    assert.deepEqual(f.journal(), journal);
    assert.deepEqual(fs.readFileSync(f.charter), charter);
    assert.equal(f.store.messages(f.chatId).length, 1);
  });

  test('switch rechecks outgoing ownership after catalog discovery ' + stage, async t => {
    const f = fixture(t);
    let catalogRead = false;
    let closed = false;
    await assert.rejects(executeSwitchEngine({...f.params, request: f.request('gemini'),
      readTargetModelCatalog: async () => { catalogRead = true; return null; },
      readCurrentSession: async () => catalogRead && (stage === 'before close' || closed)
        ? {...session, ownership: {mode: 'unknown', reason: 'Probe failed'}} : session,
      closeIdleAgent: async () => { closed = true; },
    }), blocked);
    assert.equal(catalogRead, true);
    assert.equal(closed, stage === 'before commit');
    assert.equal(f.chat().engine, 'codex');
  });

  test('switch refuses unknown saved target ownership ' + stage, async t => {
    const f = fixture(t);
    f.writeNative('claude');
    let closed = false;
    const reads: string[] = [];
    await assert.rejects(executeSwitchEngine({...f.params, request: f.request('claude', 'resume_saved'),
      readTargetSession: async target => {
        assert.deepEqual(target, {engine: 'claude', profile: '.claude', nativeId: ids.claude});
        reads.push(closed ? 'before commit' : 'before close');
        return stage === reads.at(-1) ? {...session, execution: {kind: 'unknown', state: 'unknown', reason: ''}} : session;
      },
      closeIdleAgent: async () => { closed = true; },
    }), blocked);
    assert.deepEqual(reads, stage === 'before close' ? ['before close'] : ['before close', 'before commit']);
    assert.equal(closed, stage === 'before commit');
    assert.equal(f.chat().engine, 'codex');
  });
}

for (const action of ['switch-engine', 'rotate-session'] as const) {
  for (const issue of ['external_run', 'unknown', 'unknown ownership'] as const) {
    test(action + ' suppresses the pump after a post-commit observation of ' + issue, async t => {
      const f = fixture(t);
      const ctx = recoveryContext(f);
      f.queue('user');
      let pumps = 0;
      ctx.turnEngine.pump = async () => { pumps++; };
      ctx.sessions.currentSessionForConversation = async c => {
        if (c.nativeId) return session;
        if (issue === 'unknown ownership') return {...session, ownership: {mode: 'unknown', reason: 'Unavailable'}};
        return {...session, execution: {kind: issue, state: 'unknown', reason: 'Unavailable'}};
      };
      const result = await postBinding(f, ctx, action);
      await waitForImmediate();
      assert.equal(result.status, 200);
      assert.equal(result.body.queuedInputsPending, true);
      assert.equal(f.store.message(inputId)?.status, 'queued');
      assert.equal(pumps, 0);
    });
  }

  test(action + ' preserves a revoked task journal across a second binding change', async t => {
    const f = fixture(t);
    const ctx = recoveryContext(f);
    const {store, workspaceMail} = ctx;
    const work = queueContinuation(f, ctx);
    const journal = f.journal();
    assert.equal(store.inputDispatchAllowed(store.message(inputId)!), true);
    let pumps = 0;
    ctx.turnEngine.pump = async () => { pumps++; };
    ctx.sessions.currentSessionForConversation = async (_c, _runs, _refresh, flags) => {
      assert.equal(flags?.observeExternalProcesses, true);
      assert.equal(flags?.ignoreOwnChanging, true);
      return session;
    };
    f.writeNative('claude');
    ctx.body = async () => action === 'switch-engine' ? f.request('claude', 'resume_saved') : {};
    const first = await postBinding(f, ctx, action);
    await waitForImmediate();
    assert.equal(first.status, 200);
    assert.equal(first.body.queuedInputsPending, true);
    assert.equal(f.chat().status, 'idle');
    assert.deepEqual(f.journal(), journal);
    assert.equal(pumps, 0);
    const revoked = workspaceMail.get(work.id);
    assert.ok(revoked.continuationAuth?.revokedAt);
    assert.equal(revoked.continuationAuth.revokedReason, action === 'switch-engine' ? 'engine_switch' : 'session_rotate');
    assert.equal(revoked.taskDisposition?.dispatch?.state, 'cancelled');
    assert.equal(store.inputDispatchAllowed(store.message(inputId)!), false);
    const second = action === 'switch-engine' ? 'rotate-session' : 'switch-engine';
    ctx.body = async () => second === 'rotate-session' ? {removeNativeFile: false} : f.request('claude');
    assert.equal((await postBinding(f, ctx, second)).status, 200);
    await waitForImmediate();
    assert.equal(f.chat().nativeId, null);
    assert.equal(f.chat().engine, 'claude');
    assert.deepEqual(f.journal(), journal);
    assert.equal(pumps, 0);
  });

  test(action + ' commits revocation before a failing post-commit session read', async t => {
    const f = fixture(t);
    const ctx = recoveryContext(f);
    const work = queueContinuation(f, ctx);
    const journal = f.journal();
    const disposition = ctx.ownerTasks.disposition;
    const revoke = disposition.revokeContinuation.bind(disposition);
    t.mock.method(disposition, 'revokeContinuation', (...args: Parameters<typeof revoke>) => {
      assert.equal(f.store.db.isTransaction, true);
      assert.equal(f.chat().nativeId, null);
      return revoke(...args);
    });
    ctx.sessions.currentSessionForConversation = async c => {
      if (c.nativeId === null) {
        assert.equal(f.store.db.isTransaction, false);
        throw Error('Post-commit observation failed');
      }
      return session;
    };
    await assert.rejects(postBinding(f, ctx, action), /Post-commit observation failed/);
    assert.equal(f.chat().engine, action === 'switch-engine' ? 'claude' : 'codex');
    assert.equal(f.chat().nativeId, null);
    const auth = ctx.workspaceMail.get(work.id).continuationAuth!;
    assert.ok(auth.revokedAt);
    assert.equal(auth.revokedReason, action === 'switch-engine' ? 'engine_switch' : 'session_rotate');
    assert.deepEqual(f.journal(), journal);
    assert.equal(ctx.lanes.isChanging(f.chatId), false);
  });

  test(action + ' rolls back the binding, divider and revocation when the commit callback fails', async t => {
    const f = fixture(t);
    const ctx = recoveryContext(f);
    const work = queueContinuation(f, ctx);
    const before = f.chat();
    const messages = f.store.messages(f.chatId);
    const disposition = ctx.ownerTasks.disposition;
    const revoke = disposition.revokeContinuation.bind(disposition);
    t.mock.method(disposition, 'revokeContinuation', (...args: Parameters<typeof revoke>) => {
      revoke(...args);
      throw Error('Revocation failure');
    });
    await assert.rejects(postBinding(f, ctx, action), /Revocation failure/);
    assert.deepEqual(f.chat(), before);
    assert.deepEqual(f.store.messages(f.chatId), messages);
    assert.equal(ctx.workspaceMail.get(work.id).continuationAuth?.revokedAt, undefined);
  });
}

for (const [engine, issue, reason] of [
  ['claude', 'removed', 'invalid'], ['codex', 'removed', 'invalid'], ['gemini', 'removed', 'invalid'],
  ['gemini', 'duplicate', 'ambiguous'], ['gemini', 'shared', 'ambiguous'], ['gemini', 'alias', 'ambiguous'],
] as const) {
  test('HTTP inventory with ' + engine + ' ' + issue + ' reports a typed saved-session conflict', async t => {
    const f = fixture(t, engine === 'codex' ? 'claude' : 'codex');
    const {store, cfg, chatId} = f;
    const profile = f.profile(engine);
    const gemini = cfg.geminiProfiles![0];
    if (issue === 'removed') fs.rmdirSync(profile.path);
    if (issue === 'duplicate') cfg.geminiProfiles!.push({...gemini});
    if (issue === 'shared') cfg.geminiProfiles!.push({...gemini, id: '.gemini-other'});
    if (issue === 'alias') {
      fs.symlinkSync(gemini.path, gemini.path + '-alias', 'junction');
      cfg.geminiProfiles!.push({...gemini, id: '.gemini-other', path: gemini.path + '-alias'});
    }
    const ctx = createTestManagerContext({store, cfg, entitySpec: f.params.entitySpec,
      body: async () => f.request(engine, 'resume_saved'),
      sessions: {currentSessionForConversation: async (_c, _runs, _refresh, flags) => {
        assert.equal(flags?.observeExternalProcesses, true);
        return session;
      }}});
    const get = responseRecorder();
    await handleConversationReadRoute({method: 'GET'} as http.IncomingMessage, get.res, new URL('about:blank'),
      ['api', 'conversations', chatId, 'switch-engine-options'], f.chat(), ctx);
    assert.equal(get.read().status, 200);
    assert.ok(get.read().body.options.find((o: {engine: Engine}) => o.engine === f.chat().engine).profiles.length);
    const post = responseRecorder();
    await handleManagerChatSettingsRoute({method: 'POST'} as http.IncomingMessage, post.res,
      ['api', 'conversations', chatId, 'switch-engine'], chatId, f.chat(), ctx);
    assert.equal(post.read().status, 409);
    assert.equal(post.read().body.code, 'SAVED_SESSION_UNAVAILABLE');
    assert.equal(post.read().body.reason, reason);
    assert.equal(post.read().body.notAccepted, true);
  });
}

test('stream verification refuses a valid append that races a read', async t => {
  const f = fixture(t);
  const file = f.writeNative('claude');
  const create = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof create>) => {
    const source = create(...args);
    source.once('open', () => fs.appendFileSync(file, '{}\n'));
    return source;
  });
  const result = await verifySavedNativeSessionAsync(f.profile('claude'), ids.claude, f.cfg);
  assert.ok(!result.available && result.reason === 'invalid');
});

test('a highly compressed oversized JSONL record is rejected within the streaming line budget', async t => {
  const f = fixture(t, 'claude');
  const file = f.writeNative('codex');
  const input = Buffer.concat([fs.readFileSync(file), Buffer.from('{"text":"'), Buffer.alloc(16 * 1024 * 1024, 97), Buffer.from('"}\n')]);
  fs.writeFileSync(file + '.zst', zstdCompressSync(input));
  fs.unlinkSync(file);
  await assertUnavailable(f, 'codex');
});

test('resume rechecks the Gemini root binding at the transaction even with another valid database', async t => {
  const f = fixture(t);
  const file = f.writeNative('gemini');
  const profile = f.profile('gemini');
  const root = profile.path + '-other';
  const copy = path.join(root, path.relative(profile.path, file));
  fs.mkdirSync(path.dirname(copy), {recursive: true});
  fs.copyFileSync(file, copy);
  await assert.rejects(executeSwitchEngine({...f.params, request: f.request('gemini', 'resume_saved'),
    assertNoHygieneBarrier: target => {
      if (target?.engine === 'gemini') profile.path = f.cfg.geminiProfiles![0].path = root;
    }}), {...blocked, code: 'SAVED_SESSION_UNAVAILABLE', reason: 'invalid'});
  assert.equal(f.chat().nativeId, ids.codex);
});

test('outgoing lookup errors preserve a saved id through a later successful resume', async t => {
  const f = fixture(t);
  const file = f.writeNative('codex');
  const read = fs.lstatSync;
  const failure = t.mock.method(fs, 'lstatSync', (name: fs.PathLike, opts: {bigint: true}) => {
    if (name === file) throw Object.assign(Error('unavailable'), {code: 'EPERM'});
    return read(name, opts);
  });
  const result = await executeSwitchEngine({...f.params, request: f.request('claude')});
  assert.equal(result.conversation.savedSessionsByEngine?.codex?.nativeId, ids.codex);
  assert.equal(header(f.charter).codex_session_id, ids.codex);
  failure.mock.restore();
  f.spec.engines.codex.sessionId = '';
  const resumed = await executeSwitchEngine({...f.params, request: f.request('codex', 'resume_saved')});
  assert.equal(resumed.conversation.nativeId, ids.codex);
});

test('a queued recovery cannot be introduced or removed during agent close', async t => {
  for (const queued of [true, false]) {
    const f = fixture(t);
    if (queued) f.queue('user');
    await assert.rejects(executeSwitchEngine({...f.params, request: f.request('claude'),
      closeIdleAgent: async () => {
        if (queued) f.store.patchMessage(inputId, {status: 'completed'});
        else f.queue('user');
      }}), blocked);
    assert.equal(f.chat().nativeId, ids.codex);
  }
});

test('a prior settled currentExecution allows both empty-queue rotation and missing-file queued recovery', async t => {
  const f1 = fixture(t);
  f1.store.update(f1.chatId, {
    status: 'failed',
    currentExecution: {phase: 'finished', inputId: 'prior-settled-turn'} as Conversation['currentExecution'],
  });
  f1.queue('user');
  assert.equal(f1.rotateOptions().allowed, true);
  assert.equal(f1.switchOptions().allowed, true);
  const rotated = await executeRotateSession({...f1.params, request: {removeNativeFile: false}});
  assert.equal(rotated.ok, true);
  assert.equal(rotated.queuedInputsPending, true);
  assert.equal(f1.chat().currentExecution, null);

  const f2 = fixture(t);
  f2.writeNative('codex');
  f2.store.update(f2.chatId, {
    status: 'completed',
    error: null,
    currentExecution: {phase: 'finished', inputId: 'prior-settled-turn'} as Conversation['currentExecution'],
  });
  assert.equal(f2.rotateOptions().allowed, true);
  assert.equal(f2.switchOptions().allowed, true);
  const switched = await executeSwitchEngine({...f2.params, request: f2.request('claude')});
  assert.equal(switched.ok, true);
  assert.equal(f2.chat().currentExecution, null);
});
