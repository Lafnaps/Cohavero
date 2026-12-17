import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { readLines } from "../src/line-reader.ts";

test("service line framing preserves split UTF-8, CRLF, empty lines and final unterminated text", async () => {
  const input = new PassThrough(),
    lines: string[] = [],
    errors: Error[] = [];
  readLines(
    input,
    (s) => lines.push(s),
    (e) => errors.push(e),
    100,
  );
  const bytes = Buffer.from("é🙂\r\n\nlast");
  for (const byte of bytes) input.write(Buffer.from([byte]));
  input.end();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(lines, ["é🙂", "", "last"]);
  assert.deepEqual(errors, []);
  assert.equal(input.listenerCount("data"), 0);
});
test("line limit is per record, accepts exact limit, and counts bytes rather than characters", () => {
  const input = new PassThrough(),
    lines: string[] = [],
    errors: Error[] = [];
  readLines(
    input,
    (s) => lines.push(s),
    (e) => errors.push(e),
    4,
  );
  input.write("1234\n1234\n");
  input.write("ééé");
  assert.deepEqual(lines, ["1234", "1234"]);
  assert.equal(errors.length, 1);
  input.write("\nignored\n");
  assert.equal(lines.length, 2);
  assert.equal(errors.length, 1);
});
test("line callback failure and explicit close release framing and stop delivery", () => {
  const input = new PassThrough();
  let delivered = 0,
    errors = 0;
  const r = readLines(
    input,
    () => {
      delivered++;
      throw Error("consumer failure");
    },
    () => errors++,
  );
  input.write("one\ntwo\n");
  assert.equal(delivered, 1);
  assert.equal(errors, 1);
  r.close();
  r.close();
  assert.equal(input.listenerCount("data"), 0);
  const next = new PassThrough(),
    reader = readLines(
      next,
      () => delivered++,
      () => errors++,
    );
  next.write("partial");
  reader.close();
  next.end("\n");
  assert.equal(delivered, 1);
  assert.equal(errors, 1);
});
