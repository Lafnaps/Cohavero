import {getActiveI18n} from './i18n/index.ts';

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
