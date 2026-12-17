-- Explicit offline index installation for an existing canonical database.
-- Readers and repository constructors never execute schema changes.
-- A normal SQLite index includes the rowid after these conversation keys.
CREATE INDEX IF NOT EXISTS history_observations_conversation
 ON history_observations(conversation_namespace,conversation_id)
 WHERE kind NOT IN ('legacy_event','tool');
CREATE INDEX IF NOT EXISTS history_delta_occurrence_key
 ON history_delta_source_rows(row_key_json)
 WHERE table_name='history_source_occurrences';
