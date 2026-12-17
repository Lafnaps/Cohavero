import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {isCommandRejectedError, CommandRejectedError} from '../src/command-errors.ts';
import {evaluateLaneAction} from '../src/lane-action-guards.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';
import {beginComposerIntent, rejectComposerIntent, savedIntents} from '../ui/composer-intent.ts';
import {resolveAttachmentRejection} from '../ui/use-composer-actions.ts';
import {workResumePermission} from '../ui/work.tsx';

function fakeHttpPair(method: string, rawUrl: string, bodyObj?: unknown) {
  const payload = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as any;
  req.method = method;
  req.url = rawUrl;
  req.headers = {'content-type': 'application/json'};
  req.socket = {remoteAddress: '127.0.0.1'};
  let statusCode = 200;
  let bodyText = '';
  const headers: Record<string, string> = {};
  const res = {
    destroyed: false,
    headersSent: false,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v);
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    writeHead(code: number, h?: Record<string, string>) {
      statusCode = code;
      res.headersSent = true;
      if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) bodyText += chunk.toString();
      res.headersSent = true;
    },
  } as any;
  return {
    req,
    res,
    url: new URL(rawUrl, 'http://127.0.0.1:47831'),
    status: () => statusCode,
    json: () => (bodyText ? JSON.parse(bodyText) : null),
  };
}

function setupRouteFixture(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-seq117-v2-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  t.after(() => {
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const mail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, mail);
  const ownerStops = new OwnerStopStore(store);
  const lanes = new LaneRuntime();
  const projectId = randomUUID();
  const entityId = randomUUID();
  mail.sync([
    {
      id: entityId,
      project: projectId,
      entity: 'Worker',
      title: 'Worker',
      cwd: dir,
      charter: path.join(dir, 'Worker.md'),
      engines: {
        codex: {profile: '.codex', model: 'gpt-5', sessionId: null},
        claude: {profile: '.claude', model: 'sonnet', sessionId: null},
        gemini: {profile: '.gemini', model: 'gemini-2.5-pro', sessionId: null},
      },
      defaultEngine: 'codex',
      mode: 'auto',
      present: true,
    } as any,
  ]);
  const chat = store.create({
    title: 'Worker',
    cwd: dir,
    engine: 'codex',
    profile: '.codex',
    model: 'gpt-5',
    project: projectId,
    entity: 'Worker',
    entityId,
    status: 'completed',
  });
  const ctx = {
    cfg: {runtime: dir, work: dir, cache: dir, projects: dir, userRoot: dir, kit: dir, testMode: true},
    store,
    workspaceMail: mail,
    ownerTasks,
    ownerStops,
    lanes,
    state: {shuttingDown: false, handoverFrozen: false, notificationSeq: 0},
    body: async (req: any) => {
      let s = '';
      for await (const ch of req) s += ch.toString();
      return s ? JSON.parse(s) : {};
    },
    notify: () => {},
    patch: (id: string, p: any) => store.update(id, p),
    event: (id: string, kind: string, text: string, data?: any) => store.event(id, kind, text, data),
    assertNotChanging: (id: string) => {
      if (lanes.isChanging(id)) {
        throw new CommandRejectedError('BUSY', 'Session is changing settings or releasing; wait for completion', 409);
      }
    },
    laneStopDecision: () => null,
    isProjectStopped: (p: string) => Boolean(ownerStops.project(p)?.stopped),
    continuationStopRevision: () => 'rev-1',
    submitWorkspaceWork: (from: string, input: any) => mail.submit(from, input),
    sessions: {
      currentSessionViews: async () => [],
    },
    dispatch: {
      assertCurrentEntity: () => {},
      workspaceMode: () => 'auto',
      workspaceTick: async () => {},
    },
    turnEngine: {
      pump: async () => {},
    },
  } as any;
  return {dir, store, mail, ownerTasks, ownerStops, lanes, projectId, entityId, chat, ctx};
}

test('SEQ 117 v2 (117-P1-01): missing attachment returns 404 ATTACHMENT_MISSING with notAccepted:true, restores text, drops stale file, and leaves 0 unknown intents after F5', async (t) => {
  const {store, mail, entityId, chat, ctx} = setupRouteFixture(t);
  const missingId = 'att-missing-' + randomUUID().slice(0, 8);

  // 1) POST /conversations/:id/messages -> 404 ATTACHMENT_MISSING + notAccepted:true + attachmentId, 0 journal rows
  const sendReq = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-att-' + randomUUID().slice(0, 8),
    text: 'Check the attached report',
    attachments: [missingId],
    mode: 'after_step',
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        sendReq.req,
        sendReq.res,
        sendReq.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 404 &&
      e.code === 'ATTACHMENT_MISSING' &&
      e.notAccepted === true &&
      e.attachmentId === missingId,
  );
  assert.equal(store.messages(chat.id).length, 0, 'journal MUST remain empty after 404 ATTACHMENT_MISSING');

  // 2) POST /workspace/send -> HTTP 404 JSON with notAccepted:true + code:ATTACHMENT_MISSING + attachmentId, 0 work rows
  const workReq = fakeHttpPair('POST', '/api/workspace/send', {
    to: entityId,
    key: 'work-att-' + randomUUID().slice(0, 12),
    text: 'Assignment with stale attachment',
    kind: 'task',
    attachments: [missingId],
  });
  const handledWork = await handleManagerWorkspaceRoute(
    workReq.req,
    workReq.res,
    workReq.url,
    ['api', 'workspace', 'send'],
    ctx,
  );
  assert.equal(handledWork, true);
  assert.equal(workReq.status(), 404);
  const workBody = workReq.json();
  assert.equal(workBody.notAccepted, true);
  assert.equal(workBody.code, 'ATTACHMENT_MISSING');
  assert.equal(workBody.attachmentId, missingId);
  assert.equal(mail.list().length, 0);

  // 3) Client-side composer intent recovery on 404 ATTACHMENT_MISSING:
  //    draft text restored, dead stale file stripped (valid sibling preserved), 0 unknown intents survive reload (F5).
  const backing = new Map<string, string>();
  const storage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
      return true;
    },
    removeItem: (k: string) => {
      backing.delete(k);
      return true;
    },
  };
  const validFile = {id: 'att-valid-1', name: 'keep.txt'};
  const missingFile = {id: missingId, name: 'stale-before-restore.pdf'};
  storage.setItem('aw-draft-' + chat.id, 'Check the attached report');
  storage.setItem('aw-files-' + chat.id, JSON.stringify([validFile, missingFile]));
  const intent = beginComposerIntent(
    storage,
    chat.id,
    {id: 'intent-att-1', text: 'Check the attached report', attachments: [validFile.id, missingFile.id], mode: 'after_step'},
    [validFile, missingFile],
    'ver-1',
  );
  const restored = rejectComposerIntent(storage, chat.id, intent, 'ver-2');
  assert.ok(restored, 'unchanged draft must restore cleanly');
  assert.equal(restored!.text, 'Check the attached report');
  assert.equal(storage.getItem('aw-draft-' + chat.id), 'Check the attached report');
  assert.equal(savedIntents(storage, chat.id).length, 0, 'after F5 there MUST be 0 false unknown cards');

  const attRej = resolveAttachmentRejection(
    {code: 'ATTACHMENT_MISSING', attachmentId: missingId, message: 'Attachment not found'},
    restored!.files as any,
  );
  assert.equal(attRej.isAttachmentError, true);
  assert.deepEqual(attRej.nextFiles, [validFile], 'missing file removed, sibling valid file preserved');
  assert.match(attRej.message, /stale-before-restore\.pdf/);
  assert.match(attRej.message, /Re-attach the file/i);

  // 4) Paired control: genuine transport loss (no notAccepted) keeps durable intent for exact ID reconciliation after F5
  storage.setItem('aw-draft-' + chat.id, 'Response lost on the network');
  storage.setItem('aw-files-' + chat.id, '[]');
  const lostIntent = beginComposerIntent(
    storage,
    chat.id,
    {id: 'intent-lost-1', text: 'Response lost on the network', attachments: [], mode: 'after_step'},
    [],
    'ver-3',
  );
  assert.equal(savedIntents(storage, chat.id).length, 1);
  assert.equal(savedIntents(storage, chat.id)[0].id, lostIntent.id);
});

test('SEQ 117 v2 (117-P1-02): Work Board and unversioned /resume enforce lane Stop pre-close & post-close while preserving project-only Stop semantics', async (t) => {
  const {store, mail, ownerStops, lanes, projectId, entityId, chat, ctx} = setupRouteFixture(t);

  const work = mail.submit('owner', {
    to: entityId,
    key: 'work-board-stop-' + randomUUID().slice(0, 8),
    text: 'Task from the work board',
  }).work;
  const savedWork = mail.get(work.id);
  mail.save({
    ...savedWork,
    conversationId: chat.id,
    status: 'waiting_owner',
    reason: 'Waiting for owner decision',
    updatedAt: savedWork.updatedAt + 10,
  });

  let closeCalls = 0;
  let onCloseHook: (() => void) | null = null;
  const idleAdapter = {
    close: async () => {
      closeCalls++;
      onCloseHook?.();
    },
  };
  lanes.setAgent(chat.id, idleAdapter as any);

  // 1) Pause the LANE -> pure guard, GET /api/workspace projection, Work Board helper, AND unversioned POST /resume all deny with STOPPED
  store.update(chat.id, {status: 'paused_by_owner'});
  const directGuard = evaluateLaneAction('resume_incoming_work', {
    busy: false,
    conversationStatus: 'paused_by_owner',
    stopped: true,
    lanePaused: true,
  });
  assert.equal(directGuard.allowed, false);
  assert.equal(directGuard.code, 'STOPPED');

  const boardGet = fakeHttpPair('GET', '/api/workspace');
  await handleManagerReadRoute(boardGet.req, boardGet.res, boardGet.url, ['api', 'workspace'], ctx);
  assert.equal(boardGet.status(), 200);
  const boardPayload = boardGet.json();
  const boardWork = boardPayload.work.find((w: any) => w.id === work.id);
  assert.ok(boardWork?.overrideActions, 'GET /api/workspace must project overrideActions for waiting_owner work');
  assert.equal(boardWork.overrideActions.canResume, false);
  assert.match(boardWork.overrideActions.resumeReason, /paused by owner/i);
  const uiPerm = workResumePermission(boardWork, boardPayload.entities);
  assert.equal(uiPerm.canResume, false);
  assert.equal(uiPerm.reason, boardWork.overrideActions.resumeReason);

  // Unversioned Work Board payload ({ resolution }, NO expected) MUST fail 409 STOPPED BEFORE closing adapter!
  const unversionedPaused = fakeHttpPair('POST', `/api/workspace/work/${work.id}/resume`, {
    resolution: 'Resume from board while lane is stopped',
  });
  await assert.rejects(
    () =>
      handleManagerWorkspaceRoute(
        unversionedPaused.req,
        unversionedPaused.res,
        unversionedPaused.url,
        ['api', 'workspace', 'work', work.id, 'resume'],
        ctx,
      ),
    (e: unknown) => isCommandRejectedError(e) && e.status === 409 && e.code === 'STOPPED' && e.notAccepted === true,
  );
  assert.equal(closeCalls, 0, 'unversioned resume MUST NOT close idle adapter when lane is already paused');
  assert.equal(lanes.getAgent(chat.id), idleAdapter, 'adapter MUST stay registered');
  assert.equal(mail.get(work.id).status, 'waiting_owner');
  assert.equal(store.events(chat.id).filter((ev) => ev.type === 'work_resolution').length, 0);

  // 2) Unversioned POST /resume when Stop arrives concurrently DURING await agent.close()
  store.update(chat.id, {status: 'completed'});
  onCloseHook = () => {
    store.update(chat.id, {status: 'paused_by_owner'});
  };
  const midCloseUnversioned = fakeHttpPair('POST', `/api/workspace/work/${work.id}/resume`, {
    resolution: 'Stop race during close()',
  });
  await assert.rejects(
    () =>
      handleManagerWorkspaceRoute(
        midCloseUnversioned.req,
        midCloseUnversioned.res,
        midCloseUnversioned.url,
        ['api', 'workspace', 'work', work.id, 'resume'],
        ctx,
      ),
    (e: unknown) => isCommandRejectedError(e) && e.status === 409 && e.code === 'STOPPED' && e.notAccepted === true,
  );
  assert.equal(closeCalls, 1);
  assert.equal(mail.get(work.id).status, 'waiting_owner');
  assert.equal(store.events(chat.id).filter((ev) => ev.type === 'work_resolution').length, 0);

  // 3) Project-only Stop (lane NOT paused) preserves declared project-pause semantics:
  //    board projects canResume=true (while canCancelAndSend=false) and unversioned /resume succeeds (200 -> queued)!
  onCloseHook = null;
  store.update(chat.id, {status: 'completed'});
  ownerStops.transitionProject(projectId, {
    scope: 'project',
    targetId: projectId,
    expectedRevision: 0,
    operationId: randomUUID(),
    action: 'stop',
    at: new Date().toISOString(),
  });
  const boardProjStop = fakeHttpPair('GET', '/api/workspace');
  await handleManagerReadRoute(boardProjStop.req, boardProjStop.res, boardProjStop.url, ['api', 'workspace'], ctx);
  const projStopWork = boardProjStop.json().work.find((w: any) => w.id === work.id);
  assert.equal(projStopWork.overrideActions.canResume, true, 'project-only Stop keeps resume allowed');
  assert.equal(projStopWork.overrideActions.canCancelAndSend, false, 'project Stop still blocks cancel_and_send');
  assert.equal(workResumePermission(projStopWork, []).canResume, true);

  const okProjStopResume = fakeHttpPair('POST', `/api/workspace/work/${work.id}/resume`, {
    resolution: 'Reply under project pause',
  });
  await handleManagerWorkspaceRoute(
    okProjStopResume.req,
    okProjStopResume.res,
    okProjStopResume.url,
    ['api', 'workspace', 'work', work.id, 'resume'],
    ctx,
  );
  assert.equal(okProjStopResume.status(), 200);
  assert.equal(mail.get(work.id).status, 'queued');
  assert.equal(Boolean(ownerStops.project(projectId)?.stopped), true, 'project Stop stays active');
});

test('SEQ 117 v2 (117-P2-01): all three HTTP 400 validation refusals carry stable code and notAccepted:true with 0 writes', async (t) => {
  const {store, mail, entityId, chat, ctx} = setupRouteFixture(t);

  // 1) Unknown delivery mode -> 400 INVALID_DELIVERY_MODE + notAccepted:true
  const badMode = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-mode-' + randomUUID().slice(0, 8),
    text: 'Mode test',
    attachments: [],
    mode: 'unsupported_mode',
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        badMode.req,
        badMode.res,
        badMode.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 400 &&
      e.code === 'INVALID_DELIVERY_MODE' &&
      e.notAccepted === true,
  );
  assert.equal(store.messages(chat.id).length, 0);

  // 2) Work text length 64 001 -> HTTP 400 JSON with code:WORK_TEXT_TOO_LONG + notAccepted:true
  const tooLongWork = fakeHttpPair('POST', '/api/workspace/send', {
    to: entityId,
    key: 'work-len-' + randomUUID().slice(0, 12),
    text: 'X'.repeat(64001),
    kind: 'task',
  });
  const handled = await handleManagerWorkspaceRoute(
    tooLongWork.req,
    tooLongWork.res,
    tooLongWork.url,
    ['api', 'workspace', 'send'],
    ctx,
  );
  assert.equal(handled, true);
  assert.equal(tooLongWork.status(), 400);
  const lenBody = tooLongWork.json();
  assert.equal(lenBody.notAccepted, true);
  assert.equal(lenBody.code, 'WORK_TEXT_TOO_LONG');
  assert.equal(mail.list().length, 0);

  // 3) Empty/whitespace conversation title in POST /presentation -> 400 INVALID_TITLE + notAccepted:true
  const emptyTitle = fakeHttpPair('POST', `/api/conversations/${chat.id}/presentation`, {
    title: '   ',
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        emptyTitle.req,
        emptyTitle.res,
        emptyTitle.url,
        ['api', 'conversations', chat.id, 'presentation'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 400 &&
      e.code === 'INVALID_TITLE' &&
      e.notAccepted === true,
  );
  assert.equal(store.get(chat.id).title, 'Worker', 'conversation title MUST remain unchanged');
});

test('SEQ 117 v3 (117-V2-P1-01 & 117-V2-P2-01): cancel_and_send and normal send preserve healthy attachment on 404/422, emit attachmentId, and show actionable 422 prompt', async (t) => {
  const {dir, store, mail, entityId, chat, ctx} = setupRouteFixture(t);

  // Seed 1 healthy attachment + 1 corrupt-JSON attachment + 1 missing ID
  const retainedId = 'att-retained-' + randomUUID().slice(0, 8);
  const retainedPath = path.join(dir, 'retained.txt');
  fs.writeFileSync(retainedPath, 'healthy content', 'utf8');
  store.addAttachment({
    id: retainedId,
    name: 'retained.txt',
    mime: 'text/plain',
    size: 15,
    sha256: 'abc',
    path: retainedPath,
    createdAt: new Date().toISOString(),
  });
  const corruptId = 'att-corrupt-' + randomUUID().slice(0, 8);
  store.db.prepare('INSERT INTO attachments(id,data) VALUES(?,?)').run(corruptId, '{broken json');
  const missingId = 'att-missing-' + randomUUID().slice(0, 8);

  // Put a waiting_owner incoming colleague work on the lane
  const work = mail.submit('owner', {
    to: entityId,
    key: 'work-v3-override-' + randomUUID().slice(0, 8),
    text: 'Blocking assignment',
  }).work;
  const savedWork = mail.get(work.id);
  mail.save({
    ...savedWork,
    conversationId: chat.id,
    status: 'waiting_owner',
    reason: 'Waiting for decision',
    updatedAt: savedWork.updatedAt + 10,
  });
  const blocked = mail.get(work.id);

  // 1) cancel_and_send with [retainedId, missingId] -> 404 ATTACHMENT_MISSING + attachmentId:missingId + notAccepted:true
  const ovMissing = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-ov-miss-' + randomUUID().slice(0, 8),
    text: 'New task replacing assignment',
    attachments: [retainedId, missingId],
    mode: 'after_step',
    overrideIncomingWork: {
      workId: blocked.id,
      action: 'cancel_and_send',
      expectedUpdatedAt: blocked.updatedAt,
    },
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        ovMissing.req,
        ovMissing.res,
        ovMissing.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 404 &&
      e.code === 'ATTACHMENT_MISSING' &&
      e.notAccepted === true &&
      e.attachmentId === missingId &&
      /Re-attach the file/i.test(e.message),
  );
  assert.equal(mail.get(work.id).status, 'waiting_owner', 'work must remain waiting_owner');
  assert.equal(store.messages(chat.id).length, 0, 'journal must remain empty');

  // Client resolves 404: drops ONLY missingId, retains retained.txt
  const retainedFile = {id: retainedId, name: 'retained.txt'};
  const missingFile = {id: missingId, name: 'metrics.txt'};
  const ovRej = resolveAttachmentRejection(
    {code: 'ATTACHMENT_MISSING', attachmentId: missingId, message: 'Attachment not found'},
    [retainedFile, missingFile],
  );
  assert.deepEqual(ovRej.nextFiles, [retainedFile]);
  assert.equal(ovRej.changed, true);

  // 2) cancel_and_send with [retainedId, corruptId] -> 422 ATTACHMENT_METADATA_CORRUPT + attachmentId:corruptId + actionable prompt
  const ovCorrupt = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-ov-corrupt-' + randomUUID().slice(0, 8),
    text: 'New task with corrupted attachment JSON',
    attachments: [retainedId, corruptId],
    mode: 'after_step',
    overrideIncomingWork: {
      workId: blocked.id,
      action: 'cancel_and_send',
      expectedUpdatedAt: blocked.updatedAt,
    },
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        ovCorrupt.req,
        ovCorrupt.res,
        ovCorrupt.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 422 &&
      e.code === 'ATTACHMENT_METADATA_CORRUPT' &&
      e.notAccepted === true &&
      e.attachmentId === corruptId &&
      /Re-attach the file/i.test(e.message),
  );
  assert.equal(mail.get(work.id).status, 'waiting_owner');
  assert.equal(store.messages(chat.id).length, 0);

  // 3) Retry cancel_and_send with retainedId only -> 202 and journal stores attachments:[retainedId]
  const ovRetry = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-ov-retry-' + randomUUID().slice(0, 8),
    text: 'New task replacing assignment',
    attachments: [retainedId],
    mode: 'after_step',
    overrideIncomingWork: {
      workId: blocked.id,
      action: 'cancel_and_send',
      expectedUpdatedAt: blocked.updatedAt,
    },
  });
  await handleManagerChatRoute(
    ovRetry.req,
    ovRetry.res,
    ovRetry.url,
    ['api', 'conversations', chat.id, 'messages'],
    ctx,
  );
  assert.equal(ovRetry.status(), 202);
  assert.equal(mail.get(work.id).status, 'cancelled');
  const acceptedMsgs = store.messages(chat.id);
  assert.equal(acceptedMsgs.length, 1);
  assert.deepEqual(acceptedMsgs[0].attachments, [retainedId]);

  // 4) 117-V2-P2-01: normal POST /messages with corrupt attachment returns 422 + actionable prompt; client names corrupt file
  const normalCorrupt = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-norm-corrupt-' + randomUUID().slice(0, 8),
    text: 'Normal message with corrupted file',
    attachments: [retainedId, corruptId],
    mode: 'after_step',
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        normalCorrupt.req,
        normalCorrupt.res,
        normalCorrupt.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 422 &&
      e.code === 'ATTACHMENT_METADATA_CORRUPT' &&
      e.notAccepted === true &&
      e.attachmentId === corruptId &&
      /Re-attach the file/i.test(e.message),
  );
  const corruptFile = {id: corruptId, name: 'corrupt-meta.pdf'};
  const uiCorrupt = resolveAttachmentRejection(
    {code: 'ATTACHMENT_METADATA_CORRUPT', attachmentId: corruptId, message: 'Attachment metadata JSON is corrupted'},
    [retainedFile, corruptFile],
  );
  assert.deepEqual(uiCorrupt.nextFiles, [retainedFile]);
  assert.match(uiCorrupt.message, /corrupt-meta\.pdf/, '422 UI message MUST name the corrupt file');
  assert.match(uiCorrupt.message, /Re-attach the file/i, '422 UI message MUST prompt to re-attach');
});

test('SEQ 117 v3 (117-V2-P1-02): delayed attachment rejection strips ONLY rejected ID from live draft files without resurrecting removed files or dropping added files', (t) => {
  const {dir, store, mail, entityId, chat} = setupRouteFixture(t);
  const metrics = {id: 'att-metrics', name: 'metrics.txt'};
  const retained = {id: 'att-retained', name: 'retained.txt'};
  const later = {id: 'att-later', name: 'later.txt'};
  const sentSnapshot = [metrics, retained];
  const err404 = {code: 'ATTACHMENT_MISSING', attachmentId: metrics.id, message: 'Attachment not found'};

  // Case A: While 404 was delayed, owner attached later.txt AND explicitly removed retained.txt -> live=[metrics, later]
  const caseA = resolveAttachmentRejection(err404, [metrics, later], sentSnapshot);
  assert.equal(caseA.isAttachmentError, true);
  assert.equal(caseA.changed, true);
  assert.deepEqual(caseA.nextFiles, [later], 'must NOT resurrect removed retained.txt and must keep later.txt');
  assert.match(caseA.message, /metrics\.txt/);
  assert.match(caseA.message, /Re-attach the file/i);

  // Case B: Owner attached later.txt WITHOUT removing retained.txt -> live=[metrics, retained, later]
  const caseB = resolveAttachmentRejection(err404, [metrics, retained, later], sentSnapshot);
  assert.equal(caseB.changed, true);
  assert.deepEqual(caseB.nextFiles, [retained, later], 'must keep BOTH retained.txt and newly added later.txt');

  // Case C: Owner already manually removed metrics.txt and added later.txt -> live=[later]
  const caseC = resolveAttachmentRejection(err404, [later], sentSnapshot);
  assert.equal(caseC.changed, false, 'no write needed when rejected ID is already absent');
  assert.deepEqual(caseC.nextFiles, [later]);
  assert.match(caseC.message, /metrics\.txt/, 'lookupFiles still resolves rejected filename for message');

  // Case D: Transactional mail.resume also uses attachmentCommandRejected (preserves attachmentId + ATTACHMENT_MISSING)
  const retainedPath = path.join(dir, 'retained-tx.txt');
  fs.writeFileSync(retainedPath, 'ok', 'utf8');
  store.addAttachment({
    id: retained.id,
    name: retained.name,
    mime: 'text/plain',
    size: 2,
    sha256: 'ab',
    path: retainedPath,
    createdAt: new Date().toISOString(),
  });
  const work = mail.submit('owner', {
    to: entityId,
    key: 'work-v3-tx-' + randomUUID().slice(0, 8),
    text: 'Transactional resume check',
  }).work;
  const saved = mail.get(work.id);
  mail.save({...saved, conversationId: chat.id, status: 'waiting_owner', updatedAt: saved.updatedAt + 10});
  assert.throws(
    () => mail.resume(work.id, 'Reply', undefined, {attachments: [retained.id, metrics.id]}),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 404 &&
      e.code === 'ATTACHMENT_MISSING' &&
      e.notAccepted === true &&
      e.attachmentId === metrics.id,
  );
});

test('SEQ 117 v4 (117-V3-P1-01 & 117-V3-P1-02): transient 503 SQLITE_BUSY during attachment read returns 503 SQLITE_BUSY + notAccepted:true + retryable:true (NO attachmentId) and preserves all healthy files across normal send, cancel_and_send, and resume', async (t) => {
  const {dir, store, mail, entityId, chat, ctx} = setupRouteFixture(t);

  const validId = 'att-valid-' + randomUUID().slice(0, 8);
  const validPath = path.join(dir, 'valid.txt');
  fs.writeFileSync(validPath, 'valid bytes', 'utf8');
  store.addAttachment({
    id: validId,
    name: 'valid.txt',
    mime: 'text/plain',
    size: 11,
    sha256: 'beef',
    path: validPath,
    createdAt: new Date().toISOString(),
  });

  const work = mail.submit('owner', {
    to: entityId,
    key: 'work-v4-busy-' + randomUUID().slice(0, 8),
    text: 'Assignment for 503 SQLITE_BUSY check',
  }).work;
  const savedWork = mail.get(work.id);
  mail.save({
    ...savedWork,
    conversationId: chat.id,
    status: 'waiting_owner',
    reason: 'Waiting for reply',
    updatedAt: savedWork.updatedAt + 10,
  });
  const blocked = mail.get(work.id);

  // Inject transient SQLITE_BUSY on store.attachment(validId) (matching src/store.ts:655)
  const origAttachment = store.attachment.bind(store);
  let busyOnce = true;
  (store as any).attachment = (id: string) => {
    if (busyOnce && id === validId) {
      throw Object.assign(new Error('Storage temporarily busy; retry reading attachment'), {
        status: 503,
        code: 'SQLITE_BUSY',
      });
    }
    return origAttachment(id);
  };

  // 1) 117-V3-P1-01a: POST /workspace/work/:id/resume -> 503 SQLITE_BUSY, notAccepted:true, retryable:true, attachmentId===undefined
  const busyResume = fakeHttpPair('POST', `/api/workspace/work/${work.id}/resume`, {
    resolution: 'Reply with healthy file',
    attachments: [validId],
  });
  await assert.rejects(
    () =>
      handleManagerWorkspaceRoute(
        busyResume.req,
        busyResume.res,
        busyResume.url,
        ['api', 'workspace', 'work', work.id, 'resume'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 503 &&
      e.code === 'SQLITE_BUSY' &&
      e.notAccepted === true &&
      e.retryable === true &&
      e.attachmentId === undefined,
  );
  assert.equal(mail.get(work.id).status, 'waiting_owner');

  // 2) 117-V3-P1-01b: cancel_and_send -> 503 SQLITE_BUSY, notAccepted:true, retryable:true, attachmentId===undefined
  const busyCancelAndSend = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-busy-ov-' + randomUUID().slice(0, 8),
    text: 'Preempt with healthy file',
    attachments: [validId],
    mode: 'after_step',
    overrideIncomingWork: {
      workId: blocked.id,
      action: 'cancel_and_send',
      expectedUpdatedAt: blocked.updatedAt,
    },
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        busyCancelAndSend.req,
        busyCancelAndSend.res,
        busyCancelAndSend.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 503 &&
      e.code === 'SQLITE_BUSY' &&
      e.notAccepted === true &&
      e.retryable === true &&
      e.attachmentId === undefined,
  );
  assert.equal(mail.get(work.id).status, 'waiting_owner');
  assert.equal(store.messages(chat.id).length, 0);

  // 3) 117-V3-P1-02: ordinary POST /messages (no blocking work) -> 503 SQLITE_BUSY + notAccepted:true + retryable:true, 0 journal rows
  mail.save({...mail.get(work.id), status: 'completed', updatedAt: Date.now() + 20});
  const busyNormal = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-busy-norm-' + randomUUID().slice(0, 8),
    text: 'Normal message with healthy file',
    attachments: [validId],
    mode: 'after_step',
  });
  await assert.rejects(
    () =>
      handleManagerChatRoute(
        busyNormal.req,
        busyNormal.res,
        busyNormal.url,
        ['api', 'conversations', chat.id, 'messages'],
        ctx,
      ),
    (e: unknown) =>
      isCommandRejectedError(e) &&
      e.status === 503 &&
      e.code === 'SQLITE_BUSY' &&
      e.notAccepted === true &&
      e.retryable === true &&
      e.attachmentId === undefined,
  );
  assert.equal(store.messages(chat.id).length, 0);

  // 4) Client resolveAttachmentRejection NEVER strips healthy files on 503 SQLITE_BUSY (nor any retryable/5xx error!)
  const validFile = {id: validId, name: 'valid.txt'};
  const uiBusy = resolveAttachmentRejection(
    {code: 'SQLITE_BUSY', status: 503, retryable: true, message: 'Storage temporarily busy; retry reading attachment'},
    [validFile],
  );
  assert.equal(uiBusy.isAttachmentError, false);
  assert.equal(uiBusy.changed, false);
  assert.deepEqual(uiBusy.nextFiles, [validFile]);

  // Even defensive test: 503 with retryable:true + ATTACHMENT_NOT_FOUND still refuses to delete healthy file
  const uiDefense = resolveAttachmentRejection(
    {code: 'ATTACHMENT_NOT_FOUND', status: 503, retryable: true, attachmentId: validId, message: 'busy'},
    [validFile],
  );
  assert.equal(uiDefense.isAttachmentError, false);
  assert.deepEqual(uiDefense.nextFiles, [validFile]);

  // 5) Once lock clears, retry succeeds 202 and persists attachments:[validId]
  busyOnce = false;
  const retryOk = fakeHttpPair('POST', `/api/conversations/${chat.id}/messages`, {
    id: 'msg-busy-retry-' + randomUUID().slice(0, 8),
    text: 'Normal message with healthy file',
    attachments: [validId],
    mode: 'after_step',
  });
  await handleManagerChatRoute(
    retryOk.req,
    retryOk.res,
    retryOk.url,
    ['api', 'conversations', chat.id, 'messages'],
    ctx,
  );
  assert.equal(retryOk.status(), 202);
  assert.deepEqual(store.messages(chat.id)[0].attachments, [validId]);
});

test('SEQ 117 v4 (117-V3-P2-01): exact duplicate POST /workspace/send returns saved 200 receipt even after attachment metadata corruption, while conflicting key returns 409 and new key returns 422', async (t) => {
  const {dir, store, mail, entityId, ctx} = setupRouteFixture(t);

  const attId = 'att-idem-' + randomUUID().slice(0, 8);
  const attPath = path.join(dir, 'idem.txt');
  fs.writeFileSync(attPath, 'payload', 'utf8');
  store.addAttachment({
    id: attId,
    name: 'idem.txt',
    mime: 'text/plain',
    size: 7,
    sha256: '1234',
    path: attPath,
    createdAt: new Date().toISOString(),
  });

  const stableKey = 'work-idem-' + randomUUID().slice(0, 12);
  const firstReq = fakeHttpPair('POST', '/api/workspace/send', {
    to: entityId,
    key: stableKey,
    text: 'Assignment with attachment for idempotency verification',
    kind: 'task',
    attachments: [attId],
  });
  await handleManagerWorkspaceRoute(firstReq.req, firstReq.res, firstReq.url, ['api', 'workspace', 'send'], ctx);
  assert.equal(firstReq.status(), 201);
  const firstBody = firstReq.json();
  assert.equal(firstBody.duplicate, false);
  const createdId = firstBody.work.id;

  // Corrupt the attachment metadata row AFTER the work was accepted
  store.db.prepare('UPDATE attachments SET data=? WHERE id=?').run('{corrupted json', attId);

  // 1) Exact duplicate retry with SAME key + SAME payload -> MUST return 200 duplicate:true with saved receipt ID!
  const dupAfterCorrupt = fakeHttpPair('POST', '/api/workspace/send', {
    to: entityId,
    key: stableKey,
    text: 'Assignment with attachment for idempotency verification',
    kind: 'task',
    attachments: [attId],
  });
  await handleManagerWorkspaceRoute(
    dupAfterCorrupt.req,
    dupAfterCorrupt.res,
    dupAfterCorrupt.url,
    ['api', 'workspace', 'send'],
    ctx,
  );
  assert.equal(dupAfterCorrupt.status(), 200);
  const dupBody = dupAfterCorrupt.json();
  assert.equal(dupBody.duplicate, true);
  assert.equal(dupBody.work.id, createdId);

  // 2) Different payload under the SAME key -> MUST return 409 conflict (not 422)!
  const conflictSameKey = fakeHttpPair('POST', '/api/workspace/send', {
    to: entityId,
    key: stableKey,
    text: 'Different text under the same key',
    kind: 'task',
    attachments: [attId],
  });
  await handleManagerWorkspaceRoute(
    conflictSameKey.req,
    conflictSameKey.res,
    conflictSameKey.url,
    ['api', 'workspace', 'send'],
    ctx,
  );
  assert.equal(conflictSameKey.status(), 409);

  // 3) Brand-new key with the corrupted attachment -> MUST return 422 ATTACHMENT_METADATA_CORRUPT + notAccepted:true + attachmentId!
  const newKeyCorrupt = fakeHttpPair('POST', '/api/workspace/send', {
    to: entityId,
    key: 'work-new-corrupt-' + randomUUID().slice(0, 10),
    text: 'New assignment with corrupted attachment',
    kind: 'task',
    attachments: [attId],
  });
  await handleManagerWorkspaceRoute(
    newKeyCorrupt.req,
    newKeyCorrupt.res,
    newKeyCorrupt.url,
    ['api', 'workspace', 'send'],
    ctx,
  );
  assert.equal(newKeyCorrupt.status(), 422);
  const newCorruptBody = newKeyCorrupt.json();
  assert.equal(newCorruptBody.notAccepted, true);
  assert.equal(newCorruptBody.code, 'ATTACHMENT_METADATA_CORRUPT');
  assert.equal(newCorruptBody.attachmentId, attId);
  assert.equal(mail.list().length, 1, 'no second work row created');
});
