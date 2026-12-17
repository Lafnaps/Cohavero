export interface LanePresentation {
  entityId: string | null;
  projectId: string;
  projectName: string;
  slug: string;
  title: string;
  displayName: string;
  recipientAliases: string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normId(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function laneIdUI(ref?: {id?: string | null; entityId?: string | null; [key: string]: any} | null): string | null {
  if (!ref) return null;
  if ('entityId' in ref) return normId(ref.entityId ?? null);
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
  return normId(ref.id ?? null);
}

export function sameLaneUI(
  a?: {id?: string | null; entityId?: string | null; project?: string | null; entity?: string | null} | null,
  b?: {id?: string | null; entityId?: string | null; project?: string | null; entity?: string | null} | null,
): boolean {
  if (!a || !b) return false;
  const aId = laneIdUI(a);
  const bId = laneIdUI(b);
  if (aId && bId) return aId === bId;
  return !!(a.entity && b.entity && a.project === b.project && a.entity === b.entity);
}

/**
 * Single canonical UI resolver for lane display title and historical mail aliases.
 * Resolves strictly by entityId first (surviving both title and slug renames),
 * falling back to (project, entity) only for legacy records without entityId.
 */
export function resolveLanePresentation(
  target: {id?: string | null; entityId?: string | null; project?: string | null; entity?: string | null; title?: string | null; engine?: string | null} | null | undefined,
  projects: ReadonlyArray<{id: string; name?: string; entities?: ReadonlyArray<any>}> = [],
  directory: ReadonlyArray<{id: string; project?: string; entity?: string; title?: string; aliases?: string[]}> = [],
  fallbackLabel = '',
): LanePresentation {
  const targetId = normId(target?.entityId ?? (target && 'engines' in target ? target.id : null));
  const projectId = String(target?.project || '');
  const projectObj = projects.find((p) => p.id === projectId);
  const projectName = projectObj?.name?.trim() || projectId;

  let spec: any = null;
  if (targetId) {
    for (const p of projects) {
      const hit = (p.entities || []).find((e: any) => normId(e.id) === targetId);
      if (hit) {
        spec = hit;
        break;
      }
    }
  }
  if (!spec && projectObj && target?.entity) {
    spec = (projectObj.entities || []).find((e: any) => e.entity === target.entity) || null;
  }

  const dirEntry =
    (targetId ? directory.find((d) => normId(d.id) === targetId) : undefined) ??
    (projectId && target?.entity ? directory.find((d) => d.project === projectId && d.entity === target.entity) : undefined);

  const entityId = normId(spec?.id ?? dirEntry?.id ?? targetId);
  const slug = String(spec?.entity || dirEntry?.entity || target?.entity || '');
  const title = String(spec?.title?.trim() || dirEntry?.title?.trim() || (spec ? spec.entity : '') || target?.entity || '').trim();
  const displayName = title || slug || fallbackLabel;

  const aliases = new Set<string>();
  const addPair = (p: string, e: string) => {
    if (p && e) aliases.add(`${p}/${e}`);
    if (e) aliases.add(e);
  };
  if (slug) {
    addPair(projectId, slug);
    if (projectName && projectName !== projectId) addPair(projectName, slug);
  }
  if (target?.entity && target.entity !== slug) {
    addPair(projectId, target.entity);
    if (projectName && projectName !== projectId) addPair(projectName, target.entity);
  }
  for (const a of dirEntry?.aliases || []) {
    if (typeof a === 'string' && a.trim()) {
      aliases.add(a.trim());
      const slash = a.lastIndexOf('/');
      if (slash >= 0) {
        const leaf = a.slice(slash + 1).trim();
        if (leaf) aliases.add(leaf);
        if (projectName && leaf) aliases.add(`${projectName}/${leaf}`);
      }
    }
  }
  for (const a of (spec?.aliases || []) as string[]) {
    if (typeof a === 'string' && a.trim()) aliases.add(a.trim());
  }

  return {
    entityId,
    projectId,
    projectName,
    slug,
    title: title || slug,
    displayName,
    recipientAliases: [...aliases],
  };
}

/**
 * Resolve any sender/recipient address (UUID, project/slug, alias, or display string)
 * to its current human display title when known in the live catalog/directory.
 */
export function resolvePeerDisplayName(
  rawAddress: string | undefined,
  entityIdHint: string | undefined,
  projects: ReadonlyArray<{id: string; name?: string; entities?: ReadonlyArray<any>}> = [],
  directory: ReadonlyArray<{id: string; project?: string; entity?: string; title?: string; aliases?: string[]}> = [],
): string | null {
  const id = normId(entityIdHint) ?? normId(rawAddress);
  if (id) {
    const resolved = resolveLanePresentation({entityId: id}, projects, directory);
    if (resolved.displayName) return resolved.displayName;
  }
  const needle = (rawAddress || '').trim().toLowerCase();
  if (!needle) return null;
  for (const d of directory) {
    const direct = `${d.project || ''}/${d.entity || ''}`.toLowerCase();
    if (direct === needle || (d.aliases || []).some((a) => a.toLowerCase() === needle)) {
      const resolved = resolveLanePresentation({entityId: d.id, project: d.project, entity: d.entity}, projects, directory);
      if (resolved.displayName) return resolved.displayName;
    }
  }
  for (const p of projects) {
    for (const e of p.entities || []) {
      const byId = `${p.id}/${e.entity}`.toLowerCase();
      const byName = p.name ? `${p.name}/${e.entity}`.toLowerCase() : '';
      if (needle === byId || (byName && needle === byName)) {
        return String(e.title?.trim() || e.entity);
      }
    }
  }
  return null;
}
