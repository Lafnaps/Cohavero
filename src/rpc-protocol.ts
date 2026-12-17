// Validate the envelope before consumers inspect it. Result payloads remain
// method-specific: null, scalars and arrays can all be legitimate JSON results.
export function parseRpcMessage(data: unknown): any {
  const invalid = (part: string) =>
    new Error("Invalid RPC message: " + part);
  if (typeof data !== "string") throw invalid("expected string");
  if (data.length > 16 * 1024 * 1024) throw invalid("message exceeds 16 MiB");
  let value: any;
  try {
    value = JSON.parse(data);
  } catch {
    throw invalid("JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid("expected object");
  if (Object.hasOwn(value, "jsonrpc") && value.jsonrpc !== "2.0")
    throw invalid("version");
  const hasResult = Object.hasOwn(value, "result"),
    hasError = Object.hasOwn(value, "error");
  if (Object.hasOwn(value, "method")) {
    if (
      typeof value.method !== "string" ||
      !value.method ||
      hasResult ||
      hasError
    )
      throw invalid("method");
    if (
      Object.hasOwn(value, "id") &&
      typeof value.id !== "string" &&
      !Number.isSafeInteger(value.id)
    )
      throw invalid("request ID");
    if (
      Object.hasOwn(value, "params") &&
      (!value.params || typeof value.params !== "object")
    )
      throw invalid("params");
    return value;
  }
  // This client sends numeric IDs. Strings and fractions must not be mistaken
  // for a successful acknowledgement, nor leave a waiter until its timeout.
  if (!Number.isSafeInteger(value.id)) throw invalid("response ID");
  if (hasResult === hasError)
    throw invalid("expected exactly one of result or error");
  if (
    hasError &&
    (!value.error ||
      typeof value.error !== "object" ||
      Array.isArray(value.error) ||
      !Number.isSafeInteger(value.error.code) ||
      typeof value.error.message !== "string")
  )
    throw invalid("error");
  return value;
}
