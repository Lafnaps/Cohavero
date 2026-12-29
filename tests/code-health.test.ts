import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {isSafeCheckText, parseChecksV1Payload} from '../src/checks-v1.ts';
// @ts-expect-error Standalone ESM script without a declaration file.
import {addedLineNumbers, runCodeHealth, runtimeCycles} from '../scripts/code-health.mjs';

const repoDir = path.resolve(import.meta.dirname, '..');
const script = path.join(repoDir, 'scripts/code-health.mjs');
const baselinePath = 'quality/code-health-baseline.json';
const baseline = JSON.parse(fs.readFileSync(path.join(repoDir, baselinePath), 'utf8'));
const fixtureBaseline = {...baseline, knownRuntimeCycles: []};
type Files = Record<string, string>;
type Result = {exitCode: number; violations: {rule: string}[]};

function expectRules(report: Result, ...rules: string[]) {
  assert.deepEqual(report.violations.map(item => item.rule).sort(), rules.sort());
  assert.equal(report.exitCode, rules.length ? 1 : 0);
}

function fixture(temp: string, initial: Files) {
  const root = path.join(temp, 'repo');
  const write = (file: string, contents: string) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, contents);
  };
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
  ], {cwd: root, stdio: 'ignore', windowsHide: true});
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'Fixture');
  };
  // Capture stdout outside the repository so the command cannot discover its own output.
  function capture(program: string, args: string[]) {
    const output = path.join(temp, 'stdout');
    const fd = fs.openSync(output, 'w');
    try {
      const result = spawnSync(program, args, {cwd: temp, stdio: ['ignore', fd, 'ignore'], windowsHide: true});
      if (result.error) throw result.error;
      return {status: result.status, stdout: fs.readFileSync(output, 'utf8')};
    } finally {
      fs.closeSync(fd);
    }
  }
  const cli = (...args: string[]) => capture(process.execPath, [script, '--repo', root, ...args]);
  const head = () => {
    const result = capture('git', ['-C', root, 'rev-parse', 'HEAD']);
    assert.equal(result.status, 0);
    return result.stdout.trim();
  };
  const full = (extra = {}) => runCodeHealth({repoDir: root, mode: 'full', strict: true, ...extra});
  const diff = (extra = {}) => runCodeHealth({repoDir: root, mode: 'diff', base: 'HEAD', strict: true, ...extra});
  const remove = (file: string) => fs.unlinkSync(path.join(root, file));
  write(baselinePath, JSON.stringify(fixtureBaseline));
  for (const [file, contents] of Object.entries(initial)) write(file, contents);
  git('init', '-q');
  commit();
  return {root, temp, write, remove, git, commit, head, cli, full, diff, capture};
}

async function withRepo(files: Files, run: (repo: ReturnType<typeof fixture>) => Promise<void>) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'code-health-test-'));
  try {
    await run(fixture(temp, files));
  } finally {
    fs.rmSync(temp, {recursive: true, force: true, maxRetries: 3});
  }
}

test('repository runtime components and UI targets exactly match the checked-in baseline', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['check:health'], 'node scripts/code-health.mjs --full --strict --require-surfaces');
  const report = await runCodeHealth({repoDir, mode: 'full', strict: true, skipRegistrySync: true});
  expectRules(report);
  assert.equal(report.registrySync, 'skipped');
  assert.deepEqual(report.runtimeCycles, baseline.knownRuntimeCycles);
  assert.deepEqual(report.uiRuntimeSrcImports, baseline.uiRuntimeSrcAllowlist);
  assert.deepEqual(report.resolvedBaselineCycles, []);
  assert.equal(report.check.baseSha, null);
  assert.equal(report.check.status, 'pass');
  assert.ok(report.cloneAdvisories.length <= 10);
});

test('strict diff runs through a linked repository and omits only ignored dependency links', async () => {
  await withRepo({'.gitignore': 'node_modules/\n'}, async ({root, temp, capture, git, write, diff}) => {
    const alias = path.join(temp, 'tools');
    const deps = path.join(temp, 'deps');
    fs.symlinkSync(repoDir, alias, 'junction');
    fs.mkdirSync(deps);
    fs.writeFileSync(path.join(deps, 'entry.js'), 'export {};');
    fs.symlinkSync(deps, path.join(root, 'node_modules'), 'junction');
    for (const mode of ['true', 'false']) {
      git('config', 'core.symlinks', mode);
      const result = capture(process.execPath, [
        path.join(alias, 'scripts/code-health.mjs'), '--repo', root, '--diff', 'HEAD', '--strict', '--json',
      ]);
      assert.equal(result.status, 0);
      const report = JSON.parse(result.stdout);
      expectRules(report);
      assert.deepEqual(report.changedFiles, []);
      write('.gitignore', '!node_modules\n!node_modules/\n');
      const visible = await diff();
      assert.ok(visible.changedFiles.some((file: string) => /^node_modules(?:\/|$)/.test(file)));
      write('.gitignore', 'node_modules/\n');
    }
    write('src/changed.ts', 'export {};');
    assert.deepEqual((await diff()).changedFiles, ['src/changed.ts']);
  });
});

test('Checks v1 is safe, bound to both commits and independent of diagnostic text', async () => {
  await withRepo({'src/data.ts': 'export const value = 0;\n'}, async ({cli, write, head, commit, temp, root}) => {
    const expectedBaseSha = head();
    write('src/data.ts', 'export const value = 0;\nexport const other = value as any;\n');
    commit();
    const expectedHeadSha = head();
    const out = path.join(temp, 'checks.json');
    const args = ['--diff', 'HEAD~1', '--baseline', baselinePath, '--json', '--checks-out', out];
    const {status, stdout} = cli(...args, '--strict');
    assert.equal(status, 1);
    const report = JSON.parse(stdout);
    expectRules(report, 'no-new-any');
    assert.deepEqual(report.changedFiles, ['src/data.ts']);
    const raw = fs.readFileSync(out, 'utf8');
    const parsed = parseChecksV1Payload(raw, {expectedBaseSha, expectedHeadSha});
    assert.equal(parsed.schemaError, null);
    assert.equal(parsed.revisionVerified, true);
    assert.deepEqual(parsed.checks, [report.check]);
    const [check] = parsed.checks;
    assert.equal(check.checkId, 'code-health');
    assert.equal(check.status, 'fail');
    assert.equal(check.baseSha, expectedBaseSha);
    assert.equal(check.headSha, expectedHeadSha);
    assert.ok(check.metrics.length);
    assert.ok(check.generatedAt);
    for (const text of [check.summary, ...check.metrics.map(metric => metric.name)]) {
      assert.ok(isSafeCheckText(text));
      assert.doesNotMatch(text, /[\\/:]/);
    }
    assert.ok(!raw.includes(root) && !raw.includes('data.ts'));
    assert.equal(cli(...args).status, 0);
    const clean = cli('--json', '--checks-out', out, '--strict');
    assert.equal(clean.status, 0);
    assert.equal(JSON.parse(clean.stdout).mode, 'full');
    const passing = parseChecksV1Payload(fs.readFileSync(out), {expectedHeadSha});
    assert.equal(passing.schemaError, null);
    assert.equal(passing.revisionVerified, true);
    assert.equal(passing.checks[0].status, 'pass');
    assert.equal(passing.checks[0].baseSha, null);
    assert.equal(cli('--diff', 'missing-revision').status, 1);
    assert.equal(cli('--diff', 'HEAD:src/data.ts').status, 1);
  });
});

test('guarded ceilings use physical lines, including a final line without a newline', async () => {
  const file = 'src/manager.ts';
  const lines = '// line\r\n'.repeat(850);
  await withRepo({[file]: lines}, async ({full, diff, write, commit}) => {
    expectRules(await full());
    write(file, lines + 'export {};');
    const result = await diff();
    expectRules(result, 'guarded-loc');
    assert.equal(result.violations[0].afterLoc, 851);
    expectRules(await full(), 'guarded-loc');
    commit();
    write('src/other.ts', 'export {};\n');
    expectRules(await diff());
  });
});

test('growth uses the old path for renames and enforces the inclusive prod and test thresholds', async () => {
  const prod = 'src/large file.ts';
  const renamed = 'src/other name.ts';
  const rows = (n: number) => '// one more line\n'.repeat(n);
  await withRepo({
    [prod]: rows(900), 'tests/big.test.ts': rows(1500), 'ui/small.ts': rows(899),
    'ui/i18n/data.ts': rows(1200), 'scripts/build.mjs': rows(1200),
  }, async ({diff, write, git}) => {
    write(prod, rows(950));
    write('ui/small.ts', rows(1200));
    write('ui/i18n/data.ts', rows(1500));
    write('tests/big.test.ts', rows(1650));
    const pass = await diff();
    expectRules(pass);
    assert.deepEqual(pass.sizeAdvisories, [
      {file: 'tests/big.test.ts', loc: 1650, level: 'warn'},
      {file: 'ui/small.ts', loc: 1200, level: 'high'},
      {file: prod, loc: 950, level: 'warn'},
    ]);
    git('mv', prod, renamed);
    write(renamed, rows(1051));
    write('tests/big.test.ts', rows(1651));
    write('scripts/build.mjs', rows(1351));
    const failure = await diff();
    expectRules(failure, 'diff-growth', 'diff-growth', 'diff-growth');
    assert.ok(failure.changedFiles.includes(prod) && failure.changedFiles.includes(renamed));
    assert.deepEqual(failure.violations.map(({file, beforeLoc, growth}: {
      file: string; beforeLoc: number; growth: number;
    }) => [file, beforeLoc, growth]), [
      ['scripts/build.mjs', 1200, 151], [renamed, 900, 151], ['tests/big.test.ts', 1500, 151],
    ]);
  });
});

test('Tarjan separates linked components and excludes self loops', () => {
  assert.deepEqual(runtimeCycles(new Map([
    ['z', ['a', 'b']], ['a', ['z']], ['b', ['c']], ['c', ['b']], ['d', ['d']],
  ])), [['a', 'z'], ['b', 'c']]);
});

test('runtime graph handles multiline specifiers, comments, re-exports, .js and directory indexes', async () => {
  const a = 'src/a.ts', b = 'src/b/index.tsx';
  await withRepo({
    [a]: [
      'const url = "https://example.invalid/path"; /* import "./b"; */',
      'const text = "export * from \'./b\'";',
      '// import "./b";',
      'import type { Foo } from "./b";',
      'export type { Bar } from "./b";',
      'import { type X, /* ordinary, */ type Y as Z, } from "./b";',
      'export { type Foo, type Bar } from "./b";',
      'void import("./b");',
    ].join('\n'),
    [b]: 'export * from "../a.js";',
    'src/a.test.tsx': 'import "../ui/bad";',
    'ui/bad.tsx': 'export {};',
    'scripts/build.ts': 'import "./other";',
    'scripts/other.ts': 'import "./build";',
  }, async ({full, diff, write}) => {
    expectRules(await full());
    write(a, 'import /* a */ {\n type Foo, // type Bar\n value,\n} from "./b";');
    const report = await diff();
    expectRules(report, 'newRuntimeCycle');
    assert.deepEqual(report.newRuntimeCycles, [[a, b]]);
    write(baselinePath, JSON.stringify({...fixtureBaseline, knownRuntimeCycles: [[b, a]]}));
    write(a, 'import "./b/index.js";');
    expectRules(await full());
    write(a, 'export type * from "./b";');
    const resolved = await diff();
    expectRules(resolved);
    assert.deepEqual(resolved.resolvedBaselineCycles, [[a, b]]);
  });
});

test('src never depends on UI and UI runtime imports need an exact allowlist match', async () => {
  await withRepo({
    'src/service.ts': 'export const x = 1;',
    'src/effort.ts': 'export const y = 2;',
    'ui/view/index.ts': 'export type X = string;',
  }, async ({full, write}) => {
    write('src/service.ts', 'export {x} from "../ui/view";');
    expectRules(await full(), 'src-to-ui');
    write('src/service.ts', 'export const x = 1;');
    write('ui/screen.tsx', 'import type {X} from "../src/service"; export {type X} from "../src/service.ts";');
    expectRules(await full());
    write('ui/screen.tsx', 'import {y, type Y} from "../src/effort.js";');
    expectRules(await full());
    write('ui/screen.tsx', 'export * as api from "../src/service";');
    expectRules(await full(), 'ui-to-src');
  });
});

test('dynamic imports enforce both runtime boundaries without introducing static cycles', async () => {
  await withRepo({
    'src/service.ts': 'export const value = 1;',
    'ui/view.ts': 'type Value = import("../src/service").Value;\ntype API = typeof import("../src/service");',
  }, async ({full, diff, write}) => {
    expectRules(await full());
    write('ui/view.ts', 'void import("../src/service");');
    write('src/service.ts', 'void import("../ui/view");');
    const report = await diff();
    expectRules(report, 'ui-to-src', 'src-to-ui');
    assert.deepEqual(report.runtimeCycles, []);
    assert.deepEqual(report.uiRuntimeSrcImports, ['src/service.ts']);
    write('ui/view.ts', 'import /* lazy */ ("../src/service.js").then(use);');
    expectRules(await full(), 'ui-to-src', 'src-to-ui');
    write('ui/view.ts', 'void import("../src/effort.ts");');
    expectRules(await full(), 'src-to-ui');
  });
});

test('patch parsing keeps new-side offsets even when added text resembles a file header', () => {
  const patch = [
    'diff --git a b', '--- a', '+++ b', '@@ -3 +3,2 @@', '-old', '+++ misleading', '+next',
    ' context', '+added', '@@ -8,0 +11 @@', '+last', '\\ No newline at end of file',
    'diff --git c c', '--- c', '+++ "tab\\tfile.ts"', '@@ -0,0 +1 @@', '+line',
  ].join('\n');
  assert.deepEqual(addedLineNumbers(patch), new Map([
    ['b', new Set([3, 4, 6, 11])], ['tab\tfile.ts', new Set([1])],
  ]));
});

test('each new red line independently blocks strict mode, including untracked files', async () => {
  const samples = [
    ['src/value.ts', 'const result = input as any;', 'no-new-any'],
    ['ui/value.tsx', 'function f(input: any) {}', 'no-new-any'],
    ['src/value.ts', 'type Value = Record<string, any>;', 'no-new-any'],
    ['src/value.ts', 'type Value = Promise<any>;', 'no-new-any'],
    ['src/value.ts', 'type Value = string | any;', 'no-new-any'],
    ['src/value.ts', 'type Value = object & any;', 'no-new-any'],
    ['ui/preferences.ts', 'window.localStorage.getItem("value");', 'no-direct-localstorage'],
    ['ui/browser-storage.ts', 'window.localStorage.getItem("key");', 'no-direct-localstorage'],
    ['src/exec.ts', 'execSync("command");', 'no-exec-sync'],
    ['src/template.ts', 'const result = `input ${format({value: execSync("command")})}`;', 'no-exec-sync'],
    ['src/process.ts', 'spawn("command");', 'no-raw-spawn'],
    ['src/process.ts', 'spawnSync("command");', 'no-raw-spawn'],
    ['ui/icon.tsx', 'const up = "\u2303";', 'no-raw-chevron-glyphs'],
    ['ui/icon.css', 'div::after { content: "\u2304" }', 'no-raw-chevron-glyphs'],
    ['tests/task.test.ts', 't.skip("reason");', 'no-new-test-skip'],
    ['ui/task.test.tsx', 'describe.skip("group", () => {});', 'no-new-test-skip'],
    ['tests/task.ts', 'test("case", {skip: true}, run);', 'no-new-test-skip'],
    ['tests/task.ts', 'test("case", {skip: "reason"}, run);', 'no-new-test-skip'],
    ['tests/task.ts', 'test.todo("case");', 'no-new-test-skip'],
    ['tests/task.ts', 'test("case", {todo: true}, run);', 'no-new-test-skip'],
    ['tests/task.ts', 'test("case", {todo: "reason"}, run);', 'no-new-test-skip'],
  ];
  await withRepo({}, async ({diff, write, remove, full}) => {
    for (const [file, text, rule] of samples) {
      write(file, text);
      const report = await diff();
      expectRules(report, rule);
      assert.deepEqual(report.violations[0], {rule, file, line: 1});
      if (rule === 'no-exec-sync' || rule === 'no-raw-chevron-glyphs') expectRules(await full(), rule);
      remove(file);
    }
  });
});

test('regex literals after return, arrows and statement boundaries cannot hide later violations', async () => {
  const expressions = [
    'function check(s: string) { return /[/*]/.test(s); }',
    'const check = (s: string) => /\x60/.test(s);',
    'doWork(); /[/*]/.test(s);',
    'if (ok) { /[/*]/.test(s); }',
    'if (ok) {} /[/*]/.test(s);',
  ];
  await withRepo({}, async ({write, diff}) => {
    for (const [i, expression] of expressions.entries()) {
      write('ui/check' + i + '.ts', expression + '\nlocalStorage.clear();');
    }
    const report = await diff();
    assert.deepEqual(report.violations, expressions.map((_, i) => ({
      file: 'ui/check' + i + '.ts', rule: 'no-direct-localstorage', line: 2,
    })));
    assert.equal(report.exitCode, 1);
  });
});

test('only added code counts, including staged and unstaged hunks in the same file', async () => {
  const file = 'src/existing file.ts';
  const original = 'const existing = input as any;\nconst untouched = 2;\n';
  await withRepo({[file]: original}, async ({diff, write, git}) => {
    write(file, original + '/*\nspawn("ignored");\n*/\n// execSync("ignored");\n');
    write('src/codex.ts', 'spawn("allowed");');
    write('src/template.ts', 'const text = `spawn() ${`nested ${input}`} execSync()`;');
    write('ui/local-store.ts', 'window.localStorage.getItem("key");');
    write('ui/example.tsx', 'const url = "https://example.invalid/localStorage"; const text = "as any";');
    write('tests/example.test.ts', 'const snippet = "test.skip()"; // t.skip()');
    expectRules(await diff());
    write(file, 'spawn("new");\n' + original);
    git('add', file);
    write(file, 'spawn("new");\n' + original + 'const next = input as any;\n');
    const report = await diff();
    expectRules(report, 'no-raw-spawn', 'no-new-any');
    assert.deepEqual(report.violations, [
      {file, rule: 'no-raw-spawn', line: 1}, {file, rule: 'no-new-any', line: 4},
    ]);
  });
});

test('surface witnesses are verbatim and a diff lists only neighbors on the same axis', async () => {
  const testFile = 'tests/group.test.ts';
  const proof = {testFile, match: 'covers alpha'};
  const alpha = {
    axis: 'engine', id: 'alpha', files: ['src/a.ts'], testFiles: [testFile],
    policies: {delivery: 'required'}, witnesses: {delivery: proof},
  };
  const beta = {axis: 'engine', id: 'beta', files: ['src/b.ts'], testFiles: [], policies: {}};
  const gamma = {...beta, axis: 'storage', id: 'gamma'};
  const manifest = (entry: object) => JSON.stringify({schemaVersion: 1, entries: [entry, beta, gamma]});
  const surfaces = 'quality/matrix.json';
  await withRepo({
    'src/a.ts': 'export {};', 'src/b.ts': 'export {};', [testFile]: 'test("covers alpha", run);',
    [surfaces]: manifest(alpha),
  }, async ({cli, full, write, remove, diff}) => {
    expectRules(await full({requireSurfaces: true}), 'surface-manifest');
    expectRules(await full({surfaces: 'missing.json'}), 'surface-manifest');
    write('src/a.ts', 'export const a = 1;');
    const result = cli('--diff', 'HEAD', '--surfaces', surfaces, '--strict', '--json');
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    expectRules(report);
    assert.deepEqual(report.surfaceAdvisories, [{axis: 'engine', entry: 'alpha', siblings: ['beta']}]);
    write(surfaces, manifest({...alpha, witnesses: {}}));
    expectRules(await diff({surfaces}), 'surface-witness');
    write(surfaces, manifest({...alpha, witnesses: {delivery: {...proof, testFile: 'src/a.ts'}}}));
    expectRules(await full({surfaces}), 'surface-witness');
    write(surfaces, manifest(alpha));
    write(testFile, 'test("covers  alpha", run);');
    expectRules(await full({surfaces}), 'surface-witness');
    write(testFile, 'test("covers alpha", run);');
    write(surfaces, manifest({...alpha, files: ['src/../src/a.ts']}));
    expectRules(await full({surfaces}), 'surface-file');
    write('quality/surfaces.json', manifest(alpha));
    remove('src/a.ts');
    expectRules(await full(), 'surface-file');
    remove(testFile);
    expectRules(await full(), 'surface-file', 'surface-file', 'surface-witness');
    write('quality/surfaces.json', '{');
    expectRules(await full(), 'surface-manifest');
    write('quality/surfaces.json', manifest({...alpha, policies: null}));
    assert.ok((await full()).violations.some((item: {rule: string}) => item.rule === 'surface-manifest'));
  });
});

test('axis groups flag changes to test files and reject links escaping the repository', async () => {
  const entry = {
    id: 'one', files: ['src/a.ts'], testFiles: ['tests/a.ts'],
    policies: [{id: 'behavior', status: 'required', witness: {testFile: 'tests/a.ts', match: 'verify()'}}],
  };
  const axis = {id: 'mode', entries: [entry, {...entry, id: 'two', testFiles: [], policies: []}]};
  const manifest = 'quality/surfaces.json';
  await withRepo({
    'src/a.ts': 'export {};', 'tests/a.ts': 'verify();', [manifest]: JSON.stringify({schemaVersion: 1, axes: [axis]}),
  }, async ({root, temp, write, full, diff}) => {
    write('tests/a.ts', 'verify();\n');
    const report = await diff();
    expectRules(report);
    assert.deepEqual(report.surfaceAdvisories, [{axis: 'mode', entry: 'one', siblings: ['two']}]);
    const outside = path.join(temp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'file.ts'), 'export {};');
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    write(manifest, JSON.stringify({schemaVersion: 1, entries: [{...entry, axis: 'mode', files: ['linked/file.ts']}]}));
    expectRules(await full(), 'surface-file');
  });
});

test('release registry sees untracked, staged and deleted scripts and fails closed on invalid exports', async () => {
  const registry = 'scripts/package_compact_release.mjs';
  const rogue = 'scripts/rogue.mjs';
  const classifier = (allowed: boolean) => [
    'export function classifyTrackedScripts(files) {',
    '  const scripts = files.filter(file => file.startsWith("scripts/"));',
    '  const listed = ' + JSON.stringify(allowed ? [registry, rogue] : [registry]) + ';',
    '  if (scripts.some(s => !listed.includes(s)) || listed.some(s => !scripts.includes(s))) throw Error();',
    '}',
  ].join('\n');
  await withRepo({[registry]: classifier(false)}, async ({diff, full, write, git, commit, remove}) => {
    expectRules(await full());
    write('src/safe.ts', 'export {};');
    assert.equal((await diff()).registrySync, 'not-applicable');
    write(rogue, 'export {};');
    expectRules(await full(), 'release-registry-sync');
    expectRules(await diff(), 'release-registry-sync');
    git('add', rogue);
    expectRules(await diff(), 'release-registry-sync');
    write(registry, classifier(true));
    expectRules(await diff());
    expectRules(await full());
    commit();
    write(registry, classifier(false));
    expectRules(await diff(), 'release-registry-sync');
    expectRules(await full(), 'release-registry-sync');
    write(registry, classifier(true));
    remove(rogue);
    expectRules(await diff(), 'release-registry-sync');
    write(registry, 'export {};');
    expectRules(await full(), 'release-registry-sync');
  });
});

test('deleting or renaming a registered runtime source outside scripts reruns the classifier', async () => {
  const resource = 'src/harness-history/schema.sql';
  const registry = 'scripts/package_compact_release.mjs';
  await withRepo({
    [resource]: 'SELECT 1;',
    [registry]: [
      'export const RELEASE_REGISTRY = {serviceRuntimeSources: ["' + resource + '"]};',
      'export function classifyTrackedScripts(files) {',
      '  if (RELEASE_REGISTRY.serviceRuntimeSources.some(file => !files.includes(file))) throw Error();',
      '}',
    ].join('\n'),
  }, async ({diff, full, remove, git}) => {
    expectRules(await full());
    remove(resource);
    expectRules(await diff(), 'release-registry-sync');
    git('restore', resource);
    git('mv', resource, 'src/renamed.sql');
    expectRules(await diff(), 'release-registry-sync');
    git('mv', 'src/renamed.sql', resource);
    remove(registry);
    expectRules(await diff(), 'release-registry-sync');
    expectRules(await full(), 'release-registry-sync');
  });
});

test('cross-file duplicates extend beyond eight lines and remain advisory and diff focused', async () => {
  const body = Array.from({length: 10}, (_, i) => 'const entry' + i + ' = computeValue(input, ' + i + ');').join('\n');
  await withRepo({'src/original.ts': body, 'ui/i18n/text.ts': body}, async ({write, diff, full, commit}) => {
    assert.deepEqual((await full()).cloneAdvisories, []);
    write('ui/new.tsx', 'import "./other";\n{\n' + body.replaceAll(' = ', '    =  ') + '\n}');
    const report = await diff();
    expectRules(report);
    assert.deepEqual(report.cloneAdvisories, [
      {file: 'ui/new.tsx', line: 3, otherFile: 'src/original.ts', otherLine: 1, lines: 10},
    ]);
    commit();
    write('src/other.ts', 'export {};');
    assert.deepEqual((await diff()).cloneAdvisories, []);
    assert.equal((await full()).cloneAdvisories[0].lines, 10);
    write('scripts/helper.ts', body);
    const scripts = await diff();
    assert.equal(scripts.cloneAdvisories.length, 2);
    assert.ok(scripts.cloneAdvisories.every((item: {file: string}) => item.file === 'scripts/helper.ts'));
  });
});
