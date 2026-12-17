export const effortLevels = (engine: string) => engine === "claude"
  ? ["low", "medium", "high", "xhigh", "max"]
  : ["low", "medium", "high", "xhigh", "max", "ultra"];
export function checkedEffort(engine: string, value: unknown) {
  // Gemini values are native config-option IDs, not a Codex/Claude suffix list.
  if(engine==="gemini" && typeof value==="string" && !!value && value.length<=240 && !/[\x00-\x1f]/.test(value))return value;
  if (typeof value !== "string" || !effortLevels(engine).includes(value))
    throw Object.assign(Error("Invalid effort level for engine"), {status:400});
  return value;
}
