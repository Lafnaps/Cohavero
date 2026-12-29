import type {Readable} from 'node:stream';
import {isSqliteContent,readContentRange,createContentReadStream,verifyContent,closeContentReadStores,type SqliteContentRef} from './content-storage.ts';
import {isNativeArchive,readNativeArchiveRange,createNativeArchiveReadStream,verifyNativeArchive,type NativeArchiveRef} from './native-archive-storage.ts';
import {
  MAX_STORAGE_RANGE,
  clearBlockReadCache,
  createBlockReadStream,
  readBlockRange,
  validateStorageRange,
  verifyBlockFile,
  type EncodedStorage,
  type StorageOperationOptions,
} from './storage-block-codec.ts';

export {
  DEFAULT_STORAGE_BLOCK,
  MAX_STORAGE_RANGE,
  MAX_WHOLE_BODY,
  inspectEncodedFile,
  isValidEncodedBlockStorage,
  publishEncodedBuffer,
  publishEncodedFile,
  type EncodedBlockStorage,
  type EncodedStorage,
  type EncodingOptions,
  type StorageOperationOptions,
} from './storage-block-codec.ts';

/** Explicit variants; a SQLite reference never masquerades as an encoded filesystem path. */
export type StorageRef=EncodedStorage|SqliteContentRef|NativeArchiveRef;
export type {SqliteContentRef,NativeArchiveRef};

export function clearStorageReadCache() {
  clearBlockReadCache();
  closeContentReadStores();
}

/** Explicit storage is authoritative, even when the old logical/provenance path still exists. */
export function readStorageRange(rawFile:string,storage:StorageRef|undefined,offset:number,length:number,limit=MAX_STORAGE_RANGE):Buffer {
  validateStorageRange(offset,length,limit);
  if(isSqliteContent(storage))return readContentRange(storage,offset,length);
  if(isNativeArchive(storage))return readNativeArchiveRange(storage,offset,length);
  return readBlockRange(rawFile,storage,offset,length);
}

/** Block-bounded decoded delivery. Whole gzip bodies are capped at 64 MiB; native blocks at 4 MiB. */
export function createStorageReadStream(rawFile:string,storage?:StorageRef):Readable {
  if(isSqliteContent(storage))return createContentReadStream(storage);
  if(isNativeArchive(storage))return createNativeArchiveReadStream(storage);
  return createBlockReadStream(rawFile,storage);
}

/** Full, bounded-memory restoration check; no writes and no raw fallback. */
export function verifyEncodedFile(storage:StorageRef,options:StorageOperationOptions={}) {
  if(isSqliteContent(storage))return verifyContent(storage,options);
  if(isNativeArchive(storage))return verifyNativeArchive(storage,options);
  return verifyBlockFile(storage,options);
}
