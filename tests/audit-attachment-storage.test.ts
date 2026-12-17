import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { Store } from "../src/store.ts";
import {
  attachmentName,
  receiveAttachment,
} from "../src/attachment-storage.ts";
import { safeProjectFile, listProjectFiles } from "../src/document-reader.ts";
function fixture(t: any) {
  assert(process.env.AW_TEST_ROOT);
  const work = fs.mkdtempSync(
      path.join(process.env.AW_TEST_ROOT, "attachment-"),
    ),
    store = new Store(":memory:");
  t.after(() => store.close());
  return {
    work,
    store,
    entries: () =>
      fs.existsSync(path.join(work, "attachments"))
        ? fs.readdirSync(path.join(work, "attachments"))
        : [],
  };
}
test("streamed attachment bytes and SHA correspond to the bytes actually stored", async (t) => {
  const f = fixture(t),
    bytes = Buffer.from("Verification Café\n".repeat(1000)),
    a = await receiveAttachment(
      f.store,
      f.work,
      "fixture.txt",
      "text/plain",
      100000,
      Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]),
    );
  assert.deepEqual(fs.readFileSync(a.path), bytes);
  assert.equal(a.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(a.size, bytes.length);
  assert.deepEqual(f.store.attachment(a.id), a);
});
for (const mode of ["source-error", "oversize", "database-error"])
  test(
    "failed attachment cleanup preserves prior files: " + mode,
    async (t) => {
      const f = fixture(t),
        good = await receiveAttachment(
          f.store,
          f.work,
          "good.txt",
          "text/plain",
          20,
          Readable.from([Buffer.from("good")]),
        );
      const before = f.entries();
      if (mode === "database-error")
        f.store.db.exec(
          "CREATE TRIGGER reject_attachment BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT,'fixture insert failure'); END;",
        );
      async function* source() {
        yield Buffer.from("some bytes");
        if (mode === "source-error") throw Error("fixture source failure");
        yield Buffer.from("more");
      }
      await assert.rejects(
        receiveAttachment(
          f.store,
          f.work,
          "partial.txt",
          "text/plain",
          mode === "oversize" ? 5 : 100,
          source(),
        ),
      );
      assert.deepEqual(f.entries(), before);
      assert.equal(fs.readFileSync(good.path, "utf8"), "good");
      assert.deepEqual(f.store.attachment(good.id), good);
    },
  );
test("attachment cleanup refuses a replacement directory and preserves unknown files", async (t) => {
  const f = fixture(t);
  let replacement = "",
    moved = "";
  const store = {
    addAttachment(a: any) {
      const dir = path.dirname(a.path);
      moved = dir + "-moved";
      fs.renameSync(dir, moved);
      fs.mkdirSync(dir);
      replacement = path.join(dir, "owner.txt");
      fs.writeFileSync(replacement, "preserve replacement");
      throw Error("fixture replaced directory");
    },
  };
  await assert.rejects(
    receiveAttachment(
      store,
      f.work,
      "partial.txt",
      "text/plain",
      100,
      Readable.from([Buffer.from("data")]),
    ),
  );
  assert.equal(fs.readFileSync(replacement, "utf8"), "preserve replacement");
  assert.equal(
    fs.readFileSync(path.join(moved, "partial.txt"), "utf8"),
    "data",
  );
});
test("attachment cleanup refuses a replacement inode inside its own directory", async (t) => {
  const f = fixture(t);
  let replacement = "",
    saved = "";
  const store = {
    addAttachment(a: any) {
      saved = a.path + ".saved";
      fs.renameSync(a.path, saved);
      replacement = a.path;
      fs.writeFileSync(replacement, "new file");
      throw Error("fixture replaced inode");
    },
  };
  await assert.rejects(
    receiveAttachment(
      store,
      f.work,
      "partial.txt",
      "text/plain",
      100,
      Readable.from([Buffer.from("original")]),
    ),
  );
  assert.equal(fs.readFileSync(replacement, "utf8"), "new file");
  assert.equal(fs.readFileSync(saved, "utf8"), "original");
});
test("Windows reserved and dot names are rejected before any storage is created", async (t) => {
  const f = fixture(t);
  for (const name of [
    ".",
    "..",
    "CON",
    "CON.txt",
    "NUL",
    "aux.log",
    "COM1",
    "LPT2.txt",
    "trailing.",
    "trailing ",
  ]) {
    assert.throws(() => attachmentName(name));
    await assert.rejects(
      receiveAttachment(
        f.store,
        f.work,
        name,
        "text/plain",
        50,
        Readable.from([Buffer.from("x")]),
      ),
    );
  }
  assert.deepEqual(f.entries(), []);
  assert.equal(attachmentName("report.txt"), "report.txt");
  assert.equal(attachmentName("C:\\fakepath\\report.txt"), "report.txt");
});
test("project preview and listing protect private directory contents and their aliases", (t) => {
  const f = fixture(t);
  for (const dir of [
    "secrets",
    "Secret",
    "credentials",
    ".codex-test1",
    ".claude",
  ]) {
    fs.mkdirSync(path.join(f.work, dir));
    fs.writeFileSync(path.join(f.work, dir, "marker.txt"), "synthetic");
    assert.throws(() => safeProjectFile(f.work, dir + "/marker.txt"));
  }
  fs.symlinkSync(
    path.join(f.work, "secrets"),
    path.join(f.work, "alias"),
    "junction",
  );
  assert.throws(() => safeProjectFile(f.work, "alias/marker.txt"));
  assert.deepEqual(listProjectFiles(f.work).files, []);
});
