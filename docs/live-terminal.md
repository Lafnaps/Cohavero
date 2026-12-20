# Live terminal

An embedding host can let the owner of a running CLI check its screen on a phone
and submit one line at a time. Open **Tools > Data & alerts > Live terminal**.
The button appears only when the host supplies an authorized selection. Opening
the dialog attaches to that session. Closing the dialog drops the connection and
clears the local screen and input. The host keeps the process running.

## Host contract

Install `window.cohaveroTerminal` before the UI starts. The host owns session
selection, access decisions, screen rendering and the transport. Cohavero adds
no server route, listener, process launcher or credential store. A stock install
has no terminal capability.

The [TypeScript interfaces](../ui/terminal-connection.ts) follow React's
`useSyncExternalStore` contract. Provide stable, bound callbacks. Return the
same immutable snapshot until the selection changes. Each process needs a
unique ID for its lifetime. Notify subscribers on selection changes and return
`null` on loss of access. For example, an embedding host can wrap its existing
session picker and gateway as follows.

```ts
let selected: TerminalSession | null = null;
const listeners = new Set<() => void>();
window.cohaveroTerminal = {
  getSnapshot: () => selected,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

function selectTerminal(id: string, label: string) {
  selected = {
    id, label,
    connect: () => gateway.openScreenSocket(id),
    exists: signal => gateway.hasLiveSession(id, {signal, fresh: true}),
  };
  listeners.forEach(listener => listener());
}
```

Here `gateway` is the host's own implementation. It must authorize each
attachment and write, bind the socket to the selected ID, and enforce exclusive
writer and stop rules. The ID in a message is only a consistency check.

- `connect()` returns a new WebSocket. The first screen must arrive within
  ten seconds. Send full plain-text snapshots as JSON, for example
  `{"type":"screen","id":"A","text":"Ready >"}`. Render terminal escape
  sequences on the host. Titles, control frames and blank screens cannot
  enable input.
- **Send** writes a single JSON message, for example
  `{"type":"input","id":"A","text":"hello"}`. The host handles line submission.
  A successful socket write only means that the browser queued the message.
  If connectivity changes, check the screen before deciding to send again.
- After a failed connection, `exists(signal)` must consult fresh state. Resolve
  to `false` only for confirmed absence. Reject if the check is inconclusive.
  The UI retries with backoff and ignores late replies from older attempts.

During reconnect the last screen is read-only. Typing resumes after a visible
screen arrives for the same session. Input is never replayed. Selecting a
different session clears both screen and draft.

## Local verification

Run `npm run build`, then `node --test tests/terminal-browser.mjs` with
Playwright Chromium and WebKit installed. The fixture supplies the host and
intercepts HTTP and WebSocket traffic. It uses no real terminal or personal data.
The transport tests also run under `npm test`.
