import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {enqueueHandoverResume} from '../src/manual-self-continue.ts';
import {UnreadTracker} from '../src/unread-tracker.ts';
import {receiveAttachment} from '../src/attachment-storage.ts';
import {geminiPromptContent} from '../src/gemini-content.ts';
import {createReconciler} from '../src/manager-reconcile.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import {importNativeSnapshot, nativeHistoryPage} from '../src/harness-workflow/native-history-store.ts';
import {publishMainContent, sqliteStorageWriterEnabled} from '../src/storage-main-binding.ts';
import {closeContentReadStores} from '../src/content-storage.ts';
import {prepareImageUploadFiles, validateUploadImageAttachments} from '../ui/gemini-attachments.ts';
import {messagePresentation} from '../ui/message-author.ts';
import {jpeg} from './fixtures/samsung-capture.ts';

const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function mkRoot(t: test.TestContext, prefix: string): string {
  assert(process.env.AW_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, prefix));
  t.after(() => {
    closeContentReadStores();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  });
  return root;
}

test('SEQ108-1: receiveAttachment sniffs real raster MIME for mislabeled uploads while keeping non-images untouched', async (t) => {
  const root = mkRoot(t, 'seq108-upload-mime-');
  const store = new Store(path.join(root, 'workspace.sqlite'));
  try {

  // WebP saved with .jpg extension and image/jpeg Content-Type
  const mislabeledWebp = await receiveAttachment(
    store,
    root,
    'messenger-photo.jpg',
    'image/jpeg',
    20 * 1024 * 1024,
    Readable.from([webp]),
  );
  assert.equal(mislabeledWebp.mime, 'image/webp');
  const prompt = await geminiPromptContent(
    {
      id: randomUUID(),
      conversationId: 'c1',
      role: 'user',
      text: 'Check',
      attachments: [mislabeledWebp.id],
      status: 'queued',
      nativeTurnId: null,
      createdAt: mislabeledWebp.createdAt,
    },
    [mislabeledWebp],
    true,
  );
  assert.equal(prompt[1].type, 'image');
  if (prompt[1].type === 'image') {
    assert.equal(prompt[1].mimeType, 'image/webp');
    assert(Buffer.from(prompt[1].data, 'base64').equals(webp));
  }

  // Real JPEG uploaded with application/octet-stream
  const octetJpeg = await receiveAttachment(
    store,
    root,
    'clipboard.bin',
    'application/octet-stream',
    20 * 1024 * 1024,
    Readable.from([jpeg]),
  );
  assert.equal(octetJpeg.mime, 'image/jpeg');

  // Plain text file stays text/plain
  const textAtt = await receiveAttachment(
    store,
    root,
    'notes.txt',
    'text/plain',
    20 * 1024 * 1024,
    Readable.from([Buffer.from('hello', 'utf8')]),
  );
  assert.equal(textAtt.mime, 'text/plain');

  // Corrupt non-image uploaded as image/jpeg stays image/jpeg and still fails closed in geminiPromptContent
  const badJpeg = await receiveAttachment(
    store,
    root,
    'fake.jpg',
    'image/jpeg',
    20 * 1024 * 1024,
    Readable.from([Buffer.from('<html>bad</html>', 'utf8')]),
  );
  assert.equal(badJpeg.mime, 'image/jpeg');
  await assert.rejects(
    geminiPromptContent(
      {
        id: randomUUID(),
        conversationId: 'c1',
        role: 'user',
        text: 'Check',
        attachments: [badJpeg.id],
        status: 'queued',
        nativeTurnId: null,
        createdAt: badJpeg.createdAt,
      },
      [badJpeg],
      true,
    ),
    /MIME\/signature mismatch/,
  );
  } finally {
    store.close();
  }
});

test('SEQ108-2: prepareImageUploadFiles preserves original PNG/JPEG/WebP bytes, fixes mislabeled MIME, and keeps Codex/Claude GIF native', async () => {
  const realJpegFile = new File([jpeg], 'camera.jpg', {type: 'image/jpeg'});
  const outJpeg = await prepareImageUploadFiles('gemini', [realJpegFile]);
  assert.equal(outJpeg[0], realJpegFile, 'Valid JPEG must keep the exact File instance without re-encoding');

  const webpAsJpg = new File([webp], 'from-tg.jpg', {type: 'image/jpeg'});
  const outWebp = await prepareImageUploadFiles('gemini', [webpAsJpg]);
  assert.equal(outWebp[0].type, 'image/webp');
  assert(Buffer.from(await outWebp[0].arrayBuffer()).equals(webp), 'Exact original WebP bytes preserved');

  const gifFile = new File([gif], 'anim.gif', {type: 'image/gif'});
  const outCodexGif = await prepareImageUploadFiles('codex', [gifFile]);
  assert.equal(outCodexGif[0], gifFile, 'Codex keeps native GIF untouched');

  const txtFile = new File([Buffer.from('plain')], 'log.txt', {type: 'text/plain'});
  const outTxt = await prepareImageUploadFiles('gemini', [txtFile]);
  assert.equal(outTxt[0], txtFile, 'Non-image files stay untouched');
});

test('SEQ108-3: handover_resume & taskDispatch write canonical role=system, preserve owner audience & lastTask, and Store normalizes legacy role=user rows', (t) => {
  const root = mkRoot(t, 'seq108-service-roles-');
  const dbPath = path.join(root, 'workspace.sqlite');
  let store = new Store(dbPath);
  const projId = store.canonical.defaultProjectId();
  const chat = store.create({
    id: randomUUID(),
    title: 'Advisor',
    project: projId,
    entityId: randomUUID(),
    cwd: root,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    autoContinue: true,
    status: 'idle',
  });
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);

  // 1. Live human owner message
  const ownerId = randomUUID();
  store.enqueue(chat.id, ownerId, 'Complete task SEQ 108', []);
  store.patchMessage(ownerId, {status: 'accepted', nativeTurnId: 'turn-owner', continuationMode: 'continue'});
  const task = tasks.bind(chat.id, ownerId, {continuationMode: 'continue'})!;
  tasks.update(chat.id, {title: 'SEQ 108', goal: 'Fix both bugs'});
  tasks.report(chat.id, {status: 'continue', summary: 'step 1 done', nextStep: 'Next automated step'});
  store.patchMessage(ownerId, {status: 'completed', completionPending: false});

  // 2. taskDispatch writes canonical role='system'
  tasks.disposition.final(chat.id, ownerId, 'turn-owner');
  const dispatched = store.messages(chat.id).find((m) => m.taskDispatch);
  assert.ok(dispatched, 'taskDispatch message created');
  assert.equal(dispatched!.role, 'system');
  assert.equal(dispatched!.sender, 'AgentWorkspace · task');
  assert.equal(store.inputDispatchAllowed(dispatched!), true, 'system taskDispatch is admitted');
  store.patchMessage(dispatched!.id, {status: 'completed', completionPending: false});
  store.update(chat.id, {status: 'waiting_owner'});

  // 3. handover_resume writes canonical role='system'
  const resumeId = 'handover-seq108-test';
  const res = enqueueHandoverResume({
    store,
    mail,
    chatId: chat.id,
    request: {
      resumeId,
      taskId: task.id,
      text: 'Shift handover completed automatically!',
      generation: 'cohavero-g134s108',
    },
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.message.role, 'system');
    assert.equal(res.message.sender, 'AgentWorkspace · handover');
    assert.equal(res.message.selfContinue?.kind, 'handover_resume');
  }

  // 4. UnreadTracker keeps lastTask pointing to real owner input and resolves assistant reply audience as 'owner'
  const reply = store.reply(chat.id, 'native-reply-1', 'Done', 'completed', {
    taskId: task.id,
    authorKind: 'primary',
    publicationBinding: {inputId: resumeId, taskId: task.id} as any,
  });
  const tracker = new UnreadTracker(store, {
    get: () => [],
    set: () => {},
  } as any);
  assert.equal(tracker.resolveResultAudience(reply, store.get(chat.id)), 'owner');
  const summary = tracker.chatSummary(chat.id, store.messages(chat.id));
  assert.equal(summary.lastTask?.id, ownerId, 'lastTask must point to real owner prompt, not handover_resume or taskDispatch');

  // 5. Simulate legacy SEQ 103-107 DB rows with role='user' + sender='AgentWorkspace · handover'
  const legacyId = 'handover-legacy-seq107';
  store.enqueue(chat.id, legacyId, 'Legacy handover with role=user', [], {
    role: 'user',
    sender: 'AgentWorkspace · handover',
    taskId: task.id,
  });
  store.patchMessage(legacyId, {
    status: 'completed',
    selfContinue: {
      version: 1,
      kind: 'handover_resume',
      taskId: task.id,
      ownerInputId: ownerId,
      resumeId: legacyId,
      createdAt: new Date().toISOString(),
    },
  });
  assert.equal(store.message(legacyId)?.role, 'user');
  store.close();

  // Reopen Store -> idempotent startup normalization fixes legacy row in both message_journal & history_messages
  store = new Store(dbPath);
  try {
    const normalized = store.message(legacyId);
    assert.equal(normalized?.role, 'system', 'Legacy handover row normalized to role=system');
    assert.equal(normalized?.sender, 'AgentWorkspace · handover');
    assert.equal(normalized?.text, 'Legacy handover with role=user', 'Message text preserved verbatim');
    assert.equal(normalized?.selfContinue?.kind, 'handover_resume', 'selfContinue metadata preserved');
    assert.equal(store.message(ownerId)?.role, 'user', 'Real human owner message remains role=user');
    const histRow = store.db
      .prepare(`SELECT kind FROM history_messages WHERE id = ?`)
      .get(legacyId) as {kind?: string} | undefined;
    assert.equal(histRow?.kind, 'system', 'history_messages.kind also aligned to system');
  } finally {
    store.close();
  }
});

test('SEQ108-V2-P1-01: reconcile closes completed handover_resume A even when owner message B is queued behind it, and preserves noReplay on unknown turn', async (t) => {
  const root = mkRoot(t, 'seq108-reconcile-queued-b-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const projId = store.canonical.defaultProjectId();
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);
    const nativeId = randomUUID();
    const chat = store.create({
      id: randomUUID(),
      title: 'Advisor',
      project: projId,
      entityId: randomUUID(),
      cwd: root,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6-astra',
      effort: 'xhigh',
      nativeId,
      status: 'reconciling',
    });

    const ownerA = randomUUID();
    store.enqueue(chat.id, ownerA, 'Initial owner task', []);
    store.patchMessage(ownerA, {status: 'completed', completionPending: false, nativeTurnId: 'turn-0'});
    const task = tasks.bind(chat.id, ownerA)!;

    // Accepted handover_resume A + queued owner message B (after_step)
    const handoverA = 'handover-seq108-reconcile-A';
    store.enqueue(chat.id, handoverA, 'Shift handover completed', [], {
      role: 'system',
      sender: 'AgentWorkspace · handover',
      deliveryMode: 'after_step',
      taskId: task.id,
    });
    store.patchMessage(handoverA, {
      status: 'accepted',
      nativeTurnId: 'turn-A',
      selfContinue: {
        version: 1,
        kind: 'handover_resume',
        taskId: task.id,
        ownerInputId: ownerA,
        resumeId: handoverA,
        createdAt: new Date().toISOString(),
      },
    });
    const ownerB = randomUUID();
    store.enqueue(chat.id, ownerB, 'Next owner input B', [], {deliveryMode: 'after_step'});

    let readCalls = 0;
    const finishedTurns: string[] = [];
    let mockTurnStatus: 'completed' | 'missing' = 'completed';

    const reconciler = createReconciler(
      createTestManagerContext({
        cfg: {} as any,
        store,
        workspaceMail: mail,
        ownerTasks: tasks,
        continuationStopSnapshot: () => ({
          projectId: projId,
          laneId: chat.id,
          projectControl: 'open',
          laneControl: 'open',
        }),
        continuationStopRevision: () => 'rev-open',
        pool: {
          ensureAgent: async () =>
            ({
              read: async () => {
                readCalls++;
                if (mockTurnStatus === 'missing') return {thread: {id: nativeId, turns: []}};
                return {
                  thread: {
                    id: nativeId,
                    turns: [
                      {
                        id: 'turn-A',
                        status: 'completed',
                        items: [
                          {type: 'userMessage', content: [{type: 'text', text: `[AgentWorkspace message_id=${handoverA}]\nShift handover completed`}]},
                          {type: 'agentMessage', id: 'ans-A', text: 'Handover confirmed', phase: 'final_answer'},
                        ],
                      },
                    ],
                  },
                };
              },
            }) as any,
        },
        turnEngine: {
          finish: async (_id, turn) => {
            finishedTurns.push(turn.id);
            store.patchMessage(handoverA, {status: 'completed', completionPending: false});
            store.update(chat.id, {status: 'idle', error: null});
          },
        },
      }),
    );

    await reconciler.reconcile(chat.id, true, false);
    assert.equal(readCalls, 1, 'reconcile must read native history even with queued owner B');
    assert.deepEqual(finishedTurns, ['turn-A'], 'completed handover A must be closed');
    assert.equal(store.message(handoverA)?.status, 'completed');
    assert.equal(store.message(ownerB)?.status, 'queued', 'B remains queued once for normal pump delivery');
    assert.equal(store.get(chat.id).status, 'idle');

    // Control: unknown / missing turn preserves strict noReplay
    const handoverUnknown = 'handover-seq108-reconcile-unknown';
    store.update(chat.id, {status: 'reconciling'});
    store.enqueue(chat.id, handoverUnknown, 'Unconfirmed handover', [], {
      role: 'system',
      sender: 'AgentWorkspace · handover',
      deliveryMode: 'after_step',
      taskId: task.id,
    });
    store.patchMessage(handoverUnknown, {
      status: 'accepted',
      nativeTurnId: 'turn-missing',
      selfContinue: {
        version: 1,
        kind: 'handover_resume',
        taskId: task.id,
        ownerInputId: ownerA,
        resumeId: handoverUnknown,
        createdAt: new Date().toISOString(),
      },
    });
    mockTurnStatus = 'missing';
    await reconciler.reconcile(chat.id, true, false);
    assert.equal(readCalls, 2);
    assert.equal(store.get(chat.id).status, 'waiting_owner', 'Missing native turn must hold in waiting_owner (noReplay)');
    assert.equal(store.message(handoverUnknown)?.status, 'accepted', 'Unconfirmed handover must NOT be marked completed or replayed');
    assert.equal(store.message(ownerB)?.status, 'queued', 'B must NOT be dispatched while unknown A is unresolved');
  } finally {
    store.close();
  }
});

test('SEQ108-V2-P1-02: nativeHistoryPage enriches confirmed service records (handover & taskDispatch) with canonical authorship while keeping real owner as "You" and isolating foreign chats', (t) => {
  const root = mkRoot(t, 'seq108-native-history-author-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const projId = store.canonical.defaultProjectId();
    const sessionId = randomUUID();
    const chat = store.create({
      id: randomUUID(),
      title: 'Advisor',
      project: projId,
      entity: 'Advisor',
      entityId: randomUUID(),
      cwd: root,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6-astra',
      effort: 'xhigh',
      nativeId: sessionId,
      status: 'idle',
    });
    const otherChat = store.create({
      id: randomUUID(),
      title: 'Other',
      project: projId,
      entity: 'Other',
      entityId: randomUUID(),
      cwd: root,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6-astra',
      effort: 'xhigh',
      nativeId: randomUUID(),
      status: 'idle',
    });

    const ownerId = randomUUID();
    store.enqueue(chat.id, ownerId, 'Run verification', []);
    store.patchMessage(ownerId, {status: 'completed', nativeTurnId: 't-owner'});

    const handoverId = 'handover-native-check-1';
    store.enqueue(chat.id, handoverId, 'Shift handover completed automatically', [], {
      role: 'system',
      sender: 'AgentWorkspace · handover',
    });
    store.patchMessage(handoverId, {
      status: 'completed',
      nativeTurnId: 't-handover',
      selfContinue: {
        version: 1,
        kind: 'handover_resume',
        taskId: 'task-1',
        ownerInputId: ownerId,
        resumeId: handoverId,
        createdAt: new Date().toISOString(),
      },
    });

    const taskStepId = 'task-step-native-check-2';
    store.enqueue(chat.id, taskStepId, 'Execute next plan step', [], {
      role: 'system',
      sender: 'AgentWorkspace · task',
    });
    store.patchMessage(taskStepId, {
      status: 'completed',
      nativeTurnId: 't-step',
      taskDispatch: {version: 1, taskId: 'task-1', id: taskStepId, sourceInputId: ownerId, sourceTurnId: 't-owner', state: 'settled'},
    });

    // Foreign chat service message that must NEVER be attributed inside `chat`
    const foreignServiceId = 'foreign-service-id';
    store.enqueue(otherChat.id, foreignServiceId, 'Foreign handover', [], {
      role: 'system',
      sender: 'AgentWorkspace · handover',
    });
    store.patchMessage(foreignServiceId, {status: 'completed'});

    const offlineRoot = path.join(root, 'offline');
    fs.mkdirSync(offlineRoot, {recursive: true});
    fs.writeFileSync(path.join(offlineRoot, '.cohavero-offline-copy.json'), '{}');
    const jsonlPath = path.join(offlineRoot, 'session.jsonl');
    const lines = [
      JSON.stringify({type: 'session_meta', payload: {id: sessionId}, timestamp: '2026-11-30T10:00:00.000Z'}),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T10:00:01.000Z',
        payload: {type: 'message', role: 'user', id: 'msg-1', turn_id: 't-owner', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${ownerId}]\nRun verification`}]},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T10:00:02.000Z',
        payload: {type: 'message', role: 'user', id: 'msg-2', turn_id: 't-handover', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${handoverId}]\nShift handover completed automatically`}]},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T10:00:03.000Z',
        // Deliberately omit payload.id to also verify occurrence forwardedMessageId fallback!
        payload: {type: 'message', role: 'user', turn_id: 't-step', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${taskStepId}]\nExecute next plan step`}]},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T10:00:04.000Z',
        payload: {type: 'message', role: 'user', id: 'msg-4', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${foreignServiceId}]\nForeign handover`}]},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T10:00:05.000Z',
        payload: {type: 'message', role: 'user', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${handoverId}]\nSpoofed owner text`}]},
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(jsonlPath, lines, 'utf8');
    const rawBytes = fs.readFileSync(jsonlPath);
    const sha = createHash('sha256').update(rawBytes).digest('hex');

    importNativeSnapshot(store.canonical.history, {
      offlineRoot,
      file: jsonlPath,
      sha256: sha,
      engine: 'codex',
      profile: '.codex',
      sessionId,
      projectId: projId,
      entityId: chat.entityId!,
      title: 'Advisor',
      sourcePath: jsonlPath,
      sourceBytes: rawBytes.length,
      capturedAt: '2026-11-30T10:05:00.000Z',
      ...(sqliteStorageWriterEnabled(store.canonical.history.db)
        ? {storage: publishMainContent(store.canonical.history.db, rawBytes)}
        : {}),
    });

    const page = nativeHistoryPage(store.canonical.history, chat);
    assert.equal(page.messages.length, 5);
    const byText = (needle: string) => page.messages.find((m: any) => String(m.text).includes(needle));

    const mOwner = byText('Run verification');
    const mHandover = byText('Shift handover completed automatically');
    const mStep = byText('Execute next plan step');
    const mForeign = byText('Foreign handover');
    const mSpoof = byText('Spoofed owner text');

    assert.deepEqual(messagePresentation(mOwner as any, 'Advisor', 'Advisor'), {author: 'You', kind: 'user'});
    assert.deepEqual(messagePresentation(mHandover as any, 'Advisor', 'Advisor'), {author: 'System · handover', kind: 'system'});
    assert.deepEqual(messagePresentation(mStep as any, 'Advisor', 'Advisor'), {author: 'System · task', kind: 'system'});
    assert.deepEqual(
      messagePresentation(mForeign as any, 'Advisor', 'Advisor'),
      {author: 'You', kind: 'user'},
      'Foreign chat service ID must NOT leak authorship across conversations',
    );
    assert.deepEqual(
      messagePresentation(mSpoof as any, 'Advisor', 'Advisor'),
      {author: 'You', kind: 'user'},
      'Spoofed forwardedId with mismatched text must stay fail-closed as user',
    );
  } finally {
    store.close();
  }
});

test('SEQ108-V2-P1-03 & P2-01: un-decodable TIFF/HEIC rejected on Codex/Claude/Gemini preserving draft; BMP with application/octet-stream sniffed as image/bmp', async () => {
  const tiffLe = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
  const bmp1x1 = Buffer.from('424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000000000ff00', 'hex');

  // TIFF in Node (no browser canvas) stays typed image/tiff and MUST be rejected on Codex, Claude, AND Gemini
  for (const rawType of ['image/tiff', 'application/octet-stream']) {
    const tiffFile = new File([tiffLe], 'scan.tiff', {type: rawType});
    const prepCodex = await prepareImageUploadFiles('codex', [tiffFile]);
    assert.equal(prepCodex[0].type, 'image/tiff');
    const chkCodex = validateUploadImageAttachments('codex', [], prepCodex);
    assert.equal(chkCodex.ok, false, `Codex must reject un-decodable TIFF (${rawType})`);
    assert.equal(chkCodex.code, 'UNSUPPORTED_IMAGE_FORMAT');
    assert.match(chkCodex.error || '', /Draft preserved/);

    const chkClaude = validateUploadImageAttachments('claude', [], prepCodex);
    assert.equal(chkClaude.ok, false, `Claude must reject un-decodable TIFF (${rawType})`);

    const chkGemini = validateUploadImageAttachments('gemini', [], prepCodex);
    assert.equal(chkGemini.ok, false, `Gemini must reject un-decodable TIFF (${rawType})`);
  }

  // BMP with generic application/octet-stream (with .bmp OR even unknown extension) is sniffed as image/bmp!
  for (const fname of ['shared.bmp', 'clipboard.bin']) {
    const bmpOctet = new File([bmp1x1], fname, {type: 'application/octet-stream'});
    const prep = await prepareImageUploadFiles('gemini', [bmpOctet]);
    assert.equal(prep[0].type, 'image/bmp', `BMP (${fname}) with application/octet-stream must be sniffed as image/bmp before conversion`);
  }

  // Native GIF and text/SVG files remain accepted on Codex/Claude
  assert.equal(validateUploadImageAttachments('codex', [], [{name: 'a.gif', mime: 'image/gif', size: 100}]).ok, true);
  assert.equal(validateUploadImageAttachments('claude', [], [{name: 'icon.svg', mime: 'image/svg+xml', size: 100}]).ok, true);
  assert.equal(validateUploadImageAttachments('codex', [], [{name: 'notes.txt', mime: 'text/plain', size: 100}]).ok, true);
});

test('SEQ108-V3-P1-01: pre-SEQ108 imported native history recovers exact service authorship from verified raw JSONL receipts without re-import, even with duplicate step texts', (t) => {
  const root = mkRoot(t, 'seq108-v3-legacy-native-');
  const dbPath = path.join(root, 'workspace.sqlite');
  const store = new Store(dbPath);
  try {
    const projId = store.canonical.defaultProjectId();
    const sessionId = randomUUID();
    const chat = store.create({
      id: randomUUID(),
      title: 'Coordinator',
      project: projId,
      entityId: randomUUID(),
      cwd: root,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-6-astra',
      effort: 'xhigh',
      nativeId: sessionId,
      status: 'idle',
    });

    // Identical body text used across: (1) human owner, (2) service continuation, (3) handover_resume, (4) taskDispatch
    const sharedText = 'Continue authorized task';
    const ownerId = randomUUID();
    store.enqueue(chat.id, ownerId, sharedText, []);
    store.patchMessage(ownerId, {status: 'completed'});

    const contId = 'task-disposition-legacy-1';
    store.enqueue(chat.id, contId, sharedText, [], {
      role: 'system',
      sender: 'AgentWorkspace · continuation',
    });
    store.patchMessage(contId, {status: 'completed'});

    const handoverId = 'handover-legacy-native-1';
    store.enqueue(chat.id, handoverId, sharedText, [], {
      role: 'system',
      sender: 'AgentWorkspace · handover',
    });
    store.patchMessage(handoverId, {
      status: 'completed',
      selfContinue: {
        version: 1,
        kind: 'handover_resume',
        taskId: 't-1',
        ownerInputId: ownerId,
        resumeId: handoverId,
        createdAt: new Date().toISOString(),
      },
    });

    const stepId = 'task-step-legacy-native-1';
    store.enqueue(chat.id, stepId, sharedText, [], {
      role: 'system',
      sender: 'AgentWorkspace · task',
    });
    store.patchMessage(stepId, {
      status: 'completed',
      taskDispatch: {version: 1, taskId: 't-1', id: stepId, sourceInputId: ownerId, sourceTurnId: 't0', state: 'settled'},
    });

    const offlineRoot = path.join(root, 'offline');
    fs.mkdirSync(offlineRoot, {recursive: true});
    fs.writeFileSync(path.join(offlineRoot, '.cohavero-offline-copy.json'), '{}');
    const jsonlPath = path.join(offlineRoot, 'legacy-session.jsonl');
    const extraInstr = '\nAt the start of an owner task call agent_workspace.update_task';
    const lines = [
      JSON.stringify({type: 'session_meta', payload: {id: sessionId}, timestamp: '2026-11-30T09:00:00.000Z'}),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T09:00:01.000Z',
        payload: {type: 'message', role: 'user', id: 'msg-1', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${ownerId}]\n${sharedText}${extraInstr}`}]},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T09:00:02.000Z',
        payload: {type: 'message', role: 'user', id: 'msg-2', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${contId}]\n${sharedText}${extraInstr}`}]},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T09:00:03.000Z',
        payload: {type: 'message', role: 'user', id: 'msg-3', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${handoverId}]\n${sharedText}${extraInstr}`}]},
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-30T09:00:04.000Z',
        payload: {type: 'message', role: 'user', id: 'msg-4', content: [{type: 'input_text', text: `[AgentWorkspace message_id=${stepId}]\n${sharedText}`}]},
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(jsonlPath, lines, 'utf8');
    const rawBytes = fs.readFileSync(jsonlPath);

    importNativeSnapshot(store.canonical.history, {
      offlineRoot,
      file: jsonlPath,
      sha256: createHash('sha256').update(rawBytes).digest('hex'),
      engine: 'codex',
      profile: '.codex',
      sessionId,
      projectId: projId,
      entityId: chat.entityId!,
      title: 'Coordinator',
      sourcePath: jsonlPath,
      sourceBytes: rawBytes.length,
      capturedAt: '2026-11-30T09:05:00.000Z',
      ...(sqliteStorageWriterEnabled(store.canonical.history.db)
        ? {storage: publishMainContent(store.canonical.history.db, rawBytes)}
        : {}),
    });

    // Simulate exact pre-SEQ108 DB state: no links, no forwardedId in aliases, no forwardedMessageId in occurrence payload_json!
    store.db.exec('DELETE FROM history_web_native_links');
    store.db.exec('DELETE FROM history_message_aliases');
    const occRows = store.db.prepare('SELECT source_namespace, occurrence_id, payload_json FROM history_source_occurrences').all() as any[];
    for (const r of occRows) {
      const pl = JSON.parse(r.payload_json);
      delete pl.forwardedMessageId;
      store.db
        .prepare('UPDATE history_source_occurrences SET payload_json=? WHERE source_namespace=? AND occurrence_id=?')
        .run(JSON.stringify(pl), r.source_namespace, r.occurrence_id);
    }

    const beforeSnapshot = JSON.stringify([
      store.db.prepare('SELECT * FROM history_source_occurrences ORDER BY source_namespace, occurrence_id').all(),
      store.db.prepare('SELECT * FROM history_web_native_links').all(),
      store.db.prepare('SELECT * FROM history_message_aliases').all(),
    ]);

    const page = nativeHistoryPage(store.canonical.history, chat);
    assert.equal(page.messages.length, 4);
    assert.deepEqual(
      page.messages.map((m: any) => messagePresentation(m, 'Coordinator', 'Coordinator')),
      [
        {author: 'You', kind: 'user'},
        {author: 'System · continuation', kind: 'system'},
        {author: 'System · handover', kind: 'system'},
        {author: 'System · task', kind: 'system'},
      ],
      'Each duplicate-text row must recover its exact verified authorship from retained JSONL receipt',
    );

    const afterSnapshot = JSON.stringify([
      store.db.prepare('SELECT * FROM history_source_occurrences ORDER BY source_namespace, occurrence_id').all(),
      store.db.prepare('SELECT * FROM history_web_native_links').all(),
      store.db.prepare('SELECT * FROM history_message_aliases').all(),
    ]);
    assert.equal(afterSnapshot, beforeSnapshot, 'nativeHistoryPage must remain strictly pure read-only');

    // Control: corrupt/missing retained artifact fails closed without crashing (stays "You")
    store.db.exec("UPDATE history_artifacts SET metadata_json='{}' WHERE kind='native_original'");
    // Clear cache by changing sha256 in occurrence to an uncached hash that cannot verify
    for (const r of occRows) {
      const pl = JSON.parse(r.payload_json);
      delete pl.forwardedMessageId;
      pl.sha256 = '0'.repeat(64);
      store.db
        .prepare('UPDATE history_source_occurrences SET payload_json=? WHERE source_namespace=? AND occurrence_id=?')
        .run(JSON.stringify(pl), r.source_namespace, r.occurrence_id);
    }
    const failClosedPage = nativeHistoryPage(store.canonical.history, chat);
    assert.equal(failClosedPage.messages.length, 4);
    for (const m of failClosedPage.messages as any[]) {
      assert.deepEqual(
        messagePresentation(m, 'Coordinator', 'Coordinator'),
        {author: 'You', kind: 'user'},
        'Unverifiable raw receipt must fail closed as user',
      );
    }
  } finally {
    store.close();
  }
});
