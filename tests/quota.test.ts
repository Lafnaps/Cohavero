import test from "node:test";
import assert from "node:assert/strict";
import { chooseProfile, parseQuotas } from "../src/quota.ts";
import {
  classifyFailure,
  hasUnfinishedTools,
  findMessageTurn,
} from "../src/native-history.ts";
test("all exhausted profiles wait until earliest usable account reset", () => {
  const now = 10000;
  assert.deepEqual(
    chooseProfile(
      ["a", "b"],
      { a: { blockedUntil: 40000 }, b: { blockedUntil: 20000 } },
      {},
      now,
    ),
    { retryAt: 20000 },
  );
  assert.equal(
    chooseProfile(
      ["a", "b"],
      { a: { authError: true }, b: { blockedUntil: 20000 } },
      {},
      now,
    ).retryAt,
    20000,
  );
  assert.equal(
    chooseProfile(["a"], { a: { authError: true } }, {}, now).unavailable,
    true,
  );
});
test("profile choice preserves owner pool and prefers earlier expiring window", () => {
  const quota = (profile: string, nextWindow: number) => ({
    profile,
    nextWindow,
    blockedUntil: 0,
    known: true,
    used: 0.5,
  });
  const result = chooseProfile(
    ["a", "b"],
    {},
    {
      a: quota("a", 50000),
      b: quota("b", 30000),
      outsider: quota("outsider", 1),
    },
    10000,
  );
  assert.equal(result.profile, "b");
});
test("quota parser ignores stale and expired windows", () => {
  const row = (metric: string, value: number) =>
    `ai_account_quota_${metric}{profile="a",bucket="weekly"} ${value}`;
  const now = 1000000;
  const common = [
    row("used_ratio", 1),
    row("reset_timestamp_seconds", 1100),
    row("data_timestamp_seconds", 990),
  ].join("\n");
  assert.equal(parseQuotas(common, now).a.blockedUntil, 1100000);
  assert.equal(
    parseQuotas(common + "\n" + row("stale", 1), now).a.blockedUntil,
    0,
  );
  assert.equal(parseQuotas(common, 1200000).a.blockedUntil, 0);
});
test("authentication failures are not quota errors and policy refusals are never retried", () => {
  assert.equal(
    classifyFailure({ codexErrorInfo: "usageLimitExceeded" }),
    "quota",
  );
  assert.equal(
    classifyFailure({
      codexErrorInfo: "unauthorized",
      message: "quota request failed",
    }),
    "auth",
  );
  assert.equal(
    classifyFailure({
      codexErrorInfo: "cyberPolicy",
      message: "blocked by policy",
    }),
    "other",
  );
  assert.equal(classifyFailure({ message: "ECONNRESET" }), "transient");
});
test("native reconciliation matches exact user ID and detects unfinished tools", () => {
  const thread = {
    turns: [
      {
        id: "t1",
        status: "completed",
        items: [
          { type: "userMessage", clientId: "u1", content: [] },
          { type: "commandExecution", status: "completed" },
        ],
      },
      {
        id: "t2",
        items: [
          {
            type: "userMessage",
            content: [
              { type: "text", text: "[AgentWorkspace message_id=u2]\nHello" },
            ],
          },
          { type: "commandExecution", status: "inProgress" },
        ],
      },
    ],
  };
  assert.equal(findMessageTurn(thread, "u1").id, "t1");
  assert.equal(findMessageTurn(thread, "u2").id, "t2");
  assert.equal(findMessageTurn(thread, "u"), null);
  assert.equal(hasUnfinishedTools(thread), true);
});
