import assert from 'node:assert/strict';
import childProcess, {type ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import type {Config} from '../src/config.ts';
import type {Engine, Message} from '../src/types.ts';
import {WorkerPoolService} from '../src/worker-pool.ts';
import {createDefaultWorkerExecutor, runWorkerCli} from '../src/worker-pool-exec.ts';
import {killWorkerProcessTree} from '../src/worker-pool-git.ts';
import {WINDOWS_TASKKILL_TIMEOUT_MS, WINDOWS_TREE_KILL_TIMEOUT_MS} from '../src/process-lifecycle.ts';
import {parseWorkerReport, type WorkerLiveTelemetry} from '../src/worker-pool-schema.ts';
import {sanitizeTelemetryLabel, WorkerStreamTelemetryTracker} from '../src/worker-stream-telemetry.ts';

const line = (event: object) => JSON.stringify(event) + '\n';
const step = (step_update: object) => line({event: 'step_update', step_update});
const activeTool = {step_type: 'tool', step_index: 1, state: 'ACTIVE', tool_name: 'read_file'};
const response = {step_type: 'agent_response', step_index: 2, state: 'ACTIVE'};
const claudeTool = line({type: 'assistant', message: {content: [{type: 'tool_use', id: 't', name: 'Read'}]}});
const startTool = {type: 'item.started', item: {type: 'command_execution', id: 'item_2', command: 'ignored argument'}};
const endTool = {type: 'item.completed', item: {type: 'command_execution', id: 'item_2', exit_code: 0}};
const message = (id: string, text: string, phase = 'commentary') => ({
  type: 'item.completed', item: {type: 'agent_message', id, text, phase},
});

test('Codex buffers split lines, tracks concurrent tools and favors the final answer over later commentary', () => {
  const tracker = new WorkerStreamTelemetryTracker('codex');
  assert.equal(tracker.snapshot().phase, 'starting');
  assert.equal(tracker.feedChunk(' \n{"type":"thread.'), false);
  assert.equal(tracker.feedChunk('started","thread_id":"a"}\r\n' + line({type: 'turn.started'})), true);
  assert.equal(tracker.snapshot().phase, 'thinking');
  tracker.feedChunk(line(startTool) + line({type: 'item.started', item: {id: 'm', type: 'mcp_tool_call', tool: 'read_file'}}));
  assert.equal(tracker.snapshot().openTools, 2);
  assert.equal(tracker.snapshot().lastTool, 'read_file');
  tracker.feedChunk(line(endTool) + line(message('item_3', 'progress')));
  assert.equal(tracker.snapshot().phase, 'tool');
  assert.equal(tracker.extractFinalText(), 'progress');
  tracker.feedChunk(line({type: 'item.completed', item: {id: 'm', type: 'mcp_tool_call'}}));
  assert.equal(tracker.hasOpenTools(), false);
  assert.equal(tracker.snapshot().phase, 'thinking');
  tracker.feedChunk(line(message('item_4', 'final report', 'final_answer')) + line(message('item_5', 'late note')));
  assert.equal(tracker.snapshot().phase, 'responding');
  tracker.feedChunk(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 41, output_tokens: 9, cached_input_tokens: 30}}));
  tracker.flush();
  assert.equal(tracker.extractFinalText(), 'final report');
  const {lastActivityAt, ...stats} = tracker.snapshot();
  assert.ok(Number.isFinite(Date.parse(lastActivityAt)));
  assert.deepEqual(stats, {phase: 'responding', lastTool: 'read_file', toolCalls: 2, openTools: 0, steps: 5, activitySeq: 10, tokens: 50});
  assert.match(tracker.formatActivityLog(), /command_execution exit=0/);
  assert.doesNotMatch(tracker.formatActivityLog(), /ignored argument|late note/);
});

test('Codex ignores replayed answers and late non-tool starts using the normalized item ID', () => {
  const tracker = new WorkerStreamTelemetryTracker('codex');
  const id = 'a'.repeat(128);
  assert.equal(tracker.feedChunk(line(message(id + '1', 'original', 'final_answer'))), true);
  const before = tracker.snapshot();
  const log = tracker.formatActivityLog();
  assert.equal(tracker.feedChunk(line(message(id + '2', 'replacement', 'final_answer'))), false);
  assert.equal(tracker.feedChunk(line({type: 'item.started', item: {type: 'agent_message', id}})), false);
  assert.equal(tracker.feedChunk(line({type: 'item.completed', item: {type: 'reasoning', id}})), false);
  assert.equal(tracker.extractFinalText(), 'original');
  assert.deepEqual(tracker.snapshot(), before);
  assert.equal(tracker.formatActivityLog(), log);
});

test('Codex accepts unkeyed completions independently without holding an empty tool ID open', () => {
  const tracker = new WorkerStreamTelemetryTracker('codex');
  assert.equal(tracker.feedChunk(line({type: 'item.started', item: {type: 'tool_call', id: ''}})), false);
  assert.equal(tracker.feedChunk(line(message('', 'first'))), true);
  assert.equal(tracker.feedChunk(line(message('', 'second'))), true);
  assert.equal(tracker.snapshot().steps, 2);
  assert.equal(tracker.snapshot().openTools, 0);
  assert.equal(tracker.extractFinalText(), 'second');
});

test('Gemini deduplicates active steps and recovers partial deltas before result', () => {
  const tracker = new WorkerStreamTelemetryTracker('gemini');
  tracker.feedChunk(line({event: 'init', init: {model: 'sample'}}));
  const read = {step_type: 'tool', step_index: 1, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {AbsolutePath: 'src\\sample.ts'}}};
  tracker.feedChunk(step(read) + step(read));
  assert.equal(tracker.snapshot().toolCalls, 1);
  assert.equal(tracker.snapshot().phase, 'tool');
  assert.equal(tracker.snapshot().lastTool, 'read_file: sample.ts');
  tracker.feedChunk(step({...read, state: 'DONE'}));
  assert.equal(tracker.hasOpenTools(), false);
  assert.equal(tracker.snapshot().steps, 1);
  tracker.feedChunk(step({...response, text_delta: 'Partial ', usage: {total_tokens: 5}}));
  tracker.feedChunk(step({...response, text_delta: 'report', usage: {total_tokens: 8}}));
  tracker.feedChunk(step({...response, step_index: 3, usage: {input_tokens: 2, output_tokens: 1}}));
  tracker.feedChunk('{"event":"step_update"');
  tracker.flush();
  assert.equal(tracker.extractFinalText(), 'Partial report');
  assert.equal(tracker.snapshot().tokens, 11);
  assert.equal(tracker.snapshot().phase, 'responding');
  tracker.feedChunk(line({event: 'result', result: {response: 'Final report', usage: {total_tokens: 19}}}));
  assert.equal(tracker.extractFinalText(), 'Final report');
  assert.equal(tracker.snapshot().tokens, 19);
});

test('Codex ignores repeated item starts and turn receipts while counting new usage once per turn', () => {
  const tracker = new WorkerStreamTelemetryTracker('codex');
  const started = line({type: 'item.started', item: {type: 'reasoning', id: 'r'}});
  assert.equal(tracker.feedChunk(started), true);
  assert.equal(tracker.feedChunk(started), false);
  assert.equal(tracker.feedChunk(line(startTool)), true);
  assert.equal(tracker.feedChunk(line(startTool)), false);
  assert.equal(tracker.snapshot().toolCalls, 1);
  const done = (n: number) => line({type: 'turn.completed', usage: {output_tokens: n}});
  assert.equal(tracker.feedChunk(done(0)), true);
  assert.equal(tracker.hasOpenTools(), false);
  assert.equal(tracker.feedChunk(done(0)), false);
  assert.equal(tracker.feedChunk(done(4)), true);
  assert.equal(tracker.feedChunk(done(4) + done(3) + done(4)), false);
  assert.equal(tracker.feedChunk(done(6)), true);
  tracker.feedChunk(line({type: 'turn.started'}) + done(4));
  assert.equal(tracker.snapshot().tokens, 10);
});

test('Gemini counts one response step across deltas and filters repeated input, tool labels and usage', () => {
  const tracker = new WorkerStreamTelemetryTracker('gemini');
  const input = step({step_type: 'user_input', step_index: 0});
  assert.equal(tracker.feedChunk(input), true);
  assert.equal(tracker.feedChunk(input), false);
  tracker.feedChunk(step(activeTool));
  const renamed = {...activeTool, tool_name: 'write_file'};
  assert.equal(tracker.feedChunk(step(renamed)), true);
  assert.equal(tracker.snapshot().toolCalls, 1);
  assert.equal(tracker.feedChunk(step(renamed)), false);
  tracker.feedChunk(step({...renamed, state: 'DONE'}));
  for (const text_delta of ['one', ' two', ' three']) {
    assert.equal(tracker.feedChunk(step({...response, text_delta})), true);
  }
  assert.equal(tracker.snapshot().steps, 2);
  assert.equal(tracker.extractFinalText(), 'one two three');
  const usage = step({...response, usage: {total_tokens: 9}});
  assert.equal(tracker.feedChunk(usage), true);
  assert.equal(tracker.feedChunk(usage), false);
  assert.equal(tracker.feedChunk(step({...response, text_delta: ''})), false);
  assert.equal(tracker.snapshot().tokens, 9);
  assert.equal(tracker.snapshot().steps, 2);
});

test('duplicate Gemini ACTIVE frames compare the label of their own open tool', () => {
  const tracker = new WorkerStreamTelemetryTracker('gemini');
  tracker.feedChunk(step(activeTool) + step({...activeTool, step_index: 3, tool_name: 'write_file'}));
  const before = tracker.snapshot();
  assert.equal(tracker.feedChunk(step(activeTool)), false);
  assert.deepEqual(tracker.snapshot(), before);
});

test('Claude ignores repeated tool use and empty or unchanged assistant frames', () => {
  const tracker = new WorkerStreamTelemetryTracker('claude');
  const assistant = (content: object[], n = 0) =>
    line({type: 'assistant', message: {id: 'm', content, usage: {output_tokens: n}}});
  const tool = {type: 'tool_use', id: 't'.repeat(200), name: 'Read'};
  assert.equal(tracker.feedChunk(assistant([])), false);
  assert.equal(tracker.feedChunk(assistant([tool], 4)), true);
  const before = tracker.snapshot();
  assert.equal(tracker.feedChunk(assistant([tool], 4)), false);
  assert.equal(tracker.feedChunk(assistant([{type: 'text', text: ''}], 4)), false);
  assert.deepEqual(tracker.snapshot(), before);
  assert.equal(tracker.feedChunk(assistant([], 5)), true);
  assert.equal(tracker.snapshot().tokens, 5);
  assert.equal(tracker.feedChunk(assistant([], 5)), false);
  tracker.feedChunk(line({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: tool.id}]}}));
  assert.equal(tracker.snapshot().openTools, 0);
});

test('Claude tracks tool results, assistant text and final usage', () => {
  const tracker = new WorkerStreamTelemetryTracker('claude');
  tracker.feedChunk(line({type: 'system', subtype: 'init'}));
  assert.equal(tracker.snapshot().phase, 'thinking');
  tracker.feedChunk(line({type: 'assistant', message: {
    content: [{type: 'tool_use', id: 't', name: 'Read', input: {file_path: 'src/thing.ts'}}],
    usage: {input_tokens: 10, output_tokens: 2},
  }}));
  assert.equal(tracker.snapshot().openTools, 1);
  assert.equal(tracker.snapshot().lastTool, 'Read: thing.ts');
  assert.equal(tracker.snapshot().tokens, 12);
  tracker.feedChunk(line({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 't'}]}}));
  assert.equal(tracker.hasOpenTools(), false);
  assert.equal(tracker.snapshot().steps, 1);
  tracker.feedChunk(line({type: 'assistant', message: {content: [{type: 'text', text: 'one '}, {type: 'text', text: 'two'}]}}));
  assert.equal(tracker.extractFinalText(), 'one two');
  tracker.feedChunk(line({type: 'result', result: 'complete', usage: {input_tokens: 14, output_tokens: 9}}));
  assert.equal(tracker.extractFinalText(), 'complete');
  assert.equal(tracker.snapshot().tokens, 23);
});

test('Claude counts only fresh results in mixed blocks and ignores replay-only messages', () => {
  const tracker = new WorkerStreamTelemetryTracker('claude');
  const results = (...ids: string[]) => line({type: 'user', message: {
    content: ids.map(tool_use_id => ({type: 'tool_result', tool_use_id})),
  }});
  const id = 'x'.repeat(128);
  assert.equal(tracker.feedChunk(claudeTool + results(id + '1')), true);
  assert.equal(tracker.snapshot().openTools, 1);
  assert.equal(tracker.feedChunk(results(id, 't', 't', id + '2')), true);
  const before = tracker.snapshot();
  assert.equal(before.steps, 2);
  assert.equal(before.activitySeq, 3);
  assert.equal(before.openTools, 0);
  assert.equal(tracker.feedChunk(results(id, 't')), false);
  assert.equal(tracker.feedChunk(results('')), false);
  assert.equal(tracker.feedChunk(line({type: 'assistant', message: {
    content: [{type: 'tool_use', id: id + '3', name: 'Write'}],
  }})), false);
  assert.deepEqual(tracker.snapshot(), before);
});

test('legacy single JSON responses and plain text survive arbitrary chunks and missing newlines', () => {
  for (const [engine, text] of [
    ['claude', '{"result":"sample"}'], ['gemini', '{\n  "response":"sample"\n}'], ['codex', ' sample \n'],
  ] as const) {
    const tracker = new WorkerStreamTelemetryTracker(engine);
    for (const char of text) tracker.feedChunk(char);
    tracker.flush();
    assert.equal(tracker.isStreaming(), false);
    assert.equal(tracker.extractFinalText(), 'sample');
  }
});

test('telemetry keeps only safe labels and bounds the recent log to 64 KiB', () => {
  const marker = 'aB7C'.repeat(6);
  assert.equal(sanitizeTelemetryLabel('folder\\file\u0000.ts'), 'file.ts');
  assert.equal(sanitizeTelemetryLabel('a'.repeat(150))?.length, 80);
  const tracker = new WorkerStreamTelemetryTracker('gemini');
  for (const raw of ['Bearer ' + marker, 'token=' + marker, 's' + 'k-' + marker, 'dir/auth.json', '.env.local', 'dir\\.env', '']) {
    assert.equal(sanitizeTelemetryLabel(raw), null);
    tracker.feedChunk(line({event: 'step_update', step_update: {
      step_type: 'tool', step_index: 1, state: 'ACTIVE', tool_name: raw,
      tool_info: {parameters: {Path: raw}, output: marker},
    }}));
    assert.equal(tracker.snapshot().lastTool, 'tool');
  }
  assert.doesNotMatch(tracker.formatActivityLog(), /auth\.json|\.env|aB7C/);
  const codex = new WorkerStreamTelemetryTracker('codex');
  codex.feedChunk(line({type: 'error', message: marker}).repeat(3000));
  codex.feedChunk(line({type: 'turn.failed', error: {message: marker}}));
  assert.ok(Buffer.byteLength(codex.formatActivityLog()) <= 65536);
  assert.match(codex.formatActivityLog(), /turn\.failed$/);
  assert.ok(!codex.formatActivityLog().includes(marker));
});

test('large streams retain the newest 256 keys and preserve cumulative usage and step counts', () => {
  const gemini = new WorkerStreamTelemetryTracker('gemini');
  const codex = new WorkerStreamTelemetryTracker('codex');
  const id = (i: number) => String(i).padEnd(200, 'a');
  for (let i = 0; i < 5000; i++) {
    gemini.feedChunk(step({...response, step_index: i, usage: {total_tokens: 3}}));
    codex.feedChunk(line({type: 'item.started', item: {type: 'reasoning', id: id(i)}}));
  }
  for (let i = 0; i < 5001; i++) {
    codex.feedChunk(line({type: 'item.started', item: {type: 'tool_call', id: id(i)}}));
  }
  assert.equal(gemini.snapshot().steps, 5000);
  gemini.feedChunk(step({...response, step_index: 4999, usage: {total_tokens: 7}}));
  assert.equal(gemini.snapshot().tokens, 15004);
  for (const keys of [gemini['stepTokens'], gemini['seenResponseSteps']]) {
    assert.equal(keys.size, 256);
    assert.equal(keys.keys().next().value, 4744);
  }
  assert.equal(codex.snapshot().toolCalls, 5001);
  assert.equal(codex.snapshot().openTools, 256);
  assert.equal(codex['seenItemIds'].size, 256);
  assert.equal(codex['openToolIds'].keys().next().value, id(4745).slice(0, 128));
  assert.equal(codex['seenItemIds'].keys().next().value, id(4744).slice(0, 128));
  for (const keys of [codex['openToolIds'], codex['seenItemIds']]) {
    assert.ok([...keys.keys()].every(key => key.length <= 128));
  }
  const complete = (i: number) => line({type: 'item.completed', item: {type: 'tool_call', id: id(i)}});
  codex.feedChunk(complete(5000));
  assert.equal(codex.snapshot().openTools, 255);
  for (let i = 4999; i >= 0; i--) codex.feedChunk(complete(i));
  assert.equal(codex.snapshot().openTools, 0);
  assert.equal(codex.snapshot().steps, 5001);
  assert.equal(codex['completedIds'].size, 256);
  assert.equal(codex['completedIds'].keys().next().value, id(255).slice(0, 128));
  assert.equal(codex.feedChunk(complete(255) + complete(0)), false);
  assert.ok(Buffer.byteLength(codex.formatActivityLog()) <= 65536);
});

function simulatedCli(t: TestContext, timeoutMs = 5000, engine: Engine = 'codex', idleTimeoutMs = 500) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout']});
  const controller = new AbortController();
  const snapshots: WorkerLiveTelemetry[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    exitCode: null, signalCode: null, kill: () => child.emit('close', null, 'SIGTERM'),
  });
  const result = runWorkerCli({
    bin: 'mock', args: [], cwd: '.', env: {}, engine, stdinText: '',
    timeoutMs, idleTimeoutMs, toolIdleTimeoutMs: 1500,
    signal: controller.signal, onChild() {}, onTelemetry: data => snapshots.push(data),
  }, () => child as unknown as ChildProcess);
  return {child, result, snapshots, controller, tick: (ms: number) => t.mock.timers.tick(ms)};
}

test('silent CLI hits idle first', async t => {
  const cli = simulatedCli(t);
  cli.tick(500);
  assert.equal((await cli.result).timeoutKind, 'idle');
});

test('Codex errors and failed turns remain diagnostic and cannot postpone idle', async t => {
  const cli = simulatedCli(t);
  for (let i = 0; i < 4; i++) {
    cli.tick(110);
    cli.child.stdout.write(line({type: 'error', message: 'private'}) + line({type: 'turn.failed'}));
  }
  cli.tick(60);
  const res = await cli.result;
  assert.equal(res.timeoutKind, 'idle');
  assert.equal(res.telemetry?.activitySeq, 0);
  assert.equal(res.telemetry?.lastActivityAt, new Date(0).toISOString());
  assert.deepEqual(cli.snapshots, []);
  assert.equal(res.rawOutput, '');
  assert.match(res.activityLog!, /error\n.*turn\.failed/);
  assert.doesNotMatch(res.activityLog!, /private/);
});

for (const [engine, name, frame, timeoutKind] of [
  ['codex', 'tool start', line(startTool), 'tool_idle'],
  ['codex', 'reasoning start', line({type: 'item.started', item: {type: 'reasoning', id: 'r'}}), 'idle'],
  ['gemini', 'ACTIVE tool', step(activeTool), 'tool_idle'],
  ['gemini', 'empty response', step({...response, text_delta: ''}), 'idle'],
  ['gemini', 'user input', step({step_type: 'user_input'}), 'idle'],
  ['claude', 'tool use', claudeTool, 'tool_idle'],
] as const) {
  test(engine + ' repeated ' + name + ' cannot extend ' + timeoutKind, async t => {
    const cli = simulatedCli(t, 5000, engine);
    cli.child.stdout.write(frame);
    const deadline = timeoutKind === 'idle' ? 500 : 1500;
    for (let elapsed = 100; elapsed < deadline; elapsed += 100) {
      cli.tick(100);
      cli.child.stdout.write(frame);
    }
    cli.tick(100);
    const res = await cli.result;
    assert.equal(res.timeoutKind, timeoutKind);
    assert.equal(res.telemetry?.activitySeq, 1);
    assert.equal(res.telemetry?.toolCalls, timeoutKind === 'tool_idle' ? 1 : 0);
    assert.equal(cli.snapshots.length, 1);
    assert.equal(res.rawOutput, '');
  });
}

for (const [engine, start, completion] of [
  ['codex', line(startTool), line(endTool)],
  ['gemini', step(activeTool), step({...activeTool, state: 'DONE'})],
  ['claude', claudeTool, line({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: 't'}]}})],
] as const) {
  for (const withStart of [true, false]) {
    const scenario = withStart ? 'after a start' : 'without a start';
    test(engine + ' counts a completion ' + scenario + ' once and ignores replays and late starts at idle', async t => {
      const cli = simulatedCli(t, 5000, engine, 1000);
      const kill = t.mock.method(cli.child, 'kill');
      if (withStart) cli.child.stdout.write(start);
      cli.tick(900);
      cli.child.stdout.write(completion);
      const completed = cli.snapshots.at(-1)!;
      assert.equal(completed.steps, 1);
      assert.equal(completed.activitySeq, withStart ? 2 : 1);
      assert.equal(completed.toolCalls, withStart ? 1 : 0);
      assert.equal(completed.openTools, 0);
      assert.equal(completed.phase, 'thinking');
      assert.equal(completed.lastActivityAt, new Date(900).toISOString());

      cli.tick(900);
      cli.child.stdout.write(completion);
      cli.child.stdout.write(start);
      cli.tick(99);
      assert.equal(kill.mock.callCount(), 0);
      cli.tick(1);
      assert.equal(kill.mock.callCount(), 1);
      const result = await cli.result;
      assert.equal(result.timeoutKind, 'idle');
      assert.deepEqual(result.telemetry, completed);
      assert.equal(cli.snapshots.length, completed.activitySeq);
    });
  }
}

for (const abort of [true, false]) {
  test((abort ? 'abort' : 'timeout') + ' releases inherited stdio if close never arrives', async t => {
    const cli = simulatedCli(t);
    const kill = t.mock.method(cli.child, 'kill', () => true);
    if (abort) cli.controller.abort();
    else cli.tick(500);
    assert.deepEqual(kill.mock.calls[0].arguments, ['SIGTERM']);
    await Promise.resolve();
    cli.tick(1999);
    assert.equal(cli.child.stdout.destroyed, false);
    cli.tick(1);
    const res = await cli.result;
    assert.equal(res.aborted, abort);
    assert.equal(res.timedOut, !abort);
    assert.equal(res.timeoutKind, abort ? null : 'idle');
    assert.ok(cli.child.stdin.destroyed && cli.child.stdout.destroyed && cli.child.stderr.destroyed);
  });
}

test('a synchronous close on timeout leaves no pending stream destruction', async t => {
  const cli = simulatedCli(t);
  cli.tick(500);
  assert.equal((await cli.result).timeoutKind, 'idle');
  cli.tick(10_000);
  assert.equal(cli.child.stdout.destroyed, false);
});

test('the default executors never promote a tool-only activity log to a worker report', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-report-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const [engine, frame, label] of [
    ['codex', line(startTool), 'command_execution'],
    ['gemini', step(activeTool), 'tool ACTIVE read_file'],
    ['claude', claudeTool, 'tool_use Read'],
  ] as const) {
    const cfg = {codex: 'codex', claude: 'claude', gemini: 'gemini'} as Config;
    const execute = createDefaultWorkerExecutor(cfg, bin => {
      assert.equal(bin, engine);
      const child = Object.assign(new EventEmitter(), {stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()});
      queueMicrotask(() => {
        child.stdout.write(frame);
        child.emit('close', 0, null);
      });
      return child as unknown as ChildProcess;
    });
    const result = await execute({
      batchId: 'batch', workerId: 'worker', engine, label: engine, model: 'test', effort: '', prompt: 'test',
      profile: {path: path.join(root, '.gemini'), id: 'test', engine, hasLogin: true, model: 'test', effort: ''},
      workspaceMode: 'read_only', cwd: root, scratchRoot: root, timeoutMs: 10000,
      signal: new AbortController().signal, onChild() {},
    });
    assert.ok(result.activityLog?.includes(label));
    assert.equal(result.streaming, true);
    assert.equal(result.stdout, result.activityLog);
    assert.equal(result.rawOutput, '');
    assert.equal(parseWorkerReport(result.rawOutput).summary, '');
  }
});

test('Windows waits for tree killer before forcing the root to exit, bounds a stuck killer, and falls back to taskkill', {
  skip: process.platform !== 'win32',
}, async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const stuckPython = Object.assign(new EventEmitter(), {exitCode: null, signalCode: null, kill: t.mock.fn()});
  const stuckTaskkill = Object.assign(new EventEmitter(), {exitCode: null, signalCode: null, kill: t.mock.fn()});
  let callIndex = 0;
  const start = t.mock.method(childProcess, 'spawn', () => (callIndex++ === 0 ? stuckPython : stuckTaskkill) as unknown as ChildProcess);
  syncBuiltinESMExports();
  t.after(() => {
    start.mock.restore();
    syncBuiltinESMExports();
  });
  const kill = t.mock.fn();
  const root = Object.assign(new EventEmitter(), {pid: 12345, exitCode: null, signalCode: null, kill}) as unknown as ChildProcess;
  const pending = killWorkerProcessTree(root);
  assert.equal(killWorkerProcessTree(root), pending);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(start.mock.calls[0].arguments[0], 'python');
  assert.deepEqual((start.mock.calls[0].arguments[1] as string[]).slice(-2), ['12345', String(process.pid)]);
  // Primary Python helper timeout falls back to bounded taskkill before forcing root exit.
  t.mock.timers.tick(WINDOWS_TREE_KILL_TIMEOUT_MS - 1);
  await Promise.resolve();
  assert.equal(callIndex, 1);
  assert.equal(kill.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(stuckPython.kill.mock.calls[0].arguments, ['SIGKILL']);
  assert.equal(callIndex, 2);
  assert.deepEqual(start.mock.calls[1].arguments.slice(0, 2), ['taskkill', ['/PID', '12345', '/T', '/F']]);
  assert.equal(kill.mock.callCount(), 0);
  t.mock.timers.tick(WINDOWS_TASKKILL_TIMEOUT_MS - 1);
  await Promise.resolve();
  assert.equal(kill.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(stuckTaskkill.kill.mock.calls[0].arguments, ['SIGKILL']);
  assert.deepEqual(kill.mock.calls[0].arguments, ['SIGKILL']);

  // When primary helper fails immediately (e.g. Python missing), Windows falls back to taskkill.
  const failedPrimary = Object.assign(new EventEmitter(), {exitCode: null as number | null, signalCode: null, kill: t.mock.fn()});
  const stuckTaskkill2 = Object.assign(new EventEmitter(), {exitCode: null, signalCode: null, kill: t.mock.fn()});
  let spawnIdx = 0;
  start.mock.mockImplementation(() => (spawnIdx++ === 0 ? failedPrimary : stuckTaskkill2) as unknown as ChildProcess);
  const kill2 = t.mock.fn();
  const root2 = Object.assign(new EventEmitter(), {pid: 23456, exitCode: null, signalCode: null, kill: kill2}) as unknown as ChildProcess;
  const pending2 = killWorkerProcessTree(root2);
  failedPrimary.exitCode = 9009;
  failedPrimary.emit('exit', 9009, null);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(spawnIdx, 2);
  assert.deepEqual(start.mock.calls[3].arguments.slice(0, 2), ['taskkill', ['/PID', '23456', '/T', '/F']]);
  t.mock.timers.tick(WINDOWS_TASKKILL_TIMEOUT_MS - 1);
  await Promise.resolve();
  assert.equal(kill2.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await pending2;
  assert.deepEqual(stuckTaskkill2.kill.mock.calls[0].arguments, ['SIGKILL']);
  assert.deepEqual(kill2.mock.calls[0].arguments, ['SIGKILL']);
});

test('Windows idle timeout kills the real grandchild inheriting worker stdout', {
  skip: process.platform !== 'win32', timeout: 25_000,
}, async () => {
  const parent = [
    "const child = require('node:child_process').spawn(process.execPath,",
    "  ['-e', 'setTimeout(() => {}, 30000)'], {stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true});",
    "child.once('spawn', () => console.log(child.pid));",
    'setTimeout(() => {}, 30000);',
  ].join('\n');
  const start = Date.now();
  const result = await runWorkerCli({
    bin: process.execPath, args: ['-e', parent], env: process.env, cwd: process.cwd(), engine: 'codex',
    timeoutMs: 20000, idleTimeoutMs: 1500, stdinText: '', signal: new AbortController().signal, onChild() {},
  });
  assert.match(result.stdout.trim(), /^\d+$/, result.stderr);
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  try {
    assert.equal(result.timedOut, true);
    assert.equal(result.timeoutKind, 'idle');
    assert.ok(Date.now() - start < 18000);
    assert.throws(() => process.kill(pid, 0), {code: 'ESRCH'});
  } catch (error) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
    throw error;
  }
});

test('unrecognized stream frames and an unfinished event cannot prolong idle or expose command text', async t => {
  const cli = simulatedCli(t);
  cli.tick(200);
  cli.child.stdout.write(line({type: 'heartbeat'}));
  cli.tick(200);
  cli.child.stdout.write('{"type":"item.started","item":{"command":"ignored argument"');
  cli.tick(100);
  const res = await cli.result;
  assert.equal(res.timeoutKind, 'idle');
  assert.equal(res.telemetry?.activitySeq, 0);
  assert.doesNotMatch(JSON.stringify(res), /ignored argument|heartbeat/);
});

test('legacy CLI output preserves the original stdout alongside the extracted answer', async t => {
  const cli = simulatedCli(t);
  const text = '{"response":"plain"}\n';
  cli.child.stdout.write(text);
  cli.child.emit('close', 0, null);
  const res = await cli.result;
  assert.equal(res.rawOutput, 'plain');
  assert.equal(res.streaming, false);
  assert.equal(res.stdout, text);
});

test('stream activity resets idle past the initial deadline and throttles updates by phase', async t => {
  const cli = simulatedCli(t);
  for (let i = 0; i < 4; i++) {
    cli.child.stdout.write(line({type: 'turn.started'}));
    cli.tick(400);
  }
  assert.equal(cli.snapshots.length, 2);
  cli.child.stdout.write(line(startTool) + line(endTool) + line(message('item_3', 'partial')));
  assert.deepEqual(cli.snapshots.slice(2).map(s => s.phase), ['tool', 'thinking', 'responding']);
  cli.child.emit('close', 0, null);
  const res = await cli.result;
  assert.equal(res.timedOut, false);
  assert.equal(res.rawOutput, 'partial');
});

test('open tools have a longer idle deadline and stderr noise cannot delay it', async t => {
  const cli = simulatedCli(t);
  cli.child.stdout.write(line(startTool));
  cli.tick(1200);
  cli.child.stderr.write('retry\n');
  cli.tick(300);
  const res = await cli.result;
  assert.equal(res.timeoutKind, 'tool_idle');
  assert.equal(res.telemetry?.openTools, 1);
  assert.doesNotMatch(res.stdout, /ignored argument/);
});

test('completed tools return to the short idle deadline and retain partial text', async t => {
  const cli = simulatedCli(t);
  cli.child.stdout.write(line(startTool));
  cli.tick(800);
  cli.child.stdout.write(line(endTool) + line(message('item_3', 'saved progress')));
  cli.tick(500);
  const res = await cli.result;
  assert.equal(res.timeoutKind, 'idle');
  assert.equal(res.rawOutput, 'saved progress');
  assert.match(res.activityLog!, /item.completed/);
});

test('activity cannot extend the absolute wall clock cap', async t => {
  const cli = simulatedCli(t, 1000);
  for (let i = 0; i < 3; i++) {
    cli.child.stdout.write(line({type: 'turn.started'}));
    cli.tick(350);
  }
  assert.equal((await cli.result).timeoutKind, 'wall_clock');
});

test('non-streaming CLI stdout and stderr chunks count as activity', async t => {
  const cli = simulatedCli(t);
  cli.tick(400);
  cli.child.stderr.write('loading');
  cli.tick(400);
  cli.child.stdout.write('plain');
  cli.tick(400);
  cli.child.emit('close', 0, null);
  const res = await cli.result;
  assert.equal(res.timedOut, false);
  assert.equal(res.rawOutput, 'plain');
});

test('chat overlay preserves idle array identity and changes only live card deltas', () => {
  const active = new Map<string, {telemetry: WorkerLiveTelemetry}>();
  const messages = [
    {id: 'plain'},
    {id: 'done', workerBatch: {status: 'completed'}},
    {id: 'live', workerBatch: {status: 'running', workers: [{workerId: 'w', status: 'running'}, {status: 'completed'}]}},
  ] as Message[];
  const overlay = () => WorkerPoolService.prototype.overlayLiveTelemetryOnMessages.call({active}, messages);
  assert.equal(overlay(), messages);
  const cache = new ChatDeltaCache();
  const base = cache.page('chat', 0, overlay());
  const telemetry = new WorkerStreamTelemetryTracker('codex').snapshot();
  active.set('w', {telemetry});
  const current = overlay();
  assert.equal(current[0], messages[0]);
  assert.equal(current[1], messages[1]);
  assert.equal(current[2].workerBatch!.workers[0].telemetry, telemetry);
  assert.equal(current[2].workerBatch!.workers[1], messages[2].workerBatch!.workers[1]);
  assert.equal(messages[2].workerBatch!.workers[0].telemetry, undefined);
  const delta = cache.page('chat', 0, current, base.messageRevision);
  assert.notEqual(delta.messageRevision, base.messageRevision);
  assert.deepEqual(delta.messageDelta.upserts, [current[2]]);
});
