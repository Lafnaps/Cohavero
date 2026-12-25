import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {WorkerPoolService} from '../src/worker-pool.ts';
import type {ActiveWorkersSnapshot, WorkerBatchCardSummary} from '../src/worker-pool-schema.ts';
import {defaultCatalogLoader, getFormatter, I18nProvider, SUPPORTED_LOCALES} from '../ui/i18n/index.ts';
import {formatBatchTimeWindow, shortBatchId, WorkerBatchCard} from '../ui/worker-pool-card.tsx';

test('active pool GET shares batch membership with the chat and exposes only display metadata', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE conversations(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const cfg = {workerPool: {enabled: true, maxConcurrentGlobal: 7}};
  const store = {db};
  const workerPool = new WorkerPoolService({store, cfg} as any);
  const ctx = {
    cfg, store, workerPool, state: {shuttingDown: false}, sidecarAudit: {activeGlobalCount: () => 2},
    projectCatalog: {value: {projects: [{id: 'p', name: 'First'}, {id: 'q', name: 'Second'}]}},
  };
  async function get(): Promise<ActiveWorkersSnapshot> {
    let json = '', status = 0, cache = '';
    const res = {
      setHeader(k: string, v: string) { if (k.toLowerCase() === 'cache-control') cache = v; },
      writeHead(code: number) { status = code; },
      end(data: string) { json = String(data); },
    };
    const url = new URL('http://127.0.0.1/api/worker-pool/active');
    assert.equal(await handleManagerWorkspaceRoute({method: 'GET'} as any, res as any, url,
      ['api', 'worker-pool', 'active'], ctx as any), true);
    assert.equal(status, 200);
    assert.equal(cache, 'no-store');
    assert.doesNotMatch(json, /private-input|prompt|goal|transcript|diffStat|request_json|never-display/);
    return JSON.parse(json);
  }
  assert.deepEqual(await get(), {
    runtime: {activeGlobalCount: 0, queuedCount: 0, pendingFinalizationsCount: 0, activeAudits: 2,
      maxConcurrentGlobal: 7, shuttingDown: false}, batches: [],
  });
  const conversation = db.prepare('INSERT INTO conversations VALUES (?, ?)');
  conversation.run('a', JSON.stringify({title: 'Chat', entity: 'Lane', prompt: 'private-input'}));
  conversation.run('b', JSON.stringify({title: 'Review'}));
  const batch = db.prepare(`INSERT INTO worker_batches
    (id, conversation_id, project_id, intent_key, request_hash, status, created_at, card_message_id)
    VALUES (?, ?, ?, ?, 'hash', ?, ?, ?)`);
  const run = db.prepare(`INSERT INTO worker_runs
    (id,batch_id,conversation_id,project_id,label,workspace_mode,base_workdir,status,request_json,created_at,
     error_message,diff_stat,transcript_attachment_id,summary,engine,profile,model)
    VALUES (?,?,?,?,?,'worktree','private-input',?,?,?,?,'private-input','private-input','private-input','codex','default','small')`);
  function add(id: string, chat: string, project: string, status: string, states: string[]) {
    const time = '2026-01-0' + id + 'T00:00:00Z';
    batch.run(id, chat, project, id, status, time, 'card-' + id);
    states.forEach((state, index) => run.run(id + index, id, chat, project, 'Build', state,
      JSON.stringify({goal: 'private-input', prompt: 'private-input', wslDistro: 'Linux'}),
      time, state === 'failed' ? 'never-display private-input' : null));
  }
  add('1', 'a', 'p', 'completed', ['completed']);
  add('2', 'a', 'p', 'running', ['running', 'queued', 'completed', 'failed', 'cancelled']);
  add('3', 'b', 'q', 'stopping', ['stopping']);
  add('4', 'a', 'p', 'completed', ['queued']); // Last batch update is still pending.
  const secret = 'sk-' + 'Z'.repeat(30);
  db.prepare('UPDATE worker_runs SET label=? WHERE id=?').run('Build ' + secret, '20');
  // Database fixtures don't spawn processes. Verify that slot accounting uses
  // the scheduler, separately from workers still being finalized in storage.
  t.mock.method(workerPool, 'getRuntimeStats', () => ({
    activeGlobalCount: 2, queuedCount: 2, pendingFinalizationsCount: 1,
    activeByProfile: {'never-display': 2}, shuttingDown: false,
  }));
  db.exec('PRAGMA query_only=ON');
  const snapshot = await get();
  assert.deepEqual(snapshot.runtime, {
    activeGlobalCount: 2, queuedCount: 2, pendingFinalizationsCount: 1,
    maxConcurrentGlobal: 7, activeAudits: 2, shuttingDown: false,
  });
  assert.ok(!JSON.stringify(snapshot).includes(secret));
  assert.deepEqual(snapshot.batches.map(b => [b.batchId, b.status, b.projectName]),
    [['4', 'running', 'First'], ['3', 'stopping', 'Second'], ['2', 'running', 'First']]);
  const b = snapshot.batches[2];
  assert.deepEqual(b.counts, {total: 5, completed: 1, running: 1, queued: 1, failed: 1, cancelled: 1});
  assert.equal(b.chatTitle, 'Chat');
  assert.equal(b.entity, 'Lane');
  assert.equal(b.workers[0].wslDistro, 'Linux');
  assert.ok(b.workers.find(w => w.status === 'failed')?.errorMessage);
  assert.deepEqual(workerPool.activeSummaryForConversation('a'), {
    batchId: '4', cardMessageId: 'card-4', startedAt: snapshot.batches[0].createdAt,
    status: 'running', total: 6, running: 1, queued: 2, completed: 1, failed: 1,
  });
  assert.equal(workerPool.activeSummaryForConversation('b')?.status, 'stopping');
  const summaries = workerPool.activeSummaries();
  assert.equal(summaries.size, 2);
  for (const chat of ['a','b']) assert.deepEqual(summaries.get(chat), workerPool.activeSummaryForConversation(chat));
  assert.equal(workerPool.activeSummaryForConversation('other'), null);
  db.exec("PRAGMA query_only=OFF; UPDATE worker_runs SET status='completed'; UPDATE worker_batches SET status='completed'");
  assert.deepEqual((await get()).batches, []);
  assert.equal(workerPool.activeSummaryForConversation('a'), null);
});

test('WorkerBatchCard displays short batch ID and localized start/finish time window across all 4 locales', async () => {
  assert.equal(shortBatchId('b8a77b67-373b-4d3f-bdc7-4e0685581cf9'), '#b8a77b67');
  assert.equal(shortBatchId('batch-42'), '#batch-42');
  assert.equal(shortBatchId('  '), '');

  const enFmt = getFormatter('en');
  const startIso = '2026-12-25T07:16:00.000Z';
  const sameMinIso = '2026-12-25T07:16:35.000Z';
  const laterIso = '2026-12-25T07:26:02.000Z';
  const nextDayIso = '2026-12-26T08:05:00.000Z';

  const runningWin = formatBatchTimeWindow(startIso, null, enFmt);
  assert.ok(runningWin);
  assert.equal(runningWin.end, null);

  const sameMinWin = formatBatchTimeWindow(startIso, sameMinIso, enFmt);
  assert.ok(sameMinWin);
  assert.equal(sameMinWin.end, null);
  assert.ok(sameMinWin.title.includes('→'));

  const finishedWin = formatBatchTimeWindow(startIso, laterIso, enFmt);
  assert.ok(finishedWin && finishedWin.end && finishedWin.start !== finishedWin.end);

  const overnightWin = formatBatchTimeWindow(startIso, nextDayIso, enFmt);
  assert.ok(overnightWin && overnightWin.end && overnightWin.start !== overnightWin.end);
  assert.ok(overnightWin.start.length > runningWin.start.length);

  assert.equal(formatBatchTimeWindow('invalid', null, enFmt), null);

  const card: WorkerBatchCardSummary = {
    version: 1,
    batchId: 'b8a77b67-373b-4d3f-bdc7-4e0685581cf9',
    wakeOn: 'all',
    status: 'partial',
    total: 2,
    completed: 1,
    running: 0,
    queued: 0,
    failed: 1,
    cancelled: 0,
    createdAt: startIso,
    finishedAt: laterIso,
    workers: [
      {
        workerId: 'w1', label: 'audit-a', workspace: 'read_only', status: 'completed',
        engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', branch: null, commitSha: null,
        changedFilesCount: 0, scopeViolationsCount: 0, verifyOk: null, summary: 'OK',
        errorMessage: null, transcriptAttachmentId: null, startedAt: startIso, finishedAt: laterIso,
      },
      {
        workerId: 'w2', label: 'audit-b', workspace: 'read_only', status: 'timeout',
        engine: 'gemini', profile: '.gemini', model: 'gemini-4-neon', branch: null, commitSha: null,
        changedFilesCount: 0, scopeViolationsCount: 0, verifyOk: null, summary: '',
        errorMessage: 'Timed out after 600s.', transcriptAttachmentId: null, startedAt: startIso, finishedAt: laterIso,
      },
    ],
  };

  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await defaultCatalogLoader.load(locale);
    const html = renderToStaticMarkup(React.createElement(
      I18nProvider,
      {initial: {choice: locale, locale, catalog, pseudo: false, loadWarning: null}},
      React.createElement(WorkerBatchCard, {value: card, chatId: 'c1'}),
    ));
    assert.ok(html.includes('class="worker-pool-code worker-pool-batch-id"'), `${locale}: missing batch id class`);
    assert.ok(html.includes('title="b8a77b67-373b-4d3f-bdc7-4e0685581cf9"'), `${locale}: missing full batch id title`);
    assert.ok(html.includes('#b8a77b67'), `${locale}: missing short batch id`);
    assert.ok(html.includes('class="worker-pool-time"'), `${locale}: missing time window`);
    assert.ok(html.includes('class="worker-pool-time-arrow" aria-hidden="true">→</span>'), `${locale}: missing arrow`);
  }
});
