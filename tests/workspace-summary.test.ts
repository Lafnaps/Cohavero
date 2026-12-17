import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {summarizeWork, readWorkspaceSummary, checkedWorkspaceSummary} from '../src/workspace-summary.ts';

const entities = [
  {id: 'a', project: 'P', entity: 'A'},
  {id: 'b', project: 'Q', entity: 'B'},
  {id: 'empty', project: 'P', entity: 'Empty'},
];
const empty = {pending: 0, openTasks: 0, attention: false, workStatus: undefined, reason: '', task: ''};

test('counts belong to the recipient; queued owner tasks are open but not incoming mail', () => {
  const summary = summarizeWork({entities, work: [
    {to: 'a', status: 'queued', origin: 'chat', updatedAt: 4, title: 'Owner task'},
    {to: 'a', status: 'queued', updatedAt: 3, title: 'Incoming task'},
    {to: 'b', status: 'running', updatedAt: 5, title: 'Other recipient'},
    {to: 'unregistered', status: 'waiting_owner', updatedAt: 99},
  ]});
  assert.deepEqual(summary, {
    'P/A': {pending: 1, openTasks: 2, attention: false, workStatus: 'queued', reason: '', task: 'Owner task'},
    'Q/B': {pending: 0, openTasks: 1, attention: false, workStatus: 'running', reason: '', task: 'Other recipient'},
    'P/Empty': empty,
  });
});

test('terminal history never changes latest status, attention or current counts', () => {
  const summary = summarizeWork({entities, work: [
    {to: 'a', status: 'completed', updatedAt: 100, title: 'Archived answer'},
    {to: 'a', status: 'cancelled', updatedAt: 101, reason: 'Old cancellation'},
    {to: 'a', status: 'waiting_children', updatedAt: 20, report: {summary: 'Waiting for child'}},
    {to: 'a', status: 'uncertain', updatedAt: 10},
  ]})['P/A'];
  assert.deepEqual(summary, {pending: 0, openTasks: 2, attention: true,
    workStatus: 'waiting_children', reason: 'Waiting for child', task: ''});
});

test('current refusal overrides earlier continue text; title/text fallback and stable ties are preserved', () => {
  const a = {to: 'a', status: 'waiting_owner', updatedAt: 20,
    reason: 'Dispatcher refused', report: {summary: 'Will continue'}, title: 'Current title', text: 'Input body'};
  const b = {...a, reason: 'Same-time later insertion', title: 'Later insertion'};
  assert.equal(summarizeWork({entities, work: [a, b]})['P/A'].reason, 'Dispatcher refused');
  assert.equal(summarizeWork({entities, work: [a, b]})['P/A'].task, 'Current title');
  const fallback = summarizeWork({entities, work: [{...a, reason: '', title: ''}]})['P/A'];
  assert.equal(fallback.reason, 'Will continue'); assert.equal(fallback.task, 'Input body');
});

function fixture(t: {after: (fn: () => void) => void}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE workspace_work(id TEXT PRIMARY KEY,source TEXT,target TEXT,status TEXT,data TEXT)');
  const source = {store: {db}, registryError: '', directory: () => entities};
  const add = (id: string, from: string, to: string, status: string, value: Record<string, unknown> = {}) =>
    db.prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?)').run(id, from, to, status,
      JSON.stringify({id, from, to, status, ...value}));
  return {db, source, add};
}

test('database summary filters archives before JSON extraction and serializes only compact projection', t => {
  const f = fixture(t);
  f.add('owner', 'chat:c', 'a', 'queued', {origin: 'chat', updatedAt: 1, title: 'Current',
    stages: [{title: 'Private stage'}], attachments: ['private-file'], text: 'Private full input', result: 'Private result'});
  f.add('mail', 'b', 'a', 'waiting_owner', {updatedAt: 2, reason: 'Refusal', report: {summary: 'Old report'}, title: 'Latest'});
  // If archived JSON were materialized/extracted, this deliberately malformed
  // historical row would fail. It is unrelated to the current summary.
  f.db.prepare('INSERT INTO workspace_work VALUES(?,?,?,?,?)').run('archive', 'owner', 'a', 'completed', '{not-json');
  const response = readWorkspaceSummary(f.source);
  assert.deepEqual(response.summary?.['P/A'], {pending: 0, openTasks: 2, attention: true,
    workStatus: 'waiting_owner', reason: 'Refusal', task: 'Latest'});
  assert.equal(response.error, ''); assert.equal(response.version, 1);
  assert.deepEqual(checkedWorkspaceSummary(JSON.parse(JSON.stringify(response)))['Q/B'],
    {pending: 0, openTasks: 0, attention: false, reason: '', task: ''});
  assert(!/Private|private-file|attachments|stages|result|archive/.test(JSON.stringify(response)));
});

test('entity selector retains incoming and outgoing rows, grouped by their actual recipients', t => {
  const f = fixture(t);
  f.add('in', 'owner', 'a', 'queued', {updatedAt: 1});
  f.add('out', 'a', 'b', 'running', {updatedAt: 2});
  f.add('unrelated', 'owner', 'b', 'waiting_owner', {updatedAt: 10});
  const selected = readWorkspaceSummary(f.source, 'a').summary!;
  assert.equal(selected['P/A'].pending, 1);
  assert.equal(selected['Q/B'].openTasks, 1);
  assert.equal(selected['Q/B'].workStatus, 'running');
  assert.equal(selected['Q/B'].attention, false);
});

test('empty known registry returns known zero counts; no entities returns an empty valid summary', t => {
  const f = fixture(t);
  assert.deepEqual(readWorkspaceSummary(f.source).summary, {'P/A': empty, 'Q/B': empty, 'P/Empty': empty});
  assert.deepEqual(checkedWorkspaceSummary(readWorkspaceSummary({...f.source, directory: () => []})), {});
});

test('registry failure is unavailable, never an idle/empty success', t => {
  const f = fixture(t);
  const response = readWorkspaceSummary({...f.source, registryError: 'Registry unavailable',
    directory: () => { throw Error('Should not read registry on known failure'); }});
  assert.equal(response.summary, null); assert.equal(response.error, 'Registry unavailable');
  assert.throws(() => checkedWorkspaceSummary(response), /Registry unavailable/);
});

test('invalid or old-server response cannot erase a known wait, while an unknown status stays unknown', () => {
  const previous = {'P/A': {...empty, openTasks: 1, attention: true, workStatus: 'uncertain', reason: 'Unconfirmed'}};
  for (const input of [null, {entities, work: []}, {version: 1, summary: []},
    {version: 1, summary: {'P/A': {...empty, pending: 2, openTasks: 1}}}]) {
    let current = previous;
    try { current = checkedWorkspaceSummary(input) as typeof previous; } catch { /* Same retention rule as the hook. */ }
    assert.equal(current, previous);
  }
  const unknown = checkedWorkspaceSummary({version: 1, error: '', summary: {
    'P/A': {...empty, openTasks: 1, workStatus: 'future_unknown'},
  }});
  assert.equal(unknown['P/A'].workStatus, 'future_unknown');
});
