import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {installMainContentBinding} from '../src/storage-main-binding.ts';
import {writeNativeRecord, prepareNativeRecord, nativeHistoryPage} from '../src/harness-workflow/native-history-store.ts';
import {installNativeEventProjection} from '../src/harness-workflow/native-record-projection.ts';
import {CanonicalSearchProjection} from '../src/harness-workflow/canonical-search.ts';
import {NativeBootstrap, registeredNativeSource} from '../src/harness-workflow/native-bootstrap.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {Store} from '../src/store.ts';
import {ContentStore, closeContentReadStores} from '../src/content-storage.ts';
import {publishEncodedBuffer, clearStorageReadCache} from '../src/storage-codec.ts';
import {readNativeArchiveRange, verifyNativeArchive, nativeArchiveIdentity, type NativeArchiveRef} from '../src/native-archive-storage.ts';
import {registerNativeArchive, installNativeArchives} from '../src/harness-history/native-archive-registry.ts';
import {exportSqliteStorage} from '../src/sqlite-storage-backup.ts';
import {execFileSync} from 'node:child_process';

const testRoot = process.env.AW_TEST_ROOT || path.resolve('..', 'fixtures');
fs.mkdirSync(testRoot, {recursive: true});
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

test('Fix 1 & 2: telemetry/duplicate item_completed never bloat observations, content.sqlite, or search-index while preserving UserMessage delivery receipts and tool search', t => {
  const dir = fs.mkdtempSync(path.join(testRoot, 'prevent-12-'));
  const wsFile = path.join(dir, 'data', 'workspace.sqlite');
  fs.mkdirSync(path.dirname(wsFile), {recursive: true});
  const db = new DatabaseSync(wsFile);
  t.after(() => { closeContentReadStores(); db.close(); fs.rmSync(dir, {recursive: true, force: true}); });

  HistoryRepository.initialize(db, fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8'));
  installNativeEventProjection(db);
  installMainContentBinding(db, true);
  const repo = new HistoryRepository(db);
  const project = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const session = '11111111-2222-4333-8444-555555555555';
  const namespace = 'native:codex:.codex';
  repo.project({projectId: project, name: 'Demo', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
  repo.conversation({ref: {namespace, id: session}, projectId: project, entityId: null, title: 'Demo'});
  repo.conversation({ref: {namespace: 'workspace:test', id: 'web-chat'}, projectId: project, entityId: null, title: 'Demo'});
  repo.putMessage(
    {ref: {namespace: 'workspace:test', id: 'web-msg-1'}, conversation: {namespace: 'workspace:test', id: 'web-chat'}, position: 1, kind: 'user', authorId: null, sourceCreatedAt: '2026-11-19T10:00:00Z', receivedAt: '2026-11-19T10:00:00Z'},
    {ref: {namespace: 'workspace:test', id: 'web-msg-1', version: 1}, blocks: [{type: 'text', text: 'Verify the build'}], editedAt: null, completeness: 'complete'}
  );
  db.exec('CREATE TABLE conversations(id TEXT, data TEXT); CREATE TABLE message_journal(id TEXT PRIMARY KEY, conversation_id TEXT, history_namespace TEXT, history_id TEXT, history_version INTEGER, data TEXT);');
  db.prepare('INSERT INTO conversations VALUES(?,?)').run('web-chat', JSON.stringify({id: 'web-chat', project, engine: 'codex', profile: '.codex', nativeId: session}));
  db.prepare('INSERT INTO message_journal VALUES(?,?,?,?,?,?)').run('web-msg-1', 'web-chat', 'workspace:test', 'web-msg-1', 1, JSON.stringify({id: 'web-msg-1', role: 'user', nativeTurnId: 'turn-1'}));

  const artifact = {namespace: namespace + ':originals', id: 'src-1'};
  repo.artifact(artifact, 'native_original', {fixture: true});

  let offset = 0, ordinal = 0;
  const ingest = (row: any) => {
    const bytes = Buffer.from(JSON.stringify(row));
    const rec = {bytes, offset, ordinal: ordinal++};
    offset += bytes.length + 1;
    const prep = prepareNativeRecord(repo, {engine: 'codex', profile: '.codex', sessionId: session, namespace}, rec);
    repo.transaction(() => writeNativeRecord(repo, {engine: 'codex', profile: '.codex', sessionId: session, namespace}, rec, artifact, 'rev1', prep));
  };

  const userWrapped = '[AgentWorkspace message_id=web-msg-1]\nVerify the build';
  ingest({type: 'session_meta', payload: {id: session}});
  ingest({type: 'turn_context', payload: {turn_id: 'turn-1', instructions: 'sys-prompt-'.repeat(500)}});
  // Telemetry between turn_context and item_completed(UserMessage) must NOT break delivery receipt linking!
  ingest({type: 'event_msg', payload: {type: 'thread_settings_applied', turn_id: 'turn-1'}});
  ingest({type: 'response_item', payload: {type: 'message', id: 'u1', role: 'user', content: [{type: 'input_text', text: userWrapped}]}});
  ingest({type: 'event_msg', payload: {type: 'token_count', info: {total_tokens: 1234}}});
  ingest({type: 'event_msg', payload: {type: 'item_completed', thread_id: session, turn_id: 'turn-1', item: {type: 'UserMessage', id: 'ur1', client_id: 'web-msg-1', content: [{type: 'text', text: userWrapped}]}}});

  // Verify web-native delivery receipt linked cleanly despite telemetry in interval!
  assert.equal(Number((db.prepare('SELECT count(*) AS n FROM history_web_native_links').get() as any).n), 1);

  // Now ingest heavy duplicate item_completed, exec_command_end stdout, reasoning, token_usage_record
  const bigOutput = 'UNIQUE_TOOL_STDOUT_' + 'z'.repeat(8000);
  ingest({type: 'response_item', payload: {type: 'reasoning', summary: [{text: 'INTERNAL_REASONING_NO_FTS_' + 'r'.repeat(5000)}]}});
  ingest({type: 'response_item', payload: {type: 'function_call_output', call_id: 'c1', output: bigOutput}});
  ingest({type: 'event_msg', payload: {type: 'exec_command_end', call_id: 'c1', exit_code: 0, stdout: bigOutput, aggregated_output: bigOutput}});
  ingest({type: 'event_msg', payload: {type: 'item_completed', thread_id: session, turn_id: 'turn-1', item: {type: 'CommandExecution', call_id: 'c1', aggregated_output: bigOutput}}});
  ingest({type: 'token_usage_record', total: 9999});
  ingest({type: 'inter_agent_communication_metadata', meta: 'noise'});
  ingest({type: 'world_state', state: 'noise'});
  ingest({type: 'event_msg', payload: {type: 'task_complete', turn_id: 'turn-1'}});

  // 1) Zero transient telemetry stubs remain after task_complete
  const transientLeft = Number((db.prepare("SELECT count(*) AS n FROM history_observations WHERE scope_namespace='telemetry-transient'").get() as any).n);
  assert.equal(transientLeft, 0);

  // 2) Tool output for call_id 'c1' produced ONLY 1 observation with payloadArtifact (not 3 copies across function_call_output + exec_command_end + item_completed!)
  const toolPayloadArtifacts = Number((db.prepare("SELECT count(*) AS n FROM history_observations WHERE json_extract(payload_json, '$.event.callId')='c1' AND json_type(payload_json, '$.event.payloadArtifact')='object'").get() as any).n);
  assert.equal(toolPayloadArtifacts, 1);
  const itemCompletedLeft = Number((db.prepare("SELECT count(*) AS n FROM history_observations WHERE json_extract(payload_json, '$.providerSubtype')='item_completed' AND coalesce(json_extract(payload_json, '$.event.body.item.type'), '')<>'UserMessage'").get() as any).n);
  assert.equal(itemCompletedLeft, 0);

  // 3) Search index indexes tool_result + messages, NOT reasoning / context / session / item_completed
  const docs = new Map<string, any>();
  const search = new CanonicalSearchProjection(db, (id, v) => docs.set(id, v), id => docs.delete(id));
  for (let i = 0; i < 10 && !search.status().upToDate; i++) search.step([], 64);
  const allTexts = [...docs.values()].map(d => String(d.text));
  assert.ok(allTexts.some(t => t.includes('UNIQUE_TOOL_STDOUT_')), 'tool_result remains searchable');
  assert.ok(!allTexts.some(t => t.includes('INTERNAL_REASONING_NO_FTS_')), 'reasoning excluded from FTS');
  assert.ok(!allTexts.some(t => t.includes('sys-prompt-')), 'turn_context excluded from FTS');
  assert.equal(search.status().upToDate, true);
});

test('Fix 3 & 5: Store.event skips transient legacy_event mirrors and ContentStore indexes content_parts(sha256)', t => {
  const dir = fs.mkdtempSync(path.join(testRoot, 'prevent-35-'));
  const wsPath = path.join(dir, 'workspace.sqlite');
  const boot = new Store(wsPath, {namespace: 'workspace:test'});
  const projectId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  new HistoryRepository(boot.db).project({projectId, name: 'Demo', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
  boot.db.prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)').run('personal_project', JSON.stringify({projectId}));
  boot.close();

  const store = new Store(wsPath, {sqliteStorageWrites: true});
  t.after(() => { closeContentReadStores(); store.close(); fs.rmSync(dir, {recursive: true, force: true}); });

  const chat = store.create({project: projectId, title: 'Chat', cwd: dir, engine: 'codex', model: 'gpt-5'} as any);
  store.event(chat.id, 'progress', 'step 1', {step: 1});
  store.event(chat.id, 'log', 'chunk', {chunk: 'abc'});
  store.event(chat.id, 'tool', 'cmd', {cmd: 'ls'});
  store.event(chat.id, 'status', 'completed', {ok: true});

  const mirrored = store.db.prepare("SELECT count(*) AS n FROM history_observations WHERE namespace LIKE '%:events'").get() as any;
  assert.equal(Number(mirrored.n), 1, 'only durable status event mirrored, not progress/log/tool');

  // Trigger a >32KB event so content.sqlite is initialized, then check content_parts_sha256 index
  store.event(chat.id, 'tool', 'big', {out: 'x'.repeat(40000)});
  const ct = new ContentStore(path.join(dir, 'content.sqlite'), {write: false});
  try {
    const idx = ct.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND name='content_parts_sha256'").get() as any;
    assert.equal(Number(idx.n), 1);
  } finally {
    ct.close();
  }
});

test('Fix 4: NativeBootstrap profile switch reuses single v5 archive and cursor offset without re-copying or re-projecting prefix', async t => {
  const dir = fs.mkdtempSync(path.join(testRoot, 'prevent-4-'));
  const userRoot = path.join(dir, 'home'), data = path.join(dir, 'data'), cwd = path.join(dir, 'cwd');
  const sessionId = randomUUID(), projectId = randomUUID(), convId = randomUUID();
  const charter = path.join(dir, 'projects', 'Demo', 'Entities', 'Worker.md');
  const runsDir = path.join(userRoot, 'AppData', 'Local', 'AIEntityLauncher', sha(charter.toLowerCase()).toUpperCase().slice(0, 24), 'runs');
  for (const d of [data, cwd, path.dirname(charter), runsDir]) fs.mkdirSync(d, {recursive: true});

  const wsFile = path.join(data, 'workspace.sqlite');
  const db = new DatabaseSync(wsFile);
  HistoryRepository.initialize(db, fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8'));
  db.exec('CREATE TABLE harness_store_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);');
  installMainContentBinding(db, true);
  const repo = new HistoryRepository(db);
  repo.project({projectId, name: 'Demo', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});
  const bootstrap = new NativeBootstrap(repo, data);
  t.after(async () => { await bootstrap.close(); closeContentReadStores(); db.close(); fs.rmSync(dir, {recursive: true, force: true}); });

  const header = JSON.stringify({type: 'session_meta', payload: {id: sessionId, cwd, source: 'cli'}}) + '\n';
  const msg = (role: string, text: string, ts = '2026-11-19T10:00:00Z') => JSON.stringify({type: 'response_item', timestamp: ts, payload: {type: 'message', role, content: [{type: role === 'user' ? 'input_text' : 'output_text', text}]}}) + '\n';

  // Profile 1 (.codex) writes 2 messages
  const p1Root = path.join(userRoot, '.codex', 'sessions');
  fs.mkdirSync(p1Root, {recursive: true});
  const p1File = path.join(p1Root, `rollout-2026-11-19T10-00-00-${sessionId}.jsonl`);
  const prefixContent = header + msg('user', 'msg 1 in codex', '2026-11-19T10:00:01Z') + msg('assistant', 'reply 1 in codex', '2026-11-19T10:00:02Z');
  fs.writeFileSync(p1File, prefixContent);

  const spec: any = {project: projectId, entity: 'Worker', title: 'Worker', id: randomUUID(), cwd, charter};
  const writeManagedRun = (profile: string, transcript: string) => {
    fs.writeFileSync(charter, `---\nentity: Worker\nproject: Demo\nworkdir: ${cwd}\nengine: codex\ncodex_session_id: ${sessionId}\ncodex_home_profile: ${profile}\n---\n`);
    const runId = randomUUID(), runFile = path.join(runsDir, `20261119-100000-000-${runId}.json`);
    fs.writeFileSync(runFile, JSON.stringify({
      Version: 1, WorkspaceVersion: 1, WorkspaceConversationId: convId, Bound: true, NoTranscript: false,
      RunId: runId, RunFile: runFile, Engine: 'codex', Profile: profile, SessionId: sessionId,
      Charter: charter, Workdir: cwd, UserRoot: userRoot, Entity: 'Worker', Project: 'Demo',
      Transcript: transcript, StartedUtc: '2026-11-19T10:00:00Z'
    }));
    return runFile;
  };

  const run1 = writeManagedRun('.codex', p1File);
  await bootstrap.observeManaged({engine: 'codex', profile: '.codex', sessionId}, {userRoot, spec, conversationId: convId, runFile: run1, nativePath: p1File, nativeSessionId: sessionId, engine: 'codex', profile: '.codex'});
  await bootstrap.refreshRegistered([{engine: 'codex', profile: '.codex', sessionId}]);

  assert.equal(fs.readdirSync(path.join(data, 'native-append-artifacts')).length, 0, 'zero legacy files written in v4/v5 mode');
  const s1 = registeredNativeSource(repo, {engine: 'codex', profile: '.codex', sessionId})!;
  assert.equal(s1.cursor.offset, Buffer.byteLength(prefixContent));

  // Switch to Profile 2 (.codex-test2): copy prefix + append 1 new message
  const p2Root = path.join(userRoot, '.codex-test2', 'sessions');
  fs.mkdirSync(p2Root, {recursive: true});
  const p2File = path.join(p2Root, `rollout-2026-11-19T10-00-00-${sessionId}.jsonl`);
  const deltaContent = msg('assistant', 'delta reply in codex-test2', '2026-11-19T10:01:00Z');
  fs.writeFileSync(p2File, prefixContent + deltaContent);

  const run2 = writeManagedRun('.codex-test2', p2File);
  await bootstrap.observeManaged({engine: 'codex', profile: '.codex-test2', sessionId}, {userRoot, spec, conversationId: convId, runFile: run2, nativePath: p2File, nativeSessionId: sessionId, engine: 'codex', profile: '.codex-test2'});
  const s2BeforeRefresh = registeredNativeSource(repo, {engine: 'codex', profile: '.codex-test2', sessionId})!;
  assert.equal(s2BeforeRefresh.cursor.offset, Buffer.byteLength(prefixContent), 'started directly at inherited prefix offset!');

  await bootstrap.refreshRegistered([{engine: 'codex', profile: '.codex-test2', sessionId}]);

  // Verify ONLY 1 archive file in archive/native and ONLY 3 total history_messages (zero prefix duplication!)
  const archiveCount = Number((db.prepare('SELECT count(*) AS n FROM history_native_archives').get() as any).n);
  const msgCount = Number((db.prepare('SELECT count(*) AS n FROM history_messages').get() as any).n);
  assert.equal(archiveCount, 1, 'single shared v5 archive across profile switch');
  assert.equal(msgCount, 3, 'zero duplicate history_messages across profile switch');

  const mergedPage = nativeHistoryPage(repo, {engine: 'codex', profile: '.codex-test2', nativeHistoryProfiles: ['.codex'], nativeId: sessionId, createdAt: '2026-11-19'});
  assert.deepEqual(mergedPage.messages.map(m => m.text), ['msg 1 in codex', 'reply 1 in codex', 'delta reply in codex-test2']);
});

test('Bucket 2 cold .jsonl.cvo v5 archive supports random-access slice reads and passes exportSqliteStorage + Python sqlite_storage_backup.py', async t => {
  const dir = fs.mkdtempSync(path.join(testRoot, 'cvo-archive-'));
  const dataRoot = path.join(dir, 'data'), archDir = path.join(dir, 'archive', 'native', 'codex', 'src1');
  fs.mkdirSync(dataRoot, {recursive: true});
  fs.mkdirSync(archDir, {recursive: true});
  const wsFile = path.join(dataRoot, 'workspace.sqlite');
  const db = new DatabaseSync(wsFile);
  t.after(() => { clearStorageReadCache(); closeContentReadStores(); db.close(); fs.rmSync(dir, {recursive: true, force: true}); });

  HistoryRepository.initialize(db, fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8'));
  installNativeArchives(db);
  const repo = new HistoryRepository(db);
  const projectId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', sessionId = '11111111-2222-4333-8444-555555555555';
  repo.project({projectId, name: 'Demo', description: '', manifestRevision: '1', manifestSource: 'test', manifestSourceHash: null});

  const rec1 = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id: sessionId, pad: 'A'.repeat(60000)}}) + '\n');
  const rec2 = Buffer.from(JSON.stringify({type: 'response_item', payload: {type: 'message', role: 'user', text: 'B'.repeat(80000)}}) + '\n');
  const wholeRaw = Buffer.concat([rec1, rec2]);
  const cvoFile = path.join(archDir, 'arch1.jsonl.cvo');
  const encoded = publishEncodedBuffer(cvoFile, wholeRaw, {codec: 'zstd', mode: 'chunked', blockBytes: 65536});
  assert.ok(encoded.storedBytes < wholeRaw.length / 5, 'compressed >5x');

  registerNativeArchive(db, {
    archiveId: 'arch1', sourceId: 'src1', generation: 'gen1', engine: 'codex', profile: '.codex-test1',
    sessionId, file: cvoFile, confirmedBytes: wholeRaw.length, sealed: true, sha256: sha(wholeRaw),
    fileIdentity: nativeArchiveIdentity(cvoFile)
  });

  const sliceRef: NativeArchiveRef = {
    version: 5, format: 'cohavero-native-archive', file: cvoFile, archiveId: 'arch1',
    archiveOffset: rec1.length, archiveBytes: wholeRaw.length, archiveSha256: sha(wholeRaw),
    sealed: true, logicalBytes: rec2.length, logicalSha256: sha(rec2)
  };
  assert.deepEqual(readNativeArchiveRange(sliceRef, 0, rec2.length), rec2);
  assert.equal(verifyNativeArchive(sliceRef).verified, true);

  repo.artifact({namespace: 'native:codex:.codex-test1:originals', id: 'slice2'}, 'native_original', {
    nativeAppend: {file: cvoFile, storage: sliceRef, bytes: rec2.length, sha256: sha(rec2), sourceStartOffset: rec1.length}
  });

  const exportRoot = path.join(dir, 'export');
  fs.mkdirSync(exportRoot, {recursive: true});
  const closure = await exportSqliteStorage(db, exportRoot, dataRoot, Date.now() + 30000);
  assert.equal(closure.archives.length, 1);
  assert.ok(closure.archives[0].encoded);

  const closureFile = path.join(dir, 'closure.json');
  fs.writeFileSync(closureFile, JSON.stringify(closure));
  const pythonExe = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const scriptsDir = path.resolve(import.meta.dirname, '..', 'scripts');
  const pyOut = execFileSync(pythonExe, ['-c', `
import sys, json, sqlite3
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(scriptsDir)})
from sqlite_storage_backup import verify_sqlite_storage
main = sqlite3.connect(Path(${JSON.stringify(wsFile)}).as_uri() + '?mode=ro', uri=True)
closure = json.loads(Path(${JSON.stringify(closureFile)}).read_text(encoding='utf-8'))
res = verify_sqlite_storage(Path(${JSON.stringify(exportRoot)}), closure, main)
print(json.dumps(res))
`], {encoding: 'utf8'});
  const verified = JSON.parse(pyOut.trim());
  assert.equal(verified.sqliteStorage, 'verified');
  assert.equal(verified.nativeWholeArchives, 1);
});
