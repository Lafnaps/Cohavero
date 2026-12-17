/**
 * Pure-TypeScript web-only entity session helper (replaces live RunBridge.ps1 / EntityLease / active-runs).
 * Cohavero runs web-only; terminal RUN is strictly emergency-only via scripts/Emergency-Run.ps1
 * when the web service is stopped, never concurrently with web.
 */
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import type {Config} from './config.ts';
import {bindingToken} from './catalog.ts';
import type {Conversation, Engine, EntitySpec, Profile} from './types.ts';

export interface RunProcess {
  pid: number;
  engine: Engine;
  runId: string;
  sessionId?: string;
  startedAt: string;
  creationTime?: string;
  executable?: string;
}

export interface ActiveRun {
  engine: Engine;
  profile: string;
  sessionId: string;
  runId: string;
  pid: number;
  startedAt: string;
  creationTime?: string;
  executable?: string;
  charter?: string;
  workdir?: string;
  runFile: string;
  model?: string;
  transport?: 'ordinary';
}

export interface RunSnapshot {
  processes: RunProcess[];
  checkedAt: string;
  error: string | null;
  freshness?: string;
}

export function emptyRunSnapshot(): RunSnapshot {
  return {processes: [], checkedAt: new Date().toISOString(), error: null};
}

export function resolveActiveRun(_cfg?: Config, _spec?: EntitySpec, _snapshot?: RunSnapshot): {active: ActiveRun | null; error: string | null} {
  return {active: null, error: null};
}

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/**
 * Atomically updates YAML frontmatter keys in a charter markdown file.
 * Preserves BOM, line endings (CRLF vs LF), key order, and body bytes outside frontmatter.
 */
export function updateCharterFrontmatter(charterPath: string, updates: Record<string, string>): boolean {
  const entries = Object.entries(updates).filter(([k, v]) => /^[a-z0-9_]+$/i.test(k) && typeof v === 'string' && !/[\r\n\x00]/.test(v));
  if (!entries.length) return false;
  const raw = fs.readFileSync(charterPath, 'utf8');
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const bodyText = bom ? raw.slice(1) : raw;
  const eol = bodyText.includes('\r\n') ? '\r\n' : '\n';
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(bodyText);
  if (!match) throw new Error(`Charter lacks YAML frontmatter: ${charterPath}`);

  const lines = match[1].split(/\r?\n/);
  const remaining = new Map<string, string>(entries);
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const m = /^([a-z0-9_]+):[ \t]*(.*?)[ \t]*$/i.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    if (!remaining.has(key)) continue;
    const nextVal = remaining.get(key)!;
    remaining.delete(key);
    const currentVal = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (currentVal !== nextVal) {
      lines[i] = `${key}: ${nextVal}`;
      changed = true;
    }
  }
  for (const [key, val] of remaining) {
    lines.push(`${key}: ${val}`);
    changed = true;
  }
  if (!changed) return false;

  const updated = bom + '---' + eol + lines.join(eol) + eol + '---' + bodyText.slice(match[0].length);
  const tmp = `${charterPath}.aw-${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, updated, 'utf8');
  try {
    fs.renameSync(tmp, charterPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return true;
}

function formatOwnerLanguageInstruction(ownerLanguage?: string): string {
  const raw = typeof ownerLanguage === 'string' ? ownerLanguage.trim() : '';
  if (!raw) return 'Reply in the owner language.';
  const normalized = raw.toLowerCase();
  const known: Record<string, string> = {
    en: 'English',
    ru: 'Russian',
    ar: 'Arabic',
    'zh-cn': 'Simplified Chinese',
    zh: 'Chinese',
  };
  const label = known[normalized] || raw;
  return `The owner communicates in ${label}.`;
}

export function buildEntityBootstrap(cfg: Config, spec: EntitySpec, engine: Engine, profile: string): string {
  const projectDir = path.dirname(path.dirname(spec.charter));
  const memoryIndex = spec.memory ? path.join(spec.memory, 'MEMORY.md') : '';
  const inbox = path.join(projectDir, 'Inbox.md');
  const projectMap = path.join(cfg.projects, 'PROJECT-MAP.md');
  const lines = [
    `You are entity ${spec.entity} of project ${spec.project}, active engine ${engine}, account ${profile}. ${formatOwnerLanguageInstruction(cfg.ownerLanguage)}`,
    `Before continuing work, read: charter ${spec.charter};` +
      (spec.restore ? ` entry/handoff ${spec.restore};` : '') +
      (memoryIndex ? ` memory index ${memoryIndex} and relevant notes;` : '') +
      ` ${inbox}; project map ${projectMap}. Also follow AGENTS.md/CLAUDE.md in the working directory.`,
    `Vault state takes precedence over older chat context; verify files on conflict. For another project area, read its entry first and write new findings to its Inbox.`,
    spec.memory
      ? `Shared memory: ${spec.memory}. Keep current state updated by replacing sections; store history outside memory_kit.`
      : `Keep current state updated by replacing sections in project files.`,
    `Restore context first, then execute the owner's current task.`,
  ];
  return lines.join('\n');
}

export interface PreparedEntitySession {
  bootstrap: string;
  sessionId: string;
  canonicalBinding: string;
  expectedSessionId?: string;
}

export function matchesCharterProfileFilter(profileId: string, filter?: string): boolean {
  const raw = (filter || '').trim();
  if (!raw) return true;
  const pattern = new RegExp(
    '^' + raw.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$',
    'i',
  );
  return pattern.test(profileId);
}

export function selectDefaultProfileForUnboundEntity(
  candidates: readonly Profile[],
  engine: Engine,
  filter: string | undefined,
  profileState: (id: string) => {authError?: boolean; rateLimits?: {planType?: string | null} | null} | undefined,
  canAttempt: (profile: Profile) => boolean,
): Profile | undefined {
  const matching = candidates.filter(
    (p) => p.engine === engine && canAttempt(p) && matchesCharterProfileFilter(p.id, filter),
  );
  if (!matching.length) return undefined;
  const nonLocal = matching.filter((p) => !p.local);
  const pool = nonLocal.length ? nonLocal : matching;
  const canonicalId = `.${engine}`;
  const score = (p: Profile): number => {
    const st = profileState(p.id);
    const degraded = Boolean(st?.authError) || st?.rateLimits?.planType === 'free';
    const isCanonical = p.id === canonicalId;
    return (degraded ? 2 : 0) + (isCanonical ? 0 : 1);
  };
  return pool
    .slice()
    .sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id, 'en', {numeric: true}))[0];
}

export function bindUnboundEntityProfile(
  cfg: Pick<Config, 'testMode'>,
  spec: EntitySpec,
  engine: Engine,
  profile: string,
  model: string,
): {spec: EntitySpec; canonicalBinding: string; changed: boolean} {
  const saved = spec.engines[engine];
  if (saved.profile || saved.sessionId) {
    throw new Error('Entity is already bound to a profile or session');
  }
  if (!matchesCharterProfileFilter(profile, saved.filter)) {
    throw new Error('Profile is excluded by the entity charter filter');
  }
  const updates: Record<string, string> = {
    [`${engine}_home_profile`]: profile,
    ...(model ? {[`${engine}_model`]: model} : {}),
    last_engine: engine,
  };
  const changed =
    !cfg.testMode && spec.charter && fs.existsSync(spec.charter)
      ? updateCharterFrontmatter(spec.charter, updates)
      : false;
  const nextSpec: EntitySpec = {
    ...spec,
    lastEngine: engine,
    engines: {
      ...spec.engines,
      [engine]: {
        ...saved,
        profile,
        model: model || saved.model || '',
      },
    },
  };
  return {spec: nextSpec, canonicalBinding: bindingToken(nextSpec, engine), changed};
}

export function prepareEntitySession(cfg: Config, c: Conversation, spec: EntitySpec): PreparedEntitySession {
  if (c.entityId && UUID_RE.test(c.entityId) && !spec.id && spec.charter && fs.existsSync(spec.charter)) {
    updateCharterFrontmatter(spec.charter, {entity_id: c.entityId.toLowerCase()});
  }
  const engineState = spec.engines[c.engine];
  if (!matchesCharterProfileFilter(c.profile, engineState?.filter)) {
    throw new Error('Profile is excluded by the entity charter filter');
  }
  // S1S8-P1-02: When switching to a fresh session (newNative && !nativeId), do NOT resume an old charter sessionId.
  const sessionId = c.newNative && !c.nativeId ? '' : (engineState?.sessionId || '');
  if (c.nativeId && sessionId && c.nativeId !== sessionId) {
    throw new Error('Entity native session changed outside this chat; reopen the current entity session');
  }
  const bootstrap = buildEntityBootstrap(cfg, spec, c.engine, c.profile);
  const canonicalBinding =
    c.newNative && !c.nativeId
      ? bindingToken(
          {
            ...spec,
            engines: {
              ...spec.engines,
              [c.engine]: {
                ...spec.engines[c.engine],
                sessionId: '',
              },
            },
          },
          c.engine,
        )
      : bindingToken(spec, c.engine);
  return {
    bootstrap,
    sessionId,
    canonicalBinding,
    ...(c.engine === 'claude' && !sessionId ? {expectedSessionId: randomUUID()} : {}),
  };
}

export function bindEntitySession(
  cfg: Config,
  c: Conversation,
  spec: EntitySpec,
  nativeId: string,
): {Status: 'Bound' | 'AlreadyBound'; SessionId: string; CanonicalBinding: string; Profile: string} {
  const sid = (nativeId || '').trim();
  if (!sid) throw new Error('Cannot bind an empty native session ID');
  const updates: Record<string, string> = {
    [`${c.engine}_session_id`]: sid,
    [`${c.engine}_home_profile`]: c.profile,
    [`${c.engine}_model`]: c.model || '',
    last_engine: c.engine,
  };
  if (c.entityId && UUID_RE.test(c.entityId) && !spec.id) {
    updates.entity_id = c.entityId.toLowerCase();
  }
  const changed = spec.charter && fs.existsSync(spec.charter)
    ? updateCharterFrontmatter(spec.charter, updates)
    : false;
  const nextSpec: EntitySpec = {
    ...spec,
    id: spec.id || c.entityId,
    lastEngine: c.engine,
    engines: {
      ...spec.engines,
      [c.engine]: {
        ...spec.engines[c.engine],
        sessionId: sid,
        profile: c.profile,
        model: c.model || '',
      },
    },
  };
  return {
    Status: changed ? 'Bound' : 'AlreadyBound',
    SessionId: sid,
    Profile: c.profile,
    CanonicalBinding: bindingToken(nextSpec, c.engine),
  };
}

export interface EmergencyRunInfo {
  command: string;
  script: string;
  engine: Engine;
  profile: string;
  nativeId: string | null;
  cwd: string;
  managerPort: number;
  note: string;
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildEmergencyRunCommand(cfg: Config, c: Conversation): EmergencyRunInfo {
  const script = fileURLToPath(new URL('../scripts/Emergency-Run.ps1', import.meta.url));
  const args = [
    'pwsh',
    '-NoProfile',
    '-File',
    psQuote(script),
    '-Engine',
    psQuote(c.engine),
    '-Profile',
    psQuote(c.profile),
    '-Workdir',
    psQuote(c.cwd),
    '-ManagerPort',
    String(cfg.managerPort || 47831),
  ];
  if (c.nativeId) {
    args.push('-SessionId', psQuote(c.nativeId));
  }
  return {
    command: args.join(' '),
    script,
    engine: c.engine,
    profile: c.profile,
    nativeId: c.nativeId || null,
    cwd: c.cwd,
    managerPort: cfg.managerPort || 47831,
    note: 'Run ONLY in an emergency after stopping the Cohavero web service completely.',
  };
}
