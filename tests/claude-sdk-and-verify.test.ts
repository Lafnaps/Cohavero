import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {zstdCompressSync} from 'node:zlib';
import type {Query} from '@anthropic-ai/claude-agent-sdk';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import type {Config} from '../src/config.ts';
import type {CurrentSessionObservation} from '../src/current-session.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {
  locateClaudeResumeFile, verifyConversationOutgoingHistoryAsync, verifyConversationOutgoingHistorySync,
  verifySavedNativeSessionAsync, verifySavedNativeSessionSync, type NativeSessionCheck,
} from '../src/native-session-verify.ts';
import {Store} from '../src/store.ts';
import {inspectSwitchEngineOptions} from '../src/switch-engine.ts';
import type {Conversation, Message, Profile} from '../src/types.ts';

function fixture(t: TestContext, engine: 'claude' | 'codex' = 'claude') {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'verify-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const userRoot = path.join(root, 'profiles');
  const profile: Profile = {engine, id: '.' + engine, path: path.join(userRoot, '.' + engine),
    hasLogin: true, model: '', effort: ''};
  fs.mkdirSync(profile.path, {recursive: true});
  const id = randomUUID();
  const cfg = {userRoot, node: process.execPath, cache: root, managerPort: 1} as Config;
  const chat = {id: randomUUID(), engine, profile: profile.id, cwd: root, nativeId: id, bootstrap: ''} as Conversation;
  const message = {id: randomUUID(), conversationId: chat.id, text: 'Hello'} as Message;
  const projects = path.join(profile.path, 'projects');
  function writeClaude(...components: string[]) {
    const file = path.join(projects, ...components, id + '.jsonl');
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify({sessionId: id.toUpperCase(), session_id: id}) + '\n');
    return file;
  }
  const checks = async () => [verifySavedNativeSessionSync(profile, id), await verifySavedNativeSessionAsync(profile, id)];
  const outgoing = async () => [verifyConversationOutgoingHistorySync(chat, cfg), await verifyConversationOutgoingHistoryAsync(chat, cfg)];
  return {root, userRoot, cfg, profile, id, chat, message, projects, writeClaude, checks, outgoing};
}

function unavailable(checks: NativeSessionCheck[], reason: string) {
  for (const check of checks) {
    assert.ok(!check.available);
    assert.equal(check.reason, reason);
  }
}

function mockQuery(id: string, wait?: Promise<void>) {
  async function* results() {
    await wait;
    yield {type: 'result', is_error: false, session_id: id};
  }
  return Object.assign(results(), {close() {}, async interrupt() {}}) as unknown as Query;
}

const callbacks = {event() {}, request() {}, exit(error: string) { assert.fail(error); }};

test('a completed Claude query releases the live turn and enables engine switching on the connected lane', async t => {
  const f = fixture(t);
  const store = new Store(path.join(f.root, 'workspace.sqlite'));
  try {
    const chat = store.create({engine: 'claude', profile: f.profile.id, cwd: f.root, nativeId: f.id});
    f.writeClaude('demo');
    const lanes = new LaneRuntime();
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const agent = new ClaudeAgent(f.cfg, () => mockQuery(f.id, wait));
    const completed: {id: string; status: string}[] = [];
    await agent.start(chat, f.profile, {...callbacks, event(method, params) {
      if (method === 'turn/completed') completed.push({id: params.turn.id, status: params.turn.status});
    }});
    lanes.setAgent(chat.id, agent);
    const busy = () => lanes.isBusy(chat.id, {includeLiveTurn: true});
    const allowed = () => inspectSwitchEngineOptions({store, chat, cfg: f.cfg, spec: undefined, profiles: [f.profile],
      session: {controlRevision: 'rev', ownership: {mode: 'saved'}} as CurrentSessionObservation, busy: busy()}).allowed;
    const turnId = await agent.send({...f.message, conversationId: chat.id}, []);
    assert.ok(agent.turnId);
    assert.equal(agent.turnId, turnId);
    assert.equal(busy(), true);
    assert.equal(allowed(), false);
    finish();
    await agent.running;
    assert.deepEqual(completed, [{id: turnId, status: 'completed'}]);
    assert.equal(agent.turnId, undefined);
    assert.equal(busy(), false);
    assert.equal(allowed(), true);
    await agent.close();
  } finally { store.close(); }
});

test('Claude setup errors and close clear the turn while an interrupted result keeps its original ID', async t => {
  const f = fixture(t);
  f.writeClaude('demo');
  const failed = new ClaudeAgent(f.cfg, () => { throw Error('query setup failed'); });
  await failed.start(f.chat, f.profile, callbacks);
  await assert.rejects(failed.send(f.message, []), /query setup failed/);
  assert.equal(failed.turnId, undefined);
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const agent = new ClaudeAgent(f.cfg, () => mockQuery(f.id, wait));
  const results: string[] = [];
  await agent.start(f.chat, f.profile, {...callbacks, event(method, params) {
    if (method === 'turn/completed') results.push(params.turnId, params.turn.id, params.turn.status);
  }});
  const turn = await agent.send(f.message, []);
  await agent.interrupt();
  const closing = agent.close();
  assert.equal(agent.turnId, undefined);
  finish();
  await closing;
  assert.deepEqual(results, [turn, turn, 'interrupted']);
});

for (const [layout, reason] of [
  ['one project', null], ['missing', 'missing'], ['root', 'invalid'], ['nested', 'invalid'],
  ['nested and valid', 'ambiguous'], ['two projects', 'ambiguous'], ['linked projects', 'invalid'],
  ['linked project', 'invalid'], ['linked file', 'invalid'],
] as const) {
  test('Claude verification, recovery and SDK resume agree on ' + layout, async t => {
    const f = fixture(t);
    if (layout === 'root') f.writeClaude();
    if (layout === 'nested' || layout === 'nested and valid') f.writeClaude('demo', 'archive');
    if (layout === 'two projects') f.writeClaude('other');
    const file = ['root', 'nested', 'missing'].includes(layout) ? undefined : f.writeClaude('demo');
    if (layout === 'linked projects' || layout === 'linked project') {
      const dir = layout === 'linked projects' ? f.projects : path.join(f.projects, 'demo');
      const target = path.join(f.root, 'target');
      fs.renameSync(dir, target);
      fs.symlinkSync(target, dir, 'junction');
    }
    if (layout === 'linked file') {
      // Model the link bit without requiring Windows file symlink privileges.
      const stat = fs.lstatSync, asyncStat = fs.promises.lstat;
      const mark = (name: fs.PathLike, st: fs.BigIntStats) =>
        name === file ? Object.assign(st, {isSymbolicLink: () => true}) : st;
      t.mock.method(fs, 'lstatSync', (name: fs.PathLike, opts: {bigint: true}) => mark(name, stat(name, opts)));
      t.mock.method(fs.promises, 'lstat', async (name: fs.PathLike, opts: {bigint: true}) => mark(name, await asyncStat(name, opts)));
    }
    const checks = [locateClaudeResumeFile(f.profile.path, f.id), ...await f.checks(), ...await f.outgoing()];
    const resumes: (string | undefined)[] = [];
    const agent = new ClaudeAgent(f.cfg, ({options}) => {
      resumes.push(options?.resume);
      return mockQuery(f.id);
    });
    await agent.start(f.chat, f.profile, callbacks);
    if (reason) {
      unavailable(checks, reason);
      await assert.rejects(agent.send(f.message, []), new RegExp('history is ' + reason));
      assert.deepEqual(resumes, []);
    } else {
      for (const check of checks) {
        assert.ok(check.available);
        assert.equal(check.receipt.filePath, file);
      }
      await agent.send(f.message, []);
      await agent.running;
      assert.deepEqual(resumes, [f.id]);
    }
    await agent.close();
  });
}

for (const engine of ['codex', 'claude'] as const) {
  test(engine + ' rejects a junctioned user root before reporting absent storage', async t => {
    const f = fixture(t, engine);
    unavailable([...await f.checks(), ...await f.outgoing()], 'missing');
    const realRoot = path.join(f.root, 'real');
    fs.renameSync(f.userRoot, realRoot);
    fs.symlinkSync(realRoot, f.userRoot, 'junction');
    unavailable([...await f.checks(), ...await f.outgoing()], 'invalid');
  });
}

for (const format of ['claude', 'codex', 'codex.zst'] as const) {
  test(format + ' rejects every non-object JSONL row and conflicting session IDs', async t => {
    const f = fixture(t, format === 'claude' ? 'claude' : 'codex');
    const file = format === 'claude' ? f.writeClaude('demo') :
      path.join(f.profile.path, 'sessions', 'rollout-test-' + f.id + '.jsonl' + (format === 'codex.zst' ? '.zst' : ''));
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const header = format === 'claude' ? {sessionId: f.id} : {type: 'session_meta', payload: {id: f.id}};
    const write = (row: unknown) => {
      const bytes = Buffer.from('\n' + JSON.stringify(header) + '\n \r\n' + JSON.stringify(row));
      fs.writeFileSync(file, format === 'codex.zst' ? zstdCompressSync(bytes) : bytes);
    };
    write(header);
    for (const check of await f.checks()) assert.ok(check.available);
    const conflicts = format === 'claude'
      ? [{sessionId: null}, {session_id: 42}, {sessionId: f.id, session_id: randomUUID()}]
      : [{type: 'session_meta', payload: {id: randomUUID()}}, {type: 'session_meta'}];
    for (const row of [null, 42, 'text', true, [], ...conflicts]) {
      write(row);
      unavailable(await f.checks(), 'invalid');
    }
  });
}
