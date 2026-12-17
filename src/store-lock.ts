import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Config} from './config.ts';
import {workspaceDatabase} from './config.ts';

export class StorePathAliasError extends Error {
  readonly code = 'STORE_PATH_ALIAS_REFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'StorePathAliasError';
  }
}

function normalizeProtectedKey(resolvedPath: string): string {
  const normalized = path.resolve(resolvedPath).replace(/[\\/]+$/, (m) => (m.length > 1 ? path.sep : m));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathSegments(absPath: string): string[] {
  const parsed = path.parse(absPath);
  const root = parsed.root;
  const rest = absPath.slice(root.length).split(/[\\/]+/).filter(Boolean);
  const out: string[] = [root];
  let cur = root;
  for (const part of rest) {
    cur = path.join(cur, part);
    out.push(cur);
  }
  return out;
}

/**
 * Inspect every existing path segment via lstatSync({ bigint: true }) without creating
 * any directories or writing any files. Refuses symlinks/junctions, hardlinked DB files
 * (nlink !== 1n), or wrong file/dir kinds before SQLite or mkdir can run.
 */
export function canonicalizeProtectedPath(targetPath: string, expectedKind: 'file' | 'dir'): string {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new StorePathAliasError('Protected storage path is not specified');
  }
  const abs = path.resolve(targetPath);
  const segments = pathSegments(abs);
  let lastExistingIndex = -1;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isLeaf = i === segments.length - 1;
    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(seg, {bigint: true});
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        break;
      }
      if (err?.code === 'ENOTDIR') {
        throw new StorePathAliasError(`Parent path segment is not a directory: ${seg}`);
      }
      throw new StorePathAliasError(`Failed to inspect storage path (${err?.code || 'ERR'}): ${seg}`);
    }
    if (st.isSymbolicLink()) {
      throw new StorePathAliasError(`Symlink/junction is forbidden on protected path: ${seg}`);
    }
    if (!isLeaf) {
      if (!st.isDirectory()) {
        throw new StorePathAliasError(`Intermediate segment of protected path is not a directory: ${seg}`);
      }
    } else if (expectedKind === 'file') {
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n) {
        throw new StorePathAliasError(
          `Protected database file must be a regular file without symlinks/hardlinks (nlink=${String(st.nlink)}): ${seg}`,
        );
      }
    } else {
      if (!st.isDirectory() || st.isSymbolicLink()) {
        throw new StorePathAliasError(`Protected runtime directory must be a regular directory: ${seg}`);
      }
    }
    lastExistingIndex = i;
  }

  if (lastExistingIndex < 0) {
    throw new StorePathAliasError(`No existing root directory found for path: ${abs}`);
  }

  const existingPrefix = segments[lastExistingIndex];
  const existingStat = fs.lstatSync(existingPrefix, {bigint: true});
  if (lastExistingIndex < segments.length - 1 && (!existingStat.isDirectory() || existingStat.isSymbolicLink())) {
    throw new StorePathAliasError(`Nearest existing ancestor is not a regular directory: ${existingPrefix}`);
  }

  let realPrefix: string;
  try {
    realPrefix = fs.realpathSync.native(existingPrefix);
  } catch (err: any) {
    throw new StorePathAliasError(`Failed to canonicalize protected path (${err?.code || 'ERR'}): ${existingPrefix}`);
  }

  const realPrefixKey = normalizeProtectedKey(realPrefix);
  const requestedPrefixKey = normalizeProtectedKey(existingPrefix);
  if (realPrefixKey !== requestedPrefixKey) {
    throw new StorePathAliasError(
      `Protected path contains a redirect or alias (${existingPrefix} -> ${realPrefix})`,
    );
  }

  const tailParts = segments.slice(lastExistingIndex + 1).map((seg) => path.basename(seg));
  const canonical = tailParts.length ? path.join(realPrefix, ...tailParts) : realPrefix;
  return normalizeProtectedKey(canonical);
}

function pipeEndpoint(name: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  return path.join('/tmp', `${name}.sock`);
}

function closePipeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

async function acquireExclusivePipe(pipeName: string, label: string): Promise<net.Server> {
  const endpoint = pipeEndpoint(pipeName);
  return await new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer();
    const onError = (err: any) => {
      try {
        server.close();
      } catch {}
      const code = err?.code || 'EADDRINUSE';
      reject(
        Object.assign(
          new Error(`Exclusive lock for ${label} is already held by another manager process (${code})`),
          {code: 'STORE_LOCK_BUSY', cause: err},
        ),
      );
    };
    server.once('error', onError);
    server.listen({path: endpoint, exclusive: true} as net.ListenOptions, () => {
      server.removeListener('error', onError);
      server.unref();
      resolve(server);
    });
  });
}

export interface ManagerStorageLocks {
  readonly dbKey: string;
  readonly runtimeKey: string;
  readonly dbPipeName: string;
  readonly runtimePipeName: string;
  close(): Promise<void>;
}

/**
 * Acquire two independent exclusive OS named-pipe locks for the canonical workspace SQLite
 * database path and runtime directory before server.listen(), directory creation, or SQLite open.
 * If acquiring the second lock fails, the first lock is immediately released with 0 dirs/writes.
 */
export async function acquireManagerStorageLocks(
  cfg: Pick<Config, 'runtime' | 'databasePath'>,
): Promise<ManagerStorageLocks> {
  const dbPath = workspaceDatabase(cfg);
  const dbKey = canonicalizeProtectedPath(dbPath, 'file');
  const runtimeKey = canonicalizeProtectedPath(cfg.runtime, 'dir');

  const dbHash = createHash('sha256').update(dbKey).digest('hex');
  const runtimeHash = createHash('sha256').update(runtimeKey).digest('hex');
  const dbPipeName = `cohavero-db-${dbHash}`;
  const runtimePipeName = `cohavero-rt-${runtimeHash}`;

  const dbServer = await acquireExclusivePipe(dbPipeName, `DB (${dbPath})`);
  let rtServer: net.Server;
  try {
    rtServer = await acquireExclusivePipe(runtimePipeName, `runtime (${cfg.runtime})`);
  } catch (err) {
    await closePipeServer(dbServer);
    throw err;
  }

  let closed = false;
  return {
    dbKey,
    runtimeKey,
    dbPipeName,
    runtimePipeName,
    async close() {
      if (closed) return;
      closed = true;
      await closePipeServer(rtServer);
      await closePipeServer(dbServer);
    },
  };
}
