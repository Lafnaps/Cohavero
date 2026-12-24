import {detachWorktreeIgnoredDirLinks, recoverableWorktreeLinks} from './worker-pool-links.ts';
import fs from 'node:fs';
import path from 'node:path';
import type {Conversation} from './types.ts';
import {isStrictManagedCacheLeaf} from './storage-quarantine.ts';
import type {Config} from './config.ts';
import {assertNoReparseInChain, isStrictStorageConfigured, loadValidatedStoragePaths,
  isWithinStorageRoot, mutateDurableStorageIndex, readDurableStorageIndexStrict,
  resolveProjectStorageIdentity, sanitizeStorageSegment, type StorageAllocationRecord,
  type ValidatedStoragePaths, resolveEffectiveEphemeralRoot} from './storage-routing.ts';

function approvedScratch(cfg: Config) {
  if (!isStrictStorageConfigured(cfg)) return {cache: cfg.cache || cfg.runtime, ephemeralScratch: undefined};
  const loaded = loadValidatedStoragePaths(cfg);
  if (!loaded.ok) {
    throw Object.assign(Error(`Strict storage policy check failed before worker launch: ${loaded.reason}`),
      {status: 409, code: 'STRICT_STORAGE_POLICY_FAILED'});
  }
  return loaded.paths;
}

export function workerScratchBases(cfg: Config) {
  const storage = approvedScratch(cfg);
  return [storage.cache, storage.ephemeralScratch].flatMap(root => root ? [path.join(root, 'worker-pool')] : []);
}

export function childScratchBase(cfg: Config, kind: 'worker-pool' | 'sidecar-audit') {
  const storage = approvedScratch(cfg);
  const preferred = kind === 'worker-pool' && cfg.workerPool?.useEphemeralScratch === false
    ? storage.cache : resolveEffectiveEphemeralRoot(storage).root;
  const base = path.join(preferred, kind);
  try {
    assertNoReparseInChain(base);
    if (preferred !== storage.cache) {
      fs.mkdirSync(base, {recursive: true});
      assertNoReparseInChain(base);
      fs.accessSync(base, fs.constants.W_OK);
    }
    return base;
  } catch (error) {
    if (preferred === storage.cache) throw error;
    const fallback = path.join(storage.cache, kind);
    assertNoReparseInChain(fallback);
    console.warn('Unavailable ephemeral child directory. Using Cache.');
    return fallback;
  }
}

export function resolveAuditScratchRoot(cfg: Config, id: string) {
  const target = path.join(childScratchBase(cfg, 'sidecar-audit'), id);
  assertNoReparseInChain(target);
  return target;
}

export function trackChildScratch(cfg: Config, chat: Conversation, dir: string, runId: string,
  kind: 'worker-pool' | 'sidecar-audit'): () => void {
  if (!isStrictStorageConfigured(cfg)) return () => {};
  const loaded = loadValidatedStoragePaths(cfg);
  if (!loaded.ok) throw Error('Storage policy changed during child launch');
  const storage = loaded.paths;
  if (!storage.ephemeralScratch || !isWithinStorageRoot(storage.ephemeralScratch, dir)) return () => {};
  const project = resolveProjectStorageIdentity(cfg, chat.project, undefined,
    {readOnly: true, canonicalProjectKeys: storage.policy?.canonicalProjectKeys});
  const allocationId = kind + '-' + runId;
  const rec: StorageAllocationRecord = {
    version: 1, allocationId, runId, path: dir, dataClass: 'cache_run_temp', host: storage.hostName,
    projectId: project.projectId, projectKey: project.projectKey, laneKey: sanitizeStorageSegment(chat.entity || 'chat'),
    entityId: chat.entityId || chat.id, conversationId: chat.id, state: 'active', retention: 'ephemeral',
    createdAtUtc: new Date().toISOString(), childScratch: kind, scratchOwnerPid: process.pid,
  };
  mutateDurableStorageIndex(cfg, idx => { idx.allocations[allocationId] = rec; });
  return () => {
    try {
      mutateDurableStorageIndex(cfg, idx => {
        const current = idx.allocations[allocationId];
        if (!current || current.path !== dir) return;
        current.closedAtUtc = new Date().toISOString();
        current.state = 'closed';
        if (!fs.lstatSync(dir, {throwIfNoEntry: false})) {
          current.state = 'purged';
          current.purgedAtUtc = current.closedAtUtc;
        }
      });
    } catch { /* Reconcile after restart. */ }
  };
}

function childLeaf(root: string, rec: StorageAllocationRecord) {
  const relative = path.relative(root, rec.path).split(path.sep);
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(rec.runId)) return false;
  if (rec.childScratch === 'worker-pool') {
    return relative.length === 3 && relative[0] === rec.childScratch && /^[a-f0-9]{8}-[a-f0-9]{3}$/i.test(relative[1]) &&
      relative[2] === rec.runId.slice(0, 12);
  }
  return rec.childScratch === 'sidecar-audit' && relative.length === 2 && relative[0] === rec.childScratch && relative[1] === rec.runId;
}

function alive(pid?: number | null) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e.code !== 'ESRCH'; }
}

// Cleanup is restricted to known leaves. Unknown directories, live processes,
// indeterminate state, recently touched descendants and links are never removed.
function idleTree(dir: string, cutoff: number, budget: {left: number}, links?: ReadonlySet<string>): boolean {
  if (--budget.left < 0) return false;
  const st = fs.lstatSync(dir);
  if (st.mtimeMs >= cutoff) return false;
  if (st.isSymbolicLink()) return links?.has(dir) === true;
  if (!st.isDirectory()) return st.isFile() && st.nlink === 1;
  return fs.readdirSync(dir).every(name => idleTree(path.join(dir, name), cutoff, budget, links));
}

export function reconcileEphemeralScratch(cfg: Config, storage: ValidatedStoragePaths,
  now = Date.now(), activeRunIds?: ReadonlySet<string>) {
  const root = storage.ephemeralScratch;
  if (!root) return 0;
  try { assertNoReparseInChain(root); } catch { return 0; }
  const cutoff = now - 86_400_000;
  const snapshot = readDurableStorageIndexStrict(cfg);
  // The child PID can be recorded only on the temp leaf. Protect its sibling
  // scratch allocations too, including when the manager has just restarted.
  const protectedRuns = new Set(activeRunIds);
  for (const rec of Object.values(snapshot.allocations)) {
    if (rec.host === storage.hostName && rec.state !== 'purged' && rec.childPid &&
        isWithinStorageRoot(root, rec.path) && alive(rec.childPid)) protectedRuns.add(rec.runId);
  }
  const budget = {left: 4096};
  let purged = 0;
  const candidates: Array<{item: StorageAllocationRecord; missing: boolean}> = [];
  for (const item of Object.values(snapshot.allocations)) {
    if (protectedRuns.has(item.runId) || item.host !== storage.hostName || item.state === 'purged' || item.dataClass === 'task_work' ||
        item.state === 'quarantined' || item.state === 'rollback_recovery' || !isWithinStorageRoot(root, item.path)) continue;
    if (item.childScratch ? !childLeaf(root, item) :
        !isStrictManagedCacheLeaf(root, item.projectKey, item.laneKey, item.dataClass, item.path)) continue;
    try {
      assertNoReparseInChain(item.path);
      const missing = !fs.lstatSync(item.path, {throwIfNoEntry: false});
      if (!missing) {
        // An omitted snapshot means the caller cannot certify lane inactivity.
        const abandoned = item.childScratch
          ? item.state === 'active' && item.scratchOwnerPid && !alive(item.scratchOwnerPid)
          : activeRunIds !== undefined && (item.state === 'active' || item.state === 'uncertain_reconcile');
        if (!abandoned && item.state !== 'closed' && item.state !== 'closed_error') continue;
        if (alive(item.childPid) || !(Date.parse(item.closedAtUtc || item.createdAtUtc) < cutoff)) continue;
        if (!item.childScratch) {
          const meta = path.join(item.path, 'workspace-meta.json');
          assertNoReparseInChain(meta);
          const content = JSON.parse(fs.readFileSync(meta, 'utf8'));
          if (content.allocationId !== item.allocationId || content.state !== item.state) continue;
        }
        const links = item.childScratch === 'worker-pool' ? recoverableWorktreeLinks(item.path) : undefined;
        if (!idleTree(item.path, cutoff, budget, links)) continue;
      }
      candidates.push({item, missing});
    } catch { /* Retry inaccessible or changing records later. */ }
  }
  // One index write even after a reboot clears an entire volume.
  if (!candidates.length) return 0;
  mutateDurableStorageIndex(cfg, idx => {
    for (const {item, missing} of candidates) {
      try {
        const rec = idx.allocations[item.allocationId];
        if (!rec || JSON.stringify(rec) !== JSON.stringify(item)) continue;
        assertNoReparseInChain(rec.path);
        if (missing) {
          if (fs.lstatSync(rec.path, {throwIfNoEntry: false})) continue;
        } else {
          const links = rec.childScratch === 'worker-pool' ? recoverableWorktreeLinks(rec.path) : undefined;
          if (alive(rec.childPid) || !idleTree(rec.path, cutoff, budget, links)) continue;
          if (links) detachWorktreeIgnoredDirLinks(rec.path);
          fs.rmSync(rec.path, {recursive: true});
          if (rec.childScratch === 'worker-pool') {
            try { fs.rmdirSync(path.dirname(rec.path)); } catch { /* Other workers can still own the batch. */ }
          }
        }
        rec.state = 'purged';
        rec.purgedAtUtc = new Date(now).toISOString();
        rec.purgeReason = missing ? 'ephemeral_volume_reset' : 'ephemeral_expired';
        purged++;
      } catch { /* A busy or replaced directory must not block other records. */ }
    }
  });
  return purged;
}

export function maintainEphemeralScratch(cfg: Config, activeRunIds?: ReadonlySet<string>) {
  try {
    if (!isStrictStorageConfigured(cfg)) return;
    const loaded = loadValidatedStoragePaths(cfg);
    if (loaded.ok) reconcileEphemeralScratch(cfg, loaded.paths, Date.now(), activeRunIds);
  } catch { console.warn('Ephemeral storage maintenance deferred.'); }
}
