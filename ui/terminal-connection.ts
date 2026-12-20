/** The owner supplies a session-scoped, already authorized transport. */
export interface TerminalSession {
  readonly id: string;
  readonly label: string;
  connect(): WebSocket;
  exists(signal: AbortSignal): Promise<boolean>;
}

export interface TerminalHost {
  getSnapshot(): TerminalSession | null;
  subscribe(listener: () => void): () => void;
}

export type TerminalStatus = 'connecting' | 'connected' | 'reconnecting' | 'ended';

function screenText(data: unknown, id: string): string | undefined {
  if (typeof data !== 'string') return;
  let frame;
  try { frame = JSON.parse(data); } catch { return; }
  if (frame?.type !== 'screen' || frame.id !== id || typeof frame.text !== 'string') return;
  // The host renders full, plain-text screens. Never treat a title, an ANSI
  // command or a frame of invisible characters as a usable prompt.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(frame.text)) return;
  if (/[^\s\p{Cf}]/u.test(frame.text)) return frame.text;
}

export function attachTerminal(
  session: TerminalSession,
  render: (status: TerminalStatus, screen: string) => void,
) {
  let current: AbortController | undefined;
  let writer: WebSocket | undefined;
  let screen = '';
  let failures = 0;
  let waiting = false;

  function disconnect() {
    writer = undefined;
    current?.abort();
    current = undefined;
  }

  function connect() {
    disconnect();
    const attempt = current = new AbortController();
    const {signal} = attempt;
    render(failures || screen ? 'reconnecting' : 'connecting', screen);
    let socket: WebSocket | undefined;
    waiting = false;
    let failed = false;
    const timeout = setTimeout(lost, 10000);
    signal.addEventListener('abort', () => {
      clearTimeout(timeout);
      socket?.close();
    }, {once: true});

    function lost() {
      if (failed || signal.aborted) return;
      failed = waiting = true;
      clearTimeout(timeout);
      writer = undefined;
      socket?.close();
      render('reconnecting', screen);
      const delay = Math.min(500 * 2 ** failures++, 15000);
      const retry = setTimeout(connect, delay);
      signal.addEventListener('abort', () => clearTimeout(retry), {once: true});

      // A stale list or an unavailable registry cannot end a session. Only
      // check after transport failure and ignore results from retired attempts.
      void (async () => {
        try {
          if (await session.exists(signal) !== false || signal.aborted) return;
          disconnect();
          render('ended', screen);
        } catch { /* Retry the socket even if the registry is offline. */ }
      })();
    }

    try {
      socket = session.connect();
      socket.onclose = socket.onerror = lost;
      socket.onmessage = event => {
        if (failed || signal.aborted) return;
        const text = screenText(event.data, session.id);
        if (text === undefined) return;
        clearTimeout(timeout);
        failures = 0;
        writer = socket;
        screen = text;
        render('connected', screen);
      };
    } catch { lost(); }
  }

  connect();
  return {
    send(line: string) {
      if (!writer || writer.readyState !== WebSocket.OPEN || !line.trim()) return false;
      try {
        writer.send(JSON.stringify({type: 'input', id: session.id, text: line}));
        return true;
      } catch {
        connect();
        return false;
      }
    },
    retry() {
      if (current && waiting) connect();
    },
    wake() {
      if (current && (waiting || (writer && writer.readyState !== WebSocket.OPEN))) connect();
    },
    dispose: disconnect,
  };
}
