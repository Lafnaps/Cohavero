import fs from 'node:fs';
import path from 'node:path';
import {parentPort,workerData} from 'node:worker_threads';
import {DatabaseSync,backup} from 'node:sqlite';
import {register} from 'tsx/esm/api';

function assertNoLinks(file, allowMissing) {
  const resolved = path.resolve(file);
  let current = path.parse(resolved).root;
  for (const part of resolved.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw Error('Linked database path');
    } catch (error) {
      if (allowMissing && error?.code === 'ENOENT') return;
      throw error;
    }
  }
}

const cancelFlag = workerData?.cancelBuffer instanceof SharedArrayBuffer
  ? new Int32Array(workerData.cancelBuffer)
  : null;

const ALLOWED_ERROR_CODES = new Set(['BACKUP_TIMEOUT', 'BACKUP_ABORTED']);
const ALLOWED_ERROR_NAMES = new Set(['AbortError', 'Error']);

function checkControl(deadline) {
  if (cancelFlag && Atomics.load(cancelFlag, 0) !== 0) {
    throw Object.assign(Error('Backup export cancelled'), { name: 'AbortError', code: 'BACKUP_ABORTED' });
  }
  if (Number.isFinite(deadline) && Date.now() >= deadline) {
    throw Object.assign(Error('Backup export worker timeout'), { code: 'BACKUP_TIMEOUT' });
  }
}

const unregister = register();
try {
  if (!parentPort || workerData?.backupExport !== true) throw Error('Backup worker ownership missing');
  const request = workerData.request;
  checkControl(request?.deadline);
  let value;
  if (request.operation === 'workspace_snapshot') {
    if (typeof request.source !== 'string' || !path.isAbsolute(request.source) ||
        typeof request.destination !== 'string' || !path.isAbsolute(request.destination)) {
      throw Error('Absolute workspace snapshot paths required');
    }
    const source = path.resolve(request.source);
    const destination = path.resolve(request.destination);
    if (source === destination) throw Error('Workspace snapshot source and destination must differ');
    assertNoLinks(source, false);
    assertNoLinks(destination, true);
    if (fs.existsSync(destination)) throw Error('Workspace snapshot destination already exists');
    const rate = Number.isSafeInteger(request.rate) && request.rate > 0 ? request.rate : 256;
    const db = new DatabaseSync(source, { readOnly: true });
    let inTx = false;
    let totalPages = 0;
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=15000;');
      // Pin a consistent WAL read snapshot before stepping backup() so concurrent
      // manager commits never force SQLite online backup to restart from page 0.
      db.exec('BEGIN DEFERRED');
      inTx = true;
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      checkControl(request.deadline);
      await backup(db, destination, {
        rate,
        progress: (info) => {
          if (info && Number.isSafeInteger(info.totalPages)) totalPages = info.totalPages;
          if (request.reportProgress === true && info &&
              Number.isSafeInteger(info.remainingPages) && Number.isSafeInteger(info.totalPages)) {
            parentPort.postMessage({
              kind: 'snapshot_progress',
              remainingPages: info.remainingPages,
              totalPages: info.totalPages,
            });
          }
          checkControl(request.deadline);
        },
      });
      checkControl(request.deadline);
      value = { destination, totalPages };
    } finally {
      if (inTx) {
        try { db.exec('ROLLBACK'); } catch {}
      }
      db.close();
    }
  } else if (request.operation === 'canonical') {
    const {exportCanonicalStorage} = await import('./storage-backup.ts');
    const {exportSqliteStorage} = await import('./sqlite-storage-backup.ts');
    checkControl(request.deadline);
    const db = new DatabaseSync(request.snapshot, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=15000;');
      const inventory = request.inventory;
      const sqliteStorage = await exportSqliteStorage(db, request.root, request.dataRoot, request.deadline, () => checkControl(request.deadline));
      checkControl(request.deadline);
      value = { canonicalStorage: exportCanonicalStorage(db, request.root, request.dataRoot, inventory), sqliteStorage, inventory };
    } finally {
      db.close();
    }
  } else {
    throw Error('Unknown backup worker operation');
  }
  checkControl(request.deadline);
  parentPort.postMessage({ kind: 'result', value });
} catch (error) {
  parentPort?.postMessage({
    kind: 'failure',
    message: String(error?.message || error),
    ...(typeof error?.code === 'string' && ALLOWED_ERROR_CODES.has(error.code) ? { code: error.code } : {}),
    ...(typeof error?.name === 'string' && ALLOWED_ERROR_NAMES.has(error.name) ? { name: error.name } : {}),
  });
  process.exitCode = 1;
} finally {
  await unregister();
}
