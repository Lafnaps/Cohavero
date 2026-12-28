import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {applyNonInteractiveGitEnv} from './config.ts';
import {assertNoReparseInChain} from './storage-routing.ts';
import {parseWorktreeLinkDirs} from './worker-pool-schema.ts';

const git = promisify(execFile);
const filename = 'worktree-links.json';
type Link = {relPath: string; targetRealPath: string};
type Manifest = {version: 1; worktreePath: string; links: Link[]};
export type WorktreeLinks = Manifest & {scratchRoot: string};

function samePath(a: string, b: string) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function sourcePath(repo: string, name: string) {
  const src = path.join(repo, name);
  assertNoReparseInChain(src);
  const st = fs.lstatSync(src);
  const real = fs.realpathSync.native(src);
  if (!st.isDirectory() || st.isSymbolicLink() || !samePath(path.join(fs.realpathSync.native(repo), name), real)) {
    throw Error('Expected a real dependency directory directly inside the repository');
  }
  return real;
}

function readManifest(scratchRoot: string): WorktreeLinks | undefined {
  const file = path.join(scratchRoot, filename);
  assertNoReparseInChain(file);
  const st = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1 || st.size > 64 * 1024) throw Error('Unsafe worktree link manifest');
  const data: Manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Recovery never follows a persisted absolute path outside this worker's own checkout.
  const worktreePath = path.join(scratchRoot, 'wt');
  if (data.version !== 1 || data.worktreePath !== worktreePath || !Array.isArray(data.links))
    throw Error('Invalid worktree link manifest');
  parseWorktreeLinkDirs(data.links.map(link => link.relPath));
  return {version: 1, worktreePath, links: data.links, scratchRoot};
}

// The age check may inspect these entries with lstat, but must never walk through them.
export function recoverableWorktreeLinks(scratchRoot: string): ReadonlySet<string> | undefined {
  const plan = readManifest(scratchRoot);
  if (!plan) return;
  return new Set(plan.links.map(link => path.join(plan.worktreePath, link.relPath)));
}

export async function attachWorktreeIgnoredDirLinks(params: {
  repoRoot: string; worktreePath: string; scratchRoot: string; dirs: string[];
}): Promise<WorktreeLinks> {
  const {repoRoot, worktreePath, scratchRoot} = params;
  if (worktreePath !== path.join(scratchRoot, 'wt') || !path.isAbsolute(scratchRoot))
    throw Error('Unexpected checkout location in worker scratch');
  assertNoReparseInChain(worktreePath);
  const links: Link[] = [];
  const opts = {
    cwd: repoRoot,
    timeout: 30_000,
    windowsHide: true,
    env: applyNonInteractiveGitEnv({...process.env}),
  };
  for (const dir of parseWorktreeLinkDirs(params.dirs)) {
    const targetRealPath = sourcePath(repoRoot, dir);
    const [ignored, tracked] = await Promise.all([
      git('git', ['check-ignore', '-q', '--', dir], opts).then(() => true, () => false),
      git('git', ['ls-files', '-z', '--', dir], opts),
    ]);
    if (!ignored || tracked.stdout.length) throw Error('Worktree dependencies must be ignored and untracked');
    if (fs.lstatSync(path.join(worktreePath, dir), {throwIfNoEntry: false})) throw Error('Worktree link path is occupied');
    links.push({relPath: dir, targetRealPath});
  }

  // Write the recovery plan before the first link, even if the host exits mid-attach.
  const manifest: Manifest = {version: 1, worktreePath, links};
  const file = path.join(scratchRoot, filename);
  const temp = file + '.' + randomUUID();
  assertNoReparseInChain(worktreePath);
  if (fs.lstatSync(file, {throwIfNoEntry: false})) throw Error('Unresolved worker links');
  fs.writeFileSync(temp, JSON.stringify(manifest), {flag: 'wx', mode: 0o600});
  try { fs.renameSync(temp, file); } finally { fs.rmSync(temp, {force: true}); }
  const created: Link[] = [];
  try {
    for (const link of links) {
      if (!samePath(sourcePath(repoRoot, link.relPath), link.targetRealPath)) throw Error('Dependency moved');
      fs.symlinkSync(link.targetRealPath, path.join(worktreePath, link.relPath), process.platform === 'win32' ? 'junction' : 'dir');
      created.push(link);
    }
    return {...manifest, scratchRoot};
  } catch (error) {
    detachWorktreeIgnoredDirLinks({...manifest, links: created, scratchRoot});
    throw error;
  }
}

export function verifyWorktreeIgnoredDirLinks(attached: WorktreeLinks) {
  const tampered: string[] = [];
  for (const {relPath, targetRealPath} of attached.links) {
    try {
      assertNoReparseInChain(attached.worktreePath);
      assertNoReparseInChain(targetRealPath);
      const entry = path.join(attached.worktreePath, relPath);
      if (fs.lstatSync(entry).isSymbolicLink() && samePath(fs.realpathSync.native(entry), targetRealPath)
          && fs.lstatSync(targetRealPath).isDirectory()) continue;
    } catch { /* Missing and unreadable links also fail verification. */ }
    tampered.push(relPath);
  }
  return tampered.length ? {ok: false as const, tampered} : {ok: true as const};
}

export function detachWorktreeIgnoredDirLinks(source: WorktreeLinks | string): void {
  const attached = typeof source === 'string' ? readManifest(source) : source;
  if (!attached) return;
  assertNoReparseInChain(attached.worktreePath);
  for (const {relPath} of attached.links) {
    const entry = path.join(attached.worktreePath, relPath);
    if (!fs.lstatSync(entry, {throwIfNoEntry: false})?.isSymbolicLink()) continue;
    // Never walk a link or delete its target, including a replacement link.
    if (process.platform === 'win32') {
      try { fs.rmdirSync(entry); } catch { fs.unlinkSync(entry); }
    } else fs.unlinkSync(entry);
  }
  const file = path.join(attached.scratchRoot, filename);
  if (fs.lstatSync(file, {throwIfNoEntry: false})) fs.unlinkSync(file);
}
