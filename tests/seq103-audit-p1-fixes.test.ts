import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn, type ChildProcess} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {HistoryRepository} from '../src/harness-history/repository.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {OwnerStopStore} from '../src/owner-stop-store.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import {stopRevision} from '../src/lane-availability.ts';
import {nextQueued} from '../src/delivery.ts';
import type {EntitySpec} from '../src/types.ts';

function tempDir(prefix: string): string {
  const base = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, {recursive: true});
  return fs.mkdtempSync(path.join(base, prefix));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 12000, stepMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('waitFor timed out' + (lastErr ? `: ${String(lastErr)}` : ''));
}

interface AcpLogEntry {
  method: string;
  sessionId?: string;
  text?: string;
  promptIndex?: number;
}

function readAcpLog(logPath: string): AcpLogEntry[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

interface ManagerHarness {
  root: string;
  port: number;
  base: string;
  projectId: string;
  projectName: string;
  entityId: string;
  entityName: string;
  senderEntityId: string;
  logPath: string;
  gateDir: string;
  dbPath: string;
  mgr: ChildProcess;
  restart(): Promise<void>;
  close(): Promise<void>;
}

async function startIsolatedGeminiManager(options?: {
  reportWorkMode?: 'none' | 'waiting_then_complete' | 'complete_every' | 'continue_then_verify_nextstep';
  workerEngine?: 'gemini' | 'codex';
}): Promise<ManagerHarness> {
  const root = tempDir('cohavero-seq103-p1-');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const stateDir = path.join(root, 'state');
  const dbPath = path.join(root, 'data', 'workspace.sqlite');
  const workDir = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const logsDir = path.join(root, 'logs');
  const projectsDir = path.join(root, 'projects');
  const userRoot = path.join(root, 'profiles');
  const profileDir = path.join(userRoot, '.gemini-test');
  const codexProfileDir = path.join(userRoot, '.codex-test');
  const kitDir = path.join(root, 'kit');
  const gateDir = path.join(root, 'gates');
  const logPath = path.join(root, 'acp-log.jsonl');
  for (const d of [stateDir, path.dirname(dbPath), workDir, cacheDir, logsDir, projectsDir, profileDir, codexProfileDir, kitDir, gateDir]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(path.join(codexProfileDir, 'auth.json'), JSON.stringify({tokens: {access_token: 'test-token'}}), 'utf8');

  const projectId = randomUUID();
  const projectName = 'Seq103Proj';
  const entityId = randomUUID();
  const entityName = 'Worker';
  const senderEntityId = randomUUID();
  const senderName = 'Lead';
  const projRoot = path.join(projectsDir, projectName);
  fs.mkdirSync(path.join(projRoot, '.cohavero'), {recursive: true});
  fs.mkdirSync(path.join(projRoot, 'Entities'), {recursive: true});
  fs.writeFileSync(path.join(projRoot, 'Handoff.md'), '# Seq103Proj\n', 'utf8');
  fs.writeFileSync(
    path.join(projRoot, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId, name: projectName, description: 'Seq103 P1 test', revision: 1}),
    'utf8',
  );
  const workerEngine = options?.workerEngine || 'gemini';
  fs.writeFileSync(
    path.join(projRoot, 'Entities', `${entityName}.md`),
    workerEngine === 'codex'
      ? `---\nentity: ${entityName}\nentity_id: ${entityId}\nproject: ${projectName}\nworkdir: ${root}\ndefault_engine: codex\nlast_engine: codex\ncodex_home_profile: .codex-test\n---\n`
      : `---\nentity: ${entityName}\nentity_id: ${entityId}\nproject: ${projectName}\nworkdir: ${root}\ndefault_engine: gemini\nlast_engine: gemini\ngemini_home_profile: .gemini-test\n---\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(projRoot, 'Entities', `${senderName}.md`),
    `---\nentity: ${senderName}\nentity_id: ${senderEntityId}\nproject: ${projectName}\nworkdir: ${root}\ndefault_engine: gemini\nlast_engine: gemini\ngemini_home_profile: .gemini-test\n---\n`,
    'utf8',
  );

  // Install project UUID into canonical history before booting manager (strictProjects=true when testMode=false)
  const seedStore = new Store(dbPath);
  try {
    new HistoryRepository(seedStore.db).project({
      projectId,
      name: projectName,
      description: 'Seq103 P1 test',
      manifestRevision: '1',
      manifestSource: 'fixture',
      manifestSourceHash: null,
    });
  } finally {
    seedStore.close();
  }

  // Fake ACP server simulating Gemini CLI (acp --stdio) using real agy 1.5.9 fixture shapes
  const acpFixturePath = path.resolve('tests', 'fixtures', 'gemini-acp-1.5.9.json');
  const acpScript = path.join(root, 'fake-acp.mjs');
  fs.writeFileSync(
    acpScript,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';

const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(acpFixturePath)}, 'utf8'));
const logPath = ${JSON.stringify(logPath)};
const gateDir = ${JSON.stringify(gateDir)};
const profileDir = ${JSON.stringify(profileDir)};
const managerBase = ${JSON.stringify(base)};
const reportMode = ${JSON.stringify(options?.reportWorkMode || 'none')};

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const appendLog = (obj) => fs.appendFileSync(logPath, JSON.stringify(obj) + '\\n', 'utf8');
const waitGate = async (name) => {
  const file = path.join(gateDir, name);
  while (fs.existsSync(file)) await new Promise((r) => setTimeout(r, 25));
};

let promptCount = 0;
let currentSessionId = '';
let mcpChatId = '';

const rl = readline.createInterface({input: process.stdin});
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    write({jsonrpc: '2.0', id: msg.id, result: fixture.initialize});
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') {
    const srv = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers.find((s) => s.name === 'agent_workspace') : null;
    if (Array.isArray(srv?.args) && typeof srv.args[2] === 'string') mcpChatId = srv.args[2];
    const sid = msg.params?.sessionId || randomUUID();
    currentSessionId = sid;
    appendLog({method: msg.method, sessionId: sid});
    await waitGate('hold-session-new');
    const convDb = path.join(profileDir, 'antigravity-cli', 'conversations', sid + '.db');
    fs.mkdirSync(path.dirname(convDb), {recursive: true});
    if (!fs.existsSync(convDb)) {
      const db = new DatabaseSync(convDb);
      db.exec('CREATE TABLE IF NOT EXISTS steps(id INTEGER, body BLOB)');
      db.close();
    }
    write({jsonrpc: '2.0', id: msg.id, result: {...fixture.session, sessionId: sid}});
    return;
  }
  if (msg.method === 'session/set_config_option') {
    write({jsonrpc: '2.0', id: msg.id, result: fixture.settings});
    return;
  }
  if (msg.method === 'session/prompt') {
    const priorPrompts = fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split(/\\r?\\n/).filter(Boolean).filter((l) => JSON.parse(l).method === 'session/prompt').length
      : 0;
    const idx = priorPrompts + 1;
    const parts = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const text = parts.map((p) => p.text || '').join('');
    appendLog({method: 'session/prompt', sessionId: currentSessionId, text, promptIndex: idx});
    write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: currentSessionId,
        update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Reply #' + idx}},
      },
    });
    await waitGate('hold-prompt-' + idx);
    if (reportMode === 'waiting_then_complete' && mcpChatId) {
      const payload =
        idx === 1
          ? {status: 'waiting_owner', waitFor: 'owner', summary: 'Need owner approval'}
          : {status: 'completed', summary: 'Completed after owner resume'};
      await fetch(managerBase + '/internal/conversations/' + mcpChatId + '/report_work', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
    } else if (reportMode === 'complete_every' && mcpChatId) {
      await fetch(managerBase + '/internal/conversations/' + mcpChatId + '/report_work', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({status: 'completed', summary: 'Completed work #' + idx}),
      });
    } else if (reportMode === 'continue_then_verify_nextstep' && mcpChatId) {
      const expectedStep = 'Read only the signed appendix, do not repeat the original step';
      const payload =
        idx === 1
          ? {status: 'continue', summary: 'First step done', nextStep: expectedStep}
          : text.includes(expectedStep)
            ? {status: 'completed', summary: 'Completed signed appendix step verbatim'}
            : {status: 'waiting_owner', waitFor: 'owner', summary: 'Missing agreed nextStep!'};
      await fetch(managerBase + '/internal/conversations/' + mcpChatId + '/report_work', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
    }
    write({jsonrpc: '2.0', id: msg.id, result: {stopReason: 'end_turn'}});
    return;
  }
  if (msg.method === 'session/close') {
    write({jsonrpc: '2.0', id: msg.id, result: {}});
    return;
  }
  write({jsonrpc: '2.0', id: msg.id, result: {}});
});
`,
    'utf8',
  );

  const codexScript = path.join(root, 'fake-codex.mjs');
  fs.writeFileSync(
    codexScript,
    `
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const gateDir = ${JSON.stringify(gateDir)};
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const appendLog = (obj) => fs.appendFileSync(logPath, JSON.stringify(obj) + '\\n', 'utf8');
let turnSeq = 0;
let activeTurn = null;
let threadId = 'codex-thread-1';

const rl = readline.createInterface({input: process.stdin});
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  const m = msg.method;
  if (m === 'initialize') return write({id: msg.id, result: {}});
  if (m === 'model/list') return write({id: msg.id, result: {data: [{id: 'gpt-5.4', serviceTiers: []}]}});
  if (m === 'account/read') return write({id: msg.id, result: {account: {email: 'test@example.com'}}});
  if (m === 'account/rateLimits/read') return write({id: msg.id, result: {rateLimits: {}}});
  if (m === 'thread/start') {
    appendLog({method: m});
    return write({id: msg.id, result: {thread: {id: threadId}}});
  }
  if (m === 'thread/resume') {
    threadId = msg.params?.threadId || threadId;
    appendLog({method: m});
    return write({id: msg.id, result: {thread: {id: threadId}}});
  }
  if (m === 'thread/inject_items') return write({id: msg.id, result: {}});
  if (m === 'turn/start') {
    const tid = 'codex-turn-' + (++turnSeq);
    activeTurn = tid;
    appendLog({method: m, sessionId: threadId, text: msg.params?.clientUserMessageId || ''});
    write({id: msg.id, result: {turn: {id: tid, items: [{type: 'userMessage', clientId: msg.params?.clientUserMessageId}]}}});
    const finishWhenReady = () => {
      if (activeTurn !== tid) return;
      if (fs.existsSync(path.join(gateDir, 'hold-codex-turn'))) {
        setTimeout(finishWhenReady, 30);
        return;
      }
      activeTurn = null;
      write({method: 'turn/completed', params: {threadId, turn: {id: tid, status: 'completed'}}});
    };
    setTimeout(finishWhenReady, 30);
    return;
  }
  if (m === 'turn/steer') {
    appendLog({method: m, sessionId: msg.params?.expectedTurnId || '', text: msg.params?.clientUserMessageId || ''});
    return write({id: msg.id, result: {turnId: msg.params?.expectedTurnId}});
  }
  if (m === 'turn/interrupt') {
    appendLog({method: m});
    const tid = msg.params?.turnId || activeTurn;
    activeTurn = null;
    write({id: msg.id, result: {}});
    if (tid) write({method: 'turn/completed', params: {threadId, turn: {id: tid, status: 'interrupted'}}});
    return;
  }
  write({id: msg.id, result: {}});
});
`,
    'utf8',
  );

  const geminiMarker = path.join(root, 'FAKE-ACP.exe');
  const codexMarker = path.join(root, 'FAKE-CODEX.exe');
  fs.writeFileSync(geminiMarker, 'fake gemini marker', 'utf8');
  fs.writeFileSync(codexMarker, 'fake codex marker', 'utf8');
  const preloadPath = path.join(root, 'acp-preload.mjs');
  fs.writeFileSync(
    preloadPath,
    `
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
const originalSpawn = cp.spawn;
cp.spawn = (exe, args, options) => {
  if (exe === ${JSON.stringify(geminiMarker)}) {
    return originalSpawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(acpScript)}], options);
  }
  if (exe === ${JSON.stringify(codexMarker)}) {
    return originalSpawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(codexScript)}], options);
  }
  return originalSpawn(exe, args, options);
};
syncBuiltinESMExports();
`,
    'utf8',
  );

  const cfgPath = path.join(root, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      testMode: false,
      engineUpdatesEnabled: false,
      backupScheduleEnabled: false,
      dispatcherEnabled: true,
      host: '127.0.0.1',
      port: 0,
      managerPort: port,
      runtime: stateDir,
      databasePath: dbPath,
      work: workDir,
      cache: cacheDir,
      logsPath: logsDir,
      projects: projectsDir,
      userRoot,
      kit: kitDir,
      node: process.execPath,
      python: process.env.AW_TEST_PYTHON || 'C:\\Program Files\\Python314\\python.exe',
      powershell: process.env.AW_TEST_POWERSHELL || 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      gemini: geminiMarker,
      codex: codexMarker,
      claude: 'NO-CLAUDE',
      profiles: [
        {
          id: '.codex-test',
          path: codexProfileDir,
          model: 'gpt-5.4',
          effort: 'medium',
        },
      ],
      geminiProfiles: [
        {
          id: '.gemini-test',
          path: profileDir,
          appDataDir: 'antigravity-cli',
          model: 'gemini-4-carbon',
          effort: 'low',
        },
      ],
    }),
    'utf8',
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AW_ROOT: root,
    AW_CONFIG: cfgPath,
    TEMP: cacheDir,
    TMP: cacheDir,
    TSX_DISABLE_CACHE: '1',
  };
  const spawnManager = async (): Promise<ChildProcess> => {
    let bootLog = '';
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './scripts/test-loader.mjs', '--import', pathToFileURL(preloadPath).href, 'src/manager.ts'],
      {cwd: process.cwd(), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']},
    );
    child.stdout?.on('data', (d) => (bootLog += d.toString()));
    child.stderr?.on('data', (d) => (bootLog += d.toString()));

    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error('Manager exited early: ' + bootLog);
      if (!bootLog.includes('"service":"manager"')) return false;
      const h = await fetch(`${base}/api/health`);
      return h.status === 200;
    }, 15000);
    return child;
  };

  let mgr = await spawnManager();
  const stopCurrentMgr = async () => {
    try {
      await fetch(`${base}/internal/shutdown`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{}',
      });
    } catch {}
    if (mgr.exitCode === null) {
      await Promise.race([
        new Promise<void>((r) => mgr.once('exit', () => r())),
        new Promise<void>((r) => setTimeout(r, 4000)),
      ]);
    }
    if (mgr.exitCode === null) {
      try { mgr.kill('SIGKILL'); } catch {}
    }
  };

  const harness: ManagerHarness = {
    root,
    port,
    base,
    projectId,
    projectName,
    entityId,
    entityName,
    senderEntityId,
    logPath,
    gateDir,
    dbPath,
    mgr,
    async restart() {
      await stopCurrentMgr();
      mgr = await spawnManager();
      harness.mgr = mgr;
    },
    async close() {
      try {
        for (const f of fs.readdirSync(gateDir)) fs.unlinkSync(path.join(gateDir, f));
      } catch {}
      await stopCurrentMgr();
      try {
        fs.rmSync(root, {recursive: true, force: true, maxRetries: 6, retryDelay: 80});
      } catch {}
    },
  };
  return harness;
}

async function httpJson(base: string, method: string, urlPath: string, body?: unknown): Promise<{status: number; data: any}> {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: body !== undefined ? {'Content-Type': 'application/json'} : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return {status: res.status, data};
}

describe('SEQ 103 Audit v1 P1 Fixes + Live parentWake Regression Suite', () => {
  it('103-P1-01: project Stop prevents queued after_step message B from being sent after A completes, and resume sends B once', async () => {
    const h = await startIsolatedGeminiManager();
    try {
      const createRes = await fetch(`${h.base}/api/conversations`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          project: h.projectId,
          entity: h.entityName,
          entityId: h.entityId,
          engine: 'gemini',
          profile: '.gemini-test',
          cwd: h.root,
          model: 'gemini-4-carbon',
          effort: 'low',
        }),
      });
      const createBody = await createRes.text();
      assert.equal(createRes.status, 201, `POST /api/conversations failed: ${createBody}`);
      const chat: any = JSON.parse(createBody);

      // Hold prompt A in flight
      fs.writeFileSync(path.join(h.gateDir, 'hold-prompt-1'), '1');
      const rA = await fetch(`${h.base}/api/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id: randomUUID(), text: 'Prompt A', attachments: [], mode: 'after_step'}),
      });
      assert.equal(rA.status, 202);

      // Wait until ACP actually receives Prompt A
      await waitFor(async () => {
        const snap: any = await (await fetch(`${h.base}/api/conversations/${chat.id}`)).json();
        if (snap.conversation.status === 'failed' || snap.conversation.error) {
          throw new Error('Chat failed while waiting for A: ' + JSON.stringify(snap.conversation));
        }
        return readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length >= 1;
      });

      // Queue B (after_step) while A is running, then Stop project
      const rB = await fetch(`${h.base}/api/conversations/${chat.id}/messages`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id: randomUUID(), text: 'Prompt B', attachments: [], mode: 'after_step'}),
      });
      assert.equal(rB.status, 202);

      const stopRes = await fetch(`${h.base}/api/workspace/project-policy`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({project: h.projectId, mode: 'paused'}),
      });
      assert.equal(stopRes.status, 200);

      // Release A -> A completes cleanly, B MUST NOT be sent while project is stopped!
      fs.unlinkSync(path.join(h.gateDir, 'hold-prompt-1'));
      await waitFor(async () => {
        const snap: any = await (await fetch(`${h.base}/api/conversations/${chat.id}`)).json();
        return snap.conversation.status === 'completed';
      });
      await new Promise((r) => setTimeout(r, 700));

      const promptsWhileStopped = readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt');
      assert.equal(promptsWhileStopped.length, 1, 'Only A must be sent while project Stop is active; B must stay queued');

      const hrStopped = await fetch(`${h.base}/internal/conversations/${chat.id}/handover-resume`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({resumeId: 'hr-check-stopped', text: 'Should be refused'}),
      });
      assert.equal(hrStopped.status, 409);
      assert.equal(((await hrStopped.json()) as any).code, 'STOPPED');

      // Resume project -> B must now dispatch ONCE
      const resumeRes = await fetch(`${h.base}/api/workspace/project-policy`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({project: h.projectId, mode: 'auto'}),
      });
      assert.equal(resumeRes.status, 200);

      await waitFor(async () => readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length === 2);
      await waitFor(async () => {
        const snap: any = await (await fetch(`${h.base}/api/conversations/${chat.id}`)).json();
        return snap.conversation.status === 'completed';
      });
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length, 2);
    } finally {
      await h.close();
    }
  });

  it('103-P1-02: handover-resume refuses 409 INCOMING_WORK_UNCONFIRMED when an incoming work is uncertain', async () => {
    const h = await startIsolatedGeminiManager({reportWorkMode: 'none'});
    try {
      // Enable autoDispatch and send an incoming work that completes without report_work -> uncertain
      const adRes = await fetch(`${h.base}/api/dispatcher/auto-dispatch`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({enabled: true}),
      });
      assert.equal(adRes.status, 200);

      const sendRes = await fetch(`${h.base}/api/workspace/send`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          to: `${h.projectId}/${h.entityName}`,
          key: 'p1-02-uncertain-' + randomUUID().slice(0, 8),
          text: 'Incoming task without report_work',
        }),
      });
      const sendBody = await sendRes.text();
      assert.equal(sendRes.status, 201, `POST /api/workspace/send failed: ${sendBody}`);
      const createdWork: any = JSON.parse(sendBody).work;

      // Wait until incoming work runs and settles into 'uncertain'
      const workSnap: any = await waitFor(async () => {
        const ws: any = await (await fetch(`${h.base}/api/workspace`)).json();
        const found = (ws.work || []).find((w: any) => w.id === createdWork.id);
        return found?.status === 'uncertain' ? found : null;
      });
      const chatId = workSnap.conversationId;
      assert.ok(chatId);
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length, 1);

      // Ordinary POST /messages returns 409 INCOMING_WORK_UNCONFIRMED
      const msgRes = await fetch(`${h.base}/api/conversations/${chatId}/messages`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id: randomUUID(), text: 'Continue anyway', attachments: [], mode: 'after_step'}),
      });
      assert.equal(msgRes.status, 409);
      assert.equal(((await msgRes.json()) as any).code, 'INCOMING_WORK_UNCONFIRMED');

      // Direct handover-resume MUST ALSO refuse 409 INCOMING_WORK_UNCONFIRMED with 0 extra prompts
      const hrRes = await fetch(`${h.base}/internal/conversations/${chatId}/handover-resume`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({resumeId: 'hr-bypass-uncertain', text: 'Continue anyway'}),
      });
      assert.equal(hrRes.status, 409);
      assert.equal(((await hrRes.json()) as any).code, 'INCOMING_WORK_UNCONFIRMED');

      await new Promise((r) => setTimeout(r, 400));
      assert.equal(
        readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length,
        1,
        'Uncertain incoming work must never receive a second native prompt via handover-resume',
      );
    } finally {
      await h.close();
    }
  });

  it('103-P1-03: POST /api/workspace/work/:id/resume triggers exactly one new autoDispatch delivery and completes', async () => {
    const h = await startIsolatedGeminiManager({reportWorkMode: 'waiting_then_complete'});
    try {
      const adRes = await fetch(`${h.base}/api/dispatcher/auto-dispatch`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({enabled: true}),
      });
      assert.equal(adRes.status, 200);

      const sendRes = await fetch(`${h.base}/api/workspace/send`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          to: `${h.projectId}/${h.entityName}`,
          key: 'p1-03-resume-' + randomUUID().slice(0, 8),
          text: 'Incoming task requesting owner decision',
        }),
      });
      const sendBody = await sendRes.text();
      assert.equal(sendRes.status, 201, `POST /api/workspace/send failed: ${sendBody}`);
      const createdWork: any = JSON.parse(sendBody).work;

      // Wait for turn 1 to report waiting_owner and settle
      await waitFor(async () => {
        const ws: any = await (await fetch(`${h.base}/api/workspace`)).json();
        const found = (ws.work || []).find((w: any) => w.id === createdWork.id);
        return found?.status === 'waiting_owner' ? found : null;
      });
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length, 1);

      // Owner resumes the incoming work with a resolution
      const resumeRes = await fetch(`${h.base}/api/workspace/work/${createdWork.id}/resume`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({resolution: 'Approved by owner, finish the task'}),
      });
      assert.equal(resumeRes.status, 200);

      // Must auto-dispatch ONCE more and reach status 'completed'
      const completedWork: any = await waitFor(async () => {
        const ws: any = await (await fetch(`${h.base}/api/workspace`)).json();
        const found = (ws.work || []).find((w: any) => w.id === createdWork.id);
        return found?.status === 'completed' ? found : null;
      });
      assert.equal(completedWork.status, 'completed');
      assert.equal(
        readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length,
        2,
        'Owner resume must produce exactly one new delivery (2 total prompts)',
      );
    } finally {
      await h.close();
    }
  });

  it('103-P1-04: sibling works in the same root tree do NOT consume the 5/5 auto-continue cap of a new work', (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);
    const stops = new OwnerStopStore(store);
    const project = randomUUID();
    const specs = ['Lead', 'Worker'].map((entity) => ({project, entity, charter: `${entity}.md`, cwd: '.'})) as EntitySpec[];
    mail.sync(specs);
    const [leadId, workerId] = specs.map((s) => mail.resolve(`${project}/${s.entity}`).id);

    const leadChat = store.create({engine: 'gemini', profile: '.gemini', cwd: '.', project, entity: 'Lead', entityId: leadId, nativeId: 'nat-lead'});
    const workerChat = store.create({engine: 'codex', profile: '.codex', cwd: '.', project, entity: 'Worker', entityId: workerId, nativeId: 'nat-worker'});
    const disp = new Dispatcher({projects: '.', work: '.'} as any, store, {specs: () => specs, changed: () => {}});
    const auto = disp.setAutoDispatch(true);
    const stopRev = () => stopRevision(stops.snapshot(store.get(workerChat.id), {laneControl: 'open', projectControl: 'open'}))!;

    const ownerInput = 'owner-' + randomUUID();
    store.enqueue(leadChat.id, ownerInput, 'Run 6 sequential works', []);
    store.patchMessage(ownerInput, {status: 'accepted', nativeTurnId: 'lead-turn-1'});
    const rootTask = tasks.bind(leadChat.id, ownerInput)!;

    // Complete 5 sibling works under the SAME rootTask
    for (let s = 1; s <= 5; s++) {
      const sib = mail.submit(leadId, {to: workerId, key: `sib-${s}-${randomUUID().slice(0, 6)}`, parent: rootTask.id, text: `Sibling ${s}`}).work;
      const mid = mail.attachAutoDispatch(sib.id, workerChat.id, () => {}, {
        expectedStopRevision: stopRev(),
        policyUpdatedAt: 1,
        autoDispatchSince: auto.since,
        cutoffWorkRowId: auto.cutoffWorkRowId,
        ownerConversationId: leadChat.id,
        ownerInputId: ownerInput,
        ownerTaskId: rootTask.id,
      })!;
      store.patchMessage(mid, {status: 'accepted', nativeTurnId: `sib-turn-${s}`});
      mail.started(store.message(mid)!);
      mail.report(workerChat.id, {status: 'completed', summary: `Sibling ${s} done`});
      store.patchMessage(mid, {status: 'completed', completionPending: false});
      mail.finished(store.message(mid)!, 'completed');
    }

    // Now the 6th sibling work MUST still get 1 initial + 5 continuations (6 dispatches total), NOT fail on turn 1!
    const sixth = mail.submit(leadId, {to: workerId, key: 'sib-6-' + randomUUID().slice(0, 6), parent: rootTask.id, text: 'Sixth work'}).work;
    let dispatches = 0;
    for (let step = 1; step <= 6; step++) {
      const mid = mail.attachAutoDispatch(sixth.id, workerChat.id, () => {}, {
        expectedStopRevision: stopRev(),
        policyUpdatedAt: 1,
        autoDispatchSince: auto.since,
        cutoffWorkRowId: auto.cutoffWorkRowId,
        ownerConversationId: leadChat.id,
        ownerInputId: ownerInput,
        ownerTaskId: rootTask.id,
      });
      assert.ok(mid, `Sixth work dispatch #${step} must be admitted despite 5 completed siblings`);
      dispatches++;
      store.patchMessage(mid!, {status: 'accepted', nativeTurnId: `sixth-turn-${step}`});
      mail.started(store.message(mid!)!);
      mail.report(workerChat.id, {status: 'continue', summary: `Step ${step}`, nextStep: `Do step ${step + 1}`});
      store.patchMessage(mid!, {status: 'completed', completionPending: false});
      mail.finished(store.message(mid!)!, 'completed');
      const updated = mail.get(sixth.id);
      if (step < 6) {
        assert.equal(updated.status, 'queued', `Step ${step} must stay queued (not prematurely hit 5/5)`);
      } else {
        assert.equal(updated.status, 'waiting_owner', 'Step 6 (5th continuation) must hit 5/5 cap');
        assert.match(updated.reason, /5\/5/);
      }
    }
    assert.equal(dispatches, 6);
  });

  it('103-P1-05: project Stop during cold Gemini session/new keeps handover queued in idle (not failed), and resuming project sends it once', async () => {
    const h = await startIsolatedGeminiManager();
    try {
      const createRes = await fetch(`${h.base}/api/conversations`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          project: h.projectId,
          entity: h.entityName,
          entityId: h.entityId,
          engine: 'gemini',
          profile: '.gemini-test',
          cwd: h.root,
          model: 'gemini-4-carbon',
          effort: 'low',
        }),
      });
      const createBody = await createRes.text();
      assert.equal(createRes.status, 201, `POST /api/conversations failed: ${createBody}`);
      const chat: any = JSON.parse(createBody);

      // Hold cold session/new open while we trigger project Stop
      fs.writeFileSync(path.join(h.gateDir, 'hold-session-new'), '1');
      const resumeId = 'handover-p1-05-' + randomUUID().slice(0, 8);
      const payload = {resumeId, text: 'Resume after cold handover'};
      const hr1 = await fetch(`${h.base}/internal/conversations/${chat.id}/handover-resume`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
      assert.equal(hr1.status, 202);

      // Wait until ACP enters session/new
      await waitFor(async () => readAcpLog(h.logPath).some((e) => e.method === 'session/new'));

      // Stop project while session/new is in flight, then release session/new
      const stopRes = await fetch(`${h.base}/api/workspace/project-policy`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({project: h.projectId, mode: 'paused'}),
      });
      assert.equal(stopRes.status, 200);
      fs.unlinkSync(path.join(h.gateDir, 'hold-session-new'));

      // Wait for pump to unwind cleanly: chat must become 'idle' (NOT 'failed'!), message stays 'queued', 0 prompts sent
      await waitFor(async () => {
        const snap: any = await (await fetch(`${h.base}/api/conversations/${chat.id}`)).json();
        return snap.conversation.status === 'idle';
      });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length, 0);
      const snapWhileStopped: any = await (await fetch(`${h.base}/api/conversations/${chat.id}`)).json();
      assert.equal(snapWhileStopped.conversation.status, 'idle', 'Project Stop during cold prepare must NOT mark chat failed');
      assert.equal(snapWhileStopped.messages.find((m: any) => m.id === resumeId)?.status, 'queued');

      // Resume project -> original handover receipt must dispatch ONCE
      const resumeProj = await fetch(`${h.base}/api/workspace/project-policy`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({project: h.projectId, mode: 'auto'}),
      });
      assert.equal(resumeProj.status, 200);

      // Exact duplicate handover-resume returns 200 duplicate:true and NEVER causes a 2nd send
      const hrDup = await fetch(`${h.base}/internal/conversations/${chat.id}/handover-resume`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload),
      });
      assert.equal(hrDup.status, 200);
      assert.equal(((await hrDup.json()) as any).duplicate, true);

      await waitFor(async () => {
        const snap: any = await (await fetch(`${h.base}/api/conversations/${chat.id}`)).json();
        return snap.conversation.status === 'completed';
      });
      assert.equal(
        readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length,
        1,
        'After lifting project Stop, the queued handover receipt must send exactly once',
      );
    } finally {
      await h.close();
    }
  });

  it('103-P1-06: waiting_children parent wakes automatically when colleague child completes even when autoContinue is false (unless Stopped)', (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const mail = new WorkspaceMail(store);
    const tasks = new OwnerTasks(store, mail);
    const stops = new OwnerStopStore(store);
    const project = randomUUID();
    const specs = ['Advisor', 'Orchestration'].map((entity) => ({project, entity, charter: `${entity}.md`, cwd: '.'})) as EntitySpec[];
    mail.sync(specs);
    const [advisorId, orchId] = specs.map((s) => mail.resolve(`${project}/${s.entity}`).id);

    // Exact live state after POST /messages: autoContinue is FALSE!
    const advChat = store.create({
      engine: 'gemini',
      profile: '.gemini',
      cwd: '.',
      project,
      entity: 'Advisor',
      entityId: advisorId,
      nativeId: 'nat-advisor',
      autoContinue: false,
    });
    const orchChat = store.create({
      engine: 'codex',
      profile: '.codex',
      cwd: '.',
      project,
      entity: 'Orchestration',
      entityId: orchId,
      nativeId: 'nat-orch',
    });

    const disp = new Dispatcher({projects: '.', work: '.'} as any, store, {specs: () => specs, changed: () => {}});
    const auto = disp.setAutoDispatch(true);
    mail.setParentWakeAdmission((c) => !c.ownerStop?.stopped && !stops.project(c.project)?.stopped);

    const ownerMsg = 'owner-' + randomUUID();
    const advTurn = 'gemini-' + ownerMsg;
    store.enqueue(advChat.id, ownerMsg, 'Run audit in Orchestration', []);
    store.patchMessage(ownerMsg, {
      status: 'accepted',
      nativeTurnId: advTurn,
      turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: advTurn, inputId: ownerMsg},
    });
    const parentTask = tasks.bind(advChat.id, ownerMsg)!;

    const childWork = mail.submit(advisorId, {
      to: orchId,
      key: 'audit-child-' + randomUUID().slice(0, 8),
      parent: parentTask.id,
      text: 'Audit SEQ 103',
    }).work;
    const stopRevOrch = stopRevision(stops.snapshot(orchChat, {laneControl: 'open', projectControl: 'open'}))!;
    const childMid = mail.attachAutoDispatch(childWork.id, orchChat.id, () => {}, {
      expectedStopRevision: stopRevOrch,
      policyUpdatedAt: 1,
      autoDispatchSince: auto.since,
      cutoffWorkRowId: auto.cutoffWorkRowId,
      ownerConversationId: advChat.id,
      ownerInputId: ownerMsg,
      ownerTaskId: parentTask.id,
    })!;

    // Advisor finishes its turn with report_task(waiting_children) while autoContinue === false
    tasks.report(advChat.id, {status: 'waiting_children', summary: 'Waiting for Orchestration'});
    store.patchMessage(ownerMsg, {status: 'completed', completionPending: false});
    store.update(advChat.id, {
      status: 'waiting_children',
      error: null,
      executionBinding: {engine: 'gemini', profile: '.gemini', nativeSessionId: 'nat-advisor', executionHostId: null},
      currentExecution: {
        version: 1,
        conversationId: advChat.id,
        inputId: ownerMsg,
        turnId: advTurn,
        nativeSessionId: 'nat-advisor',
        phase: 'finished',
        startStatus: 'unavailable',
        startedAt: null,
        startSource: null,
        precision: null,
        turnIdentity: {quality: 'adapter_input_id', nativeTurnId: null, adapterTurnId: advTurn, inputId: ownerMsg},
      },
    });
    tasks.finished(advChat.id, ownerMsg, 'completed');
    tasks.disposition.final(advChat.id, ownerMsg, advTurn);
    assert.equal(mail.get(parentTask.id).status, 'waiting_children');
    assert.equal(store.get(advChat.id).autoContinue, false);

    // Orchestration completes its child work
    store.patchMessage(childMid, {status: 'accepted', nativeTurnId: 'orch-turn-1'});
    mail.started(store.message(childMid)!);
    mail.report(orchChat.id, {status: 'completed', summary: 'Audit verdict ready'});
    store.patchMessage(childMid, {status: 'completed', completionPending: false});
    store.update(orchChat.id, {
      status: 'completed',
      error: null,
      executionBinding: {engine: 'codex', profile: '.codex', nativeSessionId: 'nat-orch', executionHostId: null},
      currentExecution: {
        version: 1,
        conversationId: orchChat.id,
        inputId: childMid,
        turnId: 'orch-turn-1',
        nativeSessionId: 'nat-orch',
        phase: 'finished',
        startStatus: 'known',
        startedAt: '2026-11-29T05:40:00.000Z',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
    mail.finished(store.message(childMid)!, 'completed');

    // Advisor MUST automatically wake with parentWake despite autoContinue === false!
    const wake = nextQueued(store, advChat.id);
    assert.ok(wake?.parentWake, 'waiting_children parent MUST wake automatically when colleague child completes even if autoContinue=false');
    assert.equal(store.inputDispatchAllowed(wake!), true);
  });

  it('103-V2-P1-01: active project Stop refuses new Codex turn/steer with or without expectedCurrentSessionRevision while keeping prior steer ID idempotent', async () => {
    const h = await startIsolatedGeminiManager({workerEngine: 'codex'});
    try {
      const created = await httpJson(h.base, 'POST', '/api/conversations', {
        project: h.projectId,
        entity: h.entityName,
        entityId: h.entityId,
        engine: 'codex',
        profile: '.codex-test',
        model: 'gpt-5.4',
        cwd: h.root,
      });
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const chatId = created.data.id as string;

      // Hold Codex turn A open so we can exercise turn/steer while running
      const holdCodex = path.join(h.gateDir, 'hold-codex-turn');
      fs.writeFileSync(holdCodex, '1', 'utf8');

      const msgA = 'codex-msg-a-' + randomUUID();
      const sendA = await httpJson(h.base, 'POST', `/api/conversations/${chatId}/messages`, {
        id: msgA,
        text: 'Long Codex turn A',
        mode: 'after_step',
      });
      assert.equal(sendA.status, 202, JSON.stringify(sendA.data));

      await waitFor(async () => {
        const starts = readAcpLog(h.logPath).filter((e) => e.method === 'turn/start');
        if (starts.length >= 1) return true;
        const d = await httpJson(h.base, 'GET', `/api/conversations/${chatId}`);
        if (d.data?.conversation?.error) throw new Error('Chat failed before turn/start: ' + d.data.conversation.error);
        return false;
      }, 6000);
      const runningDetail = await waitFor(async () => {
        const d = await httpJson(h.base, 'GET', `/api/conversations/${chatId}?view=chat`);
        return d.data.conversation?.status === 'running' && d.data.steerTurnId ? d.data : null;
      }, 6000);
      const turnId = runningDetail.steerTurnId as string;

      // Control steer BEFORE project Stop (without expectedCurrentSessionRevision) -> 202 and 1 turn/steer
      const steer1Id = 'steer-before-stop-' + randomUUID();
      const steer1 = await httpJson(h.base, 'POST', `/api/conversations/${chatId}/messages`, {
        id: steer1Id,
        text: 'Control steer before project Stop',
        mode: 'steer',
        expectedTurnId: turnId,
      });
      assert.equal(steer1.status, 202, JSON.stringify(steer1.data));
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'turn/steer').length, 1);

      // Activate project Stop
      const stopRes = await httpJson(h.base, 'POST', '/api/workspace/project-policy', {
        project: h.projectId,
        mode: 'paused',
      });
      assert.equal(stopRes.status, 200, JSON.stringify(stopRes.data));

      // New steer WITHOUT expectedCurrentSessionRevision MUST be refused (409 STOPPED) with 0 new turn/steer!
      const steer2 = await httpJson(h.base, 'POST', `/api/conversations/${chatId}/messages`, {
        id: 'steer-after-stop-norev-' + randomUUID(),
        text: 'Must be refused under project Stop without revision',
        mode: 'steer',
        expectedTurnId: turnId,
      });
      assert.equal(steer2.status, 409, JSON.stringify(steer2.data));
      assert.equal(steer2.data.notAccepted, true);
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'turn/steer').length, 1);

      // Paired request WITH current controlRevision MUST also be refused (409) with 0 new turn/steer!
      const stoppedDetail = await httpJson(h.base, 'GET', `/api/conversations/${chatId}`);
      const controlRev = stoppedDetail.data.currentSession?.controlRevision;
      const steer3 = await httpJson(h.base, 'POST', `/api/conversations/${chatId}/messages`, {
        id: 'steer-after-stop-rev-' + randomUUID(),
        text: 'Must be refused under project Stop with revision',
        mode: 'steer',
        expectedTurnId: turnId,
        expectedCurrentSessionRevision: controlRev,
      });
      assert.equal(steer3.status, 409, JSON.stringify(steer3.data));
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'turn/steer').length, 1);

      // Idempotent retry of the pre-Stop steer1Id MUST still return original receipt (202 duplicate:true) with 0 new turn/steer!
      const steer1Retry = await httpJson(h.base, 'POST', `/api/conversations/${chatId}/messages`, {
        id: steer1Id,
        text: 'Control steer before project Stop',
        mode: 'steer',
        expectedTurnId: turnId,
      });
      assert.equal(steer1Retry.status, 202, JSON.stringify(steer1Retry.data));
      assert.equal(steer1Retry.data.duplicate, true);
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'turn/steer').length, 1);

      fs.unlinkSync(holdCodex);
    } finally {
      await h.close();
    }
  });

  it('103-V2-P1-02: project Stop during cold Gemini session/new of incoming autoDispatch work releases A cleanly to queued so lifting Stop runs A and B without deadlock (preserving noReplay for uncertain)', async () => {
    const h = await startIsolatedGeminiManager({reportWorkMode: 'complete_every'});
    try {
      const enable = await httpJson(h.base, 'POST', '/api/dispatcher/auto-dispatch', {enabled: true});
      assert.equal(enable.status, 200, JSON.stringify(enable.data));

      // Hold cold session/new before first session/prompt
      const holdNew = path.join(h.gateDir, 'hold-session-new');
      fs.writeFileSync(holdNew, '1', 'utf8');

      // Send incoming work A to Gemini Worker
      const sendA = await httpJson(h.base, 'POST', '/api/workspace/send', {
        to: `${h.projectId}/${h.entityName}`,
        key: 'v2-p1-02-work-a-' + randomUUID().slice(0, 8),
        text: 'Incoming work A stopped during cold session/new',
      });
      assert.equal(sendA.status, 201, JSON.stringify(sendA.data));
      const workAId = sendA.data.work.id as string;

      // Wait until Gemini ACP enters session/new (before session/prompt)
      await waitFor(async () => {
        return readAcpLog(h.logPath).some((e) => e.method === 'session/new');
      });
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length, 0);

      // Activate project Stop while session/new is in flight, then release session/new
      const stopRes = await httpJson(h.base, 'POST', '/api/workspace/project-policy', {
        project: h.projectId,
        mode: 'paused',
      });
      assert.equal(stopRes.status, 200, JSON.stringify(stopRes.data));
      fs.unlinkSync(holdNew);

      // A must unwind cleanly back to queued (NOT stuck in dispatched!) and 0 prompts sent
      await waitFor(async () => {
        const st = await httpJson(h.base, 'GET', '/api/workspace');
        const wa = (st.data.work || []).find((w: any) => w.id === workAId);
        return wa?.status === 'queued';
      });
      assert.equal(
        readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length,
        0,
        '0 session/prompt allowed while project Stop is active',
      );

      // Lift project Stop and send work B to the same recipient
      const resumeRes = await httpJson(h.base, 'POST', '/api/workspace/project-policy', {
        project: h.projectId,
        mode: 'auto',
      });
      assert.equal(resumeRes.status, 200, JSON.stringify(resumeRes.data));

      const sendB = await httpJson(h.base, 'POST', '/api/workspace/send', {
        to: `${h.projectId}/${h.entityName}`,
        key: 'v2-p1-02-work-b-' + randomUUID().slice(0, 8),
        text: 'Incoming work B after lifting Stop',
      });
      assert.equal(sendB.status, 201, JSON.stringify(sendB.data));
      const workBId = sendB.data.work.id as string;

      // BOTH A and B must execute cleanly once each and complete!
      await waitFor(async () => {
        const st = await httpJson(h.base, 'GET', '/api/workspace');
        const wa = (st.data.work || []).find((w: any) => w.id === workAId);
        const wb = (st.data.work || []).find((w: any) => w.id === workBId);
        return wa?.status === 'completed' && wb?.status === 'completed';
      }, 15000);
      assert.equal(
        readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length,
        2,
        'Exactly 2 session/prompt calls expected: 1 for A and 1 for B',
      );

      // Paired noReplay control: requeueUnstartedDispatched MUST refuse sending/uncertain works
      const checkStore = new Store(':memory:');
      try {
        const checkMail = new WorkspaceMail(checkStore);
        const proj = randomUUID();
        const specs = ['Lead', 'Worker'].map((entity) => ({project: proj, entity, charter: `${entity}.md`, cwd: '.'})) as EntitySpec[];
        checkMail.sync(specs);
        const [fromId, toId] = specs.map((s) => checkMail.resolve(`${proj}/${s.entity}`).id);
        const chat = checkStore.create({engine: 'gemini', profile: '.gemini', cwd: '.', project: proj, entity: 'Worker', entityId: toId});
        const w = checkMail.submit(fromId, {to: toId, key: 'noreplay-check', text: 'Uncertain work'}).work;
        const mid = checkMail.attachAutoDispatch(w.id, chat.id, () => {}, {
          expectedStopRevision: 'rev-0',
          policyUpdatedAt: 1,
          autoDispatchSince: 1,
          cutoffWorkRowId: 0,
        })!;
        // Transition to sending (native outcome unknown) -> MUST refuse requeue!
        checkStore.patchMessage(mid, {status: 'sending'});
        assert.equal(checkMail.requeueUnstartedDispatched(w.id, mid), false, 'Must NEVER requeue a sending message (noReplay)');
        checkMail.finished(checkStore.message(mid)!, 'uncertain');
        assert.equal(checkMail.get(w.id).status, 'uncertain');
        assert.equal(checkMail.requeueUnstartedDispatched(w.id, mid), false, 'Must NEVER requeue an uncertain work (noReplay)');
      } finally {
        checkStore.close();
      }
    } finally {
      await h.close();
    }
  });

  it('103-V2-P2-02: owner-resumed delivery via /resume does not consume one of the 5 automatic continue steps', (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const mail = new WorkspaceMail(store);
    const project = randomUUID();
    const specs = ['Lead', 'Worker'].map((entity) => ({project, entity, charter: `${entity}.md`, cwd: '.'})) as EntitySpec[];
    mail.sync(specs);
    const [leadId, workerId] = specs.map((s) => mail.resolve(`${project}/${s.entity}`).id);
    const chat = store.create({engine: 'gemini', profile: '.gemini', cwd: '.', project, entity: 'Worker', entityId: workerId});
    const w = mail.submit(leadId, {to: workerId, key: 'owner-resume-budget', text: 'Work with owner resume'}).work;

    const runStep = (report: {status: 'waiting_owner' | 'continue'; summary: string; nextStep?: string}) => {
      const mid = mail.attachAutoDispatch(w.id, chat.id, () => {}, {
        expectedStopRevision: 'open-0',
        policyUpdatedAt: 1,
        autoDispatchSince: 1,
        cutoffWorkRowId: 0,
      })!;
      assert.ok(mid);
      store.patchMessage(mid, {status: 'accepted', nativeTurnId: 't-' + mid});
      mail.started(store.message(mid)!);
      mail.report(chat.id, report);
      store.patchMessage(mid, {status: 'completed', completionPending: false});
      mail.finished(store.message(mid)!, 'completed');
      return mail.get(w.id);
    };

    // Initial delivery -> waiting_owner -> owner explicitly calls /resume
    assert.equal(runStep({status: 'waiting_owner', summary: 'Need check'}).status, 'waiting_owner');
    mail.resume(w.id, 'Approved by owner');

    // Simulate Stop interrupting cold prepare of the owner-resumed delivery BEFORE native send:
    // requeueUnstartedDispatched MUST preserve ownerResumed so the replacement delivery still grants 5 auto-continues!
    const abortedOwnerMid = mail.attachAutoDispatch(w.id, chat.id, () => {}, {
      expectedStopRevision: 'open-0',
      policyUpdatedAt: 1,
      autoDispatchSince: 1,
      cutoffWorkRowId: 0,
    })!;
    assert.ok(abortedOwnerMid);
    assert.equal(mail.requeueUnstartedDispatched(w.id, abortedOwnerMid), true);
    assert.equal(mail.get(w.id).reason, 'Continuation authorized by owner');

    // Owner-resumed delivery + 4 automatic continues -> all 5 continue reports must queue (not prematurely hit 5/5!)
    for (let step = 1; step <= 5; step++) {
      const after = runStep({status: 'continue', summary: `Step ${step}`, nextStep: `Next ${step + 1}`});
      assert.equal(after.status, 'queued', `Auto-continue ${step}/5 must still queue after an owner-resumed delivery`);
    }
    // 6th automatic continue (after 5 auto-continues beyond initial + owner-resumed) hits 5/5!
    const limitHit = runStep({status: 'continue', summary: 'Step 6', nextStep: 'Next 7'});
    assert.equal(limitHit.status, 'waiting_owner', 'After 5 automatic continuations, limit 5/5 must ask owner');
  });

  it('103-V3-P1-01: Stop during cold prepare of report_work(continue) preserves nextStep verbatim across requeue and delivers it once after Resume', async () => {
    const h = await startIsolatedGeminiManager({reportWorkMode: 'continue_then_verify_nextstep'});
    try {
      const expectedStep = 'Read only the signed appendix, do not repeat the original step';
      const enable = await httpJson(h.base, 'POST', '/api/dispatcher/auto-dispatch', {enabled: true});
      assert.equal(enable.status, 200, JSON.stringify(enable.data));

      // Hold prompt #1 briefly so we can stop project BEFORE prompt #2 is dispatched, OR hold session/resume after restart;
      // Here we first let prompt #1 run and report_work(continue, nextStep) while stopping project immediately after prompt #1 finishes
      // (and also verify a cold session/resume Stop via manager restart? Even better: stop project during hold-prompt-1 so the
      // continue turn queues cleanly, OR stop during hold-session-new after releasing idle agent - let's test the exact cold Stop during session/resume!).
      const holdPrompt1 = path.join(h.gateDir, 'hold-prompt-1');
      fs.writeFileSync(holdPrompt1, '1', 'utf8');

      const sendRes = await httpJson(h.base, 'POST', '/api/workspace/send', {
        to: `${h.projectId}/${h.entityName}`,
        key: 'v3-p1-01-nextstep-' + randomUUID().slice(0, 8),
        text: 'Original multi-step task',
      });
      assert.equal(sendRes.status, 201, JSON.stringify(sendRes.data));
      const workId = sendRes.data.work.id as string;

      // Wait for prompt #1 to arrive in ACP
      await waitFor(async () => readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length === 1);

      // Pause project right before prompt #1 finishes so we can test direct requeueUnstartedDispatched AND live HTTP cold Stop!
      // First release prompt #1 while holding prompt #2? Better: close the idle agent via release? No - pause before prompt #1 finishes
      // would keep it in queued without dispatching. Instead, let prompt #1 finish with project OPEN while we pause right as prompt #2 enters prepare!
      // Even cleaner & deterministic:
      // 1) Pause project, release prompt #1 -> work transitions to queued with report.status='continue' and nextStep saved.
      // 2) Release chat (so Gemini agent closes -> next dispatch will be COLD session/resume!), then unpause project while holding hold-session-new!
      // 3) Once cold session/resume enters hold-session-new (work is 'dispatched', w.report was cleared!), STOP project and release hold-session-new!
      // 4) Work unwinds via requeueUnstartedDispatched (MUST restore w.report.nextStep!) with 0 second prompts!
      // 5) Lift project Stop -> prompt #2 arrives in ACP containing verbatim expectedStep and completes!
      const stop1 = await httpJson(h.base, 'POST', '/api/workspace/project-policy', {
        project: h.projectId,
        mode: 'paused',
      });
      assert.equal(stop1.status, 200);
      fs.unlinkSync(holdPrompt1);

      // Wait for turn #1 to finish and leave work queued with report.status === 'continue'
      const workAfter1 = await waitFor(async () => {
        const st = await httpJson(h.base, 'GET', '/api/workspace');
        const w = (st.data.work || []).find((x: any) => x.id === workId);
        return w?.status === 'queued' && w?.report?.status === 'continue' ? w : null;
      });
      const chatId = workAfter1.conversationId as string;
      assert.ok(chatId);
      assert.equal(workAfter1.report.nextStep, expectedStep);

      // Full manager restart so the next Gemini dispatch is 100% cold (session/resume) from SQLite!
      await h.restart();

      // Now hold cold session/resume (fake-acp waits on hold-session-new for both session/new and session/resume)
      const holdCold = path.join(h.gateDir, 'hold-session-new');
      fs.writeFileSync(holdCold, '1', 'utf8');

      // Resume project -> workspaceTick attaches continue turn #2 (clearing w.report!) and starts cold session/resume
      const res1 = await httpJson(h.base, 'POST', '/api/workspace/project-policy', {
        project: h.projectId,
        mode: 'auto',
      });
      assert.equal(res1.status, 200);

      await waitFor(async () => {
        const opens = readAcpLog(h.logPath).filter((e) => e.method === 'session/new' || e.method === 'session/resume');
        return opens.length >= 2;
      });
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length, 1);

      // Stop project DURING cold session/resume of continue turn #2, then release cold gate!
      const stop2 = await httpJson(h.base, 'POST', '/api/workspace/project-policy', {
        project: h.projectId,
        mode: 'paused',
      });
      assert.equal(stop2.status, 200);
      fs.unlinkSync(holdCold);

      // Work MUST unwind to queued AND preserve report.nextStep verbatim with 0 second prompts!
      const workAfterColdStop = await waitFor(async () => {
        const st = await httpJson(h.base, 'GET', '/api/workspace');
        const w = (st.data.work || []).find((x: any) => x.id === workId);
        return w?.status === 'queued' ? w : null;
      });
      assert.equal(
        workAfterColdStop.report?.nextStep,
        expectedStep,
        'requeueUnstartedDispatched MUST restore priorReport.nextStep verbatim',
      );
      assert.equal(readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt').length, 1);

      // Lift project Stop -> continue turn #2 MUST deliver verbatim expectedStep once and complete!
      const res2 = await httpJson(h.base, 'POST', '/api/workspace/project-policy', {
        project: h.projectId,
        mode: 'auto',
      });
      assert.equal(res2.status, 200);

      await waitFor(async () => {
        const st = await httpJson(h.base, 'GET', '/api/workspace');
        const w = (st.data.work || []).find((x: any) => x.id === workId);
        return w?.status === 'completed';
      }, 15000);

      const prompts = readAcpLog(h.logPath).filter((e) => e.method === 'session/prompt');
      assert.equal(prompts.length, 2, 'Exactly 2 native prompts total expected');
      assert.ok(
        prompts[1].text?.includes(expectedStep),
        `Second native prompt must contain agreed nextStep verbatim, got: ${prompts[1].text}`,
      );
    } finally {
      await h.close();
    }
  });
});
