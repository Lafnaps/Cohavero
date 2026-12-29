// UI preference is distinct from the native wire tier (Fast is often "priority").
export const codexSpeeds = ["inherit", "default", "fast", "ultrafast"] as const;
export type CodexSpeed = typeof codexSpeeds[number];
export const codexSpeedLabels: Record<CodexSpeed, string> = {
  inherit: "Session default", default: "Standard", fast: "Fast", ultrafast: "Ultrafast",
};
export function checkedCodexSpeed(engine: string, value: unknown): CodexSpeed {
  if (engine !== "codex" || typeof value !== "string" || !codexSpeeds.includes(value as CodexSpeed))
    throw Object.assign(Error("Invalid Codex speed mode"), {status: 400});
  return value as CodexSpeed;
}
export type SpeedCatalog = {status: "advertised" | "unverified" | "local"; tiers: string[]; reason?: string};
export function hasPerTurnSpeed(userAgent: unknown): boolean {
  if (typeof userAgent !== "string") return false;
  const v = userAgent.match(/^[^\s/]+\/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?:\s|$)/);
  if (!v) return false;
  const major = Number(v[1]), minor = Number(v[2]), patch = Number(v[3]), pre = v[4];
  // 0.163 and 0.164 schemas were verified. Older/unknown servers (and pre-0.163.0
  // prereleases such as 0.163.0-alpha) must not silently ignore serviceTierForTurn
  // and run at a different speed; newer prereleases (e.g. 0.178.0-alpha.5) are >= 0.163.0.
  return major > 0 || minor > 163 || (minor === 163 && (patch > 0 || !pre));
}
export function catalogTiers(model: any): string[] {
  if (!Array.isArray(model?.serviceTiers))
    throw Error("Codex catalog did not report available speed modes");
  if (model.serviceTiers.some((t: any) => !t || typeof t.id !== "string" || !t.id.trim()))
    throw Error("Invalid speed modes in Codex catalog");
  return [...new Set<string>(model.serviceTiers.map((t: any) => t.id))];
}
export function requestedTier(speed: CodexSpeed, catalog: SpeedCatalog): string | undefined {
  if (speed === "inherit") return undefined;
  if (speed === "default") return "default";
  const aliases = speed === "fast" ? ["priority", "fast"] : ["ultrafast"];
  const tier = catalog.status === "advertised" ? aliases.find(x => catalog.tiers.includes(x)) : undefined;
  if (!tier) throw Object.assign(Error(
    catalog.status === "local" ? "Fast and Ultrafast are not available for local connections" :
    `${codexSpeedLabels[speed]} is not confirmed for this model and account. Select another speed mode in chat settings.`,
  ), {status: 400});
  return tier;
}
// Constructed only before turn/start is handed to the transport. Never infer
// non-delivery from a native error, timeout or missing turn/start receipt.
export class CodexTurnNotSubmitted extends Error {
  override readonly cause?: unknown;
  readonly permanentPreSubmitRejection: boolean;
  readonly code?: string;
  readonly status?: number;
  readonly notAccepted?: boolean;
  constructor(cause: unknown) {
    super("New turn was not submitted: " + (cause instanceof Error ? cause.message : String(cause)));
    this.name = "CodexTurnNotSubmitted";
    this.cause = cause;
    this.permanentPreSubmitRejection = Boolean((cause as any)?.permanentPreSubmitRejection);
    if (typeof (cause as any)?.code === "string") this.code = (cause as any).code;
    if (typeof (cause as any)?.status === "number") this.status = (cause as any).status;
    if (typeof (cause as any)?.notAccepted === "boolean") this.notAccepted = (cause as any).notAccepted;
  }
}
