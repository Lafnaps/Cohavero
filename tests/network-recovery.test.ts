import test from "node:test";
import assert from "node:assert/strict";
import { NetworkRecovery } from "../src/network-recovery.ts";
import { classifyFailure, isTransportFailure } from "../src/native-history.ts";

const disconnected = {
  message: "Reconnecting... 2/5",
  codexErrorInfo: {
    responseStreamDisconnected: { httpStatusCode: null },
  },
  additionalDetails:
    "stream disconnected before completion: idle timeout waiting for websocket",
};

function fixture() {
  let now = 0;
  const watch = new NetworkRecovery(() => now);
  const event = (method: string, p: any = {}) =>
    watch.observe("chat", "root", method, {
      threadId: "root",
      turnId: "turn",
      ...p,
    });
  event("turn/started", { turn: { id: "turn" } });
  return {
    watch,
    event,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test("actual websocket incident and structured terminal failures are transient; auth/quota are not", () => {
  assert.equal(classifyFailure(disconnected), "transient");
  for (const code of [
    "responseStreamConnectionFailed",
    "responseTooManyFailedAttempts",
    "ResponseStreamDisconnected",
  ])
    assert.equal(
      classifyFailure({ codexErrorInfo: { [code]: { httpStatusCode: null } } }),
      "transient",
    );
  for (const status of [401, 403, 429])
    assert.equal(
      isTransportFailure({
        ...disconnected,
        codexErrorInfo: {
          responseStreamDisconnected: { httpStatusCode: status },
        },
      }),
      false,
    );
  assert.equal(
    classifyFailure({ codexErrorInfo: "usageLimitExceeded" }),
    "quota",
  );
  assert.equal(classifyFailure({ codexErrorInfo: "unauthorized" }), "auth");
  assert.equal(
    isTransportFailure({
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } },
    }),
    false,
  );
});

test("passive network observer reports root transport disconnect/restore and ignores quiet turns, child errors, and quota/log events", () => {
  const f = fixture();
  f.advance(10_000);
  assert.equal(f.event("error", { threadId: "child", error: disconnected }), "");
  assert.equal(f.event("error", { error: { codexErrorInfo: "usageLimitExceeded" } }), "");
  assert.equal(f.event("process/log", { text: "network error" }), "");

  // Root transport failure transitions once to disconnected; duplicate errors do not spam
  assert.equal(f.event("error", { error: disconnected }), "disconnected");
  assert.equal(f.event("error", { error: disconnected }), "");
  // Child output or rate limits cannot falsely clear root disconnect
  assert.equal(f.event("item/agentMessage/delta", { threadId: "child", delta: "working" }), "");
  assert.equal(f.event("account/rateLimits/updated", {}), "");
  // Meaningful root model output restores connection visibility
  assert.equal(f.event("item/reasoning/summaryTextDelta", { delta: "progress" }), "restored");
  assert.equal(f.event("item/agentMessage/delta", { delta: "more" }), "");

  // turn/completed and forget cleanly clear tracking
  assert.equal(f.event("turn/completed", { turn: { id: "turn", status: "completed" } }), "");
  assert.equal(f.event("error", { error: disconnected }), "");
});
