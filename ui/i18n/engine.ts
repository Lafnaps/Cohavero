import type { MessageEntryAny, MessageParamValue, PluralCategory, SupportedLocale } from './types.ts';
import { DEFAULT_LOCALE, getLocaleMeta } from './registry.ts';

const pluralRuleCache = new Map<string, Intl.PluralRules>();

function getPluralRules(locale: SupportedLocale): Intl.PluralRules {
  const cached = pluralRuleCache.get(locale);
  if (cached) return cached;
  const rules = new Intl.PluralRules(locale);
  pluralRuleCache.set(locale, rules);
  return rules;
}

const PSEUDO_MAP: Readonly<Record<string, string>> = {
  a: 'à', e: 'ë', i: 'ï', o: 'ö', u: 'ü', y: 'ÿ',
  A: 'À', E: 'Ë', I: 'Ï', O: 'Ö', U: 'Ü',
};

/**
 * Pseudolocalization transform (dev/test only): preserves `{placeholders}`, expands length ~30%
 * and wraps in `[!! … !!]` so missing translations and overflow issues stand out immediately.
 */
export function pseudoTransform(text: string): string {
  const parts = text.split(/(\{[a-zA-Z0-9_]+\})/g);
  const transformed = parts
    .map((part) => {
      if (part.startsWith('{') && part.endsWith('}')) return part;
      let out = '';
      for (const ch of part) {
        out += PSEUDO_MAP[ch] ?? ch;
      }
      return out;
    })
    .join('');
  const padLen = Math.max(2, Math.ceil(text.length * 0.25));
  const pad = '~'.repeat(Math.min(padLen, 18));
  return `[!! ${transformed} ${pad} !!]`;
}

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function sanitizeParamValue(value: unknown, locale: SupportedLocale): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const intlLocale = getLocaleMeta(locale).intlLocale;
    return new Intl.NumberFormat(intlLocale).format(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

function readOwnDataParam(
  params: Readonly<Record<string, MessageParamValue>> | undefined,
  key: string,
): unknown {
  if (!params || typeof params !== 'object') return undefined;
  const d = Object.getOwnPropertyDescriptor(params, key);
  return d && d.enumerable && Object.hasOwn(d, 'value') ? d.value : undefined;
}

export function interpolateTemplate(
  template: string,
  params: Readonly<Record<string, MessageParamValue>> | undefined,
  locale: SupportedLocale,
): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER_RE, (whole, key: string) => {
    if (FORBIDDEN_PARAM_KEYS.has(key)) return whole;
    const raw = readOwnDataParam(params, key);
    if (raw === undefined) return whole;
    const formatted = sanitizeParamValue(raw, locale);
    return formatted !== null ? formatted : whole;
  });
}

export function selectPluralTemplate(
  entry: MessageEntryAny,
  count: unknown,
  locale: SupportedLocale,
): string {
  if (typeof entry === 'string') return entry;
  // P2-1: Strictly accept only a finite JS number (no string/object coercion).
  if (typeof count === 'number' && Number.isFinite(count)) {
    const category = getPluralRules(locale).select(count) as PluralCategory;
    if (Object.prototype.hasOwnProperty.call(entry, category)) {
      const candidate = entry[category];
      if (typeof candidate === 'string') return candidate;
    }
  }
  return entry.other;
}

export interface Translator<Catalog extends Record<string, MessageEntryAny>> {
  readonly locale: SupportedLocale;
  readonly pseudo: boolean;
  t<K extends keyof Catalog & string>(
    key: K,
    params?: Readonly<Record<string, MessageParamValue>>,
  ): string;
  has(key: string): boolean;
  tRaw(key: string, params?: Readonly<Record<string, MessageParamValue>>): string | null;
}

export function createTranslator<Catalog extends Record<string, MessageEntryAny>>(
  locale: SupportedLocale,
  catalog: Catalog,
  fallbackCatalog?: Catalog,
  options?: { pseudo?: boolean },
): Translator<Catalog> {
  const pseudo = options?.pseudo === true;

  const lookup = (key: string): { entry: MessageEntryAny; entryLocale: SupportedLocale } | null => {
    if (FORBIDDEN_PARAM_KEYS.has(key)) return null;
    if (Object.prototype.hasOwnProperty.call(catalog, key)) {
      return { entry: catalog[key]!, entryLocale: locale };
    }
    if (fallbackCatalog && Object.prototype.hasOwnProperty.call(fallbackCatalog, key)) {
      return { entry: fallbackCatalog[key]!, entryLocale: DEFAULT_LOCALE };
    }
    return null;
  };

  const formatEntry = (
    key: string,
    params?: Readonly<Record<string, MessageParamValue>>,
  ): string | null => {
    const found = lookup(key);
    if (!found) return null;
    // P2-1 / F2: Only read an own enumerable data `count` property before plural selection (blocks prototype inheritance & getters).
    const ownCount = readOwnDataParam(params, 'count');
    const rawTemplate = selectPluralTemplate(found.entry, ownCount, found.entryLocale);
    const template = pseudo ? pseudoTransform(rawTemplate) : rawTemplate;
    return interpolateTemplate(template, params, locale);
  };

  return {
    locale,
    pseudo,
    t(key, params) {
      return formatEntry(key, params) ?? key;
    },
    has(key) {
      return lookup(key) !== null;
    },
    tRaw(key, params) {
      return formatEntry(key, params);
    },
  };
}
