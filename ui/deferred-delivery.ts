import type { Message } from '../src/types';
import { getActiveI18n } from './i18n/index.ts';

export function cancellationLabel(message: Pick<Message,'status'|'nativeTurnId'|'clearCheckCancelled'>) {
  if (message.status !== 'cancelled') return null;
  const { t } = getActiveI18n();
  return message.clearCheckCancelled || message.nativeTurnId
    ? t('delivery.cancelledStuck')
    : t('delivery.cancelledBeforeEngine');
}

// A delivery mode describes intent; an owner pause blocks every queued mode.
// Never relabel accepted or completed messages as unsent when the lane pauses.
export function queuedDeliveryLabel(message: Pick<Message,'role'|'deliveryMode'|'status'>, conversationStatus: string) {
  if (message.role !== 'user' || message.status !== 'queued') return null;
  const { t } = getActiveI18n();
  if (conversationStatus === 'paused_by_owner') return t('delivery.queuedPaused');
  return message.deliveryMode === 'immediate' ? t('delivery.immediateSend') : t('delivery.afterCurrentStep');
}
