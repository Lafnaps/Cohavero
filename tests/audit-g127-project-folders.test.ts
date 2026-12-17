import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';
import {projectSnapshot} from '../src/catalog.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {canonicalProjectCatalog} from '../src/harness-workflow/canonical-projects.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {observeCurrentSession} from '../src/current-session.ts';
import {projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {
  ProjectFolderError,
  assignProjectsToFolder,
  canonicalPathKey,
  createProjectFolder,
  deleteProjectFolder,
  inspectProjectFoldersSchema,
  installProjectFolders,
  normalizeUuid,
  projectCatalogFolders,
  readProjectFoldersSnapshot,
  renameProjectFolder,
  reorderProjectFolders,
  verifyAssignableVaultProjects,
} from '../src/project-folders.ts';
import {WorkspaceConnection} from '../ui/connection.ts';
import {
  FOLDER_DISCLOSURE_PREFIX,
  folderDisclosureStorageKey,
  isUnknownFolderWriteError,
  reconcileFolderRenameSnapshot,
  type FolderRenameEditorState,
  type ProjectFolderItem,
} from '../ui/project-disclosure.ts';
import {ProjectTree} from '../ui/project-tree.tsx';

const execFileAsync = promisify(execFile);
const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

function writePassport(projectDir: string, projectId: string, name: string, revision = 1): string {
  const manifestDir = path.join(projectDir, '.cohavero');
  fs.mkdirSync(manifestDir, {recursive: true});
  const filePath = path.join(manifestDir, 'project.json');
  fs.writeFileSync(
    filePath,
    JSON.stringify({schemaVersion: 1, projectId, name, description: `${name} desc`, revision}, null, 2),
    'utf8',
  );
  return filePath;
}

function hashDirectoryTree(rootDir: string): string {
  const h = createHash('sha256');
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      h.update(rel + '\0');
      if (entry.isDirectory()) walk(full);
      else h.update(fs.readFileSync(full));
    }
  };
  walk(rootDir);
  return h.digest('hex');
}

function createCleanupStack(t: any) {
  const fns: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (let i = fns.length - 1; i >= 0; i--) {
      try {
        await fns[i]();
      } catch {}
    }
  });
  return (fn: () => void | Promise<void>) => {
    fns.push(fn);
  };
}

function makeTempDir(onCleanup: (fn: () => void | Promise<void>) => void, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onCleanup(() => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(dir, {recursive: true, force: true});
        return;
      } catch (err: any) {
        if (attempt === 4) throw err;
      }
    }
  });
  return dir;
}

function createFakeVaultProject(
  projectsRoot: string,
  dirName: string,
  projectId: string,
  name: string,
  opts: {handoff?: boolean; entities?: boolean; mapLine?: string} = {},
) {
  const dir = path.join(projectsRoot, dirName);
  fs.mkdirSync(dir, {recursive: true});
  const sourcePath = writePassport(dir, projectId, name);
  if (opts.handoff) fs.writeFileSync(path.join(dir, 'Handoff.md'), `# ${name}\n`, 'utf8');
  if (opts.entities) fs.mkdirSync(path.join(dir, 'Entities'), {recursive: true});
  return {dir, sourcePath};
}

function createMockRes() {
  const headers: Record<string, string | number> = {};
  let status = 0;
  let rawBody = Buffer.alloc(0);
  const res: any = {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    req: {method: 'GET', headers: {}},
    getHeader: (k: string) => headers[k.toLowerCase()],
    setHeader: (k: string, v: string | number) => {
      headers[k.toLowerCase()] = v;
    },
    writeHead: (code: number, hdrs: Record<string, string | number> = {}) => {
      status = code;
      res.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    end: (chunk?: Buffer | string) => {
      if (chunk) rawBody = Buffer.concat([rawBody, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      res.writableEnded = true;
    },
    get result() {
      return {status, headers, body: rawBody.length ? JSON.parse(rawBody.toString('utf8')) : null};
    },
  };
  return res;
}

// ============================================================================
// Group 1: Working roots, .Team, Windows Team/team case check (R4-P2-1),
//          accurate 409 vs 404 attribution, Vault-free rename/reorder/delete
// ============================================================================

test('G127-1a (R4-P2-1): Windows registered Team with physical dir team allowed once; unregistered team -> 404', (t) => {
  const onCleanup = createCleanupStack(t);
  const root = makeTempDir(onCleanup, 'g127-win-case-');
  const projectsA = path.join(root, 'vault-registered');
  fs.mkdirSync(projectsA, {recursive: true});
  const idRegistered = randomUUID();
  // Physical dir is lowercase `team`, NO Handoff.md, NO Entities, registered in PROJECT-MAP as `Team`
  createFakeVaultProject(projectsA, 'team', idRegistered, 'Team Project');
  fs.writeFileSync(
    path.join(projectsA, 'PROJECT-MAP.md'),
    '| Project | Status | Description |\n|---|---|---|\n| [[Projects/Team/Handoff.md]] | active | Registered team |\n',
    'utf8',
  );

  // Paired unregistered vault: identical physical dir `team` with only passport (no PROJECT-MAP, no Handoff.md/Entities)
  const projectsB = path.join(root, 'vault-unregistered');
  fs.mkdirSync(projectsB, {recursive: true});
  const idUnregistered = randomUUID();
  createFakeVaultProject(projectsB, 'team', idUnregistered, 'Unregistered Team');

  // Verify on Windows (or simulated win32 platform key check)
  const isWin = process.platform === 'win32';
  if (isWin) {
    // Registered Team/team appears in projectSnapshot and passes verification exactly once (no 404, no duplicate 409)
    const snap = projectSnapshot({projects: projectsA, userRoot: root} as any);
    assert.equal(snap.projects.filter((p) => p.id.toLowerCase() === idRegistered.toLowerCase()).length, 1);

    const store = new Store(':memory:');
    onCleanup(() => store.close());
    const folder = createProjectFolder(store.db, {name: 'TeamFolder'}, () => {}).folder;

    assert.doesNotThrow(() => verifyAssignableVaultProjects({projects: projectsA}, [idRegistered]));
    const assigned = assignProjectsToFolder(
      store.db,
      {folderId: folder.id, items: [{projectId: idRegistered, expectedCurrentFolderId: null}]},
      (ids) => verifyAssignableVaultProjects({projects: projectsA}, ids),
    );
    assert.equal(assigned.changedCount, 1);
    const members = store.db.prepare('SELECT project_id, folder_id FROM project_folder_members').all() as any[];
    assert.equal(members.length, 1);
    assert.equal(members[0].project_id, idRegistered.toLowerCase());
  }

  // Unregistered `team` with only passport MUST return 404 PROJECT_NOT_WORKING_ROOT
  assert.throws(
    () => verifyAssignableVaultProjects({projects: projectsB}, [idUnregistered]),
    (err: any) => err instanceof ProjectFolderError && err.status === 404 && err.code === 'PROJECT_NOT_WORKING_ROOT',
  );

  // Verify canonicalPathKey case-folding behavior directly on win32 vs posix
  assert.equal(
    canonicalPathKey('C:\\Vault\\Projects\\Team\\.cohavero\\project.json', 'win32'),
    canonicalPathKey('C:\\Vault\\Projects\\team\\.cohavero\\project.json', 'win32'),
  );
  assert.notEqual(
    canonicalPathKey('/vault/Team/.cohavero/project.json', 'linux'),
    canonicalPathKey('/vault/team/.cohavero/project.json', 'linux'),
  );
});

test('G127-1b (R3-P1-1 / R3-P2-1 / P1-3): .Team visible & assignable; 409 SOURCE_UNAVAILABLE vs SCAN_INCOMPLETE vs 404; mixed-case UUID', (t) => {
  const onCleanup = createCleanupStack(t);
  const root = makeTempDir(onCleanup, 'g127-vault-');
  const projectsRoot = path.join(root, 'projects');
  fs.mkdirSync(projectsRoot, {recursive: true});

  const idDotTeam = randomUUID();
  const idA = randomUUID();
  const idB = randomUUID();
  const idPassportOnly = randomUUID();
  const idHistory = randomUUID();

  createFakeVaultProject(projectsRoot, '.Team', idDotTeam, 'Dot Team', {handoff: true});
  const projA = createFakeVaultProject(projectsRoot, 'Alpha', idA, 'Alpha', {handoff: true});
  const projB = createFakeVaultProject(projectsRoot, 'Beta', idB, 'Beta', {handoff: true});
  createFakeVaultProject(projectsRoot, 'PassportOnly', idPassportOnly, 'Passport Only');

  // .Team is visible in projectSnapshot (0 folders and 1+ folders)
  const snap = projectSnapshot({projects: projectsRoot, userRoot: root} as any);
  assert.ok(snap.projects.some((p) => p.id.toLowerCase() === idDotTeam.toLowerCase()), '.Team must be visible in projectSnapshot');
  assert.ok(!snap.projects.some((p) => p.id.toLowerCase() === idPassportOnly.toLowerCase()), 'PassportOnly must not be visible');

  const dbPath = path.join(root, 'workspace.sqlite');
  let store = new Store(dbPath);
  const folder = createProjectFolder(store.db, {name: 'Work'}, () => {}).folder;

  // .Team is assignable; mixed-case UUID normalizes to 1 lowercase row
  const upperDotId = idDotTeam.toUpperCase();
  const resDot = assignProjectsToFolder(
    store.db,
    {
      folderId: folder.id.toUpperCase(),
      items: [
        {projectId: upperDotId, expectedCurrentFolderId: null},
        {projectId: idDotTeam.toLowerCase(), expectedCurrentFolderId: null},
      ],
    },
    (ids) => verifyAssignableVaultProjects({projects: projectsRoot}, ids, snap.projects),
  );
  assert.equal(resDot.changedCount, 1);

  // Reopen store to confirm single lowercase row persists cleanly
  store.close();
  store = new Store(dbPath);
  onCleanup(() => store.close());
  const rawMembers = store.db.prepare('SELECT project_id, folder_id FROM project_folder_members').all() as any[];
  assert.equal(rawMembers.length, 1);
  assert.equal(rawMembers[0].project_id, idDotTeam.toLowerCase());
  assert.equal(rawMembers[0].folder_id, folder.id.toLowerCase());

  // Neighboring passport-only directory -> 404 PROJECT_NOT_WORKING_ROOT
  assert.throws(
    () => verifyAssignableVaultProjects({projects: projectsRoot}, [idPassportOnly], snap.projects),
    (err: any) => err instanceof ProjectFolderError && err.status === 404 && err.code === 'PROJECT_NOT_WORKING_ROOT',
  );

  // Historical project without working passport -> 404 PROJECT_NOT_FOUND
  assert.throws(
    () =>
      verifyAssignableVaultProjects({projects: projectsRoot}, [idHistory], [
        ...snap.projects,
        {id: idHistory, manifestSource: 'history:imported'},
      ]),
    (err: any) => err instanceof ProjectFolderError && err.status === 404 && err.code === 'PROJECT_NOT_FOUND',
  );

  // Assign A first so we can verify membership is preserved when A becomes corrupted
  assignProjectsToFolder(
    store.db,
    {folderId: folder.id, items: [{projectId: idA, expectedCurrentFolderId: null}]},
    (ids) => verifyAssignableVaultProjects({projects: projectsRoot}, ids, snap.projects),
  );
  const folder2 = createProjectFolder(store.db, {name: 'Archive'}, () => {}).folder;

  // Duplicate UUID in two readable roots -> 409 PROJECT_IDENTITY_CONFLICT
  const dupDir = path.join(projectsRoot, 'AlphaClone');
  createFakeVaultProject(projectsRoot, 'AlphaClone', idA, 'Alpha Clone', {handoff: true});
  assert.throws(
    () => verifyAssignableVaultProjects({projects: projectsRoot}, [idA], snap.projects),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'PROJECT_IDENTITY_CONFLICT',
  );
  fs.rmSync(dupDir, {recursive: true, force: true});

  // Corrupt known manifest of A -> 409 PROJECT_SOURCE_UNAVAILABLE; membership of A in folder1 preserved!
  const originalABytes = fs.readFileSync(projA.sourcePath);
  fs.writeFileSync(projA.sourcePath, '{not valid json', 'utf8');
  const changesBeforeCorrupt = (store.db.prepare('SELECT total_changes() AS c').get() as any).c;
  assert.throws(
    () =>
      assignProjectsToFolder(
        store.db,
        {folderId: folder2.id, items: [{projectId: idA, expectedCurrentFolderId: folder.id}]},
        (ids) => verifyAssignableVaultProjects({projects: projectsRoot}, ids, snap.projects),
      ),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'PROJECT_SOURCE_UNAVAILABLE',
  );
  assert.equal((store.db.prepare('SELECT total_changes() AS c').get() as any).c, changesBeforeCorrupt);
  const aRow = store.db.prepare('SELECT folder_id FROM project_folder_members WHERE project_id = ?').get(idA.toLowerCase()) as any;
  assert.equal(aRow.folder_id, folder.id);

  // Replace A's passport with valid C while B's passport is corrupted -> 409 PROJECT_SCAN_INCOMPLETE (NOT SOURCE_UNAVAILABLE!)
  const idC = randomUUID();
  writePassport(projA.dir, idC, 'Gamma');
  const originalBBytes = fs.readFileSync(projB.sourcePath);
  fs.writeFileSync(projB.sourcePath, '{corrupted beta', 'utf8');
  assert.throws(
    () => verifyAssignableVaultProjects({projects: projectsRoot}, [idA], snap.projects),
    (err: any) =>
      err instanceof ProjectFolderError &&
      err.status === 409 &&
      err.code === 'PROJECT_SCAN_INCOMPLETE' &&
      !err.message.includes('Project manifest is corrupt'),
  );

  // Restore B while A is still replaced by C -> clean scan -> 404 PROJECT_NOT_FOUND
  fs.writeFileSync(projB.sourcePath, originalBBytes);
  assert.throws(
    () => verifyAssignableVaultProjects({projects: projectsRoot}, [idA], snap.projects),
    (err: any) => err instanceof ProjectFolderError && err.status === 404 && err.code === 'PROJECT_NOT_FOUND',
  );

  // Restore A -> membership in folder1 is still intact and immediately visible again!
  fs.writeFileSync(projA.sourcePath, originalABytes);
  const snapRecovered = readProjectFoldersSnapshot(store.db);
  const projected = projectCatalogFolders(snapRecovered, [{id: idA}, {id: idDotTeam}]);
  assert.equal(projected.projects.find((p) => p.id === idA)?.folderId, folder.id);

  // rename / reorder / delete NEVER touch Vault (verified even when Vault is deleted!)
  const vaultHashBefore = hashDirectoryTree(projectsRoot);
  const renamed = renameProjectFolder(store.db, folder.id, {name: 'Work 2', expectedRevision: 1});
  assert.equal(renamed.changed, true);
  const reordered = reorderProjectFolders(store.db, {
    folderIds: [folder2.id, folder.id],
    expectedOrder: [folder.id, folder2.id],
  });
  assert.equal(reordered.changed, true);
  assert.equal(hashDirectoryTree(projectsRoot), vaultHashBefore, 'Vault must have 0 bytes changed');

  // Even after removing Vault directory completely, delete works with 0 Vault reads
  fs.rmSync(projectsRoot, {recursive: true, force: true});
  const deleted = deleteProjectFolder(store.db, folder2.id, {
    expectedRevision: 1,
    expectedMembershipRevision: 1,
  });
  assert.equal(deleted.deletedId, folder2.id);
});

// ============================================================================
// Group 2: Store atomic install, half-schema refusal, 2-connection GET snapshot
// ============================================================================

test('G127-2: Store install atomicity, half-schema refusal, read-only 2-connection snapshot, 0 writes on GET', async (t) => {
  const onCleanup = createCleanupStack(t);
  const root = makeTempDir(onCleanup, 'g127-schema-');

  // 2a. Pre-G127 DB without folder tables -> Store creates both atomically
  const oldDbPath = path.join(root, 'old.sqlite');
  const rawOld = new DatabaseSync(oldDbPath);
  rawOld.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY, data TEXT NOT NULL);');
  assert.equal(inspectProjectFoldersSchema(rawOld), 'none');
  // Read-only snapshot on pre-G127 DB returns empty with 0 writes
  const changesBeforeOldRead = (rawOld.prepare('SELECT total_changes() AS c').get() as any).c;
  const oldSnap = readProjectFoldersSnapshot(rawOld);
  assert.equal(oldSnap.schemaState, 'absent');
  assert.deepEqual(oldSnap.folders, []);
  assert.equal((rawOld.prepare('SELECT total_changes() AS c').get() as any).c, changesBeforeOldRead);
  rawOld.close();

  const migratedStore = new Store(oldDbPath);
  assert.equal(inspectProjectFoldersSchema(migratedStore.db), 'both');
  migratedStore.close();

  // 2b. Interrupted install rolls back cleanly leaving 'none'
  const interruptDb = new DatabaseSync(':memory:');
  onCleanup(() => interruptDb.close());
  assert.throws(() => {
    installProjectFolders(interruptDb, {
      beforeSecondTable: () => {
        throw new Error('simulated crash mid-install');
      },
    });
  }, /simulated crash mid-install/);
  assert.equal(inspectProjectFoldersSchema(interruptDb), 'none');

  // 2c. Half-schema #1: project_folders exists with rows, project_folder_members absent
  const half1Path = path.join(root, 'half1.sqlite');
  const half1 = new DatabaseSync(half1Path);
  const survivingFolderId = randomUUID();
  half1.exec(`
    CREATE TABLE project_folders (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, normalized_name TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      membership_revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  half1
    .prepare('INSERT INTO project_folders VALUES(?, ?, ?, 0, 1, 1, 1000, 1000)')
    .run(survivingFolderId, 'Surviving', 'surviving');
  half1.close();

  assert.throws(
    () => new Store(half1Path),
    (err: any) => err instanceof ProjectFolderError && err.status === 500 && err.code === 'INCOMPLETE_FOLDERS_SCHEMA',
  );
  const checkHalf1 = new DatabaseSync(half1Path);
  assert.equal(inspectProjectFoldersSchema(checkHalf1), 'incomplete_folders_only');
  assert.equal((checkHalf1.prepare('SELECT COUNT(*) AS n FROM project_folders').get() as any).n, 1);
  assert.throws(
    () => readProjectFoldersSnapshot(checkHalf1),
    (err: any) => err instanceof ProjectFolderError && err.status === 500 && err.code === 'INCOMPLETE_FOLDERS_SCHEMA',
  );
  checkHalf1.close();

  // 2d. Half-schema #2: project_folder_members exists with rows, project_folders absent
  const half2Path = path.join(root, 'half2.sqlite');
  const half2 = new DatabaseSync(half2Path);
  half2.exec(`
    CREATE TABLE project_folder_members (
      project_id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  half2.prepare('INSERT INTO project_folder_members VALUES(?, ?, 1000)').run(randomUUID(), randomUUID());
  half2.close();

  assert.throws(
    () => new Store(half2Path),
    (err: any) => err instanceof ProjectFolderError && err.status === 500 && err.code === 'INCOMPLETE_FOLDERS_SCHEMA',
  );
  const checkHalf2 = new DatabaseSync(half2Path);
  assert.equal(inspectProjectFoldersSchema(checkHalf2), 'incomplete_members_only');
  assert.equal((checkHalf2.prepare('SELECT COUNT(*) AS n FROM project_folder_members').get() as any).n, 1);
  checkHalf2.close();

  // 2e. 2-connection GET snapshot consistency & 0 writes
  const walDbPath = path.join(root, 'wal.sqlite');
  const writerStore = new Store(walDbPath);
  onCleanup(() => writerStore.close());
  const f1 = createProjectFolder(writerStore.db, {name: 'First'}, () => {}).folder;
  const p1 = randomUUID();
  const p2 = randomUUID();
  assignProjectsToFolder(
    writerStore.db,
    {folderId: f1.id, items: [{projectId: p1, expectedCurrentFolderId: null}]},
    () => {},
  );

  const readerDb = new DatabaseSync(walDbPath);
  onCleanup(() => readerDb.close());
  const readerChangesBefore = (readerDb.prepare('SELECT total_changes() AS c').get() as any).c;

  // Mid-snapshot, connection #2 creates a 2nd folder and moves p1 -> f2 and assigns p2 -> f2!
  let concurrentFolderId = '';
  const snap = readProjectFoldersSnapshot(readerDb, {
    afterFoldersRead: () => {
      const f2 = createProjectFolder(writerStore.db, {name: 'Second'}, () => {}).folder;
      concurrentFolderId = f2.id;
      assignProjectsToFolder(
        writerStore.db,
        {
          folderId: f2.id,
          items: [
            {projectId: p1, expectedCurrentFolderId: f1.id},
            {projectId: p2, expectedCurrentFolderId: null},
          ],
        },
        () => {},
      );
    },
  });
  assert.ok(concurrentFolderId);
  assert.equal((readerDb.prepare('SELECT total_changes() AS c').get() as any).c, readerChangesBefore, '0 writes on reader connection');
  // Connection #1 MUST see the consistent pre-write snapshot: only f1, with p1 in f1 and p2 unassigned!
  const projected = projectCatalogFolders(snap, [{id: p1}, {id: p2}]);
  assert.equal(projected.projectFolders.length, 1);
  assert.deepEqual(projected.projectFolders[0].projectIds, [p1]);
  assert.equal(projected.projects.find((p) => p.id === p1)?.folderId, f1.id);
  assert.equal(projected.projects.find((p) => p.id === p2)?.folderId, null);

  // Next read sees the committed state cleanly
  const snapAfter = readProjectFoldersSnapshot(readerDb);
  const projectedAfter = projectCatalogFolders(snapAfter, [{id: p1}, {id: p2}]);
  assert.equal(projectedAfter.projectFolders.length, 2);
  assert.equal(projectedAfter.projects.find((p) => p.id === p1)?.folderId, concurrentFolderId);
  assert.equal(projectedAfter.projects.find((p) => p.id === p2)?.folderId, concurrentFolderId);

  // Dynamic visibility change (p2 temporarily disappears) leaves DB untouched (0 writes)
  const writerChangesBeforeVis = (writerStore.db.prepare('SELECT total_changes() AS c').get() as any).c;
  const projectedHidden = projectCatalogFolders(readProjectFoldersSnapshot(writerStore.db), [{id: p1}]);
  const f2View = projectedHidden.projectFolders.find((f) => f.id === concurrentFolderId)!;
  assert.deepEqual(f2View.projectIds, [p1]);
  assert.equal(f2View.totalMemberCount, 2);
  assert.equal(f2View.hiddenMemberCount, 1);
  assert.equal((writerStore.db.prepare('SELECT total_changes() AS c').get() as any).c, writerChangesBeforeVis);

  // GET /api/project-folders route via handleManagerReadRoute with 0 writes
  const res = createMockRes();
  const handled = await handleManagerReadRoute(
    {method: 'GET', headers: {}} as any,
    res,
    new URL('http://127.0.0.1/api/project-folders'),
    ['api', 'project-folders'],
    createTestManagerContext({
      cfg: {} as any,
      store: writerStore,
      projectCatalog: {value: {projects: [{id: p1}, {id: p2}], entities: [], revision: '1', checkedAt: '', error: null}} as any,
    }),
  );
  assert.equal(handled, true);
  assert.equal(res.result.status, 200);
  assert.equal(res.result.body.folders.length, 2);
  assert.equal((writerStore.db.prepare('SELECT total_changes() AS c').get() as any).c, writerChangesBeforeVis);
});

// ============================================================================
// Group 3: 1-row compact rename, changed:false, WorkspaceConnection outcome,
//          R4-P2-2 reconciliation state machine
// ============================================================================

test('G127-3: Compact 1-row rename, changed:false, workspaceJson outcome propagation, and R4-P2-2 reconciliation', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());

  const f1 = createProjectFolder(store.db, {name: 'servers'}, () => {}).folder;
  const f2 = createProjectFolder(store.db, {name: 'Other'}, () => {}).folder;
  const p1 = randomUUID();
  assignProjectsToFolder(
    store.db,
    {folderId: f1.id, items: [{projectId: p1, expectedCurrentFolderId: null}]},
    () => {},
  );

  // Case-only rename on the same folder succeeds, changes exactly 1 row, compact payload (no folders/projectIds)
  const changesBefore = (store.db.prepare('SELECT total_changes() AS c').get() as any).c;
  const renamed = renameProjectFolder(store.db, f1.id, {name: 'Servers', expectedRevision: 1});
  const changesAfter = (store.db.prepare('SELECT total_changes() AS c').get() as any).c;
  assert.equal(changesAfter - changesBefore, 1, 'rename must modify exactly 1 row');
  assert.equal(renamed.changed, true);
  assert.equal(renamed.folder.name, 'Servers');
  assert.equal(renamed.folder.revision, 2);
  assert.deepEqual(Object.keys(renamed).sort(), ['changed', 'folder', 'ok']);
  assert.deepEqual(Object.keys(renamed.folder).sort(), ['id', 'name', 'revision', 'updatedAt']);
  // Membership untouched
  assert.equal(
    (store.db.prepare('SELECT folder_id FROM project_folder_members WHERE project_id = ?').get(p1.toLowerCase()) as any).folder_id,
    f1.id,
  );

  // Rename to same name (with whitespace) -> changed: false, 0 SQLite changes, unchanged revision!
  const changesBeforeNoop = (store.db.prepare('SELECT total_changes() AS c').get() as any).c;
  const noop = renameProjectFolder(store.db, f1.id, {name: '  Servers  ', expectedRevision: 2});
  assert.equal(noop.changed, false);
  assert.equal(noop.folder.revision, 2);
  assert.equal((store.db.prepare('SELECT total_changes() AS c').get() as any).c, changesBeforeNoop);

  // Stale revision -> 409 FOLDER_REVISION_CONFLICT; duplicate name -> 409 FOLDER_NAME_CONFLICT
  assert.throws(
    () => renameProjectFolder(store.db, f1.id, {name: 'NewName', expectedRevision: 1}),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'FOLDER_REVISION_CONFLICT',
  );
  assert.throws(
    () => renameProjectFolder(store.db, f1.id, {name: 'other', expectedRevision: 2}),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'FOLDER_NAME_CONFLICT',
  );

  // WorkspaceConnection (workspaceJson) propagates outcome, retryable, code, status, requestFailure
  const conn = new WorkspaceConnection((async (url: string) => {
    if (url === '/api/health') return Response.json({ok: true});
    if (url.endsWith('/unknown')) {
      return Response.json(
        {error: 'Server connection lost', outcome: 'unknown', retryable: false},
        {status: 502},
      );
    }
    return Response.json(
      {ok: false, error: 'Folder changed', code: 'FOLDER_REVISION_CONFLICT'},
      {status: 409},
    );
  }) as typeof fetch);
  await conn.connect();
  await assert.rejects(
    conn.json('/api/project-folders/test/unknown', {method: 'POST'}),
    (err: any) => err.status === 502 && err.outcome === 'unknown' && err.retryable === false && isUnknownFolderWriteError(err),
  );
  await assert.rejects(
    conn.json('/api/project-folders/test/conflict', {method: 'POST'}),
    (err: any) => err.status === 409 && err.code === 'FOLDER_REVISION_CONFLICT' && !isUnknownFolderWriteError(err),
  );

  // R4-P2-2 reconciliation transitions:
  const folderAtRev7: ProjectFolderItem = {
    id: f1.id,
    name: 'Servers',
    sortOrder: 0,
    revision: 7,
    membershipRevision: 1,
    updatedAt: 1000,
    projectIds: [],
    totalMemberCount: 0,
    hiddenMemberCount: 0,
  };

  // (a) Lost ACK on changed:false (same name after trim, same revision 7) -> achieved, NOT failure!
  const pendingNoop: FolderRenameEditorState = {
    folderId: f1.id,
    baseRevision: 7,
    baseName: 'Servers',
    draftName: 'Servers',
    submittedDraft: 'Servers',
    reconcileStatus: 'pending_verify',
    notice: 'Connection unavailable',
    liveRevision: 7,
    liveName: 'Servers',
  };
  const recNoop = reconcileFolderRenameSnapshot(pendingNoop, [folderAtRev7]);
  assert.equal(recNoop.reconcileStatus, 'achieved');
  assert.equal(recNoop.baseRevision, 7);
  assert.match(recNoop.notice, /Desired name “Servers” is already set/);
  assert.doesNotMatch(recNoop.notice, /did not save|could not save/i);

  // (b) Lost ACK on changed:false + user typed newer draft while offline -> preserves newer draft!
  const recNoopNewer = reconcileFolderRenameSnapshot(
    {...pendingNoop, draftName: 'Servers Production'},
    [folderAtRev7],
  );
  assert.equal(recNoopNewer.reconcileStatus, 'achieved');
  assert.equal(recNoopNewer.draftName, 'Servers Production');
  assert.equal(recNoopNewer.baseRevision, 7);
  assert.match(recNoopNewer.notice, /Desired name “Servers” is already set/);

  // (c) Lost ACK on changed:true (rev 7 -> 8) + user typed newer draft -> preserves newer draft & requires explicit rebase!
  const pendingChanged: FolderRenameEditorState = {
    ...pendingNoop,
    submittedDraft: 'Infra',
    draftName: 'Infra 2026',
  };
  const recChangedNewer = reconcileFolderRenameSnapshot(pendingChanged, [
    {...folderAtRev7, name: 'Infra', revision: 8},
  ]);
  assert.equal(recChangedNewer.reconcileStatus, 'conflict');
  assert.equal(recChangedNewer.baseRevision, 7, 'must not silently overwrite baseRevision under newer draft');
  assert.equal(recChangedNewer.liveRevision, 8);
  assert.equal(recChangedNewer.draftName, 'Infra 2026');
  assert.match(recChangedNewer.notice, /Desired name “Infra” is already set/);

  // (d) Lost ACK where live name differs AND revision unchanged (rev 7 === 7) -> shows live name, NO claim about delivery!
  const recDiffSameRev = reconcileFolderRenameSnapshot(
    {...pendingNoop, submittedDraft: 'NewName', draftName: 'NewName'},
    [folderAtRev7],
  );
  assert.equal(recDiffSameRev.reconcileStatus, 'idle');
  assert.equal(recDiffSameRev.baseRevision, 7);
  assert.equal(recDiffSameRev.draftName, 'NewName');
  assert.match(recDiffSameRev.notice, /Currently in catalog: “Servers”/);
  assert.doesNotMatch(recDiffSameRev.notice, /not delivered|did not save/i);

  // (e) Folder deleted while offline -> deleted, draft preserved!
  const recDeleted = reconcileFolderRenameSnapshot({...pendingNoop, draftName: 'Draft'}, []);
  assert.equal(recDeleted.reconcileStatus, 'deleted');
  assert.equal(recDeleted.draftName, 'Draft');
  assert.match(recDeleted.notice, /Folder deleted/);
});

// ============================================================================
// Group 4: Membership CAS, batch rollback, delete with membership_revision &
//          hidden members, independent rename vs assign, reorder CAS
// ============================================================================

test('G127-4: Membership CAS, atomic batch rollback, delete membership_revision + hidden members, reorder CAS', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());

  const fX = createProjectFolder(store.db, {name: 'Folder X'}, () => {}).folder;
  const fY = createProjectFolder(store.db, {name: 'Folder Y'}, () => {}).folder;
  const p1 = randomUUID();
  const p2 = randomUUID();
  const pHidden = randomUUID();

  assignProjectsToFolder(
    store.db,
    {
      folderId: fX.id,
      items: [
        {projectId: p1, expectedCurrentFolderId: null},
        {projectId: pHidden, expectedCurrentFolderId: null},
      ],
    },
    () => {},
  );

  // Move p1 from X -> Y
  assignProjectsToFolder(
    store.db,
    {folderId: fY.id, items: [{projectId: p1, expectedCurrentFolderId: fX.id}]},
    () => {},
  );

  // Stale unassign from X (thinking p1 is still in X) -> 409; p1 remains in Y!
  assert.throws(
    () =>
      assignProjectsToFolder(
        store.db,
        {folderId: null, items: [{projectId: p1, expectedCurrentFolderId: fX.id}]},
        () => {},
      ),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'FOLDER_MEMBERSHIP_CONFLICT',
  );
  assert.equal(
    (store.db.prepare('SELECT folder_id FROM project_folder_members WHERE project_id = ?').get(p1.toLowerCase()) as any).folder_id,
    fY.id,
  );

  // Batch with 1 valid item (p2: null -> fY) and 1 conflicting item (p1: fX -> fY) rolls back COMPLETELY (0 partial writes!)
  const changesBeforeBatch = (store.db.prepare('SELECT total_changes() AS c').get() as any).c;
  assert.throws(
    () =>
      assignProjectsToFolder(
        store.db,
        {
          folderId: fY.id,
          items: [
            {projectId: p2, expectedCurrentFolderId: null},
            {projectId: p1, expectedCurrentFolderId: fX.id},
          ],
        },
        () => {},
      ),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'FOLDER_MEMBERSHIP_CONFLICT',
  );
  assert.equal((store.db.prepare('SELECT total_changes() AS c').get() as any).c, changesBeforeBatch);
  assert.equal(
    store.db.prepare('SELECT folder_id FROM project_folder_members WHERE project_id = ?').get(p2.toLowerCase()),
    undefined,
  );

  // Parallel rename (revision 1 -> 2) does not block assign (membership_revision independent!)
  renameProjectFolder(store.db, fX.id, {name: 'Folder X2', expectedRevision: 1});
  const snapBeforeAdd = readProjectFoldersSnapshot(store.db);
  const fXMeta = snapBeforeAdd.folders.find((f) => f.id === fX.id)!;
  assert.equal(fXMeta.revision, 2);

  // Simulate user opening delete confirmation on fX (captures rev=2, membershipRev=fXMeta.membershipRevision),
  // then another tab adds p2 to fX -> membership_revision increments!
  assignProjectsToFolder(
    store.db,
    {folderId: fX.id, items: [{projectId: p2, expectedCurrentFolderId: null}]},
    () => {},
  );

  // Stale delete fails 409 FOLDER_MEMBERSHIP_CONFLICT
  assert.throws(
    () =>
      deleteProjectFolder(store.db, fX.id, {
        expectedRevision: fXMeta.revision,
        expectedMembershipRevision: fXMeta.membershipRevision,
      }),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'FOLDER_MEMBERSHIP_CONFLICT',
  );

  // Fresh projection reports totalMemberCount=2 (including 1 hidden member when only p2 is visible)
  const freshSnap = readProjectFoldersSnapshot(store.db);
  const projected = projectCatalogFolders(freshSnap, [{id: p2}]);
  const fXView = projected.projectFolders.find((f) => f.id === fX.id)!;
  assert.equal(fXView.totalMemberCount, 2);
  assert.equal(fXView.hiddenMemberCount, 1);

  // Delete with refreshed membershipRevision succeeds and returns BOTH p2 and pHidden
  const del = deleteProjectFolder(store.db, fX.id, {
    expectedRevision: fXView.revision,
    expectedMembershipRevision: fXView.membershipRevision,
  });
  assert.deepEqual(del.unassignedProjectIds.sort(), [p2.toLowerCase(), pHidden.toLowerCase()].sort());
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM project_folder_members WHERE folder_id = ?').get(fX.id) as any).n, 0);

  // Reorder CAS rejects stale expectedOrder (409) and invalid permutation (400)
  const fZ = createProjectFolder(store.db, {name: 'Folder Z'}, () => {}).folder;
  assert.throws(
    () => reorderProjectFolders(store.db, {folderIds: [fZ.id, fY.id], expectedOrder: [fZ.id, fY.id]}),
    (err: any) => err instanceof ProjectFolderError && err.status === 409 && err.code === 'FOLDER_ORDER_CONFLICT',
  );
  assert.throws(
    () => reorderProjectFolders(store.db, {folderIds: [fY.id], expectedOrder: [fY.id, fZ.id]}),
    (err: any) => err instanceof ProjectFolderError && err.status === 400 && err.code === 'INVALID_FOLDER_ORDER',
  );
  const reordered = reorderProjectFolders(store.db, {folderIds: [fZ.id, fY.id], expectedOrder: [fY.id, fZ.id]});
  assert.deepEqual(reordered.order, [fZ.id, fY.id]);
});

// ============================================================================
// Group 5 & 6: Per-UUID disclosure keys + U3 zero raw UUIDs at 0 and 1+ folders
// ============================================================================

test('G127-5 & G127-6: Per-UUID disclosure keys & U3 zero raw UUIDs at 0 and 1+ folders', () => {
  const idA = randomUUID();
  const idB = randomUUID();
  assert.equal(folderDisclosureStorageKey(idA.toUpperCase()), FOLDER_DISCLOSURE_PREFIX + idA.toLowerCase());
  assert.notEqual(folderDisclosureStorageKey(idA), folderDisclosureStorageKey(idB));

  const projNamedId = randomUUID();
  const projUnnamedId = randomUUID();
  const projSingleId = randomUUID();
  const missingProjectId = randomUUID();
  const missingEntityId = randomUUID();
  const folderId = randomUUID();

  const now = new Date().toISOString();
  const leadSpec: any = {
    id: randomUUID(),
    project: projNamedId,
    entity: 'Lead',
    title: 'Lead Title',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-lead'}},
  };
  const auditSpec: any = {
    id: randomUUID(),
    project: projNamedId,
    entity: 'Audit',
    title: 'Audit Title',
    lastEngine: 'gemini',
    defaultEngine: 'gemini',
    engines: {gemini: {profile: '.gemini', sessionId: 'nat-audit'}},
  };
  const helperSpec: any = {
    id: randomUUID(),
    project: projUnnamedId,
    entity: 'Helper',
    title: 'Helper Title',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-helper'}},
  };
  const soloSpec: any = {
    id: randomUUID(),
    project: projSingleId,
    entity: 'Solo',
    title: 'Solo Lane',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-solo'}},
  };

  const projects = [
    {
      id: projNamedId,
      name: 'Alpha',
      description: 'Primary project',
      folderId,
      entities: [leadSpec, auditSpec],
    },
    {
      id: projUnnamedId,
      name: '',
      description: '',
      folderId,
      entities: [helperSpec],
    },
    {
      id: projSingleId,
      name: 'Solo',
      description: '',
      folderId: null,
      entities: [soloSpec],
    },
  ];

  const leadChat: any = {
    id: randomUUID(),
    project: projNamedId,
    entity: 'Lead',
    engine: 'codex',
    profile: '.codex',
    nativeId: 'nat-lead',
    status: 'running',
    title: 'Work progress',
    updatedAt: now,
  };
  leadChat.currentSession = observeCurrentSession({
    spec: leadSpec,
    conversation: leadChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: true,
    policy: projectCurrentPolicy(leadChat, eligibilityDecision('BUSY')),
    delegation: {
      runOrigin: {
        kind: 'colleague',
        depth: 1,
        workId: 'w-origin',
        fromProject: missingProjectId,
        fromEntity: 'ColleagueWorker',
        fromConversationId: 'c-missing-parent',
      },
    },
  });

  const auditChat: any = {
    id: randomUUID(),
    project: projNamedId,
    entity: 'Audit',
    engine: 'gemini',
    profile: '.gemini',
    nativeId: 'nat-audit',
    status: 'waiting_children',
    title: 'Waiting for colleagues',
    updatedAt: now,
  };
  auditChat.currentSession = observeCurrentSession({
    spec: auditSpec,
    conversation: auditChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(auditChat, eligibilityDecision('READY')),
    delegation: {
      waitingOn: {
        taskId: 't1',
        completed: 0,
        active: 2,
        total: 2,
        unknown: 0,
        lanes: [
          {
            workId: 'w1',
            entityId: missingEntityId,
            project: missingProjectId,
            entity: 'PeerLane',
            conversationId: null,
            status: 'running',
            executionStatus: 'running',
            reason: '',
          },
          {
            workId: 'w2',
            entityId: missingEntityId,
            project: missingProjectId,
            entity: '',
            conversationId: null,
            status: 'queued',
            executionStatus: null,
            reason: '',
          },
        ],
      },
    },
  });
  const chats = [leadChat, auditChat];

  const folders: ProjectFolderItem[] = [
    {
      id: folderId,
      name: 'Infrastructure',
      sortOrder: 0,
      revision: 1,
      membershipRevision: 1,
      updatedAt: 1000,
      projectIds: [projNamedId, projUnnamedId],
      totalMemberCount: 2,
      hiddenMemberCount: 0,
    },
  ];

  const assertNoRawUuidsInUserStrings = (html: string, label: string) => {
    const visibleText = html.replace(/<[^>]+>/g, ' ');
    const textUuids = visibleText.match(UUID_GLOBAL_RE) || [];
    assert.deepEqual(textUuids, [], `${label}: found leaked raw UUIDs in visible text: ${textUuids.join(', ')}`);

    for (const attr of ['title', 'aria-label']) {
      const re = new RegExp(`\\s${attr}="([^"]*)"`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) !== null) {
        const attrUuids = m[1].match(UUID_GLOBAL_RE) || [];
        assert.deepEqual(
          attrUuids,
          [],
          `${label}: found leaked raw UUIDs in ${attr}="${m[1]}"`,
        );
      }
    }
  };

  // At 0 folders
  const htmlZero = renderToStaticMarkup(
    React.createElement(ProjectTree, {
      projects,
      folders: [],
      chats,
      selected: '',
      search: '',
      focusProject: projNamedId,
      focusEntity: '',
      onProject: () => {},
      onEntity: () => {},
      onChat: () => {},
      onOpenInsight: () => {},
    }),
  );
  assertNoRawUuidsInUserStrings(htmlZero, 'ProjectTree (0 folders)');
  assert.match(htmlZero, /Project \/ ColleagueWorker/);
  assert.match(htmlZero, /Project \/ PeerLane/);
  assert.match(htmlZero, /• Lane - Queued/);

  // At 1+ folders
  const htmlWithFolders = renderToStaticMarkup(
    React.createElement(ProjectTree, {
      projects,
      folders,
      chats,
      selected: '',
      search: '',
      focusProject: projNamedId,
      focusEntity: '',
      onProject: () => {},
      onEntity: () => {},
      onChat: () => {},
      onOpenInsight: () => {},
      post: async () => ({}),
    }),
  );
  assertNoRawUuidsInUserStrings(htmlWithFolders, 'ProjectTree (1+ folders)');
  assert.match(htmlWithFolders, /Infrastructure/);
  assert.match(htmlWithFolders, /Unassigned/);
});

// ============================================================================
// Group 7: Real scripts/backup.py -> scripts/restore.py round-trip + pre-G127
// ============================================================================

test('G127-7: Real backup.py -> restore.py preserves folder rows before and after passports appear', async (t) => {
  const onCleanup = createCleanupStack(t);
  const root = makeTempDir(onCleanup, 'g127-backup-');
  const cfg: any = {
    testMode: true,
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    runtime: path.join(root, 'runtime'),
    assets: path.join(root, 'assets'),
    projects: path.join(root, 'projects'),
    userRoot: path.join(root, 'profiles'),
    backupRoot: path.join(root, 'backups'),
    kit: path.join(root, 'kit'),
  };
  for (const val of Object.values(cfg)) {
    if (typeof val === 'string') fs.mkdirSync(val, {recursive: true});
  }
  fs.writeFileSync(path.join(cfg.assets, 'index.html'), '<html>ok</html>', 'utf8');

  const p1 = randomUUID();
  const p2 = randomUUID();
  createFakeVaultProject(cfg.projects, 'ProjOne', p1, 'Project One', {handoff: true});
  createFakeVaultProject(cfg.projects, 'ProjTwo', p2, 'Project Two', {handoff: true});

  const store = new Store(path.join(cfg.runtime, 'workspace.sqlite'));
  onCleanup(() => store.close());
  store.create({engine: 'codex', profile: 'mock', cwd: root});

  const folder = createProjectFolder(store.db, {name: 'Server projects'}, () => {}).folder;
  assignProjectsToFolder(
    store.db,
    {
      folderId: folder.id,
      items: [
        {projectId: p1, expectedCurrentFolderId: null},
        {projectId: p2, expectedCurrentFolderId: null},
      ],
    },
    (ids) => verifyAssignableVaultProjects(cfg, ids),
  );

  const server = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const data = body ? JSON.parse(body) : {};
      const result = await (exportBackup as any)(cfg, store, data.recoveryOwner);
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500);
      res.end(JSON.stringify({error: String(e)}));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  onCleanup(() => new Promise<void>((r) => server.close(() => r())));
  cfg.managerPort = (server.address() as any).port;

  const configPath = path.join(cfg.runtime, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(cfg), 'utf8');

  const python =
    process.env.AW_TEST_PYTHON ||
    (process.platform === 'win32' ? 'C:/Program Files/Python314/python.exe' : 'python3');

  const backupRun = await execFileAsync(
    python,
    ['-B', '-X', 'utf8', 'scripts/backup.py', '--config', configPath],
    {windowsHide: true, timeout: 60000},
  );
  const backupReceipt = JSON.parse(backupRun.stdout);
  assert.equal(backupReceipt.accepted, true);
  const archivePath = backupReceipt.archive || path.join(cfg.backupRoot, fs.readdirSync(cfg.backupRoot).find((f) => f.endsWith('.zip'))!);
  assert.ok(fs.existsSync(archivePath), 'backup archive must exist');

  const restoreDest = path.join(root, 'restored-stage');
  await execFileAsync(
    python,
    ['-B', '-X', 'utf8', 'scripts/restore.py', '--archive', archivePath, '--destination', restoreDest],
    {windowsHide: true, timeout: 60000},
  );

  const restoredDbPath = path.join(restoreDest, 'runtime', 'workspace.sqlite');
  const restoredStore = new Store(restoredDbPath);
  onCleanup(() => restoredStore.close());

  // Read BEFORE passports exist in restored projects/: memberships are NOT cleaned up (0 writes)!
  const changesBeforeRead = (restoredStore.db.prepare('SELECT total_changes() AS c').get() as any).c;
  const snapEmptyVault = readProjectFoldersSnapshot(restoredStore.db);
  const projEmptyVault = projectCatalogFolders(snapEmptyVault, []);
  assert.equal(projEmptyVault.projectFolders.length, 1);
  assert.equal(projEmptyVault.projectFolders[0].name, 'Server projects');
  assert.deepEqual(projEmptyVault.projectFolders[0].projectIds, []);
  assert.equal(projEmptyVault.projectFolders[0].totalMemberCount, 2);
  assert.equal(projEmptyVault.projectFolders[0].hiddenMemberCount, 2);
  assert.equal((restoredStore.db.prepare('SELECT total_changes() AS c').get() as any).c, changesBeforeRead);

  // Place passports with the same UUIDs into restored projects/ -> bindings immediately visible!
  const restoredProjects = path.join(restoreDest, 'projects');
  createFakeVaultProject(restoredProjects, 'ProjOne', p1, 'Project One', {handoff: true});
  createFakeVaultProject(restoredProjects, 'ProjTwo', p2, 'Project Two', {handoff: true});
  const snapRestoredVault = projectSnapshot({projects: restoredProjects, userRoot: path.join(restoreDest, 'homes')} as any);
  const projWithPassports = projectCatalogFolders(readProjectFoldersSnapshot(restoredStore.db), snapRestoredVault.projects);
  assert.deepEqual(projWithPassports.projectFolders[0].projectIds.map((id) => id.toLowerCase()).sort(), [p1, p2].map((id) => id.toLowerCase()).sort());
  assert.equal(projWithPassports.projects.every((p) => p.folderId === folder.id), true);
});

// ============================================================================
// Group 8: Real spawned manager.ts HTTP E2E + 2 concurrent SSE clients
// ============================================================================

test('G127-8: Spawned manager.ts HTTP API + 2 SSE clients receive catalog refresh on commit and 0 on 409 rollback', async (t) => {
  const onCleanup = createCleanupStack(t);
  const root = makeTempDir(onCleanup, 'g127-manager-e2e-');
  const cfg: any = {
    testMode: true,
    engineUpdatesEnabled: false,
    backupScheduleEnabled: false,
    dispatcherEnabled: false,
    host: '127.0.0.1',
    port: 0,
    managerPort: 0,
    runtime: path.join(root, 'runtime'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'projects'),
    userRoot: path.join(root, 'profiles'),
    kit: path.join(root, 'kit'),
    assets: path.join(root, 'assets'),
  };
  for (const k of ['runtime', 'work', 'cache', 'projects', 'userRoot', 'kit', 'assets']) {
    fs.mkdirSync(cfg[k], {recursive: true});
  }
  fs.writeFileSync(path.join(cfg.assets, 'index.html'), '<html>ok</html>', 'utf8');

  const pAlpha = randomUUID();
  const pDot = randomUUID();
  createFakeVaultProject(cfg.projects, 'Alpha', pAlpha, 'Alpha', {handoff: true});
  createFakeVaultProject(cfg.projects, '.Team', pDot, 'Dot-Team', {handoff: true});

  // Allocate free port
  const probeSrv = http.createServer();
  await new Promise<void>((r) => probeSrv.listen(0, '127.0.0.1', r));
  const port = (probeSrv.address() as any).port;
  await new Promise<void>((r) => probeSrv.close(() => r()));
  cfg.managerPort = port;
  const cfgPath = path.join(root, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/manager.ts'], {
    cwd: process.cwd(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, AW_CONFIG: cfgPath, AW_ROOT: root},
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d.toString()));
  child.stderr.on('data', (d) => (stderr += d.toString()));
  onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>((r) => child.once('exit', () => r())),
        new Promise<void>((r) =>
          setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
            r();
          }, 3000),
        ),
      ]);
    }
  });

  // Wait for manager ready
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200, `manager failed to start: ${stdout}\n${stderr}`);

  // Connect 2 independent SSE clients
  const connectSse = () =>
    new Promise<{events: any[]; close: () => void}>((resolve, reject) => {
      const events: any[] = [];
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk: string) => {
          buf += chunk;
          const parts = buf.split('\n\n');
          buf = parts.pop() || '';
          for (const frame of parts) {
            const line = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!line) continue;
            const payload = JSON.parse(line.slice(6));
            events.push(payload);
            if (payload.connected) resolve({events, close: () => req.destroy()});
          }
        });
      });
      req.on('error', reject);
    });

  const sse1 = await connectSse();
  const sse2 = await connectSse();
  onCleanup(() => {
    sse1.close();
    sse2.close();
  });

  const waitCatalogEvent = async (client: {events: any[]}, beforeCount: number) => {
    for (let i = 0; i < 40; i++) {
      if (client.events.filter((e) => e.catalog === true).length > beforeCount) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Timed out waiting for catalog SSE event');
  };

  // Create folder via HTTP -> both SSE clients receive { catalog: true }
  const c1Before = sse1.events.filter((e) => e.catalog === true).length;
  const c2Before = sse2.events.filter((e) => e.catalog === true).length;
  const createRes = await fetch(`${baseUrl}/api/project-folders`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      name: 'Working',
      items: [
        {projectId: pAlpha, expectedCurrentFolderId: null},
        {projectId: pDot, expectedCurrentFolderId: null},
      ],
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  await Promise.all([waitCatalogEvent(sse1, c1Before), waitCatalogEvent(sse2, c2Before)]);

  // GET /api/catalog has consistent projectFolders + projects[].folderId including .Team
  const catRes = await fetch(`${baseUrl}/api/catalog`);
  assert.equal(catRes.status, 200);
  const cat = await catRes.json();
  assert.equal(cat.projectFolders.length, 1);
  assert.equal(cat.projectFolders[0].id, created.folder.id);
  assert.equal(cat.projects.find((p: any) => p.id === pAlpha)?.folderId, created.folder.id);
  assert.equal(cat.projects.find((p: any) => p.id === pDot)?.folderId, created.folder.id);

  // Rename via HTTP -> compact response, 0 Vault changes, SSE broadcast
  const vaultHashBefore = hashDirectoryTree(cfg.projects);
  const r1Before = sse1.events.filter((e) => e.catalog === true).length;
  const r2Before = sse2.events.filter((e) => e.catalog === true).length;
  const renameRes = await fetch(`${baseUrl}/api/project-folders/${created.folder.id}/rename`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: 'Primary', expectedRevision: 1}),
  });
  assert.equal(renameRes.status, 200);
  const renamed = await renameRes.json();
  assert.deepEqual(Object.keys(renamed).sort(), ['changed', 'folder', 'ok']);
  assert.equal(renamed.folder.revision, 2);
  assert.equal(hashDirectoryTree(cfg.projects), vaultHashBefore);
  await Promise.all([waitCatalogEvent(sse1, r1Before), waitCatalogEvent(sse2, r2Before)]);

  // Rejected 409 stale rename emits 0 SSE notifications!
  const before409Count1 = sse1.events.filter((e) => e.catalog === true).length;
  const before409Count2 = sse2.events.filter((e) => e.catalog === true).length;
  const staleRes = await fetch(`${baseUrl}/api/project-folders/${created.folder.id}/rename`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: 'Stale', expectedRevision: 1}),
  });
  assert.equal(staleRes.status, 409);
  const staleBody = await staleRes.json();
  assert.equal(staleBody.code, 'FOLDER_REVISION_CONFLICT');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(sse1.events.filter((e) => e.catalog === true).length, before409Count1);
  assert.equal(sse2.events.filter((e) => e.catalog === true).length, before409Count2);

  // Delete folder via HTTP
  const delRes = await fetch(`${baseUrl}/api/project-folders/${created.folder.id}/delete`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({expectedRevision: 2, expectedMembershipRevision: 1}),
  });
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.deletedId, created.folder.id);
  assert.equal(delBody.unassignedProjectIds.length, 2);
});

test('G127-9: P2-3 deduplicates Windows Team/team with Handoff.md and mixed-case working/history UUIDs while preserving true conflicts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-g127-p23-'));
  const projectsRoot = path.join(dir, 'Projects');
  fs.mkdirSync(projectsRoot, {recursive: true});
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  // Case A: PROJECT-MAP registers 'Team', disk has 'team' WITH Handoff.md -> single project row, registered=true, 1 folder member.
  const teamId = randomUUID().toLowerCase();
  const teamDir = path.join(projectsRoot, 'team');
  fs.mkdirSync(path.join(teamDir, '.cohavero'), {recursive: true});
  fs.writeFileSync(
    path.join(teamDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: teamId, name: 'Team', description: '', revision: 1}, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(teamDir, 'Handoff.md'), '# Team\n', 'utf8');
  fs.writeFileSync(
    path.join(projectsRoot, 'PROJECT-MAP.md'),
    '| Project | Status | Description |\n|---|---|---|\n| [[Projects/Team/Handoff.md\\|Team]] | Active | From map |\n',
    'utf8',
  );

  const cfg: any = {projects: projectsRoot, work: dir, cache: dir, runtime: dir, kit: dir, userRoot: dir};
  const snap = projectSnapshot(cfg);
  const matchingTeam = snap.projects.filter((p) => p.id.toLowerCase() === teamId);
  assert.equal(matchingTeam.length, 1, 'Team/team with Handoff.md must not duplicate project row');
  assert.equal(matchingTeam[0].registered, true, 'case-insensitive registry match on win32');
  assert.equal(matchingTeam[0].description, 'From map');

  // Case B: Same UUID in history_projects with UPPERCASE -> canonicalProjectCatalog keeps single working project (working priority).
  HistoryRepository.initialize(
    store.db,
    fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8'),
  );
  new HistoryRepository(store.db).project({
    projectId: teamId.toUpperCase(),
    name: 'Old history',
    description: 'old',
    manifestRevision: '1',
    manifestSource: 'history',
    manifestSourceHash: null,
  });

  const merged = canonicalProjectCatalog(store.db, snap.projects);
  const mergedTeam = merged.filter((p) => p.id.toLowerCase() === teamId);
  assert.equal(mergedTeam.length, 1, 'mixed-case working + history UUID must collapse to 1 working project');
  assert.equal(mergedTeam[0].name, 'Team', 'working passport must win over history row');
  assert.notEqual(mergedTeam[0].status, 'history');

  // Folder projection must agree 1-to-1 with totalMemberCount=1 and 1 project row even if raw mixed-case duplicates are passed.
  const folderRes = createProjectFolder(
    store.db,
    {name: 'Group', items: [{projectId: teamId.toUpperCase(), expectedCurrentFolderId: null}]},
    () => {},
  );
  const folderSnap = readProjectFoldersSnapshot(store.db);
  const proj = projectCatalogFolders(folderSnap, [
    ...merged,
    {...mergedTeam[0], id: teamId.toUpperCase(), name: 'Duplicate'},
  ]);
  assert.equal(proj.projects.filter((p) => p.id.toLowerCase() === teamId).length, 1);
  assert.equal(proj.projectFolders[0].totalMemberCount, 1);
  assert.equal(proj.projectFolders[0].projectIds.length, 1);
  assert.equal(proj.projects[0].folderId, folderRes.folder.id);

  // Case C: Two genuinely distinct directories claiming the SAME UUID (even different case) MUST still fail with conflict!
  const dupDir = path.join(projectsRoot, 'OtherTeam');
  fs.mkdirSync(path.join(dupDir, '.cohavero'), {recursive: true});
  fs.writeFileSync(
    path.join(dupDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: teamId.toUpperCase(), name: 'Conflict', description: '', revision: 1}, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(dupDir, 'Handoff.md'), '# Conflict\n', 'utf8');
  assert.throws(() => projectSnapshot(cfg), /Multiple directories claim the same project UUID/);
});
