import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';
import {fileDigest} from '../src/data-limits.ts';
import {locateNativeSourceFileAsync, resolveConversationNativeSourceAsync} from '../src/native-read.ts';
import {
  backupLocalNative,
  createNativeBackupCapture,
  nativeBackupRequirements,
  type NativeBackupRequirement,
} from '../src/backup-local-native.ts';
import {BackupScheduler, BACKUP_RETRY_BACKOFF_MS} from '../src/backup-scheduler.ts';
import {ContentStore, publishContentBuffer, snapshotContentStore} from '../src/content-storage.ts';
import {canonicalProjectCatalog} from '../src/harness-workflow/canonical-projects.ts';
import {readProjectFoldersSnapshot} from '../src/project-folders.ts';
import {readEntityDisplayNames} from '../src/entity-display-name.ts';
import type {Conversation, Profile} from '../src/types.ts';

const testParent = process.env.AW_TEST_ROOT || path.join(os.tmpdir(), 'backup-worker-relocated-backoff-tests');
fs.mkdirSync(testParent, {recursive: true});
const mkTmp = (prefix: string) => fs.mkdtempSync(path.join(testParent, `${prefix}-`));
const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

function makeAnchor(buf: Buffer, offset: number, length: number) {
  const bytes = Math.min(length, buf.length - offset);
  return {offset, bytes, sha256: sha256(buf.subarray(offset, offset + bytes))};
}

function makeCodexLine(type: string, payload: Record<string, unknown>) {
  return JSON.stringify({type, payload}) + '\n';
}

function makeRolloutLines(nativeId: string, parentId?: string) {
  const headerPayload: Record<string, unknown> = {id: nativeId};
  if (parentId) headerPayload.parent_thread_id = parentId;
  const line1 = makeCodexLine('session_meta', headerPayload);
  const line2 = makeCodexLine('event_msg', {text: 'prefix-a '.repeat(80)});
  const line3 = makeCodexLine('event_msg', {text: 'prefix-b '.repeat(80)});
  const line4 = makeCodexLine('event_msg', {text: 'appended-tail '.repeat(60)});
  return {line1, line2, line3, line4};
}

function makeProfile(id: string, dir: string): Profile {
  return {id, engine: 'codex', path: dir, hasLogin: true, model: 'gpt-5', effort: 'high'};
}

function makeConversation(id: string, nativeId: string, profile: string): Conversation {
  return {
    id,
    project: 'proj-a',
    entity: 'EntityA',
    title: 'EntityA',
    engine: 'codex',
    profile,
    model: 'gpt-5',
    effort: 'high',
    cwd: process.cwd(),
    nativeId,
    status: 'idle',
    error: null,
    retryAt: null,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  } as any;
}

test('AUD-01/AUD-02: worker workspace snapshot stays non-blocking under concurrent catalog/health/SSE traffic and WAL writes without restarts', async () => {
  const root = mkTmp('wal-concurrency');
  const dbPath = path.join(root, 'workspace.sqlite');
  const destPath = path.join(root, 'workspace-snapshot.sqlite');
  const store = new Store(dbPath, {sqliteStorageWrites: false, eventBodyCompression: false});
  const sseClients = new Set<http.ServerResponse>();
  let server: http.Server | null = null;
  let sseReq: http.ClientRequest | null = null;
  try {
    const conv = store.create({engine: 'codex', profile: '.codex', cwd: root});
    const chunk = 'payload-'.repeat(500);
    store.db.exec('BEGIN');
    try {
      const ins = store.db.prepare(
        'INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)',
      );
      for (let i = 0; i < 6000; i++) {
        ins.run(conv.id, 'tool', 'seed', JSON.stringify({i, chunk}), '2026-12-19T00:00:00.000Z');
      }
      store.db.exec('COMMIT');
    } catch (err) {
      store.db.exec('ROLLBACK');
      throw err;
    }
    const initialCount = (store.db.prepare('SELECT count(*) AS n FROM events').get() as any).n;
    assert.equal(initialCount, 6000);

    // Spin up an HTTP server mimicking manager's synchronous /api/catalog + /api/health + SSE /api/events.
    server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, {'content-type': 'application/json', connection: 'close'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      if (req.url === '/api/catalog') {
        const visible = canonicalProjectCatalog(store.db, []);
        const folders = readProjectFoldersSnapshot(store.db, {readInputsActive: store.readInputs.active});
        const names = readEntityDisplayNames(store.db);
        res.writeHead(200, {'content-type': 'application/json', connection: 'close'});
        res.end(JSON.stringify({projects: visible.length, folders: folders.folders.length, names: names.size}));
        return;
      }
      if (req.url === '/api/events') {
        res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
        res.write(': connected\n\n');
        sseClients.add(res);
        res.on('close', () => sseClients.delete(res));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;

    // Connect live SSE consumer.
    let sseBeats = 0;
    let sseClosedEarly = false;
    sseReq = http.get({hostname: '127.0.0.1', port, path: '/api/events', agent: false}, (res) => {
      res.on('data', (d) => {
        if (d.toString('utf8').includes('beat')) sseBeats++;
      });
      res.on('close', () => { sseClosedEarly = true; });
    });
    sseReq.on('error', () => {});
    await new Promise((r) => setTimeout(r, 30));

    // Measure event loop lag, send concurrent health + catalog requests, and write continuously to WAL.
    let maxLagMs = 0;
    let lastTick = performance.now();
    let concurrentWrites = 0;
    let healthOk = 0;
    let catalogOk = 0;
    let maxHttpMs = 0;
    const insertStmt = store.db.prepare(
      'INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)',
    );
    const probeHttp = async (route: string) => {
      const start = performance.now();
      const res = await fetch(`http://127.0.0.1:${port}${route}`);
      assert.equal(res.status, 200);
      await res.text();
      const elapsed = performance.now() - start;
      if (elapsed > maxHttpMs) maxHttpMs = elapsed;
      if (route === '/api/health') healthOk++;
      else catalogOk++;
    };

    let stopLoad = false;
    const lagTimer = setInterval(() => {
      const now = performance.now();
      const lag = Math.max(0, now - lastTick - 10);
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
      for (const client of sseClients) client.write(`data: beat-${concurrentWrites}\n\n`);
      insertStmt.run(conv.id, 'tool', 'live', JSON.stringify({live: ++concurrentWrites}), '2026-12-19T00:01:00.000Z');
    }, 10);

    const httpLoop = (async () => {
      while (!stopLoad) {
        await Promise.all([probeHttp('/api/health'), probeHttp('/api/catalog')]);
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    try {
      await store.snapshot(destPath, {deadline: Date.now() + 60_000});
    } finally {
      stopLoad = true;
      clearInterval(lagTimer);
      await httpLoop;
    }

    assert.equal(sseClosedEarly, false, 'SSE stream must stay connected throughout snapshot');
    assert(sseBeats > 0, 'SSE heartbeats must keep flowing during snapshot');
    assert(healthOk > 0 && catalogOk > 0, 'Concurrent /api/health and /api/catalog requests must complete');
    assert(concurrentWrites > 0, 'Concurrent WAL writes must keep committing during snapshot');
    assert(maxLagMs < 1500, `Expected low event-loop lag during worker snapshot, got ${maxLagMs.toFixed(1)} ms`);
    assert(maxHttpMs < 2000, `Expected responsive HTTP during worker snapshot, got ${maxHttpMs.toFixed(1)} ms`);

    // Verify snapshot integrity and single consistent transaction cut.
    const snapDb = new DatabaseSync(destPath, {readOnly: true});
    try {
      assert.equal((snapDb.prepare('PRAGMA quick_check').get() as any).quick_check, 'ok');
      const snapCount = (snapDb.prepare('SELECT count(*) AS n FROM events').get() as any).n;
      const liveFinal = (store.db.prepare('SELECT count(*) AS n FROM events').get() as any).n;
      assert(snapCount >= initialCount && snapCount <= liveFinal);
      assert(liveFinal > initialCount);
    } finally {
      snapDb.close();
    }

    // Confirm WAL reader mark was released immediately after snapshot.
    const ckpt = store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as any;
    assert.equal(ckpt.busy, 0, 'WAL checkpoint must not be blocked by lingering snapshot reader');
  } finally {
    sseReq?.destroy();
    for (const c of sseClients) c.destroy();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('AUD-01/AUD-02: :memory: Store fallback and WAL-pinned snapshotContentStore succeed under concurrent writes', async (t) => {
  const root = mkTmp('mem-and-content');
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));

  // 1. :memory: Store fallback still works with deadline/signal control.
  const memStore = new Store(':memory:');
  t.after(() => memStore.close());
  memStore.create({engine: 'codex', profile: '.codex', cwd: root});
  const memDest = path.join(root, 'mem-snapshot.sqlite');
  await memStore.snapshot(memDest, {deadline: Date.now() + 30_000});
  const checkMem = new DatabaseSync(memDest, {readOnly: true});
  try {
    assert.equal((checkMem.prepare('PRAGMA quick_check').get() as any).quick_check, 'ok');
    assert.equal((checkMem.prepare('SELECT count(*) AS n FROM conversations').get() as any).n, 1);
  } finally {
    checkMem.close();
  }

  // 2. snapshotContentStore pins WAL read transaction under real concurrent publishes on incompressible data.
  const contentDbPath = path.join(root, 'content.sqlite');
  const refs = [];
  for (let i = 0; i < 96; i++) {
    refs.push(publishContentBuffer(contentDbPath, randomBytes(128 * 1024)));
  }
  const storeId = refs[0].storeId;
  let concurrentPublished = 0;
  let snapshotActive = true;
  const writeLoop = (async () => {
    while (snapshotActive) {
      publishContentBuffer(contentDbPath, randomBytes(8192));
      concurrentPublished++;
      await new Promise((r) => setTimeout(r, 2));
    }
  })();
  const contentSnapPath = path.join(root, 'content-snapshot.sqlite');
  try {
    const proof = await snapshotContentStore(contentDbPath, contentSnapPath, refs, {
      deadline: Date.now() + 30_000,
      expectedStoreId: storeId,
    });
    assert.equal(proof.storeId, storeId);
    assert.equal(proof.objects, refs.length);
  } finally {
    snapshotActive = false;
    await writeLoop;
  }
  assert(concurrentPublished > 0, `Expected real concurrent content.sqlite publishes during active snapshot, got ${concurrentPublished}`);
  const verifyContentDb = new ContentStore(contentDbPath, {write: true, expectedStoreId: storeId});
  try {
    const ckpt = verifyContentDb.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as any;
    assert.equal(ckpt.busy, 0, 'Content WAL reader must be released after snapshotContentStore');
  } finally {
    verifyContentDb.close();
  }
});

test('R2-01: Store opened with relative databasePath snapshots and exports cleanly via worker', async () => {
  const root = mkTmp('relative-db-path');
  const scriptPath = path.join(root, 'run-relative-export.mts');
  const storeModuleUrl = new URL('../src/store.ts', import.meta.url).href;
  const backupModuleUrl = new URL('../src/backup.ts', import.meta.url).href;
  fs.writeFileSync(
    scriptPath,
    `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from ${JSON.stringify(storeModuleUrl)};
import {exportBackup} from ${JSON.stringify(backupModuleUrl)};

const root = process.cwd();
const cfg: any = {
  testMode: true,
  work: path.join(root, 'work'),
  cache: path.join(root, 'cache'),
  runtime: path.join(root, 'runtime'),
  assets: path.join(root, 'assets'),
  projects: path.join(root, 'projects'),
  userRoot: path.join(root, 'profiles'),
  databasePath: path.join('runtime', 'workspace.sqlite'),
};
for (const dir of [cfg.work, cfg.cache, cfg.runtime, cfg.assets, cfg.projects, cfg.userRoot]) {
  fs.mkdirSync(dir, {recursive: true});
}
fs.writeFileSync(path.join(cfg.assets, 'index.html'), '<html>ok</html>');

const relDbPath = path.join('runtime', 'workspace.sqlite');
assert.equal(path.isAbsolute(relDbPath), false);
const store = new Store(relDbPath, {sqliteStorageWrites: false, eventBodyCompression: false});
try {
  assert.equal(path.isAbsolute(store.databasePath), true);
  store.create({engine: 'codex', profile: '.codex', cwd: root});
  const directSnap = path.join(root, 'direct-snap.sqlite');
  await store.snapshot(directSnap, {deadline: Date.now() + 30_000});
  const check = new DatabaseSync(directSnap, {readOnly: true});
  try {
    assert.equal((check.prepare('PRAGMA quick_check').get() as any).quick_check, 'ok');
    assert.equal((check.prepare('SELECT count(*) AS n FROM conversations').get() as any).n, 1);
  } finally {
    check.close();
  }
  const exported = await exportBackup(cfg, store);
  assert.equal(fs.existsSync(path.join(exported.root, 'workspace.sqlite')), true);
  assert.equal(fs.existsSync(path.join(exported.root, 'manifest.json')), true);
} finally {
  store.close();
}
console.log('RELATIVE_EXPORT_OK');
`,
  );
  try {
    const tsxImport = import.meta.resolve('tsx');
    const {stdout} = await promisify(execFile)(
      process.execPath,
      ['--import', tsxImport, scriptPath],
      {cwd: root, windowsHide: true, timeout: 60_000},
    );
    assert.match(stdout, /RELATIVE_EXPORT_OK/);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('R2-02: abort and deadline interrupt async native directory walk and streaming fileDigest and close handles', async () => {
  const root = mkTmp('r2-02-abort-walk-digest');
  try {
    // 1. Native directory traversal aborts mid-walk and respects expired deadline (including fallback).
    const profileDir = path.join(root, '.codex');
    const sessionsDir = path.join(profileDir, 'sessions');
    for (let i = 0; i < 60; i++) {
      const sub = path.join(sessionsDir, '2026', '10', String(i).padStart(2, '0'));
      fs.mkdirSync(sub, {recursive: true});
      fs.writeFileSync(path.join(sub, 'filler.txt'), 'x');
    }
    const targetId = randomUUID();
    const profile = makeProfile('.codex', profileDir);

    const walkAbort = new AbortController();
    const origReaddir = fs.promises.readdir;
    let readdirCount = 0;
    (fs.promises as any).readdir = async (...args: any[]) => {
      readdirCount++;
      if (readdirCount === 5) walkAbort.abort();
      return (origReaddir as any).apply(fs.promises, args);
    };
    try {
      const walkErr = await locateNativeSourceFileAsync(profile, targetId, {signal: walkAbort.signal}).catch((e) => e);
      assert.equal(walkErr.code, 'BACKUP_ABORTED');
      assert(readdirCount >= 5 && readdirCount < 50, `Expected early abort during walk, saw ${readdirCount} readdirs`);
    } finally {
      (fs.promises as any).readdir = origReaddir;
    }

    const deadlineWalkErr = await resolveConversationNativeSourceAsync(
      {userRoot: root},
      makeConversation(randomUUID(), targetId, '.codex'),
      {deadline: Date.now() - 1},
    ).catch((e) => e);
    assert.equal(deadlineWalkErr.code, 'BACKUP_TIMEOUT');

    // 2. Streaming fileDigest aborts mid-hash on a large file and closes OS file descriptor cleanly.
    const bigFile = path.join(root, 'large-file.bin');
    fs.writeFileSync(bigFile, randomBytes(16 * 1024 * 1024));
    const digestAbort = new AbortController();
    const origCreateReadStream = fs.createReadStream;
    let chunksSeen = 0;
    (fs as any).createReadStream = (...args: any[]) => {
      const stream = (origCreateReadStream as any).apply(fs, args);
      const origIter = stream[Symbol.asyncIterator].bind(stream);
      stream[Symbol.asyncIterator] = async function* () {
        for await (const chunk of origIter()) {
          chunksSeen++;
          if (chunksSeen === 2) digestAbort.abort();
          yield chunk;
        }
      };
      return stream;
    };
    try {
      const digestErr = await fileDigest(bigFile, {signal: digestAbort.signal}).catch((e) => e);
      assert.equal(digestErr.code, 'BACKUP_ABORTED');
      assert(chunksSeen >= 2 && chunksSeen < 200, `Expected early abort during fileDigest, saw ${chunksSeen} chunks`);
    } finally {
      (fs as any).createReadStream = origCreateReadStream;
    }

    // Immediate deletion on Windows proves the file handle was closed before fileDigest settled.
    fs.rmSync(bigFile, {force: true});
    assert.equal(fs.existsSync(bigFile), false);

    const expiredFile = path.join(root, 'expired.bin');
    fs.writeFileSync(expiredFile, Buffer.from('abc'));
    const expDigestErr = await fileDigest(expiredFile, {deadline: Date.now() - 1}).catch((e) => e);
    assert.equal(expDigestErr.code, 'BACKUP_TIMEOUT');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('AUD-04 positive: relocated external Codex cache succeeds for exact+append, segments+append, and repeated capture reuse', async (t) => {
  const root = mkTmp('relocated-pos');
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));

  const nativeId = randomUUID();
  const profileDir = path.join(root, '.codex');
  const rolloutDir = path.join(profileDir, 'sessions', '2026', '10', '03');
  fs.mkdirSync(rolloutDir, {recursive: true});
  const {line1, line2, line3, line4} = makeRolloutLines(nativeId);
  const prefixBuf = Buffer.from(line1 + line2 + line3, 'utf8');
  const fullBuf = Buffer.from(line1 + line2 + line3 + line4, 'utf8');
  const rolloutFile = path.join(rolloutDir, `rollout-2026-10-03T00-24-35-${nativeId}.jsonl`);
  fs.writeFileSync(rolloutFile, fullBuf);

  // External cache path strictly outside profileDir and absent on disk (ENOENT).
  const externalCacheFile = path.join(root, 'external-cache', 'native-reading', 'v2-cache-copy.jsonl');
  const source = makeProfile('.codex', profileDir);
  const conv = makeConversation(randomUUID(), nativeId, '.codex');

  // 1. Exact snapshotIdentity + appended LF-terminated lines.
  const exactReq: NativeBackupRequirement = {
    engine: 'codex',
    profile: '.codex',
    nativeId,
    file: externalCacheFile,
    bytes: prefixBuf.length,
    fileIdentity: {dev: '999', ino: '888', birthtimeNs: '777'},
    anchors: [
      makeAnchor(prefixBuf, 0, 128),
      makeAnchor(prefixBuf, prefixBuf.length - 128, 128),
    ],
    snapshotIdentity: {bytes: prefixBuf.length, sha256: sha256(prefixBuf)},
    allowRestoredIdentity: true,
  };
  const target1 = makeProfile('.codex', path.join(root, 'export-1', 'native', '.codex'));
  const capture1 = createNativeBackupCapture(path.join(root, 'export-1', 'native'));
  const receipt1 = await backupLocalNative(conv, source, target1, path.join(root, 'work-1'), {
    deadline: Date.now() + 30_000,
    requirements: [exactReq],
    capture: capture1,
  });
  assert.equal(receipt1.version, 2);
  assert.equal(receipt1.sourceFile, rolloutFile);
  assert.equal(receipt1.bytes, fullBuf.length);
  assert.equal(receipt1.sha256, sha256(fullBuf));
  assert.equal(capture1.verifiedRequirements.has(exactReq), true);

  // 2. Repeated capture reuse (cached branch) re-verifies dest and accepts.
  const exactReq2: NativeBackupRequirement = {...exactReq};
  const receiptCached = await backupLocalNative(conv, source, target1, path.join(root, 'work-1b'), {
    deadline: Date.now() + 30_000,
    requirements: [exactReq2],
    capture: capture1,
  });
  assert.equal(receiptCached.bytes, fullBuf.length);
  assert.equal(receiptCached.sha256, sha256(fullBuf));
  assert.equal(capture1.verifiedRequirements.has(exactReq2), true);

  // 3. Contiguous multi-segment snapshotSegments + appended LF-terminated lines.
  const seg1 = Buffer.from(line1 + line2, 'utf8');
  const seg2 = Buffer.from(line3, 'utf8');
  const segReq: NativeBackupRequirement = {
    engine: 'codex',
    profile: '.codex',
    nativeId,
    file: externalCacheFile,
    bytes: prefixBuf.length,
    fileIdentity: {dev: '999', ino: '888', birthtimeNs: '777'},
    anchors: [
      makeAnchor(prefixBuf, 0, 128),
      makeAnchor(prefixBuf, prefixBuf.length - 128, 128),
    ],
    snapshotSegments: [
      {offset: 0, bytes: seg1.length, sha256: sha256(seg1)},
      {offset: seg1.length, bytes: seg2.length, sha256: sha256(seg2)},
    ],
    allowRestoredIdentity: true,
  };
  const target2 = makeProfile('.codex', path.join(root, 'export-2', 'native', '.codex'));
  const capture2 = createNativeBackupCapture(path.join(root, 'export-2', 'native'));
  const receipt2 = await backupLocalNative(conv, source, target2, path.join(root, 'work-2'), {
    deadline: Date.now() + 30_000,
    requirements: [segReq],
    capture: capture2,
  });
  assert.equal(receipt2.bytes, fullBuf.length);
  assert.equal(receipt2.sourceFile, rolloutFile);
  assert.equal(capture2.verifiedRequirements.has(segReq), true);
});

test('AUD-04 negative: relocated external Codex cache fails closed on every tamper, boundary, ownership, existence, and ambiguity case', async (t) => {
  const root = mkTmp('relocated-neg');
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));

  const nativeId = randomUUID();
  const childId = randomUUID();
  const profileDir = path.join(root, '.codex');
  const rolloutDir = path.join(profileDir, 'sessions', '2026', '10', '03');
  fs.mkdirSync(rolloutDir, {recursive: true});

  const {line1, line2, line3, line4} = makeRolloutLines(nativeId);
  const prefixBuf = Buffer.from(line1 + line2 + line3, 'utf8');
  const fullBuf = Buffer.from(line1 + line2 + line3 + line4, 'utf8');
  const rolloutFile = path.join(rolloutDir, `rollout-2026-10-03T00-24-35-${nativeId}.jsonl`);
  fs.writeFileSync(rolloutFile, fullBuf);

  // Also add a child rollout so we can verify child-ID requirements cannot use external relocation.
  const childLines = makeRolloutLines(childId, nativeId);
  const childPrefix = Buffer.from(childLines.line1 + childLines.line2, 'utf8');
  const childFull = Buffer.from(childLines.line1 + childLines.line2 + childLines.line4, 'utf8');
  fs.writeFileSync(path.join(rolloutDir, `rollout-2026-10-03T00-25-00-${childId}.jsonl`), childFull);

  const externalCacheFile = path.join(root, 'external-cache', 'v2-cache.jsonl');
  const source = makeProfile('.codex', profileDir);
  const conv = makeConversation(randomUUID(), nativeId, '.codex');
  let seq = 0;
  const runCase = (reqs: NativeBackupRequirement[], capture?: ReturnType<typeof createNativeBackupCapture>) => {
    const idx = ++seq;
    const target = makeProfile('.codex', path.join(root, `exp-${idx}`, 'native', '.codex'));
    return backupLocalNative(conv, source, target, path.join(root, `work-${idx}`), {
      deadline: Date.now() + 30_000,
      requirements: reqs,
      capture,
    });
  };
  const baseReq = (): NativeBackupRequirement => ({
    engine: 'codex',
    profile: '.codex',
    nativeId,
    file: externalCacheFile,
    bytes: prefixBuf.length,
    fileIdentity: {dev: '999', ino: '888', birthtimeNs: '777'},
    anchors: [
      makeAnchor(prefixBuf, 0, 128),
      makeAnchor(prefixBuf, prefixBuf.length - 128, 128),
    ],
    snapshotIdentity: {bytes: prefixBuf.length, sha256: sha256(prefixBuf)},
    allowRestoredIdentity: true,
  });

  // 1. Mid-prefix corruption (tampered digest over middle bytes).
  const tamperedPrefix = Buffer.from(prefixBuf);
  tamperedPrefix[Math.floor(prefixBuf.length / 2)] ^= 1;
  await assert.rejects(
    runCase([{...baseReq(), snapshotIdentity: {bytes: prefixBuf.length, sha256: sha256(tamperedPrefix)}}]),
    /digest differs/i,
  );

  // 2. Segment gap in snapshotSegments.
  const segA = Buffer.from(line1, 'utf8');
  const segC = Buffer.from(line3, 'utf8');
  await assert.rejects(
    runCase([{
      ...baseReq(),
      snapshotIdentity: undefined,
      snapshotSegments: [
        {offset: 0, bytes: segA.length, sha256: sha256(segA)},
        {offset: segA.length + 10, bytes: segC.length, sha256: sha256(segC)},
      ],
    }]),
    /lacks complete identity proof/i,
  );

  // 3. Invalid anchor mismatch.
  await assert.rejects(
    runCase([{
      ...baseReq(),
      anchors: [{offset: 0, bytes: 64, sha256: '0'.repeat(64)}],
    }]),
    /anchor differs/i,
  );

  // 4. Non-LF prefix boundary when appended tail is present.
  const nonLfLen = prefixBuf.length - 2; // lands inside JSON before '\n'
  const nonLfSlice = fullBuf.subarray(0, nonLfLen);
  await assert.rejects(
    runCase([{
      ...baseReq(),
      bytes: nonLfLen,
      anchors: [makeAnchor(nonLfSlice, 0, 64)],
      snapshotIdentity: {bytes: nonLfLen, sha256: sha256(nonLfSlice)},
    }]),
    /boundary is not LF/i,
  );

  // 5. status='unknown' (allowRestoredIdentity false/absent).
  await assert.rejects(
    runCase([{...baseReq(), allowRestoredIdentity: false}]),
    /Snapshot-required native representation absent/i,
  );

  // 6. superseded=true.
  await assert.rejects(
    runCase([{...baseReq(), superseded: true}]),
    /Snapshot-required native representation absent/i,
  );

  // 7. mutationProofRequired set.
  await assert.rejects(
    runCase([{...baseReq(), mutationProofRequired: 'source_truncated'}]),
    /Snapshot-required native representation absent/i,
  );

  // 8. Different profile (must never be verified as relocated equivalent; superseded rejects).
  const otherProfileCapture = createNativeBackupCapture(path.join(root, 'exp-other-prof', 'native'));
  const otherProfileReq: NativeBackupRequirement = {...baseReq(), profile: '.codex-other'};
  await backupLocalNative(conv, source, makeProfile('.codex', path.join(root, 'exp-other-prof', 'native', '.codex')), path.join(root, 'work-other-prof'), {
    deadline: Date.now() + 30_000,
    requirements: [otherProfileReq],
    capture: otherProfileCapture,
  });
  assert.equal(otherProfileCapture.verifiedRequirements.has(otherProfileReq), false);
  await assert.rejects(
    runCase([{...baseReq(), profile: '.codex-other', superseded: true}]),
    /Snapshot-required native representation absent/i,
  );

  // 9. Child / descendant ID external cache requirement is rejected.
  const childExternalReq: NativeBackupRequirement = {
    engine: 'codex',
    profile: '.codex',
    nativeId: childId,
    file: path.join(root, 'external-cache', 'v2-child-cache.jsonl'),
    bytes: childPrefix.length,
    fileIdentity: {dev: '999', ino: '777', birthtimeNs: '666'},
    anchors: [makeAnchor(childPrefix, 0, 64)],
    snapshotIdentity: {bytes: childPrefix.length, sha256: sha256(childPrefix)},
    allowRestoredIdentity: true,
  };
  await assert.rejects(runCase([childExternalReq]), /Snapshot-required native representation absent/i);

  // 10. Missing path INSIDE source.path (not external cache) is rejected.
  await assert.rejects(
    runCase([{...baseReq(), file: path.join(profileDir, 'sessions', '2026', '09', '01', `rollout-old-${nativeId}.jsonl`)}]),
    /Snapshot-required native representation absent/i,
  );

  // 11. Old external raw file still exists -> rejected.
  fs.mkdirSync(path.dirname(externalCacheFile), {recursive: true});
  fs.writeFileSync(externalCacheFile, prefixBuf);
  try {
    await assert.rejects(runCase([baseReq()]), /external raw representation still exists/i);
  } finally {
    fs.rmSync(externalCacheFile, {force: true});
  }

  // 12. Old external .zst file still exists -> rejected.
  fs.writeFileSync(externalCacheFile + '.zst', Buffer.from('zst-placeholder'));
  try {
    await assert.rejects(runCase([baseReq()]), /external compressed representation still exists/i);
  } finally {
    fs.rmSync(externalCacheFile + '.zst', {force: true});
  }

  // 13. Repeated capture reuse detects tampered destination AND reappearing external file.
  const reuseRoot = path.join(root, 'exp-reuse', 'native');
  const reuseTarget = makeProfile('.codex', path.join(reuseRoot, '.codex'));
  const reuseCapture = createNativeBackupCapture(reuseRoot);
  await backupLocalNative(conv, source, reuseTarget, path.join(root, 'work-reuse-1'), {
    deadline: Date.now() + 30_000,
    requirements: [baseReq()],
    capture: reuseCapture,
  });
  // 13a. External file reappears before second capture reuse -> rejected.
  fs.writeFileSync(externalCacheFile, prefixBuf);
  try {
    await assert.rejects(
      backupLocalNative(conv, source, reuseTarget, path.join(root, 'work-reuse-2'), {
        deadline: Date.now() + 30_000,
        requirements: [baseReq()],
        capture: reuseCapture,
      }),
      /external raw representation still exists/i,
    );
  } finally {
    fs.rmSync(externalCacheFile, {force: true});
  }
  // 13b. Tampering with sealed destination before reuse -> rejected.
  const sealedDest = path.join(reuseTarget.path, 'sessions', '2026', '10', '03', path.basename(rolloutFile));
  const origDest = fs.readFileSync(sealedDest);
  const tamperedDest = Buffer.from(origDest);
  tamperedDest[10] ^= 1;
  fs.writeFileSync(sealedDest, tamperedDest);
  await assert.rejects(
    backupLocalNative(conv, source, reuseTarget, path.join(root, 'work-reuse-3'), {
      deadline: Date.now() + 30_000,
      requirements: [baseReq()],
      capture: reuseCapture,
    }),
    /Sealed native destination changed/i,
  );

  // 14. Ambiguous representations (two .jsonl rollouts for same nativeId in source.path) -> rejected.
  const dupRollout = path.join(rolloutDir, `rollout-2026-10-03T01-00-00-${nativeId}.jsonl`);
  fs.writeFileSync(dupRollout, fullBuf);
  try {
    await assert.rejects(runCase([baseReq()]), /ambiguous/i);
  } finally {
    fs.rmSync(dupRollout, {force: true});
  }
});

test('AUD-04/AUD-06 E2E: backup.py publishes and verifies ZIP for relocated external Codex cache without mutating DB', async () => {
  const root = mkTmp('relocated-e2e-py');
  const cfg: any = {
    testMode: false,
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    runtime: path.join(root, 'runtime'),
    assets: path.join(root, 'assets'),
    projects: path.join(root, 'projects'),
    userRoot: path.join(root, 'profiles'),
    backupRoot: path.join(root, 'backups'),
    kit: path.join(root, 'kit'),
    engineRoot: path.join(root, 'engines'),
    databasePath: path.join(root, 'runtime', 'workspace.sqlite'),
    attachmentsPath: path.join(root, 'work', 'attachments'),
    logsPath: path.join(root, 'runtime', 'logs'),
  };
  for (const dir of [
    cfg.work, cfg.cache, cfg.runtime, cfg.assets, cfg.projects,
    cfg.userRoot, cfg.backupRoot, cfg.kit, cfg.engineRoot, cfg.attachmentsPath, cfg.logsPath,
  ]) {
    fs.mkdirSync(dir, {recursive: true});
  }
  fs.writeFileSync(path.join(cfg.assets, 'index.html'), '<html>ok</html>');

  const nativeId = randomUUID();
  const profileDir = path.join(cfg.userRoot, '.codex');
  const rolloutDir = path.join(profileDir, 'sessions', '2026', '10', '03');
  fs.mkdirSync(rolloutDir, {recursive: true});
  const {line1, line2, line3, line4} = makeRolloutLines(nativeId);
  const prefixBuf = Buffer.from(line1 + line2 + line3, 'utf8');
  const fullBuf = Buffer.from(line1 + line2 + line3 + line4, 'utf8');
  const rolloutFile = path.join(rolloutDir, `rollout-2026-10-03T00-24-35-${nativeId}.jsonl`);
  fs.writeFileSync(rolloutFile, fullBuf);

  // Create Store with a historical external cache harness_native_sources row (nonexistent path).
  const externalCacheDir = path.join(root, 'old-rehearsal-cache', 'native-reading');
  const externalCacheName = 'v2-historical-cache.jsonl';
  const externalCachePath = path.join(externalCacheDir, externalCacheName);
  const dbPath = path.join(cfg.runtime, 'workspace.sqlite');
  const store = new Store(dbPath, {sqliteStorageWrites: false, eventBodyCompression: false});
  let server: http.Server | null = null;
  try {
    const conv = store.create({engine: 'codex', profile: '.codex', cwd: root});
    store.update(conv.id, {nativeId});

    const rootId = 'abcdef1234567890abcdef12';
    const sourceId = sha256('relocated-source');
    const snapNs = 'native:codex:.codex:originals';
    const snapId = `${nativeId}:${sha256(prefixBuf)}`;
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT NOT NULL, profile TEXT NOT NULL, session_id TEXT NOT NULL, project_id TEXT, data TEXT NOT NULL);',
    );
    store.db.prepare("INSERT OR REPLACE INTO harness_store_meta(key,value) VALUES('native_source_roots',?)").run(
      JSON.stringify({version: 1, approvedRoots: {[rootId]: externalCacheDir}}),
    );
    const retainedSnapFile = path.join(cfg.runtime, 'retained-native-snap.jsonl');
    fs.writeFileSync(retainedSnapFile, prefixBuf);
    store.db.prepare(
      'INSERT INTO history_artifacts(namespace,id,kind,metadata_json) VALUES(?,?,?,?)',
    ).run(
      snapNs,
      snapId,
      'native_original',
      JSON.stringify({
        coverage: 'exact_copied_file',
        nativeSnapshot: {
          engine: 'codex',
          profile: '.codex',
          sessionId: nativeId,
          file: retainedSnapFile,
          sourcePath: externalCachePath,
          sourceBytes: prefixBuf.length,
          sha256: sha256(prefixBuf),
        },
      }),
    );
    store.db.prepare(
      'INSERT INTO harness_native_sources(id,engine,profile,session_id,project_id,data) VALUES(?,?,?,?,?,?)',
    ).run(
      sourceId,
      'codex',
      '.codex',
      nativeId,
      conv.project,
      JSON.stringify({
        version: 1,
        id: sourceId,
        status: 'ready',
        rootId,
        relativePath: externalCacheName,
        identity: {engine: 'codex', profile: '.codex', sessionId: nativeId},
        fileIdentity: {dev: '999', ino: '888', birthtimeNs: '777'},
        cursor: {
          offset: prefixBuf.length,
          nextOrdinal: 3,
          header: makeAnchor(prefixBuf, 0, 128),
          boundary: makeAnchor(prefixBuf, prefixBuf.length - 128, 128),
        },
        observation: {bytes: prefixBuf.length, at: '2026-11-10T17:25:33.591Z'},
        snapshotArtifact: {namespace: snapNs, id: snapId},
      }),
    );

    // Verify nativeBackupRequirements produces the relocated requirement as expected.
    const reqs = nativeBackupRequirements(store.db);
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].allowRestoredIdentity, true);
    assert.equal(path.resolve(reqs[0].file), path.resolve(externalCachePath));

    // Spin up minimal manager HTTP endpoint for backup.py and run real backup.py ZIP + restore verification.
    server = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/internal/backup') {
        try {
          let body = '';
          for await (const ch of req) body += ch;
          const parsed = body ? JSON.parse(body) : {};
          const exported = await exportBackup(cfg, store, parsed.recoveryOwner);
          res.writeHead(200, {'content-type': 'application/json', connection: 'close'});
          res.end(JSON.stringify(exported));
        } catch (err: any) {
          res.writeHead(400, {'content-type': 'application/json', connection: 'close'});
          res.end(JSON.stringify({error: String(err?.message || err)}));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    cfg.managerPort = (server.address() as any).port;
    const configFile = path.join(cfg.runtime, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify(cfg));

    const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'C:/Program Files/Python314/python.exe' : 'python3');
    const {stdout} = await promisify(execFile)(
      python,
      ['-B', '-X', 'utf8', 'scripts/backup.py', '--config', configFile],
      {windowsHide: true, timeout: 60_000},
    );
    const receipt = JSON.parse(stdout);
    assert.equal(receipt.accepted, true);
    assert.equal(receipt.localNativeContract, 'v2-original-and-decoded-family');
    assert.equal(receipt.localNativeSnapshots, 1);
    assert.deepEqual(receipt.nativeIds, [nativeId]);
    assert.equal(fs.existsSync(receipt.archive), true);

    // Confirm live harness_native_sources row was NOT mutated.
    const storedRow = store.db.prepare('SELECT data FROM harness_native_sources WHERE id=?').get(sourceId) as any;
    assert.equal(JSON.parse(storedRow.data).rootId, rootId);

    // Confirm isolated restore from the produced ZIP works and can re-export cleanly
    // with zero dependency on the old external cache path.
    const restoredRoot = path.join(root, 'restored-instance');
    await promisify(execFile)(
      python,
      ['-B', '-X', 'utf8', 'scripts/restore.py', '--archive', receipt.archive, '--destination', restoredRoot],
      {windowsHide: true, timeout: 60_000},
    );
    const restoredCfg = JSON.parse(fs.readFileSync(path.join(restoredRoot, 'runtime', 'config.json'), 'utf8'));
    restoredCfg.testMode = false;
    const restoredStore = new Store(restoredCfg.databasePath, {sqliteStorageWrites: false, eventBodyCompression: false});
    try {
      const reExport = await exportBackup(restoredCfg, restoredStore);
      assert(fs.existsSync(path.join(reExport.root, 'manifest.json')));
      assert(fs.existsSync(path.join(reExport.root, 'restore-map.json')));
    } finally {
      restoredStore.close();
    }
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('AUD-05: BackupScheduler applies bounded 15/30/60/120m per-day backoff and resets on success or schedule-day rollover', async (t) => {
  const runtime = mkTmp('scheduler-backoff');
  t.after(() => fs.rmSync(runtime, {recursive: true, force: true}));
  const cfg: any = {
    runtime,
    backupRoot: path.join(runtime, 'archives'),
    backupScheduleEnabled: true,
    testMode: false,
  };
  let now = new Date(2026, 11, 19, 5, 0, 0).getTime();
  let attempts = 0;
  let shouldFail = true;
  const writeReceipt = (receipt: any) =>
    fs.writeFileSync(path.join(runtime, 'last-backup.json'), JSON.stringify(receipt));

  const scheduler = new BackupScheduler(
    cfg,
    async () => {
      attempts++;
      now += 2000; // simulate attempt runtime
      if (shouldFail) throw Error(`HTTP 400 failed attempt ${attempts} tmp=${randomUUID()}`);
      writeReceipt({accepted: true, completedAt: new Date(now).toISOString()});
    },
    () => now,
  );

  // Verify exact backoff ladder: 15m -> 30m -> 60m -> 120m -> 120m (cap).
  const expectedDelays = [15, 30, 60, 120, 120].map((m) => m * 60 * 1000);
  assert.deepEqual([...BACKUP_RETRY_BACKOFF_MS], [15, 30, 60, 120].map((m) => m * 60 * 1000));
  for (let i = 0; i < expectedDelays.length; i++) {
    await scheduler.tick();
    assert.equal(attempts, i + 1);
    assert.equal(scheduler.consecutiveFailures, i + 1);
    assert.equal(scheduler.retryAt, now + expectedDelays[i]);
    assert.match(scheduler.error, /HTTP 400 failed attempt/);

    // Tick 1ms before retryAt must stay idle and preserve visible error.
    now = scheduler.retryAt - 1;
    await scheduler.tick();
    assert.equal(attempts, i + 1);
    assert(scheduler.error.length > 0);

    // Unaccepted, stale, and future receipts must NOT clear backoff or error.
    writeReceipt({accepted: false, completedAt: new Date(now).toISOString()});
    await scheduler.tick();
    assert.equal(attempts, i + 1);
    assert.equal(scheduler.consecutiveFailures, i + 1);

    writeReceipt({accepted: true, completedAt: new Date(now + 86_400_000).toISOString()});
    await scheduler.tick();
    assert.equal(attempts, i + 1);
    assert.equal(scheduler.consecutiveFailures, i + 1);

    writeReceipt({accepted: true, completedAt: new Date(now - 86_400_000).toISOString()});
    await scheduler.tick();
    assert.equal(attempts, i + 1);
    assert.equal(scheduler.consecutiveFailures, i + 1);

    now = scheduler.retryAt;
  }

  // External / competing successful backup satisfies today and immediately resets backoff + error.
  writeReceipt({accepted: true, completedAt: new Date(now).toISOString()});
  await scheduler.tick();
  assert.equal(attempts, expectedDelays.length);
  assert.equal(scheduler.error, '');
  assert.equal(scheduler.retryAt, 0);
  assert.equal(scheduler.consecutiveFailures, 0);

  // Next day after 04:35 starts fresh at 15m backoff on failure.
  now = new Date(2026, 11, 20, 4, 40, 0).getTime();
  await scheduler.tick();
  assert.equal(attempts, expectedDelays.length + 1);
  assert.equal(scheduler.consecutiveFailures, 1);
  assert.equal(scheduler.retryAt, now + 15 * 60 * 1000);

  // Escalate to 30m, then simulate late-night failure spilling 2 minutes past midnight (00:02)
  // followed by missed ticks jumping straight to next day 04:40 -> must reset to 15m!
  now = scheduler.retryAt;
  await scheduler.tick();
  assert.equal(scheduler.consecutiveFailures, 2);
  assert.equal(scheduler.retryAt, now + 30 * 60 * 1000);

  now = new Date(2026, 11, 21, 0, 2, 0).getTime(); // still schedule day 2026-12-20 (< 04:35), satisfied() resets
  await scheduler.tick();
  assert.equal(scheduler.consecutiveFailures, 0);
  assert.equal(scheduler.retryAt, 0);

  // Test direct skipped-tick jump from Dec 21 23:00 (2nd failure spills to Dec 22 00:01)
  // straight to Dec 22 04:40 with zero intermediate ticks: schedule day changed -> resets to 1 (15m)!
  let jumpNow = new Date(2026, 11, 21, 23, 0, 0).getTime();
  let jumpCalls = 0;
  const jumpScheduler = new BackupScheduler(
    cfg,
    async () => {
      jumpCalls++;
      if (jumpCalls === 2) jumpNow = new Date(2026, 11, 22, 0, 1, 0).getTime();
      throw Error('Jump test failure');
    },
    () => jumpNow,
  );
  await jumpScheduler.tick();
  assert.equal(jumpScheduler.consecutiveFailures, 1);
  jumpNow = jumpScheduler.retryAt;
  await jumpScheduler.tick();
  assert.equal(jumpScheduler.consecutiveFailures, 2);
  jumpNow = new Date(2026, 11, 22, 4, 40, 0).getTime();
  await jumpScheduler.tick();
  assert.equal(jumpCalls, 3);
  assert.equal(jumpScheduler.consecutiveFailures, 1);
  assert.equal(jumpScheduler.retryAt, jumpNow + 15 * 60 * 1000);

  // Successful scheduler run clears backoff + error.
  shouldFail = false;
  now = new Date(2026, 11, 23, 5, 0, 0).getTime();
  await scheduler.tick();
  assert.equal(scheduler.error, '');
  assert.equal(scheduler.retryAt, 0);
  assert.equal(scheduler.consecutiveFailures, 0);
});
