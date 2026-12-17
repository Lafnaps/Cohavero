import { createHash } from "node:crypto";
import type { Store } from "./store.ts";
import type { Config } from "./config.ts";
import type { Profile } from "./types.ts";
import { accountRpc } from "./account-rpc.ts";
import type { Capacity } from "./capacity.ts";
type Rpc = Awaited<ReturnType<typeof accountRpc>>;
export class AccountResets {
  busy = new Set<string>();
  accepting = true;
  constructor(
    cfg: Config,
    private store: Store,
    private capacity: Capacity,
    private connect: (p: Profile) => Promise<Rpc> = (p) => accountRpc(cfg, p),
  ) {
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS account_resets(id TEXT PRIMARY KEY,data TEXT NOT NULL);",
    );
  }
  get(id: string): any {
    const row = this.store.db
      .prepare("SELECT data FROM account_resets WHERE id=?")
      .get(id) as any;
    return row ? JSON.parse(row.data) : null;
  }
  list() {
    return this.store.db
      .prepare("SELECT data FROM account_resets ORDER BY rowid DESC LIMIT 30")
      .all()
      .map((r: any) => this.public(JSON.parse(r.data)));
  }
  private save(r: any) {
    this.store.db
      .prepare(
        "INSERT INTO account_resets VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(r.id, JSON.stringify(r));
    return r;
  }
  private public(r: any) {
    const { fingerprint, creditId, ...v } = r;
    return v;
  }
  async consume(p: Profile, id: string, expectedGroup: string) {
    if (!this.accepting) throw Error("Manager is restarting");
    if (
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
      p.local ||
      p.engine !== "codex" ||
      !p.hasLogin
    )
      throw Error("Rate limit reset is not available for this profile");
    let record = this.get(id);
    if (record && record.profile !== p.id)
      throw Error("ID belongs to a different account");
    if (record && ["completed", "unavailable"].includes(record.status))
      return this.public(record);
    const group = p.provider + "/" + this.capacity.policy(p).group;
    if (expectedGroup !== group || (record && record.group !== group))
      throw Error("Account group changed; refresh the panel");
    if (this.busy.has(group))
      throw Error("An operation for this account is already in progress");
    this.busy.add(group);
    let rpc: Rpc | undefined;
    try {
      rpc = await this.connect(p);
      const account = (await rpc.call("account/read", { refreshToken: false }))
        .account;
      if (account?.type !== "chatgpt") throw Error("ChatGPT account required");
      const rate = await rpc.call("account/rateLimits/read");
      // The account response never leaves this function or reaches logs. Persist only its fingerprint.
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            account.email,
            account.planType,
            rate.accountId ?? null,
          ]),
        )
        .digest("hex");
      if (record && record.fingerprint !== fingerprint)
        throw Error("Account in profile changed; previous reset will not be retried");
      this.capacity.observe(p.id, rate);
      // The owner can stop the service or regroup the account while RPC reads
      // are pending. Recheck before recording or consuming a credit.
      if (!this.accepting) throw Error("Manager is restarting");
      if (p.provider + "/" + this.capacity.policy(p).group !== group)
        throw Error("Account group changed; refresh the panel");
      if (!record) {
        const unresolved = this.store.db
          .prepare(
            "SELECT id FROM account_resets WHERE json_extract(data,'$.fingerprint')=? AND json_extract(data,'$.status') IN ('sending','uncertain') LIMIT 1",
          )
          .get(fingerprint);
        if (unresolved)
          throw Error(
            "Verify the result of the previous reset for this account first",
          );
        if (!(rate.rateLimitResetCredits?.availableCount > 0))
          throw Error("No rate limit reset credit available");
        const credit = rate.rateLimitResetCredits.credits
          ?.filter(
            (c: any) =>
              c.status === "available" &&
              (!c.expiresAt || c.expiresAt * 1000 > Date.now()),
          )
          .sort(
            (a: any, b: any) =>
              (a.expiresAt || Infinity) - (b.expiresAt || Infinity),
          )[0];
        record = this.save({
          id,
          profile: p.id,
          group,
          fingerprint,
          creditId: credit?.id || null,
          status: "sending",
          at: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      } else
        record = this.save({
          ...record,
          status: "sending",
          updatedAt: new Date().toISOString(),
        });
      const result = await rpc.call("account/rateLimitResetCredit/consume", {
        idempotencyKey: id,
        ...(record.creditId ? { creditId: record.creditId } : {}),
      });
      if (
        !["reset", "alreadyRedeemed", "nothingToReset", "noCredit"].includes(
          result.outcome,
        )
      )
        throw Error("Unknown reset outcome");
      record = this.save({
        ...record,
        status: ["reset", "alreadyRedeemed"].includes(result.outcome)
          ? "completed"
          : "unavailable",
        outcome: result.outcome,
        error: null,
        updatedAt: new Date().toISOString(),
      });
      this.capacity.audit("reset", p.id, "Rate limit reset: " + result.outcome);
      try {
        this.capacity.observe(p.id, await rpc.call("account/rateLimits/read"));
      } catch {
        record = this.save({ ...record, refreshPending: true });
      }
      return this.public(record);
    } catch (e: any) {
      if (!record) throw e;
      // Preserve the same idempotency key after an unknown outcome, even across manager restarts.
      record = this.save({
        ...record,
        status: "uncertain",
        error: e.message,
        updatedAt: new Date().toISOString(),
      });
      return this.public(record);
    } finally {
      rpc?.close();
      this.busy.delete(group);
    }
  }
}
