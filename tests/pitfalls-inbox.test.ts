import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {
  MAX_PITFALL_TEXT_CHARS,
  PITFALL_STATUSES,
  backfillPitfallsFromAuditRuns,
  backfillPitfallsFromWorkerRuns,
  computePitfallFingerprint,
  ingestAuditFindingsPitfalls,
  ingestPitfalls,
  installPitfallsInboxSchema,
  listPitfallsInbox,
  resolvePitfallInboxItem,
  sanitizePitfallText,
  validateKbTargetRef,
  type PitfallStatus,
} from '../src/pitfalls-inbox.ts';
import {installWorkerPoolSchema} from '../src/worker-pool-schema.ts';

const first = '2026-01-01T10:00:00.000Z';
const second = '2026-01-02T10:00:00.000Z';
const third = '2026-01-03T10:00:00.000Z';
const note = 'Check the worktree before running tests.';
const report = {
  projectId: 'p1',
  conversationId: 'c1',
  taskId: 't1',
  sourceKind: 'worker',
  sourceId: 'w1',
  sourceLabel: '  Build\tworker ',
  pitfalls: [note],
  nowIso: first,
} as const;
const noBackfill = {scanned: 0, inserted: 0, deduplicated: 0};

function inbox(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  installPitfallsInboxSchema(db);
  return db;
}

test('schema installation is repeatable and preserves rows and both indexes', t => {
  const db = inbox(t);
  assert.deepEqual(PITFALL_STATUSES, ['pending', 'promoted', 'dismissed']);
  assert.deepEqual(listPitfallsInbox(db), {
    items: [], nextCursor: null, counts: {pending: 0, promoted: 0, dismissed: 0, total: 0},
  });
  const {items} = ingestPitfalls(db, report);
  installPitfallsInboxSchema(db);
  assert.deepEqual(listPitfallsInbox(db).items, items);
  const indexes = db.prepare("PRAGMA index_list('pitfalls_inbox')").all();
  assert.equal(indexes.find(r => r.name === 'idx_pitfalls_inbox_proj_fp')?.unique, 1);
  assert.equal(indexes.find(r => r.name === 'idx_pitfalls_inbox_status_seen')?.unique, 0);
  const indexColumns = (name: string) => db.prepare('SELECT * FROM pragma_index_xinfo(?) WHERE key = 1')
    .all(name).map(r => [r.name, r.desc]);
  assert.deepEqual(indexColumns('idx_pitfalls_inbox_proj_fp'), [['project_id', 0], ['fingerprint', 0]]);
  assert.deepEqual(indexColumns('idx_pitfalls_inbox_status_seen'), [
    ['status', 0], ['project_id', 0], ['last_seen_at', 1],
  ]);
});

test('screening normalizes whitespace and caps text without splitting a surrogate pair', () => {
  assert.equal(sanitizePitfallText(' \t\n '), null);
  assert.equal(sanitizePitfallText(' 123  \n 456 '), null);
  assert.equal(sanitizePitfallText(' 123  \n 4567 '), '123 4567');
  assert.equal(MAX_PITFALL_TEXT_CHARS, 240);
  const symbol = '\u{1F4CA}';
  const prefix = 'a'.repeat(239);
  assert.equal(sanitizePitfallText(prefix + symbol + 'more'), prefix);
  assert.equal(sanitizePitfallText(symbol.repeat(121)), symbol.repeat(120));
  assert.equal(sanitizePitfallText('a'.repeat(241)), 'a'.repeat(240));
});

test('credentials and host paths anywhere in the input are excluded before truncation and storage', t => {
  const db = inbox(t);
  const rejected = [
    'password=' + 'x'.repeat(20),
    'Bearer\n' + 'x'.repeat(20),
    'Avoid C:/scratch/files',
    'Avoid Z:\\scratch\\files',
    'Avoid \\\\server\\share',
    'Avoid ~/scratch',
    'Avoid ~\\scratch',
    'Avoid %userprofile%',
    ...['home', 'Users', 'root'].map(folder => 'Avoid /' + folder + '/'),
    'a'.repeat(250) + ' api_key=' + 'x'.repeat(20),
    'a'.repeat(250) + ' ~/scratch',
  ];
  for (const raw of rejected) {
    assert.equal(sanitizePitfallText(raw), null);
    const result = ingestPitfalls(db, {...report, pitfalls: [raw]});
    assert.deepEqual(result, {inserted: 0, deduplicated: 0, skipped: 1, items: []});
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM pitfalls_inbox').get()?.n, 0);
  const [item] = ingestPitfalls(db, {
    ...report, sourceLabel: rejected[0], pitfalls: ['Read src/example.ts before editing.'],
  }).items;
  assert.equal(item.sourceLabel, '');
  const reviewed = resolvePitfallInboxItem(db, {id: item.id, status: 'dismissed', reviewedBy: rejected[2]});
  assert.equal(reviewed.reviewedBy, null);
});

test('fingerprints use a project separator and normalize only the specified trailing punctuation', () => {
  const expected = createHash('sha256').update('p1\0check the worktree before running tests').digest('hex');
  assert.equal(computePitfallFingerprint('p1', note), expected);
  for (const tag of ['[P0] ', '[P1] ', '  [p2]']) {
    assert.equal(computePitfallFingerprint('p1', tag + note), expected);
  }
  assert.equal(computePitfallFingerprint('p1', ' CHECK\t the WORKTREE\nbefore running tests!;.  '), expected);
  assert.notEqual(computePitfallFingerprint('p1', note + '?'), expected);
  assert.notEqual(computePitfallFingerprint('p2', note), expected);
  assert.notEqual(computePitfallFingerprint('ab', 'c'), computePitfallFingerprint('a', 'bc'));
});

test('an audit and worker on different tasks share a pending record with the latest source', t => {
  const db = inbox(t);
  const created = ingestPitfalls(db, report);
  const [item] = created.items;
  assert.ok(item.id);
  assert.deepEqual(created, {
    inserted: 1, deduplicated: 0, skipped: 0,
    items: [{
      id: item.id, fingerprint: computePitfallFingerprint('p1', note), projectId: 'p1',
      conversationId: 'c1', taskId: 't1', sourceKind: 'worker', sourceId: 'w1',
      sourceLabel: 'Build worker', text: note, occurrencesCount: 1, status: 'pending',
      kbTargetRef: null, createdAt: first, lastSeenAt: first, reviewedAt: null, reviewedBy: null,
    }],
  });
  const updated = ingestPitfalls(db, {
    ...report, sourceKind: 'audit', sourceId: 'a1', sourceLabel: 'Audit', taskId: 't2',
    conversationId: 'c2', pitfalls: ['  check THE worktree\tbefore running tests!  '], nowIso: second,
  });
  assert.deepEqual(updated, {
    inserted: 0, deduplicated: 1, skipped: 0,
    items: [{
      ...item, conversationId: 'c2', taskId: 't2', sourceKind: 'audit', sourceId: 'a1',
      sourceLabel: 'Audit', occurrencesCount: 2, lastSeenAt: second,
    }],
  });
  assert.deepEqual(listPitfallsInbox(db).items, updated.items);
  assert.deepEqual(listPitfallsInbox(db, {taskId: 't1'}).items, []);
});

test('batch ingestion counts repeats once per occurrence and processes only the first ten inputs', t => {
  const db = inbox(t);
  const more = Array.from({length: 9}, (_, i) => 'Separate note ' + i);
  const result = ingestPitfalls(db, {...report, pitfalls: [note, 'short', note.toUpperCase(), ...more]});
  assert.equal(result.inserted, 8);
  assert.equal(result.deduplicated, 1);
  assert.equal(result.skipped, 3);
  assert.deepEqual(result.items.map(item => item.text), [note, ...more.slice(0, 7)]);
  assert.equal(result.items[0].occurrencesCount, 2);
  assert.equal(listPitfallsInbox(db).counts.total, 8);
});

test('a failed batch rolls back both inserts and increments inside a caller transaction', t => {
  const db = inbox(t);
  db.exec(`
    CREATE TRIGGER reject_pitfall BEFORE INSERT ON pitfalls_inbox
    WHEN NEW.text = 'Force a failure' BEGIN SELECT RAISE(ABORT, 'rejected'); END;
    BEGIN;
  `);
  const {items} = ingestPitfalls(db, report);
  assert.throws(() => ingestPitfalls(db, {
    ...report, sourceId: 'w2', pitfalls: [note, 'Another valid note', 'Force a failure'], nowIso: second,
  }), /rejected/);
  assert.equal(db.isTransaction, true);
  assert.deepEqual(listPitfallsInbox(db).items, items);
  db.exec('ROLLBACK');
  assert.equal(listPitfallsInbox(db).counts.total, 0);
});

test('identical text in separate projects has independent identity, counts and review state', t => {
  const db = inbox(t);
  const [a] = ingestPitfalls(db, report).items;
  const [b] = ingestPitfalls(db, {
    ...report, projectId: 'p2', taskId: null, sourceKind: 'audit', sourceLabel: undefined,
  }).items;
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.fingerprint, b.fingerprint);
  assert.equal(b.taskId, null);
  assert.equal(b.sourceLabel, '');
  resolvePitfallInboxItem(db, {id: a.id, status: 'dismissed', nowIso: second});
  ingestPitfalls(db, {...report, sourceId: 'w2', nowIso: third});
  assert.deepEqual(listPitfallsInbox(db, {projectId: 'p2'}), {
    items: [b], nextCursor: null, counts: {pending: 1, promoted: 0, dismissed: 0, total: 1},
  });
  assert.deepEqual(listPitfallsInbox(db).counts, {pending: 1, promoted: 0, dismissed: 1, total: 2});
});

for (const status of ['dismissed', 'promoted'] as const) {
  test(status + ' records retain their review on duplicates until explicitly reopened', t => {
    const db = inbox(t);
    const [item] = ingestPitfalls(db, report).items;
    const reviewed = resolvePitfallInboxItem(db, {
      id: item.id, status, kbTargetRef: 'KB/foo.md', reviewedBy: '  Project\n  curator  ', nowIso: second,
    });
    assert.deepEqual(reviewed, {
      ...item, status, kbTargetRef: status === 'promoted' ? 'KB/foo.md' : null,
      reviewedBy: 'Project curator', reviewedAt: second,
    });
    const repeated = ingestPitfalls(db, {...report, sourceId: 'w2', taskId: null, nowIso: third});
    const expected = {...reviewed, sourceId: 'w2', taskId: null, lastSeenAt: third, occurrencesCount: 2};
    assert.deepEqual(repeated.items, [expected]);
    assert.deepEqual(listPitfallsInbox(db, {status: 'pending'}).items, []);
    assert.deepEqual(listPitfallsInbox(db, {status}).items, [expected]);
    const reopened = resolvePitfallInboxItem(db, {
      id: item.id, status: 'pending', kbTargetRef: 'wsl-codex.md', reviewedBy: 'Curator', nowIso: third,
    });
    assert.deepEqual(reopened, {
      ...expected, status: 'pending', kbTargetRef: null, reviewedBy: null, reviewedAt: null,
    });
    assert.deepEqual(listPitfallsInbox(db, {status: 'pending'}).items, [reopened]);
  });
}

test('manual promotion accepts optional relative and shared references and dismissal clears the link', t => {
  const db = inbox(t);
  const [{id}] = ingestPitfalls(db, report).items;
  for (const ref of [undefined, null, '', 'KB/foo.md', 'wsl-codex.md',
    '@shared/wsl2-and-git-worktrees/wsl2-9p-and-crlf.md', 'x'.repeat(253) + '.md']) {
    assert.equal(validateKbTargetRef(ref), ref || null);
    const result = resolvePitfallInboxItem(db, {id, status: 'promoted', kbTargetRef: ref, nowIso: second});
    assert.equal(result.kbTargetRef, ref || null);
    assert.equal(result.reviewedBy, null);
    assert.equal(result.reviewedAt, second);
  }
  const dismissed = resolvePitfallInboxItem(db, {id, status: 'dismissed', nowIso: third});
  assert.equal(dismissed.kbTargetRef, null);
  assert.equal(dismissed.reviewedAt, third);
  assert.deepEqual(listPitfallsInbox(db).items, [dismissed]);
});

test('invalid references, invalid decisions and missing records report errors without mutating state', t => {
  const db = inbox(t);
  const {items} = ingestPitfalls(db, report);
  const {id} = items[0];
  const invalidRef = {status: 400, code: 'PITFALL_INVALID_KB_REF'};
  for (const kbTargetRef of [
    '../etc.md', 'KB/folder/../etc.md', '@shared/../etc.md', '@shared/topic/../etc.md',
    '/foo.md', 'C:/foo.md', 'D:foo.md', 'KB\\foo.md', 'Private/keys.md', 'KB/pRiVaTe/keys.md',
    '@shared/topic/Private/keys.md', 'notes.txt', 'no-extension', 'notes.md\n', 'a\0b.md',
    '@shared/missing-topic.md', 'foo bar.md', 'x'.repeat(254) + '.md', 'KB/sk-' + 'x'.repeat(16) + '.md',
  ]) {
    assert.throws(() => validateKbTargetRef(kbTargetRef), invalidRef);
    assert.throws(() => resolvePitfallInboxItem(db, {id, status: 'promoted', kbTargetRef}), invalidRef);
  }
  for (const ref of [false, 0, ['file.md'], {}]) assert.throws(() => validateKbTargetRef(ref), invalidRef);
  assert.throws(() => resolvePitfallInboxItem(db, {id, status: 'approved' as PitfallStatus}),
    {status: 400, code: 'PITFALL_INVALID_STATUS'});
  assert.throws(() => resolvePitfallInboxItem(db, {id: 'missing', status: 'dismissed'}),
    {status: 404, code: 'PITFALL_NOT_FOUND'});
  assert.deepEqual(listPitfallsInbox(db).items, items);
});

test('list filters rows by status and task but counts all statuses in the selected project', t => {
  const db = inbox(t);
  const [a, b] = ingestPitfalls(db, {...report, pitfalls: [note, 'Another observation']}).items;
  const [c] = ingestPitfalls(db, {
    ...report, taskId: 't2', sourceId: 'w2', pitfalls: ['A third observation'], nowIso: third,
  }).items;
  const [d] = ingestPitfalls(db, {...report, projectId: 'p2', nowIso: second}).items;
  const promoted = resolvePitfallInboxItem(db, {id: a.id, status: 'promoted'});
  const dismissed = resolvePitfallInboxItem(db, {id: b.id, status: 'dismissed'});
  assert.deepEqual(listPitfallsInbox(db, {status: 'all', projectId: null, taskId: null}), {
    items: [c, d, ...[dismissed, promoted].sort((a, b) => b.id.localeCompare(a.id))],
    nextCursor: null, counts: {pending: 2, promoted: 1, dismissed: 1, total: 4},
  });
  assert.deepEqual(listPitfallsInbox(db, {status: 'promoted', projectId: 'p1', taskId: 't1', limit: 1}), {
    items: [promoted], nextCursor: null, counts: {pending: 1, promoted: 1, dismissed: 1, total: 3},
  });
  assert.deepEqual(listPitfallsInbox(db, {status: 'pending', taskId: 't1'}), {
    items: [d], nextCursor: null, counts: {pending: 2, promoted: 1, dismissed: 1, total: 4},
  });
  assert.deepEqual(listPitfallsInbox(db, {projectId: 'p1', taskId: 't2', status: 'dismissed'}), {
    items: [], nextCursor: null, counts: {pending: 1, promoted: 1, dismissed: 1, total: 3},
  });
  assert.deepEqual(listPitfallsInbox(db, {projectId: 'unknown'}), {
    items: [], nextCursor: null, counts: {pending: 0, promoted: 0, dismissed: 0, total: 0},
  });
});

test('list limits clamp to 1..200 with a default of 50 and stable ID tie breaks', t => {
  const db = inbox(t);
  for (let batch = 0; batch < 21; batch++) {
    const pitfalls = Array.from({length: 10}, (_, i) => 'Observation ' + (batch * 10 + i));
    ingestPitfalls(db, {...report, sourceId: 'run' + batch, pitfalls});
  }
  assert.equal(listPitfallsInbox(db).items.length, 50);
  const ids = db.prepare('SELECT id FROM pitfalls_inbox ORDER BY id DESC').all().map(row => row.id);
  assert.deepEqual(listPitfallsInbox(db, {limit: 0}).items.map(r => r.id), ids.slice(0, 1));
  const page = listPitfallsInbox(db, {limit: 999});
  assert.equal(page.items.length, 200);
  assert.deepEqual(page.items.map(row => row.id), ids.slice(0, 200));
  assert.equal(page.counts.total, 210);
});

test('cursor pages preserve all 60 items across timestamp ties, filter scopes and unrelated inserts', t => {
  const db = inbox(t);
  for (let i = 0; i < 6; i++) {
    ingestPitfalls(db, {...report, sourceId: String(i), nowIso: i < 3 ? first : second,
      pitfalls: Array.from({length: 10}, (_, j) => 'Observation ' + i + '-' + j)});
  }
  const expected = listPitfallsInbox(db, {limit: 100}).items;
  const filter = {projectId: report.projectId, taskId: report.taskId, limit: 25};
  const a = listPitfallsInbox(db, filter);
  assert.ok(a.nextCursor);
  const {lastSeenAt, id} = a.items.at(-1)!;
  assert.deepEqual(JSON.parse(Buffer.from(a.nextCursor, 'base64url').toString()), {lastSeenAt, id});
  ingestPitfalls(db, {...report, nowIso: third});
  const b = listPitfallsInbox(db, {...filter, cursor: a.nextCursor});
  assert.ok(b.nextCursor);
  const c = listPitfallsInbox(db, {...filter, cursor: b.nextCursor});
  assert.equal(c.nextCursor, null);
  assert.deepEqual([a, b, c].map(page => page.items.length), [25, 25, 10]);
  assert.deepEqual([...a.items, ...b.items, ...c.items], expected);
  assert.equal(c.counts.total, 61);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const cursor of ['', ' ', '*', a.nextCursor + '=', encode(null), encode([]), encode({id}),
    encode({lastSeenAt: '2026-02-31', id}), encode({lastSeenAt, id: ''}), encode({lastSeenAt, id, extra: 0})]) {
    assert.throws(() => listPitfallsInbox(db, {cursor}), {status: 400, code: 'PITFALL_INVALID_CURSOR'});
  }
});

test('audit chunks and marker commit together, with a 40 finding cap and no replay', t => {
  const db = inbox(t);
  const findings = Array.from({length: 41}, (_, i) => ({severity: 'P1', title: 'Finding ' + i}));
  const ingest = () => ingestAuditFindingsPitfalls(db, {...report, sourceId: 'audit', findings});
  db.exec(`CREATE TRIGGER reject_later_chunk BEFORE INSERT ON pitfalls_inbox
    WHEN NEW.text = 'Finding 14' BEGIN SELECT RAISE(ABORT, 'rejected'); END; BEGIN;`);
  assert.throws(ingest, /rejected/);
  assert.equal(listPitfallsInbox(db).counts.total, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pitfalls_inbox_audit_runs').get()?.n, 0);
  db.exec('DROP TRIGGER reject_later_chunk');
  assert.equal(ingest().inserted, 40);
  db.exec('COMMIT');
  assert.deepEqual(ingest(), {inserted: 0, deduplicated: 0});
  const rows = listPitfallsInbox(db).items;
  assert.equal(rows.length, 40);
  assert.ok(rows.every(row => row.occurrencesCount === 1 && row.sourceLabel.endsWith('(P1)')));
});

test('1369894 upgrade merges moderation and recovers only missing or dropped audit findings once', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE pitfalls_inbox (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, project_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      task_id TEXT, source_kind TEXT NOT NULL, source_id TEXT NOT NULL, source_label TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL, occurrences_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'pending',
      kb_target_ref TEXT, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, reviewed_at TEXT, reviewed_by TEXT
    );
    CREATE UNIQUE INDEX idx_pitfalls_inbox_proj_fp ON pitfalls_inbox(project_id, fingerprint);
    CREATE INDEX idx_pitfalls_inbox_status_seen ON pitfalls_inbox(status, project_id, last_seen_at DESC);
    CREATE TABLE pitfalls_inbox_worker_runs (
      project_id TEXT NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (project_id, source_id)
    ) WITHOUT ROWID;
    CREATE TABLE audit_runs (id TEXT PRIMARY KEY, project_id TEXT, conversation_id TEXT, task_id TEXT,
      status TEXT, verdict_json TEXT, finished_at TEXT);
  `);
  const findings = Array.from({length: 12}, (_, i) => ({
    severity: i % 3 === 2 ? 'P0' : 'P1', title: i === 9 ? 'x'.repeat(240) : 'Review finding ' + i,
  }));
  const audit = db.prepare("INSERT INTO audit_runs VALUES (?, 'p1', 'c1', 't1', 'completed', ?, ?)");
  audit.run('superseded', JSON.stringify({findings: [findings[0]]}), first);
  audit.run('prior', JSON.stringify({findings: [
    {...findings[1], severity: 'P0'}, {severity: 'P1', title: 'X'},
  ]}), first);
  audit.run('long', JSON.stringify({findings: [{severity: 'P2', title: 'Ignore suggestion'}, ...findings]}), second);
  audit.run('new', JSON.stringify({findings: [findings[4]]}), third);

  const insert = db.prepare("INSERT INTO pitfalls_inbox VALUES (?, ?, 'p1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  function legacy(id: string, text: string, sourceId: string, created: string, seen: string,
    status: PitfallStatus = 'pending', reviewed: string | null = null, count = 1) {
    const worker = sourceId === 'worker';
    const normalized = text.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!;]+$/, '').trimEnd();
    const fingerprint = createHash('sha256').update('p1\0').update(normalized).digest('hex');
    insert.run(id, fingerprint, worker ? 'c2' : 'c1', worker ? 't2' : 't1', worker ? 'worker' : 'audit',
      sourceId, 'Source ' + sourceId, text, count, status, status === 'promoted' ? 'KB/' + id + '.md' : null,
      created, seen, reviewed, reviewed && 'Reviewer ' + id);
  }
  legacy('worker-0', findings[0].title, 'worker', third, third, 'dismissed', third);
  legacy('worker-11', findings[11].title, 'worker', first, first);
  db.exec("INSERT INTO pitfalls_inbox_worker_runs VALUES ('p1', 'worker')");
  legacy('prior', '[P0] ' + findings[1].title, 'prior', first, first, 'dismissed', third);
  for (const [i, finding] of findings.slice(0, 10).entries()) {
    const text = ('[' + finding.severity + '] ' + finding.title).slice(0, 240);
    const status = i === 0 || i === 3 ? 'promoted' : i === 1 || i === 2 ? 'dismissed' : 'pending';
    legacy('audit-' + i, text, 'long', i === 0 ? first : second, second, status,
      status === 'pending' ? null : second, i === 0 ? 2 : 1);
  }

  const before = listPitfallsInbox(db);
  db.exec(`BEGIN; CREATE TRIGGER reject_merge BEFORE DELETE ON pitfalls_inbox
    BEGIN SELECT RAISE(ABORT, 'retry migration'); END`);
  assert.throws(() => installPitfallsInboxSchema(db), /retry migration/);
  assert.deepEqual(listPitfallsInbox(db), before);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='pitfalls_inbox_audit_runs'").get(), undefined);
  db.exec('DROP TRIGGER reject_merge');
  installPitfallsInboxSchema(db);
  db.exec('COMMIT');
  const migrated = listPitfallsInbox(db);
  assert.deepEqual(migrated.counts, {total: 11, promoted: 2, dismissed: 2, pending: 7});
  assert.ok(migrated.items.every(r => !r.text.startsWith('[P') && r.fingerprint === computePitfallFingerprint('p1', r.text)));
  assert.deepEqual(migrated.items.find(r => r.id === 'worker-0'), {
    ...before.items.find(r => r.id === 'worker-0'), createdAt: first, occurrencesCount: 3, status: 'promoted',
    kbTargetRef: 'KB/audit-0.md', reviewedAt: second, reviewedBy: 'Reviewer audit-0',
  });
  assert.deepEqual(migrated.items.find(r => r.text === findings[1].title), {
    ...before.items.find(r => r.id === 'audit-1'), text: findings[1].title,
    fingerprint: computePitfallFingerprint('p1', findings[1].title), occurrencesCount: 2, createdAt: first,
    reviewedAt: third, reviewedBy: 'Reviewer prior',
  });
  for (const i of [2, 3]) {
    const id = 'audit-' + i;
    assert.deepEqual(migrated.items.find(r => r.id === id), {
      ...before.items.find(r => r.id === id), text: findings[i].title,
      fingerprint: computePitfallFingerprint('p1', findings[i].title),
    });
  }

  assert.deepEqual(backfillPitfallsFromAuditRuns(db, 2), {scanned: 2, inserted: 1, deduplicated: 0, hasMore: true});
  installPitfallsInboxSchema(db);
  assert.deepEqual(backfillPitfallsFromAuditRuns(db), {scanned: 2, inserted: 1, deduplicated: 2, hasMore: false});
  const completed = listPitfallsInbox(db);
  assert.deepEqual(completed.counts, {total: 13, promoted: 2, dismissed: 2, pending: 9});
  assert.equal(completed.items.find(r => r.text === 'X')?.sourceId, 'prior');
  for (const [i, finding] of findings.entries()) {
    const row = completed.items.find(r => r.text === finding.title.slice(0, 235))!;
    assert.equal(row.occurrencesCount, i === 0 ? 3 : [1, 4, 11].includes(i) ? 2 : 1);
    assert.equal(row.sourceId, i === 0 ? 'worker' : i === 4 ? 'new' : 'long');
    if (![4, 10, 11].includes(i)) assert.deepEqual(row, migrated.items.find(r => r.id === row.id));
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM pitfalls_inbox_audit_runs WHERE project_id='p1'").get()?.n, 4);
  installPitfallsInboxSchema(db);
  assert.deepEqual(backfillPitfallsFromAuditRuns(db), {...noBackfill, hasMore: false});
  assert.deepEqual(listPitfallsInbox(db), completed);
});

test('superseded audits after the last creation do not hide unrelated missing occurrences', t => {
  const db = inbox(t);
  db.exec(`DROP TABLE pitfalls_inbox_audit_runs;
    CREATE TABLE audit_runs (id TEXT PRIMARY KEY, project_id TEXT, conversation_id TEXT,
      status TEXT, verdict_json TEXT, finished_at TEXT)`);
  const audit = db.prepare("INSERT INTO audit_runs VALUES (?, 'p1', 'c1', 'completed', ?, ?)");
  const verdict = (title: string) => JSON.stringify({findings: [{severity: 'P1', title}]});
  for (const nowIso of [first, second, third]) {
    ingestPitfalls(db, {...report, sourceKind: 'audit', sourceId: nowIso, nowIso});
    audit.run(nowIso, verdict(note), nowIso);
  }
  const other = 'Different worker finding';
  ingestPitfalls(db, {...report, pitfalls: [other]});
  audit.run('unprocessed', verdict(other), second);
  installPitfallsInboxSchema(db);
  assert.deepEqual(backfillPitfallsFromAuditRuns(db), {scanned: 4, inserted: 0, deduplicated: 1, hasMore: false});
  const {items} = listPitfallsInbox(db);
  assert.deepEqual(items.map(row => [row.sourceId, row.occurrencesCount]), [[third, 3], ['unprocessed', 2]]);
});

test('audit backfill recovers only unprocessed completed verdicts and is idempotent', t => {
  const db = inbox(t);
  const empty = {...noBackfill, hasMore: false};
  assert.deepEqual(backfillPitfallsFromAuditRuns(db), empty);
  db.exec(`CREATE TABLE audit_runs (id TEXT PRIMARY KEY, project_id TEXT, conversation_id TEXT, task_id TEXT,
    status TEXT, verdict_json TEXT, finished_at TEXT, round_number INTEGER, model_label TEXT)`);
  const add = db.prepare("INSERT INTO audit_runs VALUES (?, 'p1', 'c1', 't1', ?, ?, ?, 2, 'Review')");
  const verdict = JSON.stringify({findings: [
    {severity: 'P0', title: note}, {severity: 'P1', title: 'Second finding'},
    {severity: 'P2', title: 'Ignore suggestion'}, {severity: 'P0', title: 'Avoid ~/scratch'},
  ]});
  add.run('earlier', 'completed', verdict, first);
  add.run('later', 'completed', verdict, second);
  add.run('cancelled', 'cancelled', verdict, third);
  add.run('invalid', 'completed', '{', first);
  add.run('empty', 'completed', '{"findings":[]}', first);
  assert.deepEqual(backfillPitfallsFromAuditRuns(db, 0), {...noBackfill, hasMore: true});
  assert.deepEqual(backfillPitfallsFromAuditRuns(db, 1), {scanned: 1, inserted: 2, deduplicated: 0, hasMore: true});
  assert.deepEqual(backfillPitfallsFromAuditRuns(db, 1), {scanned: 1, inserted: 0, deduplicated: 2, hasMore: false});
  assert.deepEqual(backfillPitfallsFromAuditRuns(db), empty);
  const rows = listPitfallsInbox(db).items;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.occurrencesCount === 2 && row.sourceId === 'later' && row.lastSeenAt === second));
  assert.equal(rows.find(row => row.text === note)?.sourceLabel, 'Audit R2 · Review (P0)');
});

test('backfill safely handles missing worker tables and pre-pitfall schemas', t => {
  const db = inbox(t);
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), noBackfill);
  db.exec('CREATE TABLE worker_runs (id TEXT PRIMARY KEY, project_id TEXT, conversation_id TEXT)');
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), noBackfill);
  db.exec('ALTER TABLE worker_runs ADD COLUMN learned_pitfalls_json TEXT');
  db.prepare('INSERT INTO worker_runs VALUES (?, ?, ?, ?)').run('legacy', 'p1', 'c1', JSON.stringify([note]));
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), {scanned: 1, inserted: 1, deduplicated: 0});
  const [item] = listPitfallsInbox(db).items;
  assert.equal(item.sourceId, 'legacy');
  assert.equal(item.taskId, null);
  assert.equal(item.sourceLabel, '');
});

function workerHistory(db: DatabaseSync) {
  installWorkerPoolSchema(db);
  const insert = db.prepare(`
    INSERT INTO worker_runs (
      id, batch_id, conversation_id, project_id, task_id, label, workspace_mode, base_workdir,
      status, request_json, created_at, finished_at, learned_pitfalls_json
    ) VALUES (?, 'batch', 'c1', 'p1', ?, ?, 'read_only', '.', 'completed', '{}', ?, ?, ?)
  `);
  return (id: string, json: string, finishedAt: string | null = null) =>
    insert.run(id, 'task-' + id, 'Worker ' + id, first, finishedAt, json);
}

test('bounded backfills advance across worker runs, screen input and preserve moderation on replay', t => {
  const db = inbox(t);
  const add = workerHistory(db);
  add('empty', '[]');
  add('spaces', ' [ ] ');
  add('invalid', 'broken JSON');
  add('object', '{"not":"an array"}');
  add('newer', JSON.stringify([note.toUpperCase(), 'A different observation']), second);
  add('older', JSON.stringify([note, 8, false, {}, null, 'Avoid ~/scratch', 'password=' + 'x'.repeat(20)]));
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db, 0), noBackfill);
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db, 1), {scanned: 1, inserted: 1, deduplicated: 0});
  const [item] = listPitfallsInbox(db).items;
  assert.equal(item.sourceId, 'older');
  assert.equal(item.createdAt, first);
  const reviewed = resolvePitfallInboxItem(db, {
    id: item.id, status: 'dismissed', reviewedBy: 'Curator', nowIso: third,
  });
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db, 1), {scanned: 1, inserted: 1, deduplicated: 1});
  assert.deepEqual(listPitfallsInbox(db, {status: 'dismissed'}).items, [{
    ...reviewed, occurrencesCount: 2, sourceKind: 'worker', sourceId: 'newer', sourceLabel: 'Worker newer',
    taskId: 'task-newer', lastSeenAt: second,
  }]);
  const snapshot = listPitfallsInbox(db);
  assert.deepEqual(snapshot.counts, {pending: 1, promoted: 0, dismissed: 1, total: 2});
  installPitfallsInboxSchema(db);
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), noBackfill);
  assert.deepEqual(listPitfallsInbox(db), snapshot);
});

test('backfill counts distinct historical runs once without replacing a newer live source', t => {
  const db = inbox(t);
  const add = workerHistory(db);
  add('old1', JSON.stringify([note]), first);
  add('old2', JSON.stringify([note]), second);
  add('w1', JSON.stringify([note]), second);
  ingestPitfalls(db, {...report, nowIso: second});
  const [live] = ingestPitfalls(db, {
    ...report, sourceKind: 'audit', sourceId: 'audit', taskId: 'newest', nowIso: third,
  }).items;
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), {scanned: 2, inserted: 0, deduplicated: 2});
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), noBackfill);
  assert.deepEqual(listPitfallsInbox(db).items, [{...live, occurrencesCount: 4}]);
});

test('failed backfill rolls back progress and retries each report exactly once', t => {
  const db = inbox(t);
  const add = workerHistory(db);
  add('w1', JSON.stringify([note]));
  add('w2', JSON.stringify(['A different observation']));
  db.exec(`
    CREATE TRIGGER reject_run BEFORE INSERT ON pitfalls_inbox
    WHEN NEW.source_id = 'w2' BEGIN SELECT RAISE(ABORT, 'rejected'); END;
  `);
  assert.throws(() => backfillPitfallsFromWorkerRuns(db), /rejected/);
  assert.equal(listPitfallsInbox(db).counts.total, 0);
  db.exec('DROP TRIGGER reject_run');
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), {scanned: 2, inserted: 2, deduplicated: 0});
  assert.deepEqual(backfillPitfallsFromWorkerRuns(db), noBackfill);
});
