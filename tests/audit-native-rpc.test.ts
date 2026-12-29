import test from "node:test";
import assert from "node:assert/strict";
import { NativeRpc, NativeRpcError } from "./helpers/native-rpc.ts";

class Socket {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  listeners = new Map<string, Function[]>();
  addEventListener(type: string, fn: Function) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), fn]);
  }
  removeEventListener(type: string, fn: Function) {
    this.listeners.set(
      type,
      (this.listeners.get(type) || []).filter((v) => v !== fn),
    );
  }
  emit(type: string, data?: unknown) {
    for (const fn of [...(this.listeners.get(type) || [])])
      fn(type === "message" ? { data } : {});
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit("close");
  }
}
function fixture(t: any, timeout = 100) {
  const socket = new Socket(),
    rpc: NativeRpc = new (NativeRpc as any)(socket, timeout);
  t.after(() => rpc.close());
  return { socket, rpc };
}
const bad = [
  null,
  [],
  true,
  7,
  "text",
  {},
  { id: 1 },
  { id: "1", result: {} },
  { id: 1.5, result: {} },
  { id: 1, result: {}, error: { code: -32600, message: "ambiguous" } },
  { id: 1, error: null },
  { id: 1, error: "not an error envelope" },
  { id: 1, error: { code: "bad", message: "bad" } },
  { id: 1, error: { code: -32600, message: { value: "bad" } } },
  { method: 3 },
  { jsonrpc: "wrong", id: 1, result: {} },
];
for (const [n, value] of bad.entries())
  test(`invalid RPC frame ${n + 1} rejects pending work without throwing out of the listener`, async (t) => {
    const { socket, rpc } = fixture(t);
    const result = rpc.call("fixture").then(
      () => ({ resolved: true }),
      (error) => ({ error }),
    );
    assert.doesNotThrow(() => socket.emit("message", JSON.stringify(value)));
    const outcome: any = await result;
    assert(outcome.error instanceof Error);
    assert(!(outcome.error instanceof NativeRpcError));
    assert(socket.closed);
    assert.equal((rpc as any).pending.size, 0);
  });
for (const data of ["{", Buffer.from("{}"), " ".repeat(16 * 1024 * 1024 + 1)])
  test(`malformed/binary/oversized RPC frame (${typeof data}, ${data.length}) fails closed`, async (t) => {
    const { socket, rpc } = fixture(t);
    const result = assert.rejects(rpc.call("fixture"));
    assert.doesNotThrow(() => socket.emit("message", data));
    await result;
    assert(socket.closed);
  });
test("opaque JSON results including null are valid; duplicate and late unknown IDs cannot settle a different call", async (t) => {
  const { socket, rpc } = fixture(t);
  for (const result of [null, false, 0, [], { value: "ok" }]) {
    const promise = rpc.call("read"),
      id = JSON.parse(socket.sent.at(-1)!).id;
    socket.emit("message", JSON.stringify({ id: id + 100, result: "unknown" }));
    socket.emit("message", JSON.stringify({ id, result }));
    assert.deepEqual(await promise, result);
    socket.emit("message", JSON.stringify({ id, result: "duplicate" }));
  }
  assert(!socket.closed);
  assert.equal(socket.sent.length, 5);
});
test("only a valid RPC error response is a confirmed native rejection", async (t) => {
  const { socket, rpc } = fixture(t),
    result = assert.rejects(
      rpc.call("write"),
      (e) => e instanceof NativeRpcError && e.message === "rejected",
    );
  socket.emit(
    "message",
    JSON.stringify({ id: 1, error: { code: -32602, message: "rejected" } }),
  );
  await result;
  assert(!socket.closed);
});
test("observer ignores valid notifications and approval requests, never sends their answers", async (t) => {
  const { socket, rpc } = fixture(t),
    pending = rpc.call("read");
  socket.emit(
    "message",
    JSON.stringify({ method: "item/approval", id: 1, params: {} }),
  );
  socket.emit(
    "message",
    JSON.stringify({ method: "turn/started", params: {} }),
  );
  assert.equal(socket.sent.length, 1);
  assert.equal((rpc as any).pending.size, 1);
  socket.emit("message", JSON.stringify({ id: 1, result: {} }));
  await pending;
});
test("timeout leaves an uncertain single send; late reply does not resolve the next request", async (t) => {
  const { socket, rpc } = fixture(t, 15);
  await assert.rejects(rpc.call("write"), /Terminal acknowledgement not received/);
  const next = rpc.call("read");
  socket.emit("message", JSON.stringify({ id: 1, result: "late" }));
  assert.equal((rpc as any).pending.size, 1);
  socket.emit("message", JSON.stringify({ id: 2, result: "fresh" }));
  assert.equal(await next, "fresh");
  assert.equal(socket.sent.length, 2);
});
test("socket errors reject every waiter and disallow later sends even before a close event", async (t) => {
  const { socket, rpc } = fixture(t),
    a = assert.rejects(rpc.call("a")),
    b = assert.rejects(rpc.call("b"));
  socket.emit("error");
  await Promise.all([a, b]);
  assert(socket.closed);
  await assert.rejects(rpc.call("after"));
  assert.equal(socket.sent.length, 2);
  assert.equal((rpc as any).pending.size, 0);
});
test("synchronous send and serialization errors remove their timers and waiter entries", async (t) => {
  const { socket, rpc } = fixture(t);
  socket.send = () => {
    throw Error("write failed");
  };
  await assert.rejects(rpc.call("write"), /write failed/);
  const circular: any = {};
  circular.self = circular;
  await assert.rejects(rpc.call("write", circular));
  assert.equal((rpc as any).pending.size, 0);
});
for (const mode of ["ok", "error", "timeout", "bad-init"])
  test(`connection handshake ${mode} removes one-time listeners and closes failed sockets`, async (t) => {
    let instance: Socket;
    class ConnectingSocket extends Socket {
      static OPEN = 1;
      constructor(_endpoint: string) {
        super();
        instance = this;
        this.readyState = 0;
        queueMicrotask(() => {
          if (mode === "error") this.emit("error");
          else if (mode !== "timeout") {
            this.readyState = 1;
            this.emit("open");
          }
        });
      }
      override send(data: string) {
        super.send(data);
        const request = JSON.parse(data);
        if (request.id !== undefined)
          queueMicrotask(() =>
            this.emit(
              "message",
              mode === "bad-init"
                ? "null"
                : JSON.stringify({ id: request.id, result: {} }),
            ),
          );
      }
    }
    const original = globalThis.WebSocket;
    globalThis.WebSocket = ConnectingSocket as any;
    t.after(() => (globalThis.WebSocket = original));
    if (mode === "ok") {
      const rpc = await NativeRpc.connect("ws://synthetic", 30);
      assert.equal(instance!.listeners.get("open")?.length, 0);
      assert.equal(instance!.listeners.get("error")?.length, 1);
      assert.equal(instance!.listeners.get("close")?.length, 1);
      rpc.close();
    } else await assert.rejects(NativeRpc.connect("ws://synthetic", 30));
    assert(instance!.closed);
    assert.equal(instance!.listeners.get("open")?.length, 0);
  });
