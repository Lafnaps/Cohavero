/**
 * Lightweight UI display-name registry for entities in workspace.sqlite.
 * Replaces charter/slug/RUN-kit file renaming with a single
 * SQLite row update: zero vault writes, immutable entity_id & slug, safe even
 * while a lane is running.
 */
import type {DatabaseSync} from 'node:sqlite';
import type {Config} from './config.ts';
import type {Store} from './store.ts';
import {entities} from './catalog.ts';
import {findEntitySpec, normalizeEntityId, sameLane} from './lane-identity.ts';

const badRequest = (msg: string, status = 400) => Object.assign(Error(msg), {status, notAccepted: true});

export function installEntityDisplayNames(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_display_names(
      entity_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export function validateDisplayName(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw badRequest('Lane display name must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 120 || /[\x00-\x1f]/.test(trimmed)) {
    throw badRequest('Lane display name must be a single line up to 120 printable characters');
  }
  return trimmed;
}

export function readEntityDisplayNames(db: DatabaseSync): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const rows = db
      .prepare('SELECT entity_id, display_name FROM entity_display_names')
      .all() as Array<{entity_id: string; display_name: string}>;
    for (const row of rows) {
      const id = normalizeEntityId(row.entity_id);
      if (id && typeof row.display_name === 'string' && row.display_name.trim()) {
        map.set(id, row.display_name.trim());
      }
    }
  } catch {
    // Table may not exist in minimal unit-test SQLite fixtures.
  }
  return map;
}

export function applyEntityDisplayNames<T extends {id?: string; title?: string}>(
  displayNames: Map<string, string>,
  items: T[],
): T[] {
  if (!displayNames.size) return items;
  return items.map((item) => {
    const id = normalizeEntityId(item.id);
    const custom = id ? displayNames.get(id) : undefined;
    return custom ? {...item, title: custom} : item;
  });
}

export interface SetEntityDisplayNameResult {
  ok: true;
  mode: 'display_name';
  entityId: string;
  project: string;
  entity: string;
  displayName: string | null;
  effectiveTitle: string;
  charterTitle: string;
  updatedConversations: number;
}

export function setEntityDisplayName(
  cfg: Config,
  store: Store,
  rawEntityId: string,
  input: {displayName?: unknown; title?: unknown; reset?: unknown},
): SetEntityDisplayNameResult {
  const entityId = normalizeEntityId(rawEntityId);
  if (!entityId) throw badRequest('Invalid lane UUID', 400);
  const spec = findEntitySpec(entities(cfg), {entityId});
  if (!spec || !spec.id) throw badRequest('Lane not found', 404);

  const specId = spec.id;
  const rawValue = input.reset === true ? null : input.displayName !== undefined ? input.displayName : input.title;
  const custom = validateDisplayName(rawValue);
  const charterTitle = spec.title || spec.entity;
  const effectiveTitle = custom || charterTitle;
  const now = new Date().toISOString();

  installEntityDisplayNames(store.db);

  let updatedConversations = 0;
  store.transaction(() => {
    if (custom) {
      store.db
        .prepare(
          'INSERT INTO entity_display_names(entity_id, display_name, updated_at) VALUES(?,?,?) ' +
            'ON CONFLICT(entity_id) DO UPDATE SET display_name=excluded.display_name, updated_at=excluded.updated_at',
        )
        .run(entityId, custom, now);
    } else {
      store.db.prepare('DELETE FROM entity_display_names WHERE entity_id=?').run(entityId);
    }

    for (const c of store.conversations()) {
      if (c.released) continue;
      if (!sameLane(c, {entityId: spec.id, project: spec.project, entity: spec.entity})) continue;
      if (c.title !== effectiveTitle) {
        store.update(c.id, {title: effectiveTitle});
        updatedConversations += 1;
      }
    }

    try {
      const row = store.db
        .prepare('SELECT data FROM workspace_entities WHERE id=?')
        .get(specId) as {data?: string} | undefined;
      if (row?.data) {
        const parsed = JSON.parse(row.data);
        if (parsed.title !== effectiveTitle) {
          parsed.title = effectiveTitle;
          store.db.prepare('UPDATE workspace_entities SET data=? WHERE id=?').run(JSON.stringify(parsed), specId);
        }
      }
    } catch {
      // workspace_entities table may not exist in isolated Store fixtures.
    }
  });

  return {
    ok: true,
    mode: 'display_name',
    entityId: spec.id,
    project: spec.project,
    entity: spec.entity,
    displayName: custom,
    effectiveTitle,
    charterTitle,
    updatedConversations,
  };
}
