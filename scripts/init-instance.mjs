#!/usr/bin/env node
/**
 * Cross-platform fail-closed initializer for a fresh Cohavero instance.
 * Creates an isolated instance directory outside the repository, copies the
 * sanitized English Starter Vault with fresh project/entity UUIDs, writes
 * config.json (UTF-8 without BOM), and bootstraps an empty canonical SQLite DB.
 *
 * Refuses non-empty directories, symlink/junction targets, or repeat runs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_ROOT = path.join(REPO_ROOT, 'examples', 'starter-vault');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts');

const PROJECT_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/;
const OWNER_LANG_RE = /^[A-Za-z0-9 _(),.-]{1,64}$/;

function usage() {
  console.log(
    [
      'Usage: npm run init -- [options]',
      '',
      'Options:',
      '  --dir <path>             Target instance directory (default: ~/.cohavero)',
      '  --project <name>         Starter project name (default: Starter)',
      '  --user-root <path>       CLI profile root directory (default: current home directory)',
      '  --host <addr>            Web bind host (default: 127.0.0.1)',
      '  --port <num>             Web UI port (default: 47830)',
      '  --manager-port <num>     Manager loopback port (default: 47831)',
      '  --local-host-id <id>     Stable host identifier (default: current hostname)',
      '  --local-host-label <lbl> Human host label (default: current hostname)',
      '  --node <path>            Node.js executable (default: current process.execPath)',
      '  --python <path>          Python executable (optional; auto-detected if in PATH)',
      '  --powershell <path>      PowerShell executable (default: pwsh)',
      '  --codex <path>           Codex CLI path or command (default: codex)',
      '  --claude <path>          Claude CLI path or command (default: claude)',
      '  --gemini <path>          Gemini/agy CLI path or command (default: agy)',
      '  --owner-language <lang>  Optional owner reply language hint (e.g. en, ru, ar, zh-CN)',
      '  --json                   Print JSON receipt only',
      '  -h, --help               Show this help message',
    ].join('\n'),
  );
}

function parsePort(name, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new Error(`${name} must be an integer between 1024 and 65535 (got ${raw})`);
  }
  return n;
}

export function parseInitArgs(argv) {
  const defaultHost = os.hostname() || 'localhost';
  const opts = {
    dir: path.join(os.homedir(), '.cohavero'),
    project: 'Starter',
    userRoot: os.homedir(),
    host: '127.0.0.1',
    port: 47830,
    managerPort: 47831,
    localHostId: defaultHost,
    localHostLabel: defaultHost,
    node: process.execPath,
    python: process.platform === 'win32' ? 'python' : 'python3',
    powershell: 'pwsh',
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    ownerLanguage: '',
    jsonOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
      return opts;
    }
    if (a === '--json') {
      opts.jsonOnly = true;
      continue;
    }
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--dir' || a === '--instance-root') opts.dir = next();
    else if (a === '--project') opts.project = next();
    else if (a === '--user-root') opts.userRoot = next();
    else if (a === '--host') opts.host = next();
    else if (a === '--port') opts.port = parsePort('--port', next());
    else if (a === '--manager-port') opts.managerPort = parsePort('--manager-port', next());
    else if (a === '--local-host-id') opts.localHostId = next();
    else if (a === '--local-host-label') opts.localHostLabel = next();
    else if (a === '--node') opts.node = next();
    else if (a === '--python') opts.python = next();
    else if (a === '--powershell') opts.powershell = next();
    else if (a === '--codex') opts.codex = next();
    else if (a === '--claude') opts.claude = next();
    else if (a === '--gemini') opts.gemini = next();
    else if (a === '--owner-language') opts.ownerLanguage = next();
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function assertNoSymlinkAncestors(targetPath) {
  let cur = path.resolve(targetPath);
  while (true) {
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink or junction path: ${cur}`);
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function resolveExecutable(value, {required = false} = {}) {
  if (!value || !String(value).trim()) {
    if (required) throw new Error('Required executable path is empty');
    return '';
  }
  const raw = String(value).trim();
  if (path.isAbsolute(raw)) {
    if (fs.existsSync(raw) && fs.statSync(raw).isFile()) return path.resolve(raw);
    if (required) throw new Error(`Required executable not found: ${raw}`);
    return raw;
  }
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(finder, [raw], {windowsHide: true, encoding: 'utf8', timeout: 5000});
  if (res.status === 0 && res.stdout.trim()) {
    const first = res.stdout.trim().split(/\r?\n/).find((line) => line.trim());
    if (first && fs.existsSync(first.trim())) return path.resolve(first.trim());
  }
  if (required) throw new Error(`Required executable not found in PATH: ${raw}. Pass its path explicitly.`);
  return raw;
}

function canonicalContainmentPath(target) {
  let current = path.resolve(target);
  const tail = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  if (fs.existsSync(current)) {
    current = fs.realpathSync.native ? fs.realpathSync.native(current) : fs.realpathSync(current);
  }
  let resolved = tail.length ? path.join(current, ...tail) : current;
  if (process.platform === 'win32') {
    if (/^\\\\\?\\[a-zA-Z]:\\/.test(resolved)) resolved = resolved.slice(4);
    const {root} = path.parse(resolved);
    const segments = resolved
      .slice(root.length)
      .split(/[\\/]+/)
      .filter(Boolean)
      .map((s) => s.replace(/[. ]+$/, ''));
    resolved = (root + segments.join(path.sep)).toLowerCase();
  } else {
    const {root} = path.parse(resolved);
    if (resolved.length > root.length) resolved = resolved.replace(/\/+$/, '');
  }
  return resolved;
}

function assertOutsideRepository(candidatePath) {
  const repoNorm = canonicalContainmentPath(REPO_ROOT);
  const targetNorm = canonicalContainmentPath(candidatePath);
  const repoPrefix = repoNorm.endsWith(path.sep) ? repoNorm : repoNorm + path.sep;
  if (targetNorm === repoNorm || targetNorm.startsWith(repoPrefix)) {
    throw new Error(
      `Refusing to initialize an instance inside the repository tree (${REPO_ROOT}). Choose a directory outside the repository.`,
    );
  }
}

function listFilesRecursive(dir, relBase = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const full = path.join(dir, ent.name);
    const rel = relBase ? path.join(relBase, ent.name) : ent.name;
    if (ent.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else if (ent.isFile()) out.push({full, rel});
  }
  return out;
}

function writeUtf8Exclusive(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  fs.writeFileSync(filePath, content, {encoding: 'utf8', flag: 'wx'});
}

function writeJsonExclusive(filePath, value) {
  writeUtf8Exclusive(filePath, JSON.stringify(value, null, 2) + '\n');
}

export function initInstance(opts) {
  if (!PROJECT_NAME_RE.test(opts.project)) {
    throw new Error(`Invalid project name "${opts.project}". Use letters, digits, ., _, or - starting with a letter.`);
  }
  if (opts.port === opts.managerPort) {
    throw new Error('Web port (--port) and manager port (--manager-port) must differ.');
  }
  if (!opts.localHostId.trim() || !opts.localHostLabel.trim()) {
    throw new Error('Local host ID and label must not be empty.');
  }
  if (!path.isAbsolute(opts.userRoot)) {
    throw new Error(`--user-root must be an absolute path (got ${opts.userRoot}).`);
  }
  if (opts.ownerLanguage && !OWNER_LANG_RE.test(opts.ownerLanguage.trim())) {
    throw new Error('Invalid --owner-language value (expected 1-64 ASCII characters).');
  }
  if (!fs.existsSync(path.join(TEMPLATE_ROOT, '.cohavero', 'project.json'))) {
    throw new Error(`Starter Vault template is missing at ${TEMPLATE_ROOT}`);
  }

  const requestedTarget = path.resolve(opts.dir);
  assertNoSymlinkAncestors(requestedTarget);
  assertOutsideRepository(requestedTarget);
  if (fs.existsSync(requestedTarget)) {
    const st = fs.lstatSync(requestedTarget);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(requestedTarget).length > 0) {
      throw new Error(
        `Instance directory is not empty: ${requestedTarget}. Existing settings and data were preserved; choose a new empty directory.`,
      );
    }
  } else {
    fs.mkdirSync(requestedTarget, {recursive: true});
  }
  const target = fs.realpathSync(requestedTarget);
  assertNoSymlinkAncestors(target);
  assertOutsideRepository(target);

  const nodePath = resolveExecutable(opts.node, {required: true});
  const pythonPath = resolveExecutable(opts.python, {required: false});
  const powershellPath = resolveExecutable(opts.powershell, {required: false});
  const codexPath = resolveExecutable(opts.codex, {required: false});
  const claudePath = resolveExecutable(opts.claude, {required: false});
  const geminiPath = resolveExecutable(opts.gemini, {required: false});

  const vault = path.join(target, 'vault');
  const projectDir = path.join(vault, opts.project);
  const projectId = randomUUID();
  const nonce = randomUUID();

  for (const sub of ['data', 'state', 'logs', 'work', 'cache', 'vault']) {
    fs.mkdirSync(path.join(target, sub), {recursive: true});
  }
  writeJsonExclusive(path.join(target, 'initializing.json'), {
    version: 1,
    mode: 'new-instance',
    nonce,
    project: opts.project,
    projectId,
  });

  fs.mkdirSync(projectDir, {recursive: true});
  const templateFiles = listFilesRecursive(TEMPLATE_ROOT);
  const subs = new Map([
    ['{{PROJECT_NAME}}', opts.project],
    ['{{PROJECT_DIR}}', projectDir],
    ['{{VAULT_ROOT}}', vault],
  ]);
  for (const file of templateFiles) {
    let text = fs.readFileSync(file.full, 'utf8').replace(/^\uFEFF/, '');
    for (const [k, v] of subs) text = text.split(k).join(v);
    const relPosix = file.rel.split(path.sep).join('/');
    if (/^Entities\/[^/]+\.md$/.test(relPosix)) {
      text = text.split('{{ENTITY_ID}}').join(randomUUID());
    }
    if (text.includes('{{')) {
      throw new Error(`Unresolved template placeholder in ${relPosix}`);
    }
    writeUtf8Exclusive(path.join(projectDir, file.rel), text);
  }

  const manifestPath = path.join(projectDir, '.cohavero', 'project.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  manifest.projectId = projectId;
  manifest.name = opts.project;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const configPath = path.join(target, 'config.json');
  const cfg = {
    runtime: path.join(target, 'state'),
    databasePath: path.join(target, 'data', 'workspace.sqlite'),
    attachmentsPath: path.join(target, 'data', 'attachments'),
    logsPath: path.join(target, 'logs'),
    work: path.join(target, 'work'),
    cache: path.join(target, 'cache'),
    projects: vault,
    kit: SCRIPTS_DIR,
    userRoot: path.resolve(opts.userRoot),
    node: nodePath,
    python: pythonPath,
    powershell: powershellPath,
    codex: codexPath,
    claude: claudePath,
    gemini: geminiPath,
    geminiProfiles: [],
    assets:
      !fs.existsSync(path.join(REPO_ROOT, 'dist', 'index.html')) &&
      fs.existsSync(path.join(REPO_ROOT, 'web', 'index.html'))
        ? path.join(REPO_ROOT, 'web')
        : path.join(REPO_ROOT, 'dist'),
    host: opts.host,
    port: opts.port,
    managerPort: opts.managerPort,
    localHostId: opts.localHostId.trim(),
    localHostLabel: opts.localHostLabel.trim(),
    ...(opts.ownerLanguage.trim() ? {ownerLanguage: opts.ownerLanguage.trim()} : {}),
    dispatcherEnabled: false,
    engineUpdatesEnabled: false,
    backupScheduleEnabled: false,
    testMode: false,
  };
  writeJsonExclusive(configPath, cfg);

  const projectMap = [
    '# Projects',
    '',
    '| Project | Status | Description |',
    '|---|---|---|',
    `| [[Projects/${opts.project}/Handoff|${opts.project}]] | active | Starter project |`,
    '',
  ].join('\n');
  writeUtf8Exclusive(path.join(vault, 'PROJECT-MAP.md'), projectMap);

  const tsxLoaderPath = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  if (!fs.existsSync(tsxLoaderPath)) {
    throw new Error('Dependencies are not installed (missing node_modules/tsx). Run `npm ci` first.');
  }
  const tsxLoaderUrl = pathToFileURL(tsxLoaderPath).href;
  const bootstrapEnv = {
    ...process.env,
    AW_ROOT: target,
    AW_CONFIG: configPath,
    TSX_DISABLE_CACHE: '1',
    NODE_DISABLE_COMPILE_CACHE: '1',
    TEMP: cfg.cache,
    TMP: cfg.cache,
    TMPDIR: cfg.cache,
  };
  const proc = spawnSync(
    nodePath,
    ['--import', tsxLoaderUrl, path.join(SCRIPTS_DIR, 'initialize-starter-database.ts'), target, nonce],
    {cwd: target, env: bootstrapEnv, windowsHide: true, encoding: 'utf8', timeout: 60_000},
  );
  if (proc.error) throw proc.error;
  if (proc.status !== 0) {
    throw new Error(
      `Canonical database initialization failed (exit ${proc.status}). Evidence was preserved in ${target}; choose a fresh empty directory after fixing the cause.\n${(proc.stderr || proc.stdout || '').trim()}`,
    );
  }
  const databaseBootstrap = JSON.parse(proc.stdout.trim());
  if (databaseBootstrap.canonical !== true || databaseBootstrap.messages !== 0) {
    throw new Error('Canonical database readback verification failed.');
  }

  const receipt = {
    version: 1,
    instanceRoot: target,
    config: configPath,
    projects: vault,
    projectId,
    project: opts.project,
    createdAt: new Date().toISOString(),
    servicesStarted: false,
    profilesCopied: false,
    templateFiles: templateFiles.length,
    canonicalDatabase: databaseBootstrap,
  };
  writeJsonExclusive(path.join(target, 'initialization.json'), receipt);
  return receipt;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseInitArgs(process.argv.slice(2));
    if (opts.help) {
      usage();
      process.exit(0);
    }
    const receipt = initInstance(opts);
    if (opts.jsonOnly) {
      console.log(JSON.stringify(receipt, null, 2));
    } else {
      console.log(`Cohavero instance initialized at: ${receipt.instanceRoot}`);
      console.log(`  Config:  ${receipt.config}`);
      console.log(`  Project: ${receipt.project} (${receipt.projectId})`);
      console.log(`  DB:      ${receipt.canonicalDatabase.database}`);
      console.log('');
      console.log('Next step:');
      console.log(`  npm start -- --dir "${receipt.instanceRoot}"`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
