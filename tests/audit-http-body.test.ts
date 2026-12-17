import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { body, failure, json } from "../src/http.ts";
const request = (s: string | Buffer) => Readable.from([Buffer.from(s)]) as any;
for (const value of ["null", "[]", "17", "true", '"text"'])
  test("JSON API rejects a non-object body: " + value, async () => {
    await assert.rejects(body(request(value)), (e: any) => e.status === 400);
  });
test("JSON API preserves empty and object bodies", async () => {
  assert.deepEqual(await body(request("")), {});
  assert.deepEqual(await body(request('{"text":"café","a":[1]}')), {
    text: "café",
    a: [1],
  });
});
test("JSON API rejects malformed JSON with a stable 400", async () => {
  await assert.rejects(body(request("{")), (e: any) => e.status === 400);
});
test("JSON API does not replace invalid UTF-8 with changed owner text", async () => {
  await assert.rejects(
    body(request(Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]))),
    (e: any) => e.status === 400,
  );
});
test("failure handles thrown null, strings and invalid HTTP status without throwing again", () => {
  for (const error of [
    null,
    undefined,
    "fixture error",
    { status: 7, message: "bad status" },
    { status: "oops" },
    { status: NaN },
    { message: { bad: true } },
  ]) {
    let status = 0,
      data = "";
    const res = {
      headersSent: false,
      writeHead(s: number) {
        status = s;
        assert(s >= 400 && s <= 599 && Number.isInteger(s));
      },
      end(s: string) {
        data = s;
      },
    };
    assert.doesNotThrow(() => failure(res as any, error));
    assert.equal(status, 400);
    assert.equal(typeof JSON.parse(data).error, "string");
  }
});
test("oversized chunked JSON returns a readable 413 and the server remains usable", async () => {
  const server = http.createServer(async (req, res) => {
    try {
      json(res, 200, await body(req, 32));
    } catch (e) {
      failure(res, e);
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  try {
    const result = await new Promise<any>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          headers: { "Transfer-Encoding": "chunked" },
        },
        (res) => {
          let data = "";
          res.on("data", (b) => (data += b));
          res.on("end", () => resolve({ status: res.statusCode, data }));
          res.on("error", reject);
        },
      );
      req.setTimeout(2000, () => req.destroy(Error("fixture request timeout")));
      req.on("error", reject);
      req.write('{"text":"');
      req.end("a".repeat(64) + '"}');
    });
    assert.equal(result.status, 413);
    assert.equal(typeof JSON.parse(result.data).error, "string");
    const ok = await fetch(`http://127.0.0.1:${port}`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), {});
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
