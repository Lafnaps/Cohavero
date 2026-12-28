import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {query} from '@anthropic-ai/claude-agent-sdk';
import {childEnv, type Config} from './config.ts';
import {killProcessTree, WINDOWS_TASKKILL_TIMEOUT_MS, WINDOWS_TREE_KILL_TIMEOUT_MS} from './process-lifecycle.ts';
import {hasPerTurnSpeed} from './codex-speed.ts';
import {resolveEngineExecutable} from './engine-versions.ts';
import {readLines} from './line-reader.ts';
import {profilesForEngine} from './catalog.ts';
import {modelConnections, probeConnection} from './models.ts';
import {effortLevels} from './effort.ts';
import type {GeminiCliCatalogReader} from './gemini-cli-catalog.ts';
import {geminiProfileBinding, geminiProfileCatalog} from './gemini-integration.ts';
import type {Conversation, Engine, MessageModelSignature, Profile} from './types.ts';
import {
  deriveModelFamily,
  findNewerInFamily,
  planModelChange,
  type ModelCatalogEntry,
  type ModelSpeedOption,
} from './model-catalog-helpers.ts';

export {deriveModelFamily, findNewerInFamily, planModelChange};

export function assertCodexSmokeUserAgent(userAgent: unknown): void {
  if (!hasPerTurnSpeed(userAgent)) {
    throw new Error(
      `Codex smoke-test: initialize userAgent (${String(userAgent || 'empty')}) does not confirm per-turn speed support (>= 0.163.0)`,
    );
  }
}

export function buildTurnModelSignature(
  c: Conversation,
  turnId: string | null | undefined,
  existing?: MessageModelSignature,
): MessageModelSignature {
  const es = c.executionSettings && turnId && c.executionSettings.turnId === turnId ? c.executionSettings : null;
  const acceptedForTurn =
    es?.requestedModel ??
    (es?.model.status === 'accepted' && es.model.value ? es.model.value : null);
  const requestedModel =
    existing?.requestedModel ??
    acceptedForTurn ??
    (es ? null : (c.geminiModelSelection?.id || c.model || null));
  const sentModel =
    existing?.sentModel ??
    acceptedForTurn ??
    requestedModel;
  const observedModel =
    (es?.model.status === 'confirmed' && es.model.value) ? es.model.value : (existing?.observedModel ?? null);
  const effort =
    es?.effort.value ?? existing?.effort ?? (es ? null : (c.geminiModelSelection ? null : (c.effort || null)));
  const serviceTier =
    es?.serviceTier.value ??
    existing?.serviceTier ??
    (es ? null : ((c.engine === 'codex' || c.engine === 'claude') && c.codexSpeed && c.codexSpeed !== 'inherit' ? c.codexSpeed : null));
  return {
    engine: c.engine,
    profile: es?.profile || existing?.profile || c.profile,
    requestedModel,
    sentModel,
    observedModel,
    effort,
    serviceTier,
  };
}

export type LiveSpeedOption = ModelSpeedOption;
export type LiveModelEntry = ModelCatalogEntry;

export interface LiveLaneCatalog {
  version: 1;
  engine: Engine;
  profile: string;
  local: boolean;
  observedAt: string;
  source: 'codex_app_server' | 'codex_local_http' | 'claude_sdk' | 'gemini_cli_and_acp' | 'fallback';
  models: LiveModelEntry[];
  supportsSpeed: boolean;
  warning?: string;
}

function copyProfileFiles(srcDir: string, dstDir: string, names: string[]) {
  for (const name of names) {
    const src = path.join(srcDir, name);
    try {
      if (fs.statSync(src).isFile()) {
        fs.copyFileSync(src, path.join(dstDir, name));
      }
    } catch {}
  }
}

function sleepMs(ms: number) {
  return new Promise<void>((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

async function raceWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function removeScratchDirAsync(dir: string) {
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      await fs.promises.rm(dir, {recursive: true, force: true});
    } catch {}
    if (!fs.existsSync(dir)) return;
    await sleepMs(100);
  }
}

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function sortEfforts(list: string[]): string[] {
  return [...new Set(list)].sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a), ib = EFFORT_ORDER.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
}

export function mapCodexRawModels(rawList: any[]): LiveModelEntry[] {
  const entries: LiveModelEntry[] = [];
  const seen = new Set<string>();
  for (const m of rawList) {
    if (!m || m.hidden) continue;
    const id = String(m.id || m.model || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(m.supportedReasoningEfforts)
      ? m.supportedReasoningEfforts
          .map((e: any) => (typeof e === 'string' ? e : e?.reasoningEffort))
          .filter((x: any): x is string => typeof x === 'string' && !!x.trim())
      : effortLevels('codex');
    const rawTiers = Array.isArray(m.serviceTiers) ? m.serviceTiers : [];
    const speedTiers: LiveSpeedOption[] = [];
    if (rawTiers.length > 0) {
      speedTiers.push({id: 'inherit', wireId: 'inherit', displayName: 'inherit', description: 'Inherit speed mode from session'});
      speedTiers.push({id: 'default', wireId: 'default', displayName: 'standard', description: 'Standard speed with no extra quota usage'});
      for (const t of rawTiers) {
        if (!t || typeof t.id !== 'string' || !t.id.trim()) continue;
        const mappedId = t.id === 'priority' || t.id === 'fast' ? 'fast' : t.id;
        if (speedTiers.some(s => s.id === mappedId)) continue;
        speedTiers.push({
          id: mappedId,
          wireId: t.id,
          displayName: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : mappedId,
          description: typeof t.description === 'string' ? t.description : undefined,
        });
      }
    }
    entries.push({
      id,
      displayName: typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : id,
      isDefault: !!m.isDefault,
      description: typeof m.description === 'string' && m.description.trim() ? m.description.trim() : undefined,
      efforts,
      defaultEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : null,
      speedTiers,
      modalities: Array.isArray(m.inputModalities) ? m.inputModalities.filter((x: any) => typeof x === 'string') : undefined,
      family: deriveModelFamily(id),
    });
  }
  return entries;
}

export function buildGeminiLiveModels(
  variants: Array<{id: string; label: string}>,
  acpCatalog?: ReturnType<typeof geminiProfileCatalog>,
): LiveModelEntry[] {
  const acpModelOpt = acpCatalog?.configOptions?.find((o: any) => o?.id === 'model');
  const acpNames = new Map<string, string>();
  if (Array.isArray(acpModelOpt?.options)) {
    for (const o of acpModelOpt.options) {
      if (typeof o?.value === 'string' && typeof o?.name === 'string') acpNames.set(o.value, o.name);
    }
  }

  // Detect effort-suffixed CLI variants: e.g. gemini-4-neon-xhigh -> base gemini-4-neon + effort xhigh
  const suffixRe = /^(.+)-(low|medium|high|xhigh)$/;
  const prefixCounts = new Map<string, number>();
  for (const v of variants) {
    const m = suffixRe.exec(v.id);
    if (m) prefixCounts.set(m[1], (prefixCounts.get(m[1]) || 0) + 1);
  }

  const grouped = new Map<string, {displayName: string; efforts: string[]}>();
  for (const v of variants) {
    const m = suffixRe.exec(v.id);
    // Group into base family + effort ONLY when >=2 effort variants exist or ACP explicitly advertises the base ID
    if (m && ((prefixCounts.get(m[1]) || 0) >= 2 || (acpNames.has(m[1]) && !acpNames.has(v.id)))) {
      const baseId = m[1], eff = m[2];
      const cleanLabel = acpNames.get(baseId) || v.label.replace(/\s*\((?:Low|Medium|High|XHigh)\)\s*$/i, '').trim() || baseId;
      const existing = grouped.get(baseId);
      if (existing) {
        if (!existing.efforts.includes(eff)) existing.efforts.push(eff);
      } else {
        grouped.set(baseId, {displayName: cleanLabel, efforts: [eff]});
      }
    } else {
      if (!grouped.has(v.id)) {
        grouped.set(v.id, {displayName: acpNames.get(v.id) || v.label || v.id, efforts: []});
      }
    }
  }

  // Also include any ACP-advertised model not present in CLI variants
  for (const [val, name] of acpNames.entries()) {
    if (!grouped.has(val)) {
      const byModelOpts = acpCatalog?.byModel?.[val]?.find((o: any) => o?.id === 'thought_level')?.options;
      const efforts = Array.isArray(byModelOpts) ? byModelOpts.map((x: any) => String(x.value)) : [];
      grouped.set(val, {displayName: name, efforts});
    }
  }

  const result: LiveModelEntry[] = [];
  for (const [id, info] of grouped.entries()) {
    const efforts = sortEfforts(info.efforts);
    result.push({
      id,
      displayName: info.displayName,
      efforts,
      defaultEffort: efforts.includes('high') ? 'high' : efforts[0] ?? null,
      speedTiers: [],
      family: deriveModelFamily(id),
    });
  }
  return result;
}

export function mapLocalRawModels(ids: string[]): LiveModelEntry[] {
  return ids.map(id => ({
    id,
    displayName: id,
    // Local /models endpoints do not declare reasoning effort capabilities.
    efforts: [],
    defaultEffort: null,
    speedTiers: [],
    family: deriveModelFamily(id),
  }));
}

export function mapClaudeRawModels(rawList: any[], adapterSupportsFastMode = true): LiveModelEntry[] {
  return (Array.isArray(rawList) ? rawList : [])
    .map((m: any) => {
      const id = String(m?.value || m?.id || '').trim();
      const efforts = m?.supportsEffort === false
        ? []
        : Array.isArray(m?.supportedEffortLevels) && m.supportedEffortLevels.length > 0
          ? [...m.supportedEffortLevels]
          : effortLevels('claude');
      const speedTiers: LiveSpeedOption[] =
        adapterSupportsFastMode && m?.supportsFastMode === true
          ? [
              {id: 'inherit', wireId: 'inherit', displayName: 'inherit', description: 'Inherit speed mode from session'},
              {id: 'default', wireId: 'default', displayName: 'standard', description: 'Standard Claude speed'},
              {id: 'fast', wireId: 'fast', displayName: 'Fast', description: 'Accelerated Claude Fast Mode'},
            ]
          : [];
      return {
        id,
        displayName: typeof m?.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : id,
        resolvedModel: typeof m?.resolvedModel === 'string' && m.resolvedModel.trim() ? m.resolvedModel.trim() : undefined,
        isAlias: typeof m?.resolvedModel === 'string' && !!m.resolvedModel.trim() && m.resolvedModel.trim() !== id,
        description: typeof m?.description === 'string' && m.description.trim() ? m.description.trim() : undefined,
        efforts,
        defaultEffort: efforts.includes('high') ? 'high' : efforts[0] ?? null,
        speedTiers,
        family: deriveModelFamily(m?.resolvedModel || id),
      };
    })
    .filter((m: LiveModelEntry) => !!m.id);
}

export interface ModelCatalogChangeEvent {
  engine: Engine;
  profile: string;
  revision: number;
  addedModelIds: string[];
  reason: 'catalog_diff' | 'engine_invalidated';
}

function resolveCatalogExecutable(cfg: Config, engine: Engine): {version: string | null; executable: string} {
  if (cfg.runtime || cfg.engineRoot) {
    const resolved = resolveEngineExecutable(cfg, engine);
    if (resolved.executable) return {version: resolved.version, executable: resolved.executable};
  }
  const fallback = engine === 'codex' ? cfg.codex : engine === 'claude' ? cfg.claude : cfg.gemini || '';
  return {version: null, executable: fallback};
}

export function executableFingerprint(exePath: string): string {
  if (!exePath) return 'missing';
  try {
    const real = fs.realpathSync(exePath);
    const st = fs.statSync(real);
    if (!st.isFile()) return `notfile:${real}`;
    return `${real}|${st.size}|${Math.trunc(st.mtimeMs)}`;
  } catch {
    return `missing:${exePath}`;
  }
}

function catalogModelSignature(models: LiveModelEntry[]): string {
  return JSON.stringify(
    models.map((m) => [
      m.id,
      m.displayName,
      !!m.isDefault,
      m.efforts,
      m.speedTiers.map((s) => s.id),
    ]),
  );
}

export class LiveModelCatalogService {
  private cache = new Map<
    string,
    {at: number; ttl: number; staleTtl: number; exeFingerprint: string; catalog: LiveLaneCatalog}
  >();
  private inflight = new Map<string, Promise<LiveLaneCatalog>>();
  private bgRefreshInflight = new Set<string>();
  private cacheGen = new Map<string, number>();
  private lastSignature = new Map<string, {signature: string; modelIds: string[]}>();
  private _revision = 1;
  onChanged?: (event: ModelCatalogChangeEvent) => void;

  constructor(private cfg: Config, private geminiCliCatalog?: GeminiCliCatalogReader) {}

  get revision(): number {
    return this._revision;
  }

  getCachedModelIds(engine: Engine): string[] {
    const ids = new Set<string>();
    const prefix = `${engine}:`;
    for (const [k, v] of this.lastSignature) {
      if (k.startsWith(prefix)) {
        for (const id of v.modelIds) ids.add(id);
      }
    }
    return [...ids];
  }

  invalidateEngine(engine: Engine, options: {emit?: boolean} = {}): void {
    const prefix = `${engine}:`;
    for (const key of new Set([...this.cache.keys(), ...this.inflight.keys(), ...this.cacheGen.keys()])) {
      if (key.startsWith(prefix)) {
        this.cacheGen.set(key, (this.cacheGen.get(key) || 0) + 1);
        this.cache.delete(key);
        this.inflight.delete(key);
        this.bgRefreshInflight.delete(key);
      }
    }
    if (engine === 'gemini') {
      this.geminiCliCatalog?.invalidate();
    }
    if (options.emit !== false) {
      this._revision++;
      try {
        this.onChanged?.({
          engine,
          profile: '*',
          revision: this._revision,
          addedModelIds: [],
          reason: 'engine_invalidated',
        });
      } catch {}
    }
  }

  private recordCatalogObservation(engine: Engine, profileId: string, catalog: LiveLaneCatalog): void {
    if (catalog.source === 'fallback' || catalog.warning || catalog.models.length === 0) return;
    const key = `${engine}:${profileId}`;
    const sig = catalogModelSignature(catalog.models);
    const modelIds = catalog.models.map((m) => m.id);
    const prev = this.lastSignature.get(key);
    this.lastSignature.set(key, {signature: sig, modelIds});
    if (prev && prev.signature !== sig) {
      const prevSet = new Set(prev.modelIds);
      const addedModelIds = modelIds.filter((id) => !prevSet.has(id));
      this._revision++;
      try {
        this.onChanged?.({
          engine,
          profile: profileId,
          revision: this._revision,
          addedModelIds,
          reason: 'catalog_diff',
        });
      } catch {}
    }
  }

  async readForConversation(
    c: Conversation,
    allConversations: Conversation[],
    options: {profileId?: string; refresh?: boolean; activeAgent?: any} = {},
  ): Promise<LiveLaneCatalog> {
    const targetProfileId = options.profileId || c.profile;
    return await this.readForEngineProfile(c.engine, targetProfileId, allConversations, {
      refresh: options.refresh,
      activeAgent: options.activeAgent && targetProfileId === c.profile ? options.activeAgent : undefined,
      activeAgentReleaseId: c.engineReleaseId || null,
      fallbackModel: c.model || undefined,
      fallbackEffort: c.effort || undefined,
    });
  }

  async readForEngineProfile(
    engine: Engine,
    targetProfileId: string,
    allConversations: Conversation[],
    options: {
      refresh?: boolean;
      activeAgent?: any;
      activeAgentReleaseId?: string | null;
      fallbackModel?: string;
      fallbackEffort?: string;
    } = {},
  ): Promise<LiveLaneCatalog> {
    const engineProfiles = profilesForEngine(this.cfg, engine);
    const prof = engineProfiles.find(p => p.id === targetProfileId && p.engine === engine);

    if (this.cfg.testMode) {
      if (options.activeAgent && typeof options.activeAgent.listModels === 'function') {
        const raw = await options.activeAgent.listModels();
        const models = mapCodexRawModels(raw);
        return {
          version: 1, engine, profile: targetProfileId, local: !!prof?.local,
          observedAt: new Date().toISOString(), source: 'codex_app_server',
          models, supportsSpeed: models.some(m => m.speedTiers.length > 0),
        };
      }
      const fallbackId = options.fallbackModel || prof?.model || 'default';
      return {
        version: 1, engine, profile: targetProfileId, local: !!prof?.local,
        observedAt: new Date().toISOString(), source: 'fallback',
        models: [{
          id: fallbackId, displayName: fallbackId,
          efforts: prof?.local ? [] : effortLevels(engine),
          defaultEffort: prof?.local ? null : (options.fallbackEffort || 'medium'),
          speedTiers: engine === 'codex' && !prof?.local ? [
            {id: 'inherit', wireId: 'inherit', displayName: 'inherit'},
            {id: 'default', wireId: 'default', displayName: 'standard'},
            {id: 'fast', wireId: 'priority', displayName: 'Fast'},
            {id: 'ultrafast', wireId: 'ultrafast', displayName: 'Ultrafast'},
          ] : [],
        }],
        supportsSpeed: engine === 'codex' && !prof?.local,
      };
    }

    // Gemini CLI already maintains a single shared cache/inflight/cooldown/generation inside GeminiCliCatalogReader.
    // Delegate directly so /api/model-catalog and /api/gemini/catalog never diverge across two cache layers.
    if (engine === 'gemini') {
      const cat = await this.readGemini(targetProfileId, allConversations, !!options.refresh);
      this.recordCatalogObservation(engine, targetProfileId, cat);
      return cat;
    }

    const cacheKey = `${engine}:${targetProfileId}`;
    const resolvedExe = prof?.local ? {version: null, executable: ''} : resolveCatalogExecutable(this.cfg, engine);
    const exeFp = prof?.local ? 'local' : executableFingerprint(resolvedExe.executable);
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (!options.refresh && cached && cached.exeFingerprint === exeFp) {
      const age = now - cached.at;
      if (age < cached.ttl) {
        return cached.catalog;
      }
      if (age < cached.staleTtl) {
        // Stale-While-Revalidate: serve cached models at 0ms latency while refreshing quietly in the background.
        if (!this.inflight.has(cacheKey) && !this.bgRefreshInflight.has(cacheKey)) {
          this.bgRefreshInflight.add(cacheKey);
          void this.fetchAndCache(engine, targetProfileId, prof, allConversations, exeFp, resolvedExe, {
            refresh: false,
            activeAgent: options.activeAgent,
            activeAgentReleaseId: options.activeAgentReleaseId,
          })
            .catch(() => {})
            .finally(() => {
              this.bgRefreshInflight.delete(cacheKey);
            });
        }
        return cached.catalog;
      }
    }
    const existingInflight = this.inflight.get(cacheKey);
    if (!options.refresh && existingInflight) return existingInflight;

    return await this.fetchAndCache(engine, targetProfileId, prof, allConversations, exeFp, resolvedExe, options);
  }

  private async fetchAndCache(
    engine: Engine,
    targetProfileId: string,
    prof: Profile | undefined,
    allConversations: Conversation[],
    exeFp: string,
    resolvedExe: {version: string | null; executable: string},
    options: {refresh?: boolean; activeAgent?: any; activeAgentReleaseId?: string | null},
  ): Promise<LiveLaneCatalog> {
    const cacheKey = `${engine}:${targetProfileId}`;
    // Monotonic generation per cacheKey prevents an older in-flight read from overwriting
    // or clearing the cache after a newer refresh=1 has already completed (with B or failure).
    const gen = (this.cacheGen.get(cacheKey) || 0) + 1;
    this.cacheGen.set(cacheKey, gen);
    if (options.refresh) {
      this.cache.delete(cacheKey);
    }

    // Do not let an old chat PID from a previous engine version (or pre-upgrade binary) poison the catalog.
    const prevCachedFp = this.cache.get(cacheKey)?.exeFingerprint;
    const binaryChangedSinceCache = !!prevCachedFp && prevCachedFp !== exeFp;
    const activeAgentMatchesVersion =
      !options.refresh &&
      !binaryChangedSinceCache &&
      (!resolvedExe.version || (options.activeAgentReleaseId || null) === resolvedExe.version);
    const usableActiveAgent = activeAgentMatchesVersion ? options.activeAgent : undefined;

    const task = (async (): Promise<LiveLaneCatalog> => {
      if (engine === 'codex') {
        return await this.readCodex(targetProfileId, prof, usableActiveAgent, resolvedExe.executable);
      }
      if (engine === 'claude') {
        return await this.readClaude(targetProfileId, prof, resolvedExe.executable);
      }
      return await this.readGemini(targetProfileId, allConversations, !!options.refresh);
    })();

    this.inflight.set(cacheKey, task);
    try {
      const catalog = await task;
      if (this.cacheGen.get(cacheKey) === gen) {
        if (catalog.source !== 'fallback' && !catalog.warning) {
          const ttl = catalog.local ? 60_000 : 300_000;
          const staleTtl = catalog.local ? 120_000 : 1_800_000;
          this.cache.set(cacheKey, {at: Date.now(), ttl, staleTtl, exeFingerprint: exeFp, catalog});
          this.recordCatalogObservation(engine, targetProfileId, catalog);
        } else {
          this.cache.delete(cacheKey);
        }
      }
      return catalog;
    } catch (err) {
      if (this.cacheGen.get(cacheKey) === gen) {
        this.cache.delete(cacheKey);
      }
      throw err;
    } finally {
      if (this.inflight.get(cacheKey) === task) this.inflight.delete(cacheKey);
    }
  }

  async refreshEngineRepresentative(
    engine: Engine,
    allConversations: () => Conversation[],
    options: {force?: boolean} = {},
  ): Promise<LiveLaneCatalog | null> {
    if (this.cfg.testMode) return null;
    try {
      const engineProfiles = profilesForEngine(this.cfg, engine);
      const target =
        engineProfiles.find((p) => !p.local && (p.hasLogin || engine === 'gemini')) ||
        engineProfiles.find((p) => !p.local);
      if (!target) return null;
      return await this.readForEngineProfile(engine, target.id, allConversations(), {
        refresh: !!options.force,
        fallbackModel: target.model || undefined,
        fallbackEffort: target.effort || undefined,
      });
    } catch {
      return null;
    }
  }

  async refreshAllRepresentatives(
    allConversations: () => Conversation[],
    options: {force?: boolean} = {},
  ): Promise<void> {
    for (const engine of ['codex', 'claude', 'gemini'] as const) {
      await this.refreshEngineRepresentative(engine, allConversations, options);
    }
  }

  async probeCodexExecutable(
    executable: string,
    prof: Profile,
    timeoutMs = 15_000,
    options?: {requirePerTurnSpeed?: boolean},
  ): Promise<LiveModelEntry[]> {
    const raw = await this.probeCodexProcess(prof, executable, timeoutMs, options);
    return mapCodexRawModels(raw);
  }

  async probeClaudeExecutable(executable: string, prof: Profile, timeoutMs = 15_000): Promise<LiveModelEntry[]> {
    const catalog = await this.readClaude(prof.id, prof, executable, timeoutMs);
    if (catalog.source === 'fallback' || catalog.warning) {
      throw new Error(catalog.warning || 'Claude SDK probe returned fallback catalog');
    }
    return catalog.models;
  }

  async probeGeminiExecutable(executable: string, timeoutMs = 15_000): Promise<LiveModelEntry[]> {
    if (!this.geminiCliCatalog) {
      throw new Error('Gemini CLI catalog is not connected.');
    }
    const variants = await this.geminiCliCatalog.probeExecutable(executable, timeoutMs);
    return buildGeminiLiveModels(variants);
  }

  private async readCodex(
    profileId: string,
    prof: Profile | undefined,
    activeAgent?: any,
    executable?: string,
  ): Promise<LiveLaneCatalog> {
    if (prof?.local) {
      const conn = modelConnections(this.cfg).find(x => x.profile === profileId);
      const probe = conn
        ? await probeConnection(conn).catch((e: any) => ({
            models: [] as string[],
            available: false,
            error: e?.message || 'Local connection is blocked by address policy.',
          }))
        : {models: [] as string[], available: false, error: 'Local connection not found.'};
      const ids = [...new Set([conn?.model || prof.model, ...(probe.models || [])].filter(Boolean))];
      if (!probe.available) {
        return {
          version: 1,
          engine: 'codex',
          profile: profileId,
          local: true,
          observedAt: new Date().toISOString(),
          source: 'fallback',
          models: mapLocalRawModels(ids),
          supportsSpeed: false,
          warning: (probe as any).error || 'Local model server is unavailable.',
        };
      }
      return {
        version: 1,
        engine: 'codex',
        profile: profileId,
        local: true,
        observedAt: new Date().toISOString(),
        source: 'codex_local_http',
        models: mapLocalRawModels(ids),
        supportsSpeed: false,
      };
    }

    if (activeAgent && typeof activeAgent.listModels === 'function' && !activeAgent.closed) {
      try {
        const raw = await activeAgent.listModels();
        const models = mapCodexRawModels(raw);
        if (models.length > 0) {
          return {
            version: 1, engine: 'codex', profile: profileId, local: false,
            observedAt: new Date().toISOString(), source: 'codex_app_server',
            models, supportsSpeed: models.some(m => m.speedTiers.length > 0),
          };
        }
      } catch {}
    }

    const codexExe = executable || resolveCatalogExecutable(this.cfg, 'codex').executable;
    if (!prof || !codexExe) throw Error('Codex profile is unavailable');
    const raw = await this.probeCodexProcess(prof, codexExe);
    const models = mapCodexRawModels(raw);
    return {
      version: 1,
      engine: 'codex',
      profile: profileId,
      local: false,
      observedAt: new Date().toISOString(),
      source: 'codex_app_server',
      models,
      supportsSpeed: models.some(m => m.speedTiers.length > 0),
    };
  }

  private probeCodexProcess(
    prof: Profile,
    executable?: string,
    timeoutMs = 10_000,
    options?: {requirePerTurnSpeed?: boolean},
  ): Promise<any[]> {
    const codexExe = executable || resolveCatalogExecutable(this.cfg, 'codex').executable;
    return new Promise((resolve, reject) => {
      // Never write SQLite/installation files into the persistent native profile during catalog reads.
      const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-codex-catalog-'));
      copyProfileFiles(prof.path, scratchDir, ['auth.json', 'config.toml']);
      const env = childEnv(this.cfg, scratchDir, 'codex');
      const child = spawn(
        codexExe,
        [
          'app-server', '--listen', 'stdio://',
          '-c', 'cli_auth_credentials_store="file"',
          '-c', 'sqlite_home=' + JSON.stringify(scratchDir),
          '-c', 'check_for_update_on_startup=false',
        ],
        {cwd: scratchDir, env, windowsHide: true, stdio: 'pipe'},
      );
      let nextId = 0;
      let settled = false;
      const closedPromise = new Promise<void>((res) => {
        child.once('close', () => res());
        child.once('error', () => res());
      });
      const pending = new Map<number, (msg: any) => void>();
      const finish = (err?: Error, data?: any[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reader.close();
        try { child.stdin.end(); } catch {}
        void (async () => {
          if (child.exitCode === null && child.signalCode === null) {
            await raceWithTimeout(closedPromise, 500);
          }
          if (child.exitCode === null && child.signalCode === null) {
            await raceWithTimeout(
              Promise.all([killProcessTree(child), closedPromise]),
              WINDOWS_TREE_KILL_TIMEOUT_MS + WINDOWS_TASKKILL_TIMEOUT_MS + 2000,
            );
          }
          await removeScratchDirAsync(scratchDir);
          if (err) reject(err);
          else resolve(data || []);
        })();
      };
      const timer = setTimeout(() => finish(new Error('Codex model catalog request timed out')), timeoutMs);
      const reader = readLines(
        child.stdout,
        (line) => {
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const fn = pending.get(msg.id)!;
              pending.delete(msg.id);
              fn(msg);
            }
          } catch {}
        },
        (err) => finish(err),
      );
      child.once('error', (err) => finish(err));
      child.once('exit', (code) => {
        if (!settled) finish(new Error('Codex exited before returning model catalog: ' + code));
      });
      const call = (method: string, params: any) =>
        new Promise<any>((res, rej) => {
          const id = ++nextId;
          pending.set(id, (msg) => (msg.error ? rej(new Error(msg.error.message || 'RPC error')) : res(msg.result)));
          child.stdin.write(JSON.stringify({id, method, params}) + '\n');
        });

      (async () => {
        const initialized = await call('initialize', {
          clientInfo: {name: 'cohavero_catalog_probe', version: '1.0.0'},
          capabilities: {experimentalApi: true},
        });
        if (options?.requirePerTurnSpeed) {
          assertCodexSmokeUserAgent(initialized?.userAgent);
        }
        child.stdin.write(JSON.stringify({method: 'initialized', params: {}}) + '\n');
        const items: any[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 5; page++) {
          const res = await call('model/list', {limit: 100, ...(cursor ? {cursor} : {})});
          if (Array.isArray(res?.data)) items.push(...res.data);
          if (!res?.nextCursor) break;
          cursor = res.nextCursor;
        }
        finish(undefined, items);
      })().catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
    });
  }

  private async readClaude(
    profileId: string,
    prof: Profile | undefined,
    executable?: string,
    timeoutMs = 12_000,
  ): Promise<LiveLaneCatalog> {
    const claudeExe = executable || resolveCatalogExecutable(this.cfg, 'claude').executable;
    if (!prof || !claudeExe) {
      return {
        version: 1, engine: 'claude', profile: profileId, local: false,
        observedAt: new Date().toISOString(), source: 'fallback',
        models: ['sonnet', 'opus', 'haiku'].map(id => ({
          id, displayName: id, isAlias: true, efforts: effortLevels('claude'), defaultEffort: 'high', speedTiers: [],
        })),
        supportsSpeed: false,
        warning: !claudeExe ? 'Claude CLI is not configured.' : 'Claude profile is unavailable.',
      };
    }
    // Isolate Claude SDK catalog probe in a disposable scratch profile so persistent config/history stays untouched.
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cohavero-claude-catalog-'));
    copyProfileFiles(prof.path, scratchDir, ['.credentials.json', 'settings.json', '.claude.json']);
    const probeEnv = childEnv(this.cfg, scratchDir, 'claude');
    delete probeEnv.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE;
    probeEnv.HOME = scratchDir;
    probeEnv.USERPROFILE = scratchDir;
    async function* holdPrompt(): AsyncGenerator<any> {
      await new Promise(() => {});
    }
    const procRef: {child: ReturnType<typeof spawn> | null; exitPromise: Promise<void> | null} = {
      child: null,
      exitPromise: null,
    };
    const q = query({
      prompt: holdPrompt(),
      options: {
        cwd: scratchDir,
        env: probeEnv,
        pathToClaudeCodeExecutable: claudeExe,
        settingSources: ['user'],
        spawnClaudeCodeProcess: (opts) => {
          const child = spawn(opts.command, opts.args, {
            cwd: opts.cwd,
            env: opts.env,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          child.stderr.resume();
          child.stderr.on('error', () => {});
          const onAbort = () => { void killProcessTree(child); };
          if (opts.signal.aborted) {
            onAbort();
          } else {
            opts.signal.addEventListener('abort', onAbort, {once: true});
          }
          const clearAbort = () => {
            opts.signal.removeEventListener('abort', onAbort);
            const t = setTimeout(() => { try { child.stderr.destroy(); } catch {} }, 200);
            t.unref?.();
          };
          child.once('exit', clearAbort);
          child.once('error', clearAbort);
          procRef.child = child;
          procRef.exitPromise = new Promise<void>((res) => {
            child.once('close', () => res());
            child.once('error', () => res());
          });
          let treeKillRequested = false;
          return {
            stdin: child.stdin,
            stdout: child.stdout,
            get killed() {
              return child.killed || treeKillRequested;
            },
            get exitCode() {
              return child.exitCode;
            },
            get signalCode() {
              return child.signalCode;
            },
            kill() {
              if (child.exitCode !== null || child.signalCode !== null) return false;
              treeKillRequested = true;
              void killProcessTree(child);
              return true;
            },
            on: child.on.bind(child) as any,
            once: child.once.bind(child) as any,
            off: child.off.bind(child) as any,
          };
        },
      },
    });
    const timer = setTimeout(() => { try { q.close(); } catch {} }, timeoutMs);
    try {
      const list = await q.supportedModels();
      const models = mapClaudeRawModels(list, true);
      return {
        version: 1, engine: 'claude', profile: profileId, local: false,
        observedAt: new Date().toISOString(), source: 'claude_sdk',
        models, supportsSpeed: models.some(m => m.speedTiers.length > 0),
      };
    } finally {
      clearTimeout(timer);
      try { q.close(); } catch {}
      try {
        await raceWithTimeout(
          typeof (q as any).return === 'function' ? (q as any).return() : Promise.resolve(),
          3000,
        );
      } catch {}
      if (procRef.exitPromise) {
        await raceWithTimeout(procRef.exitPromise, 3000);
      }
      if (procRef.child && procRef.child.exitCode === null && procRef.child.signalCode === null) {
        await killProcessTree(procRef.child);
        if (procRef.exitPromise) {
          await raceWithTimeout(procRef.exitPromise, 2000);
        }
      }
      await removeScratchDirAsync(scratchDir);
    }
  }

  private async readGemini(profileId: string, allConversations: Conversation[], refresh = false): Promise<LiveLaneCatalog> {
    const binding = geminiProfileBinding(this.cfg, {engine: 'gemini', profile: profileId});
    const acpCat = geminiProfileCatalog(allConversations, binding);
    let variants: Array<{id: string; label: string}> = [];
    let cliError = '';
    if (this.geminiCliCatalog) {
      try {
        const cli = await this.geminiCliCatalog.read(binding, {refresh});
        variants = cli.variants || [];
      } catch (err: any) {
        cliError = err instanceof Error ? err.message : String(err || 'Gemini CLI catalog is unavailable.');
      }
    } else {
      cliError = 'Gemini CLI catalog is not connected.';
    }
    const models = buildGeminiLiveModels(variants, acpCat);
    if (cliError || variants.length === 0) {
      return {
        version: 1,
        engine: 'gemini',
        profile: profileId,
        local: false,
        observedAt: new Date().toISOString(),
        source: 'fallback',
        models,
        supportsSpeed: false,
        warning: cliError || 'Gemini CLI catalog returned no available models.',
      };
    }
    return {
      version: 1,
      engine: 'gemini',
      profile: profileId,
      local: false,
      observedAt: new Date().toISOString(),
      source: 'gemini_cli_and_acp',
      models,
      supportsSpeed: false,
    };
  }
}
