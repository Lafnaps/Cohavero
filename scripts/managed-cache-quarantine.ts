import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {readConfig, workspaceDatabase, type Config} from '../src/config.ts';
import {
  acquireManagerStorageLocks,
  canonicalizeProtectedPath,
  type ManagerStorageLocks,
} from '../src/store-lock.ts';
import {isValidSingleStorageSegment} from '../src/storage-routing.ts';
import {isLaneEffectivelyStopped} from '../src/owner-stop-store.ts';
import {validOwnerStop} from '../src/lane-availability.ts';
import {
  executeManagedCacheQuarantine,
  planManagedCacheQuarantine,
  purgeExpiredQuarantine,
  type QuarantineBarriers,
} from '../src/storage-quarantine.ts';
import {invalidateSizeCachePaths} from '../src/storage-usage.ts';

// Canonical non-terminal work statuses matching src/workflow/mail-store.ts activeWorks().
const ACTIVE_WORK_STATUSES = new Set([
  'queued',
  'running',
  'blocked',
  'waiting_owner',
  'waiting_children',
  'uncertain',
  'pending',
  'dispatched',
]);

const REQUIRED_DB_TABLES = ['conversations', 'workspace_work'] as const;

function defaultConfigPath(): string {
  if (process.env.AW_CONFIG) return process.env.AW_CONFIG;
  return path.join(os.homedir(), '.cohavero', 'config.json');
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readDbBarriersStrict(dbPath: string): {
  activeWorkIds: Set<string>;
  activeConversationIds: Set<string>;
  stoppedConversationIds: Set<string>;
  stoppedProjectIds: Set<string>;
  quickCheck: string;
} {
  if (!fs.existsSync(dbPath)) {
    throw Object.assign(
      new Error(`Authoritative workspace.sqlite not found at ${dbPath}; refusing offline cleanup fail-closed`),
      {code: 'WORKSPACE_DB_MISSING'},
    );
  }
  const db = new DatabaseSync(dbPath, {readOnly: true, timeout: 10_000});
  try {
    const qcRows = db.prepare('PRAGMA quick_check').all() as Array<{quick_check?: string}>;
    const quickCheck = qcRows.map((r) => String(r.quick_check || '')).join(';');
    if (quickCheck.toLowerCase() !== 'ok') {
      throw Object.assign(new Error(`workspace.sqlite PRAGMA quick_check failed: ${quickCheck}`), {
        code: 'WORKSPACE_DB_CORRUPT',
      });
    }
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name: string}>).map(
        (r) => r.name,
      ),
    );
    for (const reqTable of REQUIRED_DB_TABLES) {
      if (!tables.has(reqTable)) {
        throw Object.assign(
          new Error(`Required SQLite table '${reqTable}' is missing in ${dbPath}; refusing cleanup fail-closed`),
          {code: 'WORKSPACE_DB_SCHEMA_MISSING'},
        );
      }
    }

    const activeWorkIds = new Set<string>();
    const workRows = db.prepare('SELECT id, status FROM workspace_work').all() as Array<{
      id: string;
      status: string;
    }>;
    for (const row of workRows) {
      const st = String(row.status || '').toLowerCase();
      if (
        row.id &&
        (ACTIVE_WORK_STATUSES.has(st) ||
          !['completed', 'failed', 'cancelled', 'canceled', 'rejected', 'abandoned', 'closed', 'superseded', 'expired'].includes(
            st,
          ))
      ) {
        activeWorkIds.add(row.id);
      }
    }

    const activeConversationIds = new Set<string>();
    const stoppedConversationIds = new Set<string>();
    const convRows = db.prepare('SELECT id, data FROM conversations').all() as Array<{id: string; data: string}>;
    for (const row of convRows) {
      if (!row.id) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(row.data);
      } catch {
        throw Object.assign(new Error(`Corrupt conversation JSON for ${row.id}; refusing cleanup fail-closed`), {
          code: 'WORKSPACE_DB_CORRUPT',
        });
      }
      if (parsed?.status === 'running' || parsed?.status === 'reconciling') {
        activeConversationIds.add(row.id);
      }
      if (
        isLaneEffectivelyStopped(db, {
          id: row.id,
          project: String(parsed?.project || ''),
          status: parsed?.status,
          ownerStop: parsed?.ownerStop,
          released: parsed?.released,
        })
      ) {
        stoppedConversationIds.add(row.id);
      }
    }

    const stoppedProjectIds = new Set<string>();
    if (tables.has('dispatcher_meta')) {
      const stopRows = db
        .prepare("SELECT id, data FROM dispatcher_meta WHERE id LIKE 'owner-stop:project:%' AND id NOT LIKE '%:audit:%'")
        .all() as Array<{id: string; data: string}>;
      for (const row of stopRows) {
        let isStopped = false;
        try {
          const parsed = JSON.parse(row.data);
          isStopped = !validOwnerStop(parsed) || parsed.stopped === true;
        } catch {
          isStopped = true;
        }
        if (isStopped) {
          const rawKey = row.id.slice('owner-stop:project:'.length);
          let decoded: string;
          try {
            decoded = decodeURIComponent(rawKey);
          } catch {
            throw Object.assign(new Error(`Malformed project owner-stop key '${row.id}'; refusing cleanup fail-closed`), {
              code: 'WORKSPACE_DB_CORRUPT',
            });
          }
          if (decoded) stoppedProjectIds.add(decoded);
        }
      }
    }

    return {
      activeWorkIds,
      activeConversationIds,
      stoppedConversationIds,
      stoppedProjectIds,
      quickCheck,
    };
  } finally {
    db.close();
  }
}

function callLiveManagerJson(
  port: number,
  method: 'GET' | 'POST',
  endpointPath: string,
  payload?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 30_000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const bodyStr = method === 'POST' ? JSON.stringify(payload ?? {}) : undefined;
    const headers: Record<string, string | number> = {
      host: `127.0.0.1:${port}`,
      ...extraHeaders,
    };
    if (bodyStr !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(bodyStr);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: endpointPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed: any;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = {error: raw || `HTTP ${res.statusCode}`};
          }
          if ((res.statusCode || 500) >= 400) {
            reject(
              Object.assign(new Error(parsed?.error || `Manager returned HTTP ${res.statusCode}`), {
                status: res.statusCode,
                code: parsed?.code || 'MANAGER_API_ERROR',
              }),
            );
            return;
          }
          resolve(parsed);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('Live manager quarantine request timed out'), {code: 'MANAGER_TIMEOUT'}));
    });
    req.on('error', (err) => {
      reject(
        Object.assign(
          new Error(`Live manager holds storage lock but loopback request failed: ${String(err?.message || err)}`),
          {code: 'LIVE_MANAGER_UNREACHABLE'},
        ),
      );
    });
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

async function verifyLiveManagerCompatibility(
  cfg: Config,
  dbPath: string,
  port: number,
): Promise<{managerEpoch: string}> {
  const expectedDbKey = canonicalizeProtectedPath(dbPath, 'file');
  const expectedRuntimeKey = canonicalizeProtectedPath(cfg.runtime, 'dir');
  let caps: any;
  try {
    caps = await callLiveManagerJson(port, 'GET', '/api/storage/quarantine/capabilities', undefined, {}, 10_000);
  } catch (err: any) {
    throw Object.assign(
      new Error(
        `Live manager on port ${port} does not expose v2 quarantine capabilities (${String(err?.message || err)}); refusing unsafe delegation`,
      ),
      {code: 'LIVE_MANAGER_INCOMPATIBLE'},
    );
  }
  if (
    !caps ||
    caps.ok !== true ||
    Number(caps.protocolVersion) < 2 ||
    typeof caps.managerEpoch !== 'string' ||
    !caps.managerEpoch.trim() ||
    caps.capabilities?.projectScopedPurge !== true ||
    caps.capabilities?.trackedJobs !== true ||
    caps.capabilities?.jobCancellation !== true
  ) {
    throw Object.assign(
      new Error('Live manager does not support required v2 scoped quarantine & job cancellation capabilities; refusing delegation'),
      {code: 'LIVE_MANAGER_INCOMPATIBLE'},
    );
  }
  if (caps.dbKey !== expectedDbKey || caps.runtimeKey !== expectedRuntimeKey) {
    throw Object.assign(
      new Error('HTTP listener on cfg.managerPort owns a different workspace; refusing cross-workspace delegation'),
      {code: 'LIVE_MANAGER_WORKSPACE_MISMATCH'},
    );
  }
  return {managerEpoch: caps.managerEpoch};
}

export async function delegateToLiveManager(
  cfg: Config,
  dbPath: string,
  action: string,
  params: {
    projectKey?: string;
    minClosedAgeDays?: number;
    quarantineTtlDays?: number;
    maxQuarantineBytes?: number;
  },
  isStopRequested: () => boolean,
): Promise<Record<string, unknown>> {
  const port = Number(cfg.managerPort);
  if (!Number.isSafeInteger(port) || port <= 0) {
    throw Object.assign(new Error('Live manager holds storage lock but cfg.managerPort is invalid'), {
      code: 'LIVE_MANAGER_PORT_INVALID',
    });
  }

  // G176-R2-02: Verify canonical workspace identity and protocol v2 capabilities before any mutation!
  const {managerEpoch} = await verifyLiveManagerCompatibility(cfg, dbPath, port);
  const epochHeaders = {'x-cohavero-expected-manager-epoch': managerEpoch};

  const commonBody: Record<string, unknown> = {};
  if (params.projectKey !== undefined) commonBody.projectKey = params.projectKey;
  if (params.minClosedAgeDays !== undefined) commonBody.minClosedAgeDays = params.minClosedAgeDays;
  if (params.quarantineTtlDays !== undefined) commonBody.quarantineTtlDays = params.quarantineTtlDays;
  if (params.maxQuarantineBytes !== undefined) commonBody.maxQuarantineBytes = params.maxQuarantineBytes;

  const purgeBody: Record<string, unknown> = {};
  if (params.projectKey !== undefined) purgeBody.projectKey = params.projectKey;

  if (action === 'plan') {
    const plan = await callLiveManagerJson(port, 'POST', '/api/storage/quarantine/plan', commonBody, epochHeaders, 60_000);
    return {ok: true, action, delegatedToLiveManager: true, managerEpoch, plan};
  }

  // G176-R2-08: Use tracked manager jobs + cooperative cancellation on SIGINT/SIGTERM!
  const runDelegatedJob = async (jobBody: Record<string, unknown>): Promise<{status: string; result: any}> => {
    if (isStopRequested()) {
      return {status: 'cancelled', result: {ok: true, stoppedEarly: true, cancelled: true}};
    }
    const started = await callLiveManagerJson(port, 'POST', '/api/storage/quarantine/jobs', jobBody, epochHeaders, 15_000);
    const jobId = String(started?.jobId || '');
    if (!jobId) {
      throw Object.assign(new Error('Live manager did not return a tracked jobId'), {
        code: 'LIVE_MANAGER_INCOMPATIBLE',
      });
    }
    let cancelSent = false;
    let cancelGraceDeadline = 0;
    while (true) {
      if (isStopRequested() && !cancelSent) {
        cancelSent = true;
        cancelGraceDeadline = Date.now() + 15_000;
        try {
          await callLiveManagerJson(
            port,
            'POST',
            `/api/storage/quarantine/jobs/${encodeURIComponent(jobId)}/cancel`,
            {},
            epochHeaders,
            10_000,
          );
        } catch {}
      }
      const cur = await callLiveManagerJson(
        port,
        'GET',
        `/api/storage/quarantine/jobs/${encodeURIComponent(jobId)}`,
        undefined,
        epochHeaders,
        15_000,
      );
      if (cur?.status === 'completed') {
        return {status: 'completed', result: cur.result};
      }
      if (cur?.status === 'cancelled') {
        return {
          status: 'cancelled',
          result: cur.result ?? {ok: true, stoppedEarly: true, cancelled: true},
        };
      }
      if (cur?.status === 'failed') {
        throw Object.assign(new Error(cur?.error || 'Delegated storage job failed'), {
          code: cur?.errorCode || 'MANAGER_JOB_FAILED',
        });
      }
      if (cancelSent && Date.now() >= cancelGraceDeadline) {
        return {status: 'cancelled', result: {ok: true, stoppedEarly: true, cancelled: true}};
      }
      await sleepMs(100);
    }
  };

  if (action === 'apply') {
    const {result: apply} = await runDelegatedJob({action: 'apply', ...commonBody});
    return {ok: true, action, delegatedToLiveManager: true, managerEpoch, apply};
  }
  if (action === 'purge-expired') {
    const {result: purge} = await runDelegatedJob({action: 'purge', ...purgeBody});
    return {ok: true, action, delegatedToLiveManager: true, managerEpoch, purge};
  }
  const applyRun = await runDelegatedJob({action: 'apply', ...commonBody});
  const apply = applyRun.result;
  const skipPurge = isStopRequested() || applyRun.status === 'cancelled' || Boolean(apply?.stoppedEarly);
  const purge = skipPurge
    ? {ok: true, purged: [], skipped: [], errors: [], stoppedEarly: true, freedBytes: 0}
    : (await runDelegatedJob({action: 'purge', ...purgeBody})).result;
  return {ok: true, action, delegatedToLiveManager: true, managerEpoch, apply, purge};
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      config: {type: 'string'},
      action: {type: 'string', default: 'plan'},
      project: {type: 'string'},
      'min-age-days': {type: 'string'},
      'ttl-days': {type: 'string'},
      'max-gb': {type: 'string'},
      'allow-custom-roots': {type: 'boolean', default: false},
      json: {type: 'boolean', default: false},
      help: {type: 'boolean', default: false},
    },
    strict: true,
  });

  if (values.help) {
    console.log(
      'Usage: managed-cache-quarantine [--config PATH] [--action plan|apply|purge-expired|all] [--project KEY] [--min-age-days N] [--ttl-days N] [--max-gb N] [--json]',
    );
    return;
  }

  const action = String(values.action || 'plan');
  if (!['plan', 'apply', 'purge-expired', 'all'].includes(action)) {
    throw new Error(`Unsupported --action: ${action}`);
  }

  // G176-R2-01: Distinguish omitted --project from explicitly supplied empty/whitespace/invalid values BEFORE locks or delegation!
  let projectKey: string | undefined;
  if (values.project !== undefined) {
    const trimmed = values.project.trim();
    if (!trimmed || !isValidSingleStorageSegment(trimmed)) {
      throw Object.assign(
        new Error(`Invalid --project filter '${values.project}'; must be a non-empty single storage segment`),
        {code: 'INVALID_PROJECT_FILTER'},
      );
    }
    projectKey = trimmed;
  }

  const minClosedAgeDays = values['min-age-days'] ? Number(values['min-age-days']) : undefined;
  const quarantineTtlDays = values['ttl-days'] ? Number(values['ttl-days']) : undefined;
  const maxQuarantineBytes = values['max-gb'] ? Math.floor(Number(values['max-gb']) * 1024 * 1024 * 1024) : undefined;

  if (minClosedAgeDays !== undefined && (!Number.isFinite(minClosedAgeDays) || minClosedAgeDays < 1)) {
    throw new Error('--min-age-days must be >= 1');
  }
  if (quarantineTtlDays !== undefined && (!Number.isFinite(quarantineTtlDays) || quarantineTtlDays < 1)) {
    throw new Error('--ttl-days must be >= 1');
  }
  if (maxQuarantineBytes !== undefined && (!Number.isFinite(maxQuarantineBytes) || maxQuarantineBytes < 1)) {
    throw new Error('--max-gb must be > 0');
  }

  const configPath = path.resolve(values.config || defaultConfigPath());
  process.env.AW_CONFIG = configPath;
  const cfg = readConfig({createDirs: false});
  const dbPath = workspaceDatabase(cfg);

  let stopRequested = false;
  const onSignal = () => {
    stopRequested = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // Coordinate exclusively with any running manager via canonical OS storage locks:
  // - If a live manager holds the locks (STORE_LOCK_BUSY), verify workspace identity & protocol v2 capabilities and delegate via tracked jobs.
  // - If manager is offline, hold exclusive locks and enforce full SQLite activity + owner Stop barriers fail-closed.
  let locks: ManagerStorageLocks | null = null;
  try {
    locks = await acquireManagerStorageLocks(cfg);
  } catch (err: any) {
    if (err?.code === 'STORE_LOCK_BUSY') {
      const delegated = await delegateToLiveManager(
        cfg,
        dbPath,
        action,
        {
          projectKey,
          minClosedAgeDays,
          quarantineTtlDays,
          maxQuarantineBytes,
        },
        () => stopRequested,
      );
      console.log(values.json ? JSON.stringify(delegated) : JSON.stringify(delegated, null, 2));
      return;
    }
    throw err;
  }

  try {
    const readBarriersNow = (): QuarantineBarriers & {
      quickCheck: string;
      workCount: number;
      convCount: number;
    } => {
      const dbSnap = readDbBarriersStrict(dbPath);
      return {
        activeWorkIds: dbSnap.activeWorkIds,
        activeConversationIds: dbSnap.activeConversationIds,
        stoppedConversationIds: dbSnap.stoppedConversationIds,
        stoppedProjectIds: dbSnap.stoppedProjectIds,
        shouldStop: () => stopRequested,
        refreshBarriers: () => {
          const fresh = readDbBarriersStrict(dbPath);
          return {
            activeWorkIds: fresh.activeWorkIds,
            activeConversationIds: fresh.activeConversationIds,
            stoppedConversationIds: fresh.stoppedConversationIds,
            stoppedProjectIds: fresh.stoppedProjectIds,
            shouldStop: () => stopRequested,
          };
        },
        quickCheck: dbSnap.quickCheck,
        workCount: dbSnap.activeWorkIds.size,
        convCount: dbSnap.activeConversationIds.size,
      };
    };

    const initialBarriers = readBarriersNow();
    const allowCustomRoots = Boolean(values['allow-custom-roots']);
    const common = {
      projectKey,
      minClosedAgeDays,
      quarantineTtlDays,
      maxQuarantineBytes,
      allowCustomRoots,
      barriers: initialBarriers,
    };

    let output: Record<string, unknown>;
    if (action === 'plan') {
      const plan = await planManagedCacheQuarantine(cfg, common);
      output = {
        ok: true,
        action,
        delegatedToLiveManager: false,
        dbQuickCheck: initialBarriers.quickCheck,
        activeWorkBarrierCount: initialBarriers.workCount,
        activeConversationBarrierCount: initialBarriers.convCount,
        plan,
      };
    } else if (action === 'apply') {
      const apply = await executeManagedCacheQuarantine(cfg, common);
      invalidateSizeCachePaths(
        cfg,
        apply.quarantined.map((q) => q.originalPath),
      );
      output = {
        ok: true,
        action,
        delegatedToLiveManager: false,
        dbQuickCheck: initialBarriers.quickCheck,
        activeWorkBarrierCount: initialBarriers.workCount,
        activeConversationBarrierCount: initialBarriers.convCount,
        apply,
      };
    } else if (action === 'purge-expired') {
      const purge = await purgeExpiredQuarantine(cfg, {
        projectKey,
        allowCustomRoots,
        expiredOnly: true,
        barriers: initialBarriers,
        shouldStop: () => stopRequested,
      });
      output = {
        ok: true,
        action,
        delegatedToLiveManager: false,
        dbQuickCheck: initialBarriers.quickCheck,
        purge,
      };
    } else {
      const apply = await executeManagedCacheQuarantine(cfg, common);
      invalidateSizeCachePaths(
        cfg,
        apply.quarantined.map((q) => q.originalPath),
      );
      const purge =
        stopRequested || apply.stoppedEarly
          ? {ok: true as const, purged: [], skipped: [], errors: [], stoppedEarly: true, freedBytes: 0}
          : await purgeExpiredQuarantine(cfg, {
              projectKey,
              allowCustomRoots,
              expiredOnly: true,
              barriers: initialBarriers,
              shouldStop: () => stopRequested,
            });
      output = {
        ok: true,
        action,
        delegatedToLiveManager: false,
        dbQuickCheck: initialBarriers.quickCheck,
        activeWorkBarrierCount: initialBarriers.workCount,
        activeConversationBarrierCount: initialBarriers.convCount,
        apply,
        purge,
      };
    }

    console.log(values.json ? JSON.stringify(output) : JSON.stringify(output, null, 2));
  } finally {
    await locks.close();
  }
}

const isDirectMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectMain) {
  main().catch((err) => {
    const msg = String(err?.message || err);
    console.error(JSON.stringify({ok: false, error: msg, code: err?.code || 'QUARANTINE_CLI_ERROR'}));
    process.exit(1);
  });
}
