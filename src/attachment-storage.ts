import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ServerResponse } from "node:http";
import type { Store } from "./store.ts";
import type { Attachment } from "./types.ts";
import {createStorageReadStream,readStorageRange,type StorageOperationOptions} from './storage-codec.ts';
import {
  publishContentStream,
  purgeUnreferencedContent,
  sqliteStorageWritesEnabled,
  isSqliteContent,
  type ContentWriteTracker,
} from './content-storage.ts';
import {detectRasterImageMime} from './document-reader.ts';

export interface ReceiveAttachmentOptions {
  /** Called periodically during streaming and before persisting bytes; throwing aborts cleanly. */
  validate?: () => void;
  /**
   * Atomic commit callback replacing standalone `store.bindContentStore` + `store.addAttachment`.
   * Allows binding the content store, registering the attachment + history artifact, and writing
   * the result message inside ONE SQLite transaction after final Stop/binding validation.
   */
  commit?: (file: Attachment, bindContentStore: () => void) => void;
  /** Checks whether a content object SHA-256 is referenced by committed workspace/cold rows. */
  isContentObjectReferenced?: (objectId: string) => boolean;
}

export function attachmentName(value: string) {
  const name = path.basename(value).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  if (
    !name ||
    name.length > 200 ||
    /^\.+$/.test(name) ||
    /[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
  )
    throw Error("Invalid file name");
  return name;
}
const same = (a: fs.BigIntStats, b: fs.BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino;
const within = (root: string, file: string) => {
  const rel = path.relative(root, file);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(".." + path.sep) &&
    !path.isAbsolute(rel)
  );
};

// A failed attempt owns only one exclusive directory and one inode. Existing
// attachments, replaced paths and unknown contents are never cleanup targets.
export async function receiveAttachment(
  store: Pick<Store, "addAttachment"> & {getContentStoreId?:()=>string|undefined;bindContentStore?:(ref:{database:string;storeId:string})=>void},
  work: string,
  name: string,
  mime: string,
  limit: number,
  source: AsyncIterable<Uint8Array>,
  storageRoot?: string,
  contentDatabase?: string,
  options?: ReceiveAttachmentOptions,
) {
  name = attachmentName(name);
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw Error("Invalid file size limit");
  const root = storageRoot || path.join(work, "attachments");
  fs.mkdirSync(root, { recursive: true });
  const base = fs.realpathSync(root),
    id = randomUUID(),
    dir = path.join(base, id);
  fs.mkdirSync(dir);
  const owner = fs.lstatSync(dir, { bigint: true }),
    temp = path.join(dir, name + ".upload"),
    target = path.join(dir, name);
  let owned: fs.BigIntStats | undefined,
    size = 0,
    validatedAt = 0;
  let contentTracker: ContentWriteTracker | undefined;
  let releaseObjectPin: (() => void) | undefined;
  const hash = createHash("sha256");
  const head = Buffer.alloc(16);
  let headLen = 0;
  try {
    options?.validate?.();
    const output = fs.createWriteStream(temp, { flags: "wx" });
    output.once("open", (fd) => {
      owned = fs.fstatSync(fd, { bigint: true });
    });
    await pipeline(
      Readable.from(source),
      new Transform({
        transform(chunk, _enc, callback) {
          size += chunk.length;
          if (size > limit)
            return callback(
              Object.assign(
                Error(`Maximum file size is ${limit} bytes`),
                { status: 413 },
              ),
            );
          if (options?.validate && size - validatedAt >= 262_144) {
            validatedAt = size;
            try {
              options.validate();
            } catch (err) {
              return callback(err as Error);
            }
          }
          if (headLen < head.length) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const take = Math.min(head.length - headLen, buf.length);
            buf.copy(head, headLen, 0, take);
            headLen += take;
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      }),
      output,
    );
    if (
      !owned ||
      !same(owned, fs.lstatSync(temp, { bigint: true })) ||
      !same(owner, fs.lstatSync(dir, { bigint: true })) ||
      fs.realpathSync(dir) !== dir
    )
      throw Error("Attachment path changed during write");
    const fd = fs.openSync(temp, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Re-check before opening or writing content.sqlite so an abort during file read never touches content.sqlite.
    options?.validate?.();
    const sha256=hash.digest("hex");
    let storage: Awaited<ReturnType<typeof publishContentStream>> | undefined;
    if (contentDatabase && sqliteStorageWritesEnabled()) {
      contentTracker = { insertedChunks: [], touchedChunks: [] };
      storage = await publishContentStream(
        path.resolve(contentDatabase),
        fs.createReadStream(temp),
        {
          expected: { bytes: size, sha256 },
          expectedStoreId: store.getContentStoreId?.(),
          validate: options?.validate,
          tracker: contentTracker,
          onObjectPinned: (release) => {
            releaseObjectPin = release;
          },
        },
      );
    }
    if(storage&&(storage.logicalBytes!==size||storage.logicalSha256!==sha256))throw Error('Attachment content identity differs');
    if(!same(owned,fs.lstatSync(temp,{bigint:true}))||!same(owner,fs.lstatSync(dir,{bigint:true}))||fs.realpathSync(dir)!==dir)throw Error('Attachment staging ownership changed');
    const trimmedMime = String(mime || "").trim().toLowerCase();
    const detectedImageMime =
      !trimmedMime || trimmedMime === "application/octet-stream" || trimmedMime.startsWith("image/")
        ? detectRasterImageMime(head.subarray(0, headLen))
        : null;
    const canonicalMime = detectedImageMime || mime;
    const file: Attachment = {
      id,
      name,
      path: target,
      size,
      sha256,
      ...(storage?{storage}:{}),
      mime: canonicalMime,
      createdAt: new Date().toISOString(),
    };
    if (!storage) {
      fs.renameSync(temp, target);
    }
    if (options?.commit) {
      options.commit(file, () => {
        if (isSqliteContent(storage)) store.bindContentStore?.(storage);
      });
    } else {
      if (isSqliteContent(storage)) store.bindContentStore?.(storage);
      store.addAttachment(file);
    }
    releaseObjectPin?.();
    releaseObjectPin = undefined;
    if (storage) {
      fs.unlinkSync(temp);
      // The path remains provenance; canonical bytes are already durable. Only
      // this attempt's unchanged empty staging directory may be removed.
      if(same(owner,fs.lstatSync(dir,{bigint:true}))&&fs.realpathSync(dir)===dir){
        try{fs.rmdirSync(dir);}catch(error:any){if(error.code!=='ENOTEMPTY'&&error.code!=='EEXIST')throw error;}
      }
    }
    return file;
  } catch (error) {
    releaseObjectPin?.();
    releaseObjectPin = undefined;
    try {
      if (
        fs.realpathSync(dir) === dir &&
        same(owner, fs.lstatSync(dir, { bigint: true }))
      ) {
        for (const file of [temp, target])
          if (
            owned &&
            fs.existsSync(file) &&
            same(owned, fs.lstatSync(file, { bigint: true }))
          )
            fs.unlinkSync(file);
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      }
    } catch {
      /* An unknown/replaced resource is deliberately retained. */
    }
    if (
      contentDatabase &&
      contentTracker &&
      (contentTracker.publishedObjectId ||
        contentTracker.observedObjectId ||
        contentTracker.insertedChunks.length > 0 ||
        contentTracker.touchedChunks.length > 0)
    ) {
      try {
        purgeUnreferencedContent(contentDatabase, contentTracker, options?.isContentObjectReferenced);
      } catch {
        /* Best-effort content rollback preserves existing valid references. */
      }
    }
    throw error;
  }
}

export const HTML_PREVIEW_SANDBOX_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; media-src data: blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

export async function sendHtmlAttachmentPreview(
  res: ServerResponse,
  work: string,
  item: Attachment,
  storageRoot?: string,
) {
  const ext = path.extname(item.name || '').toLowerCase();
  const mimeType = String(item.mime || '').split(';')[0]!.trim().toLowerCase();
  if (ext !== '.html' && ext !== '.htm' && mimeType !== 'text/html') {
    throw Object.assign(new Error('Interactive preview is available for HTML files only'), {status: 415});
  }
  if (item.size > 4 * 1024 * 1024) {
    throw Object.assign(new Error('File is too large for interactive preview'), {status: 413});
  }
  await sendAttachment(
    res,
    work,
    item,
    {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': 'inline',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': HTML_PREVIEW_SANDBOX_CSP,
    },
    storageRoot,
  );
}

export async function sendAttachment(
  res: ServerResponse,
  work: string,
  item: Attachment,
  headers: Record<string, string> = {},
  storageRoot?: string,
) {
  try {
    if(item.storage){
      const root=path.resolve(storageRoot||path.join(work,'attachments'));safeDirectory(root,true);
      if(!within(root,path.resolve(item.path)))throw Object.assign(Error('Attachment is outside the files directory'),{status:403});
      assertAttachmentStorage(item);
      if(res.destroyed)return;
      res.writeHead(200,{'Content-Type':item.mime,'Content-Length':item.size,'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox",'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(item.name)}`,...headers});
      if(res.req?.method==='HEAD'){res.end();return;}
      const stream=createStorageReadStream(item.path,item.storage),closed=()=>stream.destroy();res.once('close',closed);stream.once('close',()=>res.removeListener('close',closed));stream.on('error',()=>res.destroy());stream.pipe(res);return;
    }
    const root = fs.realpathSync(storageRoot || path.join(work, "attachments")),
      file = fs.realpathSync(item.path);
    if (!within(root, file))
      throw Object.assign(Error("Attachment is outside the files directory"), {
        status: 403,
      });
    await sendFile(res, file, item.mime, item.name, item.size, headers);
  } catch (error: any) {
    if (error?.code === "ENOENT")
      throw Object.assign(Error("Attachment file not found"), { status: 404 });
    throw error;
  }
}

export class AttachmentIntegrityError extends Error {
  readonly code = 'ATTACHMENT_INTEGRITY_FAILED';
  readonly permanentPreSubmitRejection = true;
  constructor(message: string) {
    super(message);
    this.name = 'AttachmentIntegrityError';
  }
}
function assertAttachmentStorage(item:Attachment){
 if(!Number.isSafeInteger(item.size)||item.size<0||!/^[a-f0-9]{64}$/.test(item.sha256)||item.storage&&(item.storage.logicalBytes!==item.size||item.storage.logicalSha256!==item.sha256))throw new AttachmentIntegrityError('Attachment logical identity differs');
}
function checkMaterialize(options:StorageOperationOptions){options.signal?.throwIfAborted();if(options.deadline!==undefined&&Date.now()>options.deadline)throw Error('Attachment materialization deadline exceeded');}
function safeDirectory(dir:string,missing=false){let at=path.parse(path.resolve(dir)).root;for(const part of path.resolve(dir).slice(at.length).split(path.sep).filter(Boolean)){at=path.join(at,part);try{if(fs.lstatSync(at).isSymbolicLink())throw new AttachmentIntegrityError('Linked attachment materialization path');}catch(error:any){if(missing&&error.code==='ENOENT')return;throw error;}}}
function verifyMaterialized(file:string,item:Attachment,options:StorageOperationOptions){
 safeDirectory(file);const fd=fs.openSync(file,'r');try{const before=fs.fstatSync(fd,{bigint:true});if(!before.isFile()||before.size!==BigInt(item.size))throw new AttachmentIntegrityError('Attachment materialization size differs');
  const digest=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);let n;while((n=fs.readSync(fd,buffer,0,buffer.length,null))){checkMaterialize(options);digest.update(buffer.subarray(0,n));}
  const after=fs.statSync(file,{bigint:true});if(['dev','ino','size','mtimeNs','ctimeNs'].some(k=>(before as any)[k]!==(after as any)[k])||digest.digest('hex')!==item.sha256)throw new AttachmentIntegrityError('Attachment materialization identity differs');
 }finally{fs.closeSync(fd);}
}
/** Pure canonical path used by materializeAttachment for storage-backed attachments (no FS I/O). */
export function materializedAttachmentPath(
  item: Pick<Attachment, 'path' | 'sha256'>,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const root = pathApi.join(
    pathApi.dirname(pathApi.dirname(pathApi.resolve(item.path))),
    '.native-materialized',
  );
  return pathApi.join(root, item.sha256 + '.bin');
}
/** A native consumer explicitly needs a local file. Publish one verified raw
 * representation per content hash, independent of IDs/names. Work and buffers
 * are bounded by this attachment; no aggregate quota rejects a supported file,
 * and no automatic eviction deletes a path still usable by a native turn. */
export function materializeAttachment(item:Attachment,options:StorageOperationOptions={}):Attachment {
 if(!item.storage)return item;assertAttachmentStorage(item);checkMaterialize(options);
 const target=materializedAttachmentPath(item);
 const root=path.dirname(target);
 safeDirectory(path.dirname(root),true);fs.mkdirSync(root,{recursive:true});safeDirectory(root);
 if(fs.existsSync(target)){verifyMaterialized(target,item,options);return {...item,path:target};}
 const temp=target+'.'+randomUUID()+'.partial',fd=fs.openSync(temp,'wx');let own:fs.BigIntStats|undefined;
 try{
  own=fs.fstatSync(fd,{bigint:true});const digest=createHash('sha256');
  for(let at=0;at<item.size;at+=1024*1024){checkMaterialize(options);const bytes=readStorageRange(item.path,item.storage,at,Math.min(1024*1024,item.size-at));fs.writeFileSync(fd,bytes);digest.update(bytes);}
  if(digest.digest('hex')!==item.sha256)throw new AttachmentIntegrityError('Attachment materialized checksum differs');fs.fsyncSync(fd);checkMaterialize(options);
  try{fs.linkSync(temp,target);}catch(error:any){if(error.code!=='EEXIST')throw error;verifyMaterialized(target,item,options);}
 }finally{fs.closeSync(fd);if(own&&fs.existsSync(temp)&&same(own,fs.lstatSync(temp,{bigint:true})))fs.unlinkSync(temp);}
 checkMaterialize(options);return {...item,path:target};
}
export async function sendFile(
  res: ServerResponse,
  file: string,
  mime: string,
  name: string,
  size?: number,
  headers: Record<string, string> = {},
) {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || (size !== undefined && stat.size !== size))
      throw Object.assign(
        Error("Attachment file changed; re-attach the file"),
        { status: 409 },
      );
    if (res.destroyed) {
      await handle.close();
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": stat.size,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      ...headers,
    });
    if (res.req?.method === "HEAD") {
      await handle.close();
      handle = undefined;
      res.end();
      return;
    }
    const stream = handle.createReadStream();
    handle = undefined;
    const closed = () => stream.destroy();
    res.once("close", closed);
    stream.once("close", () => res.removeListener("close", closed));
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  } catch (error: any) {
    await handle?.close();
    if (error?.code === "ENOENT")
      throw Object.assign(Error("Attachment file not found"), { status: 404 });
    throw error;
  }
}
