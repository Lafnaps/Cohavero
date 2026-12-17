import test from "node:test";
import assert from "node:assert/strict";
import { CodexAgent } from "../src/codex.ts";
import { findMessageTurn, hasUnfinishedTools } from "../src/native-history.ts";
const turn = (id: string, items: any[] = []) => ({id, items, itemsView: "full", status: "completed"});
function fixture(pages: any[], threadId = "thread") {
  const agent = new CodexAgent({} as any);
  agent.conversation = {nativeId: "thread"} as any;
  const requests: any[] = [];
  agent.call = async (method, params) => {
    requests.push({method, params});
    if (method === "thread/read") return {thread: {id: threadId, status: {type: "idle"}}};
    assert.equal(method, "thread/turns/list");
    assert(pages.length, "unexpected extra page");
    return pages.shift();
  };
  return {agent, requests};
}
test("paged history keeps full late-turn receipts, replies and unfinished tool states", async () => {
  const items = [{type: "userMessage", content: [{text: "[AgentWorkspace message_id=late]"}]},
    {type: "agentMessage", text: "Full final answer", phase: "final_answer"},
    {type: "collabAgentToolCall", agentsStates: {child: {status: "running"}}}];
  const {agent, requests} = fixture([{data: [turn("old")], nextCursor: "next"},
    {data: [turn("new", items)], nextCursor: null}]);
  const result = await agent.read();
  assert.deepEqual(result.thread.turns.map((t: any) => t.id), ["old", "new"]);
  assert.deepEqual(findMessageTurn(result.thread, "late").items, items);
  assert(hasUnfinishedTools(result.thread));
  assert.equal(requests[0].params.includeTurns, undefined);
  assert.deepEqual(requests.slice(1).map(r => r.params.cursor), [undefined, "next"]);
  assert(requests.slice(1).every(r => r.params.limit === 1 && r.params.itemsView === "full"));
});
test("empty Codex history is a complete empty result", async () => {
  assert.deepEqual((await fixture([{data: [], nextCursor: null}]).agent.read()).thread.turns, []);
});
test("history cannot silently switch native identity", async () => {
  await assert.rejects(fixture([], "other").agent.read(), /different session/);
});
for (const [label, pages] of Object.entries({
  nullPage: [null], missingCursor: [{data: []}], invalidCursor: [{data: [], nextCursor: 7}],
  emptyProgress: [{data: [], nextCursor: "next"}],
  partialItems: [{data: [{...turn("one"), itemsView: "summary"}], nextCursor: null}],
  invalidStatus: [{data: [{...turn("one"), status: "unknown"}], nextCursor: null}],
  invalidItems: [{data: [{...turn("one"), items: null}], nextCursor: null}],
  repeatedTurn: [{data: [turn("one")], nextCursor: "next"}, {data: [turn("one")], nextCursor: null}],
  repeatedCursor: [{data: [turn("one")], nextCursor: "next"}, {data: [turn("two")], nextCursor: "next"}],
})) test("history rejects " + label + " instead of treating it as complete", async () => {
  await assert.rejects(fixture(pages).agent.read(), /Codex history/);
});
