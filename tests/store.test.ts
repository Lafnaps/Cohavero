import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.ts";
test("durable message intent is idempotent and conflicting replay is rejected", () => {
  const dir = fs.mkdtempSync(
    path.join(process.env.AW_TEST_ROOT || os.tmpdir(), "aw-store-"),
  );
  const file = path.join(dir, "test.sqlite");
  let s = new Store(file);
  const c = s.create({ engine: "codex", profile: "fixture", cwd: dir });
  assert.equal(
    s.enqueue(c.id, "message-unique-123", "Message text", []).duplicate,
    false,
  );
  assert.equal(
    s.enqueue(c.id, "message-unique-123", "Message text", []).duplicate,
    true,
  );
  assert.throws(() =>
    s.enqueue(c.id, "message-unique-123", "Different text", []),
  );
  s.close();
  s = new Store(file);
  assert.equal(s.messages(c.id).length, 1);
  assert.equal(s.messages(c.id)[0].status, "queued");
  s.close();
});
test("attachments must be durable before a message can reference them", () => {
  const dir = fs.mkdtempSync(
    path.join(process.env.AW_TEST_ROOT || os.tmpdir(), "aw-store-"),
  );
  const s = new Store(path.join(dir, "test.sqlite"));
  const c = s.create({ engine: "codex", profile: "fixture", cwd: dir });
  assert.throws(() => s.enqueue(c.id, "message-unique-234", "", ["missing"]));
  assert.equal(s.messages(c.id).length, 0);
  s.close();
});
test("SQLite online backup restores accepted intentions and event cursors", async () => {
  const dir = fs.mkdtempSync(
    path.join(process.env.AW_TEST_ROOT || os.tmpdir(), "aw-store-"),
  );
  const s = new Store(path.join(dir, "source.sqlite"));
  const c = s.create({ engine: "codex", profile: "fixture", cwd: dir });
  s.enqueue(c.id, "message-unique-345", "Do not repeat", []);
  s.event(c.id, "state", "Accepted");
  await s.snapshot(path.join(dir, "backup.sqlite"));
  const restored = new Store(path.join(dir, "backup.sqlite"));
  assert.equal(restored.messages(c.id)[0].text, "Do not repeat");
  assert.equal(restored.events(c.id)[0].seq, 1);
  restored.close();
  s.close();
});
