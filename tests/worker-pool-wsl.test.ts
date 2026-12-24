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
import {normalizeStartWorkersRequest, computeLegacyWorkerBatchHash} from '../src/worker-pool-schema.ts';
import {assertWslAllowed, runWslWorker, runWslVerify, winPathToWslPath, wslCleanupScript} from '../src/worker-pool-wsl.ts';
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
