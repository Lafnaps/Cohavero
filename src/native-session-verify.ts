import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pipeline} from 'node:stream/promises';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {Worker} from 'node:worker_threads';
import {createZstdDecompress, zstdDecompressSync} from 'node:zlib';
import type {Config} from './config.ts';
import {sameGeminiProfile} from './gemini-integration.ts';
import {resolveGeminiProfileById} from './gemini-profiles.ts';
import {geminiNativePath} from './gemini-protocol.ts';
import type {Conversation, Engine, GeminiProfileBinding, Profile} from './types.ts';

type NativeProfile = Pick<Profile, 'engine' | 'id' | 'path' | 'geminiAppDataDir'>;
export type SavedSessionUnavailableReason = 'missing' | 'archived' | 'invalid' | 'ambiguous';
type HistoryProblem = 'conflict' | 'changed';
type Candidate = {file: string; stamp: string; size: number};
export interface NativeSessionVerifyReceipt {
  engine: Engine;
  profileId: string;
  profilePath: string;
  sessionId: string;
  filePath: string;
  stamp: string;
  siblingFiles: Candidate[];
  archivedInCodex?: true;
  sessionTimestamp?: string;
  storedDigest?: string;
  archive?: {storedDigest: string; decodedDigest: string; decodedSize: number};
  geminiBinding?: GeminiProfileBinding;
}
export type NativeSessionCheck =
  | {available: true; receipt: NativeSessionVerifyReceipt}
  | {available: false; reason: SavedSessionUnavailableReason; detail: string; problem?: HistoryProblem;
      archivedFilePath?: string; archivedProfileId?: string};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxBytes = 512 * 1024 * 1024;
const maxLineBytes = 16 * 1024 * 1024;
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
export {stamp as nativeFileStamp};

class HistoryError extends Error {
  readonly reason: SavedSessionUnavailableReason;
  readonly problem?: HistoryProblem;
  constructor(reason: SavedSessionUnavailableReason, problem?: HistoryProblem) {
    super(problem || reason);
    this.reason = reason;
    this.problem = problem;
  }
}
function unavailable(engine: Engine, error: unknown): Extract<NativeSessionCheck, {available: false}> {
  const reason = error instanceof HistoryError ? error.reason : 'invalid';
  const problem = error instanceof HistoryError && error.problem;
  return {available: false, reason, ...(problem && {problem}),
    detail: 'Saved ' + engine + ' session is unavailable on disk (' + reason + ').'};
}
export function confirmedMissing(check?: NativeSessionCheck): boolean {
  return !!check && !check.available && check.reason === 'missing';
}

function configuredBinding(cfg: Config, id: string): GeminiProfileBinding {
  const resolved = resolveGeminiProfileById(cfg, id);
  if (!resolved.ok) throw new HistoryError(resolved.code === 'profile_ambiguous' ? 'ambiguous' : 'invalid');
  return resolved.binding;
}

function geminiBindingForVerification(cfg: Config, id: string): GeminiProfileBinding {
  const binding = configuredBinding(cfg, id);
  // A missing sibling is tolerated by launch discovery, but cannot prove a unique storage inventory.
  for (const other of cfg.geminiProfiles || []) {
    if (other.id !== id) configuredBinding(cfg, other.id);
    const st = fs.lstatSync(other.path);
    if (!path.isAbsolute(other.path) || !st.isDirectory() || st.isSymbolicLink()) throw new HistoryError('invalid');
  }
  return binding;
}

export function unavailableProfileReason(cfg: Config | undefined, engine: Engine, id: string): SavedSessionUnavailableReason {
  if (engine === 'gemini' && cfg) {
    try { geminiBindingForVerification(cfg, id); }
    catch (error) { if (error instanceof HistoryError) return error.reason; }
  }
  return 'invalid';
}

function resolveBinding(profile: NativeProfile, cfg?: Config, chat?: Conversation): GeminiProfileBinding {
  const expected = {id: profile.id, path: fs.realpathSync(profile.path), appDataDir: profile.geminiAppDataDir || 'antigravity-cli'};
  const binding = cfg ? geminiBindingForVerification(cfg, profile.id) : expected;
  if (path.relative(expected.path, profile.path) || !sameGeminiProfile(binding, expected) ||
      (chat?.profileBinding && !sameGeminiProfile(binding, chat.profileBinding)) ||
      (chat?.executionBinding?.profileBinding && !sameGeminiProfile(binding, chat.executionBinding.profileBinding))) {
    throw new HistoryError('invalid');
  }
  return binding;
}

type Scan = {
  profile: NativeProfile;
  sessionId: string;
  archivedInCodex?: true;
  geminiBinding?: GeminiProfileBinding;
  pending: {file: string; directory: boolean; optional?: boolean; depth?: number}[];
  plain: Candidate[];
  archives: Candidate[];
  misplacedClaude?: boolean;
};

function plan(profile: NativeProfile, sessionId: string, cfg?: Config, chat?: Conversation, archivedInCodex?: true): Scan {
  if (!path.isAbsolute(profile.path) || typeof sessionId !== 'string' || !uuid.test(sessionId)) throw new HistoryError('invalid');
  const scan: Scan = {profile, sessionId, pending: [], plain: [], archives: [], archivedInCodex};
  if (profile.engine === 'gemini') {
    scan.geminiBinding = resolveBinding(profile, cfg, chat);
    const file = geminiNativePath(profile, sessionId);
    scan.pending.push({file, directory: false, optional: true},
      {file: path.dirname(file), directory: true, optional: true},
      {file: path.dirname(path.dirname(file)), directory: true, optional: true});
  } else {
    const file = path.join(profile.path, archivedInCodex ? 'archived_sessions' : profile.engine === 'codex' ? 'sessions' : 'projects');
    scan.pending.push({file, directory: true, optional: true, depth: 0});
  }
  // Pop root first. Every component through the profile is mandatory and must
  // be a real directory before absence in optional storage can mean missing.
  const resolved = path.resolve(profile.path);
  const root = path.parse(resolved).root;
  for (let dir = resolved; ; dir = path.dirname(dir)) {
    scan.pending.push({file: dir, directory: true});
    if (dir === root) break;
  }
  return scan;
}

function enqueueChildren(scan: Scan, dir: string, depth: number, entries: fs.Dirent[]) {
  const id = scan.sessionId.toLowerCase();
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new HistoryError('invalid');
    const name = entry.name.toLowerCase();
    const matches = scan.profile.engine === 'claude' ? name === id + '.jsonl'
      : name.startsWith('rollout-') && (name.endsWith('-' + id + '.jsonl') || name.endsWith('-' + id + '.jsonl.zst'));
    if (matches && scan.profile.engine === 'claude' && depth !== 1) scan.misplacedClaude = true;
    else if (matches) scan.pending.push({file: path.join(dir, entry.name), directory: false});
    else if (entry.isDirectory()) scan.pending.push({file: path.join(dir, entry.name), directory: true, depth: depth + 1});
  }
}

function inspectEntry(scan: Scan, item: Scan['pending'][number], st: fs.BigIntStats): number | undefined {
  const {file, directory} = item;
  if (st.isSymbolicLink() || !(directory ? st.isDirectory() : st.isFile())) throw new HistoryError('invalid');
  if (directory) return item.depth;
  if (scan.geminiBinding && path.relative(file, fs.realpathSync(file))) throw new HistoryError('invalid');
  const list = file.toLowerCase().endsWith('.zst') ? scan.archives : scan.plain;
  list.push({file, stamp: stamp(st), size: Number(st.size)});
}

function finishScan(scan: Scan): NativeSessionVerifyReceipt {
  const {plain, archives, profile, sessionId, geminiBinding} = scan;
  // A misplaced copy invalidates the lookup. Preserve the duplicate diagnostic
  // if the same ID also occurs in a resumable project.
  if (scan.misplacedClaude) throw new HistoryError(plain.length ? 'ambiguous' : 'invalid');
  if (plain.length > 1 || archives.length > 1) throw new HistoryError('ambiguous');
  // Restoring one of two archived representations would leave a second binding behind.
  if (scan.archivedInCodex && plain.length && archives.length) throw new HistoryError('invalid', 'conflict');
  const siblingFiles = [...plain, ...archives];
  const first = siblingFiles[0];
  if (!first) throw new HistoryError('missing');
  if (plain.length && archives.length && archives[0].file.slice(0, -4) !== first.file) {
    throw new HistoryError('invalid', 'conflict');
  }
  return {engine: profile.engine, profilePath: profile.path, profileId: profile.id, sessionId,
    filePath: first.file, stamp: first.stamp, siblingFiles, geminiBinding,
    ...(scan.archivedInCodex && {archivedInCodex: true})};
}

function scanSync(scan: Scan): NativeSessionVerifyReceipt {
  while (scan.pending.length) {
    const item = scan.pending.pop()!;
    const st = fs.lstatSync(item.file, {bigint: true, throwIfNoEntry: false});
    if (!st) throw new HistoryError(item.optional ? 'missing' : 'invalid');
    const depth = inspectEntry(scan, item, st);
    if (depth !== undefined) enqueueChildren(scan, item.file, depth, fs.readdirSync(item.file, {withFileTypes: true}));
  }
  return finishScan(scan);
}

async function scanAsync(scan: Scan): Promise<NativeSessionVerifyReceipt> {
  while (scan.pending.length) {
    const item = scan.pending.pop()!;
    let st: fs.BigIntStats;
    try { st = await fs.promises.lstat(item.file, {bigint: true}); }
    catch (error) {
      if (item.optional && (error as NodeJS.ErrnoException).code === 'ENOENT') throw new HistoryError('missing');
      throw error;
    }
    const depth = inspectEntry(scan, item, st);
    if (depth !== undefined) {
      enqueueChildren(scan, item.file, depth, await fs.promises.readdir(item.file, {withFileTypes: true}));
    }
  }
  return finishScan(scan);
}

function archiveFallback(scan: Scan, error: unknown) {
  if (scan.profile.engine !== 'codex' || !(error instanceof HistoryError) || error.reason !== 'missing') throw error;
  return plan(scan.profile, scan.sessionId, undefined, undefined, true);
}

function locateSync(scan: Scan) {
  try { return scanSync(scan); }
  catch (error) { return scanSync(archiveFallback(scan, error)); }
}

async function locateAsync(scan: Scan) {
  try { return await scanAsync(scan); }
  catch (error) { return scanAsync(archiveFallback(scan, error)); }
}

function sessionCheck(receipt: NativeSessionVerifyReceipt): NativeSessionCheck {
  return receipt.archivedInCodex
    ? {available: false, reason: 'archived', detail: 'Saved codex session is archived in archived_sessions.',
      archivedFilePath: receipt.filePath, archivedProfileId: receipt.profileId}
    : {available: true, receipt};
}

function checkReceipt(before: NativeSessionVerifyReceipt, after: NativeSessionVerifyReceipt) {
  if (before.sessionId !== after.sessionId || before.profilePath !== after.profilePath || before.profileId !== after.profileId || before.engine !== after.engine ||
      (before.engine === 'gemini' && !sameGeminiProfile(before.geminiBinding, after.geminiBinding)) ||
      before.siblingFiles.length !== after.siblingFiles.length ||
      before.siblingFiles.some(({file, stamp}, i) => file !== after.siblingFiles[i].file || stamp !== after.siblingFiles[i].stamp)) {
    throw new HistoryError('invalid', 'changed');
  }
}

/** Commit fence. Re-enumerate matching names and metadata only, never open a transcript. */
export function recheckVerifiedReceiptSync(receipt: NativeSessionVerifyReceipt, cfg?: Config, profile?: NativeProfile): NativeSessionCheck {
  try {
    const current = profile || {engine: receipt.engine, id: receipt.profileId, path: receipt.profilePath,
      geminiAppDataDir: receipt.geminiBinding?.appDataDir};
    const scan = plan(current, receipt.sessionId, cfg);
    if (receipt.profilePath !== current.path || (receipt.geminiBinding && !sameGeminiProfile(receipt.geminiBinding, scan.geminiBinding))) {
      throw new HistoryError('invalid', 'changed');
    }
    const now = locateSync(scan);
    if (now.archivedInCodex) return sessionCheck(now);
    checkReceipt(receipt, now);
    return {available: true, receipt};
  } catch (error) { return unavailable(receipt.engine, error); }
}

/** The same line parser handles streaming reads, sync inspection and Codex restore. */
function transcript(engine: Engine, sessionId: string, hashContent = false) {
  const hash = hashContent ? createHash('sha256') : undefined;
  const decoder = new TextDecoder('utf-8', {fatal: true});
  const parts: Buffer[] = [];
  let total = 0, pending = 0, matched = false;
  let header: {type: 'session_meta'; payload: {id: string; timestamp?: unknown}} | undefined;
  function line() {
    const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, pending);
    parts.length = pending = 0;
    const text = decoder.decode(bytes);
    if (!text.trim()) return;
    const row = JSON.parse(text);
    if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new HistoryError('invalid');
    if (engine === 'codex') {
      if (!matched || row.type === 'session_meta') {
        if (row.type !== 'session_meta' || row.payload?.id !== sessionId) throw new HistoryError('invalid');
        header ??= row;
        matched = true;
      }
    } else {
      for (const key of ['sessionId', 'session_id']) {
        if (!Object.hasOwn(row, key)) continue;
        if (typeof row[key] !== 'string' || row[key].toLowerCase() !== sessionId.toLowerCase()) throw new HistoryError('invalid');
        matched = true;
      }
    }
  }
  return {
    add(chunk: Buffer) {
      total += chunk.length;
      if (total > maxBytes) throw new HistoryError('invalid');
      hash?.update(chunk);
      for (let start = 0; start < chunk.length;) {
        const nl = chunk.indexOf(10, start);
        const end = nl === -1 ? chunk.length : nl;
        pending += end - start;
        if (pending > maxLineBytes) throw new HistoryError('invalid');
        parts.push(chunk.subarray(start, end));
        if (nl !== -1) line();
        start = end + 1;
      }
    },
    finish() {
      if (pending) line();
      if (!matched) throw new HistoryError('invalid');
      return {header, digest: hash?.digest('hex'), size: total};
    },
  };
}

function checkDatabase(file: string) {
  const fd = fs.openSync(file, 'r');
  try {
    const magic = Buffer.from('SQLite format 3\0');
    const bytes = Buffer.alloc(magic.length);
    if (fs.fstatSync(fd).size < 100 || fs.readSync(fd, bytes) !== bytes.length || !bytes.equals(magic)) {
      throw new HistoryError('invalid');
    }
  } finally { fs.closeSync(fd); }
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new HistoryError('invalid');
  } finally { db.close(); }
}

// DatabaseSync can scan the entire database. Keep that work off the HTTP event loop
// using an inline worker so esbuild-compiled compact releases need no sidecar module file.
const QUICK_CHECK_WORKER_CODE = [
  "const fs = require('node:fs');",
  "const {DatabaseSync} = require('node:sqlite');",
  "const {parentPort, workerData} = require('node:worker_threads');",
  "const fd = fs.openSync(workerData.file, 'r');",
  'try {',
  "  const magic = Buffer.from('SQLite format 3\\0');",
  '  const bytes = Buffer.alloc(magic.length);',
  "  if (fs.fstatSync(fd).size < 100 || fs.readSync(fd, bytes) !== bytes.length || !bytes.equals(magic)) throw Error('invalid');",
  '} finally { fs.closeSync(fd); }',
  'const db = new DatabaseSync(workerData.file, {readOnly: true});',
  'try {',
  "  if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw Error('invalid');",
  '} finally { db.close(); }',
  "parentPort.postMessage('ok');",
].join('\n');

function checkDatabaseAsync(file: string) {
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(QUICK_CHECK_WORKER_CODE, {
      eval: true,
      execArgv: [],
      workerData: {file},
    });
    let verified = false;
    worker.once('message', message => { verified = message === 'ok'; });
    worker.once('error', () => reject(new HistoryError('invalid')));
    worker.once('exit', code => code === 0 && verified ? resolve() : reject(new HistoryError('invalid')));
  });
}

async function validateAsync(receipt: NativeSessionVerifyReceipt) {
  if (receipt.engine === 'gemini') return checkDatabaseAsync(receipt.filePath);
  let digest: string | undefined;
  for (const {file, size} of receipt.siblingFiles) {
    if (size > maxBytes) throw new HistoryError('invalid');
    const stored = file.toLowerCase().endsWith('.zst') ? createHash('sha256') : undefined;
    const parser = transcript(receipt.engine, receipt.sessionId, !!stored || receipt.siblingFiles.length > 1 || receipt.archivedInCodex);
    // The inclusive end allows one extra byte to detect growth without following an ongoing append.
    const source = fs.createReadStream(file, {end: size});
    const consume = async (chunks: AsyncIterable<Buffer>) => {
      let budget = 0;
      for await (const chunk of chunks) {
        parser.add(chunk);
        budget += chunk.length;
        if (budget >= 1024 * 1024) { await yieldTurn(); budget = 0; }
      }
    };
    if (stored) {
      source.on('data', chunk => stored.update(chunk));
      await pipeline(source, createZstdDecompress(), consume);
    } else await pipeline(source, consume);
    if (source.bytesRead !== size) throw new HistoryError('invalid', 'changed');
    const parsed = parser.finish();
    if (digest && digest !== parsed.digest) throw new HistoryError('invalid', 'conflict');
    digest = parsed.digest;
    if (stored) receipt.archive = {storedDigest: stored.digest('hex'), decodedDigest: parsed.digest!, decodedSize: parsed.size};
    if (receipt.archivedInCodex) {
      receipt.storedDigest = receipt.archive?.storedDigest ?? parsed.digest;
      const timestamp = parsed.header?.payload.timestamp;
      if (typeof timestamp === 'string') receipt.sessionTimestamp = timestamp;
    }
  }
}

function readCodexSourceSync(candidate: Candidate) {
  const {file} = candidate;
  if (candidate.size > maxBytes) throw new HistoryError('invalid');
  const bytes = fs.readFileSync(file);
  if (bytes.length !== candidate.size) throw new HistoryError('invalid', 'changed');
  const decoded = file.toLowerCase().endsWith('.zst') ? zstdDecompressSync(bytes, {maxOutputLength: maxBytes}) : bytes;
  return {...candidate, bytes, decoded};
}

function validatePlainSync(receipt: NativeSessionVerifyReceipt) {
  const parser = transcript(receipt.engine, receipt.sessionId);
  const fd = fs.openSync(receipt.filePath, 'r');
  try {
    let count = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const n = fs.readSync(fd, chunk);
      if (!n) break;
      parser.add(chunk.subarray(0, n));
      count += n;
    }
    if (count !== receipt.siblingFiles[0].size) throw new HistoryError('invalid', 'changed');
    parser.finish();
  } finally { fs.closeSync(fd); }
}

function readCodexSourcesSync(profile: NativeProfile, sessionId: string, cfg?: Config) {
  const receipt = locateSync(plan(profile, sessionId, cfg));
  const sources = receipt.siblingFiles.map(readCodexSourceSync);
  if (sources[1] && !sources[0].decoded.equals(sources[1].decoded)) throw new HistoryError('invalid', 'conflict');
  const parser = transcript('codex', sessionId);
  parser.add(sources[0].decoded);
  const {header} = parser.finish();
  if (!header) throw new HistoryError('invalid');
  checkReceipt(receipt, locateSync(plan(profile, sessionId, cfg)));
  return {receipt, sources, header};
}

export function codexHistoryError(check: Extract<NativeSessionCheck, {available: false}>) {
  if (check.reason === 'archived') {
    return Object.assign(Error('CodexNativeHistoryArchived: session is in archived_sessions; restore it or start a new session'),
      {code: 'CodexNativeHistoryArchived', nativeHistory: true, status: 409});
  }
  const code = check.problem === 'conflict' ? 'CodexNativeHistoryConflict'
    : check.problem === 'changed' ? 'CodexNativeHistoryChanged'
    : check.reason === 'missing' ? 'CodexNativeHistoryMissing'
    : check.reason === 'ambiguous' ? 'CodexNativeHistoryAmbiguous' : 'CodexNativeHistoryInvalid';
  return Object.assign(Error(code + ': native resume not authorized'), {code, nativeHistory: true, status: 409});
}

/** Synchronous inspection and restore need the original container and decoded bytes. */
export function readVerifiedCodexSync(profileRoot: string, sessionId: string) {
  try {
    const profile: NativeProfile = {engine: 'codex', id: path.basename(profileRoot), path: profileRoot};
    const result = readCodexSourcesSync(profile, sessionId);
    if (result.receipt.archivedInCodex) throw new HistoryError('archived');
    return result;
  } catch (error) {
    throw codexHistoryError(unavailable('codex', error));
  }
}

/** Metadata-only lookup for SDK resume. Both scanners enforce the same project depth and link rules. */
export function locateClaudeResumeFile(profileRoot: string, sessionId: string, profileId = path.basename(profileRoot)): NativeSessionCheck {
  return probeSavedNativeSessionSync({engine: 'claude', id: profileId, path: profileRoot}, sessionId);
}

export function verifySavedNativeSessionSync(profile: NativeProfile, sessionId: string, cfg?: Config): NativeSessionCheck {
  try {
    if (profile.engine === 'codex') return sessionCheck(readCodexSourcesSync(profile, sessionId, cfg).receipt);
    const located = profile.engine === 'claude' ? locateClaudeResumeFile(profile.path, sessionId, profile.id)
      : probeSavedNativeSessionSync(profile, sessionId, cfg);
    if (!located.available) return located;
    const {receipt} = located;
    if (profile.engine === 'gemini') checkDatabase(receipt.filePath);
    else validatePlainSync(receipt);
    return recheckVerifiedReceiptSync(receipt, cfg, profile);
  } catch (error) { return unavailable(profile.engine, error); }
}

async function verifyLocatedAsync(profile: NativeProfile, sessionId: string, cfg?: Config, requireArchived = false): Promise<NativeSessionCheck> {
  try {
    const receipt = await locateAsync(plan(profile, sessionId, cfg));
    if (requireArchived && !receipt.archivedInCodex) throw new HistoryError('invalid', 'conflict');
    await validateAsync(receipt);
    checkReceipt(receipt, await locateAsync(plan(profile, sessionId, cfg)));
    return requireArchived ? {available: true, receipt} : sessionCheck(receipt);
  } catch (error) { return unavailable(profile.engine, error); }
}

export function verifySavedNativeSessionAsync(profile: NativeProfile, sessionId: string, cfg?: Config) {
  return verifyLocatedAsync(profile, sessionId, cfg);
}

/** Only the explicit restore operation may receive a verified archived source. */
export function verifyArchivedCodexSessionAsync(profile: NativeProfile, sessionId: string) {
  return verifyLocatedAsync(profile, sessionId, undefined, true);
}

export function probeSavedNativeSessionSync(profile: NativeProfile, sessionId: string, cfg?: Config): NativeSessionCheck {
  try { return sessionCheck(locateSync(plan(profile, sessionId, cfg))); }
  catch (error) { return unavailable(profile.engine, error); }
}

function canonicalSource(chat: Conversation): string | undefined {
  if (chat.engine === 'gemini' || chat.runFile || chat.nativePath || !chat.project || !chat.entity || !chat.canonicalBinding) return;
  try {
    const binding = JSON.parse(chat.canonicalBinding);
    const source = binding?.[2];
    if (Array.isArray(binding) && binding[1] === chat.nativeId && typeof source === 'string' &&
        source !== chat.profile && new RegExp('^\\.' + chat.engine + '(?:-[\\w-]+)?$').test(source)) return source;
  } catch {}
}

function outgoingPlan(chat: Conversation, id: string, cfg?: Config, profiles?: Profile[]) {
  const engine = chat.engine;
  const matches = profiles?.filter(p => p.id === id && p.engine === engine) || [];
  if (matches.length > 1) throw new HistoryError('ambiguous');
  let profile: NativeProfile | undefined = matches[0];
  if (!profile && cfg) {
    if (engine === 'gemini') {
      const binding = configuredBinding(cfg, id);
      profile = {engine, id, path: binding.path, geminiAppDataDir: binding.appDataDir};
    } else if (new RegExp('^\\.' + engine + '(?:-[\\w-]+)?$').test(id)) {
      profile = {engine, id, path: path.join(cfg.userRoot, id)};
    }
  }
  if (!profile || !chat.nativeId) throw new HistoryError('invalid');
  return plan(profile, chat.nativeId, cfg, chat);
}

// Recovery and pointer cleanup need proof of absence only. Any candidate, even an
// unreadable or corrupt one, prevents recovery. Never parse native bytes at commit.
function outgoingReceiptSync(chat: Conversation, cfg?: Config, profiles?: Profile[]) {
  for (const id of [chat.profile, canonicalSource(chat)]) {
    if (!id) break;
    try { return locateSync(outgoingPlan(chat, id, cfg, profiles)); }
    catch (error) {
      if (!(error instanceof HistoryError && error.reason === 'missing')) throw error;
    }
  }
  throw new HistoryError(chat.profile ? 'missing' : 'invalid');
}

export function resolveArchivedCodexProfile(chat: Conversation, cfg: Config): NativeProfile | undefined {
  if (chat.engine !== 'codex' || !chat.profile || !chat.nativeId) return undefined;
  try {
    // Codex resumes only from the chat profile, even when inspection finds a canonical source.
    const receipt = locateSync(outgoingPlan(chat, chat.profile, cfg));
    if (receipt.archivedInCodex && receipt.profileId === chat.profile) {
      return {engine: 'codex', id: receipt.profileId, path: receipt.profilePath};
    }
  } catch { return undefined; }
}

export function verifyConversationOutgoingHistorySync(chat: Conversation, cfg?: Config, profiles?: Profile[]): NativeSessionCheck {
  try { return sessionCheck(outgoingReceiptSync(chat, cfg, profiles)); }
  catch (error) { return unavailable(chat.engine, error); }
}

export async function verifyConversationOutgoingHistoryAsync(chat: Conversation, cfg?: Config, profiles?: Profile[]): Promise<NativeSessionCheck> {
  for (const id of [chat.profile, canonicalSource(chat)]) {
    if (!id) break;
    try { return sessionCheck(await locateAsync(outgoingPlan(chat, id, cfg, profiles))); }
    catch (error) {
      if (!(error instanceof HistoryError && error.reason === 'missing')) return unavailable(chat.engine, error);
    }
  }
  return unavailable(chat.engine, new HistoryError(chat.profile ? 'missing' : 'invalid'));
}
