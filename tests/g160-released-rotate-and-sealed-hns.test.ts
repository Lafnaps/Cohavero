import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {zstdCompressSync} from 'node:zlib';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerChatSettingsRoute} from '../src/manager-chat-settings-routes.ts';
import {handleHygieneLockRequest} from '../src/hygiene-lock.ts';
import {exportBackup} from '../src/backup.ts';
import {nativeBackupRequirements} from '../src/backup-local-native.ts';
import {installNativeArchives, registerNativeArchive} from '../src/harness-history/native-archive-registry.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Config} from '../src/config.ts';

const execFileAsync = promisify(execFile);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function findPython(): string {
  if (process.env.AW_PYTHON && fs.existsSync(process.env.AW_PYTHON)) return process.env.AW_PYTHON;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function setAgeDays(filePath: string, days: number) {
  const t = new Date(Date.now() - days * 86400 * 1000);
  fs.utimesSync(filePath, t, t);
}

function makeRollout(id: string, lines = 20): Buffer {
  const meta = {
    timestamp: '2026-10-11T07:28:38.000Z',
    type: 'session_meta',
    payload: {id, cwd: path.join(os.tmpdir(), 'cohavero-g160-cwd')},
  };
  const out = [JSON.stringify(meta)];
  for (let i = 0; i < lines; i++) {
    out.push(
      JSON.stringify({
        timestamp: `2026-10-11T07:29:${String(i % 60).padStart(2, '0')}.000Z`,
        type: 'response_item',
        payload: {
          type: 'message',
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: [{type: 'input_text', text: `G160 message #${i} ${'a'.repeat(64)}`}],
        },
      }),
    );
  }
  return Buffer.from(out.join('\n') + '\n', 'utf8');
}

function mockRes() {
  let statusCode = 200;
  let body = '';
  const res: any = {
    destroyed: false,
    setHeader() {},
    writeHead(code: number) {
      statusCode = code;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
    },
  };
  return {
    res,
    result: () => ({status: statusCode, json: body ? JSON.parse(body) : null}),
  };
}

function ensureHnsTables(store: Store, approvedRoots: Record<string, string>) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS harness_store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS harness_native_sources (
      id TEXT PRIMARY KEY,
      engine TEXT NOT NULL,
      profile TEXT NOT NULL,
      session_id TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS history_artifacts (
      namespace TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      PRIMARY KEY (namespace, id)
    );
  `);
  installNativeArchives(store.db);
  store.db
    .prepare("INSERT OR REPLACE INTO harness_store_meta(key, value) VALUES('native_source_roots', ?)")
    .run(JSON.stringify({version: 1, approvedRoots}));
}

function insertReadyHnsAndArchive(params: {
  store: Store;
  sourceId: string;
  archiveId: string;
  generation: string;
  profile: string;
  sessionId: string;
  rootId: string;
  relativePath: string;
  sourceFile: string;
  sourceBytes: Buffer;
  archiveFile: string;
  sealed: boolean;
  confirmedBytes?: number;
  uncommittedAppend?: boolean;
}) {
  const {
    store,
    sourceId,
    archiveId,
    generation,
    profile,
    sessionId,
    rootId,
    relativePath,
    sourceFile,
    sourceBytes,
    archiveFile,
    sealed,
    confirmedBytes = sourceBytes.length,
    uncommittedAppend = false,
  } = params;

  const stSrc = fs.lstatSync(sourceFile, {bigint: true});
  const hdrLen = Math.min(4096, sourceBytes.length);
  const bndOff = Math.max(0, sourceBytes.length - hdrLen);
  const hnsRow = {
    id: sourceId,
    revision: 1,
    status: 'ready',
    unknown: null,
    supersededBy: null,
    generation,
    seedHash: generation,
    rootId,
    relativePath,
    cursor: {
      offset: confirmedBytes,
      nextOrdinal: 20,
      header: {offset: 0, bytes: hdrLen, sha256: sha(sourceBytes.subarray(0, hdrLen))},
      boundary: {offset: bndOff, bytes: sourceBytes.length - bndOff, sha256: sha(sourceBytes.subarray(bndOff))},
    },
    bootstrap: null,
    observation: {bytes: confirmedBytes, maxBytes: confirmedBytes},
    fileIdentity: {dev: String(stSrc.dev), ino: String(stSrc.ino), birthtimeNs: String(stSrc.birthtimeNs)},
    identity: {engine: 'codex', profile, sessionId},
  };
  store.db
    .prepare('INSERT INTO harness_native_sources(id, engine, profile, session_id, data) VALUES(?,?,?,?,?)')
    .run(sourceId, 'codex', profile, sessionId, JSON.stringify(hnsRow));

  fs.mkdirSync(path.dirname(archiveFile), {recursive: true});
  fs.writeFileSync(archiveFile, sourceBytes);
  const stArch = fs.lstatSync(archiveFile, {bigint: true});
  registerNativeArchive(store.db, {
    archiveId,
    sourceId,
    generation,
    engine: 'codex',
    profile,
    sessionId,
    file: archiveFile,
    confirmedBytes,
    sealed,
    sha256: sealed ? sha(sourceBytes) : null,
    fileIdentity: {dev: String(stArch.dev), ino: String(stArch.ino)},
  });

  if (uncommittedAppend) {
    store.db
      .prepare(
        `INSERT INTO history_native_archive_appends(
          operation_id, archive_id, source_json, archive_revision, before_bytes, bytes, sha256, state, ref_json
        ) VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'op-pending-1',
        archiveId,
        JSON.stringify({sourceId}),
        1,
        confirmedBytes,
        16,
        sha(Buffer.alloc(16)),
        'prepared',
        null,
      );
  }
}

async function verifyBackupWithPython(python: string, exportRoot: string): Promise<any> {
  const scriptDir = path.resolve('scripts').replace(/\\/g, '\\\\');
  const rootArg = exportRoot.replace(/\\/g, '\\\\');
  const code = `import sys, json; from pathlib import Path; sys.path.insert(0, r'${scriptDir}'); import backup; print(json.dumps(backup.verify(Path(r'${rootArg}'))))`;
  const {stdout} = await execFileAsync(python, ['-X', 'utf8', '-c', code], {timeout: 60000});
  return JSON.parse(stdout.trim());
}

test('G160-1: released chats rotate cleanly without touching charter, clear stale canonicalBinding, unblock active sibling, and pass full backup.py verify()', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g160-rel-'));
  const userRoot = path.join(tmp, 'home');
  const dataDir = path.join(tmp, 'data');
  const runtimeDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'work');
  const cacheDir = path.join(tmp, 'cache');
  const assetsDir = path.join(tmp, 'assets');
  const projDir = path.join(tmp, 'vault', 'Orchestration');
  const charterPath = path.join(projDir, 'Entities', 'Orchestration.md');
  fs.mkdirSync(path.dirname(charterPath), {recursive: true});
  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(runtimeDir, {recursive: true});
  fs.mkdirSync(workDir, {recursive: true});
  fs.mkdirSync(cacheDir, {recursive: true});
  fs.mkdirSync(assetsDir, {recursive: true});
  fs.writeFileSync(path.join(assetsDir, 'index.html'), 'g160-ui');

  const sharedSid = '01a12938-4dd0-7501-ae16-9868faf240c2';
  const codexRoot = path.join(userRoot, '.codex', 'sessions', '2026', '10', '11');
  const secondaryRoot = path.join(userRoot, '.codex-secondary', 'sessions', '2026', '10', '11');
  fs.mkdirSync(codexRoot, {recursive: true});
  fs.mkdirSync(secondaryRoot, {recursive: true});
  fs.writeFileSync(path.join(userRoot, '.codex', 'auth.json'), JSON.stringify({tokens: {access_token: 'fixture'}}));
  fs.writeFileSync(path.join(userRoot, '.codex-secondary', 'auth.json'), JSON.stringify({tokens: {access_token: 'fixture'}}));

  const mainRaw = makeRollout(sharedSid, 24);
  const mainFile = path.join(codexRoot, `rollout-2026-10-11T07-28-38-${sharedSid}.jsonl`);
  fs.writeFileSync(mainFile, mainRaw);

  const secondaryRaw = makeRollout(sharedSid, 18);
  const secondaryZstFile = path.join(secondaryRoot, `rollout-2026-10-11T07-28-38-${sharedSid}.jsonl.zst`);
  fs.writeFileSync(secondaryZstFile, zstdCompressSync(secondaryRaw));

  const charterBefore = [
    '---',
    'entity: Orchestration',
    'engine: codex',
    'codex_home_profile: .codex',
    `codex_session_id: ${sharedSid}`,
    '---',
    '# Orchestration',
    '',
  ].join('\n');
  fs.writeFileSync(charterPath, charterBefore, 'utf8');

  const cfg: Config = {
    runtime: runtimeDir,
    databasePath: path.join(dataDir, 'workspace.sqlite'),
    work: workDir,
    cache: cacheDir,
    projects: path.join(tmp, 'vault'),
    kit: path.join(tmp, 'kit'),
    userRoot,
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    powershell: 'pwsh',
    python: findPython(),
    managerPort: 0,
    port: 0,
    localHostId: 'test-host',
    localHostLabel: 'TestHost',
    host: '127.0.0.1',
    assets: assetsDir,
    testMode: true,
    sqliteStorageWrites: true,
  };

  const store = new Store(cfg.databasePath!, {sqliteStorageWrites: true});
  try {
    ensureHnsTables(store, {
      'root-codex': codexRoot,
      'root-secondary': secondaryRoot,
    });
    const canonicalDir = path.join(tmp, 'archive', 'native', 'codex');
    insertReadyHnsAndArchive({
      store,
      sourceId: 'hns-main',
      archiveId: 'arch-main',
      generation: 'gen-main',
      profile: '.codex',
      sessionId: sharedSid,
      rootId: 'root-codex',
      relativePath: path.basename(mainFile),
      sourceFile: mainFile,
      sourceBytes: mainRaw,
      archiveFile: path.join(canonicalDir, 'hns-main', 'arch-main.jsonl'),
      sealed: false,
    });
    insertReadyHnsAndArchive({
      store,
      sourceId: 'hns-secondary',
      archiveId: 'arch-secondary',
      generation: 'gen-secondary',
      profile: '.codex-secondary',
      sessionId: sharedSid,
      rootId: 'root-secondary',
      relativePath: `rollout-2026-10-11T07-28-38-${sharedSid}.jsonl`,
      sourceFile: secondaryZstFile,
      sourceBytes: secondaryRaw,
      archiveFile: path.join(canonicalDir, 'hns-secondary', 'arch-secondary.jsonl'),
      sealed: true,
    });

    const relMain = store.create({
      id: 'chat-rel-main',
      project: 'Orchestration',
      entity: 'Orchestration',
      title: 'Orchestration',
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6-astra',
      cwd: projDir,
      nativeId: sharedSid,
      canonicalBinding: JSON.stringify([projDir, sharedSid, '.codex', 'gpt-6-astra']),
      status: 'paused_by_owner',
      released: true,
    });
    const relSecondary = store.create({
      id: 'chat-rel-secondary',
      project: 'Orchestration',
      entity: 'Orchestration',
      title: 'Orchestration',
      engine: 'codex',
      profile: '.codex-secondary',
      model: 'gpt-6-astra',
      cwd: projDir,
      nativeId: sharedSid,
      canonicalBinding: JSON.stringify([projDir, sharedSid, '.codex-secondary', 'gpt-6-astra']),
      status: 'paused_by_owner',
      released: true,
    });
    const activeMain = store.create({
      id: 'chat-active-main',
      project: 'Orchestration',
      entity: 'Orchestration',
      title: 'Orchestration',
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6.2-astra',
      cwd: projDir,
      nativeId: sharedSid,
      canonicalBinding: JSON.stringify([projDir, sharedSid, '.codex', 'gpt-6.2-astra']),
      status: 'completed',
      released: false,
    });

    const specObj = {
      id: 'Orchestration/Orchestration',
      project: 'Orchestration',
      entity: 'Orchestration',
      title: 'Orchestration',
      cwd: projDir,
      charter: charterPath,
      memory: '',
      restore: '',
      lastEngine: 'codex' as const,
      defaultEngine: 'codex' as const,
      engines: {
        codex: {profile: '.codex', sessionId: sharedSid, model: 'gpt-6.2-astra', filter: ''},
        claude: {profile: '.claude', sessionId: '', model: 'sonnet', filter: ''},
        gemini: {profile: '.gemini', sessionId: '', model: 'gemini-3', filter: ''},
      },
    };

    const workspaceMail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, workspaceMail);
    const ownerStops = new OwnerStopStore(store);
    const insights = new WorkspaceInsights(store, workspaceMail);
    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail,
      ownerTasks,
      ownerStops,
      insights,
      observeExternalProcesses: async () => ({checkedAt: new Date().toISOString(), error: null, processes: []}),
      projectCatalog: {
        value: {entities: [specObj], projects: []},
        list: () => [],
        refresh: () => {},
        findEntity: () => specObj,
      } as any,
      entitySpec: () => specObj as any,
      dispatch: {
        incomingAdmission: (cid: string, _i?: any, _d?: any, _m?: any, _p?: any, ownChanging?: boolean) => {
          if (ctx.lanes.isChanging(cid) && !ownChanging) {
            return {allowed: false, eligibility: eligibilityDecision('BUSY', 'rev-busy')};
          }
          return {allowed: true, eligibility: eligibilityDecision('READY', 'rev-ready')};
        },
        assertCurrentEntity: () => {},
      },
    });
    ctx.sessions = createSessionProjector(ctx);

    const callGetOpts = async (cid: string) => {
      const m = mockRes();
      await handleConversationReadRoute(
        {method: 'GET'} as any,
        m.res,
        new URL(`http://127.0.0.1/api/conversations/${cid}/rotate-session-options`),
        ['api', 'conversations', cid, 'rotate-session-options'],
        store.get(cid),
        ctx,
      );
      return m.result();
    };
    const callPostRotate = async (cid: string, payload: any) => {
      const m = mockRes();
      await handleManagerChatSettingsRoute(
        {method: 'POST', headers: {}} as any,
        m.res,
        ['api', 'conversations', cid, 'rotate-session'],
        cid,
        store.get(cid),
        {...ctx, body: async () => payload},
      );
      return m.result();
    };

    // 1. Before rotating released sibling, activeMain cannot remove mainFile because relMain shares it
    const optsActiveBefore = await callGetOpts(activeMain.id);
    assert.equal(optsActiveBefore.status, 200);
    assert.equal(optsActiveBefore.json.allowed, true);
    assert.equal(optsActiveBefore.json.current.canRemoveFile, false);
    assert.deepEqual(optsActiveBefore.json.current.sharedWithChatIds, [relMain.id]);

    // 2. Released relMain IS now allowed to rotate (without removing shared file & without touching charter!)
    const optsRelMain = await callGetOpts(relMain.id);
    assert.equal(optsRelMain.status, 200);
    assert.equal(optsRelMain.json.allowed, true);
    assert.equal(optsRelMain.json.current.canRemoveFile, false);

    const rotRelMain = await callPostRotate(relMain.id, {
      removeNativeFile: false,
      expectedRevision: optsRelMain.json.controlRevision,
      expectedEngine: 'codex',
      expectedProfile: '.codex',
      expectedNativeId: sharedSid,
    });
    assert.equal(rotRelMain.status, 200);
    assert.equal(rotRelMain.json.ok, true);
    assert.equal(rotRelMain.json.rotated.fileRemoved, false);
    assert.equal(rotRelMain.json.rotated.charterUpdated, false);
    assert.equal(fs.existsSync(mainFile), true, 'shared file must remain until active sibling rotates');
    assert.equal(fs.readFileSync(charterPath, 'utf8'), charterBefore, 'released chat must NEVER alter charter');

    const updatedRelMain = store.get(relMain.id);
    assert.equal(updatedRelMain.released, true, 'released flag must be preserved');
    assert.equal(updatedRelMain.status, 'paused_by_owner', 'paused_by_owner status must be preserved');
    assert.equal(updatedRelMain.nativeId, null);
    assert.equal(JSON.parse(updatedRelMain.canonicalBinding!)[1], '', 'stale sessionId in canonicalBinding must be cleared');

    // 3. Now activeMain is the sole owner of mainFile -> canRemoveFile=true -> archives, seals open archive, updates charter & deletes!
    const optsActiveAfter = await callGetOpts(activeMain.id);
    assert.equal(optsActiveAfter.status, 200);
    assert.equal(optsActiveAfter.json.allowed, true);
    assert.equal(optsActiveAfter.json.current.canRemoveFile, true);
    assert.deepEqual(optsActiveAfter.json.current.sharedWithChatIds, []);

    const rotActive = await callPostRotate(activeMain.id, {
      removeNativeFile: true,
      expectedRevision: optsActiveAfter.json.controlRevision,
      expectedEngine: 'codex',
      expectedProfile: '.codex',
      expectedNativeId: sharedSid,
    });
    assert.equal(rotActive.status, 200);
    assert.equal(rotActive.json.rotated.fileRemoved, true);
    assert.equal(rotActive.json.rotated.charterUpdated, true);
    assert.equal(fs.existsSync(mainFile), false, '3 GiB class mainFile must be removed after verified archive');
    assert.equal(fs.existsSync(rotActive.json.rotated.archiveFile), true);
    assert.match(fs.readFileSync(charterPath, 'utf8'), /codex_session_id:\s*$/m);

    // Open archive must be sealed with real non-NULL SHA-256
    const archRow = store.db
      .prepare('SELECT sealed, sha256 FROM history_native_archives WHERE archive_id=?')
      .get('arch-main') as any;
    assert.equal(archRow.sealed, 1);
    assert.equal(archRow.sha256, sha(mainRaw));

    // 4. Solo released relSecondary with .jsonl.zst rotates & removes .zst cleanly while staying released=true
    const optsRelSecondary = await callGetOpts(relSecondary.id);
    assert.equal(optsRelSecondary.status, 200);
    assert.equal(optsRelSecondary.json.allowed, true);
    assert.equal(optsRelSecondary.json.current.canRemoveFile, true);

    const rotRelSecondary = await callPostRotate(relSecondary.id, {
      removeNativeFile: true,
      expectedRevision: optsRelSecondary.json.controlRevision,
      expectedEngine: 'codex',
      expectedProfile: '.codex-secondary',
      expectedNativeId: sharedSid,
    });
    assert.equal(rotRelSecondary.status, 200);
    assert.equal(rotRelSecondary.json.rotated.fileRemoved, true);
    assert.equal(rotRelSecondary.json.rotated.charterUpdated, false);
    assert.equal(fs.existsSync(secondaryZstFile), false, 'released solo .zst must be removed after archive');
    assert.equal(fs.existsSync(rotRelSecondary.json.rotated.archiveFile), true);
    assert.equal(store.get(relSecondary.id).released, true);
    assert.equal(store.get(relSecondary.id).status, 'paused_by_owner');

    // 5. Full E2E backup export + Python backup.py::verify() MUST pass with 0 remaining native requirements!
    assert.equal(nativeBackupRequirements(store.db).length, 0);
    const exported = await exportBackup({...cfg, testMode: false}, store);
    const proof = await verifyBackupWithPython(cfg.python, exported.root);
    assert.equal(proof.sqliteStorage, 'verified');
  } finally {
    store.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('G160-2: hygiene retire_sealed_hns archives & unlinks unbound sealed=1 HNS files cleanly, rejects unsealed/pending/grown/bound/offline/external_run, and passes backup.py verify()', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g160-hns-'));
  const userRoot = path.join(tmp, 'home');
  const dataDir = path.join(tmp, 'data');
  const runtimeDir = path.join(tmp, 'state');
  const workDir = path.join(tmp, 'work');
  const cacheDir = path.join(tmp, 'cache');
  const assetsDir = path.join(tmp, 'assets');
  const archiveDir = path.join(tmp, 'hygiene-archives');
  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(runtimeDir, {recursive: true});
  fs.mkdirSync(workDir, {recursive: true});
  fs.mkdirSync(cacheDir, {recursive: true});
  fs.mkdirSync(assetsDir, {recursive: true});
  fs.writeFileSync(path.join(assetsDir, 'index.html'), 'g160-ui');

  const sessRoot = path.join(userRoot, '.codex-test2', 'sessions', '2026', '10', '03');
  fs.mkdirSync(sessRoot, {recursive: true});
  fs.writeFileSync(path.join(userRoot, '.codex-test2', 'auth.json'), JSON.stringify({tokens: {access_token: 'fixture'}}));
  const canonicalDir = path.join(tmp, 'archive', 'native', 'codex');

  const sidOk = '01a100d4-e271-7201-b710-f7135f29108a';
  const sidUnsealed = '01a100d4-e271-7201-b710-f7135f29108b';
  const sidPending = '01a100d4-e271-7201-b710-f7135f29108c';
  const sidGrown = '01a100d4-e271-7201-b710-f7135f29108d';
  const sidBound = '01a100d4-e271-7201-b710-f7135f29108e';

  const makeFile = (sid: string, lines: number) => {
    const raw = makeRollout(sid, lines);
    const fp = path.join(sessRoot, `rollout-2026-10-03T11-15-14-${sid}.jsonl`);
    fs.writeFileSync(fp, raw);
    setAgeDays(fp, 30);
    return {fp, raw};
  };

  const fOk = makeFile(sidOk, 20);
  const fUnsealed = makeFile(sidUnsealed, 15);
  const fPending = makeFile(sidPending, 15);
  const fGrown = makeFile(sidGrown, 15);
  const fBound = makeFile(sidBound, 15);

  const cfg: Config = {
    runtime: runtimeDir,
    databasePath: path.join(dataDir, 'workspace.sqlite'),
    work: workDir,
    cache: cacheDir,
    projects: path.join(tmp, 'vault'),
    kit: path.join(tmp, 'kit'),
    userRoot,
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    powershell: 'pwsh',
    python: findPython(),
    managerPort: 0,
    port: 0,
    localHostId: 'test-host',
    localHostLabel: 'TestHost',
    host: '127.0.0.1',
    assets: assetsDir,
    testMode: true,
    sqliteStorageWrites: true,
  };

  const store = new Store(cfg.databasePath!, {sqliteStorageWrites: true});
  let externalSid: string | null = null;
  let server: http.Server | null = null;
  try {
    ensureHnsTables(store, {'root-t2': sessRoot});

    insertReadyHnsAndArchive({
      store,
      sourceId: 'hns-ok',
      archiveId: 'arch-ok',
      generation: 'gen-ok',
      profile: '.codex-test2',
      sessionId: sidOk,
      rootId: 'root-t2',
      relativePath: path.basename(fOk.fp),
      sourceFile: fOk.fp,
      sourceBytes: fOk.raw,
      archiveFile: path.join(canonicalDir, 'hns-ok', 'arch-ok.jsonl'),
      sealed: true,
    });
    insertReadyHnsAndArchive({
      store,
      sourceId: 'hns-unsealed',
      archiveId: 'arch-unsealed',
      generation: 'gen-unsealed',
      profile: '.codex-test2',
      sessionId: sidUnsealed,
      rootId: 'root-t2',
      relativePath: path.basename(fUnsealed.fp),
      sourceFile: fUnsealed.fp,
      sourceBytes: fUnsealed.raw,
      archiveFile: path.join(canonicalDir, 'hns-unsealed', 'arch-unsealed.jsonl'),
      sealed: false,
    });
    insertReadyHnsAndArchive({
      store,
      sourceId: 'hns-pending',
      archiveId: 'arch-pending',
      generation: 'gen-pending',
      profile: '.codex-test2',
      sessionId: sidPending,
      rootId: 'root-t2',
      relativePath: path.basename(fPending.fp),
      sourceFile: fPending.fp,
      sourceBytes: fPending.raw,
      archiveFile: path.join(canonicalDir, 'hns-pending', 'arch-pending.jsonl'),
      sealed: true,
      uncommittedAppend: true,
    });
    insertReadyHnsAndArchive({
      store,
      sourceId: 'hns-grown',
      archiveId: 'arch-grown',
      generation: 'gen-grown',
      profile: '.codex-test2',
      sessionId: sidGrown,
      rootId: 'root-t2',
      relativePath: path.basename(fGrown.fp),
      sourceFile: fGrown.fp,
      sourceBytes: fGrown.raw,
      archiveFile: path.join(canonicalDir, 'hns-grown', 'arch-grown.jsonl'),
      sealed: true,
    });
    // Append extra tail bytes on disk AFTER the sealed archive so disk size > confirmed_bytes!
    fs.appendFileSync(fGrown.fp, JSON.stringify({type: 'extra', payload: {text: 'unsaved tail'}}) + '\n');
    setAgeDays(fGrown.fp, 30);

    insertReadyHnsAndArchive({
      store,
      sourceId: 'hns-bound',
      archiveId: 'arch-bound',
      generation: 'gen-bound',
      profile: '.codex-test2',
      sessionId: sidBound,
      rootId: 'root-t2',
      relativePath: path.basename(fBound.fp),
      sourceFile: fBound.fp,
      sourceBytes: fBound.raw,
      archiveFile: path.join(canonicalDir, 'hns-bound', 'arch-bound.jsonl'),
      sealed: true,
    });
    // Bound even via a released conversation -> MUST stay protected!
    store.create({
      id: 'chat-bound-rel',
      project: 'P',
      title: 'Bound Released',
      engine: 'codex',
      profile: '.codex-test2',
      model: 'gpt-5',
      cwd: tmp,
      nativeId: sidBound,
      status: 'paused_by_owner',
      released: true,
    });

    const ctx = createTestManagerContext({
      cfg,
      store,
      observeExternalProcesses: async () => ({
        checkedAt: new Date().toISOString(),
        error: null,
        processes: externalSid
          ? [{pid: 99999, parentPid: 1, name: 'codex.exe', commandLine: `codex resume ${externalSid}`}]
          : [],
      }),
    });

    // Direct negative checks on handleHygieneLockRequest('retire_sealed_hns'):
    // (a) Without active lock -> 409 LOCK_EXPIRED
    const noLock = await handleHygieneLockRequest(
      {
        action: 'retire_sealed_hns',
        token: 'tok-missing',
        profile: '.codex-test2',
        sessionId: sidOk,
        archiveFile: path.join(archiveDir, 'dummy.tar.zst'),
        sha256: sha(fOk.raw),
        bytes: fOk.raw.length,
      },
      ctx,
    );
    assert.equal(noLock.status, 409);
    assert.equal(noLock.body.code, 'LOCK_EXPIRED');

    // (b) With active external OS process on sidOk -> 409 LOCK_BUSY
    const acqExt = await handleHygieneLockRequest(
      {
        action: 'acquire',
        mode: 'archive_prune',
        token: 'tok-ext',
        candidates: [{filePath: fOk.fp, profile: '.codex-test2', sessionId: sidOk, kind: 'sealed_hns', logicalBytes: fOk.raw.length}],
      },
      ctx,
    );
    assert.equal(acqExt.status, 200);
    externalSid = sidOk;
    const extBlocked = await handleHygieneLockRequest(
      {
        action: 'retire_sealed_hns',
        token: 'tok-ext',
        profile: '.codex-test2',
        sessionId: sidOk,
        archiveFile: path.join(archiveDir, 'dummy.tar.zst'),
        sha256: sha(fOk.raw),
        bytes: fOk.raw.length,
      },
      ctx,
    );
    assert.equal(extBlocked.status, 409);
    assert.equal(extBlocked.body.code, 'LOCK_BUSY');
    externalSid = null;
    await handleHygieneLockRequest({action: 'release', token: 'tok-ext'}, ctx);

    // (c) Offline mode MUST NOT touch sealed_hns files!
    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({...cfg, managerPort: 0}), 'utf8');
    const offRes = await execFileAsync(
      cfg.python,
      [
        '-X',
        'utf8',
        path.resolve('scripts/codex-session-hygiene.py'),
        '--config',
        cfgPath,
        '--archive-dir',
        archiveDir,
        '--offline',
        '--no-compress',
        '--apply',
      ],
      {timeout: 8000},
    );
    const offJson = JSON.parse(offRes.stdout.trim());
    assert.equal(offJson.partA.archivedCount, 0);
    assert.equal(fs.existsSync(fOk.fp), true, 'offline mode must never delete sealed HNS files');

    // (d) Live loopback manager server -> ONLY sidOk is archived, retired in DB, and unlinked!
    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/api/health') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      if (req.url === '/internal/maintenance/hygiene-lock') {
        const body = raw ? JSON.parse(raw) : {};
        const out = await handleHygieneLockRequest(body, ctx);
        res.writeHead(out.status, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(out.body));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    fs.writeFileSync(cfgPath, JSON.stringify({...cfg, managerPort: port}), 'utf8');

    const liveRes = await execFileAsync(
      cfg.python,
      [
        '-X',
        'utf8',
        path.resolve('scripts/codex-session-hygiene.py'),
        '--config',
        cfgPath,
        '--archive-dir',
        archiveDir,
        '--no-compress',
        '--require-manager-lock',
        '--apply',
      ],
      {timeout: 8000},
    );
    const liveJson = JSON.parse(liveRes.stdout.trim());
    assert.deepEqual(liveJson.errors, []);
    assert.equal(liveJson.partA.retiredSealedHnsCount, 1);
    assert.equal(liveJson.partA.archivedCount, 1);
    assert.equal(liveJson.partA.archivedRawBytes, fOk.raw.length);
    assert.ok(liveJson.partA.archiveFile && fs.existsSync(liveJson.partA.archiveFile));

    // Only sidOk unlinked; ALL 4 negative-case files strictly preserved!
    assert.equal(fs.existsSync(fOk.fp), false);
    assert.equal(fs.existsSync(fUnsealed.fp), true);
    assert.equal(fs.existsSync(fPending.fp), true);
    assert.equal(fs.existsSync(fGrown.fp), true);
    assert.equal(fs.existsSync(fBound.fp), true);

    // HNS row for sidOk transitioned to status='unknown', unknown.code='hygiene_archived'
    const hnsOkRow = JSON.parse(
      (store.db.prepare('SELECT data FROM harness_native_sources WHERE id=?').get('hns-ok') as any).data,
    );
    assert.equal(hnsOkRow.status, 'unknown');
    assert.equal(hnsOkRow.unknown.code, 'hygiene_archived');
    assert.equal(hnsOkRow.unknown.sha256, sha(fOk.raw));

    // Verify nativeBackupRequirements has ZERO remaining requirement for sidOk
    const remOk = nativeBackupRequirements(store.db).filter((r) => r.nativeId.toLowerCase() === sidOk);
    assert.equal(remOk.length, 0);

    // Verify end-to-end exportBackup + Python backup.py::verify() succeeds cleanly!
    // (Remove uncommitted synthetic append on hns-pending so backup export validates the whole DB cleanly)
    store.db.prepare("DELETE FROM history_native_archive_appends WHERE operation_id='op-pending-1'").run();
    const exported = await exportBackup({...cfg, testMode: false}, store);
    const proof = await verifyBackupWithPython(cfg.python, exported.root);
    assert.equal(proof.sqliteStorage, 'verified');
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    store.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
