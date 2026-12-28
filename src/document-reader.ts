import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {getLoadedConfigFile, normalizeValidatedLocalRoot, workspaceDatabase, type Config} from './config.ts';
import {entities} from './catalog.ts';
import {contentDatabasePath} from './content-storage.ts';
import {coldDatabasePath} from './cold-history.ts';
import {
  DOCUMENT_DOWNLOAD_TOO_LARGE,
  DOCUMENT_IMAGE_EXTS,
  isTextDocumentFileName,
  parseDocumentLineFragment,
  splitDocumentTargetFragment,
  stripInvisibleUrlChars,
} from './document-links.ts';
import {loadValidatedStoragePaths} from './storage-routing.ts';

const projectHash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
export const PROTECTED_PROJECT_SEGMENT =
  /^(?:secrets?|private|credentials|\.(?:codex|claude).*)$/i;
export const SENSITIVE_PROJECT_FILE =
  /(^|[\\/])(?:auth\.json|\.credentials\.json|credentials(?:\.[^\\/]+)?|secrets?(?:\.[^\\/]+)?|\.env(?:\.[^\\/]+)?|\.npmrc|\.pypirc|\.netrc|[^\\/]+\.(?:pem|pfx|key|kdbx))$/i;
const skippedProjectEntry =
  /^(?:node_modules|\.git|\.svn|\.hg|\.obsidian|_archive|dist|build|target|vendor|bin|obj|__pycache__|\.venv|venv|Private|secrets?|credentials|\.(?:codex|claude).*)$/i;

export const DOCUMENT_TEXT_MAX_BYTES = 1024 * 1024;
export const DOCUMENT_DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;
export const DOCUMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_DIRECTORY_MAX_ENTRIES = 500;
export const DOCUMENT_PATH_MAX_CHARS = 4096;
export const DOCUMENT_LITERAL_TARGET_MAX_CHARS = 16384;
const DOCUMENT_LINK_ERROR_MSG = 'Symbolic links and reparse points are not accessible in project preview.';

export interface DocumentDirectoryEntry {
  name: string;
  path: string;
  target: string;
  kind: 'directory' | 'file';
  size?: number;
  previewKind?: 'image' | 'text' | 'download';
}

export class DocumentReadError extends Error {
  readonly code: string;
  readonly status: number;
  readonly errorKey: string;
  readonly errorParams: Record<string, never>;
  readonly localPath?: string;
  readonly downloadable?: boolean;
  constructor(
    message: string,
    opts: {code: string; status?: number; localPath?: string; downloadable?: boolean},
  ) {
    super(message);
    this.name = 'DocumentReadError';
    this.code = opts.code;
    this.status = opts.status ?? 400;
    this.errorKey = 'document.' + opts.code;
    this.errorParams = {};
    if (opts.localPath) this.localPath = opts.localPath;
    if (opts.downloadable) this.downloadable = true;
  }
}

function withinDir(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function samePathNormalized(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function hasSymlinkFromFsRoot(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const fsRoot = path.parse(resolved).root;
  let cursor = fsRoot;
  for (const part of resolved.slice(fsRoot.length).split(/[\\/]/).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) return true;
    } catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return false;
      return true;
    }
  }
  return false;
}

export function safeProjectFile(root: string, relative: string, allowMissing = false) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || /[\0:]/.test(relative)) {
    throw new DocumentReadError('A relative project file path is required', {code: 'relative', status: 400});
  }
  const resolvedRoot = path.resolve(root);
  if (hasSymlinkFromFsRoot(resolvedRoot)) {
    throw new DocumentReadError('This file is not accessible in project preview', {code: 'DOCUMENT_UNAVAILABLE', status: 400});
  }
  const base = fs.realpathSync(resolvedRoot),
    file = path.resolve(base, relative);
  if (base.split(/[\\/]/).some((x) => PROTECTED_PROJECT_SEGMENT.test(x))) {
    throw new DocumentReadError('This file is not accessible in project preview', {code: 'DOCUMENT_UNAVAILABLE', status: 400});
  }
  const allowed = (p: string) =>
    withinDir(base, p) &&
    !SENSITIVE_PROJECT_FILE.test(path.relative(base, p)) &&
    !path.relative(base, p).split(/[\\/]/).some((x) => skippedProjectEntry.test(x)) &&
    !p.split(/[\\/]/).some((x) => PROTECTED_PROJECT_SEGMENT.test(x));
  if (!allowed(file)) {
    throw new DocumentReadError('This file is not accessible in project preview', {code: 'DOCUMENT_UNAVAILABLE', status: 400});
  }
  let ancestor = file;
  if (allowMissing)
    while (!fs.existsSync(ancestor) && ancestor !== base) ancestor = path.dirname(ancestor);
  const real = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, file));
  if (!allowed(real)) {
    throw new DocumentReadError('File is outside the working directory', {code: 'outside', status: 400});
  }
  if ((!allowMissing || fs.existsSync(real)) && !fs.statSync(real).isFile()) throw documentNotFile();
  return real;
}

export function listProjectFiles(root: string, query = '', limit = 300) {
  const result: any[] = [],
    todo = [''];
  let examined = 0,
    truncated = false;
  const base = fs.realpathSync(root);
  while (todo.length && examined < 5000 && result.length < limit) {
    const dir = todo.shift()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(path.join(base, dir), {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++examined > 5000) {
        truncated = true;
        break;
      }
      const rel = path.join(dir, entry.name);
      if (skippedProjectEntry.test(entry.name) || SENSITIVE_PROJECT_FILE.test(rel) || entry.isSymbolicLink())
        continue;
      if (entry.isDirectory()) {
        if (rel.split(path.sep).length < 8) todo.push(rel);
        else truncated = true;
        continue;
      }
      if (!entry.isFile() || !rel.toLocaleLowerCase().includes(query.toLocaleLowerCase())) continue;
      try {
        const stat = fs.statSync(path.join(base, rel));
        result.push({
          path: rel.replaceAll('\\', '/'),
          name: entry.name,
          size: stat.size,
          text: isTextDocumentFileName(entry.name),
        });
      } catch {}
      if (result.length >= limit) {
        truncated = true;
        break;
      }
    }
  }
  return {files: result, truncated: truncated || todo.length > 0};
}

class BinaryProjectFileError extends DocumentReadError {
  constructor(message = 'Binary file') {
    super(message, {code: 'binary', status: 400});
    this.name = 'BinaryProjectFileError';
  }
}
const strictUtf8Decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

/** Read bounded UTF-8 text from a single verified open file descriptor; rejects growth over limit or TOCTOU identity drift. */
export function readBoundedTextDescriptor(
  real: string,
  maxBytes = DOCUMENT_TEXT_MAX_BYTES,
  readChunk: (fd: number, buf: Buffer, offset: number, length: number, position: number | null) => number = fs.readSync,
): {bytes: Buffer; text: string; sha256: string; size: number} {
  let initial: fs.BigIntStats;
  try {
    initial = fs.lstatSync(real, {bigint: true});
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw documentNotFound();
    throw new DocumentReadError('Could not read the file.', {code: 'DOCUMENT_READ_FAILED', status: 400});
  }
  if (initial.isSymbolicLink()) throw documentChanged();
  if (!initial.isFile()) throw documentNotFile();
  let fd: number;
  try {
    fd = fs.openSync(real, 'r');
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw documentNotFound();
    throw new DocumentReadError('Could not read the file.', {code: 'DOCUMENT_READ_FAILED', status: 400});
  }
  try {
    const before = fs.fstatSync(fd, {bigint: true});
    if (!before.isFile()) throw documentNotFile();
    if (!sameDocument(initial, before)) throw documentChanged();
    if (before.size > BigInt(maxBytes)) {
      throw new DocumentReadError(
        'Text preview supports files up to 1 MB; open or attach the full file instead',
        {code: 'textSize', status: 400, downloadable: before.size <= BigInt(DOCUMENT_DOWNLOAD_MAX_BYTES)},
      );
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const remainingPlusOne = maxBytes - total + 1;
      const want = Math.min(scratch.length, remainingPlusOne);
      const n = readChunk(fd, scratch, 0, want, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        const current = fs.fstatSync(fd, {bigint: true});
        throw new DocumentReadError(
          'Text preview supports files up to 1 MB; open or attach the full file instead',
          {code: 'textSize', status: 400, downloadable: current.size <= BigInt(DOCUMENT_DOWNLOAD_MAX_BYTES)},
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const handle = fs.fstatSync(fd, {bigint: true});
    let after: fs.BigIntStats;
    try {
      after = fs.lstatSync(real, {bigint: true});
    } catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw documentChanged();
      throw new DocumentReadError('Could not read the file.', {code: 'DOCUMENT_READ_FAILED', status: 400});
    }
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      BigInt(total) !== handle.size ||
      !sameDocument(before, handle) ||
      !sameDocument(before, after)
    ) {
      throw documentChanged();
    }
    const bytes = chunks.length === 1 ? chunks[0] : chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
    if (bytes.includes(0)) throw new BinaryProjectFileError('Binary file');
    let text: string;
    try {
      text = strictUtf8Decoder.decode(bytes);
    } catch {
      throw new BinaryProjectFileError('Binary file');
    }
    return {bytes, text, sha256: projectHash(bytes), size: bytes.length};
  } finally {
    fs.closeSync(fd);
  }
}

export function previewProjectFile(root: string, relative: string) {
  const file = safeProjectFile(root, relative);
  if (!isTextDocumentFileName(path.basename(file))) {
    throw new DocumentReadError('Only download is available for this format', {code: 'download', status: 400});
  }
  const {text, sha256, size} = readBoundedTextDescriptor(file);
  return {
    path: relative,
    text,
    sha256,
    size,
  };
}

export function detectRasterImageMime(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

export const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

export function isProtectedPath(root: string, file: string) {
  const rel = path.relative(root, file);
  return file.split(/[\\/]/).some(p => PROTECTED_PROJECT_SEGMENT.test(p)) || SENSITIVE_PROJECT_FILE.test(rel);
}

const INTERNAL_WORK_SUBDIRS = ['backup-exports', 'profile-transfers', 'attachments'] as const;
const INTERNAL_WORK_SUBDIRS_SET = new Set<string>(INTERNAL_WORK_SUBDIRS);
const DIRECTORY_NAME_COLLATOR = new Intl.Collator('en', {numeric: true, sensitivity: 'base'});

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeNameKey(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

export function encodeLiteralDocumentTarget(absPath: string): string {
  const url = pathToFileURL(absPath);
  url.search = '?literal=1';
  return url.href;
}

function encodeSupportedLiteralTarget(absPath: string): string | null {
  if (!absPath || absPath.length > DOCUMENT_PATH_MAX_CHARS) return null;
  const encoded = encodeLiteralDocumentTarget(absPath);
  return encoded.length <= DOCUMENT_LITERAL_TARGET_MAX_CHARS ? encoded : null;
}

function hasSkippedRelativeSegment(relative: string): boolean {
  return Boolean(relative) && relative.split(/[\\/]/).some((seg) => skippedProjectEntry.test(seg));
}

function mapDirectoryFsError(e: any, targetPath: string): DocumentReadError {
  let swappedLink = false;
  try { swappedLink = fs.lstatSync(targetPath).isSymbolicLink(); } catch { /* ignore */ }
  if (swappedLink || pathHasSymlinkSegment(targetPath)) {
    return new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
  if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return documentChanged();
  return new DocumentReadError('Could not read the file.', {code: 'DOCUMENT_READ_FAILED', status: 400});
}

export function isInternalWorkPath(cfg: Pick<Config, 'work'>, file: string): boolean {
  const workRoot = path.resolve(cfg.work);
  const resolved = path.resolve(file);
  if (!within(workRoot, resolved)) return false;
  const rel = path.relative(workRoot, resolved);
  if (!rel) return false;
  const firstSegment = rel.split(/[\\/]/)[0]?.toLowerCase() || '';
  return INTERNAL_WORK_SUBDIRS_SET.has(firstSegment);
}

interface InternalAppPathMatcher {
  cfgDirNorm?: string;
  cfgPrefixNorm?: string;
  exactFiles: Set<string>;
  exactRawFiles: string[];
  internalDirs: string[];
}

function createInternalAppPathMatcher(cfg: Config): InternalAppPathMatcher {
  const exactFiles = new Set<string>();
  const exactRawFiles: string[] = [];
  const addExact = (p: string) => {
    const resolved = path.resolve(p);
    const key = normalizePathKey(resolved);
    if (exactFiles.has(key)) return;
    exactFiles.add(key);
    exactRawFiles.push(resolved);
  };
  let cfgDirNorm: string | undefined;
  let cfgPrefixNorm: string | undefined;
  const loadedConfig = getLoadedConfigFile(cfg);
  if (loadedConfig) {
    const cfgResolved = path.resolve(loadedConfig);
    addExact(cfgResolved);
    cfgDirNorm = normalizePathKey(path.dirname(cfgResolved));
    cfgPrefixNorm = normalizeNameKey(path.basename(cfgResolved)) + '.';
  }
  const addSqlite = (dbFile: string) => {
    const resolved = path.resolve(dbFile);
    for (const suffix of ['', '-wal', '-shm', '-journal']) addExact(resolved + suffix);
  };
  let eventBodiesDir: string | null = null;
  if (cfg.databasePath || cfg.runtime) {
    const mainDb = path.resolve(workspaceDatabase(cfg));
    const dbDir = path.dirname(mainDb);
    addSqlite(mainDb);
    addSqlite(contentDatabasePath(mainDb));
    addSqlite(coldDatabasePath(mainDb));
    addSqlite(path.join(dbDir, 'search-index.sqlite'));
    const historyCatalogPath =
      typeof cfg.historyCatalog === 'string' && cfg.historyCatalog.trim()
        ? cfg.historyCatalog.trim()
        : path.join(dbDir, 'history-catalog.sqlite');
    addSqlite(historyCatalogPath);
    eventBodiesDir = path.join(dbDir, 'event-bodies');
  }
  if (cfg.searchDatabasePath && cfg.searchDatabasePath !== ':memory:') {
    addSqlite(cfg.searchDatabasePath);
  }
  if (cfg.tlsKey) addExact(cfg.tlsKey);
  if (cfg.quotaStateFile) addExact(cfg.quotaStateFile);

  const projectsRoot = path.resolve(cfg.projects);
  const workRoot = path.resolve(cfg.work);
  const effectiveAttachmentsDir =
    typeof cfg.attachmentsPath === 'string' && cfg.attachmentsPath.trim()
      ? path.resolve(cfg.attachmentsPath.trim())
      : typeof cfg.work === 'string' && cfg.work.trim()
        ? path.resolve(cfg.work, 'attachments')
        : null;
  const internalDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const rawDir of [
    cfg.runtime,
    cfg.logsPath,
    cfg.attachmentsPath,
    effectiveAttachmentsDir,
    cfg.cache,
    eventBodiesDir,
  ]) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
    const dir = path.resolve(rawDir);
    const key = normalizePathKey(dir);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    // Only treat as internal app storage when distinct from (and not an ancestor of) projects/work.
    if (within(dir, projectsRoot) || within(dir, workRoot)) continue;
    internalDirs.push(dir);
  }
  return {cfgDirNorm, cfgPrefixNorm, exactFiles, exactRawFiles, internalDirs};
}

function matchesInternalAppPath(matcher: InternalAppPathMatcher, file: string): boolean {
  const resolved = path.resolve(file);
  if (matcher.exactFiles.has(normalizePathKey(resolved))) return true;
  if (matcher.cfgDirNorm && matcher.cfgPrefixNorm) {
    if (normalizePathKey(path.dirname(resolved)) === matcher.cfgDirNorm) {
      if (normalizeNameKey(path.basename(resolved)).startsWith(matcher.cfgPrefixNorm)) return true;
    }
  }
  for (const dir of matcher.internalDirs) {
    if (within(dir, resolved)) return true;
  }
  return false;
}

function isInternalAppPath(cfg: Config, file: string): boolean {
  return matchesInternalAppPath(createInternalAppPathMatcher(cfg), file);
}

function normalizeConfiguredExtraRoots(candidates: unknown[]): string[] {
  const out: string[] = [];
  for (const raw of candidates) {
    const resolved = normalizeValidatedLocalRoot(raw);
    if (!resolved) continue;
    if (resolved.split(/[\\/]/).some((seg) => PROTECTED_PROJECT_SEGMENT.test(seg))) continue;
    out.push(resolved);
  }
  return [...new Set(out)];
}

function collectAuditAllowedRoots(cfg: Config, project?: string, entityNames?: string[]): string[] {
  const map = cfg.auditAllowedWorkdirs;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  const raw: unknown[] = [];
  if (!project) {
    for (const list of Object.values(map)) {
      if (Array.isArray(list)) raw.push(...list);
    }
  } else {
    const wanted = new Set<string>([project.toLowerCase()]);
    for (const ent of entityNames || []) {
      wanted.add(`${project}/${ent}`.toLowerCase());
    }
    for (const [key, list] of Object.entries(map)) {
      if (wanted.has(key.toLowerCase()) && Array.isArray(list)) {
        raw.push(...list);
      }
    }
  }
  return normalizeConfiguredExtraRoots(raw);
}

function collectDocumentAllowedRoots(cfg: Config): string[] {
  if (!Array.isArray(cfg.documentAllowedRoots)) return [];
  return normalizeConfiguredExtraRoots(cfg.documentAllowedRoots);
}

function pathHasSymlinkSegment(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const fsRoot = path.parse(resolved).root;
  let cursor = fsRoot;
  for (const part of resolved.slice(fsRoot.length).split(/[\\/]/).filter(Boolean)) {
    cursor = path.join(cursor, part);
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) return true;
    } catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return false;
      return true;
    }
  }
  return false;
}

/** Uniformly reject any symlink/junction along the entire path from filesystem root BEFORE resolving or probing its target. */
export function rejectSymlinkPath(targetPath: string) {
  const resolved = path.resolve(targetPath);
  const fsRoot = path.parse(resolved).root;
  let cursor = fsRoot;
  for (const part of resolved.slice(fsRoot.length).split(/[\\/]/).filter(Boolean)) {
    cursor = path.join(cursor, part);
    let st: fs.Stats;
    try { st = fs.lstatSync(cursor); }
    catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return;
      throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
    }
    if (st.isSymbolicLink()) {
      throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
    }
  }
}

/** Verify the physical identity of an existing root directory matches its lexical boundary and never enters a protected segment. */
export function verifyPhysicalRootBoundary(root: string) {
  const resolved = path.resolve(root);
  rejectSymlinkPath(resolved);
  if (!fs.existsSync(resolved)) return;
  let realRoot: string;
  try { realRoot = fs.realpathSync(resolved); }
  catch {
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
  if (realRoot.split(/[\\/]/).some(p => PROTECTED_PROJECT_SEGMENT.test(p))) {
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
  if (process.platform === 'win32') {
    if (!resolved.includes('~') && realRoot.toLowerCase() !== resolved.toLowerCase()) {
      throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
    }
  } else if (realRoot !== resolved) {
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
}

function resolveDocumentTarget(cfg: Config, target: string, project = '', base = '') {
  if (!target || target.length > DOCUMENT_LITERAL_TARGET_MAX_CHARS || /[\0\r\n]/.test(target)) {
    throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
  }
  let value = '';
  let fragment = '';
  let line = 0;
  let literalHandled = false;
  if (/^file:/i.test(target)) {
    let url: URL | null = null;
    try { url = new URL(target); } catch { url = null; }
    if (url && url.protocol === 'file:' && url.search === '?literal=1') {
      if (url.username || url.password) {
        throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
      }
      if (url.hostname) {
        throw new DocumentReadError('Network files are not accessible in document preview', {code: 'network', status: 400});
      }
      if (url.hash) {
        if (url.hash.length > DOCUMENT_PATH_MAX_CHARS) {
          throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
        }
        try { fragment = stripInvisibleUrlChars(decodeURIComponent(url.hash.slice(1))).trim(); } catch {
          throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
        }
        line = parseDocumentLineFragment(fragment);
      }
      const cleanUrl = new URL(url.href);
      cleanUrl.search = '';
      cleanUrl.hash = '';
      try {
        value = fileURLToPath(cleanUrl);
      } catch {
        throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
      }
      if (!value || value.length > DOCUMENT_PATH_MAX_CHARS || /[\0\r\n]/.test(value)) {
        throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
      }
      if (/^(?:\\\\|\/\/)/.test(value)) {
        throw new DocumentReadError('Network files are not accessible in document preview', {code: 'network', status: 400});
      }
      literalHandled = true;
    }
  }
  if (!literalHandled) {
    if (target.length > DOCUMENT_PATH_MAX_CHARS) {
      throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
    }
    const cleaned = stripInvisibleUrlChars(target).trim();
    if (!cleaned) throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
    const {rawPath, rawFragment} = splitDocumentTargetFragment(cleaned);
    if (rawFragment) {
      try { fragment = stripInvisibleUrlChars(decodeURIComponent(rawFragment)).trim(); } catch {
        throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
      }
    }
    if (/^file:/i.test(rawPath)) {
      let url: URL;
      try { url = new URL(rawPath); } catch {
        throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
      }
      if (url.hostname) {
        throw new DocumentReadError('Network files are not accessible in document preview', {code: 'network', status: 400});
      }
      try { value = stripInvisibleUrlChars(decodeURIComponent(url.pathname)).trim(); } catch {
        throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
      }
    } else {
      try { value = stripInvisibleUrlChars(decodeURIComponent(rawPath)).trim(); } catch {
        throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
      }
    }
    if (!value && !fragment) throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
    if (/[\0\r\n]/.test(value)) throw new DocumentReadError('Invalid document link', {code: 'link', status: 400});
    const suffix = value.match(/:(\d+)(?::\d+)?$/);
    const suffixLine = suffix?.[1] ? Number(suffix[1]) : 0;
    line = (Number.isSafeInteger(suffixLine) && suffixLine > 0 ? suffixLine : 0) || parseDocumentLineFragment(fragment);
    if (suffix) value = value.slice(0, suffix.index);
    if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
    if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
      throw new DocumentReadError('Not a project file link', {code: 'scheme', status: 400});
    }
    if (/^(?:\\\\|\/\/)/.test(value)) {
      throw new DocumentReadError('Network files are not accessible in document preview', {code: 'network', status: 400});
    }
  }
  // Fail closed before inspecting catalog or files whenever strict storage policy
  // verification fails (missing/tampered policy or unconfirmed restore staging).
  const storagePaths = loadValidatedStoragePaths(cfg);
  if (!storagePaths.ok && storagePaths.strictFailed) {
    throw new DocumentReadError(
      storagePaths.warning || `Strict storage policy verification failed (${storagePaths.reason})`,
      {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 503},
    );
  }
  const catalog = entities(cfg);
  // Human reports from the previous Vault layout are linked from current Docs.
  // Add only that archive, not other sibling folders such as RUN.
  // Allow the validated strict managed Work root when configured for this instance,
  // plus host-configured code roots from auditAllowedWorkdirs and documentAllowedRoots,
  // while keeping internal staging/state, protected segments, and symlink guards enforced.
  const managedWorkRoot =
    storagePaths.ok &&
    storagePaths.paths.mode === 'strict' &&
    (Boolean(cfg.storagePathsFile) || within(storagePaths.paths.work, path.resolve(cfg.work)))
      ? storagePaths.paths.work
      : null;
  const sharedRoots = [
    ...new Set([
      cfg.projects,
      path.join(path.dirname(cfg.projects), '_archive'),
      cfg.work,
      ...(managedWorkRoot ? [managedWorkRoot] : []),
      ...catalog.map(e => e.cwd),
      ...collectDocumentAllowedRoots(cfg),
    ]),
  ].map(p => path.resolve(p));
  const isAbsoluteTarget = path.isAbsolute(value);
  const projectEntries = project ? catalog.filter(e => e.project === project) : [];
  let effectiveRoots: string[];
  if (isAbsoluteTarget) {
    effectiveRoots = [...new Set([...sharedRoots, ...collectAuditAllowedRoots(cfg)])].map(p => path.resolve(p));
  } else if (project) {
    const scopedAuditRoots = collectAuditAllowedRoots(cfg, project, projectEntries.map(e => e.entity));
    effectiveRoots = [...new Set([...sharedRoots, ...scopedAuditRoots])].map(p => path.resolve(p));
  } else if (base && path.isAbsolute(base)) {
    // Relative link with base but no project: keep only audit roots that already contain the base document.
    const resolvedBase = path.resolve(base);
    const baseAuditRoots = collectAuditAllowedRoots(cfg).filter(r => within(r, resolvedBase));
    effectiveRoots = [...new Set([...sharedRoots, ...baseAuditRoots])].map(p => path.resolve(p));
  } else {
    effectiveRoots = sharedRoots;
  }
  const permitted = (file: string) => effectiveRoots.filter(root => within(root, file)).sort((a, b) => b.length - a.length);
  let file: string;
  if (isAbsoluteTarget) file = path.resolve(value);
  else if (base) {
    const resolvedBase = path.resolve(base);
    if (!path.isAbsolute(base) || !permitted(resolvedBase).length) {
      throw new DocumentReadError('Unknown source document directory', {code: 'base', status: 400});
    }
    rejectSymlinkPath(resolvedBase);
    file = value ? path.resolve(path.dirname(resolvedBase), value) : resolvedBase;
  } else {
    if (!project || /[\\/:]/.test(project) || project === '..' || !projectEntries.length) {
      throw new DocumentReadError('Project is unknown for relative link', {code: 'project', status: 400});
    }
    const projectsRoot = path.resolve(cfg.projects);
    const projectDirs = [...new Set(
      projectEntries.map(e => path.dirname(path.dirname(path.resolve(e.charter)))).filter(p => within(projectsRoot, p)),
    )];
    const primaryProjectDir = projectDirs[0] || path.join(cfg.projects, project);
    // Never probe disk existence for protected segments/sensitive names (avoids existence oracle).
    if (value.split(/[\\/]/).some(p => PROTECTED_PROJECT_SEGMENT.test(p)) || SENSITIVE_PROJECT_FILE.test(value)) {
      file = path.resolve(primaryProjectDir, value);
    } else {
      const projectAuditRoots = collectAuditAllowedRoots(cfg, project, projectEntries.map(e => e.entity));
      const searchRoots = [
        ...new Set([...projectDirs, ...projectEntries.map(e => e.cwd), ...projectAuditRoots]),
      ].map(p => path.resolve(p));
      const cleanRoots: string[] = [];
      let sawSymlinkRoot = false;
      for (const sr of searchRoots) {
        const candidate = path.resolve(sr, value);
        const candRoot = permitted(candidate)[0];
        const candRel = candRoot ? path.relative(candRoot, candidate) : '';
        // Check root/internal/skipped boundaries BEFORE any disk symlink/existence probe.
        if (
          !candRoot ||
          isInternalWorkPath(cfg, candidate) ||
          isInternalAppPath(cfg, candidate) ||
          hasSkippedRelativeSegment(candRel)
        ) {
          continue;
        }
        if (pathHasSymlinkSegment(sr)) {
          sawSymlinkRoot = true;
          continue;
        }
        if (pathHasSymlinkSegment(candidate)) {
          throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
        }
        cleanRoots.push(sr);
      }
      const candidates = cleanRoots
        .map(r => path.resolve(r, value)).filter(p => fs.existsSync(p));
      if (!candidates.length && sawSymlinkRoot) {
        throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
      }
      if (candidates.length > 1) {
        const liveCandidates: string[] = [];
        const realKeys = new Set<string>();
        for (const candidate of candidates) {
          try {
            realKeys.add(fs.realpathSync(candidate).toLowerCase());
            liveCandidates.push(candidate);
          } catch (e: any) {
            let isLink = false;
            try { isLink = fs.lstatSync(candidate).isSymbolicLink(); } catch { /* ignore */ }
            if (isLink || pathHasSymlinkSegment(candidate)) {
              throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
            }
            if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') continue;
            throw new DocumentReadError('Could not read the file.', {code: 'DOCUMENT_READ_FAILED', status: 400});
          }
        }
        if (realKeys.size > 1) {
          throw new DocumentReadError('Multiple files share this name in the project. Use a full path.', {
            code: 'ambiguous',
            status: 400,
          });
        }
        file = liveCandidates[0] || path.resolve(primaryProjectDir, value);
      } else {
        file = candidates[0] || path.resolve(primaryProjectDir, value);
      }
    }
  }
  const root = permitted(file)[0];
  if (!root) {
    throw new DocumentReadError('File is outside project directories. Ask to attach it to the chat.', {
      code: 'outsideProjects',
      status: 400,
    });
  }
  // Never expose internal backup/transfer staging or live app config/state/DB via web document reader.
  if (isInternalWorkPath(cfg, file) || isInternalAppPath(cfg, file)) {
    throw new DocumentReadError(
      'Internal backup or transfer files are not accessible through web preview.',
      {code: 'DOCUMENT_PROTECTED', status: 403},
    );
  }
  // Uniform protected policy BEFORE any symlink/existence disk probe.
  if (isProtectedPath(root, file)) {
    throw new DocumentReadError(
      'File is in a protected directory (Secrets/private data) and cannot be opened in web preview. Open it locally on the host.',
      {code: 'DOCUMENT_PROTECTED', status: 403, localPath: file},
    );
  }
  const relative = path.relative(root, file);
  // Uniform skipped-segment policy BEFORE any symlink/existence disk probe (preserves protected precedence above).
  if (hasSkippedRelativeSegment(relative)) {
    throw new DocumentReadError('This file is not accessible in project preview', {
      code: 'DOCUMENT_UNAVAILABLE',
      status: 400,
    });
  }
  verifyPhysicalRootBoundary(root);
  rejectSymlinkPath(file);
  return {root, file, relative, fragment, line};
}

function sameDocument(a: fs.BigIntStats, b: fs.BigIntStats) {
  return (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const).every(k => a[k] === b[k]);
}

function documentChanged() {
  return new DocumentReadError('File changed while reading. Try opening it again.', {code: 'DOCUMENT_CHANGED', status: 409});
}

function documentNotFound() {
  return new DocumentReadError('Document not found on the server. The file may have been moved or reside on another machine.', {
    code: 'DOCUMENT_NOT_FOUND', status: 404,
  });
}

function documentNotFile() {
  return new DocumentReadError('Target path is not a regular file.', {code: 'DOCUMENT_NOT_FILE', status: 400});
}

function openVerifiedDownload({root, file, relative}: ReturnType<typeof resolveDocumentTarget>) {
  let fd: number | undefined;
  try {
    if (!relative) throw documentNotFile();
    const real = safeProjectFile(root, relative);
    const initial = fs.lstatSync(file, {bigint: true});
    if (!initial.isFile() || initial.isSymbolicLink()) throw documentChanged();
    fd = fs.openSync(real, 'r');
    const before = fs.fstatSync(fd, {bigint: true});
    if (!before.isFile()) throw documentNotFile();
    const after = fs.lstatSync(real, {bigint: true});
    if (!after.isFile() || after.isSymbolicLink() || !sameDocument(initial, before) || !sameDocument(before, after)) {
      throw documentChanged();
    }
    rejectSymlinkPath(file);
    if (before.size > BigInt(DOCUMENT_DOWNLOAD_MAX_BYTES)) {
      throw new DocumentReadError('File downloads are limited to 256 MiB.', {code: DOCUMENT_DOWNLOAD_TOO_LARGE, status: 400});
    }
    return {path: file, name: path.basename(file), size: Number(before.size), fd};
  } catch (e: any) {
    if (fd !== undefined) fs.closeSync(fd);
    if (e instanceof DocumentReadError) throw e;
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw fd === undefined ? documentNotFound() : documentChanged();
    throw new DocumentReadError('Could not open the file for download.', {code: 'DOCUMENT_READ_FAILED'});
  }
}

/** The caller owns the verified descriptor and must close it or transfer it to a bounded stream. */
export function openDocumentDownload(cfg: Config, target: string, project = '', base = '') {
  return openVerifiedDownload(resolveDocumentTarget(cfg, target, project, base));
}

function downloadMetadata(target: ReturnType<typeof resolveDocumentTarget>) {
  const {fd, ...metadata} = openVerifiedDownload(target);
  fs.closeSync(fd);
  return {
    kind: 'download' as const, ...metadata, text: '', markdown: false,
    fragment: target.fragment, line: target.line,
  };
}

/** Read bounded bytes from a single open file descriptor; rejects growth over limit or TOCTOU identity drift. */
export function readBoundedImageDescriptor(
  real: string,
  maxBytes = DOCUMENT_IMAGE_MAX_BYTES,
  readChunk: (fd: number, buf: Buffer, offset: number, length: number, position: number | null) => number = fs.readSync,
): {bytes: Buffer; mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; sha256: string} {
  let fd: number;
  try { fd = fs.openSync(real, 'r'); }
  catch (e: any) {
    if (e?.code === 'ENOENT') throw documentNotFound();
    throw new DocumentReadError('Failed to open image.', {code: 'DOCUMENT_READ_FAILED', status: 400});
  }
  try {
    const before = fs.fstatSync(fd, {bigint: true});
    if (!before.isFile()) throw documentNotFile();
    if (before.size > BigInt(maxBytes)) {
      throw new DocumentReadError(
        'Image preview supports files up to 10 MB; open the file locally or ask to attach it to the chat.',
        {
          code: 'DOCUMENT_TOO_LARGE',
          status: 400,
          downloadable: before.size <= BigInt(DOCUMENT_DOWNLOAD_MAX_BYTES),
        },
      );
    }
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const remainingPlusOne = maxBytes - total + 1;
      const want = Math.min(scratch.length, remainingPlusOne);
      const n = readChunk(fd, scratch, 0, want, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        const current = fs.fstatSync(fd, {bigint: true});
        throw new DocumentReadError(
          'Image preview supports files up to 10 MB; open the file locally or ask to attach it to the chat.',
          {
            code: 'DOCUMENT_TOO_LARGE',
            status: 400,
            downloadable: current.size <= BigInt(DOCUMENT_DOWNLOAD_MAX_BYTES),
          },
        );
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const handle = fs.fstatSync(fd, {bigint: true});
    let after: fs.BigIntStats;
    try {
      after = fs.lstatSync(real, {bigint: true});
    } catch (e: any) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
        throw documentChanged();
      }
      throw new DocumentReadError('Failed to verify image integrity.', {
        code: 'DOCUMENT_READ_FAILED',
        status: 400,
      });
    }
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      BigInt(total) !== handle.size ||
      !sameDocument(before, handle) || !sameDocument(before, after)
    ) {
      throw documentChanged();
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    const mime = detectRasterImageMime(bytes);
    if (!mime) {
      throw new DocumentReadError(
        'File is not a valid raster image (PNG, JPEG, WebP, and GIF are supported).',
        {code: 'DOCUMENT_INVALID_IMAGE', status: 400},
      );
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {bytes, mime, sha256};
  } finally {
    fs.closeSync(fd);
  }
}

function loadVerifiedImage(root: string, relative: string, file: string) {
  if (!relative) throw documentNotFile();
  let real: string;
  try { real = safeProjectFile(root, relative); }
  catch (e: any) {
    if (e?.code === 'ENOENT') throw documentNotFound();
    if (e instanceof DocumentReadError) throw e;
    throw new DocumentReadError(e?.message || 'This file is not accessible in project preview', {code: 'DOCUMENT_UNAVAILABLE', status: 400});
  }
  const {bytes, mime, sha256} = readBoundedImageDescriptor(real);
  return {path: file, name: path.basename(file), mime, size: bytes.length, sha256, bytes};
}

export function readDocumentImage(cfg: Config, target: string, project = '', base = '') {
  const {root, file, relative} = resolveDocumentTarget(cfg, target, project, base);
  if (!relative) throw documentNotFile();
  if (!DOCUMENT_IMAGE_EXTS.has(path.extname(file).toLowerCase())) {
    throw new DocumentReadError('Raw preview is available for images only (PNG, JPEG, WebP, GIF).', {
      code: 'DOCUMENT_UNSUPPORTED_RAW',
      status: 400,
    });
  }
  return loadVerifiedImage(root, relative, file);
}

function classifyDirectoryChildPreviewKind(fileName: string, size?: number): 'image' | 'text' | 'download' {
  const ext = path.extname(fileName).toLowerCase();
  if (DOCUMENT_IMAGE_EXTS.has(ext)) {
    if (typeof size === 'number' && size > DOCUMENT_IMAGE_MAX_BYTES && size <= DOCUMENT_DOWNLOAD_MAX_BYTES) {
      return 'download';
    }
    return 'image';
  }
  if (isTextDocumentFileName(fileName)) {
    if (typeof size === 'number' && size > DOCUMENT_TEXT_MAX_BYTES && size <= DOCUMENT_DOWNLOAD_MAX_BYTES) {
      return 'download';
    }
    return 'text';
  }
  return 'download';
}

interface VerifiedDirectoryEntry {
  isDir: boolean;
  name: string;
  childPath: string;
  target: string;
  size?: number;
}

function compareDirectoryOrder(a: {isDir: boolean; name: string}, b: {isDir: boolean; name: string}): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  const cmp = DIRECTORY_NAME_COLLATOR.compare(a.name, b.name);
  if (cmp !== 0) return cmp;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function maxHeapPush(heap: VerifiedDirectoryEntry[], item: VerifiedDirectoryEntry): void {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (compareDirectoryOrder(heap[i], heap[p]) <= 0) break;
    const tmp = heap[i];
    heap[i] = heap[p];
    heap[p] = tmp;
    i = p;
  }
}

function maxHeapReplaceRoot(heap: VerifiedDirectoryEntry[], item: VerifiedDirectoryEntry): void {
  heap[0] = item;
  let i = 0;
  const n = heap.length;
  while (true) {
    const left = (i << 1) + 1;
    if (left >= n) break;
    const right = left + 1;
    let largest = left;
    if (right < n && compareDirectoryOrder(heap[right], heap[left]) > 0) largest = right;
    if (compareDirectoryOrder(heap[i], heap[largest]) >= 0) break;
    const tmp = heap[i];
    heap[i] = heap[largest];
    heap[largest] = tmp;
    i = largest;
  }
}

function readDocumentDirectory(
  cfg: Config,
  resolved: ReturnType<typeof resolveDocumentTarget>,
  initialStat: fs.BigIntStats,
  maxEntries = DOCUMENT_DIRECTORY_MAX_ENTRIES,
) {
  const {root, file, relative, fragment, line} = resolved;
  if (hasSkippedRelativeSegment(relative)) {
    throw new DocumentReadError('This file is not accessible in project preview', {
      code: 'DOCUMENT_UNAVAILABLE',
      status: 400,
    });
  }
  const appMatcher = createInternalAppPathMatcher(cfg);
  const resolvedRoot = path.resolve(root);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch (e: any) {
    if (pathHasSymlinkSegment(resolvedRoot)) {
      throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
    }
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw documentChanged();
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
  let realDir: string;
  try {
    realDir = fs.realpathSync(file);
  } catch (e: any) {
    throw mapDirectoryFsError(e, file);
  }
  if (
    !within(realRoot, realDir) ||
    realDir.split(/[\\/]/).some((seg) => PROTECTED_PROJECT_SEGMENT.test(seg)) ||
    isInternalWorkPath(cfg, realDir) ||
    matchesInternalAppPath(appMatcher, realDir)
  ) {
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
  if (process.platform === 'win32') {
    if (!file.includes('~') && realDir.toLowerCase() !== file.toLowerCase()) {
      throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
    }
  } else if (realDir !== file) {
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }

  // Precompute immediate blocked child names once per listing (O(1) per entry).
  const parentDirNorm = normalizePathKey(file);
  const blockedChildNames = new Set<string>();
  for (const exact of appMatcher.exactRawFiles) {
    if (normalizePathKey(path.dirname(exact)) === parentDirNorm) {
      blockedChildNames.add(normalizeNameKey(path.basename(exact)));
    }
  }
  for (const internalDir of appMatcher.internalDirs) {
    if (normalizePathKey(path.dirname(internalDir)) === parentDirNorm) {
      blockedChildNames.add(normalizeNameKey(path.basename(internalDir)));
    }
  }
  const isCfgDir = appMatcher.cfgDirNorm === parentDirNorm;
  const cfgPrefixNorm = isCfgDir ? appMatcher.cfgPrefixNorm : undefined;
  const isWorkRoot = samePathNormalized(file, cfg.work);

  let dirHandle: fs.Dir;
  try {
    dirHandle = fs.opendirSync(realDir);
  } catch (e: any) {
    throw mapDirectoryFsError(e, file);
  }

  // Incremental enumeration with a bounded max-heap of size (maxEntries + 1) so
  // large directories never materialize or sort all entries and keep exact truncation.
  const topHeap: VerifiedDirectoryEntry[] = [];
  const heapLimit = Math.max(0, maxEntries) + 1;
  try {
    while (true) {
      let entry: fs.Dirent | null;
      try {
        entry = dirHandle.readSync();
      } catch (e: any) {
        throw mapDirectoryFsError(e, file);
      }
      if (entry === null) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice()) continue;
      const name = entry.name;
      if (
        !name ||
        name === '.' ||
        name === '..' ||
        /[\\/]/.test(name) ||
        skippedProjectEntry.test(name) ||
        PROTECTED_PROJECT_SEGMENT.test(name) ||
        SENSITIVE_PROJECT_FILE.test(name)
      ) {
        continue;
      }
      const nameKey = normalizeNameKey(name);
      if (
        blockedChildNames.has(nameKey) ||
        (isWorkRoot && INTERNAL_WORK_SUBDIRS_SET.has(name.toLowerCase())) ||
        (cfgPrefixNorm && nameKey.startsWith(cfgPrefixNorm))
      ) {
        continue;
      }
      const typeKnown = entry.isDirectory() || entry.isFile();
      const isDirHint = entry.isDirectory();
      if (
        typeKnown &&
        topHeap.length >= heapLimit &&
        compareDirectoryOrder({isDir: isDirHint, name}, topHeap[0]) >= 0
      ) {
        continue;
      }
      const childPath = path.join(file, name);
      const childTarget = encodeSupportedLiteralTarget(childPath);
      if (!childTarget) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(childPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const isDir = st.isDirectory();
      const isFile = st.isFile();
      if (!isDir && !isFile) continue;
      const verified: VerifiedDirectoryEntry = isDir
        ? {isDir: true, name, childPath, target: childTarget}
        : {isDir: false, name, childPath, target: childTarget, size: st.size};
      if (topHeap.length < heapLimit) {
        maxHeapPush(topHeap, verified);
      } else if (compareDirectoryOrder(verified, topHeap[0]) < 0) {
        maxHeapReplaceRoot(topHeap, verified);
      }
    }
  } finally {
    try { dirHandle.closeSync(); } catch { /* ignore */ }
  }

  const truncated = topHeap.length > maxEntries;
  topHeap.sort(compareDirectoryOrder);
  const selected = truncated ? topHeap.slice(0, maxEntries) : topHeap;
  const entries: DocumentDirectoryEntry[] = selected.map((item) =>
    item.isDir
      ? {
          name: item.name,
          path: item.childPath,
          target: item.target,
          kind: 'directory',
        }
      : {
          name: item.name,
          path: item.childPath,
          target: item.target,
          kind: 'file',
          size: item.size!,
          previewKind: classifyDirectoryChildPreviewKind(item.name, item.size!),
        },
  );

  // Re-verify directory identity and ancestor links after reading entries.
  let afterStat: fs.BigIntStats;
  try {
    afterStat = fs.lstatSync(file, {bigint: true});
  } catch (e: any) {
    throw mapDirectoryFsError(e, file);
  }
  if (afterStat.isSymbolicLink()) {
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
  if (!afterStat.isDirectory() || afterStat.dev !== initialStat.dev || afterStat.ino !== initialStat.ino) {
    throw documentChanged();
  }
  rejectSymlinkPath(file);

  let parentPath: string | null = null;
  let parentTarget: string | null = null;
  if (relative) {
    const candidateParent = path.dirname(file);
    const parentRel = path.relative(root, candidateParent);
    if (
      !samePathNormalized(candidateParent, file) &&
      within(root, candidateParent) &&
      !isInternalWorkPath(cfg, candidateParent) &&
      !matchesInternalAppPath(appMatcher, candidateParent) &&
      !isProtectedPath(root, candidateParent) &&
      !hasSkippedRelativeSegment(parentRel)
    ) {
      const encodedParent = encodeSupportedLiteralTarget(candidateParent);
      if (encodedParent) {
        parentPath = candidateParent;
        parentTarget = encodedParent;
      }
    }
  }
  return {
    kind: 'directory' as const,
    path: file,
    name: path.basename(file) || file,
    parentPath,
    parentTarget,
    entries,
    truncated,
    text: '',
    markdown: false,
    fragment,
    line,
  };
}

export function readDocument(cfg: Config, target: string, project = '', base = '') {
  const resolved = resolveDocumentTarget(cfg, target, project, base);
  const {root, file, relative, fragment, line} = resolved;
  let initialStat: fs.BigIntStats;
  try {
    initialStat = fs.lstatSync(file, {bigint: true});
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw documentNotFound();
    throw new DocumentReadError('Could not read the file.', {code: 'DOCUMENT_READ_FAILED', status: 400});
  }
  if (initialStat.isSymbolicLink()) {
    throw new DocumentReadError(DOCUMENT_LINK_ERROR_MSG, {code: 'DOCUMENT_LINK_UNAVAILABLE', status: 403});
  }
  if (initialStat.isDirectory()) {
    return readDocumentDirectory(cfg, resolved, initialStat);
  }
  if (!relative || !initialStat.isFile()) throw documentNotFile();
  const extension = path.extname(file).toLowerCase();
  if (DOCUMENT_IMAGE_EXTS.has(extension)) {
    const img = loadVerifiedImage(root, relative, file);
    return {
      kind: 'image' as const,
      path: img.path,
      name: img.name,
      mime: img.mime,
      size: img.size,
      sha256: img.sha256,
      text: '',
      markdown: false,
      fragment,
      line,
    };
  }
  if (!isTextDocumentFileName(path.basename(file))) return downloadMetadata(resolved);
  let result;
  try { result = previewProjectFile(root, relative); }
  catch (e: any) {
    if (e instanceof BinaryProjectFileError) return downloadMetadata(resolved);
    if (e.code === 'ENOENT') throw documentNotFound();
    throw e;
  }
  rejectSymlinkPath(file);
  return {kind: 'text' as const, ...result, path: file, name: path.basename(file), markdown: /\.md$/i.test(file), fragment, line};
}
