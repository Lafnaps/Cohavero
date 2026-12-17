// Browser-safe shared helpers for live model families, newer-in-family hints,
// and model-switch compatibility checks (zero Node.js imports).

export interface ModelSpeedOption {
  id: string;
  wireId: string;
  displayName: string;
  description?: string;
}

export interface ModelCatalogEntry {
  id: string;
  displayName: string;
  resolvedModel?: string;
  isAlias?: boolean;
  isDefault?: boolean;
  description?: string;
  efforts: string[];
  defaultEffort?: string | null;
  speedTiers: ModelSpeedOption[];
  modalities?: string[];
  family?: string;
}

export interface ModelChangeAdjustment {
  field: 'effort' | 'speed';
  from: string;
  to: string;
  fromValue: string;
  toValue: string;
}

export interface ModelChangePlan {
  compatible: boolean;
  changes: ModelChangeAdjustment[];
  nextEffort: string;
  nextSpeed?: 'inherit' | 'default' | 'fast' | 'ultrafast';
}

export function deriveModelFamily(id: string): string | undefined {
  const s = (id || '').trim().toLowerCase();
  if (!s) return undefined;
  // e.g. gpt-6.2-astra / gpt-6-astra -> gpt:astra; gpt-6.2-sol / gpt-5.6-sol -> gpt:sol
  const openaiTier = /^gpt-\d+(?:\.\d+)?-([a-z][a-z0-9-]*)$/.exec(s);
  if (openaiTier) return 'gpt:' + openaiTier[1];
  // e.g. claude-opus-4-6 / claude-opus-5-5 -> claude:opus
  const claudeTier = /^claude-(opus|sonnet|haiku)-\d/.exec(s);
  if (claudeTier) return 'claude:' + claudeTier[1];
  // e.g. gemini-4-neon / gemini-3.8-flash -> gemini:neon / gemini:flash
  const geminiTier = /^gemini-\d+(?:\.\d+)?-([a-z][a-z0-9-]*)$/.exec(s);
  if (geminiTier) return 'gemini:' + geminiTier[1];
  return undefined;
}

function parseVersionTuple(id: string): number[] | null {
  const m = /(?:^|-)(\d+)(?:[.-](\d+))?(?=-|$)/.exec((id || '').trim().toLowerCase());
  if (!m) return null;
  return [Number(m[1]), m[2] !== undefined ? Number(m[2]) : 0];
}

/** Informational hint only; computed per chat model, never shared across chats. */
export function findNewerInFamily(
  currentModel: string,
  models: ReadonlyArray<Pick<ModelCatalogEntry, 'id' | 'displayName' | 'isAlias'>>,
): {id: string; displayName: string} | null {
  if (!currentModel || !Array.isArray(models) || !models.length) return null;
  const fam = deriveModelFamily(currentModel);
  const curVer = parseVersionTuple(currentModel);
  if (!fam || !curVer) return null;
  let best: {entry: Pick<ModelCatalogEntry, 'id' | 'displayName'>; ver: number[]} | null = null;
  for (const m of models) {
    if (!m?.id || m.id === currentModel || m.isAlias || deriveModelFamily(m.id) !== fam) continue;
    if (/preview|exp|beta|nightly/i.test(m.id) && !/preview|exp|beta|nightly/i.test(currentModel)) continue;
    const v = parseVersionTuple(m.id);
    if (!v) continue;
    const newer = v[0] > curVer[0] || (v[0] === curVer[0] && v[1] > curVer[1]);
    if (!newer) continue;
    if (!best || v[0] > best.ver[0] || (v[0] === best.ver[0] && v[1] > best.ver[1])) {
      best = {entry: m, ver: v};
    }
  }
  return best ? {id: best.entry.id, displayName: best.entry.displayName || best.entry.id} : null;
}

function formatSpeedDisplay(speedId: string, tiers?: ReadonlyArray<ModelSpeedOption>): string {
  const found = tiers?.find((t) => t.id === speedId || t.wireId === speedId);
  if (found?.displayName) return found.displayName;
  if (speedId === 'ultrafast') return 'Ultrafast';
  if (speedId === 'fast' || speedId === 'priority') return 'Fast';
  if (speedId === 'default') return 'standard';
  return speedId || 'inherit';
}

/**
 * Predicts whether switching to `targetEntry` preserves the current chat's
 * effort and speed, or requires replacing one or both settings.
 */
export function planModelChange(
  current: {
    engine?: string;
    effort?: string | null;
    codexSpeed?: 'inherit' | 'default' | 'fast' | 'ultrafast' | string | null;
  },
  targetEntry: Pick<ModelCatalogEntry, 'efforts' | 'defaultEffort' | 'speedTiers'> | null | undefined,
  currentEntry?: Pick<ModelCatalogEntry, 'speedTiers'> | null,
): ModelChangePlan {
  const curEffort = (current.effort || '').trim();
  const curSpeed = (current.codexSpeed || 'inherit') as 'inherit' | 'default' | 'fast' | 'ultrafast';
  const changes: ModelChangeAdjustment[] = [];
  let nextEffort = curEffort;
  let nextSpeed: 'inherit' | 'default' | 'fast' | 'ultrafast' | undefined;

  if (!targetEntry) {
    return {compatible: true, changes, nextEffort};
  }

  // Effort compatibility
  if (targetEntry.efforts.length === 0) {
    if (curEffort) {
      nextEffort = '';
      changes.push({
        field: 'effort',
        from: curEffort,
        to: 'off',
        fromValue: curEffort,
        toValue: '',
      });
    }
  } else if (curEffort && !targetEntry.efforts.includes(curEffort)) {
    nextEffort =
      targetEntry.defaultEffort && targetEntry.efforts.includes(targetEntry.defaultEffort)
        ? targetEntry.defaultEffort
        : targetEntry.efforts[targetEntry.efforts.length - 1];
    changes.push({
      field: 'effort',
      from: curEffort,
      to: nextEffort,
      fromValue: curEffort,
      toValue: nextEffort,
    });
  }

  // Speed compatibility (Codex cloud & Claude Fast Mode)
  const targetTiers = targetEntry.speedTiers || [];
  if (current.engine === 'codex' || current.engine === 'claude') {
    if (curSpeed === 'ultrafast' && targetTiers.length > 0 && !targetTiers.some((t) => t.id === 'ultrafast')) {
      nextSpeed = targetTiers.some((t) => t.id === 'fast') ? 'fast' : 'inherit';
      changes.push({
        field: 'speed',
        from: formatSpeedDisplay(curSpeed, currentEntry?.speedTiers),
        to: formatSpeedDisplay(nextSpeed, targetTiers),
        fromValue: curSpeed,
        toValue: nextSpeed,
      });
    } else if ((curSpeed === 'fast' || curSpeed === 'ultrafast') && targetTiers.length === 0) {
      nextSpeed = 'inherit';
      changes.push({
        field: 'speed',
        from: formatSpeedDisplay(curSpeed, currentEntry?.speedTiers),
        to: 'standard',
        fromValue: curSpeed,
        toValue: 'inherit',
      });
    } else if (curSpeed === 'fast' && targetTiers.length > 0 && !targetTiers.some((t) => t.id === 'fast')) {
      nextSpeed = 'inherit';
      changes.push({
        field: 'speed',
        from: formatSpeedDisplay(curSpeed, currentEntry?.speedTiers),
        to: 'standard',
        fromValue: curSpeed,
        toValue: 'inherit',
      });
    }
  }

  return {
    compatible: changes.length === 0,
    changes,
    nextEffort,
    ...(nextSpeed !== undefined ? {nextSpeed} : {}),
  };
}
