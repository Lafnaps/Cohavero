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
};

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

    let wakeReceipts: Pick<Message, 'id' | 'parentWake'>[] | undefined;
    const eventConsumed = (facts: string) =>
      (wakeReceipts ??= store.parentWakeMetadata(ctx.conversation.id)).some(
        (prior) => prior.id !== queued?.id && prior.parentWake?.events.some((saved) => saved.facts === facts),
      );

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
