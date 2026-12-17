import test from "node:test";
import assert from "node:assert/strict";
import {CodexAgent} from "../src/codex.ts";
import {catalogTiers, checkedCodexSpeed, requestedTier, hasPerTurnSpeed, CodexTurnNotSubmitted} from "../src/codex-speed.ts";

const message = {id: "input-00000001", text: "private fixture"} as any;
function agent(tiers: string[] = ["priority", "ultrafast"]) {
  const a = new CodexAgent({} as any), calls: any[] = [];
  (a as any).perTurnSpeed = true;
  a.conversation = {nativeId: "thread", model: "mock", effort: "max", profile: "private", engine: "codex"} as any;
  a.call = async (method, params) => {
    calls.push({method, params});
    if (method === "model/list") return {data: [{id: "mock", serviceTiers: tiers.map(id => ({id}))}]};
    if (method === "turn/steer") return {turnId: params.expectedTurnId};
    return {turn: {id: "native-turn"}};
  };
  return {a, calls};
}
test("speed validation is Codex-only, explicit and never coercive", () => {
  for (const v of [null, undefined, {}, [], true, "priority", "ultra", "FAST", 1])
    assert.throws(() => checkedCodexSpeed("codex", v));
  assert.throws(() => checkedCodexSpeed("claude", "fast"));
  for (const v of ["inherit", "default", "fast", "ultrafast"]) assert.equal(checkedCodexSpeed("codex", v), v);
});
test("older or unidentified engines cannot silently ignore the turn override",async()=>{
  for(const ua of [
    null,"", "client/0.162.1 (Windows)","client/0.162.9-beta.1","client; 0.164.0",
    "client/0.163.0-alpha","client/0.163.0-alpha.1 (Windows)","client/0.178.0-","client/0.178.0foo",
  ])
    assert.equal(hasPerTurnSpeed(ua),false,String(ua));
  for(const ua of [
    "workspace_metadata_probe/0.163.0 (Windows) dumb (workspace_metadata_probe; 0.1.0)",
    "workspace/0.164.0",
    "workspace/0.163.1-alpha.1",
    "probe/0.178.0-alpha.5 (Windows 10.0.26300; x86_64) dumb (probe; 1.0)",
    "codex_cli_rs/0.178.0-beta.2+build.9 (Windows)",
    "codex_cli_rs/1.0.0-rc.1",
  ])
    assert.equal(hasPerTurnSpeed(ua),true,ua);
  const {a,calls}=agent();(a as any).perTurnSpeed=false;a.conversation.codexSpeed="default";
  await assert.rejects(a.send(message,[]),CodexTurnNotSubmitted);assert.equal(calls.length,0);
  a.conversation.codexSpeed="inherit";await a.send(message,[]);assert.equal(calls.at(-1).method,"turn/start");
});
for (const [speed, wire] of [["inherit", undefined], ["default", "default"], ["fast", "priority"], ["ultrafast", "ultrafast"]] as const)
  test(`${speed} applies to a new turn without changing model/effort/native defaults`, async () => {
    const {a, calls} = agent();a.conversation.codexSpeed = speed;
    const result = await a.send(message, []);assert.equal(result, "native-turn");
    const call = calls.find(c => c.method === "turn/start");
    assert.equal(call.params.serviceTierForTurn, wire);
    assert.equal(Object.hasOwn(call.params, "serviceTier"), false);
    assert.equal(call.params.model, "mock");assert.equal(call.params.effort, "max");
    assert.equal(call.params.threadId, "thread");assert.equal(call.params.clientUserMessageId, message.id);
    assert.equal(calls.filter(c=>c.method==="turn/start").length,1);
    assert.equal(calls.some(c=>c.method==="thread/settings/update"),false);
  });
test("Fast uses the advertised alias and does not guess entitlement from deprecated speed fields", () => {
  assert.equal(requestedTier("fast",{status:"advertised",tiers:["fast"]}),"fast");
  for (const catalog of [{status:"advertised",tiers:[]},{status:"unverified",tiers:["priority"]},{status:"local",tiers:["priority"]}] as const)
    assert.throws(()=>requestedTier("fast",catalog as any));
  assert.throws(()=>catalogTiers({additionalSpeedTiers:["fast"]}));
  assert.throws(()=>catalogTiers({serviceTiers:[null]}));
});
test("an unsupported accelerated choice sends no turn and consumes no bootstrap", async () => {
  const {a,calls}=agent(["priority"]);a.conversation.codexSpeed="ultrafast";
  await assert.rejects(a.send(message,[]),CodexTurnNotSubmitted);
  assert.equal(a.bootstrapSent,false);assert.equal(a.turnId,"");
  assert.equal(calls.some(c=>c.method==="turn/start"),false);
});
test("local provider cannot use accelerated tiers or query a cloud catalog", async () => {
  const {a,calls}=agent();(a as any).localProvider=true;a.conversation.codexSpeed="fast";
  await assert.rejects(a.send(message,[]),/not available for local connections/);assert.equal(calls.length,0);
});
test("capability read timeout is known unsent, but a turn/start timeout remains unknown and is never retried", async () => {
  for(const phase of ["model/list","turn/start"]){
    const {a,calls}=agent();const original=a.call.bind(a);a.conversation.codexSpeed="fast";
    a.call=async(method,params)=>{if(method===phase){calls.push({method,params});throw Error("fixture timeout")};return original(method,params)};
    await assert.rejects(a.send(message,[]),e=>phase==="model/list" ? e instanceof CodexTurnNotSubmitted : !(e instanceof CodexTurnNotSubmitted));
    assert.equal(calls.filter(c=>c.method===phase).length,1);
    assert.equal(calls.filter(c=>c.method==="turn/start").length,phase==="model/list"?0:1);
  }
});
test("owner pause during a capability read prevents the later native write", async () => {
  const {a,calls}=agent();let paused=false;a.conversation.codexSpeed="fast";
  const original=a.call.bind(a);a.call=async(method,params)=>{const r=await original(method,params);if(method==="model/list")paused=true;return r};
  a.beforeTurn=()=>{if(paused)throw Error("paused by owner")};
  await assert.rejects(a.send(message,[]),CodexTurnNotSubmitted);
  assert.equal(calls.some(c=>c.method==="turn/start"),false);
});
test("a newer speed preference during preflight is preserved and the stale request is not sent", async () => {
  const {a,calls}=agent();a.conversation.codexSpeed="fast";const original=a.call.bind(a);
  a.call=async(method,params)=>{const r=await original(method,params);if(method==="model/list")a.conversation.codexSpeed="default";return r};
  await assert.rejects(a.send(message,[]),CodexTurnNotSubmitted);
  assert.equal(a.conversation.codexSpeed,"default");assert.equal(calls.some(c=>c.method==="turn/start"),false);
});
test("manager preflight is reused once, later turns recheck the current profile catalog", async () => {
  const {a,calls}=agent();a.conversation.codexSpeed="fast";
  await a.prepareSpeed();await a.send(message,[]);
  assert.equal(calls.filter(c=>c.method==="model/list").length,1);
  a.conversation.profile="other";
  await a.send({...message,id:"input-00000002"},[]);
  assert.equal(calls.filter(c=>c.method==="model/list").length,2);
});
test("returning to inherit removes only the web override; steering never carries speed", async () => {
  const {a,calls}=agent();a.conversation.codexSpeed="fast";await a.send(message,[]);
  a.conversation.codexSpeed="ultrafast";await a.steer({...message,id:"steer-00000001"},[],a.turnId);
  const steer=calls.at(-1);assert.equal(steer.method,"turn/steer");assert.equal(Object.hasOwn(steer.params,"serviceTierForTurn"),false);
  a.conversation.codexSpeed="inherit";await a.send({...message,id:"input-00000002"},[]);
  assert.equal(Object.hasOwn(calls.at(-1).params,"serviceTierForTurn"),false);
});
test("paginated catalog is read to the matching model, malformed or repeated cursors fail before delivery",async()=>{
  const {a}=agent();a.conversation.codexSpeed="fast";let reads=0;
  a.call=async(method,params)=>{assert.equal(method,"model/list");reads++;return params.cursor?{data:[{model:"mock",serviceTiers:[{id:"priority"}]}]}:{data:[],nextCursor:"next"}};
  assert.deepEqual(await a.speedCatalog(),{status:"advertised",tiers:["priority"]});assert.equal(reads,2);
  for(const response of [null,{}, {data:[],nextCursor:7},{data:[],nextCursor:"again"}]){
    a.call=async()=>response;await assert.rejects(a.send(message,[]),CodexTurnNotSubmitted);
  }
});
