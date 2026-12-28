import {useCallback, useEffect, useRef, useState, type MutableRefObject} from 'react';
import {browserStorage} from './local-store';
import {readLocal, readRightPanel, type RightPanel} from './chat-reading-helpers';
import {usePreference} from './workbench';
import {
  dismissStatusBannerMap,
  loadDismissedStatusBanners,
  saveDismissedStatusBanners,
  toggleStatusBannerMap,
  type DismissedStatusBannerMap,
} from './status-banner';

export type LaneHarnessTarget = {
  entityId: string;
  projectId: string;
  title: string;
  conversationId?: string;
  defaultEngine?: 'codex' | 'claude' | 'gemini';
};

export interface UseWorkspacePanelsOptions {
  selected: string;
  selectedRef: MutableRefObject<string>;
  hasDetail: boolean;
}

/**
 * Consolidates workspace layout, sidebar, right panel (Tasks/Progress), split-pane selection,
 * modals/overlays, status-banner dismissals, and global Escape/Ctrl+K keyboard navigation
 * previously scattered across `ui/main.tsx`.
 */
export function useWorkspacePanels(opts: UseWorkspacePanelsOptions) {
  const {selected, selectedRef, hasDetail} = opts;

  // Modals & overlays
  const [foldersModalOpen, setFoldersModalOpen] = useState(false);
  const foldersModalOpener = useRef<HTMLElement | null>(null);
  const openFoldersModal = useCallback((opener?: HTMLElement | null) => {
    foldersModalOpener.current =
      opener || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setFoldersModalOpen(true);
  }, []);
  const closeFoldersModal = useCallback(() => setFoldersModalOpen(false), []);

  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closeToolsModal = useCallback(() => setToolsOpen(false), []);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveSearchOverride, setArchiveSearchOverride] = useState<{query: string; open: boolean} | null>(null);
  const [globalHarnessOpen, setGlobalHarnessOpen] = useState(false);
  const [laneHarnessTarget, setLaneHarnessTarget] = useState<LaneHarnessTarget | null>(null);

  const [settings, setSettings] = useState(false);
  const [settingsSection, setSettingsSection] = useState('model');
  const openChatSettings = useCallback((section = 'model') => {
    document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');
    setSettingsSection(section);
    setSettings(true);
  }, []);

  const [quickSwitch, setQuickSwitch] = useState(false);
  const [historySearch, setHistorySearch] = useState(false);
  const historySearchTrigger = useRef<HTMLElement | null>(null);
  const [eventLogOpen, setEventLogOpen] = useState(false);
  const [limitsDialogOpen, setLimitsDialogOpen] = useState(false);
  const [chatMenuOpen, setChatMenuOpen] = useState(false);
  const [chatExtraOpen, setChatExtraOpen] = useState(false);

  // Sidebar & layout preferences
  const [sidebar, setSidebar] = useState(false);
  const [collapsed, setCollapsed] = usePreference('aw-sidebar-collapsed', false);
  const [savedWidth, setSavedWidth] = usePreference('aw-sidebar-width', 250);
  const sidebarWidth = Number.isFinite(savedWidth) ? Math.max(210, Math.min(380, savedWidth)) : 250;
  const [wide, setWide] = usePreference('aw-wide-chat', true);
  const [chatMode, setChatMode] = usePreference('aw-chat-mode', 'normal');
  const [collapseProgress, setCollapseProgress] = usePreference('aw-collapse-progress', true);

  // Split pane state
  const [splitChatId, setSplitChatId] = usePreference('aw-split-chat', '');
  const [splitMobilePane, setSplitMobilePane] = useState<'primary' | 'secondary'>('primary');

  // Right panel (Tasks drawer)
  const [rightPanel, setRightPanelState] = useState<RightPanel>(() => readRightPanel(selected));
  const filesOpen = rightPanel === 'results';

  const setRightPanel = useCallback(
    (panel: RightPanel) => {
      const id = selectedRef.current;
      if (id) {
        const saved = readLocal('aw-pane-' + id, {});
        try {
          browserStorage.setItem(
            'aw-pane-' + id,
            JSON.stringify({
              ...saved,
              panel,
              open: panel === 'results',
            }),
          );
        } catch {
          /* The panel still works when browser storage is unavailable. */
        }
      }
      setRightPanelState(panel);
    },
    [selectedRef],
  );

  const openResults = useCallback(() => {
    setRightPanel('results');
    document
      .querySelectorAll<HTMLDetailsElement>('.composer-options[open], .chat-actions-menu[open]')
      .forEach((menu) => {
        menu.open = false;
      });
  }, [setRightPanel]);

  const syncRightPanelForChat = useCallback((chatId: string) => {
    setRightPanelState(readRightPanel(chatId));
    setEventLogOpen(false);
    setLimitsDialogOpen(false);
  }, []);

  // Dismissed status banners
  const [dismissedStatusBanners, setDismissedStatusBanners] = useState<DismissedStatusBannerMap>(() =>
    loadDismissedStatusBanners(),
  );
  const toggleStatusBanner = useCallback((chatId: string, bannerKey: string, defaultExpanded = false) => {
    setDismissedStatusBanners((prev) => {
      const next = toggleStatusBannerMap(prev, chatId, bannerKey, defaultExpanded);
      saveDismissedStatusBanners(next);
      return next;
    });
  }, []);
  const dismissStatusBanner = useCallback((chatId: string, bannerKey: string) => {
    setDismissedStatusBanners((prev) => {
      const next = dismissStatusBannerMap(prev, chatId, bannerKey);
      if (next !== prev) saveDismissedStatusBanners(next);
      return next;
    });
  }, []);

  // Close chat-scoped modals when switching chats
  useEffect(() => {
    setEventLogOpen(false);
    setLimitsDialogOpen(false);
  }, [selected]);

  // Global Ctrl/Cmd+K quick switcher
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setQuickSwitch((v) => !v);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  // Global Escape / outside-pointer dismissal for open menus, right panel, and mobile sidebar
  useEffect(() => {
    const menuSelector =
      '.workspace-tools[open], .chat-actions-menu[open], .composer-options[open], .delivery-picker[open], .status-legend[open]';
    const modalOpen = () => !!document.querySelector('dialog[open], .modal-backdrop, .inspector-backdrop, .work-overlay');
    const close = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || modalOpen()) return;
      const menus = [...document.querySelectorAll<HTMLDetailsElement>(menuSelector)];
      const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLDetailsElement>(menuSelector);
      const menu = focused || menus.at(-1);
      if (menu) {
        e.preventDefault();
        menu.open = false;
        menu.querySelector<HTMLElement>(':scope > summary')?.focus();
      } else if (filesOpen) {
        setRightPanel(null);
        document.querySelector<HTMLElement>('.results-toggle')?.focus();
      } else if (sidebar) {
        setSidebar(false);
        document.querySelector<HTMLElement>('.mobile-menu')?.focus();
      }
    };
    const outside = (e: PointerEvent) => {
      if (modalOpen()) return;
      document.querySelectorAll<HTMLDetailsElement>(menuSelector).forEach((d) => {
        if (!d.contains(e.target as Node)) d.open = false;
      });
    };
    document.addEventListener('keydown', close);
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('keydown', close);
      document.removeEventListener('pointerdown', outside);
    };
  }, [filesOpen, sidebar, setRightPanel]);

  return {
    foldersModalOpen,
    foldersModalOpener,
    openFoldersModal,
    closeFoldersModal,
    connectionsOpen,
    setConnectionsOpen,
    toolsOpen,
    setToolsOpen,
    toolsTriggerRef,
    closeToolsModal,
    archiveOpen,
    setArchiveOpen,
    archiveSearchOverride,
    setArchiveSearchOverride,
    globalHarnessOpen,
    setGlobalHarnessOpen,
    laneHarnessTarget,
    setLaneHarnessTarget,
    settings,
    setSettings,
    settingsSection,
    setSettingsSection,
    openChatSettings,
    quickSwitch,
    setQuickSwitch,
    historySearch,
    setHistorySearch,
    historySearchTrigger,
    eventLogOpen,
    setEventLogOpen,
    limitsDialogOpen,
    setLimitsDialogOpen,
    chatMenuOpen,
    setChatMenuOpen,
    chatExtraOpen,
    setChatExtraOpen,
    sidebar,
    setSidebar,
    collapsed,
    setCollapsed,
    sidebarWidth,
    setSavedWidth,
    wide,
    setWide,
    chatMode,
    setChatMode,
    collapseProgress,
    setCollapseProgress,
    splitChatId,
    setSplitChatId,
    splitMobilePane,
    setSplitMobilePane,
    rightPanel,
    setRightPanel,
    setRightPanelState,
    filesOpen,
    openResults,
    syncRightPanelForChat,
    dismissedStatusBanners,
    toggleStatusBanner,
    dismissStatusBanner,
  };
}
