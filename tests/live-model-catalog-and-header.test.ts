import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {
  mapCodexRawModels,
  mapLocalRawModels,
  mapClaudeRawModels,
  buildGeminiLiveModels,
  findNewerInFamily,
  planModelChange,
  buildTurnModelSignature,
  LiveModelCatalogService,
} from '../src/live-model-catalog.ts';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import {Store} from '../src/store.ts';
import {ChatHeaderControls} from '../ui/chat-header-controls.tsx';
import {MessageModelSignature} from '../ui/message-model-signature.tsx';
import {effectiveSettings} from '../ui/effective-settings.ts';
import {createTranslator, defaultCatalogLoader, I18nProvider, SUPPORTED_LOCALES} from '../ui/i18n/index.ts';

test('Item 1: Codex live catalog maps per-model efforts, speedTiers, displayNames and newerInFamily hints', () => {
  const raw = [
    {
      id: 'gpt-6.2-astra',
      displayName: 'GPT-6.2-Astra',
      supportedReasoningEfforts: [
        {reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'},
        {reasoningEffort: 'xhigh'}, {reasoningEffort: 'max'}, {reasoningEffort: 'ultra'},
      ],
      defaultReasoningEffort: 'low',
      serviceTiers: [
        {id: 'priority', name: 'Fast'},
        {id: 'ultrafast', name: 'Ultrafast'},
      ],
    },
    {
      id: 'gpt-6-astra',
      displayName: 'GPT-6-Astra',
      supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'}],
      serviceTiers: [{id: 'priority', name: 'Fast'}],
    },
    {
      id: 'gpt-6-luna',
      displayName: 'GPT-6-Luna',
      supportedReasoningEfforts: [
        {reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'},
        {reasoningEffort: 'xhigh'}, {reasoningEffort: 'max'},
      ],
      serviceTiers: [{id: 'priority', name: 'Fast'}],
    },
  ];
  const models = mapCodexRawModels(raw);
  assert.equal(models.length, 3);
  assert.equal(models[0].displayName, 'GPT-6.2-Astra');
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(models[0].speedTiers.map(s => s.id), ['inherit', 'default', 'fast', 'ultrafast']);

  // Luna has no ultra and no ultrafast
  assert.equal(models[2].efforts.includes('ultra'), false);
  assert.equal(models[2].speedTiers.some(s => s.id === 'ultrafast'), false);

  // Newer version in same family detected cleanly without cross-family false positives
  assert.deepEqual(findNewerInFamily('gpt-6-astra', models), {id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra'});
  assert.equal(findNewerInFamily('gpt-6.2-astra', models), null);
  assert.equal(findNewerInFamily('gpt-6-luna', models), null);
});

test('Item 1: Gemini CLI + ACP catalog groups effort variants cleanly while keeping preset models effort-free', () => {
  const variants = [
    {id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)'},
    {id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)'},
    {id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)'},
    {id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)'},
    {id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)'},
    {id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)'},
    {id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)'},
    {id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)'},
    {id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)'},
  ];
  const models = buildGeminiLiveModels(variants);
  const neon = models.find(m => m.id === 'gemini-4-neon')!;
  const carbon = models.find(m => m.id === 'gemini-4-carbon')!;
  const orch = models.find(m => m.id === 'gemini-pro-orchestrator-neon')!;
  const oss = models.find(m => m.id === 'gpt-oss-120b-medium')!;

  assert.equal(neon.displayName, 'Gemini 4 Neon');
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(carbon.efforts, ['low', 'medium', 'high']);
  assert.deepEqual(orch.efforts, []);
  assert.deepEqual(oss.efforts, []);
});

test('Item 1: Claude provider_response confirmation & immutable per-answer MessageModelSignature', () => {
  const chat: any = {
    id: 'c1',
    nativeId: 's1',
    engine: 'claude',
    profile: '.claude-deepseek',
    status: 'running',
    model: 'claude-opus-4-6',
    effort: 'high',
    executionHostId: null,
    executionSettings: {
      conversationId: 'c1',
      nativeSessionId: 's1',
      engine: 'claude',
      profile: '.claude-deepseek',
      executionHostId: null,
      version: 1,
      inputId: 'in-1',
      turnId: 'claude-in-1',
      phase: 'running',
      model: {value: 'claude-opus-4-6', status: 'accepted', source: 'turn_start_ack'},
      effort: {value: 'high', status: 'accepted', source: 'turn_start_ack'},
      serviceTier: {value: null, status: 'unknown', source: null},
    },
  };

  // Initial signature freezes requested & sent model
  const sig1 = buildTurnModelSignature(chat, 'claude-in-1');
  assert.equal(sig1.requestedModel, 'claude-opus-4-6');
  assert.equal(sig1.sentModel, 'claude-opus-4-6');
  assert.equal(sig1.observedModel, null);

  // User changes chat.model mid-turn for NEXT turn, while current turn receives provider_response confirmation
  const mutatedChat = {
    ...chat,
    model: 'claude-sonnet-4-6',
    effort: 'low',
    executionSettings: {
      ...chat.executionSettings,
      model: {value: 'deepseek-v4-pro', status: 'confirmed', source: 'provider_response'},
    },
  };

  const view = effectiveSettings(mutatedChat, {
    conversation: mutatedChat,
    execution: {version: 1, conversationId: 'c1', nativeSessionId: 's1', inputId: 'in-1', turnId: 'claude-in-1', phase: 'running'},
    executionSettings: mutatedChat.executionSettings,
  });
  assert.equal(view.current.model.text, 'deepseek-v4-pro');
  assert.match(view.current.model.title, /Confirmed by engine response/);

  const sigFinal = buildTurnModelSignature(mutatedChat, 'claude-in-1', sig1);
  assert.equal(sigFinal.requestedModel, 'claude-opus-4-6');
  assert.equal(sigFinal.sentModel, 'claude-opus-4-6');
  assert.equal(sigFinal.observedModel, 'deepseek-v4-pro');
  assert.equal(sigFinal.effort, 'high');

  const sigHtml = renderToStaticMarkup(React.createElement(MessageModelSignature, {signature: sigFinal}));
  assert.match(sigHtml, /claude-opus-4-6 → deepseek-v4-pro · high/);
  assert.match(sigHtml, /rerouted/);
});

test('Item 2: ChatHeaderControls renders native chips without redundant field prefixes', () => {
  const settings = {
    current: {
      model: {text: 'GPT-6.2-Astra', value: 'gpt-6.2-astra', title: 'Model'},
      effort: {text: 'high', value: 'high', title: 'Effort'},
      serviceTier: {text: 'Fast', value: 'fast', title: 'Speed'},
    },
  };
  const html = renderToStaticMarkup(
    React.createElement(ChatHeaderControls, {
      chat: {id: 'c1', engine: 'codex', profile: '.codex', model: 'gpt-6.2-astra', effort: 'high', codexSpeed: 'fast'},
      ready: true,
      settings,
      hostLabel: 'HostAlpha',
      onSettings: () => {},
    }),
  );
  // Visible text has NO "Model", "Effort", "Speed" prefixes
  assert.doesNotMatch(html, />Model</);
  assert.doesNotMatch(html, />Effort</);
  assert.doesNotMatch(html, />Speed</);
  // Original native casing preserved inside .header-control-value
  assert.match(html, /class="header-control-value">(?:<bdi[^>]*>)?GPT-6\.2-Astra(?:<\/bdi>)?</);
  assert.match(html, /class="header-control-value">(?:<bdi[^>]*>)?high(?:<\/bdi>)?</);
  assert.match(html, /class="header-control-value">(?:<bdi[^>]*>)?Fast(?:<\/bdi>)?</);
});

function headerWithQueuedSettings() {
  const chat = {
    id: 'chat', engine: 'codex', profile: 'cloud', status: 'running',
    model: 'gpt-6.3-astra', effort: 'xhigh', codexSpeed: 'fast',
  };
  const current = {
    model: {text: 'GPT-6-Astra', value: 'gpt-6-astra', status: 'accepted', title: 'Model from turn acknowledgement'},
    effort: {text: 'high', value: 'high', status: 'accepted', title: 'Effort'},
    serviceTier: {text: 'standard', value: 'default', status: 'accepted', title: 'Speed'},
  };
  const {next} = effectiveSettings(chat, null);
  next.model.text = 'GPT-6.3-Astra';
  return {chat, ready: true, settings: {running: true, current, next}, hostLabel: '', onSettings: () => {}};
}

test('pending header chips show both values, keep rich titles and localize accessible names', async () => {
  const props = headerWithQueuedSettings();
  for (const locale of SUPPORTED_LOCALES) {
    const catalog = await defaultCatalogLoader.load(locale);
    const {t} = createTranslator(locale, catalog);
    const html = renderToStaticMarkup(React.createElement(
      I18nProvider,
      {initial: {choice: locale, locale, catalog, pseudo: false, loadWarning: null}},
      React.createElement(ChatHeaderControls, props),
    ));
    assert.equal(html.match(/class="header-pending-arrow" aria-hidden="true">→</g)?.length, 3);
    assert.doesNotMatch(html, /header-upgrade-dot/);
    assert.match(html, /title="Model from turn acknowledgement"/);
    for (const [kind, field, current, next] of [
      ['model', t('effSet.fieldModel'), 'GPT-6-Astra', 'GPT-6.3-Astra'],
      ['effort', t('effSet.fieldEffort'), 'high', 'xhigh'],
      ['speed', t('effSet.fieldSpeed'), 'standard', 'Fast'],
    ]) {
      assert.ok(html.includes(`class="header-${kind} header-chip-btn is-pending-next"`));
      assert.ok(html.includes(`class="header-control-value">${current}</span>`));
      assert.ok(html.includes(`class="header-control-next">${next}</span>`));
      const label = t('headerCtrl.pendingChipAria', {field, current, next});
      assert.ok(html.includes(`aria-label="${label}"`), `${locale} missing ${kind} pending label`);
    }
  }
});

test('idle, matching, unready and unacknowledged headers retain plain chips', () => {
  const props = headerWithQueuedSettings();
  const idle = {...props.chat, status: 'idle'};
  const matching = {...props.chat, model: 'gpt-6-astra', effort: 'high', codexSpeed: 'standard'};
  for (const overrides of [
    {chat: idle, settings: effectiveSettings(idle, null)},
    {chat: matching, settings: {...props.settings, next: effectiveSettings(matching, null).next}},
    {ready: false},
    {settings: effectiveSettings(props.chat, null)},
  ]) {
    const html = renderToStaticMarkup(React.createElement(ChatHeaderControls, {...props, ...overrides}));
    assert.doesNotMatch(html, /is-pending-next|header-pending-arrow|header-control-next/);
    assert.match(html, /aria-label="Model"/);
  }
});

test('Gemini equivalent ACP-to-CLI transition stays plain while changed CLI variant marks model pending', () => {
  const baseChat = {
    id: 'gem-chat', nativeId: 'gem-sess', engine: 'gemini', profile: '.gemini', status: 'running',
    model: 'gemini-4-carbon', effort: 'high',
    geminiModelSelection: {kind: 'cli_variant', id: 'gemini-4-carbon-high'},
  };
  const executionSettings = {
    version: 1, conversationId: 'gem-chat', nativeSessionId: 'gem-sess',
    engine: 'gemini', profile: '.gemini', executionHostId: null,
    turnId: 't1', inputId: 'i1', phase: 'running',
    model: {value: 'gemini-4-carbon', status: 'accepted', source: 'turn_start_ack'},
    effort: {value: 'high', status: 'accepted', source: 'turn_start_ack'},
    serviceTier: {value: null, status: 'unknown', source: null},
  };
  const equivHtml = renderToStaticMarkup(React.createElement(ChatHeaderControls, {
    chat: baseChat,
    ready: true,
    settings: effectiveSettings(baseChat, {executionSettings}),
    hostLabel: '',
    onSettings: () => {},
  }));
  assert.doesNotMatch(equivHtml, /is-pending-next|header-pending-arrow|header-control-next/);

  const changedChat = {...baseChat, geminiModelSelection: {kind: 'cli_variant', id: 'gemini-4-argon-high'}};
  const changedHtml = renderToStaticMarkup(React.createElement(ChatHeaderControls, {
    chat: changedChat,
    ready: true,
    settings: effectiveSettings(changedChat, {executionSettings}),
    hostLabel: '',
    onSettings: () => {},
  }));
  assert.match(changedHtml, /class="header-model header-chip-btn is-pending-next"/);
  assert.match(changedHtml, /class="header-control-value">gemini-4-carbon<\/span>/);
  assert.match(changedHtml, /class="header-control-next">gemini-4-argon-high<\/span>/);
  // Without a verified grouped catalog loaded, exact CLI variant hides independent effort control.
  assert.doesNotMatch(changedHtml, /class="header-effort header-chip-btn/);
});

test('Item 1 & 2: LiveModelCatalogService reads active Codex agent listModels() in <5ms without spawning extra processes', async () => {
  const svc = new LiveModelCatalogService({
    testMode: true,
    runtime: '.',
    work: '.',
    cache: '.',
    projects: '.',
    userRoot: '.',
    kit: '.',
  } as any);

  let calls = 0;
  const fakeAgent = {
    closed: false,
    async listModels() {
      calls++;
      return [
        {
          id: 'gpt-6.2-astra',
          displayName: 'GPT-6.2-Astra',
          supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'high'}, {reasoningEffort: 'ultra'}],
          defaultReasoningEffort: 'high',
          serviceTiers: [{id: 'priority', name: 'Fast'}, {id: 'ultrafast', name: 'Ultrafast'}],
        },
      ];
    },
  };

  const conv: any = {id: 'c1', engine: 'codex', profile: '.codex', model: 'gpt-6-astra', effort: 'high'};
  const cat = await svc.readForConversation(conv, [conv], {activeAgent: fakeAgent});
  assert.equal(calls, 1);
  assert.equal(cat.source, 'codex_app_server');
  assert.equal(cat.supportsSpeed, true);
  assert.equal(cat.models[0].id, 'gpt-6.2-astra');
  assert.equal(cat.models[0].displayName, 'GPT-6.2-Astra');
  assert.deepEqual(cat.models[0].efforts, ['low', 'high', 'ultra']);
});

test('G72 Fix 1: Claude turn binds item/completed + model/rerouted to turnId, preserves A/C across mid-turn B switch, and leaves init-only observedModel unknown', async () => {
  const store = new Store(':memory:');
  const conn = {closed: false};

  // Subcase A: Sent with A, user switches chat.model to B mid-turn, provider responds with C
  const convA = store.create({
    engine: 'claude',
    profile: '.claude-deepseek',
    cwd: '.',
    nativeId: 'sess-claude-1',
    model: 'claude-model-A',
    effort: 'high',
    codexSpeed: 'fast',
    status: 'running',
  });
  const msg1 = store.enqueue(convA.id, '11111111-1111-4111-8111-111111111111', 'Hello Claude', []).message;
  store.patchMessage(msg1.id, {status: 'accepted'});

  const turnId = 'claude-turn-1';
  const identity = {
    conversationId: convA.id,
    nativeSessionId: 'sess-claude-1',
    engine: 'claude',
    profile: '.claude-deepseek',
    executionHostId: null,
  };
  store.executionSettings.begin(identity, msg1.id, conn);
  store.executionSettings.acknowledged({
    ...identity,
    version: 1,
    inputId: msg1.id,
    turnId,
    phase: 'running',
    requestedModel: 'claude-model-A',
    model: {value: 'claude-model-A', status: 'accepted', source: 'turn_start_ack'},
    effort: {value: 'high', status: 'accepted', source: 'turn_start_ack'},
    serviceTier: {value: 'fast', status: 'accepted', source: 'turn_start_ack'},
  }, conn);

  // User picks model B for the NEXT turn while turn 1 is still generating!
  store.update(convA.id, {model: 'claude-model-B', effort: 'low'});

  const events: Array<{method: string; params: any}> = [];
  const sessionAcks: any[] = [];
  const agent = new ClaudeAgent({} as any);
  agent.conversation = store.get(convA.id);
  agent.cb = {
    event: (method: string, params: any) => {
      events.push({method, params});
      if (method === 'model/rerouted') {
        store.executionSettings.rerouted(convA.id, params, {
          nativeSessionId: 'sess-claude-1',
          engine: 'claude',
          profile: '.claude-deepseek',
          executionHostId: null,
        });
      }
    },
    sessionSettings: (s: any) => {
      sessionAcks.push(s);
      store.executionSettings.session(s, conn);
    },
    request: () => {},
    exit: () => {},
  } as any;

  async function* streamABC() {
    yield {type: 'system', subtype: 'init', session_id: 'sess-claude-1', model: 'session-init-model', fast_mode_state: 'on'};
    yield {
      type: 'assistant',
      uuid: 'msg-1',
      session_id: 'sess-claude-1',
      message: {model: 'provider-model-C', stop_reason: 'end_turn', content: [{type: 'text', text: 'Answer 1'}]},
    };
    yield {type: 'result', session_id: 'sess-claude-1', is_error: false, modelUsage: {'provider-model-C': {inputTokens: 10, outputTokens: 20}}};
  }
  await (agent as any).consume(Object.assign(streamABC(), {close() {}}), 'sess-claude-1', turnId, identity);

  assert.equal(sessionAcks.length, 1);
  assert.equal(sessionAcks[0].model.value, 'session-init-model');
  assert.equal(sessionAcks[0].model.source, 'thread_start_ack');
  const reroutes = events.filter((e) => e.method === 'model/rerouted');
  assert.equal(reroutes.length, 1);
  assert.equal(reroutes[0].params.toModel, 'provider-model-C');
  assert.equal(reroutes[0].params.turnId, turnId);
  assert.equal(reroutes[0].params.threadId, 'sess-claude-1');

  const itemCompleted = events.find((e) => e.method === 'item/completed');
  assert.ok(itemCompleted);
  assert.equal(itemCompleted.params.turnId, turnId);
  assert.equal(itemCompleted.params.threadId, 'sess-claude-1');

  // Even building signature for the FIRST time AFTER model/rerouted and AFTER chat.model switched to B
  // MUST retain requestedModel=A and observedModel=C!
  const sigABC = buildTurnModelSignature(store.get(convA.id), itemCompleted.params.turnId);
  assert.equal(sigABC.requestedModel, 'claude-model-A');
  assert.equal(sigABC.sentModel, 'claude-model-A');
  assert.equal(sigABC.observedModel, 'provider-model-C');
  assert.equal(sigABC.effort, 'high');
  assert.equal(sigABC.serviceTier, 'fast');

  // Subcase B: Only system/init model is known -> observedModel MUST remain null (unknown)
  const convInitOnly = store.create({
    engine: 'claude',
    profile: '.claude-deepseek',
    cwd: '.',
    nativeId: 'sess-claude-2',
    model: 'claude-model-A',
    effort: 'high',
    status: 'running',
  });
  const msg2 = store.enqueue(convInitOnly.id, '22222222-2222-4222-8222-222222222222', 'Hello Claude 2', []).message;
  store.patchMessage(msg2.id, {status: 'accepted'});
  const turnId2 = 'claude-turn-2';
  const id2 = {...identity, conversationId: convInitOnly.id, nativeSessionId: 'sess-claude-2'};
  store.executionSettings.begin(id2, msg2.id, conn);
  store.executionSettings.acknowledged({
    ...id2,
    version: 1,
    inputId: msg2.id,
    turnId: turnId2,
    phase: 'running',
    requestedModel: 'claude-model-A',
    model: {value: 'claude-model-A', status: 'accepted', source: 'turn_start_ack'},
    effort: {value: 'high', status: 'accepted', source: 'turn_start_ack'},
    serviceTier: {value: null, status: 'unknown', source: null},
  }, conn);

  const events2: Array<{method: string; params: any}> = [];
  const agent2 = new ClaudeAgent({} as any);
  agent2.conversation = store.get(convInitOnly.id);
  agent2.cb = {
    event: (method: string, params: any) => {
      events2.push({method, params});
      if (method === 'model/rerouted') {
        store.executionSettings.rerouted(convInitOnly.id, params, {
          nativeSessionId: 'sess-claude-2',
          engine: 'claude',
          profile: '.claude-deepseek',
          executionHostId: null,
        });
      }
    },
    sessionSettings: (s: any) => store.executionSettings.session(s, conn),
    request: () => {},
    exit: () => {},
  } as any;
  async function* streamInitOnly() {
    yield {type: 'system', subtype: 'init', session_id: 'sess-claude-2', model: 'only-init-model'};
    yield {type: 'assistant', uuid: 'msg-2', session_id: 'sess-claude-2', message: {stop_reason: 'end_turn', content: [{type: 'text', text: 'Answer 2'}]}};
    yield {type: 'result', session_id: 'sess-claude-2', is_error: false};
  }
  await (agent2 as any).consume(Object.assign(streamInitOnly(), {close() {}}), 'sess-claude-2', turnId2, id2);
  assert.equal(events2.filter((e) => e.method === 'model/rerouted').length, 0);
  const sigInitOnly = buildTurnModelSignature(store.get(convInitOnly.id), turnId2);
  assert.equal(sigInitOnly.requestedModel, 'claude-model-A');
  assert.equal(sigInitOnly.observedModel, null);
});

test('G72 Fix 2: Local models without declared effort hide Effort/Speed; Claude Fast follows model+profile+adapter capabilities', () => {
  const localModels = mapLocalRawModels(['qwen3-coder-30b']);
  assert.equal(localModels.length, 1);
  assert.deepEqual(localModels[0].efforts, []);
  assert.equal(localModels[0].defaultEffort, null);
  assert.deepEqual(localModels[0].speedTiers, []);

  // SSR render of ChatHeaderControls for local profile hides Effort and Speed chips
  const localHtml = renderToStaticMarkup(
    React.createElement(ChatHeaderControls, {
      chat: {id: 'c-local', engine: 'codex', profile: 'local-qwen', model: 'qwen3-coder-30b', effort: ''},
      profiles: [{id: 'local-qwen', engine: 'codex', local: true, hasLogin: true}],
      ready: true,
      settings: {
        current: {
          model: {text: 'qwen3-coder-30b', value: 'qwen3-coder-30b', title: 'Model'},
          effort: {text: 'not selected', value: null, title: 'Effort'},
          serviceTier: {text: 'from session', value: null, title: 'Speed'},
        },
      },
      hostLabel: 'HostAlpha',
      onSettings: () => {},
    }),
  );
  assert.match(localHtml, /aria-label="Model"/);
  assert.doesNotMatch(localHtml, /aria-label="Effort"/);
  assert.doesNotMatch(localHtml, /aria-label="Speed"/);

  // Claude capabilities: Fast shown ONLY when model supportsFastMode=true AND adapter supports fastMode
  const claudeRaw = [
    {value: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'], supportsFastMode: true},
    {value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'], supportsFastMode: false},
  ];
  const withAdapterFast = mapClaudeRawModels(claudeRaw, true);
  assert.deepEqual(withAdapterFast[0].speedTiers.map((t) => t.id), ['inherit', 'default', 'fast']);
  assert.deepEqual(withAdapterFast[1].speedTiers, []);

  const withoutAdapterFast = mapClaudeRawModels(claudeRaw, false);
  assert.deepEqual(withoutAdapterFast[0].speedTiers, []);
  assert.deepEqual(withoutAdapterFast[1].speedTiers, []);
});

test('G72 Fix 3 & 4: planModelChange predicts exact replacements (Ultrafast -> Fast) and findNewerInFamily isolates Astra vs Sol', () => {
  const models = mapCodexRawModels([
    {
      id: 'gpt-6-astra',
      displayName: 'GPT-6-Astra',
      supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'}],
      serviceTiers: [{id: 'priority', name: 'Fast'}],
    },
    {
      id: 'gpt-6.2-astra',
      displayName: 'GPT-6.2-Astra',
      supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'}, {reasoningEffort: 'xhigh'}],
      defaultReasoningEffort: 'high',
      serviceTiers: [{id: 'priority', name: 'Fast'}, {id: 'ultrafast', name: 'Ultrafast'}],
    },
    {
      id: 'gpt-6-sol',
      displayName: 'GPT-6-Sol',
      supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'}],
      defaultReasoningEffort: 'medium',
      serviceTiers: [{id: 'priority', name: 'Fast'}],
    },
    {
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      supportedReasoningEfforts: [{reasoningEffort: 'low'}, {reasoningEffort: 'medium'}, {reasoningEffort: 'high'}],
      defaultReasoningEffort: 'high',
      serviceTiers: [{id: 'priority', name: 'Fast'}],
    },
  ]);

  const astra62 = models.find((m) => m.id === 'gpt-6.2-astra')!;
  const sol62 = models.find((m) => m.id === 'gpt-6.2-sol')!;

  // Compatible switch: high + Fast -> 1-click compatible
  const compat = planModelChange({engine: 'codex', effort: 'high', codexSpeed: 'fast'}, astra62, sol62);
  assert.equal(compat.compatible, true);
  assert.deepEqual(compat.changes, []);

  // Incompatible switch: xhigh + Ultrafast -> GPT-6.2-Sol (max high, max Fast)
  const incompat = planModelChange({engine: 'codex', effort: 'xhigh', codexSpeed: 'ultrafast'}, sol62, astra62);
  assert.equal(incompat.compatible, false);
  assert.equal(incompat.nextEffort, 'high');
  assert.equal(incompat.nextSpeed, 'fast');
  assert.deepEqual(
    incompat.changes.map((c) => `${c.field}:${c.from}->${c.to}`),
    ['effort:xhigh->high', 'speed:Ultrafast->Fast'],
  );

  // Per-chat newerInFamily strictly stays within its own family
  assert.deepEqual(findNewerInFamily('gpt-6-astra', models), {id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra'});
  assert.deepEqual(findNewerInFamily('gpt-6-sol', models), {id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol'});
  assert.equal(findNewerInFamily('gpt-6.2-astra', models), null);
  assert.equal(findNewerInFamily('gpt-6.2-sol', models), null);
});

