import type { Readable } from "node:stream";

// Bound retained bytes before a newline arrives. Repeated string concatenation
// would both bypass the protocol limit and recopy an increasingly large buffer.
export function readLines(
  input: Readable,
  line: (text: string) => void,
  fail: (error: Error) => void,
  limit = 16 * 1024 * 1024,
) {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw Error("Invalid line limit");
  let parts: Buffer[] = [],
    length = 0,
    closed = false,
    skipLF = false;
  const close = () => {
    if (closed) return;
    closed = true;
    parts = [];
    length = 0;
    input.off("data", data);
    input.off("end", end);
    input.off("error", error);
    input.off("close", close);
  };
  const error = (e: Error) => {
    if (closed) return;
    close();
    fail(e);
  };
  const append = (chunk: Buffer) => {
    if (length + chunk.length > limit)
      throw Error("Control channel line length limit exceeded");
    if (chunk.length) {
      parts.push(Buffer.from(chunk));
      length += chunk.length;
    }
  };
  const emit = () => {
    const text = Buffer.concat(parts, length).toString("utf8");
    parts = [];
    length = 0;
    line(text);
  };
  const data = (chunk: Buffer | string) => {
    if (closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    try {
      let start = 0;
      for (let i = 0; i < bytes.length && !closed; i++) {
        const b = bytes[i];
        if (skipLF) {
          skipLF = false;
          if (b === 10) {
            start = i + 1;
            continue;
          }
        }
        if (b === 10 || b === 13) {
          append(bytes.subarray(start, i));
          emit();
          start = i + 1;
          skipLF = b === 13;
        }
      }
      if (!closed) append(bytes.subarray(start));
    } catch (e) {
      error(e instanceof Error ? e : Error(String(e)));
    }
  };
  const end = () => {
    try {
      if (!closed && length) emit();
    } catch (e) {
      error(e instanceof Error ? e : Error(String(e)));
    } finally {
      close();
    }
  };
  input.on("data", data).on("end", end).on("error", error).on("close", close);
  return { close };
}
