import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { CodexAgent } from "../src/codex.ts";
assert(process.env.AW_TEST_ROOT);
const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, "stdio-rpc-")),
  mode = process.argv[2];
for (const name of ["profile", "cache", "runtime", "projects"])
  fs.mkdirSync(path.join(root, name));
fs.copyFileSync(
  new URL("./mock-stdio-rpc.cjs", import.meta.url),
  path.join(root, "app-server"),
);
fs.writeFileSync(path.join(root, "scenario.json"), JSON.stringify({ mode }));
const sid = "12345678-1234-4234-8234-123456789abc";
if (mode === "large-resume") {
  fs.mkdirSync(path.join(root, "profile", "sessions"));
  fs.writeFileSync(
    path.join(root, "profile", "sessions", "rollout-"+sid+".jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: sid } }) + "\n",
  );
}
const agent = new CodexAgent({
  testMode: true,
  codex: process.execPath,
  node: process.execPath,
  cache: path.join(root, "cache"),
  codexRpcTimeoutMs: 5000,
  runtime: path.join(root, "runtime"),
  managerPort: 1,
} as any);
const exits: string[] = [];
let rejected = false,
  error = "";
try {
  await agent.start(
    {
      id: "fixture",
      cwd: root,
      engine: "codex",
      profile: ".codex-mock",
      nativeId: mode === "large-resume" ? sid : null,
      model: "",
      bootstrap: "",
      task: "",
      autoContinue: false,
    } as any,
    {
      id: ".codex-mock",
      path: path.join(root, "profile"),
      engine: "codex",
    } as any,
    {
      event() {
        if (mode === "callback") throw Error("synthetic callback error");
      },
      request() {
        throw Error("Unexpected native request");
      },
      exit(e: string) {
        exits.push(e);
      },
    },
  );
  if (mode === "write-error") {
    const wait = agent.call("fixture/hold");
    agent.child!.stdin.destroy(Error("synthetic broken pipe"));
    await wait;
  }
} catch (e) {
  rejected = true;
  error = String(e);
} finally {
  await agent.close();
}
assert.equal(rejected, mode !== "large-resume");
assert.equal(agent.pending.size, 0);
assert.equal(exits.length, ["bad-thread", "large-resume"].includes(mode) ? 0 : 1);
assert(agent.closed);
console.log(
  JSON.stringify({
    mode,
    rejected,
    error,
    exits: exits.length,
    pending: agent.pending.size,
    cloudCalls: 0,
  }),
);
