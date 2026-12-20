import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { eligibilityDecision, validLaneEligibility, workEligibility, type LaneEligibilityCode } from '../src/lane-availability.ts';
import { localizeLaneLabel, localizeLaneReason } from '../ui/lane-status-view.ts';
import { createTranslator } from '../ui/i18n/engine.ts';
import type { MessageEntryAny, SupportedLocale } from '../ui/i18n/types.ts';
import en from '../ui/i18n/server-locales/en.ts';
import ru from '../ui/i18n/server-locales/ru.ts';
import ar from '../ui/i18n/server-locales/ar.ts';
import zh from '../ui/i18n/server-locales/zh-CN.ts';
import { eligibilityKeys, isServerMessageKey, legacyErrorKey, reasonKey, readServerMessage,
  serverMessageKeys, validateServerParams } from '../ui/i18n/server-locales/schema.ts';

const source = (name: string) => fs.readFileSync(new URL('../src/' + name + '.ts', import.meta.url), 'utf8');
test('code registry covers source contracts, not only total counts', () => {
  const commands = source('command-errors').split('export type CommandRejectCode')[1].split(';')[0];
  const codes = [...commands.matchAll(/['"](\w+)['"]/g)].map(m => m[1]);
  assert.equal(new Set(codes).size, 27);
  for (const code of codes) assert.ok(isServerMessageKey('command.' + code), code);
  const reasons = source('owner-task-list').split('const reasonText')[1].split('};')[0];
  const values = [...reasons.matchAll(/^\s*(\w+)\s*:\s*['"]/gm)].map(m => m[1]);
  assert.equal(new Set(values).size, 38);
  for (const code of values) assert.equal(reasonKey(code), 'task.reason.' + code);
  const docs = new Set([...source('document-reader').matchAll(/code:\s*['"](DOCUMENT_\w+)['"]/g)].map(m => m[1]));
  assert.ok(docs.size >= 9);
  for (const code of docs) assert.equal(legacyErrorKey('document', code), 'document.' + code);
});

test('eligibility v2 matches English server catalog, including navigation-only inspect', () => {
  const codes = [...source('lane-availability').matchAll(/^\s*(\w+):\s*\{scope:\s*'/gm)].map(m => m[1]);
  assert.equal(new Set(codes).size, 22);
  for (const code of codes) {
    const value = eligibilityDecision(code as LaneEligibilityCode, 'revision', 'extra');
    const before = JSON.stringify(value);
    assert.equal(value.version, 2);
    assert.ok(validLaneEligibility(value));
    const keys = eligibilityKeys(value.code);
    assert.ok(keys);
    assert.equal(value.title, en[keys.title]);
    assert.equal(value.reason, en[keys.reason]);
    assert.equal(value.detail, 'extra');
    assert.equal(value.action.label, en[keys.action]);
    assert.ok(!validLaneEligibility({...value, reasonCode: code}));
    assert.ok(!validLaneEligibility({...value, title: 'Tampered'}));
    assert.equal(JSON.stringify(value), before);
  }
  const work = workEligibility(eligibilityDecision('RESULT_UNKNOWN','rev'),
    {id:'w',conversationId:'c',updatedAt:2}, {id:'c',nativeId:'n'});
  assert.ok(validLaneEligibility(work));
  assert.equal(work.action.effect, 'read_only');
  assert.equal(eligibilityKeys(work.code, true)?.action, 'lane.inspectWork');
  assert.equal(eligibilityKeys('READY', true), null);
  assert.equal(eligibilityKeys('constructor'), null);
});

const catalogs: Record<SupportedLocale, Record<keyof typeof en, MessageEntryAny>> = {en, ru, ar, 'zh-CN': zh};
const categories = {en:'one other',ru:'one few many other',ar:'zero one two few many other','zh-CN':'other'};
for (const locale of Object.keys(catalogs) as SupportedLocale[]) {
  test('schema, placeholders, actual core engine and plural categories - ' + locale, () => {
    const catalog = catalogs[locale], t = createTranslator(locale, catalog);
    assert.deepEqual(Object.keys(catalog).sort(), [...serverMessageKeys].sort());
    for (const key of serverMessageKeys) {
      const entry = catalog[key];
      if (typeof entry !== 'string')
        assert.deepEqual(Object.keys(entry).sort(), categories[locale].split(' ').sort(), key);
      for (const str of typeof entry === 'string' ? [entry] : Object.values(entry)) {
        const ids = [...str.matchAll(/\{(\w+)\}/g)].map(m => m[1]);
        const params = Object.fromEntries(
          ids.map((s) => [
            s,
            s === 'summary'
              ? 'INVALID_ARGUMENT (HTTP 400)'
              : s === 'resetIn'
                ? '3h56m0s'
                : ['model', 'effort'].includes(s)
                  ? 'public-id'
                  : 3,
          ]),
        );
        assert.ok(validateServerParams(key, params), key);
        assert.doesNotMatch(t.t(key, params), /[{}]/, key);
        if (locale === 'ar') assert.doesNotMatch(str, /[\u0660-\u0669\u06f0-\u06f9]/u);
      }
    }
    const observed = new Set<string>();
    for (const n of [0,1,2,3,11,21,22,25,100,102,103,1.5]) {
      const category = new Intl.PluralRules(locale).select(n);
      observed.add(category);
      const rendered = t.t('progress.repeats', {count:n});
      if (locale === 'ar') {
        assert.match(rendered, /[0-9]/);
        assert.doesNotMatch(rendered, /[\u0660-\u0669\u06f0-\u06f9]/u);
      }
      const forms = catalog['progress.repeats'];
      assert.ok(typeof forms !== 'string' && forms[category]);
      assert.equal(rendered, forms[category]!.replace('{count}',new Intl.NumberFormat(locale === 'ar' ? 'ar-u-nu-latn' : locale).format(n)));
    }
    assert.deepEqual([...observed].sort(), categories[locale].split(' ').sort());
  });
}

test('reject inherited, unlisted, non-data, unsafe or out-of-range params', () => {
  let touched = false;
  const getter = {get count(){ touched = true; return 3; }};
  for (const input of [null, [], false, '', {}, getter, Object.create({count:2}),
    {count:1, [Symbol('extra')]:1}, Object.defineProperty({},'count',{value:1}),
    ...['1',NaN,Infinity,-Infinity,-1,1.5,2**53,true,undefined,{}].map(count => ({count})),
    ...['__proto__','prototype','constructor','extra'].map(name => ({count:1,[name]:{}}))])
    assert.equal(validateServerParams('progress.repeats', input), null);
  assert.ok(!touched);
  for (const key of ['__proto__','prototype','constructor','toString','UNKNOWN']) assert.ok(!isServerMessageKey(key));
  assert.equal(validateServerParams('task.steps',{completed:3,count:2}), null);
  for (const model of ['a'.repeat(241),'../../file','m\n','m\u202E','<b>','m:x']) {
    assert.equal(validateServerParams('settings.fast',{model}),null);
  }
  assert.equal(validateServerParams('settings.effort',{model:'ok',effort:'a'.repeat(33)}),null);
  assert.equal(readServerMessage({get errorKey(){throw Error('getter');}}),null);
  assert.equal(readServerMessage(Object.create({errorKey:'command.EMPTY_INPUT'})),null);
  assert.equal(readServerMessage({errorKey:'command.EMPTY_INPUT',errorParams:{stack:'private'}}),null);
  const fields = Object.assign(Object.create(null),{count:2});
  const result = readServerMessage({key:'progress.repeats',params:fields},'event');
  fields.count = 999;
  assert.equal(result?.params.count,2);
  assert.ok(Object.isFrozen(result?.params));
  assert.equal(Object.getPrototypeOf(result!.params),null);
});

test('delivery context, event trust and fallback boundaries', () => {
  assert.equal(legacyErrorKey('command','BUSY'),null);
  assert.equal(legacyErrorKey('confirm','BUSY'),'control.reconcileBusy');
  assert.equal(legacyErrorKey('proxy','upstream_timeout','unknown'),'proxy.writeUnknown');
  assert.equal(legacyErrorKey('proxy','upstream_timeout','unavailable'),'proxy.readTimeout');
  assert.equal(legacyErrorKey('proxy','upstream_timeout'),null);
  assert.equal(legacyErrorKey('progress','INVALID_PROGRESS_CURSOR'),'progress.INVALID_PROGRESS_CURSOR');
  assert.equal(legacyErrorKey('web','INVALID_HOST'),'web.INVALID_HOST');
  assert.equal(readServerMessage({errorKey:'lane.READY.title'}),null);
  assert.equal(readServerMessage({key:'command.EMPTY_INPUT'},'event'),null);
  assert.equal(readServerMessage({code:'RUN_CONFLICT'}), null);
  assert.equal(readServerMessage({key:'progress.cyberPolicy'}), null);
  assert.equal(readServerMessage({errorKey:'command.EMPTY_INPUT',notAccepted:true})?.key,'command.EMPTY_INPUT');
});

test('taskWait Gemini API error localizes title and reason from structured apiError across locales', () => {
  const legacyReason = 'Legacy raw reason from older server';
  const lane: any = {
    version: 1,
    runState: 'idle',
    paused: false,
    pauseScope: null,
    externalTerminal: false,
    historical: false,
    mode: 'step',
    labelCode: 'task_wait_gemini_error',
    label: 'Legacy raw label',
    pillLabel: 'Legacy raw label',
    reason: legacyReason,
    stopping: false,
    blockers: [],
    ownerRequired: false,
    canSwitchEngine: true,
    taskWait: {
      version: 1,
      kind: 'missing_report',
      taskId: 't-1',
      label: 'Legacy raw label',
      reason: legacyReason,
      isApiError: true,
      apiError: {code: 'INVALID_ARGUMENT', summary: 'INVALID_ARGUMENT (HTTP 400)'},
      unfinishedSteps: 4,
      canContinue: true,
    },
  };
  const fakeT = ((k: string) => k) as any;
  assert.equal(localizeLaneLabel(lane, {t: fakeT, locale: 'en'}), 'Gemini API error');
  assert.match(
    localizeLaneReason(lane, {t: fakeT, locale: 'en'}),
    /^Turn interrupted by Gemini API error \(INVALID_ARGUMENT \(HTTP 400\)\)\. You can safely click "Continue"/,
  );
  // Generic non-INVALID_ARGUMENT API error uses generic template
  const genericLane = {
    ...lane,
    taskWait: {...lane.taskWait, apiError: {code: 'INTERNAL', summary: 'INTERNAL (HTTP 500)'}},
  };
  assert.match(
    localizeLaneReason(genericLane, {t: fakeT, locale: 'en'}),
    /^Turn interrupted by Gemini API error \(INTERNAL \(HTTP 500\)\)\. Check which steps already completed/,
  );
  // Untrusted / malformed apiSummary fails closed and keeps stored reason
  const badLane = {
    ...lane,
    taskWait: {...lane.taskWait, apiError: {code: 'INTERNAL', summary: 'bad<script>summary'}},
  };
  assert.equal(validateServerParams('wait.gemini.generic', {summary: 'bad<script>summary'}), null);
  assert.equal(localizeLaneReason(badLane, {t: fakeT, locale: 'en'}), legacyReason);

  // Third-party quota taskWait localizes title and reset duration across locales and fails closed on untrusted resetIn
  const quotaLane = {
    ...lane,
    labelCode: 'task_wait_third_party_quota',
    taskWait: {
      ...lane.taskWait,
      apiError: {
        code: 'THIRD_PARTY_QUOTA',
        kind: 'third_party_quota',
        resetIn: '3h56m0s',
        summary: 'THIRD_PARTY_QUOTA (HTTP 429)',
      },
    },
  };
  assert.equal(localizeLaneLabel(quotaLane, {t: fakeT, locale: 'en'}), 'Third-party model limit');
  assert.match(
    localizeLaneReason(quotaLane, {t: fakeT, locale: 'en'}),
    /third-party model usage limit \(resets in 3h56m0s\)/i,
  );
  assert.match(
    localizeLaneReason(quotaLane, {t: fakeT, locale: 'ru'}),
    /3h56m0s/,
  );
  assert.equal(validateServerParams('wait.gemini.third_party_quota_reset', {resetIn: '3h<script>'}), null);
  const badResetLane = {
    ...quotaLane,
    taskWait: {
      ...quotaLane.taskWait,
      apiError: {...quotaLane.taskWait.apiError, resetIn: 'bad<script>'},
    },
  };
  assert.match(
    localizeLaneReason(badResetLane, {t: fakeT, locale: 'en'}),
    /third-party model usage limit\. Switch to a Gemini model/i,
  );
});
