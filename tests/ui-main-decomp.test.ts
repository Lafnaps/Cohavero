import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test, {type TestContext} from 'node:test';
import React, {act, Children, createElement as h, isValidElement} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToReadableStream, renderToStaticMarkup} from 'react-dom/server';
// @ts-expect-error Standalone ESM script without a declaration file.
import {runCodeHealth} from '../scripts/code-health.mjs';
import {recordLiveTailIntoPendingBridge} from '../ui/chat-reading-helpers.ts';
import {ConnectionErrorText} from '../ui/connection-gate.tsx';
import {browserStorage} from '../ui/local-store.ts';
import {MainEmptyStage} from '../ui/main-empty-stage.tsx';
import {MainHistoryShellOverlay, MainOverlays} from '../ui/main-overlays.tsx';
import {messageWindowKey, tailWindow} from '../ui/message-window.ts';
import {isAcceptedJumpWindow, useMainScrollAndJump} from '../ui/use-main-scroll-and-jump.ts';

const noop = () => {};
const api = async () => ({});
const project = {id: 'p', name: 'Project', entities: [], description: 'Project description'};
const chat = {id: 'chat', title: 'Review', project: 'p', engine: 'codex', profile: 'profile'};
const catalog = {projects: [project], entities: [], projectFolders: [], connections: []};

// Inspect the real callbacks and keys without rendering client-only children or portals.
function capture<T>(read: () => T) {
  let result!: T;
  function Probe() {
    result = read();
    return null;
  }
  renderToStaticMarkup(h(Probe));
  return result;
}

type Element = React.ReactElement<Record<string, unknown> & {children?: React.ReactNode}>;
function elements(tree: React.ReactNode): Element[] {
  const result: Element[] = [];
  Children.forEach(tree, child => {
    if (!isValidElement<Element['props']>(child)) return;
    result.push(child, ...elements(child.props.children));
  });
  return result;
}

function invoke(element: Element, name: string, ...args: unknown[]) {
  const callback = element.props[name];
  assert.ok(typeof callback === 'function', name);
  callback(...args);
}

async function renderPanels(element: React.ReactElement) {
  const stream = await renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}

function installGlobals(ctx: TestContext, globals: Record<string, unknown>) {
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {configurable: true, writable: true, value});
    ctx.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

function emptyStage(): React.ComponentProps<typeof MainEmptyStage> {
  return {
    selected: '', detailError: '', setDetailError: noop, taskSelection: '',
    historyWindow: {current: tailWindow()}, scrollFollow: {current: false}, readingRestore: {current: ''},
    refreshQueue: {current: null}, focusEntity: 'lane', catalog, refreshCatalog: noop, chats: [],
    workSummary: {}, insights: {items: []}, chatMode: 'normal', setChatMode: noop,
    focusEntry: null, setFocusEntry: noop, openInsight: noop, renderQuestion: () => null,
    navigation: null, uiUpdateAction: null, widthControl: null, wide: true, setWide: noop,
    api, post: api, openProject: noop, openEntity: noop, choose: noop, visitEntity: noop,
    openSplitChat: noop, onNew: noop, setError: noop,
  };
}

test('MainEmptyStage gives a selected chat priority and retries the same window or opens the tail', () => {
  const props = emptyStage();
  props.selected = 'chat';
  props.activeProject = project;
  assert.match(renderToStaticMarkup(h(MainEmptyStage, props)),
    /^<section class="chat-loading" aria-busy="true" aria-label="Loading selected chat"><div role="status"><p>Loading conversation[^<]*<\/p><\/div><\/section>$/);

  const events: unknown[] = [];
  props.detailError = 'Load failed';
  props.setDetailError = value => events.push(value);
  props.refreshQueue.current = {request: (...args) => events.push(args)};
  for (const anchor of [{anchorId: 'message'}, {anchorTaskId: 'task'}]) {
    const window = {direction: 'around' as const, ...anchor};
    props.historyWindow.current = window;
    props.scrollFollow.current = false;
    props.readingRestore.current = '';
    // ConnectionErrorText subscribes to the browser connection without a server snapshot.
    const tree = elements(capture(() => MainEmptyStage(props)));
    assert.equal(tree[0].type, 'section');
    assert.equal(tree[0].props.className, 'chat-loading');
    assert.equal(tree[0].props['aria-busy'], false);
    assert.equal(tree[0].props['aria-label'], 'Loading selected chat');
    assert.equal(tree[1].props.role, 'alert');
    assert.equal(tree.find(el => el.type === ConnectionErrorText)?.props.message, props.detailError);
    const buttons = tree.filter(el => el.type === 'button');
    assert.deepEqual(buttons.map(el => el.props.children), ['Retry loading', 'Open latest messages']);
    invoke(buttons[0], 'onClick');
    assert.equal(props.historyWindow.current, window);
    assert.equal(props.scrollFollow.current, false);
    assert.equal(props.readingRestore.current, '');
    assert.deepEqual(events.splice(0), ['', [{detail: true}, true]]);
    invoke(buttons[1], 'onClick');
    assert.deepEqual(props.historyWindow.current, tailWindow());
    assert.equal(props.scrollFollow.current, true);
    assert.equal(props.readingRestore.current, 'chat:');
    assert.deepEqual(events.splice(0), ['', [{detail: true}, true]]);
  }
  for (const window of [tailWindow(), {direction: 'task', taskId: 'task'} as const, {direction: 'around', anchor: 5} as const]) {
    props.historyWindow.current = window;
    const tree = elements(capture(() => MainEmptyStage(props)));
    assert.deepEqual(tree.filter(el => el.type === 'button').map(el => el.props.children), ['Retry loading']);
  }
});

test('MainEmptyStage renders the keyed project panel and forwards project creation and navigation', async () => {
  const props = emptyStage();
  props.activeProject = project;
  const events: unknown[] = [];
  props.openProject = (...args) => events.push(args);
  props.setError = warning => events.push(warning);
  props.refreshQueue.current = {request: (...args) => events.push(args)};
  const html = await renderPanels(h(MainEmptyStage, props));
  assert.match(html, /<div class="project-overview"><div class="overview-heading">/);
  assert.match(html, /<p>Project description<\/p>/);
  assert.doesNotMatch(html, /home-workspace|chat-loading/);
  const [panel] = elements(capture(() => MainEmptyStage(props)));
  assert.equal(panel.key, 'p/lane');
  assert.equal(panel.props.project, project);
  assert.equal(panel.props.onFoldersChanged, props.refreshCatalog);
  assert.equal(panel.props.onChat, props.choose);
  assert.equal(panel.props.recent, null);
  invoke(panel, 'onProjectOverview');
  invoke(panel, 'onProjectChanged');
  invoke(panel, 'onCreated', {project: 'p', entity: 'lane'}, 'warning');
  assert.deepEqual(events, [['p'], [{catalog: true}, true], [{catalog: true}, true], ['p', 'lane'], 'warning']);
});

test('MainEmptyStage renders the home workspace with session and new chat controls', async ctx => {
  const props = emptyStage();
  const onNew = ctx.mock.fn();
  props.onNew = onNew;
  const html = await renderPanels(h(MainEmptyStage, props));
  assert.match(html, /^<div class="home-workspace">.*<div class="project-overview sessions-overview overview-projects-column">/s);
  assert.match(html, /<button type="button" class="primary overview-new-chat">/);
  assert.match(html, /role="group" aria-label=/);
  assert.doesNotMatch(html, /chat-loading/);
  const [, panel] = elements(capture(() => MainEmptyStage(props)));
  assert.equal(panel.props.projects, catalog.projects);
  assert.equal(panel.props.entities, catalog.entities);
  assert.equal(panel.props.onProject, props.openProject);
  assert.equal(panel.props.onSplitChat, props.openSplitChat);
  invoke(panel, 'onNew');
  assert.equal(onNew.mock.callCount(), 1);
});

test('MainHistoryShellOverlay keeps search identity, return paths and both saved-history controls', async () => {
  const events: unknown[] = [];
  const props: React.ComponentProps<typeof MainHistoryShellOverlay> = {
    historyContext: null, setHistoryContext: value => events.push(value), setHistorySearch: value => events.push(value),
    savedHistoryView: 'progress', setSavedHistoryView: value => events.push(value),
    chat, taskSelection: 'task', api, projects: catalog.projects,
  };
  const html = await renderPanels(h(MainHistoryShellOverlay, props));
  assert.match(html, /^<section class="history-context-shell" aria-label="Saved conversation history"><header><h1>Review .* history<\/h1><button>Back to conversation<\/button><\/header>/);
  assert.match(html, /<div class="history-context-scroll">.*<section class="conversation-history-view"/s);
  assert.match(html, /<footer><button class="primary">Back to conversation<\/button><\/footer><\/section>$/);
  const tree = elements(capture(() => MainHistoryShellOverlay(props)));
  assert.deepEqual(tree.find(el => el.props.view)?.props, {chat: 'chat', view: 'progress', task: 'task', api});
  for (const button of tree.filter(el => el.type === 'button')) invoke(button, 'onClick');
  assert.deepEqual(events.splice(0), [null, null]);
  props.chat = undefined;
  assert.equal(renderToStaticMarkup(h(MainHistoryShellOverlay, props)), '');
  props.historyContext = {searchDocumentId: 'doc'};
  const context = elements(capture(() => MainHistoryShellOverlay(props))).find(el => el.props.item);
  assert.ok(context);
  assert.equal(context.key, 'doc');
  assert.equal(context.props.item, props.historyContext);
  invoke(context, 'onReturn');
  invoke(context, 'onConversation');
  assert.deepEqual(events, [null, true, null, false]);
});

test('MainOverlays forwards the active panels, preserves keys and restores only connected search triggers', async ctx => {
  const events: unknown[] = [];
  const trigger = {isConnected: true, focus: ctx.mock.fn()};
  const frames: FrameRequestCallback[] = [];
  installGlobals(ctx, {requestAnimationFrame: (fn: FrameRequestCallback) => frames.push(fn)});
  const lane = {projectId: 'p', entityId: 'lane', title: 'Lane', conversationId: 'chat', defaultEngine: 'claude'} as const;
  const props: React.ComponentProps<typeof MainOverlays> = {
    panels: {
      quickSwitch: true, setQuickSwitch: open => events.push(['quick', open]),
      historySearch: true, setHistorySearch: open => events.push(['search', open]),
      historySearchTrigger: {current: trigger as unknown as HTMLElement},
      foldersModalOpen: false, foldersModalOpener: {current: trigger as unknown as HTMLElement},
      closeFoldersModal: () => events.push('folders'),
      connectionsOpen: false, setConnectionsOpen: open => events.push(['connections', open]),
      settings: false, settingsSection: 'model', setSettings: open => events.push(['settings', open]),
      globalHarnessOpen: false, setGlobalHarnessOpen: open => events.push(['global', open]),
      laneHarnessTarget: null, setLaneHarnessTarget: value => events.push(['lane', value]),
    },
    chat, chats: [chat], catalog, catalogVersion: 7, api, post: api, error: 'Diagnostics error',
    activityOpen: true, activity: [], toggleActivity: open => events.push(['activity', open]),
    visitEntity: noop, choose: noop, historyContext: {searchDocumentId: 'doc'}, openInsight: noop,
    refreshCatalog: () => events.push('catalog'), settingsProfiles: [], displayedSettings: {}, geminiSettings: {},
    acceptSavedSettings: (...args) => events.push(args), refresh: () => events.push('refresh'), newChat: null,
  };
  const html = await renderPanels(h(MainOverlays, props));
  assert.equal(html.match(/<dialog class="quick-picker"/g)?.length, 2);
  assert.match(html, /<p role="alert">Diagnostics error<\/p>/);
  assert.match(html, /<button>Review<\/button>/);
  assert.match(html, /class="modal-backdrop" hidden="".*class="history-search modal" role="dialog"/s);
  Object.assign(props.panels, {
    foldersModalOpen: true, connectionsOpen: true, settings: true, globalHarnessOpen: true, laneHarnessTarget: lane,
  });
  props.newChat = {
    entity: 'lane', title: 'New', setTitle: noop, setEntity: noop, engine: 'codex', setEngine: noop,
    setModel: noop, openEntity: noop, setProfile: noop, setError: noop, openingChat: false,
    profile: 'profile', available: [], setCreationEffort: noop, setLaunchCheck: noop, setLaunchNotice: noop,
    model: 'model', creationEffort: '', creationSelection: null, setCreationSelection: noop,
    creationCatalog: null, setCreationCatalog: noop, creationProfiles: [], launchNotice: '', launchCheck: null,
    create: () => events.push('create'), onClose: () => events.push('new'),
  };
  const panels = elements(MainOverlays(props)).filter(el => el.type !== React.Fragment);
  assert.equal(panels.length, 9);
  const [diagnostics, quick, search, folders, connections, settings, creation, global, scoped] = panels;
  assert.equal(diagnostics.props.activity, props.activity);
  assert.equal(quick.props.chats, props.chats);
  assert.equal(quick.props.onEntity, props.visitEntity);
  assert.equal(search.props.hidden, true);
  assert.equal(search.props.onOpen, props.openInsight);
  assert.equal(folders.props.opener, trigger);
  assert.equal(folders.props.catalogVersion, 7);
  assert.equal(folders.props.onFoldersChanged, props.refreshCatalog);
  assert.equal(connections.props.connections, catalog.connections);
  assert.equal(settings.key, 'chat');
  assert.equal(settings.props.projectName, 'Project');
  assert.equal(settings.props.settingsView, props.displayedSettings);
  assert.equal(settings.props.geminiSettings, props.geminiSettings);
  assert.deepEqual(creation.props, {...props.newChat, catalog, api, error: props.error});
  assert.equal(global.props.scope, 'global');
  assert.equal(scoped.key, 'lane');
  assert.equal(scoped.props.scope, 'lane');
  for (const [key, value] of Object.entries(lane)) assert.equal(scoped.props[key], value);
  invoke(connections, 'onChange');
  invoke(settings, 'onSavedSettings', {name: 'new'});
  invoke(creation, 'create');
  for (const panel of panels) invoke(panel, 'onClose');
  assert.deepEqual(events, [
    'catalog', ['chat', {name: 'new'}], 'create', ['activity', false], ['quick', false], ['search', false],
    'folders', ['connections', false], ['settings', false], 'refresh', 'new', ['global', false], ['lane', null],
  ]);
  assert.equal(props.panels.historySearchTrigger.current, null);
  assert.equal(trigger.focus.mock.callCount(), 0);
  frames.shift()!(0);
  assert.deepEqual(trigger.focus.mock.calls[0].arguments, [{preventScroll: true}]);
  props.panels.historySearchTrigger.current = trigger as unknown as HTMLElement;
  invoke(search, 'onClose');
  trigger.isConnected = false;
  frames.shift()!(1);
  assert.equal(trigger.focus.mock.callCount(), 1);
});

test('isAcceptedJumpWindow requires the requested unfiltered chat, matching window and target', () => {
  const accepted = {conversation: {id: 'chat'}, messageWindow: 'bounded', messages: [{id: 'target'}]};
  assert.equal(isAcceptedJumpWindow(accepted, accepted, 'chat', 'target'), true);
  assert.equal(isAcceptedJumpWindow(accepted, accepted, 'chat'), true);
  assert.equal(isAcceptedJumpWindow(accepted, accepted, 'other', 'target'), false);
  assert.equal(isAcceptedJumpWindow(accepted, accepted, 'chat', 'missing'), false);
  assert.equal(isAcceptedJumpWindow({...accepted, taskFilterId: 'task'}, accepted, 'chat', 'target'), false);
  assert.equal(isAcceptedJumpWindow(accepted, {messageWindow: 'different'}, 'chat', 'target'), false);
  assert.equal(isAcceptedJumpWindow(null, accepted, 'chat'), false);
});

type ScrollOptions = Parameters<typeof useMainScrollAndJump>[0];
const conversation = {id: 'chat', updatedAt: '2026-07-03T10:00:00.000Z'};
const clockSample = {serverNow: '2026-07-03T10:00:20.000Z', receivedAt: 10};
const detail = {
  conversation, messages: [{id: 'first', position: 11, role: 'user'}, {id: 'last', position: 12, role: 'assistant'}],
  oldestCursor: 11, hasMore: true, hasNewer: false, messageWindow: messageWindowKey(tailWindow()),
  serverNow: clockSample.serverNow, clockSample,
};

function scrollFixture(ctx: TestContext) {
  const calls: unknown[] = [];
  const stored = new Map<string, string>();
  ctx.mock.method(browserStorage, 'getItem', (key: string) => stored.get(key) ?? null);
  ctx.mock.method(browserStorage, 'setItem', (key: string, value: string) => {stored.set(key, value);});
  const row = {
    dataset: {messageId: 'first', messagePosition: '11'}, tabIndex: -1,
    getClientRects: () => [{}], getBoundingClientRect: () => ({top: 80, bottom: 115, height: 35}),
    classList: {add: ctx.mock.fn(), remove: ctx.mock.fn()}, focus: ctx.mock.fn(),
  };
  const box = {
    scrollHeight: 950, scrollTop: 100, clientHeight: 300, clientTop: 1,
    getBoundingClientRect: () => ({top: 50}), querySelectorAll: () => [row], scrollTo: ctx.mock.fn(),
  };
  const options: ScrollOptions = {
    selected: 'chat', selectedRef: {current: 'chat'}, chat, detail, detailRef: {current: detail}, effectiveDetail: detail,
    setDetail: update => {
      const next = typeof update === 'function' ? update(options.detailRef.current) : update;
      options.detailRef.current = next;
      options.detail = next;
      options.effectiveDetail = next;
      calls.push(['detail', next?.messageWindow]);
    },
    setDetailError: value => calls.push(['detailError', value]), setError: error => calls.push(['error', error]),
    contentReady: 'chat', progressRows: [], progressSummary: null, nativeHistoryState: null, nativeReady: false,
    scroller: {current: box as unknown as HTMLDivElement}, scrollFollow: {current: false}, scrollAnchor: {current: null},
    historyWindow: {current: tailWindow()}, historyContext: null, setHistoryContext: noop,
    savedHistoryView: null, setSavedHistoryView: noop, focusEntry: null, setFocusEntry: value => calls.push(['focus', value]),
    taskSelection: '', setTaskSelection: task => {options.taskSelection = task; calls.push(['task', task]);},
    taskOlder: null, setTaskOlder: update => {
      options.taskOlder = typeof update === 'function' ? update(options.taskOlder) : update;
    },
    taskHistoryEpochRef: {current: 1}, pendingOlderBridgeRef: {current: null},
    setTailTransitionPending: value => calls.push(['tail', value]),
    refreshQueue: {current: {request: work => calls.push(work)}}, refreshVersion: {current: 0},
    activeFetch: {current: null}, retryRefresh: {current: {}},
    api: async route => {calls.push(route); return detail;},
    dismissOverlayDrawerAfterNav: focus => calls.push(['dismiss', focus]),
  };
  return {options, calls, box, row, stored};
}

// Run the hook with React effects, including pagehide and pending-jump cleanup.
async function mountScroll(ctx: TestContext, options: ScrollOptions) {
  const document = Object.assign(new EventTarget(), {nodeType: 9});
  const window = Object.assign(new EventTarget(), {document, HTMLIFrameElement: class {}, setTimeout, clearTimeout});
  const host = Object.assign(new EventTarget(), {nodeType: 1, tagName: 'DIV', ownerDocument: document});
  const root = createRoot(host as unknown as HTMLDivElement);
  ctx.after(async () => {await act(async () => root.unmount());});
  installGlobals(ctx, {window, document, IS_REACT_ACT_ENVIRONMENT: true});
  let state!: ReturnType<typeof useMainScrollAndJump>;
  function Probe() {
    state = useMainScrollAndJump(options);
    return null;
  }
  const render = () => act(async () => root.render(h(Probe)));
  await render();
  return {get current() {return state;}, render, window};
}

test('reading restore waits for native rows, saves the SQL position and follows the tail on demand', async ctx => {
  const {options, calls, box, stored} = scrollFixture(ctx);
  const key = 'aw-reading-chat:';
  const saved = JSON.stringify({anchor: 'native:1', follow: false, top: 135});
  stored.set(key, saved);
  const hook = await mountScroll(ctx, options);
  assert.equal(hook.current.readingRestore.current, '');
  hook.current.rememberReading();
  assert.equal(stored.get(key), saved);
  options.nativeHistoryState = {chat: 'chat', done: true};
  await hook.render();
  assert.equal(hook.current.readingRestore.current, '');
  options.progressSummary = {chat: 'chat', done: true};
  await hook.render();
  assert.equal(box.scrollTop, 135);
  assert.equal(hook.current.readingRestore.current, 'chat:');
  hook.current.rememberReading();
  assert.deepEqual(JSON.parse(stored.get(key)!), {from: 11, position: 11, follow: false, anchor: 'first', offset: 30, top: 135});
  assert.equal(stored.get('aw-reading-chat'), stored.get(key));
  const bottom = hook.current.scrollChatToBottom;
  options.historyWindow.current = {direction: 'around', anchor: 11};
  options.scrollAnchor.current = {id: 'chat', offset: 1, top: 30, height: 900};
  hook.current.scrollInputAt.current = 80;
  bottom();
  assert.equal(options.scrollFollow.current, true);
  assert.equal(options.scrollAnchor.current, null);
  assert.equal(hook.current.scrollInputAt.current, 0);
  assert.deepEqual(options.historyWindow.current, tailWindow());
  assert.deepEqual(calls, [{detail: true}]);
  assert.deepEqual(box.scrollTo.mock.calls[0].arguments, [{top: 950, behavior: 'smooth'}]);
  hook.window.dispatchEvent(new Event('pagehide'));
  assert.equal(JSON.parse(stored.get(key)!).follow, true);

  options.taskSelection = 'task';
  options.historyWindow.current = {direction: 'task', taskId: 'task'};
  await hook.render();
  assert.equal(hook.current.scrollChatToBottom, bottom);
  bottom();
  assert.equal(options.historyWindow.current.direction, 'task');
  assert.equal(calls.length, 1);
});

test('attachScroller follows resizes while pinned and late cleanup cannot detach a replacement', async ctx => {
  const {options, box} = scrollFixture(ctx);
  const observe = ctx.mock.fn();
  const disconnect = ctx.mock.fn();
  const callbacks: (() => void)[] = [];
  installGlobals(ctx, {
    ResizeObserver: class {
      constructor(callback: () => void) {callbacks.push(callback);}
      observe = observe;
      disconnect = disconnect;
    },
  });
  options.scroller.current = null;
  const hook = await mountScroll(ctx, options);
  const first = Object.assign(box, {firstElementChild: {}});
  const detach = hook.current.attachScroller(first as unknown as HTMLDivElement);
  assert.ok(detach);
  assert.deepEqual(observe.mock.calls.map(call => call.arguments), [[first, {box: 'border-box'}], [first.firstElementChild]]);
  callbacks[0]();
  assert.equal(first.scrollTop, 100);
  options.scrollFollow.current = true;
  callbacks[0]();
  assert.equal(first.scrollTop, first.scrollHeight);
  const next = {...box} as unknown as HTMLDivElement;
  const detachNext = hook.current.attachScroller(next);
  assert.ok(detachNext);
  detach();
  assert.equal(options.scroller.current, next);
  detachNext();
  assert.equal(disconnect.mock.callCount(), 2);
  assert.equal(options.scroller.current, null);
});

test('only user input pages at the scroll boundaries and only the actual tail resumes follow', async ctx => {
  const {options, box} = scrollFixture(ctx);
  const routes: string[] = [];
  options.api = async route => {
    routes.push(route);
    return {...detail, hasNewer: route.includes('direction=before')};
  };
  const hook = await mountScroll(ctx, options);
  box.scrollTop = 60;
  hook.current.scrollHandlers.onScroll();
  assert.equal(routes.length, 0);
  hook.current.scrollHandlers.onWheel();
  box.scrollTop = 61;
  hook.current.scrollHandlers.onScroll();
  assert.deepEqual(options.historyWindow.current, {direction: 'around', anchor: 12});
  assert.equal(options.scrollFollow.current, false);
  box.scrollTop = 60;
  await act(async () => hook.current.scrollHandlers.onScroll());
  assert.equal(options.historyWindow.current.direction, 'before');
  box.scrollTop = box.scrollHeight - box.clientHeight - 2;
  hook.current.scrollHandlers.onTouchStart();
  await act(async () => hook.current.scrollHandlers.onScroll());
  assert.equal(options.historyWindow.current.direction, 'after');
  assert.equal(options.scrollFollow.current, false);
  await act(async () => hook.current.scrollHandlers.onScroll());
  assert.deepEqual(options.historyWindow.current, tailWindow());
  assert.equal(options.scrollFollow.current, true);
  assert.deepEqual(routes.map(route => new URLSearchParams(route.split('?')[1]).get('direction')), ['before', 'after', 'tail']);
});

test('moveHistory keeps visible anchors across bounded pages, preserves the newer clock on 304 and returns to tail', async ctx => {
  const {options, box} = scrollFixture(ctx);
  const routes: string[] = [];
  const abort = new AbortController();
  options.activeFetch.current = abort;
  options.api = async route => {
    routes.push(route);
    const direction = new URLSearchParams(route.split('?')[1]).get('direction');
    return {...detail, hasNewer: direction !== 'tail', messageWindow: String(direction), serverNow: conversation.updatedAt};
  };
  const hook = await mountScroll(ctx, options);
  box.scrollTop = 100;
  await act(() => hook.current.moveHistory('before'));
  assert.equal(abort.signal.aborted, true);
  assert.equal(options.refreshVersion.current, 2);
  assert.deepEqual(options.historyWindow.current, {direction: 'before', anchor: 12});
  assert.equal(options.scrollFollow.current, false);
  assert.deepEqual(options.scrollAnchor.current, {id: 'chat', messageId: 'first', top: 100, height: 950, offset: 30});
  assert.equal(options.detail?.messageWindow, 'before');
  assert.equal(options.detail?.clockSample, clockSample);
  await act(() => hook.current.moveHistory('after'));
  assert.deepEqual(options.historyWindow.current, {direction: 'after', anchor: 11});
  assert.equal(options.scrollFollow.current, false);
  await act(async () => hook.current.scrollChatToBottom());
  assert.deepEqual(options.historyWindow.current, tailWindow());
  assert.equal(options.scrollFollow.current, true);
  assert.equal(options.scrollAnchor.current, null);
  assert.equal(options.detail?.messageWindow, 'tail');
  assert.equal(hook.current.loadingHistory, false);
  assert.deepEqual(routes, [
    '/conversations/chat?view=chat&window=bounded&direction=before&anchor=12',
    '/conversations/chat?view=chat&window=bounded&direction=after&anchor=11',
    '/conversations/chat?view=chat&window=bounded&direction=tail',
  ]);
});

test('moveHistory joins older task pages and ignores superseded navigation and task epochs', async ctx => {
  const {options, calls} = scrollFixture(ctx);
  options.api = async () => {
    options.refreshVersion.current++;
    return detail;
  };
  const hook = await mountScroll(ctx, options);
  await act(() => hook.current.moveHistory('before'));
  assert.deepEqual(options.historyWindow.current, tailWindow());
  assert.equal(calls.length, 0);

  options.taskSelection = 'task';
  options.historyWindow.current = {direction: 'task', taskId: 'task'};
  options.detail = options.detailRef.current = {...detail, taskFilterId: 'task'};
  const older = {messages: [{id: 'prior', position: 10}], oldestCursor: 10, hasMore: true};
  options.api = async route => {
    calls.push(route);
    const bridge = options.pendingOlderBridgeRef.current;
    assert.equal(bridge?.taskId, 'task');
    const live = {...detail, taskFilterId: 'task', messages: [detail.messages[1], {id: 'next', position: 13}]};
    assert.equal(recordLiveTailIntoPendingBridge(options.detailRef.current, live, bridge), false);
    options.detailRef.current = live;
    return older;
  };
  await hook.render();
  await act(() => hook.current.moveHistory('before'));
  assert.deepEqual(calls, ['/conversations/chat?view=chat&window=task&taskId=task&before=11']);
  assert.equal(options.pendingOlderBridgeRef.current, null);
  assert.equal(options.scrollFollow.current, false);
  const prior = options.taskOlder;
  // The older range holds the fetched page and the eviction. The live range stays separate.
  assert.deepEqual(prior?.messages, [...older.messages, detail.messages[0]]);
  assert.deepEqual(options.detailRef.current?.messages.map(m => m.id), ['last', 'next']);
  options.api = async route => {
    calls.push(route);
    options.taskHistoryEpochRef.current++;
    return {...older, oldestCursor: 9};
  };
  await hook.render();
  await act(() => hook.current.moveHistory('before'));
  assert.equal(calls.at(-1), '/conversations/chat?view=chat&window=task&taskId=task&before=10');
  assert.equal(options.taskOlder, prior);
  assert.equal(options.historyWindow.current.direction, 'task');
});

test('message jumps validate the target before clearing a filter and keep the live clock on cached navigation', async ctx => {
  const {options, calls} = scrollFixture(ctx);
  options.taskSelection = 'task';
  options.detail = options.detailRef.current = {...detail, taskFilterId: 'task'};
  options.historyWindow.current = {direction: 'task', taskId: 'task'};
  let attempts = 0;
  options.api = async route => {
    calls.push(route);
    attempts++;
    return {
      ...detail, messageWindow: 'around', windowAnchor: 23, serverNow: conversation.updatedAt,
      messages: attempts === 1 ? [] : [{id: 'target', position: 23}],
    };
  };
  const hook = await mountScroll(ctx, options);
  await act(() => hook.current.jumpToMessage('target'));
  const route = '/conversations/chat?view=chat&window=bounded&direction=around&anchorId=target';
  assert.deepEqual(calls, [
    route, route, ['tail', false], ['task', ''], ['focus', null], ['detail', 'around'], ['detailError', ''], ['dismiss', false],
  ]);
  assert.equal(options.detail?.clockSample, clockSample);
  assert.deepEqual(options.historyWindow.current, {direction: 'around', anchor: 23});
  assert.equal(options.scrollFollow.current, false);
  assert.equal(hook.current.readingRestore.current, 'chat:');
  assert.equal(options.taskHistoryEpochRef.current, 2);
});

test('a superseded retry cannot clear the filter or commit the stale message window', async ctx => {
  const {options, calls} = scrollFixture(ctx);
  options.taskSelection = 'task';
  options.historyWindow.current = {direction: 'task', taskId: 'task'};
  let attempts = 0;
  options.api = async () => {
    if (++attempts === 1) return detail;
    options.refreshVersion.current++;
    return {...detail, messages: [{id: 'target', position: 13}]};
  };
  const hook = await mountScroll(ctx, options);
  await act(() => hook.current.jumpToMessage('target'));
  assert.equal(attempts, 2);
  assert.equal(options.taskSelection, 'task');
  assert.equal(options.detail, detail);
  assert.deepEqual(options.historyWindow.current, {direction: 'task', taskId: 'task'});
  assert.deepEqual(calls, []);
  assert.equal(hook.current.loadingHistory, false);
});

test('local jumps reset user scroll input, position the target and focus without a second scroll', async ctx => {
  const {options, calls, box, row} = scrollFixture(ctx);
  const hook = await mountScroll(ctx, options);
  ctx.mock.timers.enable({apis: ['setTimeout']});
  box.scrollTop = 100;
  hook.current.scrollHandlers.onKeyDown({key: 'PageUp'} as React.KeyboardEvent<HTMLDivElement>);
  assert.ok(hook.current.scrollInputAt.current > 0);
  await hook.current.jumpToMessage('first');
  assert.deepEqual(calls, [['dismiss', false]]);
  assert.equal(hook.current.scrollInputAt.current, 0);
  assert.equal(options.scrollFollow.current, false);
  assert.deepEqual(box.scrollTo.mock.calls[0].arguments, [{top: 113, behavior: 'smooth'}]);
  assert.deepEqual(row.focus.mock.calls[0].arguments, [{preventScroll: true}]);
  assert.deepEqual(row.classList.add.mock.calls[0].arguments, ['history-jump', 'message-jump-highlight']);
  ctx.mock.timers.tick(2500);
  assert.equal(row.classList.remove.mock.callCount(), 2);
  hook.current.jump('task');
  assert.deepEqual(box.scrollTo.mock.calls[1].arguments, [{top: 113, behavior: 'instant'}]);
  assert.equal(row.focus.mock.callCount(), 1);
});

test('main stays within its line budget and preserves placement, runtime cycles and the UI import boundary', async () => {
  const source = readFileSync(new URL('../ui/main.tsx', import.meta.url), 'utf8');
  assert.ok(source.trimEnd().split('\n').length <= 3050);
  assert.match(source, /<MainEmptyStage\b/);
  assert.match(source, /<MainHistoryShellOverlay\b[^>]*\/>\s*<\/main>\s*<MainOverlays\b/);
  assert.match(source, /\buseMainScrollAndJump\(/);
  const report = await runCodeHealth({mode: 'full', strict: true});
  assert.deepEqual(report.newRuntimeCycles, []);
  assert.deepEqual(report.violations.filter(({rule}: {rule: string}) => rule === 'ui-to-src'), []);
});
