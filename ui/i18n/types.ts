/**
 * Pure type definitions for Cohavero i18n.
 * IMPORTANT (P2-3): This module MUST NOT import any locale catalog values so types/tests
 * never pull inactive locale dictionaries into the initial Vite entry chunk.
 */

export type SupportedLocale = 'en' | 'ru' | 'ar' | 'zh-CN';
export type LocaleChoice = SupportedLocale | 'auto';
export type TextDirection = 'ltr' | 'rtl';

export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';

export interface PluralCategoryMap {
  en: 'one' | 'other';
  ru: 'one' | 'few' | 'many' | 'other';
  ar: 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';
  'zh-CN': 'other';
}

export type PluralFormsFor<L extends SupportedLocale> = Record<PluralCategoryMap[L], string>;

export type PluralFormsAny = Partial<Record<PluralCategory, string>> & { other: string };

export type MessageParamValue = string | number | boolean;
export type MessageParams = Readonly<Record<string, MessageParamValue>>;

export type MessageEntryFor<L extends SupportedLocale> = string | PluralFormsFor<L>;
export type MessageEntryAny = string | PluralFormsAny;

/**
 * Extract placeholder variable names `{foo}` from a template string at compile time.
 */
export type ExtractPlaceholders<S extends string> =
  S extends `${string}{${infer Param}}${infer Rest}`
    ? Param | ExtractPlaceholders<Rest>
    : never;

export type EntryPlaceholders<E> =
  E extends string
    ? ExtractPlaceholders<E>
    : E extends Record<string, string>
      ? ExtractPlaceholders<E[keyof E]> | 'count'
      : never;

/**
 * Strict catalog constraint for non-canonical locales (`ru`, `ar`, `zh-CN`):
 * - Must define the exact same set of semantic message keys as canonical `en`.
 * - Plain string keys stay plain strings; plural keys use the target locale's CLDR plural categories.
 */
export type StrictLocaleCatalog<Canonical extends Record<string, MessageEntryAny>, L extends SupportedLocale> = {
  [K in keyof Canonical]: Canonical[K] extends string ? string : PluralFormsFor<L>;
};

export type ParamsForEntry<E> = [EntryPlaceholders<E>] extends [never]
  ? Record<string, never> | undefined
  : Record<EntryPlaceholders<E>, MessageParamValue>;

export interface LocaleMeta {
  readonly id: SupportedLocale;
  readonly nativeName: string;
  readonly englishName: string;
  readonly dir: TextDirection;
  /** BCP-47 tag used with Intl.DateTimeFormat / Intl.NumberFormat (`ar-u-nu-latn` forces ASCII 0-9). */
  readonly intlLocale: string;
  readonly pluralCategories: readonly PluralCategory[];
}

export interface ServerMessageDescriptor {
  readonly key?: string;
  readonly code?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly fallback?: string;
}

export interface HelpTopic {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly keywords: string;
  readonly body: string;
  readonly related: readonly string[];
}

export interface HelpUiStrings {
  readonly dialogTitle: string;
  readonly searchPlaceholder: string;
  readonly searchAriaLabel: string;
  readonly clearSearch: string;
  readonly backToHome: string;
  readonly relatedHeading: string;
  readonly noResults: string;
  readonly close: string;
  readonly loadError: string;
  readonly loading: string;
}

export interface HelpCatalog {
  readonly ui: HelpUiStrings;
  readonly topics: readonly HelpTopic[];
}
