import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {
  CHECKS_V1_ENV_VAR,
  CHECKS_V1_SCHEMA_VERSION,
  CHECKS_V1_MAX_BYTES,
  CHECKS_V1_MAX_CHECKS,
  CHECKS_V1_MAX_METRICS,
  CHECKS_V1_MAX_ARTIFACTS,
  CHECKS_V1_MAX_SUMMARY_CHARS,
  CHECK_STATUSES_V1,
  METRIC_STATUSES_V1,
  installChecksV1Schema,
  listTaskCheckReports,
  listTaskCheckReportsForTasks,
  listTaskCheckReportsSummaryForTasks,
  parseChecksV1Payload,
  readChecksV1ReportFile,
  recordTaskCheckReports,
  summarizeChecksBundleForCard,
  type ValidatedChecksBundleV1,
} from '../src/checks-v1.ts';

const head = 'a1'.repeat(20);
const base = 'b2'.repeat(20);
const other = 'c3'.repeat(20);
const expected = {expectedHeadSha: head, expectedBaseSha: base};
const generatedAt = '2026-02-28T17:34:12.123Z';

// TradeStation2-style producer fixtures. Only the producer interprets these measurements.
const coverage = {
  schemaVersion: 1,
  checkId: 'cpp-coverage',
  baseSha: base,
  headSha: head,
  status: 'pass',
  durationMs: 3700,
  metrics: [
    {name: 'lineCoverage', value: 87.5, unit: '%', baseline: 88, delta: -0.5, status: 'warn'},
    {name: 'branchCoverage', value: null, baseline: null, delta: null, status: 'info'},
  ],
  artifactRefs: ['coverage\\index.html', {label: 'Details', path: 'coverage\\report.json'}],
  summary: 'Line coverage 87.5%',
  generatedAt,
};
const bench = {
  checkId: 'md-bench',
  baseSha: null,
  headSha: head,
  status: 'warn',
  durationMs: 814,
  metrics: [{name: 'latency.p99', value: 12.5, unit: 'us', baseline: 14, delta: -1.5, status: 'pass'}],
  summary: 'No baseline revision available',
};
const envelope = {schemaVersion: 1, checks: [coverage, bench]};
const normalizedCoverage = {
  ...coverage,
  artifactRefs: [
    {label: 'index.html', path: 'coverage/index.html'},
    {label: 'Details', path: 'coverage/report.json'},
  ],
};

function parse(value: unknown) {
  return parseChecksV1Payload(JSON.stringify(value), expected);
}

function assertInvalid(bundle: ValidatedChecksBundleV1 | null) {
  assert.ok(bundle);
  assert.ok(bundle.schemaError && bundle.schemaError.length <= 128);
  assert.deepEqual(bundle, {
    version: 1, checks: [], revisionVerified: false, revisionMismatches: [],
    schemaError: bundle.schemaError, hasFailure: true,
  });
  return bundle.schemaError;
}

test('Checks v1 exposes the producer contract and limits', () => {
  assert.equal(CHECKS_V1_ENV_VAR, 'COHAVERO_REPORT_PATH');
  assert.equal(CHECKS_V1_SCHEMA_VERSION, 1);
  assert.equal(CHECKS_V1_MAX_BYTES, 256 * 1024);
  assert.equal(CHECKS_V1_MAX_CHECKS, 16);
  assert.equal(CHECKS_V1_MAX_METRICS, 64);
  assert.equal(CHECKS_V1_MAX_ARTIFACTS, 16);
  assert.equal(CHECKS_V1_MAX_SUMMARY_CHARS, 2000);
  assert.deepEqual(CHECK_STATUSES_V1, ['pass', 'warn', 'fail', 'error', 'skipped', 'inconclusive']);
  assert.deepEqual(METRIC_STATUSES_V1, ['pass', 'warn', 'fail', 'info']);
});

test('single cpp-coverage report normalizes SHAs and both forms of artifact reference', () => {
  const raw = Buffer.from(JSON.stringify({...coverage, headSha: head.toUpperCase(), baseSha: base.toUpperCase()}));
  assert.deepEqual(parseChecksV1Payload(raw, expected), {
    version: 1, checks: [normalizedCoverage], revisionVerified: true,
    revisionMismatches: [], schemaError: null, hasFailure: false,
  });
});

test('cpp-coverage and md-bench envelope inherits version and allows a missing baseline', () => {
  const bundle = parseChecksV1Payload(JSON.stringify(envelope), {
    expectedHeadSha: head.toUpperCase(), expectedBaseSha: base.toUpperCase(),
  });
  assert.deepEqual(bundle.checks, [normalizedCoverage, {schemaVersion: 1, ...bench}]);
  assert.equal(bundle.schemaError, null);
  assert.equal(bundle.revisionVerified, true);
  assert.equal(bundle.hasFailure, false);
  assert.deepEqual(summarizeChecksBundleForCard(bundle), {
    total: 2, passed: 1, warned: 1, failed: 0, skipped: 0, revisionVerified: true, schemaError: null,
  });
});

test('only fail and error check verdicts cause failure, independent of metric status', () => {
  const checks = CHECK_STATUSES_V1.map(status => ({
    ...coverage, checkId: 'check/' + status, status,
    metrics: METRIC_STATUSES_V1.map(s => ({name: s, value: 0, status: s})),
  }));
  for (const check of checks) {
    const bundle = parse(check);
    assert.equal(bundle.schemaError, null);
    assert.equal(bundle.hasFailure, ['fail', 'error'].includes(check.status));
    assert.deepEqual(bundle.checks[0].metrics, check.metrics);
  }
  assert.deepEqual(summarizeChecksBundleForCard(parse({schemaVersion: 1, checks})), {
    total: 6, passed: 1, warned: 1, failed: 2, skipped: 2, revisionVerified: true, schemaError: null,
  });
});

test('missing or malformed expected head never verifies a revision', () => {
  const raw = JSON.stringify(coverage);
  for (const options of [undefined, {expectedHeadSha: null}, {expectedHeadSha: head.slice(0, 7)}, {expectedBaseSha: base}]) {
    const result = parseChecksV1Payload(raw, options);
    assert.equal(result.revisionVerified, false);
    assert.deepEqual(result.revisionMismatches, []);
    assert.equal(result.hasFailure, false);
    assert.deepEqual(result.checks, [normalizedCoverage]);
  }
});

test('head and base mismatches retain diagnostics and report each affected check only once', () => {
  const checks = [
    {...coverage, headSha: other, baseSha: other},
    {...bench, baseSha: other},
    {...bench, checkId: 'head-only', headSha: other},
    {...bench, checkId: 'matching'},
  ];
  const result = parse({schemaVersion: 1, checks});
  assert.equal(result.revisionVerified, false);
  assert.deepEqual(result.revisionMismatches, ['cpp-coverage', 'md-bench', 'head-only']);
  assert.equal(result.hasFailure, false);
  assert.equal(result.schemaError, null);
  assert.equal(result.checks.length, 4);
  assert.equal(result.checks[0].headSha, other);
  assert.deepEqual(result.checks[1].metrics, bench.metrics);
  assert.equal(parseChecksV1Payload(JSON.stringify(coverage), {expectedHeadSha: head}).revisionVerified, true);
});

test('inclusive field and collection limits accept their endpoints', () => {
  const max = {
    ...coverage, checkId: 'A._:/-09'.repeat(16), durationMs: 86400000,
    metrics: Array.from({length: 64}, () => ({name: 'a'.repeat(128), value: -1.5, unit: 'b'.repeat(32)})),
    artifactRefs: Array.from({length: 16}, () => ({label: 'c'.repeat(128), path: 'out/'.repeat(127) + 'data'})),
    summary: 'x'.repeat(2000), generatedAt: '2024-02-29T23:59:59+04:00',
  };
  assert.deepEqual(parse(max).checks, [max]);
  const min = {...coverage, durationMs: 0, metrics: [], artifactRefs: [], summary: ''};
  assert.deepEqual(parse(min).checks, [min]);
  const checks = Array.from({length: 16}, (_, i) => ({...min, checkId: String(i)}));
  assert.deepEqual(parse({schemaVersion: 1, checks}).checks, checks);
  assert.deepEqual(parse({schemaVersion: 1, checks: [min]}).checks, [min]);
});

test('size limit counts UTF-8 bytes for both strings and buffers and rejects invalid encoding', () => {
  const raw = JSON.stringify({...coverage, summary: '\u00e9'});
  const full = raw + ' '.repeat(CHECKS_V1_MAX_BYTES - Buffer.byteLength(raw));
  for (const payload of [full, Buffer.from(full)]) {
    assert.equal(parseChecksV1Payload(payload).schemaError, null);
  }
  for (const payload of [full + ' ', Buffer.from(full + ' ')]) {
    assert.match(assertInvalid(parseChecksV1Payload(payload)), /byte limit/i);
  }
  const bad = Buffer.from(raw);
  bad[bad.indexOf('\u00e9')] = 0xff;
  assertInvalid(parseChecksV1Payload(bad));
});

test('malformed JSON and unrecognized or mixed root shapes fail closed', () => {
  for (const raw of ['', '{', 'invalid', JSON.stringify(coverage) + '{}']) {
    assertInvalid(parseChecksV1Payload(raw));
  }
  for (const value of [
    null, true, 'string', 1, [coverage], {}, bench,
    {schemaVersion: 1}, {...coverage, extra: true}, {...coverage, checks: [bench]},
    {...envelope, extra: 1}, {...envelope, schemaVersion: 2}, {checks: [coverage]},
    {...envelope, checks: null}, {...envelope, checks: {}}, {...envelope, checks: []},
    {...envelope, checks: Array.from({length: 17}, (_, i) => ({...bench, checkId: String(i)}))},
    {...envelope, checks: [coverage, null]}, {...envelope, checks: [coverage, {...bench, schemaVersion: 2}]},
    {...envelope, checks: [coverage, {...bench, checkId: coverage.checkId}]},
  ]) assertInvalid(parse(value));
  const invalid = parse(null);
  assert.deepEqual(summarizeChecksBundleForCard(invalid), {
    total: 0, passed: 0, warned: 0, failed: 0, skipped: 0, revisionVerified: false, schemaError: invalid.schemaError,
  });
});

test('required fields, types, enums, dates and collection lengths are enforced', () => {
  const invalid: Record<string, unknown[]> = {
    schemaVersion: [undefined, null, '1', 0, 2],
    checkId: [undefined, '', 'contains space', 'a\n', 'a'.repeat(129), 10],
    headSha: [undefined, null, 0, 'g'.repeat(40), head.slice(1), head + '0'],
    baseSha: [undefined, 0, 'g'.repeat(40), '', base.slice(1)],
    status: [undefined, 'PASS', 'info', ['pass']],
    durationMs: [undefined, -1, 0.1, '1', 86400001, Number.MAX_SAFE_INTEGER + 1],
    metrics: [undefined, null, {}, [null], Array(65).fill({name: 'm', value: 1})],
    artifactRefs: [null, 'a', {}, Array(17).fill('a')],
    summary: [undefined, null, 0, 'x'.repeat(2001)],
    generatedAt: [null, 1, 'not a date', '12/31/2026', '2025-02-29', '2026-04-31T12:00:00Z', '2026-01-02T25:00Z'],
  };
  for (const [field, values] of Object.entries(invalid)) {
    for (const v of values) assertInvalid(parse({...coverage, [field]: v}));
  }
});

test('metric objects reject unknown keys, invalid text, invalid numbers and unsupported statuses', () => {
  const valid = {name: 'metric', value: 2};
  for (const metric of [
    {}, [], 'x', {name: 'x'}, {value: null}, {...valid, extra: true}, {...valid, status: 'error'},
    {...valid, status: null}, {...valid, name: ''}, {...valid, name: 'a\nb'}, {...valid, name: 'x'.repeat(129)},
    {...valid, unit: ''}, {...valid, unit: 's\u007f'}, {...valid, unit: 'x'.repeat(33)},
    {...valid, value: '1'}, {...valid, baseline: false}, {...valid, delta: {}},
  ]) assertInvalid(parse({...coverage, metrics: [metric]}));
  for (const key of ['value', 'baseline', 'delta']) {
    const raw = JSON.stringify({...coverage, metrics: [{...valid, [key]: 'number'}]});
    for (const literal of ['NaN', 'Infinity', '-Infinity', '1e999', '-1e999']) {
      assertInvalid(parseChecksV1Payload(raw.replace('"number"', literal)));
    }
  }
});

test('artifact references reject traversal, absolute paths, restricted locations and malformed labels', () => {
  for (const badPath of [
    '', '../secret', 'a/../secret', 'a\\..\\b', 'a/..', '/rooted', '\\rooted',
    'C:\\build\\data', 'd:relative', '\\\\host\\share', '//host/share', 'Private/index', 'private\\index',
    './Private/data', 'out/\0a', 'out/\nb', 'a'.repeat(513),
  ]) {
    assertInvalid(parse({...coverage, artifactRefs: [badPath]}));
    assertInvalid(parse({...coverage, artifactRefs: [{label: 'bad', path: badPath}]}));
  }
  for (const ref of [null, 1, [], {}, {path: 'x'}, {label: 'x'}, {label: 'x', path: 'x', extra: 1},
    {label: '', path: 'x'}, {label: 'bad\tlabel', path: 'x'}, {label: 'x'.repeat(129), path: 'x'}]) {
    assertInvalid(parse({...coverage, artifactRefs: [ref]}));
  }
});

test('prototype pollution keys are rejected at every object boundary', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const extra = {[key]: {polluted: true}};
    for (const value of [
      {...envelope, ...extra}, {...coverage, ...extra},
      {...envelope, checks: [coverage, {...bench, ...extra}]},
      {...coverage, metrics: [{name: 'm', value: 1, ...extra}]},
      {...coverage, artifactRefs: [{label: 'a', path: 'out', ...extra}]},
    ]) assertInvalid(parse(value));
  }
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});

test('host paths and sensitive text fail closed in all producer text fields', () => {
  for (const value of ['C:/scratch', 'D:\\build', '\\\\host\\share', '/home/test', '/root/tmp', '/Users/test',
    '/mnt/c/build/work', '/tmp/cohavero-verify/metrics.json', '/var/log/build.log', '//server/share/test',
    '/etc/passwd', '/opt/bin', '/usr/bin', '/proc/self', '/sys/class', '/dev/null', '/run/app', '/srv/data',
    '/bin/tool', '/sbin/tool', '/lib/tool', '/lib64/tool', '/private/file', '/Volumes/Data',
    '~/build', '%USERPROFILE%', 'sk-' + 'x'.repeat(20)]) {
    for (const fields of [
      {checkId: value}, {summary: 'Measured ' + value},
      {metrics: [{name: value, value: 1}]}, {metrics: [{name: 'metric', value: 1, unit: value}]},
      {artifactRefs: [{label: value, path: 'report'}]}, {artifactRefs: [{label: 'report', path: 'out/' + value}]},
      {artifactRefs: [value]}, {artifactRefs: [{label: 'report', path: value}]},
    ]) {
      const error = assertInvalid(parse({...coverage, ...fields}));
      assert.equal(error.includes(value), false);
    }
  }
});

test('check IDs cannot start at a root and text screening respects URL and repository boundaries', () => {
  assertInvalid(parse({...coverage, checkId: '/custom/coverage'}));
  for (const summary of ['file=/TMP/metrics.json', 'See (/mnt/c/work)', 'source:/etc', '["/var/log"]', 'see //host-a/share_b']) {
    assertInvalid(parse({...coverage, summary}));
  }
  const report = {...coverage, checkId: 'cpp/coverage',
    metrics: [{name: 'quality/run/time', value: 1, unit: 'items/run'}],
    artifactRefs: [{label: 'cpp/coverage', path: 'quality/reports/coverage.txt'}],
    summary: 'See https://example.com/run/1 or http://example.com/tmp/build and quality/var/log'};
  assert.deepEqual(parse(report).checks, [report]);
});

test('fixed diagnostics keep sensitive input out of returned bundles', () => {
  const marker = 'sk-' + 'x'.repeat(24);
  const summary = 'Result ' + marker;
  const result = parse({...coverage, summary});
  assertInvalid(result);
  assert.ok(!JSON.stringify(result).includes(marker));
  for (const bundle of [
    parse({...coverage, artifactRefs: ['out/' + marker]}),
    parse({...coverage, artifactRefs: [{label: marker, path: 'out'}]}),
    parse({...coverage, summary: 'signature=' + 'x'.repeat(10)}),
    parse({...coverage, [marker]: 1}),
    parseChecksV1Payload('{' + marker),
  ]) {
    const message = assertInvalid(bundle);
    assert.ok(!message.includes(marker));
  }
});

function reportFile(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-checks-v1-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return path.join(dir, 'metrics.json');
}

test('reader distinguishes missing, valid, malformed and oversized files', t => {
  const file = reportFile(t);
  assert.equal(readChecksV1ReportFile(file), null);
  fs.writeFileSync(file, JSON.stringify(envelope));
  assert.deepEqual(readChecksV1ReportFile(file, expected), parse(envelope));
  assert.deepEqual(readChecksV1ReportFile(file, {...expected, expectedBaseSha: other})?.revisionMismatches,
    [coverage.checkId]);
  fs.writeFileSync(file, '{');
  assertInvalid(readChecksV1ReportFile(file));
  fs.writeFileSync(file, JSON.stringify(coverage).padEnd(CHECKS_V1_MAX_BYTES));
  assert.deepEqual(readChecksV1ReportFile(file, expected), parse(coverage));
  fs.appendFileSync(file, ' ');
  assert.match(assertInvalid(readChecksV1ReportFile(file)), /byte limit/i);
});

test('reader rejects directories, symbolic links and invalid filenames without disclosing paths', t => {
  const file = reportFile(t);
  fs.writeFileSync(file, JSON.stringify(coverage));
  const dir = path.dirname(file);
  const link = path.join(dir, 'linked-report');
  try {
    fs.symlinkSync(file, link, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    // Windows can require special privileges for file symlinks. Junctions also report as symbolic links.
    t.diagnostic('Windows denied a file symlink. Testing a real directory junction.');
    const target = path.join(dir, 'target');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
  }
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.match(assertInvalid(readChecksV1ReportFile(link)), /symbolic link/i);
  for (const candidate of [dir, file + '\0']) {
    const message = assertInvalid(readChecksV1ReportFile(candidate));
    assert.ok(!message.includes(dir));
  }
  const parent = path.join(dir, 'reports');
  const alias = path.join(dir, 'alias');
  fs.mkdirSync(parent);
  fs.copyFileSync(file, path.join(parent, 'metrics.json'));
  fs.symlinkSync(parent, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assertInvalid(readChecksV1ReportFile(path.join(alias, 'metrics.json')));
});

test('reader rejects both names of a hard-linked report on every platform', t => {
  const file = reportFile(t);
  fs.writeFileSync(file, JSON.stringify(coverage));
  const link = file + '.link';
  fs.linkSync(file, link);
  for (const name of [file, link]) assert.match(assertInvalid(readChecksV1ReportFile(name)), /hard links/i);
});

test('reader loops on short reads and bounds a growing file to one probe byte over the limit', t => {
  const file = reportFile(t);
  fs.writeFileSync(file, JSON.stringify(coverage));
  const read = fs.readSync;
  let bytesRead = 0;
  let grow = false;
  t.mock.method(fs, 'readSync', (fd: number, buf: Buffer, offset: number, length: number, position: number | null) => {
    if (grow && !offset) fs.appendFileSync(file, ' '.repeat(CHECKS_V1_MAX_BYTES * 2));
    const n = read(fd, buf, offset, Math.min(length, grow ? 4096 : 32), position);
    bytesRead += n;
    return n;
  });
  assert.deepEqual(readChecksV1ReportFile(file, expected), parse(coverage));
  assert.equal(bytesRead, fs.statSync(file).size);
  grow = true;
  bytesRead = 0;
  assert.match(assertInvalid(readChecksV1ReportFile(file)), /byte limit/i);
  assert.equal(bytesRead, CHECKS_V1_MAX_BYTES + 1);
});

test('reader rejects a file replaced between inspection and open', t => {
  const file = reportFile(t);
  fs.writeFileSync(file, JSON.stringify(coverage));
  const replacement = file + '.replacement';
  fs.writeFileSync(replacement, JSON.stringify(envelope));
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (name: string, flags: number) => open(name === file ? replacement : name, flags));
  assert.match(assertInvalid(readChecksV1ReportFile(file)), /unsafe/i);
});

test('reader closes the descriptor on read errors and withholds OS details', t => {
  const file = reportFile(t);
  fs.writeFileSync(file, JSON.stringify(coverage));
  let descriptor: number | undefined;
  t.mock.method(fs, 'readSync', (fd: number) => {
    descriptor = fd;
    throw new Error('test read failed for ' + file);
  });
  const message = assertInvalid(readChecksV1ReportFile(file));
  assert.ok(!message.includes(file));
  assert.ok(descriptor !== undefined);
  const fd = descriptor;
  assert.throws(() => fs.fstatSync(fd), {code: 'EBADF'});
});

function database(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  installChecksV1Schema(db);
  return db;
}

const context = {
  conversationId: 'conversation-1',
  projectId: 'project-1',
  taskId: 'task-1',
  workerId: 'worker-1',
  batchId: 'batch-1',
};
const nowIso = '2026-03-01T04:05:06.000Z';

test('SQLite schema is idempotent and supports the three lookup indexes', t => {
  const db = database(t);
  installChecksV1Schema(db);
  const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='task_check_reports'").all()
    .map(row => String(row.sql).replace(/\s+/g, '').toLowerCase());
  for (const columns of ['conversation_id,task_id,created_atdesc', 'worker_id', 'project_id,created_atdesc']) {
    assert.ok(indexes.some(sql => sql.endsWith('(' + columns + ')')));
  }
});

test('SQLite migrates 1369894 checks once using confirmed successful worker verification only', t => {
  const db = database(t);
  const bundle = parse(coverage);
  db.exec('CREATE TABLE worker_runs (id TEXT PRIMARY KEY, verify_result_json TEXT)');
  const add = db.prepare('INSERT INTO worker_runs VALUES (?, ?)');
  add.run('pass', '{"exitCode":0}');
  add.run('fail', '{"exitCode":1,"status":"pass"}');
  add.run('timeout', '{"exitCode":null,"timedOut":true}');
  add.run('late', '{"exitCode":0,"timedOut":true}');
  add.run('aborted', '{"exitCode":0,"aborted":true}');
  add.run('corrupt', '{');
  add.run('boolean', '{"exitCode":false}');
  add.run('no-exit', '{}');
  add.run('none', null);
  const ids = ['pass', 'fail', 'timeout', 'late', 'aborted', 'missing', 'corrupt', 'boolean', 'no-exit', 'none', null];
  const before = ids.map(workerId => recordTaskCheckReports(db, {...context, workerId, bundle, nowIso})[0]);
  db.exec('ALTER TABLE task_check_reports DROP COLUMN verify_ok; BEGIN');
  installChecksV1Schema(db);
  db.exec("COMMIT; UPDATE worker_runs SET verify_result_json = NULL");
  const [after] = recordTaskCheckReports(db, {...context, bundle, nowIso, verifyOk: false});
  installChecksV1Schema(db);
  assert.equal(after.status, 'pass');
  assert.equal(after.verifyOk, false);
  assert.deepEqual(listTaskCheckReports(db, {conversationId: context.conversationId}), [
    ...before.map(row => ({...row, verifyOk: row.workerId === 'pass' || row.workerId === null})), after,
  ]);
  assert.throws(() => db.exec('UPDATE task_check_reports SET verify_ok = 2'), /CHECK/);
});

test('without worker history the migration fails closed and rolls back column creation on error', t => {
  const db = database(t);
  const bundle = parse(coverage);
  const [linked] = recordTaskCheckReports(db, {...context, bundle, nowIso});
  const [direct] = recordTaskCheckReports(db, {...context, workerId: null, bundle, nowIso});
  db.exec(`ALTER TABLE task_check_reports DROP COLUMN verify_ok;
    CREATE TRIGGER reject_update BEFORE UPDATE ON task_check_reports BEGIN SELECT RAISE(ABORT, 'retry'); END`);
  assert.throws(() => installChecksV1Schema(db), /retry/);
  assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('task_check_reports') WHERE name = 'verify_ok'").get(), undefined);
  db.exec('DROP TRIGGER reject_update');
  installChecksV1Schema(db);
  assert.deepEqual(listTaskCheckReports(db, {conversationId: context.conversationId}), [{...linked, verifyOk: false}, direct]);
});

test('per-task reports bound each requested task independently and preserve insertion order on ties', t => {
  const db = database(t);
  const {conversationId, taskId} = context;
  const bundle = parse(envelope);
  const first = recordTaskCheckReports(db, {...context, bundle, verifyOk: false, nowIso});
  recordTaskCheckReports(db, {...context, bundle, nowIso, conversationId: 'other'});
  const second = recordTaskCheckReports(db, {...context, bundle, taskId: 'next', nowIso});
  const taskIds = [taskId, 'next', 'missing', taskId];
  assert.equal(listTaskCheckReportsForTasks(db, {conversationId, taskIds: []}).size, 0);
  assert.deepEqual(listTaskCheckReportsForTasks(db, {conversationId, taskIds}),
    new Map([[taskId, first], ['next', second]]));
  assert.deepEqual(listTaskCheckReportsForTasks(db, {conversationId, taskIds, limitPerTask: 1}),
    new Map([[taskId, [first[0]]], ['next', [second[0]]]]));
  recordTaskCheckReports(db, {...context, bundle: parse({...coverage, headSha: other}), nowIso});
  const shownByTask = listTaskCheckReportsForTasks(db, {conversationId, taskIds, limitPerTask: 2});
  assert.deepEqual(listTaskCheckReportsSummaryForTasks(db, {conversationId, taskIds, shownByTask}), new Map([
    [taskId, {total: 3, passed: 0, shown: 2, truncated: true}],
    ['next', {total: 2, passed: 1, shown: 2, truncated: false}],
  ]));
  assert.equal(listTaskCheckReportsSummaryForTasks(db, {conversationId, taskIds: [], shownByTask}).size, 0);
});

test('SQLite round trip preserves normalized checks, provenance, nulls and redacted summaries', t => {
  const db = database(t);
  const marker = 'sk-' + 'y'.repeat(24);
  assert.deepEqual(recordTaskCheckReports(db, {...context, bundle: parse({...coverage, summary: marker})}), []);
  const bundle = parse({...envelope, checks: [coverage, {...bench, summary: 'Test [REDACTED_TOKEN]'}]});
  const reports = recordTaskCheckReports(db, {...context, expectedHeadSha: head.toUpperCase(), bundle, nowIso});
  assert.equal(reports.length, 2);
  assert.ok(reports.every(r => r.id));
  assert.notEqual(reports[0].id, reports[1].id);
  const {schemaVersion, ...fields} = normalizedCoverage;
  const metadata = {...context, expectedHeadSha: head, revisionVerified: true, verifyOk: true, createdAt: nowIso};
  assert.deepEqual(reports[0], {...fields, id: reports[0].id, ...metadata});
  assert.deepEqual(reports[1], {
    ...bench, id: reports[1].id, ...metadata, artifactRefs: [], generatedAt: null, summary: 'Test [REDACTED_TOKEN]',
  });
  installChecksV1Schema(db);
  assert.deepEqual(listTaskCheckReports(db, {conversationId: context.conversationId}), reports);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM task_check_reports').all()).includes(marker));
});

test('SQLite retains per-check mismatch diagnostics and ignores invalid bundles', t => {
  const db = database(t);
  assert.deepEqual(recordTaskCheckReports(db, {...context, bundle: parse({})}), []);
  const bundle = parse({...envelope, checks: [coverage, {...bench, baseSha: other}]});
  const reports = recordTaskCheckReports(db, {...context, expectedHeadSha: head, bundle});
  assert.deepEqual(reports.map(r => r.revisionVerified), [true, false]);
  assert.equal(reports[1].baseSha, other);
  const [unbound] = recordTaskCheckReports(db, {...context, bundle: parseChecksV1Payload(JSON.stringify(coverage))});
  assert.equal(unbound.expectedHeadSha, null);
  assert.equal(unbound.revisionVerified, false);
  const [changedHead] = recordTaskCheckReports(db, {...context, expectedHeadSha: other, bundle: parse(coverage)});
  assert.equal(changedHead.revisionVerified, false);
  assert.equal(listTaskCheckReports(db, {conversationId: context.conversationId}).length, 4);
});

test('SQLite scopes by conversation, applies combined or null filters, and limits newest first', t => {
  const db = database(t);
  const {conversationId, projectId, taskId, workerId} = context;
  const bundle = parse(coverage);
  const [first] = recordTaskCheckReports(db, {...context, bundle, nowIso});
  const [second] = recordTaskCheckReports(db, {
    ...context, taskId: 'task-2', bundle, nowIso: '2026-03-02T00:00:00Z',
  });
  const [third] = recordTaskCheckReports(db, {
    ...context, workerId: 'worker-2', bundle, nowIso: '2026-03-03T00:00:00Z',
  });
  const [standalone] = recordTaskCheckReports(db, {
    conversationId, projectId, taskId: null, bundle, nowIso: '2026-03-04T00:00:00Z',
  });
  assert.equal(standalone.batchId, null);
  assert.equal(standalone.workerId, null);
  recordTaskCheckReports(db, {...context, conversationId: 'other', bundle, nowIso});
  assert.deepEqual(listTaskCheckReports(db, {conversationId}), [standalone, third, second, first]);
  assert.deepEqual(listTaskCheckReports(db, {conversationId, taskId}), [third, first]);
  assert.deepEqual(listTaskCheckReports(db, {conversationId, workerId}), [second, first]);
  assert.deepEqual(listTaskCheckReports(db, {conversationId, taskId, workerId}), [first]);
  assert.deepEqual(listTaskCheckReports(db, {conversationId, taskId: null}), [standalone]);
  assert.deepEqual(listTaskCheckReports(db, {conversationId, workerId: null}), [standalone]);
  assert.deepEqual(listTaskCheckReports(db, {conversationId, limit: 2}), [standalone, third]);
  assert.deepEqual(listTaskCheckReports(db, {conversationId, limit: 0}), []);
  assert.deepEqual(listTaskCheckReports(db, {conversationId: 'missing'}), []);
});

test('a failed second insert leaves no partial bundle in a caller transaction', t => {
  const db = database(t);
  db.exec("CREATE TRIGGER reject_bench BEFORE INSERT ON task_check_reports WHEN NEW.check_id = 'md-bench' " +
    "BEGIN SELECT RAISE(ABORT, 'rejected second check'); END");
  db.exec('BEGIN');
  const before = recordTaskCheckReports(db, {...context, bundle: parse(coverage)});
  assert.throws(() => recordTaskCheckReports(db, {...context, bundle: parse(envelope)}), /rejected second check/);
  assert.deepEqual(listTaskCheckReports(db, {conversationId: context.conversationId}), before);
  db.exec('ROLLBACK');
  assert.deepEqual(listTaskCheckReports(db, {conversationId: context.conversationId}), []);
});
