import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {
  CanonicalMessageStore,
  installStreamingDrafts,
  reconcileStreamingDraftCreatedAt,
} from '../src/harness-workflow/canonical-store.ts';
import {conversationHistoryView} from '../src/harness-workflow/conversation-history-view.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {
  publishColdBatch,
  coldMaxKindOrigRowid,
  clearColdHistoryCache,
  mainColdBinding,
} from '../src/cold-history.ts';
import {
  sameFileDev,
  sameFileIdentity,
  appendNativeArchive,
  inspectNativeArchiveAppend,
  nativeArchiveIdentity,
} from '../src/native-archive-storage.ts';
import {installNativeArchives, registerNativeArchive} from '../src/harness-history/native-archive-registry.ts';
import {publishEncodedBuffer} from '../src/storage-codec.ts';
import {exportSqliteStorage} from '../src/sqlite-storage-backup.ts';
import {installMainContentBinding} from '../src/storage-main-binding.ts';
import {installStorageReferenceRevision} from '../src/storage-reference-revision.ts';
import {
  createDraftStore,
  extractTextRevision,
  flushDraftStores,
  formatDraftVersion,
  formatFilesDraftVersion,
  subscribeComposerIntentSync,
  subscribeDraftFiles,
  syncComposerIntent,
  syncDraftFiles,
  syncDraftStores,
} from '../ui/draft-storage.ts';
import {
  beginComposerIntent,
  draftVersion,
  editDraftVersion,
  rejectComposerIntent,
  savedIntents,
} from '../ui/composer-intent.ts';

const SCHEMA_SQL = fs.readFileSync(new URL('../src/harness-history/schema.sql', import.meta.url), 'utf8');
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

function makeMemoryStorage() {
  const data = new Map<string, string>();
  let writes = 0;
  return {
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    setItem: (k: string, v: string) => {
      writes++;
      data.set(k, v);
      return true;
    },
    removeItem: (k: string) => {
      writes++;
      data.delete(k);
      return true;
    },
    writeCount: () => writes,
    dump: () => Object.fromEntries(data),
  };
}

test('G125 UI DraftStore: coalesces rapid edits, flushes before send/reject/switch without losing or overwriting newer text', async () => {
  const storage = makeMemoryStorage();
  let seq = 0;
  const nextId = () => `v-${++seq}`;
  const store = createDraftStore(storage, nextId, 'chat-a', 40);

  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications++;
  });

  // 1. Rapid keystrokes update in-memory draft immediately with ZERO synchronous storage writes.
  for (let i = 1; i <= 30; i++) {
    store.edit('chat-a', 'x'.repeat(i));
  }
  assert.equal(store.getDraft(), 'x'.repeat(30));
  assert.equal(notifications, 30);
  assert.equal(storage.writeCount(), 0, 'rapid typing must not write localStorage synchronously');

  // 2. Waiting past debounce flushes exactly once (version + draft = 2 writes).
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(storage.writeCount(), 2);
  assert.equal(storage.getItem('aw-draft-chat-a'), 'x'.repeat(30));

  // 3. Typing and immediately flushing before beginComposerIntent leaves no stale timer.
  store.edit('chat-a', 'hello send');
  assert.equal(storage.getItem('aw-draft-chat-a'), 'x'.repeat(30));
  store.flush();
  assert.equal(storage.getItem('aw-draft-chat-a'), 'hello send');
  const intent = beginComposerIntent(
    storage,
    'chat-a',
    {id: 'intent-1', text: store.getDraft(), attachments: [], mode: 'immediate'},
    [],
    nextId(),
  );
  store.setImmediate('chat-a', '');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(store.getDraft(), '');
  assert.equal(storage.getItem('aw-draft-chat-a'), '', 'stale debounce timer must never resurrect sent draft');

  // 4. Typing a newer draft while POST is in flight + flushing before rejectComposerIntent protects the newer draft.
  store.edit('chat-a', 'newer draft while in flight');
  store.flush();
  const restored = rejectComposerIntent(storage, 'chat-a', intent, nextId());
  assert.equal(restored, null, 'rejectComposerIntent must not overwrite newer typed draft');
  assert.equal(storage.getItem('aw-draft-chat-a'), 'newer draft while in flight');

  // 5. Switching to chat-b flushes unflushed edits for chat-a without cross-chat bleed.
  store.edit('chat-a', 'unsaved A');
  store.setImmediate('chat-b', storage.getItem('aw-draft-chat-b') || '');
  assert.equal(storage.getItem('aw-draft-chat-a'), 'unsaved A');
  assert.equal(store.getDraft(), '');

  unsub();
  store.dispose();
});

test('G125-r2 P1-1, P1-2, P1-3: cross-pane swap (409 & queue-return), /permission edit guard, and two-tab stale flush protection', async () => {
  // --- P1-1: edit during async /permission wait must invalidate send and preserve newer text ---
  {
    const storage = makeMemoryStorage();
    let seq = 0;
    const nextId = () => `p11-${++seq}`;
    const primary = createDraftStore(storage, nextId, 'chat-1', 250);
    primary.edit('chat-1', 'first');
    flushDraftStores(storage, 'chat-1');
    const capturedDraft = primary.readLatest('chat-1');
    const capturedVersion = draftVersion(storage, 'chat-1');
    assert.equal(capturedDraft, 'first');

    // User types "second" while /permission is in flight (before 250ms debounce!)
    primary.edit('chat-1', 'second');
    assert.equal(storage.getItem('aw-draft-chat-1'), 'first');

    // After /permission resolves, send() flushes and re-checks version/draft before beginComposerIntent
    flushDraftStores(storage, 'chat-1');
    const latestVersion = draftVersion(storage, 'chat-1');
    const latestDraft = primary.readLatest('chat-1');
    assert.notEqual(latestVersion, capturedVersion, 'draftVersion must advance after edit during /permission');
    assert.equal(latestDraft, 'second');
    assert.equal(storage.getItem('aw-draft-chat-1'), 'second');
    primary.dispose();
  }

  // --- P1-2A: Primary <-> Split swap + new typing before debounce + 409 notAccepted preserves rejected intent in BOTH directions ---
  for (const dir of ['primary-to-split', 'split-to-primary'] as const) {
    const storage = makeMemoryStorage();
    let seq = 0;
    const nextId = () => `${dir}-${++seq}`;
    const storeA = createDraftStore(storage, nextId, 'chat-swap', 250);
    storeA.edit('chat-swap', 'old message');
    flushDraftStores(storage, 'chat-swap');
    const intent = beginComposerIntent(
      storage,
      'chat-swap',
      {id: `intent-${dir}`, text: 'old message', attachments: [], mode: 'immediate'},
      [],
      nextId(),
    );
    storeA.setImmediate('chat-swap', '');
    syncDraftStores(storage, 'chat-swap', '', storeA);

    // Swap panes: storeA switches to chat-other, storeB mounts on chat-swap
    storeA.setImmediate('chat-other', '');
    const storeB = createDraftStore(storage, nextId, 'chat-swap', 250);
    // User types newer text in the new pane (still inside 250ms debounce!)
    storeB.edit('chat-swap', 'fresh draft after swap');
    assert.equal(storage.getItem('aw-draft-chat-swap'), '');

    // Late 409 notAccepted arrives in storeA's send() handler -> flushes ALL panes for chat-swap!
    flushDraftStores(storage, 'chat-swap');
    const restored = rejectComposerIntent(storage, 'chat-swap', intent, formatDraftVersion(Date.now(), nextId()));
    assert.equal(restored, null, `${dir}: must not overwrite newer draft typed in sibling pane`);
    assert.equal(storage.getItem('aw-draft-chat-swap'), 'fresh draft after swap');
    const persistedIntents = savedIntents(storage, 'chat-swap');
    assert.equal(persistedIntents.length, 1, `${dir}: rejected attempt must remain persisted for reload`);
    assert.equal(persistedIntents[0].outcome, 'rejected');
    assert.equal(persistedIntents[0].text, 'old message');
    storeA.dispose();
    storeB.dispose();
  }

  // --- P1-2B: returnQueued during Primary -> Split swap preserves BOTH typed text AND returned text ---
  {
    const storage = makeMemoryStorage();
    let seq = 0;
    const nextId = () => `qr-${++seq}`;
    const primary = createDraftStore(storage, nextId, 'chat-qr', 250);
    // Primary moves to another chat while Split mounts on chat-qr and user types before debounce
    primary.setImmediate('chat-other', '');
    const split = createDraftStore(storage, nextId, 'chat-qr', 40);
    split.edit('chat-qr', 'typed in split');
    assert.equal(storage.getItem('aw-draft-chat-qr'), null);

    // queue-return response arrives in Primary
    flushDraftStores(storage, 'chat-qr');
    const previous = storage.getItem('aw-draft-chat-qr') || '';
    const next = previous + (previous ? '\n\n' : '') + 'returned queue item';
    editDraftVersion(storage, 'chat-qr', formatDraftVersion(Date.now(), nextId()));
    storage.setItem('aw-draft-chat-qr', next);
    syncDraftStores(storage, 'chat-qr', next, primary);

    // Even after waiting past split's debounce window, split must NOT overwrite merged text!
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(split.getDraft(), 'typed in split\n\nreturned queue item');
    assert.equal(storage.getItem('aw-draft-chat-qr'), 'typed in split\n\nreturned queue item');
    primary.dispose();
    split.dispose();
  }

  // --- P1-3: Two independent browser tabs sharing one backing localStorage ---
  {
    const backing = new Map<string, string>();
    const makeTabStorage = () => ({
      getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
      setItem: (k: string, v: string) => {
        backing.set(k, v);
        return true;
      },
      removeItem: (k: string) => {
        backing.delete(k);
        return true;
      },
    });
    let clock = 1000;
    let seq = 0;
    const nextId = () => `tab-${++seq}`;

    // Distinct storage wrappers simulate two browser tabs (no shared WeakMap registry!)
    const tab1 = createDraftStore(makeTabStorage(), nextId, 'chat-tabs', 40, () => clock);
    const tab2 = createDraftStore(makeTabStorage(), nextId, 'chat-tabs', 40, () => clock);

    // Tab 1 types early edit at t=1000 (not yet flushed)
    tab1.edit('chat-tabs', 'early tab1');
    // Tab 2 types later edit at t=1050 and reloads (flush!)
    clock = 1050;
    tab2.edit('chat-tabs', 'late tab2');
    tab2.flush();
    assert.equal(backing.get('aw-draft-chat-tabs'), 'late tab2');

    // Tab 1 reloads / flushes its older pending edit (and wait past debounce) -> MUST NOT overwrite late tab2!
    clock = 1100;
    tab1.flush();
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(backing.get('aw-draft-chat-tabs'), 'late tab2', 'older tab1 unload flush must never overwrite newer tab2 draft');

    // Same-millisecond tie: tab1 edits at t=2000, tab2 edits at t=2000 and flushes first -> tab1 flush must NOT overwrite tab2!
    clock = 2000;
    tab1.edit('chat-tabs', 'tie tab1');
    tab2.edit('chat-tabs', 'tie tab2');
    tab2.flush();
    assert.equal(backing.get('aw-draft-chat-tabs'), 'tie tab2');
    tab1.flush();
    assert.equal(backing.get('aw-draft-chat-tabs'), 'tie tab2', 'equal-timestamp stale flush must not overwrite persisted draft');

    // Strictly newer edit in tab1 (t=2500 > 2000) DOES persist cleanly!
    clock = 2500;
    tab1.edit('chat-tabs', 'newest tab1');
    tab1.flush();
    assert.equal(backing.get('aw-draft-chat-tabs'), 'newest tab1');

    tab1.dispose();
    tab2.dispose();
  }
});

test('G125-r3 P1-1 & P1-2: files-only edit in Tab B preserves pending text in Tab A; cross-pane files/intent sync protects returned & 409-restored attachments', async () => {
  // --- P1-1A: Tab A types text (within debounce); Tab B modifies ONLY attachments -> BOTH text and files persist ---
  {
    const backing = new Map<string, string>();
    const makeTabStorage = () => ({
      getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
      setItem: (k: string, v: string) => {
        backing.set(k, v);
        return true;
      },
      removeItem: (k: string) => {
        backing.delete(k);
        return true;
      },
    });
    let clock = 1000;
    let seq = 0;
    const nextId = () => `r3-p11-${++seq}`;
    const storageA = makeTabStorage();
    const storageB = makeTabStorage();
    const tabA = createDraftStore(storageA, nextId, 'chat-f', 40, () => clock);

    // Tab A edits text at t=1000 (not yet flushed)
    tabA.edit('chat-f', 'typed in tab A');
    assert.equal(backing.get('aw-draft-chat-f'), undefined);

    // Tab B attaches file X ONLY at t=1020 (bumps aw-draft-version via formatFilesDraftVersion)
    clock = 1020;
    const fileX = {id: 'file-x', name: 'x.txt', mime: 'text/plain', size: 12};
    const filesVer = formatFilesDraftVersion(draftVersion(storageB, 'chat-f'), nextId());
    assert.equal(extractTextRevision(filesVer), '');
    editDraftVersion(storageB, 'chat-f', filesVer);
    storageB.setItem('aw-files-chat-f', JSON.stringify([fileX]));

    // Wait past Tab A debounce -> Tab A MUST persist its text while keeping Tab B's file list!
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(backing.get('aw-draft-chat-f'), 'typed in tab A');
    assert.deepEqual(JSON.parse(backing.get('aw-files-chat-f') || '[]'), [fileX]);

    // Reload Tab A (flush + new DraftStore) -> both text and files remain intact
    tabA.flush();
    const reloaded = createDraftStore(makeTabStorage(), nextId, 'chat-f', 40, () => clock);
    assert.equal(reloaded.getDraft(), 'typed in tab A');
    assert.deepEqual(JSON.parse(backing.get('aw-files-chat-f') || '[]'), [fileX]);

    // --- P1-1B: Double-concurrent control: Tab A edits text early (t=2000), Tab B edits text later (t=2050) AND attaches file Y (t=2080) ---
    clock = 2000;
    tabA.edit('chat-f', 'stale text A');
    clock = 2050;
    const tabB = createDraftStore(storageB, nextId, 'chat-f', 40, () => clock);
    tabB.edit('chat-f', 'newer text B');
    tabB.flush();
    clock = 2080;
    const fileY = {id: 'file-y', name: 'y.txt', mime: 'text/plain', size: 24};
    const filesVerAfterB = formatFilesDraftVersion(draftVersion(storageB, 'chat-f'), nextId());
    assert.match(extractTextRevision(filesVerAfterB), /^ts:2050:/, 'files-only version must preserve underlying text timestamp');
    editDraftVersion(storageB, 'chat-f', filesVerAfterB);
    storageB.setItem('aw-files-chat-f', JSON.stringify([fileX, fileY]));

    // Tab A flushes its older text -> MUST NOT overwrite newer text B!
    tabA.flush();
    assert.equal(backing.get('aw-draft-chat-f'), 'newer text B');
    assert.deepEqual(JSON.parse(backing.get('aw-files-chat-f') || '[]'), [fileX, fileY]);

    tabA.dispose();
    tabB.dispose();
    reloaded.dispose();
  }

  // --- P1-2: Cross-pane files & intent sync for queue-return (Primary -> Split) and late 409 restore (Primary <-> Split) ---
  {
    const storage = makeMemoryStorage();
    let seq = 0;
    const nextId = () => `r3-p12-${++seq}`;
    const fileX = {id: 'file-x', name: 'X.txt', mime: 'text/plain', size: 10};
    const fileY = {id: 'file-y', name: 'Y.txt', mime: 'text/plain', size: 20};

    storage.setItem('aw-files-chat-ret', JSON.stringify([fileX]));
    const splitFilesSeen: Array<Array<{id: string; name: string}>> = [];
    const detachSplitFiles = subscribeDraftFiles(storage, (cid, nextFiles) => {
      if (cid === 'chat-ret') splitFilesSeen.push(nextFiles.map((f) => ({id: f.id, name: f.name})));
    });
    const primary = createDraftStore(storage, nextId, 'chat-ret', 250);
    // Move chat-ret from Primary -> Split while queue-return is in flight
    primary.setImmediate('chat-other', '');
    const split = createDraftStore(storage, nextId, 'chat-ret', 250);

    // Primary's queue-return completes and merges [X, Y]
    const attached = [...JSON.parse(storage.getItem('aw-files-chat-ret') || '[]'), fileY];
    editDraftVersion(storage, 'chat-ret', formatDraftVersion(Date.now(), nextId()));
    storage.setItem('aw-draft-chat-ret', 'returned text');
    storage.setItem('aw-files-chat-ret', JSON.stringify(attached));
    syncDraftStores(storage, 'chat-ret', 'returned text', primary);
    syncDraftFiles(storage, 'chat-ret', attached);

    assert.equal(split.getDraft(), 'returned text');
    assert.deepEqual(splitFilesSeen.at(-1), [
      {id: 'file-x', name: 'X.txt'},
      {id: 'file-y', name: 'Y.txt'},
    ]);

    // Split removes X using authoritative storage filter -> Y survives removal, reload, and send!
    const afterRemove = JSON.parse(storage.getItem('aw-files-chat-ret') || '[]').filter((f: any) => f.id !== 'file-x');
    editDraftVersion(storage, 'chat-ret', formatFilesDraftVersion(draftVersion(storage, 'chat-ret'), nextId()));
    storage.setItem('aw-files-chat-ret', JSON.stringify(afterRemove));
    syncDraftFiles(storage, 'chat-ret', afterRemove);
    assert.deepEqual(splitFilesSeen.at(-1), [{id: 'file-y', name: 'Y.txt'}]);
    assert.deepEqual(JSON.parse(storage.getItem('aw-files-chat-ret') || '[]'), [fileY]);

    // Late 409 restore across pane swap propagates text, files AND intent outcome to sibling pane!
    const intentEvents: any[] = [];
    const detachIntent = subscribeComposerIntentSync(storage, (ev) => intentEvents.push(ev));
    const intent = beginComposerIntent(
      storage,
      'chat-ret',
      {id: 'intent-409-files', text: 'returned text', attachments: ['file-y'], mode: 'immediate'},
      [fileY],
      nextId(),
    );
    syncDraftStores(storage, 'chat-ret', '', split);
    syncDraftFiles(storage, 'chat-ret', []);
    // Promote chat back to Primary while POST is in flight, then 409 arrives in Split
    split.setImmediate('chat-other', '');
    primary.setImmediate('chat-ret', '');
    const restored = rejectComposerIntent(storage, 'chat-ret', intent, formatDraftVersion(Date.now(), nextId()));
    assert.ok(restored);
    syncDraftStores(storage, 'chat-ret', restored!.text, split);
    syncDraftFiles(storage, 'chat-ret', restored!.files);
    syncComposerIntent(storage, {
      source: 'split',
      chatId: 'chat-ret',
      id: intent.id,
      phase: 'rejected',
      error: 'conflict',
      restored: {text: restored!.text, files: restored!.files},
    });
    assert.equal(primary.getDraft(), 'returned text');
    assert.deepEqual(splitFilesSeen.at(-1), [{id: 'file-y', name: 'Y.txt'}]);
    assert.equal(intentEvents.length, 1);
    assert.equal(intentEvents[0].phase, 'rejected');
    assert.equal(intentEvents[0].restored.files[0].id, 'file-y');

    detachSplitFiles();
    detachIntent();
    primary.dispose();
    split.dispose();
  }
});

test('G125 SQL opAt regression fix: conversation-history-view uses message_journal_conv_created without TEMP B-TREE and reflects streaming drafts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g125-opat-'));
  const wsFile = path.join(dir, 'workspace.sqlite');
  const boot = new Store(wsFile, {namespace: 'workspace:test'});
  boot.close();
  const store = new Store(wsFile);
  try {
    const db = store.db;
    assert.ok(store.canonical, 'store must open in canonical mode');
    const projId = '33333333-3333-4333-8333-333333333333';
    const repo = new HistoryRepository(db);
    repo.project({
      projectId: projId,
      name: 'Perf',
      description: '',
      manifestRevision: '1',
      manifestSource: 'test',
      manifestSourceHash: null,
    });
    const chat = store.create({
      engine: 'gemini',
      profile: '.gemini',
      cwd: dir,
      title: 'HistoryViewPerf',
      project: projId,
      entity: 'Advisor',
    });
    installStreamingDrafts(db);
    // Verify exact SQLite query plan for opPointers query uses message_journal_conv_created and NO TEMP B-TREE.
    const opAt = "coalesce(json_extract(m.data,'$.createdAt'),'')";
    const planRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT m.rowid AS pos,m.id,${opAt} AS at,json_extract(coalesce(d.data_json,m.data),'$.role') AS role
         FROM message_journal m
         JOIN history_message_versions v ON v.message_namespace=m.history_namespace AND v.message_id=m.history_id AND v.version=m.history_version
         LEFT JOIN message_streaming_drafts d ON d.id=m.id
         WHERE m.conversation_id=? AND +m.rowid<=?
         ORDER BY ${opAt} DESC, m.id DESC LIMIT ?`,
      )
      .all(chat.id, 999999, 61) as Array<{detail: string}>;
    const planText = planRows.map((r) => r.detail).join('\n');
    assert.match(planText, /message_journal_conv_created/, 'must walk message_journal_conv_created index:\n' + planText);
    assert.doesNotMatch(planText, /USE TEMP B-TREE FOR ORDER BY/i, 'must not sort with TEMP B-TREE:\n' + planText);

    // Verify functional correctness with both settled messages and an active streaming draft overlay.
    store.enqueue(chat.id, randomUUID(), 'Question 1', [], {taskId: 'task-1'});
    const replyId = randomUUID();
    store.reply(chat.id, replyId, 'Partial chunk 1', 'streaming', {phase: 'commentary', taskId: 'task-1'} as any);
    store.reply(chat.id, replyId, 'Final streaming draft text', 'streaming', {phase: 'final_answer', taskId: 'task-1'} as any, {draft: true});

    const chatView = conversationHistoryView(store, chat.id, {view: 'messages', limit: 20});
    const draftItem = chatView.items.find((x: any) => x.id === replyId);
    assert.ok(draftItem, 'streaming draft message must appear in history-view messages');
    assert.equal(draftItem.text, 'Final streaming draft text');
    assert.equal(draftItem.phase, 'final_answer');

    const resultsView = conversationHistoryView(store, chat.id, {view: 'results', limit: 20, task: 'task-1'});
    assert.equal(resultsView.items.length, 1);
    assert.equal(resultsView.items[0].id, replyId);

    // G125-r2 P1-4: Store.patchMessage(..., {createdAt}, {draft: true}) + settlement between pages
    // must preserve exact two-page pagination order (A then B) with zero skipped messages!
    const chat2 = store.create({
      engine: 'gemini',
      profile: '.gemini',
      cwd: dir,
      title: 'HistoryViewP14',
      project: projId,
      entity: 'Advisor',
    });
    const idA = randomUUID();
    const idB = randomUUID();
    store.reply(chat2.id, idA, 'Streaming A v1', 'streaming', {createdAt: '2026-11-27T00:00:01.000Z'});
    store.reply(chat2.id, idB, 'Settled B', 'completed', {createdAt: '2026-11-27T00:00:02.000Z'});
    // Patch streaming A's createdAt forward to 00:00:03 using draft fast-path
    store.patchMessage(idA, {createdAt: '2026-11-27T00:00:03.000Z', text: 'Streaming A v2'}, {draft: true});
    const page1 = conversationHistoryView(store, chat2.id, {view: 'messages', limit: 1});
    assert.equal(page1.items.length, 1);
    assert.equal(page1.items[0].id, idA, 'page 1 must return patched streaming A (00:00:03)');
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);

    // Settle A between pages, then request page 2 with page1.nextCursor -> MUST return B (never empty)!
    store.reply(chat2.id, idA, 'Final A', 'completed');
    const page2 = conversationHistoryView(store, chat2.id, {view: 'messages', limit: 1, cursor: page1.nextCursor});
    assert.equal(page2.items.length, 1, 'page 2 must return B after A settles');
    assert.equal(page2.items[0].id, idB);
    assert.equal(page2.hasMore, false);

    // G125-r3 P2-1: Atomic startup reconciliation must not revert a settled message's newer createdAt
    // if a second connection settles the legacy divergent draft on the startup boundary!
    const chat3 = store.create({
      engine: 'gemini',
      profile: '.gemini',
      cwd: dir,
      title: 'HistoryViewP21',
      project: projId,
      entity: 'Advisor',
    });
    const idRace = randomUUID();
    const idMid = randomUUID();
    store.reply(chat3.id, idRace, 'Race A v1', 'streaming', {createdAt: '2026-11-27T00:00:01.000Z'});
    store.reply(chat3.id, idMid, 'Settled Mid', 'completed', {createdAt: '2026-11-27T00:00:03.000Z'});
    // Simulate a legacy divergent streaming draft (journal has 00:00:01, draft has 00:00:02)
    store.reply(chat3.id, idRace, 'Race A draft', 'streaming', {createdAt: '2026-11-27T00:00:02.000Z'}, {draft: true});
    db.prepare("UPDATE message_journal SET data=json_set(data,'$.createdAt','2026-11-27T00:00:01.000Z') WHERE id=?").run(idRace);

    // Second connection opens and settles idRace with final createdAt=00:00:05 (deletes streaming draft)
    const conn2 = new Store(wsFile);
    try {
      // Simulate conn1 holding a stale pre-reconcile snapshot while conn2 commits settlement
      const staleSnapshot = db.prepare(
        "SELECT d.id, json_extract(d.data_json,'$.createdAt') AS at FROM message_streaming_drafts d JOIN message_journal m ON m.id=d.id WHERE d.id=?",
      ).get(idRace) as {id: string; at: string};
      assert.equal(staleSnapshot.at, '2026-11-27T00:00:02.000Z');

      conn2.reply(chat3.id, idRace, 'Race A final settled', 'completed', {createdAt: '2026-11-27T00:00:05.000Z'});

      // Now atomic reconciliation runs on conn1 AND via fresh Store startup: MUST NOT revert 00:00:05 back to 00:00:02!
      assert.equal(reconcileStreamingDraftCreatedAt(db), 0);
      const reopened = new Store(wsFile);
      try {
        const journalAt = (reopened.db.prepare("SELECT json_extract(data,'$.createdAt') AS at FROM message_journal WHERE id=?").get(idRace) as any).at;
        assert.equal(journalAt, '2026-11-27T00:00:05.000Z', 'settled createdAt must not be overwritten by stale draft');
        const p1 = conversationHistoryView(reopened, chat3.id, {view: 'messages', limit: 1});
        assert.equal(p1.items[0].id, idRace);
        assert.ok(p1.nextCursor);
        const p2 = conversationHistoryView(reopened, chat3.id, {view: 'messages', limit: 1, cursor: p1.nextCursor});
        assert.equal(p2.items[0].id, idMid);
      } finally {
        reopened.close();
      }
    } finally {
      conn2.close();
    }

    // Verify genuine unsettled legacy divergence IS atomically reconciled on Store open
    const idUnsettled = randomUUID();
    store.reply(chat3.id, idUnsettled, 'Unsettled v1', 'streaming', {createdAt: '2026-11-27T00:00:06.000Z'});
    store.reply(chat3.id, idUnsettled, 'Unsettled v2', 'streaming', {createdAt: '2026-11-27T00:00:07.000Z'}, {draft: true});
    db.prepare("UPDATE message_journal SET data=json_set(data,'$.createdAt','2026-11-27T00:00:06.000Z') WHERE id=?").run(idUnsettled);
    const reopened2 = new Store(wsFile);
    try {
      const fixedAt = (reopened2.db.prepare("SELECT json_extract(data,'$.createdAt') AS at FROM message_journal WHERE id=?").get(idUnsettled) as any).at;
      assert.equal(fixedAt, '2026-11-27T00:00:07.000Z');
    } finally {
      reopened2.close();
    }
  } finally {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G125 Store.events cold short-circuit: skips unnecessary cold scans, stays fail-closed on missing cold DB, and merges cold events when in range', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g125-events-'));
  clearColdHistoryCache();
  const wsFile = path.join(dir, 'workspace.sqlite');
  const store = new Store(wsFile);
  try {
    const db = store.db;
    const chat = store.create({engine: 'gemini', profile: '.gemini', cwd: dir, title: 'EventsTest'});
    // Publish a cold batch with NO event items first (mirrors live G124: bound cold store, 0 cold events).
    publishColdBatch(db, [
      {
        kind: 'gemini_raw',
        key1: 'ns',
        key2: 'k1',
        origRowid: 1,
        payload: {raw: 'x'},
      },
    ]);
    assert.ok(mainColdBinding(db));
    assert.equal(coldMaxKindOrigRowid(db, 'event'), 0);

    const e1 = store.event(chat.id, 'status', 'hot-1', {n: 1});
    const e2 = store.event(chat.id, 'status', 'hot-2', {n: 2});
    const listZeroCold = store.events(chat.id, 0, 10);
    assert.deepEqual(
      listZeroCold.map((e) => e.title),
      ['hot-1', 'hot-2'],
    );

    // Publish an archived cold event (seq=e1) and verify BOTH DESC tail and ASC cursor merge accurately.
    const e1Row = db.prepare('SELECT * FROM events WHERE seq=?').get(e1) as any;
    publishColdBatch(db, [
      {
        kind: 'event',
        key1: chat.id,
        key2: String(e1Row.seq),
        convNs: 'workspace:main',
        convId: chat.id,
        origRowid: Number(e1Row.seq),
        payload: e1Row,
      },
    ]);
    db.prepare('DELETE FROM events WHERE seq=?').run(e1);
    assert.equal(coldMaxKindOrigRowid(db, 'event'), Number(e1Row.seq));

    // Add one more hot event (seq=3) so hot has [2, 3] and cold has [1].
    const e3 = store.event(chat.id, 'status', 'hot-3', {n: 3});

    // Limit=2 DESC tail -> hot already has [2, 3] with min(hot.seq)=2 > maxColdSeq=1 -> short-circuits cleanly!
    const tail2 = store.events(chat.id, 0, 2);
    assert.deepEqual(
      tail2.map((e) => e.title),
      ['hot-2', 'hot-3'],
    );

    // Limit=5 DESC tail -> hot has only 2 rows (< 5) -> merges cold e1 + hot e2, e3 in ascending display order!
    const tail5 = store.events(chat.id, 0, 5);
    assert.deepEqual(
      tail5.map((e) => e.title),
      ['hot-1', 'hot-2', 'hot-3'],
    );

    // ASC after=e1 (after >= maxColdSeq -> short-circuits cleanly!)
    const ascAfterCold = store.events(chat.id, e1, 5);
    assert.deepEqual(
      ascAfterCold.map((e) => e.title),
      ['hot-2', 'hot-3'],
    );

    // ASC after=e1 with explicit cold seq > after: archive e2 (seq=2) too and read after=e1.
    const e2Row = db.prepare('SELECT * FROM events WHERE seq=?').get(e2) as any;
    publishColdBatch(db, [
      {
        kind: 'event',
        key1: chat.id,
        key2: String(e2Row.seq),
        convNs: 'workspace:main',
        convId: chat.id,
        origRowid: Number(e2Row.seq),
        payload: e2Row,
      },
    ]);
    db.prepare('DELETE FROM events WHERE seq=?').run(e2);
    const ascMerged = store.events(chat.id, e1, 5);
    assert.deepEqual(
      ascMerged.map((e) => e.title),
      ['hot-2', 'hot-3'],
    );
    assert.equal(ascMerged[1].seq, e3);

    // G125-r2 P2-1 & G125-r3 P2-2: limit<=0 (0 and -1, with or without cursor) on mixed hot+cold events must return []!
    assert.deepEqual(store.events(chat.id, 0, 0), []);
    assert.deepEqual(store.events(chat.id, e1, 0), []);
    assert.deepEqual(store.events(chat.id, 0, -1), []);
    assert.deepEqual(store.events(chat.id, e1, -1), []);

    // Fail-closed: deleting bound cold-history.sqlite MUST still throw on Store.events (including limit=0 and limit=-1)!
    clearColdHistoryCache();
    const coldPath = mainColdBinding(db)!.database_path;
    fs.unlinkSync(coldPath);
    assert.throws(() => store.events(chat.id, 0, 10), /bound cold-history\.sqlite missing/);
    assert.throws(() => store.events(chat.id, 0, 0), /bound cold-history\.sqlite missing/);
    assert.throws(() => store.events(chat.id, 0, -1), /bound cold-history\.sqlite missing/);
    assert.throws(() => store.events(chat.id, e1, -1), /bound cold-history\.sqlite missing/);
  } finally {
    store.close();
    clearColdHistoryCache();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G125 Win32 64/32-bit st_dev matching: sameFileDev/sameFileIdentity contract + exportSqliteStorage & native archive append/inspect', async () => {
  // 1. Unit contract for sameFileDev & sameFileIdentity
  const py64Dev = '10809866006120086981'; // Real Windows Python 3.14 64-bit st_dev from live G124
  const node32Dev = '73121221'; // Real low 32-bit dwVolumeSerialNumber from Node/libuv
  assert.equal(sameFileDev(py64Dev, node32Dev, 'win32'), true);
  assert.equal(sameFileDev(node32Dev, py64Dev, 'win32'), true);
  assert.equal(sameFileDev(py64Dev, node32Dev, 'linux'), false, 'non-Windows must require exact dev equality');
  // Two distinct 64-bit devs sharing low 32 bits must NEVER match!
  const otherPy64 = String((0x12345678n << 32n) | BigInt(node32Dev));
  assert.equal(sameFileDev(py64Dev, otherPy64, 'win32'), false);
  // Two distinct 32-bit devs must NEVER match!
  assert.equal(sameFileDev(node32Dev, '73121222', 'win32'), false);
  // Empty / non-numeric / mismatched ino must NEVER match!
  assert.equal(sameFileDev('', node32Dev, 'win32'), false);
  assert.equal(sameFileDev('abc', node32Dev, 'win32'), false);
  assert.equal(sameFileIdentity({dev: BigInt(node32Dev), ino: 12345n}, {dev: py64Dev, ino: '12345'}, 'win32'), true);
  assert.equal(sameFileIdentity({dev: BigInt(node32Dev), ino: 12345n}, {dev: py64Dev, ino: '12346'}, 'win32'), false);

  // 2. End-to-end exportSqliteStorage on a sealed .jsonl.cvo with Python-style 64-bit st_dev in history_native_archives
  if (process.platform !== 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g125-stdev-'));
  const dataDir = path.join(root, 'data');
  const archiveDir = path.join(root, 'archive', 'native');
  const exportDir = path.join(root, 'export');
  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(archiveDir, {recursive: true});
  fs.mkdirSync(exportDir, {recursive: true});

  const wsFile = path.join(dataDir, 'workspace.sqlite');
  const db = new DatabaseSync(wsFile);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    HistoryRepository.initialize(db, SCHEMA_SQL);
    db.exec(`CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);`);
    installMainContentBinding(db, true);
    installStorageReferenceRevision(db);
    installNativeArchives(db);

    const rawBytes = Buffer.from('{"type":"session_meta","payload":{"id":"s1"}}\n{"type":"event_msg","payload":{"text":"hello"}}\n', 'utf8');
    const archiveId = sha256('g125-win32-cvo');
    const cvoFile = path.join(archiveDir, `${archiveId}.jsonl.cvo`);
    publishEncodedBuffer(cvoFile, rawBytes, {codec: 'zstd', mode: 'chunked'});

    const realStat = fs.lstatSync(cvoFile, {bigint: true});
    const syntheticPy64Dev = String((0x9604a3b1n << 32n) | (realStat.dev & 0xffffffffn));
    assert.notEqual(syntheticPy64Dev, String(realStat.dev));

    registerNativeArchive(db, {
      archiveId,
      sourceId: 'src-1',
      generation: 'gen-1',
      engine: 'codex',
      profile: '.codex',
      sessionId: 's1',
      file: cvoFile,
      confirmedBytes: rawBytes.length,
      sealed: true,
      sha256: sha256(rawBytes),
      fileIdentity: {dev: syntheticPy64Dev, ino: String(realStat.ino)},
    });

    // Must succeed when stored dev is Python 3.14 64-bit extension of real Win32 32-bit dev!
    const closure = await exportSqliteStorage(db, exportDir, dataDir, Date.now() + 30_000);
    assert.equal(closure.archives.length, 1);
    assert.equal(closure.archives[0].archiveId, archiveId);
    assert.equal(closure.archives[0].sha256, sha256(rawBytes));

    // Tampering low 32 bits of dev MUST STILL fail closed!
    const badLowDev = String((0x9604a3b1n << 32n) | ((realStat.dev + 1n) & 0xffffffffn));
    db.prepare('UPDATE history_native_archives SET file_identity_json=? WHERE archive_id=?').run(
      JSON.stringify({dev: badLowDev, ino: String(realStat.ino)}),
      archiveId,
    );
    const exportDirBad = path.join(root, 'export-bad');
    fs.mkdirSync(exportDirBad, {recursive: true});
    await assert.rejects(
      exportSqliteStorage(db, exportDirBad, dataDir, Date.now() + 30_000),
      /Compressed archive physical identity changed/,
    );

    // Also verify appendNativeArchive + inspectNativeArchiveAppend accept 64-bit dev and reject wrong low32/ino.
    const openArchive = path.join(archiveDir, 'open-g125.jsonl');
    const chunk1 = Buffer.from('{"line":1}\n', 'utf8');
    appendNativeArchive(openArchive, 'open-g125', 0, chunk1);
    const openId = nativeArchiveIdentity(openArchive);
    const openPy64 = String((0x9604a3b1n << 32n) | (BigInt(openId.dev) & 0xffffffffn));
    const chunk2 = Buffer.from('{"line":2}\n', 'utf8');
    const ref2 = appendNativeArchive(openArchive, 'open-g125', chunk1.length, chunk2, {
      expectedFileIdentity: {dev: openPy64, ino: openId.ino},
    });
    const inspected = inspectNativeArchiveAppend(ref2, {
      expectedFileIdentity: {dev: openPy64, ino: openId.ino},
    });
    assert.equal(inspected.status, 'EXACT_APPEND_PRESENT');
    assert.throws(
      () =>
        inspectNativeArchiveAppend(ref2, {
          expectedFileIdentity: {dev: openPy64, ino: String(BigInt(openId.ino) + 1n)},
        }),
      /reconcile file identity differs/,
    );
  } finally {
    db.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});
