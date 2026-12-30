import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {zstdCompressSync} from 'node:zlib';
import {executeUnarchiveCodexSession, unarchiveCodexNativeFileAsync} from '../src/codex-unarchive.ts';
import {prepareCodexNativeFile, prepareCodexNativeFileAsync} from '../src/codex-native-write.ts';
import type {Config} from '../src/config.ts';
import type {CurrentSessionObservation} from '../src/current-session.ts';
import {
  codexHistoryError, confirmedMissing, probeSavedNativeSessionSync, recheckVerifiedReceiptSync, resolveArchivedCodexProfile,
  verifyArchivedCodexSessionAsync, verifyConversationOutgoingHistoryAsync, verifyConversationOutgoingHistorySync,
  verifySavedNativeSessionAsync, verifySavedNativeSessionSync,
} from '../src/native-session-verify.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {inspectRotateSession} from '../src/session-rotate.ts';
import {Store} from '../src/store.ts';
import type {Conversation} from '../src/types.ts';

const id = 'a1234567-89ab-4cde-9012-3456789abcde';
const blocked = {status: 409, notAccepted: true};
const request = {expectedRevision: 'rev', expectedEngine: 'codex', expectedProfile: '.codex', expectedNativeId: id} as const;
const session = {controlRevision: 'rev', execution: {kind: 'saved'}, ownership: {mode: 'saved'}} as CurrentSessionObservation;
const historyError = 'CodexNativeHistoryArchived: archived';

function fixture(t: TestContext, compressed = false, date = '2024-02-29T11-00-00', timestamp = '2025-01-01T01:00:00+02:00') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-unarchive-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const profile = {engine: 'codex' as const, id: '.codex', path: path.join(root, '.codex')};
  const archive = path.join(profile.path, 'archived_sessions');
  const active = path.join(profile.path, 'sessions');
  const name = `rollout-${date}-${id}.jsonl${compressed ? '.zst' : ''}`;
  const file = path.join(archive, name);
  const dest = path.join(active, '2024', '02', '29', name);
  fs.mkdirSync(archive, {recursive: true});
  const lines = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id, timestamp}}) + '\n{}\n');
  const bytes = compressed ? zstdCompressSync(lines) : lines;
  fs.writeFileSync(file, bytes);
  const restore = () => unarchiveCodexNativeFileAsync(profile.path, id);
  const cfg = {userRoot: root, databasePath: path.join(root, 'workspace.sqlite')} as Config;
  const chat = {engine: 'codex', profile: profile.id, nativeId: id} as Conversation;
  return {root, profile, archive, active, name, file, dest, bytes, restore, cfg, chat};
}

for (const compressed of [false, true]) {
  const format = compressed ? 'jsonl.zst' : 'jsonl';
  test(format + ' in the Codex archive is unavailable for resume and is never confirmed missing', async t => {
    const {profile, cfg, chat, file, root} = fixture(t, compressed);
    const expected = {available: false, reason: 'archived', detail: 'Saved codex session is archived in archived_sessions.',
      archivedFilePath: file, archivedProfileId: profile.id};
    const error = {status: 409, nativeHistory: true, code: 'CodexNativeHistoryArchived',
      message: 'CodexNativeHistoryArchived: session is in archived_sessions; restore it or start a new session'};
    const verified = await verifyArchivedCodexSessionAsync(profile, id);
    assert.ok(verified.available);
    assert.equal(verified.receipt.filePath, file);
    assert.equal(recheckVerifiedReceiptSync(verified.receipt).available, false);
    for (const result of [verifySavedNativeSessionSync(profile, id), await verifySavedNativeSessionAsync(profile, id)]) {
      assert.deepEqual(result, expected);
      assert.equal(confirmedMissing(result), false);
      assert.ok(!result.available);
      assert.throws(() => { throw codexHistoryError(result); }, error);
    }
    assert.throws(() => prepareCodexNativeFile(profile.path, id, root), error);
    await assert.rejects(prepareCodexNativeFileAsync(profile.path, id, root), error);
    const opened = t.mock.method(fs, 'openSync');
    const streamed = t.mock.method(fs, 'createReadStream');
    assert.deepEqual(probeSavedNativeSessionSync(profile, id), expected);
    assert.deepEqual(verifyConversationOutgoingHistorySync(chat, cfg), expected);
    assert.deepEqual(await verifyConversationOutgoingHistoryAsync(chat, cfg), expected);
    assert.equal(opened.mock.callCount(), 0);
    assert.equal(streamed.mock.callCount(), 0);
  });

  test(format + ' restore preserves bytes and updates only matching rows in direct state databases', async t => {
    const {profile, file, dest, bytes, restore} = fixture(t, compressed);
    const dbFile = path.join(profile.path, 'state_5.sqlite');
    let db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE threads(id TEXT, archived INTEGER, archived_at INTEGER, rollout_path TEXT)');
    for (const key of [id.toUpperCase(), 'other']) db.prepare('INSERT INTO threads VALUES(?,1,123,?)').run(key, file);
    db.close();
    fs.copyFileSync(dbFile, path.join(profile.path, 'state_6.sqlite'));
    fs.mkdirSync(path.join(profile.path, 'state_dir.sqlite'));
    fs.writeFileSync(path.join(profile.path, 'state_empty.sqlite'), '');
    const moved = await restore();
    assert.equal(moved.fromPath, file);
    assert.equal(moved.toPath, dest);
    assert.equal(moved.compressed, compressed);
    assert.equal(moved.stateDbUpdatedCount, 2);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readFileSync(dest), bytes);
    assert.ok(recheckVerifiedReceiptSync(moved.receipt).available);
    assert.ok((await verifySavedNativeSessionAsync(profile, id)).available);
    db = new DatabaseSync(dbFile, {readOnly: true});
    try {
      const read = db.prepare('SELECT archived, archived_at, rollout_path FROM threads WHERE id = ?');
      assert.deepEqual({...read.get(id.toUpperCase())}, {archived: 0, archived_at: null, rollout_path: dest});
      assert.deepEqual({...read.get('other')}, {archived: 1, archived_at: 123, rollout_path: file});
    } finally { db.close(); }
  });

  test(format + ' legacy filename uses the UTC date from the verified header without a state database', async t => {
    const {restore, active, name} = fixture(t, compressed, 'legacy');
    const moved = await restore();
    assert.equal(moved.toPath, path.join(active, '2024', '12', '31', name));
    assert.equal(moved.stateDbUpdatedCount, 0);
  });
}

test('active storage takes precedence, including invalid active candidates, and cannot be overwritten', async t => {
  const {profile, file, dest, bytes, restore, active, name, root} = fixture(t);
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.copyFileSync(file, dest);
  fs.writeFileSync(file, 'invalid');
  assert.ok(verifySavedNativeSessionSync(profile, id).available);
  assert.equal(prepareCodexNativeFile(profile.path, id, root), dest);
  assert.ok((await verifySavedNativeSessionAsync(profile, id)).available);
  fs.writeFileSync(file, bytes);
  for (const issue of ['exists', 'invalid', 'ambiguous']) {
    if (issue === 'invalid') fs.writeFileSync(dest, 'invalid');
    if (issue === 'ambiguous') fs.copyFileSync(file, path.join(active, name));
    const before = fs.readFileSync(dest);
    await assert.rejects(restore(), blocked);
    assert.deepEqual(fs.readFileSync(dest), before);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
});

for (const issue of ['wrong id', 'corrupt', 'bad zst', 'duplicate', 'duplicate zst', 'conflict', 'archive link', 'nested link', 'profile link']) {
  test('Codex archive rejects ' + issue, async t => {
    const {root, profile, archive, file, bytes, restore} = fixture(t, issue.endsWith('zst'));
    if (issue === 'wrong id') fs.writeFileSync(file, bytes.toString().replace(id, id.toUpperCase()));
    if (issue === 'corrupt') fs.appendFileSync(file, '{');
    if (issue === 'bad zst') fs.writeFileSync(file, 'corrupt');
    if (issue.startsWith('duplicate')) fs.copyFileSync(file, path.join(archive, 'rollout-copy-' + path.basename(file)));
    if (issue === 'conflict') fs.writeFileSync(file + '.zst', zstdCompressSync(Buffer.concat([bytes, Buffer.from('{}')])));
    if (issue === 'nested link') fs.symlinkSync(root, path.join(archive, 'other'), 'junction');
    if (issue === 'archive link' || issue === 'profile link') {
      const dir = issue === 'archive link' ? archive : profile.path;
      fs.renameSync(dir, dir + '-real');
      fs.symlinkSync(dir + '-real', dir, 'junction');
    }
    for (const result of [verifySavedNativeSessionSync(profile, id), await verifySavedNativeSessionAsync(profile, id),
      await verifyArchivedCodexSessionAsync(profile, id)]) {
      assert.ok(!result.available);
      assert.equal(result.reason, issue.startsWith('duplicate') ? 'ambiguous' : 'invalid');
      assert.equal(confirmedMissing(result), false);
    }
    if (['wrong id', 'corrupt', 'bad zst'].includes(issue)) {
      const probe = probeSavedNativeSessionSync(profile, id);
      assert.ok(!probe.available && probe.reason === 'archived');
    }
    await assert.rejects(restore(), blocked);
    assert.equal(fs.existsSync(file), true);
  });
}

test('unarchive refuses invalid roots, UUIDs, impossible calendar dates and symlinked destination components', async t => {
  const {profile, active, root, restore, file} = fixture(t);
  await assert.rejects(unarchiveCodexNativeFileAsync('.codex', id), blocked);
  await assert.rejects(unarchiveCodexNativeFileAsync(profile.path, '../' + id), blocked);
  await assert.rejects(fixture(t, false, '2026-02-31T12-00-00').restore(), blocked);
  await assert.rejects(fixture(t, true, 'legacy', '2026-02-31T10:00:00Z').restore(), blocked);
  await assert.rejects(fixture(t, false, 'legacy', '2026-01-01T10:00:00').restore(), blocked);
  await assert.rejects(fixture(t, false, 'legacy', '../outside').restore(), blocked);
  fs.mkdirSync(active);
  fs.symlinkSync(root, path.join(active, '2024'), 'junction');
  await assert.rejects(restore(), blocked);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(path.join(root, '02')), false);
});

for (const code of ['EXDEV', 'ENOTSUP']) {
  test('verified exclusive copy supports ' + code + ' without replacing a competing destination', async t => {
    const {restore, file, dest, bytes} = fixture(t, true);
    const second = fixture(t);
    const link = fs.promises.link;
    t.mock.method(fs.promises, 'link', async (src: string, target: string) => {
      if (src === second.file) fs.writeFileSync(target, 'winner', {flag: 'wx'});
      if (code === 'EXDEV' && src !== file && src !== second.file) return link(src, target);
      throw Object.assign(Error(code), {code});
    });
    await restore();
    assert.deepEqual(fs.readFileSync(dest), bytes);
    assert.equal(fs.existsSync(file), false);
    await assert.rejects(second.restore(), blocked);
    assert.equal(fs.readFileSync(second.dest, 'utf8'), 'winner');
    assert.deepEqual(fs.readFileSync(second.file), second.bytes);
  });
}

test('source stamp change at promotion and a replaced destination both preserve the archive', async t => {
  const {profile, file, restore, dest} = fixture(t);
  await assert.rejects(unarchiveCodexNativeFileAsync(profile.path, id, async () => fs.appendFileSync(file, '{}\n')), blocked);
  assert.equal(fs.existsSync(dest), false);
  const link = fs.promises.link;
  t.mock.method(fs.promises, 'link', async (src: string, target: string) => {
    await link(src, target);
    fs.unlinkSync(target);
    fs.writeFileSync(target, 'other');
  });
  await assert.rejects(restore(), blocked);
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'other');
});

test('a changing source aborts an exclusive copy and removes the partial file', async t => {
  const {file, dest, restore} = fixture(t);
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'link', async () => { throw Object.assign(Error('Cross-volume'), {code: 'EXDEV'}); });
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    const fd = await open(...args);
    if (args[1] === 'wx') fs.appendFileSync(file, '{}\n');
    return fd;
  });
  await assert.rejects(restore(), blocked);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), []);
});

test('an unreadable state database keeps the source available for retry', async t => {
  const {profile, file, dest, bytes, restore} = fixture(t);
  fs.writeFileSync(path.join(profile.path, 'state_5.sqlite'), 'corrupt database');
  await assert.rejects(restore(), blocked);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.existsSync(dest), false);
});

test('failed archive removal rolls back state updates and leaves the original retryable', async t => {
  const {profile, file, bytes, dest, restore} = fixture(t);
  const db = new DatabaseSync(path.join(profile.path, 'state_5.sqlite'));
  try {
    db.exec('CREATE TABLE threads(id TEXT, archived INTEGER, archived_at INTEGER, rollout_path TEXT)');
    db.prepare('INSERT INTO threads VALUES(?,1,123,?)').run(id, file);
    const unlink = fs.unlinkSync;
    const stub = t.mock.method(fs, 'unlinkSync', (target: fs.PathLike) => {
      if (target !== file) unlink(target);
    });
    await assert.rejects(restore(), blocked);
    stub.mock.restore();
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(db.prepare('SELECT archived FROM threads').get()?.archived, 1);
    assert.equal((await restore()).stateDbUpdatedCount, 1);
  } finally { db.close(); }
});

test('a session moved to the archive after validation is fenced without reading its contents again', t => {
  const {profile, file, dest} = fixture(t);
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  fs.renameSync(file, dest);
  const verified = verifySavedNativeSessionSync(profile, id);
  assert.ok(verified.available);
  fs.renameSync(dest, file);
  const read = t.mock.method(fs, 'readFileSync');
  const now = recheckVerifiedReceiptSync(verified.receipt);
  assert.ok(!now.available && now.reason === 'archived' && !confirmedMissing(now));
  assert.equal(read.mock.callCount(), 0);
});

function lane(t: TestContext, data: Partial<Conversation> = {}) {
  const f = fixture(t);
  const store = new Store(f.cfg.databasePath!);
  const {id: chatId} = store.create({...f.chat, cwd: f.root, status: 'failed', error: historyError, ...data});
  const params = {cfg: f.cfg, store, chatId, request, isBusy: () => false,
    closeIdleAgent: async () => false, readCurrentSession: async () => session};
  return {...f, params, store, chatId};
}

test('a canonical source archive reports its own shared chats but cannot be restored from another profile', async t => {
  const {params, store, chatId, root, profile, name, bytes} = lane(t, {entity: 'Agent'});
  try {
    const source = '.codex-source';
    const sourceRoot = path.join(root, source);
    fs.renameSync(profile.path, sourceRoot);
    fs.mkdirSync(profile.path);
    const chat = store.update(chatId, {canonicalBinding: JSON.stringify([root, id, source])});
    const other = store.create({cwd: root, engine: 'codex', profile: source, nativeId: id});
    store.create({cwd: root, engine: 'codex', profile: chat.profile, nativeId: id});
    assert.equal(resolveArchivedCodexProfile(chat, params.cfg), undefined);
    const view = inspectRotateSession({...params, chat, busy: false, session});
    assert.equal(view.current.archivedInCodex, true);
    assert.equal(view.current.effectiveProfile, source);
    assert.deepEqual(view.current.sharedWithChatIds, [other.id]);
    assert.equal(view.canUnarchive, false);
    const closeIdleAgent = t.mock.fn(async () => false);
    await assert.rejects(executeUnarchiveCodexSession({...params, closeIdleAgent}), blocked);
    assert.equal(closeIdleAgent.mock.callCount(), 0);
    assert.deepEqual(fs.readFileSync(path.join(sourceRoot, 'archived_sessions', name)), bytes);
    assert.deepEqual(store.get(chatId), chat);
  } finally { store.close(); }
});

test('losing optional archive display metadata never enables file removal or bypasses restore validation', async t => {
  const {store, params, file, chatId} = lane(t);
  try {
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (target === file && !options) fs.unlinkSync(file);
      return lstat(target, options);
    });
    const view = inspectRotateSession({...params, chat: store.get(chatId), busy: false, session});
    assert.equal(view.current.archivedInCodex, true);
    assert.equal(view.current.fileBytes, null);
    assert.equal(view.current.fileAgeDays, null);
    assert.equal(view.current.canRemoveFile, false);
    await assert.rejects(executeUnarchiveCodexSession(params), blocked);
  } finally { store.close(); }
});

for (const status of ['waiting_owner', 'paused_by_owner', 'failed'] as const) {
  test('file restoration preserves ' + status + ' and errors unrelated to recovery', async t => {
    const error = status === 'failed' ? 'Other failure' : historyError;
    const {params, store, file} = lane(t, {status, error});
    try {
      const result = await executeUnarchiveCodexSession(params);
      assert.equal(result.conversation.status, status);
      assert.equal(result.conversation.error, error);
      assert.equal(result.queuedInputsPending, false);
      assert.equal(fs.existsSync(file), false);
    } finally { store.close(); }
  });
}

test('managed close allows its own revision change and recovery retains unstarted inputs', async t => {
  const {params, store, chatId} = lane(t);
  try {
    store.enqueue(chatId, 'queued-input', 'Continue', []);
    let closed = false;
    const result = await executeUnarchiveCodexSession({...params, closeIdleAgent: async () => closed = true,
      readCurrentSession: async () => closed ? {...session, controlRevision: 'closed'}
        : {...session, ownership: {mode: 'managed', reason: 'Own agent'}}});
    assert.equal(result.queuedInputsPending, true);
    assert.equal(result.conversation.status, 'idle');
    assert.equal(result.conversation.error, '');
    assert.equal(store.message('queued-input')?.status, 'queued');
  } finally { store.close(); }
});

test('owner Stop survives file restoration and keeps the failed queue held', async t => {
  const {params, store, chatId} = lane(t);
  try {
    const stops = new OwnerStopStore(store);
    const resultStop = stops.transitionLane(chatId, {scope: 'lane', targetId: chatId, expectedRevision: 0,
      operationId: 'stop-before-restore', action: 'stop', at: '2026-01-01T00:00:00Z'});
    assert.equal(resultStop.status, 'applied');
    const stop = store.get(chatId).ownerStop;
    assert.ok(stop?.stopped);
    store.enqueue(chatId, 'queued-input', 'Keep', []);
    const result = await executeUnarchiveCodexSession(params);
    assert.deepEqual(result.conversation.ownerStop, stop);
    assert.equal(result.conversation.status, 'paused_by_owner');
    assert.equal(result.conversation.error, '');
    assert.equal(result.queuedInputsPending, false);
  } finally { store.close(); }
});

test('restoring a released failed chat moves the file without clearing the failure or resuming inputs', async t => {
  const {params, store, chatId, file, dest, bytes} = lane(t, {released: true, status: 'failed'});
  try {
    store.enqueue(chatId, 'queued-input', 'Keep', []);
    const result = await executeUnarchiveCodexSession(params);
    assert.equal(result.conversation.released, true);
    assert.equal(result.conversation.status, 'failed');
    assert.equal(result.conversation.error, historyError);
    assert.equal(result.queuedInputsPending, false);
    assert.equal(store.message('queued-input')?.status, 'queued');
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(fs.readFileSync(dest), bytes);
  } finally { store.close(); }
});

for (const issue of ['external_run', 'unknown', 'revision', 'Stop', 'identity', 'queue']) {
  test('restore checks ' + issue + ' after publication before removing the source', async t => {
    const {store, params, chatId, file, dest, bytes} = lane(t);
    try {
      await assert.rejects(executeUnarchiveCodexSession({...params, readCurrentSession: async () => {
        if (!fs.existsSync(dest)) return session;
        if (issue === 'revision') return {...session, controlRevision: 'changed'};
        if (issue === 'external_run' || issue === 'unknown') return {...session, execution: {...session.execution, kind: issue}};
        if (issue === 'identity') store.update(chatId, {profile: '.codex-other'});
        if (issue === 'Stop') store.update(chatId, {status: 'paused_by_owner'});
        if (issue === 'queue') {
          store.enqueue(chatId, 'in-flight', 'Hold', []);
          store.patchMessage('in-flight', {status: 'sending'});
        }
        return session;
      }}), blocked);
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.equal(fs.existsSync(dest), false);
      assert.equal(store.get(chatId).error, historyError);
    } finally { store.close(); }
  });
}

test('transaction receipt verification catches a last-moment change and keeps the chat failed', async t => {
  const {store, params, chatId, dest} = lane(t);
  try {
    const transaction = store.transaction.bind(store);
    t.mock.method(store, 'transaction', (fn: () => unknown) => {
      if (fs.existsSync(dest)) fs.appendFileSync(dest, '{}\n');
      return transaction(fn);
    });
    await assert.rejects(executeUnarchiveCodexSession(params), blocked);
    assert.equal(store.get(chatId).status, 'failed');
    assert.equal(store.get(chatId).error, historyError);
  } finally { store.close(); }
});

test('unarchive enforces expected identity and revision before shutdown and releases the lock on rejection', async t => {
  const {params, store, file} = lane(t);
  try {
    for (const patch of [{expectedRevision: ''}, {expectedRevision: 'old'}, {expectedProfile: '.codex-other'},
      {expectedNativeId: id.toUpperCase()}, {expectedEngine: 'claude' as const}]) {
      await assert.rejects(executeUnarchiveCodexSession({...params, request: {...request, ...patch},
        closeIdleAgent: async () => assert.fail('Unexpected close')}), blocked);
    }
    const first = executeUnarchiveCodexSession(params);
    await assert.rejects(executeUnarchiveCodexSession(params), {...blocked, message: /already in progress/});
    assert.equal(fs.existsSync(file), true);
    await first;
  } finally { store.close(); }
});

for (const issue of ['external_run', 'unknown', 'ownership', 'takeover', 'Stop', 'policy', 'binding', 'revision', 'hygiene', 'busy']) {
  test('restore rechecks ' + issue + ' after idle agent shutdown before writing files', async t => {
    const {params, store, chatId, file} = lane(t);
    try {
      let closed = false;
      const after = structuredClone(session);
      if (issue === 'external_run' || issue === 'unknown') after.execution.kind = issue;
      if (issue === 'ownership') after.ownership.mode = 'unknown';
      if (issue === 'takeover') after.ownership.mode = 'managed';
      if (issue === 'revision') after.controlRevision = 'changed';
      if (issue === 'policy') after.policy = {control: {autoContinue: true}} as CurrentSessionObservation['policy'];
      await assert.rejects(executeUnarchiveCodexSession({...params,
        readCurrentSession: async () => closed ? after : session, isBusy: () => closed && issue === 'busy',
        assertNoHygieneBarrier: () => { if (closed && issue === 'hygiene') throw Object.assign(Error('Busy'), blocked); },
        closeIdleAgent: async () => {
          closed = true;
          if (issue === 'Stop') store.update(chatId, {status: 'paused_by_owner'});
          if (issue === 'binding') store.update(chatId, {canonicalBinding: 'changed'});
        },
      }), blocked);
      assert.ok(closed);
      assert.equal(fs.existsSync(file), true);
      assert.equal(store.get(chatId).error, historyError);
    } finally { store.close(); }
  });
}

test('execution and projection refuse busy, remote, running, reconciling, audit and uncertain lanes', async t => {
  const {params, store, chatId, file} = lane(t);
  try {
    const audit = {status: 'stopping'} as Conversation['activeAudit'];
    const original = store.get(chatId);
    for (const change of [{status: 'running'}, {status: 'reconciling'}, {activeAudit: audit},
      {executionHostId: 'remote'}, {engine: 'claude'}, {nativeId: null}] as Partial<Conversation>[]) {
      const chat = store.update(chatId, {...original, executionHostId: undefined, activeAudit: null, ...change});
      const view = inspectRotateSession({...params, chat, busy: false, session});
      assert.ok(!view.canUnarchive);
      await assert.rejects(executeUnarchiveCodexSession(params), blocked);
    }
    store.update(chatId, {...original, executionHostId: undefined, activeAudit: null});
    for (const kind of ['external_run', 'unknown'] as const) {
      const obs = {...session, execution: {...session.execution, kind}};
      assert.equal(inspectRotateSession({...params, chat: original, busy: false, session: obs}).canUnarchive, false);
      await assert.rejects(executeUnarchiveCodexSession({...params, readCurrentSession: async () => obs}), blocked);
    }
    assert.equal(fs.existsSync(file), true);
  } finally { store.close(); }
});
