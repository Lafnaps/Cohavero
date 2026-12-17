import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../src/store.ts";
import { OwnerTasks } from "../src/owner-tasks.ts";
import { WorkspaceMail } from "../src/workspace-mail.ts";
import type { EntitySpec } from "../src/types.ts";
test('audit: stopped uncertain work can be cancelled without losing its report or restarting the chat',t=>{
  const f=fixture(t),w=f.send(),a=f.start(w.id);
  f.mail.report(a.c.id,{status:'continue',summary:'Partial result',nextStep:'Remaining part'});
  f.store.patchMessage(a.mid,{status:'interrupted'});
  f.mail.finished(f.store.message(a.mid)!,'interrupted');
  f.store.update(a.c.id,{status:'paused_by_owner',autoContinue:false});
  const before=f.mail.get(w.id),message=f.store.message(a.mid);
  f.mail.cancel(w.id);
  const after=f.mail.get(w.id);
  assert.equal(after.status,'cancelled');
  assert.deepEqual(after.report,before.report);
  assert.equal(after.key,before.key);
  assert.deepEqual(f.store.message(a.mid),message);
  assert.equal(f.store.get(a.c.id).status,'paused_by_owner');
  assert.equal(f.mail.pending().length,0);
  assert.deepEqual(f.mail.cancel(w.id),after,'lost cancellation ACK must be idempotent');
  f.mail.finished(f.store.message(a.mid)!,'completed');
  assert.deepEqual(f.mail.get(w.id),after,'late completion cannot restart cancelled work');
});
test('audit: a finished waiting-owner task may be cancelled but a still active input may not',t=>{
  const f=fixture(t),w=f.send(),a=f.start(w.id);
  a.done('Need an answer','waiting_owner');
  f.store.update(a.c.id,{status:'waiting_owner'});
  f.store.enqueue(a.c.id,'new-active-owner-input','New instruction',[]);
  f.store.patchMessage('new-active-owner-input',{status:'accepted'});
  const before=f.mail.get(w.id);
  assert.throws(()=>f.mail.cancel(w.id),/active|stop/i);
  assert.deepEqual(f.mail.get(w.id),before);
  f.store.patchMessage('new-active-owner-input',{status:'completed'});
  assert.equal(f.mail.cancel(w.id).status,'cancelled');
});
test('audit: uncertain work cannot be cancelled while its native delivery remains unresolved',t=>{
  const f=fixture(t),w=f.send(),a=f.start(w.id);
  f.mail.save({...f.mail.get(w.id),status:'uncertain'});
  f.store.update(a.c.id,{status:'paused_by_owner'});
  const before=f.mail.get(w.id);
  assert.throws(()=>f.mail.cancel(w.id),/active|stop|delivery/i);
  assert.deepEqual(f.mail.get(w.id),before);
});

test('bounded continuations stop at 5/5 and resume works without exhausting a lifetime counter',t=>{
  const f=fixture(t),w=f.send();
  assert.equal(f.mail.limits(w).maxDispatches,0,'lifetime delivery limit stays disabled by default');
  for(let i=0;i<5;i++){
    f.start(w.id).done('Verified checkpoint '+i,'continue','Read source '+(i+1));
    assert.equal(f.mail.get(w.id).status,'queued');
  }
  f.start(w.id).done('Verified checkpoint 5','continue','Read source 6');
  assert.equal(f.mail.get(w.id).status,'waiting_owner');
  assert.match(f.mail.get(w.id).reason,/5\/5/);
  assert.equal(f.mail.usage(f.mail.get(w.id)).dispatches,6);
  // Owner resumes and finishes cleanly
  const before=f.mail.get(w.id);
  f.mail.resume(w.id,'Approved final step',{updatedAt:before.updatedAt,key:before.key,root:before.root,reason:before.reason,reportStatus:before.report!.status,reportMessageId:before.report!.messageId,nextStep:before.report!.nextStep});
  f.start(w.id).done('All checked');
  assert.equal(f.mail.get(w.id).status,'completed');
  assert.equal(f.mail.usage(f.mail.get(w.id)).dispatches,7);
});
test('identical automatic continuations stop and reconciliation does not double count',t=>{
  const f=fixture(t),w=f.send();
  for(let i=0;i<4;i++){
    const a=f.start(w.id);a.done('Same report','continue','Same next step');
    f.mail.finished(f.store.message(a.mid)!,'completed');
    assert.equal(f.mail.get(w.id).progressGuard!.repeated,i);
  }
  assert.equal(f.mail.get(w.id).status,'waiting_owner');
});
test('completed work frees the active budget; creation rate and depth remain explicit',t=>{
  const f=fixture(t),w=f.send();
  const rootWork=f.mail.get(f.rootTask.id);
  f.mail.save({...rootWork,limits:{...f.mail.limits(rootWork),maxOpenTasks:3,maxCreatedPerMinute:0}});
  const child=f.send(f.ids[0],f.ids[1],'First',w.id);
  assert.throws(()=>f.send(f.ids[0],f.ids[2],'Too many',w.id),/Open work limit/i);
  f.start(child.id).done();
  const next=f.send(f.ids[0],f.ids[2],'Space freed',w.id);assert(next.id);
  const root=f.mail.get(f.rootTask.id);f.mail.save({...root,limits:{...f.mail.limits(root),maxOpenTasks:0,maxCreatedPerMinute:1}});
  assert.throws(()=>f.send(f.ids[0],f.ids[1],'Too fast',w.id),/Per-minute/);
});
test('oversized continuation is rejected without replacing the prior report',t=>{
  const f=fixture(t),w=f.send(),a=f.start(w.id);
  f.mail.report(a.c.id,{status:'continue',summary:'Good',nextStep:'Cursor'});
  const before=f.mail.get(w.id).report;
  assert.throws(()=>f.mail.report(a.c.id,{status:'continue',summary:'Bad',nextStep:'x'.repeat(4001)}),/4000/);
  assert.deepEqual(f.mail.get(w.id).report,before);
});
test('reviewed continuation uses an exact report CAS and cannot erase a newer cursor',t=>{
  const f=fixture(t),w=f.send();f.start(w.id).done('Checkpoint','continue','part 126');
  f.mail.save({...f.mail.get(w.id),status:'waiting_owner',reason:'Chain turn limit reached'});
  const before=f.mail.get(w.id),expected={updatedAt:before.updatedAt,key:before.key,root:before.root,reason:before.reason,reportStatus:before.report!.status,reportMessageId:before.report!.messageId,nextStep:before.report!.nextStep};
  f.mail.save({...before,report:{...before.report!,nextStep:'part 150'}});
  const changed=f.mail.get(w.id);
  assert.throws(()=>f.mail.resume(w.id,'Approved old cursor',expected),(e:any)=>e.status===409);
  assert.deepEqual(f.mail.get(w.id),changed);
});
test('exact legacy-limit resume preserves original identity and rejects a second mutation',t=>{
  const f=fixture(t),w=f.send();f.start(w.id).done('Checkpoint','continue','part 126');
  f.mail.save({...f.mail.get(w.id),status:'waiting_owner',reason:'Chain turn limit reached'});
  const before=f.mail.get(w.id),expected={updatedAt:before.updatedAt,key:before.key,root:before.root,reason:before.reason,reportStatus:before.report!.status,reportMessageId:before.report!.messageId,nextStep:before.report!.nextStep};
  const resumed=f.mail.resume(w.id,'Approved: part 126',expected);
  assert.equal(resumed.id,w.id);assert.equal(resumed.key,w.key);assert.equal(resumed.status,'queued');
  const text=resumed.text;assert.throws(()=>f.mail.resume(w.id,'Approved: part 126',expected),(e:any)=>e.status===409);
  assert.equal(f.mail.get(w.id).text,text);
});
test("cancelling a queued continuation preserves prior completed attempt", (t) => {
  const f = fixture(t),
    w = f.send(),
    a = f.start(w.id);
  a.done("First step done", "continue", "Next step");
  assert.equal(f.mail.get(w.id).status, "queued");
  f.mail.cancel(w.id);
  assert.equal(f.mail.get(w.id).status, "cancelled");
  assert.equal(f.store.message(a.mid)!.status, "completed");
  assert.equal(f.mail.pending().length, 0);
});
test("follow-up from replies and notes retains original chain budget", (t) => {
  const f = fixture(t);
  // Historical standalone work produces a real Work(kind=reply); follow-up from reply + notes retains root and depth budget (8)
  const legacy = f.insertLegacyStandalone(f.ids[0], f.ids[1], "Initial standalone result");
  f.mail.finished(f.store.message(legacy.mid)!, "completed");
  const reply = f.mail.list().find((r) => r.replyTo === legacy.work.id && r.kind === "reply")!;
  assert.ok(reply, "historical standalone completion emits one Work(kind=reply)");
  assert.equal(reply.to, f.ids[0]);
  let w = f.mail.submit(f.ids[0], {
    to: f.ids[1],
    text: "Refine from reply",
    key: randomUUID(),
    kind: "note",
    cause: reply.id,
  }).work;
  const root = legacy.work.root;
  assert.equal(w.root, root);
  assert.equal(w.depth, 1);
  for (let i = 1; i < 8; i++) {
    const sender = w.to;
    const recipient = sender === f.ids[0] ? f.ids[1] : f.ids[0];
    w = f.mail.submit(sender, {
      to: recipient,
      text: "Refine " + i,
      key: randomUUID(),
      kind: "note",
      cause: w.id,
    }).work;
    assert.equal(w.root, root);
    assert.equal(w.depth, i + 1);
  }
  assert.throws(
    () =>
      f.mail.submit(w.to, {
        to: f.ids[2],
        text: "Loop",
        key: randomUUID(),
        kind: "note",
        cause: w.id,
      }),
    /limit/,
  );
  assert.throws(
    () =>
      f.mail.submit(f.ids[2], {
        to: f.ids[1],
        text: "Forged reply cause",
        key: randomUUID(),
        cause: reply.id,
      }),
    /Work cause/,
  );
  assert.throws(
    () =>
      f.mail.submit(f.ids[2], {
        to: f.ids[1],
        text: "Forged cause",
        key: randomUUID(),
        cause: w.id,
      }),
    /Work cause/,
  );
});
function fixture(t: any) {
  const root = fs.mkdtempSync(
    path.join(process.env.AW_TEST_ROOT || os.tmpdir(), "work-mail-"),
  );
  const file = path.join(root, "workspace.sqlite"),
    store = new Store(file),
    mail = new WorkspaceMail(store),
    tasks = new OwnerTasks(store, mail);
  const specs = [
    { project: "Aggregation", entity: "Back", charter: "Back.md", cwd: root },
    { project: "Aggregation", entity: "Front", charter: "Front.md", cwd: root },
    { project: "Other", entity: "Infra", charter: "Infra.md", cwd: root },
    { project: "Aggregation", entity: "Owner", charter: "Owner.md", cwd: root },
  ] as EntitySpec[];
  mail.sync(specs);
  const ids = specs.slice(0, 3).map((s) => mail.resolve(s.project + "/" + s.entity).id);
  const ownerId = mail.resolve("Aggregation/Owner").id;
  t.after(() => store.close());
  const ownerChat = store.create({
    engine: "codex",
    profile: "test",
    cwd: root,
    project: "Aggregation",
    entity: "Owner",
    nativeId: "owner-root-native",
  });
  const ownerInputId = "owner-root-" + randomUUID();
  store.enqueue(ownerChat.id, ownerInputId, "Owner root task", []);
  store.patchMessage(ownerInputId, { status: "accepted", nativeTurnId: "turn-owner-root" });
  const rootTask = tasks.bind(ownerChat.id, ownerInputId)!;
  const makeAction = () => ({
    ownerConversationId: ownerChat.id,
    ownerInputId,
    ownerTaskId: rootTask.id,
    expectedStopRevision: "open-rev-0",
    policyUpdatedAt: 1,
    autoDispatchSince: 1,
    cutoffWorkRowId: 0,
  });
  const chats = new Map<string, ReturnType<Store["create"]>>();
  const send = (
    from = ownerId,
    to = ids[0],
    text = "Test task",
    parent: string = rootTask.id,
  ) => mail.submit(from, { to, text, key: randomUUID(), parent }).work;
  const attach = (id: string, conversationId: string) =>
    mail.attachAutoDispatch(id, conversationId, () => {}, makeAction());
  const ensureChat = (id: string) => {
    const w = mail.get(id),
      target = mail.entity(w.to);
    let c =
      (w.conversationId ? store.get(w.conversationId) : undefined) ||
      chats.get(id);
    if (!c) {
      const nativeId = "native-" + id;
      c = store.create({
        engine: "codex",
        profile: "test",
        cwd: root,
        project: target.project,
        entity: target.entity,
        nativeId,
      });
      store.update(c.id, {
        executionBinding: {
          nativeSessionId: nativeId,
          engine: "codex",
          profile: "test",
          executionHostId: null,
        },
      });
      c = store.get(c.id);
    }
    chats.set(id, c);
    return c;
  };
  const runTurn = (c: ReturnType<Store["create"]>, mid: string) => {
    const nativeId = store.get(c.id).nativeId!;
    store.patchMessage(mid, { status: "accepted", nativeTurnId: "turn-" + mid });
    mail.started(store.message(mid)!);
    store.update(c.id, {
      status: "running",
      error: null,
      currentExecution: {
        version: 1,
        conversationId: c.id,
        inputId: mid,
        nativeSessionId: nativeId,
        turnId: "turn-" + mid,
        phase: "running",
        startStatus: "known",
        startSource: "native_turn_started_at",
        startedAt: "2026-11-07T15:00:00.000Z",
        precision: "seconds",
      },
    });
    return {
      c,
      mid,
      done(summary = "Result", state = "completed", nextStep = "") {
        mail.report(c.id, {
          status: state,
          summary,
          nextStep,
          ...(state === "waiting_owner" ? { waitFor: "owner" as const } : {}),
        });
        store.patchMessage(mid, { status: "completed", completionPending: false });
        mail.finished(store.message(mid)!, "completed");
        store.update(c.id, {
          status: "completed",
          error: null,
          currentExecution: {
            ...store.get(c.id).currentExecution!,
            phase: "finished",
          },
        });
      },
    };
  };
  function start(id: string) {
    const c = ensureChat(id);
    const mid = attach(id, c.id);
    assert.ok(mid, "expected attachAutoDispatch for " + id);
    return runTurn(c, mid);
  }
  function insertLegacyStandalone(from: string, to: string, summary: string) {
    const work = mail.submit(from, { to, text: "Legacy standalone task", key: randomUUID() }).work;
    const target = mail.entity(to);
    const nativeId = "legacy-native-" + work.id;
    const c = store.create({
      engine: "codex",
      profile: "test",
      cwd: root,
      project: target.project,
      entity: target.entity,
      nativeId,
    });
    const mid = "legacy-mid-" + randomUUID();
    store.enqueue(c.id, mid, "Legacy standalone envelope", [], { role: "system", sender: mail.label(from) });
    store.patchMessage(mid, {
      status: "completed",
      completionPending: false,
      nativeTurnId: "legacy-turn-" + work.id,
      purpose: "workspace_work",
      workId: work.id,
    });
    mail.save({
      ...work,
      status: "running",
      conversationId: c.id,
      messageId: mid,
      report: {
        status: "completed",
        summary,
        nextStep: "",
        attachments: [],
        messageId: mid,
      },
    });
    return { work: mail.get(work.id), c, mid };
  }
  return { root, file, store, mail, tasks, ownerChat, rootTask, ownerInputId, ownerId, specs, ids, makeAction, attach, send, start, insertLegacyStandalone };
}
test("directory IDs survive reimport, restart and explicit rename; conflicting identity rolls back", (t) => {
  const f = fixture(t),
    before = f.ids[0];
  f.mail.sync(f.specs);
  assert.equal(f.mail.resolve("Aggregation/Back").id, before);
  const renamed = [
    { ...f.specs[0], entity: "Backend", id: before },
    ...f.specs.slice(1),
  ];
  f.mail.sync(renamed);
  assert.equal(f.mail.resolve("Aggregation/Backend").id, before);
  assert.equal(f.mail.resolve("Aggregation/Back").id, before);
  const second = new Store(f.file);
  const restored = new WorkspaceMail(second);
  assert.equal(restored.resolve("Aggregation/Backend").id, before);
  second.close();
  assert.throws(
    () =>
      f.mail.sync([{ ...renamed[0], id: randomUUID() }, ...renamed.slice(1)]),
    /conflicts/,
  );
  assert.equal(f.mail.resolve("Aggregation/Backend").id, before);
});
test("accepted intent is durable and lost ACK never duplicates; different payload conflicts", (t) => {
  const f = fixture(t),
    input = { to: f.ids[1], text: "Work", key: randomUUID() };
  const first = f.mail.submit(f.ids[0], input);
  const second = new Store(f.file);
  const other = new WorkspaceMail(second);
  assert.equal(other.submit(f.ids[0], input).work.id, first.work.id);
  assert.equal(other.list().filter((w) => w.origin !== "chat").length, 1);
  assert.throws(
    () => other.submit(f.ids[0], { ...input, text: "Changed" }),
    /Idempotency key/,
  );
  second.close();
});
test("attachment and queue commit atomically with chat delivery; failed enqueue leaves no attempt", (t) => {
  const f = fixture(t),
    w = f.send();
  assert.throws(() => f.mail.attachAutoDispatch(w.id, "missing-chat", () => {}, f.makeAction()));
  assert.equal(f.mail.get(w.id).status, "queued");
  assert.equal(
    (
      f.store.db
        .prepare("SELECT count(*) n FROM workspace_attempts")
        .get() as any
    ).n,
    0,
  );
  const a = f.start(w.id);
  assert.equal(f.store.message(a.mid)!.workId, w.id);
  assert.equal(f.mail.attachAutoDispatch(w.id, a.c.id, () => {}, f.makeAction()), null);
});
test("child completion releases waiting parent across projects; no reply loop", (t) => {
  const f = fixture(t),
    parent = f.send(),
    a = f.start(parent.id);
  const child = f.send(f.ids[0], f.ids[2], "Child", parent.id);
  // Activate child explicitly so it is an active dependency (unactivated queued drafts do not block completed in unified mode)
  const b = f.start(child.id);
  assert.throws(
    () => f.mail.report(a.c.id, { status: "completed", summary: "Premature" }),
    /Unfinished child/,
  );
  a.done("Waiting", "waiting_children");
  f.store.update(a.c.id, {status:"completed",error:null});
  assert.equal(f.mail.get(parent.id).status, "waiting_children");
  b.done("Foreign project result");
  assert.equal(f.mail.get(parent.id).status, "queued");
  assert.equal(f.mail.list().filter((x) => x.origin !== "chat").length, 2);
  const resumed = f.start(parent.id);
  assert.match(f.store.message(resumed.mid)!.text, /Foreign project result/);
  resumed.done("Combined result");
  assert.equal(f.mail.get(parent.id).result, "Combined result");
  assert.equal(f.mail.list().filter((x) => x.origin !== "chat").length, 2);
});
test("standalone task returns one durable reply, including duplicate completion", (t) => {
  const f = fixture(t),
    w = f.send(f.ownerId, f.ids[1]);
  const run = f.start(w.id);
  run.done("Reply body");
  f.mail.finished(f.store.message(run.mid)!, "completed");
  const results = f.store.messages(f.ownerChat.id).filter((m) => m.id === "work-result-" + w.id);
  assert.equal(results.length, 1);
  assert.equal(results[0].text, "Reply body");
  assert.equal(results[0].sender, "Aggregation/Front");
  // Historical standalone work (parent: null) emits exactly one Work(kind=reply) to original sender, even on duplicate finished, and never auto-attaches
  const legacy = f.insertLegacyStandalone(f.ids[0], f.ids[1], "Legacy standalone body");
  f.mail.finished(f.store.message(legacy.mid)!, "completed");
  f.mail.finished(f.store.message(legacy.mid)!, "completed");
  const replies = f.mail.list().filter((x) => x.kind === "reply" && x.replyTo === legacy.work.id);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].to, f.ids[0]);
  assert.equal(replies[0].from, f.ids[1]);
  assert.equal(replies[0].status, "queued");
  assert.match(replies[0].text, /Legacy standalone body/);
});
test("crash after report before native completion holds result and never sends premature reply", (t) => {
  const f = fixture(t),
    w = f.send(f.ownerId, f.ids[1]);
  const run = f.start(w.id);
  f.mail.report(run.c.id, {
    status: "completed",
    summary: "Not committed to turn",
  });
  f.mail.recover();
  assert.equal(f.mail.get(w.id).status, "uncertain");
  assert.equal(f.store.message("work-result-" + w.id), null);
  assert.equal(f.mail.pending().length, 0);
  f.store.patchMessage(run.mid, { status: "completed" });
  f.mail.finished(f.store.message(run.mid)!, "completed");
  assert.equal(f.store.message("work-result-" + w.id)?.text, "Not committed to turn");
});
test("queued delivery survives restart without second message and interrupted action stays held", (t) => {
  const f = fixture(t),
    w = f.send(),
    c = f.store.create({ engine: "codex", profile: "test", cwd: f.root });
  const mid = f.attach(w.id, c.id)!;
  f.mail.recover();
  assert.equal(f.mail.get(w.id).status, "dispatched");
  assert.equal(f.store.messages(c.id).length, 1);
  f.store.patchMessage(mid, { status: "sending" });
  f.mail.started(f.store.message(mid)!);
  f.mail.finished(f.store.message(mid)!, "interrupted");
  assert.equal(f.mail.get(w.id).status, "uncertain");
  assert.throws(() => f.mail.resume(w.id, ""));
});
test("missing report does not mark a task completed; notes need no reply", (t) => {
  const f = fixture(t),
    w = f.send(),
    run = f.start(w.id);
  f.mail.finished(f.store.message(run.mid)!, "completed");
  assert.equal(f.mail.get(w.id).status, "uncertain");
  const note = f.mail.submit(f.ownerId, {
    to: f.ids[1],
    key: randomUUID(),
    text: "FYI",
    kind: "note",
    parent: f.rootTask.id,
  }).work;
  // Notes do not wake sleeping recipients via attachAutoDispatch
  assert.equal(f.attach(note.id, run.c.id), null);
  assert.equal(f.mail.get(note.id).status, "queued");
  assert.equal(f.store.message("work-result-" + note.id), null);
});
test("cycle and child budget cannot create unbounded agent ping-pong", (t) => {
  const f = fixture(t),
    a = f.send(),
    b = f.send(f.ids[0], f.ids[1], "Child", a.id);
  assert.throws(() => f.send(f.ids[1], f.ids[0], "Cycle", b.id), /cycle/i);
  // rootTask + a + b + 29 children = 32 (default maxOpenTasks); next child exceeds budget
  for (let i = 0; i < 29; i++) f.send(f.ids[0], f.ids[2], "Child " + i, a.id);
  assert.throws(() => f.send(f.ids[0], f.ids[2], "Too many", a.id), /limit/);
});
test("archive suspends address and preserves all history", (t) => {
  const f = fixture(t),
    w = f.send();
  f.mail.sync([{ ...f.specs[0], archived: true }, ...f.specs.slice(1)]);
  assert.equal(f.mail.entity(f.ids[0]).present, false);
  assert.equal(f.mail.get(w.id).status, "queued");
  assert.throws(() => f.send(), /archived/);
  f.mail.sync(f.specs);
  assert.equal(f.mail.resolve("Aggregation/Back").id, f.ids[0]);
});
test("cancelling a queued child unblocks parent but cannot cancel an executing action", (t) => {
  const f = fixture(t),
    w = f.send(),
    a = f.start(w.id),
    child = f.send(f.ids[0], f.ids[1], "Child", w.id);
  const childChat = f.store.create({ engine: "codex", profile: "test", cwd: f.root, project: "Aggregation", entity: "Front" });
  f.attach(child.id, childChat.id);
  a.done("Waiting", "waiting_children");
  f.store.update(a.c.id, { status: "completed", error: null });
  f.mail.cancel(child.id);
  assert.equal(f.mail.get(w.id).status, "queued");
  const n = f.start(w.id);
  assert.throws(() => f.mail.cancel(w.id), /Cancellation is only available/);
  n.done("Child was cancelled, report outcome");
});
test("duplicate child send after parent completion returns the original receipt", (t) => {
  const f = fixture(t),
    p = f.send(),
    a = f.start(p.id),
    input = { to: f.ids[1], key: randomUUID(), text: "child", parent: p.id };
  const child = f.mail.submit(f.ids[0], input).work;
  a.done("Wait", "waiting_children");
  const b = f.start(child.id);
  b.done();
  const done = f.start(p.id);
  done.done();
  assert.equal(f.mail.submit(f.ids[0], input).work.id, child.id);
});
test("cancel releases queued reservation and cannot generate a follow-up result", (t) => {
  const f = fixture(t),
    w = f.send(),
    c = f.store.create({ engine: "codex", profile: "test", cwd: f.root });
  const mid = f.attach(w.id, c.id)!;
  assert.equal(f.store.get(c.id).status, "queued");
  f.mail.cancel(w.id);
  assert.equal(f.store.get(c.id).status, "idle");
  assert.equal(f.store.message(mid)!.status, "cancelled");
  assert.equal(f.mail.get(w.id).status, "cancelled");
});
test("completed report prevents late children and system replies have a separate key namespace", (t) => {
  const f = fixture(t),
    w = f.send(f.ownerId, f.ids[1]),
    a = f.start(w.id);
  f.mail.report(a.c.id, { status: "completed", summary: "Done" });
  assert.throws(() => f.send(f.ids[1], f.ids[2], "Late", w.id), /final report/);
  f.mail.submit(f.ownerId, {
    to: f.ids[2],
    key: "reply-" + w.id,
    text: "Independent ordinary task",
    parent: f.rootTask.id,
  });
  f.mail.finished(f.store.message(a.mid)!, "completed");
  assert.equal(f.mail.get(w.id).status, "completed");
  assert.equal(f.store.message("work-result-" + w.id)?.text, "Done");
  // System reply key ("reply:" + id) stays separate from user-submitted keys ("reply-" + id)
  const legacy = f.insertLegacyStandalone(f.ids[0], f.ids[1], "Legacy done");
  f.mail.submit(f.ids[1], {
    to: f.ids[2],
    key: "reply-" + legacy.work.id,
    text: "Independent ordinary task alongside legacy reply",
  });
  f.mail.finished(f.store.message(legacy.mid)!, "completed");
  assert.equal(f.mail.get(legacy.work.id).status, "completed");
  const replies = f.mail.list().filter((x) => x.kind === "reply" && x.replyTo === legacy.work.id);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].key, "reply:" + legacy.work.id);
  assert.equal(replies[0].to, f.ids[0]);
});
test("result attachments and colleague authors survive parent continuation", (t) => {
  const f = fixture(t),
    aid = randomUUID();
  f.store.addAttachment({
    id: aid,
    name: "result.csv",
    mime: "text/csv",
    path: path.join(f.root, "result.csv"),
    size: 2,
    sha256: "fixture",
    createdAt: new Date().toISOString(),
  });
  const p = f.send(),
    a = f.start(p.id),
    child = f.send(f.ids[0], f.ids[1], "Create CSV", p.id);
  a.done("Wait", "waiting_children");
  const b = f.start(child.id);
  f.mail.report(b.c.id, {
    status: "completed",
    summary: "See CSV",
    attachments: [aid],
  });
  f.store.patchMessage(b.mid, { status: "completed", completionPending: false });
  f.mail.finished(f.store.message(b.mid)!, "completed");
  const result = f.store
    .messages(a.c.id)
    .find((m) => m.purpose === "workspace_result")!;
  assert.equal(result.sender, "Aggregation/Front");
  assert.deepEqual(result.attachments, [aid]);
  const resumed = f.start(p.id);
  assert.deepEqual(f.store.message(resumed.mid)!.attachments, [aid]);
});
test("archive after accepted send does not erase its idempotent receipt", (t) => {
  const f = fixture(t),
    input = {
      to: f.ids[0],
      key: randomUUID(),
      text: "Accepted before archival",
    },
    w = f.mail.submit("owner", input).work;
  f.mail.sync([{ ...f.specs[0], archived: true }, ...f.specs.slice(1)]);
  assert.equal(f.mail.submit("owner", input).work.id, w.id);
});
