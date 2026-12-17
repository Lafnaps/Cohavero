export type {
  SupportedLocale,
  LocaleChoice,
  TextDirection,
  PluralCategory,
  PluralFormsFor,
  PluralFormsAny,
  MessageParamValue,
  MessageParams,
  MessageEntryAny,
  StrictLocaleCatalog,
  LocaleMeta,
  ServerMessageDescriptor,
  HelpTopic,
  HelpUiStrings,
  HelpCatalog,
} from './types.ts';

export {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  LOCALE_REGISTRY,
  isSupportedLocale,
  isLocaleChoice,
  getLocaleMeta,
  getLocaleDirection,
  normalizeBrowserLocaleTag,
  resolveAutoLocale,
  parseDiagnosticLocaleParam,
  resolveEffectiveLocale,
} from './registry.ts';

export {
  createTranslator,
  interpolateTemplate,
  selectPluralTemplate,
  pseudoTransform,
  type Translator,
} from './engine.ts';

export {
  getFormatter,
  type I18nFormatter,
  type DateTimePreset,
} from './format.ts';

export {
  createCatalogLoader,
  defaultCatalogLoader,
  installPreloadErrorHandler,
  subscribePreloadErrors,
  isStaleChunkError,
  confirmAndReloadUi,
  LocaleLoadError,
  DEFAULT_LOCALE_LOAD_TIMEOUT_MS,
  type CoreCatalog,
  type LocaleCatalogLoader,
  type LocaleLoadErrorKind,
} from './catalog-loader.ts';

export {
  I18nProvider,
  LanguageSwitcher,
  LocaleLoadBanner,
  useI18n,
  getActiveI18n,
  applyDocumentLocale,
  bootstrapLocale,
  type I18nContextValue,
  type BootstrapLocaleState,
  type LocaleLoadWarning,
} from './context.tsx';

export { isImeComposing } from './use-ime.ts';
export {
  createServerCatalogLoader,
  defaultServerCatalogLoader,
  loadServerCatalog,
  getCachedServerCatalog,
  clearServerCatalogCache,
  translateServerKey,
  translateServerError,
  captureServerError,
  renderStoredUiError,
  translateLaneEligibility,
  translateTaskReason,
  translateProgressEventI18n,
  eligibilityKeys,
  legacyErrorKey,
  readServerMessage,
  reasonKey,
  validateServerParams,
  type ServerCatalog,
  type ServerCatalogLoader,
  type SafeCapturedServerError,
  type StoredUiError,
  type LocalizedLaneEligibility,
  type ErrorContext,
  type ServerMessageKey,
} from './server-messages.ts';
export type { CoreMessages, CoreMessageKey } from './locales/en/core.ts';
