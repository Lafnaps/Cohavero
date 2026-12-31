import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import type { Store } from "./store.ts";
import type { Profile, Conversation } from "./types.ts";
export const FRESH_MS = 10 * 60 * 1000;
export interface QuotaWindow {
  key: string;
  bucket: string;
  window: string;
  scopeType: string;
  scope: string;
  used: number | null;
  duration: number | null;
  resetAt: number | null;
  observedAt: number;
  source: string;
  stale: boolean;
}
export interface AccountPolicy {
  enabled: boolean;
  reservePercent: number;
  warnPercent: number;
  criticalPercent: number;
  group: string;
  maxBackground: number;
}
export const defaultPolicy: AccountPolicy = {
  enabled: true,
  reservePercent: 10,
  warnPercent: 20,
  criticalPercent: 5,
  group: "",
  maxBackground: 0,
};
export const groupKey = (a: any) =>
  (a.local ? "local" : a.provider) + "/" + a.policy.group;
const finite = (v: any) => typeof v === "number" && Number.isFinite(v);
const record = (v: any) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const short = (v: any, n = 180) => (typeof v === "string" ? v.slice(0, n) : "");
export function normalizeWindows(
  rows: any[],
  source = "monitoring",
): QuotaWindow[] {
  if (rows == null) return [];
  if (!Array.isArray(rows) || rows.some((w) => !record(w)))
    throw Error("Invalid quota windows");
  return rows.slice(0, 100).map((w) => {
    const bucket = short(w.Bucket),
      window = short(w.Window),
      scopeType = short(w.ScopeType) || "none",
      scope = short(w.Scope);
    return {
      key: JSON.stringify([bucket, window, scopeType, scope]),
      bucket,
      window,
      scopeType,
      scope,
      used:
        finite(w.UsedPercent) && w.UsedPercent >= 0 && w.UsedPercent <= 100
          ? w.UsedPercent
          : null,
      duration:
        finite(w.WindowDurationMinutes) && w.WindowDurationMinutes > 0
          ? w.WindowDurationMinutes
          : null,
      resetAt:
        finite(w.ResetsAtUnixSeconds) && w.ResetsAtUnixSeconds > 0
          ? w.ResetsAtUnixSeconds * 1000
          : null,
      observedAt: finite(w.CollectedAtUnixSeconds)
        ? w.CollectedAtUnixSeconds * 1000
        : 0,
      source: short(w.Source) || source,
      stale: w.Stale === true,
    };
  });
}
export function windowFresh(w: QuotaWindow, now = Date.now()) {
  return (
    !w.stale &&
    w.used !== null &&
    w.observedAt > 0 &&
    w.observedAt <= now + 60000 &&
    now - w.observedAt < FRESH_MS &&
    (!w.resetAt || w.resetAt > now)
  );
}
export function geminiBucketForModel(model = ""): "gemini" | "gemini_3p" {
  return /^(?:claude|gpt-oss)[-_]/i.test((model || "").trim())
    ? "gemini_3p"
    : "gemini";
}
export function relevantWindows(
  windows: QuotaWindow[],
  provider: string,
  model: string,
) {
  const geminiBucket =
    provider === "gemini" ? geminiBucketForModel(model) : null;
  return windows.filter((w) =>
    w.scopeType === "model"
      ? w.scope === model
      : w.scopeType === "none" &&
        (provider === "codex"
          ? w.bucket === "codex"
          : provider === "gemini"
            ? w.bucket === geminiBucket || !w.bucket
            : true),
  );
}
export function evaluateWindows(
  windows: QuotaWindow[],
  provider: string,
  model = "",
  now = Date.now(),
) {
  const relevant = relevantWindows(windows, provider, model);
  const known =
    relevant.length > 0 && relevant.every((w) => windowFresh(w, now));
  const fresh = relevant.filter((w) => windowFresh(w, now));
  const blocked = fresh.filter((w) => w.used === 100);
  const blockedUntil = blocked.length
    ? Math.max(...blocked.map((w) => w.resetAt || now + 60000))
    : 0;
  return {
    known,
    remaining: known ? Math.min(...relevant.map((w) => 100 - w.used!)) : null,
    blockedUntil,
    nextReset:
      fresh
        .map((w) => w.resetAt)
        .filter((n): n is number => !!n)
        .sort((a, b) => a - b)[0] || null,
  };
}
export function nativeObservation(
  value: any,
  prior: any = {},
  now = Date.now(),
) {
  if (
    !record(value) ||
    (value.rateLimitsByLimitId != null &&
      (!record(value.rateLimitsByLimitId) ||
        Object.values(value.rateLimitsByLimitId).some((b) => !record(b)))) ||
    (value.rateLimits != null && !record(value.rateLimits))
  )
    throw Error("Invalid quota payload");
  const full =
    value.rateLimitsByLimitId && typeof value.rateLimitsByLimitId === "object";
  const buckets = full
    ? Object.values(value.rateLimitsByLimitId)
    : [value.rateLimits || value];
  let windows: QuotaWindow[] = full ? [] : prior.windows || [];
  for (const b of buckets as any[]) {
    if (!b || typeof b !== "object") continue;
    if (
      b === value &&
      !["primary", "secondary"].some((k) => Object.hasOwn(b, k))
    )
      continue;
    if (["primary", "secondary"].some((k) => b[k] != null && !record(b[k])))
      throw Error("Invalid quota window");
    const bucket = short(b.limitId) || "codex";
    const rows = ["primary", "secondary"]
      .filter((k) => b[k])
      .map((k) => ({
        Bucket: bucket,
        Window: k,
        ScopeType: bucket !== "codex" && b.normalModelSlug ? "model" : "none",
        Scope: bucket !== "codex" ? b.normalModelSlug || "" : "",
        UsedPercent: b[k].usedPercent,
        WindowDurationMinutes: b[k].windowDurationMins,
        ResetsAtUnixSeconds: b[k].resetsAt,
        CollectedAtUnixSeconds: now / 1000,
        Source: "native",
      }));
    windows = [
      ...windows.filter((w: QuotaWindow) => w.bucket !== bucket),
      ...normalizeWindows(rows, "native"),
    ];
  }
  const reset = value.rateLimitResetCredits;
  if (
    reset != null &&
    (!record(reset) ||
      (reset.credits != null &&
        (!Array.isArray(reset.credits) ||
          reset.credits.some((c: any) => !record(c)))))
  )
    throw Error("Invalid quota reset payload");
  return {
    windows,
    observedAt: now,
    ordinaryUsageAllowed:
      typeof value.ordinaryUsageAllowed === "boolean"
        ? value.ordinaryUsageAllowed
        : (prior.ordinaryUsageAllowed ?? null),
    ordinaryUsageObservedAt:
      typeof value.ordinaryUsageAllowed === "boolean"
        ? now
        : prior.ordinaryUsageObservedAt || 0,
    ...(reset
      ? {
          resets: {
            count: finite(reset.availableCount) ? reset.availableCount : null,
            observedAt: now,
            credits: Array.isArray(reset.credits)
              ? reset.credits.slice(0, 100).map((c: any) => ({
                  id: short(c.id, 256),
                  expiresAt: finite(c.expiresAt) ? c.expiresAt * 1000 : null,
                  status: short(c.status),
                  title: short(c.title),
                }))
              : [],
          },
        }
      : prior.resets
        ? { resets: prior.resets }
        : {}),
  };
}
export function mergeWindows(base: QuotaWindow[], extra: QuotaWindow[]) {
  // Duration makes primary/seven_day naming differences the same physical window.
  const key = (w: QuotaWindow) =>
    JSON.stringify([w.bucket, w.duration || w.window, w.scopeType, w.scope]);
  const out = new Map<string, QuotaWindow>();
  for (const w of [...base, ...extra]) {
    const old = out.get(key(w));
    // Equal timestamps carry no ordering information. Do not let enumeration
    // order replace exhaustion (or an unknown observation) with free capacity.
    if (
      !old ||
      old.observedAt < w.observedAt ||
      (old.observedAt === w.observedAt &&
        (Number(w.stale) > Number(old.stale) ||
          (w.stale === old.stale &&
            (w.used ?? Infinity) > (old.used ?? Infinity))))
    )
      out.set(key(w), w);
  }
  return [...out.values()];
}
export function sharedPermission(aliases: any[]) {
  return aliases
    .filter((x) => typeof x.ordinaryUsageAllowed === "boolean")
    .sort(
      (x, y) =>
        (y.ordinaryUsageObservedAt || 0) - (x.ordinaryUsageObservedAt || 0) ||
        Number(x.ordinaryUsageAllowed) - Number(y.ordinaryUsageAllowed),
    )[0];
}
export function hasConfirmedCacheAuthError(
  engine: string,
  raw: Record<string, unknown> | undefined,
  cacheAge: number,
  nativeAge: number,
): boolean {
  if (raw?.AuthValid !== false || !(cacheAge >= nativeAge)) return false;
  // Claude reports AuthValid=false only for confirmed failures, even on fallback.
  if (engine === "claude") return true;
  if (raw.CollectorSuccess === false || raw.FallbackActive === true) return false;
  return true;
}
export class Capacity {
  revision = 0;
  private cached: any = { Accounts: [] };
  private stamp = "";
  error: string | null = null;
  readonly file: string;
  constructor(
    cfg: Config,
    private store: Store,
  ) {
    this.file =
      cfg.quotaStateFile ||
      (cfg.testMode
        ? ""
        : path.join(
            process.env.LOCALAPPDATA ||
              path.join(cfg.userRoot, "AppData", "Local"),
            "AIQuotaExporter",
            "ai-quotas-state.json",
          ));
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS capacity_policies(id TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS capacity_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,data TEXT NOT NULL);",
    );
    this.refresh();
  }
  refresh() {
    if (!this.file) return false;
    const before = this.stamp + this.error;
    try {
      const st = fs.statSync(this.file);
      const stamp = st.size + ":" + st.mtimeMs;
      if (st.size > 4 * 1024 * 1024) throw Error("Quota snapshot is too large");
      if (stamp !== this.stamp) {
        const data = JSON.parse(
          fs.readFileSync(this.file, "utf8").replace(/^\uFEFF/, ""),
        );
        if (!record(data) || !Array.isArray(data.Accounts))
          throw Error("Incomplete quota snapshot");
        for (const a of data.Accounts) {
          if (
            !record(a) ||
            typeof a.Profile !== "string" ||
            typeof a.Provider !== "string" ||
            (a.ResetCredits != null &&
              (!Array.isArray(a.ResetCredits) ||
                a.ResetCredits.some((c: any) => !record(c))))
          )
            throw Error("Invalid account entry in quota snapshot");
          normalizeWindows(a.Windows);
        }
        this.cached = data;
        this.stamp = stamp;
      }
      this.error = null;
    } catch (e: any) {
      this.error = "Quota source unavailable: " + e.message;
    }
    const changed = before !== this.stamp + this.error;
    if (changed) this.revision++;
    return changed;
  }
  policy(p: Profile): AccountPolicy {
    const row = this.store.db
      .prepare("SELECT data FROM capacity_policies WHERE id=?")
      .get(p.id) as any;
    return {
      ...defaultPolicy,
      maxBackground: p.local ? 1 : 0,
      ...(row ? JSON.parse(row.data) : {}),
      group: row ? JSON.parse(row.data).group || p.id : p.id,
    };
  }
  setPolicy(p: Profile, value: any) {
    const next = { ...this.policy(p), ...value };
    if (
      typeof next.enabled !== "boolean" ||
      typeof next.group !== "string" ||
      !next.group.trim() ||
      next.group.length > 80 ||
      !Number.isSafeInteger(next.maxBackground) ||
      next.maxBackground < 0 ||
      ![next.reservePercent, next.warnPercent, next.criticalPercent].every(
        (v) => finite(v) && v >= 0 && v <= 100,
      ) ||
      next.criticalPercent > next.warnPercent
    )
      throw Error("Invalid account policy");
    const clean: AccountPolicy = {
      enabled: next.enabled,
      group: next.group.trim(),
      reservePercent: next.reservePercent,
      warnPercent: next.warnPercent,
      criticalPercent: next.criticalPercent,
      maxBackground: next.maxBackground,
    };
    this.store.db
      .prepare(
        "INSERT INTO capacity_policies VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(p.id, JSON.stringify(clean));
    this.audit("policy", p.id, "Automatic selection settings saved");
    return clean;
  }
  audit(kind: string, profile: string, message: string) {
    this.store.db.prepare("INSERT INTO capacity_audit(data) VALUES(?)").run(
      JSON.stringify({
        kind,
        profile,
        message,
        at: new Date().toISOString(),
      }),
    );
    this.store.db.exec(
      "DELETE FROM capacity_audit WHERE id NOT IN (SELECT id FROM capacity_audit ORDER BY id DESC LIMIT 300)",
    );
  }
  history() {
    return this.store.db
      .prepare("SELECT data FROM capacity_audit ORDER BY id DESC LIMIT 40")
      .all()
      .map((r: any) => JSON.parse(r.data));
  }
  observe(profile: string, value: any) {
    const old = this.store.profileState(profile);
    this.store.setProfileState(profile, {
      ...old,
      capacityNative: nativeObservation(value, old.capacityNative),
    });
  }
  observeWindows(profile: string, windows: QuotaWindow[], now = Date.now()) {
    if (!Array.isArray(windows) || !windows.length) return;
    const old = this.store.profileState(profile);
    const prior = old.capacityNative || {};
    this.store.setProfileState(profile, {
      ...old,
      authError: false,
      capacityNative: {
        ...prior,
        windows: mergeWindows(prior.windows || [], windows),
        observedAt: now,
      },
    });
    this.revision++;
  }
  account(p: Profile, now = Date.now()): any {
    const raw = this.cached.Accounts.find(
        (a: any) => a.Profile === p.id && a.Provider === p.engine,
      ),
      state = this.store.profileState(p.id),
      native = state.capacityNative;
    const windows = p.local
      ? []
      : mergeWindows(normalizeWindows(raw?.Windows), native?.windows || []);
    const nativeAge = native?.observedAt || 0,
      cacheAge = Number(raw?.LastSuccessTimestampSeconds || 0) * 1000;
    const cacheResets = {
      count: finite(raw?.ResetCreditsAvailable)
        ? raw.ResetCreditsAvailable
        : null,
      observedAt: cacheAge,
      credits: (raw?.ResetCredits || []).slice(0, 100).map((c: any) => ({
        expiresAt: Number(c.ExpiresAtUnixSeconds || 0) * 1000 || null,
      })),
    };
    const resets =
      native?.resets?.observedAt > cacheAge ? native.resets : cacheResets;
    const observedAt = Math.max(nativeAge, cacheAge),
      fresh =
        observedAt > 0 &&
        now - observedAt < FRESH_MS &&
        observedAt <= now + 60000;
    const observation = evaluateWindows(windows, p.engine, p.model, now);
    const authError =
      !p.local &&
      (state.authError === true ||
        hasConfirmedCacheAuthError(p.engine, raw, cacheAge, nativeAge));
    const geminiAuthConfirmed =
      p.engine === "gemini" &&
      !authError &&
      (raw?.AuthValid === true ||
        (Array.isArray(native?.windows) && native.windows.length > 0));
    const hasLogin = p.hasLogin || geminiAuthConfirmed;
    const authStatus =
      p.engine === "gemini" && geminiAuthConfirmed ? "ok" : p.authStatus;
    return {
      id: p.id,
      label: p.label || p.id,
      engine: p.engine,
      provider: p.provider,
      local: !!p.local,
      model: p.model,
      hasLogin,
      authStatus,
      plan: short(raw?.Plan),
      windows,
      policy: this.policy(p),
      observedAt: observedAt || null,
      fresh: !!p.local || fresh,
      authError,
      resets: {
        count: resets.count,
        observedAt: resets.observedAt || null,
        expiresAt:
          resets.credits
            ?.map((c: any) => c.expiresAt)
            .filter(Boolean)
            .sort((a: number, b: number) => a - b)[0] || null,
      },
      ...observation,
      ordinaryUsageAllowed: native?.ordinaryUsageAllowed ?? null,
      ordinaryUsageObservedAt: native?.ordinaryUsageObservedAt || 0,
      state: authError
        ? "auth"
        : p.local
          ? "local"
          : native?.ordinaryUsageAllowed === false
            ? "restricted"
            : !observation.known
              ? "unknown"
              : observation.blockedUntil
                ? "exhausted"
                : observation.remaining! <= this.policy(p).warnPercent
                  ? "low"
                  : "available",
    };
  }
  snapshot(
    all: Profile[],
    chats: Conversation[],
    terminals: any[],
    discoveryError: string | null,
  ) {
    this.refresh();
    const accounts = all.map((p) => this.account(p));
    const sessions = [
      ...chats.map((c) => ({
        id: c.id,
        profile: c.profile,
        entity: c.entity,
        title: c.title,
        project: c.project,
        model: c.model,
        kind: "web",
        status: c.status,
        released: !!c.released,
      })),
      ...terminals
        .filter(
          (t) => !chats.some((c) => !c.released && c.runFile === t.runFile),
        )
        .map((t) => ({
          id: t.runId,
          profile: t.profile,
          entity: t.entity,
          title: t.title,
          project: t.project,
          kind: "terminal",
          status: "open",
        })),
    ];
    return {
      accounts: accounts.map((a) => {
        const aliases = accounts.filter((x) => groupKey(x) === groupKey(a));
        const windows = aliases.reduce(
          (ws, x) => mergeWindows(ws, x.windows),
          [] as QuotaWindow[],
        );
        const permission = sharedPermission(aliases);
        const observation = evaluateWindows(windows, a.engine, a.model);
        const observedAt = Math.max(...aliases.map((x) => x.observedAt || 0));
        const fresh =
          a.local ||
          (observedAt > 0 &&
            Date.now() - observedAt < FRESH_MS &&
            observedAt <= Date.now() + 60000);
        const resets =
          aliases
            .map((x) => x.resets)
            .filter((x) => x.count !== null)
            .sort((x, y) => (y.observedAt || 0) - (x.observedAt || 0))[0] ||
          a.resets;
        return {
          ...a,
          windows,
          ...observation,
          observedAt: observedAt || null,
          fresh,
          state: a.authError
            ? "auth"
            : a.local
              ? "local"
              : permission?.ordinaryUsageAllowed === false
                ? "restricted"
                : !observation.known
                  ? "unknown"
                  : observation.blockedUntil
                    ? "exhausted"
                    : observation.remaining! <= a.policy.warnPercent
                      ? "low"
                      : "available",
          resets,
          ordinaryUsageAllowed: permission?.ordinaryUsageAllowed ?? null,
          sessions: sessions.filter((s) =>
            accounts.some(
              (x) => x.id === s.profile && groupKey(x) === groupKey(a),
            ),
          ),
        };
      }),
      checkedAt: new Date().toISOString(),
      sourceError: this.error,
      discoveryError,
      history: this.history(),
    };
  }
}
export interface Selection {
  profile?: string;
  retryAt?: number;
  reason: string;
}
export function selectAccount(
  c: Conversation,
  accounts: any[],
  states: Record<string, any>,
  loads: Map<string, number>,
  background: boolean,
  now = Date.now(),
): Selection {
  const current = accounts.find((a) => a.id === c.profile);
  if (!current) return { reason: "Current profile is unavailable" };
  const allowed = c.engine === "gemini" || c.quotaMode === "fixed" ? [c.profile] : c.pool;
  const candidates = accounts.filter(
    (a) =>
      allowed.includes(a.id) &&
      a.engine === c.engine &&
      a.provider === current.provider &&
      !a.local === !current.local,
  );
  const blockedTimes: number[] = [];
  const reasons: string[] = [];
  const eligible: any[] = [];
  for (const a of candidates) {
    const s = states[a.id] || {};
    if (
      (!a.hasLogin && !(a.engine==="gemini" && a.authStatus==="unknown")) ||
      a.authError ||
      s.modelUnavailable === true ||
      s.modelUnavailable === c.model
    ) {
      reasons.push(`${a.id}: login required or selected model is unavailable`);
      continue;
    }
    if (!a.policy.enabled) {
      reasons.push(`${a.id}: automatic selection disabled`);
      continue;
    }
    const aliases = accounts.filter((x) => groupKey(x) === groupKey(a));
    const permission = sharedPermission(aliases);
    if (permission?.ordinaryUsageAllowed === false) {
      reasons.push(`${a.id}: standard usage disallowed by provider`);
      continue;
    }
    const groupWindows = aliases.reduce(
      (ws, x) => mergeWindows(ws, x.windows),
      [] as QuotaWindow[],
    );
    const q = evaluateWindows(groupWindows, a.engine, c.model, now);
    const due = Math.max(
      q.blockedUntil,
      ...aliases.map((x) => Number(states[x.id]?.blockedUntil || 0)),
    );
    if (due > now) {
      blockedTimes.push(due);
      reasons.push(
        `${a.id}: quota exhausted, retry after ${new Date(due).toISOString()}`,
      );
      continue;
    }
    // Gemini has no quota monitor yet. Its explicitly selected data profile may
    // attempt native auth; this never permits pool switching or ignores a block.
    if (!a.local && !q.known && a.engine !== "gemini") {
      reasons.push(
        `${a.id}: no fresh quota data; waiting for source refresh`,
      );
      continue;
    }
    if (
      background &&
      q.known &&
      c.quotaReserve !== false &&
      !a.local &&
      (q.remaining ?? 0) <=
        Math.max(...aliases.map((x) => x.policy.reservePercent))
    ) {
      blockedTimes.push(q.nextReset || now + 60000);
      reasons.push(
        `${a.id}: ${Math.max(...aliases.map((x) => x.policy.reservePercent))}% quota reserve kept for owner`,
      );
      continue;
    }
    const load = loads.get(groupKey(a)) || 0;
    const limits = aliases
      .map((x) => x.policy.maxBackground)
      .filter((n: number) => n > 0);
    if (background && limits.length && load >= Math.min(...limits)) {
      blockedTimes.push(now + 30000);
      reasons.push(
        `${a.id}: busy ${load}, background concurrency limit ${Math.min(...limits)} for account group`,
      );
      continue;
    }
    eligible.push({ ...a, q, load });
  }
  const sticky = eligible.find((a) => a.id === c.profile);
  if (sticky) return { profile: sticky.id, reason: "Current account is available" };
  // Stable preference: capacity above reserve, then load, then earlier reset and explicit pool order.
  eligible.sort(
    (a, b) =>
      a.load - b.load ||
      (b.q.remaining ?? 100) -
        b.policy.reservePercent -
        ((a.q.remaining ?? 100) - a.policy.reservePercent) ||
      (a.q.nextReset || Infinity) - (b.q.nextReset || Infinity) ||
      allowed.indexOf(a.id) - allowed.indexOf(b.id),
  );
  if (eligible.length)
    return {
      profile: eligible[0].id,
      reason: "Selected an available account with remaining quota",
    };
  return {
    retryAt: blockedTimes.length ? Math.min(...blockedTimes) : now + 60000,
    reason: reasons.length
      ? reasons.join("; ")
      : "No compatible account in the allowed pool",
  };
}
