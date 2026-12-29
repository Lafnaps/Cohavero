#!/usr/bin/env node
// Run with --full or --diff <commit>. Only --strict turns findings into a failing exit.
import {execFileSync} from 'node:child_process';
import {hash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {ignoredLinkExclusions} from './check-public-hygiene.mjs';

const isTest = file => file.startsWith('tests/') || /\.test\.tsx?$/.test(file);
const isModule = file => /^(src|ui|scripts)\/.*\.tsx?$/.test(file) && !isTest(file);
const isLocale = file => file.startsWith('ui/i18n/');
const isScript = file => file.startsWith('scripts/');
const registryPath = 'scripts/package_compact_release.mjs';
const splitPaths = output => output.split('\0').filter(Boolean);
const read = file => fs.readFileSync(file, 'utf8');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const stringList = value => Array.isArray(value) && value.every(nonempty);

function readBaseline(file) {
  const b = JSON.parse(read(file));
  const limit = n => Number.isSafeInteger(n) && n >= 0;
  const keys = ['prodWarnLoc', 'prodHighLoc', 'testWarnLoc', 'maxDiffGrowthLoc'];
  if (b?.schemaVersion !== 1 || !record(b.guardedFiles) || !Object.values(b.guardedFiles).every(limit) ||
      !keys.every(key => limit(b.sizeThresholds?.[key])) || !stringList(b.uiRuntimeSrcAllowlist) ||
      !stringList(b.rawSpawnAllowedFiles) || !Array.isArray(b.knownRuntimeCycles) ||
      !b.knownRuntimeCycles.every(c => stringList(c) && c.length > 1)) {
    throw Error('Invalid code health baseline');
  }
  return b;
}

function git(cwd, ...args) {
  const command = ['-c', 'core.quotePath=false', ...args];
  const options = {cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024};
  try {
    return execFileSync('git', command, {...options, stdio: ['ignore', 'pipe', 'ignore']});
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    // Some restricted Windows workers deny creation of child process pipes.
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'code-health-'));
    const output = path.join(temp.path, 'stdout');
    const fd = fs.openSync(output, 'wx');
    try {
      execFileSync('git', command, {...options, stdio: ['ignore', fd, 'ignore']});
    } finally {
      fs.closeSync(fd);
    }
    return read(output);
  }
}

function revision(root, ref) {
  if (!nonempty(ref)) throw Error('Missing revision');
  const sha = git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('Expected a commit');
  return sha;
}

// Track new-side line numbers, including context when Git coalesces adjacent hunks.
// Only a header outside a hunk may select a file (an added line can start with "++").
export function addedLineNumbers(patch) {
  const result = new Map();
  let file, line;
  for (const row of patch.split('\n')) {
    if (row.startsWith('diff --git ')) {
      file = undefined;
      line = undefined;
    } else if (line === undefined && row.startsWith('+++ ')) {
      const name = row.slice(4).split('\t')[0];
      file = name.startsWith('"') ? JSON.parse(name) : name;
      result.set(file, new Set());
    } else if (file && row.startsWith('@@ ')) {
      line = Number(row.match(/^@@ -[\d,]+ \+(\d+)/)[1]);
    } else if (line !== undefined && (row[0] === '+' || row[0] === ' ')) {
      if (row[0] === '+') result.get(file).add(line);
      line++;
    }
  }
  return result;
}

function changes(root, base, untracked) {
  const fields = splitPaths(git(root, 'diff', '--name-status', '-z', '-M', '--diff-filter=ACDMRT', base, '--'));
  const touched = new Set(untracked);
  const existing = new Map();
  let scriptsChanged = untracked.some(isScript);
  for (let i = 0; i < fields.length;) {
    const status = fields[i++][0];
    const old = fields[i++];
    const file = 'CR'.includes(status) ? fields[i++] : old;
    touched.add(file);
    if (status === 'R') touched.add(old);
    if ('MRT'.includes(status)) existing.set(file, old);
    // Both runtime resource lists include files outside scripts/.
    if (file === registryPath || old === registryPath || 'DR'.includes(status) ||
        ('ACDRT'.includes(status) && (isScript(file) || isScript(old)))) scriptsChanged = true;
  }
  const patch = git(root, 'diff', '-U0', '--no-prefix', '-M', '--no-color', '--no-textconv',
    '--no-ext-diff', base, '--', '.', ':(exclude,icase,glob)**/Private/**');
  return {touched, existing, scriptsChanged, added: addedLineNumbers(patch)};
}

function loc(source) {
  if (!source) return 0;
  return source.split('\n').length - Number(source.endsWith('\n'));
}

function checkSize(file, source, ctx) {
  const {baseline, diff, root, report} = ctx;
  const {prodWarnLoc, prodHighLoc, testWarnLoc, maxDiffGrowthLoc} = baseline.sizeThresholds;
  const afterLoc = loc(source);
  const ceiling = baseline.guardedFiles[file];
  if (afterLoc > ceiling) report.violations.push({rule: 'guarded-loc', file, afterLoc, ceiling});
  if (isLocale(file) && !isTest(file)) return;
  const threshold = isTest(file) ? testWarnLoc : prodWarnLoc;
  if (afterLoc >= threshold) {
    const level = !isTest(file) && afterLoc >= prodHighLoc ? 'high' : 'warn';
    report.sizeAdvisories.push({file, loc: afterLoc, level});
  }
  // A breach implies afterLoc > threshold + limit. Avoid launching Git for small files.
  const old = diff?.existing.get(file);
  if (!old || afterLoc <= threshold + maxDiffGrowthLoc) return;
  if (!safeRelative(old)) throw Error('Invalid growth source');
  const beforeLoc = loc(git(root, 'show', diff.base + ':' + old));
  const growth = afterLoc - beforeLoc;
  if (beforeLoc >= threshold && growth > maxDiffGrowthLoc) {
    report.violations.push({rule: 'diff-growth', file, beforeLoc, afterLoc, growth, limit: maxDiffGrowthLoc});
  }
}

// Mask comments and literals without moving line breaks or token offsets. Keep a
// marker for quoted module names so text inside a string cannot become a statement.
const tokens = new RegExp([
  /\/\/[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)/,
  /"(?:\\[\s\S]|[^"\\\n\r])*"|'(?:\\[\s\S]|[^'\\\n\r])*'/,
  /\/(?<=(?:[=(:,!&|?;{}]|\breturn|=>)\s*\/)(?![*/])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/,
  /[{}\x60]/,
].map(re => re.source).join('|'), 'g');
const templatePart = /(?:\\[\s\S]|[^\x60\\$]|\$(?!\{))*(\x60|\$\{|$)/y;

function lex(source) {
  const strings = new Map();
  const chunks = [], templates = [];
  let start = 0, match;
  tokens.lastIndex = 0;
  while ((match = tokens.exec(source))) {
    const [token] = match;
    const offset = match.index;
    // Keep expressions inside templates visible, even with nested object literals.
    if (token === '{') {
      if (templates.length) templates[templates.length - 1]++;
      continue;
    }
    if (token === '}') {
      if (!templates.length || templates[templates.length - 1]-- > 0) continue;
      templates.pop();
    }
    if (token === '}' || token === '\x60') {
      templatePart.lastIndex = tokens.lastIndex;
      const part = templatePart.exec(source);
      if (part?.[1] === '${') templates.push(0);
      tokens.lastIndex = part ? templatePart.lastIndex : source.length;
    }
    chunks.push(source.slice(start, offset));
    start = tokens.lastIndex;
    const blank = source.slice(offset, start).replace(/[^\n\r]+/g, part => ' '.repeat(part.length));
    if (token[0] === '"' || token[0] === "'") {
      if (token[1] === '.') strings.set(offset, token.slice(1, -1));
      chunks.push('"' + blank.slice(1));
    } else {
      chunks.push(blank);
    }
  }
  chunks.push(source.slice(start));
  return {code: chunks.join(''), strings};
}

const declaration = /\b(import|export)\s*(?:(type\b\s*)?((?:[\w$]+\s*,\s*)?(?:\{[^{};]*\}|\*(?:\s*as\s+[\w$]+)?)|[\w$]+)\s*from\s*)?"/g;

function imports({code, strings}) {
  const edges = [];
  for (const match of code.matchAll(declaration)) {
    const [statement, kind, type, clause] = match;
    const specifier = strings.get(match.index + statement.length - 1);
    if (!specifier || (kind === 'export' && !clause)) continue;
    const named = clause?.startsWith('{') && clause.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean);
    const typeOnly = !!type || (named?.length > 0 && named.every(s => /^type\s+(?!as\b)[\w$"]/.test(s)));
    edges.push({specifier, typeOnly});
  }
  // TypeScript import("...").Name queries are erased. Calls on the returned
  // promise still load the module, but never create a static cycle edge.
  for (const match of code.matchAll(/\bimport\s*\(\s*"(?=\s*(?:,|\)(?:\s*\.\s*([\w$]+))?))/g)) {
    const specifier = strings.get(match.index + match[0].length - 1);
    if (!specifier) continue;
    const member = match[1];
    const typeOnly = (member && !['then', 'catch', 'finally'].includes(member)) ||
      /\btypeof\s*$/.test(code.slice(0, match.index));
    edges.push({specifier, typeOnly, dynamic: true});
  }
  return edges;
}

function resolveTarget(file, specifier, modules) {
  const name = path.posix.join(path.posix.dirname(file), specifier).replace(/\.js$/, '');
  for (const suffix of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    if (modules.has(name + suffix)) return name + suffix;
  }
  return name;
}

// Tarjan's algorithm visits each runtime edge once. Canonicalize components
// independently of traversal and declaration order before comparing baselines.
export function runtimeCycles(graph) {
  const indices = new Map(), low = new Map(), active = new Set(), stack = [], cycles = [];
  function visit(file) {
    const index = indices.size;
    indices.set(file, index);
    low.set(file, index);
    stack.push(file);
    active.add(file);
    for (const next of graph.get(file)) {
      if (!indices.has(next)) {
        visit(next);
        low.set(file, Math.min(low.get(file), low.get(next)));
      } else if (active.has(next)) {
        low.set(file, Math.min(low.get(file), indices.get(next)));
      }
    }
    if (low.get(file) !== index) return;
    const component = [];
    let item;
    do {
      item = stack.pop();
      active.delete(item);
      component.push(item);
    } while (item !== file);
    if (component.length > 1) cycles.push(component.sort());
  }
  for (const file of graph.keys()) if (!indices.has(file)) visit(file);
  return cycles.sort((a, b) => compare(a[0], b[0]));
}

function checkGraph(modules, {baseline, report}) {
  const graph = new Map(), uiTargets = new Set();
  for (const [file, module] of modules) {
    if (isScript(file)) continue;
    const runtime = new Set();
    for (const {specifier, typeOnly, dynamic} of imports(module)) {
      const target = resolveTarget(file, specifier, modules);
      if (file.startsWith('src/') && target.startsWith('ui/')) {
        report.violations.push({rule: 'src-to-ui', file, target});
      }
      if (typeOnly) continue;
      if (file.startsWith('ui/') && target.startsWith('src/')) {
        uiTargets.add(target);
        if (!baseline.uiRuntimeSrcAllowlist.includes(target)) {
          report.violations.push({rule: 'ui-to-src', file, target});
        }
      }
      if (!dynamic && modules.has(target) && !isScript(target)) runtime.add(target);
    }
    graph.set(file, runtime);
  }
  report.uiRuntimeSrcImports = [...uiTargets].sort();
  report.runtimeCycles = runtimeCycles(graph);
  const known = baseline.knownRuntimeCycles.map(c => c.toSorted());
  const difference = (a, b) => {
    const keys = new Set(b.map(c => JSON.stringify(c)));
    return a.filter(c => !keys.has(JSON.stringify(c)));
  };
  report.newRuntimeCycles = difference(report.runtimeCycles, known);
  report.resolvedBaselineCycles = difference(known, report.runtimeCycles);
  for (const cycle of report.newRuntimeCycles) report.violations.push({rule: 'newRuntimeCycle', cycle});
}

function checkRedLines(file, source, parsed, {diff, baseline, report}) {
  const ui = file.startsWith('ui/');
  const src = file.startsWith('src/');
  const test = isTest(file);
  const added = diff?.existing.has(file) ? diff.added.get(file) ?? new Set() : null;
  function check(rule, pattern, text) {
    let line = 1, start = 0;
    for (const match of text.matchAll(pattern)) {
      let next;
      while ((next = text.indexOf('\n', start)) >= 0 && next < match.index) {
        line++;
        start = next + 1;
      }
      const end = line + match[0].split('\n').length - 1;
      let at = line;
      while (added && at <= end && !added.has(at)) at++;
      if (at <= end) report.violations.push({rule, file, line: at});
    }
  }
  // Localized help describes the control in prose and is outside production UI code.
  if (ui && !test && !isLocale(file) && /\.(tsx?|css)$/.test(file)) {
    check('no-raw-chevron-glyphs', /[\u2303\u2304]/g, source);
  }
  if (!test && (!(ui || src) || !/\.[cm]?[jt]sx?$/.test(file))) return;
  if (test && !diff) return;
  const code = (parsed ?? lex(source)).code;
  if (test) {
    check('no-new-test-skip', /\b(?:it|test|describe|t)\.(?:skip|todo)\s*\(|\b(?:skip|todo)\s*:\s*(?:true\b|")/g, code);
    return;
  }
  check('no-exec-sync', /\bexecSync\s*\(/g, code);
  if (!diff) return;
  if (src && !baseline.rawSpawnAllowedFiles.includes(file)) {
    check('no-raw-spawn', /\b(?:spawn|spawnSync)\s*\(/g, code);
  }
  if (ui && file !== 'ui/local-store.ts') {
    check('no-direct-localstorage', /\blocalStorage\b/g, code);
  }
  check('no-new-any', /:\s*any\b|\bas\s+any\b|<\s*any\b|,\s*any\s*(?=[,>])|[|&]\s*any\b/g, code);
}

function normalizedLines({source, code}) {
  const lines = [];
  const original = source.split('\n');
  const body = code.replace(declaration, statement => statement.replace(/[^\n]/g, ' '));
  for (const [i, line] of body.split('\n').entries()) {
    if (!/[\w$"']/.test(line)) continue;
    lines.push({text: original[i].trim().replace(/\s+/g, ' '), line: i + 1});
  }
  return lines;
}

function* windows(lines) {
  for (let i = 0; i + 8 <= lines.length; i++) {
    const text = lines.slice(i, i + 8).map(l => l.text).join('\n');
    if (text.length >= 180) yield [hash('sha256', text), i];
  }
}

function clones(modules, touched) {
  const focus = file => !isLocale(file) && (!touched || touched.has(file));
  const index = new Map(), spans = [];
  // Index only eligible starting windows. A diff with no changed modules costs no scan.
  for (const [file, module] of modules) {
    if (!focus(file)) continue;
    const lines = normalizedLines(module);
    for (const [key, i] of windows(lines)) {
      if (!index.has(key)) index.set(key, {file, lines, i});
    }
  }
  if (!index.size) return spans;
  // Verify hits against the other files, extending overlapping windows into one span.
  for (const [file, module] of modules) {
    if (isLocale(file)) continue;
    const lines = normalizedLines(module);
    const covered = new Map();
    for (const [key, i] of windows(lines)) {
      const match = index.get(key);
      if (!match || match.file === file || covered.get(match.file) > i) continue;
      let length = 0;
      while (lines[i + length] && lines[i + length].text === match.lines[match.i + length]?.text) length++;
      if (length < 8) continue;
      covered.set(match.file, i + length - 7);
      spans.push({file: match.file, line: match.lines[match.i].line, otherFile: file, otherLine: lines[i].line, lines: length});
    }
  }
  return spans.sort((a, b) => b.lines - a.lines).slice(0, 10);
}

function safeRelative(file) {
  return nonempty(file) && !/[:\\\0]/.test(file) &&
    file.split('/').every(part => part && part !== '.' && part !== '..' && !/^private$/i.test(part));
}

function surfaceFile(root, file) {
  if (!safeRelative(file)) return false;
  try {
    const real = fs.realpathSync.native(path.join(root, file));
    return safeRelative(path.relative(root, real).split(path.sep).join('/')) && fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

function surfaceEntries(manifest) {
  if (!record(manifest) || manifest.schemaVersion !== 1) throw Error();
  const flat = manifest.entries ?? manifest.surfaces;
  if (flat !== undefined) return flat;
  const axes = manifest.axes;
  if (Array.isArray(axes)) {
    return axes.flatMap(axis => axis.entries.map(entry => ({...entry, axis: axis.id ?? axis.name ?? axis.axis})));
  }
  if (!record(axes)) throw Error();
  return Object.entries(axes).flatMap(([axis, group]) => (Array.isArray(group) ? group : group.entries).map(entry => ({...entry, axis})));
}

function policyPairs(values) {
  if (Array.isArray(values)) return values.map(item => [item.policy ?? item.id ?? item.name, item]);
  if (!record(values)) throw Error();
  return Object.entries(values);
}

function checkWitnesses(entry, validTests, root, fail) {
  const {policies: declarations = {}, witnesses: evidence = {}} = entry;
  const policies = policyPairs(declarations);
  const witnesses = policyPairs(evidence);
  const required = new Set();
  for (const [name, policy] of policies) {
    const status = record(policy) ? policy.status ?? policy.requirement ?? policy.mode : policy;
    if (!nonempty(name) || !nonempty(status)) throw Error();
    if (status === 'required') required.add(name);
    if (record(policy) && Object.hasOwn(policy, 'witness')) witnesses.push([name, policy.witness]);
  }
  for (const [name, witness] of witnesses) {
    if (!nonempty(name) || !validTests.has(witness?.testFile) || !nonempty(witness.match) ||
        !read(path.join(root, witness.testFile)).includes(witness.match)) {
      fail('surface-witness', {policy: name});
    }
    required.delete(name);
  }
  for (const policy of required) fail('surface-witness', {policy});
}

function checkSurfaces(options, {root, diff, report}) {
  const file = path.resolve(root, options.surfaces ?? 'quality/surfaces.json');
  if (options.surfaces == null && !options.requireSurfaces && !fs.existsSync(file)) return;
  try {
    const entries = surfaceEntries(JSON.parse(read(file)));
    if (!Array.isArray(entries) || !entries.length) throw Error();
    const groups = new Map();
    for (const item of entries) {
      const {axis, files, testFiles} = item;
      const entry = item.id ?? item.name ?? item.key;
      if (!nonempty(axis) || !nonempty(entry) || !stringList(files) || !stringList(testFiles)) throw Error();
      if (!groups.has(axis)) groups.set(axis, new Map());
      const group = groups.get(axis);
      if (group.has(entry)) throw Error();
      const paths = [...files, ...testFiles];
      group.set(entry, paths.some(name => diff?.touched.has(name)));
      const fail = (rule, details) => report.violations.push({rule, axis, entry, ...details});
      const validTests = new Set();
      for (const name of paths) {
        if (!surfaceFile(root, name)) fail('surface-file', safeRelative(name) ? {file: name} : {});
        else if (testFiles.includes(name)) validTests.add(name);
      }
      checkWitnesses(item, validTests, root, fail);
    }
    for (const [axis, group] of groups) {
      for (const [entry, touched] of group) {
        if (!touched) continue;
        const siblings = [...group.keys()].filter(name => name !== entry).sort();
        if (siblings.length) report.surfaceAdvisories.push({axis, entry, siblings});
      }
    }
  } catch {
    report.violations.push({rule: 'surface-manifest'});
  }
}

async function checkRegistry({root, diff, report}, skip, tracked, untracked) {
  const file = path.join(root, registryPath);
  if (skip) return 'skipped';
  if (diff && !diff.scriptsChanged) return 'not-applicable';
  try {
    const registry = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!registry && !diff?.touched.has(registryPath) && !tracked.includes(registryPath)) return 'not-applicable';
    if (!registry?.isFile()) throw Error('Expected a regular release registry');
    const url = pathToFileURL(file);
    url.searchParams.set('version', hash('sha256', read(file)));
    const {classifyTrackedScripts} = await import(url.href);
    const deleted = new Set(splitPaths(git(root, 'ls-files', '-dz')));
    const files = tracked.filter(name => !deleted.has(name)).concat(untracked.filter(isScript));
    await classifyTrackedScripts(files.sort());
    return 'pass';
  } catch (error) {
    // Surface affected repository names without echoing arbitrary import errors.
    const files = [...tracked, ...untracked].filter(name =>
      isScript(name) && safeRelative(name) && error?.message?.includes(name));
    report.violations.push({rule: 'release-registry-sync', files: files.sort()});
    return 'fail';
  }
}

function inspectFiles(files, ctx) {
  const {root, diff, report} = ctx;
  const modules = new Map();
  for (const file of files) {
    const scoped = !diff || diff.touched.has(file);
    const module = isModule(file);
    if (!module && !(scoped && (isTest(file) || /^(src|ui|scripts)\//.test(file)))) continue;
    if (!safeRelative(file) || /\.(png|ico|woff2?)$/.test(file)) continue;
    const full = path.join(root, file);
    if (!fs.lstatSync(full, {throwIfNoEntry: false})?.isFile()) continue;
    const source = read(full);
    if (source.includes('\0')) continue;
    const parsed = module ? lex(source) : undefined;
    if (module) modules.set(file, {source, ...parsed});
    if (scoped) {
      checkSize(file, source, ctx);
      checkRedLines(file, source, parsed, ctx);
    }
  }
  checkGraph(modules, ctx);
  report.cloneAdvisories = clones(modules, diff?.touched);
  report.sizeAdvisories.sort((a, b) => b.loc - a.loc);
}

// Only fixed labels, counts and verified commit IDs cross the Checks v1 boundary.
function makeCheck(report, durationMs) {
  const {baseSha, headSha, violations} = report;
  const counts = {
    violations: violations.length,
    runtimeCycles: report.runtimeCycles.length,
    newRuntimeCycles: report.newRuntimeCycles.length,
    resolvedBaselineCycles: report.resolvedBaselineCycles.length,
    largeFiles: report.sizeAdvisories.length,
    surfaceAdvisories: report.surfaceAdvisories.length,
    cloneAdvisories: report.cloneAdvisories.length,
  };
  return {
    schemaVersion: 1, checkId: 'code-health', baseSha, headSha,
    status: violations.length ? 'fail' : 'pass', durationMs,
    metrics: Object.entries(counts).map(([name, value]) => ({name, value})),
    summary: counts.violations + ' blocking violations, ' + counts.newRuntimeCycles +
      ' new runtime cycles, ' + counts.largeFiles + ' large files, ' + counts.cloneAdvisories + ' duplicate spans.' +
      (report.registrySync === 'skipped' ? ' Registry sync skipped.' : ''),
    generatedAt: new Date().toISOString(),
  };
}

export async function runCodeHealth(options = {}) {
  const start = performance.now();
  const root = fs.realpathSync.native(options.repoDir ?? process.cwd());
  const mode = options.mode ?? (options.diff != null ? 'diff' : 'full');
  if (mode !== 'full' && mode !== 'diff') throw Error('Invalid mode');
  const baseline = readBaseline(path.resolve(root, options.baseline ?? 'quality/code-health-baseline.json'));
  const headSha = revision(root, 'HEAD');
  const baseSha = mode === 'diff' ? revision(root, options.base ?? options.diff) : null;
  const tracked = splitPaths(git(root, 'ls-files', '-z'));
  const excludes = ignoredLinkExclusions(root, tracked, ['node_modules']);
  const untracked = splitPaths(git(root, 'ls-files', '-oz', '--exclude-standard', '--', '.', ...excludes));
  const diff = baseSha && {base: baseSha, ...changes(root, baseSha, untracked)};
  const report = {
    mode, baseSha, headSha, changedFiles: diff ? [...diff.touched].sort() : [],
    violations: [], sizeAdvisories: [], surfaceAdvisories: [],
  };
  const ctx = {root, baseline, diff, report};
  inspectFiles([...new Set([...tracked, ...untracked])].sort(), ctx);
  checkSurfaces(options, ctx);
  report.registrySync = await checkRegistry(ctx, options.skipRegistrySync, tracked, untracked);
  report.check = makeCheck(report, Math.round(performance.now() - start));
  if (options.checksOut) fs.writeFileSync(options.checksOut, JSON.stringify(report.check, null, 2) + '\n');
  report.exitCode = options.strict && report.violations.length ? 1 : 0;
  return report;
}

function printReport(report) {
  console.log('Code health (' + report.mode + ') ' + report.check.summary);
  console.log('Release registry sync ' + report.registrySync);
  for (const key of ['violations', 'resolvedBaselineCycles', 'sizeAdvisories', 'surfaceAdvisories', 'cloneAdvisories']) {
    for (const finding of report[key]) console.log(key, JSON.stringify(finding));
  }
}

async function main() {
  const flag = {type: 'boolean'}, value = {type: 'string'};
  const {values} = parseArgs({options: {
    full: flag, diff: value, strict: flag, json: flag, repo: value, baseline: value, surfaces: value,
    'checks-out': value, 'require-surfaces': flag, 'skip-registry-sync': flag,
  }});
  if (values.full && values.diff !== undefined) throw Error('Conflicting modes');
  const report = await runCodeHealth({
    repoDir: values.repo, diff: values.diff, strict: values.strict, baseline: values.baseline,
    surfaces: values.surfaces, requireSurfaces: values['require-surfaces'],
    skipRegistrySync: values['skip-registry-sync'], checksOut: values['checks-out'],
  });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exitCode = report.exitCode;
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Cannot run code health. Check arguments, Git revision, baseline and file access.');
    process.exitCode = 1;
  });
}
