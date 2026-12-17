import type { AttentionRequest } from "./owner-attention.ts";
import type { Agent } from "./types.ts";

export type NativeQuestion = AttentionRequest & {
  respond: (v: unknown) => void;
  agent: Agent;
  inputId?: string;
  ownerInputId?: string | null;
  delivery: "pending" | "responding" | "unknown";
};
