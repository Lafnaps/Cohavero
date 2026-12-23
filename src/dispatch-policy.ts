import type {Conversation, Message} from './types.ts';
import type {Store} from './store.ts';
import type {OwnerStopStore} from './owner-stop-store.ts';
import {autoAdmittedInput} from './harness-workflow/manual-work.ts';

/** Unified explicit-admission policy for all native turns.
 * Persisted Stop, task authority, receipts, and execution guards remain enforced. */
export const explicitAdmissionReason = 'Automatic runs are disabled: send a message or click "Continue".';
/** Owner replies to delegated work may carry workId; its existing wait proof is
 * still checked by the ordinary admission path. Labels alone never admit a turn. */
export function ownerInput(m: Message): boolean {
  return m.role === 'user' && !m.sender && !m.purpose && !m.taskDispatch &&
    !m.applicationWatchdog && !m.updateResumeRequest;
}
export function inputDispatchAllowed(m: Message): boolean {
  return ownerInput(m);
}

/** Production manual-input admission check shared by manager and integration tests. */
export function isExplicitlyAdmittedManualInput(
  store: Pick<Store, 'db' | 'inputDispatchAllowed'>,
  input: Message,
): boolean {
  return (
    ownerInput(input) ||
    !!input.parentWake ||
    input.selfContinue?.kind === 'handover_resume' ||
    input.selfContinue?.kind === 'audit_resume' ||
    input.selfContinue?.kind === 'worker_resume' ||
    (!!input.taskDispatch && store.inputDispatchAllowed(input)) ||
    autoAdmittedInput(store.db, input)
  );
}

/** Production continuation stop-snapshot builder shared by manager and integration tests. */
export function buildContinuationStopSnapshot(
  ownerStops: Pick<OwnerStopStore, 'snapshot'>,
  c: Conversation,
  projectMode: 'auto' | 'paused',
) {
  return ownerStops.snapshot(
    {...c, project: c.project || 'personal:' + c.id},
    {
      laneControl: c.released ? 'released' : c.status === 'paused_by_owner' ? 'paused' : 'open',
      projectControl: projectMode === 'paused' ? 'paused' : 'open',
    },
  );
}
