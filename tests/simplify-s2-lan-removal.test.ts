import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';

test('S2: retired LAN and remote agent-lane modules are removed while local Responses models.ts remains', () => {
  const retired = [
    'src/lan',
    'src/remote-lane-authority.ts',
    'src/agent-lane-authority.ts',
    'src/agent-lane-registry.ts',
    'src/agent-bindings.ts',
    'scripts/backup-native.mts',
    'ui/execution-hosts.ts',
    'ui/agent-lane.tsx',
  ];
  for (const rel of retired) {
    assert.equal(fs.existsSync(rel), false, `S2 retired path must be absent: ${rel}`);
  }
  assert.equal(fs.existsSync('src/models.ts'), true, 'local OpenAI-compatible Responses models.ts must stay intact');
  assert.equal(fs.existsSync('src/claude-sdk.ts'), true, 'Claude SDK must stay intact');
  assert.equal(fs.existsSync('src/project-folders.ts'), true, 'G127 project-folders must stay intact');
});

test('S2: exportBackup succeeds cleanly on a database containing a legacy historical executionHostId chat', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-s2-backup-'));
  const work = path.join(root, 'work');
  const runtime = path.join(root, 'state');
  const assets = path.join(root, 'assets');
  const projects = path.join(root, 'vault');
  const userRoot = path.join(root, 'home');
  const cache = path.join(root, 'cache');
  for (const dir of [work, runtime, assets, projects, userRoot, cache]) fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><html></html>', 'utf8');

  const store = new Store(path.join(runtime, 'workspace.sqlite'));
  try {
    // Seed a legacy historical LAN chat (just like the archived Oct row in live workspace.sqlite)
    store.create({
      engine: 'codex',
      profile: '.codex-1',
      model: 'gpt-5',
      cwd: work,
      nativeId: '11111111-1111-4111-8111-111111111111',
      executionHostId: 'legacy-host',
      status: 'completed',
    });
    const cfg: any = {
      testMode: true,
      node: process.execPath,
      python: process.env.AW_TEST_PYTHON || 'python',
      runtime,
      work,
      assets,
      projects,
      userRoot,
      cache,
    };
    const res = await exportBackup(cfg, store);
    assert.ok(fs.existsSync(path.join(res.root, 'restore-map.json')));
    const map = JSON.parse(fs.readFileSync(path.join(res.root, 'restore-map.json'), 'utf8'));
    assert.deepEqual(map.remoteNative, []);
    assert.equal(map.conversations.length, 1);
    assert.equal(map.conversations[0].executionHostId, 'legacy-host');
  } finally {
    store.close();
    fs.rmSync(root, {recursive: true, force: true});
  }
});
