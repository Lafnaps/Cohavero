import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { randomUUID } from "node:crypto";
import type { ContinuationMode, Conversation } from "./types.ts";
import {
  CommandRejectedError,
  tryAttachmentOrBusyRejection,
  ensureCommandRejected,
} from "./command-errors.ts";
import { assertLaneActionAllowed } from "./lane-action-guards.ts";
import type { ManagerContext } from "./manager-context.ts";
import { json } from "./http.ts";
import { localHostIdentity } from "./config.ts";
import { dataLimits } from "./data-limits.ts";
import { profiles, entities, bindingToken, requireLocalEntity } from "./catalog.ts";
import { sameLane } from "./lane-identity.ts";
import { bindUnboundEntityProfile, matchesCharterProfileFilter } from "./entity-session.ts";
import { existingEntityConversation } from "./web-only.ts";
import { profileCanAttempt } from "./gemini-profiles.ts";
import { geminiProfileBinding } from "./gemini-integration.ts";
import { CodexAgent } from "./codex.ts";
import { ownerInput, steerMessage } from "./owner-input.ts";
import { deliveryMode } from "./delivery.ts";
import { isLaneEffectivelyStopped } from "./owner-stop-store.ts";
import { attachmentName, receiveAttachment, sendAttachment, sendHtmlAttachmentPreview } from "./attachment-storage.ts";
import { contentDatabasePath } from "./storage-objects.ts";
import { sqliteStorageWritesEnabled } from "./content-storage.ts";
import { handleConversationReadRoute } from "./manager-conversation-read-routes.ts";
import { handleManagerChatControlRoute } from "./manager-chat-control-routes.ts";
import { withIncomingWorkCancellation } from "./manager-workspace-routes.ts";
import { resolveMessageOriginCode } from "./system-facts.ts";
import { handleManagerChatSettingsRoute } from "./manager-chat-settings-routes.ts";
import { assertNoHygieneBarrier } from "./hygiene-lock.ts";

/**
 * Main manager HTTP router for `/api/conversations*`, `/api/uploads`, and `/api/files/*`.
 * Delegates read, control, and settings sub-routes to focused domain route modules while
 * owning conversation creation, direct message/steer/override submission, and attachments.
 */
export async function handleManagerChatRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  parts: string[],
  ctx: ManagerContext,
): Promise<boolean> {
  const {
    cfg,
    store,
    workspaceMail,
    ownerTasks,
    ownerStops,
    geminiCliCatalog,
    lanes,
    body,
    assertNotChanging,
    isProjectStopped,
    ownerControlCommand,
    continuationStopRevision,
    notify,
    event,
    patch,
  } = ctx;
  const codexAgentClass = ctx.codexAgentClass ?? CodexAgent;

  if (req.method === "POST" && url.pathname === "/api/conversations") {
    assertNoHygieneBarrier(lanes);
    const data = await body(req);
    if (!["codex", "claude", "gemini"].includes(data.engine)) throw Error("Unknown engine");
    const p = profiles(cfg).find((x) => x.id === data.profile && x.engine === data.engine);
    if (!p && !cfg.testMode) throw new Error("Choose an existing profile");
    if (p && !profileCanAttempt(p) && !cfg.testMode)
      throw Error("Sign in to the selected account first");
    if (p?.local && data.model && data.model !== p.model)
      throw Error("For a local connection, choose its exact model ID");
    const spec = data.entity
      ? entities(cfg).find((x) => x.project === data.project && x.entity === data.entity)
      : undefined;
    if (data.entity && !spec) throw new Error("Entity not found");
    if (spec) requireLocalEntity(spec);
    const savedEngine = spec?.engines[data.engine as "codex" | "claude" | "gemini"];
    const unboundNewEngine = !!savedEngine && !savedEngine.profile && !savedEngine.sessionId;
    if (spec && savedEngine && savedEngine.profile !== data.profile && !unboundNewEngine)
      throw Object.assign(
        Error("Profile does not match the current entity charter; new chat was not created."),
        { status: 409, notAccepted: true },
      );
    if (spec && savedEngine && unboundNewEngine && p && !matchesCharterProfileFilter(p.id, savedEngine.filter))
      throw Object.assign(Error("Profile is excluded by the entity charter filter"), { status: 409, notAccepted: true });
    const geminiModelSelection =
      data.geminiModelSelection === undefined
        ? undefined
        : (() => {
            if (
              data.engine !== "gemini" ||
              !p ||
              data.model !== undefined ||
              data.effort !== undefined
            )
              throw Object.assign(Error("Use a Gemini variant separately from family/effort"), {
                status: 409,
                notAccepted: true,
              });
            return geminiCliCatalog.selection(
              geminiProfileBinding(cfg, { engine: "gemini", profile: p.id }),
              data.geminiModelSelection,
            );
          })();
    const selectedModel = String(
      data.model ||
        (p?.local
          ? p.model
          : spec?.engines[data.engine as "codex" | "claude" | "gemini"]?.model) ||
        p?.model ||
        "",
    );
    if (spec) {
      const owned = store
        .conversations()
        .find((x) => sameLane(x, spec) && lanes.isOwnedOrStarting(x.id));
      if (owned) {
        if (geminiModelSelection)
          throw Object.assign(
            Error("Chat already exists; select its Gemini variant in settings"),
            { status: 409, notAccepted: true },
          );
        if (
          owned.engine !== data.engine ||
          owned.profile !== p?.id ||
          owned.model !== selectedModel
        )
          throw Error("Entity is already open. Release its current chat first");
        json(res, 200, owned);
        return true;
      }
      const existing = existingEntityConversation(spec, data.engine, store.conversations());
      // Reopen only; do not rewrite historical profile/native/binding on read.
      if (existing) {
        if (geminiModelSelection)
          throw Object.assign(
            Error("Chat already exists; select its Gemini variant in settings"),
            { status: 409, notAccepted: true },
          );
        json(res, 200, existing);
        return true;
      }
    }
    const cwd = spec?.cwd || path.join(cfg.work, "sessions", randomUUID());
    if (!spec) fs.mkdirSync(cwd, { recursive: true });
    else if (!fs.existsSync(cwd))
      throw new Error("Entity working directory is not accessible on this host");
    const engine =
      data.engine === "gemini" ? "gemini" : data.engine === "claude" ? "claude" : "codex";
    let boundSpec = spec;
    if (spec && unboundNewEngine && p) {
      const bound = bindUnboundEntityProfile(cfg, spec, engine, p.id, selectedModel);
      boundSpec = bound.spec;
      if (bound.changed) ctx.projectCatalog?.refresh();
    }
    const c = (assertNoHygieneBarrier(lanes, {engine, profile: p?.id || "mock", sessionId: boundSpec?.engines[engine]?.sessionId || spec?.engines[engine]?.sessionId || null}), store.create({
      title: String(data.title || boundSpec?.title || "New chat").slice(0, 120),
      cwd,
      engine,
      profile: p?.id || "mock",
      model: selectedModel,
      geminiModelSelection,
      ...(geminiModelSelection
        ? { profileBinding: geminiProfileBinding(cfg, { engine: "gemini", profile: p!.id }) }
        : {}),
      canonicalBinding: boundSpec ? bindingToken(boundSpec, engine) : undefined,
      effort: String(data.effort || p?.effort || "medium"),
      pool: [p?.id || "mock"],
      project: spec?.project || "",
      entity: spec?.entity || "",
      ...(spec?.id ? { entityId: spec.id } : {}),
      nativeId: spec?.engines[engine].sessionId || null,
      bootstrap: `${cfg.ownerLanguage?.trim() ? `Reply in ${cfg.ownerLanguage.trim()}. ` : ""}This is a personal chat on ${localHostIdentity(cfg).localHostLabel}. Attached files are already saved locally. Do not start unrelated tasks. Detailed commands are hidden by the UI; report results, important errors, and questions.`,
      testSession: !spec,
    }));
    notify(c.id, true);
    json(res, 201, c);
    return true;
  }

  if (parts[1] === "conversations" && parts[2]) {
    const id = parts[2];
    const c = store.get(id);

    if (await handleConversationReadRoute(req, res, url, parts, c, ctx)) return true;

    if (req.method === "POST" && parts[3] === "messages") {
      const data = ownerInput(await body(req));
      const priorInput = store.message(String(data.id));
      const checkCancelAndSendGuard = (conv: Conversation, blockingCount: number, ignoreChanging = false) => {
        let historicalError: string | undefined;
        try {
          ctx.dispatch.assertCurrentEntity(conv);
        } catch (err: any) {
          historicalError = err?.message || "Conversation is no longer the current entity session";
        }
        assertLaneActionAllowed("cancel_and_send", {
          historicalError,
          busy: lanes.isBusy(id, { includeRequests: true, ignoreChanging }),
          conversationStatus: conv.status,
          stopped: isLaneEffectivelyStopped(store.db, conv),
          blockingIncomingCount: blockingCount,
        });
      };
      if (!priorInput) {
        // 116-V5-P1-01: Known-new ID refusal while lane is changing throws CommandRejectedError('BUSY', ..., 409);
        // already-accepted IDs bypass this check to preserve exact duplicate idempotency.
        try {
          assertNotChanging(id);
        } catch (err) {
          throw ensureCommandRejected(
            err,
            "BUSY",
            "Session is updating settings or releasing; wait for it to finish",
            409,
          );
        }
        // 116-V4-P1-01: Early charter-drift refusal throws CommandRejectedError('HISTORICAL_CONVERSATION', ..., 409).
        try {
          ctx.dispatch.assertCurrentEntity(store.get(id));
        } catch (err) {
          throw ensureCommandRejected(
            err,
            "HISTORICAL_CONVERSATION",
            "Conversation is no longer the current entity session",
            409,
          );
        }
      }
      if (!String(data.text || "").trim() && !data.attachments?.length)
        // 116-V6-P2-02: Explicit machine code on empty-message validation refusal.
        throw new CommandRejectedError("EMPTY_INPUT", "Add a message or file", 400);
      const mode = deliveryMode(data.mode);
      const readBlockingIncoming = () => workspaceMail.blockingIncomingWorks(id).filter(
        (w) => w.origin !== "chat" && w.conversationId === id && ["uncertain", "waiting_owner"].includes(w.status),
      );
      const blockingIncoming = !priorInput ? readBlockingIncoming() : [];
      const overrideIncoming = !priorInput ? data.overrideIncomingWork : undefined;
      const targetBlocking = overrideIncoming && blockingIncoming.find((w) => w.id === overrideIncoming.workId);
      if (blockingIncoming.length > 0 && !overrideIncoming)
        throw new CommandRejectedError(
          "INCOMING_WORK_UNCONFIRMED",
          "Message not sent: the previous assignment turn is still unconfirmed or waiting for owner decision. Inspect or cancel that assignment before sending a new message.",
          409,
        );
      if (overrideIncoming) {
        const freshPreOverride = store.get(id);
        if (data.mode === "steer") {
          throw new CommandRejectedError(
            "STEER_NOT_ALLOWED_WITH_OVERRIDE",
            "Steer mode is not available while overriding an incoming assignment.",
            400,
          );
        }
        checkCancelAndSendGuard(freshPreOverride, blockingIncoming.length);
        for (const aid of Array.isArray(data.attachments) ? data.attachments : []) {
          const attId = String(aid);
          try {
            store.attachment(attId);
          } catch (err) {
            const rejected = tryAttachmentOrBusyRejection(err, attId);
            if (rejected) throw rejected;
            throw err;
          }
        }
        if (
          !targetBlocking ||
          (overrideIncoming.expectedUpdatedAt !== undefined &&
            targetBlocking.updatedAt !== overrideIncoming.expectedUpdatedAt)
        ) {
          throw new CommandRejectedError(
            "INCOMING_WORK_CHANGED",
            "Incoming assignment status changed. Refresh the state and send the message again.",
            409,
          );
        }
      }
      const activeAgent = lanes.getAgent(id);
      const priorIsSteer =
        !!priorInput &&
        (priorInput.status.startsWith("steer") ||
          (priorInput.conversationId === id &&
            priorInput.status === "cancelled" &&
            !!priorInput.steerRefusalError));
      if (
        priorIsSteer ||
        (!priorInput &&
          mode === "immediate" &&
          (data.mode === "steer" || (c.engine === "codex" && c.status === "running")))
      ) {
        if (!priorInput) {
          const freshChat = store.get(id);
          if (
            isProjectStopped(freshChat) ||
            freshChat.ownerStop?.stopped ||
            freshChat.status === "paused_by_owner"
          ) {
            json(res, 409, {
              error:
                "Lane or project stopped by owner; steering the current turn is not available",
              code: "STOPPED",
              notAccepted: true,
            });
            return true;
          }
          const agent = lanes.getAgent(id);
          if (
            !(agent instanceof codexAgentClass) ||
            freshChat.status !== "running" ||
            !data.expectedTurnId ||
            agent.turnId !== data.expectedTurnId ||
            lanes.hasPendingRequests(id)
          ) {
            json(res, 409, {
              error:
                "Steering the current turn is not available right now; refresh state or queue the message",
              code: "STEER_UNAVAILABLE",
              notAccepted: true,
            });
            return true;
          }
        }
        const result = await steerMessage(store, id, data, (m, a, turn) =>
          (lanes.getAgent(id) as CodexAgent).steer(m, a, turn),
        );
        const input = store.activeInput(id);
        const taskId = input?.taskId || input?.workId || c.activeTaskId;
        if (!result.duplicate) {
          // G163: Confirmed owner steer is an in-turn refinement within the same authorized task;
          // it preserves continuationAuth and autoContinue (only Stop/new standalone owner input revokes).
          store.transaction(() => {
            if (taskId) store.patchMessage(data.id, { taskId });
            if (data.expectedTurnId) {
              for (const q of store.queuedMessageMetadata(id)) {
                const td = q.taskDispatch;
                if (
                  q.status === "queued" &&
                  resolveMessageOriginCode(q, store.db) === "task_continuation" &&
                  td &&
                  td.sourceTurnId === data.expectedTurnId
                ) {
                  store.patchMessage(q.id, {
                    status: "cancelled",
                    taskDispatch: { ...td, state: "cancelled" },
                  });
                }
              }
            }
          });
        }
        notify(id);
        json(res, 202, result);
        return true;
      }
      const activeInput = store.activeInput(id);
      const interruptTurnId =
        mode === "immediate" && c.status === "running" ? activeInput?.nativeTurnId : undefined;
      if (!priorInput && mode === "immediate" && c.status === "running") {
        if (lanes.hasPendingRequests(id)) {
          json(res, 409, {
            error:
              "Answer the engine prompt before sending immediately, or choose After step. Message was not sent.",
            code: "IMMEDIATE_SEND_BLOCKED",
            notAccepted: true,
          });
          return true;
        }
        if (!activeAgent) {
          json(res, 409, {
            error: "Wait for the engine to connect or choose After step. Message was not sent.",
            code: "IMMEDIATE_SEND_BLOCKED",
            notAccepted: true,
          });
          return true;
        }
        if (!interruptTurnId) {
          json(res, 409, {
            error:
              "Current turn is still waiting for the first model response; choose After step to queue the message without waiting. Message was not sent.",
            code: "IMMEDIATE_SEND_BLOCKED",
            notAccepted: true,
          });
          return true;
        }
      }
      if (
        data.continuationMode !== undefined &&
        data.continuationMode !== "continue" &&
        data.continuationMode !== "single_step"
      ) {
        json(res, 400, {
          error: "Invalid task continuation mode (allowed: continue or single_step)",
          code: "CONTINUATION_MODE_INVALID",
          notAccepted: true,
        });
        return true;
      }
      const continuationMode: ContinuationMode = data.continuationMode ?? "single_step";
      let cancelledParentConversationId: string | null = null;
      const enqueueAndBind = (ignoreChanging = false) => {
        if (overrideIncoming) {
          const freshForOverride = store.get(id);
          checkCancelAndSendGuard(freshForOverride, readBlockingIncoming().length, ignoreChanging);
          const cancelled = workspaceMail.cancelForOwnerOverride(overrideIncoming.workId, id, {
            expectedUpdatedAt: overrideIncoming.expectedUpdatedAt,
            reason: "Cancelled by owner: lane switched to a new task in chat",
            requireSingleBlocker: true,
            assertConversationInactive: (cid) => {
              if (lanes.isBusy(cid, { includeRequests: true, ignoreChanging })) {
                throw new CommandRejectedError(
                  "BUSY",
                  "Task is still running; stop the worker in chat first",
                  409,
                );
              }
            },
          });
          cancelledParentConversationId = cancelled.parentConversationId;
        }
        let accepted: ReturnType<typeof store.enqueue>;
        try {
          accepted = store.enqueue(
            id,
            data.id,
            String(data.text || ""),
            Array.isArray(data.attachments) ? data.attachments : [],
            { deliveryMode: mode, interruptTurnId: interruptTurnId || undefined },
          );
        } catch (err) {
          const rejected = tryAttachmentOrBusyRejection(err);
          if (rejected) throw rejected;
          throw err;
        }
        if (!accepted.duplicate) {
          store.patchMessage(accepted.message.id, { continuationMode });
          for (const q of store.queuedMessages(id)) {
            if (q.taskDispatch || q.selfContinue?.kind === "handover_resume") {
              store.patchMessage(q.id, {
                status: "cancelled",
                ...(q.taskDispatch ? { taskDispatch: { ...q.taskDispatch, state: "cancelled" } } : {}),
              });
            }
          }
          store.update(id, { dispatchActivation: false, autoContinue: false });
          const latestChat = store.get(id);
          if (
            !overrideIncoming &&
            !latestChat.released &&
            (latestChat.status === "paused_by_owner" || latestChat.ownerStop?.stopped)
          ) {
            try {
              ownerStops.transitionLane(id, ownerControlCommand(latestChat, "resume"), () => {
                patch(id, { status: "idle", error: null });
              });
            } catch {
              patch(id, { status: "idle", error: null });
            }
          }
          ownerTasks.bind(id, accepted.message.id, {
            continuationMode,
            stopRevision: continuationStopRevision(store.get(id)),
          });
          if (store.get(id).status === "waiting_owner" && !lanes.hasPendingRequests(id)) {
            for (const messageId of store.sendingOrAcceptedMessageIds(id))
              store.patchMessage(messageId, { status: "interrupted" });
            patch(id, { status: "idle", error: null });
          }
        }
        return accepted;
      };
      const accepted = targetBlocking
        ? await withIncomingWorkCancellation(
            ctx, targetBlocking,
            (cid, ignoreChanging) => checkCancelAndSendGuard(store.get(cid), readBlockingIncoming().length, ignoreChanging),
            enqueueAndBind,
          )
        : store.transaction(enqueueAndBind, true);
      json(res, 202, accepted);
      notify(id);
      if (cancelledParentConversationId && cancelledParentConversationId !== id) {
        notify(cancelledParentConversationId, true);
      }
      if (overrideIncoming) {
        setImmediate(() => void ctx.dispatch.workspaceTick());
      }
      if (!accepted.duplicate && interruptTurnId) {
        void activeAgent!
          .interrupt(interruptTurnId)
          .catch((e) =>
            event(id, "status", "Failed to interrupt previous turn; message kept in queue", {
              error: e.message,
              messageId: accepted.message.id,
            }),
          );
      }
      setImmediate(() => void ctx.turnEngine.pump(id));
      return true;
    }

    if (await handleManagerChatControlRoute(req, res, parts, id, c, ctx)) return true;
    if (await handleManagerChatSettingsRoute(req, res, parts, id, c, ctx)) return true;
  }

  if (req.method === "POST" && url.pathname === "/api/uploads") {
    const name = attachmentName(decodeURIComponent(String(req.headers["x-file-name"] || "file")));
    try {
      const a = await receiveAttachment(
        store,
        cfg.work,
        name,
        String(req.headers["content-type"] || "application/octet-stream"),
        dataLimits(cfg).attachmentBytes,
        req.iterator({ destroyOnReturn: false }),
        cfg.attachmentsPath,
        sqliteStorageWritesEnabled()
          ? contentDatabasePath(store.db, cfg.work)
          : undefined,
      );
      const { path: _, storage: _storage, ...publicFile } = a;
      json(res, 201, publicFile);
      return true;
    } catch (e) {
      req.resume();
      throw e;
    }
  }

  if ((req.method === "GET" || req.method === "HEAD") && parts[1] === "files" && parts[2] && parts[3] === "preview") {
    const a = store.attachment(parts[2]);
    await sendHtmlAttachmentPreview(res, cfg.work, a, cfg.attachmentsPath);
    return true;
  }

  if ((req.method === "GET" || req.method === "HEAD") && parts[1] === "files" && parts[2] && !parts[3]) {
    const a = store.attachment(parts[2]);
    await sendAttachment(res, cfg.work, a, {}, cfg.attachmentsPath);
    return true;
  }

  return false;
}
