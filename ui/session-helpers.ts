import { requiresOwnerDecision } from "./interface-state";
import { laneActivity } from "./activity-state";
import { getActiveI18n, type I18nContextValue } from "./i18n/index.ts";

export const needsAttention = requiresOwnerDecision;
export const inProgress = (chat: any) =>
  laneActivity(chat).kind === "running" || Boolean(chat?.activeAudit) || Boolean(chat?.activeWorkers);

export function getChatStatusLabel(status: string, t: I18nContextValue['t'] = getActiveI18n().t): string {
  switch (status) {
    case 'idle': return t('status.idle');
    case 'queued': return t('status.queued');
    case 'running': return t('status.running');
    case 'waiting_owner': return t('status.waitingYou');
    case 'waiting_children': return t('status.waitingColleagues');
    case 'waiting_quota': return t('status.waitingQuota');
    case 'retry_wait': return t('status.retryWait');
    case 'completed': return t('activity.answerReady');
    case 'failed': return t('status.failed');
    case 'paused_by_owner': return t('status.stopped');
    case 'reconciling': return t('activity.checkingState');
    default: return status;
  }
}

export const chatLabels: Record<string, string> = new Proxy({} as Record<string, string>, {
  get(_target, prop) {
    if (typeof prop !== 'string') return undefined;
    const label = getChatStatusLabel(prop);
    return label === prop ? undefined : label;
  },
});
