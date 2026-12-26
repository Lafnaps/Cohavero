import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Config} from './config.ts';
import {entities} from './catalog.ts';
import {
  DOCUMENT_DOWNLOAD_TOO_LARGE,
  DOCUMENT_IMAGE_EXTS,
  DOCUMENT_TEXT_EXTENSIONS as textExtensions,
  stripInvisibleUrlChars,
} from './document-links.ts';
import {loadValidatedStoragePaths} from './storage-routing.ts';

const projectHash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
export const PROTECTED_PROJECT_SEGMENT =
  /^(?:secrets?|private|credentials|\.(?:codex|claude).*)$/i;
export const SENSITIVE_PROJECT_FILE =
  /(^|[\\/])(?:auth\.json|\.credentials\.json|credentials(?:\.[^\\/]+)?|secrets?(?:\.[^\\/]+)?|\.env(?:\.[^\\/]+)?|[^\\/]+\.(?:pem|pfx|key|kdbx))$/i;
const skippedProjectEntry =
  /^(?:node_modules|\.git|\.svn|\.hg|\.obsidian|_archive|dist|build|target|vendor|bin|obj|__pycache__|\.venv|venv|Private|secrets?|credentials|\.(?:codex|claude).*)$/i;

function withinDir(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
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
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || /[\0:]/.test(relative))
    throw Error('A relative project file path is required');
  const resolvedRoot = path.resolve(root);
  if (hasSymlinkFromFsRoot(resolvedRoot))
    throw Error('This file is not accessible in project preview');
  const base = fs.realpathSync(resolvedRoot),
    file = path.resolve(base, relative);
  if (base.split(/[\\/]/).some((x) => PROTECTED_PROJECT_SEGMENT.test(x)))
    throw Error('This file is not accessible in project preview');
  const allowed = (p: string) =>
    withinDir(base, p) &&
    !SENSITIVE_PROJECT_FILE.test(path.relative(base, p)) &&
    !path.relative(base, p).split(/[\\/]/).some((x) => skippedProjectEntry.test(x)) &&
    !p.split(/[\\/]/).some((x) => PROTECTED_PROJECT_SEGMENT.test(x));
  if (!allowed(file)) throw Error('This file is not accessible in project preview');
  let ancestor = file;
  if (allowMissing)
    while (!fs.existsSync(ancestor) && ancestor !== base) ancestor = path.dirname(ancestor);
  const real = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, file));
  if (!allowed(real)) throw Error('File is outside the working directory');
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
          text: textExtensions.has(path.extname(entry.name).toLowerCase()),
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

class BinaryProjectFileError extends Error {}

export function previewProjectFile(root: string, relative: string) {
  const file = safeProjectFile(root, relative),
    stat = fs.statSync(file);
  if (stat.size > 1024 * 1024)
    throw Error('Text preview supports files up to 1 MB; open or attach the full file instead');
  if (!textExtensions.has(path.extname(file).toLowerCase()))
    throw Error('Only download is available for this format');
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0)) throw new BinaryProjectFileError('Binary file');
  return {
    path: relative,
    text: bytes.toString('utf8'),
    sha256: projectHash(bytes),
    size: bytes.length,
  };
}

export const DOCUMENT_DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;
export const DOCUMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const DOCUMENT_LINK_ERROR_MSG = 'Symbolic links and reparse points are not accessible in project preview.';

export class DocumentReadError extends Error {
  readonly code: string;
  readonly status: number;
  readonly localPath?: string;
  constructor(message: string, opts: {code: string; status?: number; localPath?: string}) {
    super(message);
    this.name = 'DocumentReadError';
    this.code = opts.code;
    this.status = opts.status ?? 400;
    if (opts.localPath) this.localPath = opts.localPath;
  }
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

const INTERNAL_WORK_SUBDIRS = ['backup-exports', 'profile-transfers'] as const;

export function isInternalWorkPath(cfg: Pick<Config, 'work'>, file: string): boolean {
  const workRoot = path.resolve(cfg.work);
  const resolved = path.resolve(file);
  if (!within(workRoot, resolved)) return false;
  const rel = path.relative(workRoot, resolved);
  if (!rel) return false;
  const firstSegment = rel.split(/[\\/]/)[0]?.toLowerCase() || '';
  return INTERNAL_WORK_SUBDIRS.includes(firstSegment as (typeof INTERNAL_WORK_SUBDIRS)[number]);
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
  if (!target || target.length > 4096 || /[\0\r\n]/.test(target)) throw Error('Invalid document link');
  let value: string;
  try { value = decodeURIComponent(target); } catch { throw Error('Invalid document link'); }
  value = stripInvisibleUrlChars(value).trim();
  if (!value) throw Error('Invalid document link');
  let fragment = '';
  const hash = value.indexOf('#');
  if (hash >= 0) { fragment = value.slice(hash + 1); value = value.slice(0, hash); }
  if (/^file:/i.test(value)) value = value.split('?', 1)[0];
  const suffix = value.match(/:(\d+)(?::\d+)?$/);
  const line = Number(suffix?.[1] || fragment.match(/^L(\d+)$/i)?.[1] || 0);
  if (suffix) value = value.slice(0, suffix.index);
  if (/^file:/i.test(value)) {
    const url = new URL(value);
    if (url.hostname) throw Error('Network files are not accessible in document preview');
    value = decodeURIComponent(url.pathname);
  }
  if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) throw Error('Not a project file link');
  if (/^(?:\\\\|\/\/)/.test(value)) throw Error('Network files are not accessible in document preview');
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
  // Allow the validated strict managed Work root when configured for this instance
  // so per-project Work directories open cleanly while keeping internal staging,
  // protected segments, and symlink guards enforced.
  const managedWorkRoot =
    storagePaths.ok &&
    storagePaths.paths.mode === 'strict' &&
    (Boolean(cfg.storagePathsFile) || within(storagePaths.paths.work, path.resolve(cfg.work)))
      ? storagePaths.paths.work
      : null;
  const roots = [
    ...new Set([
      cfg.projects,
      path.join(path.dirname(cfg.projects), '_archive'),
      cfg.work,
      ...(managedWorkRoot ? [managedWorkRoot] : []),
      ...catalog.map(e => e.cwd),
    ]),
  ].map(p => path.resolve(p));
  const permitted = (file: string) => roots.filter(root => within(root, file)).sort((a, b) => b.length - a.length);
  let file: string;
  if (path.isAbsolute(value)) file = path.resolve(value);
  else if (base) {
    const resolvedBase = path.resolve(base);
    if (!path.isAbsolute(base) || !permitted(resolvedBase).length) throw Error('Unknown source document directory');
    rejectSymlinkPath(resolvedBase);
    file = value ? path.resolve(path.dirname(resolvedBase), value) : resolvedBase;
  } else {
    const projectEntries = catalog.filter(e => e.project === project);
    if (!project || /[\\/:]/.test(project) || project === '..' || !projectEntries.length) throw Error('Project is unknown for relative link');
    const projectsRoot = path.resolve(cfg.projects);
    const projectDirs = [...new Set(
      projectEntries.map(e => path.dirname(path.dirname(path.resolve(e.charter)))).filter(p => within(projectsRoot, p)),
    )];
    const primaryProjectDir = projectDirs[0] || path.join(cfg.projects, project);
    // Never probe disk existence for protected segments/sensitive names (avoids existence oracle).
    if (value.split(/[\\/]/).some(p => PROTECTED_PROJECT_SEGMENT.test(p)) || SENSITIVE_PROJECT_FILE.test(value)) {
      file = path.resolve(primaryProjectDir, value);
    } else {
      const searchRoots = [...new Set([...projectDirs, ...projectEntries.map(e => e.cwd)])].map(p => path.resolve(p));
      const cleanRoots: string[] = [];
      let sawSymlinkRoot = false;
      for (const sr of searchRoots) {
        const candidate = path.resolve(sr, value);
        // Check root/internal-work boundaries BEFORE any disk symlink/existence probe.
        if (!permitted(candidate).length || isInternalWorkPath(cfg, candidate)) {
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
      if (candidates.length > 1 && new Set(candidates.map(p => fs.realpathSync(p).toLowerCase())).size > 1) throw Error('Multiple files share this name in the project. Use a full path.');
      file = candidates[0] || path.resolve(primaryProjectDir, value);
    }
  }
  const root = permitted(file)[0];
  if (!root) throw Error('File is outside project directories. Ask to attach it to the chat.');
  // Never expose internal backup/transfer staging under cfg.work via web document reader.
  if (isInternalWorkPath(cfg, file)) {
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
  verifyPhysicalRootBoundary(root);
  rejectSymlinkPath(file);
  const relative = path.relative(root, file);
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
        {code: 'DOCUMENT_TOO_LARGE', status: 400},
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
        throw new DocumentReadError(
          'Image preview supports files up to 10 MB; open the file locally or ask to attach it to the chat.',
          {code: 'DOCUMENT_TOO_LARGE', status: 400},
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
  let real: string;
  try { real = safeProjectFile(root, relative); }
  catch (e: any) {
    if (e?.code === 'ENOENT') throw documentNotFound();
    throw new DocumentReadError(e?.message || 'This file is not accessible in project preview', {code: 'DOCUMENT_UNAVAILABLE', status: 400});
  }
  const {bytes, mime, sha256} = readBoundedImageDescriptor(real);
  return {path: file, name: path.basename(file), mime, size: bytes.length, sha256, bytes};
}

export function readDocumentImage(cfg: Config, target: string, project = '', base = '') {
  const {root, file, relative} = resolveDocumentTarget(cfg, target, project, base);
  if (!DOCUMENT_IMAGE_EXTS.has(path.extname(file).toLowerCase())) {
    throw new DocumentReadError('Raw preview is available for images only (PNG, JPEG, WebP, GIF).', {
      code: 'DOCUMENT_UNSUPPORTED_RAW',
      status: 400,
    });
  }
  return loadVerifiedImage(root, relative, file);
}

export function readDocument(cfg: Config, target: string, project = '', base = '') {
  const resolved = resolveDocumentTarget(cfg, target, project, base);
  const {root, file, relative, fragment, line} = resolved;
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
  if (!textExtensions.has(extension)) return downloadMetadata(resolved);
  let result;
  try { result = previewProjectFile(root, relative); }
  catch (e: any) {
    if (e instanceof BinaryProjectFileError) return downloadMetadata(resolved);
    if (e.code === 'ENOENT') throw documentNotFound();
    throw e;
  }
  return {kind: 'text' as const, ...result, path: file, name: path.basename(file), markdown: /\.md$/i.test(file), fragment, line};
}
