import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {spawn, execFileSync} from 'node:child_process';
import {
  ABSENT_HASH,
  HarnessStorageError,
  createRule,
  createSkill,
  deleteRule,
  deleteSkill,
  deleteSkillCompanionFile,
  laneHarnessRoot,
  projectHarnessRoot,
  readPolicy,
  readScopeCollection,
  readSkillCompanionFile,
  savePolicy,
  saveSkillCompanionFile,
  updateRule,
  updateSkill,
  vaultHarnessRoot,
} from '../src/harness-v2/storage.ts';
import {
  computeBudget,
  discoverNativeDiskFiles,
  harnessV2Append,
  prepareHarnessPromptContext,
  resolveHarnessPreview,
} from '../src/harness-v2/resolver.ts';
import {taskInstructions} from '../src/task.ts';
import {entities} from '../src/catalog.ts';
import {ClaudeAgent} from '../src/claude-sdk.ts';
import {CodexAgent} from '../src/codex.ts';
import {GeminiAgent} from '../src/gemini.ts';
import {geminiNativePath} from '../src/gemini-protocol.ts';
import {Store} from '../src/store.ts';
import {loadProjectManifest} from '../src/harness-runtime/project-manifest.ts';
import {updateProjectProjection} from '../src/harness-workflow/canonical-projects.ts';

function mkTemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function createFixtureVault(root: string) {
  const projectsDir = path.join(root, 'Projects');
  const runtimeDir = path.join(root, 'runtime');
  const userRoot = path.join(root, 'profiles');
  const workDir = path.join(root, 'work');
  const cacheDir = path.join(root, 'cache');
  const kitDir = path.join(root, 'kit');
  const assetsDir = path.join(root, 'assets');
  const cwdDir = path.join(root, 'repo', 'packages', 'app');

  for (const d of [projectsDir, runtimeDir, userRoot, workDir, cacheDir, kitDir, assetsDir, cwdDir]) {
    fs.mkdirSync(d, {recursive: true});
  }
  fs.mkdirSync(path.join(root, 'repo', '.git'), {recursive: true});

  const projectId = randomUUID();
  const entityId = randomUUID();
  const projectDir = path.join(projectsDir, 'Alpha');
  const entitiesDir = path.join(projectDir, 'Entities');
  fs.mkdirSync(path.join(projectDir, '.cohavero'), {recursive: true});
  fs.mkdirSync(entitiesDir, {recursive: true});
  fs.writeFileSync(
    path.join(projectDir, '.cohavero', 'project.json'),
    JSON.stringify({schemaVersion: 1, projectId, name: 'Alpha Project', description: 'Fixture', revision: 1}, null, 2),
    'utf8',
  );
  const charterPath = path.join(entitiesDir, 'Lead.md');
  fs.writeFileSync(
    charterPath,
    [
      '---',
      `entity_id: ${entityId}`,
      'entity: Lead',
      'title: Principal Engineer',
      `workdir: ${cwdDir}`,
      'default_engine: codex',
      '---',
      '',
      '**Mandate.** Maintain project Alpha.',
      '',
    ].join('\n'),
    'utf8',
  );

  const cfg: any = {
    runtime: runtimeDir,
    projects: projectsDir,
    userRoot,
    work: workDir,
    cache: cacheDir,
    kit: kitDir,
    assets: assetsDir,
    testMode: true,
    node: process.execPath,
    managerPort: 47899,
  };
  const spec = entities(cfg).find((e) => e.id === entityId);
  assert.ok(spec, 'Fixture entity must resolve from catalog');
  return {cfg, projectId, entityId, projectDir, charterPath, cwdDir, repoRoot: path.join(root, 'repo'), spec};
}

test('SEQ107-1: Legacy harness-runtime modules & history tab removed; retained runtime modules & SEQ 106 P2 cleanup intact', () => {
  const removedLegacy = [
    'src/harness-runtime/binding-seed.ts',
    'src/harness-runtime/codex-discovery.ts',
    'src/harness-runtime/conversation-context.ts',
    'src/harness-runtime/harness-context.ts',
    'src/harness-runtime/harness-preview.ts',
    'src/harness-runtime/harness-resolver.ts',
    'src/harness-runtime/native-autoload.ts',
    'src/harness-runtime/resource-archive.ts',
    'src/harness-runtime/run-context.ts',
    'src/harness-runtime/tests/harness-context.test.ts',
    'src/harness-runtime/tests/harness-resolver.test.ts',
    'src/harness-runtime/tests/native-autoload.test.ts',
    'src/harness-runtime/tests/resource-archive.test.ts',
    'src/harness-runtime/tests/run-context.test.ts',
    'src/harness-runtime/tests/runtime-boundaries.test.ts',
    'src/harness-runtime/tests/runtime-loading.test.ts',
  ];
  for (const rel of removedLegacy) {
    assert.equal(fs.existsSync(path.resolve(rel)), false, `Legacy harness file must be removed: ${rel}`);
  }

  const retained = [
    'src/harness-runtime/project-manifest.ts',
    'src/harness-runtime/native-usage.ts',
    'src/harness-runtime/native-instruction-evidence.ts',
    'src/harness-v2/types.ts',
    'src/harness-v2/storage.ts',
    'src/harness-v2/resolver.ts',
    'src/harness-v2/routes.ts',
    'ui/harness-v2.tsx',
    'ui/harness-v2.css',
  ];
  for (const rel of retained) {
    assert.equal(fs.existsSync(path.resolve(rel)), true, `Required module missing: ${rel}`);
  }

  // UI cleanup: old CanonicalProjectHistory & read-only Current rules removed
  const harnessProjUi = fs.readFileSync(path.resolve('ui/harness-project.tsx'), 'utf8');
  assert.doesNotMatch(harnessProjUi, /CanonicalProjectHistory/);
  assert.doesNotMatch(harnessProjUi, /Current rules/);
  assert.doesNotMatch(harnessProjUi, /History, rules and context/);
  assert.match(harnessProjUi, /HarnessScopePanel/);

  // SEQ 106 P2 closure: dead shared branch removed in Python verifier & TS unions cleaned
  const backupPy = fs.readFileSync(path.resolve('scripts/sqlite_storage_backup.py'), 'utf8');
  assert.doesNotMatch(backupPy, /elif\s+ref_kind\s*==\s*['"]shared['"]/);
  assert.doesNotMatch(backupPy, /canonical_files/);

  const coldHistoryTs = fs.readFileSync(path.resolve('src/cold-history.ts'), 'utf8');
  assert.match(coldHistoryTs, /export type ColdRefKind = 'v4' \| 'v5' \| 'artifact' \| 'event_body' \| 'raw_file';/);
  assert.match(coldHistoryTs, /export type ColdLocatorKind = 'v4_store' \| 'v5_archive' \| 'raw_root';/);
  // SQLite CHECK constraint intentionally stays backward-compatible with existing DBs
  assert.match(coldHistoryTs, /CHECK\(ref_kind IN \('v4','v5','shared'/);
});

test('SEQ107-2: Rules/Skills YAML round-trip, third-party agentskills.io preservation, companion files, CAS & path safety', (t) => {
  const dir = mkTemp('seq107-storage-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); } catch {}
  });
  const scopeRoot = path.join(dir, '.cohavero');

  // 1. Rule CRUD + special characters + CAS conflict
  const created = createRule(scopeRoot, 'global', {
    id: 'code-style',
    title: 'Code style: no "any" #strict',
    enabled: true,
    engines: ['codex', 'gemini'],
    locked: true,
    order: 42,
    body: '- Always check types\n- Keep answers concise',
  });
  assert.equal(created.id, 'code-style');
  assert.equal(created.title, 'Code style: no "any" #strict');
  assert.deepEqual(created.engines, ['codex', 'gemini']);
  assert.equal(created.locked, true);
  assert.equal(created.order, 42);

  // Stale CAS hash must fail with 409
  assert.throws(
    () =>
      updateRule(scopeRoot, 'global', 'code-style', {
        title: 'Updated',
        body: 'new',
        expectedHash: 'sha256:0000',
      }),
    (err: any) => err instanceof HarnessStorageError && err.status === 409 && err.code === 'harness_conflict',
  );

  const updated = updateRule(scopeRoot, 'global', 'code-style', {
    title: 'Code style (updated)',
    enabled: false,
    engines: ['claude'],
    locked: false,
    order: 10,
    body: 'Updated rule text',
    expectedHash: created.hash,
  });
  assert.equal(updated.enabled, false);
  assert.deepEqual(updated.engines, ['claude']);
  assert.equal(updated.order, 10);

  // 2. Third-party agentskills.io SKILL.md without metadata.cohavero
  const thirdPartyDir = path.join(scopeRoot, 'skills', 'pdf-processing');
  fs.mkdirSync(thirdPartyDir, {recursive: true});
  fs.writeFileSync(
    path.join(thirdPartyDir, 'SKILL.md'),
    [
      '---',
      'name: pdf-processing',
      'description: >',
      '  Extract text and tables from PDF files.',
      '  Use when handling documents.',
      'license: Apache-2.0',
      'compatibility: Designed for Claude Code',
      'allowed-tools: Bash(python:*) Read',
      'metadata:',
      '  author: external-org',
      '  version: "2.1"',
      '---',
      '',
      '# PDF Processing Guide',
      'Step 1: inspect pages.',
      '',
    ].join('\n'),
    'utf8',
  );

  const col1 = readScopeCollection(scopeRoot, 'global');
  assert.equal(col1.rules.length, 1);
  assert.equal(col1.skills.length, 1);
  const thirdParty = col1.skills[0];
  assert.equal(thirdParty.name, 'pdf-processing');
  assert.match(thirdParty.description, /Extract text and tables from PDF files/);
  assert.equal(thirdParty.enabled, true);
  assert.equal(thirdParty.engines, 'all');
  assert.equal(thirdParty.locked, false);

  // Editing third-party skill via UI must preserve license, compatibility, allowed-tools, metadata.author/version
  const editedThirdParty = updateSkill(scopeRoot, 'global', 'pdf-processing', {
    description: thirdParty.description,
    enabled: true,
    engines: ['claude', 'gemini'],
    locked: false,
    body: '# Updated PDF Guide\nStep 1: use scripts/extract.py.',
    expectedHash: thirdParty.hash,
  });
  assert.deepEqual(editedThirdParty.engines, ['claude', 'gemini']);
  const rawAfter = fs.readFileSync(editedThirdParty.skillFilePath, 'utf8');
  assert.match(rawAfter, /^license:\s*Apache-2\.0$/m);
  assert.match(rawAfter, /^compatibility:\s*Designed for Claude Code$/m);
  assert.match(rawAfter, /^allowed-tools:\s*Bash\(python:\*\) Read$/m);
  assert.match(rawAfter, /^\s+author:\s*external-org$/m);
  assert.match(rawAfter, /^\s+version:\s*"2\.1"$/m);
  assert.match(rawAfter, /^\s+cohavero_engines:\s*"claude,gemini"$/m);

  // 3. Companion files CRUD + path containment
  const savedScript = saveSkillCompanionFile(scopeRoot, 'pdf-processing', {
    path: 'scripts/extract.py',
    content: 'print("ok")\n',
    expectedHash: ABSENT_HASH,
  });
  assert.equal(savedScript.relativePath, 'scripts/extract.py');
  assert.equal(savedScript.folder, 'scripts');

  const readBack = readSkillCompanionFile(scopeRoot, 'pdf-processing', 'scripts/extract.py');
  assert.equal(readBack.content, 'print("ok")\n');
  assert.equal(readBack.hash, savedScript.hash);

  // Path traversal & disallowed folders rejected
  for (const badPath of ['../escape.txt', 'scripts/../../escape.py', 'other/file.txt', 'scripts/CON.py', '/abs/path.py']) {
    assert.throws(
      () => saveSkillCompanionFile(scopeRoot, 'pdf-processing', {path: badPath, content: 'x', expectedHash: ABSENT_HASH}),
      (err: any) => err instanceof HarnessStorageError && err.status === 400,
      `Bad companion path must be rejected: ${badPath}`,
    );
  }
  for (const badName of ['BadUpper', 'double--dash', '-leading', 'trailing-', '../hack', 'con']) {
    assert.throws(
      () => createSkill(scopeRoot, 'global', {name: badName, description: 'desc', body: 'body'}),
      (err: any) => err instanceof HarnessStorageError && err.status === 400,
      `Bad skill name must be rejected: ${badName}`,
    );
  }
  for (const badRuleId of ['../escape', 'foo/bar', 'NUL', 'a..b']) {
    assert.throws(
      () => createRule(scopeRoot, 'global', {id: badRuleId, title: 'T', body: 'B'}),
      (err: any) => err instanceof HarnessStorageError && err.status === 400,
      `Bad rule id must be rejected: ${badRuleId}`,
    );
  }

  deleteSkillCompanionFile(scopeRoot, 'pdf-processing', 'scripts/extract.py', savedScript.hash);
  deleteSkill(scopeRoot, 'pdf-processing', editedThirdParty.hash);
  deleteRule(scopeRoot, 'code-style', updated.hash);
  const colAfter = readScopeCollection(scopeRoot, 'global');
  assert.equal(colAfter.rules.length, 0);
  assert.equal(colAfter.skills.length, 0);
});

test('SEQ107-3: 3-level inheritance, locked immunity, engine filter, skill override precedence, clean Markdown & Codex-only spawn_agent', (t) => {
  const dir = mkTemp('seq107-resolve-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); } catch {}
  });
  const fx = createFixtureVault(dir);
  const gRoot = vaultHarnessRoot(fx.cfg);
  const pRoot = projectHarnessRoot(fx.cfg, fx.projectId).harnessRoot;
  const lRoot = laneHarnessRoot(fx.cfg, fx.spec);

  // Global items
  createRule(gRoot, 'global', {id: 'g-all', title: 'Global All', engines: 'all', order: 10, body: 'Global rule body'});
  createRule(gRoot, 'global', {id: 'g-codex', title: 'Global Codex Only', engines: ['codex'], order: 20, body: 'Codex specific tip'});
  createRule(gRoot, 'global', {id: 'g-locked', title: 'Global Locked Safety', engines: 'all', locked: true, order: 5, body: 'Never drop DB'});
  createRule(gRoot, 'global', {id: 'g-off', title: 'Global Disabled', enabled: false, engines: 'all', body: 'Disabled body'});

  createSkill(gRoot, 'global', {
    name: 'deploy-check',
    description: 'Global deploy checklist',
    engines: 'all',
    body: 'SECRET_GLOBAL_SKILL_BODY_SHOULD_NOT_BE_INLINED',
  });
  createSkill(gRoot, 'global', {
    name: 'security-audit',
    description: 'Mandatory global security skill',
    engines: 'all',
    locked: true,
    body: 'Mandatory body',
  });
  createSkill(gRoot, 'global', {
    name: 'claude-helper',
    description: 'Claude-specific workflow',
    engines: ['claude'],
    body: 'Claude body',
  });

  // Project items
  createRule(pRoot, 'project', {id: 'p-all', title: 'Project All', engines: 'all', order: 10, body: 'Project coding conventions'});
  createRule(pRoot, 'project', {id: 'p-locked', title: 'Project Locked', engines: ['codex', 'claude'], locked: true, order: 1, body: 'Project mandatory guard'});
  createSkill(pRoot, 'project', {name: 'deploy-check', description: 'Project-specific deploy checklist', engines: 'all', body: 'Project deploy body'});

  // Lane items
  createRule(lRoot, 'lane', {id: 'l-gemini', title: 'Lane Gemini Only', engines: ['gemini'], order: 1, body: 'Gemini lane instruction'});
  createRule(lRoot, 'lane', {id: 'l-all', title: 'Lane All', engines: 'all', order: 2, body: 'Lead lane checklist'});
  createSkill(lRoot, 'lane', {name: 'deploy-check', description: 'Lane custom deploy checklist', engines: 'all', body: 'Lane deploy body'});
  // Attempt to override locked global skill -> global locked must win with a warning
  createSkill(lRoot, 'lane', {name: 'security-audit', description: 'Attempted lane override', engines: 'all', body: 'Lane override'});

  // 1. Default inheritance on Codex
  const codexPreview = resolveHarnessPreview(fx.cfg, fx.spec, 'codex');
  assert.match(codexPreview.layer0Text, /spawn_agent/);
  assert.match(codexPreview.appendText, /<CohaveroRules>/);
  assert.match(codexPreview.appendText, /Global Locked Safety/);
  assert.match(codexPreview.appendText, /Global All/);
  assert.match(codexPreview.appendText, /Global Codex Only/);
  assert.match(codexPreview.appendText, /Project Locked/);
  assert.match(codexPreview.appendText, /Project All/);
  assert.match(codexPreview.appendText, /Lane All/);
  assert.doesNotMatch(codexPreview.appendText, /Global Disabled/);
  assert.doesNotMatch(codexPreview.appendText, /Lane Gemini Only/);

  // Progressive disclosure: skills catalog lists path + description, NOT full SKILL.md body
  assert.match(codexPreview.appendText, /<CohaveroSkills>/);
  assert.match(codexPreview.appendText, /Lane custom deploy checklist/);
  assert.doesNotMatch(codexPreview.appendText, /Global deploy checklist/);
  assert.doesNotMatch(codexPreview.appendText, /Project-specific deploy checklist/);
  assert.doesNotMatch(codexPreview.appendText, /SECRET_GLOBAL_SKILL_BODY_SHOULD_NOT_BE_INLINED/);
  assert.doesNotMatch(codexPreview.appendText, /Claude-specific workflow/);
  // Locked global security-audit wins over lane override
  assert.match(codexPreview.appendText, /Mandatory global security skill/);
  assert.doesNotMatch(codexPreview.appendText, /Attempted lane override/);
  assert.ok(codexPreview.warnings.some((w) => w.includes('security-audit')));

  // 2. Gemini must NOT receive Codex spawn_agent or g-codex, and MUST receive l-gemini
  const geminiPreview = resolveHarnessPreview(fx.cfg, fx.spec, 'gemini');
  assert.doesNotMatch(geminiPreview.layer0Text, /spawn_agent/);
  assert.doesNotMatch(geminiPreview.appendText, /Global Codex Only/);
  assert.doesNotMatch(geminiPreview.appendText, /Project Locked/); // codex+claude only
  assert.match(geminiPreview.appendText, /Lane Gemini Only/);

  // 3. Claude must NOT receive Codex spawn_agent, and MUST receive claude-helper skill
  const claudePreview = resolveHarnessPreview(fx.cfg, fx.spec, 'claude');
  assert.doesNotMatch(claudePreview.layer0Text, /spawn_agent/);
  assert.match(claudePreview.appendText, /Claude-specific workflow/);
  assert.equal(taskInstructions({entity: 'Lead', engine: 'claude'} as any).includes('spawn_agent'), false);
  assert.equal(taskInstructions({entity: 'Lead', engine: 'gemini'} as any).includes('spawn_agent'), false);
  assert.equal(taskInstructions({entity: 'Lead', engine: 'codex'} as any).includes('spawn_agent'), true);

  // 4. Bulk disable inheritance on Lane -> non-locked global & project rules/skills disabled, locked survive!
  const lanePol = readPolicy(lRoot, 'lane').policy;
  savePolicy(lRoot, 'lane', {
    inheritGlobalRules: false,
    inheritProjectRules: false,
    inheritGlobalSkills: false,
    inheritProjectSkills: false,
    expectedHash: lanePol.hash,
  });
  const isolatedCodex = resolveHarnessPreview(fx.cfg, fx.spec, 'codex');
  assert.match(isolatedCodex.appendText, /Global Locked Safety/);
  assert.match(isolatedCodex.appendText, /Project Locked/);
  assert.match(isolatedCodex.appendText, /Lane All/);
  assert.doesNotMatch(isolatedCodex.appendText, /Global All/);
  assert.doesNotMatch(isolatedCodex.appendText, /Global Codex Only/);
  assert.doesNotMatch(isolatedCodex.appendText, /Project All/);
  // Locked global skill survives bulk inheritGlobalSkills=false
  assert.match(isolatedCodex.appendText, /Mandatory global security skill/);

  // 5. Budget warning thresholds
  assert.equal(computeBudget('base', 'short').level, 'ok');
  assert.equal(computeBudget('base', 'x'.repeat(9000)).level, 'warn');
  assert.equal(computeBudget('base', 'x'.repeat(17000)).level, 'high');
});

test('SEQ107-4: Honest native disk discovery reports engine-specific workspace and profile files without leakage', (t) => {
  const dir = mkTemp('seq107-native-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); } catch {}
  });
  const fx = createFixtureVault(dir);

  // Workspace files at repo root & nested cwd
  fs.writeFileSync(path.join(fx.repoRoot, 'AGENTS.md'), '# Repo Agents', 'utf8');
  fs.writeFileSync(path.join(fx.cwdDir, 'AGENTS.override.md'), '# Override', 'utf8');
  fs.mkdirSync(path.join(fx.repoRoot, '.agents', 'skills', 'native-skill'), {recursive: true});
  fs.writeFileSync(path.join(fx.repoRoot, '.agents', 'skills', 'native-skill', 'SKILL.md'), '---\nname: native-skill\n---', 'utf8');

  fs.writeFileSync(path.join(fx.repoRoot, 'CLAUDE.md'), '# Claude', 'utf8');
  fs.mkdirSync(path.join(fx.repoRoot, '.claude', 'rules'), {recursive: true});
  fs.writeFileSync(path.join(fx.repoRoot, '.claude', 'rules', 'strict.md'), '# Strict', 'utf8');
  fs.mkdirSync(path.join(fx.repoRoot, '.claude', 'skills', 'cl-skill'), {recursive: true});
  fs.writeFileSync(path.join(fx.repoRoot, '.claude', 'skills', 'cl-skill', 'SKILL.md'), '# Skill', 'utf8');

  fs.writeFileSync(path.join(fx.repoRoot, 'GEMINI.md'), '# Gemini', 'utf8');
  fs.mkdirSync(path.join(fx.repoRoot, '.agents', 'rules'), {recursive: true});
  fs.writeFileSync(path.join(fx.repoRoot, '.agents', 'rules', 'gem-rule.md'), '# Gem', 'utf8');

  // Profile files
  fs.mkdirSync(path.join(fx.cfg.userRoot, '.codex'), {recursive: true});
  fs.writeFileSync(path.join(fx.cfg.userRoot, '.codex', 'AGENTS.md'), '# Profile Codex', 'utf8');
  fs.mkdirSync(path.join(fx.cfg.userRoot, '.claude'), {recursive: true});
  fs.writeFileSync(path.join(fx.cfg.userRoot, '.claude', 'CLAUDE.md'), '# Profile Claude', 'utf8');
  fs.mkdirSync(path.join(fx.cfg.userRoot, '.gemini'), {recursive: true});
  fs.writeFileSync(path.join(fx.cfg.userRoot, '.gemini', 'GEMINI.md'), '# Profile Gemini', 'utf8');

  const codexFiles = discoverNativeDiskFiles(fx.cfg, fx.cwdDir, 'codex');
  assert.ok(codexFiles.some((f) => f.path.endsWith('AGENTS.md') && f.scope === 'workspace'));
  assert.ok(codexFiles.some((f) => f.path.endsWith('AGENTS.override.md') && f.scope === 'workspace'));
  assert.ok(codexFiles.some((f) => f.path.endsWith(path.join('native-skill', 'SKILL.md')) && f.kind === 'skill'));
  assert.ok(codexFiles.some((f) => f.path.endsWith(path.join('.codex', 'AGENTS.md')) && f.scope === 'profile'));
  assert.equal(codexFiles.some((f) => f.path.endsWith('CLAUDE.md') || f.path.endsWith('GEMINI.md')), false);

  const claudeFiles = discoverNativeDiskFiles(fx.cfg, fx.cwdDir, 'claude');
  assert.ok(claudeFiles.some((f) => f.path.endsWith('CLAUDE.md') && f.scope === 'workspace'));
  assert.ok(claudeFiles.some((f) => f.path.endsWith('strict.md') && f.kind === 'rule'));
  assert.ok(claudeFiles.some((f) => f.path.endsWith(path.join('cl-skill', 'SKILL.md')) && f.kind === 'skill'));
  assert.ok(claudeFiles.some((f) => f.path.endsWith(path.join('.claude', 'CLAUDE.md')) && f.scope === 'profile'));
  assert.equal(claudeFiles.some((f) => f.path.endsWith('AGENTS.md') || f.path.endsWith('GEMINI.md')), false);

  const geminiFiles = discoverNativeDiskFiles(fx.cfg, fx.cwdDir, 'gemini');
  assert.ok(geminiFiles.some((f) => f.path.endsWith('GEMINI.md') && f.scope === 'workspace'));
  assert.ok(geminiFiles.some((f) => f.path.endsWith('gem-rule.md') && f.kind === 'rule'));
  assert.ok(geminiFiles.some((f) => f.path.endsWith(path.join('native-skill', 'SKILL.md')) && f.kind === 'skill'));
  assert.ok(geminiFiles.some((f) => f.path.endsWith(path.join('.gemini', 'GEMINI.md')) && f.scope === 'profile'));
  assert.equal(geminiFiles.some((f) => f.path.endsWith('CLAUDE.md')), false);
});

test('SEQ107-5: Live manager HTTP CRUD API E2E + preview + legacy route 404 + adapter prompt context', async (t) => {
  const dir = mkTemp('seq107-http-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 150}); } catch {}
  });
  const fx = createFixtureVault(dir);
  fs.writeFileSync(path.join(fx.repoRoot, 'AGENTS.md'), '# Native Agents', 'utf8');

  const port = await freePort();
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      ...fx.cfg,
      managerPort: port,
      port: await freePort(),
      host: '127.0.0.1',
      searchDatabasePath: path.join(fx.cfg.runtime, 'search-index.sqlite'),
    }),
  );

  const proc = spawn(process.execPath, ['--import', 'tsx', 'scripts/bootstrap.mjs', 'manager'], {
    cwd: process.cwd(),
    env: {...process.env, AW_CONFIG: cfgPath, AW_OWNED_STDIN: '1'},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stdin.write('OWNED\n');
  t.after(async () => {
    try {
      await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({reason: 'seq107-http-done'}),
      });
    } catch {}
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
      proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  });

  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) { healthy = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(healthy, true, 'Manager must become healthy');

  // Legacy /api/entities/:id/harness-preview must be 404
  const legacyRes = await fetch(`${base}/api/entities/${fx.entityId}/harness-preview`);
  assert.equal(legacyRes.status, 404);

  // 1. Global rule + skill + companion file CRUD
  const createGRule = await fetch(`${base}/api/harness/global/rules`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      id: 'global-tone',
      title: 'Concise tone',
      applyToWorkers: true,
      engines: ['codex', 'claude'],
      locked: false,
      order: 10,
      body: 'Answer concisely and factually.',
    }),
  });
  assert.equal(createGRule.status, 201);
  const gRuleData: any = await createGRule.json();
  assert.equal(gRuleData.rule.id, 'global-tone');
  assert.equal(gRuleData.rule.applyToWorkers, true);

  // CAS conflict on global rule update
  const badUpdate = await fetch(`${base}/api/harness/global/rules/global-tone`, {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({title: 'Conflict', body: 'X', expectedHash: 'sha256:stale'}),
  });
  assert.equal(badUpdate.status, 409);

  const createGSkill = await fetch(`${base}/api/harness/global/skills`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      name: 'release-check',
      description: 'Pre-publish release checklist',
      engines: 'all',
      body: '# Release Checklist\nRun scripts/check.py',
    }),
  });
  assert.equal(createGSkill.status, 201);

  // Missing expectedHash on companion file write must be rejected with 400
  const missingHashPut = await fetch(`${base}/api/harness/global/skills/release-check/file`, {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({path: 'scripts/check.py', content: 'print("no hash")\n'}),
  });
  assert.equal(missingHashPut.status, 400);

  const putFile = await fetch(`${base}/api/harness/global/skills/release-check/file`, {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({path: 'scripts/check.py', content: 'print("release ok")\n', expectedHash: ABSENT_HASH}),
  });
  assert.equal(putFile.status, 200);

  // Attempting to create again over an existing file with expectedHash='sha256:absent' must return 409 & preserve bytes
  const overwriteAttempt = await fetch(`${base}/api/harness/global/skills/release-check/file`, {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({path: 'scripts/check.py', content: 'print("clobbered")\n', expectedHash: ABSENT_HASH}),
  });
  assert.equal(overwriteAttempt.status, 409);

  const getFile = await fetch(`${base}/api/harness/global/skills/release-check/file?path=${encodeURIComponent('scripts/check.py')}`);
  assert.equal(getFile.status, 200);
  assert.equal(((await getFile.json()) as any).content, 'print("release ok")\n');

  const badFile = await fetch(`${base}/api/harness/global/skills/release-check/file`, {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({path: '../outside.txt', content: 'nope', expectedHash: ABSENT_HASH}),
  });
  assert.equal(badFile.status, 400);

  // 2. Project rule + policy
  const topic = path.join(path.dirname(fx.cfg.projects), 'KB', 'guide');
  fs.mkdirSync(topic, {recursive: true});
  fs.writeFileSync(path.join(topic, 'INDEX.md'), 'Guide');
  const globalView = await (await fetch(`${base}/api/harness/global`)).json() as any;
  assert.equal(globalView.availableSharedKbTopics[0].topic, 'guide');
  const projGet = await fetch(`${base}/api/harness/projects/${fx.projectId}`);
  assert.equal(projGet.status, 200);
  const projJson: any = await projGet.json();
  assert.deepEqual(projJson.availableSharedKbTopics, globalView.availableSharedKbTopics);
  const putTopics = (url: string, patch: object) => fetch(`${base}/api/harness/${url}/policy`, {
    method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify(patch),
  });
  const url = `projects/${fx.projectId}`;
  const selection = {sharedKbTopics: ['guide'], expectedHash: projJson.policy.hash};
  const subscribed = await putTopics(url, selection);
  assert.equal(subscribed.status, 200);
  const next = (await subscribed.json() as any).policy;
  assert.deepEqual(next.sharedKbTopics, ['guide']);
  assert.equal((await putTopics(url, selection)).status, 409);
  const laneTopic = await putTopics(`entities/${fx.entityId}`, selection);
  assert.equal(laneTopic.status, 400);
  assert.equal((await laneTopic.json() as any).code, 'invalid_policy');
  const cleared = await putTopics(url, {expectedHash: next.hash, sharedKbTopics: []});
  assert.deepEqual((await cleared.json() as any).policy.sharedKbTopics, []);
  assert.equal(projJson.inheritedGlobal.rules.length, 1);
  assert.equal(projJson.inheritedGlobal.skills.length, 1);

  const createPRule = await fetch(`${base}/api/harness/projects/${fx.projectId}/rules`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      id: 'alpha-tests',
      title: 'Alpha tests',
      engines: 'all',
      locked: true,
      body: 'Always run npm test.',
    }),
  });
  assert.equal(createPRule.status, 201);

  // 3. Lane rule + policy (disable global-tone on lane) + preview across engines
  const laneGet = await fetch(`${base}/api/harness/entities/${fx.entityId}`);
  assert.equal(laneGet.status, 200);
  const laneJson: any = await laneGet.json();
  assert.equal(laneJson.inheritedProject.rules.length, 1);

  const lanePolPut = await fetch(`${base}/api/harness/entities/${fx.entityId}/policy`, {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      disabledRuleIds: ['global:global-tone'],
      expectedHash: laneJson.policy.hash,
    }),
  });
  assert.equal(lanePolPut.status, 200);

  const createLRule = await fetch(`${base}/api/harness/entities/${fx.entityId}/rules`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      id: 'lead-focus',
      title: 'Lead focus',
      engines: ['gemini'],
      body: 'Dedicated Gemini rule for Lead.',
    }),
  });
  assert.equal(createLRule.status, 201);

  // Preview for Codex: global-tone excluded, alpha-tests active, release-check active, lead-focus mismatch, native AGENTS.md listed
  const codexRes = await fetch(`${base}/api/harness/entities/${fx.entityId}/preview?engine=codex`);
  assert.equal(codexRes.status, 200);
  const codexPreview: any = await codexRes.json();
  assert.doesNotMatch(codexPreview.appendText, /Concise tone/);
  assert.match(codexPreview.appendText, /Alpha tests/);
  assert.doesNotMatch(codexPreview.appendText, /Lead focus/);
  assert.match(codexPreview.appendText, /release-check/);
  assert.ok(codexPreview.nativeDiskFiles.some((f: any) => f.path.endsWith('AGENTS.md')));

  // Preview for Gemini: lead-focus active, alpha-tests active, release-check active, no spawn_agent in layer0
  const gemRes = await fetch(`${base}/api/harness/entities/${fx.entityId}/preview?engine=gemini`);
  assert.equal(gemRes.status, 200);
  const gemPreview: any = await gemRes.json();
  assert.match(gemPreview.appendText, /Lead focus/);
  assert.match(gemPreview.appendText, /Alpha tests/);
  assert.doesNotMatch(gemPreview.layer0Text, /spawn_agent/);

  // Direct adapter context helper matches preview hash
  const promptCtx = prepareHarnessPromptContext(
    fx.cfg,
    {engine: 'gemini', project: fx.projectId, entity: 'Lead', entityId: fx.entityId},
    fx.spec,
  );
  assert.ok(promptCtx);
  assert.equal(promptCtx!.appendHash, gemPreview.appendHash);
  assert.match(harnessV2Append(promptCtx), /Lead focus/);
});

test('SEQ107-6: Real 3-engine adapter delivery (Codex start + resumed inject_items, Claude systemPrompt.append, Gemini ACP append)', async (t) => {
  const dir = mkTemp('seq107-adapters-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 150}); } catch {}
  });
  const fx = createFixtureVault(dir);
  const gRoot = vaultHarnessRoot(fx.cfg);
  createRule(gRoot, 'global', {id: 'shared-all', title: 'Shared Rule', engines: 'all', order: 1, body: 'SHARED_RULE_MARKER'});
  createRule(gRoot, 'global', {id: 'only-codex', title: 'Codex Rule', engines: ['codex'], order: 2, body: 'CODEX_RULE_MARKER'});
  createRule(gRoot, 'global', {id: 'only-claude', title: 'Claude Rule', engines: ['claude'], order: 3, body: 'CLAUDE_RULE_MARKER'});
  createRule(gRoot, 'global', {id: 'only-gemini', title: 'Gemini Rule', engines: ['gemini'], order: 4, body: 'GEMINI_RULE_MARKER'});
  createSkill(gRoot, 'global', {
    name: 'deploy-check',
    description: 'DEPLOY_SKILL_DESC_MARKER',
    engines: 'all',
    body: 'FULL_SKILL_BODY_NEVER_INLINED',
  });

  // --- 1. ClaudeAgent delivery via systemPrompt.append ---
  let capturedClaudeOpts: any = null;
  const claudeProfileDir = path.join(fx.cfg.userRoot, '.claude');
  fs.mkdirSync(claudeProfileDir, {recursive: true});
  const claudeConv: any = {
    id: randomUUID(),
    title: 'Lead',
    project: fx.projectId,
    entity: 'Lead',
    entityId: fx.entityId,
    cwd: fx.cwdDir,
    engine: 'claude',
    profile: '.claude',
    model: 'claude-sonnet-4-5',
    effort: 'medium',
    bootstrap: 'BOOTSTRAP_CLAUDE',
    task: '',
    autoContinue: false,
    nativeId: null,
    newNative: true,
    harnessContext: prepareHarnessPromptContext(
      fx.cfg,
      {engine: 'claude', project: fx.projectId, entity: 'Lead', entityId: fx.entityId},
      fx.spec,
    ),
  };
  const claudeAgent = new ClaudeAgent(
    {...fx.cfg, claude: process.execPath},
    ((args: any) => {
      capturedClaudeOpts = args.options;
      async function* fakeStream() {
        yield {type: 'system', subtype: 'init', session_id: claudeConv.nativeId, model: 'claude-sonnet-4-5'};
        yield {
          type: 'assistant',
          uuid: randomUUID(),
          session_id: claudeConv.nativeId,
          message: {model: 'claude-sonnet-4-5', stop_reason: 'end_turn', content: [{type: 'text', text: 'ok'}]},
        };
        yield {type: 'result', session_id: claudeConv.nativeId, is_error: false};
      }
      return Object.assign(fakeStream(), {close() {}, interrupt: async () => {}});
    }) as any,
  );
  const claudeStarted = await claudeAgent.start(
    claudeConv,
    {id: '.claude', engine: 'claude', path: claudeProfileDir} as any,
    {event: () => {}, request: () => {}, exit: () => {}} as any,
  );
  claudeConv.nativeId = claudeStarted.id;
  await claudeAgent.send({id: randomUUID(), conversationId: claudeConv.id, text: 'hello', attachments: []} as any, []);
  await claudeAgent.running;
  const claudeAppend: string = capturedClaudeOpts?.systemPrompt?.append || '';
  assert.match(claudeAppend, /SHARED_RULE_MARKER/);
  assert.match(claudeAppend, /CLAUDE_RULE_MARKER/);
  assert.match(claudeAppend, /DEPLOY_SKILL_DESC_MARKER/);
  assert.doesNotMatch(claudeAppend, /CODEX_RULE_MARKER/);
  assert.doesNotMatch(claudeAppend, /GEMINI_RULE_MARKER/);
  assert.doesNotMatch(claudeAppend, /spawn_agent/);
  assert.doesNotMatch(claudeAppend, /FULL_SKILL_BODY_NEVER_INLINED/);

  // --- 2. GeminiAgent delivery via ACP _meta.antigravity.systemPrompt.append ---
  const geminiFixture = JSON.parse(
    fs.readFileSync(new URL('./fixtures/gemini-acp-1.5.9.json', import.meta.url), 'utf8'),
  );
  const geminiPeer = String.raw`
    import readline from 'node:readline';
    import fs from 'node:fs';
    const fixture = JSON.parse(fs.readFileSync(process.env.SEQ107_GEM_FIXTURE, 'utf8'));
    const out = v => process.stdout.write(JSON.stringify(v) + '\n');
    readline.createInterface({input: process.stdin}).on('line', line => {
      const m = JSON.parse(line);
      fs.appendFileSync(process.env.SEQ107_GEM_CALLS, JSON.stringify(m) + '\n');
      if (m.method === 'initialize') return out({jsonrpc: '2.0', id: m.id, result: fixture.initialize});
      if (m.method === 'session/new' || m.method === 'session/resume') {
        return out({jsonrpc: '2.0', id: m.id, result: {...fixture.session, sessionId: process.env.SEQ107_GEM_SID}});
      }
      if (m.method === 'session/close') return out({jsonrpc: '2.0', id: m.id, result: {}});
    });
  `;
  const gemProfileDir = path.join(fx.cfg.userRoot, '.gemini');
  fs.mkdirSync(gemProfileDir, {recursive: true});
  const gemSid = randomUUID();
  const gemCallsFile = path.join(dir, 'gemini-calls.jsonl');
  const gemFixturePath = path.join(dir, 'gemini-fixture.json');
  fs.writeFileSync(gemFixturePath, JSON.stringify(geminiFixture), 'utf8');
  const gemConv: any = {
    id: randomUUID(),
    title: 'Lead',
    project: fx.projectId,
    entity: 'Lead',
    entityId: fx.entityId,
    cwd: fx.cwdDir,
    engine: 'gemini',
    profile: '.gemini',
    model: 'gemini-4-carbon',
    effort: 'low',
    bootstrap: 'BOOTSTRAP_GEMINI',
    task: '',
    autoContinue: false,
    nativeId: null,
    harnessContext: prepareHarnessPromptContext(
      fx.cfg,
      {engine: 'gemini', project: fx.projectId, entity: 'Lead', entityId: fx.entityId},
      fx.spec,
    ),
  };
  const gemAgent = new GeminiAgent(
    {...fx.cfg, gemini: 'stub', python: 'stub'} as any,
    {
      spawn: ((_exe: any, _args: any, opts: any) =>
        spawn(process.execPath, ['--input-type=module', '-e', geminiPeer], {
          ...opts,
          env: {
            ...opts.env,
            SEQ107_GEM_FIXTURE: gemFixturePath,
            SEQ107_GEM_CALLS: gemCallsFile,
            SEQ107_GEM_SID: gemSid,
          },
        })) as typeof spawn,
      register: ((child: any) => ({child, ready: Promise.resolve()})) as any,
    },
  );
  t.after(async () => { await gemAgent.close(); });
  await gemAgent.start(
    gemConv,
    {id: '.gemini', engine: 'gemini', path: gemProfileDir} as any,
    {event: () => {}, request: () => {}, exit: () => {}} as any,
  );
  const gemCalls = fs.readFileSync(gemCallsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const gemNew = gemCalls.find((c) => c.method === 'session/new');
  assert.ok(gemNew, 'Gemini session/new must be called');
  const gemAppend: string = gemNew.params?._meta?.antigravity?.systemPrompt?.append || '';
  assert.match(gemAppend, /SHARED_RULE_MARKER/);
  assert.match(gemAppend, /GEMINI_RULE_MARKER/);
  assert.match(gemAppend, /DEPLOY_SKILL_DESC_MARKER/);
  assert.doesNotMatch(gemAppend, /CODEX_RULE_MARKER/);
  assert.doesNotMatch(gemAppend, /CLAUDE_RULE_MARKER/);
  assert.doesNotMatch(gemAppend, /spawn_agent/);
  assert.ok(geminiNativePath({path: gemProfileDir}, gemSid));

  // --- 3. CodexAgent delivery via developerInstructions (fresh start) + thread/inject_items (resumed update) ---
  const codexStubDir = path.join(dir, 'codex-stub');
  const codexProfileDir = path.join(fx.cfg.userRoot, '.codex');
  fs.mkdirSync(codexStubDir, {recursive: true});
  fs.mkdirSync(codexProfileDir, {recursive: true});
  const codexCallsFile = path.join(dir, 'codex-calls.jsonl');
  const codexThreadId = randomUUID();
  const codexSessionPath = path.join(codexProfileDir, 'sessions', '2026', '11', '30', `rollout-2026-11-30-${codexThreadId}.jsonl`);
  fs.mkdirSync(path.dirname(codexSessionPath), {recursive: true});
  fs.writeFileSync(codexSessionPath, JSON.stringify({type: 'session_meta', payload: {id: codexThreadId}}) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(codexStubDir, 'app-server'),
    String.raw`
      const fs = require('node:fs');
      const rl = require('node:readline').createInterface({input: process.stdin});
      const out = v => process.stdout.write(JSON.stringify(v) + '\n');
      const callsFile = ${JSON.stringify(codexCallsFile)};
      const threadId = ${JSON.stringify(codexThreadId)};
      const sessionPath = ${JSON.stringify(codexSessionPath)};
      let turns = 0;
      rl.on('line', line => {
        const q = JSON.parse(line);
        fs.appendFileSync(callsFile, JSON.stringify(q) + '\n');
        if (q.id === undefined) return;
        if (q.method === 'initialize') return out({id: q.id, result: {userAgent: 'stub/0.163.0 (Windows)'}});
        if (q.method === 'thread/start' || q.method === 'thread/resume') {
          return out({id: q.id, result: {thread: {id: threadId, path: sessionPath, status: {type: 'idle'}, parentThreadId: null}, model: ''}});
        }
        if (q.method === 'thread/inject_items') return out({id: q.id, result: {}});
        if (q.method === 'turn/start') {
          turns++;
          const tid = 'turn-' + turns;
          out({id: q.id, result: {turn: {id: tid}}});
          out({method: 'turn/completed', params: {threadId, turn: {id: tid, status: 'completed'}}});
          return;
        }
        return out({id: q.id, result: {}});
      }).on('close', () => process.exit(0));
    `,
    'utf8',
  );

  // Fresh Codex start
  const codexConv1: any = {
    id: randomUUID(),
    title: 'Lead',
    project: fx.projectId,
    entity: 'Lead',
    entityId: fx.entityId,
    cwd: codexStubDir,
    engine: 'codex',
    profile: '.codex',
    model: '',
    effort: 'medium',
    bootstrap: 'BOOTSTRAP_CODEX',
    task: '',
    autoContinue: false,
    nativeId: null,
    harnessContext: prepareHarnessPromptContext(
      fx.cfg,
      {engine: 'codex', project: fx.projectId, entity: 'Lead', entityId: fx.entityId},
      fx.spec,
    ),
  };
  const codexAgent1 = new CodexAgent({...fx.cfg, codex: process.execPath, codexRpcTimeoutMs: 5000});
  t.after(async () => { await codexAgent1.close(); });
  await codexAgent1.start(
    codexConv1,
    {id: '.codex', engine: 'codex', path: codexProfileDir} as any,
    {event: () => {}, request: () => {}, exit: () => {}} as any,
  );
  await codexAgent1.send({id: randomUUID(), conversationId: codexConv1.id, text: 'first turn', attachments: []} as any, []);
  await codexAgent1.close();

  const callsAfterStart = fs.readFileSync(codexCallsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const threadStart = callsAfterStart.find((c) => c.method === 'thread/start');
  assert.ok(threadStart, 'Codex thread/start must be called');
  // 107-P1-05: thread/start MUST omit developerInstructions so config.toml profile instructions are preserved
  assert.equal(Object.hasOwn(threadStart.params || {}, 'developerInstructions'), false);
  const firstInject = callsAfterStart.find((c) => c.method === 'thread/inject_items');
  assert.ok(firstInject, 'Fresh Codex thread must inject workspace + Harness v2 via thread/inject_items before turn 1');
  const codexDevInstr: string = firstInject.params?.items?.[0]?.content?.[0]?.text || '';
  assert.match(codexDevInstr, /spawn_agent/);
  assert.match(codexDevInstr, /SHARED_RULE_MARKER/);
  assert.match(codexDevInstr, /CODEX_RULE_MARKER/);
  assert.match(codexDevInstr, /DEPLOY_SKILL_DESC_MARKER/);
  assert.doesNotMatch(codexDevInstr, /CLAUDE_RULE_MARKER/);
  assert.doesNotMatch(codexDevInstr, /GEMINI_RULE_MARKER/);

  // Now edit rules (add hot rule) and resume the same Codex thread -> must deliver updated rules via thread/inject_items!
  createRule(gRoot, 'global', {
    id: 'codex-hot-update',
    title: 'Hot Update Rule',
    engines: ['codex'],
    order: 50,
    body: 'CODEX_HOT_UPDATE_MARKER',
  });
  const codexEvents2: Array<{method: string; params: any}> = [];
  const codexConv2: any = {
    ...codexConv1,
    nativeId: codexThreadId,
    harnessContext: prepareHarnessPromptContext(
      fx.cfg,
      {engine: 'codex', project: fx.projectId, entity: 'Lead', entityId: fx.entityId},
      fx.spec,
    ),
  };
  const codexAgent2 = new CodexAgent({...fx.cfg, codex: process.execPath, codexRpcTimeoutMs: 5000});
  t.after(async () => { await codexAgent2.close(); });
  await codexAgent2.start(
    codexConv2,
    {id: '.codex', engine: 'codex', path: codexProfileDir} as any,
    {event: (method: string, params: any) => codexEvents2.push({method, params}), request: () => {}, exit: () => {}} as any,
  );
  await codexAgent2.send({id: randomUUID(), conversationId: codexConv2.id, text: 'second turn', attachments: []} as any, []);
  await codexAgent2.close();

  const callsAfterResume = fs.readFileSync(codexCallsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const resumeCall = callsAfterResume.find((c) => c.method === 'thread/resume');
  assert.ok(resumeCall);
  assert.equal(Object.hasOwn(resumeCall.params || {}, 'developerInstructions'), false);
  const injectCalls = callsAfterResume.filter((c) => c.method === 'thread/inject_items');
  assert.equal(injectCalls.length, 2, 'Should inject once for turn 1 and once for updated turn 2');
  const injectedText: string = injectCalls[1].params?.items?.[0]?.content?.[0]?.text || '';
  assert.match(injectedText, /CODEX_HOT_UPDATE_MARKER/);
  const deliveryEv = codexEvents2.find((e) => e.method === 'harness/instructionDelivery');
  assert.ok(deliveryEv, 'Codex must emit harness/instructionDelivery event');
  assert.equal(deliveryEv!.params.state, 'accepted');
  assert.ok(deliveryEv!.params.activeRuleIds.includes('global:codex-hot-update'));

  // --- 3b. CodexAgent with config/read known native base (107-V2-P1-02 compaction-safe composition) ---
  const codexKnownStubDir = path.join(dir, 'codex-known-stub');
  const codexKnownProfileDir = path.join(fx.cfg.userRoot, '.codex-known');
  fs.mkdirSync(codexKnownStubDir, {recursive: true});
  fs.mkdirSync(codexKnownProfileDir, {recursive: true});
  const codexKnownCalls = path.join(dir, 'codex-known-calls.jsonl');
  const codexKnownTid = randomUUID();
  const codexKnownPath = path.join(codexKnownProfileDir, 'sessions', '2026', '11', '30', `rollout-2026-11-30-${codexKnownTid}.jsonl`);
  fs.mkdirSync(path.dirname(codexKnownPath), {recursive: true});
  fs.writeFileSync(codexKnownPath, JSON.stringify({type: 'session_meta', payload: {id: codexKnownTid}}) + '\n', 'utf8');
  fs.writeFileSync(
    path.join(codexKnownStubDir, 'app-server'),
    String.raw`
      const fs = require('node:fs');
      const rl = require('node:readline').createInterface({input: process.stdin});
      const out = v => process.stdout.write(JSON.stringify(v) + '\n');
      const callsFile = ${JSON.stringify(codexKnownCalls)};
      const threadId = ${JSON.stringify(codexKnownTid)};
      const sessionPath = ${JSON.stringify(codexKnownPath)};
      let turns = 0;
      rl.on('line', line => {
        const q = JSON.parse(line);
        fs.appendFileSync(callsFile, JSON.stringify(q) + '\n');
        if (q.id === undefined) return;
        if (q.method === 'initialize') return out({id: q.id, result: {userAgent: 'stub/0.166.0 (Windows)'}});
        if (q.method === 'config/read') return out({id: q.id, result: {config: {developer_instructions: 'NATIVE_PROFILE_KNOWN_BASE'}}});
        if (q.method === 'thread/start' || q.method === 'thread/resume') {
          return out({id: q.id, result: {thread: {id: threadId, path: sessionPath, status: {type: 'idle'}, parentThreadId: null}, model: ''}});
        }
        if (q.method === 'thread/inject_items') return out({id: q.id, result: {}});
        if (q.method === 'turn/start') {
          turns++;
          const tid = 'kturn-' + turns;
          out({id: q.id, result: {turn: {id: tid}}});
          out({method: 'turn/completed', params: {threadId, turn: {id: tid, status: 'completed'}}});
          return;
        }
        return out({id: q.id, result: {}});
      }).on('close', () => process.exit(0));
    `,
    'utf8',
  );
  const codexKnownConv: any = {
    ...codexConv1,
    id: randomUUID(),
    cwd: codexKnownStubDir,
    profile: '.codex-known',
    nativeId: null,
    harnessContext: prepareHarnessPromptContext(
      fx.cfg,
      {engine: 'codex', project: fx.projectId, entity: 'Lead', entityId: fx.entityId},
      fx.spec,
    ),
  };
  const codexKnownAgent = new CodexAgent({...fx.cfg, codex: process.execPath, codexRpcTimeoutMs: 5000});
  t.after(async () => { await codexKnownAgent.close(); });
  await codexKnownAgent.start(
    codexKnownConv,
    {id: '.codex-known', engine: 'codex', path: codexKnownProfileDir} as any,
    {event: () => {}, request: () => {}, exit: () => {}} as any,
  );
  await codexKnownAgent.send({id: randomUUID(), conversationId: codexKnownConv.id, text: 'known turn 1', attachments: []} as any, []);
  await codexKnownAgent.close();

  const knownCalls = fs.readFileSync(codexKnownCalls, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const knownStart = knownCalls.find((c) => c.method === 'thread/start');
  assert.ok(knownStart);
  assert.match(knownStart.params?.developerInstructions || '', /NATIVE_PROFILE_KNOWN_BASE/);
  assert.match(knownStart.params?.developerInstructions || '', /CODEX_RULE_MARKER/);
  assert.match(knownStart.params?.developerInstructions || '', /BOOTSTRAP_CODEX/);
  assert.equal(knownCalls.filter((c) => c.method === 'thread/inject_items').length, 0, 'Fresh known-base start should not duplicate inject on Turn 1');
});

test('SEQ107-7 (107-P1-01, 107-P2-03, 107-V3-P1-01, 107-V4-P1-01 & 107-V4-P2-01): SKILL.md preserves all YAML 1.1/1.2 metadata, TSV/Makefile tabs, binary strings, |+ newlines, scalar cohavero & description: >- under PyYAML and fails closed on unsupported YAML', (t) => {
  const dir = mkTemp('seq107-yaml-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); } catch {}
  });
  const scopeRoot = path.join(dir, '.cohavero');
  const pythonExe = fs.existsSync('C:\\Program Files\\Python314\\python.exe')
    ? 'C:\\Program Files\\Python314\\python.exe'
    : 'python';

  const parseFrontmatterWithPyYaml = (filePath: string): Record<string, any> => {
    const py = [
      'import json, sys, yaml',
      'text = open(sys.argv[1], encoding="utf-8").read()',
      'parts = text.split("---", 2)',
      'data = yaml.safe_load(parts[1])',
      'print(json.dumps(data, ensure_ascii=False))',
    ].join('\n');
    const out = execFileSync(pythonExe, ['-B', '-X', 'utf8', '-c', py, filePath], {encoding: 'utf8'});
    return JSON.parse(out.trim());
  };

  const cases: Array<{
    name: string;
    raw: string;
    expectedMeta: Record<string, any>;
    expectedExtra?: Record<string, any>;
    stringOnly?: boolean;
    expectLegacyMigrated?: boolean;
    verifyTsvDictReader?: boolean;
  }> = [
    {
      name: 'block-tsv-leading-tab',
      raw: [
        '---',
        'name: block-tsv-leading-tab',
        'description: TSV sample with leading tab in empty first column (107-V4-P1-01)',
        'metadata:',
        '  sample: |',
        '    user_id\tquantity',
        '    \t12',
        '---',
        '',
        'TSV body',
        '',
      ].join('\n'),
      expectedMeta: {sample: 'user_id\tquantity\n\t12\n'},
      stringOnly: true,
      verifyTsvDictReader: true,
    },
    {
      name: 'flow-binary-masks',
      raw: [
        '---',
        'name: flow-binary-masks',
        'description: Binary string masks must remain strings in YAML 1.1 PyYAML (107-V4-P1-01)',
        'metadata: {register-mask: "0b00101100", offset: "0b00000101", mode: "0755", clock: "12:34:56"}',
        '---',
        '',
        'Masks body',
        '',
      ].join('\n'),
      expectedMeta: {'register-mask': '0b00101100', offset: '0b00000101', mode: '0755', clock: '12:34:56'},
      stringOnly: true,
    },
    {
      name: 'block-makefile-tab',
      raw: [
        '---',
        'name: block-makefile-tab',
        'description: Makefile recipe with mandatory leading tab (107-V4-P1-01)',
        'metadata:',
        '  build-example: |',
        '    release:',
        '    \tmake release',
        '---',
        '',
        'Makefile body',
        '',
      ].join('\n'),
      expectedMeta: {'build-example': 'release:\n\tmake release\n'},
      stringOnly: true,
    },
    {
      name: 'block-scalar-cohavero',
      raw: [
        '---',
        'name: block-scalar-cohavero',
        'description: External scalar field named cohavero must survive save (107-V4-P1-01)',
        'metadata:',
        '  cohavero: catalog-vendor-2026',
        '  author: Alice',
        '---',
        '',
        'Scalar cohavero body',
        '',
      ].join('\n'),
      expectedMeta: {cohavero: 'catalog-vendor-2026', author: 'Alice'},
      stringOnly: true,
    },
    {
      name: 'block-keep-chomp-plus',
      raw: [
        '---',
        'name: block-keep-chomp-plus',
        'description: Keep-chomp |+ preserves all three trailing newlines inside metadata and at EOF (107-V4-P1-01)',
        'metadata:',
        '  notes: |+',
        '    hello',
        '',
        '',
        'z-tail: |+',
        '  tail',
        '',
        '',
        '---',
        '',
        'Keep chomp body',
        '',
      ].join('\n'),
      expectedMeta: {notes: 'hello\n\n\n'},
      expectedExtra: {'z-tail': 'tail\n\n\n'},
      stringOnly: true,
    },
    {
      name: 'desc-folded-list',
      raw: [
        '---',
        'name: desc-folded-list',
        'description: >-',
        '  Overview:',
        '    - first item',
        '    - second item',
        '  Closing note.',
        'metadata:',
        '  author: Alice',
        '---',
        '',
        'Folded description body',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice'},
      stringOnly: true,
    },
    {
      name: 'legacy-cohavero-migration',
      raw: [
        '---',
        'name: legacy-cohavero-migration',
        'description: Legacy nested cohavero settings map migrates cleanly to flat cohavero_* strings',
        'metadata:',
        '  author: Alice',
        '  cohavero:',
        '    enabled: false',
        '    engines: [codex]',
        '    locked: true',
        '---',
        '',
        'Legacy migration body',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice'},
      stringOnly: true,
      expectLegacyMigrated: true,
    },
    {
      name: 'flow-inline',
      raw: [
        '---',
        'name: flow-inline',
        'description: Inline flow metadata skill',
        'license: MIT',
        'allowed-tools: Read Grep',
        'metadata: {author: Alice, edition: "2026", tag: "a, b: c"}',
        '---',
        '',
        'Original body',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice', edition: '2026', tag: 'a, b: c'},
      stringOnly: true,
    },
    {
      name: 'flow-inline-comment',
      raw: [
        '---',
        'name: flow-inline-comment',
        'description: Inline flow metadata with trailing YAML comment (107-V2-P1-01)',
        'license: Apache-2.0',
        'allowed-tools: Read',
        'metadata: {author: Alice, edition: "2026"} # Maintainer information',
        '---',
        '',
        'Original body with comment',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice', edition: '2026'},
      stringOnly: true,
    },
    {
      name: 'quoted-metadata-double',
      raw: [
        '---',
        '"name": quoted-metadata-double',
        '"description": "Double-quoted top-level keys (107-V3-P1-01)" # desc comment',
        '"license": MIT',
        'allowed-tools: Read',
        '"metadata": {author: Alice, edition: "2026"} # Maintainer information',
        '---',
        '',
        'Original body quoted double',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice', edition: '2026'},
      stringOnly: true,
    },
    {
      name: 'quoted-metadata-single',
      raw: [
        '---',
        "'name': quoted-metadata-single",
        "'description': 'Single-quoted top-level keys'",
        "'license': BSD-3-Clause",
        "'metadata': {author: Alice, edition: \"2026\"} # single quoted",
        '---',
        '',
        'Original body quoted single',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice', edition: '2026'},
      stringOnly: true,
    },
    {
      name: 'flow-apostrophe-plain',
      raw: [
        '---',
        'name: flow-apostrophe-plain',
        'description: Plain scalar with apostrophe in flow mapping (107-V3-P1-01)',
        "metadata: {author: Pat O'Connor, edition: \"2026\"}",
        '---',
        '',
        'Original body apostrophe',
        '',
      ].join('\n'),
      expectedMeta: {author: "Pat O'Connor", edition: '2026'},
      stringOnly: true,
    },
    {
      name: 'flow-midscalar-quotes',
      raw: [
        '---',
        'name: flow-midscalar-quotes',
        'description: Mid-scalar quotes, apostrophes, YAML 1.1 lookalike strings, hashes and URLs',
        'metadata: {author: Pat \'The Boss\' O\'Connor, u1: Pat \'unfinished, u2: Bob "unfinished, note: don\'t panic, lang: C#, url: https://example.com/a:b, flag: "on", day: "2026-11-30"} # trailing',
        '---',
        '',
        'Body midscalar',
        '',
      ].join('\n'),
      expectedMeta: {
        author: "Pat 'The Boss' O'Connor",
        u1: "Pat 'unfinished",
        u2: 'Bob "unfinished',
        note: "don't panic",
        lang: 'C#',
        url: 'https://example.com/a:b',
        flag: 'on',
        day: '2026-11-30',
      },
      stringOnly: true,
    },
    {
      name: 'flow-quoted-keys',
      raw: [
        '---',
        'name: flow-quoted-keys',
        'description: Quoted keys and escaped values inside flow mapping',
        'metadata: {"author": \'O\'\'Brien\', \'edition\': "2026", "org:team": "Core \\"Ops\\""}',
        '---',
        '',
        'Body quoted keys',
        '',
      ].join('\n'),
      expectedMeta: {author: "O'Brien", edition: '2026', 'org:team': 'Core "Ops"'},
      stringOnly: true,
    },
    {
      name: 'flow-hash-in-values',
      raw: [
        '---',
        'name: flow-hash-in-values',
        'description: Flow metadata with hash in quoted and unquoted values plus comment',
        'metadata: {author: "Alice #1", lang: C#, edition: "2026"} # trailing note',
        '---',
        '',
        'Body',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice #1', lang: 'C#', edition: '2026'},
      stringOnly: true,
    },
    {
      name: 'flow-multiline',
      raw: [
        '---',
        'name: flow-multiline',
        'description: Multiline flow metadata skill with comments and apostrophes',
        'metadata: { # start',
        '  author: "Pat',
        '    O\'Connor", # multiline quoted',
        '  # full comment line',
        "  lead: Pat O'Connor, # plain apostrophe",
        '  edition: "2027",',
        '} # end',
        '---',
        '',
        'Original body 2',
        '',
      ].join('\n'),
      expectedMeta: {author: "Pat O'Connor", lead: "Pat O'Connor", edition: '2027'},
      stringOnly: true,
    },
    {
      name: 'flow-next-line',
      raw: [
        '---',
        'name: flow-next-line',
        'description: Flow mapping starting on indented next line',
        'metadata:',
        "  {author: Pat O'Connor, edition: \"2026\"} # indented flow",
        '---',
        '',
        'Body next line flow',
        '',
      ].join('\n'),
      expectedMeta: {author: "Pat O'Connor", edition: '2026'},
      stringOnly: true,
    },
    {
      name: 'block-four-spaces',
      raw: [
        '---',
        'name: block-four-spaces',
        'description: Four-space indented metadata skill with comments and apostrophes',
        'metadata: # block header comment',
        '    # indented comment',
        "    author: Pat O'Connor # inline note",
        '    version: "3.0"',
        '---',
        '',
        'Original body 3',
        '',
      ].join('\n'),
      expectedMeta: {author: "Pat O'Connor", version: '3.0'},
      stringOnly: true,
    },
    {
      name: 'block-quoted-and-literal',
      raw: [
        '---',
        'name: block-quoted-and-literal',
        'description: Block metadata with quoted keys and literal multiline scalar containing blank line',
        'metadata:',
        '  "author": \'O\'\'Brien\'',
        '  \'edition\': "2026"',
        '  notes: |',
        '    Line 1',
        '',
        '    Line 3',
        '---',
        '',
        'Body block literal',
        '',
      ].join('\n'),
      expectedMeta: {author: "O'Brien", edition: '2026', notes: 'Line 1\n\nLine 3\n'},
      stringOnly: true,
    },
    {
      name: 'flow-empty',
      raw: [
        '---',
        'name: flow-empty',
        'description: Empty flow metadata',
        'metadata: {} # empty',
        '---',
        '',
        'Body empty flow',
        '',
      ].join('\n'),
      expectedMeta: {},
      stringOnly: true,
    },
    {
      name: 'flow-primitives-and-nested',
      raw: [
        '---',
        'name: flow-primitives-and-nested',
        'description: Flow metadata with unquoted YAML primitives & nested structures preserved identically',
        "metadata: {author: Pat O'Connor, year: 2026, active: true, nested: {a: 1, b: [2, 3]}}",
        '---',
        '',
        'Body primitives',
        '',
      ].join('\n'),
      expectedMeta: {author: "Pat O'Connor", year: 2026, active: true, nested: {a: 1, b: [2, 3]}},
      stringOnly: false,
    },
    {
      name: 'defined-merge-and-alias',
      raw: [
        '---',
        'name: defined-merge-and-alias',
        'description: Defined merge key and alias inside block metadata preserved cleanly',
        'x-base: &base',
        '  author: Alice',
        'metadata:',
        '  <<: *base',
        '  edition: "2026"',
        '---',
        '',
        'Merge body',
        '',
      ].join('\n'),
      expectedMeta: {author: 'Alice', edition: '2026'},
      stringOnly: true,
    },
    {
      name: 'legacy-cohavero-flow-migration',
      raw: [
        '---',
        'name: legacy-cohavero-flow-migration',
        'description: Legacy flow cohavero map migrates cleanly without touching external keys',
        'metadata: {item: 1E3, cohavero: {enabled: false, engines: [codex]}}',
        '---',
        '',
        'Legacy flow body',
        '',
      ].join('\n'),
      expectedMeta: {item: '1E3'},
      stringOnly: true,
      expectLegacyMigrated: true,
    },
    {
      name: 'v5-sku-1e3',
      raw: [
        '---',
        'name: v5-sku-1e3',
        'description: Unquoted SKU 1E3 must remain exact string 1E3 (107-V5-P1-01)',
        'metadata: {item: 1E3}',
        '---',
        '',
        'SKU body',
        '',
      ].join('\n'),
      expectedMeta: {item: '1E3'},
      stringOnly: true,
    },
    {
      name: 'v6-nel-unicode-and-multiline-flow',
      raw: [
        '---',
        'name: v6-nel-unicode-and-multiline-flow',
        'description: Quoted NEL \\u0085 escape and multiline flow without trailing comma',
        'metadata: {',
        '  uni: "line\\u2028sep\\u0085next",',
        "  author: Pat O'Connor # inline note without trailing comma",
        '}',
        '---',
        '',
        'NEL body',
        '',
      ].join('\n'),
      expectedMeta: {uni: 'line\u2028sep\u0085next', author: "Pat O'Connor"},
      stringOnly: true,
    },
    {
      name: 'v6-null-meta-with-comment',
      raw: [
        '---',
        'name: v6-null-meta-with-comment',
        'description: Null metadata header with comment survives intact',
        'metadata: ~ # metadata comment',
        'license: MIT',
        '---',
        '',
        'Null meta body',
        '',
      ].join('\n'),
      expectedMeta: {},
      stringOnly: true,
    },
  ];

  for (const tc of cases) {
    const skillDir = path.join(scopeRoot, 'skills', tc.name);
    fs.mkdirSync(skillDir, {recursive: true});
    const filePath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(filePath, tc.raw, 'utf8');
    const before = parseFrontmatterWithPyYaml(filePath);

    const readCol = readScopeCollection(scopeRoot, 'global');
    const loaded = readCol.skills.find((s) => s.name === tc.name);
    assert.ok(loaded, `Skill ${tc.name} must load`);
    assert.equal(loaded!.description, before.description.trim(), `${tc.name}: description must parse identically to PyYAML`);

    const saved = updateSkill(scopeRoot, 'global', tc.name, {
      description: loaded!.description,
      enabled: true,
      engines: ['codex', 'claude'],
      locked: false,
      body: 'Edited body for ' + tc.name,
      expectedHash: loaded!.hash,
    });
    assert.deepEqual(saved.engines, ['codex', 'claude']);

    // Also verify a SECOND consecutive save keeps everything identical (idempotency)
    const saved2 = updateSkill(scopeRoot, 'global', tc.name, {
      description: saved.description,
      enabled: true,
      engines: ['codex', 'claude'],
      locked: false,
      body: 'Edited body #2 for ' + tc.name,
      expectedHash: saved.hash,
    });
    assert.deepEqual(saved2.engines, ['codex', 'claude']);

    const after = parseFrontmatterWithPyYaml(filePath);
    assert.equal(after.description, before.description, `${tc.name}: untouched description must match PyYAML identically`);
    for (const [k, v] of Object.entries(tc.expectedMeta)) {
      assert.deepEqual(before.metadata[k], v, `${tc.name}: fixture sanity for "${k}"`);
      assert.deepEqual(after.metadata[k], v, `${tc.name}: external metadata key "${k}" must survive save identically`);
      assert.equal(typeof after.metadata[k], typeof before.metadata[k], `${tc.name}: type of metadata.${k} must stay identical`);
    }
    if (tc.expectedExtra) {
      for (const [k, v] of Object.entries(tc.expectedExtra)) {
        assert.deepEqual(before[k], v);
        assert.deepEqual(after[k], v, `${tc.name}: extra key "${k}" must survive save identically`);
      }
    }
    if (tc.verifyTsvDictReader) {
      const pyCsv = [
        'import csv, io, json, sys, yaml',
        't = open(sys.argv[1], encoding="utf-8").read()',
        'sample = yaml.safe_load(t.split("---", 2)[1])["metadata"]["sample"]',
        'print(json.dumps(list(csv.DictReader(io.StringIO(sample), delimiter="\\t"))))',
      ].join('\n');
      const rows = JSON.parse(execFileSync(pythonExe, ['-B', '-c', pyCsv, filePath], {encoding: 'utf8'}).trim());
      assert.deepEqual(rows, [{user_id: '', quantity: '12'}], 'TSV csv.DictReader must keep empty user_id and quantity=12');
    }
    if (before.license) assert.equal(after.license, before.license);
    if (before['allowed-tools']) assert.equal(after['allowed-tools'], before['allowed-tools']);

    if (tc.stringOnly) {
      // 107-P2-03: Every value in metadata must strictly be a string per agentskills.io spec
      for (const [k, v] of Object.entries(after.metadata)) {
        assert.equal(typeof v, 'string', `${tc.name}: metadata.${k} must be a string, got ${typeof v}`);
      }
    }
    assert.equal(after.metadata.cohavero_enabled, 'true');
    assert.equal(after.metadata.cohavero_engines, 'codex,claude');
    assert.equal(after.metadata.cohavero_locked, 'false');
    if (tc.expectLegacyMigrated) {
      assert.equal('cohavero' in after.metadata, false, 'Legacy cohavero settings map must be migrated out');
    }
  }

  // 107-V5-P1-01 exact consumer verification: 64-bit integer ID, SKU 1E3 SQLite catalog lookup,
  // microsecond timestamp, UTC midnight datetime type, and !!set / !!omap / !!binary tags under PyYAML 6.0.3.
  const v5SkillDir = path.join(scopeRoot, 'skills', 'v5-precision-catalog');
  fs.mkdirSync(v5SkillDir, {recursive: true});
  const v5File = path.join(v5SkillDir, 'SKILL.md');
  fs.writeFileSync(
    v5File,
    [
      '---',
      'name: v5-precision-catalog',
      'description: Exact 64-bit ID, SKU 1E3, microsecond & UTC midnight timestamps, and YAML tags',
      'x-registry: {artifact_id: 1234567890123456789}',
      'x-release-micro: 2026-11-30T13:24:56.123456Z',
      'x-release-midnight: 2026-11-30T00:00:00Z',
      'x-release-offset: 2026-11-30T00:00:00.654321+05:30',
      'x-set: !!set {a: null, b: null}',
      'x-omap: !!omap [one: 1, two: 2]',
      'metadata:',
      '  publisher: acme',
      '  item: 1E3',
      '---',
      '',
      'Catalog body',
      '',
    ].join('\n'),
    'utf8',
  );
  const v5Loaded = readScopeCollection(scopeRoot, 'global').skills.find((s) => s.name === 'v5-precision-catalog');
  assert.ok(v5Loaded);
  const v5Saved1 = updateSkill(scopeRoot, 'global', 'v5-precision-catalog', {
    description: v5Loaded!.description,
    enabled: true,
    engines: ['codex'],
    locked: false,
    body: 'Catalog body saved once',
    expectedHash: v5Loaded!.hash,
  });
  updateSkill(scopeRoot, 'global', 'v5-precision-catalog', {
    description: v5Saved1.description,
    enabled: true,
    engines: ['codex', 'gemini'],
    locked: true,
    body: 'Catalog body saved twice',
    expectedHash: v5Saved1.hash,
  });
  const pyV5Check = [
    'import datetime, sqlite3, sys, yaml',
    'data = yaml.safe_load(open(sys.argv[1], encoding="utf-8").read().split("---", 2)[1])',
    'assert data["metadata"]["item"] == "1E3" and type(data["metadata"]["item"]) is str, data["metadata"]',
    'assert data["x-registry"]["artifact_id"] == 1234567890123456789 and type(data["x-registry"]["artifact_id"]) is int, data["x-registry"]',
    'mt = data["x-release-micro"]',
    'assert isinstance(mt, datetime.datetime) and mt.microsecond == 123456 and mt.tzinfo is not None, repr(mt)',
    'mn = data["x-release-midnight"]',
    'assert type(mn) is datetime.datetime and mn.hour == 0 and mn.minute == 0 and mn.second == 0 and mn.tzinfo is not None, repr(mn)',
    'mo = data["x-release-offset"]',
    'assert type(mo) is datetime.datetime and mo.microsecond == 654321 and mo.utcoffset() == datetime.timedelta(hours=5, minutes=30), repr(mo)',
    'assert data["x-set"] == {"a", "b"} and data["x-omap"] == [("one", 1), ("two", 2)]',
    'conn = sqlite3.connect(":memory:")',
    'conn.execute("CREATE TABLE items (artifact_id INTEGER PRIMARY KEY, sku TEXT NOT NULL)")',
    'conn.execute("INSERT INTO items VALUES (?, ?)", (1234567890123456789, "1E3"))',
    'assert len(conn.execute("SELECT * FROM items WHERE sku = ?", (data["metadata"]["item"],)).fetchall()) == 1',
    'assert len(conn.execute("SELECT * FROM items WHERE artifact_id = ?", (data["x-registry"]["artifact_id"],)).fetchall()) == 1',
    'assert data["metadata"]["cohavero_engines"] == "codex,gemini" and data["metadata"]["cohavero_locked"] == "true"',
    'print("V5_SQLITE_AND_DATETIME_OK")',
  ].join('\n');
  const v5CheckOut = execFileSync(pythonExe, ['-B', '-c', pyV5Check, v5File], {encoding: 'utf8'}).trim();
  assert.equal(v5CheckOut, 'V5_SQLITE_AND_DATETIME_OK');

  // 107-V6-P2-01: Windows CRLF line endings must be preserved verbatim on save (zero CRLF->LF normalization)
  const crlfDir = path.join(scopeRoot, 'skills', 'v6-crlf-recipe');
  fs.mkdirSync(crlfDir, {recursive: true});
  const crlfFile = path.join(crlfDir, 'SKILL.md');
  const crlfOriginal = [
    '---',
    'name: v6-crlf-recipe',
    'description: Windows CRLF skill with Makefile recipe',
    'metadata:',
    '  recipe: |',
    '    release:',
    '    \tmake release',
    '  item: 1E3',
    '---',
    '',
    '# CRLF Body',
    'Line 2',
    '',
  ].join('\r\n');
  fs.writeFileSync(crlfFile, crlfOriginal, 'utf8');
  const crlfLoaded = readScopeCollection(scopeRoot, 'global').skills.find((s) => s.name === 'v6-crlf-recipe');
  assert.ok(crlfLoaded);
  updateSkill(scopeRoot, 'global', 'v6-crlf-recipe', {
    description: crlfLoaded!.description,
    enabled: true,
    engines: ['codex'],
    locked: false,
    body: crlfLoaded!.body,
    expectedHash: crlfLoaded!.hash,
  });
  const crlfAfterRaw = fs.readFileSync(crlfFile, 'utf8');
  assert.ok(crlfAfterRaw.includes('\r\n'), 'CRLF file must retain CRLF line endings after save');
  assert.equal(/(?<!\r)\n/.test(crlfAfterRaw), false, 'CRLF file must not introduce bare LF line endings');
  assert.ok(crlfAfterRaw.includes('  recipe: |\r\n    release:\r\n    \tmake release\r\n'), 'Untouched CRLF recipe block bytes must stay intact');
  const crlfParsed = parseFrontmatterWithPyYaml(crlfFile);
  assert.equal(crlfParsed.metadata.recipe, 'release:\n\tmake release\n');
  assert.equal(crlfParsed.metadata.item, '1E3');

  // Top-level << inheriting description/name while explicit metadata exists must save cleanly without losing inherited fields
  const inhDescDir = path.join(scopeRoot, 'skills', 'v6-inherited-desc');
  fs.mkdirSync(inhDescDir, {recursive: true});
  const inhDescFile = path.join(inhDescDir, 'SKILL.md');
  fs.writeFileSync(
    inhDescFile,
    [
      '---',
      'x-defaults: &defaults',
      '  description: Inherited catalog description',
      '<<: *defaults',
      'name: v6-inherited-desc',
      'metadata:',
      '  publisher: Acme',
      '---',
      '',
      'Body',
      '',
    ].join('\n'),
    'utf8',
  );
  const inhDescLoaded = readScopeCollection(scopeRoot, 'global').skills.find((s) => s.name === 'v6-inherited-desc');
  assert.ok(inhDescLoaded);
  assert.equal(inhDescLoaded!.description, 'Inherited catalog description');
  updateSkill(scopeRoot, 'global', 'v6-inherited-desc', {
    description: inhDescLoaded!.description,
    enabled: true,
    engines: 'all',
    locked: false,
    body: 'Body',
    expectedHash: inhDescLoaded!.hash,
  });
  const inhDescAfter = parseFrontmatterWithPyYaml(inhDescFile);
  assert.equal(inhDescAfter.description, 'Inherited catalog description');
  assert.equal(inhDescAfter.metadata.publisher, 'Acme');

  // Fail-closed: unsupported / unsafe YAML frontmatter / metadata syntax MUST refuse save with 409
  // and leave every byte on disk untouched.
  const failClosedCases: Array<{name: string; raw: string; editDescription?: string}> = [
    {
      name: 'merged-top',
      raw: [
        '---',
        'name: merged-top',
        'description: Read the build catalog.',
        'x-defaults: &defaults',
        '  metadata:',
        '    publisher: Acme',
        '    item: SKU-317',
        '<<: *defaults',
        '---',
        '',
        'Body',
        '',
      ].join('\n'),
    },
    {
      name: 'exotic-alias',
      raw: '---\nname: exotic-alias\ndescription: Exotic alias\nx-shared: &shared_meta\n  author: Alice\nmetadata: *shared_meta\n---\n\nBody\n',
    },
    {
      name: 'exotic-meta-anchor',
      raw: '---\nname: exotic-meta-anchor\ndescription: Anchored metadata\nmetadata: &meta_ref\n  author: Alice\ncopy: *meta_ref\n---\n\nBody\n',
    },
    {
      name: 'exotic-unclosed-quote',
      raw: '---\nname: exotic-unclosed-quote\ndescription: Unclosed quote\nmetadata: {author: "Alice}\n---\n\nBody\n',
    },
    {
      name: 'exotic-dup-flow-key',
      raw: '---\nname: exotic-dup-flow-key\ndescription: Duplicate flow key\nmetadata: {author: Alice, "author": Bob}\n---\n\nBody\n',
    },
    {
      name: 'exotic-seq-metadata',
      raw: '---\nname: exotic-seq-metadata\ndescription: Metadata as YAML sequence\nmetadata:\n  - item1\n  - item2\n---\n\nBody\n',
    },
    {
      name: 'exotic-scalar-metadata',
      raw: '---\nname: exotic-scalar-metadata\ndescription: Metadata as plain scalar\nmetadata: not-a-mapping\n---\n\nBody\n',
    },
    {
      name: 'exotic-unresolved-merge',
      raw: '---\nname: exotic-unresolved-merge\ndescription: Unresolved YAML merge alias\nmetadata:\n  <<: *missing_defaults\n  author: Alice\n---\n\nBody\n',
    },
    {
      name: 'exotic-dup-top-metadata',
      raw: '---\nname: exotic-dup-top-metadata\ndescription: Duplicate top-level metadata key\nmetadata:\n  author: Alice\n"metadata":\n  edition: "2026"\n---\n\nBody\n',
    },
    {
      name: 'exotic-unclosed-frontmatter',
      raw: '---\nname: exotic-unclosed-frontmatter\ndescription: Unclosed frontmatter\nmetadata:\n  author: Alice\n...\n\nBody\n',
    },
    {
      name: 'exotic-desc-anchor-edited',
      raw: '---\nname: exotic-desc-anchor-edited\ndescription: &d "Anchored description"\nsummary: *d\nmetadata: {author: Alice}\n---\n\nBody\n',
      editDescription: 'Mutated anchored description',
    },
    {
      name: 'exotic-nonscalar-desc',
      raw: '---\nname: exotic-nonscalar-desc\ndescription:\n  - list-a\n  - list-b\nmetadata: {author: Alice}\n---\n\nBody\n',
    },
  ];

  for (const fc of failClosedCases) {
    const fcDir = path.join(scopeRoot, 'skills', fc.name);
    fs.mkdirSync(fcDir, {recursive: true});
    const fcPath = path.join(fcDir, 'SKILL.md');
    fs.writeFileSync(fcPath, fc.raw, 'utf8');
    const fcSkill = readScopeCollection(scopeRoot, 'global').skills.find((s) => s.name === fc.name);
    assert.ok(fcSkill, `Fail-closed skill ${fc.name} must still list for inspection`);
    assert.throws(
      () =>
        updateSkill(scopeRoot, 'global', fc.name, {
          description: fc.editDescription ?? fcSkill!.description,
          body: 'New body',
          expectedHash: fcSkill!.hash,
        }),
      (e: any) => e instanceof HarnessStorageError && e.status === 409 && e.code === 'unsupported_metadata_yaml',
      `${fc.name}: must fail closed with 409 unsupported_metadata_yaml`,
    );
    assert.equal(fs.readFileSync(fcPath, 'utf8'), fc.raw, `${fc.name}: disk bytes must remain untouched`);
  }
});

test('SEQ107-8 (107-P1-04 & 107-P2-01): Full scopeRoot junction rejection for companion files & dead-PID stale lock recovery', (t) => {
  const dir = mkTemp('seq107-sec-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); } catch {}
  });

  // --- 107-P1-04: Junction on <scopeRoot>/skills and on <scopeRoot>/skills/<name> rejected before disk access ---
  const outsideDir = path.join(dir, 'outside-secret');
  const outsideSkill = path.join(outsideDir, 'escaped-skill');
  fs.mkdirSync(path.join(outsideSkill, 'references'), {recursive: true});
  fs.writeFileSync(path.join(outsideSkill, 'SKILL.md'), '---\nname: escaped-skill\ndescription: outside\n---\n', 'utf8');
  const secretFile = path.join(outsideSkill, 'references', 'secret.md');
  fs.writeFileSync(secretFile, 'ORIGINAL_SECRET_BYTES', 'utf8');

  // Case A: <scopeRootA>/skills is a junction pointing outside
  const scopeRootA = path.join(dir, 'vaultA', '.cohavero');
  fs.mkdirSync(scopeRootA, {recursive: true});
  fs.symlinkSync(outsideDir, path.join(scopeRootA, 'skills'), 'junction');

  assert.throws(
    () => readSkillCompanionFile(scopeRootA, 'escaped-skill', 'references/secret.md'),
    (e: any) => e instanceof HarnessStorageError && e.status === 409 && e.code === 'harness_symlink',
  );
  assert.throws(
    () => saveSkillCompanionFile(scopeRootA, 'escaped-skill', {path: 'references/new.md', content: 'pwn', expectedHash: ABSENT_HASH}),
    (e: any) => e instanceof HarnessStorageError && e.status === 409 && e.code === 'harness_symlink',
  );
  assert.throws(
    () => deleteSkillCompanionFile(scopeRootA, 'escaped-skill', 'references/secret.md'),
    (e: any) => e instanceof HarnessStorageError && e.status === 409 && e.code === 'harness_symlink',
  );
  assert.equal(fs.readFileSync(secretFile, 'utf8'), 'ORIGINAL_SECRET_BYTES');

  // Case B: <scopeRootB>/skills/<name> is a junction pointing outside
  const scopeRootB = path.join(dir, 'vaultB', '.cohavero');
  fs.mkdirSync(path.join(scopeRootB, 'skills'), {recursive: true});
  fs.symlinkSync(outsideSkill, path.join(scopeRootB, 'skills', 'escaped-skill'), 'junction');

  assert.throws(
    () => readSkillCompanionFile(scopeRootB, 'escaped-skill', 'references/secret.md'),
    (e: any) => e instanceof HarnessStorageError && e.status === 409 && e.code === 'harness_symlink',
  );
  assert.throws(
    () => saveSkillCompanionFile(scopeRootB, 'escaped-skill', {path: 'references/new.md', content: 'pwn', expectedHash: ABSENT_HASH}),
    (e: any) => e instanceof HarnessStorageError && e.status === 409 && e.code === 'harness_symlink',
  );
  assert.throws(
    () => deleteSkillCompanionFile(scopeRootB, 'escaped-skill', 'references/secret.md'),
    (e: any) => e instanceof HarnessStorageError && e.status === 409 && e.code === 'harness_symlink',
  );
  assert.equal(fs.readFileSync(secretFile, 'utf8'), 'ORIGINAL_SECRET_BYTES');

  // --- 107-P2-01: Dead-PID lock file is reclaimed automatically; live-PID lock file returns 423 ---
  const scopeRootC = path.join(dir, 'vaultC', '.cohavero');
  const r1 = createRule(scopeRootC, 'global', {id: 'lock-test', title: 'Lock Test', body: 'v1'});
  const lockPath = `${r1.filePath}.lock`;

  // Live PID (current process) -> MUST fail with 423 harness_locked
  fs.writeFileSync(lockPath, JSON.stringify({pid: process.pid, createdAt: Date.now(), token: 'live'}), 'utf8');
  assert.throws(
    () => updateRule(scopeRootC, 'global', 'lock-test', {title: 'Blocked', body: 'v2', expectedHash: r1.hash}),
    (e: any) => e instanceof HarnessStorageError && e.status === 423 && e.code === 'harness_locked',
  );
  fs.unlinkSync(lockPath);

  // Spawn & finish a quick child process to obtain a guaranteed dead PID
  const deadPid = Number(
    execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], {encoding: 'utf8'}).trim(),
  );
  assert.ok(Number.isInteger(deadPid) && deadPid > 0 && deadPid !== process.pid);
  fs.writeFileSync(lockPath, JSON.stringify({pid: deadPid, createdAt: Date.now(), token: 'crashed'}), 'utf8');

  const r2 = updateRule(scopeRootC, 'global', 'lock-test', {title: 'Recovered', body: 'v2', expectedHash: r1.hash});
  assert.equal(r2.title, 'Recovered');
  assert.equal(fs.existsSync(lockPath), false, 'Lock file must be cleaned after successful recovery');
});

test('SEQ107-9 (107-P1-03 & 107-P2-02): Rule edit during active Turn A delivers cleanly before Turn B without interrupting A; cross-engine preview stays isolated', async (t) => {
  const dir = mkTemp('seq107-midturn-');
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 150}); } catch {}
  });
  const fx = createFixtureVault(dir);
  const codexProfileDir = path.join(fx.cfg.userRoot, '.codex');
  fs.mkdirSync(codexProfileDir, {recursive: true});
  fs.writeFileSync(path.join(codexProfileDir, 'auth.json'), '{}', 'utf8');

  // Update Lead.md charter to bind codex_home_profile: .codex and workdir: fx.cwdDir
  const charterText = [
    '---',
    `entity_id: ${fx.entityId}`,
    'entity: Lead',
    'title: Principal Engineer',
    `workdir: ${fx.cwdDir}`,
    'default_engine: codex',
    'codex_home_profile: .codex',
    '---',
    '',
    '**Mandate.** Maintain project Alpha.',
    '',
  ].join('\n');
  fs.writeFileSync(fx.charterPath, charterText, 'utf8');

  const rpcLog = path.join(dir, 'codex-rpc.jsonl');
  const turn1Release = path.join(dir, 'release-turn-1.flag');
  const threadId = randomUUID();
  const rolloutPath = path.join(codexProfileDir, 'sessions', '2026', '11', '30', `rollout-2026-11-30-${threadId}.jsonl`);
  fs.mkdirSync(path.dirname(rolloutPath), {recursive: true});
  fs.writeFileSync(rolloutPath, JSON.stringify({type: 'session_meta', payload: {id: threadId}}) + '\n', 'utf8');

  // Controllable Codex app-server stub placed in fx.cwdDir (codex: process.execPath executes <cwd>/app-server)
  fs.writeFileSync(
    path.join(fx.cwdDir, 'app-server'),
    String.raw`
      const fs = require('node:fs');
      const rl = require('node:readline').createInterface({input: process.stdin});
      const out = v => process.stdout.write(JSON.stringify(v) + '\n');
      const rpcLog = ${JSON.stringify(rpcLog)};
      const releaseFlag = ${JSON.stringify(turn1Release)};
      const threadId = ${JSON.stringify(threadId)};
      const rolloutPath = ${JSON.stringify(rolloutPath)};
      let turns = 0;
      rl.on('line', line => {
        const q = JSON.parse(line);
        fs.appendFileSync(rpcLog, JSON.stringify(q) + '\n');
        if (q.id === undefined) return;
        if (q.method === 'initialize') return out({id: q.id, result: {userAgent: 'stub/0.166.0 (Windows)'}});
        if (q.method === 'thread/start' || q.method === 'thread/resume') {
          return out({id: q.id, result: {thread: {id: threadId, path: rolloutPath, status: {type: 'idle'}, parentThreadId: null}, model: ''}});
        }
        if (q.method === 'thread/inject_items') return out({id: q.id, result: {}});
        if (q.method === 'turn/start') {
          turns++;
          const tid = 'turn-' + turns;
          out({id: q.id, result: {turn: {id: tid}}});
          out({method: 'turn/started', params: {threadId, turn: {id: tid, startedAt: Math.floor(Date.now() / 1000)}}});
          const finish = () => {
            out({method: 'item/completed', params: {threadId, turnId: tid, item: {type: 'agentMessage', id: 'ans-' + turns, text: 'Done ' + turns}}});
            out({method: 'turn/completed', params: {threadId, turn: {id: tid, status: 'completed'}}});
          };
          if (turns === 1) {
            const iv = setInterval(() => {
              if (fs.existsSync(releaseFlag)) { clearInterval(iv); finish(); }
            }, 40);
          } else {
            setTimeout(finish, 30);
          }
          return;
        }
        return out({id: q.id, result: {}});
      }).on('close', () => process.exit(0));
    `,
    'utf8',
  );

  // Seed initial locked global rule REV1
  const gRoot = vaultHarnessRoot(fx.cfg);
  const rev1 = createRule(gRoot, 'global', {
    id: 'mandatory-rule',
    title: 'Mandatory Rule',
    engines: 'all',
    locked: true,
    order: 1,
    body: 'MIDTURN_RULE_REV1_MARKER',
  });

  // Register fixture project UUID in canonical history so testMode:false manager accepts real CodexAgent creation
  const initStore = new Store(path.join(fx.cfg.runtime, 'workspace.sqlite'));
  try {
    updateProjectProjection(initStore.db, loadProjectManifest(fx.projectDir));
  } finally {
    initStore.close();
  }

  const port = await freePort();
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      ...fx.cfg,
      codex: process.execPath,
      managerPort: port,
      port: await freePort(),
      host: '127.0.0.1',
      testMode: false,
      engineUpdatesManaged: false,
      searchDatabasePath: path.join(fx.cfg.runtime, 'search-index.sqlite'),
    }),
  );

  const proc = spawn(process.execPath, ['--import', 'tsx', 'scripts/bootstrap.mjs', 'manager'], {
    cwd: process.cwd(),
    env: {...process.env, AW_CONFIG: cfgPath, AW_OWNED_STDIN: '1'},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stdin.write('OWNED\n');
  t.after(async () => {
    try {
      await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({reason: 'seq107-midturn-done'}),
      });
    } catch {}
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
      proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  });

  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) { healthy = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(healthy, true);

  // Create Codex conversation on Lead
  const convRes = await fetch(`${base}/api/conversations`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      project: fx.projectId,
      entity: 'Lead',
      entityId: fx.entityId,
      cwd: fx.cwdDir,
      engine: 'codex',
      profile: '.codex',
      title: 'Lead Midturn',
    }),
  });
  const convBodyText = await convRes.text();
  assert.equal(convRes.status, 201, `Create conv failed: ${convBodyText}`);
  const conv: any = JSON.parse(convBodyText);

  // Send Turn A
  const msgA = await fetch(`${base}/api/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: randomUUID(), text: 'Turn A'}),
  });
  assert.ok(msgA.status === 201 || msgA.status === 202, `Send Turn A failed (${msgA.status}): ${await msgA.text()}`);

  // Wait until Turn A has actually issued turn/start #1 and conversation is running
  const readRpc = () =>
    fs.existsSync(rpcLog) ? fs.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  for (let i = 0; i < 80; i++) {
    if (readRpc().some((m) => m.method === 'turn/start')) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(readRpc().filter((m) => m.method === 'turn/start').length, 1, 'Turn A must be active');

  // --- 107-P2-02 check while Codex conversation exists with applied Harness context ---
  const codexPrevRes = await fetch(`${base}/api/harness/entities/${fx.entityId}/preview?engine=codex&conversationId=${conv.id}`);
  assert.equal(codexPrevRes.status, 200);
  const codexPrev: any = await codexPrevRes.json();
  assert.ok(codexPrev.appliedHash, 'Same-engine preview must report appliedHash');
  assert.match(codexPrev.layer0Text, /active engine codex/);

  const claudePrevRes = await fetch(`${base}/api/harness/entities/${fx.entityId}/preview?engine=claude&conversationId=${conv.id}`);
  assert.equal(claudePrevRes.status, 200);
  const claudePrev: any = await claudePrevRes.json();
  assert.equal(claudePrev.appliedHash, null, 'Cross-engine preview MUST NOT leak Codex appliedHash');
  assert.match(claudePrev.layer0Text, /active engine claude/, 'Cross-engine preview must regenerate Claude Layer 0 bootstrap');
  assert.doesNotMatch(claudePrev.layer0Text, /active engine codex/);
  assert.doesNotMatch(claudePrev.layer0Text, /account \.codex\b/);

  // --- 107-P1-03: Edit the mandatory rule WHILE Turn A is actively running ---
  const editRes = await fetch(`${base}/api/harness/global/rules/mandatory-rule`, {
    method: 'PUT',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      title: 'Mandatory Rule v2',
      engines: 'all',
      locked: true,
      order: 1,
      body: 'MIDTURN_RULE_REV2_MARKER',
      expectedHash: rev1.hash,
    }),
  });
  assert.equal(editRes.status, 200);

  // Release Turn A so it completes cleanly without interruption
  fs.writeFileSync(turn1Release, 'go', 'utf8');
  for (let i = 0; i < 80; i++) {
    const detail: any = await (await fetch(`${base}/api/conversations/${conv.id}`)).json();
    if (detail.conversation.status !== 'running' && detail.conversation.status !== 'queued') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const afterADetail: any = await (await fetch(`${base}/api/conversations/${conv.id}`)).json();
  assert.notEqual(afterADetail.conversation.status, 'failed', 'Turn A must complete cleanly without interruption');

  // Send Turn B -> MUST deliver REV2 via thread/inject_items exactly once before turn/start #2!
  const msgB = await fetch(`${base}/api/conversations/${conv.id}/messages`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({id: randomUUID(), text: 'Turn B'}),
  });
  assert.ok(msgB.status === 201 || msgB.status === 202, `Send Turn B failed (${msgB.status}): ${await msgB.text()}`);

  for (let i = 0; i < 80; i++) {
    const detail: any = await (await fetch(`${base}/api/conversations/${conv.id}`)).json();
    if (readRpc().filter((m) => m.method === 'turn/start').length >= 2 && detail.conversation.status !== 'running' && detail.conversation.status !== 'queued') break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const finalRpc = readRpc();
  assert.equal(finalRpc.filter((m) => m.method === 'turn/start').length, 2, 'Both Turn A and Turn B must execute');
  assert.equal(finalRpc.filter((m) => m.method === 'turn/interrupt').length, 0, 'Turn A must never be interrupted');
  const injects = finalRpc.filter((m) => m.method === 'thread/inject_items');
  assert.equal(injects.length, 2, 'Must inject once for Turn A (REV1) and once for Turn B (REV2)');
  assert.match(injects[0].params.items[0].content[0].text, /MIDTURN_RULE_REV1_MARKER/);
  assert.doesNotMatch(injects[0].params.items[0].content[0].text, /MIDTURN_RULE_REV2_MARKER/);
  assert.match(injects[1].params.items[0].content[0].text, /MIDTURN_RULE_REV2_MARKER/);
});

test('Worker context uses opt-in rules, engine filters, locked inheritance and a bounded permanent-only index', async t => {
  const {collectWorkerContext} = await import('../src/worker-context-delivery.ts');
  const dir = mkTemp('context-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const fx = createFixtureVault(dir);
  const g = vaultHarnessRoot(fx.cfg);
  const p = projectHarnessRoot(fx.cfg, fx.projectId).harnessRoot;
  const lane = laneHarnessRoot(fx.cfg, fx.spec);
  const chat: any = {project: fx.projectId, entityId: fx.entityId, entity: fx.spec.entity, engine: 'codex'};
  const deliver = (engine: 'codex' | 'gemini') => collectWorkerContext(fx.cfg, chat, engine, {});
  const legacy = createRule(g, 'global', {id: 'legacy', title: 'Legacy', body: 'old body'});
  const src = fs.readFileSync(legacy.filePath, 'utf8').replace('---\n', '---\nextra: keep # preserve\n');
  fs.writeFileSync(legacy.filePath, src);
  const read = readScopeCollection(g, 'global').rules[0];
  assert.equal(read.applyToWorkers, false);
  updateRule(g, 'global', read.id, {...read, expectedHash: read.hash});
  assert.equal(fs.readFileSync(read.filePath, 'utf8'), src);
  const on = updateRule(g, 'global', read.id, {...read, applyToWorkers: true, expectedHash: read.hash});
  assert.equal(on.applyToWorkers, true);
  assert.match(fs.readFileSync(on.filePath, 'utf8'), /extra: keep # preserve/);
  const off = updateRule(g, 'global', on.id, {...on, applyToWorkers: false, expectedHash: on.hash});
  assert.equal(off.applyToWorkers, false);
  createRule(g, 'global', {id: 'knowledge-tree-kb', title: 'KB', body: 'permanent only', applyToWorkers: false});
  createRule(g, 'global', {id: 'locked', title: 'Always', body: 'locked body', locked: true, applyToWorkers: true});
  createRule(g, 'global', {id: 'optional', title: 'Optional', body: 'optional body', applyToWorkers: true});
  createRule(p, 'project', {id: 'specific', title: 'Engine', body: 'specific body', engines: ['codex'], applyToWorkers: true});
  createRule(p, 'project', {id: 'off', title: 'Inactive', body: 'disabled', enabled: false, applyToWorkers: true});
  assert.throws(() => createRule(lane, 'lane', {id: 'one', title: 'Lane', body: 'lane', applyToWorkers: true}));
  assert.throws(() => createRule(g, 'global', {id: 'bad', title: 'Bad', body: 'bad', applyToWorkers: 'true' as any}));
  createRule(lane, 'lane', {id: 'lane', title: 'Lane', body: 'lane-only'});
  savePolicy(p, 'project', {disabledGlobalRuleIds: ['optional', 'locked'], expectedHash: readPolicy(p, 'project').policy.hash});
  assert.equal(deliver('gemini').trim(), '## Always\nlocked body');
  savePolicy(p, 'project', {inheritGlobalRules: false, disabledRuleIds: [], expectedHash: readPolicy(p, 'project').policy.hash});
  assert.equal(deliver('gemini').trim(), '## Always\nlocked body');
  assert.equal(deliver('codex').trim(), '## Always\nlocked body\n\n## Engine\nspecific body');
  const absent = resolveHarnessPreview(fx.cfg, fx.spec, 'codex');
  assert.equal(absent.knowledgeIndex, undefined);
  assert.doesNotMatch(absent.appendText, /CohaveroKnowledgeIndex/);
  const kb = path.join(fx.projectDir, 'KB');
  fs.mkdirSync(kb);
  fs.writeFileSync(path.join(kb, 'INDEX.md'), 'index marker ' + '😀'.repeat(2000));
  const preview = resolveHarnessPreview(fx.cfg, fx.spec, 'codex');
  assert.ok(preview.knowledgeIndex?.truncated);
  assert.ok(preview.knowledgeIndex.chars <= 2000);
  assert.match(preview.appendText, /index marker.*\n\[truncated\]\n<\/CohaveroKnowledgeIndex>/);
  assert.equal(Buffer.from(preview.appendText).toString(), preview.appendText);
  assert.equal(preview.budget.harnessChars, preview.appendText.length);
  assert.match(preview.warnings.join(' '), /INDEX.md.*truncated/);
  assert.match(prepareHarnessPromptContext(fx.cfg, chat, fx.spec)!.appendText, /index marker/);
  assert.doesNotMatch(deliver('codex'), /index marker|permanent only|optional body|lane-only|disabled/);
  createRule(p, 'project', {id: 'big', order: 999, title: 'Big', body: '😀'.repeat(4000), applyToWorkers: true});
  const clipped = deliver('codex').trim();
  assert.ok(clipped.length <= 4000 && Buffer.from(clipped).toString() === clipped);
  assert.match(clipped, /\[truncated\]$/);
  fs.renameSync(kb, kb + '-other');
  fs.symlinkSync(kb + '-other', kb, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = resolveHarnessPreview(fx.cfg, fx.spec, 'codex');
  assert.deepEqual(linked.appendText.includes('index marker'), false);
  assert.match(linked.warnings.join(' '), /INDEX.md was skipped/);
});

test('Explicit skill and KB selection is bounded, read-only and scanned before staging', async t => {
  const {collectWorkerContext} = await import('../src/worker-context-delivery.ts');
  const dir = mkTemp('delivery-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const fx = createFixtureVault(dir);
  const chat: any = {project: fx.projectId, entityId: fx.entityId, entity: fx.spec.entity};
  const kb = path.join(fx.projectDir, 'KB');
  fs.mkdirSync(kb);
  const scratch = path.join(dir, 'scratch');
  fs.mkdirSync(scratch);
  const kbFile = path.join(kb, 'one.md');
  fs.writeFileSync(kbFile, 'kb selection');
  const global = vaultHarnessRoot(fx.cfg);
  const project = projectHarnessRoot(fx.cfg, fx.projectId).harnessRoot;
  const lane = laneHarnessRoot(fx.cfg, fx.spec);
  createSkill(global, 'global', {name: 'build', description: 'build', body: 'global body'});
  createSkill(project, 'project', {name: 'build', description: 'build', body: 'project body'});
  const skill = createSkill(lane, 'lane', {name: 'build', description: 'build', body: 'lane body', engines: ['codex']});
  createSkill(global, 'global', {name: 'shared', description: 'shared', body: 'locked body', locked: true});
  createSkill(lane, 'lane', {name: 'shared', description: 'override', body: 'blocked body'});
  const refs = path.join(skill.skillDir, 'references');
  fs.mkdirSync(refs, {recursive: true});
  fs.writeFileSync(path.join(refs, 'note.md'), 'companion');
  fs.mkdirSync(path.join(skill.skillDir, 'scripts'), {recursive: true});
  fs.writeFileSync(path.join(skill.skillDir, 'scripts', 'read.py'), 'print(1)');
  const request = {skills: ['build', 'shared'], kbRefs: ['one.md']};
  const send = () => collectWorkerContext(fx.cfg, chat, 'codex', request, scratch);
  assert.equal(collectWorkerContext(fx.cfg, chat, 'gemini', {}), '');
  const other = collectWorkerContext(fx.cfg, chat, 'gemini', request);
  assert.match(other, /project body/);
  assert.match(other, /locked body/);
  assert.doesNotMatch(other, /blocked body|lane body|global body/);
  const hidden = 'token=' + 'sample123456789Z';
  fs.writeFileSync(path.join(refs, 'bad.md'), hidden);
  assert.throws(send, e => /potential secret/.test(String(e)) && !String(e).includes(hidden));
  assert.equal(fs.existsSync(path.join(scratch, 'staged-skills')), false);
  fs.unlinkSync(path.join(refs, 'bad.md'));
  fs.writeFileSync(path.join(refs, 'Options.xml'), 'innocuous');
  assert.throws(send, /restricted path/);
  fs.unlinkSync(path.join(refs, 'Options.xml'));
  fs.symlinkSync(kb, path.join(refs, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(send, /unsafe link/);
  fs.unlinkSync(path.join(refs, 'linked'));
  fs.writeFileSync(kbFile, '界'.repeat(5500));
  assert.throws(send, /byte limit/);
  fs.writeFileSync(kbFile, hidden);
  assert.throws(send, /potential secret/);
  fs.writeFileSync(kbFile, 'kb selection');
  const text = send();
  assert.match(text, /lane body/);
  assert.match(text, /companion/);
  assert.match(text, /kb selection/);
  assert.doesNotMatch(text, /CohaveroSkills|global body|blocked body/);
  const staged = path.join(scratch, 'staged-skills', 'build');
  assert.equal(fs.statSync(path.join(staged, 'references', 'note.md')).mode & 0o222, 0);
  assert.equal(fs.readFileSync(path.join(staged, 'scripts', 'read.py'), 'utf8'), 'print(1)');
  createSkill(lane, 'lane', {name: 'large', description: 'large', body: '界'.repeat(4100)});
  assert.throws(() => collectWorkerContext(fx.cfg, chat, 'codex', {skills: ['large']}), /12288/);
  assert.throws(() => collectWorkerContext(fx.cfg, chat, 'codex', {kbRefs: ['missing.md']}), /rejected/);
});

test('G180 missing legacy manifests allow implicit launches but never explicit selection or broken project policy', async t => {
  const {collectWorkerContext} = await import('../src/worker-context-delivery.ts');
  const dir = mkTemp('legacy-context-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const fx = createFixtureVault(dir);
  const chat: any = {project: fx.projectId, entityId: fx.entityId, entity: fx.spec.entity};
  const get = (input = {}) => collectWorkerContext(fx.cfg, chat, 'codex', input);
  const harness = projectHarnessRoot(fx.cfg, fx.projectId).harnessRoot;
  const manifest = path.join(harness, 'project.json');
  fs.renameSync(manifest, manifest + '.saved');
  assert.equal(get(), '');
  assert.throws(() => get({skills: ['missing']}), /context rejected/);
  assert.throws(() => get({kbRefs: ['one.md']}), /context rejected/);
  fs.renameSync(manifest + '.saved', manifest);
  // An unrelated legacy sibling must not mask a valid caller or its policy errors.
  fs.mkdirSync(path.join(fx.cfg.projects, 'Legacy', 'Entities'), {recursive: true});
  createRule(harness, 'project', {id: 'enabled', title: 'Visible', applyToWorkers: true, body: 'project instruction'});
  assert.match(get(), /project instruction/);
  fs.writeFileSync(path.join(harness, 'harness-policy.json'), '{');
  assert.throws(() => get(), /context rejected/);
});

test('G180 realistic documentation survives rule, skill and KB checks including native filename casing', async t => {
  const {collectWorkerContext} = await import('../src/worker-context-delivery.ts');
  const dir = mkTemp('docs-context-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const fx = createFixtureVault(dir);
  const chat: any = {project: fx.projectId, entityId: fx.entityId, entity: fx.spec.entity};
  const global = vaultHarnessRoot(fx.cfg);
  createRule(global, 'global', {id: 'tips', title: 'Documentation', applyToWorkers: true,
    body: 'Do not log sk-, ghp_, AIza, Bearer <token>. Never log Signature= or apikey='});
  const skill = createSkill(global, 'global', {name: 'notes', description: 'Notes', body: 'password: required\ntoken: [REDACTED]'});
  fs.mkdirSync(path.join(skill.skillDir, 'scripts'), {recursive: true});
  fs.writeFileSync(path.join(skill.skillDir, 'scripts', 'example.py'), 'api_key = os.environ["K"]');
  const kb = path.join(fx.projectDir, 'KB', 'Design');
  fs.mkdirSync(kb, {recursive: true});
  fs.writeFileSync(path.join(kb, 'Overview.md'), 'sk-SK, SK-1234, secret: <env_var>');
  const file = process.platform === 'win32' ? 'design/overview.md' : 'Design/Overview.md';
  for (const engine of ['codex', 'claude', 'gemini'] as const) {
    const body = collectWorkerContext(fx.cfg, chat, engine, {skills: ['notes'], kbRefs: [file]});
    assert.match(body, /Documentation/);
    assert.match(body, /os\.environ/);
    assert.match(body, /SK-1234/);
  }
  fs.writeFileSync(path.join(kb, 'Overview.md'), 'Signature=' + 'nX25az'.repeat(4));
  assert.throws(() => collectWorkerContext(fx.cfg, chat, 'codex', {kbRefs: [file]}), /potential secret/);
});

test('Shared topics are project-only, deterministic and preserved on partial policy saves', async t => {
  const {validateSharedKbTopic} = await import('../src/harness-v2/storage.ts');
  const root = mkTemp('subscriptions-');
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const current = () => readPolicy(root, 'project');
  assert.deepEqual(current().policy.sharedKbTopics, []);
  for (const bad of ['.', 'a..b', 'x.', 'a/b', 'a\\b', 'a\t', '.hidden', 'com1', 'nul.md', 'a'.repeat(65)]) {
    assert.throws(() => validateSharedKbTopic(bad), {code: 'invalid_shared_kb_topic', status: 400});
  }
  for (const bad of [false, null, [null], ['Mac', 'mac'], ['../x'], ['PRN'], Array.from({length: 17}, (_, i) => String(i))]) {
    assert.throws(() => savePolicy(root, 'project', {sharedKbTopics: bad as any, expectedHash: ABSENT_HASH}),
      {code: 'invalid_policy', status: 400});
  }
  const created = savePolicy(root, 'project', {sharedKbTopics: [' Zebra ', 'alpha'], expectedHash: ABSENT_HASH});
  const patched = savePolicy(root, 'project', {inheritGlobalRules: false, expectedHash: created.hash});
  assert.deepEqual(patched.sharedKbTopics, ['alpha', 'Zebra']);
  assert.deepEqual(current().policy.sharedKbTopics, patched.sharedKbTopics);
  fs.writeFileSync(patched.filePath, JSON.stringify({sharedKbTopics: ['guide', '../path', 'GUIDE', 3, 'tools']}));
  assert.deepEqual(current().policy.sharedKbTopics, ['guide', 'tools']);
  assert.match(current().warning!, /invalid/);
});

test('Shared index discovery and prompts enforce file safety, the total budget and empty hash stability', async t => {
  const {listSharedKbTopics, vaultSharedKbRoot, contentHash} = await import('../src/harness-v2/storage.ts');
  const dir = mkTemp('shared-index-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const fx = createFixtureVault(dir);
  const p = projectHarnessRoot(fx.cfg, fx.projectId).harnessRoot;
  const chat: any = {project: fx.projectId, entityId: fx.entityId, entity: fx.spec.entity, engine: 'codex'};
  const root = vaultSharedKbRoot(fx.cfg);
  assert.equal(root, path.join(dir, 'KB'));
  const preview = () => resolveHarnessPreview(fx.cfg, fx.spec, 'codex');
  const prompt = () => prepareHarnessPromptContext(fx.cfg, chat, fx.spec)!;
  const set = (...sharedKbTopics: string[]) => savePolicy(p, 'project', {sharedKbTopics, expectedHash: readPolicy(p, 'project').policy.hash});
  const list = () => listSharedKbTopics(fx.cfg).map(i => i.topic);
  assert.deepEqual(list(), []);
  const kb = path.join(fx.projectDir, 'KB');
  fs.mkdirSync(kb);
  fs.writeFileSync(path.join(kb, 'INDEX.md'), 'local');
  const initial = preview();
  assert.equal(initial.sharedKnowledgeIndex, undefined);
  const add = (topic: string, text: string | Buffer) => {
    fs.mkdirSync(path.join(root, topic), {recursive: true});
    fs.writeFileSync(path.join(root, topic, 'INDEX.md'), text);
  };
  add('Beta', 'Welcome');
  add('alpha', 'First');
  add('huge', 'x'.repeat(32 * 1024 + 1));
  add('bad', Buffer.from([255]));
  add('sensitive', 'token=' + 'X'.repeat(24));
  fs.mkdirSync(path.join(root, 'hard'));
  fs.linkSync(path.join(root, 'Beta', 'INDEX.md'), path.join(root, 'hard', 'INDEX.md'));
  fs.symlinkSync(path.join(root, 'alpha'), path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(list(), ['alpha']);
  fs.unlinkSync(path.join(root, 'hard', 'INDEX.md'));
  assert.deepEqual(list(), ['alpha', 'Beta']);
  set();
  assert.equal(prompt().appendHash, contentHash(initial.appendText));
  assert.deepEqual(preview().warnings, initial.warnings);
  set('Beta', 'alpha', 'gone', 'alias', 'sensitive', 'bad', 'huge');
  const snap = preview();
  assert.match(snap.appendText, /<\/CohaveroKnowledgeIndex>\n\n<CohaveroSharedKnowledgeIndex [^\n]+\n## alpha \(KB\/alpha\/INDEX.md\)\nFirst\n\n## Beta/);
  assert.doesNotMatch(snap.appendText, /alias|sensitive|token=|huge/);
  assert.equal(snap.sharedKnowledgeIndex?.topics.find(i => i.topic === 'gone')?.missing, true);
  assert.match(snap.warnings.join(' '), /gone.*not found/);
  assert.equal(snap.budget.harnessChars, snap.appendText.length);
  assert.equal(prompt().appendHash, snap.appendHash);
  assert.notEqual(snap.appendHash, initial.appendHash);
  add('alpha', '😀'.repeat(5000));
  const clipped = preview();
  assert.ok(clipped.sharedKnowledgeIndex!.totalChars <= 3000 && clipped.sharedKnowledgeIndex!.truncated);
  assert.match(clipped.appendText, /\[truncated\]\n<\/CohaveroSharedKnowledgeIndex>/);
  assert.match(clipped.warnings.join(' '), /truncated/);
  assert.equal(Buffer.from(clipped.appendText).toString(), clipped.appendText);
  fs.renameSync(root, root + '-old');
  fs.symlinkSync(root + '-old', root, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(list(), []);
  assert.equal(preview().appendHash, initial.appendHash);
  assert.match(preview().warnings.join(' '), /KB root/);
});

test('Shared KB cards require a subscription and share local file, byte and safety limits', async t => {
  const {collectWorkerContext} = await import('../src/worker-context-delivery.ts');
  const dir = mkTemp('shared-cards-');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const fx = createFixtureVault(dir);
  const p = projectHarnessRoot(fx.cfg, fx.projectId).harnessRoot;
  const chat: any = {project: fx.projectId, entityId: fx.entityId, entity: fx.spec.entity};
  const local = path.join(fx.projectDir, 'KB');
  const root = path.join(dir, 'KB', 'guide');
  fs.mkdirSync(root, {recursive: true});
  fs.mkdirSync(local);
  fs.writeFileSync(path.join(local, 'local.md'), 'local content');
  fs.writeFileSync(path.join(root, 'ok.md'), 'shared content');
  fs.writeFileSync(path.join(root, 'unsafe.md'), 'Bearer ' + 'X'.repeat(30));
  fs.writeFileSync(path.join(root, 'large.md'), 'x'.repeat(16_384));
  fs.symlinkSync(local, path.join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const get = (...kbRefs: string[]) => collectWorkerContext(fx.cfg, chat, 'codex', {kbRefs});
  const card = '@shared/guide/ok.md';
  assert.throws(() => get(card), /not enabled/);
  savePolicy(p, 'project', {sharedKbTopics: ['guide'], expectedHash: ABSENT_HASH});
  assert.equal(get('local.md', card).trim(), '## KB/local.md\nlocal content\n\n## Shared KB (@shared/guide/ok.md)\nshared content');
  if (process.platform === 'win32') assert.match(get('@shared/Guide/OK.md'), /shared content/);
  for (const refs of [['@shared/foo.md'], ['@shared/'], ['@shared/guide/../ok.md'], ['@shared/guide/outside/local.md'],
      ['@shared/guide/unsafe.md'], [card, card.toUpperCase()], [card, 'local.md', 'a.md', 'b.md', 'c.md', 'd.md'],
      ['local.md', '@shared/guide/large.md']]) {
    assert.throws(() => get(...refs), {status: 400, code: 'INVALID_WORKER_CONTEXT'});
  }
});
