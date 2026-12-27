import test from 'node:test';
import assert from 'node:assert/strict';
import type {SwitchEngineOptionsView} from '../src/switch-engine.ts';
import {WorkspaceConnection} from '../ui/connection.ts';
import {createTranslator, SUPPORTED_LOCALES, type CoreCatalog} from '../ui/i18n/index.ts';
import {enCore} from '../ui/i18n/locales/en/core.ts';
import {ruCore} from '../ui/i18n/locales/ru/core.ts';
import {arCore} from '../ui/i18n/locales/ar/core.ts';
import {zhCNCore} from '../ui/i18n/locales/zh-CN/core.ts';
import {
  applySavedSessionChangedError,
  applySavedSessionUnavailableError,
  buildSwitchIntent,
  submitEngineSwitch,
} from '../ui/switch-engine-state.ts';

const code = 'SAVED_SESSION_UNAVAILABLE';
const sessionId = '12345678-1234-4321-8765-123456789abc';
const serverMessage = 'Cannot resume session ' + sessionId;
const withId = 'switchEngine.savedSessionUnavailableOnSubmit';
const withoutId = 'switchEngine.savedSessionUnavailableOnSubmitNoId';
const changedKey = 'switchEngine.savedSessionChangedOnSubmit';

function options(): SwitchEngineOptionsView {
  const profile = {
    id: 'shared', model: 'target', effort: '', available: true, hasSavedSession: true, savedSessionId: sessionId,
  };
  return {
    allowed: true,
    controlRevision: '1',
    current: {engine: 'codex', profile: 'shared', model: 'current', effort: '', nativeId: null, hasCharter: false},
    options: [
      {engine: 'claude', label: 'Claude', profiles: [profile, {...profile, id: 'other'}]},
      {engine: 'codex', label: 'Codex', profiles: [{...profile}]},
    ],
  };
}

test('a rejected resume passes the HTTP 409 code and reason through without retrying', async () => {
  const attempts: string[] = [];
  const connection = new WorkspaceConnection(async (url, init) => {
    if (url === '/api/health') return Response.json({ok: true});
    assert.equal(init?.method, 'POST');
    attempts.push(JSON.parse(String(init.body)).preserveSessionMode);
    return Response.json({error: serverMessage, code, reason: 'ambiguous', notAccepted: true}, {status: 409});
  }, null);
  await connection.connect();
  await assert.rejects(
    submitEngineSwitch(
      'chat',
      buildSwitchIntent('claude', options().options[0].profiles[0], 'target', undefined, true),
      (url, body) => connection.json('/api' + url, {method: 'POST', body: JSON.stringify(body)}),
      () => 'operation',
    ),
    {status: 409, code, reason: 'ambiguous', notAccepted: true},
  );
  assert.deepEqual(attempts, ['resume_saved']);
});

test('resume sends the full selected ID once and a changed session requires a refresh', async () => {
  const data = options();
  const profile = data.options[0].profiles[0];
  const attempts: unknown[] = [];
  const connection = new WorkspaceConnection(async (url, init) => {
    if (url === '/api/health') return Response.json({ok: true});
    assert.equal(init?.method, 'POST');
    attempts.push(JSON.parse(String(init.body)));
    return Response.json({error: serverMessage, code: 'SAVED_SESSION_CHANGED', notAccepted: true}, {status: 409});
  }, null);
  await connection.connect();
  await assert.rejects(
    submitEngineSwitch(
      'chat',
      buildSwitchIntent('claude', profile, 'custom', 'high', true),
      (url, body) => connection.json('/api' + url, {method: 'POST', body: JSON.stringify(body)}),
      () => 'operation',
    ),
    (error) => {
      assert.equal(applySavedSessionUnavailableError(data, 'claude', 'shared', error), null);
      const result = applySavedSessionChangedError(data, 'claude', 'shared', error);
      assert.ok(result?.requiresReload);
      assert.deepEqual(result.notice, {key: changedKey});
      assert.deepEqual(result.data.options[0].profiles[0], {...profile, hasSavedSession: false, savedSessionId: undefined});
      assert.equal(result.data.options[0].profiles[1], data.options[0].profiles[1]);
      assert.equal(result.data.options[1], data.options[1]);
      assert.deepEqual(data, options());
      return true;
    },
  );
  assert.deepEqual(attempts, [{
    targetEngine: 'claude', targetProfile: 'shared', targetModel: 'custom', targetEffort: 'high',
    preserveSessionMode: 'resume_saved', expectedSavedSessionId: sessionId, operationId: 'operation',
  }]);
});

test('fresh requests omit the saved ID whether fresh is selected or no session is available', async () => {
  const profile = options().options[0].profiles[0];
  for (const [saved, hasSavedSession] of [[false, true], [true, false]]) {
    const intent = buildSwitchIntent('claude', {...profile, hasSavedSession}, 'target', 'medium', saved);
    assert.equal(intent.preserveSessionMode, 'fresh');
    assert.ok(!('expectedSavedSessionId' in intent));
    const attempts: unknown[] = [];
    await assert.rejects(submitEngineSwitch('chat', intent, async (_url, body) => {
      attempts.push(body);
      throw new Error('test rejection');
    }, () => 'operation'), /test rejection/);
    assert.deepEqual(attempts, [{...intent, operationId: 'operation'}]);
  }
});

test('an advertised saved session without an ID cannot be resumed or silently replaced', () => {
  const profile = options().options[0].profiles[0];
  delete profile.savedSessionId;
  assert.throws(() => buildSwitchIntent('claude', profile, 'target', undefined, true), {
    message: enCore['switchEngine.optionsUnconfirmed'],
  });
});

test('HTTP errors omit non-string reasons', async () => {
  const connection = new WorkspaceConnection(async (url) => {
    if (url === '/api/health') return Response.json({ok: true});
    return Response.json({code, reason: {detail: serverMessage}}, {status: 409});
  }, null);
  await connection.connect();
  await assert.rejects(connection.json('/api/conversations/chat/switch-engine', {method: 'POST'}), (error) => {
    assert.ok(error instanceof Error);
    assert.ok(!('reason' in error));
    return true;
  });
});

for (const reason of ['missing', 'invalid', 'ambiguous']) {
  test('only the rejected profile requires fresh confirmation when the session is ' + reason, () => {
    const data = options();
    const error = Object.assign(new Error(serverMessage), {code, reason});
    const result = applySavedSessionUnavailableError(data, 'claude', 'shared', error);
    assert.ok(result);
    assert.equal(result.requiresFreshConfirmation, true);
    assert.deepEqual(result.notice, {key: withId, params: {id: '12345678'}});
    assert.deepEqual(result.data.options[0].profiles[0], {
      ...data.options[0].profiles[0],
      hasSavedSession: false,
      savedSessionId: undefined,
      missingSavedSessionId: sessionId,
      savedSessionUnavailableReason: reason,
    });
    assert.equal(result.data.options[0].profiles[1], data.options[0].profiles[1]);
    assert.equal(result.data.options[1], data.options[1]);
    assert.deepEqual(data, options());
  });
}

test('a previously missing ID is retained and unknown reasons default to missing', () => {
  const data = options();
  const profile = data.options[0].profiles[0];
  profile.hasSavedSession = false;
  profile.savedSessionId = undefined;
  profile.missingSavedSessionId = sessionId;
  const result = applySavedSessionUnavailableError(data, 'claude', 'shared', {code, reason: 'unknown'});
  assert.ok(result);
  assert.deepEqual(result.notice, {key: withId, params: {id: '12345678'}});
  assert.deepEqual(result.data.options[0].profiles[0], {...profile, savedSessionUnavailableReason: 'missing'});
});

test('no local ID uses the no-ID notice even when the server message contains a UUID', () => {
  const data = options();
  delete data.options[0].profiles[0].savedSessionId;
  const result = applySavedSessionUnavailableError(data, 'claude', 'shared', {code, message: serverMessage});
  assert.ok(result?.requiresFreshConfirmation);
  assert.deepEqual(result.notice, {key: withoutId});
  const profile = result.data.options[0].profiles[0];
  assert.equal(profile.hasSavedSession, false);
  assert.equal(profile.missingSavedSessionId, undefined);
  assert.equal(profile.savedSessionUnavailableReason, 'missing');
});

test('unrelated errors leave the options and normal error handling alone', () => {
  const data = options();
  for (const error of [null, new Error(code), {status: 409, code: 'OTHER', reason: 'missing'}]) {
    assert.equal(applySavedSessionUnavailableError(data, 'claude', 'shared', error), null);
    assert.equal(applySavedSessionChangedError(data, 'claude', 'shared', error), null);
  }
  assert.equal(applySavedSessionChangedError(data, 'claude', 'shared', {code}), null);
  assert.deepEqual(data, options());
});

const catalogs = {en: enCore, ru: ruCore, ar: arCore, 'zh-CN': zhCNCore};
for (const locale of SUPPORTED_LOCALES) {
  test(locale + ' changed session notice names the refresh button without exposing the session ID', () => {
    const catalog = catalogs[locale];
    const {t} = createTranslator<CoreCatalog>(locale, catalog);
    const text = t(changedKey);
    assert.equal(text, catalog[changedKey]);
    assert.ok(text.includes(catalog['switchEngine.refreshOptions']));
    assert.doesNotMatch(text, /[\u2013\u2014]|\{id\}/u);
    assert.ok(!text.includes(sessionId));
    if (locale !== 'en') assert.notEqual(text, enCore[changedKey]);
  });

  test(locale + ' notices name the confirmation button with or without a short ID', () => {
    const catalog = catalogs[locale];
    const {t} = createTranslator<CoreCatalog>(locale, catalog);
    for (const key of [withId, withoutId] as const) {
      const text = catalog[key];
      assert.ok(text.trim());
      assert.doesNotMatch(text, /[\u2013\u2014]/u);
      assert.ok(text.includes(catalog['switchEngine.title']));
      if (locale !== 'en') assert.notEqual(text, enCore[key]);
    }
    const message = t(withId, {id: '12345678'});
    assert.ok(message.includes('12345678'));
    assert.ok(!message.includes(sessionId));
    assert.doesNotMatch(t(withoutId), /\{id\}|…/u);
  });
}
