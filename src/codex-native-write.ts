import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {createZstdDecompress} from 'node:zlib';
import {
  codexHistoryError, readVerifiedCodexSync, recheckVerifiedReceiptSync, verifySavedNativeSessionAsync,
  type NativeSessionVerifyReceipt,
} from './native-session-verify.ts';

const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const stamp=(s:fs.BigIntStats)=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
const fail=(code:string,detail:string):never=>{throw Object.assign(Error(code+': '+detail+'; native resume not authorized'),{code,nativeHistory:true,status:409});};
function stable(file:string) {
  const before=fs.lstatSync(file,{bigint:true});
  if(!before.isFile()||before.isSymbolicLink())return fail('CodexNativeHistoryInvalid','non-regular transcript');
  const bytes=fs.readFileSync(file);
  if(stamp(before)!==stamp(fs.lstatSync(file,{bigint:true}))||BigInt(bytes.length)!==before.size)
    return fail('CodexNativeHistoryChanged','transcript changed during read');
  return {file,bytes,stamp:stamp(before)};
}
function hasUserMarker(bytes:Buffer,marker:string) {
  if(!marker)return false;
  // Match the existing binding evidence: only user messages, never metadata,
  // assistant output or tool text containing the launch marker.
  for(const line of bytes.subarray(0,8388608).toString('utf8').split('\n').slice(1)) {
    try {
      const row=JSON.parse(line),p=row.payload;
      if(row.type==='response_item'&&p?.role==='user'&&Array.isArray(p.content)&&
        p.content.some((part:any)=>typeof part.text==='string'&&part.text.includes(marker)))return true;
      if(row.type==='event_msg'&&p?.type==='user_message'&&typeof p.message==='string'&&p.message.includes(marker))return true;
    }catch{}
  }
  return false;
}
/** Inspection only. Binding/Save may accept the archive path without changing
 * native representations. The history readers never call the write preparation. */
export function inspectCodexNative(profileRoot:string,id:string,marker='') {
  const {sources: [source], header} = readVerifiedCodexSync(profileRoot, id);
  return {path: source.file, format: source.file.toLowerCase().endsWith('.zst') ? 'jsonl.zst' : 'jsonl',
    header, markerFound: hasUserMarker(source.decoded, marker)};
}
function syncFile(file:string,bytes:Buffer) {
  const fd=fs.openSync(file,'wx');try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function archiveDirectory(profile: string, sessions: string, cache: string, id: string) {
  const relative = path.relative(sessions, cache);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
    return fail('CodexNativeHistoryInvalid', 'archive cache must be outside sessions');
  return path.join(cache, 'codex-native-archives', hash(Buffer.from(profile)).slice(0, 24), id, randomUUID());
}

function restoreFailed(error: NodeJS.ErrnoException & {nativeHistory?: boolean}): never {
  if (error.nativeHistory) throw error;
  return fail('CodexNativeHistoryRestoreFailed', error.code || 'filesystem failure');
}

/** Existing write/resume boundary only. Archive copy precedes publication and
 * source removal. Exclusive link promotion is atomic and cannot replace a
 * competing writer, unlike Node's renameSync. Both names are on the same volume. */
export function prepareCodexNativeFile(profileRoot:string,id:string,cacheRoot:string):string {
  try {
    const {sources: files} = readVerifiedCodexSync(profileRoot, id);
    const source = files.find(item => item.file.toLowerCase().endsWith('.zst'));
    if (!source) return files[0].file;
    const dest = source.file.slice(0, -4), existing = files.length > 1;
    if(!path.isAbsolute(cacheRoot))return fail('CodexNativeHistoryInvalid','exact cache root required');
    fs.mkdirSync(cacheRoot,{recursive:true});
    const backupDir = archiveDirectory(fs.realpathSync(profileRoot), fs.realpathSync(path.join(profileRoot, 'sessions')),
      fs.realpathSync(cacheRoot), id);
    fs.mkdirSync(backupDir,{recursive:true});
    const backup=path.join(backupDir,path.basename(source.file)),backupTmp=backup+'.tmp';
    syncFile(backupTmp,source.bytes);fs.renameSync(backupTmp,backup);
    if(!stable(backup).bytes.equals(source.bytes))return fail('CodexNativeHistoryRestoreFailed','archive backup verification failed; source preserved');
    if(stable(source.file).stamp!==source.stamp)return fail('CodexNativeHistoryChanged','archive changed; backup retained');
    if(!existing) {
      const temp=dest+'.workspace-restore-'+randomUUID();
      syncFile(temp,source.decoded);
      // EEXIST/unsupported-link is a deterministic refusal. Keep the original,
      // backup and temp for inspection; never remove an unowned destination.
      fs.linkSync(temp,dest);fs.unlinkSync(temp);
    }
    if(!stable(dest).bytes.equals(source.decoded)||stable(source.file).stamp!==source.stamp)
      return fail('CodexNativeHistoryChanged','representations changed; source and backup retained');
    fs.unlinkSync(source.file);
    if(fs.existsSync(source.file))return fail('CodexNativeHistoryRestoreFailed','archive removal unconfirmed; backup retained');
    return dest;
  } catch (error: any) { return restoreFailed(error); }
}

function fence(receipt: NativeSessionVerifyReceipt) {
  if (!recheckVerifiedReceiptSync(receipt).available)
    fail('CodexNativeHistoryChanged', 'transcript inventory changed after verification');
}

function unchanged(file: string, expected: string) {
  const st = fs.lstatSync(file, {bigint: true, throwIfNoEntry: false});
  return st?.isFile() && !st.isSymbolicLink() && stamp(st) === expected;
}

/** Re-read the flushed copy against the original verification pass, with a bounded read. */
async function verifyCopy(file: string, size: number, digest: string, code: string) {
  const st = await fs.promises.lstat(file, {bigint: true});
  if (st.isSymbolicLink() || !st.isFile() || st.size !== BigInt(size))
    return fail(code, 'unexpected copy metadata');
  const hash = createHash('sha256');
  const input = fs.createReadStream(file, {end: size});
  for await (const chunk of input) hash.update(chunk);
  if (input.bytesRead !== size || hash.digest('hex') !== digest || !unchanged(file, stamp(st)))
    return fail(code, 'copy verification failed');
  return st;
}

/** Verify and stage large transcripts without reading a whole file on the manager thread. */
export async function prepareCodexNativeFileAsync(profileRoot: string, id: string, cacheRoot: string): Promise<string> {
  const check = await verifySavedNativeSessionAsync({engine: 'codex', id: path.basename(profileRoot), path: profileRoot}, id);
  if (!check.available) throw codexHistoryError(check);
  const {receipt} = check;
  const source = receipt.siblingFiles.find(item => item.file.toLowerCase().endsWith('.zst'));
  if (!source) {
    fence(receipt);
    return receipt.filePath;
  }
  const {archive} = receipt;
  if (!archive || !path.isAbsolute(cacheRoot)) return fail('CodexNativeHistoryInvalid', 'verified archive and exact cache root required');
  const dest = source.file.slice(0, -4);
  try {
    await fs.promises.mkdir(cacheRoot, {recursive: true});
    const backupDir = archiveDirectory(await fs.promises.realpath(profileRoot),
      await fs.promises.realpath(path.join(profileRoot, 'sessions')), await fs.promises.realpath(cacheRoot), id);
    await fs.promises.mkdir(backupDir, {recursive: true});
    const backup = path.join(backupDir, path.basename(source.file));
    const backupTmp = backup + '.tmp';
    const exclusive = {flags: 'wx', flush: true};
    await pipeline(fs.createReadStream(source.file, {end: source.size - 1}), fs.createWriteStream(backupTmp, exclusive));
    await fs.promises.rename(backupTmp, backup);
    if (!unchanged(source.file, source.stamp)) return fail('CodexNativeHistoryChanged', 'archive changed during backup');
    const saved = await verifyCopy(backup, source.size, archive.storedDigest, 'CodexNativeHistoryRestoreFailed');

    let pair = receipt;
    if (receipt.siblingFiles.length === 1) {
      const temp = dest + '.workspace-restore-' + randomUUID();
      const {decodedSize, decodedDigest} = archive;
      async function* bounded(chunks: AsyncIterable<Buffer>) {
        let total = 0;
        for await (const chunk of chunks) {
          total += chunk.length;
          if (total > decodedSize) fail('CodexNativeHistoryChanged', 'unexpected decompressed size');
          yield chunk;
        }
        if (total !== decodedSize) fail('CodexNativeHistoryChanged', 'incomplete decompression');
      }
      await pipeline(fs.createReadStream(backup, {end: source.size - 1}), createZstdDecompress(), bounded,
        fs.createWriteStream(temp, exclusive));
      const staged = await verifyCopy(temp, decodedSize, decodedDigest, 'CodexNativeHistoryChanged');
      // Exclusive link promotion cannot replace a concurrent writer. On failure
      // keep the source and backup, and never unlink an unowned destination.
      fence(receipt);
      if (!unchanged(backup, stamp(saved))) return fail('CodexNativeHistoryRestoreFailed', 'backup changed');
      if (!unchanged(temp, stamp(staged))) return fail('CodexNativeHistoryChanged', 'staged transcript changed');
      await fs.promises.link(temp, dest);
      await fs.promises.unlink(temp);
      // Changing the link count can advance ctime. Check identity and content
      // metadata, then capture the new stamp for both remaining fences.
      const published = fs.lstatSync(dest, {bigint: true, throwIfNoEntry: false});
      if (!published?.isFile() || published.isSymbolicLink() || published.dev !== staged.dev ||
          published.ino !== staged.ino || published.size !== staged.size || published.mtimeNs !== staged.mtimeNs)
        return fail('CodexNativeHistoryChanged', 'published transcript changed');
      const plain = {file: dest, stamp: stamp(published), size: decodedSize};
      pair = {...receipt, filePath: dest, stamp: plain.stamp, siblingFiles: [plain, source]};
    }

    // Equal siblings may already exist after a previous failed archive removal.
    // Fence both representations and the backup before retiring the archive.
    if (!unchanged(backup, stamp(saved))) return fail('CodexNativeHistoryRestoreFailed', 'backup changed');
    fence(pair);
    await fs.promises.unlink(source.file);
    if (fs.lstatSync(source.file, {throwIfNoEntry: false}))
      return fail('CodexNativeHistoryRestoreFailed', 'archive removal unconfirmed');
    fence({...pair, siblingFiles: [pair.siblingFiles[0]]});
    return dest;
  } catch (error: any) { return restoreFailed(error); }
}
