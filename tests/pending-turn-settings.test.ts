import test from 'node:test';
import assert from 'node:assert/strict';
import {buildGeminiLiveModels} from '../src/live-model-catalog.ts';
import {planModelChange} from '../src/model-catalog-helpers.ts';
import {effectiveSettings} from '../ui/effective-settings.ts';
import {
  buildNextEffortPayload,
  resolveCatalogModel,
  resolveHeaderEffortState,
  resolvePendingHeaderChanges,
} from '../ui/pending-turn-settings.ts';

const noChanges = {model: null, effort: null, serviceTier: null};
const chat = {
  id: 'chat', nativeId: 'session', engine: 'codex', profile: 'cloud', status: 'running',
  model: 'gpt-6.3-astra', effort: 'xhigh', codexSpeed: 'fast',
};
const liveModels = [
  {id: 'gpt-6-astra', displayName: 'GPT-6-Astra', efforts: ['medium', 'high']},
  {id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', efforts: ['high', 'xhigh']},
];
const speedOptions = [
  {id: 'inherit', wireId: 'inherit', displayName: 'Inherit'},
  {id: 'default', wireId: 'default', displayName: 'Standard'},
  {id: 'fast', wireId: 'priority', displayName: 'Fast'},
];
const accepted = (value: string) => ({value: value as string | null, status: 'accepted', source: 'turn_start_ack' as string | null});
const unknownSetting = {value: null as string | null, status: 'unknown', source: null as string | null};
const execution = {
  version: 1, conversationId: chat.id, nativeSessionId: chat.nativeId, engine: chat.engine,
  profile: chat.profile, executionHostId: null, turnId: 'turn', inputId: 'input', phase: 'running',
  model: accepted('gpt-6-astra'), effort: accepted('high'), serviceTier: accepted('default'),
};

function inputs(next = chat, executionSettings = execution) {
  return {
    chat: next,
    settings: effectiveSettings(next, {executionSettings}),
    liveModels, effortOptions: liveModels[1].efforts, effortSupported: true,
    speedOptions, speedSupported: true, ready: true,
  };
}

test('only a ready running header with acknowledged, nonempty settings shows changes', () => {
  const active = inputs();
  assert.deepEqual(resolvePendingHeaderChanges(inputs({...chat, status: 'idle'})), noChanges);
  assert.deepEqual(resolvePendingHeaderChanges({...active, ready: false}), noChanges);
  assert.deepEqual(resolvePendingHeaderChanges({...active, settings: null}), noChanges);
  assert.deepEqual(resolvePendingHeaderChanges({...active, settings: {...active.settings, running: false}}), noChanges);
  for (const status of ['unknown', 'conflict']) {
    const invalid = {...accepted('stale'), status};
    const view = inputs(chat, {...execution, model: invalid, effort: invalid, serviceTier: invalid});
    assert.deepEqual(resolvePendingHeaderChanges(view), noChanges);
    // A stale nonempty value must never override an untrusted status.
    for (const field of Object.values(view.settings.current)) field.value = 'stale';
    assert.deepEqual(resolvePendingHeaderChanges(view), noChanges);
  }
  for (const field of Object.values(active.settings.current)) field.value = '  ';
  assert.deepEqual(resolvePendingHeaderChanges(active), noChanges);
});

test('Codex uses catalog names, preserves the running ID for Revert and isolates field conflicts', () => {
  const active = inputs(chat, {
    ...execution,
    model: {value: 'gpt-6-astra', status: 'confirmed', source: 'provider_response'},
    effort: {...execution.effort, status: 'conflict'},
  });
  const pending = resolvePendingHeaderChanges(active);
  assert.deepEqual(pending.model, {
    currentValue: 'gpt-6-astra', currentLabel: 'GPT-6-Astra',
    nextValue: 'gpt-6.3-astra', nextLabel: 'GPT-6.3-Astra',
    canRevert: true, revertPayload: {model: 'gpt-6-astra'},
  });
  assert.equal(pending.effort, null);
  assert.ok(pending.serviceTier);
  assert.equal(resolvePendingHeaderChanges(inputs({...chat, model: ''})).model, null);
});

test('model IDs, aliases and provider-resolved IDs are compared case-insensitively', () => {
  const aliases = [
    {id: 'latest', displayName: 'Latest', resolvedModel: 'GPT-6-Astra'},
    {id: 'stable', displayName: 'Stable', resolvedModel: 'gpt-6-astra'},
  ];
  for (const current of ['gpt-6-astra', 'STABLE', ' Latest ']) {
    const view = inputs({...chat, model: 'latest'}, {...execution, model: accepted(current)});
    assert.equal(resolvePendingHeaderChanges({...view, liveModels: aliases}).model, null);
  }
  const pending = resolvePendingHeaderChanges({...inputs(), liveModels: aliases});
  assert.equal(pending.model?.currentLabel, 'Latest');
  assert.equal(pending.model?.nextLabel, chat.model);
});

test('Gemini handles ACP/CLI variants symmetrically and disables unsafe Revert without verified catalog effort', () => {
  const neon = {id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high', 'xhigh']};
  const carbon = {id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', efforts: ['medium', 'high']};
  const argon = {id: 'gemini-4-argon', displayName: 'Gemini 4 Argon', efforts: ['high']};
  const next = {...chat, engine: 'gemini', model: neon.id, effort: 'xhigh'};
  const running = {
    ...execution, engine: 'gemini', model: accepted('gemini-4-neon-xhigh'),
    effort: unknownSetting,
  };
  const models = [neon, carbon, argon];

  // Equivalent CLI running -> ACP next produces no false pending change.
  assert.equal(resolvePendingHeaderChanges({...inputs(next, running), liveModels: models}).model, null);

  // Equivalent ACP running -> CLI next produces no false pending change (P1-02).
  const acpRunning = {...execution, engine: 'gemini', model: accepted('gemini-4-carbon'), effort: accepted('high')};
  const cliSame = {...next, model: 'gemini-4-carbon', effort: 'high', geminiModelSelection: {kind: 'cli_variant', id: 'gemini-4-carbon-high'}};
  assert.equal(resolvePendingHeaderChanges({...inputs(cliSame, acpRunning), liveModels: models}).model, null);

  // Changed queued CLI variant shows catalog display name and resolves to its grouped catalog row (P1-02).
  const cliChanged = {...next, model: 'gemini-4-carbon', effort: 'high', geminiModelSelection: {kind: 'cli_variant', id: 'gemini-4-argon-high'}};
  const cliChangedPending = resolvePendingHeaderChanges({...inputs(cliChanged, acpRunning), liveModels: models}).model;
  assert.equal(cliChangedPending?.currentLabel, carbon.displayName);
  assert.equal(cliChangedPending?.nextLabel, argon.displayName);
  assert.equal(cliChangedPending?.canRevert, true);
  assert.deepEqual(cliChangedPending?.revertPayload, {model: carbon.id, effort: 'high'});
  assert.equal(resolveCatalogModel('gemini', models, 'gemini-4-argon-high')?.id, argon.id);

  // ACP running -> same base CLI variant with different effort shows distinct labels and reverts safely.
  const cliDiffEffort = {...next, model: 'gemini-4-carbon', effort: 'high', geminiModelSelection: {kind: 'cli_variant', id: 'gemini-4-carbon-medium'}};
  const cliDiffPending = resolvePendingHeaderChanges({...inputs(cliDiffEffort, acpRunning), liveModels: models}).model;
  assert.equal(cliDiffPending?.currentLabel, carbon.displayName);
  assert.equal(cliDiffPending?.nextLabel, 'gemini-4-carbon-medium');
  assert.equal(cliDiffPending?.canRevert, true);
  assert.deepEqual(cliDiffPending?.revertPayload, {model: carbon.id, effort: 'high'});

  // Running CLI variant -> different ACP model reverts only when catalog confirms base model + effort (P1-01).
  const changed = inputs({...next, model: carbon.id, effort: 'high'}, running);
  const pending = resolvePendingHeaderChanges({...changed, liveModels: models}).model;
  assert.equal(pending?.nextLabel, carbon.displayName);
  assert.equal(pending?.canRevert, true);
  assert.deepEqual(pending?.revertPayload, {model: neon.id, effort: 'xhigh'});

  // Empty/loading catalog or unsupported effort MUST disable Revert instead of submitting raw CLI variant ID (P1-01).
  const emptyCatalog = resolvePendingHeaderChanges({...changed, liveModels: []}).model;
  assert.equal(emptyCatalog?.canRevert, false);
  assert.deepEqual(emptyCatalog?.revertPayload, {});
  const unsupported = resolvePendingHeaderChanges({...changed, liveModels: [{...neon, efforts: ['high']}, carbon]}).model;
  assert.equal(unsupported?.canRevert, false);
  assert.deepEqual(unsupported?.revertPayload, {});

  // Running CLI variant -> same ACP base with different effort flags model chip when effort was not separately acknowledged.
  assert.ok(resolvePendingHeaderChanges({...inputs({...next, effort: 'high'}, running), liveModels: models}).model);

  // If effort is separately acknowledged, an effort-only change stays on the effort chip.
  const separateEffort = inputs({...next, effort: 'high'}, {...running, effort: accepted('xhigh')});
  const sepPending = resolvePendingHeaderChanges({...separateEffort, liveModels: models});
  assert.equal(sepPending.model, null);
  assert.equal(sepPending.effort?.currentValue, 'xhigh');
  assert.equal(sepPending.effort?.nextValue, 'high');

  const variant = {...next, geminiModelSelection: {kind: 'cli_variant', id: running.model.value}};
  assert.equal(resolvePendingHeaderChanges({...inputs(variant, running), liveModels: models}).effort, null);

  // R2 P1-01: Standalone suffixed CLI variant from real buildGeminiLiveModels must NOT enable raw Revert
  // and must NOT produce a false pending change against the equivalent ACP selection.
  const standaloneCatalog = buildGeminiLiveModels([
    {id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)'},
    {id: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)'},
    {id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)'},
  ]);
  assert.ok(standaloneCatalog.some(m => m.id === 'gemini-4-neon-xhigh' && m.efforts.length === 0));
  const standalonePending = resolvePendingHeaderChanges({...changed, liveModels: standaloneCatalog}).model;
  assert.equal(standalonePending?.canRevert, false);
  assert.deepEqual(standalonePending?.revertPayload, {});
  assert.equal(resolvePendingHeaderChanges({...inputs(next, running), liveModels: standaloneCatalog}).model, null);

  // R2 P1-02: Grouped queued Gemini CLI variant derives selected effort from the variant and sends base model + effort.
  const groupedCatalog = buildGeminiLiveModels([
    {id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)'},
    {id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)'},
    {id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)'},
    {id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)'},
  ]);
  const queuedNeonVariant = {
    ...next,
    model: 'gemini-4-carbon',
    effort: 'high',
    geminiModelSelection: {kind: 'cli_variant', id: 'gemini-4-neon-xhigh'},
  };
  const neonEntry = resolveCatalogModel('gemini', groupedCatalog, 'gemini-4-neon-xhigh') || null;
  const groupedEffort = resolveHeaderEffortState(queuedNeonVariant, groupedCatalog, neonEntry, false, false);
  assert.deepEqual(groupedEffort.options, ['high', 'xhigh']);
  assert.equal(groupedEffort.selectedEffort, 'xhigh');
  assert.equal(groupedEffort.targetModelId, 'gemini-4-neon');
  assert.deepEqual(buildNextEffortPayload('high', groupedEffort.targetModelId), {model: 'gemini-4-neon', effort: 'high'});
  // Standalone ungrouped CLI variant or active catalog refresh disables independent effort writes.
  const standaloneEffort = resolveHeaderEffortState(queuedNeonVariant, standaloneCatalog, null, false, false);
  assert.deepEqual(standaloneEffort, {options: [], selectedEffort: '', targetModelId: null});
  const refreshingEffort = resolveHeaderEffortState(queuedNeonVariant, groupedCatalog, neonEntry, false, true);
  assert.deepEqual(refreshingEffort, {options: [], selectedEffort: '', targetModelId: null});

  // R2 P1-03: Refreshing an already-populated Gemini catalog disables Revert until refresh completes.
  const refreshingGemini = resolvePendingHeaderChanges({
    ...changed,
    liveModels: groupedCatalog,
    catalogLoading: true,
  }).model;
  assert.equal(refreshingGemini?.canRevert, false);
  assert.deepEqual(refreshingGemini?.revertPayload, {});
});

test('Claude alias-only catalog reverts via selectable alias ID so planModelChange runs compatibility checks (P1-03)', () => {
  const sonnet = {
    id: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5',
    efforts: ['low', 'medium', 'high'], defaultEffort: 'high', speedTiers: [],
  };
  const opus = {
    id: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-5',
    efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high',
    speedTiers: [
      {id: 'inherit', wireId: 'inherit', displayName: 'Inherit'},
      {id: 'default', wireId: 'default', displayName: 'Standard'},
      {id: 'fast', wireId: 'priority', displayName: 'Fast'},
    ],
  };
  const claudeChat = {
    ...chat, engine: 'claude', model: 'opus', effort: 'max', codexSpeed: 'fast',
  };
  const claudeExec = {
    ...execution, engine: 'claude',
    model: {value: 'claude-sonnet-5-5', status: 'confirmed', source: 'provider_response'},
    effort: accepted('high'),
    serviceTier: unknownSetting,
  };
  const claudeModels = [sonnet, opus];

  // While catalog is empty/loading or refreshing an already-populated catalog on Claude, Revert is disabled.
  const loadingPending = resolvePendingHeaderChanges({...inputs(claudeChat, claudeExec), liveModels: []}).model;
  assert.equal(loadingPending?.canRevert, false);
  assert.deepEqual(loadingPending?.revertPayload, {});
  const refreshingClaude = resolvePendingHeaderChanges({
    ...inputs(claudeChat, claudeExec),
    liveModels: claudeModels,
    catalogLoading: true,
  }).model;
  assert.equal(refreshingClaude?.canRevert, false);
  assert.deepEqual(refreshingClaude?.revertPayload, {});

  // Once alias-only catalog is loaded, Revert targets 'sonnet' while preserving 'claude-sonnet-5-5' evidence.
  const pending = resolvePendingHeaderChanges({...inputs(claudeChat, claudeExec), liveModels: claudeModels}).model;
  assert.equal(pending?.currentValue, 'claude-sonnet-5-5');
  assert.equal(pending?.currentLabel, 'Sonnet');
  assert.equal(pending?.nextValue, 'opus');
  assert.equal(pending?.nextLabel, 'Opus');
  assert.equal(pending?.canRevert, true);
  assert.deepEqual(pending?.revertPayload, {model: 'sonnet'});

  // Verifying planModelChange against the Revert payload catches both effort and speed incompatibilities.
  const targetEntry = claudeModels.find(m => m.id === pending?.revertPayload.model) || null;
  const plan = planModelChange(
    {engine: 'claude', effort: claudeChat.effort, codexSpeed: claudeChat.codexSpeed},
    targetEntry,
    opus,
  );
  assert.equal(plan.compatible, false);
  assert.equal(plan.nextEffort, 'high');
  assert.equal(plan.nextSpeed, 'inherit');
  assert.deepEqual(plan.changes.map(c => c.field), ['effort', 'speed']);
});

test('effort changes are reversible only when the selected model accepts the running effort', () => {
  const active = inputs();
  const effort = resolvePendingHeaderChanges(active).effort;
  assert.deepEqual(effort, {
    currentValue: 'high', currentLabel: 'high', nextValue: 'xhigh', nextLabel: 'xhigh',
    canRevert: true, revertPayload: {effort: 'high'},
  });
  assert.equal(resolvePendingHeaderChanges({...active, effortOptions: ['xhigh']}).effort?.canRevert, false);
  const mixedCase = inputs(chat, {...execution, effort: accepted('HIGH')});
  assert.deepEqual(resolvePendingHeaderChanges(mixedCase).effort?.revertPayload, {effort: 'high'});
  assert.equal(resolvePendingHeaderChanges(mixedCase).effort?.canRevert, true);
  assert.equal(resolvePendingHeaderChanges({...active, effortSupported: false}).effort, null);
  assert.equal(resolvePendingHeaderChanges(inputs({...chat, effort: ' HIGH '})).effort, null);
});

test('speed compares wire and display aliases, reverting with the matching option ID', () => {
  function speed(current: string, codexSpeed: string) {
    return resolvePendingHeaderChanges(inputs({...chat, codexSpeed}, {...execution, serviceTier: accepted(current)})).serviceTier;
  }
  for (const current of ['default', 'standard']) {
    for (const next of ['fast', 'priority']) {
      assert.deepEqual(speed(current, next), {
        currentValue: current, currentLabel: 'Standard', nextValue: next, nextLabel: 'Fast',
        canRevert: true, revertPayload: {codexSpeed: 'default'},
      });
    }
  }
  assert.equal(speed('fast', 'priority'), null);
  assert.equal(speed(' DEFAULT ', 'standard'), null);
  assert.equal(speed('priority', 'inherit'), null);
  assert.deepEqual(speed('priority', 'default')?.revertPayload, {codexSpeed: 'fast'});
  const wireMatch = resolvePendingHeaderChanges({
    ...inputs(), speedOptions: [{id: 'normal', wireId: 'standard', displayName: 'Normal'}],
  });
  assert.equal(wireMatch.serviceTier?.currentLabel, 'Normal');
  assert.deepEqual(wireMatch.serviceTier?.revertPayload, {codexSpeed: 'normal'});
  assert.equal(speed('ultrafast', 'fast')?.canRevert, false);
  assert.deepEqual(speed('ultrafast', 'fast')?.revertPayload, {});
  assert.equal(resolvePendingHeaderChanges({...inputs(), speedSupported: false}).serviceTier, null);
});

test('inherit can show a pending speed when the session actually confirms it', () => {
  const view = inputs({...chat, codexSpeed: 'inherit'});
  const settings = effectiveSettings(view.chat, {
    executionSettings: execution,
    sessionSettings: {
      ...execution, revision: '2025-01-01T00:00:00.000Z',
      serviceTier: {status: 'confirmed', source: 'thread_resume_ack', value: 'priority'},
    },
  });
  assert.equal(resolvePendingHeaderChanges({...view, settings}).serviceTier?.nextLabel, 'Fast');
});
