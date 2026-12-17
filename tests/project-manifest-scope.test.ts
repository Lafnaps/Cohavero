import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {projectRootReadScope, requireProjectRoot, loadProjectManifest} from '../src/harness-runtime/project-manifest.ts';
import {resolveActiveRun, type RunSnapshot} from '../src/entity-session.ts';
import {sessionOverview} from '../src/session-overview.ts';
import {Dispatcher} from '../src/dispatcher.ts';
import type {Config} from '../src/config.ts';
import type {EntitySpec} from '../src/types.ts';
import type {Store} from '../src/store.ts';

function fixture() {
  assert(process.env.AW_TEST_ROOT, 'Private fixture root required');
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, 'manifest-scope-'));
  const cfg = {projects: path.join(root, 'projects'), userRoot: path.join(root, 'profiles')} as Config;
  fs.mkdirSync(cfg.projects, {recursive: true});
  const projects: {id: string; name: string; root: string; manifest: string; mail: string; message: string; receipt: string}[] = [];
  const specs: EntitySpec[] = [];
  for (const name of ['Alpha', 'Beta', 'Gamma']) {
    const id = randomUUID(), project = path.join(cfg.projects, name), manifest = path.join(project, '.cohavero', 'project.json');
    fs.mkdirSync(path.dirname(manifest), {recursive: true});
    fs.writeFileSync(manifest, JSON.stringify({schemaVersion: 1, projectId: id, name, description: '', revision: 1}));
    const mail = path.join(root, 'mail', name), message = randomUUID();
    fs.mkdirSync(path.join(project, 'RUN'), {recursive: true});
    fs.mkdirSync(path.join(mail, 'messages'), {recursive: true});
    fs.mkdirSync(path.join(mail, 'receipts'), {recursive: true});
    fs.writeFileSync(path.join(project, 'RUN', 'mailbox.json'), JSON.stringify({enabled: true, project: name, host: process.env.COMPUTERNAME, runtime: mail, entities: ['Dev', 'Review']}));
    fs.writeFileSync(path.join(mail, 'messages', message + '.json'), JSON.stringify({id: message, from: 'Dev', to: 'Review', kind: 'task', created: 1000001, conversation: 'private'}));
    const receipt = path.join(mail, 'receipts', message + '.json');
    fs.writeFileSync(receipt, JSON.stringify({status: 'pending'}));
    projects.push({id, name, root: project, manifest, mail, message, receipt});
    for (const entity of ['Dev', 'Review']) {
      const charter = path.join(project, entity + '.md');
      fs.writeFileSync(charter, 'private fixture');
      const spec: EntitySpec = {project: id, entity, title: name + '/' + entity, charter, cwd: project, memory: project, restore: project,
        engines: {codex: {profile: '.codex', sessionId: '', model: '', filter: ''}, claude: {profile: '.claude', sessionId: '', model: '', filter: ''},gemini:{profile:'',sessionId:'',model:'',filter:''}}};
      specs.push(spec);fs.mkdirSync(runDir(cfg, spec), {recursive: true});
    }
  }
  const snapshot: RunSnapshot = {processes: [], checkedAt: '2026-11-10T00:00:00.000Z', error: null};
  return {root, cfg, projects, specs, snapshot};
}
function runDir(cfg: Config, spec: EntitySpec) {
  const hash = createHash('sha256').update(spec.charter.toLowerCase()).digest('hex').toUpperCase().slice(0, 24);
  return path.join(cfg.userRoot, 'AppData', 'Local', 'AIEntityLauncher', hash, 'runs');
}
function counts(t: TestContext, cfg: Config) {
  const value = {catalogs: 0, passports: 0};
  const readdir = fs.readdirSync, readFile = fs.readFileSync;
  t.mock.method(fs, 'readdirSync', (...args: unknown[]) => {
    if (typeof args[0] === 'string' && path.resolve(args[0]) === path.resolve(cfg.projects)) value.catalogs++;
    return Reflect.apply(readdir, fs, args);
  });
  t.mock.method(fs, 'readFileSync', (...args: unknown[]) => {
    if (typeof args[0] === 'string' && path.basename(args[0]) === 'project.json' && path.basename(path.dirname(args[0])) === '.cohavero') value.passports++;
    return Reflect.apply(readFile, fs, args);
  });
  return value;
}
function failure(action: () => unknown) {
  try { action(); }
  catch (error) { const e = error as Error & {code?: string; status?: number}; return {name: e.name, message: e.message, code: e.code, status: e.status}; }
  assert.fail('Expected refusal');
}
function duplicate(f: ReturnType<typeof fixture>, index: number) {
  const directory = path.join(f.cfg.projects, 'Duplicate-' + index, '.cohavero');
  fs.mkdirSync(directory, {recursive: true});
  fs.copyFileSync(f.projects[index].manifest, path.join(directory, 'project.json'));
}
function dispatcher(f: ReturnType<typeof fixture>) {
  const db = new DatabaseSync(':memory:');
  const d = new Dispatcher(f.cfg, {db, readInputs: {active: false}} as unknown as Store, {specs: () => f.specs, changed() {}});
  return {d, db};
}

test('one lazy projection preserves fresh resolution, UUID case and detached returned metadata', t => {
  const f = fixture(), seen = counts(t, f.cfg), scoped = projectRootReadScope(f.cfg.projects);
  assert.deepEqual(seen, {catalogs: 0, passports: 0});
  const first = scoped(f.projects[0].id.toUpperCase());
  const expected = requireProjectRoot(f.cfg.projects, f.projects[0].id);
  assert.deepEqual(first, expected);
  first.passport.manifest.name = 'caller mutation';
  assert.equal(scoped(f.projects[0].id).passport.manifest.name, 'Alpha');
  for (const project of f.projects) scoped(project.id);
  assert.deepEqual(seen, {catalogs: 2, passports: 6}); // one scope plus one fresh control
  const changed = JSON.parse(fs.readFileSync(f.projects[0].manifest, 'utf8'));changed.revision = 2;
  fs.writeFileSync(f.projects[0].manifest, JSON.stringify(changed));
  assert.equal(scoped(f.projects[0].id).passport.manifest.revision, 1);
  assert.equal(projectRootReadScope(f.cfg.projects)(f.projects[0].id).passport.manifest.revision, 2);
  assert.equal(requireProjectRoot(f.cfg.projects, f.projects[0].id).passport.manifest.revision, 2);
  assert.equal(seen.catalogs, 4);
});

test('missing, invalid UUID, malformed and ambiguous roots retain default refusal semantics', () => {
  const f = fixture();
  for (const id of ['invalid-id', randomUUID()]) assert.deepEqual(failure(() => projectRootReadScope(f.cfg.projects)(id)), failure(() => requireProjectRoot(f.cfg.projects, id)));
  fs.writeFileSync(f.projects[0].manifest, '{malformed');
  assert.equal(loadProjectManifest(f.projects[0].root).status, 'invalid');
  assert.deepEqual(failure(() => projectRootReadScope(f.cfg.projects)(f.projects[0].id)), failure(() => requireProjectRoot(f.cfg.projects, f.projects[0].id)));
  duplicate(f, 1);
  const scoped = failure(() => projectRootReadScope(f.cfg.projects)(f.projects[1].id));
  assert.equal(scoped.code, 'project_conflict');assert.equal(scoped.status, 409);
  assert.deepEqual(scoped, failure(() => requireProjectRoot(f.cfg.projects, f.projects[1].id)));
});

test('a scope captures a load failure lazily; a later scope retries after repair', t => {
  const f = fixture(), absent = {...f.cfg, projects: path.join(f.root, 'not-yet-created')}, seen = counts(t, absent);
  const scoped = projectRootReadScope(absent.projects);assert.equal(seen.catalogs, 0);
  const first = failure(() => scoped(f.projects[0].id));
  assert.deepEqual(failure(() => scoped(f.projects[1].id)), first);assert.equal(seen.catalogs, 1);
  fs.mkdirSync(path.join(absent.projects, 'Alpha', '.cohavero'), {recursive: true});
  fs.copyFileSync(f.projects[0].manifest, path.join(absent.projects, 'Alpha', '.cohavero', 'project.json'));
  assert.deepEqual(failure(() => scoped(f.projects[0].id)), first);
  assert.equal(projectRootReadScope(absent.projects)(f.projects[0].id).physicalProjectName, 'Alpha');
  assert.equal(seen.catalogs, 2);
});

test('a junction outside the project cannot supply a passport to a scoped resolver', () => {
  const f = fixture(), escaped = path.join(f.cfg.projects, 'Escaped'), outside = path.join(f.root, 'outside-project');
  fs.mkdirSync(escaped);fs.mkdirSync(outside);fs.copyFileSync(f.projects[0].manifest, path.join(outside, 'project.json'));
  fs.symlinkSync(outside, path.join(escaped, '.cohavero'), process.platform === 'win32' ? 'junction' : 'dir');
  const read = loadProjectManifest(escaped);assert.equal(read.status, 'invalid');
  assert.deepEqual(projectRootReadScope(f.cfg.projects)(f.projects[0].id), requireProjectRoot(f.cfg.projects, f.projects[0].id));
});

test('Web-Only session overview reads no catalog even when supplied a live RUN observation', t => {
  const f = fixture(), spec = f.specs[0], runId = randomUUID(), sessionId = randomUUID(), file = path.join(runDir(f.cfg, spec), runId + '.json');
  fs.writeFileSync(file, JSON.stringify({RunId: runId, RunFile: file, Charter: spec.charter, Workdir: spec.cwd, UserRoot: f.cfg.userRoot, Entity: spec.entity, Project: f.projects[0].name, Engine: 'codex', Profile: '.codex', ExpectedSessionId: sessionId, StartedUtc: f.snapshot.checkedAt}));
  f.snapshot.processes.push({pid: 42, engine: 'codex', runId, sessionId, startedAt: f.snapshot.checkedAt});
  const seen = counts(t, f.cfg);
  const expected = {host: os.hostname(), checkedAt: f.snapshot.checkedAt, error: null,
    terminals: [], problems: [], discovery: 'disabled_web_only'};
  assert.deepEqual(sessionOverview(f.cfg, f.specs, f.snapshot), expected);
  assert.deepEqual(seen, {catalogs: 0, passports: 0});
  duplicate(f, 0);seen.catalogs = seen.passports = 0;
  const next = sessionOverview(f.cfg, f.specs, f.snapshot);
  assert.deepEqual(next, expected);assert.deepEqual(seen, {catalogs: 0, passports: 0});
});

test('Web-Only overview ignores census errors and never loads unavailable manifests', t => {
  const f = fixture(), cfg = {...f.cfg, projects: path.join(f.root, 'absent')}, seen = counts(t, cfg);
  assert.deepEqual(sessionOverview(cfg, f.specs, {...f.snapshot, error: 'census unavailable'}), {host: os.hostname(), checkedAt: f.snapshot.checkedAt, error: null, terminals: [], problems: [], discovery: 'disabled_web_only'});
  const noRuns = {...f.specs[0], charter: path.join(f.root, 'never-opened.md')};
  assert.deepEqual(sessionOverview(cfg, [noRuns], f.snapshot).problems, []);assert.equal(seen.catalogs, 0);
  const overview = sessionOverview(cfg, f.specs, f.snapshot);
  assert.deepEqual(overview.problems, []);assert.deepEqual(overview.terminals, []);
  assert.deepEqual(seen, {catalogs: 0, passports: 0});
});
