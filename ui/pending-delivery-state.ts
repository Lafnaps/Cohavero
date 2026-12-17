import {getActiveI18n} from './i18n/index.ts';

export function pendingDeliverySnapshot(value:any,chatId:string) {
  if(value?.conversationId!==chatId || value.complete!==true || !Array.isArray(value.items) ||
    value.items.some((m:any)=>typeof m.id!=='string' || !['queued','sending','uncertain'].includes(m.deliveryState)))
    throw Error(getActiveI18n().t('pendingDeliv.snapshotUnconfirmed'));
  return value.items as any[];
}
