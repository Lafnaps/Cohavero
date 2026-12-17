import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {readConfig} from '../src/config.ts';
import {explicitAdmissionReason, inputDispatchAllowed} from '../src/dispatch-policy.ts';
import {buildManagerHealthPayload} from '../src/same-task-authority.ts';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {WorkspaceConnection} from '../ui/connection.ts';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeTempDir(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || tmpdir();
  mkdirSync(base, {recursive: true});
  return mkdtempSync(join(base, prefix));
}

test('G109 A: Store options without manualMode, admission order, config strip, drift and health compat', () => {
  const dir = makeTempDir('g109-store-config-');
  try {
    // 1. All three Store constructor shapes work without manualMode.
    for (const [label, opts] of [
      ['bare', undefined],
      ['compressed', {eventBodyCompression: true}],
      ['sqlite', {sqliteStorageWrites: true}],
    ] as const) {
      const store = new Store(join(dir, `${label}.sqlite`), opts);
      try {
        const chat = store.create({
          project: 'Demo',
          entity: 'Advisor',
          engine: 'codex',
          profile: 'p1',
          model: 'gpt-5',
          cwd: dir,
        });
        // Non-owner unadmitted input is blocked; direct owner input is admitted.
        const {message: nonOwner} = store.enqueue(chat.id, 'msg-non-owner-1', 'unadmitted work', [], {
          sender: 'colleague',
        });
        assert.equal(inputDispatchAllowed(nonOwner), false);
        assert.equal(store.inputDispatchAllowed(nonOwner), false);
        assert.match(explicitAdmissionReason, /Automatic runs are disabled/);

        // Parent wake and selfContinue require their exact callbacks.
        const {message: wakeMsg} = store.enqueue(chat.id, 'msg-wake-check-1', 'parent wake', []);
        const wakePatched = store.patchMessage(wakeMsg.id, {parentWake: {version: 1} as any});
        assert.equal(store.inputDispatchAllowed(wakePatched), false);
        store.parentWakeAdmission = (m) => m.id === wakePatched.id;
        assert.equal(store.inputDispatchAllowed(wakePatched), true);

        const {message: scMsg} = store.enqueue(chat.id, 'msg-self-cont-1', 'self continue', []);
        const scPatched = store.patchMessage(scMsg.id, {selfContinue: {version: 1, kind: 'handover_resume'} as any});
        assert.equal(store.inputDispatchAllowed(scPatched), false);
        store.selfContinueAdmission = (m) => m.id === scPatched.id;
        assert.equal(store.inputDispatchAllowed(scPatched), true);

        const {message: ownerMsg} = store.enqueue(chat.id, 'msg-owner-dir-1', 'owner direct', []);
        assert.equal(inputDispatchAllowed(ownerMsg), true);
        assert.equal(store.inputDispatchAllowed(ownerMsg), true);
      } finally {
        store.close();
      }
    }

    // 2. readConfig strips manualMode/automaticIntervention/workspaceIdleMinutes while preserving drift & dispatcherEnabled.
    const prevAwConfig = process.env.AW_CONFIG;
    try {
      const unsafeCfgPath = join(dir, 'unsafe-config.json');
      writeFileSync(
        unsafeCfgPath,
        JSON.stringify({
          runtime: join(dir, 'rt'),
          work: join(dir, 'wk'),
          cache: join(dir, 'ca'),
          projects: join(dir, 'pr'),
          kit: join(dir, 'kt'),
          userRoot: join(dir, 'ur'),
          manualMode: false,
          automaticIntervention: true,
          workspaceIdleMinutes: 15,
          dispatcherEnabled: false,
        }),
      );
      process.env.AW_CONFIG = unsafeCfgPath;
      const unsafeCfg = readConfig() as any;
      assert.equal('manualMode' in unsafeCfg, false);
      assert.equal('automaticIntervention' in unsafeCfg, false);
      assert.equal('workspaceIdleMinutes' in unsafeCfg, false);
      assert.equal(unsafeCfg.dispatcherEnabled, false);
      assert.equal('configPolicyDrift' in unsafeCfg, false);

      const storeForHealth = new Store(join(dir, 'health.sqlite'));
      try {
        const unsafeHealth = buildManagerHealthPayload({
          cfg: unsafeCfg,
          store: storeForHealth,
          diagnostics: {},
          localHost: {localHostId: 'local-1', localHostLabel: 'Local'},
          sqliteWrites: true,
          backupScheduler: {busy: false, error: ''},
        });
        assert.equal(unsafeHealth.ok, true);
        assert.equal('manualMode' in unsafeHealth, false);
        assert.equal('configPolicyDrift' in unsafeHealth, false);

        // 3. Clean G110 config AND old config carrying manualMode/automaticIntervention both strip legacy keys and emit clean health.
        for (const [name, extra] of [
          ['clean-g110', {}],
          ['legacy-g108r2', {manualMode: true, automaticIntervention: false}],
        ] as const) {
          const cfgPath = join(dir, `${name}.json`);
          writeFileSync(
            cfgPath,
            JSON.stringify({
              runtime: join(dir, 'rt'),
              work: join(dir, 'wk'),
              cache: join(dir, 'ca'),
              projects: join(dir, 'pr'),
              kit: join(dir, 'kt'),
              userRoot: join(dir, 'ur'),
              ...extra,
            }),
          );
          process.env.AW_CONFIG = cfgPath;
          const parsed = readConfig() as any;
          assert.equal('manualMode' in parsed, false);
          assert.equal('automaticIntervention' in parsed, false);
          assert.equal('configPolicyDrift' in parsed, false);
          const health = buildManagerHealthPayload({
            cfg: parsed,
            store: storeForHealth,
            diagnostics: {},
            localHost: {localHostId: 'local-1', localHostLabel: 'Local'},
            sqliteWrites: true,
            backupScheduler: {busy: false, error: ''},
          });
          assert.equal('manualMode' in health, false);
          assert.equal('configPolicyDrift' in health, false);
        }
      } finally {
        storeForHealth.close();
      }
    } finally {
      if (prevAwConfig === undefined) delete process.env.AW_CONFIG;
      else process.env.AW_CONFIG = prevAwConfig;
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('G109 A: WorkspaceMail installs parentWakeAdmission method', () => {
  const dir = makeTempDir('g109-repair-runfile-');
  try {
    const store = new Store(join(dir, 'mail.sqlite'));
    try {
      const mail = new WorkspaceMail(store);
      assert.equal(typeof mail.attachAutoDispatch, 'function');
      assert.equal(typeof store.parentWakeAdmission, 'function');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('G109 A: WorkspaceConnection handles both G108-r2 health (with manualMode) and clean health (without manualMode)', async () => {
  for (const [label, payload] of [
    ['with-manualMode', {ok: true, manualMode: true, localHostId: 'h1', localHostLabel: 'Host 1'}],
    ['without-manualMode', {ok: true, localHostId: 'h2', localHostLabel: 'Host 2'}],
  ] as const) {
    const conn = new WorkspaceConnection(
      (async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: {'content-type': 'application/json'},
        })) as typeof fetch,
      null,
    );
    await conn.connect();
    const state = conn.snapshot();
    assert.equal(state.phase, 'ready', `failed for ${label}`);
    assert.equal(state.server?.localHostId, payload.localHostId);
    assert.equal(state.server?.localHostLabel, payload.localHostLabel);
    assert.equal('manualMode' in (state.server || {}), false);
    conn.pause();
  }
});

test('G109 B/C: Retired files removed, retained files and protective barriers intact', () => {
  const retiredFiles = [
    'src/active-run-binding.ts',
    'src/run-handoff.ts',
    'src/run-transfer.ts',
    'src/run-roundtrip-reconcile.ts',
    'ui/current-session-browser.ts',
    'ui/run-continuation-state.ts',
    'src/lan/worker-journal.ts',
    'src/lan/registry.ts',
    'src/harness-history/artifact-verification.ts',
    'src/harness-history/delta.ts',
    'src/harness-workflow/migration.ts',
    'src/harness-workflow/operational-delta.ts',
    'src/harness-workflow/project-migration.ts',
    'scripts/stop-run.py',
    'scripts/package_release.py',
    'scripts/verify-lossless-pilot.ps1',
    'scripts/prepare-service-return-v2.py',
    'scripts/observe-service-return-v2.py',
    'scripts/arm-observer-v2.ps1',
    'scripts/Read-WorkspaceDeliveryTransition.ps1',
    'scripts/read_delivery_transition.py',
    'scripts/external_delivery_transition_contract.py',
    'scripts/external_delivery_revision.py',
    'scripts/import-history-catalog.ts',
    'scripts/index-lossless-storage.ts',
    'scripts/migrate-history-content.ts',
    'scripts/migrate-lossless-storage.ts',
    'scripts/pack-lossless-storage.ts',
    'scripts/repair-event-payloads.ts',
    'scripts/safe-storage-gc.ts',
    'src/mailbox.ts',
  ];
  for (const rel of retiredFiles) {
    assert.equal(existsSync(join(repoRoot, rel)), false, `Retired file still exists: ${rel}`);
  }

  const retainedFiles = [
    'src/harness-runtime/project-manifest.ts',
    'src/harness-v2/resolver.ts',
    'scripts/Install-Workspace.ps1',
    'scripts/package_compact_release.mjs',
    'scripts/initialize-starter-database.ts',
  ];
  for (const rel of retainedFiles) {
    assert.equal(existsSync(join(repoRoot, rel)), true, `Retained file missing: ${rel}`);
  }

  // Verify dead symbols removed and live protective barriers preserved.
  const managerSrc = readFileSync(join(repoRoot, 'src/manager.ts'), 'utf8');
  assert.doesNotMatch(managerSrc, /repairRegistrationRunFile/);

  const manualSelfSrc = readFileSync(join(repoRoot, 'src/manual-self-continue.ts'), 'utf8');
  assert.doesNotMatch(manualSelfSrc, /\bprepareManualSelfContinue\b/);

  const supSrc = readFileSync(join(repoRoot, 'scripts/supervision.py'), 'utf8');
  assert.doesNotMatch(supSrc, /def automatic_intervention\b/);

  const configExample = JSON.parse(readFileSync(join(repoRoot, 'config.example.json'), 'utf8'));
  assert.equal('manualMode' in configExample, false);
  assert.equal('automaticIntervention' in configExample, false);
  assert.equal(configExample.dispatcherEnabled, false);
});
