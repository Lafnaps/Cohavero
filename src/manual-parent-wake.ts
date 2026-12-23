import {createHash} from 'node:crypto';
import type {Store} from './store.ts';
import type {Message, Conversation, NativeChildEvent, ChatActivity} from './types.ts';
import type {Work, WorkspaceMail} from './workspace-mail.ts';
import {autoDispatchRequestHash} from './harness-workflow/manual-work.ts';
import {OwnerStopStore, isLaneEffectivelyStopped} from './owner-stop-store.ts';
import {stopRevision} from './lane-availability.ts';
import {latestOwnerInstructionId} from './manual-self-continue.ts';
import {hasActiveTaskContinuation, hasUnknownTaskDispatch} from './task-disposition.ts';
import {resolveMessageOriginCode} from './system-facts.ts';

export type ParentWakeEvent = {
  source?: 'codex';
  childId: string;
  inputId: string;
  turnId: string;
  event: 'completed' | 'blocked';
  facts: string;
};

export type ParentWake = {
  version: 1;
  taskId: string;
  sourceInputId: string;
  sourceTurnId: string;
  ownerInputId: string;
  authority: string;
  stopRevision: string;
  events: ParentWakeEvent[];
  inputHash?: string;
  retiredReason?: 'event_invalidated';
  retiredUnconsumedFacts?: string[];
};

export interface ParentWakePending {
  wakeMessageId: string;
  sourceInputId: string;
  sourceTurnId: string;
  ownerInputId: string;
  authority: string;
  stopRevision: string;
  priorStatus: 'waiting_children' | 'running';
  blockedNoticeKeys?: Record<string, string>;
  completedNoticeKeys?: Record<string, string>;
}

export interface ParentWakeContext {
  parentWork: Work;
  conversation: Conversation;
  sourceMessage: Message;
  latestOwnerMessage: Message;
  authority: string;
  stopRevision: string;
  continuationAuthorized: boolean;
  colleagueWakeAllowed: boolean;
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function completedChildNoticeKey(
  w: Pick<Work, 'id' | 'messageId' | 'result' | 'reason' | 'resultAttachments'>,
): string {
  return hash([w.id, w.messageId, w.result || w.reason, w.resultAttachments || []]);
}

export function blockedChildNoticeKey(mail: WorkspaceMail, w: Work): string {
  const execution = mail.execution(w);
  return hash([
    w.id,
    w.messageId,
    w.status,
    w.reason,
    w.report?.status,
    w.report?.waitFor,
    execution.state,
    execution.recipientStatus,
    execution.profile,
  ]);
}

const verifiedStart = (chat: Conversation, ex: Conversation['currentExecution']): boolean =>
  !!ex &&
  ((ex.startStatus === 'known' && !!ex.startedAt) ||
    (chat.engine === 'gemini' &&
      !chat.executionHostId &&
      !!chat.nativeId &&
      ex.startStatus === 'unavailable' &&
      ex.turnIdentity?.quality === 'adapter_input_id' &&
      ex.turnIdentity.nativeTurnId === null &&
      ex.turnIdentity.inputId === ex.inputId &&
      ex.turnIdentity.adapterTurnId === 'gemini-' + ex.inputId &&
      ex.turnIdentity.adapterTurnId === ex.turnId));

/** Local transport observation only. Registration requires a current root turn;
 * late completion may update that same cohort, never create a new authority. */
export function observeNativeChild(store: Store, mail: WorkspaceMail, c: Conversation, event: NativeChildEvent): boolean {
  if (
    c.engine !== 'codex' ||
    c.nativeId !== event.rootThreadId ||
    !c.activeTaskId ||
    !event.threadId ||
    !['running', 'completed', 'unknown'].includes(event.state)
  )
    return false;
  let p: Work;
  try {
    p = mail.get(c.activeTaskId);
  } catch {
    return false;
  }
  const e = c.currentExecution;
  const latestId = latestOwnerInstructionId(store, c.id, p.id);
  if (!latestId || p.origin !== 'chat') return false;
  let cohort = c.nativeChildren;
  if (!cohort || cohort.taskId !== p.id || cohort.rootTurnId !== event.rootTurnId || cohort.nativeSessionId !== c.nativeId) {
    if (
      !event.registered ||
      !e ||
      e.phase !== 'running' ||
      e.startStatus !== 'known' ||
      e.turnId !== event.rootTurnId ||
      !e.inputId ||
      e.inputId !== p.messageId ||
      e.nativeSessionId !== c.nativeId ||
      c.status !== 'running'
    )
      return false;
    const m = store.message(e.inputId);
    if (!m || m.taskId !== p.id || m.nativeTurnId !== e.turnId || m.status !== 'accepted') return false;
    const stops = new OwnerStopStore(store),
      revision = stopRevision(stops.snapshot(c, {laneControl: 'open', projectControl: 'open'}));
    if (!revision || c.ownerStop?.stopped || stops.project(c.project)?.stopped) return false;
    cohort = {
      version: 1,
      taskId: p.id,
      sourceInputId: m.id,
      rootTurnId: e.turnId,
      nativeSessionId: c.nativeId,
      ownerInputId: latestId,
      authority: hash([p.id, latestId, c.nativeId]),
      stopRevision: revision,
      children: [],
    };
  }
  const previous = cohort.children.find((child) => child.threadId === event.threadId);
  if (!previous && (!event.registered || e?.phase !== 'running' || e.turnId !== event.rootTurnId)) return false;
  const child = {threadId: event.threadId, turnId: event.turnId, state: event.state};
  if (previous && hash(previous) === hash(child)) return false;
  store.update(c.id, {
    nativeChildren: {
      ...cohort,
      children: [...cohort.children.filter((item) => item.threadId !== child.threadId), child].sort((a, b) =>
        a.threadId.localeCompare(b.threadId),
      ),
    },
  });
  return true;
}

export function nativeChildrenActivity(
  c: Conversation,
  source: Message | null | undefined,
): ChatActivity['nativeChildren'] {
  const n = c.nativeChildren,
    e = c.currentExecution;
  if (!n || n.taskId !== c.activeTaskId || n.nativeSessionId !== c.nativeId || !e || e.inputId !== n.sourceInputId || e.turnId !== n.rootTurnId)
    return;
  return {
    taskId: n.taskId,
    sourceInputId: n.sourceInputId,
    rootTurnId: n.rootTurnId,
    rootState:
      e.startStatus !== 'known'
        ? 'unknown'
        : e.phase === 'running'
          ? 'running'
          : source?.status === 'completed' && source.completionPending === false
            ? 'completed'
            : 'unknown',
    activeCount: n.children.filter((child) => child.state === 'running').length,
    completedCount: n.children.filter((child) => child.state === 'completed').length,
    unknownCount: n.children.filter((child) => child.state === 'unknown').length,
    children: n.children,
  };
}

function isWorkNotFoundError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as {status?: unknown}).status === 404);
}

function isParentWakeEventInvalidated(
  mail: WorkspaceMail,
  chat: Conversation,
  pw: ParentWake,
  ev: ParentWakeEvent,
): boolean {
  if (ev.source === 'codex') {
    const nc = chat.nativeChildren;
    return (
      !nc ||
      nc.taskId !== pw.taskId ||
      nc.sourceInputId !== pw.sourceInputId ||
      nc.rootTurnId !== pw.sourceTurnId ||
      nc.nativeSessionId !== chat.nativeId ||
      nc.children.some((child) => child.state === 'unknown')
    );
  }
  let ch: Work | null = null;
  try {
    ch = mail.get(ev.childId);
  } catch (err) {
    if (isWorkNotFoundError(err)) {
      ch = null;
    } else {
      throw err;
    }
  }
  if (!ch || ch.parent !== pw.taskId || ch.status === 'cancelled') return true;
  if (Boolean(ch.messageId) && ch.messageId !== ev.inputId) return true;
  if (ev.event === 'blocked') {
    return (
      ['completed', 'cancelled', 'queued', 'dispatched', 'running', 'uncertain'].includes(ch.status) ||
      !ch.report ||
      ch.report.messageId !== ev.inputId ||
      ch.report.turnId !== ev.turnId ||
      ch.report.status === 'completed'
    );
  }
  return (
    ch.status !== 'completed' ||
    !ch.report ||
    ch.report.messageId !== ev.inputId ||
    ch.report.turnId !== ev.turnId ||
    ch.report.status !== 'completed'
  );
}

/**
 * Atomically retire queued `parentWake` messages (`child-blocked-*`, `child-update-*`,
 * `native-children-*`) whose causal binding can never pass admission again (task changed/closed,
 * source turn or owner instruction advanced, native session rotated, Stop->Resume superseded
 * `stopRevision`, or any referenced child/native event is irreversibly invalidated).
 *
 * Mirrors `reconcileRetiredSelfContinue`: zero writes when no queued `parentWake` exists, never
 * mutates lanes during active turns, reconciliation, runtime-busy transitions, or active Stop.
 */
export function reconcileRetiredParentWake(
  store: Store,
  mail: WorkspaceMail,
  chatId: string,
  options?: {isConversationBusy?: (conversationId: string) => boolean},
): string[] {
  const isBusy = () =>
    mail.isConversationBusy(chatId) || options?.isConversationBusy?.(chatId) === true;
  try {
    if (mail.stopped) return [];
    const preCandidates = store
      .queuedMessages(chatId)
      .filter(
        (m) =>
          m.role === 'system' &&
          m.status === 'queued' &&
          !m.workId &&
          Boolean(m.parentWake) &&
          !m.nativeTurnId &&
          !m.turnIdentity &&
          m.completionPending !== true,
      );
    if (preCandidates.length === 0) return [];
    if (isBusy()) return [];

    return store.transaction(() => {
      if (mail.stopped || isBusy()) return [];
      const chat = store.get(chatId);
      if (
        ['running', 'reconciling'].includes(chat.status) ||
        isLaneEffectivelyStopped(store.db, chat) ||
        mail.projectMode(chat.project) === 'paused'
      ) {
        return [];
      }
      if (store.pendingInputMetadata(chatId, false).length > 0) return [];

      const candidates = store
        .queuedMessages(chatId)
        .filter(
          (m) =>
            m.role === 'system' &&
            m.status === 'queued' &&
            !m.workId &&
            Boolean(m.parentWake) &&
            !m.nativeTurnId &&
            !m.turnIdentity &&
            m.completionPending !== true &&
            chat.executionBinding?.pendingInputId !== m.id &&
            chat.currentExecution?.inputId !== m.id,
        );
      if (candidates.length === 0) return [];

      const activeTaskId = chat.activeTaskId || '';
      let activeWork: Work | null = null;
      if (activeTaskId) {
        try {
          activeWork = mail.get(activeTaskId);
        } catch (err) {
          if (isWorkNotFoundError(err)) {
            activeWork = null;
          } else {
            throw err;
          }
        }
      }
      const latestOwner = activeWork ? latestOwnerInstructionId(store, chatId, activeWork.id) : null;
      const stops = new OwnerStopStore(store);
      const currentStopRev = stopRevision(stops.snapshot(chat, {laneControl: 'open', projectControl: 'open'}));

      const retiredIds: string[] = [];
      const solelyEventInvalidatedIds = new Set<string>();
      const preservedEventsByWake = new Map<string, ParentWakeEvent[]>();

      for (const m of candidates) {
        const pw = m.parentWake!;
        const taskRetired =
          !pw.taskId ||
          pw.taskId !== activeTaskId ||
          !activeWork ||
          activeWork.origin !== 'chat' ||
          activeWork.conversationId !== chatId ||
          ['completed', 'cancelled', 'uncertain'].includes(activeWork.status);
        const sourceAdvanced =
          Boolean(activeWork && activeWork.messageId) && activeWork!.messageId !== pw.sourceInputId;
        const sourceMsg = !sourceAdvanced && pw.sourceInputId ? store.message(pw.sourceInputId) : undefined;
        const sourceTurnAdvanced =
          Boolean(sourceMsg?.nativeTurnId && pw.sourceTurnId) && sourceMsg!.nativeTurnId !== pw.sourceTurnId;
        const ownerAdvanced = Boolean(latestOwner) && latestOwner !== pw.ownerInputId;
        const sessionRotated =
          Boolean(activeWork && latestOwner && latestOwner === pw.ownerInputId) &&
          pw.authority !== hash([activeWork!.id, latestOwner, chat.nativeId]);
        const stopRevisionSuperseded = Boolean(currentStopRev) && pw.stopRevision !== currentStopRev;
        const causalSuperseded =
          taskRetired ||
          sourceAdvanced ||
          sourceTurnAdvanced ||
          ownerAdvanced ||
          sessionRotated ||
          stopRevisionSuperseded;

        let eventRetired = false;
        const preservedEvents: ParentWakeEvent[] = [];
        if (!causalSuperseded) {
          if (!Array.isArray(pw.events) || pw.events.length === 0) {
            eventRetired = true;
          } else {
            for (const ev of pw.events) {
              if (isParentWakeEventInvalidated(mail, chat, pw, ev)) {
                eventRetired = true;
              } else {
                preservedEvents.push(ev);
              }
            }
          }
        }

        if (causalSuperseded || eventRetired) {
          const stopRevoked =
            activeWork?.continuationAuth?.revokedReason === 'stop' ||
            activeWork?.continuationAuth?.revokedReason === 'project_stop';
          const solelyEventInvalidated =
            eventRetired &&
            !causalSuperseded &&
            !stopRevoked &&
            Boolean(activeWork) &&
            pw.taskId === activeWork!.id &&
            pw.sourceInputId === activeWork!.messageId;

          if (solelyEventInvalidated && preservedEvents.length > 0) {
            store.patchMessage(m.id, {
              status: 'cancelled',
              parentWake: {
                ...pw,
                retiredReason: 'event_invalidated',
                retiredUnconsumedFacts: preservedEvents.map((ev) => ev.facts),
              },
            });
            preservedEventsByWake.set(m.id, preservedEvents);
          } else {
            store.patchMessage(m.id, {status: 'cancelled'});
          }
          retiredIds.push(m.id);
          if (solelyEventInvalidated) {
            solelyEventInvalidatedIds.add(m.id);
          }
        }
      }

      if (
        retiredIds.length > 0 &&
        !chat.ownerStop?.stopped &&
        store.pendingInputMetadata(chatId, false).length === 0
      ) {
        const remainingQueued = store.queuedMessages(chatId).filter((q) => q.role !== 'assistant');
        const hasBlockingIncoming = mail.blockingIncomingWorks(chatId).length > 0;
        let activeWorkDirty = false;
        let canRestoreWaitingChildren = false;

        if (activeWork) {
          const pending = activeWork.parentWakePending;
          const hadMatchingPending = Boolean(pending && retiredIds.includes(pending.wakeMessageId));
          const retiredIdSet = new Set(retiredIds);
          const alreadyDeliveredElsewhere = (facts: string) =>
            store.parentWakeMetadata(chatId).some((prior) => {
              if (retiredIdSet.has(prior.id)) return false;
              const ppw = prior.parentWake;
              if (!ppw?.events.some((saved) => saved.facts === facts)) return false;
              if (
                prior.status === 'cancelled' &&
                !prior.nativeTurnId &&
                !prior.turnIdentity &&
                prior.completionPending !== true &&
                ppw.retiredReason === 'event_invalidated' &&
                Array.isArray(ppw.retiredUnconsumedFacts) &&
                ppw.retiredUnconsumedFacts.includes(facts)
              ) {
                return false;
              }
              return true;
            });

          if (hadMatchingPending && pending) {
            const pendingSourceMsg = pending.sourceInputId ? store.message(pending.sourceInputId) : undefined;
            const pendingMatchesCurrentTurn =
              solelyEventInvalidatedIds.has(pending.wakeMessageId) &&
              pending.sourceInputId === activeWork.messageId &&
              Boolean(pendingSourceMsg?.nativeTurnId) &&
              pendingSourceMsg!.nativeTurnId === pending.sourceTurnId &&
              Boolean(latestOwner) &&
              pending.ownerInputId === latestOwner &&
              pending.authority === hash([activeWork.id, latestOwner, chat.nativeId]) &&
              Boolean(currentStopRev) &&
              pending.stopRevision === currentStopRev &&
              activeWork.continuationAuth?.revokedReason !== 'stop' &&
              activeWork.continuationAuth?.revokedReason !== 'project_stop';

            if (pendingMatchesCurrentTurn) {
              const preserved = preservedEventsByWake.get(pending.wakeMessageId) ?? [];
              const preservedChildIds = new Set(
                preserved
                  .filter((ev) => !ev.source && !alreadyDeliveredElsewhere(ev.facts))
                  .map((ev) => ev.childId),
              );
              if (preservedChildIds.size > 0) {
                if (pending.completedNoticeKeys && activeWork.completedChildNotices) {
                  const nextCompleted = {...activeWork.completedChildNotices};
                  let changed = false;
                  for (const [cid, recordedKey] of Object.entries(pending.completedNoticeKeys)) {
                    if (preservedChildIds.has(cid) && nextCompleted[cid] === recordedKey) {
                      delete nextCompleted[cid];
                      changed = true;
                    }
                  }
                  if (changed) {
                    activeWork.completedChildNotices = nextCompleted;
                    activeWorkDirty = true;
                  }
                }
                if (pending.blockedNoticeKeys && activeWork.blockedChildNotices) {
                  const nextBlocked = {...activeWork.blockedChildNotices};
                  let changed = false;
                  for (const [cid, recordedKey] of Object.entries(pending.blockedNoticeKeys)) {
                    if (preservedChildIds.has(cid) && nextBlocked[cid] === recordedKey) {
                      delete nextBlocked[cid];
                      changed = true;
                    }
                  }
                  if (changed) {
                    activeWork.blockedChildNotices = nextBlocked;
                    activeWorkDirty = true;
                  }
                }
              }
              if (pending.priorStatus === 'waiting_children') {
                canRestoreWaitingChildren = true;
              }
            }
            activeWork.parentWakePending = undefined;
            activeWorkDirty = true;
          } else if (
            !pending &&
            solelyEventInvalidatedIds.size > 0 &&
            activeWork.report?.messageId === activeWork.messageId &&
            activeWork.continuationAuth?.revokedReason !== 'stop' &&
            activeWork.continuationAuth?.revokedReason !== 'project_stop'
          ) {
            // R2-01: Pre-upgrade legacy queued wakes lack parentWakePending; reconstruct and verify
            // exact notice keys for preserved undelivered siblings under the same verified binding.
            for (const wid of solelyEventInvalidatedIds) {
              const preserved = preservedEventsByWake.get(wid) ?? [];
              for (const ev of preserved) {
                if (ev.source || alreadyDeliveredElsewhere(ev.facts)) continue;
                let ch: Work | null = null;
                try {
                  ch = mail.get(ev.childId);
                } catch (err) {
                  if (isWorkNotFoundError(err)) ch = null;
                  else throw err;
                }
                if (!ch) continue;
                if (ev.event === 'completed' && activeWork.completedChildNotices) {
                  const expectedKey = completedChildNoticeKey(ch);
                  if (activeWork.completedChildNotices[ch.id] === expectedKey) {
                    const nextCompleted = {...activeWork.completedChildNotices};
                    delete nextCompleted[ch.id];
                    activeWork.completedChildNotices = nextCompleted;
                    activeWorkDirty = true;
                  }
                } else if (ev.event === 'blocked' && activeWork.blockedChildNotices) {
                  const expectedKey = blockedChildNoticeKey(mail, ch);
                  if (activeWork.blockedChildNotices[ch.id] === expectedKey) {
                    const nextBlocked = {...activeWork.blockedChildNotices};
                    delete nextBlocked[ch.id];
                    activeWork.blockedChildNotices = nextBlocked;
                    activeWorkDirty = true;
                  }
                }
              }
            }
            // R2-02: Pre-upgrade waiting_children restoration covers both report.status='waiting_children'
            // and single-step report.status='continue' transitioned into waiting_children by TaskDisposition.
            const legacyWaitingChildren =
              activeWork.report?.status === 'waiting_children' ||
              (activeWork.report?.status === 'continue' &&
                Boolean(latestOwner) &&
                !hasActiveTaskContinuation(activeWork, latestOwner!) &&
                !activeWork.taskDisposition?.outcome);
            if (legacyWaitingChildren) {
              canRestoreWaitingChildren = true;
            }
          }
        }

        let restoredWaitingChildren = false;
        if (
          canRestoreWaitingChildren &&
          remainingQueued.length === 0 &&
          ['queued', 'waiting_quota', 'retry_wait', 'idle', 'waiting_children'].includes(chat.status) &&
          activeWork &&
          activeWork.origin === 'chat' &&
          activeWork.conversationId === chatId &&
          activeWork.status === 'running' &&
          Boolean(activeWork.messageId) &&
          store.message(activeWork.messageId!)?.status === 'completed' &&
          mail.children(activeWork.id).length > 0
        ) {
          activeWork.status = 'waiting_children';
          activeWorkDirty = true;
          restoredWaitingChildren = true;
        }

        if (activeWork && activeWorkDirty) {
          mail.save(activeWork);
        }

        if (hasBlockingIncoming) {
          if (
            ['queued', 'waiting_quota', 'retry_wait', 'idle', 'waiting_children', 'completed'].includes(
              chat.status,
            )
          ) {
            store.update(chatId, {status: 'waiting_owner', error: null, retryAt: null});
          }
        } else if (restoredWaitingChildren && ['queued', 'waiting_quota', 'retry_wait', 'idle'].includes(chat.status)) {
          store.update(chatId, {status: 'waiting_children', error: null, retryAt: null});
        } else if (['queued', 'waiting_quota', 'retry_wait'].includes(chat.status)) {
          const hasEligibleOwnerInput = remainingQueued.some(
            (q) => !q.workId && q.purpose !== 'dispatcher_bootstrap' && store.inputDispatchAllowed(q),
          );
          if (remainingQueued.length === 0) {
            const nextStatus = activeWork?.status === 'waiting_children' ? 'waiting_children' : 'idle';
            store.update(chatId, {status: nextStatus, error: null, retryAt: null});
          } else if (hasEligibleOwnerInput) {
            store.update(chatId, {status: 'idle', error: null, retryAt: null});
          }
        }
      }

      return retiredIds;
    }, true);
  } catch {
    return [];
  }
}

export function bindParentWake(proof: ParentWake, m: Message): ParentWake {
  return {...proof, inputHash: hash([m.id, m.text, m.attachments, m.deliveryMode])};
}

/**
 * Stage 1 (read-only): Verify parent conversation binding, Stop state, task alignment,
 * and pending-input cleanliness before inspecting child wake receipts.
 */
export function evaluateParentWakeEligibility(
  store: Store,
  mail: WorkspaceMail,
  p: Work,
  queued?: Message,
): ParentWakeContext | null {
  if (
    p.origin !== 'chat' ||
    !p.conversationId ||
    !p.messageId ||
    ['completed', 'cancelled', 'uncertain', 'waiting_owner'].includes(p.status) ||
    mail.stopped ||
    mail.registryError ||
    p.progressGuard?.blocked ||
    hasUnknownTaskDispatch(p.taskDisposition)
  )
    return null;
  const c = store.get(p.conversationId),
    sourceId = queued?.parentWake?.sourceInputId || p.messageId,
    sending = queued?.status === 'sending';
  if (p.messageId !== (sending ? queued!.id : sourceId)) return null;
  if (
    c.activeTaskId !== p.id ||
    c.error ||
    !['idle', 'completed', 'queued', 'waiting_children', 'running'].includes(c.status) ||
    mail.projectMode(c.project) === 'paused'
  )
    return null;
  const e = c.currentExecution,
    b = c.executionBinding;
  if (
    !b ||
    b.nativeSessionId !== c.nativeId ||
    b.engine !== c.engine ||
    b.profile !== c.profile ||
    b.executionHostId !== (c.executionHostId || null)
  )
    return null;
  const m = store.message(sourceId);
  if (!m || m.conversationId !== c.id || m.taskId !== p.id || m.status !== 'completed' || m.completionPending !== false || !m.nativeTurnId)
    return null;
  if (sending) {
    if (c.status !== 'running' || e || queued!.nativeTurnId || b.pendingInputId !== queued!.id || b.previousTurnId !== m.nativeTurnId)
      return null;
  } else if (
    !e ||
    e.phase !== 'finished' ||
    !verifiedStart(c, e) ||
    e.conversationId !== c.id ||
    e.nativeSessionId !== c.nativeId ||
    e.inputId !== m.id ||
    e.turnId !== m.nativeTurnId ||
    b.pendingInputId
  )
    return null;
  const stops = new OwnerStopStore(store);
  if (isLaneEffectivelyStopped(store.db, c)) return null;
  const latestId = latestOwnerInstructionId(store, c.id, p.id);
  const latest = latestId ? store.message(latestId) : undefined;
  if (
    !latest ||
    store
      .pendingInputMetadata(c.id, true)
      .some(
        (input) =>
          input.id !== queued?.id &&
          input.role !== 'assistant' &&
          input.purpose !== 'workspace_result' &&
          (input.completionPending === true ||
            ['sending', 'accepted', 'steering', 'steered', 'steer_uncertain', 'queued'].includes(input.status)),
      )
  )
    return null;
  const revision = stopRevision(stops.snapshot(c, {laneControl: 'open', projectControl: 'open'}));
  if (!revision) return null;
  const continuationAuthorized = hasActiveTaskContinuation(p, latest.id);
  const pausedAwaitingColleague =
    p.status === 'running' &&
    p.report?.status === 'continue' &&
    p.taskDisposition?.outcome?.kind === 'single_step_pause' &&
    (!p.continuationAuth?.revokedReason || p.continuationAuth.revokedReason === 'steer');
  return {
    parentWork: p,
    conversation: c,
    sourceMessage: m,
    latestOwnerMessage: latest,
    authority: hash([p.id, latest.id, c.nativeId]),
    stopRevision: revision,
    continuationAuthorized,
    colleagueWakeAllowed:
      continuationAuthorized || p.status === 'waiting_children' || pausedAwaitingColleague || !!queued?.parentWake,
  };
}

/**
 * Stage 2 (durable receipts first): Verify that a delegated colleague child work finished cleanly
 * strictly from durable records (`autoDispatch` hash + `message_journal` + `child.report` +
 * `workspace_attempts`), checking ephemeral `peer.currentExecution` ONLY when it is still tracking
 * THIS exact `input.id` (so peer task moves and model switches never stall parent wake).
 */
export function verifyColleagueChildWakeReceipt(
  store: Store,
  mail: WorkspaceMail,
  ctx: ParentWakeContext,
  child: Work,
  queued?: Message,
): ParentWakeEvent | null {
  const {parentWork: p, conversation: c, latestOwnerMessage: latest} = ctx;
  if (
    child.parent !== c.activeTaskId ||
    child.kind !== 'task' ||
    !child.autoDispatch ||
    !child.messageId ||
    !child.conversationId ||
    !['completed', 'waiting_owner', 'waiting_children'].includes(child.status) ||
    child.reportError
  )
    return null;
  if (
    child.status === 'waiting_children' &&
    mail.children(child.id).some((grand) => !!grand.autoDispatch && ['queued', 'dispatched', 'running'].includes(grand.status))
  )
    return null;

  // 1) Durable autoDispatch receipt + owner-instruction provenance on the SAME active parent task
  const ar = child.autoDispatch;
  const arOwnerMsg = ar.ownerInputId ? store.message(ar.ownerInputId) : null;
  const ownerInputMatchesTask =
    ar.ownerInputId === latest.id ||
    ((p.status === 'waiting_children' || !!queued?.parentWake) &&
      !!arOwnerMsg &&
      arOwnerMsg.conversationId === c.id &&
      arOwnerMsg.taskId === p.id &&
      arOwnerMsg.role === 'user' &&
      !arOwnerMsg.sender &&
      !arOwnerMsg.workId &&
      arOwnerMsg.status === 'completed');
  const validAuto =
    ar.version === 1 &&
    ar.workId === child.id &&
    ar.conversationId === child.conversationId &&
    ar.inputId === child.messageId &&
    ar.ownerTaskId === p.id &&
    ar.ownerConversationId === c.id &&
    ownerInputMatchesTask &&
    ar.requestHash === autoDispatchRequestHash(child.id, child.conversationId, ar);
  if (!validAuto) return null;

  // 2) Durable message_journal + child.report agreement
  const input = store.message(child.messageId);
  const peer = store.get(child.conversationId);
  if (
    !input ||
    input.workId !== child.id ||
    input.conversationId !== peer.id ||
    input.role !== 'system' ||
    input.purpose !== 'workspace_work' ||
    input.status !== 'completed' ||
    input.completionPending !== false ||
    !input.nativeTurnId ||
    child.report?.messageId !== input.id ||
    child.report.turnId !== input.nativeTurnId ||
    child.report.status !== child.status
  )
    return null;

  // 3) Durable workspace_attempts completion receipt
  const row = store.db.prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?').get(input.id, child.id) as
    | {data: string}
    | undefined;
  const attempt = row && JSON.parse(row.data);
  if (!attempt || attempt.id !== input.id || attempt.conversationId !== peer.id || attempt.status !== 'completed')
    return null;

  // 4) Narrow in-flight safety fence: reject ONLY if this exact input is still pending or running on peer
  if (peer.executionBinding?.pendingInputId === input.id) return null;
  const run = peer.currentExecution;
  if (
    run &&
    run.inputId === input.id &&
    (run.phase !== 'finished' ||
      !verifiedStart(peer, run) ||
      run.conversationId !== peer.id ||
      run.nativeSessionId !== peer.nativeId ||
      run.turnId !== input.nativeTurnId)
  )
    return null;

  return {
    childId: child.id,
    inputId: input.id,
    turnId: input.nativeTurnId,
    event: child.status === 'completed' ? 'completed' : 'blocked',
    facts: hash([child.id, input.id, input.nativeTurnId, child.status, child.report, ar.requestHash]),
  };
}

function evaluateNativeChildrenWake(
  ctx: ParentWakeContext,
  queued: Message | undefined,
  eventConsumed: (facts: string) => boolean,
): ParentWakeEvent | null {
  const {parentWork: p, conversation: c, sourceMessage: m, latestOwnerMessage: latest, authority, stopRevision: revision} = ctx;
  const native = ctx.continuationAuthorized || !!queued?.parentWake ? c.nativeChildren : undefined;
  if (
    !native ||
    native.taskId !== p.id ||
    native.sourceInputId !== m.id ||
    native.rootTurnId !== m.nativeTurnId ||
    native.nativeSessionId !== c.nativeId ||
    native.ownerInputId !== latest.id ||
    native.authority !== authority ||
    native.stopRevision !== revision ||
    !native.children.length ||
    !native.children.every((child) => child.state === 'completed')
  )
    return null;
  const event: ParentWakeEvent = {
    source: 'codex',
    childId: c.nativeId!,
    inputId: m.id,
    turnId: m.nativeTurnId!,
    event: 'completed',
    facts: hash({...native, children: native.children.map(({threadId, state}) => ({threadId, state}))}),
  };
  if (queued && !queued.parentWake?.events.some((saved) => hash(saved) === hash(event))) return null;
  if (eventConsumed(event.facts)) return null;
  return event;
}

/** Read-only causal admission for automatic parent wake when auto-dispatched
 * child works or native Codex subagents finish. */
export function manualParentWake(store: Store, mail: WorkspaceMail, p: Work, queued?: Message): ParentWake | undefined {
  try {
    const ctx = evaluateParentWakeEligibility(store, mail, p, queued);
    if (!ctx) return;

    let wakeReceipts: ReturnType<Store['parentWakeMetadata']> | undefined;
    const eventConsumed = (facts: string) =>
      (wakeReceipts ??= store.parentWakeMetadata(ctx.conversation.id)).some((prior) => {
        if (prior.id === queued?.id) return false;
        const ppw = prior.parentWake;
        if (!ppw?.events.some((saved) => saved.facts === facts)) return false;
        if (
          prior.status === 'cancelled' &&
          !prior.nativeTurnId &&
          !prior.turnIdentity &&
          prior.completionPending !== true &&
          ppw.retiredReason === 'event_invalidated' &&
          Array.isArray(ppw.retiredUnconsumedFacts) &&
          ppw.retiredUnconsumedFacts.includes(facts) &&
          ppw.taskId === p.id &&
          ppw.sourceInputId === ctx.sourceMessage.id &&
          ppw.sourceTurnId === ctx.sourceMessage.nativeTurnId &&
          ppw.ownerInputId === ctx.latestOwnerMessage.id &&
          ppw.authority === ctx.authority &&
          ppw.stopRevision === ctx.stopRevision
        ) {
          return false;
        }
        return true;
      });

    const events: ParentWakeEvent[] = [];
    if (ctx.colleagueWakeAllowed) {
      for (const child of mail.children(p.id)) {
        const ev = verifyColleagueChildWakeReceipt(store, mail, ctx, child, queued);
        if (!ev) continue;
        if (queued && !queued.parentWake?.events.some((saved) => hash(saved) === hash(ev))) continue;
        if (eventConsumed(ev.facts)) continue;
        events.push(ev);
      }
    }

    const nativeEvent = evaluateNativeChildrenWake(ctx, queued, eventConsumed);
    if (nativeEvent) events.push(nativeEvent);
    if (!events.length) return;

    let proof: ParentWake = {
      version: 1,
      taskId: p.id,
      sourceInputId: ctx.sourceMessage.id,
      sourceTurnId: ctx.sourceMessage.nativeTurnId!,
      ownerInputId: ctx.latestOwnerMessage.id,
      authority: ctx.authority,
      stopRevision: ctx.stopRevision,
      events,
    };
    if (queued) proof = bindParentWake(proof, queued);
    if (
      queued &&
      (!['queued', 'sending'].includes(queued.status) ||
        queued.conversationId !== ctx.conversation.id ||
        queued.taskId !== p.id ||
        queued.workId ||
        queued.role !== 'system' ||
        resolveMessageOriginCode(queued, store.db) !== 'owner_continuation' ||
        queued.purpose ||
        hash(proof) !== hash(queued.parentWake))
    )
      return;
    if (!mail.parentWakeRuntimeAllowed(ctx.conversation, ctx.sourceMessage, queued)) return;
    return proof;
  } catch {
    return;
  }
}
