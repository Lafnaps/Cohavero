import fs from "node:fs";
export interface Quota {
  profile: string;
  blockedUntil: number;
  nextWindow: number;
  known: boolean;
  used: number;
}
export function parseQuotas(
  text: string,
  now = Date.now(),
): Record<string, Quota> {
  const buckets = new Map<string, any>();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(
      /^(ai_account_quota_\w+)\{([^}]+)\}\s+([\d.eE+-]+)\s*$/,
    );
    if (!m) continue;
    const profile = m[2].match(/(?:^|,)profile="([^"]+)"/)?.[1];
    const bucket = m[2].match(/(?:^|,)bucket="([^"]+)"/)?.[1] || "all";
    if (!profile) continue;
    const key = profile + "/" + m[2];
    const v = buckets.get(key) || { profile, bucket };
    v[m[1].slice("ai_account_quota_".length)] = Number(m[3]);
    buckets.set(key, v);
  }
  const result: Record<string, Quota> = {};
  for (const b of buckets.values()) {
    const q = result[b.profile] || {
      profile: b.profile,
      blockedUntil: 0,
      nextWindow: Infinity,
      known: false,
      used: 0,
    };
    const fresh =
      b.stale !== 1 &&
      Number.isFinite(b.data_timestamp_seconds) &&
      b.data_timestamp_seconds > 0 &&
      b.data_timestamp_seconds * 1000 <= now + 60000 &&
      now - b.data_timestamp_seconds * 1000 < 10 * 60 * 1000 &&
      (b.reset_timestamp_seconds === undefined ||
        (Number.isFinite(b.reset_timestamp_seconds) &&
          b.reset_timestamp_seconds * 1000 > now));
    // Active is not a validity flag: the Codex collector intentionally emits 0.
    if (
      fresh &&
      Number.isFinite(b.used_ratio) &&
      b.used_ratio >= 0 &&
      b.used_ratio <= 1
    ) {
      q.known = true;
      q.used = Math.max(q.used, b.used_ratio);
      const reset = b.reset_timestamp_seconds * 1000;
      if (reset > now) {
        q.nextWindow = Math.min(q.nextWindow, reset);
        if (b.used_ratio >= 1) q.blockedUntil = Math.max(q.blockedUntil, reset);
      }
    }
    result[b.profile] = q;
  }
  return result;
}
export function quotaCache(
  file = "C:\\ProgramData\\windows_exporter\\textfile_inputs\\ai-quotas.prom",
) {
  if (!file) return {};
  try {
    return parseQuotas(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}
export function chooseProfile(
  pool: string[],
  states: Record<string, any>,
  quotas: Record<string, Quota>,
  now = Date.now(),
): { profile?: string; retryAt?: number; unavailable?: boolean } {
  const valid = pool.filter(
    (p) => !states[p]?.authError && !states[p]?.modelUnavailable,
  );
  if (!valid.length) return { unavailable: true };
  const due = (p: string) =>
    Math.max(
      Number(states[p]?.blockedUntil || 0),
      quotas[p]?.blockedUntil || 0,
    );
  const available = valid.filter((p) => due(p) <= now);
  if (available.length) {
    available.sort(
      (a, b) =>
        (quotas[a]?.nextWindow || Infinity) -
          (quotas[b]?.nextWindow || Infinity) ||
        pool.indexOf(a) - pool.indexOf(b),
    );
    return { profile: available[0] };
  }
  return { retryAt: Math.min(...valid.map(due)) };
}
