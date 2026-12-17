import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {generateKeyPairSync, sign as cryptoSign} from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
// @ts-expect-error ESM .mjs launcher script has no .d.ts declaration file
import {loadTlsProbe, requestJson} from '../scripts/run-cohavero.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INIT_SCRIPT = path.join(REPO, 'scripts', 'init-instance.mjs');
const RUN_SCRIPT = path.join(REPO, 'scripts', 'run-cohavero.mjs');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function makeTempDir(prefix: string): string {
  const base = fs.realpathSync(process.env.AW_TEST_ROOT || os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
}

function assertExitedNonZero(res: ReturnType<typeof spawnSync>, label: string) {
  assert.equal(res.error, undefined, `${label}: unexpected spawn error ${String(res.error)}`);
  assert.equal(res.signal, null, `${label}: unexpected signal ${String(res.signal)}`);
  assert.equal(typeof res.status, 'number', `${label}: exit status must be a number (got ${String(res.status)})`);
  assert.ok((res.status as number) > 0, `${label}: expected positive non-zero exit code, got ${res.status}`);
}

async function waitChildExit(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<{code: number | null; signal: NodeJS.Signals | null; timedOut: boolean}> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return {code: child.exitCode, signal: child.signalCode, timedOut: false};
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({code: null, signal: null, timedOut: true});
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({code, signal, timedOut: false});
    });
  });
}

async function assertPortFree(host: string, port: number, label: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => reject(new Error(`${label}: port ${host}:${port} still occupied: ${err.message}`)));
    srv.listen(port, host, () => srv.close(() => resolve()));
  });
}

function derLen(n: number): Buffer {
  if (n < 128) return Buffer.from([n]);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}
function derOid(nums: number[]): Buffer {
  const out = [nums[0] * 40 + nums[1]];
  for (let i = 2; i < nums.length; i++) {
    let v = nums[i];
    const parts = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      parts.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...parts);
  }
  return derTag(0x06, Buffer.from(out));
}
function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
}
function derInt(hex: string): Buffer {
  let b = Buffer.from(hex, 'hex');
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return derTag(0x02, b);
}
function derUtcTime(d: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const s =
    String(d.getUTCFullYear()).slice(-2) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(s, 'ascii'));
}
function createSelfSignedLocalhostCert(cn = 'localhost', serialHex = '0123456789abcdef'): {certPem: string; keyPem: string} {
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const spki = publicKey.export({type: 'spki', format: 'der'});
  const keyPem = privateKey.export({type: 'pkcs8', format: 'pem'}).toString();
  const sigAlg = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2])); // ecdsa-with-SHA256
  const name = derSeq(
    derTag(0x31, derSeq(derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(cn, 'utf8')))),
  );
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 86_400_000 * 7);
  const sanValue = derSeq(
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  );
  const extensions = derTag(
    0xa3,
    derSeq(
      derSeq(derOid([2, 5, 29, 17]), derTag(0x04, sanValue)),
    ),
  );
  const tbs = derSeq(
    derTag(0xa0, derInt('02')), // v3
    derInt(serialHex),
    sigAlg,
    name,
    derSeq(derUtcTime(now), derUtcTime(later)),
    name,
    spki,
    extensions,
  );
  const sig = cryptoSign('sha256', tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g)!.join('\n');
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    keyPem,
  };
}

test('Stage 4: init-instance.mjs initializes clean instance, refuses repeat init, and validates options', (t) => {
  const scratch = makeTempDir('cohavero-s4-init-');
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

  const inst = path.join(scratch, 'my-instance');
  const userRoot = path.join(scratch, 'home');
  fs.mkdirSync(userRoot, {recursive: true});

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: userRoot,
    USERPROFILE: userRoot,
    TSX_DISABLE_CACHE: '1',
    NODE_DISABLE_COMPILE_CACHE: '1',
  };

  const first = spawnSync(
    process.execPath,
    [
      INIT_SCRIPT,
      '--dir', inst,
      '--project', 'DemoApp',
      '--user-root', userRoot,
      '--port', '48730',
      '--manager-port', '48731',
      '--local-host-id', 'TEST-HOST-S4',
      '--local-host-label', 'Test Host S4',
      '--json',
    ],
    {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 60_000},
  );
  assert.equal(first.status, 0, first.stderr || first.stdout);
  const receipt = JSON.parse(first.stdout);
  assert.equal(receipt.project, 'DemoApp');
  assert.equal(receipt.servicesStarted, false);
  assert.equal(receipt.profilesCopied, false);
  assert.equal(receipt.canonicalDatabase.canonical, true);
  assert.equal(receipt.canonicalDatabase.messages, 0);

  // Verify UTF-8 without BOM config.json
  const cfgBytes = fs.readFileSync(path.join(inst, 'config.json'));
  assert.ok(!(cfgBytes[0] === 0xef && cfgBytes[1] === 0xbb && cfgBytes[2] === 0xbf), 'config.json must not have UTF-8 BOM');
  const cfg = JSON.parse(cfgBytes.toString('utf8'));
  assert.equal(cfg.testMode, false);
  assert.equal(cfg.port, 48730);
  assert.equal(cfg.managerPort, 48731);
  assert.equal(cfg.localHostId, 'TEST-HOST-S4');

  // Verify SQLite DB readback
  const db = new DatabaseSync(path.join(inst, 'data', 'workspace.sqlite'), {readOnly: true});
  try {
    assert.equal((db.prepare('PRAGMA integrity_check').get() as any)?.integrity_check, 'ok');
    assert.equal((db.prepare('SELECT count(*) AS n FROM messages').get() as any)?.n, 0);
  } finally {
    db.close();
  }

  // Repeat init on non-empty directory MUST fail closed without mutating config.json
  const beforeCfg = fs.readFileSync(path.join(inst, 'config.json'), 'utf8');
  const second = spawnSync(
    process.execPath,
    [INIT_SCRIPT, '--dir', inst, '--user-root', userRoot, '--json'],
    {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 30_000},
  );
  assertExitedNonZero(second, 'repeat init');
  assert.match(second.stderr, /not empty/i);
  assert.equal(fs.readFileSync(path.join(inst, 'config.json'), 'utf8'), beforeCfg);

  // Same port for web and manager MUST be rejected
  const badPort = spawnSync(
    process.execPath,
    [INIT_SCRIPT, '--dir', path.join(scratch, 'bad-ports'), '--port', '48800', '--manager-port', '48800'],
    {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 15_000},
  );
  assertExitedNonZero(badPort, 'same port');
  assert.match(badPort.stderr, /must differ/i);

  // R1-12: Initializing inside REPO_ROOT (nested non-existent subdir or REPO itself) MUST fail BEFORE creating dirs
  const insideRepo = path.join(REPO, '.r1-12-forbidden-instance');
  assert.equal(fs.existsSync(insideRepo), false);
  const badInside = spawnSync(
    process.execPath,
    [INIT_SCRIPT, '--dir', insideRepo, '--user-root', userRoot, '--json'],
    {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 15_000},
  );
  assertExitedNonZero(badInside, 'inside repo');
  assert.match(badInside.stderr, /inside the repository tree/i);
  assert.equal(fs.existsSync(insideRepo), false, 'Refused nested directory inside repo must never be created');
});

test('Stage 4: run-cohavero.mjs verifies dist, rejects occupied ports, boots manager+web with exact PID/epoch, shuts down cleanly, and restarts', async (t) => {
  const scratch = makeTempDir('cohavero-s4-run-');
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

  const inst = path.join(scratch, 'inst');
  const userRoot = path.join(scratch, 'home');
  const fakeAssets = path.join(scratch, 'dist-fixture');
  fs.mkdirSync(userRoot, {recursive: true});
  fs.mkdirSync(fakeAssets, {recursive: true});
  fs.writeFileSync(path.join(fakeAssets, 'index.html'), '<!doctype html><html lang="en" dir="ltr"><body>Cohavero Smoke</body></html>\n', 'utf8');

  const webPort = await freePort();
  const mgrPort = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: userRoot,
    USERPROFILE: userRoot,
    TSX_DISABLE_CACHE: '1',
    NODE_DISABLE_COMPILE_CACHE: '1',
  };

  // 1. Initialize instance
  const init = spawnSync(
    process.execPath,
    [
      INIT_SCRIPT,
      '--dir', inst,
      '--user-root', userRoot,
      '--port', String(webPort),
      '--manager-port', String(mgrPort),
      '--json',
    ],
    {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 60_000},
  );
  assert.equal(init.status, 0, init.stderr || init.stdout);

  // Point assets to missing dir -> run-cohavero MUST fail closed
  const cfgPath = path.join(inst, 'config.json');
  const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfgObj.assets = path.join(scratch, 'missing-dist');
  fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2) + '\n', 'utf8');
  const missingDist = spawnSync(
    process.execPath,
    [RUN_SCRIPT, '--dir', inst],
    {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 15_000},
  );
  assertExitedNonZero(missingDist, 'missing dist');
  assert.match(missingDist.stderr, /Built UI assets not found/i);

  // Point assets to valid fixture dist
  cfgObj.assets = fakeAssets;
  fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2) + '\n', 'utf8');

  // 2. Occupied port MUST fail closed without killing foreign listener
  const foreign = net.createServer();
  await new Promise<void>((resolve, reject) => {
    foreign.once('error', reject);
    foreign.listen(webPort, '127.0.0.1', () => resolve());
  });
  try {
    const busyRun = spawnSync(
      process.execPath,
      [RUN_SCRIPT, '--dir', inst],
      {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 15_000},
    );
    assertExitedNonZero(busyRun, 'occupied port');
    assert.match(busyRun.stderr, /already in use/i);
  } finally {
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
  }

  // Helper to boot run-cohavero.mjs, wait for ready JSON, verify /api/health, and stop via IPC
  async function bootVerifyAndStop() {
    const child = spawn(process.execPath, [RUN_SCRIPT, '--dir', inst], {
      cwd: REPO,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let readyObj: any = null;
    child.stdout!.on('data', (chunk) => {
      out += chunk.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (!readyObj && line.trim().startsWith('{')) {
          try {
            const p = JSON.parse(line);
            if (p.service === 'cohavero' && p.ready === true) readyObj = p;
          } catch {}
        }
      }
    });
    child.stderr!.on('data', (chunk) => {
      err += chunk.toString('utf8');
    });

    try {
      const deadline = Date.now() + 45_000;
      while (!readyObj && Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`Launcher exited early (${child.exitCode}): ${err || out}`);
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(readyObj, `Launcher did not become ready. stdout=${out} stderr=${err}`);
      assert.equal(readyObj.url, `http://127.0.0.1:${webPort}`);

      // Verify live proxied health matches exact manager PID + epoch
      const res = await fetch(`http://127.0.0.1:${webPort}/api/health`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-manager-epoch'), readyObj.managerEpoch);
      const body: any = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.pid, readyObj.managerPid);

      // Verify clean ordered shutdown via IPC
      child.send('cohavero:shutdown');
      const exitCode = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => resolve(-1), 25_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0, `Expected clean exit 0, got ${exitCode}. stderr=${err}`);
      return readyObj;
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }

  // 3. First boot -> verify -> ordered stop
  const run1 = await bootVerifyAndStop();

  // 4. Clean restart on same instance (verifies ports & SQLite locks were cleanly released!)
  const run2 = await bootVerifyAndStop();
  assert.notEqual(run2.managerEpoch, run1.managerEpoch, 'Restart must produce a fresh manager epoch');
});

test('Audit R1-09 & R1-10: HTTPS missing cert refuses ready; active write delays shutdown (409) and forced kill exits non-zero', async (t) => {
  const scratch = makeTempDir('cohavero-r1-09-10-');
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

  const inst = path.join(scratch, 'inst');
  const userRoot = path.join(scratch, 'home');
  const fakeAssets = path.join(scratch, 'dist-fixture');
  fs.mkdirSync(userRoot, {recursive: true});
  fs.mkdirSync(fakeAssets, {recursive: true});
  fs.writeFileSync(path.join(fakeAssets, 'index.html'), '<!doctype html><html lang="en" dir="ltr"><body>Smoke</body></html>\n', 'utf8');

  const webPort = await freePort();
  const mgrPort = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: userRoot,
    USERPROFILE: userRoot,
    TSX_DISABLE_CACHE: '1',
    NODE_DISABLE_COMPILE_CACHE: '1',
  };

  const init = spawnSync(
    process.execPath,
    [INIT_SCRIPT, '--dir', inst, '--user-root', userRoot, '--port', String(webPort), '--manager-port', String(mgrPort), '--json'],
    {cwd: REPO, env, windowsHide: true, encoding: 'utf8', timeout: 60_000},
  );
  assert.equal(init.status, 0, init.stderr || init.stdout);
  const cfgPath = path.join(inst, 'config.json');
  const baseCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  baseCfg.assets = fakeAssets;

  // R1-09 negative test: configured tlsCert/tlsKey pointing to missing files must fail without printing ready:true
  const badTlsCfg = {
    ...baseCfg,
    tlsCert: path.join(scratch, 'missing-cert.pem'),
    tlsKey: path.join(scratch, 'missing-key.pem'),
  };
  fs.writeFileSync(cfgPath, JSON.stringify(badTlsCfg, null, 2) + '\n', 'utf8');
  const badTlsRun = spawnSync(process.execPath, [RUN_SCRIPT, '--dir', inst], {
    cwd: REPO,
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assertExitedNonZero(badTlsRun, 'missing TLS cert');
  assert.doesNotMatch(badTlsRun.stdout || '', /"ready"\s*:\s*true/, 'Must never report ready:true when TLS cert fails');
  await assertPortFree('127.0.0.1', webPort, 'after bad TLS startup');
  await assertPortFree('127.0.0.1', mgrPort, 'after bad TLS startup');

  // R1-09 positive test: valid self-signed HTTPS cert verifies real TLS /internal/health + /api/health + clean HTTPS shutdown
  const {certPem, keyPem} = createSelfSignedLocalhostCert();
  const certPath = path.join(scratch, 'localhost.crt');
  const keyPath = path.join(scratch, 'localhost.key');
  fs.writeFileSync(certPath, certPem, 'utf8');
  fs.writeFileSync(keyPath, keyPem, 'utf8');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({...baseCfg, tlsCert: certPath, tlsKey: keyPath}, null, 2) + '\n',
    'utf8',
  );
  {
    const tlsChild = spawn(process.execPath, [RUN_SCRIPT, '--dir', inst], {
      cwd: REPO,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    let tlsOut = '';
    let tlsErr = '';
    let tlsReady: any = null;
    tlsChild.stdout!.on('data', (chunk) => {
      tlsOut += chunk.toString('utf8');
      for (const line of tlsOut.split(/\r?\n/)) {
        if (!tlsReady && line.trim().startsWith('{')) {
          try {
            const p = JSON.parse(line);
            if (p.service === 'cohavero' && p.ready === true) tlsReady = p;
          } catch {}
        }
      }
    });
    tlsChild.stderr!.on('data', (chunk) => {
      tlsErr += chunk.toString('utf8');
    });
    try {
      const deadline = Date.now() + 45_000;
      while (!tlsReady && Date.now() < deadline) {
        if (tlsChild.exitCode !== null) throw new Error(`HTTPS launcher exited early (${tlsChild.exitCode}): ${tlsErr || tlsOut}`);
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(tlsReady, `HTTPS launcher did not become ready. out=${tlsOut} err=${tlsErr}`);
      assert.equal(tlsReady.url, `https://127.0.0.1:${webPort}`);

      // Verify real HTTPS endpoint responds with matching manager PID + epoch
      const httpsHealth = await new Promise<{status: number; epoch: string; body: any}>((resolve, reject) => {
        const req = https.get(
          {hostname: '127.0.0.1', port: webPort, path: '/api/health', ca: certPem, rejectUnauthorized: true},
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                epoch: String(res.headers['x-manager-epoch'] || ''),
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              });
            });
          },
        );
        req.on('error', reject);
      });
      assert.equal(httpsHealth.status, 200);
      assert.equal(httpsHealth.epoch, tlsReady.managerEpoch);
      assert.equal(httpsHealth.body.pid, tlsReady.managerPid);

      // Graceful shutdown over verified HTTPS + IPC
      tlsChild.send('cohavero:shutdown');
      const tlsExit = await waitChildExit(tlsChild, 25_000);
      assert.equal(tlsExit.timedOut, false, `HTTPS launcher timed out; err=${tlsErr}`);
      assert.equal(tlsExit.signal, null);
      assert.equal(tlsExit.code, 0, `Expected clean HTTPS exit 0; err=${tlsErr}`);
      assert.match(tlsOut, /Stopped cleanly\./);
    } finally {
      if (tlsChild.exitCode === null) tlsChild.kill('SIGKILL');
    }
    await assertPortFree('127.0.0.1', webPort, 'after HTTPS shutdown');
    await assertPortFree('127.0.0.1', mgrPort, 'after HTTPS shutdown');
  }

  // Restore clean HTTP config for R1-10 active-write shutdown tests
  fs.writeFileSync(cfgPath, JSON.stringify(baseCfg, null, 2) + '\n', 'utf8');

  async function spawnLauncher(extraEnv: Record<string, string> = {}) {
    const child = spawn(process.execPath, [RUN_SCRIPT, '--dir', inst], {
      cwd: REPO,
      env: {...env, ...extraEnv},
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let readyObj: any = null;
    child.stdout!.on('data', (chunk) => {
      out += chunk.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (!readyObj && line.trim().startsWith('{')) {
          try {
            const p = JSON.parse(line);
            if (p.service === 'cohavero' && p.ready === true) readyObj = p;
          } catch {}
        }
      }
    });
    child.stderr!.on('data', (chunk) => {
      err += chunk.toString('utf8');
    });
    const deadline = Date.now() + 45_000;
    while (!readyObj && Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Launcher exited early (${child.exitCode}): ${err || out}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(readyObj, `Launcher did not become ready. out=${out} err=${err}`);
    return {child, getOut: () => out, getErr: () => err, readyObj};
  }

  // R1-10 Case A: Active POST holds /internal/shutdown at 409; launcher waits until write finishes, then stops cleanly (exit 0)
  {
    const {child, getOut, getErr} = await spawnLauncher();
    let req: http.ClientRequest | null = null;
    try {
      let reqFinished = false;
      req = http.request({
        host: '127.0.0.1',
        port: webPort,
        path: '/api/conversations',
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Content-Length': '20'},
      });
      req.on('error', () => {});
      req.on('response', (res) => {
        res.resume();
        res.on('end', () => {
          reqFinished = true;
        });
      });
      req.write('{"partial":');
      await new Promise((r) => setTimeout(r, 250));

      // Verify /internal/shutdown genuinely rejects with 409 while POST body is still streaming
      const probe409 = await fetch(`http://127.0.0.1:${webPort}/internal/shutdown`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{}',
      });
      assert.equal(probe409.status, 409, 'Expected 409 from /internal/shutdown while active write is open');

      // Trigger shutdown while write is active
      child.send('cohavero:shutdown');
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(child.exitCode, null, 'Launcher must wait while web has an active write (409)');

      // Complete the write -> shutdown must now finish cleanly with exit 0
      req.end('"done123"}');
      const exitA = await waitChildExit(child, 20_000);
      assert.equal(exitA.timedOut, false, `Case A timed out; stderr=${getErr()}`);
      assert.equal(exitA.signal, null);
      assert.equal(exitA.code, 0, `Expected clean exit 0 after active write finished; stderr=${getErr()}`);
      assert.equal(reqFinished, true, 'In-flight write response must complete before web stops');
      assert.match(getOut(), /Stopped cleanly\./);
    } finally {
      req?.destroy();
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await assertPortFree('127.0.0.1', webPort, 'after Case A');
    await assertPortFree('127.0.0.1', mgrPort, 'after Case A');
  }

  // R1-10 Case B + R2-09: Active POST stays stuck past COHAVERO_SHUTDOWN_WEB_TIMEOUT_MS -> forced termination exits positive non-zero and frees both ports
  {
    const {child, getOut, getErr} = await spawnLauncher({COHAVERO_SHUTDOWN_WEB_TIMEOUT_MS: '1200'});
    let req: http.ClientRequest | null = null;
    try {
      req = http.request({
        host: '127.0.0.1',
        port: webPort,
        path: '/api/conversations',
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Content-Length': '40'},
      });
      req.on('error', () => {});
      req.write('{"stuck":');
      await new Promise((r) => setTimeout(r, 250));

      child.send('cohavero:shutdown');
      const exitB = await waitChildExit(child, 25_000);
      assert.equal(exitB.timedOut, false, `Case B timed out; out=${getOut()} err=${getErr()}`);
      assert.equal(exitB.signal, null, `Case B exited via unexpected signal ${String(exitB.signal)}`);
      assert.ok(typeof exitB.code === 'number' && exitB.code > 0, `Forced termination must return positive exit code, got ${exitB.code}`);
      assert.doesNotMatch(getOut(), /Stopped cleanly\./);
    } finally {
      req?.destroy();
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await assertPortFree('127.0.0.1', webPort, 'after Case B');
    await assertPortFree('127.0.0.1', mgrPort, 'after Case B');
  }

  // R2-05: Manager crashes unexpectedly WHILE web is waiting on 409 active write -> launcher MUST exit positive non-zero (NO "Stopped cleanly.")
  {
    const {child, getOut, getErr, readyObj} = await spawnLauncher({COHAVERO_SHUTDOWN_WEB_TIMEOUT_MS: '4000'});
    let req: http.ClientRequest | null = null;
    try {
      req = http.request({
        host: '127.0.0.1',
        port: webPort,
        path: '/api/conversations',
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Content-Length': '25'},
      });
      req.on('error', () => {});
      req.write('{"partial":');
      await new Promise((r) => setTimeout(r, 250));

      // Start graceful shutdown -> web is held at 409 by the active POST
      child.send('cohavero:shutdown');
      await new Promise((r) => setTimeout(r, 400));

      // Simulate unexpected manager crash during web drain wait
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(readyObj.managerPid), '/F'], {windowsHide: true, stdio: 'ignore'});
      } else {
        process.kill(readyObj.managerPid, 'SIGKILL');
      }
      await new Promise((r) => setTimeout(r, 300));
      req.end('"finish123456"}');

      const exitCrash = await waitChildExit(child, 20_000);
      assert.equal(exitCrash.timedOut, false, `R2-05 timed out; out=${getOut()} err=${getErr()}`);
      assert.equal(exitCrash.signal, null);
      assert.ok(
        typeof exitCrash.code === 'number' && exitCrash.code > 0,
        `Manager crash during web 409 wait must exit positive non-zero, got ${exitCrash.code}; out=${getOut()} err=${getErr()}`,
      );
      assert.doesNotMatch(getOut(), /Stopped cleanly\./);
    } finally {
      req?.destroy();
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await assertPortFree('127.0.0.1', webPort, 'after R2-05');
    await assertPortFree('127.0.0.1', mgrPort, 'after R2-05');
  }
});

test('Audit R2-04/R2-06/R2-10: strict TLS fingerprint pinning rejects another trusted cert; aborted HTTP response rejects promptly; managed child ignores direct SIGINT while IPC connected', async (t) => {
  const scratch = makeTempDir('cohavero-r2-net-');
  t.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

  // R2-06: Server presents Cert B (valid for localhost/127.0.0.1 and explicitly trusted in CA list),
  // but tlsProbe pins Cert A's fingerprint256 -> MUST reject with fingerprint mismatch!
  const certA = createSelfSignedLocalhostCert('cohavero-cert-a', '0102030405060708');
  const certB = createSelfSignedLocalhostCert('cohavero-cert-b', '1112131415161718');
  const certAPath = path.join(scratch, 'a.crt');
  const keyAPath = path.join(scratch, 'a.key');
  fs.writeFileSync(certAPath, certA.certPem, 'utf8');
  fs.writeFileSync(keyAPath, certA.keyPem, 'utf8');
  const probeA = loadTlsProbe({tlsCert: certAPath, tlsKey: keyAPath});
  assert.ok(probeA && !probeA.error);
  // Add Cert B to CA so Cert B passes standard chain + hostname validation, isolating fingerprint pinning!
  const probeWithTrustedB = {...probeA, ca: [...probeA.ca, certB.certPem]};

  const srvB = https.createServer({cert: certB.certPem, key: certB.keyPem}, (_req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => srvB.listen(0, '127.0.0.1', () => resolve()));
  const portB = (srvB.address() as net.AddressInfo).port;
  try {
    await assert.rejects(
      () => requestJson(`https://127.0.0.1:${portB}/health`, {tlsProbe: probeWithTrustedB, timeoutMs: 3000}),
      /TLS certificate fingerprint mismatch/i,
    );
  } finally {
    await new Promise<void>((resolve) => srvB.close(() => resolve()));
  }

  // R2-10: Mid-response abort after headers MUST reject promptly instead of hanging until deadline
  const abortSrv = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"partial":');
      setTimeout(() => socket.destroy(), 40);
    });
  });
  await new Promise<void>((resolve) => abortSrv.listen(0, '127.0.0.1', () => resolve()));
  const abortPort = (abortSrv.address() as net.AddressInfo).port;
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => requestJson(`http://127.0.0.1:${abortPort}/health`, {timeoutMs: 5000}),
      /aborted|closed|incomplete|socket hang up|ECONNRESET/i,
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `Aborted response should reject promptly, took ${elapsed}ms`);
  } finally {
    await new Promise<void>((resolve) => abortSrv.close(() => resolve()));
  }

  // R2-04: On POSIX test real simultaneous SIGINT across web+manager+launcher; on all platforms verify launcher-managed
  // signal guard keeps web/manager from bypassing launcher coordination while IPC is connected
  const webSrc = fs.readFileSync(path.join(REPO, 'src', 'web.ts'), 'utf8');
  const mgrSrc = fs.readFileSync(path.join(REPO, 'src', 'manager.ts'), 'utf8');
  assert.match(webSrc, /COHAVERO_LAUNCHER_MANAGED/);
  assert.match(mgrSrc, /COHAVERO_LAUNCHER_MANAGED/);
  if (process.platform !== 'win32') {
    const inst = path.join(scratch, 'sigint-inst');
    const home = path.join(scratch, 'sigint-home');
    const dist = path.join(scratch, 'sigint-dist');
    fs.mkdirSync(home, {recursive: true});
    fs.mkdirSync(dist, {recursive: true});
    fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><html lang="en"><body>ok</body></html>', 'utf8');
    const wp = await freePort();
    const mp = await freePort();
    const init = spawnSync(
      process.execPath,
      [INIT_SCRIPT, '--dir', inst, '--user-root', home, '--port', String(wp), '--manager-port', String(mp), '--json'],
      {cwd: REPO, env: {...process.env, HOME: home, TSX_DISABLE_CACHE: '1'}, windowsHide: true, encoding: 'utf8', timeout: 60_000},
    );
    assert.equal(init.status, 0);
    const cPath = path.join(inst, 'config.json');
    const cObj = JSON.parse(fs.readFileSync(cPath, 'utf8'));
    cObj.assets = dist;
    fs.writeFileSync(cPath, JSON.stringify(cObj, null, 2) + '\n', 'utf8');

    const child = spawn(process.execPath, [RUN_SCRIPT, '--dir', inst], {
      cwd: REPO,
      env: {...process.env, HOME: home, TSX_DISABLE_CACHE: '1'},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let ready: any = null;
    child.stdout!.on('data', (d) => {
      out += d.toString('utf8');
      for (const line of out.split(/\r?\n/)) {
        if (!ready && line.trim().startsWith('{')) {
          try {
            const p = JSON.parse(line);
            if (p.service === 'cohavero' && p.ready === true) ready = p;
          } catch {}
        }
      }
    });
    let req: http.ClientRequest | null = null;
    try {
      const dl = Date.now() + 30_000;
      while (!ready && Date.now() < dl) await new Promise((r) => setTimeout(r, 150));
      assert.ok(ready);
      req = http.request({
        host: '127.0.0.1',
        port: wp,
        path: '/api/conversations',
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Content-Length': '20'},
      });
      req.on('error', () => {});
      req.write('{"partial":');
      await new Promise((r) => setTimeout(r, 250));
      // Send simultaneous SIGINT to web, manager, and launcher
      process.kill(ready.webPid, 'SIGINT');
      process.kill(ready.managerPid, 'SIGINT');
      child.kill('SIGINT');
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(child.exitCode, null, 'Web and manager must remain alive during 409 drain even under simultaneous SIGINT');
      req.end('"done123"}');
      const res = await waitChildExit(child, 20_000);
      assert.equal(res.timedOut, false);
      assert.equal(res.code, 0);
    } finally {
      req?.destroy();
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }
});
