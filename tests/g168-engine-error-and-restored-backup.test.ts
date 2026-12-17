import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {zstdCompressSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {formatProgressEventText, progressEventEntry} from '../src/progress-events.ts';
import {progressHeading} from '../ui/progress-presentation.ts';
import {ProgressFeed} from '../ui/result-summary.tsx';
import {conversationHistoryView} from '../src/harness-workflow/conversation-history-view.ts';
import {backupLocalNative, nativeBackupRequirements} from '../src/backup-local-native.ts';
import {prepareCodexNativeFile} from '../src/codex-native-write.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {createTestManagerContext} from './manager-test-context.ts';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function makeFixtureRoot(t: {after: (fn: () => void) => void}) {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'g168-'));
  const cleanups: Array<() => void> = [];
  t.after(() => {
    for (const fn of cleanups.reverse()) {
      try {
        fn();
      } catch {}
    }
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, onCleanup: (fn: () => void) => cleanups.push(fn)};
}

test('G168-01: engine error event with cyberPolicy surfaces English guidance and provider message without duplicate heading', (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const providerMsg =
    'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.';
  const bodyObj = {
    error: {
      message: providerMsg,
      codexErrorInfo: 'cyberPolicy',
      additionalDetails: null,
      misalignment: null,
    },
    willRetry: false,
    threadId: '01a276ac-49be-7671-9562-60e3aaca92ad',
    turnId: '01a27a5b-dbfd-7430-a1ea-70817225f95f',
  };
  const row = {
    seq: 7348228,
    type: 'error',
    title: 'Engine error',
    body: JSON.stringify(bodyObj),
    created_at: '2026-12-15T15:42:49.937Z',
    lastAt: '2026-12-15T15:42:49.937Z',
    repeats: 1,
    runConflict: 0,
  };

  const entry = progressEventEntry(row);
  assert.equal(entry.kind, 'error');
  assert.match(entry.text, /^Engine error \(cyberPolicy\): OpenAI safety filter \(cyberPolicy\) triggered/);
  assert.ok(entry.text.includes(providerMsg));
  assert.equal(progressHeading(entry.title, entry.text), '');

  const html = renderToStaticMarkup(
    React.createElement(ProgressFeed, {
      mode: 'normal',
      events: [{seq: 1, type: 'error', title: 'Engine error', body: bodyObj, createdAt: row.created_at}],
    }),
  );
  assert.ok(html.includes('cyberPolicy'));
  assert.ok(html.includes(providerMsg));

  const store = new Store(path.join(root, 'hv.sqlite'));
  onCleanup(() => store.close());
  const c = store.create({
    title: 'Worker-Codex',
    project: 'DemoProject',
    entity: 'Worker-Codex',
    cwd: root,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
  });
  store.event(c.id, 'error', 'Engine error', bodyObj);
  const hv = conversationHistoryView(store, c.id, {view: 'progress'});
  const evItem = hv.items.find((it: any) => it.semanticKind === 'event');
  assert.ok(evItem);
  assert.match(evItem.text, /cyberPolicy/);
  assert.ok(evItem.text.includes(providerMsg));
});

test('G168-02: generic nested body.error and additionalDetails render cleanly in timeline and ProgressFeed', () => {
  const reconnectBody = {
    error: {
      message: 'Reconnecting... 2/5',
      codexErrorInfo: {responseStreamDisconnected: {httpStatusCode: null}},
      additionalDetails: 'stream disconnected before completion: peer closed connection',
    },
    willRetry: true,
  };
  const txt = formatProgressEventText('Engine error', reconnectBody);
  assert.equal(
    txt,
    'Engine error: Reconnecting... 2/5 (stream disconnected before completion: peer closed connection)',
  );
  assert.equal(progressHeading('Engine error', txt), '');

  assert.equal(formatProgressEventText('Engine error', {error: 'fatal EOF'}), 'Engine error: fatal EOF');

  const html = renderToStaticMarkup(
    React.createElement(ProgressFeed, {
      mode: 'normal',
      events: [{seq: 2, type: 'error', title: 'Engine error', body: reconnectBody, createdAt: '2026-12-15T15:00:00Z'}],
    }),
  );
  assert.ok(html.includes('Reconnecting... 2/5'));
  assert.ok(html.includes('stream disconnected before completion'));
});

test('G168-03: mail turn failing with cyberPolicy surfaces specific hint in conversation error banner', async (t) => {
  const {root, onCleanup} = makeFixtureRoot(t);
  const store = new Store(path.join(root, 'mail-cyber.sqlite'));
  onCleanup(() => store.close());
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const conv = store.create({
    title: 'Worker-Codex',
    project: 'DemoProject',
    entity: 'Worker-Codex',
    cwd: root,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.3-astra',
    effort: 'xhigh',
  });
  const msgId = randomUUID();
  const {message: msg} = store.enqueue(conv.id, msgId, 'Read-only audit', []);
  store.patchMessage(msg.id, {
    role: 'system',
    sender: 'DemoProject/Worker-Dev',
    status: 'accepted',
    nativeTurnId: 'turn-cyber-1',
  });
  store.update(conv.id, {status: 'running'});

  const ctx = createTestManagerContext({
    cfg: {runtime: root, work: root, cache: root, projects: root, userRoot: root, testMode: true} as any,
    store,
    workspaceMail: mail,
    ownerTasks,
  });
  const te = createTurnEngine(ctx);
  await te.finish(conv.id, {
    id: 'turn-cyber-1',
    status: 'failed',
    error: {
      message: 'This content was flagged for possible cybersecurity risk.',
      codexErrorInfo: 'cyberPolicy',
    },
  });

  const after = store.get(conv.id);
  assert.equal(after.status, 'waiting_owner');
  assert.match(after.error || '', /cyberPolicy/);
});

function buildCodexBackupFixture(
  root: string,
  opts: {
    engine?: 'codex' | 'claude';
    withSnapshotIdentity?: boolean;
    withSegments?: boolean;
    mutationCode?: string;
    nonLfBoundary?: boolean;
  } = {},
) {
  const engine = opts.engine ?? 'codex';
  const id = randomUUID();
  const profileDir = path.join(root, 'src-' + id.slice(0, 8));
  const sessDir = path.join(profileDir, engine === 'codex' ? 'sessions' : 'projects');
  fs.mkdirSync(sessDir, {recursive: true});
  const fileName = engine === 'codex' ? `rollout-2026-10-05T13-47-10-${id}.jsonl` : `${id}.jsonl`;
  const filePath = path.join(sessDir, fileName);

  const line1 = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id}}) + '\n', 'utf8');
  const line2 = Buffer.from(
    JSON.stringify({type: 'response_item', payload: {role: 'user', content: [{type: 'input_text', text: 'A'.repeat(2048)}]}}) +
      (opts.nonLfBoundary ? ' ' : '\n'),
    'utf8',
  );
  const original = Buffer.concat([line1, line2]);
  fs.writeFileSync(filePath, original);
  const origStat = fs.statSync(filePath, {bigint: true});
  const origIdentity = {dev: String(origStat.dev), ino: String(origStat.ino), birthtimeNs: String(origStat.birthtimeNs)};

  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE harness_native_sources(data TEXT);
    CREATE TABLE harness_store_meta(key TEXT, value TEXT);
    CREATE TABLE history_artifacts(namespace TEXT, id TEXT, kind TEXT, metadata_json TEXT);
  `);
  db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run(
    'native_source_roots',
    JSON.stringify({version: 1, approvedRoots: {r1: profileDir}}),
  );
  const sourceId = 'src-' + id;
  const headerAnchor = {offset: 0, bytes: line1.length, sha256: sha(line1)};
  const boundaryAnchor = {offset: original.length - 16, bytes: 16, sha256: sha(original.subarray(-16))};
  const snapNs = `native:${engine}:.codex-work:originals`;
  const snapId = `${id}:${sha(original)}`;

  if (opts.withSnapshotIdentity) {
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      snapNs,
      snapId,
      'native_original',
      JSON.stringify({
        coverage: 'exact_copied_file',
        nativeSnapshot: {
          engine,
          profile: '.codex-work',
          sessionId: id,
          sourcePath: filePath,
          sourceBytes: original.length,
          sha256: sha(original),
        },
      }),
    );
  } else if (opts.withSegments) {
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      snapNs,
      snapId,
      'native_original',
      JSON.stringify({
        coverage: 'confirmed_archive_prefix',
        nativeSnapshot: {
          engine,
          profile: '.codex-work',
          sessionId: id,
          sourcePath: filePath,
          sourceBytes: line1.length,
          sha256: sha(line1),
        },
      }),
    );
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      `native:append-bytes:${sourceId}:1`,
      'seg-1',
      'native_original',
      JSON.stringify({
        coverage: 'observed_append',
        nativeAppend: {
          bindingId: sourceId,
          sourceIdentity: origIdentity,
          sourceStartOffset: line1.length,
          sourceEndOffset: original.length,
          bytes: line2.length,
          sha256: sha(line2),
        },
      }),
    );
  }

  db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(
    JSON.stringify({
      id: sourceId,
      rootId: 'r1',
      relativePath: path.relative(profileDir, filePath),
      status: opts.mutationCode ? 'unknown' : 'ready',
      ...(opts.mutationCode ? {unknown: {code: opts.mutationCode, at: '2026-12-13T10:00:00Z'}} : {}),
      identity: {engine, profile: '.codex-work', sessionId: id},
      fileIdentity: origIdentity,
      cursor: {
        // When testing status='unknown' rows, keep cursor.offset < observation.bytes so
        // unknownSourceFullyCovered() does not skip the row and requiredPrefix() is exercised.
        offset: opts.mutationCode ? line1.length : original.length,
        header: headerAnchor,
        boundary: boundaryAnchor,
      },
      observation: {bytes: original.length},
      ...(opts.withSnapshotIdentity || opts.withSegments ? {snapshotArtifact: {namespace: snapNs, id: snapId}} : {}),
    }),
  );

  const requirements = nativeBackupRequirements(db);
  db.close();
  return {id, engine, profileDir, filePath, original, origIdentity, requirements};
}

test('G168-04: backupLocalNative succeeds after Codex .jsonl -> .jsonl.zst -> prepareCodexNativeFile restore + append with new inode (exact snapshot and segment chain)', async (t) => {
  const {root} = makeFixtureRoot(t);
  for (const mode of ['exact', 'segments'] as const) {
    const fx = buildCodexBackupFixture(root, {
      withSnapshotIdentity: mode === 'exact',
      withSegments: mode === 'segments',
    });
    // Simulate Part B compression to .jsonl.zst and removal of original .jsonl
    fs.writeFileSync(fx.filePath + '.zst', zstdCompressSync(fx.original));
    fs.unlinkSync(fx.filePath);
    // Simulate chat resume transparently restoring .jsonl with a brand new inode + birthtimeNs
    const cacheDir = path.join(root, 'cache-' + mode);
    const restored = prepareCodexNativeFile(fx.profileDir, fx.id, cacheDir);
    assert.equal(path.resolve(restored), path.resolve(fx.filePath));
    // Simulate Codex appending new turns after resume (restored-session append scenario)
    const extra = Buffer.from(
      JSON.stringify({type: 'response_item', payload: {role: 'assistant', text: 'New turn after zstd restore'}}) + '\n',
      'utf8',
    );
    fs.appendFileSync(fx.filePath, extra);

    const targetDir = path.join(root, 'target-' + mode);
    const workDir = path.join(root, 'work-' + mode);
    const receipt = await backupLocalNative(
      {id: 'chat-' + mode, nativeId: fx.id, engine: 'codex'} as any,
      {id: '.codex-work', path: fx.profileDir, engine: 'codex'} as any,
      {id: '.codex-work', path: targetDir, engine: 'codex'} as any,
      workDir,
      {deadline: Date.now() + 15000, requirements: fx.requirements},
    );
    assert.equal(receipt.bytes, fx.original.length + extra.length);
    assert.equal(receipt.sha256, sha(Buffer.concat([fx.original, extra])));
  }
});

test('G168-05: backupLocalNative stays strictly fail-closed on inode change if prefix is tampered, unproven, mutated, unknown, non-codex, or non-LF boundary', async (t) => {
  const {root} = makeFixtureRoot(t);
  const rewriteNewInode = (filePath: string, data: Buffer, origId: {ino: string; birthtimeNs: string}) => {
    fs.unlinkSync(filePath);
    fs.writeFileSync(filePath, data);
    const st = fs.statSync(filePath, {bigint: true});
    assert.ok(String(st.ino) !== origId.ino || String(st.birthtimeNs) !== origId.birthtimeNs, 'expected new physical identity');
  };

  // (a) Tampered 1 byte inside prefix (same length!) -> MUST REJECT!
  const fxTamper = buildCodexBackupFixture(root, {withSnapshotIdentity: true});
  assert.equal(fxTamper.requirements.length, 1);
  const tampered = Buffer.from(fxTamper.original);
  const idx = tampered.indexOf('AAAA');
  tampered[idx] = 'B'.charCodeAt(0);
  rewriteNewInode(fxTamper.filePath, tampered, fxTamper.origIdentity);
  await assert.rejects(
    () =>
      backupLocalNative(
        {id: 'c-tamper', nativeId: fxTamper.id, engine: 'codex'} as any,
        {id: '.codex-work', path: fxTamper.profileDir, engine: 'codex'} as any,
        {id: '.codex-work', path: path.join(root, 't-tamper'), engine: 'codex'} as any,
        path.join(root, 'w-tamper'),
        {deadline: Date.now() + 10000, requirements: fxTamper.requirements},
      ),
    /restored source full-range digest differs/i,
  );

  // (b) No snapshotIdentity and no snapshotSegments -> MUST REJECT with identity/bytes differ!
  const fxNoProof = buildCodexBackupFixture(root, {});
  assert.equal(fxNoProof.requirements.length, 1);
  rewriteNewInode(fxNoProof.filePath, fxNoProof.original, fxNoProof.origIdentity);
  await assert.rejects(
    () =>
      backupLocalNative(
        {id: 'c-noproof', nativeId: fxNoProof.id, engine: 'codex'} as any,
        {id: '.codex-work', path: fxNoProof.profileDir, engine: 'codex'} as any,
        {id: '.codex-work', path: path.join(root, 't-noproof'), engine: 'codex'} as any,
        path.join(root, 'w-noproof'),
        {deadline: Date.now() + 10000, requirements: fxNoProof.requirements},
      ),
    /source identity\/bytes differ/i,
  );

  // (c) mutationProofRequired (source_replaced) with changed inode -> MUST REJECT!
  const fxMut = buildCodexBackupFixture(root, {withSnapshotIdentity: true, mutationCode: 'source_replaced'});
  assert.equal(fxMut.requirements.length, 1);
  assert.equal(fxMut.requirements[0].mutationProofRequired, 'source_replaced');
  assert.equal(fxMut.requirements[0].allowRestoredIdentity, undefined);
  rewriteNewInode(fxMut.filePath, fxMut.original, fxMut.origIdentity);
  await assert.rejects(
    () =>
      backupLocalNative(
        {id: 'c-mut', nativeId: fxMut.id, engine: 'codex'} as any,
        {id: '.codex-work', path: fxMut.profileDir, engine: 'codex'} as any,
        {id: '.codex-work', path: path.join(root, 't-mut'), engine: 'codex'} as any,
        path.join(root, 'w-mut'),
        {deadline: Date.now() + 10000, requirements: fxMut.requirements},
      ),
    /source identity\/bytes differ/i,
  );

  // (d) status='unknown' with non-mutation code (e.g. source_missing) -> MUST REJECT!
  const fxUnknown = buildCodexBackupFixture(root, {withSnapshotIdentity: true, mutationCode: 'source_missing'});
  assert.equal(fxUnknown.requirements.length, 1);
  assert.equal(fxUnknown.requirements[0].allowRestoredIdentity, undefined);
  rewriteNewInode(fxUnknown.filePath, fxUnknown.original, fxUnknown.origIdentity);
  await assert.rejects(
    () =>
      backupLocalNative(
        {id: 'c-unknown', nativeId: fxUnknown.id, engine: 'codex'} as any,
        {id: '.codex-work', path: fxUnknown.profileDir, engine: 'codex'} as any,
        {id: '.codex-work', path: path.join(root, 't-unknown'), engine: 'codex'} as any,
        path.join(root, 'w-unknown'),
        {deadline: Date.now() + 10000, requirements: fxUnknown.requirements},
      ),
    /source identity\/bytes differ/i,
  );

  // (e) Non-codex (claude) with changed inode -> MUST REJECT!
  const fxClaude = buildCodexBackupFixture(root, {engine: 'claude', withSnapshotIdentity: true});
  assert.equal(fxClaude.requirements.length, 1);
  assert.equal(fxClaude.requirements[0].allowRestoredIdentity, undefined);
  rewriteNewInode(fxClaude.filePath, fxClaude.original, fxClaude.origIdentity);
  await assert.rejects(
    () =>
      backupLocalNative(
        {id: 'c-claude', nativeId: fxClaude.id, engine: 'claude'} as any,
        {id: '.codex-work', path: fxClaude.profileDir, engine: 'claude'} as any,
        {id: '.codex-work', path: path.join(root, 't-claude'), engine: 'claude'} as any,
        path.join(root, 'w-claude'),
        {deadline: Date.now() + 10000, requirements: fxClaude.requirements},
      ),
    /source identity\/bytes differ/i,
  );

  // (f) Grown file whose verified prefix did NOT end with LF -> MUST REJECT!
  const fxNonLf = buildCodexBackupFixture(root, {withSnapshotIdentity: true, nonLfBoundary: true});
  assert.equal(fxNonLf.requirements.length, 1);
  rewriteNewInode(
    fxNonLf.filePath,
    Buffer.concat([fxNonLf.original, Buffer.from('\n{"ok":true}\n', 'utf8')]),
    fxNonLf.origIdentity,
  );
  await assert.rejects(
    () =>
      backupLocalNative(
        {id: 'c-nonlf', nativeId: fxNonLf.id, engine: 'codex'} as any,
        {id: '.codex-work', path: fxNonLf.profileDir, engine: 'codex'} as any,
        {id: '.codex-work', path: path.join(root, 't-nonlf'), engine: 'codex'} as any,
        path.join(root, 'w-nonlf'),
        {deadline: Date.now() + 10000, requirements: fxNonLf.requirements},
      ),
    /prefix boundary is not LF/i,
  );
});
