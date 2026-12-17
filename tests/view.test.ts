import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.ts";
import { RefreshQueue } from "../ui/refresh.ts";

test("history pages retain public commentary in insertion order without duplicates", () => {
  const s = new Store(":memory:");
  try {
    const c = s.create({ engine: "codex", profile: "fixture", cwd: "." });
    const other = s.create({ engine: "codex", profile: "fixture", cwd: "." });
    for (let n = 0; n < 155; n++) {
      s.reply(
        c.id,
        "message-" + n,
        "text " + n,
        n % 5 === 0 ? "commentary" : "completed",
      );
      s.reply(other.id, "other-" + n, "foreign");
    }
    const tail = s.messagePage(c.id);
    assert.equal(tail.messages.length, 60);
    assert.equal(tail.hasMore, true);
    const older = s.messagePage(c.id, tail.oldestCursor);
    const first = s.messagePage(c.id, older.oldestCursor);
    assert.equal(first.hasMore, false);
    const all = [...first.messages, ...older.messages, ...tail.messages];
    assert.deepEqual(
      all.map((m) => m.id),
      s.messages(c.id).map((m) => m.id),
    );
    assert.equal(new Set(all.map((m) => m.id)).size, 155);
    s.patchMessage(all[0].id, { text: "updated old message" });
    s.reply(c.id, "new-message", "new");
    const visible = s.messagePage(c.id, 0, first.oldestCursor);
    assert.equal(visible.messages[0].text, "updated old message");
    assert.equal(visible.messages.at(-1).text, "new");
    assert.throws(() => s.messagePage(c.id, NaN));
    assert.throws(() => s.messagePage(c.id, -1));
    s.event(c.id, "tool", "Hidden", { raw: "x".repeat(32000) });
    s.event(c.id, "question", "Owner input", { requestId: "r1" });
    for (let n = 0; n < 25; n++)
      s.event(c.id, "question", "Closed", { requestId: "closed-" + n });
    const summary = s.activitySummary(c.id, ["r1"]);
    assert.equal(summary.count, 27);
    assert.equal(summary.questions.length, 1);
    assert(!JSON.stringify(summary).includes("raw"));
  } finally {
    s.close();
  }
});

const sleep = (n: number) => new Promise((r) => setTimeout(r, n));
test("refresh queue coalesces events, serializes requests and catches up after hidden tab", async () => {
  let visible = true,
    active = 0,
    peak = 0;
  const calls: any[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const q = new RefreshQueue(
    async (work) => {
      active++;
      peak = Math.max(peak, active);
      calls.push(work);
      if (calls.length === 1) await gate;
      active--;
    },
    () => visible,
    5,
  );
  try {
    for (let n = 0; n < 100; n++) q.request({ detail: true });
    await sleep(30);
    assert.equal(calls.length, 1);
    for (let n = 0; n < 100; n++) q.request({ list: true });
    await sleep(20);
    assert.equal(calls.length, 1);
    release();
    await sleep(40);
    assert.equal(calls.length, 2);
    assert.equal(peak, 1);
    assert.deepEqual(calls, [
      { list: false, detail: true },
      { list: true, detail: false },
    ]);
    visible = false;
    q.request({ detail: true });
    await sleep(30);
    assert.equal(calls.length, 2);
    visible = true;
    q.request({ list: true }, true);
    await sleep(30);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], { list: true, detail: true });
    q.dispose();
    q.request();
    await sleep(20);
    assert.equal(calls.length, 3);
  } finally {
    release();
    q.dispose();
  }
});
