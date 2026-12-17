// An observer connection. Never resumes a thread or answers the TUI's requests.
import { parseRpcMessage } from "../../src/rpc-protocol.ts";
export class NativeRpcError extends Error {
  constructor(message: string) {
    super(message);
  }
}
export class NativeRpc {
  private next = 0;
  private closed = false;
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private constructor(
    private ws: WebSocket,
    private timeout: number,
  ) {
    ws.addEventListener("message", (event) => {
      if (this.closed) return;
      let value: any;
      try {
        value = parseRpcMessage(event.data);
      } catch (e: any) {
        this.rejectAll(e);
        this.close();
        return;
      }
      if (value.method) return; // All approvals and questions stay with the visible TUI.
      const p = this.pending.get(value.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(value.id);
      value.error
        ? p.reject(
            new NativeRpcError(value.error.message || "Codex rejected the request"),
          )
        : p.resolve(value.result);
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      this.rejectAll();
    });
    ws.addEventListener("error", () => this.close());
  }
  static async connect(endpoint: string, timeout = 6000): Promise<NativeRpc> {
    const ws = new WebSocket(endpoint);
    const rpc = new NativeRpc(ws, timeout);
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          ws.removeEventListener("open", open);
          ws.removeEventListener("error", fail);
          ws.removeEventListener("close", fail);
          if (error) reject(error);
          else resolve();
        };
        const open = () => finish(),
          fail = () => finish(Error("Terminal connection unavailable"));
        const timer = setTimeout(() => {
          finish(Error("Terminal did not respond in time"));
          rpc.close();
        }, timeout);
        ws.addEventListener("open", open, { once: true });
        ws.addEventListener("error", fail, { once: true });
        ws.addEventListener("close", fail, { once: true });
      });
      await rpc.call("initialize", {
        clientInfo: { name: "agent_workspace_terminal", version: "1.4.0" },
        capabilities: { experimentalApi: true },
      });
      ws.send(JSON.stringify({ method: "initialized", params: {} }));
      return rpc;
    } catch (e) {
      rpc.close();
      throw e;
    }
  }
  call(method: string, params: any = {}): Promise<any> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN)
      return Promise.reject(Error("Terminal connection is closed"));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error("Terminal acknowledgement not received"));
      }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  private rejectAll(error = Error("Terminal connection interrupted")) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll();
    try {
      this.ws.close();
    } catch {
      /* Already broken transport. Pending calls are rejected. */
    }
  }
}
