import type {Conversation, EntitySpec} from './types.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LaneRef {
  id?: string | null;
  entityId?: string | null;
  project?: string | null;
  entity?: string | null;
}

export function normalizeEntityId(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || !UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function laneEntityId(ref?: LaneRef | null): string | null {
  if (!ref) return null;
  if ('entityId' in ref) return normalizeEntityId(ref.entityId ?? null);
  // Conversation/message/attention objects use `.id` for their own record UUID, NOT entityId!
  if (
    'engine' in ref ||
    'profile' in ref ||
    'createdAt' in ref ||
    'conversationId' in ref ||
    'status' in ref ||
    'topic' in ref
  ) {
    return null;
  }
  return normalizeEntityId(ref.id ?? null);
}

/**
 * Canonical lane identity comparison.
 * - When both sides have a valid UUID entityId, compares UUIDs strictly (survives slug/title renames).
 * - When only one or neither side has an entityId (legacy rows before backfill), falls back to (project, entity)
 *   only for named lanes (never matches personal chats).
 */
export function sameLane(a?: LaneRef | null, b?: LaneRef | null): boolean {
  if (!a || !b) return false;
  const aId = laneEntityId(a);
  const bId = laneEntityId(b);
  if (aId && bId) return aId === bId;
  const aEntity = typeof a.entity === 'string' ? a.entity : '';
  const bEntity = typeof b.entity === 'string' ? b.entity : '';
  if (!aEntity || !bEntity) return false;
  return a.project === b.project && aEntity === bEntity;
}

/**
 * Resolve a single EntitySpec by immutable entityId first, with legacy (project, entity) fallback
 * only when entityId is absent. Throws 409 if multiple specs claim the same entityId.
 */
export function findEntitySpec(
  specs: readonly EntitySpec[],
  ref: LaneRef,
): EntitySpec | undefined {
  const id = laneEntityId(ref);
  if (id) {
    const byId = specs.filter((s) => normalizeEntityId(s.id) === id);
    if (byId.length > 1) {
      throw Object.assign(Error(`Multiple charters claim the same entity_id: ${id}`), {status: 409});
    }
    if (byId.length === 1) return byId[0];
    // Do NOT silently fall back to (project, entity) if an explicit entityId was requested
    // and matched a different entity with the same name!
    if (ref.project && ref.entity) {
      const legacy = specs.find((s) => s.project === ref.project && s.entity === ref.entity && !normalizeEntityId(s.id));
      return legacy;
    }
    return undefined;
  }
  if (!ref.project || !ref.entity) return undefined;
  return specs.find((s) => s.project === ref.project && s.entity === ref.entity);
}

export function legacyPolicyKey(project: string, entity: string): string {
  return JSON.stringify([project, entity]);
}

export function canonicalPolicyKey(ref: {id?: string | null; entityId?: string | null; project: string; entity: string}): string {
  return laneEntityId(ref) ?? legacyPolicyKey(ref.project, ref.entity);
}

export function isNamedLane(c?: Pick<Conversation, 'entity' | 'entityId'> | null): boolean {
  return !!(c && (normalizeEntityId(c.entityId) || (typeof c.entity === 'string' && c.entity.length > 0)));
}
