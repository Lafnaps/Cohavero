// Run against npm run build. All requests, including sockets, stay in the fixture.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';

const origin = 'http://workspace.test';
const catalog = {projects: [], entities: [], models: [], profiles: [], engines: [], directory: []};

async function workspace(t, engine, {host = true, interrupt = false} = {}) {
  const executablePath = engine === webkit ? process.env.WEBKIT_EXECUTABLE_PATH : process.env.CHROMIUM_EXECUTABLE_PATH;
  const browser = await engine.launch({executablePath});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 320, height: 640}, hasTouch: true, locale: 'en-US'});
  page.setDefaultTimeout(7500);
  const sockets = [], inputs = [], errors = [];
  let downloads = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.routeWebSocket('**/*', socket => {
    sockets.push(socket);
    socket.onMessage(data => inputs.push(JSON.parse(data)));
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    if (p === '/api/health') return route.fulfill({json: {ok: true, eventSeq: 0}});
    if (p === '/api/catalog') return route.fulfill({json: catalog});
    if (p === '/api/conversations') return route.fulfill({json: []});
    if (p.startsWith('/api/')) return route.fulfill({json: {}});
    if (/\/terminal-view-[\w-]+\.js$/.test(p) && ++downloads === 1 && interrupt) return route.abort();
    if (p === '/') return route.fulfill({path: path.resolve('dist/index.html')});
    if (/^\/assets\/[\w.-]+$/.test(p)) return route.fulfill({path: path.resolve('dist', p.slice(1))});
    return route.fulfill({status: 404});
  });
  await page.addInitScript(enabled => {
    window.EventSource = class extends EventTarget { close() {} };
    if (!enabled) return;
    let selected = null;
    const listeners = new Set();
    window.checks = 0;
    window.cohaveroTerminal = {
      getSnapshot: () => selected,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
    window.selectTerminal = id => {
      selected = id && {
        id, label: 'Terminal ' + id,
        connect: () => new WebSocket('ws://workspace.test/terminal/' + id),
        exists: async () => { window.checks++; return window.present; },
      };
      listeners.forEach(fn => fn());
    };
    window.present = true;
    window.selectTerminal('A');
  }, host);
  await page.goto(origin);
  await page.locator('.mobile-menu').first().tap();
  await page.locator('.workspace-tools-trigger').tap();
  await page.locator('.tools-modal-tab').last().tap();
  const open = page.getByRole('button', {name: 'Live terminal', exact: true});
  const waitSocket = async n => {
    for (let i = 0; i < 150 && sockets.length <= n; i++) await page.waitForTimeout(30);
    assert.ok(sockets[n], 'terminal socket ' + n);
    return sockets[n];
  };
  return {page, open, waitSocket, sockets, inputs, errors, downloads: () => downloads};
}

for (const engine of [chromium, webkit]) {
  const name = engine.name();
  test(name + ' leaves the default workspace alone without an adapter', async t => {
    const {open, sockets, downloads, errors} = await workspace(t, engine, {host: false});
    assert.equal(await open.count(), 0);
    assert.equal(downloads(), 0);
    assert.deepEqual(sockets, []);
    assert.deepEqual(errors, []);
  });

  test(name + ' keeps the workspace available after an interrupted renderer download', async t => {
    const {page, open, sockets} = await workspace(t, engine, {interrupt: true});
    await open.tap();
    await page.locator('.terminal-dialog [role=alert]').waitFor();
    assert.deepEqual(sockets, []);
    await page.locator('.terminal-heading button').tap();
    await page.locator('.terminal-dialog').waitFor({state: 'detached'});
    await page.locator('.workspace-tools-trigger:focus').waitFor();
    await page.locator('.workspace-tools-trigger').tap();
    await open.waitFor();
  });

  test(name + ' keeps a same-session screen read-only and never replays input', async t => {
    const {page, open, inputs, errors, waitSocket} = await workspace(t, engine);
    const input = page.locator('.terminal-line input');
    const screen = page.locator('.terminal-screen');
    const paint = (socket, text, id = 'A') => socket.send(JSON.stringify({type: 'screen', id, text}));
    await open.tap();
    const first = await waitSocket(0);
    await input.waitFor();
    assert.ok(await input.isDisabled());
    paint(first, 'first prompt');
    await input.fill('exactly once');
    await page.locator('.terminal-line button').tap();
    await input.fill('unsent');
    await first.close();
    await page.locator('.terminal-line input:disabled').waitFor();
    assert.equal(await screen.innerText(), 'first prompt');
    const second = await waitSocket(1);
    second.send(JSON.stringify({type: 'title', id: 'A', text: 'busy'}));
    paint(second, '\x1b[2J');
    await page.evaluate(() => { window.present = false; });
    const checks = await page.evaluate(() => window.checks);
    await page.waitForTimeout(600);
    assert.ok(await input.isDisabled());
    assert.equal(await screen.innerText(), 'first prompt');
    paint(second, 'second prompt');
    await page.locator('.terminal-line input:enabled').waitFor();
    assert.equal(await page.evaluate(() => window.checks), checks);
    assert.equal(await input.inputValue(), 'unsent');
    assert.equal(await screen.innerText(), 'second prompt');
    await page.setViewportSize({width: 640, height: 320});
    assert.ok(await page.locator('.terminal-dialog').evaluate(el =>
      el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
    for (const [i, id] of ['B', 'A'].entries()) {
      await page.evaluate(next => window.selectTerminal(next), id);
      const socket = await waitSocket(i + 2);
      assert.equal(await input.inputValue(), '');
      assert.equal(await screen.innerText(), '');
      paint(socket, 'prompt ' + id, id);
      await page.locator('.terminal-line input:enabled').waitFor();
    }
    await (await waitSocket(3)).close();
    await page.getByText('This terminal session has ended.').waitFor();
    assert.ok(await input.isDisabled());
    await page.evaluate(() => window.selectTerminal(null));
    await page.locator('.terminal-dialog').waitFor({state: 'detached'});
    assert.deepEqual(inputs, [{type: 'input', id: 'A', text: 'exactly once'}]);
    assert.deepEqual(errors, []);
  });
}
