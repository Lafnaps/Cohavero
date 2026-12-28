import fs from 'node:fs';
import type {DatabaseSync} from 'node:sqlite';
import type {ManagerContext} from './manager-context.ts';
import type {Work} from './workspace-mail.ts';
import type {HygieneDriftReport} from './hygiene-audit.ts';
import {compactSnippet, isDirectOwnerMessage, legacyOriginKeyId} from './delivery.ts';
import {systemFactsRevision} from './history-revision.ts';
import {SYSTEM_FACTS_SCHEMA_VERSION} from './system-facts.ts';

export const HYGIENE_STATUS_CACHE_TTL_MS = 45_000;
export const SESSIONS_READ_CACHE_TTL_MS = 4_000;
export const CONVERSATIONS_SUMMARY_CACHE_TTL_MS = 5_000;
const MAX_TASKS_CACHE_ENTRIES = 64;

/**
 * O(1) SQLite mutation stamp combining same-connection `total_changes()` and cross-connection
 * `PRAGMA data_version`. Advances on EVERY INSERT/UPDATE/DELETE (including same-millisecond
 * identical-length renames for 115-V2-P2-01 and cross-route ABA transitions for 115-V2-P2-05).
 */
export function sqliteMutationStamp(db: DatabaseSync): string {
  const tcRow = db.prepare('SELECT total_changes() AS tc').get() as {tc?: number} | undefined;
  const dvRow = db.prepare('PRAGMA data_version').get() as {data_version?: number} | undefined;
  return `${tcRow?.tc ?? 0}:${dvRow?.data_version ?? 0}`;
}

/**
 * Lightweight charter stat fingerprint (`~0.8 ms` for ~47 charters) so direct external edits to
 * Obsidian charter files invalidate cached session/summary projections immediately.
 */
export function charterStatStamp(entities: ReadonlyArray<{charter?: string}>): string {
  if (!entities.length) return '0';
  let sumMtime = 0;
  let sumSize = 0;
  let present = 0;
  for (const e of entities) {
    if (!e?.charter) continue;
    try {
      const st = fs.statSync(e.charter);
      present++;
      sumMtime += Math.trunc(st.mtimeMs);
      sumSize += st.size;
    } catch {
      // Missing charter changes `present` count immediately.
    }
  }
  return `${entities.length}:${present}:${sumMtime}:${sumSize}`;
}

/**
 * Cheap (<1 ms) composite fingerprint of all inputs that can change `/api/sessions`
 * or `/api/conversations?view=summary` projections.
 */
export function runtimeProjectionFingerprint(ctx: ManagerContext): string {
  const dbStamp = sqliteMutationStamp(ctx.store.db);
  const catalogRev = String(ctx.projectCatalog?.value?.revision ?? '');
  const entities = ctx.projectCatalog?.value?.entities ?? [];
  const charterStamp = charterStatStamp(entities);
  const lanesFp =
    typeof (ctx.lanes as any)?.stateFingerprint === 'function'
      ? (ctx.lanes as any).stateFingerprint()
      : `${ctx.lanes.agentIds().sort().join(',')}|${[...ctx.lanes.requests.keys()].sort().join(',')}`;
  const auditFp =
    typeof (ctx.sidecarAudit as any)?.activeFingerprint === 'function'
      ? (ctx.sidecarAudit as any).activeFingerprint()
      : '';
  const workersFp =
    typeof (ctx.workerPool as any)?.activeFingerprint === 'function'
      ? (ctx.workerPool as any).activeFingerprint()
      : '';
  const factsRev = systemFactsRevision(ctx.store.db).global;
  return [
    dbStamp,
    `sf${SYSTEM_FACTS_SCHEMA_VERSION}:${factsRev}`,
    ctx.state.summaryListVersion,
    ctx.state.shuttingDown ? 1 : 0,
    catalogRev,
    charterStamp,
    lanesFp,
    auditFp,
    workersFp,
  ].join('|');
}

// --- 1) Hygiene status TTL + in-flight deduplication cache ---

interface HygieneCacheEntry {
  at: number;
  report: HygieneDriftReport;
}

interface HygieneCacheBucket {
  entries: Map<string, HygieneCacheEntry>;
  inflight: Map<string, Promise<HygieneDriftReport>>;
}

const hygieneCacheByState = new WeakMap<object, HygieneCacheBucket>();

function getHygieneBucket(keyObj: object): HygieneCacheBucket {
  let b = hygieneCacheByState.get(keyObj);
  if (!b) {
    b = {entries: new Map(), inflight: new Map()};
    hygieneCacheByState.set(keyObj, b);
  }
  return b;
}

export async function readCachedHygieneDriftReport(
  keyObj: object,
  cacheKey: string,
  loader: () => Promise<HygieneDriftReport>,
  options: {ttlMs?: number; forceRefresh?: boolean; now?: number} = {},
): Promise<{report: HygieneDriftReport; hit: boolean}> {
  const ttlMs = options.ttlMs ?? HYGIENE_STATUS_CACHE_TTL_MS;
  const now = options.now ?? Date.now();
  const bucket = getHygieneBucket(keyObj);

  if (!options.forceRefresh) {
    const cached = bucket.entries.get(cacheKey);
    if (cached && now >= cached.at && now - cached.at < ttlMs) {
      return {report: cached.report, hit: true};
    }
    const existing = bucket.inflight.get(cacheKey);
    if (existing) {
      const report = await existing;
      return {report, hit: true};
    }
  }

  const promise = loader();
  if (!options.forceRefresh) {
    bucket.inflight.set(cacheKey, promise);
  }
  try {
    const report = await promise;
    bucket.entries.set(cacheKey, {at: options.now ?? Date.now(), report});
    return {report, hit: false};
  } finally {
    if (!options.forceRefresh && bucket.inflight.get(cacheKey) === promise) {
      bucket.inflight.delete(cacheKey);
    }
  }
}

// --- 2) /api/sessions read cache ---

export interface CachedSessionsResponse {
  fingerprint: string;
  at: number;
  payload: any;
  validator: string;
}

const sessionsCacheByState = new WeakMap<object, CachedSessionsResponse>();

export function getCachedSessionsResponse(
  keyObj: object,
  fingerprint: string,
  ttlMs = SESSIONS_READ_CACHE_TTL_MS,
  now = Date.now(),
): CachedSessionsResponse | null {
  const cached = sessionsCacheByState.get(keyObj);
  if (!cached) return null;
  if (cached.fingerprint !== fingerprint) return null;
  if (now < cached.at || now - cached.at >= ttlMs) return null;
  return cached;
}

export function setCachedSessionsResponse(
  keyObj: object,
  entry: CachedSessionsResponse,
): void {
  sessionsCacheByState.set(keyObj, entry);
}

// --- 3) /api/conversations?view=summary read cache (fingerprint + precomputed validator) ---

export interface CachedConversationsSummary {
  fingerprint: string;
  at: number;
  value: any[];
  validator: string;
}

const summaryCacheByState = new WeakMap<object, CachedConversationsSummary>();

export function getCachedConversationsSummary(
  keyObj: object,
  fingerprint: string,
  ttlMs = CONVERSATIONS_SUMMARY_CACHE_TTL_MS,
  now = Date.now(),
): CachedConversationsSummary | null {
  const cached = summaryCacheByState.get(keyObj);
  if (!cached) return null;
  if (cached.fingerprint !== fingerprint) return null;
  if (now < cached.at || now - cached.at >= ttlMs) return null;
  return cached;
}

export function setCachedConversationsSummary(
  keyObj: object,
  entry: CachedConversationsSummary,
): void {
  summaryCacheByState.set(keyObj, entry);
}

// --- 4) /api/conversations/:id/tasks read cache & public task projection ---

export interface CachedTasksResponse {
  stamp: string;
  capturedAt: number;
  payload: any;
  validator: string;
}

const tasksCacheByState = new WeakMap<object, Map<string, CachedTasksResponse>>();

function getTasksMap(keyObj: object): Map<string, CachedTasksResponse> {
  let m = tasksCacheByState.get(keyObj);
  if (!m) {
    m = new Map();
    tasksCacheByState.set(keyObj, m);
  }
  return m;
}

export function getCachedTasksResponse(
  keyObj: object,
  cacheKey: string,
  stamp: string,
  now = Date.now(),
): CachedTasksResponse | null {
  const m = tasksCacheByState.get(keyObj);
  const cached = m?.get(cacheKey);
  if (!cached) return null;
  if (cached.stamp !== stamp || now < cached.capturedAt) return null;
  // Touch LRU position
  m!.delete(cacheKey);
  m!.set(cacheKey, cached);
  return cached;
}

export function setCachedTasksResponse(
  keyObj: object,
  cacheKey: string,
  entry: CachedTasksResponse,
): void {
  const m = getTasksMap(keyObj);
  if (m.has(cacheKey)) m.delete(cacheKey);
  m.set(cacheKey, entry);
  while (m.size > MAX_TASKS_CACHE_ENTRIES) {
    const oldest = m.keys().next().value;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
}

type TaskOriginMeta = {originMessageId?: string; originPreview?: string; originCreatedAt?: string};

/** Resolve verified direct-owner origin messages in one query, aligned with visible works. */
export function readTaskOrigins(db: DatabaseSync, chat: string, works: readonly Work[]): (TaskOriginMeta | undefined)[] {
  const ids = works.map((w) => w.originMessageId ?? legacyOriginKeyId(w.key));
  const uniqueIds = new Set<string>();
  for (const id of ids) {
    if (id) uniqueIds.add(id);
  }
  const verified = new Map<string, TaskOriginMeta>();
  if (uniqueIds.size) {
    const rows = db.prepare(
      'SELECT id, data FROM messages WHERE conversation_id=? AND id IN (SELECT value FROM json_each(?))',
    ).iterate(chat, JSON.stringify([...uniqueIds])) as Iterable<{id: string; data: string}>;
    for (const {id, data} of rows) {
      const parsed = JSON.parse(data);
      if (!isDirectOwnerMessage(parsed)) continue;
      verified.set(id, {
        originMessageId: id,
        originPreview: compactSnippet(parsed.displayText || parsed.text || '', 200),
        originCreatedAt: parsed.createdAt,
      });
    }
  }
  return ids.map((id) => (id ? verified.get(id) : undefined));
}

/**
 * Strip internal server-only dispatch/continuation fields from public GET `/tasks` items
 * while preserving every field consumed by UI (`TaskCard`, `TasksDrawer`, `readUserTasks`).
 */
export function projectPublicTaskWork(w: Work, limits: unknown, limitUsage: unknown, originMeta?: TaskOriginMeta) {
  const {
    taskDisposition: _td,
    continuationAuth: _ca,
    progressGuard: _pg,
    planProvenance: _pp,
    originMessageId: _rawOrigin,
    ...publicWork
  } = w;
  return {
    ...publicWork, limits, limitUsage,
    ...(originMeta?.originMessageId ? {originMessageId: originMeta.originMessageId} : {}),
    ...(originMeta?.originPreview !== undefined ? {originPreview: originMeta.originPreview} : {}),
    ...(originMeta?.originCreatedAt ? {originCreatedAt: originMeta.originCreatedAt} : {}),
  };
}

// --- 5) /api/insights?view=summary read cache (keyed by exact revisionJson ETag tuple) ---

const MAX_INSIGHTS_CACHE_ENTRIES = 16;
const insightsCacheByState = new WeakMap<object, Map<string, any>>();

export function getOrBuildInsightsSummary(
  keyObj: object,
  revisionKey: string,
  build: () => any,
): any {
  let m = insightsCacheByState.get(keyObj);
  if (!m) {
    m = new Map();
    insightsCacheByState.set(keyObj, m);
  }
  if (m.has(revisionKey)) {
    const hit = m.get(revisionKey);
    m.delete(revisionKey);
    m.set(revisionKey, hit);
    return hit;
  }
  const value = build();
  m.set(revisionKey, value);
  while (m.size > MAX_INSIGHTS_CACHE_ENTRIES) {
    const oldest = m.keys().next().value;
    if (oldest === undefined) break;
    m.delete(oldest);
  }
  return value;
}
