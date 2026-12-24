import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {
  type Document,
  type Pair,
  type YAMLMap,
  isMap,
  isNode,
  isScalar,
  parseDocument,
} from 'yaml';
import type {Config} from '../config.ts';
import type {EntitySpec} from '../types.ts';
import {assertNoReparseInChain} from '../storage-routing.ts';
import {containsSensitiveText} from '../worker-context-input.ts';
import {readText} from '../context-file.ts';
import {requireProjectRoot} from '../harness-runtime/project-manifest.ts';
import {
  HARNESS_ENGINES,
  SKILL_COMPANION_FOLDERS,
  type HarnessEngine,
  type HarnessEngineFilter,
  type HarnessPolicy,
  type HarnessPolicyInput,
  type HarnessRule,
  type HarnessRuleInput,
  type HarnessScope,
  type HarnessSkill,
  type HarnessSkillFile,
  type HarnessSkillInput,
  type SharedKbTopicInfo,
  type ScopeCollectionRead,
  type SkillCompanionFolder,
} from './types.ts';

export const ABSENT_HASH = 'sha256:absent';
export const MAX_RULE_BODY_BYTES = 128 * 1024;
export const MAX_SKILL_BODY_BYTES = 256 * 1024;
export const MAX_COMPANION_FILE_BYTES = 256 * 1024;
export const MAX_COMPANION_FILES = 64;

const RULE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const UTF8_DECODER = new TextDecoder('utf-8', {fatal: true});

export class HarnessStorageError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function contentHash(value: Buffer | string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function canonicalExistingAncestor(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const real = fs.existsSync(current) ? fs.realpathSync.native(current) : current;
  return tail.length ? path.join(real, ...tail) : real;
}

function assertNoSymlinkBelow(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new HarnessStorageError('path_outside_scope', 400, 'Path resolves outside the Harness directory');
  }
  if (fs.existsSync(resolvedBase) && fs.lstatSync(resolvedBase).isSymbolicLink()) {
    throw new HarnessStorageError('harness_symlink', 409, 'Harness root directory must not be a symlink');
  }
  const segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  let cursor = resolvedBase;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (fs.existsSync(cursor)) {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new HarnessStorageError('harness_symlink', 409, 'Symlinks are not allowed inside the Harness directory');
      }
    }
  }
  const canonBase = normalizeForCompare(canonicalExistingAncestor(resolvedBase));
  const canonTarget = normalizeForCompare(canonicalExistingAncestor(resolvedTarget));
  const prefix = canonBase.endsWith(path.sep) ? canonBase : canonBase + path.sep;
  if (canonTarget !== canonBase && !canonTarget.startsWith(prefix)) {
    throw new HarnessStorageError('path_outside_scope', 400, 'Canonical path resolves outside the Harness directory');
  }
}

export function vaultHarnessRoot(cfg: Pick<Config, 'projects'>): string {
  const projectsAbs = path.resolve(cfg.projects);
  const vaultRoot = path.dirname(projectsAbs);
  const harnessRoot = path.join(vaultRoot, '.cohavero');
  assertNoSymlinkBelow(vaultRoot, harnessRoot);
  return harnessRoot;
}

export function vaultSharedKbRoot(cfg: Pick<Config, 'projects'>): string {
  const vault = path.dirname(path.resolve(cfg.projects));
  const root = path.join(vault, 'KB');
  assertNoReparseInChain(root);
  assertNoSymlinkBelow(vault, root);
  return root;
}

export function validateSharedKbTopic(raw: string): string {
  const topic = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(topic) || /[\x00-\x1f\x7f]/.test(raw) ||
      topic.includes('..') || topic.endsWith('.') || WINDOWS_RESERVED_RE.test(topic) || containsSensitiveText(topic)) {
    throw new HarnessStorageError('invalid_shared_kb_topic', 400, 'Invalid shared knowledge topic');
  }
  return topic;
}

export function readSharedKbIndex(root: string, topic: string) {
  const dir = path.join(root, validateSharedKbTopic(topic));
  assertNoReparseInChain(dir);
  return readText(dir, 'INDEX.md', 32 * 1024).replace(/^\uFEFF/, '').trim();
}

export function listSharedKbTopics(cfg: Pick<Config, 'projects'>): SharedKbTopicInfo[] {
  const topics: SharedKbTopicInfo[] = [];
  try {
    const root = vaultSharedKbRoot(cfg);
    const dirs = fs.readdirSync(root, {withFileTypes: true}).filter(d => d.isDirectory() && !d.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name, 'en', {sensitivity: 'base'})).slice(0, 64);
    for (const {name: topic} of dirs) {
      try {
        if (validateSharedKbTopic(topic) !== topic) continue;
        const text = readSharedKbIndex(root, topic);
        topics.push({topic, path: path.join(root, topic, 'INDEX.md'), chars: text.length});
      } catch { /* Skip unavailable or unsafe indexes without disclosing their contents. */ }
    }
  } catch { /* The vault may not have a shared knowledge directory. */ }
  return topics;
}

export function projectHarnessRoot(cfg: Pick<Config, 'projects'>, projectId: string): {projectRoot: string; harnessRoot: string} {
  const resolved = requireProjectRoot(cfg.projects, projectId);
  const harnessRoot = path.join(resolved.projectRoot, '.cohavero');
  assertNoSymlinkBelow(resolved.projectRoot, harnessRoot);
  return {projectRoot: resolved.projectRoot, harnessRoot};
}

export function laneHarnessRoot(cfg: Pick<Config, 'projects'>, spec: Pick<EntitySpec, 'charter' | 'entity' | 'project'>): string {
  const projectsAbs = path.resolve(cfg.projects);
  const charterAbs = path.resolve(spec.charter);
  const rel = path.relative(projectsAbs, charterAbs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new HarnessStorageError('lane_outside_projects', 409, 'Lane charter is outside the projects directory');
  }
  const entityName = (spec.entity || '').trim();
  if (
    !entityName ||
    entityName === '.' ||
    entityName === '..' ||
    /[\\/:*?"<>|\u0000-\u001f]/.test(entityName) ||
    WINDOWS_RESERVED_RE.test(entityName)
  ) {
    throw new HarnessStorageError('invalid_entity_dir', 400, 'Invalid lane directory name');
  }
  const entitiesDir = path.dirname(charterAbs);
  const laneDir = path.join(entitiesDir, entityName);
  assertNoSymlinkBelow(entitiesDir, laneDir);
  return laneDir;
}

export function validateRuleId(rawId: string): string {
  const id = (rawId || '').trim();
  if (!RULE_ID_RE.test(id) || id.includes('..') || id.endsWith('.') || WINDOWS_RESERVED_RE.test(id)) {
    throw new HarnessStorageError(
      'invalid_rule_id',
      400,
      'Rule ID must be 1-80 ASCII letters, digits, dots, hyphens, or underscores',
    );
  }
  return id;
}

export function validateSkillName(rawName: string): string {
  const name = (rawName || '').trim();
  if (!SKILL_NAME_RE.test(name) || name.includes('--') || WINDOWS_RESERVED_RE.test(name)) {
    throw new HarnessStorageError(
      'invalid_skill_name',
      400,
      'Skill name (agentskills.io) must be 1-64 lowercase ASCII letters, digits, and single hyphens (no leading/trailing hyphen)',
    );
  }
  return name;
}

export function slugifyRuleId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '-')
    .slice(0, 48);
  const candidate = base && RULE_ID_RE.test(base) && !WINDOWS_RESERVED_RE.test(base) ? base : `rule-${randomUUID().slice(0, 8)}`;
  return candidate;
}

export function normalizeEngineFilter(value: unknown): HarnessEngineFilter {
  if (value === undefined || value === null || value === '' || value === 'all') return 'all';
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'all' || trimmed === '*') return 'all';
    if ((HARNESS_ENGINES as readonly string[]).includes(trimmed)) return [trimmed as HarnessEngine];
    throw new HarnessStorageError('invalid_engines', 400, `Unknown engine: ${value}`);
  }
  if (Array.isArray(value)) {
    const normalized: HarnessEngine[] = [];
    for (const item of value) {
      if (typeof item !== 'string') throw new HarnessStorageError('invalid_engines', 400, 'Engine list must contain strings');
      const lower = item.trim().toLowerCase();
      if (lower === 'all') return 'all';
      if (!(HARNESS_ENGINES as readonly string[]).includes(lower)) {
        throw new HarnessStorageError('invalid_engines', 400, `Unknown engine: ${item}`);
      }
      if (!normalized.includes(lower as HarnessEngine)) normalized.push(lower as HarnessEngine);
    }
    if (normalized.length === 0) {
      throw new HarnessStorageError('invalid_engines', 400, 'Select at least one engine or "all"');
    }
    if (normalized.length === HARNESS_ENGINES.length) return 'all';
    return HARNESS_ENGINES.filter((e) => normalized.includes(e));
  }
  throw new HarnessStorageError('invalid_engines', 400, 'engines must be "all" or an array of engines');
}

function validateCompanionRelativePath(rawPath: string): {relativePath: string; folder: SkillCompanionFolder} {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new HarnessStorageError('invalid_file_path', 400, 'Specify a relative file path inside the skill');
  }
  const normalized = rawPath.replaceAll('\\', '/').trim();
  if (normalized.startsWith('/') || normalized.includes(':') || /[\u0000-\u001f]/.test(normalized)) {
    throw new HarnessStorageError('invalid_file_path', 400, 'Invalid relative skill file path');
  }
  const segments = normalized.split('/');
  if (segments.length < 2 || segments.length > 6) {
    throw new HarnessStorageError(
      'invalid_file_path',
      400,
      'File path must be inside scripts/, references/, or assets/ (max depth 6)',
    );
  }
  const folder = segments[0] as SkillCompanionFolder;
  if (!(SKILL_COMPANION_FOLDERS as readonly string[]).includes(folder)) {
    throw new HarnessStorageError(
      'invalid_file_path',
      400,
      'Skill companion files are only allowed inside scripts/, references/, or assets/',
    );
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || /[*?"<>|]/.test(seg) || seg.endsWith('.') || seg.endsWith(' ') || WINDOWS_RESERVED_RE.test(seg)) {
      throw new HarnessStorageError('invalid_file_path', 400, `Invalid path segment: ${seg}`);
    }
  }
  return {relativePath: segments.join('/'), folder};
}

// --- Spec-compliant YAML 1.1/1.2 AST frontmatter parser & lossless editor (yaml@2.9.1) ---

const YAML_PARSE_OPTIONS = {
  schema: 'yaml-1.1' as const,
  uniqueKeys: true,
  merge: true,
};

const YAML_11_NON_STRING_RE =
  /^(?:true|false|yes|no|on|off|y|n|null|~|=|<<|[+-]?(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?|[+-]?0b[01_]+|[+-]?0o?[0-7_]+|[+-]?0x[0-9a-fA-F_]+|[+-]?\d+(?::[0-5]?\d)+(?:\.\d+)?|[+-]?\.(?:inf|nan)|\d{4}-\d{2}-\d{2}(?:[tT ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[zZ]|[+-]\d{2}:?\d{2})?)?)$/i;

const LEGACY_COHAVERO_KEYS = new Set(['enabled', 'engines', 'locked']);

interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  unclosedFrontmatter: boolean;
  fmRaw: string;
  body: string;
}

function splitFrontmatter(text: string): ParsedFrontmatter {
  const normalized = text.replace(/^\uFEFF/, '');
  // Keep trailing newline inside fmRaw so YAML `|+` keep-chomp trailing blank lines match PyYAML exactly.
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$)/);
  if (match) {
    return {
      hasFrontmatter: true,
      unclosedFrontmatter: false,
      fmRaw: match[1],
      body: normalized.slice(match[0].length),
    };
  }
  const emptyMatch = normalized.match(/^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/);
  if (emptyMatch) {
    return {
      hasFrontmatter: true,
      unclosedFrontmatter: false,
      fmRaw: '',
      body: normalized.slice(emptyMatch[0].length),
    };
  }
  const startsWithFence = /^---[ \t]*(?:\r?\n|$)/.test(normalized);
  return {
    hasFrontmatter: false,
    unclosedFrontmatter: startsWithFence,
    fmRaw: '',
    body: normalized,
  };
}

function formatYamlString(value: string): string {
  const cleaned = value.replace(/\r\n/g, '\n');
  if (
    !cleaned ||
    cleaned !== cleaned.trim() ||
    /[\u0000-\u001f\u007f\u0085\u2028\u2029\n\r:#'"&*!|>%@`[\]{},?\\]/.test(cleaned) ||
    YAML_11_NON_STRING_RE.test(cleaned) ||
    cleaned.startsWith('-')
  ) {
    return JSON.stringify(cleaned);
  }
  return cleaned;
}

function formatYamlEngines(engines: HarnessEngineFilter): string {
  if (engines === 'all') return 'all';
  return `[${engines.join(', ')}]`;
}

function parseBoolValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : fallback;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === 'yes' || v === '1') return true;
    if (v === 'false' || v === 'no' || v === '0') return false;
  }
  return fallback;
}

function parseEnginesValue(value: unknown): HarnessEngineFilter {
  if (value === undefined || value === null) return 'all';
  if (Array.isArray(value)) {
    try { return normalizeEngineFilter(value); } catch { return 'all'; }
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s || s.toLowerCase() === 'all' || s === '*') return 'all';
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1).split(',').map((p) => p.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
      try { return normalizeEngineFilter(inner); } catch { return 'all'; }
    }
    const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) return 'all';
    try { return normalizeEngineFilter(parts); } catch { return 'all'; }
  }
  return 'all';
}

/**
 * Recognizes ONLY our legacy nested `metadata.cohavero: {enabled, engines, locked}` map.
 * Any external vendor field named `cohavero` (e.g. `cohavero: catalog-vendor-2026`, array,
 * anchored map, or map with other keys) is left 100% untouched.
 */
function findLegacyCohaveroMap(metaMap: YAMLMap): YAMLMap | null {
  if (metaMap.has('cohavero_enabled') || metaMap.has('cohavero_engines') || metaMap.has('cohavero_locked')) {
    return null;
  }
  const node = metaMap.get('cohavero', true);
  if (!isMap(node) || node.anchor || node.items.length === 0) return null;
  for (const pair of node.items) {
    const k = isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : null;
    if (!k || !LEGACY_COHAVERO_KEYS.has(k)) return null;
  }
  return node;
}

function deepStrictYamlEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a instanceof Date && b instanceof Date) return Object.is(a.getTime(), b.getTime());
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepStrictYamlEqual(a[i], b[i])) return false;
    return true;
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false;
    for (const item of a.values()) {
      if (!b.has(item)) return false;
    }
    return true;
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a.entries()) {
      if (!b.has(k) || !deepStrictYamlEqual(v, b.get(k))) return false;
    }
    return true;
  }
  if (Object.getPrototypeOf(a) === Object.prototype && Object.getPrototypeOf(b) === Object.prototype) {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.hasOwn(b, k) || !deepStrictYamlEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function parseRuleMarkdown(
  rawBytes: Buffer,
  filePath: string,
  scope: HarnessScope,
  fallbackId: string,
  updatedAt: string | null,
): HarnessRule {
  const text = UTF8_DECODER.decode(rawBytes);
  const {hasFrontmatter, fmRaw, body} = splitFrontmatter(text);

  let title = fallbackId;
  let enabled = true;
  let engines: HarnessEngineFilter = 'all';
  let locked = false;
  let applyToWorkers = false;
  let order = 100;

  if (hasFrontmatter && fmRaw.trim()) {
    const doc = parseDocument(fmRaw, YAML_PARSE_OPTIONS);
    if (doc.errors.length === 0 && isMap(doc.contents)) {
      try {
        const js = doc.toJS({mapAsMap: true});
        if (js instanceof Map) {
          const rawTitle = js.get('title');
          if (typeof rawTitle === 'string' && rawTitle.trim()) title = rawTitle.trim();
          if (js.has('enabled')) enabled = parseBoolValue(js.get('enabled'), true);
          if (js.has('engines')) engines = parseEnginesValue(js.get('engines'));
          if (js.has('locked')) locked = parseBoolValue(js.get('locked'), false);
          applyToWorkers = scope !== 'lane' && js.get('applyToWorkers') === true;
        if (js.has('order')) {
            const parsedOrder = Number(js.get('order'));
            if (Number.isFinite(parsedOrder)) order = Math.max(-9999, Math.min(99999, Math.trunc(parsedOrder)));
          }
        }
      } catch {
        // Fallback to safe defaults for malformed hand-edited rule files
      }
    }
  }

  return {
    id: fallbackId,
    scope,
    title,
    enabled,
    engines,
    locked,
    applyToWorkers,
    order,
    body: body.replace(/^\r?\n/, '').trimEnd(),
    filePath,
    hash: contentHash(rawBytes),
    updatedAt,
  };
}

export function serializeRuleMarkdown(rule: {
  id: string;
  title: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  applyToWorkers?: boolean;
  order: number;
  body: string;
}): string {
  const lines = [
    '---',
    `id: ${formatYamlString(rule.id)}`,
    `title: ${formatYamlString(rule.title.trim())}`,
    `enabled: ${rule.enabled ? 'true' : 'false'}`,
    `engines: ${formatYamlEngines(rule.engines)}`,
    `locked: ${rule.locked ? 'true' : 'false'}`,
    ...(rule.applyToWorkers === undefined ? [] : [`applyToWorkers: ${rule.applyToWorkers}`]),
    `order: ${Math.trunc(rule.order)}`,
    '---',
    '',
    rule.body.replace(/\r\n/g, '\n').trimEnd(),
    '',
  ];
  return lines.join('\n');
}

export function parseSkillMarkdown(
  rawBytes: Buffer,
  skillFilePath: string,
  skillDir: string,
  scope: HarnessScope,
  dirName: string,
  files: HarnessSkillFile[],
  updatedAt: string | null,
): {skill: HarnessSkill} {
  const text = UTF8_DECODER.decode(rawBytes);
  const {hasFrontmatter, fmRaw, body} = splitFrontmatter(text);

  const name = dirName;
  let description = `Skill ${name}`;
  let enabled = true;
  let engines: HarnessEngineFilter = 'all';
  let locked = false;

  if (hasFrontmatter && fmRaw.trim()) {
    const doc = parseDocument(fmRaw, YAML_PARSE_OPTIONS);
    if (doc.errors.length === 0 && isMap(doc.contents)) {
      try {
        const js = doc.toJS({mapAsMap: true});
        if (js instanceof Map) {
          const rawDesc = js.get('description');
          if (typeof rawDesc === 'string' && rawDesc.trim()) {
            description = rawDesc.trim();
          }
          const metaNode = doc.get('metadata', true);
          const metaJs = js.get('metadata');
          if (metaJs instanceof Map) {
            const hasFlat =
              metaJs.has('cohavero_enabled') ||
              metaJs.has('cohavero_engines') ||
              metaJs.has('cohavero_locked');
            if (hasFlat) {
              if (metaJs.has('cohavero_enabled')) enabled = parseBoolValue(metaJs.get('cohavero_enabled'), true);
              if (metaJs.has('cohavero_engines')) engines = parseEnginesValue(metaJs.get('cohavero_engines'));
              if (metaJs.has('cohavero_locked')) locked = parseBoolValue(metaJs.get('cohavero_locked'), false);
            } else if (isMap(metaNode) && findLegacyCohaveroMap(metaNode)) {
              const legacy = metaJs.get('cohavero');
              if (legacy instanceof Map) {
                if (legacy.has('enabled')) enabled = parseBoolValue(legacy.get('enabled'), true);
                if (legacy.has('engines')) engines = parseEnginesValue(legacy.get('engines'));
                if (legacy.has('locked')) locked = parseBoolValue(legacy.get('locked'), false);
              }
            }
          }
        }
      } catch {
        // Keep skill listable even if YAML contains unresolved aliases; updateSkill enforces fail-closed 409.
      }
    }
  }

  return {
    skill: {
      name,
      scope,
      description,
      enabled,
      engines,
      locked,
      body: body.replace(/^\r?\n/, '').trimEnd(),
      skillFilePath,
      skillDir,
      hash: contentHash(rawBytes),
      updatedAt,
      files,
    },
  };
}

export function serializeSkillMarkdown(skill: {
  name: string;
  description: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  body: string;
}): string {
  // agentskills.io specification requires metadata to be a flat map<string, string>
  const enginesValue = skill.engines === 'all' ? 'all' : skill.engines.join(',');
  const lines = [
    '---',
    `name: ${formatYamlString(skill.name)}`,
    `description: ${formatYamlString(skill.description.trim())}`,
    'metadata:',
    `  cohavero_enabled: ${JSON.stringify(skill.enabled ? 'true' : 'false')}`,
    `  cohavero_engines: ${JSON.stringify(enginesValue)}`,
    `  cohavero_locked: ${JSON.stringify(skill.locked ? 'true' : 'false')}`,
    '---',
    '',
    skill.body.replace(/\r\n/g, '\n').trimEnd(),
    '',
  ];
  return lines.join('\n');
}

interface SourcePatch {
  start: number;
  end: number;
  text: string;
}

function lineStartOf(src: string, offset: number): number {
  const nl = src.lastIndexOf('\n', Math.max(0, offset - 1));
  return nl === -1 ? 0 : nl + 1;
}

function indentOfOffset(src: string, offset: number): string {
  const ls = lineStartOf(src, offset);
  const m = src.slice(ls, offset).match(/^ */);
  return m ? m[0] : '';
}

function findFlowCloseBrace(mapNode: YAMLMap): number | null {
  const tok = mapNode.srcToken as {type?: string; end?: Array<{type?: string; offset?: number}>} | undefined;
  if (!tok || tok.type !== 'flow-collection' || !Array.isArray(tok.end)) return null;
  const endTok = tok.end.find((t) => t.type === 'flow-map-end');
  return typeof endTok?.offset === 'number' ? endTok.offset : null;
}

function flowHasTrailingComma(mapNode: YAMLMap): boolean {
  const tok = mapNode.srcToken as {
    items?: Array<{key?: unknown; value?: unknown; start?: Array<{type?: string}>}>;
  } | undefined;
  const items = tok?.items;
  if (!Array.isArray(items) || items.length === 0) return false;
  const last = items[items.length - 1];
  return !last.key && !last.value && Array.isArray(last.start) && last.start.some((t) => t.type === 'comma');
}

function pairRawSlices(src: string, pair: Pair<unknown, unknown>): {keySlice: string; valueSlice: string} | null {
  if (!isNode(pair.key) || !Array.isArray(pair.key.range)) return null;
  const keySlice = src.slice(pair.key.range[0], pair.key.range[1]);
  if (pair.value === null || pair.value === undefined) {
    return {keySlice, valueSlice: '__YAML_NULL_NODE__'};
  }
  if (!isNode(pair.value) || !Array.isArray(pair.value.range)) return null;
  return {keySlice, valueSlice: src.slice(pair.value.range[0], pair.value.range[1])};
}

function findScalarKeyPair(mapNode: YAMLMap, keyName: string): Pair<unknown, unknown> | undefined {
  return mapNode.items.find((p) => isScalar(p.key) && p.key.value === keyName);
}

/**
 * Lossless surgical CST byte-splicer for SKILL.md frontmatter.
 * Never re-serializes untouched external fields (top-level or metadata), preserving exact
 * raw YAML source bytes: scientific-notation SKUs (`1E3`), 64-bit/arbitrary-precision IDs
 * (`1234567890123456789`), microsecond & midnight UTC timestamps, leading `\t` in TSV/Makefile,
 * `|+` trailing newlines, `description: >-` lists, `!!set`/`!!omap`/`!!binary`, `\u0085` escapes,
 * comments, and quote styles. Verified by dual-gate raw-slice + YAML 1.1 round-trip checks before disk write.
 */
function updateSkillMarkdownLossless(
  existingBytes: Buffer,
  next: {
    name: string;
    description: string;
    enabled: boolean;
    engines: HarnessEngineFilter;
    locked: boolean;
    body: string;
  },
): string {
  const text = UTF8_DECODER.decode(existingBytes);
  const split = splitFrontmatter(text);
  const rejectYaml = (msg: string): never => {
    throw new HarnessStorageError('unsupported_metadata_yaml', 409, msg);
  };

  if (split.unclosedFrontmatter) {
    throw rejectYaml('Unclosed YAML frontmatter header in SKILL.md; save blocked to protect the source file.');
  }

  if (!split.hasFrontmatter) {
    return serializeSkillMarkdown(next);
  }

  const hadCrlf = split.fmRaw.includes('\r\n') || text.includes('\r\n');
  const fmNorm = split.fmRaw.replace(/\r\n/g, '\n');
  const parseOpts = {...YAML_PARSE_OPTIONS, keepSourceTokens: true};
  const doc: Document = parseDocument(fmNorm, parseOpts);
  const hasCustomTagDirective = Object.entries(doc.directives?.tags || {}).some(
    ([handle, prefix]) => !(handle === '!!' && prefix === 'tag:yaml.org,2002:') && !(handle === '!' && prefix === '!'),
  );
  if (doc.errors.length > 0 || hasCustomTagDirective) {
    throw rejectYaml('SKILL.md frontmatter contains unsupported or invalid YAML syntax; save blocked.');
  }
  if (doc.contents === null) {
    const created = serializeSkillMarkdown(next);
    return hadCrlf ? created.replace(/\n/g, '\r\n') : created;
  }
  if (!isMap(doc.contents)) {
    throw rejectYaml('SKILL.md frontmatter must be a YAML mapping; save blocked to prevent data loss.');
  }
  const root: YAMLMap = doc.contents;

  let origJs: unknown;
  try {
    origJs = doc.toJS({mapAsMap: true});
  } catch {
    throw rejectYaml('SKILL.md frontmatter contains unresolved YAML references; save blocked.');
  }

  const metaPair = findScalarKeyPair(root, 'metadata');
  const metaNode = metaPair?.value;
  if (!metaPair && origJs instanceof Map && origJs.has('metadata')) {
    const inheritedMeta = origJs.get('metadata');
    if (inheritedMeta !== null && inheritedMeta !== undefined) {
      throw rejectYaml(
        'metadata section in SKILL.md is inherited via YAML merge key <<; save blocked to avoid hiding inherited fields.',
      );
    }
  }
  if (metaNode !== undefined && metaNode !== null && !(isScalar(metaNode) && metaNode.value === null)) {
    if (!isMap(metaNode) || metaNode.anchor) {
      throw rejectYaml(
        'metadata section in SKILL.md uses an unsupported YAML form (alias, anchor, or non-mapping); save blocked.',
      );
    }
  }

  const descPair = findScalarKeyPair(root, 'description');
  const descNode = descPair?.value;
  if (descNode !== undefined && descNode !== null && !isScalar(descNode)) {
    throw rejectYaml('description field in SKILL.md is not a scalar; save blocked.');
  }
  const effectiveDesc = isScalar(descNode)
    ? descNode.value
    : !descPair && origJs instanceof Map
      ? origJs.get('description')
      : undefined;
  if (!descPair && effectiveDesc !== undefined && effectiveDesc !== null && typeof effectiveDesc !== 'string') {
    throw rejectYaml('Inherited description field in SKILL.md is not a string; save blocked.');
  }
  const existingDescTrimmed = typeof effectiveDesc === 'string' ? effectiveDesc.trim() : null;
  const descChanged = existingDescTrimmed === null || next.description !== existingDescTrimmed;
  if (descChanged && isScalar(descNode) && descNode.anchor) {
    throw rejectYaml('description field in SKILL.md has a YAML anchor; save blocked to avoid breaking references.');
  }

  const namePair = findScalarKeyPair(root, 'name');
  const nameNode = namePair?.value;
  const effectiveName = isScalar(nameNode)
    ? nameNode.value
    : !namePair && origJs instanceof Map
      ? origJs.get('name')
      : undefined;
  const nameChanged = effectiveName !== next.name;
  if (nameChanged && isNode(nameNode) && 'anchor' in nameNode && nameNode.anchor) {
    throw rejectYaml('name field in SKILL.md has a YAML anchor; save blocked to avoid breaking references.');
  }

  const patches: SourcePatch[] = [];
  const replaceScalarValue = (pair: Pair<unknown, unknown>, formattedValue: string, isFlowContext: boolean) => {
    const val = pair.value;
    if (isNode(val) && Array.isArray(val.range)) {
      const [vs, ve] = val.range;
      if (vs === ve) {
        const space = vs > 0 && fmNorm[vs - 1] === ' ' ? '' : ' ';
        patches.push({start: vs, end: ve, text: space + formattedValue});
      } else {
        const orig = fmNorm.slice(vs, ve);
        const trailNl = !isFlowContext && orig.endsWith('\n') ? '\n' : '';
        patches.push({start: vs, end: ve, text: formattedValue + trailNl});
      }
      return;
    }
    const tok = pair.srcToken as {sep?: Array<{type?: string; offset?: number; source?: string}>} | undefined;
    const colonTok = Array.isArray(tok?.sep) ? tok.sep.find((t) => t.type === 'map-value-ind') : null;
    if (!colonTok || typeof colonTok.offset !== 'number' || typeof colonTok.source !== 'string') {
      rejectYaml('Could not determine YAML value range for safe update; source file left unchanged.');
    }
    const insertAt = colonTok!.offset! + colonTok!.source!.length;
    patches.push({start: insertAt, end: insertAt, text: ' ' + formattedValue});
  };

  // Track top-level keys that are completely absent and need appending
  const missingTopEntries: Array<[string, string]> = [];
  if (nameChanged) {
    const formattedName = formatYamlString(next.name);
    if (namePair) replaceScalarValue(namePair, formattedName, !!root.flow);
    else missingTopEntries.push(['name', formattedName]);
  }
  if (descChanged) {
    const formattedDesc = formatYamlString(next.description);
    if (descPair) replaceScalarValue(descPair, formattedDesc, !!root.flow);
    else missingTopEntries.push(['description', formattedDesc]);
  }

  const enabledStr = next.enabled ? 'true' : 'false';
  const enginesValue = next.engines === 'all' ? 'all' : next.engines.join(',');
  const lockedStr = next.locked ? 'true' : 'false';
  const desiredMeta: Array<[string, string]> = [
    ['cohavero_enabled', JSON.stringify(enabledStr)],
    ['cohavero_engines', JSON.stringify(enginesValue)],
    ['cohavero_locked', JSON.stringify(lockedStr)],
  ];

  let migratedLegacy = false;

  if (isMap(metaNode) && metaPair && isNode(metaPair.key) && Array.isArray(metaPair.key.range)) {
    const legacyMap = findLegacyCohaveroMap(metaNode);
    const legacyPair = legacyMap ? findScalarKeyPair(metaNode, 'cohavero') : undefined;
    migratedLegacy = legacyPair !== undefined;

    if (migratedLegacy && legacyPair) {
      if (
        !isNode(legacyPair.key) ||
        !Array.isArray(legacyPair.key.range) ||
        !isNode(legacyPair.value) ||
        !Array.isArray(legacyPair.value.range)
      ) {
        throw rejectYaml('Could not safely migrate metadata.cohavero section; source file left unchanged.');
      }
      const lKeyRange = legacyPair.key.range;
      const lValRange = legacyPair.value.range;
      if (metaNode.flow) {
        // Replace legacy `cohavero: {...}` in place inside flow mapping with the three flat keys
        const rep = desiredMeta.map(([k, v]) => `${k}: ${v}`).join(', ');
        patches.push({start: lKeyRange[0], end: lValRange[1], text: rep});
      } else {
        // Replace legacy block `cohavero:\n  ...` in place with the three flat keys at the exact same indent
        const itemIndent = indentOfOffset(fmNorm, lKeyRange[0]);
        const start = lineStartOf(fmNorm, lKeyRange[0]);
        let end = lValRange[2];
        if (end < fmNorm.length && fmNorm[end - 1] !== '\n' && fmNorm[end] === '\n') end++;
        const lines = desiredMeta.map(([k, v]) => `${itemIndent}${k}: ${v}`).join('\n') + '\n';
        patches.push({start, end, text: lines});
      }
    } else {
      const missingMeta: Array<[string, string]> = [];
      for (const [k, v] of desiredMeta) {
        const existing = findScalarKeyPair(metaNode, k);
        if (existing) replaceScalarValue(existing, v, !!metaNode.flow);
        else missingMeta.push([k, v]);
      }
      if (missingMeta.length > 0) {
        if (metaNode.flow) {
          const closePos = findFlowCloseBrace(metaNode);
          if (closePos === null || !Array.isArray(metaNode.range)) {
            rejectYaml('Could not determine metadata flow mapping boundary; source file left unchanged.');
          }
          const hasItems = metaNode.items.length > 0;
          const hasTrail = flowHasTrailingComma(metaNode);
          const beforeClose = fmNorm.slice(metaNode.range![0], closePos!);
          const multiline = beforeClose.includes('\n');
          const parentIndent = indentOfOffset(fmNorm, metaPair.key.range[0]);
          const flowItemIndent = parentIndent + '  ';
          const pairsText = missingMeta.map(([k, v]) => `${k}: ${v}`).join(', ');
          let ins: string;
          if (!hasItems) {
            ins = pairsText;
          } else if (multiline) {
            const prefixOnNewLine = closePos! > 0 && fmNorm[closePos! - 1] === '\n' ? flowItemIndent : `\n${flowItemIndent}`;
            ins = hasTrail ? `${prefixOnNewLine}${pairsText}\n${parentIndent}` : `${prefixOnNewLine}, ${pairsText}\n${parentIndent}`;
          } else {
            ins = hasTrail ? ` ${pairsText}` : `, ${pairsText}`;
          }
          patches.push({start: closePos!, end: closePos!, text: ins});
        } else {
          if (!Array.isArray(metaNode.range)) {
            rejectYaml('Could not determine metadata section range; source file left unchanged.');
          }
          const firstKey = metaNode.items[0]?.key;
          const parentIndent = indentOfOffset(fmNorm, metaPair.key.range[0]);
          const itemIndent =
            isNode(firstKey) && Array.isArray(firstKey.range) ? indentOfOffset(fmNorm, firstKey.range[0]) : parentIndent + '  ';
          const insertAt = metaNode.range![2];
          const needLeadingNl = insertAt > 0 && fmNorm[insertAt - 1] !== '\n';
          const lines = missingMeta.map(([k, v]) => `${itemIndent}${k}: ${v}`).join('\n');
          patches.push({start: insertAt, end: insertAt, text: (needLeadingNl ? '\n' : '') + lines + '\n'});
        }
      }
    }
  } else if (metaPair && isNode(metaPair.key) && Array.isArray(metaPair.key.range)) {
    // metadata key exists with null/empty value (e.g. `metadata:`, `metadata: ~`, `metadata: null`)
    const flowText = `{${desiredMeta.map(([k, v]) => `${k}: ${v}`).join(', ')}}`;
    if (root.flow) {
      replaceScalarValue(metaPair, flowText, true);
    } else {
      const parentIndent = indentOfOffset(fmNorm, metaPair.key.range[0]);
      const itemIndent = parentIndent + '  ';
      const lines = desiredMeta.map(([k, v]) => `${itemIndent}${k}: ${v}`).join('\n');
      const val = metaPair.value;
      if (isNode(val) && Array.isArray(val.range) && val.range[0] < val.range[1]) {
        const [vs, ve] = val.range;
        const lineEnd = fmNorm.indexOf('\n', ve);
        const hasTrailingComment = lineEnd !== -1 && fmNorm.slice(ve, lineEnd).trim().length > 0;
        if (hasTrailingComment) {
          patches.push({start: vs, end: ve, text: ''});
          patches.push({start: lineEnd + 1, end: lineEnd + 1, text: lines + '\n'});
        } else {
          const replaceEnd = lineEnd === -1 ? fmNorm.length : lineEnd + 1;
          patches.push({start: vs, end: replaceEnd, text: `\n${lines}\n`});
        }
      } else {
        const keyEnd = metaPair.key.range[1];
        const lineEnd = fmNorm.indexOf('\n', keyEnd);
        const insertAt = lineEnd === -1 ? fmNorm.length : lineEnd + 1;
        patches.push({start: insertAt, end: insertAt, text: (lineEnd === -1 ? '\n' : '') + lines + '\n'});
      }
    }
  } else {
    // No metadata key present at all
    if (root.flow) {
      missingTopEntries.push(['metadata', `{${desiredMeta.map(([k, v]) => `${k}: ${v}`).join(', ')}}`]);
    } else {
      missingTopEntries.push(['metadata', '\n' + desiredMeta.map(([k, v]) => `  ${k}: ${v}`).join('\n')]);
    }
  }

  if (missingTopEntries.length > 0) {
    if (root.flow) {
      const closePos = findFlowCloseBrace(root);
      if (closePos === null || !Array.isArray(root.range)) {
        rejectYaml('Could not determine SKILL.md flow frontmatter boundary; source file left unchanged.');
      }
      const hasItems = root.items.length > 0;
      const hasTrail = flowHasTrailingComma(root);
      const beforeClose = fmNorm.slice(root.range![0], closePos!);
      const multiline = beforeClose.includes('\n');
      const pairsText = missingTopEntries.map(([k, v]) => `${k}: ${v}`).join(', ');
      let ins: string;
      if (!hasItems) ins = pairsText;
      else if (multiline) {
        const prefix = closePos! > 0 && fmNorm[closePos! - 1] === '\n' ? '  ' : '\n  ';
        ins = hasTrail ? `${prefix}${pairsText}\n` : `${prefix}, ${pairsText}\n`;
      } else {
        ins = hasTrail ? ` ${pairsText}` : `, ${pairsText}`;
      }
      patches.push({start: closePos!, end: closePos!, text: ins});
    } else {
      const lines = missingTopEntries
        .map(([k, v]) => (v.startsWith('\n') ? `${k}:${v}` : `${k}: ${v}`))
        .join('\n');
      const needNl = fmNorm.length > 0 && !fmNorm.endsWith('\n');
      patches.push({start: fmNorm.length, end: fmNorm.length, text: (needNl ? '\n' : '') + lines + '\n'});
    }
  }

  // Apply non-overlapping surgical byte patches back-to-front onto original fmNorm
  patches.sort((a, b) => b.start - a.start || b.end - a.end);
  let outFm = fmNorm;
  for (let i = 0; i < patches.length; i++) {
    if (i > 0 && patches[i].end > patches[i - 1].start) {
      rejectYaml('Overlapping byte ranges while updating YAML frontmatter; source file left unchanged.');
    }
    outFm = outFm.slice(0, patches[i].start) + patches[i].text + outFm.slice(patches[i].end);
  }
  if (outFm && !outFm.endsWith('\n')) outFm += '\n';

  const bodyNorm = next.body.replace(/\r\n/g, '\n').trimEnd();
  const markdownLf = `---\n${outFm}---\n\n${bodyNorm}\n`;
  const markdown = hadCrlf ? markdownLf.replace(/\n/g, '\r\n') : markdownLf;

  // --- Dual fail-closed round-trip verification gate before touching disk ---
  // Gate 1: Full YAML 1.1 parse + semantic value check for managed fields.
  const reSplit = splitFrontmatter(markdown);
  if (!reSplit.hasFrontmatter || reSplit.unclosedFrontmatter) {
    rejectYaml('YAML frontmatter integrity check failed (broken --- delimiter); source file left unchanged.');
  }
  const reFm = reSplit.fmRaw.replace(/\r\n/g, '\n');
  const reDoc: Document = parseDocument(reFm, parseOpts);
  if (reDoc.errors.length > 0 || !isMap(reDoc.contents)) {
    throw rejectYaml('Generated YAML frontmatter failed re-parse; source file left unchanged.');
  }
  const reRoot: YAMLMap = reDoc.contents;
  let reJsRaw: unknown;
  try {
    reJsRaw = reDoc.toJS({mapAsMap: true});
  } catch {
    throw rejectYaml('Generated YAML frontmatter failed semantic check; source file left unchanged.');
  }
  if (!(reJsRaw instanceof Map)) {
    throw rejectYaml('Generated YAML frontmatter is not a mapping; source file left unchanged.');
  }
  const reJs = reJsRaw;
  const reMetaJs = reJs.get('metadata');
  if (
    !(reMetaJs instanceof Map) ||
    reMetaJs.get('cohavero_enabled') !== enabledStr ||
    reMetaJs.get('cohavero_engines') !== enginesValue ||
    reMetaJs.get('cohavero_locked') !== lockedStr
  ) {
    throw rejectYaml('Verification of metadata.cohavero_* fields failed; source file left unchanged.');
  }
  if (reJs.get('name') !== next.name) {
    throw rejectYaml('Verification of name field failed; source file left unchanged.');
  }
  const reDesc = reJs.get('description');
  if (typeof reDesc !== 'string' || reDesc.trim() !== next.description) {
    throw rejectYaml('Verification of description field failed; source file left unchanged.');
  }

  // Gate 2: Exact RAW BYTE-SLICE equality of EVERY untouched top-level & metadata key+value in the YAML source.
  // Guarantees zero precision loss, zero type coercion, zero tab/newline/comment mutation regardless of YAML parser.
  const reTopByKeySlice = new Map<string, string>();
  for (const p of reRoot.items) {
    const sl = pairRawSlices(reFm, p);
    if (sl) reTopByKeySlice.set(sl.keySlice, sl.valueSlice);
  }
  for (const p of root.items) {
    const keyVal = isScalar(p.key) ? p.key.value : undefined;
    if (keyVal === 'name' && nameChanged) continue;
    if (keyVal === 'description' && descChanged) continue;
    if (keyVal === 'metadata') continue;
    const origSl = pairRawSlices(fmNorm, p);
    if (!origSl || reTopByKeySlice.get(origSl.keySlice) !== origSl.valueSlice) {
      throw rejectYaml(
        `Byte-level preservation check failed for external field ${String(keyVal ?? origSl?.keySlice ?? '?')}; source file left unchanged.`,
      );
    }
  }

  if (isMap(metaNode)) {
    const reMetaNode = findScalarKeyPair(reRoot, 'metadata')?.value;
    if (!isMap(reMetaNode)) {
      throw rejectYaml('Generated metadata section is not a mapping; source file left unchanged.');
    }
    const reMetaByKeySlice = new Map<string, string>();
    for (const p of reMetaNode.items) {
      const sl = pairRawSlices(reFm, p);
      if (sl) reMetaByKeySlice.set(sl.keySlice, sl.valueSlice);
    }
    for (const p of metaNode.items) {
      const mk = isScalar(p.key) ? p.key.value : undefined;
      if (mk === 'cohavero_enabled' || mk === 'cohavero_engines' || mk === 'cohavero_locked') continue;
      if (migratedLegacy && mk === 'cohavero') continue;
      const origSl = pairRawSlices(fmNorm, p);
      if (!origSl || reMetaByKeySlice.get(origSl.keySlice) !== origSl.valueSlice) {
        rejectYaml(
          `Byte-level preservation check failed for external field metadata.${String(mk ?? origSl?.keySlice ?? '?')}; source file left unchanged.`,
        );
      }
    }
  }

  // Gate 3: Effective resolved YAML 1.1 semantic check (including inherited merge keys & effective metadata!)
  if (origJs instanceof Map) {
    for (const [k, origVal] of origJs.entries()) {
      if (k === 'name') {
        if (!nameChanged && !deepStrictYamlEqual(origVal, reJs.get('name'))) {
          throw rejectYaml('Effective name immutability check failed; source file left unchanged.');
        }
        continue;
      }
      if (k === 'description') {
        if (!descChanged && !deepStrictYamlEqual(origVal, reJs.get('description'))) {
          throw rejectYaml('Effective description immutability check failed; source file left unchanged.');
        }
        continue;
      }
      if (k === 'metadata') {
        if (origVal instanceof Map) {
          for (const [mk, mv] of origVal.entries()) {
            if (mk === 'cohavero_enabled' || mk === 'cohavero_engines' || mk === 'cohavero_locked') continue;
            if (migratedLegacy && mk === 'cohavero') continue;
            if (!reMetaJs.has(mk) || !deepStrictYamlEqual(mv, reMetaJs.get(mk))) {
              throw rejectYaml(
                `Effective field preservation check failed for metadata.${String(mk)}; source file left unchanged.`,
              );
            }
          }
        } else if (origVal !== null && origVal !== undefined) {
          throw rejectYaml('Effective metadata section is not a mapping; source file left unchanged.');
        }
        continue;
      }
      if (!reJs.has(k) || !deepStrictYamlEqual(origVal, reJs.get(k))) {
        throw rejectYaml(`Semantic preservation check failed for field ${String(k)}; source file left unchanged.`);
      }
    }
  }

  return markdown;
}

// --- Atomic file operations with lock (stale-PID recovery) + CAS ---

const STALE_LOCK_FALLBACK_MS = 30_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function tryReclaimStaleLock(lockPath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return false;

  let stale = false;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        stale = !isPidAlive(parsed.pid);
      } else {
        stale = Date.now() - stat.mtimeMs > STALE_LOCK_FALLBACK_MS;
      }
    } else {
      stale = Date.now() - stat.mtimeMs > STALE_LOCK_FALLBACK_MS;
    }
  } catch {
    stale = Date.now() - stat.mtimeMs > STALE_LOCK_FALLBACK_MS;
  }

  if (!stale) return false;
  const tombstone = `${lockPath}.stale.${randomUUID()}`;
  try {
    fs.renameSync(lockPath, tombstone);
    try { fs.unlinkSync(tombstone); } catch {}
    return true;
  } catch {
    return false;
  }
}

function withFileLock<T>(baseDir: string, filePath: string, fn: () => T): T {
  assertNoSymlinkBelow(baseDir, filePath);
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, {recursive: true});
  assertNoSymlinkBelow(baseDir, filePath);
  const lockPath = `${filePath}.lock`;
  let lockFd: number | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      lockFd = fs.openSync(lockPath, 'wx');
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        if (attempt === 0 && tryReclaimStaleLock(lockPath)) continue;
        throw new HarnessStorageError(
          'harness_locked',
          423,
          'Harness file is currently being saved by another process; retry in a moment',
        );
      }
      throw error;
    }
  }
  try {
    const owner = JSON.stringify({pid: process.pid, createdAt: Date.now(), token: randomUUID()});
    fs.writeFileSync(lockFd!, owner, 'utf8');
    fs.fsyncSync(lockFd!);
    return fn();
  } finally {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {}
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

function writeAtomicLocked(filePath: string, bytes: Buffer, expectedHash?: string): string {
  const exists = fs.existsSync(filePath);
  const currentHash = exists ? contentHash(fs.readFileSync(filePath)) : ABSENT_HASH;
  if (expectedHash !== undefined && expectedHash !== currentHash) {
    throw new HarnessStorageError(
      'harness_conflict',
      409,
      expectedHash === ABSENT_HASH && exists
        ? 'File already exists on disk. Open it for editing or choose a different name.'
        : 'File changed on disk. Reload before saving again.',
    );
  }
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx');
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
  return contentHash(bytes);
}

// --- Scope readers ---

function listSkillCompanionFiles(skillDir: string): HarnessSkillFile[] {
  const result: HarnessSkillFile[] = [];
  for (const folder of SKILL_COMPANION_FOLDERS) {
    const folderPath = path.join(skillDir, folder);
    if (!fs.existsSync(folderPath)) continue;
    const stat = fs.lstatSync(folderPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;

    const walk = (dir: string, depth: number) => {
      if (depth > 5 || result.length >= MAX_COMPANION_FILES) return;
      for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
        if (result.length >= MAX_COMPANION_FILES) return;
        if (entry.isSymbolicLink()) continue;
        if (entry.name.endsWith('.lock') || entry.name.endsWith('.tmp')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const st = fs.statSync(full);
          const rel = path.relative(skillDir, full).replaceAll('\\', '/');
          const bytes = st.size;
          const fileHash = bytes <= MAX_COMPANION_FILE_BYTES ? contentHash(fs.readFileSync(full)) : `size:${bytes}`;
          result.push({relativePath: rel, folder, bytes, hash: fileHash});
        }
      }
    };
    walk(folderPath, 1);
  }
  return result.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

export function readScopeCollection(
  scopeRoot: string,
  scope: HarnessScope,
  selection?: {skills: readonly string[]; skipRules?: boolean},
): ScopeCollectionRead {
  const rules: HarnessRule[] = [];
  const skills: HarnessSkill[] = [];
  const warnings: string[] = [];

  if (!fs.existsSync(scopeRoot)) return {rules, skills, warnings};
  if (fs.lstatSync(scopeRoot).isSymbolicLink()) {
    warnings.push(`Harness directory (${scope}) is a symlink and was skipped.`);
    return {rules, skills, warnings};
  }

  // 1. Rules (<scopeRoot>/rules/*.md)
  const rulesDir = path.join(scopeRoot, 'rules');
  if (!selection?.skipRules && fs.existsSync(rulesDir)) {
    const rStat = fs.lstatSync(rulesDir);
    if (rStat.isDirectory() && !rStat.isSymbolicLink()) {
      for (const entry of fs.readdirSync(rulesDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        if (!entry.name.toLowerCase().endsWith('.md')) continue;
        const id = entry.name.slice(0, -3);
        if (!RULE_ID_RE.test(id) || id.includes('..') || WINDOWS_RESERVED_RE.test(id)) {
          warnings.push(`Rule "${entry.name}" (${scope}) has an invalid filename and was skipped.`);
          continue;
        }
        const filePath = path.join(rulesDir, entry.name);
        try {
          const stat = fs.statSync(filePath);
          if (stat.size > MAX_RULE_BODY_BYTES + 16384) {
            warnings.push(`Rule "${id}" (${scope}) exceeds the size limit and was skipped.`);
            continue;
          }
          const raw = fs.readFileSync(filePath);
          rules.push(parseRuleMarkdown(raw, filePath, scope, id, stat.mtime.toISOString()));
        } catch (error) {
          warnings.push(`Failed to read rule "${id}" (${scope}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else if (rStat.isSymbolicLink()) {
      warnings.push(`Rules directory (${scope}) is a symlink and was skipped.`);
    }
  }

  // 2. Skills (<scopeRoot>/skills/<name>/SKILL.md)
  const skillsDir = path.join(scopeRoot, 'skills');
  if ((!selection || selection.skills.length) && fs.existsSync(skillsDir)) {
    const sStat = fs.lstatSync(skillsDir);
    if (sStat.isDirectory() && !sStat.isSymbolicLink()) {
      for (const entry of fs.readdirSync(skillsDir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const name = entry.name;
        if (selection && !selection.skills.includes(name)) continue;
        if (!SKILL_NAME_RE.test(name) || name.includes('--') || WINDOWS_RESERVED_RE.test(name)) {
          warnings.push(`Skill directory "${name}" (${scope}) does not match agentskills.io naming rules and was skipped.`);
          continue;
        }
        const skillDir = path.join(skillsDir, name);
        const skillFilePath = path.join(skillDir, 'SKILL.md');
        if (!fs.existsSync(skillFilePath)) continue;
        try {
          const lstat = fs.lstatSync(skillFilePath);
          if (!lstat.isFile() || lstat.isSymbolicLink()) {
            warnings.push(`SKILL.md for skill "${name}" (${scope}) is a symlink and was skipped.`);
            continue;
          }
          if (lstat.size > MAX_SKILL_BODY_BYTES + 16384) {
            warnings.push(`SKILL.md for skill "${name}" (${scope}) exceeds the size limit and was skipped.`);
            continue;
          }
          const raw = fs.readFileSync(skillFilePath);
          const files = selection ? [] : listSkillCompanionFiles(skillDir);
          const parsed = parseSkillMarkdown(raw, skillFilePath, skillDir, scope, name, files, lstat.mtime.toISOString());
          skills.push(parsed.skill);
        } catch (error) {
          warnings.push(`Failed to read skill "${name}" (${scope}): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else if (sStat.isSymbolicLink()) {
      warnings.push(`Skills directory (${scope}) is a symlink and was skipped.`);
    }
  }

  rules.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return {rules, skills, warnings};
}

// --- Rule CRUD ---

function validateRuleInput(input: HarnessRuleInput, scope: HarnessScope): {
  title: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  applyToWorkers?: boolean;
  order: number;
  body: string;
} {
  if (!input || typeof input !== 'object') {
    throw new HarnessStorageError('invalid_rule', 400, 'Expected a rule object');
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 160 || /[\u0000-\u001f]/.test(title)) {
    throw new HarnessStorageError('invalid_rule_title', 400, 'Rule title must be 1-160 printable characters');
  }
  const body = typeof input.body === 'string' ? input.body : '';
  if (body.includes('\0') || Buffer.byteLength(body, 'utf8') > MAX_RULE_BODY_BYTES) {
    throw new HarnessStorageError('invalid_rule_body', 400, 'Rule body exceeds 128 KB or contains invalid characters');
  }
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
  const engines = normalizeEngineFilter(input.engines);
  const locked = input.locked !== undefined ? Boolean(input.locked) : false;
  const orderRaw = input.order !== undefined ? Number(input.order) : 100;
  if (!Number.isFinite(orderRaw)) {
    throw new HarnessStorageError('invalid_rule_order', 400, 'order must be a finite number');
  }
  const order = Math.max(-9999, Math.min(99999, Math.trunc(orderRaw)));
  if (input.applyToWorkers !== undefined && (typeof input.applyToWorkers !== 'boolean' || (scope === 'lane' && input.applyToWorkers))) {
    throw new HarnessStorageError('invalid_rule', 400, 'Only global and project rules can apply to workers.');
  }
  return {title, enabled, engines, locked, order, body, applyToWorkers: scope === 'lane' ? undefined : input.applyToWorkers};
}

export function createRule(scopeRoot: string, scope: HarnessScope, input: HarnessRuleInput): HarnessRule {
  const valid = validateRuleInput(input, scope);
  const id = validateRuleId(input.id?.trim() || slugifyRuleId(valid.title));
  const filePath = path.join(scopeRoot, 'rules', `${id}.md`);
  const markdown = serializeRuleMarkdown({id, ...valid});
  const bytes = Buffer.from(markdown, 'utf8');

  return withFileLock(scopeRoot, filePath, () => {
    if (fs.existsSync(filePath)) {
      throw new HarnessStorageError('rule_exists', 409, `Rule with ID "${id}" already exists in this scope`);
    }
    writeAtomicLocked(filePath, bytes, ABSENT_HASH);
    const stat = fs.statSync(filePath);
    return parseRuleMarkdown(bytes, filePath, scope, id, stat.mtime.toISOString());
  });
}

// Keep unrelated frontmatter, including fields added by other tools. Leave an
// unchanged header byte-for-byte intact, even if an old client omits the flag.
function mergeRule(raw: Buffer, scope: HarnessScope, id: string, next: ReturnType<typeof validateRuleInput>) {
  const prior = parseRuleMarkdown(raw, '', scope, id, null);
  const source = raw.toString('utf8');
  const {hasFrontmatter, unclosedFrontmatter, fmRaw, body} = splitFrontmatter(source);
  const invalid = () => new HarnessStorageError('invalid_rule', 400, 'Cannot safely update rule frontmatter');
  if (unclosedFrontmatter) throw invalid();
  if (!hasFrontmatter || !fmRaw.trim()) return Buffer.from(serializeRuleMarkdown({id, ...next}));
  const doc = parseDocument(fmRaw, YAML_PARSE_OPTIONS);
  if (doc.errors.length || !isMap(doc.contents)) throw invalid();
  let changed = false;
  let flagOnly = true;
  for (const key of ['title','enabled','engines','locked','order','applyToWorkers'] as const) {
    if (next[key] === undefined || JSON.stringify(next[key]) === JSON.stringify(prior[key])) continue;
    if (key !== 'applyToWorkers') flagOnly = false;
    doc.set(key, next[key]);
    changed = true;
  }
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  const head = source.slice(0, source.length - body.length);
  let header = head;
  if (changed) {
    // When just opting in or out, splice the scalar instead of normalizing a
    // hand-authored YAML document (comments, quotes, custom keys and spacing).
    let updated = doc.toString({lineWidth: 0}).replace(/\r?\n/g, nl);
    if (flagOnly && !doc.contents.flow) {
      const original = parseDocument(fmRaw, YAML_PARSE_OPTIONS);
      const flag = original.get('applyToWorkers', true);
      if (!original.has('applyToWorkers')) updated = 'applyToWorkers: ' + next.applyToWorkers + nl + fmRaw;
      else if (isScalar(flag) && flag.range && !flag.anchor) {
        updated = fmRaw.slice(0, flag.range[0]) + next.applyToWorkers + fmRaw.slice(flag.range[1]);
      }
    }
    header = head.replace(fmRaw, () => updated);
  }
  const result = Buffer.from(header + (prior.body === next.body.trimEnd() ? body : nl + next.body.trimEnd().replace(/\r?\n/g, nl) + nl));
  const checked = parseRuleMarkdown(result, '', scope, id, null);
  if (checked.applyToWorkers !== (next.applyToWorkers ?? prior.applyToWorkers)) throw invalid();
  return result;
}

export function updateRule(scopeRoot: string, scope: HarnessScope, ruleId: string, input: HarnessRuleInput): HarnessRule {
  const id = validateRuleId(ruleId);
  const valid = validateRuleInput(input, scope);
  const filePath = path.join(scopeRoot, 'rules', `${id}.md`);
  return withFileLock(scopeRoot, filePath, () => {
    if (!fs.existsSync(filePath)) {
      throw new HarnessStorageError('rule_not_found', 404, `Rule "${id}" not found`);
    }
    const bytes = mergeRule(fs.readFileSync(filePath), scope, id, valid);
    writeAtomicLocked(filePath, bytes, input.expectedHash);
    const stat = fs.statSync(filePath);
    return parseRuleMarkdown(bytes, filePath, scope, id, stat.mtime.toISOString());
  });
}

export function deleteRule(scopeRoot: string, ruleId: string, expectedHash?: string): {deleted: true; id: string} {
  const id = validateRuleId(ruleId);
  const filePath = path.join(scopeRoot, 'rules', `${id}.md`);
  return withFileLock(scopeRoot, filePath, () => {
    if (!fs.existsSync(filePath)) {
      throw new HarnessStorageError('rule_not_found', 404, `Rule "${id}" not found`);
    }
    if (expectedHash !== undefined) {
      const currentHash = contentHash(fs.readFileSync(filePath));
      if (currentHash !== expectedHash) {
        throw new HarnessStorageError('harness_conflict', 409, 'Rule changed on disk; refresh the list before deleting');
      }
    }
    fs.unlinkSync(filePath);
    return {deleted: true, id};
  });
}

// --- Skill CRUD ---

function validateSkillInput(input: HarnessSkillInput): {
  description: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  body: string;
} {
  if (!input || typeof input !== 'object') {
    throw new HarnessStorageError('invalid_skill', 400, 'Expected a skill object');
  }
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (!description || description.length > 1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(description)) {
    throw new HarnessStorageError(
      'invalid_skill_description',
      400,
      'Skill description (agentskills.io) is required and must not exceed 1024 characters',
    );
  }
  const body = typeof input.body === 'string' ? input.body : '';
  if (body.includes('\0') || Buffer.byteLength(body, 'utf8') > MAX_SKILL_BODY_BYTES) {
    throw new HarnessStorageError('invalid_skill_body', 400, 'SKILL.md body exceeds 256 KB or contains invalid characters');
  }
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
  const engines = normalizeEngineFilter(input.engines);
  const locked = input.locked !== undefined ? Boolean(input.locked) : false;
  return {description, enabled, engines, locked, body};
}

export function createSkill(scopeRoot: string, scope: HarnessScope, input: HarnessSkillInput): HarnessSkill {
  const valid = validateSkillInput(input);
  const name = validateSkillName(input.name || '');
  const skillDir = path.join(scopeRoot, 'skills', name);
  const skillFilePath = path.join(skillDir, 'SKILL.md');
  const markdown = serializeSkillMarkdown({name, ...valid});
  const bytes = Buffer.from(markdown, 'utf8');

  return withFileLock(scopeRoot, skillFilePath, () => {
    if (fs.existsSync(skillFilePath)) {
      throw new HarnessStorageError('skill_exists', 409, `Skill "${name}" already exists in this scope`);
    }
    writeAtomicLocked(skillFilePath, bytes, ABSENT_HASH);
    const stat = fs.statSync(skillFilePath);
    return parseSkillMarkdown(bytes, skillFilePath, skillDir, scope, name, listSkillCompanionFiles(skillDir), stat.mtime.toISOString()).skill;
  });
}

export function updateSkill(scopeRoot: string, scope: HarnessScope, skillName: string, input: HarnessSkillInput): HarnessSkill {
  const name = validateSkillName(skillName);
  const valid = validateSkillInput(input);
  const skillDir = path.join(scopeRoot, 'skills', name);
  const skillFilePath = path.join(skillDir, 'SKILL.md');

  return withFileLock(scopeRoot, skillFilePath, () => {
    if (!fs.existsSync(skillFilePath)) {
      throw new HarnessStorageError('skill_not_found', 404, `Skill "${name}" not found`);
    }
    const existingBytes = fs.readFileSync(skillFilePath);
    const markdown = updateSkillMarkdownLossless(existingBytes, {name, ...valid});
    const bytes = Buffer.from(markdown, 'utf8');
    writeAtomicLocked(skillFilePath, bytes, input.expectedHash);
    const stat = fs.statSync(skillFilePath);
    return parseSkillMarkdown(bytes, skillFilePath, skillDir, scope, name, listSkillCompanionFiles(skillDir), stat.mtime.toISOString()).skill;
  });
}

function assertNoSymlinksRecursively(dir: string, depth = 0): void {
  if (depth > 8) throw new HarnessStorageError('skill_too_deep', 409, 'Skill directory nesting is too deep');
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) throw new HarnessStorageError('harness_symlink', 409, 'Symlink detected inside skill directory');
  if (!st.isDirectory()) return;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new HarnessStorageError('harness_symlink', 409, 'Symlink detected inside skill directory');
    if (entry.isDirectory()) assertNoSymlinksRecursively(child, depth + 1);
  }
}

export function deleteSkill(scopeRoot: string, skillName: string, expectedHash?: string): {deleted: true; name: string} {
  const name = validateSkillName(skillName);
  const skillDir = path.join(scopeRoot, 'skills', name);
  const skillFilePath = path.join(skillDir, 'SKILL.md');
  assertNoSymlinkBelow(scopeRoot, skillDir);
  if (!fs.existsSync(skillDir) || !fs.existsSync(skillFilePath)) {
    throw new HarnessStorageError('skill_not_found', 404, `Skill "${name}" not found`);
  }
  const skillsParent = path.join(scopeRoot, 'skills');
  const lockTarget = path.join(skillsParent, `.${name}.delete`);
  return withFileLock(scopeRoot, lockTarget, () => {
    if (!fs.existsSync(skillFilePath)) {
      throw new HarnessStorageError('skill_not_found', 404, `Skill "${name}" not found`);
    }
    if (expectedHash !== undefined) {
      const currentHash = contentHash(fs.readFileSync(skillFilePath));
      if (currentHash !== expectedHash) {
        throw new HarnessStorageError('harness_conflict', 409, 'SKILL.md changed on disk; refresh the list before deleting');
      }
    }
    assertNoSymlinksRecursively(skillDir);
    fs.rmSync(skillDir, {recursive: true, force: false});
    return {deleted: true, name};
  });
}

// --- Skill Companion File CRUD (scripts/, references/, assets/) ---

export function readSkillCompanionFile(
  scopeRoot: string,
  skillName: string,
  rawRelativePath: string,
): {relativePath: string; folder: SkillCompanionFolder; content: string; bytes: number; hash: string} {
  const name = validateSkillName(skillName);
  const {relativePath, folder} = validateCompanionRelativePath(rawRelativePath);
  const skillDir = path.join(scopeRoot, 'skills', name);
  const skillFilePath = path.join(skillDir, 'SKILL.md');
  const targetPath = path.join(skillDir, ...relativePath.split('/'));
  // Validate the entire path from the trusted scopeRoot before touching disk
  assertNoSymlinkBelow(scopeRoot, skillFilePath);
  assertNoSymlinkBelow(scopeRoot, targetPath);
  if (!fs.existsSync(skillFilePath)) {
    throw new HarnessStorageError('skill_not_found', 404, `Skill "${name}" not found`);
  }
  if (!fs.existsSync(targetPath) || !fs.lstatSync(targetPath).isFile()) {
    throw new HarnessStorageError('skill_file_not_found', 404, `File "${relativePath}" not found in skill "${name}"`);
  }
  const stat = fs.statSync(targetPath);
  if (stat.size > MAX_COMPANION_FILE_BYTES) {
    throw new HarnessStorageError('skill_file_too_large', 413, 'File exceeds 256 KB and cannot be opened in the editor');
  }
  const raw = fs.readFileSync(targetPath);
  let content: string;
  try {
    content = UTF8_DECODER.decode(raw);
  } catch {
    throw new HarnessStorageError('skill_file_binary', 415, 'Binary files cannot be edited as UTF-8 text');
  }
  return {relativePath, folder, content, bytes: raw.length, hash: contentHash(raw)};
}

export function saveSkillCompanionFile(
  scopeRoot: string,
  skillName: string,
  input: {path: string; content: string; expectedHash?: string},
): {relativePath: string; folder: SkillCompanionFolder; content: string; bytes: number; hash: string} {
  const name = validateSkillName(skillName);
  const {relativePath, folder} = validateCompanionRelativePath(input?.path);
  if (typeof input?.content !== 'string' || input.content.includes('\0')) {
    throw new HarnessStorageError('invalid_file_content', 400, 'File content must be UTF-8 text');
  }
  if (typeof input.expectedHash !== 'string' || !input.expectedHash.trim()) {
    throw new HarnessStorageError(
      'missing_expected_hash',
      400,
      'Specify expectedHash ("sha256:absent" for a new file or the hash of the read version for an update)',
    );
  }
  const bytes = Buffer.from(input.content.replace(/\r\n/g, '\n'), 'utf8');
  if (bytes.length > MAX_COMPANION_FILE_BYTES) {
    throw new HarnessStorageError('skill_file_too_large', 400, 'File content exceeds 256 KB');
  }
  const skillDir = path.join(scopeRoot, 'skills', name);
  const skillFilePath = path.join(skillDir, 'SKILL.md');
  const targetPath = path.join(skillDir, ...relativePath.split('/'));
  // Validate the entire path from the trusted scopeRoot before touching disk
  assertNoSymlinkBelow(scopeRoot, skillFilePath);
  assertNoSymlinkBelow(scopeRoot, targetPath);
  if (!fs.existsSync(skillFilePath)) {
    throw new HarnessStorageError('skill_not_found', 404, `Skill "${name}" not found`);
  }
  return withFileLock(scopeRoot, targetPath, () => {
    const existing = listSkillCompanionFiles(skillDir);
    if (!fs.existsSync(targetPath) && existing.length >= MAX_COMPANION_FILES) {
      throw new HarnessStorageError('skill_file_limit', 400, `Companion file limit reached (${MAX_COMPANION_FILES})`);
    }
    const newHash = writeAtomicLocked(targetPath, bytes, input.expectedHash);
    return {relativePath, folder, content: bytes.toString('utf8'), bytes: bytes.length, hash: newHash};
  });
}

export function deleteSkillCompanionFile(
  scopeRoot: string,
  skillName: string,
  rawRelativePath: string,
  expectedHash?: string,
): {deleted: true; relativePath: string} {
  const name = validateSkillName(skillName);
  const {relativePath} = validateCompanionRelativePath(rawRelativePath);
  const skillDir = path.join(scopeRoot, 'skills', name);
  const skillFilePath = path.join(skillDir, 'SKILL.md');
  const targetPath = path.join(skillDir, ...relativePath.split('/'));
  // Validate the entire path from the trusted scopeRoot before touching disk
  assertNoSymlinkBelow(scopeRoot, skillFilePath);
  assertNoSymlinkBelow(scopeRoot, targetPath);
  return withFileLock(scopeRoot, targetPath, () => {
    if (!fs.existsSync(targetPath) || !fs.lstatSync(targetPath).isFile()) {
      throw new HarnessStorageError('skill_file_not_found', 404, `File "${relativePath}" not found`);
    }
    if (expectedHash !== undefined) {
      const currentHash = contentHash(fs.readFileSync(targetPath));
      if (currentHash !== expectedHash) {
        throw new HarnessStorageError('harness_conflict', 409, 'File changed on disk; reload before deleting');
      }
    }
    fs.unlinkSync(targetPath);
    return {deleted: true, relativePath};
  });
}

// --- Policy CRUD (Project & Lane harness-policy.json) ---

function normalizeStringList(value: unknown, fieldName: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new HarnessStorageError('invalid_policy', 400, `${fieldName} must be an array of strings`);
  }
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 160 || /[\u0000-\u001f]/.test(item)) {
      throw new HarnessStorageError('invalid_policy', 400, `Invalid identifier in ${fieldName}`);
    }
    out.add(item.trim());
  }
  return [...out].sort();
}

function parseTopics(raw: unknown, strict: boolean) {
  const seen = new Map<string, string>();
  let warning: string | null = null;
  function invalid() {
    if (strict) throw new HarnessStorageError('invalid_policy', 400, 'Expected up to 16 unique shared knowledge topics');
    warning = 'Ignored invalid, duplicate or excess shared knowledge topics in the project policy.';
  }
  if (!Array.isArray(raw)) invalid();
  else for (const value of raw) {
    if (seen.size >= 16) { invalid(); break; }
    let topic: string;
    try { topic = validateSharedKbTopic(value); } catch { invalid(); continue; }
    const key = topic.toLowerCase();
    if (seen.has(key)) invalid();
    else seen.set(key, topic);
  }
  return {topics: [...seen.keys()].sort().map(k => seen.get(k)!), warning};
}

export function defaultPolicy(scope: 'project' | 'lane', scopeRoot: string): HarnessPolicy {
  const filePath = path.join(scopeRoot, 'harness-policy.json');
  return {
    schemaVersion: 1,
    inheritGlobalRules: true,
    ...(scope === 'project' ? {sharedKbTopics: []} : {}),
    ...(scope === 'lane' ? {inheritProjectRules: true} : {}),
    inheritGlobalSkills: true,
    ...(scope === 'lane' ? {inheritProjectSkills: true} : {}),
    disabledRuleIds: [],
    disabledSkillNames: [],
    hash: ABSENT_HASH,
    filePath,
  };
}

export function readPolicy(
  scopeRoot: string,
  scope: 'project' | 'lane',
): {policy: HarnessPolicy; warning: string | null} {
  const fallback = defaultPolicy(scope, scopeRoot);
  const filePath = fallback.filePath;
  if (!fs.existsSync(filePath)) return {policy: fallback, warning: null};
  try {
    assertNoSymlinkBelow(scopeRoot, filePath);
    const raw = fs.readFileSync(filePath);
    const parsed = JSON.parse(UTF8_DECODER.decode(raw).replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {policy: fallback, warning: `Invalid harness-policy.json (${scope}): expected a JSON object.`};
    }
    const shared = scope === 'project' && parsed.sharedKbTopics !== undefined ? parseTopics(parsed.sharedKbTopics, false) : undefined;
    const policy: HarnessPolicy = {
      ...(scope === 'project' ? {sharedKbTopics: shared?.topics ?? []} : {}),
      schemaVersion: 1,
      inheritGlobalRules: typeof parsed.inheritGlobalRules === 'boolean' ? parsed.inheritGlobalRules : true,
      ...(scope === 'lane'
        ? {inheritProjectRules: typeof parsed.inheritProjectRules === 'boolean' ? parsed.inheritProjectRules : true}
        : {}),
      inheritGlobalSkills: typeof parsed.inheritGlobalSkills === 'boolean' ? parsed.inheritGlobalSkills : true,
      ...(scope === 'lane'
        ? {inheritProjectSkills: typeof parsed.inheritProjectSkills === 'boolean' ? parsed.inheritProjectSkills : true}
        : {}),
      disabledRuleIds: [...new Set<string>([
        ...(Array.isArray(parsed.disabledRuleIds) ? parsed.disabledRuleIds : []),
        ...(scope === 'project' && Array.isArray(parsed.disabledGlobalRuleIds) ? parsed.disabledGlobalRuleIds : []),
      ].filter((v): v is string => typeof v === 'string' && !!v.trim()).map(s => s.trim()))].sort(),
      disabledSkillNames: Array.isArray(parsed.disabledSkillNames)
        ? [...new Set<string>(parsed.disabledSkillNames.filter((v: unknown): v is string => typeof v === 'string' && !!v.trim()).map((s: string) => s.trim()))].sort()
        : [],
      hash: contentHash(raw),
      filePath,
    };
    return {policy, warning: shared?.warning ?? null};
  } catch (error) {
    return {
      policy: fallback,
      warning: `Failed to read harness-policy.json (${scope}): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function savePolicy(
  scopeRoot: string,
  scope: 'project' | 'lane',
  input: HarnessPolicyInput,
): HarnessPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HarnessStorageError('invalid_policy', 400, 'Expected an inheritance policy object');
  }
  const filePath = path.join(scopeRoot, 'harness-policy.json');
  return withFileLock(scopeRoot, filePath, () => {
    if (scope === 'lane' && Object.hasOwn(input, 'sharedKbTopics')) {
      throw new HarnessStorageError('invalid_policy', 400, 'Shared knowledge is configured on the project');
    }
    const current = readPolicy(scopeRoot, scope).policy;
    const nextDisk = {
      schemaVersion: 1 as const,
      ...(scope === 'project' ? {
        sharedKbTopics: input.sharedKbTopics === undefined ? current.sharedKbTopics : parseTopics(input.sharedKbTopics, true).topics,
      } : {}),
      inheritGlobalRules: input.inheritGlobalRules !== undefined ? Boolean(input.inheritGlobalRules) : current.inheritGlobalRules,
      ...(scope === 'lane'
        ? {
            inheritProjectRules:
              input.inheritProjectRules !== undefined
                ? Boolean(input.inheritProjectRules)
                : (current.inheritProjectRules ?? true),
          }
        : {}),
      inheritGlobalSkills: input.inheritGlobalSkills !== undefined ? Boolean(input.inheritGlobalSkills) : current.inheritGlobalSkills,
      ...(scope === 'lane'
        ? {
            inheritProjectSkills:
              input.inheritProjectSkills !== undefined
                ? Boolean(input.inheritProjectSkills)
                : (current.inheritProjectSkills ?? true),
          }
        : {}),
      disabledRuleIds:
        input.disabledRuleIds !== undefined || (scope === 'project' && input.disabledGlobalRuleIds !== undefined)
          ? normalizeStringList(input.disabledRuleIds ?? input.disabledGlobalRuleIds, 'disabledRuleIds')
          : current.disabledRuleIds,
      disabledSkillNames:
        input.disabledSkillNames !== undefined
          ? normalizeStringList(input.disabledSkillNames, 'disabledSkillNames')
          : current.disabledSkillNames,
    };
    const bytes = Buffer.from(JSON.stringify(nextDisk, null, 2) + '\n', 'utf8');
    const newHash = writeAtomicLocked(filePath, bytes, input.expectedHash);
    return {...nextDisk, hash: newHash, filePath};
  });
}
