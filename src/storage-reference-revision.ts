import type {DatabaseSync} from 'node:sqlite';

const tableExists = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';

function listLegacyStorageRefTriggers(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'storage_refs_%' ORDER BY name")
      .all() as Array<{name: string}>
  ).map((r) => r.name);
}

/**
 * Installs the lightweight explicit `storage_reference_revision` counter and retires
 * all 30 legacy recursive `json_tree()` `storage_refs_*` triggers (SEQ 114 Phase 3C).
 *
 * When the table already exists and 0 legacy triggers remain, performs ZERO SQLite writes
 * (0 WAL bytes on clean manager restart).
 */
export function installStorageReferenceRevision(db: DatabaseSync): {droppedTriggers: number} {
  const hasTable = tableExists(db, 'storage_reference_revision');
  const legacyTriggers = listLegacyStorageRefTriggers(db);
  if (hasTable && legacyTriggers.length === 0) {
    return {droppedTriggers: 0};
  }
  db.exec('SAVEPOINT storage_reference_install');
  try {
    if (!hasTable) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS storage_reference_revision(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL CHECK(revision>=0));' +
          'INSERT OR IGNORE INTO storage_reference_revision VALUES(1,0)',
      );
    }
    for (const name of legacyTriggers) {
      db.exec('DROP TRIGGER ' + quote(name));
    }
    if (legacyTriggers.length > 0) {
      db.exec('UPDATE storage_reference_revision SET revision=revision+1 WHERE id=1');
    }
    db.exec('RELEASE storage_reference_install');
    return {droppedTriggers: legacyTriggers.length};
  } catch (error) {
    db.exec('ROLLBACK TO storage_reference_install; RELEASE storage_reference_install');
    throw error;
  }
}

/**
 * Explicit O(1) counter bump called at real storage-reference mutation sites
 * (`attachments`, `history_artifacts`, `history_native_archives`, `storage_content_store`,
 * `storage_cold_store`, etc.) in place of hot-path recursive `json_tree()` triggers.
 */
export function bumpStorageReferenceRevision(db: DatabaseSync): void {
  if (!tableExists(db, 'storage_reference_revision')) return;
  db.exec('UPDATE storage_reference_revision SET revision=revision+1 WHERE id=1');
}

export type StorageReferenceRevision = {
  version: 2;
  revision: number;
  schemaVersion: number;
  coverage: 'explicit-write-counter-v2';
};

export function storageReferenceRevision(db: DatabaseSync): StorageReferenceRevision {
  if (!tableExists(db, 'storage_reference_revision')) {
    throw Error('Storage reference revision is not installed');
  }
  const legacy = listLegacyStorageRefTriggers(db);
  if (legacy.length > 0) {
    throw Error('Legacy storage_refs_* trigger coverage still present: ' + legacy[0]);
  }
  const schemaVersion = Number((db.prepare('PRAGMA schema_version').get() as any).schema_version);
  const row = db.prepare('SELECT revision FROM storage_reference_revision WHERE id=1').get() as any;
  if (!Number.isSafeInteger(row?.revision) || row.revision < 0) {
    throw Error('Invalid storage reference revision');
  }
  return {
    version: 2,
    revision: row.revision,
    schemaVersion,
    coverage: 'explicit-write-counter-v2',
  };
}
