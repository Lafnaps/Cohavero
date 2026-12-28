// Shared URL classification: Windows paths must reach the document viewer before
// Markdown's URL sanitizer turns their drive letter into an empty href.
const INVISIBLE_URL_CHARS = /[\u200B-\u200F\u2060\uFEFF\u00AD\u061C]/g;
const ENCODED_INVISIBLE_URL_CHARS = /%(?:E2%80%8[B-F]|E2%81%A0|EF%BB%BF|C2%AD|D8%9C)/gi;

export function stripInvisibleUrlChars(value: string): string {
  return value.replace(ENCODED_INVISIBLE_URL_CHARS, '').replace(INVISIBLE_URL_CHARS, '');
}

export const DOCUMENT_TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  '.md .txt .json .yaml .yml .toml .ini .cfg .conf .xml .csv .log .ts .tsx .js .jsx .mjs .cjs .css .html .htm .svg .py .ps1 .psm1 .psd1 .cmd .bat .sh .bash .zsh .sql .pas .dpr .dproj .c .cc .cpp .cxx .h .hh .hpp .hxx .ipp .tpp .cmake .mk .proto .cs .rs .go .java .kt .gradle .properties .env.example'.split(' '),
);

// Non-sensitive dotfiles and extensionless project config/build/doc files safe for text preview.
// Credential-bearing files (.env*, .npmrc, .pypirc, .netrc, auth.json) are intentionally excluded.
export const DOCUMENT_TEXT_FILENAMES: ReadonlySet<string> = new Set([
  '.clang-format',
  '.clang-tidy',
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.editorconfig',
  '.dockerignore',
  '.nvmrc',
  '.python-version',
  '.tool-versions',
  'makefile',
  'gnumakefile',
  'dockerfile',
  'justfile',
  'procfile',
  'jenkinsfile',
  'codeowners',
  'readme',
  'changelog',
  'license',
]);

export const DOCUMENT_IMAGE_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const DOCUMENT_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  ...DOCUMENT_TEXT_EXTENSIONS, ...DOCUMENT_IMAGE_EXTS,
]);
export const DOCUMENT_DOWNLOAD_TOO_LARGE = 'DOCUMENT_DOWNLOAD_TOO_LARGE';

// For display and link hints only. The server independently resolves and authorizes the original target.
export function splitDocumentTargetFragment(cleaned: string): {rawPath: string; rawFragment: string} {
  if (!cleaned) return {rawPath: '', rawFragment: ''};
  if (cleaned.startsWith('#')) return {rawPath: '', rawFragment: cleaned.slice(1)};
  if (/^file:/i.test(cleaned)) {
    const hash = cleaned.indexOf('#');
    return hash >= 0
      ? {rawPath: cleaned.slice(0, hash), rawFragment: cleaned.slice(hash + 1)}
      : {rawPath: cleaned, rawFragment: ''};
  }
  const lastHash = cleaned.lastIndexOf('#');
  if (lastHash < 0) return {rawPath: cleaned, rawFragment: ''};
  const head = cleaned.slice(0, lastHash);
  const tail = cleaned.slice(lastHash + 1);
  // Any path separator after '#' means '#' is inside a directory name (e.g. C:\C#\lib\Program.cs).
  if (/[\\/]/.test(tail)) return {rawPath: cleaned, rawFragment: ''};
  if (isLineReferenceFragment(tail)) return {rawPath: head, rawFragment: tail};
  const headName = literalBaseName(head);
  const tailExt = literalExtension('x#' + tail);
  const headHasCompleteName =
    DOCUMENT_TEXT_FILENAMES.has(headName) ||
    isTextDocumentFileName(headName) ||
    DOCUMENT_IMAGE_EXTS.has(literalExtension(headName)) ||
    (!!literalExtension(headName) && !tailExt);
  if (!headHasCompleteName && tailExt) {
    return {rawPath: cleaned, rawFragment: ''};
  }
  return {rawPath: head, rawFragment: tail};
}

export function documentLinkPath(rawPath: string): string {
  if (/^file:/i.test(rawPath)) {
    try {
      const url = new URL(rawPath);
      if (url.protocol === 'file:' && !url.hostname && url.search === '?literal=1') {
        return decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:[\\/])/i, '');
      }
    } catch { /* fall through to standard cleanup */ }
  }
  const cleaned = stripInvisibleUrlChars(rawPath).trim();
  let value = splitDocumentTargetFragment(cleaned).rawPath;
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      if (!url.hostname) value = url.pathname;
    } catch { /* keep the original path */ }
  } else {
    value = value.split('?', 1)[0];
  }
  try { value = decodeURIComponent(value); } catch { /* keep malformed input for display */ }
  value = stripInvisibleUrlChars(value).trim().replace(/:\d+(?::\d+)?$/, '');
  return value.replace(/^\/(?=[a-z]:[\\/])/i, '');
}

function literalBaseName(filePath: string): string {
  return (filePath.split(/[\\/]/).at(-1) || '').toLowerCase();
}

function literalExtension(filePath: string): string {
  const name = literalBaseName(filePath);
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot) : '';
}

/**
 * Classifies an already-resolved literal filesystem filename or path without
 * URL decoding or fragment/query stripping (so directories containing `#` or `?`
 * do not corrupt extension detection).
 */
export function isTextDocumentFileName(fileName: string): boolean {
  const name = literalBaseName(fileName);
  if (!name) return false;
  if (DOCUMENT_TEXT_FILENAMES.has(name)) return true;
  const ext = literalExtension(name);
  return !!ext && DOCUMENT_TEXT_EXTENSIONS.has(ext);
}

/**
 * Classifies a raw Markdown/document link target (normalizing `file:///`, query,
 * fragment, and `:line:col` suffixes first).
 */
export function isTextDocumentPath(rawPath: string): boolean {
  return isTextDocumentFileName(documentLinkPath(rawPath));
}

export function isPreviewableDocumentPath(rawPath: string): boolean {
  const normalized = documentLinkPath(rawPath);
  if (isTextDocumentFileName(normalized)) return true;
  const ext = literalExtension(normalized);
  return !!ext && DOCUMENT_IMAGE_EXTS.has(ext);
}

export function isDirectDownloadDocumentLink(rawPath: string): boolean {
  const normalized = documentLinkPath(rawPath);
  const extension = literalExtension(normalized);
  return !!extension && !isPreviewableDocumentPath(rawPath);
}

const LINE_REFERENCE_FRAGMENT_RE = /^L(\d+)(?:-L?\d+)?$/i;

export function isLineReferenceFragment(fragment: string): boolean {
  return LINE_REFERENCE_FRAGMENT_RE.test((fragment || '').trim());
}

export function parseDocumentLineFragment(fragment: string): number {
  const match = (fragment || '').trim().match(LINE_REFERENCE_FRAGMENT_RE);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

const MALFORMED_ATTACHMENT_LINK_RE =
  /^(?:%3C|<)?(?:(?:%20|\s|%E2%86%97|↗|%5C|\\|\.{1,2}\/)*)\/?api\/files\/[a-zA-Z0-9_-]{1,128}(?:\/preview)?(?:%20|\s)*(?:%3E|>)?$/i;

export function isDocumentLink(value: string) {
  let cleaned = stripInvisibleUrlChars(value || '').trim();
  if (cleaned.startsWith('<') && cleaned.endsWith('>')) cleaned = cleaned.slice(1, -1).trim();
  else if (/^%3C/i.test(cleaned) && /%3E$/i.test(cleaned)) cleaned = cleaned.slice(3, -3).trim();
  if (!cleaned || cleaned.startsWith('#')) return false;
  if (/^(?:\/?[a-z]:[\\/]|file:)/i.test(cleaned)) return true;
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/api\/)/i.test(cleaned)) return false;
  if (MALFORMED_ATTACHMENT_LINK_RE.test(cleaned)) return false;
  return true;
}

export function documentFragment(value: string) {
  return value.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}
