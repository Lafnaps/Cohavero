import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Store } from "../src/store.ts";
import { WorkspaceMail } from "../src/workspace-mail.ts";
import {
  WorkspaceInsights,
  transcriptMessage,
} from "../src/workspace-insights.ts";
function fixture() {
  const store = new Store(":memory:");
  return {
    store,
    service: new WorkspaceInsights(store, new WorkspaceMail(store)),
    chat: store.create({
      engine: "codex",
      profile: "test",
      cwd: process.cwd(),
      title: "Demo",
      project: "Demo",
      entity: "Demo-Code",
    }),
  };
}
test("read acknowledgements are durable and cannot consume a newer result", () => {
  const { store, service, chat } = fixture();
  store.reply(chat.id, "answer-1", "First result");
  service.sync(new Map());
  const first = service.attention()[0];
  service.acknowledge([first]);
  assert.equal(service.attention()[0].unread, false);
  store.reply(chat.id, "answer-2", "Second result");
  service.sync(new Map());
  service.acknowledge([first]);
  assert.equal(service.attention()[0].unread, true);
  const other = new WorkspaceInsights(store, new WorkspaceMail(store));
  assert.equal(other.attention()[0].unread, true);
  other.acknowledge(other.attention());
  assert.equal(service.attention()[0].unread, false);
  store.db.close();
});
test("questions remain actionable after read and heartbeat does not create notifications", () => {
  const { store, service, chat } = fixture();
  store.update(chat.id, { status: "waiting_owner" });
  store.event(chat.id, "question", "Answer required", {
    requestId: "request-1",
    params: { questions: [{ question: "Which port?" }] },
  });
  const requests = new Map([["request-1", { conversationId: chat.id }]]);
  service.sync(requests);
  const first = service.attention()[0];
  assert.equal(first.kind, "question");
  assert.equal(first.text, "Which port?");
  service.acknowledge([first]);
  store.update(chat.id, { status: "waiting_owner" });
  service.sync(requests);
  assert.equal(service.attention()[0].seq, first.seq);
  assert.equal(service.attention()[0].kind, "question");
  store.db.close();
});
test("search finds Unicode content, respects filters and updates streaming text", () => {
  const { store, service, chat } = fixture();
  store.reply(chat.id, "answer", "Migration SampleMobile to CaféNode", "streaming");
  service.sync(new Map());
  assert.equal(service.search("migration CaféNode", { project: "Demo" }).length, 1);
  assert.equal(service.search("migration", { project: "Other" }).length, 0);
  store.patchMessage("answer", {
    text: "Migration finished",
    status: "completed",
  });
  service.sync(new Map());
  assert.equal(service.search("CaféNode").length, 0);
  assert.equal(service.search('" OR *').length, 0);
  store.db.close();
});
test("native parser excludes launch/system envelopes and marks tool-associated Claude text as progress", () => {
  assert.equal(
    transcriptMessage({
      type: "user",
      message: { content: "<environment_context>private setup" },
    }),
    null,
  );
  assert.equal(
    transcriptMessage({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Checking" },
          { type: "tool_use", name: "Bash" },
        ],
      },
    })?.phase,
    "commentary",
  );
});
test("read state survives a database restart and metadata changes remain searchable", () => {
  const root = fs.mkdtempSync(
      path.join(process.env.AW_TEST_ROOT || os.tmpdir(), "index-restart-"),
    ),
    file = path.join(root, "store.sqlite");
  let store = new Store(file),
    service = new WorkspaceInsights(store, new WorkspaceMail(store));
  service.notice("fixture", { kind: "result", text: "done" }, "revision");
  service.acknowledge(service.attention());
  service.document("result", {
    scope: "fixture",
    project: "Old",
    entity: "Dev",
    kind: "result",
    text: "Summary",
  });
  store.close();
  store = new Store(file);
  service = new WorkspaceInsights(store, new WorkspaceMail(store));
  assert.equal(service.attention()[0].unread, false);
  service.document("result", {
    scope: "fixture",
    project: "New",
    entity: "Dev",
    kind: "result",
    text: "Summary",
  });
  assert.equal(service.search("Summary", { project: "New" }).length, 1);
  assert.equal(service.search("Summary", { project: "Old" }).length, 0);
  store.close();
});
