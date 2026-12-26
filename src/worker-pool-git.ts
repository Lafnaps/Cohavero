import {runWslVerify} from './worker-pool-wsl.ts';
import fs from 'node:fs';
import path from 'node:path';
import {execFile, spawn, type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import type {Config} from './config.ts';
import type {WorkerVerifyResult} from './worker-pool-schema.ts';
import {redactWorkerSecrets} from './worker-pool-schema.ts';
import {isWithinStorageRoot, assertNoReparseInChain} from './storage-routing.ts';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const MAX_VERIFY_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 180_000;

const teardowns = new WeakMap<ChildProcess, Promise<void>>();

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      child.off('error', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once('exit', done);
    child.once('error', done);
    if (child.exitCode !== null || child.signalCode !== null) done();
  });
}

async function terminateWorker(child: ChildProcess, pid: number): Promise<void> {
  if (process.platform === 'win32') {
    // taskkill needs the root PID alive to discover its descendants.
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      await waitForExit(killer, 5000);
      if (killer.exitCode === null && killer.signalCode === null) killer.kill('SIGKILL');
    } catch {}
  } else {
    try { child.kill('SIGTERM'); } catch {}
    await waitForExit(child, 1200);
  }
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch {}
  }
}

export function killWorkerProcessTree(child: ChildProcess | null | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  if (!child.pid) {
    try { child.kill('SIGTERM'); } catch {}
    return Promise.resolve();
  }
  // Both the abort listener and the pool may request teardown for the same child.
  const pending = teardowns.get(child);
  if (pending) return pending;
  const teardown = terminateWorker(child, child.pid);
  teardowns.set(child, teardown);
  return teardown;
}

async function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<{stdout: string; stderr: string}> {
  const res = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
  });
  return {stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '')};
}

export async function resolveGitRepoRoot(dir: string): Promise<string> {
  try {
    const {stdout} = await runGit(dir, ['rev-parse', '--show-toplevel']);
    const top = stdout.trim();
    if (!top) throw new Error('empty');
    return fs.realpathSync(top);
  } catch {
    throw Object.assign(
      new Error(`Directory is not a Git repository (required for workspace="worktree"): ${dir}`),
      {status: 400, code: 'WORKER_GIT_REPO_REQUIRED'},
    );
  }
}

export async function resolveGitBaseCommit(repoDir: string, baseRef: string): Promise<string> {
  try {
    const {stdout} = await runGit(repoDir, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
    const sha = stdout.trim();
    if (!/^[a-f0-9]{40}$/i.test(sha)) {
      throw new Error('non-commit');
    }
    return sha.toLowerCase();
  } catch {
    throw Object.assign(
      new Error(`Could not resolve git baseRef "${baseRef}" to a valid commit in ${repoDir}`),
      {status: 400, code: 'WORKER_INVALID_BASE_REF'},
    );
  }
}

export interface CreatedWorktree {
  repoRoot: string;
  worktreePath: string;
  branchName: string;
  baseSha: string;
}

export async function createWorkerWorktree(params: {
  repoRoot: string;
  worktreeRootBase: string;
  worktreePath: string;
  branchName: string;
  baseSha: string;
}): Promise<CreatedWorktree> {
  const {repoRoot, worktreeRootBase, worktreePath, branchName, baseSha} = params;
  if (!/^worker\/[A-Za-z0-9._-]+$/.test(branchName)) {
    throw Object.assign(new Error(`Invalid worker branch name: ${branchName}`), {
      status: 400,
      code: 'WORKER_INVALID_BRANCH',
    });
  }
  fs.mkdirSync(worktreeRootBase, {recursive: true});
  assertNoReparseInChain(worktreeRootBase);
  const resolvedBase = fs.realpathSync(worktreeRootBase);
  const resolvedTarget = path.resolve(worktreePath);
  if (!isWithinStorageRoot(resolvedBase, resolvedTarget) || resolvedTarget === resolvedBase) {
    throw Object.assign(new Error('Worktree path escapes allowed worker scratch root'), {
      status: 400,
      code: 'WORKER_WORKTREE_ESCAPE',
    });
  }
  if (fs.existsSync(resolvedTarget)) {
    throw Object.assign(new Error(`Worktree path already exists: ${resolvedTarget}`), {
      status: 409,
      code: 'WORKER_WORKTREE_EXISTS',
    });
  }
  fs.mkdirSync(path.dirname(resolvedTarget), {recursive: true});
  await runGit(repoRoot, ['worktree', 'add', '-b', branchName, resolvedTarget, baseSha]);
  return {
    repoRoot,
    worktreePath: resolvedTarget,
    branchName,
    baseSha,
  };
}

export async function pruneGitWorktrees(repoRoot: string): Promise<void> {
  try {
    await runGit(repoRoot, ['worktree', 'prune']);
  } catch {}
}

export interface RemoveWorkerWorktreeResult {
  branchDeleted: boolean;
  branchMismatch?: {
    branchName: string;
    currentSha: string;
  };
}

export async function removeWorkerWorktree(params: {
  repoRoot: string;
  worktreePath: string | null;
  branchName: string | null;
  deleteBranch: boolean;
  expectedBranchShas?: readonly string[];
}): Promise<RemoveWorkerWorktreeResult> {
  const {repoRoot, worktreePath, branchName, deleteBranch, expectedBranchShas} = params;
  if (worktreePath) {
    try {
      await runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
    } catch {
      try {
        if (fs.existsSync(worktreePath)) {
          fs.rmSync(worktreePath, {recursive: true, force: true});
        }
      } catch {}
      try {
        await runGit(repoRoot, ['worktree', 'prune']);
      } catch {}
    }
  }
  if (deleteBranch && branchName && /^worker\/[A-Za-z0-9._-]+$/.test(branchName)) {
    try {
      // Fail closed if expectedBranchShas is explicitly provided as empty (no verified SHA ownership)
      if (expectedBranchShas !== undefined) {
        if (expectedBranchShas.length === 0) {
          return {branchDeleted: false};
        }
        const refRes = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${branchName}`]);
        const currentSha = refRes.stdout.trim().toLowerCase();
        if (!expectedBranchShas.some((s) => s.toLowerCase() === currentSha)) {
          return {branchDeleted: false, branchMismatch: {branchName, currentSha}};
        }
      }
      await runGit(repoRoot, ['branch', '-D', branchName]);
      return {branchDeleted: true};
    } catch {
      return {branchDeleted: false};
    }
  }
  return {branchDeleted: false};
}

function normalizeRelPath(p: string): string {
  return p.replaceAll('\\', '/').replace(/^\.\//, '');
}

function globPatternToRegex(pattern: string): RegExp {
  const norm = normalizeRelPath(pattern);
  const isDirPrefix = norm.endsWith('/');
  const clean = isDirPrefix ? norm.slice(0, -1) : norm;

  // Escape regex metacharacters except * and ?
  let regexStr = '^';
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i++;
      continue;
    }
    regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i++;
  }

  if (isDirPrefix) {
    regexStr += '/.*$';
  } else if (!clean.includes('*') && !clean.includes('?')) {
    // Plain path matches exact file OR directory subtree (e.g. "src/foo" matches "src/foo" and "src/foo/bar.ts")
    regexStr += '(?:/.*)?$';
  } else {
    regexStr += '$';
  }

  return new RegExp(regexStr, process.platform === 'win32' ? 'i' : '');
}

export function matchesAllowedPaths(relPath: string, allowedPaths: readonly string[]): boolean {
  if (!allowedPaths || allowedPaths.length === 0) return true;
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.startsWith('/') || norm.split('/').some((seg) => seg === '..')) return false;
  for (const pattern of allowedPaths) {
    if (globPatternToRegex(pattern).test(norm)) return true;
  }
  return false;
}

function parseNulSeparatedPaths(raw: string): string[] {
  if (!raw) return [];
  return raw
    .split('\0')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(normalizeRelPath);
}

function parsePorcelainZPaths(raw: string): {paths: string[]; dirty: boolean} {
  if (!raw) return {paths: [], dirty: false};
  const tokens = raw.split('\0');
  const out: string[] = [];
  let dirty = false;
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    dirty = true;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) out.push(normalizeRelPath(filePath));
    // Renames/copies emit an extra NUL-terminated original path token immediately after
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const origPath = tokens[i + 1];
      if (origPath) {
        out.push(normalizeRelPath(origPath));
        i++;
      }
    }
  }
  return {paths: out, dirty};
}

function detectSymlinkEscapes(worktreePath: string, relPaths: readonly string[]): string[] {
  const escapes: string[] = [];
  let realWorktree: string;
  try {
    realWorktree = fs.realpathSync(worktreePath);
  } catch {
    return escapes;
  }
  for (const rel of relPaths) {
    const full = path.resolve(worktreePath, rel);
    if (!isWithinStorageRoot(realWorktree, full)) {
      escapes.push(rel);
      continue;
    }
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        try {
          const targetReal = fs.realpathSync(full);
          if (!isWithinStorageRoot(realWorktree, targetReal)) {
            escapes.push(rel);
          }
        } catch {
          // Broken symlink in worker output is rejected fail-closed
          escapes.push(rel);
        }
      }
    } catch {
      // Deleted file has no lstat entry; that is fine
    }
  }
  return escapes;
}

export interface WorktreeInspectionResult {
  changedFiles: string[];
  scopeViolations: string[];
  dirtyWorkingTree: boolean;
  headSha: string;
  diffStat: string;
}

/**
 * Inspects EVERY file modified, added, deleted, renamed, or left untracked inside a worker
 * git worktree relative to `baseSha` (checking both `git status --porcelain=v1 -z` and
 * `git diff --name-only -z <baseSha>`), plus symlink escapes outside the worktree.
 */
export async function inspectWorktreeChanges(params: {
  worktreePath: string;
  baseSha: string;
  allowedPaths: readonly string[];
  verifiedLinks?: readonly string[];
}): Promise<WorktreeInspectionResult> {
  const {worktreePath, baseSha, allowedPaths} = params;
  const [statusRes, diffTreeRes, diffCachedRes, headRes] = await Promise.all([
    // Git on Windows can descend into junctions even with a directory-only
    // ignore rule. Limit untracked discovery, but keep every diff unrestricted.
    runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.',
      ...(params.verifiedLinks ?? []).map(name => `:(exclude,top,literal)${name}`)]),
    runGit(worktreePath, ['diff', '--name-only', '-z', baseSha]),
    runGit(worktreePath, ['diff', '--cached', '--name-only', '-z', baseSha]),
    runGit(worktreePath, ['rev-parse', 'HEAD']),
  ]);

  const headSha = headRes.stdout.trim().toLowerCase();
  const committedDiffRes =
    headSha && headSha !== baseSha
      ? await runGit(worktreePath, ['diff', '--name-only', '-z', `${baseSha}..HEAD`])
      : {stdout: ''};

  const porcelain = parsePorcelainZPaths(statusRes.stdout);
  const allChanged = Array.from(
    new Set([
      ...porcelain.paths,
      ...parseNulSeparatedPaths(diffTreeRes.stdout),
      ...parseNulSeparatedPaths(diffCachedRes.stdout),
      ...parseNulSeparatedPaths(committedDiffRes.stdout),
    ]),
  ).sort();

  const violations = new Set<string>();
  for (const linked of params.verifiedLinks ?? []) {
    const key = process.platform === 'win32' ? linked.toLowerCase() : linked;
    if (allChanged.some(rel => {
      const file = process.platform === 'win32' ? rel.toLowerCase() : rel;
      return file === key || file.startsWith(key + '/');
    })) violations.add(linked);
  }
  for (const rel of allChanged) {
    if (!matchesAllowedPaths(rel, allowedPaths)) {
      violations.add(rel);
    }
  }
  for (const escaped of detectSymlinkEscapes(worktreePath, allChanged)) {
    violations.add(`${escaped} (symlink escape)`);
  }

  let diffStat = '';
  try {
    const statRes = await runGit(worktreePath, ['diff', '--stat', baseSha]);
    diffStat = statRes.stdout.trim();
    if (!diffStat && headSha && headSha !== baseSha) {
      const committedStat = await runGit(worktreePath, ['diff', '--stat', `${baseSha}..HEAD`]);
      diffStat = committedStat.stdout.trim();
    }
  } catch {}
  if (!diffStat && allChanged.length > 0) {
    diffStat = `${allChanged.length} file(s) changed: ${allChanged.slice(0, 12).join(', ')}`;
  }

  return {
    changedFiles: allChanged,
    scopeViolations: Array.from(violations).sort(),
    dirtyWorkingTree: porcelain.dirty,
    headSha,
    diffStat: diffStat.slice(0, 4000),
  };
}

/**
 * Commits verified in-scope uncommitted changes on the worker branch so the branch remains
 * self-contained and mergeable after the temporary worktree directory is cleaned up.
 */
export async function commitVerifiedWorktreeChanges(params: {
  worktreePath: string;
  label: string;
  goal: string;
  baseSha: string;
}): Promise<{commitSha: string; diffStat: string}> {
  const {worktreePath, label, goal, baseSha} = params;
  const statusRes = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (statusRes.stdout.length > 0) {
    await runGit(worktreePath, ['add', '-A']);
    const shortGoal = goal.replace(/\s+/g, ' ').trim().slice(0, 80);
    const message = `worker(${label}): ${shortGoal}`;
    await runGit(worktreePath, [
      '-c',
      'user.name=Cohavero Worker',
      '-c',
      'user.email=worker@users.noreply.example.com',
      'commit',
      '-m',
      message,
    ]);
  }
  const headRes = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  const commitSha = headRes.stdout.trim().toLowerCase();
  let diffStat = '';
  if (commitSha && commitSha !== baseSha) {
    const statRes = await runGit(worktreePath, ['diff', '--stat', `${baseSha}..${commitSha}`]);
    diffStat = statRes.stdout.trim().slice(0, 4000);
  }
  return {commitSha, diffStat};
}

function appendBounded(current: string, chunk: string, limit: number): string {
  if (current.length >= limit) return current;
  return current + chunk.slice(0, limit - current.length);
}

/**
 * Executes an optional per-worker `verifyCommand` inside the isolated worktree with strict
 * timeout, sanitized env, AbortSignal cancellation, and full process-tree kill.
 */
export async function runWorkerVerifyCommand(params: {
  cfg: Pick<Config, 'powershell' | 'workerPool'>;
  workerId?: string;
  wslDistro?: string;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChild?: (child: ChildProcess | null) => void;
}): Promise<WorkerVerifyResult> {
  const started = Date.now();
  const timeoutMs = Math.max(5_000, params.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);

  if (params.wslDistro) {
    return runWslVerify({
      workerId: params.workerId ?? '', wslDistro: params.wslDistro, command: params.command, cwd: params.cwd,
      timeoutMs, signal: params.signal ?? new AbortController().signal, onChild: params.onChild ?? (() => {}),
    }, params.cfg.workerPool);
  }

  if (params.signal?.aborted) {
    return {
      command: params.command,
      exitCode: null,
      exitSignal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: '',
      stderr: '',
    };
  }

  const bin = process.platform === 'win32' ? params.cfg.powershell || 'pwsh' : '/bin/sh';
  const args =
    process.platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', params.command]
      : ['-c', params.command];

  return await new Promise<WorkerVerifyResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(bin, args, {
      cwd: params.cwd,
      env: params.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    params.onChild?.(child);

    const finish = (exitCode: number | null, exitSignal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      params.onChild?.(null);
      resolve({
        command: params.command,
        exitCode,
        exitSignal,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
        stdout: redactWorkerSecrets(stdout),
        stderr: redactWorkerSecrets(stderr),
      });
    };

    const onAbort = () => {
      aborted = true;
      killWorkerProcessTree(child);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killWorkerProcessTree(child);
    }, timeoutMs);
    timer.unref?.();

    params.signal?.addEventListener('abort', onAbort, {once: true});

    child.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk.toString('utf8'), MAX_VERIFY_OUTPUT_BYTES);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk.toString('utf8'), MAX_VERIFY_OUTPUT_BYTES);
    });
    child.on('error', (err) => {
      stderr = appendBounded(stderr, `\n${String(err?.message || err)}`, MAX_VERIFY_OUTPUT_BYTES);
      finish(null, null);
    });
    child.on('close', (code, sig) => {
      finish(code, sig);
    });
  });
}
