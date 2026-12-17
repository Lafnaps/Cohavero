import type { SupportedLocale } from './types.ts';
import { getLocaleMeta } from './registry.ts';

export type DateTimePreset =
  | 'dateTime'
  | 'dateTimeShort'
  | 'dateTimeSeconds'
  | 'timeHM'
  | 'timeHMS'
  | 'monthDayTime'
  | 'shortDate';

const DATE_PRESETS: Readonly<Record<DateTimePreset, Intl.DateTimeFormatOptions>> = {
  dateTime: { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false },
  dateTimeShort: { dateStyle: 'short', timeStyle: 'short' },
  dateTimeSeconds: { dateStyle: 'short', timeStyle: 'medium' },
  timeHM: { hour: '2-digit', minute: '2-digit', hour12: false },
  timeHMS: { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false },
  monthDayTime: { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false },
  shortDate: { year: 'numeric', month: '2-digit', day: '2-digit' },
};

const dateFormatCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatCache = new Map<string, Intl.NumberFormat>();
const relativeFormatCache = new Map<string, Intl.RelativeTimeFormat>();

function getDateFormatter(locale: SupportedLocale, preset: DateTimePreset): Intl.DateTimeFormat {
  const intlLocale = getLocaleMeta(locale).intlLocale;
  const key = `${intlLocale}|${preset}`;
  let formatter = dateFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(intlLocale, DATE_PRESETS[preset]);
    dateFormatCache.set(key, formatter);
  }
  return formatter;
}

function getNumberFormatter(locale: SupportedLocale, maxFractionDigits?: number): Intl.NumberFormat {
  const intlLocale = getLocaleMeta(locale).intlLocale;
  const key = `${intlLocale}|${maxFractionDigits ?? 'def'}`;
  let formatter = numberFormatCache.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(
      intlLocale,
      maxFractionDigits !== undefined ? { maximumFractionDigits: maxFractionDigits } : undefined,
    );
    numberFormatCache.set(key, formatter);
  }
  return formatter;
}

function getRelativeFormatter(locale: SupportedLocale): Intl.RelativeTimeFormat {
  const intlLocale = getLocaleMeta(locale).intlLocale;
  let formatter = relativeFormatCache.get(intlLocale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(intlLocale, { numeric: 'auto' });
    relativeFormatCache.set(intlLocale, formatter);
  }
  return formatter;
}

function toValidDate(value: Date | number | string | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

export interface I18nFormatter {
  readonly locale: SupportedLocale;
  readonly intlLocale: string;
  dateTime(value: Date | number | string | null | undefined, preset?: DateTimePreset, fallback?: string): string;
  time(value: Date | number | string | null | undefined, includeSeconds?: boolean, fallback?: string): string;
  number(value: number, maxFractionDigits?: number): string;
  percent(value: number, maxFractionDigits?: number): string;
  bytes(bytes: number): string;
  relativeSeconds(deltaSeconds: number): string;
}

const BYTE_UNITS: Readonly<Record<SupportedLocale, readonly [string, string, string, string]>> = {
  en: ['B', 'KB', 'MB', 'GB'],
  ru: ['Б', 'КБ', 'МБ', 'ГБ'],
  ar: ['B', 'KB', 'MB', 'GB'],
  'zh-CN': ['B', 'KB', 'MB', 'GB'],
};

const formatterInstanceCache = new Map<SupportedLocale, I18nFormatter>();

/**
 * Cached per-locale formatter using `ar-u-nu-latn` for Arabic so all numerals (dates, times,
 * percentages, bytes, counters) render as Western Arabic 0-9 while preserving locale formatting.
 */
export function getFormatter(locale: SupportedLocale): I18nFormatter {
  const cached = formatterInstanceCache.get(locale);
  if (cached) return cached;
  const intlLocale = getLocaleMeta(locale).intlLocale;
  const units = BYTE_UNITS[locale] ?? BYTE_UNITS.en;

  const fmt: I18nFormatter = {
    locale,
    intlLocale,
    dateTime(value, preset = 'dateTime', fallback = '') {
      const d = toValidDate(value);
      if (!d) return fallback;
      try {
        return getDateFormatter(locale, preset).format(d);
      } catch {
        return fallback;
      }
    },
    time(value, includeSeconds = false, fallback = '') {
      return fmt.dateTime(value, includeSeconds ? 'timeHMS' : 'timeHM', fallback);
    },
    number(value, maxFractionDigits) {
      if (!Number.isFinite(value)) return '0';
      return getNumberFormatter(locale, maxFractionDigits).format(value);
    },
    percent(value, maxFractionDigits = 0) {
      if (!Number.isFinite(value)) return '0%';
      return `${getNumberFormatter(locale, maxFractionDigits).format(value)}%`;
    },
    bytes(rawBytes) {
      if (!Number.isFinite(rawBytes) || rawBytes <= 0) return `0 ${units[0]}`;
      if (rawBytes < 1024) return `${fmt.number(Math.round(rawBytes))} ${units[0]}`;
      if (rawBytes < 1024 * 1024) return `${fmt.number(rawBytes / 1024, 1)} ${units[1]}`;
      if (rawBytes < 1024 * 1024 * 1024) return `${fmt.number(rawBytes / (1024 * 1024), 1)} ${units[2]}`;
      return `${fmt.number(rawBytes / (1024 * 1024 * 1024), 2)} ${units[3]}`;
    },
    relativeSeconds(deltaSeconds) {
      if (!Number.isFinite(deltaSeconds)) return '';
      const abs = Math.abs(deltaSeconds);
      const rtf = getRelativeFormatter(locale);
      if (abs < 60) return rtf.format(Math.round(deltaSeconds), 'second');
      if (abs < 3600) return rtf.format(Math.round(deltaSeconds / 60), 'minute');
      if (abs < 86400) return rtf.format(Math.round(deltaSeconds / 3600), 'hour');
      return rtf.format(Math.round(deltaSeconds / 86400), 'day');
    },
  };

  formatterInstanceCache.set(locale, fmt);
  return fmt;
}
