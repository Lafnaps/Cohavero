import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.ts";
import { steerMessage } from "../src/owner-input.ts";
function fixture() {
  const store = new Store(":memory:"),
    chat = store.create({
      engine: "codex",
      profile: "fixture",
      cwd: process.cwd(),
    });
  return {
    store,
    chat,
    data: {
      id: "steer-fixture-id",
      text: "Clarification",
      attachments: [],
      expectedTurnId: "turn-1",
    },
  };
}
test("steer duplicate does not resend after lost HTTP acknowledgement", async () => {
  const { store, chat, data } = fixture();
  let calls = 0;
  const send = async () => {
    calls++;
    return "turn-1";
  };
  const first = await steerMessage(store, chat.id, data, send);
  assert.equal(first.message?.status, "steered");
  assert.equal(
    (await steerMessage(store, chat.id, data, send)).duplicate,
    true,
  );
  assert.equal(calls, 1);
  store.close();
});
test("steer unknown delivery stays uncertain without automatic replay", async () => {
  const { store, chat, data } = fixture();
  let calls = 0;
  const send = async () => {
    calls++;
    throw Error("lost RPC");
  };
  assert.equal(
    (await steerMessage(store, chat.id, data, send)).message?.status,
    "steer_uncertain",
  );
  await steerMessage(store, chat.id, data, send);
  assert.equal(calls, 1);
  store.close();
});
test("late RPC error cannot undo native confirmation or completion", async () => {
  for (const status of ["steered", "steered_completed"]) {
    const { store, chat, data } = fixture();
    const send = async () => {
      store.patchMessage(data.id, { status });
      throw Error("late error");
    };
    assert.equal(
      (await steerMessage(store, chat.id, data, send)).message?.status,
      status,
    );
    store.close();
  }
});
