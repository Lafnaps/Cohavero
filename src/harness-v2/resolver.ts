import fs from 'node:fs';
import path from 'node:path';
import type {Config} from '../config.ts';
import type {Conversation, EntitySpec} from '../types.ts';
import {buildEntityBootstrap} from '../entity-session.ts';
import {assertNoReparseInChain, renderStorageContextBlock} from '../storage-routing.ts';
import {taskInstructions} from '../task.ts';
import {
  ABSENT_HASH,
  contentHash,
  defaultPolicy,
  laneHarnessRoot,
  projectHarnessRoot,
  readPolicy,
  readScopeCollection,
  vaultSharedKbRoot,
  readSharedKbIndex,
  vaultHarnessRoot,
} from './storage.ts';
import type {
  HarnessBudget,
  HarnessEngine,
  HarnessEngineFilter,
  HarnessPolicy,
  HarnessPreviewResponse,
  HarnessPromptContext,
  HarnessRule,
  HarnessScope,
  HarnessSkill,
  NativeDiskDiscoveryItem,
  ResolvedRuleItem,
  ResolvedSkillItem,
} from './types.ts';

export const MAX_KNOWLEDGE_INDEX_CHARS = 2_000;
export const MAX_WORKER_RULES_CHARS = 4_000;

function clip(text: string, limit: number) {
  const marker = '\n[truncated]';
  return text.length <= limit ? text : text.slice(0, limit - marker.length).replace(/[\uD800-\uDBFF]$/, '') + marker;
}

function readIndex(projectRoot: string, warnings: string[] = []): {text: string; meta?: HarnessPreviewResponse['knowledgeIndex']} {
  const file = path.join(projectRoot, 'KB', 'INDEX.md');
  const start = '<CohaveroKnowledgeIndex path="KB/INDEX.md">\n';
  const end = '\n</CohaveroKnowledgeIndex>';
  const max = MAX_KNOWLEDGE_INDEX_CHARS - start.length - end.length;
  try {
    assertNoReparseInChain(file);
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat) return {text: ''};
    if (!stat.isFile() || stat.nlink !== 1) throw Error();
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(max * 4 + 4);
    let source: string;
    try {
      source = buf.subarray(0, fs.readSync(fd, buf)).toString('utf8');
    } finally { fs.closeSync(fd); }
    const truncated = source.length > max;
    if (truncated) warnings.push('KB/INDEX.md was truncated. Open the file to read the full index.');
    const text = start + clip(source, max) + end;
    return {text, meta: {path: file, chars: text.length, truncated}};
  } catch {
    warnings.push('KB/INDEX.md was skipped. Expected a readable regular file without links or reparse points.');
    return {text: ''};
  }
}

export const MAX_SHARED_KNOWLEDGE_INDEX_CHARS = 3_000;

function readSharedIndex(cfg: Config, policy: HarnessPolicy, warnings: string[]):
    {text: string; meta?: HarnessPreviewResponse['sharedKnowledgeIndex']} {
  if (!policy.sharedKbTopics?.length) return {text: ''};
  let root: string;
  try { root = vaultSharedKbRoot(cfg); } catch {
    warnings.push('Shared knowledge was skipped because the KB root is unsafe or unavailable.');
    return {text: ''};
  }
  const escaped = root.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const start = `<CohaveroSharedKnowledgeIndex root="${escaped}">\n`;
  const end = '\n</CohaveroSharedKnowledgeIndex>';
  const limit = MAX_SHARED_KNOWLEDGE_INDEX_CHARS - start.length - end.length;
  const topics: NonNullable<HarnessPreviewResponse['sharedKnowledgeIndex']>['topics'] = [];
  const ends = new Map<string, number>();
  let body = '';
  for (const topic of policy.sharedKbTopics) {
    const file = path.join(root, topic, 'INDEX.md');
    try {
      const source = readSharedKbIndex(root, topic);
      const header = `${body ? '\n\n' : ''}## ${topic} (KB/${topic}/INDEX.md)\n`;
      body += header + source;
      ends.set(topic, body.length);
      topics.push({topic, path: file, chars: source.length});
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        warnings.push(`Shared KB topic "${topic}" was skipped because KB/${topic}/INDEX.md was not found.`);
        topics.push({topic, path: file, chars: 0, missing: true});
      } else {
        warnings.push(`Shared KB topic "${topic}" was skipped. Check file safety, encoding and size.`);
      }
    }
  }
  const truncated = body.length > 0 && body.length > limit;
  if (truncated) {
    warnings.push('The shared knowledge index was truncated. Open the topic indexes for details.');
    body = limit > '\n[truncated]'.length ? clip(body, limit) : '';
    for (const item of topics) {
      if ((ends.get(item.topic) ?? 0) > Math.max(0, body.length - '\n[truncated]'.length)) item.truncated = true;
    }
  }
  const text = body ? start + body + end : '';
  return {text, meta: {root, topics, totalChars: text.length, truncated}};
}

// No bootstrap, permanent lane rules, skill inventory or implicit KB index here.
export function resolveWorkerHarness(cfg: Config, spec: EntitySpec, engine: HarnessEngine, names: readonly string[]) {
  const {projectRoot, harnessRoot} = projectHarnessRoot(cfg, spec.project);
  const globalRoot = vaultHarnessRoot(cfg);
  const laneRoot = laneHarnessRoot(cfg, spec);
  for (const root of [globalRoot, harnessRoot, laneRoot]) {
    assertNoReparseInChain(root);
    for (const name of names) assertNoReparseInChain(path.join(root, 'skills', name, 'SKILL.md'));
  }
  const global = readScopeCollection(globalRoot, 'global', {skills: names});
  const project = readScopeCollection(harnessRoot, 'project', {skills: names});
  const policy = readPolicy(harnessRoot, 'project');
  if (policy.warning && policy.policy.hash === ABSENT_HASH) throw Error('Cannot resolve project policy for worker context');
  const neutral = defaultPolicy('lane', laneRoot);
  const active = [...global.rules, ...project.rules].filter(r => r.applyToWorkers &&
    evaluateRule(r, engine, policy.policy, neutral).status === 'active');
  const rules = clip(active.map(r => `## ${r.title}\n${r.body}`).join('\n\n'), MAX_WORKER_RULES_CHARS);
  const skills: HarnessSkill[] = [];
  if (names.length) {
    const lane = readScopeCollection(laneRoot, 'lane', {skills: names, skipRules: true});
    const local = readPolicy(laneRoot, 'lane');
    if (local.warning) throw Error('Cannot resolve lane skill policy');
    const resolved = resolveSkillCollisions([...global.skills, ...project.skills, ...lane.skills]
      .map(s => evaluateSkillBase(s, engine, policy.policy, local.policy)), []);
    for (const name of names) {
      const match = resolved.find(s => s.status === 'active' && s.skill.name === name);
      if (!match) throw Error('A requested skill is unavailable for this engine or policy');
      skills.push(match.skill);
    }
  }
  return {projectRoot, rules, skills, sharedKbTopics: policy.policy.sharedKbTopics ?? []};
}

const WARN_HARNESS_CHARS = 8_000;
const HIGH_HARNESS_CHARS = 16_000;

export function matchesEngine(filter: HarnessEngineFilter, engine: HarnessEngine): boolean {
  return filter === 'all' || filter.includes(engine);
}

export function harnessV2Append(context?: HarnessPromptContext | null): string {
  if (!context || !context.appendText) return '';
  return '\n\n' + context.appendText;
}

function isDisabledInPolicy(list: readonly string[], scope: HarnessScope, key: string): boolean {
  const qualified = `${scope}:${key}`;
  return list.includes(qualified) || list.includes(key);
}

const SCOPE_LABELS: Record<HarnessScope, string> = {
  global: 'Global',
  project: 'Project',
  lane: 'Lane',
};

function evaluateRule(
  rule: HarnessRule,
  engine: HarnessEngine,
  projectPolicy: HarnessPolicy,
  lanePolicy: HarnessPolicy,
): ResolvedRuleItem {
  const qualifiedId = `${rule.scope}:${rule.id}`;
  if (!rule.enabled) {
    return {rule, qualifiedId, status: 'disabled_self', reason: 'Rule is disabled'};
  }
  if (!matchesEngine(rule.engines, engine)) {
    return {
      rule,
      qualifiedId,
      status: 'engine_mismatch',
      reason: `Applies only to: ${rule.engines === 'all' ? 'all' : rule.engines.join(', ')}`,
    };
  }
  if (rule.scope === 'global') {
    if (!rule.locked) {
      if (!projectPolicy.inheritGlobalRules) {
        return {
          rule,
          qualifiedId,
          status: 'excluded_by_inherit',
          excludedBy: 'project',
          reason: 'Global rule inheritance is disabled in project',
        };
      }
      if (isDisabledInPolicy(projectPolicy.disabledRuleIds, 'global', rule.id)) {
        return {
          rule,
          qualifiedId,
          status: 'excluded_by_policy',
          excludedBy: 'project',
          reason: 'Disabled explicitly in project',
        };
      }
      if (!lanePolicy.inheritGlobalRules) {
        return {
          rule,
          qualifiedId,
          status: 'excluded_by_inherit',
          excludedBy: 'lane',
          reason: 'Global rule inheritance is disabled on lane',
        };
      }
      if (isDisabledInPolicy(lanePolicy.disabledRuleIds, 'global', rule.id)) {
        return {
          rule,
          qualifiedId,
          status: 'excluded_by_policy',
          excludedBy: 'lane',
          reason: 'Disabled explicitly on lane',
        };
      }
    }
  } else if (rule.scope === 'project') {
    if (!rule.locked) {
      if (lanePolicy.inheritProjectRules === false) {
        return {
          rule,
          qualifiedId,
          status: 'excluded_by_inherit',
          excludedBy: 'lane',
          reason: 'Project rule inheritance is disabled on lane',
        };
      }
      if (isDisabledInPolicy(lanePolicy.disabledRuleIds, 'project', rule.id)) {
        return {
          rule,
          qualifiedId,
          status: 'excluded_by_policy',
          excludedBy: 'lane',
          reason: 'Disabled explicitly on lane',
        };
      }
    }
  }
  return {rule, qualifiedId, status: 'active'};
}

function evaluateSkillBase(
  skill: HarnessSkill,
  engine: HarnessEngine,
  projectPolicy: HarnessPolicy,
  lanePolicy: HarnessPolicy,
): ResolvedSkillItem {
  const qualifiedName = `${skill.scope}:${skill.name}`;
  if (!skill.enabled) {
    return {skill, qualifiedName, status: 'disabled_self', reason: 'Skill is disabled'};
  }
  if (!matchesEngine(skill.engines, engine)) {
    return {
      skill,
      qualifiedName,
      status: 'engine_mismatch',
      reason: `Applies only to: ${skill.engines === 'all' ? 'all' : skill.engines.join(', ')}`,
    };
  }
  if (skill.scope === 'global') {
    if (!skill.locked) {
      if (!projectPolicy.inheritGlobalSkills) {
        return {
          skill,
          qualifiedName,
          status: 'excluded_by_inherit',
          excludedBy: 'project',
          reason: 'Global skill inheritance is disabled in project',
        };
      }
      if (isDisabledInPolicy(projectPolicy.disabledSkillNames, 'global', skill.name)) {
        return {
          skill,
          qualifiedName,
          status: 'excluded_by_policy',
          excludedBy: 'project',
          reason: 'Disabled explicitly in project',
        };
      }
      if (!lanePolicy.inheritGlobalSkills) {
        return {
          skill,
          qualifiedName,
          status: 'excluded_by_inherit',
          excludedBy: 'lane',
          reason: 'Global skill inheritance is disabled on lane',
        };
      }
      if (isDisabledInPolicy(lanePolicy.disabledSkillNames, 'global', skill.name)) {
        return {
          skill,
          qualifiedName,
          status: 'excluded_by_policy',
          excludedBy: 'lane',
          reason: 'Disabled explicitly on lane',
        };
      }
    }
  } else if (skill.scope === 'project') {
    if (!skill.locked) {
      if (lanePolicy.inheritProjectSkills === false) {
        return {
          skill,
          qualifiedName,
          status: 'excluded_by_inherit',
          excludedBy: 'lane',
          reason: 'Project skill inheritance is disabled on lane',
        };
      }
      if (isDisabledInPolicy(lanePolicy.disabledSkillNames, 'project', skill.name)) {
        return {
          skill,
          qualifiedName,
          status: 'excluded_by_policy',
          excludedBy: 'lane',
          reason: 'Disabled explicitly on lane',
        };
      }
    }
  }
  return {skill, qualifiedName, status: 'active'};
}

function resolveSkillCollisions(items: ResolvedSkillItem[], warnings: string[]): ResolvedSkillItem[] {
  // Precedence for same skill name: Lane > Project > Global, unless higher scope is locked.
  const precedence: Record<HarnessScope, number> = {global: 1, project: 2, lane: 3};
  const byName = new Map<string, ResolvedSkillItem[]>();
  for (const item of items) {
    if (item.status !== 'active') continue;
    const list = byName.get(item.skill.name) || [];
    list.push(item);
    byName.set(item.skill.name, list);
  }

  for (const [name, activeGroup] of byName.entries()) {
    if (activeGroup.length <= 1) continue;
    // Locked skill from a higher-authority scope (global > project) cannot be shadowed by lower scope.
    const lockedHigh = [...activeGroup]
      .filter((i) => i.skill.locked)
      .sort((a, b) => precedence[a.skill.scope] - precedence[b.skill.scope])[0];
    if (lockedHigh) {
      for (const other of activeGroup) {
        if (other === lockedHigh) continue;
        other.status = 'overridden';
        other.overriddenBy = lockedHigh.skill.scope;
        other.reason = `Overridden by locked skill from "${SCOPE_LABELS[lockedHigh.skill.scope]}" scope`;
      }
      warnings.push(
        `Skill "${name}" is marked locked in "${SCOPE_LABELS[lockedHigh.skill.scope]}" scope and cannot be overridden at a lower scope.`,
      );
      continue;
    }
    const winner = [...activeGroup].sort((a, b) => precedence[b.skill.scope] - precedence[a.skill.scope])[0];
    for (const other of activeGroup) {
      if (other === winner) continue;
      other.status = 'overridden';
      other.overriddenBy = winner.skill.scope;
      other.reason = `Overridden by skill from "${SCOPE_LABELS[winner.skill.scope]}" scope`;
    }
  }
  return items;
}

export function renderHarnessAppend(activeRules: HarnessRule[], activeSkills: HarnessSkill[]): string {
  const sections: string[] = [];

  if (activeRules.length > 0) {
    const blocks = activeRules.map((rule) => {
      const header = `## ${rule.title} [${SCOPE_LABELS[rule.scope]}]`;
      return rule.body ? `${header}\n${rule.body}` : header;
    });
    sections.push(`<CohaveroRules>\n${blocks.join('\n\n')}\n</CohaveroRules>`);
  }

  if (activeSkills.length > 0) {
    const lines = [
      'Available Cohavero skills (progressive disclosure): if a task matches a skill description below, read its `SKILL.md` at the listed path first and use companion files (`scripts/`, `references/`, `assets/`) alongside it as needed:',
      ...activeSkills.map((skill) => `- \`${skill.name}\` (${skill.skillFilePath}): ${skill.description}`),
    ];
    sections.push(`<CohaveroSkills>\n${lines.join('\n')}\n</CohaveroSkills>`);
  }

  return sections.join('\n\n');
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.2);
}

export function computeBudget(layer0Text: string, appendText: string): HarnessBudget {
  const harnessChars = appendText.length;
  const totalChars = layer0Text.length + (appendText ? appendText.length + 2 : 0);
  const harnessApproxTokens = estimateTokens(appendText);
  const totalApproxTokens = estimateTokens(layer0Text) + harnessApproxTokens;

  let level: HarnessBudget['level'] = 'ok';
  let warning: string | null = null;
  if (harnessChars > HIGH_HARNESS_CHARS) {
    level = 'high';
    warning =
      'Active rules and skill catalog are very large (> 16,000 chars): high risk of losing model attention. Move detailed instructions into skills (SKILL.md) and disable unused entries on this lane.';
  } else if (harnessChars > WARN_HARNESS_CHARS) {
    level = 'warn';
    warning =
      'Active rules and skill catalog exceed 8,000 chars. Keep always-on rules concise and move step-by-step guides into skills.';
  }
  return {harnessChars, harnessApproxTokens, totalChars, totalApproxTokens, level, warning};
}

// --- Honest read-only native disk discovery ---

function collectMarkdownFiles(dir: string, maxDepth: number, out: string[], limit: number, depth = 0): void {
  if (depth > maxDepth || out.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
    entries = fs.readdirSync(dir, {withFileTypes: true});
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= limit) return;
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, maxDepth, out, limit, depth + 1);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
}

function collectSkillFiles(skillsRoot: string, out: string[], limit: number): void {
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(skillsRoot) || fs.lstatSync(skillsRoot).isSymbolicLink()) return;
    entries = fs.readdirSync(skillsRoot, {withFileTypes: true});
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= limit) return;
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const candidate = path.join(skillsRoot, entry.name, 'SKILL.md');
    try {
      if (fs.existsSync(candidate) && fs.lstatSync(candidate).isFile()) out.push(candidate);
    } catch {}
  }
}

export function discoverNativeDiskFiles(
  cfg: Pick<Config, 'userRoot'>,
  cwd: string,
  engine: HarnessEngine,
): NativeDiskDiscoveryItem[] {
  const items: NativeDiskDiscoveryItem[] = [];
  const seen = new Set<string>();
  const LIMIT = 80;

  const pushIfExists = (filePath: string, kind: NativeDiskDiscoveryItem['kind'], scope: NativeDiskDiscoveryItem['scope']) => {
    if (items.length >= LIMIT) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink()) return;
      const norm = process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
      if (seen.has(norm)) return;
      seen.add(norm);
      items.push({path: path.resolve(filePath), kind, engine, scope, bytes: st.size});
    } catch {}
  };

  // Walk from cwd upward to git root (max 8 ancestors)
  if (cwd && fs.existsSync(cwd)) {
    const ancestors: string[] = [];
    let cursor = path.resolve(cwd);
    for (let depth = 0; depth < 8; depth++) {
      ancestors.push(cursor);
      try {
        if (fs.existsSync(path.join(cursor, '.git'))) break;
      } catch {}
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }

    for (const dir of ancestors) {
      if (engine === 'codex') {
        pushIfExists(path.join(dir, 'AGENTS.md'), 'instructions', 'workspace');
        pushIfExists(path.join(dir, 'AGENTS.override.md'), 'instructions', 'workspace');
        const skillFiles: string[] = [];
        collectSkillFiles(path.join(dir, '.agents', 'skills'), skillFiles, LIMIT - items.length);
        for (const sf of skillFiles) pushIfExists(sf, 'skill', 'workspace');
      } else if (engine === 'claude') {
        pushIfExists(path.join(dir, 'CLAUDE.md'), 'instructions', 'workspace');
        pushIfExists(path.join(dir, 'CLAUDE.local.md'), 'instructions', 'workspace');
        pushIfExists(path.join(dir, '.claude', 'CLAUDE.md'), 'instructions', 'workspace');
        const ruleFiles: string[] = [];
        collectMarkdownFiles(path.join(dir, '.claude', 'rules'), 4, ruleFiles, LIMIT - items.length);
        for (const rf of ruleFiles) pushIfExists(rf, 'rule', 'workspace');
        const skillFiles: string[] = [];
        collectSkillFiles(path.join(dir, '.claude', 'skills'), skillFiles, LIMIT - items.length);
        for (const sf of skillFiles) pushIfExists(sf, 'skill', 'workspace');
      } else if (engine === 'gemini') {
        pushIfExists(path.join(dir, 'GEMINI.md'), 'instructions', 'workspace');
        pushIfExists(path.join(dir, '.gemini', 'GEMINI.md'), 'instructions', 'workspace');
        for (const folder of ['.agents', '.agent']) {
          const ruleFiles: string[] = [];
          collectMarkdownFiles(path.join(dir, folder, 'rules'), 3, ruleFiles, LIMIT - items.length);
          for (const rf of ruleFiles) pushIfExists(rf, 'rule', 'workspace');
          const skillFiles: string[] = [];
          collectSkillFiles(path.join(dir, folder, 'skills'), skillFiles, LIMIT - items.length);
          for (const sf of skillFiles) pushIfExists(sf, 'skill', 'workspace');
        }
      }
    }
  }

  // Check native userRoot profile instruction files
  if (cfg.userRoot && fs.existsSync(cfg.userRoot)) {
    try {
      const prefix = engine === 'codex' ? '.codex' : engine === 'claude' ? '.claude' : '.gemini';
      const instrName = engine === 'codex' ? 'AGENTS.md' : engine === 'claude' ? 'CLAUDE.md' : 'GEMINI.md';
      for (const entry of fs.readdirSync(cfg.userRoot, {withFileTypes: true})) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (entry.name !== prefix && !entry.name.startsWith(prefix + '-')) continue;
        pushIfExists(path.join(cfg.userRoot, entry.name, instrName), 'instructions', 'profile');
      }
    } catch {}
  }

  return items;
}

// --- Full resolver & runtime entrypoint ---

export function resolveHarnessPreview(
  cfg: Config,
  spec: EntitySpec,
  engine: HarnessEngine,
  conversation?: Conversation,
): HarnessPreviewResponse {
  const warnings: string[] = [];
  const globalRoot = vaultHarnessRoot(cfg);
  const {projectRoot, harnessRoot: projRoot} = projectHarnessRoot(cfg, spec.project);
  const laneRoot = laneHarnessRoot(cfg, spec);

  const globalCol = readScopeCollection(globalRoot, 'global');
  const projectCol = readScopeCollection(projRoot, 'project');
  const laneCol = readScopeCollection(laneRoot, 'lane');

  const projectPolicyRead = readPolicy(projRoot, 'project');
  const lanePolicyRead = readPolicy(laneRoot, 'lane');

  warnings.push(...globalCol.warnings, ...projectCol.warnings, ...laneCol.warnings);
  if (projectPolicyRead.warning) warnings.push(projectPolicyRead.warning);
  if (lanePolicyRead.warning) warnings.push(lanePolicyRead.warning);

  const allRules: HarnessRule[] = [...globalCol.rules, ...projectCol.rules, ...laneCol.rules];
  const resolvedRules = allRules.map((rule) =>
    evaluateRule(rule, engine, projectPolicyRead.policy, lanePolicyRead.policy),
  );

  const allSkills: HarnessSkill[] = [...globalCol.skills, ...projectCol.skills, ...laneCol.skills];
  const resolvedSkills = resolveSkillCollisions(
    allSkills.map((skill) => evaluateSkillBase(skill, engine, projectPolicyRead.policy, lanePolicyRead.policy)),
    warnings,
  );

  const activeRules = resolvedRules.filter((r) => r.status === 'active').map((r) => r.rule);
  const activeSkills = resolvedSkills.filter((s) => s.status === 'active').map((s) => s.skill);
  const storageBlock = renderStorageContextBlock(
    cfg,
    {
      project: spec.project,
      entity: spec.entity,
      entityId: spec.id,
      cwd: conversation?.cwd || spec.cwd,
    },
    spec,
  );
  const index = readIndex(projectRoot, warnings);
  const shared = readSharedIndex(cfg, projectPolicyRead.policy, warnings);
  const appendText = [renderHarnessAppend(activeRules, activeSkills), index.text, shared.text, storageBlock].filter(Boolean).join('\n\n');
  const appendHash = contentHash(appendText);

  const sameEngineConversation = conversation && conversation.engine === engine ? conversation : undefined;
  const previewProfile =
    sameEngineConversation?.profile ||
    spec.engines[engine]?.profile ||
    (engine === 'codex' ? '.codex' : engine === 'claude' ? '.claude' : '.gemini');
  const bootstrap = sameEngineConversation?.bootstrap || buildEntityBootstrap(cfg, spec, engine, previewProfile);
  const pseudoConversation = (sameEngineConversation
    ? {...sameEngineConversation, engine, profile: previewProfile, bootstrap}
    : {
        id: 'preview',
        title: spec.title || spec.entity,
        project: spec.project,
        entity: spec.entity,
        entityId: spec.id,
        cwd: spec.cwd,
        engine,
        profile: previewProfile,
        model: '',
        effort: 'medium',
        bootstrap,
        task: '',
        autoContinue: false,
      }) as Conversation;
  const layer0Text = (bootstrap + taskInstructions(pseudoConversation, false)).trim();
  const fullPromptText = appendText ? `${layer0Text}\n\n${appendText}` : layer0Text;
  const budget = computeBudget(layer0Text, appendText);
  const nativeDiskFiles = discoverNativeDiskFiles(cfg, spec.cwd, engine);

  return {
    projectId: spec.project,
    entityId: spec.id || '',
    entityName: spec.entity,
    engine,
    layer0Text,
    appendText,
    fullPromptText,
    appendHash,
    appliedHash: sameEngineConversation?.harnessContext?.appendHash ?? null,
    budget,
    sharedKnowledgeIndex: shared.meta,
    knowledgeIndex: index.meta,
    rules: resolvedRules,
    skills: resolvedSkills,
    nativeDiskFiles,
    warnings,
  };
}

export function prepareHarnessPromptContext(
  cfg: Config,
  conversation: Pick<Conversation, 'engine' | 'project' | 'entity' | 'entityId'> & Partial<Pick<Conversation, 'cwd'>>,
  spec: EntitySpec,
): HarnessPromptContext | null {
  const engine = conversation.engine;
  if (engine !== 'codex' && engine !== 'claude' && engine !== 'gemini') return null;

  const globalRoot = vaultHarnessRoot(cfg);
  let projectRoot: string;
  let projRoot: string;
  let laneRoot: string;
  try {
    ({projectRoot, harnessRoot: projRoot} = projectHarnessRoot(cfg, spec.project));
    laneRoot = laneHarnessRoot(cfg, spec);
  } catch {
    return null;
  }

  const globalCol = readScopeCollection(globalRoot, 'global');
  const projectCol = readScopeCollection(projRoot, 'project');
  const laneCol = readScopeCollection(laneRoot, 'lane');
  const projectPolicy = readPolicy(projRoot, 'project').policy;
  const lanePolicy = readPolicy(laneRoot, 'lane').policy;

  const resolvedRules = [...globalCol.rules, ...projectCol.rules, ...laneCol.rules].map((rule) =>
    evaluateRule(rule, engine, projectPolicy, lanePolicy),
  );
  const resolvedSkills = resolveSkillCollisions(
    [...globalCol.skills, ...projectCol.skills, ...laneCol.skills].map((skill) =>
      evaluateSkillBase(skill, engine, projectPolicy, lanePolicy),
    ),
    [],
  );

  const activeRules = resolvedRules.filter((r) => r.status === 'active').map((r) => r.rule);
  const activeSkills = resolvedSkills.filter((s) => s.status === 'active').map((s) => s.skill);
  const excludedRuleIds = resolvedRules
    .filter((r) => r.status === 'excluded_by_inherit' || r.status === 'excluded_by_policy')
    .map((r) => r.qualifiedId);
  const excludedSkillNames = resolvedSkills
    .filter((s) => s.status === 'excluded_by_inherit' || s.status === 'excluded_by_policy' || s.status === 'overridden')
    .map((s) => s.qualifiedName);

  const storageBlock = renderStorageContextBlock(
    cfg,
    {
      project: conversation.project,
      entity: conversation.entity,
      entityId: conversation.entityId,
      cwd: conversation.cwd || spec.cwd,
    },
    spec,
  );
  const indexWarnings: string[] = [];
  const index = readIndex(projectRoot, indexWarnings);
  const shared = readSharedIndex(cfg, projectPolicy, indexWarnings);
  for (const warning of indexWarnings) console.warn(warning);
  const appendText = [renderHarnessAppend(activeRules, activeSkills), index.text, shared.text, storageBlock].filter(Boolean).join('\n\n');
  const appendHash = contentHash(appendText);

  return {
    version: 2,
    engine,
    projectId: spec.project,
    entityId: spec.id || conversation.entityId || '',
    appendText,
    appendHash,
    activeRuleIds: activeRules.map((r) => `${r.scope}:${r.id}`),
    activeSkillNames: activeSkills.map((s) => `${s.scope}:${s.name}`),
    excludedRuleIds,
    excludedSkillNames,
    resolvedAt: new Date().toISOString(),
  };
}
