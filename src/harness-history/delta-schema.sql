-- Optional offline migration extension; never alters operational tables or their views.
CREATE TABLE IF NOT EXISTS history_delta_heads(
 migration_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,source_fingerprint TEXT NOT NULL,
 target_digest TEXT NOT NULL,plan_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history_delta_receipts(
 migration_id TEXT NOT NULL,request_sha TEXT NOT NULL,revision INTEGER NOT NULL,receipt_json TEXT NOT NULL,
 PRIMARY KEY(migration_id,request_sha)
);
CREATE TABLE IF NOT EXISTS history_delta_source_rows(
 migration_id TEXT NOT NULL,table_name TEXT NOT NULL,row_key_json TEXT NOT NULL,row_sha256 TEXT NOT NULL,
 PRIMARY KEY(migration_id,table_name,row_key_json)
);
CREATE INDEX IF NOT EXISTS history_delta_occurrence_key ON history_delta_source_rows(row_key_json)
 WHERE table_name='history_source_occurrences';
-- Source content identity is separate from the target's current version. A prepared target
-- may already contain additional projections; an unchanged source must never rewind them.
CREATE TABLE IF NOT EXISTS history_delta_source_heads(
 migration_id TEXT NOT NULL,message_namespace TEXT NOT NULL,message_id TEXT NOT NULL,content_sha256 TEXT NOT NULL,
 PRIMARY KEY(migration_id,message_namespace,message_id)
);
CREATE TABLE IF NOT EXISTS history_delta_changes(
 migration_id TEXT NOT NULL,revision INTEGER NOT NULL,table_name TEXT NOT NULL,row_key_json TEXT NOT NULL,
 change_kind TEXT NOT NULL,before_json TEXT,after_json TEXT,
 PRIMARY KEY(migration_id,revision,table_name,row_key_json,change_kind)
);
CREATE TABLE IF NOT EXISTS history_tombstones(
 migration_id TEXT NOT NULL,table_name TEXT NOT NULL,row_key_json TEXT NOT NULL,
 object_namespace TEXT,object_id TEXT,deleted_revision INTEGER NOT NULL,
 source_fingerprint TEXT NOT NULL,previous_row_sha256 TEXT NOT NULL,active INTEGER NOT NULL CHECK(active IN (0,1)),
 restored_revision INTEGER,
 PRIMARY KEY(migration_id,table_name,row_key_json)
);
CREATE INDEX IF NOT EXISTS history_tombstones_lookup ON history_tombstones(table_name,object_namespace,object_id,active);
CREATE TABLE IF NOT EXISTS history_message_heads(
 message_namespace TEXT NOT NULL,message_id TEXT NOT NULL,current_version INTEGER NOT NULL,
 PRIMARY KEY(message_namespace,message_id),
 FOREIGN KEY(message_namespace,message_id,current_version) REFERENCES history_message_versions(message_namespace,message_id,version)
);
INSERT OR IGNORE INTO history_message_heads SELECT message_namespace,message_id,max(version)
 FROM history_message_versions GROUP BY message_namespace,message_id;
CREATE TRIGGER IF NOT EXISTS history_message_head_insert AFTER INSERT ON history_message_versions BEGIN
 INSERT INTO history_message_heads VALUES(NEW.message_namespace,NEW.message_id,NEW.version)
 ON CONFLICT(message_namespace,message_id) DO UPDATE SET current_version=max(current_version,excluded.current_version);
END;
DROP VIEW IF EXISTS history_current_messages;
CREATE VIEW history_current_messages AS SELECT m.*,v.version,v.blocks_json,v.completeness,v.edited_at
FROM history_messages m JOIN history_resolved_message_versions v ON v.message_namespace=m.namespace AND v.message_id=m.id
JOIN history_message_heads h ON h.message_namespace=m.namespace AND h.message_id=m.id AND h.current_version=v.version;
