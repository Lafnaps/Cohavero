import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  LOCALE_REGISTRY,
  I18nProvider,
  createTranslator,
  createCatalogLoader,
  createServerCatalogLoader,
  getFormatter,
  normalizeBrowserLocaleTag,
  parseDiagnosticLocaleParam,
  pseudoTransform,
  resolveAutoLocale,
  resolveEffectiveLocale,
  selectPluralTemplate,
  isImeComposing,
  isStaleChunkError,
  LocaleLoadError,
  type CoreCatalog,
  type ServerCatalog,
  type MessageEntryAny,
  type SupportedLocale,
} from '../ui/i18n/index.ts';
import { createHelpBundleLoader, type LoadedHelpBundle } from '../ui/i18n/help-loader.ts';
import { enHelp, dialog as enHelpDialog } from '../ui/i18n/help-locales/en.ts';
import { enServer } from '../ui/i18n/server-locales/en.ts';
import { arServer } from '../ui/i18n/server-locales/ar.ts';
import { ChatMarkdown } from '../ui/chat-markdown.tsx';
import { ChatHeaderControls } from '../ui/chat-header-controls.tsx';
import { effectiveSettings } from '../ui/effective-settings.ts';
import { enCore } from '../ui/i18n/locales/en/core.ts';
import { ruCore } from '../ui/i18n/locales/ru/core.ts';
import { arCore } from '../ui/i18n/locales/ar/core.ts';
import { zhCNCore } from '../ui/i18n/locales/zh-CN/core.ts';

const REPO = path.resolve(import.meta.dirname, '..');

const ALL_CORE: Record<SupportedLocale, Record<string, MessageEntryAny>> = {
  en: enCore,
  ru: ruCore,
  ar: arCore,
  'zh-CN': zhCNCore,
};

function extractPlaceholdersFromString(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    out.add(m[1]!);
  }
  return out;
}

function extractPlaceholdersFromEntry(entry: MessageEntryAny): Set<string> {
  if (typeof entry === 'string') return extractPlaceholdersFromString(entry);
  const out = new Set<string>(['count']);
  for (const branch of Object.values(entry)) {
    if (typeof branch === 'string') {
      for (const p of extractPlaceholdersFromString(branch)) out.add(p);
    }
  }
  return out;
}

test('i18n catalogs have 100% key parity, matching placeholders, and complete CLDR plural categories', () => {
  const canonicalKeys = Object.keys(enCore).sort();
  assert.ok(canonicalKeys.length >= 100, 'Canonical en catalog must contain core UI chrome keys');

  for (const locale of SUPPORTED_LOCALES) {
    const catalog = ALL_CORE[locale];
    const keys = Object.keys(catalog).sort();
    assert.deepEqual(keys, canonicalKeys, `Locale ${locale} keys must match canonical en`);

    const requiredPlurals = LOCALE_REGISTRY[locale].pluralCategories;
    for (const key of canonicalKeys) {
      const enEntry = (enCore as Record<string, MessageEntryAny>)[key]!;
      const locEntry = catalog[key]!;
      assert.equal(
        typeof locEntry === 'string',
        typeof enEntry === 'string',
        `Entry shape mismatch for ${locale}.${key}`,
      );
      if (typeof locEntry !== 'string') {
        for (const cat of requiredPlurals) {
          assert.equal(
            typeof locEntry[cat],
            'string',
            `Locale ${locale}.${key} missing CLDR plural category '${cat}'`,
          );
          assert.ok(locEntry[cat]!.trim().length > 0, `Empty plural branch ${locale}.${key}.${cat}`);
        }
      } else {
        assert.ok(locEntry.trim().length > 0, `Empty string ${locale}.${key}`);
      }

      const enParams = extractPlaceholdersFromEntry(enEntry);
      const locParams = extractPlaceholdersFromEntry(locEntry);
      assert.deepEqual(
        [...locParams].sort(),
        [...enParams].sort(),
        `Placeholder mismatch for ${locale}.${key}`,
      );
    }
  }
});

test('CLDR plural selection works accurately across en, ru, ar (6 forms), and zh-CN', () => {
  const arEntry = arCore['sidebar.projectsCount'];
  assert.equal(selectPluralTemplate(arEntry, 0, 'ar'), arEntry.zero);
  assert.equal(selectPluralTemplate(arEntry, 1, 'ar'), arEntry.one);
  assert.equal(selectPluralTemplate(arEntry, 2, 'ar'), arEntry.two);
  assert.equal(selectPluralTemplate(arEntry, 3, 'ar'), arEntry.few);
  assert.equal(selectPluralTemplate(arEntry, 11, 'ar'), arEntry.many);
  assert.equal(selectPluralTemplate(arEntry, 100, 'ar'), arEntry.other);
  assert.equal(selectPluralTemplate(arEntry, 102, 'ar'), arEntry.other);
  assert.equal(selectPluralTemplate(arEntry, 103, 'ar'), arEntry.few);

  const ruEntry = ruCore['sidebar.projectsCount'];
  assert.equal(selectPluralTemplate(ruEntry, 1, 'ru'), ruEntry.one);
  assert.equal(selectPluralTemplate(ruEntry, 2, 'ru'), ruEntry.few);
  assert.equal(selectPluralTemplate(ruEntry, 5, 'ru'), ruEntry.many);
  assert.equal(selectPluralTemplate(ruEntry, 11, 'ru'), ruEntry.many);
  assert.equal(selectPluralTemplate(ruEntry, 21, 'ru'), ruEntry.one);
  assert.equal(selectPluralTemplate(ruEntry, 22, 'ru'), ruEntry.few);
  assert.equal(selectPluralTemplate(ruEntry, 25, 'ru'), ruEntry.many);
  assert.equal(selectPluralTemplate(ruEntry, 1.5, 'ru'), ruEntry.other);

  const enEntry = enCore['sidebar.projectsCount'];
  assert.equal(selectPluralTemplate(enEntry, 1, 'en'), enEntry.one);
  assert.equal(selectPluralTemplate(enEntry, 0, 'en'), enEntry.other);
  assert.equal(selectPluralTemplate(enEntry, 2, 'en'), enEntry.other);

  const zhEntry = zhCNCore['sidebar.projectsCount'];
  assert.equal(selectPluralTemplate(zhEntry, 0, 'zh-CN'), zhEntry.other);
  assert.equal(selectPluralTemplate(zhEntry, 1, 'zh-CN'), zhEntry.other);
  assert.equal(selectPluralTemplate(zhEntry, 5, 'zh-CN'), zhEntry.other);
});

test('Arabic formatter uses ar-u-nu-latn (Western Arabic numerals 0-9) in numbers, percents, bytes, and dates', () => {
  const fmt = getFormatter('ar');
  assert.equal(fmt.intlLocale, 'ar-u-nu-latn');
  const easternArabicDigits = /[\u0660-\u0669\u06F0-\u06F9]/;

  const samples = [
    fmt.number(123456),
    fmt.percent(99),
    fmt.bytes(15 * 1024 * 1024),
    fmt.dateTime('2026-12-16T10:35:00Z', 'dateTime'),
    fmt.time('2026-12-16T10:35:45Z', true),
    fmt.relativeSeconds(-300), // 5 minutes ago uses ASCII digit 5 (whereas -120 uses Arabic dual form without digit)
  ];
  for (const s of samples) {
    assert.ok(/\d/.test(s), `Expected ASCII digits in Arabic formatted output: ${s}`);
    assert.doesNotMatch(s, easternArabicDigits, `Must not emit Eastern Arabic numerals: ${s}`);
  }
  assert.doesNotMatch(fmt.relativeSeconds(-120), easternArabicDigits);
  assert.equal(fmt.dateTime('not-a-date', 'dateTime', 'fallback'), 'fallback');
});

test('P1-1: Default locale is strictly en without saved choice, auto skips Traditional Chinese, diagnostic param is whitelisted', () => {
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.deepEqual(
    resolveEffectiveLocale({ storedChoice: null, browserLanguages: ['ru-RU', 'ar-EG'] }),
    { choice: 'en', locale: 'en' },
  );
  assert.deepEqual(
    resolveEffectiveLocale({ storedChoice: 'invalid-tag', browserLanguages: ['ru-RU'] }),
    { choice: 'en', locale: 'en' },
  );
  assert.deepEqual(
    resolveEffectiveLocale({ storedChoice: 'auto', browserLanguages: ['zh-TW', 'zh-HK', 'zh-Hant'] }),
    { choice: 'auto', locale: 'en' },
  );
  // P2-4: Bare `zh` must NOT map to `zh-CN` in explicit auto mode (`['zh-TW','zh','en']` -> `en`).
  assert.equal(normalizeBrowserLocaleTag('zh'), null);
  assert.deepEqual(
    resolveEffectiveLocale({ storedChoice: 'auto', browserLanguages: ['zh-TW', 'zh', 'en'] }),
    { choice: 'auto', locale: 'en' },
  );
  assert.equal(normalizeBrowserLocaleTag('zh-TW'), null);
  assert.equal(normalizeBrowserLocaleTag('zh-Hant-HK'), null);
  assert.equal(normalizeBrowserLocaleTag('zh-Hans-SG'), 'zh-CN');
  assert.equal(normalizeBrowserLocaleTag('zh-Hans'), 'zh-CN');
  assert.equal(normalizeBrowserLocaleTag('zh-CN'), 'zh-CN');
  assert.equal(normalizeBrowserLocaleTag('zh-SG'), 'zh-CN');
  assert.equal(resolveAutoLocale(['fr-FR', 'ar-SA', 'ru-RU']), 'ar');

  assert.deepEqual(parseDiagnosticLocaleParam('?locale=ar'), { locale: 'ar', pseudo: false });
  assert.deepEqual(parseDiagnosticLocaleParam('?locale=pseudo', { allowPseudo: false }), { locale: null, pseudo: false });
  assert.deepEqual(parseDiagnosticLocaleParam('?locale=pseudo', { allowPseudo: true }), { locale: 'en', pseudo: true });
  assert.deepEqual(parseDiagnosticLocaleParam('?locale=../../etc/passwd'), { locale: null, pseudo: false });
});

test('P1-3: Translator rejects prototype pollution keys, non-finite numbers, and preserves pseudoloc placeholders', () => {
  const tr = createTranslator('en', enCore);
  assert.equal(tr.tRaw('__proto__'), null);
  assert.equal(tr.tRaw('constructor'), null);
  assert.equal(tr.tRaw('unknown.nonexistent.key'), null);

  const evilParams = Object.create({ target: 'INHERITED', count: 1 });
  assert.equal(tr.t('composer.placeholder', evilParams), 'Message {target}…');
  // P2-1: Inherited `count`, string `count`, Infinity, NaN, and missing `count` must fall back to `other` without coercion.
  assert.equal(tr.t('messages.markAllRead', evilParams), 'Mark {count} messages as read');
  assert.equal(tr.t('messages.markAllRead', { count: '1' as unknown as number }), 'Mark 1 messages as read');
  assert.equal(tr.t('messages.markAllRead', { count: Number.POSITIVE_INFINITY }), 'Mark {count} messages as read');
  assert.equal(tr.t('messages.markAllRead', { count: Number.NaN }), 'Mark {count} messages as read');
  assert.equal(tr.t('messages.markAllRead', {}), 'Mark {count} messages as read');
  assert.equal(tr.t('messages.markAllRead', { count: 1 }), 'Mark 1 message as read');

  // F2 / P2-1: Own getter in params must never be invoked during plural selection or interpolation.
  let getterTouched = false;
  const getterParams = {
    get count() {
      getterTouched = true;
      return 1;
    },
  } as unknown as Record<string, number>;
  assert.equal(tr.t('messages.markAllRead', getterParams), 'Mark {count} messages as read');
  assert.equal(getterTouched, false);

  const pseudo = pseudoTransform('Message {target}…');
  assert.ok(pseudo.includes('{target}'), 'pseudoTransform must preserve {placeholders}');
  assert.ok(pseudo.startsWith('[!! ') && pseudo.endsWith(' !!]'));
});

test('P1-5: Catalog loader handles timeout eviction, stale-chunk classification, failed-promise eviction, and retry after hang', async () => {
  let failOnce = true;
  let arCalls = 0;
  const loader = createCatalogLoader({
    en: async () => enCore,
    ru: async () => {
      if (failOnce) {
        failOnce = false;
        throw new TypeError('Failed to fetch dynamically imported module: /assets/core-deadbeef.js');
      }
      return ruCore;
    },
    ar: async () => {
      arCalls++;
      if (arCalls === 1) return new Promise<CoreCatalog>(() => {}); // first call hangs
      return arCore; // second call resolves immediately once timed-out attempt is evicted
    },
    'zh-CN': async () => zhCNCore,
  });

  assert.equal(isStaleChunkError(new Error('Expected a JavaScript module script but the server responded with a MIME type of "text/html"')), true);
  assert.equal(isStaleChunkError(new Error('Unable to preload CSS for /assets/foo.css')), true);

  await assert.rejects(
    () => loader.load('ru'),
    (err: unknown) => err instanceof LocaleLoadError && err.kind === 'stale_chunk',
  );
  // Evicted rejected promise allows subsequent retry to succeed
  const retried = await loader.load('ru');
  assert.equal(retried['lang.label'], ruCore['lang.label']);

  // P1-5: Timeout must evict the hung attempt so the next retry invokes importer a second time and succeeds.
  await assert.rejects(
    () => loader.load('ar', { timeoutMs: 20 }),
    (err: unknown) => err instanceof LocaleLoadError && err.kind === 'timeout',
  );
  const arRecovered = await loader.load('ar', { timeoutMs: 200 });
  assert.equal(arCalls, 2);
  assert.equal(arRecovered['lang.label'], arCore['lang.label']);
});

test('P1-7: IME composition guard detects isComposing and keyCode 229', () => {
  assert.equal(isImeComposing({ isComposing: true }), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeComposing({ keyCode: 229 }), true);
  assert.equal(isImeComposing({ nativeEvent: { keyCode: 229 } }), true);
  assert.equal(isImeComposing({ isComposing: false, keyCode: 13 }), false);
  assert.equal(isImeComposing(null), false);
});

test('P1-8 & P2-1 & P2-5: Built UI candidate stays CSP-safe and excludes inactive locales from modulepreload', (t) => {
  const candidateEnv = process.env.AW_UI_CANDIDATE;
  const distDir = candidateEnv || path.join(REPO, 'dist');
  const distIndex = path.join(distDir, 'index.html');
  if (!fs.existsSync(distIndex)) {
    if (candidateEnv) {
      assert.fail(`AW_UI_CANDIDATE is set (${candidateEnv}) but index.html is missing`);
    }
    t.skip('dist/index.html is not built in this standalone run');
    return;
  }
  const html = fs.readFileSync(distIndex, 'utf8');
  assert.match(html, /<html lang="en" dir="ltr">/);
  assert.doesNotMatch(html, /<script(?![^>]*(?:^|\s)src\s*=)[^>]*>/i);
  // Inactive lazy locale chunks (`core-*.js`, `ru-*.js`, `ar-*.js`, `zh-CN-*.js`, `en-*.js` help) and `help-dialog-*.js` must NOT be in modulepreload
  const preloads = [...html.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1]!);
  for (const href of preloads) {
    assert.doesNotMatch(
      href,
      /\/assets\/(?:core|help-dialog|ru|ar|zh-CN|en)-[^/]+\.js$/i,
      `Unexpected modulepreload in index.html: ${href}`,
    );
  }
  const assetsDir = path.join(distDir, 'assets');
  const lazyCoreChunks = fs.readdirSync(assetsDir).filter((f) => /^core-[^.]+\.js$/.test(f));
  assert.ok(lazyCoreChunks.length >= 3, `Expected at least 3 lazy locale chunks (ru, ar, zh-CN), found ${lazyCoreChunks.join(', ')}`);
});

test('F6: late resolve/reject after timeout retry or clearCache cannot overwrite newer catalog in core, server, and help loaders (12-case matrix)', async () => {
  const mkHelp = (tag: string): LoadedHelpBundle => ({
    catalog: enHelp,
    dialog: { ...enHelpDialog, subtitle: tag },
  });
  type Factory<T> = {
    name: string;
    v1: T;
    v2: T;
    tag: (v: T | null) => string | null;
    make: (arImpl: () => Promise<T>) => {
      load(locale: SupportedLocale, opts?: { timeoutMs?: number }): Promise<T>;
      getCached(locale: SupportedLocale): T | null;
      clearCache(): void;
    };
  };
  const factories: Factory<any>[] = [
    {
      name: 'core',
      v1: { ...arCore, 'lang.label': 'V1-CORE' } as CoreCatalog,
      v2: { ...arCore, 'lang.label': 'V2-CORE' } as CoreCatalog,
      tag: (v) => (v ? v['lang.label'] : null),
      make: (arImpl) => createCatalogLoader({ en: async () => enCore, ru: async () => ruCore, ar: arImpl, 'zh-CN': async () => zhCNCore }),
    },
    {
      name: 'server',
      v1: { ...arServer, 'command.BUSY': 'V1-SERVER' } as ServerCatalog,
      v2: { ...arServer, 'command.BUSY': 'V2-SERVER' } as ServerCatalog,
      tag: (v) => (v ? v['command.BUSY'] : null),
      make: (arImpl) => createServerCatalogLoader({ en: async () => enServer, ru: async () => enServer, ar: arImpl, 'zh-CN': async () => enServer }),
    },
    {
      name: 'help',
      v1: mkHelp('V1-HELP'),
      v2: mkHelp('V2-HELP'),
      tag: (v) => (v ? v.dialog.subtitle : null),
      make: (arImpl) => createHelpBundleLoader({ en: async () => mkHelp('en'), ru: async () => mkHelp('ru'), ar: arImpl, 'zh-CN': async () => mkHelp('zh') }),
    },
  ];
  for (const f of factories) {
    for (const trigger of ['timeout', 'clearCache'] as const) {
      for (const lateOutcome of ['resolve', 'reject'] as const) {
        let settleFirst!: { resolve: (v: any) => void; reject: (e: Error) => void };
        let calls = 0;
        const loader = f.make(() => {
          calls++;
          if (calls === 1) return new Promise((resolve, reject) => { settleFirst = { resolve, reject }; });
          return Promise.resolve(f.v2);
        });
        if (trigger === 'timeout') {
          await assert.rejects(() => loader.load('ar', { timeoutMs: 15 }), (e: any) => e instanceof LocaleLoadError && e.kind === 'timeout');
          const recovered = await loader.load('ar', { timeoutMs: 200 });
          assert.equal(calls, 2, `${f.name}/${trigger}/${lateOutcome}`);
          assert.equal(f.tag(recovered), f.tag(f.v2));
          if (lateOutcome === 'resolve') settleFirst.resolve(f.v1);
          else settleFirst.reject(new Error('late stale failure'));
          await new Promise((r) => setTimeout(r, 10));
          assert.equal(f.tag(loader.getCached('ar')), f.tag(f.v2), `${f.name}/${trigger}/${lateOutcome}`);
        } else {
          const pending = loader.load('ar', { timeoutMs: 500 }).catch(() => null);
          await Promise.resolve();
          loader.clearCache();
          const recovered = await loader.load('ar', { timeoutMs: 200 });
          assert.equal(calls, 2, `${f.name}/${trigger}/${lateOutcome}`);
          assert.equal(f.tag(recovered), f.tag(f.v2));
          if (lateOutcome === 'resolve') settleFirst.resolve(f.v1);
          else settleFirst.reject(new Error('late stale failure after clear'));
          await pending;
          await new Promise((r) => setTimeout(r, 10));
          assert.equal(f.tag(loader.getCached('ar')), f.tag(f.v2), `${f.name}/${trigger}/${lateOutcome}`);
        }
      }
    }
  }
});

test('F7: ChatMarkdown sets dir="auto" per paragraph and list item while preserving inline code and copy text in both language orders', () => {
  const enThenAr = 'English intro paragraph.\n\nالعربية 123\n\n- عنصر عربي\n- `V:/path/file.ts`';
  const arThenEn = 'فقرة عربية أولى 123.\n\nSecond English paragraph with `src/http.ts`.';
  for (const sample of [enThenAr, arThenEn]) {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initial: { choice: 'ar', locale: 'ar', catalog: arCore, pseudo: false, loadWarning: null } },
        React.createElement(ChatMarkdown, { text: sample }),
      ),
    );
    const pMatches = [...html.matchAll(/<p\b[^>]*>/g)];
    assert.ok(pMatches.length >= 2, 'expected multiple paragraphs');
    for (const m of pMatches) assert.match(m[0], /dir="auto"/);
    for (const m of html.matchAll(/<li\b[^>]*>/g)) assert.match(m[0], /dir="auto"/);
    assert.match(html, /<code>[^<]+<\/code>/);
  }
});

test('F8: ChatHeaderControls determines inherited model by value/status (never localized strings) and localizes Model/Effort/Speed aria-labels across 4 locales', () => {
  for (const locale of SUPPORTED_LOCALES) {
    const catalog = ALL_CORE[locale];
    const tr = createTranslator(locale, catalog);
    const chat = { id: 'c1', engine: 'codex', profile: '.codex', model: '', effort: 'high', codexSpeed: 'inherit', status: 'idle' };
    const settings = effectiveSettings(chat, null, true, tr.t);
    assert.equal(settings.current.model.value, null);
    assert.equal(settings.current.model.status, 'next');
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { initial: { choice: locale, locale, catalog: catalog as CoreCatalog, pseudo: false, loadWarning: null } },
        React.createElement(ChatHeaderControls, {
          chat,
          ready: true,
          settings,
          hostLabel: '',
          onSettings: () => {},
        }),
      ),
    );
    // Inherited model (value: null, status: 'next') must fall back to 'default' rather than leaking localized effSet.fromSession text
    assert.match(html, /<span class="header-control-value">default<\/span>/);
    assert.doesNotMatch(html, new RegExp(`<span class="header-control-value">${String(catalog['effSet.fromSession'])}<\\/span>`));
    assert.ok(html.includes(`aria-label="${catalog['effSet.fieldModel']}"`), `${locale} missing localized Model aria-label`);
    assert.ok(html.includes(`aria-label="${catalog['effSet.fieldEffort']}"`), `${locale} missing localized Effort aria-label`);
    assert.ok(html.includes(`aria-label="${catalog['effSet.fieldSpeed']}"`), `${locale} missing localized Speed aria-label`);
  }
});
