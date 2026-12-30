import test from 'node:test';
import assert from 'node:assert/strict';
import React, {act, createElement, isValidElement} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToStaticMarkup} from 'react-dom/server';
import {RotateSessionDialog} from '../ui/rotate-session-dialog.tsx';
import {SwitchEngineDialog} from '../ui/switch-engine-dialog.tsx';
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

test('archived rejection requires explicit fresh confirmation with or without a saved ID', () => {
  for (const known of [true, false]) {
    const data = options();
    if (!known) delete data.options[1].profiles[0].savedSessionId;
    const rejected = applySavedSessionUnavailableError(data, 'codex', 'shared', {code, reason: 'archived'});
    assert.ok(rejected?.requiresFreshConfirmation);
    const target = rejected.data.options[1].profiles[0];
    assert.equal(target.hasSavedSession, false);
    assert.equal(target.savedSessionUnavailableReason, 'archived');
    assert.equal(target.missingSavedSessionId, known ? sessionId : undefined);
    assert.deepEqual(rejected.notice, known
      ? {key: 'switchEngine.savedSessionArchivedOnSubmit', params: {id: '12345678'}}
      : {key: 'switchEngine.savedSessionArchivedOnSubmitNoId'});
  }
});

type DialogPart = React.ReactElement<{children: React.ReactNode; className?: string; disabled?: boolean; onClick?: () => void}>;

async function renderLoadedDialog(render: () => React.ReactPortal, inspect: (dialog: () => DialogPart) => Promise<void>) {
  const page = {body: {nodeType: 1}, querySelector: () => null, addEventListener() {}};
  const globals = {document: page, window: {document: page, HTMLIFrameElement: class {}}, IS_REACT_ACT_ENVIRONMENT: true};
  const original = Object.keys(globals).map(key => ({key, value: Object.getOwnPropertyDescriptor(globalThis, key)}));
  Object.assign(globalThis, globals);
  const container = {nodeType: 1, tagName: 'DIV', ownerDocument: page, addEventListener() {}};
  const root = createRoot(container as unknown as HTMLDivElement);
  let dialog: DialogPart;
  function Probe() {
    const node = render().children;
    assert.ok(isValidElement<DialogPart['props']>(node) && node.type === 'dialog');
    dialog = node;
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    await inspect(() => dialog);
  } finally {
    await act(async () => root.unmount());
    for (const {key, value} of original) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

async function checkRestoreRejection(failure: unknown, expected: string) {
  const get = async () => ({allowed: false, canUnarchive: true, controlRevision: 'rev', current: {
    engine: 'codex', profile: '.codex', nativeId: sessionId, archivedInCodex: true, filePath: null,
    fileBytes: 123, compressed: true, fileAgeDays: 2, sharedWithChatIds: [], supportsFileArchive: true,
  }});
  const calls: unknown[] = [];
  const post = async (url: string, value: unknown) => { calls.push({url, value}); throw failure; };
  await renderLoadedDialog(() => RotateSessionDialog({
    chatId: 'test chat', get, post, onClose: () => assert.fail('Unexpected close'), onResult: () => assert.fail('Unexpected result'),
  }), async dialog => {
    const html = renderToStaticMarkup(dialog());
    for (const key of ['rotate.fileArchivedInCodex', 'rotate.archivedInCodexNotice', 'rotate.unarchiveBtn'] as const) {
      assert.ok(html.includes(enCore[key]));
    }
    assert.match(html, /123.*compressed.*updated 2d ago/);
    assert.doesNotMatch(html, /file missing|type="checkbox"/);
    assert.match(html, /class="ghost" disabled="">Start fresh session/);
    const footer = React.Children.toArray(dialog().props.children).find(el => isValidElement(el) && el.type === 'footer');
    assert.ok(isValidElement<DialogPart['props']>(footer));
    const primary = React.Children.toArray(footer.props.children).find(el =>
      isValidElement<DialogPart['props']>(el) && el.props.className === 'primary');
    assert.ok(isValidElement<DialogPart['props']>(primary) && !primary.props.disabled && primary.props.onClick);
    const press = primary.props.onClick;
    await act(async () => { press(); press(); });
    assert.deepEqual(calls, [{url: '/conversations/test%20chat/unarchive-native-session', value: {
      expectedRevision: 'rev', expectedEngine: 'codex', expectedProfile: '.codex', expectedNativeId: sessionId,
    }}]);
    const alert = renderToStaticMarkup(dialog()).match(/role="alert"[^>]*>([^<]*)</);
    assert.ok(alert);
    assert.equal(alert[1], expected);
    assert.notEqual(alert[1], enCore['rotate.failed']);
  });
}

test('RotateSessionDialog renders archived metadata and posts a single guarded restore while fresh rotation is blocked', async () => {
  await checkRestoreRejection(Error('Restore refused'), 'Restore refused');
});

for (const failure of [Error(''), 'boom']) {
  test('RotateSessionDialog shows the restore fallback for ' + (failure instanceof Error ? 'an empty error' : 'a non-Error'), async () => {
    await checkRestoreRejection(failure, enCore['rotate.unarchiveFailed']);
  });
}

test('SwitchEngineDialog presents a short archived Codex ID with no resume option', async () => {
  const data = options();
  data.current.engine = 'claude';
  const target = data.options[1].profiles[0];
  target.hasSavedSession = false;
  target.savedSessionUnavailableReason = 'archived';
  target.missingSavedSessionId = sessionId;
  delete target.savedSessionId;
  const get = async (url: string) => url.includes('model-catalog') ? {catalog: {models: []}} : data;
  await renderLoadedDialog(() => SwitchEngineDialog({
    chatId: 'chat', revision: '1', get, post: async () => assert.fail('Unexpected post'),
    newId: () => 'operation', onResult() {}, onClose() {},
  }), async dialog => {
    const html = renderToStaticMarkup(dialog());
    assert.ok(html.includes(enCore['switchEngine.savedSessionArchived'].replace('{id}', sessionId.slice(0, 8))));
    assert.ok(!html.includes(sessionId));
    assert.doesNotMatch(html, /resume_saved|unavailable on disk/);
  });
});

for (const locale of SUPPORTED_LOCALES) {
  test(locale + ' archive notices and restore controls use localized copy and isolated short IDs', () => {
    const catalog = catalogs[locale];
    for (const key of ['rotate.fileArchivedInCodex', 'rotate.archivedTitle', 'rotate.archivedInCodexNotice',
      'rotate.unarchiveBtn', 'rotate.unarchiving', 'rotate.unarchiveFailed', 'switchEngine.savedSessionArchived',
      'switchEngine.savedSessionArchivedOnSubmit', 'switchEngine.savedSessionArchivedOnSubmitNoId'] as const) {
      const value = catalog[key];
      assert.ok(value.trim());
      if (locale !== 'en') assert.notEqual(value, enCore[key]);
      assert.equal(value.includes('{id}'), key.startsWith('switchEngine.') && !key.endsWith('NoId'));
      if (locale === 'ar' && value.includes('{id}')) assert.match(value, /\u2066\{id\}[^\u2069]*\u2069/u);
      if (key.includes('OnSubmit')) assert.ok(value.includes(catalog['switchEngine.title']));
    }
  });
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
