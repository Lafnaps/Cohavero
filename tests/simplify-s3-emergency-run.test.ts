import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {
  updateCharterFrontmatter,
  prepareEntitySession,
  bindEntitySession,
  buildEmergencyRunCommand,
} from '../src/entity-session.ts';
import {entities} from '../src/catalog.ts';
import {Store} from '../src/store.ts';

test('S3: live RunBridge, active-runs, Upgrade-RunKit and RUN coexistence files are retired', () => {
  const retired = [
    'src/run-bridge.ts',
    'src/active-runs.ts',
    'src/run-file-transition.ts',
    'src/run-roundtrip.ts',
    'src/run-wait.ts',
    'src/terminal-view.ts',
    'scripts/RunBridge.ps1',
    'scripts/Upgrade-RunKit.ps1',
    'scripts/Test-WorkspaceRunPreflight.ps1',
  ];
  for (const rel of retired) {
    assert.equal(fs.existsSync(rel), false, `S3 retired file must be absent: ${rel}`);
  }
  assert.equal(fs.existsSync('src/entity-session.ts'), true);
  assert.equal(fs.existsSync('scripts/Emergency-Run.ps1'), true);
});

test('S3: pure-TypeScript prepareEntitySession + bindEntitySession update charter frontmatter atomically without PowerShell', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-s3-session-'));
  try {
    const projects = path.join(root, 'vault');
    const projectDir = path.join(projects, 'Demo');
    const workdir = path.join(root, 'work');
    const memoryDir = path.join(projectDir, 'Entities', 'Worker', 'memory');
    fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
    fs.mkdirSync(memoryDir, {recursive: true});
    fs.mkdirSync(workdir, {recursive: true});
    const projectId = randomUUID();
    const entityId = randomUUID();
    fs.writeFileSync(
      path.join(projectDir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId, name: 'Demo', description: 'test', revision: 1}),
    );
    const charterPath = path.join(projectDir, 'Entities', 'Worker.md');
    const originalBody = '# Worker\r\n\r\n**Mandate.** Test role.\r\n';
    fs.writeFileSync(
      charterPath,
      `\uFEFF---\r\nentity: Worker\r\nproject: Demo\r\nworkdir: ${workdir}\r\nengine: codex\r\ncodex_home_profile: .codex-1\r\ncodex_session_id: \r\ncodex_model: gpt-5.4\r\nmemory_kit: ${memoryDir}\r\n---\r\n${originalBody}`,
      'utf8',
    );
    const cfg: any = {projects, userRoot: root, runtime: root, managerPort: 47831};
    const store = new Store(path.join(root, 'workspace.sqlite'));
    try {
      const specBefore = entities(cfg)[0];
      assert.ok(specBefore);
      assert.equal(specBefore.id, undefined);
      const chat = store.create({
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5.4',
        cwd: workdir,
        project: projectId,
        entity: 'Worker',
        entityId,
      });

      const prepared = prepareEntitySession(cfg, chat, specBefore);
      assert.equal(prepared.sessionId, '');
      assert.match(prepared.bootstrap, /You are entity Worker/);
      assert.doesNotMatch(prepared.bootstrap, /RUN_KIT_LAUNCH/);
      // entity_id must now be persisted in charter frontmatter while preserving BOM & CRLF & body!
      const rawAfterPrepare = fs.readFileSync(charterPath, 'utf8');
      assert.equal(rawAfterPrepare.startsWith('\uFEFF---'), true, 'BOM preserved');
      assert.ok(rawAfterPrepare.includes(`entity_id: ${entityId}`), 'entity_id written');
      assert.ok(rawAfterPrepare.endsWith(originalBody), 'body preserved byte-for-byte');

      const newSessionId = randomUUID();
      const specMid = entities(cfg)[0];
      const bound = bindEntitySession(cfg, chat, specMid, newSessionId);
      assert.equal(bound.Status, 'Bound');
      assert.equal(bound.SessionId, newSessionId);
      const boundAgain = bindEntitySession(cfg, chat, entities(cfg)[0], newSessionId);
      assert.equal(boundAgain.Status, 'AlreadyBound');

      const specAfter = entities(cfg)[0];
      assert.equal(specAfter.engines.codex.sessionId, newSessionId);
      assert.equal(specAfter.lastEngine, 'codex');

      // Direct frontmatter update helper idempotency
      assert.equal(updateCharterFrontmatter(charterPath, {last_engine: 'codex'}), false);

      // Emergency RUN command builder
      const em = buildEmergencyRunCommand(cfg, {...chat, nativeId: newSessionId});
      assert.match(em.command, /Emergency-Run\.ps1/);
      assert.match(em.command, new RegExp(newSessionId));
      assert.match(em.command, /-Profile '\.codex-1'/);
      assert.match(em.command, /-ManagerPort 47831/);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('S3: Emergency-Run.ps1 refuses to launch when manager port responds 200 or 503 on /api/health, and proceeds on free port', async () => {
  const script = fileURLToPath(new URL('../scripts/Emergency-Run.ps1', import.meta.url));
  const psExe = process.env.AW_TEST_POWERSHELL || 'pwsh';
  const runScript = (port: number, extraArgs: string[] = []) =>
    new Promise<{status: number | null; stdout: string; stderr: string}>((resolve, reject) => {
      const child = spawn(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          script,
          '-Engine',
          'codex',
          '-Profile',
          '.codex-1',
          '-Workdir',
          process.cwd(),
          '-ManagerPort',
          String(port),
          ...extraArgs,
        ],
        {stdio: ['ignore', 'pipe', 'pipe']},
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({status: code, stdout, stderr}));
    });

  // 1) Manager responds 200 on /api/health (and 404 on /health, just like real manager.ts!) -> MUST exit 2!
  const srv200 = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => srv200.listen(0, '127.0.0.1', resolve));
  const port200 = (srv200.address() as any).port;
  try {
    const res200 = await runScript(port200);
    assert.equal(res200.status, 2, `Expected exit 2 while manager responds 200 on /api/health; stdout=${res200.stdout} stderr=${res200.stderr}`);
    assert.match(res200.stderr + res200.stdout, /running on port|in parallel with the web service/i);
  } finally {
    await new Promise<void>((resolve) => srv200.close(() => resolve()));
  }

  // 2) Manager responds 503 on /api/health (draining/initializing) -> MUST also exit 2!
  const srv503 = http.createServer((req, res) => {
    res.writeHead(503, {'content-type': 'application/json'});
    res.end('{"ok":false}');
  });
  await new Promise<void>((resolve) => srv503.listen(0, '127.0.0.1', resolve));
  const port503 = (srv503.address() as any).port;
  try {
    const res503 = await runScript(port503);
    assert.equal(res503.status, 2, `Expected exit 2 while manager responds 503 on /api/health; stdout=${res503.stdout} stderr=${res503.stderr}`);
  } finally {
    await new Promise<void>((resolve) => srv503.close(() => resolve()));
  }

  // 3) Free port -> passes safety guard (fails later with exit 4 on missing test UserRoot profile dir, NOT exit 2)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-s3-free-'));
  try {
    const resFree = await runScript(port503, ['-UserRoot', tmpRoot]);
    assert.notEqual(resFree.status, 2, `Free port must pass manager guard; got exit 2: ${resFree.stderr}`);
  } finally {
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  }
});
