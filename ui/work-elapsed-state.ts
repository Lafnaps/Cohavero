import {laneActivity, type ActivityState} from './activity-state';
import {executionDispatchedStart, executionMatches, executionStart, utcTime} from './execution-clock';
import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';

type ClockMessage = {
  id?: string; conversationId?: string; role?: string; nativeTurnId?: string | null;
  authorKind?: string; createdAt?: string; progressScopeConflict?: boolean;
};
type ClockContext = Record<string, {kind?: string; turnId?: string; progressScopeConflict?: boolean}>;

export function elapsedClock(since: unknown, now: number) {
  const start = typeof since === 'number' ? since : typeof since === 'string' ? Date.parse(since) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(now) || start > now) return '';
  const seconds = Math.floor((now - start) / 1000);
  const minutes = Math.floor(seconds / 60), remainder = String(seconds % 60).padStart(2, '0');
  return minutes < 60 ? `${String(minutes).padStart(2, '0')}:${remainder}`
    : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${remainder}`;
}

export function workElapsedState({chat, activity, phase, execution, serverNow, messages = [], authors = {}, now, t = getActiveI18n().t}: {
  chat: any; activity?: ActivityState; phase: string; execution?: any; serverNow?: unknown;
  messages?: ClockMessage[]; authors?: ClockContext; now: number; t?: I18nContextValue['t'];
}) {
  const state = activity || laneActivity(chat);
  if (state.kind !== 'running') return null;
  if (phase !== 'ready') return {
    kind: 'offline', label: phase === 'paused' ? t('elapsed.offlineLabel') : t('elapsed.checkingLabel'),
    elapsed: '', dispatchedElapsed: '', hasBothClocks: false, messageAge: '', startedAt: undefined, latestAt: undefined,
    detail: t('elapsed.offlineDetail'),
  };
  if (executionMatches(chat, execution) && execution.phase === 'finished') return {
    kind: 'checking', label: t('elapsed.stepFinished'), elapsed: '', dispatchedElapsed: '', hasBothClocks: false, messageAge: '', startedAt: undefined, latestAt: undefined,
    detail: t('elapsed.stepFinishedDetail'),
  };
  const nativeStart = executionStart(chat, execution, serverNow);
  const dispatchedStart = executionDispatchedStart(chat, execution, serverNow);
  // Whole seconds are a lower bound when the source only identifies a second.
  const nativeElapsed = nativeStart ? elapsedClock(Math.min(nativeStart.at + nativeStart.uncertainty, now), now) : '';
  const rawDispatchedElapsed = dispatchedStart ? elapsedClock(dispatchedStart.at, now) : '';
  const hasBothClocks = !!(nativeElapsed && rawDispatchedElapsed);
  const elapsed = nativeElapsed || rawDispatchedElapsed;
  const dispatchedElapsed = hasBothClocks ? rawDispatchedElapsed : '';
  const activeStart = nativeStart || dispatchedStart;
  const latest = elapsed && activeStart ? messages.filter(m => {
    const identity = m.id ? authors[m.id] : undefined;
    if (m.role !== 'assistant' || m.conversationId && m.conversationId !== chat.id ||
      m.authorKind === 'child' || identity?.kind === 'child' || m.progressScopeConflict || identity?.progressScopeConflict) return false;
    if (m.authorKind !== 'primary' && identity?.kind !== 'primary') return false;
    if ((m.nativeTurnId || identity?.turnId) !== execution.turnId ||
      m.nativeTurnId && m.nativeTurnId !== execution.turnId || identity?.turnId && identity.turnId !== execution.turnId) return false;
    const at = utcTime(m.createdAt);
    // An event inside the uncertain start second does not prove "after start".
    return at >= activeStart.at + activeStart.uncertainty && at <= utcTime(serverNow);
  }).reduce<ClockMessage | undefined>((last, m) => !last || utcTime(m.createdAt) > utcTime(last.createdAt) ? m : last, undefined) : undefined;
  const messageAge = latest ? elapsedClock(latest.createdAt, now) : '';
  const ageSentence = messageAge ? t('elapsed.lastMessageSentence', { age: messageAge }) : '';
  return {
    kind: 'running', label: t('elapsed.working'), elapsed, dispatchedElapsed, hasBothClocks, messageAge,
    startedAt: nativeElapsed ? execution.startedAt as string : rawDispatchedElapsed ? execution.dispatchedAt as string : undefined,
    latestAt: latest?.createdAt,
    detail: hasBothClocks
      ? t('elapsed.bothClocksDetail', { elapsed, dispatched: dispatchedElapsed, age: ageSentence })
      : elapsed
        ? t('elapsed.singleClockDetail', { elapsed, age: ageSentence })
        : t('elapsed.waitingEngineStart'),
  };
}
