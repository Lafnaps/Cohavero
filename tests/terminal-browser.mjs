// Run after npm run build on a host with tmux and Playwright's browsers.
// A private tmux server holds both a real line-oriented CLI and the launcher.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {chromium, webkit} from 'playwright';

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  return port;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-pane-'));
const instance = path.join(root, 'instance');
const env = {...process.env, HOME: root, TMUX_TMPDIR: root};
delete env.TMUX;
const tmux = (...args) => execFileSync('tmux', ['-S', path.join(root, 'socket'), ...args],
  {env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
const port = await freePort();
const origin = 'http://127.0.0.1:' + port;
const output = () => tmux('capture-pane', '-p', '-t', 'app:', '-S', '-100');
const lineReader = `
  let count = 0;
  require('node:readline').createInterface({input: process.stdin, terminal: false})
    .on('line', text => {
      if (!count) for (let i=0; i<100; i++) console.log('line', i);
      console.log('received', ++count, JSON.stringify(text));
    });
`;

async function start(...options) {
  tmux('new-session', '-d', '-x', '200', '-y', '30', '-s', 'app', '--',
    process.execPath, 'scripts/run-cohavero.mjs', '--dir', instance, ...options);
  for (let n = 0; n < 180; n++) {
    await wait(250);
    const text = output();
    if (text.includes('Cohavero is ready at')) return text.match(/private for this run\): ([\w-]+)/)?.[1];
  }
  throw Error('Timed out waiting for isolated launcher');
}

async function stop() {
  tmux('send-keys', '-t', 'app:', 'C-c');
  for (let n = 0; n < 160; n++) {
    await wait(250);
    try { tmux('has-session', '-t', '=app'); } catch { return; }
  }
  throw Error('Launcher did not stop');
}

async function exercise(engine, code) {
  const executablePath = engine === webkit ? process.env.WEBKIT_EXECUTABLE_PATH : process.env.CHROMIUM_EXECUTABLE_PATH;
  const browser = await engine.launch({executablePath});
  try {
    const page = await browser.newPage({viewport: {width: 320, height: 640}, hasTouch: true, locale: 'en-US'});
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.name));
    let pause = false, dropAck = false, sends = 0;
    let releaseRead;
    const stalled = new Promise(resolve => { releaseRead = resolve; });
    await page.route('**/api/terminal', async route => {
      const request = route.request();
      if (request.method() === 'POST') {
        const {action} = request.postDataJSON();
        if (action === 'screen' && pause) {
          // A silently stalled connection must time out without a close event.
          await stalled;
          return route.abort().catch(() => {});
        }
        if (action === 'input') {
          sends++;
          if (dropAck) {
            dropAck = false;
            await route.fetch();
            return route.abort();
          }
        }
      }
      return route.continue();
    });
    await page.goto(origin);
    await page.locator('.mobile-menu').first().tap();
    await page.locator('.workspace-tools-trigger').tap();
    await page.locator('.tools-modal-tab').last().tap();
    await page.getByRole('button', {name: 'Live terminal', exact: true}).tap();
    await page.locator('#terminal-code').fill('incorrect');
    await page.locator('.terminal-pair button').tap();
    await page.locator('.terminal-pair [role=alert]').waitFor();
    await page.locator('#terminal-code').fill(code);
    await page.locator('.terminal-pair button').tap();
    const screen = page.locator('.terminal-screen');
    const input = page.locator('.terminal-line input');
    const ready = () => page.locator('.terminal-line input:read-write').waitFor();
    await ready();
    await screen.filter({hasText: 'Waiting for terminal output'}).waitFor();
    await input.press('Enter');
    await screen.filter({hasText: 'received 1 ""'}).waitFor();
    assert.ok(await screen.evaluate(el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1));
    await screen.evaluate(el => { el.scrollTop = 0; });
    tmux('send-keys', '-t', 'demo:', 'local', 'Enter');
    await screen.filter({hasText: 'received 2 "local"'}).waitFor();
    assert.equal(await screen.evaluate(el => el.scrollTop), 0);
    await input.fill('test ; "quoted"');
    await input.dispatchEvent('compositionstart');
    await input.press('Enter');
    assert.equal(sends, 1);
    await input.dispatchEvent('compositionend');
    await input.press('Enter');
    await screen.filter({hasText: 'received 3'}).waitFor();
    await ready();
    await input.press('Enter');
    await screen.filter({hasText: 'received 4 ""'}).waitFor();
    await input.fill('my draft');
    pause = true;
    await page.locator('.terminal-status button').waitFor();
    assert.ok(!await input.isEditable());
    assert.match(await screen.innerText(), /received 4/);
    pause = false;
    releaseRead();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await ready();
    assert.equal(await input.inputValue(), 'my draft');
    assert.equal(sends, 3);
    dropAck = true;
    await page.locator('.terminal-line button').tap();
    await page.locator('.terminal-uncertain').waitFor();
    await screen.filter({hasText: 'received 5 "my draft"'}).waitFor();
    assert.ok(!await input.isEditable());
    await page.locator('.terminal-uncertain button').tap();
    assert.equal(sends, 4);
    await page.setViewportSize({width: 640, height: 320});
    await page.waitForFunction(() => {
      const el = document.querySelector('.terminal-screen');
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    });
    assert.ok(await page.locator('.terminal-dialog').evaluate(el =>
      el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1));
    const last = page.locator('.terminal-line button');
    const first = page.locator('.terminal-heading button');
    await last.focus();
    await page.keyboard.press('Tab');
    assert.ok(await first.evaluate(el => document.activeElement === el));
    await page.keyboard.press('Shift+Tab');
    assert.ok(await last.evaluate(el => document.activeElement === el));
    await input.fill('do not transfer');
    tmux('respawn-pane', '-k', '-t', 'demo:', '--', process.execPath, '-e', lineReader);
    await page.getByText('This terminal session has ended.').waitFor();
    assert.equal(await screen.innerText(), '');
    assert.equal(await input.inputValue(), '');
    assert.equal(sends, 4);
    await page.setViewportSize({width: 1200, height: 850});
    await page.waitForFunction(() => document.querySelector('.terminal-dialog').getBoundingClientRect().left > 5);
    await page.mouse.click(4, 4);
    await page.locator('.workspace-tools-trigger:focus').waitFor();
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'live pane, input, IME, empty Enter, reconnect, lost acknowledgement, rotation and replacement passed');
  } finally { await browser.close(); }
}

try {
  execFileSync(process.execPath, ['scripts/init-instance.mjs', '--dir', instance, '--port', String(port),
    '--manager-port', String(await freePort()), '--json'], {env, stdio: 'pipe'});
  const pane = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'demo',
    '-x', '60', '-y', '12', '--', process.execPath, '-e', lineReader);
  assert.match(pane, /^%\d+$/);
  await start();
  assert.equal((await (await fetch(origin + '/api/terminal')).json()).enabled, false);
  await stop();
  for (const engine of [chromium, webkit]) {
    const code = await start('--terminal-pane', engine === chromium ? pane : pane.slice(1));
    assert.ok(code);
    try { await exercise(engine, code); } finally { await stop(); }
  }
} finally {
  try { tmux('kill-server'); } catch {}
  fs.rmSync(root, {force: true, recursive: true});
}
