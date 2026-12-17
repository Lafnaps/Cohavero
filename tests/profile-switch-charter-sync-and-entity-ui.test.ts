import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {createAccountOps} from '../src/manager-account-ops.ts';
import {bindingToken, entities, profiles} from '../src/catalog.ts';
import {bindEntitySession} from '../src/entity-session.ts';
import {findEntitySpec} from '../src/lane-identity.ts';
import {selectCurrentConversation} from '../src/current-session.ts';
import {createTestManagerContext} from './manager-test-context.ts';

function setupTempAccountEnv(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-prof-sync-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));

  const userRoot = path.join(root, 'home');
  const projects = path.join(root, 'vault', 'Projects');
  const work = path.join(root, 'work');
  const projectDir = path.join(projects, 'DemoProject');
  const entitiesDir = path.join(projectDir, 'Entities');
  fs.mkdirSync(entitiesDir, {recursive: true});
  fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(work, {recursive: true});
  fs.writeFileSync(
    path.join(projectDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId: randomUUID(), name: 'DemoProject', description: '', revision: 1}, null, 2),
    'utf8',
  );

  for (const prof of ['.codex', '.codex-test2']) {
    const pdir = path.join(userRoot, prof);
    fs.mkdirSync(path.join(pdir, 'sessions', '2026', '12', '05'), {recursive: true});
    fs.writeFileSync(
      path.join(pdir, 'auth.json'),
      JSON.stringify({auth_mode: 'chatgpt', tokens: {access_token: 'dummy'}}),
      'utf8',
    );
  }

  fs.writeFileSync(
    path.join(projects, 'PROJECT-MAP.md'),
    '| [[Projects/DemoProject/DemoProject|DemoProject]] | 🟢 | Demo project |\n',
    'utf8',
  );

  const entityId = randomUUID();
  const sessionId = randomUUID();
  const charterPath = path.join(entitiesDir, 'DemoProject.md');
  fs.writeFileSync(
    charterPath,
    [
      '---',
      'entity: DemoProject',
      'project: DemoProject',
      'title: DemoProject',
      `workdir: ${projectDir}`,
      'default_engine: codex',
      `codex_session_id: ${sessionId}`,
      'codex_home_profile: .codex-test2',
      'codex_model: gpt-6-astra',
      `entity_id: ${entityId}`,
      'last_engine: codex',
      '---',
      '# DemoProject',
      '',
    ].join('\n'),
    'utf8',
  );

  const rolloutPath = path.join(
    userRoot,
    '.codex-test2',
    'sessions',
    '2026',
    '12',
    '05',
    `rollout-2026-12-05T10-00-00-${sessionId}.jsonl`,
  );
  fs.writeFileSync(
    rolloutPath,
    JSON.stringify({type: 'session_meta', payload: {id: sessionId}}) + '\n',
    'utf8',
  );

  const cfg: any = {
    userRoot,
    projects,
    work,
    data: root,
    runtime: root,
    testMode: false,
    codexProfiles: ['.codex', '.codex-test2'],
    claudeProfiles: [],
    geminiProfiles: [],
    models: [],
  };

  const store = new Store(':memory:');
  t.after(() => store.close());

  const initialSpecs = entities(cfg);
  const spec = initialSpecs.find((e) => e.entity === 'DemoProject')!;
  assert.ok(spec, 'temp DemoProject charter should load');

  const conv = store.create({
    title: 'DemoProject',
    project: spec.project,
    entity: spec.entity,
    entityId: spec.id,
    cwd: spec.cwd,
    engine: 'codex',
    profile: '.codex-test2',
    model: 'gpt-6-astra',
    effort: 'xhigh',
    pool: ['.codex', '.codex-test2'],
    nativeId: sessionId,
    nativePath: rolloutPath,
    canonicalBinding: bindingToken(spec, 'codex'),
    status: 'completed',
    executionBinding: {
      nativeSessionId: sessionId,
      engine: 'codex',
      profile: '.codex-test2',
      executionHostId: null,
      pendingInputId: null,
      previousTurnId: null,
    },
  } as any);

  const events: string[] = [];
  const ctx = createTestManagerContext({
    cfg,
    store,
    capacity: {audit: () => {}} as any,
    projectCatalog: {
      refresh: () => {
        events.push('catalog_refresh');
      },
    } as any,
    notify: () => {
      events.push('notify');
    },
    dispatch: {
      checkpointWorkspace: async (id: string) => {
        const cur = store.get(id);
        const curSpec = findEntitySpec(entities(cfg), cur);
        if (!curSpec || !cur.nativeId) return null;
        const bound = bindEntitySession(cfg, cur, curSpec, cur.nativeId);
        store.update(id, {canonicalBinding: bound.CanonicalBinding});
        events.push(`checkpoint:${cur.profile}`);
        return bound;
      },
    },
    sessions: {
      observeNativeSources: async () => {
        events.push('observe');
      },
    },
  });

  const ops = createAccountOps(ctx);
  return {cfg, store, conv, charterPath, sessionId, ops, events, ctx};
}

test('applyAccountSelection syncs charter profile, canonicalBinding, and catalog before notify so selectCurrentConversation stays bound', async (t) => {
  const {cfg, store, conv, charterPath, ops, events} = setupTempAccountEnv(t);
  const to = profiles(cfg).find((p) => p.id === '.codex')!;
  assert.ok(to);

  await ops.applyAccountSelection(conv, to, 'gpt-6-astra', {});

  const updated = store.get(conv.id);
  assert.equal(updated.profile, '.codex');
  const charterText = fs.readFileSync(charterPath, 'utf8');
  assert.match(charterText, /^codex_home_profile:\s*\.codex$/m);

  const freshSpec = entities(cfg).find((e) => e.entity === 'DemoProject')!;
  assert.equal(freshSpec.engines.codex.profile, '.codex');
  assert.equal(updated.canonicalBinding, bindingToken(freshSpec, 'codex'));

  const selected = selectCurrentConversation(freshSpec, null, store.conversations(), new Set());
  assert.equal(selected?.id, conv.id, 'lane must stay attached in currentSessions instead of dropping to dormant view');

  const refreshIdx = events.indexOf('catalog_refresh');
  const notifyIdx = events.indexOf('notify');
  assert.ok(refreshIdx >= 0 && notifyIdx > refreshIdx, 'catalog refresh must happen before SSE notify');
});

test('applyAccountSelection idempotent same-profile call resyncs lagged charter when current entity, and refuses historical chat', async (t) => {
  const {cfg, store, conv, charterPath, ops, events} = setupTempAccountEnv(t);
  const to = profiles(cfg).find((p) => p.id === '.codex')!;

  // Simulate pre-fix state: SQLite conversation already switched to .codex, but charter still has .codex-test2
  const lagged = store.update(conv.id, {
    profile: '.codex',
    executionBinding: {...conv.executionBinding!, profile: '.codex'},
  });
  const staleSpec = entities(cfg).find((e) => e.entity === 'DemoProject')!;
  assert.equal(selectCurrentConversation(staleSpec, null, store.conversations(), new Set()), undefined);

  await ops.applyAccountSelection(lagged, to, 'gpt-6-astra', {});

  const freshSpec = entities(cfg).find((e) => e.entity === 'DemoProject')!;
  assert.equal(freshSpec.engines.codex.profile, '.codex');
  assert.equal(store.get(conv.id).canonicalBinding, bindingToken(freshSpec, 'codex'));
  assert.equal(selectCurrentConversation(freshSpec, null, store.conversations(), new Set())?.id, conv.id);
  assert.ok(events.includes('catalog_refresh'));
  assert.ok(events.includes('notify'));

  // Historical conversation must be rejected before touching charter
  const histCtx = createTestManagerContext({
    cfg,
    store,
    dispatch: {
      assertCurrentEntity: () => {
        throw Object.assign(Error('historical'), {status: 409, code: 'HISTORICAL_CONVERSATION'});
      },
    },
  });
  const histOps = createAccountOps(histCtx);
  const beforeText = fs.readFileSync(charterPath, 'utf8');
  await assert.rejects(
    () => histOps.applyAccountSelection(store.get(conv.id), to, 'gpt-6-astra', {}),
    /historical/,
  );
  assert.equal(fs.readFileSync(charterPath, 'utf8'), beforeText);
});

test('switchProfile (pool failover) syncs charter profile, executionBinding.profile, and canonicalBinding', async (t) => {
  const {cfg, store, conv, charterPath, ops, events} = setupTempAccountEnv(t);

  await ops.switchProfile(conv.id, '.codex');

  const updated = store.get(conv.id);
  assert.equal(updated.profile, '.codex');
  assert.equal(updated.executionBinding?.profile, '.codex');
  assert.match(fs.readFileSync(charterPath, 'utf8'), /^codex_home_profile:\s*\.codex$/m);

  const freshSpec = entities(cfg).find((e) => e.entity === 'DemoProject')!;
  assert.equal(updated.canonicalBinding, bindingToken(freshSpec, 'codex'));
  assert.equal(selectCurrentConversation(freshSpec, null, store.conversations(), new Set())?.id, conv.id);
  assert.ok(events.includes('catalog_refresh'));
});

test('dormant entity view UI and CSS contracts: aligned folder icon, SVG chevron, no orphaned reading bar, unified menu, working Web Chat fallback', () => {
  const projectsSrc = fs.readFileSync(new URL('../ui/projects.tsx', import.meta.url), 'utf8');
  const harnessCss = fs.readFileSync(new URL('../ui/harness-project.css', import.meta.url), 'utf8');
  const themeCss = fs.readFileSync(new URL('../ui/theme.css', import.meta.url), 'utf8');

  // Folder button globally flex-aligned with gap (not only inside .chat-menu-content)
  assert.match(harnessCss, /\.harness-project-button\s*\{[^}]*display:\s*inline-flex[^}]*align-items:\s*center[^}]*gap:\s*6px/s);

  // Orphaned unstyled reading bar and raw unicode chevron removed from projects.tsx
  assert.doesNotMatch(projectsSrc, /className="chat-reading-tools"/);
  assert.doesNotMatch(projectsSrc, />\s*⌄<\/span>/);
  assert.match(projectsSrc, /className="session-status-chevron"/);

  // Unified three-dot actions menu with HarnessProjectButton and Web Chat fallback
  assert.match(projectsSrc, /className="entity-open-chat primary"/);
  assert.match(projectsSrc, /const liveChat =\s*boundLiveChat \|\|\s*laneChats/s);
  assert.match(projectsSrc, /className="chat-actions-menu"/);
  assert.match(projectsSrc, /className="chat-menu-pair"/);

  // Mobile media query does not hide .entity-open-chat
  assert.match(themeCss, /:not\(\.entity-info-button\):not\(\.entity-open-chat\)/);
  assert.match(themeCss, /\.session-toolbar \.chat-actions-menu > summary\s*\{/);
});
