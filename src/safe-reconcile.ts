import type {Conversation} from './types.ts';
import type {Store} from './store.ts';
import type {WorkspaceMail} from './workspace-mail.ts';
import type {OwnerTasks} from './owner-tasks.ts';
import {hasUnsettledMessages} from './workflow/execution-identity.ts';
import {hasUnknownTaskDispatch} from './task-disposition.ts';
import {isApplicationOrEffectUnknownHold} from './system-facts.ts';

/**
 * Strictly safe, fail-closed auto-reconciliation for chats stuck in `reconciling`
 * when durable storage proves zero unsettled inputs, zero uncertain works, zero
 * unknown dispatches, zero transfer/application holds, zero queued messages, and
 * no active owner Stop. Never triggers pump/dispatch/replay.
 */
export function safeAutoReconcileSettledChats(
  store: Store,
  mail: WorkspaceMail,
  ownerTasks: OwnerTasks,
  isProjectStopped: (c: Pick<Conversation, 'id' | 'project'>) => boolean,
  hasEffectBlocker?: (c: Conversation) => boolean,
  isLanePaused?: (c: Conversation) => boolean,
): string[] {
  const blockedByEffect = (c: Conversation): boolean => {
    if (isApplicationOrEffectUnknownHold(c, store.db)) return true;
    if (hasEffectBlocker) {
      try {
        if (hasEffectBlocker(c)) return true;
      } catch {
        return true;
      }
    }
    return false;
  };

  const canSafelyReconcile = (c: Conversation): boolean => {
    if (c.status !== 'reconciling') return false;
    if (c.ownerStop?.stopped || isProjectStopped(c)) return false;
    if (isLanePaused) {
      try {
        if (isLanePaused(c)) return false;
      } catch {
        return false;
      }
    }
    if (c.networkRecovery) return false;
    if (blockedByEffect(c)) return false;
    if (hasUnsettledMessages(store, c.id)) return false;
    if (store.queuedMessages(c.id).length > 0) return false;
    if (mail.activeWorks().some((w) => w.origin !== 'chat' && w.conversationId === c.id && w.status === 'uncertain')) return false;
    const currentTask = ownerTasks.current(c.id);
    if (hasUnknownTaskDispatch(currentTask?.taskDisposition)) return false;
    if (currentTask?.taskDisposition?.hold) return false;
    if (c.currentExecution && c.currentExecution.phase === 'running') return false;
    return true;
  };

  const pickSettledStatus = (chatId: string): 'completed' | 'idle' => {
    const lastInputEntry = store.findLastMessageMetadataWithRowid(
      chatId,
      (m) => m.role !== 'assistant' && m.purpose !== 'workspace_result',
    );
    if (!lastInputEntry) return 'idle';
    const lastInput = lastInputEntry.message;
    if (lastInput.status !== 'completed' || lastInput.completionPending !== false) return 'idle';
    const turnId = lastInput.nativeTurnId || '';
    const hasCompletedReplyForLatest = !!store.db
      .prepare(
        `SELECT 1 FROM message_journal j
         LEFT JOIN message_streaming_drafts d ON d.id=j.id
         WHERE j.conversation_id=?
         AND json_extract(coalesce(d.data_json,j.data),'$.role')='assistant'
         AND json_extract(coalesce(d.data_json,j.data),'$.status')='completed'
         AND (j.rowid>? OR (?<>'' AND json_extract(coalesce(d.data_json,j.data),'$.nativeTurnId')=?))
         LIMIT 1`,
      )
      .get(chatId, lastInputEntry.rowid, turnId, turnId);
    return hasCompletedReplyForLatest ? 'completed' : 'idle';
  };

  const reconciled: string[] = [];
  for (const c of store.conversations()) {
    if (!canSafelyReconcile(c)) continue;
    store.transaction(() => {
      const fresh = store.get(c.id);
      if (!canSafelyReconcile(fresh)) return;
      const nextStatus = pickSettledStatus(fresh.id);
      store.update(fresh.id, {status: nextStatus, error: null});
      store.event(fresh.id, 'auto_reconcile_settled', 'Auto-reconcile confirmed a settled state with no open operations', {
        previousStatus: 'reconciling',
        nextStatus,
        effect: 'read_only_reconcile',
      });
      reconciled.push(fresh.id);
    });
  }
  return reconciled;
}
