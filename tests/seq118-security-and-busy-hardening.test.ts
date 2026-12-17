import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.ts';
import {WorkspaceMail} from '../src/workspace-mail.ts';
import {OwnerTasks} from '../src/owner-tasks.ts';
import {failure} from '../src/http.ts';
import {
  assertJsonBodyContentType,
  checkManagerRequestSecurity,
  checkWebRequestSecurity,
  isDirectLoopback,
  parseValidatedHostHeader,
  stripHopByHopHeaders,
  validateTlsPair,
  verifyTaskProxyToken,
  webSecurityHeaders,
} from '../src/http-security.ts';
import {
  ModelUrlPolicyError,
  assertSafeModelBaseUrl,
  isBlockedIpAddress,
  probeConnection,
  resolveSafeModelTarget,
} from '../src/models.ts';
import {installEngineVersionFromPath, verifyEngineExecutable} from '../src/engine-versions.ts';
import {DocumentReadError, readDocument} from '../src/document-reader.ts';
import {isCommandRejectedError} from '../src/command-errors.ts';

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const p = (s.address() as any).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

function makeTempCfg(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const runtime = path.join(root, 'state');
  const work = path.join(root, 'work');
  const cache = path.join(root, 'cache');
  const projects = path.join(root, 'vault');
  const assets = path.join(root, 'dist');
  const userRoot = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  for (const d of [runtime, work, cache, projects, assets, userRoot, dataDir]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.writeFileSync(path.join(assets, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
  const dbPath = path.join(dataDir, 'workspace.sqlite');
  const cfg: any = {
    runtime,
    databasePath: dbPath,
    work,
    cache,
    projects,
    assets,
    userRoot,
    kit: path.resolve('scripts'),
    node: process.execPath,
    codex: path.join(root, 'codex.cmd'),
    claude: path.join(root, 'claude.cmd'),
    powershell: 'pwsh',
    python: 'python',
    host: '127.0.0.1',
    testMode: true,
    dispatcherEnabled: false,
    backupScheduleEnabled: false,
  };
  return {root, cfg, dbPath};
}

test('SEQ 118 (117-V4-P2-01): BEGIN IMMEDIATE contention yields unified 503 SQLITE_BUSY + notAccepted:true + retryable:true across Store.transaction, failure(), and work routes', async (t) => {
  const {root, dbPath} = makeTempCfg('seq118-busy-');
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));

  const store = new Store(dbPath);
  const mail = new WorkspaceMail(store);
  store.db.exec('PRAGMA busy_timeout = 50');

  const projectRoot = path.join(root, 'vault', 'Demo');
  const charter = path.join(projectRoot, 'Entities', 'Worker.md');
  fs.mkdirSync(path.dirname(charter), {recursive: true});
  fs.writeFileSync(charter, '---\nentity: Worker\n---\n', 'utf8');
  mail.sync([{project: 'Demo', entity: 'Worker', title: 'Worker', charter, cwd: projectRoot, engines: {}} as any]);
  const conv = store.create({
    id: randomUUID(),
    title: 'BusyChat',
    project: 'Demo',
    entity: 'Worker',
    cwd: projectRoot,
    engine: 'codex',
    profile: '.codex-1',
    pool: ['.codex-1'],
    model: 'gpt-5.4',
    effort: 'medium',
    status: 'idle',
  });
  const attId = randomUUID();
  const attPath = path.join(root, 'work', 'valid.txt');
  fs.writeFileSync(attPath, 'hello busy', 'utf8');
  store.addAttachment({
    id: attId,
    name: 'valid.txt',
    path: attPath,
    size: 10,
    sha256: 'a'.repeat(64),
    mime: 'text/plain',
    createdAt: new Date().toISOString(),
  });

  // Seed a waiting_owner work to test resume under external BEGIN IMMEDIATE lock
  const seeded = mail.submit('owner', {
    to: 'Demo/Worker',
    key: 'busy-seed-work-0001',
    text: 'Initial work',
    kind: 'task',
    attachments: [attId],
  });
  store.db
    .prepare("UPDATE workspace_work SET status='waiting_owner', data=json_set(data,'$.status','waiting_owner') WHERE id=?")
    .run(seeded.work.id);

  // External connection holds BEGIN IMMEDIATE lock on workspace.sqlite
  const locker = new DatabaseSync(dbPath);
  locker.exec('BEGIN IMMEDIATE');
  try {
    // 1) Store.transaction(..., true) fails at BEGIN IMMEDIATE with CommandRejectedError 503 SQLITE_BUSY + notAccepted + retryable
    assert.throws(
      () => store.transaction(() => store.enqueue(conv.id, randomUUID(), 'Blocked', [attId]), true),
      (e: any) =>
        isCommandRejectedError(e) &&
        e.status === 503 &&
        e.code === 'SQLITE_BUSY' &&
        e.notAccepted === true &&
        e.retryable === true,
    );

    // 2) mail.resume (runMailTransaction -> BEGIN IMMEDIATE) fails with identical 503 SQLITE_BUSY
    assert.throws(
      () => mail.resume(seeded.work.id, 'Continue please', undefined, {attachments: [attId]}),
      (e: any) =>
        isCommandRejectedError(e) &&
        e.status === 503 &&
        e.code === 'SQLITE_BUSY' &&
        e.notAccepted === true &&
        e.retryable === true,
    );

    // 3) mail.submit (runMailTransaction -> BEGIN IMMEDIATE) fails with identical 503 SQLITE_BUSY
    assert.throws(
      () =>
        mail.submit('owner', {
          to: 'Demo/Worker',
          key: 'busy-new-work-0002',
          text: 'New work under lock',
          kind: 'task',
          attachments: [attId],
        }),
      (e: any) =>
        isCommandRejectedError(e) &&
        e.status === 503 &&
        e.code === 'SQLITE_BUSY' &&
        e.notAccepted === true &&
        e.retryable === true,
    );
  } finally {
    locker.exec('ROLLBACK');
    locker.close();
  }

  // After lock clears, all 3 retries succeed cleanly with original attachment ID preserved!
  const enq = store.transaction(() => store.enqueue(conv.id, randomUUID(), 'Accepted after lock', [attId]), true);
  assert.deepEqual(enq.message.attachments, [attId]);
  const resumed = mail.resume(seeded.work.id, 'Continue please', undefined, {attachments: [attId]});
  assert.equal(resumed.status, 'queued');
  const created = mail.submit('owner', {
    to: 'Demo/Worker',
    key: 'busy-new-work-0002',
    text: 'New work under lock',
    kind: 'task',
    attachments: [attId],
  });
  assert.deepEqual(created.work.attachments, [attId]);

  // 4) failure() normalizes even raw SQLite busy errors into 503 + SQLITE_BUSY + retryable:true
  let status = 0;
  let bodyText = '';
  const fakeRes: any = {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead(s: number) {
      status = s;
    },
    end(payload: string | Buffer) {
      bodyText = String(payload);
    },
  };
  failure(fakeRes, Object.assign(new Error('database is locked'), {code: 'ERR_SQLITE_ERROR'}));
  assert.equal(status, 503);
  const parsed = JSON.parse(bodyText);
  assert.equal(parsed.code, 'SQLITE_BUSY');
  assert.equal(parsed.retryable, true);
  assert.equal(parsed.notAccepted, undefined, 'raw non-prewrite failure must not fabricate notAccepted:true');

  store.close();
});

test('SEQ 118 (Package 4A): http-security Host/Origin/trustProxy/TLS/hop-by-hop/CSRF/token unit matrix', () => {
  // 1) Host syntax validation
  assert.ok(parseValidatedHostHeader('127.0.0.1:47830'));
  assert.ok(parseValidatedHostHeader('[::1]:47830'));
  assert.ok(parseValidatedHostHeader('cohavero.local'));
  assert.equal(parseValidatedHostHeader(''), null);
  assert.equal(parseValidatedHostHeader('evil.com/path'), null);
  assert.equal(parseValidatedHostHeader('user@evil.com'), null);
  assert.equal(parseValidatedHostHeader('host:99999'), null);
  assert.equal(parseValidatedHostHeader('host:0'), null);

  // 2) Web security: reverse proxy HTTPS + downgrade rejection + DNS rebinding allowlist
  const proxiedOk = checkWebRequestSecurity(
    {
      method: 'POST',
      url: '/api/sessions',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {
        host: '127.0.0.1:47830',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'cohavero.lan',
        origin: 'https://cohavero.lan',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
      },
    },
    {isTls: false, trustProxy: true},
  );
  assert.equal(proxiedOk.ok, true);

  const downgradeBlocked = checkWebRequestSecurity(
    {
      method: 'POST',
      url: '/api/sessions',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {
        host: '127.0.0.1:47830',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'cohavero.lan',
        origin: 'http://cohavero.lan',
      },
    },
    {isTls: false, trustProxy: true},
  );
  assert.equal(downgradeBlocked.ok, false);
  if (!downgradeBlocked.ok) assert.equal(downgradeBlocked.status, 403);

  const untrustedProxyIgnored = checkWebRequestSecurity(
    {
      method: 'POST',
      url: '/api/sessions',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {
        host: '127.0.0.1:47830',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'spoof.lan',
        origin: 'https://spoof.lan',
      },
    },
    {isTls: false, trustProxy: false},
  );
  assert.equal(untrustedProxyIgnored.ok, false);
  if (!untrustedProxyIgnored.ok) assert.equal(untrustedProxyIgnored.status, 403);

  const rebindBlocked = checkWebRequestSecurity(
    {
      method: 'GET',
      url: '/',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {host: 'evil.rebind:47830'},
    },
    {isTls: false, trustProxy: false, allowedHosts: ['127.0.0.1:47830', 'host-alpha']},
  );
  assert.equal(rebindBlocked.ok, false);
  if (!rebindBlocked.ok) assert.equal(rebindBlocked.status, 403);

  // 118-P2-02: trustProxy + allowedHosts with rewritten loopback transport Host + allowed X-Forwarded-Host
  const proxiedRewrittenAllowed = checkWebRequestSecurity(
    {
      method: 'GET',
      url: '/api/sessions',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {
        host: '127.0.0.1:47830',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'cohavero.lan',
        origin: 'https://cohavero.lan',
      },
    },
    {isTls: false, trustProxy: true, allowedHosts: ['cohavero.lan']},
  );
  assert.equal(proxiedRewrittenAllowed.ok, true);

  // Rewritten Host with disallowed X-Forwarded-Host -> 403
  const proxiedBadExt = checkWebRequestSecurity(
    {
      method: 'GET',
      url: '/api/sessions',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {
        host: '127.0.0.1:47830',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'evil.lan',
        origin: 'https://evil.lan',
      },
    },
    {isTls: false, trustProxy: true, allowedHosts: ['cohavero.lan']},
  );
  assert.equal(proxiedBadExt.ok, false);
  if (!proxiedBadExt.ok) assert.equal(proxiedBadExt.status, 403);

  // Non-loopback unknown transport Host even with allowed X-Forwarded-Host -> 403
  const proxiedBadTransport = checkWebRequestSecurity(
    {
      method: 'GET',
      url: '/api/sessions',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {
        host: 'evil.rebind:47830',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'cohavero.lan',
        origin: 'https://cohavero.lan',
      },
    },
    {isTls: false, trustProxy: true, allowedHosts: ['cohavero.lan']},
  );
  assert.equal(proxiedBadTransport.ok, false);
  if (!proxiedBadTransport.ok) assert.equal(proxiedBadTransport.status, 403);

  // Cross-site blocked on /api/*, allowed for top-level GET / navigation
  const crossSiteApi = checkWebRequestSecurity(
    {
      method: 'GET',
      url: '/api/sessions',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {host: '127.0.0.1:47830', 'sec-fetch-site': 'cross-site'},
    },
    {isTls: false, trustProxy: false},
  );
  assert.equal(crossSiteApi.ok, false);

  const crossSiteNav = checkWebRequestSecurity(
    {
      method: 'GET',
      url: '/',
      socket: {remoteAddress: '127.0.0.1'} as any,
      headers: {host: '127.0.0.1:47830', 'sec-fetch-site': 'cross-site'},
    },
    {isTls: false, trustProxy: false},
  );
  assert.equal(crossSiteNav.ok, true);

  // 3) Manager security: blocks non-loopback Host, direct Origin, cross-site, no-cors mutation
  assert.equal(
    checkManagerRequestSecurity({method: 'GET', socket: {} as any, headers: {host: 'evil.test:47831'}}).ok,
    false,
  );
  assert.equal(
    checkManagerRequestSecurity({
      method: 'POST',
      socket: {} as any,
      headers: {host: '127.0.0.1:47831', origin: 'https://evil.test'},
    }).ok,
    false,
  );
  assert.equal(
    checkManagerRequestSecurity({
      method: 'POST',
      socket: {} as any,
      headers: {host: '127.0.0.1:47831', 'sec-fetch-mode': 'no-cors'},
    }).ok,
    false,
  );
  assert.equal(
    checkManagerRequestSecurity({method: 'POST', socket: {} as any, headers: {host: '127.0.0.1:47831'}}).ok,
    true,
  );

  // 4) Direct loopback rejects reverse-proxied requests
  assert.equal(isDirectLoopback({socket: {remoteAddress: '127.0.0.1'} as any, headers: {}}), true);
  assert.equal(
    isDirectLoopback({socket: {remoteAddress: '127.0.0.1'} as any, headers: {'x-forwarded-for': '203.0.113.9'}}),
    false,
  );
  assert.equal(
    isDirectLoopback({socket: {remoteAddress: '192.168.1.50'} as any, headers: {}}),
    false,
  );

  // 5) Content-Type CSRF guard
  assert.throws(
    () => assertJsonBodyContentType({headers: {'content-type': 'application/x-www-form-urlencoded'}}),
    (e: any) => e.status === 415,
  );
  assert.throws(
    () => assertJsonBodyContentType({headers: {'content-type': 'multipart/form-data; boundary=abc'}}),
    (e: any) => e.status === 415,
  );
  assert.throws(
    () => assertJsonBodyContentType({headers: {'content-type': 'text/plain', referer: 'https://evil.test/'}}),
    (e: any) => e.status === 415,
  );
  assert.doesNotThrow(() => assertJsonBodyContentType({headers: {'content-type': 'application/json; charset=utf-8'}}));
  assert.doesNotThrow(() => assertJsonBodyContentType({headers: {'content-type': 'text/plain;charset=UTF-8'}}));

  // 6) Hop-by-hop header stripping (HTTP/2 safety)
  const stripped = stripHopByHopHeaders(
    {
      'content-type': 'text/event-stream',
      connection: 'keep-alive, x-custom-hop',
      'keep-alive': 'timeout=5',
      'transfer-encoding': 'chunked',
      'x-custom-hop': 'drop-me',
      origin: 'http://127.0.0.1:47830',
      'x-accel-buffering': 'no',
    },
    ['origin'],
  );
  assert.equal(stripped.connection, undefined);
  assert.equal(stripped['keep-alive'], undefined);
  assert.equal(stripped['transfer-encoding'], undefined);
  assert.equal(stripped['x-custom-hop'], undefined);
  assert.equal(stripped.origin, undefined);
  assert.equal(stripped['x-accel-buffering'], 'no');

  // 7) Fail-closed TLS pair validation + security headers
  assert.equal(validateTlsPair({}), false);
  assert.equal(validateTlsPair({tlsCert: 'a.pem', tlsKey: 'a.key'}), true);
  assert.throws(() => validateTlsPair({tlsCert: 'a.pem'}), /tlsCert.*tlsKey/i);
  assert.throws(() => validateTlsPair({tlsKey: 'a.key'}), /tlsCert.*tlsKey/i);

  const htmlHeaders = webSecurityHeaders({isHtml: true, isTls: true});
  assert.equal(htmlHeaders['X-Frame-Options'], 'DENY');
  assert.equal(htmlHeaders['Referrer-Policy'], 'no-referrer');
  assert.match(htmlHeaders['Content-Security-Policy'] || '', /script-src 'self'/);
  assert.match(htmlHeaders['Content-Security-Policy'] || '', /frame-ancestors 'none'/);
  assert.ok(htmlHeaders['Strict-Transport-Security']);

  // 8) Task proxy token verification
  assert.doesNotThrow(() => verifyTaskProxyToken({headers: {}}, undefined));
  assert.doesNotThrow(() => verifyTaskProxyToken({headers: {'x-aw-task-token': 'secret-123'}}, 'secret-123'));
  assert.throws(
    () => verifyTaskProxyToken({headers: {'x-aw-task-token': 'wrong'}}, 'secret-123'),
    (e: any) => e.status === 403 && e.code === 'TASK_TOKEN_INVALID',
  );
});

test('SEQ 118 (Package 4A): SSRF guard on models.ts, engine install path hardening, and document-reader internal work isolation', async (t) => {
  const {root, cfg} = makeTempCfg('seq118-sec-units-');
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));

  // 1) SSRF guard on model base URLs + 118-P1-03 DNS-pinned IPv4/IPv6 transport
  for (const bad of [
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/v1',
    'http://0.0.0.0:11434/v1',
    'http://[fe80::1]:8080/v1',
    'http://[::ffff:169.254.169.254]/v1',
    'http://[::ffff:a9fe:a9fe]/v1',
    'http://[fd00:ec2::254]/v1',
    'file:///C:/Windows/win.ini',
  ]) {
    assert.throws(() => assertSafeModelBaseUrl(bad), (e: any) => e instanceof ModelUrlPolicyError && e.status === 400, `must block ${bad}`);
  }
  for (const ip of ['169.254.169.254', '0.0.0.0', '224.0.0.1', '::', 'fe80::1%eth0', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', 'fd00:ec2::254', '64:ff9b::169.254.169.254']) {
    assert.equal(isBlockedIpAddress(ip), true, `IP ${ip} must be blocked`);
  }
  for (const ip of ['127.0.0.1', '::1', '192.168.1.50', '10.0.0.2', '172.16.0.5', 'fd12:3456:789a::1']) {
    assert.equal(isBlockedIpAddress(ip), false, `IP ${ip} must be allowed`);
  }
  assert.ok(assertSafeModelBaseUrl('http://127.0.0.1:11434/v1'));
  assert.ok(assertSafeModelBaseUrl('http://192.168.1.50:8080/v1'));

  // Controlled DNS resolver: hostname resolving to blocked IPv4 or IPv6 MUST fail with ModelUrlPolicyError (400) BEFORE any socket opens
  for (const badRecord of [
    {address: '169.254.169.254', family: 4},
    {address: '0.0.0.0', family: 4},
    {address: 'fe80::1', family: 6},
    {address: '::ffff:169.254.169.254', family: 6},
    {address: 'fd00:ec2::254', family: 6},
  ]) {
    await assert.rejects(
      () =>
        probeConnection(
          {
            id: 'dns-bad',
            label: 'BadDNS',
            baseUrl: 'http://rebind.internal:11434/v1',
            model: 'm1',
            contextWindow: 8192,
            profile: '.codex-local-dnsbad',
            configHash: 'x',
          },
          {lookup: async () => [badRecord]},
        ),
      (e: any) => e instanceof ModelUrlPolicyError && e.status === 400,
    );
  }

  // Controlled DNS resolver: mixed [allowed, blocked] records MUST fail closed (400)
  await assert.rejects(
    () =>
      resolveSafeModelTarget('http://mixed.internal:11434/v1', async () => [
        {address: '127.0.0.1', family: 4},
        {address: '169.254.169.254', family: 4},
      ]),
    (e: any) => e instanceof ModelUrlPolicyError && e.status === 400,
  );

  // Controlled DNS resolver: hostname resolving to allowed loopback connects directly to pinned IP preserving Host header
  let seenHost = '';
  let okHits = 0;
  const okModelServer = http.createServer((req, res) => {
    okHits++;
    seenHost = String(req.headers.host || '');
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({data: [{id: 'm1'}]}));
  });
  await new Promise<void>((r) => okModelServer.listen(0, '127.0.0.1', r));
  const okModelPort = (okModelServer.address() as any).port;
  t.after(() => new Promise<void>((r) => okModelServer.close(() => r())));

  const pinnedOk = await probeConnection(
    {
      id: 'dns-ok',
      label: 'OkDNS',
      baseUrl: `http://llm.lan:${okModelPort}/v1`,
      model: 'm1',
      contextWindow: 8192,
      profile: '.codex-local-dnsok',
      configHash: 'x',
    },
    {lookup: async () => [{address: '127.0.0.1', family: 4}]},
  );
  assert.equal(pinnedOk.available, true);
  assert.equal(okHits, 1);
  assert.equal(seenHost, `llm.lan:${okModelPort}`);

  // 118-V2-P1-01: Multi-address DNS [::1, 127.0.0.1] where IPv6 refuses connection MUST fall back
  // to the next validated address (127.0.0.1) from the SAME DNS snapshot preserving Host header!
  let lookupCalls = 0;
  const fallbackOk = await probeConnection(
    {
      id: 'dns-fallback',
      label: 'FallbackDNS',
      baseUrl: `http://localhost:${okModelPort}/v1`,
      model: 'm1',
      contextWindow: 8192,
      profile: '.codex-local-dnsfb',
      configHash: 'x',
    },
    {
      lookup: async () => {
        lookupCalls++;
        return [
          {address: '::1', family: 6},
          {address: '127.0.0.1', family: 4},
        ];
      },
    },
  );
  assert.equal(fallbackOk.available, true);
  assert.equal(lookupCalls, 1, 'fallback MUST reuse the same validated DNS snapshot without a second lookup');
  assert.equal(okHits, 2);
  assert.equal(seenHost, `localhost:${okModelPort}`);

  // Also test real system DNS resolution of localhost -> IPv4-only server (exact Windows ::1 -> 127.0.0.1 case)
  const realLocalhostOk = await probeConnection({
    id: 'dns-real-localhost',
    label: 'RealLocalhost',
    baseUrl: `http://localhost:${okModelPort}/v1`,
    model: 'm1',
    contextWindow: 8192,
    profile: '.codex-local-reallocalhost',
    configHash: 'x',
  });
  assert.equal(realLocalhostOk.available, true);
  assert.equal(okHits, 3);

  // 118-V2-P2-01: Slow DNS lookup MUST respect the shared total timeout budget and open 0 sockets after expiry
  const hitsBeforeSlowDns = okHits;
  const tSlowStart = Date.now();
  const slowDnsRes = await probeConnection(
    {
      id: 'dns-slow',
      label: 'SlowDNS',
      baseUrl: `http://slow-dns.lan:${okModelPort}/v1`,
      model: 'm1',
      contextWindow: 8192,
      profile: '.codex-local-slowdns',
      configHash: 'x',
    },
    {
      timeoutMs: 120,
      lookup: async () => {
        await new Promise((r) => setTimeout(r, 400));
        return [{address: '127.0.0.1', family: 4}];
      },
    },
  );
  const slowElapsedMs = Date.now() - tSlowStart;
  assert.equal(slowDnsRes.available, false);
  assert.ok(slowElapsedMs < 350, `slow DNS should time out within budget; took ${slowElapsedMs}ms`);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(okHits, hitsBeforeSlowDns, 'timed-out DNS must open 0 connections to model server');

  // Controlled DNS resolver: allowed IPv6 ::1 connects directly to pinned IPv6 socket
  const okModelServer6 = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({data: [{id: 'm6'}]}));
  });
  await new Promise<void>((r) => okModelServer6.listen(0, '::1', r));
  const okModelPort6 = (okModelServer6.address() as any).port;
  t.after(() => new Promise<void>((r) => okModelServer6.close(() => r())));
  const pinnedOk6 = await probeConnection(
    {
      id: 'dns-ok6',
      label: 'OkDNS6',
      baseUrl: `http://llm6.lan:${okModelPort6}/v1`,
      model: 'm6',
      contextWindow: 8192,
      profile: '.codex-local-dnsok6',
      configHash: 'x',
    },
    {lookup: async () => [{address: '::1', family: 6}]},
  );
  assert.equal(pinnedOk6.available, true);

  // probeConnection refuses HTTP 302 redirects (no following redirects)
  const redirServer = http.createServer((_req, res) => {
    res.writeHead(302, {Location: 'http://169.254.169.254/latest/meta-data'});
    res.end();
  });
  await new Promise<void>((r) => redirServer.listen(0, '127.0.0.1', r));
  const redirPort = (redirServer.address() as any).port;
  t.after(() => new Promise<void>((r) => redirServer.close(() => r())));
  const probeRes = await probeConnection({
    id: 'redir-test',
    label: 'Redir',
    baseUrl: `http://127.0.0.1:${redirPort}`,
    model: 'm1',
    contextWindow: 8192,
    profile: '.codex-local-redir',
    configHash: 'x',
  });
  assert.equal(probeRes.available, false);
  assert.match(String(probeRes.error || ''), /redirect|API unavailable/i);

  // 2) Engine install hardening: UNC rejected, non-candidate filename rejected before copy, cmd metachars rejected, allowedRoots enforced
  await assert.rejects(
    () => installEngineVersionFromPath(cfg, 'codex', '1.0.0', '\\\\evil.local\\share\\codex.exe', false),
    (e: any) => e.status === 403,
  );
  const badScript = path.join(root, 'pwn.cmd');
  fs.writeFileSync(badScript, '@echo pwned\r\n', 'utf8');
  await assert.rejects(
    () => installEngineVersionFromPath(cfg, 'codex', '1.0.0', badScript, false),
    (e: any) => e.status === 400 && /Invalid executable name/i.test(e.message),
  );
  if (process.platform === 'win32') {
    await assert.rejects(
      () => verifyEngineExecutable(path.join(root, 'a&calc.cmd'), 'codex'),
      (e: any) => e.status === 400 && /metacharacters/i.test(e.message),
    );
  }
  const okCmd = path.join(root, 'codex.cmd');
  fs.writeFileSync(okCmd, '@echo codex 1.0.0\r\n', 'utf8');
  await assert.rejects(
    () =>
      installEngineVersionFromPath(
        {...cfg, engineInstallAllowedRoots: [path.join(root, 'only-here')]},
        'codex',
        '1.0.0',
        okCmd,
        false,
      ),
    (e: any) => e.status === 403,
  );

  // 3) document-reader blocks cfg.work/backup-exports and cfg.work/profile-transfers without leaking localPath
  const backupCfg = path.join(cfg.work, 'backup-exports', 'run1', 'config.json');
  const transferFile = path.join(cfg.work, 'profile-transfers', 't1', 'auth.txt');
  fs.mkdirSync(path.dirname(backupCfg), {recursive: true});
  fs.mkdirSync(path.dirname(transferFile), {recursive: true});
  fs.writeFileSync(backupCfg, '{"taskProxyToken":"secret"}', 'utf8');
  fs.writeFileSync(transferFile, 'transfer', 'utf8');

  for (const blocked of [backupCfg, transferFile]) {
    assert.throws(
      () => readDocument(cfg, blocked),
      (e: any) =>
        e instanceof DocumentReadError &&
        e.status === 403 &&
        e.code === 'DOCUMENT_PROTECTED' &&
        e.localPath === undefined,
    );
  }
});

test('SEQ 118 (Package 4A): live HTTP web.ts + manager.ts security gates, SSE HTTP/2 headers, Stored XSS sandbox, and publish_result boundary', async (t) => {
  const {root, cfg, dbPath} = makeTempCfg('seq118-live-http-');
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 50}));

  const managerPort = await freePort();
  const webPort = await freePort();
  const taskProxyToken = 'seq118-secret-token-' + randomUUID();
  cfg.managerPort = managerPort;
  cfg.port = webPort;
  cfg.taskProxyToken = taskProxyToken;

  const projectUuid = randomUUID();
  const projectRoot = path.join(root, 'vault', 'Demo');
  const charter = path.join(projectRoot, 'Entities', 'Alpha.md');
  const manifestFile = path.join(projectRoot, '.cohavero', 'project.json');
  fs.mkdirSync(path.dirname(charter), {recursive: true});
  fs.mkdirSync(path.dirname(manifestFile), {recursive: true});
  fs.writeFileSync(path.join(projectRoot, 'Handoff.md'), '# Demo\n', 'utf8');
  fs.writeFileSync(
    manifestFile,
    JSON.stringify({schemaVersion: 1, projectId: projectUuid, name: 'Demo', description: 'Demo project', revision: 1}, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    charter,
    `---\nentity: Alpha\nproject: Demo\nworkdir: ${projectRoot}\nengine: codex\n---\n`,
    'utf8',
  );
  // Real sibling layout: cfg.work = <root>/Work/Cohavero, project Work dir = <root>/Work/Demo
  cfg.work = path.join(root, 'Work', 'Cohavero');
  fs.mkdirSync(cfg.work, {recursive: true});
  // Seed a forbidden saved model connection to test 118-P2-01 (POST /api/models/probe -> 400)
  fs.writeFileSync(
    path.join(cfg.runtime, 'model-connections.json'),
    JSON.stringify([
      {
        id: 'forbidden-imds',
        label: 'IMDS',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
        model: 'm1',
        contextWindow: 8192,
        profile: '.codex-local-forbidden-imds',
        configHash: 'x',
      },
    ]),
    'utf8',
  );

  const cfgPath = path.join(root, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

  // Seed a running chat + active turn (UUID project!) + an HTML artifact in canonical history to test Stored XSS headers
  const seed = new Store(dbPath);
  const seedMail = new WorkspaceMail(seed);
  seedMail.sync([{project: projectUuid, entity: 'Alpha', title: 'Alpha', charter, cwd: projectRoot, engines: {}} as any]);
  const seedTasks = new OwnerTasks(seed, seedMail);
  const chat = seed.create({
    id: randomUUID(),
    title: 'SecChat',
    project: projectUuid,
    entity: 'Alpha',
    cwd: projectRoot,
    engine: 'codex',
    profile: '.codex-1',
    pool: ['.codex-1'],
    model: 'gpt-5.4',
    effort: 'medium',
    nativeId: 'nat-sec-1',
    status: 'idle',
  });
  const turnInputId = randomUUID();
  seed.enqueue(chat.id, turnInputId, 'Publish test', []);
  seed.patchMessage(turnInputId, {status: 'accepted', nativeTurnId: 'turn-sec-1', continuationMode: 'continue'});
  seedTasks.bind(chat.id, turnInputId, {continuationMode: 'continue'});
  seed.update(chat.id, {
    executionBinding: {nativeSessionId: 'nat-sec-1', engine: 'codex', profile: '.codex-1', executionHostId: null},
    currentExecution: {
      version: 1,
      conversationId: chat.id,
      inputId: turnInputId,
      nativeSessionId: 'nat-sec-1',
      turnId: 'turn-sec-1',
      phase: 'running',
      startedAt: new Date().toISOString(),
      startStatus: 'known',
      startSource: 'native_turn_started_at',
      precision: 'seconds',
    },
  });
  const htmlBytes = Buffer.from('<html><script>alert(1)</script></html>', 'utf8');
  const htmlPath = path.join(cfg.work, 'xss-payload.html');
  fs.writeFileSync(htmlPath, htmlBytes);
  const htmlSha = createHash('sha256').update(htmlBytes).digest('hex');
  const artId = 'art-xss-1';
  seed.db
    .prepare('INSERT INTO history_artifacts(namespace,id,kind,metadata_json) VALUES(?,?,?,?)')
    .run(
      'cohavero:test',
      artId,
      'attachment',
      JSON.stringify({
        legacyAttachment: {
          name: 'xss-payload.html',
          mime: 'text/html',
          path: htmlPath,
          size: htmlBytes.length,
          sha256: htmlSha,
        },
      }),
    );
  seed.close();

  const startProc = (script: string, marker: string) => {
    const proc = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', './scripts/test-loader.mjs', script],
      {
        cwd: process.cwd(),
        env: {...process.env, AW_CONFIG: cfgPath, AW_ROOT: root},
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const ready = new Promise<void>((resolve, reject) => {
      let out = '';
      let err = '';
      const timer = setTimeout(() => reject(new Error(`Timeout starting ${script}: ${out}\n${err}`)), 15000);
      proc.stdout.on('data', (d) => {
        out += d.toString();
        if (out.includes(marker)) {
          clearTimeout(timer);
          resolve();
        }
      });
      proc.stderr.on('data', (d) => {
        err += d.toString();
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`${script} exited ${code}: ${out}\n${err}`));
      });
    });
    return {proc, ready};
  };

  const killProc = async (proc: ReturnType<typeof spawn>) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    try { proc.kill(); } catch {}
    await new Promise<void>((r) => {
      const t = setTimeout(r, 2000);
      t.unref();
      proc.once('exit', () => { clearTimeout(t); r(); });
    });
  };

  const mgr = startProc('src/manager.ts', '"service":"manager"');
  let web: ReturnType<typeof startProc> | undefined;
  try {
    await mgr.ready;
    // Mark chat + turn running AFTER manager startup reconciliation completes (live turn simulation)
    const livePatch = new Store(dbPath);
    livePatch.patchMessage(turnInputId, {status: 'accepted', nativeTurnId: 'turn-sec-1'});
    livePatch.db
      .prepare("UPDATE workspace_work SET status='running', data=json_set(data,'$.status','running') WHERE json_extract(data,'$.conversationId')=?")
      .run(chat.id);
    livePatch.update(chat.id, {
      status: 'running',
      currentExecution: {
        version: 1,
        conversationId: chat.id,
        inputId: turnInputId,
        nativeSessionId: 'nat-sec-1',
        turnId: 'turn-sec-1',
        phase: 'running',
        startedAt: new Date().toISOString(),
        startStatus: 'known',
        startSource: 'native_turn_started_at',
        precision: 'seconds',
      },
    });
    livePatch.close();

    web = startProc('src/web.ts', '"service":"web"');
    await web.ready;

    const mgrBase = `http://127.0.0.1:${managerPort}`;
    const webBase = `http://127.0.0.1:${webPort}`;

    // 1) Manager rejects direct Origin & cross-site & bad Host & CORS-simple form POST
    const mgrOriginRes = await fetch(`${mgrBase}/api/sessions`, {headers: {Origin: 'https://evil.test'}});
    assert.equal(mgrOriginRes.status, 403);

    const mgrHostRes = await new Promise<{status: number}>((resolve, reject) => {
      const req = http.request(
        {hostname: '127.0.0.1', port: managerPort, path: '/api/sessions', method: 'GET', headers: {Host: 'evil.rebind:47831'}},
        (res) => {
          res.resume();
          res.once('end', () => resolve({status: res.statusCode || 0}));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(mgrHostRes.status, 403);

    const mgrFormCsrf = await fetch(`${mgrBase}/api/workspace/send`, {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: '{"to":"Demo/Alpha"}',
    });
    assert.equal(mgrFormCsrf.status, 415);

    // 2) Manager /internal/backup and /internal/shutdown reject X-Forwarded-For proxied calls
    const proxiedBackup = await fetch(`${mgrBase}/internal/backup`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.5'},
      body: '{}',
    });
    assert.equal(proxiedBackup.status, 403);

    const proxiedShut = await fetch(`${mgrBase}/internal/shutdown`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.5'},
      body: '{}',
    });
    assert.equal(proxiedShut.status, 403);

    // 3) publish_result enforces taskProxyToken AND rejects outside/protected files, allows valid project file
    const outsideFile = path.join(os.tmpdir(), `seq118-outside-${randomUUID()}.txt`);
    fs.writeFileSync(outsideFile, 'secret outside host file', 'utf8');
    t.after(() => fs.rmSync(outsideFile, {force: true}));

    const noTokenPub = await fetch(`${mgrBase}/internal/conversations/${chat.id}/publish_result`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({path: outsideFile}),
    });
    assert.equal(noTokenPub.status, 403);

    const outsidePub = await fetch(`${mgrBase}/internal/conversations/${chat.id}/publish_result`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-aw-task-token': taskProxyToken},
      body: JSON.stringify({path: outsideFile}),
    });
    assert.equal(outsidePub.status, 403, `outsidePub body: ${await outsidePub.text()}`);

    const backupExportFile = path.join(cfg.work, 'backup-exports', 'e1', 'config.json');
    fs.mkdirSync(path.dirname(backupExportFile), {recursive: true});
    fs.writeFileSync(backupExportFile, '{"secret":true}', 'utf8');
    const internalWorkPub = await fetch(`${mgrBase}/internal/conversations/${chat.id}/publish_result`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-aw-task-token': taskProxyToken},
      body: JSON.stringify({path: backupExportFile}),
    });
    assert.equal(internalWorkPub.status, 403);

    const secretFile = path.join(projectRoot, 'Secrets', 'api-key.txt');
    fs.mkdirSync(path.dirname(secretFile), {recursive: true});
    fs.writeFileSync(secretFile, 'top-secret', 'utf8');
    const secretPub = await fetch(`${mgrBase}/internal/conversations/${chat.id}/publish_result`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-aw-task-token': taskProxyToken},
      body: JSON.stringify({path: secretFile}),
    });
    assert.equal(secretPub.status, 403);

    const validReport = path.join(projectRoot, 'ok-report.md');
    fs.writeFileSync(validReport, '# OK Report\n', 'utf8');
    const okPub = await fetch(`${mgrBase}/internal/conversations/${chat.id}/publish_result`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-aw-task-token': taskProxyToken},
      body: JSON.stringify({path: validReport}),
    });
    assert.equal(okPub.status, 200);
    const okPubJson: any = await okPub.json();
    assert.equal(okPubJson.name, 'ok-report.md');
    assert.ok(okPubJson.id);

    // 118-P1-02 + P1-4: In portable mode without a validated strict storage policy, sibling Work/<ProjectDirName>
    // outside cfg.work MUST be rejected (403) so project names like "data" or "state" cannot escape cfg.work,
    // while publishing inside cfg.work/<ProjectDirName>/... succeeds via BOTH publish_result and report_task.
    const siblingWorkReport = path.join(root, 'Work', 'Demo', '2026-12-03-topic', 'results.md');
    fs.mkdirSync(path.dirname(siblingWorkReport), {recursive: true});
    fs.writeFileSync(siblingWorkReport, '# Sibling Work Result\n', 'utf8');
    const siblingWorkPub = await fetch(`${mgrBase}/internal/conversations/${chat.id}/publish_result`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-aw-task-token': taskProxyToken},
      body: JSON.stringify({path: siblingWorkReport}),
    });
    assert.equal(siblingWorkPub.status, 403, `siblingWorkPub must be 403 in portable mode`);

    const projectWorkReport = path.join(cfg.work, 'Demo', '2026-12-03-topic', 'results.md');
    fs.mkdirSync(path.dirname(projectWorkReport), {recursive: true});
    fs.writeFileSync(projectWorkReport, '# Demo Work Result\n', 'utf8');
    const workPub = await fetch(`${mgrBase}/internal/conversations/${chat.id}/publish_result`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-aw-task-token': taskProxyToken},
      body: JSON.stringify({path: projectWorkReport}),
    });
    assert.equal(workPub.status, 200, `workPub body: ${await workPub.clone().text()}`);
    const workPubJson: any = await workPub.json();
    assert.equal(workPubJson.name, 'results.md');
    const workDownload = await fetch(`${webBase}${workPubJson.url}`);
    assert.equal(workDownload.status, 200);
    assert.equal(await workDownload.text(), '# Demo Work Result\n');

    const reportTaskRes = await fetch(`${mgrBase}/internal/conversations/${chat.id}/report_task`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'x-aw-task-token': taskProxyToken},
      body: JSON.stringify({
        status: 'completed',
        summary: 'Done',
        publishPath: projectWorkReport,
      }),
    });
    assert.equal(reportTaskRes.status, 200, `report_task body: ${await reportTaskRes.clone().text()}`);
    const reportTaskJson: any = await reportTaskRes.json();
    assert.equal(reportTaskJson.published?.name, 'results.md');

    // 118-P2-01: POST /api/models/probe on a saved connection with forbidden address returns HTTP 400 (not 200)
    const badProbeRes = await fetch(`${webBase}/api/models/probe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: webBase,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
      },
      body: JSON.stringify({id: 'forbidden-imds'}),
    });
    assert.equal(badProbeRes.status, 400);
    const badProbeJson: any = await badProbeRes.json();
    assert.equal(badProbeJson.code, 'MODEL_URL_FORBIDDEN');

    // 118-P1-01: Interactive HTML report preview route + strict parent CSP
    const htmlReportBytes = '<!doctype html><html><body><span id="cur">EUR</span><button id="btn" onclick="document.getElementById(\'cur\').textContent=\'USD\'">Switch</button></body></html>';
    const upHtml = await fetch(`${webBase}/api/uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/html',
        'x-file-name': 'report.html',
        Origin: webBase,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
      },
      body: htmlReportBytes,
    });
    assert.equal(upHtml.status, 201);
    const htmlAtt: any = await upHtml.json();

    // Main SPA keeps strict frame-src 'none' and script-src 'self'
    const mainHtmlRes = await fetch(`${webBase}/`);
    assert.match(mainHtmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    assert.match(mainHtmlRes.headers.get('content-security-policy') || '', /frame-src 'none'/);

    // Standalone preview page keeps strict script-src 'self' and allows framing ONLY this exact /api/files/:id/preview
    const previewPageRes = await fetch(`${webBase}/?preview=${encodeURIComponent(htmlAtt.id)}&name=report.html`);
    assert.equal(previewPageRes.status, 200);
    assert.match(previewPageRes.headers.get('content-security-policy') || '', /script-src 'self'/);
    assert.match(
      previewPageRes.headers.get('content-security-policy') || '',
      new RegExp(`frame-src ${webBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/api/files/${htmlAtt.id}/preview`),
    );

    // Preview route serves exact bytes inline with sandbox allow-scripts + default-src 'none' + connect-src 'none' + frame-ancestors 'self'
    const previewFrameRes = await fetch(`${webBase}/api/files/${htmlAtt.id}/preview`);
    assert.equal(previewFrameRes.status, 200);
    assert.equal(previewFrameRes.headers.get('content-disposition'), 'inline');
    assert.equal(previewFrameRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    const previewCsp = previewFrameRes.headers.get('content-security-policy') || '';
    assert.match(previewCsp, /sandbox allow-scripts/);
    assert.match(previewCsp, /default-src 'none'/);
    assert.match(previewCsp, /script-src 'unsafe-inline'/);
    assert.match(previewCsp, /connect-src 'none'/);
    assert.match(previewCsp, /frame-ancestors 'self'/);
    assert.equal(await previewFrameRes.text(), htmlReportBytes);

    // 118-V2-P2-02: HEAD /api/files/:id returns metadata with 0 body bytes so HTML preview does not double-download
    const headHtmlRes = await fetch(`${webBase}/api/files/${htmlAtt.id}`, {method: 'HEAD'});
    assert.equal(headHtmlRes.status, 200);
    assert.equal(Number(headHtmlRes.headers.get('content-length')), Buffer.byteLength(htmlReportBytes));
    assert.equal((await headHtmlRes.text()).length, 0);

    // Download route /api/files/:id STILL enforces attachment + default-src 'none'; sandbox (no allow-scripts) + X-Frame-Options: DENY
    const dlHtmlRes = await fetch(`${webBase}/api/files/${htmlAtt.id}`);
    assert.equal(dlHtmlRes.status, 200);
    assert.match(dlHtmlRes.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(dlHtmlRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(dlHtmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(await dlHtmlRes.text(), htmlReportBytes);

    // Non-HTML file rejected on /preview with 415
    const nonHtmlPreview = await fetch(`${webBase}/api/files/${workPubJson.id}/preview`);
    assert.equal(nonHtmlPreview.status, 415);

    // 4) Web static security headers, 405 on static mutation, and proxied /internal/* loopback block
    const rootGet = await fetch(`${webBase}/`);
    assert.equal(rootGet.status, 200);
    assert.equal(rootGet.headers.get('x-frame-options'), 'DENY');
    assert.equal(rootGet.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(rootGet.headers.get('referrer-policy'), 'no-referrer');
    assert.match(rootGet.headers.get('content-security-policy') || '', /script-src 'self'/);

    const staticPost = await fetch(`${webBase}/`, {method: 'POST'});
    assert.equal(staticPost.status, 405);
    assert.equal(staticPost.headers.get('allow'), 'GET, HEAD');

    const webProxiedHealth = await fetch(`${webBase}/internal/health`, {
      headers: {'X-Forwarded-For': '198.51.100.2'},
    });
    assert.equal(webProxiedHealth.status, 403);

    // 5) Same-origin browser request through web.ts succeeds (web strips Origin before forwarding to manager!)
    const sameOriginApi = await fetch(`${webBase}/api/sessions`, {
      headers: {Origin: webBase, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors'},
    });
    assert.equal(sameOriginApi.status, 200);
    assert.equal(sameOriginApi.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(sameOriginApi.headers.get('x-frame-options'), 'DENY');

    // Foreign origin blocked at web.ts
    const foreignOriginApi = await fetch(`${webBase}/api/sessions`, {
      headers: {Origin: 'https://evil.test'},
    });
    assert.equal(foreignOriginApi.status, 403);

    // 6) Stored XSS closure on /api/history/v1/artifact-content
    const xssRes = await fetch(
      `${webBase}/api/history/v1/artifact-content?namespace=${encodeURIComponent('cohavero:test')}&id=${encodeURIComponent(artId)}`,
    );
    assert.equal(xssRes.status, 200);
    assert.equal(xssRes.headers.get('content-disposition'), 'attachment');
    assert.equal(xssRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(xssRes.headers.get('x-content-type-options'), 'nosniff');

    // 7) SSE /api/events HTTP/2 readiness through web.ts proxy:
    //    manager no longer hardcodes Connection: keep-alive, web-proxy strips hop-by-hop headers,
    //    and Cache-Control: no-cache, no-transform + X-Accel-Buffering: no are delivered cleanly.
    const sseHeaders = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      const req = http.get(
        {hostname: '127.0.0.1', port: webPort, path: '/api/events', headers: {Connection: 'close'}},
        (res) => {
          const h = res.headers;
          req.destroy();
          res.destroy();
          resolve(h);
        },
      );
      req.on('error', reject);
    });
    assert.equal(sseHeaders['content-type'], 'text/event-stream');
    assert.equal(sseHeaders['cache-control'], 'no-cache, no-transform');
    assert.equal(sseHeaders['x-accel-buffering'], 'no');
    assert.notEqual(
      String(sseHeaders['connection'] || '').toLowerCase(),
      'keep-alive',
      'SSE proxy response must not force hop-by-hop Connection: keep-alive',
    );
  } finally {
    if (web) await killProc(web.proc);
    await killProc(mgr.proc);
  }
});
