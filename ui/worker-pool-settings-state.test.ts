import test from 'node:test';
import assert from 'node:assert/strict';
import type { WorkerPoolSettingsSnapshot } from '../src/worker-pool-settings.ts';
import {
  addCustomProfileToDraft,
  applyFetchedSnapshot,
  buildDraftFromSettings,
  buildSavePayloadFromDraft,
  confirmDiscardIfDirty,
  createSettingsRequestGate,
  hasProfileEngineMismatch,
  mergeDiscoveredIntoDraft,
  profileDiscoveryBadge,
  removeCustomProfileFromDraft,
  resolveMergeConflicts,
  serializeDraftComparable,
  threeWayMergeDraft,
  updateDraftProfile,
} from './worker-pool-settings-state.ts';

function makeSnapshot(overrides: Partial<WorkerPoolSettingsSnapshot> = {}): WorkerPoolSettingsSnapshot {
  return {
    workerPool: {
      enabled: true,
      useEphemeralScratch: true,
      maxConcurrentGlobal: 12,
      defaultTimeoutSeconds: 300,
      idleTimeoutSeconds: 180,
      toolIdleTimeoutSeconds: 420,
      spawnJitterMinMs: 1000,
      spawnJitterMaxMs: 3000,
      profiles: {
        '.codex-zeta': {
          enabled: true,
          engine: 'codex',
          maxConcurrent: 4,
          weight: 50,
          model: 'gpt-6.3-astra',
          effort: 'high',
        },
        '.codex-alpha': {
          enabled: true,
          engine: 'codex',
          maxConcurrent: 4,
          weight: 50,
          model: 'gpt-6.3-astra',
          effort: 'high',
        },
        '.codex-blocked-custom': {
          enabled: false,
          engine: 'codex',
          maxConcurrent: 2,
          weight: 15,
          model: 'custom-blocked-model',
          effort: 'low',
        },
      },
      disallowedProfiles: ['.codex-blocked-custom', '.codex-free-only'],
    },
    auditMaxConcurrentGlobal: 4,
    configSha256: 'sha-v1',
    configFileName: 'config.json',
    writable: true,
    writableReason: null,
    persistedToFile: true,
    diskDiffersFromLive: false,
    diskSettings: null,
    discoveredProfiles: [
      {
        id: '.codex-alpha',
        engine: 'codex',
        hasLogin: true,
        authStatus: 'authenticated',
        canAttempt: true,
        local: true,
        label: null,
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: '.codex-zeta',
        engine: 'codex',
        hasLogin: false,
        authStatus: 'unauthenticated',
        canAttempt: false,
        local: true,
        label: null,
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: '.gemini',
        engine: 'gemini',
        hasLogin: false,
        authStatus: 'unknown',
        canAttempt: true,
        local: true,
        label: null,
        model: 'gemini-4-neon',
        effort: 'high',
      },
    ],
    runtime: {
      activeGlobalCount: 0,
      queuedCount: 0,
      pendingFinalizationsCount: 0,
      activeByProfile: {},
      activeAudits: 0,
      auditMaxConcurrentGlobal: 4,
      shuttingDown: false,
    },
    ...overrides,
  };
}

test('idle timeout drafts use legacy defaults and save strict integers within inclusive limits', () => {
  const { workerPool, auditMaxConcurrentGlobal, discoveredProfiles } = makeSnapshot();
  const draft = buildDraftFromSettings(workerPool, auditMaxConcurrentGlobal, discoveredProfiles);
  assert.equal(draft.idleTimeoutSeconds, '180');
  assert.equal(draft.toolIdleTimeoutSeconds, '420');
  Reflect.deleteProperty(workerPool, 'idleTimeoutSeconds');
  Reflect.deleteProperty(workerPool, 'toolIdleTimeoutSeconds');
  const legacy = buildDraftFromSettings(workerPool, auditMaxConcurrentGlobal, discoveredProfiles);
  assert.equal(legacy.idleTimeoutSeconds, '240');
  assert.equal(legacy.toolIdleTimeoutSeconds, '480');

  for (const [field, min] of [['idleTimeoutSeconds', 30], ['toolIdleTimeoutSeconds', 60]] as const) {
    const changed = { ...draft, [field]: '300' };
    assert.notEqual(serializeDraftComparable(changed), serializeDraftComparable(draft));
    for (const invalid of ['', String(min - 1), '1801', '120.5', '1e2']) {
      assert.deepEqual(buildSavePayloadFromDraft({ ...draft, [field]: invalid }, 'rev'), {
        ok: false, kind: 'range', fieldKey: `workerPoolSettings.${field}`, min, max: 1800,
      });
    }
  }
  assert.deepEqual(buildSavePayloadFromDraft({ ...draft, toolIdleTimeoutSeconds: '179' }, 'rev'), {
    ok: false, kind: 'idleOrder',
  });
  for (const [idle, tool] of [[30, 60], [1800, 1800]]) {
    const built = buildSavePayloadFromDraft({
      ...draft, idleTimeoutSeconds: String(idle), toolIdleTimeoutSeconds: String(tool),
    }, 'rev');
    assert.ok(built.ok);
    assert.equal(built.payload.workerPool.idleTimeoutSeconds, idle);
    assert.equal(built.payload.workerPool.toolIdleTimeoutSeconds, tool);
  }
});

test('idle timeouts merge independently from disk and resolve competing edits on either limit', () => {
  const snap = makeSnapshot();
  const base = buildDraftFromSettings(snap.workerPool, snap.auditMaxConcurrentGlobal, snap.discoveredProfiles);
  const local = { ...base, idleTimeoutSeconds: '210' };
  const remote = makeSnapshot({
    diskDiffersFromLive: true,
    diskSettings: {
      workerPool: { ...snap.workerPool, toolIdleTimeoutSeconds: 540 },
      auditMaxConcurrentGlobal: snap.auditMaxConcurrentGlobal,
    },
  });
  const clean = threeWayMergeDraft(base, local, remote);
  assert.deepEqual(clean.conflicts, []);
  assert.equal(clean.mergedDraft.idleTimeoutSeconds, '210');
  assert.equal(clean.mergedDraft.toolIdleTimeoutSeconds, '540');

  remote.diskSettings!.workerPool.idleTimeoutSeconds = 300;
  const both = { ...local, toolIdleTimeoutSeconds: '600' };
  const { mergedDraft, conflicts } = threeWayMergeDraft(base, both, remote);
  assert.deepEqual(conflicts.map((c) => c.label), ['idleTimeoutSeconds', 'toolIdleTimeoutSeconds']);
  assert.deepEqual(resolveMergeConflicts(mergedDraft, conflicts, 'mine'), both);
  const server = resolveMergeConflicts(mergedDraft, conflicts, 'server');
  assert.equal(server.idleTimeoutSeconds, '300');
  assert.equal(server.toolIdleTimeoutSeconds, '540');
});

test('quota refreshes update discovery without making a draft dirty or adding usage to the save payload', () => {
  const snap = makeSnapshot();
  const base = buildDraftFromSettings(snap.workerPool, snap.auditMaxConcurrentGlobal, snap.discoveredProfiles);
  snap.discoveredProfiles[0].quota = {
    state: 'low', plan: 'pro', remainingPercent: 8, resetAt: null, fiveHourRemainingPercent: 12,
    fiveHourResetAt: null, effectiveMaxConcurrent: 2, configuredMaxConcurrent: 4,
    burnRatePerHour: 0.67, windowResetsSoon: false,
  };
  const { mergedDraft, conflicts } = threeWayMergeDraft(base, base, snap);
  assert.deepEqual(conflicts, []);
  assert.equal(mergedDraft.profiles.find((p) => p.id === '.codex-alpha')?.discovered?.quota?.remainingPercent, 8);
  assert.equal(serializeDraftComparable(mergedDraft), serializeDraftComparable(base));
  const built = buildSavePayloadFromDraft(mergedDraft, snap.configSha256);
  assert.ok(built.ok);
  assert.doesNotMatch(JSON.stringify(built.payload), /quota|burnRatePerHour/);
});

test('F9 & F11: audit-only save preserves blocked profile custom metadata and configured tie-break profile order', () => {
  const snap = makeSnapshot();
  const draft = buildDraftFromSettings(snap.workerPool, snap.auditMaxConcurrentGlobal, snap.discoveredProfiles);

  assert.deepEqual(
    draft.profiles.slice(0, 3).map((p) => p.id),
    ['.codex-zeta', '.codex-alpha', '.codex-blocked-custom'],
  );
  const blockedRow = draft.profiles.find((p) => p.id === '.codex-blocked-custom');
  assert.ok(blockedRow);
  assert.equal(blockedRow.mode, 'blocked');
  assert.equal(blockedRow.hasStoredEntry, true);

  const edited = { ...draft, auditMaxConcurrentGlobal: '6' };
  const built = buildSavePayloadFromDraft(edited, snap.configSha256);
  assert.equal(built.ok, true);
  if (!built.ok) throw new Error('expected valid payload');

  assert.equal(built.payload.workerPool.useEphemeralScratch, true);
  assert.deepEqual(Object.keys(built.payload.workerPool.profiles || {}), [
    '.codex-zeta',
    '.codex-alpha',
    '.codex-blocked-custom',
  ]);
  assert.deepEqual(built.payload.workerPool.disallowedProfiles, [
    '.codex-blocked-custom',
    '.codex-free-only',
  ]);
  assert.deepEqual(built.payload.workerPool.profiles?.['.codex-blocked-custom'], {
    enabled: false,
    engine: 'codex',
    maxConcurrent: 2,
    weight: 15,
    model: 'custom-blocked-model',
    effort: 'low',
  });

  const toggled = updateDraftProfile(edited, '.codex-zeta', { mode: 'blocked' });
  const toggledRow = toggled.profiles.find((p) => p.id === '.codex-zeta')!;
  assert.equal(toggledRow.hasStoredEntry, true);
  const builtToggled = buildSavePayloadFromDraft(toggled, snap.configSha256);
  assert.equal(builtToggled.ok, true);
  if (!builtToggled.ok) throw new Error('expected valid toggled payload');
  assert.equal(builtToggled.payload.workerPool.profiles?.['.codex-zeta']?.enabled, false);
  assert.equal(builtToggled.payload.workerPool.profiles?.['.codex-zeta']?.weight, 50);
  assert.ok(builtToggled.payload.workerPool.disallowedProfiles?.includes('.codex-zeta'));

  const removed = removeCustomProfileFromDraft(edited, '.codex-blocked-custom');
  const builtRemoved = buildSavePayloadFromDraft(removed, snap.configSha256);
  assert.equal(builtRemoved.ok, true);
  if (!builtRemoved.ok) throw new Error('expected valid removed payload');
  assert.equal(builtRemoved.payload.workerPool.profiles?.['.codex-blocked-custom'], undefined);
  assert.equal(builtRemoved.payload.workerPool.disallowedProfiles?.includes('.codex-blocked-custom'), false);

  const added = addCustomProfileToDraft(edited, '.codex-custom-new');
  assert.equal(added.ok, true);
  if (!added.ok) throw new Error('expected ok');
  assert.deepEqual(
    added.draft.profiles.slice(0, 3).map((p) => p.id),
    ['.codex-zeta', '.codex-alpha', '.codex-blocked-custom'],
  );
  assert.equal(added.draft.profiles.at(-1)?.id, '.codex-custom-new');
});

test('R2-01 & F7: two-tab three-way merge preserves local edits, adopts concurrent remote changes, and requires explicit resolution on same-field conflicts', () => {
  const prompts: string[] = [];
  assert.equal(
    confirmDiscardIfDirty(false, (m) => { prompts.push(m); return false; }, 'Discard?'),
    true,
  );
  assert.equal(prompts.length, 0);
  assert.equal(
    confirmDiscardIfDirty(true, (m) => { prompts.push(m); return false; }, 'Discard?'),
    false,
  );
  assert.equal(prompts.length, 1);

  const gate = createSettingsRequestGate();
  const load1 = gate.beginLoad();
  assert.notEqual(load1, null);
  assert.equal(gate.beginSave(), null);
  const load2 = gate.beginLoad();
  assert.equal(gate.isCurrent(load1!), false);
  assert.equal(gate.endLoad(load1!), false);
  assert.equal(gate.endLoad(load2!), true);
  const save1 = gate.beginSave();
  assert.equal(gate.beginLoad(), null);
  assert.equal(gate.endSave(save1!), true);

  // Two-tab scenario A (disjoint edits):
  // Base snapshot: enabled=true, auditMax=4, profiles=[.codex-zeta, .codex-alpha, .codex-blocked-custom]
  const snapBase = makeSnapshot({ configSha256: 'sha-v1', auditMaxConcurrentGlobal: 4 });
  const baseDraft = buildDraftFromSettings(
    snapBase.workerPool,
    snapBase.auditMaxConcurrentGlobal,
    snapBase.discoveredProfiles,
  );

  // Tab A changes ONLY auditMaxConcurrentGlobal 4 -> 6
  const tabADraft = { ...baseDraft, auditMaxConcurrentGlobal: '6' };

  // Tab B concurrently disables the pool, blocks .codex-alpha, and adds .claude-new!
  const snapTabB = makeSnapshot({
    configSha256: 'sha-v2-tab-b',
    auditMaxConcurrentGlobal: 4,
    workerPool: {
      ...snapBase.workerPool,
      enabled: false,
      useEphemeralScratch: false,
      profiles: {
        ...snapBase.workerPool.profiles,
        '.codex-alpha': {
          ...snapBase.workerPool.profiles['.codex-alpha'],
          enabled: false,
        },
        '.claude-new': {
          enabled: true,
          engine: 'claude',
          maxConcurrent: 2,
          weight: 40,
          model: 'claude-opus-5-5',
          effort: 'high',
        },
      },
      disallowedProfiles: ['.codex-blocked-custom', '.codex-free-only', '.codex-alpha'],
    },
  });

  const mergedA = applyFetchedSnapshot(baseDraft, tabADraft, snapTabB, true);
  assert.equal(mergedA.conflicts.length, 0, 'Disjoint edits must merge cleanly with 0 conflicts');
  assert.equal(mergedA.snapshot.configSha256, 'sha-v2-tab-b');
  assert.equal(mergedA.draft.auditMaxConcurrentGlobal, '6', 'Tab A local audit edit MUST be preserved');
  assert.equal(mergedA.draft.useEphemeralScratch, false);
  assert.equal(mergedA.draft.enabled, false, 'Tab B concurrent pool disable MUST be adopted, never silently undone');
  const mergedAlpha = mergedA.draft.profiles.find((p) => p.id === '.codex-alpha');
  assert.equal(mergedAlpha?.mode, 'blocked', 'Tab B concurrent blocklist change MUST be adopted');
  const mergedClaude = mergedA.draft.profiles.find((p) => p.id === '.claude-new');
  assert.equal(mergedClaude?.mode, 'allow', 'Tab B concurrent profile addition MUST be adopted');

  const payloadA = buildSavePayloadFromDraft(mergedA.draft, mergedA.snapshot.configSha256);
  assert.equal(payloadA.ok, true);
  if (!payloadA.ok) throw new Error('expected valid merged payload');
  assert.equal(payloadA.payload.auditMaxConcurrentGlobal, 6);
  assert.equal(payloadA.payload.workerPool.enabled, false);
  assert.ok(payloadA.payload.workerPool.disallowedProfiles?.includes('.codex-alpha'));
  assert.equal(payloadA.payload.workerPool.profiles?.['.claude-new']?.enabled, true);

  // Two-tab scenario B (same-field conflict):
  // Both Tab A (6) and Tab B (9) changed auditMaxConcurrentGlobal!
  const snapConflict = makeSnapshot({
    configSha256: 'sha-v3-conflict',
    auditMaxConcurrentGlobal: 9,
    workerPool: {
      ...snapBase.workerPool,
      maxConcurrentGlobal: 20,
    },
  });
  const mergedConflict = threeWayMergeDraft(baseDraft, tabADraft, snapConflict);
  assert.equal(mergedConflict.conflicts.length, 1);
  assert.equal(mergedConflict.conflicts[0].kind, 'global');
  assert.equal(mergedConflict.conflicts[0].label, 'auditMaxConcurrentGlobal');
  // Untouched remote field maxConcurrentGlobal=20 was still cleanly adopted!
  assert.equal(mergedConflict.mergedDraft.maxConcurrentGlobal, '20');
  assert.equal(mergedConflict.mergedDraft.auditMaxConcurrentGlobal, '6');

  const resolvedMine = resolveMergeConflicts(mergedConflict.mergedDraft, mergedConflict.conflicts, 'mine');
  assert.equal(resolvedMine.auditMaxConcurrentGlobal, '6');
  assert.equal(resolvedMine.maxConcurrentGlobal, '20');

  const resolvedServer = resolveMergeConflicts(mergedConflict.mergedDraft, mergedConflict.conflicts, 'server');
  assert.equal(resolvedServer.auditMaxConcurrentGlobal, '9');
  assert.equal(resolvedServer.maxConcurrentGlobal, '20');
});

test('R2-02: stored configured engine is never overwritten by host discovery for blocked or enabled mismatched entries', () => {
  const snap = makeSnapshot({
    workerPool: {
      enabled: true,
      useEphemeralScratch: true,
      maxConcurrentGlobal: 12,
      defaultTimeoutSeconds: 300,
      idleTimeoutSeconds: 240,
      toolIdleTimeoutSeconds: 480,
      spawnJitterMinMs: 1000,
      spawnJitterMaxMs: 3000,
      profiles: {
        '.codex-alpha': {
          enabled: true,
          engine: 'claude', // Intentionally mismatched vs host-discovered 'codex'
          maxConcurrent: 4,
          weight: 50,
          model: 'claude-opus-5-5',
          effort: 'high',
        },
        '.codex-zeta': {
          enabled: false,
          engine: 'claude', // Blocked + mismatched vs host-discovered 'codex'
          maxConcurrent: 2,
          weight: 10,
          model: 'claude-opus-5-5',
          effort: 'low',
        },
      },
      disallowedProfiles: ['.codex-zeta'],
    },
  });

  const draft = buildDraftFromSettings(snap.workerPool, snap.auditMaxConcurrentGlobal, snap.discoveredProfiles);
  const alphaRow = draft.profiles.find((p) => p.id === '.codex-alpha')!;
  const zetaRow = draft.profiles.find((p) => p.id === '.codex-zeta')!;

  assert.equal(alphaRow.engine, 'claude', 'Enabled mismatched entry must keep stored engine');
  assert.equal(hasProfileEngineMismatch(alphaRow), true);
  assert.equal(zetaRow.engine, 'claude', 'Blocked mismatched entry must keep stored engine');
  assert.equal(hasProfileEngineMismatch(zetaRow), true);

  // Discovery refresh must NOT overwrite either stored engine
  const refreshed = mergeDiscoveredIntoDraft(draft, snap.discoveredProfiles);
  assert.equal(refreshed.profiles.find((p) => p.id === '.codex-alpha')?.engine, 'claude');
  assert.equal(refreshed.profiles.find((p) => p.id === '.codex-zeta')?.engine, 'claude');

  // Audit-only save preserves both stored 'claude' engines verbatim
  const edited = { ...refreshed, auditMaxConcurrentGlobal: '7' };
  const built = buildSavePayloadFromDraft(edited, snap.configSha256);
  assert.equal(built.ok, true);
  if (!built.ok) throw new Error('expected valid payload');
  assert.equal(built.payload.workerPool.profiles?.['.codex-alpha']?.engine, 'claude');
  assert.equal(built.payload.workerPool.profiles?.['.codex-zeta']?.engine, 'claude');
  assert.equal(built.payload.workerPool.profiles?.['.codex-zeta']?.enabled, false);
});

test('F12: profileDiscoveryBadge distinguishes Gemini unknown cached auth from logged-out profiles', () => {
  const snap = makeSnapshot();
  const byId = new Map(snap.discoveredProfiles.map((p) => [p.id, p]));
  assert.equal(profileDiscoveryBadge(byId.get('.codex-alpha')!), 'ready');
  assert.equal(profileDiscoveryBadge(byId.get('.gemini')!), 'auth_unknown');
  assert.equal(profileDiscoveryBadge(byId.get('.codex-zeta')!), 'no_login');
  assert.equal(profileDiscoveryBadge(null), 'not_found');
});

test('three-way merge keeps host-only WSL changes out of editable fields and the save payload', () => {
  const initial = makeSnapshot();
  const base = buildDraftFromSettings(initial.workerPool, initial.auditMaxConcurrentGlobal, initial.discoveredProfiles);
  const remote = makeSnapshot({configSha256: 'host-update', workerPool: {
    ...initial.workerPool, allowedWorktreeLinkDirs: ['deps'], allowedWslDistros: ['dev'], wslCodexPath: '/opt/dev/codex',
  }});
  const merged = applyFetchedSnapshot(base, {...base, auditMaxConcurrentGlobal: '6'}, remote, true);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.draft.auditMaxConcurrentGlobal, '6');
  assert.deepEqual(merged.snapshot.workerPool.allowedWorktreeLinkDirs, ['deps']);
  assert.deepEqual(merged.snapshot.workerPool.allowedWslDistros, ['dev']);
  const result = buildSavePayloadFromDraft(merged.draft, merged.snapshot.configSha256);
  assert.ok(result.ok);
  assert.equal(result.payload.expectedConfigSha256, 'host-update');
  for (const key of ['allowedWorktreeLinkDirs', 'allowedWslDistros', 'wslCodexPath']) {
    assert.equal(Object.hasOwn(merged.draft, key), false);
    assert.equal(Object.hasOwn(result.payload.workerPool, key), false);
  }
});
