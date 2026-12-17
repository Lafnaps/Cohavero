import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Store } from "../src/store.ts";
import { OwnerTasks } from "../src/owner-tasks.ts";
import { OwnerStopStore } from "../src/owner-stop-store.ts";
import { WorkspaceMail } from "../src/workspace-mail.ts";
import { Dispatcher } from "../src/dispatcher.ts";
import { readConfig } from "../src/config.ts";
import { WorkspaceInsights } from "../src/workspace-insights.ts";
import { LocalStore, type BackingStorage } from "../ui/local-store.ts";
import { legacyPolicyKey, sameLane } from "../src/lane-identity.ts";
import {
  autoAdmittedInput,
  autoDispatchRequestHash,
  isValidAutoDispatchMeta,
} from "../src/harness-workflow/manual-work.ts";
import { admitIncomingDelivery } from "../src/incoming-admission.ts";
import { nextQueued } from "../src/delivery.ts";
import { manualParentWake } from "../src/manual-parent-wake.ts";
import { stopRevision } from "../src/lane-availability.ts";
import { handleManagerReadRoute } from "../src/manager-read-routes.ts";
import { createBeforeTurnGuard } from "../src/manager-agent-pool.ts";
import { LaneRuntime } from "../src/lane-runtime.ts";
import { createTestManagerContext } from "./manager-test-context.ts";
import { defaultSendModeForChat, deliveryLabel } from "../ui/delivery.tsx";
import { PendingInputMessage, pendingInput, pruneRestoredRejected, type PendingInput } from "../ui/pending-input.tsx";
import { beginComposerIntent, rejectComposerIntent, savedIntents, acknowledgeComposerIntent, intentRequest, isLegacyStoredIntent } from "../ui/composer-intent.ts";
import { formatProjectName, formatWorkAddress } from "../ui/work.tsx";

const managerChatRoutesSource = fs.readFileSync(new URL("../src/manager-chat-routes.ts", import.meta.url), "utf8");

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
      return true;
    },
    removeItem: (k: string) => {
      map.delete(k);
      return true;
    },
  };
}

function setupMailFixture(t: any) {
  const store = new Store(":memory:");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cohavero-g126-"));
  t.after(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const mail = new WorkspaceMail(store);
  const tasks = new OwnerTasks(store, mail);
  const ownerStops = new OwnerStopStore(store);
  const project = randomUUID();
  const projRoot = path.join(tmpDir, "projects", "G126Proj");
  const userRoot = path.join(tmpDir, "user");
  fs.mkdirSync(path.join(projRoot, ".cohavero"), { recursive: true });
  fs.mkdirSync(userRoot, { recursive: true });
  fs.writeFileSync(
    path.join(projRoot, ".cohavero", "project.json"),
    JSON.stringify({ schemaVersion: 1, projectId: project, name: "G126Proj", description: "", revision: 1 }),
  );
  const specs = ["Lead", "Worker", "Worker2"].map((entity) => ({
    project,
    entity,
    title: entity,
    charter: path.join(projRoot, `${entity}.md`),
    cwd: projRoot,
    available: true,
    archived: false,
  })) as any[];
  mail.sync(specs);
  const cfg = { manualMode: true, projects: path.join(tmpDir, "projects"), userRoot, dispatcherEnabled: true } as any;
  const dispatcher = new Dispatcher(cfg, store, {
    specs: () => specs,
    changed: () => {},
  });
  const lead = mail.resolve(`${project}/Lead`);
  const worker = mail.resolve(`${project}/Worker`);
  const worker2 = mail.resolve(`${project}/Worker2`);
  const leadChat = store.create({
    engine: "codex",
    profile: "private",
    cwd: projRoot,
    project,
    entity: "Lead",
    nativeId: "lead-native",
  });
  const workerChat = store.create({
    engine: "codex",
    profile: "private",
    cwd: projRoot,
    project,
    entity: "Worker",
    nativeId: "worker-native",
  });
  const worker2Chat = store.create({
    engine: "codex",
    profile: "private",
    cwd: projRoot,
    project,
    entity: "Worker2",
    nativeId: "worker2-native",
  });
  const currentStopRev = (chatId: string) => {
    const c = store.get(chatId);
    return stopRevision(ownerStops.snapshot(c, { laneControl: "open", projectControl: "open" }))!;
  };
  return {
    store,
    mail,
    tasks,
    ownerStops,
    dispatcher,
    cfg,
    project,
    projRoot,
    userRoot,
    specs,
    lead,
    worker,
    worker2,
    leadChat,
    workerChat,
    worker2Chat,
    currentStopRev,
  };
}

test("G126 P1-2: same-millisecond backlog stays queued while post-enable work in the same millisecond gets 1 attempt", (t) => {
  const f = setupMailFixture(t);
  assert.equal(f.dispatcher.autoDispatchState().enabled, false);

  const realNow = Date.now;
  const frozenMs = 1_800_000_000_000;
  Date.now = () => frozenMs;
  t.after(() => {
    Date.now = realNow;
  });

  // 1. Backlog committed at exact frozen millisecond T BEFORE setAutoDispatch(true).
  const backlog = f.mail.submit(f.lead.id, {
    to: f.worker.id,
    key: "same-ms-backlog-" + randomUUID(),
    text: "Committed before enable at exact T",
    kind: "task",
  }).work;
  assert.equal(backlog.createdAt, frozenMs);

  // 2. Enable auto-dispatch in the EXACT SAME millisecond T.
  const enabled = f.dispatcher.setAutoDispatch(true);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.since, frozenMs);
  assert.equal(enabled.cutoffWorkRowId, f.mail.workRowId(backlog.id));

  // 3. New work committed in the EXACT SAME millisecond T AFTER enable.
  const fresh = f.mail.submit(f.lead.id, {
    to: f.worker.id,
    key: "same-ms-fresh-" + randomUUID(),
    text: "Committed after enable at exact T",
    kind: "task",
  }).work;
  assert.equal(fresh.createdAt, frozenMs);
  assert.ok(f.mail.workRowId(fresh.id) > enabled.cutoffWorkRowId);

  const rev = f.currentStopRev(f.workerChat.id);

  // Backlog at same millisecond T MUST stay queued (0 messages, 0 attempts).
  assert.equal(
    f.mail.attachAutoDispatch(backlog.id, f.workerChat.id, () => {}, {
      expectedStopRevision: rev,
      policyUpdatedAt: 1,
      autoDispatchSince: enabled.since,
      cutoffWorkRowId: enabled.cutoffWorkRowId,
    }),
    null,
  );
  assert.equal(f.mail.get(backlog.id).status, "queued");
  assert.equal(f.store.messages(f.workerChat.id).length, 0);

  // Fresh task at same millisecond T gets admitted & attached once.
  const mid = f.mail.attachAutoDispatch(fresh.id, f.workerChat.id, () => {}, {
    expectedStopRevision: rev,
    policyUpdatedAt: 1,
    autoDispatchSince: enabled.since,
    cutoffWorkRowId: enabled.cutoffWorkRowId,
  });
  assert.ok(mid);
  assert.equal(f.mail.get(fresh.id).status, "dispatched");
  assert.equal(f.store.inputDispatchAllowed(f.store.message(mid!)!), true);

  // Single-attempt invariant: cannot re-attach an already attempted work item.
  assert.equal(
    f.mail.attachAutoDispatch(fresh.id, f.workerChat.id, () => {}, {
      expectedStopRevision: rev,
      policyUpdatedAt: 1,
      autoDispatchSince: enabled.since,
      cutoffWorkRowId: enabled.cutoffWorkRowId,
    }),
    null,
  );
});

test("G126 P1-1: Stop + Resume during async prep invalidates stale autoDispatch receipt at both inputDispatchAllowed and final agent.beforeTurn", (t) => {
  const f = setupMailFixture(t);
  const enabled = f.dispatcher.setAutoDispatch(true);
  const work = f.mail.submit(f.lead.id, {
    to: f.worker.id,
    key: "p1-1-stop-resume-" + randomUUID(),
    text: "Run on Gemini after Stop+Resume check",
    kind: "task",
  }).work;
  const revBefore = f.currentStopRev(f.workerChat.id);
  const mid = f.mail.attachAutoDispatch(work.id, f.workerChat.id, () => {}, {
    expectedStopRevision: revBefore,
    policyUpdatedAt: 1,
    autoDispatchSince: enabled.since,
    cutoffWorkRowId: enabled.cutoffWorkRowId,
  })!;
  assert.ok(mid);
  f.store.patchMessage(mid, { status: "sending" });

  // Invoke real createBeforeTurnGuard from src/manager-agent-pool.ts to test the exact final pre-send gate.
  const fakeAgent: any = {};
  const lanes = new LaneRuntime();
  lanes.setAgent(f.workerChat.id, fakeAgent);
  const beforeTurn = createBeforeTurnGuard(
    createTestManagerContext({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      dispatcher: f.dispatcher,
      lanes,
      continuationStopSnapshot: (c: any) =>
        f.ownerStops.snapshot(c, {
          laneControl: c.status === "paused_by_owner" ? "paused" : "open",
          projectControl: f.mail.projectMode(c.project) === "paused" ? "paused" : "open",
        }),
    }),
    f.workerChat.id,
    fakeAgent,
  );

  // Paired control WITHOUT Stop+Resume: 1 transmission passes both inputDispatchAllowed and beforeTurn.
  assert.equal(autoAdmittedInput(f.store.db, f.store.message(mid)!), true);
  assert.equal(f.store.inputDispatchAllowed(f.store.message(mid)!), true);
  assert.doesNotThrow(() => beforeTurn({ threadId: "worker-native", clientUserMessageId: mid }));

  // Now simulate Stop then Resume back to auto on the recipient project during async prep (e.g. Gemini awaits).
  const stopped = f.ownerStops.transitionProject(
    f.project,
    {
      scope: "project",
      targetId: f.project,
      expectedRevision: 0,
      operationId: "op-stop-" + randomUUID(),
      action: "stop",
      at: new Date().toISOString(),
    },
    () => {},
  );
  assert.equal(stopped.status, "applied");
  const resumed = f.ownerStops.transitionProject(
    f.project,
    {
      scope: "project",
      targetId: f.project,
      expectedRevision: 1,
      operationId: "op-resume-" + randomUUID(),
      action: "resume",
      at: new Date().toISOString(),
    },
    () => {},
  );
  assert.equal(resumed.status, "applied");
  assert.equal(f.mail.projectMode(f.project), "auto", "Project is back to open/auto");
  assert.notEqual(f.currentStopRev(f.workerChat.id), revBefore, "Stop revision incremented after Stop+Resume");

  // Both Store.inputDispatchAllowed AND final agent.beforeTurn MUST refuse -> 0 transmissions!
  assert.equal(autoAdmittedInput(f.store.db, f.store.message(mid)!), false);
  assert.equal(f.store.inputDispatchAllowed(f.store.message(mid)!), false);
  assert.throws(
    () => beforeTurn({ threadId: "worker-native", clientUserMessageId: mid }),
    /Stop revision changed|chat state changed/i,
  );
});


test("G126 U10 + P2-1: canCloseStaleRunning is fail-closed without runtime provider, respects settledPriorCheck, and matches cancelInTransaction", (t) => {
  const f = setupMailFixture(t);
  const ownerMid = "owner-" + randomUUID();
  f.store.enqueue(f.leadChat.id, ownerMid, "Long task", []);
  f.store.patchMessage(ownerMid, { status: "accepted", nativeTurnId: "t1" });
  const ownerTask = f.tasks.bind(f.leadChat.id, ownerMid)!;

  // Fail-closed when runtime provider is absent!
  f.store.update(f.leadChat.id, { status: "completed" });
  assert.equal(f.mail.canCloseStaleRunning(f.mail.get(ownerTask.id), undefined), false);
  assert.throws(() => f.mail.cancel(ownerTask.id), /Cancellation is only available/i);

  // Active accepted input without settledPriorCheck blocks both read & write.
  assert.equal(f.mail.canCloseStaleRunning(f.mail.get(ownerTask.id), () => false), false);
  assert.throws(() => f.mail.cancel(ownerTask.id, { assertConversationInactive: () => {} }), /still running/i);

  // Once ownerMid is completed -> BOTH canCloseStaleRunning AND cancel agree!
  f.store.patchMessage(ownerMid, { status: "completed", completionPending: false });
  assert.equal(f.mail.canCloseStaleRunning(f.mail.get(ownerTask.id), () => true), false, "Busy runtime still blocks");
  assert.equal(f.mail.canCloseStaleRunning(f.mail.get(ownerTask.id), () => false), true, "Settled prior input matches cancel");

  // Open child blocks both read & write.
  const child = f.mail.submit(f.lead.id, {
    to: f.worker.id,
    key: "child-" + randomUUID(),
    parent: ownerTask.id,
    text: "Open child",
  }).work;
  assert.equal(f.mail.canCloseStaleRunning(f.mail.get(ownerTask.id), () => false), false);
  assert.throws(() => f.mail.cancel(ownerTask.id, { assertConversationInactive: () => {} }), /unfinished child works/i);
  f.mail.cancel(child.id);

  // Now eligible -> cancel succeeds and clears activeTaskId.
  assert.equal(f.mail.canCloseStaleRunning(f.mail.get(ownerTask.id), () => false), true);
  const closed = f.mail.cancel(ownerTask.id, { assertConversationInactive: () => {} });
  assert.equal(closed.status, "cancelled");
  assert.equal(f.store.get(f.leadChat.id).activeTaskId, undefined);
});

test("G126 P1-4 + U12: hiding an un-restored recovery copy preserves localStorage text+attachments; explicit Discard deletes it", () => {
  const storage = makeMemoryStorage();
  const chatId = "chat-p1-4";
  const oldFiles = [{ id: "f-old", name: "spec.png" }];
  storage.setItem("aw-draft-" + chatId, "Old text");
  storage.setItem("aw-files-" + chatId, JSON.stringify(oldFiles));
  const intent = beginComposerIntent(
    storage,
    chatId,
    { id: "intent-old", text: "Old text", attachments: ["f-old"], mode: "immediate" },
    oldFiles,
    "cleared-v1",
  );
  // User types a newer draft before late 409 arrives -> rejectComposerIntent returns null and keeps durable recovery copy!
  storage.setItem("aw-draft-" + chatId, "New draft");
  storage.setItem("aw-draft-version-" + chatId, "new-v2");
  const restored = rejectComposerIntent(storage, chatId, intent, "rej-v3");
  assert.equal(restored, null);
  assert.equal(savedIntents(storage, chatId).length, 1);
  assert.equal(savedIntents(storage, chatId)[0].outcome, "rejected");
  assert.deepEqual(savedIntents(storage, chatId)[0].draftSnapshot?.files, oldFiles);

  // Render restored vs recovery-copy PendingInputMessage:
  const recoveryItem: PendingInput = {
    id: intent.id,
    chatId,
    text: "Old text",
    attachments: oldFiles,
    phase: "rejected",
    restored: false,
    error: "409",
  };
  const restoredItem: PendingInput = { ...recoveryItem, id: "intent-restored", restored: true };

  const recoveryHtml = renderToStaticMarkup(
    React.createElement(PendingInputMessage, { input: recoveryItem, onHide: () => {}, onDiscard: () => {} }),
  );
  assert.match(recoveryHtml, /Only saved copy/);
  assert.match(recoveryHtml, /pending-input-dismiss[^>]*>Hide</);
  assert.match(recoveryHtml, /pending-input-discard[^>]*>Delete copy</);

  const restoredHtml = renderToStaticMarkup(
    React.createElement(PendingInputMessage, { input: restoredItem, onHide: () => {}, onDiscard: () => {} }),
  );
  assert.doesNotMatch(restoredHtml, /Delete copy/);
  assert.match(restoredHtml, /pending-input-dismiss[^>]*>×<\/button>/);

  // Hiding does NOT touch storage -> copy + attachments survive pane swap & reload;
  // only explicit Discard (acknowledgeComposerIntent) deletes it.
  assert.equal(savedIntents(storage, chatId).length, 1);
  acknowledgeComposerIntent(storage, chatId, intent.id);
  assert.equal(savedIntents(storage, chatId).length, 0);

  // pruneRestoredRejected still auto-prunes restored===true while preserving restored===false.
  const pruned = pruneRestoredRejected({ a: restoredItem, b: recoveryItem }, chatId);
  assert.equal(pruned.a, undefined);
  assert.ok(pruned.b);
});

test("G126 Variant A + P2-2: defaultSendModeForChat picks immediate on running Codex and after_step on running Gemini/Claude", () => {
  assert.equal(defaultSendModeForChat({ status: "idle", engine: "gemini" }, false), "immediate");
  assert.equal(defaultSendModeForChat({ status: "running", engine: "codex" }, true), "immediate");
  assert.equal(defaultSendModeForChat({ status: "running", engine: "codex" }, false), "immediate");
  assert.equal(defaultSendModeForChat({ status: "running", engine: "gemini" }, false), "after_step");
  assert.equal(defaultSendModeForChat({ status: "running", engine: "claude" }, false), "after_step");
  assert.equal(deliveryLabel("immediate", true), "Interrupt and send");

  // Verify both Primary and Split share useChatComposer -> useComposerActions and pass nextHasFiles to defaultSendModeForChat on accepted ACK (P2-2).
  const composerSrc = fs.readFileSync(new URL("../ui/use-chat-composer.ts", import.meta.url), "utf8");
  const composerActionsSrc = fs.readFileSync(new URL("../ui/use-composer-actions.ts", import.meta.url), "utf8");
  const splitSrc = fs.readFileSync(new URL("../ui/split-pane.tsx", import.meta.url), "utf8");
  assert.match(composerSrc, /useComposerActions\(/);
  assert.match(composerActionsSrc, /defaultSendModeForChat\(getContext\(\)\.currentChat,\s*nextHasFiles\)/);
  assert.match(splitSrc, /useChatComposer\(\{[\s\S]*?source:\s*["']split["']/);

  // Verify honest 409 messages in src/manager-chat-routes.ts.
  assert.match(managerChatRoutesSource, /Answer the engine prompt before sending immediately/);
  assert.match(managerChatRoutesSource, /Wait for the engine to connect or choose After step/);
  assert.match(managerChatRoutesSource, /Current turn is still waiting for the first model response/);
});

test("G126 P2-4 + U3 + CSS: formatProjectName/formatWorkAddress render human project/lane names without raw UUID", () => {
  const projId = "11111111-1111-4111-8111-111111111111";
  const projects = [
    {
      id: projId,
      name: "DemoProject",
      entities: [
        { project: projId, entity: "Lead-Advisor", title: "Lead-Advisor" },
        { project: projId, entity: "Router-Node", title: "Router-Node" },
      ],
    },
  ];
  assert.equal(formatProjectName(projId, projects), "DemoProject");
  assert.equal(formatWorkAddress(`${projId}/Lead-Advisor`, projects), "DemoProject/Lead-Advisor");
  assert.equal(formatWorkAddress("Normal title with A/B slash", projects), "Normal title with A/B slash");

  const css = fs.readFileSync(new URL("../ui/theme.css", import.meta.url), "utf8");
  assert.match(css, /--border:\s*#8ab6e024/);
  assert.match(css, /--green:\s*#a1d5bf/);
  assert.match(css, /--selected:\s*#253b57/);
  assert.match(css, /body \.dispatcher-details,\s*body \.session-details/);
  assert.match(css, /body \.work-dialog\s*\{[\s\S]*?var\(--panel-paint\)/);
  assert.match(css, /body \.message-body td:first-child\s*\{[\s\S]*?min-width:\s*96px/);
});

test("G126-r3 R2-P1-2: first config activation uses atomic BEGIN IMMEDIATE across two SQLite connections and fails closed on busy/unreadable non-empty table", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cohavero-r2-p1-2-"));
  const dbPath = path.join(tmpDir, "workspace.sqlite");
  const storeA = new Store(dbPath);
  const storeB = new Store(dbPath);
  t.after(() => {
    storeB.close();
    storeA.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const mailA = new WorkspaceMail(storeA);
  const project = randomUUID();
  const projRoot = path.join(tmpDir, "projects", "P");
  fs.mkdirSync(path.join(projRoot, ".cohavero"), { recursive: true });
  fs.writeFileSync(
    path.join(projRoot, ".cohavero", "project.json"),
    JSON.stringify({ schemaVersion: 1, projectId: project, name: "P", description: "", revision: 1 }),
  );
  const specs = ["Lead", "Worker"].map((entity) => ({
    project,
    entity,
    title: entity,
    charter: path.join(projRoot, `${entity}.md`),
    cwd: projRoot,
    available: true,
    archived: false,
  })) as any[];
  mailA.sync(specs);
  const lead = mailA.resolve(`${project}/Lead`);
  const worker = mailA.resolve(`${project}/Worker`);
  const preWork = mailA.submit(lead.id, { to: worker.id, kind: "task", key: "pre-config-work", text: "Backlog before start" }).work;
  const preRowId = mailA.workRowId(preWork.id);
  assert.ok(preRowId >= 1);

  // Initialize dispatcher_meta('activation') on storeA so storeB only needs the auto_dispatch BEGIN IMMEDIATE.
  new Dispatcher({ manualMode: true, projects: path.join(tmpDir, "projects"), userRoot: tmpDir, autoDispatchEnabled: false } as any, storeA, {
    specs: () => specs,
    changed: () => {},
  });

  // Case 1: Connection A holds an active BEGIN IMMEDIATE write lock while Connection B (busy_timeout=0)
  // tries to initialize Dispatcher with autoDispatchEnabled=true on a busy non-empty table -> MUST fail closed!
  storeB.db.exec("PRAGMA busy_timeout = 0");
  storeA.db.exec("BEGIN IMMEDIATE");
  let dispLocked!: Dispatcher;
  try {
    dispLocked = new Dispatcher(
      { manualMode: true, projects: path.join(tmpDir, "projects"), userRoot: tmpDir, autoDispatchEnabled: true } as any,
      storeB,
      { specs: () => specs, changed: () => {} },
    );
  } finally {
    storeA.db.exec("COMMIT");
    storeB.db.exec("PRAGMA busy_timeout = 5000");
  }
  assert.equal(dispLocked.autoDispatchState().enabled, false, "Busy lock failure must NOT fabricate enabled=true with cutoffWorkRowId=0");
  assert.ok(dispLocked.error.includes("Failed to record auto-start cutoff"));
  assert.equal(storeA.db.prepare("SELECT data FROM dispatcher_meta WHERE id='auto_dispatch'").get(), undefined);

  // Case 2: Two connections cleanly serialize: Connection A commits a 2nd backlog work, then Connection B
  // initializes Dispatcher(autoDispatchEnabled=true) inside BEGIN IMMEDIATE -> cutoffWorkRowId covers BOTH backlog rows!
  const preWork2 = mailA.submit(lead.id, { to: worker.id, kind: "task", key: "pre-config-work-2", text: "Second backlog" }).work;
  const preRowId2 = mailA.workRowId(preWork2.id);
  const dispOk = new Dispatcher(
    { manualMode: true, projects: path.join(tmpDir, "projects"), userRoot: tmpDir, autoDispatchEnabled: true } as any,
    storeB,
    { specs: () => specs, changed: () => {} },
  );
  const state = dispOk.autoDispatchState();
  assert.equal(state.enabled, true);
  assert.equal(state.cutoffWorkRowId, preRowId2, "Atomic BEGIN IMMEDIATE must capture MAX(rowid) covering all committed backlog");
  assert.ok(preRowId <= state.cutoffWorkRowId && preRowId2 <= state.cutoffWorkRowId);
  const postWork = mailA.submit(lead.id, { to: worker.id, kind: "task", key: "post-config-work", text: "New after enable" }).work;
  assert.ok(mailA.workRowId(postWork.id) > state.cutoffWorkRowId);

  // Case 3: Direct read error on non-empty workspace_work during setAutoDispatch(true) -> throws and stays closed!
  dispOk.setAutoDispatch(false);
  assert.equal(dispOk.autoDispatchState().enabled, false);
  const origPrepare = storeB.db.prepare.bind(storeB.db);
  (storeB.db as any).prepare = (sql: string) => {
    if (sql.includes("MAX(rowid)")) throw new Error("simulated sqlite read failure");
    return origPrepare(sql);
  };
  try {
    assert.throws(() => dispOk.setAutoDispatch(true), /simulated sqlite read failure/);
    assert.equal(dispOk.autoDispatchState().enabled, false);
  } finally {
    (storeB.db as any).prepare = origPrepare;
  }
});


test("G126-r3 R2-P2-1: /api/insights?view=summary invalidates HTTP 304 ETag in BOTH directions when only in-memory runtime busy changes", async (t) => {
  const f = setupMailFixture(t);
  const insights = new WorkspaceInsights(f.store, f.mail);
  t.after(() => insights.close());

  const ownerMid = "in-r2-p2-1-" + randomUUID();
  f.store.enqueue(f.leadChat.id, ownerMid, "Stale owner task", []);
  f.store.patchMessage(ownerMid, { status: "completed", completionPending: false });
  const ownerWork = f.tasks.bind(f.leadChat.id, ownerMid)!;
  f.store.update(f.leadChat.id, { status: "idle", activeTaskId: ownerWork.id });
  insights.sync(new Map());
  let runtimeBusy = false;

  const callSummary = async (ifNoneMatch?: string) => {
    let statusCode = 0;
    let bodyText = "";
    const headers: Record<string, string> = {};
    const req: any = { method: "GET", headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : {} };
    const res: any = {
      req,
      destroyed: false,
      getHeader: (k: string) => headers[k.toLowerCase()],
      setHeader: (k: string, v: any) => { headers[k.toLowerCase()] = String(v); },
      writeHead: (code: number, h?: Record<string, any>) => {
        statusCode = code;
        if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = String(v);
      },
      end: (chunk?: any) => { bodyText = chunk ? String(chunk) : ""; },
    };
    const url = new URL("http://127.0.0.1/api/insights?view=summary");
    const summaryLanes = new LaneRuntime();
    if (runtimeBusy) summaryLanes.setPumping(f.leadChat.id, true);
    await handleManagerReadRoute(
      req,
      res,
      url,
      ["api", "insights"],
      createTestManagerContext({
        cfg: f.cfg,
        store: f.store,
        workspaceMail: f.mail,
        insights,
        dispatcher: f.dispatcher,
        lanes: summaryLanes,
      }),
    );
    return { statusCode, etag: headers["etag"], body: bodyText ? JSON.parse(bodyText) : null };
  };

  // 1. Initial idle -> 200 with canCloseStale=true
  const r1 = await callSummary();
  assert.equal(r1.statusCode, 200);
  assert.ok(r1.etag);
  const item1 = r1.body.items.find((x: any) => x.workId === ownerWork.id);
  assert.equal(item1?.canCloseStale, true);

  // 2. Unchanged runtimeBusy=false with same ETag -> 304 Not Modified
  const r1Cached = await callSummary(r1.etag);
  assert.equal(r1Cached.statusCode, 304);

  // 3. Flip ONLY in-memory runtimeBusy=true (0 DB writes!) with old ETag -> 200 and canCloseStale disappears!
  runtimeBusy = true;
  const r2 = await callSummary(r1.etag);
  assert.equal(r2.statusCode, 200, "Conditional GET MUST invalidate 304 when runtime busy turns true");
  assert.notEqual(r2.etag, r1.etag);
  const item2 = r2.body.items.find((x: any) => x.workId === ownerWork.id);
  assert.ok(!item2?.canCloseStale, "canCloseStale must disappear when runtime becomes busy");

  // 4. Flip ONLY in-memory runtimeBusy=false (0 DB writes!) with r2 ETag -> 200 and canCloseStale reappears!
  runtimeBusy = false;
  const r3 = await callSummary(r2.etag);
  assert.equal(r3.statusCode, 200, "Conditional GET MUST invalidate 304 when runtime busy turns false");
  assert.notEqual(r3.etag, r2.etag);
  const item3 = r3.body.items.find((x: any) => x.workId === ownerWork.id);
  assert.equal(item3?.canCloseStale, true, "canCloseStale must reappear when runtime becomes idle");
});


test("G126-r3 R2-P2-3: failed storage removal preserves sole copy, returns false, suppresses discard sync, and succeeds on retry in both panes", () => {
  const backing = new Map<string, string>();
  let failWrites = false;
  const rawStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (k: string) => (backing.has(k) ? backing.get(k)! : null),
    setItem: (k: string, v: string) => {
      if (failWrites) throw new Error("QuotaExceededError");
      backing.set(k, String(v));
    },
    removeItem: (k: string) => {
      if (failWrites) throw new Error("SecurityError");
      backing.delete(k);
    },
  };
  const ls = new LocalStore(() => rawStorage);
  const chatId = "chat-r2-p2-3";
  ls.setItem("aw-draft-version-" + chatId, "v1");
  ls.setItem("aw-draft-" + chatId, "Sole saved text");
  ls.setItem("aw-files-" + chatId, JSON.stringify([{ id: "f-99", name: "proof.png" }]));
  const intent = beginComposerIntent(
    ls,
    chatId,
    { id: "intent-r2-p2-3", text: "Sole saved text", attachments: ["f-99"] },
    [{ id: "f-99", name: "proof.png" }],
    "v2",
  );
  ls.setItem("aw-draft-version-" + chatId, "v3");
  ls.setItem("aw-draft-" + chatId, "New draft on top");
  assert.equal(rejectComposerIntent(ls, chatId, intent, "v4"), null);

  // Fail browser storage writes/removals -> acknowledgeComposerIntent MUST return false & preserve copy!
  failWrites = true;
  assert.equal(acknowledgeComposerIntent(ls, chatId, intent.id), false);
  const afterFail = savedIntents(ls, chatId);
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].text, "Sole saved text");
  assert.deepEqual(afterFail[0].draftSnapshot?.files, [{ id: "f-99", name: "proof.png" }]);
  assert.ok(backing.get("aw-intent-" + chatId)?.includes("Sole saved text"), "Underlying localStorage still holds the copy");

  // Storage recovers -> retry succeeds cleanly and removes the entry!
  failWrites = false;
  assert.equal(acknowledgeComposerIntent(ls, chatId, intent.id), true);
  assert.equal(savedIntents(ls, chatId).length, 0);
  assert.equal(backing.has("aw-intent-" + chatId), false);

  // Verify BOTH Primary and Split delegate discard through useChatComposer -> usePendingIntents guarded behind `if (!removed)`!
  const composerSrc = fs.readFileSync(new URL("../ui/use-chat-composer.ts", import.meta.url), "utf8");
  const pendingIntentsSrc = fs.readFileSync(new URL("../ui/use-pending-intents.ts", import.meta.url), "utf8");
  const splitSrc = fs.readFileSync(new URL("../ui/split-pane.tsx", import.meta.url), "utf8");
  assert.match(splitSrc, /useChatComposer\(\{[\s\S]*?source:\s*["']split["']/);
  assert.match(composerSrc, /usePendingIntents\(/);
  assert.match(
    pendingIntentsSrc,
    /const removed = acknowledgeComposerIntent\(browserStorage, input\.chatId, input\.id\);\s*\r?\n\s*if \(!removed\) \{[\s\S]*?return false;\s*\r?\n\s*\}[\s\S]*?syncComposerIntent\(browserStorage,[\s\S]*?phase:\s*['"]discarded['"]/,
    "use-pending-intents.ts must check acknowledgeComposerIntent result before clearing UI or broadcasting discarded",
  );
});

test("G126-r4 R3-P1-3: invalid negative global cutoffWorkRowId closes API, revokes inputDispatchAllowed, and blocks beforeTurn on already-admitted input", (t) => {
  const f = setupMailFixture(t);
  for (let i = 1; i <= 5; i++) {
    f.mail.submit(f.lead.id, { to: f.worker.id, kind: "task", key: `r3-p1-3-pre-${i}`, text: `pre ${i}` });
  }
  const auto = f.dispatcher.setAutoDispatch(true);
  assert.equal(auto.cutoffWorkRowId, 5);
  const w6 = f.mail.submit(f.lead.id, { to: f.worker.id, kind: "task", key: "r3-p1-3-w6", text: "work 6" }).work;
  assert.equal(f.mail.workRowId(w6.id), 6);

  const mid = f.mail.attachAutoDispatch(w6.id, f.workerChat.id, () => {}, {
    expectedStopRevision: f.currentStopRev(f.workerChat.id),
    policyUpdatedAt: 1,
    autoDispatchSince: auto.since,
    cutoffWorkRowId: auto.cutoffWorkRowId,
  })!;
  assert.ok(mid);

  // Invoke real createBeforeTurnGuard from src/manager-agent-pool.ts
  const fakeAgent: any = {};
  const lanes = new LaneRuntime();
  lanes.setAgent(f.workerChat.id, fakeAgent);
  const beforeTurn = createBeforeTurnGuard(
    createTestManagerContext({
      cfg: f.cfg,
      store: f.store,
      workspaceMail: f.mail,
      dispatcher: f.dispatcher,
      lanes,
      continuationStopSnapshot: (c: any) => f.ownerStops.snapshot(c, { laneControl: "open", projectControl: "open" }),
    }),
    f.workerChat.id,
    fakeAgent,
  );

  // Control: valid global cutoffWorkRowId=5 passes all 3 gates.
  assert.equal(f.dispatcher.autoDispatchState().enabled, true);
  assert.equal(autoAdmittedInput(f.store.db, f.store.message(mid)!), true);
  assert.equal(f.store.inputDispatchAllowed(f.store.message(mid)!), true);
  assert.doesNotThrow(() => beforeTurn({ threadId: "worker-native", clientUserMessageId: mid }));

  // Corrupt global cutoffWorkRowId to -1 while keeping enabled=true and valid receipt (cutoff=5, rowid=6).
  f.store.db
    .prepare("UPDATE dispatcher_meta SET data=? WHERE id='auto_dispatch'")
    .run(JSON.stringify({ enabled: true, since: auto.since, cutoffWorkRowId: -1, updatedAt: auto.updatedAt + 1 }));

  assert.equal(isValidAutoDispatchMeta({ enabled: true, since: auto.since, cutoffWorkRowId: -1 }), false);
  assert.equal(f.dispatcher.autoDispatchState().enabled, false, "API autoDispatchState must report disabled");
  assert.equal(autoAdmittedInput(f.store.db, f.store.message(mid)!), false, "autoAdmittedInput must reject invalid negative global cutoff");
  assert.equal(f.store.inputDispatchAllowed(f.store.message(mid)!), false, "Store.inputDispatchAllowed must reject");
  assert.throws(() => beforeTurn({ threadId: "worker-native", clientUserMessageId: mid }), "Final beforeTurn must block with 0 sends");
});


test("G126-r4 R3-P1-5: two-tab discard retry in Tab 1 removes only A and preserves independent un-restored copy B (text + attachments) saved by Tab 2", () => {
  const shared = new Map<string, string>();
  let tab1Failing = false;
  const tab1Raw: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (k: string) => (shared.has(k) ? shared.get(k)! : null),
    setItem: (k: string, v: string) => {
      if (tab1Failing) throw new Error("QuotaExceededError");
      shared.set(k, String(v));
    },
    removeItem: (k: string) => {
      if (tab1Failing) throw new Error("SecurityError");
      shared.delete(k);
    },
  };
  const tab2Raw: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (k: string) => (shared.has(k) ? shared.get(k)! : null),
    setItem: (k: string, v: string) => { shared.set(k, String(v)); },
    removeItem: (k: string) => { shared.delete(k); },
  };
  const tab1 = new LocalStore(() => tab1Raw);
  const tab2 = new LocalStore(() => tab2Raw);
  const chatId = "chat-r3-p1-5";

  // 1. Tab 1 creates and rejects sole un-restored copy A (with attachment att-a).
  tab1.setItem("aw-draft-version-" + chatId, "v1");
  tab1.setItem("aw-draft-" + chatId, "Tab 1 copy (A)");
  tab1.setItem("aw-files-" + chatId, JSON.stringify([{ id: "att-a", name: "a.png" }]));
  const intentA = beginComposerIntent(
    tab1,
    chatId,
    { id: "intent-A", text: "Tab 1 copy (A)", attachments: ["att-a"] },
    [{ id: "att-a", name: "a.png" }],
    "v2",
  );
  tab1.setItem("aw-draft-version-" + chatId, "v3");
  tab1.setItem("aw-draft-" + chatId, "Other draft 1");
  assert.equal(rejectComposerIntent(tab1, chatId, intentA, "v4"), null);

  // 2. Tab 1 attempts to discard A while Tab 1's storage fails -> returns false, A preserved.
  tab1Failing = true;
  assert.equal(acknowledgeComposerIntent(tab1, chatId, intentA.id), false);
  assert.equal(savedIntents(tab1, chatId).length, 1);

  // 3. Meanwhile Tab 2 (healthy storage) saves and rejects independent un-restored copy B (with attachment att-b).
  tab2.setItem("aw-draft-version-" + chatId, "v5");
  tab2.setItem("aw-draft-" + chatId, "Independent Tab 2 copy (B)");
  tab2.setItem("aw-files-" + chatId, JSON.stringify([{ id: "att-b", name: "b.pdf" }]));
  const intentB = beginComposerIntent(
    tab2,
    chatId,
    { id: "intent-B", text: "Independent Tab 2 copy (B)", attachments: ["att-b"] },
    [{ id: "att-b", name: "b.pdf" }],
    "v6",
  );
  tab2.setItem("aw-draft-version-" + chatId, "v7");
  tab2.setItem("aw-draft-" + chatId, "Other draft 2");
  assert.equal(rejectComposerIntent(tab2, chatId, intentB, "v8"), null);
  assert.equal(savedIntents(tab2, chatId).length, 2);

  // 4. Tab 1 storage recovers -> retry discard A MUST delete ONLY A and keep B intact!
  tab1Failing = false;
  assert.equal(acknowledgeComposerIntent(tab1, chatId, intentA.id), true);

  // 5. Simulate full reload of BOTH tabs (fresh LocalStore instances over shared backing storage).
  const reloadedTab1 = new LocalStore(() => tab2Raw);
  const reloadedTab2 = new LocalStore(() => tab2Raw);
  for (const reloaded of [reloadedTab1, reloadedTab2, tab1, tab2]) {
    const remaining = savedIntents(reloaded, chatId);
    assert.equal(remaining.length, 1, "Only B must remain after Tab 1 deletes A");
    assert.equal(remaining[0].id, "intent-B");
    assert.equal(remaining[0].text, "Independent Tab 2 copy (B)");
    assert.deepEqual(remaining[0].attachments, ["att-b"]);
    assert.deepEqual(remaining[0].draftSnapshot?.files, [{ id: "att-b", name: "b.pdf" }]);
  }
});

function makeWebStorage(
  backing: Map<string, string>,
  hooks?: {
    onGetItem?: (k: string) => void;
    onSetItem?: (k: string, v: string) => void;
    onRemoveItem?: (k: string) => void;
  },
): BackingStorage {
  return {
    get length() {
      return backing.size;
    },
    key(index: number) {
      const keys = [...backing.keys()];
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    getItem(k: string) {
      hooks?.onGetItem?.(k);
      return backing.has(k) ? backing.get(k)! : null;
    },
    setItem(k: string, v: string) {
      hooks?.onSetItem?.(k, String(v));
      backing.set(k, String(v));
    },
    removeItem(k: string) {
      hooks?.onRemoveItem?.(k);
      backing.delete(k);
    },
  };
}


test("G126-r5 R4-P1-3: interleaved cross-tab ops and quota failure on larger write preserve independent copy B (text + attachments) after reload without touching B's key", () => {
  const shared = new Map<string, string>();
  const chatId = "chat-r4-p1-3";

  // Part 1: Interleaving Tab 1 acknowledge(A) with Tab 2 begin(B)+reject(B) right between Tab 1's read and removeItem!
  let interleaveDone = false;
  const tab1MutatedKeys: string[] = [];
  const tab2Store = new LocalStore(() => makeWebStorage(shared));
  const tab1Raw = makeWebStorage(shared, {
    onGetItem(k) {
      if (!interleaveDone && k.includes("intent-A") && shared.has(k)) {
        // Right after Tab 1 reads A during acknowledge, Tab 2 concurrently saves & rejects independent copy B!
        interleaveDone = true;
        tab2Store.setItem("aw-draft-version-" + chatId, "v-b1");
        tab2Store.setItem("aw-draft-" + chatId, "Independent B during interleave");
        tab2Store.setItem("aw-files-" + chatId, JSON.stringify([{ id: "att-b1", name: "b-interleave.pdf" }]));
        const b = beginComposerIntent(
          tab2Store,
          chatId,
          { id: "intent-B", text: "Independent B during interleave", attachments: ["att-b1"] },
          [{ id: "att-b1", name: "b-interleave.pdf" }],
          "v-b2",
        );
        tab2Store.setItem("aw-draft-version-" + chatId, "v-b3");
        tab2Store.setItem("aw-draft-" + chatId, "New Tab 2 draft");
        assert.equal(rejectComposerIntent(tab2Store, chatId, b, "v-b4"), null);
      }
    },
    onSetItem(k) {
      tab1MutatedKeys.push("set:" + k);
    },
    onRemoveItem(k) {
      tab1MutatedKeys.push("rm:" + k);
    },
  });
  const tab1Store = new LocalStore(() => tab1Raw);

  // Seed copy A in Tab 1 (before enabling interleaving trigger)
  interleaveDone = true;
  tab1Store.setItem("aw-draft-version-" + chatId, "v-a1");
  tab1Store.setItem("aw-draft-" + chatId, "Copy A");
  tab1Store.setItem("aw-files-" + chatId, JSON.stringify([{ id: "att-a1", name: "a.txt" }]));
  const a = beginComposerIntent(
    tab1Store,
    chatId,
    { id: "intent-A", text: "Copy A", attachments: ["att-a1"] },
    [{ id: "att-a1", name: "a.txt" }],
    "v-a2",
  );
  tab1Store.setItem("aw-draft-version-" + chatId, "v-a3");
  tab1Store.setItem("aw-draft-" + chatId, "Other draft 1");
  assert.equal(rejectComposerIntent(tab1Store, chatId, a, "v-a4"), null);

  // Arm interleave trigger and execute Tab 1 acknowledge(A)
  tab1MutatedKeys.length = 0;
  interleaveDone = false;
  assert.equal(acknowledgeComposerIntent(tab1Store, chatId, "intent-A"), true);
  assert.equal(interleaveDone, true, "Tab 2 must have saved B right between Tab 1 read and remove");
  assert.ok(
    tab1MutatedKeys.every((op) => op.includes("intent-A") && !op.includes("intent-B")),
    `Tab 1 deletion of A must touch ONLY A's key, got ${JSON.stringify(tab1MutatedKeys)}`,
  );

  // Reload fresh LocalStore -> B (with text + attachments) must survive 100% intact!
  const reload1 = new LocalStore(() => makeWebStorage(shared));
  const afterInterleave = savedIntents(reload1, chatId);
  assert.equal(afterInterleave.length, 1);
  assert.equal(afterInterleave[0].id, "intent-B");
  assert.equal(afterInterleave[0].text, "Independent B during interleave");
  assert.deepEqual(afterInterleave[0].attachments, ["att-b1"]);
  assert.deepEqual(afterInterleave[0].draftSnapshot?.files, [{ id: "att-b1", name: "b-interleave.pdf" }]);

  // Part 2: QuotaExceededError on large intent C where a smaller write WOULD succeed (even after prior failure in Tab 1)!
  let quotaBytesLimit: number | null = null;
  let failRemovals = false;
  const quotaOps: string[] = [];
  const quotaTab1Raw = makeWebStorage(shared, {
    onSetItem(k, v) {
      quotaOps.push("set:" + k + ":" + v.length);
      if (quotaBytesLimit !== null && k.startsWith("aw-intent-") && v.length > quotaBytesLimit) {
        throw new Error("QuotaExceededError");
      }
    },
    onRemoveItem(k) {
      quotaOps.push("rm:" + k);
      if (failRemovals && k.startsWith("aw-intent-")) throw new Error("SecurityError");
    },
  });
  const quotaTab1 = new LocalStore(() => quotaTab1Raw);
  // Add copy A2 via Tab 1, fail its removal, then attempt huge C under a byte limit where smaller writes succeed!
  quotaTab1.setItem("aw-draft-version-" + chatId, "v-a2-1");
  quotaTab1.setItem("aw-draft-" + chatId, "A2");
  quotaTab1.setItem("aw-files-" + chatId, "[]");
  const a2 = beginComposerIntent(quotaTab1, chatId, { id: "intent-A2", text: "A2", attachments: [] }, [], "v-a2-2");
  quotaTab1.setItem("aw-draft-version-" + chatId, "v-a2-3");
  quotaTab1.setItem("aw-draft-" + chatId, "Draft before C");
  assert.equal(rejectComposerIntent(quotaTab1, chatId, a2, "v-a2-4"), null);

  failRemovals = true;
  assert.equal(acknowledgeComposerIntent(quotaTab1, chatId, "intent-A2"), false);
  failRemovals = false;

  quotaOps.length = 0;
  quotaBytesLimit = 400; // Smaller writes (<=400B) SUCCEED; large C (>900B) FAILS quota!
  const largeText = "Large outgoing payload C ".repeat(40);
  quotaTab1.setItem("aw-draft-version-" + chatId, "v-c1");
  quotaTab1.setItem("aw-draft-" + chatId, largeText);
  quotaTab1.setItem("aw-files-" + chatId, JSON.stringify([{ id: "att-c", name: "big.bin" }]));
  assert.throws(
    () =>
      beginComposerIntent(
        quotaTab1,
        chatId,
        { id: "intent-C", text: largeText, attachments: ["att-c"] },
        [{ id: "att-c", name: "big.bin" }],
        "v-c2",
      ),
    /safely save/,
  );
  // Must NOT have issued any compensating write or touched intent-B or intent-A2!
  const intentOps = quotaOps.filter((op) => op.includes("aw-intent-"));
  assert.equal(intentOps.length, 1, `Expected only the single failed attempt on intent-C, got ${JSON.stringify(intentOps)}`);
  assert.ok(intentOps[0].includes("intent-C"));

  const reload2 = new LocalStore(() => makeWebStorage(shared));
  const afterQuota = savedIntents(reload2, chatId);
  assert.deepEqual(afterQuota.map((x) => x.id), ["intent-B", "intent-A2"]);
  assert.equal(afterQuota[0].text, "Independent B during interleave");
  assert.deepEqual(afterQuota[0].draftSnapshot?.files, [{ id: "att-b1", name: "b-interleave.pdf" }]);

  // Part 3: Sequential quota-failure case even on minimal 3-method storage (no length/key):
  // Tab 1 fails write while holding [A], Tab 2 saves [A,B], Tab 1 tries huge [A,B,C] -> NO compensating rollback of [A] clobbers B!
  const legacyShared = new Map<string, string>();
  let legacyFailAll = false;
  let legacyLimit: number | null = null;
  const legacyOps: string[] = [];
  const legacyTab1 = new LocalStore(() => ({
    getItem: (k) => (legacyShared.has(k) ? legacyShared.get(k)! : null),
    setItem: (k, v) => {
      legacyOps.push(`set:${k}:${v.length}`);
      if (legacyFailAll && k.startsWith("aw-intent-")) throw new Error("QuotaExceededError");
      if (legacyLimit !== null && k.startsWith("aw-intent-") && v.length > legacyLimit) throw new Error("QuotaExceededError");
      legacyShared.set(k, v);
    },
    removeItem: (k) => {
      legacyOps.push(`rm:${k}`);
      if (legacyFailAll && k.startsWith("aw-intent-")) throw new Error("SecurityError");
      legacyShared.delete(k);
    },
  }));
  const legacyTab2 = new LocalStore(() => ({
    getItem: (k) => (legacyShared.has(k) ? legacyShared.get(k)! : null),
    setItem: (k, v) => { legacyShared.set(k, v); },
    removeItem: (k) => { legacyShared.delete(k); },
  }));
  legacyTab1.setItem("aw-draft-version-leg", "1");
  legacyTab1.setItem("aw-draft-leg", "A");
  legacyTab1.setItem("aw-files-leg", "[]");
  const legA = beginComposerIntent(legacyTab1, "leg", { id: "leg-A", text: "A", attachments: [] }, [], "2");
  legacyTab1.setItem("aw-draft-version-leg", "3");
  assert.equal(rejectComposerIntent(legacyTab1, "leg", legA, "4"), null);
  legacyFailAll = true;
  assert.equal(acknowledgeComposerIntent(legacyTab1, "leg", "leg-A"), false);
  legacyFailAll = false;

  legacyTab2.setItem("aw-draft-version-leg", "5");
  legacyTab2.setItem("aw-draft-leg", "B-legacy");
  legacyTab2.setItem("aw-files-leg", JSON.stringify([{ id: "f-leg-b", name: "leg-b.png" }]));
  const legB = beginComposerIntent(
    legacyTab2,
    "leg",
    { id: "leg-B", text: "B-legacy", attachments: ["f-leg-b"] },
    [{ id: "f-leg-b", name: "leg-b.png" }],
    "6",
  );
  legacyTab2.setItem("aw-draft-version-leg", "7");
  assert.equal(rejectComposerIntent(legacyTab2, "leg", legB, "8"), null);

  legacyOps.length = 0;
  legacyLimit = 700; // [leg-A] (~200B) would fit, but [leg-A, leg-B, leg-C] (>1000B) exceeds quota!
  const legBig = "X".repeat(600);
  legacyTab1.setItem("aw-draft-version-leg", "9");
  legacyTab1.setItem("aw-draft-leg", legBig);
  assert.throws(
    () => beginComposerIntent(legacyTab1, "leg", { id: "leg-C", text: legBig, attachments: [] }, [], "10"),
    /safely save/,
  );
  assert.equal(legacyOps.filter((o) => o.includes("aw-intent-")).length, 1, "Must NEVER issue a compensating smaller setItem rollback");
  const legReload = new LocalStore(() => ({
    getItem: (k) => (legacyShared.has(k) ? legacyShared.get(k)! : null),
    setItem: (k, v) => { legacyShared.set(k, v); },
    removeItem: (k) => { legacyShared.delete(k); },
  }));
  const legRemaining = savedIntents(legReload, "leg");
  assert.deepEqual(legRemaining.map((x) => x.id), ["leg-A", "leg-B"]);
  assert.equal(legRemaining[1].text, "B-legacy");
  assert.deepEqual(legRemaining[1].draftSnapshot?.files, [{ id: "f-leg-b", name: "leg-b.png" }]);
});


test("G126-r6 R5-P1-2: r6 legacy deletion via per-ID tombstone preserves concurrent G125-r3 save B (ID, text, attachment) and parallel r6 deletions of two pre-upgrade records never resurrect", () => {
  // Part 1: Mixed-version upgrade (Tab 1 = r6, Tab 2 = live G125-r3 writing shared aw-intent-<chat>)
  const shared1 = new Map<string, string>();
  const chatId = "chat-r5-p1-2-upgrade";
  const legacyA = {
    id: "legacy-A",
    text: "Legacy copy A before upgrade",
    attachments: ["att-old-a"],
    draftSnapshot: {
      chatId,
      version: "v0",
      clearedVersion: "v1",
      text: "Legacy copy A before upgrade",
      files: [{ id: "att-old-a", name: "old-a.txt" }],
    },
    outcome: "rejected" as const,
  };
  const g125SavedB = {
    id: "g125-B",
    text: "Independent send B from legacy G125-r3 tab",
    attachments: ["att-g125-b"],
    draftSnapshot: {
      chatId,
      version: "v2",
      clearedVersion: "v3",
      text: "Independent send B from legacy G125-r3 tab",
      files: [{ id: "att-g125-b", name: "g125-proof.pdf" }],
    },
    outcome: "rejected" as const,
  };
  shared1.set("aw-intent-" + chatId, JSON.stringify({ version: 2, intents: [legacyA] }));

  let g125WroteB = false;
  const tabR6Ops: string[] = [];
  const tabR6Raw = makeWebStorage(shared1, {
    onGetItem(k) {
      if (!g125WroteB && k === "aw-intent-" + chatId) {
        // Right after r6 reads aw-intent-<chat> containing [A], the still-open G125-r3 tab saves [A, B] into aw-intent-<chat>!
        g125WroteB = true;
        shared1.set("aw-intent-" + chatId, JSON.stringify({ version: 2, intents: [legacyA, g125SavedB] }));
      }
    },
    onSetItem(k) {
      tabR6Ops.push("set:" + k);
    },
    onRemoveItem(k) {
      tabR6Ops.push("rm:" + k);
    },
  });
  const tabR6 = new LocalStore(() => tabR6Raw);

  assert.equal(acknowledgeComposerIntent(tabR6, chatId, "legacy-A"), true);
  assert.equal(g125WroteB, true, "Simulated G125-r3 tab must have written B between r6 read and completion");
  assert.ok(
    !tabR6Ops.some((op) => op === "set:aw-intent-" + chatId || op === "rm:aw-intent-" + chatId),
    `r6 must NEVER rewrite or delete shared G125-r3 key aw-intent-${chatId}, got ${JSON.stringify(tabR6Ops)}`,
  );

  // Full reload of r6 over shared storage -> A MUST be absent, B MUST retain exact ID, text, and attachment!
  const reloadMixed = new LocalStore(() => makeWebStorage(shared1));
  const afterMixed = savedIntents(reloadMixed, chatId);
  assert.equal(afterMixed.length, 1);
  assert.equal(afterMixed[0].id, "g125-B");
  assert.equal(afterMixed[0].text, "Independent send B from legacy G125-r3 tab");
  assert.deepEqual(afterMixed[0].attachments, ["att-g125-b"]);
  assert.deepEqual(afterMixed[0].draftSnapshot?.files, [{ id: "att-g125-b", name: "g125-proof.pdf" }]);

  // Part 2: Parallel deletion by TWO r6 tabs of TWO pre-upgrade legacy records [A, B]
  const shared2 = new Map<string, string>();
  const chatId2 = "chat-r5-p1-2-parallel";
  const preA = { id: "pre-A", text: "Pre A", attachments: [], outcome: "rejected" as const };
  const preB = { id: "pre-B", text: "Pre B", attachments: [], outcome: "rejected" as const };
  shared2.set("aw-intent-" + chatId2, JSON.stringify({ version: 2, intents: [preA, preB] }));

  let tab2Completed = false;
  const tab2Store = new LocalStore(() => makeWebStorage(shared2));
  const tab1Raw = makeWebStorage(shared2, {
    onGetItem(k) {
      if (!tab2Completed && k === "aw-intent-" + chatId2) {
        // While Tab 1 is mid-deletion of pre-A (right after reading legacy key), Tab 2 deletes pre-B!
        tab2Completed = true;
        assert.equal(acknowledgeComposerIntent(tab2Store, chatId2, "pre-B"), true);
      }
    },
  });
  const tab1Store = new LocalStore(() => tab1Raw);
  assert.equal(acknowledgeComposerIntent(tab1Store, chatId2, "pre-A"), true);
  assert.equal(tab2Completed, true);

  // Reload BOTH tabs -> NEITHER pre-A NOR pre-B resurrects!
  const reloadP1 = new LocalStore(() => makeWebStorage(shared2));
  const reloadP2 = new LocalStore(() => makeWebStorage(shared2));
  assert.deepEqual(savedIntents(reloadP1, chatId2), []);
  assert.deepEqual(savedIntents(reloadP2, chatId2), []);
});


test("G126-r7 R6-P2-2: PendingInputMessage honestly distinguishes legacy G125-r3 copies from permanently-deletable per-ID copies while preserving G125-r3 sibling B", () => {
  const shared = new Map<string, string>();
  const chatId = "chat-r6-p2-2";
  const legacyA = {
    id: "old-a",
    text: "Copy from G125-r3",
    attachments: ["att-1"],
    draftSnapshot: { chatId, version: "v0", clearedVersion: "v1", text: "Copy from G125-r3", files: [{ id: "att-1", name: "old.png" }] },
    outcome: "rejected" as const,
  };
  shared.set("aw-intent-" + chatId, JSON.stringify({ version: 2, intents: [legacyA] }));
  const store = new LocalStore(() => makeWebStorage(shared));

  // Add a fresh per-ID G126 rejected copy alongside legacyA
  store.setItem("aw-draft-version-" + chatId, "v2");
  store.setItem("aw-draft-" + chatId, "New per-key copy");
  store.setItem("aw-files-" + chatId, "[]");
  const freshIntent = beginComposerIntent(store, chatId, { id: "new-x", text: "New per-key copy", attachments: [] }, [], "v3");
  store.setItem("aw-draft-version-" + chatId, "v4");
  assert.equal(rejectComposerIntent(store, chatId, freshIntent, "v5"), null);

  assert.equal(isLegacyStoredIntent(store, chatId, "old-a"), true);
  assert.equal(isLegacyStoredIntent(store, chatId, "new-x"), false);

  const list = savedIntents(store, chatId);
  assert.equal(list.length, 2);
  const loadedLegacy = list.find((x) => x.id === "old-a")!;
  const loadedFresh = list.find((x) => x.id === "new-x")!;
  assert.equal(loadedLegacy.legacyStorage, true);
  assert.equal(loadedFresh.legacyStorage, undefined);
  // Server DTO must never include legacyStorage metadata!
  assert.equal("legacyStorage" in intentRequest(loadedLegacy), false);

  // Render PendingInputMessage for legacy copy -> MUST NOT claim irreversible deletion; MUST explain old-tab visibility!
  const legacyPending = pendingInput(loadedLegacy, chatId, loadedLegacy.draftSnapshot!.files, "rejected")!;
  assert.equal(legacyPending.legacyStorage, true);
  const legacyHtml = renderToStaticMarkup(
    React.createElement(PendingInputMessage, { input: legacyPending, onHide: () => {}, onDiscard: () => {} }),
  );
  assert.doesNotMatch(legacyHtml, /permanently/i, "Legacy copy must NOT claim irreversible deletion");
  assert.match(legacyHtml, /Remove from this version/);
  assert.match(legacyHtml, /previous version \(G125\)|older tabs/);

  // Render PendingInputMessage for new per-ID copy -> truthfully promises irreversible deletion!
  const freshPending = pendingInput(loadedFresh, chatId, [], "rejected")!;
  assert.equal(freshPending.legacyStorage, undefined);
  const freshHtml = renderToStaticMarkup(
    React.createElement(PendingInputMessage, { input: freshPending, onHide: () => {}, onDiscard: () => {} }),
  );
  assert.match(freshHtml, /Delete saved copy permanently/);
  assert.match(freshHtml, /Delete copy/);

  // Clearing legacyA while G125-r3 saves sibling B preserves B intact after reload, while clearing freshIntent deletes its sole key!
  const g125B = {
    id: "g125-sibling-b",
    text: "Independent B",
    attachments: ["att-b"],
    draftSnapshot: { chatId, version: "v6", clearedVersion: "v7", text: "Independent B", files: [{ id: "att-b", name: "b.txt" }] },
    outcome: "rejected" as const,
  };
  shared.set("aw-intent-" + chatId, JSON.stringify({ version: 2, intents: [legacyA, g125B] }));
  assert.equal(acknowledgeComposerIntent(store, chatId, "old-a"), true);
  assert.equal(acknowledgeComposerIntent(store, chatId, "new-x"), true);
  assert.equal([...shared.keys()].some((k) => k.includes("new-x")), false, "Per-ID key for new-x must be permanently deleted");

  const reloaded = new LocalStore(() => makeWebStorage(shared));
  const after = savedIntents(reloaded, chatId);
  assert.equal(after.length, 1);
  assert.equal(after[0].id, "g125-sibling-b");
  assert.equal(after[0].text, "Independent B");
  assert.deepEqual(after[0].draftSnapshot?.files, [{ id: "att-b", name: "b.txt" }]);
});

