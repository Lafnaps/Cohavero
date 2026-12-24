import fs from 'node:fs';
import path from 'node:path';
import type {Config} from '../../src/config.ts';
import {createRule, createSkill, vaultHarnessRoot} from '../../src/harness-v2/storage.ts';

export function makeChildContext(cfg: Config, cwd: string, projectId: string, entityId: string, entity: string) {
  const project = path.join(cfg.projects, 'Sample');
  const harness = path.join(project, '.cohavero');
  fs.mkdirSync(harness, {recursive: true});
  fs.writeFileSync(path.join(harness, 'project.json'), JSON.stringify({
    schemaVersion: 1, projectId, name: 'Sample', description: 'Test fixture', revision: 1,
  }));
  fs.mkdirSync(path.join(project, 'Entities'));
  fs.writeFileSync(path.join(project, 'Entities', entity + '.md'), [
    '---', 'entity_id: ' + entityId, 'entity: ' + entity, 'title: Lead', 'workdir: ' + cwd,
    'default_engine: codex', '---', '', 'Test charter', '',
  ].join('\n'));
  const global = vaultHarnessRoot(cfg);
  createRule(global, 'global', {id: 'allow', title: 'Shared', body: 'VISIBLE_RULE', applyToWorkers: true});
  createRule(global, 'global', {id: 'knowledge-tree-kb', title: 'Local', body: 'LOCAL_RULE', applyToWorkers: false});
  createRule(harness, 'project', {id: 'engine', title: 'Codex', engines: ['codex'], body: 'CODEX_RULE', applyToWorkers: true});
  createSkill(harness, 'project', {name: 'sample', description: 'Selected skill', body: 'SKILL_CONTENT'});
  createSkill(harness, 'project', {name: 'other', description: 'Other skill', body: 'HIDDEN_SKILL'});
  fs.mkdirSync(path.join(project, 'KB'));
  fs.writeFileSync(path.join(project, 'KB', 'selected.md'), 'KB_CONTENT');
  fs.writeFileSync(path.join(project, 'KB', 'INDEX.md'), 'HIDDEN_INDEX');
}

export function addSharedCard(cfg: Config) {
  const dir = path.join(path.dirname(cfg.projects), 'KB', 'guide');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'card.md'), 'SHARED_CONTENT');
  fs.writeFileSync(path.join(cfg.projects, 'Sample', '.cohavero', 'harness-policy.json'),
    JSON.stringify({schemaVersion: 1, sharedKbTopics: ['guide']}));
}
