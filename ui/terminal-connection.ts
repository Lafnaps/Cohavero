export type TerminalViewState = {
  status: 'waiting' | 'ready' | 'offline' | 'ended' | 'denied';
  screen: string;
  pane: string;
  sending: boolean;
  uncertain: boolean;
};

export const initialView: TerminalViewState = {
  status: 'waiting', screen: '', pane: '', sending: false, uncertain: false,
};

// One bounded read at a time doubles as a heartbeat, including on an idle CLI.
// Only reads can retry. A write consumes the revision of the displayed screen.
export function followTerminal(code: string, render: (view: TerminalViewState) => void,
    accepted: () => void, fetcher: typeof fetch = fetch) {
  let view = initialView;
  let revision = '';
  let disposed = false;
  let failures = 0;
  let inflight: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = (patch: Partial<TerminalViewState>) => {
    view = {...view, ...patch};
    render(view);
  };
  const cancel = () => {
    clearTimeout(timer);
    inflight?.abort();
    inflight = undefined;
  };
  const stopped = () => disposed || view.status === 'ended' || view.status === 'denied';
  const unavailable = () => {
    update({status: 'offline', sending: false});
    timer = setTimeout(read, Math.min(500 * 2 ** failures++, 15000));
  };

  async function request(data: object, writing: boolean) {
    cancel();
    const controller = inflight = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6500);
    try {
      const response = await fetcher('/api/terminal', {
        method: 'POST', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({code, ...data}),
      });
      if (inflight !== controller) return;
      if (response.status === 403 || response.status === 404 || response.status === 410) {
        update({...initialView, status: response.status === 410 ? 'ended' : 'denied'});
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (inflight !== controller) return;
      if (writing) {
        if (result?.ok !== true) throw new Error();
        accepted();
        update({status: 'waiting', sending: false});
        read();
        return;
      }
      if (typeof result?.screen !== 'string' || result.screen.length > 65536 ||
          typeof result.revision !== 'string' || !result.revision ||
          typeof result.id !== 'string' || !/^%\d+$/.test(result.id)) throw new Error();
      if (view.pane && view.pane !== result.id) {
        update({...initialView, status: 'ended'});
        return;
      }
      failures = 0;
      revision = result.revision;
      // An authenticated tmux capture proves the pane is live. Programs
      // such as cat can wait for their first line on a completely blank screen.
      update({status: 'ready', pane: result.id, screen: result.screen});
      timer = setTimeout(read, 1000);
    } catch {
      if (inflight !== controller) return;
      if (writing) update({uncertain: true});
      unavailable();
    } finally {
      clearTimeout(timeout);
      if (inflight === controller) inflight = undefined;
    }
  }

  function read() {
    if (stopped() || view.sending || document.hidden) return;
    void request({action: 'screen'}, false);
  }
  function wake() {
    if (stopped() || view.sending) return;
    cancel();
    update({status: 'waiting'});
    read();
  }

  document.addEventListener('visibilitychange', wake);
  window.addEventListener('pageshow', wake);
  window.addEventListener('online', wake);
  read();
  return {
    retry: wake,
    acknowledge() { if (!stopped()) update({uncertain: false}); },
    send(line: string, key?: string) {
      if (stopped() || document.hidden || view.status !== 'ready' || view.sending || view.uncertain) return;
      update({sending: true});
      void request({action: 'input', revision, line, key}, true);
    },
    dispose() {
      disposed = true;
      cancel();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('pageshow', wake);
      window.removeEventListener('online', wake);
    },
  };
}
