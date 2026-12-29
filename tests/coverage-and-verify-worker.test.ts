import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {parseChecksV1Payload, readChecksV1ReportFile, type CheckReportV1} from '../src/checks-v1.ts';
// @ts-expect-error Standalone ESM scripts have no TypeScript declarations.
import {changedLines, computeDiffCoverage, parseDiff, parseLcov, parseOptions} from '../scripts/coverage-diff.mjs';
// @ts-expect-error Standalone ESM scripts have no TypeScript declarations.
import {parseNodeTestSummary, runVerifyWorker, testResult} from '../scripts/verify-worker.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const coverage = 'scripts/coverage-diff.mjs';
const verify = 'scripts/verify-worker.mjs';
const focused = 'tests/checks-v1.test.ts';

function inTempDir(run: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-test-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  }
}

function write(dir: string, name: string, content: string) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
  return file;
}

function execute(dir: string, cwd: string, command: string, args: string[], report?: string, temp?: string) {
  const file = path.join(dir, 'command-output');
  const fd = fs.openSync(file, 'w');
  const env: NodeJS.ProcessEnv = {...process.env, TSX_DISABLE_CACHE: '1'};
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  delete env.COHAVERO_REPORT_PATH;
  if (report) env.COHAVERO_REPORT_PATH = report;
  if (temp) Object.assign(env, {TEMP: temp, TMP: temp, TMPDIR: temp});
  try {
    const child = spawnSync(command, args, {cwd, env, windowsHide: true, stdio: ['ignore', fd, 'ignore']});
    assert.ifError(child.error);
    return {code: child.status, stdout: fs.readFileSync(file, 'utf8').trim()};
  } finally {
    fs.closeSync(fd);
  }
}

function git(dir: string, cwd: string, ...args: string[]) {
  const result = execute(dir, cwd, 'git', args);
  assert.equal(result.code, 0);
  return result.stdout;
}

function fixture(dir: string) {
  const cwd = path.join(dir, 'fixture');
  write(cwd, 'src/base.ts', 'export const a = 1;\nexport const b = 2;\n');
  git(dir, cwd, 'init', '--quiet');
  git(dir, cwd, 'add', 'src');
  git(dir, cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--quiet', '--no-gpg-sign', '-m', 'Initial source');
  return cwd;
}

function expected(dir: string, cwd: string = repo, base = 'HEAD') {
  return {
    expectedHeadSha: git(dir, cwd, 'rev-parse', 'HEAD'),
    expectedBaseSha: git(dir, cwd, 'rev-parse', base),
  };
}

function checkJson(raw: string, revision: ReturnType<typeof expected>) {
  const parsed = parseChecksV1Payload(raw, revision);
  assert.equal(parsed.schemaError, null);
  assert.equal(parsed.revisionVerified, true);
  for (const check of parsed.checks) {
    assert.equal(check.baseSha, revision.expectedBaseSha);
    assert.equal(check.headSha, revision.expectedHeadSha);
    assert.ok(check.generatedAt);
    assert.doesNotMatch(check.summary, /[\\/]/);
  }
  return parsed.checks;
}

function values(check: Pick<CheckReportV1, 'metrics'>) {
  return Object.fromEntries(check.metrics.map(m => [m.name, m.value]));
}

test('strict TypeScript flags are enabled', () => {
  const config = JSON.parse(fs.readFileSync(path.join(repo, 'tsconfig.json'), 'utf8'));
  assert.equal(config.compilerOptions.noFallthroughCasesInSwitch, true);
  assert.equal(config.compilerOptions.noImplicitOverride, true);
});

test('both CLIs collect repeated test paths and CSV entries without accepting test runner flags', () => {
  const options = parseOptions(['--test', 'one.ts', '--test', 'two.ts', '--tests', 'three.ts, four.ts'], {});
  assert.deepEqual(options.tests, ['one.ts', 'two.ts', 'three.ts', 'four.ts']);
  assert.equal(options.base, 'HEAD');
  assert.throws(() => parseOptions(['--tests', 'one.ts, --help'], {}));
  assert.throws(() => parseOptions(['--test', ''], {}));
});

test('LCOV merges slash styles, repeated hits and branches while excluding outside paths', () => {
  const absolute = path.join(repo, 'src', 'example.ts');
  const records = parseLcov([
    'TN:', 'SF:' + absolute.replaceAll('/', '\\'), 'DA:2,2', 'DA:3,0',
    'BRDA:2,1,0,-', 'BRDA:2,1,1,0', 'end_of_record',
    'SF:' + absolute.replaceAll('\\', '/'), 'DA:2,3,checksum', 'DA:5,1', 'BRDA:2,1,0,3',
    'BRDA:5,0,0,1', 'end_of_record', 'SF:.\\src\\example.ts', 'DA:3,0', 'end_of_record',
    'SF:../outside.ts', 'DA:1,1', 'end_of_record',
    'SF:' + path.resolve(repo, '..', 'outside.ts'), 'DA:1,1', 'end_of_record',
  ].join('\r\n'), repo);
  assert.deepEqual([...records.keys()], ['src/example.ts']);
  const record = records.get('src/example.ts');
  assert.equal(record.lines.get(2), 5);
  assert.equal(record.branches.get('2,1,0'), 3);

  const changed = new Map([['src/example.ts', new Set([1, 2, 3])]]);
  const advisory = computeDiffCoverage(changed, records);
  assert.equal(advisory.status, 'warn');
  assert.deepEqual(values(advisory), {
    diff_lines_total: 2, diff_lines_covered: 1, diff_line_pct: 50,
    diff_branches_total: 2, diff_branches_covered: 1, diff_branch_pct: 50, changed_files_count: 1,
  });
  assert.equal(computeDiffCoverage(changed, records, 50).status, 'pass');
  assert.equal(computeDiffCoverage(changed, records, 50.01).status, 'fail');
});

test('LCOV accepts unmapped tsx branches as data and indexes only mapped branches', () => {
  const records = parseLcov([
    'SF:src/item.ts', 'BRDA:undefined,2,0,1', 'BRDA:7,2,1,3', 'end_of_record',
    'SF:src/unmapped.ts', 'BRDA:undefined,2,0,-', 'end_of_record',
  ].join('\n'));
  assert.deepEqual([...records.get('src/item.ts').branches], [['7,2,1', 3]]);
  assert.equal(records.get('src/unmapped.ts').branches.size, 0);
  for (const line of [
    'BRDA:bad,1,2,3', 'BRDA:undefined,-1,0,1', 'BRDA:undefined,2,bad,1', 'BRDA:undefined,2,0,-1',
  ]) {
    assert.throws(() => parseLcov(`SF:src/item.ts\n${line}\nend_of_record`), /Invalid branch coverage/);
  }
});

test('LCOV preserves synthetic Windows roots and ignores drive letter case', () => {
  const records = parseLcov('SF:c:/example/src/item.ts\nDA:1,1\nend_of_record\n', 'C:\\example');
  assert.deepEqual([...records.keys()], ['src/item.ts']);
});

test('linked repo and temp paths preserve LCOV matches and verified worker reports', () => {
  inTempDir(dir => {
    const cwd = fixture(dir);
    const alias = path.join(dir, 'linked-repo');
    const temp = path.join(dir, 'linked-temp');
    const scratch = path.join(dir, 'scratch');
    fs.mkdirSync(scratch);
    fs.symlinkSync(cwd, alias, 'junction');
    fs.symlinkSync(scratch, temp, 'junction');
    const physical = fs.realpathSync.native(cwd);
    assert.equal(parseOptions(['--repo', alias], {}).repoDir, physical);

    const source = 'src/base.ts';
    const surfaces = 'quality/surfaces.json';
    for (const file of [coverage, 'scripts/code-health.mjs', 'scripts/check-public-hygiene.mjs',
      'quality/code-health-baseline.json']) {
      write(cwd, file, fs.readFileSync(path.join(repo, file), 'utf8'));
    }
    write(cwd, surfaces, JSON.stringify({
      schemaVersion: 1, entries: [{axis: 'fixture', id: 'base', files: [source], testFiles: []}],
    }));
    write(cwd, 'tsconfig.json', JSON.stringify({compilerOptions: {types: []}, files: [source]}));
    write(cwd, '.gitignore', 'node_modules/\n');
    git(dir, cwd, 'add', '.');
    git(dir, cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'Verification harness');
    const revision = expected(dir, cwd);
    fs.symlinkSync(fs.realpathSync.native(path.join(repo, 'node_modules')), path.join(cwd, 'node_modules'), 'junction');
    write(cwd, source, 'export const a = 3;\nexport const b = 4;\n');
    const records = [
      'SF:' + path.join(physical, source), 'DA:1,1', 'end_of_record',
      'SF:' + path.join(alias, source), 'DA:2,1', 'end_of_record',
    ].join('\n');
    assert.deepEqual([...parseLcov(records, alias).get(source).lines], [[1, 1], [2, 1]]);
    const input = write(dir, 'changes.lcov', records);
    const result = execute(dir, repo, process.execPath, [
      coverage, '--repo', alias, '--lcov', input, '--json', '--min-line-pct', '100',
    ], undefined, temp);
    assert.equal(result.code, 0);
    const [check] = checkJson(result.stdout, revision);
    assert.equal(check.status, 'pass');
    assert.equal(values(check).diff_lines_covered, 2);
    assert.equal(values(check).diff_line_pct, 100);

    const run = () => execute(dir, repo, process.execPath, [verify, '--repo', alias, '--json'], undefined, temp);
    for (const mode of ['true', 'false']) {
      git(dir, cwd, 'config', 'core.symlinks', mode);
      const verified = run();
      const checks = checkJson(verified.stdout, revision);
      assert.deepEqual(checks.map(c => [c.checkId, c.status]), [
        ['typecheck', 'pass'], ['code-health', 'pass'], ['public-hygiene', 'pass'],
      ]);
      assert.equal(verified.code, 0);
      assert.deepEqual(fs.readdirSync(scratch), []);
    }
    fs.unlinkSync(path.join(cwd, surfaces));
    const missing = run();
    assert.equal(missing.code, 1);
    const checks = checkJson(missing.stdout, revision);
    assert.deepEqual(checks.map(c => [c.checkId, c.status]), [
      ['typecheck', 'pass'], ['code-health', 'fail'], ['public-hygiene', 'pass'],
    ]);
    assert.equal(values(checks[1]).violations, 1);
  });
});

test('zero executable changes pass and missing changed sources are inconclusive', () => {
  const files = parseLcov('SF:src/item.ts\nDA:7,0\nend_of_record\n');
  const empty = parseLcov('SF:src/types.ts\nLF:0\nLH:0\nend_of_record\n');
  assert.equal(computeDiffCoverage(new Map([['src/types.ts', new Set([1])]]), empty, 100).status, 'pass');
  for (const changed of [new Map(), new Map([['src/item.ts', new Set([2])]])]) {
    const check = computeDiffCoverage(changed, files, 100);
    assert.equal(check.status, 'pass');
    assert.equal(values(check).diff_lines_total, 0);
    assert.equal(values(check).diff_line_pct, null);
  }
  const absent = computeDiffCoverage(new Map([['src/other.ts', new Set([2])]]), files, 100);
  assert.equal(absent.status, 'inconclusive');
  assert.equal(values(absent).diff_lines_total, 0);
  assert.match(absent.summary, /absent/);
});

test('zero-context diff uses new-side ranges, ignoring deletions and header-like added text', () => {
  const diff = [
    'diff --git src/old.ts ui/new file.tsx', '--- src/old.ts', '+++ ui/new file.tsx\t',
    '@@ -4,0 +5,2 @@', '+++ src/spurious.ts', '+added', '@@ -10 +12 @@', '-old', '+changed',
    '@@ -20,4 +21,0 @@', 'diff --git src/gone.ts src/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@',
  ].join('\n');
  assert.deepEqual(parseDiff(diff), new Map([['ui/new file.tsx', new Set([5, 6, 12])]]));
});

test('git diff and untracked sources contribute only eligible lines to the CLI threshold', () => {
  inTempDir(dir => {
    const cwd = fixture(dir);
    write(cwd, 'src/base.ts', 'export const a = 1;\nexport const b = 3;\n');
    git(dir, cwd, 'add', 'src');
    git(dir, cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--quiet', '--no-gpg-sign', '-m', 'Change second line');
    const revision = expected(dir, cwd, 'HEAD^');
    assert.notEqual(revision.expectedBaseSha, revision.expectedHeadSha);
    write(cwd, 'ui/new file.tsx', 'const a = 0;\nconst b = 1;\n');
    write(cwd, 'src/sample.test.ts', 'test();');
    write(cwd, 'ui/translations.test.tsx', 'test();');
    write(cwd, 'ui/i18n/core.ts', 'i18n();');
    write(cwd, 'src/ignored.js', 'ignored();');
    assert.deepEqual(changedLines(cwd, revision.expectedBaseSha), new Map([
      ['src/base.ts', new Set([2])], ['ui/new file.tsx', new Set([1, 2])],
    ]));
    const input = write(dir, 'data.lcov', [
      'SF:src/base.ts', 'DA:1,1', 'DA:2,0', 'BRDA:1,0,0,9', 'BRDA:2,0,0,-', 'end_of_record',
      'SF:ui\\new file.tsx', 'DA:1,1', 'BRDA:1,0,0,2', 'end_of_record',
    ].join('\n'));
    const output = path.join(dir, 'check.json');
    for (const minimum of [undefined, '51', '50']) {
      const result = execute(dir, repo, process.execPath, [
        coverage, '--repo', cwd, '--base', 'HEAD^', '--lcov', input, '--json', '--checks-out', output,
        ...(minimum ? ['--min-line-pct', minimum] : []),
      ]);
      const [check] = checkJson(result.stdout, revision);
      assert.equal(fs.readFileSync(output, 'utf8').trim(), result.stdout);
      assert.equal(result.code, minimum === '51' ? 1 : 0);
      assert.equal(check.status, minimum === '51' ? 'fail' : minimum ? 'pass' : 'warn');
      assert.deepEqual(values(check), {
        diff_lines_total: 2, diff_lines_covered: 1, diff_line_pct: 50,
        diff_branches_total: 2, diff_branches_covered: 1, diff_branch_pct: 50, changed_files_count: 2,
      });
      assert.deepEqual(check.metrics.filter(m => m.name.endsWith('_pct')).map(m => m.unit), ['%', '%']);
    }
  });
});

test('coverage CLI distinguishes comments and types from unimported code', () => {
  inTempDir(dir => {
    const cwd = fixture(dir);
    const revision = expected(dir, cwd);
    const input = write(dir, 'other.lcov', 'SF:src/other.ts\nDA:1,4\nend_of_record\n');
    for (const [source, status] of [
      ['// comment\n', 'pass'],
      ['/**\n * A type.\n */\nexport interface Item {\n  value: number;\n}\n', 'pass'],
      ['export const x = 1;', 'inconclusive'],
    ]) {
      write(cwd, 'src/added.ts', source);
      const result = execute(dir, repo, process.execPath,
        [coverage, '--repo', cwd, '--lcov', input, '--min-line-pct', '100', '--json']);
      assert.equal(result.code, 0);
      const [check] = checkJson(result.stdout, revision);
      assert.equal(check.status, status);
      assert.equal(values(check).diff_lines_total, 0);
    }
  });
});

test('coverage errors are reported for missing records, malformed data and failing test commands', () => {
  inTempDir(dir => {
    const revision = expected(dir);
    for (const raw of [
      '', 'DA:1,1', 'SF:src/x.ts\nend_of_record\n', 'SF:src/x.ts\nDA:bad\n',
      'SF:src/x.ts\nDA:1,1\nBRDA:1,0,1,bad\n', null,
    ]) {
      const args = raw === null ? ['--test', 'tests/missing-file.test.ts'] :
        ['--lcov', write(dir, 'invalid.lcov', raw)];
      const result = execute(dir, repo, process.execPath, [coverage, '--json', ...args]);
      assert.equal(result.code, 1);
      const [check] = checkJson(result.stdout, revision);
      assert.equal(check.status, 'error');
      assert.equal(check.checkId, 'coverage-diff');
    }
  });
});

test('Node spec counts must be complete, positive for pass and zero for every other outcome', () => {
  const good = 'pass 5, fail 0, skipped 0, todo 0, cancelled 0';
  const spec = good.split(', ').map(line => '\u001b[36m\u2139 ' + line + '\u001b[0m').join('\r\n');
  const counts = {pass: 5, fail: 0, cancelled: 0, skipped: 0, todo: 0};
  assert.deepEqual(parseNodeTestSummary(spec), counts);
  assert.deepEqual(values(testResult(spec, 0)), counts);
  assert.equal(testResult(good, 0).status, 'pass');
  assert.equal(testResult(good, 1).status, 'fail');
  assert.equal(testResult(good, null).status, 'fail');
  for (const text of ['', 'pass 5, fail 0, skipped 1', 'pass 0', 'pass 5', good.replace('pass 5', 'pass 0')]) {
    assert.equal(testResult(text, 0).status, 'fail');
  }
  for (const name of ['fail', 'cancelled', 'skipped', 'todo']) {
    const result = testResult(good.replace(name + ' 0', name + ' 1'), 0);
    assert.equal(result.status, 'fail');
    assert.equal(values(result)[name], 1);
  }
});

test('native coverage CLI runs the real Checks v1 tests and emits a bound single report', () => {
  inTempDir(dir => {
    const output = path.join(dir, 'coverage.json');
    const result = execute(dir, repo, process.execPath,
      [coverage, '--test', focused, '--json', '--checks-out', output]);
    const [check] = checkJson(result.stdout, expected(dir));
    assert.equal(result.code, 0, check.summary);
    assert.equal(check.checkId, 'coverage-diff');
    assert.ok(['pass', 'warn', 'inconclusive'].includes(check.status));
    assert.equal(check.metrics.length, 7);
    assert.equal(fs.readFileSync(output, 'utf8').trim(), result.stdout);
  });
});

test('verify CLI writes an atomic revision-bound envelope through the worker environment', () => {
  inTempDir(dir => {
    const output = write(dir, 'report.json', 'old report');
    const result = execute(dir, repo, process.execPath, [
      verify, '--tests', focused, '--coverage', '--skip-health', '--skip-helpers', '--json',
    ], output);
    const revision = expected(dir);
    const checks = checkJson(result.stdout, revision);
    const stored = readChecksV1ReportFile(output, revision);
    assert.ok(stored);
    assert.equal(stored.schemaError, null);
    assert.equal(stored.revisionVerified, true);
    assert.deepEqual(stored.checks, checks);
    assert.deepEqual(checks.map(c => c.checkId), ['typecheck', 'public-hygiene', 'tests', 'coverage-diff']);
    assert.equal(result.code, 0, checks.map(c => c.summary).join('\n'));
    const counts = values(checks[2]);
    assert.ok(Number(counts.pass) > 0);
    assert.deepEqual(counts, {pass: counts.pass, fail: 0, cancelled: 0, skipped: 0, todo: 0});
    assert.deepEqual(fs.readdirSync(dir).sort(), ['command-output', 'report.json']);
  });
});

test('a successful Node exit with one skipped test fails verification and prevents coverage', () => {
  inTempDir(dir => {
    const file = write(dir, 'partial.test.mjs', [
      "import test from 'node:test';",
      "for (let n = 0; n < 5; n++) test('case ' + n, () => {});",
      "test('omitted case', {skip: true}, () => {});",
    ].join('\n'));
    const output = path.join(dir, 'report.json');
    const result = execute(dir, repo, process.execPath, [
      verify, '--test', file, '--coverage', '--skip-health', '--skip-helpers', '--json',
    ], output);
    assert.equal(result.code, 1);
    const checks = checkJson(fs.readFileSync(output, 'utf8'), expected(dir));
    assert.deepEqual(checks.map(c => [c.checkId, c.status]), [
      ['typecheck', 'pass'], ['public-hygiene', 'pass'], ['tests', 'fail'],
    ]);
    assert.deepEqual(values(checks[2]), {pass: 5, fail: 0, cancelled: 0, skipped: 1, todo: 0});
    assert.doesNotMatch(checks[2].summary, /process failed/);
  });
});

test('verify keeps failed steps, auto-detects optional tools and validates structured reports', () => {
  inTempDir(dir => {
    const cwd = fixture(dir);
    const revision = expected(dir, cwd);
    const output = path.join(dir, 'report.json');
    write(cwd, 'scripts/gen-helpers-index.mjs', [
      'console.log(process.cwd());',
      "if (process.argv.slice(2).join(' ') !== '--check --check-budget') process.exitCode = 1;",
    ].join('\n'));
    write(cwd, 'scripts/check-public-hygiene.mjs', 'console.error(process.cwd()); process.exitCode = 1;');
    const health = {
      schemaVersion: 1, checkId: 'code-health', headSha: revision.expectedHeadSha,
      baseSha: revision.expectedBaseSha, status: 'fail', summary: 'One finding.',
      durationMs: 20, generatedAt: new Date().toISOString(), metrics: [{name: 'findings', value: 1}],
    };
    write(cwd, 'scripts/code-health.mjs', [
      "import fs from 'node:fs';",
      "if (process.argv.slice(2, 6).join(' ') !== '--diff HEAD --strict --checks-out') process.exit(2);",
      `fs.writeFileSync(process.argv.at(-1), JSON.stringify(${JSON.stringify(health)}));`,
      'process.exitCode = 1;',
    ].join('\n'));
    const result = execute(dir, repo, process.execPath, [
      verify, '--repo', cwd, '--report', output, '--test', focused, '--coverage', '--json',
    ]);
    assert.equal(result.code, 1);
    const checks = checkJson(fs.readFileSync(output, 'utf8'), revision);
    assert.deepEqual(checks, checkJson(result.stdout, revision));
    assert.deepEqual(checks.map(c => [c.checkId, c.status]), [
      ['typecheck', 'fail'], ['helpers-index', 'pass'], ['code-health', 'fail'],
      ['public-hygiene', 'fail'], ['tests', 'fail'],
    ]);
    assert.deepEqual(checks[2], health);
    assert.ok(!result.stdout.includes(JSON.stringify(cwd).slice(1, -1)));

    write(cwd, 'scripts/check-public-hygiene.mjs', [
      'const expected = "--working-tree --check-dashes --allow-ignored-link node_modules";',
      'if (process.argv.slice(2).join(" ") !== expected) process.exitCode = 1;',
    ].join('\n'));
    write(cwd, 'scripts/code-health.mjs', [
      "import fs from 'node:fs';",
      `const check = ${JSON.stringify(health)};`,
      "check.status = 'pass'; check.summary = process.cwd();",
      'fs.writeFileSync(process.argv.at(-1), JSON.stringify(check));',
    ].join('\n'));
    const report = runVerifyWorker({repoDir: cwd, reportPath: output, skipHelpers: true});
    const sanitized = checkJson(JSON.stringify(report), revision);
    assert.deepEqual(sanitized.map(c => c.checkId), ['typecheck', 'code-health', 'public-hygiene']);
    assert.equal(sanitized[2].status, 'pass');
    assert.ok(!report.checks[1].summary.includes(cwd));
    assert.equal(fs.readFileSync(output, 'utf8').trim(), JSON.stringify(report));
  });
});
