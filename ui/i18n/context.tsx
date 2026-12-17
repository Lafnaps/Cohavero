import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { LocaleChoice, MessageParamValue, SupportedLocale, TextDirection } from './types.ts';
import {
  DEFAULT_LOCALE,
  LOCALE_REGISTRY,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  getLocaleDirection,
  getLocaleMeta,
  parseDiagnosticLocaleParam,
  resolveEffectiveLocale,
} from './registry.ts';
import { createTranslator, type Translator } from './engine.ts';
import { getFormatter, type I18nFormatter } from './format.ts';
import {
  LocaleLoadError,
  confirmAndReloadUi,
  defaultCatalogLoader,
  installPreloadErrorHandler,
  type CoreCatalog,
  type LocaleCatalogLoader,
} from './catalog-loader.ts';
import { enCore, type CoreMessageKey, type CoreMessages } from './locales/en/core.ts';
import { loadServerCatalog } from './server-messages.ts';
import { browserStorage, type LocalStore } from '../local-store.ts';

export interface LocaleLoadWarning {
  readonly kind: 'timeout' | 'stale_chunk' | 'network';
  readonly targetLocale: SupportedLocale;
  readonly message: string;
}

export interface I18nContextValue {
  readonly locale: SupportedLocale;
  readonly choice: LocaleChoice;
  readonly dir: TextDirection;
  readonly pseudo: boolean;
  readonly loadingLocale: SupportedLocale | null;
  readonly loadWarning: LocaleLoadWarning | null;
  readonly dismissLoadWarning: () => void;
  readonly setChoice: (next: LocaleChoice) => Promise<boolean>;
  readonly t: <K extends CoreMessageKey>(key: K, params?: Readonly<Record<string, MessageParamValue>>) => string;
  readonly tRaw: (key: string, params?: Readonly<Record<string, MessageParamValue>>) => string | null;
  readonly fmt: I18nFormatter;
}

export function applyDocumentLocale(locale: SupportedLocale): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const meta = getLocaleMeta(locale);
  if (document.documentElement.lang !== meta.id) {
    document.documentElement.lang = meta.id;
  }
  if (document.documentElement.dir !== meta.dir) {
    document.documentElement.dir = meta.dir;
  }
}

export interface BootstrapLocaleState {
  readonly choice: LocaleChoice;
  readonly locale: SupportedLocale;
  readonly catalog: CoreCatalog;
  readonly pseudo: boolean;
  readonly loadWarning: LocaleLoadWarning | null;
}

function readStoredChoice(storage: Pick<LocalStore, 'getItem'>): string | null {
  try {
    return storage.getItem(LOCALE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * Boot-time locale loader (P1-1, P1-5):
 * - Runs in parallel with app connect/prefetch and works identically for standalone `/?preview=<id>`.
 * - Never calls `/api/health` or `config.json`.
 * - Always resolves to `en` when no valid choice is saved.
 * - Falls back safely to `en` with an accessible warning on timeout / stale chunk / offline.
 */
export async function bootstrapLocale(options?: {
  storage?: Pick<LocalStore, 'getItem'>;
  search?: string;
  browserLanguages?: readonly string[];
  allowPseudo?: boolean;
  loader?: LocaleCatalogLoader;
  timeoutMs?: number;
}): Promise<BootstrapLocaleState> {
  installPreloadErrorHandler();
  const storage = options?.storage ?? browserStorage;
  const search = options?.search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const browserLanguages =
    options?.browserLanguages ??
    (typeof navigator !== 'undefined' ? navigator.languages : undefined);
  const loader = options?.loader ?? defaultCatalogLoader;
  const allowPseudo = options?.allowPseudo ?? Boolean((import.meta as any).env?.DEV);

  const diag = parseDiagnosticLocaleParam(search, { allowPseudo });
  const stored = readStoredChoice(storage);
  const resolved = resolveEffectiveLocale({
    storedChoice: stored,
    browserLanguages,
    diagnosticLocale: diag.locale,
  });

  if (resolved.locale === DEFAULT_LOCALE) {
    applyDocumentLocale(DEFAULT_LOCALE);
    return {
      choice: resolved.choice,
      locale: DEFAULT_LOCALE,
      catalog: enCore,
      pseudo: diag.pseudo,
      loadWarning: null,
    };
  }

  // Apply target dir/lang optimistically only once loaded so failed loads never leave mismatched RTL/EN.
  try {
    const [catalog] = await Promise.all([
      loader.load(resolved.locale, { timeoutMs: options?.timeoutMs }),
      loader === defaultCatalogLoader
        ? loadServerCatalog(resolved.locale, { timeoutMs: options?.timeoutMs })
        : Promise.resolve(null),
    ]);
    applyDocumentLocale(resolved.locale);
    return {
      choice: resolved.choice,
      locale: resolved.locale,
      catalog,
      pseudo: diag.pseudo,
      loadWarning: null,
    };
  } catch (err) {
    applyDocumentLocale(DEFAULT_LOCALE);
    const kind = err instanceof LocaleLoadError ? err.kind : 'network';
    const fallbackTranslator = createTranslator(DEFAULT_LOCALE, enCore);
    const targetName = getLocaleMeta(resolved.locale).nativeName;
    const message =
      kind === 'stale_chunk'
        ? fallbackTranslator.t('lang.chunkOutdated', { language: targetName })
        : fallbackTranslator.t('lang.loadFailed', {
            language: targetName,
            fallback: getLocaleMeta(DEFAULT_LOCALE).nativeName,
          });
    return {
      choice: resolved.choice,
      locale: DEFAULT_LOCALE,
      catalog: enCore,
      pseudo: diag.pseudo,
      loadWarning: { kind, targetLocale: resolved.locale, message },
    };
  }
}

const defaultTranslator = createTranslator<CoreMessages>(DEFAULT_LOCALE, enCore);

let activeSnapshot: I18nContextValue = {
  locale: DEFAULT_LOCALE,
  choice: DEFAULT_LOCALE,
  dir: 'ltr',
  pseudo: false,
  loadingLocale: null,
  loadWarning: null,
  dismissLoadWarning: () => {},
  setChoice: async () => false,
  t: (key, params) => defaultTranslator.t(key, params),
  tRaw: (key, params) => defaultTranslator.tRaw(key, params),
  fmt: getFormatter(DEFAULT_LOCALE),
};

/** Read-only snapshot for React ErrorBoundary class components (e.g. `ui/lazy-panel.tsx`). */
export function getActiveI18n(): I18nContextValue {
  return activeSnapshot;
}

const I18nContext = createContext<I18nContextValue>(activeSnapshot);

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export interface I18nProviderProps {
  initial?: BootstrapLocaleState;
  storage?: Pick<LocalStore, 'getItem' | 'setItem'>;
  loader?: LocaleCatalogLoader;
  children?: React.ReactNode;
}

export function I18nProvider({
  initial,
  storage = browserStorage,
  loader = defaultCatalogLoader,
  children,
}: I18nProviderProps) {
  const [locale, setLocale] = useState<SupportedLocale>(initial?.locale ?? DEFAULT_LOCALE);
  const [choice, setChoiceState] = useState<LocaleChoice>(initial?.choice ?? DEFAULT_LOCALE);
  const [catalog, setCatalog] = useState<CoreCatalog>(initial?.catalog ?? enCore);
  const [pseudo] = useState<boolean>(initial?.pseudo ?? false);
  const [loadingLocale, setLoadingLocale] = useState<SupportedLocale | null>(null);
  const [loadWarning, setLoadWarning] = useState<LocaleLoadWarning | null>(initial?.loadWarning ?? null);

  // Monotonic sequence guard (P1-5): prevents out-of-order async switches (e.g. ru -> ar -> zh-CN).
  const requestSeqRef = useRef(0);

  useEffect(() => {
    applyDocumentLocale(locale);
  }, [locale]);

  const translator: Translator<CoreCatalog> = useMemo(
    () => createTranslator(locale, catalog, enCore, { pseudo }),
    [locale, catalog, pseudo],
  );
  const fmt = useMemo(() => getFormatter(locale), [locale]);
  const dir = getLocaleDirection(locale);

  const dismissLoadWarning = useCallback(() => setLoadWarning(null), []);

  const setChoice = useCallback(
    async (nextChoice: LocaleChoice): Promise<boolean> => {
      const seq = ++requestSeqRef.current;
      const browserLanguages =
        typeof navigator !== 'undefined' ? navigator.languages : undefined;
      const resolved = resolveEffectiveLocale({
        storedChoice: nextChoice,
        browserLanguages,
      });
      const targetLocale = resolved.locale;

      if (targetLocale === locale && loader.getCached(targetLocale)) {
        // P1-5: Returning to the active locale supersedes any pending load and clears busy state.
        setLoadingLocale(null);
        setChoiceState(nextChoice);
        setLoadWarning(null);
        try {
          storage.setItem(LOCALE_STORAGE_KEY, nextChoice);
        } catch {
          // Handled by LocalStore warning banner
        }
        return true;
      }

      setLoadingLocale(targetLocale);
      try {
        const [nextCatalog] = await Promise.all([
          loader.load(targetLocale),
          loader === defaultCatalogLoader ? loadServerCatalog(targetLocale) : Promise.resolve(null),
        ]);
        if (seq !== requestSeqRef.current) return false;
        applyDocumentLocale(targetLocale);
        setLocale(targetLocale);
        setCatalog(nextCatalog);
        setChoiceState(nextChoice);
        setLoadWarning(null);
        setLoadingLocale(null);
        try {
          storage.setItem(LOCALE_STORAGE_KEY, nextChoice);
        } catch {
          // Handled by LocalStore warning banner
        }
        return true;
      } catch (err) {
        if (seq !== requestSeqRef.current) return false;
        // P1-5: Keep previous active locale and DO NOT overwrite localStorage on load failure.
        setLoadingLocale(null);
        const kind = err instanceof LocaleLoadError ? err.kind : 'network';
        const targetName = getLocaleMeta(targetLocale).nativeName;
        const message =
          kind === 'stale_chunk'
            ? translator.t('lang.chunkOutdated', { language: targetName })
            : translator.t('lang.loadFailed', {
                language: targetName,
                fallback: getLocaleMeta(locale).nativeName,
              });
        setLoadWarning({ kind, targetLocale, message });
        return false;
      }
    },
    [locale, loader, storage, translator],
  );

  const value: I18nContextValue = useMemo(
    () => ({
      locale,
      choice,
      dir,
      pseudo,
      loadingLocale,
      loadWarning,
      dismissLoadWarning,
      setChoice,
      t: (key, params) => translator.t(key, params),
      tRaw: (key, params) => translator.tRaw(key, params),
      fmt,
    }),
    [locale, choice, dir, pseudo, loadingLocale, loadWarning, dismissLoadWarning, setChoice, translator, fmt],
  );

  activeSnapshot = value;

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/**
 * Top-level locale load recovery banner (P1-2 / P1-3 / P1-5).
 * Mounted directly inside `I18nProvider` above preview / ConnectionGate / App
 * so stale-chunk or offline recovery works consistently across every entry mode.
 */
export function LocaleLoadBanner() {
  const { loadWarning, dismissLoadWarning, t } = useI18n();
  if (!loadWarning) return null;
  return (
    <div role="status" className="i18n-load-banner">
      <span>{loadWarning.message}</span>
      <div className="i18n-load-banner-actions">
        {loadWarning.kind === 'stale_chunk' && (
          <button
            type="button"
            onClick={() => confirmAndReloadUi(t('app.reloadUnsavedConfirm'))}
          >
            {t('lang.reloadButton')}
          </button>
        )}
        <button type="button" aria-label={t('status.dismiss')} onClick={dismissLoadWarning}>
          ×
        </button>
      </div>
    </div>
  );
}

export function LanguageSwitcher({
  compact = false,
  className = '',
}: {
  compact?: boolean;
  className?: string;
}) {
  const { choice, loadingLocale, setChoice, t } = useI18n();
  return (
    <label className={`i18n-switcher${compact ? ' is-compact' : ''}${className ? ' ' + className : ''}`}>
      {!compact && <span className="i18n-switcher-label">{t('lang.label')}</span>}
      <select
        className="i18n-switcher-select"
        aria-label={t('lang.selectAria')}
        value={choice}
        disabled={loadingLocale !== null}
        onChange={(e) => {
          void setChoice(e.target.value as LocaleChoice);
        }}
      >
        {SUPPORTED_LOCALES.map((id) => (
          <option key={id} value={id}>
            {LOCALE_REGISTRY[id].nativeName}
          </option>
        ))}
        <option value="auto">{t('lang.auto')}</option>
      </select>
    </label>
  );
}
