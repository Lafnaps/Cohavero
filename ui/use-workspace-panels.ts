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

  // Right panel (Tasks / Results / Progress)
  const [rightPanel, setRightPanelState] = useState<RightPanel>(() => readRightPanel(selected));
  const filesOpen = rightPanel === 'results';
  const progressOpen = rightPanel === 'progress';
  const progressPanel = useRef<HTMLElement>(null);
  const [resultTab, setResultTab] = useState(() => readLocal('aw-pane-' + selected, {}).tab || 'task');
  const [resultRequest, setResultRequest] = useState(0);

  const setRightPanel = useCallback(
    (panel: RightPanel, tab?: string) => {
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
              ...(tab === undefined ? {} : {tab}),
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

  const openResults = useCallback(
    (tab = 'task') => {
      const normalized = tab === 'files' ? 'files' : 'task';
      setResultTab(normalized);
      setResultRequest((n) => n + 1);
      setRightPanel('results', normalized);
      document
        .querySelectorAll<HTMLDetailsElement>('.composer-options[open], .chat-actions-menu[open]')
        .forEach((menu) => {
          menu.open = false;
        });
    },
    [setRightPanel],
  );

  const syncRightPanelForChat = useCallback((chatId: string) => {
    const pane = readLocal('aw-pane-' + chatId, {});
    setRightPanelState(readRightPanel(chatId));
    setResultTab(pane.tab || 'task');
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

  // Mobile progress panel focus trap & Escape handler
  useEffect(() => {
    if (!progressOpen) return;
    const previous = document.activeElement as HTMLElement;
    const movesFocus = window.matchMedia('(max-width:1100px)').matches;
    if (movesFocus) {
      progressPanel.current?.querySelector<HTMLButtonElement>('button')?.focus({preventScroll: true});
    }
    const key = (e: KeyboardEvent) => {
      if (!window.matchMedia('(max-width:1100px)').matches) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setRightPanel(null);
      }
      if (e.key === 'Tab') {
        const nodes = [
          ...(progressPanel.current?.querySelectorAll<HTMLElement>(
            "button:not([disabled]),select,[tabindex='0']",
          ) || []),
        ].filter((n) => n.getClientRects().length);
        const first = nodes[0];
        const last = nodes.at(-1);
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('keydown', key);
      if (movesFocus && previous?.isConnected) previous.focus({preventScroll: true});
    };
  }, [progressOpen, selected, hasDetail, setRightPanel]);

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
      } else if (filesOpen || progressOpen) {
        setRightPanel(null);
        document.querySelector<HTMLElement>(filesOpen ? '.results-toggle' : '.progress-toggle')?.focus();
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
  }, [filesOpen, progressOpen, sidebar, setRightPanel]);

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
    progressOpen,
    progressPanel,
    resultTab,
    setResultTab,
    resultRequest,
    openResults,
    syncRightPanelForChat,
    dismissedStatusBanners,
    toggleStatusBanner,
    dismissStatusBanner,
  };
}
