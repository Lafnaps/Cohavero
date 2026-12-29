import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test, {type TestContext} from 'node:test';
import React, {act, createElement as h, isValidElement} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToStaticMarkup} from 'react-dom/server';
import {AuditLaunchDialog} from '../ui/audit-launch-dialog.tsx';
import {
  loadDialogModelCatalog, ModelAndEffortFields, resolveModelSelectValue, useImeSafeDialogProps,
} from '../ui/engine-dialog-shared.tsx';
import {HarnessProjectDialog} from '../ui/harness-project.tsx';
import {HarnessScopeDialog} from '../ui/harness-v2.tsx';
import {createTranslator, defaultCatalogLoader, I18nProvider, SUPPORTED_LOCALES} from '../ui/i18n/index.ts';
import {CUSTOM_MODEL_SENTINEL} from '../ui/model-picker-options.ts';
import {RotateSessionDialog} from '../ui/rotate-session-dialog.tsx';
import {SwitchEngineDialog} from '../ui/switch-engine-dialog.tsx';

const modelOptions = [{id: 'one', label: 'First'}, {id: 'two', label: 'Second'}];
const fields = {
  modelOptions, model: ' two ', customMode: false, availableEfforts: ['low', 'high'], effort: 'high',
  modelAria: 'Preset', customModelAria: 'Manual ID', effortAria: 'Reasoning',
  setCustomMode() {}, setModel() {}, setEffort() {},
};

test('dialog model selection trims presets and falls back without entering custom mode', () => {
  assert.equal(resolveModelSelectValue('two', modelOptions, false), 'two');
  assert.equal(resolveModelSelectValue(' two ', modelOptions, false), 'two');
  assert.equal(resolveModelSelectValue('missing', modelOptions, false), 'one');
  assert.equal(resolveModelSelectValue('', [], false), '');
  assert.equal(resolveModelSelectValue('one', modelOptions, true), CUSTOM_MODEL_SENTINEL);
});

test('preset and custom fields retain labels, option order, effort fallback and optional placeholder', () => {
  const render = (overrides: Partial<React.ComponentProps<typeof ModelAndEffortFields>>) =>
    renderToStaticMarkup(h(ModelAndEffortFields, {...fields, ...overrides}));
  const preset = render({});
  assert.match(preset, /^<label>Model<select aria-label="Preset"><option value="one">First<\/option><option value="two" selected="">Second/);
  assert.match(preset, /<option value="__custom__">Other model/);
  assert.match(preset, /<label>Level<select aria-label="Reasoning"><option value="low">low<\/option><option value="high" selected="">high/);
  assert.doesNotMatch(preset, /<input/);
  assert.match(render({effort: 'unavailable'}), /<option value="low" selected="">/);
  assert.doesNotMatch(render({availableEfforts: []}), /Reasoning|Level/);
  for (const placeholder of [undefined, 'Example']) {
    const custom = render({customMode: true, placeholder});
    assert.match(custom, /<option value="__custom__" selected="">/);
    assert.match(custom, /<label>Model ID<input aria-label="Manual ID"/);
    assert.match(custom, /autoComplete="off"/i);
    assert.match(custom, /value=" two "/);
    assert.doesNotMatch(custom, /Reasoning|Level/);
    assert.equal(custom.match(/placeholder="([^"]*)"/)?.[1], placeholder);
  }
});

test('shared labels follow the active catalog in all four locales', async () => {
  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await defaultCatalogLoader.load(locale);
    const {t} = createTranslator(locale, catalog);
    const initial = {choice: locale, locale, catalog, pseudo: false, loadWarning: null};
    for (const customMode of [false, true]) {
      const html = renderToStaticMarkup(h(I18nProvider, {initial}, h(ModelAndEffortFields, {...fields, customMode})));
      for (const key of ['newChat.model', 'newChat.customModelOption', customMode ? 'newChat.modelIdLabel' : 'audit.effortLabel'] as const) {
        assert.ok(html.includes(renderToStaticMarkup(t(key))), locale + ' ' + key);
      }
    }
  }
});

function capture<T>(read: () => T): T {
  let value!: T;
  function Probe() {
    value = read();
    return null;
  }
  renderToStaticMarkup(h(Probe));
  return value;
}

type DialogHandlers = ReturnType<typeof useImeSafeDialogProps>;

function keyDown(props: DialogHandlers, key: string, nativeEvent = {}) {
  const calls: string[] = [];
  const currentTarget = {
    ownerDocument: {activeElement: null}, querySelectorAll: () => [],
    focus: () => calls.push('focus'),
  };
  props.onKeyDown({
    key, nativeEvent, currentTarget,
    preventDefault: () => calls.push('prevent'),
    stopPropagation: () => calls.push('stop'),
  } as unknown as React.KeyboardEvent<HTMLDialogElement>);
  return calls;
}

function cancel(props: DialogHandlers) {
  let prevented = false;
  props.onCancel({preventDefault() { prevented = true; }} as React.SyntheticEvent<HTMLDialogElement>);
  assert.equal(prevented, true);
}

test('IME consumes Escape, guards cancel and lets the current submission state decide after composition', () => {
  let submitting = false;
  let closed = 0;
  const props = capture(() => useImeSafeDialogProps({onClose: () => closed++, canClose: () => !submitting, trapTab: true}));
  props.onCompositionStart();
  assert.deepEqual(keyDown(props, 'Escape'), ['prevent', 'stop']);
  cancel(props);
  assert.equal(closed, 0);
  props.onCompositionEnd();
  for (const native of [{isComposing: true}, {keyCode: 229}]) {
    assert.deepEqual(keyDown(props, 'Escape', native), ['prevent', 'stop']);
    assert.deepEqual(keyDown(props, 'Enter', native), []);
  }
  assert.deepEqual(keyDown(props, 'Escape'), []);
  submitting = true;
  cancel(props);
  assert.equal(closed, 0);
  submitting = false;
  cancel(props);
  assert.equal(closed, 1);
});

test('Tab containment is opt-in and cancel closes by default', () => {
  for (const trapTab of [true, false, undefined]) {
    let closed = false;
    const props = capture(() => useImeSafeDialogProps({onClose: () => { closed = true; }, trapTab}));
    assert.deepEqual(keyDown(props, 'Tab'), trapTab ? ['prevent', 'focus'] : []);
    cancel(props);
    assert.equal(closed, true);
  }
});

test('catalog cleanup discards late results and failures, while an active failure reaches the switch fallback', async () => {
  const events: string[] = [];
  for (const fails of [false, true]) {
    let signal: AbortSignal | null | undefined;
    const dispose = loadDialogModelCatalog(async (_, init) => {
      signal = init?.signal;
      if (fails) throw Error('unavailable');
      return {catalog: {models: modelOptions}};
    }, '/catalog', () => events.push('late load'), () => events.push('late failure'));
    dispose();
    assert.equal(signal?.aborted, true);
  }
  loadDialogModelCatalog(async () => { throw Error('unavailable'); }, '/catalog',
    () => events.push('unexpected load'), () => events.push('failure'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['failure']);
});

test('a partial catalog preserves local mode and trims the nested warning', async (ctx) => {
  const loaded = ctx.mock.fn();
  loadDialogModelCatalog(async () => ({
    warning: ' ', catalog: {local: true, warning: '  offline  '},
  }), '/catalog', loaded);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(loaded.mock.calls.map((call) => call.arguments), [
    [{models: [], source: 'fallback', local: true}, 'offline'],
  ]);
});

type DialogProps = DialogHandlers & {ref: React.RefObject<HTMLDialogElement | null>};

// Run React effects and state updates on a probe that returns null. Render the captured
// dialog separately with SSR so portal contents and inline harness dialogs use the same assertions.
async function mountDialog(ctx: TestContext, render: () => React.ReactNode, initial: 'closed' | 'open' | 'detached' = 'closed') {
  const menu = {isConnected: true, focus: ctx.mock.fn()};
  const previous = {focus: ctx.mock.fn()};
  const box = {
    open: initial === 'open',
    showModal: ctx.mock.fn(() => { box.open = true; }),
    close: ctx.mock.fn(() => { box.open = false; }),
  };
  const page = {
    body: {nodeType: 1}, activeElement: previous, otherDialogOpen: false, addEventListener() {},
    querySelector(selector: string) {
      if (selector === '.chat-actions-menu > summary') return menu;
      assert.equal(selector, 'dialog[open]');
      return this.otherDialogOpen ? {} : null;
    },
  };
  const globals = {document: page, window: {document: page, HTMLIFrameElement: class {}}, IS_REACT_ACT_ENVIRONMENT: true};
  const saved = Object.keys(globals).map((key) => ({key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key)}));
  Object.assign(globalThis, globals);
  const container = {nodeType: 1, tagName: 'DIV', ownerDocument: page, addEventListener() {}};
  const root = createRoot(container as unknown as HTMLDivElement);
  let dialog: React.ReactElement<DialogProps>;
  function Probe() {
    const node = render();
    assert.ok(isValidElement<DialogProps>(node) && node.type === 'dialog');
    dialog = node;
    if (initial !== 'detached') dialog.props.ref.current = box as unknown as HTMLDialogElement;
    return null;
  }
  let mounted = true;
  const unmount = () => act(() => {
    if (mounted) root.unmount();
    mounted = false;
  });
  ctx.after(async () => {
    try {
      await unmount();
    } finally {
      for (const {key, descriptor} of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  await act(async () => root.render(h(Probe)));
  assert.equal(box.showModal.mock.callCount(), initial === 'closed' ? 1 : 0);
  return {
    html: () => renderToStaticMarkup(dialog), props: () => dialog.props, unmount,
    box, menu, previous, page,
    change: (label: string, value: string) => act(() => {
      const picker = findElement(dialog, (el) => el.type === ModelAndEffortFields);
      assert.ok(isValidElement<React.ComponentProps<typeof ModelAndEffortFields>>(picker));
      const controls = capture(() => ModelAndEffortFields(picker.props));
      const field = findElement(controls, (el) => el.props['aria-label'] === label);
      assert.ok(field?.props.onChange, label);
      field.props.onChange({target: {value}});
    }),
    submit: () => act(async () => {
      const primary = findElement(dialog, (el) => el.props.className === 'primary');
      assert.ok(primary?.props.onClick && !primary.props.disabled);
      primary.props.onClick();
    }),
  };
}

type ElementProps = {
  children?: React.ReactNode;
  className?: string;
  disabled?: boolean;
  'aria-label'?: string;
  onClick?: () => void;
  onChange?: (event: {target: {value: string}}) => void;
};

function findElement(node: React.ReactNode, match: (el: React.ReactElement<ElementProps>) => boolean):
  React.ReactElement<ElementProps> | undefined {
  for (const child of React.Children.toArray(node)) {
    if (!isValidElement<ElementProps>(child)) continue;
    if (match(child)) return child;
    const nested = findElement(child.props.children, match);
    if (nested) return nested;
  }
}

const catalog = {models: [{id: 'two', efforts: ['low', 'high']}], source: 'live'};
const profile = {engine: 'gemini', id: 'target', model: 'two', available: true, effort: 'high'} as const;
const failedPost = async () => { throw Error('Submission failed'); };

test('AuditLaunchDialog announces missing profiles instead of showing the fieldset', async (ctx) => {
  const view = await mountDialog(ctx, () => AuditLaunchDialog({
    chatId: 'chat', currentEngine: 'codex', profiles: [], get: async () => ({catalog}), post: failedPost, onClose() {},
  }).children);
  assert.match(view.html(), /<p role="status">No available engine profiles/);
  assert.doesNotMatch(view.html(), /<fieldset/);
});

test('AuditLaunchDialog keeps the audit fieldset, alert, Tab guard and connected menu focus', async (ctx) => {
  const props = {
    chatId: 'chat', currentEngine: 'codex', get: async () => ({catalog}),
    post: failedPost, onClose() {},
  } as const;
  const view = await mountDialog(ctx, () => AuditLaunchDialog({...props, profiles: [profile]}).children);
  const html = view.html();
  assert.match(html, /^<dialog class="engine-switch-dialog" aria-labelledby="audit-launch-title"><div class="engine-switch-header">/);
  assert.match(html, /<h2 id="audit-launch-title">/);
  assert.match(html, /class="engine-switch-close" aria-label="Close audit dialog"/);
  assert.match(html, /<fieldset>.*aria-label="Audit engine".*aria-label="Audit profile".*aria-label="Audit model".*aria-label="Audit reasoning level".*<textarea aria-label="Audit goal".*aria-label="Code directory for audit".*<\/fieldset>/);
  assert.match(html, /class="engine-switch-hint".*class="engine-switch-actions"/);
  assert.deepEqual(keyDown(view.props(), 'Tab'), ['prevent', 'focus']);
  await view.change('Audit model', CUSTOM_MODEL_SENTINEL);
  assert.match(view.html(), /<input aria-label="Manual audit model ID" autoComplete="off" value="two"/i);
  assert.doesNotMatch(view.html(), /Audit reasoning level/);
  await view.change('Manual audit model ID', 'custom');
  assert.match(view.html(), /value="custom"/);
  await view.change('Audit model', 'two');
  assert.match(view.html(), /aria-label="Audit reasoning level"/);
  await view.submit();
  assert.match(view.html(), /<p role="alert">Submission failed<\/p>/);
  await view.unmount();
  assert.equal(view.box.close.mock.callCount(), 1);
  assert.deepEqual(view.menu.focus.mock.calls.map((call) => call.arguments), [[{preventScroll: true}]]);
  assert.equal(view.previous.focus.mock.callCount(), 0);
});

test('SwitchEngineDialog keeps picker labels, catalog status and alert without stealing focus from another dialog', async (ctx) => {
  const options = {allowed: true, current: {engine: 'codex'}, options: [{engine: 'gemini', label: 'Gemini', profiles: [profile]}]};
  const get = async (url: string) => url.includes('/model-catalog?') ? {catalog, warning: 'offline'} : options;
  const view = await mountDialog(ctx, () => SwitchEngineDialog({
    chatId: 'chat', revision: '1', get, post: failedPost, newId: () => 'id', onResult() {}, onClose() {},
  }).children);
  const html = view.html();
  assert.match(html, /^<dialog class="engine-switch-dialog" aria-labelledby="switch-title"><div class="engine-switch-header">/);
  assert.match(html, /<h2 id="switch-title">.*class="engine-switch-close" aria-label="Close engine switch"/);
  assert.match(html, /<fieldset>.*<select aria-label="Model".*<select aria-label="Reasoning effort".*<small class="engine-switch-hint" role="status">.*<\/fieldset>/);
  assert.deepEqual(keyDown(view.props(), 'Tab'), ['prevent', 'focus']);
  await view.change('Reasoning effort', 'low');
  assert.match(view.html(), /<option value="low" selected="">/);
  await view.change('Model', CUSTOM_MODEL_SENTINEL);
  assert.match(view.html(), /aria-label="Manual model ID" placeholder="e.g. gemini-4-neon"/);
  await view.change('Manual model ID', 'other');
  assert.match(view.html(), /value="other"/);
  await view.submit();
  assert.match(view.html(), /<p role="alert">Submission failed<\/p>/);
  view.page.otherDialogOpen = true;
  await view.unmount();
  assert.equal(view.menu.focus.mock.callCount(), 0);
});

for (const [engine, example] of [['codex', 'gpt-6.2-astra'], ['claude', 'claude-opus-4-6']] as const) {
  test('SwitchEngineDialog keeps ' + engine + ' presets and custom placeholder after catalog failure', async (ctx) => {
    const get = async (url: string) => {
      if (url.includes('/model-catalog?')) throw Error('offline');
      return {allowed: true, current: {engine: 'gemini'}, options: [{engine, label: engine, profiles: [{...profile, engine}]}]};
    };
    const view = await mountDialog(ctx, () => SwitchEngineDialog({
      chatId: 'chat', revision: '1', get, post: failedPost, newId: () => 'id', onResult() {}, onClose() {},
    }).children);
    assert.match(view.html(), /<small class="engine-switch-hint" role="status">/);
    assert.ok(view.html().includes('<option value="' + example + '"'));
    await view.change('Model', CUSTOM_MODEL_SENTINEL);
    assert.ok(view.html().includes('placeholder="e.g. ' + example + '"'));
  });
}

test('RotateSessionDialog prevents IME and busy cancellation and closes on ordinary idle Escape', async (ctx) => {
  let rejectRotation!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { rejectRotation = reject; });
  const onClose = ctx.mock.fn();
  const get = async () => ({
    allowed: true, recoveryMode: 'missing_native_file', queuedMessagesCount: 1,
    current: {engine: 'claude', profile: 'target', sharedWithChatIds: []},
  });
  const view = await mountDialog(ctx, () => RotateSessionDialog({
    chatId: 'chat', get, post: () => pending, onResult() {}, onClose,
  }).children);
  const html = view.html();
  assert.match(html, /^<dialog class="switch-engine-dialog rotate-session-dialog" aria-labelledby="rotate-session-title"><header class="switch-engine-header">/);
  assert.match(html, /<h2 id="rotate-session-title">.*class="icon-btn" aria-label="Close"/);
  assert.match(html, /class="switch-engine-body".*class="switch-engine-note" role="status".*<footer class="switch-engine-footer">/);
  assert.deepEqual(keyDown(view.props(), 'Tab'), ['prevent', 'focus']);
  view.props().onCompositionStart();
  assert.deepEqual(keyDown(view.props(), 'Escape'), ['prevent', 'stop']);
  cancel(view.props());
  view.props().onCompositionEnd();
  assert.equal(onClose.mock.callCount(), 0);
  await view.submit();
  assert.match(view.html(), /class="primary" disabled=""/);
  assert.deepEqual(keyDown(view.props(), 'Escape'), []);
  cancel(view.props());
  assert.equal(onClose.mock.callCount(), 0);
  await act(async () => rejectRotation(Error('Rotation failed')));
  assert.match(view.html(), /<div role="alert" class="switch-engine-error">Rotation failed<\/div>/);
  assert.deepEqual(keyDown(view.props(), 'Escape'), []);
  cancel(view.props());
  assert.equal(onClose.mock.callCount(), 1);
  view.menu.isConnected = false;
  await view.unmount();
  assert.equal(view.menu.focus.mock.callCount(), 0);
});

test('RotateSessionDialog blocks cancel in the submit turn before busy renders and allows it after failure', async (ctx) => {
  const get = async () => ({
    allowed: true, current: {engine: 'codex', profile: 'target', sharedWithChatIds: []},
  });
  const post = ctx.mock.fn(failedPost);
  const onClose = ctx.mock.fn();
  const view = await mountDialog(ctx, () => RotateSessionDialog({
    chatId: 'chat', get, post, onResult() {}, onClose,
  }).children);

  const idle = view.props();
  const submission = view.submit();
  assert.equal(post.mock.callCount(), 1);
  assert.equal(view.props(), idle);
  cancel(view.props());
  await submission;
  assert.equal(onClose.mock.callCount(), 0);
  assert.match(view.html(), /role="alert"[^>]*>Submission failed/);
  cancel(view.props());
  assert.equal(onClose.mock.callCount(), 1);
});

test('nested harness forms keep live regions for asynchronous errors, notices and warnings', () => {
  // The dialog SSR snapshots precede the nested forms' asynchronous loads.
  const project = readFileSync(new URL('../ui/harness-project.tsx', import.meta.url), 'utf8');
  const scope = readFileSync(new URL('../ui/harness-v2.tsx', import.meta.url), 'utf8');
  assert.ok(project.includes('<p role="alert">{error}</p>'));
  assert.ok(project.includes('<p role="status">{notice}</p>'));
  assert.ok(scope.includes('className="hv2-alert" role="alert"'));
  assert.ok(scope.includes('className="hv2-notice" role="status"'));
  assert.ok(scope.includes('className="hv2-warn-banner" role="status"'));
});

for (const project of [true, false]) {
  const name = project ? 'HarnessProjectDialog' : 'HarnessScopeDialog';
  test(name + ' retains its generated heading ID, navigation, native Tab and previous focus', async (ctx) => {
    const onClose = ctx.mock.fn();
    const api = async () => ({});
    const view = await mountDialog(ctx, () => project
      ? HarnessProjectDialog({project: {id: 'unconfirmed'}, api, onClose})
      : HarnessScopeDialog({scope: 'global', api, onClose}));
    const html = view.html();
    assert.match(html, /^<dialog class="harness-dialog" aria-labelledby="([^"]+)"><header><div><h2 id="\1">/);
    assert.match(html, /<button type="button" autofocus="" aria-label="Close /i);
    if (project) {
      assert.match(html, /aria-label="Close project properties".*<nav aria-label="Project section">.*class="harness-dialog-body"><p role="status">/);
    } else {
      assert.match(html, /aria-label="Close rules and skills".*class="harness-dialog-body"><div class="hv2-root">.*role="group" aria-label="Harness sections"/);
    }
    assert.deepEqual(keyDown(view.props(), 'Tab'), []);
    view.props().onCompositionStart();
    cancel(view.props());
    assert.equal(onClose.mock.callCount(), 0);
    view.props().onCompositionEnd();
    cancel(view.props());
    assert.equal(onClose.mock.callCount(), 1);
    await view.unmount();
    assert.equal(view.box.close.mock.callCount(), 1);
    assert.deepEqual(view.previous.focus.mock.calls.map((call) => call.arguments), [[]]);
    assert.equal(view.menu.focus.mock.callCount(), 0);
  });
}

for (const initial of ['open', 'detached'] as const) {
  test('HarnessScopeDialog avoids duplicate native show and close calls when initially ' + initial, async (ctx) => {
    const view = await mountDialog(ctx, () => HarnessScopeDialog({
      scope: 'lane', entityId: 'target', api: async () => ({}), onClose() {},
    }), initial);
    view.box.open = false;
    await view.unmount();
    assert.equal(view.box.close.mock.callCount(), 0);
    assert.equal(view.previous.focus.mock.callCount(), initial === 'open' ? 1 : 0);
  });
}
