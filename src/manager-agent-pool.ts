import { randomUUID } from "node:crypto";
import type { Agent, Conversation, Engine } from "./types.ts";
import type { NativeQuestion } from "./manager-types.ts";
import type { ManagerContext } from "./manager-context.ts";
import { CodexAgent } from "./codex.ts";
import { GeminiAgent } from "./gemini.ts";
import { ClaudeAgent } from "./claude-sdk.ts";
import { MockAgent } from "./mock-agent.ts";
import { resolveEngineRuntime } from "./engine-versions.ts";
import { entities } from "./catalog.ts";
import { findEntitySpec } from "./lane-identity.ts";
import { prepareEntitySession, bindEntitySession } from "./entity-session.ts";
import { prepareHarnessPromptContext } from "./harness-v2/resolver.ts";
import {
  allocateLaneRunTemp,
  closeLaneRunTemp,
  loadValidatedStoragePaths,
  updateLaneRunChildProcess,
  type LaneRunTempAllocation,
} from "./storage-routing.ts";
import { geminiProfileBinding, sameGeminiProfile } from "./gemini-integration.ts";
import { geminiIdentity } from "./gemini-protocol.ts";
import { nextQueued } from "./delivery.ts";
import { ownerInput as isDirectOwnerInput } from "./dispatch-policy.ts";
import { stopRevision } from "./lane-availability.ts";

/**
 * Final synchronous pre-send gate invoked by Codex/Gemini/Claude adapters right
 * before submitting a turn to the native CLI/app-server.
 */
export function createBeforeTurnGuard(
  ctx: Pick<
    ManagerContext,
    | "cfg"
    | "store"
    | "workspaceMail"
    | "dispatcher"
    | "lanes"
    | "state"
    | "isProjectStopped"
    | "laneStopDecision"
    | "continuationStopSnapshot"
  >,
  id: string,
  agent: Agent,
) {
  const {
    cfg,
    store,
    workspaceMail,
    dispatcher,
    lanes,
    state,
    isProjectStopped,
    laneStopDecision,
    continuationStopSnapshot,
  } = ctx;

  return (params: { threadId: string; clientUserMessageId?: string; model?: string }) => {
    const strictCheck = loadValidatedStoragePaths(cfg);
    if (!strictCheck.ok && strictCheck.strictFailed) {
      throw Object.assign(
        Error(strictCheck.warning || `Strict storage policy verification failed (${strictCheck.reason})`),
        { status: 503, code: "STRICT_STORAGE_POLICY_FAILED", notAccepted: true },
      );
    }
    const current = store.get(id);
    if (
      current.engine === "gemini" &&
      !sameGeminiProfile(current.profileBinding, geminiProfileBinding(cfg, current))
    )
      throw Error("Gemini configured roots changed before send");
    if (agent instanceof GeminiAgent && geminiIdentity(current) !== geminiIdentity(agent.conversation))
      throw Error("Gemini requested settings changed before send");
    const message = params.clientUserMessageId ? store.message(params.clientUserMessageId) : undefined;
    if (message?.workId) {
      const w = workspaceMail.get(message.workId);
      const ar = w.autoDispatch?.inputId === message.id ? w.autoDispatch : undefined;
      let rootConvId = ar?.ownerConversationId || null;
      if (!rootConvId && w.root && w.root !== w.id) {
        try {
          rootConvId = workspaceMail.get(w.root).conversationId || null;
        } catch {}
      }
      if (rootConvId) {
        const rootChat = store.get(rootConvId);
        if (laneStopDecision(rootChat, true)) {
          throw Error("Send cancelled: owner Stop is active on the root task lane");
        }
      }
      // P1-1: Re-verify expectedStopRevision (and global dispatcher stop for autoDispatch) at the final pre-send boundary.
      if (
        ar &&
        ((dispatcher && dispatcher.stopped) ||
          workspaceMail.stopped ||
          cfg.dispatcherEnabled === false)
      ) {
        throw Error("Send cancelled: dispatcher is stopped");
      }
      if (ar?.expectedStopRevision && continuationStopSnapshot) {
        const currentStopRev = stopRevision(continuationStopSnapshot(current, true));
        if (!currentStopRev || currentStopRev !== ar.expectedStopRevision) {
          throw Error("Send cancelled: Stop revision changed after work admission");
        }
      }
    }
    if (
      !message ||
      !store.inputDispatchAllowed(message) ||
      state.shuttingDown ||
      lanes.getAgent(id) !== agent ||
      lanes.isChanging(id) ||
      current.status === "paused_by_owner" ||
      !!current.ownerStop?.stopped ||
      (isProjectStopped && isProjectStopped(current)) ||
      params.threadId !== current.nativeId ||
      message.status === "cancelled" ||
      message.conversationId !== id
    )
      throw Error("Send cancelled: chat state changed during pre-send check");
  };
}

/**
 * G164-11: Bind a Codex/Gemini child process run allocation to verified OS exit and safe close() semantics.
 * Never marks a run 'closed' while the process may still be running or if close() throws; marks 'uncertain_reconcile'
 * and transitions to terminal state when delayed OS exit is observed.
 */
export function attachLaneRunLifecycle(
  cfg: Pick<ManagerContext["cfg"], "runtime">,
  agent: CodexAgent | GeminiAgent,
  allocation: LaneRunTempAllocation,
) {
  let desiredTerminalState: "closed" | "closed_error" = "closed";
  let requestedGracefulClose = false;

  const settle = (requested: "closed" | "closed_error", closeFailed = false) => {
    if (requested === "closed_error") desiredTerminalState = "closed_error";
    if (!closeFailed && !agent.isChildStillAlive()) {
      closeLaneRunTemp(cfg, allocation, desiredTerminalState);
    } else {
      closeLaneRunTemp(cfg, allocation, "uncertain_reconcile");
    }
  };

  agent.onChildProcessExit = (code, signal) => {
    const exitState = requestedGracefulClose
      ? desiredTerminalState
      : code === 0 && signal === null
        ? "closed"
        : "closed_error";
    closeLaneRunTemp(cfg, allocation, exitState);
  };

  const origClose = agent.close.bind(agent);
  agent.close = async () => {
    requestedGracefulClose = true;
    let closeFailed = false;
    try {
      await origClose();
    } catch (err) {
      closeFailed = true;
      desiredTerminalState = "closed_error";
      throw err;
    } finally {
      settle(desiredTerminalState, closeFailed);
    }
  };

  return {
    markDesiredError: () => {
      desiredTerminalState = "closed_error";
    },
    settle,
    recordChildPid: () => updateLaneRunChildProcess(cfg, allocation, agent.getChildPid()),
  };
}

export function createAgentPool(ctx: ManagerContext) {
  const {
    cfg,
    store,
    workspaceMail,
    networkRecovery,
    lanes,
    state,
    conversationProfile,
    isExplicitlyAdmittedManualInput,
    isProjectStopped,
    continuationStopRevision,
    laneStopDecision,
    patch,
    event,
  } = ctx;

  async function refreshAgentHarnessIfNeeded(id: string, agent: Agent): Promise<Agent | null> {
    let c = store.get(id);
    if (!c.entityId) return agent;
    const lane = entities(cfg).find((e) => e.id === c.entityId && e.project === c.project);
    if (!lane) return agent;
    const freshHarness = prepareHarnessPromptContext(cfg, c, lane);
    const prevHash = c.harnessContext?.appendHash ?? null;
    const nextHash = freshHarness?.appendHash ?? null;
    if (prevHash === nextHash) return agent;

    // Gemini binds _meta.antigravity.systemPrompt.append on session/new and session/resume,
    // and Codex binds the compaction-surviving developerInstructions template on thread/resume.
    // Closing the idle agent lets createAgent cleanly resume with the updated Harness v2 revision
    // and emit harness/applied once (Codex also injects once before the next turn via refreshInstructions).
    if (agent instanceof GeminiAgent || agent instanceof CodexAgent) {
      lanes.deleteAgent(id, agent);
      try {
        await agent.close();
      } catch {}
      return null;
    }

    c = store.update(id, { harnessContext: freshHarness });
    if (
      freshHarness &&
      (freshHarness.activeRuleIds.length > 0 ||
        freshHarness.activeSkillNames.length > 0 ||
        freshHarness.excludedRuleIds.length > 0 ||
        freshHarness.excludedSkillNames.length > 0)
    ) {
      event(id, "native", "harness/applied", {
        version: freshHarness.version,
        engine: freshHarness.engine,
        appendHash: freshHarness.appendHash,
        activeRuleIds: freshHarness.activeRuleIds,
        activeSkillNames: freshHarness.activeSkillNames,
        excludedRuleIds: freshHarness.excludedRuleIds,
        excludedSkillNames: freshHarness.excludedSkillNames,
      });
    }
    // Codex (via refreshInstructions -> thread/inject_items) and Claude (via per-turn queryFn)
    // consume the updated conversation.harnessContext directly on the next turn without respawn.
    Object.assign((agent as any).conversation || {}, c);
    Object.assign((agent as any).c || {}, c);
    return agent;
  }

  function assertStrictStorageReady(id: string) {
    const probe = loadValidatedStoragePaths(cfg);
    if (!probe.ok && probe.strictFailed) {
      if (probe.warning) {
        event(id, "native", "storage/routing-warning", {
          reason: probe.reason,
          warning: probe.warning,
        });
      }
      throw Object.assign(
        Error(
          probe.warning ||
            `Strict storage policy verification failed (${probe.reason})`,
        ),
        { status: 503, code: "STRICT_STORAGE_POLICY_FAILED", notAccepted: true },
      );
    }
  }

  async function ensureAgent(
    id: string,
    ownerInputId?: string,
    options?: { refreshHarness?: boolean },
  ): Promise<Agent> {
    if (state.shuttingDown) throw Error("Manager is shutting down");
    assertStrictStorageReady(id);
    const pending = lanes.getStarting(id);
    if (pending) {
      const started = await pending;
      assertStrictStorageReady(id);
      if (options?.refreshHarness) {
        const current = await refreshAgentHarnessIfNeeded(id, started);
        assertStrictStorageReady(id);
        if (current) return current;
      } else {
        return started;
      }
    }
    const existing = lanes.getAgent(id);
    if (existing) {
      if (options?.refreshHarness) {
        const current = await refreshAgentHarnessIfNeeded(id, existing);
        assertStrictStorageReady(id);
        if (current) return current;
      } else {
        return existing;
      }
    }
    if (ownerInputId) lanes.setStartingInputId(id, ownerInputId);
    const promise = createAgent(id, ownerInputId).finally(() => {
      lanes.clearStarting(id, ownerInputId);
    });
    lanes.setStarting(id, promise, ownerInputId);
    return promise;
  }

  async function createAgent(id: string, ownerInputId?: string): Promise<Agent> {
    const existing = lanes.getAgent(id);
    if (existing) {
      assertStrictStorageReady(id);
      return existing;
    }
    if (state.shuttingDown) throw Error("Manager is shutting down");
    // Fail closed before any session preparation or engine startup when strict storage policy fails.
    assertStrictStorageReady(id);
    let c = store.get(id);
    ctx.dispatch.assertCurrentEntity(c);
    if (c.entity || c.entityId) {
      workspaceMail.sync(entities(cfg));
      const resolvedId = c.entityId
        ? (workspaceMail.directory().find((d) => d.id.toLowerCase() === c.entityId!.toLowerCase())?.id ??
          workspaceMail.resolve(c.project + "/" + c.entity).id)
        : workspaceMail.resolve(c.project + "/" + c.entity).id;
      c = store.update(id, { entityId: resolvedId });
    }
    if (c.entityId) {
      const lane = entities(cfg).find((e) => e.id === c.entityId && e.project === c.project);
      if (!lane && !cfg.testMode) throw Error("Lane not found in current project UUID");
      if (lane) {
        if (!cfg.testMode) {
          const pendingInput = nextQueued(store, id),
            selectedTaskId = pendingInput?.taskId || pendingInput?.workId || c.activeTaskId;
          const selectedTask = selectedTaskId ? workspaceMail.get(selectedTaskId) : undefined;
          if (selectedTask?.conversationId && selectedTask.conversationId !== id)
            throw Error("Current task belongs to a different chat");
        }
        const harnessContext = prepareHarnessPromptContext(cfg, c, lane);
        c = store.update(id, { harnessContext });
        if (
          harnessContext &&
          (harnessContext.activeRuleIds.length > 0 ||
            harnessContext.activeSkillNames.length > 0 ||
            harnessContext.excludedRuleIds.length > 0 ||
            harnessContext.excludedSkillNames.length > 0)
        ) {
          event(id, "native", "harness/applied", {
            version: harnessContext.version,
            engine: harnessContext.engine,
            appendHash: harnessContext.appendHash,
            activeRuleIds: harnessContext.activeRuleIds,
            activeSkillNames: harnessContext.activeSkillNames,
            excludedRuleIds: harnessContext.excludedRuleIds,
            excludedSkillNames: harnessContext.excludedSkillNames,
          });
        }
      }
    }
    const profile = conversationProfile(c);
    if (c.engine === "gemini") {
      const roots = geminiProfileBinding(cfg, c);
      if (c.profileBinding && !sameGeminiProfile(c.profileBinding, roots))
        throw Error("Gemini profile roots changed; native start refused");
      c = store.update(id, { profileBinding: roots });
    }
    const prepareIdentity = () =>
      JSON.stringify([
        store.get(id).nativeId,
        store.get(id).profile,
        store.get(id).model,
        store.get(id).effort,
        store.get(id).canonicalBinding,
        store.get(id).profileBinding,
        continuationStopRevision(store.get(id)),
      ]);
    const assertGeminiPreparation = (pin: string) => {
      const fresh = store.get(id);
      const input = nextQueued(store, id);
      const sameAdmitted =
        !!ownerInputId &&
        !!input &&
        input.id === ownerInputId &&
        isExplicitlyAdmittedManualInput(fresh, input);
      const supersededByDirectOwner =
        !!ownerInputId && !!input && input.id !== ownerInputId && isDirectOwnerInput(input);
      const manual = sameAdmitted || supersededByDirectOwner;
      const currentIdentity = prepareIdentity();
      if (currentIdentity !== pin || laneStopDecision(fresh, !!ownerInputId)) {
        const stopOnlyChange = (() => {
          try {
            const a = JSON.parse(pin);
            const b = JSON.parse(currentIdentity);
            return (
              Array.isArray(a) &&
              Array.isArray(b) &&
              a.length === b.length &&
              a.slice(0, -1).every((v, i) => JSON.stringify(v) === JSON.stringify(b[i])) &&
              a[a.length - 1] !== b[b.length - 1]
            );
          } catch {
            return false;
          }
        })();
        const stoppedDuringPrepare =
          !!fresh.ownerStop?.stopped ||
          fresh.status === "paused_by_owner" ||
          isProjectStopped(fresh) ||
          stopOnlyChange;
        throw Object.assign(Error("Gemini prepare invalidated by identity/Stop"), {
          geminiPrepareStopped: stoppedDuringPrepare,
        });
      }
      if (ownerInputId && !manual)
        throw Object.assign(Error("Gemini prepare superseded: queued input no longer active"), {
          geminiPrepareSuperseded: true,
        });
    };
    let geminiPreparePin: string | undefined;
    if (!profile && !cfg.testMode) throw new Error("Profile is not available on this host");
    if (c.entity && !cfg.testMode) {
      const spec = findEntitySpec(entities(cfg), c);
      if (!spec) throw new Error("Entity charter not found");
      const hadCanonicalBinding = !!c.canonicalBinding;
      if (c.engine === "gemini") {
        geminiPreparePin = prepareIdentity();
        assertGeminiPreparation(geminiPreparePin);
      }
      const prepared = prepareEntitySession(cfg, c, spec);
      c = store.update(id, {
        bootstrap: prepared.bootstrap,
        canonicalBinding: prepared.canonicalBinding,
        newNative: !prepared.sessionId,
        nativeId: prepared.sessionId || prepared.expectedSessionId || c.nativeId || null,
      });
      if (c.engine === "gemini") {
        // R9-P1-05: Refresh pin only when our own synchronous prepareEntitySession populated
        // an initially absent canonicalBinding (consistent charter). Any pre-existing conflicting
        // binding or external identity mutation during await agent.start() is still strictly caught.
        if (!hadCanonicalBinding) {
          geminiPreparePin = prepareIdentity();
        }
        assertGeminiPreparation(geminiPreparePin!);
      }
    }
    if (state.shuttingDown) throw Error("Manager is shutting down");
    const resolvedEngine = resolveEngineRuntime(cfg, c.engine);
    const runtime = resolvedEngine.runtime;
    if (resolvedEngine.version && c.engineReleaseId !== resolvedEngine.version) {
      c = store.update(id, { engineReleaseId: resolvedEngine.version });
    } else if (!resolvedEngine.version && c.engineReleaseId) {
      c = store.update(id, { engineReleaseId: undefined });
    }
    const agent: Agent = cfg.testMode
      ? new MockAgent(cfg.work)
      : c.engine === "codex"
        ? new CodexAgent(runtime, true)
        : c.engine === "gemini"
          ? new GeminiAgent(runtime)
          : new ClaudeAgent(runtime);
    const laneSpec = c.entity || c.entityId ? findEntitySpec(entities(cfg), c) : undefined;
    let laneRunAllocation: LaneRunTempAllocation | null = null;
    let laneRunLifecycle: ReturnType<typeof attachLaneRunLifecycle> | null = null;
    if (agent instanceof ClaudeAgent) {
      // G164-10: Claude launches an independent SDK query per send(); allocate & close TEMP per query.
      agent.allocatePerQueryRun = () => {
        const fresh = store.get(id);
        const freshSpec = fresh.entity || fresh.entityId ? findEntitySpec(entities(cfg), fresh) : laneSpec;
        const routed = allocateLaneRunTemp(cfg, fresh, freshSpec);
        if (!routed.ok && routed.warning) {
          event(id, "native", "storage/routing-warning", {
            reason: routed.reason,
            warning: routed.warning,
          });
        }
        return routed;
      };
    } else if (agent instanceof CodexAgent || agent instanceof GeminiAgent) {
      const routed = allocateLaneRunTemp(cfg, c, laneSpec);
      if (routed.ok) {
        laneRunAllocation = routed.allocation;
        agent.laneRunEnv = routed.allocation.env;
        (agent as any).laneRunAllocation = routed.allocation;
        (agent as any).laneRunFallbackReason = null;
        laneRunLifecycle = attachLaneRunLifecycle(cfg, agent, routed.allocation);
      } else {
        (agent as any).laneRunAllocation = null;
        (agent as any).laneRunFallbackReason =
          routed.reason === "test_mode_disabled" ? null : routed.reason;
        if (routed.warning) {
          event(id, "native", "storage/routing-warning", {
            reason: routed.reason,
            warning: routed.warning,
          });
        }
        if (routed.strictFailed) {
          throw Object.assign(
            Error(routed.warning || `Strict storage policy verification failed (${routed.reason})`),
            {status: 503, code: "STRICT_STORAGE_POLICY_FAILED", notAccepted: true},
          );
        }
      }
    }
    // 102-P1-04: Keep unstarted agent in LaneRuntime startingAgent until agent.start() settles so no
    // concurrent reader or drain check can observe a half-initialized Gemini/Codex adapter.
    lanes.setStartingAgent(id, agent);
    const isOwnAgent = () => lanes.isOwnAgent(id, agent);
    if (agent instanceof CodexAgent || agent instanceof GeminiAgent || agent instanceof ClaudeAgent) {
      agent.beforeTurn = createBeforeTurnGuard(ctx, id, agent);
    }
    try {
      const timingIdentity = store.executionTiming.identity(c);
      const native = await agent.start(c, profile!, {
        sessionSettings: (value) => {
          if (isOwnAgent()) {
            store.executionSettings.session(value, agent);
            if (agent instanceof GeminiAgent)
              store.update(id, {
                geminiCatalog: { ...agent.catalog(), observedAt: new Date().toISOString() },
              });
          }
        },
        settingsTurnStarting: (identity, inputId) => {
          if (isOwnAgent()) store.executionSettings.begin(identity, inputId, agent);
        },
        executionSettings: (value) => {
          if (isOwnAgent()) {
            store.executionSettings.acknowledged(value, agent);
            ctx.turnEngine.syncTurnModelSignatures(id, value.turnId);
          }
        },
        turnAcknowledged: (inputId, threadId, turn) => {
          if (isOwnAgent()) {
            store.executionTiming.acknowledged(
              id,
              { ...timingIdentity, nativeSessionId: threadId },
              inputId,
              turn,
            );
            const receipt = turn as { id?: string; quality?: string; nativeTurnId?: string | null };
            if (
              agent instanceof GeminiAgent &&
              receipt.quality === "adapter_input_id" &&
              receipt.nativeTurnId === null &&
              receipt.id === "gemini-" + inputId &&
              store.message(inputId)?.conversationId === id
            )
              store.patchMessage(inputId, {
                turnIdentity: {
                  quality: "adapter_input_id",
                  nativeTurnId: null,
                  adapterTurnId: receipt.id,
                  inputId,
                },
              });
          }
        },
        event: (m, p) => {
          if (isOwnAgent())
            ctx.turnEngine.onEvent(id, m, p, {
              ...timingIdentity,
              nativeSessionId: p?.threadId || c.nativeId || "",
            });
        },
        request: (method, params, respond) => {
          if (!isOwnAgent()) return;
          const rid = randomUUID();
          const observed = store.get(id);
          const requestIdentity = {
            ...timingIdentity,
            conversationId: id,
            nativeSessionId: c.nativeId || "",
          };
          // Codex supplies an exact thread/turn. Claude's existing callback omits
          // both; bind it only to the server-observed current running input/turn.
          const rootRequest =
            observed.engine === "codex" || observed.engine === "gemini"
              ? params?.threadId === observed.nativeId &&
                typeof params?.turnId === "string" &&
                !!params.turnId
              : observed.engine === "claude" &&
                (!params?.threadId || params.threadId === observed.nativeId) &&
                (!params?.turnId || params.turnId === observed.currentExecution?.turnId);
          const pending: NativeQuestion = {
            conversationId: id,
            respond,
            agent,
            delivery: "pending",
          };
          const bound: NativeQuestion = {
            ...pending,
            nativeSessionId: observed.nativeId,
            turnId:
              params?.turnId ||
              (observed.engine === "claude" ? observed.currentExecution?.turnId : null),
            identity: requestIdentity,
            inputId: observed.currentExecution?.inputId || undefined,
            ownerInputId:
              store.findLastMessageMetadata(id, (m) => m.role === "user" && !m.sender && !m.workId)
                ?.id || null,
          };
          if (rootRequest && ctx.dispatch.nativeQuestionCurrent(observed, bound, true))
            Object.assign(pending, bound);
          lanes.requests.set(rid, pending);
          // Unknown/pre-turn questions are retained for inspection. They cannot
          // replace a newer technical hold or manufacture current-turn binding.
          if (pending.inputId) patch(id, { status: "waiting_owner" });
          event(id, "question", "Response required", {
            requestId: rid,
            method,
            params,
          });
        },
        exit: (error) => {
          laneRunLifecycle?.settle(error ? "closed_error" : "closed", false);
          if (!isOwnAgent()) return;
          networkRecovery.forget(id);
          lanes.clearRequests(id);
          lanes.clearAssignment(id);
          lanes.deleteStartingAgent(id, agent);
          lanes.deleteAgent(id, agent);
          ctx.turnEngine?.clearTurnTracking?.(id);
          const current = store.get(id);
          if (["running", "queued", "waiting_owner"].includes(current.status)) {
            patch(id, { status: "reconciling", error });
            void ctx.reconciler.reconcile(id, false, true).catch((failure: any) => {
              const reason =
                "Recovery after engine exit did not finish: " +
                String(failure?.message || failure);
              if (store.get(id).status !== "paused_by_owner")
                patch(id, { status: "waiting_owner", error: reason });
              event(id, "recovery", "Recovery requires verification", { reason });
            });
          }
        },
      });
      if (geminiPreparePin) assertGeminiPreparation(geminiPreparePin);
      laneRunLifecycle?.recordChildPid();
      lanes.promoteStartedAgent(id, agent);
      if (resolvedEngine.version) {
        void ctx.engineAutoUpdater?.reportRuntimeStart(c.engine, resolvedEngine.version, true).catch(() => {});
      }
      c = store.update(id, {
        nativeId: native.id,
        newNative: false,
        released: false,
        nativePath: ("path" in native ? native.path : null) || c.nativePath,
        model: c.model || ("model" in native ? native.model : "") || "",
      });
      if (c.entity && !cfg.testMode && native.id) {
        const spec = findEntitySpec(entities(cfg), c);
        if (spec) {
          try {
            const bound = bindEntitySession(cfg, store.get(id), spec, native.id);
            c = store.update(id, { canonicalBinding: bound.CanonicalBinding });
            setImmediate(() => void ctx.sessions.observeNativeSources().catch(() => {}));
          } catch {
            /* A metadata proof failure does not replay native start. */
          }
        }
      }
      const profileKey = c.profile;
      const priorProfile = store.profileState(profileKey);
      store.setProfileState(profileKey, {
        ...priorProfile,
        authError: false,
        modelUnavailable:
          priorProfile.modelUnavailable === c.model ? false : priorProfile.modelUnavailable,
      });
      // The adapter keeps the same mutable conversation object for subsequent turns.
      Object.assign((agent as any).conversation || {}, c);
      Object.assign((agent as any).c || {}, c);
      event(id, "session", "Session connected", {
        engine: c.engine,
        profile: c.profile,
        nativeId: c.nativeId,
      });
      return agent;
    } catch (e) {
      if (resolvedEngine.version && !state.shuttingDown) {
        void ctx.engineAutoUpdater?.reportRuntimeStart(c.engine, resolvedEngine.version, false, e).catch(() => {});
      }
      lanes.deleteStartingAgent(id, agent);
      lanes.deleteAgent(id, agent);
      laneRunLifecycle?.markDesiredError();
      try {
        await agent.close();
      } catch {
        laneRunLifecycle?.settle("closed_error", true);
      }
      throw e;
    }
  }

  async function closeIdleAgentsForEngine(engine: Engine) {
    for (const [cid, agent] of lanes.agentEntries()) {
      const conv = store.get(cid);
      if (conv.engine !== engine) continue;
      if (conv.status === "running" || lanes.isRuntimeBusy(cid)) {
        continue;
      }
      lanes.deleteAgent(cid, agent);
      try {
        await agent.close();
      } catch {}
    }
  }

  return {
    ensureAgent,
    createAgent,
    closeIdleAgentsForEngine,
  };
}
