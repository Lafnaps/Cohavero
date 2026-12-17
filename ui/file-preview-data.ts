import {stripInvisibleUrlChars} from '../src/document-links';
import {getActiveI18n} from './i18n/index.ts';

export type FileKind = 'image' | 'markdown' | 'text' | 'html' | 'unsupported';
export type FileRef = {id: string; name?: string; mime?: string};
export const validFileId = (id: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(id);

function trimUrlWhitespace(value: string): string {
  return value.replace(/^(?:%20|%09|\s)+|(?:%20|%09|\s)+$/gi, '');
}

function unwrapAngleBrackets(value: string): string {
  if (value.startsWith('<') && value.endsWith('>')) return trimUrlWhitespace(value.slice(1, -1));
  if (/^%3C/i.test(value) && /%3E$/i.test(value)) return trimUrlWhitespace(value.slice(3, -3));
  return value;
}

function extractLocalFileIdFromPath(pathname: string, search = '', hash = ''): string | null {
  if (hash) return null;
  const exact = /^\/api\/files\/([a-zA-Z0-9_-]{1,128})(?:\/preview)?$/.exec(pathname);
  if (exact) return search ? null : exact[1];
  if (pathname === '/' && search) {
    const params = new URLSearchParams(search);
    const keys = [...params.keys()];
    if (!keys.length || keys.some((k) => k !== 'preview' && k !== 'name')) return null;
    const previewId = params.get('preview') || '';
    return validFileId(previewId) ? previewId : null;
  }
  return null;
}

export function fileIdFromUrl(url: string, currentOrigin?: string): string | null {
  if (typeof url !== 'string' || !url) return null;
  let cleaned = unwrapAngleBrackets(trimUrlWhitespace(stripInvisibleUrlChars(url)));
  if (!cleaned || cleaned.startsWith('//')) return null;

  if (/^https?:\/\//i.test(cleaned)) {
    const origin =
      currentOrigin !== undefined
        ? currentOrigin
        : typeof location !== 'undefined' && /^https?:$/i.test(location.protocol)
          ? location.origin
          : '';
    if (!origin) return null;
    try {
      const parsed = new URL(cleaned);
      if (parsed.origin !== origin) return null;
      return extractLocalFileIdFromPath(parsed.pathname, parsed.search, parsed.hash);
    } catch {
      return null;
    }
  }

  // Strip common model-inserted prefixes before /api/files/<id> (e.g. \u200b, ↗, \/, ../, leading spaces)
  // without altering anything inside the attachment ID itself.
  cleaned = cleaned.replace(/^(?:(?:%E2%86%97|↗|%5C|\\|\.{1,2}\/|%20|%09|\s)+)(?=\/?api\/files\/)/i, '');
  if (/^api\/files\//i.test(cleaned)) cleaned = '/' + cleaned;

  const qIdx = cleaned.indexOf('?');
  const hIdx = cleaned.indexOf('#');
  const splitIdx = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : Math.max(qIdx, hIdx);
  const pathname = splitIdx >= 0 ? cleaned.slice(0, splitIdx) : cleaned;
  const rest = splitIdx >= 0 ? cleaned.slice(splitIdx) : '';
  const hashIdx = rest.indexOf('#');
  const search = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest.startsWith('?') ? rest : '';
  const hash = hashIdx >= 0 ? rest.slice(hashIdx) : '';
  return extractLocalFileIdFromPath(pathname, search, hash);
}
export function fileKind(name = '', mime = ''): FileKind {
  const ext = name.toLowerCase().split('.').at(-1), type = mime.split(';')[0].toLowerCase();
  if (ext === 'html' || ext === 'htm' || type === 'text/html') return 'html';
  if (ext === 'md' || ext === 'markdown' || type === 'text/markdown') return 'markdown';
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/.test(ext || '') || /^image\/(png|jpeg|gif|webp|avif|bmp|x-icon|svg\+xml)$/.test(type)) return 'image';
  if (/^(txt|log|json|jsonl|csv|tsv|xml|yaml|yml|toml|ini|cfg|diff|patch|js|jsx|ts|tsx|css|py|ps1|sh|sql)$/.test(ext || '') || type.startsWith('text/') || type === 'application/json') return 'text';
  return 'unsupported';
}
export function previewUrl(file: FileRef): string {
  const params = new URLSearchParams({preview: file.id});
  if (file.name) params.set('name', file.name);
  return '/?' + params;
}
export function previewFrameUrl(id: string): string {
  return '/api/files/' + encodeURIComponent(id) + '/preview';
}
export function responseFilename(header: string | null, fallback = getActiveI18n().t('preview.fileFallback')): string {
  if (!header) return fallback;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded) {try {return decodeURIComponent(encoded[1]);} catch {return fallback;}}
  return /filename="([^"]+)"/i.exec(header)?.[1] || fallback;
}
export const imageMime = (name: string, mime: string) => {
  const types: Record<string,string> = {png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',avif:'image/avif',bmp:'image/bmp',ico:'image/x-icon',svg:'image/svg+xml'};
  return types[name.toLowerCase().split('.').at(-1) || ''] || mime;
};
// The uploaded document runs only in an opaque sandbox. It cannot use Workspace
// cookies, storage or parent DOM, and cannot load network subresources.
export function sandboxHtml(text: string): string {
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; media-src data: blob:; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">' + text;
}
export function lockPreviewFrames(previewId?: string) {
  // Restrict the standalone viewer to framing ONLY the exact sandboxed HTML preview
  // route for this file (or 'none' if absent/invalid). Even if framed HTML attempts
  // navigation, Workspace pages also enforce frame-ancestors 'none' + X-Frame-Options: DENY.
  const allowed =
    previewId && validFileId(previewId)
      ? `${location.origin}${previewFrameUrl(previewId)}`
      : "'none'";
  const policy = document.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = `frame-src ${allowed}`;
  document.head.appendChild(policy);
}
export async function loadPreview(file: FileRef, signal: AbortSignal) {
  const { t } = getActiveI18n();
  if (!validFileId(file.id)) throw Error(t('preview.invalidLink'));
  const fileUrl = '/api/files/' + file.id;
  const tooLarge = () => Error(t('preview.tooLarge'));
  // 118-V2-P2-02: For HTML previews, probe metadata via HEAD (0 body bytes) so the isolated
  // iframe `/api/files/:id/preview` transfers the HTML body exactly once.
  if (fileKind(file.name, file.mime) === 'html') {
    const head = await fetch(fileUrl, {method: 'HEAD', signal, credentials: 'same-origin'});
    if (head.status !== 405) {
      if (!head.ok) throw Error(head.status === 404 ? t('preview.notFound') : t('preview.httpError', { status: head.status }));
      const headName = responseFilename(head.headers.get('Content-Disposition'), file.name);
      const headMime = head.headers.get('Content-Type') || file.mime || '';
      const headKind = fileKind(headName, headMime);
      const headLimit = (headKind === 'image' ? 32 : 4) * 1024 * 1024;
      if (Number(head.headers.get('Content-Length')) > headLimit) throw tooLarge();
      if (headKind === 'html' || headKind === 'unsupported') {
        return {kind: headKind, name: headName, mime: headMime, bytes: new Uint8Array()};
      }
    }
  }
  const response = await fetch(fileUrl, {signal, credentials:'same-origin'});
  if (!response.ok) throw Error(response.status === 404 ? t('preview.notFound') : t('preview.httpError', { status: response.status }));
  const name = responseFilename(response.headers.get('Content-Disposition'), file.name), mime = response.headers.get('Content-Type') || file.mime || '';
  const kind = fileKind(name, mime), limit = (kind === 'image' ? 32 : 4) * 1024 * 1024;
  const reader = response.body?.getReader();
  try {
    if (kind === 'unsupported') {await reader?.cancel(); return {kind,name,mime,bytes:new Uint8Array()};}
    if (Number(response.headers.get('Content-Length')) > limit) throw tooLarge();
    if (kind === 'html') {await reader?.cancel(); return {kind,name,mime,bytes:new Uint8Array()};}
    if (!reader) throw Error(t('preview.noFileContent'));
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength; if (size > limit) throw tooLarge(); chunks.push(part.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) {bytes.set(chunk,offset);offset+=chunk.byteLength;}
    return {kind,name,mime,bytes};
  } catch(error) {await reader?.cancel().catch(()=>{});throw error;}
  finally {reader?.releaseLock();}
}
