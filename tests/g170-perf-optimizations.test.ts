import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {WorkspaceInsights} from '../src/workspace-insights.ts';
import {createSessionProjector} from '../src/manager-session-projection.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerReadRoute} from '../src/manager-read-routes.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {json} from '../src/http.ts';
import {readCachedHygieneDriftReport} from '../src/read-cache.ts';
import {eligibilityDecision} from '../src/lane-availability.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function fakeHttpPair(urlPath: string, ifNoneMatch?: string, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = {
    'accept-encoding': 'identity',
    ...(ifNoneMatch ? {'if-none-match': ifNoneMatch} : {}),
    ...extraHeaders,
  };
  let statusCode = 0;
  const resHeaders: Record<string, string | number> = {};
  let chunks: Buffer[] = [];
  const req: any = {method: 'GET', url: urlPath, headers};
  const res: any = {
    req,
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader(k: string, v: string | number) {
      resHeaders[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return resHeaders[k.toLowerCase()];
    },
    writeHead(code: number, hdrs?: Record<string, string | number>) {
      statusCode = code;
      this.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
      }
      return this;
    },
    end(payload?: Buffer | string) {
      if (payload !== undefined) {
        chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload)));
      }
      this.writableEnded = true;
    },
  };
  const url = new URL(`http://127.0.0.1:47831${urlPath}`);
  return {
    req,
    res,
    url,
    status: () => statusCode,
    header: (k: string) => resHeaders[k.toLowerCase()],
    etag: () => String(resHeaders['etag'] || ''),
    body: () => Buffer.concat(chunks).toString('utf8'),
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
  };
}

test('G170-01: readCachedHygieneDriftReport deduplicates concurrent scans, honors TTL & forceRefresh, and never caches failures', async () => {
  const key = {};
  let calls = 0;
  const fakeReport = (n: number) => ({version: 1, mode: 'observe_only_no_delete', capturedAtUtc: `t${n}`} as any);

  // Concurrent calls share one in-flight scan
  const [a, b] = await Promise.all([
    readCachedHygieneDriftReport(
      key,
      'with_vault',
      async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return fakeReport(calls);
      },
      {ttlMs: 30_000, now: 1000},
    ),
    readCachedHygieneDriftReport(
      key,
      'with_vault',
      async () => {
        calls++;
        return fakeReport(calls);
      },
      {ttlMs: 30_000, now: 1005},
    ),
  ]);
  assert.equal(calls, 1, 'concurrent requests must deduplicate');
  assert.equal(a.hit, false);
  assert.equal(b.hit, true);
  assert.equal(a.report.capturedAtUtc, 't1');
  assert.equal(b.report.capturedAtUtc, 't1');

  // Within TTL -> cache hit
  const c = await readCachedHygieneDriftReport(
    key,
    'with_vault',
    async () => {
      calls++;
      return fakeReport(calls);
    },
    {ttlMs: 30_000, now: 15_000},
  );
  assert.equal(c.hit, true);
  assert.equal(calls, 1);

  // forceRefresh -> bypasses cache and updates entry
  const d = await readCachedHygieneDriftReport(
    key,
    'with_vault',
    async () => {
      calls++;
      return fakeReport(calls);
    },
    {ttlMs: 30_000, forceRefresh: true, now: 15_100},
  );
  assert.equal(d.hit, false);
  assert.equal(calls, 2);
  assert.equal(d.report.capturedAtUtc, 't2');

  // After TTL -> recomputes
  const e = await readCachedHygieneDriftReport(
    key,
    'with_vault',
    async () => {
      calls++;
      return fakeReport(calls);
    },
    {ttlMs: 30_000, now: 50_000},
  );
  assert.equal(e.hit, false);
  assert.equal(calls, 3);

  // Failures are NOT cached
  const failKey = {};
  let failCalls = 0;
  await assert.rejects(
    readCachedHygieneDriftReport(
      failKey,
      'with_vault',
      async () => {
        failCalls++;
        throw Error('transient io failure');
      },
      {ttlMs: 30_000, now: 1000},
    ),
    /transient io failure/,
  );
  const recovered = await readCachedHygieneDriftReport(
    failKey,
    'with_vault',
    async () => {
      failCalls++;
      return fakeReport(failCalls);
    },
    {ttlMs: 30_000, now: 1010},
  );
  assert.equal(failCalls, 2);
  assert.equal(recovered.hit, false);
});

test('G170-02: GET /api/conversations/:id?view=chat returns 304 across real clock ticks (activity.revision stripped) and busts on change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g170-chat-304-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const conv = store.create({title: 'QuietChat', engine: 'codex', profile: '.codex', cwd: dir});
    store.update(conv.id, {status: 'completed'});
    const ctx = createTestManagerContext({
      managerEpoch: 'epoch-g170-chat',
      store,
      workspaceMail: mail,
      ownerTasks,
      insights,
      chatDelta: {page: (_id: string, _w: any, msgs: any[]) => ({messages: msgs, delta: false, version: 'v1'})} as any,
      cfg: {work: dir, runtime: dir, projects: dir, userRoot: dir, cache: dir, kit: dir, testMode: true} as any,
    });
    ctx.sessions = createSessionProjector(ctx);

    const r1 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat&window=bounded&direction=tail`);
    await handleConversationReadRoute(r1.req, r1.res, r1.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(r1.status(), 200);
    assert.ok(r1.etag());

    // Wait >15 ms so activity.revision / attention.revision / serverNow strictly advance
    await new Promise((r) => setTimeout(r, 25));

    const r2 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat&window=bounded&direction=tail`, r1.etag());
    await handleConversationReadRoute(r2.req, r2.res, r2.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(r2.status(), 304, 'idle chat ?view=chat MUST hit 304 even after clock advances');
    assert.equal(r2.body(), '');

    // Semantic change (new message) must immediately invalidate ETag -> 200
    store.enqueue(conv.id, 'msg-g170-1', 'new message', [], {role: 'user'});
    const r3 = fakeHttpPair(`/api/conversations/${conv.id}?view=chat&window=bounded&direction=tail`, r1.etag());
    await handleConversationReadRoute(r3.req, r3.res, r3.url, ['api', 'conversations', conv.id], store.get(conv.id), ctx);
    assert.equal(r3.status(), 200);
    assert.notEqual(r3.etag(), r1.etag());
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G170-03: GET /api/insights?view=summary uses indexed steer_uncertain lookup, caches 200/304, and invalidates immediately', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g170-insights-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const conv = store.create({title: 'SteerChat', engine: 'codex', profile: '.codex', cwd: dir});

    // Confirm SQLite query plan uses message_journal_status index (no full table scan)
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM message_journal WHERE conversation_id=? AND json_extract(data,'$.status')='steer_uncertain' ORDER BY rowid`,
      )
      .all(conv.id) as Array<{detail: string}>;
    assert.ok(
      plan.some((p) => p.detail.includes('message_journal_status')),
      `Expected message_journal_status index usage, got: ${JSON.stringify(plan)}`,
    );

    const ctx = createTestManagerContext({
      managerEpoch: 'epoch-g170-ins',
      store,
      workspaceMail: mail,
      ownerTasks,
      insights,
      cfg: {work: dir, runtime: dir, projects: dir, userRoot: dir, cache: dir, kit: dir, testMode: true} as any,
    });

    const i1 = fakeHttpPair('/api/insights?view=summary');
    await handleManagerReadRoute(i1.req, i1.res, i1.url, ['api', 'insights'], ctx);
    assert.equal(i1.status(), 200);
    assert.ok(i1.etag());
    assert.equal(i1.json().items.some((x: any) => x.chat === conv.id && x.kind === 'blocked'), false);

    // Conditional repeat -> 304
    const i2 = fakeHttpPair('/api/insights?view=summary', i1.etag());
    await handleManagerReadRoute(i2.req, i2.res, i2.url, ['api', 'insights'], ctx);
    assert.equal(i2.status(), 304);

    // Insert steer_uncertain message -> must immediately bust 304 and surface blocked live notice
    store.enqueue(conv.id, 'steer-unc-1', 'clarification', [], {role: 'user'});
    store.patchMessage('steer-unc-1', {status: 'steer_uncertain'});
    const i3 = fakeHttpPair('/api/insights?view=summary', i1.etag());
    await handleManagerReadRoute(i3.req, i3.res, i3.url, ['api', 'insights'], ctx);
    assert.equal(i3.status(), 200);
    assert.notEqual(i3.etag(), i1.etag());
    assert.equal(i3.json().items.some((x: any) => x.chat === conv.id && x.kind === 'blocked'), true);
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G170-04: GET /api/conversations/:id/tasks paginates completed tasks, strips internal fields, caches 304, and preserves 115-V2-P2-01', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g170-tasks-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const conv = store.create({title: 'TasksChat', engine: 'codex', profile: '.codex', cwd: dir});

    const origNow = Date.now;
    const baseMs = 1796200000000;
    Date.now = () => baseMs;
    const createdIds: string[] = [];
    try {
      for (let i = 1; i <= 5; i++) {
        const w = ownerTasks.create(conv.id, `k-done-${i}`, `Completed ${i}`, `Goal ${i}`);
        const cur = mail.get(w.id);
        mail.save({
          ...cur,
          status: 'completed',
          result: `Done ${i}`,
          taskDisposition: {version: 1, dispatches: 2, decisions: {a: {kind: 'immediate'}}} as any,
          continuationAuth: {version: 1, ownerInputId: 'u1'} as any,
          progressGuard: {repeated: 0, failures: 0} as any,
          planProvenance: {updatedBy: 'agent', inputId: 'u1', turnId: 't1', ownerInputId: 'u1', updatedAt: baseMs},
          updatedAt: baseMs + i,
        });
        createdIds.push(w.id);
      }
      const active = ownerTasks.create(conv.id, 'k-active-1', 'Active Task', 'Active Goal');
      createdIds.push(active.id);

      const ctx = createTestManagerContext({
        managerEpoch: 'epoch-g170-tasks',
        store,
        workspaceMail: mail,
        ownerTasks,
        insights,
        cfg: {work: dir, runtime: dir, projects: dir, userRoot: dir, cache: dir, kit: dir, testMode: true} as any,
      });

      // Rolling 60s window check: at baseMs createdLastMinute > 0 -> must NOT serve stale after advancing past 60s
      const w0 = fakeHttpPair(`/api/conversations/${conv.id}/tasks?completedLimit=2`);
      await handleConversationReadRoute(w0.req, w0.res, w0.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
      assert.equal(w0.status(), 200);
      const b0 = w0.json();
      assert.equal(b0.tasks.length, 3, 'active + newest 2 completed');
      assert.equal(b0.totalCompletedCount, 5);
      assert.equal(b0.returnedCompletedCount, 2);
      assert.equal(b0.hasMoreCompleted, true);
      assert.equal(b0.progressTasks.length, 6, 'progressTasks keeps full history for chat folding');
      assert.ok(b0.userTasks.items.every((it: any) => b0.tasks.some((t: any) => t.id === it.workId)));
      for (const t of b0.tasks) {
        assert.equal(t.taskDisposition, undefined);
        assert.equal(t.continuationAuth, undefined);
        assert.equal(t.progressGuard, undefined);
        assert.equal(t.planProvenance, undefined);
        assert.ok(t.limits && t.limitUsage);
      }
      assert.equal(b0.tasks[0].limitUsage.createdLastMinute, 1);

      // Advance clock past 60s without any DB write -> createdLastMinute MUST drop to 0 (115-V2-P2-01)
      Date.now = () => baseMs + 65_000;
      const w1 = fakeHttpPair(`/api/conversations/${conv.id}/tasks?completedLimit=2`, w0.etag());
      await handleConversationReadRoute(w1.req, w1.res, w1.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
      assert.equal(w1.status(), 200);
      assert.equal(w1.json().tasks[0].limitUsage.createdLastMinute, 0);

      // Now outside rolling window -> conditional repeat hits cached 304
      const w2 = fakeHttpPair(`/api/conversations/${conv.id}/tasks?completedLimit=2`, w1.etag());
      await handleConversationReadRoute(w2.req, w2.res, w2.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
      assert.equal(w2.status(), 304);

      // Same-millisecond rename -> MUST immediately bust cache and return 200 (115-V2-P2-01)
      const actWork = mail.get(active.id);
      mail.save({...actWork, title: 'Renamed SameMs', updatedAt: actWork.updatedAt});
      const w3 = fakeHttpPair(`/api/conversations/${conv.id}/tasks?completedLimit=2`, w1.etag());
      await handleConversationReadRoute(w3.req, w3.res, w3.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
      assert.equal(w3.status(), 200);
      assert.ok(w3.json().tasks.some((t: any) => t.title === 'Renamed SameMs'));

      // Explicit include=<oldestCompletedId> includes that older task even under completedLimit=2
      const w4 = fakeHttpPair(`/api/conversations/${conv.id}/tasks?completedLimit=2&include=${createdIds[0]}`);
      await handleConversationReadRoute(w4.req, w4.res, w4.url, ['api', 'conversations', conv.id, 'tasks'], store.get(conv.id), ctx);
      assert.equal(w4.status(), 200);
      assert.equal(w4.json().returnedCompletedCount, 3);
      assert.ok(w4.json().tasks.some((t: any) => t.id === createdIds[0]));
    } finally {
      Date.now = origNow;
    }
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G170-05: /api/sessions and /api/conversations?view=summary hit cache for 304 and bust immediately on ABA or charter edit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g170-sessions-'));
  const store = new Store(path.join(dir, 'workspace.sqlite'));
  let insights: WorkspaceInsights | undefined;
  try {
    const mail = new WorkspaceMail(store);
    const ownerTasks = new OwnerTasks(store, mail);
    insights = new WorkspaceInsights(store, mail, path.join(dir, 'search.sqlite'));
    const projectsRoot = path.join(dir, 'projects');
    const projectDir = path.join(projectsRoot, 'PerfProj');
    const entityDir = path.join(projectDir, 'Entities');
    fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
    fs.mkdirSync(entityDir, {recursive: true});
    const projectId = '33333333-3333-4333-8333-333333333317';
    const entityId = '44444444-4444-4444-8444-444444444417';
    const charterPath = path.join(entityDir, 'PerfLane.md');
    fs.writeFileSync(
      path.join(projectDir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId, name: 'PerfProj', description: 'Perf test', revision: 1}),
    );
    fs.writeFileSync(
      charterPath,
      `---\nentity: PerfLane\nentity_id: ${entityId}\nengine: codex\nhome_profile: .codex\nsession_id: sess-perf-1\nworkdir: ${dir}\n---\n# PerfLane\n`,
    );
    const spec: any = {
      id: entityId,
      project: projectId,
      entity: 'PerfLane',
      cwd: dir,
      charter: charterPath,
      defaultEngine: 'codex',
      lastEngine: 'codex',
      engines: {
        codex: {profile: '.codex', sessionId: 'sess-perf-1', model: ''},
        claude: {profile: '.claude', sessionId: '', model: ''},
        gemini: {profile: '.gemini', sessionId: '', model: ''},
      },
    };
    const conv = store.create({
      title: 'PerfChat',
      project: projectId,
      entity: 'PerfLane',
      entityId,
      engine: 'codex',
      profile: '.codex',
      nativeId: 'sess-perf-1',
      cwd: dir,
    });
    const ctx = createTestManagerContext({
      managerEpoch: 'epoch-g170-sess',
      store,
      workspaceMail: mail,
      ownerTasks,
      insights,
      dispatch: {incomingAdmission: () => ({eligibility: eligibilityDecision('READY')})} as any,
      projectCatalog: {value: {entities: [spec], projects: [], folders: [], revision: '1', checkedAt: '', error: ''}} as any,
      cfg: {work: dir, runtime: dir, projects: projectsRoot, userRoot: dir, cache: dir, kit: dir, testMode: true} as any,
    });
    ctx.sessions = createSessionProjector(ctx);

    // Spy on currentSessionViews call count
    let sessionViewCalls = 0;
    const origViews = ctx.sessions.currentSessionViews;
    ctx.sessions.currentSessionViews = async (...args: any[]) => {
      sessionViewCalls++;
      return origViews(...args);
    };

    const s1 = fakeHttpPair('/api/sessions');
    await handleManagerReadRoute(s1.req, s1.res, s1.url, ['api', 'sessions'], ctx);
    assert.equal(s1.status(), 200);
    assert.equal(sessionViewCalls, 1);

    // Repeat conditional GET -> hits cache (0 extra currentSessionViews!) and returns 304
    const s2 = fakeHttpPair('/api/sessions', s1.etag());
    await handleManagerReadRoute(s2.req, s2.res, s2.url, ['api', 'sessions'], ctx);
    assert.equal(s2.status(), 304);
    assert.equal(sessionViewCalls, 1, 'cached /api/sessions 304 must skip recomputing currentSessionViews');

    // Direct charter file edit on disk (size/mtime change) -> immediately busts cache
    fs.writeFileSync(
      charterPath,
      `---\nentity: PerfLane\nentity_id: ${entityId}\nengine: codex\nhome_profile: .codex\nsession_id: sess-perf-1\nworkdir: ${dir}\n---\n# PerfLane updated charter text\n`,
    );
    const s3 = fakeHttpPair('/api/sessions', s1.etag());
    await handleManagerReadRoute(s3.req, s3.res, s3.url, ['api', 'sessions'], ctx);
    assert.equal(sessionViewCalls, 2, 'charter edit on disk must invalidate sessions cache');

    // Conversations?view=summary also supports fast 304 and invalidates on DB mutation
    const l1 = fakeHttpPair('/api/conversations?view=summary');
    await handleManagerWorkspaceRoute(l1.req, l1.res, l1.url, ['api', 'conversations'], ctx);
    assert.equal(l1.status(), 200);
    assert.ok(l1.etag());

    const l2 = fakeHttpPair('/api/conversations?view=summary', l1.etag());
    await handleManagerWorkspaceRoute(l2.req, l2.res, l2.url, ['api', 'conversations'], ctx);
    assert.equal(l2.status(), 304);

    store.update(conv.id, {pinned: true});
    const l3 = fakeHttpPair('/api/conversations?view=summary', l1.etag());
    await handleManagerWorkspaceRoute(l3.req, l3.res, l3.url, ['api', 'conversations'], ctx);
    assert.equal(l3.status(), 200);
    assert.equal(l3.json()[0].pinned, true);
  } finally {
    insights?.close();
    store.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G170-06: json() fast-path 304 skips JSON.stringify when explicit validator matches and preserves 406 on unacceptable encoding', () => {
  const validator = 'W/"precomputed-g170"';
  let serialized = false;
  const expensive = {
    toJSON() {
      serialized = true;
      return {ok: true};
    },
  };

  const p1 = fakeHttpPair('/api/test', validator);
  json(p1.res, 200, expensive, validator);
  assert.equal(p1.status(), 304);
  assert.equal(serialized, false, '304 fast-path with explicit validator must skip JSON.stringify');

  // Unacceptable encoding (identity;q=0 and no supported br/gzip) must still return 406
  const p2 = fakeHttpPair('/api/test', validator, {'accept-encoding': 'identity;q=0'});
  json(p2.res, 200, {ok: true}, validator);
  assert.equal(p2.status(), 406);
});
