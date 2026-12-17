import type {Message} from './types.ts';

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
