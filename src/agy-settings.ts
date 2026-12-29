import fs from 'node:fs';
import path from 'node:path';

type AgyScope =
  | {mode: 'read_only'; cwd?: string; scratchRoot?: string}
  | {mode: 'worktree'; cwd: string; scratchRoot: string};

const rootScopedTools = new Set(['list_dir', 'find_by_name', 'grep_search']);
const readOnlyDenies = [
  'write',
  'edit',
  'write_file(*)',
  'edit_file(*)',
  'command(*)',
  'run_command(*)',
  'search_web(*)',
  'web_search',
  'fetch',
  'read_url_content(*)',
];
const secretDenies = [
  'read_file(**/.env)',
  'read_file(**/.env.*)',
  'read_file(**/auth.json)',
  'read_file(**/.credentials.json)',
  'read_file(**/.ssh/**)',
];
const windowsSecretDenies = secretDenies.map(rule => rule.replaceAll('/', '\\'));

function pathVariants(dir: string): Set<string> {
  const resolved = path.resolve(dir);
  const bases = [resolved];
  try {
    const real = fs.realpathSync(resolved);
    if (real && real !== resolved) bases.push(real);
  } catch {
    // Keep the resolved spelling when the directory cannot be canonicalized.
  }
  const variants = new Set<string>();
  for (const base of bases) {
    const clean = base.replace(/[\\/]+$/, '') || base;
    variants.add(clean.replaceAll('\\', '/'));
    variants.add(clean);
  }
  return variants;
}

export function buildAgyPermissionSettings(
  scope: AgyScope,
  platform: NodeJS.Platform = process.platform,
): {permissions: {allow: string[]; deny: string[]}} {
  const allow = new Set<string>();
  function addScoped(tools: string[], dir: string) {
    const variants = pathVariants(dir);
    for (const tool of tools) {
      for (const v of variants) {
        const sep = v.includes('\\') ? '\\' : '/';
        if (rootScopedTools.has(tool)) allow.add(`${tool}(${v})`);
        allow.add(`${tool}(${v}${sep}**)`);
      }
    }
  }

  // Only read-only scopes trim paths and require a nonblank cwd for scratch access.
  const readOnly = scope.mode === 'read_only';
  const cwd = readOnly ? (scope.cwd ?? '').trim() : scope.cwd;
  if (!readOnly || cwd) {
    const writeTools = readOnly ? [] : ['write_file', 'edit_file'];
    addScoped(['read_file', ...writeTools, ...rootScopedTools], cwd);
    const scratch = readOnly ? (scope.scratchRoot ?? '').trim() : scope.scratchRoot;
    if (!readOnly || scratch) addScoped(['read_file'], scratch);
  }

  const deny = [
    ...(readOnly ? readOnlyDenies : []),
    'run_workflow(*)',
    'invoke_subagent(*)',
    'define_subagent(*)',
    'swarm(*)',
    ...(readOnly ? ['exit_plan_mode(*)'] : []),
    'schedule(*)',
    'manage_task(*)',
    ...secretDenies,
    ...(platform === 'win32' ? windowsSecretDenies : []),
  ];
  return {permissions: {allow: [...allow], deny}};
}
