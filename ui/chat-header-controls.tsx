import React, {useEffect, useMemo, useRef, useState} from 'react';
import {CapacityBadge, HeaderAccount} from './capacity';
import {effortLevels} from '../src/effort';
import {
  findNewerInFamily,
  planModelChange,
  type ModelChangeAdjustment,
} from '../src/model-catalog-helpers';
import {modelOptionSubtitle} from './ui-format-helpers';
import {subscribeTopic} from './resource-refresh';
import {captureServerError, getActiveI18n, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';
import './header-popovers.css';
export {modelOptionSubtitle};

type PopoverKind = 'account' | 'model' | 'effort' | 'speed' | 'context' | null;

export const GEMINI_CONTEXT_WARN_TOKENS = 250_000;
export const GEMINI_CONTEXT_HIGH_TOKENS = 400_000;

export interface GeminiContextUsageProp {
  used: number;
  size: number;
  observedAt?: string;
}

export interface GeminiContextWarning {
  level: 'warn' | 'high';
  used: number;
  size: number;
  usedLabel: string;
  sizeLabel: string;
  percent: number;
  chipLabel: string;
  title: string;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 || Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

export function geminiContextWarning(
  usage: GeminiContextUsageProp | null | undefined,
): GeminiContextWarning | null {
  if (!usage) return null;
  const used = Number(usage.used);
  const size = Number(usage.size);
  if (!Number.isFinite(used) || !Number.isFinite(size) || used < GEMINI_CONTEXT_WARN_TOKENS || size <= 0) {
    return null;
  }
  const level: 'warn' | 'high' = used >= GEMINI_CONTEXT_HIGH_TOKENS ? 'high' : 'warn';
  const usedLabel = formatTokenCount(used);
  const sizeLabel = formatTokenCount(size);
  const percent = Math.min(999, Math.round((used / size) * 100));
  return {
    level,
    used: Math.round(used),
    size: Math.round(size),
    usedLabel,
    sizeLabel,
    percent,
    chipLabel: `${usedLabel} ctx`,
    title:
      level === 'high'
        ? getActiveI18n().t('headerCtrl.geminiCtxHigh', {used: usedLabel, size: sizeLabel, percent})
        : getActiveI18n().t('headerCtrl.geminiCtxWarn', {used: usedLabel, size: sizeLabel, percent}),
  };
}

// Cache ONLY the profile-scoped model list (never chat-specific newerInFamily hints!).
const catalogCache = new Map<string, {at: number; catalog: any}>();
const CATALOG_TTL_MS = 240_000;

const DEFAULT_CODEX_SPEEDS = [
  {id: 'inherit', wireId: 'inherit', displayName: 'inherit', descKey: 'headerCtrl.speedInheritDesc' as const},
  {id: 'default', wireId: 'default', displayName: 'standard', descKey: 'headerCtrl.speedStandardDesc' as const},
  {id: 'fast', wireId: 'priority', displayName: 'Fast', descKey: 'headerCtrl.speedFastDesc' as const},
  {id: 'ultrafast', wireId: 'ultrafast', displayName: 'Ultrafast', descKey: 'headerCtrl.speedUltrafastDesc' as const},
];

export function resolveHeaderGeminiContext(
  chat: {id?: string; engine?: string; nativeId?: string | null} | null | undefined,
  detail:
    | {
        conversation?: {id?: string; engine?: string; nativeId?: string | null};
        geminiContext?: GeminiContextUsageProp | null;
      }
    | null
    | undefined,
): GeminiContextUsageProp | null {
  if (!chat?.id || chat.engine !== 'gemini' || typeof chat.nativeId !== 'string' || !chat.nativeId.trim()) {
    return null;
  }
  const dConv = detail?.conversation;
  if (
    !dConv ||
    dConv.id !== chat.id ||
    dConv.engine !== 'gemini' ||
    typeof dConv.nativeId !== 'string' ||
    !dConv.nativeId.trim() ||
    dConv.nativeId !== chat.nativeId
  ) {
    return null;
  }
  return detail?.geminiContext ?? null;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  if (typeof document !== 'undefined') {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {}
  }
  return false;
}

export function GeminiContextHintChip({
  chat,
  ready,
  contextUsage,
  open: controlledOpen,
  onToggle,
  className = 'header-chip-anchor',
}: {
  chat: any;
  ready: boolean;
  contextUsage?: GeminiContextUsageProp | null;
  open?: boolean;
  onToggle?: (nextOpen: boolean, triggerEl?: HTMLElement | null) => void;
  className?: string;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const [copiedCompact, setCopiedCompact] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : localOpen;
  const contextHint = useMemo(
    () => (ready && chat?.engine === 'gemini' ? geminiContextWarning(contextUsage) : null),
    [ready, chat?.engine, contextUsage],
  );

  useEffect(() => {
    setCopiedCompact(false);
    if (!isControlled) setLocalOpen(false);
  }, [chat?.id, chat?.nativeId, isControlled]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (isControlled || !localOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setLocalOpen(false);
        setCopiedCompact(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setLocalOpen(false);
        setCopiedCompact(false);
        triggerRef.current?.focus({preventScroll: true});
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [isControlled, localOpen]);

  if (!contextHint) return null;

  function setOpenState(next: boolean, el?: HTMLElement | null) {
    setCopiedCompact(false);
    if (isControlled) onToggle?.(next, el);
    else setLocalOpen(next);
  }

  async function handleCopy() {
    if (await copyTextToClipboard('/compact')) {
      setCopiedCompact(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedCompact(false), 2000);
    }
  }

  return (
    <div className={className} ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`header-context-hint header-chip-btn level-${contextHint.level}`}
        aria-label={getActiveI18n().t('headerCtrl.geminiCtxAria', {used: contextHint.usedLabel})}
        aria-expanded={isOpen}
        title={contextHint.title}
        onClick={(e) => setOpenState(!isOpen, e.currentTarget)}
      >
        <span className="header-context-dot" aria-hidden="true" />
        <span className="header-control-value">{contextHint.chipLabel}</span>
      </button>

      {isOpen && (
        <div className="header-popover header-context-popover" role="dialog" aria-label={getActiveI18n().t('headerCtrl.geminiCtxDialogAria')}>
          <div className="header-context-title">
            <span>{contextHint.level === 'high' ? getActiveI18n().t('headerCtrl.geminiCtxHighTitle') : getActiveI18n().t('headerCtrl.geminiCtxWarnTitle')}</span>
            <strong>
              {contextHint.usedLabel} / {contextHint.sizeLabel} ({contextHint.percent}%)
            </strong>
          </div>
          <div className="header-context-body">
            {getActiveI18n().t('headerCtrl.geminiCtxBodyPrefix')} <code>HTTP 400 INVALID_ARGUMENT</code>. {getActiveI18n().t('headerCtrl.geminiCtxBodyMid')} <code>/compact</code> {getActiveI18n().t('headerCtrl.geminiCtxBodySuffix')}
          </div>
          <div className="header-context-actions">
            <button type="button" className="header-context-copy-btn" onClick={() => void handleCopy()}>
              {copiedCompact ? getActiveI18n().t('headerCtrl.copiedCompact') : getActiveI18n().t('headerCtrl.copyCompact')}
            </button>
            <button
              type="button"
              className="header-popover-confirm-cancel"
              onClick={() => {
                setOpenState(false);
                triggerRef.current?.focus({preventScroll: true});
              }}
            >
              {getActiveI18n().t('common.close')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function clearHeaderCatalogCache() {
  catalogCache.clear();
}

export function ChatHeaderControls({
  chat,
  ready,
  settings,
  hostLabel,
  onSettings,
  profiles,
  api,
  post,
  onApplied,
  onError,
  contextUsage,
}: {
  chat: any;
  ready: boolean;
  settings: any;
  hostLabel: string;
  onSettings: (section: string) => void;
  profiles?: any[];
  api?: (path: string, init?: RequestInit) => Promise<any>;
  post?: (path: string, body?: any) => Promise<any>;
  onApplied?: () => void;
  onError?: (msg: StoredUiError | string) => void;
  contextUsage?: GeminiContextUsageProp | null;
}) {
  const {locale, t} = useI18n();
  const [openMenu, setOpenMenu] = useState<PopoverKind>(null);
  const [liveCatalog, setLiveCatalog] = useState<any>(null);
  const [catalogErrorState, setCatalogErrorState] = useState<StoredUiError | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localErrorState, setLocalErrorState] = useState<StoredUiError | null>(null);
  const catalogError = useMemo(() => renderStoredUiError(catalogErrorState, locale, t), [catalogErrorState, locale, t]);
  const localError = useMemo(() => renderStoredUiError(localErrorState, locale, t), [localErrorState, locale, t]);
  const [filterText, setFilterText] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [pendingSwitch, setPendingSwitch] = useState<{
    modelId: string;
    displayName: string;
    changes: ModelChangeAdjustment[];
  } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const activeCacheKeyRef = useRef('');
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const cacheKey = chat?.engine && chat?.profile ? `${chat.engine}:${chat.profile}` : '';
  activeCacheKeyRef.current = cacheKey;

  const currentProfile = useMemo(
    () => (profiles || []).find((p: any) => p.id === chat?.profile && p.engine === chat?.engine),
    [profiles, chat?.profile, chat?.engine],
  );

  async function fetchCatalog(forceRefresh = false) {
    if (!api || !chat?.id || !cacheKey) return;
    if (!forceRefresh) {
      const hit = catalogCache.get(cacheKey);
      if (hit && Date.now() - hit.at < CATALOG_TTL_MS) {
        setLiveCatalog(hit.catalog);
        setCatalogErrorState(null);
        return;
      }
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqCacheKey = cacheKey;
    const seq = ++requestSeqRef.current;
    setLoadingCatalog(true);
    setCatalogErrorState(null);
    try {
      const res = await api(
        `/conversations/${chat.id}/model-catalog${forceRefresh ? '?refresh=1' : ''}`,
        {signal: controller.signal},
      );
      if (res?.catalog) {
        catalogCache.set(reqCacheKey, {at: Date.now(), catalog: res.catalog});
        if (activeCacheKeyRef.current === reqCacheKey && requestSeqRef.current === seq) {
          setLiveCatalog(res.catalog);
          setCatalogErrorState(null);
        }
      } else if (activeCacheKeyRef.current === reqCacheKey && requestSeqRef.current === seq) {
        setCatalogErrorState({kind: 'i18n', key: 'headerCtrl.catalogEmpty'});
      }
    } catch (e: any) {
      if (controller.signal.aborted) return;
      if (activeCacheKeyRef.current === reqCacheKey && requestSeqRef.current === seq) {
        setCatalogErrorState(captureServerError(e, 'settings', {key: 'headerCtrl.catalogFailed'}));
      }
    } finally {
      if (requestSeqRef.current === seq) {
        setLoadingCatalog(false);
      }
    }
  }

  useEffect(() => {
    setOpenMenu(null);
    setLocalErrorState(null);
    setCatalogErrorState(null);
    setFilterText('');
    setPendingSwitch(null);
    abortRef.current?.abort();
    if (!ready || !chat?.id || !api || !cacheKey) {
      setLiveCatalog(null);
      return;
    }
    const hit = catalogCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CATALOG_TTL_MS) {
      setLiveCatalog(hit.catalog);
    } else {
      setLiveCatalog(null);
      void fetchCatalog(false);
    }
    return () => {
      abortRef.current?.abort();
    };
  }, [ready, chat?.id, cacheKey]);

  const [catalogSignal, setCatalogSignal] = useState(0);
  useEffect(
    () =>
      subscribeTopic(['model_catalog'], () => {
        catalogCache.clear();
        setCatalogSignal((n) => n + 1);
      }),
    [],
  );
  useEffect(() => {
    if (!catalogSignal || !ready || !chat?.id || !api || !cacheKey) return;
    void fetchCatalog(false);
  }, [catalogSignal]);

  const menuTriggerRef = useRef<HTMLElement | null>(null);
  function restoreMenuFocus(force = false) {
    const el = menuTriggerRef.current;
    menuTriggerRef.current = null;
    if (!el?.isConnected) return;
    requestAnimationFrame(() => {
      if (!el.isConnected) return;
      const active = document.activeElement;
      if (force || !active || active === document.body || (rootRef.current && rootRef.current.contains(active))) {
        el.focus({preventScroll: true});
      }
    });
  }
  useEffect(() => {
    if (!openMenu) {
      restoreMenuFocus(false);
      return;
    }
    const onDocDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        menuTriggerRef.current = null;
        setOpenMenu(null);
        setLocalErrorState(null);
        setPendingSwitch(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenMenu(null);
        setLocalErrorState(null);
        setPendingSwitch(null);
        restoreMenuFocus(true);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [openMenu]);

  const liveModels: any[] = liveCatalog?.models || [];
  const isLocal = !!currentProfile?.local || !!liveCatalog?.local;
  const selectedModelId = chat?.geminiModelSelection?.id || chat?.model || '';
  const selectedModelEntry = useMemo(
    () => liveModels.find((m: any) => m.id === selectedModelId) || null,
    [liveModels, selectedModelId],
  );
  // Always compute newerInFamily strictly for THIS chat's selected model.
  const newerInFamily = useMemo(
    () => findNewerInFamily(selectedModelId, liveModels),
    [selectedModelId, liveModels],
  );

  const currentModelSetting = settings?.current?.model;
  const currentModelValue = currentModelSetting?.value || (ready ? selectedModelId : null);
  const currentModelEntry = currentModelValue ? liveModels.find((m: any) => m.id === currentModelValue) : null;
  // F8: Decide inheritance strictly by value/status, never by comparing localized display strings.
  const modelChipText = !ready
    ? '…'
    : currentModelEntry?.displayName ||
      (currentModelSetting?.value ? currentModelSetting.text : '') ||
      (currentModelSetting && currentModelSetting.status !== 'next' ? currentModelSetting.text : '') ||
      selectedModelId ||
      'default';

  const effortOptions: string[] = selectedModelEntry
    ? selectedModelEntry.efforts
    : isLocal
      ? []
      : chat?.engine
        ? effortLevels(chat.engine)
        : [];
  const effortSupported = effortOptions.length > 0;
  const currentEffortSetting = settings?.current?.effort;
  const effortChipText = !ready
    ? '…'
    : currentEffortSetting?.value ||
      (currentEffortSetting?.status === 'next' ? chat?.effort || 'default' : currentEffortSetting?.text) ||
      chat?.effort ||
      'medium';

  const speedSupported = useMemo(() => {
    if (isLocal) return false;
    if (!chat?.engine || chat.engine === 'codex') {
      if (selectedModelEntry) return Array.isArray(selectedModelEntry.speedTiers) && selectedModelEntry.speedTiers.length > 0;
      if (liveCatalog) return !!liveCatalog.supportsSpeed;
      return true;
    }
    if (chat.engine === 'claude') {
      // Only show Fast for Claude when the selected model, profile, and adapter advertise it.
      return !!selectedModelEntry && Array.isArray(selectedModelEntry.speedTiers) && selectedModelEntry.speedTiers.length > 0;
    }
    return false;
  }, [isLocal, chat?.engine, selectedModelEntry, liveCatalog]);

  const speedOptions = selectedModelEntry?.speedTiers?.length
    ? selectedModelEntry.speedTiers
    : chat?.engine === 'claude'
      ? []
      : DEFAULT_CODEX_SPEEDS;
  const currentSpeedSetting = settings?.current?.serviceTier;
  const rawSpeedVal = currentSpeedSetting?.value;
  const matchedSpeedOpt = rawSpeedVal
    ? speedOptions.find((s: any) => s.id === rawSpeedVal || s.wireId === rawSpeedVal)
    : null;
  const speedChipText = !ready
    ? '…'
    : liveCatalog && matchedSpeedOpt
      ? matchedSpeedOpt.displayName
      : rawSpeedVal
        ? currentSpeedSetting?.text || rawSpeedVal
        : currentSpeedSetting?.status === 'next'
          ? 'inherit'
          : currentSpeedSetting?.text || 'standard';

  const interactive = !!(ready && post && chat?.id);

  function toggleMenu(kind: Exclude<PopoverKind, null>, triggerEl?: HTMLElement | null) {
    if (!ready) return;
    if (!interactive && kind !== 'context') {
      onSettings(kind === 'account' ? 'model' : kind);
      return;
    }
    setLocalErrorState(null);
    setPendingSwitch(null);
    const next = openMenu === kind ? null : kind;
    if (next) {
      // Capture the exact opener BEFORE React mounts the popover (which may autoFocus a search input).
      menuTriggerRef.current =
        triggerEl ||
        (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      if (next === 'model' && !liveModels.length && !loadingCatalog && !catalogErrorState) void fetchCatalog(false);
    }
    setOpenMenu(next);
  }

  async function submitNextModel(modelId: string) {
    if (!post || !chat?.id || busy) return;
    const trimmed = modelId.trim();
    if (!trimmed) return;
    setBusy(true);
    setLocalErrorState(null);
    try {
      await post(`/conversations/${chat.id}/next-model`, {model: trimmed});
      setOpenMenu(null);
      setCustomModel('');
      setPendingSwitch(null);
      restoreMenuFocus(true);
      onApplied?.();
    } catch (e: any) {
      const desc = captureServerError(e, 'settings', {text: e?.message || String(e)});
      setLocalErrorState(desc);
      onError?.(desc);
    } finally {
      setBusy(false);
    }
  }

  function requestModelSwitch(modelId: string) {
    const trimmed = modelId.trim();
    if (!trimmed || busy) return;
    if (trimmed === selectedModelId) {
      setOpenMenu(null);
      setPendingSwitch(null);
      return;
    }
    const targetEntry = liveModels.find((m: any) => m.id === trimmed) || null;
    const plan = planModelChange(
      {engine: chat?.engine, effort: chat?.effort, codexSpeed: chat?.codexSpeed},
      targetEntry,
      selectedModelEntry,
    );
    if (!plan.compatible) {
      setLocalErrorState(null);
      setPendingSwitch({
        modelId: trimmed,
        displayName: targetEntry?.displayName || trimmed,
        changes: plan.changes,
      });
      return;
    }
    void submitNextModel(trimmed);
  }

  async function applyNextEffort(eff: string) {
    if (!post || !chat?.id || busy) return;
    setBusy(true);
    setLocalErrorState(null);
    try {
      await post(`/conversations/${chat.id}/next-model`, {effort: eff});
      setOpenMenu(null);
      restoreMenuFocus(true);
      onApplied?.();
    } catch (e: any) {
      const desc = captureServerError(e, 'settings', {text: e?.message || String(e)});
      setLocalErrorState(desc);
      onError?.(desc);
    } finally {
      setBusy(false);
    }
  }

  async function applyNextSpeed(speedId: string) {
    if (!post || !chat?.id || busy) return;
    setBusy(true);
    setLocalErrorState(null);
    try {
      await post(`/conversations/${chat.id}/speed`, {
        codexSpeed: speedId,
        previous: chat.codexSpeed ?? 'inherit',
        profile: chat.profile,
        model: chat.model,
      });
      setOpenMenu(null);
      restoreMenuFocus(true);
      onApplied?.();
    } catch (e: any) {
      const desc = captureServerError(e, 'settings', {text: e?.message || String(e)});
      setLocalErrorState(desc);
      onError?.(desc);
    } finally {
      setBusy(false);
    }
  }

  async function switchAccount(targetProfileId: string) {
    if (!post || !chat?.id || busy) return;
    if (targetProfileId === chat.profile) {
      setOpenMenu(null);
      restoreMenuFocus(true);
      return;
    }
    if (chat.status === 'running' || !Array.isArray(chat.pool) || !chat.pool.includes(targetProfileId)) {
      setOpenMenu(null);
      onSettings('model');
      return;
    }
    setBusy(true);
    setLocalErrorState(null);
    try {
      await post(`/conversations/${chat.id}/switch-profile`, {profile: targetProfileId});
      setOpenMenu(null);
      restoreMenuFocus(true);
      onApplied?.();
    } catch {
      setOpenMenu(null);
      onSettings('model');
    } finally {
      setBusy(false);
    }
  }

  const allowedProfiles = useMemo(() => {
    if (!profiles?.length || !chat?.engine) return [];
    return profiles.filter((p: any) =>
      p.engine === chat.engine && (p.engine === 'gemini' ? p.available !== false : p.hasLogin),
    );
  }, [profiles, chat?.engine]);

  const filteredModels = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const base = liveModels.length
      ? liveModels
      : selectedModelId
        ? [{id: selectedModelId, displayName: selectedModelId}]
        : [];
    if (!q) return base;
    return base.filter(
      (m: any) =>
        m.id.toLowerCase().includes(q) ||
        (m.displayName || '').toLowerCase().includes(q) ||
        (m.description || '').toLowerCase().includes(q),
    );
  }, [liveModels, filterText, selectedModelId]);

  return (
    <div className="header-controls-bar" ref={rootRef}>
      <div className="header-chip-anchor">
        <HeaderAccount
          profile={chat?.profile || '…'}
          model={chat?.model || ''}
          disabled={!ready}
          expanded={openMenu === 'account'}
          onSettings={() => toggleMenu('account')}
        />
        {openMenu === 'account' && (
          <div className="header-popover align-left" role="menu" aria-label={t('headerCtrl.accountMenuAria')}>
            <div className="header-popover-list">
              {allowedProfiles.map((p: any) => {
                const active = p.id === chat?.profile;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={'header-popover-item' + (active ? ' active' : '')}
                    disabled={busy}
                    onClick={() => void switchAccount(p.id)}
                  >
                    <span className="header-popover-item-main">
                      <span className="header-popover-item-title">
                        {p.label || p.id}
                      </span>
                      {p.label && p.label !== p.id && (
                        <span className="header-popover-item-id">{p.id}</span>
                      )}
                    </span>
                    <span style={{display: 'inline-flex', alignItems: 'center', gap: 6}}>
                      <CapacityBadge compact profile={p.id} model={chat?.model} />
                      {active && <span className="header-popover-check">✓</span>}
                    </span>
                  </button>
                );
              })}
            </div>
            {localError && <div className="header-popover-error">{localError}</div>}
            <div className="header-popover-footer">
              <button
                type="button"
                className="header-popover-link"
                onClick={() => {
                  setOpenMenu(null);
                  onSettings('model');
                }}
              >
                {t('headerCtrl.allSettingsLink')}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="chat-model-controls" aria-label={t('headerCtrl.modelControlsAria')}>
        {/* Model Chip */}
        <div className="header-chip-anchor">
          <button
            type="button"
            className="header-model header-chip-btn"
            disabled={!ready}
            aria-label={t('effSet.fieldModel')}
            aria-expanded={openMenu === 'model'}
            title={
              !ready
                ? t('headerCtrl.waitChatLoad')
                : (settings?.current?.model?.title || `${t('effSet.fieldModel')}: ${selectedModelId}`) +
                  (newerInFamily ? `\n${t('headerCtrl.newerAvailable', {name: newerInFamily.displayName})}` : '')
            }
            onClick={(e) => toggleMenu('model', e.currentTarget)}
          >
            {newerInFamily && <span className="header-upgrade-dot" aria-hidden="true" />}
            <span className="header-control-value">{modelChipText}</span>
            <span className="header-chip-caret" aria-hidden="true">▾</span>
          </button>

          {openMenu === 'model' && (
            <div className="header-popover" role="menu" aria-label={t('effSet.fieldModel')}>
              <div className="header-popover-head">
                <input
                  type="search"
                  placeholder={t('headerCtrl.filterModelsPlaceholder')}
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  autoFocus
                />
                <button
                  type="button"
                  className="header-popover-refresh"
                  title={t('headerCtrl.refreshModels')}
                  aria-label={t('headerCtrl.refreshModels')}
                  disabled={loadingCatalog || busy}
                  onClick={() => void fetchCatalog(true)}
                >
                  ↻
                </button>
              </div>
              {catalogError && (
                <div className="header-popover-error-row" role="alert">
                  <span>{catalogError}</span>
                  <button
                    type="button"
                    disabled={loadingCatalog || busy}
                    onClick={() => void fetchCatalog(true)}
                  >
                    {t('headerCtrl.refreshList')}
                  </button>
                </div>
              )}
              {pendingSwitch && (
                <div className="header-popover-confirm" role="alertdialog" aria-label={t('headerCtrl.confirmChangeAria')}>
                  <div className="header-popover-confirm-title">
                    {t('headerCtrl.confirmChangeLead', {name: pendingSwitch.displayName})}
                  </div>
                  <ul className="header-popover-confirm-list">
                    {pendingSwitch.changes.map((ch) => (
                      <li key={ch.field}>
                        {ch.field === 'speed' ? t('effSet.fieldSpeed') : t('effSet.fieldEffort')}: <strong>{ch.from} → {ch.to}</strong>
                      </li>
                    ))}
                  </ul>
                  <div className="header-popover-confirm-actions">
                    <button
                      type="button"
                      className="header-popover-confirm-apply"
                      disabled={busy}
                      onClick={() => void submitNextModel(pendingSwitch.modelId)}
                    >
                      {t('common.apply')}
                    </button>
                    <button
                      type="button"
                      className="header-popover-confirm-cancel"
                      disabled={busy}
                      onClick={() => setPendingSwitch(null)}
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                </div>
              )}
              {newerInFamily && !filterText && !pendingSwitch && (
                <div className="header-popover-upgrade">
                  <span>{t('headerCtrl.newerBannerPrefix')} <strong>{newerInFamily.displayName}</strong></span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => requestModelSwitch(newerInFamily.id)}
                  >
                    {t('headerCtrl.selectAction')}
                  </button>
                </div>
              )}
              {loadingCatalog && !liveModels.length && (
                <div className="header-popover-status">{t('headerCtrl.loadingCatalog')}</div>
              )}
              <div className="header-popover-list">
                {filteredModels.map((m: any) => {
                  const isSelected = m.id === selectedModelId;
                  const subtitle = modelOptionSubtitle(m);
                  const tooltip = [
                    m.id,
                    m.resolvedModel && m.resolvedModel !== m.id ? `→ ${m.resolvedModel}` : '',
                    m.description || '',
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className={'header-popover-item' + (isSelected ? ' active' : '')}
                      disabled={busy}
                      title={tooltip}
                      onClick={() => requestModelSwitch(m.id)}
                    >
                      <span className="header-popover-item-main">
                        <span className="header-popover-item-title">
                          {m.displayName || m.id}
                        </span>
                        {subtitle ? (
                          <span className="header-popover-item-id">
                            {subtitle}
                          </span>
                        ) : null}
                      </span>
                      {isSelected && <span className="header-popover-check">✓</span>}
                    </button>
                  );
                })}
              </div>
              {localError && <div className="header-popover-error">{localError}</div>}
              <div className="header-popover-footer">
                <form
                  className="header-custom-model-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (customModel.trim()) requestModelSwitch(customModel);
                  }}
                >
                  <input
                    placeholder="Custom model ID…"
                    value={customModel}
                    disabled={busy}
                    onChange={(e) => setCustomModel(e.target.value)}
                  />
                  <button type="submit" disabled={busy || !customModel.trim()}>
                    OK
                  </button>
                </form>
                {chat?.status === 'running' && (
                  <div className="header-popover-status">{t('headerCtrl.nextTurnNoPause')}</div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Effort Chip */}
        {effortSupported && (
          <div className="header-chip-anchor">
            <button
              type="button"
              className="header-effort header-chip-btn"
              disabled={!ready}
              aria-label={t('effSet.fieldEffort')}
              aria-expanded={openMenu === 'effort'}
              title={!ready ? t('headerCtrl.waitChatLoad') : settings?.current?.effort?.title || `${t('effSet.fieldEffort')}: ${chat?.effort || 'medium'}`}
              onClick={(e) => toggleMenu('effort', e.currentTarget)}
            >
              <span className="header-control-value">{effortChipText}</span>
              <span className="header-chip-caret" aria-hidden="true">▾</span>
            </button>

            {openMenu === 'effort' && (
              <div className="header-popover" role="menu" aria-label={t('effSet.fieldEffort')} style={{minWidth: 168}}>
                <div className="header-popover-list">
                  {effortOptions.map((eff) => {
                    const isSelected = eff === (chat?.effort || '');
                    return (
                      <button
                        key={eff}
                        type="button"
                        className={'header-popover-item' + (isSelected ? ' active' : '')}
                        disabled={busy}
                        onClick={() => void applyNextEffort(eff)}
                      >
                        <span className="header-popover-item-title">{eff}</span>
                        {isSelected && <span className="header-popover-check">✓</span>}
                      </button>
                    );
                  })}
                </div>
                {localError && <div className="header-popover-error">{localError}</div>}
              </div>
            )}
          </div>
        )}

        {/* Speed Chip */}
        {speedSupported && (
          <div className="header-chip-anchor">
            <button
              type="button"
              className="header-speed header-chip-btn"
              disabled={!ready}
              aria-label={t('effSet.fieldSpeed')}
              aria-expanded={openMenu === 'speed'}
              title={!ready ? t('headerCtrl.waitChatLoad') : settings?.current?.serviceTier?.title || t('effSet.fieldSpeed')}
              onClick={(e) => toggleMenu('speed', e.currentTarget)}
            >
              <span className="header-control-value">{speedChipText}</span>
              <span className="header-chip-caret" aria-hidden="true">▾</span>
            </button>

            {openMenu === 'speed' && (
              <div className="header-popover" role="menu" aria-label={t('effSet.fieldSpeed')} style={{minWidth: 196}}>
                <div className="header-popover-list">
                  {speedOptions.map((opt: any) => {
                    const curPref = chat?.codexSpeed ?? 'inherit';
                    const isSelected = opt.id === curPref;
                    const desc = opt.descKey ? t(opt.descKey) : opt.description;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        className={'header-popover-item' + (isSelected ? ' active' : '')}
                        disabled={busy}
                        title={desc || opt.displayName}
                        onClick={() => void applyNextSpeed(opt.id)}
                      >
                        <span className="header-popover-item-main">
                          <span className="header-popover-item-title">{opt.displayName}</span>
                          {desc && (
                            <span className="header-popover-item-id">{desc}</span>
                          )}
                        </span>
                        {isSelected && <span className="header-popover-check">✓</span>}
                      </button>
                    );
                  })}
                </div>
                {localError && <div className="header-popover-error">{localError}</div>}
              </div>
            )}
          </div>
        )}
        {/* Gemini Long-Session Context Hint (soft, non-blocking) */}
        <GeminiContextHintChip
          chat={chat}
          ready={ready}
          contextUsage={contextUsage}
          open={openMenu === 'context'}
          onToggle={(nextOpen, triggerEl) => {
            if (nextOpen) toggleMenu('context', triggerEl);
            else {
              setOpenMenu(null);
              restoreMenuFocus(true);
            }
          }}
        />
      </div>
    </div>
  );
}
