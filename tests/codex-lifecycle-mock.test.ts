import {portableTestPath} from './portable-test-paths.ts';
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MockAgent } from "../src/mock-agent.ts";
import type { Conversation, Message } from "../src/types.ts";

// Synthetic tempfile only: never launch a service, real CLI, profile or model.
function fixture() {
  const base = process.env.AW_TEST_ROOT || portableTestPath('Work/Orchestration/2026-10-26-Codex-Lifecycle-Isolation/private-fixtures');
  fs.mkdirSync(base, {recursive: true});
  const root = fs.mkdtempSync(path.join(base, "lifecycle-mock-"));
  const agent = new MockAgent(root);
  const conversation = {id: "synthetic-chat", nativeId: "synthetic-root-thread", profile: "fixture-profile", model: "synthetic-model", effort: "ultra"} as Conversation;
  const input = (id: string, text: string) => ({id, text, attachments: []}) as unknown as Message;
  const events: {method: string; params: any}[] = [];
  return {agent, conversation, input, events};
}

test("MockAgent: successful turn supplies root provenance on every lifecycle and item event", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const f = fixture(), before = {...f.conversation};
  try {
    await f.agent.start(f.conversation, {}, {
      event: (method, params) => f.events.push({method, params}),
      request: () => { throw Error("No request expected from synthetic agent"); },
      exit: (message) => { throw Error("No exit expected: " + message); },
    });
    const turnId = await f.agent.send(f.input("fixture-success", "Synthetic work"), []);
    t.mock.timers.tick(501);
    assert.equal(turnId, "turn-fixture-success");
    assert.deepEqual(f.events.map(e => e.method), ["turn/started", "item/completed", "item/completed", "turn/completed"]);
    for (const e of f.events) {
      assert.equal(e.params.threadId, f.conversation.nativeId);
      assert.equal(e.params.turn?.id || e.params.turnId, turnId);
    }
    assert.equal(f.events.at(-1)?.params.turn.status, "completed");
    assert.equal(JSON.parse(fs.readFileSync(f.agent.file, "utf8")).turns[0].status, "completed");
    assert.deepEqual(f.conversation, before);
  } finally { await f.agent.close(); }
});

test("MockAgent: interrupted turn retains root provenance and cancels delayed completion", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const f = fixture(), before = {...f.conversation};
  try {
    await f.agent.start(f.conversation, {}, {
      event: (method, params) => f.events.push({method, params}),
      request: () => { throw Error("No request expected from synthetic agent"); },
      exit: (message) => { throw Error("No exit expected: " + message); },
    });
    const turnId = await f.agent.send(f.input("fixture-interrupt", "Synthetic [slow] work"), []);
    await f.agent.interrupt();
    t.mock.timers.tick(6000);
    const completed = f.events.filter(e => e.method === "turn/completed");
    assert.equal(completed.length, 1);
    assert.deepEqual(completed[0].params, {threadId: f.conversation.nativeId, turn: {id: turnId, status: "interrupted"}});
    assert.equal(f.events.some(e => e.params.item?.type === "agentMessage"), false);
    for (const e of f.events) {
      assert.equal(e.params.threadId, f.conversation.nativeId);
      assert.equal(e.params.turn?.id || e.params.turnId, turnId);
    }
    assert.equal(JSON.parse(fs.readFileSync(f.agent.file, "utf8")).turns[0].status, "interrupted");
    assert.deepEqual(f.conversation, before);
  } finally { await f.agent.close(); }
});
