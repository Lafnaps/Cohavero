import {materializeAttachment} from './attachment-storage.ts';
import {
  query,
  type Query,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { laneChildEnv, type Config } from "./config.ts";
import { captureChildIdentityAsync, killProcessTree } from "./process-lifecycle.ts";
import { CodexTurnNotSubmitted } from "./codex-speed.ts";
import { closeLaneRunTemp, type LaneRunTempAllocation } from "./storage-routing.ts";

export class ClaudeTurnNotSubmitted extends CodexTurnNotSubmitted {
  constructor(cause: unknown) {
    super(cause);
    this.name = "ClaudeTurnNotSubmitted";
  }
}
import { locateClaudeResumeFile } from "./native-session-verify.ts";
import { taskServer, taskInstructions } from "./task.ts";
import {harnessV2Append} from './harness-v2/resolver.ts';
import {claudeInstructionsLoadedEvidence} from './harness-runtime/native-instruction-evidence.ts';
import type {
  Agent,
  AgentCallbacks,
  Conversation,
  Profile,
  Message,
  Attachment,
} from "./types.ts";
export function claudeInput(
  m: Message,
  attachments: Attachment[],
  sessionId: string,
): SDKUserMessage {
  const content: any[] = [
    { type: "text", text: `[AgentWorkspace message_id=${m.id}]\n${m.text}` },
  ];
  for (const attachment of attachments) {
      if (/^image\/(png|jpeg|webp|gif)$/.test(attachment.mime) && attachment.size > 20 * 1024 * 1024)
        throw new Error("Claude image exceeds 20 MB");
      const a=materializeAttachment(attachment);
    if (/^image\/(png|jpeg|webp|gif)$/.test(a.mime)) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: a.mime,
          data: fs.readFileSync(a.path).toString("base64"),
        },
      });
    } else
      content.push({
        type: "text",
        text: `Attachment ${JSON.stringify(a.name)}: ${a.path} (SHA256 ${a.sha256}). Read this file if needed for the task.`,
      });
  }
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(m.id))
    throw new Error("Claude requires a UUID message ID");
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    uuid: m.id as SDKUserMessage["uuid"],
    session_id: sessionId,
  };
}
export class ClaudeAgent implements Agent {
  conversation!: Conversation;
  profile!: Profile;
  cb!: AgentCallbacks;
  active?: Query;
  child?: ChildProcess;
  turnId?: string;
  interruptedTurn?: string;
  closed = false;
  running?: Promise<void>;
  fresh = false;
  beforeTurn?: (params?: any) => void;
  laneRunEnv?: Record<string, string>;
  laneRunAllocation?: LaneRunTempAllocation | null;
  turnStorageNote = "";
  allocatePerQueryRun?: () =>
    | { ok: true; allocation: LaneRunTempAllocation }
    | { ok: false; strictFailed?: boolean; reason: string; warning: string | null };
  buildTurnStorageNote?: (
    alloc: LaneRunTempAllocation | null,
    fallbackReason?: string | null,
  ) => string;
  constructor(private cfg: Config, private queryFn: typeof query = query) {}
  async start(c: Conversation, p: Profile, cb: AgentCallbacks) {
    this.conversation = c;
    this.profile = p;
    this.cb = cb;
    this.fresh = !c.nativeId || c.newNative === true;
    return { id: c.nativeId || randomUUID() };
  }
  private resumeFile(id: string) {
    const located = locateClaudeResumeFile(this.profile.path, id);
    if (!located.available)
      throw new Error(`Native Claude history is ${located.reason}. Cannot resume the previous session.`);
    return located.receipt.filePath;
  }
  async send(m: Message, attachments: Attachment[]) {
    if (this.running) await this.running;
    const c = this.conversation;
    const id = c.nativeId!;
    const resume = !this.fresh;
    if (resume) this.resumeFile(id);
    const turnId = "claude-" + m.id;
    const sentModel = (c.model || "").trim();
    const sentEffort = ["low", "medium", "high", "xhigh", "max"].includes(c.effort) ? c.effort : "";
    const sentSpeed = c.codexSpeed === "fast" || c.codexSpeed === "default" ? c.codexSpeed : "";
    const fastModeSetting = sentSpeed === "fast" ? {fastMode: true} : sentSpeed === "default" ? {fastMode: false} : undefined;
    // Enforce manager's final pre-send boundary (Stop, root Stop, lane binding, model) right before launching Claude query.
    try {
      this.beforeTurn?.({
        threadId: id,
        clientUserMessageId: m.id,
        model: sentModel || undefined,
      });
    } catch (err) {
      throw err instanceof CodexTurnNotSubmitted ? err : new ClaudeTurnNotSubmitted(err);
    }
    // G164-10 & G164-R2-09: Allocate per-query isolated TEMP/TMP AFTER final admission check,
    // and wrap ALL subsequent preparation (env, storage note, claudeInput, queryFn, callbacks)
    // in a unified rollback handler until consume() takes ownership.
    let runAlloc: LaneRunTempAllocation | null = null;
    let fallbackReason: string | null = null;
    const ownsRunAlloc = typeof this.allocatePerQueryRun === "function";
    if (ownsRunAlloc) {
      const routed = this.allocatePerQueryRun!();
      if (routed.ok) {
        runAlloc = routed.allocation;
        this.laneRunAllocation = runAlloc;
        this.laneRunEnv = runAlloc.env;
      } else {
        fallbackReason = routed.reason;
        this.laneRunAllocation = null;
        this.laneRunEnv = undefined;
        if (routed.strictFailed) {
          throw new ClaudeTurnNotSubmitted(
            Object.assign(
              Error(routed.warning || `Strict storage policy verification failed (${routed.reason})`),
              {status: 503, code: "STRICT_STORAGE_POLICY_FAILED", notAccepted: true},
            ),
          );
        }
      }
    } else {
      runAlloc = this.laneRunAllocation ?? null;
    }
    const cleanupRunAllocOnSetupError = () => {
      if (ownsRunAlloc && runAlloc) {
        closeLaneRunTemp(this.cfg, runAlloc, "closed_error");
        if (this.laneRunAllocation === runAlloc) {
          this.laneRunAllocation = null;
          this.laneRunEnv = undefined;
        }
      }
    };
    let identity!: {conversationId: string; nativeSessionId: string; engine: string; profile: string; executionHostId: null};
    try {
      const env = laneChildEnv(this.cfg, this.profile.path, "claude", runAlloc?.env ?? this.laneRunEnv);
      const dynamicStorageNote = this.buildTurnStorageNote
        ? this.buildTurnStorageNote(runAlloc, fallbackReason)
        : this.turnStorageNote;
      if (c.runFile) env.RUN_KIT_CONTEXT = c.runFile;
      const input = claudeInput(m, attachments, id);
      async function* prompt() {
        yield input;
      }
      this.fresh = false;
      this.turnId = turnId;
      this.active = this.queryFn({
        prompt: prompt(),
        options: {
          cwd: c.cwd,
          env,
          pathToClaudeCodeExecutable: this.cfg.claude,
          spawnClaudeCodeProcess: (opts) => {
            const child = spawn(opts.command, opts.args, {
              cwd: opts.cwd,
              env: opts.env,
              windowsHide: true,
              stdio: ["pipe", "pipe", "pipe"],
            });
            this.child = child;
            captureChildIdentityAsync(child);
            let stderrClosed = false;
            let stderrDetached = false;
            let stderrDrainTimer: ReturnType<typeof setTimeout> | undefined;
            const onStderrData = (data: string) => {
              if (stderrDetached) return;
              this.cb.event("process/log", { text: data.slice(-12000) });
            };
            const detachStderr = () => {
              if (stderrDetached) return;
              stderrDetached = true;
              if (stderrDrainTimer) {
                clearTimeout(stderrDrainTimer);
                stderrDrainTimer = undefined;
              }
              child.stderr.off("data", onStderrData);
              if (!stderrClosed) {
                if (typeof (child.stderr as any).unref === "function") {
                  (child.stderr as any).unref();
                }
                child.stderr.destroy();
              }
            };
            child.stderr.setEncoding("utf8");
            child.stderr.on("data", onStderrData);
            child.stderr.on("error", () => {});
            child.stderr.once("close", () => {
              stderrClosed = true;
              detachStderr();
            });
            const onAbort = () => {
              void killProcessTree(child);
            };
            if (this.closed || opts.signal.aborted) {
              onAbort();
            } else {
              opts.signal.addEventListener("abort", onAbort, { once: true });
            }
            const cleanup = () => {
              opts.signal.removeEventListener("abort", onAbort);
              if (this.child === child) this.child = undefined;
              // Match SDK bounded stderr drain (200 ms) so detached descendants
              // inheriting stderr cannot hold the pipe or publish logs into later turns.
              if (!stderrClosed && !stderrDetached && !stderrDrainTimer) {
                stderrDrainTimer = setTimeout(detachStderr, 200);
                stderrDrainTimer.unref?.();
              }
            };
            child.once("exit", cleanup);
            child.once("error", cleanup);
            let treeKillRequested = false;
            return {
              stdin: child.stdin,
              stdout: child.stdout,
              get killed() {
                return child.killed || treeKillRequested;
              },
              get exitCode() {
                return child.exitCode;
              },
              get signalCode() {
                return child.signalCode;
              },
              kill() {
                if (child.exitCode !== null || child.signalCode !== null) {
                  return false;
                }
                treeKillRequested = true;
                void killProcessTree(child);
                return true;
              },
              on: child.on.bind(child) as any,
              once: child.once.bind(child) as any,
              off: child.off.bind(child) as any,
            };
          },
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          settingSources: ["user", "project", "local"],
          includePartialMessages: true,
          hooks: {InstructionsLoaded: [{hooks: [async (input) => {
            const occurrenceId = randomUUID();
            const ref = {namespace: 'native:harness-instructions', id: occurrenceId};
            const fact = claudeInstructionsLoadedEvidence(input, {engine: 'claude', nativeSessionId: id,
              profile: this.profile.id, cwd: c.cwd}, ref, ref);
            this.cb.event('harness/instructionsLoaded', {id: occurrenceId, raw: input, fact, revision: 'unknown', nativeAcceptance: 'path_observed_only'});
            return {}; // Observation only; never block, edit, or supply additional prompt context.
          }]}]},
          mcpServers: { agent_workspace: taskServer(this.cfg, c) },
          ...(resume ? { resume: id } : { sessionId: id }),
          ...(sentModel ? { model: sentModel } : {}),
          ...(sentEffort ? { effort: sentEffort as "low" | "medium" | "high" | "xhigh" | "max" } : {}),
          ...(fastModeSetting ? { settings: fastModeSetting } : {}),
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            append:
              c.bootstrap +
              taskInstructions(c) +
              harnessV2Append(c.harnessContext) +
              (dynamicStorageNote ? "\n" + dynamicStorageNote : ""),
          },
          stderr: (data) =>
            this.cb.event("process/log", { text: data.slice(-12000) }),
          canUseTool: async (name, input: any) => {
            if (name !== "AskUserQuestion")
              return { behavior: "allow", updatedInput: input };
            return new Promise((resolve) => {
              this.cb.request(
                "item/tool/requestUserInput",
                {
                  questions: (input.questions || []).map((q: any, i: number) => ({
                    id: String(i),
                    question: q.question,
                    header: q.header,
                    options: q.options,
                  })),
                },
                (value: any) => {
                  const answers = Object.fromEntries(
                    (input.questions || []).map((q: any, i: number) => [
                      q.question,
                      (value.answers?.[String(i)]?.answers || []).join(", "),
                    ]),
                  );
                  resolve({
                    behavior: "allow",
                    updatedInput: { ...input, answers },
                  });
                },
              );
            });
          },
        },
      });
      identity = {conversationId: c.id, nativeSessionId: id, engine: "claude", profile: this.profile.id, executionHostId: null};
      this.cb.settingsTurnStarting?.(identity, m.id);
      this.cb.executionSettings?.({
        ...identity,
        version: 1,
        inputId: m.id,
        turnId,
        phase: "running",
        requestedModel: sentModel || null,
        model: sentModel ? {value: sentModel, status: "accepted", source: "turn_start_ack"} : {value: null, status: "unknown", source: null},
        effort: sentEffort ? {value: sentEffort, status: "accepted", source: "turn_start_ack"} : {value: null, status: "unknown", source: null},
        serviceTier: sentSpeed ? {value: sentSpeed, status: "accepted", source: "turn_start_ack"} : {value: null, status: "unknown", source: null},
      });
      this.cb.event("turn/started", { threadId: id, turn: { id: turnId } });
    } catch (err) {
      this.turnId = undefined;
      this.interruptedTurn = undefined;
      if (this.active) {
        try {
          this.active.close();
        } catch {}
        this.active = undefined;
      }
      cleanupRunAllocOnSetupError();
      throw err;
    }
    this.running = this.consume(
      this.active,
      id,
      turnId,
      identity,
      ownsRunAlloc ? runAlloc : null,
    ).finally(() => {
      this.running = undefined;
    });
    return turnId;
  }
  private async consume(
    active: Query,
    sessionId: string,
    turnId: string,
    identity: {conversationId: string; nativeSessionId: string; engine: string; profile: string; executionHostId: null},
    ownedRunAlloc: LaneRunTempAllocation | null = null,
  ) {
    let completed = false;
    let hadError = false;
    let lastObservedModel = "";
    const reportResponseModel = (candidate: unknown) => {
      if (typeof candidate === "string" && candidate.trim() && candidate.trim() !== lastObservedModel) {
        lastObservedModel = candidate.trim();
        this.cb.event("model/rerouted", {threadId: sessionId, turnId, toModel: lastObservedModel, source: "provider_response"});
      }
    };
    try {
      for await (const raw of active) {
        const v: any = raw;
        if (v.session_id && v.session_id !== this.conversation.nativeId)
          throw new Error("Claude returned a different native session ID");
        if (v.type === "system" && v.subtype === "init") {
          // Session init only reports the session default, NOT the actual model of this reply.
          const initModel = typeof v.model === "string" && v.model.trim() ? v.model.trim() : null;
          const initFast = v.fast_mode_state === "on" ? "fast" : v.fast_mode_state === "off" ? "default" : null;
          this.cb.sessionSettings?.({
            ...identity,
            version: 1,
            revision: new Date().toISOString(),
            model: initModel ? {value: initModel, status: "confirmed", source: "thread_start_ack"} : {value: null, status: "unknown", source: null},
            effort: {value: null, status: "unknown", source: null},
            serviceTier: initFast ? {value: initFast, status: "confirmed", source: "thread_start_ack"} : {value: null, status: "unknown", source: null},
          });
        }
        if (v.type === "assistant") {
          reportResponseModel(v.message?.model);
          for (const [n, item] of (v.message?.content || []).entries()) {
            if (item.type === "text")
              this.cb.event("item/completed", {
                threadId: sessionId,
                turnId,
                item: {
                  type: "agentMessage",
                  id: (v.uuid || turnId) + "-" + n,
                  text: item.text,
                  phase:
                    v.message?.stop_reason === "tool_use"
                      ? "commentary"
                      : "final_answer",
                },
              });
            else if (item.type === "tool_use")
              this.cb.event("item/completed", {
                threadId: sessionId,
                turnId,
                item: {
                  type: "toolCall",
                  id: item.id,
                  name: item.name,
                  input: item.input,
                },
              });
          }
        }
        else if (v.type === "user" && Array.isArray(v.message?.content))
          for (const block of v.message.content) {
            if (block.type === "tool_result")
              this.cb.event("item/completed", {
                threadId: sessionId,
                turnId,
                item: {
                  type: "toolResult",
                  id: block.tool_use_id,
                  content: block.content,
                  isError: block.is_error === true,
                },
              });
          }
        else if (v.type === "result") {
          completed = true;
          if (v.is_error) hadError = true;
          if (v.modelUsage && typeof v.modelUsage === "object") {
            const used = Object.keys(v.modelUsage).filter((k) => k.trim());
            if (used.length === 1) reportResponseModel(used[0]);
          }
          this.cb.event("claude/result", v); // Retain full result before lifecycle projection: modelUsage/cost/context/uuid/extensions.
          this.cb.event("turn/completed", {
            threadId: sessionId,
            turnId,
            turn: {
              id: turnId,
              status: this.interruptedTurn === turnId ? "interrupted" : v.is_error ? "failed" : "completed",
              error: v.is_error
                ? { message: v.result || v.errors?.join("\n") || v.subtype }
                : undefined,
            },
            usage: v.usage,
          });
        } else if (v.type === "rate_limit_event")
          this.cb.event("account/rateLimit", v);
        else if (v.type !== "stream_event")
          this.cb.event("claude/" + v.type, v);
      }
      if (!completed && !this.closed) {
        hadError = true;
        this.cb.exit("Claude exited without a confirmed result");
      }
    } catch (e: any) {
      hadError = true;
      if (!this.closed) this.cb.exit(e.message);
    } finally {
      let closeFailed = false;
      try {
        active.close();
      } catch {
        closeFailed = true;
      }
      if (this.active === active) this.active = undefined;
      if (this.turnId === turnId) this.turnId = undefined;
      if (this.interruptedTurn === turnId) this.interruptedTurn = undefined;
      if (ownedRunAlloc) {
        const finalState = closeFailed
          ? "uncertain_reconcile"
          : completed && !hadError
            ? "closed"
            : "closed_error";
        closeLaneRunTemp(this.cfg, ownedRunAlloc, finalState);
        if (this.laneRunAllocation === ownedRunAlloc) {
          this.laneRunAllocation = null;
          this.laneRunEnv = undefined;
        }
      }
    }
  }
  async interrupt() {
    if (this.active && this.turnId) {
      this.interruptedTurn = this.turnId;
      await this.active.interrupt();
    }
  }
  async read() {
    const records = fs
      .readFileSync(
        this.resumeFile(this.conversation.nativeId!),
        "utf8",
      )
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const turns: any[] = [];
    let turn: any;
    const tools = new Map<string, any>();
    for (const r of records) {
      const content =
        typeof r.message?.content === "string"
          ? [{ type: "text", text: r.message.content }]
          : r.message?.content || [];
      if (
        r.type === "user" &&
        !content.some((b: any) => b.type === "tool_result")
      ) {
        turn = {
          id: "claude-" + r.uuid,
          status: "interrupted",
          items: [
            { id: r.uuid, type: "userMessage", clientId: r.uuid, content },
          ],
        };
        turns.push(turn);
      }
      if (!turn) continue;
      if (r.type === "assistant")
        for (const [n, b] of content.entries()) {
          if (b.type === "text")
            turn.items.push({
              type: "agentMessage",
              id: r.uuid + "-" + n,
              text: b.text,
              phase:
                r.message.stop_reason === "tool_use"
                  ? "commentary"
                  : "final_answer",
            });
          if (b.type === "tool_use") {
            const item = { type: "toolCall", id: b.id, status: "inProgress" };
            tools.set(b.id, item);
            turn.items.push(item);
          }
        }
      for (const b of content)
        if (b.type === "tool_result" && tools.has(b.tool_use_id))
          tools.get(b.tool_use_id).status = "completed";
      if (r.type === "assistant" && r.message?.stop_reason === "end_turn")
        turn.status = "completed";
    }
    return { thread: { id: this.conversation.nativeId, turns } };
  }
  async close() {
    this.closed = true;
    this.turnId = undefined;
    const child = this.child;
    this.active?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const waitExit = (timeoutMs: number) =>
        new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            child.off?.("exit", done);
            child.off?.("error", done);
            resolve();
          };
          const timer = setTimeout(done, timeoutMs);
          timer.unref?.();
          child.once("exit", done);
          child.once("error", done);
          if (child.exitCode !== null || child.signalCode !== null) done();
        });
      await waitExit(2500);
      if (child.exitCode === null && child.signalCode === null) {
        await killProcessTree(child);
        if (child.exitCode === null && child.signalCode === null) {
          await waitExit(3000);
        }
      }
    }
    if (this.running) await this.running;
  }
  async quiescent() {
    if (this.running || this.active || this.closed) return false;
    if (!this.conversation.nativePath) return { thread: { turns: [] } };
    return this.read();
  }
}
