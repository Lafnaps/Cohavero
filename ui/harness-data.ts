import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';
import type {ProjectManifestRead} from '../src/harness-runtime/project-manifest';
import type {
  HarnessEngine,
  HarnessEngineFilter,
  HarnessPolicy,
  HarnessPreviewResponse,
  HarnessRule,
  HarnessScope,
  HarnessSkill,
  HarnessSkillFile,
  NativeDiskDiscoveryItem,
  ResolvedRuleItem,
  SharedKbTopicInfo,
  ResolvedSkillItem,
} from '../src/harness-v2/types';

export type HarnessApi = (url: string, init?: RequestInit) => Promise<any>;
export type ProjectIdentity = {
  id: string;
  projectId?: string;
  name?: string;
  description?: string;
  entities?: {id: string; title?: string; entity?: string; defaultEngine?: HarnessEngine}[];
};
export type HarnessSelection = {entityId?: string; conversationId?: string; taskId?: string};
export type ProjectProperties = ProjectManifestRead;

export type {
  HarnessEngine,
  HarnessEngineFilter,
  HarnessPolicy,
  HarnessPreviewResponse,
  HarnessRule,
  HarnessScope,
  HarnessSkill,
  HarnessSkillFile,
  NativeDiskDiscoveryItem,
  ResolvedRuleItem,
  ResolvedSkillItem,
};

export interface GlobalHarnessResponse {
  availableSharedKbTopics?: SharedKbTopicInfo[];
  scope: 'global';
  storageDir: string;
  rules: HarnessRule[];
  skills: HarnessSkill[];
  warnings: string[];
}

export interface ProjectHarnessResponse {
  availableSharedKbTopics?: SharedKbTopicInfo[];
  scope: 'project';
  projectId: string;
  storageDir: string;
  policy: HarnessPolicy;
  rules: HarnessRule[];
  skills: HarnessSkill[];
  inheritedGlobal: {rules: HarnessRule[]; skills: HarnessSkill[]};
  warnings: string[];
}

export interface LaneHarnessResponse {
  scope: 'lane';
  projectId: string;
  entityId: string;
  entityName: string;
  title: string;
  defaultEngine: HarnessEngine;
  storageDir: string;
  policy: HarnessPolicy;
  rules: HarnessRule[];
  skills: HarnessSkill[];
  inheritedGlobal: {rules: HarnessRule[]; skills: HarnessSkill[]};
  inheritedProject: {policy: HarnessPolicy; rules: HarnessRule[]; skills: HarnessSkill[]};
  warnings: string[];
}

export interface SkillCompanionFileRead {
  relativePath: string;
  folder: 'scripts' | 'references' | 'assets';
  content: string;
  bytes: number;
  hash: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function projectUuid(project: ProjectIdentity): string | null {
  const id = project.projectId ?? project.id;
  return UUID_RE.test(id) ? id : null;
}

export function engineFilterLabels(
  engines: HarnessEngineFilter,
  t: I18nContextValue['t'] = getActiveI18n().t,
): string[] {
  if (engines === 'all') return [t('harness.allEnginesShort')];
  return engines.map((e) => (e === 'codex' ? 'Codex' : e === 'claude' ? 'Claude' : 'Gemini'));
}

export function harnessBaseUrl(scope: HarnessScope, targetId?: string): string {
  if (scope === 'global') return '/harness/global';
  if (scope === 'project') return `/harness/projects/${encodeURIComponent(targetId || '')}`;
  return `/harness/entities/${encodeURIComponent(targetId || '')}`;
}
