import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { Store } from "../src/store.ts";
import { chatProgress } from "../src/chat-progress.ts";
import { chatHistory, progressRecords } from "../src/chat-history.ts";
import { progressOrder } from "../src/progress-order.ts";
import { mergePublicProgress } from '../src/public-progress.ts';

function fixture(engine: "codex" | "claude" = "codex") {
  assert(process.env.AW_TEST_ROOT);
  const root = path.join(process.env.AW_TEST_ROOT!, "progress-" + randomUUID());
  fs.mkdirSync(root, { recursive: true });
  const cfg: any = { runtime: root, userRoot: root + "/profiles" };
  const db = new Store(root + "/workspace.sqlite");
  const c = db.create({
    engine,
    profile: "." + engine + "-fixture",
    cwd: root,
    nativeId: randomUUID(),
    createdAt: "2026-10-21T10:00:00.000Z",
  });
  const file = path.join(
    cfg.userRoot,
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
  const add = (row: any) => fs.appendFileSync(file, JSON.stringify(row) + "\n");
  const msg = (n: number, text = "Step " + n) => ({
    type: "response_item",
    timestamp: new Date(Date.parse(c.createdAt) + 1000 * (n + 1)).toISOString(),
    payload: {
      id: "msg_" + n,
      type: "message",
      role: "assistant",
      phase: "commentary",
      content: [{ type: "output_text", text }],
    },
  });
  return { cfg, db, c, file, add, msg };
}
async function all(f: ReturnType<typeof fixture>) {
  let cursor = "",
    seen = new Map<string, any>(),
    pages = 0;
  do {
    const page = await chatProgress(f.cfg, f.c.id, cursor);
    for (const e of page.entries) seen.set(e.id, mergePublicProgress(seen.get(e.id), e));
    assert(++pages < 50);
    assert(!page.cursor || page.cursor !== cursor);
    cursor = page.cursor || "";
  } while (cursor);
  return [...seen.values()].sort(progressOrder);
}
test("durable progress survives event pruning, pages fully and joins native IDs once", async () => {
  const f = fixture();
  for (let n = 0; n < 173; n++) {
    const r = f.msg(n);
    f.add(r);
    f.db.reply(
      f.c.id,
      "native-msg_" + n,
      r.payload.content[0].text,
      "commentary",
    );
    f.db.patchMessage("native-msg_" + n, { createdAt: r.timestamp });
    f.db.event(f.c.id, "progress", "Work progress", {
      text: r.payload.content[0].text,
    });
  }
  for (let n = 0; n < 2300; n++) f.db.event(f.c.id, "native", "Noise", { n });
  f.db.pruneActivity();
  assert.equal(
    f.db.events(f.c.id, 0, 4000).filter((e) => e.type === "progress").length,
    0,
  );
  f.db.close();
  const hash = (p: string) =>
    createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const before = [hash(f.file), hash(f.cfg.runtime + "/workspace.sqlite")];
  const entries = await all(f);
  assert.equal(entries.length, 173);
  assert.equal(entries[0].text, "Step 0");
  assert.equal(entries.at(-1)?.text, "Step 172");
  assert.deepEqual(
    [hash(f.file), hash(f.cfg.runtime + "/workspace.sqlite")],
    before,
  );
});
test("identical sentences with distinct IDs and times remain separate; append is visible", async () => {
  const f = fixture();
  f.add(f.msg(0, "Checking"));
  f.add(f.msg(1, "Checking"));
  f.db.close();
  assert.equal((await all(f)).length, 2);
  f.add(f.msg(2, "Checking"));
  assert.equal((await all(f)).length, 3);
});
test("Claude tool_use stop reason, mixed content and separate blocks expose only public commentary", async () => {
  const f = fixture("claude");
  const base = {
    type: "assistant",
    uuid: "claude-one",
    timestamp: "2026-10-21T10:01:00Z",
    message: {
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "Checking" },
        { type: "thinking", thinking: "PRIVATE" },
        { type: "text", text: "Checking" },
      ],
    },
  };
  f.add(base);
  f.add({
    ...base,
    uuid: "claude-two",
    timestamp: "2026-10-21T10:02:00Z",
    message: {
      content: [
        { type: "text", text: "Another step" },
        { type: "tool_use", input: { secret: "PRIVATE" } },
      ],
    },
  });
  f.add({
    ...base,
    uuid: "final",
    message: {
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Final" }],
    },
  });
  f.db.close();
  const entries = await all(f);
  assert.equal(entries.length, 3);
  assert.equal(new Set(entries.map((e) => e.id)).size, 3);
  assert(!JSON.stringify(entries).includes("PRIVATE"));
  assert(!JSON.stringify(entries).includes("Final"));
  assert.equal(
    progressRecords({
      type: "assistant",
      message: { content: [{ type: "thinking", thinking: "PRIVATE" }] },
    }).length,
    0,
  );
});
test("missing native profile returns visible warning and durable SQLite fallback, with paging", async () => {
  const f = fixture();
  for (let n = 0; n < 73; n++)
    f.db.reply(f.c.id, "fallback-" + n, "DB step " + n, "commentary");
  f.db.close();
  fs.renameSync(f.file, f.file + ".moved");
  const first = await chatProgress(f.cfg, f.c.id);
  assert(first.warning);
  assert(first.hasMore);
  assert.equal((await all(f)).length, 73);
});
test("progress is scoped to the current chat and rejects a foreign cursor", async () => {
  const f = fixture();
  f.add({ ...f.msg(0), timestamp: "2026-10-20T00:00:00Z" });
  for (let n = 1; n < 70; n++) f.add(f.msg(n));
  const other = f.db.create({
    engine: "codex",
    profile: ".codex-fixture",
    cwd: f.cfg.runtime,
  });
  f.db.close();
  assert.equal((await all(f)).length, 69);
  const page = await chatProgress(f.cfg, f.c.id);
  assert(page.cursor);
  await assert.rejects(
    () => chatProgress(f.cfg, other.id, page.cursor!),
    /cursor/i,
  );
  const history = await chatHistory(f.cfg, f.c, "", undefined, "history");
  assert.equal(history.messages.length, 0);
});
test("anonymous repeated Claude blocks keep distinct stable record IDs", async () => {
  const f = fixture("claude");
  f.add({
    type: "assistant",
    timestamp: "2026-10-21T10:01:00Z",
    message: {
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "Repeat" },
        { type: "text", text: "Repeat" },
      ],
    },
  });
  f.db.close();
  const entries = await all(f);
  assert.equal(entries.length, 2);
  assert.notEqual(entries[0].id, entries[1].id);
  assert.deepEqual(
    (await all(f)).map((e) => e.id),
    entries.map((e) => e.id),
  );
});

test("anonymous native records never discard unrelated durable database entries", async () => {
  const f = fixture();
  for (let n = 0; n < 73; n++)
    f.db.reply(f.c.id, "db-" + n, "DB " + n, "commentary");
  const r = f.msg(0);
  delete (r.payload as any).id;
  f.add(r);
  f.db.close();
  assert.equal((await all(f)).length, 74);
});

test("Claude text and tool blocks in separate rows of the same message remain progress", async () => {
  const f = fixture("claude");
  f.add({
    type: "assistant",
    uuid: "text-row",
    timestamp: "2026-10-21T10:01:00Z",
    message: {
      id: "msg-split",
      stop_reason: null,
      content: [{ type: "text", text: "Checking separate blocks" }],
    },
  });
  f.add({
    type: "assistant",
    uuid: "tool-row",
    timestamp: "2026-10-21T10:01:01Z",
    message: {
      id: "msg-split",
      stop_reason: null,
      content: [
        { type: "tool_use", name: "shell", input: { hidden: "PRIVATE" } },
      ],
    },
  });
  f.db.close();
  const entries = await all(f);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "Checking separate blocks");
});

test("older cursor survives a transient native read failure and can be retried", async () => {
  const f = fixture();
  for (let n = 0; n < 130; n++) f.add(f.msg(n));
  f.db.close();
  const page = await chatProgress(f.cfg, f.c.id);
  assert(page.cursor);
  fs.renameSync(f.file, f.file + ".offline");
  await assert.rejects(() => chatProgress(f.cfg, f.c.id, page.cursor!));
  fs.renameSync(f.file + ".offline", f.file);
  const next = await chatProgress(f.cfg, f.c.id, page.cursor!);
  assert(next.entries.length);
  assert.equal((await all(f)).length, 130);
});

test("important errors and recovery notices remain dated and readable after pruning", async () => {
  const f = fixture();
  f.db.event(f.c.id, "mail_error", "Delivery error", {
    message: "Delivery failed",
  });
  f.db.event(f.c.id, "recovery", "Recovery", {
    summary: "Connection restored",
  });
  for (let n = 0; n < 2100; n++) f.db.event(f.c.id, "native", "noise");
  f.db.pruneActivity();
  f.db.close();
  const entries = await all(f);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, "error");
  assert(entries.every((e) => Number.isFinite(Date.parse(e.createdAt))));
});

test("Claude blocks with identical timestamps retain numeric block order", async () => {
  const f = fixture("claude");
  f.add({
    type: "assistant",
    uuid: "block-order",
    timestamp: "2026-10-21T10:01:00Z",
    message: {
      stop_reason: "tool_use",
      content: Array.from({ length: 11 }, (_, n) => ({
        type: "text",
        text: "STEP_" + n,
      })),
    },
  });
  f.db.close();
  assert.deepEqual(
    (await all(f)).map((e) => e.text),
    Array.from({ length: 11 }, (_, n) => "STEP_" + n),
  );
});

test("split Claude tool context survives the sixty-record page boundary", async () => {
  const f = fixture("claude");
  for (const [n, type] of ["text", "text", "tool_use"].entries())
    f.add({
      type: "assistant",
      uuid: "split-" + n,
      timestamp: "2026-10-21T10:01:00Z",
      message: {
        id: "split-group",
        stop_reason: null,
        content: [
          type === "text" ? { type, text: "Split " + n } : { type, input: {} },
        ],
      },
    });
  for (let n = 0; n < 59; n++)
    f.add({
      type: "assistant",
      uuid: "later-" + n,
      timestamp: "2026-10-21T10:02:00Z",
      message: {
        stop_reason: "tool_use",
        content: [{ type: "text", text: "Later " + n }],
      },
    });
  f.db.close();
  const entries = await all(f);
  assert.equal(entries.length, 61);
  assert(entries.some((e) => e.text === "Split 0"));
  assert(entries.some((e) => e.text === "Split 1"));
});

test("database progress text is bounded before leaving SQLite", async () => {
  const f = fixture();
  f.db.reply(f.c.id, "large-comment", "X".repeat(200000), "commentary");
  f.db.close();
  const page = await chatProgress(f.cfg, f.c.id);
  assert.equal(page.entries[0].text.length, 64000);
  assert.equal(page.entries[0].truncated,true);
  assert.equal(page.entries[0].fullText,`/api/conversations/${f.c.id}/message-text/large-comment`);
});

test('public journal includes helper results and scoped reports, but not primary finals or user messages', async () => {
  const f=fixture();
  f.db.reply(f.c.id,'helper-result','Reviewed the change','completed');
  f.db.patchMessage('helper-result',{authorKind:'child',nativeTurnId:'child-turn',taskId:'task-one'});
  f.db.reply(f.c.id,'primary-final','Owner-facing result','completed');
  f.db.patchMessage('primary-final',{authorKind:'primary',nativeTurnId:'owner-turn',taskId:'task-one'});
  f.db.enqueue(f.c.id,randomUUID(),'Owner request',[]);
  f.db.event(f.c.id,'task','Task report',{summary:'Verified',taskId:'task-one',turnId:'owner-turn'});
  f.db.event(f.c.id,'error','Failure',{message:'Action failed',taskId:'task-one',turnId:'owner-turn'});
  f.db.close();
  const rows=await all(f);
  assert.equal(rows.length,3);
  const helper=rows.find(e=>e.id==='helper-result');
  assert.equal(helper.status,'completed');assert.equal(helper.authorKind,'child');
  assert.equal(helper.nativeTurnId,'child-turn');assert.equal(helper.taskId,'task-one');
  assert.equal(rows.filter(e=>e.role==='system').length,2);
  assert(rows.filter(e=>e.role==='system').every(e=>e.taskId==='task-one'&&e.nativeTurnId==='owner-turn'));
  assert(rows.some(e=>e.kind==='error'));
  assert(!rows.some(e=>e.id==='primary-final'));
});

test('joining native commentary keeps durable scope, attachments and bounded page coverage', async () => {
  const f=fixture();
  for(let n=0;n<73;n++) {
    const item=f.msg(n);f.add(item);
    f.db.reply(f.c.id,'native-msg_'+n,'Streaming text','commentary');
    f.db.patchMessage('native-msg_'+n,{taskId:'task-one',nativeTurnId:'owner-turn',authorKind:'primary',createdAt:item.timestamp,attachments:n===0?['file-one']:[]});
    f.db.reply(f.c.id,'child-result-'+n,'Helper '+n,'completed');
    f.db.patchMessage('child-result-'+n,{authorKind:'child',taskId:'task-one',nativeTurnId:'child-turn-'+n});
  }
  f.db.close();
  const rows=await all(f);
  assert.equal(rows.length,146);assert.equal(new Set(rows.map(e=>e.id)).size,146);
  const row=rows.find(e=>e.id==='native-msg_0');
  assert.equal(row.text,'Step 0');assert.equal(row.source,'native');
  assert.equal(row.taskId,'task-one');assert.equal(row.nativeTurnId,'owner-turn');
  assert.equal(row.authorKind,'primary');assert.equal(row.attachmentCount,1);
});

test('journal-only messages preserve errors and questions when timeline pages do not contain them',async()=>{
  const f=fixture();
  f.db.reply(f.c.id,'assistant-question','Which option?','commentary');
  f.db.patchMessage('assistant-question',{kind:'question'} as any);
  f.db.reply(f.c.id,'assistant-error','Action failed','commentary');
  f.db.patchMessage('assistant-error',{kind:'error'} as any);
  f.db.reply(f.c.id,'system-notice','Recovering','commentary');
  f.db.patchMessage('system-notice',{role:'system',kind:'notice'} as any);
  f.db.close();
  const rows=await all(f);
  assert.equal(rows.find(e=>e.id==='assistant-question')?.kind,'question');
  assert.equal(rows.find(e=>e.id==='assistant-error')?.kind,'error');
  assert.equal(rows.find(e=>e.id==='system-notice')?.role,'system');
});
