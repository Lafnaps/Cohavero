import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodexAgent } from "../src/codex.ts";
test("resuming a long Codex session only loads its identity receipt", async () => {
  const result = await promisify(execFile)(process.execPath,
    ["--import", "tsx", "tests/codex-protocol-fixture.ts", "large-resume"],
    { windowsHide: true, timeout: 30000 });
  const proof = JSON.parse(result.stdout);
  assert.equal(proof.rejected, false);
  assert.equal(proof.exits, 0);
  assert.equal(proof.pending, 0);
  assert.equal(proof.cloudCalls, 0);
});
for (const mode of [
  "null",
  "bad-notification",
  "callback",
  "write-error",
  "bad-thread",
])
  test(`stdio RPC ${mode} cannot crash its host or leave pending work`, async () => {
    const result = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "tests/codex-protocol-fixture.ts", mode],
      { windowsHide: true, timeout: 30000 },
    );
    const proof = JSON.parse(result.stdout);
    assert(proof.rejected);
    assert.equal(proof.pending, 0);
    assert.equal(proof.exits, mode === "bad-thread" ? 0 : 1);
    assert.equal(proof.cloudCalls, 0);
  });
test("invalid send acknowledgements never become a native turn ID or consume the bootstrap", async () => {
  for (const result of [null, {}, { turn: { id: 7 } }, { turn: { id: "" } }]) {
    const a = new CodexAgent({} as any);
    a.conversation = {
      nativeId: "thread",
      model: "",
      runFile: "fixture",
      bootstrap: "fixture",
    } as any;
    a.call = async () => result;
    await assert.rejects(a.send({ id: "message", text: "fixture" } as any, []));
    assert.equal(a.turnId, "");
    assert.equal(a.bootstrapSent, false);
  }
});
test("a steer acknowledgement must refer to the requested turn", async () => {
  for (const result of [null, {}, { turnId: 7 }, { turnId: "different" }]) {
    const a = new CodexAgent({} as any);
    a.conversation = { nativeId: "thread" } as any;
    a.turnId = "current";
    a.call = async () => result;
    await assert.rejects(
      a.steer({ id: "message", text: "fixture" } as any, [], "current"),
    );
    assert.equal(a.turnId, "current");
  }
});
test("Codex call does not retain pending state when serialization or synchronous pipe writing fails", async () => {
  const a = new CodexAgent({ codexRpcTimeoutMs: 20 } as any);
  a.child = {
    stdin: {
      write() {
        throw Error("broken write");
      },
    },
  } as any;
  await assert.rejects(a.call("fixture"), /broken write/);
  assert.equal(a.pending.size, 0);
  const circular: any = {};
  circular.self = circular;
  await assert.rejects(a.call("fixture", circular));
  assert.equal(a.pending.size, 0);
});
