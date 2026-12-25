import assert from 'node:assert/strict';
import {once} from 'node:events';
import http from 'node:http';
import test, {type TestContext} from 'node:test';
import {bindPane, createTerminal, terminalOriginAllowed, type Pane} from '../src/terminal-pane.ts';

async function fixture(t: TestContext, overrides: Partial<Pane> = {}) {
  const commands: Array<[string, string | undefined]> = [];
  const terminal = createTerminal({
    id: '%3',
    read: async () => 'ready',
    write: async (line, key) => { commands.push([line, key]); return true; },
    ...overrides,
  });
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    void terminal.handle(req, res, origin);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  const post = (data: object, source = origin) => fetch(origin, {
    method: 'POST', headers: {Origin: source, 'Content-Type': 'application/json'},
    body: JSON.stringify({code: terminal.code, ...data}),
  });
  const screen = async () => {
    const response = await post({action: 'screen'});
    assert.equal(response.status, 200);
    return response.json() as Promise<{id: string; screen: string; revision: string}>;
  };
  return {commands, post, screen};
}

test('pane selection is local, numeric and requires a private channel', async () => {
  await assert.rejects(bindPane('not-a-number'));
  const request = {socket: {remoteAddress: '127.0.0.1'}, headers: {}} as http.IncomingMessage;
  assert.ok(terminalOriginAllowed(request, 'http://localhost:9000'));
  assert.ok(!terminalOriginAllowed(request, 'http://workspace.test', ['workspace.test']));
  assert.ok(!terminalOriginAllowed(request, 'https://workspace.test'));
  assert.ok(terminalOriginAllowed(request, 'https://workspace.test', ['workspace.test']));
});

test('screen and input require both the launcher code and a matching origin', async t => {
  const {post, commands} = await fixture(t);
  for (const action of ['screen', 'input']) {
    assert.equal((await post({action, code: 'invalid'})).status, 403);
    assert.equal((await post({action}, 'https://different.test')).status, 403);
  }
  assert.deepEqual(commands, []);
});

test('renders a bounded tail, keeping visible text around BEL and backspace', async t => {
  const {screen} = await fixture(t, {read: async () => 'a'.repeat(80000) + '\nnext\x07\x08 line\n'});
  const data = await screen();
  assert.equal(data.screen.length, 65536);
  assert.ok(data.screen.endsWith('\nnext line'));
  assert.equal(data.id, '%3');
});

test('serializes explicit input including empty Enter and consumes every revision once', async t => {
  const {commands, post, screen} = await fixture(t);
  const input = {action: 'input', revision: (await screen()).revision, line: ''};
  assert.equal((await post({...input, line: 'two\nlines'})).status, 400);
  assert.equal((await post({...input, key: 'other'})).status, 400);
  assert.equal((await post(input)).status, 200);
  assert.equal((await post(input)).status, 409);
  const next = {...input, revision: (await screen()).revision, key: 'Up'};
  const responses = await Promise.all([post(next), post(next)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(commands, [['', undefined], ['', 'Up']]);
});

test('an uncertain result never permits resubmission of the original request', async t => {
  let count = 0;
  const {screen, post} = await fixture(t, {write: async () => { count++; throw Error('interrupted'); }});
  const input = {action: 'input', revision: (await screen()).revision, line: 'one'};
  assert.equal((await post(input)).status, 503);
  assert.equal((await post(input)).status, 409);
  assert.equal(count, 1);
});

test('loss of the original pane is final, even if its number is reused', async t => {
  let reads = 0;
  const {screen, post, commands} = await fixture(t, {
    read: async () => ['first', null, 'second'][reads++],
  });
  const {revision} = await screen();
  assert.equal((await post({action: 'screen'})).status, 410);
  assert.equal((await post({action: 'screen'})).status, 410);
  assert.equal((await post({action: 'input', line: '', revision})).status, 410);
  assert.equal(reads, 2);
  assert.deepEqual(commands, []);
});
