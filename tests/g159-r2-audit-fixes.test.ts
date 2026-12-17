import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {buildExternalRunSnapshot} from '../src/external-session-observer.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerChatSettingsRoute} from '../src/manager-chat-settings-routes.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import {handleManagerInternalRoute} from '../src/manager-internal-routes.ts';
import {createAccountOps} from '../src/manager-account-ops.ts';
import {executeSwitchEngine} from '../src/switch-engine.ts';
import {executeRotateSession, rotatedSessionArchiveRoot} from '../src/session-rotate.ts';
import {assertNoHygieneBarrier, handleHygieneLockRequest} from '../src/hygiene-lock.ts';
import {conversationHistoryView} from '../src/harness-workflow/conversation-history-view.ts';
import {installNativeArchives, registerNativeArchive} from '../src/harness-history/native-archive-registry.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Config} from '../src/config.ts';

const execFileAsync = promisify(execFile);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function findPython(): string {
  if (process.env.AW_PYTHON && fs.existsSync(process.env.AW_PYTHON)) return process.env.AW_PYTHON;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function setAgeDays(filePath: string, days: number) {
  const t = new Date(Date.now() - days * 86400 * 1000);
  fs.utimesSync(filePath, t, t);
}

function makeRollout(id: string, lines = 30, parentId?: string): Buffer {
  const meta: any = {
    timestamp: '2026-11-01T10:00:00.000Z',
    type: 'session_meta',
    payload: {
      id,
      cwd: path.join(os.tmpdir(), 'cohavero-test-cwd'),
      ...(parentId ? {source: {subagent: {thread_spawn: {parent_thread_id: parentId}}}} : {}),
    },
  };
  const out = [JSON.stringify(meta)];
  for (let i = 0; i < lines; i++) {
    out.push(
      JSON.stringify({
        timestamp: `2026-11-01T10:00:${String(i % 60).padStart(2, '0')}.000Z`,
        type: 'response_item',
        payload: {
          type: 'message',
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: [{type: 'input_text', text: `R2 test message #${i} ${'x'.repeat(80)}`}],
        },
      }),
    );
  }
  return Buffer.from(out.join('\n') + '\n', 'utf8');
}

function mockRes() {
  let statusCode = 200;
  let body = '';
  const headers: Record<string, string> = {};
  const res: any = {
    destroyed: false,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
    },
  };
  return {
    res,
    result: () => ({status: statusCode, json: body ? JSON.parse(body) : null, headers}),
  };
}

function makeEntitySpec(proj: string, entity: string, charter: string, cwd: string, sid: string) {
  return {
    id: `${proj}/${entity}`,
    project: proj,
    entity,
    title: `${proj}/${entity}`,
    cwd,
    charter,
    memory: '',
    restore: '',
    lastEngine: 'codex' as const,
    defaultEngine: 'codex' as const,
    engines: {
      codex: {profile: '.codex', sessionId: sid, model: 'gpt-5', filter: ''},
      claude: {profile: '.claude', sessionId: '', model: 'sonnet', filter: ''},
      gemini: {profile: '.gemini', sessionId: '', model: 'gemini-3', filter: ''},
    },
  };
}

test('G159-R2 (R2-02, R2-03, R2-04): real SessionProjector detects external RUN & unavailable probe, excludes own changing lock on GET->POST entity rotation, and re-verifies control state before commit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-r2-proj-'));
  let store: Store | null = null;
  try {
    const userRoot = path.join(dir, 'home');
    const sessDir = path.join(userRoot, '.codex', 'sessions', '2026', '11', '01');
    fs.mkdirSync(sessDir, {recursive: true});
    const dbPath = path.join(dir, 'data', 'workspace.sqlite');
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    const projectsDir = path.join(dir, 'projects');
    fs.mkdirSync(path.join(projectsDir, 'Proj', 'Entities'), {recursive: true});
    const charterPath = path.join(projectsDir, 'Proj', 'Entities', 'Worker.md');

    const sid1 = 'a1000001-0001-4001-8001-000000000001';
    const f1 = path.join(sessDir, `rollout-2026-11-01-${sid1}.jsonl`);
    fs.writeFileSync(f1, makeRollout(sid1, 20));
    fs.writeFileSync(
      charterPath,
      `---\nentity: Worker\nproject: Proj\nengine: codex\ncodex_home_profile: .codex\ncodex_session_id: ${sid1}\n---\n# Worker\n`,
      'utf8',
    );

    store = new Store(dbPath);
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const ownerStops = new OwnerStopStore(store);
    const insights = new WorkspaceInsights(store, mail);

    const chat = store.create({
      id: 'chat-r2-entity',
      title: 'Worker',
      project: 'Proj',
      entity: 'Worker',
      entityId: 'Proj/Worker',
      cwd: dir,
      engine: 'codex',
      profile: '.codex',
      model: 'gpt-5',
      effort: 'high',
      nativeId: sid1,
      nativePath: f1,
      status: 'idle',
      pool: ['.codex'],
      autoContinue: false,
      runFile: null,
      bootstrap: '',
      task: '',
      taskState: '',
      testSession: false,
    });

    const spec = makeEntitySpec('Proj', 'Worker', charterPath, dir, sid1);
    const cfg = {
      userRoot,
      databasePath: dbPath,
      projects: projectsDir,
      work: path.join(dir, 'work'),
      testMode: true,
      localHostId: 'test-host',
      localHostLabel: 'TestHost',
    } as unknown as Config;

    let externalSample: any = {checkedAt: new Date().toISOString(), processes: [], error: null};
    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      ownerStops,
      insights,
      projectCatalog: {value: {entities: [spec], projects: []}, refresh: () => {}} as any,
      entitySpec: () => spec,
      observeExternalProcesses: async () => externalSample,
      dispatch: {
        // Mirror real dispatcher: changing lock causes BUSY unless ownChanging === true!
        incomingAdmission: (cid: string, _input?: any, _d?: any, _m?: any, _p?: any, ownChanging?: boolean) => {
          const cur = store!.get(cid);
          if (cur.ownerStop?.stopped) {
            return {allowed: false, eligibility: eligibilityDecision('OWNER_LANE_STOP', 'stop-rev-1')};
          }
          if (ctx.lanes.isChanging(cid) && !ownChanging) {
            return {allowed: false, eligibility: eligibilityDecision('BUSY', 'rev-busy')};
          }
          return {allowed: true, eligibility: eligibilityDecision('READY', 'rev-ready')};
        },
        assertCurrentEntity: () => {},
      },
    });
    // Wire the REAL createSessionProjector (NOT a mock!)
    ctx.sessions = createSessionProjector(ctx);

    // Verify buildExternalRunSnapshot ignores manager subtree and detects external processes
    const snap = buildExternalRunSnapshot(
      {
        checkedAt: new Date().toISOString(),
        error: null,
        processes: [
          {pid: 100, parentPid: 1, name: 'node.exe', commandLine: 'manager'},
          {pid: 101, parentPid: 100, name: 'codex.exe', commandLine: `codex resume ${sid1}`},
          {pid: 555, parentPid: 1, name: 'codex.exe', commandLine: `codex resume ${sid1}`},
        ],
      },
      100,
    );
    assert.equal(snap.processes.length, 1);
    assert.equal(snap.processes[0].pid, 555);

    // --- R2-02 (a): Real external RUN blocks GET, POST rotate-session, AND hygiene-lock compress ---
    externalSample = {
      checkedAt: new Date().toISOString(),
      error: null,
      processes: [{pid: 99999, parentPid: 1, name: 'codex.exe', commandLine: `codex resume ${sid1}`}],
    };
    const rGetExt = mockRes();
    await handleConversationReadRoute(
      {method: 'GET'} as any,
      rGetExt.res,
      new URL(`http://127.0.0.1/api/conversations/${chat.id}/rotate-session-options`),
      ['api', 'conversations', chat.id, 'rotate-session-options'],
      store.get(chat.id),
      ctx,
    );
    assert.equal(rGetExt.result().status, 200);
    assert.equal(rGetExt.result().json.allowed, false);
    assert.match(rGetExt.result().json.reason, /external terminal/i);

    const extLockRes = await handleHygieneLockRequest(
      {action: 'acquire', mode: 'compress', token: 'tok-ext-1', profile: '.codex', sessionId: sid1},
      ctx,
    );
    assert.equal(extLockRes.status, 409);
    assert.equal(extLockRes.body.reason, 'external_run');

    // --- R2-02 (b): Unavailable process probe fails closed (unknown) on BOTH rotation and hygiene-lock ---
    externalSample = {checkedAt: new Date().toISOString(), processes: [], error: 'CIM query timeout'};
    const rGetUnk = mockRes();
    await handleConversationReadRoute(
      {method: 'GET'} as any,
      rGetUnk.res,
      new URL(`http://127.0.0.1/api/conversations/${chat.id}/rotate-session-options`),
      ['api', 'conversations', chat.id, 'rotate-session-options'],
      store.get(chat.id),
      ctx,
    );
    assert.equal(rGetUnk.result().json.allowed, false);
    assert.match(rGetUnk.result().json.reason, /CIM query timeout|Could not verify/i);

    const unkLockRes = await handleHygieneLockRequest(
      {action: 'acquire', mode: 'compress', token: 'tok-unk-1', profile: '.codex', sessionId: sid1},
      ctx,
    );
    assert.equal(unkLockRes.status, 409);
    assert.equal(unkLockRes.body.reason, 'external_observation_unavailable');
    assert.equal(fs.existsSync(f1), true, 'source file preserved when external probe unavailable');

    // --- R2-03: Full GET -> POST on free entity chat with dispatcher enabled succeeds with exact controlRevision ---
    externalSample = {checkedAt: new Date().toISOString(), processes: [], error: null};
    const rGetOk = mockRes();
    await handleConversationReadRoute(
      {method: 'GET'} as any,
      rGetOk.res,
      new URL(`http://127.0.0.1/api/conversations/${chat.id}/rotate-session-options`),
      ['api', 'conversations', chat.id, 'rotate-session-options'],
      store.get(chat.id),
      ctx,
    );
    const opts = rGetOk.result().json;
    assert.equal(opts.allowed, true);
    assert.ok(opts.controlRevision);

    // Attach an idle agent to also verify own managed->saved transition does NOT falsely trip R2-04!
    let agentClosed = false;
    ctx.lanes.setAgent(chat.id, {
      close: async () => {
        agentClosed = true;
      },
      closed: false,
    } as any);
    // Re-read GET with idle managed agent attached
    const rGetManaged = mockRes();
    await handleConversationReadRoute(
      {method: 'GET'} as any,
      rGetManaged.res,
      new URL(`http://127.0.0.1/api/conversations/${chat.id}/rotate-session-options`),
      ['api', 'conversations', chat.id, 'rotate-session-options'],
      store.get(chat.id),
      ctx,
    );
    const managedRev = rGetManaged.result().json.controlRevision;

    ctx.body = async () => ({
      removeNativeFile: true,
      pruneSubagents: true,
      expectedRevision: managedRev,
      expectedEngine: 'codex',
      expectedProfile: '.codex',
      expectedNativeId: sid1,
    });
    const rPostOk = mockRes();
    await handleManagerChatSettingsRoute(
      {method: 'POST'} as any,
      rPostOk.res,
      ['api', 'conversations', chat.id, 'rotate-session'],
      chat.id,
      store.get(chat.id),
      ctx,
    );
    assert.equal(rPostOk.result().status, 200);
    assert.equal(agentClosed, true);
    assert.equal(rPostOk.result().json.rotated.fileRemoved, true);
    assert.equal(fs.existsSync(f1), false);
    assert.equal(ctx.lanes.isChanging(chat.id), false);

    // --- R2-04: Owner Stop applied AFTER initial check / closeIdleAgent MUST abort before commit ---
    const sid2 = 'a1000002-0002-4002-8002-000000000002';
    const f2 = path.join(sessDir, `rollout-2026-11-01-${sid2}.jsonl`);
    fs.writeFileSync(f2, makeRollout(sid2, 20));
    store.update(chat.id, {nativeId: sid2, nativePath: f2, newNative: false});
    const obs2 = await ctx.sessions.currentSessionForConversation(store.get(chat.id), true, false, {
      observeExternalProcesses: true,
    });

    await assert.rejects(
      () =>
        executeRotateSession({
          store: store!,
          cfg,
          chatId: chat.id,
          request: {
            removeNativeFile: true,
            expectedRevision: obs2.controlRevision,
            expectedEngine: 'codex',
            expectedProfile: '.codex',
            expectedNativeId: sid2,
          },
          isBusy: () => false,
          entitySpec: () => spec,
          readCurrentSession: (conv) =>
            ctx.sessions.currentSessionForConversation(conv, true, false, {
              ignoreOwnChanging: true,
              observeExternalProcesses: true,
            }),
          closeIdleAgent: async () => {
            // Simulate owner pressing Stop concurrently while agent closes!
            store!.update(chat.id, {
              ownerStop: {
                version: 1,
                scope: 'conversation',
                targetId: chat.id,
                stopped: true,
                revision: 1,
                updatedAt: new Date().toISOString(),
                reason: 'owner_stop',
              } as any,
            });
            return false;
          },
          refreshCatalog: () => {},
        }),
      (err: any) => err?.status === 409 && /control state|changed/i.test(err?.message || ''),
    );
    assert.equal(store.get(chat.id).nativeId, sid2, 'R2-04: chat must stay bound when ownerStop changed mid-rotation');
    assert.equal(fs.existsSync(f2), true, 'R2-04: source file must stay untouched');
  } finally {
    try {
      store?.close();
    } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G159-R2 (R2-07, R2-08): synchronous activeLocks reservation blocks concurrent acquire without leaking changing; hygiene barrier blocks chat create, switch-engine, and profile switch at commit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-r2-lock-'));
  let store: Store | null = null;
  try {
    const dbPath = path.join(dir, 'workspace.sqlite');
    const userRoot = path.join(dir, 'home');
    fs.mkdirSync(path.join(userRoot, '.codex'), {recursive: true});
    fs.mkdirSync(path.join(userRoot, '.codex-work'), {recursive: true});

    store = new Store(dbPath);
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    const sidA = 'b1000001-0001-4001-8001-000000000001';
    const sidB = 'b1000002-0002-4002-8002-000000000002';

    store.create({
      id: 'chat-lock-a', title: 'A', project: 'Proj', entity: '', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: sidA, nativePath: null, status: 'idle', pool: ['.codex', '.codex-work'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    store.create({
      id: 'chat-lock-b', title: 'B', project: 'Proj', entity: '', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: sidB, nativePath: null, status: 'idle', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });

    const cfg = {
      userRoot,
      databasePath: dbPath,
      runtime: path.join(dir, 'runtime'),
      work: path.join(dir, 'work'),
      projects: path.join(dir, 'projects'),
      testMode: true,
      codex: 'codex',
      claude: 'claude',
      gemini: 'gemini',
      localHostId: 'test-host',
      localHostLabel: 'TestHost',
    } as unknown as Config;

    const ctx = createTestManagerContext({
      cfg,
      store,
      workspaceMail: mail,
      ownerTasks,
      observeExternalProcesses: async () => ({checkedAt: new Date().toISOString(), processes: [], error: null}),
      sessions: {
        currentSessionForConversation: async () =>
          ({controlRevision: 'r1', execution: {kind: 'saved'}, ownership: {mode: 'saved'}} as any),
        checkSettingLifecycle: async () => {},
      },
    });

    // Attach a slow-closing idle agent on chat-lock-a to expose async overlap!
    let resolveClose!: () => void;
    ctx.lanes.setAgent('chat-lock-a', {
      close: () => new Promise<void>((r) => { resolveClose = r; }),
      closed: false,
    } as any);

    // --- R2-07: Fire TWO overlapping acquire(compress) requests for DIFFERENT chats ---
    const req1Promise = handleHygieneLockRequest(
      {action: 'acquire', mode: 'compress', token: 'tok-A', profile: '.codex', sessionId: sidA, ttlSeconds: 60},
      ctx,
    );
    // Synchronously (while req1 is awaiting), fire req2 for chat-lock-b!
    const req2 = await handleHygieneLockRequest(
      {action: 'acquire', mode: 'compress', token: 'tok-B', profile: '.codex', sessionId: sidB, ttlSeconds: 60},
      ctx,
    );
    assert.equal(req2.status, 409);
    assert.equal(req2.body.code, 'LOCK_HELD');
    assert.equal(ctx.lanes.isChanging('chat-lock-b'), false, 'R2-07: rejected concurrent lock must never leak changing');

    // Wait until close() hook is registered, then finish closing agent A
    await new Promise((r) => setTimeout(r, 15));
    resolveClose();
    const req1 = await req1Promise;
    assert.equal(req1.status, 200);
    assert.equal(ctx.lanes.isChanging('chat-lock-a'), true);

    // Verify action works while held
    const ver1 = await handleHygieneLockRequest({action: 'verify', token: 'tok-A'}, ctx);
    assert.equal(ver1.status, 200);
    assert.equal(ver1.body.held, true);

    // --- R2-08: While compress lock for (.codex, sidA) is active, switch-engine & accountOps & commit create MUST reject ---
    await assert.rejects(
      () =>
        executeSwitchEngine({
          store: store!,
          chatId: 'chat-lock-a',
          request: {targetEngine: 'gemini', targetProfile: '.gemini', targetModel: 'gemini-3'},
          isBusy: () => false,
          entitySpec: () => undefined,
          allProfiles: () => [
            {id: '.codex', engine: 'codex', path: path.join(userRoot, '.codex'), hasLogin: true, model: 'gpt-5'} as any,
            {id: '.gemini', engine: 'gemini', path: path.join(userRoot, '.gemini'), hasLogin: true, model: 'gemini-3'} as any,
          ],
          readCurrentSession: async () => ({controlRevision: 'r1'} as any),
          closeIdleAgent: async () => {},
          refreshCatalog: () => {},
          assertNoHygieneBarrier: (target) => assertNoHygieneBarrier(ctx.lanes, target),
        }),
      (err: any) => err?.status === 409,
    );

    const accountOps = createAccountOps(ctx);
    await assert.rejects(
      () =>
        accountOps.applyAccountSelection(
          store!.get('chat-lock-a'),
          {id: '.codex-work', engine: 'codex', path: path.join(userRoot, '.codex-work'), hasLogin: true, model: 'gpt-5'} as any,
          'gpt-5',
          {},
        ),
      (err: any) => err?.status === 409,
    );

    // Non-conflicting target (different sessionId or different engine) is allowed under compress lock
    assert.doesNotThrow(() =>
      assertNoHygieneBarrier(ctx.lanes, {engine: 'gemini', profile: '.gemini', sessionId: 'other-sid'}),
    );
    assert.doesNotThrow(() =>
      assertNoHygieneBarrier(ctx.lanes, {engine: 'codex', profile: '.codex', sessionId: sidB}),
    );

    // Release tok-A -> changing cleared & verify now returns 409 LOCK_EXPIRED
    const rel = await handleHygieneLockRequest({action: 'release', token: 'tok-A'}, ctx);
    assert.equal(rel.status, 200);
    assert.equal(rel.body.released, true);
    assert.equal(ctx.lanes.isChanging('chat-lock-a'), false);
    const verAfter = await handleHygieneLockRequest({action: 'verify', token: 'tok-A'}, ctx);
    assert.equal(verAfter.status, 409);
    assert.equal(verAfter.body.code, 'LOCK_EXPIRED');

    // --- R2-08 (b): archive_prune barrier acquired DURING body(req) blocks POST /api/conversations at commit point ---
    ctx.body = async () => {
      // Acquire archive_prune AFTER route started reading body!
      const lock = await handleHygieneLockRequest(
        {action: 'acquire', mode: 'archive_prune', token: 'tok-prune-race', candidates: []},
        ctx,
      );
      assert.equal(lock.status, 200);
      return {engine: 'codex', profile: '.codex', title: 'RaceChat'};
    };
    const rCreate = mockRes();
    await assert.rejects(
      () =>
        handleManagerChatRoute(
          {method: 'POST'} as any,
          rCreate.res,
          new URL('http://127.0.0.1/api/conversations'),
          ['api', 'conversations'],
          ctx,
        ),
      (err: any) => err?.status === 409 && err?.code === 'BUSY',
    );
    await handleHygieneLockRequest({action: 'release', token: 'tok-prune-race'}, ctx);
  } finally {
    try {
      store?.close();
    } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G159-R2 (R2-11, R2-12, R2-14, R2-16): profile_switched history preserved across rotation, cross-engine & self canonicalBinding protected, missing file_identity_json refused, and pre-commit failures leave zero orphan archives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-r2-rot-'));
  let store: Store | null = null;
  try {
    const userRoot = path.join(dir, 'home');
    const sessA = path.join(userRoot, '.codex-a', 'sessions', '2026', '11', '01');
    const sessB = path.join(userRoot, '.codex-b', 'sessions', '2026', '11', '01');
    fs.mkdirSync(sessA, {recursive: true});
    fs.mkdirSync(sessB, {recursive: true});
    const dbPath = path.join(dir, 'data', 'workspace.sqlite');
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});

    store = new Store(dbPath);
    installNativeArchives(store.db);
    const cfg = {userRoot, databasePath: dbPath, testMode: true} as Config;
    const okObs = async () =>
      ({controlRevision: 'rev-ok', execution: {kind: 'saved'}, ownership: {mode: 'saved'}} as any);

    // --- R2-11: Real profile_switched superseded source preserved in conversationHistoryView BEFORE and AFTER rotation ---
    const sidSwitched = 'c1000001-0001-4001-8001-000000000001';
    const fB = path.join(sessB, `rollout-2026-11-01-${sidSwitched}.jsonl`);
    const bytesB = makeRollout(sidSwitched, 12);
    fs.writeFileSync(fB, bytesB);

    const hist = store.canonical.history;
    const projUuid = '11111111-1111-4111-8111-111111111111';
    hist.project({projectId: projUuid, name: 'Proj', description: '', manifestRevision: '1', manifestSource: '', manifestSourceHash: null});
    hist.conversation({ref: {namespace: 'native:codex:.codex-a', id: sidSwitched}, title: 'Switched A', projectId: projUuid, entityId: 'Sw'});
    hist.conversation({ref: {namespace: 'native:codex:.codex-b', id: sidSwitched}, title: 'Switched B', projectId: projUuid, entityId: 'Sw'});
    hist.putMessage(
      {
        ref: {namespace: 'native:codex:.codex-a', id: 'msg-from-old-prof'},
        conversation: {namespace: 'native:codex:.codex-a', id: sidSwitched},
        position: 0,
        kind: 'assistant',
        authorId: 'assistant',
        sourceCreatedAt: '2026-11-01T09:00:00.000Z',
        receivedAt: '2026-11-01T09:00:00.000Z',
      },
      {
        ref: {namespace: 'native:codex:.codex-a', id: 'msg-from-old-prof', version: 1},
        blocks: [{type: 'text', text: 'History from superseded .codex-a before profile switch'}],
        editedAt: null,
        completeness: 'complete',
      },
    );
    hist.putMessage(
      {
        ref: {namespace: 'native:codex:.codex-b', id: 'msg-from-new-prof'},
        conversation: {namespace: 'native:codex:.codex-b', id: sidSwitched},
        position: 0,
        kind: 'assistant',
        authorId: 'assistant',
        sourceCreatedAt: '2026-11-01T10:00:00.000Z',
        receivedAt: '2026-11-01T10:00:00.000Z',
      },
      {
        ref: {namespace: 'native:codex:.codex-b', id: 'msg-from-new-prof', version: 1},
        blocks: [{type: 'text', text: 'History from active .codex-b after profile switch'}],
        editedAt: null,
        completeness: 'complete',
      },
    );

    store.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT, profile TEXT, session_id TEXT, project_id TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT);
    `);
    store.db.prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)').run(
      'native_source_roots',
      JSON.stringify({version: 1, approvedRoots: {rA: path.join(userRoot, '.codex-a'), rB: path.join(userRoot, '.codex-b')}}),
    );
    const stB = fs.statSync(fB, {bigint: true});
    // Predecessor .codex-a is supersededBy='src-b' with unknown.code='profile_switched'!
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-a', 'codex', '.codex-a', sidSwitched, 'Proj',
      JSON.stringify({
        id: 'src-a', seedHash: 'gen-a', rootId: 'rA', relativePath: `sessions/2026/11/01/rollout-2026-11-01-${sidSwitched}.jsonl`,
        status: 'unknown', supersededBy: 'src-b', unknown: {code: 'profile_switched'},
        identity: {engine: 'codex', profile: '.codex-a', sessionId: sidSwitched, namespace: 'native:codex:.codex-a'},
        fileIdentity: {dev: '1', ino: '1', birthtimeNs: '1'}, cursor: {offset: 100},
      }),
    );
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-b', 'codex', '.codex-b', sidSwitched, 'Proj',
      JSON.stringify({
        id: 'src-b', seedHash: 'gen-b', rootId: 'rB', relativePath: path.relative(path.join(userRoot, '.codex-b'), fB),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex-b', sessionId: sidSwitched, namespace: 'native:codex:.codex-b'},
        fileIdentity: {dev: String(stB.dev), ino: String(stB.ino), birthtimeNs: String(stB.birthtimeNs)},
        cursor: {offset: bytesB.length},
      }),
    );

    store.create({
      id: 'chat-r2-11', title: 'Sw', project: 'Proj', entity: 'Sw', cwd: dir,
      engine: 'codex', profile: '.codex-b', model: 'gpt-5', effort: 'high',
      nativeId: sidSwitched, nativePath: fB, nativeHistoryProfiles: ['.codex-a', '.codex-b'],
      status: 'completed', pool: ['.codex-b'], autoContinue: false, runFile: null,
      bootstrap: '', task: '', taskState: '', testSession: false,
    });

    const beforeView = conversationHistoryView(store, 'chat-r2-11', {view: 'messages'});
    const beforeTexts = beforeView.items.map((x: any) => x.text).sort();
    assert.equal(beforeTexts.length, 2, 'R2-11: both profile_switched .codex-a and active .codex-b visible before rotation');

    await executeRotateSession({
      store, cfg, chatId: 'chat-r2-11', request: {removeNativeFile: false},
      isBusy: () => false, entitySpec: () => undefined, readCurrentSession: okObs,
      closeIdleAgent: async () => false, refreshCatalog: () => {},
    });

    const afterView = conversationHistoryView(store, 'chat-r2-11', {view: 'messages'});
    const afterTexts = afterView.items.filter((x: any) => x.source === 'canonical_history').map((x: any) => x.text).sort();
    assert.deepEqual(afterTexts, beforeTexts, 'R2-11: exact same canonical messages preserved after rotation');

    // --- R2-12: Cross-engine canonicalBinding protects parent; self canonicalBinding protects subagent ---
    const sidCross = 'c1000002-0002-4002-8002-000000000002';
    const fCross = path.join(sessB, `rollout-2026-11-01-${sidCross}.jsonl`);
    fs.writeFileSync(fCross, makeRollout(sidCross, 10));
    store.create({
      id: 'chat-cross-owner', title: 'CrossOwner', project: 'Proj', entity: '', cwd: dir,
      engine: 'codex', profile: '.codex-b', model: 'gpt-5', effort: 'high',
      nativeId: sidCross, nativePath: fCross, status: 'completed', pool: ['.codex-b'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });
    // Another chat currently on GEMINI still has canonicalBinding pointing to (.codex-b, sidCross)!
    store.create({
      id: 'chat-other-gemini', title: 'OtherGem', project: 'Proj', entity: '', cwd: dir,
      engine: 'gemini', profile: '.gemini', model: 'gemini-3', effort: 'high',
      nativeId: 'c1000009-0009-4009-8009-000000000009', nativePath: null,
      canonicalBinding: JSON.stringify([dir, sidCross, '.codex-b', 'gpt-5']),
      status: 'completed', pool: ['.gemini'], autoContinue: false, runFile: null,
      bootstrap: '', task: '', taskState: '', testSession: false,
    });
    const crossRot = await executeRotateSession({
      store, cfg, chatId: 'chat-cross-owner', request: {removeNativeFile: true},
      isBusy: () => false, entitySpec: () => undefined, readCurrentSession: okObs,
      closeIdleAgent: async () => false, refreshCatalog: () => {},
    });
    assert.equal(crossRot.rotated.fileRemoved, false);
    assert.equal(crossRot.rotated.fileRetainedReason, 'shared_with_other_conversation');
    assert.equal(fs.existsSync(fCross), true, 'R2-12: cross-engine canonicalBinding must protect parent file');

    // Self canonicalBinding referencing a subagent protects that subagent from pruning
    const sidParentSelf = 'c1000003-0003-4003-8003-000000000003';
    const sidSubSelf = 'c1000004-0004-4004-8004-000000000004';
    const fParentSelf = path.join(sessB, `rollout-2026-11-01-${sidParentSelf}.jsonl`);
    const fSubSelf = path.join(sessB, `rollout-2026-11-01-${sidSubSelf}.jsonl`);
    fs.writeFileSync(fParentSelf, makeRollout(sidParentSelf, 10));
    fs.writeFileSync(fSubSelf, makeRollout(sidSubSelf, 10, sidParentSelf));
    store.create({
      id: 'chat-self-canon-sub', title: 'SelfSub', project: 'Proj', entity: '', cwd: dir,
      engine: 'codex', profile: '.codex-b', model: 'gpt-5', effort: 'high',
      nativeId: sidParentSelf, nativePath: fParentSelf,
      canonicalBinding: JSON.stringify([dir, sidSubSelf, '.codex-b', 'gpt-5']),
      status: 'completed', pool: ['.codex-b'], autoContinue: false, runFile: null,
      bootstrap: '', task: '', taskState: '', testSession: false,
    });
    const subRot = await executeRotateSession({
      store, cfg, chatId: 'chat-self-canon-sub', request: {removeNativeFile: true, pruneSubagents: true},
      isBusy: () => false, entitySpec: () => undefined, readCurrentSession: okObs,
      closeIdleAgent: async () => false, refreshCatalog: () => {},
    });
    assert.equal(subRot.rotated.fileRemoved, true);
    assert.equal(subRot.rotated.prunedSubagents, 0);
    assert.equal(fs.existsSync(fSubSelf), true, 'R2-12: subagent referenced in own canonicalBinding must survive');

    // --- R2-14 & R2-16: Empty file_identity_json refused BEFORE archiving (zero orphan archive files!) ---
    const sidNoId = 'c1000005-0005-4005-8005-000000000005';
    const fNoId = path.join(sessA, `rollout-2026-11-01-${sidNoId}.jsonl`);
    const bytesNoId = makeRollout(sidNoId, 10);
    fs.writeFileSync(fNoId, bytesNoId);
    const stNoId = fs.statSync(fNoId, {bigint: true});
    const canonicalArchFile = path.join(dir, 'data', 'archive', 'no-ident.bin');
    fs.mkdirSync(path.dirname(canonicalArchFile), {recursive: true});
    fs.writeFileSync(canonicalArchFile, bytesNoId);

    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'src-no-ident', 'codex', '.codex-a', sidNoId, 'Proj',
      JSON.stringify({
        id: 'src-no-ident', generation: 'gen-no-id', seedHash: 'gen-no-id',
        rootId: 'rA', relativePath: path.relative(path.join(userRoot, '.codex-a'), fNoId),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex-a', sessionId: sidNoId},
        fileIdentity: {dev: String(stNoId.dev), ino: String(stNoId.ino), birthtimeNs: String(stNoId.birthtimeNs)},
        cursor: {offset: bytesNoId.length},
      }),
    );
    registerNativeArchive(store.db, {
      archiveId: 'arch-no-ident',
      sourceId: 'src-no-ident',
      generation: 'gen-no-id',
      engine: 'codex',
      profile: '.codex-a',
      sessionId: sidNoId,
      file: canonicalArchFile,
      confirmedBytes: bytesNoId.length,
      sealed: false,
      sha256: null,
      fileIdentity: {dev: '', ino: ''}, // Empty/incomplete identity!
    });
    store.db.prepare('UPDATE history_native_archives SET file_identity_json=? WHERE archive_id=?').run('{}', 'arch-no-ident');

    store.create({
      id: 'chat-r2-14', title: 'NoIdent', project: 'Proj', entity: '', cwd: dir,
      engine: 'codex', profile: '.codex-a', model: 'gpt-5', effort: 'high',
      nativeId: sidNoId, nativePath: fNoId, status: 'completed', pool: ['.codex-a'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });

    const archDirA = path.join(rotatedSessionArchiveRoot(cfg), 'codex', '.codex-a');
    const beforeArchFiles = fs.existsSync(archDirA) ? fs.readdirSync(archDirA) : [];
    await assert.rejects(
      () =>
        executeRotateSession({
          store: store!, cfg, chatId: 'chat-r2-14', request: {removeNativeFile: true},
          isBusy: () => false, entitySpec: () => undefined, readCurrentSession: okObs,
          closeIdleAgent: async () => false, refreshCatalog: () => {},
        }),
      (err: any) => err?.status === 409 && /file_identity_json|file identity/i.test(err?.message || ''),
    );
    const archRow = store.db.prepare('SELECT sealed, sha256 FROM history_native_archives WHERE archive_id=?').get('arch-no-ident') as any;
    assert.equal(archRow.sealed, 0);
    assert.equal(archRow.sha256, null);
    const afterArchFiles = fs.existsSync(archDirA) ? fs.readdirSync(archDirA) : [];
    assert.deepEqual(afterArchFiles, beforeArchFiles, 'R2-16: rejected rotation must leave ZERO orphan archive files');
  } finally {
    try {
      store?.close();
    } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});

test('G159-R2 Python (R2-01, R2-05, R2-06, R2-09, R2-10, R2-13, R2-15): handle-bound SHA-256 unlink, fresh HNS proofs under lock, TTL expiry abort, offline PID guard, dead_leftover HNS pair, post-switch historyProfiles, and strict HNS validation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g159-r2-py-'));
  let store: Store | null = null;
  let server: http.Server | null = null;
  const py = findPython();
  const script = path.resolve('scripts/codex-session-hygiene.py');
  try {
    const userRoot = path.join(dir, 'home');
    const sessMain = path.join(userRoot, '.codex', 'sessions', '2026', '11', '01');
    const sessOld = path.join(userRoot, '.codex-old', 'sessions', '2026', '11', '01');
    fs.mkdirSync(sessMain, {recursive: true});
    fs.mkdirSync(sessOld, {recursive: true});
    const runtimeDir = path.join(dir, 'runtime');
    fs.mkdirSync(runtimeDir, {recursive: true});
    const dbPath = path.join(dir, 'data', 'workspace.sqlite');
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    const archiveDir = path.join(dir, 'archives');

    store = new Store(dbPath);
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_sources(id TEXT PRIMARY KEY, engine TEXT, profile TEXT, session_id TEXT, project_id TEXT, data TEXT);
      CREATE TABLE IF NOT EXISTS harness_store_meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS history_artifacts(namespace TEXT, id TEXT, kind TEXT, metadata_json TEXT, PRIMARY KEY(namespace, id));
    `);
    store.db.prepare('INSERT OR REPLACE INTO harness_store_meta VALUES(?,?)').run(
      'native_source_roots',
      JSON.stringify({version: 1, approvedRoots: {rMain: path.join(userRoot, '.codex'), rOld: path.join(userRoot, '.codex-old')}}),
    );

    // --- R2-09: --offline --apply MUST fail closed if manager-process.json points to a live PID! ---
    const cfgOfflinePath = path.join(dir, 'cfg-offline.json');
    fs.writeFileSync(cfgOfflinePath, JSON.stringify({userRoot, databasePath: dbPath, runtime: runtimeDir, testMode: true}), 'utf8');
    const metaPath = path.join(runtimeDir, 'manager-process.json');
    fs.writeFileSync(metaPath, JSON.stringify({pid: process.pid, port: 0}), 'utf8');
    await assert.rejects(
      () => execFileAsync(py, ['-B', '-X', 'utf8', script, '--config', cfgOfflinePath, '--offline', '--apply']),
      (err: any) => /Refusing --offline --apply|live manager PID/i.test(String(err?.stderr || err?.message || '')),
    );
    fs.unlinkSync(metaPath);

    // --- R2-15 (a): Corrupted HNS column/identity mismatch MUST fail closed ---
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'hns-corrupt', 'codex', '.codex', 'd1000001-0001-4001-8001-000000000001', 'Proj',
      JSON.stringify({id: 'hns-corrupt', identity: {}}),
    );
    await assert.rejects(
      () => execFileAsync(py, ['-B', '-X', 'utf8', script, '--config', cfgOfflinePath, '--offline', '--dry-run']),
      (err: any) => /column\/identity mismatch/i.test(String(err?.stderr || err?.message || '')),
    );
    store.db.prepare('DELETE FROM harness_native_sources WHERE id=?').run('hns-corrupt');

    // --- R2-15 (b): Path traversal '..' in HNS relativePath MUST fail closed ---
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'hns-trav', 'codex', '.codex', 'd1000001-0001-4001-8001-000000000001', 'Proj',
      JSON.stringify({
        id: 'hns-trav', rootId: 'rMain', relativePath: '../escape.jsonl', status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: 'd1000001-0001-4001-8001-000000000001'},
        fileIdentity: {dev: '1', ino: '1', birthtimeNs: '1'}, cursor: {offset: 10},
      }),
    );
    await assert.rejects(
      () => execFileAsync(py, ['-B', '-X', 'utf8', script, '--config', cfgOfflinePath, '--offline', '--dry-run']),
      (err: any) => /traversal|escapes/i.test(String(err?.stderr || err?.message || '')),
    );
    store.db.prepare('DELETE FROM harness_native_sources WHERE id=?').run('hns-trav');

    // --- Setup R2-10 (dead_leftover protected by HNS pair), R2-13 (post-switch historyProfiles), R2-01 (same-size/mtime swap), R2-05 (fresh HNS proof under lock) ---
    const idHnsDead = 'd1000002-0002-4002-8002-000000000002';
    const fHnsMain = path.join(sessMain, `rollout-2026-11-01-${idHnsDead}.jsonl`);
    const bytesHnsMain = makeRollout(idHnsDead, 15);
    fs.writeFileSync(fHnsMain, bytesHnsMain);
    setAgeDays(fHnsMain, 20);
    const stHnsMain = fs.statSync(fHnsMain, {bigint: true});
    const fHnsBak = path.join(sessMain, `rollout-2026-11-01-${idHnsDead}.jsonl.bak`);
    fs.writeFileSync(fHnsBak, 'important-hns-backup-tail');
    setAgeDays(fHnsBak, 20);
    store.db.prepare('INSERT INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
      'hns-dead-pair', 'codex', '.codex', idHnsDead, 'Proj',
      JSON.stringify({
        id: 'hns-dead-pair', seedHash: 'g1', rootId: 'rMain',
        relativePath: path.relative(path.join(userRoot, '.codex'), fHnsMain),
        status: 'ready',
        identity: {engine: 'codex', profile: '.codex', sessionId: idHnsDead},
        fileIdentity: {dev: String(stHnsMain.dev), ino: String(stHnsMain.ino), birthtimeNs: String(stHnsMain.birthtimeNs)},
        cursor: {offset: bytesHnsMain.length},
      }),
    );

    // R2-13: Chat switched from codex to gemini with savedSessionsByEngine.codex + historical profile .codex-old
    const idHistSwitched = 'd1000003-0003-4003-8003-000000000003';
    const fOldHist = path.join(sessOld, `rollout-2026-11-01-${idHistSwitched}.jsonl`);
    fs.writeFileSync(fOldHist, makeRollout(idHistSwitched, 15));
    setAgeDays(fOldHist, 20);
    store.create({
      id: 'chat-switched-gem', title: 'SwGem', project: 'Proj', entity: '', cwd: dir,
      engine: 'gemini', profile: '.gemini', model: 'gemini-3', effort: 'high',
      nativeId: 'd1000099-0099-4099-8099-000000000099', nativePath: null,
      nativeHistoryProfiles: ['.codex-old'],
      savedSessionsByEngine: {
        codex: {profile: '.codex', model: 'gpt-5', nativeId: idHistSwitched, savedAt: '2026-11-01T00:00:00Z', historyProfiles: ['.codex', '.codex-old']},
      },
      status: 'completed', pool: ['.gemini'], autoContinue: false, runFile: null,
      bootstrap: '', task: '', taskState: '', testSession: false,
    });

    // R2-01: Unrelated archive candidate whose contents are swapped WITH IDENTICAL SIZE & MTIME between archive and unlink!
    const idSwap = 'd1000004-0004-4004-8004-000000000004';
    const fSwap = path.join(sessMain, `rollout-2026-11-01-${idSwap}.jsonl`);
    const origSwapBytes = makeRollout(idSwap, 15);
    fs.writeFileSync(fSwap, origSwapBytes);
    setAgeDays(fSwap, 20);
    const swapStat = fs.statSync(fSwap);

    // R2-05: Active idle chat initially with NO HNS; mock server injects an unprovable HNS row DURING acquire_compress!
    const idFreshHns = 'd1000005-0005-4005-8005-000000000005';
    const fFreshHns = path.join(sessMain, `rollout-2026-11-01-${idFreshHns}.jsonl`);
    const freshHnsBytes = makeRollout(idFreshHns, 30);
    fs.writeFileSync(fFreshHns, freshHnsBytes);
    setAgeDays(fFreshHns, 20);
    const stFreshHns = fs.statSync(fFreshHns, {bigint: true});
    store.create({
      id: 'chat-fresh-hns', title: 'FreshHns', project: 'Proj', entity: '', cwd: dir,
      engine: 'codex', profile: '.codex', model: 'gpt-5', effort: 'high',
      nativeId: idFreshHns, nativePath: fFreshHns, status: 'completed', pool: ['.codex'],
      autoContinue: false, runFile: null, bootstrap: '', task: '', taskState: '', testSession: false,
    });

    let simulateExpiredLock = false;
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/health') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      if (url.pathname === '/internal/maintenance/hygiene-lock') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        if (body.action === 'release') {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ok: true, released: true}));
          return;
        }
        if (body.action === 'verify') {
          if (simulateExpiredLock) {
            res.writeHead(409, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({ok: false, held: false, code: 'LOCK_EXPIRED'}));
          } else {
            res.writeHead(200, {'Content-Type': 'application/json'});
            res.end(JSON.stringify({ok: true, held: true, remainingMs: 60000}));
          }
          return;
        }
        if (body.action === 'acquire' && body.mode === 'archive_prune') {
          // R2-01 attack: right AFTER archiving completed and BEFORE unlink, replace fSwap with
          // different bytes of EXACT SAME SIZE and EXACT SAME MTIME!
          if (!simulateExpiredLock && fs.existsSync(fSwap)) {
            const mutated = Buffer.from(origSwapBytes);
            mutated[mutated.length - 5] = mutated[mutated.length - 5] === 0x58 ? 0x59 : 0x58;
            fs.writeFileSync(fSwap, mutated);
            fs.utimesSync(fSwap, swapStat.atime, swapStat.mtime);
          }
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(
            JSON.stringify({
              ok: true,
              token: body.token,
              expiresAt: Date.now() + 60000,
              approvedPaths: (body.candidates || []).map((c: any) => c.filePath),
              rejectedPaths: [],
            }),
          );
          return;
        }
        if (body.action === 'acquire' && body.mode === 'compress') {
          // R2-05 attack: inject a brand-new HNS row lacking snapshot proof DURING acquire_compress!
          store!.db.prepare('INSERT OR REPLACE INTO harness_native_sources VALUES(?,?,?,?,?,?)').run(
            'hns-injected-under-lock', 'codex', '.codex', idFreshHns, 'Proj',
            JSON.stringify({
              id: 'hns-injected-under-lock', seedHash: 'g-new', rootId: 'rMain',
              relativePath: path.relative(path.join(userRoot, '.codex'), fFreshHns),
              status: 'ready',
              identity: {engine: 'codex', profile: '.codex', sessionId: idFreshHns},
              fileIdentity: {dev: String(stFreshHns.dev), ino: String(stFreshHns.ino), birthtimeNs: String(stFreshHns.birthtimeNs)},
              cursor: {offset: freshHnsBytes.length},
              // No snapshotArtifact -> proof = None!
            }),
          );
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ok: true, token: body.token, expiresAt: Date.now() + 60000, lockedChatIds: ['chat-fresh-hns']}));
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port;
    const cfgLivePath = path.join(dir, 'cfg-live.json');
    fs.writeFileSync(cfgLivePath, JSON.stringify({userRoot, databasePath: dbPath, managerPort: port, testMode: true}), 'utf8');

    const run1 = await execFileAsync(py, [
      '-B', '-X', 'utf8', script,
      '--config', cfgLivePath, '--keep-days', '7', '--min-compress-bytes', '1024',
      '--archive-dir', archiveDir, '--require-manager-lock', '--apply',
    ]);
    const out1 = JSON.parse(run1.stdout.trim().split('\n').pop()!);
    assert.deepEqual(out1.errors, []);

    // R2-10: .bak protected by HNS pair was NOT deleted!
    assert.equal(out1.partA.candidateDeadCount, 0);
    assert.equal(fs.existsSync(fHnsBak), true, 'R2-10: dead_leftover matching HNS (profile, uuid) must be protected');

    // R2-13: .codex-old historical profile file after switching to Gemini was NOT archived/deleted!
    assert.equal(fs.existsSync(fOldHist), true, 'R2-13: post-switch Codex historyProfiles must be protected');

    // R2-01: Replaced file with identical size + mtime was REFUSED by handle-bound SHA-256 check!
    assert.equal(out1.partA.archivedCount, 0);
    assert.equal(out1.partA.skippedUnlinkCount, 1);
    assert.equal(fs.existsSync(fSwap), true, 'R2-01: replaced file with same size & mtime MUST NOT be deleted');

    // R2-05: Part B re-fetched fresh HNS proof under lock, saw None, and refused compression!
    assert.equal(out1.partB.compressedCount, 0);
    assert.equal(out1.partB.skippedReasons.skipped_missing_snapshot_proof, 1);
    assert.equal(fs.existsSync(fFreshHns), true, 'R2-05: fresh HNS proof under lock must block compression');
    assert.equal(fs.existsSync(fFreshHns + '.zst'), false);

    // --- R2-06: Expired lock on verify MUST abort Part A unlink without deleting any file ---
    const idTtl = 'd1000006-0006-4006-8006-000000000006';
    const fTtl = path.join(sessMain, `rollout-2026-11-01-${idTtl}.jsonl`);
    fs.writeFileSync(fTtl, makeRollout(idTtl, 12));
    setAgeDays(fTtl, 20);
    simulateExpiredLock = true;
    let ttlOut: any = null;
    try {
      await execFileAsync(py, [
        '-B', '-X', 'utf8', script,
        '--config', cfgLivePath, '--keep-days', '7', '--no-compress',
        '--archive-dir', archiveDir, '--require-manager-lock', '--apply',
      ]);
      assert.fail('expected non-zero exit when archive_prune lock expires before unlink');
    } catch (err: any) {
      ttlOut = JSON.parse(String(err.stdout || '').trim().split('\n').pop() || '{}');
    }
    assert.ok(ttlOut.errors.some((e: string) => /expired|lost/i.test(e)));
    assert.equal(ttlOut.partA.archivedCount, 0);
    assert.equal(fs.existsSync(fTtl), true, 'R2-06: file MUST NOT be deleted after lock expiry');
  } finally {
    if (server) { await new Promise<void>((r) => server!.close(() => r())); }
    try { store?.close(); } catch {}
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 50});
  }
});
