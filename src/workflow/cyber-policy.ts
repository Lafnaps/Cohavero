import type {Conversation} from '../types.ts';
import type {Work} from '../workspace-mail.ts';

type CyberPolicyWorkSlice = Pick<Work, 'id' | 'origin' | 'status' | 'failureKind' | 'reason' | 'messageId'>;
type CyberPolicyConversationSlice = Pick<Conversation, 'error' | 'currentExecution'>;

/**
 * Shared classifier for incoming colleague works halted by OpenAI's `cyberPolicy` filter.
 *
 * Legacy fallback (`conversation.error` matching `cyberPolicy` on pre-G172 rows without
 * `work.failureKind` or `cyberPolicy` in `work.reason`) is strictly scoped: it matches ONLY
 * the exact work bound to `conversation.currentExecution.inputId`, or, when `currentExecution`
 * is absent (e.g. after session rotation), ONLY when there is a single uncertain incoming work
 * on the lane. Mixed sets of uncertain works never inherit `cyberPolicy` from `conversation.error`.
 */
export function isCyberPolicyIncomingWork(
  work: CyberPolicyWorkSlice,
  conversation: CyberPolicyConversationSlice,
  allBlockingWorks?: readonly CyberPolicyWorkSlice[],
): boolean {
  if (work.origin === 'chat' || work.status !== 'uncertain') return false;
  if (work.failureKind === 'cyberPolicy') return true;
  if (/cyberPolicy/i.test(work.reason || '')) return true;
  if (!/cyberPolicy/i.test(conversation.error || '')) return false;
  if (conversation.currentExecution?.inputId && work.messageId) {
    return conversation.currentExecution.inputId === work.messageId;
  }
  const uncertainIncoming = (allBlockingWorks ?? [work]).filter(
    (w) => w.origin !== 'chat' && w.status === 'uncertain',
  );
  return uncertainIncoming.length === 1 && uncertainIncoming[0].id === work.id;
}
