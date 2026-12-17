import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { Store } from "../src/store.ts";
import {
  Capacity,
  normalizeWindows,
  nativeObservation,
  selectAccount,
  defaultPolicy,
} from "../src/capacity.ts";
import { parseQuotas } from "../src/quota.ts";
import { Dispatcher } from "../src/dispatcher.ts";
import { AccountResets } from "../src/account-resets.ts";

const now = Date.now();
const row = (used = 20, patch: any = {}) => ({
  Bucket: "codex",
  Window: "weekly",
  ScopeType: "none",
  UsedPercent: used,
  WindowDurationMinutes: 10080,
  ResetsAtUnixSeconds: (now + 3600000) / 1000,
  CollectedAtUnixSeconds: now / 1000,
  ...patch,
});
const profile = (id = "a") =>
  ({
    id,
    engine: "codex",
    provider: "openai",
    hasLogin: true,
    model: "m",
  }) as any;
const account = (id: string, used = 20) => ({
  ...profile(id),
  windows: normalizeWindows([row(used)]),
  policy: { ...defaultPolicy, group: id },
});
const chat = (extra: any = {}) =>
  ({
    profile: "a",
    pool: ["a", "b"],
    model: "m",
    engine: "codex",
    ...extra,
  }) as any;
function fixture(t: any) {
  assert(process.env.AW_TEST_ROOT);
  const root = fs.mkdtempSync(
    path.join(process.env.AW_TEST_ROOT, "audit-capacity-"),
  );
  const cfg: any = {
    testMode: true,
    quotaStateFile: path.join(root, "quota.json"),
    projects: path.join(root, "projects"),
  };
  const store = new Store(path.join(root, "store.sqlite"));
  t.after(() => store.close());
  return { root, cfg, store };
}
test("capacity rejects a malformed external snapshot while retaining the previous valid observation", (t) => {
  const f = fixture(t),
    good = {
      Accounts: [
        {
          Profile: "a",
          Provider: "codex",
          Windows: [row()],
          LastSuccessTimestampSeconds: now / 1000,
        },
      ],
    };
  fs.writeFileSync(f.cfg.quotaStateFile, JSON.stringify(good));
  const cap = new Capacity(f.cfg, f.store);
  for (const bad of [
    { Accounts: [null] },
    { Accounts: [{ ...good.Accounts[0], Windows: [null] }] },
    { Accounts: [{ ...good.Accounts[0], ResetCredits: { bad: true } }] },
  ]) {
    fs.writeFileSync(f.cfg.quotaStateFile, JSON.stringify(bad));
    cap.refresh();
    assert(
      cap.error,
      "invalid source must report an error before replacing the cache",
    );
    assert.equal(cap.account(profile(), now).remaining, 80);
  }
});
test("malformed native observations do not replace known quota or permission", (t) => {
  const f = fixture(t),
    cap = new Capacity({ ...f.cfg, quotaStateFile: "" }, f.store);
  cap.observe("a", {
    ordinaryUsageAllowed: false,
    rateLimits: { primary: { usedPercent: 80 } },
  });
  const before = f.store.profileState("a");
  for (const bad of [
    null,
    [],
    { rateLimitsByLimitId: [] },
    { rateLimits: { primary: 3 } },
    { rateLimitResetCredits: { credits: [null] } },
  ]) {
    assert.throws(() => cap.observe("a", bad));
    assert.deepEqual(f.store.profileState("a"), before);
  }
});
test("a permission-only native update retains the last measured windows", () => {
  const first = nativeObservation(
    { rateLimits: { primary: { usedPercent: 75 } } },
    {},
    now,
  );
  const next = nativeObservation(
    { ordinaryUsageAllowed: true },
    first,
    now + 10,
  );
  assert.deepEqual(next.windows, first.windows);
  assert.equal(next.ordinaryUsageAllowed, true);
});
test("account reset rechecks owner group and shutdown after asynchronous account reads", async (t) => {
  for (const change of ["group", "shutdown"]) {
    const f = fixture(t),
      cap = new Capacity({ ...f.cfg, quotaStateFile: "" }, f.store);
    let calls = 0;
    const resets = new AccountResets(
      f.cfg,
      f.store,
      cap,
      async () =>
        ({
          close() {},
          async call(method: string) {
            if (method === "account/read")
              return {
                account: {
                  type: "chatgpt",
                  email: "synthetic@example.invalid",
                },
              };
            if (method === "account/rateLimits/read") {
              if (change === "group")
                cap.setPolicy(profile(), { group: "new-owner-group" });
              else resets.accepting = false;
              return { rateLimitResetCredits: { availableCount: 1 } };
            }
            calls++;
            return { outcome: "reset" };
          },
        }) as any,
    );
    await assert.rejects(resets.consume(profile(), randomUUID(), "openai/a"));
    assert.equal(calls, 0);
    assert.equal(resets.list().length, 0);
    assert.equal(resets.busy.size, 0);
  }
});
test("shared account status uses the same merged quota and permission as admission", (t) => {
  const f = fixture(t),
    cap = new Capacity({ ...f.cfg, quotaStateFile: "" }, f.store);
  cap.setPolicy(profile("b"), { group: "a" });
  cap.observe("b", {
    rateLimits: {
      primary: { usedPercent: 100, resetsAt: (now + 3600000) / 1000 },
    },
  });
  let a = cap.snapshot([profile("a"), profile("b")], [], [], null).accounts[0];
  assert.equal(a.remaining, 0);
  assert.equal(a.state, "exhausted");
  assert.equal(a.fresh, true);
  cap.observe("b", { ordinaryUsageAllowed: false });
  a = cap.snapshot([profile("a"), profile("b")], [], [], null).accounts[0];
  assert.equal(a.state, "restricted");
  assert.equal(a.ordinaryUsageAllowed, false);
});
test("equally timed alias observations cannot erase exhaustion through profile order", () => {
  const a = account("a", 100),
    b = account("b", 0);
  b.policy.group = "a";
  for (const accounts of [
    [a, b],
    [b, a],
  ])
    assert.equal(
      selectAccount(chat(), accounts, {}, new Map(), true, now).profile,
      undefined,
    );
});
test("unknown, reserve, reset, disabled pool and manual admission retain explicit boundaries", () => {
  const a = account("a", 90),
    b = account("b", 0);
  a.windows = [];
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "b",
  );
  assert.equal(
    selectAccount(
      chat({ quotaMode: "fixed" }),
      [a, b],
      {},
      new Map(),
      false,
      now,
    ).profile,
    undefined,
  );
  a.windows = normalizeWindows([row(90)]);
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "b",
  );
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), false, now).profile,
    "a",
  );
  b.policy.enabled = false;
  const wait = selectAccount(chat(), [a, b], {}, new Map(), true, now);
  assert.equal(wait.profile, undefined);
  assert.equal(wait.retryAt, now + 3600000);
  assert.equal(
    selectAccount(
      chat({ quotaReserve: false }),
      [a, b],
      {},
      new Map(),
      true,
      now,
    ).profile,
    "a",
  );
});
test("legacy quota parser ignores future, expired and out of range measurements", () => {
  for (const patch of [
    { data_timestamp_seconds: (now + 120000) / 1000 },
    { reset_timestamp_seconds: (now - 1) / 1000 },
    { used_ratio: 1.5 },
    { used_ratio: -1 },
  ]) {
    const values = {
      used_ratio: 1,
      data_timestamp_seconds: now / 1000,
      reset_timestamp_seconds: (now + 3600000) / 1000,
      ...patch,
    };
    const text = Object.entries(values)
      .map(([k, v]) => `ai_account_quota_${k}{profile="a",bucket="codex"} ${v}`)
      .join("\n");
    const q = parseQuotas(text, now).a;
    assert.equal(q.known, false);
    assert.equal(q.blockedUntil, 0);
  }
});
test("test-mode account selection never reads the host quota exporter", () => {
  const source = fs.readFileSync(
    new URL("../src/manager-dispatch-loop.ts", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("function accountChoice("),
    end = source.indexOf("function workspaceMode(", start);
  let quotaReads = 0;
  const choose = vm.runInNewContext(
    stripTypeScriptTypes(source.slice(start, end)) + "; accountChoice",
    {
      cfg: { testMode: true },
      store: { profileState: () => ({}) },
      chooseProfile: () => ({ profile: "a" }),
      quotaCache: (file?: string) => {
        if (file !== "") quotaReads++;
        return {};
      },
    },
  );
  assert.equal(choose(chat(), true).profile, "a");
  assert.equal(quotaReads, 0);
});
function dispatcher(t: any) {
  const f = fixture(t),
    projectId = randomUUID(),
    spec = { project: projectId, entity: "Worker" } as any;
  const projectDir = path.join(f.cfg.projects, "Fixture"),
    run = path.join(projectDir, "RUN"),
    runtime = path.join(f.root, "mail");
  fs.mkdirSync(path.join(projectDir, ".cohavero"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".cohavero", "project.json"),
    JSON.stringify({ schemaVersion: 1, projectId, name: "Fixture", description: "", revision: 1 }),
  );
  fs.mkdirSync(run, { recursive: true });
  fs.mkdirSync(path.join(runtime, "messages"), { recursive: true });
  fs.writeFileSync(
    path.join(run, "mailbox.json"),
    JSON.stringify({
      enabled: true,
      host: process.env.COMPUTERNAME,
      project: "Fixture",
      runtime,
      entities: ["Sender", "Worker"],
    }),
  );
  const hooks: any = {
    specs: () => [spec],
    changed() {},
  };
  const d = new Dispatcher(f.cfg, f.store, hooks),
    id = randomUUID();
  fs.writeFileSync(
    path.join(runtime, "messages", id + ".json"),
    JSON.stringify({
      id,
      from: "Sender",
      to: "Worker",
      kind: "task",
      created: (Date.now() + 1) / 1000,
    }),
  );
  return { ...f, d, spec, hooks, id, projectId };
}
