import test from 'node:test';
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {execFileSync, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {validateWorkerPoolConfig} from '../src/config.ts';
import {normalizeStartWorkersRequest, computeLegacyWorkerBatchHash, parseWorkerReport} from '../src/worker-pool-schema.ts';
import {assertWslAllowed, runWslWorker, runWslVerify, winPathToWslPath, wslCleanupScript, wslCodexStreamScript} from '../src/worker-pool-wsl.ts';
import type {WorkerEngineExecInput} from '../src/worker-pool-exec.ts';

const pool = {enabled: true, allowedWslDistros: ['dev.1', 'ci-2'], wslCodexPath: '/opt/cli/codex'};
const drive = (process.env.SystemDrive?.[0] ?? 'd').toLowerCase();
const local = drive.toUpperCase() + ':';
const folder = local + '\\one space\\two';
const request = {key: 'old', workers: [{goal: 'Build', workspace: 'worktree' as const, verifyCommand: 'make', allowedPaths: ['**']}]};

test('WSL is opt-in, with a bounded allowlist and an absolute Linux CLI path', () => {
  const defaults = validateWorkerPoolConfig({enabled: false});
  assert.deepEqual(defaults.allowedWslDistros, []);
  assert.equal(defaults.wslCodexPath, '/usr/local/bin/codex');
  for (const bad of [null, 1, 'dev', [1], ['x','x'], ['x','X'], ['a b'], ['x;'], [''], ['x\n'], ['x'.repeat(65)],
    Array.from({length: 17}, (_, i) => String(i))]) {
    assert.throws(() => validateWorkerPoolConfig({...pool, allowedWslDistros: bad}), /allowedWslDistros/);
  }
  for (const bad of [null, '', 'cli', '/', '/bin/', '//bin', '/./bin', '/bin/../cli', '/bin/cli\n', '/a b', '/a$b', '/a"b', '/a;b', '/' + 'x'.repeat(257)]) {
    assert.throws(() => validateWorkerPoolConfig({...pool, wslCodexPath: bad}), /wslCodexPath/);
  }
  assert.equal(validateWorkerPoolConfig(pool).wslCodexPath, pool.wslCodexPath);
  assert.throws(() => assertWslAllowed(pool, 'dev.1', 'linux'), {status: 400});
  assert.throws(() => assertWslAllowed(defaults, 'dev.1', 'win32'), {status: 400});
  assert.doesNotThrow(() => assertWslAllowed(pool, 'dev.1', 'win32'));
});

test('only canonical drive paths map to Linux mount paths', () => {
  assert.equal(winPathToWslPath(folder), '/mnt/' + drive + '/one space/two');
  assert.equal(winPathToWslPath(local + '/'), '/mnt/' + drive + '/');
  for (const value of ['relative', '/absolute', local + 'relative', '\\\\host\\share', local + '/a/../b',
    local + '/a:b', local + '/\0', local + '/\tfile', local + '/name\n']) assert.throws(() => winPathToWslPath(value));
});

test('G180 hashes remain stable, with effective distribution and explicit verification deadlines tracked separately', () => {
  const normalize = normalizeStartWorkersRequest;
  const legacy = normalize(request);
  assert.equal(legacy.requestHash, '0d63ad6dfa55c96bba7139675c1c3e4001a0ff1c6ca1b8a7cb2baf46fa8d6168');
  const item = request.workers[0];
  const wsl = normalize({...request, wslDistro: 'dev.1'});
  assert.equal(wsl.workers[0].wslDistro, 'dev.1');
  assert.notEqual(wsl.requestHash, legacy.requestHash);
  assert.equal(computeLegacyWorkerBatchHash(wsl, [300]), null);
  const override = normalize({...request, wslDistro: 'dev.1', workers: [{...item, wslDistro: 'ci-2'}]});
  assert.equal(override.workers[0].wslDistro, 'ci-2');
  assert.notEqual(wsl.requestHash, override.requestHash);
  for (const seconds of [30, 300, 900]) {
    const timed = normalize({...request, workers: [{...item, verifyTimeoutSeconds: seconds}]});
    assert.notEqual(timed.requestHash, legacy.requestHash);
    assert.equal(computeLegacyWorkerBatchHash(timed, [300]), null);
  }
  for (const seconds of [29, 901, 120.5, '60', null]) {
    assert.throws(() => normalize({...request, workers: [{...item, verifyTimeoutSeconds: seconds as number}]}), {status: 400});
  }
  for (const workspace of ['read_only','worktree'] as const) {
    assert.throws(() => normalize({...request, workers: [{goal: 'Build', workspace, verifyTimeoutSeconds: 30}]}), {status: 400});
  }
  for (const wslDistro of [null, '', 'a b', 'a;b', '../x', 'x'.repeat(65)] as any[]) {
    assert.throws(() => normalize({...request, wslDistro}), {status: 400});
    assert.throws(() => normalize({...request, workers: [{...item, wslDistro}]}), {status: 400});
  }
});

function mockLauncher(waitForEof = false, clean = true,
    receipt: object = {code: 0, output: 'finished', stdout: 'verified', timeout: false},
    diagnostics = Buffer.alloc(0), launcherOutput = Buffer.alloc(0)) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {stdin, stdout, stderr: new PassThrough()});
  const data: Buffer[] = [];
  stdin.on('data', chunk => data.push(Buffer.from(chunk)));
  const close = () => {
    if (clean) stdout.write(JSON.stringify(receipt));
    else stdout.write(launcherOutput);
    child.stderr.write(diagnostics.subarray(0, 7));
    child.stderr.write(diagnostics.subarray(7));
    child.emit('close', clean ? 0 : 1);
  };
  return {
    read: () => Buffer.concat(data).toString().split('\n'),
    spawn(file: string, args: string[], opts: {env: NodeJS.ProcessEnv}) {
      assert.equal(file, 'wsl.exe');
      assert.deepEqual(args.slice(0, 5), ['-d','dev.1','--','/usr/bin/env','-i']);
      assert.equal(opts.env.WSLENV, '');
      assert.ok(args.includes('PYTHONUTF8=1'));
      assert.equal(Object.keys(opts.env).some(k => /^(COHAVERO_|TEMP|TMP|AW_TASK_PROXY_TOKEN)/i.test(k)), false);
      assert.doesNotMatch(JSON.stringify(args), /test-fixture|private-job/);
      if (waitForEof) stdin.once('finish', close);
      else setImmediate(close);
      return child as unknown as ChildProcess;
    },
  };
}

async function withProfile(check: (input: WorkerEngineExecInput) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-wsl-'));
  try {
    fs.writeFileSync(path.join(root, 'auth.json'), 'test-fixture');
    const input: WorkerEngineExecInput = {
      batchId: randomUUID(), label: 'test', scratchRoot: root,
      workerId: randomUUID(), engine: 'codex', wslDistro: 'dev.1', workspaceMode: 'worktree',
      cwd: folder, profile: {path: root, id: 'dev', engine: 'codex', model: 'sample', effort: 'medium', hasLogin: true}, signal: new AbortController().signal, timeoutMs: 2000, onChild() {},
      model: 'sample', effort: 'medium', prompt: 'private-job\r\nnext',
    };
    await check(input);
    assert.equal(fs.readFileSync(path.join(root, 'auth.json'), 'utf8'), 'test-fixture');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
}

test('Codex uses a private pipe, LF prompt, explicit sandbox and mandatory cleanup receipt', async () => {
  await withProfile(async input => {
    const mock = mockLauncher();
    assert.equal((await runWslWorker(input, pool, mock.spawn)).rawOutput, 'finished');
    const [json, auth] = mock.read(), header = JSON.parse(json);
    assert.equal(auth, 'test-fixture');
    assert.equal(header.prompt, 'private-job\nnext');
    assert.equal(header.bin, pool.wslCodexPath);
    assert.equal(header.sandbox, 'workspace-write');
    assert.equal(header.cwd, winPathToWslPath(folder));
    const ro = mockLauncher();
    await runWslWorker({...input, workspaceMode: 'read_only'}, pool, ro.spawn);
    assert.equal(JSON.parse(ro.read()[0]).sandbox, 'read-only');
    await assert.rejects(runWslWorker({...input, workerId: '../other'}, pool, mock.spawn), /worker ID/);
    await assert.rejects(runWslWorker(input, pool, mockLauncher(false, false).spawn), /cleanup/);
  });
});

test('WSL sends only remote Codex speed overrides and the supervisor independently checks the tier', async () => {
  await withProfile(async input => {
    let supervisor = '';
    const cases: [object, string[]][] = [];
    for (const [serviceTier, local, expected] of [
      ['fast', false, 'fast'], ['ultrafast', false, 'ultrafast'],
      [undefined, false, undefined], ['default', false, undefined], ['', false, undefined],
      ['fast', true, undefined], ['ultrafast', true, undefined],
    ] as const) {
      const mock = mockLauncher();
      const result = await runWslWorker({...input, serviceTier, profile: {...input.profile, local}}, pool,
        (file, args, options) => {
          const encoded = /b64decode\('([^']+)'\)/.exec(args.at(-1)!)![1];
          supervisor = Buffer.from(encoded, 'base64').toString('utf8');
          return mock.spawn(file, args, options);
        });
      assert.equal(result.exitCode, 0);
      const header = JSON.parse(mock.read()[0]);
      assert.equal(Object.hasOwn(header, 'service_tier'), expected !== undefined);
      assert.equal(header.service_tier, expected);
      const {bin, model, cwd, sandbox, effort, service_tier} = header;
      cases.push([{bin, model, cwd, sandbox, effort, service_tier}, expected ? ['--service-tier', expected] : []]);
    }

    // Execute the argument builder from the actual launcher without a Linux process or login.
    const start = supervisor.indexOf("        args = [job['bin']");
    const end = supervisor.indexOf('    output_sink =', start);
    assert.ok(start >= 0 && end > start);
    const check = String.raw`
import json, sys
def argv(job):
        out = 'result'
${supervisor.slice(start, end)}
        return args
cases = json.loads(sys.argv[1])
for value in ['default', '', 'FAST', 'unknown', '--model', None, 1, ['fast']]:
    cases.append((dict(cases[0][0], service_tier=value), []))
for job, expected in cases:
    args = argv(job)
    model = args.index('--model')
    assert args[model:args.index('-c')] == ['--model', 'sample'] + expected
    assert args.count('--service-tier') == int(bool(expected))
    assert 'service_tier' not in ' '.join(args)
`;
    const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    execFileSync(python, ['-I', '-c', check, JSON.stringify(cases)], {windowsHide: true, stdio: ['ignore', 'ignore', 'inherit']});
  });
});

test('WSL Codex separates split telemetry frames from wrapped and legacy receipts', async () => {
  await withProfile(async input => {
    const marker = 'aB7C'.repeat(6);
    for (const kind of ['idle', 'tool_idle', 'wall_clock', null]) {
      const data = {
        phase: kind === 'tool_idle' ? 'tool' : 'thinking', openTools: kind === 'tool_idle' ? 1 : 0,
        activitySeq: 4, steps: 2, toolCalls: 1, tokens: 22, lastActivityAt: new Date().toISOString(),
        lastTool: 'command_execution',
      };
      const receipt = {
        code: kind ? -15 : 0, timeout: !!kind, timeout_kind: kind,
        output: 'partial text', stdout: 'events', stderr: '', telemetry: data, activity_log: 'tool Bearer ' + marker,
      };
      const mock = mockLauncher(false, true, kind ? {event: 'receipt', data: receipt} : receipt);
      const seen: unknown[] = [];
      const result = await runWslWorker({...input, idleTimeoutMs: 200, toolIdleTimeoutMs: 600,
        onTelemetry: t => seen.push(t)}, pool, (file, args, options) => {
        const encoded = /b64decode\('([^']+)'\)/.exec(args.at(-1)!)![1];
        const supervisor = Buffer.from(encoded, 'base64').toString();
        assert.ok(supervisor.includes("'exec','--json'"));
        assert.ok(supervisor.includes('subprocess.PIPE'));
        assert.ok(supervisor.lastIndexOf('cleanup(base)') < supervisor.indexOf("emit('receipt'"));
        const child = mock.spawn(file, args, options);
        const stdout = child.stdout as PassThrough;
        const frame = JSON.stringify({event: 'telemetry', data: {...data, lastTool: 'dir/auth.json', command: marker}});
        stdout.write(frame.slice(0, 15));
        stdout.write(frame.slice(15) + '\r\n' + JSON.stringify({event: 'telemetry', data}) + '\n');
        return child;
      });
      const header = JSON.parse(mock.read()[0]);
      assert.equal(header.idle_ms, 200);
      assert.equal(header.tool_idle_ms, 600);
      assert.deepEqual(seen, [{...data, lastTool: null}, data]);
      assert.equal(result.timedOut, !!kind);
      assert.equal(result.timeoutKind, kind);
      assert.equal(result.stdout, 'events');
      assert.equal(result.rawOutput, 'partial text');
      assert.deepEqual(result.telemetry, data);
      assert.equal(result.activityLog, 'tool Bearer [REDACTED]');
    }
  });
});

test('a telemetry frame alone cannot confirm WSL cleanup', async () => {
  await withProfile(async input => {
    const mock = mockLauncher(false, true, {event: 'telemetry', data: {}});
    await assert.rejects(runWslWorker(input, pool, mock.spawn), /cleanup/);
  });
});

test('a WSL tool-only stream preserves diagnostics without creating a report', async () => {
  await withProfile(async input => {
    const log = 'item.started command_execution\nitem.completed command_execution';
    for (const output of [undefined, '', '  \n', ' report ']) {
      const mock = mockLauncher(false, true, {event: 'receipt', data: {
        code: 0, streaming: true, output, stdout: log, activity_log: log,
      }});
      const result = await runWslWorker(input, pool, mock.spawn);
      assert.equal(result.stdout, log);
      assert.equal(result.streaming, true);
      assert.equal(result.activityLog, log);
      assert.equal(result.rawOutput, output?.trim() || '');
      assert.equal(parseWorkerReport(result.rawOutput).summary, output?.trim() || '');
    }
  });
});

test('WSL host gives Codex 15 seconds to return its cleanup receipt before closing the control pipe', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  await withProfile(async input => {
    const mock = mockLauncher(true);
    let control!: PassThrough;
    const pending = runWslWorker(input, pool, (file, args, options) => {
      const child = mock.spawn(file, args, options);
      control = child.stdin as PassThrough;
      return child;
    });
    t.mock.timers.tick(input.timeoutMs + 14999);
    assert.equal(control.writableEnded, false);
    t.mock.timers.tick(1);
    assert.equal(control.writableEnded, true);
    const result = await pending;
    assert.equal(result.timedOut, true);
    assert.equal(result.timeoutKind, 'wall_clock');
  });
});

test('WSL supervisor parses partial Codex bytes, emits safe snapshots and selects both deadlines', () => {
  const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const check = String.raw`
import io, json, sys, time
${wslCodexStreamScript}
frames = io.BytesIO()
class Output:
    buffer = frames
    def flush(self): pass
sys.stdout = Output()
stream = CodexStream(dict(ms=10000, idle_ms=1000, tool_idle_ms=3000))
stream.feed(b'{"type":"thread.started"}\r\n{"type":"item.st')
stream.feed(b'arted","item":{"id":"a","type":"command_execution","command":"do-not-emit"}}\n')
now = stream.last_activity
assert stream.remaining(now + 2, now + 10)[1] is None
assert stream.remaining(now + 3, now + 10)[1] == 'tool_idle'
assert stream.remaining(now + 3, now + 3)[1] == 'wall_clock'
assert stream.snapshot()['openTools'] == 1
stream.feed(b'{"type":"item.completed","item":{"id":"a","type":"command_execution"}}\n')
assert stream.remaining(stream.last_activity + 1.5, now + 10)[1] == 'idle'
stream.feed(b'{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}\n')
assert stream.last_agent_text == 'partial'
stream.feed(b'{"type":"item.completed","item":{"type":"agent_message","phase":"final_answer","text":"done"}}\n')
stream.feed(b'{"type":"turn.completed","usage":{"input_tokens":8,"output_tokens":5}}')
stream.flush()
assert stream.final_text == 'done' and stream.tokens == 13 and stream.steps == 3
events = [json.loads(line) for line in frames.getvalue().splitlines()]
assert all(e['event'] == 'telemetry' for e in events)
assert [e['data']['phase'] for e in events][:4] == ['thinking', 'tool', 'thinking', 'responding']
assert b'do-not-emit' not in frames.getvalue() and b'partial' not in frames.getvalue()
assert 'do-not-emit' not in '\n'.join(stream.activity_lines)
stream.feed(b'{"type":"error"}\n' * 3000)
assert len('\n'.join(stream.activity_lines).encode()) <= 65536
`;
  execFileSync(python, ['-I', '-c', check], {windowsHide: true, stdio: ['ignore', 'ignore', 'inherit']});
});

test('WSL supervisor counts each completion once and ignores replays and late starts at idle', () => {
  const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const check = String.raw`
import json, sys, time
${wslCodexStreamScript}
events = []
def emit(event, data): events.append(data)
time.monotonic = lambda: now
def timestamp(): return str(now)

def feed(kind, action, key, **extra):
    item = dict(id=key, type=action, **extra)
    stream.feed((json.dumps(dict(type=kind, item=item)) + '\n').encode())

key = 'x' * 128
for started in (True, False):
    now = 10.1
    events.clear()
    stream = CodexStream(dict(ms=10000, idle_ms=1000, tool_idle_ms=3000))
    if started: feed('item.started', 'command_execution', key + '1')
    now = 11
    feed('item.completed', 'command_execution', key + '2')
    before = stream.receipt('')
    assert stream.steps == 1 and stream.seq == 1 + int(started)
    assert stream.tool_calls == int(started) and not stream.open_tools
    assert stream.phase == 'thinking' and stream.last_activity == 11
    assert len(events) == stream.seq
    now = 11.9
    feed('item.completed', 'command_execution', key + '2')
    feed('item.started', 'command_execution', key + '3')
    assert stream.receipt('') == before and len(events) == stream.seq
    assert stream.last_activity == 11 and stream.remaining(11.999, 20)[1] is None
    assert stream.remaining(12, 20)[1] == 'idle'

now = 13
stream = CodexStream(dict(ms=10000, idle_ms=1000, tool_idle_ms=3000))
feed('item.completed', 'agent_message', 'm', phase='final_answer', text='original')
before = stream.receipt('')
now = 13.9
feed('item.completed', 'agent_message', 'm', phase='final_answer', text='replacement')
feed('item.started', 'agent_message', 'm')
feed('item.completed', 'reasoning', 'm')
assert stream.receipt('') == before and stream.last_agent_text == 'original'
assert stream.remaining(14, 20)[1] == 'idle'

stream = CodexStream(dict(ms=10000))
feed('item.started', 'command_execution', '')
feed('item.completed', 'agent_message', '', text='first')
feed('item.completed', 'agent_message', '', text='second')
assert stream.tool_calls == 0 and not stream.open_tools
assert stream.steps == stream.seq == 2 and stream.last_agent_text == 'second'
`;
  execFileSync(python, ['-I', '-c', check], {windowsHide: true, stdio: ['ignore', 'ignore', 'inherit']});
});

test('WSL supervisor excludes repeated failures and starts from both idle deadlines and bounds retained IDs', () => {
  const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const check = String.raw`
import json, sys, time
${wslCodexStreamScript}
events = []
def emit(event, data): events.append(data)
now = 10
time.monotonic = lambda: now
stream = CodexStream(dict(ms=10000, idle_ms=1000, tool_idle_ms=3000))
before = stream.snapshot()
now = 10.9
stream.feed(b'{"type":"error","message":"private"}\n{"type":"turn.failed"}\n' * 3000)
assert stream.streaming and not stream.plain
assert stream.receipt('')['streaming'] and stream.receipt('')['output'] == ''
assert stream.snapshot() == before and not events
assert stream.last_activity == 10 and stream.remaining(11, 20)[1] == 'idle'
log = '\n'.join(stream.activity_lines)
assert 'error' in log and 'turn.failed' in log and 'private' not in log and len(log.encode()) <= 65536

def feed(kind, action, key):
    stream.feed((json.dumps(dict(type=kind, item=dict(id=key, type=action))) + '\n').encode())

now = 11
feed('item.started', 'reasoning', 'r')
now = 11.9
feed('item.started', 'reasoning', 'r')
assert stream.seq == 1 and stream.last_activity == 11 and stream.remaining(12, 20)[1] == 'idle'
now = 12
feed('item.started', 'tool_call', 'a' * 200)
now = 14.9
feed('item.started', 'tool_call', 'a' * 128 + 'b')
assert stream.seq == 2 and stream.tool_calls == 1 and stream.last_activity == 12
assert stream.remaining(15, 20)[1] == 'tool_idle'
receipt = stream.receipt('  ')
assert receipt['streaming'] and receipt['output'] == ''
assert receipt['stdout'] == receipt['activity_log'] and 'item.started tool_call' in receipt['activity_log']
assert stream.receipt(' report ')['output'] == 'report'
feed('item.completed', 'tool_call', 'a' * 200)
assert not stream.open_tools
done = b'{"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":3}}\n'
stream.feed(done)
before = stream.snapshot()
now = 15.8
stream.feed(done * 20)
assert stream.snapshot() == before and stream.tokens == 10 and stream.last_activity == 14.9
stream.feed(b'{"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":6}}\n')
assert stream.tokens == 13 and stream.last_activity == now

stream = CodexStream(dict(ms=10000))
def key(i): return str(i).ljust(200, 'a')
for i in range(5001):
    feed('item.started', 'command_execution', key(i))
    feed('item.started', 'reasoning', key(i))
assert stream.tool_calls == 5001 and stream.seq == 10002 and not stream.last_agent_text
for entries in (stream.open_tools, stream.seen_items):
    assert len(entries) == 256 and next(iter(entries)) == key(4745)[:128]
    assert all(len(k) <= 128 for k in entries)
assert len('\n'.join(stream.activity_lines).encode()) <= 65536
assert stream.streaming and not stream.plain and 'command_execution' in stream.activity_lines[-2]
for i in range(5001):
    feed('item.completed', 'command_execution', key(i))
assert not stream.open_tools and stream.steps == 5001
assert len(stream.completed_items) == 256 and next(iter(stream.completed_items)) == key(4745)[:128]
assert all(len(k) <= 128 for k in stream.completed_items)
feed('item.completed', 'command_execution', key(4745))
feed('item.completed', 'command_execution', key(5000))
assert stream.steps == 5001 and stream.seq == 15003
legacy = CodexStream(dict(ms=10000))
legacy.feed(b'plain answer\n')
assert not legacy.receipt('')['streaming'] and legacy.receipt('')['stdout'] == 'plain answer\n'
`;
  execFileSync(python, ['-I', '-c', check], {windowsHide: true, stdio: ['ignore', 'ignore', 'inherit']});
});

test('WSL verification strips CR, receives no profile and waits for Linux cleanup on cancel and timeout', async () => {
  for (const cancel of [true,false]) {
    const mock = mockLauncher(true);
    const ctrl = new AbortController();
    const bound: boolean[] = [];
    const result = runWslVerify({
      workerId: randomUUID(), wslDistro: 'dev.1', cwd: folder, command: 'private-job\r\nmake',
      timeoutMs: cancel ? 5000 : 15, signal: ctrl.signal, onChild: child => bound.push(Boolean(child)),
    }, pool, mock.spawn);
    if (cancel) ctrl.abort();
    const res = await result;
    assert.equal(res.aborted, cancel);
    assert.equal(res.timedOut, !cancel);
    assert.deepEqual(bound, [true,false]);
    const [header, tail] = mock.read();
    assert.equal(JSON.parse(header).command, 'private-job\nmake');
    assert.equal(tail, '');
    assert.equal(JSON.parse(header).size, undefined);
  }
});

test('WSL Codex preserves redacted diagnostics on failure and timeout', async () => {
  await withProfile(async input => {
    const marker = 'aB7C'.repeat(6);
    for (const timeout of [false, true]) {
      const mock = mockLauncher(false, true, {
        code: timeout ? -15 : 17, timeout,
        stdout: 'step 1: Bearer ' + marker, stderr: 'quota: Bearer ' + marker,
      });
      const result = await runWslWorker(input, pool, mock.spawn);
      assert.equal(result.exitCode, timeout ? -15 : 17);
      assert.equal(result.timedOut, timeout);
      assert.equal(result.stdout, 'step 1: Bearer [REDACTED]');
      assert.equal(result.stderr, 'quota: Bearer [REDACTED]');
      assert.equal(result.rawOutput, result.stdout);
    }
  });
});

test('WSL Codex uses trimmed stdout when the output file is absent or empty', async () => {
  await withProfile(async input => {
    for (const output of [undefined, '  \n', ' report ']) {
      const mock = mockLauncher(false, true, {code: 0, output, stdout: '  Build ✓ \n', timeout: false});
      const result = await runWslWorker(input, pool, mock.spawn);
      assert.equal(result.rawOutput, output?.trim() || 'Build ✓');
      assert.equal(result.exitCode, 0);
    }
  });
});

test('WSL launch failure includes a bounded, redacted diagnostic tail', async () => {
  await withProfile(async input => {
    const marker = 'b7Wt'.repeat(6);
    const missing = Buffer.from('Error code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\n' + marker, 'utf16le');
    await assert.rejects(runWslWorker(input, pool, mockLauncher(false, false, {}, undefined, missing).spawn),
      /Wsl\/Service\/WSL_E_DISTRO_NOT_FOUND$/);
    for (const encoding of ['utf8', 'utf16le'] as const) {
      const data = Buffer.from('discard-me' + 'x'.repeat(6000) + ' {"id_token":"' + marker + '"} missing helper: Bearer ' + marker, encoding);
      await assert.rejects(runWslWorker(input, pool, mockLauncher(false, false, {}, data).spawn), (error: Error) => {
        assert.match(error.message, /missing helper: Bearer \[REDACTED\]/);
        assert.doesNotMatch(error.message, /discard-me|\0|test-fixture/);
        assert.ok(!error.message.includes(marker));
        assert.ok(error.message.length <= 600);
        return true;
      });
    }
  });
});

// Run the supervisor's own cleanup routine even on hosts without WSL.
test('WSL removes the staged login before pruning read-only home and build directories', () => {
  const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const check = String.raw`
import os, shutil, stat, tempfile
from pathlib import Path
${wslCleanupScript}

with tempfile.TemporaryDirectory() as root:
    base = Path(root) / 'job'
    home = base / 'home'
    ro = base / 'tmp' / 'ro'
    nested = ro / 'fixture'
    home.mkdir(parents=True)
    nested.mkdir(parents=True)
    auth = home / 'auth.json'
    auth.write_text('fixture')
    (nested / 'artifact').touch()
    outside = Path(root) / 'outside'
    outside.mkdir()
    if os.name == 'posix':
        outside.chmod(0o750)
        (ro / 'link').symlink_to(outside, target_is_directory=True)
    nested.chmod(0o400)
    ro.chmod(0o500)
    home.chmod(0o500)
    base.chmod(0o500)
    remove = shutil.rmtree
    def inspect(directory):
        assert not auth.exists()
        if os.name == 'posix':
            assert all(stat.S_IMODE(p.stat().st_mode) == 0o700 for p in (base, home, ro, nested))
            assert stat.S_IMODE(outside.stat().st_mode) == 0o750
        remove(directory)
    shutil.rmtree = inspect
    try:
        cleanup(str(base))
    finally:
        shutil.rmtree = remove
    assert not base.exists() and outside.is_dir()
    print('clean')
`;
  assert.equal(execFileSync(python, ['-I', '-c', check], {windowsHide: true, encoding: 'utf8'}).trim(), 'clean');
});
