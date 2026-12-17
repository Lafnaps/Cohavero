// Shared URL classification: Windows paths must reach the document viewer before
// Markdown's URL sanitizer turns their drive letter into an empty href.
const INVISIBLE_URL_CHARS = /[\u200B-\u200F\u2060\uFEFF\u00AD\u061C]/g;
const ENCODED_INVISIBLE_URL_CHARS = /%(?:E2%80%8[B-F]|E2%81%A0|EF%BB%BF|C2%AD|D8%9C)/gi;

export function stripInvisibleUrlChars(value: string): string {
  return value.replace(ENCODED_INVISIBLE_URL_CHARS, '').replace(INVISIBLE_URL_CHARS, '');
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
