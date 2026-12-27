import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {entities} from '../src/catalog.ts';
import {
  applyEntityDisplayNames,
  readEntityDisplayNames,
  setEntityDisplayName,
} from '../src/entity-display-name.ts';
import {
  executeSwitchEngine,
  inspectSwitchEngineOptions,
} from '../src/switch-engine.ts';
import type {Config} from '../src/config.ts';
import type {Conversation, Profile} from '../src/types.ts';

const codexId = '12345678-1000-4000-8000-000000000001';
const claudeId = '12345678-1000-4000-8000-000000000002';

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-s4-'));
  const projects = path.join(root, 'projects');
  const projectDir = path.join(projects, 'Demo');
  const entitiesDir = path.join(projectDir, 'Entities');
  const userRoot = path.join(root, 'users');
  const projectId = randomUUID();
  const entityId = randomUUID();
  fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(entitiesDir, {recursive: true});
  fs.mkdirSync(path.join(userRoot, '.codex-1'), {recursive: true});
  fs.mkdirSync(path.join(userRoot, '.claude-1'), {recursive: true});
  fs.writeFileSync(path.join(userRoot, '.codex-1', 'auth.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(userRoot, '.claude-1', '.credentials.json'), '{}', 'utf8');
  fs.writeFileSync(
    path.join(projectDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId, name: 'Demo', description: 'S4 test', revision: 1}),
    'utf8',
  );
  const charterPath = path.join(entitiesDir, 'Advisor.md');
  const originalCharter = [
    '---',
    `entity_id: ${entityId}`,
    'entity: Advisor',
    'title: Advisor Title',
    'project: Demo',
    `workdir: ${projectDir}`,
    'engine: codex',
    'codex_home_profile: .codex-1',
    'codex_model: gpt-5.4',
    `codex_session_id: ${codexId}`,
    '---',
    '',
    '# Advisor charter body',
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
    powershell: 'pwsh',
    python: 'python',
    managerPort: 47831,
    port: 47830,
    host: '127.0.0.1',
    assets: root,
    testMode: true,
  };
  const store = new Store(path.join(root, 'workspace.sqlite'));
  return {root, cfg, store, projectId, entityId, projectDir, charterPath, originalCharter};
}

test('S4: retired 1700-LOC entity-rename.ts is removed and replaced by SQLite entity_display_names', () => {
  assert.equal(fs.existsSync(new URL('../src/entity-rename.ts', import.meta.url)), false);

  const f = makeFixture();
  try {
    const c = f.store.create({
      project: f.projectId,
      entity: 'Advisor',
      entityId: f.entityId,
      title: 'Advisor Title',
      cwd: f.projectDir,
      engine: 'codex',
      profile: '.codex-1',
      model: 'gpt-5.4',
      nativeId: codexId,
      status: 'running', // Safe even while actively running!
    });

    const res = setEntityDisplayName(f.cfg, f.store, f.entityId, {displayName: 'Lead Advisor'});
    assert.equal(res.ok, true);
    assert.equal(res.displayName, 'Lead Advisor');
    assert.equal(res.effectiveTitle, 'Lead Advisor');
    assert.equal(res.charterTitle, 'Advisor Title');
    assert.equal(res.updatedConversations, 1);

    // Charter file in vault MUST NOT be touched!
    assert.equal(fs.readFileSync(f.charterPath, 'utf8'), f.originalCharter);

    // Active conversation title & catalog overlay immediately show the new display name.
    assert.equal(f.store.get(c.id).title, 'Lead Advisor');
    const names = readEntityDisplayNames(f.store.db);
    const projected = applyEntityDisplayNames(names, entities(f.cfg));
    assert.equal(projected[0].title, 'Lead Advisor');

    // Reset reverts cleanly to charter title.
    const resetRes = setEntityDisplayName(f.cfg, f.store, f.entityId, {reset: true});
    assert.equal(resetRes.displayName, null);
    assert.equal(resetRes.effectiveTitle, 'Advisor Title');
    assert.equal(f.store.get(c.id).title, 'Advisor Title');
    assert.equal(readEntityDisplayNames(f.store.db).size, 0);
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});

test('S4: direct switch-engine preserves chat history, saves/restores per-engine sessions, and blocks while running', async () => {
  const f = makeFixture();
  try {
    const sessions = path.join(f.cfg.userRoot, '.codex-1', 'sessions');
    fs.mkdirSync(sessions);
    fs.writeFileSync(path.join(sessions, `rollout-test-${codexId}.jsonl`),
      JSON.stringify({type: 'session_meta', payload: {id: codexId}}) + '\n');
    const c = f.store.create({
      project: f.projectId,
      entity: 'Advisor',
      entityId: f.entityId,
      title: 'Advisor Title',
      cwd: f.projectDir,
      engine: 'codex',
      profile: '.codex-1',
      model: 'gpt-5.4',
      nativeId: codexId,
      status: 'idle',
    });
    const priorMsgId = randomUUID();
    f.store.enqueue(c.id, priorMsgId, 'First owner message', []);
    f.store.patchMessage(priorMsgId, {status: 'completed', completionPending: false});
    const replyMsgId = randomUUID();
    f.store.enqueue(c.id, replyMsgId, 'Codex reply', [], {role: 'assistant'});
    f.store.patchMessage(replyMsgId, {status: 'completed', completionPending: false});

    const allProfiles: Profile[] = [
      {id: '.codex-1', engine: 'codex', path: path.join(f.cfg.userRoot, '.codex-1'), hasLogin: true, model: 'gpt-5.4', effort: 'high'},
      {id: '.claude-1', engine: 'claude', path: path.join(f.cfg.userRoot, '.claude-1'), hasLogin: true, model: 'claude-opus-4-6', effort: 'high'},
    ];
    const spec = entities(f.cfg)[0];
    const fakeSession = async (conv: Conversation) => ({
      schemaVersion: 1,
      controlRevision: 'rev-1',
      identity: {conversationId: conv.id},
    }) as any;

    // 1. Running chat MUST be rejected with 409!
    await assert.rejects(
      executeSwitchEngine({
        store: f.store,
        chatId: c.id,
        request: {targetEngine: 'claude', targetProfile: '.claude-1', targetModel: 'claude-opus-4-6'},
        isBusy: () => true,
        entitySpec: () => spec,
        allProfiles: () => allProfiles,
        readCurrentSession: fakeSession,
        closeIdleAgent: async () => {},
        refreshCatalog: () => {},
      }),
      (err: any) => err.status === 409,
    );

    // 2. Switch idle chat Codex -> Claude (fresh)
    let closedId = '';
    const r1 = await executeSwitchEngine({
      store: f.store,
      chatId: c.id,
      request: {targetEngine: 'claude', targetProfile: '.claude-1', targetModel: 'claude-opus-4-6', preserveSessionMode: 'fresh'},
      isBusy: () => false,
      entitySpec: () => spec,
      allProfiles: () => allProfiles,
      readCurrentSession: fakeSession,
      closeIdleAgent: async (cid) => { closedId = cid; },
      refreshCatalog: () => {},
    });
    assert.equal(closedId, c.id);
    assert.equal(r1.stage, 'switched');
    assert.equal(r1.conversation.engine, 'claude');
    assert.equal(r1.conversation.profile, '.claude-1');
    assert.equal(r1.conversation.model, 'claude-opus-4-6');
    assert.equal(r1.conversation.nativeId, null);
    assert.equal(r1.conversation.newNative, true);
    assert.equal(r1.conversation.savedSessionsByEngine?.codex?.nativeId, codexId);
    assert.equal(r1.switched.charterUpdated, true);

    // Entire prior chat history MUST remain intact + divider message appended!
    const msgs1 = f.store.messages(c.id);
    assert.equal(msgs1.length, 3);
    assert.equal(msgs1[0].id, priorMsgId);
    assert.equal(msgs1[1].id, replyMsgId);
    assert.equal(msgs1[1].text, 'Codex reply');
    assert.equal(msgs1[2].role, 'system');
    assert.match(msgs1[2].text, /codex.*claude/i);

    // Simulate Claude gaining a native session ID on its turn
    const projects = path.join(f.cfg.userRoot, '.claude-1', 'projects', 'demo');
    fs.mkdirSync(projects, {recursive: true});
    fs.writeFileSync(path.join(projects, `${claudeId}.jsonl`), JSON.stringify({sessionId: claudeId}) + '\n');
    f.store.update(c.id, {nativeId: claudeId, newNative: false});

    // 3. Options view MUST advertise saved Codex session for instant return!
    const opts = inspectSwitchEngineOptions({
      store: f.store,
      chat: f.store.get(c.id),
      session: await fakeSession(f.store.get(c.id)),
      busy: false,
      spec: entities(f.cfg)[0],
      profiles: allProfiles,
    });
    assert.equal(opts.allowed, true);
    const codexOpt = opts.options.find((o) => o.engine === 'codex')?.profiles[0];
    assert.equal(codexOpt?.hasSavedSession, true);
    assert.equal(codexOpt?.savedSessionId, codexId);

    // 4. Switching back resumes Codex and preserves the Claude session.
    const r2 = await executeSwitchEngine({
      store: f.store,
      chatId: c.id,
      request: {targetEngine: 'codex', targetProfile: '.codex-1', targetModel: 'gpt-5.4', preserveSessionMode: 'resume_saved'},
      isBusy: () => false,
      entitySpec: () => entities(f.cfg)[0],
      allProfiles: () => allProfiles,
      readCurrentSession: fakeSession,
      closeIdleAgent: async () => {},
      refreshCatalog: () => {},
    });
    assert.equal(r2.conversation.engine, 'codex');
    assert.equal(r2.conversation.nativeId, codexId);
    assert.equal(r2.conversation.newNative, false);
    assert.equal(r2.conversation.savedSessionsByEngine?.claude?.nativeId, claudeId);
    assert.equal(f.store.messages(c.id).length, 4);
  } finally {
    f.store.close();
    fs.rmSync(f.root, {recursive: true, force: true});
  }
});
