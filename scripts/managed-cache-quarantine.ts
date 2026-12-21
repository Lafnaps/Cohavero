import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {readConfig, workspaceDatabase, type Config} from '../src/config.ts';
import {acquireManagerStorageLocks, type ManagerStorageLocks} from '../src/store-lock.ts';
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

function readDbBarriersStrict(dbPath: string): {
  activeWorkIds: Set<string>;
  activeConversationIds: Set<string>;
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
      if (row.id && (ACTIVE_WORK_STATUSES.has(st) || !['completed', 'failed', 'cancelled', 'canceled', 'rejected', 'abandoned', 'closed', 'superseded', 'expired'].includes(st))) {
        activeWorkIds.add(row.id);
      }
    }

    const activeConversationIds = new Set<string>();
    const convRows = db
      .prepare("SELECT id, json_extract(data, '$.status') AS st FROM conversations")
      .all() as Array<{id: string; st: string | null}>;
    for (const row of convRows) {
      if (row.id && (row.st === 'running' || row.st === 'reconciling')) {
        activeConversationIds.add(row.id);
      }
    }

    return {activeWorkIds, activeConversationIds, quickCheck};
  } finally {
    db.close();
  }
}

function callLiveManagerJson(
  port: number,
  endpointPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 120_000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: endpointPath,
        method: 'POST',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(bodyStr),
        },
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
        Object.assign(new Error(`Live manager holds storage lock but loopback request failed: ${String(err?.message || err)}`), {
          code: 'LIVE_MANAGER_UNREACHABLE',
        }),
      );
    });
    req.write(bodyStr);
    req.end();
  });
}

async function delegateToLiveManager(
  cfg: Config,
  action: string,
  params: {
    projectKey?: string;
    minClosedAgeDays?: number;
    quarantineTtlDays?: number;
    maxQuarantineBytes?: number;
  },
): Promise<Record<string, unknown>> {
  const port = Number(cfg.managerPort);
  if (!Number.isSafeInteger(port) || port <= 0) {
    throw Object.assign(new Error('Live manager holds storage lock but cfg.managerPort is invalid'), {
      code: 'LIVE_MANAGER_PORT_INVALID',
    });
  }
  const commonBody: Record<string, unknown> = {};
  if (params.projectKey) commonBody.projectKey = params.projectKey;
  if (params.minClosedAgeDays !== undefined) commonBody.minClosedAgeDays = params.minClosedAgeDays;
  if (params.quarantineTtlDays !== undefined) commonBody.quarantineTtlDays = params.quarantineTtlDays;
  if (params.maxQuarantineBytes !== undefined) commonBody.maxQuarantineBytes = params.maxQuarantineBytes;

  const purgeBody: Record<string, unknown> = {};
  if (params.projectKey) purgeBody.projectKey = params.projectKey;

  if (action === 'plan') {
    const plan = await callLiveManagerJson(port, '/api/storage/quarantine/plan', commonBody);
    return {ok: true, action, delegatedToLiveManager: true, plan};
  }
  if (action === 'apply') {
    const apply = await callLiveManagerJson(port, '/api/storage/quarantine/apply', commonBody);
    return {ok: true, action, delegatedToLiveManager: true, apply};
  }
  if (action === 'purge-expired') {
    const purge = await callLiveManagerJson(port, '/api/storage/quarantine/purge', purgeBody);
    return {ok: true, action, delegatedToLiveManager: true, purge};
  }
  const apply = await callLiveManagerJson(port, '/api/storage/quarantine/apply', commonBody);
  const purge = apply?.stoppedEarly
    ? {ok: true, purged: [], skipped: [], errors: [], stoppedEarly: true, freedBytes: 0}
    : await callLiveManagerJson(port, '/api/storage/quarantine/purge', purgeBody);
  return {ok: true, action, delegatedToLiveManager: true, apply, purge};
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

  const configPath = path.resolve(values.config || defaultConfigPath());
  process.env.AW_CONFIG = configPath;
  const cfg = readConfig({createDirs: false});
  const dbPath = workspaceDatabase(cfg);

  const projectKey = values.project ? values.project.trim() : undefined;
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

  let stopRequested = false;
  const onSignal = () => {
    stopRequested = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // Coordinate exclusively with any running manager via canonical OS storage locks (G176-R1-05):
  // - If a live manager holds the locks (STORE_LOCK_BUSY), delegate safely over loopback API so live in-memory lanes/Stop/shutdown barriers apply.
  // - If manager is offline, hold the exclusive locks for the entire operation and fail closed if workspace.sqlite or required tables are absent/corrupt.
  let locks: ManagerStorageLocks | null = null;
  try {
    locks = await acquireManagerStorageLocks(cfg);
  } catch (err: any) {
    if (err?.code === 'STORE_LOCK_BUSY') {
      const delegated = await delegateToLiveManager(cfg, action, {
        projectKey,
        minClosedAgeDays,
        quarantineTtlDays,
        maxQuarantineBytes,
      });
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
        shouldStop: () => stopRequested,
        refreshBarriers: () => {
          const fresh = readDbBarriersStrict(dbPath);
          return {
            activeWorkIds: fresh.activeWorkIds,
            activeConversationIds: fresh.activeConversationIds,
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

main().catch((err) => {
  const msg = String(err?.message || err);
  console.error(JSON.stringify({ok: false, error: msg, code: err?.code || 'QUARANTINE_CLI_ERROR'}));
  process.exit(1);
});
