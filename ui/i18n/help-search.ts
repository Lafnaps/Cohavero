import type { HelpTopic, SupportedLocale } from './types.ts';

// All normalization stays in this projection. Do not write it into Markdown, IDs or queries.
export function normalizeHelp(value: string, locale: SupportedLocale): string {
  let text = value.normalize('NFC').toLocaleLowerCase(locale).trim();
  if (locale === 'ru') text = text.replaceAll('ё', 'е');
  if (locale === 'ar') {
    text = text
      .replace(/[\u0640\u064B-\u065F\u0670]/gu, '')
      .replace(/[أإآٱ]/gu, 'ا')
      .replaceAll('ى', 'ي')
      .replaceAll('ة', 'ه');
  }
  return locale === 'zh-CN' ? text.replace(/\s+/gu, '') : text;
}

export const homeTopics = {
  start: ['start', 'delivery', 'status', 'history', 'save', 'troubleshooting'],
  more: ['system', 'terminal', 'tasks', 'results', 'models', 'mail', 'settings'],
} as const;

// Reuse a projection while typing. Weak keys allow unloaded catalogs to be collected.
type Row = { topic: HelpTopic; index: number; top: string; rest: string };
const indexes = new WeakMap<readonly HelpTopic[], Map<SupportedLocale, Row[]>>();
function indexOf(topics: readonly HelpTopic[], locale: SupportedLocale) {
  let byLocale = indexes.get(topics);
  if (!byLocale) indexes.set(topics, (byLocale = new Map()));
  let rows = byLocale.get(locale);
  if (!rows) {
    const pair = (a: string, b: string) =>
      normalizeHelp(a, locale) + '\n' + normalizeHelp(b, locale);
    rows = topics.map((topic, index) => ({
      topic,
      index,
      top: pair(topic.title, topic.summary),
      rest: pair(topic.keywords, topic.body),
    }));
    byLocale.set(locale, rows);
  }
  return rows;
}

function scoreTerms(row: Row, terms: readonly string[]): number {
  let score = 0;
  for (const term of terms) {
    if (row.top.includes(term)) score += 3;
    else if (row.rest.includes(term)) score += 1;
    else return 0;
  }
  return score;
}

export function searchHelp(
  query: string,
  locale: SupportedLocale,
  topics: readonly HelpTopic[],
): readonly HelpTopic[] {
  const normalized = normalizeHelp(query, locale);
  if (!normalized) return topics;

  const hits: { topic: HelpTopic; score: number; index: number }[] = [];
  if (locale === 'zh-CN') {
    // WAVE1-01 fix: support both multi-term AND queries ("配额 历史", "Codex 停止")
    // and spaced-out single-term CJK queries ("执 行 进 度" -> "执行进度").
    const splitTerms = query
      .trim()
      .split(/\s+/u)
      .map((part) => normalizeHelp(part, 'zh-CN'))
      .filter(Boolean);
    for (const row of indexOf(topics, locale)) {
      const compactScore = scoreTerms(row, [normalized]);
      const multiScore = splitTerms.length > 1 ? scoreTerms(row, splitTerms) : 0;
      const score = Math.max(compactScore, multiScore);
      if (score) hits.push({ topic: row.topic, index: row.index, score });
    }
  } else {
    const terms = normalized.split(/\s+/u);
    for (const row of indexOf(topics, locale)) {
      const score = scoreTerms(row, terms);
      if (score) hits.push({ topic: row.topic, index: row.index, score });
    }
  }
  return hits.sort((a, b) => b.score - a.score || a.index - b.index).map((hit) => hit.topic);
}
