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
  profileDiscoveryBadge,
  removeCustomProfileFromDraft,
  serializeDraftComparable,
  updateDraftProfile,
} from './worker-pool-settings-state.ts';

function makeSnapshot(overrides: Partial<WorkerPoolSettingsSnapshot> = {}): WorkerPoolSettingsSnapshot {
  return {
    workerPool: {
      enabled: true,
      maxConcurrentGlobal: 12,
      defaultTimeoutSeconds: 300,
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

test('F9 & F11: audit-only save preserves blocked profile custom metadata and configured tie-break profile order', () => {
  const snap = makeSnapshot();
  const draft = buildDraftFromSettings(snap.workerPool, snap.auditMaxConcurrentGlobal, snap.discoveredProfiles);

  // Configured profiles MUST appear in exact configured order (.codex-zeta before .codex-alpha)
  assert.deepEqual(
    draft.profiles.slice(0, 3).map((p) => p.id),
    ['.codex-zeta', '.codex-alpha', '.codex-blocked-custom'],
  );
  const blockedRow = draft.profiles.find((p) => p.id === '.codex-blocked-custom');
  assert.ok(blockedRow);
  assert.equal(blockedRow.mode, 'blocked');
  assert.equal(blockedRow.hasStoredEntry, true);

  // Change ONLY auditMaxConcurrentGlobal
  const edited = { ...draft, auditMaxConcurrentGlobal: '6' };
  const built = buildSavePayloadFromDraft(edited, snap.configSha256);
  assert.equal(built.ok, true);
  if (!built.ok) throw new Error('expected valid payload');

  // F11: profile insertion order preserved verbatim
  assert.deepEqual(Object.keys(built.payload.workerPool.profiles || {}), [
    '.codex-zeta',
    '.codex-alpha',
    '.codex-blocked-custom',
  ]);
  assert.deepEqual(built.payload.workerPool.disallowedProfiles, [
    '.codex-blocked-custom',
    '.codex-free-only',
  ]);

  // F9: blocked profile custom metadata preserved with enabled: false
  assert.deepEqual(built.payload.workerPool.profiles?.['.codex-blocked-custom'], {
    enabled: false,
    engine: 'codex',
    maxConcurrent: 2,
    weight: 15,
    model: 'custom-blocked-model',
    effort: 'low',
  });

  // Toggling an allowlisted profile to blocked also preserves its stored metadata until explicit removal
  const toggled = updateDraftProfile(edited, '.codex-zeta', { mode: 'blocked' });
  const toggledRow = toggled.profiles.find((p) => p.id === '.codex-zeta')!;
  assert.equal(toggledRow.hasStoredEntry, true);
  const builtToggled = buildSavePayloadFromDraft(toggled, snap.configSha256);
  assert.equal(builtToggled.ok, true);
  if (!builtToggled.ok) throw new Error('expected valid toggled payload');
  assert.equal(builtToggled.payload.workerPool.profiles?.['.codex-zeta']?.enabled, false);
  assert.equal(builtToggled.payload.workerPool.profiles?.['.codex-zeta']?.weight, 50);
  assert.ok(builtToggled.payload.workerPool.disallowedProfiles?.includes('.codex-zeta'));

  // Explicit removal removes a non-discovered blocked entry completely
  const removed = removeCustomProfileFromDraft(edited, '.codex-blocked-custom');
  const builtRemoved = buildSavePayloadFromDraft(removed, snap.configSha256);
  assert.equal(builtRemoved.ok, true);
  if (!builtRemoved.ok) throw new Error('expected valid removed payload');
  assert.equal(builtRemoved.payload.workerPool.profiles?.['.codex-blocked-custom'], undefined);
  assert.equal(builtRemoved.payload.workerPool.disallowedProfiles?.includes('.codex-blocked-custom'), false);

  // Adding a custom profile appends at the end without disturbing configured tie-break order
  const added = addCustomProfileToDraft(edited, '.codex-custom-new');
  assert.equal(added.ok, true);
  if (!added.ok) throw new Error('expected ok');
  assert.deepEqual(
    added.draft.profiles.slice(0, 3).map((p) => p.id),
    ['.codex-zeta', '.codex-alpha', '.codex-blocked-custom'],
  );
  assert.equal(added.draft.profiles.at(-1)?.id, '.codex-custom-new');
});

test('F7: dirty-draft guard, CAS draft-preserving refresh, overlapping request gate, and stale GET rejection', () => {
  const prompts: string[] = [];
  assert.equal(
    confirmDiscardIfDirty(false, (m) => { prompts.push(m); return false; }, 'Discard?'),
    true,
    'Clean draft never prompts',
  );
  assert.equal(prompts.length, 0);

  assert.equal(
    confirmDiscardIfDirty(true, (m) => { prompts.push(m); return false; }, 'Discard?'),
    false,
    'Cancelled confirmation preserves dirty draft',
  );
  assert.equal(prompts.length, 1);

  assert.equal(
    confirmDiscardIfDirty(true, (m) => { prompts.push(m); return true; }, 'Discard?'),
    true,
  );

  // Request gate blocks overlapping save during load, blocks load during save, and discards stale GETs
  const gate = createSettingsRequestGate();
  const load1 = gate.beginLoad();
  assert.notEqual(load1, null);
  assert.equal(gate.beginSave(), null, 'Save must not overlap an active load');

  const load2 = gate.beginLoad();
  assert.notEqual(load2, null);
  assert.equal(gate.isCurrent(load1!), false, 'Older delayed GET must be ignored after newer load');
  assert.equal(gate.endLoad(load1!), false);
  assert.equal(gate.isCurrent(load2!), true);
  assert.equal(gate.endLoad(load2!), true);

  const save1 = gate.beginSave();
  assert.notEqual(save1, null);
  assert.equal(gate.beginLoad(), null, 'Load must not overlap an active save');
  assert.equal(gate.endSave(save1!), true);

  // CAS recovery with preserveDraft=true updates snapshot SHA and baseline while keeping user edits
  const snapV1 = makeSnapshot({ configSha256: 'sha-v1', auditMaxConcurrentGlobal: 4 });
  const userDraft = {
    ...buildDraftFromSettings(snapV1.workerPool, snapV1.auditMaxConcurrentGlobal, snapV1.discoveredProfiles),
    maxConcurrentGlobal: '18',
    auditMaxConcurrentGlobal: '7',
  };
  const snapV2 = makeSnapshot({
    configSha256: 'sha-v2',
    auditMaxConcurrentGlobal: 5,
    discoveredProfiles: [
      ...snapV1.discoveredProfiles,
      {
        id: '.claude-new',
        engine: 'claude',
        hasLogin: true,
        authStatus: 'authenticated',
        canAttempt: true,
        local: true,
        label: null,
        model: 'claude-opus-5-5',
        effort: 'high',
      },
    ],
  });
  const recovered = applyFetchedSnapshot(userDraft, snapV2, true);
  assert.equal(recovered.snapshot.configSha256, 'sha-v2');
  assert.equal(recovered.draft.maxConcurrentGlobal, '18');
  assert.equal(recovered.draft.auditMaxConcurrentGlobal, '7');
  assert.ok(recovered.draft.profiles.some((p) => p.id === '.claude-new'));
  assert.notEqual(serializeDraftComparable(recovered.draft), recovered.baselineKey);
});

test('F12: profileDiscoveryBadge distinguishes Gemini unknown cached auth from logged-out profiles', () => {
  const snap = makeSnapshot();
  const byId = new Map(snap.discoveredProfiles.map((p) => [p.id, p]));
  assert.equal(profileDiscoveryBadge(byId.get('.codex-alpha')!), 'ready');
  assert.equal(profileDiscoveryBadge(byId.get('.gemini')!), 'auth_unknown');
  assert.equal(profileDiscoveryBadge(byId.get('.codex-zeta')!), 'no_login');
  assert.equal(profileDiscoveryBadge(null), 'not_found');
});
