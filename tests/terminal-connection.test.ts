import assert from 'node:assert/strict';
import test from 'node:test';
import { attachTerminal, type TerminalStatus } from '../ui/terminal-connection.ts';

class Socket {
  readyState = WebSocket.OPEN as number;
  sent: string[] = [];
  onmessage?: (event: {data: string}) => void;
  onclose?: () => void;
  send(data: string) { this.sent.push(data); }
  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.onclose?.();
  }
  screen(text: string, id = 'A', type = 'screen') {
    this.onmessage?.({data: JSON.stringify({type, id, text})});
  }
}

function fixture(exists: (signal: AbortSignal) => Promise<boolean>) {
  const sockets: Socket[] = [];
  const views: Array<[TerminalStatus, string]> = [];
  const link = attachTerminal({
    id: 'A', label: 'Session A', exists,
    connect() {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  }, (status, screen) => views.push([status, screen]));
  return {sockets, views, link};
}

test('only visible text for this session enables explicit input', t => {
  const {sockets: [socket], views, link} = fixture(async () => true);
  t.after(link.dispose);
  socket.onmessage?.({data: 'incomplete'});
  socket.screen('title', 'A', 'title');
  socket.screen('wrong session', 'B');
  for (const text of ['', '\r\n\t', '\u200b', '\x1b[0m', '\x1b]0;title\x07']) socket.screen(text);
  link.wake();
  assert.deepEqual(views, [['connecting', '']]);
  assert.equal(link.send('too soon'), false);
  socket.screen('prompt >');
  assert.equal(link.send('hello'), true);
  assert.deepEqual(socket.sent.map(s => JSON.parse(s)), [{type: 'input', id: 'A', text: 'hello'}]);
  socket.close();
  assert.deepEqual(views.at(-1), ['reconnecting', 'prompt >']);
  assert.equal(link.send('offline'), false);
});

test('a late absence cannot expire a healthy reconnect or replay input', async t => {
  let finish!: (result: boolean) => void;
  const check = new Promise<boolean>(resolve => { finish = resolve; });
  const {sockets, views, link} = fixture(() => check);
  t.after(link.dispose);
  sockets[0].screen('first');
  link.send('once');
  sockets[0].close();
  link.retry();
  finish(false);
  await check;
  sockets[0].screen('retired');
  sockets[1].screen('', 'A', 'title');
  assert.deepEqual(views.at(-1), ['reconnecting', 'first']);
  sockets[1].screen('second');
  link.wake();
  assert.deepEqual(views.at(-1), ['connected', 'second']);
  assert.equal(sockets.length, 2);
  assert.deepEqual(sockets[1].sent, []);
});

test('a silent handshake times out before a fresh absence can end it', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let checks = 0;
  const {sockets, views, link} = fixture(async () => { checks++; return false; });
  t.after(link.dispose);
  t.mock.timers.tick(9999);
  assert.equal(checks, 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(views.at(-1), ['ended', '']);
  link.retry();
  link.wake();
  t.mock.timers.tick(20000);
  assert.equal(sockets.length, 1);
});

test('an offline registry does not prevent automatic recovery or cancel disposal', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {sockets, views, link} = fixture(async () => { throw Error('offline'); });
  sockets[0].close();
  await Promise.resolve();
  t.mock.timers.tick(500);
  sockets[1].screen('ready');
  assert.deepEqual(views.at(-1), ['connected', 'ready']);
  link.dispose();
  sockets[1].screen('late');
  link.wake();
  t.mock.timers.tick(20000);
  assert.equal(link.send('retired'), false);
  assert.deepEqual(views.at(-1), ['connected', 'ready']);
  assert.equal(sockets.length, 2);
});
