import {getActiveI18n, renderStoredUiError, type CoreMessageKey, type StoredUiError} from './i18n/index.ts';

/**
 * Shared Gemini image attachment validator for Primary and Split composers.
 * Enforces exact 20 MiB cumulative image budget and PNG/JPEG/WebP format before upload/send
 * without clearing the draft or existing attachments.
 */
export const GEMINI_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const GEMINI_SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const CODEX_CLAUDE_SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const UNIVERSAL_CONVERTIBLE_IMAGE_MIMES = new Set([
  'image/bmp',
  'image/x-ms-bmp',
  'image/x-windows-bmp',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/tif',
  'image/x-tiff',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);
const GEMINI_ONLY_CONVERTIBLE_IMAGE_MIMES = new Set([
  'image/gif',
]);
const GENERIC_BINARY_MIMES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
]);
const BMP_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

export interface AttachmentCandidate {
  name?: string;
  mime?: string;
  type?: string;
  size?: number;
}

export interface GeminiAttachmentValidationResult {
  ok: boolean;
  code?: 'GEMINI_UNSUPPORTED_IMAGE_FORMAT' | 'GEMINI_IMAGE_BUDGET_EXCEEDED' | 'UNSUPPORTED_IMAGE_FORMAT';
  error?: string;
  errorDescriptor?: StoredUiError;
  totalImageBytes: number;
  limitBytes: number;
}

function candidateMime(item: AttachmentCandidate): string {
  const raw = typeof item.mime === 'string' && item.mime ? item.mime : typeof item.type === 'string' ? item.type : '';
  return raw.trim().toLowerCase();
}

function isImageCandidate(item: AttachmentCandidate): boolean {
  const mime = candidateMime(item);
  if (mime.startsWith('image/')) return true;
  const name = typeof item.name === 'string' ? item.name.toLowerCase() : '';
  return /\.(?:png|jpe?g|webp|gif|bmp|svg|tiff?|heic|heif|avif|ico)$/.test(name);
}

function inferredMime(item: AttachmentCandidate): string {
  const mime = candidateMime(item);
  if (mime && !GENERIC_BINARY_MIMES.has(mime)) return mime;
  const name = typeof item.name === 'string' ? item.name.toLowerCase() : '';
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.bmp')) return 'image/bmp';
  if (name.endsWith('.svg')) return 'image/svg+xml';
  if (name.endsWith('.heic')) return 'image/heic';
  if (name.endsWith('.heif')) return 'image/heif';
  if (name.endsWith('.avif')) return 'image/avif';
  if (name.endsWith('.tif') || name.endsWith('.tiff')) return 'image/tiff';
  if (name.endsWith('.ico')) return 'image/x-icon';
  return mime;
}

function sniffRasterMime(head: Uint8Array): string | null {
  if (
    head.length >= 8 &&
    head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
    head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
  ) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (
    head.length >= 12 &&
    head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
    head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50
  ) return 'image/webp';
  if (
    head.length >= 6 &&
    head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) && head[5] === 0x61
  ) return 'image/gif';
  if (head.length >= 18 && head[0] === 0x42 && head[1] === 0x4d) {
    const dibSize = head[14] | (head[15] << 8) | (head[16] << 16) | (head[17] << 24);
    if (BMP_DIB_HEADER_SIZES.has(dibSize)) return 'image/bmp';
  }
  if (
    head.length >= 4 &&
    ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) ||
      (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a))
  ) return 'image/tiff';
  if (
    head.length >= 12 &&
    head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70
  ) {
    const brand = String.fromCharCode(head[8], head[9], head[10], head[11]).toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx' || brand === 'mif1' || brand === 'msf1') {
      return 'image/heic';
    }
  }
  if (
    head.length >= 6 &&
    head[0] === 0x00 && head[1] === 0x00 && head[2] === 0x01 && head[3] === 0x00 &&
    (head[4] | (head[5] << 8)) >= 1
  ) return 'image/x-icon';
  return null;
}

function replaceFileExt(name: string, ext: string): string {
  const clean = name.trim() || 'image';
  return /\.[a-z0-9]{1,8}$/i.test(clean) ? clean.replace(/\.[a-z0-9]{1,8}$/i, ext) : clean + ext;
}

async function convertRasterImageInBrowser(file: File): Promise<File | null> {
  if (typeof document === 'undefined' || typeof HTMLCanvasElement === 'undefined') return null;
  let width = 0;
  let height = 0;
  let bitmap: ImageBitmap | null = null;
  let imgEl: HTMLImageElement | null = null;
  let objectUrl = '';
  try {
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        width = bitmap.width;
        height = bitmap.height;
      } catch {
        bitmap = null;
      }
    }
    if (!bitmap) {
      objectUrl = URL.createObjectURL(file);
      imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('decode failed'));
        img.src = objectUrl;
      });
      width = imgEl.naturalWidth || imgEl.width;
      height = imgEl.naturalHeight || imgEl.height;
    }
    if (!width || !height) return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    if (bitmap) ctx.drawImage(bitmap, 0, 0);
    else if (imgEl) ctx.drawImage(imgEl, 0, 0);
    const toBlob = (type: string, quality?: number) =>
      new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
    let blob = await toBlob('image/png');
    let outExt = '.png';
    if (!blob || blob.size > 18 * 1024 * 1024) {
      const jpg = await toBlob('image/jpeg', 0.92);
      if (jpg && (!blob || jpg.size < blob.size)) {
        blob = jpg;
        outExt = '.jpg';
      }
    }
    if (!blob || !blob.size) return null;
    return new File([blob], replaceFileExt(file.name, outExt), {
      type: blob.type || (outExt === '.jpg' ? 'image/jpeg' : 'image/png'),
      lastModified: file.lastModified,
    });
  } catch {
    return null;
  } finally {
    try { bitmap?.close(); } catch {}
    if (objectUrl) try { URL.revokeObjectURL(objectUrl); } catch {}
  }
}

/**
 * Universal image upload normalizer across all engines (Codex / Claude / Gemini):
 * - Never re-encodes original PNG/JPEG/WebP bytes (or GIF on Codex/Claude).
 * - Sniffs real PNG/JPEG/WebP/GIF magic bytes when extension/MIME was wrong (e.g. WebP saved as .jpg).
 * - Transparently converts browser-decodable raster formats unsupported by the target engine
 *   (BMP, AVIF, TIFF, ICO, HEIC/HEIF; plus GIF for Gemini) into PNG/JPEG.
 */
export async function prepareImageUploadFiles(
  engine: string | null | undefined,
  files: readonly File[],
): Promise<File[]> {
  if (!files.length) return [...files];
  const isGemini = engine === 'gemini';
  const prepared: File[] = [];
  for (const file of files) {
    let headBytes: Uint8Array | null = null;
    try {
      if (typeof file.slice === 'function') {
        const buf = await file.slice(0, 24).arrayBuffer();
        headBytes = new Uint8Array(buf);
      }
    } catch {}
    const sniffed = headBytes ? sniffRasterMime(headBytes) : null;
    if (sniffed && (GEMINI_SUPPORTED_IMAGE_MIMES.has(sniffed) || (!isGemini && sniffed === 'image/gif'))) {
      if (file.type.toLowerCase() === sniffed) {
        prepared.push(file);
      } else {
        prepared.push(new File([file], file.name, {type: sniffed, lastModified: file.lastModified}));
      }
      continue;
    }
    const mime = sniffed || inferredMime(file);
    if (GEMINI_SUPPORTED_IMAGE_MIMES.has(mime) || (!isGemini && mime === 'image/gif')) {
      prepared.push(file);
      continue;
    }
    const convertible =
      UNIVERSAL_CONVERTIBLE_IMAGE_MIMES.has(mime) ||
      (isGemini && GEMINI_ONLY_CONVERTIBLE_IMAGE_MIMES.has(mime)) ||
      (mime.startsWith('image/') && mime !== 'image/svg+xml');
    if (convertible) {
      const typedInput =
        file.type.toLowerCase() === mime
          ? file
          : new File([file], file.name, {type: mime, lastModified: file.lastModified});
      const converted = await convertRasterImageInBrowser(typedInput);
      prepared.push(converted || typedInput);
      continue;
    }
    prepared.push(file);
  }
  return prepared;
}

/**
 * Validates prepared image uploads across ALL engines (Codex / Claude / Gemini).
 * Prevents un-decodable raster formats (e.g. TIFF/HEIC without a browser codec)
 * from silently degrading into plain text paths on Codex/Claude, preserving draft text.
 */
export function validateUploadImageAttachments(
  engine: string | null | undefined,
  existing: readonly AttachmentCandidate[],
  incoming: readonly AttachmentCandidate[],
): GeminiAttachmentValidationResult {
  if (engine === 'gemini') {
    return validateGeminiImageAttachments(engine, existing, incoming);
  }
  for (const item of incoming) {
    if (!isImageCandidate(item)) continue;
    const mime = inferredMime(item);
    if (mime === 'image/svg+xml') continue;
    if (!CODEX_CLAUDE_SUPPORTED_IMAGE_MIMES.has(mime)) {
      const {locale, t} = getActiveI18n();
      const fixedEngine = engine === 'codex' ? 'Codex' : engine === 'claude' ? 'Claude' : undefined;
      const params: Record<string, string | number> = {};
      const paramKeys: Record<string, CoreMessageKey> = {};
      if (item.name) params.name = item.name;
      else paramKeys.name = 'composerAct.imageFallbackName';
      if (mime) params.mime = mime;
      else paramKeys.mime = 'composerAct.imageFormatFallback';
      if (fixedEngine) params.engine = fixedEngine;
      else paramKeys.engine = 'composerAct.engineFallback';
      const errorDescriptor: StoredUiError = {
        kind: 'i18n',
        key: 'composerAct.imageDecodeUnsupported',
        ...(Object.keys(params).length ? {params} : {}),
        ...(Object.keys(paramKeys).length ? {paramKeys} : {}),
      };
      return {
        ok: false,
        code: 'UNSUPPORTED_IMAGE_FORMAT',
        error: renderStoredUiError(errorDescriptor, locale, t),
        errorDescriptor,
        totalImageBytes: 0,
        limitBytes: GEMINI_IMAGE_MAX_BYTES,
      };
    }
  }
  return {ok: true, totalImageBytes: 0, limitBytes: GEMINI_IMAGE_MAX_BYTES};
}

export function validateGeminiImageAttachments(
  engine: string | null | undefined,
  existing: readonly AttachmentCandidate[],
  incoming: readonly AttachmentCandidate[],
): GeminiAttachmentValidationResult {
  if (engine !== 'gemini') {
    return {ok: true, totalImageBytes: 0, limitBytes: GEMINI_IMAGE_MAX_BYTES};
  }
  let totalImageBytes = 0;
  for (const item of existing) {
    if (!isImageCandidate(item)) continue;
    const size = Number(item.size || 0);
    if (Number.isFinite(size) && size > 0) totalImageBytes += size;
  }
  for (const item of incoming) {
    if (!isImageCandidate(item)) continue;
    const mime = inferredMime(item);
    if (!GEMINI_SUPPORTED_IMAGE_MIMES.has(mime)) {
      const {locale, t} = getActiveI18n();
      const errorDescriptor: StoredUiError = {
        kind: 'i18n',
        key: 'composerAct.geminiImageFormats',
        ...(item.name ? {params: {name: item.name}} : {paramKeys: {name: 'composerAct.imageFallbackName'}}),
      };
      return {
        ok: false,
        code: 'GEMINI_UNSUPPORTED_IMAGE_FORMAT',
        error: renderStoredUiError(errorDescriptor, locale, t),
        errorDescriptor,
        totalImageBytes,
        limitBytes: GEMINI_IMAGE_MAX_BYTES,
      };
    }
    const size = Number(item.size || 0);
    if (Number.isFinite(size) && size > 0) totalImageBytes += size;
    if (totalImageBytes > GEMINI_IMAGE_MAX_BYTES) {
      const {locale, t} = getActiveI18n();
      const errorDescriptor: StoredUiError = {
        kind: 'i18n',
        key: 'composerAct.geminiImageBudget',
        params: {
          ...(item.name ? {name: item.name} : {}),
          total: totalImageBytes,
          limit: GEMINI_IMAGE_MAX_BYTES,
        },
        ...(!item.name ? {paramKeys: {name: 'composerAct.imageFallbackName'}} : {}),
      };
      return {
        ok: false,
        code: 'GEMINI_IMAGE_BUDGET_EXCEEDED',
        error: renderStoredUiError(errorDescriptor, locale, t),
        errorDescriptor,
        totalImageBytes,
        limitBytes: GEMINI_IMAGE_MAX_BYTES,
      };
    }
  }
  return {ok: true, totalImageBytes, limitBytes: GEMINI_IMAGE_MAX_BYTES};
}
