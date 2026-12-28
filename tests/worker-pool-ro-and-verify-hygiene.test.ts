import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import type {Config} from '../src/config.ts';
import {validateWorkerEnvMap} from '../src/worker-pool-defaults.ts';
import {buildIsolatedWorkerEnv, createDefaultWorkerExecutor, type WorkerEngineExecInput} from '../src/worker-pool-exec.ts';
import {
  createReadOnlyDetachedWorktree, createWorkerWorktree, inspectWorktreeChanges, removeWorkerWorktree,
  resolveGitRepoRoot, runHostWhitespaceCheck,
  runWorkerVerifyCommand, verifyReadOnlyWorktreeIntegrity,
} from '../src/worker-pool-git.ts';
import {runWslVerify, runWslWorker, safeWorkerExtraEnv, wslWorkerEnvScript} from '../src/worker-pool-wsl.ts';

function scratch(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'worker-hygiene-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Worker Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], {cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']}).trim();
}

function repo(t: TestContext) {
  const root = scratch(t);
  const repoRoot = path.join(root, 'repo');
  const worktreeRootBase = path.join(root, 'jobs');
  const worktreePath = path.join(worktreeRootBase, 'job 1', 'wt');
  fs.mkdirSync(repoRoot);
  git(repoRoot, 'init', '-b', 'main', '--object-format=sha1');
  git(repoRoot, 'config', 'core.autocrlf', 'false');
  git(repoRoot, 'config', 'core.whitespace', 'trailing-space');
  const file = path.join(repoRoot, 'tracked.txt');
  fs.writeFileSync(file, 'base\n');
  git(repoRoot, 'add', 'tracked.txt');
  git(repoRoot, 'commit', '-m', 'base');
  const baseSha = git(repoRoot, 'rev-parse', 'HEAD');
  fs.writeFileSync(file, 'head\n');
  git(repoRoot, 'commit', '-am', 'head');
  const headSha = git(repoRoot, 'rev-parse', 'HEAD');
  return {repoRoot, worktreeRootBase, worktreePath, baseSha, headSha};
}

test('only an explicit non-repository Git exit permits direct read-only execution', async t => {
  const dir = scratch(t);
  await assert.rejects(resolveGitRepoRoot(dir), {status: 400, code: 'WORKER_GIT_REPO_REQUIRED'});
  const {repoRoot} = repo(t);
  assert.equal(await resolveGitRepoRoot(repoRoot), fs.realpathSync(repoRoot));

  const failure = {
    status: 503, code: 'WORKER_GIT_DETECTION_FAILED', message: 'Could not determine the Git repository root',
  };
  const negative = {code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git'};
  const boundary = 'fatal: not a git repository (or any parent up to mount point /mnt)\r\n' +
    'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).';
  await assert.rejects(resolveGitRepoRoot(dir, {
    exec: async () => { throw {...negative, stderr: boundary + '\r\n'}; },
  }), {status: 400, code: 'WORKER_GIT_REPO_REQUIRED'});
  for (const error of [
    {code: 'ENOENT'}, {code: 'EACCES'}, {...negative, code: 'ETIMEDOUT'}, {...negative, killed: true},
    {...negative, signal: 'SIGTERM'}, {...negative, code: 0}, {...negative, code: 1}, {...negative, code: '128'},
    {code: 128, stderr: "fatal: not a git repository: 'tests'"},
    {code: 128, stderr: 'fatal: this operation must be run in a work tree'},
    {code: 128, stderr: 'fatal: pas un depot git (ou aucun parent): .git'},
    {...negative, stderr: negative.stderr + '\nextra diagnostic'},
    {...negative, stderr: boundary + '\nextra diagnostic'},
    {code: 128, stderr: 'fatal: detected dubious ownership in repository'},
    {...negative, stderr: negative.stderr + '\ndubious ownership'},
    {code: 128, stderr: 'fatal: permission denied'}, {code: 128, stderr: ''},
  ]) {
    await assert.rejects(resolveGitRepoRoot(dir, {
      exec: async () => { throw Object.assign(new Error('private diagnostic'), error); },
    }), failure);
  }
  for (const stdout of [' \n', path.join(dir, 'missing')]) {
    await assert.rejects(resolveGitRepoRoot(dir, {exec: async () => ({stdout, stderr: ''})}), failure);
  }
});

test('a broken .git pointer fails repository detection', async t => {
  const dir = scratch(t);
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: ./missing\n');
  await assert.rejects(resolveGitRepoRoot(dir), {status: 503, code: 'WORKER_GIT_DETECTION_FAILED'});
});

test('a non-Git directory is recognized under a localized host environment', async t => {
  const dir = scratch(t);
  for (const [key, value] of Object.entries({LANG: 'ru_RU.UTF-8', LC_ALL: 'ru_RU.UTF-8', LANGUAGE: 'ru'})) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  await assert.rejects(resolveGitRepoRoot(dir), {status: 400, code: 'WORKER_GIT_REPO_REQUIRED'});
});

test('a committed rename into scope still reports the out-of-scope deletion', async t => {
  const {repoRoot: worktreePath} = repo(t);
  git(worktreePath, 'config', 'diff.renames', 'true');
  git(worktreePath, 'mv', 'tracked.txt', 'outside.txt');
  git(worktreePath, 'commit', '-m', 'prepare rename');
  const baseSha = git(worktreePath, 'rev-parse', 'HEAD');
  git(worktreePath, 'mv', 'outside.txt', 'allowed.txt');
  git(worktreePath, 'commit', '-m', 'rename into scope');
  const inspected = await inspectWorktreeChanges({worktreePath, baseSha, allowedPaths: ['allowed.txt']});
  assert.equal(inspected.dirtyWorkingTree, false);
  assert.deepEqual(inspected.changedFiles, ['allowed.txt', 'outside.txt']);
  assert.deepEqual(inspected.scopeViolations, ['outside.txt']);
});

test('detached worktree pins the base, detects file, index and revision changes, and cleans up', async t => {
  const params = repo(t);
  const {repoRoot, worktreePath, baseSha, headSha} = params;
  const created = await createReadOnlyDetachedWorktree({...params, baseSha: baseSha.toUpperCase()});
  assert.deepEqual(created, {repoRoot, worktreePath, baseSha});
  assert.equal(git(worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  const tracked = path.join(worktreePath, 'tracked.txt');
  assert.equal(fs.readFileSync(tracked, 'utf8'), 'base\n');
  const verify = (expectedSha = baseSha) => verifyReadOnlyWorktreeIntegrity({worktreePath, expectedSha});
  const index = git(worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const before = fs.readFileSync(index);
  fs.utimesSync(tracked, 123456, 123456);
  assert.deepEqual(await verify(baseSha.toUpperCase()), {
    expectedSha: baseSha, actualSha: baseSha, shaMatches: true, mutatedFiles: [], ok: true,
  });
  assert.ok(before.equals(fs.readFileSync(index)));
  assert.deepEqual(await verify(headSha), {
    expectedSha: headSha, actualSha: baseSha, shaMatches: false, mutatedFiles: ['tracked.txt'], ok: false,
  });

  fs.writeFileSync(tracked, 'modified\n');
  assert.deepEqual(await verify(), {
    expectedSha: baseSha, actualSha: baseSha, shaMatches: true, mutatedFiles: ['tracked.txt'], ok: false,
  });
  git(worktreePath, 'add', 'tracked.txt');
  fs.writeFileSync(tracked, 'base\n');
  assert.equal((await verify()).ok, false);
  git(worktreePath, 'restore', '--staged', 'tracked.txt');
  const added = path.join(worktreePath, 'new file.txt');
  fs.writeFileSync(added, 'new\n');
  const untracked = await verify();
  assert.equal(untracked.ok, false);
  assert.deepEqual(untracked.mutatedFiles, ['new file.txt']);
  fs.unlinkSync(added);
  git(worktreePath, 'mv', 'tracked.txt', 'renamed.txt');
  assert.deepEqual((await verify()).mutatedFiles, ['renamed.txt', 'tracked.txt']);
  git(worktreePath, 'restore', '--source=HEAD', '--staged', '--worktree', '.');
  git(worktreePath, 'commit', '--allow-empty', '-m', 'same tree, different commit');
  const moved = await verify();
  assert.equal(moved.actualSha, git(worktreePath, 'rev-parse', 'HEAD'));
  assert.equal(moved.shaMatches, false);
  assert.deepEqual(moved.mutatedFiles, []);
  assert.equal(moved.ok, false);
  git(worktreePath, 'checkout', '--detach', headSha);
  assert.equal((await verify()).ok, false);
  assert.equal((await verify(headSha)).ok, true);

  const removed = await removeWorkerWorktree({repoRoot, worktreePath, branchName: null, deleteBranch: false});
  assert.equal(removed.branchDeleted, false);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(git(repoRoot, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
  assert.equal(git(repoRoot, 'rev-parse', 'HEAD'), headSha);
});

test('detached worktree rejects invalid revisions, occupied targets, escapes and redirected parents', async t => {
  const params = repo(t);
  const {repoRoot, worktreeRootBase, worktreePath} = params;
  for (const baseSha of ['HEAD', 'z'.repeat(40), '0'.repeat(40), git(repoRoot, 'rev-parse', 'HEAD:tracked.txt')]) {
    await assert.rejects(createReadOnlyDetachedWorktree({...params, baseSha}),
      {status: 400, code: 'WORKER_INVALID_BASE_REF'});
  }
  for (const target of [worktreeRootBase, path.join(worktreeRootBase, '..', 'escape')]) {
    await assert.rejects(createReadOnlyDetachedWorktree({...params, worktreePath: target}),
      {status: 400, code: 'WORKER_WORKTREE_ESCAPE'});
  }
  fs.mkdirSync(worktreePath, {recursive: true});
  await assert.rejects(createReadOnlyDetachedWorktree(params), {status: 409, code: 'WORKER_WORKTREE_EXISTS'});
  const redirect = path.join(worktreeRootBase, 'redirect');
  fs.symlinkSync(repoRoot, redirect, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createReadOnlyDetachedWorktree({...params, worktreePath: path.join(redirect, 'other')}),
    /Reparse point or symlink/);
  assert.equal(fs.existsSync(path.join(repoRoot, 'other')), false);
});

function postCheckoutHook(repoRoot: string, script: string) {
  const hooks = path.join(repoRoot, '.git', 'hooks');
  fs.mkdirSync(hooks, {recursive: true});
  git(repoRoot, 'config', 'core.hooksPath', hooks);
  const interpreter = process.platform === 'win32' ? '/usr/bin/node' : '/usr/bin/env node';
  fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!${interpreter}\n${script}\n`, {mode: 0o755});
}

test('a checkout hook that moves HEAD triggers immediate detached worktree removal', async t => {
  const params = repo(t);
  postCheckoutHook(params.repoRoot, `
require('node:child_process').execFileSync('git', ['update-ref', 'HEAD', '${params.headSha}'], {stdio: 'inherit'});
`);
  await assert.rejects(createReadOnlyDetachedWorktree(params), {code: 'WORKER_WORKTREE_REVISION_MISMATCH'});
  assert.equal(fs.existsSync(params.worktreePath), false);
  assert.equal(git(params.repoRoot, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('failed post-checkout hooks leave no detached or writable worktree and never delete a branch', async t => {
  const params = repo(t);
  const {repoRoot, worktreePath} = params;
  postCheckoutHook(repoRoot, "console.error('checkout-rejected'); process.exitCode = 1;");
  const mainOnly = git(repoRoot, 'worktree', 'list', '--porcelain');
  const assertClean = () => {
    assert.equal(fs.existsSync(worktreePath), false);
    assert.equal(git(repoRoot, 'worktree', 'list', '--porcelain'), mainOnly);
  };
  await assert.rejects(createReadOnlyDetachedWorktree(params), {stderr: /checkout-rejected/});
  assertClean();
  const branchName = 'worker/partial';
  await assert.rejects(createWorkerWorktree({...params, branchName}), {stderr: /checkout-rejected/});
  assertClean();
  git(repoRoot, 'branch', 'worker/existing', params.headSha);
  await assert.rejects(createWorkerWorktree({...params, branchName: 'worker/existing'}));
  assertClean();
  assert.equal(git(repoRoot, 'rev-parse', 'worker/existing'), params.headSha);
});

test('verified links only exclude untracked discovery for integrity and stay out of host checks', async t => {
  const params = repo(t);
  const {baseSha, worktreePath} = await createReadOnlyDetachedWorktree(params);
  const inputs = {worktreePath, expectedSha: baseSha, baseSha, verifiedLinks: ['deps']};
  const deps = path.join(worktreePath, 'deps');
  fs.mkdirSync(deps);
  fs.writeFileSync(path.join(deps, 'linked.txt'), 'bad  \n');
  assert.equal((await verifyReadOnlyWorktreeIntegrity(inputs)).ok, true);
  assert.equal((await runHostWhitespaceCheck(inputs)).ok, true);
  assert.equal((await runHostWhitespaceCheck({worktreePath, baseSha})).ok, false);
  git(worktreePath, 'add', 'deps/linked.txt');
  assert.equal((await runHostWhitespaceCheck(inputs)).ok, true);
  fs.unlinkSync(path.join(deps, 'linked.txt'));
  const staged = await verifyReadOnlyWorktreeIntegrity(inputs);
  assert.equal(staged.ok, false);
  assert.deepEqual(staged.mutatedFiles, ['deps/linked.txt']);
});

test('host whitespace checks tracked and untracked text, skip binary files, and preserve the index', async t => {
  const params = await createReadOnlyDetachedWorktree(repo(t));
  const {worktreePath} = params;
  const index = git(worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const write = (name: string, content: string) => fs.writeFileSync(path.join(worktreePath, name), content);
  const check = async () => {
    const before = fs.readFileSync(index);
    const result = await runHostWhitespaceCheck(params);
    assert.ok(before.equals(fs.readFileSync(index)), 'the Git index changed during verification');
    assert.ok(result.durationMs >= 0);
    return result;
  };
  write('tracked.txt', 'base\n');
  fs.utimesSync(path.join(worktreePath, 'tracked.txt'), 123456, 123456);
  write('binary.bin', 'x'.repeat(8191) + '\0  \n<<<<<<< binary\n');
  write('large.txt', 'x'.repeat(4 * 1024 * 1024) + '\n');
  write('windows.txt', 'a\r\nb\r\n');
  write('unix.txt', 'a\nb\n');
  const clean = await check();
  assert.equal(clean.ok, true, clean.output);
  assert.equal(clean.output, '');

  write('tracked.txt', 'changed \t\n<<<<<<< tracked\n');
  const tracked = await check();
  assert.equal(tracked.ok, false);
  assert.match(tracked.output, /tracked\.txt:1: trailing whitespace/);
  assert.match(tracked.output, /tracked\.txt:2: leftover conflict marker/);
  write('tracked.txt', 'base\n');
  write('new file.txt', 'text \t\r\n<<<<<<< one\r\n=======\r\n>>>>>>> two\r\n');
  write('mixed.txt', 'a\nb\r\nc');
  const untracked = await check();
  assert.equal(untracked.ok, false);
  assert.match(untracked.output, /new file\.txt:1: trailing whitespace/);
  assert.equal(untracked.output.match(/new file\.txt:[234]: leftover conflict marker/g)?.length, 3);
  assert.match(untracked.output, /mixed\.txt:2: mixed CRLF\/LF/);
  assert.doesNotMatch(untracked.output, /binary\.bin|large\.txt|windows\.txt|unix\.txt/);
  git(worktreePath, 'add', 'new file.txt');
  write('tracked.txt', 'bad \n');
  const combined = await check();
  assert.equal(combined.ok, false);
  assert.match(combined.output, /tracked\.txt/);
  assert.match(combined.output, /mixed\.txt/);
});

test('untracked whitespace checks span large lines, split CRLF and conflict markers, and enforce a size limit', async t => {
  const params = await createReadOnlyDetachedWorktree(repo(t));
  const file = (name: string) => path.join(params.worktreePath, name);
  const chunk = 64 * 1024;
  fs.writeFileSync(file('large.txt'), 'x'.repeat(4 * 1024 * 1024) + ' \t');
  const large = await runHostWhitespaceCheck(params);
  assert.equal(large.ok, false);
  assert.equal(large.output, 'large.txt:1: trailing whitespace.');
  fs.unlinkSync(file('large.txt'));
  fs.writeFileSync(file('split.txt'), 'x'.repeat(chunk - 2) + ' \r\n' +
    'x'.repeat(chunk - 7) + '\r\n<<<<<<< conflict\n');
  const split = await runHostWhitespaceCheck(params);
  assert.equal(split.ok, false);
  assert.equal(split.output, [
    'split.txt:1: trailing whitespace.',
    'split.txt:3: leftover conflict marker.',
    'split.txt:3: mixed CRLF/LF line endings.',
  ].join('\n'));
  fs.unlinkSync(file('split.txt'));
  for (const [name, first] of [['oversize.txt', 'x'], ['binary.bin', '\0']]) {
    fs.writeFileSync(file(name), first.repeat(8192));
    fs.truncateSync(file(name), 64 * 1024 * 1024 + 1);
  }
  const oversized = await runHostWhitespaceCheck(params);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.output, 'oversize.txt: file exceeds whitespace inspection size limit.');
});

test('host whitespace diagnostics redact content and enforce a UTF-8 byte limit', async t => {
  const params = await createReadOnlyDetachedWorktree(repo(t));
  const marker = 'fake'.repeat(6);
  fs.writeFileSync(path.join(params.worktreePath, 'tracked.txt'),
    `Bearer ${marker} \n` + ('\u00e9'.repeat(70) + ' \n').repeat(200));
  const result = await runHostWhitespaceCheck(params);
  assert.equal(result.ok, false);
  assert.match(result.output, /Bearer \[REDACTED\]/);
  assert.ok(!result.output.includes(marker));
  assert.ok(!result.output.includes('\ufffd'));
  assert.ok(Buffer.byteLength(result.output) <= 16 * 1024);

  fs.writeFileSync(path.join(params.worktreePath, 'tracked.txt'), 'base\n');
  fs.writeFileSync(path.join(params.worktreePath, '\u00e9'.repeat(10) + '.txt'), 'bad \n'.repeat(1000));
  const untracked = await runHostWhitespaceCheck(params);
  assert.equal(untracked.ok, false);
  assert.match(untracked.output, /:1: trailing whitespace/);
  assert.ok(!untracked.output.includes('\ufffd'));
  assert.ok(Buffer.byteLength(untracked.output) <= 16 * 1024);
});

const protectedKeys = [
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'WSLENV',
  'USER', 'LOGNAME', 'SHELL', 'LANG', 'PYTHONUTF8', 'PYTHONDONTWRITEBYTECODE', 'PYTHONPYCACHEPREFIX',
  'PYTHONIOENCODING', 'AW_TASK_PROXY_TOKEN', 'COHAVERO_TEST', 'CODEX_HOME', 'CODEX_SQLITE_HOME',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_OTHER', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_CLI_HOME',
  'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES',
  'OPENSSL_CONF', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'GIT_SSH_COMMAND', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_ASKPASS', 'SSH_ASKPASS', 'BASH_ENV', 'PYTHONPATH',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_EXEC_PATH', 'GIT_SSH', 'GIT_CONFIG', 'PYTHONHOME', 'NODE_PATH', 'LD_AUDIT', 'ENV', 'COMSPEC',
  'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'PSMODULEPATH', 'NPM_CONFIG_OFFLINE', 'NPM_CONFIG_AUDIT',
  '__PROTO__', 'CONSTRUCTOR', 'PROTOTYPE',
];
const safe = {BUILD_FLAVOR: 'local test', _OPTION_2: 'yes', ['K'.repeat(64)]: 'at limit'};
const rejected = 'blocked-override';
const extraEnv = {
  ...safe,
  ...Object.fromEntries(protectedKeys.flatMap(key => [key, key.toLowerCase()]).map(key => [key, rejected])),
  Path: rejected, 'not-valid': rejected, '1FIRST': rejected, 'TRAILING\n': rejected, ['K'.repeat(65)]: rejected,
  BAD_VALUE: 'invalid\0value', BAD_TYPE: 42 as unknown as string, ['__proto__']: rejected,
};

test('validation and executor filtering reject the same reserved names as the Python supervisor', () => {
  for (const name of protectedKeys) {
    for (const key of [name, name.toLowerCase()]) {
      assert.throws(() => validateWorkerEnvMap({[key]: rejected}), {status: 400, code: 'WORKER_REQUEST_INVALID'}, key);
    }
  }
  assert.deepEqual(safeWorkerExtraEnv(extraEnv), safe);
});

test('isolated worker environments merge valid names and protect host settings case-insensitively', t => {
  const root = scratch(t);
  for (const engine of ['codex', 'claude', 'gemini'] as const) {
    const tempDir = path.join(root, engine, 'tmp');
    const profilePath = path.join(root, engine, 'profile');
    const sqliteHome = path.join(root, engine, 'sqlite');
    const pycacheDir = engine === 'claude' ? path.join(root, 'custom-cache') : undefined;
    const env = buildIsolatedWorkerEnv({engine, tempDir, profilePath, sqliteHome, pycacheDir, extraEnv});
    for (const [k, v] of Object.entries(safe)) assert.equal(env[k], v);
    assert.ok(!Object.values(env).includes(rejected));
    assert.equal(env.BAD_VALUE, undefined);
    assert.equal(env.BAD_TYPE, undefined);
    assert.equal(env.TEMP, tempDir);
    assert.equal(env.TMP, tempDir);
    assert.equal(env.TMPDIR, tempDir);
    assert.equal(env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(env.PYTHONPYCACHEPREFIX, pycacheDir ?? path.join(tempDir, 'pycache'));
    assert.ok(fs.statSync(env.PYTHONPYCACHEPREFIX!).isDirectory());
    assert.equal(env.PYTHONIOENCODING, 'utf-8');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GCM_INTERACTIVE, 'never');
    assert.equal(env.CODEX_HOME, engine === 'codex' ? profilePath : undefined);
    assert.equal(env.CODEX_SQLITE_HOME, engine === 'codex' ? sqliteHome : undefined);
    assert.equal(env.CLAUDE_CONFIG_DIR, engine === 'claude' ? profilePath : undefined);
  }
});

function engineInput(root: string, engine: WorkerEngineExecInput['engine']): WorkerEngineExecInput {
  return {
    workerId: randomUUID(), batchId: randomUUID(), engine, extraEnv,
    profile: {engine, id: 'test', path: path.join(root, '.' + engine), model: 'test', effort: '', hasLogin: true},
    scratchRoot: path.join(root, engine), cwd: root, workspaceMode: 'worktree', label: 'test',
    model: 'test', effort: '', prompt: 'test', signal: new AbortController().signal, timeoutMs: 10000, onChild() {},
  };
}

function fakeChild(receipt?: object) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  setImmediate(() => {
    child.stdout.end(receipt ? JSON.stringify(receipt) : '');
    child.emit('close', 0, null);
  });
  return child as unknown as ChildProcess;
}

test('the default executor forwards custom environment values to all local engines', async t => {
  const root = scratch(t);
  const cfg = {codex: 'codex', claude: 'claude', gemini: 'gemini'} as Config;
  for (const engine of ['codex', 'claude', 'gemini'] as const) {
    const input = engineInput(root, engine);
    const execute = createDefaultWorkerExecutor(cfg, (bin, _args, options) => {
      assert.equal(bin, engine);
      assert.equal(options.env?.BUILD_FLAVOR, safe.BUILD_FLAVOR);
      assert.equal(options.env?.PYTHONPYCACHEPREFIX, path.join(input.scratchRoot, 'tmp', 'pycache'));
      assert.ok(!Object.values(options.env!).includes(rejected));
      return fakeChild();
    });
    assert.equal((await execute(input)).exitCode, 0);
  }
});

const cfg = {powershell: 'pwsh'};

function shellCommand(bin: string, args: string) {
  return process.platform === 'win32'
    ? `& '${bin.replaceAll("'", "''")}' ${args}; exit $LASTEXITCODE`
    : `'${bin.replaceAll("'", "'\\''")}' ${args}`;
}

test('standalone verification isolates its cache, merges safe values and cleans up after exit', async t => {
  const root = scratch(t);
  const cwd = path.join(root, 'wt');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'probe.cjs'), `
    const fs = require('node:fs');
    const env = process.env;
    const cache = env.PYTHONPYCACHEPREFIX;
    if (!cache || !fs.statSync(cache).isDirectory()) throw Error('missing cache');
    console.log(JSON.stringify({
      cache, dontWrite: env.PYTHONDONTWRITEBYTECODE, flavor: env.BUILD_FLAVOR,
      git: env.GIT_TERMINAL_PROMPT, temp: env.TEMP, blocked: Object.values(env).includes('blocked-override'),
    }));
  `);
  const env = {
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root,
    BUILD_FLAVOR: 'old', GIT_TERMINAL_PROMPT: '0',
    ...(process.platform === 'win32' && {Build_Flavor: 'stale', PythonDontWriteBytecode: '0'}),
  };
  const command = shellCommand(process.execPath, 'probe.cjs');
  const redirect = path.join(root, 'redirect');
  fs.symlinkSync(cwd, redirect, process.platform === 'win32' ? 'junction' : 'dir');
  for (const prefix of [undefined, path.join(cwd, 'cache'), redirect]) {
    const result = await runWorkerVerifyCommand({
      cfg, cwd, env: {...env, PYTHONPYCACHEPREFIX: prefix}, extraEnv, command,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const {cache, ...reported} = JSON.parse(result.stdout.trim());
    assert.deepEqual(reported, {dontWrite: '1', flavor: safe.BUILD_FLAVOR, git: '0', temp: root, blocked: false});
    assert.equal(path.dirname(cache), root);
    assert.equal(fs.existsSync(cache), false);
  }
  assert.deepEqual(fs.readdirSync(cwd), ['probe.cjs']);
  assert.equal(env.BUILD_FLAVOR, 'old');
});

const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

test('real py_compile writes only to the worker and verification cache prefixes', async t => {
  const probe = spawnSync(python, ['--version'], {stdio: 'ignore', windowsHide: true});
  if ((probe.error as NodeJS.ErrnoException)?.code === 'ENOENT') return t.skip('Python is unavailable on this host');
  assert.equal(probe.status, 0);
  const params = repo(t);
  const {worktreePath: cwd} = await createReadOnlyDetachedWorktree(params);
  const {worktreeRootBase} = params;
  const tempDir = path.join(worktreeRootBase, 'tmp');
  const env = buildIsolatedWorkerEnv({engine: 'codex', tempDir, profilePath: worktreeRootBase, extraEnv});
  for (const name of ['worker', 'verify']) fs.writeFileSync(path.join(cwd, name + '.py'), 'value = 1\n');
  execFileSync(python, ['-m', 'py_compile', 'worker.py'], {cwd, env, windowsHide: true, stdio: 'inherit'});
  const command = shellCommand(python, '-m py_compile verify.py');
  const result = await runWorkerVerifyCommand({cfg, cwd, env, extraEnv, command});
  assert.equal(result.exitCode, 0, result.stderr);
  const files = fs.readdirSync(env.PYTHONPYCACHEPREFIX!, {recursive: true, encoding: 'utf8'});
  for (const name of ['worker', 'verify']) {
    assert.ok(files.some(file => path.basename(file).startsWith(name + '.') && file.endsWith('.pyc')), name);
  }
  assert.ok(!fs.readdirSync(cwd, {recursive: true, encoding: 'utf8'}).some(file => file.includes('__pycache__')));
  assert.equal(git(cwd, 'status', '--porcelain', '--untracked-files=all'), '?? verify.py\n?? worker.py');
});

test('both WSL job headers carry only filtered extras through stdin and use the same supervisor', async t => {
  const root = scratch(t);
  const input = {...engineInput(root, 'codex'), cwd: 'C:/repo', wslDistro: 'test'};
  const pool = {enabled: true, allowedWslDistros: [input.wslDistro]};
  fs.mkdirSync(input.profile.path);
  fs.writeFileSync(path.join(input.profile.path, 'auth.json'), 'fixture');
  const headers: Array<{extra_env: object; command?: string}> = [];
  const start = (file: string, args: string[], options: {env: NodeJS.ProcessEnv}) => {
    assert.equal(file, 'wsl.exe');
    assert.equal(options.env.BUILD_FLAVOR, undefined);
    assert.ok(!args.join(' ').includes(safe.BUILD_FLAVOR));
    assert.ok(args.join(' ').length < 32000, 'supervisor must fit a Windows command line');
    const encoded = /b64decode\('([^']+)'\)/.exec(args.at(-1)!)![1];
    const script = Buffer.from(encoded, 'base64').toString('utf8');
    assert.ok(script.includes(wslWorkerEnvScript));
    assert.match(script, /env = worker_env\(job, home, tmp, sqlite, user\)/);
    assert.doesNotMatch(script, /\r/);
    const child = fakeChild({code: 0});
    child.stdin!.once('data', chunk => headers.push(JSON.parse(chunk.toString())));
    return child;
  };
  assert.equal((await runWslWorker(input, pool, start)).exitCode, 0);
  assert.equal((await runWslVerify({...input, command: 'check'}, pool, start)).exitCode, 0);
  assert.equal(headers.length, 2);
  assert.equal(headers[0].command, undefined);
  assert.equal(headers[1].command, 'check');
  for (const header of headers) assert.deepEqual(header.extra_env, safe);
});

test('the Python supervisor independently filters input and requests a private cache for each job type', () => {
  const script = String.raw`
import json, os, sys
from unittest.mock import patch
${wslWorkerEnvScript}
extra, safe, rejected = json.load(sys.stdin)
for verify in (True, False):
    job = dict(extra_env=extra)
    if verify: job['command'] = 'check'
    # Check the Linux mkdir contract even on Windows, where mode 0700 changes the ACL.
    with patch('os.mkdir') as mkdir:
        env = worker_env(job, 'home', 'tmp', 'sqlite', 'user')
        mkdir.assert_called_once_with('tmp/pycache', 0o700)
    assert all(env.get(k) == v for k, v in safe.items())
    assert rejected not in env.values()
    assert 'BAD_TYPE' not in env and 'BAD_VALUE' not in env
    assert env['PYTHONDONTWRITEBYTECODE'] == '1'
    assert env['PYTHONPYCACHEPREFIX'] == 'tmp/pycache'
    assert env['HOME'] == 'home' and env['TMPDIR'] == env['TMP'] == env['TEMP'] == 'tmp'
    assert env['PATH'] == '/usr/local/bin:/usr/bin:/bin' and env['PYTHONUTF8'] == '1'
    assert env['GIT_TERMINAL_PROMPT'] == '0' and env['GCM_INTERACTIVE'] == 'never'
    if verify:
        assert 'CODEX_HOME' not in env and 'CODEX_SQLITE_HOME' not in env
    else:
        assert env['CODEX_HOME'] == 'home' and env['CODEX_SQLITE_HOME'] == 'sqlite'
print('checked both jobs')
`;
  const result = execFileSync(python, ['-I', '-c', script], {
    input: JSON.stringify([extraEnv, safe, rejected]), encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.trim(), 'checked both jobs');
});
