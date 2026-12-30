import assert from 'node:assert/strict';
import type {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {GeminiAgent} from '../src/gemini.ts';
import {
  formatGeminiToolHeartbeatSummary,
  type GeminiSilenceTimeoutPayload,
  type GeminiToolHeartbeatPayload,
} from '../src/gemini-api-error.ts';
import {sampleGeminiToolLiveness, type GeminiToolLivenessSnapshot} from '../src/gemini-tool-liveness.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {Store} from '../src/store.ts';
import type {Profile} from '../src/types.ts';
import {createTestManagerContext} from './manager-test-context.ts';

const acp = JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json', import.meta.url), 'utf8'));
const idleMs = 200, toolMs = 1000, step = toolMs / 2, maxMs = 5000;
const start = Date.UTC(2026, 5, 1);
const rootPid = 4_000_000_001;
type Probe = typeof sampleGeminiToolLiveness;

function activity(n: number): GeminiToolLivenessSnapshot {
  return {
    capturedAtMs: Date.now(), taskLogs: {}, transcriptFiles: {}, transcriptActiveTaskIds: [],
    process: {
      rootPid, rootCreationTime: '100', error: null,
      descendants: [{
        pid: rootPid + 1, parentPid: rootPid, creationTime: '101', name: 'worker',
        cpuMs: n * 150, readBytes: 0, writeBytes: n * 8192, otherBytes: 0,
      }],
    },
  };
}

// Drive the real ACP reader, prompt admission and result handling without starting an OS process.
async function openTurn(t: TestContext, options: {probe?: Probe; idle?: boolean; cap?: number} = {}) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: start});
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.AW_TEST_ROOT || os.tmpdir()), 'gemini-watch-'));
  const store = new Store(':memory:');
  const sessionId = randomUUID(), inputId = randomUUID(), taskId = sessionId + '/task-42';
  const appDataDir = 'antigravity-cli';
  const profile: Profile = {
    id: '.gemini', path: path.join(root, 'profile'), engine: 'gemini', hasLogin: false,
    model: 'gemini-4-carbon', effort: 'medium', geminiAppDataDir: appDataDir,
  };
  const generated = path.join(profile.path, appDataDir, 'brain', sessionId, '.system_generated');
  fs.mkdirSync(path.join(generated, 'tasks'), {recursive: true});
  fs.mkdirSync(path.join(generated, 'logs'));
  const log = path.join(generated, 'tasks', 'task-42.log');
  const transcript = path.join(generated, 'logs', 'transcript.jsonl');
  fs.writeFileSync(log, 'start\n');
  fs.writeFileSync(transcript, [
    {source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'go'},
    {source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
      content: 'Tool is running as a background task with task id: ' + taskId},
  ].map(row => JSON.stringify(row) + '\n').join(''));
  const profileBinding = {id: profile.id, path: fs.realpathSync(profile.path), appDataDir};
  const chat = store.create({
    engine: 'gemini', profile: profile.id, profileBinding, cwd: root, model: profile.model, status: 'running',
  });
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr: new PassThrough(), exitCode: null, signalCode: null,
    kill: () => child.emit('exit', 0, null),
  });
  stdin.once('finish', () => child.emit('exit', 0, null));
  const agent = new GeminiAgent({
    runtime: root, work: root, cache: root, projects: root, kit: root, userRoot: root, assets: root,
    node: process.execPath, gemini: 'fake-agy', python: '', powershell: '', codex: '', claude: '',
    managerPort: 1, port: 1, host: 'localhost', testMode: true,
    geminiPromptSilenceTimeoutMs: idleMs, geminiToolSilenceTimeoutMs: toolMs,
    geminiToolMaxDurationMs: options.cap ?? maxMs,
  }, {
    spawn: (() => child) as unknown as typeof spawn,
    register: peer => ({child: peer, registration: 'test', identity: null, ready: Promise.resolve()}),
    probeToolLiveness: options.probe,
  });
  let promptId = 0, cancels = 0;
  const send = (frame: object) => stdout.write(JSON.stringify({jsonrpc: '2.0', ...frame}) + '\n');
  const update = (value: object) => send({method: 'session/update', params: {sessionId, update: value}});
  const finish = (stopReason = 'end_turn') => send({id: promptId, result: {stopReason}});
  stdin.on('data', (data: Buffer) => {
    const {id, method} = JSON.parse(data.toString());
    if (method === 'initialize') send({id, result: acp.initialize});
    if (method === 'session/new') send({id, result: {...acp.session, sessionId}});
    if (method === 'session/close') send({id, result: {}});
    if (method === 'session/cancel') cancels++;
    if (method === 'session/prompt') {
      promptId = id;
      update({sessionUpdate: 'user_message_chunk', content: {type: 'text', text: 'go'}});
      if (!options.idle) update({sessionUpdate: 'tool_call', toolCallId: 'cmd', name: 'run_command', status: 'in_progress'});
    }
  });
  t.after(async () => {
    if (agent.turnId && !stdin.writableEnded) finish('cancelled');
    await setImmediate();
    await agent.close();
    store.close();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
  });
  const heartbeats: GeminiToolHeartbeatPayload[] = [], timeouts: GeminiSilenceTimeoutPayload[] = [];
  const progress: string[] = [], completed: string[] = [], failures: string[] = [];
  let answer: ((value: unknown) => void) | undefined;
  await agent.start(chat, profile, {
    event(method, p) {
      if (method === 'gemini/tool_heartbeat') heartbeats.push(p);
      if (method === 'gemini/silence_timeout') timeouts.push(p);
      if (method === 'item/agentMessage/delta' && p.turnProgress) progress.push(p.replaceText);
      if (method === 'turn/completed') completed.push(p.turn.status);
      if (method === 'gemini/transport_error') failures.push(p.reason);
    },
    request(_method, _params, respond) { answer = respond; },
    exit() {},
  });
  const turnId = await agent.send(store.enqueue(chat.id, inputId, 'go', []).message, []);
  const complete = async () => {
    update({sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed'});
    update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Done'}});
    finish();
    await tick(maxMs);
    assert.deepEqual(completed, ['completed']);
    assert.deepEqual(failures, []);
    assert.deepEqual(timeouts, []);
    assert.equal(agent.dispatchBusyState('next'), 'ready');
  };
  const checkFailure = () => {
    assert.equal(timeouts.length, 1);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /outcome unknown/);
    assert.deepEqual(completed, []);
    assert.equal(agent.dispatchBusyState(inputId), 'already_submitted_same_input');
    assert.equal(agent.dispatchBusyState('next'), 'busy_other_prompt');
    return timeouts[0];
  };
  return {
    agent, store, chat, profile, profileBinding, sessionId, inputId, turnId, taskId, log, transcript,
    tick, send, update, finish, complete, checkFailure, heartbeats, timeouts, progress, completed, failures,
    rejectPrompt: () => send({id: promptId, error: {code: -32603, message: 'Prompt failed'}}),
    answer: () => answer, cancels: () => cancels, disconnect: () => child.emit('error', Error('Peer disconnected')),
  };
}

test('growing task log keeps an open tool alive and enriches progress from the transcript without ACP rawOutput', async t => {
  const fx = await openTurn(t);
  await fx.tick(step);
  assert.equal(fx.heartbeats.length, 0);
  fs.appendFileSync(fx.log, 'working\n');
  await fx.tick(step);
  const hb = fx.heartbeats[0];
  assert.deepEqual(hb, {
    sessionId: fx.sessionId, inputId: fx.inputId, turnId: fx.turnId, silentMs: toolMs, maxDurationMs: maxMs,
    heartbeatCount: 1, reasons: ['task_log'], backgroundTaskIds: [fx.taskId], openToolCount: 1,
    activeDescendantCount: 0, logDeltaBytes: 8, cpuDeltaMs: 0, ioDeltaBytes: 0,
  });
  assert.ok(fx.progress.at(-1)?.endsWith('\n\n\u2699\ufe0f ' + formatGeminiToolHeartbeatSummary(hb)));
  fs.appendFileSync(fx.log, 'more\n');
  await fx.tick(step);
  assert.equal(fx.heartbeats[1].silentMs, toolMs + step);
  assert.equal(fx.heartbeats[1].heartbeatCount, 2);
  await fx.complete();
  assert.doesNotMatch(fx.progress.at(-1)!, /Active background work/);
});

test('transcript-only task IDs do not keep the watchdog in tool mode after ACP closes the last tool', async t => {
  let probes = 0;
  const fx = await openTurn(t, {probe: options => {
    probes++;
    return sampleGeminiToolLiveness(options);
  }});
  await fx.tick(step);
  fs.appendFileSync(fx.log, 'progress');
  await fx.tick(step);
  assert.deepEqual(fx.heartbeats[0].backgroundTaskIds, [fx.taskId]);
  fx.update({sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed'});
  await fx.tick(idleMs);
  const timeout = fx.checkFailure();
  assert.equal(timeout.mode, 'idle');
  assert.equal(timeout.backgroundTaskCount, 0);
  assert.equal('livenessReason' in timeout, false);
  assert.equal(probes, 2);
});

test('descendant CPU and IO sustain a silent log and probe the original turn and profile after ACP updates', async t => {
  const calls: Parameters<Probe>[0][] = [];
  const fx = await openTurn(t, {probe: options => {
    calls.push(options);
    return sampleGeminiToolLiveness({...options, processSampler: async () => activity(calls.length).process});
  }});
  t.mock.method(fx.agent, 'getChildPid', () => rootPid);
  await fx.tick(70);
  fx.update({sessionUpdate: 'usage_update', used: 1, size: 1024});
  await fx.tick(step);
  await fx.tick(step);
  await fx.tick(step);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], {
    profile: fx.profile, profileBinding: fx.profileBinding, sessionId: fx.sessionId,
    childPid: rootPid, sinceMs: start, probeTimeoutMs: toolMs / 4,
  });
  assert.equal(fx.heartbeats.length, 2);
  const hb = fx.heartbeats[1];
  assert.deepEqual(hb.reasons, ['process_cpu', 'process_io']);
  assert.equal(hb.cpuDeltaMs, 150);
  assert.equal(hb.ioDeltaBytes, 8192);
  assert.equal(hb.logDeltaBytes, 0);
  assert.equal(hb.activeDescendantCount, 1);
  assert.equal(hb.silentMs, 1500);
  await fx.complete();
});

for (const growTranscript of [false, true]) {
  test('a transient process error preserves prior counters with a ' + (growTranscript ? 'growing' : 'static') + ' transcript', async t => {
    let calls = 0;
    const fx = await openTurn(t, {probe: options => sampleGeminiToolLiveness({
      ...options, childPid: rootPid, processSampler: async () => {
        if (++calls === 3) throw Error('Transient process query failure');
        return activity(calls).process;
      },
    })});
    await fx.tick(step);
    await fx.tick(step); // The first heartbeat starts a full stall window.
    assert.deepEqual(fx.heartbeats[0].reasons, ['process_cpu', 'process_io']);
    assert.deepEqual(fx.heartbeats[0].backgroundTaskIds, [fx.taskId]);
    if (growTranscript) fs.appendFileSync(fx.transcript, '{}\n');
    await fx.tick(step);
    assert.equal(fx.heartbeats.length, growTranscript ? 2 : 1);
    if (growTranscript) assert.deepEqual(fx.heartbeats[1].reasons, ['transcript']);
    await fx.tick(step);
    assert.deepEqual(fx.timeouts, []);
    assert.equal(fx.heartbeats.length, growTranscript ? 3 : 2);
    const hb = fx.heartbeats.at(-1)!;
    assert.deepEqual(hb.reasons, ['process_cpu', 'process_io']);
    assert.equal(hb.cpuDeltaMs, 300);
    assert.equal(hb.ioDeltaBytes, 16384);
    await fx.complete();
  });
}

test('sub-threshold process activity accumulates across both halves of a stall window', async t => {
  let calls = 0;
  const fx = await openTurn(t, {probe: async () => {
    const snap = activity(Math.min(++calls, 2));
    const halves = Math.max(0, calls - 2);
    snap.process.descendants[0].cpuMs += halves * 60;
    snap.process.descendants[0].writeBytes += halves * 3072;
    return snap;
  }});
  for (let i = 0; i < 3; i++) await fx.tick(step);
  assert.equal(fx.heartbeats.length, 1);
  await fx.tick(step);
  assert.deepEqual(fx.timeouts, []);
  const hb = fx.heartbeats[1];
  assert.equal(hb.silentMs, 2 * toolMs);
  assert.deepEqual(hb.reasons, ['process_cpu', 'process_io']);
  assert.equal(hb.cpuDeltaMs, 120);
  assert.equal(hb.ioDeltaBytes, 6144);
  await fx.complete();
});

test('a recovered process sample fills the missing counters without dropping the transcript baseline', async t => {
  let calls = 0;
  const fx = await openTurn(t, {probe: async () => {
    const snap = activity(++calls);
    if (calls <= 2) snap.process.error = 'Unavailable';
    if (calls !== 3) snap.transcriptFiles['transcript.jsonl'] = {size: calls * 10, mtimeMs: start};
    return snap;
  }});
  await fx.tick(step);
  await fx.tick(step);
  assert.deepEqual(fx.heartbeats[0].reasons, ['transcript']);
  await fx.tick(step);
  assert.equal(fx.heartbeats.length, 1);
  await fx.tick(step);
  assert.deepEqual(fx.heartbeats[1].reasons, ['transcript', 'process_cpu', 'process_io']);
  assert.equal(fx.heartbeats[1].logDeltaBytes, 20);
  assert.equal(fx.heartbeats[1].cpuDeltaMs, 150);
  await fx.complete();
});

test('previously observed files distinguish a stall from unavailable probes at the deadline', async t => {
  const fx = await openTurn(t, {probe: async options => {
    if (Date.now() - start >= toolMs) throw Error('Probe failed');
    return sampleGeminiToolLiveness(options);
  }});
  await fx.tick(step);
  await fx.tick(step);
  assert.equal(fx.checkFailure().livenessReason, 'no_activity');
  assert.deepEqual(fx.heartbeats, []);
});

test('background work that stalls times out a full window after its last heartbeat with merged task IDs', async t => {
  const fx = await openTurn(t);
  const otherId = fx.sessionId + '/task-7';
  fx.update({sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed',
    rawOutput: 'Tool is running as a background task with task id: ' + otherId});
  fs.appendFileSync(fx.transcript, JSON.stringify({source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
    content: 'Tool is running as a background task with task id: ' + otherId}) + '\n');
  await fx.tick(step);
  fs.appendFileSync(fx.log, 'progress');
  await fx.tick(step);
  assert.deepEqual(fx.heartbeats[0].backgroundTaskIds, [otherId, fx.taskId]);
  await fx.tick(step);
  await fx.tick(step - 1);
  assert.deepEqual(fx.timeouts, []);
  await fx.tick(1);
  assert.deepEqual(fx.checkFailure(), {
    sessionId: fx.sessionId, inputId: fx.inputId, turnId: fx.turnId, mode: 'tool_active', timeoutMs: toolMs,
    openToolCount: 0, backgroundTaskCount: 2, backgroundTaskIds: [otherId, fx.taskId],
    livenessReason: 'no_activity', heartbeatCount: 1, totalSilentMs: 2 * toolMs, maxDurationMs: maxMs,
  });
});

test('a partial ACP launch keeps its ID first and caps both event lists without losing the total', async t => {
  const ids = Array.from({length: 10}, (_, i) => 'session/task-' + i);
  let samples = 0;
  const fx = await openTurn(t, {probe: async () => ({
    ...activity(Math.min(++samples, 2)), transcriptActiveTaskIds: ids,
  })});
  fx.update({sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'in_progress',
    rawOutput: {output: 'Tool is running as a background task with task id: ' + ids[9] + '.'}});
  fx.update({sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed'});
  await fx.tick(step);
  await fx.tick(step);
  const expected = [ids[9], ...ids.slice(0, 7)];
  assert.deepEqual(fx.heartbeats[0].backgroundTaskIds, expected);
  assert.equal(fx.heartbeats[0].openToolCount, 0);
  await fx.tick(step);
  await fx.tick(step);
  const timeout = fx.checkFailure();
  assert.equal(timeout.backgroundTaskCount, ids.length);
  assert.deepEqual(timeout.backgroundTaskIds, expected);
});

test('continuous progress cannot extend silence beyond the absolute cap between ticks', async t => {
  const cap = 1750;
  let n = 0;
  const fx = await openTurn(t, {cap, probe: async () => activity(++n)});
  await fx.tick(step);
  await fx.tick(step);
  await fx.tick(step);
  await fx.tick(249);
  assert.deepEqual(fx.timeouts, []);
  await fx.tick(1);
  const timeout = fx.checkFailure();
  assert.equal(timeout.livenessReason, 'max_duration');
  assert.equal(timeout.maxDurationMs, cap);
  assert.equal(timeout.totalSilentMs, cap);
  assert.equal(timeout.heartbeatCount, 2);
  assert.equal(fx.heartbeats.length, 2);
  assert.equal(n, 3);
  assert.deepEqual(timeout.openToolIds, ['cmd']);
});

test('the first sample arriving at the stall deadline cannot establish progress', async t => {
  let release!: (sample: GeminiToolLivenessSnapshot) => void;
  const fx = await openTurn(t, {probe: () => new Promise(resolve => { release = resolve; })});
  await fx.tick(step);
  await fx.tick(step);
  release(activity(10));
  await fx.tick(0);
  const timeout = fx.checkFailure();
  assert.equal(timeout.livenessReason, 'no_activity');
  assert.equal(timeout.totalSilentMs, toolMs);
  assert.equal(timeout.heartbeatCount, 0);
  assert.deepEqual(fx.heartbeats, []);
});

test('the recovery sample after a rejected probe cannot turn a static log into progress', async t => {
  let calls = 0;
  const fx = await openTurn(t, {probe: async () => {
    if (++calls === 1) throw Error('Probe failed');
    return {...activity(1), taskLogs: {'task-42.log': {size: 5, mtimeMs: start}}};
  }});
  await fx.tick(step);
  await fx.tick(step);
  assert.equal(fx.heartbeats.length, 0);
  assert.equal(fx.checkFailure().livenessReason, 'no_activity');
});

for (const failure of ['rejected', 'unavailable']) {
  test('no extension at the tool deadline when the liveness probe is ' + failure, async t => {
    const fx = await openTurn(t, {probe: async () => {
      if (failure === 'rejected') throw Error('Probe failed');
      const snap = activity(Date.now() - start);
      snap.process.error = 'Unavailable';
      return snap;
    }});
    await fx.tick(step);
    await fx.tick(step - 1);
    assert.deepEqual(fx.timeouts, []);
    await fx.tick(1);
    const timeout = fx.checkFailure();
    assert.equal(timeout.livenessReason, 'probe_unavailable');
    assert.equal(timeout.heartbeatCount, 0);
    assert.equal(timeout.totalSilentMs, toolMs);
    assert.deepEqual(fx.heartbeats, []);
  });
}

test('idle timeout ignores growing files and transcript task IDs and retains the exact legacy fields', async t => {
  let probes = 0;
  const fx = await openTurn(t, {idle: true, probe: async () => activity(++probes)});
  fs.appendFileSync(fx.log, 'progress');
  await fx.tick(idleMs - 1);
  fx.update({sessionUpdate: 'session_info_update', title: 'Metadata'});
  assert.deepEqual(fx.timeouts, []);
  await fx.tick(1);
  assert.deepEqual(fx.checkFailure(), {
    sessionId: fx.sessionId, inputId: fx.inputId, turnId: fx.turnId, mode: 'idle',
    timeoutMs: idleMs, openToolCount: 0, backgroundTaskCount: 0,
  });
  assert.equal(probes, 0);
  assert.deepEqual(fx.heartbeats, []);
});

test('a background launch string inside synchronous stdout does not enable liveness probing', async t => {
  let probes = 0;
  const fx = await openTurn(t, {probe: async () => activity(++probes)});
  fx.update({sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'completed',
    rawOutput: {output: 'Command exited with code 0.\nTool is running as a background task with task id: fake'}});
  await fx.tick(idleMs);
  const timeout = fx.checkFailure();
  assert.equal(timeout.mode, 'idle');
  assert.equal(timeout.backgroundTaskCount, 0);
  assert.equal(probes, 0);
});

async function pendingProbe(t: TestContext, cap = maxMs) {
  let release!: (sample: GeminiToolLivenessSnapshot) => void;
  const pending = new Promise<GeminiToolLivenessSnapshot>(resolve => { release = resolve; });
  let calls = 0;
  const fx = await openTurn(t, {
    cap, probe: () => ++calls === 2 ? pending : Promise.resolve(activity(calls)),
  });
  await fx.tick(step);
  await fx.tick(step);
  assert.equal(calls, 2);
  assert.equal(fx.heartbeats.length, 0);
  assert.equal(fx.timeouts.length, 0);
  return {...fx, release: () => release(activity(2)), calls: () => calls};
}

test('a pending probe cannot hold the turn open past the duration cap', async t => {
  const fx = await pendingProbe(t, 1250);
  await fx.tick(249);
  assert.equal(fx.timeouts.length, 0);
  await fx.tick(1);
  const timeout = fx.checkFailure();
  assert.equal(timeout.livenessReason, 'max_duration');
  assert.equal(timeout.totalSilentMs, 1250);
  fx.release();
  await fx.tick(maxMs);
  assert.equal(fx.heartbeats.length, 0);
  assert.equal(fx.timeouts.length, 1);
});

test('the exact duration cap times out without launching another probe', async t => {
  let calls = 0;
  const fx = await openTurn(t, {cap: toolMs, probe: () => {
    if (++calls === 1) return Promise.resolve({...activity(1), transcriptActiveTaskIds: ['task-1']});
    return new Promise(() => {});
  }});
  await fx.tick(step);
  await fx.tick(step);
  const timeout = fx.checkFailure();
  assert.equal(timeout.livenessReason, 'max_duration');
  assert.equal(timeout.totalSilentMs, toolMs);
  assert.deepEqual(timeout.backgroundTaskIds, ['task-1']);
  assert.equal(calls, 1);
});

const passiveUpdates = [
  {sessionUpdate: 'session_info_update', title: 'Metadata'},
  {sessionUpdate: 'available_commands_update', availableCommands: []},
  {sessionUpdate: 'config_option_update', configOptions: acp.session.configOptions},
  {sessionUpdate: 'agent_message_chunk', content: {type: 'image'}},
  {sessionUpdate: 'agent_thought_chunk', content: {type: 'resource'}},
  {sessionUpdate: 'unknown_update'},
];

test('repeated passive ACP updates cannot postpone the first tool stall deadline', async t => {
  let calls = 0;
  const fx = await openTurn(t, {probe: async () => { calls++; return activity(1); }});
  for (let i = 0; i < 2; i++) {
    await fx.tick(step - 1);
    passiveUpdates.forEach(fx.update);
    assert.deepEqual(fx.timeouts, []);
    await fx.tick(1);
  }
  const timeout = fx.checkFailure();
  assert.equal(timeout.mode, 'tool_active');
  assert.equal(timeout.livenessReason, 'no_activity');
  assert.equal(timeout.totalSilentMs, toolMs);
  assert.equal(timeout.heartbeatCount, 0);
  assert.equal(calls, 2);
  assert.deepEqual(fx.heartbeats, []);
});

test('passive ACP updates preserve pending probes, heartbeat state and the absolute tool cap', async t => {
  const fx = await pendingProbe(t, 2 * toolMs);
  passiveUpdates.forEach(fx.update);
  fx.release();
  await fx.tick(0);
  assert.equal(fx.heartbeats.length, 1);
  for (let count = 1; count <= 2; count++) {
    await fx.tick(step - 1);
    const active = fx.agent['active']!;
    const {livenessBaseline, livenessNote} = active;
    assert.ok(livenessBaseline && livenessNote);
    for (const update of passiveUpdates) {
      fx.update(update);
      assert.equal(active.toolSilentSinceMs, start, update.sessionUpdate);
      assert.equal(active.lastLivenessProgressMs, start + toolMs + (count - 1) * step, update.sessionUpdate);
      assert.equal(active.livenessBaseline, livenessBaseline, update.sessionUpdate);
      assert.equal(active.livenessHeartbeatCount, count, update.sessionUpdate);
      assert.equal(active.livenessNote, livenessNote, update.sessionUpdate);
    }
    assert.deepEqual(fx.timeouts, []);
    await fx.tick(1);
  }
  const timeout = fx.checkFailure();
  assert.equal(timeout.mode, 'tool_active');
  assert.equal(timeout.livenessReason, 'max_duration');
  assert.equal(timeout.totalSilentMs, 2 * toolMs);
  assert.equal(timeout.heartbeatCount, 2);
  assert.deepEqual(fx.heartbeats.map(hb => hb.silentMs), [toolMs, toolMs + step]);
  assert.equal(fx.calls(), 3);
});

for (const update of [
  {sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'in_progress', title: 'Updated'},
  {sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'Working'}},
]) {
  test('an ACP ' + update.sessionUpdate + ' discards a pending sample and starts one fresh baseline', async t => {
    const fx = await pendingProbe(t);
    fx.update(update);
    fx.release();
    await fx.tick(0);
    await fx.tick(step);
    assert.equal(fx.heartbeats.length, 0);
    assert.equal(fx.calls(), 3);
    await fx.tick(step);
    assert.equal(fx.heartbeats.length, 1);
    assert.equal(fx.heartbeats[0].silentMs, toolMs);
    assert.equal(fx.heartbeats[0].heartbeatCount, 1);
    await fx.complete();
  });
}

test('manual permission pauses an in-flight probe across the cap and resumes with a new baseline', async t => {
  const fx = await pendingProbe(t);
  fx.send({id: 'question', method: 'session/request_permission', params: {
    sessionId: fx.sessionId, options: [{optionId: 'once', kind: 'allow_once'}],
  }});
  const respond = fx.answer();
  assert.ok(respond);
  await fx.tick(maxMs);
  assert.equal(fx.calls(), 2);
  assert.equal(fx.timeouts.length, 0);
  respond({optionId: 'once'});
  fx.release();
  await fx.tick(0);
  await fx.tick(step);
  assert.equal(fx.heartbeats.length, 0);
  assert.equal(fx.calls(), 3);
  await fx.tick(step);
  assert.equal(fx.heartbeats[0].silentMs, toolMs);
  await fx.complete();
});

for (const action of ['interrupt', 'close']) {
  test(action + ' invalidates an in-flight probe and prevents rearming while awaiting cancellation', async t => {
    const fx = await pendingProbe(t);
    const stopping = action === 'close' ? fx.agent.close() : fx.agent.interrupt(fx.turnId);
    assert.equal(fx.cancels(), 1);
    assert.equal(fx.agent['active']?.silenceTimer, undefined);
    fx.release();
    await fx.tick(0);
    assert.deepEqual(fx.heartbeats, []);
    fx.update({sessionUpdate: 'usage_update', used: 1, size: 1024});
    assert.equal(fx.agent['active']?.silenceTimer, undefined);
    await fx.tick(maxMs);
    assert.deepEqual(fx.completed, []);
    assert.equal(fx.agent.dispatchBusyState('next'), 'busy_other_prompt');
    fx.finish('cancelled');
    await stopping;
    await fx.tick(maxMs);
    assert.equal(fx.calls(), 2);
    assert.deepEqual(fx.completed, ['interrupted']);
    assert.deepEqual(fx.heartbeats, []);
    assert.deepEqual(fx.timeouts, []);
    assert.deepEqual(fx.failures, []);
  });
}

for (const boundary of ['completion', 'transport failure', 'RPC error']) {
  test('a queued probe result cannot publish after prompt ' + boundary, async t => {
    const fx = await pendingProbe(t);
    // Queue the probe continuation before the RPC promise handler in the same event loop turn.
    fx.release();
    if (boundary === 'completion') fx.finish();
    else if (boundary === 'transport failure') fx.disconnect();
    else fx.rejectPrompt();
    await fx.tick(0);
    await fx.tick(maxMs);
    assert.equal(fx.calls(), 2);
    assert.deepEqual(fx.heartbeats, []);
    assert.deepEqual(fx.timeouts, []);
    assert.deepEqual(fx.completed, boundary === 'completion' ? ['completed'] : []);
    assert.equal(fx.failures.length, boundary === 'completion' ? 0 : 1);
  });
}

test('manager persists the heartbeat as one native event without changing the running conversation or input', async t => {
  const fx = await openTurn(t);
  await fx.tick(step);
  fs.appendFileSync(fx.log, 'working');
  await fx.tick(step);
  const {store, chat, inputId, sessionId, turnId} = fx;
  store.update(chat.id, {nativeId: sessionId});
  store.patchMessage(inputId, {status: 'accepted', nativeTurnId: turnId});
  const before = store.get(chat.id), input = store.message(inputId);
  const ctx = createTestManagerContext({
    store, event: (id, type, title, payload) => store.event(id, type, title, payload),
  });
  assert.equal(before.status, 'running');
  assert.equal(fx.heartbeats.length, 1);
  createTurnEngine(ctx).onEvent(chat.id, 'gemini/tool_heartbeat', fx.heartbeats[0]);
  const rows = store.db.prepare('SELECT type, title, body FROM events WHERE conversation_id=?').all(chat.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'native');
  assert.equal(rows[0].title, 'gemini/tool_heartbeat');
  assert.deepEqual(JSON.parse(String(rows[0].body)), fx.heartbeats[0]);
  assert.deepEqual(store.get(chat.id), before);
  assert.deepEqual(store.message(inputId), input);
  await fx.complete();
});
