import assert from 'node:assert/strict';
import {execFile, type ExecFileOptionsWithStringEncoding} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {
  DEFAULT_GEMINI_TOOL_MAX_DURATION_MS,
  WIN32_DESCENDANT_ACTIVITY_PY,
  compareGeminiToolLiveness,
  computeGeminiToolMaxDurationMs,
  observeGeminiSessionFiles,
  parseWindowsDescendantActivity,
  resolveSafeGeminiSessionGeneratedDir,
  sampleDescendantProcessActivity,
  sampleDescendantProcessActivityWithRunner,
  sampleGeminiToolLiveness,
  type DescendantProcessActivity,
  type DescendantProcessActivitySample,
  type GeminiToolLivenessSnapshot,
} from '../src/gemini-tool-liveness.ts';
import {readActiveGeminiBackgroundTasksFromTranscript} from '../src/gemini-transcript.ts';
import {killProcessTree, waitForChildExitConfirmation} from '../src/process-lifecycle.ts';

function fixture(t: TestContext, app = 'antigravity-cli') {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.AW_TEST_ROOT || os.tmpdir()), 'gemini-live-'));
  t.after(() => fs.rmSync(root, {force: true, recursive: true, maxRetries: 3}));
  const profile = {path: path.join(root, 'profile'), geminiAppDataDir: app};
  const sessionId = randomUUID();
  const generated = path.join(profile.path, app, 'brain', sessionId, '.system_generated');
  const tasks = path.join(generated, 'tasks');
  const logs = path.join(generated, 'logs');
  fs.mkdirSync(tasks, {recursive: true});
  fs.mkdirSync(logs);
  const profileBinding = {id: 'p', path: fs.realpathSync(profile.path), appDataDir: app};
  return {root, profile, profileBinding, sessionId, generated, tasks, logs};
}

test('the tool duration cap stays bounded at zero configuration and respects the silence window', () => {
  assert.equal(DEFAULT_GEMINI_TOOL_MAX_DURATION_MS, 14_400_000);
  for (const silence of [NaN, Infinity, -1, 0]) {
    assert.equal(computeGeminiToolMaxDurationMs({}, silence), 0);
  }
  assert.equal(computeGeminiToolMaxDurationMs({}, 10), 14_400_000);
  assert.equal(computeGeminiToolMaxDurationMs({geminiToolMaxDurationMs: 0}, 10), 14_400_000);
  assert.equal(computeGeminiToolMaxDurationMs({geminiToolMaxDurationMs: 0}, 15_000_000), 15_000_000);
  assert.equal(computeGeminiToolMaxDurationMs({geminiToolMaxDurationMs: 99}, 100), 100);
  assert.equal(computeGeminiToolMaxDurationMs({geminiToolMaxDurationMs: 101}, 100), 101);
  for (const value of [-1, 0.1, NaN, 2 ** 31]) {
    assert.throws(() => computeGeminiToolMaxDurationMs({geminiToolMaxDurationMs: value}, 10), /RPC timeout/);
  }
});

test('generated session paths require an absolute root, UUID, app segment and matching physical binding', t => {
  const {root, profile, profileBinding, sessionId, generated} = fixture(t, 'custom');
  const resolve = resolveSafeGeminiSessionGeneratedDir;
  assert.equal(resolve(profile, sessionId, profileBinding), fs.realpathSync(generated));
  assert.equal(resolve(profile, sessionId, {...profileBinding, path: root}), null);
  assert.equal(resolve(profile, sessionId, {...profileBinding, appDataDir: 'other'}), null);
  assert.equal(resolve({path: 'relative'}, sessionId), null);
  for (const bad of [sessionId + 'x', sessionId.slice(1), '../' + sessionId, '', randomUUID()]) {
    assert.equal(resolve(profile, bad), null);
  }
  for (const app of ['.', '..', 'a/b', 'a\\b', 'drive:name']) {
    assert.equal(resolve({...profile, geminiAppDataDir: app}, sessionId), null);
  }
});

test('the resolver and active task reader reject directory links at every path segment', t => {
  const {root, profile, sessionId, generated, logs} = fixture(t);
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), records(user, running('untrusted')));
  assert.equal(resolveSafeGeminiSessionGeneratedDir({path: profile.path}, sessionId), fs.realpathSync(generated));
  for (let dir = logs; dir !== root; dir = path.dirname(dir)) {
    const target = path.join(root, 'redirected');
    fs.renameSync(dir, target);
    fs.symlinkSync(target, dir, 'junction');
    if (dir !== logs) assert.equal(resolveSafeGeminiSessionGeneratedDir(profile, sessionId), null);
    assert.deepEqual(readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId), []);
    assert.deepEqual(observeGeminiSessionFiles(generated).transcriptFiles, {});
    fs.unlinkSync(dir);
    fs.renameSync(target, dir);
  }
});

test('a logs directory redirected between resolution and open cannot supply transcript data', t => {
  const {root, profile, sessionId, logs} = fixture(t);
  const file = path.join(logs, 'transcript.jsonl');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(file, records(user));
  fs.writeFileSync(path.join(outside, 'transcript.jsonl'), records(user, running('untrusted')));
  const open = fs.openSync;
  let redirected = false;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === file) {
      fs.renameSync(logs, path.join(root, 'original'));
      fs.symlinkSync(outside, logs, 'junction');
      redirected = true;
    }
    return open(...args);
  });
  const reads = t.mock.method(fs, 'readSync');
  assert.deepEqual(readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId), []);
  assert.ok(redirected);
  assert.equal(reads.mock.callCount(), 0);
});

test('file observation accepts only regular task logs and the two transcript names', t => {
  const {generated, tasks, logs} = fixture(t);
  for (const name of ['task-a.B_3-4.log', 'TASK-X.LOG', 'task-.log', 'task-@.log', 'task-x.log.tmp',
    'task-' + 'a'.repeat(121) + '.log', 'debug.log']) {
    fs.writeFileSync(path.join(tasks, name), 'test');
  }
  fs.mkdirSync(path.join(tasks, 'task-dir.log'));
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl', 'other.jsonl']) {
    fs.writeFileSync(path.join(logs, name), 'abc');
  }
  const {taskLogs, transcriptFiles} = observeGeminiSessionFiles(generated);
  assert.deepEqual(Object.keys(taskLogs).sort(), ['TASK-X.LOG', 'task-a.B_3-4.log']);
  assert.equal(taskLogs['TASK-X.LOG'].size, 4);
  assert.equal(taskLogs['TASK-X.LOG'].mtimeMs, fs.statSync(path.join(tasks, 'TASK-X.LOG')).mtimeMs);
  assert.deepEqual(Object.keys(transcriptFiles).sort(), ['transcript.jsonl', 'transcript_full.jsonl']);
  assert.equal(transcriptFiles['transcript.jsonl'].size, 3);
  for (let i = 0; i < 513; i++) fs.writeFileSync(path.join(tasks, 'task-' + i + '.log'), '');
  assert.equal(Object.keys(observeGeminiSessionFiles(generated).taskLogs).length, 512);
});

test('linked tasks, transcript files and task directories cannot supply activity', t => {
  const {root, generated, tasks, logs, profile, sessionId} = fixture(t);
  const target = path.join(root, 'outside');
  fs.mkdirSync(target);
  const outside = path.join(target, 'task-external.log');
  fs.writeFileSync(outside, records(user, running('untrusted')));
  for (const file of [path.join(tasks, 'task-alias.log'), path.join(logs, 'transcript.jsonl')]) {
    // Windows supports junctions without the file symlink privilege.
    if (process.platform === 'win32') fs.symlinkSync(target, file, 'junction');
    else fs.symlinkSync(outside, file, 'file');
    assert.ok(fs.lstatSync(file).isSymbolicLink());
  }
  assert.deepEqual(observeGeminiSessionFiles(generated), {taskLogs: {}, transcriptFiles: {}});
  assert.deepEqual(readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId), []);
  fs.renameSync(tasks, path.join(root, 'original'));
  fs.symlinkSync(target, tasks, 'junction');
  assert.deepEqual(observeGeminiSessionFiles(generated).taskLogs, {});
});

const now = Date.parse('2026-03-01T10:00:00Z');
const user = {source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(now).toISOString(), content: 'go'};
function running(id: string) {
  return {source: 'MODEL', type: 'GENERIC', status: 'RUNNING',
    content: 'Tool is running as a background task with task id: ' + id};
}
function records(...rows: object[]) {
  return rows.map(row => JSON.stringify(row) + '\n').join('');
}

test('active task IDs belong to the latest segment and honor completion, kill and the stale turn cutoff', t => {
  const {logs, profile, profileBinding, sessionId} = fixture(t);
  const file = path.join(logs, 'transcript.jsonl');
  const read = (sinceMs?: number) => readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId, {sinceMs});
  assert.deepEqual(read(), []);
  fs.writeFileSync(file, records(user, running('older'), user, running('a'), running('b'), running('c')));
  assert.deepEqual(read(now + 60_000), ['a', 'b', 'c']);
  assert.deepEqual(read(now + 60_001), []);
  assert.deepEqual(read(Infinity), ['a', 'b', 'c']);
  fs.appendFileSync(file, records(
    {source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'Task id "a" finished with result: done'},
    {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      tool_calls: [{name: 'manage_task', args: {Action: 'kill', TaskId: 'b'}}]},
    {source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Killed task "b"'},
  ));
  assert.deepEqual(read(), ['c']);
  assert.deepEqual(readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId, {maxTailBytes: 64}), []);
  assert.deepEqual(readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId, {
    profileBinding: {...profileBinding, appDataDir: 'wrong'},
  }), []);
  fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), records({...user, created_at: ''}, running('full')));
  assert.deepEqual(read(now + 120_000), ['full']);
  fs.appendFileSync(path.join(logs, 'transcript_full.jsonl'), '{"type":');
  assert.deepEqual(read(), []);
});

test('the default active task tail is limited to 4 MiB', t => {
  const {logs, profile, sessionId} = fixture(t);
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'),
    records(user, running('old'), {content: 'x'.repeat(4 * 1024 * 1024)}));
  assert.deepEqual(readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId), []);
  assert.deepEqual(readActiveGeminiBackgroundTasksFromTranscript(profile, sessionId, {maxTailBytes: 5 * 1024 * 1024}), ['old']);
});

const rootPid = 4_000_000_001;
const rootCreationTime = '133700000000000001';
const child: DescendantProcessActivity = {
  pid: rootPid + 1, parentPid: rootPid, name: 'work', creationTime: '133700000000000002',
  cpuMs: 200, readBytes: 400, writeBytes: 500, otherBytes: 600,
};

function sample(...descendants: DescendantProcessActivity[]): DescendantProcessActivitySample {
  return {rootPid, rootCreationTime, descendants, error: null};
}
function snapshot(...descendants: DescendantProcessActivity[]): GeminiToolLivenessSnapshot {
  return {
    capturedAtMs: now, taskLogs: {}, transcriptFiles: {}, transcriptActiveTaskIds: [],
    process: sample(...descendants),
  };
}

test('snapshot combines safe session files, latest IDs and the bounded probe for the selected PID', async t => {
  const {profile, profileBinding, sessionId, tasks, logs} = fixture(t);
  fs.writeFileSync(path.join(tasks, 'task-a.log'), 'abc');
  fs.writeFileSync(path.join(logs, 'transcript.jsonl'), records(user, running('a')));
  const calls: unknown[] = [];
  const result = await sampleGeminiToolLiveness({
    profile, profileBinding, sessionId, nowMs: now, sinceMs: now, childPid: rootPid, probeTimeoutMs: 123,
    processSampler: async (pid, options) => {
      calls.push([pid, options]);
      return sample(child);
    },
  });
  assert.deepEqual(calls, [[rootPid, {timeoutMs: 123}]]);
  assert.equal(result.capturedAtMs, now);
  assert.equal(result.taskLogs['task-a.log'].size, 3);
  assert.ok(result.transcriptFiles['transcript.jsonl'].size > 0);
  assert.deepEqual(result.transcriptActiveTaskIds, ['a']);
  assert.deepEqual(result.process, sample(child));

  const missing = await sampleGeminiToolLiveness({
    profile, sessionId, profileBinding: {...profileBinding, appDataDir: 'other'}, childPid: null,
    processSampler: async pid => { calls.push([pid]); return sample(child); },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(missing.taskLogs, {});
  assert.deepEqual(missing.transcriptFiles, {});
  assert.deepEqual(missing.transcriptActiveTaskIds, []);
  assert.ok(missing.process.error);
  const failed = await sampleGeminiToolLiveness({
    childPid: rootPid, processSampler: async () => { throw new Error('private details'); },
  });
  assert.ok(failed.process.error);
  assert.doesNotMatch(failed.process.error, /private details/);
  assert.equal(failed.process.rootCreationTime, null);
});

test('idle counters and active task IDs alone do not prove liveness', () => {
  const base = snapshot(child);
  const current = snapshot({...child, cpuMs: 1, readBytes: 0, writeBytes: 1, otherBytes: 0});
  current.transcriptActiveTaskIds = ['pending'];
  assert.deepEqual(compareGeminiToolLiveness(base, current), {
    alive: false, reasons: [], logDeltaBytes: 0, cpuDeltaMs: 0, ioDeltaBytes: 0,
    activeDescendantCount: 0, activeTaskIds: ['pending'], changedLogFiles: [], processProbeOk: true,
  });
});

test('process comparison excludes the root, observer, console hosts and descendants predating the root', () => {
  const noisy = snapshot(
    {...child, pid: rootPid}, {...child, pid: process.pid},
    {...child, name: 'ConHost.EXE', otherBytes: 99000},
    {...child, pid: rootPid + 2, name: 'openconsole.exe', writeBytes: 10000},
    {...child, pid: rootPid + 3, creationTime: '133700000000000000'},
  );
  const result = compareGeminiToolLiveness(snapshot(), noisy);
  assert.equal(result.alive, false);
  assert.equal(result.cpuDeltaMs, 0);
  assert.equal(result.ioDeltaBytes, 0);
  assert.equal(result.activeDescendantCount, 0);
});

test('probe errors, invalid creation times and root identity changes fail closed in either sample', () => {
  for (const change of [{error: 'timeout'}, {rootPid: rootPid + 5}, {rootCreationTime: null},
    {rootCreationTime: '133700000000000000'}, {rootCreationTime: 'invalid'}]) {
    const bad = snapshot(child);
    Object.assign(bad.process, change);
    for (const [before, after] of [[bad, snapshot({...child, cpuMs: 9000})], [snapshot(), bad]]) {
      const result = compareGeminiToolLiveness(before, after);
      assert.equal(result.processProbeOk, false);
      assert.equal(result.alive, false);
      assert.equal(result.cpuDeltaMs, 0);
      assert.equal(result.ioDeltaBytes, 0);
    }
  }
  assert.equal(compareGeminiToolLiveness(snapshot(), snapshot({...child, creationTime: 'bad'})).alive, false);
});

test('CPU, read and write, and other IO use independent inclusive thresholds and sum positive deltas', () => {
  const base = snapshot(child);
  const changed = (overrides: Partial<DescendantProcessActivity>) => snapshot({...child, ...overrides});
  const below = changed({cpuMs: 299, readBytes: 4495, otherBytes: 66135});
  assert.equal(compareGeminiToolLiveness(base, below).alive, false);
  const cpu = compareGeminiToolLiveness(base, changed({cpuMs: 300}));
  assert.deepEqual(cpu.reasons, ['process_cpu']);
  assert.equal(cpu.cpuDeltaMs, 100);
  const rw = compareGeminiToolLiveness(base, changed({readBytes: 1440, writeBytes: 3556}));
  assert.deepEqual(rw.reasons, ['process_io']);
  assert.equal(rw.ioDeltaBytes, 4096);
  const other = compareGeminiToolLiveness(base, changed({otherBytes: 66136, writeBytes: 0}));
  assert.deepEqual(other.reasons, ['process_io']);
  assert.equal(other.ioDeltaBytes, 65536);
  const override = compareGeminiToolLiveness(base, below, {
    minCpuDeltaMs: 99, minIoDeltaBytes: 4095, minOtherIoDeltaBytes: 65536,
  });
  assert.deepEqual(override.reasons, ['process_cpu', 'process_io']);
  assert.equal(override.ioDeltaBytes, 4095 + 65535);
  assert.equal(compareGeminiToolLiveness(base, below, {minOtherIoDeltaBytes: 65535}).alive, true);
});

test('new identities contribute only their own counters, including when a PID is reused', () => {
  const idle = {...child, cpuMs: 0, readBytes: 0, writeBytes: 0, otherBytes: 0};
  assert.equal(compareGeminiToolLiveness(snapshot(), snapshot(idle)).alive, false);
  const fresh = compareGeminiToolLiveness(snapshot(), snapshot(child));
  assert.deepEqual(fresh.reasons, ['process_cpu']);
  assert.equal(fresh.ioDeltaBytes, 1500);
  const next = {...idle, creationTime: '133700000000000003', cpuMs: 55};
  const summed = compareGeminiToolLiveness(snapshot(child), snapshot(next, {...idle, pid: rootPid + 2, cpuMs: 45}));
  assert.equal(summed.alive, true);
  assert.equal(summed.cpuDeltaMs, 100);
  assert.equal(summed.activeDescendantCount, 2);
});

test('task logs count growth, mtime advances over 1 ms and recent new files, transcripts require growth', () => {
  const base = snapshot();
  const current = snapshot();
  const file = {size: 5, mtimeMs: now};
  base.taskLogs = {'task-1.log': file, 'task-2.log': file};
  base.transcriptFiles = {'transcript.jsonl': file};
  current.taskLogs = {
    'task-1.log': {...file, mtimeMs: now + 1},
    'task-2.log': {...file, size: 2},
    'task-old.log': {...file, mtimeMs: now - 2001},
  };
  current.transcriptFiles = {'transcript.jsonl': {...file, mtimeMs: now + 20}, 'transcript_full.jsonl': file};
  assert.equal(compareGeminiToolLiveness(base, current).alive, false);
  current.taskLogs['task-1.log'].mtimeMs++;
  assert.equal(compareGeminiToolLiveness(base, current).alive, true);
  current.taskLogs['task-2.log'].size = 10;
  current.taskLogs['task-new.log'] = {...file, mtimeMs: now - 2000};
  current.transcriptFiles['transcript.jsonl'].size = 11;
  const result = compareGeminiToolLiveness(base, current);
  assert.deepEqual(result.reasons, ['task_log', 'transcript']);
  assert.deepEqual(result.changedLogFiles, ['task-1.log', 'task-2.log', 'task-new.log', 'transcript.jsonl']);
  assert.equal(result.logDeltaBytes, 16);
  current.taskLogs = {};
  assert.deepEqual(compareGeminiToolLiveness(base, current).reasons, ['transcript']);
});

test('Win32 parsing preserves 64-bit times and rejects malformed counters, stale links and incomplete trees', () => {
  const leaf = {...child, pid: child.pid + 1, parentPid: child.pid};
  assert.deepEqual(parseWindowsDescendantActivity(JSON.stringify(sample(child, leaf))), sample(child, leaf));
  for (const raw of [
    '', '{', 'null', '[]', JSON.stringify({...sample(), rootCreationTime: Number(rootCreationTime)}),
    ...[sample({...child, pid: rootPid}), sample(child, child), sample({...child, readBytes: -1}),
      sample({...child, cpuMs: NaN}), sample({...child, creationTime: '1e10'}), sample(leaf),
      sample(child, {...leaf, creationTime: rootCreationTime})].map(value => JSON.stringify(value)),
  ]) {
    const bad = parseWindowsDescendantActivity(raw);
    assert.ok(bad.error);
    assert.equal(bad.rootCreationTime, null);
    assert.deepEqual(bad.descendants, []);
  }
});

test('Windows uses isolated Python, reserves timeout for the launcher and avoids shell process queries', async () => {
  const calls: Array<{file: string; args: string[]; opts: ExecFileOptionsWithStringEncoding}> = [];
  const result = await sampleDescendantProcessActivityWithRunner('win32', rootPid, async (file, args, opts) => {
    calls.push({file, args, opts});
    if (file === 'python') throw new Error('python unavailable');
    return {stdout: JSON.stringify(sample(child))};
  }, {timeoutMs: 2000});
  assert.deepEqual(calls.map(call => call.file), ['python', 'py']);
  for (const {file, args, opts} of calls) {
    const expected = ['-B', '-I', '-c', WIN32_DESCENDANT_ACTIVITY_PY, String(rootPid)];
    assert.deepEqual(args, file === 'python' ? expected : ['-3', ...expected]);
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.encoding, 'utf8');
    assert.equal(opts.env?.PYTHONIOENCODING, 'utf-8');
    assert.equal(opts.env?.PYTHONUTF8, '1');
    assert.ok(opts.timeout && opts.timeout <= (file === 'python' ? 1000 : 2000));
  }
  assert.deepEqual(result, sample(child));
  assert.doesNotMatch(WIN32_DESCENDANT_ACTIVITY_PY, /WMI|Get-CimInstance|powershell/i);
  for (const api of ['CreateToolhelp32Snapshot', 'GetExitCodeProcess', 'GetProcessTimes', 'GetProcessIoCounters']) {
    assert.ok(WIN32_DESCENDANT_ACTIVITY_PY.includes(api));
  }
});

test('Win32 closes skipped handles and retains busy siblings, but rejects an invalid root or snapshot', async () => {
  // Run the real probe against a deterministic Toolhelp snapshot. Handles name their failure point.
  const harness = `
import ctypes, os, sys, types
root = int(sys.argv[1])
names = ['root', 'work', 'denied', 'gone', 'exit_error', 'inactive', 'times_error', 'exited',
         'older', 'terminating', 'query_denied', 'wrong_pid', 'wrong_parent', 'io_error', 'late_exit']
def snapshot(flags, pid):
    held.add('snapshot')
    return 'snapshot'
def step(snap, entry):
    pid = next(rows, None)
    if pid is None:
        ctypes.set_last_error(5 if mode == 'incomplete' else 18)
        return False
    row = entry._obj
    row.th32ProcessID = pid
    row.th32ParentProcessID = root if pid > root else 1
    row.szExeFile = names[pid - root] if pid >= root else 'observer'
    return True
def open_process(access, inherit, pid):
    h = names[pid - root]
    if h in ('denied', 'gone') or (h == 'root' and mode == 'root_denied'):
        ctypes.set_last_error(87 if h == 'gone' else 5)
        return None
    if h == 'work':
        assert held == {'root'}
    held.add(h)
    return h
def active(h, code):
    dead = h == 'inactive' or (h == 'late_exit' and h in measured)
    code._obj.value = 0 if dead or (h == 'root' and mode == 'root_exit' and measured) else 259
    return h != 'exit_error'
def times(h, ct, exited, kernel, user):
    ct._obj.value = ${rootCreationTime} + (h != 'root') - 2 * (h == 'older')
    if h == 'root' and mode == 'root_reused' and measured:
        ct._obj.value += 1
    exited._obj.value = int(h == 'exited')
    kernel._obj.value = user._obj.value = 1000000
    return h != 'times_error'
def query(h, cls, info, size, ret):
    info._obj.pid = root + names.index(h) + (h == 'wrong_pid')
    info._obj.parent = root + (h == 'wrong_parent')
    return {'terminating': 0xC000010A, 'query_denied': 0xC0000022}.get(h, 0)
def counters(h, io):
    measured.add(h)
    io._obj.readBytes, io._obj.writeBytes, io._obj.otherBytes = 400, 500, 600
    return h != 'io_error'
def set_error(value):
    global last_error
    last_error = value
ctypes.set_last_error, ctypes.get_last_error = set_error, lambda: last_error
ctypes.WinDLL = lambda *a, **kw: types.SimpleNamespace(
    CreateToolhelp32Snapshot=snapshot, Process32FirstW=step, Process32NextW=step,
    OpenProcess=open_process, CloseHandle=lambda h: held.remove(h), GetExitCodeProcess=active,
    GetProcessTimes=times, NtQueryInformationProcess=query, GetProcessIoCounters=counters)
for mode in ('root_denied', 'incomplete', 'root_exit', 'root_reused', 'ok'):
    rows = iter([os.getpid(), root, *range(root + 2, root + len(names)), root + 1])
    held, measured = set(), set()
    try:
        exec(sys.argv[2], {})
    except SystemExit:
        assert mode != 'ok'
    else:
        assert mode == 'ok'
    assert not held
`;
  const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const {stdout} = await promisify(execFile)(python,
    ['-B', '-I', '-c', harness, String(rootPid), WIN32_DESCENDANT_ACTIVITY_PY], {windowsHide: true, timeout: 5000});
  assert.deepEqual(parseWindowsDescendantActivity(stdout), sample(child));
});

test('Windows retries successful python exits with invalid output or an unexpected root via py -3', async () => {
  for (const stdout of ['', '{', JSON.stringify({rootPid}), JSON.stringify({...sample(), rootPid: rootPid + 1})]) {
    const calls: string[][] = [];
    const result = await sampleDescendantProcessActivityWithRunner('win32', rootPid, async (file, args) => {
      calls.push([file, ...args.slice(0, args.indexOf('-c'))]);
      return {stdout: file === 'python' ? stdout : JSON.stringify(sample(child))};
    });
    assert.deepEqual(calls, [['python', '-B', '-I'], ['py', '-3', '-B', '-I']]);
    assert.deepEqual(result, sample(child));
  }
});

test('invalid inputs, failed runners, unexpected PIDs and timeouts never return partial activity', async () => {
  const run = async () => ({stdout: JSON.stringify(sample(child))});
  const failures = await Promise.all([
    sampleDescendantProcessActivityWithRunner('win32', rootPid + 1, run),
    sampleDescendantProcessActivityWithRunner('darwin', rootPid, run),
    sampleDescendantProcessActivityWithRunner('win32', -1, run),
    sampleDescendantProcessActivityWithRunner('win32', rootPid, async () => { throw new Error('private details'); }),
    sampleDescendantProcessActivityWithRunner('win32', rootPid, () => new Promise(() => {}), {timeoutMs: 30}),
  ]);
  for (const failure of failures) {
    assert.ok(failure.error);
    assert.doesNotMatch(failure.error, /private details/);
    assert.equal(failure.rootCreationTime, null);
    assert.deepEqual(failure.descendants, []);
  }
});

function procStat(pid: number, parent: number, start: number, state = 'S') {
  // Fields 3 through 22. comm can contain whitespace and closing parentheses.
  return pid + ' (work (test) )) ' + state + ' ' + parent +
    ' 0 0 0 0 0 0 0 0 0 12 4 0 0 0 0 0 0 ' + start + ' 0 0\n';
}

test('Linux reads proc without a subprocess, verifying each generation and excluding the observer and zombies', async t => {
  const pid = child.pid;
  const stats = new Map([
    [rootPid, procStat(rootPid, 1, 200)],
    [pid, procStat(pid, rootPid, 250)],
    [pid + 1, procStat(pid + 1, pid, 260)],
    [pid + 2, procStat(pid + 2, pid, 249)],
    [pid + 3, procStat(pid + 3, 1, 300)],
    [pid + 4, procStat(pid + 4, pid, 270, 'Z')],
    [process.pid, procStat(process.pid, rootPid, 280)],
  ]);
  t.mock.method(fs.promises, 'readdir', async (dir: string) => {
    assert.equal(dir, '/proc');
    return ['self', ...Array.from(stats.keys(), String)];
  });
  let replace: number | undefined;
  t.mock.method(fs.promises, 'readFile', async (file: string) => {
    const id = Number(file.split('/')[2]);
    if (file.endsWith('/stat')) return stats.get(id);
    assert.ok(id === pid || id === pid + 1);
    if (replace) stats.set(replace, procStat(replace, replace === rootPid ? 1 : rootPid, 400));
    return 'rchar: 17\nwchar: 12\nread_bytes: 4096\nwrite_bytes: 8192\n';
  });
  const calls: string[] = [];
  const probe = () => sampleDescendantProcessActivityWithRunner('linux', rootPid, async file => {
    calls.push(file);
    throw new Error('Unexpected process invocation');
  });
  const result = await probe();
  assert.equal(result.error, null);
  assert.equal(result.rootCreationTime, '200');
  const expected = {pid, name: 'work (test) )', parentPid: rootPid, creationTime: '250',
    cpuMs: 160, readBytes: 4096, writeBytes: 8192, otherBytes: 29};
  assert.deepEqual(result.descendants, [expected, {...expected, pid: pid + 1, parentPid: pid, creationTime: '260'}]);
  replace = pid;
  assert.deepEqual(await probe(), {...sample(), rootCreationTime: '200'});
  replace = rootPid;
  const invalid = await probe();
  assert.ok(invalid.error);
  assert.equal(invalid.rootCreationTime, null);
  assert.deepEqual(invalid.descendants, []);
  assert.deepEqual(calls, []);
});

test('Linux keeps busy siblings through proc access errors, exits, reparenting and PID reuse', async t => {
  const pid = child.pid;
  const faults = ['stat denied', 'io denied', 'gone at io', 'gone at stat', 'zombie', 'reparented', 'reused', 'busy'];
  const sampled = new Set<number>();
  let rootError = '';
  let denied = 'EACCES';
  t.mock.method(fs.promises, 'readdir', async () => faults.map((_, i) => String(pid + i)));
  t.mock.method(fs.promises, 'readFile', async (file: string) => {
    const id = Number(file.split('/')[2]);
    const fault = faults[id - pid];
    const fail = (code: string) => { throw Object.assign(new Error(code), {code}); };
    if (id === rootPid) return rootError ? fail(rootError) : procStat(rootPid, 1, 200);
    if (file.endsWith('/io')) {
      sampled.add(id);
      if (fault === 'io denied') fail(denied);
      if (fault === 'gone at io') fail('ENOENT');
      return 'rchar: 17\nwchar: 12\nread_bytes: 4096\nwrite_bytes: 8192\n';
    }
    if (fault === 'stat denied') fail(denied);
    if (sampled.has(id)) {
      if (fault === 'gone at stat') fail('ESRCH');
      if (fault === 'zombie') return procStat(id, rootPid, 250, 'Z');
      if (fault === 'reparented') return procStat(id, 1, 250);
      if (fault === 'reused') return procStat(id, rootPid, 251);
    }
    return procStat(id, rootPid, 250);
  });
  const probe = () => sampleDescendantProcessActivityWithRunner('linux', rootPid, async () => ({stdout: ''}));
  for (denied of ['EACCES', 'EPERM']) {
    sampled.clear();
    assert.deepEqual(await probe(), {rootPid, rootCreationTime: '200', error: null, descendants: [{
      pid: pid + faults.indexOf('busy'), parentPid: rootPid, name: 'work (test) )', creationTime: '250',
      cpuMs: 160, readBytes: 4096, writeBytes: 8192, otherBytes: 29,
    }]});
    assert.equal(sampled.size, faults.length - 1);
  }
  for (rootError of ['EACCES', 'EPERM', 'ENOENT', 'ESRCH']) {
    const failed = await probe();
    assert.ok(failed.error);
    assert.equal(failed.rootCreationTime, null);
    assert.deepEqual(failed.descendants, []);
  }
});

test('Linux rejects an exited root, malformed stat counters and incomplete IO', async t => {
  const pid = child.pid;
  const probe = () => sampleDescendantProcessActivityWithRunner('linux', rootPid, async () => ({stdout: ''}));
  const stat = procStat(pid, rootPid, 250);
  let root = procStat(rootPid, 1, 200);
  let worker = stat;
  let io = 'rchar: 17\nwchar: 12\nread_bytes: 4096\n';
  t.mock.method(fs.promises, 'readdir', async () => [String(pid)]);
  t.mock.method(fs.promises, 'readFile', async (file: string) => {
    if (file.endsWith('/io')) return io;
    return file === '/proc/' + rootPid + '/stat' ? root : worker;
  });
  assert.ok((await probe()).error);
  io += 'write_bytes: 2048\n';
  worker = stat.replace('12 4', '-1 4');
  assert.ok((await probe()).error);
  worker = stat;
  root = procStat(rootPid, 1, 200, 'Z');
  assert.ok((await probe()).error);
});

test('real child tree distinguishes idle from CPU work across a sibling exit and excludes the root', {timeout: 30_000}, async t => {
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    assert.ok((await sampleDescendantProcessActivity(process.pid)).error);
    return;
  }
  const workerCode = `
    setTimeout(() => process.exit(1), 20000).unref();
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('data', () => {
      const start = process.cpuUsage();
      let elapsed;
      do { elapsed = process.cpuUsage(start); } while (elapsed.user + elapsed.system < 300000);
      process.stdout.write('done');
    });
    process.stdout.write(String(process.pid));
  `;
  const rootCode = `
    const {execFile} = require('node:child_process');
    const worker = execFile(process.execPath, ['-e', process.argv[1]], {windowsHide: true});
    const run = require('node:util').promisify(execFile);
    let sibling;
    process.stdin.once('data', () => {
      sibling = run(process.execPath, ['-e', 'process.exit(0)'], {windowsHide: true});
    });
    process.stdin.pipe(worker.stdin);
    worker.stdout.on('data', async data => {
      if (sibling) await sibling;
      process.stdout.write(data);
    });
    worker.on('exit', code => process.exit(code ?? 1));
  `;
  const root = execFile(process.execPath, ['-e', rootCode, workerCode], {windowsHide: true, timeout: 25_000});
  t.after(async () => {
    root.stdin?.end();
    if (!await waitForChildExitConfirmation(root, 1500)) await killProcessTree(root);
    assert.equal(await waitForChildExitConfirmation(root, 1500), true);
  });
  const {pid, stdin, stdout} = root;
  assert.ok(pid && stdin && stdout);
  const readReply = async () => String((await once(stdout, 'data', {signal: AbortSignal.timeout(8000)}))[0]);
  const workerPid = Number(await readReply());
  assert.ok(Number.isSafeInteger(workerPid) && workerPid > 0);
  const capture = async () => {
    const view = await sampleGeminiToolLiveness({childPid: pid});
    assert.equal(view.process.error, null);
    assert.equal(view.process.descendants.some(row => row.pid === pid), false);
    assert.ok(view.process.descendants.some(row => row.pid === workerPid && row.parentPid === pid));
    return view;
  };
  const initial = await capture();
  await delay(350);
  const idle = await capture();
  assert.equal(compareGeminiToolLiveness(initial, idle).alive, false);
  const done = readReply();
  stdin.write('work');
  assert.equal(await done, 'done');
  const busy = compareGeminiToolLiveness(idle, await capture());
  assert.ok(busy.alive);
  assert.ok(busy.reasons.includes('process_cpu'));
  assert.ok(busy.cpuDeltaMs >= 100);
  stdin.end();
  assert.equal(await waitForChildExitConfirmation(root, 1500), true);
  const exited = await sampleDescendantProcessActivity(pid);
  assert.ok(exited.error);
  assert.equal(exited.rootCreationTime, null);
  assert.deepEqual(exited.descendants, []);
});
