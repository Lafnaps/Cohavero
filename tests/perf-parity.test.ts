import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {conversationHistoryView} from '../src/harness-workflow/conversation-history-view.ts';
import {createArchiveCompat} from '../src/harness-workflow/archive-compat.ts';
import {readWorkUsage, readWorkUsageBatch, readActiveWorksForConversation, readBlockingIncomingWorks} from '../src/workflow/workspace-mail-reads.ts';
import {laneResumeBlocker} from '../src/incoming-admission.ts';
import {readProgressRows} from '../src/chat-progress.ts';
import {entities} from '../src/catalog.ts';
import {installSharedHistoryContent} from '../src/harness-history/shared-content.ts';
import {installArchiveRevisions} from '../src/history-revision.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {failure} from '../src/http.ts';
import {ReadOnlyDbManager} from '../src/read-only-db.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {chatContext, chatMessageState} from '../src/chat-context.ts';

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';

function canonicalFixture(t: any, separateSearch = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-parity-'));
  const wsPath = path.join(dir, 'workspace.sqlite');
  const searchPath = separateSearch ? path.join(dir, 'search-index.sqlite') : '';
  const store = new Store(wsPath, {namespace: 'workspace:private'});
  store.db.exec(
    fs.readFileSync(new URL('../src/harness-history/delta-schema.sql', import.meta.url), 'utf8'),
  );
  const repo = new HistoryRepository(store.db);
  repo.project({
    projectId: PROJECT_A,
    name: 'ProjectA',
    description: '',
    manifestRevision: '1',
    manifestSource: 'fixture',
    manifestSourceHash: null,
  });
  const chat = store.create({
    engine: 'codex',
    profile: 'private-test',
    cwd: dir,
    project: PROJECT_A,
    entity: 'Alpha',
    nativeId: 'native-session-1',
  });
  installSharedHistoryContent(store.db);
  store.db.exec(
    'CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY,engine TEXT,profile TEXT,session_id TEXT,project_id TEXT,data TEXT)',
  );
  store.db
    .prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)')
    .run(
      'src-1',
      'codex',
      'private-test',
      'native-session-1',
      PROJECT_A,
      JSON.stringify({hostId: os.hostname(), identity: {namespace: 'native:private-test'}}),
    );
  repo.conversation({
    ref: {namespace: 'native:private-test', id: 'native-session-1'},
    projectId: PROJECT_A,
    entityId: null,
    title: 'Saved native conversation',
  });
  const mail = new WorkspaceMail(store);
  const insights = new WorkspaceInsights(store, mail, searchPath);
  t.after(() => {
    try {
      if (separateSearch && insights.searchDb !== store.db) insights.searchDb.close();
    } catch {}
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return {dir, store, mail, insights, chat, repo};
}

function putNativeMsg(
  repo: HistoryRepository,
  id: string,
  position: number,
  opts: {
    kind?: 'user' | 'assistant' | 'system' | 'tool' | 'progress';
    phase?: string;
    text?: string;
    version?: number;
    createdAt?: string;
    extraBlocks?: any[];
  } = {},
) {
  const ref = {namespace: 'native:private-test', id};
  const version = opts.version ?? 1;
  const createdAt = opts.createdAt ?? new Date(Date.UTC(2026, 10, 11, 0, 0, position)).toISOString();
  repo.putMessage(
    {
      ref,
      conversation: {namespace: ref.namespace, id: 'native-session-1'},
      position,
      kind: opts.kind ?? 'assistant',
      authorId: null,
      sourceCreatedAt: createdAt,
      receivedAt: createdAt,
    },
    {
      ref: {...ref, version},
      blocks: [
        {type: 'text', text: opts.text ?? 'native ' + id},
        ...(opts.phase !== undefined ? [{type: 'native_source', phase: opts.phase}] : []),
        ...(opts.extraBlocks ?? []),
      ],
      completeness: 'complete',
      editedAt: version > 1 ? '2026-11-12T00:00:00Z' : null,
    },
  );
  return {...ref, version};
}

test('Stage 0 P1-1: conversationHistoryView preserves exact version visibility, equal timestamps, tombstones, files, web/native links and cursors', (t) => {
  const f = canonicalFixture(t);
  const tsEqual = '2026-11-11T00:05:00.000Z';

  // Operational messages with equal timestamps
  f.store.reply(f.chat.id, 'op-a', 'alpha final');
  f.store.patchMessage('op-a', {createdAt: tsEqual, taskId: 'task-42'});
  f.store.reply(f.chat.id, 'op-b', 'beta final');
  f.store.patchMessage('op-b', {createdAt: tsEqual});
  f.store.reply(f.chat.id, 'op-commentary', 'step note', 'commentary');
  f.store.patchMessage('op-commentary', {createdAt: '2026-11-11T00:04:00.000Z', phase: 'commentary'} as any);

  // Operational message with attachment
  f.store.addAttachment({
    id: 'att-1',
    name: 'report.txt',
    path: path.join(f.dir, 'report.txt'),
    mime: 'text/plain',
    size: 12,
    sha256: 'a'.repeat(64),
    createdAt: tsEqual,
  });
  f.store.reply(f.chat.id, 'op-file', 'with file');
  f.store.patchMessage('op-file', {createdAt: '2026-11-11T00:03:00.000Z', attachments: ['att-1']});

  // Orphaned message_journal row whose exact history_version is missing from history_message_versions
  f.store.reply(f.chat.id, 'op-orphan', 'should vanish');
  f.store.patchMessage('op-orphan', {createdAt: '2026-11-11T00:06:00.000Z'});
  f.store.db.exec('PRAGMA foreign_keys=OFF');
  f.store.db.prepare('UPDATE message_journal SET history_version=999 WHERE id=?').run('op-orphan');
  f.store.db.exec('PRAGMA foreign_keys=ON');

  // Native messages: regular final, commentary, tombstoned, attachment v1->v2 change, web/native links
  putNativeMsg(f.repo, 'nat-1', 1, {phase: 'final', createdAt: '2026-11-11T00:01:00.000Z'});
  putNativeMsg(f.repo, 'nat-eq', 2, {phase: 'final', createdAt: tsEqual});
  putNativeMsg(f.repo, 'nat-comm', 3, {phase: 'commentary', createdAt: '2026-11-11T00:02:00.000Z'});
  putNativeMsg(f.repo, 'nat-tomb', 4, {phase: 'final', createdAt: '2026-11-11T00:02:30.000Z'});
  f.store.db
    .prepare(
      `INSERT INTO history_tombstones(migration_id,table_name,row_key_json,object_namespace,object_id,deleted_revision,source_fingerprint,previous_row_sha256,active)
       VALUES(?,?,?,?,?,?,?,?,1)`,
    )
    .run('mig-1', 'history_messages', JSON.stringify(['native:private-test', 'nat-tomb']), 'native:private-test', 'nat-tomb', 1, 'fp', '0'.repeat(64));

  // Native file message: v1 has attachment, v2 removes it; another message adds attachment on v2
  const artRef = {namespace: 'native:private-test', id: 'art-1'};
  f.repo.artifact(artRef, 'attachment', {name: 'nat.md', mime: 'text/markdown', size: 5});
  putNativeMsg(f.repo, 'nat-file-removed', 5, {
    phase: 'final',
    createdAt: '2026-11-11T00:01:10.000Z',
    version: 1,
    extraBlocks: [{type: 'attachment', artifact: artRef}],
  });
  putNativeMsg(f.repo, 'nat-file-removed', 5, {
    phase: 'final',
    createdAt: '2026-11-11T00:01:10.000Z',
    version: 2,
    extraBlocks: [],
  });
  putNativeMsg(f.repo, 'nat-file-added', 6, {
    phase: 'final',
    createdAt: '2026-11-11T00:01:20.000Z',
    version: 1,
  });
  putNativeMsg(f.repo, 'nat-file-added', 6, {
    phase: 'final',
    createdAt: '2026-11-11T00:01:20.000Z',
    version: 2,
    extraBlocks: [{type: 'attachment', artifact: artRef}],
  });

  // Web/native deduplication via history_web_native_links
  // Create a v2 on op-b so v1 is a valid older version in history_message_versions (FK satisfied) while message_journal points to v2
  f.store.patchMessage('op-b', {text: 'beta final v2'});
  const opBJournal = f.store.db
    .prepare('SELECT history_namespace, history_id, history_version FROM message_journal WHERE id=?')
    .get('op-b') as any;
  assert.ok(opBJournal.history_version >= 2);
  const oldVer = opBJournal.history_version - 1;
  const natLinkedExact = putNativeMsg(f.repo, 'nat-linked-exact', 7, {
    phase: 'final',
    createdAt: '2026-11-11T00:05:10.000Z',
  });
  const natLinkedReceipt = putNativeMsg(f.repo, 'nat-linked-receipt', 8, {
    phase: 'final',
    createdAt: '2026-11-11T00:05:20.000Z',
  });
  const natLinkedMismatch = putNativeMsg(f.repo, 'nat-linked-mismatch', 9, {
    phase: 'final',
    createdAt: '2026-11-11T00:05:30.000Z',
  });
  f.store.db
    .prepare(
      'INSERT INTO history_web_native_links(web_namespace,web_id,web_version,native_namespace,native_id,native_version,evidence_json) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      opBJournal.history_namespace,
      opBJournal.history_id,
      opBJournal.history_version,
      natLinkedExact.namespace,
      natLinkedExact.id,
      natLinkedExact.version,
      JSON.stringify({kind: 'exact-link'}),
    );
  f.store.db
    .prepare(
      'INSERT INTO history_web_native_links(web_namespace,web_id,web_version,native_namespace,native_id,native_version,evidence_json) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      opBJournal.history_namespace,
      opBJournal.history_id,
      oldVer,
      natLinkedReceipt.namespace,
      natLinkedReceipt.id,
      natLinkedReceipt.version,
      JSON.stringify({kind: 'provider-user-message-receipt-v1'}),
    );
  f.store.db
    .prepare(
      'INSERT INTO history_web_native_links(web_namespace,web_id,web_version,native_namespace,native_id,native_version,evidence_json) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      opBJournal.history_namespace,
      opBJournal.history_id,
      oldVer,
      natLinkedMismatch.namespace,
      natLinkedMismatch.id,
      natLinkedMismatch.version,
      JSON.stringify({kind: 'other-link'}),
    );

  // Full messages view vs paginated (limit=2)
  const fullMsgs = conversationHistoryView(f.store, f.chat.id, {view: 'messages', limit: 100});
  const fullIds = fullMsgs.items.map((x: any) => x.canonicalRef?.id || x.id);
  assert.ok(!fullIds.includes('op-orphan'), 'orphan version must be excluded');
  assert.ok(!fullIds.includes('nat-tomb'), 'tombstoned native must be excluded');
  assert.ok(!fullIds.includes('nat-linked-exact'), 'exact web/native link must be deduplicated');
  assert.ok(!fullIds.includes('nat-linked-receipt'), 'provider receipt web/native link must be deduplicated');
  assert.ok(fullIds.includes('nat-linked-mismatch'), 'version-mismatched non-receipt link stays visible');

  // Walk all pages with limit=2 and insert a late message after page 1
  const paged: any[] = [];
  let cursor = '';
  let pageNo = 0;
  do {
    const p = conversationHistoryView(f.store, f.chat.id, {view: 'messages', limit: 2, cursor});
    if (pageNo === 0) {
      f.store.reply(f.chat.id, 'op-late', 'arrived after page 1');
      f.store.patchMessage('op-late', {createdAt: '2026-11-11T00:00:30.000Z'});
    }
    paged.unshift(...p.items);
    pageNo++;
    if (!p.hasMore) break;
    cursor = p.nextCursor!;
  } while (pageNo < 20);
  assert.deepEqual(
    paged.map((x: any) => x.id),
    fullMsgs.items.map((x: any) => x.id),
    'paginated messages must match full unpaginated order and exclude late arrivals',
  );

  // Results view excludes commentary
  const resView = conversationHistoryView(f.store, f.chat.id, {view: 'results', limit: 100});
  const resIds = resView.items.map((x: any) => x.canonicalRef?.id || x.id);
  assert.ok(!resIds.includes('op-commentary'));
  assert.ok(!resIds.includes('nat-comm'));
  assert.ok(resIds.includes('nat-1'));
  assert.ok(resIds.includes('op-a'));

  // Files view reflects exact current version blocks
  const filesView = conversationHistoryView(f.store, f.chat.id, {view: 'files', limit: 100});
  const fileNames = filesView.items.map((x: any) => x.name).sort();
  assert.deepEqual(fileNames, ['nat.md', 'report.txt']);
  assert.equal(filesView.items.filter((x: any) => x.name === 'nat.md').length, 1);

  // Task filter restricts strictly to task-42
  const taskView = conversationHistoryView(f.store, f.chat.id, {view: 'messages', task: 'task-42', limit: 50});
  assert.deepEqual(taskView.items.map((x: any) => x.id), ['op-a']);
});

test('Stage 0 P1-1 & P1-4: attentionSummary distinguishes swapped unread topics with equal aggregate sums and inactive topic deletion', (t) => {
  const f = canonicalFixture(t);
  const insertNotice = (topic: string, readSeq: number, holdSeq: number, chat = f.chat.id) => {
    f.store.db
      .prepare('INSERT INTO ux_attention(topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,?)')
      .run(topic, 'fp-' + topic, JSON.stringify({kind: 'result', chat, messageId: topic}), readSeq, holdSeq);
  };
  insertNotice('t1', 0, 0);
  insertNotice('t2', 0, 0);
  const s1 = (f.store.db.prepare('SELECT seq FROM ux_attention WHERE topic=?').get('t1') as any).seq;
  const s2 = (f.store.db.prepare('SELECT seq FROM ux_attention WHERE topic=?').get('t2') as any).seq;

  // State A: t1 read (read_seq=s1+s2), t2 unread (read_seq=0) -> sum(read_seq) = s1+s2
  f.store.db.prepare('UPDATE ux_attention SET read_seq=? WHERE topic=?').run(s1 + s2, 't1');
  f.store.db.prepare('UPDATE ux_attention SET read_seq=0 WHERE topic=?').run('t2');
  const sumA = f.insights.attentionSummary('');
  assert.deepEqual(sumA.items.filter((i: any) => i.unread).map((i: any) => i.topic), ['t2']);

  // State B: swap! t1 unread (0), t2 read (s1+s2) -> IDENTICAL (max(seq), count, sum(read_seq), sum(hold_seq))
  f.store.db.prepare('UPDATE ux_attention SET read_seq=0 WHERE topic=?').run('t1');
  f.store.db.prepare('UPDATE ux_attention SET read_seq=? WHERE topic=?').run(s1 + s2, 't2');
  const sumB = f.insights.attentionSummary('');
  assert.deepEqual(sumB.items.filter((i: any) => i.unread).map((i: any) => i.topic), ['t1']);
  assert.notDeepEqual(sumA.items, sumB.items);

  // Deleting a read inactive topic changes global counts even when active items are unchanged
  insertNotice('inactive-read', 999, 0, 'other-chat');
  const beforeDel = f.insights.attentionSummary('');
  f.store.db.prepare('DELETE FROM ux_attention WHERE topic=?').run('inactive-read');
  const afterDel = f.insights.attentionSummary('');
  assert.equal((beforeDel.counts as any).total, (afterDel.counts as any).total + 1);
  assert.equal((beforeDel.counts as any).history, (afterDel.counts as any).history + 1);
});

test('Stage 0 P1-2: entities(cfg, selected) matches full entities(cfg) and reflects passport, workdir and sibling charter changes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-catalog-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const projects = path.join(root, 'Projects');
  const workA = path.join(root, 'work-a');
  const workB = path.join(root, 'work-b');
  fs.mkdirSync(workA, {recursive: true});
  fs.mkdirSync(workB, {recursive: true});

  const makeProject = (dirName: string, projectId: string, name: string, workdir: string, extraCharters: string[] = []) => {
    const pDir = path.join(projects, dirName);
    fs.mkdirSync(path.join(pDir, '.cohavero'), {recursive: true});
    fs.mkdirSync(path.join(pDir, 'Entities'), {recursive: true});
    fs.writeFileSync(
      path.join(pDir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId, name, description: '', revision: 1}),
    );
    const charterPath = path.join(pDir, 'Entities', 'SharedName.md');
    fs.writeFileSync(
      charterPath,
      `---\nentity: SharedName\nworkdir: ${workdir}\nengine: codex\n---\n\n**Mandate.** Synthetic test entity\n`,
    );
    for (const extra of extraCharters) {
      fs.writeFileSync(
        path.join(pDir, 'Entities', `${extra}.md`),
        `---\nentity: ${extra}\nworkdir: ${workdir}\nengine: codex\n---\n`,
      );
    }
    return {pDir, charterPath};
  };

  const pA = makeProject('ProjA', PROJECT_A, 'ProjA', workA);
  const pB = makeProject('ProjB', PROJECT_B, 'ProjB', workB, ['Sibling']);
  // Hidden _Private directory must be ignored
  makeProject('_Hidden', '33333333-3333-4333-8333-333333333333', 'Hidden', workA);

  const cfg: any = {projects, runtime: path.join(root, 'runtime')};
  const all = entities(cfg);
  assert.equal(all.length, 3);
  const fullA = all.find((e) => e.project === PROJECT_A && e.entity === 'SharedName')!;
  const fullB = all.find((e) => e.project === PROJECT_B && e.entity === 'SharedName')!;
  assert.deepEqual(entities(cfg, fullA), [fullA]);
  assert.deepEqual(entities(cfg, fullB), [fullB]);

  // Removing workdir flips available without changing charter file
  fs.rmSync(workA, {recursive: true, force: true});
  assert.equal(entities(cfg, fullA)[0].available, false);
  fs.mkdirSync(workA, {recursive: true});
  assert.equal(entities(cfg, fullA)[0].available, true);

  // Changing sibling charters updates resolveLaneKnowledge without modifying SharedName.md
  fs.writeFileSync(
    path.join(pA.pDir, 'Entities', 'ExtraLane.md'),
    `---\nentity: ExtraLane\nworkdir: ${workA}\nengine: codex\n---\n`,
  );
  assert.deepEqual(
    entities(cfg, fullA),
    entities(cfg).filter((e) => e.project === PROJECT_A && e.entity === 'SharedName'),
  );

  // Changing passport projectId makes old selected project mismatch
  fs.writeFileSync(
    path.join(pA.pDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: '99999999-9999-4999-8999-999999999999', name: 'ProjA', description: '', revision: 2}),
  );
  assert.deepEqual(entities(cfg, fullA), []);

  // Underscore project dir must never match even when passed directly
  assert.deepEqual(
    entities(cfg, {
      project: '33333333-3333-4333-8333-333333333333',
      entity: 'SharedName',
      charter: path.join(projects, '_Hidden', 'Entities', 'SharedName.md'),
    }),
    [],
  );
});

test('Stage 0 P1-4: createArchiveCompat.list reflects history_message_heads visibility transitions 2 -> 1 -> 2', (t) => {
  const f = canonicalFixture(t);
  const base = 'catalog:archive-test';
  const archive = 'arch-1';
  const colNs = `${base}:${archive}`;
  const convRef = {namespace: colNs, id: 'aabbccddeeff0011'};
  f.repo.artifact({namespace: base + ':collections', id: archive}, 'source_snapshot', {
    legacyCollection: {
      id: archive,
      title: 'Archive 1',
      original_root: f.dir,
    },
  });
  f.repo.conversation({
    ref: convRef,
    projectId: PROJECT_A,
    entityId: null,
    title: 'Archived Session',
  });
  f.repo.artifact({namespace: convRef.namespace + ':sessions', id: convRef.id}, 'source_snapshot', {
    legacySession: {archive, id: convRef.id},
    metadata: {archive, id: convRef.id, kind: 'main', project: PROJECT_A, title: 'Archived Session'},
  });
  for (const pos of [1, 2]) {
    f.repo.putMessage(
      {
        ref: {namespace: colNs, id: 'm-' + pos},
        conversation: convRef,
        position: pos,
        kind: 'assistant',
        authorId: null,
        sourceCreatedAt: `2026-10-01T00:00:0${pos}.000Z`,
        receivedAt: `2026-10-01T00:00:0${pos}.000Z`,
      },
      {
        ref: {namespace: colNs, id: 'm-' + pos, version: 1},
        blocks: [{type: 'text', text: 'msg ' + pos}],
        completeness: 'complete',
        editedAt: null,
      },
    );
  }
  const compat = createArchiveCompat(f.store.db);
  assert.equal(compat.list(PROJECT_A).sessions[0].messages, 2);

  // Delete only history_message_heads row for m-2
  const savedHead = f.store.db
    .prepare('SELECT * FROM history_message_heads WHERE message_namespace=? AND message_id=?')
    .get(colNs, 'm-2') as any;
  assert.ok(savedHead);
  f.store.db
    .prepare('DELETE FROM history_message_heads WHERE message_namespace=? AND message_id=?')
    .run(colNs, 'm-2');
  assert.equal(compat.list(PROJECT_A).sessions[0].messages, 1);

  // Restore history_message_heads row for m-2
  f.store.db
    .prepare('INSERT INTO history_message_heads(message_namespace,message_id,current_version) VALUES(?,?,?)')
    .run(savedHead.message_namespace, savedHead.message_id, savedHead.current_version);
  assert.equal(compat.list(PROJECT_A).sessions[0].messages, 2);
});

test('Stage 0 P1-5: searchPage preserves d.rowid <= maxRow snapshot stability and separate-DB alias deduplication', (t) => {
  const f = canonicalFixture(t, true);
  // Insert 5 docs with timestamps 10..14
  for (let i = 0; i < 5; i++) {
    f.insights.document(`doc-${i}`, {
      scope: 'chat:' + f.chat.id,
      project: PROJECT_A,
      entity: 'Alpha',
      kind: 'message',
      createdAt: `2026-11-10T00:00:1${i}.000Z`,
      text: `uniquemarker item ${i}`,
    });
  }
  const p1 = f.insights.searchPage('uniquemarker', {limit: '2'});
  assert.deepEqual(p1.items.map((x: any) => x.id), ['doc-4', 'doc-3']);
  assert.equal(p1.hasMore, true);

  // Late insert with EARLIER created_at must NOT appear on page 2 (d.rowid <= maxRow!)
  f.insights.document('doc-late-earlier', {
    scope: 'chat:' + f.chat.id,
    project: PROJECT_A,
    entity: 'Alpha',
    kind: 'message',
    createdAt: '2026-11-10T00:00:01.000Z',
    text: 'uniquemarker late insert with earlier timestamp',
  });
  const p2 = f.insights.searchPage('uniquemarker', {limit: '10', cursor: p1.nextCursor!});
  assert.deepEqual(p2.items.map((x: any) => x.id), ['doc-2', 'doc-1', 'doc-0']);
  assert.ok(!p2.items.some((x: any) => x.id === 'doc-late-earlier'));

  // Cursor scope mismatch must throw 400
  assert.throws(() => f.insights.searchPage('uniquemarker', {limit: '10', project: PROJECT_B, cursor: p1.nextCursor!}), /Cursor/);

  // Separate-DB alias deduplication prefers chat:* over native:*
  f.store.reply(f.chat.id, 'm-dup', 'dupalias text');
  const webJ = f.store.db
    .prepare('SELECT history_namespace, history_id, history_version FROM message_journal WHERE id=?')
    .get('m-dup') as any;
  const webRef = {namespace: webJ.history_namespace, id: webJ.history_id, version: webJ.history_version};
  const natRef = putNativeMsg(f.repo, 'n-dup', 99, {phase: 'final', text: 'dupalias text'});
  f.store.db
    .prepare('INSERT INTO history_logical_messages(logical_id,identity_json) VALUES(?,?)')
    .run('logical-1', JSON.stringify({kind: 'test'}));
  f.store.db
    .prepare(
      'INSERT INTO history_message_aliases(message_namespace,message_id,message_version,logical_id,variant_id,evidence_json) VALUES(?,?,?,?,?,?)',
    )
    .run(webRef.namespace, webRef.id, webRef.version, 'logical-1', 'var-1', '{}');
  f.store.db
    .prepare(
      'INSERT INTO history_message_aliases(message_namespace,message_id,message_version,logical_id,variant_id,evidence_json) VALUES(?,?,?,?,?,?)',
    )
    .run(natRef.namespace, natRef.id, natRef.version, 'logical-1', 'var-1', '{}');
  f.insights.document('dup-native', {
    scope: 'native:private-test',
    project: PROJECT_A,
    entity: 'Alpha',
    kind: 'message',
    createdAt: '2026-11-11T00:00:02.000Z',
    text: 'dupalias text',
    canonicalRef: natRef,
  });
  f.insights.document('dup-web', {
    scope: 'chat:' + f.chat.id,
    project: PROJECT_A,
    entity: 'Alpha',
    kind: 'message',
    createdAt: '2026-11-11T00:00:01.000Z',
    text: 'dupalias text',
    canonicalRef: webRef,
  });
  const deduped = f.insights.searchPage('dupalias', {limit: '10'});
  assert.deepEqual(deduped.items.map((x: any) => x.id), ['dup-web']);
});

test('Stage 0 2A: readWorkUsageBatch preserves multi-root aggregation, strict rolling minute, dispatches and input order', (t) => {
  const f = canonicalFixture(t);
  const now = Date.now();
  const insertWork = (w: any) => {
    f.store.db
      .prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)')
      .run(w.id, w.from, w.key, w.to, w.parent, w.status, JSON.stringify(w));
  };
  const insertAttempt = (id: string, workId: string, root: string) => {
    f.store.db
      .prepare('INSERT INTO workspace_attempts(id,work_id,data) VALUES(?,?,?)')
      .run(id, workId, JSON.stringify({id, workId, root, status: 'completed'}));
  };
  const r1: any = {
    id: 'w-r1', from: 'chat:1', to: 'e1', key: 'k1', parent: null, root: 'w-r1', kind: 'task',
    status: 'running', createdAt: now - 10_000, updatedAt: now,
    stages: [{id: 's1', status: 'completed'}], progressGuard: {repeated: 1, failures: 2},
    taskDisposition: {dispatches: 3},
  };
  const r1ChildOpen: any = {
    id: 'w-r1-c1', from: 'e1', to: 'e2', key: 'k2', parent: 'w-r1', root: 'w-r1', kind: 'task',
    status: 'queued', createdAt: now - 120_000, updatedAt: now,
  };
  const r1ChildDone: any = {
    id: 'w-r1-c2', from: 'e1', to: 'e2', key: 'k3', parent: 'w-r1', root: 'w-r1', kind: 'task',
    status: 'completed', createdAt: now - 5_000, updatedAt: now,
    taskDisposition: {dispatches: 2},
  };
  const r1Reply: any = {
    id: 'w-r1-rep', from: 'e2', to: 'e1', key: 'k4', parent: 'w-r1', root: 'w-r1', kind: 'reply',
    status: 'completed', createdAt: now - 1_000, updatedAt: now,
  };
  const r2: any = {
    id: 'w-r2', from: 'chat:2', to: 'e1', key: 'k5', parent: null, root: 'w-r2', kind: 'task',
    status: 'completed', createdAt: now - 90_000, updatedAt: now,
    stages: [], progressGuard: {repeated: 0, failures: 0},
  };
  for (const w of [r1, r1ChildOpen, r1ChildDone, r1Reply, r2]) insertWork(w);
  insertAttempt('att-1', 'w-r1-c1', 'w-r1');
  insertAttempt('att-2', 'w-r1-c2', 'w-r1');

  const out = readWorkUsageBatch(f.store, [r2, r1, r1ChildDone]);
  assert.deepEqual(out, [
    {depth: 0, openTasks: 0, createdLastMinute: 0, dispatches: 0, stages: 0, repeated: 0, failures: 0},
    {depth: 0, openTasks: 2, createdLastMinute: 2, dispatches: 7, stages: 1, repeated: 1, failures: 2},
    {depth: 0, openTasks: 2, createdLastMinute: 2, dispatches: 7, stages: 0, repeated: 0, failures: 0},
  ]);
});

test('Stage 0 P2-4: readProgressRows enforces exact version join before LIMIT 61 and preserves attachmentCount and cursor', (t) => {
  const f = canonicalFixture(t);
  f.store.addAttachment({
    id: 'p-att-1',
    name: 'p.txt',
    path: path.join(f.dir, 'p.txt'),
    mime: 'text/plain',
    size: 4,
    sha256: 'd'.repeat(64),
    createdAt: '2026-11-11T00:00:00.000Z',
  });
  for (let i = 0; i < 65; i++) {
    const id = 'prog-' + String(i).padStart(3, '0');
    f.store.reply(f.chat.id, id, 'step text ' + i, 'commentary');
    if (i === 64) f.store.patchMessage(id, {attachments: ['p-att-1']});
  }
  // Add an orphaned commentary row after prog-064 whose version is missing
  f.store.reply(f.chat.id, 'prog-orphan', 'ghost step', 'commentary');
  f.store.db.exec('PRAGMA foreign_keys=OFF');
  f.store.db.prepare('UPDATE message_journal SET history_version=999 WHERE id=?').run('prog-orphan');
  f.store.db.exec('PRAGMA foreign_keys=ON');

  const page1 = readProgressRows(f.store.db, f.chat.id, 0);
  assert.equal(page1.length, 61);
  assert.equal(page1[0].id, 'prog-064');
  assert.equal(page1[0].attachmentCount, 1);
  assert.equal(page1[0].text, 'step text 64');
  assert.ok(!page1.some((r: any) => r.id === 'prog-orphan'), 'orphaned version must not consume LIMIT 61 slot');

  const page2 = readProgressRows(f.store.db, f.chat.id, page1[59].position);
  assert.equal(page2.length, 5);
  assert.equal(page2.at(-1).id, 'prog-000');
});

test('Stage 2C P1-3: sendingOrAcceptedMessageIds parity across all roles, rowid order, and orphaned version exclusion', (t) => {
  const f = canonicalFixture(t);
  f.store.enqueue(f.chat.id, 'u-sending-1', 'user sending', []);
  f.store.patchMessage('u-sending-1', {status: 'sending'});
  f.store.reply(f.chat.id, 'a-accepted-2', 'assistant accepted', 'accepted');
  f.store.enqueue(f.chat.id, 's-sending-3', 'system sending', [], {role: 'system'});
  f.store.patchMessage('s-sending-3', {status: 'sending'});
  f.store.enqueue(f.chat.id, 'u-queued-4', 'user queued', []);
  f.store.enqueue(f.chat.id, 'u-done-5', 'user done', []);
  f.store.patchMessage('u-done-5', {status: 'completed'});
  f.store.enqueue(f.chat.id, 'u-orphan-6', 'orphan sending', []);
  f.store.patchMessage('u-orphan-6', {status: 'sending'});
  f.store.db.exec('PRAGMA foreign_keys=OFF');
  f.store.db.prepare('UPDATE message_journal SET history_version=999 WHERE id=?').run('u-orphan-6');
  f.store.db.exec('PRAGMA foreign_keys=ON');

  const expected = f.store
    .messages(f.chat.id)
    .filter((m) => ['sending', 'accepted'].includes(m.status))
    .map((m) => m.id);
  const actual = f.store.sendingOrAcceptedMessageIds(f.chat.id);
  assert.deepEqual(actual, ['u-sending-1', 'a-accepted-2', 's-sending-3']);
  assert.deepEqual(actual, expected);
});

test('Stage 2C P1-3: readActiveWorksForConversation & readBlockingIncomingWorks preserve terminal provenance, blocking parity, and readInputs immutability', (t) => {
  const f = canonicalFixture(t);
  const now = Date.now();
  const insertWork = (w: any) => {
    f.store.db
      .prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)')
      .run(w.id, w.from, w.key, w.to, w.parent, w.status, JSON.stringify(w));
  };
  const wCompleted: any = {
    id: 'w-term-1', from: 'e0', to: 'e1', key: 'k-term', parent: null, root: 'w-term-1',
    kind: 'task', status: 'completed', conversationId: f.chat.id, createdAt: now, updatedAt: now, reason: '',
  };
  const wUncertain: any = {
    id: 'w-unc-1', from: 'e0', to: 'e1', key: 'k-unc', parent: null, root: 'w-unc-1',
    kind: 'task', status: 'uncertain', conversationId: f.chat.id, createdAt: now, updatedAt: now, reason: '',
  };
  const wWaiting: any = {
    id: 'w-wait-1', from: 'e0', to: 'e1', key: 'k-wait', parent: null, root: 'w-wait-1',
    kind: 'task', status: 'waiting_owner', conversationId: f.chat.id, createdAt: now, updatedAt: now, reason: '',
  };
  const wChatWaiting: any = {
    id: 'w-chat-1', origin: 'chat', from: 'owner', to: 'e1', key: 'k-chat', parent: null, root: 'w-chat-1',
    kind: 'task', status: 'waiting_owner', conversationId: f.chat.id, createdAt: now, updatedAt: now, reason: '',
  };
  const wOtherConv: any = {
    id: 'w-other-1', from: 'e0', to: 'e1', key: 'k-other', parent: null, root: 'w-other-1',
    kind: 'task', status: 'uncertain', conversationId: 'other-conv', createdAt: now, updatedAt: now, reason: '',
  };
  for (const w of [wCompleted, wUncertain, wWaiting, wChatWaiting, wOtherConv]) insertWork(w);

  assert.deepEqual(
    readActiveWorksForConversation(f.store, f.chat.id).map((w) => w.id),
    ['w-unc-1', 'w-wait-1', 'w-chat-1'],
  );
  assert.deepEqual(
    readBlockingIncomingWorks(f.store, f.chat.id).map((w) => w.id),
    ['w-unc-1', 'w-wait-1'],
  );

  // Inside readInputs, mutating the returned copy must NOT pollute the cached Map.
  f.store.readInputs.run(() => {
    const first = readActiveWorksForConversation(f.store, f.chat.id);
    assert.deepEqual(first.map((w) => w.id), ['w-unc-1', 'w-wait-1', 'w-chat-1']);
    first.push(wCompleted);
    const second = readActiveWorksForConversation(f.store, f.chat.id);
    assert.deepEqual(second.map((w) => w.id), ['w-unc-1', 'w-wait-1', 'w-chat-1']);
  });

  // Remove uncertain/waiting works so only a pending input referencing terminal w-term-1 remains
  f.store.db.prepare("DELETE FROM workspace_work WHERE id IN ('w-unc-1','w-wait-1','w-chat-1')").run();
  f.store.enqueue(f.chat.id, 'pending-with-term', 'work input', []);
  f.store.patchMessage('pending-with-term', {status: 'sending', workId: 'w-term-1'});
  const pending = f.store.pendingInputMetadata(f.chat.id);
  const works = readActiveWorksForConversation(f.store, f.chat.id);
  for (const m of pending) {
    if (m.workId && !works.some((w) => w.id === m.workId)) {
      const w = f.mail.get(m.workId);
      if (w.conversationId === f.chat.id) works.push(w);
    }
  }
  const blocker = laneResumeBlocker(f.store.get(f.chat.id), pending, works, 'rev-1', {busy: false});
  assert.equal(blocker?.code, 'RESULT_UNKNOWN');
  assert.equal(blocker?.action.workId, 'w-term-1');
});

test('Stage 3A: searchPage uses covering index ux_documents_search_lookup and batches separate-DB alias dedup across collapsing duplicates', (t) => {
  const f = canonicalFixture(t, true);
  // Check EXPLAIN QUERY PLAN uses covering index ux_documents_search_lookup
  const joinExpr = f.insights.externalContentFts ? 'ON d.doc_rowid=ux_search.rowid' : 'ON d.id=ux_search.id';
  const rowCol = f.insights.externalContentFts ? 'd.doc_rowid' : 'd.rowid';
  const plan = f.insights.searchDb
    .prepare(
      `EXPLAIN QUERY PLAN SELECT d.id,d.created_at FROM ux_search JOIN ux_documents d INDEXED BY ux_documents_search_lookup ${joinExpr} WHERE ux_search MATCH ? AND ${rowCol}<=? ORDER BY d.created_at DESC,d.id DESC LIMIT 10`,
    )
    .all('"probe"*', 999999)
    .map((r: any) => String(r.detail));
  assert.ok(
    plan.some((line) => line.includes('COVERING INDEX ux_documents_search_lookup')),
    'Expected COVERING INDEX ux_documents_search_lookup in plan: ' + JSON.stringify(plan),
  );

  // Create 5 distinct logical messages, each with both native + chat copies (10 docs total)
  for (let i = 0; i < 5; i++) {
    const webId = `m-batch-${i}`;
    f.store.reply(f.chat.id, webId, `batchmarker message ${i}`);
    const webJ = f.store.db
      .prepare('SELECT history_namespace, history_id, history_version FROM message_journal WHERE id=?')
      .get(webId) as any;
    const webRef = {namespace: webJ.history_namespace, id: webJ.history_id, version: webJ.history_version};
    const natRef = putNativeMsg(f.repo, `n-batch-${i}`, 200 + i, {phase: 'final', text: `batchmarker message ${i}`});
    const logicalId = `logical-batch-${i}`;
    f.store.db.prepare('INSERT INTO history_logical_messages(logical_id,identity_json) VALUES(?,?)').run(logicalId, '{}');
    f.store.db
      .prepare('INSERT INTO history_message_aliases(message_namespace,message_id,message_version,logical_id,variant_id,evidence_json) VALUES(?,?,?,?,?,?)')
      .run(webRef.namespace, webRef.id, webRef.version, logicalId, 'v1', '{}');
    f.store.db
      .prepare('INSERT INTO history_message_aliases(message_namespace,message_id,message_version,logical_id,variant_id,evidence_json) VALUES(?,?,?,?,?,?)')
      .run(natRef.namespace, natRef.id, natRef.version, logicalId, 'v1', '{}');
    f.insights.document(`b-nat-${i}`, {
      scope: 'native:private-test',
      project: PROJECT_A,
      entity: 'Alpha',
      kind: 'message',
      createdAt: `2026-11-12T00:0${i}:02.000Z`,
      text: `batchmarker message ${i}`,
      canonicalRef: natRef,
    });
    f.insights.document(`b-web-${i}`, {
      scope: 'chat:' + f.chat.id,
      project: PROJECT_A,
      entity: 'Alpha',
      kind: 'message',
      createdAt: `2026-11-12T00:0${i}:01.000Z`,
      text: `batchmarker message ${i}`,
      canonicalRef: webRef,
    });
  }
  const page = f.insights.searchPage('batchmarker', {limit: '3'});
  assert.equal(page.items.length, 3);
  assert.equal(page.hasMore, true);
  assert.deepEqual(
    page.items.map((x: any) => x.id),
    ['b-web-4', 'b-web-3', 'b-web-2'],
  );
});

test('Stage 3B P1-4: paired HTTP revisionJson validates /history-archives (2->1->2 heads) and /insights?view=summary (swaps, inactive deletes, 400 before 304)', async (t) => {
  const f = canonicalFixture(t);
  // Ensure triggers cover history_tombstones created by delta-schema.sql in fixture
  installArchiveRevisions(f.store.db);

  // Populate archive fixture (2 messages)
  const base = 'catalog:archive-http';
  const archive = 'arch-http';
  const colNs = `${base}:${archive}`;
  const convRef = {namespace: colNs, id: '1122334455667788'};
  f.repo.artifact({namespace: base + ':collections', id: archive}, 'source_snapshot', {
    legacyCollection: {id: archive, title: 'Archive HTTP', original_root: f.dir},
  });
  f.repo.conversation({ref: convRef, projectId: PROJECT_A, entityId: null, title: 'Archived HTTP'});
  f.repo.artifact({namespace: convRef.namespace + ':sessions', id: convRef.id}, 'source_snapshot', {
    legacySession: {archive, id: convRef.id},
    metadata: {archive, id: convRef.id, kind: 'main', project: PROJECT_A, title: 'Archived HTTP'},
  });
  for (const pos of [1, 2]) {
    f.repo.putMessage(
      {
        ref: {namespace: colNs, id: 'hm-' + pos},
        conversation: convRef,
        position: pos,
        kind: 'assistant',
        authorId: null,
        sourceCreatedAt: `2026-10-02T00:00:0${pos}.000Z`,
        receivedAt: `2026-10-02T00:00:0${pos}.000Z`,
      },
      {ref: {namespace: colNs, id: 'hm-' + pos, version: 1}, blocks: [{type: 'text', text: 'msg ' + pos}], completeness: 'complete', editedAt: null},
    );
  }

  // Populate insights fixture
  const insertNotice = (topic: string, readSeq: number, chat = f.chat.id) => {
    f.store.db
      .prepare('INSERT INTO ux_attention(topic,fingerprint,data,read_seq,hold_seq) VALUES(?,?,?,?,0)')
      .run(topic, 'fp-' + topic, JSON.stringify({kind: 'result', chat, messageId: topic}), readSeq);
  };
  insertNotice('t1', 0);
  insertNotice('t2', 0);
  const s1 = (f.store.db.prepare('SELECT seq FROM ux_attention WHERE topic=?').get('t1') as any).seq;
  const s2 = (f.store.db.prepare('SELECT seq FROM ux_attention WHERE topic=?').get('t2') as any).seq;
  f.store.db.prepare('UPDATE ux_attention SET read_seq=? WHERE topic=?').run(s1 + s2, 't1');
  f.store.db.prepare('UPDATE ux_attention SET read_seq=0 WHERE topic=?').run('t2');
  insertNotice('inactive-read', 999, 'other-chat');

  const archiveListCache = new Map<string, {rev: number; value: unknown}>();
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
      const handled = await handleManagerReadRoute(
        req,
        res,
        url,
        parts,
        createTestManagerContext({
          cfg: {} as any,
          store: f.store,
          workspaceMail: f.mail,
          insights: f.insights,
          projectCatalog: {value: {entities: [], projects: [], revision: 1, checkedAt: '', error: ''}} as any,
          archiveListCache,
          dispatch: {workspaceMode: () => 'manual'},
        }),
      );
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    } catch (e) {
      failure(res, e);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as any).port;

  const get = (p: string, inm?: string) =>
    new Promise<{status: number; etag?: string; body: any}>((resolve, reject) => {
      const req = http.request(
        {hostname: '127.0.0.1', port, path: p, method: 'GET', headers: inm ? {'If-None-Match': inm} : {}},
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({status: res.statusCode || 0, etag: res.headers.etag, body: text ? JSON.parse(text) : null});
          });
        },
      );
      req.on('error', reject);
      req.end();
    });

  // 1) /api/history-archives: 200 -> 304 -> heads delete (2->1) 200 -> heads restore (1->2) 200
  const a1 = await get(`/api/history-archives?project=${PROJECT_A}`);
  assert.equal(a1.status, 200);
  assert.equal(a1.body.sessions[0].messages, 2);
  assert.ok(a1.etag);

  const a1NotMod = await get(`/api/history-archives?project=${PROJECT_A}`, a1.etag);
  assert.equal(a1NotMod.status, 304);

  const savedHead = f.store.db
    .prepare('SELECT * FROM history_message_heads WHERE message_namespace=? AND message_id=?')
    .get(colNs, 'hm-2') as any;
  f.store.db.prepare('DELETE FROM history_message_heads WHERE message_namespace=? AND message_id=?').run(colNs, 'hm-2');

  const a2 = await get(`/api/history-archives?project=${PROJECT_A}`, a1.etag);
  assert.equal(a2.status, 200, 'Deleting history_message_heads row must invalidate ETag and return 200');
  assert.equal(a2.body.sessions[0].messages, 1);
  assert.notEqual(a2.etag, a1.etag);

  f.store.db
    .prepare('INSERT INTO history_message_heads(message_namespace,message_id,current_version) VALUES(?,?,?)')
    .run(savedHead.message_namespace, savedHead.message_id, savedHead.current_version);

  const a3FromA2 = await get(`/api/history-archives?project=${PROJECT_A}`, a2.etag);
  assert.equal(a3FromA2.status, 200, 'Restoring history_message_heads row must return 200 against etag2');
  assert.equal(a3FromA2.body.sessions[0].messages, 2);
  const a3FromA1 = await get(`/api/history-archives?project=${PROJECT_A}`, a1.etag);
  assert.equal(a3FromA1.status, 200, 'Monotonic revision must also differ from original etag1');

  // Invalid project with If-None-Match: * must return 400, NOT 304
  const badProj = await get('/api/history-archives?project=not-a-uuid', '*');
  assert.equal(badProj.status, 400);

  // 2) /api/insights?view=summary: 200 -> 304 -> swap unread -> 200 -> delete inactive -> 200 -> invalid from -> 400
  const i1 = await get('/api/insights?view=summary');
  assert.equal(i1.status, 200);
  assert.deepEqual(i1.body.items.filter((x: any) => x.unread).map((x: any) => x.topic), ['t2']);
  assert.ok(i1.etag);

  const i1NotMod = await get('/api/insights?view=summary', i1.etag);
  assert.equal(i1NotMod.status, 304);

  // Swap unread topic with identical aggregate sums
  f.store.db.prepare('UPDATE ux_attention SET read_seq=0 WHERE topic=?').run('t1');
  f.store.db.prepare('UPDATE ux_attention SET read_seq=? WHERE topic=?').run(s1 + s2, 't2');
  const i2 = await get('/api/insights?view=summary', i1.etag);
  assert.equal(i2.status, 200, 'Swapping unread topics must invalidate ETag and return 200');
  assert.deepEqual(i2.body.items.filter((x: any) => x.unread).map((x: any) => x.topic), ['t1']);
  assert.notEqual(i2.etag, i1.etag);

  // Delete inactive read topic (changes counts.total/counts.history)
  f.store.db.prepare('DELETE FROM ux_attention WHERE topic=?').run('inactive-read');
  const i3 = await get('/api/insights?view=summary', i2.etag);
  assert.equal(i3.status, 200, 'Deleting inactive read topic must invalidate ETag and return 200');
  assert.equal(i3.body.counts.total, i2.body.counts.total - 1);

  // Invalid query param with If-None-Match: * must return 400, NOT 304
  const badFrom = await get('/api/insights?view=summary&from=0', '*');
  assert.equal(badFrom.status, 400);
});

test('Stage 3C P2-3: ReadOnlyDbManager supports concurrent writes, WAL checkpoint, file replacement, multi-config isolation, async guard and Windows closeAll', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-rodb-'));
  const mgr = new ReadOnlyDbManager({maxHandles: 2, idleMs: 60_000});
  t.after(() => {
    mgr.closeAll();
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const cfgA: any = {runtime: path.join(dir, 'a'), userRoot: path.join(dir, 'users')};
  const cfgB: any = {runtime: path.join(dir, 'b'), userRoot: path.join(dir, 'users')};
  fs.mkdirSync(cfgA.runtime, {recursive: true});
  fs.mkdirSync(cfgB.runtime, {recursive: true});
  const dbPathA = path.join(cfgA.runtime, 'workspace.sqlite');
  const dbPathB = path.join(cfgB.runtime, 'workspace.sqlite');

  const storeA = new Store(dbPathA);
  const storeB = new Store(dbPathB);
  t.after(() => {
    try { storeA.close(); } catch {}
    try { storeB.close(); } catch {}
  });

  const cA = storeA.create({engine: 'gemini', profile: 'p1', cwd: dir});
  const cB = storeB.create({engine: 'gemini', profile: 'p2', cwd: dir});
  storeA.enqueue(cA.id, 'msg-alpha-01', 'hello A', []);
  storeB.enqueue(cB.id, 'msg-beta-01', 'hello B', []);

  // 1) Pooled reads across two distinct configs & query_only enforcement
  assert.equal((chatMessageState(cfgA, cA.id, 'msg-alpha-01', mgr).message as any)?.id, 'msg-alpha-01');
  assert.equal((chatMessageState(cfgB, cB.id, 'msg-beta-01', mgr).message as any)?.id, 'msg-beta-01');
  assert.equal(mgr.size(), 2);
  assert.throws(() => mgr.withDb(dbPathA, (db) => db.exec("DELETE FROM conversations")), /readonly/i);

  // 2) Concurrent writer + WAL checkpoint must progress while pooled handle is idle
  for (let i = 0; i < 20; i++) {
    storeA.reply(cA.id, `reply-wal-${i}`, `body ${i}`, 'commentary');
  }
  const progA = await chatProgress(cfgA, cA.id, '', mgr);
  assert.equal(progA.entries.length, 20);
  const cp = storeA.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as any;
  assert.equal(cp.busy, 0, 'Idle ReadOnlyDbManager handle must not block WAL checkpoint');

  // 3) Async callback is rejected immediately and handle is not leaked
  assert.throws(
    () => mgr.withDb(dbPathA, (async () => 42) as any),
    /synchronous callback/,
  );

  // 4) Close + replace DB file under the SAME path -> fresh identity reopens cleanly
  storeA.close();
  mgr.close(dbPathA);
  const backupPath = path.join(dir, 'replacement.sqlite');
  const storeA2 = new Store(backupPath);
  const cA2 = storeA2.create({engine: 'gemini', profile: 'p1', cwd: dir});
  storeA2.enqueue(cA2.id, 'msg-replaced-01', 'replaced DB', []);
  storeA2.close();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPathA + suffix)) fs.unlinkSync(dbPathA + suffix);
  }
  fs.renameSync(backupPath, dbPathA);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(backupPath + suffix)) fs.renameSync(backupPath + suffix, dbPathA + suffix);
  }
  assert.equal((chatMessageState(cfgA, cA2.id, 'msg-replaced-01', mgr).message as any)?.id, 'msg-replaced-01');
  assert.equal(chatMessageState(cfgA, cA.id, 'msg-alpha-01', mgr).message, null);
  assert.deepEqual((await chatContext(cfgA, cA2.id, [], mgr)).messages, {});

  // 5) closeAll() releases all Windows handles so temp files can be deleted immediately
  mgr.closeAll();
  assert.equal(mgr.size(), 0);
  storeB.close();
  fs.unlinkSync(dbPathA);
  fs.unlinkSync(dbPathB);
});

test('G123-r2/r3 P1-1: readWorkUsage, readWorkUsageBatch & mail.attach handle broken/missing/null/empty/non-string root via work_id, preserve explicit root priority, and fail closed when unprovable', (t) => {
  const f = canonicalFixture(t);
  const now = Date.now();
  const childChat = f.store.create({engine: 'gemini', profile: 'p1', cwd: f.dir, project: PROJECT_A, entity: 'Beta'});
  const ownerInputId = 'owner-input-p1-1';
  f.store.enqueue(f.chat.id, ownerInputId, 'owner root task', []);
  f.store.patchMessage(ownerInputId, {taskId: 'w-own'});
  const insertWork = (w: any) => {
    f.store.db
      .prepare('INSERT INTO workspace_work(id,source,intent_key,target,parent,status,data) VALUES(?,?,?,?,?,?,?)')
      .run(w.id, w.from, w.key, w.to, w.parent, w.status, JSON.stringify(w));
  };
  const wOwn: any = {
    id: 'w-own', origin: 'chat', from: 'owner', to: 'e1', key: 'k-own', parent: null, root: 'w-own',
    kind: 'task', status: 'running', conversationId: f.chat.id, createdAt: now, updatedAt: now,
    limits: {maxDispatches: 1}, reason: '', text: 'owner task', attachments: [], depth: 0, replyTo: null,
  };
  const wNeighbor: any = {
    id: 'w-nbr', origin: 'chat', from: 'owner', to: 'e1', key: 'k-nbr', parent: null, root: 'w-nbr',
    kind: 'task', status: 'running', conversationId: f.chat.id, createdAt: now, updatedAt: now,
    limits: {maxDispatches: 1}, reason: '', text: 'neighbor task', attachments: [], depth: 0, replyTo: null,
  };
  const wPrevChild: any = {
    id: 'w-prev', from: 'e1', to: 'e2', key: 'k-prev', parent: 'w-own', root: 'w-own',
    kind: 'task', status: 'completed', conversationId: childChat.id, createdAt: now, updatedAt: now,
    reason: '', text: 'prev child', attachments: [], depth: 1, replyTo: null,
  };
  insertWork(wOwn);
  insertWork(wNeighbor);
  insertWork(wPrevChild);
  f.store.db
    .prepare('INSERT INTO workspace_attempts(id,work_id,data) VALUES(?,?,?)')
    .run('att-own-1', 'w-prev', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: 'w-own', status: 'completed'}));

  // Before corruption: own=1, neighbor=0
  assert.equal(readWorkUsage(f.store, wOwn).dispatches, 1);
  assert.deepEqual(readWorkUsageBatch(f.store, [wOwn, wNeighbor]).map((u) => u.dispatches), [1, 0]);

  // Every broken/missing/null/empty/whitespace/non-string root payload MUST still count as 1 via work_id
  // AND block actual mail.attach() at maxDispatches=1 without enqueuing an extra delivery!
  const invalidPayloads: Array<[string, string]> = [
    ['broken-json', '{broken'],
    ['missing-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', status: 'completed'})],
    ['null-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: null, status: 'completed'})],
    ['empty-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: '', status: 'completed'})],
    ['whitespace-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: '   ', status: 'completed'})],
    ['tab-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: '\t', status: 'completed'})],
    ['crlf-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: '\r\n', status: 'completed'})],
    ['nbsp-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: '\u00A0', status: 'completed'})],
    ['unicode-ws-mix', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: ' \t\r\n\u00A0\u2003\u3000\uFEFF ', status: 'completed'})],
    ['number-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: 123, status: 'completed'})],
    ['object-root', JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: {}, status: 'completed'})],
  ];
  for (const [label, payload] of invalidPayloads) {
    f.store.db.prepare('UPDATE workspace_attempts SET data=? WHERE id=?').run(payload, 'att-own-1');
    assert.equal(readWorkUsage(f.store, wOwn).dispatches, 1, `${label}: single usage must count 1`);
    assert.equal(readWorkUsage(f.store, wNeighbor).dispatches, 0, `${label}: neighboring chain must stay 0`);
    assert.deepEqual(
      readWorkUsageBatch(f.store, [wOwn, wNeighbor]).map((u) => u.dispatches),
      [1, 0],
      `${label}: batch usage must match single counts`,
    );
    const queuedChildId = 'w-child-' + label;
    insertWork({
      id: queuedChildId, from: 'e1', to: 'e2', key: 'k-' + label, parent: 'w-own', root: 'w-own',
      kind: 'task', status: 'queued', createdAt: now, updatedAt: now,
      reason: '', text: 'next child', attachments: [], depth: 1, replyTo: null,
    });
    const msgsBefore = f.store.messages(childChat.id).length;
    let admitted = false;
    const attached = f.mail.attachAutoDispatch(
      queuedChildId,
      childChat.id,
      () => { admitted = true; },
      {
        expectedStopRevision: 'rev-1',
        policyUpdatedAt: 1,
        autoDispatchSince: 1,
        cutoffWorkRowId: 0,
        ownerConversationId: f.chat.id,
        ownerInputId,
        ownerTaskId: 'w-own',
      },
    );
    assert.equal(attached, null, `${label}: maxDispatches=1 must block extra delivery`);
    assert.equal(admitted, false, `${label}: beforeAttach must not run when budget exhausted`);
    assert.equal(f.mail.get(queuedChildId).status, 'waiting_owner', `${label}: work must transition to waiting_owner`);
    assert.equal(f.store.messages(childChat.id).length, msgsBefore, `${label}: no extra message may be queued`);
  }

  // Explicit valid non-empty string root takes priority over work_id!
  f.store.db
    .prepare('UPDATE workspace_attempts SET data=? WHERE id=?')
    .run(JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: 'w-nbr', status: 'completed'}), 'att-own-1');
  assert.deepEqual(
    readWorkUsageBatch(f.store, [wOwn, wNeighbor]).map((u) => u.dispatches),
    [0, 1],
    'Explicit valid non-empty root must take priority over work_id',
  );
  assert.equal(readWorkUsage(f.store, wOwn).dispatches, 0);
  assert.equal(readWorkUsage(f.store, wNeighbor).dispatches, 1);

  // Orphaned work_id (FK disabled) with missing/empty/broken root -> ownership unprovable -> MUST fail closed!
  f.store.db.exec('PRAGMA foreign_keys=OFF');
  f.store.db.prepare('INSERT INTO workspace_attempts(id,work_id,data) VALUES(?,?,?)').run('att-orphan', 'missing-work', JSON.stringify({id: 'att-orphan', workId: 'missing-work', root: ''}));
  f.store.db.exec('PRAGMA foreign_keys=ON');
  assert.throws(() => readWorkUsage(f.store, wOwn), /workspace_attempts/);
  assert.throws(() => readWorkUsageBatch(f.store, [wOwn, wNeighbor]), /workspace_attempts/);

  // Remove orphan attempt, then break/empty/whitespace a workspace_work root -> MUST fail closed!
  f.store.db.prepare('DELETE FROM workspace_attempts WHERE id=?').run('att-orphan');
  for (const badWorkRoot of ['', '\t', '\r\n', '\u00A0']) {
    f.store.db.prepare('UPDATE workspace_work SET data=? WHERE id=?').run(JSON.stringify({...wNeighbor, root: badWorkRoot}), 'w-nbr');
    assert.throws(() => readWorkUsage(f.store, wOwn), /workspace_work/, `work root=${JSON.stringify(badWorkRoot)} must fail closed`);
    assert.throws(() => readWorkUsageBatch(f.store, [wOwn]), /workspace_work/, `batch work root=${JSON.stringify(badWorkRoot)} must fail closed`);
  }
  f.store.db.prepare('UPDATE workspace_work SET data=? WHERE id=?').run('{broken-work', 'w-nbr');
  assert.throws(() => readWorkUsage(f.store, wOwn), /workspace_work/);
  assert.throws(() => readWorkUsageBatch(f.store, [wOwn]), /workspace_work/);

  // Simulate upgrading an existing DB that had the legacy single-arg trim() DDL
  f.store.db.prepare('UPDATE workspace_work SET data=? WHERE id=?').run(JSON.stringify(wNeighbor), 'w-nbr');
  f.store.db.prepare('UPDATE workspace_attempts SET data=? WHERE id=?').run(JSON.stringify({id: 'att-own-1', workId: 'w-prev', root: '\u00A0', status: 'completed'}), 'att-own-1');
  f.store.db.exec('DROP INDEX workspace_work_root; DROP INDEX workspace_attempts_root;');
  f.store.db.exec("CREATE INDEX workspace_work_root ON workspace_work(CASE WHEN json_valid(data) AND json_type(data,'$.root')='text' AND trim(json_extract(data,'$.root'))<>'' THEN json_extract(data,'$.root') END)");
  f.store.db.exec("CREATE INDEX workspace_attempts_root ON workspace_attempts(CASE WHEN json_valid(data) AND json_type(data,'$.root')='text' AND trim(json_extract(data,'$.root'))<>'' THEN json_extract(data,'$.root') END)");
  const upgraded = new WorkspaceMail(f.store);
  assert.equal((f.store.db.prepare('PRAGMA quick_check').get() as any).quick_check, 'ok');
  assert.equal(upgraded.usage(wOwn).dispatches, 1);
  assert.deepEqual(upgraded.usageBatch([wOwn, wNeighbor]).map((u) => u.dispatches), [1, 0]);
});

test('G123-r3 P2-1: Store.reply + WorkspaceInsights.sync search pagination preserves SQLite BINARY order for Unicode IDs (U+1F600 vs U+FF21) in shared and separate DBs', (t) => {
  const fixedNow = '2026-11-18T12:00:00.000Z';
  const origToISO = Date.prototype.toISOString;
  const results: Record<string, {unpaginated: string[]; pages: string[]}> = {};
  for (const separateSearch of [false, true]) {
    const f = canonicalFixture(t, separateSearch);
    Date.prototype.toISOString = () => fixedNow;
    try {
      f.store.reply(f.chat.id, '😀', 'unicodeorder entry emoji');
      f.store.reply(f.chat.id, 'Ａ', 'unicodeorder entry fullwidth');
    } finally {
      Date.prototype.toISOString = origToISO;
    }
    f.insights.sync(new Map());
    const unpaginated = f.insights.searchPage('unicodeorder', {limit: '2'});
    assert.equal(unpaginated.items.length, 2);
    assert.equal(unpaginated.hasMore, false);
    const unpaginatedIds = unpaginated.items.map((x: any) => x.id);
    assert.deepEqual(unpaginatedIds, ['message:😀', 'message:Ａ']);

    const pagedIds: string[] = [];
    let cursor = '';
    for (let step = 0; step < 5; step++) {
      const p = f.insights.searchPage('unicodeorder', {limit: '1', ...(cursor ? {cursor} : {})});
      pagedIds.push(...p.items.map((x: any) => x.id));
      if (!p.hasMore) break;
      assert.ok(p.nextCursor);
      cursor = p.nextCursor!;
    }
    assert.deepEqual(
      pagedIds,
      unpaginatedIds,
      `separateSearch=${separateSearch}: paginated walk must match unpaginated output`,
    );
    results[separateSearch ? 'separate' : 'shared'] = {unpaginated: unpaginatedIds, pages: pagedIds};

    // Also verify identical-timestamp representative tie-breaking uses SQLite BINARY order (😀 > Ａ)
    f.store.db.prepare('INSERT INTO history_logical_messages(logical_id,identity_json) VALUES(?,?)').run('log-uni', '{}');
    const j1 = f.store.db.prepare('SELECT history_namespace,history_id,history_version FROM message_journal WHERE id=?').get('😀') as any;
    const j2 = f.store.db.prepare('SELECT history_namespace,history_id,history_version FROM message_journal WHERE id=?').get('Ａ') as any;
    f.store.db.prepare('INSERT INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(j1.history_namespace, j1.history_id, j1.history_version, 'log-uni', 'v1', '{}');
    f.store.db.prepare('INSERT INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(j2.history_namespace, j2.history_id, j2.history_version, 'log-uni', 'v1', '{}');
    const dedup = f.insights.searchPage('unicodeorder', {limit: '10'});
    assert.deepEqual(
      dedup.items.map((x: any) => x.id),
      ['message:😀'],
      `separateSearch=${separateSearch}: SQLite BINARY tie-break must pick message:😀 over message:Ａ`,
    );
  }
  assert.deepEqual(results.separate, results.shared);
});

test('G123-r2 P1-2: same-DB and separate-DB searchPage match exactly on distant native/web copies (13 logical) and 62-copy dense prefix', (t) => {
  for (const separateSearch of [false, true]) {
    const f = canonicalFixture(t, separateSearch);
    if (separateSearch) {
      const joinExpr = f.insights.externalContentFts ? 'ON d.doc_rowid=ux_search.rowid' : 'ON d.id=ux_search.id';
      const rowCol = f.insights.externalContentFts ? 'd.doc_rowid' : 'd.rowid';
      const plan = f.insights.searchDb
        .prepare(
          `EXPLAIN QUERY PLAN SELECT d.id, d.created_at, d.scope,
           (CASE WHEN json_valid(d.data) THEN json_extract(d.data,'$.canonicalRef.namespace') END) AS ns,
           (CASE WHEN json_valid(d.data) THEN json_extract(d.data,'$.canonicalRef.id') END) AS cid,
           (CASE WHEN json_valid(d.data) THEN json_extract(d.data,'$.canonicalRef.version') END) AS ver
           FROM ux_search JOIN ux_documents d INDEXED BY ux_documents_search_meta ${joinExpr}
           WHERE ux_search MATCH ? AND ${rowCol}<=?`,
        )
        .all('"probe"*', 999999)
        .map((r: any) => String(r.detail));
      assert.ok(
        plan.some((line) => line.includes('COVERING INDEX ux_documents_search_meta')),
        'Expected COVERING INDEX ux_documents_search_meta: ' + JSON.stringify(plan),
      );
    }

    // Case 1: distantCopies - 13 logical items; logical-0 has first-native at T=99 and late-web at T=01
    f.store.db.prepare('INSERT INTO history_logical_messages(logical_id,identity_json) VALUES(?,?)').run('log-distant', '{}');
    const natRef = putNativeMsg(f.repo, 'nat-distant', 10, {phase: 'final', text: 'distanttoken test'});
    f.store.reply(f.chat.id, 'web-distant', 'distanttoken test');
    const webJ = f.store.db.prepare('SELECT history_namespace,history_id,history_version FROM message_journal WHERE id=?').get('web-distant') as any;
    const webRef = {namespace: webJ.history_namespace, id: webJ.history_id, version: webJ.history_version};
    f.store.db.prepare('INSERT INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(natRef.namespace, natRef.id, natRef.version, 'log-distant', 'v1', '{}');
    f.store.db.prepare('INSERT INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(webRef.namespace, webRef.id, webRef.version, 'log-distant', 'v1', '{}');

    f.insights.document('first-native', {
      scope: 'native:private-test', project: PROJECT_A, entity: 'Alpha', kind: 'message',
      createdAt: '2026-11-15T00:00:59.000Z', text: 'distanttoken test', canonicalRef: natRef,
    });
    for (let i = 1; i <= 12; i++) {
      f.insights.document(`mid-${String(i).padStart(2, '0')}`, {
        scope: 'chat:' + f.chat.id, project: PROJECT_A, entity: 'Alpha', kind: 'message',
        createdAt: `2026-11-15T00:00:${String(10 + i).padStart(2, '0')}.000Z`, text: `distanttoken middle ${i}`,
      });
    }
    f.insights.document('late-web', {
      scope: 'chat:' + f.chat.id, project: PROJECT_A, entity: 'Alpha', kind: 'message',
      createdAt: '2026-11-15T00:00:01.000Z', text: 'distanttoken test', canonicalRef: webRef,
    });

    // Walk every page at limit=1
    const seenIds: string[] = [];
    let cursor = '';
    for (let step = 0; step < 30; step++) {
      const p = f.insights.searchPage('distanttoken', {limit: '1', ...(cursor ? {cursor} : {})});
      seenIds.push(...p.items.map((x: any) => x.id));
      if (!p.hasMore) break;
      assert.ok(p.nextCursor);
      cursor = p.nextCursor!;
    }
    assert.equal(seenIds.length, 13, `separateSearch=${separateSearch}: must return exactly 13 logical items, got ${seenIds.length}`);
    assert.ok(seenIds.includes('late-web'), `separateSearch=${separateSearch}: web copy must win over distant native copy`);
    assert.ok(!seenIds.includes('first-native'), `separateSearch=${separateSearch}: native duplicate must not appear`);

    // Case 2: dense - 62 copies of 1 variant preceding 1 unique tail result
    f.store.db.prepare('INSERT INTO history_logical_messages(logical_id,identity_json) VALUES(?,?)').run('log-dense', '{}');
    for (let i = 0; i < 62; i++) {
      const ref = putNativeMsg(f.repo, `dense-n-${i}`, 500 + i, {phase: 'final', text: 'densetoken copy'});
      f.store.db.prepare('INSERT INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(ref.namespace, ref.id, ref.version, 'log-dense', 'v1', '{}');
      f.insights.document(`crowd-${String(i).padStart(2, '0')}`, {
        scope: 'native:private-test', project: PROJECT_A, entity: 'Alpha', kind: 'message',
        createdAt: `2026-11-16T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        text: 'densetoken copy', canonicalRef: ref,
      });
    }
    f.insights.document('tail-unique', {
      scope: 'chat:' + f.chat.id, project: PROJECT_A, entity: 'Alpha', kind: 'message',
      createdAt: '2026-11-15T23:59:00.000Z', text: 'densetoken tail unique',
    });

    const d1 = f.insights.searchPage('densetoken', {limit: '1'});
    assert.equal(d1.items.length, 1);
    assert.equal(d1.items[0].id, 'crowd-61');
    assert.equal(d1.hasMore, true, `separateSearch=${separateSearch}: must not stop after 62 copies`);
    assert.ok(d1.nextCursor);

    const d2 = f.insights.searchPage('densetoken', {limit: '1', cursor: d1.nextCursor!});
    assert.deepEqual(d2.items.map((x: any) => x.id), ['tail-unique']);
    assert.equal(d2.hasMore, false);
    assert.equal(d2.nextCursor, null);
  }
});

test('G123-r2 P2-1 & P2-2: archive If-None-Match:* preserves 409 error on corrupt archive and /api/search snapshots searchCoverage once', async (t) => {
  const f = canonicalFixture(t, true);
  installArchiveRevisions(f.store.db);

  // Corrupt archive: legacySession metadata id mismatches conversation id -> archive.list throws 409
  const base = 'catalog:corrupt-test';
  const archive = 'arch-bad';
  const colNs = `${base}:${archive}`;
  const convRef = {namespace: colNs, id: 'aa11bb22cc33dd44'};
  f.repo.artifact({namespace: base + ':collections', id: archive}, 'source_snapshot', {
    legacyCollection: {id: archive, title: 'Bad Archive', original_root: f.dir},
  });
  f.repo.conversation({ref: convRef, projectId: PROJECT_A, entityId: null, title: 'Bad Session'});
  f.repo.artifact({namespace: convRef.namespace + ':sessions', id: convRef.id}, 'source_snapshot', {
    legacySession: {archive, id: convRef.id},
    metadata: {archive, id: 'mismatch00000000', kind: 'main', project: PROJECT_A, title: 'Bad Session'},
  });
  f.repo.putMessage(
    {ref: {namespace: colNs, id: 'bm-1'}, conversation: convRef, position: 1, kind: 'assistant', authorId: null, sourceCreatedAt: '2026-10-01T00:00:01Z', receivedAt: '2026-10-01T00:00:01Z'},
    {ref: {namespace: colNs, id: 'bm-1', version: 1}, blocks: [{type: 'text', text: 'x'}], completeness: 'complete', editedAt: null},
  );

  // Search docs for P2-2 single searchCoverage snapshot check
  for (let i = 0; i < 3; i++) {
    f.insights.document(`cov-${i}`, {
      scope: 'chat:' + f.chat.id, project: PROJECT_A, entity: 'Alpha', kind: 'message',
      createdAt: `2026-11-17T00:00:0${i}.000Z`, text: `coveragetoken entry ${i}`,
    });
  }
  let coverageCalls = 0;
  const origStatus = (f.insights as any).canonicalSearch.status.bind((f.insights as any).canonicalSearch);
  (f.insights as any).canonicalSearch.status = () => {
    coverageCalls++;
    return {...origStatus(), probeSeq: coverageCalls};
  };

  const archiveListCache = new Map<string, {rev: number; value: unknown}>();
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
      const handled = await handleManagerReadRoute(
        req,
        res,
        url,
        parts,
        createTestManagerContext({
          cfg: {} as any,
          store: f.store,
          workspaceMail: f.mail,
          insights: f.insights,
          projectCatalog: {value: {entities: [], projects: [], revision: 1, checkedAt: '', error: ''}} as any,
          archiveListCache,
          dispatch: {workspaceMode: () => 'manual'},
        }),
      );
      if (!handled) { res.writeHead(404); res.end(); }
    } catch (e) { failure(res, e); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as any).port;

  const get = (p: string, inm?: string) =>
    new Promise<{status: number; etag?: string; body: any}>((resolve, reject) => {
      const req = http.request(
        {hostname: '127.0.0.1', port, path: p, method: 'GET', headers: inm ? {'If-None-Match': inm} : {}},
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({status: res.statusCode || 0, etag: res.headers.etag, body: text ? JSON.parse(text) : null});
          });
        },
      );
      req.on('error', reject);
      req.end();
    });

  // P2-1: BOTH unconditional AND If-None-Match: * MUST return 409 on corrupt archive
  const badPlain = await get(`/api/history-archives?project=${PROJECT_A}`);
  assert.equal(badPlain.status, 409);
  const badStar = await get(`/api/history-archives?project=${PROJECT_A}`, '*');
  assert.equal(badStar.status, 409, 'If-None-Match: * must never mask 409 archive error with 304');

  // P2-2: Full page, empty page, and next page each read searchCoverage EXACTLY ONCE
  coverageCalls = 0;
  const s1 = await get('/api/search?q=' + encodeURIComponent('coveragetoken') + '&limit=2');
  assert.equal(s1.status, 200);
  assert.equal(coverageCalls, 1, 'Full page must read searchCoverage once');
  assert.equal(s1.body.searchCoverage.probeSeq, 1);
  assert.equal(s1.body.items.length, 2);
  for (const item of s1.body.items) {
    assert.deepEqual(item.searchCoverage, s1.body.searchCoverage);
  }

  coverageCalls = 0;
  const s2 = await get('/api/search?q=' + encodeURIComponent('coveragetoken') + '&limit=2&cursor=' + encodeURIComponent(s1.body.nextCursor));
  assert.equal(s2.status, 200);
  assert.equal(coverageCalls, 1, 'Next page must read searchCoverage once');
  assert.deepEqual(s2.body.items[0].searchCoverage, s2.body.searchCoverage);

  coverageCalls = 0;
  const sEmpty = await get('/api/search?q=');
  assert.equal(sEmpty.status, 200);
  assert.equal(coverageCalls, 1, 'Empty query must read searchCoverage once');
  assert.equal(sEmpty.body.searchCoverage.probeSeq, 1);
  assert.deepEqual(sEmpty.body.items, []);
});
