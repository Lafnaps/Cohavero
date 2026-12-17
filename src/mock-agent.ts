import type {
  Agent,
  AgentCallbacks,
  Conversation,
  Message,
  Attachment,
} from "./types.ts";
import fs from "node:fs";
import path from "node:path";
export class MockAgent implements Agent {
  history: any = { turns: [] };
  file = "";
  constructor(private root: string) {}
  cb!: AgentCallbacks;
  c!: Conversation;
  timer?: NodeJS.Timeout;
  turn = "";
  async start(c: Conversation, _p: any, cb: AgentCallbacks) {
    this.c = c;
    this.cb = cb;
    this.file = path.join(this.root, "mock-" + c.id + ".json");
    if (fs.existsSync(this.file))
      this.history = JSON.parse(fs.readFileSync(this.file, "utf8"));
    this.c.nativeId ||= "mock-" + c.id;
    return { id: this.c.nativeId };
  }
  async send(m: Message, attachments: Attachment[]) {
    this.turn = "turn-" + m.id;
    const turn = {
      id: this.turn,
      status: "inProgress",
      items: [
        {
          type: "userMessage",
          clientId: m.id,
          content: [{ type: "text", text: m.text }],
        },
      ],
    };
    this.history.turns.push(turn);
    this.save();
    this.cb.event("turn/started", { threadId: this.c.nativeId, turn: { id: this.turn } });
    this.cb.event("item/completed", {
      threadId: this.c.nativeId,
      turnId: this.turn,
      item: {
        id: "cmd-" + m.id,
        type: "commandExecution",
        command: "fixture tool",
        aggregatedOutput: "Detailed output",
      },
    });
    this.timer = setTimeout(
      () => {
        const allQuota = this.history.turns.some((t: any) =>
          t.items.some((i: any) =>
            i.content?.some((b: any) => b.text?.includes("[quota-all]")),
          ),
        );
        if (
          allQuota ||
          (m.text.includes("[quota-once]") && this.c.profile.endsWith("test1"))
        ) {
          turn.status = "failed";
          this.save();
          this.cb.event("turn/completed", {
            threadId: this.c.nativeId,
            turn: {
              ...turn,
              error: {
                codexErrorInfo: "usageLimitExceeded",
                message: "Fixture quota exceeded",
              },
            },
          });
          return;
        }
        this.cb.event("item/completed", {
          threadId: this.c.nativeId,
          turnId: this.turn,
          item: {
            id: "reply-" + m.id,
            type: "agentMessage",
            phase: "final_answer",
            text: "Verified: " + m.text + "; attachments: " + attachments.length,
          },
        });
        this.cb.event("turn/completed", {
          threadId: this.c.nativeId,
          turn: { id: this.turn, status: "completed" },
        });
        turn.status = "completed";
        this.save();
      },
      m.text.includes("[slow]") ? 5000 : 500,
    );
    return this.turn;
  }
  async interrupt() {
    clearTimeout(this.timer);
    const turn = this.history.turns.find((t: any) => t.id === this.turn);
    if (turn) {
      turn.status = "interrupted";
      this.save();
    }
    this.cb.event("turn/completed", {
      threadId: this.c.nativeId,
      turn: { id: this.turn, status: "interrupted" },
    });
  }
  async close() {
    clearTimeout(this.timer);
  }
  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.history));
  }
  async read() {
    return { thread: this.history };
  }
}
