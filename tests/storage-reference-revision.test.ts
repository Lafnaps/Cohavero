import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {
  bumpStorageReferenceRevision,
  installStorageReferenceRevision,
  storageReferenceRevision,
} from '../src/storage-reference-revision.ts';

const root = process.env.AW_TEST_ROOT!;
assert(root && path.isAbsolute(root));
fs.mkdirSync(root, {recursive: true});

function fixture(t: any) {
  const file = path.join(fs.mkdtempSync(path.join(root, 'ref-revision-')), 'db.sqlite');
  const db = new DatabaseSync(file);
  const other = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);
    CREATE TABLE events(seq INTEGER PRIMARY KEY,conversation_id TEXT,body TEXT,title TEXT);
    CREATE TABLE attachments(id TEXT PRIMARY KEY,data TEXT);
    CREATE TABLE unrelated(id TEXT,data TEXT)`);
  other.exec('PRAGMA busy_timeout=0');
  installStorageReferenceRevision(db);
  t.after(() => {
    try { other.close(); } catch {}
    try { db.close(); } catch {}
  });
  return {file, db, other};
}

test('SEQ114-3C: explicit storage reference counter installs 0 json_tree triggers, bumps O(1), and retires legacy storage_refs_* triggers with 0 WAL on clean reopen', (t) => {
  const {file, db, other} = fixture(t);
  const triggerCount = (
    db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'storage_refs_%'").get() as any
  ).n;
  assert.equal(triggerCount, 0, 'fresh install must create 0 storage_refs_* triggers');

  const token0 = storageReferenceRevision(db);
  assert.equal(token0.version, 2);
  assert.equal(token0.coverage, 'explicit-write-counter-v2');

  // Hot-path unrelated / events writes do NOT execute any json_tree trigger or bump revision
  other.exec("INSERT INTO unrelated VALUES('read/hold/ACK','UNKNOWN/noReplay'); INSERT INTO events VALUES(1,'chat','{}','progress')");
  assert.deepEqual(storageReferenceRevision(db), token0);

  // Explicit bump advances revision cleanly across connections
  bumpStorageReferenceRevision(other);
  const token1 = storageReferenceRevision(db);
  assert.equal(token1.revision, token0.revision + 1);

  // Injecting a legacy storage_refs_* trigger is caught by storageReferenceRevision() and retired by installStorageReferenceRevision()
  db.exec('CREATE TRIGGER storage_refs_attachments_insert AFTER INSERT ON attachments BEGIN SELECT 1; END');
  assert.throws(() => storageReferenceRevision(db), /coverage/i);
  const retired = installStorageReferenceRevision(db);
  assert.equal(retired.droppedTriggers, 1);
  const token2 = storageReferenceRevision(db);
  assert.equal(token2.revision, token1.revision + 1);

  // Clean idempotent reinstall emits 0 writes and 0 WAL bytes
  other.close();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const preWal = fs.existsSync(file + '-wal') ? fs.statSync(file + '-wal').size : 0;
  assert.equal(preWal, 0);
  const noop = installStorageReferenceRevision(db);
  assert.equal(noop.droppedTriggers, 0);
  assert.deepEqual(storageReferenceRevision(db), token2);
  const postWal = fs.existsSync(file + '-wal') ? fs.statSync(file + '-wal').size : 0;
  assert.equal(postWal, 0, 'clean installStorageReferenceRevision must emit 0 WAL bytes');
});

test('SEQ114-3C: snapshot isolation, BEGIN IMMEDIATE exclusion, and DDL schemaVersion detection work without triggers', (t) => {
  const {db, other} = fixture(t);
  db.exec('BEGIN');
  const snapshot = storageReferenceRevision(db);
  bumpStorageReferenceRevision(other);
  assert.deepEqual(storageReferenceRevision(db), snapshot);
  db.exec('ROLLBACK');
  assert.notDeepEqual(storageReferenceRevision(db), snapshot);

  const fresh = storageReferenceRevision(db);
  db.exec('BEGIN IMMEDIATE');
  assert.deepEqual(storageReferenceRevision(db), fresh);
  assert.throws(() => bumpStorageReferenceRevision(other), /locked|busy/i);
  db.exec('ROLLBACK');

  db.exec('CREATE TABLE future_reference_consumer(id TEXT)');
  assert.notEqual(storageReferenceRevision(db).schemaVersion, fresh.schemaVersion);
});
