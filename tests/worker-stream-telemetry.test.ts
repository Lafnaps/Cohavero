import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import type {Message} from '../src/types.ts';
import {WorkerPoolService} from '../src/worker-pool.ts';
import {runWorkerCli} from '../src/worker-pool-exec.ts';
import type {WorkerLiveTelemetry} from '../src/worker-pool-schema.ts';
import {sanitizeTelemetryLabel, WorkerStreamTelemetryTracker} from '../src/worker-stream-telemetry.ts';

const line = (event: object) => JSON.stringify(event) + '\n';
const startTool = {type: 'item.started', item: {type: 'command_execution', id: 'item_2', command: 'ignored argument'}};
const endTool = {type: 'item.completed', item: {type: 'command_execution', id: 'item_2', exit_code: 0}};
const message = (text: string, phase = 'commentary') => ({
  type: 'item.completed', item: {type: 'agent_message', id: 'item_3', text, phase},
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
  tracker.feedChunk(line(endTool) + line(message('progress')));
  assert.equal(tracker.snapshot().phase, 'tool');
  assert.equal(tracker.extractFinalText(), 'progress');
  tracker.feedChunk(line({type: 'item.completed', item: {id: 'm', type: 'mcp_tool_call'}}));
  assert.equal(tracker.hasOpenTools(), false);
  assert.equal(tracker.snapshot().phase, 'thinking');
  tracker.feedChunk(line(message('final report', 'final_answer')) + line(message('late note')));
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

test('Gemini deduplicates active steps and recovers partial deltas before result', () => {
  const tracker = new WorkerStreamTelemetryTracker('gemini');
  const step = (step_update: object) => line({event: 'step_update', step_update});
  tracker.feedChunk(line({event: 'init', init: {model: 'sample'}}));
  const read = {step_type: 'tool', step_index: 1, state: 'ACTIVE', tool_info: {name: 'read_file', parameters: {AbsolutePath: 'src\\sample.ts'}}};
  tracker.feedChunk(step(read) + step(read));
  assert.equal(tracker.snapshot().toolCalls, 1);
  assert.equal(tracker.snapshot().phase, 'tool');
  assert.equal(tracker.snapshot().lastTool, 'read_file: sample.ts');
  tracker.feedChunk(step({...read, state: 'DONE'}));
  assert.equal(tracker.hasOpenTools(), false);
  assert.equal(tracker.snapshot().steps, 1);
  const response = {step_type: 'agent_response', step_index: 2, state: 'ACTIVE'};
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

test('legacy single JSON responses and plain text survive arbitrary chunks and missing newlines', () => {
  for (const [engine, text] of [
    ['claude', '{"result":"sample"}'], ['gemini', '{\n  "response":"sample"\n}'], ['codex', ' sample \n'],
  ] as const) {
    const tracker = new WorkerStreamTelemetryTracker(engine);
    for (const char of text) tracker.feedChunk(char);
    tracker.flush();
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

function simulatedCli(t: TestContext, timeoutMs = 5000) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout']});
  const snapshots: WorkerLiveTelemetry[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    exitCode: null, signalCode: null, kill: () => child.emit('close', null, 'SIGTERM'),
  });
  const result = runWorkerCli({
    bin: 'mock', args: [], cwd: '.', env: {}, engine: 'codex', stdinText: '',
    timeoutMs, idleTimeoutMs: 500, toolIdleTimeoutMs: 1500,
    signal: new AbortController().signal, onChild() {}, onTelemetry: data => snapshots.push(data),
  }, () => child as unknown as ChildProcess);
  return {child, result, snapshots, tick: (ms: number) => t.mock.timers.tick(ms)};
}

test('silent CLI hits idle first', async t => {
  const cli = simulatedCli(t);
  cli.tick(500);
  assert.equal((await cli.result).timeoutKind, 'idle');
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
  assert.equal(res.stdout, text);
});

test('stream activity resets idle past the initial deadline and throttles updates by phase', async t => {
  const cli = simulatedCli(t);
  for (let i = 0; i < 4; i++) {
    cli.child.stdout.write(line({type: 'turn.started'}));
    cli.tick(400);
  }
  assert.equal(cli.snapshots.length, 2);
  cli.child.stdout.write(line(startTool) + line(endTool) + line(message('partial')));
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
  cli.child.stdout.write(line(endTool) + line(message('saved progress')));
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
