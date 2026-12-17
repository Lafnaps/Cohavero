import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {UnreadTracker} from '../src/unread-tracker.ts';
import {progressTaskStates} from '../src/progress-task-state.ts';
import {waitingLanes, laneDelegation} from '../src/waiting-lanes.ts';
import {
  bumpStorageReferenceRevision,
  installStorageReferenceRevision,
  storageReferenceRevision,
} from '../src/storage-reference-revision.ts';
import {
  appendNativeArchive,
  inspectArchiveLockHeader,
  nativeArchiveIdentity,
  reclaimStaleArchiveLock,
  withNativeArchiveLock,
} from '../src/native-archive-storage.ts';
import {
  commitNativeArchiveAppend,
  installNativeArchives,
  prepareNativeArchiveAppend,
  registerNativeArchive,
} from '../src/harness-history/native-archive-registry.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {chatMessageState} from '../src/chat-context.ts';
import {missingTaskResultInputs, checkedTaskInputState} from '../ui/task-result-inputs.ts';
import {taskResultCompanions} from '../ui/task-result-receipts.ts';
import {parseWorkRow, serializeWorkData} from '../src/workflow/work-row.ts';

function mkTemp(prefix: string): string {
  const root = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(root, {recursive: true});
  return fs.mkdtempSync(path.join(root, prefix));
}

test('SEQ114-3A: workspace_work.status column is sole authoritative SSOT (0 $.status duplication in JSON, 0 WAL on clean reopen)', (t) => {
  const dir = mkTemp('cohavero-seq114-3a-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store = new Store(dbPath);
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);

  const entA = randomUUID();
  const entB = randomUUID();
  mail.sync([
    {id: entA, project: 'proj-3a', entity: 'Alpha', title: 'Alpha', cwd: dir, charter: path.join(dir, 'Alpha.md')} as any,
    {id: entB, project: 'proj-3a', entity: 'Beta', title: 'Beta', cwd: dir, charter: path.join(dir, 'Beta.md')} as any,
  ]);
  const chatA = store.create({
    id: randomUUID(), title: 'Alpha', project: 'proj-3a', entity: 'Alpha', entityId: entA,
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });
  const chatB = store.create({
    id: randomUUID(), title: 'Beta', project: 'proj-3a', entity: 'Beta', entityId: entB,
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });

  // 1. OwnerTasks.create + WorkspaceMail.submit + WorkspaceMail.save NEVER store $.status inside JSON data
  const ownerTask = tasks.create(chatA.id, 'owner-task-3a-0001', 'Task 3A', 'Goal 3A');
  const sub = mail.submit(entA, {to: entB, key: 'child-work-3a-0001', text: 'Do child work', parent: ownerTask.id});
  const child = sub.work;
  child.status = 'running';
  child.conversationId = chatB.id;
  child.messageId = 'msg-child-3a';
  mail.save(child);

  const parentMsgId = 'msg-parent-3a';
  store.enqueue(chatA.id, parentMsgId, 'Run task', []);
  store.patchMessage(parentMsgId, {status: 'accepted', taskId: ownerTask.id});
  ownerTask.messageId = parentMsgId;
  ownerTask.status = 'waiting_children';
  mail.save(ownerTask);

  for (const wid of [ownerTask.id, child.id]) {
    const raw = store.db.prepare("SELECT status, json_type(data,'$.status') AS jsonStatusType, data FROM workspace_work WHERE id=?").get(wid) as any;
    assert.equal(raw.jsonStatusType, null, `workspace_work.data for ${wid} must NOT duplicate $.status`);
    const parsed = parseWorkRow({status: raw.status, data: raw.data});
    assert.equal(parsed.status, raw.status);
    assert.equal(serializeWorkData(parsed).includes('"status":'), false);
  }

  // 2. All readers (mail.get, activeWorks, waitingLanes, laneDelegation, progressTaskStates, tasks.list) see exact SQL status
  assert.equal(mail.get(ownerTask.id).status, 'waiting_children');
  assert.equal(mail.get(child.id).status, 'running');
  assert.equal(mail.activeWorks().length, 2);
  assert.equal(tasks.list(chatA.id)[0]?.status, 'waiting_children');

  const wl = waitingLanes(store, store.get(chatA.id));
  assert.equal(wl?.lanes.length, 1);
  assert.equal(wl?.lanes[0]?.workId, child.id);
  assert.equal(wl?.lanes[0]?.status, 'running');

  const del = laneDelegation(store, store.get(chatA.id));
  assert.equal(del?.waitingOn?.lanes.length, 1);
  assert.equal(del?.waitingOn?.lanes[0]?.status, 'running');

  const pts = progressTaskStates(store, chatB, []);
  assert.equal(pts.length, 1);
  assert.equal(pts[0]?.id, child.id);
  assert.equal(pts[0]?.status, 'running');

  // 3. Clean reopen of WorkspaceMail emits 0 WAL bytes
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  store.close();
  const preWal = fs.existsSync(dbPath + '-wal') ? fs.statSync(dbPath + '-wal').size : 0;
  assert.equal(preWal, 0);

  const store2 = new Store(dbPath);
  t.after(() => store2.close());
  const mail2 = new WorkspaceMail(store2);
  assert.equal(mail2.get(child.id).status, 'running');
  const postWal = fs.existsSync(dbPath + '-wal') ? fs.statSync(dbPath + '-wal').size : 0;
  assert.equal(postWal, 0, 'clean reopen of Store + WorkspaceMail must emit 0 WAL bytes');

  // 4. 114-P1-02: Drifted historical row repairs SQL status WITHOUT mutating raw workspace_work.data bytes (preserves workSha256!)
  const histId = randomUUID();
  const histRaw = JSON.stringify({
    id: histId,
    key: 'hist-drift-key-1',
    fingerprint: 'fp-hist',
    from: entA,
    to: entB,
    kind: 'task',
    text: 'Historical work',
    attachments: [],
    parent: null,
    replyTo: null,
    root: histId,
    depth: 0,
    status: 'completed',
    reason: 'Done',
    createdAt: 1000,
    updatedAt: 2000,
  });
  const expectedSha = createHash('sha256').update(histRaw, 'utf8').digest('hex');
  store2.db
    .prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)')
    .run(histId, entA, 'hist-drift-key-1', entB, null, 'cancelled', histRaw);
  const mailRepaired = new WorkspaceMail(store2);
  assert.equal(mailRepaired.get(histId).status, 'completed');
  const afterRow = store2.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(histId) as {
    status: string;
    data: string;
  };
  assert.equal(afterRow.status, 'completed', '114-P1-02: SQL status column must be restored from legacy JSON');
  assert.equal(afterRow.data, histRaw, '114-P1-02: raw historical workspace_work.data bytes must remain unchanged');
  assert.equal(
    createHash('sha256').update(afterRow.data, 'utf8').digest('hex'),
    expectedSha,
    '114-P1-02: workSha256 for intentional_message_deletions must remain identical',
  );
});

test('SEQ114-3B: src/task-disposition.ts compressed >60% (<800 lines) and manager-turn-engine removes dead dispatcher_meta', () => {
  const tdSrc = fs.readFileSync(path.resolve('src', 'task-disposition.ts'), 'utf8');
  const tdLines = tdSrc.split(/\r?\n/).length;
  assert.ok(tdLines < 800, `Expected src/task-disposition.ts < 800 lines (>60% reduction from 2028), got ${tdLines}`);

  const teSrc = fs.readFileSync(path.resolve('src', 'manager-turn-engine.ts'), 'utf8');
  assert.equal(teSrc.includes('dispatcher_meta'), false, 'manager-turn-engine.ts must not retain dead dispatcher_meta snapshot table');
});

test('SEQ114-3C (incl. 114-P1-01, 114-P2-01, 114-P2-02): zero storage_refs_* triggers, exact revision bumps, and crash-safe O_EXCL + legacy-SQLite archive lock recovery', (t) => {
  // 1. Source invariant: no os.tmpdir() temp-SQLite lock creation or PRAGMA locking_mode=EXCLUSIVE
  const nasSrc = fs.readFileSync(path.resolve('src', 'native-archive-storage.ts'), 'utf8');
  assert.equal(nasSrc.includes('node:os'), false, 'native-archive-storage.ts must not import node:os');
  assert.equal(nasSrc.includes('locking_mode=EXCLUSIVE'), false, 'native-archive-storage.ts must not hold SQLite locking_mode=EXCLUSIVE');
  assert.equal(nasSrc.includes('buildInitializedArchiveLockBytes'), false, 'native-archive-storage.ts must not create temp SQLite lock DBs');

  const dir = mkTemp('cohavero-seq114-3c-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });

  // 2. Store installs 0 storage_refs_* triggers and bumps explicit counter on attachment write
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store = new Store(dbPath);
  t.after(() => store.close());
  const trigs = (
    store.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'storage_refs_%'").get() as any
  ).n;
  assert.equal(trigs, 0, 'Store must have 0 legacy storage_refs_* json_tree triggers');
  const rev0 = storageReferenceRevision(store.db);
  assert.equal(rev0.version, 2);
  const sampleFile = path.join(dir, 'a.txt');
  fs.writeFileSync(sampleFile, 'hello 3c', 'utf8');
  store.addAttachment({
    id: randomUUID(),
    name: 'a.txt',
    mime: 'text/plain',
    size: 8,
    sha256: '0'.repeat(64),
    path: sampleFile,
    createdAt: new Date().toISOString(),
  });
  const rev1 = storageReferenceRevision(store.db);
  assert.ok(rev1.revision > rev0.revision, 'addAttachment must bump storage_reference_revision explicitly');
  bumpStorageReferenceRevision(store.db);
  assert.equal(storageReferenceRevision(store.db).revision, rev1.revision + 1);

  // 114-P2-02: HistoryRepository.artifact bumps revision ONLY on 'inserted', NEVER on 'unchanged'
  const repo = new HistoryRepository(store.db);
  const artRef = {namespace: 'test:ns', id: 'art-p202-1'};
  const revBeforeArt = storageReferenceRevision(store.db).revision;
  assert.equal(repo.artifact(artRef, 'source_snapshot', {hello: 'world'}), 'inserted');
  const revAfterInsert = storageReferenceRevision(store.db).revision;
  assert.equal(revAfterInsert, revBeforeArt + 1, '114-P2-02: new artifact must increment revision by 1');
  assert.equal(repo.artifact(artRef, 'source_snapshot', {hello: 'world'}), 'unchanged');
  assert.equal(storageReferenceRevision(store.db).revision, revAfterInsert, '114-P2-02: unchanged artifact repeat must NOT increment revision');

  // Injecting legacy trigger & calling installStorageReferenceRevision drops it cleanly
  store.db.exec('CREATE TRIGGER storage_refs_events_insert AFTER INSERT ON events BEGIN SELECT 1; END');
  const mig = installStorageReferenceRevision(store.db);
  assert.equal(mig.droppedTriggers, 1);

  // 3. Atomic O_EXCL archive lock: normal append, live busy, foreign refuse, AND automatic dead-holder recovery (114->114 & 113->114)
  installNativeArchives(store.db);
  const arcFile = path.join(dir, 'test-archive.jsonl');
  const ref0 = appendNativeArchive(arcFile, 'arc-3c-1', 0, Buffer.from('line01\n', 'utf8'));
  assert.equal(ref0.archiveBytes, 7);
  assert.equal(fs.existsSync(arcFile + '.append-lock'), false, 'lock file must be removed after append');

  const reg = registerNativeArchive(store.db, {
    archiveId: 'arc-3c-1',
    sourceId: 'src-3c-1',
    generation: 'gen-1',
    engine: 'codex',
    profile: '.codex',
    sessionId: 'sess-1',
    file: path.resolve(arcFile),
    confirmedBytes: 7,
    sealed: false,
    sha256: null,
    fileIdentity: nativeArchiveIdentity(arcFile),
  });

  // Live holder rejects concurrent lock & reclaim
  withNativeArchiveLock(arcFile, () => {
    assert.equal(fs.existsSync(arcFile + '.append-lock'), true);
    assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'busy');
    assert.throws(() => withNativeArchiveLock(arcFile, () => {}), /busy/i);
    assert.throws(() => reclaimStaleArchiveLock(arcFile), (err: any) => err?.status === 409 && err?.code === 'EBUSY');
  });
  assert.equal(fs.existsSync(arcFile + '.append-lock'), false);

  // Foreign 0-byte, plain text, and foreign SQLite DB fail closed with 0 bytes modified
  fs.writeFileSync(arcFile + '.append-lock', '');
  assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'foreign');
  assert.throws(() => withNativeArchiveLock(arcFile, () => {}), /foreign|legacy/i);
  assert.throws(() => reclaimStaleArchiveLock(arcFile), /foreign|legacy/i);
  fs.unlinkSync(arcFile + '.append-lock');

  fs.writeFileSync(arcFile + '.append-lock', 'foreign-content', 'utf8');
  assert.throws(() => reclaimStaleArchiveLock(arcFile), /foreign|legacy/i);
  assert.equal(fs.readFileSync(arcFile + '.append-lock', 'utf8'), 'foreign-content');
  fs.unlinkSync(arcFile + '.append-lock');

  const foreignSqlite = new DatabaseSync(arcFile + '.append-lock');
  foreignSqlite.exec("CREATE TABLE user_data(x TEXT); INSERT INTO user_data VALUES('keep');");
  foreignSqlite.close();
  assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'foreign');
  assert.throws(() => withNativeArchiveLock(arcFile, () => {}), /foreign|legacy/i);
  assert.throws(() => reclaimStaleArchiveLock(arcFile), /foreign|legacy/i);
  fs.unlinkSync(arcFile + '.append-lock');

  // 114-P1-01 (114 -> 114 crash recovery) + 114-P2-01 (prepareNativeArchiveAppend bumps revision once):
  // Simulate crashed SEQ 114 writer leaving a dead-PID JSON lock while archive is still 7 bytes
  fs.writeFileSync(
    arcFile + '.append-lock',
    JSON.stringify({
      version: 1,
      role: 'cohavero-native-archive-lock-v1',
      target: path.resolve(arcFile),
      pid: 999_999_991,
      token: 'stale-tok-114',
      acquiredAt: new Date().toISOString(),
    }),
    'utf8',
  );
  assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'owned');
  const revBeforePrep = storageReferenceRevision(store.db).revision;
  const payload1 = Buffer.from('line02\n', 'utf8');
  const prep1 = prepareNativeArchiveAppend(store.db, reg, {seq: 1}, payload1);
  const revAfterPrep1 = storageReferenceRevision(store.db).revision;
  assert.equal(revAfterPrep1, revBeforePrep + 1, '114-P2-01: prepareNativeArchiveAppend setting ref_json must increment revision');
  assert.equal(fs.statSync(arcFile).size, 14, '114-P1-01: normal retry after 114 writer crash must reclaim stale JSON lock and append 7->14 bytes');
  assert.equal(fs.existsSync(arcFile + '.append-lock'), false);

  // Second retry of the exact same intent must succeed idempotently (no duplicate bytes, no spurious revision bump)
  const prep1Retry = prepareNativeArchiveAppend(store.db, reg, {seq: 1}, payload1);
  assert.equal(prep1Retry.operationId, prep1.operationId);
  assert.equal(fs.statSync(arcFile).size, 14);
  assert.equal(storageReferenceRevision(store.db).revision, revAfterPrep1, '114-P2-01: idempotent prepare retry must not spuriously bump revision');
  store.transaction(() => commitNativeArchiveAppend(store.db, prep1));

  // 114-P1-01 (113 -> 114 rolling upgrade crash recovery):
  // Create a genuine legacy SEQ 113 SQLite lock file on disk
  const makeLegacy113Lock = (lockPath: string, target: string) => {
    const ldb = new DatabaseSync(lockPath);
    ldb.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA application_id=1128808780;');
    ldb.exec('CREATE TABLE cohavero_archive_lock_v1(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT;');
    ldb.prepare('INSERT INTO cohavero_archive_lock_v1 VALUES(1,?,?,?,?)').run(
      'cohavero-native-archive-lock-v1',
      path.resolve(target),
      999_999_992,
      new Date().toISOString(),
    );
    return ldb;
  };
  // While a live SEQ 113 holder holds BEGIN EXCLUSIVE, SEQ 114 MUST report 'busy' and reject 409 EBUSY
  const live113 = makeLegacy113Lock(arcFile + '.append-lock', arcFile);
  live113.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
  assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'busy');
  assert.throws(() => withNativeArchiveLock(arcFile, () => {}), /busy/i);
  assert.throws(() => reclaimStaleArchiveLock(arcFile), (err: any) => err?.status === 409 && err?.code === 'EBUSY');
  live113.exec('ROLLBACK');
  live113.close();

  // After SEQ 113 writer crashes (DB closed/lock released, file remains on disk):
  // inspectArchiveLockHeader returns 'owned', and normal prepareNativeArchiveAppend recovers automatically!
  assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'owned');
  const reg2 = {...reg, confirmedBytes: 14, revision: 1};
  const payload2 = Buffer.from('line03\n', 'utf8');
  const prep2 = prepareNativeArchiveAppend(store.db, reg2, {seq: 2}, payload2);
  assert.equal(fs.statSync(arcFile).size, 21, '114-P1-01: normal retry after 113 writer crash must reclaim legacy SQLite lock and append 14->21 bytes');
  assert.equal(fs.existsSync(arcFile + '.append-lock'), false);
  const prep2Retry = prepareNativeArchiveAppend(store.db, reg2, {seq: 2}, payload2);
  assert.equal(prep2Retry.operationId, prep2.operationId);
  assert.equal(fs.statSync(arcFile).size, 21);
  store.transaction(() => commitNativeArchiveAppend(store.db, prep2));

  // Explicit reclaimStaleArchiveLock also still works on orphaned legacy SEQ 113 SQLite lock
  const orphan113 = makeLegacy113Lock(arcFile + '.append-lock', arcFile);
  orphan113.close();
  assert.deepEqual(reclaimStaleArchiveLock(arcFile), {hadLockFile: true, reclaimed: true});
  assert.equal(fs.existsSync(arcFile + '.append-lock'), false);
});

test('SEQ114-3D (113-P2-01): chatMessageState confirms closing role=system task inputs outside window and taskResultCompanions links final answer', (t) => {
  const dir = mkTemp('cohavero-seq114-p201-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const dbPath = path.join(dir, 'workspace.sqlite');
  const cfg: any = {runtime: dir, databasePath: dbPath, userRoot: dir, projects: dir};
  const store = new Store(dbPath);
  t.after(() => store.close());
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const unread = new UnreadTracker(store, mail);

  const chat = store.create({
    id: randomUUID(), title: 'LongChat', project: 'proj-p2', entity: 'Alpha', entityId: randomUUID(),
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'completed',
  });
  const otherChat = store.create({
    id: randomUUID(), title: 'OtherChat', project: 'proj-p2', entity: 'Beta', entityId: randomUUID(),
    cwd: dir, engine: 'codex', profile: '.codex', model: 'gpt-5.4', effort: 'medium', status: 'idle',
  });

  const task = tasks.create(chat.id, 'owner-task-p201-1', 'Long Task', 'Do multi-step work');
  const closingStepId = 'task-step-' + randomUUID().replaceAll('-', '').slice(0, 24);
  const closingTurnId = 'turn-closing-sys-1';
  store.enqueue(chat.id, closingStepId, 'Finish final step', [], {
    role: 'system',
    sender: 'AgentWorkspace · task',
    deliveryMode: 'after_step',
    taskId: task.id,
  });
  store.patchMessage(closingStepId, {
    status: 'completed',
    nativeTurnId: closingTurnId,
    taskDispatch: {
      version: 1,
      taskId: task.id,
      id: closingStepId,
      decisionKey: 'dk-1',
      kind: 'immediate',
      ownerInputId: 'owner-orig-1',
      authRevision: 1,
      sourceInputId: 'owner-orig-1',
      sourceTurnId: 'turn-0',
      state: 'settled',
      counted: true,
    },
  });

  // Final assistant answer for that closing service turn
  const finalMsg = store.reply(chat.id, 'final-ans-p201-1', 'Final task answer completed.', 'completed', {
    authorKind: 'primary',
    taskId: task.id,
    nativeTurnId: closingTurnId,
  });

  // Complete task bound to the closing service input
  task.messageId = closingStepId;
  task.status = 'completed';
  task.result = 'Summary: all steps completed.';
  task.report = {
    status: 'completed',
    summary: task.result,
    nextStep: '',
    attachments: [],
    messageId: closingStepId,
    turnId: closingTurnId,
  };
  mail.save(task);
  const savedTask = mail.get(task.id);

  // Also insert negative-control messages (newer chat activity that pushes closingStepId
  // outside the loaded window, plus invalid role/purpose rows that MUST NOT be returned by chatMessageState):
  const colleagueWorkMsgId = 'sys-colleague-work-1';
  store.enqueue(chat.id, colleagueWorkMsgId, 'Incoming work', [], {
    role: 'system',
    sender: 'AgentWorkspace',
  });
  store.patchMessage(colleagueWorkMsgId, {
    status: 'completed',
    nativeTurnId: 'turn-colleague',
    purpose: 'workspace_work',
    workId: randomUUID(),
    createdAt: new Date(savedTask.updatedAt + 1000).toISOString(),
  });

  const plainSysId = 'sys-plain-notice-1';
  store.enqueue(chat.id, plainSysId, 'Plain system notice', [], {role: 'system', sender: 'System'});
  store.patchMessage(plainSysId, {
    status: 'completed',
    nativeTurnId: 'turn-plain',
    createdAt: new Date(savedTask.updatedAt + 2000).toISOString(),
  });

  // Sync unread durable receipts for BOTH final message and completed owner task
  unread.syncMessageAttention(store.message(finalMsg.id), store.get(chat.id));
  unread.syncWorkResultReceipt(savedTask);

  // 1. chatMessageState returns confirmed state for the closing role='system' task input
  const stateResp = chatMessageState(cfg, chat.id, closingStepId, store.db);
  assert.deepEqual(stateResp.message ? {...stateResp.message} : null, {
    id: closingStepId,
    status: 'completed',
    nativeTurnId: closingTurnId,
  });

  // 2. Negative controls: cross-chat, assistant, incoming colleague work, plain system notice -> null
  assert.equal(chatMessageState(cfg, otherChat.id, closingStepId, store.db).message, null);
  assert.equal(chatMessageState(cfg, chat.id, finalMsg.id, store.db).message, null);
  assert.equal(chatMessageState(cfg, chat.id, colleagueWorkMsgId, store.db).message, null);
  assert.equal(chatMessageState(cfg, chat.id, plainSysId, store.db).message, null);

  // 3. End-to-end UI companion linking when closingStepId fell OUTSIDE the loaded 120-message window!
  const visibleMessages = [store.message(finalMsg.id)!]; // closingStepId intentionally omitted!
  const items = unread.attention();
  const missing = missingTaskResultInputs(items as any, chat.id, [savedTask], visibleMessages);
  assert.equal(missing.length, 1);
  assert.equal(missing[0]?.id, closingStepId);

  const checked = checkedTaskInputState(stateResp, closingStepId);
  assert.ok(checked, 'checkedTaskInputState must accept confirmed closing service input');

  const links = taskResultCompanions(items as any, chat.id, {
    tasks: [savedTask],
    messages: visibleMessages,
    inputStates: {chat: chat.id, states: {[closingStepId]: checked!}},
  });
  const linkedForFinal = links.get(finalMsg.id) || [];
  assert.equal(linkedForFinal.length, 1, 'taskResultCompanions must link work:* notice to final answer via /message-state');
  assert.equal(linkedForFinal[0]?.topic, 'work:' + savedTask.id);
});

test('SEQ114-V2 (114-P1-01): real 2-process writer crash recovers automatically on retry for BOTH 114->114 JSON lock and 113->114 legacy SQLite lock', async (t) => {
  const dir = mkTemp('cohavero-seq114-p101-mp-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
  });
  const dbPath = path.join(dir, 'workspace.sqlite');
  const store = new Store(dbPath);
  t.after(() => store.close());
  installNativeArchives(store.db);

  const runCrashScenario = async (mode: '114-json' | '113-sqlite') => {
    const arcFile = path.join(dir, `arc-${mode}.jsonl`);
    const initRef = appendNativeArchive(arcFile, `id-${mode}`, 0, Buffer.from('init01\n', 'utf8'));
    assert.equal(initRef.archiveBytes, 7);
    const reg = registerNativeArchive(store.db, {
      archiveId: `id-${mode}`,
      sourceId: `src-${mode}`,
      generation: 'g1',
      engine: 'codex',
      profile: '.codex',
      sessionId: `sess-${mode}`,
      file: path.resolve(arcFile),
      confirmedBytes: 7,
      sealed: false,
      sha256: null,
      fileIdentity: nativeArchiveIdentity(arcFile),
    });

    const childCode =
      mode === '114-json'
        ? `
          import {withNativeArchiveLock} from ${JSON.stringify('file:///' + path.resolve('src', 'native-archive-storage.ts').replaceAll('\\', '/'))};
          const file = process.argv[2];
          withNativeArchiveLock(file, () => {
            process.stdout.write('LOCKED\\n');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
          });
        `
        : `
          import path from 'node:path';
          import {DatabaseSync} from 'node:sqlite';
          const file = path.resolve(process.argv[2]);
          const db = new DatabaseSync(file + '.append-lock');
          db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA application_id=1128808780;');
          db.exec('CREATE TABLE cohavero_archive_lock_v1(id INTEGER PRIMARY KEY CHECK(id=1), role TEXT NOT NULL, target_path TEXT NOT NULL, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT;');
          db.prepare('INSERT INTO cohavero_archive_lock_v1 VALUES(1,?,?,?,?)').run('cohavero-native-archive-lock-v1', file, process.pid, new Date().toISOString());
          db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
          process.stdout.write('LOCKED\\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
        `;
    const childScript = path.join(dir, `holder-${mode}.mts`);
    fs.writeFileSync(childScript, childCode, 'utf8');

    const child = spawn(process.execPath, ['--import', 'tsx', childScript, arcFile], {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { try { child.kill(); } catch {} });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    try {
      await new Promise<void>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`holder ${mode} timeout: ${stderr}`)), 10000);
        child.stdout.on('data', (d) => {
          out += String(d);
          if (out.includes('LOCKED')) { clearTimeout(timer); resolve(); }
        });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`holder ${mode} exited early (${code}): ${stderr}`)); });
      });

      const payload = Buffer.from('next02\n', 'utf8');
      // 1. While live holder runs, normal prepareNativeArchiveAppend MUST fail 409 EBUSY
      assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'busy');
      assert.throws(
        () => prepareNativeArchiveAppend(store.db, reg, {batch: 1}, payload),
        (err: any) => err?.status === 409 && err?.code === 'EBUSY',
      );
      assert.equal(fs.statSync(arcFile).size, 7);

      // 2. Crash the writer abruptly (lock file stays orphaned on disk)
      child.kill();
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    } finally {
      try { child.kill(); } catch {}
    }

    const payload = Buffer.from('next02\n', 'utf8');
    // 3. After crash: header is 'owned', TWO sequential retries of prepareNativeArchiveAppend succeed cleanly with 7->14 bytes ONCE
    assert.equal(fs.existsSync(arcFile + '.append-lock'), true, `${mode}: orphaned lock file should exist after abrupt kill`);
    assert.equal(inspectArchiveLockHeader(arcFile + '.append-lock', arcFile), 'owned');
    const first = prepareNativeArchiveAppend(store.db, reg, {batch: 1}, payload);
    assert.equal(fs.statSync(arcFile).size, 14);
    assert.equal(fs.existsSync(arcFile + '.append-lock'), false);

    const second = prepareNativeArchiveAppend(store.db, reg, {batch: 1}, payload);
    assert.equal(second.operationId, first.operationId);
    assert.equal(fs.statSync(arcFile).size, 14);

    store.transaction(() => commitNativeArchiveAppend(store.db, first));
    const third = prepareNativeArchiveAppend(store.db, reg, {batch: 1}, payload);
    assert.equal(third.alreadyCommitted, true);
    assert.equal(fs.statSync(arcFile).size, 14);
    const rangeCount = (
      store.db.prepare('SELECT count(*) AS n FROM history_native_archive_ranges WHERE archive_id=?').get(`id-${mode}`) as any
    ).n;
    assert.equal(rangeCount, 1);
  };

  await runCrashScenario('114-json');
  await runCrashScenario('113-sqlite');
});
