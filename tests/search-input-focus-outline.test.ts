import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {Locator, Page} from '@playwright/test';
import type {BootstrapLocaleState} from '../ui/i18n/index.ts';
import {SUPPORTED_LOCALES} from '../ui/i18n/registry.ts';

const root = path.resolve(import.meta.dirname, '..');

test('wrapped searches move the focus ring to the rounded container only', () => {
  const sidebar = fs.readFileSync(path.join(root, 'ui/sidebar-controls.css'), 'utf8');
  const theme = fs.readFileSync(path.join(root, 'ui/theme.css'), 'utf8');
  const rules = (css: string) => Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g));
  function rule(css: string, selector: string) {
    const match = rules(css).find(([, selectors]) => selectors.split(',').some(s => s.trim() === selector));
    assert.ok(match, `Missing ${selector}`);
    return match[2];
  }
  function checkInput(css: string, selector: string) {
    for (const state of [':focus', ':focus-visible']) {
      const body = rule(css, selector + state);
      assert.match(body, /outline:\s*0;/);
      assert.match(body, /box-shadow:\s*none;/);
    }
  }
  for (const css of [sidebar, theme]) {
    checkInput(css, '.sidebar .sidebar-search-row > .search');
    assert.doesNotMatch(css, /\.search:focus-visible\s*\{[^{}]*outline-offset:\s*1px/);
    for (const [, selectors, body] of rules(css)) {
      if (selectors.includes('.history-search-button') || /(^|,)\s*(input|button):focus-visible\s*(,|$)/.test(selectors)) {
        assert.doesNotMatch(body, /outline(?:-style|-width)?:\s*(?:none|0)/, selectors);
      }
    }
  }
  checkInput(theme, 'body .overview-search-box input');
  const baseRing = rule(sidebar, '.sidebar-search-row:focus-within');
  assert.match(baseRing, /border-color:\s*#78b7da;/);
  assert.match(baseRing, /box-shadow:\s*0 0 0 2px #78b7da2e;/);
  const forcedColors = Array.from(theme.matchAll(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?\})\s*\}/g),
    match => match[1]).join('\n');
  for (const wrapper of ['.sidebar-search-row', '.overview-search-box']) {
    const idle = rule(theme, wrapper);
    assert.match(idle, /border-radius:\s*10px;/);
    assert.match(idle, /box-shadow:\s*var\(--glint\);/);
    assert.match(idle, /transition:\s*border-color 0\.14s ease, box-shadow 0\.14s ease;/);
    const ring = rule(theme, wrapper + ':focus-within');
    assert.match(ring, /border-color:\s*#90b8e975;/);
    assert.match(ring, /box-shadow:\s*var\(--glint\), 0 0 0 2px #90b8e91a;/);
    const forced = rule(forcedColors, wrapper + ':focus-within');
    assert.match(forced, /outline:\s*2px solid Highlight;/);
    assert.match(forced, /outline-offset:\s*1px;/);
  }
  for (const selector of ['input:focus-visible', 'button:focus-visible']) {
    const global = rule(theme, selector);
    assert.match(global, /outline:\s*2px solid #90b8e9;/);
    assert.match(global, /outline-offset:\s*2px;/);
  }
});

type SearchWindow = typeof window & {mountSearch(initial: BootstrapLocaleState): void};

async function bundleSearch() {
  const {build} = await import('vite');
  const ui = (file: string) => JSON.stringify(path.join(root, 'ui', file));
  const entry = '\0search-focus-test';
  const harness = `
    import {createElement as h, useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import ${ui('base.css')};
    import {SidebarControls} from ${ui('sidebar-controls.tsx')};
    import ${ui('theme.css')};
    import {SessionOverview} from ${ui('sessions.tsx')};
    import {I18nProvider} from ${ui('i18n/index.ts')};

    function App() {
      const [search, setSearch] = useState('');
      const [open, setOpen] = useState(true);
      return h('div', {className: 'workspace'},
        h('aside', {className: open ? 'sidebar open' : 'sidebar'},
          h(SidebarControls, {
            search, onSearch: setSearch, filter: 'all', onFilter() {},
            overviewSelected: true, onOverview: () => setOpen(false),
            onTools() {}, onNewChat() {}, onQuickSwitch() {}, onHistorySearch() {},
            attentionCount: 0, workingCount: 0, unreadCount: 0,
          })),
        h('main', null,
          h('input', {type: 'search', className: 'standalone-search-probe'}),
          h(SessionOverview)));
    }
    window.mountSearch = initial => {
      createRoot(document.getElementById('root')).render(h(I18nProvider, {initial}, h(App)));
    };
  `;
  const result = await build({
    root, configFile: false, logLevel: 'silent',
    build: {
      write: false, minify: false, cssCodeSplit: false,
      rolldownOptions: {input: entry, output: {format: 'iife', codeSplitting: false}},
    },
    plugins: [{
      name: 'search-focus-test',
      resolveId: id => id === entry ? id : null,
      load: id => id === entry ? harness : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const js = bundle.output.find(file => file.type === 'chunk');
  const css = bundle.output.find(file => file.type === 'asset' && file.fileName.endsWith('.css'));
  assert.ok(js && css?.type === 'asset');
  return {js: js.code, css: String(css.source)};
}

async function wrapperStyle(wrapper: Locator) {
  return wrapper.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
    const {borderColor, boxShadow, outlineStyle, outlineWidth, outlineOffset} = getComputedStyle(el);
    return {focusWithin: el.matches(':focus-within'), borderColor, boxShadow, outlineStyle, outlineWidth, outlineOffset};
  });
}

async function checkInnerFocus(input: Locator) {
  const actual = await input.evaluate(el => {
    const {outlineStyle, outlineWidth, boxShadow, borderTopStyle} = getComputedStyle(el);
    return {focusVisible: el.matches(':focus-visible'), outlineStyle, outlineWidth, boxShadow, borderTopStyle};
  });
  assert.deepEqual(actual, {
    focusVisible: true, outlineStyle: 'none', outlineWidth: '0px', boxShadow: 'none', borderTopStyle: 'none',
  }, input.toString());
}

async function checkVisibleOutline(control: Locator) {
  const actual = await control.evaluate(el => {
    const {outlineStyle, outlineWidth} = getComputedStyle(el);
    return {focusVisible: el.matches(':focus-visible'), outlineStyle, outlineWidth};
  });
  assert.deepEqual(actual, {focusVisible: true, outlineStyle: 'solid', outlineWidth: '2px'}, control.toString());
}

async function checkSearch(page: Page, wrapper: Locator, input: Locator, previous: Locator) {
  const idle = await wrapperStyle(wrapper);
  assert.equal(idle.focusWithin, false);
  async function checkFocused() {
    await checkInnerFocus(input);
    const focused = await wrapperStyle(wrapper);
    assert.equal(focused.focusWithin, true);
    assert.notEqual(focused.borderColor, idle.borderColor);
    assert.notEqual(focused.boxShadow, idle.boxShadow);
    assert.notEqual(focused.boxShadow, 'none');
  }

  await input.click();
  await checkFocused();
  await page.keyboard.type('test');
  assert.equal(await input.inputValue(), 'test');
  await checkFocused();

  await previous.focus();
  assert.deepEqual(await wrapperStyle(wrapper), idle);
  await page.keyboard.press('Tab');
  await checkFocused();

  await page.emulateMedia({forcedColors: 'active'});
  await checkInnerFocus(input);
  const forced = await wrapperStyle(wrapper);
  assert.equal(forced.focusWithin, true);
  assert.equal(forced.outlineStyle, 'solid');
  assert.equal(forced.outlineWidth, '2px');
  assert.equal(forced.outlineOffset, '1px');
  await page.emulateMedia({forcedColors: 'none'});
}

test('Chrome keeps pointer and keyboard focus visible on search wrappers and adjacent controls', async ctx => {
  const {chromium, expect} = await import('@playwright/test');
  const {defaultCatalogLoader} = await import('../ui/i18n/catalog-loader.ts');
  const executablePath = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
    chromium.executablePath(),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  ].find((exe): exe is string => !!exe && fs.existsSync(exe));
  assert.ok(executablePath, 'The focus tests require Chromium, Chrome or Edge');
  const {js, css} = await bundleSearch();
  const browser = await chromium.launch({executablePath, headless: true});
  ctx.after(() => browser.close());

  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await defaultCatalogLoader.load(locale);
    for (const viewport of [{width: 1440, height: 900}, {width: 360, height: 715}]) {
      await ctx.test(`${locale} ${viewport.width}x${viewport.height}`, async sub => {
        const page = await browser.newPage({viewport});
        sub.after(() => page.close());
        page.setDefaultTimeout(5000);
        const errors: string[] = [];
        page.on('pageerror', err => errors.push(err.message));
        page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
        await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
        await page.addStyleTag({content: css});
        await page.addScriptTag({content: js});
        await page.evaluate(initial => (window as SearchWindow).mountSearch(initial), {
          locale, choice: locale, catalog, pseudo: false, loadWarning: null,
        });
        await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');

        const row = page.locator('.sidebar .sidebar-search-row');
        await checkSearch(page, row, row.locator(':scope > input.search'), page.locator('.workspace-tools-trigger'));
        await page.keyboard.press('Tab');
        await checkVisibleOutline(row.locator(':scope > .history-search-button'));

        await page.locator('.sidebar-overview').click();
        const newChat = page.locator('.overview-new-chat');
        await newChat.focus();
        await page.keyboard.press('Shift+Tab');
        await checkVisibleOutline(page.locator('.standalone-search-probe'));
        await checkSearch(page, page.locator('.overview-search-box'), page.locator('.overview-search-box input'), newChat);
        assert.deepEqual(errors, []);
      });
    }
  }
});
