// On-demand navigation only. No build, git access or project imports required.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {assertRelativePath, moduleTokens, namedBindings, readText, repoPath, validateManifest} from './gen-helpers-index.mjs';

const ceilings = new Map([
  ['src/manager.ts', 850],
  ['src/task-disposition.ts', 800],
  ['src/workspace-mail.ts', 500],
  ['src/manager-chat-routes.ts', 600],
  ['ui/use-chat-composer.ts', 280],
  ['ui/split-pane.tsx', 450],
]);
const isTestModule = file => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
const isTest = file => file.startsWith('tests/') || isTestModule(file);
const isModule = file => /\.[cm]?[jt]sx?$/.test(file);
const isSource = file => /^(src|ui)\//.test(file) && !isTest(file);

export function fileBudget(file, loc) {
  const ceiling = ceilings.get(file);
  if (ceiling) return {kind: 'guarded', ceiling, status: loc > ceiling ? 'over' : 'within'};
  const threshold = isTest(file) ? 1500 : 900;
  return loc >= threshold ? {kind: 'growth-watch', threshold, maxGrowth: 150} : {kind: 'normal'};
}

export function normalizeTarget(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected a file, directory or topic');
  const target = value.trim().replaceAll('\\', '/').replace(/\/$/, '');
  assertRelativePath(target);
  return target;
}

// Return both edges for a mixed declaration. A type-only re-export is erased
// at runtime, even when the target also has value exports.
export function directImports(source) {
  const tokens = moduleTokens(source);
  const edges = [];
  function add(token, kind, names = []) {
    if (token?.startsWith("'") || token?.startsWith('"')) edges.push({specifier: token.slice(1, -1), kind, names});
  }
  for (let i = 0; i < tokens.length; i++) {
    const importing = tokens[i] === 'import';
    if (!importing && tokens[i] !== 'export') continue;
    let j = i + 1;
    if (importing && tokens[j] === '(') {
      // Type queries use import('module').Name. Dynamic imports return a promise.
      const member = tokens[j + 3] === '.' && !['then', 'catch', 'finally'].includes(tokens[j + 4]);
      add(tokens[j + 1], member || tokens[i - 1] === 'typeof' ? 'type' : 'runtime');
      continue;
    }
    if (importing && /^['"]/.test(tokens[j])) {
      add(tokens[j], 'runtime');
      continue;
    }
    const typeOnly = tokens[j] === 'type' && tokens[j + 1] !== 'from';
    if (typeOnly) j++;
    let runtime = false, type = typeOnly, names = [];
    if (importing && /^[\w$]+$/.test(tokens[j])) {
      runtime = true;
      j++;
      if (tokens[j] === ',') j++;
    }
    if (tokens[j] === '*') {
      runtime = true;
      j += tokens[j + 1] === 'as' ? 3 : 1;
    } else if (tokens[j] === '{') {
      const {bindings, end} = namedBindings(tokens, j);
      names = bindings;
      runtime ||= !bindings.length || bindings.some(binding => !binding.type);
      type ||= bindings.some(binding => binding.type);
      j = end + 1;
    }
    if (tokens[j] !== 'from') continue;
    if (runtime && !typeOnly) add(tokens[j + 1], 'runtime', names.filter(b => !b.type).map(b => b.name));
    if (type) add(tokens[j + 1], 'type', names.filter(b => typeOnly || b.type).map(b => b.name));
  }
  return edges;
}

function resolveSpecifier(file, specifier, files) {
  if (!specifier.startsWith('.')) return specifier;
  const base = path.posix.join(path.posix.dirname(file), specifier);
  if (files.has(base)) return base;
  const stem = base.replace(/\.jsx?$/, '');
  for (const suffix of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js']) {
    if (files.has(stem + suffix)) return stem + suffix;
  }
  return base;
}

function inventory(root, target) {
  const files = new Set();
  const trees = new Set(['src', 'ui', 'tests', target.split('/')[0]]);
  function visit(dir) {
    const full = dir ? repoPath(root, dir) : root;
    for (const item of fs.readdirSync(full, {withFileTypes: true})) {
      if (item.isSymbolicLink() || /^(?:\.|node_modules$|private$)/i.test(item.name)) continue;
      const file = dir ? dir + '/' + item.name : item.name;
      if (item.isDirectory() && (dir || trees.has(file))) visit(file);
      if (item.isFile() && /(?:^LICENSE$|\.(?:[cm]?[jt]sx?|css|sql|md|json|py|ps1|html|txt|ya?ml)$)/.test(file)) {
        files.add(file);
      }
    }
  }
  visit('');
  return files;
}

function selectSurfaces(axes, selected, topic) {
  const results = [];
  for (const axis of axes) {
    const matched = axis.entries.filter(entry =>
      [...entry.files, ...entry.testFiles].some(file => selected.has(file)) ||
      (topic && [axis.id, entry.id, ...Object.keys(entry.policies)].some(key => key.includes(topic))));
    if (!matched.length) continue;
    results.push({
      id: axis.id,
      matched: matched.map(entry => entry.id),
      entries: axis.entries.map(({id, files, witnesses}) => ({
        id, files, witnessTests: [...new Set(Object.values(witnesses).map(w => w.testFile))],
      })),
    });
  }
  return results;
}

function edges() {
  return {runtime: [], type: []};
}

function inspectFiles(root, allFiles, selected) {
  const tests = new Set();
  const bindings = new Set();
  const records = new Map([...selected].sort().map(file => [file, {file, imports: edges(), importers: edges()}]));
  const targets = [...selected];
  const stems = targets.map(file => path.posix.parse(file).name);
  for (const file of allFiles) {
    const row = records.get(file);
    const test = isTestModule(file);
    if (!row && (!isModule(file) || (!isSource(file) && !test))) continue;
    const source = readText(root, file);
    if (row) {
      row.loc = source ? source.split('\n').length - Number(source.endsWith('\n')) : 0;
      row.budget = fileBudget(file, row.loc);
    }
    // Source-contract tests often read a file as text instead of importing it.
    if (test && !row && targets.some(target => source.includes(target))) tests.add(file);
    if (!isModule(file) || (!row && !stems.some(stem => stem === 'index' || source.includes(stem)))) continue;
    for (const {specifier, kind, names} of directImports(source)) {
      const to = resolveSpecifier(file, specifier, allFiles);
      if (row) {
        row.imports[kind].push(to);
        for (const name of names) bindings.add(to + '#' + name);
      }
      const target = records.get(to);
      if (!target) continue;
      if (test) tests.add(file);
      else if (isSource(file)) target.importers[kind].push(file);
    }
  }
  for (const {imports, importers} of records.values()) {
    for (const group of [imports, importers]) {
      for (const kind of ['runtime', 'type']) group[kind] = [...new Set(group[kind])].sort();
    }
  }
  return {files: [...records.values()], tests: [...tests].sort(), bindings};
}

export function taskContext(root, value) {
  const target = normalizeTarget(value);
  const manifest = validateManifest(JSON.parse(readText(root, 'quality/helpers.json')));
  const {axes} = JSON.parse(readText(root, 'quality/surfaces.json'));
  const allFiles = inventory(root, target);
  const selected = new Set([...allFiles].filter(file => file === target || file.startsWith(target + '/')));
  const topic = !selected.size && !target.includes('/') ? target.toLowerCase() : '';
  if (topic) {
    for (const file of allFiles) {
      if (isSource(file) && file.toLowerCase().includes(topic)) selected.add(file);
    }
    for (const h of manifest.helpers) {
      if ([h.name, h.symbol, ...h.topics].some(key => key.toLowerCase().includes(topic)) && allFiles.has(h.file)) {
        selected.add(h.file);
      }
    }
  }
  const {files, tests, bindings} = inspectFiles(root, allFiles, selected);
  const surfaces = selectSurfaces(axes, selected, topic);
  const helpers = manifest.helpers.filter(h => selected.has(h.file) ||
    (!topic && bindings.has(h.file + '#' + h.symbol)));
  return {target, files, helpers, surfaces, tests};
}

function budgetLabel(budget) {
  if (budget.kind === 'guarded') return 'guarded, ' + budget.status + ' ceiling ' + budget.ceiling;
  if (budget.kind === 'growth-watch') return 'growth watch, <= +' + budget.maxGrowth + ' LOC per diff';
  return 'normal';
}

export function renderContext({target, files, helpers, surfaces, tests}) {
  const lines = ['# ' + target];
  for (const {file, loc, budget, imports, importers} of files) {
    lines.push(file + ' (' + loc + ' LOC, ' + budgetLabel(budget) + ')');
    for (const [label, group] of [['imports', imports], ['importers', importers]]) {
      for (const kind of ['runtime', 'type']) {
        if (group[kind].length) lines.push('  ' + kind + ' ' + label + '  ' + group[kind].join(' '));
      }
    }
  }
  if (helpers.length) lines.push('', '## Helpers');
  for (const h of helpers) lines.push(h.file + '#' + h.symbol + ' - ' + h.use + '. ' + h.invariant + '.');
  for (const {id, matched, entries} of surfaces) {
    lines.push('', '## N-1 checklist for ' + id + ' (matched ' + matched.join(', ') + ')');
    for (const key of ['files', 'witnessTests']) {
      const common = entries[0][key].filter(file => entries.every(entry => entry[key].includes(file)));
      const label = key === 'files' ? 'files' : 'witnesses';
      if (common.length) lines.push('  shared ' + label + '  ' + common.join(' '));
      for (const entry of entries) {
        const other = entry[key].filter(file => !common.includes(file));
        if (other.length) lines.push('  ' + entry.id + ' ' + label + '  ' + other.join(' '));
      }
    }
  }
  if (tests.length) lines.push('', '## Candidate tests', ...tests);
  if (!files.length && !surfaces.length) lines.push('No matches.');
  return lines.join('\n');
}

export function main(args, log = console.log, error = console.error) {
  let options;
  try {
    options = parseArgs({args, allowPositionals: true, options: {repo: {type: 'string'}, json: {type: 'boolean'}}});
    if (options.positionals.length !== 1) throw new Error('Usage: task-context.mjs <target> [--repo <dir>] [--json]');
    normalizeTarget(options.positionals[0]);
  } catch (e) {
    if (args.includes('--json')) log(JSON.stringify({error: e.message}));
    else error(e.message);
    return 2;
  }
  try {
    const {values, positionals} = options;
    const context = taskContext(values.repo ?? process.cwd(), positionals[0]);
    log(values.json ? JSON.stringify(context) : renderContext(context));
    return 0;
  } catch (e) {
    if (options.values.json) log(JSON.stringify({error: e.message}));
    else error(e.message);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
