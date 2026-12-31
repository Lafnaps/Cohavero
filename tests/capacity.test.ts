import {portableTestPath} from './portable-test-paths.ts';
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  Capacity,
  hasConfirmedCacheAuthError,
  normalizeWindows,
  evaluateWindows,
  nativeObservation,
  selectAccount,
  defaultPolicy,
  groupKey,
} from "../src/capacity.ts";
import { AccountResets } from "../src/account-resets.ts";
import { Store } from "../src/store.ts";
import { parseQuotas } from "../src/quota.ts";
import { quotaSummary } from "../ui/quota-presentation.ts";
const now = Date.now();
test('cloud admission defaults to unlimited, local admission stays explicit, positive limits exceed 32',()=>{
  const f=fixture();try {
    assert.equal(f.capacity.policy(f.p).maxBackground,0);
    assert.equal(f.capacity.policy({...f.p,id:'gpu',local:true}).maxBackground,1);
    assert.equal(f.capacity.setPolicy(f.p,{maxBackground:100}).maxBackground,100);
    assert.equal(f.capacity.policy(f.p).reservePercent,10);
    assert.throws(()=>f.capacity.setPolicy(f.p,{maxBackground:Number.MAX_SAFE_INTEGER+1}));
  }finally{f.store.close();}
});
const row = (used = 20, extra: any = {}) => ({
  Bucket: "codex",
  Window: "weekly",
  ScopeType: "none",
  UsedPercent: used,
  WindowDurationMinutes: 10080,
  ResetsAtUnixSeconds: (now + 3600000) / 1000,
  CollectedAtUnixSeconds: now / 1000,
  Active: false,
  ...extra,
});
const account = (id: string, used = 20, extra: any = {}) => ({
  id,
  engine: "codex",
  provider: "openai",
  hasLogin: true,
  local: false,
  model: "m",
  windows: normalizeWindows([row(used)]),
  policy: { ...defaultPolicy, maxBackground:1, group: id },
  ...extra,
});
const chat = (extra: any = {}) =>
  ({
    profile: "a",
    pool: ["a", "b"],
    model: "m",
    engine: "codex",
    ...extra,
  }) as any;
test("Active=false is valid; zero is measured, missing/stale/expired are unknown", () => {
  assert.equal(
    evaluateWindows(normalizeWindows([row(0)]), "codex", "m", now).remaining,
    100,
  );
  for (const patch of [
    { UsedPercent: null },
    { UsedPercent: -1 },
    { Stale: true },
    { CollectedAtUnixSeconds: (now - 700000) / 1000 },
    { ResetsAtUnixSeconds: (now - 1) / 1000 },
  ])
    assert.equal(
      evaluateWindows(normalizeWindows([row(0, patch)]), "codex", "m", now)
        .known,
      false,
    );
  const labels = 'profile="a",bucket="codex"';
  const raw = [
    ["used_ratio", 0.3],
    ["data_timestamp_seconds", now / 1000],
    ["reset_timestamp_seconds", (now + 3600000) / 1000],
    ["active", 0],
  ]
    .map(([k, v]) => `ai_account_quota_${k}{${labels}} ${v}`)
    .join("\n");
  assert.equal(parseQuotas(raw, now).a.known, true);
});
test("all applicable windows constrain quota; other model buckets do not", () => {
  const windows = normalizeWindows([
    row(50),
    row(100, {
      Window: "5h",
      WindowDurationMinutes: 300,
      ResetsAtUnixSeconds: (now + 100000) / 1000,
    }),
    row(100, { Bucket: "other", ScopeType: "model", Scope: "other-model" }),
  ]);
  const q = evaluateWindows(windows, "codex", "m", now);
  assert.equal(q.remaining, 0);
  assert.equal(q.blockedUntil, now + 100000);
  assert.equal(q.nextReset, now + 100000);
  windows[0].used = 100;
  assert.equal(
    evaluateWindows(windows, "codex", "m", now).blockedUntil,
    now + 3600000,
  );
});
test("native partial bucket update preserves other buckets; mapped model is scoped", () => {
  const first = nativeObservation(
    {
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 30,
            windowDurationMins: 10080,
            resetsAt: (now + 3600000) / 1000,
          },
        },
        special: {
          limitId: "special",
          normalModelSlug: "m2",
          primary: { usedPercent: 100 },
        },
      },
    },
    undefined,
    now,
  );
  const next = nativeObservation(
    {
      rateLimits: {
        limitId: "codex",
        primary: {
          usedPercent: 10,
          windowDurationMins: 10080,
          resetsAt: (now + 3600000) / 1000,
        },
      },
    },
    first,
    now + 1,
  );
  assert.equal(next.windows.length, 2);
  assert.equal(
    evaluateWindows(next.windows, "codex", "m", now + 1).remaining,
    90,
  );
  assert.equal(
    evaluateWindows(next.windows, "codex", "m2", now + 1).remaining,
    0,
  );
});
test("sticky selection preserves model/provider and rejects disabled, unknown, incompatible", () => {
  const a = account("a", 50),
    b = account("b", 5);
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "a",
  );
  a.policy.enabled = false;
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "b",
  );
  b.provider = "other";
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    undefined,
  );
  b.provider = "openai";
  assert.equal(
    selectAccount(
      chat(),
      [a, b],
      { b: { modelUnavailable: "m" } },
      new Map(),
      true,
      now,
    ).profile,
    undefined,
  );
  assert.equal(
    selectAccount(
      chat(),
      [a, b],
      { b: { modelUnavailable: "another" } },
      new Map(),
      true,
      now,
    ).profile,
    "b",
  );
  b.windows = [];
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    undefined,
  );
});
test("fixed account, reserve and manual foreground are separate controls", () => {
  const a = account("a", 95),
    b = account("b", 0);
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "b",
  );
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), false, now).profile,
    "a",
  );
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
  assert.equal(
    selectAccount(
      chat({ quotaMode: "fixed" }),
      [a, b],
      {},
      new Map(),
      true,
      now,
    ).profile,
    undefined,
  );
});
test("aliases share newest observation, exhausted state and concurrency reservations", () => {
  const a = account("a", 20),
    b = account("b", 100);
  b.policy.group = "a";
  b.windows[0].observedAt = now - 1000;
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "a",
  );
  assert.equal(
    selectAccount(
      chat(),
      [a, b],
      { b: { blockedUntil: now + 10000 } },
      new Map(),
      true,
      now,
    ).profile,
    undefined,
  );
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map([[groupKey(a), 1]]), true, now)
      .profile,
    undefined,
  );
  b.policy.group = "b";
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map([[groupKey(a), 1]]), true, now)
      .profile,
    undefined,
  );
  b.windows[0].used = 0;
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map([[groupKey(a), 1]]), true, now)
      .profile,
    "b",
  );
});
test("local models share configured resources without provider/model fallback", () => {
  const a = account("a", 0, {
      local: true,
      provider: "local:glm",
      windows: [],
    }),
    b = account("b", 0, { local: true, provider: "local:qwen", windows: [] });
  b.policy.group = a.policy.group;
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "a",
  );
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map([[groupKey(b), 1]]), true, now)
      .profile,
    undefined,
  );
});
test("server denies ordinary use independently of percentages; all pools wait", () => {
  const a = account("a", 0, { ordinaryUsageAllowed: false }),
    b = account("b", 100);
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    undefined,
  );
});
test("account denial is shared by aliases until a newer explicit permission", () => {
  const a = account("a", 0, {
      ordinaryUsageAllowed: false,
      ordinaryUsageObservedAt: now,
    }),
    b = account("b", 0);
  b.policy.group = "a";
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    undefined,
  );
  Object.assign(b, {
    ordinaryUsageAllowed: true,
    ordinaryUsageObservedAt: now - 1,
  });
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    undefined,
  );
  b.ordinaryUsageObservedAt = now + 1;
  assert.equal(
    selectAccount(chat(), [a, b], {}, new Map(), true, now).profile,
    "a",
  );
  const partial = nativeObservation(
    { rateLimits: { limitId: "codex", primary: { usedPercent: 0 } } },
    { ordinaryUsageAllowed: false, ordinaryUsageObservedAt: now },
    now + 1000,
  );
  assert.equal(partial.ordinaryUsageObservedAt, now);
  assert.equal(partial.ordinaryUsageAllowed, false);
});
test("cached auth errors require explicit invalid auth at least as recent as native data", () => {
  const legacy = { AuthValid: false };
  for (const engine of ["codex", "gemini", "claude"]) {
    assert.equal(hasConfirmedCacheAuthError(engine, undefined, 2, 1), false);
    assert.equal(hasConfirmedCacheAuthError(engine, {}, 2, 1), false);
    assert.equal(hasConfirmedCacheAuthError(engine, { AuthValid: "false" }, 2, 1), false);
    assert.equal(hasConfirmedCacheAuthError(engine, { AuthValid: true }, 2, 1), false);
    assert.equal(hasConfirmedCacheAuthError(engine, legacy, NaN, 0), false);
    assert.equal(hasConfirmedCacheAuthError(engine, legacy, 2, NaN), false);
    assert.equal(hasConfirmedCacheAuthError(engine, legacy, 1, 2), false);
    assert.equal(hasConfirmedCacheAuthError(engine, legacy, 0, 0), true);
    assert.equal(hasConfirmedCacheAuthError(engine, legacy, 2, 1), true);
  }
});
test("only Claude confirms invalid auth during failed polls or active fallback", () => {
  for (const engine of ["codex", "gemini", "claude", "other"]) {
    const confirmed = (flags: Record<string, unknown>) =>
      hasConfirmedCacheAuthError(engine, { AuthValid: false, ...flags }, 2, 1);
    assert.equal(confirmed({ CollectorSuccess: false }), engine === "claude", engine);
    assert.equal(confirmed({ FallbackActive: true }), engine === "claude", engine);
    assert.equal(confirmed({ CollectorSuccess: true, FallbackActive: true }), engine === "claude", engine);
    assert.equal(confirmed({ CollectorSuccess: true, FallbackActive: false }), true, engine);
    assert.equal(confirmed({ CollectorSuccess: "false", FallbackActive: "true" }), true, engine);
    assert.equal(confirmed({ CollectorSuccess: 0, FallbackActive: 1 }), true, engine);
  }
});
function fixture(cache: Record<string, unknown> = {}) {
  const root = path.join(
    process.env.AW_TEST_ROOT ||
      portableTestPath('Cache/DemoProject/limits-fixture'),
    "unit-" + randomUUID(),
  );
  fs.mkdirSync(root, { recursive: true });
  const cfg: any = {
    testMode: true,
    runtime: root,
    userRoot: root,
    quotaStateFile: root + "/quotas.json",
  };
  fs.writeFileSync(
    cfg.quotaStateFile,
    JSON.stringify({
      Accounts: [
        {
          Provider: "codex",
          Profile: "a",
          AuthValid: true,
          LastSuccessTimestampSeconds: now / 1000,
          ResetCreditsAvailable: 3,
          Windows: [row(20)],
          ...cache,
        },
        { Provider: "codex", Profile: "local", AuthValid: false, Windows: [] },
      ],
    }),
  );
  const store = new Store(root + "/db.sqlite"),
    capacity = new Capacity(cfg, store);
  return {
    root,
    cfg,
    store,
    capacity,
    p: {
      id: "a",
      engine: "codex",
      provider: "openai",
      hasLogin: true,
      model: "m",
      path: root,
    } as any,
  };
}
const failedPoll = { AuthValid: false, CollectorSuccess: false, FallbackActive: false };
const fallback = { ...failedPoll, FallbackActive: true };
for (const [engine, scenario, flags, expected] of [
  ["codex", "failed poll with fallback", fallback, "available"],
  ["codex", "failed poll without fallback", failedPoll, "available"],
  ["codex", "confirmed logout", { ...failedPoll, CollectorSuccess: true }, "auth"],
  ["codex", "legacy logout", { AuthValid: false }, "auth"],
  ["claude", "confirmed auth failure with fallback", fallback, "auth"],
  ["claude", "confirmed auth failure without fallback", failedPoll, "auth"],
  ["claude", "transport or 429 fallback", { ...fallback, AuthValid: true }, "available"],
] as const) {
  test(`${engine} ${scenario} reports ${expected} for capacity, summary and selection`, () => {
    const f = fixture({
      Provider: engine,
      Windows: [row(20, { Bucket: engine })],
      ...flags,
    });
    try {
      const profile = { ...f.p, engine, provider: engine === "claude" ? "anthropic" : "openai" };
      const acc = f.capacity.account(profile, now);
      assert.equal(acc.authError, expected === "auth");
      assert.equal(acc.state, expected);
      assert.equal(quotaSummary(acc, profile.model, now).state, expected);
      const choice = selectAccount(chat({ engine }), [acc], {}, new Map<string, number>(), true, now);
      assert.equal(choice.profile, expected === "auth" ? undefined : profile.id);
      if (expected === "auth") assert.match(choice.reason, /login required/);
    } finally {
      f.store.close();
      fs.rmSync(f.root, { recursive: true, force: true });
    }
  });
}
test("runtime auth errors override valid cached login only for remote profiles", () => {
  const f = fixture();
  try {
    f.store.setProfileState(f.p.id, { authError: true });
    f.store.setProfileState("local", { authError: true });
    const remote = f.capacity.account(f.p, now);
    assert.equal(remote.authError, true);
    assert.equal(remote.state, "auth");
    const local = f.capacity.account({ ...f.p, id: "local", local: true }, now);
    assert.equal(local.authError, false);
    assert.equal(local.state, "local");
  } finally {
    f.store.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
test("normalized cache and policy survive reopen; local missing auth is not error", () => {
  const f = fixture();
  try {
    assert.equal(f.capacity.account(f.p).remaining, 80);
    assert.equal(
      f.capacity.account({ ...f.p, id: "local", local: true }).state,
      "local",
    );
    f.capacity.setPolicy(f.p, { group: "shared", reservePercent: 15 });
    f.store.db.close();
    const db = new Store(f.root + "/db.sqlite");
    try {
      const restored = new Capacity(f.cfg, db);
      assert.equal(restored.policy(f.p).reservePercent, 15);
      assert.equal(restored.policy(f.p).group, "shared");
    } finally {
      db.db.close();
    }
  } finally {
    if (f.store.db.isOpen) f.store.db.close();
  }
});
const rate = (count = 3) => ({
  rateLimits: {
    limitId: "codex",
    primary: {
      usedPercent: 99,
      windowDurationMins: 10080,
      resetsAt: (now + 3600000) / 1000,
    },
  },
  rateLimitResetCredits: { availableCount: count, credits: null },
});
test("reset lost ACK reuses same durable ID after manager restart and credits=0", async () => {
  const f = fixture();
  const id = randomUUID();
  let lost = true,
    count = 3;
  const calls: any[] = [];
  const connect = async () => ({
    close() {},
    async call(method: string, args: any) {
      if (method === "account/read")
        return {
          account: {
            type: "chatgpt",
            email: "fixture@example.invalid",
            planType: "pro",
          },
        };
      if (method === "account/rateLimits/read") return rate(count);
      calls.push(args);
      count = 0;
      if (lost) {
        lost = false;
        throw Error("Lost ACK");
      }
      return { outcome: "alreadyRedeemed" };
    },
  });
  const resets = new AccountResets(f.cfg, f.store, f.capacity, connect as any);
  assert.equal((await resets.consume(f.p, id, "openai/a")).status, "uncertain");
  await assert.rejects(
    () => resets.consume(f.p, randomUUID(), "openai/a"),
    /Verify the result of the previous reset/,
  );
  assert.equal(calls.length, 1);
  f.store.db.close();
  const db = new Store(f.root + "/db.sqlite");
  try {
    const cap = new Capacity(f.cfg, db),
      restored = new AccountResets(f.cfg, db, cap, connect as any);
    assert.equal(
      (await restored.consume(f.p, id, "openai/a")).status,
      "completed",
    );
    assert.deepEqual(calls, [{ idempotencyKey: id }, { idempotencyKey: id }]);
    await restored.consume(f.p, id, "openai/a");
    assert.equal(calls.length, 2);
    assert.equal(
      JSON.stringify(restored.list()).includes("fingerprint"),
      false,
    );
    assert.equal(
      JSON.stringify(restored.list()).includes("fixture@example"),
      false,
    );
  } finally {
    db.db.close();
  }
});
test("reset rejects identity change, profile collision, stale group and unavailable credit without mutation", async () => {
  const f = fixture();
  let who = "first",
    count = 0,
    mutations = 0;
  const connect = async () => ({
    close() {},
    async call(m: string) {
      if (m === "account/read")
        return { account: { type: "chatgpt", email: who } };
      if (m === "account/rateLimits/read") return rate(count);
      mutations++;
      throw Error("lost");
    },
  });
  try {
    const r = new AccountResets(f.cfg, f.store, f.capacity, connect as any);
    await assert.rejects(() => r.consume(f.p, randomUUID(), "wrong"));
    await assert.rejects(
      () => r.consume(f.p, randomUUID(), "openai/a"),
      /No rate limit reset credit available/,
    );
    assert.equal(mutations, 0);
    count = 3;
    const id = randomUUID();
    await r.consume(f.p, id, "openai/a");
    who = "second";
    const receipt = await r.consume(f.p, id, "openai/a");
    assert.equal(receipt.status, "uncertain");
    assert.match(receipt.error, /Account in profile changed/);
    assert.equal(mutations, 1);
    await assert.rejects(
      () => r.consume({ ...f.p, id: "b" }, id, "openai/b"),
      /ID belongs to a different account/,
    );
  } finally {
    f.store.db.close();
  }
});
test("reset chooses expiring detail without inferring count and preserves outcome if refresh fails", async () => {
  const f = fixture();
  let reads = 0,
    args: any;
  const connect = async () => ({
    close() {},
    async call(m: string, p: any) {
      if (m === "account/read") return { account: { type: "chatgpt" } };
      if (m === "account/rateLimits/read") {
        if (++reads > 1) throw Error("offline");
        return {
          ...rate(),
          rateLimitResetCredits: {
            availableCount: 3,
            credits: [
              {
                id: "opaque",
                status: "available",
                expiresAt: (now + 3600000) / 1000,
              },
            ],
          },
        };
      }
      args = p;
      return { outcome: "reset" };
    },
  });
  try {
    const r = new AccountResets(f.cfg, f.store, f.capacity, connect as any),
      id = randomUUID();
    const v = await r.consume(f.p, id, "openai/a");
    assert.equal(v.status, "completed");
    assert.equal(v.refreshPending, true);
    assert.equal(args.creditId, "opaque");
    assert.equal(f.capacity.account(f.p).remaining, 1);
    assert.equal(f.capacity.account(f.p).resets.count, 3);
  } finally {
    f.store.db.close();
  }
});
