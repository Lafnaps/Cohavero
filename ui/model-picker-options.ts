import type {Engine} from '../src/types';

export const CUSTOM_MODEL_SENTINEL = '__custom__';

export const ENGINE_FALLBACK_MODELS: Record<Engine, string[]> = {
  codex: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-5.4', 'gpt-5.4-mini'],
  claude: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  gemini: ['gemini-4-neon', 'gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],
};

export interface ModelPickerEntry {
  id: string;
  label: string;
  isDefault?: boolean;
  efforts?: string[];
  defaultEffort?: string | null;
}

export interface RawLiveModel {
  id?: string;
  model?: string;
  displayName?: string;
  label?: string;
  isDefault?: boolean;
  efforts?: string[];
  defaultEffort?: string | null;
}

export function formatModelOptionLabel(id: string, displayName?: string): string {
  const cleanId = id.trim();
  const cleanDisplay = (displayName || '').trim();
  return cleanDisplay || cleanId;
}

export function disambiguateModelOptionLabels<T extends {id: string; label: string}>(entries: T[]): T[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const key = entry.label.trim().toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return entries.map((entry) => {
    const key = entry.label.trim().toLowerCase();
    if ((counts.get(key) || 0) > 1 && key !== entry.id.trim().toLowerCase()) {
      return {...entry, label: `${entry.label} (${entry.id})`};
    }
    return entry;
  });
}

export function buildModelPickerOptions(params: {
  engine: Engine;
  local?: boolean;
  liveModels?: RawLiveModel[];
  profileModel?: string;
  currentModel?: string;
  extraProfileModels?: Array<string | undefined>;
}): ModelPickerEntry[] {
  const seen = new Set<string>();
  const list: ModelPickerEntry[] = [];
  const push = (
    id?: string,
    displayName?: string,
    isDefault?: boolean,
    efforts?: string[],
    defaultEffort?: string | null,
  ) => {
    const clean = (id || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    list.push({
      id: clean,
      label: formatModelOptionLabel(clean, displayName),
      ...(isDefault ? {isDefault: true} : {}),
      ...(Array.isArray(efforts) ? {efforts} : {}),
      ...(defaultEffort !== undefined ? {defaultEffort} : {}),
    });
  };

  const live = Array.isArray(params.liveModels) ? params.liveModels : [];
  for (const m of live) {
    if (!m) continue;
    const id = typeof m === 'string' ? m : m.id || m.model;
    const display = typeof m === 'string' ? undefined : m.displayName || m.label;
    const isDef = typeof m === 'string' ? false : !!m.isDefault;
    const efforts = typeof m === 'string' ? undefined : m.efforts;
    const defaultEffort = typeof m === 'string' ? undefined : m.defaultEffort;
    push(id, display, isDef, efforts, defaultEffort);
  }

  push(params.profileModel);
  push(params.currentModel);

  if (live.length === 0) {
    for (const m of params.extraProfileModels || []) push(m);
    if (!params.local) {
      for (const m of ENGINE_FALLBACK_MODELS[params.engine] || []) push(m);
    }
  }

  return disambiguateModelOptionLabels(list);
}

export function resolveModelSelectValue(params: {
  model: string;
  options: Array<{id: string}>;
  customMode: boolean;
  allowProfileDefault?: boolean;
}): string {
  const clean = params.model.trim();
  if (params.customMode) return CUSTOM_MODEL_SENTINEL;
  if (!clean) return params.allowProfileDefault ? '' : params.options[0]?.id || CUSTOM_MODEL_SENTINEL;
  return params.options.some((o) => o.id === clean) ? clean : CUSTOM_MODEL_SENTINEL;
}
