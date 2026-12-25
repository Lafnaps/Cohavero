import type {ModelCatalogEntry, ModelSpeedOption} from '../src/model-catalog-helpers';
import {effortLevels} from '../src/effort';
import {speedLabel, type SettingView} from './effective-settings';

export interface PendingTurnChange {
  currentValue: string;
  currentLabel: string;
  nextValue: string;
  nextLabel: string;
  canRevert: boolean;
  revertPayload: {model?: string; effort?: string; codexSpeed?: string};
}

type Field = 'model' | 'effort' | 'serviceTier';
type HeaderSettings = Partial<Record<Field, Partial<SettingView>>>;
type HeaderModel = Pick<ModelCatalogEntry, 'id' | 'displayName' | 'resolvedModel'> & {efforts?: readonly string[]};
type HeaderChat = {
  engine?: string;
  model?: string | null;
  effort?: string | null;
  codexSpeed?: string | null;
  status?: string;
  geminiModelSelection?: {kind?: string; id?: string} | null;
};

interface HeaderInputs {
  chat: HeaderChat | null | undefined;
  settings: {running: boolean; current: HeaderSettings; next: HeaderSettings} | null | undefined;
  liveModels: readonly HeaderModel[];
  effortOptions: readonly string[];
  effortSupported: boolean;
  speedOptions: readonly ModelSpeedOption[];
  speedSupported: boolean;
  ready: boolean;
  catalogLoading?: boolean;
}

const GEMINI_VARIANT_RE = /^(.+)-(low|medium|high|xhigh)$/i;
const normalize = (value: string) => value.trim().toLowerCase();
const normSpeed = (value: string) => speedLabel(normalize(value));

export function sameSettingValue(a: string, b: string) {
  return normalize(a) === normalize(b);
}

export function matchesSpeedOption(option: ModelSpeedOption, value: string) {
  const tier = normSpeed(value);
  return normSpeed(option.id) === tier || (!!option.wireId && normSpeed(option.wireId) === tier);
}

export function findRunningModel<T extends HeaderModel>(models: readonly T[], value: string) {
  const id = normalize(value);
  return models.find(m => normalize(m.id) === id) ||
    models.find(m => m.resolvedModel && normalize(m.resolvedModel) === id);
}

export function parseGeminiVariantId(value: string): {baseId: string; effort: string} | null {
  const match = GEMINI_VARIANT_RE.exec(value.trim());
  if (!match) return null;
  return {baseId: normalize(match[1]), effort: normalize(match[2])};
}

export function resolveCatalogModel<T extends HeaderModel>(
  engine: string | undefined,
  models: readonly T[],
  value: string,
): T | undefined {
  if (!value.trim()) return undefined;
  const direct = findRunningModel(models, value);
  if (direct) return direct;
  if (engine === 'gemini') {
    const parsed = parseGeminiVariantId(value);
    if (parsed) return models.find(m => normalize(m.id) === parsed.baseId);
  }
  return undefined;
}

export interface HeaderEffortControlState {
  options: readonly string[];
  selectedEffort: string;
  /** Non-null when applying an effort must also send the verified base model (e.g. grouped Gemini CLI variant). */
  targetModelId: string | null;
}

export function resolveHeaderEffortState(
  chat: HeaderChat | null | undefined,
  liveModels: readonly HeaderModel[],
  selectedModelEntry: HeaderModel | null,
  isLocal: boolean,
  catalogLoading = false,
): HeaderEffortControlState {
  const cliVariantId =
    chat?.engine === 'gemini' && chat?.geminiModelSelection?.kind === 'cli_variant'
      ? chat.geminiModelSelection.id?.trim() || ''
      : '';
  if (cliVariantId) {
    const parsed = parseGeminiVariantId(cliVariantId);
    const verifiedBase = parsed && !catalogLoading
      ? liveModels.find(m => normalize(m.id) === parsed.baseId && Array.isArray(m.efforts) && m.efforts.length > 0) || null
      : null;
    if (!verifiedBase || !parsed) {
      return {options: [], selectedEffort: '', targetModelId: null};
    }
    const matchedEff = verifiedBase.efforts!.find(opt => sameSettingValue(opt, parsed.effort)) || parsed.effort;
    return {
      options: verifiedBase.efforts!,
      selectedEffort: matchedEff,
      targetModelId: verifiedBase.id,
    };
  }
  const options = selectedModelEntry
    ? selectedModelEntry.efforts || []
    : isLocal
      ? []
      : chat?.engine
        ? effortLevels(chat.engine)
        : [];
  return {
    options,
    selectedEffort: chat?.effort || '',
    targetModelId: null,
  };
}

export function buildNextEffortPayload(
  effort: string,
  targetModelId: string | null,
): {model?: string; effort: string} {
  return targetModelId ? {model: targetModelId, effort} : {effort};
}

interface GeminiIdentity {
  raw: string;
  baseId: string;
  effort: string | null;
  isVariant: boolean;
  entry: HeaderModel | undefined;
}

function parseGeminiIdentity(
  value: string,
  separateEffort: string | null | undefined,
  liveModels: readonly HeaderModel[],
): GeminiIdentity {
  const raw = value.trim();
  // Always parse effort-suffixed Gemini CLI variants before direct catalog matches so standalone
  // ungrouped CLI entries (with efforts: []) cannot masquerade as verified ACP models.
  const parsed = parseGeminiVariantId(raw);
  if (parsed) {
    return {
      raw,
      baseId: parsed.baseId,
      effort: parsed.effort,
      isVariant: true,
      entry: liveModels.find(m => normalize(m.id) === parsed.baseId),
    };
  }
  const direct = findRunningModel(liveModels, raw);
  if (direct) {
    return {
      raw,
      baseId: normalize(direct.id),
      effort: separateEffort?.trim() ? normalize(separateEffort) : null,
      isVariant: false,
      entry: direct,
    };
  }
  return {
    raw,
    baseId: normalize(raw),
    effort: separateEffort?.trim() ? normalize(separateEffort) : null,
    isVariant: false,
    entry: undefined,
  };
}

function geminiModelChange(
  {liveModels, settings, catalogLoading}: HeaderInputs,
  current: string,
  next: string,
): PendingTurnChange | null {
  const curEffortAck = settings?.current?.effort?.status === 'accepted' || settings?.current?.effort?.status === 'confirmed';
  const curSeparateEffort = curEffortAck ? settings?.current?.effort?.value : null;
  const nextSeparateEffort = settings?.next?.effort?.value || null;
  const cur = parseGeminiIdentity(current, curSeparateEffort, liveModels);
  const nxt = parseGeminiIdentity(next, nextSeparateEffort, liveModels);

  const sameBase = cur.baseId === nxt.baseId;
  if (sameBase) {
    if (curEffortAck && !!nextSeparateEffort) return null;
    if (!cur.effort || !nxt.effort || cur.effort === nxt.effort) return null;
  }

  let canRevert = false;
  let revertPayload: PendingTurnChange['revertPayload'] = {};
  if (!catalogLoading && cur.entry) {
    if (cur.isVariant || (nxt.isVariant && cur.effort)) {
      const matchedEff = cur.effort
        ? cur.entry.efforts?.find(opt => sameSettingValue(opt, cur.effort!))
        : undefined;
      if (matchedEff) {
        canRevert = true;
        revertPayload = {model: cur.entry.id, effort: matchedEff};
      }
    } else {
      canRevert = true;
      revertPayload = {model: cur.entry.id};
    }
  }

  const currentLabel = cur.isVariant
    ? current
    : cur.entry?.displayName || settings?.current.model?.text || current;
  const nextLabel = sameBase && nxt.isVariant
    ? next
    : nxt.entry?.displayName || settings?.next.model?.text || next;

  return {
    currentValue: current,
    currentLabel,
    nextValue: next,
    nextLabel,
    canRevert,
    revertPayload,
  };
}

function modelChange(inputs: HeaderInputs, current: string, next: string): PendingTurnChange | null {
  const {chat, liveModels, settings, catalogLoading} = inputs;
  const nextId = normalize(next);
  if (normalize(current) === nextId) return null;
  if (chat?.engine === 'gemini') return geminiModelChange(inputs, current, next);

  const currentEntry = findRunningModel(liveModels, current);
  const nextEntry = findRunningModel(liveModels, next);
  const currentModel = currentEntry?.resolvedModel || currentEntry?.id || current;
  const nextModel = nextEntry?.resolvedModel || nextEntry?.id || next;
  if (sameSettingValue(currentModel, nextModel)) return null;

  // Prefer the verified selectable catalog ID (e.g. Claude alias) so compatibility checks run on Revert.
  const canRevert = !(chat?.engine === 'claude' && (catalogLoading || (!currentEntry && liveModels.length === 0)));
  const revertPayload: PendingTurnChange['revertPayload'] = canRevert
    ? {model: currentEntry?.id || current}
    : {};

  return {
    currentValue: current,
    currentLabel: currentEntry?.displayName || settings?.current.model?.text || current,
    nextValue: next,
    nextLabel: nextEntry?.displayName || settings?.next.model?.text || next,
    canRevert,
    revertPayload,
  };
}

export function resolvePendingHeaderChanges(inputs: HeaderInputs): Record<Field, PendingTurnChange | null> {
  const {ready, chat, settings, effortSupported, effortOptions, speedSupported, speedOptions} = inputs;
  const changes: Record<Field, PendingTurnChange | null> = {model: null, effort: null, serviceTier: null};
  if (ready !== true || settings?.running !== true || (chat?.status && chat.status !== 'running')) return changes;

  for (const field of ['model', 'effort', 'serviceTier'] as const) {
    const active = settings.current?.[field];
    if (active?.status !== 'accepted' && active?.status !== 'confirmed') continue;
    const current = active.value;
    const next = settings.next?.[field]?.value;
    // Unknown inherited speed and CLI variants without a separate effort have no next value.
    if (!current?.trim() || !next?.trim()) continue;

    if (field === 'model') {
      changes.model = modelChange(inputs, current, next);
    } else if (field === 'effort') {
      if (!effortSupported || sameSettingValue(current, next)) continue;
      const revertEffort = effortOptions.find(opt => sameSettingValue(opt, current));
      changes.effort = {
        currentValue: current, currentLabel: active.text || current,
        nextValue: next, nextLabel: settings.next.effort?.text || next,
        canRevert: !!revertEffort, revertPayload: revertEffort ? {effort: revertEffort} : {},
      };
    } else {
      if (!speedSupported || normSpeed(current) === normSpeed(next)) continue;
      const revertOpt = speedOptions.find(opt => matchesSpeedOption(opt, current));
      const nextOpt = speedOptions.find(opt => matchesSpeedOption(opt, next));
      changes.serviceTier = {
        currentValue: current, currentLabel: revertOpt?.displayName || speedLabel(current),
        nextValue: next, nextLabel: nextOpt?.displayName || speedLabel(next),
        canRevert: !!revertOpt, revertPayload: revertOpt ? {codexSpeed: revertOpt.id} : {},
      };
    }
  }
  return changes;
}
