import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {describe, it} from 'node:test';
import {Store, AttachmentMetadataError} from '../src/store.ts';
import {CanonicalMessageStore} from '../src/harness-workflow/canonical-store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {safeAutoReconcileSettledChats} from '../src/safe-reconcile.ts';
import {acquireManagerStorageLocks, canonicalizeProtectedPath, StorePathAliasError} from '../src/store-lock.ts';
import {trackChildLifecycle, waitProcessGone} from '../src/process-lifecycle.ts';
import {StreamingDeltaCoalescer} from '../src/streaming-delta-coalescer.ts';
import {isEmptyFinalTurnMessage} from '../src/lane-view.ts';
import {resolveGeminiProfileById} from '../src/gemini-profiles.ts';
import {tryResolveGeminiProfileBinding} from '../src/gemini-integration.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {WorkspaceConnection, StaleManagerEpochError} from '../ui/connection.ts';
import {validateGeminiImageAttachments, GEMINI_IMAGE_MAX_BYTES} from '../ui/gemini-attachments.ts';
import {ChatErrorBoundary} from '../ui/chat-error-boundary.tsx';

function tempDir(prefix: string): string {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync(raw);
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

describe('S8 G128 reliability + SEQ 102 P1/P2 audit fixes', () => {
  it('Q0.1/Q0.2 store-lock enforces single-owner pipes and rejects symlink/junction aliases', async () => {
    const root = tempDir('cohavero-s8-lock-');
    const cfg = {
      runtime: path.join(root, 'state'),
      databasePath: path.join(root, 'data', 'workspace.sqlite'),
    };
    const lock1 = await acquireManagerStorageLocks(cfg);
    try {
      await assert.rejects(
        () => acquireManagerStorageLocks(cfg),
        (err: any) => err?.code === 'STORE_LOCK_BUSY',
      );
    } finally {
      await lock1.close();
    }
    const lock2 = await acquireManagerStorageLocks(cfg);
    await lock2.close();

    // Symlink / junction check (0 dirs/writes created before refusal)
    const realTarget = path.join(root, 'real-dir');
    const linkDir = path.join(root, 'link-dir');
    fs.mkdirSync(realTarget, {recursive: true});
    fs.symlinkSync(realTarget, linkDir, 'junction');
    assert.throws(
      () => canonicalizeProtectedPath(path.join(linkDir, 'workspace.sqlite'), 'file'),
      (err: any) => err instanceof StorePathAliasError && err.code === 'STORE_PATH_ALIAS_REFUSED',
    );
    fs.rmSync(root, {recursive: true, force: true});
  });

  it('102-P1-02 GeminiAgent.close catches waitProcessGone timeout, kills stubborn child, and confirms exit', async () => {
    // Spawn a real stubborn Node child that ignores stdin EOF until killed.
    const child = spawn(
      process.execPath,
      ['-e', 'process.stdin.resume(); setInterval(() => {}, 10000);'],
      {stdio: ['pipe', 'pipe', 'pipe']},
    );
    const lifecycle = trackChildLifecycle(child);
    // Verify waitProcessGone itself rejects on short timeout (exact root cause of 102-P1-02).
    await assert.rejects(() => waitProcessGone(lifecycle, 60), /Timed out waiting for child process/);

    const agent = new GeminiAgent({gemini: process.execPath} as any) as any;
    agent.child = child;
    agent.lifecycle = lifecycle;
    agent.closed = false;
    agent.failed = true; // skip ACP session/close RPC so close() exercises process teardown directly
    await agent.close();
    assert.equal(lifecycle.state, 'exited');
    assert.notEqual(child.exitCode === null && child.signalCode === null, true);
  });

  it('102-P1-03 Invoke-ManagerHandover.ps1 resolves live listener PID via TCP table and rejects unknown PID fail-closed', async () => {
    const pwsh = process.env.AW_TEST_POWERSHELL || 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    if (!fs.existsSync(pwsh)) return;
    const scriptPath = path.resolve('scripts', 'Invoke-ManagerHandover.ps1');
    const src = fs.readFileSync(scriptPath, 'utf8');
    assert.match(src, /Get-NetTCPConnection/, 'Must attempt listener PID lookup when health lacks PID');
    assert.match(src, /HANDOVER_OLD_PID_UNKNOWN/, 'Must fail closed when active listener PID cannot be resolved');

    // End-to-end live test: listener returns 503 on /api/health (no pid) and shuts down on /internal/shutdown.
    // Spawn a short-lived Node child acting as the fake manager so its OS process exits cleanly!
    const root = tempDir('cohavero-s8-handover-');
    const port = await freePort();
    const cfgPath = path.join(root, 'config.json');
    const runtimeDir = path.join(root, 'state');
    fs.mkdirSync(runtimeDir, {recursive: true});
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({runtime: runtimeDir, managerPort: port}),
      'utf8',
    );
    const fakeServerCode = `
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
          setTimeout(() => { srv.close(() => process.exit(0)); }, 50);
          return;
        }
        res.writeHead(404); res.end();
      });
      srv.listen(${port}, '127.0.0.1', () => { process.stdout.write('READY:' + process.pid + '\\n'); });
    `;
    const fakeProc = spawn(process.execPath, ['-e', fakeServerCode], {stdio: ['ignore', 'pipe', 'pipe']});
    try {
      const fakePid = await new Promise<number>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('fake server startup timeout')), 8000);
        fakeProc.stdout.on('data', (chunk) => {
          buf += chunk.toString();
          const m = buf.match(/READY:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        fakeProc.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error('fake server exited early: ' + code));
        });
      });

      const res = await new Promise<{code: number | null; stdout: string; stderr: string}>((resolve) => {
        const ps = spawn(
          pwsh,
          ['-NoProfile', '-NonInteractive', '-File', scriptPath, '-Config', cfgPath, '-SkipStart', '-StopTimeoutSeconds', '15'],
          {stdio: ['ignore', 'pipe', 'pipe']},
        );
        let stdout = '';
        let stderr = '';
        ps.stdout.on('data', (d) => (stdout += d.toString()));
        ps.stderr.on('data', (d) => (stderr += d.toString()));
        ps.once('exit', (code) => resolve({code, stdout, stderr}));
      });
      assert.equal(res.code, 0, `handover failed: stdout=${res.stdout} stderr=${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.StoppedConfirmed, true);
      assert.equal(parsed.OldPid, fakePid, 'Must resolve actual OS listener PID even when /api/health returned 503');
      assert.equal(parsed.PortFree, true);
    } finally {
      try { fakeProc.kill(); } catch {}
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

  it('102-P1-05 safeAutoReconcileSettledChats honors isLanePaused for paused/corrupt entity policy', () => {
    const root = tempDir('cohavero-s8-reconcile-');
    const store = new Store(path.join(root, 'workspace.sqlite'));
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);
    try {
      const chat = store.create({
        id: randomUUID(),
        title: 'Paused lane',
        project: 'p1',
        entity: 'Advisor',
        entityId: 'p1/Advisor',
        cwd: root,
        engine: 'gemini',
        profile: '.gemini',
        model: '',
        effort: 'medium',
        autoContinue: false,
      });
      store.update(chat.id, {status: 'reconciling', error: 'engine restarted'});

      // When isLanePaused reports paused/corrupt, must NOT clear reconciling!
      const blocked = safeAutoReconcileSettledChats(
        store,
        mail,
        tasks,
        () => false,
        () => false,
        () => true,
      );
      assert.deepEqual(blocked, []);
      assert.equal(store.get(chat.id).status, 'reconciling');

      // When isLanePaused reports active (false), safely settles to idle.
      const settled = safeAutoReconcileSettledChats(
        store,
        mail,
        tasks,
        () => false,
        () => false,
        () => false,
      );
      assert.deepEqual(settled, [chat.id]);
      assert.equal(store.get(chat.id).status, 'idle');
    } finally {
      store.close();
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

  it('102-P1-04/07 manager modules guard startingAgent and activePumpAttempt token via LaneRuntime', () => {
    const poolSrc = fs.readFileSync(path.resolve('src', 'manager-agent-pool.ts'), 'utf8');
    const turnSrc = fs.readFileSync(path.resolve('src', 'manager-turn-engine.ts'), 'utf8');
    const chatSrc = fs.readFileSync(path.resolve('src', 'manager-chat-routes.ts'), 'utf8');
    assert.match(poolSrc, /lanes\.setStartingAgent\(id, agent\)/, '102-P1-04: unstarted agent isolated in LaneRuntime startingAgent');
    assert.match(turnSrc, /lanes\.setPumpAttempt\(id, \{ token: pumpToken, inputId: m\.id \}\)/, '102-P1-07: pump tracks per-attempt token in LaneRuntime');
    assert.match(turnSrc, /currentAttempt\?\.token !== pumpToken/, '102-P1-07: stale pump catch exits without writes');
    assert.match(chatSrc, /activeAgent!\s*\.interrupt\(interruptTurnId\)/, 'Q3.6: immediate send uses targeted interruptTurnId');
  });

  it('102-P1-08 WorkspaceConnection permanently retires old epoch E1 on E2 advance (rejects late 200/304 & health)', async () => {
    let phase: 'e1' | 'e2' | 'late-e1-200' | 'late-e1-304' | 'late-e1-health' = 'e1';
    const epochChanges: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = String(input);
      if (url === '/api/health') {
        const ep = phase === 'e1' || phase === 'late-e1-health' ? 'epoch-1' : 'epoch-2';
        return new Response(JSON.stringify({ok: true, managerEpoch: ep}), {
          status: 200,
          headers: {'Content-Type': 'application/json', 'X-Manager-Epoch': ep},
        });
      }
      if (phase === 'e1') {
        const body = JSON.stringify({items: ['from-e1']});
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Manager-Epoch': 'epoch-1',
            ETag: '"etag-1"',
            'X-Json-Bytes': String(Buffer.byteLength(body)),
          },
        });
      }
      if (phase === 'late-e1-200') {
        const body = JSON.stringify({items: ['stale-e1-200']});
        return new Response(body, {
          status: 200,
          headers: {'Content-Type': 'application/json', 'X-Manager-Epoch': 'epoch-1'},
        });
      }
      if (phase === 'late-e1-304') {
        return new Response(null, {
          status: 304,
          headers: {'X-Manager-Epoch': 'epoch-1'},
        });
      }
      const body = JSON.stringify({items: ['fresh-e2']});
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Manager-Epoch': 'epoch-2',
          ETag: '"etag-2"',
          'X-Json-Bytes': String(Buffer.byteLength(body)),
        },
      });
    };

    const conn = new WorkspaceConnection(fetcher, null);
    conn.onManagerEpochChange((ep) => epochChanges.push(ep));
    await conn.connect();
    assert.equal(conn.currentManagerEpoch(), 'epoch-1');
    const r1 = await conn.json('/api/conversations');
    assert.deepEqual(r1, {items: ['from-e1']});

    // Manager restarts to epoch-2
    phase = 'e2';
    const r2 = await conn.json('/api/conversations');
    assert.deepEqual(r2, {items: ['fresh-e2']});
    assert.equal(conn.currentManagerEpoch(), 'epoch-2');
    assert.deepEqual(epochChanges, ['epoch-2']);

    // Late 200 from retired epoch-1 (even for a NEW GET started AFTER epoch-2 was accepted!)
    phase = 'late-e1-200';
    await assert.rejects(
      () => conn.json('/api/conversations'),
      (err: any) => err instanceof StaleManagerEpochError && err.responseEpoch === 'epoch-1' && err.currentEpoch === 'epoch-2',
    );
    assert.equal(conn.currentManagerEpoch(), 'epoch-2', 'Must never roll back to retired epoch-1 on late 200');

    // Late 304 from retired epoch-1
    phase = 'late-e1-304';
    await assert.rejects(
      () => conn.json('/api/conversations'),
      (err: any) => err instanceof StaleManagerEpochError && err.responseEpoch === 'epoch-1' && err.currentEpoch === 'epoch-2',
    );
    assert.equal(conn.currentManagerEpoch(), 'epoch-2', 'Must never roll back to retired epoch-1 on late 304');

    // Late background /api/health carrying retired epoch-1 must NOT roll back epoch-2
    phase = 'late-e1-health';
    await conn.recover();
    assert.equal(conn.currentManagerEpoch(), 'epoch-2');
    assert.deepEqual(epochChanges, ['epoch-2']);
  });

  it('102-P2-01/P2-02 discardBlankStreamingDrafts works on BOTH legacy table AND canonical messages VIEW', () => {
    const root = tempDir('cohavero-s8-blank-drafts-');
    try {
      // 1) Legacy store (messages is a TABLE)
      const legacyStore = new Store(path.join(root, 'legacy.sqlite'));
      const legacyChat = legacyStore.create({
        id: randomUUID(),
        title: 'Legacy',
        project: 'p1',
        cwd: root,
        engine: 'gemini',
        profile: '.gemini',
        model: '',
        effort: 'medium',
        autoContinue: false,
      });
      legacyStore.reply(legacyChat.id, 'native-blank-1', '   \n\t  ', 'streaming', {nativeTurnId: 'turn-1'}, {draft: true});
      legacyStore.reply(legacyChat.id, 'native-keep-1', 'Actual reply', 'completed', {nativeTurnId: 'turn-1'});
      legacyStore.reply(legacyChat.id, 'native-progress-1', '   ', 'streaming', {nativeTurnId: 'turn-1', turnProgress: true}, {draft: true});
      const removedLegacy = legacyStore.discardBlankStreamingDrafts(legacyChat.id, 'turn-1');
      assert.deepEqual(removedLegacy, ['native-blank-1']);
      const remainingLegacyIds = legacyStore.messages(legacyChat.id).map((m) => m.id);
      assert.deepEqual(remainingLegacyIds, ['native-keep-1', 'native-progress-1']);
      legacyStore.close();

      // 2) Canonical store (messages is a read-only VIEW over message_journal + message_streaming_drafts!)
      const canonPath = path.join(root, 'canonical.sqlite');
      const setupStore = new Store(canonPath, {namespace: 'workspace:test-s8'});
      const projectId = randomUUID();
      setupStore.db
        .prepare(
          'INSERT INTO history_projects(project_id,name,description,manifest_revision,manifest_source,manifest_source_hash) VALUES(?,?,?,?,?,?)',
        )
        .run(projectId, 'Project 1', '', 'rev-1', 'test', null);
      const canonChat = setupStore.create({
        id: randomUUID(),
        title: 'Canonical',
        project: projectId,
        cwd: root,
        engine: 'gemini',
        profile: '.gemini',
        model: '',
        effort: 'medium',
        autoContinue: false,
      });
      setupStore.close();

      const canonStore = new Store(canonPath);
      assert.ok(canonStore.canonical, 'Store must open in canonical VIEW mode');
      // Write streaming fragment #1 (journal) + fragment #2 (message_streaming_drafts overlay)
      canonStore.reply(canonChat.id, 'native-blank-canon', ' ', 'streaming', {nativeTurnId: 'turn-c1'}, {draft: true});
      canonStore.reply(canonChat.id, 'native-blank-canon', '   \n ', 'streaming', {nativeTurnId: 'turn-c1'}, {draft: true});
      canonStore.reply(canonChat.id, 'native-nonempty-canon', 'Real text', 'completed', {nativeTurnId: 'turn-c1'});

      const removedCanon = canonStore.discardBlankStreamingDrafts(canonChat.id, 'turn-c1');
      assert.deepEqual(removedCanon, ['native-blank-canon']);
      assert.deepEqual(
        canonStore.messages(canonChat.id).map((m) => m.id),
        ['native-nonempty-canon'],
      );
      canonStore.close();
    } finally {
      try { fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}); } catch {}
    }
  });

  it('Q4.6/Q4.2/Q4.3/Q3.4 emptyFinalResponse predicate, 20 MiB Gemini attachments, corrupt attachment metadata, and per-profile Gemini isolation', () => {
    // StreamingDeltaCoalescer discardEmptyForTurn
    const flushed: string[] = [];
    const coalescer = new StreamingDeltaCoalescer(1000, (e) => flushed.push(e.messageId));
    coalescer.push({chatId: 'c1', messageId: 'm-blank', text: '   ', status: 'streaming', patch: {nativeTurnId: 't1'}});
    // First push flushes immediately; second push buffers in pending
    coalescer.push({chatId: 'c1', messageId: 'm-blank', text: '  \n ', status: 'streaming', patch: {nativeTurnId: 't1'}});
    assert.equal(coalescer.discardEmptyForTurn('c1', 't1'), 1);
    assert.equal(coalescer.pendingCount(), 0);

    // isEmptyFinalTurnMessage
    const userInput = {id: 'u1', role: 'user', status: 'completed', emptyFinalResponse: true, adapterTurnId: 'gemini-u1'};
    assert.equal(isEmptyFinalTurnMessage(userInput, [userInput]), true);
    assert.equal(
      isEmptyFinalTurnMessage(userInput, [
        userInput,
        {id: 'native-1', role: 'assistant', status: 'completed', adapterTurnId: 'gemini-u1', text: 'Hello'},
      ]),
      false,
    );

    // 20 MiB Gemini image attachment validation
    assert.equal(
      validateGeminiImageAttachments('gemini', [], [{name: 'a.gif', mime: 'image/gif', size: 100}]).code,
      'GEMINI_UNSUPPORTED_IMAGE_FORMAT',
    );
    assert.equal(
      validateGeminiImageAttachments('gemini', [{name: 'a.png', mime: 'image/png', size: GEMINI_IMAGE_MAX_BYTES}], [
        {name: 'b.webp', mime: 'image/webp', size: 1},
      ]).code,
      'GEMINI_IMAGE_BUDGET_EXCEEDED',
    );
    assert.equal(
      validateGeminiImageAttachments('gemini', [{name: 'a.png', mime: 'image/png', size: GEMINI_IMAGE_MAX_BYTES}], []).ok,
      true,
    );
    assert.equal(
      validateGeminiImageAttachments('codex', [], [{name: 'a.gif', mime: 'image/gif', size: GEMINI_IMAGE_MAX_BYTES + 10}]).ok,
      true,
    );

    // Corrupt / missing attachment metadata -> typed AttachmentMetadataError
    const root = tempDir('cohavero-s8-att-');
    const store = new Store(path.join(root, 'att.sqlite'));
    try {
      assert.throws(
        () => store.attachment('missing-id'),
        (err: any) => err instanceof AttachmentMetadataError && err.code === 'ATTACHMENT_MISSING' && err.status === 404,
      );
      store.db.prepare('INSERT INTO attachments(id,data) VALUES(?,?)').run('bad-meta', '{"id":"bad-meta","name":123}');
      assert.throws(
        () => store.attachment('bad-meta'),
        (err: any) => err instanceof AttachmentMetadataError && err.code === 'ATTACHMENT_METADATA_CORRUPT' && err.status === 422,
      );

      // Q3.4 per-profile Gemini resolution: missing sibling ENOENT does not break healthy profile; duplicate ID fails closed.
      const fakeBin = path.join(root, 'agy.cmd');
      fs.writeFileSync(fakeBin, '@echo off\r\n');
      const p1Dir = path.join(root, 'prof1');
      fs.mkdirSync(p1Dir, {recursive: true});
      const goodRes = tryResolveGeminiProfileBinding(
        {
          gemini: fakeBin,
          geminiProfiles: [
            {id: '.gemini', path: p1Dir, appDataDir: 'antigravity-cli', model: 'gemini-2.5-pro', effort: 'medium'},
            {id: '.gemini-missing', path: path.join(root, 'does-not-exist'), appDataDir: 'antigravity-cli', model: 'gemini-2.5-pro', effort: 'medium'},
          ],
        },
        {engine: 'gemini', profile: '.gemini', executionHostId: undefined},
      );
      assert.equal(goodRes.ok, true);

      const dupRes = resolveGeminiProfileById(
        {
          gemini: fakeBin,
          geminiProfiles: [
            {id: '.gemini', path: p1Dir, appDataDir: 'antigravity-cli', model: 'gemini-2.5-pro', effort: 'medium'},
            {id: '.gemini', path: path.join(root, 'other'), appDataDir: 'antigravity-cli', model: 'gemini-2.5-pro', effort: 'medium'},
          ],
        },
        '.gemini',
      );
      assert.equal(dupRes.ok, false);
      if (!dupRes.ok) assert.equal(dupRes.code, 'profile_ambiguous');

      // ChatErrorBoundary static getDerivedStateFromError
      const errState = ChatErrorBoundary.getDerivedStateFromError(new Error('boom pane'));
      assert.deepEqual(errState, {hasError: true, message: 'boom pane'});
    } finally {
      store.close();
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

  it('Live spawned manager exposes X-Manager-Epoch, enforces single-owner store-lock, and releases lock cleanly on /internal/shutdown', async () => {
    const root = tempDir('cohavero-s8-mgr-');
    const port1 = await freePort();
    const port2 = await freePort();
    const cfg1 = path.join(root, 'config1.json');
    const cfg2 = path.join(root, 'config2.json');
    const sharedState = path.join(root, 'state');
    const sharedDb = path.join(root, 'data', 'workspace.sqlite');
    const vault = path.join(root, 'vault');
    fs.mkdirSync(vault, {recursive: true});
    const baseCfg = {
      runtime: sharedState,
      databasePath: sharedDb,
      work: path.join(root, 'work'),
      cache: path.join(root, 'cache'),
      logsPath: path.join(root, 'logs'),
      projects: vault,
      testMode: true,
    };
    fs.writeFileSync(cfg1, JSON.stringify({...baseCfg, managerPort: port1}), 'utf8');
    fs.writeFileSync(cfg2, JSON.stringify({...baseCfg, managerPort: port2}), 'utf8');

    const env1 = {
      ...process.env,
      AW_CONFIG: cfg1,
      AW_ROOT: root,
    };
    const mgr1 = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './scripts/test-loader.mjs', 'src/manager.ts'],
      {cwd: process.cwd(), env: env1, stdio: ['ignore', 'pipe', 'pipe']},
    );
    try {
      let stdout1 = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('mgr1 start timeout: ' + stdout1)), 15000);
        mgr1.stdout.on('data', (d) => {
          stdout1 += d.toString();
          if (stdout1.includes('"service":"manager"')) {
            clearTimeout(timer);
            resolve();
          }
        });
        mgr1.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error('mgr1 exited prematurely: ' + code));
        });
      });

      const healthRes = await fetch(`http://127.0.0.1:${port1}/api/health`);
      assert.equal(healthRes.status, 200);
      const headerEpoch = healthRes.headers.get('x-manager-epoch');
      const healthBody: any = await healthRes.json();
      assert.ok(headerEpoch && headerEpoch.length >= 16, 'X-Manager-Epoch header must be present');
      assert.equal(healthBody.managerEpoch, headerEpoch, '/api/health.managerEpoch must match header');

      // Second manager targeting SAME DB/runtime on another port MUST fail immediately with STORE_LOCK_BUSY!
      const mgr2Result = await new Promise<{code: number | null; stderr: string}>((resolve) => {
        const mgr2 = spawn(
          process.execPath,
          ['--import', 'tsx', '--import', './scripts/test-loader.mjs', 'src/manager.ts'],
          {cwd: process.cwd(), env: {...process.env, AW_CONFIG: cfg2, AW_ROOT: root}, stdio: ['ignore', 'pipe', 'pipe']},
        );
        let stderr = '';
        mgr2.stderr.on('data', (d) => (stderr += d.toString()));
        mgr2.once('exit', (code) => resolve({code, stderr}));
      });
      assert.notEqual(mgr2Result.code, 0, 'Duplicate manager on same DB/runtime must refuse startup');
      assert.match(mgr2Result.stderr, /STORE_LOCK_BUSY|Exclusive lock/);

      // Clean /internal/shutdown must exit 0 and release the store lock!
      const shutRes = await fetch(`http://127.0.0.1:${port1}/internal/shutdown`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{}',
      });
      assert.equal(shutRes.status, 200);
      const exitCode = await new Promise<number | null>((resolve) => mgr1.once('exit', resolve));
      assert.equal(exitCode, 0);

      // Lock must now be free!
      const probeLock = await acquireManagerStorageLocks({runtime: sharedState, databasePath: sharedDb});
      await probeLock.close();
    } finally {
      try { mgr1.kill(); } catch {}
      fs.rmSync(root, {recursive: true, force: true});
    }
  });
});
