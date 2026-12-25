import {execFile} from 'node:child_process';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {body, json} from './http.ts';
import {isDirectLoopback, isLoopbackHostname} from './http-security.ts';

const identity = '#{pid}:#{start_time}:#{pane_id}:#{pane_pid}:#{pane_dead}';
const specialKeys = new Set(['Up', 'Down', 'Left', 'Right', 'Tab', 'Escape']);

// Windows hosts use the default WSL distribution. Neither the executable nor
// the target pane comes from a browser request.
function tmux(args: string[], input?: string): Promise<string> {
  const windows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    const child = execFile(windows ? 'wsl.exe' : 'tmux', windows ? ['--exec', 'tmux', ...args] : args,
      {encoding: 'utf8', windowsHide: true, timeout: 3500, maxBuffer: 1024 * 1024},
      (err, stdout, stderr) => {
        if (!err) resolve(stdout);
        else if (err.code === 1 && /no server running|error connecting to .*No such file/.test(stderr)) resolve('gone');
        else reject(new Error('Terminal unavailable'));
      });
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
}

export interface Pane {
  id: string;
  read(): Promise<string | null>;
  write(line: string, key?: string): Promise<boolean>;
}

export async function bindPane(number: string): Promise<Pane> {
  if (typeof number !== 'string' || !/^\d{1,9}$/.test(number)) throw new Error('Expected a numeric tmux pane ID.');
  const id = '%' + number;
  const details = await tmux(['display-message', '-p', '-t', id, identity + ' #{history_size}']);
  const [stamp, startRows] = details.trim().split(' ');
  if (!/^\d+:\d+:%\d+:\d+:0$/.test(stamp) || stamp.split(':')[2] !== id || !/^\d+$/.test(startRows)) {
    throw new Error('No matching live tmux pane.');
  }
  // Check server and pane identity inside the same tmux command queue.
  // -F evaluates a tmux format, never a shell command.
  const matches = `#{==:${identity},${stamp}}`;
  return {
    id,
    async read() {
      const capture = `display-message -p -t ${id} "live #{history_size} #{pane_height}" ; capture-pane -p -t ${id} -S -120`;
      const result = await tmux(['if-shell', '-F', '-t', id, matches, capture, 'display-message -p gone']);
      if (result.trim() === 'gone') return null;
      const marker = /^live (\d+) ([1-9]\d*)\r?\n/.exec(result);
      if (!marker) throw new Error('Incomplete screen');
      // respawn-pane keeps the previous process's scrollback. Start with
      // visible rows and include only history accumulated since binding.
      const added = Math.max(0, Number(marker[1]) - Number(startRows));
      const rows = Number(marker[2]) + Math.min(120, added);
      return result.slice(marker[0].length).replace(/\r?\n$/, '').split('\n').slice(-rows).join('\n');
    },
    async write(line, key) {
      // Only a fixed key name or a random buffer name enters the command.
      // Keep user text out of argv and out of the tmux command parser.
      if (key !== undefined && !specialKeys.has(key)) throw new Error('Unsupported key');
      const buffer = 'cohavero-' + randomUUID();
      const load = line ? ['load-buffer', '-b', buffer, '-', ';'] : [];
      const paste = line ? `paste-buffer -p -d -b ${buffer} -t ${id} ; ` : '';
      const remove = line ? `delete-buffer -b ${buffer} ; ` : '';
      // Never direct input into copy mode, a disabled pane or a synchronized group.
      const blocked = '#{||:#{pane_in_mode},#{||:#{synchronize-panes},#{pane_input_off}}}';
      const target = `#{&&:${matches},#{!:${blocked}}}`;
      const result = await tmux([...load, 'if-shell', '-F', '-t', id, target,
        `${paste}send-keys -t ${id} ${key ?? 'Enter'} ; display-message -p sent`,
        `${remove}display-message -p blocked`], line);
      if (result.trim() === 'sent') return true;
      if (['gone', 'blocked'].includes(result.trim())) return false;
      throw new Error('Unconfirmed terminal input');
    },
  };
}

export function terminalOriginAllowed(req: IncomingMessage, origin: string, allowedHosts?: readonly string[]) {
  const url = new URL(origin);
  return (isLoopbackHostname(url.hostname) && isDirectLoopback(req)) ||
    (url.protocol === 'https:' && !!allowedHosts?.length);
}

export function createTerminal(pane: Pane) {
  const code = randomBytes(16).toString('base64url');
  let revision = randomUUID();
  let writing = false;
  let ended = false;
  let reading: Promise<string | null> | undefined;

  async function handle(req: IncomingMessage, res: ServerResponse, origin: string) {
    const reply = (status: number, data: object = {}) => json(res, status, data);
    if (req.method === 'GET') return reply(200, {enabled: !ended});
    if (req.method !== 'POST' || req.headers.origin !== origin) return reply(403);
    let request;
    try { request = await body(req, 16 * 1024); } catch { return reply(400); }
    if (req.aborted || res.destroyed) return;
    if (typeof request.code !== 'string' || Buffer.byteLength(request.code) !== code.length ||
        !timingSafeEqual(Buffer.from(request.code), Buffer.from(code))) return reply(403);
    if (ended) return reply(410);
    if (writing) return reply(409);
    if (request.action === 'screen') {
      const version = revision;
      try {
        const pending = reading ??= pane.read();
        let text;
        try { text = await pending; }
        finally { if (pending === reading) reading = undefined; }
        if (version !== revision) return reply(409);
        if (text === null) {
          ended = true;
          return reply(410);
        }
        // tmux supplies rendered text. Drop stray controls without losing the frame.
        const screen = text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trimEnd().slice(-65536);
        return reply(200, {id: pane.id, screen, revision});
      } catch { return reply(503); }
    }
    const {line, key} = request;
    if (request.action !== 'input' || typeof line !== 'string' || line.length > 4096 ||
        /[\x00-\x1f\x7f-\x9f]/.test(line) ||
        (key !== undefined && (!specialKeys.has(key) || line !== ''))) return reply(400);
    if (request.revision !== revision) return reply(409);
    // Consume a screen's write permission before awaiting tmux, including
    // uncertain outcomes. A repeated POST cannot submit the same line twice.
    revision = randomUUID();
    reading = undefined;
    writing = true;
    try {
      return await pane.write(line, key) ? reply(200, {ok: true}) : reply(409);
    } catch { return reply(503); }
    finally { writing = false; }
  }
  return {code, handle};
}
