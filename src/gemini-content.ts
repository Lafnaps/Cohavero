import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Attachment,Message} from './types.ts';
import {materializedAttachmentPath} from './attachment-storage.ts';
import {isValidSqliteContentRef} from './content-storage.ts';
import {isValidNativeArchiveRef} from './native-archive-storage.ts';
import {isValidEncodedBlockStorage} from './storage-codec.ts';

// Local buffering budget, NOT an ACP/agy/model limit. Base64 stays below the
// 32 MiB ACP line reader even if the peer echoes an entire image block.
export const GEMINI_IMAGE_BYTES = 20 * 1024 * 1024;
export const GEMINI_SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const HEX_64_RE = /^[a-f0-9]{64}$/;
export type GeminiImage = {type:'image';data:string;mimeType:string};
export type GeminiContent = {type:'text';text:string} | GeminiImage;
export type ImageIdentity = {mimeType:string;bytes:number;sha256:string};
export class GeminiContentRejectedError extends Error {
  readonly code: 'GEMINI_IMAGE_REJECTED' | 'GEMINI_ATTACHMENT_REJECTED';
  readonly permanentPreSubmitRejection = true;
  constructor(code: 'GEMINI_IMAGE_REJECTED' | 'GEMINI_ATTACHMENT_REJECTED', message: string) {
    super(message);
    this.name = 'GeminiContentRejectedError';
    this.code = code;
  }
}
const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const invalid=(reason:string):never=>{throw new GeminiContentRejectedError('GEMINI_IMAGE_REJECTED','Gemini image not submitted: '+reason);};
const invalidAttachment=(reason:string):never=>{throw new GeminiContentRejectedError('GEMINI_ATTACHMENT_REJECTED','Gemini attachment not submitted: '+reason);};
export function isGeminiImageMime(mime:unknown):boolean {
  return typeof mime==='string'&&/^image\//i.test(mime.trim());
}
const isImageMime=isGeminiImageMime;

export function formatGeminiAttachmentNote(
  a: Pick<Attachment, 'name' | 'mime' | 'size' | 'sha256'>,
  file: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const label = typeof a.name === 'string' && a.name.trim() ? a.name : pathApi.basename(file);
  const mime = (typeof a.mime === 'string' && a.mime.trim()) || 'application/octet-stream';
  return `Attachment ${JSON.stringify(label)}: ${file} (MIME ${mime}, ${a.size} bytes, SHA256 ${a.sha256}). File is already saved locally; read it if needed for the task.`;
}

/** Pure read-only validation of an attachment's canonical storage descriptor (no FS I/O). */
export function isValidAttachmentStorageRef(
  a: Pick<Attachment, 'size' | 'sha256' | 'storage'>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const s: unknown = a.storage;
  if (!s || typeof s !== 'object') return false;
  if (isValidSqliteContentRef(s, platform)) {
    if (s.logicalBytes !== a.size || s.logicalSha256 !== a.sha256) return false;
    try {
      assertLocalMaterializedPath(s.database, invalidAttachment, platform);
      return true;
    } catch {
      return false;
    }
  }
  if (isValidEncodedBlockStorage(s)) {
    return s.logicalBytes === a.size && s.logicalSha256 === a.sha256;
  }
  if (isValidNativeArchiveRef(s, platform)) {
    if (s.logicalBytes !== a.size || s.logicalSha256 !== a.sha256) return false;
    try {
      assertLocalMaterializedPath(s.file, invalidAttachment, platform);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Pure read-only calculation of the single canonical local path dispatched by materializeAttachment + geminiPromptContent. */
export function expectedGeminiAttachmentPath(
  a: Pick<Attachment, 'path' | 'mime' | 'size' | 'sha256' | 'storage'>,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (
    typeof a.path !== 'string' ||
    typeof a.mime !== 'string' ||
    !Number.isSafeInteger(a.size) ||
    a.size < 0 ||
    typeof a.sha256 !== 'string' ||
    !HEX_64_RE.test(a.sha256)
  ) {
    return null;
  }
  let direct: string;
  try {
    direct = assertLocalMaterializedPath(a.path, invalidAttachment, platform);
  } catch {
    return null;
  }
  if (a.storage === undefined) return direct;
  if (!isValidAttachmentStorageRef(a, platform)) return null;
  const matRaw = materializedAttachmentPath({path: direct, sha256: a.sha256}, platform);
  try {
    return assertLocalMaterializedPath(matRaw, invalidAttachment, platform);
  } catch {
    return null;
  }
}

export interface ValidatedGeminiAttachments {
  imageFiles: Attachment[];
  nonImageFiles: Array<{attachment: Attachment; file: string}>;
  totalImageBytes: number;
}

/**
 * Pure fail-closed validation of `message.attachments` and bound `Attachment` metadata,
 * mirroring the submission checks enforced by `materializeAttachment` + `geminiPromptContent`
 * (without filesystem reads or writes).
 */
export function validateGeminiAttachmentBindings(
  message: Pick<Message, 'attachments'>,
  attachments: readonly Attachment[] | undefined,
  platform: NodeJS.Platform = process.platform,
): ValidatedGeminiAttachments | null {
  if (!Array.isArray(message.attachments)) return null;
  const expectedIds = message.attachments;
  if (expectedIds.some((id) => typeof id !== 'string' || !id)) return null;
  if (new Set(expectedIds).size !== expectedIds.length) return null;

  if (!expectedIds.length) {
    if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length !== 0)) {
      return null;
    }
    return {imageFiles: [], nonImageFiles: [], totalImageBytes: 0};
  }

  if (
    !Array.isArray(attachments) ||
    attachments.length !== expectedIds.length ||
    attachments.some((a, i) => !a || a.id !== expectedIds[i])
  ) {
    return null;
  }

  let totalImageBytes = 0;
  const imageFiles: Attachment[] = [];
  const nonImageFiles: Array<{attachment: Attachment; file: string}> = [];

  for (const a of attachments) {
    const img = isGeminiImageMime(a.mime);
    if (
      typeof a.path !== 'string' ||
      typeof a.mime !== 'string' ||
      !Number.isSafeInteger(a.size) ||
      (img ? a.size <= 0 : a.size < 0) ||
      typeof a.sha256 !== 'string' ||
      !HEX_64_RE.test(a.sha256)
    ) {
      return null;
    }
    const canonicalPath = expectedGeminiAttachmentPath(a, platform);
    if (!canonicalPath) return null;
    if (img) {
      if (!GEMINI_SUPPORTED_IMAGE_MIMES.has(a.mime)) return null;
      totalImageBytes += a.size;
      if (totalImageBytes > GEMINI_IMAGE_BYTES) return null;
      imageFiles.push(a);
    } else {
      nonImageFiles.push({attachment: a, file: canonicalPath});
    }
  }

  return {imageFiles, nonImageFiles, totalImageBytes};
}

/** Strict local-root validation before AND after OS normalization (no UNC, device prefix, URL, ADS or drive-relative paths). */
export function assertLocalMaterializedPath(
  rawPath: unknown,
  reject: (reason: string) => never = invalid,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof rawPath !== 'string' || !rawPath || /[\x00-\x1f]/.test(rawPath)) reject('local materialized attachment required');
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(rawPath) || /^(?:data|file):/i.test(rawPath) || /^[\\/]{2}/.test(rawPath)) {
    reject('local materialized attachment required');
  }
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.slice(2).includes(':')) reject('local materialized attachment required');
    const resolved = path.win32.resolve(rawPath);
    const parsed = path.win32.parse(resolved);
    if (!/^[A-Za-z]:\\$/.test(parsed.root) || resolved.startsWith('\\\\') || resolved.slice(2).includes(':') || resolved[0].toLowerCase() !== rawPath[0].toLowerCase()) {
      reject('local materialized attachment required');
    }
    return resolved;
  }
  if (!path.posix.isAbsolute(rawPath) || rawPath.startsWith('//')) reject('local materialized attachment required');
  const resolved = path.posix.resolve(rawPath);
  if (!path.posix.isAbsolute(resolved) || resolved.startsWith('//')) reject('local materialized attachment required');
  return resolved;
}

// ITU-T T.81 SOF markers that carry valid image frame dimensions (height, width).
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);

// Verify primary image container boundaries, not vendor-specific metadata trailers.
// Modern phones and cameras legitimately append Gain Maps (Ultra HDR / MPF),
// Samsung SEF, Motion Photo MP4, Depth Maps, MakerNotes, or padding after EOI/IEND.
// Original bytes and SHA-256 identity remain untouched (same as Codex and Claude).
// No file extensions, data URIs, URL fetches, or text paths are media evidence.
function container(bytes:Buffer,mime:string) {
  if(mime==='image/png') {
    if(!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))invalid('MIME/signature mismatch');
    let at=8,header=false,data=false;
    while(at+12<=bytes.length) {
      const n=bytes.readUInt32BE(at),end=at+12+n;
      if(end>bytes.length)invalid('truncated PNG');
      const kind=bytes.toString('ascii',at+4,at+8);
      let crc=0xffffffff;
      for(let p=at+4;p<end-4;p++){crc^=bytes[p];for(let j=0;j<8;j++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
      if(((crc^0xffffffff)>>>0)!==bytes.readUInt32BE(end-4))invalid('PNG checksum mismatch');
      if(!header){if(kind!=='IHDR'||n!==13||!bytes.readUInt32BE(at+8)||!bytes.readUInt32BE(at+12))invalid('invalid PNG header');header=true;}
      else if(kind==='IHDR')invalid('duplicate PNG header');
      if(kind==='IDAT'&&n>0)data=true;
      if(kind==='IEND'){if(n!==0||!data)invalid('invalid PNG end');return;}
      at=end;
    }
    invalid('truncated PNG');
  }
  if(mime==='image/jpeg') {
    if(bytes.length<8||bytes[0]!==0xff||bytes[1]!==0xd8)invalid('MIME/signature mismatch');
    let at=2,frame=false,scan=false;
    while(at<bytes.length) {
      if(bytes[at++]!==0xff)invalid('invalid JPEG marker');
      while(at<bytes.length&&bytes[at]===0xff)at++;
      if(at>=bytes.length)invalid('truncated JPEG');
      const marker=bytes[at++];
      if(marker===0xd9){if(!frame||!scan)invalid('invalid JPEG end');return;}
      if(marker===0x00||marker===0xd8)invalid('invalid JPEG marker');
      if(marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;
      if(at+2>bytes.length)invalid('truncated JPEG');
      const n=bytes.readUInt16BE(at);if(n<2||at+n>bytes.length)invalid('truncated JPEG');
      if(JPEG_SOF_MARKERS.has(marker)){if(n<8||!bytes.readUInt16BE(at+3)||!bytes.readUInt16BE(at+5))invalid('invalid JPEG frame');frame=true;}
      at+=n;
      if(marker===0xda){
        scan=true;
        while(at<bytes.length){
          if(bytes[at]!==0xff){at++;continue;}
          let probe=at+1;
          while(probe<bytes.length&&bytes[probe]===0xff)probe++;
          if(probe>=bytes.length){at=probe;break;}
          const next=bytes[probe];
          if((probe===at+1&&next===0x00)||(next>=0xd0&&next<=0xd7)){at=probe+1;continue;}
          break;
        }
      }
    }
    invalid('truncated JPEG');
  }
  if(mime==='image/webp') {
    if(bytes.length<20||bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WEBP')invalid('MIME/signature mismatch');
    const riffSize=bytes.readUInt32LE(4),riffEnd=8+riffSize;
    if(riffSize<12||riffEnd>bytes.length)invalid('truncated WebP');
    let at=12,data=false;
    while(at+8<=riffEnd){const kind=bytes.toString('ascii',at,at+4),n=bytes.readUInt32LE(at+4);at+=8+n+(n&1);if(at>riffEnd)invalid('truncated WebP');if(['VP8 ','VP8L','ANMF'].includes(kind)&&n>0)data=true;}
    if(at!==riffEnd||!data)invalid('invalid WebP container');return;
  }
  invalid('unsupported MIME; use PNG, JPEG or WebP');
}
const PERMANENT_ATTACHMENT_FS_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'ELOOP',
  'ENAMETOOLONG',
  'EINVAL',
]);
function rethrowAttachmentReadError(error: unknown, isImage: boolean): never {
  if (error instanceof GeminiContentRejectedError) throw error;
  const code = typeof (error as any)?.code === 'string' ? String((error as any).code) : '';
  if (PERMANENT_ATTACHMENT_FS_CODES.has(code)) {
    if (isImage) invalid('verified local attachment unavailable');
    invalidAttachment('verified local attachment unavailable');
  }
  // Transient OS I/O errors (e.g. EBUSY, EAGAIN, EMFILE, ENFILE, EINTR) must NOT be
  // classified as permanent content rejections so the valid user message stays queued for manual retry.
  throw new Error(
    `${isImage ? 'Gemini image' : 'Gemini attachment'} not submitted: temporary local attachment read error${code ? ` (${code})` : ''}`,
  );
}
async function regularPath(file:string,reject:(reason:string)=>never=invalid) {
  let at=path.parse(file).root;
  for(const part of file.slice(at.length).split(path.sep).filter(Boolean)){at=path.join(at,part);if((await fs.lstat(at)).isSymbolicLink())reject('linked attachment path');}
}
async function verifiedBytes(a:Attachment) {
  const file=assertLocalMaterializedPath(a.path,invalid);
  try {
    await regularPath(file,invalid);const fd=await fs.open(file,'r');
    try {
      const before=await fd.stat({bigint:true});if(!before.isFile()||before.size!==BigInt(a.size))invalid('file size changed');
      const bytes=Buffer.alloc(a.size);let at=0;
      while(at<bytes.length){const {bytesRead}=await fd.read(bytes,at,Math.min(64*1024,bytes.length-at),at);if(!bytesRead)invalid('truncated file');at+=bytesRead;}
      if((await fd.read(Buffer.alloc(1),0,1,at)).bytesRead)invalid('file grew');
      await regularPath(file,invalid);const after=await fs.stat(file,{bigint:true}),handle=await fd.stat({bigint:true});
      if(['dev','ino','size','mtimeNs','ctimeNs'].some(k=>(before as any)[k]!==(after as any)[k]||(before as any)[k]!==(handle as any)[k])||digest(bytes)!==a.sha256)invalid('byte identity changed');
      container(bytes,a.mime);return bytes;
    } finally {await fd.close();}
  }catch(error){return rethrowAttachmentReadError(error,true);}
}

async function verifiedLocalFile(a:Attachment):Promise<string> {
  const file=assertLocalMaterializedPath(a.path,invalidAttachment);
  try {
    await regularPath(file,invalidAttachment);const fd=await fs.open(file,'r');
    try {
      const before=await fd.stat({bigint:true});if(!before.isFile()||before.size!==BigInt(a.size))invalidAttachment('file size changed');
      const hash=createHash('sha256'),chunk=Buffer.alloc(Math.min(64*1024,Math.max(1,a.size)));
      let at=0;
      while(at<a.size){
        const want=Math.min(chunk.length,a.size-at);
        const {bytesRead}=await fd.read(chunk,0,want,at);
        if(!bytesRead)invalidAttachment('truncated file');
        hash.update(bytesRead===chunk.length?chunk:chunk.subarray(0,bytesRead));
        at+=bytesRead;
      }
      if((await fd.read(Buffer.alloc(1),0,1,at)).bytesRead)invalidAttachment('file grew');
      await regularPath(file,invalidAttachment);const after=await fs.stat(file,{bigint:true}),handle=await fd.stat({bigint:true});
      if(['dev','ino','size','mtimeNs','ctimeNs'].some(k=>(before as any)[k]!==(after as any)[k]||(before as any)[k]!==(handle as any)[k])||hash.digest('hex')!==a.sha256)invalidAttachment('byte identity changed');
      return file;
    } finally {await fd.close();}
  }catch(error){return rethrowAttachmentReadError(error,false);}
}

/** Manager resolves canonical IDs and materializes storage; never trust a path
 * supplied in user text. Recheck the exact attachment list and immutable bytes. */
export async function geminiPromptContent(message:Message,attachments:Attachment[],imageCapability:unknown):Promise<GeminiContent[]> {
  if(!Array.isArray(message.attachments)||message.attachments.length!==attachments.length||new Set(message.attachments).size!==attachments.length||attachments.some((a,i)=>!a||a.id!==message.attachments[i]))invalid('input attachment binding differs');
  if(!attachments.length)return [{type:'text',text:message.text}];
  let totalImageBytes=0;
  const imageFiles:Attachment[]=[];
  const nonImageFiles:Attachment[]=[];
  for(const a of attachments) {
    const img=isImageMime(a.mime);
    const reject=img?invalid:invalidAttachment;
    if(typeof a.path!=='string'||typeof a.mime!=='string'||!Number.isSafeInteger(a.size)||(img?a.size<=0:a.size<0)||typeof a.sha256!=='string'||!/^[a-f0-9]{64}$/.test(a.sha256))reject('content identity missing');
    if(a.storage!==undefined&&(!a.storage||typeof a.storage!=='object'||a.storage.logicalBytes!==a.size||a.storage.logicalSha256!==a.sha256))reject('canonical storage identity differs');
    if(img) {
      if(!GEMINI_SUPPORTED_IMAGE_MIMES.has(a.mime))invalid('unsupported MIME; use PNG, JPEG or WebP');
      totalImageBytes+=a.size;if(totalImageBytes>GEMINI_IMAGE_BYTES)invalid('local image budget exceeded (20 MiB total per prompt)');
      imageFiles.push({...a});
    } else {
      nonImageFiles.push({...a});
    }
  }
  if(imageFiles.length&&imageCapability!==true)invalid('agent did not advertise ACP image capability');
  const fileNotes:string[]=[];
  for(const a of nonImageFiles) {
    const file=await verifiedLocalFile(a);
    fileNotes.push(formatGeminiAttachmentNote(a,file));
  }
  const combinedText=[message.text,...fileNotes].filter(Boolean).join('\n\n');
  const content:GeminiContent[]=combinedText?[{type:'text',text:combinedText}]:[];
  for(const a of imageFiles)content.push({type:'image',mimeType:a.mime,data:(await verifiedBytes(a)).toString('base64')});
  return content;
}

export function geminiImageIdentity(content:any):ImageIdentity|null {
  if(content?.type!=='image'||typeof content.mimeType!=='string'||typeof content.data!=='string'||!content.data.length||content.data.length>Math.ceil(GEMINI_IMAGE_BYTES/3)*4||content.data.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(content.data))return null;
  const bytes=Buffer.from(content.data,'base64');if(bytes.length>GEMINI_IMAGE_BYTES||bytes.toString('base64')!==content.data)return null;
  return {mimeType:content.mimeType,bytes:bytes.length,sha256:digest(bytes)};
}

/** No raw base64/URI/metadata from an image echo is persisted as an ACP event. */
export function geminiContentEvent(frame:any) {
  const content=frame?.params?.update?.content;
  if(content?.type!=='image')return frame;
  return {...frame,params:{...frame.params,update:{...frame.params.update,content:{type:'image',redacted:true,identity:geminiImageIdentity(content)}}}};
}
