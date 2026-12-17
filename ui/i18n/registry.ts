import type { LocaleChoice, LocaleMeta, SupportedLocale, TextDirection } from './types.ts';

export const DEFAULT_LOCALE: SupportedLocale = 'en';
export const LOCALE_STORAGE_KEY = 'aw-locale';

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = ['en', 'ru', 'ar', 'zh-CN'] as const;

export const LOCALE_REGISTRY: Readonly<Record<SupportedLocale, LocaleMeta>> = {
  en: {
    id: 'en',
    nativeName: 'English',
    englishName: 'English',
    dir: 'ltr',
    intlLocale: 'en-GB',
    pluralCategories: ['one', 'other'],
  },
  ru: {
    id: 'ru',
    nativeName: 'Русский',
    englishName: 'Russian',
    dir: 'ltr',
    intlLocale: 'ru-RU',
    pluralCategories: ['one', 'few', 'many', 'other'],
  },
  ar: {
    id: 'ar',
    nativeName: 'العربية',
    englishName: 'Arabic',
    dir: 'rtl',
    // P1-1 / Owner decision #2: Always render Western Arabic numerals (0-9) in technical UI.
    intlLocale: 'ar-u-nu-latn',
    pluralCategories: ['zero', 'one', 'two', 'few', 'many', 'other'],
  },
  'zh-CN': {
    id: 'zh-CN',
    nativeName: '简体中文',
    englishName: 'Chinese (Simplified)',
    dir: 'ltr',
    intlLocale: 'zh-CN',
    pluralCategories: ['other'],
  },
} as const;

const SUPPORTED_SET = new Set<string>(SUPPORTED_LOCALES);

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === 'string' && SUPPORTED_SET.has(value);
}

export function isLocaleChoice(value: unknown): value is LocaleChoice {
  return value === 'auto' || isSupportedLocale(value);
}

export function getLocaleMeta(locale: SupportedLocale): LocaleMeta {
  return LOCALE_REGISTRY[locale] ?? LOCALE_REGISTRY[DEFAULT_LOCALE];
}

export function getLocaleDirection(locale: SupportedLocale): TextDirection {
  return getLocaleMeta(locale).dir;
}

/**
 * Normalize a browser BCP-47 tag to a supported Cohavero locale (for explicit `auto` mode only).
 * P1-1: Never silently map Traditional Chinese (`zh-TW`, `zh-HK`, `zh-MO`, `zh-Hant*`) to Simplified `zh-CN`.
 */
export function normalizeBrowserLocaleTag(rawTag: unknown): SupportedLocale | null {
  if (typeof rawTag !== 'string') return null;
  const clean = rawTag.trim().replace(/_/g, '-');
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const subtags = lower.split('-').filter(Boolean);
  const lang = subtags[0];
  if (!lang) return null;

  if (lang === 'en') return 'en';
  if (lang === 'ru') return 'ru';
  if (lang === 'ar') return 'ar';
  if (lang === 'zh') {
    if (subtags.includes('hant') || subtags.includes('tw') || subtags.includes('hk') || subtags.includes('mo')) {
      return null;
    }
    if (subtags.includes('hans') || subtags.includes('cn') || subtags.includes('sg')) {
      return 'zh-CN';
    }
    return null;
  }
  return null;
}

/**
 * Resolve explicit `auto` choice against `navigator.languages`.
 * Falls back strictly to `en` when no supported tag is matched.
 */
export function resolveAutoLocale(browserLanguages?: readonly string[] | null): SupportedLocale {
  if (Array.isArray(browserLanguages)) {
    for (const tag of browserLanguages) {
      const matched = normalizeBrowserLocaleTag(tag);
      if (matched) return matched;
    }
  }
  return DEFAULT_LOCALE;
}

/**
 * Parse diagnostic `?locale=` query parameter.
 * P1-1: Only fixed supported tags are accepted; never persisted to localStorage and never forwarded to API.
 * `pseudo` is allowed only when `allowPseudo` is explicitly enabled (tests / dev builds).
 */
export function parseDiagnosticLocaleParam(
  search: string,
  options?: { allowPseudo?: boolean },
): { locale: SupportedLocale | null; pseudo: boolean } {
  if (!search) return { locale: null, pseudo: false };
  try {
    const params = new URLSearchParams(search);
    const raw = params.get('locale')?.trim();
    if (!raw) return { locale: null, pseudo: false };
    if (raw === 'pseudo' && options?.allowPseudo) {
      return { locale: DEFAULT_LOCALE, pseudo: true };
    }
    if (isSupportedLocale(raw)) {
      return { locale: raw, pseudo: false };
    }
  } catch {
    // Ignore malformed query strings
  }
  return { locale: null, pseudo: false };
}

/**
 * Resolve active locale strictly following Owner decision #3 & P1-1:
 * - No valid stored choice -> ALWAYS `en` (even on Russian OS or unavailable storage).
 * - Explicit `'auto'` -> first supported match in `browserLanguages`, else `en`.
 * - Diagnostic `?locale=` overrides session view without overwriting stored choice.
 */
export function resolveEffectiveLocale(args: {
  storedChoice: unknown;
  browserLanguages?: readonly string[] | null;
  diagnosticLocale?: SupportedLocale | null;
}): { choice: LocaleChoice; locale: SupportedLocale } {
  const choice: LocaleChoice = isLocaleChoice(args.storedChoice) ? args.storedChoice : DEFAULT_LOCALE;
  if (args.diagnosticLocale && isSupportedLocale(args.diagnosticLocale)) {
    return { choice, locale: args.diagnosticLocale };
  }
  if (choice === 'auto') {
    return { choice, locale: resolveAutoLocale(args.browserLanguages) };
  }
  return { choice, locale: choice };
}
