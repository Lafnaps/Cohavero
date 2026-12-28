import {assignWorkerEnv, runWslVerify, safeWorkerExtraEnv} from './worker-pool-wsl.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile, spawn, type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {applyNonInteractiveGitEnv, type Config} from './config.ts';
import {CHECKS_V1_ENV_VAR, CHECKS_V1_MAX_BYTES} from './checks-v1.ts';
import {guardPostExitPipeClose, killProcessTree} from './process-lifecycle.ts';
import type {WorkerVerifyResult} from './worker-pool-schema.ts';
import {redactWorkerSecrets} from './worker-pool-schema.ts';
import {isWithinStorageRoot, assertNoReparseInChain} from './storage-routing.ts';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const MAX_VERIFY_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 180_000;
// Git diff can refresh cached timestamps even with optional locks disabled.
const READ_ONLY_DIFF = ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', 'diff'];

export const killWorkerProcessTree = killProcessTree;

async function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<{stdout: string; stderr: string}> {
  const res = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8',
    env: applyNonInteractiveGitEnv({...process.env, LC_ALL: 'C', LANGUAGE: 'C'}),
  });
  return {stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '')};
}

export async function resolveGitRepoRoot(dir: string, {exec = runGit}: {exec?: typeof runGit} = {}): Promise<string> {
  let top: string;
  try {
    const {stdout} = await exec(dir, ['rev-parse', '--show-toplevel']);
    top = stdout.trim();
  } catch (error) {
    // Only a definitive negative permits implicit read-only jobs to use the original directory.
    const err = error as {code?: unknown; killed?: boolean; signal?: unknown; stderr?: string} | null;
    const diagnostic = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    if (err?.code === 128 && !err.killed && err.signal == null && (
      diagnostic === 'fatal: not a git repository (or any of the parent directories): .git' ||
      /^fatal: not a git repository \(or any parent up to mount point .+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/.test(diagnostic)
    )) {
      throw Object.assign(new Error('Directory is not a Git repository (required for workspace="worktree")'), {
        status: 400, code: 'WORKER_GIT_REPO_REQUIRED',
      });
    }
    throw gitDetectionFailed();
  }
  if (!top) throw gitDetectionFailed();
  try {
    return fs.realpathSync(top);
  } catch {
    throw gitDetectionFailed();
  }
}

function gitDetectionFailed() {
  return Object.assign(new Error('Could not determine the Git repository root'), {
    status: 503, code: 'WORKER_GIT_DETECTION_FAILED',
  });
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

export interface CreatedReadOnlyWorktree {
  repoRoot: string;
  worktreePath: string;
  baseSha: string;
}

export interface CreatedWorktree extends CreatedReadOnlyWorktree {
  branchName: string;
}

function requireCommitSha(sha: string): string {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/i.test(sha)) {
    throw Object.assign(new Error('Expected a full Git commit SHA'), {status: 400, code: 'WORKER_INVALID_BASE_REF'});
  }
  return sha.toLowerCase();
}

function prepareWorktreePath(worktreeRootBase: string, worktreePath: string): string {
  assertNoReparseInChain(worktreeRootBase);
  fs.mkdirSync(worktreeRootBase, {recursive: true});
  assertNoReparseInChain(worktreeRootBase);
  const resolvedBase = fs.realpathSync(worktreeRootBase);
  const resolvedTarget = path.resolve(worktreePath);
  if (!isWithinStorageRoot(resolvedBase, resolvedTarget) || !path.relative(resolvedBase, resolvedTarget)) {
    throw Object.assign(new Error('Worktree path escapes allowed worker scratch root'), {
      status: 400,
      code: 'WORKER_WORKTREE_ESCAPE',
    });
  }
  if (fs.lstatSync(resolvedTarget, {throwIfNoEntry: false})) {
    throw Object.assign(new Error(`Worktree path already exists: ${resolvedTarget}`), {
      status: 409,
      code: 'WORKER_WORKTREE_EXISTS',
    });
  }
  const parent = path.dirname(resolvedTarget);
  assertNoReparseInChain(parent);
  fs.mkdirSync(parent, {recursive: true});
  return resolvedTarget;
}

export async function createReadOnlyDetachedWorktree(params: {
  repoRoot: string;
  worktreeRootBase: string;
  worktreePath: string;
  baseSha: string;
}): Promise<CreatedReadOnlyWorktree> {
  const {repoRoot, worktreeRootBase, worktreePath} = params;
  const baseSha = requireCommitSha(params.baseSha);
  if (await resolveGitBaseCommit(repoRoot, baseSha) !== baseSha) {
    throw Object.assign(new Error('Expected a commit object'), {status: 400, code: 'WORKER_INVALID_BASE_REF'});
  }
  const resolvedTarget = prepareWorktreePath(worktreeRootBase, worktreePath);
  try {
    await runGit(repoRoot, ['worktree', 'add', '--detach', resolvedTarget, baseSha]);
    const {stdout} = await runGit(resolvedTarget, ['rev-parse', 'HEAD']);
    if (stdout.trim().toLowerCase() !== baseSha) {
      throw Object.assign(new Error('Detached worktree HEAD differs from the requested revision'), {
        status: 409, code: 'WORKER_WORKTREE_REVISION_MISMATCH',
      });
    }
    return {repoRoot, worktreePath: resolvedTarget, baseSha};
  } catch (error) {
    await cleanupPartialWorktree(repoRoot, resolvedTarget);
    throw error;
  }
}

async function cleanupPartialWorktree(repoRoot: string, worktreePath: string) {
  // A checkout hook can fail after registration. A failed -b does not prove branch ownership.
  await removeWorkerWorktree({repoRoot, worktreePath, branchName: null, deleteBranch: false});
  await pruneGitWorktrees(repoRoot);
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
  const resolvedTarget = prepareWorktreePath(worktreeRootBase, worktreePath);
  try {
    await runGit(repoRoot, ['worktree', 'add', '-b', branchName, resolvedTarget, baseSha]);
  } catch (error) {
    await cleanupPartialWorktree(repoRoot, resolvedTarget);
    throw error;
  }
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
    .filter(Boolean)
    .map(normalizeRelPath);
}

function parsePorcelainZPaths(raw: string) {
  const tokens = raw.split('\0');
  const out: string[] = [];
  const untracked: string[] = [];
  let dirty = false;
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    dirty = true;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) out.push(normalizeRelPath(filePath));
    if (status === '??' && filePath) untracked.push(filePath);
    // Renames/copies emit an extra NUL-terminated original path token immediately after
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const origPath = tokens[i + 1];
      if (origPath) {
        out.push(normalizeRelPath(origPath));
        i++;
      }
    }
  }
  return {paths: out, untracked, dirty};
}

function worktreePathspec(verifiedLinks: readonly string[] = []) {
  return ['--', '.', ...verifiedLinks.map(name => `:(exclude,top,literal)${name}`)];
}

async function readWorktreeStatus(worktreePath: string, verifiedLinks?: readonly string[]) {
  const {stdout} = await runGit(worktreePath, [
    '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', ...worktreePathspec(verifiedLinks),
  ]);
  return parsePorcelainZPaths(stdout);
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

async function workingTreeDiffNames(worktreePath: string, baseSha: string): Promise<string> {
  // With index refresh disabled, --name-only can report timestamp-only changes.
  // --exit-code asks Git to check content and returns 1 for a real difference.
  try {
    const {stdout} = await runGit(worktreePath, [...READ_ONLY_DIFF, '--no-renames', '--name-only', '-z', '--exit-code', baseSha, '--']);
    return stdout;
  } catch (error) {
    const {code, stdout} = error as {code?: number; stdout?: string};
    if (code === 1 && stdout?.endsWith('\0')) return stdout;
    throw error;
  }
}

async function readWorktreeState(worktreePath: string, baseSha: string, verifiedLinks?: readonly string[]) {
  const [porcelain, diffTreeRes, diffCachedRes, headRes] = await Promise.all([
    // Git on Windows can descend into junctions even with a directory-only
    // ignore rule. Limit untracked discovery, but keep every diff unrestricted.
    readWorktreeStatus(worktreePath, verifiedLinks),
    workingTreeDiffNames(worktreePath, baseSha),
    runGit(worktreePath, [...READ_ONLY_DIFF, '--cached', '--no-renames', '--name-only', '-z', baseSha, '--']),
    runGit(worktreePath, ['rev-parse', 'HEAD']),
  ]);

  const headSha = headRes.stdout.trim().toLowerCase();
  const committedDiffRes =
    headSha && headSha !== baseSha
      ? await runGit(worktreePath, [...READ_ONLY_DIFF, '--no-renames', '--name-only', '-z', `${baseSha}..${headSha}`, '--'])
      : {stdout: ''};

  const allChanged = Array.from(
    new Set([
      ...porcelain.paths,
      ...parseNulSeparatedPaths(diffTreeRes),
      ...parseNulSeparatedPaths(diffCachedRes.stdout),
      ...parseNulSeparatedPaths(committedDiffRes.stdout),
    ]),
  ).sort();
  return {headSha, allChanged, dirtyWorkingTree: porcelain.dirty};
}

export interface ReadOnlyWorktreeIntegrity {
  expectedSha: string;
  actualSha: string;
  shaMatches: boolean;
  mutatedFiles: string[];
  ok: boolean;
}

export async function verifyReadOnlyWorktreeIntegrity(params: {
  worktreePath: string;
  expectedSha: string;
  verifiedLinks?: readonly string[];
}): Promise<ReadOnlyWorktreeIntegrity> {
  const expectedSha = requireCommitSha(params.expectedSha);
  const {headSha: actualSha, allChanged: mutatedFiles} =
    await readWorktreeState(params.worktreePath, expectedSha, params.verifiedLinks);
  const shaMatches = actualSha === expectedSha;
  return {expectedSha, actualSha, shaMatches, mutatedFiles, ok: shaMatches && mutatedFiles.length === 0};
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
  const {headSha, allChanged, dirtyWorkingTree} = await readWorktreeState(worktreePath, baseSha, params.verifiedLinks);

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
    dirtyWorkingTree,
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

export interface HostWhitespaceCheckResult {
  ok: boolean;
  output: string;
  durationMs: number;
}

const MAX_WHITESPACE_OUTPUT_BYTES = 16 * 1024;
const MAX_UNTRACKED_TEXT_BYTES = 64 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;

async function checkUntrackedWhitespace(root: string, rel: string, remainingBytes: number): Promise<string> {
  const file = path.resolve(root, rel);
  if (!isWithinStorageRoot(root, file)) throw new Error('Untracked path escapes worktree');
  assertNoReparseInChain(path.dirname(file));
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile()) return '';

  let output = '';
  let crlf: boolean | undefined;
  let mixed = false;
  let n = 1;
  function report(message: string) {
    if (remainingBytes <= 0) return;
    const diagnostic = `${rel}:${n}: ${message}.\n`;
    output += diagnostic;
    remainingBytes -= Buffer.byteLength(diagnostic);
  }

  function checkLine(raw: string, terminated: boolean) {
    const hasCR = terminated && raw.endsWith('\r');
    const line = hasCR ? raw.slice(0, -1) : raw;
    if (/[ \t]\r?$/.test(line)) report('trailing whitespace');
    if (/^(?:<{7}|={7}|>{7})(?: |$)/.test(line)) report('leftover conflict marker');
    if (!terminated) return;
    if (crlf !== undefined && crlf !== hasCR && !mixed) {
      report('mixed CRLF/LF line endings');
      mixed = true;
    }
    crlf = hasCR;
    n++;
  }

  let pending = '';
  let bytes = 0;
  const stream = fs.createReadStream(file, {highWaterMark: 64 * 1024});
  for await (const chunk of stream) {
    if (bytes < BINARY_PROBE_BYTES && chunk.subarray(0, BINARY_PROBE_BYTES - bytes).includes(0)) return '';
    bytes += chunk.length;
    if (bytes >= BINARY_PROBE_BYTES && (stat.size > MAX_UNTRACKED_TEXT_BYTES || bytes > MAX_UNTRACKED_TEXT_BYTES)) {
      return `${rel}: file exceeds whitespace inspection size limit.\n`;
    }
    // All checks are ASCII. A one-byte mapping keeps split UTF-8 sequences opaque.
    const text = pending + chunk.toString('latin1');
    let start = 0;
    while (remainingBytes > 0) {
      const lf = text.indexOf('\n', start);
      if (lf < 0) break;
      checkLine(text.slice(start, lf), true);
      start = lf + 1;
    }
    if (remainingBytes <= 0 && bytes >= BINARY_PROBE_BYTES) return output;
    // Only the marker and its delimiter, and whitespace before a possible CR, can matter.
    pending = text.slice(start);
    if (pending.length > 11) pending = pending.slice(0, 8) + pending.slice(-3);
  }
  if (pending && remainingBytes > 0) checkLine(pending, false);
  return output;
}

function gitDiagnostic(error: unknown): string {
  const {stdout, stderr} = error as {stdout?: string; stderr?: string};
  return [stdout, stderr].filter(Boolean).join('\n') || String(error);
}

// Windows owns the worktree's .git pointer, even for jobs running in WSL.
export async function runHostWhitespaceCheck(params: {
  worktreePath: string;
  baseSha: string;
  verifiedLinks?: readonly string[];
}): Promise<HostWhitespaceCheckResult> {
  const started = Date.now();
  const {worktreePath, verifiedLinks} = params;
  const baseSha = requireCommitSha(params.baseSha);
  let output = '';
  let ok = true;
  try {
    await runGit(worktreePath, [...READ_ONLY_DIFF, '--check', baseSha, ...worktreePathspec(verifiedLinks)]);
  } catch (error) {
    ok = false;
    output = gitDiagnostic(error) + '\n';
  }
  try {
    const {untracked} = await readWorktreeStatus(worktreePath, verifiedLinks);
    let remainingBytes = MAX_WHITESPACE_OUTPUT_BYTES - Buffer.byteLength(output);
    for (const rel of untracked) {
      if (remainingBytes <= 0) break;
      const issues = await checkUntrackedWhitespace(worktreePath, rel, remainingBytes);
      if (issues) {
        ok = false;
        output += issues;
        remainingBytes -= Buffer.byteLength(issues);
      }
    }
  } catch (error) {
    ok = false;
    output += gitDiagnostic(error);
  }
  const bytes = Buffer.from(redactWorkerSecrets(output.trimEnd()));
  // Avoid splitting a multibyte character at the byte limit.
  output = new TextDecoder().decode(bytes.subarray(0, MAX_WHITESPACE_OUTPUT_BYTES), {stream: true});
  return {ok, output, durationMs: Date.now() - started};
}

// Callers using buildIsolatedWorkerEnv already own their cache. Standalone
// verification gets a private temporary directory for the life of the command.
function prepareVerifyPycache(cwd: string, env: NodeJS.ProcessEnv) {
  const root = fs.realpathSync(cwd);
  const configured = env.PYTHONPYCACHEPREFIX ?? (process.platform === 'win32'
    ? Object.entries(env).find(([key]) => key.toUpperCase() === 'PYTHONPYCACHEPREFIX')?.[1] : undefined);
  if (configured && path.isAbsolute(configured) &&
      !isWithinStorageRoot(cwd, configured) && !isWithinStorageRoot(root, configured)) {
    if (!fs.existsSync(configured)) assertNoReparseInChain(configured);
    fs.mkdirSync(configured, {recursive: true});
    if (!isWithinStorageRoot(root, fs.realpathSync(configured))) return {dir: configured, temporary: false};
  }
  return {dir: temporaryVerifyDirectory(cwd, env, 'worker-verify-pycache-'), temporary: true};
}

function temporaryVerifyDirectory(cwd: string, env: NodeJS.ProcessEnv, prefix: string) {
  const root = fs.realpathSync(cwd);
  for (const dir of [env.TMPDIR, env.TEMP, env.TMP, os.tmpdir()]) {
    if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) continue;
    const base = fs.realpathSync(dir);
    if (!isWithinStorageRoot(cwd, base) && !isWithinStorageRoot(root, base)) {
      return fs.mkdtempSync(path.join(base, prefix));
    }
  }
  throw new Error('Verification requires a temporary directory outside the worktree');
}

export interface WorkerVerifyExecutionResult extends WorkerVerifyResult {
  checksReportRaw?: string | null;
  checksReportReadError?: string | null;
}

function prepareReportPath(cwd: string, file: string) {
  if (!path.isAbsolute(file) || isWithinStorageRoot(cwd, file) || isWithinStorageRoot(fs.realpathSync(cwd), file)) {
    throw new Error('Verification report path must be absolute and outside the worktree');
  }
  const reportPath = path.resolve(file);
  const parent = path.dirname(reportPath);
  assertNoReparseInChain(parent);
  fs.mkdirSync(parent, {recursive: true});
  assertNoReparseInChain(reportPath);
  return reportPath;
}

// Standalone callers need the original UTF-8 payload to bind it to a revision later.
function readStandaloneReport(file: string) {
  const tooLarge = {checksReportReadError: 'Report exceeds the byte limit'};
  try {
    assertNoReparseInChain(path.dirname(file));
    const info = fs.lstatSync(file, {bigint: true});
    if (!info.isFile() || info.nlink !== 1n) {
      return {checksReportReadError: 'Expected a regular report file without hard links'};
    }
    if (info.size > CHECKS_V1_MAX_BYTES) return tooLarge;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd, {bigint: true});
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== info.dev || opened.ino !== info.ino) {
        return {checksReportReadError: 'Unsafe report file'};
      }
      const bytes = Buffer.allocUnsafe(CHECKS_V1_MAX_BYTES + 1);
      let total = 0;
      while (total < bytes.length) {
        const n = fs.readSync(fd, bytes, total, bytes.length - total, null);
        if (!n) break;
        total += n;
      }
      if (total > CHECKS_V1_MAX_BYTES) return tooLarge;
      if (BigInt(total) !== opened.size) return {checksReportReadError: 'Report size changed while reading'};
      try {
        return {checksReportRaw: new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes.subarray(0, total))};
      } catch {
        return {checksReportReadError: 'Invalid report JSON'};
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : {checksReportReadError: 'Cannot read report file'};
  }
}

/**
 * Executes an optional per-worker `verifyCommand` inside the isolated worktree with strict
 * timeout, sanitized env, AbortSignal cancellation, and full process-tree kill.
 */
export async function runWorkerVerifyCommand(params: {
  cfg: Pick<Config, 'powershell' | 'workerPool'>;
  workerId?: string;
  wslDistro?: string;
  reportPath?: string;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onChild?: (child: ChildProcess | null) => void;
}): Promise<WorkerVerifyExecutionResult> {
  const started = Date.now();
  const timeoutMs = Math.max(5_000, params.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);

  const normalizedVerifyEnv = {...params.env};
  assignWorkerEnv(normalizedVerifyEnv, safeWorkerExtraEnv(params.extraEnv));
  applyNonInteractiveGitEnv(normalizedVerifyEnv, {preserveExisting: true});
  if (params.wslDistro) {
    return runWslVerify({
      workerId: params.workerId ?? '', wslDistro: params.wslDistro, command: params.command, cwd: params.cwd,
      extraEnv: params.extraEnv,
      timeoutMs, signal: params.signal ?? new AbortController().signal, onChild: params.onChild ?? (() => {}),
      gitEnv: {
        GIT_TERMINAL_PROMPT: normalizedVerifyEnv.GIT_TERMINAL_PROMPT,
        GCM_INTERACTIVE: normalizedVerifyEnv.GCM_INTERACTIVE,
      },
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

  const callerReport = params.reportPath === undefined ? undefined : prepareReportPath(params.cwd, params.reportPath);
  const cache = prepareVerifyPycache(params.cwd, normalizedVerifyEnv);
  let reportDir: string | undefined;
  return await new Promise<WorkerVerifyExecutionResult>((resolve, reject) => {
    let reportFile = callerReport;
    if (!reportFile) {
      reportDir = temporaryVerifyDirectory(params.cwd, normalizedVerifyEnv, 'worker-verify-report-');
      reportFile = path.join(reportDir, 'metrics.json');
    }
    assignWorkerEnv(normalizedVerifyEnv, {
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONPYCACHEPREFIX: cache.dir,
      [CHECKS_V1_ENV_VAR]: reportFile,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(bin, args, {
      cwd: params.cwd,
      env: normalizedVerifyEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    params.onChild?.(child);

    const finish = (exitCode: number | null, exitSignal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pipeGuard.dispose();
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
        ...(reportDir ? readStandaloneReport(reportFile) : {}),
      });
    };

    const pipeGuard = guardPostExitPipeClose(child, {
      graceMs: 500,
      onForcedClose: (code, sig) => finish(code, sig),
      onUnconfirmedExit: () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        // Keep child ownership registered until the process eventually exits.
        child.once('exit', () => params.onChild?.(null));
        reject(
          Object.assign(new Error('Verification process termination could not be confirmed'), {
            code: 'VERIFY_TERMINATION_UNCONFIRMED',
            processStillAlive: true,
          }),
        );
      },
    });

    const onAbort = () => {
      aborted = true;
      pipeGuard.onTeardown(killWorkerProcessTree(child));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      pipeGuard.onTeardown(killWorkerProcessTree(child));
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
      const isSpawnFailure = typeof child.pid !== 'number' || child.pid <= 0;
      if (isSpawnFailure || child.exitCode !== null || child.signalCode !== null) {
        finish(null, null);
      } else {
        pipeGuard.onTeardown(killWorkerProcessTree(child));
      }
    });
    child.on('close', (code, sig) => {
      finish(code, sig);
    });
  }).finally(() => {
    if (reportDir) fs.rmSync(reportDir, {recursive: true, force: true});
    if (cache.temporary) fs.rmSync(cache.dir, {recursive: true, force: true});
  });
}
