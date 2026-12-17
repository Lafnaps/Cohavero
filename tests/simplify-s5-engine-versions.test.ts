import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  installEngineVersionFromPath,
  listEngineVersions,
  removeEngineVersion,
  resolveEngineRuntime,
  switchEngineVersion,
} from '../src/engine-versions.ts';
import type {Config} from '../src/config.ts';

function makeCfg(root: string): Config {
  return {
    runtime: path.join(root, 'state'),
    engineRoot: path.join(root, 'engines'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects: path.join(root, 'projects'),
    kit: path.join(root, 'kit'),
    userRoot: path.join(root, 'users'),
    node: process.execPath,
    codex: path.join(root, 'system', 'codex.exe'),
    claude: path.join(root, 'system', 'claude.exe'),
    gemini: path.join(root, 'system', 'agy.exe'),
    powershell: 'pwsh',
    python: 'python',
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: root,
    testMode: true,
  };
}

test('S5: retired 1870-LOC engine-updates/rollout/census/checkpoints stack is removed', () => {
  const retired = [
    'src/engine-updates.ts',
    'src/engine-rollout.ts',
    'src/engine-census.ts',
    'src/engine-checkpoints.ts',
    'scripts/engine-checkpoint.py',
    'scripts/engine-package.py',
    'scripts/engine-worker.py',
  ];
  for (const rel of retired) {
    assert.equal(fs.existsSync(new URL('../' + rel, import.meta.url)), false, `Expected retired file deleted: ${rel}`);
  }
});

test('S5: versioned engine folders install immutably, switch pointer atomically for codex/claude/gemini, and guard removal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-s5-'));
  try {
    const cfg = makeCfg(root);
    const downloads = path.join(root, 'downloads');
    fs.mkdirSync(downloads, {recursive: true});

    const cases = [
      {engine: 'codex' as const, exe: 'codex.cmd', v1: '0.117.0', v2: '0.118.0'},
      {engine: 'claude' as const, exe: 'claude.cmd', v1: '2.1.11', v2: '2.1.12'},
      {engine: 'gemini' as const, exe: 'agy.cmd', v1: '0.13.0', v2: '0.14.0'},
    ];

    for (const c of cases) {
      const f1 = path.join(downloads, `${c.engine}-${c.v1}`, c.exe);
      const f2 = path.join(downloads, `${c.engine}-${c.v2}`, c.exe);
      fs.mkdirSync(path.dirname(f1), {recursive: true});
      fs.mkdirSync(path.dirname(f2), {recursive: true});
      const body1 = `@echo off\r\necho ${c.engine} ${c.v1}\r\n`;
      const body2 = `@echo off\r\necho ${c.engine} ${c.v2}\r\n`;
      fs.writeFileSync(f1, body1, 'utf8');
      fs.writeFileSync(f2, body2, 'utf8');

      // Initially resolves to default config.json executable
      const initial = resolveEngineRuntime(cfg, c.engine);
      assert.equal(initial.version, null);
      assert.equal(initial.executable, cfg[c.engine]);

      // Install v1 and activate
      const snap1 = await installEngineVersionFromPath(cfg, c.engine, c.v1, f1, true);
      assert.equal(snap1.activeVersion, c.v1);
      const rt1 = resolveEngineRuntime(cfg, c.engine);
      assert.equal(rt1.version, c.v1);
      assert.equal(rt1.runtime[c.engine], snap1.activeExecutable);
      assert.equal(fs.readFileSync(rt1.executable, 'utf8'), body1);

      // S1S8-P1-05: Corrupt/non-runnable .exe MUST be rejected before activation, leaving v1 active!
      const badExe = path.join(downloads, `${c.engine}-bad`, `${c.engine === 'gemini' ? 'agy' : c.engine}.exe`);
      fs.mkdirSync(path.dirname(badExe), {recursive: true});
      fs.writeFileSync(badExe, 'NOT-A-VALID-PE-BINARY', 'utf8');
      await assert.rejects(
        () => installEngineVersionFromPath(cfg, c.engine, '9.9.9-bad', badExe, true),
        (err: any) => err.status === 400,
      );
      assert.equal(resolveEngineRuntime(cfg, c.engine).version, c.v1, 'Previous working version must stay active after failed smoke check');

      // Installing same version again MUST fail closed (409, never overwrite running .exe!)
      await assert.rejects(
        () => installEngineVersionFromPath(cfg, c.engine, c.v1, f2, false),
        (err: any) => err.status === 409,
      );

      // Install v2 into brand new directory without disturbing v1!
      const snap2 = await installEngineVersionFromPath(cfg, c.engine, c.v2, f2, true);
      assert.equal(snap2.activeVersion, c.v2);
      assert.equal(snap2.versions.length, 2);
      // v1 binary is STILL untouched on disk (so existing running PID finishes cleanly!)
      assert.equal(fs.readFileSync(rt1.executable, 'utf8'), body1);
      // New runtime resolves to v2
      const rt2 = resolveEngineRuntime(cfg, c.engine);
      assert.equal(rt2.version, c.v2);
      assert.equal(fs.readFileSync(rt2.executable, 'utf8'), body2);

      // Cannot remove active version v2
      assert.throws(() => removeEngineVersion(cfg, c.engine, c.v2), (err: any) => err.status === 409);
      // Cannot remove v1 while marked inUseVersions
      assert.throws(
        () => removeEngineVersion(cfg, c.engine, c.v1, new Set([c.v1])),
        (err: any) => err.status === 409,
      );
      // Can remove v1 once no longer in use
      const afterRemove = removeEngineVersion(cfg, c.engine, c.v1);
      assert.equal(afterRemove.versions.length, 1);
      assert.equal(afterRemove.activeVersion, c.v2);

      // Switching to null reverts to system config.json executable
      const reverted = await switchEngineVersion(cfg, c.engine, null);
      assert.equal(reverted.activeVersion, null);
      assert.equal(resolveEngineRuntime(cfg, c.engine).executable, cfg[c.engine]);
      assert.equal(listEngineVersions(cfg, c.engine).versions.length, 1);
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
