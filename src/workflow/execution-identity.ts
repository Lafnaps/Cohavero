import type {Conversation, ExecutionBinding} from '../types.ts';
import type {Store} from '../store.ts';

/** Pure read-only check that an ExecutionBinding matches the current conversation's engine/profile/native session identity. */
export function matchesStrictExecutionBinding(
  c: Conversation,
  b: ExecutionBinding | null | undefined,
): b is ExecutionBinding {
  return (
    !!b &&
    b.nativeSessionId === c.nativeId &&
    b.engine === c.engine &&
    b.profile === c.profile
  );
}

/** Pure read-only check for unsettled non-assistant inputs on a conversation. */
export function hasUnsettledMessages(store: Store, conversationId: string): boolean {
  return store.pendingInputMetadata(conversationId).length > 0;
}
