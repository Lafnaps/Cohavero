import type http from 'node:http';
import type {Config} from '../config.ts';
import type {Store} from '../store.ts';
import type {EntitySpec} from '../types.ts';
import {json} from '../http.ts';
import {entities} from '../catalog.ts';
import {findEntitySpec, normalizeEntityId} from '../lane-identity.ts';
import {ProjectManifestError} from '../harness-runtime/project-manifest.ts';
import {
  HarnessStorageError,
  createRule,
  createSkill,
  deleteRule,
  deleteSkill,
  deleteSkillCompanionFile,
  laneHarnessRoot,
  projectHarnessRoot,
  listSharedKbTopics,
  readPolicy,
  readScopeCollection,
  readSkillCompanionFile,
  savePolicy,
  saveSkillCompanionFile,
  updateRule,
  updateSkill,
  vaultHarnessRoot,
} from './storage.ts';
import {resolveHarnessPreview} from './resolver.ts';
import {HARNESS_ENGINES, type HarnessEngine, type HarnessScope} from './types.ts';

export interface HarnessRouteDeps {
  cfg: Config;
  store: Store;
  body: (req: http.IncomingMessage) => Promise<any>;
  onHarnessMutated?: (scope: HarnessScope, targetId?: string) => Promise<void> | void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HarnessStorageError('invalid_path', 400, 'Invalid URL segment encoding');
  }
}

function sendError(res: http.ServerResponse, error: unknown): true {
  if (error instanceof HarnessStorageError || error instanceof ProjectManifestError) {
    json(res, error.status, {error: error.message, code: error.code});
    return true;
  }
  const err = error as any;
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 400;
  json(res, status, {error: err?.message || 'Harness operation failed', code: err?.code || 'harness_error'});
  return true;
}

function resolveEntityOrThrow(cfg: Config, rawEntityId: string): EntitySpec {
  const entityId = normalizeEntityId(rawEntityId);
  const spec = entityId ? findEntitySpec(entities(cfg), {entityId}) : undefined;
  if (!spec) {
    throw new HarnessStorageError('entity_not_found', 404, 'Lane not found');
  }
  return spec;
}

async function handleScopedResource(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  tail: string[],
  scope: HarnessScope,
  scopeRoot: string,
  targetId: string | undefined,
  deps: HarnessRouteDeps,
): Promise<boolean> {
  const method = req.method || 'GET';

  // /rules
  if (tail.length === 1 && tail[0] === 'rules' && method === 'POST') {
    const created = createRule(scopeRoot, scope, await deps.body(req));
    await deps.onHarnessMutated?.(scope, targetId);
    json(res, 201, {rule: created});
    return true;
  }

  // /rules/:id
  if (tail.length === 2 && tail[0] === 'rules') {
    const ruleId = decodeSegment(tail[1]);
    if (method === 'PUT') {
      const updated = updateRule(scopeRoot, scope, ruleId, await deps.body(req));
      await deps.onHarnessMutated?.(scope, targetId);
      json(res, 200, {rule: updated});
      return true;
    }
    if (method === 'DELETE') {
      const expectedHash = url.searchParams.get('expectedHash') || undefined;
      const result = deleteRule(scopeRoot, ruleId, expectedHash);
      await deps.onHarnessMutated?.(scope, targetId);
      json(res, 200, result);
      return true;
    }
  }

  // /skills
  if (tail.length === 1 && tail[0] === 'skills' && method === 'POST') {
    const created = createSkill(scopeRoot, scope, await deps.body(req));
    await deps.onHarnessMutated?.(scope, targetId);
    json(res, 201, {skill: created});
    return true;
  }

  // /skills/:name
  if (tail.length === 2 && tail[0] === 'skills') {
    const skillName = decodeSegment(tail[1]);
    if (method === 'PUT') {
      const updated = updateSkill(scopeRoot, scope, skillName, await deps.body(req));
      await deps.onHarnessMutated?.(scope, targetId);
      json(res, 200, {skill: updated});
      return true;
    }
    if (method === 'DELETE') {
      const expectedHash = url.searchParams.get('expectedHash') || undefined;
      const result = deleteSkill(scopeRoot, skillName, expectedHash);
      await deps.onHarnessMutated?.(scope, targetId);
      json(res, 200, result);
      return true;
    }
  }

  // /skills/:name/file
  if (tail.length === 3 && tail[0] === 'skills' && tail[2] === 'file') {
    const skillName = decodeSegment(tail[1]);
    if (method === 'GET') {
      const relPath = url.searchParams.get('path') || '';
      json(res, 200, readSkillCompanionFile(scopeRoot, skillName, relPath));
      return true;
    }
    if (method === 'PUT') {
      const saved = saveSkillCompanionFile(scopeRoot, skillName, await deps.body(req));
      await deps.onHarnessMutated?.(scope, targetId);
      json(res, 200, saved);
      return true;
    }
    if (method === 'DELETE') {
      const relPath = url.searchParams.get('path') || '';
      const expectedHash = url.searchParams.get('expectedHash') || undefined;
      const result = deleteSkillCompanionFile(scopeRoot, skillName, relPath, expectedHash);
      await deps.onHarnessMutated?.(scope, targetId);
      json(res, 200, result);
      return true;
    }
  }

  return false;
}

export async function handleHarnessRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  parts: string[],
  deps: HarnessRouteDeps,
): Promise<boolean> {
  if (parts[0] !== 'api' || parts[1] !== 'harness') return false;
  res.setHeader('Cache-Control', 'no-store');
  const method = req.method || 'GET';

  try {
    // --- Global scope: /api/harness/global ---
    if (parts[2] === 'global') {
      const globalRoot = vaultHarnessRoot(deps.cfg);
      if (parts.length === 3 && method === 'GET') {
        const col = readScopeCollection(globalRoot, 'global');
        json(res, 200, {
          scope: 'global',
          availableSharedKbTopics: listSharedKbTopics(deps.cfg),
          storageDir: globalRoot,
          rules: col.rules,
          skills: col.skills,
          warnings: col.warnings,
        });
        return true;
      }
      const handled = await handleScopedResource(req, res, url, parts.slice(3), 'global', globalRoot, undefined, deps);
      if (handled) return true;
      json(res, 404, {error: 'Harness route (global) not found'});
      return true;
    }

    // --- Project scope: /api/harness/projects/:projectId ---
    if (parts[2] === 'projects' && parts.length >= 4) {
      const projectId = decodeSegment(parts[3]);
      if (!UUID_RE.test(projectId)) {
        throw new HarnessStorageError('invalid_project_id', 400, 'Invalid project UUID');
      }
      const {harnessRoot: projRoot} = projectHarnessRoot(deps.cfg, projectId);

      if (parts.length === 4 && method === 'GET') {
        const globalRoot = vaultHarnessRoot(deps.cfg);
        const globalCol = readScopeCollection(globalRoot, 'global');
        const projectCol = readScopeCollection(projRoot, 'project');
        const policyRead = readPolicy(projRoot, 'project');
        const warnings = [...globalCol.warnings, ...projectCol.warnings, ...(policyRead.warning ? [policyRead.warning] : [])];
        json(res, 200, {
          scope: 'project',
          projectId,
          availableSharedKbTopics: listSharedKbTopics(deps.cfg),
          storageDir: projRoot,
          policy: policyRead.policy,
          rules: projectCol.rules,
          skills: projectCol.skills,
          inheritedGlobal: {rules: globalCol.rules, skills: globalCol.skills},
          warnings,
        });
        return true;
      }

      if (parts.length === 5 && parts[4] === 'policy' && method === 'PUT') {
        const saved = savePolicy(projRoot, 'project', await deps.body(req));
        await deps.onHarnessMutated?.('project', projectId);
        json(res, 200, {policy: saved});
        return true;
      }

      const handled = await handleScopedResource(req, res, url, parts.slice(4), 'project', projRoot, projectId, deps);
      if (handled) return true;
      json(res, 404, {error: 'Harness route (project) not found'});
      return true;
    }

    // --- Lane scope: /api/harness/entities/:entityId ---
    if (parts[2] === 'entities' && parts.length >= 4) {
      const spec = resolveEntityOrThrow(deps.cfg, decodeSegment(parts[3]));
      const {harnessRoot: projRoot} = projectHarnessRoot(deps.cfg, spec.project);
      const laneRoot = laneHarnessRoot(deps.cfg, spec);

      if (parts.length === 4 && method === 'GET') {
        const globalRoot = vaultHarnessRoot(deps.cfg);
        const globalCol = readScopeCollection(globalRoot, 'global');
        const projectCol = readScopeCollection(projRoot, 'project');
        const laneCol = readScopeCollection(laneRoot, 'lane');
        const projectPolicyRead = readPolicy(projRoot, 'project');
        const lanePolicyRead = readPolicy(laneRoot, 'lane');
        const warnings = [
          ...globalCol.warnings,
          ...projectCol.warnings,
          ...laneCol.warnings,
          ...(projectPolicyRead.warning ? [projectPolicyRead.warning] : []),
          ...(lanePolicyRead.warning ? [lanePolicyRead.warning] : []),
        ];
        json(res, 200, {
          scope: 'lane',
          projectId: spec.project,
          entityId: spec.id,
          entityName: spec.entity,
          title: spec.title || spec.entity,
          defaultEngine: spec.defaultEngine || 'claude',
          storageDir: laneRoot,
          policy: lanePolicyRead.policy,
          rules: laneCol.rules,
          skills: laneCol.skills,
          inheritedGlobal: {rules: globalCol.rules, skills: globalCol.skills},
          inheritedProject: {
            policy: projectPolicyRead.policy,
            rules: projectCol.rules,
            skills: projectCol.skills,
          },
          warnings,
        });
        return true;
      }

      if (parts.length === 5 && parts[4] === 'policy' && method === 'PUT') {
        const saved = savePolicy(laneRoot, 'lane', await deps.body(req));
        await deps.onHarnessMutated?.('lane', spec.id);
        json(res, 200, {policy: saved});
        return true;
      }

      if (parts.length === 5 && parts[4] === 'preview' && method === 'GET') {
        const conversationId = url.searchParams.get('conversationId') || '';
        const chats = deps.store
          .conversations()
          .filter((c) => c.entityId === spec.id && c.project === spec.project && !c.released);
        const selected = conversationId ? chats.find((c) => c.id === conversationId) : chats.length === 1 ? chats[0] : undefined;
        if (conversationId && !selected) {
          throw new HarnessStorageError('conversation_not_in_lane', 404, 'Chat does not belong to the selected lane');
        }
        const rawEngine = (url.searchParams.get('engine') || selected?.engine || spec.defaultEngine || 'claude').toLowerCase();
        if (!(HARNESS_ENGINES as readonly string[]).includes(rawEngine)) {
          throw new HarnessStorageError('invalid_engine', 400, `Unknown preview engine: ${rawEngine}`);
        }
        const preview = resolveHarnessPreview(deps.cfg, spec, rawEngine as HarnessEngine, selected);
        json(res, 200, preview);
        return true;
      }

      const handled = await handleScopedResource(req, res, url, parts.slice(4), 'lane', laneRoot, spec.id, deps);
      if (handled) return true;
      json(res, 404, {error: 'Harness route (lane) not found'});
      return true;
    }

    json(res, 404, {error: 'Harness route not found'});
    return true;
  } catch (error) {
    return sendError(res, error);
  }
}
