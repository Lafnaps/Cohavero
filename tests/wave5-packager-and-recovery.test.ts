import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
// @ts-expect-error ESM .mjs release packager script has no .d.ts declaration file
import {RELEASE_REGISTRY, buildCompactRelease, classifyTrackedScripts} from '../scripts/package_compact_release.mjs';

const REPO = path.resolve('.');
// Isolated worktrees can link to a shared read-only dependency directory.
const dependencies = fs.realpathSync.native(path.join(REPO, 'node_modules'));

test('Wave 5 explicit release registry classifies 100% of tracked scripts and fails closed on unclassified or missing files', () => {
  const tracked = execFileSync('git', ['-C', REPO, 'ls-files'], {encoding: 'utf8'})
    .trim()
    .split('\n');
  const classified = classifyTrackedScripts(tracked);

  assert.equal(classified.serviceCompiled.length, 3);
  assert.equal(classified.opsCli.length, 0);
  assert.equal(classified.devExcluded.length, 10);
  assert.deepEqual(classified.devExcluded, classified.devExcluded.toSorted());
  assert.ok(classified.devExcluded.includes('scripts/check-public-hygiene.mjs'));
  assert.ok(classified.devExcluded.includes('scripts/playwright-i18n-matrix.mjs'));
  for (const script of [
    'scripts/code-health.mjs',
    'scripts/coverage-diff.mjs',
    'scripts/gen-helpers-index.mjs',
    'scripts/task-context.mjs',
    'scripts/verify-worker.mjs',
  ]) {
    assert.ok(classified.devExcluded.includes(script), script);
  }
  assert.ok(classified.serviceCompiled.includes('scripts/engine-smoke.ts'));
  assert.ok(classified.serviceCompiled.includes('scripts/managed-cache-quarantine.ts'));
  assert.ok(classified.serviceRuntime.includes('scripts/Emergency-Run.ps1'));
  assert.ok(classified.serviceRuntime.includes('scripts/Invoke-ManagerHandover.ps1'));
  assert.ok(classified.serviceRuntime.includes('scripts/init-instance.mjs'));
  assert.ok(classified.serviceRuntime.includes('scripts/run-cohavero.mjs'));
  assert.ok(classified.serviceRuntime.includes('scripts/maintenance_recovery.py'));
  assert.ok(classified.serviceRuntime.includes('scripts/maintenance_recovery_validation.py'));

  // Negative control 1: any unclassified tracked script fails closed.
  assert.throws(
    () => classifyTrackedScripts([...tracked, 'scripts/unclassified-rogue.ts']),
    /Unclassified tracked script.*unclassified-rogue\.ts/,
  );

  // Negative control 2: missing registered script fails closed.
  assert.throws(
    () => classifyTrackedScripts(tracked.filter((f) => f !== 'scripts/maintenance_recovery_validation.py')),
    /Missing registered script.*maintenance_recovery_validation\.py/,
  );
});

test('Wave 5 packager builds 8 service entrypoints without dev scripts or retired ops CLIs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-w5-pkg-'));
  try {
    const mainDir = path.join(root, 'main-compact');
    const opsDir = path.join(root, 'ops-bundle');

    const splitResult = await buildCompactRelease({
      source: REPO,
      destination: mainDir,
      opsDestination: opsDir,
      dependencies,
      fixture: true,
    });

    assert.equal(splitResult.compiledEntrypoints, 8);
    assert.equal(splitResult.excludedOpsEntrypoints, 0);
    assert.equal(RELEASE_REGISTRY.opsCliEntrypoints.length, 0);
    assert.ok(splitResult.opsBundle, 'opsBundle metadata must be returned');
    assert.equal(splitResult.opsBundle.compiledEntrypoints, 0);

    assert.equal(fs.existsSync(path.join(mainDir, 'scripts/engine-smoke.ts')), true);
    assert.equal(fs.existsSync(path.join(mainDir, 'scripts/managed-cache-quarantine.ts')), true);
    assert.equal(fs.existsSync(path.join(mainDir, 'scripts/maintenance_recovery_validation.py')), true);
    for (const script of RELEASE_REGISTRY.devExcludedScripts) {
      assert.equal(fs.existsSync(path.join(mainDir, script)), false, `main package must not contain ${script}`);
      assert.equal(fs.existsSync(path.join(opsDir, script)), false, `ops bundle must not contain ${script}`);
    }
    for (const retired of [
      'scripts/migrate-history-content.ts',
      'scripts/import-history-catalog.ts',
      'scripts/index-lossless-storage.ts',
      'scripts/migrate-lossless-storage.ts',
      'scripts/pack-lossless-storage.ts',
      'scripts/repair-event-payloads.ts',
    ]) {
      assert.equal(fs.existsSync(path.join(mainDir, retired)), false, `main package must not contain retired ${retired}`);
      assert.equal(fs.existsSync(path.join(opsDir, retired)), false, `ops bundle must not contain retired ${retired}`);
    }

    const opsManifest = JSON.parse(fs.readFileSync(path.join(opsDir, 'ops-manifest.json'), 'utf8'));
    assert.equal(opsManifest.kind, 'cohavero-ops-bundle');
    assert.equal(opsManifest.mainReleaseManifestSha256, splitResult.manifestSha256);
    assert.equal(opsManifest.compiledEntrypoints, 0);

    // R1-15: Verify scripts/init-instance.mjs actually executes from the packaged compact release using packaged starter-vault templates
    const initTarget = path.join(root, 'compact-init-instance');
    const initHome = path.join(root, 'compact-init-home');
    fs.mkdirSync(initHome, {recursive: true});
    const initOut = execFileSync(
      process.execPath,
      [
        path.join(mainDir, 'scripts', 'init-instance.mjs'),
        '--dir', initTarget,
        '--user-root', initHome,
        '--port', '49130',
        '--manager-port', '49131',
        '--json',
      ],
      {
        cwd: mainDir,
        env: {...process.env, HOME: initHome, USERPROFILE: initHome, TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1'},
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60_000,
      },
    );
    const initReceipt = JSON.parse(initOut);
    assert.equal(initReceipt.canonicalDatabase.canonical, true);
    assert.equal(fs.existsSync(path.join(initTarget, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(initTarget, 'vault', initReceipt.project, '.cohavero', 'project.json')), true);
    assert.equal(fs.existsSync(path.join(initTarget, 'data', 'workspace.sqlite')), true);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('Wave 5 pair packaging preflights both destinations and keeps main package incomplete on stage-2 ops failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-w5-atomic-'));
  try {
    // Case A: Pre-existing opsDestination must fail BEFORE creating main destination.
    const mainA = path.join(root, 'main-a');
    const occupiedOps = path.join(root, 'occupied-ops');
    fs.mkdirSync(occupiedOps, {recursive: true});
    await assert.rejects(
      () =>
        buildCompactRelease({
          source: REPO,
          destination: mainA,
          opsDestination: occupiedOps,
          dependencies,
          fixture: true,
        }),
      /Ops bundle destination exists/,
    );
    assert.equal(fs.existsSync(mainA), false, 'preflight refusal must not create main destination directory');

    // Case B: If opsDestination becomes occupied/fails AFTER main staging (stage 2),
    // main destination MUST remain explicitly incomplete (COMPACT-INCOMPLETE.json kept, no release-manifest.json, no package-copy-start.json).
    const mainB = path.join(root, 'main-b');
    const raceOps = path.join(root, 'race-ops');
    await assert.rejects(
      () =>
        buildCompactRelease({
          source: REPO,
          destination: mainB,
          opsDestination: raceOps,
          dependencies,
          fixture: true,
          _beforeOpsBundle: () => {
            fs.mkdirSync(raceOps, {recursive: true});
          },
        }),
      /Ops bundle destination exists/,
    );
    assert.equal(fs.existsSync(path.join(mainB, 'COMPACT-INCOMPLETE.json')), true, 'incomplete marker must remain');
    assert.equal(fs.existsSync(path.join(mainB, 'release-manifest.json')), false, 'release-manifest.json must not be published on ops failure');
    assert.equal(fs.existsSync(path.join(mainB, 'package-copy-start.json')), false, 'package-copy-start.json must not be published on ops failure');

    // Case C: Coincident or nested destinations (both directions, including case-insensitive Windows paths)
    // MUST fail before writing any directory, while separate sibling directories with shared prefix pass.
    const overlapPairs: Array<[string, string, string]> = [
      ['same-dir', path.join(root, 'Same'), path.join(root, 'Same')],
      ['ops-inside-main', path.join(root, 'NestMain'), path.join(root, 'NestMain', 'ops')],
      ['main-inside-ops', path.join(root, 'NestOps', 'main'), path.join(root, 'NestOps')],
    ];
    if (process.platform === 'win32') {
      overlapPairs.push(
        ['win32-case-same', path.join(root, 'LeadCase'), path.join(root, 'leadcase')],
        ['win32-case-ops-inside-main', path.join(root, 'Lead'), path.join(root, 'lead', 'ops')],
        ['win32-case-main-inside-ops', path.join(root, 'leadrev', 'main'), path.join(root, 'LeadRev')],
        ['win32-trailing-dot-ops-inside-main', path.join(root, 'LeadDot'), path.join(root, 'leaddot.', 'ops')],
      );
    }
    for (const [label, dest, opsDest] of overlapPairs) {
      await assert.rejects(
        () =>
          buildCompactRelease({
            source: REPO,
            destination: dest,
            opsDestination: opsDest,
            dependencies,
            fixture: true,
          }),
        /Ops bundle destination must be distinct from compact release destination/,
        `overlap case ${label} must be rejected`,
      );
      assert.equal(fs.existsSync(dest), false, `${label}: destination must not be created`);
      assert.equal(fs.existsSync(opsDest), false, `${label}: opsDestination must not be created`);
    }

    // Positive control: separate sibling directories sharing a name prefix MUST succeed.
    const sibMain = path.join(root, 'LeadSib');
    const sibOps = path.join(root, 'leadsib-ops');
    const sibRes = await buildCompactRelease({
      source: REPO,
      destination: sibMain,
      opsDestination: sibOps,
      dependencies,
      fixture: true,
    });
    assert.equal(sibRes.compiledEntrypoints, 8);
    assert.equal(sibRes.opsBundle?.compiledEntrypoints, 0);
    assert.equal(fs.existsSync(path.join(sibMain, 'release-manifest.json')), true);
    assert.equal(fs.existsSync(path.join(sibOps, 'ops-manifest.json')), true);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
