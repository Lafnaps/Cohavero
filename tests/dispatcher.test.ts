import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { Store } from "../src/store.ts";
import { Dispatcher } from "../src/dispatcher.ts";
import type { Config } from "../src/config.ts";
import type { EntitySpec } from "../src/types.ts";

function fixture(options: any = {}) {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), "dispatcher-"));
  const projectId = randomUUID();
  const cfg = { projects: path.join(root, "projects"), ...options } as Config;
  const spec = { project: projectId, entity: "Infra-Lane" } as EntitySpec;
  const store = new Store(path.join(root, "store.sqlite"));
  const hooks = { specs: () => [spec], changed() {} };
  const dispatcher = new Dispatcher(cfg, store, hooks);
  return { root, projectId, cfg, spec, store, dispatcher, hooks };
}

test("autoDispatch toggle persists across restart and locks cutoffWorkRowId at enable time", (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  try {
    assert.equal(f.dispatcher.autoDispatchState().enabled, false);
    const enabled = f.dispatcher.setAutoDispatch(true);
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.cutoffWorkRowId, 0);
    assert(enabled.since > 0);
    const time = f.dispatcher.activatedAt;
    f.store.close();

    const restored = new Store(path.join(f.root, "store.sqlite"));
    try {
      const d = new Dispatcher(f.cfg, restored, f.hooks);
      assert.equal(d.activatedAt, time);
      assert.equal(d.autoDispatchState().enabled, true);
      assert.equal(d.autoDispatchState().cutoffWorkRowId, 0);
      const disabled = d.setAutoDispatch(false);
      assert.equal(disabled.enabled, false);
    } finally {
      restored.close();
    }
  } finally {
    try { f.store.close(); } catch {}
  }
});

test("tick stays read-only, handles stop, and recovers from catalog failure", async (t) => {
  const f = fixture();
  t.after(() => { try { f.store.close(); } catch {} fs.rmSync(f.root, { recursive: true, force: true }); });
  await f.dispatcher.tick();
  assert.equal(f.dispatcher.list().length, 1);
  assert.equal(f.dispatcher.list()[0].state, "paused");
  f.dispatcher.setAutoDispatch(true);
  await f.dispatcher.tick();
  assert.equal(f.dispatcher.list()[0].state, "auto");
  assert.equal(f.store.conversations().length, 0);

  f.hooks.specs = () => { throw Error("Catalog unavailable"); };
  await f.dispatcher.tick();
  assert.equal(f.dispatcher.error, "Catalog unavailable");

  f.hooks.specs = () => [f.spec];
  await f.dispatcher.tick();
  assert.equal(f.dispatcher.error, "");
  assert.equal(f.dispatcher.list().length, 1);

  await f.dispatcher.stop();
  assert.equal(f.dispatcher.stopped, true);
  await f.dispatcher.tick();
  assert.equal(f.store.conversations().length, 0);
});
