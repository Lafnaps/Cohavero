// Inspect declarations as text. Never load a helper or run its top-level code.
import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';

const layers = ['shared', 'core', 'adapter', 'route', 'ui'];
const indexFile = 'docs/HELPERS-INDEX.md';
const isIdentifier = value => typeof value === 'string' && /^[a-zA-Z_$][\w$]*$/.test(value);

export function assertRelativePath(file) {
  if (typeof file !== 'string' || /[\\:<>"|?*\x00-\x1f]/.test(file) ||
      file.split('/').some(part => !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) {
    throw new Error('Expected a normalized repo-relative path without traversal');
  }
}

// Check each component, including dangling links and the destination of --write.
export function repoPath(root, file) {
  assertRelativePath(file);
  let current = root;
  for (const part of file.split('/')) {
    current = path.join(current, part);
    if (fs.lstatSync(current, {throwIfNoEntry: false})?.isSymbolicLink()) {
      throw new Error('Symlink in repo path: ' + file);
    }
  }
  return current;
}

export function readText(root, file) {
  const full = repoPath(root, file);
  if (!fs.statSync(full, {throwIfNoEntry: false})?.isFile()) throw new Error('Missing file: ' + file);
  return fs.readFileSync(full, 'utf8');
}

function checkKeys(object, keys, label) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).length !== keys.length || !keys.every(key => Object.hasOwn(object, key))) {
    throw new Error(label + ' must contain exactly ' + keys.join(', '));
  }
}

function isText(value) {
  return typeof value === 'string' && /^[\x20-\x7e]+$/.test(value) && value === value.trim();
}

export function validateManifest(data) {
  checkKeys(data, ['schemaVersion', 'tokenBudget', 'helpers'], 'Manifest');
  if (data.schemaVersion !== 1 || !Number.isSafeInteger(data.tokenBudget) || data.tokenBudget < 1 ||
      !Array.isArray(data.helpers) || !data.helpers.length) {
    throw new Error('Expected schemaVersion 1, a positive tokenBudget and a non-empty helpers array');
  }
  const fields = ['name', 'symbol', 'file', 'layer', 'use', 'invariant', 'exclude'];
  const seen = new Set();
  for (const [i, helper] of data.helpers.entries()) {
    const label = 'helpers[' + i + ']';
    checkKeys(helper, [...fields, 'topics'], label);
    if (!fields.every(key => isText(helper[key])) || !isIdentifier(helper.symbol) ||
        !layers.includes(helper.layer) || !Array.isArray(helper.topics) || !helper.topics.length ||
        !helper.topics.every(isText) || new Set(helper.topics).size !== helper.topics.length) {
      throw new Error(label + ' has invalid fields, layer, symbol or topics');
    }
    assertRelativePath(helper.file);
    if (!/^(src|ui)\/.+\.[cm]?[jt]sx?$/.test(helper.file)) throw new Error(label + ' must reference source in src/ or ui/');
    const key = helper.file + '#' + helper.symbol;
    if (seen.has(key)) throw new Error('Duplicate helper: ' + key);
    seen.add(key);
  }
  return data;
}

// Keep quoted specifiers intact. Skip comments, templates and expression-start
// regex literals so examples embedded in source cannot declare helpers.
export function moduleTokens(source) {
  const pattern = new RegExp([
    /\/\/[^\r\n]*|\/\*[\s\S]*?\*\//,
    /\x60(?:\\[\s\S]|[^\x60\\])*\x60/,
    /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/,
    /(?<=(?:[=(:,!&|?]|\breturn)\s*)\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^[/\\\r\n])+\/[a-z]*/,
    /[\w$]+|[^\s]/,
  ].map(part => part.source).join('|'), 'g');
  const tokens = [];
  for (const [token] of source.matchAll(pattern)) {
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    tokens.push(token.startsWith('\x60') || token.startsWith('/') ? '#' : token);
  }
  return tokens;
}

// Both imports and exports permit inline type modifiers and local aliases.
export function namedBindings(tokens, start) {
  const bindings = [];
  let i = start + 1;
  while (i < tokens.length && tokens[i] !== '}') {
    const type = tokens[i] === 'type' && isIdentifier(tokens[i + 1]) && tokens[i + 1] !== 'as';
    if (type) i++;
    const name = tokens[i++];
    let alias = name;
    if (tokens[i] === 'as') {
      alias = tokens[i + 1];
      i += 2;
    }
    bindings.push({name, alias, type});
    if (tokens[i] !== ',') break;
    i++;
  }
  return {bindings, end: i};
}

// A single const or let declaration can introduce several names. Ignore
// commas in initializers, parameter lists and object or tuple types.
function variableNames(tokens, start, names) {
  let nesting = 0;
  const isLet = tokens[start - 1] === 'let';
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (!nesting) {
      if ([';', 'export', 'import', 'let', 'var'].includes(token) || (token === 'const' && tokens[i - 1] !== 'as')) break;
      const after = tokens[i + 1];
      if ((i === start || tokens[i - 1] === ',') && isIdentifier(token) &&
          (i === start || after === '=' || after === ':' || (isLet && [',', ';', undefined].includes(after)))) names.add(token);
    }
    if (['(', '[', '{'].includes(token)) nesting++;
    if ([')', ']', '}'].includes(token)) nesting--;
  }
}

export function exportedSymbols(source) {
  const tokens = moduleTokens(source);
  const names = new Set();
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '{') depth++;
    if (tokens[i] === '}') depth--;
    if (depth || tokens[i] !== 'export') continue;
    let j = i + 1;
    if (tokens[j] === 'type' && tokens[j + 1] === '{') j++;
    if (tokens[j] === '{') {
      for (const {alias} of namedBindings(tokens, j).bindings) names.add(alias);
      continue;
    }
    if (tokens[j] === 'declare') j++;
    if (tokens[j] === 'async' || tokens[j] === 'abstract') j++;
    if (tokens[j] === 'const' || tokens[j] === 'let') {
      variableNames(tokens, j + 1, names);
      continue;
    }
    if (!['function', 'class', 'type', 'interface'].includes(tokens[j])) continue;
    if (tokens[j] === 'function' && tokens[j + 1] === '*') j++;
    if (isIdentifier(tokens[j + 1])) names.add(tokens[j + 1]);
  }
  return names;
}

export function verifyHelpers(root, helpers) {
  const files = new Map();
  for (const {file, symbol} of helpers) {
    if (!files.has(file)) files.set(file, exportedSymbols(readText(root, file)));
    if (!files.get(file).has(symbol)) throw new Error(file + ' does not export ' + symbol);
  }
}

function cell(text) {
  return text.replaceAll('\\', '\\\\').replaceAll('|', '\\|');
}

export function renderIndex(helpers) {
  const lines = [
    '<!-- Generated by scripts/gen-helpers-index.mjs --write from quality/helpers.json. Do not edit. -->',
    '# Cohavero helper index',
    '',
    'Look up a topic with ' + code('node scripts/task-context.mjs <topic>') + '.',
  ];
  for (const layer of layers) {
    const group = helpers.filter(h => h.layer === layer);
    if (!group.length) continue;
    lines.push('', '## ' + layer, '', 'Helper | Use | Invariant | Exclude', '--- | --- | --- | ---');
    for (const file of [...new Set(group.map(h => h.file))].sort()) {
      lines.push('**' + code(file) + '** | | |');
      const bySymbol = new Map(group.filter(h => h.file === file).map(h => [h.symbol, h]));
      for (const symbol of [...bySymbol.keys()].sort()) {
        const {name, use, invariant, exclude} = bySymbol.get(symbol);
        const title = name === symbol ? code(symbol) : cell(name) + ' ' + code(symbol);
        lines.push([title, cell(use), cell(invariant), cell(exclude)].join(' | '));
      }
    }
  }
  return lines.join('\n') + '\n';
}

function code(value) {
  return '`' + value + '`';
}

export function generateIndex(root, {write, check, checkBudget} = {}) {
  const manifest = validateManifest(JSON.parse(readText(root, 'quality/helpers.json')));
  verifyHelpers(root, manifest.helpers);
  const markdown = renderIndex(manifest.helpers);
  const bytes = Buffer.byteLength(markdown);
  const summary = {
    helperCount: manifest.helpers.length, bytes, estimatedTokens: Math.ceil(bytes / 4), tokenBudget: manifest.tokenBudget,
  };
  if (checkBudget && summary.estimatedTokens > summary.tokenBudget) {
    throw new Error('Helper index exceeds token budget: ' + summary.estimatedTokens + ' > ' + summary.tokenBudget);
  }
  if (check && readText(root, indexFile) !== markdown) {
    throw new Error(indexFile + ' is stale. Run node scripts/gen-helpers-index.mjs --write');
  }
  if (write) {
    const output = repoPath(root, indexFile);
    fs.mkdirSync(path.dirname(output), {recursive: true});
    const stat = fs.lstatSync(output, {throwIfNoEntry: false});
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe output: ' + indexFile);
    fs.writeFileSync(output, markdown);
  }
  return {summary, markdown};
}

export function main(args, log = console.log, error = console.error) {
  try {
    const {values} = parseArgs({args, options: {
      repo: {type: 'string'}, write: {type: 'boolean'}, check: {type: 'boolean'},
      'check-budget': {type: 'boolean'}, json: {type: 'boolean'},
    }});
    const {check, write, 'check-budget': checkBudget} = values;
    if (check && write) throw new Error('Choose either --write or --check');
    const {summary, markdown} = generateIndex(values.repo ?? process.cwd(), {check, write, checkBudget});
    if (values.json) log(JSON.stringify({ok: true, ...summary}));
    else if (!check && !write && !checkBudget) log(markdown.trimEnd());
    else log(summary.helperCount + ' helpers, ' + summary.estimatedTokens + '/' + summary.tokenBudget + ' estimated tokens');
    return 0;
  } catch (e) {
    if (args.includes('--json')) log(JSON.stringify({ok: false, error: e.message}));
    else error(e.message);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
