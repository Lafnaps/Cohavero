import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {createZstdCompress, zstdCompressSync} from 'node:zlib';
import {DatabaseSync} from 'node:sqlite';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {backupLocalNative, nativeBackupRequirements} from '../src/backup-local-native.ts';
import {backupNativeHistory, exportBackup} from '../src/backup.ts';
import {conversationNativeFile, resolveConversationNativeSource} from '../src/native-read.ts';
import {observeCurrentSession, projectCurrentPolicy} from '../src/current-session.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {projectLaneView} from '../src/lane-view.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {hasUnsettledMessages} from '../src/workflow/execution-identity.ts';
import {incomingLaneAdmission} from '../src/incoming-admission.ts';
import {resolveSameTaskOwnerId} from '../src/same-task-authority.ts';
import {captureResultPublication} from '../src/result-publication.ts';
import {safeAutoReconcileSettledChats} from '../src/safe-reconcile.ts';
import {ProjectOverview} from '../ui/projects.tsx';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const SOURCE_ID = 'aaaa1111bbbb2222cccc3333dddd4444';
const PROFILE = '.codex';

function makeSegmentFixture(
  t: any,
  opts: {
    coverage?: 'exact_copied_file' | 'confirmed_archive_prefix' | 'partial';
    appendTail?: Buffer;
    gapByte?: number;
    tamperOffset?: number;
    truncateBy?: number;
    wrongAppendIno?: boolean;
    unknownMutationCode?: string;
    includeHeaderAnchor?: boolean;
    appendOuterCoverage?: string;
    appendInnerCoverage?: string;
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g157-backup-seg-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const sourceRoot = path.join(dir, 'source');
  const sessionDir = path.join(sourceRoot, 'sessions', '2026', '10', '14');
  fs.mkdirSync(sessionDir, {recursive: true});
  const file = path.join(sessionDir, `rollout-2026-10-14T23-48-22-${SESSION_ID}.jsonl`);

  const seg0 = Buffer.from(
    JSON.stringify({type: 'session_meta', payload: {id: SESSION_ID}}) +
      '\n' +
      JSON.stringify({type: 'event', seq: 0, pad: 'a'.repeat(6000)}) +
      '\n',
  );
  const seg1 = Buffer.from(JSON.stringify({type: 'event', seq: 1, pad: 'b'.repeat(3000)}) + '\n');
  const seg2 = Buffer.from(JSON.stringify({type: 'event', seq: 2, pad: 'c'.repeat(2500)}) + '\n');
  const seg3 = Buffer.from(JSON.stringify({type: 'event', seq: 3, pad: 'd'.repeat(5000)}) + '\n');
  const covered = Buffer.concat([seg0, seg1, seg2, seg3]);
  let fullRaw = opts.appendTail ? Buffer.concat([covered, opts.appendTail]) : Buffer.from(covered);
  if (opts.truncateBy && opts.truncateBy > 0) {
    fullRaw = fullRaw.subarray(0, fullRaw.length - opts.truncateBy);
  }
  if (typeof opts.tamperOffset === 'number') {
    fullRaw = Buffer.from(fullRaw);
    fullRaw[opts.tamperOffset] ^= 0x01;
  }
  const compressed = zstdCompressSync(fullRaw);
  fs.writeFileSync(file + '.zst', compressed);

  const fileIdentity = {dev: '9911', ino: '445566', birthtimeNs: '1760471302000000000'};
  const row: any = {
    id: SOURCE_ID,
    identity: {engine: 'codex', profile: PROFILE, sessionId: SESSION_ID},
    rootId: 'fixture',
    relativePath: path.basename(file),
    fileIdentity,
    snapshotArtifact: {namespace: 'fixture-originals', id: 'snap-0'},
    cursor: {
      offset: covered.length,
      header: {offset: 0, bytes: 4096, sha256: sha(covered.subarray(0, 4096))},
      boundary: {offset: covered.length - 4096, bytes: 4096, sha256: sha(covered.subarray(-4096))},
    },
  };
  if (opts.unknownMutationCode) {
    row.supersededBy = 'next-src-g157';
    row.unknown = {code: opts.unknownMutationCode, reason: 'synthetic test'};
  }

  const snapMeta = {
    coverage: opts.coverage ?? 'exact_copied_file',
    nativeSnapshot: {
      engine: 'codex',
      profile: PROFILE,
      sessionId: SESSION_ID,
      sourcePath: file,
      sourceBytes: seg0.length,
      sha256: sha(seg0),
      storage: {logicalBytes: seg0.length, logicalSha256: sha(seg0)},
    },
  };

  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE harness_native_sources(data TEXT);' +
      'CREATE TABLE harness_store_meta(key TEXT,value TEXT);' +
      'CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);',
  );
  db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(JSON.stringify(row));
  db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run(
    'native_source_roots',
    JSON.stringify({version: 1, approvedRoots: {fixture: sessionDir}}),
  );
  db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
    row.snapshotArtifact.namespace,
    row.snapshotArtifact.id,
    'native_original',
    JSON.stringify(snapMeta),
  );

  const appends = [
    {idx: 1, buf: seg1, offset: seg0.length},
    {idx: 2, buf: seg2, offset: seg0.length + seg1.length + (opts.gapByte || 0)},
    {idx: 3, buf: seg3, offset: seg0.length + seg1.length + seg2.length},
  ];
  for (const a of appends) {
    const start = a.offset;
    const end = a.offset + a.buf.length;
    const appendIdentity =
      opts.wrongAppendIno && a.idx === 2 ? {...fileIdentity, ino: '999999'} : fileIdentity;
    const meta: any = {
      coverage: a.idx === 2 && opts.appendOuterCoverage !== undefined ? opts.appendOuterCoverage : 'observed_append',
      nativeAppend: {
        bindingId: SOURCE_ID,
        sourceStartOffset: start,
        sourceEndOffset: end,
        bytes: a.buf.length,
        sha256: sha(a.buf),
        sourceIdentity: appendIdentity,
        coverage: a.idx === 2 && opts.appendInnerCoverage !== undefined ? opts.appendInnerCoverage : 'observed_append',
        storage: {logicalBytes: a.buf.length, logicalSha256: sha(a.buf)},
      },
    };
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      `native:append-bytes:${SOURCE_ID}:${String(start).padStart(16, '0')}-${String(end).padStart(16, '0')}`,
      `append-${a.idx}`,
      'native_original',
      JSON.stringify(meta),
    );
  }

  let requirements;
  try {
    requirements = nativeBackupRequirements(db);
  } finally {
    db.close();
  }

  return {
    dir,
    sourceRoot,
    targetRoot: path.join(dir, 'target'),
    file,
    covered,
    fullRaw,
    compressed,
    requirements,
    seg0Len: seg0.length,
    seg2Offset: seg0.length + seg1.length,
  };
}

async function runBackup(f: ReturnType<typeof makeSegmentFixture>) {
  return backupLocalNative(
    {id: 'g157-conv', engine: 'codex', profile: PROFILE, nativeId: SESSION_ID} as any,
    {id: PROFILE, engine: 'codex', path: f.sourceRoot} as any,
    {id: PROFILE, engine: 'codex', path: f.targetRoot} as any,
    path.join(f.dir, 'receipts'),
    {deadline: Date.now() + 15000, requirements: f.requirements},
  );
}

test('G157-1: snapshotArtifact + contiguous observed_append chain proves grown .jsonl.zst identity', async (t) => {
  // Exact coverage with exact_copied_file
  const exact = makeSegmentFixture(t, {coverage: 'exact_copied_file'});
  assert.equal(exact.requirements.length, 1);
  assert.equal(exact.requirements[0].snapshotIdentity, undefined);
  assert.equal(exact.requirements[0].snapshotSegments?.length, 4);
  const res1 = await runBackup(exact);
  assert.equal(res1.files[0].format, 'jsonl.zst');
  assert.equal(res1.files[0].decodedBytes, exact.fullRaw.length);
  assert.equal(res1.files[0].decodedSha256, sha(exact.fullRaw));
  assert.equal(res1.sha256, sha(exact.compressed));

  // confirmed_archive_prefix + valid LF-terminated appended tail + mutationProofRequired
  const tail = Buffer.from(JSON.stringify({type: 'event', seq: 4, note: 'appended-after-last-sync'}) + '\n');
  const grown = makeSegmentFixture(t, {
    coverage: 'confirmed_archive_prefix',
    appendTail: tail,
    unknownMutationCode: 'source_prefix_or_boundary_mismatch',
  });
  assert.equal(grown.requirements[0].snapshotSegments?.length, 4);
  assert.equal(grown.requirements[0].mutationProofRequired, 'source_prefix_or_boundary_mismatch');
  const res2 = await runBackup(grown);
  assert.equal(res2.files[0].format, 'jsonl.zst');
  assert.equal(res2.files[0].decodedBytes, grown.fullRaw.length);
  assert.equal(res2.files[0].decodedSha256, sha(grown.fullRaw));
});

test('G157-2: snapshotSegments chain fails closed on gap, segment tampering, truncation, non-LF tail, wrong identity, or partial coverage', async (t) => {
  const gap = makeSegmentFixture(t, {gapByte: 1});
  assert.equal(gap.requirements[0].snapshotSegments, undefined);
  await assert.rejects(runBackup(gap), /lacks complete identity proof/);

  const wrongIdentity = makeSegmentFixture(t, {wrongAppendIno: true});
  assert.equal(wrongIdentity.requirements[0].snapshotSegments, undefined);
  await assert.rejects(runBackup(wrongIdentity), /lacks complete identity proof/);

  const partial = makeSegmentFixture(t, {coverage: 'partial'});
  assert.equal(partial.requirements[0].snapshotSegments, undefined);
  await assert.rejects(runBackup(partial), /lacks complete identity proof/);

  // G157-R1-03: contradictory outer/inner coverage MUST be rejected in both permutations
  const conflictOuterRetained = makeSegmentFixture(t, {
    appendOuterCoverage: 'retained_range',
    appendInnerCoverage: 'observed_append',
  });
  assert.equal(conflictOuterRetained.requirements[0].snapshotSegments, undefined);
  await assert.rejects(runBackup(conflictOuterRetained), /lacks complete identity proof/);

  const conflictInnerRetained = makeSegmentFixture(t, {
    appendOuterCoverage: 'observed_append',
    appendInnerCoverage: 'retained_range',
  });
  assert.equal(conflictInnerRetained.requirements[0].snapshotSegments, undefined);
  await assert.rejects(runBackup(conflictInnerRetained), /lacks complete identity proof/);

  // G157-R2-01: status='unknown' WITHOUT an independent full archive MUST NOT waive the
  // requirement when the closing append segment carries contradictory coverage metadata
  for (const [outerCov, innerCov] of [
    ['retained_range', 'observed_append'],
    ['observed_append', 'retained_range'],
  ] as const) {
    const unknownDir = fs.mkdtempSync(path.join(os.tmpdir(), 'g157-unknown-cov-'));
    t.after(() => fs.rmSync(unknownDir, {recursive: true, force: true}));
    const sessionDir = path.join(unknownDir, 'sessions');
    fs.mkdirSync(sessionDir, {recursive: true});
    const rawFile = path.join(sessionDir, `rollout-2026-10-14T23-48-22-${SESSION_ID}.jsonl`);
    const seg0 = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id: SESSION_ID}}) + '\n' + 'x'.repeat(5000) + '\n');
    const seg1 = Buffer.from('y'.repeat(5000) + '\n');
    const full = Buffer.concat([seg0, seg1]);
    const fileIdentity = {dev: '11', ino: '22', birthtimeNs: '33'};
    const db = new DatabaseSync(':memory:');
    db.exec(
      'CREATE TABLE harness_native_sources(data TEXT);' +
        'CREATE TABLE harness_store_meta(key TEXT,value TEXT);' +
        'CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);',
    );
    db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run(
      'native_source_roots',
      JSON.stringify({version: 1, approvedRoots: {fixture: sessionDir}}),
    );
    db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(
      JSON.stringify({
        id: SOURCE_ID,
        status: 'unknown',
        unknown: {code: 'source_replaced', reason: 'test'},
        identity: {engine: 'codex', profile: PROFILE, sessionId: SESSION_ID},
        rootId: 'fixture',
        relativePath: path.basename(rawFile),
        fileIdentity,
        snapshotArtifact: {namespace: 'orig', id: 's0'},
        cursor: {
          offset: full.length,
          header: {offset: 0, bytes: 4096, sha256: sha(full.subarray(0, 4096))},
          boundary: {offset: full.length - 4096, bytes: 4096, sha256: sha(full.subarray(-4096))},
        },
      }),
    );
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      'orig',
      's0',
      'native_original',
      JSON.stringify({
        coverage: 'exact_copied_file',
        nativeSnapshot: {
          engine: 'codex',
          profile: PROFILE,
          sessionId: SESSION_ID,
          sourcePath: rawFile,
          sourceBytes: seg0.length,
          sha256: sha(seg0),
        },
      }),
    );
    db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
      `native:append-bytes:${SOURCE_ID}:${seg0.length}`,
      'a1',
      'native_original',
      JSON.stringify({
        coverage: outerCov,
        nativeAppend: {
          bindingId: SOURCE_ID,
          sourceStartOffset: seg0.length,
          sourceEndOffset: full.length,
          bytes: seg1.length,
          sha256: sha(seg1),
          sourceIdentity: fileIdentity,
          coverage: innerCov,
        },
      }),
    );
    let reqs;
    try {
      reqs = nativeBackupRequirements(db);
    } finally {
      db.close();
    }
    assert.equal(reqs.length, 1, `Conflicting (${outerCov}/${innerCov}) append MUST NOT waive unknown source requirement`);
    assert.equal(reqs[0].snapshotSegments, undefined);
  }

  // Offset 4500 is strictly inside seg0 and outside both header [0..4096) and boundary [len-4096..len)
  const tamperSeg0 = makeSegmentFixture(t, {tamperOffset: 4500});
  await assert.rejects(runBackup(tamperSeg0), /decoded identity\/anchor differs/);

  // Offset 9500 is strictly inside seg2 and outside both header [0..4096) and boundary [len-4096..len)
  const tamperSeg2 = makeSegmentFixture(t, {tamperOffset: 9500});
  await assert.rejects(runBackup(tamperSeg2), /decoded identity\/anchor differs/);

  const truncated = makeSegmentFixture(t, {truncateBy: 64});
  await assert.rejects(runBackup(truncated), /decoded identity\/anchor differs/);

  const noLfTail = makeSegmentFixture(t, {appendTail: Buffer.from('{"incomplete":true}')});
  await assert.rejects(runBackup(noLfTail), /decoded identity\/anchor differs/);
});

test('G157-3: Store message_journal helpers preserve exact semantics and hot paths never invoke store.messages()', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.db.exec('CREATE TABLE IF NOT EXISTS dispatcher_meta(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const project = 'Perf-' + randomUUID();
  mail.sync([{project, entity: 'Advisor', charter: 'Advisor.md', cwd: '.'} as any]);

  const c = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'Advisor',
    nativeId: 'perf-native-1',
    autoContinue: true,
  });

  // Populate historical turns + an active turn + a streaming assistant draft + a queued message
  const u1 = randomUUID();
  store.enqueue(c.id, u1, 'First owner prompt', []);
  store.patchMessage(u1, {status: 'completed', completionPending: false, nativeTurnId: 't-1'});
  const a1 = randomUUID();
  store.reply(c.id, a1, 'First assistant reply');
  store.patchMessage(a1, {status: 'completed', nativeTurnId: 't-1'});

  const u2 = randomUUID();
  store.enqueue(c.id, u2, 'Second owner prompt', []);
  store.patchMessage(u2, {status: 'accepted', nativeTurnId: 't-2'});
  const task = tasks.create(c.id, 'perf-task-1', 'Perf Task', 'Verify zero full-history scans');
  tasks.bind(c.id, u2);
  store.patchMessage(u2, {taskId: task.id});

  // Add a live streaming assistant draft (must NOT poison non-assistant pending/queued checks)
  const draftId = randomUUID();
  store.reply(c.id, draftId, 'streaming chunk...');
  store.patchMessage(draftId, {status: 'streaming', nativeTurnId: 't-2'}, {draft: true});

  // Add a queued message and a steered message on t-2
  const steerId = randomUUID();
  store.enqueue(c.id, steerId, 'Mid-turn steer', [], {deliveryMode: 'immediate'});
  store.patchMessage(steerId, {status: 'steered_completed', taskId: task.id, nativeTurnId: 't-2'});

  const q1 = randomUUID();
  store.enqueue(c.id, q1, 'Queued follow-up', [], {
    role: 'system',
    sender: 'AgentWorkspace · task',
    taskId: task.id,
  });

  // Parity checks BEFORE forbidding store.messages()
  const all = store.messages(c.id);
  assert.equal(store.hasActiveOrQueuedMessage(c.id), true);
  assert.equal(store.hasQueuedMessage(c.id), true);
  assert.equal(store.hasQueuedMessage(c.id, q1), true);
  assert.equal(store.hasQueuedMessage(c.id, u1), false);
  assert.equal(store.queuedMessageMetadata(c.id).map((m) => m.id).join(','), q1);
  assert.equal(store.pendingInputMetadata(c.id).map((m) => m.id).join(','), u2);
  assert.equal(store.pendingInputMetadata(c.id, true).map((m) => m.id).join(','), `${u2},${q1}`);
  assert.equal(store.anyPendingControlMetadata(c.id)?.id, u2);
  assert.equal(store.hasConfirmedSteerForTurn(c.id, task.id, 't-2'), true);
  assert.equal(store.hasConfirmedSteerForTurn(c.id, task.id, 't-999'), false);
  const uncertain = store.uncertainMessages(c.id);
  assert.equal(uncertain.length, 1);
  assert.equal(uncertain[0].id, u2);
  assert.equal(uncertain[0].text, 'Second owner prompt');
  const u2Rowid = store.messageRowid(c.id, u2);
  assert.ok(u2Rowid !== null && u2Rowid > 0);
  const afterU2 = store.messageMetadataAfter(c.id, u2Rowid!);
  const stripBody = (m: any) => {
    const {text: _t, attachments: _a, displayText: _d, ...meta} = m;
    return meta;
  };
  const expectedAfterU2 = all.slice(all.findIndex((m) => m.id === u2) + 1).map(stripBody);
  assert.deepEqual(afterU2, expectedAfterU2, 'messageMetadataAfter MUST match effective draft-overlaid metadata');
  assert.equal(afterU2[0].id, draftId);
  assert.equal(afterU2[0].status, 'streaming', 'Draft status override MUST be reflected');
  assert.equal(afterU2[0].nativeTurnId, 't-2', 'Draft nativeTurnId override MUST be reflected');
  const lastOwner = store.findLastMessageMetadataWithRowid(
    c.id,
    (m) => m.role === 'user' && !m.sender && !m.workId,
  );
  assert.equal(lastOwner?.message.id, steerId);
  assert.deepEqual(
    store.messageControlSummary(c.id),
    all.map((m) => [m.id, m.status, m.nativeTurnId, m.completionPending, m.taskId, m.workId]),
  );

  // Set up running execution state so captureResultPublication & incomingLaneAdmission run deep paths
  store.update(c.id, {
    status: 'running',
    activeTaskId: task.id,
    executionBinding: {
      engine: c.engine,
      profile: c.profile,
      nativeSessionId: c.nativeId!,
      executionHostId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: c.id,
      nativeSessionId: c.nativeId!,
      inputId: u2,
      turnId: 't-2',
      phase: 'running',
      startStatus: 'known',
      startedAt: new Date().toISOString(),
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });

  // Spy on store.messages: hot paths MUST NOT call it!
  const originalMessages = store.messages.bind(store);
  let fullScanCalls = 0;
  (store as any).messages = (...args: any[]) => {
    fullScanCalls++;
    return (originalMessages as any)(...args);
  };

  assert.equal(hasUnsettledMessages(store, c.id), true);
  const admission = incomingLaneAdmission(store, c.id, {});
  assert.equal(admission.allowed, false);
  assert.equal(admission.code, 'BUSY');

  const sameOwner = resolveSameTaskOwnerId({
    input: store.activeInput(c.id),
    task: mail.get(task.id),
    conversation: store.get(c.id),
    store,
    workspaceMail: mail,
    laneStopDecision: () => null,
  });
  assert.equal(sameOwner, u2);

  // Cancel queued q1 so captureResultPublication passes cleanly after active input
  store.patchMessage(q1, {status: 'cancelled'});
  // Remove q1? Wait: cancelled system message without matching taskDispatch isn't allowed after active;
  // test captureResultPublication with clean post-u2 messages on a second chat.
  const c2 = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'Advisor',
    nativeId: 'perf-native-2',
    autoContinue: true,
  });
  const pubInput = randomUUID();
  store.enqueue(c2.id, pubInput, 'Publish file please', []);
  store.patchMessage(pubInput, {status: 'accepted', nativeTurnId: 'pub-turn-1'});
  const pubTask = tasks.create(c2.id, 'perf-pub-1', 'Pub Task', 'Publish');
  tasks.bind(c2.id, pubInput);
  store.patchMessage(pubInput, {taskId: pubTask.id});
  store.update(c2.id, {
    status: 'running',
    activeTaskId: pubTask.id,
    executionBinding: {
      engine: c2.engine,
      profile: c2.profile,
      nativeSessionId: c2.nativeId!,
      executionHostId: null,
    },
    currentExecution: {
      version: 1,
      conversationId: c2.id,
      nativeSessionId: c2.nativeId!,
      inputId: pubInput,
      turnId: 'pub-turn-1',
      phase: 'running',
      startStatus: 'known',
      startedAt: new Date().toISOString(),
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  const pubSnap = captureResultPublication(store, c2.id, mail.get(pubTask.id));
  assert.equal(pubSnap.publicationBinding?.inputId, pubInput);
  assert.equal(pubSnap.ownerInputId, pubInput);

  // Test safeAutoReconcileSettledChats on a settled reconciling chat
  const c3 = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'Advisor',
    nativeId: 'perf-native-3',
  });
  const rIn = randomUUID();
  store.enqueue(c3.id, rIn, 'Done question', []);
  store.patchMessage(rIn, {status: 'completed', completionPending: false, nativeTurnId: 'r-t1'});
  const rOut = randomUUID();
  store.reply(c3.id, rOut, 'Done answer');
  store.patchMessage(rOut, {status: 'completed', nativeTurnId: 'r-t1'});
  store.update(c3.id, {status: 'reconciling', error: 'transient'});
  // G157-R1-02: safeAutoReconcileSettledChats MUST NOT treat a completed->streaming draft as a completed reply
  const c4 = store.create({
    engine: 'codex',
    profile: 'private',
    cwd: '.',
    project,
    entity: 'Advisor',
    nativeId: 'perf-native-4',
  });
  const r4In = randomUUID();
  store.enqueue(c4.id, r4In, 'Draft turn question', []);
  store.patchMessage(r4In, {status: 'completed', completionPending: false, nativeTurnId: 'r4-t1'});
  const r4Draft = randomUUID();
  store.reply(c4.id, r4Draft, 'Initial reply');
  store.patchMessage(r4Draft, {status: 'streaming', nativeTurnId: 'r4-t1'}, {draft: true});
  store.update(c4.id, {status: 'reconciling', error: 'transient'});

  const reconciled = safeAutoReconcileSettledChats(
    store,
    mail,
    tasks,
    () => false,
    () => false,
    () => false,
  );
  assert.deepEqual([...reconciled].sort(), [c3.id, c4.id].sort());
  assert.equal(store.get(c3.id).status, 'completed');
  assert.equal(
    store.get(c4.id).status,
    'idle',
    'Streaming draft overriding completed journal row MUST NOT settle reconciling chat to completed',
  );

  assert.equal(fullScanCalls, 0, 'Hot paths MUST NOT trigger full store.messages() scans');
});

test('G157-4: ProjectOverview entity card displays active audit label for ready states while preserving failed/needs_check/attention labels', () => {
  const now = new Date().toISOString();
  const needsCheckSpec: any = {
    id: 'e-check',
    project: 'P-COH',
    entity: 'NeedsCheck',
    title: 'NeedsCheck',
    description: 'Server error',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-check'}},
  };
  const readyServerSpec: any = {
    id: 'e-ready',
    project: 'P-COH',
    entity: 'ReadyServer',
    title: 'ReadyServer',
    description: 'Ready lane with currentSession',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-ready'}},
  };
  const quotaSpec: any = {
    id: 'e-quota',
    project: 'P-COH',
    entity: 'QuotaWait',
    title: 'QuotaWait',
    description: 'Waiting for quota',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-quota'}},
  };
  const pausedExternalSpec: any = {
    id: 'e-ext-paused',
    project: 'P-COH',
    entity: 'PausedExternal',
    title: 'PausedExternal',
    description: 'Stopped on external event',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-ext-paused'}},
  };
  const waitingColleaguesSpec: any = {
    id: 'e-colleagues',
    project: 'P-COH',
    entity: 'WaitColleagues',
    title: 'WaitColleagues',
    description: 'Normal waiting on colleagues',
    lastEngine: 'codex',
    defaultEngine: 'codex',
    engines: {codex: {profile: '.codex', sessionId: 'nat-colleagues'}},
  };
  const project = {
    id: 'P-COH',
    name: 'Cohavero',
    description: 'Test project',
    registered: true,
    available: true,
    entities: [
      {project: 'P-COH', entity: 'Advisor', title: 'Advisor', description: 'Advisor'},
      {project: 'P-COH', entity: 'Reviewer', title: 'Reviewer', description: 'Reviewer'},
      {project: 'P-COH', entity: 'Blocked', title: 'Blocked', description: 'Waiting for decision'},
      needsCheckSpec,
      readyServerSpec,
      quotaSpec,
      pausedExternalSpec,
      waitingColleaguesSpec,
    ],
  };
  const needsCheckChat: any = {
    id: 'chat-check',
    project: 'P-COH',
    entity: 'NeedsCheck',
    title: 'NeedsCheck',
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.2-astra',
    nativeId: 'nat-check',
    status: 'failed',
    error: 'Process exited with code 1',
    updatedAt: now,
    activeAudit: {
      auditId: 'aud-4',
      status: 'running',
      engine: 'gemini',
      model: 'gemini-4-neon',
      modelLabel: 'Gemini Hidden Check',
      round: 1,
      maxRounds: 2,
      initiator: 'owner',
      startedAt: now,
    },
  };
  const needsCheckBaseSession = observeCurrentSession({
    spec: needsCheckSpec,
    conversation: needsCheckChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(needsCheckChat, eligibilityDecision('READY')),
  });
  needsCheckChat.currentSession = {
    ...needsCheckBaseSession,
    laneView: projectLaneView(needsCheckBaseSession, needsCheckChat),
  };
  assert.equal(needsCheckChat.currentSession.laneView.runState, 'needs_check');
  assert.equal(needsCheckChat.currentSession.laneView.ownerRequired, false);

  const readyServerChat: any = {
    id: 'chat-ready',
    project: 'P-COH',
    entity: 'ReadyServer',
    title: 'ReadyServer',
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.2-astra',
    nativeId: 'nat-ready',
    status: 'completed',
    updatedAt: now,
    activeAudit: {
      auditId: 'aud-5',
      status: 'running',
      engine: 'gemini',
      model: 'gemini-pro-orchestrator-argon',
      modelLabel: 'Argon Ready',
      round: 1,
      maxRounds: 2,
      initiator: 'owner',
      startedAt: now,
    },
  };
  const readyBaseSession = observeCurrentSession({
    spec: readyServerSpec,
    conversation: readyServerChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(readyServerChat, eligibilityDecision('READY')),
  });
  readyServerChat.currentSession = {
    ...readyBaseSession,
    laneView: projectLaneView(readyBaseSession, readyServerChat),
  };
  assert.equal(readyServerChat.currentSession.laneView.runState, 'idle');

  // G157-R2-02: server waiting_quota, paused external wait, and normal waiting_children
  const quotaChat: any = {
    id: 'chat-quota',
    project: 'P-COH',
    entity: 'QuotaWait',
    title: 'QuotaWait',
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.2-astra',
    nativeId: 'nat-quota',
    status: 'waiting_quota',
    updatedAt: now,
    activeAudit: {
      auditId: 'aud-6',
      status: 'running',
      engine: 'gemini',
      model: 'gemini-4-neon',
      modelLabel: 'Audit Quota Hidden',
      round: 1,
      maxRounds: 2,
      initiator: 'owner',
      startedAt: now,
    },
  };
  const quotaBase = observeCurrentSession({
    spec: quotaSpec,
    conversation: quotaChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(quotaChat, eligibilityDecision('READY')),
  });
  quotaChat.currentSession = {
    ...quotaBase,
    laneView: projectLaneView(quotaBase, quotaChat),
  };
  assert.equal(quotaChat.currentSession.laneView.runState, 'waiting_children');
  assert.equal(quotaChat.currentSession.laneView.label, 'Waiting for quota');

  const pausedExternalChat: any = {
    id: 'chat-ext-paused',
    project: 'P-COH',
    entity: 'PausedExternal',
    title: 'PausedExternal',
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.2-astra',
    nativeId: 'nat-ext-paused',
    status: 'waiting_owner',
    ownerStop: {stopped: true, revision: 'stop-1', scope: 'lane', updatedAt: now},
    updatedAt: now,
    activeAudit: {
      auditId: 'aud-7',
      status: 'running',
      engine: 'gemini',
      model: 'gemini-4-neon',
      modelLabel: 'Audit External Hidden',
      round: 1,
      maxRounds: 2,
      initiator: 'owner',
      startedAt: now,
    },
  };
  const pausedExtBase = observeCurrentSession({
    spec: pausedExternalSpec,
    conversation: pausedExternalChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(pausedExternalChat, eligibilityDecision('OWNER_LANE_STOP')),
  });
  pausedExternalChat.currentSession = {
    ...pausedExtBase,
    laneView: projectLaneView(pausedExtBase, pausedExternalChat, undefined, {
      taskWait: {
        version: 1,
        kind: 'external',
        taskId: 't-ext-1',
        label: 'Waiting for external event',
        reason: 'Waiting for shift handover',
      },
    }),
  };
  assert.equal(pausedExternalChat.currentSession.laneView.runState, 'waiting_children');
  assert.equal(pausedExternalChat.currentSession.laneView.paused, true);
  assert.equal(pausedExternalChat.currentSession.laneView.label, 'Stopped · waiting for external event');

  const colleaguesChat: any = {
    id: 'chat-colleagues',
    project: 'P-COH',
    entity: 'WaitColleagues',
    title: 'WaitColleagues',
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-6.2-astra',
    nativeId: 'nat-colleagues',
    status: 'waiting_children',
    updatedAt: now,
    activeAudit: {
      auditId: 'aud-8',
      status: 'running',
      engine: 'gemini',
      model: 'gemini-pro-orchestrator-argon',
      modelLabel: 'Colleagues Audit',
      round: 1,
      maxRounds: 2,
      initiator: 'agent',
      startedAt: now,
    },
  };
  const colleaguesBase = observeCurrentSession({
    spec: waitingColleaguesSpec,
    conversation: colleaguesChat,
    active: null,
    observedAt: now,
    localHostId: 'h',
    managed: true,
    managedRunning: false,
    policy: projectCurrentPolicy(colleaguesChat, eligibilityDecision('READY')),
  });
  colleaguesChat.currentSession = {
    ...colleaguesBase,
    laneView: projectLaneView(colleaguesBase, colleaguesChat),
  };
  assert.equal(colleaguesChat.currentSession.laneView.runState, 'waiting_children');
  assert.equal(colleaguesChat.currentSession.laneView.paused, false);

  const chats = [
    {
      id: 'chat-adv',
      project: 'P-COH',
      entity: 'Advisor',
      engine: 'gemini',
      profile: '.gemini',
      model: 'gemini-4-neon',
      status: 'completed',
      updatedAt: now,
      activeAudit: {
        auditId: 'aud-1',
        status: 'running',
        engine: 'codex',
        model: 'gpt-6.2-astra',
        modelLabel: 'GPT-6.2-Astra',
        round: 1,
        maxRounds: 2,
        initiator: 'agent',
        startedAt: now,
      },
    },
    {
      id: 'chat-rev',
      project: 'P-COH',
      entity: 'Reviewer',
      engine: 'codex',
      profile: 'private',
      model: 'gpt-6.2-astra',
      status: 'idle',
      updatedAt: now,
      activeAudit: {
        auditId: 'aud-2',
        status: 'stopping',
        engine: 'gemini',
        model: 'gemini-4-neon',
        modelLabel: 'Gemini 4 Neon',
        round: 1,
        maxRounds: 2,
        initiator: 'owner',
        startedAt: now,
      },
    },
    {
      id: 'chat-blk',
      project: 'P-COH',
      entity: 'Blocked',
      engine: 'codex',
      profile: 'private',
      model: 'gpt-6.2-astra',
      status: 'failed',
      error: 'Owner review required',
      updatedAt: now,
      activeAudit: {
        auditId: 'aud-3',
        status: 'running',
        engine: 'gemini',
        model: 'gemini-4-neon',
        modelLabel: 'Gemini 4 Neon',
        round: 1,
        maxRounds: 2,
        initiator: 'owner',
        startedAt: now,
      },
    },
    needsCheckChat,
    readyServerChat,
    quotaChat,
    pausedExternalChat,
    colleaguesChat,
  ];
  const html = renderToStaticMarkup(
    createElement(ProjectOverview, {
      project,
      chats,
      workSummary: {},
      onEntity: () => {},
      onChat: () => {},
      onOpen: () => {},
      api: async () => ({}),
      post: async () => ({}),
    }),
  );
  assert.match(html, /Audit · GPT-6\.2-Astra/, 'Running audit on completed lane must show Audit · modelLabel');
  assert.match(html, /Stopping audit/, 'Stopping audit on idle lane must show Stopping audit');
  assert.doesNotMatch(html, /Audit · Gemini 4 Neon/, 'Failed lane must keep its primary status label over activeAudit');
  // G157-R1-04: server currentSession.laneView needs_check (treeKind='checking', ownerRequired=false) MUST NOT be hidden
  assert.match(html, /Error · check needed/, 'Server needs_check label MUST stay visible during active audit');
  assert.doesNotMatch(html, /Audit · Gemini Hidden Check/, 'Active audit MUST NOT hide server needs_check error label');
  assert.match(html, /Audit · Argon Ready/, 'Ready server lane with active audit MUST display audit label');
  // G157-R2-02: quota wait and paused external wait MUST stay visible; normal waiting_children shows audit label
  assert.match(html, /Waiting for quota/, 'Quota wait label MUST stay visible during active audit');
  assert.doesNotMatch(html, /Audit · Audit Quota Hidden/, 'Active audit MUST NOT hide quota wait label');
  assert.match(html, /Stopped · waiting for external event/, 'Paused external wait label MUST stay visible during active audit');
  assert.doesNotMatch(html, /Audit · Audit External Hidden/, 'Active audit MUST NOT hide paused external wait label');
  assert.match(html, /Audit · Colleagues Audit/, 'Normal unpaused waiting_children lane with active audit MUST show audit label');
});

test('G157-5 (R1-01): end-to-end exportBackup accepts verified .jsonl.zst for mutationProofRequired missing .jsonl and rejects tampered segment', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g157-export-e2e-'));
  let store: Store | null = null;
  t.after(() => {
    try {
      store?.close();
    } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  });

  const cfg: any = {
    testMode: false,
    work: path.join(dir, 'work'),
    runtime: path.join(dir, 'runtime'),
    assets: path.join(dir, 'assets'),
    userRoot: path.join(dir, 'users'),
    cache: path.join(dir, 'cache'),
    projects: path.join(dir, 'projects'),
    kit: path.join(dir, 'kit'),
    databasePath: path.join(dir, 'data', 'workspace.sqlite'),
  };
  for (const d of [cfg.work, cfg.runtime, cfg.assets, cfg.userRoot, cfg.cache, cfg.projects, cfg.kit, path.dirname(cfg.databasePath)]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(path.join(cfg.assets, 'index.html'), 'g157-ui');

  const profileDir = path.join(cfg.userRoot, PROFILE);
  const sessionDir = path.join(profileDir, 'sessions', '2026', '10', '14');
  fs.mkdirSync(sessionDir, {recursive: true});
  fs.writeFileSync(path.join(profileDir, 'auth.json'), JSON.stringify({tokens: {access_token: 'fixture'}}));

  const file = path.join(sessionDir, `rollout-2026-10-14T23-48-22-${SESSION_ID}.jsonl`);
  const seg0 = Buffer.from(
    JSON.stringify({type: 'session_meta', payload: {id: SESSION_ID}}) +
      '\n' +
      JSON.stringify({type: 'event', seq: 0, pad: 'a'.repeat(6000)}) +
      '\n',
  );
  const seg1 = Buffer.from(JSON.stringify({type: 'event', seq: 1, pad: 'b'.repeat(5500)}) + '\n');
  const fullRaw = Buffer.concat([seg0, seg1]);
  fs.writeFileSync(file + '.zst', zstdCompressSync(fullRaw));

  store = new Store(cfg.databasePath);
  store.create({
    engine: 'codex',
    profile: PROFILE,
    cwd: dir,
    nativeId: SESSION_ID,
  });

  // Register superseded native source (triggers mutationProofRequired in exportBackup final check)
  const fileIdentity = {dev: '777', ino: '888', birthtimeNs: '1760471302000000000'};
  const srcRow = {
    id: SOURCE_ID,
    identity: {engine: 'codex', profile: PROFILE, sessionId: SESSION_ID},
    rootId: 'codex-sessions',
    relativePath: path.basename(file),
    fileIdentity,
    supersededBy: 'next-gen-src',
    unknown: {code: 'source_prefix_or_boundary_mismatch', reason: 'rotated'},
    snapshotArtifact: {namespace: 'g157-originals', id: 'snap-e2e'},
    cursor: {
      offset: fullRaw.length,
      header: {offset: 0, bytes: 4096, sha256: sha(fullRaw.subarray(0, 4096))},
      boundary: {offset: fullRaw.length - 4096, bytes: 4096, sha256: sha(fullRaw.subarray(-4096))},
    },
  };
  store.db.exec('CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  store.db
    .prepare('INSERT OR REPLACE INTO harness_store_meta(key,value) VALUES(?,?)')
    .run('native_source_roots', JSON.stringify({version: 1, approvedRoots: {'codex-sessions': sessionDir}}));
  store.db
    .prepare('INSERT INTO harness_native_sources(id,data) VALUES(?,?)')
    .run(SOURCE_ID, JSON.stringify(srcRow));
  const origDir = path.join(path.dirname(cfg.databasePath), 'native-originals');
  fs.mkdirSync(origDir, {recursive: true});
  const snapBlob = path.join(origDir, 'snap-e2e.bin');
  const appendBlob = path.join(origDir, 'append-e2e-1.bin');
  fs.writeFileSync(snapBlob, seg0);
  fs.writeFileSync(appendBlob, seg1);
  store.db
    .prepare('INSERT INTO history_artifacts(namespace,id,kind,metadata_json) VALUES(?,?,?,?)')
    .run(
      'g157-originals',
      'snap-e2e',
      'native_original',
      JSON.stringify({
        coverage: 'exact_copied_file',
        nativeSnapshot: {
          file: snapBlob,
          engine: 'codex',
          profile: PROFILE,
          sessionId: SESSION_ID,
          sourcePath: file,
          sourceBytes: seg0.length,
          sha256: sha(seg0),
        },
      }),
    );
  store.db
    .prepare('INSERT INTO history_artifacts(namespace,id,kind,metadata_json) VALUES(?,?,?,?)')
    .run(
      `native:append-bytes:${SOURCE_ID}:${seg0.length}`,
      'append-e2e-1',
      'native_original',
      JSON.stringify({
        coverage: 'observed_append',
        nativeAppend: {
          file: appendBlob,
          bindingId: SOURCE_ID,
          sourceStartOffset: seg0.length,
          sourceEndOffset: fullRaw.length,
          bytes: seg1.length,
          sha256: sha(seg1),
          sourceIdentity: fileIdentity,
          coverage: 'observed_append',
        },
      }),
    );

  // Positive E2E exportBackup: MUST succeed including backup.ts final mutationProofRequired check
  const exported = await exportBackup(cfg, store);
  const restoreMap = JSON.parse(fs.readFileSync(path.join(exported.root, 'restore-map.json'), 'utf8'));
  assert.equal(restoreMap.localNative.length, 1);
  assert.equal(restoreMap.localNative[0].files[0].format, 'jsonl.zst');
  assert.equal(restoreMap.localNative[0].files[0].decodedBytes, fullRaw.length);
  assert.equal(restoreMap.localNative[0].files[0].decodedSha256, sha(fullRaw));

  // Negative E2E exportBackup: tamper 1 byte in middle (outside header/boundary anchors) -> MUST fail
  const tampered = Buffer.from(fullRaw);
  tampered[5000] ^= 0x01;
  fs.writeFileSync(file + '.zst', zstdCompressSync(tampered));
  await assert.rejects(() => exportBackup(cfg, store), /decoded identity\/anchor differs/);
});

test('G157-6 (R1-05): backupNativeHistory streams compressed transcripts whose decoded size exceeds 256 MiB viewing cap', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g157-large-zst-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const userRoot = path.join(dir, 'users');
  const cacheDir = path.join(dir, 'cache');
  const exportRoot = path.join(dir, 'export');
  const profileDir = path.join(userRoot, PROFILE);
  const sessionDir = path.join(profileDir, 'sessions', '2026', '10', '14');
  fs.mkdirSync(sessionDir, {recursive: true});
  fs.mkdirSync(cacheDir, {recursive: true});
  fs.mkdirSync(exportRoot, {recursive: true});

  const largeSessionId = '11111111-1111-4111-8111-111111111999';
  const rawFile = path.join(sessionDir, `rollout-2026-10-14T23-48-22-${largeSessionId}.jsonl`);
  const zstFile = rawFile + '.zst';

  // Stream-generate > 260 MiB of highly compressible JSONL directly into .jsonl.zst (O(1) RAM)
  const headerLine = Buffer.from(JSON.stringify({type: 'session_meta', payload: {id: largeSessionId}}) + '\n');
  const repeatLine = Buffer.from(JSON.stringify({type: 'event', payload: 'z'.repeat(1024 * 1024 - 64)}) + '\n');
  const repeatCount = 265; // > 264 MiB decoded (> 256 MiB readableNativeFile cap)

  const fullHash = createHash('sha256');
  const zstd = createZstdCompress();
  const out = fs.createWriteStream(zstFile);
  const done = new Promise<void>((resolve, reject) => {
    out.on('finish', resolve);
    out.on('error', reject);
    zstd.on('error', reject);
  });
  zstd.pipe(out);

  const writeChunk = async (buf: Buffer) => {
    fullHash.update(buf);
    if (!zstd.write(buf)) {
      await new Promise<void>((resolve) => zstd.once('drain', resolve));
    }
  };
  await writeChunk(headerLine);
  let decodedBytes = headerLine.length;
  for (let i = 0; i < repeatCount; i++) {
    await writeChunk(repeatLine);
    decodedBytes += repeatLine.length;
  }
  zstd.end();
  await done;
  const decodedSha256 = fullHash.digest('hex');
  assert.ok(decodedBytes > 264 * 1024 * 1024, `Expected >264 MiB decoded, got ${decodedBytes}`);

  const cfg: any = {userRoot, cache: cacheDir};
  const conv: any = {
    id: 'large-conv',
    engine: 'codex',
    profile: PROFILE,
    nativeId: largeSessionId,
  };
  const allProfiles: any[] = [{id: PROFILE, engine: 'codex', path: profileDir, hasLogin: true, model: '', effort: ''}];

  // Viewing projection path MUST still enforce its 256 MiB viewing cap
  assert.throws(() => conversationNativeFile(cfg, conv), /maxOutputLength|length|buffer|limit/i);

  // Projection-free resolver locates the compressed file without reading/decompressing it
  const located = resolveConversationNativeSource(cfg, conv);
  assert.equal(located.profile, PROFILE);
  assert.equal(located.compressed, true);
  assert.equal(located.file, zstFile);

  // End-to-end backupNativeHistory streams through backupLocalNative cleanly with exact decoded identity
  const requirement = {
    engine: 'codex',
    profile: PROFILE,
    nativeId: largeSessionId,
    file: rawFile,
    bytes: decodedBytes,
    fileIdentity: {dev: '1', ino: '1', birthtimeNs: '1'},
    anchors: [{offset: 0, bytes: 4096, sha256: sha(Buffer.concat([headerLine, repeatLine]).subarray(0, 4096))}],
    snapshotIdentity: {bytes: decodedBytes, sha256: decodedSha256},
  };
  const receipt = await backupNativeHistory(cfg, conv, allProfiles, exportRoot, {
    deadline: Date.now() + 60000,
    requirements: [requirement],
  });
  assert.equal(receipt.files[0].format, 'jsonl.zst');
  assert.equal(receipt.files[0].decodedBytes, decodedBytes);
  assert.equal(receipt.files[0].decodedSha256, decodedSha256);
});

test('G157-7 (R2-03): overlapping initial snapshot (partial mid-line tail) + first observed_append proves compressed .jsonl.zst and rejects overlap tamper', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g157-overlap-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  const sourceRoot = path.join(dir, 'source');
  const sessionDir = path.join(sourceRoot, 'sessions', '2026', '10', '14');
  fs.mkdirSync(sessionDir, {recursive: true});
  const file = path.join(sessionDir, `rollout-2026-10-14T23-48-22-${SESSION_ID}.jsonl`);

  // Initial snapshot captured while line #2 was mid-write (partialTail = 40 bytes without LF)
  const completePrefix = Buffer.from(
    JSON.stringify({type: 'session_meta', payload: {id: SESSION_ID}}) +
      '\n' +
      JSON.stringify({type: 'event', seq: 0, pad: 'p'.repeat(5500)}) +
      '\n',
  );
  const line2 = Buffer.from(JSON.stringify({type: 'event', seq: 1, body: 'completed-after-snapshot-' + 'q'.repeat(3000)}) + '\n');
  const partialTailLen = 40;
  const initialSnapshotBytes = Buffer.concat([completePrefix, line2.subarray(0, partialTailLen)]);
  const line3 = Buffer.from(JSON.stringify({type: 'event', seq: 2, pad: 'r'.repeat(4500)}) + '\n');

  // Later the file finished line #2 + appended line #3; native-incremental recorded observed_append
  // starting from cursor.offset === completePrefix.length (overlapping the 40-byte partial tail!)
  const append1Bytes = Buffer.concat([line2, line3]);
  const fullRaw = Buffer.concat([completePrefix, append1Bytes]);
  fs.writeFileSync(file + '.zst', zstdCompressSync(fullRaw));

  const fileIdentity = {dev: '333', ino: '444', birthtimeNs: '1760471302000000000'};
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE harness_native_sources(data TEXT);' +
      'CREATE TABLE harness_store_meta(key TEXT,value TEXT);' +
      'CREATE TABLE history_artifacts(namespace TEXT,id TEXT,kind TEXT,metadata_json TEXT);',
  );
  db.prepare('INSERT INTO harness_store_meta VALUES(?,?)').run(
    'native_source_roots',
    JSON.stringify({version: 1, approvedRoots: {fixture: sessionDir}}),
  );
  db.prepare('INSERT INTO harness_native_sources VALUES(?)').run(
    JSON.stringify({
      id: SOURCE_ID,
      identity: {engine: 'codex', profile: PROFILE, sessionId: SESSION_ID},
      rootId: 'fixture',
      relativePath: path.basename(file),
      fileIdentity,
      snapshotArtifact: {namespace: 'fixture-originals', id: 'snap-partial-line'},
      cursor: {
        offset: fullRaw.length,
        header: {offset: 0, bytes: 4096, sha256: sha(fullRaw.subarray(0, 4096))},
        boundary: {offset: fullRaw.length - 4096, bytes: 4096, sha256: sha(fullRaw.subarray(-4096))},
      },
    }),
  );
  db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
    'fixture-originals',
    'snap-partial-line',
    'native_original',
    JSON.stringify({
      coverage: 'exact_copied_file',
      nativeSnapshot: {
        engine: 'codex',
        profile: PROFILE,
        sessionId: SESSION_ID,
        sourcePath: file,
        sourceBytes: initialSnapshotBytes.length,
        sha256: sha(initialSnapshotBytes),
        storage: {logicalBytes: initialSnapshotBytes.length, logicalSha256: sha(initialSnapshotBytes)},
      },
    }),
  );
  db.prepare('INSERT INTO history_artifacts VALUES(?,?,?,?)').run(
    `native:append-bytes:${SOURCE_ID}:${completePrefix.length}`,
    'append-overlap-1',
    'native_original',
    JSON.stringify({
      coverage: 'observed_append',
      nativeAppend: {
        bindingId: SOURCE_ID,
        sourceStartOffset: completePrefix.length,
        sourceEndOffset: fullRaw.length,
        bytes: append1Bytes.length,
        sha256: sha(append1Bytes),
        sourceIdentity: fileIdentity,
        coverage: 'observed_append',
        storage: {logicalBytes: append1Bytes.length, logicalSha256: sha(append1Bytes)},
      },
    }),
  );

  let requirements;
  try {
    requirements = nativeBackupRequirements(db);
  } finally {
    db.close();
  }

  assert.equal(requirements.length, 1);
  assert.equal(requirements[0].snapshotSegments?.length, 2);
  assert.equal(requirements[0].snapshotSegments![0].offset, 0);
  assert.equal(requirements[0].snapshotSegments![0].bytes, initialSnapshotBytes.length);
  assert.equal(requirements[0].snapshotSegments![1].offset, completePrefix.length);
  assert.ok(
    requirements[0].snapshotSegments![1].offset < requirements[0].snapshotSegments![0].bytes,
    'Second segment must start inside initial snapshot tail (overlap)',
  );

  // Positive: streams & validates BOTH overlapping full SHA-256 digests
  const res = await backupLocalNative(
    {id: 'g157-overlap-conv', engine: 'codex', profile: PROFILE, nativeId: SESSION_ID} as any,
    {id: PROFILE, engine: 'codex', path: sourceRoot} as any,
    {id: PROFILE, engine: 'codex', path: path.join(dir, 'target-ok')} as any,
    path.join(dir, 'receipts-ok'),
    {deadline: Date.now() + 15000, requirements},
  );
  assert.equal(res.files[0].format, 'jsonl.zst');
  assert.equal(res.files[0].decodedBytes, fullRaw.length);
  assert.equal(res.files[0].decodedSha256, sha(fullRaw));

  // Negative 1: tamper 1 byte directly inside the 40-byte overlap zone -> MUST reject
  const tamperedOverlap = Buffer.from(fullRaw);
  tamperedOverlap[completePrefix.length + 10] ^= 0x01;
  fs.writeFileSync(file + '.zst', zstdCompressSync(tamperedOverlap));
  await assert.rejects(
    backupLocalNative(
      {id: 'g157-overlap-conv', engine: 'codex', profile: PROFILE, nativeId: SESSION_ID} as any,
      {id: PROFILE, engine: 'codex', path: sourceRoot} as any,
      {id: PROFILE, engine: 'codex', path: path.join(dir, 'target-bad1')} as any,
      path.join(dir, 'receipts-bad1'),
      {deadline: Date.now() + 15000, requirements},
    ),
    /decoded identity\/anchor differs/,
  );

  // Negative 2: tamper 1 byte in snapshot-only middle (outside header/boundary/overlap) -> MUST reject
  const tamperedPrefix = Buffer.from(fullRaw);
  tamperedPrefix[4500] ^= 0x01;
  fs.writeFileSync(file + '.zst', zstdCompressSync(tamperedPrefix));
  await assert.rejects(
    backupLocalNative(
      {id: 'g157-overlap-conv', engine: 'codex', profile: PROFILE, nativeId: SESSION_ID} as any,
      {id: PROFILE, engine: 'codex', path: sourceRoot} as any,
      {id: PROFILE, engine: 'codex', path: path.join(dir, 'target-bad2')} as any,
      path.join(dir, 'receipts-bad2'),
      {deadline: Date.now() + 15000, requirements},
    ),
    /decoded identity\/anchor differs/,
  );
});
