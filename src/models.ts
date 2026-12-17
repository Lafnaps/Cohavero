import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import type { Config } from "./config.ts";

export interface ModelConnection {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  profile: string;
  configHash: string;
}

export class ModelUrlPolicyError extends Error {
  readonly status = 400;
  readonly code = "MODEL_URL_FORBIDDEN";
  readonly notAccepted = true as const;
  constructor(message: string) {
    super(message);
    this.name = "ModelUrlPolicyError";
  }
}

export type ProbeDnsLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const BLOCKED_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata.azure.internal",
]);

function isBlockedIpv4Octets(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.toLowerCase().split("%")[0] || "";
  if (!ip) return null;
  let headStr = ip;
  let tailStr = "";
  const doubleColon = ip.indexOf("::");
  if (doubleColon >= 0) {
    if (ip.indexOf("::", doubleColon + 2) >= 0) return null;
    headStr = ip.slice(0, doubleColon);
    tailStr = ip.slice(doubleColon + 2);
  }
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const oct = tok.split(".").map(Number);
        out.push((oct[0]! << 8) | oct[1]!, (oct[2]! << 8) | oct[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };
  const head = parsePart(headStr);
  const tail = doubleColon >= 0 ? parsePart(tailStr) : [];
  if (!head || !tail) return null;
  if (doubleColon >= 0) {
    const missing = 8 - (head.length + tail.length);
    if (missing < 1) return null;
    return [...head, ...Array<number>(missing).fill(0), ...tail];
  }
  return head.length === 8 ? head : null;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const clean = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] || "";
  if (!clean) return true;
  if (net.isIPv4(clean)) {
    const [a, b, c, d] = clean.split(".").map(Number);
    return isBlockedIpv4Octets(a!, b!, c!, d!);
  }
  if (net.isIPv6(clean)) {
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    // Unspecified ::
    if (g.every((v) => v === 0)) return true;
    // Loopback ::1 is explicitly allowed
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
      return false;
    }
    // IPv4-mapped ::ffff:0:0/96
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isBlockedIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
    }
    // IPv4-compatible ::0:0/96 (excluding :: and ::1 handled above)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
    }
    // Link-local fe80::/10
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((g[0]! & 0xff00) === 0xff00) return true;
    // AWS IMDSv2 IPv6 fd00:ec2::254
    if (
      g[0] === 0xfd00 &&
      g[1] === 0x0ec2 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 0x0254
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export function assertSafeModelBaseUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ModelUrlPolicyError("Specify a valid HTTP(S) API URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ModelUrlPolicyError("Specify an HTTP(S) API URL without credentials, query parameters, or fragments");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || BLOCKED_METADATA_HOSTNAMES.has(host)) {
    throw new ModelUrlPolicyError("This address is not allowed for a model connection");
  }
  if (net.isIP(host) !== 0 && isBlockedIpAddress(host)) {
    throw new ModelUrlPolicyError("This address is not allowed for a model connection");
  }
  return url;
}

export async function resolveSafeModelTarget(
  rawUrl: string,
  lookupFn: ProbeDnsLookup = (hostname, opts) => dns.promises.lookup(hostname, opts),
  timeoutMs?: number,
): Promise<{
  url: URL;
  hostname: string;
  address: string;
  family: number;
  addresses: Array<{ address: string; family: number }>;
}> {
  const url = assertSafeModelBaseUrl(rawUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const literalFamily = net.isIP(host);
  if (literalFamily !== 0) {
    if (isBlockedIpAddress(host)) {
      throw new ModelUrlPolicyError("This address is not allowed for a model connection");
    }
    const single = [{ address: host, family: literalFamily }];
    return { url, hostname: host, address: host, family: literalFamily, addresses: single };
  }
  const runLookup = async () => {
    const lookupPromise = lookupFn(host, { all: true, verbatim: true });
    if (timeoutMs === undefined) return await lookupPromise;
    // Prevent late DNS failures after timeout from causing an unhandled rejection.
    lookupPromise.catch(() => {});
    const budget = Math.max(1, Math.floor(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        lookupPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("DNS lookup timed out")), budget);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const records = await runLookup();
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Failed to resolve host ${host}`);
  }
  const seen = new Set<string>();
  const addresses: Array<{ address: string; family: number }> = [];
  for (const rec of records) {
    if (!rec?.address || isBlockedIpAddress(rec.address)) {
      throw new ModelUrlPolicyError("Model server address resolves to a forbidden network");
    }
    const family = rec.family || net.isIP(rec.address);
    const key = `${family}:${rec.address.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      addresses.push({ address: rec.address, family });
    }
  }
  const chosen = addresses[0]!;
  return { url, hostname: host, address: chosen.address, family: chosen.family, addresses };
}

export function modelConnections(cfg: Config): ModelConnection[] {
  const file = path.join(cfg.runtime, "model-connections.json");
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function connectionConfig(c: ModelConnection) {
  return (
    "# Managed by Agent Workspace; also used by Windows Terminal RUN.\n" +
    `model = ${JSON.stringify(c.model)}\nmodel_provider = "workspace_local"\nmodel_context_window = ${c.contextWindow}\nmodel_auto_compact_token_limit = ${Math.floor(c.contextWindow * 0.75)}\nmodel_reasoning_summary = "none"\n` +
    'cli_auth_credentials_store = "file"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n' +
    '[model_providers.workspace_local]\nname = "Local Model"\n' +
    `base_url = ${JSON.stringify(c.baseUrl)}\n` +
    'wire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n'
  );
}

export function connectionValid(cfg: Config, c: ModelConnection) {
  try {
    return (
      sha(
        fs.readFileSync(
          path.join(cfg.userRoot, c.profile, "config.toml"),
          "utf8",
        ),
      ) === c.configHash
    );
  } catch {
    return false;
  }
}

export function saveConnection(cfg: Config, raw: any) {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(raw.id || ""))
    throw Error("Connection ID must use lowercase letters, digits, and hyphens");
  const url = assertSafeModelBaseUrl(raw.baseUrl);
  const text = (v: any, n: number) => {
    if (
      typeof v !== "string" ||
      !v.trim() ||
      v.length > n ||
      /[\x00-\x1f]/.test(v)
    )
      throw Error("Invalid label or model ID");
    return v.trim();
  };
  const all = modelConnections(cfg),
    old = all.find((c) => c.id === raw.id);
  const c: ModelConnection = {
    id: raw.id,
    label: text(raw.label, 100),
    baseUrl: url.href.replace(/\/$/, ""),
    model: text(raw.model, 240),
    contextWindow: Number(raw.contextWindow || 32768),
    profile: ".codex-local-" + raw.id,
    configHash: "",
  };
  if (
    !Number.isSafeInteger(c.contextWindow) ||
    c.contextWindow < 4096 ||
    c.contextWindow > 2000000
  )
    throw Error("Context window must be between 4096 and 2000000 tokens");
  const dir = path.join(cfg.userRoot, c.profile),
    file = path.join(dir, "config.toml");
  const config = connectionConfig(c);
  c.configHash = sha(config);
  const pendingDir = path.join(cfg.runtime, "model-creations");
  fs.mkdirSync(pendingDir, { recursive: true });
  const receipt = path.join(pendingDir, c.id + ".json");
  const sameReceipt =
    fs.existsSync(receipt) &&
    fs.readFileSync(receipt, "utf8") === JSON.stringify(c);
  if (fs.existsSync(receipt) && !sameReceipt)
    throw Error("ID already belongs to another creation operation");
  if (old) {
    if (JSON.stringify(old) !== JSON.stringify(c) || !connectionValid(cfg, old))
      throw Error("Connection changed; choose a new ID");
    return old;
  }
  if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink())
    throw Error("Connection profile must not be a symlink");
  if (fs.existsSync(dir) && !sameReceipt)
    throw Error("A profile with this name already exists; choose a different connection ID");
  if (!sameReceipt)
    fs.writeFileSync(receipt, JSON.stringify(c), { flag: "wx" });
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(file)) {
    if (!connectionValid(cfg, c))
      throw Error(
        "Profile was modified outside the app; configuration verification required",
      );
  } else fs.writeFileSync(file, config, { flag: "wx" });
  const next = [...all.filter((x) => x.id !== c.id), c];
  const registry = path.join(cfg.runtime, "model-connections.json");
  fs.writeFileSync(registry + ".next", JSON.stringify(next, null, 2));
  fs.renameSync(registry + ".next", registry);
  return c;
}

const MAX_PROBE_BODY_BYTES = 4 * 1024 * 1024;

function fetchPinnedModelsJson(
  target: { url: URL; hostname: string; address: string; family: number },
  timeoutMs = 2500,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const port = target.url.port ? Number(target.url.port) : isHttps ? 443 : 80;
    const basePath = target.url.pathname.replace(/\/$/, "");
    const reqPath = `${basePath}/models`;
    const opts: http.RequestOptions & https.RequestOptions = {
      hostname: target.address,
      family: target.family,
      port,
      path: reqPath,
      method: "GET",
      headers: {
        Host: target.url.host,
        Accept: "application/json",
      },
      ...(isHttps && net.isIP(target.hostname) === 0 ? { servername: target.hostname } : {}),
    };
    const req = (isHttps ? https.request : http.request)(opts, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        reject(Object.assign(new Error(`HTTP ${status} redirect is not allowed`), { httpResponseReceived: true }));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        reject(Object.assign(new Error("HTTP " + status), { httpResponseReceived: true }));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_PROBE_BODY_BYTES) {
          res.destroy();
          reject(Object.assign(new Error("Model server response is too large"), { httpResponseReceived: true }));
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", (err) => reject(Object.assign(err, { httpResponseReceived: true })));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (err: any) {
          reject(Object.assign(err instanceof Error ? err : new Error(String(err)), { httpResponseReceived: true }));
        }
      });
    });
    const timer = setTimeout(() => {
      req.destroy(new Error("Response timed out"));
    }, timeoutMs);
    timer.unref();
    req.on("close", () => clearTimeout(timer));
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

export async function probeConnection(
  c: ModelConnection,
  options?: { lookup?: ProbeDnsLookup; timeoutMs?: number },
) {
  const checkedAt = new Date().toISOString();
  const totalBudgetMs = options?.timeoutMs ?? 2500;
  const deadlineAt = Date.now() + totalBudgetMs;
  try {
    // Policy violations (forbidden URL / forbidden resolved IP) MUST throw HTTP 400
    // instead of being swallowed into HTTP 200 { available: false }.
    // Total timeout covers BOTH DNS resolution and all pinned connection attempts.
    const target = await resolveSafeModelTarget(c.baseUrl, options?.lookup, deadlineAt - Date.now());
    let data: any;
    let lastConnectErr: unknown;
    for (let i = 0; i < target.addresses.length; i++) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        throw lastConnectErr || new Error("Response timed out");
      }
      const addr = target.addresses[i]!;
      try {
        data = await fetchPinnedModelsJson(
          { url: target.url, hostname: target.hostname, address: addr.address, family: addr.family },
          remaining,
        );
        lastConnectErr = undefined;
        break;
      } catch (err: any) {
        lastConnectErr = err;
        // Never retry another address once an HTTP response (e.g. 302 redirect, 500, bad JSON) was received.
        if (err?.httpResponseReceived || i === target.addresses.length - 1) {
          throw err;
        }
      }
    }
    const models = Array.isArray(data?.data)
      ? data.data.map((m: any) => String(m.id))
      : [];
    const available = models.includes(c.model);
    return {
      checkedAt,
      available,
      models,
      error: available
        ? null
        : "Local OpenAI-compatible server responded, but the selected model is not loaded",
    };
  } catch (e: any) {
    if (e instanceof ModelUrlPolicyError) throw e;
    return {
      checkedAt,
      available: false,
      models: [],
      error: "API unavailable: " + (e?.message || String(e)),
    };
  }
}
