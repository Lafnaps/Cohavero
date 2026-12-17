import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  proxyApi,
  proxyTimeouts,
  readWebUiVersion,
  WEB_UI_VERSION_HEADER,
} from '../src/web-proxy.ts';
import {WorkspaceConnection} from '../ui/connection.ts';

test('G148-1: readWebUiVersion fingerprints index.html deterministically and changes on new bundle hashes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g148-uiver-'));
  try {
    assert.equal(readWebUiVersion(dir), null, 'Missing index.html returns null');

    const indexPath = path.join(dir, 'index.html');
    fs.writeFileSync(indexPath, '', 'utf8');
    assert.equal(readWebUiVersion(dir), null, 'Empty index.html returns null');

    fs.writeFileSync(indexPath, '<html><script src="/assets/index-AAA111.js"></script></html>', 'utf8');
    const v1 = readWebUiVersion(dir);
    assert.ok(v1 && /^[a-f0-9]{16}$/.test(v1));
    assert.equal(readWebUiVersion(dir), v1, 'Same index.html produces identical fingerprint');

    fs.writeFileSync(indexPath, '<html><script src="/assets/index-BBB222.js"></script></html>', 'utf8');
    const v2 = readWebUiVersion(dir);
    assert.ok(v2 && /^[a-f0-9]{16}$/.test(v2));
    assert.notEqual(v2, v1, 'Changed bundle hash produces a different fingerprint');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('G148-2: proxyApi attaches X-Web-Ui-Version to proxied 200 and 304 responses', async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/api/not-modified') {
      res.writeHead(304, {etag: '"v1"'});
      res.end();
      return;
    }
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({ok: true}));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstream.address() as any).port;

  const limits = proxyTimeouts({});
  const proxy = http.createServer((req, res) => {
    proxyApi(req, res, upstreamPort, limits, {[WEB_UI_VERSION_HEADER]: 'deadbeef01234567'});
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxy.address() as any).port;

  try {
    const r200 = await fetch(`http://127.0.0.1:${proxyPort}/api/health`);
    assert.equal(r200.status, 200);
    assert.equal(r200.headers.get(WEB_UI_VERSION_HEADER), 'deadbeef01234567');

    const r304 = await fetch(`http://127.0.0.1:${proxyPort}/api/not-modified`);
    assert.equal(r304.status, 304);
    assert.equal(r304.headers.get(WEB_UI_VERSION_HEADER), 'deadbeef01234567');
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('G148-3: WorkspaceConnection detects X-Web-Ui-Version drift on /api/health or /api/* without false positives on identical restarts or 5xx', async () => {
  let currentUiVersion: string | null = '1111222233334444';
  let healthStatus = 200;
  let apiStatus = 200;

  const fetcher: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const headers: Record<string, string> = {'x-manager-epoch': 'epoch-1'};
    if (currentUiVersion) headers[WEB_UI_VERSION_HEADER] = currentUiVersion;

    if (url.includes('/api/health')) {
      return new Response(JSON.stringify({ok: healthStatus === 200, managerEpoch: 'epoch-1'}), {
        status: healthStatus,
        headers,
      });
    }
    return new Response(JSON.stringify({items: []}), {
      status: apiStatus,
      headers,
    });
  }) as typeof fetch;

  const conn = new WorkspaceConnection(fetcher, null);
  let notifications = 0;
  conn.subscribe(() => {
    notifications++;
  });

  // 1. Initial connect establishes baseline version -> no update chip
  await conn.connect();
  assert.equal(conn.snapshot().phase, 'ready');
  assert.notEqual(conn.snapshot().uiUpdateAvailable, true);

  // 2. Subsequent GET with identical version -> still no update chip
  await conn.json('/api/conversations');
  assert.notEqual(conn.snapshot().uiUpdateAvailable, true);

  // 3. 503 outage with a different header MUST NOT trigger false update
  currentUiVersion = '9999888877776666';
  apiStatus = 503;
  healthStatus = 503;
  await assert.rejects(() => conn.json('/api/conversations'));
  assert.notEqual(conn.snapshot().uiUpdateAvailable, true);

  // 4. Reconnect health probe returns same baseline version -> still false
  apiStatus = 200;
  healthStatus = 200;
  currentUiVersion = '1111222233334444';
  conn.pause();
  await conn.connect();
  assert.notEqual(conn.snapshot().uiUpdateAvailable, true);

  // 5. Real new UI bundle deployed -> next GET sees new X-Web-Ui-Version -> uiUpdateAvailable becomes true and stays true across reconnect!
  const beforeNotify = notifications;
  currentUiVersion = 'abcdef0123456789';
  await conn.json('/api/conversations');
  assert.equal(conn.snapshot().uiUpdateAvailable, true);
  assert.ok(notifications > beforeNotify, 'Subscribers must be notified immediately');

  // Even if connection transitions to paused and back to ready, uiUpdateAvailable stays true until tab reload
  conn.pause();
  assert.equal(conn.snapshot().uiUpdateAvailable, true);
  await conn.connect();
  assert.equal(conn.snapshot().uiUpdateAvailable, true);
});
