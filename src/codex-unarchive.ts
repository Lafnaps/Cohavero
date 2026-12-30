import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import type {Conversation, Engine} from './types.ts';
import type {CurrentSessionObservation} from './current-session.ts';
import {
  nativeFileStamp, probeSavedNativeSessionSync, recheckVerifiedReceiptSync, resolveArchivedCodexProfile,
  verifyArchivedCodexSessionAsync, verifyConversationOutgoingHistorySync, type NativeSessionVerifyReceipt,
} from './native-session-verify.ts';
import {
  assertControlStateUnchanged, assertNoSymlinksInPath, canRestoreCodexSession, type executeRotateSession,
} from './session-rotate.ts';
import {sessionExternalOrUnknown, unstartedSessionQueueSize} from './switch-engine.ts';
import {isLaneEffectivelyStopped} from './owner-stop-store.ts';

export interface UnarchiveCodexSessionRequest {
  expectedRevision: string;
  expectedEngine: Engine;
  expectedProfile: string;
  expectedNativeId: string;
}

export interface UnarchiveCodexSessionResult {
  ok: true;
  conversation: Conversation;
  currentSession: CurrentSessionObservation;
  unarchived: {
    nativeId: string; profile: string; fromPath: string; toPath: string; compressed: boolean; stateDbUpdatedCount: number;
  };
  queuedInputsPending: boolean;
}

const inFlightUnarchives = new Set<string>();
function conflict(message = 'Codex session changed or could not be restored safely. Refresh and retry.'): never {
  throw Object.assign(Error(message), {status: 409, notAccepted: true});
}

function rolloutDate(name: string, timestamp?: string) {
  const date = /^rollout-(\d{4}-\d{2}-\d{2})T/i.exec(name)?.[1];
  const day = date ?? timestamp?.slice(0, 10);
  if (!day || !/^\d{4}-\d\d-\d\d$/.test(day) || new Date(day).toISOString().slice(0, 10) !== day) {
    conflict('Invalid Codex rollout date.');
  }
  if (date) return date;
  if (!timestamp || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp)) {
    conflict('Missing or invalid Codex session timestamp.');
  }
  const utc = new Date(timestamp).toISOString().slice(0, 10);
  if (!/^\d{4}-\d\d-\d\d$/.test(utc)) conflict('Invalid UTC date.');
  return utc;
}

function updateStateDatabases(root: string, id: string, dest: string, removeSource: () => void) {
  const opened: DatabaseSync[] = [];
  let count = 0;
  try {
    for (const name of fs.readdirSync(root).sort()) {
      if (!/^state_.*\.sqlite$/.test(name)) continue;
      const file = path.join(root, name);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const db = new DatabaseSync(file);
      opened.push(db);
      db.exec('PRAGMA busy_timeout=5000');
      const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(row => row.name));
      if (!['id', 'archived', 'archived_at', 'rollout_path'].every(key => columns.has(key))) continue;
      db.exec('BEGIN IMMEDIATE');
      const result = db.prepare('UPDATE threads SET archived = 0, archived_at = NULL, rollout_path = ? WHERE lower(id) = lower(?)')
        .run(dest, id);
      if (result.changes) count++;
    }
    // Closing uncommitted databases rolls back changes if a write or removal fails.
    removeSource();
    for (const db of opened) if (db.isTransaction) db.exec('COMMIT');
    return count;
  } finally { for (const db of opened) db.close(); }
}

function regularFile(file: string) {
  assertNoSymlinksInPath(file);
  const st = fs.lstatSync(file, {bigint: true});
  if (!st.isFile()) conflict();
  return st;
}

// Link creation and removal change ctime. Keep the physical identity, length and mtime fixed.
function sameContentFile(a: fs.BigIntStats, b: fs.BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

async function tryLink(source: string, dest: string) {
  try { await fs.promises.link(source, dest); return true; }
  catch (error) {
    if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
    return false;
  }
}

async function exclusiveCopy(source: string, dest: string, receipt: NativeSessionVerifyReceipt) {
  const end = receipt.siblingFiles[0].size;
  const fd = await fs.promises.open(dest, 'wx', 0o600);
  try {
    await fd.writeFile(fs.createReadStream(source, {end}));
    await fd.sync();
    const written = await fd.stat({bigint: true});
    if (Number(written.size) !== end || !sameContentFile(regularFile(dest), written)) conflict();
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(dest, {end})) hash.update(chunk);
    if (hash.digest('hex') !== receipt.storedDigest || !sameContentFile(regularFile(dest), written)) conflict();
    return written;
  } catch (error) {
    if (sameContentFile(regularFile(dest), await fd.stat({bigint: true}))) fs.unlinkSync(dest);
    throw error;
  } finally { await fd.close(); }
}

async function promote(receipt: NativeSessionVerifyReceipt, dest: string, check: () => Promise<void>) {
  const source = receipt.filePath;
  const before = regularFile(source);
  if (nativeFileStamp(before) !== receipt.stamp) conflict();
  if (await tryLink(source, dest)) return {published: before, linked: true};

  // Cross-volume copies are verified before publication. A filesystem with no
  // hard links must use exclusive creation again, since rename can clobber a winner.
  const temp = dest + '.restore-' + randomUUID();
  await check();
  const staged = await exclusiveCopy(source, temp, receipt);
  try {
    await check();
    if (!sameContentFile(regularFile(temp), staged)) conflict();
    if (await tryLink(temp, dest)) return {published: staged, linked: false};
    await check();
    return {published: await exclusiveCopy(temp, dest, receipt), linked: false};
  } finally {
    if (sameContentFile(regularFile(temp), staged)) fs.unlinkSync(temp);
  }
}

export async function unarchiveCodexNativeFileAsync(profileRoot: string, sessionId: string,
  beforeWrite?: (publishedPath?: string) => Promise<void>) {
  try {
    if (!path.isAbsolute(profileRoot) || profileRoot.split(/[\\/]/).includes('..')) conflict();
    const profile = {engine: 'codex' as const, id: path.basename(profileRoot), path: profileRoot};
    const verified = await verifyArchivedCodexSessionAsync(profile, sessionId);
    if (!verified.available) conflict(verified.detail);
    const source = verified.receipt;
    const fromPath = source.filePath;
    const name = path.basename(fromPath);
    const date = rolloutDate(name, source.sessionTimestamp);
    const check = async () => {
      await beforeWrite?.();
      const probe = probeSavedNativeSessionSync(profile, sessionId);
      if (probe.available || probe.reason !== 'archived' || probe.archivedFilePath !== fromPath ||
          nativeFileStamp(regularFile(fromPath)) !== source.stamp) conflict();
    };
    await check();
    let dir = profileRoot;
    for (const part of ['sessions', ...date.split('-')]) {
      dir = path.join(dir, part);
      const st = fs.lstatSync(dir, {throwIfNoEntry: false});
      if (!st) fs.mkdirSync(dir);
      else if (!st.isDirectory() || st.isSymbolicLink()) conflict();
    }
    const toPath = path.join(dir, name);
    assertNoSymlinksInPath(dir);
    if (fs.lstatSync(toPath, {throwIfNoEntry: false})) conflict();
    const {published, linked} = await promote(source, toPath, check);
    const pairIntact = () => sameContentFile(regularFile(toPath), published) &&
      nativeFileStamp(regularFile(fromPath)) === (linked ? nativeFileStamp(regularFile(toPath)) : source.stamp);
    let stateDbUpdatedCount: number;
    try {
      await beforeWrite?.(toPath);
      const active = probeSavedNativeSessionSync(profile, sessionId);
      if (!active.available || active.receipt.filePath !== toPath || active.receipt.siblingFiles.length !== 1 || !pairIntact()) conflict();
      stateDbUpdatedCount = updateStateDatabases(profileRoot, sessionId, toPath, () => {
        if (!pairIntact() || !recheckVerifiedReceiptSync(active.receipt).available) conflict();
        fs.unlinkSync(fromPath);
        if (fs.lstatSync(fromPath, {throwIfNoEntry: false})) conflict('Codex archive removal could not be confirmed.');
      });
    } catch (error) {
      if (fs.lstatSync(fromPath, {throwIfNoEntry: false}) && pairIntact()) fs.unlinkSync(toPath);
      throw error;
    }
    const restored = probeSavedNativeSessionSync(profile, sessionId);
    if (!restored.available || restored.receipt.filePath !== toPath || !sameContentFile(regularFile(toPath), published)) conflict();
    return {fromPath, toPath, compressed: name.toLowerCase().endsWith('.zst'), stateDbUpdatedCount, receipt: restored.receipt};
  } catch (error) {
    if (error instanceof Error && 'status' in error) throw error;
    return conflict();
  }
}

type UnarchiveParams = Pick<Parameters<typeof executeRotateSession>[0],
  'cfg' | 'store' | 'chatId' | 'isBusy' | 'readCurrentSession' | 'activeAudit' | 'closeIdleAgent' | 'assertNoHygieneBarrier'> & {
  request: UnarchiveCodexSessionRequest;
  isProjectStopped?: (chat: Conversation) => boolean;
};

export async function executeUnarchiveCodexSession(params: UnarchiveParams): Promise<UnarchiveCodexSessionResult> {
  const {chatId, store, cfg, request, readCurrentSession, assertNoHygieneBarrier} = params;
  if (inFlightUnarchives.has(chatId)) conflict('Codex restore is already in progress.');
  inFlightUnarchives.add(chatId);
  try {
    const chat = store.get(chatId);
    const nativeId = chat.nativeId;
    if (chat.engine !== 'codex' || !nativeId || !request?.expectedRevision || request.expectedEngine !== chat.engine ||
        request.expectedProfile !== chat.profile || request.expectedNativeId !== nativeId) conflict();
    const stopped = (c: Conversation) => isLaneEffectivelyStopped(store.db, c) || !!params.isProjectStopped?.(c);
    const initialStop = stopped(chat);
    const initial = await readCurrentSession(chat);
    if (initial.controlRevision !== request.expectedRevision) conflict('Chat revision changed. Refresh and retry.');
    let closed = false;
    let revision: string | undefined;
    const check = (obs: CurrentSessionObservation, profile = chat.profile) => {
      const fresh = store.get(chatId);
      assertNoHygieneBarrier?.({engine: 'codex', profile, sessionId: nativeId});
      if (!obs.controlRevision || fresh.nativeId !== nativeId || fresh.profile !== chat.profile || stopped(fresh) !== initialStop ||
          (obs.identity && (obs.identity.conversationId !== chatId || obs.identity.nativeSessionId !== nativeId ||
            obs.identity.engine !== chat.engine || obs.identity.profile !== chat.profile)) ||
          !canRestoreCodexSession(fresh, params.isBusy(chatId), obs, unstartedSessionQueueSize(store, fresh), params.activeAudit?.(chatId)) ||
          (revision !== undefined && obs.controlRevision !== revision)) conflict();
      assertControlStateUnchanged(chat, initial, fresh, obs, closed, 'restore');
      return fresh;
    };
    if (!resolveArchivedCodexProfile(check(initial), cfg)) conflict('No unique archived Codex session was found.');
    const didClose = await params.closeIdleAgent(chatId);
    closed = didClose === true || (didClose === undefined && initial.ownership?.mode === 'managed');
    const afterClose = await readCurrentSession(store.get(chatId));
    if (initial.ownership?.mode === afterClose.ownership?.mode && initial.controlRevision !== afterClose.controlRevision) conflict();
    revision = afterClose.controlRevision;
    const profile = resolveArchivedCodexProfile(check(afterClose), cfg);
    if (!profile) conflict('No unique archived Codex session was found.');
    let preCommit = afterClose;
    const {receipt, ...file} = await unarchiveCodexNativeFileAsync(profile.path, nativeId, async published => {
      preCommit = await readCurrentSession(store.get(chatId));
      const fresh = check(preCommit, profile.id);
      if (published) {
        const active = verifyConversationOutgoingHistorySync(fresh, cfg);
        if (!active.available || active.receipt.filePath !== published) conflict();
      } else if (resolveArchivedCodexProfile(fresh, cfg)?.path !== profile.path) conflict();
    });
    let recovered = false;
    const conversation = store.transaction(() => {
      const fresh = check(preCommit, profile.id);
      const outgoing = verifyConversationOutgoingHistorySync(fresh, cfg);
      if (!outgoing.available || outgoing.receipt.profileId !== fresh.profile || outgoing.receipt.filePath !== file.toPath ||
          !recheckVerifiedReceiptSync(receipt, cfg, profile).available) conflict();
      recovered = !fresh.released && fresh.status === 'failed' && /\bCodexNativeHistory(?:Missing|Archived):/.test(fresh.error || '');
      if (!recovered) return fresh;
      const nextStatus = fresh.ownerStop?.stopped ? 'paused_by_owner' : 'idle';
      return store.update(chatId, {status: nextStatus, error: ''});
    });
    const currentSession = await readCurrentSession(conversation);
    const latest = store.get(chatId);
    const queuedInputsPending = recovered && !latest.released && latest.status === 'idle' && latest.engine === 'codex' &&
      latest.nativeId === nativeId && latest.profile === profile.id && latest.profile === chat.profile && !stopped(latest) &&
      !sessionExternalOrUnknown(currentSession) && (unstartedSessionQueueSize(store, latest) ?? 0) > 0;
    return {ok: true, conversation, currentSession, unarchived: {nativeId, profile: profile.id, ...file}, queuedInputsPending};
  } finally {
    inFlightUnarchives.delete(chatId);
  }
}
