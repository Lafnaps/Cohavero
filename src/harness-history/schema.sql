-- History contract v0.1.1. Apply to an isolated migration target, never live by import side effect.
-- No PRAGMA user_version: Delivery owns the shared database schema version.
PRAGMA foreign_keys = ON;
CREATE TABLE history_contract_versions (
  contract TEXT PRIMARY KEY, version TEXT NOT NULL
);
INSERT INTO history_contract_versions VALUES ('cohavero.history','0.1.1');
CREATE TABLE history_artifacts (
  namespace TEXT NOT NULL CHECK(length(namespace)>0),
  id TEXT NOT NULL CHECK(length(id)>0),
  kind TEXT NOT NULL CHECK(kind IN ('attachment','image','source_snapshot','event_body','native_original')),
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json) AND json_type(metadata_json)='object'),
  PRIMARY KEY(namespace,id)
);
CREATE TABLE history_projects (
  project_id TEXT PRIMARY KEY CHECK(length(project_id)=36),
  name TEXT NOT NULL CHECK(length(name)>0),
  description TEXT NOT NULL DEFAULT '',
  manifest_revision TEXT NOT NULL,
  manifest_source TEXT NOT NULL,
  manifest_source_hash TEXT
);
CREATE TABLE history_conversations (
  namespace TEXT NOT NULL CHECK(length(namespace)>0),
  id TEXT NOT NULL CHECK(length(id)>0),
  project_id TEXT NOT NULL REFERENCES history_projects(project_id),
  entity_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(namespace,id)
);
CREATE INDEX history_conversations_project ON history_conversations(project_id,namespace,id);
CREATE TABLE history_project_links (
 project_id TEXT NOT NULL REFERENCES history_projects(project_id),
 conversation_namespace TEXT NOT NULL,conversation_id TEXT NOT NULL,evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
 PRIMARY KEY(project_id,conversation_namespace,conversation_id),
 FOREIGN KEY(conversation_namespace,conversation_id) REFERENCES history_conversations(namespace,id)
);
INSERT INTO history_contract_versions VALUES ('cohavero.history.shared-links','0.1.0');
CREATE TABLE history_messages (
  namespace TEXT NOT NULL CHECK(length(namespace)>0),
  id TEXT NOT NULL CHECK(length(id)>0),
  conversation_namespace TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position>=0),
  kind TEXT NOT NULL CHECK(kind IN ('user','assistant','progress','tool','system')),
  author_id TEXT,
  source_created_at TEXT,
  received_at TEXT,
  PRIMARY KEY(namespace,id),
  UNIQUE(conversation_namespace,conversation_id,position),
  FOREIGN KEY(conversation_namespace,conversation_id)
    REFERENCES history_conversations(namespace,id)
);
CREATE INDEX history_messages_page ON history_messages(conversation_namespace,conversation_id,position);
CREATE TABLE history_message_versions (
  message_namespace TEXT NOT NULL,
  message_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>=1),
  blocks_json TEXT NOT NULL CHECK(json_valid(blocks_json) AND json_type(blocks_json)='array'),
  edited_at TEXT,
  completeness TEXT NOT NULL CHECK(completeness IN ('complete','partial','unknown')),
  PRIMARY KEY(message_namespace,message_id,version),
  FOREIGN KEY(message_namespace,message_id) REFERENCES history_messages(namespace,id)
);
CREATE TABLE history_source_occurrences (
  source_namespace TEXT NOT NULL CHECK(length(source_namespace)>0),
  occurrence_id TEXT NOT NULL CHECK(length(occurrence_id)>0),
  message_namespace TEXT NOT NULL,
  message_id TEXT NOT NULL,
  message_version INTEGER NOT NULL,
  source_surface TEXT NOT NULL,
  source_session_id TEXT,
  source_message_id TEXT,
  source_ordinal INTEGER CHECK(source_ordinal>=0),
  observed_at TEXT,
  identity_evidence TEXT NOT NULL CHECK(length(identity_evidence)>0),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json)='object'),
  PRIMARY KEY(source_namespace,occurrence_id),
  FOREIGN KEY(message_namespace,message_id,message_version)
    REFERENCES history_message_versions(message_namespace,message_id,version)
);
CREATE INDEX history_sources_message ON history_source_occurrences(message_namespace,message_id,message_version);
CREATE TABLE history_reply_links (
  response_namespace TEXT NOT NULL, response_id TEXT NOT NULL, response_version INTEGER NOT NULL,
  input_namespace TEXT NOT NULL, input_id TEXT NOT NULL, input_version INTEGER NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN ('answers','incorporates')),
  evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('protocol','agent_attribution','owner_assertion','inferred')),
  evidence_ref TEXT NOT NULL CHECK(length(evidence_ref)>0),
  PRIMARY KEY(response_namespace,response_id,response_version,input_namespace,input_id,input_version,relation),
  FOREIGN KEY(response_namespace,response_id,response_version)
    REFERENCES history_message_versions(message_namespace,message_id,version),
  FOREIGN KEY(input_namespace,input_id,input_version)
    REFERENCES history_message_versions(message_namespace,message_id,version)
);
CREATE INDEX history_replies_input ON history_reply_links(input_namespace,input_id,input_version);
CREATE TABLE history_observations (
  namespace TEXT NOT NULL CHECK(length(namespace)>0),
  id TEXT NOT NULL CHECK(length(id)>0),
  conversation_namespace TEXT NOT NULL, conversation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('delivery','human_viewed','run','tool','usage','context_snapshot','compaction','context_bundle','error','legacy_event')),
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('message','session','turn','request','attempt','tool','bundle','agent_tree','account')),
  scope_namespace TEXT NOT NULL, scope_id TEXT NOT NULL,
  observed_at TEXT,
  source_surface TEXT NOT NULL, adapter_version TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND json_type(payload_json)='object'),
  PRIMARY KEY(namespace,id),
  FOREIGN KEY(conversation_namespace,conversation_id)
    REFERENCES history_conversations(namespace,id)
);
CREATE INDEX history_observations_scope ON history_observations(scope_kind,scope_namespace,scope_id,kind);
-- The implicit rowid suffix provides the existing observation cursor order.
CREATE INDEX history_observations_conversation ON history_observations(conversation_namespace,conversation_id)
 WHERE kind NOT IN ('legacy_event','tool');
CREATE VIEW history_current_messages AS
SELECT m.*,v.version,v.blocks_json,v.completeness,v.edited_at
FROM history_messages m JOIN history_message_versions v
 ON v.message_namespace=m.namespace AND v.message_id=m.id
WHERE v.version=(SELECT max(v2.version) FROM history_message_versions v2
 WHERE v2.message_namespace=m.namespace AND v2.message_id=m.id);
