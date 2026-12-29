// Run independent checks to completion so one failure does not hide another.
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {registerHooks, stripTypeScriptTypes} from 'node:module';
import path from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import {
  canonicalRepo, capture, childEnv, makeCheck, parseOptions, resolveRevisions, testArgs, withTempDir,
} from './coverage-diff.mjs';

// The host schema imports TypeScript parameter properties. Scope Node's native
// transform to this import so plain "node scripts/verify-worker.mjs" works.
async function loadChecksSchema() {
  const hooks = registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      if (loaded.format !== 'module-typescript') return loaded;
      const source = stripTypeScriptTypes(loaded.source.toString(), {mode: 'transform'});
      return {format: 'module', source};
    },
  });
  try {
    return await import('../src/checks-v1.ts');
  } finally {
    hooks.deregister();
  }
}

const {readChecksV1ReportFile, parseChecksV1Payload} = await loadChecksSchema();
const accepted = new Set(['pass', 'warn', 'inconclusive']);

export function parseNodeTestSummary(stdout) {
  const counts = {pass: null, fail: null, cancelled: null, skipped: null, todo: null};
  const pattern = /(?:^|,)[ \t]*(?:\u2139|#)?[ \t]*(pass|fail|cancelled|skipped|todo)\s+(\d+)[ \t]*(?=,|\r?$)/gm;
  for (const [, name, raw] of stripVTControlCharacters(stdout).matchAll(pattern)) {
    const count = Number(raw);
    counts[name] = Number.isSafeInteger(count) ? count : null;
  }
  return counts;
}

export function testResult(stdout, exitCode) {
  const counts = parseNodeTestSummary(stdout);
  const metrics = Object.entries(counts).map(([name, value]) => ({name, value}));
  const complete = metrics.every(m => m.value !== null);
  const passed = complete && exitCode === 0 && counts.pass > 0 && counts.fail === 0 &&
    counts.skipped === 0 && counts.todo === 0 && counts.cancelled === 0;
  let summary = complete
    ? metrics.map(({name, value}) => name + ' ' + value).join(', ')
    : 'Test summary missing or incomplete.';
  if (exitCode !== 0) summary += ' Test process failed.';
  return {status: passed ? 'pass' : 'fail', summary, metrics};
}

function nodeExitCode(args, cwd) {
  return spawnSync(process.execPath, args, {
    cwd, windowsHide: true, env: childEnv(), stdio: 'ignore',
  }).status;
}

function commandResult(checkId, args, cwd) {
  const code = nodeExitCode(args, cwd);
  const status = code === 0 ? 'pass' : code === null ? 'error' : 'fail';
  return {
    status,
    metrics: [{name: 'exit_code', value: code}],
    summary: code === null ? `${checkId} could not complete.` : `${checkId} exited with code ${code}.`,
  };
}

function expectedRevision({baseSha, headSha}) {
  return {expectedBaseSha: baseSha, expectedHeadSha: headSha};
}

function structuredCheck(checkId, args, cwd, revisions) {
  return withTempDir(dir => {
    const file = path.join(dir, 'check.json');
    const exitCode = nodeExitCode([...args, '--checks-out', file], cwd);
    const parsed = readChecksV1ReportFile(file, expectedRevision(revisions));
    const check = parsed?.checks[0];
    if (!parsed?.revisionVerified || parsed.checks.length !== 1 || check.checkId !== checkId ||
        check.baseSha !== revisions.baseSha || check.status === 'skipped' ||
        (exitCode !== 0 && accepted.has(check.status))) {
      throw new Error('Invalid child check');
    }
    // Only the validated report is eligible for merging. Never copy logs or
    // file references, even if a child process failed with useful diagnostics.
    delete check.artifactRefs;
    if (/[\\/]/.test(check.summary)) check.summary = `${checkId} reported ${check.status}.`;
    if (check.metrics.some(metric => /[\\/]/.test(metric.name) || /[\\/]/.test(metric.unit ?? ''))) {
      throw new Error('Unsafe metric');
    }
    return check;
  });
}

function writeReport(file, json) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, json + '\n', {flag: 'wx', mode: 0o600});
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, {force: true});
  }
}

export function runVerifyWorker({
  repoDir = process.cwd(), base = 'HEAD', tests = [], withBuild = false, coverage = false,
  skipHealth = false, skipHelpers = false, reportPath = process.env.COHAVERO_REPORT_PATH,
} = {}) {
  repoDir = canonicalRepo(repoDir);
  const revisions = resolveRevisions(repoDir, base);
  const checks = [];

  function step(checkId, run) {
    const start = performance.now();
    let check;
    try {
      const result = run();
      check = result.schemaVersion === 1 ? result : makeCheck(checkId, revisions, start, result);
    } catch {
      check = makeCheck(checkId, revisions, start, {
        status: 'error', metrics: [], summary: `${checkId} could not complete or returned an invalid report.`,
      });
    }
    checks.push(check);
    return check;
  }

  const command = (id, ...args) => step(id, () => commandResult(id, args, repoDir));
  command('typecheck', './node_modules/typescript/bin/tsc', '--noEmit');
  if (!skipHelpers && fs.existsSync(path.join(repoDir, 'scripts/gen-helpers-index.mjs'))) {
    command('helpers-index', './scripts/gen-helpers-index.mjs', '--check', '--check-budget');
  }
  if (!skipHealth && fs.existsSync(path.join(repoDir, 'scripts/code-health.mjs'))) {
    const args = ['./scripts/code-health.mjs', '--diff', base, '--strict'];
    if (fs.existsSync(path.join(repoDir, 'quality/code-health-baseline.json'))) args.push('--require-surfaces');
    step('code-health', () => structuredCheck('code-health', args, repoDir, revisions));
  }
  command('public-hygiene', './scripts/check-public-hygiene.mjs', '--working-tree', '--check-dashes',
    '--allow-ignored-link', 'node_modules');
  if (tests.length) {
    const result = step('tests', () => {
      const {stdout, exitCode} = capture(process.execPath, testArgs('spec', tests), repoDir);
      return testResult(stdout, exitCode);
    });
    if (coverage && result.status === 'pass') {
      step('coverage-diff', () => structuredCheck('coverage-diff', [
        './scripts/coverage-diff.mjs', '--base', revisions.baseSha,
        ...tests.flatMap(file => ['--test', file]),
      ], repoDir, revisions));
    }
  }
  if (withBuild) {
    step('web-build', () => withTempDir(dir => commandResult('web-build', [
      './node_modules/vite/bin/vite.js', 'build', '--configLoader', 'native', '--outDir', dir,
    ], repoDir)));
  }

  const report = {schemaVersion: 1, checks};
  const json = JSON.stringify(report);
  const parsed = parseChecksV1Payload(json, expectedRevision(revisions));
  if (!parsed.revisionVerified) throw new Error('Invalid verification report');
  if (reportPath) writeReport(reportPath, json);
  return report;
}

if (import.meta.main) {
  try {
    const options = parseOptions(process.argv.slice(2), {
      'with-build': {type: 'boolean'}, coverage: {type: 'boolean'},
      'skip-health': {type: 'boolean'}, 'skip-helpers': {type: 'boolean'}, report: {type: 'string'},
    });
    const report = runVerifyWorker({
      ...options, withBuild: options['with-build'], skipHealth: options['skip-health'],
      skipHelpers: options['skip-helpers'], reportPath: options.report,
    });
    if (options.json) console.log(JSON.stringify(report));
    else for (const check of report.checks) console.log(`${check.checkId} ${check.status}: ${check.summary}`);
    if (!report.checks.every(check => accepted.has(check.status))) process.exitCode = 1;
  } catch {
    console.error('Cannot run verify-worker. Check arguments, revisions and report location.');
    process.exitCode = 1;
  }
}
