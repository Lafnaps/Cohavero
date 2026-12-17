import type {Store, MessageMetadata} from './store.ts';
import type {Attachment, Message} from './types.ts';
import type {Work} from './workspace-mail.ts';
import {latestOwnerInstructionId} from './manual-self-continue.ts';
import {hasUnknownTaskDispatch} from './task-disposition.ts';
import {resolveMessageOriginCode} from './system-facts.ts';

type Tasks = {ownerTask?: Work; incomingTask?: Work};
type Publication = NonNullable<Message['publicationBinding']>;
export type ResultPublicationSnapshot = {
  conversationId: string; nativeSessionId: string | null; engine: string; profile: string;
  executionHostId: string | null; inputId: string | null; turnId: string | null;
  taskId: string | null; ownerInputId: string | null;
  execution: {inputId: string | null; turnId: string; phase: string} | null;
  publicationBinding: Publication | null;
};
const need = (ok: unknown, reason: string) => {
  if (!ok) throw Object.assign(Error('[RESULT_BINDING] '+reason), {status:409});
};

/** Server processing snapshot, not authentication of the tool caller's turn.
 * Local MCP currently carries a chat ID only. No caller-supplied binding is used. */
export function captureResultPublication(
  store: Store,
  chat: string,
  ownerTask?: Work,
  incomingTask?: Work,
  options?: {stopped?: boolean},
): ResultPublicationSnapshot {
  const c=store.get(chat), input=store.activeInput(chat);
  need(c.id===chat && c.status==='running', 'Publication requires an active running turn');
  // G164-08: Enforce Stop unconditionally BEFORE branching into ownerPath / incoming / ad-hoc
  // on BOTH capture and commit stages, even if chat.status is still 'running'.
  const laneStopped=!!options?.stopped || !!c.ownerStop?.stopped || c.status==='paused_by_owner';
  need(!laneStopped, 'Lane or project is stopped by owner');
  const task=input?.workId ? incomingTask : ownerTask || incomingTask;
  const ownerPath=!input?.workId && !!(ownerTask || input?.taskId || c.activeTaskId);
  if (input?.workId) {
    const activeIncoming=store.pendingInputMetadata(chat).filter(m=>['sending','accepted'].includes(m.status));
    need(
      input.conversationId===chat &&
        ['sending','accepted'].includes(input.status) &&
        activeIncoming.length===1 &&
        activeIncoming[0].id===input.id &&
        incomingTask?.id===input.workId &&
        incomingTask.conversationId===chat &&
        ['running','dispatched','waiting_owner','waiting_children'].includes(incomingTask.status),
      'Incoming work is inactive, cancelled, or does not match the current input',
    );
  }
  let publicationBinding:Publication|null=null;
  if (ownerPath) {
    const run=c.currentExecution, identity=c.executionBinding;
    need(input && input.role!=='assistant' && input.conversationId===chat &&
      ['sending','accepted'].includes(input.status) && !!input.nativeTurnId &&
      ownerTask?.origin==='chat' && ownerTask.kind==='task' &&
      ['running','waiting_owner','waiting_children'].includes(ownerTask.status) &&
      ownerTask.conversationId===chat && ownerTask.messageId===input.id &&
      ownerTask.id===input.taskId && c.activeTaskId===ownerTask.id,
      'Unknown or mismatched input/task binding');
    need(c.nativeId && run?.version===1 && run.conversationId===chat &&
      run.nativeSessionId===c.nativeId && run.inputId===input!.id &&
      run.turnId===input!.nativeTurnId && run.phase==='running' &&
      !['unconfirmed','conflict'].includes(run.startStatus) &&
      identity?.nativeSessionId===c.nativeId && identity.engine===c.engine && identity.profile===c.profile &&
      identity.executionHostId===(c.executionHostId || null) && !identity.pendingInputId,
      'Native binding for the current turn is unknown or changed');
    const active=store.pendingInputMetadata(chat).filter(m=>['sending','accepted'].includes(m.status));
    need(active.length===1 && active[0].id===input!.id, 'Current input is ambiguous');
    const auth=ownerTask!.continuationAuth;
    const latestOwner=latestOwnerInstructionId(store, chat, ownerTask!.id);
    // 109-V6-P1-01: Active lane/project Stop (or stop/project_stop auth revocation) MUST block
    // owner-path result publication unconditionally on BOTH capture and commit stages, regardless
    // of whether prior handover/sibling service messages exist in the journal.
    const stoppedByOwner=laneStopped || auth?.revokedReason==='stop' || auth?.revokedReason==='project_stop';
    need(!stoppedByOwner, 'Lane or project is stopped by owner');
    const hasConfirmedSteerOnCurrentTurn=store.hasConfirmedSteerForTurn(chat, ownerTask!.id, run!.turnId);
    const stepAuthRevision=input!.taskDispatch?.authRevision;
    // 109-V5-P1-01: When the owner confirms a steer on the currently running step D1,
    // continuationAuth is revoked with reason='steer' (revision bumped by 1) and D2 is cancelled.
    // D1 still executes under the same owner instruction and must be allowed to publish its file
    // as long as no Stop, new direct owner input, unfinished handover, or unknown state occurred.
    const authMatchesActiveStep=
      !!auth &&
      auth.version===1 &&
      !laneStopped &&
      !!latestOwner &&
      auth.ownerInputId===latestOwner &&
      input!.taskDispatch?.ownerInputId===auth.ownerInputId &&
      stepAuthRevision!==undefined &&
      ((auth.revokedAt===undefined && stepAuthRevision===auth.revision) ||
        (auth.revokedAt!==undefined &&
          auth.revokedReason==='steer' &&
          hasConfirmedSteerOnCurrentTurn &&
          stepAuthRevision===auth.revision-1));
    const activeSameAuthTaskStep=
      !!input!.taskDispatch &&
      authMatchesActiveStep &&
      !hasUnknownTaskDispatch(ownerTask!.taskDisposition);
    const isAllowedAfterActive=(m: MessageMetadata): boolean => {
      if (m.role==='assistant') return true;
      if (m.role==='system' && m.purpose==='workspace_result') return true;
      if (m.role==='user' && !m.sender && !m.workId && m.taskId===ownerTask!.id &&
        m.nativeTurnId===run!.turnId && ['steered','steered_completed'].includes(m.status)) {
        return true;
      }
      if (!activeSameAuthTaskStep) return false;
      // 109-V4-P1-01 & 109-V5-P1-01: Allow verified sibling service messages (settled same-task/same-owner
      // handover_resume and sibling taskDispatch of the exact same stepAuthRevision) appended after D1.
      const originCode = resolveMessageOriginCode(m, store.db);
      if (
        m.role==='system' &&
        !m.workId &&
        !m.purpose &&
        originCode==='handover_continuation' &&
        m.selfContinue?.kind==='handover_resume' &&
        m.selfContinue.taskId===ownerTask!.id &&
        m.selfContinue.ownerInputId===auth!.ownerInputId &&
        m.status==='completed' &&
        m.completionPending!==true
      ) {
        return true;
      }
      if (
        m.role==='system' &&
        !m.workId &&
        !m.purpose &&
        originCode==='task_continuation' &&
        !!m.taskDispatch &&
        (m.taskDispatch.taskId || m.taskId)===ownerTask!.id &&
        m.taskDispatch.ownerInputId===auth!.ownerInputId &&
        m.taskDispatch.authRevision===stepAuthRevision &&
        ((auth!.revokedAt===undefined && m.status==='queued' && m.taskDispatch.state==='queued') ||
          (m.status==='cancelled' && m.taskDispatch.state==='cancelled'))
      ) {
        return true;
      }
      return false;
    };
    const inputRowid=store.messageRowid(chat, input!.id);
    need(inputRowid!==null && store.messageMetadataAfter(chat, inputRowid).every(isAllowedAfterActive),
      'A newer, unrelated, or unconfirmed input exists');
    publicationBinding={version:1,inputId:input!.id,turnId:run!.turnId,
      taskId:ownerTask!.id,nativeSessionId:c.nativeId!};
  }
  // Existing incoming/ad-hoc publication remains unbound; unknown native metadata
  // is never promoted into evidence. All paths still recheck their context.
  return {
    conversationId:chat,nativeSessionId:c.nativeId,engine:c.engine,profile:c.profile,
    executionHostId:c.executionHostId || null,inputId:input?.id || null,
    turnId:input?.nativeTurnId || null,taskId:task?.id || null,
    ownerInputId:store.findLastMessageMetadata(chat,m=>m.role==='user' && !m.sender && !m.workId)?.id || null,
    execution:c.currentExecution ? {inputId:c.currentExecution.inputId,
      turnId:c.currentExecution.turnId,phase:c.currentExecution.phase} : null,
    publicationBinding,
  };
}

export function commitResultPublication(
  store: Store,
  chat: string,
  before: ResultPublicationSnapshot,
  attachment: Attachment,
  resolveTasks: () => Tasks,
  options?: {stopped?: () => boolean; registerAttachment?: () => void},
): Message {
  return store.transaction(() => {
    const tasks = resolveTasks();
    const current = captureResultPublication(store, chat, tasks.ownerTask, tasks.incomingTask, {
      stopped: options?.stopped?.(),
    });
    need(JSON.stringify(current) === JSON.stringify(before), 'Context changed while reading file');
    const id = 'result-' + attachment.id;
    need(!store.message(id), 'Publication already exists; duplicate rejected');
    // 109-V7-P1-01: Register attachment & history artifact atomically inside the same
    // transaction ONLY AFTER the final Stop and binding verification succeeds.
    options?.registerAttachment?.();
    const m = store.reply(chat, id, 'File ready: ' + attachment.name);
    return store.patchMessage(m.id, {
      attachments: [attachment.id],
      taskId: before.taskId || undefined,
      authorKind: 'primary',
      ...(before.publicationBinding
        ? {nativeTurnId: before.publicationBinding.turnId, publicationBinding: before.publicationBinding}
        : {}),
    });
  });
}
