import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PROJECT_MANIFEST, parseProjectManifest, loadProjectManifest, resolveProjectIdentity, resolveLaneIdentity, planProjectPropertiesSave, saveProjectProperties, type ProjectManifest, type ProjectManifestRead} from '../project-manifest.ts';

const projectId = 'd0d5176e-666a-4638-8d18-f707aeb8eda9';
const manifest: ProjectManifest = {schemaVersion: 1, projectId, name: 'Orchestration', description: 'Product management', revision: 1, properties: {color: 'teal'}};
const known = (value = manifest) => {
  const read = parseProjectManifest(JSON.stringify(value), 'fixture://project/.cohavero/project.json');
  assert.equal(read.status, 'known'); return read as Extract<ProjectManifestRead, {status: 'known'}>;
};
function fixture(t: {after: (fn: () => void) => void}) {
  const testRoot = process.env.AW_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(testRoot, {recursive: true});
  const root = fs.mkdtempSync(path.join(testRoot, 'manifest-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, '.cohavero'));
  fs.writeFileSync(path.join(root, PROJECT_MANIFEST), JSON.stringify(manifest));
  return root;
}

test('missing or invalid manifest has no generated identity, no fallback to folder name', (t) => {
  const root = fixture(t); fs.unlinkSync(path.join(root, PROJECT_MANIFEST));
  const missing = loadProjectManifest(root); assert.equal(missing.status, 'missing');
  assert.equal(fs.existsSync(path.join(root, PROJECT_MANIFEST)), false);
  assert.equal(resolveLaneIdentity(missing, {id: 'existing-lane'}).projectId, null);
  assert.equal(parseProjectManifest('{invalid', 'fixture').status, 'invalid');
  assert.equal(parseProjectManifest(JSON.stringify({...manifest, schemaVersion: 2}), 'fixture').status, 'invalid');
  assert.equal(resolveProjectIdentity([missing], projectId).status, 'missing');
});

test('duplicate UUID in two source roots is a conflict, never merged or chosen by order', () => {
  const a = known(); const b = {...known(), sourcePath: 'other://root/project.json'};
  assert.equal(resolveProjectIdentity([a, b], projectId).status, 'conflict');
  assert.equal(resolveProjectIdentity([b, a], projectId).status, 'conflict');
});

test('rename preserves project UUID and complete lane bindings', () => {
  const current = known();
  const binding = {id: 'existing-entity', project: 'Orchestration', cwd: '/old/workdir', memory: '/old/Memory', restore: '/old/Handoff.md', engines: {codex: {profile: '.codex', sessionId: 'thread-42', model: 'model-v1'}, claude: {profile: '.claude', sessionId: 'claude-42', model: 'other'}}, remoteExecution: {hostId: 'host-2', optionId: 'option:exact'}, unknownFuture: {preserved: true}};
  const next = planProjectPropertiesSave(current, projectId, {expectedRevision: 1, expectedSourceHash: current.sourceHash, name: 'Cohavero', description: 'New display description'});
  assert.equal(next.projectId, projectId); assert.equal(next.revision, 2); assert.deepEqual(next.properties, manifest.properties);
  const before = resolveLaneIdentity(current, binding); const after = resolveLaneIdentity(known(next), binding);
  assert.deepEqual(before.binding, after.binding); assert.deepEqual(after.binding, binding);
  assert.equal(before.entityId, after.entityId); assert.equal(before.projectId, after.projectId);
});

test('project save CAS rejects stale integer revision and manual edit at same revision', () => {
  const current = known();
  assert.throws(() => planProjectPropertiesSave(current, projectId, {expectedRevision: 0, expectedSourceHash: current.sourceHash, name: 'new'}), /changed/);
  const external = known({...manifest, description: 'Manual edit without increment'});
  assert.throws(() => planProjectPropertiesSave(external, projectId, {expectedRevision: 1, expectedSourceHash: current.sourceHash, name: 'new'}), /changed/);
  assert.equal(external.manifest.revision, 1);
});

test('metadata endpoint rejects identity/path/profile/Stop edits instead of ignoring them', () => {
  const current = known();
  for (const extra of [{projectId: 'another'}, {cwd: 'new'}, {profile: '.new'}, {ownerStop: false}]) {
    assert.throws(() => planProjectPropertiesSave(current, projectId, {expectedRevision: 1, expectedSourceHash: current.sourceHash, ...extra}), /Only name/);
  }
  assert.throws(() => planProjectPropertiesSave(current, 'wrong', {expectedRevision: 1, expectedSourceHash: current.sourceHash, name: 'new'}), /UUID/);
});

test('offline atomic save changes only metadata file, same-content save is idempotent', (t) => {
  const root = fixture(t); const current = loadProjectManifest(root); assert.equal(current.status, 'known');
  if (current.status !== 'known') return;
  fs.writeFileSync(path.join(root, 'bindings.json'), '{"native":"same","stop":true,"unknown":true}');
  const bindingBytes = fs.readFileSync(path.join(root, 'bindings.json'));
  const saved = saveProjectProperties(root, projectId, {expectedRevision: 1, expectedSourceHash: current.sourceHash, name: 'Cohavero'});
  assert.equal(saved.status, 'known'); if (saved.status !== 'known') return;
  assert.equal(saved.manifest.revision, 2); assert.equal(saved.manifest.projectId, projectId);
  assert.deepEqual(fs.readFileSync(path.join(root, 'bindings.json')), bindingBytes);
  const again = saveProjectProperties(root, projectId, {expectedRevision: 2, expectedSourceHash: saved.sourceHash, name: 'Cohavero'});
  assert.deepEqual(again, saved);
  assert.deepEqual(fs.readdirSync(path.join(root, '.cohavero')), ['project.json']);
  assert.throws(() => saveProjectProperties(root, projectId, {expectedRevision: 1, expectedSourceHash: current.sourceHash, name: 'stale'}), /changed/);
  assert.equal((loadProjectManifest(root) as typeof saved).manifest.name, 'Cohavero');
});

test('existing save lock is retained and not auto-retired', (t) => {
  const root = fixture(t); const current = loadProjectManifest(root); assert.equal(current.status, 'known'); if (current.status !== 'known') return;
  const lock = path.join(root, `${PROJECT_MANIFEST}.lock`); fs.writeFileSync(lock, 'interrupted-save-unknown');
  assert.throws(() => saveProjectProperties(root, projectId, {expectedRevision: 1, expectedSourceHash: current.sourceHash, name: 'new'}), /unresolved interrupted save/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'interrupted-save-unknown');
  assert.equal(loadProjectManifest(root).sourceHash, current.sourceHash);
});
