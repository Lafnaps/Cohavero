import type { MessageEntryAny, MessageParams, SupportedLocale } from './types.ts';
import { DEFAULT_LOCALE } from './registry.ts';
import { createTranslator, type Translator } from './engine.ts';
import { DEFAULT_LOCALE_LOAD_TIMEOUT_MS, LocaleLoadError, isStaleChunkError } from './catalog-loader.ts';
import type { CoreMessageKey } from './locales/en/core.ts';
import { enServer } from './server-locales/en.ts';
import {
  eligibilityKeys,
  isErrorKeyConsistentWithEnvelope,
  legacyErrorKey,
  readErrorDescriptor,
  readOwnDataDescriptor,
  readServerMessage,
  reasonKey,
  validateServerParams,
  type ErrorContext,
  type ServerMessageKey,
} from './server-locales/schema.ts';
import {
  validLaneEligibilityV2,
  type LaneEligibilityV2,
} from '../../src/lane-availability.ts';

export type ServerCatalog = Record<ServerMessageKey, MessageEntryAny>;

/**
 * Fixed static dynamic-import map (PLAN-FINAL §3.4):
 * `enServer` is statically available in entry; `ru`, `ar`, `zh-CN` stay in lazy chunks out of `modulepreload`.
 */
const SERVER_IMPORTERS: Readonly<Record<SupportedLocale, () => Promise<ServerCatalog>>> = {
  en: () => Promise.resolve(enServer),
  ru: () =>
    import('./server-locales/ru.ts').then((m) => {
      if (!m || typeof m.ruServer !== 'object') {
        throw new LocaleLoadError('ru', 'stale_chunk', 'Empty server locale module for ru');
      }
      return m.ruServer;
    }),
  ar: () =>
    import('./server-locales/ar.ts').then((m) => {
      if (!m || typeof m.arServer !== 'object') {
        throw new LocaleLoadError('ar', 'stale_chunk', 'Empty server locale module for ar');
      }
      return m.arServer;
    }),
  'zh-CN': () =>
    import('./server-locales/zh-CN.ts').then((m) => {
      if (!m || typeof m.zhCNServer !== 'object') {
        throw new LocaleLoadError('zh-CN', 'stale_chunk', 'Empty server locale module for zh-CN');
      }
      return m.zhCNServer;
    }),
};

export interface ServerCatalogLoader {
  getCached(locale: SupportedLocale): ServerCatalog | null;
  getTranslator(locale: SupportedLocale): Translator<ServerCatalog>;
  load(locale: SupportedLocale, opts?: { timeoutMs?: number }): Promise<ServerCatalog>;
  clearCache(): void;
}

export function createServerCatalogLoader(
  importers: Readonly<Record<SupportedLocale, () => Promise<ServerCatalog>>> = SERVER_IMPORTERS,
): ServerCatalogLoader {
  const resolvedServer = new Map<SupportedLocale, ServerCatalog>([[DEFAULT_LOCALE, enServer]]);
  const inflightServer = new Map<SupportedLocale, Promise<ServerCatalog>>();
  const translatorCache = new Map<SupportedLocale, Translator<ServerCatalog>>();

  return {
    getCached(locale) {
      return resolvedServer.get(locale) ?? null;
    },
    getTranslator(locale) {
      const dict = resolvedServer.get(locale) ?? enServer;
      const effectiveLocale = resolvedServer.has(locale) ? locale : DEFAULT_LOCALE;
      let cached = translatorCache.get(effectiveLocale);
      if (!cached) {
        cached = createTranslator<ServerCatalog>(effectiveLocale, dict, enServer);
        translatorCache.set(effectiveLocale, cached);
      }
      return cached;
    },
    async load(locale, opts) {
      const cached = resolvedServer.get(locale);
      if (cached) return cached;

      const importer = importers[locale];
      if (!importer) {
        throw new LocaleLoadError(locale, 'network', `Unsupported server locale: ${locale}`);
      }

      let attempt = inflightServer.get(locale);
      if (!attempt) {
        const created: Promise<ServerCatalog> = Promise.resolve()
          .then(() => importer())
          .then((catalog) => {
            if (!catalog || typeof catalog !== 'object') {
              throw new LocaleLoadError(locale, 'stale_chunk', `Invalid server catalog for ${locale}`);
            }
            // F6: Commit resolved catalog & clear translator cache ONLY if this exact attempt is still active.
            if (inflightServer.get(locale) === created) {
              inflightServer.delete(locale);
              resolvedServer.set(locale, catalog);
              translatorCache.delete(locale);
            }
            return resolvedServer.get(locale) ?? catalog;
          })
          .catch((err) => {
            if (inflightServer.get(locale) === created) {
              inflightServer.delete(locale);
            }
            if (err instanceof LocaleLoadError) throw err;
            const kind = isStaleChunkError(err) ? 'stale_chunk' : 'network';
            throw new LocaleLoadError(
              locale,
              kind,
              err instanceof Error ? err.message : String(err || 'Server locale load failed'),
              err,
            );
          });
        attempt = created;
        inflightServer.set(locale, created);
      }

      const timeoutMs = opts?.timeoutMs ?? DEFAULT_LOCALE_LOAD_TIMEOUT_MS;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return attempt;

      const currentAttempt = attempt;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (inflightServer.get(locale) === currentAttempt) {
            inflightServer.delete(locale);
          }
          reject(new LocaleLoadError(locale, 'timeout', `Timed out loading server locale ${locale}`));
        }, timeoutMs);
      });

      try {
        return await Promise.race([currentAttempt, timeoutPromise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    clearCache() {
      resolvedServer.clear();
      resolvedServer.set(DEFAULT_LOCALE, enServer);
      inflightServer.clear();
      translatorCache.clear();
    },
  };
}

export const defaultServerCatalogLoader = createServerCatalogLoader();

export function getCachedServerCatalog(locale: SupportedLocale): ServerCatalog | null {
  return defaultServerCatalogLoader.getCached(locale);
}

export function loadServerCatalog(
  locale: SupportedLocale,
  opts?: { timeoutMs?: number },
): Promise<ServerCatalog> {
  return defaultServerCatalogLoader.load(locale, opts);
}

export function clearServerCatalogCache(): void {
  defaultServerCatalogLoader.clearCache();
}

export function translateServerKey(
  key: ServerMessageKey,
  params?: MessageParams,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  return defaultServerCatalogLoader.getTranslator(locale).t(key, params);
}

function isKeyDomainAllowedForContext(
  key: ServerMessageKey,
  context: ErrorContext,
  code: unknown,
  outcome: unknown,
): boolean {
  if (context === 'proxy') return key.startsWith('proxy.');
  if (key.startsWith('proxy.')) {
    return key === 'proxy.tooLarge' || key === 'proxy.length' || legacyErrorKey('proxy', code, outcome) === key;
  }
  if (context === 'command') return key.startsWith('command.');
  if (context === 'confirm') return key.startsWith('control.') || key.startsWith('command.');
  if (context === 'answer') return key.startsWith('control.') || key.startsWith('command.');
  if (context === 'settings') return key.startsWith('settings.') || key.startsWith('command.');
  if (context === 'progress') return key.startsWith('progress.');
  if (context === 'document') return key.startsWith('document.') || key === 'web.document' || key === 'web.image';
  if (context === 'web') return key.startsWith('web.');
  return false;
}

function isSamePrimaryDomain(key: ServerMessageKey, context: ErrorContext): boolean {
  if (context === 'command') return key.startsWith('command.');
  if (context === 'settings') return key.startsWith('settings.');
  if (context === 'progress') return key.startsWith('progress.');
  if (context === 'document') return key.startsWith('document.');
  if (context === 'web') return key.startsWith('web.');
  if (context === 'proxy') return key.startsWith('proxy.');
  if (context === 'confirm' || context === 'answer') return key.startsWith('control.') || key.startsWith('command.');
  return false;
}

function readOriginalErrorText(err: object, fallback?: string): string {
  const msg = readOwnDataDescriptor(err, 'message', err instanceof Error)?.value;
  if (typeof msg === 'string' && msg.trim()) return msg;
  const errStr = readOwnDataDescriptor(err, 'error')?.value;
  if (typeof errStr === 'string' && errStr.trim()) return errStr;
  if (typeof fallback === 'string' && fallback.trim()) return fallback;
  return '';
}

/**
 * Translate a server error following P1-3 / F1 / F2 invariants:
 * (0) Read ONLY own data properties (blocks prototype inheritance & getters).
 * (1) Establish outcome class FIRST: uncertain / outcome='unknown' takes precedence across ALL
 *     branches (wire AND legacy) so an unconfirmed delivery is never presented as a confirmed refusal.
 * (2) Validate wire `errorKey` + `errorParams` against schema, route `context`, `code`, and `status`.
 * (3) Fall back to unambiguous legacy `code` (when not contradicted by an explicit same-domain key),
 *     then preserve the reliable original message/fallback.
 */
export function translateServerError(
  error: unknown,
  context: ErrorContext,
  locale: SupportedLocale = DEFAULT_LOCALE,
  fallback?: string,
): string {
  if (error && typeof error === 'object') {
    const err = error as object;
    const code = readOwnDataDescriptor(err, 'code')?.value;
    const outcome = readOwnDataDescriptor(err, 'outcome')?.value;
    const uncertain = readOwnDataDescriptor(err, 'uncertain')?.value;
    const status = readOwnDataDescriptor(err, 'status')?.value;
    const originalText = readOriginalErrorText(err, fallback);
    const wire = readErrorDescriptor(err);

    // Step 1 (F1): Unknown/uncertain outcome takes absolute priority over BOTH wire and legacy branches.
    const isUnknownOutcome = outcome === 'unknown' || uncertain === true;
    if (isUnknownOutcome) {
      const contradictoryUnavailable = uncertain === true && outcome === 'unavailable';
      if (!contradictoryUnavailable) {
        if (
          context === 'answer' &&
          (wire?.key === 'control.ANSWER_DELIVERY_UNKNOWN' || code === 'ANSWER_DELIVERY_UNKNOWN')
        ) {
          return translateServerKey('control.ANSWER_DELIVERY_UNKNOWN', undefined, locale);
        }
        const isProxyUpstream =
          context === 'proxy' ||
          code === 'upstream_timeout' ||
          code === 'upstream_unavailable' ||
          code === 'upstream_incomplete';
        if (isProxyUpstream && outcome === 'unknown') {
          return translateServerKey('proxy.writeUnknown', undefined, locale);
        }
      }
      return originalText || translateServerKey('proxy.writeUnknown', undefined, locale);
    }

    // Step 2 (F1/F2): Wire descriptor validated against schema, domain context, code & status.
    let sameDomainConflict = false;
    if (wire) {
      const domainOk = isKeyDomainAllowedForContext(wire.key, context, code, outcome);
      const envelopeOk = isErrorKeyConsistentWithEnvelope(wire.key, code, status, outcome);
      if (domainOk && envelopeOk) {
        return translateServerKey(wire.key, wire.params, locale);
      }
      if (domainOk && !envelopeOk && isSamePrimaryDomain(wire.key, context)) {
        sameDomainConflict = true;
      }
    }

    // Step 3 (F1): Legacy fallback (never overrides a contradictory same-domain descriptor).
    if (!sameDomainConflict) {
      const legacy =
        legacyErrorKey(context, code, outcome, status) ??
        (context !== 'proxy' ? legacyErrorKey('proxy', code, outcome, status) : null);
      if (legacy) {
        return translateServerKey(legacy, undefined, locale);
      }
    }
    return originalText;
  }
  if (typeof fallback === 'string' && fallback.trim()) return fallback;
  return typeof error === 'string' ? error : '';
}

/**
 * Reactive UI error descriptor (F3): stores ONLY safe validated error fields + route context
 * or local i18n key/params, re-translating live on locale switch with zero network requests.
 */
export interface SafeCapturedServerError {
  readonly errorKey?: string;
  readonly errorParams?: Readonly<Record<string, string | number>>;
  readonly code?: string;
  readonly outcome?: string;
  readonly uncertain?: boolean;
  readonly status?: number;
  readonly notAccepted?: boolean;
  readonly message?: string;
}

export type StoredUiError =
  | {
      readonly kind: 'server';
      readonly error: SafeCapturedServerError;
      readonly context: ErrorContext;
      readonly fallbackKey?: CoreMessageKey;
      readonly fallbackParams?: MessageParams;
      readonly fallbackText?: string;
    }
  | {
      readonly kind: 'i18n';
      readonly key: CoreMessageKey;
      readonly params?: MessageParams;
      readonly paramKeys?: Readonly<Record<string, CoreMessageKey>>;
    }
  | {
      readonly kind: 'text';
      readonly text: string;
    };

export function captureServerError(
  err: unknown,
  context: ErrorContext,
  fallback?: { key?: CoreMessageKey; params?: MessageParams; text?: string },
): StoredUiError {
  if (!err || typeof err !== 'object') {
    const raw = typeof err === 'string' ? err : '';
    if (raw.trim()) return { kind: 'text', text: raw };
    if (fallback?.key) return { kind: 'i18n', key: fallback.key, params: fallback.params };
    return { kind: 'text', text: fallback?.text || '' };
  }
  const obj = err as object;
  const wire = readErrorDescriptor(obj);
  const code = readOwnDataDescriptor(obj, 'code')?.value;
  const outcome = readOwnDataDescriptor(obj, 'outcome')?.value;
  const uncertain = readOwnDataDescriptor(obj, 'uncertain')?.value;
  const status = readOwnDataDescriptor(obj, 'status')?.value;
  const notAccepted = readOwnDataDescriptor(obj, 'notAccepted')?.value;
  const message = readOriginalErrorText(obj);
  const safe: SafeCapturedServerError = Object.freeze({
    ...(wire ? { errorKey: wire.key, errorParams: wire.params } : {}),
    ...(typeof code === 'string' && code ? { code } : {}),
    ...(typeof outcome === 'string' && outcome ? { outcome } : {}),
    ...(uncertain === true ? { uncertain: true } : {}),
    ...(typeof status === 'number' && Number.isInteger(status) ? { status } : {}),
    ...(notAccepted === true ? { notAccepted: true } : {}),
    ...(message ? { message } : {}),
  });
  return {
    kind: 'server',
    error: safe,
    context,
    ...(fallback?.key ? { fallbackKey: fallback.key, fallbackParams: fallback.params } : {}),
    ...(fallback?.text ? { fallbackText: fallback.text } : {}),
  };
}

export function renderStoredUiError(
  stored: StoredUiError | string | null | undefined,
  locale: SupportedLocale,
  t: (key: CoreMessageKey, params?: MessageParams) => string,
): string {
  if (!stored) return '';
  if (typeof stored === 'string') return stored;
  if (stored.kind === 'text') return stored.text;
  if (stored.kind === 'i18n') {
    if (!stored.paramKeys) return t(stored.key, stored.params);
    const resolved: Record<string, string | number | boolean> = { ...stored.params };
    for (const [k, msgKey] of Object.entries(stored.paramKeys)) {
      resolved[k] = t(msgKey);
    }
    return t(stored.key, resolved);
  }
  const fb = stored.fallbackKey ? t(stored.fallbackKey, stored.fallbackParams) : stored.fallbackText;
  return translateServerError(stored.error, stored.context, locale, fb);
}

export interface LocalizedLaneEligibility {
  readonly title: string;
  readonly reason: string;
  readonly action: string;
  /** Optional non-translatable technical tail after the canonical v1 base reason. */
  readonly extra?: string;
}

/**
 * Post-validation localization for `LaneEligibility v2`.
 * Never mutates the server DTO and returns null if validation fails.
 */
export function translateLaneEligibility(
  eligibility: unknown,
  locale: SupportedLocale = DEFAULT_LOCALE,
  options?: { inspectWork?: boolean },
): LocalizedLaneEligibility | null {
  if (!validLaneEligibilityV2(eligibility)) return null;
  const v = eligibility as LaneEligibilityV2;
  const inspectWork = options?.inspectWork ?? (v.action as { effect?: string }).effect === 'read_only';
  const keys = eligibilityKeys(v.code, inspectWork);
  if (!keys) return null;

  const tr = defaultServerCatalogLoader.getTranslator(locale);
  const localizedReason = tr.t(keys.reason);
  let extra: string | undefined;
  if (v.detailKey && Object.prototype.hasOwnProperty.call(enServer, v.detailKey)) {
    const key = v.detailKey as ServerMessageKey;
    const validParams = validateServerParams(key, v.detailParams ?? {});
    if (validParams) {
      extra = tr.t(key, validParams);
    }
  }
  if (!extra && v.detail) {
    extra = v.detail;
  }
  return {
    title: tr.t(keys.title),
    reason: extra ? `${localizedReason} ${extra}` : localizedReason,
    action: tr.t(keys.action),
    ...(extra ? { extra } : {}),
  };
}

/**
 * Localize a structured `owner-task-list` reason (Stage 3A `reasonCode` + optional `stepProgress`
 * + `authoredReason` for unprefixed free-form author text, F5).
 */
export function translateTaskReason(
  item: {
    readonly reason?: string;
    readonly reasonCode?: unknown;
    readonly authoredReason?: unknown;
    readonly stepProgress?: { readonly completed?: unknown; readonly total?: unknown };
  },
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  const parts: string[] = [];
  if (item.stepProgress && typeof item.stepProgress === 'object') {
    const validSteps = validateServerParams('task.steps', {
      completed: item.stepProgress.completed,
      count: item.stepProgress.total,
    });
    if (validSteps) {
      parts.push(translateServerKey('task.steps', validSteps, locale));
    }
  }
  const codeKey = reasonKey(item.reasonCode);
  if (codeKey) {
    parts.push(translateServerKey(codeKey, undefined, locale));
    return parts.join('. ');
  }
  // F5: Use explicit unprefixed `authoredReason` when available so step progress is never duplicated.
  if (typeof item.authoredReason === 'string' && item.authoredReason.trim()) {
    return parts.length ? `${parts[0]}. ${item.authoredReason}` : item.authoredReason;
  }
  if (parts.length) {
    return item.reason ? `${parts[0]}. ${item.reason}` : parts[0];
  }
  return item.reason || '';
}

/**
 * Localize a trusted `progress-events` `i18n` descriptor (only from verified server projection).
 */
export function translateProgressEventI18n(
  descriptor: unknown,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string | null {
  const parsed = readServerMessage(descriptor, 'event');
  if (!parsed) return null;
  return translateServerKey(parsed.key, parsed.params, locale);
}

export {
  eligibilityKeys,
  legacyErrorKey,
  readServerMessage,
  reasonKey,
  validateServerParams,
  type ErrorContext,
  type ServerMessageKey,
};
