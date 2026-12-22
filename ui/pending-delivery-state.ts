import {
  captureServerError,
  getActiveI18n,
  type StoredUiError,
} from './i18n/index.ts';

export const STALE_PENDING_CANCEL_CODES = new Set([
  'INCOMING_WORK_CHANGED',
  'INCOMING_WORK_UNCONFIRMED',
  'BUSY',
  'NEEDS_RECOVERY',
  'REVISION_CHANGED',
  'EXTERNAL_SESSION_ACTIVE',
  'HISTORICAL_CONVERSATION',
]);

export function pendingDeliverySnapshot(value:any,chatId:string) {
  if(value?.conversationId!==chatId || value.complete!==true || !Array.isArray(value.items) ||
    value.items.some((m:any)=>typeof m.id!=='string' || !['queued','sending','uncertain'].includes(m.deliveryState)))
    throw Error(getActiveI18n().t('pendingDeliv.snapshotUnconfirmed'));
  return value.items as any[];
}

export function canCancelPendingWork(m: any): boolean {
  return Boolean(
    m &&
      m.deliveryState === 'queued' &&
      m.purpose === 'workspace_work' &&
      typeof m.workId === 'string' &&
      m.workId.trim() &&
      m.canCancelWork === true,
  );
}

export function pendingWorkCancelPayload(chatId: string, m: any): Record<string, unknown> {
  return {
    reason: 'Cancelled by owner in lane chat',
    expectedConversationId: chatId,
    expectedStatus: 'dispatched',
    expectedMessageId: m.id,
    ...(typeof m.workUpdatedAt === 'number' && Number.isSafeInteger(m.workUpdatedAt)
      ? {expectedUpdatedAt: m.workUpdatedAt}
      : {}),
  };
}

export interface PendingCancelState {
  chatId: string;
  inFlightId: string | null;
  cancelledIds: readonly string[];
  actionError: StoredUiError | null;
}

export interface PendingCancelController {
  getState(): PendingCancelState;
  setChat(chatId: string): void;
  reconcileItems(items: readonly {id: string}[] | null | undefined): void;
  dispose(): void;
  isButtonDisabled(messageId: string): boolean;
  isButtonCancelling(messageId: string): boolean;
  submit(
    m: any,
    deps: {
      post?: (url: string, value?: unknown) => Promise<any>;
      onCancelled?: () => void;
      onReload?: () => void;
    },
  ): Promise<boolean>;
}

/**
 * Stateful request lifecycle controller for cancelling queued workspace_work items inside
 * PendingDelivery. Guards against synchronous double-clicks, keeps a successfully cancelled
 * assignment disabled until a fresh snapshot confirms removal, and ignores late responses
 * after chat navigation or unmount.
 */
export function createPendingCancelController(
  initialChatId: string,
  onChange?: (state: PendingCancelState) => void,
): PendingCancelController {
  let chatId = initialChatId;
  let inFlightId: string | null = null;
  let cancelledIds = new Set<string>();
  let actionError: StoredUiError | null = null;
  let generation = 0;
  let disposed = false;

  const snapshot = (): PendingCancelState => ({
    chatId,
    inFlightId,
    cancelledIds: [...cancelledIds],
    actionError,
  });

  const emit = () => {
    if (!disposed) onChange?.(snapshot());
  };

  return {
    getState: snapshot,
    setChat(nextChatId: string) {
      if (nextChatId === chatId) return;
      chatId = nextChatId;
      generation += 1;
      inFlightId = null;
      cancelledIds = new Set<string>();
      actionError = null;
      emit();
    },
    reconcileItems(items: readonly {id: string}[] | null | undefined) {
      if (!items || cancelledIds.size === 0) return;
      const present = new Set(items.map((item) => item.id));
      let changed = false;
      for (const id of [...cancelledIds]) {
        if (!present.has(id)) {
          cancelledIds.delete(id);
          changed = true;
        }
      }
      if (changed) emit();
    },
    dispose() {
      disposed = true;
      generation += 1;
      inFlightId = null;
    },
    isButtonDisabled(messageId: string) {
      return inFlightId !== null || cancelledIds.has(messageId);
    },
    isButtonCancelling(messageId: string) {
      return inFlightId === messageId || cancelledIds.has(messageId);
    },
    async submit(m, deps) {
      if (
        disposed ||
        !deps.post ||
        inFlightId !== null ||
        !m ||
        typeof m.id !== 'string' ||
        cancelledIds.has(m.id) ||
        !canCancelPendingWork(m)
      ) {
        return false;
      }
      const targetChatId = chatId;
      const requestGen = generation;
      inFlightId = m.id;
      actionError = null;
      emit();
      try {
        await deps.post(
          '/workspace/work/' + encodeURIComponent(m.workId) + '/cancel',
          pendingWorkCancelPayload(targetChatId, m),
        );
        if (disposed || requestGen !== generation || chatId !== targetChatId) return false;
        inFlightId = null;
        cancelledIds.add(m.id);
        emit();
        deps.onCancelled?.();
        deps.onReload?.();
        return true;
      } catch (e: any) {
        if (disposed || requestGen !== generation || chatId !== targetChatId) return false;
        inFlightId = null;
        actionError = captureServerError(e, 'command', {key: 'composerAct.cancelFailed'});
        emit();
        if (STALE_PENDING_CANCEL_CODES.has(e?.code)) {
          deps.onCancelled?.();
          deps.onReload?.();
        }
        return false;
      }
    },
  };
}
