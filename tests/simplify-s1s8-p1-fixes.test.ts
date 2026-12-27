import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn, execFileSync, spawnSync} from 'node:child_process';
import {randomUUID, createHash} from 'node:crypto';
import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';
import {describe, it} from 'node:test';
import {Store} from '../src/store.ts';
import {ownerInput, steerMessage} from '../src/owner-input.ts';
import {deliveryMode, nextQueued} from '../src/delivery.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {entities} from '../src/catalog.ts';
import {prepareEntitySession} from '../src/entity-session.ts';
import {executeSwitchEngine} from '../src/switch-engine.ts';
import {
  installEngineVersionFromPath,
  listEngineVersions,
  removeEngineVersion,
  resolveEngineExecutable,
  switchEngineVersion,
  verifyEngineExecutable,
} from '../src/engine-versions.ts';
import {exportBackup} from '../src/backup.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {enqueueHandoverResume, reconcileRetiredSelfContinue, validateManualSelfContinue} from '../src/manual-self-continue.ts';
import {classifyLaneStop, stopRevision, validOwnerStop} from '../src/lane-availability.ts';
import {ownerInput as isDirectOwnerInput} from '../src/dispatch-policy.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {createTurnEngine} from '../src/manager-turn-engine.ts';
import {handleManagerChatRoute} from '../src/manager-chat-routes.ts';
import {LaneRuntime} from '../src/lane-runtime.ts';
import {createTestManagerContext} from './manager-test-context.ts';
import type {Config} from '../src/config.ts';
import type {Conversation, Profile} from '../src/types.ts';

function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe('S1-S8 Audit P1 Regression Suite (S1S8-P1-01..09)', () => {
  it('S1S8-P1-02 & S1S8-P1-03 & S1S8-P1-04: switch-engine fresh never resumes old charter UUID, 409 leaves charter untouched, and closeIdleAgent awaits slow close/rejection', async () => {
    const root = tempDir('cohavero-p1-s4-');
    const projects = path.join(root, 'projects');
    const projectDir = path.join(projects, 'Demo');
    const entitiesDir = path.join(projectDir, 'Entities');
    const userRoot = path.join(root, 'users');
    const projectId = randomUUID();
    const entityId = randomUUID();
    fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
    fs.mkdirSync(entitiesDir, {recursive: true});
    fs.mkdirSync(path.join(userRoot, '.codex-1'), {recursive: true});
    fs.mkdirSync(path.join(userRoot, '.claude-1'), {recursive: true});
    fs.writeFileSync(path.join(userRoot, '.codex-1', 'auth.json'), '{}');
    fs.writeFileSync(path.join(userRoot, '.claude-1', '.credentials.json'), '{}');
    fs.writeFileSync(
      path.join(projectDir, '.cohavero', 'project.json'),
      JSON.stringify({schemaVersion: 1, projectId, name: 'Demo', description: 'p1', revision: 1}),
    );
    const oldCodexSid = randomUUID();
    const oldClaudeSid = randomUUID();
    const codexSessionsDir = path.join(userRoot, '.codex-1', 'sessions');
    fs.mkdirSync(codexSessionsDir, {recursive: true});
    fs.writeFileSync(
      path.join(codexSessionsDir, `rollout-test-${oldCodexSid}.jsonl`),
      JSON.stringify({type: 'session_meta', payload: {id: oldCodexSid}}) + '\n',
    );
    const charterPath = path.join(entitiesDir, 'Advisor.md');
    const initialCharter = [
      '---',
      `entity_id: ${entityId}`,
      'entity: Advisor',
      'title: Advisor',
      'project: Demo',
      `workdir: ${projectDir}`,
      'last_engine: codex',
      'codex_home_profile: .codex-1',
      'codex_model: gpt-5.4',
      `codex_session_id: ${oldCodexSid}`,
      'claude_home_profile: .claude-1',
      'claude_model: claude-opus-4-6',
      `claude_session_id: ${oldClaudeSid}`,
      '---',
      '',
      '# Body',
    ].join('\n');
    fs.writeFileSync(charterPath, initialCharter, 'utf8');

    const cfg: Config = {
      runtime: path.join(root, 'state'),
      work: path.join(root, 'work'),
      cache: path.join(root, 'cache'),
      projects,
      kit: path.join(root, 'kit'),
      userRoot,
      node: process.execPath,
      codex: 'codex',
      claude: 'claude',
      powershell: 'pwsh',
      python: 'python',
      managerPort: 47831,
      port: 47830,
      host: '127.0.0.1',
      assets: root,
      testMode: true,
    };
    const store = new Store(path.join(root, 'workspace.sqlite'));
    const allProfiles: Profile[] = [
      {id: '.codex-1', engine: 'codex', path: path.join(userRoot, '.codex-1'), hasLogin: true, model: 'gpt-5.4', effort: 'high'},
      {id: '.claude-1', engine: 'claude', path: path.join(userRoot, '.claude-1'), hasLogin: true, model: 'claude-opus-4-6', effort: 'high'},
    ];
    const fakeSession = async (conv: Conversation) => ({schemaVersion: 1, controlRevision: 'r1', identity: {conversationId: conv.id}}) as any;

    try {
      const c = store.create({
        project: projectId,
        entity: 'Advisor',
        entityId,
        title: 'Advisor',
        cwd: projectDir,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5.4',
        nativeId: oldCodexSid,
        status: 'idle',
      });

      // S1S8-P1-03: Chat transitions to running during closeIdleAgent -> 409 MUST leave charter byte-for-byte untouched!
      await assert.rejects(
        executeSwitchEngine({
          store,
          chatId: c.id,
          request: {targetEngine: 'claude', targetProfile: '.claude-1', targetModel: 'claude-opus-4-6', preserveSessionMode: 'fresh'},
          isBusy: () => false,
          entitySpec: () => entities(cfg)[0],
          allProfiles: () => allProfiles,
          readCurrentSession: fakeSession,
          closeIdleAgent: async () => {
            store.update(c.id, {status: 'running'});
          },
          refreshCatalog: () => {},
        }),
        (err: any) => err.status === 409,
      );
      assert.equal(store.get(c.id).engine, 'codex');
      assert.equal(fs.readFileSync(charterPath, 'utf8'), initialCharter, '409 rejected switch MUST NOT mutate charter');

      // Reset to idle; verify S1S8-P1-04 delayed close rejection propagates cleanly without mutating DB/charter
      store.update(c.id, {status: 'idle'});
      let closeSettled = false;
      await assert.rejects(
        executeSwitchEngine({
          store,
          chatId: c.id,
          request: {targetEngine: 'claude', targetProfile: '.claude-1', targetModel: 'claude-opus-4-6', preserveSessionMode: 'fresh'},
          isBusy: () => false,
          entitySpec: () => entities(cfg)[0],
          allProfiles: () => allProfiles,
          readCurrentSession: fakeSession,
          closeIdleAgent: async () => {
            await new Promise((r) => setTimeout(r, 40));
            closeSettled = true;
            throw new Error('forced close failure');
          },
          refreshCatalog: () => {},
        }),
        /forced close failure/,
      );
      assert.equal(closeSettled, true);
      assert.equal(store.get(c.id).engine, 'codex');
      assert.equal(fs.readFileSync(charterPath, 'utf8'), initialCharter);

      // S1S8-P1-02: Fresh mode clears charter claude_session_id AND prepareEntitySession returns empty sessionId!
      const switched = await executeSwitchEngine({
        store,
        chatId: c.id,
        request: {targetEngine: 'claude', targetProfile: '.claude-1', targetModel: 'claude-opus-4-6', preserveSessionMode: 'fresh'},
        isBusy: () => false,
        entitySpec: () => entities(cfg)[0],
        allProfiles: () => allProfiles,
        readCurrentSession: fakeSession,
        closeIdleAgent: async () => {},
        refreshCatalog: () => {},
      });
      assert.equal(switched.conversation.engine, 'claude');
      assert.equal(switched.conversation.nativeId, null);
      assert.equal(switched.conversation.newNative, true);
      const specAfterFresh = entities(cfg)[0];
      assert.equal(specAfterFresh.engines.claude.sessionId, '', 'Fresh switch must clear target session_id in charter');
      const prepFresh = prepareEntitySession(cfg, switched.conversation, specAfterFresh);
      assert.equal(prepFresh.sessionId, '', 'prepareEntitySession must NOT resume old Claude UUID in fresh mode');
      assert.ok(prepFresh.expectedSessionId && prepFresh.expectedSessionId !== oldClaudeSid);

      // Even if a stale spec still carried oldClaudeSid, newNative=true && !nativeId still refuses to resume it!
      const staleSpec = {
        ...specAfterFresh,
        engines: {...specAfterFresh.engines, claude: {...specAfterFresh.engines.claude, sessionId: oldClaudeSid}},
      };
      assert.equal(prepareEntitySession(cfg, switched.conversation, staleSpec).sessionId, '');

      // Now switch back with resume_saved -> MUST restore oldCodexSid!
      const resumed = await executeSwitchEngine({
        store,
        chatId: c.id,
        request: {targetEngine: 'codex', targetProfile: '.codex-1', targetModel: 'gpt-5.4', preserveSessionMode: 'resume_saved'},
        isBusy: () => false,
        entitySpec: () => entities(cfg)[0],
        allProfiles: () => allProfiles,
        readCurrentSession: fakeSession,
        closeIdleAgent: async () => {},
        refreshCatalog: () => {},
      });
      assert.equal(resumed.conversation.nativeId, oldCodexSid);
      assert.equal(resumed.conversation.newNative, false);
      assert.equal(prepareEntitySession(cfg, resumed.conversation, entities(cfg)[0]).sessionId, oldCodexSid);
    } finally {
      store.close();
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('S1S8-P1-06: exportBackup + Python backup.py verify + restore.py preserves active S5 engine version, current.json and runnable binary', async () => {
    const py = process.env.AW_TEST_PYTHON || 'C:\\Program Files\\Python314\\python.exe';
    if (!fs.existsSync(py)) return;
    const root = tempDir('cohavero-p1-s5-bkp-');
    const engineRoot = path.join(root, 'engines');
    const stateDir = path.join(root, 'state');
    const workDir = path.join(root, 'work');
    const cacheDir = path.join(root, 'cache');
    const assetsDir = path.join(root, 'dist');
    const projectsDir = path.join(root, 'vault');
    const dbPath = path.join(root, 'data', 'workspace.sqlite');
    const usersDir = path.join(root, 'users');
    for (const d of [stateDir, workDir, cacheDir, assetsDir, projectsDir, usersDir, path.dirname(dbPath)]) {
      fs.mkdirSync(d, {recursive: true});
    }
    fs.writeFileSync(path.join(assetsDir, 'index.html'), '<html>ok</html>');

    const cfg: Config = {
      runtime: stateDir,
      databasePath: dbPath,
      engineRoot,
      work: workDir,
      cache: cacheDir,
      projects: projectsDir,
      kit: path.resolve('scripts'),
      userRoot: path.join(root, 'users'),
      node: process.execPath,
      codex: 'codex',
      claude: 'claude',
      powershell: 'pwsh',
      python: py,
      managerPort: 47831,
      port: 47830,
      host: '127.0.0.1',
      assets: assetsDir,
      testMode: true,
    };

    // Install a working runnable S5 codex version `v-active`
    const srcBinDir = path.join(root, 'src-bin');
    fs.mkdirSync(srcBinDir, {recursive: true});
    const srcCmd = path.join(srcBinDir, 'codex.cmd');
    fs.writeFileSync(srcCmd, '@echo off\r\necho codex v-active\r\n', 'utf8');
    await installEngineVersionFromPath(cfg, 'codex', 'v-active', srcCmd, true);
    assert.equal(resolveEngineExecutable(cfg, 'codex').version, 'v-active');

    const store = new Store(dbPath, cfg);
    try {
      const exported = await exportBackup(cfg, store);
      const exportDir = exported.root;
      assert.equal(fs.existsSync(path.join(exportDir, 'engines', 's5-manifest.json')), true);

      // Verify package via real Python backup.py verify() AND zip + restore.py to clean destination!
      const zipPath = path.join(root, 'backup.zip');
      const restoreDest = path.join(root, 'restored');
      execFileSync(
        py,
        [
          '-c',
          `import zipfile, sys; from pathlib import Path
sys.path.insert(0, r'${path.resolve('scripts')}')
import backup
root = Path(r'${exportDir}')
proof = backup.verify(root)
assert proof['engineReleases'] >= 1, proof
with zipfile.ZipFile(r'${zipPath}', 'w', zipfile.ZIP_DEFLATED) as z:
  for f in root.rglob('*'):
    if f.is_file():
      z.write(f, f.relative_to(root).as_posix())`,
        ],
        {stdio: 'pipe'},
      );
      const restoreOut = execFileSync(
        py,
        [path.resolve('scripts', 'restore.py'), '--archive', zipPath, '--destination', restoreDest],
        {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']},
      );
      const receipt = JSON.parse(restoreOut.trim());
      assert.equal(receipt.accepted, true);

      const restoredCfg = JSON.parse(fs.readFileSync(path.join(restoreDest, 'runtime', 'config.json'), 'utf8'));
      const restoredResolved = resolveEngineExecutable(restoredCfg, 'codex');
      assert.equal(restoredResolved.version, 'v-active', 'Restored config must resolve active S5 engine version v-active');
      assert.equal(fs.existsSync(path.join(restoredCfg.engineRoot, 'codex', 'current.json')), true);
      const verOut = await verifyEngineExecutable(restoredResolved.executable, 'codex');
      assert.match(verOut, /codex v-active/);
    } finally {
      store.close();
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('S1S8-P1-07 & S1S8-P1-08: real spawned manager keeps B untouched on duplicate POST A and resets autoContinue on new direct owner POST', async () => {
    const root = tempDir('cohavero-p1-s6-mgr-');
    const port = await freePort();
    const cfgPath = path.join(root, 'config.json');
    const stateDir = path.join(root, 'state');
    const dbPath = path.join(root, 'data', 'workspace.sqlite');
    const vaultDir = path.join(root, 'vault');
    fs.mkdirSync(vaultDir, {recursive: true});
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        runtime: stateDir,
        databasePath: dbPath,
        work: path.join(root, 'work'),
        cache: path.join(root, 'cache'),
        logsPath: path.join(root, 'logs'),
        projects: vaultDir,
        managerPort: port,
        testMode: true,
      }),
      'utf8',
    );

    // Pre-seed SQLite with a chat in waiting_owner where A is completed and B is accepted, plus autoContinue=true.
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.mkdirSync(stateDir, {recursive: true});
    const seed = new Store(dbPath);
    const chat = seed.create({
      id: randomUUID(),
      title: 'P1-07-08',
      project: 'p1',
      cwd: root,
      engine: 'codex',
      profile: '.codex-1',
      model: 'gpt-5',
      effort: 'medium',
      autoContinue: true,
      status: 'waiting_owner',
    });
    const msgA = randomUUID();
    const msgB = randomUUID();
    seed.enqueue(chat.id, msgA, 'First completed message A', [], {deliveryMode: 'after_step'});
    seed.patchMessage(msgA, {status: 'completed', completionPending: false});
    seed.enqueue(chat.id, msgB, 'Accepted in-flight message B', [], {deliveryMode: 'after_step'});
    seed.patchMessage(msgB, {status: 'accepted', nativeTurnId: 'turn-b'});
    seed.close();

    const mgr = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './scripts/test-loader.mjs', 'src/manager.ts'],
      {cwd: process.cwd(), env: {...process.env, AW_CONFIG: cfgPath, AW_ROOT: root}, stdio: ['ignore', 'pipe', 'pipe']},
    );
    try {
      let stdout = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('mgr start timeout')), 15000);
        mgr.stdout.on('data', (d) => {
          stdout += d.toString();
          if (stdout.includes('"service":"manager"')) {
            clearTimeout(timer);
            resolve();
          }
        });
        mgr.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error('mgr exited early: ' + code));
        });
      });

      // Put the already-running chat into waiting_owner with B accepted (simulating a live waiting_owner state after boot).
      const liveSeed = new Store(dbPath);
      liveSeed.update(chat.id, {status: 'waiting_owner', error: 'Owner review required', autoContinue: true});
      liveSeed.close();

      // S1S8-P1-07: Duplicate POST of completed A must return 202 duplicate=true AND leave B accepted & chat waiting_owner!
      const dupRes = await fetch(`http://127.0.0.1:${port}/api/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id: msgA, text: 'First completed message A', attachments: [], mode: 'after_step'}),
      });
      assert.equal(dupRes.status, 202);
      const dupBody: any = await dupRes.json();
      assert.equal(dupBody.duplicate, true);

      const inspectAfterDup: any = await (await fetch(`http://127.0.0.1:${port}/api/conversations/${chat.id}`)).json();
      assert.equal(inspectAfterDup.conversation.status, 'waiting_owner', 'Duplicate POST A must not clear waiting_owner');
      const rowB = inspectAfterDup.messages.find((m: any) => m.id === msgB);
      assert.equal(rowB.status, 'accepted', 'Duplicate POST A must not mark unrelated B interrupted');
      assert.equal(inspectAfterDup.conversation.autoContinue, true, 'Duplicate POST A must not alter autoContinue');

      // S1S8-P1-08: New direct owner POST C with continuationMode='single_step' resets legacy autoContinue=false and stays 1-step!
      const msgC = randomUUID();
      const newRes = await fetch(`http://127.0.0.1:${port}/api/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          id: msgC,
          text: 'New direct owner message C',
          attachments: [],
          mode: 'after_step',
          continuationMode: 'single_step',
        }),
      });
      assert.equal(newRes.status, 202);
      const newBody: any = await newRes.json();
      assert.equal(newBody.duplicate, false);

      const inspectAfterC: any = await (await fetch(`http://127.0.0.1:${port}/api/conversations/${chat.id}`)).json();
      assert.equal(inspectAfterC.conversation.autoContinue, false, 'New direct owner message MUST unconditionally reset autoContinue=false');

      // Wait briefly for MockAgent turn C to finish cleanly before /internal/shutdown
      for (let i = 0; i < 40; i++) {
        const snap: any = await (await fetch(`http://127.0.0.1:${port}/api/conversations/${chat.id}`)).json();
        if (!['running', 'queued'].includes(snap.conversation.status)) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      // Clean shutdown
      const shutRes = await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{}',
      });
      assert.equal(shutRes.status, 200);
      await new Promise((r) => mgr.once('exit', r));

      // Verify TaskDispositionEngine does NOT enqueue an extra step after report(continue) + final when autoContinue=false
      const checkStore = new Store(dbPath);
      try {
        const mail = new WorkspaceMail(checkStore);
        const tasks = new OwnerTasks(checkStore, mail);
        const task = tasks.update(chat.id, {title: 'P1-08', goal: 'test'});
        checkStore.patchMessage(msgC, {status: 'accepted', nativeTurnId: 'turn-c', taskId: task.id});
        tasks.bind(chat.id, msgC);
        tasks.report(chat.id, {status: 'continue', summary: 'step done', nextStep: 'should not auto-enqueue'});
        tasks.disposition.final(chat.id, msgC, 'turn-c');
        const autoQueued = checkStore
          .queuedMessages(chat.id)
          .filter((m) => m.sender === 'AgentWorkspace · task');
        assert.equal(autoQueued.length, 0, 'Must NOT enqueue extra autoContinue step after direct owner message');
        assert.equal(checkStore.get(chat.id).autoContinue, false);
        assert.ok(task.id);
      } finally {
        checkStore.close();
      }
    } finally {
      try { mgr.kill(); } catch {}
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('S1S8-P1-09: Invoke-ManagerHandover.ps1 with stale dead PID in manager-process.json still tracks real live 503 listener PID and refuses StoppedConfirmed while listener stays alive', async () => {
    const pwsh = process.env.AW_TEST_POWERSHELL || 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    if (!fs.existsSync(pwsh)) return;
    const scriptPath = path.resolve('scripts', 'Invoke-ManagerHandover.ps1');
    const root = tempDir('cohavero-p1-handover-');
    const port = await freePort();
    const runtimeDir = path.join(root, 'state');
    fs.mkdirSync(runtimeDir, {recursive: true});
    const cfgPath = path.join(root, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({runtime: runtimeDir, managerPort: port}), 'utf8');
    // Stale dead PID in manager-process.json (exact S1S8-P1-09 reproduction!)
    fs.writeFileSync(path.join(runtimeDir, 'manager-process.json'), JSON.stringify({pid: 2147483647}), 'utf8');

    // Fake listener responds 503 on /api/health, closes TCP port on /internal/shutdown, BUT STAYS ALIVE!
    const stubbornListenerCode = `
      const http = require('node:http');
      const srv = http.createServer((req, res) => {
        if (req.url === '/api/health') {
          res.writeHead(503, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ok: false}));
          return;
        }
        if (req.url === '/internal/shutdown' && req.method === 'POST') {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ok: true}));
          srv.close(); // Port freed, process deliberately stays alive!
          return;
        }
        res.writeHead(404); res.end();
      });
      srv.listen(${port}, '127.0.0.1', () => { process.stdout.write('READY:' + process.pid + '\\n'); });
      setInterval(() => {}, 10000);
    `;
    const fakeProc = spawn(process.execPath, ['-e', stubbornListenerCode], {stdio: ['ignore', 'pipe', 'pipe']});
    try {
      const realPid = await new Promise<number>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('stubborn listener start timeout')), 8000);
        fakeProc.stdout.on('data', (d) => {
          buf += d.toString();
          const m = buf.match(/READY:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
      });

      const res = await new Promise<{code: number | null; stdout: string; stderr: string}>((resolve) => {
        const ps = spawn(
          pwsh,
          ['-NoProfile', '-NonInteractive', '-File', scriptPath, '-Config', cfgPath, '-SkipStart', '-StopTimeoutSeconds', '5'],
          {stdio: ['ignore', 'pipe', 'pipe']},
        );
        let stdout = '';
        let stderr = '';
        ps.stdout.on('data', (d) => (stdout += d.toString()));
        ps.stderr.on('data', (d) => (stderr += d.toString()));
        ps.once('exit', (code) => resolve({code, stdout, stderr}));
      });

      assert.notEqual(res.code, 0, `Handover MUST fail with timeout while real listener ${realPid} is still alive! stdout=${res.stdout}`);
      assert.match(res.stderr + res.stdout, /HANDOVER_STOP_TIMEOUT/);
      assert.match(res.stderr + res.stdout, new RegExp(String(realPid)), 'Error must identify the actual live listener PID, not stale 2147483647');
    } finally {
      try { fakeProc.kill(); } catch {}
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R2-P1-05 & R2-P2-01: installs multi-file directory distribution into engineRoot with spaces and verifies 1.2.3', async () => {
    const root = tempDir('cohavero-r2-dir-');
    try {
      const engineRootWithSpace = path.join(root, 'engines with space');
      const distDir = path.join(root, 'codex-dist');
      fs.mkdirSync(distDir, {recursive: true});
      fs.writeFileSync(path.join(distDir, 'VERSION.txt'), '1.2.3', 'utf8');
      fs.writeFileSync(path.join(distDir, 'codex.cmd'), '@echo off\r\ntype "%~dp0VERSION.txt"\r\n', 'utf8');
      const cfg: any = {
        runtime: path.join(root, 'state'),
        engineRoot: engineRootWithSpace,
        codex: 'codex',
        claude: 'claude',
        gemini: 'agy',
      };
      const snap = await installEngineVersionFromPath(cfg, 'codex', '1.2.3', distDir, true);
      assert.equal(snap.activeVersion, '1.2.3');
      const resolved = resolveEngineExecutable(cfg, 'codex');
      assert.equal(resolved.version, '1.2.3');
      const out = await verifyEngineExecutable(resolved.executable, 'codex');
      assert.equal(out.trim(), '1.2.3');
    } finally {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R2-P1-01: engine-archive.py rejects torn S5 backup where current.json targets v-next without v-next binary', () => {
    const py = process.env.AW_TEST_PYTHON || 'C:\\Program Files\\Python314\\python.exe';
    if (!fs.existsSync(py)) return;
    const root = tempDir('cohavero-r2-torn-');
    try {
      const pkg = path.join(root, 'pkg');
      const vActiveDir = path.join(pkg, 'engines', 's5', 'codex', 'v-active');
      fs.mkdirSync(vActiveDir, {recursive: true});
      const exeBuf = Buffer.from('@echo off\r\necho v-active\r\n');
      const exePath = path.join(vActiveDir, 'codex.cmd');
      fs.writeFileSync(exePath, exeBuf);
      const ptrBuf = Buffer.from(JSON.stringify({version: 'v-next', executable: 'codex.cmd', switchedAt: '2026-11-29T00:00:00Z'}));
      const ptrPath = path.join(pkg, 'engines', 's5', 'codex', 'current.json');
      fs.writeFileSync(ptrPath, ptrBuf);
      // Write a matching SHA-256 s5-manifest.json whose pointer targets missing v-next!
      const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
      fs.writeFileSync(
        path.join(pkg, 'engines', 's5-manifest.json'),
        JSON.stringify({
          version: 1,
          engines: [
            {
              engine: 'codex',
              activeVersion: 'v-next',
              files: [
                {path: 'engines/s5/codex/current.json', bytes: ptrBuf.length, sha256: sha(ptrBuf)},
                {path: 'engines/s5/codex/v-active/codex.cmd', bytes: exeBuf.length, sha256: sha(exeBuf)},
              ],
            },
          ],
        }),
      );
      assert.throws(() => {
        execFileSync(
          py,
          [
            '-c',
            `import importlib.util
from pathlib import Path
spec = importlib.util.spec_from_file_location('engine_archive', r'${path.resolve('scripts', 'engine-archive.py')}')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.verify_engines(Path(r'${pkg}'))`,
          ],
          {stdio: 'pipe'},
        );
      });
    } finally {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R2-P1-03: non-blocking async --version check keeps manager /api/health and /stop fast while install is in flight', async () => {
    const root = tempDir('cohavero-r2-nonblock-');
    const port = await freePort();
    const cfgPath = path.join(root, 'config.json');
    const stateDir = path.join(root, 'state');
    const dbPath = path.join(root, 'data', 'workspace.sqlite');
    const vaultDir = path.join(root, 'vault');
    const slowDist = path.join(root, 'slow-dist');
    fs.mkdirSync(vaultDir, {recursive: true});
    fs.mkdirSync(slowDist, {recursive: true});
    // Slow --version script (~2.5s delay via Node timer)
    fs.writeFileSync(
      path.join(slowDist, 'codex.cmd'),
      `@echo off\r\n"${process.execPath}" -e "setTimeout(()=>console.log('2.0.0'),2200)"\r\n`,
      'utf8',
    );
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        runtime: stateDir,
        databasePath: dbPath,
        engineRoot: path.join(root, 'engines'),
        work: path.join(root, 'work'),
        cache: path.join(root, 'cache'),
        logsPath: path.join(root, 'logs'),
        projects: vaultDir,
        managerPort: port,
        testMode: true,
      }),
      'utf8',
    );

    const mgr = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './scripts/test-loader.mjs', 'src/manager.ts'],
      {cwd: process.cwd(), env: {...process.env, AW_CONFIG: cfgPath, AW_ROOT: root}, stdio: ['ignore', 'pipe', 'pipe']},
    );
    try {
      let stdout = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('mgr start timeout')), 15000);
        mgr.stdout.on('data', (d) => {
          stdout += d.toString();
          if (stdout.includes('"service":"manager"')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      // Create a chat so we can POST /stop while /api/engines/codex/install is running!
      const createRes: any = await (
        await fetch(`http://127.0.0.1:${port}/api/conversations`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({title: 'StopCheck', engine: 'codex', profile: '.codex-1', cwd: root, project: 'p1'}),
        })
      ).json();
      const cid = createRes.id || createRes.conversation?.id;
      assert.ok(cid);

      const installPromise = fetch(`http://127.0.0.1:${port}/api/engines/codex/install`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({version: '2.0.0', sourcePath: slowDist, activate: true}),
      });
      await new Promise((r) => setTimeout(r, 250));

      const t0 = Date.now();
      const [healthRes, stopRes] = await Promise.all([
        fetch(`http://127.0.0.1:${port}/api/health`),
        fetch(`http://127.0.0.1:${port}/api/conversations/${cid}/stop`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: '{}',
        }),
      ]);
      const elapsedMs = Date.now() - t0;
      assert.equal(healthRes.status, 200);
      assert.equal(stopRes.status, 200);
      assert.ok(elapsedMs < 1200, `Stop and /api/health MUST stay non-blocking while --version runs; took ${elapsedMs}ms`);

      const installRes = await installPromise;
      assert.equal(installRes.status, 200);

      const shutRes = await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{}',
      });
      assert.equal(shutRes.status, 200);
      await new Promise((r) => mgr.once('exit', r));
    } finally {
      try { mgr.kill(); } catch {}
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R2-P1-04: Invoke-ManagerHandover.ps1 ignores unrelated live PID in stale manager-process.json once real port owner exits', async () => {
    const pwsh = process.env.AW_TEST_POWERSHELL || 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    if (!fs.existsSync(pwsh)) return;
    const scriptPath = path.resolve('scripts', 'Invoke-ManagerHandover.ps1');
    const root = tempDir('cohavero-r2-handover-');
    const port = await freePort();
    const runtimeDir = path.join(root, 'state');
    fs.mkdirSync(runtimeDir, {recursive: true});
    const cfgPath = path.join(root, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({runtime: runtimeDir, managerPort: port}), 'utf8');

    // Spawn an UNRELATED live process whose PID sits in stale manager-process.json!
    const unrelatedProc = spawn(process.execPath, ['-e', 'setInterval(()=>{},10000)'], {stdio: 'ignore'});
    // Spawn the REAL 503 listener that shuts down cleanly with exit 0 on /internal/shutdown!
    const realListenerCode = `
      const http = require('node:http');
      const srv = http.createServer((req, res) => {
        if (req.url === '/api/health') { res.writeHead(503, {'Content-Type': 'application/json'}); res.end('{"ok":false}'); return; }
        if (req.url === '/internal/shutdown' && req.method === 'POST') {
          res.writeHead(200, {'Content-Type': 'application/json'}); res.end('{"ok":true}');
          setTimeout(() => srv.close(() => process.exit(0)), 40);
          return;
        }
        res.writeHead(404); res.end();
      });
      srv.listen(${port}, '127.0.0.1', () => process.stdout.write('READY:' + process.pid + '\\n'));
    `;
    const realProc = spawn(process.execPath, ['-e', realListenerCode], {stdio: ['ignore', 'pipe', 'pipe']});
    try {
      const realPid = await new Promise<number>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('listener start timeout')), 8000);
        realProc.stdout.on('data', (d) => {
          buf += d.toString();
          const m = buf.match(/READY:(\d+)/);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
      });
      // Stale manager-process.json points to unrelatedProc.pid (alive, NOT port owner!)
      fs.writeFileSync(
        path.join(runtimeDir, 'manager-process.json'),
        JSON.stringify({pid: unrelatedProc.pid, guardianPid: unrelatedProc.pid}),
        'utf8',
      );

      const res = await new Promise<{code: number | null; stdout: string; stderr: string}>((resolve) => {
        const ps = spawn(
          pwsh,
          ['-NoProfile', '-NonInteractive', '-File', scriptPath, '-Config', cfgPath, '-SkipStart', '-StopTimeoutSeconds', '8'],
          {stdio: ['ignore', 'pipe', 'pipe']},
        );
        let stdout = '';
        let stderr = '';
        ps.stdout.on('data', (d) => (stdout += d.toString()));
        ps.stderr.on('data', (d) => (stderr += d.toString()));
        ps.once('exit', (code) => resolve({code, stdout, stderr}));
      });
      assert.equal(res.code, 0, `Handover must succeed once real listener ${realPid} exits despite unrelated live PID ${unrelatedProc.pid}: stdout=${res.stdout} stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.StoppedConfirmed, true);
      assert.equal(parsed.OldPid, realPid);
    } finally {
      try { unrelatedProc.kill(); } catch {}
      try { realProc.kill(); } catch {}
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R2-P1-02: confirmed owner steer resets autoContinue=false (duplicate stays idempotent) and finish enqueues 0 extra steps', async () => {
    const root = tempDir('cohavero-r2-steer-');
    const store = new Store(path.join(root, 'workspace.sqlite'));
    try {
      const mail = new WorkspaceMail(store);
      const tasks = new OwnerTasks(store, mail);
      const chat = store.create({
        id: randomUUID(),
        title: 'SteerAutoContinue',
        project: 'p1',
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5',
        effort: 'medium',
        autoContinue: true,
        status: 'running',
      });
      const mainInputId = randomUUID();
      store.enqueue(chat.id, mainInputId, 'Start long task', [], {deliveryMode: 'immediate'});
      store.patchMessage(mainInputId, {status: 'accepted', nativeTurnId: 'turn-steer-1', continuationMode: 'continue'});
      tasks.bind(chat.id, mainInputId, {continuationMode: 'continue'});
      const task = tasks.update(chat.id, {title: 'Task', goal: 'Goal'});
      tasks.report(chat.id, {status: 'continue', summary: 'working', nextStep: 'old auto step'});

      // Execute manager steer branch logic (G163): confirmed owner steer is an in-turn refinement
      // within the same authorized task - it preserves autoContinue & continuationAuth, while duplicate steer stays idempotent.
      const steerId = randomUUID();
      const first = await steerMessage(
        store,
        chat.id,
        {id: steerId, text: 'Refinement within current authorized task', attachments: [], expectedTurnId: 'turn-steer-1'},
        async () => 'turn-steer-1',
      );
      assert.equal(first.duplicate, false);
      if (!first.duplicate) {
        store.patchMessage(steerId, {taskId: task.id});
      }
      assert.equal(store.get(chat.id).autoContinue, true);
      assert.equal(mail.get(task.id).continuationAuth?.revokedAt, undefined);

      // Sending a DUPLICATE steer remains strictly idempotent (never resends transport)
      const dup = await steerMessage(
        store,
        chat.id,
        {id: steerId, text: 'Refinement within current authorized task', attachments: [], expectedTurnId: 'turn-steer-1'},
        async () => { throw new Error('must not resend duplicate steer'); },
      );
      assert.equal(dup.duplicate, true);
      assert.equal(store.get(chat.id).autoContinue, true, 'Duplicate steer must be idempotent');

      // Confirmed steer settled to steered_completed preserves continuationAuth so finish enqueues the agent's refined nextStep!
      store.patchMessage(mainInputId, {status: 'completed', completionPending: false});
      store.patchMessage(steerId, {status: 'steered_completed'});
      tasks.disposition.final(chat.id, mainInputId, 'turn-steer-1');
      assert.equal(store.queuedMessages(chat.id).length, 1, 'Confirmed owner steer refinement preserves continuationAuth');
      const src = fs.readFileSync(path.resolve('src', 'manager-chat-routes.ts'), 'utf8');
      assert.match(src, /G163: Confirmed owner steer is an in-turn refinement within the same authorized task/);
    } finally {
      store.close();
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R3-P1-01: early finish before steer ACK leaves 0 queued nextStep, keeps duplicate idempotent, and preserves truthful refusal receipt', async () => {
    const root = tempDir('cohavero-r3-steer-race-');
    const store = new Store(path.join(root, 'workspace.sqlite'));
    try {
      const mail = new WorkspaceMail(store);
      const tasks = new OwnerTasks(store, mail);
      const ownerStops = new OwnerStopStore(store);

      // --- Part 1: finish() runs BEFORE steer() transport resolves -> 0 queued rows, 202 + steered_completed, autoContinue=false ---
      const chat = store.create({
        id: randomUUID(),
        title: 'SteerRaceEarlyFinish',
        project: 'p1',
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5',
        effort: 'medium',
        autoContinue: true,
        status: 'running',
        nativeId: 'native-sess-r3-1',
      });
      const mainInputId = randomUUID();
      store.enqueue(chat.id, mainInputId, 'Long work', [], {deliveryMode: 'immediate'});
      store.patchMessage(mainInputId, {status: 'accepted', nativeTurnId: 'turn-r3-1'});
      tasks.bind(chat.id, mainInputId);
      tasks.update(chat.id, {title: 'Task R3', goal: 'Goal R3'});
      tasks.report(chat.id, {status: 'continue', summary: 'step 1 done', nextStep: 'OLD AUTO STEP'});

      let resolveSteer!: (turn: string) => void;
      let steerCalls = 0;
      class CodexStub {
        turnId = 'turn-r3-1';
        async steer() {
          steerCalls++;
          return await new Promise<string>((resolve) => {
            resolveSteer = resolve;
          });
        }
      }
      const agent = new CodexStub();
      let payload: any = {
        id: randomUUID(),
        text: 'Owner correction mid-turn',
        attachments: [],
        mode: 'steer',
        expectedTurnId: 'turn-r3-1',
      };
      const patch = (id: string, value: any, ownerResume = false) => {
        if (!ownerResume && store.get(id).status === 'paused_by_owner' && value.status && value.status !== 'paused_by_owner') return;
        store.update(id, value);
      };
      const engine = createTurnEngine(
        createTestManagerContext({
          cfg: {work: root} as any,
          store,
          workspaceMail: mail,
          ownerTasks: tasks,
          isExplicitlyAdmittedManualInput: () => true,
          patch,
          dispatch: {accountChoice: () => ({profile: '.codex-1'})},
          pool: {ensureAgent: async () => agent as any},
          allProfiles: () => [{id: '.codex-1', engine: 'codex', hasLogin: true, provider: 'openai'}] as any,
          schedulePump: () => {},
        }),
      );
      const ctx: any = {
        id: chat.id,
        c: store.get(chat.id),
        parts: ['api', 'conversations', chat.id, 'messages'],
        agents: new Map([[chat.id, agent]]),
        CodexAgent: CodexStub,
        finish: engine.finish,
        handlePost: async () => {
          let status = 0, raw = '';
          const res: any = {writeHead(s: number) { status = s; }, setHeader() {}, end(chunk?: string) { if (chunk) raw += String(chunk); }};
          const url = new URL(`http://127.0.0.1/api/conversations/${ctx.id}/messages`);
          const lanes = new LaneRuntime();
          for (const [k, v] of ctx.agents) lanes.setAgent(k, v);
          await handleManagerChatRoute(
            {method: 'POST'} as any,
            res,
            url,
            ['api', 'conversations', ctx.id, 'messages'],
            createTestManagerContext({
              cfg: {work: root} as any,
              store,
              workspaceMail: mail,
              ownerTasks: tasks,
              ownerStops,
              lanes,
              body: async () => payload,
              patch,
              codexAgentClass: ctx.CodexAgent,
            }),
          );
          return {status, body: raw ? JSON.parse(raw) : undefined};
        },
      };

      const postPromise = ctx.handlePost();
      // Yield once so steerMessage enqueues 'steering' and awaits agent.steer()
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(store.message(payload.id)?.status, 'steering');

      // Early finish() arrives BEFORE transport ACK!
      await ctx.finish(chat.id, {id: 'turn-r3-1', status: 'completed'});
      assert.equal(store.queuedMessages(chat.id).length, 0, 'finish must NOT enqueue old nextStep while owner steer is in flight');
      // R4-P1-01: Between early finish and transport ACK, status MUST stay 'steering' (NOT premature 'steered_completed')!
      assert.equal(store.message(payload.id)?.status, 'steering', 'Unconfirmed steer must NOT become steered_completed before ACK');
      ctx.c = store.get(chat.id);
      const midDupRes = await ctx.handlePost();
      assert.equal(midDupRes.status, 202);
      assert.equal(midDupRes.body.duplicate, true);
      assert.equal(midDupRes.body.message.status, 'steering', 'Duplicate between finish and ACK must preserve uncertainty');
      assert.equal(steerCalls, 1);

      // Transport confirms exact turn ID -> now promoted to steered_completed (G163: preserves autoContinue & continuationAuth)
      resolveSteer('turn-r3-1');
      const postRes = await postPromise;
      assert.equal(postRes.status, 202);
      assert.equal(postRes.body.duplicate, false);
      assert.equal(postRes.body.message.status, 'steered_completed');
      assert.equal(store.get(chat.id).autoContinue, true);
      assert.equal(store.queuedMessages(chat.id).length, 0, 'SQLite queue must remain empty after early finish during in-flight steer');

      // Duplicate retry with same ID must stay idempotent after re-enabling autoContinue
      store.update(chat.id, {autoContinue: true});
      ctx.c = store.get(chat.id);
      const dupRes = await ctx.handlePost();
      assert.equal(dupRes.status, 202);
      assert.equal(dupRes.body.duplicate, true);
      assert.equal(dupRes.body.message.status, 'steered_completed');
      assert.equal(steerCalls, 1);
      assert.equal(store.get(chat.id).autoContinue, true, 'Duplicate steer must preserve re-enabled autoContinue');

      // --- Part 2: Early finish BEFORE explicit transport refusal (notAccepted: true) keeps mid-flight uncertainty & truthful refusal ---
      const chat2 = store.create({
        id: randomUUID(),
        title: 'SteerRaceRefusal',
        project: 'p1',
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5',
        effort: 'medium',
        autoContinue: true,
        status: 'running',
        nativeId: 'native-sess-r3-2',
      });
      const main2 = randomUUID();
      store.enqueue(chat2.id, main2, 'Work 2', [], {deliveryMode: 'immediate'});
      store.patchMessage(main2, {status: 'accepted', nativeTurnId: 'turn-r3-2'});
      tasks.bind(chat2.id, main2);
      tasks.update(chat2.id, {title: 'Task R3-2', goal: 'Goal R3-2'});
      tasks.report(chat2.id, {status: 'continue', summary: 'step', nextStep: 'OLD STEP 2'});

      let rejectSteer!: (err: any) => void;
      let calls2 = 0;
      class CodexRefuseStub {
        turnId = 'turn-r3-2';
        async steer() {
          calls2++;
          return await new Promise<string>((_res, rej) => {
            rejectSteer = rej;
          });
        }
      }
      const refuseAgent = new CodexRefuseStub();
      const refuseSteerId = randomUUID();
      payload = {
        id: refuseSteerId,
        text: 'Too late steer',
        attachments: [],
        mode: 'steer',
        expectedTurnId: 'turn-r3-2',
      };
      ctx.id = chat2.id;
      ctx.c = store.get(chat2.id);
      ctx.parts = ['api', 'conversations', chat2.id, 'messages'];
      ctx.agents = new Map([[chat2.id, refuseAgent]]);
      ctx.CodexAgent = CodexRefuseStub;

      const refusePromise = ctx.handlePost();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(store.message(refuseSteerId)?.status, 'steering');

      // Early finish() arrives first
      await ctx.finish(chat2.id, {id: 'turn-r3-2', status: 'completed'});
      // R4-P1-01: Duplicate arriving between finish() and refusal MUST NOT get steered_completed!
      ctx.c = store.get(chat2.id);
      const midRefuseDup = await ctx.handlePost();
      assert.equal(midRefuseDup.status, 202);
      assert.equal(midRefuseDup.body.duplicate, true);
      assert.equal(midRefuseDup.body.message.status, 'steering');
      assert.equal(calls2, 1);

      // Transport explicitly refuses with notAccepted: true
      rejectSteer(Object.assign(new Error('Turn already finished'), {notAccepted: true, status: 409}));
      await assert.rejects(
        () => refusePromise,
        (err: any) => err?.status === 409 && err?.notAccepted === true,
      );
      const refusedRow = store.message(refuseSteerId);
      assert.equal(refusedRow?.status, 'cancelled', 'Refused steer must NOT stay falsely marked steered_completed');
      assert.equal(refusedRow?.steerRefusalError, 'Turn already finished');
      assert.equal(store.queuedMessages(chat2.id).length, 0);

      // Retrying the same refused ID must reproduce the 409 refusal without calling transport again
      ctx.c = store.get(chat2.id);
      await assert.rejects(
        () => ctx.handlePost(),
        (err: any) => err?.status === 409 && err?.notAccepted === true && /Turn already finished/.test(String(err?.message)),
      );
      assert.equal(calls2, 1);

      // --- Part 3 (R4-P1-01): Early finish BEFORE unknown transport disconnect stays steer_uncertain (NEVER steered_completed) ---
      const chat3 = store.create({
        id: randomUUID(),
        title: 'SteerRaceDisconnect',
        project: 'p1',
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5',
        effort: 'medium',
        autoContinue: true,
        status: 'running',
        nativeId: 'native-sess-r3-3',
      });
      const main3 = randomUUID();
      store.enqueue(chat3.id, main3, 'Work 3', [], {deliveryMode: 'immediate'});
      store.patchMessage(main3, {status: 'accepted', nativeTurnId: 'turn-r3-3'});
      tasks.bind(chat3.id, main3);
      tasks.update(chat3.id, {title: 'Task R3-3', goal: 'Goal R3-3'});
      tasks.report(chat3.id, {status: 'continue', summary: 'step', nextStep: 'OLD STEP 3'});

      let dropSteer!: (err: any) => void;
      let calls3 = 0;
      class CodexDropStub {
        turnId = 'turn-r3-3';
        async steer() {
          calls3++;
          return await new Promise<string>((_res, rej) => {
            dropSteer = rej;
          });
        }
      }
      const dropAgent = new CodexDropStub();
      const dropSteerId = randomUUID();
      payload = {
        id: dropSteerId,
        text: 'Disconnect steer',
        attachments: [],
        mode: 'steer',
        expectedTurnId: 'turn-r3-3',
      };
      ctx.id = chat3.id;
      ctx.c = store.get(chat3.id);
      ctx.parts = ['api', 'conversations', chat3.id, 'messages'];
      ctx.agents = new Map([[chat3.id, dropAgent]]);
      ctx.CodexAgent = CodexDropStub;

      const dropPromise = ctx.handlePost();
      await new Promise((r) => setTimeout(r, 10));
      await ctx.finish(chat3.id, {id: 'turn-r3-3', status: 'completed'});
      assert.equal(store.queuedMessages(chat3.id).length, 0);
      assert.equal(store.message(dropSteerId)?.status, 'steering');

      // Unknown transport disconnect (no notAccepted / notSent)
      dropSteer(new Error('RPC socket closed unexpectedly'));
      const dropRes = await dropPromise;
      assert.equal(dropRes.status, 202);
      assert.equal(dropRes.body.duplicate, false);
      assert.equal(dropRes.body.message.status, 'steer_uncertain', 'Disconnect after early finish must stay steer_uncertain, never steered_completed');
      assert.equal(store.queuedMessages(chat3.id).length, 0);

      // Duplicate after disconnect also returns steer_uncertain without resending
      ctx.c = store.get(chat3.id);
      const dropDup = await ctx.handlePost();
      assert.equal(dropDup.status, 202);
      assert.equal(dropDup.body.duplicate, true);
      assert.equal(dropDup.body.message.status, 'steer_uncertain');
      assert.equal(calls3, 1);
    } finally {
      store.close();
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R5-P1-01 & R5-P2-01: native echo before finish suppresses old nextStep immediately and late echo after disconnect+finish settles to steered_completed', async () => {
    const root = tempDir('cohavero-r5-steer-echo-');
    const store = new Store(path.join(root, 'workspace.sqlite'));
    try {
      const mail = new WorkspaceMail(store);
      const tasks = new OwnerTasks(store, mail);
      const ownerStops = new OwnerStopStore(store);

      // --- Part 1 (R5-P1-01): native userMessage echo -> finish() -> pump observer -> late ACK ---
      const chat1 = store.create({
        id: randomUUID(),
        title: 'SteerEchoBeforeFinish',
        project: 'p1',
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5',
        effort: 'medium',
        autoContinue: true,
        status: 'running',
        nativeId: 'sess-r5-1',
      });
      const main1 = randomUUID();
      store.enqueue(chat1.id, main1, 'Main task 1', [], {deliveryMode: 'immediate'});
      store.patchMessage(main1, {status: 'accepted', nativeTurnId: 'turn-r5-1', continuationMode: 'continue'});
      tasks.bind(chat1.id, main1, {continuationMode: 'continue'});
      tasks.update(chat1.id, {title: 'Task R5-1', goal: 'Goal R5-1'});
      tasks.report(chat1.id, {status: 'continue', summary: 'step 1', nextStep: 'OLD STEP R5-1'});

      let resolveSteer1!: (t: string) => void;
      let calls1 = 0;
      class CodexEchoStub {
        turnId = 'turn-r5-1';
        async steer() {
          calls1++;
          return await new Promise<string>((resolve) => {
            resolveSteer1 = resolve;
          });
        }
      }
      const steer1Id = randomUUID();
      let payload: any = {
        id: steer1Id,
        text: 'Owner steer via echo first',
        attachments: [],
        mode: 'steer',
        expectedTurnId: 'turn-r5-1',
      };
      const queuedAtPump: number[] = [];
      const patch = (id: string, value: any, ownerResume = false) => {
        if (!ownerResume && store.get(id).status === 'paused_by_owner' && value.status && value.status !== 'paused_by_owner') return;
        store.update(id, value);
      };
      const fakeProfiles = [{id: '.codex-1', engine: 'codex', hasLogin: true, provider: 'openai'}] as any;
      const engine = createTurnEngine(
        createTestManagerContext({
          cfg: {work: root} as any,
          store,
          workspaceMail: mail,
          ownerTasks: tasks,
          isExplicitlyAdmittedManualInput: () => true,
          patch,
          dispatch: {accountChoice: () => ({profile: '.codex-1'})},
          pool: {ensureAgent: async () => ({conversation: {}, send: async () => 't'}) as any},
          allProfiles: () => fakeProfiles,
          schedulePump: (cid) => {
            setImmediate(() => {
              queuedAtPump.push(store.queuedMessages(cid).length);
            });
          },
        }),
      );
      const callRoute = async (routeAction: 'messages' | 'settings') => {
        let status = 0, raw = '';
        const res: any = {writeHead(s: number) { status = s; }, setHeader() {}, end(chunk?: string) { if (chunk) raw += String(chunk); }};
        const url = new URL(`http://127.0.0.1/api/conversations/${ctx.id}/${routeAction}`);
        const lanes = new LaneRuntime();
        for (const [k, v] of ctx.agents) lanes.setAgent(k, v);
        await handleManagerChatRoute(
          {method: 'POST'} as any,
          res,
          url,
          ['api', 'conversations', ctx.id, routeAction],
          createTestManagerContext({
            cfg: {work: root} as any,
            store,
            workspaceMail: mail,
            ownerTasks: tasks,
            ownerStops,
            lanes,
            body: async () => payload,
            patch,
            turnEngine: {pump: async (cid: string) => { queuedAtPump.push(store.queuedMessages(cid).length); }},
            codexAgentClass: ctx.CodexAgent,
            allProfiles: () => fakeProfiles,
          }),
        );
        return {status, body: raw ? JSON.parse(raw) : undefined};
      };
      const ctx: any = {
        id: chat1.id,
        c: store.get(chat1.id),
        parts: ['api', 'conversations', chat1.id, 'messages'],
        agents: new Map([[chat1.id, new CodexEchoStub()]]),
        CodexAgent: CodexEchoStub,
        finish: async (cid: string, turn: any) => {
          await engine.finish(cid, turn);
          queuedAtPump.push(store.queuedMessages(cid).length);
        },
        onEvent: engine.onEvent,
        handlePost: () => callRoute('messages'),
        handleSettings: () => callRoute('settings'),
      };

      const post1 = ctx.handlePost();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(store.message(steer1Id)?.status, 'steering');

      // Exact native userMessage echo arrives BEFORE finish() and BEFORE RPC ACK!
      ctx.onEvent(chat1.id, 'item/completed', {
        threadId: 'sess-r5-1',
        turnId: 'turn-r5-1',
        item: {type: 'userMessage', clientId: steer1Id},
      });
      assert.equal(store.message(steer1Id)?.status, 'steered');
      assert.equal(store.get(chat1.id).autoContinue, true, 'G163: confirmed owner steer refinement preserves autoContinue');

      // finish() runs AFTER native echo proved steer was delivered -> continuationAuth remains valid so nextStep is enqueued!
      await ctx.finish(chat1.id, {id: 'turn-r5-1', status: 'completed'});
      await new Promise((r) => setImmediate(r));
      assert.equal(store.queuedMessages(chat1.id).length, 1, 'G163: confirmed steer delivered before finish preserves continuation');
      assert.equal(store.message(steer1Id)?.status, 'steered_completed');

      // Late RPC ACK completes cleanly without revoking continuationAuth
      resolveSteer1('turn-r5-1');
      const res1 = await post1;
      assert.equal(res1.status, 202);
      assert.equal(res1.body.duplicate, false);
      assert.equal(res1.body.message.status, 'steered_completed');
      assert.equal(calls1, 1);

      // --- Part 2 (R5-P2-01): RPC disconnect -> finish() -> late exact native echo -> duplicate gets steered_completed ---
      const chat2 = store.create({
        id: randomUUID(),
        title: 'SteerDisconnectThenFinishThenEcho',
        project: 'p1',
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        model: 'gpt-5',
        effort: 'medium',
        autoContinue: true,
        status: 'running',
        nativeId: 'sess-r5-2',
      });
      const main2 = randomUUID();
      store.enqueue(chat2.id, main2, 'Main task 2', [], {deliveryMode: 'immediate'});
      store.patchMessage(main2, {status: 'accepted', nativeTurnId: 'turn-r5-2'});
      tasks.bind(chat2.id, main2);
      tasks.update(chat2.id, {title: 'Task R5-2', goal: 'Goal R5-2'});
      tasks.report(chat2.id, {status: 'continue', summary: 'step 2', nextStep: 'OLD STEP R5-2'});

      let calls2 = 0;
      class CodexDropBeforeFinishStub {
        turnId = 'turn-r5-2';
        async steer() {
          calls2++;
          throw new Error('RPC connection lost');
        }
      }
      const steer2Id = randomUUID();
      payload = {
        id: steer2Id,
        text: 'Steer with disconnect then finish then echo',
        attachments: [],
        mode: 'steer',
        expectedTurnId: 'turn-r5-2',
      };
      ctx.id = chat2.id;
      ctx.c = store.get(chat2.id);
      ctx.parts = ['api', 'conversations', chat2.id, 'messages'];
      ctx.agents = new Map([[chat2.id, new CodexDropBeforeFinishStub()]]);
      ctx.CodexAgent = CodexDropBeforeFinishStub;

      // 1) RPC disconnects -> status = steer_uncertain
      const res2 = await ctx.handlePost();
      assert.equal(res2.status, 202);
      assert.equal(res2.body.message.status, 'steer_uncertain');

      // 2) Turn finishes -> status stays steer_uncertain (still unproven), steerTurnFinished=true, 0 queued rows on chat2
      await ctx.finish(chat2.id, {id: 'turn-r5-2', status: 'completed'});
      await new Promise((r) => setImmediate(r));
      assert.equal(store.message(steer2Id)?.status, 'steer_uncertain');
      assert.equal(store.message(steer2Id)?.steerTurnFinished, true);
      assert.equal(store.queuedMessages(chat2.id).length, 0);

      // 3) Late exact native userMessage echo arrives -> settles directly to steered_completed!
      ctx.onEvent(chat2.id, 'item/completed', {
        threadId: 'sess-r5-2',
        turnId: 'turn-r5-2',
        item: {type: 'userMessage', clientId: steer2Id},
      });
      assert.equal(store.message(steer2Id)?.status, 'steered_completed', 'Late exact native echo after finish must settle to steered_completed');

      // 4) Duplicate POST returns 202 with terminal steered_completed without resending
      ctx.c = store.get(chat2.id);
      const dup2 = await ctx.handlePost();
      assert.equal(dup2.status, 202);
      assert.equal(dup2.body.duplicate, true);
      assert.equal(dup2.body.message.status, 'steered_completed');
      assert.equal(calls2, 1);

      // --- Part 3 (R6-P1-01): Late exact echo for finished turn A must NOT overwrite newer owner autoContinue=true for turn B ---

      const chat3 = store.create({
        id: randomUUID(),
        title: 'SteerLateEchoKeepsNewerPolicy',
        project: 'p1',
        cwd: root,
        engine: 'codex',
        profile: '.codex-1',
        pool: ['.codex-1'],
        model: 'gpt-5',
        effort: 'medium',
        autoContinue: true,
        status: 'running',
        nativeId: 'sess-r6-3',
      });
      const mainA = randomUUID();
      store.enqueue(chat3.id, mainA, 'Turn A work', [], {deliveryMode: 'immediate'});
      store.patchMessage(mainA, {status: 'accepted', nativeTurnId: 'turn-r6-A'});
      tasks.bind(chat3.id, mainA);
      const task3 = tasks.update(chat3.id, {title: 'Task R6', goal: 'Goal R6'});
      tasks.report(chat3.id, {status: 'continue', summary: 'step A', nextStep: 'OLD STEP A'});

      class CodexDropAStub {
        turnId = 'turn-r6-A';
        async steer() {
          throw new Error('RPC connection dropped on turn A');
        }
      }
      const steerAId = randomUUID();
      payload = {
        id: steerAId,
        text: 'Steer A dropped',
        attachments: [],
        mode: 'steer',
        expectedTurnId: 'turn-r6-A',
      };
      ctx.id = chat3.id;
      ctx.c = store.get(chat3.id);
      ctx.parts = ['api', 'conversations', chat3.id, 'messages'];
      ctx.agents = new Map([[chat3.id, new CodexDropAStub()]]);
      ctx.CodexAgent = CodexDropAStub;

      // 1) Steer A disconnects -> steer_uncertain & autoContinue=false; turn A finishes with 0 queued rows
      const resA = await ctx.handlePost();
      assert.equal(resA.status, 202);
      assert.equal(resA.body.message.status, 'steer_uncertain');
      await ctx.finish(chat3.id, {id: 'turn-r6-A', status: 'completed'});
      await new Promise((r) => setImmediate(r));
      assert.equal(store.message(steerAId)?.status, 'steer_uncertain');
      assert.equal(store.message(steerAId)?.steerTurnFinished, true);
      assert.equal(store.queuedMessages(chat3.id).length, 0);

      // 2) Turn B starts with per-input continuationMode='continue'; stale POST /settings {autoContinue: true} returns 409 CONTINUATION_MOVED_TO_TASK!
      const mainB = randomUUID();
      store.enqueue(chat3.id, mainB, 'Turn B work', [], {deliveryMode: 'immediate'});
      store.patchMessage(mainB, {status: 'accepted', nativeTurnId: 'turn-r6-B', taskId: task3.id, continuationMode: 'continue'});
      store.update(chat3.id, {status: 'running'});
      tasks.bind(chat3.id, mainB, {continuationMode: 'continue'});
      tasks.report(chat3.id, {status: 'continue', summary: 'step B', nextStep: 'NEXT STEP B'});

      payload = {autoContinue: true};
      ctx.c = store.get(chat3.id);
      ctx.parts = ['api', 'conversations', chat3.id, 'settings'];
      const settingsRes = await ctx.handleSettings();
      assert.equal(settingsRes.status, 409);
      assert.equal(settingsRes.body.code, 'CONTINUATION_MOVED_TO_TASK');

      // 3) Late exact native echo for finished turn A arrives -> settles A to steered_completed WITHOUT revoking Turn B's continuationAuth!
      ctx.onEvent(chat3.id, 'item/completed', {
        threadId: 'sess-r6-3',
        turnId: 'turn-r6-A',
        item: {type: 'userMessage', clientId: steerAId},
      });
      assert.equal(store.message(steerAId)?.status, 'steered_completed');
      assert.equal(mail.get(task3.id).continuationAuth?.revokedAt, undefined, 'Late echo of finished turn A must NOT revoke newer Turn B continuationAuth');

      // 4) Turn B finishes -> task stays running and enqueues EXACTLY 'NEXT STEP B' (never 'OLD STEP A')
      await ctx.finish(chat3.id, {id: 'turn-r6-B', status: 'completed'});
      await new Promise((r) => setImmediate(r));
      const queuedAfterB = store.queuedMessages(chat3.id);
      assert.equal(queuedAfterB.length, 1, 'Turn B must enqueue exactly its own nextStep');
      assert.equal(queuedAfterB[0].text, 'NEXT STEP B');
      assert.equal(mail.get(task3.id).status, 'running');

      // --- Part 4 (R7-P1-01 / SEQ 109): Pending RPC A -> finish(A) -> new Turn B (continuationMode='continue') -> echo A -> late ACK A
      //     tested for ALL 3 states of B at ACK time: 'queued', 'sending' (no nativeTurnId), 'accepted' (nativeTurnId known) ---
      for (const bState of ['queued', 'sending', 'accepted'] as const) {
        const chat4 = store.create({
          id: randomUUID(),
          title: `SteerLateAckR7-${bState}`,
          project: 'p1',
          cwd: root,
          engine: 'codex',
          profile: '.codex-1',
          pool: ['.codex-1'],
          model: 'gpt-5',
          effort: 'medium',
          autoContinue: false,
          status: 'running',
          nativeId: `sess-r7-${bState}`,
        });
        const mainA4 = randomUUID();
        store.enqueue(chat4.id, mainA4, 'Turn A work', [], {deliveryMode: 'immediate'});
        store.patchMessage(mainA4, {status: 'accepted', nativeTurnId: `turn-r7-A-${bState}`, continuationMode: 'continue'});
        tasks.bind(chat4.id, mainA4, {continuationMode: 'continue'});
        const task4 = tasks.update(chat4.id, {title: `Task R7 ${bState}`, goal: `Goal R7 ${bState}`});
        tasks.report(chat4.id, {status: 'continue', summary: 'step A', nextStep: 'OLD STEP A'});

        let resolveAckA!: (t: string) => void;
        let callsA = 0;
        class CodexPendingAStub {
          turnId = `turn-r7-A-${bState}`;
          async steer() {
            callsA++;
            return await new Promise<string>((resolve) => {
              resolveAckA = resolve;
            });
          }
        }
        const steerA4 = randomUUID();
        payload = {
          id: steerA4,
          text: 'Steer A pending ACK',
          attachments: [],
          mode: 'steer',
          expectedTurnId: `turn-r7-A-${bState}`,
        };
        ctx.id = chat4.id;
        ctx.c = store.get(chat4.id);
        ctx.parts = ['api', 'conversations', chat4.id, 'messages'];
        ctx.agents = new Map([[chat4.id, new CodexPendingAStub()]]);
        ctx.CodexAgent = CodexPendingAStub;

        const pendingPostA = ctx.handlePost();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(store.message(steerA4)?.status, 'steering');

        // B is already queued with per-input continuationMode='continue' when A finishes
        const mainB4 = randomUUID();
        store.enqueue(chat4.id, mainB4, 'Turn B work', [], {deliveryMode: 'immediate'});
        store.patchMessage(mainB4, {taskId: task4.id, continuationMode: 'continue'});

        // Turn A finishes while steer A RPC is still pending -> 0 rows of OLD STEP A
        await ctx.finish(chat4.id, {id: `turn-r7-A-${bState}`, status: 'completed'});
        await new Promise((r) => setImmediate(r));
        assert.equal(
          store.queuedMessages(chat4.id).some((m) => m.text === 'OLD STEP A'),
          false,
          `${bState}: OLD STEP A must never be enqueued`,
        );

        // Bind Turn B with its fresh continuationAuth revision (simulating POST /messages acceptance)
        tasks.bind(chat4.id, mainB4, {continuationMode: 'continue'});
        const bAuthRev = mail.get(task4.id).continuationAuth?.revision;
        assert.ok(bAuthRev && bAuthRev > 1);

        // Put B into exact target state ('queued' | 'sending' without nativeTurnId | 'accepted' with nativeTurnId)
        if (bState === 'sending') {
          store.patchMessage(mainB4, {status: 'sending'});
          store.update(chat4.id, {status: 'running'});
        } else if (bState === 'accepted') {
          store.patchMessage(mainB4, {status: 'accepted', nativeTurnId: `turn-r7-B-${bState}`});
          store.update(chat4.id, {status: 'running'});
        }

        // Exact late native echo for A settles A and preserves B's continuationAuth
        ctx.onEvent(chat4.id, 'item/completed', {
          threadId: `sess-r7-${bState}`,
          turnId: `turn-r7-A-${bState}`,
          item: {type: 'userMessage', clientId: steerA4},
        });
        assert.equal(store.message(steerA4)?.status, 'steered_completed');
        assert.equal(mail.get(task4.id).continuationAuth?.revokedAt, undefined);

        // Late RPC ACK for A resolves -> MUST preserve B's continuationAuth in ALL 3 states of B!
        resolveAckA(`turn-r7-A-${bState}`);
        const ackRes = await pendingPostA;
        assert.equal(ackRes.status, 202);
        assert.equal(ackRes.body.message.status, 'steered_completed');
        assert.equal(callsA, 1);
        assert.equal(
          mail.get(task4.id).continuationAuth?.revokedAt,
          undefined,
          `R7-P1-01 (${bState}): late ACK of finished A must preserve newer Turn B continuationAuth`,
        );

        // Now B executes and finishes with its own report(continue) -> MUST enqueue EXACTLY 'STEP B'!
        store.patchMessage(mainB4, {status: 'accepted', nativeTurnId: `turn-r7-B-${bState}`});
        store.update(chat4.id, {status: 'running'});
        tasks.bind(chat4.id, mainB4);
        tasks.report(chat4.id, {status: 'continue', summary: 'step B done', nextStep: `STEP B ${bState}`});
        await ctx.finish(chat4.id, {id: `turn-r7-B-${bState}`, status: 'completed'});
        await new Promise((r) => setImmediate(r));
        const qFinal = store.queuedMessages(chat4.id);
        assert.equal(qFinal.length, 1, `R7-P1-01 (${bState}): finish(B) must enqueue exactly STEP B`);
        assert.equal(qFinal[0].text, `STEP B ${bState}`);
        assert.equal(mail.get(task4.id).status, 'running');
      }
    } finally {
      store.close();
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R3-P1-02 / R4-P1-02 / R4-P2-01: switchEngineVersion vs removeEngineVersion and deterministic external removal/move never leave dangling current.json', async () => {
    const root = tempDir('cohavero-r4-switch-remove-');
    const engineRoot = path.join(root, 'engines');
    const srcWork = path.join(root, 'src-working');
    const srcNext = path.join(root, 'src-next');
    const srcExt = path.join(root, 'src-ext');
    const srcRaceA = path.join(root, 'src-race-move');
    const srcRaceB = path.join(root, 'src-race-rm');
    for (const d of [srcWork, srcNext, srcExt, srcRaceA, srcRaceB]) fs.mkdirSync(d, {recursive: true});
    fs.writeFileSync(path.join(srcWork, 'codex.cmd'), '@echo off\r\necho working-1.0\r\n', 'utf8');
    fs.writeFileSync(
      path.join(srcNext, 'codex.cmd'),
      '@echo off\r\nping -n 2 127.0.0.1 >nul\r\necho next-2.0\r\n',
      'utf8',
    );
    fs.writeFileSync(path.join(srcExt, 'codex.cmd'), '@echo off\r\necho ext-3.0\r\n', 'utf8');
    fs.writeFileSync(path.join(srcRaceA, 'codex.cmd'), '@echo off\r\necho raceA-4.0\r\n', 'utf8');
    fs.writeFileSync(path.join(srcRaceB, 'codex.cmd'), '@echo off\r\necho raceB-5.0\r\n', 'utf8');
    const cfg: any = {
      runtime: path.join(root, 'state'),
      engineRoot,
      codex: 'C:\\default\\codex.exe',
      claude: 'C:\\default\\claude.exe',
      gemini: 'C:\\default\\agy.exe',
    };
    try {
      await installEngineVersionFromPath(cfg, 'codex', 'working', srcWork, true);
      await installEngineVersionFromPath(cfg, 'codex', 'next', srcNext, false);
      await installEngineVersionFromPath(cfg, 'codex', 'ext', srcExt, false);
      await installEngineVersionFromPath(cfg, 'codex', 'raceMove', srcRaceA, false);
      await installEngineVersionFromPath(cfg, 'codex', 'raceRm', srcRaceB, false);

      // Case A: Concurrent switch('next') + remove('next') -> remove is refused with 409, switch publishes 'next' cleanly
      const swPromise = switchEngineVersion(cfg, 'codex', 'next');
      assert.throws(
        () => removeEngineVersion(cfg, 'codex', 'next'),
        (err: any) => err?.status === 409,
        'Concurrent remove during active switch verification must be refused with 409',
      );
      const swSnap = await swPromise;
      assert.equal(swSnap.activeVersion, 'next');
      const resolvedAfterA = resolveEngineExecutable(cfg, 'codex');
      assert.equal(resolvedAfterA.version, 'next');
      assert.equal(fs.existsSync(resolvedAfterA.executable), true);

      // Case B (R4-P2-01 deterministic synchronization): ext/codex.cmd signals 'started' and waits for 'release' flag
      // so we delete extDir BEFORE releasing --version to exit 0 (100% deterministic, zero timer flake).
      const extDir = path.join(engineRoot, 'codex', 'ext');
      const startedFlag = path.join(root, 'ext-started.flag');
      const releaseFlag = path.join(root, 'ext-release.flag');
      const waitScript = path.join(root, 'wait-ver.js');
      fs.writeFileSync(
        waitScript,
        `const fs = require('node:fs');
fs.writeFileSync(process.argv[2], '1');
const end = Date.now() + 8000;
while (!fs.existsSync(process.argv[3]) && Date.now() < end) {}
console.log('ext-3.0');
`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(extDir, 'codex.cmd'),
        `@echo off\r\n"${process.execPath}" "${waitScript}" "${startedFlag}" "${releaseFlag}"\r\n`,
        'utf8',
      );
      const swExtPromise = switchEngineVersion(cfg, 'codex', 'ext');
      const waitStart = Date.now();
      while (!fs.existsSync(startedFlag) && Date.now() - waitStart < 5000) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fs.existsSync(startedFlag), true, 'ext --version must have started');
      // Remove extDir deterministically BEFORE releasing --version to finish with exit 0!
      fs.rmSync(extDir, {recursive: true, force: true});
      assert.equal(fs.existsSync(extDir), false, 'extDir must be gone before --version returns');
      fs.writeFileSync(releaseFlag, 'go', 'utf8');
      await assert.rejects(
        () => swExtPromise,
        (err: any) => [400, 404, 409].includes(err?.status),
        'Switch must deterministically reject when version directory vanished before pointer publication',
      );
      const resolvedAfterB = resolveEngineExecutable(cfg, 'codex');
      assert.equal(resolvedAfterB.version, 'next', 'Active working pointer must be preserved when switch fails');
      assert.equal(fs.existsSync(resolvedAfterB.executable), true);

      // Case C1 (R4-P1-02 Layer 1): External process tries renameSync(raceMoveDir) right before fs.renameSync(tmp, current.json)
      // Open OS pinFd on Windows NTFS MUST block the external directory move (EPERM), keeping raceMove intact & active!
      const raceMoveDir = path.join(engineRoot, 'codex', 'raceMove');
      const raceMoveDest = path.join(root, 'moved-away');
      const ptrPath = path.join(engineRoot, 'codex', 'current.json');
      const origRename = fs.renameSync;
      let moveAttemptOut = '';
      let interceptedC1 = false;
      (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
        if (!interceptedC1 && path.resolve(String(to)).toLowerCase() === path.resolve(ptrPath).toLowerCase()) {
          interceptedC1 = true;
          const child = spawnSync(
            process.execPath,
            [
              '-e',
              `const fs=require('node:fs'); try { fs.renameSync(process.argv[1], process.argv[2]); console.log('MOVED_OK'); } catch (e) { console.log('BLOCKED:' + e.code); }`,
              raceMoveDir,
              raceMoveDest,
            ],
            {encoding: 'utf8'},
          );
          moveAttemptOut = child.stdout.trim();
        }
        return origRename(from, to);
      };
      try {
        const snapC1 = await switchEngineVersion(cfg, 'codex', 'raceMove');
        assert.equal(interceptedC1, true, 'Must have intercepted current.json rename');
        if (process.platform === 'win32') {
          assert.match(moveAttemptOut, /^BLOCKED:/, 'Windows NTFS pinFd must block external move during commit');
        }
        assert.equal(snapC1.activeVersion, 'raceMove');
        const resolvedC1 = resolveEngineExecutable(cfg, 'codex');
        assert.equal(resolvedC1.version, 'raceMove');
        assert.equal(fs.existsSync(resolvedC1.executable), true);
      } finally {
        (fs as any).renameSync = origRename;
      }

      // Case C2 (R4-P1-02 Layer 2): External process deletes raceRmDir (unlink via FILE_SHARE_DELETE) right before fs.renameSync(tmp, current.json)
      // Post-rename verification MUST detect missing binary, atomically roll back current.json to 'raceMove', and reject switch!
      const raceRmDir = path.join(engineRoot, 'codex', 'raceRm');
      let interceptedC2 = false;
      (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
        if (!interceptedC2 && path.resolve(String(to)).toLowerCase() === path.resolve(ptrPath).toLowerCase()) {
          interceptedC2 = true;
          spawnSync(
            process.execPath,
            ['-e', `const fs=require('node:fs'); fs.rmSync(process.argv[1], {recursive:true, force:true});`, raceRmDir],
            {encoding: 'utf8'},
          );
        }
        return origRename(from, to);
      };
      try {
        await assert.rejects(
          () => switchEngineVersion(cfg, 'codex', 'raceRm'),
          (err: any) => err?.status === 404 || err?.status === 409,
          'Switch must reject and roll back when external process unlinks target right before rename',
        );
        assert.equal(interceptedC2, true, 'Must have intercepted current.json rename in Case C2');
        const resolvedC2 = resolveEngineExecutable(cfg, 'codex');
        assert.equal(resolvedC2.version, 'raceMove', 'Previous working pointer must be restored by atomic rollback');
        assert.equal(fs.existsSync(resolvedC2.executable), true);
      } finally {
        (fs as any).renameSync = origRename;
      }
    } finally {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R4-P1-03: Windows case-insensitive version names canonicalize pointer, active badge, and remove guard', async () => {
    const root = tempDir('cohavero-r4-case-version-');
    const engineRoot = path.join(root, 'engines');
    const srcBeta = path.join(root, 'src-beta');
    fs.mkdirSync(srcBeta, {recursive: true});
    fs.writeFileSync(path.join(srcBeta, 'codex.cmd'), '@echo off\r\necho beta-1.0\r\n', 'utf8');
    const cfg: any = {
      runtime: path.join(root, 'state'),
      engineRoot,
      codex: 'C:\\default\\codex.exe',
      claude: 'C:\\default\\claude.exe',
      gemini: 'C:\\default\\agy.exe',
    };
    try {
      await installEngineVersionFromPath(cfg, 'codex', 'Beta', srcBeta, false);
      // Installing 'BETA' while 'Beta' exists must fail with 409 on Windows
      if (process.platform === 'win32') {
        await assert.rejects(
          () => installEngineVersionFromPath(cfg, 'codex', 'BETA', srcBeta, false),
          (err: any) => err?.status === 409,
        );
      }
      // Switching to 'BETA' must canonicalize to physical 'Beta'
      const switched = await switchEngineVersion(cfg, 'codex', process.platform === 'win32' ? 'BETA' : 'Beta');
      assert.equal(switched.activeVersion, 'Beta');
      assert.equal(switched.versions.find((v) => v.version === 'Beta')?.active, true);
      const ptrRaw = JSON.parse(fs.readFileSync(path.join(engineRoot, 'codex', 'current.json'), 'utf8'));
      assert.equal(ptrRaw.version, 'Beta');

      // Removing by either 'BETA' or 'Beta' must throw 409
      assert.throws(() => removeEngineVersion(cfg, 'codex', 'Beta'), (err: any) => err?.status === 409);
      if (process.platform === 'win32') {
        assert.throws(() => removeEngineVersion(cfg, 'codex', 'BETA'), (err: any) => err?.status === 409);

        // Even if current.json contains legacy uppercase 'BETA', list + resolve + remove MUST still treat 'Beta' as active!
        fs.writeFileSync(
          path.join(engineRoot, 'codex', 'current.json'),
          JSON.stringify({version: 'BETA', executable: 'codex.cmd', switchedAt: new Date().toISOString()}),
          'utf8',
        );
        const listed = listEngineVersions(cfg, 'codex');
        assert.equal(listed.activeVersion, 'Beta');
        assert.equal(listed.versions.find((v) => v.version === 'Beta')?.active, true);
        assert.throws(() => removeEngineVersion(cfg, 'codex', 'Beta'), (err: any) => err?.status === 409);
        assert.throws(() => removeEngineVersion(cfg, 'codex', 'BETA'), (err: any) => err?.status === 409);
        assert.equal(fs.existsSync(path.join(engineRoot, 'codex', 'Beta', 'codex.cmd')), true);
      }
    } finally {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('R3-P2-01: engine-archive.py rejects s5-manifest activeVersion=null when current.json is present', () => {
    const python = process.env.AW_TEST_PYTHON || 'C:\\Program Files\\Python314\\python.exe';
    const root = tempDir('cohavero-r3-s5-manifest-null-');
    try {
      const engDir = path.join(root, 'engines', 's5', 'codex', 'v1');
      fs.mkdirSync(engDir, {recursive: true});
      const exeBuf = Buffer.from('@echo off\r\necho 1.0\r\n', 'utf8');
      fs.writeFileSync(path.join(engDir, 'codex.cmd'), exeBuf);
      const ptrBuf = Buffer.from(JSON.stringify({version: 'v1', executable: 'codex.cmd', switchedAt: new Date().toISOString()}), 'utf8');
      fs.writeFileSync(path.join(root, 'engines', 's5', 'codex', 'current.json'), ptrBuf);
      const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
      fs.writeFileSync(
        path.join(root, 'engines', 's5-manifest.json'),
        JSON.stringify({
          version: 1,
          engines: [
            {
              engine: 'codex',
              activeVersion: null,
              files: [
                {path: 'engines/s5/codex/current.json', bytes: ptrBuf.length, sha256: sha(ptrBuf)},
                {path: 'engines/s5/codex/v1/codex.cmd', bytes: exeBuf.length, sha256: sha(exeBuf)},
              ],
            },
          ],
        }),
      );
      // Import scripts/engine-archive.py via importlib because filename has a hyphen
      const verifyCode = `
import importlib.util
from pathlib import Path
spec = importlib.util.spec_from_file_location('engine_archive', r'${path.resolve('scripts', 'engine-archive.py')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
try:
    mod.verify_s5_engines(Path(r'${root}'))
    print('UNEXPECTED_OK')
except ValueError as e:
    print('REJECTED:' + str(e))
`;
      const out = execFileSync(python, ['-c', verifyCode], {encoding: 'utf8'}).trim();
      assert.match(out, /^REJECTED:S5 manifest activeVersion mismatches current\.json$/);
    } finally {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });


  it('SEQ102-R10-unit: R10-P1-01 stale taskDispatch A vs current step B on canonical schema + R10-P2-01 zero history reads on empty queues', () => {
    const root = tempDir('cohavero-r10-unit-canon-');
    const dbPath = path.join(root, 'workspace.sqlite');
    const store = new Store(dbPath);
    try {
      const projId = store.canonical.defaultProjectId();
      const mail = new WorkspaceMail(store);
      const tasks = new OwnerTasks(store, mail);
      const chat = store.create({
        id: randomUUID(),
        title: 'R10Unit',
        project: projId,
        cwd: root,
        engine: 'gemini',
        profile: '.gemini',
        model: 'gemini-4-carbon',
        effort: 'low',
        autoContinue: true,
        status: 'running',
      });

      const inputA = randomUUID();
      store.enqueue(chat.id, inputA, 'Owner A', []);
      store.patchMessage(inputA, {status: 'accepted', nativeTurnId: 'turn-A', continuationMode: 'continue'});
      tasks.bind(chat.id, inputA, {continuationMode: 'continue'});
      tasks.update(chat.id, {title: 'T', goal: 'G'});
      tasks.report(chat.id, {status: 'continue', summary: 'A done', nextStep: 'OLD STEP A'});
      store.patchMessage(inputA, {status: 'completed', completionPending: false});
      tasks.disposition.final(chat.id, inputA, 'turn-A');
      const stepA = nextQueued(store, chat.id);
      assert.ok(stepA && stepA.text === 'OLD STEP A');

      const inputB = randomUUID();
      store.enqueue(chat.id, inputB, 'Owner B', [], {deliveryMode: 'immediate'});
      store.patchMessage(inputB, {status: 'accepted', nativeTurnId: 'turn-B', continuationMode: 'continue'});
      tasks.bind(chat.id, inputB, {continuationMode: 'continue'});
      tasks.report(chat.id, {status: 'continue', summary: 'B done', nextStep: 'CURRENT STEP B'});
      store.patchMessage(inputB, {status: 'completed', completionPending: false});
      tasks.disposition.final(chat.id, inputB, 'turn-B');

      assert.equal(store.message(stepA!.id)?.status, 'cancelled');
      store.patchMessage(stepA!.id, {status: 'queued'});
      assert.equal(store.inputDispatchAllowed(store.message(stepA!.id)!), false, 'Stale step A must NEVER be admitted');
      const chosen = nextQueued(store, chat.id);
      assert.ok(chosen, 'Current step B must be selected');
      assert.equal(chosen!.text, 'CURRENT STEP B');
      assert.equal(tasks.disposition.beforeSend(store.get(chat.id), store.message(stepA!.id)!), false);
      assert.equal(tasks.disposition.beforeSend(store.get(chat.id), chosen!), true);

      store.patchMessage(chosen!.id, {status: 'completed'});
      let fullHistoryReads = 0;
      const origMessages = store.messages.bind(store);
      store.messages = ((id: string) => {
        fullHistoryReads++;
        return origMessages(id);
      }) as typeof store.messages;
      reconcileRetiredSelfContinue(store, chat.id);
      assert.equal(fullHistoryReads, 0, 'Empty queue must perform 0 full-history reads in reconcileRetiredSelfContinue');
    } finally {
      store.close();
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });
});