import test from "node:test";
import assert from "node:assert/strict";
import { NativeRpc, NativeRpcError } from "./helpers/native-rpc.ts";
import { rpcServer } from "./rpc-websocket-fixture.ts";

test("real loopback valid native rejection is distinct from a malformed response", async (t) => {
  const peer = await rpcServer((request, send) => {
    if (request.id !== undefined)
      send(
        JSON.stringify(
          request.method === "initialize"
            ? { id: request.id, result: {} }
            : {
                id: request.id,
                error: { code: -32602, message: "fixture rejection" },
              },
        ),
      );
  });
  t.after(() => peer.close());
  const rpc = await NativeRpc.connect(peer.url, 2000);
  t.after(() => rpc.close());
  await assert.rejects(
    rpc.call("fixture/write"),
    (e) => e instanceof NativeRpcError && e.message === "fixture rejection",
  );
});
