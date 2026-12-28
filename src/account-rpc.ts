// Short-lived account-only connection for quota reads or an explicit reset. No inference.
import { spawn } from "node:child_process";
import readline from "node:readline";
import { childEnv, rpcTimeout, type Config } from "./config.ts";
import { killProcessTree, scheduleGracefulProcessTreeKill } from "./process-lifecycle.ts";
import type { Profile } from "./types.ts";
export async function accountRpc(cfg: Config, p: Profile) {
  const child = spawn(
    cfg.codex,
    [
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      'cli_auth_credentials_store="file"',
      "-c",
      "sqlite_home=" + JSON.stringify(p.path),
    ],
    {
      cwd: cfg.work,
      env: childEnv(cfg, p.path, "codex"),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  let next = 0,
    closed = false;
  const pending = new Map<number, any>();
  const rejectAll = (reason='Account connection interrupted') => {
    for (const x of pending.values()) {
      clearTimeout(x.timer);
      x.reject(Error(reason));
    }
    pending.clear();
  };
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (line.length > 2 * 1024 * 1024) {
      rejectAll('Account response exceeds 2 MiB; check the provider log for the full response');
      close();
      return;
    }
    let v: any;
    try {
      v = JSON.parse(line);
    } catch {
      return;
    }
    if (v.method) return;
    const x = pending.get(v.id);
    if (!x) return;
    pending.delete(v.id);
    clearTimeout(x.timer);
    v.error
      ? x.reject(Error("Codex rejected the account operation"))
      : x.resolve(v.result);
  });
  child.on("error", ()=>rejectAll());
  child.on("exit", () => {
    closed = true;
    rejectAll();
  });
  child.stdin.on("error", ()=>rejectAll());
  const allowed = new Set([
    "initialize",
    "account/read",
    "account/rateLimits/read",
    "account/rateLimitResetCredit/consume",
  ]);
  const call = (method: string, params: any = {}) =>
    new Promise<any>((resolve, reject) => {
      if (closed || !allowed.has(method))
        return reject(Error("Account operation unavailable"));
      const id = ++next,
        timer = setTimeout(() => {
          pending.delete(id);
          reject(Error("Account response timed out"));
        }, rpcTimeout(cfg.accountRpcTimeoutMs,15000));
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  function close(force = false) {
    closed = true;
    rejectAll();
    lines.close();
    try { child.stdin.end(); } catch {}
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    if (force) {
      return killProcessTree(child);
    }
    return scheduleGracefulProcessTreeKill(child, 500);
  }
  try {
    await call("initialize", {
      clientInfo: { name: "agent_workspace_limits", version: "1.5.0" },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write(
      JSON.stringify({ method: "initialized", params: {} }) + "\n",
    );
    return { call, close: () => { void close(false); } };
  } catch (e) {
    close(true);
    throw e;
  }
}
