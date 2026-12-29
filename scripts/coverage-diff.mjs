// Compare native Node LCOV records with the new side of the working tree diff.
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';

const windowsPath = /^(?:[a-z]:|\/\/)/i;

export function canonicalRepo(dir) {
  // Synthetic Windows LCOV fixtures can be parsed on POSIX too.
  if (path === path.posix && windowsPath.test(dir.replaceAll('\\', '/'))) return path.win32.resolve(dir);
  const resolved = path.resolve(dir);
  return fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved;
}

export function parseOptions(args, options) {
  const {values} = parseArgs({args, options: {
    repo: {type: 'string', default: process.cwd()},
    base: {type: 'string', default: 'HEAD'},
    test: {type: 'string', multiple: true},
    tests: {type: 'string', multiple: true},
    json: {type: 'boolean'},
    ...options,
  }});
  const tests = [...(values.test ?? []), ...(values.tests ?? []).flatMap(csv => csv.split(','))]
    .map(file => file.trim());
  if (tests.some(file => !file || file.startsWith('-')) || !values.base || !values.repo) {
    throw new Error('Invalid arguments');
  }
  return {...values, tests, repoDir: canonicalRepo(values.repo)};
}

export function withTempDir(run) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'cohavero-check-'));
  try {
    return run(dir);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 3});
  }
}

export function childEnv() {
  const env = {...process.env, TSX_DISABLE_CACHE: '1'};
  // Nested tests must emit their own reporter output and never own the parent report.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  delete env.COHAVERO_REPORT_PATH;
  return env;
}

// Diffs and LCOV streams can exceed spawnSync's pipe buffer. Keep them private.
export function capture(command, args, cwd, encoding = 'utf8') {
  return withTempDir(dir => {
    const file = path.join(dir, 'stdout');
    const fd = fs.openSync(file, 'wx', 0o600);
    let result;
    try {
      result = spawnSync(command, args, {
        cwd, windowsHide: true, env: childEnv(), stdio: ['ignore', fd, 'ignore'],
      });
    } finally {
      fs.closeSync(fd);
    }
    return {exitCode: result.status, stdout: fs.readFileSync(file, encoding)};
  });
}

function git(cwd, ...args) {
  const {exitCode, stdout} = capture('git', args, cwd);
  if (exitCode !== 0) throw new Error('Git command failed');
  return stdout;
}

export function resolveRevisions(repoDir, base = 'HEAD') {
  function resolve(ref) {
    const sha = git(repoDir, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid revision');
    return sha;
  }
  const headSha = resolve('HEAD');
  return {headSha, baseSha: base === 'HEAD' ? headSha : resolve(base)};
}

export function testArgs(reporter, tests) {
  return ['--import', 'tsx', '--import', './scripts/test-loader.mjs', '--test',
    ...(reporter === 'lcov' ? ['--experimental-test-coverage'] : []),
    '--test-reporter=' + reporter, ...tests];
}

function isSource(file) {
  return /^(src|ui)\/.+\.tsx?$/.test(file) && !file.startsWith('ui/i18n/') &&
    !path.posix.basename(file).includes('.test.');
}

function addRange(changed, file, start, count) {
  if (!file || !count) return;
  if (!changed.has(file)) changed.set(file, new Set());
  const lines = changed.get(file);
  for (let i = 0; i < count; i++) lines.add(start + i);
}

export function parseDiff(diff) {
  const changed = new Map();
  let file;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) file = undefined;
    if (file === undefined && line.startsWith('+++ ')) {
      const raw = line.slice(4).split('\t')[0];
      const name = raw.startsWith('"') ? JSON.parse(raw) : raw;
      file = isSource(name) ? name : null;
    }
    // With zero context each new-side range contains exactly the added lines.
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) addRange(changed, file, Number(hunk[1]), Number(hunk[2] ?? 1));
  }
  return changed;
}

export function changedLines(repoDir, baseSha) {
  const diff = git(repoDir, '-c', 'core.quotePath=false', 'diff', '-M', '-U0',
    '--inter-hunk-context=0', '--no-prefix', '--no-color', '--no-ext-diff', '--no-textconv',
    baseSha, '--', 'src', 'ui');
  const changed = parseDiff(diff);
  const untracked = git(repoDir, 'ls-files', '-oz', '--exclude-standard', '--', 'src', 'ui');
  for (const file of untracked.split('\0').filter(isSource)) {
    const full = path.join(repoDir, file);
    if (!fs.lstatSync(full).isFile()) continue;
    const source = fs.readFileSync(full, 'utf8');
    const count = source ? source.split('\n').length - Number(source.endsWith('\n')) : 0;
    addRange(changed, file, 1, count);
  }
  return changed;
}

function relativeSource(raw, root) {
  const name = raw.replaceAll('\\', '/');
  const paths = windowsPath.test(root) ? path.win32 : path.posix;
  if (!name.trim() || name.includes('\0')) throw new Error('Invalid source path');
  if (paths === path.posix && windowsPath.test(name)) return null;
  const absolute = paths.resolve(root, name);
  const source = paths === path ? canonicalRepo(absolute) : absolute;
  const relative = paths.relative(root, source).replaceAll('\\', '/');
  if (!relative || relative === '..' || relative.startsWith('../') || paths.isAbsolute(relative)) return null;
  return relative;
}

function addHits(map, key, value) {
  const hits = (map.get(key) ?? 0) + (value === '-' ? 0 : Number(value));
  if (!Number.isSafeInteger(hits)) throw new Error('Invalid hit count');
  map.set(key, hits);
}

// Each file owns DA line numbers and distinct BRDA (line, block, branch) keys.
export function parseLcov(raw, repoDir = process.cwd()) {
  const root = canonicalRepo(repoDir).replaceAll('\\', '/');
  const files = new Map();
  let record;
  let hasData = false;
  for (const line of raw.split(/\r?\n/)) {
    if (record && !hasData && (line.startsWith('SF:') || line === 'end_of_record')) {
      throw new Error('Empty coverage record');
    }
    if (line.startsWith('SF:')) {
      const file = relativeSource(line.slice(3), root);
      if (file && !files.has(file)) files.set(file, {lines: new Map(), branches: new Map()});
      record = files.get(file);
      hasData = false;
    } else if (line === 'end_of_record') {
      record = undefined;
    } else if (record && line.startsWith('DA:')) {
      const match = /^DA:([1-9]\d*),(-|\d+)(?:,[^,]+)?$/.exec(line);
      if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error('Invalid line coverage');
      addHits(record.lines, Number(match[1]), match[2]);
      hasData = true;
    } else if (record && line.startsWith('BRDA:')) {
      // Node 24 with tsx can report branches without a mapped source line.
      if (/^BRDA:undefined,\d+,\d+,(-|\d+)$/.test(line)) {
        hasData = true;
        continue;
      }
      const match = /^BRDA:([1-9]\d*,\d+,\d+),(-|\d+)$/.exec(line);
      if (!match) throw new Error('Invalid branch coverage');
      addHits(record.branches, match[1], match[2]);
      hasData = true;
    } else if (record && line === 'LF:0') {
      hasData = true;
    }
  }
  if (record && !hasData) throw new Error('Empty coverage record');
  return files;
}

function percent(covered, total) {
  return total ? 100 * covered / total : null;
}

export function computeDiffCoverage(changed, files, minLinePct, hasCode = () => true) {
  let lines = 0, linesCovered = 0, branches = 0, branchesCovered = 0, missing = 0;
  for (const [file, numbers] of changed) {
    const record = files.get(file);
    if (!record) {
      if (numbers.size && hasCode(file, numbers)) missing++;
      continue;
    }
    for (const line of numbers) {
      if (!record.lines.has(line)) continue;
      lines++;
      if (record.lines.get(line) > 0) linesCovered++;
    }
    for (const [key, hits] of record.branches) {
      if (!numbers.has(Number(key.split(',')[0]))) continue;
      branches++;
      if (hits > 0) branchesCovered++;
    }
  }

  const pct = percent(linesCovered, lines);
  const metrics = [
    {name: 'diff_lines_total', value: lines},
    {name: 'diff_lines_covered', value: linesCovered},
    {name: 'diff_line_pct', value: pct, unit: '%'},
    {name: 'diff_branches_total', value: branches},
    {name: 'diff_branches_covered', value: branchesCovered},
    {name: 'diff_branch_pct', value: percent(branchesCovered, branches), unit: '%'},
    {name: 'changed_files_count', value: changed.size},
  ];
  let status = 'pass';
  if (!lines && missing) status = 'inconclusive';
  else if (lines && minLinePct !== undefined && pct < minLinePct) status = 'fail';
  else if (missing || (minLinePct === undefined && lines && pct < 100)) status = 'warn';
  let summary = lines ? `Covered ${linesCovered} of ${lines} changed lines and ${branchesCovered} of ${branches} branches.`
    : 'No changed executable lines in the coverage data.';
  if (missing) summary += ` Changed source files absent from LCOV: ${missing}.`;
  if (status === 'fail') summary += ` Minimum line coverage: ${minLinePct}%.`;
  return {status, metrics, summary};
}

function hasSourceChanges(repoDir, file, numbers) {
  const full = path.join(repoDir, file);
  if (file.endsWith('.d.ts') || !fs.lstatSync(full).isFile()) return false;
  let source = fs.readFileSync(full, 'utf8');
  // Strip mode preserves line numbers. For JSX and non-erasable syntax,
  // conservatively treat source text as potentially executable.
  try {
    source = stripTypeScriptTypes(source);
  } catch {
    // Keep the original text.
  }
  const lines = source.split(/\r?\n/);
  let inComment = false;
  for (const [index, raw] of lines.entries()) {
    let line = raw.trim();
    while (inComment || line.startsWith('/*')) {
      const end = line.indexOf('*/', inComment ? 0 : 2);
      inComment = end < 0;
      if (inComment) break;
      line = line.slice(end + 2).trimStart();
    }
    if (numbers.has(index + 1) && !inComment && line && line !== ';' && !line.startsWith('//')) return true;
  }
  return false;
}

export function makeCheck(checkId, revisions, start, result) {
  return {
    schemaVersion: 1, checkId, ...revisions, ...result,
    durationMs: Math.round(performance.now() - start), generatedAt: new Date().toISOString(),
  };
}

export function runCoverageDiff({repoDir = process.cwd(), base, tests = [], lcov, minLinePct}) {
  const start = performance.now();
  repoDir = canonicalRepo(repoDir);
  const revisions = resolveRevisions(repoDir, base);
  const error = summary => makeCheck('coverage-diff', revisions, start, {status: 'error', metrics: [], summary});
  if (!!lcov === !!tests.length) return error('Supply either test files or one LCOV file.');
  if (minLinePct !== undefined && (!Number.isFinite(minLinePct) || minLinePct < 0 || minLinePct > 100)) {
    return error('Minimum line coverage must be between 0 and 100.');
  }
  try {
    let raw;
    if (lcov) {
      raw = fs.readFileSync(path.resolve(repoDir, lcov), 'utf8');
    } else {
      const run = capture(process.execPath, testArgs('lcov', tests), repoDir);
      if (run.exitCode !== 0) return error('Coverage test run failed.');
      raw = run.stdout;
      if (!raw.trimEnd().endsWith('end_of_record')) return error('Incomplete native LCOV output.');
    }
    const files = parseLcov(raw, repoDir);
    if (!files.size) return error('No usable LCOV records.');
    const changed = changedLines(repoDir, revisions.baseSha);
    const result = computeDiffCoverage(changed, files, minLinePct,
      (file, numbers) => hasSourceChanges(repoDir, file, numbers));
    return makeCheck('coverage-diff', revisions, start, result);
  } catch {
    return error('Unable to read coverage or changed lines.');
  }
}

if (import.meta.main) {
  try {
    const options = parseOptions(process.argv.slice(2), {
      lcov: {type: 'string'}, 'checks-out': {type: 'string'}, 'min-line-pct': {type: 'string'},
    });
    const minimum = options['min-line-pct'];
    const minLinePct = minimum === undefined ? undefined : Number(minimum.trim() || NaN);
    const report = runCoverageDiff({...options, minLinePct});
    const json = JSON.stringify(report);
    if (options['checks-out']) fs.writeFileSync(options['checks-out'], json + '\n');
    console.log(options.json ? json : `${report.status}: ${report.summary}`);
    if (['fail', 'error'].includes(report.status)) process.exitCode = 1;
  } catch {
    console.error('Cannot run coverage-diff. Check arguments, revisions and output location.');
    process.exitCode = 1;
  }
}
