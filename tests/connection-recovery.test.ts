import test from 'node:test';
import assert from 'node:assert/strict';
import {WorkspaceConnection, workspaceEvents} from '../ui/connection.ts';
const tick = () => new Promise<void>(r => setImmediate(r));
const ok = () => Response.json({ok: true});
const hang = (signal: AbortSignal) => new Promise<never>((_, reject) =>
  signal.addEventListener('abort', () => reject(signal.reason), {once: true}));

for (const status of [502, 503, 504]) test(`HTTP ${status} confirms health without replaying a write or closing healthy HTTP`, async () => {
  let health = 0, writes = 0;
  const c = new WorkspaceConnection((async url => {
    if (url === '/api/health') { health++; return ok(); }
    writes++; return Response.json(null, {status});
  }) as typeof fetch);
  await c.connect();
  await assert.rejects(c.json('/api/action', {method: 'POST'}), (e: any) => !e.notAccepted && !e.notSent);
  await tick();
  assert.equal(c.snapshot().phase, 'ready'); assert.equal(writes, 1); assert.equal(health, 2);
});

for (const body of [false, true]) test(`background health deadline bounds ${body ? 'body' : 'headers'} and permits retry`, async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let calls = 0;
  const c = new WorkspaceConnection((async (_url, init) => {
    if (++calls !== 2) return ok();
    return body ? Object.assign(ok(), {json: () => hang(init!.signal!)}) : hang(init!.signal!);
  }) as typeof fetch);
  await c.connect(); const check = c.recover(); await tick();
  assert.equal(c.snapshot().phase, 'ready'); assert.equal(calls, 2);
  t.mock.timers.tick(9999); await tick(); assert.equal(c.snapshot().phase, 'ready');
  t.mock.timers.tick(1); await check; assert.equal(c.snapshot().phase, 'recovering');
  t.mock.timers.tick(2000); await tick(); assert.equal(c.snapshot().phase, 'ready'); assert.equal(calls, 3);
});

test('initial headers keep permission gate; received headers permit a body deadline', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let calls = 0;
  const c = new WorkspaceConnection((async (_url, init) => ++calls === 1
    ? Object.assign(ok(), {json: () => hang(init!.signal!)}) : ok()) as typeof fetch);
  const pending = c.connect(); await tick(); t.mock.timers.tick(10000); await pending;
  assert.equal(c.snapshot().phase, 'recovering');
  t.mock.timers.tick(2000); await tick(); assert.equal(c.snapshot().phase, 'ready');
});

test('body transport failure plus failed health recovers automatically without POST replay', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let health = 0, posts = 0;
  const c = new WorkspaceConnection((async url => {
    if (url === '/api/health') { if (++health === 2) throw new TypeError('offline'); return ok(); }
    posts++; return Object.assign(ok(), {json: async () => { throw new TypeError('body connection lost'); }});
  }) as typeof fetch);
  await c.connect();
  await assert.rejects(c.json('/api/action', {method: 'POST'}), (e: any) =>
    e.requestFailure === 'transport' && !e.notSent && !e.notAccepted);
  await tick(); assert.equal(c.snapshot().phase, 'recovering');
  t.mock.timers.tick(2000); await tick(); assert.equal(c.snapshot().phase, 'ready'); assert.equal(posts, 1);
});

test('Cancel aborts an active check and prevents retries or online events until explicit Connect', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let calls = 0;
  const c = new WorkspaceConnection((async (_url, init) => ++calls === 2 ? hang(init!.signal!) : ok()) as typeof fetch);
  await c.connect(); const check = c.recover(); c.cancel(); await check; c.online();
  t.mock.timers.tick(60000); await tick();
  assert.equal(c.snapshot().phase, 'paused'); assert.equal(calls, 2);
  await c.connect(); assert.equal(c.snapshot().phase, 'ready'); assert.equal(calls, 3);
});

test('caller timeout checks health while navigation abort does not; unrelated reads stay usable', async () => {
  let health = 0, posts = 0;
  const c = new WorkspaceConnection((async (url, init) => {
    if (url === '/api/health') { health++; return ok(); }
    if (url === '/api/catalog') return Response.json({items: []});
    posts++; return hang(init!.signal!);
  }) as typeof fetch);
  await c.connect();
  const nav = new AbortController(); const read = c.json('/api/chat', {signal: nav.signal});
  nav.abort(); await assert.rejects(read); assert.equal(health, 1);
  const timeout = new AbortController(); const write = c.json('/api/action', {method: 'POST', signal: timeout.signal});
  timeout.abort(new DOMException('deadline', 'TimeoutError'));
  await assert.rejects(write, (e: any) => e.requestFailure === 'timeout' && !e.notSent && !e.notAccepted);
  assert.deepEqual(await c.json('/api/catalog'), {items: []}); await tick();
  assert.equal(c.snapshot().phase, 'ready'); assert.equal(posts, 2); assert.equal(health, 2);
});

test('malformed JSON remains a local response error and does not start health recovery', async () => {
  let health = 0;
  const c = new WorkspaceConnection((async url => {
    if (url === '/api/health') { health++; return ok(); }
    return new Response('<html>not an API response</html>');
  }) as typeof fetch);
  await c.connect(); await assert.rejects(c.json('/api/data'), {requestFailure: 'response_format'});
  assert.equal(c.snapshot().phase, 'ready'); assert.equal(health, 1);
});

test('malformed health readiness is diagnosed and retried, not claimed as ready', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let calls = 0;
  const c = new WorkspaceConnection((async () => ++calls === 2 ? Response.json(null) : ok()) as typeof fetch);
  await c.connect(); await c.recover(); assert.equal(c.snapshot().phase, 'recovering');
  assert.match(c.snapshot().message, /has not confirmed readiness/);
  t.mock.timers.tick(2000); await tick(); assert.equal(c.snapshot().phase, 'ready');
});

test('concurrent failures share one immediate health check and do not close usable APIs', async () => {
  let health = 0, resolve!: (r: Response) => void;
  const c = new WorkspaceConnection((async url => {
    if (url === '/api/health') return ++health === 1 ? ok() : new Promise<Response>(r => resolve = r);
    if (url === '/api/catalog') return ok();
    throw new TypeError('network');
  }) as typeof fetch);
  await c.connect();
  await Promise.all(Array.from({length: 6}, () => assert.rejects(c.json('/api/data'))));
  assert.equal(health, 2); assert.equal(c.snapshot().phase, 'ready');
  await c.json('/api/catalog'); resolve(ok()); await c.recover(); assert.equal(health, 2);
});

test('later successful API response outweighs a failed older background health probe', async () => {
  let health = 0, reject!: (e: Error) => void;
  const c = new WorkspaceConnection((async url => url !== '/api/health' || ++health === 1
    ? ok() : new Promise<Response>((_, r) => reject = r)) as typeof fetch);
  await c.connect(); const check = c.recover(); await c.json('/api/catalog');
  reject(new TypeError('stale failed health')); await check;
  assert.equal(c.snapshot().phase, 'ready');
  assert.equal(c.diagnostics().at(-1)?.cause, 'failed_but_api_available');
});

test('late old request failures cannot start health checks after Cancel and a new connection', async () => {
  let health = 0, reject!: (e: Error) => void;
  const c = new WorkspaceConnection((async url => {
    if (url === '/api/health') { health++; return ok(); }
    return new Promise<Response>((_, r) => reject = r);
  }) as typeof fetch);
  await c.connect(); const old = c.json('/api/action', {method: 'POST'});
  c.cancel(); await c.connect(); reject(new TypeError('late failure'));
  await assert.rejects(old); assert.equal(c.snapshot().phase, 'ready'); assert.equal(health, 2);
});

test('failed health retries are bounded and successful recovery resets backoff', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let fail = false, calls = 0;
  const c = new WorkspaceConnection((async () => { calls++; if (fail) throw new TypeError('offline'); return ok(); }) as typeof fetch);
  await c.connect(); fail = true; await c.recover();
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
    const before = calls; t.mock.timers.tick(delay - 1); await tick(); assert.equal(calls, before);
    t.mock.timers.tick(1); await tick(); assert.equal(calls, before + 1);
  }
  fail = false; t.mock.timers.tick(30000); await tick(); assert.equal(c.snapshot().phase, 'ready');
  fail = true; await c.recover(); const before = calls;
  t.mock.timers.tick(2000); await tick(); assert.equal(calls, before + 1); c.cancel();
});

class FakeStream {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = 0;
  close() { this.closed++; }
  open() { this.onopen?.(new Event('open')); }
  fail() { this.onerror?.(new Event('error')); }
}

test('SSE failure retries only SSE while healthy HTTP and unrelated reads remain ready', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let health = 0;
  const c = new WorkspaceConnection((async url => { if (url === '/api/health') health++; return ok(); }) as typeof fetch);
  await c.connect(); const streams: FakeStream[] = [], online: boolean[] = [];
  const dispose = workspaceEvents(() => {}, value => online.push(value), c, () => {
    const stream = new FakeStream(); streams.push(stream); return stream as unknown as EventSource;
  });
  streams[0].open(); streams[0].fail(); await tick();
  assert.equal(c.snapshot().phase, 'ready'); assert.equal(health, 2); assert.equal(streams[0].closed, 1);
  await c.json('/api/catalog'); assert.equal(online.at(-1), false);
  t.mock.timers.tick(1999); await tick(); assert.equal(streams.length, 1);
  t.mock.timers.tick(1); await tick(); assert.equal(streams.length, 2);
  streams[1].open(); assert.equal(online.at(-1), false);
  streams[1].onmessage?.(new MessageEvent('message', {data:JSON.stringify({connected:true})}));
  assert.equal(online.at(-1), true); dispose();
});

test('SSE disposal clears retry and stable timers; obsolete handlers cannot reconnect or deliver', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let creates = 0, messages = 0, health = 0, stable = 0;
  const c = new WorkspaceConnection((async () => { health++; return ok(); }) as typeof fetch);
  await c.connect(); c.stable = () => { stable++; };
  const stream = new FakeStream();
  const dispose = workspaceEvents(() => { messages++; }, () => {}, c, () => { creates++; return stream as unknown as EventSource; });
  const staleError = stream.onerror!, staleMessage = stream.onmessage!, staleOpen = stream.onopen!;
  stream.open(); stream.fail(); await tick(); dispose();
  staleError(new Event('error')); staleMessage(new MessageEvent('message')); staleOpen(new Event('open'));
  t.mock.timers.tick(60000); await tick();
  assert.equal(creates, 1); assert.equal(health, 2); assert.equal(messages, 0); assert.equal(stable, 0);
});

test('failed HTTP health closes SSE and cancels its timer until confirmed HTTP recovery', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let health = 0;
  const c = new WorkspaceConnection((async () => ++health === 2 ? Response.json({}, {status: 503}) : ok()) as typeof fetch);
  await c.connect(); const streams: FakeStream[] = [];
  const dispose = workspaceEvents(() => {}, () => {}, c, () => {
    const stream = new FakeStream(); streams.push(stream); return stream as unknown as EventSource;
  });
  streams[0].fail(); await tick(); assert.equal(c.snapshot().phase, 'recovering');
  t.mock.timers.tick(2000); await tick();
  assert.equal(c.snapshot().phase, 'ready'); assert.equal(streams.length, 2); assert.equal(health, 3); dispose();
});

test('EventSource constructor failure schedules a bounded retry without blocking HTTP', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let creates = 0;
  const c = new WorkspaceConnection((async () => ok()) as typeof fetch); await c.connect();
  const dispose = workspaceEvents(() => {}, () => {}, c, () => {
    if (++creates === 1) throw new TypeError('constructor failed');
    return new FakeStream() as unknown as EventSource;
  });
  await tick(); assert.equal(c.snapshot().phase, 'ready'); await c.json('/api/catalog');
  t.mock.timers.tick(2000); await tick(); assert.equal(creates, 2); dispose();
});

test('diagnostics are bounded, persisted per storage, copied and contain no query, ID or response text', async () => {
  let saved = ''; const storage = {getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; }};
  const fetcher = (async url => url === '/api/health' ? ok() : new Response('private response body')) as typeof fetch;
  const c = new WorkspaceConnection(fetcher, storage); await c.connect();
  for (let i = 0; i < 40; i++) await assert.rejects(c.json('/api/conversations/private-chat-id/messages?token=secret'));
  const rows = c.diagnostics(); assert.equal(rows.length, 32);
  assert.equal(rows[0].route, '/api/conversations/:id/messages'); assert.equal(rows[0].cause, 'response_format');
  assert(!/private-chat|private response|token|secret/.test(saved));
  rows[0].cause = 'external mutation'; assert.equal(c.diagnostics()[0].cause, 'response_format');
  const restored = new WorkspaceConnection(fetcher, storage); assert.deepEqual(restored.diagnostics(), c.diagnostics());
});

test('unavailable or corrupt diagnostic storage cannot prevent connecting', async () => {
  for (const storage of [
    {getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('full'); }},
    {getItem: () => '{broken', setItem: () => { throw new Error('full'); }},
    {getItem: () => JSON.stringify([{time: 1, source: 'request', cause: 'private injected text'}]), setItem: () => {}},
  ]) {
    const c = new WorkspaceConnection((async () => ok()) as typeof fetch, storage);
    await c.connect(); assert.equal(c.snapshot().phase, 'ready'); assert.equal(c.diagnostics().length, 1);
  }
});
