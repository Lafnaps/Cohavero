import { isTransportFailure } from "./native-history.ts";

type Turn = {
  threadId: string;
  turnId: string;
  disconnectedAt?: number;
};

// Passive Codex connection observer: reports transport stream loss/recovery for
// operator visibility without ever triggering automatic restarts or replays.
export class NetworkRecovery {
  private turns = new Map<string, Turn>();
  constructor(private now = Date.now) {}
  forget(id: string) {
    this.turns.delete(id);
  }
  observe(id: string, threadId: string | null, method: string, p: any) {
    if (!threadId || p.threadId !== threadId) return "";
    if (method === "turn/started") {
      this.turns.set(id, {
        threadId,
        turnId: p.turn.id,
      });
      return "";
    }
    const t = this.turns.get(id);
    if (!t || (p.turnId || p.turn?.id) !== t.turnId) return "";
    if (method === "turn/completed") {
      this.forget(id);
      return "";
    }
    if (method === "error" && isTransportFailure(p.error)) {
      if (t.disconnectedAt !== undefined) return "";
      t.disconnectedAt = this.now();
      return "disconnected";
    }
    const item = p.item;
    if (
      method === "item/started" ||
      method === "item/completed" ||
      (method.startsWith("item/") && /(?:delta|Delta)$/.test(method))
    ) {
      // Command output can continue locally while inference is disconnected.
      const modelProgress =
        (/^item\/(?:agentMessage|reasoning)\//.test(method) && !!p.delta) ||
        (method === "item/started" &&
          item &&
          !["userMessage", "agentMessage", "reasoning", "plan"].includes(
            item.type,
          )) ||
        (method === "item/completed" &&
          item?.type === "agentMessage" &&
          !!item.text);
      if (modelProgress && t.disconnectedAt !== undefined) {
        delete t.disconnectedAt;
        return "restored";
      }
    }
    return "";
  }
}
