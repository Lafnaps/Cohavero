import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.ts";
import { WorkspaceMail } from "../src/workspace-mail.ts";
import { OwnerTasks } from "../src/owner-tasks.ts";
import { handleManagerChatRoute } from "../src/manager-chat-routes.ts";
import { LaneRuntime } from "../src/lane-runtime.ts";
import { createTestManagerContext } from "./manager-test-context.ts";

function fixture() {
  const store = new Store(":memory:"),
    mail = new WorkspaceMail(store),
    tasks = new OwnerTasks(store, mail);
  const c = store.create({
    engine: "codex",
    profile: "fixture-profile",
    cwd: ".",
    nativeId: "root-native",
    model: "synthetic-model",
    effort: "ultra",
    status: "paused_by_owner",
    autoContinue: true,
    pool: ["fixture-pool-profile"],
  });
  store.enqueue(c.id, "uncertain-owner-input", "Synthetic correction requiring review", [], {
    deliveryMode: "immediate",
  });
  store.patchMessage("uncertain-owner-input", {
    status: "steer_uncertain",
    nativeTurnId: "previous-child-turn",
  });
  tasks.bind(c.id, "uncertain-owner-input");
  store.enqueue(c.id, "queued-owner-input", "Preserved queued input", [], {
    deliveryMode: "after_step",
  });
  store.enqueue(c.id, "deferred-owner-input", "Preserved deferred input", [], {
    deliveryMode: "after_step",
  });
  store.enqueue(c.id, "accepted-owner-input", "Already accepted root input", []);
  store.patchMessage("accepted-owner-input", { status: "accepted", nativeTurnId: "root-turn" });
  const other = store.create({
    engine: "codex",
    profile: "other-fixture-profile",
    cwd: ".",
    nativeId: "other-native",
    model: "other-synthetic-model",
    effort: "ultra",
    status: "paused_by_owner",
  });
  store.enqueue(other.id, "foreign-owner-input", "Another chat's uncertain correction", []);
  store.patchMessage("foreign-owner-input", {
    status: "steer_uncertain",
    nativeTurnId: "other-turn",
  });

  const calls = { native: 0, enqueue: 0, recovery: 0, notify: 0 };
  const forbidden = (kind: keyof typeof calls) => () => {
    calls[kind]++;
    throw Error("Manual review must not perform " + kind);
  };
  const agent: any = {
    send: forbidden("native"),
    steer: forbidden("native"),
    read: forbidden("native"),
    interrupt: forbidden("native"),
    call: forbidden("native"),
  };
  // The route may update the existing receipt, but must not create a new intent.
  store.enqueue = forbidden("enqueue") as unknown as typeof store.enqueue;

  const review = async (id = "uncertain-owner-input") => {
    let status = 0,
      payload = "";
    const res: any = {
      writeHead(code: number) {
        status = code;
      },
      setHeader() {},
      end(chunk?: string) {
        if (chunk) payload += String(chunk);
      },
    };
    const url = new URL(`http://127.0.0.1/api/conversations/${c.id}/steer-reviewed`);
    const lanes = new LaneRuntime();
    lanes.setAgent(c.id, agent as any);
    await handleManagerChatRoute(
      { method: "POST" } as any,
      res,
      url,
      ["api", "conversations", c.id, "steer-reviewed"],
      createTestManagerContext({
        cfg: { work: "." } as any,
        store,
        workspaceMail: mail,
        ownerTasks: tasks,
        lanes,
        body: async () => ({ id }),
        notify: () => {
          calls.notify++;
        },
        patch: () => {},
        reconciler: { reconcile: forbidden("recovery") as any },
        turnEngine: { pump: forbidden("recovery") as any },
      }),
    );
    return { status, ...(payload ? JSON.parse(payload) : {}) };
  };

  const snapshot = () => ({
    chat: store.get(c.id),
    other: store.get(other.id),
    currentTask: tasks.current(c.id),
    messages: store.messages(c.id),
    otherMessages: store.messages(other.id),
  });
  function noDelivery() {
    assert.equal(calls.native, 0);
    assert.equal(calls.enqueue, 0);
    assert.equal(calls.recovery, 0);
  }
  return { store, c, other, calls, review, snapshot, noDelivery, close: () => store.close() };
}

test("steer-reviewed route: manual acknowledgement changes only the uncertainty marker, without native delivery or resume", async () => {
  const f = fixture();
  try {
    const before = f.snapshot(),
      input = f.store.message("uncertain-owner-input")!;
    const result = await f.review();
    assert.equal(result.status, 200);
    assert.equal(result.reviewed, true);
    assert.equal(result.accepted, undefined, "manual review must not invent a native acceptance receipt");
    assert.equal(result.turnId, undefined);
    const after = f.snapshot(),
      reviewed = f.store.message(input.id)!;
    assert.equal(reviewed.status, "steer_reviewed");
    assert.deepEqual({ ...reviewed, status: input.status }, input);
    assert.deepEqual(
      { ...after, messages: after.messages.map((m) => (m.id === input.id ? { ...m, status: input.status } : m)) },
      before,
    );
    assert.equal(after.chat.status, "paused_by_owner");
    assert.equal(after.chat.effort, "ultra");
    const events = f.store.events(f.c.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "recovery");
    assert.equal(events[0].title, "Owner reviewed steer message");
    assert.deepEqual(events[0].body, { messageId: input.id });
    assert.equal(f.calls.notify, 1);
    f.noDelivery();
  } finally {
    f.close();
  }
});

for (const [label, id] of [
  ["foreign chat input", "foreign-owner-input"],
  ["already accepted input", "accepted-owner-input"],
  ["queued input", "queued-owner-input"],
  ["missing input", "missing-owner-input"],
])
  test(`steer-reviewed route: rejects ${label} without changing receipt, owner decisions or queue`, async () => {
    const f = fixture();
    try {
      const before = f.snapshot();
      await assert.rejects(f.review(id), /No steer message to review/);
      assert.deepEqual(f.snapshot(), before);
      assert.equal(f.store.events(f.c.id).length, 0);
      assert.equal(f.store.events(f.other.id).length, 0);
      assert.equal(f.calls.notify, 0);
      f.noDelivery();
    } finally {
      f.close();
    }
  });

test("steer-reviewed route: repeated manual acknowledgement currently records two audit events but never replays the input", async () => {
  const f = fixture();
  try {
    await f.review();
    const once = f.snapshot();
    const repeated = await f.review();
    assert.equal(repeated.reviewed, true);
    assert.equal(repeated.status, 200);
    assert.deepEqual(f.snapshot(), once);
    const events = f.store.events(f.c.id);
    assert.equal(
      events.length,
      2,
      "current handler accepts an already reviewed receipt and logs another manual review",
    );
    for (const e of events) {
      assert.equal(e.title, "Owner reviewed steer message");
      assert.deepEqual(e.body, { messageId: "uncertain-owner-input" });
    }
    assert.notEqual(events[0].seq, events[1].seq);
    assert.equal(f.calls.notify, 2);
    f.noDelivery();
  } finally {
    f.close();
  }
});
