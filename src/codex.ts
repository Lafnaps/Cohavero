import {materializeAttachment} from './attachment-storage.ts';
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {randomUUID, createHash} from "node:crypto";
import { readLines } from "./line-reader.ts";
import { laneChildEnv, rpcTimeout, type Config } from "./config.ts";
import type {
  Agent,
  AgentCallbacks,
  Conversation,
  Profile,
  Message,
  Attachment,
  NativeChildObservation,
} from "./types.ts";
import {prepareCodexNativeFileAsync} from './codex-native-write.ts';
import { taskServer, taskInstructions } from "./task.ts";
import { parseRpcMessage } from "./rpc-protocol.ts";
import {catalogTiers, checkedCodexSpeed, requestedTier, hasPerTurnSpeed, CodexTurnNotSubmitted, type SpeedCatalog} from "./codex-speed.ts";
import {
  modelConnections,
  probeConnection,
  connectionValid,
} from "./models.ts";
import {CodexSettingsCapture, settingsIdentity, sameSettingsIdentity} from './execution-settings.ts';
import {CodexInstructions, currentInstructions} from './codex-instructions.ts';
import {harnessV2Append} from './harness-v2/resolver.ts';
import {registerDrainChild, type DrainChild} from './service-lifecycle.ts';
import {killProcessTree, waitForChildExitConfirmation} from './process-lifecycle.ts';
export class CodexAgent implements Agent {
  drainChild?: DrainChild;
  child?: ChildProcessWithoutNullStreams;
  laneRunEnv?: Record<string, string>;
  turnStorageNote = "";
  onChildProcessExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  getChildPid(): number | null {
    return this.child?.pid ?? null;
  }
  isChildStillAlive(): boolean {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }
  callbacks!: AgentCallbacks;
  conversation!: Conversation;
  next = 0;
  pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  closed = false;
  private failed = false;
  private exitNotified = false;
  private failReason?: string;
  turnId = "";
  private confirmedActiveTurnId = "";
  private retiredTurnIds = new Set<string>();
  bootstrapSent = false;
  private localProvider = false;
  private perTurnSpeed = false;
  private settings?: CodexSettingsCapture;
  beforeTurn?: (params: any) => void;
  private preparedSpeed?: {key: string; tier: string | undefined};
  private reader?: { close(): void };
  private instructions?: CodexInstructions;
  private instructionIdentity?: string;
  private instructionText = "";
  private instructionIdle = false;
  private instructionTurnId = "";
  private instructionLifecycle = 0;
  private instructionCompactionEpoch = 0;
  private nativeDeveloperBaseKnown = false;
  private childRootTurn = '';
  private childOverflow = false;
  private children = new Map<string, NativeChildObservation>();
  private earlyChildren = new Map<string, NativeChildObservation>();
  private childSpawnItems = new Map<string,string>();
  /** Correlation comes from a completed spawn receipt in the current root
   * turn, not a thread name, ancestry guess or unsolicited child lifecycle. */
  private observeChildren(method:string,p:any) {
    const root=this.conversation.nativeId;
    if(method==='turn/started' && p.threadId===root && this.childRootTurn!==p.turn.id) {
      this.childRootTurn=p.turn.id;this.children.clear();this.earlyChildren.clear();this.childSpawnItems.clear();this.childOverflow=false;
    }
    const emit=(child:NativeChildObservation,registered:boolean)=>this.callbacks.event('cohavero/nativeChild',
      {...child,rootThreadId:root,rootTurnId:this.childRootTurn,registered});
    const merge=(old:NativeChildObservation|undefined,next:NativeChildObservation):NativeChildObservation=>{
      if(!old)return next;
      if(old.state==='unknown' || old.turnId && next.turnId && old.turnId!==next.turnId)return {...old,state:'unknown'};
      if(old.state==='completed' && next.state==='running')return old; // late duplicate started
      return {...next,turnId:next.turnId||old.turnId};
    };
    if(['turn/started','turn/completed'].includes(method) && p.threadId && p.threadId!==root && this.childRootTurn) {
      const next:NativeChildObservation={threadId:p.threadId,turnId:p.turn.id,
        state:method==='turn/started'?'running':p.turn.status==='completed'?'completed':'unknown'};
      const collection=this.children.has(p.threadId)?this.children:this.earlyChildren;
      if(!collection.has(p.threadId) && collection.size>=256)return;
      const value=merge(collection.get(p.threadId),next);collection.set(p.threadId,value);
      if(collection===this.children)emit(value,false);
    }
    const i=p.item;
    if(method==='item/completed' && p.threadId===root && p.turnId===this.childRootTurn &&
      i?.type==='subAgentActivity' && ['started','completed','interrupted','interacted'].includes(i.kind)) {
      const id=i.agentThreadId;
      if(typeof id!=='string' || !id || id===root || !this.childRootTurn || typeof i.id!=='string' || !i.id)return;
      const known=this.children.has(id),spawn=i.kind==='started' && p.turnId===this.turnId;
      // Current Codex emits this completed root item for spawn_agent itself;
      // no second collabAgentToolCall or future child turn ID is required.
      // item/started, path/text and unsolicited lifecycle cannot register it.
      if(i.kind==='started' && !spawn)return;
      if(i.kind==='interacted') {
        // Both send_message and followup_task have this kind. A message to an
        // active helper is not a failure; reuse of a finished helper cannot
        // inherit its old success without a fresh causal receipt.
        if(!known || this.children.get(id)!.state==='running')return;
      }
      if(!known && spawn && this.children.size>=256) {
        if(!this.childOverflow)emit({threadId:id,turnId:null,state:'unknown'},true);
        this.childOverflow=true;return;
      }
      const collection=known||spawn?this.children:this.earlyChildren;
      if(!collection.has(id) && collection.size>=256)return;
      const old=collection.get(id)||this.earlyChildren.get(id),receipt=this.childSpawnItems.get(id);
      const next:NativeChildObservation={threadId:id,turnId:null,
        state:i.kind==='completed'?'completed':spawn?'running':'unknown'};
      if(spawn && receipt && receipt!==i.id)next.state='unknown';
      if(spawn && !receipt)this.childSpawnItems.set(id,i.id);
      const value=merge(old,next);
      collection.set(id,value);
      if(collection===this.children){this.earlyChildren.delete(id);emit(value,!known);}
      return;
    }
    if(!['item/started','item/completed'].includes(method) || p.threadId!==root || p.turnId!==this.childRootTurn ||
      i?.type!=='collabAgentToolCall' || i.senderThreadId!==root || !Array.isArray(i.receiverThreadIds))return;
    for(const id of i.receiverThreadIds) {
      if(typeof id!=='string' || !id || id===root)continue;
      const registered=!this.children.has(id);
      if(registered && (i.tool!=='spawnAgent' || i.status!=='completed' || p.turnId!==this.turnId))continue;
      if(registered && this.children.size>=256) {
        // One durable unknown marker prevents a truncated cohort looking done.
        if(!this.childOverflow)emit({threadId:id,turnId:null,state:'unknown'},true);
        this.childOverflow=true;continue;
      }
      const status=i.agentsStates?.[id]?.status;
      const next:NativeChildObservation={threadId:id,turnId:null,
        state:status==='completed'?'completed':['running','pendingInit'].includes(status)?'running':'unknown'};
      const old=this.children.get(id)||this.earlyChildren.get(id);
      // A new task/control on a previously observed helper is not a duplicate
      // started event. Without a new causal turn receipt it invalidates the
      // earlier completion; never wake from that stale success.
      if(['sendInput','resumeAgent','followupTask','interruptAgent'].includes(i.tool))next.state='unknown';
      const value=merge(old,next);this.children.set(id,value);this.earlyChildren.delete(id);emit(value,registered);
    }
  }
  private instructionKey() {
    const c = this.conversation;
    return JSON.stringify([c.nativeId, c.profile, c.cwd, c.engine, c.executionHostId || null]);
  }
  private guardInstructions = () => {
    if (this.closed || this.instructionIdentity !== this.instructionKey())
      throw Error("Session changed while updating Codex developer instructions");
    if (!this.instructionIdle)
      throw Error("Cannot update developer instructions during an active Codex turn; reconciliation required");
  };
  private buildInstructionText(): string {
    const c = this.conversation;
    const base = c.bootstrap + taskInstructions(c, false) + harnessV2Append(c.harnessContext);
    return this.turnStorageNote ? `${base}\n${this.turnStorageNote}` : base;
  }
  private async refreshInstructions() {
    if (!this.instructions) return;
    // Recompute from the latest conversation harnessContext so edits made
    // while the previous turn was running take effect on the very next turn.
    const text = this.buildInstructionText();
    this.instructionText = text;
    // If native developer_instructions base was unknown and Codex compacted history,
    // fold the compaction epoch into the receipt key so Cohavero re-injects once.
    const receiptKeyText =
      !this.nativeDeveloperBaseKnown && this.instructionCompactionEpoch > 0
        ? `${text}\n<!--cohavero:compact:${this.instructionCompactionEpoch}-->`
        : text;
    const delivery = await this.instructions.ensure(receiptKeyText, async () => {
      const result = await this.call("thread/inject_items", {
        threadId: this.conversation.nativeId,
        items: [{type: "message", role: "developer", content: [{type: "input_text", text: currentInstructions(text)}]}],
      });
      if (!result || typeof result !== "object" || Array.isArray(result) || Object.keys(result).length)
        throw Error("Incomplete Codex developer instructions update receipt; reconciliation required");
    }, this.guardInstructions);
    const context = this.conversation.harnessContext;
    if (context && (context.activeRuleIds.length > 0 || context.activeSkillNames.length > 0)) {
      this.callbacks.event('harness/instructionDelivery', {
        id: randomUUID(), engine: 'codex', nativeId: this.conversation.nativeId,
        profile: this.conversation.profile, cwd: this.conversation.cwd,
        appendHash: context.appendHash,
        activeRuleIds: context.activeRuleIds,
        activeSkillNames: context.activeSkillNames,
        instructionHash: 'sha256:' + createHash('sha256').update(text).digest('hex'),
        route: 'thread/inject_items', state: delivery, nativeAcceptance: 'protocol_ack',
      });
    }
  }
  constructor(private cfg: Config, private trackDrain = false) {}
  call(method: string, params: any = {}): Promise<any> {
    if (!this.child || this.closed || this.failed)
      return Promise.reject(new Error(this.failReason || "Codex is unavailable"));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(
            new Error(
              "No acknowledgement received for " +
                method +
                "; history reconciliation required",
            ),
          );
        },
        rpcTimeout(this.cfg.codexRpcTimeoutMs, 90000),
      );
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin.write(
          JSON.stringify({ id, method, params }) + "\n",
          (error) => {
            if (error) this.fail(error.message);
          },
        );
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  async start(c: Conversation, p: Profile, callbacks: AgentCallbacks) {
    this.conversation = c;
    this.localProvider = !!p.local;
    this.callbacks = callbacks;
    // Resolve exact selected-profile history before starting any native writer.
    const resumePath = c.nativeId ? await prepareCodexNativeFileAsync(p.path, c.nativeId, this.cfg.cache) : undefined;
    const env = laneChildEnv(this.cfg, p.path, "codex", this.laneRunEnv);
    if (p.local) {
      const connection = modelConnections(this.cfg).find(
        (x) => x.profile === p.id,
      );
      if (!connection || connection.model !== c.model)
        throw Error("Model does not match the local connection");
      if (!connectionValid(this.cfg, connection))
        throw Error(
          "Local profile configuration changed; reconciliation required",
        );
      const health = await probeConnection(connection);
      if (!health.available)
        throw Error(health.error || "Local model is unavailable");
    }
    if (c.runFile) env.RUN_KIT_CONTEXT = c.runFile;
    if (this.closed) throw Error("Session is closing");
    this.child = spawn(
      this.cfg.codex,
      [
        "app-server",
        "--listen",
        "stdio://",
        "-c",
        'cli_auth_credentials_store="file"',
        "-c",
        "sqlite_home=" + JSON.stringify(p.path),
        ...(this.cfg.engineUpdatesManaged || this.cfg.engineAutoUpdate !== false
          ? ["-c", "check_for_update_on_startup=false"]
          : []),
      ],
      { cwd: c.cwd, env, windowsHide: true, stdio: "pipe" },
    );
    if (this.trackDrain) this.drainChild = registerDrainChild(this.child, this.cfg.python);
    this.reader = readLines(
      this.child.stdout,
      (line) => {
        if (this.closed || this.failed) return;
        try {
          const v = parseRpcMessage(line);
          if (v.method) {
            if (v.id !== undefined)
              callbacks.request(v.method, v.params, (result) => {
                if (this.closed || this.failed) return;
                try {
                  this.child?.stdin.write(
                    JSON.stringify({ id: v.id, result }) + "\n",
                    (error) => {
                      if (error) this.fail(error.message);
                    },
                  );
                } catch (error: any) {
                  this.fail(error.message);
                }
              });
            else {
              if (
                (v.method === "turn/started" ||
                  v.method === "turn/completed") &&
                (typeof v.params?.turn?.id !== "string" || !v.params.turn.id)
              )
                throw Error("Invalid RPC turn event");
              // A shared app-server also emits lifecycle events for helpers.
              // Only the validated root thread can control steer/interrupt.
              const rootEvent = !!this.conversation.nativeId &&
                v.params?.threadId === this.conversation.nativeId;
              const eventTurnId =
                v.method === "turn/started" || v.method === "turn/completed"
                  ? (v.params.turn.id as string)
                  : "";
              const staleRootStart =
                rootEvent &&
                v.method === "turn/started" &&
                (this.retiredTurnIds.has(eventTurnId) ||
                  (!!this.confirmedActiveTurnId &&
                    eventTurnId !== this.confirmedActiveTurnId));
              const staleRootCompleted =
                rootEvent &&
                v.method === "turn/completed" &&
                !!this.confirmedActiveTurnId &&
                eventTurnId !== this.confirmedActiveTurnId;
              if (!staleRootStart) this.observeChildren(v.method, v.params || {});
              if (
                rootEvent &&
                v.method === "item/completed" &&
                v.params?.item?.type === "contextCompaction"
              ) {
                this.instructionCompactionEpoch++;
              }
              if (rootEvent && v.method === "turn/started" && !staleRootStart) {
                this.turnId = eventTurnId;
                this.instructionIdle = false;
                this.instructionTurnId = eventTurnId;
                this.instructionLifecycle++;
              }
              if (rootEvent && v.method === "turn/completed") {
                this.retiredTurnIds.add(eventTurnId);
                if (this.confirmedActiveTurnId === eventTurnId)
                  this.confirmedActiveTurnId = "";
                if (this.instructionTurnId === eventTurnId) {
                  this.instructionIdle = true;
                  this.instructionTurnId = "";
                  this.instructionLifecycle++;
                }
                if (this.turnId === eventTurnId) this.turnId = "";
              }
              if (!staleRootStart && !staleRootCompleted)
                this.settings?.event(v.method, v.params);
              callbacks.event(v.method, v.params);
            }
          } else if (v.id !== undefined) {
            const waiter = this.pending.get(v.id);
            if (waiter) {
              clearTimeout(waiter.timer);
              this.pending.delete(v.id);
              v.error
                ? waiter.reject(
                    new Error(v.error.message || JSON.stringify(v.error)),
                  )
                : waiter.resolve(v.result);
            }
          }
        } catch (error: any) {
          this.fail(error.message || "Invalid RPC response");
        }
      },
      (error) => this.fail(error.message),
    );
    this.child.stdin.on("error", (error) => this.fail(error.message));
    this.child.stdout.on("error", (error) => this.fail(error.message));
    this.child.stderr.on("data", (data) =>
      callbacks.event("process/log", { text: data.toString().slice(-12000) }),
    );
    this.child.on("error", (error) => {
      if (typeof this.child?.pid !== "number") {
        this.onExit(this.failReason || error.message);
      } else {
        this.fail(error.message);
      }
    });
    this.child.on("exit", (code, signal) => {
      try {
        this.onChildProcessExit?.(code, signal);
      } catch {}
      this.onExit(this.failReason || "Codex exited: " + (signal ?? code));
    });
    const initialized = await this.call("initialize", {
      clientInfo: { name: "personal_agent_workspace", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    this.perTurnSpeed = hasPerTurnSpeed(initialized?.userAgent);
    this.child.stdin.write(
      JSON.stringify({ method: "initialized", params: {} }) + "\n",
    );
    const preparedInstructions = this.buildInstructionText();
    // Query Codex's effective config.developer_instructions via config/read so we can
    // compose [nativeBase, preparedInstructions] cleanly into thread developerInstructions.
    // That preserves the profile's native developer_instructions AND ensures Cohavero + Harness v2
    // survive native automatic & explicit context compaction (Codex regenerates developerInstructions
    // after compaction). If config/read is unsupported or ambiguous, treat base as unknown (never empty),
    // omit developerInstructions, and deliver via thread/inject_items.
    let nativeBase: {state: "known"; value: string} | {state: "unknown"} = {state: "unknown"};
    try {
      const cfgRead = await this.call("config/read", {cwd: c.cwd});
      if (
        cfgRead &&
        typeof cfgRead === "object" &&
        cfgRead.config &&
        typeof cfgRead.config === "object" &&
        !Array.isArray(cfgRead.config) &&
        Object.hasOwn(cfgRead.config, "developer_instructions")
      ) {
        const rawDev = cfgRead.config.developer_instructions;
        if (typeof rawDev === "string") nativeBase = {state: "known", value: rawDev};
        else if (rawDev === null) nativeBase = {state: "known", value: ""};
      }
    } catch {}
    if (this.closed || this.failed)
      throw new Error(this.failReason || "Codex session failed during startup");
    this.nativeDeveloperBaseKnown = nativeBase.state === "known";
    const composedDeveloperInstructions =
      nativeBase.state === "known"
        ? [nativeBase.value, preparedInstructions].filter(Boolean).join("\n\n")
        : undefined;
    const params: any = {
      cwd: c.cwd,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      ...(c.model ? { model: c.model } : {}),
      ...(composedDeveloperInstructions !== undefined ? { developerInstructions: composedDeveloperInstructions } : {}),
      config: { "mcp_servers.agent_workspace": taskServer(this.cfg, c) },
    };
    if (p.local) params.modelProvider = "workspace_local";
    if (c.model && !p.local) {
      const available = await this.call("model/list", { limit: 100 });
      if (
        !available.data.some(
          (m: any) => m.id === c.model || m.model === c.model,
        )
      )
        throw Object.assign(
          new Error("Selected model is not available in this profile: " + c.model),
          { modelUnavailable: true },
        );
    }
    const sessionSource = c.nativeId ? 'thread_resume_ack' : 'thread_start_ack';
    const instructionLifecycle = this.instructionLifecycle;
    const result = await this.call(
      c.nativeId ? "thread/resume" : "thread/start",
      c.nativeId
        ? {
            ...params,
            threadId: c.nativeId,
            path: resumePath,
            // Only the identity/model receipt is needed here. The default reply
            // embeds the entire session and can exceed the RPC frame limit.
            excludeTurns: true,
          }
        : { ...params, ephemeral: false },
    );
    if (
      typeof result?.thread?.id !== "string" ||
      !result.thread.id.trim() ||
      (result.thread.path !== undefined &&
        typeof result.thread.path !== "string") ||
      (result.model !== undefined && typeof result.model !== "string")
    )
      throw Error("Incomplete Codex session receipt");
    if (c.nativeId && result.thread.id !== c.nativeId)
      throw new Error("Native resume returned a different thread ID");
    // Latch the checked identity before later RPCs can deliver notifications.
    this.conversation.nativeId = result.thread.id;
    if (
      sessionSource === "thread_resume_ack" &&
      c.executionBinding &&
      c.executionBinding.nativeSessionId === result.thread.id &&
      c.executionBinding.previousTurnId
    )
      this.retiredTurnIds.add(c.executionBinding.previousTurnId);
    if (
      sessionSource === "thread_resume_ack" &&
      c.currentExecution &&
      c.currentExecution.nativeSessionId === result.thread.id &&
      c.currentExecution.phase === "finished" &&
      c.currentExecution.turnId
    )
      this.retiredTurnIds.add(c.currentExecution.turnId);
    this.instructionIdentity = this.instructionKey();
    this.instructionText = preparedInstructions;
    if (this.instructionLifecycle === instructionLifecycle)
      this.instructionIdle = sessionSource === 'thread_start_ack' || result.thread.status?.type === 'idle';
    this.instructions = new CodexInstructions(this.cfg.runtime, p.path, result.thread.id);
    // On a fresh thread where composed developerInstructions were passed natively,
    // turn 1 (and any later compaction) already has both profile native base and Cohavero+Harness v2.
    // Record the receipt without a duplicate inject; resumed threads and unknown-base threads
    // still deliver changes via refreshInstructions() -> thread/inject_items before the turn.
    if (sessionSource === "thread_start_ack" && this.nativeDeveloperBaseKnown) {
      await this.instructions.ensure(preparedInstructions, async () => {}, this.guardInstructions);
    }
    if (this.perTurnSpeed && !p.local && !c.executionHostId && result.thread.parentThreadId == null) {
      const identity = settingsIdentity(this.conversation);
      const capture = new CodexSettingsCapture(identity, callbacks, () =>
        !this.closed && this.settings === capture && sameSettingsIdentity(identity, settingsIdentity(this.conversation)), c.currentExecution || c.executionSettings,
        sessionSource === 'thread_start_ack' || result.thread.status?.type === 'idle');
      this.settings = capture;
      capture.observeSession(result, sessionSource);
    }
    if (!this.conversation.model && result.model) this.conversation.model = result.model;
    try {
      if (p.local) throw Error("Local provider has no subscription quota");
      const quota = await this.call("account/rateLimits/read");
      callbacks.event("account/rateLimits/updated", quota);
    } catch {}
    if (this.closed || this.failed)
      throw new Error(this.failReason || "Codex session failed during startup");
    return {
      id: result.thread.id,
      path: result.thread.path,
      model: result.model,
    };
  }
  async listModels(): Promise<any[]> {
    if (this.localProvider) return [];
    const seen = new Set<string>(), items: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await this.call("model/list", {limit: 100, ...(cursor ? {cursor} : {})});
      if (!Array.isArray(result?.data)) throw Error("Invalid Codex model catalog");
      for (const m of result.data) if (m && !m.hidden) items.push(m);
      if (result.nextCursor == null) break;
      if (typeof result.nextCursor !== "string" || !result.nextCursor || seen.has(result.nextCursor))
        throw Error("Invalid Codex model catalog page");
      cursor = result.nextCursor;
      seen.add(result.nextCursor);
    }
    return items;
  }
  async speedCatalog(model = this.conversation.model): Promise<SpeedCatalog> {
    if (this.localProvider) return {status: "local", tiers: []};
    if (!model) throw Error("Model for the new turn is not determined yet");
    const items = await this.listModels();
    const entry = items.find((m: any) => m?.id === model || m?.model === model);
    if (entry) return {status: "advertised", tiers: catalogTiers(entry)};
    throw Error("Model not found in current account catalog: " + model);
  }
  private speedKey(model = this.conversation.model) {
    return JSON.stringify([this.conversation.profile, model, this.conversation.codexSpeed ?? "inherit"]);
  }
  // The manager calls this before marking the message/work as sending/running.
  // startTurn also uses it for direct calls, without ever replaying a write.
  async prepareSpeed(model = this.conversation.model) {
    this.preparedSpeed = undefined;
    try {
      const key = this.speedKey(model);
      const speed = checkedCodexSpeed("codex", this.conversation.codexSpeed ?? "inherit");
      if (speed !== "inherit" && !this.perTurnSpeed)
        throw Error("This engine build did not confirm per-turn speed support. Codex 0.163 or newer is required; alternatively select the session default setting.");
      const catalog: SpeedCatalog = speed === "fast" || speed === "ultrafast"
        ? await this.speedCatalog(model) : {status: "unverified", tiers: []};
      const tier = requestedTier(speed, catalog);
      if (key !== this.speedKey(model)) throw Error("Speed setting changed during verification; verify settings and try again.");
      this.preparedSpeed = {key, tier};
    } catch (error) { throw new CodexTurnNotSubmitted(error); }
  }
  async startTurn(params: any) {
    let prepared: any;
    try {
      const model = params.model || this.conversation.model;
      if (this.preparedSpeed?.key !== this.speedKey(model)) await this.prepareSpeed(model);
      const tier = this.preparedSpeed!.tier;
      this.preparedSpeed = undefined;
      prepared = {...params, ...(tier === undefined ? {} : {serviceTierForTurn: tier})};
      this.beforeTurn?.(prepared);
      await this.refreshInstructions();
      this.beforeTurn?.(prepared);
    } catch (error) {
      if (error instanceof CodexTurnNotSubmitted) throw error;
      throw new CodexTurnNotSubmitted(error);
    }
    const capture = this.settings;
    const token = capture?.begin(prepared);
    const result = await this.call("turn/start", prepared);
    // Optional evidence must never alter delivery, retry, or send's string ACK.
    try {capture?.acknowledged(token, result);} catch {}
    return result;
  }
  async send(m: Message, attachments: Attachment[]) {
    const threadId = this.conversation.nativeId;
    const bootstrap =
      this.conversation.runFile && !this.bootstrapSent
        ? this.conversation.bootstrap + "\n\n"
        : "";
    const input: any[] = [
      {
        type: "text",
        text: `${bootstrap}[AgentWorkspace message_id=${m.id}]\n${m.text}`,
      },
    ];
    for (const attachment of attachments) {
      const a=materializeAttachment(attachment);
      if (/^image\/(png|jpeg|webp|gif)$/.test(a.mime))
        input.push({ type: "localImage", path: a.path });
      else
        input.push({
          type: "text",
          text: `Attachment ${JSON.stringify(a.name)}: ${a.path} (SHA256 ${a.sha256}). File is already saved locally; read it if needed for the task.`,
        });
    }
    const result = await this.startTurn({
      threadId,
      input,
      clientUserMessageId: m.id,
      ...(this.conversation.model ? { model: this.conversation.model } : {}),
      effort: this.conversation.effort || "medium",
    });
    if (typeof result?.turn?.id !== "string" || !result.turn.id.trim())
      throw Error("Incomplete Codex turn receipt; history reconciliation required");
    const ackTurnId = result.turn.id;
    this.bootstrapSent = true;
    if (this.turnId && this.turnId !== ackTurnId) {
      this.retiredTurnIds.add(this.turnId);
    }
    if (!this.retiredTurnIds.has(ackTurnId)) {
      this.turnId = ackTurnId;
      this.confirmedActiveTurnId = ackTurnId;
      this.instructionIdle = false;
      this.instructionTurnId = ackTurnId;
      this.instructionLifecycle++;
    }
    // Timing is optional metadata; its observer must not turn a successful ACK
    // into an uncertain delivery or change send's Promise<string> contract.
    try { this.callbacks?.turnAcknowledged?.(m.id, threadId!, result.turn); } catch {}
    return ackTurnId;
  }
  async steer(m: Message, attachments: Attachment[], expectedTurnId: string) {
    if (!expectedTurnId || expectedTurnId !== this.turnId)
      throw Error("Active turn changed");
    const input: any[] = [
      { type: "text", text: `[AgentWorkspace message_id=${m.id}]\n${m.text}` },
    ];
    for (const attachment of attachments) {
      const a=materializeAttachment(attachment);
      if (/^image\/(png|jpeg|webp|gif)$/.test(a.mime))
        input.push({ type: "localImage", path: a.path });
      else
        input.push({
          type: "text",
          text: `Attachment ${JSON.stringify(a.name)}: ${a.path} (SHA256 ${a.sha256}).`,
        });
    }
    const result = await this.call("turn/steer", {
      threadId: this.conversation.nativeId,
      expectedTurnId,
      input,
      clientUserMessageId: m.id,
    });
    if (result?.turnId !== expectedTurnId)
      throw Error(
        "Steer receipt does not confirm the current turn; history reconciliation required",
      );
    return result.turnId;
  }
  async interrupt(expectedTurnId?: string) {
    if (expectedTurnId !== undefined) {
      if (!expectedTurnId || this.turnId !== expectedTurnId) return;
    }
    const turnId = expectedTurnId ?? this.turnId;
    if (turnId)
      await this.call("turn/interrupt", {
        threadId: this.conversation.nativeId,
        turnId,
      }).catch((e) => {
        if (!/no active turn to interrupt/i.test(e.message)) throw e;
      });
  }
  async read() {
    const threadId = this.conversation.nativeId;
    const history = await this.call("thread/read", { threadId });
    if (history?.thread?.id !== threadId)
      throw Error("Codex history belongs to a different session");
    // 0.163/0.164 support turn pagination; their advertised item pagination
    // still returns "not supported yet". Keep full items for recovery/tool
    // guards, but never request all turns in a single service-channel frame.
    const turns: any[] = [], ids = new Set<string>(), cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.call("thread/turns/list", {
        threadId, limit: 1, itemsView: "full", sortDirection: "asc",
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (!Array.isArray(page?.data) || page.data.length > 1 ||
          !(page.nextCursor === null || (typeof page.nextCursor === "string" && page.nextCursor)))
        throw Error("Incomplete Codex history page; reconciliation required");
      for (const turn of page.data) {
        if (typeof turn?.id !== "string" || !turn.id || ids.has(turn.id) ||
            !Array.isArray(turn.items) || turn.itemsView !== "full" ||
            !["inProgress", "completed", "interrupted", "failed"].includes(turn.status))
          throw Error("Incomplete or duplicate turn in Codex history; reconciliation required");
        ids.add(turn.id);
        if (turn.status !== "inProgress") {
          this.retiredTurnIds.add(turn.id);
          if (this.turnId === turn.id) this.turnId = "";
          if (this.confirmedActiveTurnId === turn.id) this.confirmedActiveTurnId = "";
          if (this.instructionTurnId === turn.id) {
            this.instructionIdle = true;
            this.instructionTurnId = "";
            this.instructionLifecycle++;
          }
        }
        turns.push(turn);
      }
      cursor = page.nextCursor ?? undefined;
      if (cursor !== undefined) {
        if (!page.data.length || cursors.has(cursor))
          throw Error("Duplicate Codex history page; reconciliation required");
        cursors.add(cursor);
      }
    } while (cursor !== undefined);
    return { ...history, thread: { ...history.thread, turns } };
  }
  async quiescent() {
    if (this.turnId || this.pending.size || this.closed || this.failed) return false;
    const history = await this.read();
    return history;
  }
  private rejectPending(error: string) {
    this.reader?.close();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(error));
    }
    this.pending.clear();
  }
  private onExit(error: string) {
    this.rejectPending(error);
    if ((this.failed || !this.closed) && !this.exitNotified) {
      this.exitNotified = true;
      this.closed = true;
      this.callbacks.exit(error);
    }
  }
  private fail(error: string) {
    if (this.closed || this.failed) return;
    this.failed = true;
    this.failReason = error;
    this.rejectPending(error);
    try { this.child?.stdin.end(); } catch {}
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.onExit(error);
    } else {
      // Defer externally visible exit notification until OS exit is confirmed
      // so recovery cannot launch a second writer for the same native session early.
      void killProcessTree(child);
    }
  }
  async close() {
    this.reader?.close();
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Session is closing"));
    }
    this.pending.clear();
    const child = this.child;
    if (
      child &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      // Absorb post-spawn signal-delivery errors during close without treating them as confirmed exit.
      const ignorePostSpawnError = () => {};
      child.on?.("error", ignorePostSpawnError);
      try {
        try { child.stdin.end(); } catch {}
        const exitedGracefully = this.failed
          ? false
          : await waitForChildExitConfirmation(child, 5000);
        if (!exitedGracefully && child.exitCode === null && child.signalCode === null) {
          await killProcessTree(child);
          if (child.exitCode === null && child.signalCode === null) {
            const confirmed = await waitForChildExitConfirmation(child, 3000);
            if (!confirmed && child.exitCode === null && child.signalCode === null) {
              throw Object.assign(
                new Error("Codex process termination could not be confirmed"),
                { code: "CODEX_TERMINATION_UNCONFIRMED", processStillAlive: true },
              );
            }
          }
        }
      } finally {
        child.off?.("error", ignorePostSpawnError);
      }
    }
  }
}
