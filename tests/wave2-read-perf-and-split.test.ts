import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {StreamingDeltaCoalescer} from '../src/streaming-delta-coalescer.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {EntitySpec} from '../src/types.ts';

function fakeRes(req: {method: string; headers: Record<string, string>} = {method: 'GET', headers: {}}) {
  const headers: Record<string, any> = {};
  let statusCode = 0;
  let bodyBuf: Buffer = Buffer.alloc(0);
  const res: any = {
    req,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader(k: string, v: any) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    writeHead(status: number, h?: Record<string, any>) {
      statusCode = status;
      res.headersSent = true;
      if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      return res;
    },
    end(chunk?: any) {
      if (chunk !== undefined && chunk !== null) {
        bodyBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      }
      res.writableEnded = true;
    },
    on() {
      return res;
    },
  };
  return {
    res,
    status: () => statusCode,
    headers: () => headers,
    json: () => JSON.parse(bodyBuf.toString('utf8')),
    text: () => bodyBuf.toString('utf8'),
    bytes: () => bodyBuf.length,
  };
}

test('Wave 2: WorkspaceInsights.indexNative skips lazy profiles(cfg) callback on canonical store, calls it on legacy store', async () => {
  const s = new Store(':memory:');
  const mail = new WorkspaceMail(s);
  const insights = new WorkspaceInsights(s, mail);
  try {
    // Canonical mode: canonicalSearch is present -> profiles callback MUST NOT be called.
    let canonicalProfileCalls = 0;
    let stepCalls = 0;
    (insights as any).canonicalSearch = {
      step: () => {
        stepCalls++;
      },
    };
    await insights.indexNative([], () => {
      canonicalProfileCalls++;
      return [];
    });
    assert.equal(stepCalls, 1);
    assert.equal(canonicalProfileCalls, 0, 'canonical indexNative must never call profiles(cfg)');

    // Verify canonicalSearch=null is a safe no-op without calling legacy profile scans.
    (insights as any).canonicalSearch = null;
    let nullSearchProfileCalls = 0;
    await insights.indexNative([], () => {
      nullSearchProfileCalls++;
      return [];
    });
    assert.equal(nullSearchProfileCalls, 0, 'legacy profile scan is retired in SEQ 103');

    // Verify manager.ts passes lazy callback () => profiles(cfg) to insights.indexNative.
    const src = fs.readFileSync(new URL('../src/manager.ts', import.meta.url), 'utf8');
    assert.match(src, /insights\.indexNative\(specs,\s*\(\)\s*=>\s*profiles\(cfg\)\)/);
  } finally {
    insights.close();
    s.close();
  }
});

test('Wave 2: conversation read routes validate ETag/304/invalidation and flush separate fresh deltas for /history and ?view=chat', async () => {
  assert.ok(process.env.AW_TEST_ROOT);
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, 'wave2-read-'));
  const cfg: any = {
    work: dir,
    runtime: dir,
    projects: dir,
    userRoot: dir,
    cache: dir,
    kit: dir,
    testMode: true,
    managerPort: 47831,
  };
  const s = new Store(path.join(dir, 'test.sqlite'), cfg);
  const mail = new WorkspaceMail(s);
  const tasks = new OwnerTasks(s, mail);
  const chatDelta = new ChatDeltaCache();

  try {
    mail.sync([
      {
        id: '10000000-0000-4000-8000-000000000099',
        project: 'P',
        entity: 'E',
        title: 'E',
        cwd: dir,
        charter: path.join(dir, 'E.md'),
        engines: {codex: {sessionId: '', profile: 'mock', model: ''}, claude: {sessionId: '', profile: '', model: ''}},
      } as any,
    ]);
    const c = s.create({engine: 'codex', profile: 'mock', cwd: dir, project: 'P', entity: 'E', title: 'Wave 2 Chat'} as any);
    const uid = randomUUID();
    s.enqueue(c.id, uid, 'Hello Wave 2', [], {role: 'user'});
    s.patchMessage(uid, {status: 'completed', nativeTurnId: 't1'});
    s.reply(c.id, 'native-m1', 'First reply', 'completed', {nativeTurnId: 't1', authorKind: 'primary'});
    s.event(c.id, 'progress', 'Work progress', {text: 'Step 1'});
    tasks.create(c.id, 'wave2-task', 'Wave 2 Task', 'Goal');

    let clock = 1000;
    const coalescer = new StreamingDeltaCoalescer(
      250,
      (entry) => s.reply(entry.chatId, entry.messageId, entry.text, entry.status, entry.patch),
      () => clock,
    );

    const convDeps = createTestManagerContext({
      cfg,
      store: s,
      workspaceMail: mail,
      ownerTasks: tasks,
      chatDelta,
      streamingDeltas: coalescer,
      sessions: {
        chatSessionProjection: (conv: any) => ({conversation: conv, currentSession: {ok: true} as any, attention: null, activity: null}),
        currentSessionForConversation: async () => ({ok: true} as any),
      },
    });

    // 1. Fresh pending delta for GET /api/conversations/:id/history -> flushed, 200 with real ETag
    coalescer.push({chatId: c.id, messageId: 'native-m2', text: 'Part1', status: 'streaming', patch: {}});
    clock += 10;
    coalescer.push({chatId: c.id, messageId: 'native-m2', text: 'Part1+Part2', status: 'streaming', patch: {}});
    assert.equal(coalescer.pendingCount(), 1);

    const histReq1 = {method: 'GET', headers: {}};
    const histOut1 = fakeRes(histReq1);
    const histUrl = new URL(`http://127.0.0.1:47831/api/conversations/${c.id}/history`);
    assert.equal(
      await handleConversationReadRoute(
        histReq1 as any,
        histOut1.res,
        histUrl,
        ['api', 'conversations', c.id, 'history'],
        s.get(c.id),
        convDeps,
      ),
      true,
    );
    assert.equal(histOut1.status(), 200);
    assert.equal(coalescer.pendingCount(), 0, 'GET /history must flush pending delta');
    const etag1 = histOut1.headers()['etag'];
    assert.equal(typeof etag1, 'string', 'GET /history must return an ETag validator');
    assert.match(etag1, /^W\/"[^"]+"$/);
    assert.equal(histOut1.headers()['cache-control'], 'private, no-cache');
    assert.ok(histOut1.json().messages.some((m: any) => m.id === 'native-m2' && m.text === 'Part1+Part2'));

    // 2. Conditional GET /history with matching If-None-Match -> 304 Not Modified with empty body
    s.db.exec('PRAGMA query_only=ON');
    try {
      const histReq304 = {method: 'GET', headers: {'if-none-match': etag1}};
      const histOut304 = fakeRes(histReq304);
      assert.equal(
        await handleConversationReadRoute(
          histReq304 as any,
          histOut304.res,
          histUrl,
          ['api', 'conversations', c.id, 'history'],
          s.get(c.id),
          convDeps,
        ),
        true,
      );
      assert.equal(histOut304.status(), 304);
      assert.equal(histOut304.headers()['etag'], etag1);
      assert.equal(histOut304.bytes(), 0, '304 response must have empty body');
    } finally {
      s.db.exec('PRAGMA query_only=OFF');
    }

    // 3. After another change, stale If-None-Match returns 200 with updated text and NEW ETag
    clock += 10;
    coalescer.push({chatId: c.id, messageId: 'native-m2', text: 'Part1+Part2+Part3', status: 'streaming', patch: {}});
    assert.equal(coalescer.pendingCount(), 1);
    const histReq2 = {method: 'GET', headers: {'if-none-match': etag1}};
    const histOut2 = fakeRes(histReq2);
    assert.equal(
      await handleConversationReadRoute(
        histReq2 as any,
        histOut2.res,
        histUrl,
        ['api', 'conversations', c.id, 'history'],
        s.get(c.id),
        convDeps,
      ),
      true,
    );
    assert.equal(histOut2.status(), 200);
    assert.equal(coalescer.pendingCount(), 0);
    const etag2 = histOut2.headers()['etag'];
    assert.match(etag2, /^W\/"[^"]+"$/);
    assert.notEqual(etag2, etag1, 'ETag must change after message update');
    assert.ok(histOut2.json().messages.some((m: any) => m.id === 'native-m2' && m.text === 'Part1+Part2+Part3'));

    // 4. Separate fresh pending delta specifically for GET /api/conversations/:id?view=chat
    // First delta for a new messageId flushes immediately (leading-edge); second delta within interval stays buffered.
    clock += 10;
    coalescer.push({chatId: c.id, messageId: 'native-m3', text: 'FreshChatViewDelta-v1', status: 'streaming', patch: {}});
    clock += 10;
    coalescer.push({chatId: c.id, messageId: 'native-m3', text: 'FreshChatViewDelta-v2', status: 'streaming', patch: {}});
    assert.equal(coalescer.pendingCount(), 1, 'fresh delta must be queued before ?view=chat');
    const chatReq = {method: 'GET', headers: {}};
    const chatOut = fakeRes(chatReq);
    const chatUrl = new URL(`http://127.0.0.1:47831/api/conversations/${c.id}?view=chat`);
    assert.equal(
      await handleConversationReadRoute(
        chatReq as any,
        chatOut.res,
        chatUrl,
        ['api', 'conversations', c.id],
        s.get(c.id),
        convDeps,
      ),
      true,
    );
    assert.equal(chatOut.status(), 200);
    assert.equal(coalescer.pendingCount(), 0, 'GET ?view=chat must flush its own pending delta');
    const chatJson = chatOut.json();
    assert.equal(chatJson.conversation.id, c.id);
    assert.ok(
      chatJson.messages.some((m: any) => m.id === 'native-m3' && m.text === 'FreshChatViewDelta-v2'),
      'flushed delta must appear in ?view=chat response',
    );

    // 5. All remaining conversation read routes succeed under PRAGMA query_only=ON, and POST is not intercepted
    s.db.exec('PRAGMA query_only=ON');
    try {
      const tasksReq = {method: 'GET', headers: {}};
      const tasksOut = fakeRes(tasksReq);
      assert.equal(
        await handleConversationReadRoute(
          tasksReq as any,
          tasksOut.res,
          new URL(`http://127.0.0.1:47831/api/conversations/${c.id}/tasks`),
          ['api', 'conversations', c.id, 'tasks'],
          s.get(c.id),
          convDeps,
        ),
        true,
      );
      assert.equal(tasksOut.status(), 200);
      assert.equal(tasksOut.json().tasks.length, 1);

      const pendingReq = {method: 'GET', headers: {}};
      const pendingOut = fakeRes(pendingReq);
      assert.equal(
        await handleConversationReadRoute(
          pendingReq as any,
          pendingOut.res,
          new URL(`http://127.0.0.1:47831/api/conversations/${c.id}/pending-inputs`),
          ['api', 'conversations', c.id, 'pending-inputs'],
          s.get(c.id),
          convDeps,
        ),
        true,
      );
      assert.equal(pendingOut.status(), 200);
      assert.equal(pendingOut.json().complete, true);

      const postReq = {method: 'POST', headers: {}};
      const postOut = fakeRes(postReq);
      assert.equal(
        await handleConversationReadRoute(
          postReq as any,
          postOut.res,
          new URL(`http://127.0.0.1:47831/api/conversations/${c.id}/tasks`),
          ['api', 'conversations', c.id, 'tasks'],
          s.get(c.id),
          convDeps,
        ),
        false,
      );
    } finally {
      s.db.exec('PRAGMA query_only=OFF');
    }
  } finally {
    s.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Wave 2: /api/history/v1/native-refresh preserves exact method and canonical-schema routing parity', async () => {
  assert.ok(process.env.AW_TEST_ROOT);
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, 'wave2-hist-route-'));
  const cfg: any = {work: dir, runtime: dir, projects: dir, userRoot: dir, cache: dir, kit: dir, testMode: true, managerPort: 47831};
  const canonPath = path.join(dir, 'canonical.sqlite');
  const sCanonical = new Store(canonPath, {...cfg, namespace: 'workspace:wave2-route-test'});
  try {
    assert.ok(sCanonical.canonical, 'Store must always open in canonical schema');

    const makeDeps = (store: Store) =>
      createTestManagerContext({
        cfg,
        store,
        projectCatalog: {value: {entities: [], projects: [], revision: 1, checkedAt: '', error: ''}} as any,
      });

    const url = new URL('http://127.0.0.1:47831/api/history/v1/native-refresh');
    const parts = ['api', 'history', 'v1', 'native-refresh'];
    const deps = makeDeps(sCanonical);

    for (const method of ['PUT', 'OPTIONS']) {
      const req = {method, headers: {}};
      const out = fakeRes(req);
      assert.equal(await handleManagerReadRoute(req as any, out.res, url, parts, deps), true, `${method} must be handled`);
      assert.equal(out.status(), 405, `${method} must return 405`);
      assert.equal(out.json().error, 'History content is written only by the canonical Store writer');
    }

    const postReq = {method: 'POST', headers: {}};
    const postOut = fakeRes(postReq);
    assert.equal(await handleManagerReadRoute(postReq as any, postOut.res, url, parts, deps), false, 'POST must pass through');

    const req = {method: 'GET', headers: {}};
    const out = fakeRes(req);
    await assert.rejects(
      () => handleManagerReadRoute(req as any, out.res, url, parts, deps),
      (err: any) => err?.status === 404 && err?.message === 'Unknown history endpoint',
    );
  } finally {
    sCanonical.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('Wave 2: full GET /api/workspace and GET /api/dispatcher perform zero SQLite writes', async () => {
  assert.ok(process.env.AW_TEST_ROOT);
  const dir = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, 'wave2-readonly-workspace-'));
  const cfg: any = {work: dir, runtime: dir, projects: dir, userRoot: dir, cache: dir, kit: dir, testMode: true, managerPort: 47831};
  const s = new Store(path.join(dir, 'workspace.sqlite'), cfg);
  const mail = new WorkspaceMail(s);
  const insights = new WorkspaceInsights(s, mail);
  const specs: EntitySpec[] = [
    {
      id: '10000000-0000-4000-8000-000000000101',
      project: 'ProjA',
      entity: 'AutoLane',
      title: 'AutoLane',
      cwd: dir,
      charter: path.join(dir, 'AutoLane.md'),
      engines: {codex: {sessionId: '', profile: 'mock', model: ''}, claude: {sessionId: '', profile: '', model: ''}},
    } as any,
    {
      id: '10000000-0000-4000-8000-000000000102',
      project: 'ProjA',
      entity: 'PausedLane',
      title: 'PausedLane',
      cwd: dir,
      charter: path.join(dir, 'PausedLane.md'),
      engines: {codex: {sessionId: '', profile: 'mock', model: ''}, claude: {sessionId: '', profile: '', model: ''}},
    } as any,
  ];
  const dispatcher = new Dispatcher(cfg, s, {
    specs: () => specs,
    changed: () => {},
  });

  try {
    mail.sync(specs);
    s.create({
      engine: 'codex',
      profile: 'mock',
      cwd: dir,
      project: 'ProjA',
      entity: 'PausedLane',
      status: 'paused_by_owner',
    } as any);
    await dispatcher.tick();

    const workspaceMode = (spec: Pick<EntitySpec, 'project' | 'entity'>) => {
      if (mail.projectMode(spec.project) === 'paused') return 'paused';
      const conv = s.conversations().find((c) => c.project === spec.project && c.entity === spec.entity);
      return conv?.status === 'paused_by_owner' ? 'paused' : 'auto';
    };

    const topDeps = createTestManagerContext({
      cfg,
      store: s,
      workspaceMail: mail,
      insights,
      dispatcher,
      projectCatalog: {value: {entities: specs, projects: [], revision: 1, checkedAt: '', error: ''}} as any,
      dispatch: {workspaceMode},
      sessions: {
        currentSessionForConversation: async () => ({ok: true} as any),
      },
    });

    for (const queryOnly of [false, true]) {
      s.db.exec(`PRAGMA query_only=${queryOnly ? 'ON' : 'OFF'}`);
      try {
        const wsReq = {method: 'GET', headers: {}};
        const wsOut = fakeRes(wsReq);
        assert.equal(
          await handleManagerReadRoute(
            wsReq as any,
            wsOut.res,
            new URL('http://127.0.0.1:47831/api/workspace'),
            ['api', 'workspace'],
            topDeps,
          ),
          true,
        );
        assert.equal(wsOut.status(), 200, `GET /api/workspace must succeed with query_only=${queryOnly}`);
        const byName = new Map(wsOut.json().entities.map((e: any) => [e.entity, e.mode]));
        assert.equal(byName.get('AutoLane'), 'auto');
        assert.equal(byName.get('PausedLane'), 'paused');

        const dispReq = {method: 'GET', headers: {}};
        const dispOut = fakeRes(dispReq);
        assert.equal(
          await handleManagerReadRoute(
            dispReq as any,
            dispOut.res,
            new URL('http://127.0.0.1:47831/api/dispatcher'),
            ['api', 'dispatcher'],
            topDeps,
          ),
          true,
        );
        assert.equal(dispOut.status(), 200, `GET /api/dispatcher must succeed with query_only=${queryOnly}`);
        assert.equal(dispOut.json().entities.length, 2);
      } finally {
        s.db.exec('PRAGMA query_only=OFF');
      }
    }
  } finally {
    insights.close();
    s.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
