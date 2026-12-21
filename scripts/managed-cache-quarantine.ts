import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {parseArgs} from 'node:util';
import {readConfig, workspaceDatabase} from '../src/config.ts';
import {
  executeManagedCacheQuarantine,
  planManagedCacheQuarantine,
  purgeExpiredQuarantine,
  type QuarantineBarriers,
} from '../src/storage-quarantine.ts';

const TERMINAL_WORK_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'rejected',
  'abandoned',
  'closed',
  'superseded',
  'expired',
]);

function defaultConfigPath(): string {
  if (process.env.AW_CONFIG) return process.env.AW_CONFIG;
  return path.join(os.homedir(), '.cohavero', 'config.json');
}

function readDbBarriers(dbPath: string): {
  activeWorkIds: Set<string>;
  activeConversationIds: Set<string>;
  quickCheck: string;
} {
  const activeWorkIds = new Set<string>();
  const activeConversationIds = new Set<string>();
  if (!fs.existsSync(dbPath)) {
    return {activeWorkIds, activeConversationIds, quickCheck: 'absent'};
  }
  const db = new DatabaseSync(dbPath, {readOnly: true, timeout: 10_000});
  try {
    const qcRows = db.prepare('PRAGMA quick_check').all() as Array<{quick_check?: string}>;
    const quickCheck = qcRows.map((r) => String(r.quick_check || '')).join(';');
    if (quickCheck.toLowerCase() !== 'ok') {
      throw new Error(`workspace.sqlite PRAGMA quick_check failed: ${quickCheck}`);
    }
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name: string}>).map(
        (r) => r.name,
      ),
    );
    if (tables.has('workspace_work')) {
      const rows = db.prepare('SELECT id, status FROM workspace_work').all() as Array<{
        id: string;
        status: string;
      }>;
      for (const row of rows) {
        const st = String(row.status || '').toLowerCase();
        if (row.id && !TERMINAL_WORK_STATUSES.has(st)) {
          activeWorkIds.add(row.id);
        }
      }
    }
    if (tables.has('conversations')) {
      const rows = db
        .prepare("SELECT id, json_extract(data, '$.status') AS st FROM conversations")
        .all() as Array<{id: string; st: string | null}>;
      for (const row of rows) {
        if (row.id && (row.st === 'running' || row.st === 'reconciling')) {
          activeConversationIds.add(row.id);
        }
      }
    }
    return {activeWorkIds, activeConversationIds, quickCheck};
  } finally {
    db.close();
  }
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
  const dbBarriers = readDbBarriers(dbPath);

  let stopRequested = false;
  const onSignal = () => {
    stopRequested = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const barriers: QuarantineBarriers = {
    activeWorkIds: dbBarriers.activeWorkIds,
    activeConversationIds: dbBarriers.activeConversationIds,
    shouldStop: () => stopRequested,
  };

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

  const allowCustomRoots = Boolean(values['allow-custom-roots']);
  const common = {
    projectKey: values.project || undefined,
    minClosedAgeDays,
    quarantineTtlDays,
    maxQuarantineBytes,
    allowCustomRoots,
    barriers,
  };

  let output: Record<string, unknown>;
  if (action === 'plan') {
    const plan = await planManagedCacheQuarantine(cfg, common);
    output = {
      ok: true,
      action,
      dbQuickCheck: dbBarriers.quickCheck,
      activeWorkBarrierCount: dbBarriers.activeWorkIds.size,
      activeConversationBarrierCount: dbBarriers.activeConversationIds.size,
      plan,
    };
  } else if (action === 'apply') {
    const apply = await executeManagedCacheQuarantine(cfg, common);
    output = {
      ok: true,
      action,
      dbQuickCheck: dbBarriers.quickCheck,
      activeWorkBarrierCount: dbBarriers.activeWorkIds.size,
      activeConversationBarrierCount: dbBarriers.activeConversationIds.size,
      apply,
    };
  } else if (action === 'purge-expired') {
    const purge = await purgeExpiredQuarantine(cfg, {
      allowCustomRoots,
      expiredOnly: true,
      shouldStop: () => stopRequested,
    });
    output = {
      ok: true,
      action,
      dbQuickCheck: dbBarriers.quickCheck,
      purge,
    };
  } else {
    const apply = await executeManagedCacheQuarantine(cfg, common);
    const purge = stopRequested
      ? {ok: true as const, purged: [], skipped: [], errors: [], stoppedEarly: true, freedBytes: 0}
      : await purgeExpiredQuarantine(cfg, {
          allowCustomRoots,
          expiredOnly: true,
          shouldStop: () => stopRequested,
        });
    output = {
      ok: true,
      action,
      dbQuickCheck: dbBarriers.quickCheck,
      activeWorkBarrierCount: dbBarriers.activeWorkIds.size,
      activeConversationBarrierCount: dbBarriers.activeConversationIds.size,
      apply,
      purge,
    };
  }

  if (values.json) {
    console.log(JSON.stringify(output));
  } else {
    console.log(JSON.stringify(output, null, 2));
  }
}

main().catch((err) => {
  const msg = String(err?.message || err);
  console.error(JSON.stringify({ok: false, error: msg, code: err?.code || 'QUARANTINE_CLI_ERROR'}));
  process.exit(1);
});
