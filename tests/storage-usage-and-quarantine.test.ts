import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile, execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import http from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {Config} from '../src/config.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {acquireManagerStorageLocks} from '../src/store-lock.ts';
import {
  allocateLaneRunTemp,
  allocateTaskWorkDir,
  closeLaneRunTemp,
  compactProjectCacheSegment,
  finalizeTaskWorkDir,
  loadValidatedStoragePaths,
  mutateDurableStorageIndex,
  readDurableStorageIndex,
} from '../src/storage-routing.ts';
import {
  executeManagedCacheQuarantine,
  isStrictManagedCacheLeaf,
  listQuarantinedItems,
  planManagedCacheQuarantine,
  purgeExpiredQuarantine,
  resolveEffectiveQuarantinePolicy,
  restoreQuarantinedItem,
} from '../src/storage-quarantine.ts';
import {
  clearPendingToolWrites,
  collectStorageUsageSnapshot,
  invalidateStorageUsageCache,
  observeToolFileWrites,
  readCachedStorageUsageSnapshot,
  readOutOfBoundsWrites,
} from '../src/storage-usage.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {I18nProvider, SUPPORTED_LOCALES, type CoreCatalog, type SupportedLocale} from '../ui/i18n/index.ts';
import {enCore} from '../ui/i18n/locales/en/core.ts';
import {ruCore} from '../ui/i18n/locales/ru/core.ts';
import {arCore} from '../ui/i18n/locales/ar/core.ts';
import {zhCNCore} from '../ui/i18n/locales/zh-CN/core.ts';
import {StorageUsagePanel} from '../ui/storage-usage-modal.tsx';

const ALL_CORE: Record<SupportedLocale, CoreCatalog> = {
  en: enCore as CoreCatalog,
  ru: ruCore as CoreCatalog,
  ar: arCore as CoreCatalog,
  'zh-CN': zhCNCore as CoreCatalog,
};

const DEMO_PROJ_ID = '11111111-2222-4333-8444-555555555501';
const DEMO_ENTITY_ID = '11111111-2222-4333-8444-555555555502';
const HOST_NAME = 'TESTHOST';

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-storage-q-'));
  const vault = path.join(root, 'vault');
  const projectsRoot = path.join(vault, 'Projects');
  const demoProjectVault = path.join(projectsRoot, 'DemoApp');
  const workRoot = path.join(root, 'storage', 'Work');
  const cacheRoot = path.join(root, 'storage', 'Cache');
  const runtimeRoot = path.join(root, 'storage', 'Runtime');
  const archivesRoot = path.join(root, 'storage', 'Archives');
  const helperFile = path.join(root, 'storage', 'Tools', 'Init-Workspace.ps1');
  const downloadsDir = path.join(root, 'shared-downloads');
  const dataDir = path.join(root, 'data');

  for (const d of [
    demoProjectVault,
    path.join(demoProjectVault, '.cohavero'),
    path.join(demoProjectVault, 'Entities'),
    workRoot,
    cacheRoot,
    runtimeRoot,
    path.join(runtimeRoot, 'state'),
    archivesRoot,
    path.dirname(helperFile),
    downloadsDir,
    dataDir,
  ]) {
    fs.mkdirSync(d, {recursive: true});
  }

  fs.writeFileSync(helperFile, '# stub helper\n', 'utf8');
  fs.writeFileSync(
    path.join(demoProjectVault, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: DEMO_PROJ_ID, name: 'DemoApp', description: 'Demo', revision: 1}, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(demoProjectVault, 'Handoff.md'), '# DemoApp Handoff\n', 'utf8');
  fs.writeFileSync(
    path.join(demoProjectVault, 'Entities', 'WorkerA.md'),
    `---\nentity_id: ${DEMO_ENTITY_ID}\n---\n# WorkerA\n`,
    'utf8',
  );

  const storagePathsFile = path.join(root, 'storage', 'storage-paths.json');
  fs.writeFileSync(
    storagePathsFile,
    JSON.stringify(
      {
        Version: 1,
        Directive: 'TEST-STORAGE-POLICY',
        HostName: HOST_NAME,
        Knowledge: vault,
        Root: path.join(root, 'storage'),
        Work: workRoot,
        Runtime: runtimeRoot,
        Cache: cacheRoot,
        Archives: archivesRoot,
        Helper: helperFile,
        ArchivesDelivery: 'test-fixture',
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const policyPath = path.join(runtimeRoot, 'storage-policy.json');
  const policyDoc = {
    version: 1,
    directive: 'TEST-STORAGE-POLICY',
    hosts: {
      [HOST_NAME]: {
        root: path.join(root, 'storage'),
        work: workRoot,
        cache: cacheRoot,
        runtime: runtimeRoot,
        archives: archivesRoot,
        helper: helperFile,
      },
    },
    canonicalProjectKeys: {
      [DEMO_PROJ_ID]: 'DemoApp',
    },
    quarantine: {
      minClosedAgeDays: 7,
      quarantineTtlDays: 14,
      maxQuarantineBytes: 5 * 1024 * 1024 * 1024,
    },
    watchZones: {
      [HOST_NAME]: [{id: 'downloads', label: 'Shared Downloads', kind: 'downloads', path: downloadsDir}],
    },
  };
  fs.writeFileSync(policyPath, JSON.stringify(policyDoc, null, 2) + '\n', 'utf8');
  const policySha = sha256File(policyPath);

  const cfg: Config = {
    port: 0,
    managerPort: 0,
    projects: projectsRoot,
    work: workRoot,
    cache: cacheRoot,
    runtime: runtimeRoot,
    assets: path.join(root, 'dist'),
    databasePath: path.join(dataDir, 'workspace.sqlite'),
    userRoot: path.join(root, 'user-home'),
    testMode: true,
    storagePolicyMode: 'strict',
    storagePathsFile,
    storagePolicyFile: policyPath,
    storagePolicySha256: policySha,
  } as Config;

  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        port: 49980,
        managerPort: 49981,
        projects: projectsRoot,
        work: workRoot,
        cache: cacheRoot,
        runtime: runtimeRoot,
        assets: path.join(root, 'dist'),
        databasePath: path.join(dataDir, 'workspace.sqlite'),
        userRoot: path.join(root, 'user-home'),
        node: process.execPath,
        testMode: true,
        storagePolicyMode: 'strict',
        storagePathsFile,
        storagePolicyFile: policyPath,
        storagePolicySha256: policySha,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const conv = {
    id: 'conv-demo-1',
    project: DEMO_PROJ_ID,
    entity: 'WorkerA',
    entityId: DEMO_ENTITY_ID,
    cwd: path.join(root, 'repo-demo'),
    engine: 'codex' as const,
    activeTaskId: 'task-demo-1',
  };
  fs.mkdirSync(conv.cwd, {recursive: true});

  const spec = {
    id: DEMO_ENTITY_ID,
    project: DEMO_PROJ_ID,
    entity: 'WorkerA',
    charter: path.join(demoProjectVault, 'Entities', 'WorkerA.md'),
  };

  return {
    root,
    vault,
    projectsRoot,
    demoProjectVault,
    workRoot,
    cacheRoot,
    runtimeRoot,
    archivesRoot,
    downloadsDir,
    dataDir,
    policyPath,
    configPath,
    cfg,
    conv,
    spec,
  };
}

function backdateSubtree(dirPath: string, msAgo: number, now = Date.now()): void {
  const target = new Date(now - msAgo);
  const stack = [dirPath];
  const dirs: string[] = [];
  while (stack.length) {
    const cur = stack.pop()!;
    dirs.push(cur);
    for (const ent of fs.readdirSync(cur, {withFileTypes: true})) {
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        stack.push(full);
      } else {
        fs.utimesSync(full, target, target);
      }
    }
  }
  for (let i = dirs.length - 1; i >= 0; i--) {
    fs.utimesSync(dirs[i], target, target);
  }
}

function setAllocationClosedAt(cfg: Config, allocationId: string, isoUtc: string, extra?: Record<string, unknown>): void {
  mutateDurableStorageIndex(cfg, (idx) => {
    const rec = idx.allocations[allocationId];
    if (rec) {
      rec.closedAtUtc = isoUtc;
      if (extra) Object.assign(rec, extra);
    }
  });
  const rec = readDurableStorageIndex(cfg).allocations[allocationId];
  if (rec && fs.existsSync(path.join(rec.path, 'workspace-meta.json'))) {
    const metaPath = path.join(rec.path, 'workspace-meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.closedAtUtc = isoUtc;
    if (extra) Object.assign(meta, extra);
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  }
}

test('Step 3.1 quarantine enforces all fail-closed barriers (Work, age, activity, active run/work/conv, live PID, tampered meta, reparse, Stop, budget, busy lock)', async () => {
  const fx = makeFixture();
  try {
    const now = Date.now();
    const tenDaysMs = 10 * 86_400_000;
    const oldIso = new Date(now - tenDaysMs).toISOString();

    // 1. Eligible old closed run temp
    const allocEligible = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocEligible.ok, true);
    if (!allocEligible.ok) throw new Error('expected ok');
    fs.writeFileSync(path.join(allocEligible.allocation.runTempDir, 'payload.txt'), 'eligible-cache-data', 'utf8');
    closeLaneRunTemp(fx.cfg, allocEligible.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocEligible.allocation.allocationId, oldIso);
    backdateSubtree(allocEligible.allocation.runTempDir, tenDaysMs, now);

    // 2. Managed Work closed 10 days ago: MUST NEVER enter quarantine
    const allocWork = allocateTaskWorkDir(fx.cfg, fx.conv, {topic: 'KeepWork'}, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    fs.writeFileSync(path.join(allocWork.workDir, 'deliverable.md'), '# Important', 'utf8');
    finalizeTaskWorkDir(fx.cfg, DEMO_PROJ_ID, allocWork.taskKey, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    setAllocationClosedAt(fx.cfg, allocWork.allocationId, oldIso);
    backdateSubtree(allocWork.workDir, tenDaysMs, now);

    // 3. Active cache allocation (not closed)
    const allocActive = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocActive.ok, true);
    if (!allocActive.ok) throw new Error('expected ok');

    // 4. Recently closed (< 7 days)
    const allocRecentClosed = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocRecentClosed.ok, true);
    if (!allocRecentClosed.ok) throw new Error('expected ok');
    closeLaneRunTemp(fx.cfg, allocRecentClosed.allocation, 'closed');

    // 5. Old closedAtUtc, but a file inside was touched 1 hour ago
    const allocRecentFile = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocRecentFile.ok, true);
    if (!allocRecentFile.ok) throw new Error('expected ok');
    closeLaneRunTemp(fx.cfg, allocRecentFile.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocRecentFile.allocation.allocationId, oldIso);
    backdateSubtree(allocRecentFile.allocation.runTempDir, tenDaysMs, now);
    fs.writeFileSync(path.join(allocRecentFile.allocation.runTempDir, 'fresh.log'), 'just-written', 'utf8');

    // 6. Old closed, but recorded childPid is live (process.pid)
    const allocLivePid = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocLivePid.ok, true);
    if (!allocLivePid.ok) throw new Error('expected ok');
    closeLaneRunTemp(fx.cfg, allocLivePid.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocLivePid.allocation.allocationId, oldIso, {
      childPid: process.pid,
      childStartUtc: null,
    });
    backdateSubtree(allocLivePid.allocation.runTempDir, tenDaysMs, now);

    // 7. Old closed, but workspace-meta.json tampered (wrong dataClass)
    const allocTampered = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocTampered.ok, true);
    if (!allocTampered.ok) throw new Error('expected ok');
    closeLaneRunTemp(fx.cfg, allocTampered.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocTampered.allocation.allocationId, oldIso);
    const tamMetaPath = path.join(allocTampered.allocation.runTempDir, 'workspace-meta.json');
    const tamMeta = JSON.parse(fs.readFileSync(tamMetaPath, 'utf8'));
    tamMeta.dataClass = 'task_work';
    fs.writeFileSync(tamMetaPath, JSON.stringify(tamMeta, null, 2) + '\n', 'utf8');
    backdateSubtree(allocTampered.allocation.runTempDir, tenDaysMs, now);

    // 8. Old closed, but contains a symlink/junction inside
    const allocReparse = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocReparse.ok, true);
    if (!allocReparse.ok) throw new Error('expected ok');
    closeLaneRunTemp(fx.cfg, allocReparse.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocReparse.allocation.allocationId, oldIso);
    const linkTarget = path.join(fx.root, 'outside-link-target');
    fs.mkdirSync(linkTarget, {recursive: true});
    fs.symlinkSync(linkTarget, path.join(allocReparse.allocation.runTempDir, 'sneaky-link'), 'junction');
    backdateSubtree(allocReparse.allocation.runTempDir, tenDaysMs, now);

    // Plan check
    const plan = await planManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    const byId = new Map(plan.candidates.map((c) => [c.allocationId, c]));

    // Work must not even appear as a cache quarantine candidate
    assert.equal(byId.has(allocWork.allocationId), false);
    assert.equal(byId.get(allocEligible.allocation.allocationId)?.eligible, true);
    assert.equal(byId.get(allocActive.allocation.allocationId)?.eligible, false);
    assert.equal(byId.get(allocActive.allocation.allocationId)?.blockedReason, 'state_active');
    assert.equal(byId.get(allocRecentClosed.allocation.allocationId)?.eligible, false);
    assert.equal(byId.get(allocRecentClosed.allocation.allocationId)?.blockedReason, 'closed_too_recently');
    assert.equal(byId.get(allocRecentFile.allocation.allocationId)?.eligible, false);
    assert.equal(byId.get(allocRecentFile.allocation.allocationId)?.blockedReason, 'recent_file_activity');
    assert.equal(byId.get(allocLivePid.allocation.allocationId)?.eligible, false);
    assert.equal(byId.get(allocLivePid.allocation.allocationId)?.blockedReason, 'live_child_process');
    assert.equal(byId.get(allocTampered.allocation.allocationId)?.eligible, false);
    assert.equal(byId.get(allocTampered.allocation.allocationId)?.blockedReason, 'meta_field_mismatch');
    assert.equal(byId.get(allocReparse.allocation.allocationId)?.eligible, false);
    assert.equal(byId.get(allocReparse.allocation.allocationId)?.blockedReason, 'reparse_inside_target');

    // Active run / active conversation barriers block the otherwise eligible allocation
    const planRunBarrier = await planManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      barriers: {activeRunIds: new Set([allocEligible.allocation.runId])},
    });
    assert.equal(
      planRunBarrier.candidates.find((c) => c.allocationId === allocEligible.allocation.allocationId)?.blockedReason,
      'active_lane_run',
    );

    const planConvBarrier = await planManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      barriers: {activeConversationIds: new Set([fx.conv.id])},
    });
    assert.equal(
      planConvBarrier.candidates.find((c) => c.allocationId === allocEligible.allocation.allocationId)?.blockedReason,
      'active_conversation',
    );

    // Budget cap barrier
    const planTinyBudget = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      maxQuarantineBytes: 1,
    });
    assert.equal(planTinyBudget.quarantined.length, 0);
    assert.ok(
      planTinyBudget.skipped.some(
        (s) => s.allocationId === allocEligible.allocation.allocationId && s.reason === 'quarantine_budget_exceeded',
      ),
    );

    // Stop barrier halts batch cleanly with 0 moved
    const stoppedApply = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      barriers: {shouldStop: () => true},
    });
    assert.equal(stoppedApply.stoppedEarly, true);
    assert.equal(stoppedApply.quarantined.length, 0);
    assert.equal(fs.existsSync(allocEligible.allocation.runTempDir), true);

    // Concurrent lock held by live PID fails closed with 409 QUARANTINE_BUSY
    const lockPath = path.join(fx.runtimeRoot, 'state', 'storage-quarantine.lock');
    fs.writeFileSync(lockPath, JSON.stringify({pid: process.pid, startedAtUtc: new Date().toISOString()}), 'utf8');
    await assert.rejects(
      () =>
        executeManagedCacheQuarantine(fx.cfg, {
          now,
          hostNameOverride: HOST_NAME,
          allowCustomRoots: true,
        }),
      (err: any) => err?.status === 409 && err?.code === 'QUARANTINE_BUSY',
    );
    fs.unlinkSync(lockPath);
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('Step 3.1 end-to-end Quarantine -> Tamper rejection -> Verified SHA-256 Restore -> Expired Purge (including read-only files)', async () => {
  const fx = makeFixture();
  try {
    const now = Date.now();
    const tenDaysMs = 10 * 86_400_000;
    const oldIso = new Date(now - tenDaysMs).toISOString();

    const alloc = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(alloc.ok, true);
    if (!alloc.ok) throw new Error('expected ok');

    const nestedDir = path.join(alloc.allocation.runTempDir, 'sub');
    fs.mkdirSync(nestedDir, {recursive: true});
    const fileA = path.join(alloc.allocation.runTempDir, 'artifact.txt');
    const fileB = path.join(nestedDir, 'readonly.dat');
    fs.writeFileSync(fileA, 'exact-content-alpha-123456', 'utf8');
    fs.writeFileSync(fileB, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));

    const origShaA = sha256File(fileA);
    const origShaB = sha256File(fileB);

    closeLaneRunTemp(fx.cfg, alloc.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, alloc.allocation.allocationId, oldIso);
    backdateSubtree(alloc.allocation.runTempDir, tenDaysMs, now);
    // Mark fileB read-only AFTER backdating mtime so Windows chmod+purge path is exercised cleanly
    fs.chmodSync(fileB, 0o444);

    // 1. Quarantine
    const applied = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      allocationIds: [alloc.allocation.allocationId],
    });
    assert.equal(applied.quarantined.length, 1);
    assert.equal(applied.errors.length, 0);
    const qEntry = applied.quarantined[0];
    assert.equal(fs.existsSync(alloc.allocation.runTempDir), false);
    assert.equal(fs.existsSync(qEntry.quarantinedPath), true);
    assert.equal(readDurableStorageIndex(fx.cfg).allocations[alloc.allocation.allocationId].state, 'quarantined');

    // 2. Tamper negative control: flip a byte inside quarantined payload -> restore MUST fail with QUARANTINE_SHA_MISMATCH
    const qFileA = path.join(qEntry.quarantinedPath, 'artifact.txt');
    const originalBytes = fs.readFileSync(qFileA);
    fs.writeFileSync(qFileA, 'tampered-content-alpha-999', 'utf8');
    await assert.rejects(
      () => restoreQuarantinedItem(fx.cfg, qEntry.quarantineId, {now, hostNameOverride: HOST_NAME, allowCustomRoots: true}),
      (err: any) => err?.code === 'QUARANTINE_SHA_MISMATCH',
    );
    assert.equal(fs.existsSync(alloc.allocation.runTempDir), false, 'failed restore must not partially move payload');

    // Restore exact original bytes & mtime for positive verified restore
    fs.writeFileSync(qFileA, originalBytes);

    // 3. Verified SHA-256 restore
    const restored = await restoreQuarantinedItem(fx.cfg, qEntry.quarantineId, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(restored.ok, true);
    assert.equal(path.resolve(restored.restoredPath), path.resolve(alloc.allocation.runTempDir));
    assert.ok(restored.verifiedFileHashes >= 2);
    assert.equal(sha256File(fileA), origShaA);
    assert.equal(sha256File(fileB), origShaB);
    assert.equal(readDurableStorageIndex(fx.cfg).allocations[alloc.allocation.allocationId].state, 'closed');
    assert.equal(listQuarantinedItems(fx.cfg, {now, hostNameOverride: HOST_NAME, allowCustomRoots: true}).itemCount, 0);

    // 4. Re-quarantine -> test expiredOnly purge barrier and post-expiry purge (with read-only file)
    fs.chmodSync(fileB, 0o666);
    backdateSubtree(alloc.allocation.runTempDir, tenDaysMs, now);
    fs.chmodSync(fileB, 0o444);
    const applied2 = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      allocationIds: [alloc.allocation.allocationId],
    });
    assert.equal(applied2.quarantined.length, 1);
    const qId2 = applied2.quarantined[0].quarantineId;

    // Before expiry: skipped with not_expired
    const purgeEarly = await purgeExpiredQuarantine(fx.cfg, {
      now: now + 3 * 86_400_000,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      expiredOnly: true,
    });
    assert.equal(purgeEarly.purged.length, 0);
    assert.deepEqual(purgeEarly.skipped, [{quarantineId: qId2, reason: 'not_expired'}]);

    // After 14-day TTL: permanently deleted, including read-only fileB
    const purgeDue = await purgeExpiredQuarantine(fx.cfg, {
      now: now + 15 * 86_400_000,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      expiredOnly: true,
    });
    assert.equal(purgeDue.purged.length, 1);
    assert.equal(purgeDue.errors.length, 0);
    assert.ok(purgeDue.freedBytes > 0);
    assert.equal(fs.existsSync(applied2.quarantined[0].quarantinedPath), false);
    assert.equal(readDurableStorageIndex(fx.cfg).allocations[alloc.allocation.allocationId].state, 'purged');

    // Journal contains quarantined, restored, quarantined, purged
    const journalPath = path.join(fx.runtimeRoot, 'state', 'quarantine-journal.jsonl');
    const events = fs
      .readFileSync(journalPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l).event);
    assert.deepEqual(events, ['quarantined', 'restored', 'quarantined', 'purged']);
  } finally {
    try {
      fs.rmSync(fx.root, {recursive: true, force: true});
    } catch {}
  }
});

test('3-Layer storage usage map: per-project passport, out-of-bounds tool writes (Codex/Claude/Gemini), shared watchlist Zones + NTFS Zone.Identifier, unmatched cache, and O(1) cache', async () => {
  const fx = makeFixture();
  try {
    const now = Date.now();
    const tenDaysMs = 10 * 86_400_000;
    const oldIso = new Date(now - tenDaysMs).toISOString();

    // Managed cache (eligible closed)
    const alloc = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(alloc.ok, true);
    if (!alloc.ok) throw new Error('expected ok');
    fs.writeFileSync(path.join(alloc.allocation.runTempDir, 'cache.bin'), Buffer.alloc(4096, 0x41));
    closeLaneRunTemp(fx.cfg, alloc.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, alloc.allocation.allocationId, oldIso);
    backdateSubtree(alloc.allocation.runTempDir, tenDaysMs, now);

    // Legacy cache inside DemoApp
    const legacyDir = path.join(fx.cacheRoot, 'DemoApp', 'old-legacy-dump');
    fs.mkdirSync(legacyDir, {recursive: true});
    fs.writeFileSync(path.join(legacyDir, 'old.log'), 'legacy-bytes-1234', 'utf8');

    // Managed Work (review due) + Unmarked Work folder
    const workAlloc = allocateTaskWorkDir(fx.cfg, fx.conv, {topic: 'Report'}, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    fs.writeFileSync(path.join(workAlloc.workDir, 'result.md'), '# Output\n', 'utf8');
    mutateDurableStorageIndex(fx.cfg, (idx) => {
      idx.allocations[workAlloc.allocationId].reviewAfterUtc = oldIso;
    });

    const unmarkedWorkDir = path.join(fx.workRoot, 'DemoApp', 'rogue-unmarked-folder');
    fs.mkdirSync(unmarkedWorkDir, {recursive: true});
    fs.writeFileSync(path.join(unmarkedWorkDir, 'dump.txt'), 'bypassed-work-allocator', 'utf8');

    // Archives & Runtime & Vault warning (.bin file in Vault)
    const archDir = path.join(fx.archivesRoot, 'DemoApp');
    fs.mkdirSync(archDir, {recursive: true});
    fs.writeFileSync(path.join(archDir, 'pkg.zip'), Buffer.alloc(1024, 0x50));
    fs.writeFileSync(path.join(fx.demoProjectVault, 'stray-binary.bin'), Buffer.alloc(2048, 0x7f));

    // Unmatched orphan folder in Cache root
    const orphanCache = path.join(fx.cacheRoot, 'UnrelatedOrphan');
    fs.mkdirSync(orphanCache, {recursive: true});
    fs.writeFileSync(path.join(orphanCache, 'tmp.dat'), 'orphan-cache-data', 'utf8');

    // Layer 2A: Confirmed tool writes across Codex, Claude, Gemini (G176-R1-15 & G176-R1-16)
    const oobCodex = path.join(fx.downloadsDir, 'codex-stray.txt');
    const oobCodexFailed = path.join(fx.downloadsDir, 'codex-failed.txt');
    const oobClaude = path.join(fx.downloadsDir, 'claude-stray.txt');
    const oobClaudeErr = path.join(fx.downloadsDir, 'claude-err.txt');
    const oobGemini = path.join(fx.downloadsDir, 'gemini-stray.txt');
    const oobGeminiFail = path.join(fx.downloadsDir, 'gemini-fail.txt');
    const allowedInCwd = path.join(fx.conv.cwd, 'legit-code.ts');
    const allowedVaultNote = path.join(fx.demoProjectVault, 'legit-vault-note.md');
    const allowedCompactCache = path.join(fx.cacheRoot, compactProjectCacheSegment('DemoApp'), '_runs', 'l-12345678', 'run1', 'ok.tmp');
    const allowedInbox = path.join(fx.vault, 'Projects', 'OtherProj', 'Inbox.md');
    fs.writeFileSync(oobCodex, 'codex-oob', 'utf8');
    fs.writeFileSync(oobClaude, 'claude-oob', 'utf8');
    fs.writeFileSync(oobGemini, 'gemini-oob', 'utf8');

    clearPendingToolWrites(fx.conv.id);

    // Codex: failed/declined ignored; completed recorded; allowed cwd/Vault/compactCache/Inbox ignored
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'codex'},
      'item/completed',
      {item: {type: 'fileChange', status: 'failed', changes: [{path: oobCodexFailed}]}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'codex'},
      'item/completed',
      {
        item: {
          type: 'fileChange',
          status: 'completed',
          changes: [
            {path: oobCodex},
            {path: allowedInCwd},
            {path: allowedVaultNote},
            {path: allowedCompactCache},
            {path: allowedInbox},
          ],
        },
      },
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );

    // Claude: toolCall alone does NOT record; toolResult(isError=true) discards; toolResult(isError=false) records
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'claude'},
      'item/completed',
      {item: {type: 'toolCall', id: 'tu-err', name: 'Write', input: {file_path: oobClaudeErr}}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'claude'},
      'item/completed',
      {item: {type: 'toolResult', id: 'tu-err', isError: true}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'claude'},
      'item/completed',
      {item: {type: 'toolCall', id: 'tu-ok', name: 'Write', input: {file_path: oobClaude}}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );
    assert.equal(readOutOfBoundsWrites(fx.cfg).length, 1, 'Claude toolCall before toolResult must not record');
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'claude'},
      'item/completed',
      {item: {type: 'toolResult', id: 'tu-ok', isError: false}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );

    // Gemini: tool_call stashes args, completion update WITHOUT args still records; failed update discards
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'gemini'},
      'gemini/tool',
      {status: 'in_progress', payload: {sessionUpdate: 'tool_call', toolCallId: 'g-ok', name: 'write_file', args: {Path: oobGemini}}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'gemini'},
      'gemini/tool',
      {status: 'completed', payload: {sessionUpdate: 'tool_call_update', toolCallId: 'g-ok'}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'gemini'},
      'gemini/tool',
      {status: 'in_progress', payload: {sessionUpdate: 'tool_call', toolCallId: 'g-fail', name: 'write_file', args: {Path: oobGeminiFail}}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );
    observeToolFileWrites(
      fx.cfg,
      {...fx.conv, engine: 'gemini'},
      'gemini/tool',
      {status: 'failed', payload: {sessionUpdate: 'tool_call_update', toolCallId: 'g-fail'}},
      {spec: fx.spec, hostNameOverride: HOST_NAME, allowCustomRoots: true},
    );

    const oobRecords = readOutOfBoundsWrites(fx.cfg);
    assert.equal(oobRecords.length, 3);
    assert.deepEqual(
      oobRecords.map((r) => r.engine).sort(),
      ['claude', 'codex', 'gemini'],
    );

    // Layer 2B: Shared Downloads zone with probable name match + NTFS Zone.Identifier on Windows
    const dlMatched = path.join(fx.downloadsDir, 'DemoApp-export-2026.md');
    const dlOther = path.join(fx.downloadsDir, 'random-file.txt');
    fs.writeFileSync(dlMatched, '# Browser downloaded DemoApp report', 'utf8');
    fs.writeFileSync(dlOther, 'unrelated local note', 'utf8');
    if (process.platform === 'win32') {
      try {
        fs.writeFileSync(`${dlMatched}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n', 'utf8');
      } catch {}
    }

    const stateBucket = {};
    const first = await readCachedStorageUsageSnapshot(stateBucket, 'k1', () =>
      collectStorageUsageSnapshot(fx.cfg, {
        now,
        hostNameOverride: HOST_NAME,
        allowCustomRoots: true,
        includeVaultScan: true,
        catalogProjects: [{id: DEMO_PROJ_ID, name: 'DemoApp', dir: 'DemoApp'}],
      }),
    );
    assert.equal(first.hit, false);
    const snap = first.snapshot;
    assert.equal(snap.storageOk, true);
    assert.equal(snap.storageMode, 'strict');

    const demo = snap.projects.find((p) => p.projectKey === 'DemoApp');
    assert.ok(demo, 'DemoApp project must be present');
    assert.equal(demo.managedCache.quarantineEligibleCount, 1);
    assert.ok(demo.managedCacheBytes >= 4096);
    assert.equal(demo.legacyCache.items.length, 1);
    assert.equal(demo.managedWork.items.length, 1);
    assert.equal(demo.managedWork.reviewDueCount, 1);
    assert.equal(demo.unmarkedWork.items.length, 1);
    assert.equal(demo.unmarkedWork.items[0].name, 'rogue-unmarked-folder');
    assert.ok(demo.archivesBytes >= 1024);
    assert.ok(demo.vaultBytes >= 2048, 'per-project vaultBytes must measure real Vault bytes (G176-R1-17)');
    assert.ok(demo.totalBytes >= demo.vaultBytes + demo.managedCacheBytes, 'totalBytes must include vaultBytes');
    assert.ok(demo.vault.warningsCount >= 1);
    assert.equal(demo.outOfBoundsWrites.length, 3);
    assert.equal(demo.outOfBoundsWrites[0].attribution, 'confirmed_tool_call');

    assert.equal(snap.unmatchedCacheDirs.length, 1);
    assert.equal(snap.unmatchedCacheDirs[0].name, 'UnrelatedOrphan');
    assert.equal(snap.unmatchedCacheDirs[0].attribution, 'unknown');

    const dlZone = snap.sharedZones.find((z) => z.id === 'downloads');
    assert.ok(dlZone && dlZone.exists);
    const matchedItem = dlZone.items.find((i) => i.name === 'DemoApp-export-2026.md');
    const otherItem = dlZone.items.find((i) => i.name === 'random-file.txt');
    assert.ok(matchedItem);
    assert.equal(matchedItem.attribution, 'heuristic_name_match');
    assert.equal(matchedItem.probableProjectKey, 'DemoApp');
    if (process.platform === 'win32') {
      assert.equal(matchedItem.originHint, 'browser_download');
    }
    assert.ok(otherItem);
    assert.equal(otherItem.attribution, 'unknown');

    // Verify O(1) cache persistence and TTL memoization
    assert.equal(fs.existsSync(path.join(fx.runtimeRoot, 'state', 'storage-size-cache.json')), true);
    assert.equal(fs.existsSync(path.join(fx.runtimeRoot, 'state', 'storage-usage-snapshot.json')), true);

    const second = await readCachedStorageUsageSnapshot(stateBucket, 'k1', async () => {
      throw new Error('must not reload on cache hit');
    });
    assert.equal(second.hit, true);

    invalidateStorageUsageCache(stateBucket);
    let reloaded = false;
    const third = await readCachedStorageUsageSnapshot(stateBucket, 'k1', async () => {
      reloaded = true;
      return snap;
    });
    assert.equal(third.hit, false);
    assert.equal(reloaded, true);

    // SSR test of StorageUsagePanel across all 4 locales and all 3 tabs (including open & uncertain_reconcile states, G176-R1-20)
    const snapWithStates = structuredClone(snap);
    const demoClone = snapWithStates.projects.find((p) => p.projectKey === 'DemoApp')!;
    demoClone.managedCache.items.push({
      ...demoClone.managedCache.items[0],
      allocationId: 'alloc-uncertain-ssr',
      state: 'uncertain_reconcile',
      eligibleForQuarantine: false,
      quarantineBlockedReason: 'state_uncertain_reconcile',
    });
    for (const locale of SUPPORTED_LOCALES) {
      const catalog = ALL_CORE[locale];
      for (const tab of ['projects', 'outside', 'quarantine'] as const) {
        const html = renderToStaticMarkup(
          React.createElement(
            I18nProvider,
            {initial: {choice: locale, locale, catalog, pseudo: false, loadWarning: null}},
            React.createElement(StorageUsagePanel, {
              api: async () => snapWithStates,
              post: async () => ({}),
              onClose: () => {},
              onOpenChat: () => {},
              initialSnapshot: snapWithStates,
              initialTab: tab,
            }),
          ),
        );
        const escapedTitle = String(catalog['storageUsage.title']).replaceAll('&', '&amp;');
        assert.ok(html.includes(escapedTitle), `${locale}/${tab} missing localized title`);
        if (tab === 'projects') {
          assert.ok(html.includes(String(catalog['storageUsage.stateOpen'])), `${locale} missing open state label`);
          assert.ok(html.includes(String(catalog['storageUsage.stateUncertain'])), `${locale} missing uncertain state label`);
        }
        assert.doesNotMatch(html, /\{[a-zA-Z0-9_]+\}/, `${locale}/${tab} contains unresolved placeholder`);
        if (locale === 'ar') {
          assert.doesNotMatch(html, /[\u0660-\u0669]/, `ar/${tab} must use Western digits 0-9`);
        }
      }
    }
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('HTTP routes (/api/storage/usage and /api/storage/quarantine/*) handle usage, Stop barrier, apply, restore, and purge', async () => {
  const fx = makeFixture();
  // Use portable mode for route integration so hostName matches os.hostname() automatically
  fx.cfg.storagePolicyMode = 'portable';
  fx.cfg.storagePathsFile = undefined;
  fx.cfg.storagePolicyFile = undefined;
  fx.cfg.storagePolicySha256 = undefined;
  try {
    const now = Date.now();
    const tenDaysMs = 10 * 86_400_000;
    const oldIso = new Date(now - tenDaysMs).toISOString();

    const alloc = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec);
    assert.equal(alloc.ok, true);
    if (!alloc.ok) throw new Error('expected ok');
    fs.writeFileSync(path.join(alloc.allocation.runTempDir, 'http-test.txt'), 'route-payload-ok', 'utf8');
    closeLaneRunTemp(fx.cfg, alloc.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, alloc.allocation.allocationId, oldIso);
    backdateSubtree(alloc.allocation.runTempDir, tenDaysMs, now);

    const mockState = {shuttingDown: false, handoverFrozen: false};
    const mockMail = {stopped: false, activeWorks: () => []};
    const mockCtx: any = {
      cfg: fx.cfg,
      state: mockState,
      workspaceMail: mockMail,
      store: {conversations: () => []},
      lanes: {agentEntries: () => [], isRuntimeBusy: () => false},
      projectCatalog: {value: {projects: [{id: DEMO_PROJ_ID, name: 'DemoApp', entry: path.join(fx.demoProjectVault, 'Handoff.md')}]}},
      body: async (req: any) => req._body ?? {},
    };

    const callRoute = async (method: string, urlStr: string, reqBody?: any) => {
      let status = 0;
      const headers: Record<string, string> = {};
      let payload = '';
      const req: any = {method, url: urlStr, _body: reqBody};
      const res: any = {
        setHeader: (k: string, v: string) => {
          headers[k.toLowerCase()] = String(v);
        },
        writeHead: (code: number, h?: Record<string, string>) => {
          status = code;
          if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
        },
        end: (chunk?: string) => {
          if (chunk) payload += chunk;
        },
      };
      const url = new URL(urlStr, 'http://127.0.0.1:47831');
      const handled = await handleManagerWorkspaceRoute(req, res, url, url.pathname.split('/').filter(Boolean), mockCtx);
      assert.equal(handled, true);
      return {status, headers, json: JSON.parse(payload)};
    };

    // GET /api/storage/usage (miss then hit)
    const u1 = await callRoute('GET', '/api/storage/usage');
    assert.equal(u1.status, 200);
    assert.equal(u1.headers['x-storage-usage-cache'], 'miss');
    assert.equal(u1.json.storageOk, true);

    const u2 = await callRoute('GET', '/api/storage/usage');
    assert.equal(u2.headers['x-storage-usage-cache'], 'hit');

    // POST /api/storage/quarantine/plan
    const p1 = await callRoute('POST', '/api/storage/quarantine/plan', {projectKey: 'DemoApp'});
    assert.equal(p1.status, 200);
    assert.equal(p1.json.eligibleCount, 1);

    // Global Stop blocks apply with 409 STOPPED
    mockMail.stopped = true;
    await assert.rejects(
      () => callRoute('POST', '/api/storage/quarantine/apply', {projectKey: 'DemoApp'}),
      (err: any) => err?.status === 409 && err?.code === 'STOPPED',
    );
    mockMail.stopped = false;

    // POST /api/storage/quarantine/apply
    const a1 = await callRoute('POST', '/api/storage/quarantine/apply', {projectKey: 'DemoApp'});
    assert.equal(a1.status, 200);
    assert.equal(a1.json.quarantined.length, 1);
    const qId = a1.json.quarantined[0].quarantineId;

    // POST /api/storage/quarantine/restore
    const r1 = await callRoute('POST', '/api/storage/quarantine/restore', {quarantineId: qId});
    assert.equal(r1.status, 200);
    assert.equal(r1.json.ok, true);
    assert.equal(fs.existsSync(path.join(alloc.allocation.runTempDir, 'http-test.txt')), true);

    // Re-apply and test early purge confirmation
    backdateSubtree(alloc.allocation.runTempDir, tenDaysMs, now);
    const a2 = await callRoute('POST', '/api/storage/quarantine/apply', {projectKey: 'DemoApp'});
    const qId2 = a2.json.quarantined[0].quarantineId;
    const pg1 = await callRoute('POST', '/api/storage/quarantine/purge', {quarantineIds: [qId2]});
    assert.equal(pg1.json.purged.length, 0);
    assert.equal(pg1.json.skipped.length, 1);
    const pg2 = await callRoute('POST', '/api/storage/quarantine/purge', {
      quarantineIds: [qId2],
      confirmEarlyPurge: true,
    });
    assert.equal(pg2.json.purged.length, 1);
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('CLI scripts/managed-cache-quarantine.ts reads SQLite barriers read-only and quarantines only safe closed Cache', () => {
  const fx = makeFixture();
  // Use portable config so CLI works on any hostname
  const portableCfg = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
  portableCfg.storagePolicyMode = 'portable';
  delete portableCfg.storagePathsFile;
  delete portableCfg.storagePolicyFile;
  delete portableCfg.storagePolicySha256;
  fs.writeFileSync(fx.configPath, JSON.stringify(portableCfg, null, 2) + '\n', 'utf8');
  fx.cfg.storagePolicyMode = 'portable';
  fx.cfg.storagePathsFile = undefined;
  fx.cfg.storagePolicyFile = undefined;
  fx.cfg.storagePolicySha256 = undefined;

  try {
    const now = Date.now();
    const tenDaysMs = 10 * 86_400_000;
    const oldIso = new Date(now - tenDaysMs).toISOString();

    // Create real workspace.sqlite with 1 running conversation barrier
    const db = new DatabaseSync(fx.cfg.databasePath!);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE workspace_work (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO conversations(id, data) VALUES (?, ?)').run(
      'conv-busy-cli',
      JSON.stringify({id: 'conv-busy-cli', status: 'running'}),
    );
    db.prepare('INSERT INTO workspace_work(id, status) VALUES (?, ?)').run('work-active-cli', 'running');
    db.close();

    // Allocation 1: belongs to busy conversation -> must be blocked by DB barrier!
    const allocBusy = allocateLaneRunTemp(fx.cfg, {...fx.conv, id: 'conv-busy-cli'}, fx.spec);
    assert.equal(allocBusy.ok, true);
    if (!allocBusy.ok) throw new Error('expected ok');
    closeLaneRunTemp(fx.cfg, allocBusy.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocBusy.allocation.allocationId, oldIso);
    backdateSubtree(allocBusy.allocation.runTempDir, tenDaysMs, now);

    // Allocation 2: belongs to idle conversation -> eligible!
    const allocIdle = allocateLaneRunTemp(fx.cfg, {...fx.conv, id: 'conv-idle-cli'}, fx.spec);
    assert.equal(allocIdle.ok, true);
    if (!allocIdle.ok) throw new Error('expected ok');
    fs.writeFileSync(path.join(allocIdle.allocation.runTempDir, 'cli.tmp'), 'safe-to-quarantine', 'utf8');
    closeLaneRunTemp(fx.cfg, allocIdle.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocIdle.allocation.allocationId, oldIso);
    backdateSubtree(allocIdle.allocation.runTempDir, tenDaysMs, now);

    const runCli = (action: string) => {
      const out = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          path.resolve('scripts/managed-cache-quarantine.ts'),
          '--config',
          fx.configPath,
          '--action',
          action,
          '--json',
        ],
        {
          env: {...process.env, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1'},
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60_000,
        },
      );
      return JSON.parse(out.trim().split(/\r?\n/).pop()!);
    };

    const planned = runCli('plan');
    assert.equal(planned.ok, true);
    assert.equal(planned.dbQuickCheck, 'ok');
    assert.equal(planned.activeWorkBarrierCount, 1);
    assert.equal(planned.activeConversationBarrierCount, 1);
    assert.equal(planned.plan.eligibleCount, 1);

    const applied = runCli('all');
    assert.equal(applied.ok, true);
    assert.equal(applied.apply.quarantined.length, 1);
    assert.equal(applied.apply.quarantined[0].allocationId, allocIdle.allocation.allocationId);
    assert.equal(fs.existsSync(allocBusy.allocation.runTempDir), true, 'busy conversation cache must stay protected');
    assert.equal(fs.existsSync(allocIdle.allocation.runTempDir), false, 'idle old cache must be moved to quarantine');
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test(
  'Prune-WorkspaceArtifacts.ps1 -ApplyManagedCleanup invokes managed-cache-quarantine CLI cleanly (DryRun plan and -Apply quarantine)',
  {skip: process.platform !== 'win32'},
  () => {
    const fx = makeFixture();
    const portableCfg = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
    portableCfg.storagePolicyMode = 'portable';
    delete portableCfg.storagePathsFile;
    delete portableCfg.storagePolicyFile;
    delete portableCfg.storagePolicySha256;
    portableCfg.python =
      process.env.AW_TEST_PYTHON && fs.existsSync(process.env.AW_TEST_PYTHON)
        ? process.env.AW_TEST_PYTHON
        : fs.existsSync('C:\\Program Files\\Python314\\python.exe')
          ? 'C:\\Program Files\\Python314\\python.exe'
          : 'python';
    fs.mkdirSync(portableCfg.assets, {recursive: true});
    fs.mkdirSync(portableCfg.userRoot, {recursive: true});
    fs.writeFileSync(fx.configPath, JSON.stringify(portableCfg, null, 2) + '\n', 'utf8');

    fx.cfg.storagePolicyMode = 'portable';
    fx.cfg.storagePathsFile = undefined;
    fx.cfg.storagePolicyFile = undefined;
    fx.cfg.storagePolicySha256 = undefined;

    try {
      const now = Date.now();
      const tenDaysMs = 10 * 86_400_000;
      const oldIso = new Date(now - tenDaysMs).toISOString();

      // Create real Cohavero SQLite schema via Store + WorkspaceMail so Prune fail-closed scan passes
      const store = new Store(fx.cfg.databasePath!);
      new WorkspaceMail(store);
      store.close();

      // Create eligible old closed cache + closed Work (must stay untouched!)
      const allocCache = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec);
      assert.equal(allocCache.ok, true);
      if (!allocCache.ok) throw new Error('expected ok');
      fs.writeFileSync(path.join(allocCache.allocation.runTempDir, 'prune.tmp'), 'prune-cache-data', 'utf8');
      closeLaneRunTemp(fx.cfg, allocCache.allocation, 'closed');
      setAllocationClosedAt(fx.cfg, allocCache.allocation.allocationId, oldIso);
      backdateSubtree(allocCache.allocation.runTempDir, tenDaysMs, now);

      const workAlloc = allocateTaskWorkDir(fx.cfg, fx.conv, {topic: 'KeepPruneWork'}, fx.spec);
      fs.writeFileSync(path.join(workAlloc.workDir, 'keep.md'), '# Never touch Work', 'utf8');
      finalizeTaskWorkDir(fx.cfg, DEMO_PROJ_ID, workAlloc.taskKey, fx.spec);
      setAllocationClosedAt(fx.cfg, workAlloc.allocationId, oldIso);
      backdateSubtree(workAlloc.workDir, tenDaysMs, now);

      const runPrune = (extraArgs: string[]) => {
        const out = execFileSync(
          'pwsh',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            path.resolve('scripts/Prune-WorkspaceArtifacts.ps1'),
            '-Config',
            fx.configPath,
            '-KeepWorkDays',
            '7',
            '-SkipTasks',
            '-SkipBackupRetention',
            '-SkipCodexHygiene',
            '-ApplyManagedCleanup',
            ...extraArgs,
          ],
          {
            env: {...process.env, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1'},
            encoding: 'utf8',
            windowsHide: true,
            timeout: 90_000,
          },
        );
        return JSON.parse(out.trim());
      };

      // DryRun: plans quarantine without moving files
      const dry = runPrune([]);
      assert.equal(dry.Mode, 'DryRun');
      assert.equal(dry.ApplyManagedCleanup, true);
      assert.deepEqual(dry.Errors, []);
      assert.equal(dry.ManagedCleanup.ok, true);
      assert.equal(dry.ManagedCleanup.action, 'plan');
      assert.equal(dry.ManagedCleanup.plan.eligibleCount, 1);
      assert.equal(fs.existsSync(allocCache.allocation.runTempDir), true);

      // -Apply: moves eligible closed cache to quarantine, preserves Work
      const applied = runPrune(['-Apply']);
      assert.equal(applied.Mode, 'Applied');
      assert.deepEqual(applied.Errors, []);
      assert.equal(applied.ManagedCleanup.ok, true);
      assert.equal(applied.ManagedCleanup.action, 'all');
      assert.equal(applied.ManagedCleanup.apply.quarantined.length, 1);
      assert.equal(fs.existsSync(allocCache.allocation.runTempDir), false);
      assert.equal(fs.existsSync(path.join(workAlloc.workDir, 'keep.md')), true, 'Work must NEVER be touched by -ApplyManagedCleanup');
    } finally {
      fs.rmSync(fx.root, {recursive: true, force: true});
    }
  },
);

test('G176-R1-01 & G176-R1-09 & G176-R1-10: Rollback never deletes unrecovered payload, full content SHA-256 catches unsampled 1-byte flip, and localized project names round-trip', async () => {
  const fx = makeFixture();
  try {
    const now = Date.now();
    const tenDaysMs = 10 * 86_400_000;
    const oldIso = new Date(now - tenDaysMs).toISOString();

    // 1. G176-R1-01: Rollback fault injection with occupied original path preserves payload and allows restore
    const allocRb = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocRb.ok, true);
    if (!allocRb.ok) throw new Error('expected ok');
    const preciousFile = path.join(allocRb.allocation.runTempDir, 'precious.dat');
    fs.writeFileSync(preciousFile, 'must-never-be-lost-on-rollback', 'utf8');
    const preciousSha = sha256File(preciousFile);
    closeLaneRunTemp(fx.cfg, allocRb.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocRb.allocation.allocationId, oldIso);
    backdateSubtree(allocRb.allocation.runTempDir, tenDaysMs, now);

    const failedRes = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      allocationIds: [allocRb.allocation.allocationId],
      _testHooks: {
        afterRenameBeforePersist: () => {
          throw new Error('simulated_disk_full_after_rename');
        },
        beforeReverseRename: () => {
          // Occupy original path so reverse rename fails!
          fs.mkdirSync(allocRb.allocation.runTempDir, {recursive: true});
          fs.writeFileSync(path.join(allocRb.allocation.runTempDir, 'occupier.txt'), 'blocking', 'utf8');
        },
      },
    });
    assert.equal(failedRes.errors.length, 1);
    assert.match(failedRes.errors[0].error, /rollback_preserved_in_quarantine/);
    const listedAfterRb = listQuarantinedItems(fx.cfg, {now, hostNameOverride: HOST_NAME, allowCustomRoots: true});
    assert.equal(listedAfterRb.itemCount, 1, 'unrecovered payload MUST remain indexed in quarantine');
    assert.equal(listedAfterRb.items[0].payloadExists, true, 'payload MUST NEVER be deleted when rollback fails');
    const savedRecovery = path.join(path.dirname(listedAfterRb.items[0].quarantinedPath), 'rollback-recovery.json');
    assert.equal(fs.existsSync(savedRecovery), true);

    // Clear occupying dir and prove full SHA-256 restore recovers exact original payload!
    fs.rmSync(allocRb.allocation.runTempDir, {recursive: true, force: true});
    const recovered = await restoreQuarantinedItem(fx.cfg, listedAfterRb.items[0].quarantineId, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(recovered.ok, true);
    assert.equal(sha256File(preciousFile), preciousSha);

    // 2. G176-R1-09: Full content SHA-256 catches same-size 1-byte flip even past the old 64-file sampling cap
    const allocMany = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.equal(allocMany.ok, true);
    if (!allocMany.ok) throw new Error('expected ok');
    for (let i = 0; i < 85; i++) {
      const name = `f-${String(i).padStart(3, '0')}.txt`;
      fs.writeFileSync(path.join(allocMany.allocation.runTempDir, name), `payload-fixed-len-${String(i).padStart(3, '0')}`, 'utf8');
    }
    closeLaneRunTemp(fx.cfg, allocMany.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocMany.allocation.allocationId, oldIso);
    backdateSubtree(allocMany.allocation.runTempDir, tenDaysMs, now);

    const manyQ = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      allocationIds: [allocMany.allocation.allocationId],
    });
    assert.equal(manyQ.quarantined.length, 1);
    assert.equal(manyQ.quarantined[0].verificationMode, 'full_content_sha256');
    const target80 = path.join(manyQ.quarantined[0].quarantinedPath, 'f-080.txt');
    const orig80 = fs.readFileSync(target80, 'utf8');
    const flipped80 = 'X' + orig80.slice(1); // exact same byte length!
    assert.equal(Buffer.byteLength(flipped80), Buffer.byteLength(orig80));
    fs.writeFileSync(target80, flipped80, 'utf8');
    await assert.rejects(
      () => restoreQuarantinedItem(fx.cfg, manyQ.quarantined[0].quarantineId, {now, hostNameOverride: HOST_NAME, allowCustomRoots: true}),
      (err: any) => err?.code === 'QUARANTINE_SHA_MISMATCH',
    );
    fs.writeFileSync(target80, orig80, 'utf8');
    const restoredMany = await restoreQuarantinedItem(fx.cfg, manyQ.quarantined[0].quarantineId, {
      now,
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
    });
    assert.ok(restoredMany.verifiedFileHashes >= 85);

    // 3. G176-R1-10: Localized Unicode (Arabic, Chinese) and space-containing project keys round-trip via opaque ASCII quarantineId
    fx.cfg.storagePolicyMode = 'portable';
    fx.cfg.storagePathsFile = undefined;
    fx.cfg.storagePolicyFile = undefined;
    fx.cfg.storagePolicySha256 = undefined;
    const unicodeProjects = [
      {id: '22222222-2222-4333-8444-555555555501', name: 'My Demo Space'},
      {id: '22222222-2222-4333-8444-555555555502', name: '\u0645\u0634\u0631\u0648\u0639'},
      {id: '22222222-2222-4333-8444-555555555503', name: '\u9879\u76ee\u6d4b\u8bd5'},
    ];
    for (const up of unicodeProjects) {
      const pDir = path.join(fx.projectsRoot, up.name);
      fs.mkdirSync(path.join(pDir, '.cohavero'), {recursive: true});
      fs.mkdirSync(path.join(pDir, 'Entities'), {recursive: true});
      fs.writeFileSync(
        path.join(pDir, '.cohavero', 'project.json'),
        JSON.stringify({schemaVersion: 1, projectId: up.id, name: up.name, description: 'u', revision: 1}),
        'utf8',
      );
      const ch = path.join(pDir, 'Entities', 'WorkerU.md');
      fs.writeFileSync(ch, `---\nentity_id: ${up.id}\n---\n`, 'utf8');
      const allocU = allocateLaneRunTemp(
        fx.cfg,
        {id: `conv-${up.id}`, project: up.id, entity: 'WorkerU', entityId: up.id, cwd: fx.conv.cwd},
        {id: up.id, project: up.id, entity: 'WorkerU', charter: ch},
      );
      assert.equal(allocU.ok, true);
      if (!allocU.ok) throw new Error('expected ok');
      fs.writeFileSync(path.join(allocU.allocation.runTempDir, 'u.txt'), up.name, 'utf8');
      closeLaneRunTemp(fx.cfg, allocU.allocation, 'closed');
      setAllocationClosedAt(fx.cfg, allocU.allocation.allocationId, oldIso);
      backdateSubtree(allocU.allocation.runTempDir, tenDaysMs, now);
      const qU = await executeManagedCacheQuarantine(fx.cfg, {now, allocationIds: [allocU.allocation.allocationId]});
      assert.equal(qU.quarantined.length, 1);
      assert.match(qU.quarantined[0].quarantineId, /^q-\d{8}-[0-9a-f]{12}$/);
      const rU = await restoreQuarantinedItem(fx.cfg, qU.quarantined[0].quarantineId, {now});
      assert.equal(rU.ok, true);
      assert.equal(fs.readFileSync(path.join(allocU.allocation.runTempDir, 'u.txt'), 'utf8'), up.name);
    }
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G176-R1-02, 03, 04, 06, 07, 11, 12, 13, 18, 21, 22: Project-scoped purge, manifest/durable parity, early-purge guard, live barrier recheck, policy bounds, deep scan cache update, generation fence, low-space inspect', async () => {
  const fx = makeFixture();
  try {
    const now = Date.now();
    const tenDaysMs = 10 * 86_400_000;
    const oldIso = new Date(now - tenDaysMs).toISOString();

    // Add second project BetaProj for scoped purge & cross-project isolation tests
    const betaId = '33333333-2222-4333-8444-555555555501';
    const betaDir = path.join(fx.projectsRoot, 'BetaProj');
    fs.mkdirSync(path.join(betaDir, '.cohavero'), {recursive: true});
    fs.mkdirSync(path.join(betaDir, 'Entities'), {recursive: true});
    fs.writeFileSync(
      path.join(betaDir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId: betaId, name: 'BetaProj', description: 'Beta', revision: 1}),
      'utf8',
    );
    const betaCharter = path.join(betaDir, 'Entities', 'WorkerB.md');
    fs.writeFileSync(betaCharter, `---\nentity_id: ${betaId}\n---\n`, 'utf8');

    // G176-R1-12: Policy bounds cannot be weakened (policy minAge=7, ttl=14, maxBytes=5GiB)
    const loadedStrict = loadValidatedStoragePaths(fx.cfg, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      minFreeBytes: 0,
    });
    assert.equal(loadedStrict.ok, true);
    if (!loadedStrict.ok) throw new Error('expected ok');
    const weakened = resolveEffectiveQuarantinePolicy(loadedStrict.paths, {
      minClosedAgeDays: 1,
      quarantineTtlDays: 2,
      maxQuarantineBytes: 999 * 1024 * 1024 * 1024,
    });
    assert.equal(weakened.minClosedAgeDays, 7, 'cannot weaken minClosedAgeDays below trusted policy');
    assert.equal(weakened.quarantineTtlDays, 14, 'cannot shorten quarantineTtlDays below trusted policy');
    assert.equal(weakened.maxQuarantineBytes, 5 * 1024 * 1024 * 1024, 'cannot exceed trusted policy maxQuarantineBytes');
    const stricter = resolveEffectiveQuarantinePolicy(loadedStrict.paths, {
      minClosedAgeDays: 14,
      quarantineTtlDays: 30,
      maxQuarantineBytes: 1024 * 1024,
    });
    assert.equal(stricter.minClosedAgeDays, 14);
    assert.equal(stricter.quarantineTtlDays, 30);
    assert.equal(stricter.maxQuarantineBytes, 1024 * 1024);

    // G176-R1-11: 1-segment lane container MUST be rejected by isStrictManagedCacheLeaf
    assert.equal(
      isStrictManagedCacheLeaf(
        fx.cacheRoot,
        'DemoApp',
        'WorkerA',
        'cache_run_temp',
        path.join(fx.cacheRoot, 'DemoApp', '_runs', 'WorkerA'),
      ),
      false,
      '1-segment lane container must never be accepted as leaf',
    );
    assert.equal(
      isStrictManagedCacheLeaf(
        fx.cacheRoot,
        'DemoApp',
        'WorkerA',
        'cache_run_temp',
        path.join(fx.cacheRoot, 'DemoApp', '_runs', 'OtherLane', 'run1'),
      ),
      false,
      'mismatched lane segment must be rejected',
    );

    // G176-R1-22: minFreeBytes=0 bypasses low-space refusal while absurd minFreeBytes fails
    const lowSpaceBlocked = loadValidatedStoragePaths(fx.cfg, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      minFreeBytes: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(lowSpaceBlocked.ok, false);
    const lowSpaceInspect = loadValidatedStoragePaths(fx.cfg, {
      hostNameOverride: HOST_NAME,
      allowCustomRoots: true,
      minFreeBytes: 0,
    });
    assert.equal(lowSpaceInspect.ok, true);

    // Switch to portable mode for multi-project quarantine, purge, route, and cache tests
    fx.cfg.storagePolicyMode = 'portable';
    fx.cfg.storagePathsFile = undefined;
    fx.cfg.storagePolicyFile = undefined;
    fx.cfg.storagePolicySha256 = undefined;

    const allocDemo = allocateLaneRunTemp(fx.cfg, fx.conv, fx.spec);
    const allocBeta = allocateLaneRunTemp(
      fx.cfg,
      {id: 'conv-beta', project: betaId, entity: 'WorkerB', entityId: betaId, cwd: fx.conv.cwd},
      {id: betaId, project: betaId, entity: 'WorkerB', charter: betaCharter},
    );
    assert.equal(allocDemo.ok, true);
    assert.equal(allocBeta.ok, true);
    if (!allocDemo.ok || !allocBeta.ok) throw new Error('expected ok');
    fs.writeFileSync(path.join(allocDemo.allocation.runTempDir, 'd.txt'), 'demo-1', 'utf8');
    fs.writeFileSync(path.join(allocBeta.allocation.runTempDir, 'b.txt'), 'beta-1', 'utf8');
    closeLaneRunTemp(fx.cfg, allocDemo.allocation, 'closed');
    closeLaneRunTemp(fx.cfg, allocBeta.allocation, 'closed');
    setAllocationClosedAt(fx.cfg, allocDemo.allocation.allocationId, oldIso);
    setAllocationClosedAt(fx.cfg, allocBeta.allocation.allocationId, oldIso);
    backdateSubtree(allocDemo.allocation.runTempDir, tenDaysMs, now);
    backdateSubtree(allocBeta.allocation.runTempDir, tenDaysMs, now);

    // G176-R1-13: Nested file edit + deep scan refreshes stale size cache for subsequent normal refresh
    const nestedDir = path.join(allocDemo.allocation.runTempDir, 'nested');
    fs.mkdirSync(nestedDir, {recursive: true});
    const nestedFile = path.join(nestedDir, 'grow.txt');
    fs.writeFileSync(nestedFile, '1234', 'utf8');
    backdateSubtree(allocDemo.allocation.runTempDir, tenDaysMs, now);
    const rootStatBefore = fs.statSync(allocDemo.allocation.runTempDir);

    const snap1 = await collectStorageUsageSnapshot(fx.cfg, {now, includeVaultScan: true});
    const demoItem1 = snap1.projects
      .find((p) => p.projectKey === 'DemoApp')
      ?.managedCache.items.find((i) => i.allocationId === allocDemo.allocation.allocationId);
    assert.ok(demoItem1);
    const bytesBefore = demoItem1.bytes;

    // Grow nested file and keep root dir mtime identical
    fs.writeFileSync(nestedFile, 'X'.repeat(8192), 'utf8');
    fs.utimesSync(nestedFile, new Date(now - tenDaysMs), new Date(now - tenDaysMs));
    fs.utimesSync(allocDemo.allocation.runTempDir, rootStatBefore.atime, rootStatBefore.mtime);

    const snapDeep = await collectStorageUsageSnapshot(fx.cfg, {now, forceDeepRescan: true, includeVaultScan: false});
    const demoItemDeep = snapDeep.projects
      .find((p) => p.projectKey === 'DemoApp')
      ?.managedCache.items.find((i) => i.allocationId === allocDemo.allocation.allocationId);
    assert.ok(demoItemDeep && demoItemDeep.bytes >= bytesBefore + 8000);

    // Next ordinary (cached) scan MUST retain the fresh deep-scanned size (not revert to stale cache!)
    const snapAfter = await collectStorageUsageSnapshot(fx.cfg, {now, includeVaultScan: false});
    const demoItemAfter = snapAfter.projects
      .find((p) => p.projectKey === 'DemoApp')
      ?.managedCache.items.find((i) => i.allocationId === allocDemo.allocation.allocationId);
    assert.equal(demoItemAfter?.bytes, demoItemDeep.bytes);

    // G176-R1-17 portable: Vault bytes & warnings attributed in portable mode!
    fs.writeFileSync(path.join(fx.demoProjectVault, 'portable-bad.bin'), Buffer.alloc(4096, 0x22));
    const snapPortableVault = await collectStorageUsageSnapshot(fx.cfg, {now, includeVaultScan: true});
    const demoPortVault = snapPortableVault.projects.find((p) => p.projectKey === 'DemoApp');
    assert.ok(demoPortVault && demoPortVault.vaultBytes >= 4096 && demoPortVault.vault.warningsCount >= 1);

    // G176-R1-06: Activity starting DURING hashing blocks rename via refreshBarriers!
    let becameActive = false;
    const blockedMidHash = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      allocationIds: [allocDemo.allocation.allocationId],
      barriers: {
        activeConversationIds: new Set<string>(),
        refreshBarriers: () => ({
          activeConversationIds: becameActive ? new Set([fx.conv.id]) : new Set<string>(),
        }),
      },
      _testHooks: {
        afterHashingBeforeRecheck: () => {
          becameActive = true;
        },
      },
    });
    assert.equal(blockedMidHash.quarantined.length, 0);
    assert.ok(blockedMidHash.skipped.some((s) => s.reason === 'active_conversation'));
    assert.equal(fs.existsSync(allocDemo.allocation.runTempDir), true);

    // Quarantine both DemoApp and BetaProj
    const qBoth = await executeManagedCacheQuarantine(fx.cfg, {
      now,
      allocationIds: [allocDemo.allocation.allocationId, allocBeta.allocation.allocationId],
    });
    assert.equal(qBoth.quarantined.length, 2);

    // G176-R1-04: Early purge without explicit quarantineIds MUST be rejected fail-closed!
    await assert.rejects(
      () => purgeExpiredQuarantine(fx.cfg, {now, expiredOnly: false}),
      (err: any) => err?.status === 400 && err?.code === 'EARLY_PURGE_SELECTION_REQUIRED',
    );
    await assert.rejects(
      () => purgeExpiredQuarantine(fx.cfg, {now, expiredOnly: false, quarantineIds: []}),
      (err: any) => err?.status === 400 && err?.code === 'EARLY_PURGE_SELECTION_REQUIRED',
    );

    // G176-R1-02: Project-scoped expired purge deletes ONLY DemoApp and preserves BetaProj!
    const afterExpiry = now + 20 * 86_400_000;
    const scopedPurge = await purgeExpiredQuarantine(fx.cfg, {
      now: afterExpiry,
      projectKey: 'DemoApp',
      expiredOnly: true,
    });
    assert.equal(scopedPurge.purged.length, 1);
    assert.equal(scopedPurge.purged[0].projectKey, 'DemoApp');
    const remainingQ = listQuarantinedItems(fx.cfg, {now: afterExpiry});
    assert.equal(remainingQ.itemCount, 1);
    assert.equal(remainingQ.items[0].projectKey, 'BetaProj');

    // G176-R1-03: Purge refuses when durable allocation state mismatches and never reports bytes freed!
    const betaQ = remainingQ.items[0];
    mutateDurableStorageIndex(fx.cfg, (idx) => {
      idx.allocations[betaQ.allocationId].state = 'closed';
    });
    const badPurge = await purgeExpiredQuarantine(fx.cfg, {now: afterExpiry, expiredOnly: true});
    assert.equal(badPurge.purged.length, 0);
    assert.equal(badPurge.freedBytes, 0);
    assert.ok(badPurge.errors.some((e) => e.error === 'quarantine_durable_allocation_mismatch'));
    assert.equal(fs.existsSync(betaQ.quarantinedPath), true, 'mismatched entry must NOT be deleted');

    // G176-R1-21: Generation fence prevents stale in-flight usage loader from overwriting invalidated cache
    const bucket = {};
    let resolveSlow!: (v: any) => void;
    const slowPromise = readCachedStorageUsageSnapshot(bucket, 'k', () => new Promise((r) => { resolveSlow = r; }));
    invalidateStorageUsageCache(bucket);
    resolveSlow({version: 1, stale: true} as any);
    await slowPromise;
    let freshCalled = false;
    const freshRes = await readCachedStorageUsageSnapshot(bucket, 'k', async () => {
      freshCalled = true;
      return {version: 1, stale: false} as any;
    });
    assert.equal(freshCalled, true, 'invalidated in-flight load must not poison cache');
    assert.equal(freshRes.hit, false);
    assert.equal((freshRes.snapshot as any).stale, false);

    // G176-R1-04 & G176-R1-06 & G176-R1-07 route checks: fail-closed barriers, restore Stop block, early-purge guard
    const mockState = {shuttingDown: false, handoverFrozen: false, activeStorageOps: 0};
    const mockMail: any = {stopped: false, activeWorks: () => []};
    let throwStore = false;
    const mockCtx: any = {
      cfg: fx.cfg,
      state: mockState,
      workspaceMail: mockMail,
      store: {
        conversations: () => {
          if (throwStore) throw new Error('sqlite_busy_simulated');
          return [];
        },
      },
      lanes: {agentEntries: () => [], isRuntimeBusy: () => false},
      projectCatalog: {value: {projects: []}},
      body: async (req: any) => req._body ?? {},
    };
    const callRoute = async (method: string, urlStr: string, reqBody?: any) => {
      let status = 0;
      let payload = '';
      const req: any = {method, url: urlStr, _body: reqBody};
      const res: any = {
        setHeader: () => {},
        writeHead: (code: number) => { status = code; },
        end: (chunk?: string) => { if (chunk) payload += chunk; },
      };
      const url = new URL(urlStr, 'http://127.0.0.1:47831');
      await handleManagerWorkspaceRoute(req, res, url, url.pathname.split('/').filter(Boolean), mockCtx);
      return {status, json: JSON.parse(payload)};
    };

    throwStore = true;
    await assert.rejects(
      () => callRoute('POST', '/api/storage/quarantine/apply', {}),
      (err: any) => err?.status === 503 && err?.code === 'BARRIERS_UNAVAILABLE',
    );
    throwStore = false;

    mockMail.stopped = true;
    await assert.rejects(
      () => callRoute('POST', '/api/storage/quarantine/restore', {quarantineId: betaQ.quarantineId}),
      (err: any) => err?.status === 409 && err?.code === 'STOPPED',
    );
    mockMail.stopped = false;

    await assert.rejects(
      () => callRoute('POST', '/api/storage/quarantine/purge', {confirmEarlyPurge: true}),
      (err: any) => err?.status === 400 && err?.code === 'EARLY_PURGE_SELECTION_REQUIRED',
    );
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});

test('G176-R1-05 & G176-R1-08: CLI fails closed on missing DB/schema, delegates safely when live manager holds storage lock, and durable index lock serializes concurrent writers', async () => {
  const fx = makeFixture();
  const portableCfg = JSON.parse(fs.readFileSync(fx.configPath, 'utf8'));
  portableCfg.storagePolicyMode = 'portable';
  delete portableCfg.storagePathsFile;
  delete portableCfg.storagePolicyFile;
  delete portableCfg.storagePolicySha256;
  fs.writeFileSync(fx.configPath, JSON.stringify(portableCfg, null, 2) + '\n', 'utf8');
  fx.cfg.storagePolicyMode = 'portable';
  fx.cfg.storagePathsFile = undefined;
  fx.cfg.storagePolicyFile = undefined;
  fx.cfg.storagePolicySha256 = undefined;

  try {
    // 1. Missing workspace.sqlite -> CLI MUST fail closed (exit 1)
    assert.throws(() => {
      execFileSync(
        process.execPath,
        ['--import', 'tsx', path.resolve('scripts/managed-cache-quarantine.ts'), '--config', fx.configPath, '--action', 'apply', '--json'],
        {env: {...process.env, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1'}, encoding: 'utf8', windowsHide: true, timeout: 30_000},
      );
    });

    // 2. DB missing required workspace_work table -> CLI MUST fail closed
    const badDb = new DatabaseSync(fx.cfg.databasePath!);
    badDb.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, data TEXT NOT NULL);');
    badDb.close();
    assert.throws(() => {
      execFileSync(
        process.execPath,
        ['--import', 'tsx', path.resolve('scripts/managed-cache-quarantine.ts'), '--config', fx.configPath, '--action', 'apply', '--json'],
        {env: {...process.env, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1'}, encoding: 'utf8', windowsHide: true, timeout: 30_000},
      );
    });

    // 3. When live manager holds OS storage locks, CLI detects STORE_LOCK_BUSY and delegates over loopback HTTP API!
    const receivedBodies: Array<{path: string; body: any}> = [];
    const fakeManager = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        receivedBodies.push({path: req.url || '', body: raw ? JSON.parse(raw) : {}});
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(JSON.stringify({ok: true, quarantined: [], purged: [], skipped: [], errors: [], stoppedEarly: false, freedBytes: 0}));
      });
    });
    await new Promise<void>((resolve) => fakeManager.listen(0, '127.0.0.1', () => resolve()));
    const addr = fakeManager.address() as {port: number};
    portableCfg.managerPort = addr.port;
    fs.writeFileSync(fx.configPath, JSON.stringify(portableCfg, null, 2) + '\n', 'utf8');

    const execFileAsync = promisify(execFile);
    const heldLocks = await acquireManagerStorageLocks(fx.cfg);
    try {
      const {stdout: out} = await execFileAsync(
        process.execPath,
        [
          '--import',
          'tsx',
          path.resolve('scripts/managed-cache-quarantine.ts'),
          '--config',
          fx.configPath,
          '--action',
          'all',
          '--project',
          'DemoApp',
          '--json',
        ],
        {env: {...process.env, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1'}, encoding: 'utf8', windowsHide: true, timeout: 30_000},
      );
      const parsed = JSON.parse(String(out).trim().split(/\r?\n/).pop()!);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.delegatedToLiveManager, true);
      assert.equal(receivedBodies.length, 2);
      assert.equal(receivedBodies[0].path, '/api/storage/quarantine/apply');
      assert.equal(receivedBodies[0].body.projectKey, 'DemoApp');
      assert.equal(receivedBodies[1].path, '/api/storage/quarantine/purge');
      assert.equal(receivedBodies[1].body.projectKey, 'DemoApp', 'CLI must forward --project to purge');
    } finally {
      await heldLocks.close();
      await new Promise<void>((resolve) => fakeManager.close(() => resolve()));
    }

    // 4. G176-R1-08: Cross-process durable storage-index.json lock serializes concurrent mutations without lost updates
    const helperScript = path.join(fx.root, 'concurrent-writer.ts');
    fs.writeFileSync(
      helperScript,
      `import {mutateDurableStorageIndex} from ${JSON.stringify(path.resolve('src/storage-routing.ts'))};
const cfg = {runtime: ${JSON.stringify(fx.runtimeRoot)}};
for (let i = 0; i < 8; i++) {
  mutateDurableStorageIndex(cfg, (idx) => {
    idx.projectKeyByProjectId['child-' + i] = 'ChildKey' + i;
  });
}
`,
      'utf8',
    );
    const {spawn} = await import('node:child_process');
    const childDone = new Promise<void>((resolve, reject) => {
      const cp = spawn(process.execPath, ['--import', 'tsx', helperScript], {
        env: {...process.env, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1'},
        windowsHide: true,
      });
      cp.on('error', reject);
      cp.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}`))));
    });
    for (let i = 0; i < 8; i++) {
      mutateDurableStorageIndex(fx.cfg, (idx) => {
        idx.projectKeyByProjectId['parent-' + i] = 'ParentKey' + i;
      });
    }
    await childDone;
    const finalIdx = readDurableStorageIndex(fx.cfg);
    for (let i = 0; i < 8; i++) {
      assert.equal(finalIdx.projectKeyByProjectId[`parent-${i}`], `ParentKey${i}`);
      assert.equal(finalIdx.projectKeyByProjectId[`child-${i}`], `ChildKey${i}`);
    }
  } finally {
    fs.rmSync(fx.root, {recursive: true, force: true});
  }
});
