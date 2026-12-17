import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {zstdDecompressSync} from 'node:zlib';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {backupLocalNative, nativeBackupRequirements} from '../src/backup-local-native.ts';
import {prepareCodexNativeFile} from '../src/codex-native-write.ts';
import {inspectRotateSession, executeRotateSession} from '../src/session-rotate.ts';
import {selectedHistoryScope} from '../src/harness-workflow/conversation-history-view.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerChatSettingsRoute} from '../src/manager-chat-settings-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Config} from '../src/config.ts';

const execFileAsync = promisify(execFile);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function findPython(): string {
  return process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}

function makeRolloutContent(id: string, extraLines = 40, parentId?: string): Buffer {
  const payload: any = {id, cwd: 'C:\\work'};
  if (parentId) {
    payload.source = {subagent: {thread_spawn: {parent_thread_id: parentId}}};
  }
  const lines = [JSON.stringify({type: 'session_meta', payload})];
  for (let i = 0; i < extraLines; i++) {
    lines.push(
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-11-01T10:00:00Z',
        payload: {
          type: 'agent_message',
          message: `Repeated compressible payload line ${i} ` + 'abcdefghij'.repeat(60),
        },
      }),
    );
  }
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

function setAgeDays(filePath: string, daysAgo: number) {
  const t = new Date(Date.now() - daysAgo * 86400 * 1000);
  fs.utimesSync(filePath, t, t);
}

test('Parts A & B: codex-session-hygiene.py archives >7d tails, deletes dead leftovers, compresses eligible idle active chats, and fails closed on missing snapshot proof or busy chats', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-hygiene-'));
  let store: Store | undefined;
  try {
    const userRoot = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const archiveDir = path.join(dir, 'archives');
    const cacheDir = path.join(dir, 'cache');
    fs.mkdirSync(dataDir, {recursive: true});
    fs.mkdirSync(cacheDir, {recursive: true});

    const codexSess = path.join(userRoot, '.codex', 'sessions', '2026', '11', '01');
    const codexOldProf = path.join(userRoot, '.codex-work', 'sessions', '2026', '11', '01');
    const codexArchSess = path.join(userRoot, '.codex', 'archived_sessions');
    fs.mkdirSync(codexSess, {recursive: true});
    fs.mkdirSync(codexOldProf, {recursive: true});
    fs.mkdirSync(codexArchSess, {recursive: true});

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    store = new Store(dbPath);

    const idIdleNoHns = '11111111-1111-4111-8111-111111111111';
    const idIdleWithProof = '22222222-2222-4222-8222-222222222222';
    const idIdleMissingProof = '33333333-3333-4333-8333-333333333333';
    const idBusy = '44444444-4444-4444-8444-444444444444';
    const idSubagent = '55555555-5555-4555-8555-555555555555';
    const idUnrelated = '66666666-6666-4666-8666-666666666666';

    // Create conversations in workspace.sqlite
    for (const [cid, nid, status] of [
      ['chat-no-hns', idIdleNoHns, 'completed'],
      ['chat-with-proof', idIdleWithProof, 'completed'],
      ['chat-missing-proof', idIdleMissingProof, 'completed'],
      ['chat-busy', idBusy, 'running'],
    ] as const) {
      store.create({
        id: cid,
        title: cid,
        project: 'Proj',
        entity: cid,
        cwd: dir,
        engine: 'codex',
        profile: '.codex',
        model: 'gpt-5',
        effort: 'high',
        nativeId: nid,
        nativePath: null,
        status,
        pool: ['.codex'],
        autoContinue: false,
        runFile: null,
        bootstrap: '',
        task: '',
        taskState: '',
        testSession: false,
      });
    }

    // Write native files
    const fNoHns = path.join(codexSess, `rollout-2026-11-01-${idIdleNoHns}.jsonl`);
    const bytesNoHns = makeRolloutContent(idIdleNoHns, 60);
    fs.writeFileSync(fNoHns, bytesNoHns);
    setAgeDays(fNoHns, 14);

    const fWithProof = path.join(codexSess, `rollout-2026-11-01-${idIdleWithProof}.jsonl`);
    const bytesWithProofPrefix = makeRolloutContent(idIdleWithProof, 30);
    const bytesWithProofAppend = Buffer.from(
      JSON.stringify({type: 'event_msg', payload: {type: 'agent_message', message: 'tail '.repeat(200)}}) + '\n',
    );
    const bytesWithProof = Buffer.concat([bytesWithProofPrefix, bytesWithProofAppend]);
    fs.writeFileSync(fWithProof, bytesWithProof);
    setAgeDays(fWithProof, 14);

    const fMissingProof = path.join(codexSess, `rollout-2026-11-01-${idIdleMissingProof}.jsonl`);
    const bytesMissingProof = makeRolloutContent(idIdleMissingProof, 60);
    fs.writeFileSync(fMissingProof, bytesMissingProof);
    setAgeDays(fMissingProof, 14);

    const fBusy = path.join(codexSess, `rollout-2026-11-01-${idBusy}.jsonl`);
    fs.writeFileSync(fBusy, makeRolloutContent(idBusy, 60));
    setAgeDays(fBusy, 14);

    // Part A candidates (>7d)
    const fDeadOld = path.join(codexSess, `rollout-2026-11-01-${idIdleNoHns}.jsonl.workspace-before-abc`);
    fs.writeFileSync(fDeadOld, 'dead-leftover-data'.repeat(100));
    setAgeDays(fDeadOld, 14);

    const fDeadRecent = path.join(codexSess, `rollout-2026-11-01-${idIdleNoHns}.jsonl.workspace-before-recent`);
    fs.writeFileSync(fDeadRecent, 'recent-leftover-data');
    setAgeDays(fDeadRecent, 2);

    const fOldProfCopy = path.join(codexOldProf, `rollout-2026-11-01-${idIdleNoHns}.jsonl`);
    fs.writeFileSync(fOldProfCopy, makeRolloutContent(idIdleNoHns, 20));
    setAgeDays(fOldProfCopy, 14);

    const fSubagent = path.join(codexSess, `rollout-2026-11-01-${idSubagent}.jsonl`);
    fs.writeFileSync(fSubagent, makeRolloutContent(idSubagent, 20, idIdleNoHns));
    setAgeDays(fSubagent, 14);

    const fUnrelated = path.join(codexSess, `rollout-2026-11-01-${idUnrelated}.jsonl`);
    fs.writeFileSync(fUnrelated, makeRolloutContent(idUnrelated, 20));
    setAgeDays(fUnrelated, 14);

    const fArchSess = path.join(codexArchSess, 'rollout-2026-10-01-77777777-7777-4777-8777-777777777777.jsonl');
    fs.writeFileSync(fArchSess, makeRolloutContent('77777777-7777-4777-8777-777777777777', 10));
    setAgeDays(fArchSess, 20);

    // Register HNS rows for idIdleWithProof (complete snapshot + append proof) and idIdleMissingProof (missing append)
    const stWithProof = fs.statSync(fWithProof, {bigint: true});
    const stMissingProof = fs.statSync(fMissingProof, {bigint: true});
    const hLenWith = bytesWithProof.indexOf(10) + 1;
    const hLenMiss = bytesMissingProof.indexOf(10) + 1;

    store.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT, profile TEXT, session_id TEXT, project_id TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS history_artifacts(namespace TEXT, id TEXT, kind TEXT, metadata_json TEXT, PRIMARY KEY(namespace, id));
    `);
    store.db
      .prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)')
      .run('native_source_roots', JSON.stringify({version: 1, approvedRoots: {codexRoot: path.join(userRoot, '.codex')}}));

    const physWith = {dev: String(stWithProof.dev), ino: String(stWithProof.ino), birthtimeNs: String(stWithProof.birthtimeNs)};
    const physMiss = {dev: String(stMissingProof.dev), ino: String(stMissingProof.ino), birthtimeNs: String(stMissingProof.birthtimeNs)};

    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-with-proof',
      'codex',
      '.codex',
      idIdleWithProof,
      'Proj',
      JSON.stringify({
        id: 'src-with-proof',
        seedHash: 'gen-1',
        rootId: 'codexRoot',
        relativePath: path.relative(path.join(userRoot, '.codex'), fWithProof),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: idIdleWithProof},
        fileIdentity: physWith,
        cursor: {
          offset: bytesWithProof.length,
          header: {offset: 0, bytes: hLenWith, sha256: sha(bytesWithProof.subarray(0, hLenWith))},
          boundary: {offset: 0, bytes: hLenWith, sha256: sha(bytesWithProof.subarray(0, hLenWith))},
        },
        snapshotArtifact: {namespace: 'native:codex:.codex:originals', id: 'snap-1'},
      }),
    );
    store.db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      'native:codex:.codex:originals',
      'snap-1',
      'native_original',
      JSON.stringify({
        coverage: 'confirmed_archive_prefix',
        nativeSnapshot: {
          engine: 'codex',
          profile: '.codex',
          sessionId: idIdleWithProof,
          sourcePath: fWithProof,
          sourceBytes: bytesWithProofPrefix.length,
          sha256: sha(bytesWithProofPrefix),
        },
      }),
    );
    store.db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      'native:append-bytes:src-with-proof:seg1',
      'seg-1',
      'native_original',
      JSON.stringify({
        coverage: 'observed_append',
        nativeAppend: {
          bindingId: 'src-with-proof',
          coverage: 'observed_append',
          sourceIdentity: physWith,
          sourceStartOffset: bytesWithProofPrefix.length,
          sourceEndOffset: bytesWithProof.length,
          bytes: bytesWithProofAppend.length,
          sha256: sha(bytesWithProofAppend),
        },
      }),
    );

    // Missing proof row: snapshot only covers first 100 bytes, no append covering the rest
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-missing-proof',
      'codex',
      '.codex',
      idIdleMissingProof,
      'Proj',
      JSON.stringify({
        id: 'src-missing-proof',
        seedHash: 'gen-2',
        rootId: 'codexRoot',
        relativePath: path.relative(path.join(userRoot, '.codex'), fMissingProof),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: idIdleMissingProof},
        fileIdentity: physMiss,
        cursor: {
          offset: bytesMissingProof.length,
          header: {offset: 0, bytes: hLenMiss, sha256: sha(bytesMissingProof.subarray(0, hLenMiss))},
          boundary: {offset: 0, bytes: hLenMiss, sha256: sha(bytesMissingProof.subarray(0, hLenMiss))},
        },
        snapshotArtifact: {namespace: 'native:codex:.codex:originals', id: 'snap-incomplete'},
      }),
    );
    store.db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      'native:codex:.codex:originals',
      'snap-incomplete',
      'native_original',
      JSON.stringify({
        coverage: 'confirmed_archive_prefix',
        nativeSnapshot: {
          engine: 'codex',
          profile: '.codex',
          sessionId: idIdleMissingProof,
          sourcePath: fMissingProof,
          sourceBytes: 100,
          sha256: sha(bytesMissingProof.subarray(0, 100)),
        },
      }),
    );

    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({userRoot, databasePath: dbPath, testMode: true}, null, 2),
      'utf8',
    );

    const py = findPython();
    const script = path.resolve('scripts/codex-session-hygiene.py');

    // 1. Dry-run checks
    const dryRes = await execFileAsync(py, [
      '-B',
      '-X',
      'utf8',
      script,
      '--config',
      cfgPath,
      '--keep-days',
      '7',
      '--min-compress-bytes',
      '1024',
      '--archive-dir',
      archiveDir,
      '--dry-run',
    ]);
    const dry = JSON.parse(dryRes.stdout.trim().split('\n').pop()!);
    assert.equal(dry.mode, 'DryRun');
    assert.equal(dry.partA.candidateDeadCount, 1);
    assert.equal(dry.partA.candidateArchiveCount, 4); // oldProfCopy + subagent + unrelated + archived_sessions
    assert.equal(dry.partB.candidateCompressCount, 2); // idIdleNoHns + idIdleWithProof
    assert.equal(dry.partB.skippedReasons.missing_snapshot_proof, 1);
    assert.equal(dry.partB.skippedReasons.busy_chat, 1);

    // 2. Apply
    const applyRes = await execFileAsync(py, [
      '-B',
      '-X',
      'utf8',
      script,
      '--config',
      cfgPath,
      '--keep-days',
      '7',
      '--min-compress-bytes',
      '1024',
      '--archive-dir',
      archiveDir,
      '--apply',
    ]);
    const applied = JSON.parse(applyRes.stdout.trim().split('\n').pop()!);
    assert.equal(applied.mode, 'Applied');
    assert.deepEqual(applied.errors, []);
    assert.equal(applied.partA.deletedDeadCount, 1);
    assert.equal(applied.partA.archivedCount, 4);
    assert.ok(applied.partA.archiveFile && fs.existsSync(applied.partA.archiveFile));
    assert.equal(applied.partB.compressedCount, 2);
    assert.ok(applied.partB.savedBytes > 0);

    // Verify filesystem state
    assert.equal(fs.existsSync(fDeadOld), false);
    assert.equal(fs.existsSync(fDeadRecent), true);
    assert.equal(fs.existsSync(fOldProfCopy), false);
    assert.equal(fs.existsSync(fSubagent), false);
    assert.equal(fs.existsSync(fUnrelated), false);
    assert.equal(fs.existsSync(fArchSess), false);

    // Missing proof & busy MUST remain untouched as .jsonl
    assert.equal(fs.existsSync(fMissingProof), true);
    assert.equal(fs.existsSync(fMissingProof + '.zst'), false);
    assert.equal(fs.existsSync(fBusy), true);
    assert.equal(fs.existsSync(fBusy + '.zst'), false);

    // Compressed chats replaced cleanly by .jsonl.zst with exact decoded bytes
    assert.equal(fs.existsSync(fNoHns), false);
    assert.equal(fs.existsSync(fNoHns + '.zst'), true);
    assert.equal(Buffer.compare(zstdDecompressSync(fs.readFileSync(fNoHns + '.zst')), bytesNoHns), 0);

    assert.equal(fs.existsSync(fWithProof), false);
    assert.equal(fs.existsSync(fWithProof + '.zst'), true);
    assert.equal(Buffer.compare(zstdDecompressSync(fs.readFileSync(fWithProof + '.zst')), bytesWithProof), 0);

    // 3. Real backupLocalNative verification on the compressed idIdleWithProof chat with nativeBackupRequirements!
    const requirements = nativeBackupRequirements(store.db);
    const receipt = await backupLocalNative(
      {id: 'chat-with-proof', nativeId: idIdleWithProof, engine: 'codex'} as any,
      {id: '.codex', path: path.join(userRoot, '.codex'), engine: 'codex'} as any,
      {id: '.codex', path: path.join(dir, 'backup-target'), engine: 'codex'} as any,
      path.join(dir, 'backup-ev'),
      {deadline: Date.now() + 15000, requirements},
    );
    assert.ok(receipt.files.some((f: any) => f.format === 'jsonl.zst' && f.decodedSha256 === sha(bytesWithProof)));

    // 4. Real prepareCodexNativeFile transparently restores compressed .jsonl.zst on next resume!
    const restoredPath = prepareCodexNativeFile(path.join(userRoot, '.codex'), idIdleNoHns, cacheDir);
    assert.equal(path.resolve(restoredPath), path.resolve(fNoHns));
    assert.equal(Buffer.compare(fs.readFileSync(restoredPath), bytesNoHns), 0);

  } finally {
    try { store?.close(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('Part C: session rotation archives and removes old Codex file, seals HNS/archive, updates charter, retains canonical history, guards shared files, and works via manager HTTP routes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-rotate-'));
  let store: Store | undefined;
  try {
    const userRoot = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const projectsDir = path.join(dir, 'projects');
    fs.mkdirSync(dataDir, {recursive: true});
    fs.mkdirSync(projectsDir, {recursive: true});

    const codexSess = path.join(userRoot, '.codex', 'sessions', '2026', '11', '01');
    fs.mkdirSync(codexSess, {recursive: true});

    const idSolo = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const idSub = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const idShared = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const projId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    const soloBytes = makeRolloutContent(idSolo, 50);
    const fSolo = path.join(codexSess, `rollout-2026-11-01-${idSolo}.jsonl`);
    fs.writeFileSync(fSolo, soloBytes);

    const fSub = path.join(codexSess, `rollout-2026-11-01-${idSub}.jsonl`);
    fs.writeFileSync(fSub, makeRolloutContent(idSub, 10, idSolo));

    const sharedBytes = makeRolloutContent(idShared, 20);
    const fShared = path.join(codexSess, `rollout-2026-11-01-${idShared}.jsonl`);
    fs.writeFileSync(fShared, sharedBytes);

    // Charter file for SoloEntity
    const charterPath = path.join(projectsDir, 'SoloEntity.md');
    fs.writeFileSync(
      charterPath,
      `---\nlast_engine: codex\ncodex_home_profile: .codex\ncodex_session_id: ${idSolo}\n---\n# SoloEntity\n`,
      'utf8',
    );

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    store = new Store(dbPath);
    const cfg = {
      userRoot,
      databasePath: dbPath,
      runtime: path.join(dir, 'state'),
      cache: path.join(dir, 'cache'),
      work: path.join(dir, 'work'),
      projects: projectsDir,
    } as Config;

    store.create({
      id: 'chat-solo',
      title: 'SoloEntity',
      project: projId,
      entity: 'SoloEntity',
      cwd: dir,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-5',
      effort: 'high',
      nativeId: idSolo,
      nativePath: null,
      status: 'completed',
      pool: ['.codex'],
      autoContinue: false,
      runFile: null,
      bootstrap: '',
      task: '',
      taskState: '',
      testSession: false,
    });
    const msg1Id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    store.enqueue('chat-solo', msg1Id, 'Important previous owner message', [], {role: 'user'});
    store.patchMessage(msg1Id, {status: 'completed'});

    // Register HNS + history_conversations + history_native_archives for idSolo (real schema + real archive file)
    const stSolo = fs.statSync(fSolo, {bigint: true});
    const hLen = soloBytes.indexOf(10) + 1;
    const archFile = path.join(dir, 'fake-arch.jsonl');
    fs.writeFileSync(archFile, soloBytes);
    const stArch = fs.statSync(archFile, {bigint: true});
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT, profile TEXT, session_id TEXT, project_id TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS history_native_archives(archive_id TEXT PRIMARY KEY, source_id TEXT, generation TEXT, engine TEXT, profile TEXT, session_id TEXT, file TEXT, confirmed_bytes INTEGER, sealed INTEGER, sha256 TEXT, revision INTEGER, file_identity_json TEXT, CHECK(sealed=0 OR length(sha256)=64));
    `);
    store.db
      .prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)')
      .run('native_source_roots', JSON.stringify({version: 1, approvedRoots: {codexRoot: path.join(userRoot, '.codex')}}));
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-solo',
      'codex',
      '.codex',
      idSolo,
      projId,
      JSON.stringify({
        id: 'src-solo',
        seedHash: 'gen-solo',
        rootId: 'codexRoot',
        relativePath: path.relative(path.join(userRoot, '.codex'), fSolo),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: idSolo},
        fileIdentity: {dev: String(stSolo.dev), ino: String(stSolo.ino), birthtimeNs: String(stSolo.birthtimeNs)},
        cursor: {
          offset: soloBytes.length,
          header: {offset: 0, bytes: hLen, sha256: sha(soloBytes.subarray(0, hLen))},
          boundary: {offset: 0, bytes: hLen, sha256: sha(soloBytes.subarray(0, hLen))},
        },
      }),
    );
    store.db.prepare('INSERT INTO history_native_archives VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'arch-solo',
      'src-solo',
      'gen-solo',
      'codex',
      '.codex',
      idSolo,
      archFile,
      soloBytes.length,
      0,
      null,
      1,
      JSON.stringify({dev: String(stArch.dev), ino: String(stArch.ino)}),
    );
    store.canonical?.history.conversation({
      ref: {namespace: 'native:codex:.codex', id: idSolo},
      projectId: projId,
      entityId: 'SoloEntity',
      title: 'SoloEntity',
    });

    // Two chats sharing idShared
    for (const cid of ['chat-shared-1', 'chat-shared-2']) {
      store.create({
        id: cid,
        title: cid,
        project: 'Proj',
        entity: cid,
        cwd: dir,
        engine: 'codex',
        profile: '.codex',
        model: 'gpt-5',
        effort: 'high',
        nativeId: idShared,
        nativePath: null,
        status: 'completed',
        pool: ['.codex'],
        autoContinue: false,
        runFile: null,
        bootstrap: '',
        task: '',
        taskState: '',
        testSession: false,
      });
    }

    const fakeSession = {controlRevision: 'rev-1'} as any;

    // 1. Inspect solo chat
    const opts = inspectRotateSession({store, cfg, chat: store.get('chat-solo'), session: fakeSession, busy: false});
    assert.equal(opts.allowed, true);
    assert.equal(opts.current.canRemoveFile, true);
    assert.equal(opts.current.fileBytes, soloBytes.length);
    assert.deepEqual(opts.current.sharedWithChatIds, []);

    // 2. Execute rotation via manager HTTP route (and verify GET options route too)
    let closedAgent = false;
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      entitySpec: () => ({charter: charterPath, engines: {codex: {profile: '.codex', model: 'gpt-5', sessionId: idSolo, filter: ''}}} as any),
    });
    // Override lanes.getAgent to confirm closeIdleAgent is awaited
    (ctx.lanes as any).getAgent = () => ({
      close: async () => {
        closedAgent = true;
      },
    });
    (ctx.lanes as any).deleteAgent = () => {};
    (ctx.sessions as any).currentSessionForConversation = async () => fakeSession;

    const callRoute = async (method: string, urlPath: string, payload?: any) => {
      let status = 200;
      let text = '';
      const res: any = {
        setHeader() {},
        writeHead(code: number) {
          status = code;
        },
        end(body: string) {
          text = body;
        },
      };
      const req: any = {method, url: urlPath, headers: {}};
      (ctx as any).body = async () => payload || {};
      const parts = urlPath.split('/').filter(Boolean);
      const chat = store!.get(parts[2]);
      const handled =
        method === 'GET'
          ? await handleConversationReadRoute(req, res, new URL('http://localhost' + urlPath), parts, chat, ctx)
          : await handleManagerChatSettingsRoute(req, res, parts, chat.id, chat, ctx);
      assert.equal(handled, true);
      return {status, json: JSON.parse(text)};
    };

    const getRes = await callRoute('GET', '/api/conversations/chat-solo/rotate-session-options');
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.allowed, true);
    assert.equal(getRes.json.current.canRemoveFile, true);

    const postRes = await callRoute('POST', '/api/conversations/chat-solo/rotate-session', {
      removeNativeFile: true,
      pruneSubagents: true,
    });
    assert.equal(postRes.status, 200);
    assert.equal(closedAgent, true);
    assert.equal(postRes.json.ok, true);
    assert.equal(postRes.json.rotated.fileRemoved, true);
    assert.equal(postRes.json.rotated.prunedSubagents, 1);
    assert.equal(postRes.json.rotated.charterUpdated, true);
    assert.ok(postRes.json.rotated.archiveFile && fs.existsSync(postRes.json.rotated.archiveFile));
    assert.equal(
      Buffer.compare(zstdDecompressSync(fs.readFileSync(postRes.json.rotated.archiveFile)), soloBytes),
      0,
    );

    // Old files removed from C:
    assert.equal(fs.existsSync(fSolo), false);
    assert.equal(fs.existsSync(fSub), false);

    // Charter frontmatter cleared codex_session_id
    const charterAfter = fs.readFileSync(charterPath, 'utf8');
    assert.match(charterAfter, /^codex_session_id:\s*$/m);

    // Conversation state & history retained 100%
    const soloAfter = store.get('chat-solo');
    assert.equal(soloAfter.nativeId, null);
    assert.equal(soloAfter.newNative, true);
    assert.equal(soloAfter.rotatedNativeSessions?.length, 1);
    assert.equal(soloAfter.rotatedNativeSessions?.[0].nativeId, idSolo);
    assert.equal(soloAfter.rotatedNativeSessions?.[0].fileRemoved, true);

    // Web messages intact + divider appended
    const page = store.messagePage('chat-solo');
    assert.ok(page.messages.some((m) => m.id === msg1Id && m.text.includes('Important previous owner message')));
    assert.ok(page.messages.some((m) => m.role === 'system' && m.sessionRotation?.oldNativeId === idSolo));

    // Canonical history scope STILL retains the rotated session's history_conversations ref!
    const scope = selectedHistoryScope(store, 'chat-solo');
    assert.ok(
      scope.sources.some((s: any) => s.namespace === 'native:codex:.codex' && s.id === idSolo),
      'rotated native session must remain visible in selectedHistoryScope',
    );

    // Backup requirements cleanly skip the sealed rotated source!
    const reqsAfter = nativeBackupRequirements(store.db);
    assert.equal(
      reqsAfter.some((r) => r.nativeId === idSolo),
      false,
      'sealed rotated session must not block nightly backup',
    );
    const hnaRow = store.db.prepare('SELECT sealed, sha256, revision FROM history_native_archives WHERE archive_id=?').get('arch-solo') as any;
    assert.equal(hnaRow.sealed, 1);
    assert.equal(hnaRow.sha256, sha(soloBytes));
    assert.equal(hnaRow.revision, 2);

    // Second rotation on already-fresh chat MUST reject with 409
    await assert.rejects(
      executeRotateSession({
        store,
        cfg,
        chatId: 'chat-solo',
        isBusy: () => false,
        entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession,
        closeIdleAgent: async () => {},
        refreshCatalog: () => {},
      }),
      (err: any) => err.status === 409,
    );

    // 3. Shared native file MUST NOT be deleted when rotating only one of two sharing chats!
    const sharedOpts = inspectRotateSession({
      store,
      cfg,
      chat: store.get('chat-shared-1'),
      session: fakeSession,
      busy: false,
    });
    assert.equal(sharedOpts.current.canRemoveFile, false);
    assert.deepEqual(sharedOpts.current.sharedWithChatIds, ['chat-shared-2']);

    const sharedRot = await executeRotateSession({
      store,
      cfg,
      chatId: 'chat-shared-1',
      request: {removeNativeFile: true},
      isBusy: () => false,
      entitySpec: () => undefined,
      readCurrentSession: async () => fakeSession,
      closeIdleAgent: async () => {},
      refreshCatalog: () => {},
    });
    assert.equal(sharedRot.rotated.fileRemoved, false);
    assert.equal(sharedRot.rotated.fileRetainedReason, 'shared_with_other_conversation');
    assert.equal(fs.existsSync(fShared), true, 'shared native file must remain intact for chat-shared-2');
    assert.equal(store.get('chat-shared-1').nativeId, null);
    assert.equal(store.get('chat-shared-2').nativeId, idShared);

    // 4. Busy chat MUST reject with 409
    await assert.rejects(
      executeRotateSession({
        store,
        cfg,
        chatId: 'chat-shared-2',
        isBusy: () => true,
        entitySpec: () => undefined,
        readCurrentSession: async () => fakeSession,
        closeIdleAgent: async () => {},
        refreshCatalog: () => {},
      }),
      (err: any) => err.status === 409,
    );

  } finally {
    try { store?.close(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('Parts B & C edge guards: exact_copied_file size mismatch fails closed on compression, and canonicalBinding fallback protects native file during rotation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-edge-'));
  let store: Store | undefined;
  try {
    const userRoot = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, {recursive: true});
    const codexSess = path.join(userRoot, '.codex', 'sessions', '2026', '11', '01');
    fs.mkdirSync(codexSess, {recursive: true});

    const idGrown = '88888888-8888-4888-8888-888888888888';
    const idFallback = '99999999-9999-4999-8999-999999999999';

    const baseBytes = makeRolloutContent(idGrown, 40);
    const grownBytes = Buffer.concat([baseBytes, Buffer.from('{"type":"event_msg","payload":{"type":"tail"}}\n')]);
    const fGrown = path.join(codexSess, `rollout-2026-11-01-${idGrown}.jsonl`);
    fs.writeFileSync(fGrown, grownBytes);
    setAgeDays(fGrown, 14);

    const fbBytes = makeRolloutContent(idFallback, 20);
    const fFb = path.join(codexSess, `rollout-2026-11-01-${idFallback}.jsonl`);
    fs.writeFileSync(fFb, fbBytes);

    const dbPath = path.join(dataDir, 'workspace.sqlite');
    store = new Store(dbPath);
    store.create({
      id: 'chat-grown',
      title: 'Grown',
      project: 'Proj',
      entity: 'Grown',
      cwd: dir,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-5',
      effort: 'high',
      nativeId: idGrown,
      nativePath: null,
      status: 'completed',
      pool: ['.codex'],
      autoContinue: false,
      runFile: null,
      bootstrap: '',
      task: '',
      taskState: '',
      testSession: false,
    });

    const stGrown = fs.statSync(fGrown, {bigint: true});
    const hLen = baseBytes.indexOf(10) + 1;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT, profile TEXT, session_id TEXT, project_id TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS history_artifacts(namespace TEXT, id TEXT, kind TEXT, metadata_json TEXT, PRIMARY KEY(namespace, id));
    `);
    store.db
      .prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)')
      .run('native_source_roots', JSON.stringify({version: 1, approvedRoots: {codexRoot: path.join(userRoot, '.codex')}}));
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-grown',
      'codex',
      '.codex',
      idGrown,
      'Proj',
      JSON.stringify({
        id: 'src-grown',
        seedHash: 'gen-grown',
        rootId: 'codexRoot',
        relativePath: path.relative(path.join(userRoot, '.codex'), fGrown),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: idGrown},
        fileIdentity: {dev: String(stGrown.dev), ino: String(stGrown.ino), birthtimeNs: String(stGrown.birthtimeNs)},
        cursor: {
          offset: baseBytes.length,
          header: {offset: 0, bytes: hLen, sha256: sha(baseBytes.subarray(0, hLen))},
          boundary: {offset: 0, bytes: hLen, sha256: sha(baseBytes.subarray(0, hLen))},
        },
        snapshotArtifact: {namespace: 'native:codex:.codex:originals', id: 'snap-exact'},
      }),
    );
    store.db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      'native:codex:.codex:originals',
      'snap-exact',
      'native_original',
      JSON.stringify({
        coverage: 'exact_copied_file',
        nativeSnapshot: {
          engine: 'codex',
          profile: '.codex',
          sessionId: idGrown,
          sourcePath: fGrown,
          sourceBytes: baseBytes.length,
          sha256: sha(baseBytes),
        },
      }),
    );

    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({userRoot, databasePath: dbPath, testMode: true}), 'utf8');
    const res = await execFileAsync(findPython(), [
      '-B',
      '-X',
      'utf8',
      path.resolve('scripts/codex-session-hygiene.py'),
      '--config',
      cfgPath,
      '--keep-days',
      '7',
      '--min-compress-bytes',
      '1024',
      '--dry-run',
    ]);
    const dry = JSON.parse(res.stdout.trim().split('\n').pop()!);
    assert.equal(dry.partB.candidateCompressCount, 0);
    assert.equal(dry.partB.skippedReasons.missing_snapshot_proof, 1);

    // Part C canonicalBinding fallback protection: chat-fb-2 is on .codex-work but falls back to .codex via canonicalBinding
    store.create({
      id: 'chat-fb-1',
      title: 'FB1',
      project: 'Proj',
      entity: 'FB1',
      cwd: dir,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-5',
      effort: 'high',
      nativeId: idFallback,
      nativePath: null,
      status: 'completed',
      pool: ['.codex'],
      autoContinue: false,
      runFile: null,
      bootstrap: '',
      task: '',
      taskState: '',
      testSession: false,
    });
    store.create({
      id: 'chat-fb-2',
      title: 'FB2',
      project: 'Proj',
      entity: 'FB2',
      cwd: dir,
      engine: 'codex',
      profile: '.codex-work',
      model: 'gpt-5',
      effort: 'high',
      nativeId: idFallback,
      nativePath: null,
      canonicalBinding: JSON.stringify(['codex', idFallback, '.codex']),
      status: 'completed',
      pool: ['.codex-work'],
      autoContinue: false,
      runFile: null,
      bootstrap: '',
      task: '',
      taskState: '',
      testSession: false,
    });

    const cfg = {userRoot, databasePath: dbPath} as Config;
    const rot = await executeRotateSession({
      store,
      cfg,
      chatId: 'chat-fb-1',
      request: {removeNativeFile: true},
      isBusy: () => false,
      entitySpec: () => undefined,
      readCurrentSession: async () => ({controlRevision: 'rev-fb'} as any),
      closeIdleAgent: async () => {},
      refreshCatalog: () => {},
    });
    assert.equal(rot.rotated.fileRemoved, false);
    assert.equal(rot.rotated.fileRetainedReason, 'shared_with_other_conversation');
    assert.equal(fs.existsSync(fFb), true);
  } finally {
    try { store?.close(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});
