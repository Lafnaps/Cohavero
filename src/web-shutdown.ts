import type http from 'node:http';
import { json, body as readBody } from './http.ts';
import { isDirectLoopback, isLoopbackAddress } from './http-security.ts';

export const loopback = isLoopbackAddress;

// Task Scheduler may stop only conhost, leaving its guardian/node children.
// Let the owned web process exit itself, so guardian releases its lease too.
export class WebShutdown {
  draining = false;
  private writes = new Set<http.IncomingMessage>();
  constructor(private readonly stop: () => void) {}

  observe(req: http.IncomingMessage, res: http.ServerResponse) {
    if (this.draining) {
      json(res, 503, { error: 'Web UI is restarting' });
      return false;
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method || '')) {
      this.writes.add(req);
      const done = () => this.writes.delete(req);
      res.once('finish', done);
      res.once('close', done);
    }
    return true;
  }

  tryShutdown(options?: {deferStop?: boolean}):
    | {ok: true; commit: () => void}
    | {ok: false; code: 'ACTIVE_WRITES' | 'ALREADY_DRAINING'; error: string} {
    if (this.writes.size) {
      return {ok: false, code: 'ACTIVE_WRITES', error: 'Web server is handling an active write or upload'};
    }
    if (this.draining) {
      return {ok: false, code: 'ALREADY_DRAINING', error: 'Shutdown is already in progress'};
    }
    this.draining = true;
    let committed = false;
    const commit = () => {
      if (committed) return;
      committed = true;
      this.stop();
    };
    if (!options?.deferStop) commit();
    return {ok: true, commit};
  }

  async request(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!isDirectLoopback(req))
      return json(res, 403, { error: 'Local maintenance only' });
    if (req.method !== 'POST')
      return json(res, 405, { error: 'POST required' });
    try {
      await readBody(req);
      if (req.aborted || res.destroyed || res.writableEnded) return;
      if (this.writes.size)
        return json(res, 409, { error: 'Web server is handling an active write or upload' });
      if (this.draining)
        return json(res, 409, { error: 'Shutdown is already in progress' });
      this.draining = true;
      // Only a finished acknowledgement commits the existing shutdown path.
      // A disconnected caller must not leave a live server permanently draining.
      const cancelled = () => {
        res.removeListener('finish', finished);
        res.removeListener('close', cancelled);
        this.draining = false;
      };
      const finished = () => {
        res.removeListener('close', cancelled);
        this.stop();
      };
      res.once('finish', finished);
      res.once('close', cancelled);
      try { json(res, 200, { ok: true, pid: process.pid }); }
      catch (error) { cancelled(); throw error; }
    } catch (error: any) {
      if (!res.destroyed && !res.headersSent)
        json(res, error.status || 400, { error: error.message });
    }
  }
}
