/**
 * Simple versioned engine directories (`engines/<engine>/<version>/`) with atomic
 * `current.json` pointer switching - works uniformly for Codex, Claude, and Gemini (agy).
 *
 * Installing a new version writes into a brand-new immutable version folder so running
 * Windows `.exe` processes are never overwritten or locked. Switching `current.json`
 * routes newly started (and restarted idle) chats to the new version while active turns
 * finish undisturbed on their existing PID.
 */
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {Config} from './config.ts';
import type {Engine} from './types.ts';
import {rejectSymlinkPath, within} from './document-reader.ts';

const CMD_METACHARS_RE = /[&|<>^%!;"'`\r\n\0]/;

function assertNoSymlinksInsideDir(dir: string, depth = 0): void {
  if (depth > 16) {
    throw httpError('Engine source directory nesting is too deep', 400);
  }
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw httpError('Symbolic links are not allowed in the engine version source', 403);
    }
    if (entry.isDirectory()) {
      assertNoSymlinksInsideDir(full, depth + 1);
    }
  }
}

const execFileAsync = promisify(execFile);
const engineMutationQueues = new Map<string, Promise<void>>();
const pendingSwitchCounts = new Map<string, number>();
const versionRemovalEpochs = new Map<string, number>();

function pathKey(p: string): string {
  return path.resolve(p).toLowerCase();
}

function sameVersionName(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveInstalledVersionDir(
  base: string,
  requestedVersion: string,
): {version: string; dir: string} | null {
  if (!fs.existsSync(base)) return null;
  try {
    for (const entry of fs.readdirSync(base, {withFileTypes: true})) {
      if (!entry.isDirectory() || !VERSION_RE.test(entry.name)) continue;
      if (sameVersionName(entry.name, requestedVersion)) {
        return {version: entry.name, dir: path.join(base, entry.name)};
      }
    }
  } catch {}
  return null;
}

async function withEngineLock<T>(baseDir: string, fn: () => Promise<T>): Promise<T> {
  const key = pathKey(baseDir);
  const prev = engineMutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next);
  engineMutationQueues.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (engineMutationQueues.get(key) === tail) {
      engineMutationQueues.delete(key);
    }
  }
}

function bumpPendingSwitch(versionDir: string, delta: 1 | -1): void {
  const key = pathKey(versionDir);
  const next = (pendingSwitchCounts.get(key) ?? 0) + delta;
  if (next > 0) pendingSwitchCounts.set(key, next);
  else pendingSwitchCounts.delete(key);
}

export const MANAGED_ENGINES: readonly Engine[] = ['codex', 'claude', 'gemini'];

const EXECUTABLE_CANDIDATES: Record<Engine, readonly string[]> = {
  codex: ['codex.exe', 'codex.cmd', 'codex'],
  claude: ['claude.exe', 'claude.cmd', 'claude'],
  gemini: ['agy.exe', 'agy.cmd', 'agy', 'gemini.exe', 'gemini.cmd', 'gemini'],
};

const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function httpError(message: string, status = 400) {
  return Object.assign(Error(message), {status, notAccepted: true});
}

export interface EnginePointer {
  version: string;
  executable: string; // relative path inside <engineRoot>/<engine>/<version>
  switchedAt: string;
}

export interface InstalledEngineVersion {
  version: string;
  dir: string;
  executable: string;
  active: boolean;
  installedAt: string;
}

export interface EngineVersionsSnapshot {
  engine: Engine;
  root: string;
  activeVersion: string | null;
  activeExecutable: string;
  defaultExecutable: string;
  switchedAt: string | null;
  versions: InstalledEngineVersion[];
}

export function engineVersionsRoot(cfg: Pick<Config, 'runtime' | 'engineRoot'>): string {
  if (cfg.engineRoot && cfg.engineRoot.trim()) return path.resolve(cfg.engineRoot);
  return path.join(path.dirname(path.resolve(cfg.runtime)), 'engines');
}

export function engineBaseDir(cfg: Pick<Config, 'runtime' | 'engineRoot'>, engine: Engine): string {
  return path.join(engineVersionsRoot(cfg), engine);
}

export function validateVersionName(version: unknown): string {
  if (typeof version !== 'string' || !VERSION_RE.test(version.trim())) {
    throw httpError('Version name must be 1-64 characters (ASCII letters, digits, dot, hyphen, underscore)', 400);
  }
  const clean = version.trim();
  if (clean === '.' || clean === '..' || clean.includes('..')) {
    throw httpError('Invalid version name', 400);
  }
  return clean;
}

/**
 * Non-blocking async smoke-verify of an engine executable (`--version`) before installing
 * or activating it (S1S8-P1-05, R2-P1-03, R2-P2-01).
 * Uses async execFile so manager Stop / health routes stay responsive while verification runs,
 * and quotes Windows `.cmd`/`.bat` paths with `windowsVerbatimArguments` so spaces in engineRoot work.
 */
export async function verifyEngineExecutable(executable: string, engine: Engine): Promise<string> {
  const ext = path.extname(executable).toLowerCase();
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat') && CMD_METACHARS_RE.test(executable)) {
    throw httpError('Engine script path contains disallowed shell metacharacters', 400);
  }
  try {
    const res =
      process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')
        ? await execFileAsync(
            process.env.ComSpec || 'cmd.exe',
            ['/d', '/s', '/c', `""${executable}" --version"`],
            {
              encoding: 'utf8',
              timeout: 15000,
              windowsHide: true,
              windowsVerbatimArguments: true,
            },
          )
        : await execFileAsync(executable, ['--version'], {
            encoding: 'utf8',
            timeout: 15000,
            windowsHide: true,
          });
    return String(res.stdout || '').trim();
  } catch (err: any) {
    const detail = String(err?.stderr || err?.message || err || 'unknown error').trim().slice(0, 300);
    throw httpError(`Failed to verify ${engine} executable (--version): ${detail}`, 400);
  }
}

function findExecutableInVersionDir(versionDir: string, engine: Engine): string | null {
  const candidates = EXECUTABLE_CANDIDATES[engine];
  for (const sub of ['', 'bin']) {
    const base = sub ? path.join(versionDir, sub) : versionDir;
    for (const name of candidates) {
      const full = path.join(base, name);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
  }
  return null;
}

function pointerFile(cfg: Pick<Config, 'runtime' | 'engineRoot'>, engine: Engine): string {
  return path.join(engineBaseDir(cfg, engine), 'current.json');
}

function readPointer(cfg: Pick<Config, 'runtime' | 'engineRoot'>, engine: Engine): EnginePointer | null {
  const file = pointerFile(cfg, engine);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed?.version !== 'string' || !VERSION_RE.test(parsed.version)) return null;
    if (typeof parsed?.executable !== 'string' || !parsed.executable.trim()) return null;
    return {
      version: parsed.version,
      executable: parsed.executable,
      switchedAt: typeof parsed.switchedAt === 'string' ? parsed.switchedAt : '',
    };
  } catch {
    return null;
  }
}

export function defaultEngineExecutable(cfg: Pick<Config, 'codex' | 'claude' | 'gemini'>, engine: Engine): string {
  if (engine === 'codex') return cfg.codex || '';
  if (engine === 'claude') return cfg.claude || '';
  return cfg.gemini || '';
}

export function resolveEngineExecutable(
  cfg: Pick<Config, 'runtime' | 'engineRoot' | 'codex' | 'claude' | 'gemini'>,
  engine: Engine,
): {version: string | null; executable: string; switchedAt: string | null} {
  const ptr = readPointer(cfg, engine);
  if (ptr) {
    const base = engineBaseDir(cfg, engine);
    // R4-P1-03: Resolve canonical physical directory name so case-insensitive Windows names never diverge.
    const installed = resolveInstalledVersionDir(base, ptr.version);
    const canonicalVersion = installed?.version ?? ptr.version;
    const versionDir = installed?.dir ?? path.join(base, ptr.version);
    const resolved = path.resolve(versionDir, ptr.executable);
    const rel = path.relative(path.resolve(versionDir), resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      try {
        if (fs.statSync(resolved).isFile()) {
          return {version: canonicalVersion, executable: resolved, switchedAt: ptr.switchedAt || null};
        }
      } catch {}
    }
  }
  return {version: null, executable: defaultEngineExecutable(cfg, engine), switchedAt: null};
}

export function resolveEngineRuntime(
  cfg: Config,
  engine: Engine,
): {runtime: Config; version: string | null; executable: string} {
  const resolved = resolveEngineExecutable(cfg, engine);
  if (!resolved.version) {
    return {runtime: cfg, version: null, executable: resolved.executable};
  }
  const runtime: Config = {
    ...cfg,
    ...(engine === 'codex' ? {codex: resolved.executable} : {}),
    ...(engine === 'claude' ? {claude: resolved.executable} : {}),
    ...(engine === 'gemini' ? {gemini: resolved.executable} : {}),
  };
  return {runtime, version: resolved.version, executable: resolved.executable};
}

export function listEngineVersions(
  cfg: Pick<Config, 'runtime' | 'engineRoot' | 'codex' | 'claude' | 'gemini'>,
  engine: Engine,
): EngineVersionsSnapshot {
  const base = engineBaseDir(cfg, engine);
  const resolved = resolveEngineExecutable(cfg, engine);
  const versions: InstalledEngineVersion[] = [];
  if (fs.existsSync(base)) {
    for (const entry of fs.readdirSync(base, {withFileTypes: true})) {
      if (!entry.isDirectory() || !VERSION_RE.test(entry.name)) continue;
      const dir = path.join(base, entry.name);
      const exe = findExecutableInVersionDir(dir, engine);
      if (!exe) continue;
      let installedAt = '';
      try {
        installedAt = fs.statSync(dir).mtime.toISOString();
      } catch {}
      versions.push({
        version: entry.name,
        dir,
        executable: exe,
        active: sameVersionName(resolved.version, entry.name),
        installedAt,
      });
    }
  }
  versions.sort((a, b) => b.version.localeCompare(a.version, 'en', {numeric: true}));
  return {
    engine,
    root: base,
    activeVersion: resolved.version,
    activeExecutable: resolved.executable,
    defaultExecutable: defaultEngineExecutable(cfg, engine),
    switchedAt: resolved.switchedAt,
    versions,
  };
}

function verifyTargetIdentitySync(
  engine: Engine,
  version: string,
  versionDir: string,
  exe: string,
  dirStatBefore?: fs.BigIntStats,
  exeStatBefore?: fs.BigIntStats,
): void {
  if (!fs.existsSync(versionDir) || !fs.statSync(versionDir).isDirectory()) {
    throw httpError(`Version directory ${engine}/${version} not found`, 404);
  }
  const exeNow = findExecutableInVersionDir(versionDir, engine);
  if (!exeNow || pathKey(exeNow) !== pathKey(exe)) {
    throw httpError(`Verified engine executable is missing in version directory ${engine}/${version}`, 404);
  }
  if (dirStatBefore && exeStatBefore) {
    const dirStatNow = fs.statSync(versionDir, {bigint: true});
    const exeStatNow = fs.statSync(exeNow, {bigint: true});
    if (
      dirStatNow.dev !== dirStatBefore.dev ||
      dirStatNow.ino !== dirStatBefore.ino ||
      exeStatNow.dev !== exeStatBefore.dev ||
      exeStatNow.ino !== exeStatBefore.ino ||
      exeStatNow.size !== exeStatBefore.size ||
      exeStatNow.mtimeNs !== exeStatBefore.mtimeNs
    ) {
      throw httpError(`Version ${engine}/${version} changed during switch; retry the operation`, 409);
    }
  }
}

function publishEnginePointerSync(
  cfg: Pick<Config, 'runtime' | 'engineRoot' | 'codex' | 'claude' | 'gemini'>,
  engine: Engine,
  version: string,
  versionDir: string,
  exe: string,
  dirStatBefore?: fs.BigIntStats,
  exeStatBefore?: fs.BigIntStats,
): EngineVersionsSnapshot {
  const base = engineBaseDir(cfg, engine);
  const file = pointerFile(cfg, engine);
  let prevPtrBytes: Buffer | null = null;
  try {
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      prevPtrBytes = fs.readFileSync(file);
    }
  } catch {}

  // R4-P1-02 Layer 1: Pin target executable with an open OS handle across verification and
  // current.json publication so Windows NTFS refuses external directory rename/move (EPERM).
  let pinFd: number | null = null;
  try {
    try {
      pinFd = fs.openSync(exe, 'r');
    } catch {
      throw httpError(`Verified engine executable is missing in version directory ${engine}/${version}`, 404);
    }
    verifyTargetIdentitySync(engine, version, versionDir, exe, dirStatBefore, exeStatBefore);
    const ptr: EnginePointer = {
      version,
      executable: path.relative(versionDir, exe),
      switchedAt: new Date().toISOString(),
    };
    fs.mkdirSync(base, {recursive: true});
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(ptr, null, 2) + '\n', 'utf8');
    let published = false;
    try {
      fs.renameSync(tmp, file);
      published = true;
    } catch (err) {
      try {
        fs.rmSync(tmp, {force: true});
      } catch {}
      throw err;
    }
    // R4-P1-02 Layer 2: Re-verify target after rename; if an external unlink or non-locking move
    // removed/replaced the target right before rename, atomically restore the previous pointer!
    try {
      verifyTargetIdentitySync(engine, version, versionDir, exe, dirStatBefore, exeStatBefore);
    } catch (postErr) {
      if (published) {
        try {
          if (prevPtrBytes !== null) {
            const rbTmp = `${file}.tmp.rb.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
            fs.writeFileSync(rbTmp, prevPtrBytes);
            fs.renameSync(rbTmp, file);
          } else {
            fs.rmSync(file, {force: true});
          }
        } catch {}
      }
      throw postErr;
    }
  } finally {
    if (pinFd !== null) {
      try {
        fs.closeSync(pinFd);
      } catch {}
    }
  }
  return listEngineVersions(cfg, engine);
}

export async function switchEngineVersion(
  cfg: Pick<Config, 'runtime' | 'engineRoot' | 'codex' | 'claude' | 'gemini'>,
  engine: Engine,
  version: string | null,
  options: {skipVerify?: boolean} = {},
): Promise<EngineVersionsSnapshot> {
  const base = engineBaseDir(cfg, engine);
  const file = pointerFile(cfg, engine);
  if (version === null || version === '') {
    return await withEngineLock(base, async () => {
      try {
        fs.rmSync(file, {force: true});
      } catch {}
      return listEngineVersions(cfg, engine);
    });
  }
  const clean = validateVersionName(version);
  // R4-P1-03: Canonicalize requested version against the physical directory name on disk.
  const initialInstalled = resolveInstalledVersionDir(base, clean);
  const initialDir = initialInstalled?.dir ?? path.join(base, clean);
  const initialKey = pathKey(initialDir);
  // R3-P1-02: Mark target version as activating synchronously before any await so concurrent
  // removeEngineVersion refuses deletion while verification is in flight, and re-verify
  // directory/executable identity synchronously before publishing current.json.
  bumpPendingSwitch(initialDir, 1);
  try {
    return await withEngineLock(base, async () => {
      const installed = resolveInstalledVersionDir(base, clean);
      if (!installed) {
        throw httpError(`Version directory ${engine}/${clean} not found`, 404);
      }
      const canonicalVersion = installed.version;
      const versionDir = installed.dir;
      const vKey = pathKey(versionDir);
      const exe = findExecutableInVersionDir(versionDir, engine);
      if (!exe) {
        throw httpError(`Engine executable not found in version directory ${engine}/${canonicalVersion}`, 400);
      }
      const epochBefore = versionRemovalEpochs.get(vKey) ?? 0;
      const dirStatBefore = fs.statSync(versionDir, {bigint: true});
      const exeStatBefore = fs.statSync(exe, {bigint: true});
      if (!options.skipVerify) {
        await verifyEngineExecutable(exe, engine);
      }
      if ((versionRemovalEpochs.get(vKey) ?? 0) !== epochBefore) {
        throw httpError(`Version ${engine}/${canonicalVersion} was deleted during switch`, 409);
      }
      verifyTargetIdentitySync(engine, canonicalVersion, versionDir, exe, dirStatBefore, exeStatBefore);
      return publishEnginePointerSync(
        cfg,
        engine,
        canonicalVersion,
        versionDir,
        exe,
        dirStatBefore,
        exeStatBefore,
      );
    });
  } finally {
    void initialKey;
    bumpPendingSwitch(initialDir, -1);
  }
}

export async function installEngineVersionFromPath(
  cfg: Pick<Config, 'runtime' | 'engineRoot' | 'codex' | 'claude' | 'gemini'> &
    Partial<Pick<Config, 'engineInstallAllowedRoots'>>,
  engine: Engine,
  versionRaw: unknown,
  sourcePathRaw: unknown,
  activate = false,
): Promise<EngineVersionsSnapshot> {
  const version = validateVersionName(versionRaw);
  if (typeof sourcePathRaw !== 'string' || !sourcePathRaw.trim()) {
    throw httpError('Specify the path to the new version executable or directory', 400);
  }
  const rawSource = sourcePathRaw.trim();
  if (/[\0\r\n]/.test(rawSource)) {
    throw httpError('Invalid engine version source path', 400);
  }
  if (/^(?:\\\\|\/\/)/.test(rawSource)) {
    throw httpError('Network UNC paths are disallowed for engine version installation', 403);
  }
  const src = path.resolve(rawSource);
  if (cfg.engineInstallAllowedRoots && cfg.engineInstallAllowedRoots.length > 0) {
    const allowed = cfg.engineInstallAllowedRoots.some((root) => within(path.resolve(root), src));
    if (!allowed) {
      throw httpError('Source path is outside allowed engine installation roots', 403);
    }
  }
  rejectSymlinkPath(src);
  if (!fs.existsSync(src)) {
    throw httpError(`Source not found: ${src}`, 404);
  }
  const srcStat = fs.lstatSync(src);
  if (srcStat.isSymbolicLink()) {
    throw httpError('Symbolic links are not allowed in the engine version source', 403);
  }
  if (srcStat.isFile()) {
    const baseName = path.basename(src);
    const allowedNames = EXECUTABLE_CANDIDATES[engine];
    const matchesCandidate = allowedNames.some((cand) =>
      process.platform === 'win32' ? cand.toLowerCase() === baseName.toLowerCase() : cand === baseName,
    );
    if (!matchesCandidate) {
      throw httpError(
        `Invalid executable name for ${engine} (expected one of: ${allowedNames.join(', ')})`,
        400,
      );
    }
  } else if (srcStat.isDirectory()) {
    assertNoSymlinksInsideDir(src);
  } else {
    throw httpError('Source must be a file or directory', 400);
  }
  const base = engineBaseDir(cfg, engine);
  const dest = path.join(base, version);

  return await withEngineLock(base, async () => {
    if (resolveInstalledVersionDir(base, version) || fs.existsSync(dest)) {
      throw httpError(`Version ${engine}/${version} is already installed; choose a new version name`, 409);
    }

    fs.mkdirSync(base, {recursive: true});
    const staging = path.join(base, `.staging-${version}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
    try {
      const st = fs.lstatSync(src);
      if (st.isSymbolicLink()) {
        throw httpError('Symbolic links are not allowed in the engine version source', 403);
      }
      if (st.isFile()) {
        fs.mkdirSync(staging, {recursive: true});
        const targetName = path.basename(src);
        fs.copyFileSync(src, path.join(staging, targetName));
      } else if (st.isDirectory()) {
        assertNoSymlinksInsideDir(src);
        // R2-P1-05: Do NOT pre-create staging before fs.cpSync(..., {errorOnExist: true}) on Node 24!
        fs.cpSync(src, staging, {recursive: true, force: false, errorOnExist: true});
      } else {
        throw httpError('Source must be a file or directory', 400);
      }
      const exe = findExecutableInVersionDir(staging, engine);
      if (!exe) {
        throw httpError(
          `Executable for ${engine} not found in source (expected one of: ${EXECUTABLE_CANDIDATES[engine].join(', ')})`,
          400,
        );
      }
      await verifyEngineExecutable(exe, engine);
      if (resolveInstalledVersionDir(base, version) || fs.existsSync(dest)) {
        throw httpError(`Version ${engine}/${version} is already installed; choose a new version name`, 409);
      }
      fs.renameSync(staging, dest);
    } catch (err) {
      try {
        fs.rmSync(staging, {recursive: true, force: true});
      } catch {}
      throw err;
    }

    if (activate) {
      const installedExe = findExecutableInVersionDir(dest, engine);
      if (!installedExe) {
        throw httpError(`Engine executable not found in version directory ${engine}/${version}`, 400);
      }
      const dirStat = fs.statSync(dest, {bigint: true});
      const exeStat = fs.statSync(installedExe, {bigint: true});
      // Publish pointer synchronously in the same tick right after renameSync (no yield gap).
      return publishEnginePointerSync(cfg, engine, version, dest, installedExe, dirStat, exeStat);
    }
    return listEngineVersions(cfg, engine);
  });
}

export function removeEngineVersion(
  cfg: Pick<Config, 'runtime' | 'engineRoot' | 'codex' | 'claude' | 'gemini'>,
  engine: Engine,
  versionRaw: unknown,
  inUseVersions?: Set<string>,
): EngineVersionsSnapshot {
  const version = validateVersionName(versionRaw);
  const base = engineBaseDir(cfg, engine);
  const installed = resolveInstalledVersionDir(base, version);
  const canonicalVersion = installed?.version ?? version;
  const dir = installed?.dir ?? path.join(base, version);
  const vKey = pathKey(dir);
  if ((pendingSwitchCounts.get(vKey) ?? 0) > 0) {
    throw httpError('Version is currently being verified for activation; wait for the switch to complete', 409);
  }
  const resolved = resolveEngineExecutable(cfg, engine);
  if (sameVersionName(resolved.version, canonicalVersion)) {
    throw httpError('Cannot delete the active version; switch the engine to another version first', 409);
  }
  if (inUseVersions && [...inUseVersions].some((used) => sameVersionName(used, canonicalVersion))) {
    throw httpError('Version is in use by an active chat; wait for it to finish or restart the chat', 409);
  }
  if (!installed || !fs.existsSync(dir)) {
    throw httpError(`Version ${engine}/${version} not found`, 404);
  }
  // R3-P1-02: Atomically rename version directory out of view BEFORE recursive delete so a locked
  // binary fails cleanly with 409 without partially deleting sibling files.
  const trashDir = path.join(
    base,
    `.removing-${canonicalVersion}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`,
  );
  try {
    fs.renameSync(dir, trashDir);
  } catch (err: any) {
    if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
      throw httpError('Version is still in use by a running process; retry deletion later', 409);
    }
    throw err;
  }
  versionRemovalEpochs.set(vKey, (versionRemovalEpochs.get(vKey) ?? 0) + 1);
  try {
    fs.rmSync(trashDir, {recursive: true, force: true});
  } catch {}
  return listEngineVersions(cfg, engine);
}
