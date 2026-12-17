import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {Config} from './config.ts';
import {discoverWorkingProjectDirs} from './catalog.ts';
import {
  listProjectManifestReads,
  loadProjectManifest,
  type ProjectManifestRead,
} from './harness-runtime/project-manifest.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_FOLDER_NAME_LENGTH = 80;
const MAX_BATCH_ITEMS = 200;

export type ProjectFoldersSchemaState =
  | 'both'
  | 'none'
  | 'incomplete_folders_only'
  | 'incomplete_members_only';

export interface ProjectFolderRow {
  id: string;
  name: string;
  sortOrder: number;
  revision: number;
  membershipRevision: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectFolderMemberRow {
  projectId: string;
  folderId: string;
  updatedAt: number;
}

export interface ProjectFoldersSnapshot {
  schemaState: 'ready' | 'absent';
  folders: ProjectFolderRow[];
  memberships: ProjectFolderMemberRow[];
}

export interface ProjectFolderView {
  id: string;
  name: string;
  sortOrder: number;
  revision: number;
  membershipRevision: number;
  updatedAt: number;
  projectIds: string[];
  totalMemberCount: number;
  hiddenMemberCount: number;
}

export interface FolderAssignmentItem {
  projectId: string;
  expectedCurrentFolderId: string | null;
}

export interface PriorProjectSource {
  id: string;
  manifestSource?: string;
}

export type VerifyAssignableProjects = (canonicalIds: string[]) => void;

export class ProjectFolderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectFolderError';
  }
}

export function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function validateFolderName(raw: unknown): {name: string; normalizedName: string} {
  if (typeof raw !== 'string') {
    throw new ProjectFolderError(400, 'INVALID_FOLDER_NAME', 'Folder name must be a string');
  }
  const name = raw.trim();
  if (!name || name.length > MAX_FOLDER_NAME_LENGTH) {
    throw new ProjectFolderError(
      400,
      'INVALID_FOLDER_NAME',
      `Folder name must be between 1 and ${MAX_FOLDER_NAME_LENGTH} characters`,
    );
  }
  if (CONTROL_CHAR_RE.test(name)) {
    throw new ProjectFolderError(
      400,
      'INVALID_FOLDER_NAME',
      'Folder name cannot contain control characters',
    );
  }
  return {name, normalizedName: name.normalize('NFC').toLowerCase()};
}

export function canonicalPathKey(filePath: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function requirePositiveRevision(raw: unknown, fieldName: string): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new ProjectFolderError(400, 'INVALID_REVISION', `Field ${fieldName} must be an integer >= 1`);
  }
  return raw;
}

function normalizeAssignmentItems(
  rawItems: unknown,
  allowEmpty: boolean,
): FolderAssignmentItem[] {
  if (!Array.isArray(rawItems)) {
    throw new ProjectFolderError(400, 'INVALID_ASSIGNMENT', 'Projects list must be an array');
  }
  if (!allowEmpty && rawItems.length === 0) {
    throw new ProjectFolderError(400, 'INVALID_ASSIGNMENT', 'No projects specified for folder assignment');
  }
  if (rawItems.length > MAX_BATCH_ITEMS) {
    throw new ProjectFolderError(
      400,
      'INVALID_ASSIGNMENT',
      `At most ${MAX_BATCH_ITEMS} projects can be updated per request`,
    );
  }
  const deduped = new Map<string, string | null>();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ProjectFolderError(400, 'INVALID_ASSIGNMENT', 'Invalid project list item');
    }
    const item = raw as Record<string, unknown>;
    const projectId = normalizeUuid(item.projectId);
    if (!projectId) {
      throw new ProjectFolderError(400, 'INVALID_PROJECT_ID', 'Invalid project UUID');
    }
    if (!Object.prototype.hasOwnProperty.call(item, 'expectedCurrentFolderId')) {
      throw new ProjectFolderError(
        400,
        'INVALID_ASSIGNMENT',
        'Each project requires expectedCurrentFolderId (folder UUID or null)',
      );
    }
    let expectedCurrentFolderId: string | null;
    if (item.expectedCurrentFolderId === null) {
      expectedCurrentFolderId = null;
    } else {
      const normalized = normalizeUuid(item.expectedCurrentFolderId);
      if (!normalized) {
        throw new ProjectFolderError(
          400,
          'INVALID_ASSIGNMENT',
          'expectedCurrentFolderId must be a folder UUID or null',
        );
      }
      expectedCurrentFolderId = normalized;
    }
    if (deduped.has(projectId)) {
      if (deduped.get(projectId) !== expectedCurrentFolderId) {
        throw new ProjectFolderError(
          400,
          'CONFLICTING_BATCH_ITEMS',
          'Conflicting expectations for the same project in batch',
        );
      }
      continue;
    }
    deduped.set(projectId, expectedCurrentFolderId);
  }
  return [...deduped.entries()].map(([projectId, expectedCurrentFolderId]) => ({
    projectId,
    expectedCurrentFolderId,
  }));
}

export function inspectProjectFoldersSchema(db: DatabaseSync): ProjectFoldersSchemaState {
  const rows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('project_folders', 'project_folder_members')",
    )
    .all() as Array<{name: string}>;
  const names = new Set(rows.map((r) => r.name));
  const hasFolders = names.has('project_folders');
  const hasMembers = names.has('project_folder_members');
  if (hasFolders && hasMembers) return 'both';
  if (!hasFolders && !hasMembers) return 'none';
  return hasFolders ? 'incomplete_folders_only' : 'incomplete_members_only';
}

function runWriteTransaction<T>(
  db: DatabaseSync,
  readInputsActive: boolean | undefined,
  savepointName: string,
  fn: () => T,
): T {
  if (readInputsActive) {
    throw new ProjectFolderError(
      500,
      'READ_ONLY_PROJECTION',
      'A read-input projection cannot execute an action transaction',
    );
  }
  const nested = db.isTransaction;
  if (nested) db.exec(`SAVEPOINT ${savepointName}`);
  else db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (nested) db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    else db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      if (nested) db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName}`);
      else if (db.isTransaction) db.exec('ROLLBACK');
    } catch {}
    throw error;
  }
}

export function installProjectFolders(db: DatabaseSync, options?: {beforeSecondTable?: () => void}): void {
  runWriteTransaction(db, false, 'install_project_folders', () => {
    const schema = inspectProjectFoldersSchema(db);
    if (schema === 'incomplete_folders_only' || schema === 'incomplete_members_only') {
      throw new ProjectFolderError(
        500,
        'INCOMPLETE_FOLDERS_SCHEMA',
        'Incomplete project folders schema; manual database inspection required',
      );
    }
    if (schema === 'none') {
      db.exec(`
        CREATE TABLE project_folders (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL UNIQUE,
          sort_order INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,
          membership_revision INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      options?.beforeSecondTable?.();
      db.exec(`
        CREATE TABLE project_folder_members (
          project_id TEXT PRIMARY KEY,
          folder_id TEXT NOT NULL REFERENCES project_folders(id) ON DELETE CASCADE,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_project_folder_members_folder
          ON project_folder_members(folder_id);
      `);
      return;
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_project_folder_members_folder
        ON project_folder_members(folder_id);
    `);
  });
}

export function readProjectFoldersSnapshot(
  db: DatabaseSync,
  options?: {readInputsActive?: boolean; afterFoldersRead?: () => void},
): ProjectFoldersSnapshot {
  const manageTx = !options?.readInputsActive && !db.isTransaction;
  if (manageTx) db.exec('BEGIN DEFERRED');
  try {
    const schema = inspectProjectFoldersSchema(db);
    if (schema === 'none') {
      return {schemaState: 'absent', folders: [], memberships: []};
    }
    if (schema === 'incomplete_folders_only' || schema === 'incomplete_members_only') {
      throw new ProjectFolderError(
        500,
        'INCOMPLETE_FOLDERS_SCHEMA',
        'Incomplete project folders schema; manual database inspection required',
      );
    }
    const folderRows = db
      .prepare(
        'SELECT id, name, sort_order, revision, membership_revision, created_at, updated_at FROM project_folders ORDER BY sort_order ASC, id ASC',
      )
      .all() as Array<{
      id: string;
      name: string;
      sort_order: number;
      revision: number;
      membership_revision: number;
      created_at: number;
      updated_at: number;
    }>;
    options?.afterFoldersRead?.();
    const memberRows = db
      .prepare('SELECT project_id, folder_id, updated_at FROM project_folder_members ORDER BY project_id ASC')
      .all() as Array<{project_id: string; folder_id: string; updated_at: number}>;
    return {
      schemaState: 'ready',
      folders: folderRows.map((row) => ({
        id: row.id.toLowerCase(),
        name: row.name,
        sortOrder: Number(row.sort_order),
        revision: Number(row.revision),
        membershipRevision: Number(row.membership_revision),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      })),
      memberships: memberRows.map((row) => ({
        projectId: row.project_id.toLowerCase(),
        folderId: row.folder_id.toLowerCase(),
        updatedAt: Number(row.updated_at),
      })),
    };
  } finally {
    if (manageTx && db.isTransaction) {
      try {
        db.exec('COMMIT');
      } catch {
        try {
          db.exec('ROLLBACK');
        } catch {}
      }
    }
  }
}

export function projectCatalogFolders<T extends {id: string}>(
  snapshot: ProjectFoldersSnapshot,
  visibleProjects: ReadonlyArray<T>,
): {projectFolders: ProjectFolderView[]; projects: Array<T & {folderId: string | null}>} {
  const visibleIdByLower = new Map<string, string>();
  const dedupedVisible: T[] = [];
  for (const project of visibleProjects) {
    const lower = project.id.trim().toLowerCase();
    if (!lower || visibleIdByLower.has(lower)) continue;
    visibleIdByLower.set(lower, project.id);
    dedupedVisible.push(project);
  }
  const folderIds = new Set(snapshot.folders.map((f) => f.id));
  const folderByProjectLower = new Map<string, string>();
  const visibleMembersByFolder = new Map<string, string[]>();
  const totalCountByFolder = new Map<string, number>();

  for (const membership of snapshot.memberships) {
    if (!folderIds.has(membership.folderId)) continue;
    folderByProjectLower.set(membership.projectId, membership.folderId);
    totalCountByFolder.set(membership.folderId, (totalCountByFolder.get(membership.folderId) || 0) + 1);
    const exactVisibleId = visibleIdByLower.get(membership.projectId);
    if (exactVisibleId !== undefined) {
      const bucket = visibleMembersByFolder.get(membership.folderId);
      if (bucket) bucket.push(exactVisibleId);
      else visibleMembersByFolder.set(membership.folderId, [exactVisibleId]);
    }
  }

  const projectFolders: ProjectFolderView[] = snapshot.folders.map((folder) => {
    const projectIds = visibleMembersByFolder.get(folder.id) || [];
    const totalMemberCount = totalCountByFolder.get(folder.id) || 0;
    return {
      id: folder.id,
      name: folder.name,
      sortOrder: folder.sortOrder,
      revision: folder.revision,
      membershipRevision: folder.membershipRevision,
      updatedAt: folder.updatedAt,
      projectIds,
      totalMemberCount,
      hiddenMemberCount: Math.max(0, totalMemberCount - projectIds.length),
    };
  });

  const projects = dedupedVisible.map((project) => ({
    ...project,
    folderId: folderByProjectLower.get(project.id.trim().toLowerCase()) ?? null,
  }));

  return {projectFolders, projects};
}

function isPathInsideRoot(rootPath: string, candidatePath: string, platform: NodeJS.Platform): boolean {
  const rootKey = canonicalPathKey(rootPath, platform);
  const candidateKey = canonicalPathKey(candidatePath, platform);
  const rel = path.relative(rootKey, candidateKey);
  return !!rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function verifyAssignableVaultProjects(
  cfg: Pick<Config, 'projects'>,
  canonicalIds: ReadonlyArray<string>,
  priorProjects: ReadonlyArray<PriorProjectSource> = [],
  options?: {platform?: NodeJS.Platform},
): void {
  if (canonicalIds.length === 0) return;
  const platform = options?.platform ?? process.platform;

  let workingDirs: Set<string>;
  try {
    workingDirs = discoverWorkingProjectDirs(cfg).workingDirs;
  } catch (error) {
    throw new ProjectFolderError(
      409,
      'PROJECT_SOURCE_UNAVAILABLE',
      error instanceof Error ? error.message : 'Projects vault is temporarily unavailable',
    );
  }

  const workingReadsByPath = new Map<string, ProjectManifestRead>();
  for (const dirName of workingDirs) {
    const read = loadProjectManifest(path.join(cfg.projects, dirName));
    const key = canonicalPathKey(read.sourcePath, platform);
    if (!workingReadsByPath.has(key)) workingReadsByPath.set(key, read);
  }

  const allReadsByPath = new Map<string, ProjectManifestRead>(workingReadsByPath);
  let scannedReads: ProjectManifestRead[];
  try {
    scannedReads = listProjectManifestReads(cfg.projects);
  } catch (error) {
    throw new ProjectFolderError(
      409,
      'PROJECT_SOURCE_UNAVAILABLE',
      error instanceof Error ? error.message : 'Projects vault is temporarily unavailable',
    );
  }
  for (const read of scannedReads) {
    const key = canonicalPathKey(read.sourcePath, platform);
    if (!allReadsByPath.has(key)) allReadsByPath.set(key, read);
  }

  const priorById = new Map<string, PriorProjectSource>();
  for (const project of priorProjects) {
    priorById.set(project.id.toLowerCase(), project);
  }

  const allReads = [...allReadsByPath.values()];
  const hasBrokenWorkingRoot = [...workingReadsByPath.values()].some(
    (read) => read.status === 'invalid' || read.status === 'unavailable',
  );

  for (const rawId of canonicalIds) {
    const canonicalId = rawId.toLowerCase();
    const matches = allReads.filter(
      (read): read is Extract<ProjectManifestRead, {status: 'known'}> =>
        read.status === 'known' && read.manifest.projectId.toLowerCase() === canonicalId,
    );

    if (matches.length > 1) {
      throw new ProjectFolderError(
        409,
        'PROJECT_IDENTITY_CONFLICT',
        'Multiple directories declare the same project UUID',
      );
    }

    if (matches.length === 1) {
      const matchKey = canonicalPathKey(matches[0].sourcePath, platform);
      if (!workingReadsByPath.has(matchKey)) {
        throw new ProjectFolderError(
          404,
          'PROJECT_NOT_WORKING_ROOT',
          'Directory is not in the working projects list',
        );
      }
      continue;
    }

    const prior = priorById.get(canonicalId);
    if (prior?.manifestSource && isPathInsideRoot(cfg.projects, prior.manifestSource, platform)) {
      const priorKey = canonicalPathKey(prior.manifestSource, platform);
      const priorRead =
        workingReadsByPath.get(priorKey) ??
        loadProjectManifest(path.dirname(path.dirname(prior.manifestSource)));
      if (priorRead.status === 'invalid' || priorRead.status === 'unavailable') {
        throw new ProjectFolderError(
          409,
          'PROJECT_SOURCE_UNAVAILABLE',
          'Project manifest is corrupt or temporarily unavailable; existing assignment preserved',
        );
      }
    }

    if (hasBrokenWorkingRoot) {
      throw new ProjectFolderError(
        409,
        'PROJECT_SCAN_INCOMPLETE',
        'Working projects scan is incomplete (an unavailable or corrupt manifest exists); cannot verify project reliably, previous assignment preserved',
      );
    }

    throw new ProjectFolderError(404, 'PROJECT_NOT_FOUND', 'Working project not found');
  }
}

export function createProjectFolder(
  db: DatabaseSync,
  input: {name?: unknown; items?: unknown},
  verifyProjects: VerifyAssignableProjects,
  options?: {readInputsActive?: boolean; now?: () => number},
): {
  ok: true;
  folder: {
    id: string;
    name: string;
    sortOrder: number;
    revision: number;
    membershipRevision: number;
    updatedAt: number;
  };
} {
  const {name, normalizedName} = validateFolderName(input?.name);
  const items = input?.items === undefined ? [] : normalizeAssignmentItems(input.items, true);

  if (items.length > 0) {
    verifyProjects(items.map((item) => item.projectId));
  }

  return runWriteTransaction(db, options?.readInputsActive, 'pf_create', () => {
    const existingName = db
      .prepare('SELECT id FROM project_folders WHERE normalized_name = ?')
      .get(normalizedName) as {id: string} | undefined;
    if (existingName) {
      throw new ProjectFolderError(409, 'FOLDER_NAME_CONFLICT', 'A folder with this name already exists');
    }

    const selectCurrent = db.prepare('SELECT folder_id FROM project_folder_members WHERE project_id = ?');
    for (const item of items) {
      const current = selectCurrent.get(item.projectId) as {folder_id: string} | undefined;
      const actualFolderId = current?.folder_id ? current.folder_id.toLowerCase() : null;
      if (actualFolderId !== item.expectedCurrentFolderId) {
        throw new ProjectFolderError(
          409,
          'FOLDER_MEMBERSHIP_CONFLICT',
          'One of the project assignments changed; refresh the folder list and retry',
        );
      }
    }

    const maxOrderRow = db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM project_folders')
      .get() as {max_order: number};
    const sortOrder = Number(maxOrderRow.max_order) + 1;
    const id = randomUUID().toLowerCase();
    const now = options?.now ? options.now() : Date.now();

    db.prepare(
      'INSERT INTO project_folders(id, name, normalized_name, sort_order, revision, membership_revision, created_at, updated_at) VALUES(?, ?, ?, ?, 1, 1, ?, ?)',
    ).run(id, name, normalizedName, sortOrder, now, now);

    const sourceFolders = new Set<string>();
    const upsertMember = db.prepare(
      'INSERT INTO project_folder_members(project_id, folder_id, updated_at) VALUES(?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET folder_id = excluded.folder_id, updated_at = excluded.updated_at',
    );
    for (const item of items) {
      if (item.expectedCurrentFolderId) sourceFolders.add(item.expectedCurrentFolderId);
      upsertMember.run(item.projectId, id, now);
    }

    const bumpMembership = db.prepare(
      'UPDATE project_folders SET membership_revision = membership_revision + 1, updated_at = ? WHERE id = ?',
    );
    for (const sourceId of [...sourceFolders].sort()) {
      bumpMembership.run(now, sourceId);
    }

    return {
      ok: true,
      folder: {
        id,
        name,
        sortOrder,
        revision: 1,
        membershipRevision: 1,
        updatedAt: now,
      },
    };
  });
}

export function renameProjectFolder(
  db: DatabaseSync,
  rawId: unknown,
  input: {name?: unknown; expectedRevision?: unknown},
  options?: {readInputsActive?: boolean; now?: () => number},
): {
  ok: true;
  folder: {id: string; name: string; revision: number; updatedAt: number};
  changed: boolean;
} {
  const id = normalizeUuid(rawId);
  if (!id) {
    throw new ProjectFolderError(400, 'INVALID_FOLDER_ID', 'Invalid folder UUID');
  }
  const {name, normalizedName} = validateFolderName(input?.name);
  const expectedRevision = requirePositiveRevision(input?.expectedRevision, 'expectedRevision');

  return runWriteTransaction(db, options?.readInputsActive, 'pf_rename', () => {
    const row = db
      .prepare('SELECT id, name, revision, updated_at FROM project_folders WHERE id = ?')
      .get(id) as {id: string; name: string; revision: number; updated_at: number} | undefined;
    if (!row) {
      throw new ProjectFolderError(404, 'FOLDER_NOT_FOUND', 'Folder not found');
    }
    if (Number(row.revision) !== expectedRevision) {
      throw new ProjectFolderError(
        409,
        'FOLDER_REVISION_CONFLICT',
        'Folder was modified in another tab; verify the current name',
      );
    }

    const conflict = db
      .prepare('SELECT id FROM project_folders WHERE normalized_name = ? AND id <> ?')
      .get(normalizedName, id) as {id: string} | undefined;
    if (conflict) {
      throw new ProjectFolderError(409, 'FOLDER_NAME_CONFLICT', 'A folder with this name already exists');
    }

    if (row.name === name) {
      return {
        ok: true,
        folder: {
          id: row.id.toLowerCase(),
          name: row.name,
          revision: Number(row.revision),
          updatedAt: Number(row.updated_at),
        },
        changed: false,
      };
    }

    const now = options?.now ? options.now() : Date.now();
    const nextRevision = Number(row.revision) + 1;
    db.prepare(
      'UPDATE project_folders SET name = ?, normalized_name = ?, revision = ?, updated_at = ? WHERE id = ?',
    ).run(name, normalizedName, nextRevision, now, id);

    return {
      ok: true,
      folder: {
        id: row.id.toLowerCase(),
        name,
        revision: nextRevision,
        updatedAt: now,
      },
      changed: true,
    };
  });
}

export function assignProjectsToFolder(
  db: DatabaseSync,
  input: {
    folderId?: unknown;
    items?: unknown;
    projectId?: unknown;
    expectedCurrentFolderId?: unknown;
    expectedFolderRevision?: unknown;
    expectedMembershipRevision?: unknown;
  },
  verifyProjects: VerifyAssignableProjects,
  options?: {readInputsActive?: boolean; now?: () => number},
): {
  ok: true;
  folderId: string | null;
  changedCount: number;
  affectedFolders: Array<{id: string; membershipRevision: number}>;
} {
  let folderId: string | null;
  if (input?.folderId === null) {
    folderId = null;
  } else {
    const normalized = normalizeUuid(input?.folderId);
    if (!normalized) {
      throw new ProjectFolderError(400, 'INVALID_FOLDER_ID', 'folderId must be a folder UUID or null');
    }
    folderId = normalized;
  }

  const rawItems =
    input?.items !== undefined
      ? input.items
      : [
          {
            projectId: input?.projectId,
            ...(Object.prototype.hasOwnProperty.call(input || {}, 'expectedCurrentFolderId')
              ? {expectedCurrentFolderId: input.expectedCurrentFolderId}
              : {}),
          },
        ];
  const items = normalizeAssignmentItems(rawItems, false);

  const expectedFolderRevision =
    input?.expectedFolderRevision !== undefined
      ? requirePositiveRevision(input.expectedFolderRevision, 'expectedFolderRevision')
      : undefined;
  const expectedMembershipRevision =
    input?.expectedMembershipRevision !== undefined
      ? requirePositiveRevision(input.expectedMembershipRevision, 'expectedMembershipRevision')
      : undefined;

  if (folderId !== null) {
    verifyProjects(items.map((item) => item.projectId));
  }

  return runWriteTransaction(db, options?.readInputsActive, 'pf_assign', () => {
    if (folderId !== null) {
      const target = db
        .prepare('SELECT id, revision, membership_revision FROM project_folders WHERE id = ?')
        .get(folderId) as {id: string; revision: number; membership_revision: number} | undefined;
      if (!target) {
        throw new ProjectFolderError(404, 'FOLDER_NOT_FOUND', 'Target folder not found');
      }
      if (expectedFolderRevision !== undefined && Number(target.revision) !== expectedFolderRevision) {
        throw new ProjectFolderError(
          409,
          'FOLDER_REVISION_CONFLICT',
          'Folder was modified; refresh the list and retry',
        );
      }
      if (
        expectedMembershipRevision !== undefined &&
        Number(target.membership_revision) !== expectedMembershipRevision
      ) {
        throw new ProjectFolderError(
          409,
          'FOLDER_MEMBERSHIP_CONFLICT',
          'Folder contents changed; refresh the list and retry',
        );
      }
    }

    const selectCurrent = db.prepare('SELECT folder_id FROM project_folder_members WHERE project_id = ?');
    for (const item of items) {
      const current = selectCurrent.get(item.projectId) as {folder_id: string} | undefined;
      const actualFolderId = current?.folder_id ? current.folder_id.toLowerCase() : null;
      if (actualFolderId !== item.expectedCurrentFolderId) {
        throw new ProjectFolderError(
          409,
          'FOLDER_MEMBERSHIP_CONFLICT',
          'Project assignment changed in another tab; refresh the list and retry',
        );
      }
    }

    const now = options?.now ? options.now() : Date.now();
    const affectedFolderIds = new Set<string>();
    const deleteMember = db.prepare('DELETE FROM project_folder_members WHERE project_id = ?');
    const upsertMember = db.prepare(
      'INSERT INTO project_folder_members(project_id, folder_id, updated_at) VALUES(?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET folder_id = excluded.folder_id, updated_at = excluded.updated_at',
    );

    let changedCount = 0;
    for (const item of items) {
      if (item.expectedCurrentFolderId === folderId) continue;
      if (item.expectedCurrentFolderId) affectedFolderIds.add(item.expectedCurrentFolderId);
      if (folderId) {
        affectedFolderIds.add(folderId);
        upsertMember.run(item.projectId, folderId, now);
      } else {
        deleteMember.run(item.projectId);
      }
      changedCount++;
    }

    const bumpMembership = db.prepare(
      'UPDATE project_folders SET membership_revision = membership_revision + 1, updated_at = ? WHERE id = ?',
    );
    const selectMembershipRev = db.prepare('SELECT id, membership_revision FROM project_folders WHERE id = ?');
    const affectedFolders: Array<{id: string; membershipRevision: number}> = [];
    for (const affectedId of [...affectedFolderIds].sort()) {
      bumpMembership.run(now, affectedId);
      const updated = selectMembershipRev.get(affectedId) as {id: string; membership_revision: number} | undefined;
      if (updated) {
        affectedFolders.push({
          id: updated.id.toLowerCase(),
          membershipRevision: Number(updated.membership_revision),
        });
      }
    }

    return {ok: true, folderId, changedCount, affectedFolders};
  });
}

export function deleteProjectFolder(
  db: DatabaseSync,
  rawId: unknown,
  input: {expectedRevision?: unknown; expectedMembershipRevision?: unknown},
  options?: {readInputsActive?: boolean},
): {ok: true; deletedId: string; unassignedProjectIds: string[]} {
  const id = normalizeUuid(rawId);
  if (!id) {
    throw new ProjectFolderError(400, 'INVALID_FOLDER_ID', 'Invalid folder UUID');
  }
  const expectedRevision = requirePositiveRevision(input?.expectedRevision, 'expectedRevision');
  const expectedMembershipRevision = requirePositiveRevision(
    input?.expectedMembershipRevision,
    'expectedMembershipRevision',
  );

  return runWriteTransaction(db, options?.readInputsActive, 'pf_delete', () => {
    const row = db
      .prepare('SELECT id, revision, membership_revision FROM project_folders WHERE id = ?')
      .get(id) as {id: string; revision: number; membership_revision: number} | undefined;
    if (!row) {
      throw new ProjectFolderError(404, 'FOLDER_NOT_FOUND', 'Folder not found');
    }
    if (Number(row.revision) !== expectedRevision) {
      throw new ProjectFolderError(
        409,
        'FOLDER_REVISION_CONFLICT',
        'Folder name changed; inspect current state before deleting',
      );
    }
    if (Number(row.membership_revision) !== expectedMembershipRevision) {
      throw new ProjectFolderError(
        409,
        'FOLDER_MEMBERSHIP_CONFLICT',
        'Folder contents changed; confirm deletion with the current project count',
      );
    }

    const memberRows = db
      .prepare('SELECT project_id FROM project_folder_members WHERE folder_id = ? ORDER BY project_id ASC')
      .all(id) as Array<{project_id: string}>;
    const unassignedProjectIds = memberRows.map((r) => r.project_id.toLowerCase());

    db.prepare('DELETE FROM project_folder_members WHERE folder_id = ?').run(id);
    db.prepare('DELETE FROM project_folders WHERE id = ?').run(id);

    return {ok: true, deletedId: id, unassignedProjectIds};
  });
}

function normalizeUniqueUuidArray(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    throw new ProjectFolderError(400, 'INVALID_FOLDER_ORDER', `Field ${fieldName} must be a UUID array`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    const id = normalizeUuid(entry);
    if (!id) {
      throw new ProjectFolderError(400, 'INVALID_FOLDER_ORDER', `Invalid UUID in ${fieldName}`);
    }
    if (seen.has(id)) {
      throw new ProjectFolderError(400, 'INVALID_FOLDER_ORDER', `Duplicate UUID in ${fieldName}`);
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function reorderProjectFolders(
  db: DatabaseSync,
  input: {folderIds?: unknown; expectedOrder?: unknown},
  options?: {readInputsActive?: boolean; now?: () => number},
): {ok: true; order: string[]; changed: boolean} {
  const folderIds = normalizeUniqueUuidArray(input?.folderIds, 'folderIds');
  const expectedOrder = normalizeUniqueUuidArray(input?.expectedOrder, 'expectedOrder');

  return runWriteTransaction(db, options?.readInputsActive, 'pf_reorder', () => {
    const currentRows = db
      .prepare('SELECT id FROM project_folders ORDER BY sort_order ASC, id ASC')
      .all() as Array<{id: string}>;
    const currentOrder = currentRows.map((r) => r.id.toLowerCase());

    if (
      currentOrder.length !== expectedOrder.length ||
      currentOrder.some((id, idx) => id !== expectedOrder[idx])
    ) {
      throw new ProjectFolderError(
        409,
        'FOLDER_ORDER_CONFLICT',
        'Folder order changed in another tab; refresh the list and retry',
      );
    }

    const currentSet = new Set(currentOrder);
    if (folderIds.length !== currentOrder.length || folderIds.some((id) => !currentSet.has(id))) {
      throw new ProjectFolderError(
        400,
        'INVALID_FOLDER_ORDER',
        'New order must contain the exact same folders with no missing or extra entries',
      );
    }

    if (folderIds.every((id, idx) => id === currentOrder[idx])) {
      return {ok: true, order: folderIds, changed: false};
    }

    const now = options?.now ? options.now() : Date.now();
    const updateOrder = db.prepare('UPDATE project_folders SET sort_order = ?, updated_at = ? WHERE id = ?');
    for (let i = 0; i < folderIds.length; i++) {
      updateOrder.run(i, now, folderIds[i]);
    }

    return {ok: true, order: folderIds, changed: true};
  });
}
