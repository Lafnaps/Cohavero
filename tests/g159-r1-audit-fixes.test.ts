import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {zstdCompressSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {nativeBackupRequirements} from '../src/backup-local-native.ts';
import {installNativeArchives, registerNativeArchive} from '../src/harness-history/native-archive-registry.ts';
import {inspectRotateSession, executeRotateSession} from '../src/session-rotate.ts';
import {selectedHistoryScope} from '../src/harness-workflow/conversation-history-view.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Config} from '../src/config.ts';

const execFileAsync = promisify(execFile);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function findPython(): string {
  if (process.env.AW_TEST_PYTHON && fs.existsSync(process.env.AW_TEST_PYTHON)) {
    return process.env.AW_TEST_PYTHON;
  }
  if (process.platform === 'win32') {
    const py314 = 'C:\\Program Files\\Python314\\python.exe';
    if (fs.existsSync(py314)) return py314;
    return 'python';
  }
  return 'python3';
}

function makeRollout(id: string, lines = 30, parentId?: string): Buffer {
  const payload: any = {id, cwd: 'C:\\work'};
  if (parentId) payload.source = {subagent: {thread_spawn: {parent_thread_id: parentId}}};
  const arr = [JSON.stringify({type: 'session_meta', payload})];
  for (let i = 0; i < lines; i++) {
    arr.push(JSON.stringify({type: 'event_msg', payload: {type: 'agent_message', message: `line ${i} ` + 'x'.repeat(200)}}));
  }
  return Buffer.from(arr.join('\n') + '\n', 'utf8');
}

function setAgeDays(fp: string, days: number) {
  const t = new Date(Date.now() - days * 86400 * 1000);
  fs.utimesSync(fp, t, t);
}

test('G159-R1 Part C (C01..C09): strict archive SHA-256 sealing, lagging/superseded coverage, queued/audit/external_run/revision guards, conditional charter, subagent protection, multi-profile history, ambiguity fail-closed, and .zst logical check', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-r1-partc-'));
  let store: Store | undefined;
  try {
    const userRoot = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const projectsDir = path.join(dir, 'projects');
    fs.mkdirSync(dataDir, {recursive: true});
    fs.mkdirSync(projectsDir, {recursive: true});
    const codexSess = path.join(userRoot, '.codex', 'sessions', '2026', '11', '01');
    const codexWorkSess = path.join(userRoot, '.codex-work', 'sessions', '2026', '11', '01');
    fs.mkdirSync(codexSess, {recursive: true});
    fs.mkdirSync(codexWorkSess, {recursive: true});

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    store = new Store(dbPath);
    installNativeArchives(store.db);
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT, profile TEXT, session_id TEXT, project_id TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT);
    `);
    store.db.prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)').run(
      'native_source_roots',
      JSON.stringify({version: 1, approvedRoots: {r1: path.join(userRoot, '.codex'), r2: path.join(userRoot, '.codex-work')}}),
    );

    const cfg = {userRoot, databasePath: dbPath, projects: projectsDir} as Config;
    const projId = '11111111-1111-4111-8111-111111111111';
    const fakeSession = {controlRevision: 'rev-1', execution: {kind: 'idle'}} as any;

    // --- C01 + C02: Lagging bootstrap & pending append refuse deletion; full coverage seals real SHA-256 ---
    const idLag = '10000000-0000-4000-8000-000000000001';
    const lagBytes = makeRollout(idLag, 20);
    const fLag = path.join(codexSess, `rollout-2026-11-01-${idLag}.jsonl`);
    fs.writeFileSync(fLag, lagBytes);
    const stLag = fs.statSync(fLag, {bigint: true});
    const hLag = lagBytes.indexOf(10) + 1;

    store.create({
      id: 'chat-lag', title: 'Lag', project: projId, entity: 'Lag', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idLag, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    const archFileLag = path.join(dir, 'arch-lag.jsonl');
    fs.writeFileSync(archFileLag, lagBytes);
    const stArchLag = fs.statSync(archFileLag, {bigint: true});
    registerNativeArchive(store.db, {
      archiveId: 'arch-lag', sourceId: 'src-lag', generation: 'gen-lag',
      engine: 'codex', profile: '.codex', sessionId: idLag, file: archFileLag,
      confirmedBytes: lagBytes.length, sealed: false, sha256: null,
      fileIdentity: {dev: String(stArchLag.dev), ino: String(stArchLag.ino)},
    });
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-lag', 'codex', '.codex', idLag, projId,
      JSON.stringify({
        id: 'src-lag', seedHash: 'gen-lag', rootId: 'r1',
        relativePath: path.relative(path.join(userRoot, '.codex'), fLag),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: idLag},
        fileIdentity: {dev: String(stLag.dev), ino: String(stLag.ino), birthtimeNs: String(stLag.birthtimeNs)},
        cursor: {offset: hLag, header: {offset: 0, bytes: hLag, sha256: sha(lagBytes.subarray(0, hLag))}, boundary: {offset: 0, bytes: hLag, sha256: sha(lagBytes.subarray(0, hLag))}},
        bootstrap: {phase: 'indexing', cutoff: lagBytes.length},
      }),
    );

    // Must fail closed because bootstrap is still indexing / cursor < file size (C02)
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-lag', request: {removeNativeFile: true},
        isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );
    assert.equal(fs.existsSync(fLag), true);

    // Advance cursor to full bytes, add an UNCOMMITTED append -> MUST fail closed (C01)
    store.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(
      JSON.stringify({
        id: 'src-lag', seedHash: 'gen-lag', rootId: 'r1',
        relativePath: path.relative(path.join(userRoot, '.codex'), fLag),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: idLag},
        fileIdentity: {dev: String(stLag.dev), ino: String(stLag.ino), birthtimeNs: String(stLag.birthtimeNs)},
        cursor: {offset: lagBytes.length, header: {offset: 0, bytes: hLag, sha256: sha(lagBytes.subarray(0, hLag))}, boundary: {offset: 0, bytes: hLag, sha256: sha(lagBytes.subarray(0, hLag))}},
        bootstrap: {phase: 'ready', cutoff: lagBytes.length},
      }),
      'src-lag',
    );
    store.db.prepare("INSERT INTO history_native_archive_appends VALUES('op1','arch-lag','{}',0,0,10,?,'prepared',NULL)").run(sha(Buffer.alloc(10)));
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-lag', request: {removeNativeFile: true},
        isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );
    // Remove pending append, add an UNCOVERED superseded predecessor -> MUST fail closed via nativeBackupRequirements (C02)
    store.db.prepare("DELETE FROM history_native_archive_appends WHERE operation_id='op1'").run();
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-lag-pred', 'codex', '.codex', idLag, projId,
      JSON.stringify({
        id: 'src-lag-pred', seedHash: 'gen-pred', rootId: 'r1',
        relativePath: path.relative(path.join(userRoot, '.codex'), fLag),
        status: 'unknown', supersededBy: 'src-lag',
        unknown: {code: 'source_replaced', at: '2026-11-01T00:00:00Z'},
        identity: {engine: 'codex', profile: '.codex', sessionId: idLag},
        fileIdentity: {dev: '999', ino: '888', birthtimeNs: '1'},
        cursor: {offset: lagBytes.length, header: {offset: 0, bytes: hLag, sha256: sha(lagBytes.subarray(0, hLag))}, boundary: {offset: 0, bytes: hLag, sha256: sha(lagBytes.subarray(0, hLag))}},
      }),
    );
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-lag', request: {removeNativeFile: true},
        isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );
    assert.equal(fs.existsSync(fLag), true);
    // Remove uncovered predecessor -> now sealing succeeds with REAL 64-hex SHA-256 (C01)
    store.db.prepare("DELETE FROM harness_native_sources WHERE id='src-lag-pred'").run();
    const okRot = await executeRotateSession({
      store, cfg, chatId: 'chat-lag', request: {removeNativeFile: true, expectedRevision: 'rev-1', expectedNativeId: idLag},
      isBusy: () => false, entitySpec: () => undefined,
      readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
    });
    assert.equal(okRot.rotated.fileRemoved, true);
    const sealedRow = store.db.prepare("SELECT sealed, sha256, confirmed_bytes FROM history_native_archives WHERE archive_id='arch-lag'").get() as any;
    assert.equal(sealedRow.sealed, 1);
    assert.equal(sealedRow.sha256, sha(lagBytes));
    assert.equal(sealedRow.confirmed_bytes, lagBytes.length);

    // --- C03 + C04: queued message, stopping audit, external_run, stale revision ---
    const idGuard = '20000000-0000-4000-8000-000000000002';
    fs.writeFileSync(path.join(codexSess, `rollout-2026-11-01-${idGuard}.jsonl`), makeRollout(idGuard, 5));
    store.create({
      id: 'chat-guard', title: 'Guard', project: projId, entity: 'Guard', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idGuard, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    // C04: external_run rejected on inspect & execute
    const extObs = {controlRevision: 'rev-ext', execution: {kind: 'external_run'}} as any;
    assert.equal(inspectRotateSession({store, cfg, chat: store.get('chat-guard'), session: extObs, busy: false}).allowed, false);
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-guard', isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => extObs, closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );
    // C04: stale revision rejected before closing agent
    let closedOnStale = false;
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-guard', request: {expectedRevision: 'rev-WRONG'},
        isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession,
        closeIdleAgent: async () => { closedOnStale = true; },
        refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );
    assert.equal(closedOnStale, false);
    // C03: stopping Sidecar Audit rejected
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-guard', isBusy: () => false,
        activeAudit: () => ({auditId: 'a1', status: 'stopping'} as any),
        entitySpec: () => undefined, readCurrentSession: async () => fakeSession,
        closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );
    // C03: queued message rejected
    const qMsg = '22222222-2222-4222-8222-222222222222';
    store.enqueue('chat-guard', qMsg, 'queued prompt', [], {role: 'user'});
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-guard', isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );
    store.patchMessage(qMsg, {status: 'completed'});

    // --- C05 + C06 + C07: conditional charter, protected subagent in savedSessions, multi-profile history preservation ---
    const idMulti = '30000000-0000-4000-8000-000000000003';
    const idSubSaved = '30000000-0000-4000-8000-000000000099';
    const fMulti = path.join(codexSess, `rollout-2026-11-01-${idMulti}.jsonl`);
    const fSubSaved = path.join(codexSess, `rollout-2026-11-01-${idSubSaved}.jsonl`);
    fs.writeFileSync(fMulti, makeRollout(idMulti, 10));
    fs.writeFileSync(fSubSaved, makeRollout(idSubSaved, 5, idMulti));
    const foreignCharter = path.join(projectsDir, 'Multi.md');
    const otherSessionId = '99999999-9999-4999-8999-999999999999';
    fs.writeFileSync(
      foreignCharter,
      `---\nlast_engine: codex\ncodex_home_profile: .codex\ncodex_session_id: ${otherSessionId}\n---\n# Multi\n`,
      'utf8',
    );
    store.create({
      id: 'chat-multi', title: 'Multi', project: projId, entity: 'Multi', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idMulti, nativePath: null, nativeHistoryProfiles: ['.codex-work'],
      status: 'completed', pool: ['.codex'], autoContinue: false, runFile: null,
      bootstrap: '', task: '', taskState: '', testSession: false,
    });
    // Another chat saves idSubSaved in savedSessionsByEngine.codex -> must NOT be deleted (C06)
    store.create({
      id: 'chat-other-saved', title: 'OtherSaved', project: projId, entity: 'OtherSaved', cwd: dir,
      engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', effort: 'high',
      nativeId: null, nativePath: null, status: 'completed', pool: ['.gemini'],
      savedSessionsByEngine: {codex: {profile: '.codex', model: 'gpt-5', nativeId: idSubSaved, savedAt: '2026-11-01T00:00:00Z'}},
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    // Register canonical history conversations in BOTH .codex AND .codex-work (C07)
    for (const [sidKey, profName, rootKey] of [['s-m1', '.codex', 'r1'], ['s-m2', '.codex-work', 'r2']] as const) {
      store.canonical?.history.conversation({ref: {namespace: `native:codex:${profName}`, id: idMulti}, projectId: projId, entityId: 'Multi', title: 'Multi'});
      if (profName === '.codex-work') {
        const fw = path.join(codexWorkSess, `rollout-2026-11-01-${idMulti}.jsonl`);
        fs.writeFileSync(fw, makeRollout(idMulti, 3));
        const stw = fs.statSync(fw, {bigint: true});
        store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
          sidKey, 'codex', profName, idMulti, projId,
          JSON.stringify({id: sidKey, seedHash: 'g', rootId: rootKey, relativePath: path.relative(path.join(userRoot, profName), fw), status: 'ready', identity: {engine: 'codex', profile: profName, sessionId: idMulti}, fileIdentity: {dev: String(stw.dev), ino: String(stw.ino), birthtimeNs: String(stw.birthtimeNs)}, cursor: {offset: 10, header: {offset: 0, bytes: 10, sha256: sha(Buffer.alloc(10))}, boundary: {offset: 0, bytes: 10, sha256: sha(Buffer.alloc(10))}}}),
        );
      }
    }
    const multiRot = await executeRotateSession({
      store, cfg, chatId: 'chat-multi', request: {removeNativeFile: true, pruneSubagents: true},
      isBusy: () => false,
      entitySpec: () => ({charter: foreignCharter, engines: {codex: {profile: '.codex', model: 'gpt-5', sessionId: otherSessionId, filter: ''}}} as any),
      readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
    });
    assert.equal(multiRot.rotated.charterUpdated, false, 'C05: charter pointing to another session must stay untouched');
    assert.match(fs.readFileSync(foreignCharter, 'utf8'), new RegExp(otherSessionId));
    assert.equal(fs.existsSync(fSubSaved), true, 'C06: subagent referenced in another chat savedSessionsByEngine must survive');
    const multiScopeAfter = selectedHistoryScope(store, 'chat-multi');
    assert.ok(
      multiScopeAfter.sources.some((s: any) => s.namespace === 'native:codex:.codex-work' && s.id === idMulti),
      'C07: pre-rotation nativeHistoryProfiles source must remain visible after rotation',
    );

    // --- C08: ambiguous duplicate files fail closed; C09: corrupt .zst fails closed & valid .zst records logicalSha256 ---
    const idAmb = '40000000-0000-4000-8000-000000000004';
    fs.writeFileSync(path.join(codexSess, `rollout-a-${idAmb}.jsonl`), makeRollout(idAmb, 5));
    fs.writeFileSync(path.join(codexSess, `rollout-b-${idAmb}.jsonl`), makeRollout(idAmb, 5));
    store.create({
      id: 'chat-amb', title: 'Amb', project: projId, entity: 'Amb', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idAmb, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-amb', isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
      (e: any) => e.status === 409,
    );

    const idCorruptZst = '50000000-0000-4000-8000-000000000005';
    const fCorruptZst = path.join(codexSess, `rollout-2026-11-01-${idCorruptZst}.jsonl.zst`);
    fs.writeFileSync(fCorruptZst, Buffer.from('NOT_VALID_ZSTD_DATA'));
    store.create({
      id: 'chat-corrupt-zst', title: 'CorruptZst', project: projId, entity: 'CorruptZst', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idCorruptZst, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    await assert.rejects(
      executeRotateSession({
        store, cfg, chatId: 'chat-corrupt-zst', request: {removeNativeFile: true},
        isBusy: () => false, entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
      }),
    );
    assert.equal(fs.existsSync(fCorruptZst), true, 'C09: corrupt .zst must NOT be deleted');

    const idGoodZst = '60000000-0000-4000-8000-000000000006';
    const goodRaw = makeRollout(idGoodZst, 15);
    const goodZst = zstdCompressSync(goodRaw);
    const fGoodZst = path.join(codexSess, `rollout-2026-11-01-${idGoodZst}.jsonl.zst`);
    fs.writeFileSync(fGoodZst, goodZst);
    store.create({
      id: 'chat-good-zst', title: 'GoodZst', project: projId, entity: 'GoodZst', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idGoodZst, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    const zstRot = await executeRotateSession({
      store, cfg, chatId: 'chat-good-zst', request: {removeNativeFile: true},
      isBusy: () => false, entitySpec: () => undefined,
      readCurrentSession: async () => fakeSession, closeIdleAgent: async () => {}, refreshCatalog: () => {},
    });
    assert.equal(zstRot.rotated.fileRemoved, true);
    assert.equal(zstRot.rotated.logicalBytes, goodRaw.length);
    assert.equal(zstRot.rotated.rawSha256, sha(goodRaw));
    assert.equal(zstRot.rotated.containerSha256, sha(goodZst));
  } finally {
    try { store?.close(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G159-R1 Parts A & B (A01..A04, AB01, B01..B04): strict schema, cross-engine saved/canonical protection, HNS precedence, cursor-clamped coverage, cryptographic proof check, draft busy propagation, view cap, and manager loopback lock + Win32 exclusive handle', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-r1-ab-'));
  let store: Store | undefined;
  let server: http.Server | undefined;
  let openFd: number | undefined;
  try {
    const py = findPython();
    const script = path.resolve('scripts/codex-session-hygiene.py');

    // --- A01: Empty foreign SQLite DB MUST fail closed ---
    const emptyDb = path.join(dir, 'empty.sqlite');
    const edb = new DatabaseSync(emptyDb);
    edb.exec('CREATE TABLE foreign_table(x INT)');
    edb.close();
    const emptyCfg = path.join(dir, 'empty-cfg.json');
    fs.writeFileSync(emptyCfg, JSON.stringify({userRoot: path.join(dir, 'home'), databasePath: emptyDb}), 'utf8');
    await assert.rejects(
      execFileAsync(py, ['-B', '-X', 'utf8', script, '--config', emptyCfg, '--offline', '--dry-run']),
      /missing required table/i,
    );

    const userRoot = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const archiveDir = path.join(dir, 'archives');
    fs.mkdirSync(dataDir, {recursive: true});
    const codexSess = path.join(userRoot, '.codex', 'sessions', '2026', '11', '01');
    const codexWorkSess = path.join(userRoot, '.codex-work', 'sessions', '2026', '11', '01');
    const codexArch = path.join(userRoot, '.codex', 'archived_sessions');
    fs.mkdirSync(codexSess, {recursive: true});
    fs.mkdirSync(codexWorkSess, {recursive: true});
    fs.mkdirSync(codexArch, {recursive: true});

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    store = new Store(dbPath);
    installNativeArchives(store.db);
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT, profile TEXT, session_id TEXT, project_id TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS history_artifacts(namespace TEXT, id TEXT, kind TEXT, metadata_json TEXT, PRIMARY KEY(namespace, id));
    `);
    store.db.prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)').run(
      'native_source_roots',
      JSON.stringify({version: 1, approvedRoots: {r1: path.join(userRoot, '.codex'), r2: path.join(userRoot, '.codex-work')}}),
    );

    const projId = '11111111-1111-4111-8111-111111111111';
    const idSavedOnGemini = 'a1111111-1111-4111-8111-111111111111';
    const idCanonicalDiff = 'a2222222-2222-4222-8222-222222222222';
    const idHnsInArchived = 'a3333333-3333-4333-8333-333333333333';
    const idTamperedExact = 'b2222222-2222-4222-8222-222222222222';
    const idAb01Uncovered = 'ab010000-0000-4000-8000-000000000001';
    const idBusyCanon = 'b3333333-3333-4333-8333-333333333333';
    const idOverCap = 'b4444444-4444-4444-8444-444444444444';
    const idExtOpen = 'b1111111-1111-4111-8111-111111111111';
    const idOkCompress = 'b5555555-5555-4555-8555-555555555555';
    const idUnrelatedA04 = 'a4444444-4444-4444-8444-444444444444';

    const fUnrelA04 = path.join(codexSess, `rollout-2026-11-01-${idUnrelatedA04}.jsonl`);
    fs.writeFileSync(fUnrelA04, makeRollout(idUnrelatedA04, 10));
    setAgeDays(fUnrelA04, 20);

    // A02: Gemini chat with savedSessionsByEngine.codex + chat with canonicalBinding having different arr[1]
    const fSavedGem = path.join(codexSess, `rollout-2026-11-01-${idSavedOnGemini}.jsonl`);
    fs.writeFileSync(fSavedGem, makeRollout(idSavedOnGemini, 15));
    setAgeDays(fSavedGem, 20);
    store.create({
      id: 'chat-gem-saved', title: 'GemSaved', project: projId, entity: 'GemSaved', cwd: dir,
      engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', effort: 'high',
      nativeId: null, nativePath: null, status: 'completed', pool: ['.gemini'],
      savedSessionsByEngine: {codex: {profile: '.codex', model: 'gpt-5', nativeId: idSavedOnGemini, savedAt: '2026-11-01T00:00:00Z'}},
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });

    const fCanonDiff = path.join(codexWorkSess, `rollout-2026-11-01-${idCanonicalDiff}.jsonl`);
    fs.writeFileSync(fCanonDiff, makeRollout(idCanonicalDiff, 15));
    setAgeDays(fCanonDiff, 20);
    store.create({
      id: 'chat-canon-diff', title: 'CanonDiff', project: projId, entity: 'CanonDiff', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: null, nativePath: null,
      canonicalBinding: JSON.stringify(['codex', idCanonicalDiff, '.codex-work']),
      status: 'completed', pool: ['.codex'], autoContinue: false, runFile: null,
      bootstrap: '', task: '', taskState: '', testSession: false,
    });

    // A03: HNS pointing into archived_sessions must be protected!
    const fHnsArch = path.join(codexArch, `rollout-2026-11-01-${idHnsInArchived}.jsonl`);
    const bytesHnsArch = makeRollout(idHnsInArchived, 10);
    fs.writeFileSync(fHnsArch, bytesHnsArch);
    setAgeDays(fHnsArch, 20);
    const stHnsArch = fs.statSync(fHnsArch, {bigint: true});
    const hLenArch = bytesHnsArch.indexOf(10) + 1;
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-hns-arch', 'codex', '.codex', idHnsInArchived, projId,
      JSON.stringify({
        id: 'src-hns-arch', seedHash: 'ga', rootId: 'r1',
        relativePath: path.relative(path.join(userRoot, '.codex'), fHnsArch),
        status: 'ready', identity: {engine: 'codex', profile: '.codex', sessionId: idHnsInArchived},
        fileIdentity: {dev: String(stHnsArch.dev), ino: String(stHnsArch.ino), birthtimeNs: String(stHnsArch.birthtimeNs)},
        cursor: {offset: bytesHnsArch.length, header: {offset: 0, bytes: hLenArch, sha256: sha(bytesHnsArch.subarray(0, hLenArch))}, boundary: {offset: 0, bytes: hLenArch, sha256: sha(bytesHnsArch.subarray(0, hLenArch))}},
      }),
    );

    // B02: Same-length 3-byte tampered exact_copied_file MUST fail cryptographic verification!
    const origExact = makeRollout(idTamperedExact, 40);
    const tamperedExact = Buffer.from(origExact);
    tamperedExact[tamperedExact.length - 10] ^= 0x01;
    tamperedExact[tamperedExact.length - 9] ^= 0x01;
    tamperedExact[tamperedExact.length - 8] ^= 0x01;
    const fTampered = path.join(codexSess, `rollout-2026-11-01-${idTamperedExact}.jsonl`);
    fs.writeFileSync(fTampered, tamperedExact);
    setAgeDays(fTampered, 20);
    const stTamp = fs.statSync(fTampered, {bigint: true});
    const hLenTamp = origExact.indexOf(10) + 1;
    store.create({
      id: 'chat-tampered', title: 'Tampered', project: projId, entity: 'Tampered', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idTamperedExact, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-tampered', 'codex', '.codex', idTamperedExact, projId,
      JSON.stringify({
        id: 'src-tampered', seedHash: 'gt', rootId: 'r1',
        relativePath: path.relative(path.join(userRoot, '.codex'), fTampered),
        status: 'ready', identity: {engine: 'codex', profile: '.codex', sessionId: idTamperedExact},
        fileIdentity: {dev: String(stTamp.dev), ino: String(stTamp.ino), birthtimeNs: String(stTamp.birthtimeNs)},
        cursor: {offset: origExact.length, header: {offset: 0, bytes: hLenTamp, sha256: sha(origExact.subarray(0, hLenTamp))}, boundary: {offset: 0, bytes: hLenTamp, sha256: sha(origExact.subarray(0, hLenTamp))}},
        snapshotArtifact: {namespace: 'native:codex:.codex:originals', id: 'snap-tamp'},
      }),
    );
    store.db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      'native:codex:.codex:originals', 'snap-tamp', 'native_original',
      JSON.stringify({
        coverage: 'exact_copied_file',
        nativeSnapshot: {engine: 'codex', profile: '.codex', sessionId: idTamperedExact, sourcePath: fTampered, sourceBytes: origExact.length, sha256: sha(origExact)},
      }),
    );

    // AB01: unknown row with cursor.offset=100, observation.maxBytes=200, confirmed_bytes=200 (no append!) -> NOT covered in BOTH TS and Python!
    const fAb01 = path.join(codexSess, `rollout-2026-11-01-${idAb01Uncovered}.jsonl`);
    const bytesAb01 = makeRollout(idAb01Uncovered, 20);
    fs.writeFileSync(fAb01, bytesAb01);
    setAgeDays(fAb01, 20);
    const stAb01 = fs.statSync(fAb01, {bigint: true});
    const hLenAb01 = bytesAb01.indexOf(10) + 1;
    store.create({
      id: 'chat-ab01', title: 'AB01', project: projId, entity: 'AB01', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idAb01Uncovered, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-ab01', 'codex', '.codex', idAb01Uncovered, projId,
      JSON.stringify({
        id: 'src-ab01', seedHash: 'gab', rootId: 'r1',
        relativePath: path.relative(path.join(userRoot, '.codex'), fAb01),
        status: 'unknown', unknown: {code: 'source_replaced', at: '2026-11-01T00:00:00Z'},
        identity: {engine: 'codex', profile: '.codex', sessionId: idAb01Uncovered},
        fileIdentity: {dev: String(stAb01.dev), ino: String(stAb01.ino), birthtimeNs: String(stAb01.birthtimeNs)},
        cursor: {offset: hLenAb01, header: {offset: 0, bytes: hLenAb01, sha256: sha(bytesAb01.subarray(0, hLenAb01))}, boundary: {offset: 0, bytes: hLenAb01, sha256: sha(bytesAb01.subarray(0, hLenAb01))}},
        observation: {maxBytes: bytesAb01.length},
      }),
    );
    const abArchFile = path.join(dir, 'ab01-arch.jsonl');
    fs.writeFileSync(abArchFile, bytesAb01);
    const stAbArch = fs.statSync(abArchFile, {bigint: true});
    registerNativeArchive(store.db, {
      archiveId: 'arch-ab01', sourceId: 'src-ab01', generation: 'gab',
      engine: 'codex', profile: '.codex', sessionId: idAb01Uncovered, file: abArchFile,
      confirmedBytes: bytesAb01.length, sealed: false, sha256: null,
      fileIdentity: {dev: String(stAbArch.dev), ino: String(stAbArch.ino)},
    });
    // TypeScript nativeBackupRequirements MUST still require src-ab01!
    assert.ok(nativeBackupRequirements(store.db).some((r) => r.nativeId === idAb01Uncovered));

    // B03: Busy via message_streaming_drafts (completionPending=true) propagated to canonicalBinding profile
    const fBusyCanon = path.join(codexWorkSess, `rollout-2026-11-01-${idBusyCanon}.jsonl`);
    fs.writeFileSync(fBusyCanon, makeRollout(idBusyCanon, 30));
    setAgeDays(fBusyCanon, 20);
    store.create({
      id: 'chat-busy-canon', title: 'BusyCanon', project: projId, entity: 'BusyCanon', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idBusyCanon, nativePath: null,
      canonicalBinding: JSON.stringify(['codex', idBusyCanon, '.codex-work']),
      status: 'completed', pool: ['.codex'], autoContinue: false, runFile: null,
      bootstrap: '', task: '', taskState: '', testSession: false,
    });
    const mBusyId = 'b3333333-0000-4000-8000-000000000001';
    store.enqueue('chat-busy-canon', mBusyId, 'in progress', [], {role: 'assistant'});
    store.patchMessage(mBusyId, {status: 'completed', completionPending: true});

    // B04: Over max-compress-bytes cap
    const fOverCap = path.join(codexSess, `rollout-2026-11-01-${idOverCap}.jsonl`);
    fs.writeFileSync(fOverCap, makeRollout(idOverCap, 120)); // > 25 KiB
    setAgeDays(fOverCap, 20);
    store.create({
      id: 'chat-over-cap', title: 'OverCap', project: projId, entity: 'OverCap', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idOverCap, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });

    // B01: External writer holding open file handle on Windows + valid idle chat coordinated via live manager lock
    const fExtOpen = path.join(codexSess, `rollout-2026-11-01-${idExtOpen}.jsonl`);
    fs.writeFileSync(fExtOpen, makeRollout(idExtOpen, 30));
    setAgeDays(fExtOpen, 20);
    store.create({
      id: 'chat-ext-open', title: 'ExtOpen', project: projId, entity: 'ExtOpen', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idExtOpen, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });

    const fOkCompress = path.join(codexSess, `rollout-2026-11-01-${idOkCompress}.jsonl`);
    const bytesOkCompress = makeRollout(idOkCompress, 30);
    fs.writeFileSync(fOkCompress, bytesOkCompress);
    setAgeDays(fOkCompress, 20);
    store.create({
      id: 'chat-ok-compress', title: 'OkCompress', project: projId, entity: 'OkCompress', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idOkCompress, nativePath: null, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });

    // Start real loopback manager HTTP server exposing /api/health & /internal/maintenance/hygiene-lock!
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const mgrCfg = {userRoot, databasePath: dbPath, testMode: true} as Config;
    const ctx = createTestManagerContext({
      cfg: mgrCfg, store, workspaceMail: mail, ownerTasks,
      // Isolate the real open-handle check from host process enumeration, covered by R2.
      observeExternalProcesses: async () => ({checkedAt: new Date().toISOString(), processes: [], error: null}),
    });
    (ctx.sessions as any).currentSessionForConversation = async () => ({controlRevision: 'r1', execution: {kind: 'idle'}});

    let lockCalls = 0;
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/health') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      if (url.pathname === '/internal/maintenance/hygiene-lock') {
        lockCalls++;
        const handled = await handleManagerInternalRoute(req, res, url, url.pathname.split('/').filter(Boolean), ctx);
        if (!handled) { res.writeHead(404); res.end(); }
        return;
      }
      if (url.pathname === '/api/conversations') {
        try {
          await handleManagerChatRoute(req, res, url, url.pathname.split('/').filter(Boolean), ctx);
        } catch (err: any) {
          res.writeHead(err?.status || 500, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({error: err?.message || 'err'}));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;

    // Hold fExtOpen open in another handle to simulate an external writer on Windows!
    openFd = fs.openSync(fExtOpen, 'r+');

    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({userRoot, databasePath: dbPath, managerPort: port}, null, 2), 'utf8');

    const applyRes = await execFileAsync(py, [
      '-B', '-X', 'utf8', script,
      '--config', cfgPath,
      '--keep-days', '7',
      '--min-compress-bytes', '1024',
      '--max-compress-bytes', '20000', // fOverCap (~31 KiB) exceeds this cap!
      '--archive-dir', archiveDir,
      '--require-manager-lock',
      '--apply',
    ]);
    const out = JSON.parse(applyRes.stdout.trim().split('\n').pop()!);
    assert.deepEqual(out.errors, []);
    assert.equal(out.managerLockActive, true);
    assert.ok(lockCalls >= 2, 'hygiene script must coordinate via manager /internal/maintenance/hygiene-lock');

    // A02 & A03: protected files MUST remain untouched by Part A (fCanonDiff may be compressed by Part B, never deleted/archived!)
    assert.equal(out.partA.archivedCount, 1, 'only the single unrelated file should be archived by Part A');
    assert.equal(fs.existsSync(fUnrelA04), false, 'A04: verified archived unrelated file removed');
    assert.equal(fs.existsSync(fSavedGem), true, 'A02: savedSessionsByEngine.codex must survive');
    assert.equal(fs.existsSync(fCanonDiff) || fs.existsSync(fCanonDiff + '.zst'), true, 'A02: canonicalBinding arr[1] must survive');
    assert.equal(fs.existsSync(fHnsArch), true, 'A03: HNS in archived_sessions must survive');

    // AB01: uncovered unknown row MUST be skipped (missing_snapshot_proof) and untouched
    assert.equal(fs.existsSync(fAb01), true, 'AB01: cursor-clamped uncovered unknown source must not be compressed');
    assert.equal(fs.existsSync(fAb01 + '.zst'), false);

    // B02: 3-byte tampered exact_copied_file MUST fail proof verification and remain .jsonl
    assert.equal(out.partB.skippedReasons.skipped_backup_proof_mismatch, 1);
    assert.equal(fs.existsSync(fTampered), true);
    assert.equal(fs.existsSync(fTampered + '.zst'), false);

    // B03: busy canonical profile skipped
    assert.equal(out.partB.skippedReasons.busy_chat, 1);
    assert.equal(fs.existsSync(fBusyCanon), true);

    // B04: over-cap file skipped
    assert.equal(out.partB.skippedReasons.exceeds_view_cap, 1);
    assert.equal(fs.existsSync(fOverCap), true);

    // B01: external open file skipped on Windows; valid idle files (fOkCompress + fCanonDiff) compressed cleanly!
    if (process.platform === 'win32') {
      assert.equal(out.partB.skippedReasons.skipped_external_writer_open, 1);
      assert.equal(fs.existsSync(fExtOpen), true, 'B01: file held open by external writer must be preserved');
      assert.equal(fs.existsSync(fExtOpen + '.zst'), false);
    }
    assert.equal(out.partB.compressedCount, process.platform === 'win32' ? 2 : 3);
    assert.equal(fs.existsSync(fOkCompress), false);
    assert.equal(fs.existsSync(fOkCompress + '.zst'), true);
    // Lock must be cleanly released afterward
    assert.equal(ctx.lanes.isChanging('chat-ok-compress'), false);
  } finally {
    if (openFd !== undefined) { try { fs.closeSync(openFd); } catch {} }
    if (server) { await new Promise<void>((r) => server!.close(() => r())); }
    try { store?.close(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});
