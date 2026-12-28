import assert from 'node:assert/strict';
import {execFileSync, type ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter, once} from 'node:events';
import fs from 'node:fs';
import type {IncomingMessage, ServerResponse} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {PassThrough, Readable} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {materializeAttachment} from '../src/attachment-storage.ts';
import {ChatDeltaCache} from '../src/chat-delta.ts';
import {CHECKS_V1_MAX_BYTES, listTaskCheckReports} from '../src/checks-v1.ts';
import type {Config} from '../src/config.ts';
import {closeContentReadStores} from '../src/content-storage.ts';
import {body} from '../src/http.ts';
import {handleConversationReadRoute} from '../src/manager-conversation-read-routes.ts';
import {handleManagerWorkspaceRoute} from '../src/manager-workspace-routes.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {ingestPitfalls, installPitfallsInboxSchema, listPitfallsInbox} from '../src/pitfalls-inbox.ts';
import {SidecarAuditService, type SidecarEngineExecutor} from '../src/sidecar-audit.ts';
import {Store} from '../src/store.ts';
import {WorkerPoolService, type WorkerPoolDeps} from '../src/worker-pool.ts';
import {activeWorkerBatches} from '../src/worker-pool-active.ts';
import {runWorkerVerifyCommand} from '../src/worker-pool-git.ts';
import type {StartWorkerItemRequest} from '../src/worker-pool-schema.ts';
import {runWslVerify, wslWorkerEnvScript} from '../src/worker-pool-wsl.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {createTestManagerContext} from './manager-test-context.ts';

const success = {stdout: '', stderr: '', exitCode: 0, exitSignal: null, timedOut: false, aborted: false};
const pitfall = 'Check the destination before copying files.';
const output = 'Done\n## Learned Pitfalls\n- ' + pitfall;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args,
  ], {cwd, encoding: 'utf8', windowsHide: true}).trim();
}

async function waitFor(done: () => boolean) {
  const deadline = Date.now() + 20000;
  while (!done()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the service');
    await delay(15);
  }
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'checks-wiring-'));
  const dir = (name: string) => {
    fs.mkdirSync(path.join(root, name));
    return path.join(root, name);
  };
  const repo = dir('repo');
  const cfg: Config = {
    work: dir('work'), cache: dir('cache'), runtime: dir('runtime'), attachmentsPath: dir('attachments'),
    projects: dir('projects'), kit: path.resolve('scripts'), userRoot: root, assets: root,
    node: process.execPath, codex: 'codex', claude: 'claude', powershell: 'pwsh', python: 'python',
    host: 'localhost', port: 0, managerPort: 0, testMode: true,
    workerPool: {
      enabled: true, spawnJitterMinMs: 0, spawnJitterMaxMs: 0, allowedWslDistros: ['dev'],
      profiles: {primary: {enabled: true, engine: 'codex', maxConcurrent: 4, weight: 10}},
    },
  };
  const store = new Store(path.join(root, 'test.sqlite'));
  const workspaceMail = new WorkspaceMail(store);
  const ownerTasks = new OwnerTasks(store, workspaceMail);
  const profile = {engine: 'codex', id: 'primary', model: 'base', effort: 'low', hasLogin: true, path: dir('profile')} as const;
  const {id} = store.create({
    title: 'Review', project: 'demo', entity: 'Reviewer', entityId: 'demo-reviewer', cwd: repo,
    engine: profile.engine, profile: profile.id, model: profile.model, effort: profile.effort,
  });
  const ownerId = randomUUID();
  store.enqueue(id, ownerId, 'Review changes', []);
  store.patchMessage(ownerId, {status: 'accepted', nativeTurnId: 'turn'});
  ownerTasks.bind(id, ownerId);
  const taskId = store.get(id).activeTaskId!;
  const deps = {
    cfg, store, workspaceMail, ownerTasks, allProfiles: () => [profile],
    isLaneStopped: () => false, isProjectStopped: () => false, notify() {}, event() {}, triggerPump() {},
  };
  const ctx = createTestManagerContext({...deps, chatDelta: new ChatDeltaCache(), body});
  ctx.projectCatalog.value.projects.push({
    id: 'demo', name: 'Demo', manifestRevision: 1, manifestSource: '', manifestSourceHash: '', description: '',
    status: 'active', available: true, registered: true, entry: '', entities: [], warnings: [],
  });
  t.after(async () => {
    await ctx.workerPool?.shutdown();
    await ctx.sidecarAudit?.shutdown();
    store.close();
    closeContentReadStores();
    fs.rmSync(root, {recursive: true, force: true, maxRetries: 3});
  });

  function initRepo() {
    git(repo, 'init', '-q', '-b', 'main', '--object-format=sha1');
    git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'config', 'commit.gpgSign', 'false');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, 'verify.cjs'), producer);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    return git(repo, 'rev-parse', 'HEAD');
  }

  function workers(overrides: Pick<WorkerPoolDeps, 'execWorker' | 'verifyRunner' | 'platform'> = {}) {
    const service = new WorkerPoolService({...deps, execWorker: async () => ({...success, rawOutput: output}), ...overrides});
    ctx.workerPool = service;
    const start = (...items: StartWorkerItemRequest[]) => service.startBatch({
      conversationId: id, request: {key: randomUUID(), workers: items},
    });
    const finish = async (batchId: string) => {
      await waitFor(() => !service.hasActiveWorkers());
      const batch = service.getBatch(batchId)!;
      const runs = service.listWorkersForBatch(batchId);
      const card = store.message(batch.cardMessageId!)!.workerBatch!;
      const wake = store.queuedMessages(id).find(m => m.selfContinue?.batchId === batchId);
      return {runs, card, wake, view: service.formatBatchView(batch, runs)};
    };
    return {service, start, finish};
  }

  function audits(execEngine: SidecarEngineExecutor) {
    return ctx.sidecarAudit = new SidecarAuditService({...deps, execEngine});
  }

  async function request(route: string, data?: object) {
    const url = new URL(route, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    const req = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []), {
      method: data ? 'POST' : 'GET', headers: {'content-type': 'application/json'},
    }) as IncomingMessage;
    let status = 0;
    let response = '';
    const headers: Record<string, string> = {};
    const res = {
      req,
      setHeader(key: string, value: string) { headers[key] = value; },
      getHeader(key: string) { return headers[key]; },
      writeHead(code: number, values: object) { status = code; Object.assign(headers, values); },
      end(payload: Buffer) { response = payload.toString(); },
    } as unknown as ServerResponse;
    const handled = parts[1] === 'conversations'
      ? await handleConversationReadRoute(req, res, url, parts, store.get(id), ctx)
      : await handleManagerWorkspaceRoute(req, res, url, parts, ctx);
    assert.equal(handled, true);
    return {status, headers, data: JSON.parse(response)};
  }
  return {root, repo, cfg, store, db: store.db, ctx, id, taskId, chat: '/api/conversations/' + id,
    initRepo, workers, audits, request};
}

// Real verifyCommand producer. Never print the report, including on failure.
const producer = `
const fs = require('node:fs');
const path = require('node:path');
const [scenario, sha] = process.argv.slice(2);
const file = process.env.COHAVERO_REPORT_PATH;
if (!file || !path.isAbsolute(file) || path.dirname(file) === process.cwd()) process.exit(9);
if (scenario === 'legacy') process.exit(0);
const label = process.env.BUILD_LABEL || 'items';
const check = {
  schemaVersion: 1, checkId: 'quality', headSha: scenario === 'mismatch' ? 'f'.repeat(40) : sha,
  baseSha: sha, status: scenario === 'fail' ? 'fail' : 'pass', durationMs: 12,
  metrics: [{name: label, value: 3}], summary: 'Measured ' + label,
  artifactRefs: [{label, path: 'reports/' + label + '.json'}],
};
const envelope = {schemaVersion: 1, checks: [check, {...check, checkId: 'extra', status: 'warn'}]};
const data = scenario === 'invalid' ? 'invalid-payload' : scenario === 'large' ? 'x'.repeat(${CHECKS_V1_MAX_BYTES + 1})
  : JSON.stringify(scenario === 'multi' ? envelope : check);
fs.writeFileSync(file, data);
if (scenario === 'exit') process.exit(7);
`;

function verifyCommand(scenario: string, sha: string) {
  return 'node verify.cjs ' + scenario + ' ' + sha + (process.platform === 'win32' ? '; exit $LASTEXITCODE' : '');
}

for (const scenario of ['single', 'multi']) {
  test('native verifyCommand projects a ' + scenario + ' report through storage, card, wake and read routes', async t => {
    const h = fixture(t);
    const sha = h.initRepo();
    const pool = h.workers();
    const before = await h.request(h.chat + '/tasks');
    assert.equal('checkReports' in before.data.tasks[0], false);
    const {batch} = await pool.start({
      goal: 'Review', verifyCommand: verifyCommand(scenario, sha), env: {BUILD_LABEL: 'ephemeral-build-value'},
    });
    const {runs: [worker], card, wake, view} = await pool.finish(batch.id);
    assert.equal(worker.status, 'completed', worker.errorMessage ?? '');
    assert.equal(worker.verifyResult?.exitCode, 0);
    const ids = scenario === 'single' ? ['quality'] : ['quality', 'extra'];
    const row = h.db.prepare('SELECT checks_report_json, verify_result_json FROM worker_runs WHERE id = ?').get(worker.id)!;
    assert.deepEqual(JSON.parse(String(row.checks_report_json)), worker.checksReport);
    assert.doesNotMatch(String(row.verify_result_json), /checksReport|Measured/);
    assert.deepEqual(view.workers[0].checksReport, worker.checksReport);
    assert.equal(card.workers[0].verifyOk, true);
    assert.deepEqual(card.workers[0].checksSummary, {
      total: ids.length, passed: 1, warned: ids.length - 1, failed: 0, skipped: 0, revisionVerified: true, schemaError: null,
    });
    assert.ok(wake && wake.text.includes('checks: 1 passed'));
    const structured = JSON.parse(wake.text.split('```json\n')[1].split('\n```')[0]);
    assert.deepEqual(structured.workers[0].checksReport, worker.checksReport);
    const transcript = fs.readFileSync(materializeAttachment(h.store.attachment(worker.transcriptAttachmentId!)).path, 'utf8');
    assert.ok(transcript.includes('checksReport: ' + JSON.stringify(worker.checksReport)));
    const stored = listTaskCheckReports(h.db, {conversationId: h.id});
    assert.deepEqual(stored.map(r => r.checkId), ids);
    for (const r of stored) {
      assert.equal(r.taskId, h.taskId);
      assert.equal(r.projectId, 'demo');
      assert.equal(r.workerId, worker.id);
      assert.equal(r.batchId, batch.id);
      assert.equal(r.expectedHeadSha, sha);
      assert.equal(r.revisionVerified, true);
      assert.equal(r.summary, 'Measured [REDACTED]');
      assert.deepEqual(r.metrics, [{name: '[REDACTED]', value: 3}]);
      assert.deepEqual(r.artifactRefs, [{label: '[REDACTED]', path: 'reports/[REDACTED].json'}]);
    }
    const checks = await h.request(h.chat + '/checks');
    assert.equal(checks.status, 200);
    assert.equal(checks.headers['Cache-Control'], 'no-store');
    assert.deepEqual(checks.data, {conversationId: h.id, checks: stored});
    const filtered = await h.request(h.chat + '/checks?taskId=%20' + h.taskId + '&workerId=' + worker.id + '%20&limit=1');
    assert.deepEqual(filtered.data.checks, stored.slice(0, 1));
    for (const param of ['workerId', 'taskId']) {
      assert.deepEqual((await h.request(h.chat + '/checks?' + param + '=other')).data.checks, []);
    }
    const tasks = await h.request(h.chat + '/tasks');
    assert.deepEqual(tasks.data.tasks.find((w: {id: string}) => w.id === h.taskId).checkReports, stored);
    assert.deepEqual((await h.request(h.chat + '?view=chat')).data.activeTask.checkReports, stored);
    assert.doesNotMatch(JSON.stringify([row, wake, transcript, checks.data, tasks.data]), /ephemeral-build-value/);
  });
}

for (const [scenario, message, expectedCount] of [
  ['fail', 'Checks v1 report failed: quality', 1],
  ['mismatch', 'Checks v1 report revision mismatch: quality', 1],
  ['invalid', 'Checks v1 report schema error: Invalid report JSON', 0],
  ['large', 'Checks v1 report schema error: Report exceeds the byte limit', 0],
  ['exit', 'verifyCommand exited with code 7.', 1],
  ['legacy', null, 0],
] as const) {
  test('native verifyCommand outcome and inspectable edits for ' + scenario, async t => {
    const h = fixture(t);
    const sha = h.initRepo();
    const pool = h.workers({execWorker: async ({cwd}) => {
      fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'changed\n');
      return {...success, rawOutput: 'Done'};
    }});
    const {batch} = await pool.start({goal: 'Edit', allowedPaths: ['tracked.txt'], verifyCommand: verifyCommand(scenario, sha)});
    const {runs: [worker], card} = await pool.finish(batch.id);
    assert.equal(worker.status, message ? 'verify_failed' : 'completed', worker.errorMessage ?? '');
    assert.equal(worker.errorMessage, message);
    assert.equal(worker.verifyResult?.exitCode, scenario === 'exit' ? 7 : 0);
    assert.equal(card.workers[0].verifyOk, !message);
    assert.ok(worker.branchName && worker.commitSha && worker.commitSha !== sha);
    assert.equal(git(h.repo, 'show', worker.branchName + ':tracked.txt'), 'changed');
    const rows = listTaskCheckReports(h.db, {conversationId: h.id});
    assert.equal(rows.length, expectedCount);
    const summary = card.workers[0].checksSummary;
    if (expectedCount === 1) {
      assert.equal(rows[0].status, scenario === 'fail' ? 'fail' : 'pass');
      assert.equal(rows[0].revisionVerified, scenario !== 'mismatch');
      assert.equal(rows[0].expectedHeadSha, sha);
      assert.equal(summary?.revisionVerified, rows[0].revisionVerified);
      assert.equal(summary?.failed, scenario === 'fail' ? 1 : 0);
    } else if (scenario === 'legacy') {
      assert.equal(worker.checksReport, null);
      assert.equal(summary, null);
    } else {
      assert.equal(summary?.schemaError, message!.slice('Checks v1 report schema error: '.length));
      assert.equal(worker.checksReport?.schemaError, summary?.schemaError);
      assert.doesNotMatch(JSON.stringify(worker), /invalid-payload/);
    }
  });
}

test('standalone verification owns its private report and protects caller paths from overrides', async t => {
  const {cfg, root, repo: cwd, initRepo} = fixture(t);
  const sha = initRepo();
  const intercepted = path.join(root, 'override');
  const input = {
    cfg, cwd, command: verifyCommand('single', sha),
    env: {PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT,
      TEMP: root, TMP: root, TMPDIR: root, cohavero_report_path: intercepted},
    extraEnv: {COHAVERO_REPORT_PATH: intercepted},
  };
  const initial = fs.readdirSync(root);
  const standalone = await runWorkerVerifyCommand(input);
  assert.equal(standalone.exitCode, 0, standalone.stderr);
  assert.equal(JSON.parse(standalone.checksReportRaw!).headSha, sha);
  assert.equal(standalone.checksReportReadError, undefined);
  const oversized = await runWorkerVerifyCommand({...input, command: verifyCommand('large', sha)});
  assert.equal(oversized.checksReportReadError, 'Report exceeds the byte limit');
  assert.equal(oversized.checksReportRaw, undefined);
  assert.deepEqual(fs.readdirSync(root), initial);
  const reportPath = path.join(root, 'reports', 'report.json');
  const owned = await runWorkerVerifyCommand({...input, reportPath});
  assert.equal(owned.exitCode, 0, owned.stderr);
  assert.equal(owned.checksReportRaw, undefined);
  assert.equal(owned.checksReportReadError, undefined);
  assert.equal(fs.readFileSync(reportPath, 'utf8'), standalone.checksReportRaw);
  assert.equal(fs.existsSync(intercepted), false);
  for (const file of ['relative.json', path.join(cwd, 'client.json')]) {
    await assert.rejects(runWorkerVerifyCommand({...input, reportPath: file}), /absolute and outside/);
  }
  const link = path.join(root, 'redirect');
  fs.symlinkSync(cwd, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(runWorkerVerifyCommand({...input, reportPath: path.join(link, 'report.json')}), /Reparse|symlink/);
  await assert.rejects(runWorkerVerifyCommand({...input, cwd: link, reportPath: path.join(cwd, 'report.json')}), /outside/);
});

const python = process.env.AW_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

// Run the actual supervisor functions and final cleanup block. Replace the Linux
// process group with a producer that finishes the file only when stop() is called.
const supervisorProbe = String.raw`
import errno, json, os, shutil, stat, sys, tempfile, time
from types import SimpleNamespace
from unittest.mock import patch
source, job, base, mode, payload = json.load(sys.stdin)
exec(source[source.index('def cleanup(base):'):source.index('os.mkdir(base,0o700)')])
verify, cancelled = True, False
home, tmp, sqlite = [base + '/' + n for n in ('home','tmp','sqlite')]
pwd = SimpleNamespace(getpwuid=lambda _: SimpleNamespace(pw_name='tester'))
select = SimpleNamespace(select=lambda *args: ([], [], []))
job['extra_env'] = {'COHAVERO_REPORT_PATH': 'override'}
report = base + '/metrics.json'

def launch(args, **kw):
    assert kw['env']['COHAVERO_REPORT_PATH'] == report
    return SimpleNamespace(poll=lambda: 0, returncode=0)
subprocess = SimpleNamespace(Popen=launch)

def stop(p):
    if mode == 'absent': return
    if mode == 'symlink':
        if os.name != 'nt': os.symlink('missing', report)
        return
    with open(report, 'wb') as f:
        f.write(dict(large=b'x' * (256*1024+1), invalid=b'\xff').get(mode, payload.encode()))
    if mode == 'hardlink': os.link(report, base + '/other')

real_open = os.open
real_mkdir = os.mkdir
def make_directory(name, mode):
    # On Windows 0700 replaces the inherited ACL, which can lock out the test process.
    assert mode == 0o700
    return real_mkdir(name) if os.name == 'nt' else real_mkdir(name, mode)

def checked_open(file, flags, *args, **kw):
    if file == report:
        assert flags == os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        if os.name == 'nt':
            # Windows lacks O_NOFOLLOW. Supply the kernel's ELOOP outcome for a link.
            if mode == 'symlink': raise OSError(errno.ELOOP, 'link', file)
            flags = os.O_RDONLY | os.O_BINARY
    return real_open(file, flags, *args, **kw)

with patch.object(os, 'getuid', lambda: 1, create=True), \
     patch.object(os, 'mkdir', make_directory), \
     patch.object(os, 'O_NOFOLLOW', getattr(os, 'O_NOFOLLOW', 1<<25), create=True), \
     patch.object(os, 'O_NONBLOCK', getattr(os, 'O_NONBLOCK', 1<<24), create=True), \
     patch.object(os, 'open', checked_open):
    exec(source[source.index('os.mkdir(base,0o700)'):])
assert not os.path.exists(base)
`;

test('WSL supervisor returns bounded UTF-8 before cleanup and transports no report through diagnostics', async t => {
  const {root} = fixture(t);
  const payload = JSON.stringify({
    schemaVersion: 1, checkId: 'wsldata', baseSha: null, headSha: 'a'.repeat(40),
    status: 'pass', durationMs: 1, metrics: [], summary: 'Unicode sample \u2603',
  });
  const errors = {
    valid: undefined, absent: undefined, symlink: 'Cannot read report file',
    hardlink: 'Expected a regular report file without hard links',
    large: 'Report exceeds the byte limit', invalid: 'Invalid report JSON',
  };
  for (const [mode, error] of Object.entries(errors)) {
    const input = {
      workerId: randomUUID(), cwd: 'X:/workspace', wslDistro: 'dev', command: 'verify',
      signal: new AbortController().signal, timeoutMs: 10000, onChild() {},
    };
    const result = await runWslVerify(input, {enabled: true, allowedWslDistros: ['dev']}, (_bin, args) => {
      const encoded = /b64decode\('([^']+)'\)/.exec(args.at(-1)!)![1];
      const source = Buffer.from(encoded, 'base64').toString('utf8');
      assert.ok(source.includes(wslWorkerEnvScript));
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.once('data', data => {
        const base = path.join(root, mode).replaceAll('\\', '/');
        const receipt = execFileSync(python, ['-I', '-X', 'utf8', '-c', supervisorProbe], {
          input: JSON.stringify([source, JSON.parse(data.toString()), base, mode, payload]),
          encoding: 'utf8', windowsHide: true,
        });
        const frame = JSON.parse(receipt);
        assert.equal(frame.event, 'receipt');
        assert.equal(frame.data.checks_report_error, error);
        assert.equal(frame.data.checks_report_raw, mode === 'valid' ? payload : undefined);
        assert.ok(!receipt.includes(base) && !receipt.includes('metrics.json'));
        setImmediate(() => {
          child.stdout.end(receipt);
          child.emit('close', 0);
        });
      });
      return child as unknown as ChildProcess;
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.checksReportRaw, mode === 'valid' ? payload : undefined);
    assert.equal(result.checksReportReadError, error);
    assert.equal(result.stdout + result.stderr, '');
  }
});

test('receipt checks bind to post-verify HEAD and raw payloads stay out of verify results', async t => {
  const h = fixture(t);
  const baseSha = h.initRepo();
  let headSha = '';
  const pool = h.workers({platform: 'win32', verifyRunner: async ({reportPath, command, cwd}) => {
    assert.equal(reportPath, undefined);
    const result = {...success, command, durationMs: 1};
    if (command === 'unreadable') return {...result, checksReportReadError: 'Cannot read report file'};
    fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'verified\n');
    git(cwd, 'commit', '-qam', 'verify');
    headSha = git(cwd, 'rev-parse', 'HEAD');
    const report = {schemaVersion: 1, checkId: 'binding', baseSha, headSha, status: 'pass',
      durationMs: 10, metrics: [], summary: 'Bearer ' + 'sample'.repeat(4)};
    return {...result, checksReportRaw: JSON.stringify(report)};
  }});
  const item = {goal: 'Check the revision', wslDistro: 'dev', allowedPaths: ['tracked.txt']};
  const {batch} = await pool.start({...item, verifyCommand: 'valid'}, {...item, verifyCommand: 'unreadable'});
  const {runs, view, wake} = await pool.finish(batch.id);
  const valid = runs.find(r => r.verifyCommand === 'valid')!;
  const unreadable = runs.find(r => r.verifyCommand === 'unreadable')!;
  assert.equal(valid.status, 'completed', valid.errorMessage ?? '');
  assert.notEqual(headSha, baseSha);
  assert.equal(valid.checksReport?.revisionVerified, true);
  assert.equal(valid.checksReport?.checks[0].summary, 'Bearer [REDACTED]');
  assert.equal(unreadable.status, 'verify_failed');
  assert.equal(unreadable.checksReport?.schemaError, 'Cannot read report file');
  const rows = listTaskCheckReports(h.db, {conversationId: h.id});
  assert.deepEqual(rows.map(r => [r.expectedHeadSha, r.workerId]), [[headSha, valid.id]]);
  const stored = h.db.prepare('SELECT verify_result_json, checks_report_json FROM worker_runs').all();
  assert.doesNotMatch(JSON.stringify([stored, view, wake]), /checksReportRaw|checksReportReadError|samplesample/);
});

test('a finalization retry rolls back then records the worker, checks and pitfalls exactly once', async t => {
  const h = fixture(t);
  const sha = h.initRepo();
  let executions = 0;
  const pool = h.workers({execWorker: async () => {
    executions++;
    return {...success, rawOutput: output};
  }});
  h.db.exec(`CREATE TRIGGER reject_batch BEFORE UPDATE ON worker_batches
    WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'retry'); END`);
  const {batch, workers: [worker]} = await pool.start({goal: 'Review', verifyCommand: verifyCommand('multi', sha)});
  await waitFor(() => pool.service.getRuntimeStats().pendingFinalizationsCount === 1);
  const reports = () => listTaskCheckReports(h.db, {conversationId: h.id});
  const pending = pool.service.getWorker(worker.id)!;
  assert.equal(pending.status, 'running');
  assert.equal(pending.checksReport, null);
  assert.deepEqual(reports(), []);
  assert.equal(listPitfallsInbox(h.db).counts.total, 0);
  h.db.exec('DROP TRIGGER reject_batch');
  pool.service.tickRecovery();
  pool.service.tickRecovery();
  const {runs: [finished]} = await pool.finish(batch.id);
  assert.equal(finished.status, 'completed', finished.errorMessage ?? '');
  assert.equal(executions, 1);
  assert.equal(finished.checksReport?.checks.length, 2);
  assert.deepEqual(reports().map(r => r.checkId), ['quality', 'extra']);
  assert.deepEqual(listPitfallsInbox(h.db).items.map(i => i.occurrencesCount), [1]);
});

test('worker pitfalls aggregate across runs and startup imports only unprocessed historical results', async t => {
  const h = fixture(t);
  h.initRepo();
  const pool = h.workers();
  const reader = {goal: 'Review', workspace: 'read_only'} as const;
  const {batch} = await pool.start({...reader, label: 'first'}, {...reader, label: 'second'});
  const {runs} = await pool.finish(batch.id);
  for (const run of runs) {
    assert.equal(run.status, 'completed', run.errorMessage ?? '');
    assert.deepEqual(run.learnedPitfalls, [pitfall]);
  }
  const live = listPitfallsInbox(h.db).items;
  assert.equal(live.length, 1);
  assert.equal(live[0].text, pitfall);
  assert.equal(live[0].occurrencesCount, 2);
  assert.equal(live[0].taskId, h.taskId);
  assert.equal(live[0].sourceKind, 'worker');
  assert.ok(runs.some(r => r.id === live[0].sourceId && r.label === live[0].sourceLabel));
  const historical = 'Review the configuration after upgrading.';
  h.db.prepare(`INSERT INTO worker_runs (
    id, batch_id, conversation_id, project_id, task_id, label, workspace_mode, base_workdir, status,
    request_json, created_at, learned_pitfalls_json
  ) VALUES ('old', ?, ?, 'demo', ?, 'Historical', 'read_only', '', 'completed', '{}', ?, ?)`)
    .run(batch.id, h.id, h.taskId, '2025-01-01', JSON.stringify([historical, pitfall]));
  pool.service.reconcileStaleOnStartup();
  pool.service.reconcileStaleOnStartup();
  const items = listPitfallsInbox(h.db).items;
  assert.equal(items.length, 2);
  assert.equal(items.find(i => i.text === pitfall)?.occurrencesCount, 3);
  assert.equal(items.find(i => i.text === historical)?.sourceId, 'old');
  assert.equal(items.find(i => i.text === historical)?.occurrencesCount, 1);
});

test('active workers expose only validated role and revision, and cancelled results never reach the inbox', async t => {
  const h = fixture(t);
  const sha = h.initRepo();
  let executing = false;
  const pool = h.workers({execWorker: async ({signal}) => {
    executing = true;
    if (!signal.aborted) await once(signal, 'abort');
    return {...success, rawOutput: output, aborted: true};
  }});
  const {batch, workers: [worker]} = await pool.start({goal: 'Inspect', role: 'arch', workspace: 'read_only', baseRef: 'HEAD'});
  await waitFor(() => executing);
  const monitor = () => activeWorkerBatches(h.db, new Map())[0].workers[0];
  const revision = {requestedRef: 'HEAD', resolvedSha: sha, actualSha: null, verified: false};
  assert.equal(monitor().role, 'arch');
  assert.deepEqual(monitor().revision, revision);
  const change = h.db.prepare('UPDATE worker_runs SET resolved_config_json = ?, revision_json = ? WHERE id = ?');
  change.run('{"role":"invalid"}', JSON.stringify({...revision, requestedRef: 'Bearer ' + 'sample'.repeat(4),
    hidden: 'unrelated'}), worker.id);
  assert.equal(monitor().role, null);
  assert.deepEqual(monitor().revision, {...revision, requestedRef: 'Bearer [REDACTED]'});
  change.run('{', 'bad', worker.id);
  assert.equal(monitor().role, null);
  assert.equal(monitor().revision, null);
  await pool.service.cancelWorker({conversationId: h.id, workerId: worker.id});
  const {runs: [cancelled]} = await pool.finish(batch.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(listPitfallsInbox(h.db).counts.total, 0);
  pool.service.reconcileStaleOnStartup();
  assert.equal(listPitfallsInbox(h.db).counts.total, 0);
});

test('a late Stop suppresses task checks and pitfalls even when verification already produced a report', async t => {
  const h = fixture(t);
  const sha = h.initRepo();
  const pool = h.workers({verifyRunner: async ({workerId, command}) => {
    h.db.prepare("UPDATE worker_runs SET status='stopping' WHERE id=?").run(workerId!);
    return {...success, durationMs: 1, command, checksReportRaw: JSON.stringify({
      schemaVersion: 1, checkId: 'stopped', baseSha: sha, headSha: sha, durationMs: 1, metrics: [],
      status: 'pass', summary: 'Complete',
    })};
  }});
  const {batch} = await pool.start({goal: 'Review', verifyCommand: 'verify'});
  const {runs: [cancelled]} = await pool.finish(batch.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.checksReport?.revisionVerified, true);
  assert.deepEqual(listTaskCheckReports(h.db, {conversationId: h.id}), []);
  assert.equal(listPitfallsInbox(h.db).counts.total, 0);
  pool.service.reconcileStaleOnStartup();
  assert.equal(listPitfallsInbox(h.db).counts.total, 0);
});

for (const mode of ['mixed', 'minor', 'cancelled', 'unavailable']) {
  test('sidecar audit findings reach the moderation inbox only when eligible: ' + mode, async t => {
    const h = fixture(t);
    h.initRepo();
    const severities = mode === 'minor' ? ['P2'] : ['P0', 'P1', 'P2'];
    let executing = false;
    const service = h.audits(async ({signal}) => {
      executing = true;
      if (mode === 'cancelled' && !signal.aborted) await once(signal, 'abort');
      return {...success, rawOutput: JSON.stringify({
        verdict: 'changes_requested', summary: 'Review complete',
        findings: severities.map(severity => ({severity, title: 'Review finding ' + severity, issue: 'Needs review'})),
      })};
    });
    if (mode === 'unavailable') {
      h.db.exec(`CREATE TRIGGER reject_pitfall BEFORE INSERT ON pitfalls_inbox
        BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
    }
    const {record} = await service.start({
      conversationId: h.id, initiator: 'owner',
      request: {key: randomUUID(), engine: 'codex', profile: 'primary', goal: 'Independent review'},
    });
    await waitFor(() => executing);
    if (mode === 'cancelled') await service.cancel(record.id, h.id);
    await waitFor(() => service.activeGlobalCount() === 0);
    const updated = service.get(record.id)!;
    assert.equal(updated.status, mode === 'cancelled' ? 'cancelled' : 'completed', updated.errorMessage ?? '');
    if (mode !== 'cancelled') assert.equal(updated.verdict?.findings.length, severities.length);
    const inbox = listPitfallsInbox(h.db, {status: 'all'});
    assert.deepEqual(inbox.items.map(i => i.text).sort(), mode === 'mixed'
      ? ['[P0] Review finding P0', '[P1] Review finding P1'] : []);
    for (const item of inbox.items) {
      assert.equal(item.sourceKind, 'audit');
      assert.equal(item.sourceId, record.id);
      assert.equal(item.conversationId, h.id);
      assert.equal(item.projectId, 'demo');
      assert.equal(item.sourceLabel, 'Audit R' + record.roundNumber + ' · ' + record.modelLabel);
      assert.equal(item.lastSeenAt, updated.finishedAt);
    }
  });
}

const inboxPath = '/api/pitfalls-inbox';
const projects = [{id: 'demo', name: 'Demo'}];

test('GET routes tolerate old schemas without performing any SQLite writes', async t => {
  const h = fixture(t);
  const tables = () => h.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('task_check_reports','pitfalls_inbox','pitfalls_inbox_worker_runs')`).all();
  assert.deepEqual(tables(), []);
  h.db.exec('PRAGMA query_only=ON');
  try {
    const reply = await h.request(inboxPath);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers['Cache-Control'], 'no-store');
    assert.deepEqual(reply.data, {
      items: [], counts: {pending: 0, dismissed: 0, promoted: 0, total: 0}, projects,
    });
    const checks = await h.request(h.chat + '/checks');
    assert.equal(checks.status, 200);
    assert.equal(checks.headers['Cache-Control'], 'no-store');
    assert.deepEqual(checks.data, {conversationId: h.id, checks: []});
    const tasks = await h.request(h.chat + '/tasks');
    assert.equal(tasks.status, 200);
    assert.equal('checkReports' in tasks.data.tasks[0], false);
    const chat = await h.request(h.chat + '?view=chat');
    assert.equal(chat.status, 200);
    assert.equal('checkReports' in chat.data.activeTask, false);
    assert.deepEqual(tables(), []);
  } finally {
    h.db.exec('PRAGMA query_only=OFF');
  }
  const missing = await h.request(inboxPath + '/missing/resolve', {status: 'dismissed'});
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, 'PITFALL_NOT_FOUND');
  assert.equal(tables().length, 2);
});

test('read routes reject invalid filters, repeated limits and out-of-range values before querying', async t => {
  const h = fixture(t);
  for (const route of [inboxPath, h.chat + '/checks']) {
    for (const limit of ['0', '201', '-2', '1.1', '1e2', 'a', '', '2&limit=1']) {
      const result = await h.request(route + '?limit=' + limit);
      assert.equal(result.status, 400, limit);
    }
    assert.equal((await h.request(route + '?limit=200')).status, 200);
  }
  for (const query of ['projectId=', 'taskId=%20', 'projectId=demo&projectId=other']) {
    assert.equal((await h.request(inboxPath + '?' + query)).status, 400);
  }
  const invalid = await h.request(inboxPath + '?status=unknown');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.code, 'PITFALL_INVALID_STATUS');
});

test('inbox filters, project counts and moderation update SQLite only, including reopening and error paths', async t => {
  const h = fixture(t);
  installPitfallsInboxSchema(h.db);
  const add = (projectId: string, taskId: string, text: string) => ingestPitfalls(h.db, {
    conversationId: h.id, projectId, taskId, sourceKind: 'worker', sourceId: randomUUID(), pitfalls: [text],
  }).items[0];
  const first = add('demo', h.taskId, pitfall);
  const second = add('demo', 'another', 'Keep the previous output available.');
  add('other', h.taskId, pitfall);
  const route = inboxPath + '/' + first.id + '/resolve';
  const kbTargetRef = 'KB/review.md';
  const files = () => fs.readdirSync(h.root, {recursive: true, encoding: 'utf8'}).sort();
  const before = files();
  const initial = await h.request(inboxPath);
  assert.equal(initial.headers['Cache-Control'], 'no-store');
  assert.equal(initial.data.items.length, 3);
  assert.deepEqual(initial.data.projects, projects);
  const promoted = await h.request(route, {status: 'promoted', kbTargetRef});
  assert.equal(promoted.status, 200);
  assert.equal(promoted.data.item.status, 'promoted');
  assert.equal(promoted.data.item.kbTargetRef, kbTargetRef);
  assert.equal(promoted.data.item.reviewedBy, 'owner');
  assert.ok(promoted.data.item.reviewedAt);
  assert.deepEqual(files(), before);
  const pending = await h.request(inboxPath + '?projectId=%20demo%20');
  assert.deepEqual(pending.data.items, [second]);
  assert.deepEqual(pending.data.counts, {pending: 1, promoted: 1, dismissed: 0, total: 2});
  const filtered = await h.request(inboxPath + '?projectId=demo&status=promoted&taskId=' + h.taskId + '%20');
  assert.deepEqual(filtered.data.items, [promoted.data.item]);
  assert.deepEqual(filtered.data.counts, pending.data.counts);
  assert.deepEqual((await h.request(inboxPath + '?status=promoted&taskId=another')).data.items, []);
  const all = await h.request(inboxPath + '?status=all&limit=1');
  assert.equal(all.data.items.length, 1);
  assert.equal(all.data.counts.total, 3);
  const dismissed = await h.request(route, {status: 'dismissed', reviewedBy: 'reviewer'});
  assert.equal(dismissed.status, 200);
  assert.equal(dismissed.data.item.status, 'dismissed');
  assert.equal(dismissed.data.item.reviewedBy, 'reviewer');
  assert.equal(dismissed.data.item.kbTargetRef, null);
  assert.deepEqual((await h.request(inboxPath + '?status=dismissed')).data.items, [dismissed.data.item]);
  const reopened = await h.request(route, {status: 'pending'});
  assert.equal(reopened.status, 200);
  assert.deepEqual(reopened.data.item, first);
  for (const [url, data, status, code] of [
    [route, {status: 'all'}, 400, 'PITFALL_INVALID_STATUS'],
    [route, {status: 'promoted', kbTargetRef: 'KB/../unsafe.md'}, 400, 'PITFALL_INVALID_KB_REF'],
    [inboxPath + '/missing/resolve', {status: 'pending'}, 404, 'PITFALL_NOT_FOUND'],
    [inboxPath + '/%20/resolve', {status: 'pending'}, 400, 'PITFALL_INVALID_ID'],
    [inboxPath + '/%zz/resolve', {status: 'pending'}, 400, 'PITFALL_INVALID_ID'],
  ] as const) {
    const result = await h.request(url, data);
    assert.equal(result.status, status);
    assert.equal(result.data.code, code);
  }
  h.ctx.state.shuttingDown = true;
  assert.equal((await h.request(route, {status: 'dismissed'})).status, 503);
  assert.deepEqual(listPitfallsInbox(h.db, {projectId: 'demo', taskId: h.taskId}).items, [first]);
  assert.deepEqual(files(), before);
  assert.deepEqual(fs.readdirSync(h.cfg.projects), []);
});
