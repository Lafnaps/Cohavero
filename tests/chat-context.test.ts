import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../src/store.ts";
import { chatContext, chatMessageState, indexContextRow } from "../src/chat-context.ts";

function fixture() {
  assert(process.env.AW_TEST_ROOT);
  const root = path.join(process.env.AW_TEST_ROOT!, "context-" + randomUUID()); fs.mkdirSync(root, {recursive: true});
  const db = new Store(root + "/workspace.sqlite"), cfg: any = {runtime: root, userRoot: root + "/users"};
  const c = db.create({engine: "codex", profile: ".codex-fixture", cwd: root, nativeId: randomUUID(), createdAt: "2026-10-21T10:00:00Z", entity: "Example"});
  const directory = path.join(cfg.userRoot, c.profile, "sessions", "2026", "10", "21"); fs.mkdirSync(directory, {recursive: true});
  const file = path.join(directory, "rollout-" + c.nativeId + ".jsonl");
  const add = (file: string, row: any) => fs.appendFileSync(file, JSON.stringify(row) + "\n");
  add(file, {type: "session_meta", payload: {id: c.nativeId}});
  const msg = (id: string, stamp: string) => ({type: "response_item", timestamp: stamp, payload: {type: "message", role: "assistant", phase: "final_answer", id, content: [{type: "output_text", text: "CLEAN - legitimate owner-facing answer"}]}});
  return {db, cfg, c, directory, file, add, msg};
}
test("provenance uses session identity, excludes inherited fork records, and preserves unknowns", async () => {
  const f=fixture();
  f.add(f.file, f.msg("root-final", "2026-10-21T11:01:00Z"));
  const childId = randomUUID(), child = path.join(f.directory, "rollout-" + childId + ".jsonl");
  f.add(child, {type: "session_meta", payload: {id: childId, timestamp: "2026-10-21T11:00:00Z", source: {subagent: {thread_spawn: {parent_thread_id: f.c.nativeId, agent_path: "/root/reviewer"}}}}});
  f.add(child, f.msg("old-parent-copy", "2026-10-21T10:00:00Z"));
  f.add(child, f.msg("review", "2026-10-21T11:02:00Z"));
  // A response_item alone has no thread identity and may be a restamped fork
  // copy. The native completion confirms this message belongs to the child.
  f.add(child, {type:"event_msg",timestamp:"2026-10-21T11:02:01Z",payload:{type:"item_completed",thread_id:childId,turn_id:"child-turn",item:{type:"AgentMessage",id:"review",phase:"final_answer"}}});
  // A different root's child must never be attributed to this conversation.
  const foreign = path.join(f.directory, "rollout-" + randomUUID() + ".jsonl");
  f.add(foreign, {type: "session_meta", payload: {id: randomUUID(), source: {subagent: {thread_spawn: {parent_thread_id: randomUUID()}}}}});
  f.add(foreign, f.msg("foreign", "2026-10-21T11:03:00Z"));
  const result = await chatContext(f.cfg,f.c.id);
  assert.equal(result.messages["native-root-final"].kind,"primary");
  assert.equal(result.messages["native-review"].author,"/root/reviewer");
  assert.equal(result.messages["native-review"].kind,"child");
  assert.equal(result.messages["native-old-parent-copy"],undefined);
  assert.equal(result.messages["native-foreign"],undefined);
  assert.equal(result.messages["native-absent"],undefined);
  f.db.close();
});
test("turns use confirmed turn IDs, not the time a queued owner prompt was written", () => {
  const ix = {messages:new Map(),tasks:new Map()};
  indexContextRow({type:"event_msg",timestamp:"2026-10-21T12:00:00Z",payload:{type:"task_started",turn_id:"turn-1"}},ix,"Example","primary","root");
  indexContextRow({type:"event_msg",payload:{type:"item_completed",thread_id:"root",turn_id:"turn-1",item:{type:"AgentMessage",id:"step",phase:"commentary"}}},ix,"Example","primary","root");
  indexContextRow({type:"event_msg",payload:{type:"item_completed",thread_id:"foreign",turn_id:"other",item:{type:"AgentMessage",id:"bad"}}},ix,"Example","primary","root");
  assert.equal(ix.messages.get("native-step").turnId,"turn-1"); assert(!ix.messages.has("native-bad"));assert.equal(ix.tasks.get("turn-1").createdAt,"2026-10-21T12:00:00Z");
});
test("a missing or mismatched native source returns no invented attribution", async()=>{
  const f=fixture();fs.writeFileSync(f.file,JSON.stringify({type:"session_meta",payload:{id:randomUUID()}})+"\n");
  const result=await chatContext(f.cfg,f.c.id);assert.deepEqual(result.messages,{});assert(result.warning);f.db.close();
});
test("read projection does not mutate stored messages, and non-Codex chats remain readable", async()=>{
  const f=fixture();const msg=f.db.reply(f.c.id,"native-old","Stored answer");const before=JSON.stringify(f.db.messages(f.c.id));
  await chatContext(f.cfg,f.c.id);assert.equal(JSON.stringify(f.db.messages(f.c.id)),before);
  f.db.update(f.c.id,{engine:"claude",profile:".claude-fixture"});
  assert.deepEqual((await chatContext(f.cfg,f.c.id)).messages,{});assert.equal(f.db.message(msg.id)?.text,"Stored answer");f.db.close();
});

test("message state remains addressable after pagination and is scoped to its conversation", () => {
  const f=fixture();const mid=randomUUID();f.db.enqueue(f.c.id,mid,"Save state",[]);f.db.patchMessage(mid,{status:"interrupted"});
  for(let n=0;n<75;n++) f.db.reply(f.c.id,randomUUID(),"Later answer");
  assert.equal((chatMessageState(f.cfg,f.c.id,mid).message as any).status,"interrupted");
  assert.equal(chatMessageState(f.cfg,randomUUID(),mid).message,null);assert.throws(()=>chatMessageState(f.cfg,f.c.id,"../"));f.db.close();
});
