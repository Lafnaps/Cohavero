import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { chatHistory } from "../src/chat-history.ts";
import type { Config } from "../src/config.ts";
import type { Conversation } from "../src/types.ts";

const at = "2026-10-20T10:00:00.000Z";
test('public messages above 64000 characters remain complete and oversized rows have an explicit source warning',async()=>{
  const f=fixture(),text='Full message '.repeat(7000);f.add(row(text));
  const page=await chatHistory(f.cfg,f.c);assert.equal(page.messages[0].text,text);
  f.add(row('x'.repeat(3*1024*1024)));
  const partial=await chatHistory(f.cfg,f.c);assert('warning' in partial);assert.match(partial.warning,/2 MiB/);assert.equal(partial.sourceFile,f.file);
  assert.equal(partial.messages[0].text,text);
});
const row = (text: string, role = "user", timestamp = at, phase = "") => ({
  type: "response_item",
  timestamp,
  payload: {
    type: "message",
    role,
    phase,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
  },
});
function fixture(engine: "codex" | "claude" = "codex") {
  assert(process.env.AW_TEST_ROOT, "Use an isolated test root");
  const userRoot = path.join(
    process.env.AW_TEST_ROOT!,
    "history-" + randomUUID(),
  );
  const c = {
    id: randomUUID(),
    nativeId: randomUUID(),
    engine,
    profile: "." + engine + "-fixture",
    createdAt: "2026-10-21T10:00:00.000Z",
  } as Conversation;
  const file = path.join(
    userRoot,
    c.profile,
    engine === "codex" ? "sessions" : "projects",
    (engine === "codex" ? "rollout-" : "") + c.nativeId + ".jsonl",
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ type: "session_meta", payload: { id: c.nativeId } }) +
      "\n",
  );
  const add = (r: any) => fs.appendFileSync(file, JSON.stringify(r) + "\n");
  return { cfg: { userRoot } as Config, c, file, add };
}
async function all(f: ReturnType<typeof fixture>, budget?: number) {
  let cursor = "",
    pages = 0,
    messages: any[] = [];
  do {
    const page = await chatHistory(f.cfg, f.c, cursor, budget);
    messages = [...page.messages, ...messages];
    if (page.cursor) assert.notEqual(page.cursor, cursor);
    cursor = page.cursor || "";
    assert(++pages < 200, "Pagination must finish");
  } while (cursor);
  return { messages, pages };
}
test("full history pages in native order without rewriting a file or replaying web messages", async () => {
  const f = fixture();
  for (let n = 0; n < 173; n++)
    f.add(row("Message " + n, n % 2 ? "assistant" : "user"));
  f.add(row("NEW_WEB", "user", "2026-10-21T10:00:00.000Z"));
  const digest = () =>
    createHash("sha256").update(fs.readFileSync(f.file)).digest("hex");
  const before = digest(),
    data = await all(f);
  assert.equal(data.pages, 3);
  assert.deepEqual(
    data.messages.map((m) => m.text),
    Array.from({ length: 173 }, (_, n) => "Message " + n),
  );
  assert.equal(new Set(data.messages.map((m) => m.id)).size, 173);
  assert.equal(digest(), before);
});
test("bounded scan advances through giant tool records and preserves neighbouring UTF-8 messages", async () => {
  const f = fixture();
  f.add(row("Café earlier"));
  f.add({ type: "tool", data: "x".repeat(20 * 1024 * 1024) });
  f.add(row("Café later"));
  const data = await all(f, 4 * 1024 * 1024);
  assert(data.pages > 4);
  assert.deepEqual(
    data.messages.map((m) => m.text),
    ["Café earlier", "Café later"],
  );
});
test("incomplete last record is ignored, commentary/bootstrap/tools are hidden, peer envelope retained", async () => {
  const f = fixture();
  f.add(row("RUN_KIT_LAUNCH:" + "x".repeat(1500)));
  f.add(row("<environment_context>hidden"));
  f.add(row("thinking", "assistant", at, "commentary"));
  f.add(row("[AgentWorkspace message_id=x]\nVisible owner prompt"));
  f.add(
    row(
      "[Project mail " +
        randomUUID() +
        "]\nFrom: Worker-Infra; to: Coordinator; kind: note;\nAnswer",
    ),
  );
  fs.appendFileSync(f.file, JSON.stringify(row("unfinished")).slice(0, -5));
  const { messages } = await all(f);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].text, "Visible owner prompt");
  assert(messages[1].text.includes("From: Worker-Infra"));
});
test("Claude text and final answers are paged without tool traffic", async () => {
  const f = fixture("claude");
  f.add({ type: "user", timestamp: at, message: { content: "Hello" } });
  f.add({
    type: "assistant",
    timestamp: at,
    message: { content: [{ type: "text", text: "Answer" }] },
  });
  f.add({
    type: "assistant",
    timestamp: at,
    message: {
      content: [{ type: "tool_use" }, { type: "text", text: "hidden" }],
    },
  });
  assert.deepEqual(
    (await all(f)).messages.map((m) => m.text),
    ["Hello", "Answer"],
  );
});
test("cursor permits append, rejects a different chat or truncated file", async () => {
  const f = fixture();
  for (let n = 0; n < 80; n++) f.add(row(String(n)));
  const page = await chatHistory(f.cfg, f.c);
  f.add(row("Web after opening", "user", "2026-10-21T11:00:00Z"));
  const older = await chatHistory(f.cfg, f.c, page.cursor!);
  assert.equal(older.messages.length, 20);
  await assert.rejects(
    chatHistory(f.cfg, { ...f.c, id: randomUUID() }, page.cursor!),
    /History file changed/,
  );
  fs.truncateSync(f.file, 300);
  await assert.rejects(chatHistory(f.cfg, f.c, page.cursor!), /History file changed/);
});
test("invalid bindings and cursors cannot read another session", async () => {
  const f = fixture();
  f.add(row("OK"));
  await assert.rejects(
    chatHistory(f.cfg, { ...f.c, profile: "../../elsewhere" }),
    /Invalid history profile/,
  );
  await assert.rejects(chatHistory(f.cfg, f.c, "invalid"), /Invalid history cursor/);
  await assert.rejects(
    chatHistory(f.cfg, { ...f.c, nativeId: randomUUID() }),
    /Saved session file is missing/,
  );
  fs.writeFileSync(
    f.file,
    JSON.stringify({ type: "session_meta", payload: { id: randomUUID() } }) +
      "\n",
  );
  await assert.rejects(chatHistory(f.cfg, f.c), /different session/);
});
test("a new native session has no fabricated old messages", async () => {
  const f = fixture();
  assert.deepEqual(
    (await chatHistory(f.cfg, { ...f.c, nativeId: null })).messages,
    [],
  );
  f.add(row("New", "user", "2026-10-21T11:00:00Z"));
  assert.deepEqual((await all(f)).messages, []);
});
