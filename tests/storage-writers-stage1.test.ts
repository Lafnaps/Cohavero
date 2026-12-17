import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';

import {Store} from '../src/store.ts';
import {CanonicalMessageStore, settleOrphanedStreamingDrafts} from '../src/harness-workflow/canonical-store.ts';
import {readProgressRows} from '../src/chat-progress.ts';
import {conversationHistoryView} from '../src/harness-workflow/conversation-history-view.ts';
import {historyRevision} from '../src/history-revision.ts';
import {clearColdHistoryCache} from '../src/cold-history.ts';
import {recordGeminiObservation} from '../src/gemini-history.ts';
import {readCanonicalArtifact} from '../src/harness-workflow/artifact-read.ts';
import {storageExport} from '../src/storage-objects.ts';
import {NativeIncremental, nativeFileIdentity} from '../src/harness-workflow/native-incremental.ts';
import {registerNativeArchive, prepareNativeArchiveAppend, commitNativeArchiveAppend} from '../src/harness-history/native-archive-registry.ts';
import {nativeArchiveIdentity} from '../src/native-archive-storage.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {clearStorageReadCache} from '../src/storage-codec.ts';
import {readConfig} from '../src/config.ts';

const PYTHON = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'C:\\Program Files\\Python314\\python.exe' : 'python3');
const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

function mkDir(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(fs.realpathSync(base), prefix));
}

function createCanonicalStore(dir: string, options: {sqliteStorageWrites?: boolean} = {}) {
  const dbPath = path.join(dir, 'workspace.sqlite');
  let store = new Store(dbPath, {...options, namespace: 'workspace:test-stage12'});
  const projectId = randomUUID();
  assert.equal(store.canonical.namespace, 'workspace:test-stage12');
  store.db
    .prepare("INSERT OR REPLACE INTO harness_store_meta VALUES('personal_project', ?)")
    .run(JSON.stringify({projectId}));
  store.close();
  store = new Store(dbPath, options);
  store.canonical!.history.project({
    projectId,
    name: 'Stage12Proj',
    description: '',
    manifestRevision: '1',
    manifestSource: 'test',
    manifestSourceHash: null,
  });
  return {store, dbPath, projectId};
}

test('Stage 1.2A: message_streaming_drafts eliminates version explosion and maintains parity across all 3 readers + crash recovery', () => {
  const dir = mkDir('stage12a-');
  try {
    const {store, projectId} = createCanonicalStore(dir);
    try {
      const conv = store.create({
        engine: 'codex',
        profile: '.codex',
        cwd: dir,
        project: projectId,
        entity: 'LaneA',
        entityId: randomUUID(),
      });
      const userInput = store.enqueue(conv.id, 'input-000001', 'Hello', []).message;
      const mid = 'native-stream-001';

      // Fragment #1 creates v1 (partial) + 1 occurrence, 0 drafts yet.
      store.reply(conv.id, mid, 'Chunk 0', 'streaming', {
        taskId: 'task-1',
        authorKind: 'primary',
        nativeTurnId: 'turn-1',
      });
      const rev0 = historyRevision(store.db, conv.id).find((r: any) => r.scope === 'messages:' + conv.id)?.revision ?? 0;

      // 50 streaming deltas must NOT create new versions or occurrences!
      for (let i = 1; i <= 50; i++) {
        store.reply(conv.id, mid, `Chunk 0..${i} streaming delta text`, 'streaming', {
          taskId: 'task-1',
          authorKind: 'primary',
          nativeTurnId: 'turn-1',
          turnProgress: i >= 25 ? true : undefined,
        });
      }

      const verCountMid = Number((store.db.prepare('SELECT count(*) AS n FROM history_message_versions WHERE message_id=?').get(mid) as any).n);
      const occCountMid = Number((store.db.prepare('SELECT count(*) AS n FROM history_source_occurrences WHERE message_id=?').get(mid) as any).n);
      const draftCountMid = Number((store.db.prepare('SELECT count(*) AS n FROM message_streaming_drafts WHERE id=?').get(mid) as any).n);
      assert.equal(verCountMid, 1, '50 streaming deltas must keep only v1 in history_message_versions');
      assert.equal(occCountMid, 1, '50 streaming deltas must keep only 1 operational occurrence');
      assert.equal(draftCountMid, 1, 'live draft must be in message_streaming_drafts');

      const revMid = historyRevision(store.db, conv.id).find((r: any) => r.scope === 'messages:' + conv.id)?.revision ?? 0;
      assert.ok(revMid > rev0, 'history_read_revisions must advance on streaming deltas');

      // Parity across all 3 readers mid-stream (both streaming answer & streaming commentary draft!).
      const viaMessagesView = store.message(mid)!;
      assert.equal(viaMessagesView.text, 'Chunk 0..50 streaming delta text');
      assert.equal(viaMessagesView.status, 'streaming');
      assert.equal(viaMessagesView.turnProgress, true);

      const commentMid = 'native-commentary-001';
      store.reply(conv.id, commentMid, 'Step 0', 'commentary', {taskId: 'task-1', authorKind: 'primary', turnProgress: true}, {draft: true});
      for (let i = 1; i <= 20; i++) {
        store.reply(conv.id, commentMid, `Step 0..${i} live commentary`, 'commentary', {taskId: 'task-1', authorKind: 'primary', turnProgress: true}, {draft: true});
      }
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM history_message_versions WHERE message_id=?').get(commentMid) as any).n), 1, 'commentary streaming deltas keep only v1');
      const progressRows = readProgressRows(store.db, conv.id);
      const progComment = progressRows.find((r: any) => r.id === commentMid);
      assert.ok(progComment, 'chat-progress must see streaming commentary draft via overlay before LIMIT');
      assert.equal(progComment.text, 'Step 0..20 live commentary');
      assert.equal(progComment.turnProgress, 1);
      // Settle commentary draft via item/completed (no draft option).
      store.reply(conv.id, commentMid, 'Step final settled commentary', 'commentary', {taskId: 'task-1', authorKind: 'primary', turnProgress: true});
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM message_streaming_drafts WHERE id=?').get(commentMid) as any).n), 0);
      assert.equal(readProgressRows(store.db, conv.id).find((r: any) => r.id === commentMid)?.text, 'Step final settled commentary');

      const histView = conversationHistoryView(store, conv.id, {view: 'messages', task: 'task-1'});
      const histItem = histView.items.find((x: any) => x.id === mid);
      assert.ok(histItem, 'conversationHistoryView must see streaming draft');
      assert.equal(histItem.text, 'Chunk 0..50 streaming delta text');

      // Settlement commits v2 + deletes draft atomically.
      store.reply(conv.id, mid, 'Final settled answer', 'completed', {
        taskId: 'task-1',
        authorKind: 'primary',
        nativeTurnId: 'turn-1',
        publicationBinding: {version: 1, inputId: userInput.id, turnId: 'turn-1', taskId: 'task-1', nativeSessionId: 'sess-1'},
      });
      const verCountFinal = Number((store.db.prepare('SELECT count(*) AS n FROM history_message_versions WHERE message_id=?').get(mid) as any).n);
      const draftCountFinal = Number((store.db.prepare('SELECT count(*) AS n FROM message_streaming_drafts WHERE id=?').get(mid) as any).n);
      assert.equal(verCountFinal, 2, 'settlement adds single canonical v2');
      assert.equal(draftCountFinal, 0, 'settlement clears message_streaming_drafts');
      assert.equal(store.message(mid)!.text, 'Final settled answer');
      assert.equal(store.message(mid)!.status, 'completed');

      // Crash recovery: orphaned streaming draft in a Stop/paused conversation must settle as 'interrupted', NEVER 'completed', preserving Stop.
      store.update(conv.id, {status: 'paused_by_owner'});
      const crashMid = 'native-crash-002';
      store.reply(conv.id, crashMid, 'Initial partial', 'streaming', {authorKind: 'primary'});
      store.reply(conv.id, crashMid, 'Partial before crash', 'streaming', {authorKind: 'primary'});
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM message_streaming_drafts WHERE id=?').get(crashMid) as any).n), 1);

      const recovered = settleOrphanedStreamingDrafts(store.db, {conversationId: conv.id});
      assert.deepEqual(recovered.ids, [crashMid]);
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM message_streaming_drafts WHERE id=?').get(crashMid) as any).n), 0);
      const recMsg = store.message(crashMid)!;
      assert.equal(recMsg.text, 'Partial before crash');
      assert.equal(recMsg.status, 'interrupted', 'orphaned draft must NEVER be promoted to completed');
      assert.equal(store.get(conv.id).status, 'paused_by_owner', 'Stop/paused status must stay intact');
    } finally {
      store.close();
      clearColdHistoryCache();
      clearStorageReadCache();
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Stage 1.2B: Gemini ACP cold spill writes raw streaming frames to cold-history.sqlite and supports idempotent retry + terminal verification', () => {
  const dir = mkDir('stage12b-');
  try {
    const {store, projectId} = createCanonicalStore(dir);
    try {
      const repo = store.canonical!.history;
      const convRef = {namespace: 'native:gemini:acp', id: 'gem-sess-1'};
      repo.conversation({ref: convRef, projectId, entityId: null, title: 'Gemini'});

      const chunkVal = {
        connectionId: 'conn-1',
        sequence: 1,
        sessionId: 'gem-sess-1',
        payload: {method: 'session/update', params: {delta: 'A'.repeat(6000)}},
      };
      const r1 = recordGeminiObservation(repo, convRef, 'session/update', chunkVal, {coldSpill: true});
      assert.equal(r1.inserted, true);
      assert.equal(r1.coldSpilled, true);

      // Must NOT bloat hot history_artifacts!
      const hotRow = store.db.prepare("SELECT 1 FROM history_artifacts WHERE namespace='native:gemini:acp:raw' AND id='conn-1:1'").get();
      assert.equal(hotRow, undefined, 'spilled Gemini ACP frame must not reside in hot history_artifacts');

      // Readable via readCanonicalArtifact!
      const art = readCanonicalArtifact(store.db, {namespace: 'native:gemini:acp:raw', id: 'conn-1:1'}, false);
      assert.equal(art.kind, 'source_snapshot');

      // Idempotent retry succeeds, conflict throws 409.
      const r2 = recordGeminiObservation(repo, convRef, 'session/update', chunkVal, {coldSpill: true});
      assert.equal(r2.inserted, false);
      assert.throws(
        () => recordGeminiObservation(repo, convRef, 'session/update', {...chunkVal, payload: {method: 'session/update', params: {delta: 'TAMPERED'}}}, {coldSpill: true}),
        /Conflicting Gemini raw occurrence/,
      );

      // Prompt RPC result frame (large, spilled to cold) still verifies gemini/result cleanly!
      const rpcFrame = {
        connectionId: 'conn-1',
        sequence: 2,
        sessionId: 'gem-sess-1',
        payload: {id: 77, result: {stopReason: 'end_turn', padding: 'B'.repeat(5000)}},
      };
      const r3 = recordGeminiObservation(repo, convRef, 'session/prompt', rpcFrame, {coldSpill: true});
      assert.equal(r3.coldSpilled, true);
      const r4 = recordGeminiObservation(repo, convRef, 'gemini/result', {
        sourceOccurrence: {connectionId: 'conn-1', sequence: 2, rpcId: 77},
        sessionId: 'gem-sess-1',
        inputId: 'inp-77',
        turnId: 'gemini-inp-77',
        nativeTurnId: null,
        payload: rpcFrame.payload.result,
      });
      assert.equal(r4.inserted, true);
    } finally {
      store.close();
      clearColdHistoryCache();
      clearStorageReadCache();
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Stage 1.2D: v5 projectedSourceRef avoids v4 bloat, recordCount replaces records[], and fresh-registry CAS handles stale clients with 0 I/O', async () => {
  const dir = mkDir('stage12d-');
  try {
    const {store, projectId} = createCanonicalStore(dir, {sqliteStorageWrites: true});
    try {
      const repo = store.canonical!.history;
      NativeIncremental.initialize(repo);
      const sessionId = randomUUID();
      const sourceRoot = path.join(dir, 'native-root');
      const archiveRoot = path.join(dir, 'archive');
      const artifactRoot = path.join(dir, 'artifacts');
      fs.mkdirSync(sourceRoot, {recursive: true});
      fs.mkdirSync(archiveRoot, {recursive: true});
      fs.mkdirSync(artifactRoot, {recursive: true});

      const line0 = JSON.stringify({type: 'session_meta', payload: {id: sessionId}}) + '\n';
      const srcFile = path.join(sourceRoot, 'session.jsonl');
      fs.writeFileSync(srcFile, line0);
      const line0Buf = Buffer.from(line0, 'utf8');

      // Seed initial snapshot & active v5 archive.
      const convRef = {namespace: 'native:codex:.codex', id: sessionId};
      repo.conversation({ref: convRef, projectId, entityId: null, title: 'Codex'});
      const archiveFile = path.join(archiveRoot, 'arch-1.jsonl');
      fs.writeFileSync(archiveFile, line0Buf);
      const archId = 'arch-stage12d';
      const archReg = registerNativeArchive(store.db, {
        archiveId: archId,
        sourceId: 'src-1',
        generation: 'gen-1',
        engine: 'codex',
        profile: '.codex',
        sessionId,
        file: archiveFile,
        confirmedBytes: line0Buf.length,
        sealed: false,
        sha256: null,
        fileIdentity: nativeArchiveIdentity(archiveFile),
      });

      const snapRef = {namespace: 'native:codex:.codex:originals', id: sessionId + ':snap'};
      repo.artifact(snapRef, 'native_original', {
        nativeSnapshot: {
          engine: 'codex',
          profile: '.codex',
          sessionId,
          projectId,
          sourcePath: srcFile,
          sourceBytes: line0Buf.length,
          sha256: sha256(line0Buf),
          file: archiveFile,
        },
      });
      const inc = new NativeIncremental(repo, {approvedRoots: {r1: sourceRoot}, artifactRoot});
      const seeded = inc.seedTrustedSource({
        id: 'src-1',
        rootId: 'r1',
        relativePath: 'session.jsonl',
        identity: {engine: 'codex', profile: '.codex', sessionId},
        projectId,
        snapshotArtifact: snapRef,
        cursor: {
          offset: line0Buf.length,
          nextOrdinal: 1,
          header: {offset: 0, bytes: line0Buf.length, sha256: sha256(line0Buf)},
          boundary: {offset: 0, bytes: line0Buf.length, sha256: sha256(line0Buf)},
        },
      });
      assert.equal(seeded.status, 'seeded');
      // Bind generation to match archive.
      const st = inc.get('src-1')!;
      store.db.prepare('UPDATE harness_native_sources SET data=? WHERE id=?').run(JSON.stringify({...st, generation: 'gen-1'}), 'src-1');

      // Append a large (>3 KiB) function_call_output record!
      const largeOutput = 'TOOL_OUTPUT_PAYLOAD_' + 'X'.repeat(4000);
      const line1Obj = {type: 'response_item', payload: {type: 'function_call_output', call_id: 'call-9', output: largeOutput}};
      const line1 = JSON.stringify(line1Obj) + '\n';
      fs.appendFileSync(srcFile, line1);

      let refreshed = inc.refresh('src-1', {maxBytes: 1024 * 1024, maxRecords: 64, maxMillis: 1000});
      for (let attempt = 0; attempt < 3 && refreshed.status === 'limited' && refreshed.reason === 'bounded_ingest_deadline'; attempt++) {
        refreshed = inc.refresh('src-1', {maxBytes: 1024 * 1024, maxRecords: 64, maxMillis: 1000});
      }
      assert.equal(refreshed.status, 'applied');
      assert.equal(refreshed.records, 1);

      // Verify compact recordCount (no records[] bloat!).
      const appendArt = store.db.prepare("SELECT namespace, id, metadata_json FROM history_artifacts WHERE kind='native_original' AND namespace LIKE 'native:append-bytes:%'").get() as any;
      assert.ok(appendArt);
      const appendMeta = JSON.parse(appendArt.metadata_json);
      assert.equal(appendMeta.nativeAppend.recordCount, 1);
      assert.equal(appendMeta.nativeAppend.records, undefined);

      // Verify event payload uses projectedSourceRef (0 duplicate bytes in v4 content.sqlite!) and reconstructs byte-exact JSON.
      const evArt = store.db.prepare("SELECT namespace, id, metadata_json FROM history_artifacts WHERE kind='event_body'").get() as any;
      assert.ok(evArt);
      const evMeta = JSON.parse(evArt.metadata_json);
      assert.ok(evMeta.eventPayload.projectedSourceRef, 'large native event payload must use projectedSourceRef on v5 archive');
      assert.equal(evMeta.eventPayload.storage, undefined, 'must not duplicate bytes into v4 content.sqlite');

      const expectedBody = JSON.stringify(line1Obj.payload);
      const readBack = readCanonicalArtifact(store.db, {namespace: evArt.namespace, id: evArt.id}, true) as any;
      assert.equal(readBack.content.toString('utf8'), expectedBody);

      const exported = storageExport(store.db, {namespace: evArt.namespace, id: evArt.id}, dir);
      const chunks: Buffer[] = [];
      for await (const c of exported.stream) chunks.push(Buffer.from(c));
      assert.equal(Buffer.concat(chunks).toString('utf8'), expectedBody);

      // Verify committed append row was removed from history_native_archive_appends and moved to compact history_native_archive_ranges!
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM history_native_archive_appends').get() as any).n), 0);
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM history_native_archive_ranges').get() as any).n), 1);

      // Fresh-registry CAS test: simulate two stale clients retrying at old revision/confirmedBytes.
      const archiveAfter1 = store.db.prepare('SELECT * FROM history_native_archives WHERE archive_id=?').get(archId) as any;
      const staleArchive = {
        ...archReg,
        confirmedBytes: Number(archiveAfter1.confirmed_bytes),
        revision: Number(archiveAfter1.revision),
      };
      const b1 = Buffer.from(JSON.stringify({type: 'turn_context', payload: {step: 1}}) + '\n', 'utf8');
      const srcCut1 = {id: 'src-1', cut: 'c1'};
      const p1 = prepareNativeArchiveAppend(store.db, staleArchive, srcCut1, b1);
      assert.equal(p1.alreadyCommitted, false);
      store.transaction(() => commitNativeArchiveAppend(store.db, p1));

      // Stale client B with IDENTICAL (staleArchive, srcCut1, b1): returns alreadyCommitted=true with 0 file I/O and 0 prepared rows!
      const pRetrySame = prepareNativeArchiveAppend(store.db, staleArchive, srcCut1, b1);
      assert.equal(pRetrySame.alreadyCommitted, true);
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM history_native_archive_appends').get() as any).n), 0);

      // Stale client C with DIFFERENT bytes at old revision: fails closed 409 with 0 file I/O and 0 prepared rows!
      const b2 = Buffer.from(JSON.stringify({type: 'turn_context', payload: {step: 2}}) + '\n', 'utf8');
      assert.throws(
        () => prepareNativeArchiveAppend(store.db, staleArchive, {id: 'src-1', cut: 'c2'}, b2),
        (err: any) => err.status === 409,
      );
      assert.equal(Number((store.db.prepare('SELECT count(*) AS n FROM history_native_archive_appends').get() as any).n), 0);
    } finally {
      store.close();
      clearColdHistoryCache();
      clearStorageReadCache();
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Stage 1.2E: External Content FTS5 eliminates duplicate text, preserves monotonic AUTOINCREMENT cursor, and passes integrity-check(rank=1)', () => {
  const dir = mkDir('stage12e-');
  try {
    const {store, projectId} = createCanonicalStore(dir);
    const mail = new WorkspaceMail(store);
    const searchPath = path.join(dir, 'search-index.sqlite');
    const insights = new WorkspaceInsights(store, mail, searchPath);
    try {
      assert.equal(insights.externalContentFts, true);
      const ent1 = randomUUID();
      const ent2 = randomUUID();

      insights.document('doc-1', {scope: 'chat:1', project: projectId, entity: 'Alpha', entityId: ent1, kind: 'message', createdAt: '2026-11-26T10:00:00.000Z', text: 'needle alpha first'});
      insights.document('doc-2', {scope: 'chat:1', project: projectId, entity: 'Alpha', entityId: ent1, kind: 'message', createdAt: '2026-11-26T10:01:00.000Z', text: 'needle alpha second'});
      insights.document('doc-3', {scope: 'chat:2', project: projectId, entity: 'Beta', entityId: ent2, kind: 'message', createdAt: '2026-11-26T10:02:00.000Z', text: 'needle beta third'});

      // Verify zero duplicate 'text' inside ux_documents.data JSON!
      const rawDoc = insights.searchDb.prepare("SELECT data, text FROM ux_documents WHERE id='doc-1'").get() as any;
      assert.equal(JSON.parse(rawDoc.data).text, undefined, 'ux_documents.data must not duplicate full text');
      assert.equal(rawDoc.text, 'needle alpha first');
      assert.equal(insights.entry('doc-1').text, 'needle alpha first');

      // Metadata-only update keeps FTS5 consistent.
      insights.document('doc-1', {scope: 'chat:1', project: projectId, entity: 'AlphaRenamed', entityId: ent1, kind: 'message', createdAt: '2026-11-26T10:00:00.000Z', text: 'needle alpha first'});
      assert.equal(insights.entry('doc-1').entity, 'AlphaRenamed');

      // Text update triggers FTS5 delete+insert cleanly.
      insights.document('doc-2', {scope: 'chat:1', project: projectId, entity: 'Alpha', entityId: ent1, kind: 'message', createdAt: '2026-11-26T10:01:00.000Z', text: 'needle updatedtoken second'});
      assert.equal(insights.search('updatedtoken').length, 1);
      assert.equal(insights.search('alpha').length, 1, 'old term removed on UPDATE OF text');

      // entityId filter works cleanly.
      const byEnt1 = insights.search('needle', {entityId: ent1});
      assert.deepEqual(byEnt1.map(x => x.id).sort(), ['doc-1', 'doc-2']);

      // Pagination monotonicity (AUDIT-REV2 P1-4): open cursor at page 1 (limit=1), delete max row (doc_rowid=3), insert doc-4 -> doc_rowid=4 (AUTOINCREMENT), page 2 must NOT see doc-4!
      const page1 = insights.searchPage('needle', {limit: '1'});
      assert.equal(page1.items.length, 1);
      assert.equal(page1.items[0].id, 'doc-3');
      assert.ok(page1.nextCursor);

      insights.document('doc-3', {scope: 'chat:2', project: projectId, entity: 'Beta', entityId: ent2, kind: 'message', createdAt: '2026-11-26T10:02:00.000Z', text: ''}); // removes doc-3
      insights.document('doc-4', {scope: 'chat:2', project: projectId, entity: 'Beta', entityId: ent2, kind: 'message', createdAt: '2026-11-26T10:00:30.000Z', text: 'needle late insert'});
      const doc4Rowid = Number((insights.searchDb.prepare("SELECT doc_rowid FROM ux_documents WHERE id='doc-4'").get() as any).doc_rowid);
      assert.ok(doc4Rowid > 3, `AUTOINCREMENT must stay strictly > deleted max doc_rowid 3 (got ${doc4Rowid})`);

      const page2 = insights.searchPage('needle', {limit: '10', cursor: page1.nextCursor!});
      assert.ok(!page2.items.some(x => x.id === 'doc-4'), 'late insert after max-row deletion must NOT appear on active cursor page 2');
      assert.deepEqual(page2.items.map(x => x.id), ['doc-2', 'doc-1']);

      // FTS5 deep integrity check (rank=1) must pass!
      insights.searchDb.exec("INSERT INTO ux_search(ux_search, rank) VALUES('integrity-check', 1)");
    } finally {
      insights.close();
      store.close();
      clearColdHistoryCache();
      clearStorageReadCache();
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Stage 1.2F: config parser remains tolerant of retired historyCatalog setting', () => {
  const dir = mkDir('stage12f-');
  try {
    const dbPath = path.join(dir, 'workspace.sqlite');
    const receiptId = 'retire-hc-20261126';
    const verifiedSha = sha256('canonical-archive-parity-proof');
    const cfgFile = path.join(dir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({runtime: dir, databasePath: dbPath, historyCatalog: {mode: 'retired', receiptId, verifiedSha256: verifiedSha}}));
    const prevEnv = process.env.AW_CONFIG;
    process.env.AW_CONFIG = cfgFile;
    try {
      const parsed = readConfig();
      assert.deepEqual(parsed.historyCatalog, {mode: 'retired', receiptId, verifiedSha256: verifiedSha});
      fs.writeFileSync(cfgFile, JSON.stringify({runtime: dir, databasePath: dbPath, historyCatalog: ''}));
      assert.throws(() => readConfig(), /non-empty/);
      fs.writeFileSync(cfgFile, JSON.stringify({runtime: dir, databasePath: dbPath, historyCatalog: {mode: 'retired', receiptId: 'bad', verifiedSha256: 'not-hex'}}));
      assert.throws(() => readConfig(), /valid receiptId/);
    } finally {
      if (prevEnv === undefined) delete process.env.AW_CONFIG;
      else process.env.AW_CONFIG = prevEnv;
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
