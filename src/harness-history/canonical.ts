export function fail(message: string, status = 409): never {
  throw Object.assign(new Error(message), {status});
}

export function canonical(value: unknown): string {
  function ordered(v: unknown): unknown {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (Array.isArray(v)) return v.map(ordered);
    if (v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null))
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, ordered((v as Record<string, unknown>)[k])]));
    return fail('Non-JSON value in history payload', 400);
  }
  return JSON.stringify(ordered(value));
}
