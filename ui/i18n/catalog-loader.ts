import type { MessageEntryAny, SupportedLocale } from './types.ts';
import { DEFAULT_LOCALE } from './registry.ts';
import { enCore, type CoreMessages } from './locales/en/core.ts';

export type CoreCatalog = Record<keyof CoreMessages & string, MessageEntryAny>;

export const DEFAULT_LOCALE_LOAD_TIMEOUT_MS = 6000;

export type LocaleLoadErrorKind = 'timeout' | 'stale_chunk' | 'network';

export class LocaleLoadError extends Error {
  readonly kind: LocaleLoadErrorKind;
  readonly locale: SupportedLocale;
  readonly causeError?: unknown;

  constructor(locale: SupportedLocale, kind: LocaleLoadErrorKind, message: string, causeError?: unknown) {
    super(message);
    this.name = 'LocaleLoadError';
    this.locale = locale;
    this.kind = kind;
    this.causeError = causeError;
  }
}

export function isStaleChunkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    /failed to fetch dynamically imported module/i.test(msg) ||
    /importing a module script failed/i.test(msg) ||
    /unable to preload css/i.test(msg) ||
    /expected a javascript|mime type of "text\/html"|strict mime type checking/i.test(msg) ||
    /loading chunk|chunkloaderror/i.test(msg)
  );
}

/**
 * Unified manual UI reload action with unsent-draft/attachments confirmation (P1-3 / P1-5).
 * Returns `true` if reload was invoked, `false` if cancelled by the user.
 */
export function confirmAndReloadUi(
  message: string,
  deps?: {
    confirm?: (msg: string) => boolean;
    reload?: () => void;
  },
): boolean {
  const confirmFn =
    deps?.confirm ??
    (typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? (msg: string) => window.confirm(msg)
      : null);
  if (confirmFn && !confirmFn(message)) {
    return false;
  }
  const reloadFn =
    deps?.reload ??
    (typeof window !== 'undefined' && typeof window.location?.reload === 'function'
      ? () => window.location.reload()
      : null);
  reloadFn?.();
  return true;
}

/**
 * Fixed static import map (P1-5): never accepts user-controlled paths or arbitrary specifiers.
 * Non-English locales compile into separate Vite lazy chunks and stay out of `modulepreload`.
 */
const CORE_IMPORTERS: Readonly<Record<SupportedLocale, () => Promise<CoreCatalog>>> = {
  en: () => Promise.resolve(enCore),
  ru: () =>
    import('./locales/ru/core.ts').then((m) => {
      if (!m || typeof m.ruCore !== 'object') {
        throw new LocaleLoadError('ru', 'stale_chunk', 'Empty locale module for ru');
      }
      return m.ruCore;
    }),
  ar: () =>
    import('./locales/ar/core.ts').then((m) => {
      if (!m || typeof m.arCore !== 'object') {
        throw new LocaleLoadError('ar', 'stale_chunk', 'Empty locale module for ar');
      }
      return m.arCore;
    }),
  'zh-CN': () =>
    import('./locales/zh-CN/core.ts').then((m) => {
      if (!m || typeof m.zhCNCore !== 'object') {
        throw new LocaleLoadError('zh-CN', 'stale_chunk', 'Empty locale module for zh-CN');
      }
      return m.zhCNCore;
    }),
};

export interface LocaleCatalogLoader {
  getCached(locale: SupportedLocale): CoreCatalog | null;
  load(locale: SupportedLocale, opts?: { timeoutMs?: number }): Promise<CoreCatalog>;
  clearCache(): void;
}

export function createCatalogLoader(
  importers: Readonly<Record<SupportedLocale, () => Promise<CoreCatalog>>> = CORE_IMPORTERS,
): LocaleCatalogLoader {
  const resolved = new Map<SupportedLocale, CoreCatalog>([[DEFAULT_LOCALE, enCore]]);
  const inflight = new Map<SupportedLocale, Promise<CoreCatalog>>();

  return {
    getCached(locale) {
      return resolved.get(locale) ?? null;
    },
    async load(locale, opts) {
      const existing = resolved.get(locale);
      if (existing) return existing;

      const importer = importers[locale];
      if (!importer) {
        throw new LocaleLoadError(locale, 'network', `Unsupported locale: ${locale}`);
      }

      let attempt = inflight.get(locale);
      if (!attempt) {
        const created: Promise<CoreCatalog> = Promise.resolve()
          .then(() => importer())
          .then((catalog) => {
            if (!catalog || typeof catalog !== 'object') {
              throw new LocaleLoadError(locale, 'stale_chunk', `Invalid locale catalog for ${locale}`);
            }
            // F6: Commit resolved catalog ONLY if this exact attempt is still the active inflight promise.
            if (inflight.get(locale) === created) {
              inflight.delete(locale);
              resolved.set(locale, catalog);
            }
            return resolved.get(locale) ?? catalog;
          })
          .catch((err) => {
            // P1-5: Evict only this specific attempt so a newer retry is never clobbered.
            if (inflight.get(locale) === created) {
              inflight.delete(locale);
            }
            if (err instanceof LocaleLoadError) throw err;
            const kind: LocaleLoadErrorKind = isStaleChunkError(err) ? 'stale_chunk' : 'network';
            throw new LocaleLoadError(
              locale,
              kind,
              err instanceof Error ? err.message : String(err || 'Locale load failed'),
              err,
            );
          });
        attempt = created;
        inflight.set(locale, created);
      }

      const timeoutMs = opts?.timeoutMs ?? DEFAULT_LOCALE_LOAD_TIMEOUT_MS;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return attempt;

      const currentAttempt = attempt;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // P1-5: Invalidate this timed-out attempt so a subsequent retry launches a fresh import.
          if (inflight.get(locale) === currentAttempt) {
            inflight.delete(locale);
          }
          reject(new LocaleLoadError(locale, 'timeout', `Timed out loading locale ${locale}`));
        }, timeoutMs);
      });

      try {
        return await Promise.race([currentAttempt, timeoutPromise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    clearCache() {
      resolved.clear();
      resolved.set(DEFAULT_LOCALE, enCore);
      inflight.clear();
    },
  };
}

export const defaultCatalogLoader = createCatalogLoader();

let preloadListenerInstalled = false;
const preloadErrorListeners = new Set<(event: Event) => void>();

/**
 * Observe Vite `vite:preloadError` WITHOUT calling `preventDefault()` (P1-2 / P1-5).
 * Vite rethrows the original chunk error only when `!event.defaultPrevented`, ensuring
 * both `catalog-loader` and `PanelError` receive the true stale-chunk/MIME error.
 */
export function installPreloadErrorHandler(): void {
  if (preloadListenerInstalled || typeof window === 'undefined') return;
  preloadListenerInstalled = true;
  window.addEventListener('vite:preloadError', (event: Event) => {
    for (const listener of preloadErrorListeners) {
      try {
        listener(event);
      } catch {
        // Never let a listener break error isolation
      }
    }
  });
}

export function subscribePreloadErrors(listener: (event: Event) => void): () => void {
  installPreloadErrorHandler();
  preloadErrorListeners.add(listener);
  return () => {
    preloadErrorListeners.delete(listener);
  };
}
