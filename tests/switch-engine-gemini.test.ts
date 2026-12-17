import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {entities, bindingToken} from '../src/catalog.ts';
import {
  executeSwitchEngine,
  resolveGeminiSwitchModelAndEffort,
} from '../src/switch-engine.ts';
import {buildGeminiLiveModels} from '../src/live-model-catalog.ts';
import {buildModelPickerOptions} from '../ui/model-picker-options.ts';
import {submitEngineSwitch} from '../ui/switch-engine-state.ts';
import type {Config} from '../src/config.ts';
import type {Conversation, Profile} from '../src/types.ts';

function sampleGeminiCatalog() {
  const variants = [
    {id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)'},
    {id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)'},
    {id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)'},
    {id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)'},
    {id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)'},
    {id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)'},
    {id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)'},
    {id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)'},
    {id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)'},
  ];
  return {
    source: 'gemini_cli_and_acp' as const,
    models: buildGeminiLiveModels(variants),
  };
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-g147-switch-gemini-'));
  const projects = path.join(root, 'projects');
  const projectDir = path.join(projects, 'DemoProject');
  const entitiesDir = path.join(projectDir, 'Entities');
  const userRoot = path.join(root, 'users');
  const projectId = randomUUID();
  const entityId = randomUUID();
  fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(entitiesDir, {recursive: true});
  fs.mkdirSync(path.join(userRoot, '.codex-work'), {recursive: true});
  fs.mkdirSync(path.join(userRoot, '.gemini'), {recursive: true});
  fs.writeFileSync(path.join(userRoot, '.codex-work', 'auth.json'), '{}', 'utf8');
  fs.writeFileSync(
    path.join(projectDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId, name: 'DemoProject', description: 'G147 test', revision: 1}),
    'utf8',
  );
  const charterPath = path.join(entitiesDir, 'Worker-Dev.md');
  const originalCharter = [
    '---',
    `entity_id: ${entityId}`,
    'entity: Worker-Dev',
    'title: Worker-Dev',
    'project: DemoProject',
    `workdir: ${projectDir}`,
    'engine: codex',
    'codex_home_profile: .codex-work',
    'codex_model: gpt-6-astra',
    'codex_session_id: codex-sid-worker',
    '---',
    '',
    '# Worker-Dev charter',
    '',
  ].join('\n');
  fs.writeFileSync(charterPath, originalCharter, 'utf8');

  const cfg: Config = {
    runtime: path.join(root, 'state'),
    work: path.join(root, 'work'),
    cache: path.join(root, 'cache'),
    projects,
    kit: path.join(root, 'kit'),
    userRoot,
    node: process.execPath,
    codex: 'codex',
    claude: 'claude',
    gemini: 'agy',
    geminiProfiles: [
      {
        id: '.gemini',
        path: path.join(userRoot, '.gemini'),
        appDataDir: 'antigravity-cli',
        model: 'gemini-4-carbon',
        effort: 'low',
      },
    ],
    powershell: 'pwsh',
    python: 'python',
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: root,
    testMode: true,
  };
  const store = new Store(path.join(root, 'workspace.sqlite'));
  const profiles: Profile[] = [
    {
      id: '.codex-work',
      engine: 'codex',
      path: path.join(userRoot, '.codex-work'),
      hasLogin: true,
      model: 'gpt-6-astra',
      effort: 'high',
    },
    {
      id: '.gemini',
      engine: 'gemini',
      path: path.join(userRoot, '.gemini'),
      hasLogin: true,
      model: 'gemini-4-carbon',
      effort: 'low',
      geminiAppDataDir: 'antigravity-cli',
    },
  ];
  return {root, cfg, store, profiles, projectId, entityId, projectDir, charterPath, originalCharter};
}

test('G147-1: resolveGeminiSwitchModelAndEffort normalizes CLI effort variants, preserves effort-free models, and rejects unknown models', () => {
  const catalog = sampleGeminiCatalog();

  // 1. Exact base model + explicit effort
  assert.deepEqual(
    resolveGeminiSwitchModelAndEffort({
      rawModel: 'gemini-4-neon',
      rawEffort: 'xhigh',
      profileEffort: 'low',
      targetProfile: '.gemini',
      catalog,
    }),
    {model: 'gemini-4-neon', effort: 'xhigh'},
  );

  // 2. Effort-suffixed CLI variant (e.g. legacy UI or manual input) splits into base ACP model + suffix effort,
  // even when profileEffort/rawEffort defaulted to 'low'!
  assert.deepEqual(
    resolveGeminiSwitchModelAndEffort({
      rawModel: 'gemini-4-neon-xhigh',
      rawEffort: 'low',
      profileEffort: 'low',
      targetProfile: '.gemini',
      catalog,
    }),
    {model: 'gemini-4-neon', effort: 'xhigh', requestedModel: 'gemini-4-neon-xhigh'},
  );

  // 3. Effort-free models (orchestrator & single-preset gpt-oss-120b-medium) keep their exact ID and clear effort
  assert.deepEqual(
    resolveGeminiSwitchModelAndEffort({
      rawModel: 'gemini-pro-orchestrator-neon',
      rawEffort: 'low',
      profileEffort: 'low',
      targetProfile: '.gemini',
      catalog,
    }),
    {model: 'gemini-pro-orchestrator-neon', effort: ''},
  );
  assert.deepEqual(
    resolveGeminiSwitchModelAndEffort({
      rawModel: 'gpt-oss-120b-medium',
      rawEffort: 'low',
      profileEffort: 'low',
      targetProfile: '.gemini',
      catalog,
    }),
    {model: 'gpt-oss-120b-medium', effort: ''},
  );

  // 4. Unsupported effort for a valid base model or unsupported suffixed variant -> 400
  assert.throws(
    () =>
      resolveGeminiSwitchModelAndEffort({
        rawModel: 'gemini-4-carbon',
        rawEffort: 'xhigh',
        profileEffort: 'low',
        targetProfile: '.gemini',
        catalog,
      }),
    (err: any) => err.status === 400,
  );
  assert.throws(
    () =>
      resolveGeminiSwitchModelAndEffort({
        rawModel: 'gemini-4-carbon-xhigh',
        rawEffort: 'low',
        profileEffort: 'low',
        targetProfile: '.gemini',
        catalog,
      }),
    (err: any) => err.status === 400,
  );

  // 5. Unknown model against live catalog -> 400
  assert.throws(
    () =>
      resolveGeminiSwitchModelAndEffort({
        rawModel: 'gemini-99-nonexistent',
        rawEffort: 'low',
        profileEffort: 'low',
        targetProfile: '.gemini',
        catalog,
      }),
    (err: any) => err.status === 400,
  );

  // 6. Fallback without live catalog still splits gemini-N-...-xhigh safely without touching gpt-oss-120b-medium
  assert.deepEqual(
    resolveGeminiSwitchModelAndEffort({
      rawModel: 'gemini-4-neon-xhigh',
      rawEffort: 'low',
      profileEffort: 'low',
      targetProfile: '.gemini',
      catalog: null,
    }),
    {model: 'gemini-4-neon', effort: 'xhigh', requestedModel: 'gemini-4-neon-xhigh'},
  );
  assert.deepEqual(
    resolveGeminiSwitchModelAndEffort({
      rawModel: 'gpt-oss-120b-medium',
      rawEffort: '',
      profileEffort: 'low',
      targetProfile: '.gemini',
      catalog: null,
    }),
    {model: 'gpt-oss-120b-medium', effort: ''},
  );
});

test('G147-2: executeSwitchEngine to Gemini normalizes CLI variant, updates DB/charter/canonicalBinding cleanly, clears stale profileBinding, and rejects unknown models before mutating state', async () => {
  const f = makeFixture();
  const catalog = sampleGeminiCatalog();
  const fakeSession = async (conv: Conversation) =>
    ({schemaVersion: 1, controlRevision: 'rev-1', identity: {conversationId: conv.id}}) as any;

  try {
    const c = f.store.create({
      project: f.projectId,
      entity: 'Worker-Dev',
      entityId: f.entityId,
      title: 'Worker-Dev',
      cwd: f.projectDir,
      engine: 'codex',
      profile: '.codex-work',
      model: 'gpt-6-astra',
      nativeId: 'codex-sid-worker',
      profileBinding: {id: '.gemini-old', path: path.join(f.root, 'stale'), appDataDir: 'stale'},
      status: 'idle',
    });

    // 1. Unknown Gemini model MUST fail with 400 BEFORE closing agent or mutating DB/charter!
    let closedCalled = false;
    await assert.rejects(
      executeSwitchEngine({
        store: f.store,
        chatId: c.id,
        request: {
          targetEngine: 'gemini',
          targetProfile: '.gemini',
          targetModel: 'gemini-does-not-exist',
          targetEffort: 'low',
        },
        isBusy: () => false,
        entitySpec: () => entities(f.cfg)[0],
        allProfiles: () => f.profiles,
        readCurrentSession: fakeSession,
        closeIdleAgent: async () => {
          closedCalled = true;
        },
        refreshCatalog: () => {},
        readTargetModelCatalog: async () => catalog,
      }),
      (err: any) => err.status === 400,
    );
    assert.equal(closedCalled, false, '400 validation failure must not close idle agent');
    assert.equal(f.store.get(c.id).engine, 'codex');
    assert.equal(fs.readFileSync(f.charterPath, 'utf8'), f.originalCharter);

    // 2. Switching Codex -> Gemini with legacy/manual CLI variant `gemini-4-neon-xhigh` normalizes to `gemini-4-neon` + `xhigh`!
    const result = await executeSwitchEngine({
      store: f.store,
      chatId: c.id,
      request: {
        targetEngine: 'gemini',
        targetProfile: '.gemini',
        targetModel: 'gemini-4-neon-xhigh',
        targetEffort: 'low',
        preserveSessionMode: 'fresh',
      },
      isBusy: () => false,
      entitySpec: () => entities(f.cfg)[0],
      allProfiles: () => f.profiles,
      readCurrentSession: fakeSession,
      closeIdleAgent: async () => {},
      refreshCatalog: () => {},
      readTargetModelCatalog: async () => catalog,
    });

    assert.equal(result.conversation.engine, 'gemini');
    assert.equal(result.conversation.profile, '.gemini');
    assert.equal(result.conversation.model, 'gemini-4-neon');
    assert.equal(result.conversation.effort, 'xhigh');
    assert.equal(result.conversation.geminiModelSelection, null);
    assert.equal(result.conversation.profileBinding, undefined, 'Stale profileBinding must be cleared on switch');
    assert.equal(result.switched.to.model, 'gemini-4-neon');
    assert.equal(result.switched.to.effort, 'xhigh');
    assert.equal(result.switched.to.requestedModel, 'gemini-4-neon-xhigh');

    // Charter frontmatter AND canonicalBinding MUST both record normalized `gemini-4-neon`!
    const updatedSpec = entities(f.cfg)[0];
    assert.equal(updatedSpec.engines.gemini.model, 'gemini-4-neon');
    assert.equal(updatedSpec.engines.gemini.profile, '.gemini');
    assert.equal(updatedSpec.engines.gemini.sessionId, '');
    assert.equal(result.conversation.canonicalBinding, bindingToken(updatedSpec, 'gemini'));

    // Client submitEngineSwitch helper accepts BOTH normalized CLI variant AND direct base model responses
    const confirmedNormalized = await submitEngineSwitch(
      c.id,
      {
        targetEngine: 'gemini',
        targetProfile: '.gemini',
        targetModel: 'gemini-4-neon-xhigh',
        targetEffort: 'low',
        preserveSessionMode: 'fresh',
      },
      async () => result,
      () => 'op-1',
    );
    assert.equal(confirmedNormalized.switched.to.model, 'gemini-4-neon');

    const directResult = await executeSwitchEngine({
      store: f.store,
      chatId: c.id,
      request: {
        targetEngine: 'gemini',
        targetProfile: '.gemini',
        targetModel: 'gemini-pro-orchestrator-neon',
        targetEffort: 'low',
        preserveSessionMode: 'fresh',
      },
      isBusy: () => false,
      entitySpec: () => entities(f.cfg)[0],
      allProfiles: () => f.profiles,
      readCurrentSession: fakeSession,
      closeIdleAgent: async () => {},
      refreshCatalog: () => {},
      readTargetModelCatalog: async () => catalog,
    });
    assert.equal(directResult.conversation.model, 'gemini-pro-orchestrator-neon');
    assert.equal(directResult.conversation.effort, '');
    assert.equal(directResult.switched.to.requestedModel, undefined);
    const confirmedDirect = await submitEngineSwitch(
      c.id,
      {
        targetEngine: 'gemini',
        targetProfile: '.gemini',
        targetModel: 'gemini-pro-orchestrator-neon',
        targetEffort: '',
        preserveSessionMode: 'fresh',
      },
      async () => directResult,
      () => 'op-2',
    );
    assert.equal(confirmedDirect.switched.to.model, 'gemini-pro-orchestrator-neon');
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('G147-3: SwitchEngineDialog uses unified grouped /model-catalog (not raw /gemini/catalog variants) and preserves efforts in model picker', () => {
  const dialogSrc = fs.readFileSync(new URL('../ui/switch-engine-dialog.tsx', import.meta.url), 'utf8');
  assert.equal(dialogSrc.includes('/gemini/catalog'), false, 'SwitchEngineDialog must not dump raw /gemini/catalog CLI variants into plain targetModel');
  assert.equal(dialogSrc.includes('/model-catalog?engine='), true, 'SwitchEngineDialog must load grouped models from /model-catalog');
  assert.equal(dialogSrc.includes("t('switchEngine.effortAria')"), true, 'SwitchEngineDialog must expose effort picker for models with supported efforts');

  const catalog = sampleGeminiCatalog();
  const options = buildModelPickerOptions({
    engine: 'gemini',
    local: false,
    liveModels: catalog.models,
    profileModel: 'gemini-4-carbon',
  });
  const neon = options.find((o) => o.id === 'gemini-4-neon');
  assert.ok(neon);
  assert.equal(neon.label, 'Gemini 4 Neon');
  assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(neon.defaultEffort, 'high');
  assert.equal(options.some((o) => o.id === 'gemini-4-neon-xhigh'), false);

  const orch = options.find((o) => o.id === 'gemini-pro-orchestrator-neon');
  assert.ok(orch);
  assert.equal(orch.label, 'Orchestrator (Neon)');
  assert.deepEqual(orch.efforts, []);
  assert.equal(
    options.some((o) => o.label.includes(`(${o.id})`)),
    false,
    'Unique model displayNames must not include technical IDs in parentheses',
  );
});
