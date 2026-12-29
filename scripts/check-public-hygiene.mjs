#!/usr/bin/env node
/**
 * Public repository hygiene gate for Cohavero.
 * Contains only generic rules (zero private denylist literals).
 *
 * Modes:
 *   --ref <git-ref>          Inspect files by exact Git OID from <git-ref> (default: HEAD).
 *   --working-tree           Inspect tracked + untracked non-ignored files in working tree.
 *   --allow-ignored-link <name>  Allow an ignored, untracked root link (repeatable).
 *   --dir <path>             Inspect an unpacked directory (source ZIP, dist/, release).
 *   --manifest <json-path>   Optional expected file list when scanning --dir without .git.
 *   --check-dashes           Fail on em-dash / en-dash punctuation in public text files.
 *   --repo <path>            Git repository path (default: cwd).
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {capture} from './coverage-diff.mjs';

export const ALLOWED_RU_LOCALE_FILES = new Set([
  'ui/i18n/locales/ru/core.ts',
  'ui/i18n/locales/ru/dialogs.ts',
  'ui/i18n/locales/ru/extras.ts',
  'ui/i18n/locales/ru/panels.ts',
  'ui/i18n/locales/ru/secondary.ts',
  'ui/i18n/server-locales/ru.ts',
  'ui/i18n/help-locales/ru.ts',
]);

// Exact single-line syntactic allowlist for Russian locale metadata outside RU catalogs.
// Encoded via Unicode escapes so this gate script itself carries zero Cyrillic characters.
export const EXACT_CYRILLIC_LINE_ALLOWLIST = new Map([
  ['ui/i18n/registry.ts', /^\s*nativeName:\s*'\u0420\u0443\u0441\u0441\u043a\u0438\u0439',?\s*$/],
  ['ui/i18n/format.ts', /^\s*ru:\s*\['\u0411',\s*'\u041a\u0411',\s*'\u041c\u0411',\s*'\u0413\u0411'\],?\s*$/],
  [
    'ui/i18n/help-search.ts',
    /^\s*if\s*\(locale\s*===\s*'ru'\)\s*text\s*=\s*text\.replaceAll\('\u0451',\s*'\u0435'\);?\s*$/,
  ],
]);

const FORBIDDEN_BINARY_EXTENSIONS = new Set([
  '.sqlite',
  '.sqlite3',
  '.db',
  '.bundle',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.zst',
  '.7z',
  '.rar',
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.map',
  '.dmp',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
]);

const CYRILLIC_RE = /\p{Script=Cyrillic}/u;
const CYRILLIC_ESCAPE_RE = /\\u(?:04[0-9a-fA-F]{2}|\{0*4[0-9a-fA-F]{2}\})/;
const LONG_DASH_RE = /[\u2013\u2014]/;

// Generic personal-path patterns (no owner-specific names).
const PERSONAL_WIN_USER_RE = /C:[\\/]+Users[\\/]+(?!YourUser\b|example\b|user\b|test\b|runner\b|runneradmin\b|Public\b|Default\b)([A-Za-z0-9._-]+)/i;
const PERSONAL_DRIVE_RE = /\b([D-Z]):[\\/]+(?![\\/"'\s])/g;
const UNC_SHARE_RE = /(?:^|[\s"'`(=])\\\\(?!\?\\|\.\\|localhost\b|127\.0\.0\.1\b|example\.invalid\b)([A-Za-z0-9._-]{2,})\\([A-Za-z0-9._$-]+)/;
const POSIX_HOME_RE = /(?:^|[\s"'`(=])\/(?:Users|home)\/(?!youruser\b|user\b|example\b|runner\b|test\b)([A-Za-z0-9._-]+)/;

const SECRET_RULES = [
  {id: 'secret-private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/},
  {id: 'secret-github-token', re: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/},
  {id: 'secret-api-key', re: /\b(?:sk-proj-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/},
  {
    id: 'secret-url-userinfo',
    re: /https?:\/\/(?!user:pass@|alice:secret@|foo:bar@)[^\s/:@"'`]+:[^\s/@"'`]+@(?!localhost\b|127\.0\.0\.1\b|example\.(?:com|org|invalid)\b)/i,
  },
];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isPng(buf) {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function isIco(buf) {
  return buf.length >= 6 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00;
}

function isWoff2(buf) {
  return buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'wOF2';
}

function inspectPng(buf) {
  const issues = [];
  let offset = 8;
  let sawIend = false;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataEnd = offset + 8 + len;
    if (dataEnd + 4 > buf.length) {
      issues.push('truncated-png-chunk');
      break;
    }
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt' || type === 'eXIf') {
      issues.push(`png-metadata-chunk:${type}`);
    }
    offset = dataEnd + 4;
    if (type === 'IEND') {
      sawIend = true;
      if (offset < buf.length) {
        issues.push(`png-trailing-bytes:${buf.length - offset}`);
      }
      break;
    }
  }
  if (!sawIend) issues.push('png-missing-iend');
  return issues;
}

function isProbablyBinary(buf) {
  if (buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function decodeBackslashes(s) {
  return s.includes('\\\\') ? s.replace(/\\\\/g, '\\') : s;
}

function isSyntheticTestPathContext(relPath) {
  return relPath.startsWith('tests/') || relPath.endsWith('.test.ts') || relPath.endsWith('.test.mjs');
}

function inspectBuffer(relPath, buf, options, stats, findings) {
  const norm = relPath.replace(/\\/g, '/');
  const ext = path.extname(norm).toLowerCase();

  // Check path name itself for Cyrillic
  if (CYRILLIC_RE.test(norm)) {
    findings.push({rule: 'cyrillic-path', path: norm});
  }

  // Forbidden binary/artifact extensions
  if (FORBIDDEN_BINARY_EXTENSIONS.has(ext)) {
    findings.push({rule: 'forbidden-artifact-type', path: norm, detail: ext});
    stats.checkedBinaries++;
    return;
  }

  // Verify binary assets by format and metadata rather than skipping by extension
  if (isPng(buf)) {
    stats.checkedBinaries++;
    const issues = inspectPng(buf);
    for (const issue of issues) {
      findings.push({rule: 'png-hygiene', path: norm, detail: issue});
    }
    stats.verifiedAssets.push({path: norm, format: 'png', bytes: buf.length, sha256: sha256(buf)});
    return;
  }

  if (isProbablyBinary(buf)) {
    stats.checkedBinaries++;
    if (ext === '.ico' && isIco(buf)) {
      stats.verifiedAssets.push({path: norm, format: 'ico', bytes: buf.length, sha256: sha256(buf)});
      return;
    }
    if (ext === '.woff2' && isWoff2(buf)) {
      stats.verifiedAssets.push({path: norm, format: 'woff2', bytes: buf.length, sha256: sha256(buf)});
      return;
    }
    findings.push({rule: 'unverified-binary', path: norm, detail: ext || 'no-ext'});
    return;
  }

  // Decode UTF-8 strictly
  let text;
  try {
    text = new TextDecoder('utf-8', {fatal: true}).decode(buf);
  } catch {
    findings.push({rule: 'invalid-utf8', path: norm});
    return;
  }

  stats.scannedTextFiles++;
  const lines = text.split(/\r?\n/);
  const isRuLocaleFile = ALLOWED_RU_LOCALE_FILES.has(norm);
  const allowedLineRe = EXACT_CYRILLIC_LINE_ALLOWLIST.get(norm) || null;
  const isGateScript = norm === 'scripts/check-public-hygiene.mjs';
  const isTestFile = isSyntheticTestPathContext(norm);

  let cyrillicHits = 0;
  let dashHits = 0;
  let pathHits = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineNo = i + 1;

    // 1. Cyrillic check (direct script or \u04xx escapes)
    if (!isRuLocaleFile && !isGateScript && cyrillicHits < 5) {
      const hasDirect = CYRILLIC_RE.test(rawLine);
      const hasEscaped = CYRILLIC_ESCAPE_RE.test(rawLine);
      if (hasDirect || hasEscaped) {
        const permitted = hasDirect && !hasEscaped && allowedLineRe && allowedLineRe.test(rawLine);
        if (!permitted) {
          findings.push({
            rule: hasEscaped ? 'cyrillic-escape' : 'cyrillic',
            path: norm,
            line: lineNo,
          });
          cyrillicHits++;
        }
      }
    }

    // 2. Optional long-dash style check (OSS prose style without em/en dashes across all text catalogs)
    if (options.checkDashes && !isGateScript && dashHits < 5) {
      if (LONG_DASH_RE.test(rawLine)) {
        findings.push({rule: 'long-dash', path: norm, line: lineNo});
        dashHits++;
      }
    }

    // 3. Personal/host-specific filesystem paths (skip synthetic unit test path fixtures)
    if (!isTestFile && !isGateScript && pathHits < 5) {
      const normLine = decodeBackslashes(rawLine);
      if (PERSONAL_WIN_USER_RE.test(normLine)) {
        findings.push({rule: 'personal-win-user-path', path: norm, line: lineNo});
        pathHits++;
      } else if (UNC_SHARE_RE.test(normLine)) {
        findings.push({rule: 'unc-path', path: norm, line: lineNo});
        pathHits++;
      } else if (POSIX_HOME_RE.test(normLine)) {
        findings.push({rule: 'personal-posix-home-path', path: norm, line: lineNo});
        pathHits++;
      } else {
        PERSONAL_DRIVE_RE.lastIndex = 0;
        const m = PERSONAL_DRIVE_RE.exec(normLine);
        if (m) {
          findings.push({rule: 'non-portable-drive-path', path: norm, line: lineNo, detail: `${m[1]}:`});
          pathHits++;
        }
      }
    }

    // 4. Secret / credential patterns (always active, even in RU locales and tests except gate script)
    if (!isGateScript) {
      for (const sRule of SECRET_RULES) {
        if (sRule.re.test(rawLine)) {
          findings.push({rule: sRule.id, path: norm, line: lineNo});
          break;
        }
      }
    }
  }
}

function git(repoPath, args, encoding = 'utf8') {
  const command = ['-C', repoPath, ...args];
  try {
    return execFileSync('git', command, {encoding, maxBuffer: 256 * 1024 * 1024});
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    // Restricted workers may require file-backed output for Git blobs too.
    const result = capture('git', command, repoPath, encoding === 'buffer' ? null : encoding);
    if (result.exitCode !== 0) throw new Error('Cannot read Git reference');
    return result.stdout;
  }
}

export function scanGitRef(repoPath, ref = 'HEAD', options = {}) {
  const root = path.resolve(repoPath);
  const resolvedOid = git(root, ['rev-parse', '--verify', ref]).trim();
  const treeOid = git(root, ['rev-parse', `${resolvedOid}^{tree}`]).trim();
  const rawList = git(root, ['ls-tree', '-r', '-z', resolvedOid]);
  const entries = rawList.split('\0').filter(Boolean);

  const findings = [];
  const stats = {
    mode: 'git-ref',
    repoPath: root,
    ref,
    resolvedOid,
    treeOid,
    totalEntries: 0,
    scannedTextFiles: 0,
    checkedBinaries: 0,
    skippedEntries: 0,
    verifiedAssets: [],
  };

  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const header = entry.slice(0, tab);
    const relPath = entry.slice(tab + 1);
    const parts = header.split(/\s+/);
    const mode = parts[0];
    const type = parts[1];
    const oid = parts[2];
    stats.totalEntries++;
    if (mode === '120000') {
      findings.push({rule: 'symlink-in-repo', path: relPath});
      continue;
    }
    if (type !== 'blob') {
      stats.skippedEntries++;
      continue;
    }
    const buf = git(root, ['cat-file', 'blob', oid], 'buffer');
    inspectBuffer(relPath, buf, options, stats, findings);
  }

  return {ok: findings.length === 0, stats, findings};
}

function ignoredLinkName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(name) || name === '.' || name === '..') {
    throw new Error('Invalid ignored link name');
  }
  return name;
}

// Only untracked discovery may use these pathspecs. A directory-only ignore
// rule can match the trailing slash even when Git lists the link itself.
export function ignoredLinkExclusions(root, tracked, names = []) {
  if (!Array.isArray(names)) throw new Error('Expected an array of ignored link names');
  const excludes = [];
  for (const name of new Set(names)) {
    ignoredLinkName(name);
    if (tracked.some(file => file === name || file.startsWith(name + '/'))) continue;
    if (!fs.lstatSync(path.join(root, name), {throwIfNoEntry: false})?.isSymbolicLink()) continue;
    if (capture('git', ['-C', root, 'check-ignore', '-q', '--', name + '/'], root).exitCode === 0) {
      excludes.push(':(exclude,top,literal)' + name);
    }
  }
  return excludes;
}

export function scanWorkingTree(repoPath, options = {}) {
  const root = path.resolve(repoPath);
  // Use the worker's file-backed capture because restricted Windows workers can deny pipes.
  function list(...args) {
    const {exitCode, stdout} = capture('git', ['-C', root, 'ls-files', ...args], root);
    if (exitCode !== 0) throw new Error('Cannot list working tree files');
    return stdout.split('\0').filter(Boolean);
  }
  // Keep the entire index. With core.symlinks=false a 120000 entry may
  // appear on disk as a regular file containing the link target.
  const links = new Set();
  const cached = list('--cached', '-z', '--stage').map(entry => {
    const file = entry.slice(entry.indexOf('\t') + 1);
    if (entry.startsWith('120000 ')) links.add(file);
    return file;
  });
  const excludes = ignoredLinkExclusions(root, cached, options.allowIgnoredLinks);
  const others = list('--others', '--exclude-standard', '-z', '--', '.', ...excludes);
  const entries = new Set([...cached, ...others]);
  const findings = [];
  const stats = {
    mode: 'working-tree',
    repoPath: root,
    totalEntries: entries.size,
    scannedTextFiles: 0,
    checkedBinaries: 0,
    skippedEntries: 0,
    verifiedAssets: [],
  };

  for (const relPath of entries) {
    if (links.has(relPath)) continue;
    // A tracked directory can be replaced by a link, and Git can list children of Windows junctions.
    let prefix = '';
    for (const part of relPath.split('/')) {
      prefix = prefix ? prefix + '/' + part : part;
      const full = path.join(root, prefix);
      const stat = fs.lstatSync(full, {throwIfNoEntry: false});
      if (stat?.isDirectory() && prefix !== relPath) continue;
      if (stat?.isSymbolicLink()) {
        links.add(prefix);
      } else if (stat?.isFile() && prefix === relPath) {
        inspectBuffer(relPath, fs.readFileSync(full), options, stats, findings);
      } else {
        // Deleted tracked files and non-regular entries have no working-tree contents to inspect.
        stats.skippedEntries++;
      }
      break;
    }
  }
  for (const link of links) findings.push({rule: 'symlink-in-repo', path: link});
  return {ok: findings.length === 0, stats, findings};
}

export function scanDirectoryTree(dirPath, options = {}) {
  const root = path.resolve(dirPath);
  const findings = [];
  const stats = {
    mode: 'dir',
    dirPath: root,
    totalEntries: 0,
    scannedTextFiles: 0,
    checkedBinaries: 0,
    skippedEntries: 0,
    verifiedAssets: [],
  };
  const seenFiles = [];

  function walk(cur) {
    for (const ent of fs.readdirSync(cur, {withFileTypes: true})) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(cur, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (ent.isSymbolicLink()) {
        findings.push({rule: 'symlink-in-dir', path: rel});
        stats.totalEntries++;
        continue;
      }
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!ent.isFile()) {
        stats.skippedEntries++;
        continue;
      }
      stats.totalEntries++;
      seenFiles.push(rel);
      const buf = fs.readFileSync(full);
      inspectBuffer(rel, buf, options, stats, findings);
    }
  }

  walk(root);

  if (options.manifestPath) {
    const expected = JSON.parse(fs.readFileSync(options.manifestPath, 'utf8'));
    if (!Array.isArray(expected)) {
      throw new Error('Manifest must be a JSON array of relative paths');
    }
    const expSet = new Set(expected.map((p) => String(p).replace(/\\/g, '/')));
    const actSet = new Set(seenFiles);
    for (const p of expSet) {
      if (!actSet.has(p)) findings.push({rule: 'manifest-missing-file', path: p});
    }
    for (const p of actSet) {
      if (!expSet.has(p)) findings.push({rule: 'manifest-unexpected-file', path: p});
    }
  }

  return {ok: findings.length === 0, stats, findings};
}

function parseArgs(argv) {
  const opts = {
    repo: process.cwd(),
    ref: 'HEAD',
    dir: null,
    manifestPath: null,
    checkDashes: false,
    workingTree: false,
    allowIgnoredLinks: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo' && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (a === '--ref' && argv[i + 1]) opts.ref = argv[++i];
    else if (a === '--dir' && argv[i + 1]) opts.dir = path.resolve(argv[++i]);
    else if (a === '--manifest' && argv[i + 1]) opts.manifestPath = path.resolve(argv[++i]);
    else if (a === '--check-dashes') opts.checkDashes = true;
    else if (a === '--working-tree') opts.workingTree = true;
    else if (a === '--allow-ignored-link') opts.allowIgnoredLinks.push(ignoredLinkName(argv[++i]));
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = opts.dir
      ? scanDirectoryTree(opts.dir, opts)
      : opts.workingTree
        ? scanWorkingTree(opts.repo, opts)
        : scanGitRef(opts.repo, opts.ref, opts);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}
