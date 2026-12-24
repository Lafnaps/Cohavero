export type HarnessEngine = 'codex' | 'claude' | 'gemini';

export const HARNESS_ENGINES: readonly HarnessEngine[] = ['codex', 'claude', 'gemini'] as const;

export type HarnessEngineFilter = 'all' | HarnessEngine[];

export type HarnessScope = 'global' | 'project' | 'lane';

export type SkillCompanionFolder = 'scripts' | 'references' | 'assets';

export const SKILL_COMPANION_FOLDERS: readonly SkillCompanionFolder[] = ['scripts', 'references', 'assets'] as const;

export interface HarnessRule {
  id: string;
  scope: HarnessScope;
  title: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  applyToWorkers?: boolean;
  order: number;
  body: string;
  filePath: string;
  hash: string;
  updatedAt: string | null;
}

export interface HarnessRuleInput {
  id?: string;
  title: string;
  enabled?: boolean;
  engines?: HarnessEngineFilter;
  locked?: boolean;
  applyToWorkers?: boolean;
  order?: number;
  body: string;
  expectedHash?: string;
}

export interface HarnessSkillFile {
  relativePath: string;
  folder: SkillCompanionFolder;
  bytes: number;
  hash: string;
}

export interface HarnessSkill {
  name: string;
  scope: HarnessScope;
  description: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  body: string;
  skillFilePath: string;
  skillDir: string;
  hash: string;
  updatedAt: string | null;
  files: HarnessSkillFile[];
}

export interface HarnessSkillInput {
  name?: string;
  description: string;
  enabled?: boolean;
  engines?: HarnessEngineFilter;
  locked?: boolean;
  body: string;
  expectedHash?: string;
}

export interface SharedKbTopicInfo {
  topic: string;
  path: string;
  chars: number;
}

export interface HarnessPolicy {
  sharedKbTopics?: string[];
  schemaVersion: 1;
  inheritGlobalRules: boolean;
  inheritProjectRules?: boolean;
  inheritGlobalSkills: boolean;
  inheritProjectSkills?: boolean;
  disabledRuleIds: string[];
  disabledSkillNames: string[];
  hash: string;
  filePath: string;
}

export interface HarnessPolicyInput {
  sharedKbTopics?: string[];
  inheritGlobalRules?: boolean;
  inheritProjectRules?: boolean;
  inheritGlobalSkills?: boolean;
  inheritProjectSkills?: boolean;
  disabledRuleIds?: string[];
  disabledGlobalRuleIds?: string[];
  disabledSkillNames?: string[];
  expectedHash?: string;
}

export interface ScopeCollectionRead {
  rules: HarnessRule[];
  skills: HarnessSkill[];
  warnings: string[];
}

export type ResolvedRuleStatus =
  | 'active'
  | 'disabled_self'
  | 'engine_mismatch'
  | 'excluded_by_policy'
  | 'excluded_by_inherit';

export interface ResolvedRuleItem {
  rule: HarnessRule;
  qualifiedId: string;
  status: ResolvedRuleStatus;
  excludedBy?: 'project' | 'lane';
  reason?: string;
}

export type ResolvedSkillStatus =
  | 'active'
  | 'disabled_self'
  | 'engine_mismatch'
  | 'excluded_by_policy'
  | 'excluded_by_inherit'
  | 'overridden';

export interface ResolvedSkillItem {
  skill: HarnessSkill;
  qualifiedName: string;
  status: ResolvedSkillStatus;
  excludedBy?: 'project' | 'lane';
  overriddenBy?: HarnessScope;
  reason?: string;
}

export interface NativeDiskDiscoveryItem {
  path: string;
  kind: 'instructions' | 'rule' | 'skill';
  engine: HarnessEngine;
  scope: 'workspace' | 'profile';
  bytes: number;
}

export interface HarnessBudget {
  harnessChars: number;
  harnessApproxTokens: number;
  totalChars: number;
  totalApproxTokens: number;
  level: 'ok' | 'warn' | 'high';
  warning: string | null;
}

export interface HarnessPromptContext {
  version: 2;
  engine: HarnessEngine;
  projectId: string;
  entityId: string;
  appendText: string;
  appendHash: string;
  activeRuleIds: string[];
  activeSkillNames: string[];
  excludedRuleIds: string[];
  excludedSkillNames: string[];
  resolvedAt: string;
}

export interface HarnessPreviewResponse {
  projectId: string;
  entityId: string;
  entityName: string;
  engine: HarnessEngine;
  layer0Text: string;
  appendText: string;
  fullPromptText: string;
  appendHash: string;
  appliedHash: string | null;
  budget: HarnessBudget;
  sharedKnowledgeIndex?: {
    root: string;
    topics: (SharedKbTopicInfo & {missing?: boolean; truncated?: boolean})[];
    totalChars: number;
    truncated: boolean;
  };
  knowledgeIndex?: {path: string; chars: number; truncated: boolean};
  rules: ResolvedRuleItem[];
  skills: ResolvedSkillItem[];
  nativeDiskFiles: NativeDiskDiscoveryItem[];
  warnings: string[];
}
