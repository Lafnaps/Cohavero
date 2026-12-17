import type { HelpCatalog, SupportedLocale } from './types.ts';
import type { HelpDialogLabels } from './help-locales/en.ts';
import { DEFAULT_LOCALE_LOAD_TIMEOUT_MS, LocaleLoadError, isStaleChunkError } from './catalog-loader.ts';

export interface LoadedHelpBundle {
  readonly catalog: HelpCatalog;
  readonly dialog: HelpDialogLabels;
}

/**
 * Fixed static dynamic-import map (P1-5, §4.1.4):
 * ALL four Help catalogs (including `en`) are strictly lazy chunks loaded ONLY when HelpDialog opens.
 */
const HELP_IMPORTERS: Readonly<Record<SupportedLocale, () => Promise<LoadedHelpBundle>>> = {
  en: () => import('./help-locales/en.ts').then((m) => ({ catalog: m.enHelp, dialog: m.dialog })),
  ru: () => import('./help-locales/ru.ts').then((m) => ({ catalog: m.ruHelp, dialog: m.dialog })),
  ar: () => import('./help-locales/ar.ts').then((m) => ({ catalog: m.arHelp, dialog: m.dialog })),
  'zh-CN': () => import('./help-locales/zh-CN.ts').then((m) => ({ catalog: m.zhCNHelp, dialog: m.dialog })),
};

export interface HelpBundleLoader {
  getCached(locale: SupportedLocale): LoadedHelpBundle | null;
  load(locale: SupportedLocale, opts?: { timeoutMs?: number }): Promise<LoadedHelpBundle>;
  clearCache(): void;
}

export function createHelpBundleLoader(
  importers: Readonly<Record<SupportedLocale, () => Promise<LoadedHelpBundle>>> = HELP_IMPORTERS,
): HelpBundleLoader {
  const resolvedHelp = new Map<SupportedLocale, LoadedHelpBundle>();
  const inflightHelp = new Map<SupportedLocale, Promise<LoadedHelpBundle>>();

  return {
    getCached(locale) {
      return resolvedHelp.get(locale) ?? null;
    },
    async load(locale, opts) {
      const cached = resolvedHelp.get(locale);
      if (cached) return cached;

      const importer = importers[locale];
      if (!importer) {
        throw new LocaleLoadError(locale, 'network', `Unsupported help locale: ${locale}`);
      }

      let attempt = inflightHelp.get(locale);
      if (!attempt) {
        const created: Promise<LoadedHelpBundle> = Promise.resolve()
          .then(() => importer())
          .then((bundle) => {
            if (!bundle || !bundle.catalog || !Array.isArray(bundle.catalog.topics)) {
              throw new LocaleLoadError(locale, 'network', `Invalid help catalog for ${locale}`);
            }
            // F6: Only commit resolved bundle when this exact attempt is still the active inflight promise.
            if (inflightHelp.get(locale) === created) {
              inflightHelp.delete(locale);
              resolvedHelp.set(locale, bundle);
            }
            return resolvedHelp.get(locale) ?? bundle;
          })
          .catch((err) => {
            if (inflightHelp.get(locale) === created) {
              inflightHelp.delete(locale);
            }
            if (err instanceof LocaleLoadError) throw err;
            const kind = isStaleChunkError(err) ? 'stale_chunk' : 'network';
            throw new LocaleLoadError(
              locale,
              kind,
              err instanceof Error ? err.message : String(err || 'Help load failed'),
              err,
            );
          });
        attempt = created;
        inflightHelp.set(locale, created);
      }

      const timeoutMs = opts?.timeoutMs ?? DEFAULT_LOCALE_LOAD_TIMEOUT_MS;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return attempt;

      const currentAttempt = attempt;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // F6: Evict only this timed-out attempt so retry launches a fresh import cleanly.
          if (inflightHelp.get(locale) === currentAttempt) {
            inflightHelp.delete(locale);
          }
          reject(new LocaleLoadError(locale, 'timeout', `Timed out loading help for ${locale}`));
        }, timeoutMs);
      });

      try {
        return await Promise.race([currentAttempt, timeoutPromise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    clearCache() {
      resolvedHelp.clear();
      inflightHelp.clear();
    },
  };
}

export const defaultHelpBundleLoader = createHelpBundleLoader();

export function getCachedHelpBundle(locale: SupportedLocale): LoadedHelpBundle | null {
  return defaultHelpBundleLoader.getCached(locale);
}

export function loadHelpBundle(
  locale: SupportedLocale,
  opts?: { timeoutMs?: number },
): Promise<LoadedHelpBundle> {
  return defaultHelpBundleLoader.load(locale, opts);
}

export function clearHelpBundleCache(): void {
  defaultHelpBundleLoader.clearCache();
}
