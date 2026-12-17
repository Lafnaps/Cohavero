import test from 'node:test';
import assert from 'node:assert/strict';
import type { HelpCatalog, SupportedLocale } from '../ui/i18n/types.ts';
import { normalizeHelp, searchHelp, homeTopics } from '../ui/i18n/help-search.ts';
import en, { dialog as enUi } from '../ui/i18n/help-locales/en.ts';
import ru, { dialog as ruUi } from '../ui/i18n/help-locales/ru.ts';
import ar, { dialog as arUi } from '../ui/i18n/help-locales/ar.ts';
import zh, { dialog as zhUi } from '../ui/i18n/help-locales/zh-CN.ts';

// Independent snapshot from acb7dfe9c7f8 ui/help-content.ts and help-dialog.tsx.
const graph = {
  start: ["system","delivery","tasks"],
  system: ["terminal","save","mail"],
  delivery: ["tasks","terminal","troubleshooting"],
  status: ["tasks","results","troubleshooting"],
  terminal: ["history","save","troubleshooting"],
  history: ["terminal","tasks","save"],
  tasks: ["delivery","results","mail"],
  results: ["tasks","history","settings"],
  models: ["system","settings","troubleshooting"],
  mail: ["tasks","status","delivery"],
  save: ["system","terminal","troubleshooting"],
  settings: ["status","models","history"],
  troubleshooting: ["history","delivery","status","save"],
};
const catalogs: Record<SupportedLocale, HelpCatalog> = { en, ru, ar, 'zh-CN': zh };
const captions = { en: enUi, ru: ruUi, ar: arUi, 'zh-CN': zhUi };
for (const locale of Object.keys(catalogs) as SupportedLocale[]) {
  test('help topic IDs, edges, home and system - ' + locale, () => {
    const catalog = catalogs[locale], { topics } = catalog;
    assert.equal(topics.length, 13);
    assert.deepEqual(topics.map(t => t.id), Object.keys(graph));
    assert.deepEqual(Object.fromEntries(topics.map(t => [t.id, t.related])), graph);
    assert.ok(!topics.some(t => t.id === 'home') && topics.some(t => t.id === 'system'));
    assert.deepEqual(homeTopics.start, ['start','delivery','status','history','save','troubleshooting']);
    assert.deepEqual(homeTopics.more, ['system','terminal','tasks','results','models','mail','settings']);
    assert.deepEqual(Object.keys(captions[locale]).sort(), Object.keys(enUi).sort());
    assert.deepEqual(Object.keys(catalog.ui).sort(), Object.keys(en.ui).sort());
    for (const value of [...Object.values(captions[locale]), ...Object.values(catalog.ui)]) assert.ok(value.trim());
    assert.equal(searchHelp('  ', locale, topics), topics);
    const before = JSON.stringify(catalog);
    for (const t of topics) {
      assert.ok(t.body.length > 100 && t.summary && t.title && t.keywords, t.id);
      assert.ok(searchHelp(t.title, locale, topics).includes(t), t.title);
    }
    assert.equal(JSON.stringify(catalog), before);
    if (locale === 'ar') {
      assert.doesNotMatch(before, /[\u0660-\u0669\u06f0-\u06f9]/u);
      assert.match(before, /64/);
    }
    if (locale !== 'ru') assert.doesNotMatch(before, /\p{Script=Cyrillic}/u);
    for (const token of ['RUN', 'Codex', 'Claude', 'Gemini', 'NetworkError', 'Ctrl+F5', '/root/review'])
      assert.ok(before.includes(token), token);
  });
}

test('locale-specific search and unchanged source text', () => {
  assert.equal(searchHelp('NETworkERRor', 'en', en.topics)[0]?.id, 'troubleshooting');
  const ruYozh = String.fromCodePoint(0x0401, 0x0436);
  const ruEzh = String.fromCodePoint(0x0435, 0x0436);
  const ruOtchet = String.fromCodePoint(0x043e, 0x0442, 0x0447, 0x0435, 0x0442);
  assert.equal(normalizeHelp(` ${ruYozh} `, 'ru'), ruEzh);
  assert.ok(searchHelp(ruOtchet, 'ru', ru.topics).some(t => t.id === 'tasks'));
  assert.equal(normalizeHelp('أإآٱ ى عَٰلِم', 'ar'), 'اااا ي علم');
  assert.equal(normalizeHelp('مـهمة مساعدة', 'ar'), 'مهمه مساعده');
  assert.ok(searchHelp('إلْمَهَامّ المُسنَدَة', 'ar', ar.topics).some(t => t.id === 'mail'));
  assert.ok(searchHelp('مهمه', 'ar', ar.topics).length > 0);
  assert.equal(searchHelp('执 行 进 度', 'zh-CN', zh.topics)[0]?.id, 'tasks');
  assert.ok(searchHelp('配额 历史', 'zh-CN', zh.topics).some(t => t.id === 'models'));
  assert.ok(searchHelp('Codex 停止', 'zh-CN', zh.topics).some(t => t.id === 'delivery'));
  assert.equal(searchHelp('不存在的词条XYZ', 'zh-CN', zh.topics).length, 0);
});

test('all terms required, title and summary weigh 3, body weighs 1, stable ties', () => {
  const rows = ['first','second','third','fourth'].map((id, i) => ({
    id, title: i === 1 || i === 2 ? 'alpha' : '', summary: '', keywords: '',
    body: i === 3 ? 'alpha' : 'alpha beta', related: [],
  }));
  assert.deepEqual(searchHelp('ALPHA beta', 'en', rows).map(t => t.id), ['second','third','first']);
});
