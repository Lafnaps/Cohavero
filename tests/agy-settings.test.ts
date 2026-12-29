import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
// @ts-expect-error The Node ESM CLI has no declaration file.
import {directImports} from '../scripts/task-context.mjs';
import {buildAgyPermissionSettings} from '../src/agy-settings.ts';
import {buildAgyReadOnlySettings, readCodexWindowsSandboxMode, runCliProcess, sanitizedAuditEnv} from '../src/sidecar-audit.ts';
import * as auditExec from '../src/sidecar-audit-exec.ts';
import {buildAgyWorktreeSettings} from '../src/worker-pool-exec.ts';

test('worker and sidecar executors keep runtime and type imports independent', () => {
  for (const file of ['worker-pool-exec.ts', 'sidecar-audit-exec.ts']) {
    const source = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    const imports: {specifier: string}[] = directImports(source);
    const forbidden = imports.filter(({specifier}) =>
      specifier === './sidecar-audit.ts' || specifier === './sidecar-audit-exec.ts',
    );
    assert.deepEqual(forbidden, [], file);
  }
});

test('the audit service re-exports the original executor functions', () => {
  assert.strictEqual(buildAgyReadOnlySettings, auditExec.buildAgyReadOnlySettings);
  assert.strictEqual(readCodexWindowsSandboxMode, auditExec.readCodexWindowsSandboxMode);
  assert.strictEqual(runCliProcess, auditExec.runCliProcess);
  assert.strictEqual(sanitizedAuditEnv, auditExec.sanitizedAuditEnv);
});

const readOnlyDeny = [
  'write', 'edit', 'write_file(*)', 'edit_file(*)', 'command(*)', 'run_command(*)',
  'search_web(*)', 'web_search', 'fetch', 'read_url_content(*)',
  'run_workflow(*)', 'invoke_subagent(*)', 'define_subagent(*)', 'swarm(*)',
  'exit_plan_mode(*)', 'schedule(*)', 'manage_task(*)',
];
const worktreeDeny = [
  'run_workflow(*)', 'invoke_subagent(*)', 'define_subagent(*)', 'swarm(*)', 'schedule(*)', 'manage_task(*)',
];
const posixSecrets = [
  'read_file(**/.env)', 'read_file(**/.env.*)', 'read_file(**/auth.json)',
  'read_file(**/.credentials.json)', 'read_file(**/.ssh/**)',
];
const windowsSecrets = [
  'read_file(**\\.env)', 'read_file(**\\.env.*)', 'read_file(**\\auth.json)',
  'read_file(**\\.credentials.json)', 'read_file(**\\.ssh\\**)',
];
const hostSecrets = process.platform === 'win32' ? [...posixSecrets, ...windowsSecrets] : posixSecrets;
const repoSearch = [
  'list_dir(/repo)', 'list_dir(/repo/**)',
  'find_by_name(/repo)', 'find_by_name(/repo/**)',
  'grep_search(/repo)', 'grep_search(/repo/**)',
];
const repoRead = ['read_file(/repo/**)', ...repoSearch];
const repoWrite = ['read_file(/repo/**)', 'write_file(/repo/**)', 'edit_file(/repo/**)', ...repoSearch];

test('read-only settings grant no access without a nonblank cwd, even with scratch', () => {
  const expected = {permissions: {allow: [], deny: [...readOnlyDeny, ...hostSecrets]}};
  assert.deepEqual(buildAgyReadOnlySettings(), expected);
  for (const cwd of [undefined, '', ' \t ']) {
    assert.deepEqual(buildAgyReadOnlySettings(cwd, '/scratch'), expected);
  }
});

test('read-only settings trim scopes and grant scratch only recursive file reads', t => {
  t.mock.method(path, 'resolve', path.posix.resolve);
  t.mock.method(fs, 'realpathSync', (dir: string) => dir);
  const deny = [...readOnlyDeny, ...hostSecrets];
  for (const scratch of [undefined, '', ' \t ', '/repo']) {
    assert.deepEqual(buildAgyReadOnlySettings(' /repo/./ ', scratch), {permissions: {allow: repoRead, deny}});
  }
  assert.deepEqual(buildAgyReadOnlySettings('/repo', ' /scratch/ '), {
    permissions: {allow: [...repoRead, 'read_file(/scratch/**)'], deny},
  });
});

test('a POSIX filesystem root keeps its slash before the recursive suffix', t => {
  t.mock.method(path, 'resolve', path.posix.resolve);
  t.mock.method(fs, 'realpathSync', (dir: string) => dir);
  assert.deepEqual(buildAgyReadOnlySettings('/').permissions.allow, [
    'read_file(//**)',
    'list_dir(/)', 'list_dir(//**)',
    'find_by_name(/)', 'find_by_name(//**)',
    'grep_search(/)', 'grep_search(//**)',
  ]);
});

test('worktree settings permit scoped writes and edits only under cwd when realpath fails', t => {
  t.mock.method(path, 'resolve', path.posix.resolve);
  t.mock.method(fs, 'realpathSync', () => { throw new Error('Missing directory'); });
  const deny = [...worktreeDeny, ...hostSecrets];
  assert.deepEqual(buildAgyWorktreeSettings('/repo', '/scratch'), {
    permissions: {allow: [...repoWrite, 'read_file(/scratch/**)'], deny},
  });
  assert.deepEqual(buildAgyWorktreeSettings('/repo', '/repo'), {permissions: {allow: repoWrite, deny}});
});

test('worktree settings resolve empty and whitespace paths as supplied', t => {
  t.mock.method(path, 'resolve', path.posix.resolve.bind(null, '/repo'));
  t.mock.method(fs, 'realpathSync', (dir: string) => dir);
  const deny = [...worktreeDeny, ...hostSecrets];
  assert.deepEqual(buildAgyWorktreeSettings('', '  '), {
    permissions: {allow: [...repoWrite, 'read_file(/repo/  /**)'], deny},
  });
  const spaced = repoWrite.map(rule => rule.replace('/repo', '/repo/  '));
  assert.deepEqual(buildAgyWorktreeSettings('  ', ''), {
    permissions: {allow: [...spaced, 'read_file(/repo/**)'], deny},
  });
});

test('logical and physical Windows scopes keep slash variants in order and deduplicate scratch aliases', t => {
  t.mock.method(path, 'resolve', path.win32.resolve);
  t.mock.method(fs, 'realpathSync', () => 'Q:\\real\\');
  const roots = ['Q:/repo', 'Q:\\repo', 'Q:/real', 'Q:\\real'];
  const recursive = ['Q:/repo/**', 'Q:\\repo\\**', 'Q:/real/**', 'Q:\\real\\**'];
  const read = recursive.map(dir => `read_file(${dir})`);
  const search = ['list_dir', 'find_by_name', 'grep_search'].flatMap(tool =>
    roots.flatMap((dir, i) => [`${tool}(${dir})`, `${tool}(${recursive[i]})`]),
  );
  assert.deepEqual(buildAgyReadOnlySettings('Q:\\repo', 'Q:\\real'), {
    permissions: {allow: [...read, ...search], deny: [...readOnlyDeny, ...hostSecrets]},
  });
  assert.deepEqual(buildAgyWorktreeSettings('Q:\\repo', 'Q:\\real'), {
    permissions: {
      allow: [
        ...read,
        ...recursive.map(dir => `write_file(${dir})`),
        ...recursive.map(dir => `edit_file(${dir})`),
        ...search,
      ],
      deny: [...worktreeDeny, ...hostSecrets],
    },
  });
});

test('both modes append Windows secret patterns only on win32', t => {
  t.mock.method(path, 'resolve', path.posix.resolve);
  t.mock.method(fs, 'realpathSync', (dir: string) => dir);
  for (const platform of ['linux', 'win32'] as const) {
    const secrets = platform === 'win32' ? [...posixSecrets, ...windowsSecrets] : posixSecrets;
    assert.deepEqual(buildAgyPermissionSettings({mode: 'read_only', cwd: '/repo'}, platform), {
      permissions: {allow: repoRead, deny: [...readOnlyDeny, ...secrets]},
    });
    assert.deepEqual(buildAgyPermissionSettings({mode: 'worktree', cwd: '/repo', scratchRoot: '/repo'}, platform), {
      permissions: {allow: repoWrite, deny: [...worktreeDeny, ...secrets]},
    });
  }
});
