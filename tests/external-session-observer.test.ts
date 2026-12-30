import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildExternalRunSnapshot, observeExternalProcesses, observeExternalProcessesWithRunner,
  parseWindowsProcesses, WIN32_PROCESS_ENUM_PY,
} from '../src/external-session-observer.ts';

const row = {ProcessId: 42, ParentProcessId: 8, Name: 'node.exe', CommandLine: 'node \u6771\u4eac.js'};
const expected = {pid: 42, parentPid: 8, name: row.Name, commandLine: row.CommandLine};
const array = JSON.stringify([row]);
const singleton = JSON.stringify(row);
const order = ['python', 'py', 'powershell.exe', 'pwsh.exe'];
const missing = Object.assign(new Error('not installed'), {code: 'ENOENT'});

async function probe(...responses: (string | Error)[]) {
  const calls: {file: string; args: string[]; encoding?: string; utf8?: string}[] = [];
  const sample = await observeExternalProcessesWithRunner('win32', async (file, args, {env}) => {
    calls.push({file, args, encoding: env?.PYTHONIOENCODING, utf8: env?.PYTHONUTF8});
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return {stdout: response ?? ''};
  });
  return {sample, calls, files: calls.map(call => call.file)};
}

for (const file of ['python', 'py']) {
  test(`Win32 avoids WMI when ${file} succeeds`, async () => {
    const first = file === 'python';
    const {sample, files, calls} = first ? await probe(array) : await probe(missing, array);
    assert.deepEqual(files, first ? ['python'] : ['python', 'py']);
    const args = first
      ? ['-B', '-I', '-c', WIN32_PROCESS_ENUM_PY]
      : ['-3', '-B', '-I', '-c', WIN32_PROCESS_ENUM_PY];
    assert.deepEqual(calls.at(-1), {file, args, encoding: 'utf-8', utf8: '1'});
    assert.equal(sample.error, null);
    assert.deepEqual(sample.processes, [expected]);
    assert.ok(Number.isFinite(Date.parse(sample.checkedAt)));
  });
}

for (const [reason, failure] of [
  ['nonzero exit', Object.assign(new Error('failed'), {code: 1, stdout: array})],
  ['ENOENT', missing],
  ['timeout', Object.assign(new Error('timeout'), {killed: true})],
  ['malformed JSON', '[{'],
  ['non-array JSON', singleton],
  ['empty array', '[]'],
  ['invalid PIDs', '[{"ProcessId":0}]'],
  ['incomplete row', JSON.stringify([row, {ProcessId: 7}])],
] as const) {
  test(`Win32 falls back to Get-CimInstance after ${reason} from both launchers`, async () => {
    const {sample, files, calls} = await probe(failure, failure, singleton);
    assert.deepEqual(files, order.slice(0, 3));
    assert.match(calls[2].args.join(' '), /Get-CimInstance Win32_Process/);
    assert.equal(sample.error, null);
    assert.deepEqual(sample.processes, [expected]);
  });
}

test('PowerShell Core retries an empty Windows PowerShell result', async () => {
  const {sample, files, calls} = await probe(missing, missing, '  ', array);
  assert.deepEqual(files, order);
  assert.match(calls[3].args.join(' '), /Get-CimInstance Win32_Process/);
  assert.equal(sample.error, null);
  assert.deepEqual(sample.processes, [expected]);
});

test('Failed or unusable probes leave the run snapshot unavailable', async () => {
  for (const failure of [missing, '', '[]', 'null', '[{"ProcessId":2,"CommandLine":null}]', 'bad JSON']) {
    const {sample, files} = await probe(failure, failure, failure, failure);
    assert.deepEqual(files, order);
    assert.match(sample.error ?? '', /^Failed to inspect external session processes: .+/);
    assert.deepEqual(sample.processes, []);
    assert.deepEqual(buildExternalRunSnapshot(sample), sample);
  }
});

test('Timeout attempts share one deadline, including both PowerShell fallbacks', async () => {
  let elapsed = 0;
  const files: string[] = [];
  const sample = await observeExternalProcessesWithRunner('win32', async (file, _args, {timeout}) => {
    files.push(file);
    elapsed += timeout ?? Infinity;
    throw new Error('timeout');
  }, 803, () => elapsed);
  assert.deepEqual(files, order);
  assert.equal(elapsed, 803);
  assert.ok(sample.error);
  assert.deepEqual(sample.processes, []);
});

test('A missed deadline prevents further probes and rejects a late result', async () => {
  for (const lateSuccess of [false, true]) {
    let elapsed = 0;
    const files: string[] = [];
    const sample = await observeExternalProcessesWithRunner('win32', async file => {
      files.push(file);
      elapsed = 1001;
      if (lateSuccess) return {stdout: array};
      throw missing;
    }, 1000, () => elapsed);
    assert.deepEqual(files, ['python']);
    assert.match(sample.error ?? '', /timed out/);
    assert.deepEqual(sample.processes, []);
  }
});

test('Windows parsing normalizes a singleton and filters invalid PIDs without losing parent links', () => {
  assert.deepEqual(parseWindowsProcesses(' \r\n'), []);
  assert.deepEqual(parseWindowsProcesses(singleton), [expected]);
  const invalid = [0, -1, 0.1, 'bad', null, true, [1], Number.MAX_SAFE_INTEGER + 1];
  const rows = [null, ...invalid.map(ProcessId => ({ProcessId})), row, {ProcessId: '4', ParentProcessId: '-1'}];
  const orphan = {pid: 4, parentPid: 0, name: '', commandLine: ''};
  assert.deepEqual(parseWindowsProcesses(JSON.stringify(rows)), [expected, orphan]);
});

test('Run snapshots exclude the manager subtree and identify external sessions for all three engines', () => {
  const codex = 'a1000001-0001-4001-8001-000000000001';
  const claude = 'b2000002-0002-4002-8002-000000000002';
  const gemini = 'c3000003-0003-4003-8003-000000000003';
  const processes = [
    {pid: 12, parentPid: 11, name: 'node', commandLine: 'gemini --resume ' + gemini},
    {pid: 11, parentPid: 10, name: 'claude.exe', commandLine: '--resume ' + claude},
    {pid: 10, parentPid: 1, name: 'node', commandLine: 'codex resume ' + codex},
    {pid: 20, parentPid: 1, name: 'codex.exe', commandLine: 'resume ' + codex.toUpperCase()},
    {pid: 21, parentPid: 1, name: 'node', commandLine: 'claude.js --resume ' + claude},
    {pid: 22, parentPid: 1, name: 'gemini.cmd', commandLine: '--resume ' + gemini},
  ];
  const snapshot = buildExternalRunSnapshot({checkedAt: '2026-01-01T00:00:00Z', processes, error: null}, 10);
  assert.equal(snapshot.error, null);
  assert.deepEqual(snapshot.processes.map(p => [p.pid, p.engine, p.sessionId]), [
    [20, 'codex', codex], [21, 'claude', claude], [22, 'gemini', gemini],
  ]);
});

test('POSIX uses ps without Windows probes', async t => {
  const run = t.mock.fn(async (_file: string) => ({stdout: ' 42  8 node.exe ' + row.CommandLine + '\n'}));
  const sample = await observeExternalProcessesWithRunner('linux', run);
  assert.deepEqual(run.mock.calls.map(call => call.arguments[0]), ['ps']);
  assert.equal(sample.error, null);
  assert.deepEqual(sample.processes, [expected]);
});

if (process.platform === 'win32') {
  test('Live Windows observation reads the running Node process command line', async () => {
    const sample = await observeExternalProcesses();
    assert.equal(sample.error, null);
    const current = sample.processes.find(p => p.pid === process.pid);
    assert.ok(current);
    assert.ok(current.commandLine.toLowerCase().includes('node'));
  });
}
