import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {readCatalogBytes} from '../catalog-read-cache.ts';

export const PROJECT_MANIFEST = '.cohavero/project.json';
export interface ProjectManifest {
  schemaVersion: 1; projectId: string; name: string; description: string; revision: number;
  properties?: Record<string, unknown>;
}
export type ProjectManifestRead =
  | {status: 'known'; sourcePath: string; sourceHash: string; manifest: ProjectManifest}
  | {status: 'missing' | 'invalid' | 'unavailable' | 'conflict'; sourcePath: string; sourceHash: string | null; reason: string};
export interface ProjectPropertiesPatch {expectedRevision: number; expectedSourceHash: string; name?: string; description?: string}
const hash = (value: Buffer | string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
export class ProjectManifestError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message); }
}
function check(value: unknown): asserts value is ProjectManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Project passport must be an object');
  const m = value as ProjectManifest;
  if (Object.keys(m).some(k => !['schemaVersion', 'projectId', 'name', 'description', 'revision', 'properties'].includes(k))) throw new Error('Unknown passport fields; source must not be silently rewritten');
  if (m.schemaVersion !== 1 || !uuid.test(m.projectId)) throw new Error('schemaVersion=1 and mapped project UUID are required');
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 200 || /[\u0000-\u001f]/.test(m.name)) throw new Error('Project name must contain 1-200 printable characters');
  if (typeof m.description !== 'string' || m.description.length > 8000 || m.description.includes('\0')) throw new Error('Project description must be a string of at most 8000 characters');
  if (!Number.isSafeInteger(m.revision) || m.revision < 1) throw new Error('Project revision must be a positive safe integer');
  if (m.properties !== undefined && (!m.properties || typeof m.properties !== 'object' || Array.isArray(m.properties))) throw new Error('Project properties must be an object');
}
export function parseProjectManifest(bytes: Buffer | string, sourcePath: string): ProjectManifestRead {
  const sourceHash = hash(bytes);
  try {
    const text = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, '')); check(value);
    return {status: 'known', sourcePath, sourceHash, manifest: clone(value)};
  } catch (error) { return {status: 'invalid', sourcePath, sourceHash, reason: String(error)}; }
}
function checkedManifestPath(projectRoot: string): string {
  const root = fs.realpathSync(projectRoot);
  const file = path.join(root, PROJECT_MANIFEST);
  const parent = fs.realpathSync(path.dirname(file));
  const relative = path.relative(root, parent);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new ProjectManifestError('manifest_outside_project', 409, 'Passport directory resolves outside the project root');
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new ProjectManifestError('manifest_symlink', 409, 'Passport file must not be a symlink');
  return file;
}
/** Read-only: absent passports never generate UUIDs or modify the Vault. */
export function loadProjectManifest(projectRoot: string): ProjectManifestRead {
  const fallback = path.join(path.resolve(projectRoot), PROJECT_MANIFEST);
  try {
    const sourcePath = checkedManifestPath(projectRoot);
    return parseProjectManifest(readCatalogBytes(sourcePath), sourcePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {status: code === 'ENOENT' ? 'missing' : error instanceof ProjectManifestError ? 'invalid' : 'unavailable', sourcePath: fallback, sourceHash: null, reason: String(error)};
  }
}
export function requireProjectManifest(projectRoot: string) {
  const read = loadProjectManifest(projectRoot);
  if (read.status !== 'known') throw new ProjectManifestError(`project_${read.status}`, 409, read.reason);
  return read;
}
export function resolveProjectIdentity(reads: ProjectManifestRead[], projectId: string): ProjectManifestRead {
  if (!uuid.test(projectId)) return {status: 'invalid', sourcePath: '', sourceHash: null, reason: 'Requested project identity is not a UUID'};
  const matching = reads.filter((r): r is Extract<ProjectManifestRead, {status: 'known'}> => r.status === 'known' && r.manifest.projectId.toLowerCase() === projectId.toLowerCase());
  if (matching.length > 1) return {status: 'conflict', sourcePath: '', sourceHash: null, reason: 'Multiple canonical project roots claim the same UUID; do not merge or choose by directory order'};
  if (matching.length === 1) return clone(matching[0]);
  return {status: 'missing', sourcePath: '', sourceHash: null, reason: 'No readable passport proves this UUID; a folder name is not an identity substitute'};
}
export function listProjectManifestReads(projectsRoot: string): ProjectManifestRead[] {
  return fs.readdirSync(projectsRoot, {withFileTypes: true}).filter(d => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.')).map(d => loadProjectManifest(path.join(projectsRoot, d.name)));
}
function projectRootFromReads(reads: ProjectManifestRead[], projectId: string) {
  const selected = resolveProjectIdentity(reads, projectId);
  if (selected.status !== 'known') throw new ProjectManifestError(`project_${selected.status}`, selected.status === 'missing' ? 404 : 409, selected.reason);
  return {projectRoot: path.dirname(path.dirname(selected.sourcePath)), physicalProjectName: path.basename(path.dirname(path.dirname(selected.sourcePath))), passport: selected};
}
export function requireProjectRoot(projectsRoot: string, projectId: string) {
  return projectRootFromReads(listProjectManifestReads(projectsRoot), projectId);
}
export type ProjectRootReadScope = (projectId: string) => ReturnType<typeof requireProjectRoot>;
/** One lazy read projection. Never retain across operations or use for effect admission. */
export function projectRootReadScope(projectsRoot: string): ProjectRootReadScope {
  let snapshot: {reads: ProjectManifestRead[]} | {error: unknown} | undefined;
  return projectId => {
    if (!snapshot) {
      try { snapshot = {reads: listProjectManifestReads(projectsRoot)}; }
      catch (error) { snapshot = {error}; }
    }
    if ('error' in snapshot) throw snapshot.error;
    return projectRootFromReads(snapshot.reads, projectId);
  };
}
/** Mirrors the existing RUN Get-EntitySpec defaults; explicit charter paths are unchanged. */
export function resolveLaneKnowledge(projectRoot: string, entityName: string, header: Record<string, string>, charterCount: number) {
  return {memory: header.memory_kit || (charterCount === 1 ? path.join(projectRoot, 'Memory') : path.join(projectRoot, 'Entities', entityName, 'memory')), restore: header.restore || ''};
}
/** Adds identity around the original binding; never rewrites paths/profiles/native IDs. */
export function resolveLaneIdentity<T extends {id?: string}>(project: ProjectManifestRead, binding: T) {
  return {status: project.status === 'known' && binding.id ? 'known' as const : 'unknown' as const,
    projectId: project.status === 'known' ? project.manifest.projectId : null,
    entityId: binding.id ?? null, project: clone(project), binding: clone(binding)};
}
export function planProjectPropertiesSave(current: ProjectManifestRead, projectId: string, patch: ProjectPropertiesPatch): ProjectManifest {
  if (!patch || typeof patch !== 'object' || Object.keys(patch).some(k => !['expectedRevision', 'expectedSourceHash', 'name', 'description'].includes(k))) throw new ProjectManifestError('invalid_patch', 400, 'Only name/description and the exact revision/hash token can be saved here');
  if (current.status !== 'known') throw new ProjectManifestError(`project_${current.status}`, 409, 'Project passport is not known; cannot overwrite it');
  if (current.manifest.projectId !== projectId) throw new ProjectManifestError('identity_conflict', 409, 'Project UUID differs from the selected canonical root');
  if (patch.expectedRevision !== current.manifest.revision || patch.expectedSourceHash !== current.sourceHash) throw new ProjectManifestError('revision_conflict', 409, 'Project changed; reload the current properties before saving');
  const next = {...current.manifest, ...(Object.hasOwn(patch, 'name') ? {name: patch.name!} : {}), ...(Object.hasOwn(patch, 'description') ? {description: patch.description!} : {})};
  try {check(next);} catch (error) {throw new ProjectManifestError('invalid_properties', 400, String(error));}
  if (next.name === current.manifest.name && next.description === current.manifest.description) return clone(current.manifest);
  next.revision++;
  try {check(next);} catch (error) {throw new ProjectManifestError('invalid_revision', 409, String(error));}
  return clone(next);
}
/** Single-server metadata save only. No catalog callbacks, task dispatch or native operations. */
export function saveProjectProperties(projectRoot: string, projectId: string, patch: ProjectPropertiesPatch): ProjectManifestRead {
  const file = checkedManifestPath(projectRoot);
  const lock = `${file}.lock`;
  let lockFd: number;
  try { lockFd = fs.openSync(lock, 'wx'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ProjectManifestError('project_save_busy', 423, 'Another save or an unresolved interrupted save owns this passport lock'); throw error; }
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const current = loadProjectManifest(projectRoot);
    const next = planProjectPropertiesSave(current, projectId, patch);
    if (current.status === 'known' && next.revision === current.manifest.revision) return current;
    const bytes = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
    const fd = fs.openSync(temp, 'wx');
    try {fs.writeFileSync(fd, bytes); fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    if (hash(fs.readFileSync(file)) !== patch.expectedSourceHash) throw new ProjectManifestError('revision_conflict', 409, 'External file edit detected before atomic replacement');
    fs.renameSync(temp, file);
    return parseProjectManifest(bytes, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
    fs.closeSync(lockFd); fs.unlinkSync(lock);
  }
}
