import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';

export interface EntitySessionCurrentLike {
  processObservation?: string;
  capabilities?: {
    transfer?: {allowed?: boolean; reason?: string};
  };
}

export interface EntitySessionSnapshotLike {
  discoveryError?: string | null;
  error?: string | null;
  source?: string | null;
  activeRun?: {engine: string; profile: string} | null;
  currentSession?: EntitySessionCurrentLike | null;
}

export function describeEntitySessionSource(
  snapshot: EntitySessionSnapshotLike | null | undefined,
  formatEngine: (engine: string) => string,
  t: I18nContextValue['t'] = getActiveI18n().t,
): string {
  if (snapshot?.discoveryError) {
    return t('projects.sessionUnconfirmed');
  }
  if (snapshot?.activeRun) {
    const suffix =
      snapshot.source === 'active_run'
        ? snapshot.error
          ? t('projects.activeRunHistoryUnavailable')
          : t('projects.activeRunCurrentSelected')
        : t('projects.activeRunOtherEngine');
    return t('projects.openInTerminal', {
      engine: formatEngine(snapshot.activeRun.engine),
      profile: snapshot.activeRun.profile,
      suffix,
    });
  }
  if (snapshot) {
    if (snapshot.currentSession?.processObservation === 'not_sampled') {
      return t('projects.savedHistoryNoProbe');
    }
    return t('projects.savedHistoryNoRun');
  }
  return t('projects.checkingSessionState');
}

export function describeEntitySessionActions(
  snapshot: EntitySessionSnapshotLike | null | undefined,
  fallbackCurrentSession?: EntitySessionCurrentLike | null,
  t: I18nContextValue['t'] = getActiveI18n().t,
): string {
  const session = snapshot?.currentSession ?? fallbackCurrentSession;
  const observation = session?.processObservation;
  const transfer = session?.capabilities?.transfer;
  if (observation === 'not_sampled' || transfer?.allowed === false) {
    const reason = typeof transfer?.reason === 'string' && transfer.reason.trim() ? ` ${transfer.reason.trim()}` : '';
    return t('projects.actionsTransferDisabled', {reason});
  }
  if (transfer?.allowed === true) {
    return t('projects.actionsTransferAllowed');
  }
  return t('projects.actionsPendingCheck');
}
