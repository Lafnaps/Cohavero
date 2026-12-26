// Shared URL classification: Windows paths must reach the document viewer before
// Markdown's URL sanitizer turns their drive letter into an empty href.
const INVISIBLE_URL_CHARS = /[\u200B-\u200F\u2060\uFEFF\u00AD\u061C]/g;
const ENCODED_INVISIBLE_URL_CHARS = /%(?:E2%80%8[B-F]|E2%81%A0|EF%BB%BF|C2%AD|D8%9C)/gi;

export function stripInvisibleUrlChars(value: string): string {
  return value.replace(ENCODED_INVISIBLE_URL_CHARS, '').replace(INVISIBLE_URL_CHARS, '');
}

export const DOCUMENT_TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  '.md .txt .json .yaml .yml .toml .ini .cfg .conf .xml .csv .log .ts .tsx .js .jsx .mjs .cjs .css .html .htm .svg .py .ps1 .cmd .bat .sh .sql .pas .dpr .dproj .c .cpp .h .hpp .cs .rs .go .java .kt .gradle .properties .env.example'.split(' '),
);
export const DOCUMENT_IMAGE_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const DOCUMENT_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  ...DOCUMENT_TEXT_EXTENSIONS, ...DOCUMENT_IMAGE_EXTS,
]);
export const DOCUMENT_DOWNLOAD_TOO_LARGE = 'DOCUMENT_DOWNLOAD_TOO_LARGE';

// For display and link hints only. The server independently resolves and authorizes the original target.
export function documentLinkPath(rawPath: string): string {
  let value = stripInvisibleUrlChars(rawPath).trim();
  try { value = decodeURIComponent(value); } catch { /* keep malformed input for display */ }
  value = stripInvisibleUrlChars(value).trim().split(/[?#]/, 1)[0].replace(/:\d+(?::\d+)?$/, '');
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      if (!url.hostname) value = decodeURIComponent(url.pathname);
    } catch { /* keep the original path */ }
  }
  return value.replace(/^\/(?=[a-z]:[\\/])/i, '');
}

function documentExtension(rawPath: string): string {
  const name = documentLinkPath(rawPath).split(/[\\/]/).at(-1) || '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot).toLowerCase() : '';
}

export function isPreviewableDocumentPath(rawPath: string): boolean {
  return DOCUMENT_PREVIEW_EXTENSIONS.has(documentExtension(rawPath));
}

export function isDirectDownloadDocumentLink(rawPath: string): boolean {
  const extension = documentExtension(rawPath);
  return !!extension && !DOCUMENT_PREVIEW_EXTENSIONS.has(extension);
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
