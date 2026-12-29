import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
// @ts-expect-error The Node ESM CLI has no declaration file.
import {exportedSymbols, main as generate, readText, renderIndex, validateManifest} from '../scripts/gen-helpers-index.mjs';
// @ts-expect-error The Node ESM CLI has no declaration file.
import {directImports, fileBudget, main as context} from '../scripts/task-context.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string): string => readText(root, file);
type Cli = (args: string[], log: (message: string) => void, error: (message: string) => void) => number;

// Exercise the same argument parser and exit codes as the CLI without spawning a child.
function run(cli: Cli, args: string[], expected = 0) {
  const output: string[] = [];
  const status = cli(args, line => output.push(line), line => output.push(line));
  const text = output.join('\n');
  assert.equal(status, expected, text);
  return text;
}

test('the checked-in index matches every helper export and fits the token budget', () => {
  const summary = JSON.parse(run(generate, ['--repo', root, '--check', '--check-budget', '--json']));
  const {helpers, tokenBudget} = validateManifest(JSON.parse(read('quality/helpers.json')));
  const markdown = read('docs/HELPERS-INDEX.md');
  assert.equal(summary.ok, true);
  assert.equal(summary.helperCount, helpers.length);
  assert.ok(helpers.length >= 30 && helpers.length <= 45);
  assert.equal(tokenBudget, 3500);
  assert.equal(summary.estimatedTokens, Math.ceil(Buffer.byteLength(markdown) / 4));
  assert.ok(summary.estimatedTokens <= tokenBudget);
  assert.equal(renderIndex([...helpers].reverse()), markdown);
  for (const {file, name, symbol, use, invariant, exclude} of helpers) {
    assert.ok(exportedSymbols(read(file)).has(symbol), file + '#' + symbol);
    for (const field of [file, name, symbol, use, invariant, exclude]) assert.ok(markdown.includes(field), field);
  }
});

test('export inspection handles aliases and types without trusting comments, examples or nested declarations', () => {
  const source = [
    '/* export function example() {} */',
    'const note = "export const example = 1";',
    'const pattern = /[{/]/;',
    'const template = \x60export let example\x60;',
    'namespace Nested { export const hidden = 1 }',
    'export function first() {}',
    'export async function next() {}',
    'export class Box {}',
    'export const limit = fn(a, b), scale = 2; export let counter = 0, pending: number;',
    'export type Id = string; export interface Event {}',
    'const local = 1, original = 2;',
    'export { local, /* note */ original as alias };',
    'export type { Alias as PublicType } from "./types";',
    'export { type T, remote as exposed } from "./remote";',
    '// export class Example {}',
  ].join('\n');
  assert.deepEqual(exportedSymbols(source), new Set([
    'first', 'next', 'Box', 'limit', 'scale', 'counter', 'pending', 'Id', 'Event', 'local', 'alias', 'PublicType', 'T', 'exposed',
  ]));
});

test('generator fails closed on missing source or export, missing or stale output, budget and traversal', t => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'cohavero-nav-'));
  t.after(() => tmp.remove());
  const repo = path.join(tmp.path, 'repo');
  const args = ['--repo', repo];
  const helper = {
    name: 'Fixture', symbol: 'fixture', file: 'src/fixture.ts', layer: 'shared',
    topics: ['sample'], use: 'Test rendering', invariant: 'Stable output', exclude: 'Other exports',
  };
  const manifest = {schemaVersion: 1, tokenBudget: 3500, helpers: [helper]};
  const save = () => fs.writeFileSync(path.join(repo, 'quality/helpers.json'), JSON.stringify(manifest));
  fs.mkdirSync(path.join(repo, 'quality'), {recursive: true});
  fs.mkdirSync(path.join(repo, 'src'));
  save();
  assert.match(run(generate, [...args, '--write'], 1), /Missing file.*fixture\.ts/);
  fs.writeFileSync(path.join(repo, helper.file), 'export const fixture = 1;\n');
  assert.match(run(generate, [...args, '--check'], 1), /Missing file.*HELPERS-INDEX/);
  run(generate, [...args, '--write']);
  run(generate, [...args, '--check', '--check-budget']);
  fs.writeFileSync(path.join(repo, 'quality/surfaces.json'), JSON.stringify({schemaVersion: 1, axes: []}));
  fs.writeFileSync(path.join(repo, 'README.md'), 'Fixture\n');
  const result = JSON.parse(run(context, ['README.md', ...args, '--json']));
  assert.equal(result.files[0].file, 'README.md');
  assert.equal(result.files[0].loc, 1);
  fs.appendFileSync(path.join(repo, 'docs/HELPERS-INDEX.md'), 'drift\n');
  assert.match(run(generate, [...args, '--check'], 1), /stale/);
  manifest.tokenBudget = 1;
  save();
  assert.match(run(generate, [...args, '--check-budget'], 1), /exceeds token budget/);
  manifest.tokenBudget = 3500;
  helper.symbol = 'missing';
  save();
  assert.match(run(generate, [...args, '--write'], 1), /does not export missing/);
  helper.symbol = 'fixture';
  for (const file of ['../outside.ts', 'src/../outside.ts', 'src//fixture.ts', 'src\\fixture.ts']) {
    helper.file = file;
    save();
    assert.match(run(generate, [...args, '--write'], 1), /repo-relative/);
  }
  const outside = path.join(tmp.path, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'fixture.ts'), 'export const fixture = 1;\n');
  fs.symlinkSync(outside, path.join(repo, 'src/link'), process.platform === 'win32' ? 'junction' : 'dir');
  helper.file = 'src/link/fixture.ts';
  save();
  assert.match(run(generate, [...args, '--write'], 1), /Symlink/);
});

test('manifest schema rejects unknown keys, invalid types, empty fields and duplicate symbols', () => {
  const data = JSON.parse(read('quality/helpers.json'));
  const entry = data.helpers[0];
  for (const bad of [{extra: 1}, {schemaVersion: 2}, {tokenBudget: 0.5}, {helpers: []}, {helpers: [entry, entry]}]) {
    assert.throws(() => validateManifest({...data, ...bad}));
  }
  for (const bad of [{extra: true}, {use: ' '}, {layer: 'other'}, {topics: []}, {topics: [1]}, {symbol: 'a.b'}]) {
    assert.throws(() => validateManifest({...data, helpers: [{...entry, ...bad}]}));
  }
});

const matrix = {
  engines: {
    members: ['codex', 'claude', 'gemini'],
    policies: ['native_session_verify', 'switch_and_rotate', 'non_interactive_git_and_teardown', 'quota_or_profile_handling'],
  },
  locales: {
    members: ['en', 'ru', 'ar', 'zh-CN'],
    policies: ['core_catalog_parity', 'server_locale_parity', 'rtl_or_layout'],
  },
  ui_message_surfaces: {
    members: ['primary_chat', 'split_pane', 'native_messages', 'mobile_viewport'],
    policies: ['message_rendering', 'controls_and_collapse', 'mobile_or_rtl_geometry'],
  },
  http_and_documents: {
    members: ['manager_api', 'web_proxy', 'document_reader', 'checks_and_pitfalls'],
    policies: ['security_headers_or_origin', 'protected_paths_and_redaction', 'no_store_or_cache_contract'],
  },
  workflow_and_isolation: {
    members: ['stop_and_noreplay', 'sqlite_cas_and_busy', 'worker_pool_isolation'],
    policies: ['stop_and_unknown_guard', 'cas_or_transaction_guard', 'worktree_and_scope_guard'],
  },
};

interface Surface {
  id: string;
  files: string[];
  testFiles: string[];
  policies: Record<string, string>;
  witnesses: Record<string, {testFile: string; match: string}>;
  notes: string;
}
interface Axis {
  id: keyof typeof matrix;
  description: string;
  entries: Surface[];
}

function sameMembers(actual: string[], expected: string[]) {
  assert.deepEqual(actual.toSorted(), expected.toSorted());
}

test('N-1 matrix covers every sibling and ties each required policy to verbatim evidence', () => {
  const data: {schemaVersion: number; axes: Axis[]} = JSON.parse(read('quality/surfaces.json'));
  assert.equal(data.schemaVersion, 1);
  sameMembers(data.axes.map(a => a.id), Object.keys(matrix));
  for (const axis of data.axes) {
    assert.ok(axis.description.trim());
    const {members, policies} = matrix[axis.id];
    sameMembers(axis.entries.map(e => e.id), members);
    for (const entry of axis.entries) {
      assert.ok(entry.notes.trim() && entry.files.length && entry.testFiles.length, entry.id);
      for (const file of entry.files) {
        assert.match(file, /^(src|ui)\//);
        assert.ok(read(file).length, file);
      }
      for (const file of entry.testFiles) {
        assert.match(file, /^tests\/.+\.test\.tsx?$/);
        assert.ok(read(file).length, file);
      }
      sameMembers(Object.keys(entry.policies), policies);
      const required = policies.filter(key => entry.policies[key] === 'required');
      assert.ok(required.length, entry.id);
      sameMembers(Object.keys(entry.witnesses), required);
      for (const policy of policies) {
        assert.ok(['required', 'unsupported', 'not_applicable'].includes(entry.policies[policy]), policy);
      }
      for (const key of required) {
        const {testFile, match} = entry.witnesses[key];
        assert.ok(entry.testFiles.includes(testFile), testFile);
        assert.ok(match.trim() && read(testFile).includes(match), entry.id + '/' + key + ' in ' + testFile);
      }
    }
  }
});

test('file context separates type and runtime edges, used helpers, peer surfaces and candidate tests', () => {
  const target = 'src/switch-engine.ts';
  const data = JSON.parse(run(context, [target, '--repo', root, '--json']));
  assert.equal(data.files.length, 1);
  const [file] = data.files;
  assert.equal(file.file, target);
  assert.equal(file.loc, read(target).trimEnd().split('\n').length);
  assert.ok(file.imports.runtime.includes('src/native-session-verify.ts'));
  assert.ok(file.imports.type.includes('src/config.ts'));
  assert.ok(!file.imports.runtime.includes('src/config.ts'));
  assert.ok(file.importers.runtime.includes('src/session-rotate.ts'));
  assert.ok(file.importers.type.includes('ui/switch-engine-dialog.tsx'));
  assert.ok(data.helpers.some((h: {symbol: string}) => h.symbol === 'verifySavedNativeSessionAsync'));
  assert.ok(data.tests.includes('tests/switch-and-rotate-missing-session.test.ts'));
  const axis = data.surfaces.find((a: Axis) => a.id === 'engines');
  sameMembers(axis.entries.map((e: Surface) => e.id), matrix.engines.members);
  const gemini = axis.entries.find((e: Surface) => e.id === 'gemini');
  assert.ok(gemini.files.includes('src/gemini.ts'));
  assert.ok(gemini.witnessTests.includes('tests/gemini-quota-capacity.test.ts'));
});

test('topic and directory targets show relevant helpers, budget status and N-1 witnesses', () => {
  const text = run(context, ['security', '--repo', root]);
  assert.match(text, /src\/http-security\.ts#checkWebRequestSecurity/);
  assert.match(text, /N-1 checklist for http_and_documents/);
  assert.match(text, /tests\/document-links\.test\.ts/);
  const data = JSON.parse(run(context, ['src/harness-v2/', '--repo', root, '--json']));
  assert.ok(data.files.every((f: {file: string}) => f.file.startsWith('src/harness-v2/')));
  assert.ok(data.files.some((f: {file: string}) => f.file === 'src/harness-v2/routes.ts'));
  assert.ok(data.tests.includes('tests/seq107-harness-v2.test.ts'));
  assert.equal(fileBudget('src/manager.ts', 851).status, 'over');
  assert.equal(fileBudget('src/manager.ts', 850).status, 'within');
  assert.equal(fileBudget('src/other.ts', 900).maxGrowth, 150);
  assert.equal(fileBudget('tests/other.test.ts', 1499).kind, 'normal');
  assert.equal(fileBudget('tests/other.test.ts', 1500).maxGrowth, 150);
});

test('context rejects empty, absolute and traversing targets before discovery', () => {
  for (const target of ['', ' ', '../outside', '..\\outside', 'src/../ui', path.resolve(root, '..')]) {
    const failure = JSON.parse(run(context, [target, '--json'], 2));
    assert.match(failure.error, /repo-relative|file, directory or topic/);
  }
  assert.match(run(context, [], 2), /Usage/);
});

test('import edges cover side effects, aliases, re-exports, query types and dynamic imports', () => {
  const source = [
    "import './theme.css';",
    "import {value as v, type Id} from './mixed';",
    "export type {Id} from './types';",
    "export {type More} from './more';",
    "type Flags = import('./flags').Flags;",
    "const lazy = () => import('./dialog').then(m => m.Dialog);",
    "// import {ignored} from './ignored';",
    "const example = 'import ignored from \"./ignored\"';",
  ].join('\n');
  const imports = directImports(source);
  assert.deepEqual(imports.map((e: {specifier: string; kind: string}) => [e.specifier, e.kind]), [
    ['./theme.css', 'runtime'], ['./mixed', 'runtime'], ['./mixed', 'type'], ['./types', 'type'],
    ['./more', 'type'], ['./flags', 'type'], ['./dialog', 'runtime'],
  ]);
});

test('navigation docs stay short and list the production UI runtime boundary', () => {
  const map = read('docs/REPO-MAP.md');
  assert.ok(read('AGENTS.md').trimEnd().split('\n').length <= 40);
  assert.ok(map.trimEnd().split('\n').length <= 70);
  const boundary = map.split('## UI runtime boundary')[1].split('## File budgets')[0];
  const documented = [...boundary.matchAll(/`(src\/[\w/-]+\.ts)`/g)].map(match => match[1]);
  assert.equal(documented.length, 12);
  const {files}: {files: {file: string; imports: {runtime: string[]}}[]} =
    JSON.parse(run(context, ['ui', '--repo', root, '--json']));
  const actual = files.filter(f => !f.file.includes('.test.')).flatMap(f => f.imports.runtime.filter(p => p.startsWith('src/')));
  sameMembers([...new Set(actual)], documented);
});
