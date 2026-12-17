import type {DatabaseSync} from 'node:sqlite';

/** Canonical DDL for idempotent switch-engine receipts. */
export const SWITCH_ENGINE_RECEIPTS_DDL =
  'CREATE TABLE IF NOT EXISTS switch_engine_receipts(conversation_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (conversation_id, operation_id))';

export const RECEIPT_TABLES_DDL = `${SWITCH_ENGINE_RECEIPTS_DDL};`;

export function ensureSwitchEngineReceiptsTable(db: DatabaseSync): void {
  db.exec(SWITCH_ENGINE_RECEIPTS_DDL);
}

export function ensureAllReceiptTables(db: DatabaseSync): void {
  db.exec(RECEIPT_TABLES_DDL);
}
