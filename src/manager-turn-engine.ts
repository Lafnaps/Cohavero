import { randomUUID } from "node:crypto";
import type { Store } from "./store.ts";
import type { Conversation, ExecutionBinding, Message } from "./types.ts";
import type { ManagerContext } from "./manager-context.ts";
import { CodexAgent } from "./codex.ts";
import { GeminiAgent } from "./gemini.ts";
import { ClaudeAgent } from "./claude-sdk.ts";
import { profilesForEngine, entities } from "./catalog.ts";
import { findEntitySpec } from "./lane-identity.ts";
import {
  finalizeTaskWorkDir,
  renderDynamicTurnStorageNote,
  resolveSharedWorkTaskKey,
} from "./storage-routing.ts";
import { clearPendingToolWrites, observeToolFileWrites } from "./storage-usage.ts";
import { evaluateWindows } from "./capacity.ts";
import { quotaCache } from "./quota.ts";
import { classifyFailure } from "./native-history.ts";
import { observeNativeChild } from "./manual-parent-wake.ts";
import { recordGeminiObservation } from "./gemini-history.ts";
import {
  detectGeminiApiErrorText,
  extractThirdPartyQuotaInfo,
  formatGeminiApiInterruptionReason,
  formatGeminiSilenceTimeoutNotice,
} from "./gemini-api-error.ts";
import type { WorkTurnFailureMeta } from "./workflow/mail-lifecycle.ts";
import { captureNativeUsage } from "./harness-runtime/native-usage.ts";
import { recordNativeUsage } from "./harness-workflow/native-observations.ts";
import { nextQueued, interruptedByInput } from "./delivery.ts";
import { ownerInput as isDirectOwnerInput } from "./dispatch-policy.ts";
import { reconcileRetiredSelfContinue } from "./manual-self-continue.ts";
import { reconcileRetiredParentWake } from "./manual-parent-wake.ts";
import { materializeAttachment } from "./attachment-storage.ts";
import { CodexTurnNotSubmitted } from "./codex-speed.ts";
import { buildTurnModelSignature } from "./live-model-catalog.ts";
import { isOwnerContinuation } from "./manager-reconcile.ts";

// Only the synchronous pump pre-send writes are reversible on typed non-submission.
// Compares exact after-images before undoing; newer Stop or asynchronous evidence always wins.
type PreSendSnapshot = {
  conversation: Conversation;
  message: Message;
  works: Map<string, {status: string; data: string}>;
  attempt: string | null;
};

function readPreSendSnapshot(store: Store, id: string, m: Message): PreSendSnapshot {
  const conversation = store.get(id);
  const message = store.message(m.id)!;
  const workRows = store.db
    .prepare("SELECT id,status,data FROM workspace_work WHERE source=? OR id IN (?,?,?)")
    .all("chat:" + id, m.workId || "", m.taskId || "", conversation.activeTaskId || "") as Array<{
    id: string;
    status: string;
    data: string;
  }>;
  const attemptRow = store.db
    .prepare("SELECT data FROM workspace_attempts WHERE id=?")
    .get(m.id) as {data: string} | undefined;
  return {
    conversation,
    message,
    works: new Map(workRows.map((r) => [r.id, {status: r.status, data: r.data}])),
    attempt: attemptRow?.data ?? null,
  };
}

function rollbackPreSendTransition(
  store: Store,
  before: PreSendSnapshot,
  after: PreSendSnapshot,
): boolean {
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  try {
    return store.transaction(() => {
      const id = before.conversation.id;
      const current = store.get(id);
      const input = store.message(before.message.id);
      if (
        !input ||
        input.status !== "sending" ||
        input.nativeTurnId ||
        !eq(input, after.message) ||
        !eq(current.currentExecution, after.conversation.currentExecution) ||
        !eq(current.executionBinding, after.conversation.executionBinding) ||
        !eq(current.executionSettings, after.conversation.executionSettings) ||
        (["nativeId", "engine", "profile", "model", "cwd"] as const).some((k) => !eq(current[k], after.conversation[k]))
      ) {
        return false;
      }
      const restore: Partial<Conversation> = {};
      for (const k of new Set([...Object.keys(before.conversation), ...Object.keys(after.conversation)]) as Set<keyof Conversation>) {
        if (k === "updatedAt" || eq(before.conversation[k], after.conversation[k])) continue;
        if (k === "status" && current.status === "paused_by_owner") continue;
        if (!eq(current[k], after.conversation[k])) return false;
        Object.assign(restore, {[k]: before.conversation[k]});
      }
      const workIds = new Set([...before.works.keys(), ...after.works.keys()]);
      const workChanges: Array<{id: string; prev?: {status: string; data: string}}> = [];
      for (const wid of workIds) {
        const oldRow = before.works.get(wid);
        const sentRow = after.works.get(wid);
        if (eq(oldRow, sentRow)) continue;
        const actual = store.db.prepare("SELECT status,data FROM workspace_work WHERE id=?").get(wid) as
          | {status: string; data: string}
          | undefined;
        if (!eq(actual, sentRow)) return false;
        workChanges.push({id: wid, prev: oldRow});
      }
      const attemptChanged = before.attempt !== after.attempt;
      if (attemptChanged) {
        const curAttempt = (
          store.db.prepare("SELECT data FROM workspace_attempts WHERE id=?").get(before.message.id) as {data: string} | undefined
        )?.data ?? null;
        if (curAttempt !== after.attempt) return false;
      }
      for (const ch of workChanges) {
        if (!ch.prev) store.db.prepare("DELETE FROM workspace_work WHERE id=?").run(ch.id);
        else store.db.prepare("UPDATE workspace_work SET status=?,data=? WHERE id=?").run(ch.prev.status, ch.prev.data, ch.id);
      }
      if (attemptChanged) {
        if (before.attempt === null) store.db.prepare("DELETE FROM workspace_attempts WHERE id=?").run(before.message.id);
        else store.db.prepare("UPDATE workspace_attempts SET data=? WHERE id=?").run(before.attempt, before.message.id);
      }
      const messagePatch: Partial<Message> = {};
      for (const k of new Set([...Object.keys(before.message), ...Object.keys(after.message)]) as Set<keyof Message>) {
        Object.assign(messagePatch, {[k]: before.message[k]});
      }
      store.patchMessage(input.id, messagePatch);
      store.update(id, restore);
      return true;
    });
  } catch {
    return false;
  }
}

export function createTurnEngine(ctx: ManagerContext) {
  const {
    cfg,
    store,
    workspaceMail,
    ownerTasks,
    capacity,
    quotaRefresh,
    networkRecovery,
    streamingDeltas,
    lanes,
    state,
    isProjectStopped,
    isExplicitlyAdmittedManualInput,
    holdNativeWriter,
    notify,
    event,
    patch,
  } = ctx;
  const conversationProfile = (c: Conversation) =>
    (ctx.allProfiles ? ctx.allProfiles() : profilesForEngine(cfg, c.engine)).find((p) => p.id === c.profile);
  const triggerPump = (id: string) => {
    if (ctx.schedulePump) ctx.schedulePump(id);
    else setImmediate(() => void pump(id));
  };
  // Tracks whether any external/side-effect tool started or completed in the active root turn
  // (bound strictly to inputId/turnId; distinguishes confirmed-no-tools `false`, confirmed-tools `true`,
  // and unobserved/incomplete tracking `undefined`).
  type ActiveTurnToolState = { inputId: string; turnId: string | null; hadTool: boolean };
  const turnExternalTools = new Map<string, ActiveTurnToolState>();
  const clearTurnTracking = (chatId: string) => {
    turnExternalTools.delete(chatId);
    clearPendingToolWrites(chatId);
  };
  lanes.onAgentDeleted((chatId) => clearTurnTracking(chatId));
  const isExternalToolItemType = (type: unknown): boolean =>
    typeof type === "string" &&
    type.length > 0 &&
    !["agentMessage", "userMessage", "reasoning", "contextCompaction"].includes(type);
  const isKnownPriorOrForeignTurn = (chatId: string, turnId: string, allowInputId?: string): boolean => {
    const c = store.get(chatId);
    if (c.executionBinding?.previousTurnId === turnId) return true;
    if (c.currentExecution?.turnId === turnId && c.currentExecution?.phase === "finished") return true;
    const owner = store.db
      .prepare(
        `SELECT id, json_extract(data,'$.status') AS status FROM message_journal
         WHERE conversation_id=?
           AND json_extract(data,'$.nativeTurnId')=?
           AND json_extract(data,'$.role') IN ('user','system')
         LIMIT 1`,
      )
      .get(chatId, turnId) as { id?: string; status?: string } | undefined;
    if (!owner?.id) return false;
    if (["completed", "interrupted", "failed", "cancelled"].includes(String(owner.status || ""))) return true;
    if (allowInputId && owner.id !== allowInputId) return true;
    return !allowInputId;
  };
  const findActiveTurnInput = (chatId: string, turnId?: string | null) => {
    const active = store
      .pendingInputMetadata(chatId, false)
      .filter((m) => m.role !== "assistant" && (m.status === "sending" || m.status === "accepted"));
    if (!active.length) return undefined;
    if (turnId) {
      const exact = active.find((m) => m.nativeTurnId === turnId);
      if (exact) return exact;
      if (isKnownPriorOrForeignTurn(chatId, turnId)) return undefined;
      return active.find((m) => !m.nativeTurnId);
    }
    return active[active.length - 1];
  };
  const trackTurnStart = (chatId: string, inputId: string, turnId?: string | null) => {
    const prev = turnExternalTools.get(chatId);
    if (prev && prev.inputId === inputId) {
      if (turnId && !prev.turnId) prev.turnId = turnId;
      return;
    }
    turnExternalTools.set(chatId, { inputId, turnId: turnId || null, hadTool: false });
  };
  const markTurnExternalTool = (chatId: string, turnId: string | null | undefined, rootEvent: boolean) => {
    if (!rootEvent) return;
    const active = findActiveTurnInput(chatId, turnId);
    if (!active) return;
    const resolvedTurnId = turnId || active.nativeTurnId || null;
    const prev = turnExternalTools.get(chatId);
    if (prev && prev.inputId === active.id) {
      if (resolvedTurnId && !prev.turnId) prev.turnId = resolvedTurnId;
      if (resolvedTurnId && prev.turnId && prev.turnId !== resolvedTurnId) return;
      prev.hadTool = true;
      return;
    }
    turnExternalTools.set(chatId, { inputId: active.id, turnId: resolvedTurnId, hadTool: true });
  };
  const consumeTurnExternalTools = (
    chatId: string,
    inputId: string,
    turnId?: string | null,
    turnItems?: unknown,
  ): boolean | undefined => {
    const prev = turnExternalTools.get(chatId);
    const itemsHaveTool =
      Array.isArray(turnItems) && turnItems.some((item: any) => isExternalToolItemType(item?.type));
    if (!prev) return itemsHaveTool ? true : undefined;
    const inputMatches = prev.inputId === inputId;
    const turnCompatible = !turnId || !prev.turnId || prev.turnId === turnId;
    if (!inputMatches || !turnCompatible) return itemsHaveTool ? true : undefined;
    turnExternalTools.delete(chatId);
    return prev.hadTool || itemsHaveTool;
  };

  function syncTurnModelSignatures(chatId: string, turnId: string | null | undefined) {
    if (!turnId) return;
    const current = store.get(chatId);
    if (streamingDeltas) {
      streamingDeltas.updatePending(chatId, (entry) => {
        if (
          entry.status !== "commentary" &&
          !entry.patch.turnProgress &&
          entry.patch.nativeTurnId === turnId &&
          entry.patch.authorKind !== "child"
        ) {
          return {
            ...entry,
            patch: {
              ...entry.patch,
              modelSignature: buildTurnModelSignature(current, turnId, entry.patch.modelSignature),
            },
          };
        }
        return entry;
      });
    }
    const msgRows = store.db
      .prepare(
        `SELECT id, data FROM message_journal
         WHERE conversation_id=?
           AND json_extract(data,'$.role')='assistant'
           AND json_extract(data,'$.nativeTurnId')=?
         ORDER BY rowid`,
      )
      .all(chatId, turnId) as Array<{ id: string; data: string }>;
    let updated = false;
    for (const row of msgRows) {
      const m = JSON.parse(row.data);
      if (
        m.status !== "commentary" &&
        !m.turnProgress &&
        m.authorKind !== "child"
      ) {
        const nextSig = buildTurnModelSignature(current, turnId, m.modelSignature);
        if (JSON.stringify(m.modelSignature) !== JSON.stringify(nextSig)) {
          store.patchMessage(row.id, { modelSignature: nextSig });
          updated = true;
        }
      }
    }
    if (updated) notify(chatId);
  }

  async function finish(
    id: string,
    turn: any,
    timingIdentity?: ExecutionBinding,
    finishOptions?: { fromReconcile?: boolean },
  ) {
    if (turn?.id && streamingDeltas) streamingDeltas.discardEmptyForTurn(id, turn.id);
    if (streamingDeltas) streamingDeltas.flushConversation(id);
    if (turn?.status === "completed" && turn?.id) store.discardBlankStreamingDrafts(id, turn.id);
    store.executionTiming.finished(id, turn, timingIdentity);
    store.executionSettings.finished(id, turn, timingIdentity);
    syncTurnModelSignatures(id, turn?.id);
    if (lanes.isFinishing(id)) return;
    const c = store.get(id);
    if (c.engine === "gemini") {
      const gp = conversationProfile(c);
      if (gp) {
        void quotaRefresh
          .refresh(gp)
          .then((changed) => {
            if (changed) notify("", false, true);
          })
          .catch(() => {});
      }
    }
    const pendingList = store.pendingInputMetadata(id, false);
    const isPendingTarget = (x: (typeof pendingList)[number]) =>
      x.role !== "assistant" &&
      (["sending", "accepted"].includes(x.status) ||
        (turn.status === "completed" && x.status === "completed" && x.completionPending));
    // 104-P1-01: Prefer exact nativeTurnId match. Never bind a late/duplicate final for a prior/already-owned
    // turn A onto a newer unacknowledged `sending` input B whose nativeTurnId is still empty.
    const turnAlreadyOwned =
      !!turn.id &&
      (c.executionBinding?.previousTurnId === turn.id ||
        (c.currentExecution?.turnId === turn.id && c.currentExecution?.phase === "finished") ||
        !!store.db
          .prepare(
            `SELECT 1 FROM message_journal WHERE conversation_id=? AND json_extract(data,'$.nativeTurnId')=? AND json_extract(data,'$.role') IN ('user','system') LIMIT 1`,
          )
          .get(id, turn.id));
    const pendingMeta =
      (turn.id ? pendingList.find((x) => isPendingTarget(x) && x.nativeTurnId === turn.id) : undefined) ??
      (turnAlreadyOwned
        ? undefined
        : pendingList.find((x) => isPendingTarget(x) && !x.nativeTurnId));
    const m = pendingMeta ? store.message(pendingMeta.id) : undefined;
    const active = store.activeInput(id);
    if (
      m &&
      turn.status === "completed" &&
      ((active && active.id !== m.id) || (m.taskId && c.activeTaskId && m.taskId !== c.activeTaskId))
    ) {
      // A later owner/native input owns requests and RUN binding now. Settle the
      // old confirmed receipt without clearing its successor's approval prompts.
      store.patchMessage(m.id, {
        status: "completed",
        nativeTurnId: turn.id || m.nativeTurnId,
        completionPending: false,
      });
      return;
    }
    let hadInFlightOwnerSteer = false;
    const steerRows = turn.id
      ? (store.db
          .prepare(
            `SELECT id, data FROM message_journal
             WHERE conversation_id=?
               AND json_extract(data,'$.nativeTurnId')=?
               AND json_extract(data,'$.status') IN ('steering','steered','steer_uncertain')
             ORDER BY rowid`,
          )
          .all(id, turn.id) as Array<{ id: string; data: string }>)
      : [];
    for (const row of steerRows) {
      const input = JSON.parse(row.data);
      if (input.status === "steered") {
        store.patchMessage(row.id, { status: "steered_completed", steerTurnFinished: true });
      } else {
        // R4-P1-01 / R5-P2-01: Unconfirmed in-flight or uncertain steer must NOT be prematurely marked
        // steered_completed before transport ACK or native echo proves delivery; record turn completion
        // so late native echo transitions directly to steered_completed, and suppress autoContinue.
        if (input.role === "user" && !input.sender && !input.workId) {
          hadInFlightOwnerSteer = true;
        }
        store.patchMessage(row.id, { steerTurnFinished: true });
      }
    }
    if (!m) return;
    const ownerContinuation = isOwnerContinuation(m, store.db);
    lanes.clearRequests(id);
    lanes.setFinishing(id, true);
    try {
      const turnId = turn.id || m.nativeTurnId || "";
      const primaryCandidateRows =
        turn.status === "completed" && !!turnId
          ? (store.db
              .prepare(
                `SELECT id FROM message_journal
                 WHERE conversation_id=?
                   AND id LIKE 'native-%'
                   AND json_extract(data,'$.role')='assistant'
                   AND json_extract(data,'$.status')='completed'
                   AND (json_extract(data,'$.nativeTurnId')=? OR json_extract(data,'$.adapterTurnId')=?)
                 ORDER BY rowid`,
              )
              .all(id, turnId, turnId) as Array<{ id: string }>)
          : [];
      let lastPrimaryReplyText = "";
      for (const row of primaryCandidateRows) {
        const x = store.message(row.id);
        if (
          !!x &&
          x.status === "completed" &&
          !x.publicationBinding &&
          x.purpose !== "workspace_result" &&
          x.authorKind !== "child" &&
          !x.turnProgress &&
          typeof x.text === "string" &&
          x.text.trim().length > 0
        ) {
          lastPrimaryReplyText = x.text;
        }
      }
      const hasNonEmptyPrimaryReply = lastPrimaryReplyText.length > 0;
      const geminiApiError =
        c.engine === "gemini" && hasNonEmptyPrimaryReply
          ? detectGeminiApiErrorText(lastPrimaryReplyText)
          : null;
      const emptyFinalResponse = turn.status === "completed" && !!turnId && !hasNonEmptyPrimaryReply;
      if (m)
        store.patchMessage(m.id, {
          status:
            turn.status === "completed"
              ? "completed"
              : turn.status === "interrupted"
                ? "interrupted"
                : "failed",
          nativeTurnId: turn.id || m.nativeTurnId,
          completionPending: turn.status === "completed",
          ...(emptyFinalResponse ? { emptyFinalResponse: true } : {}),
        });
      // Managed successful completion is committed with its final disposition below.
      const managedOwnerFinal =
        (!m.workId || !!m.taskId) && ownerTasks.disposition.managed(ownerTasks.current(id));
      if (turn.status !== "completed" || !managedOwnerFinal)
        ownerTasks.finished(id, m.id, turn.status);
      if (turn.status !== "completed") {
        ownerTasks.disposition.nativeFinished(id, m.id, turn.id, turn.status);
      }
      const hadExternalToolCalls = consumeTurnExternalTools(id, m.id, turn?.id || m.nativeTurnId, turn?.items);
      const isCyberPolicy =
        turn.status !== "completed" &&
        (turn.error?.codexErrorInfo === "cyberPolicy" ||
          /possible cybersecurity risk/i.test(String(turn.error?.message || "")));
      const geminiFailedThirdPartyQuota =
        c.engine === "gemini" && turn.status !== "completed"
          ? extractThirdPartyQuotaInfo(turn.error?.message)
          : null;
      const toGeminiMailFailureMeta = (
        info: NonNullable<typeof geminiApiError>,
      ): WorkTurnFailureMeta => {
        const now = Date.now();
        return {
          failureKind:
            info.kind === "third_party_quota" || info.code === "THIRD_PARTY_QUOTA"
              ? "thirdPartyQuota"
              : "geminiApiError",
          ...(typeof hadExternalToolCalls === "boolean" ? { hadExternalToolCalls } : {}),
          failureDetail: {
            code: info.code,
            summary: info.summary,
            ...(info.resetIn ? { resetIn: info.resetIn } : {}),
            ...(typeof info.resetAfterMs === "number" &&
            Number.isFinite(info.resetAfterMs) &&
            info.resetAfterMs > 0
              ? { resetAt: now + info.resetAfterMs }
              : {}),
          },
        };
      };
      const nonCompletedMailFailureMeta: WorkTurnFailureMeta | undefined = isCyberPolicy
        ? {
            failureKind: "cyberPolicy",
            ...(typeof hadExternalToolCalls === "boolean" ? { hadExternalToolCalls } : {}),
          }
        : geminiFailedThirdPartyQuota
          ? toGeminiMailFailureMeta(geminiFailedThirdPartyQuota)
          : undefined;
      const completedMailFailureMeta: WorkTurnFailureMeta | undefined =
        turn.status === "completed" && geminiApiError
          ? toGeminiMailFailureMeta(geminiApiError)
          : undefined;
      if (turn.status === "completed" && geminiApiError && finishOptions?.fromReconcile !== true) {
        const isThirdParty =
          geminiApiError.kind === "third_party_quota" ||
          geminiApiError.code === "THIRD_PARTY_QUOTA";
        event(
          id,
          "error",
          isThirdParty ? "Third-party model usage limit" : "Gemini API error",
          {
            turnId: turn.id || m.nativeTurnId || undefined,
            ...(m.workId ? { workId: m.workId } : {}),
            ...(m.taskId ? { taskId: m.taskId } : {}),
            error: {
              code: geminiApiError.code,
              summary: geminiApiError.summary,
              kind: geminiApiError.kind || "api_error",
              ...(geminiApiError.resetIn ? { resetIn: geminiApiError.resetIn } : {}),
              message: geminiApiError.message,
            },
          },
        );
      }
      if (c.status === "paused_by_owner") {
        if (m.workId) {
          workspaceMail.finished(
            m,
            turn.status,
            turn.status === "completed" ? completedMailFailureMeta : nonCompletedMailFailureMeta,
          );
        }
        notify(id);
        return;
      }
      if (m.workId && turn.status !== "completed") {
        workspaceMail.finished(m, turn.status, nonCompletedMailFailureMeta);
      }
      if (m.sender && !ownerContinuation && turn.status !== "completed") {
        patch(id, {
          status: "waiting_owner",
          error: isCyberPolicy
            ? hadExternalToolCalls === false
              ? "Mail turn was blocked by the OpenAI safety filter (cyberPolicy) before any external commands ran. Start a new session or temporarily switch models and retry the work item."
              : "Mail turn was blocked by the OpenAI safety filter (cyberPolicy). Check the receipt before continuing; when retrying, start a new session or temporarily switch models."
            : geminiFailedThirdPartyQuota
              ? formatGeminiApiInterruptionReason(geminiFailedThirdPartyQuota)
              : "Mail turn was interrupted or failed. Check the receipt and outcome before retrying.",
        });
        return;
      }
      if (turn.status === "completed") {
        // Execution outcome is durable independently of charter metadata updates.
        if (m.workId) workspaceMail.finished(m, "completed", completedMailFailureMeta);
        // G164-R2-12: Finalize standalone/cross-project incoming Work ONLY after workspaceMail.finished commits status='completed'!
        const finalizeConfirmedWork = () => {
          try {
            const convAfter = store.get(id);
            const laneSpecAfter =
              convAfter.entity || convAfter.entityId
                ? findEntitySpec(entities(cfg), convAfter)
                : undefined;
            if (!m.workId || !!m.taskId) {
              const ownerTaskId = m.taskId || convAfter.activeTaskId;
              if (ownerTaskId) {
                let finishedOwner: ReturnType<typeof workspaceMail.get> | undefined;
                try {
                  finishedOwner = workspaceMail.get(ownerTaskId);
                } catch {}
                if (
                  finishedOwner &&
                  finishedOwner.origin === "chat" &&
                  finishedOwner.status === "completed"
                ) {
                  finalizeTaskWorkDir(cfg, convAfter.project, finishedOwner.id, laneSpecAfter);
                }
              }
            }
            if (m.workId) {
              let finishedIncoming: ReturnType<typeof workspaceMail.get> | undefined;
              try {
                finishedIncoming = workspaceMail.get(m.workId);
              } catch {}
              if (finishedIncoming && finishedIncoming.status === "completed") {
                const sharedKey = resolveSharedWorkTaskKey({
                  conversationProject: convAfter.project,
                  activeTaskId: convAfter.activeTaskId,
                  incomingWork: finishedIncoming,
                  getWorkById: (wid) => {
                    try {
                      return workspaceMail.get(wid);
                    } catch {
                      return null;
                    }
                  },
                  getConversationProject: (cid) => {
                    try {
                      return store.get(cid).project;
                    } catch {
                      return null;
                    }
                  },
                });
                if (sharedKey === finishedIncoming.id) {
                  finalizeTaskWorkDir(cfg, convAfter.project, sharedKey, laneSpecAfter);
                }
              }
            }
          } catch {}
        };
        if (store.get(id).status === "paused_by_owner") {
          finalizeConfirmedWork();
          return;
        }
        // A crash must preserve either the pending native completion or its whole
        // final disposition, including a single queued owner continuation.
        store.transaction(() => {
          const currentTask = store.get(id).activeTaskId;
          const currentState = store.get(id),
            currentInput = store.activeInput(id);
          if (
            currentState.status === "paused_by_owner" ||
            currentState.nativeId !== c.nativeId ||
            (m.taskId && currentTask && currentTask !== m.taskId) ||
            (currentInput && currentInput.id !== m.id)
          ) {
            store.patchMessage(m.id, { completionPending: false });
            return;
          }
          patch(id, { status: "completed", error: null, transientAttempts: 0 });
          // Mail must not inherit a dormant owner goal through the fallback pointer.
          // Preserve an explicit owner task binding if a legacy input carries both.
          const ownerTask = m.workId && !m.taskId ? undefined : ownerTasks.current(id);
          // TASK_DISPOSITION_MANAGED_FINAL: final state, decision and queue share one commit.
          // G107: ordinary root kind='self_continue' is permanently closed; only verified
          // manualParentWake and explicit handover_resume may schedule a root continuation.
          if (ownerTasks.disposition.managed(ownerTask)) {
            ownerTasks.finished(id, m.id, turn.status);
            store.patchMessage(m.id, { completionPending: false });
            ownerTasks.disposition.final(id, m.id, turn.id, {
              suppressAutoContinue: hadInFlightOwnerSteer,
              emptyFinalResponse,
              fromReconcile: finishOptions?.fromReconcile === true,
              ...(geminiApiError ? { geminiApiError } : {}),
            });
            return;
          }
          if (ownerTask?.status === "waiting_children") patch(id, { status: "waiting_children" });
          else if (ownerTask?.status === "waiting_owner") {
            // The owner may have answered while this turn was still running. A
            // successful final must drain that receipt without requiring another
            // POST to clear waiting_owner. This is after RUN binding/owner-pause
            // checks; it never releases uncertain work or after-task instructions.
            const queued = nextQueued(store, id);
            const answered =
              !m.workId &&
              queued?.role === "user" &&
              !queued.sender &&
              !queued.purpose &&
              !queued.workId;
            patch(id, {
              status: answered ? "idle" : "waiting_owner",
              error: answered ? null : ownerTask.reason,
            });
          }
          store.patchMessage(m.id, { completionPending: false });
        });
        finalizeConfirmedWork();
        triggerPump(id);
      } else if (turn.status === "interrupted") {
        if (interruptedByInput(store, id, turn.id)) {
          patch(id, { status: "idle", error: null });
          triggerPump(id);
        } else patch(id, { status: "paused_by_owner" });
      } else {
        const task = m.workId ? workspaceMail.get(m.workId) : ownerTasks.current(id);
        if (task?.progressGuard?.blocked) {
          patch(id, { status: "waiting_owner", error: task.progressGuard.blocked, retryAt: null });
          return;
        }
        if (geminiFailedThirdPartyQuota) {
          // Third-party model limits (e.g. 5-hour Claude bucket inside Antigravity)
          // must NOT block the shared .gemini profile quota used by native Gemini models.
          patch(id, {
            status: "waiting_owner",
            retryAt: null,
            error: formatGeminiApiInterruptionReason(geminiFailedThirdPartyQuota),
          });
          return;
        }
        const kind = classifyFailure(turn.error);
        if (kind === "quota" || kind === "auth" || kind === "transient") {
          const prior = store.profileState(c.profile);
          const profile = conversationProfile(c);
          const quota = profile
            ? evaluateWindows(capacity.account(profile).windows, c.engine, c.model)
            : quotaCache(cfg.testMode ? "" : undefined)[c.profile];
          if (kind === "quota")
            store.setProfileState(c.profile, {
              ...prior,
              blockedUntil: Math.max(
                Date.now() + 60000,
                quota?.blockedUntil || prior.resetAt || Date.now() + 300000,
              ),
              reason: "quota",
              quotaFailedAt: Date.now(),
            });
          if (kind === "auth")
            store.setProfileState(c.profile, {
              ...prior,
              authError: true,
              reason: "auth",
            });
          const attempts =
            Number(store.get(id).transientAttempts || 0) + (kind === "transient" ? 1 : 0);
          if (kind === "transient") {
            patch(id, { transientAttempts: attempts });
            const failureLimit = task ? workspaceMail.limits(task).maxFailures : 4;
            if (failureLimit && attempts >= failureLimit) {
              patch(id, {
                status: "failed",
                error: "Repeated network errors: " + (turn.error?.message || ""),
              });
              return;
            }
          }
          patch(id, {
            status: kind === "quota" ? "waiting_quota" : "retry_wait",
            retryAt: new Date(
              Date.now() + (kind === "transient" ? 15000 * attempts : 1000),
            ).toISOString(),
            error: turn.error?.message || kind,
          });
          event(
            id,
            "retry",
            kind === "quota"
              ? "Waiting for an available account"
              : kind === "auth"
                ? "Profile requires login"
                : "Retrying after network error",
            { kind },
          );
        } else
          patch(id, {
            status: "failed",
            error: turn.error?.message || "Engine did not complete the action",
          });
      }
    } finally {
      if (turnExternalTools.get(id)?.inputId === m.id) {
        turnExternalTools.delete(id);
      }
      lanes.clearAssignment(id);
      lanes.setFinishing(id, false);

      if (store.get(id).status === "completed") triggerPump(id);
      setImmediate(() => void ctx.dispatch.workspaceTick());
    }
  }

  function onEvent(id: string, method: string, p: any, timingIdentity?: ExecutionBinding) {
    const current = store.get(id);
    if (method === "cohavero/nativeChild") {
      if (observeNativeChild(store, workspaceMail, current, p)) {
        notify(id);
        setImmediate(() => void ctx.dispatch.workspaceTick());
      }
      return;
    }
    let geminiOccurrence: ReturnType<typeof recordGeminiObservation> | undefined;
    if (current.engine === "gemini" && ["gemini/acp", "gemini/result"].includes(method) && store.canonical) {
      geminiOccurrence = recordGeminiObservation(
        store.canonical.history,
        store.canonical.ensureConversation(current),
        method,
        p,
      );
      if (!geminiOccurrence.inserted || method === "gemini/acp") return;
    }
    if (
      (current.engine === "codex" && method.startsWith("thread/tokenUsage")) ||
      (current.engine === "gemini" && method === "gemini/result") ||
      (current.engine === "claude" && method === "claude/result")
    ) {
      const occurrence = geminiOccurrence
        ? { namespace: "native:gemini:usage", id: geminiOccurrence.ref.id }
        : { namespace: "native:usage", id: randomUUID() };
      const observedAt = new Date().toISOString();
      const captured = captureNativeUsage(current.engine, method, p, occurrence, observedAt);
      if (store.canonical) {
        recordNativeUsage(
          store.canonical.history,
          store.canonical.ensureConversation(current),
          captured,
          current.model,
        );
        notify(id);
      } else event(id, "native", method, { nativeUsage: captured });
      return; // Observational capture only; never changes lifecycle, outcome, admission, or native state.
    }
    if (method === "model/rerouted") {
      store.executionSettings.rerouted(id, p, timingIdentity);
      syncTurnModelSignatures(id, p?.turnId);
      notify(id);
    }
    const rootEvent =
      !["codex", "gemini"].includes(current.engine) ||
      (!!current.nativeId && p?.threadId === current.nativeId);
    if (current.engine === "codex") {
      const connection = networkRecovery.observe(id, current.nativeId, method, p);
      if (connection) {
        if (connection === "disconnected" && current.status === "running")
          patch(id, {
            error: "Model connection lost. Codex is reconnecting; task preserved.",
          });
        else if (
          connection === "restored" &&
          /^(Model connection lost|Connection recovery waiting)/.test(current.error || "")
        )
          patch(id, { error: null });
        event(
          id,
          "recovery",
          connection === "disconnected"
            ? "Model connection lost; Codex is reconnecting"
            : "Model connection restored",
          { turnId: p.turnId },
        );
      }
    }
    const messageScope = (): Partial<Message> => {
      const input = store.activeInput(id, p.turnId || "");
      const kind =
        !["codex", "gemini"].includes(current.engine) || p.threadId === current.nativeId
          ? "primary"
          : p.threadId
            ? "child"
            : undefined;
      return {
        taskId: input?.taskId || input?.workId,
        nativeTurnId: p.turnId || null,
        ...(current.engine === "gemini" &&
        input?.turnIdentity &&
        input.turnIdentity.adapterTurnId === p.turnId
          ? { turnIdentity: input.turnIdentity }
          : {}),
        authorKind: kind,
        authorPath: p.agentPath,
      };
    };
    if (method === "item/agentMessage/delta") {
      const mid = "native-" + p.itemId;
      const coalescer = streamingDeltas ?? null;
      const bufferedEntry = coalescer?.peek(mid);
      const old = bufferedEntry === undefined ? store.message(mid) : null;
      const prevText = bufferedEntry?.text ?? old?.text ?? "";
      const prevModelSignature = bufferedEntry?.patch?.modelSignature ?? old?.modelSignature;
      const nextText = typeof p.replaceText === "string" ? p.replaceText : prevText + (p.delta || "");
      const scope = messageScope();
      const extraPatch: Partial<Message> = {
        ...scope,
        ...(p.turnProgress
          ? { turnProgress: true }
          : scope.authorKind !== "child"
            ? { modelSignature: buildTurnModelSignature(current, p.turnId, prevModelSignature) }
            : {}),
      };
      const nextStatus = p.turnProgress ? "commentary" : "streaming";
      if (coalescer) {
        coalescer.push({ chatId: id, messageId: mid, text: nextText, status: nextStatus, patch: extraPatch });
      } else {
        store.reply(id, mid, nextText, nextStatus, extraPatch, { draft: true });
        notify(id);
      }
      return;
    }
    if (method === "gemini/tool") {
      if (
        p.payload?.sessionUpdate === "tool_call" ||
        p.payload?.sessionUpdate === "tool_call_update"
      ) {
        markTurnExternalTool(id, p?.turnId, rootEvent);
        try {
          const active = store.activeInput(id, p.turnId || "");
          const spec = current.entity ? findEntitySpec(entities(cfg), current) : undefined;
          const runAlloc = (lanes.getAgent(id) as any)?.laneRunAllocation;
          const activeRunPaths = [runAlloc?.runTempDir, runAlloc?.runScratchDir].filter(Boolean) as string[];
          observeToolFileWrites(cfg, current, method, p, {
            spec,
            taskId: active?.taskId ?? current.activeTaskId ?? null,
            workId: active?.workId ?? null,
            activeRunPaths,
          });
        } catch {}
      }
      if (
        p.payload?.sessionUpdate === "tool_call_update" &&
        ["completed", "failed", "error"].includes(p.status)
      ) {
        event(id, "tool", p.title || p.payload?.name || "Gemini tool", p.payload);
      }
      return;
    }
    if (method === "item/started") {
      if (isExternalToolItemType(p?.item?.type)) {
        markTurnExternalTool(id, p?.turnId, rootEvent);
      }
      return;
    }
    if (method === "item/completed") {
      const i = p.item;
      if (i.type === "agentMessage") {
        const mid = "native-" + i.id;
        const coalescer = streamingDeltas ?? null;
        const buffered = coalescer?.latestText(mid);
        if (i.phase === "commentary") {
          event(id, "progress", "Progress", { text: i.text });
          store.reply(
            id,
            mid,
            i.text || buffered || store.message(mid)?.text || "",
            "commentary",
            { ...messageScope(), ...(i.turnProgress ? { turnProgress: true } : {}) },
          );
          coalescer?.discard(mid);
          notify(id);
        } else {
          const old = store.message(mid);
          const scope = messageScope();
          store.reply(id, mid, i.text || "", "completed", {
            ...scope,
            ...(scope.authorKind !== "child"
              ? { modelSignature: buildTurnModelSignature(store.get(id), p.turnId, old?.modelSignature) }
              : {}),
          });
          coalescer?.discard(mid);
          notify(id);
        }
        return;
      }
      if (i.type === "userMessage") {
        if (!rootEvent) return;
        store.executionTiming.bind(id, p.threadId, p.turnId, i.clientId, timingIdentity);
        const message = i.clientId && store.message(i.clientId);
        if (message && message.conversationId === id) {
          const turnAlreadyFinished =
            !!message.steerTurnFinished &&
            (!message.nativeTurnId || message.nativeTurnId === p.turnId);
          // G163: Confirmed owner steer is an in-turn refinement within the same authorized task;
          // settle delivery status without revoking continuationAuth or resetting autoContinue.
          store.patchMessage(i.clientId, {
            status:
              message.status === "steered_completed"
                ? "steered_completed"
                : ["steering", "steer_uncertain", "steered"].includes(message.status)
                  ? turnAlreadyFinished
                    ? "steered_completed"
                    : "steered"
                  : "accepted",
            nativeTurnId: p.turnId,
          });
        }
        return;
      }
      if (isExternalToolItemType(i.type)) {
        markTurnExternalTool(id, p?.turnId, rootEvent);
      }
      if (i.type === "fileChange" || i.type === "toolCall" || i.type === "toolResult") {
        try {
          const active = store.activeInput(id, p.turnId || "");
          const spec = current.entity ? findEntitySpec(entities(cfg), current) : undefined;
          const runAlloc = (lanes.getAgent(id) as any)?.laneRunAllocation;
          const activeRunPaths = [runAlloc?.runTempDir, runAlloc?.runScratchDir].filter(Boolean) as string[];
          observeToolFileWrites(cfg, current, method, p, {
            spec,
            taskId: active?.taskId ?? current.activeTaskId ?? null,
            workId: active?.workId ?? null,
            activeRunPaths,
          });
        } catch {}
      }
      event(id, "tool", i.type === "commandExecution" ? "Command" : i.type, i);
      return;
    }
    if (method === "turn/started") {
      if (!rootEvent) return;
      const c = store.get(id);
      store.executionTiming.started(id, p.threadId, p.turn, timingIdentity);
      const turnId = p.turn?.id;
      const stalePriorTurn =
        !!turnId &&
        (c.executionBinding?.previousTurnId === turnId ||
          (c.currentExecution?.turnId === turnId && c.currentExecution?.phase === "finished") ||
          !!store.db
            .prepare(
              `SELECT 1 FROM message_journal WHERE conversation_id=? AND json_extract(data,'$.nativeTurnId')=? AND json_extract(data,'$.role') IN ('user','system') AND json_extract(data,'$.status') IN ('completed','interrupted','failed','cancelled') LIMIT 1`,
            )
            .get(id, turnId));
      if (stalePriorTurn) return;
      const ownedByAny =
        !!turnId &&
        !!store.db
          .prepare(
            `SELECT 1 FROM message_journal WHERE conversation_id=? AND json_extract(data,'$.nativeTurnId')=? AND json_extract(data,'$.role') IN ('user','system') LIMIT 1`,
          )
          .get(id, turnId);
      const pendingList = store.pendingInputMetadata(id, false);
      const pending =
        (turnId ? pendingList.find((m) => m.status === "sending" && m.nativeTurnId === turnId) : undefined) ??
        (ownedByAny ? undefined : pendingList.find((m) => m.status === "sending" && !m.nativeTurnId));
      if (pending) {
        store.patchMessage(pending.id, {
          nativeTurnId: p.turn.id,
          status: "accepted",
        });
        trackTurnStart(id, pending.id, turnId);
      } else if (turnId) {
        const matchedAccepted = pendingList.find((m) => m.status === "accepted" && m.nativeTurnId === turnId);
        if (matchedAccepted) trackTurnStart(id, matchedAccepted.id, turnId);
      }
      if (c.status !== "paused_by_owner") patch(id, { status: "running" });
      return;
    }
    if (method === "turn/completed") {
      if (!rootEvent) return;
      void finish(id, p.turn, timingIdentity).catch(
        (e) =>
          store.get(id).status !== "paused_by_owner" &&
          patch(id, { status: "failed", error: e.message }),
      );
      return;
    }
    if (method === "error") {
      event(id, "error", "Engine error", p);
      return;
    }
    if (method === "gemini/tool_heartbeat") {
      event(id, "native", method, p);
      return;
    }
    if (method === "gemini/silence_timeout") {
      event(id, "native", method, p);
      event(id, "recovery", "Gemini silence timeout exceeded", {
        ...p,
        reason: formatGeminiSilenceTimeoutNotice(p),
      });
      return;
    }
    if (method === "account/rateLimits/updated") {
      const c = store.get(id);
      capacity.observe(c.profile, p);
      const rate = p.rateLimits || p;
      const windows = [rate.primary, rate.secondary].filter(Boolean);
      const exhausted = windows.filter((w: any) => w.usedPercent >= 100);
      const prior = store.profileState(c.profile);
      const resetAt = exhausted.length
        ? Math.max(...exhausted.map((w: any) => (w.resetsAt || 0) * 1000))
        : 0;
      store.setProfileState(c.profile, {
        ...prior,
        rateLimits: rate,
        resetAt,
        updatedAt: new Date().toISOString(),
      });
      notify("", false, true);
      return;
    }
    if (method === "process/log") {
      if (p.text?.trim()) event(id, "log", "Engine log", p);
      return;
    }
    if (method.startsWith("item/") && /(?:delta|Delta)$/.test(method)) return;
    if (
      /^(item\/started|item\/commandExecution\/terminalInteraction|item\/mcpToolCall\/progress|item\/reasoning\/summaryPartAdded|thread\/status|thread\/tokenUsage|thread\/readState\/changed|skills\/changed|account\/rateLimits|turn\/diff\/updated|turn\/moderationMetadata)/.test(
        method,
      )
    )
      return;
    event(id, "native", method, p);
  }

  async function pump(id: string, forceQuotaCheck = false) {
    if (state.shuttingDown) return;
    if (lanes.isPumping(id) || lanes.isFinishing(id) || lanes.isChanging(id)) return;
    reconcileRetiredSelfContinue(store, id);
    if (
      reconcileRetiredParentWake(store, workspaceMail, id, {
        isConversationBusy: (cid) => lanes.isRuntimeBusy(cid),
      }).length > 0
    ) {
      notify(id, true);
    }
    const c = store.get(id);
    const m = nextQueued(store, id);
    if (!m || !store.inputDispatchAllowed(m)) return;
    const incoming = !!m.workId || m.purpose === "dispatcher_bootstrap";
    const quotaRetry = incoming && c.status === "waiting_quota";
    if (quotaRetry && !forceQuotaCheck && c.retryAt && Date.parse(c.retryAt) > Date.now()) return;
    const stopBlocked = (chat: Conversation) =>
      chat.status === "paused_by_owner" || !!chat.ownerStop?.stopped || isProjectStopped(chat);
    const releaseStoppedQueuedInput = (cid: string, msg: Message) => {
      const requeued =
        !!msg.workId &&
        store.message(msg.id)?.status === "queued" &&
        workspaceMail.requeueUnstartedDispatched(msg.workId, msg.id);
      const stoppedChat = store.get(cid);
      if (stoppedChat.status !== "paused_by_owner") {
        patch(cid, {
          status: stoppedChat.ownerStop?.stopped ? "paused_by_owner" : "idle",
          error: null,
          retryAt: null,
        });
      }
      if (requeued && !stopBlocked(store.get(cid))) {
        setImmediate(() => void ctx.dispatch.workspaceTick());
      }
    };
    if (incoming && !ctx.dispatch.incomingAdmission(id, m, false, false, undefined, false, quotaRetry).allowed) return;
    if (
      !incoming &&
      (stopBlocked(c) ||
        (typeof workspaceMail.blockingIncomingWorks === "function" &&
          workspaceMail.blockingIncomingWorks(id).length > 0) ||
        [
          "running",
          "waiting_owner",
          "waiting_quota",
          "retry_wait",
          "paused_by_owner",
          "reconciling",
          "failed",
        ].includes(c.status))
    )
      return;
    // TASK_DISPOSITION_BEFORE_SEND: the receipt is checked before asynchronous startup.
    if (!ownerTasks.disposition.beforeSend(store.get(id), m)) return;
    if (ctx.dispatch.dispatchHeld(c, m)) return;
    lanes.setPumping(id, true);
    const pumpToken = Symbol("pump");
    lanes.setPumpAttempt(id, { token: pumpToken, inputId: m.id });
    let rollbackNotSubmitted: (() => boolean) | undefined;
    try {
      const profile = conversationProfile(c);
      const observed = profile
        ? evaluateWindows(capacity.account(profile).windows, c.engine, c.model)
        : null;
      // An explicit owner message (or an authorized continuation of the owner's active task)
      // may use its chosen account even when monitoring is unavailable.
      // Background colleague work and confirmed quota exhaustion use the selected pool and reservations.
      const isBackgroundSystemTurn = m.role === "system" && !m.selfContinue && !m.taskDispatch;
      if (isBackgroundSystemTurn || (observed?.blockedUntil || 0) > Date.now()) {
        const holdWaitingQuota = (reason: string, retryAtMs?: number) => {
          if (
            forceQuotaCheck &&
            c.status === "waiting_quota" &&
            c.error === reason &&
            c.retryAt &&
            Date.parse(c.retryAt) > Date.now()
          ) {
            return;
          }
          patch(id, {
            status: "waiting_quota",
            retryAt: new Date(retryAtMs || Date.now() + 60000).toISOString(),
            error: reason,
          });
        };
        const choice = ctx.dispatch.accountChoice(c, isBackgroundSystemTurn);
        if (!choice.profile) {
          holdWaitingQuota(choice.reason, choice.retryAt);
          return;
        }
        lanes.setAssignment(id, choice.profile);
        patch(id, { status: "queued", error: null, retryAt: null });
        if (choice.profile !== c.profile) await ctx.accountOps.switchProfile(id, choice.profile);
      } else {
        lanes.setAssignment(id, c.profile);
        patch(id, { status: "queued", error: null, retryAt: null });
      }
      const agent = await ctx.pool.ensureAgent(
        id,
        isExplicitlyAdmittedManualInput(store.get(id), m) || isDirectOwnerInput(m) ? m.id : undefined,
        { refreshHarness: true },
      );
      if (state.shuttingDown) return;
      if (stopBlocked(store.get(id))) {
        releaseStoppedQueuedInput(id, m);
        return;
      }
      if (incoming && !ctx.dispatch.incomingAdmission(id, m, true).allowed) return;
      if (agent instanceof CodexAgent) {
        Object.assign(agent.conversation, store.get(id));
        await agent.prepareSpeed();
        if (state.shuttingDown) return;
        if (stopBlocked(store.get(id))) {
          releaseStoppedQueuedInput(id, m);
          return;
        }
        if (incoming && !ctx.dispatch.incomingAdmission(id, m, true).allowed) return;
      }
      if (agent instanceof GeminiAgent || agent instanceof ClaudeAgent)
        Object.assign(agent.conversation, store.get(id));
      if (
        store.message(m.id)?.status === "cancelled" ||
        (m.workId && workspaceMail.get(m.workId).status === "cancelled")
      ) {
        patch(id, { status: "idle", error: null, retryAt: null });
        if (nextQueued(store, id)) triggerPump(id);
        return;
      }
      if (ctx.dispatch.dispatchHeld(store.get(id), m)) {
        patch(id, {
          status: "waiting_quota",
          retryAt: new Date(Date.now() + 60000).toISOString(),
          error: "Auto-dispatch paused by owner",
        });
        return;
      }
      // An urgent input can arrive while account/worker startup is awaiting I/O.
      // Re-select before accepting any input into the native turn.
      if (!store.inputDispatchAllowed(store.message(m.id)!) || nextQueued(store, id)?.id !== m.id) {
        patch(id, { status: "idle", error: null });
        triggerPump(id);
        return;
      }
      const outgoing = m;
      let attachments: ReturnType<typeof materializeAttachment>[];
      try {
        attachments = m.attachments.map((x) => materializeAttachment(store.attachment(x)));
      } catch (error: any) {
        if (error?.permanentPreSubmitRejection === true) throw new CodexTurnNotSubmitted(error);
        throw error;
      }
      if (!store.inputDispatchAllowed(store.message(m.id)!)) return;
      // Recheck Stop and the same receipt after account/agent startup and before native effects.
      if (stopBlocked(store.get(id))) {
        releaseStoppedQueuedInput(id, m);
        return;
      }
      if (!ownerTasks.disposition.beforeSend(store.get(id), m)) return;
      if (incoming && !ctx.dispatch.incomingAdmission(id, m, true).allowed) return;
      rollbackNotSubmitted = store.transaction(() => {
        const before = readPreSendSnapshot(store, id, m);
        // TASK_DISPOSITION_BEGIN_SEND: ambiguous native delivery cannot be replayed.
        ownerTasks.disposition.beginSend(store.get(id), m);
        store.patchMessage(m.id, { status: "sending" });
        store.executionTiming.begin(id, m.id);
        store.executionSettings.beginDispatch(id);
        ownerTasks.bind(id, m.id);
        workspaceMail.started(m);
        patch(id, { status: "running" });
        const after = readPreSendSnapshot(store, id, m);
        return () => {
          const rolled = rollbackPreSendTransition(store, before, after);
          if (rolled) workspaceMail.onWorkChanged?.([id]);
          return rolled;
        };
      });
      const freshConvForTurn = store.get(id);
      Object.assign(
        (agent as any).conversation || (agent as any).c || {},
        freshConvForTurn,
        // Scope this delivery's instructions without changing the saved owner goal.
        { dispatchActivation: !!m.workId || !!freshConvForTurn.dispatchActivation },
      );
      // G164-13: Supply fresh per-turn AI_TASK_WORK / AI_LANE_SCRATCH / honest TEMP status
      // via each engine's supported native instruction channel without restarting the process.
      if (
        agent instanceof ClaudeAgent ||
        agent instanceof CodexAgent ||
        agent instanceof GeminiAgent
      ) {
        const laneSpec =
          freshConvForTurn.entity || freshConvForTurn.entityId
            ? findEntitySpec(entities(cfg), freshConvForTurn)
            : undefined;
        const incomingWork = m.workId ? workspaceMail.current(id) : undefined;
        const ownerTask = ownerTasks.current(id);
        const sharedTaskKey = resolveSharedWorkTaskKey({
          conversationProject: freshConvForTurn.project,
          activeTaskId: freshConvForTurn.activeTaskId,
          ownerTaskId: ownerTask?.id || m.taskId || null,
          incomingWork: incomingWork ?? null,
          getWorkById: (wid) => {
            try {
              return workspaceMail.get(wid);
            } catch {
              return null;
            }
          },
          getConversationProject: (cid) => {
            try {
              return store.get(cid).project;
            } catch {
              return null;
            }
          },
        });
        if (agent instanceof ClaudeAgent) {
          agent.buildTurnStorageNote = (alloc, fallbackReason) =>
            renderDynamicTurnStorageNote(
              cfg,
              freshConvForTurn,
              {
                sharedTaskKey,
                activeRun: alloc,
                routingFallbackReason:
                  fallbackReason && fallbackReason !== "test_mode_disabled"
                    ? fallbackReason
                    : null,
              },
              laneSpec,
            );
        } else {
          agent.turnStorageNote = renderDynamicTurnStorageNote(
            cfg,
            freshConvForTurn,
            {
              sharedTaskKey,
              activeRun: (agent as any).laneRunAllocation ?? null,
              routingFallbackReason: (agent as any).laneRunFallbackReason ?? null,
            },
            laneSpec,
          );
        }
      }
      const turn = await agent.send(outgoing, attachments);
      ownerTasks.disposition.nativeStarted(store.get(id), m, turn);
      const current = store.message(m.id)!;
      if (current.status === "sending")
        store.patchMessage(m.id, { status: "accepted", nativeTurnId: turn });
      notify(id);
    } catch (e: any) {
      // 102-P1-07: Never clobber conversation status if this pump attempt was superseded
      // or if input m already reached a terminal state or a newer successor input is active.
      const currentAttempt = lanes.getPumpAttempt(id);
      const liveMessage = store.message(m.id);
      const liveActiveInput = store.activeInput(id);
      if (e.geminiPrepareSuperseded) {
        if (
          currentAttempt?.token === pumpToken &&
          !liveActiveInput &&
          store.get(id).status !== "paused_by_owner"
        ) {
          patch(id, { status: "idle", error: null, retryAt: null });
          if (nextQueued(store, id)) triggerPump(id);
        }
        return;
      }
      if (e.geminiPrepareStopped && store.message(m.id)?.status !== "sending") {
        if (currentAttempt?.token === pumpToken && !liveActiveInput) {
          releaseStoppedQueuedInput(id, m);
        }
        return;
      }
      if (
        currentAttempt?.token !== pumpToken ||
        ["completed", "interrupted", "cancelled"].includes(liveMessage?.status || "") ||
        (liveActiveInput && liveActiveInput.id !== m.id)
      ) {
        return;
      }
      if (e.runBusy) {
        holdNativeWriter(id, e);
        return;
      }
      if (e.engineMaintenance) {
        patch(id, { status: "queued", error: null });
        return;
      }
      if (e instanceof CodexTurnNotSubmitted && (!rollbackNotSubmitted || rollbackNotSubmitted())) {
        const afterRollback = store.get(id);
        if (stopBlocked(afterRollback)) {
          releaseStoppedQueuedInput(id, m);
          return;
        }
        // Permanent pre-submit content/integrity rejections (e.g. invalid/oversized
        // Gemini image/attachment or corrupted materialized attachment) must not remain
        // queued at the head of the queue and block subsequent owner messages.
        if (e.permanentPreSubmitRejection) {
          if (store.message(m.id)?.status === "queued") {
            store.patchMessage(m.id, { status: "failed" });
          }
        }
        // workspaceTick wakes ordinary queued inputs periodically. An unsupported
        // preference needs an owner decision, not repeated model/list attempts.
        patch(id, { status: "waiting_owner", retryAt: null, error: e.message });
        event(
          id,
          "error",
          `${c.engine === "gemini" ? "Gemini" : c.engine === "claude" ? "Claude" : "Codex"} turn not submitted`,
          { message: e.message },
        );
        return;
      }
      if (store.get(id).status === "paused_by_owner") return;
      const uncertain = store.message(m.id)?.status === "sending";
      if (uncertain && m.workId) workspaceMail.finished(m, "uncertain");
      if (!c.agentLaneBinding && !uncertain && (e.modelUnavailable || classifyFailure(e) === "auth")) {
        store.setProfileState(store.get(id).profile, {
          ...store.profileState(store.get(id).profile),
          ...(e.modelUnavailable ? { modelUnavailable: c.model } : { authError: true }),
        });
        patch(id, {
          status: "retry_wait",
          retryAt: new Date(Date.now() + 1000).toISOString(),
          error: e.message,
        });
        return;
      }
      patch(id, {
        status: uncertain ? "reconciling" : "failed",
        error: e.message,
      });
      event(id, "error", "Failed to continue", { message: e.message });
    } finally {
      lanes.clearPumpAttempt(id, pumpToken);
      lanes.clearAssignment(id);
      lanes.setPumping(id, false);
      if (store.get(id).status === "completed") triggerPump(id);
    }
  }

  return {
    syncTurnModelSignatures,
    clearTurnTracking,
    finish,
    onEvent,
    pump,
  };
}
