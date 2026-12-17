import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.ts";
import { WorkspaceMail } from "../src/workspace-mail.ts";
import { OwnerTasks } from "../src/owner-tasks.ts";
import { WorkspaceInsights } from "../src/workspace-insights.ts";
test('owner budget stops failed execution, rejects silent clipping and new owner direction resets the guard',()=>{
  const f=setup();try {
    const w=f.input('limits-input');
    assert.throws(()=>f.tasks.update(f.c.id,{limits:{maxFailures:1}}),/owner/i);
    f.tasks.update(f.c.id,{limits:{maxFailures:1}},true);
    assert.throws(()=>f.tasks.report(f.c.id,{status:'continue',summary:'x'.repeat(4001),nextStep:'next'}),/4000/);
    assert.equal(f.mail.get(w.id).report,undefined);
    f.store.patchMessage('limits-input',{status:'failed'});f.tasks.finished(f.c.id,'limits-input','failed');
    assert.equal(f.mail.get(w.id).status,'waiting_owner');
    assert.match(f.mail.get(w.id).reason,/failed turns/i);
    f.input('new-owner-direction');assert.equal(f.mail.get(w.id).progressGuard,undefined);
    assert.throws(()=>f.tasks.update(f.c.id,{limits:{toString:1}},true));
  }finally{f.store.close();}
});
function setup() {
  const store = new Store(":memory:"),
    mail = new WorkspaceMail(store),
    tasks = new OwnerTasks(store, mail);
  mail.setParentWakeAdmission(() => true);
  const c = store.create({ engine: "codex", profile: "mock", cwd: "." });
  const input = (id: string, text = "Continue") => {
    store.enqueue(c.id, id, text, []);
    store.patchMessage(id, { status: "accepted", nativeTurnId: "turn-" + id });
    return tasks.bind(c.id, id)!;
  };
  return { store, mail, tasks, c, input };
}
test("owner task survives several turns and answers do not imply task completion", () => {
  const f = setup();
  try {
    const w = f.input("first-input", "Build the interface");
    f.tasks.update(f.c.id, {
      title: "Clean conversation",
      plan: [{ step: "Verify", status: "in_progress" }],
    });
    f.store.patchMessage("first-input", { status: "completed" });
    f.tasks.finished(f.c.id, "first-input", "completed");
    assert.equal(f.tasks.current(f.c.id)?.status, "running");
    const next = f.input("second-input");
    assert.equal(next.id, w.id);
    f.tasks.report(f.c.id, {
      status: "completed",
      summary: "Done and verified",
    });
    assert.equal(f.mail.get(w.id).status, "running");
    f.store.patchMessage("second-input", { status: "completed" });
    f.tasks.finished(f.c.id, "second-input", "completed");
    assert.equal(f.mail.get(w.id).status, "completed");
    assert.equal(f.tasks.list(f.c.id).length, 1);
    assert.equal(f.store.messages(f.c.id)[1].taskId, w.id);
    assert.equal(f.mail.pending().length, 0);
  } finally {
    f.store.close();
  }
});
test("owner corrections win, explicit new task is idempotent, foreign task is rejected", () => {
  const f = setup();
  try {
    const w = f.input("owner-input");
    f.tasks.update(f.c.id, { title: "My title", goal: "My goal" }, true);
    f.tasks.update(f.c.id, { title: "Automatic", goal: "Other goal" });
    assert.equal(f.mail.get(w.id).title, "My title");
    assert.equal(f.mail.get(w.id).text, "My goal");
    assert.throws(() =>
      f.tasks.update(f.c.id, { plan: [{ step: "x", status: "guessed" }] }),
    );
    const other = f.store.create({
      engine: "codex",
      profile: "mock",
      cwd: ".",
    });
    assert.throws(() => f.tasks.update(other.id, { id: w.id, title: "Foreign" }));
    const n = f.tasks.create(f.c.id, "new-task-key", "New task");
    assert.equal(f.tasks.create(f.c.id, "new-task-key", "New task").id, n.id);
    assert.equal(f.tasks.list(f.c.id).length, 2);
  } finally {
    f.store.close();
  }
});
test("child reports attach to an owner task and wake once after all children, respecting pause", () => {
  const f = setup();
  try {
    const project = "proj-wake";
    f.mail.sync([
      { project, entity: "Lead", charter: "Lead.md", cwd: "." } as any,
      { project, entity: "Worker", charter: "Worker.md", cwd: "." } as any,
    ]);
    const leadId = f.mail.resolve(`${project}/Lead`).id;
    const workerId = f.mail.resolve(`${project}/Worker`).id;
    f.store.update(f.c.id, {
      project,
      entity: "Lead",
      entityId: leadId,
      nativeId: "nat-lead",
      executionBinding: { nativeSessionId: "nat-lead", engine: "codex", profile: "mock", executionHostId: null },
    });
    const workerChat = f.store.create({
      engine: "codex",
      profile: "mock",
      cwd: ".",
      project,
      entity: "Worker",
      entityId: workerId,
      nativeId: "nat-worker",
    });

    const w = f.input("owner-input");
    const child = f.mail.submit(leadId, { to: workerId, key: "child-one-key", parent: w.id, text: "Verify" }).work;
    const childMid = f.mail.attachAutoDispatch(child.id, workerChat.id, () => {}, {
      expectedStopRevision: "0",
      policyUpdatedAt: 1,
      autoDispatchSince: 1,
      cutoffWorkRowId: 0,
      ownerConversationId: f.c.id,
      ownerInputId: "owner-input",
      ownerTaskId: w.id,
    })!;
    assert.ok(childMid);
    f.store.patchMessage(childMid, { status: "accepted", nativeTurnId: "turn-child-1" });
    f.mail.started(f.store.message(childMid)!);

    assert.throws(() =>
      f.tasks.report(f.c.id, { status: "completed", summary: "Too early" }),
    );
    f.tasks.report(f.c.id, {
      status: "waiting_children",
      summary: "Waiting for verification",
    });
    f.store.patchMessage("owner-input", { status: "completed", completionPending: false });
    f.store.update(f.c.id, {
      currentExecution: {
        version: 1,
        conversationId: f.c.id,
        nativeSessionId: "nat-lead",
        inputId: "owner-input",
        turnId: "turn-owner-input",
        phase: "finished",
        startedAt: "2026-11-29T00:00:00.000Z",
        startStatus: "known",
        startSource: "native_turn_started_at",
        precision: "seconds",
      },
    });
    f.tasks.finished(f.c.id, "owner-input", "completed");
    assert.equal(f.mail.get(w.id).status, "waiting_children");

    // Pause parent before child finishes -> must NOT wake while paused_by_owner
    f.store.update(f.c.id, { status: "paused_by_owner" });
    f.mail.report(workerChat.id, { status: "completed", summary: "Verified" });
    f.store.patchMessage(childMid, { status: "completed", completionPending: false });
    f.store.update(workerChat.id, {
      status: "completed",
      currentExecution: {
        version: 1,
        conversationId: workerChat.id,
        nativeSessionId: "nat-worker",
        inputId: childMid,
        turnId: "turn-child-1",
        phase: "finished",
        startedAt: "2026-11-29T00:00:01.000Z",
        startStatus: "known",
        startSource: "native_turn_started_at",
        precision: "seconds",
      },
    });
    f.mail.finished(f.store.message(childMid)!, "completed");
    f.mail.unblockParents();
    assert.equal(f.store.messages(f.c.id).filter((m) => m.status === "queued").length, 0);

    // Unpause -> wakes parent ONCE with child result
    f.store.update(f.c.id, { status: "idle" });
    f.mail.unblockParents();
    f.mail.unblockParents();
    const next = f.store.messages(f.c.id).filter((m) => m.status === "queued");
    assert.equal(next.length, 1);
    assert.equal(next[0].taskId, w.id);
    assert.match(next[0].text, /Verified/);
  } finally {
    f.store.close();
  }
});
test("manual unread survives automatic acknowledgement; stale receipt cannot hide a newer result", () => {
  const f = setup();
  try {
    const ix = new WorkspaceInsights(f.store, f.mail);
    ix.notice("result:a", { kind: "result" }, "v1");
    let i = ix.attention()[0];
    ix.acknowledge([i]);
    assert.equal(ix.attention()[0].unread, false);
    ix.acknowledge([i], true);
    ix.acknowledge([i], false, true);
    assert.equal(ix.attention()[0].unread, true);
    assert.equal(ix.attention()[0].held, true);
    ix.notice("result:a", { kind: "result" }, "v2");
    ix.acknowledge([i]);
    assert.equal(ix.attention()[0].unread, true);
    assert.equal(ix.attention()[0].held, false);
    i = ix.attention()[0];
    ix.acknowledge([i], false, true);
    assert.equal(ix.attention()[0].unread, false);
  } finally {
    f.store.close();
  }
});
test("insights sync tracks primary completed answers per task", () => {
  const f = setup();
  try {
    const w = f.input("owner-input");
    for (let n = 0; n < 55; n++) {
      const m = f.store.reply(f.c.id, "answer-" + n, "Result " + n);
      if (n % 2 === 0)
        f.store.patchMessage(m.id, { taskId: w.id, authorKind: "primary" });
    }
    const ix = new WorkspaceInsights(f.store, f.mail);
    ix.sync(new Map());
    assert.equal(
      ix.attention().filter((i) => i.topic.startsWith("result:")).length,
      28,
    );
  } finally {
    f.store.close();
  }
});
test("streamed public step keeps its identity, text and position after commentary classification", () => {
  const f = setup();
  try {
    const m = f.store.reply(
      f.c.id,
      "step-stream",
      "Checking history",
      "streaming",
    );
    const before = f.store.messagePage(f.c.id).messages[0];
    f.store.reply(f.c.id, m.id, "Checking history and links", "commentary");
    const after = f.store.messagePage(f.c.id).messages[0];
    assert.equal(before.id, after.id);
    assert.equal(before.position, after.position);
    assert.match(after.text, /and links/);
  } finally {
    f.store.close();
  }
});
