// Install as tests/starter-kit.test.ts. No running manager, inherited profiles or live SQLite.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';
import { enCore } from '../ui/i18n/locales/en/core.ts';
import { ruCore } from '../ui/i18n/locales/ru/core.ts';
import { arCore } from '../ui/i18n/locales/ar/core.ts';
import { zhCNCore } from '../ui/i18n/locales/zh-CN/core.ts';
import { enServer } from '../ui/i18n/server-locales/en.ts';
import { ruServer } from '../ui/i18n/server-locales/ru.ts';
import { arServer } from '../ui/i18n/server-locales/ar.ts';
import { zhCNServer } from '../ui/i18n/server-locales/zh-CN.ts';
import { enHelp } from '../ui/i18n/help-locales/en.ts';
import { ruHelp } from '../ui/i18n/help-locales/ru.ts';
import { arHelp } from '../ui/i18n/help-locales/ar.ts';
import { zhCNHelp } from '../ui/i18n/help-locales/zh-CN.ts';
import { resolveEffectiveLocale } from '../ui/i18n/registry.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const read = (file: string) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const json = (file: string) => JSON.parse(read(file));

test('fresh starter creates one empty canonical database and refuses reuse', t => {
  const parent = fs.realpathSync(process.env.AW_TEST_ROOT || os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'cohavero-starter-'));
  t.after(() => {
    const actual = fs.realpathSync(root);
    assert.ok(actual === root && path.dirname(actual) === parent && !fs.lstatSync(root).isSymbolicLink());
    fs.rmSync(root, {recursive:true, maxRetries:3});
  });
  const here = (...parts: string[]) => path.join(root, ...parts);
  const write = (file: string, value: unknown) =>
    fs.writeFileSync(here(file), JSON.stringify(value), {encoding:'utf8', flag:'wx'});
  const project = 'Starter', projectId = randomUUID(), nonce = randomUUID();
  const passport = path.join('vault', project, '.cohavero', 'project.json');
  for (const dir of [path.dirname(passport),'data','state','profiles','work','cache','logs','kit'])
    fs.mkdirSync(here(dir),{recursive:true});
  const template = json(path.join(repo,'examples','starter-vault','.cohavero','project.json'));
  write(passport, {...template, projectId, name:project});
  write('initializing.json', {version:1, mode:'new-instance', projectId, project, nonce});
  const database = here('data','workspace.sqlite');
  write('config.json', {projects:here('vault'), runtime:here('state'), databasePath:database,
    userRoot:here('profiles'), work:here('work'), cache:here('cache'), kit:here('kit'),
    logsPath:here('logs'), engineUpdatesEnabled:false, backupScheduleEnabled:false,
    dispatcherEnabled:false, testMode:false});
  const env: NodeJS.ProcessEnv = {
    HOME:root, USERPROFILE:root, TEMP:here('cache'), TMP:here('cache'), TMPDIR:here('cache'),
    AW_ROOT:root, AW_TEST_ROOT:root, AW_CONFIG:here('config.json'), TSX_DISABLE_CACHE:'1',
    NODE_DISABLE_COMPILE_CACHE:'1',
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const start = (key: string) => {
    const proc = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
      path.join(repo, 'scripts','initialize-starter-database.ts'), root, key],
      {cwd:root, env, windowsHide:true, encoding:'utf8', timeout:60_000});
    if (proc.error) throw proc.error;
    assert.equal(proc.signal, null);
    return proc;
  };
  const denied = start(randomUUID());
  assert.notEqual(denied.status, 0);
  assert.match(denied.stderr, /Fresh initialization authority is missing/);
  assert.deepEqual(fs.readdirSync(here('data')), []);
  const init = start(nonce);
  assert.equal(init.status, 0, init.stderr);
  const receipt = json(here('database-bootstrap.json'));
  assert.deepEqual(receipt, JSON.parse(init.stdout));
  assert.equal(receipt.mode, 'new-instance');
  assert.equal(receipt.canonical, true);
  assert.equal(receipt.projectId, projectId);
  assert.notEqual(receipt.personalProjectId, projectId);
  assert.equal(receipt.database, database);
  assert.equal(receipt.messages, 0);
  assert.equal(receipt.conversations, 0);
  const db = new DatabaseSync(database, {readOnly:true});
  try {
    assert.equal(db.prepare('select count(*) as n from messages').get()?.n, 0);
    const ids = db.prepare('select project_id from history_projects').all().map(row => row.project_id);
    assert.deepEqual(ids.sort(), [projectId,receipt.personalProjectId].sort());
    assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok');
  } finally { db.close(); }
  const digest = () => createHash('sha256').update(fs.readFileSync(database)).digest('hex');
  const before = digest(), again = start(nonce);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /Instance initialization was already committed/);
  assert.equal(digest(), before);
  assert.deepEqual(json(here('database-bootstrap.json')), receipt);
});

// Read project-generated HTML only. Parse attributes separately so data-src cannot satisfy src.
function attrs(tag: string) {
  const out: Record<string,string> = Object.create(null);
  for (const m of tag.replace(/^<\w+/,'').matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
    const key = m[1].toLowerCase();
    assert.ok(!Object.hasOwn(out, key), 'duplicate attribute ' + key);
    out[key] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}
function shell(html: string) {
  const text = html.replace(/<!--[\s\S]*?-->/g,'');
  const head = attrs(text.match(/<html\b[^>]*>/i)?.[0] ?? '');
  assert.equal(head.lang, 'en', 'default document language');
  assert.equal(head.dir, 'ltr', 'default document direction');
  const scripts = [...text.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/gi)];
  assert.equal(scripts.length, text.match(/<script\b/gi)?.length ?? 0, 'malformed script');
  const entries: string[] = [], preloads: string[] = [];
  for (const [,tag,body] of scripts) {
    const a = attrs(tag);
    assert.ok(a.src?.trim() && !body.trim(), 'inline script in starter');
    assert.ok(/^\/(?!\/)|^\.\//.test(a.src), 'expected a local script');
    if (a.type === 'module') entries.push(a.src);
  }
  assert.ok(entries.length, 'missing module entry');
  for (const [tag] of text.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(tag);
    if (a.rel?.toLowerCase().split(/\s+/).includes('modulepreload')) {
      assert.ok(a.href, 'missing preload URL');
      preloads.push(a.href);
    }
  }
  return {entries, preloads};
}

test('source HTML starts in English with an external module', () => {
  shell(read(path.join(repo, 'index.html')));
  for (const language of ['ru', 'ar', 'zh-CN']) {
    assert.equal(resolveEffectiveLocale({storedChoice:null, browserLanguages:[language]}).locale, 'en');
  }
});
test('source manifest starts in English', () => {
  assert.equal(json(path.join(repo, 'public','manifest.webmanifest')).lang, 'en');
});
test('the shell check rejects inline, mixed and data-src scripts', () => {
  const ok = '<html lang="en" dir="ltr"><script type="module" src="/a.js"></script>';
  for (const tag of ['<script>x()</script>', '<script data-src="/a"></script>', '<script src="/a">x()</script>'])
    assert.throws(() => shell(ok + tag), /inline script/);
});

const core = {en:enCore, ru:ruCore, ar:arCore, 'zh-CN':zhCNCore};
const server = {en:enServer, ru:ruServer, ar:arServer, 'zh-CN':zhCNServer};
const help = {en:enHelp, ru:ruHelp, ar:arHelp, 'zh-CN':zhCNHelp};
const origin = 'https://starter.invalid';
const literal = (x: unknown) => {
  const part = x as {type?:string; value?:unknown; quasis?:{value?:{cooked?:string}}[]};
  if (part?.type === 'Literal' && typeof part.value === 'string') return part.value;
  if (part.type === 'TemplateLiteral' && part.quasis?.length === 1) return part.quasis[0].value?.cooked;
};

function graph(root: string, entries: string[], preloads: string[]) {
  // Follow actual ES module edges. Ignore orphaned assets left by emptyOutDir:false.
  const chunks = new Map<string,{statics:string[]; lazy:string[]; strings:Set<string>}>();
  function visit(ref: string, from = '/') {
    const url = new URL(ref, origin + from);
    assert.equal(url.origin, origin);
    const name = decodeURIComponent(url.pathname);
    if (chunks.has(name)) return name;
    const file = fs.realpathSync(path.resolve(root, '.' + name));
    const rel = path.relative(root,file);
    assert.ok(!path.isAbsolute(rel) && !rel.startsWith('..') && /\.(?:m?js)$/i.test(rel), 'bad JS asset ' + name);
    const parsed = parseSync(file,read(file));
    assert.equal(parsed.errors.length,0,'invalid JavaScript ' + name);
    const imports = parsed.module.staticImports.map(i => i.moduleRequest.value);
    for (const exp of parsed.module.staticExports)
      for (const item of exp.entries) if (item.moduleRequest) imports.push(item.moduleRequest.value);
    const dyn: string[] = [], strings = new Set<string>();
    const stack: unknown[] = [parsed.program];
    while (stack.length) {
      const node = stack.pop() as {type?:string; value?:unknown; source?:unknown};
      if (!node || typeof node !== 'object') continue;
      const value = literal(node);
      if (value) strings.add(value);
      if (node.type === 'ImportExpression' && node.source) {
        const spec = literal(node.source);
        if (spec) dyn.push(spec);
      }
      for (const child of Object.values(node)) if (child && typeof child === 'object') stack.push(child);
    }
    const chunk = {statics:[] as string[],lazy:[] as string[],strings};
    chunks.set(name,chunk);
    for (const dep of imports) chunk.statics.push(visit(dep,name));
    for (const dep of dyn) chunk.lazy.push(visit(dep,name));
    return name;
  }
  const main = entries.map(e => visit(e)), eager = preloads.map(e => visit(e));
  function closure(roots: string[], dynamic: boolean) {
    const seen = new Set(roots);
    for (const file of seen) {
      const c = chunks.get(file)!;
      for (const child of c.statics) seen.add(child);
      if (dynamic) for (const child of c.lazy) seen.add(child);
    }
    return seen;
  }
  const initial = closure([...main,...eager],false), reachable = closure(main,true);
  const selected = new Set<string>();
  const startup = closure(main,false);
  for (const [locale,dict] of Object.entries(core)) {
    const markers = [dict['lang.loadFailed'],dict['lang.reloadUnsavedWarn']];
    const hits = [...reachable].filter(f => markers.every(s => chunks.get(f)!.strings.has(s)));
    assert.equal(hits.length, 1, 'expected exactly one reachable core ' + locale);
    if (locale === 'en') assert.ok(hits.some(f => startup.has(f)), 'English must be available at startup');
    else for (const file of initial)
      assert.ok(!markers.some(s => chunks.get(file)!.strings.has(s)), 'inactive locale preloaded ' + locale);
    selected.add(hits[0]);
  }
  assert.equal(selected.size,4,'expected distinct core chunks (English can be in entry)');
  // WAVE1-03: verify server-locales (en static, ru/ar/zh-CN lazy) and all 4 help-locales strictly lazy.
  const serverSelected = new Set<string>();
  for (const [locale,dict] of Object.entries(server)) {
    const markers = [dict['command.RECONCILE_MESSAGES_CHANGED'],dict['document.DOCUMENT_LINK_UNAVAILABLE']];
    const hits = [...reachable].filter(f => markers.every(s => chunks.get(f)!.strings.has(s)));
    assert.equal(hits.length, 1, 'expected exactly one reachable server catalog ' + locale);
    if (locale === 'en') assert.ok(hits.some(f => startup.has(f)), 'English server catalog must be available at startup');
    else for (const file of initial)
      assert.ok(!markers.some(s => chunks.get(file)!.strings.has(s)), 'inactive server catalog preloaded ' + locale);
    serverSelected.add(hits[0]);
  }
  assert.equal(serverSelected.size,4,'expected distinct server catalog chunks');
  const helpSelected = new Set<string>();
  for (const [locale,catalog] of Object.entries(help)) {
    const markers = [catalog.topics[0].title, catalog.ui.noResults];
    const hits = [...reachable].filter(f => markers.every(s => chunks.get(f)!.strings.has(s)));
    assert.equal(hits.length, 1, 'expected exactly one reachable help catalog ' + locale);
    for (const file of initial)
      assert.ok(!markers.some(s => chunks.get(file)!.strings.has(s)), 'help catalog must stay lazy ' + locale);
    helpSelected.add(hits[0]);
  }
  assert.equal(helpSelected.size,4,'expected distinct lazy help chunks');
}

const built = process.env.AW_UI_CANDIDATE || path.join(repo,'dist');
test('built starter has four reachable locales and no inactive preload', {
  skip: !process.env.AW_UI_CANDIDATE && !fs.existsSync(built) ? 'no dist/ or AW_UI_CANDIDATE' : false,
}, () => {
  const root = fs.realpathSync(built);
  const {entries,preloads} = shell(read(path.join(root,'index.html')));
  assert.equal(json(path.join(root,'manifest.webmanifest')).lang, 'en');
  graph(root,entries,preloads);
});
