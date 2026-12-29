import assert from 'node:assert/strict';
import {globSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {act, Children, cloneElement, createElement, isValidElement, type ReactElement, type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {parseSync, Visitor} from 'vite';
import {CapacityProvider} from '../ui/capacity.tsx';
import {connection} from '../ui/connection.ts';
import {getActiveI18n} from '../ui/i18n/index.ts';
import {browserStorage, LocalStore, type BackingStorage} from '../ui/local-store.ts';
import {SaveRequest} from '../ui/usability.tsx';
import {WorkBoard} from '../ui/work.tsx';
import {readPreference, usePreference} from '../ui/workbench.tsx';

test('production UI accesses localStorage only inside local-store.ts', () => {
  const ui = join(import.meta.dirname, '..', 'ui');
  const files = globSync('**/*.{ts,tsx}', {cwd: ui, exclude: ['**/*.test.{ts,tsx}', 'local-store.ts']});
  assert.ok(files.includes('work.tsx'));
  const violations: string[] = [];
  for (const file of files) {
    const source = readFileSync(join(ui, file), 'utf8');
    const parsed = parseSync(file, source);
    assert.deepEqual(parsed.errors, [], file);
    // Visit expressions inside templates, ignoring comments and literal text.
    new Visitor({
      Identifier(node) {
        if (node.name === 'localStorage') violations.push(file);
      },
      MemberExpression(node) {
        if (node.computed && node.property.type === 'Literal' && node.property.value === 'localStorage') {
          violations.push(file);
        }
      },
    }).visit(parsed.program);
  }
  assert.deepEqual(violations, []);
});

const failures = ['QuotaExceededError', 'SecurityError'] as const;
type Failure = typeof failures[number];

// Run React's real effects and updates without mounting the controls in a DOM.
function tab(t: TestContext) {
  const rows = new Map<string, string>();
  const writes: string[] = [];
  const mode: {failure?: Failure} = {};
  function checkWrite() {
    if (mode.failure) throw new DOMException('Full', mode.failure);
  }
  const storage: BackingStorage = {
    get length() { return rows.size; },
    key: i => [...rows.keys()][i] ?? null,
    getItem: key => rows.get(key) ?? null,
    setItem(key, value) { checkWrite(); rows.set(key, value); writes.push(key); },
    removeItem(key) { checkWrite(); rows.delete(key); },
  };
  const document = Object.assign(new EventTarget(), {nodeType: 9});
  const window = Object.assign(new EventTarget(), {document, HTMLIFrameElement: class {}});
  Object.defineProperty(window, 'localStorage', {get() {
    if (mode.failure === 'SecurityError') throw new DOMException('Denied', mode.failure);
    return storage;
  }});
  Object.assign(document, {defaultView: window});
  const host = Object.assign(new EventTarget(), {
    nodeType: 1, tagName: 'DIV', nodeName: 'DIV', ownerDocument: document, namespaceURI: 'http://www.w3.org/1999/xhtml',
  });
  const globals = {window, document, IS_REACT_ACT_ENVIRONMENT: true};
  const prior = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.assign(globalThis, globals);
  // Give each simulated tab its own cache, pending writes and one-way warning flag.
  const store = new LocalStore(() => globalThis.window.localStorage);
  for (const method of ['getItem', 'listKeys', 'setItem', 'trySetItem', 'removeItem', 'warning'] as const) {
    t.mock.method(browserStorage, method, store[method].bind(store));
  }
  const root = createRoot(host as unknown as HTMLElement);
  t.after(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      for (const [key, descriptor] of prior) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  let generation = 0;
  const mount = async (probe: () => ReactNode) => {
    await act(async () => root.render(createElement(probe, {key: ++generation})));
  };
  return {rows, writes, mode, mount};
}

for (const scenario of ['working', 'invalid JSON', 'SecurityError'] as const) {
  test('readPreference and usePreference with ' + scenario, async t => {
    const {rows, mode, mount} = tab(t);
    const key = 'pref:' + scenario;
    rows.set(key, scenario === 'invalid JSON' ? '{' : '0');
    if (scenario === 'SecurityError') mode.failure = scenario;
    const expected = scenario === 'working' ? 0 : 42;
    assert.equal(readPreference(key, 42), expected);
    let preference!: ReturnType<typeof usePreference<number>>;
    await mount(function Preference() {
      preference = usePreference(key, 42);
      return null;
    });
    assert.equal(preference[0], expected);
    await act(async () => preference[1](value => value + 1));
    assert.equal(preference[0], expected + 1);
    assert.equal(readPreference(key, 42), expected + 1);
    assert.equal(rows.get(key), scenario === 'SecurityError' ? '0' : String(expected + 1));
    mode.failure = undefined;
    assert.equal(readPreference(key, 42), expected + 1);
    browserStorage.removeItem(key);
  });
}

type Control = {
  children?: ReactNode;
  value?: string;
  disabled?: boolean;
  role?: string;
  onChange?: (event: {target: {value: string}}) => void;
  onClick?: () => void;
};

function findElement(tree: ReactNode, tag: string): ReactElement<Control> | undefined {
  for (const element of Children.toArray(tree)) {
    if (!isValidElement<Control>(element)) continue;
    if (element.type === tag || element.props.role === tag || (tag === 'account' && 'account' in element.props)) return element;
    const child = findElement(element.props.children, tag);
    if (child) return child;
  }
}

function findControl(tree: ReactNode, tag: string) {
  return findElement(tree, tag)?.props;
}

function assertUnsent(failure: Failure, key: string, prefix = key) {
  assert.equal(browserStorage.warning(), true);
  assert.deepEqual(browserStorage.listKeys(prefix), {ok: failure === 'QuotaExceededError', supported: true, keys: []});
  assert.equal(browserStorage.getItem(key), null);
}

for (const failure of failures) {
  test('SaveRequest skips POST on ' + failure + ', retries until notAccepted and records acknowledgement', t =>
    checkSaveRequest(t, failure));
  test('Capacity skips POST on ' + failure + ' and clears uncertain IDs only on notSent or a terminal receipt', t =>
    checkReset(t, failure));
}

async function checkSaveRequest(t: TestContext, failure: Failure) {
  const {rows, mode, mount} = tab(t);
  const key = 'aw-save-request-sample';
  const posts: string[] = [];
  const api = async () => ({message: null});
  const post = async (_url: string, value: {id: string}) => {
    posts.push(value.id);
    if (posts.length === 1) throw Error('Lost acknowledgement');
    if (posts.length === 2) throw Object.assign(Error('Rejected'), {notAccepted: true});
  };
  let tree: ReactNode;
  const send = async () => act(async () => findControl(tree, 'button')!.onClick!());
  await mount(function Save() {
    tree = SaveRequest({chat: 'sample', post, api, onRefresh() {}});
    return null;
  });
  assert.equal(browserStorage.warning(), false);
  mode.failure = failure;
  await send();
  assert.equal(posts.length, 0);
  assertUnsent(failure, key);
  assert.equal(Children.toArray(findControl(tree, 'alert')?.children).join(''), getActiveI18n().t('app.storageWarning'));
  mode.failure = undefined;
  await send();
  assert.equal(JSON.parse(rows.get(key)!).id, posts[0]);
  await send();
  assert.equal(posts[1], posts[0]);
  assert.equal(rows.has(key), false);
  await send();
  assert.notEqual(posts[2], posts[0]);
  const accepted = JSON.parse(rows.get(key)!);
  assert.equal(accepted.id, posts[2]);
  assert.equal(accepted.acknowledged, true);
}

async function checkReset(t: TestContext, failure: Failure) {
  const {rows, mode, mount} = tab(t);
  const key = 'aw-reset-account';
  const account = {
    id: 'account', engine: 'codex', provider: 'provider', policy: {group: 'group'}, hasLogin: true,
    windows: [], sessions: [], resets: {count: 1, observedAt: Date.now()},
  };
  const posts: string[] = [];
  const resets: {id: string; status: string}[] = [];
  t.mock.method(connection, 'json', async (url: string, init?: RequestInit) => {
    if (url === '/api/capacity') return {accounts: [account], resets, history: []};
    posts.push(String(init?.body));
    if (posts.length === 1) throw Error('Lost acknowledgement');
    if (posts.length === 2) throw Object.assign(Error('Rejected'), {notSent: true});
    return {receipt: {status: 'completed'}};
  });
  // Keep the real provider context and inspect its single account without a DOM.
  let open!: (profile: string) => void;
  let reset!: () => void;
  let card: ReactNode;
  function renderChild(child: ReactNode) {
    assert.ok(isValidElement(child) && typeof child.type === 'function');
    return (child.type as (props: unknown) => ReactNode)(child.props);
  }
  function Panel({panel}: {panel: ReactNode}) {
    card = renderChild(findElement(renderChild(panel), 'account'));
    reset = findControl(card, 'button')!.onClick!;
    return null;
  }
  function Provider() {
    const provider = CapacityProvider({children: null});
    open = provider.props.value.open;
    const [panel] = Children.toArray(provider.props.children);
    return cloneElement(provider, {}, panel && createElement(Panel, {panel}));
  }
  await mount(Provider);
  await act(async () => open('account'));
  assert.equal(browserStorage.warning(), false);
  mode.failure = failure;
  await act(async () => reset());
  assert.equal(posts.length, 0);
  assertUnsent(failure, key);
  assert.equal(findControl(card, 'alert')?.children, getActiveI18n().t('app.storageWarning'));
  assert.equal(findControl(card, 'button')?.children, getActiveI18n().t('capacity.useOneReset'));
  mode.failure = undefined;
  await act(async () => reset());
  assert.equal(rows.get(key), posts[0]);
  await act(async () => reset());
  assert.equal(posts[1], posts[0]);
  assert.equal(rows.has(key), false);
  await act(async () => reset());
  assert.equal(posts.length, 3);
  assert.notEqual(posts[2], posts[0]);
  assert.equal(rows.has(key), false);
  rows.set(key, posts[0]);
  resets.push({id: JSON.parse(posts[0]).id, status: 'unavailable'});
  await mount(Provider);
  await act(async () => open('account'));
  assert.equal(rows.has(key), false);
  assert.equal(posts.length, 3);
}

function work(t: TestContext, project: string) {
  const state = tab(t);
  const prefix = 'aw-work-intent:' + project + '/team:';
  const posts: {url: string; body: string; saved?: string; writes: number}[] = [];
  const response: {error?: Error; storageFailure?: Failure} = {};
  const api = async () => ({work: [], entities: []});
  const post = async (url: string, value: {key: string}) => {
    posts.push({url, body: JSON.stringify(value), saved: state.rows.get(prefix + value.key), writes: state.writes.length});
    state.mode.failure = response.storageFailure;
    if (response.error) throw response.error;
  };
  let tree: ReactNode;
  function Board() {
    tree = WorkBoard({project, entity: 'team', api, post, compact: true});
    return null;
  }
  return {
    ...state, prefix, posts, response,
    open: () => state.mount(Board),
    editor: () => findControl(tree, 'textarea')!,
    alert: () => findControl(tree, 'alert')?.children,
    async enter(value: string) {
      const editor = findControl(tree, 'textarea')!;
      assert.equal(editor.disabled, false);
      await act(async () => editor.onChange!({target: {value}}));
    },
    async send() {
      const button = findControl(tree, 'button')!;
      assert.equal(button.disabled, false);
      await act(async () => button.onClick!());
    },
  };
}

test('Work writes the exact intent before each POST and retries an unknown outcome only on demand', async t => {
  const w = work(t, 'normal');
  await w.open();
  await w.enter('  Check the report  ');
  w.response.error = Error('Lost acknowledgement');
  await w.send();
  assert.equal(w.posts.length, 1);
  const body = w.posts[0].body;
  const {key} = JSON.parse(body);
  assert.ok(key);
  assert.deepEqual(JSON.parse(body), {to: 'normal/team', text: 'Check the report', key, kind: 'task'});
  assert.deepEqual(w.posts[0], {url: '/workspace/send', body, saved: body, writes: 1});
  assert.equal(w.rows.get(w.prefix + key), body);
  await w.open();
  assert.equal(w.posts.length, 1);
  assert.equal(w.editor().value, 'Check the report');
  assert.equal(w.editor().disabled, true);
  w.response.error = undefined;
  await w.send();
  assert.deepEqual(w.posts[1], {url: '/workspace/send', body, saved: body, writes: 2});
  assert.equal(w.rows.size, 0);
  assert.equal(w.editor().value, '');
});

test('Work restores by sorted key within one identity and clears only the accepted or rejected send', async t => {
  const w = work(t, 'sorted');
  const draft = (key: string) => JSON.stringify({to: 'another/team', text: 'Task ' + key, key, kind: 'task'});
  w.rows.set(w.prefix + 'z', draft('z'));
  w.rows.set(w.prefix + 'a', draft('a'));
  w.rows.set('aw-work-intent:sorted/team2:0', draft('0'));
  await w.open();
  assert.equal(w.editor().value, 'Task a');
  await w.send();
  assert.equal(w.posts[0].saved, draft('a'));
  assert.equal(w.rows.has(w.prefix + 'a'), false);
  assert.equal(w.editor().value, 'Task z');
  w.response.error = Object.assign(Error('Rejected'), {notAccepted: true});
  await w.send();
  assert.equal(w.posts[1].saved, draft('z'));
  assert.equal(w.editor().disabled, false);
  assert.equal(w.editor().value, 'Task z');
  assert.deepEqual([...w.rows.keys()], ['aw-work-intent:sorted/team2:0']);
});

for (const failure of failures) {
  test('Work keeps an unsent draft editable after ' + failure + ' and sends the edit', async t => {
    const w = work(t, 'fresh');
    await w.open();
    await w.enter('First draft');
    const uuid = t.mock.method(crypto, 'randomUUID');
    assert.equal(browserStorage.warning(), false);
    w.mode.failure = failure;
    await w.send();
    assert.equal(w.posts.length, 0);
    assert.equal(w.rows.size, 0);
    assert.equal(uuid.mock.callCount(), 1);
    const unsent = uuid.mock.calls[0].result;
    assertUnsent(failure, w.prefix + unsent, w.prefix);
    assert.equal(w.alert(), getActiveI18n().t('app.storageWarning'));
    assert.equal(w.editor().value, 'First draft');
    await w.enter('Edited draft');
    w.mode.failure = undefined;
    await w.send();
    assert.equal(w.alert(), undefined);
    assert.equal(w.posts.length, 1);
    const sent = JSON.parse(w.posts[0].body);
    assert.equal(sent.text, 'Edited draft');
    assert.notEqual(sent.key, unsent);
    assert.equal(w.posts[0].saved, w.posts[0].body);
    assert.deepEqual(browserStorage.listKeys(w.prefix).keys, []);
    assert.equal(w.editor().value, '');
    assert.equal(w.editor().disabled, false);
  });

  test('Work preserves a persisted uncertain send when its retry write fails with ' + failure, async t => {
    const w = work(t, 'uncertain');
    await w.open();
    await w.enter('Check the report');
    w.response.error = Error('Lost acknowledgement');
    await w.send();
    const {body} = w.posts[0];
    const record = w.prefix + JSON.parse(body).key;
    assert.equal(w.rows.get(record), body);
    assert.equal(browserStorage.warning(), false);
    w.response.error = undefined;
    w.mode.failure = failure;
    await w.send();
    assert.equal(w.posts.length, 1);
    assert.equal(browserStorage.warning(), true);
    assert.equal(w.alert(), getActiveI18n().t('app.storageWarning'));
    assert.equal(w.editor().disabled, true);
    assert.equal(w.editor().value, 'Check the report');
    assert.equal(w.rows.get(record), body);
    assert.deepEqual(browserStorage.listKeys(w.prefix).keys, [record]);
    assert.equal(browserStorage.getItem(record), body);
    w.mode.failure = undefined;
    await w.send();
    assert.deepEqual(w.posts[1], {url: '/workspace/send', body, saved: body, writes: 2});
    assert.equal(w.rows.size, 0);
    assert.equal(w.editor().disabled, false);
  });

  test('Work retains a pending draft and hides failed cleanup under ' + failure, async t => {
    const w = work(t, failure);
    w.mode.failure = failure;
    // Exercise an existing pending record independently of fresh pre-POST writes.
    const pending = {to: failure + '/team', key: 'pending', kind: 'task', text: 'Keep this task'};
    assert.equal(browserStorage.setItem(w.prefix + pending.key, JSON.stringify(pending)), false);
    await w.open();
    assert.equal(w.editor().disabled, true);
    await w.send();
    assert.equal(w.posts.length, 0);
    assert.equal(w.rows.size, 0);
    const listed = browserStorage.listKeys(w.prefix);
    assert.equal(listed.ok, failure === 'QuotaExceededError');
    assert.equal(listed.keys.length, 1);
    const record = listed.keys[0];
    const saved = browserStorage.getItem(record);
    assert.ok(saved);
    assert.equal(record, w.prefix + JSON.parse(saved).key);
    await w.open();
    assert.equal(w.editor().value, 'Keep this task');
    assert.equal(w.editor().disabled, true);
    assert.equal(w.posts.length, 0);
    w.mode.failure = undefined;
    w.response.storageFailure = failure;
    if (failure === 'SecurityError') w.response.error = Object.assign(Error('Rejected'), {notAccepted: true});
    await w.send();
    assert.deepEqual(w.posts, [{url: '/workspace/send', body: saved, saved, writes: 1}]);
    assert.equal(w.rows.get(record), saved);
    assert.equal(browserStorage.getItem(record), null);
    assert.deepEqual(browserStorage.listKeys(w.prefix).keys, []);
    w.mode.failure = undefined;
    await w.open();
    assert.equal(w.editor().value, '');
    assert.equal(w.editor().disabled, false);
    browserStorage.removeItem(record);
  });
}

test('Work tolerates another tab removing the listed draft before it can be read', async t => {
  const w = work(t, 'concurrent');
  const record = w.prefix + 'gone';
  w.rows.set(record, JSON.stringify({to: 'p/e', key: 'gone', kind: 'task', text: 'Removed'}));
  const get = browserStorage.getItem.bind(browserStorage);
  t.mock.method(browserStorage, 'getItem', (key: string) => {
    if (key === record) w.rows.delete(key);
    return get(key);
  });
  await w.open();
  assert.equal(w.rows.has(record), false);
  assert.equal(w.editor().value, '');
  assert.equal(w.editor().disabled, false);
  assert.equal(w.alert(), undefined);
  assert.equal(w.posts.length, 0);
});

test('Work keeps malformed drafts out of the editor on mount and after acceptance', async t => {
  const w = work(t, 'malformed');
  w.rows.set(w.prefix + 'b', '{');
  await w.open();
  assert.match(String(w.alert()), /Could not restore/);
  assert.equal(w.editor().disabled, false);
  w.rows.set(w.prefix + 'a', JSON.stringify({to: 'p/e', key: 'a', kind: 'task', text: 'Valid'}));
  w.rows.set(w.prefix + 'b', JSON.stringify({to: 'p/e', key: 'b', kind: 'task', text: {}}));
  await w.open();
  await w.send();
  assert.match(String(w.alert()), /Could not restore/);
  assert.equal(w.editor().value, '');
  assert.equal(w.editor().disabled, false);
  assert.equal(w.posts.length, 1);
  assert.equal(w.rows.has(w.prefix + 'b'), true);
});
