export type ModelVendor = "google" | "openai" | "anthropic" | "local" | "default";
export type LaneIconKind = "gemini" | "google" | "openai" | "anthropic" | "local" | "default";

const normModelKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Keep model popover rows cleanly single-line; show subtitle only when an alias routes to a distinct resolvedModel. */
export function modelOptionSubtitle(m: {
  id?: string | null;
  displayName?: string | null;
  resolvedModel?: string | null;
}): string {
  const id = String(m?.id || "").trim();
  const display = String(m?.displayName || "").trim();
  const resolved = String(m?.resolvedModel || "").trim();
  if (resolved && resolved !== id && normModelKey(resolved) !== normModelKey(display || id)) {
    return `→ ${resolved}`;
  }
  return "";
}

/** Detect AI vendor from the lane's actual model first, then fall back to engine. */
export function detectModelVendor(model?: string | null, engine?: string | null): ModelVendor {
  const m = String(model || "").trim().toLowerCase();
  const e = String(engine || "").trim().toLowerCase();
  if (m) {
    if (/(?:^|[-_/\s:])(?:gemini|gemma|palm|google)/.test(m)) return "google";
    if (/(?:^|[-_/\s:])(?:gpt|o1|o3|o4|codex|chatgpt|openai)/.test(m)) return "openai";
    if (/(?:^|[-_/\s:])(?:claude|sonnet|opus|haiku|anthropic)/.test(m)) return "anthropic";
    if (/(?:^|[-_/\s:])(?:local|qwen|llama|deepseek|mistral|ollama|gemma-local)/.test(m)) return "local";
  }
  if (e === "gemini") return "google";
  if (e === "codex") return "openai";
  if (e === "claude") return "anthropic";
  if (e.startsWith("local")) return "local";
  return "default";
}

/**
 * Resolve the visual lane badge icon:
 * - For Google/Gemini engine lanes: Opus and Sonnet keep the geometric "G" mark,
 *   while all other models (Gemini family, default, etc.) use the Gemini sparkle logo.
 * - Direct Gemini model IDs also use the Gemini sparkle logo.
 * - Other providers keep their canonical marks (OpenAI, Anthropic, Local).
 */
export function detectLaneIcon(model?: string | null, engine?: string | null): LaneIconKind {
  const m = String(model || "").trim().toLowerCase();
  const e = String(engine || "").trim().toLowerCase();
  if (e === "gemini") {
    if (/(?:^|[-_/\s:])(?:opus|sonnet)/.test(m)) return "google";
    return "gemini";
  }
  if (m && /(?:^|[-_/\s:])(?:gemini|gemma|palm|google)/.test(m)) {
    return "gemini";
  }
  return detectModelVendor(model, engine);
}
