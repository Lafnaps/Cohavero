import {getFormatter} from './i18n/format.ts';
import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';
import type {SupportedLocale} from './i18n/types.ts';

const minute = 60000, hour = 60 * minute, day = 24 * hour;
const resetKnown = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

function resolveI18n(localeOrI18n?: SupportedLocale | Pick<I18nContextValue, 't' | 'fmt' | 'locale'>) {
  if (localeOrI18n && typeof localeOrI18n === 'object') return localeOrI18n;
  const active = getActiveI18n();
  if (typeof localeOrI18n === 'string' && localeOrI18n !== active.locale) {
    return { t: active.t, fmt: getFormatter(localeOrI18n), locale: localeOrI18n };
  }
  return active;
}

/** Display only: reaching resetAt never confirms a new allowance. */
export function quotaReset(
  resetAt: unknown,
  now = Date.now(),
  localeOrI18n?: SupportedLocale | Pick<I18nContextValue, 't' | 'fmt' | 'locale'>,
) {
  const { t, fmt } = resolveI18n(localeOrI18n);
  if (!resetKnown(resetAt)) {
    return {
      state: 'unknown' as const,
      text: t('quota.resetUnknown'),
      compact: t('quota.resetUnknownCompact'),
    };
  }
  const left = resetAt - now;
  if (left <= 0) {
    return {
      state: 'elapsed' as const,
      text: t('quota.resetElapsed'),
      compact: t('quota.resetElapsedCompact'),
    };
  }
  const minutes = Math.ceil(left / minute), days = Math.floor(minutes / (day / minute));
  const hours = Math.floor(minutes % (day / minute) / (hour / minute)), rest = minutes % 60;
  const remaining = left < minute
    ? t('quota.lessThanMinute')
    : days
      ? (hours ? t('quota.daysHours', { days: fmt.number(days), hours: fmt.number(hours) }) : t('quota.days', { days: fmt.number(days) }))
      : hours
        ? (rest ? t('quota.hoursMins', { hours: fmt.number(hours), mins: fmt.number(rest) }) : t('quota.hours', { hours: fmt.number(hours) }))
        : t('quota.mins', { mins: fmt.number(minutes) });
  return {
    state: 'future' as const,
    text: t('quota.resetIn', { remaining }),
    compact: remaining,
  };
}

export const quotaWindowFresh = (w: any, now = Date.now()) =>
  !w.stale && typeof w.used === 'number' && Number.isFinite(w.used) && w.used >= 0 && w.used <= 100 &&
  Number.isFinite(w.observedAt) && w.observedAt > 0 && w.observedAt <= now + minute &&
  now - w.observedAt < 10 * minute && (!resetKnown(w.resetAt) || w.resetAt > now);

export function geminiBucketForModel(model = ''): 'gemini' | 'gemini_3p' {
  return /^(?:claude|gpt-oss)[-_]/i.test((model || '').trim()) ? 'gemini_3p' : 'gemini';
}

export function quotaSummary(
  a: any,
  model: string,
  now = Date.now(),
  localeOrI18n?: SupportedLocale | Pick<I18nContextValue, 't' | 'fmt' | 'locale'>,
) {
  const i18n = resolveI18n(localeOrI18n);
  const { t, fmt } = i18n;
  if (!a) return {text: t('quota.noData'), state: 'unknown'};
  if (a.local) return {text: t('quota.localModel'), state: 'local'};
  const geminiBucket = a.engine === 'gemini' ? geminiBucketForModel(model || a.model) : null;
  const windows = (Array.isArray(a.windows) ? a.windows : []).filter((w: any) =>
    w.scopeType === 'model'
      ? w.scope === model
      : w.scopeType === 'none' &&
        (a.engine === 'codex'
          ? w.bucket === 'codex'
          : a.engine === 'gemini'
            ? w.bucket === geminiBucket || !w.bucket
            : true),
  );
  const geminiHasFreshWindows = a.engine === 'gemini' && !a.authError && windows.length > 0 && windows.every((w: any) => quotaWindowFresh(w, now));
  if (a.engine==='gemini' && !a.authError && !['required','unavailable'].includes(a.authStatus) && !a.hasLogin && !geminiHasFreshWindows)
    return {text: t('quota.geminiUnconfirmed'), state:'unknown'};
  if (a.authError || (!a.hasLogin && !geminiHasFreshWindows)) return {text: t('quota.loginRequired'), state: 'auth'};
  if (a.ordinaryUsageAllowed === false) return {text: t('quota.restricted'), state: 'critical'};
  if (windows.some((w: any) => resetKnown(w.resetAt) && w.resetAt <= now))
    return {text: t('quota.resetElapsed'), compact: t('quota.resetElapsedShort'), state: 'unknown'};
  if (!windows.length || !windows.every((w: any) => quotaWindowFresh(w, now)))
    return {text: t('quota.noFreshData'), state: 'unknown'};
  const limiting = windows.reduce((x: any, y: any) => y.used > x.used ? y : x);
  const remainingRaw = Math.max(0, Math.min(100, 100 - limiting.used));
  const remaining = Math.round(remainingRaw);
  const reset = quotaReset(limiting.resetAt, now, i18n);
  const date = resetKnown(limiting.resetAt) ? fmt.dateTime(limiting.resetAt, 'monthDayTime', '') || null : null;
  const remainingFormatted = fmt.number(remaining);
  const text = reset.state === 'future'
    ? t('quota.remainingWithReset', { remaining: remainingFormatted, remainingTime: reset.compact })
    : reset.state === 'elapsed'
      ? t('quota.remainingWithElapsed', { remaining: remainingFormatted })
      : t('quota.remainingWithUnknown', { remaining: remainingFormatted });
  return {
    text,
    compact: `${remainingFormatted}% · ${reset.compact}`,
    detail: date ? t('quota.resetAtDate', { date }) : reset.text,
    remaining,
    state: remainingRaw <= a.policy.criticalPercent ? 'critical' : remainingRaw <= a.policy.warnPercent ? 'low' : 'available',
  };
}
