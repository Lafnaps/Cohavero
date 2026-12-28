import {ChatHeaderControls, clearHeaderCatalogCache, GeminiContextHintChip, resolveHeaderGeminiContext} from './chat-header-controls';
import {GeminiEphemeralProgress} from './gemini-live-status';
import {ToolsModal} from './tools-modal';
import {ChatErrorBoundary} from './chat-error-boundary';
import {BlockedChildDecisionsBar} from './blocked-child-decisions-bar';
import {ChatComposer} from './chat-composer';
import {ChatMessageItem, DeferredTurnDivider} from './chat-message-item';
import {useChatComposer} from './use-chat-composer';
import {useBoundConversationSession} from './use-bound-conversation-session';
import {useWorkspacePanels} from './use-workspace-panels';
import {Question} from './chat-question';
import {buildChatTimeline, deferredTurnAnchors, mergeCappedTasksRefresh, mergeOlderTaskPageWithBridge, newId, pickDefaultSplitChat, readLocal, reconcileTaskOlderOnLiveUpdate, recordLiveTailIntoPendingBridge, saveReadingPosition, type PendingOlderTaskBridge, type TaskOlderState} from './chat-reading-helpers';
import {validGeminiVariant,type GeminiCliCatalog,type GeminiVariantSelection} from './gemini-cli-catalog';
import {engineLabel,selectableProfile,boundGeminiSettings} from './gemini-state';
import { participant } from "./participants";
import { FilePreviewProvider, FilePreviewPage } from './file-preview';
import {lockPreviewFrames} from './file-preview-data';
import {completedProgressGroups,completedStage} from "./completed-progress";
import {isLiveProgressStatus, mergeProgress} from './progress-state';
import { ResultSeen } from "./result-seen";
import { useChatReadReceipts } from './chat-read-receipt';
import {taskResultCompanions} from './task-result-receipts';
import {useTaskResultInputs} from './task-result-inputs';
import {groupUnread, matchesUnreadFilter} from './unread-groups';
import {ActiveRequestBar} from './active-request-bar';
import {useProgressFeed} from './use-progress-feed';
import {ExecutionClock} from './execution-clock';
import {acceptWorkspaceDetail, withLivePending} from './attention-state';
import {mergeChatDelta} from './chat-delta';
import {tailWindow,savedMessageWindow,messageWindowKey,messageWindowRoute,adjacentMessageWindow,captureReadingAnchor,restoreReadingAnchor,type ChatWindow,type ReadingAnchor} from './message-window';
import {effectiveSettings} from './effective-settings';
import { ImagePreviewProvider } from "./image-preview";
import { ProgressTime } from "./chat-progress";
import {
  useChatContext,
  QuickSwitch,
  SaveRequest,
} from "./usability";
import { RightPanelResize, SelectionQuote, Diagnostics } from "./compact";
import { ChatHistory } from "./chat-history";

import { CompletionAlerts } from './completion-alerts';
import {ConnectionGate,ConnectionErrorText} from './connection-gate';
import {connection, workspaceJson, workspaceEvents,connectionErrorText} from './connection';
import { entityLaunchChoice, entityWebLaunchBlocked } from "./entity-launch";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {browserStorage} from './local-store';
import {I18nProvider, LanguageSwitcher, LocaleLoadBanner, bootstrapLocale, captureServerError, confirmAndReloadUi, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';
import { useInsights } from "./unread-insights";
import { ChatMode, readUserTasks } from "./result-summary";
import {SearchMessageSource} from "./search-source";
import { createRoot } from "react-dom/client";
import { ChatMarkdown, DocumentPreviewProvider, DocumentScope } from "./chat-markdown";
import './chat-markdown.css';
import './document-preview.css';

import {ProjectTree} from "./project-tree";
import {nextCatalogOrderSeq} from "./project-disclosure";
import { HarnessProjectButton } from './harness-project-button';
import { WorkspaceRefreshQueue, type RefreshWork } from "./refresh";
import {TaskRefresh, taskRefreshKey} from "./task-refresh";
import {publishInsightsChange, publishResourceChange, publishResourceStream} from './resource-refresh';
import {prefetchProgress, type ProgressPrefetch} from './navigation-progress';
import { messagePresentation } from "./message-author";
import { resolveLanePresentation, resolvePeerDisplayName, sameLaneUI } from "./lane-presentation";
import { needsAttention } from "./session-helpers";
import "./base.css";
import { SidebarControls } from "./sidebar-controls";
import { ProjectAppearanceButton } from "./project-appearance";
import {
  SidebarResize,
  entityView,
  entityVisitTarget,
  usePreference,
  useWorkSummary,
} from "./workbench";
import { CapacityProvider, CapacityButton, CapacityBadge } from "./capacity";
import { WorkButton, ResumeBlockerFeedback } from "./work-controls";
import { EngineButton } from "./engine-button";
import { StorageUsageButton } from "./storage-usage-button";
import { WorkerPoolSettingsButton } from "./worker-pool-settings-button";
import { PitfallsInboxButton } from "./pitfalls-inbox-button";
import { EntityDispatcher } from "./dispatcher";
import { HelpButton, HelpProvider } from './help';
import { useVisibleViewport } from './viewport';
import { collectSidebarArchive } from './sidebar-archive';
import {ActivityProvider,ActivityIndicator} from './activity-indicator';
import {laneActivity,currentChatSnapshots,resumeAction,resumeResponseFeedback,resumeFailureFeedback,currentResumeFeedback,resumeFeedbackSupersededByReady,navigateContinuationAction,type ResumeFeedback} from './activity-state';
import {workInspectionEligibility,type WorkInspectionEligibility} from './connection';
import {sendManualStep} from './manual-continuation';
import {currentSessionForChat,latestCurrentObservation,checkedCurrentSession} from './current-session-state';
import {conversationControlState} from './lane-status-view';
import {EngineSwitchDivider, SessionRotationDivider} from './engine-switch-divider';
import {ActiveAuditHeaderChip, AuditCard} from './audit-card';
import {canHighlightBackground, workerAccent} from './worker-activity';
import {ActiveWorkersHeaderChip, WorkerBatchCard, WorkerChip, WorkerMonitorButton, jumpToWorkerBatch} from './worker-pool-card';
import type {SwitchEngineResult} from '../src/switch-engine';
import type {RotateSessionResult} from '../src/session-rotate';
import {SessionStatus} from './session-status';
import {describeStatusBanner, isStatusBannerVisible} from './status-banner';
import {composerPrimary,requiresOwnerDecision,isPersonalConversation} from './interface-state';
import {PendingInputsSection} from './pending-input';

import './theme.css';
import {type CodexSpeed} from '../src/codex-speed';
import {nativePageBinding,sameNativePageBinding,nativeReaderKey,prefetchNativePage,selectedNativeTail,type NativePrefetch} from './native-reader';
import {observeFollowBottom} from './scroll-follow';
import {ScrollToBottomButton, scrollElementToBottom} from './scroll-to-bottom';
import {lazyPanel} from "./lazy-panel";
const ActiveWorkersModal=lazyPanel(()=>import("./active-workers-monitor").then(m=>({default:m.ActiveWorkersModal})));
const ProjectFoldersModal=lazyPanel(()=>import("./project-folders-modal").then(m=>({default:m.ProjectFoldersModal})));
const SplitPane=lazyPanel(()=>import("./split-pane").then(m=>({default:m.SplitPane})));
const Settings=lazyPanel(()=>import("./settings").then(m=>({default:m.Settings})));
const TasksDrawer=lazyPanel(()=>import("./tasks-drawer").then(m=>({default:m.TasksDrawer})));
const ProjectOverview=lazyPanel(()=>import("./projects").then(m=>({default:m.ProjectOverview})));
const HarnessScopeDialog=lazyPanel(()=>import("./harness-v2").then(m=>({default:m.HarnessScopeDialog})));
const ModelConnections=lazyPanel(()=>import("./projects").then(m=>({default:m.ModelConnections})));
const HistorySearch=lazyPanel(()=>import("./search").then(m=>({default:m.HistorySearch})));
const SearchContext=lazyPanel(()=>import("./search").then(m=>({default:m.SearchContext})));
const ConversationHistoryView=lazyPanel(()=>import("./conversation-history-view").then(m=>({default:m.ConversationHistoryView})));
const NewChatModal=lazyPanel(()=>import("./new-chat-modal").then(m=>({default:m.NewChatModal})));
const SwitchEngineDialog=lazyPanel(()=>import("./switch-engine-dialog").then(m=>({default:m.SwitchEngineDialog})));
const RotateSessionDialog=lazyPanel(()=>import("./rotate-session-dialog").then(m=>({default:m.RotateSessionDialog})));
const AuditLaunchDialog=lazyPanel(()=>import("./audit-launch-dialog").then(m=>({default:m.AuditLaunchDialog})));
const ChatEventLogDialog=lazyPanel(()=>import("./chat-event-log-dialog").then(m=>({default:m.ChatEventLogDialog})));
const TaskLimitsDialog=lazyPanel(()=>import("./task-limits-dialog").then(m=>({default:m.TaskLimitsDialog})));
const SessionOverview=lazyPanel(()=>import("./sessions").then(m=>({default:m.SessionOverview})));
const WorkInspection=lazyPanel(()=>import("./work").then(m=>({default:m.WorkInspection})));
const HistoryArchives=lazyPanel(()=>import("./history-archives").then(m=>({default:m.HistoryArchives})));
type Chat = {
  runWait?: {since:string;checkError?:string} | null;
  id: string;
  createdAt: string;
  updatedAt?: string;
  title: string;
  project: string;
  entity: string;
  entityId?: string;
  engine: string;
  profile: string;
  model: string;
  effort?: string;
  codexSpeed?: CodexSpeed;
  status: string;
  error?: string;
  nativeId?: string;
  autoContinue: boolean;
  pool: string[];
  task?: string;
  activeTaskId?: string;
  retryAt?: string;
  pinned?: boolean;
  executionHostId?: string;
  currentSession?: unknown;
  activeAudit?: import('../src/sidecar-audit-schema').ActiveSidecarAuditSummary | null;
  activeWorkers?: import('../src/worker-pool-schema').ActiveWorkerPoolSummary | null;
};
async function api(url: string, init?: RequestInit) {
  return workspaceJson("/api" + url, {...init,signal:init?.signal || AbortSignal.timeout(15000)});
}
const post = (url: string, value: unknown = {}) =>
  api(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
    ...(url.startsWith("/storage/quarantine/") ? { signal: AbortSignal.timeout(45000) } : {}),
  });
function App() {
  useVisibleViewport();
  const { t, fmt, locale } = useI18n();
  const storageUnavailable = useSyncExternalStore(browserStorage.subscribe, browserStorage.warning);
  const networkState = useSyncExternalStore(connection.subscribe, connection.snapshot);
  const [limits,setLimits]=useState<any>(null);
  useEffect(()=>{const c=new AbortController();void api('/limits',{signal:c.signal}).then(setLimits).catch(()=>{});return()=>c.abort();},[]);
  const [catalog, setCatalog] = useState<any>({ profiles: [], entities: [], projects: [], projectFolders: [], directory: [] });
  const [catalogVersion, setCatalogVersion] = useState(0);
  const latestCatalogSeqRef = useRef(0);
  const [catalogReady,setCatalogReady]=useState(false);
  const refreshCatalog = useCallback(() => {
    refreshQueue.current?.request({ catalog: true }, true);
  }, []);
  const [focusProject, setFocusProject] = useState(
    () => readLocal("aw-focus", {}).project || "",
  );
  const [focusEntity, setFocusEntity] = useState(
    () => readLocal("aw-focus", {}).entity || "",
  );
  const baseSummary = useWorkSummary(api);
  const [chatRows, setChats] = useState<Chat[]>([]);
  const [chatListReady, setChatListReady] = useState(false);
  const unlistedChats = useRef(new Map<string, Chat>());
  const pendingVisit = useRef<{project: string; entity: string} | null>(null);
  const [selected, setSelected] = useState(
    browserStorage.getItem("aw-selected") || "",
  );
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [contentReady, setContentReady] = useState('');
  useLayoutEffect(() => {
    setContentReady('');
  }, [selected]);
  const [detail, setDetail] = useState<any>(null);
  const detailRef=useRef<any>(null);
  detailRef.current=detail;
  const executionClock = useMemo(() => new ExecutionClock(detail?.clockSample), [detail?.clockSample]);
  // Preserve derived identities through composer-only renders.
  const chats:Chat[]=useMemo(() => withLivePending(currentChatSnapshots(chatRows,detail?.conversation),detail), [chatRows,detail]);
  const chatsRef=useRef<Chat[]>(chats);
  chatsRef.current=chats;
  const {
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
    filesOpen,
    openResults,
    syncRightPanelForChat,
    dismissedStatusBanners,
    toggleStatusBanner,
    dismissStatusBanner,
  } = useWorkspacePanels({selected, selectedRef, hasDetail: !!detail});
  const [errorState, setErrorState] = useState<StoredUiError | string | null>(null);
  const setError = useCallback((v: StoredUiError | string | null) => setErrorState(v || null), []);
  const error = useMemo(() => renderStoredUiError(errorState, locale, t), [errorState, locale, t]);
  const resumeInFlight = useRef(new Set<string>());
  const [resumingChats,setResumingChats] = useState<string[]>([]);
  const [resumeFeedback,setResumeFeedback] = useState<Record<string,ResumeFeedback>>({});
  const [workInspection,setWorkInspection] = useState<{conversationId:string;nativeSessionId:string;blocker?:WorkInspectionEligibility}|null>(null);
  const [online, setOnline] = useState(false);
  const [connectionErrorState, setConnectionErrorState] = useState<StoredUiError | string | null>(null);
  const setConnectionError = useCallback((v: StoredUiError | string | null) => setConnectionErrorState(v || null), []);
  const connectionError = useMemo(() => renderStoredUiError(connectionErrorState, locale, t), [connectionErrorState, locale, t]);
  const [detailErrorState, setDetailErrorState] = useState<StoredUiError | string | null>(null);
  const setDetailError = useCallback((v: StoredUiError | string | null) => setDetailErrorState(v || null), []);
  const detailError = useMemo(() => renderStoredUiError(detailErrorState, locale, t), [detailErrorState, locale, t]);
  const [progressPrefetch, setProgressPrefetch] = useState<ProgressPrefetch | null>(null);
  const [nativePrefetch, setNativePrefetch] = useState<NativePrefetch | null>(null);
  const nativePrefetchRef=useRef<NativePrefetch|null>(null);
  const [creating, setCreating] = useState(false);
  const [launchNotice, setLaunchNotice] = useState("");
  const [launchCheck, setLaunchCheck] = useState<any>(null);
  const [openingChat, setOpeningChat] = useState(false);
  const [switchChat, setSwitchChat] = useState('');
  const [rotateChat, setRotateChat] = useState('');
  const [auditChat, setAuditChat] = useState('');
  const [progressSummary, setProgressSummary] = useState<any>(null);
  const [progressSignal, setProgressSignal] = useState(0);
  const context = useChatContext(selected, api);
  const [progressRows, setProgressRows] = useState<any[]>([]);
  const progressNavigation = useMemo(() => ({
    chat: selected, version: 0, cancelled: false, seeded: false, childPublished: false,
  }), [selected]);
  const receiveProgressRows = useCallback((rows: any[]) => {
    if (progressNavigation.cancelled || selectedRef.current !== progressNavigation.chat) return;
    const initial = !progressNavigation.childPublished;
    progressNavigation.childPublished = true;
    // A newly bound progress feed first publishes its empty initial state.
    // Keep this navigation's confirmed head until the feed publishes real rows.
    if (initial && !rows.length && progressNavigation.seeded &&
        progressNavigation.version === refreshVersion.current) return;
    setProgressRows(rows);
  }, [progressNavigation]);
  const [expandedFoldIds, setExpandedFoldIds] = useState<Set<string>>(() => new Set());
  const toggleFoldGroup = useCallback((headId: string) => {
    setExpandedFoldIds((prev) => {
      const next = new Set(prev);
      if (next.has(headId)) next.delete(headId);
      else next.add(headId);
      return next;
    });
  }, []);
  const pendingEventLogChat = useRef('');
  const [nativeHistoryState,setNativeHistoryState] = useState<any>(null);
  const [taskData, setTaskData] = useState<any>({ chat: '', tasks: [], active: null, ready: false });
  const insightFrom = useMemo(() => {
    if (detail?.conversation?.id !== selected) return undefined;
    let earliest: number | undefined;
    for (const message of detail.messages || [])
      if (Number.isSafeInteger(message.position) && message.position > 0)
        earliest = earliest === undefined ? message.position : Math.min(earliest, message.position);
    return earliest;
  }, [selected, detail?.conversation?.id, detail?.messages]);
  const insights = useInsights(api, {
    chat: selected,
    from: insightFrom,
    enabled: !selected || detail?.conversation?.id === selected || !!detailError,
  });
  const workSummary = useMemo(() => {
    const workSummary = { ...baseSummary };
    for (const item of insights.items)
      if (item.kind==='blocked' && item.project && item.entity) {
        const key = item.project + "/" + item.entity;
        workSummary[key] = {
          ...(workSummary[key] || {}),
          attention: true,
          reason: workSummary[key]?.reason || item.text,
        };
      }
    return workSummary;
  }, [baseSummary, insights.items]);
  const [progressTaskData, setProgressTaskData] = useState<{chat: string; tasks: any[] | null; ownerIds: string[]}>({chat: '', tasks: null, ownerIds: []});
  const [taskSelection, setTaskSelection] = useState("");
  const [taskRevision, setTaskRevision] = useState(0);
  const taskRefresh = useRef<TaskRefresh | null>(null);
  const managerEpochRef = useRef<string>('');
  const refreshTasks = () => {
    setTaskRevision((n) => n + 1);
  };
  const taskPanelOpen = useRef(filesOpen);
  taskPanelOpen.current = filesOpen;
  const taskChangeKey = taskRefreshKey(detail?.conversation?.id === selected ? detail.conversation : null);
  const needsTaskData = Boolean(selected && (filesOpen || taskSelection || limitsDialogOpen));
  // Sync inline progressTasks delivered inside GET /conversations/:id?view=chat
  // so progress folding works immediately without waiting for GET /tasks.
  useEffect(() => {
    if (!selected || detail?.conversation?.id !== selected) return;
    const raw = detail.progressTasks;
    const valid =
      Array.isArray(raw) &&
      raw.every(
        (task: any) =>
          task &&
          typeof task.id === 'string' &&
          !!task.id.trim() &&
          typeof task.status === 'string' &&
          typeof task.createdAt === 'number' &&
          Number.isFinite(task.createdAt) &&
          typeof task.updatedAt === 'number' &&
          Number.isFinite(task.updatedAt),
      ) &&
      new Set(raw.map((task: any) => task.id)).size === raw.length
        ? raw
        : null;
    if (!valid) return;
    const ownerIds = Array.isArray(detail.taskOptions)
      ? detail.taskOptions.map((t: any) => t.id)
      : [];
    setProgressTaskData((old) => {
      const next = {chat: selected, tasks: valid, ownerIds};
      return JSON.stringify(old) === JSON.stringify(next) ? old : next;
    });
  }, [selected, detail?.conversation?.id, detail?.progressTasks, detail?.taskOptions]);
  // A task filter is a temporary reading view, never the default for reopening a chat.
  const INITIAL_COMPLETED_LIMIT = 30;
  const MAX_COMPLETED_LIMIT = 1000;
  const completedLimitRef = useRef(INITIAL_COMPLETED_LIMIT);
  const taskFetchGenRef = useRef(0);
  const taskRefreshAbortRef = useRef<AbortController | null>(null);
  const taskRefreshDeferredRef = useRef(false);
  const taskPageControllerRef = useRef<AbortController | null>(null);
  const taskPageReqIdRef = useRef(0);
  const taskHistoryEpochRef = useRef(0);
  const pendingOlderBridgeRef = useRef<PendingOlderTaskBridge | null>(null);
  const [detailTaskId, setDetailTaskId] = useState("");
  const [loadingMoreCompleted, setLoadingMoreCompleted] = useState(false);
  const loadingMoreCompletedRef = useRef(false);
  const [tailTransitionPending, setTailTransitionPending] = useState(false);
  const [taskOlder, setTaskOlder] = useState<TaskOlderState | null>(null);
  const [pendingJump, setPendingJump] = useState<{chat: string; messageId: string} | null>(null);
  const includeTaskParam = useMemo(
    () => [...new Set([taskSelection, detailTaskId].filter(Boolean))].join(","),
    [taskSelection, detailTaskId],
  );
  useEffect(() => {
    taskFetchGenRef.current++;
    taskPageReqIdRef.current++;
    taskHistoryEpochRef.current++;
    taskRefreshAbortRef.current?.abort();
    taskRefreshAbortRef.current = null;
    taskRefreshDeferredRef.current = false;
    taskPageControllerRef.current?.abort();
    taskPageControllerRef.current = null;
    pendingOlderBridgeRef.current = null;
    setTaskSelection("");
    setDetailTaskId("");
    setTailTransitionPending(false);
    setTaskOlder(null);
    setPendingJump(null);
    setExpandedFoldIds(new Set());
    completedLimitRef.current = INITIAL_COMPLETED_LIMIT;
    loadingMoreCompletedRef.current = false;
    setLoadingMoreCompleted(false);
  }, [selected]);
  useEffect(() => {
    if (selected && pendingEventLogChat.current === selected) {
      pendingEventLogChat.current = '';
      setEventLogOpen(true);
    }
  }, [selected, setEventLogOpen]);
  useEffect(() => {
    const unavailable = (owners?: any[]) => setProgressTaskData(old => {
      if (old.chat !== selected || old.tasks === null) return {chat: selected, tasks: null, ownerIds: []};
      const confirmed = new Map((owners ?? old.tasks.filter(task => old.ownerIds.includes(task.id)))
        .map(task => [task.id, {id: task.id, status: task.status, createdAt: task.createdAt, updatedAt: task.updatedAt, stages: task.stages}]));
      const tasks = old.tasks.map(task => confirmed.get(task.id) ??
        {id: task.id, status: 'unknown', createdAt: task.createdAt, updatedAt: task.updatedAt});
      for (const [id, task] of confirmed) if (!old.tasks.some(previous => previous.id === id)) tasks.push(task);
      const next = {...old, tasks, ownerIds: [...confirmed.keys()]};
      return JSON.stringify(old) === JSON.stringify(next) ? old : next;
    });
    if (!selected) {
      unavailable();
      setTaskData({ chat: '', tasks: [], active: null, ready: false });
      return;
    }
    if (!needsTaskData) {
      setTaskData((old: any) => (old.chat === selected ? old : { chat: selected, tasks: [], active: null, ready: false }));
      return;
    }
    setTaskData((old: any) => (old.chat === selected ? old : { chat: selected, tasks: [], active: null, ready: false }));
    const controller = new AbortController();
    let busy = false;
    const read = async () => {
      if (busy || document.visibilityState !== "visible") return;
      if (loadingMoreCompletedRef.current) {
        taskRefreshDeferredRef.current = true;
        return;
      }
      busy = true;
      const readAbort = new AbortController();
      taskRefreshAbortRef.current?.abort();
      taskRefreshAbortRef.current = readAbort;
      const reqGen = ++taskFetchGenRef.current;
      const signal = AbortSignal.any([controller.signal, readAbort.signal, AbortSignal.timeout(15000)]);
      try {
        signal.throwIfAborted();
        scheduler.coverPending();
        const taskParams = new URLSearchParams();
        const reqLimit = Math.min(MAX_COMPLETED_LIMIT, Math.max(INITIAL_COMPLETED_LIMIT, completedLimitRef.current));
        taskParams.set("completedLimit", String(reqLimit));
        if (includeTaskParam) taskParams.set("include", includeTaskParam);
        const taskQs = taskParams.toString();
        const data = await api(`/conversations/${selected}/tasks${taskQs ? "?" + taskQs : ""}`, {signal});
        if (!Array.isArray(data.tasks)) throw Error(t('main.invalidTaskList'));
        if (controller.signal.aborted || readAbort.signal.aborted || reqGen !== taskFetchGenRef.current || selectedRef.current !== selected) return;
        const tasks = Array.isArray(data.progressTasks) && data.progressTasks.every((task: any) =>
          task && typeof task.id === 'string' && !!task.id.trim() && typeof task.status === 'string' &&
          typeof task.createdAt === 'number' && Number.isFinite(task.createdAt) &&
          typeof task.updatedAt === 'number' && Number.isFinite(task.updatedAt)) &&
          new Set(data.progressTasks.map((task: any) => task.id)).size === data.progressTasks.length ? data.progressTasks : null;
        if (tasks === null) unavailable(data.tasks);
        else setProgressTaskData(old => {
          const next = {chat: selected, tasks, ownerIds: data.tasks.map((task: any) => task.id)};
          return JSON.stringify(old) === JSON.stringify(next) ? old : next;
        });
        setTaskData((old: any) => {
          const projection = readUserTasks(data.userTasks);
          if (completedLimitRef.current > MAX_COMPLETED_LIMIT && old.chat === selected && Array.isArray(old.tasks)) {
            const next = mergeCappedTasksRefresh(selected, old, data, projection);
            return JSON.stringify(old) === JSON.stringify(next) ? old : next;
          }
          const userTasks = projection?.items.every(item => data.tasks.some((task: any) => task.id === item.workId))
            ? projection : null;
          const next = { ...data, userTasks, userTasksFresh: userTasks !== null, chat: selected, ready: true };
          return JSON.stringify(old) === JSON.stringify(next) ? old : next;
        });
      } catch {
        if (!controller.signal.aborted && !readAbort.signal.aborted && reqGen === taskFetchGenRef.current && selectedRef.current === selected) {
          unavailable();
          setTaskData((old: any) => old.chat === selected && old.userTasksFresh
            ? {...old, userTasksFresh: false} : old);
        }
      } finally {
        if (taskRefreshAbortRef.current === readAbort) taskRefreshAbortRef.current = null;
        busy = false;
      }
    };
    const scheduler = new TaskRefresh(read, () => document.visibilityState === "visible",
      () => taskPanelOpen.current ? 30000 : 60000);
    taskRefresh.current = scheduler;
    scheduler.request();
    const catchUp = () => scheduler.request();
    document.addEventListener("visibilitychange", catchUp);
    window.addEventListener("focus", catchUp);
    return () => {
      controller.abort();
      taskRefreshAbortRef.current?.abort();
      taskRefreshAbortRef.current = null;
      scheduler.dispose();
      if (taskRefresh.current === scheduler) taskRefresh.current = null;
      document.removeEventListener("visibilitychange", catchUp);
      window.removeEventListener("focus", catchUp);
    };
  }, [selected, needsTaskData, includeTaskParam]);
  useEffect(() => {
    if (needsTaskData) taskRefresh.current?.request();
  }, [taskRevision, taskChangeKey, needsTaskData]);
  async function loadMoreCompletedTasks() {
    const id = selectedRef.current;
    if (!id || loadingMoreCompletedRef.current || taskData.chat !== id || !taskData.hasMoreCompleted) return;
    taskRefreshAbortRef.current?.abort();
    taskRefreshAbortRef.current = null;
    const controller = new AbortController();
    taskPageControllerRef.current?.abort();
    taskPageControllerRef.current = controller;
    const reqId = ++taskPageReqIdRef.current;
    const reqGen = ++taskFetchGenRef.current;
    loadingMoreCompletedRef.current = true;
    setLoadingMoreCompleted(true);
    const offset = completedLimitRef.current;
    try {
      const params = new URLSearchParams({
        completedLimit: String(INITIAL_COMPLETED_LIMIT),
        completedOffset: String(offset),
      });
      if (includeTaskParam) params.set("include", includeTaskParam);
      const page = await api(`/conversations/${id}/tasks?${params.toString()}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      if (
        controller.signal.aborted ||
        selectedRef.current !== id ||
        reqId !== taskPageReqIdRef.current ||
        reqGen !== taskFetchGenRef.current ||
        !Array.isArray(page.tasks)
      ) return;
      // Advance generation so no overlapping refresh can supersede this merged page.
      taskFetchGenRef.current++;
      completedLimitRef.current = offset + INITIAL_COMPLETED_LIMIT;
      setTaskData((old: any) => {
        if (old.chat !== id) return old;
        const isTerminal = (w: any) => w.status === 'completed' || w.status === 'cancelled';
        const mergedMap = new Map<string, any>();
        for (const row of old.tasks || []) mergedMap.set(row.id, row);
        for (const row of page.tasks) mergedMap.set(row.id, row);
        const mergedTasks = [...mergedMap.values()];
        const pageProjection = readUserTasks(page.userTasks);
        let mergedUserTasks = old.userTasks;
        if (pageProjection) {
          if (old.userTasks?.items) {
            const itemMap = new Map<string, any>();
            for (const item of old.userTasks.items) itemMap.set(item.id, item);
            for (const item of pageProjection.items) itemMap.set(item.id, item);
            const items = [...itemMap.values()];
            mergedUserTasks = items.every(item => mergedMap.has(item.workId))
              ? {...pageProjection, items}
              : old.userTasks;
          } else {
            mergedUserTasks = pageProjection.items.every(item => mergedMap.has(item.workId))
              ? pageProjection : null;
          }
        }
        return {
          ...old,
          ...page,
          tasks: mergedTasks,
          userTasks: mergedUserTasks,
          userTasksFresh: mergedUserTasks !== null,
          returnedCompletedCount: mergedTasks.filter(isTerminal).length,
          chat: id,
          ready: true,
        };
      });
    } catch (e: any) {
      if (!controller.signal.aborted && selectedRef.current === id && reqId === taskPageReqIdRef.current) {
        setError(captureServerError(e, 'proxy'));
      }
    } finally {
      if (taskPageReqIdRef.current === reqId) {
        if (taskPageControllerRef.current === controller) taskPageControllerRef.current = null;
        loadingMoreCompletedRef.current = false;
        if (selectedRef.current === id) {
          setLoadingMoreCompleted(false);
          if (taskRefreshDeferredRef.current) {
            taskRefreshDeferredRef.current = false;
            taskRefresh.current?.request();
          }
        }
      }
    }
  }
  function dismissOverlayDrawerAfterNav(focusFilterNotice: boolean) {
    setSplitMobilePane('primary');
    const isOverlay = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(max-width: 1100px)').matches;
    if (isOverlay && filesOpen) {
      setRightPanel(null);
    }
    if (focusFilterNotice) {
      requestAnimationFrame(() => {
        if (scroller.current) scroller.current.scrollTop = 0;
        const notice = document.querySelector<HTMLElement>('.task-filter-notice');
        if (notice) {
          if (typeof notice.scrollIntoView === 'function') notice.scrollIntoView({block: 'nearest'});
          notice.focus({preventScroll: true});
        } else {
          scroller.current?.focus({preventScroll: true});
        }
      });
    }
  }
  async function filterChatByTask(nextTaskId: string): Promise<boolean> {
    const id = selectedRef.current;
    if (!id) return false;
    rememberReading();
    const nextWindow: ChatWindow = nextTaskId ? {direction: 'task', taskId: nextTaskId} : tailWindow();
    const version = ++refreshVersion.current;
    activeFetch.current?.abort();
    clearTimeout(retryRefresh.current.detail);
    setLoadingHistory(true);
    try {
      const page = await api(messageWindowRoute(id, nextWindow));
      if (selectedRef.current !== id || version !== refreshVersion.current) return false;
      const accepted = acceptWorkspaceDetail(detailRef.current, page, performance.now(), {navigation: true});
      const expectedKey = messageWindowKey(nextWindow);
      if (expectedKey && accepted?.messageWindow !== expectedKey) {
        throw Error(t('main.reconcileChatFailed'));
      }
      refreshVersion.current++;
      taskHistoryEpochRef.current++;
      pendingOlderBridgeRef.current = null;
      activeFetch.current?.abort();
      historyWindow.current = nextWindow;
      scrollFollow.current = !nextTaskId;
      scrollAnchor.current = null;
      readingRestore.current = id + ':' + nextTaskId;
      if (nextTaskId && scroller.current) scroller.current.scrollTop = 0;
      setTailTransitionPending(false);
      setTaskOlder(null);
      setPendingJump(null);
      setTaskSelection(nextTaskId);
      setDetail(accepted);
      setDetailError('');
      dismissOverlayDrawerAfterNav(Boolean(nextTaskId));
      return true;
    } catch (e: any) {
      if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
      return false;
    } finally {
      if (selectedRef.current === id) setLoadingHistory(false);
    }
  }
  function selectTask(value: string) {
    void filterChatByTask(value);
  }
  async function newTask() {
    try {
      await post(`/conversations/${selected}/tasks`, {
        action: "new",
        key: newId(),
        title: "New task",
      });
      refreshTasks();
      openResults();
    } catch (e: any) {
      setError(captureServerError(e, 'command'));
    }
  }
  const [historyContext,setHistoryContext]=useState<any>(null);
  const [savedHistoryView,setSavedHistoryView]=useState<'messages'|'progress'|null>(null);
  const [focusEntry, setFocusEntry] = useState<any>(null);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [batchJump, setBatchJump] = useState<{conversationId:string;batchId:string;cardMessageId?:string|null;requested?:boolean} | null>(null);
  const [sessionOpenRequest,setSessionOpenRequest]=useState(0);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [activity, setActivity] = useState<any[]>([]);
  const [activityOpen, setActivityOpen] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [engine, setEngine] = useState("codex");
  const [profile, setProfile] = useState("");
  const [creationEffort,setCreationEffort]=useState("");
  const [creationSelection,setCreationSelection]=useState<GeminiVariantSelection|null>(null);
  const [creationCatalog,setCreationCatalog]=useState<GeminiCliCatalog|null>(null);
  const [entity, setEntity] = useState("");
  const [model, setModel] = useState("");
  const [title, setTitle] = useState("");
  useEffect(()=>{setCreationSelection(null);setCreationCatalog(null);},[creating,engine,profile,entity]);
  const scroller = useRef<HTMLDivElement>(null);
  const headerTaskOptions = useMemo(() => {
    if (taskData.chat === selected && taskData.ready && Array.isArray(taskData.tasks)) {
      return taskData.tasks;
    }
    if (detail?.conversation?.id === selected && Array.isArray(detail.taskOptions)) {
      return detail.taskOptions;
    }
    return [];
  }, [taskData, selected, detail?.conversation?.id, detail?.taskOptions]);
  const resultTasks = useMemo(() => {
    if (taskData.chat === selected && taskData.ready) return taskData.tasks;
    if (detail?.conversation?.id === selected && Array.isArray(detail.completedTaskEvidence)) {
      return detail.completedTaskEvidence;
    }
    return [];
  }, [taskData, selected, detail?.conversation?.id, detail?.completedTaskEvidence]);
  const resultMessages = detail?.conversation?.id === selected ? detail.messages : [];
  const resultInputStates = useTaskResultInputs({chatId:selected,items:insights.items,
    tasks:resultTasks,messages:resultMessages,api});
  const linkedTaskResults = useMemo(() => taskResultCompanions(insights.items, selected, {
    tasks:resultTasks,messages:resultMessages,identities:context.messages,inputStates:resultInputStates,
  }), [insights.items,selected,resultTasks,resultMessages,context.messages,resultInputStates]);
  const loadedThrough = useMemo(() => {
    if (detail?.conversation?.id !== selected) return '';
    return (detail.messages || []).reduce((latest:string,m:any)=>
      Date.parse(m.createdAt)>Date.parse(latest || '1970-01-01')?m.createdAt:latest,'');
  },[detail,selected]);
  const [readRecoveryEpoch, setReadRecoveryEpoch] = useState(0);
  const prevNetworkPhaseRef = useRef(networkState.phase);
  useEffect(() => {
    const prev = prevNetworkPhaseRef.current;
    prevNetworkPhaseRef.current = networkState.phase;
    if (prev !== 'ready' && prev !== 'idle' && networkState.phase === 'ready') {
      setReadRecoveryEpoch((n) => n + 1);
    }
  }, [networkState.phase]);
  useEffect(() => {
    return connection.onManagerEpochChange((nextEpoch) => {
      managerEpochRef.current = nextEpoch;
      if (detailRef.current) {
        detailRef.current = {...detailRef.current, messageRevision: ''};
      }
      setReadRecoveryEpoch((n) => n + 1);
      refreshQueue.current?.request({list: true, detail: true}, true);
    });
  }, []);
  const readReceipts = useChatReadReceipts({chatId:selected,items:insights.items,loadedThrough,scroller,post,
    recoveryEpoch: readRecoveryEpoch,
    enabled:detail?.conversation?.id===selected && !taskSelection && !detail?.taskFilterId && !tailTransitionPending && !settings && !toolsOpen && !globalHarnessOpen && !laneHarnessTarget && !creating && !monitorOpen && !quickSwitch && !historySearch && !historyContext && !savedHistoryView && !activityOpen && !eventLogOpen && !limitsDialogOpen && networkState.phase==='ready'});
  const refreshVersion = useRef(0);
  const historyWindow = useRef<ChatWindow>(tailWindow());
  const scrollFollow = useRef(true);
  const activityOpenRef = useRef(false);
  const refreshQueue = useRef<WorkspaceRefreshQueue | null>(null);
  const activeFetch = useRef<AbortController | null>(null);
  const generalFetch = useRef<AbortController | null>(null);
  const retryRefresh = useRef<Partial<Record<'detail' | 'general', number>>>({});
  const acceptCurrentObservation=useCallback((value:any)=>setChats(old=>old.map(chat=>{
    if(chat.id!==value?.identity?.conversationId)return chat;
    const prev=currentSessionForChat(chat);
    const next=checkedCurrentSession(value);
    if(!next)return chat;
    const nextEpoch=next.observationOrder?.epoch || '';
    if(nextEpoch && managerEpochRef.current && nextEpoch!==managerEpochRef.current){
      managerEpochRef.current=nextEpoch;
      setReadRecoveryEpoch((n) => n + 1);
      return {...chat,currentSession:next};
    }
    if(nextEpoch)managerEpochRef.current=nextEpoch;
    if(!prev)return {...chat,currentSession:next};
    const current=latestCurrentObservation([prev,next]);
    return current && current.revision!==prev.revision?{...chat,currentSession:current}:chat;
  })),[]);
  const composerContextRef = useRef({
    currentChat: undefined as Chat | undefined,
    currentSession: null as any,
    currentExternalRun: false,
    primaryActionReason: '',
  });
  const {
    subscribeDraft,
    getDraft,
    files,
    recipient,
    setRecipient,
    returning,
    sendMode,
    setSendMode,
    continuationMode,
    setContinuationMode,
    uploading,
    pasteHintChat,
    setPasteHintChat,
    sending,
    pendingInputs,
    hiddenPendingIds,
    hidePendingInput,
    revealHiddenPendingInputs,
    discardPendingInput,
    editDraft,
    editFiles,
    removeFile,
    attachFile,
    composerError,
    upload,
    cancelUploads,
    send,
    blockingComposerProps,
    returnQueued,
    appendContext,
    restoreForChat,
  } = useChatComposer({
    selected,
    selectedRef,
    detail,
    getContext: () => composerContextRef.current,
    historyWindow,
    scrollFollow,
    onNavigateTail: () => {
      const wasFiltered = Boolean(taskSelection || detailRef.current?.taskFilterId);
      refreshVersion.current++;
      taskHistoryEpochRef.current++;
      pendingOlderBridgeRef.current = null;
      activeFetch.current?.abort();
      clearTimeout(retryRefresh.current.detail);
      scrollAnchor.current = null;
      setTaskSelection('');
      setTaskOlder(null);
      setPendingJump(null);
      if (wasFiltered) {
        setTailTransitionPending(true);
        refreshQueue.current?.request({detail: true}, true);
      }
    },
    refreshQueue,
    api,
    post,
    setLimits,
    setError,
    refresh: () => refresh(),
    acceptCurrentObservation,
  });
  async function fetchUpdates(work: RefreshWork) {
    const id = selectedRef.current,
      version = refreshVersion.current;
    const controller = new AbortController();
    const lane = work.detail ? 'detail' : 'general';
    const fetchRef = work.detail ? activeFetch : generalFetch;
    fetchRef.current = controller;
    // Navigation cancels this lane; each read has its own deadline. A failed
    // catalog/activity request must not abort a healthy sibling response.
    const read = (url: string) => api(url, {signal: AbortSignal.any([
      controller.signal, AbortSignal.timeout(15000),
    ])});
    const readDetail=async()=>{
      const window=historyWindow.current;
      const base=detailRef.current?.conversation?.id===id?detailRef.current:null;
      const route=messageWindowRoute(id,window);
      const since=base?.messageWindow===messageWindowKey(window)?base.messageRevision:'';
      const incoming=await read(route+(since?'&since='+encodeURIComponent(since):''));
      const merged=mergeChatDelta(base,incoming);
      if(merged)return merged;
      // A discarded base (navigation/history/cache eviction) needs a fresh GET,
      // never a replay of the action that produced the message.
      if(controller.signal.aborted||selectedRef.current!==id||version!==refreshVersion.current)
        throw new DOMException('Obsolete chat read','AbortError');
      const full=await read(route);
      const restored=mergeChatDelta(null,full);
      if(!restored)throw Error(t('main.reconcileChatFailed'));
      return restored;
    };
    try {
      const outcomes = await Promise.allSettled([
        work.catalog
          ? (() => {
              const readStartedSeq = nextCatalogOrderSeq();
              return read("/catalog").then((value) => {
                if (readStartedSeq < latestCatalogSeqRef.current) return;
                latestCatalogSeqRef.current = readStartedSeq;
                setCatalog(value);
                setCatalogVersion(readStartedSeq);
                setCatalogReady(Array.isArray(value.projects));
              });
            })()
          : undefined,
        work.list
          ? read("/conversations?view=summary").then((rows: Chat[]) => {
              if (version !== refreshVersion.current) return;
              // A list request started before creation may finish afterwards.
              // Keep the confirmed new chat until the list itself contains it.
              for (const row of rows) unlistedChats.current.delete(row.id);
              const incomingEpoch = rows
                .map((r) => checkedCurrentSession(r.currentSession)?.observationOrder?.epoch || '')
                .find(Boolean) || '';
              const epochChanged = !!incomingEpoch && !!managerEpochRef.current && incomingEpoch !== managerEpochRef.current;
              if (incomingEpoch) managerEpochRef.current = incomingEpoch;
              if (epochChanged) setReadRecoveryEpoch((n) => n + 1);
              setChats((old) => {
                const base = epochChanged ? old.map((x) => ({...x, currentSession: null})) : old;
                return [
                  ...rows.map((row) => currentChatSnapshots(base.filter((c) => c.id === row.id), row)[0]),
                  ...unlistedChats.current.values(),
                ];
              });
              setChatListReady(true);
            })
          : undefined,
        work.detail && id
          ? readDetail().then((data) => {
              if (
                selectedRef.current === id &&
                version === refreshVersion.current
              ) {
                if(historyWindow.current.direction!=='task' && (historyWindow.current.anchorId || historyWindow.current.anchorTaskId) && data.windowAnchor)
                  historyWindow.current={direction:'around',anchor:data.windowAnchor};
                if(!scrollFollow.current&&scroller.current&&detailRef.current?.conversation?.id===id)
                  scrollAnchor.current={id,...captureReadingAnchor(scroller.current)};
                setDetailError('');
                const receivedAt = performance.now();
                if((selectedNativeTail(data.conversation) || !data.hasMore) &&
                  (nativePrefetchRef.current?.conversationId!==id || nativePrefetchRef.current.key && nativePrefetchRef.current.key!==nativeReaderKey(data.conversation))) {
                  nativePrefetchRef.current?.cancel();
                  nativePrefetchRef.current=prefetchNativePage(api,data.conversation);
                  setNativePrefetch(nativePrefetchRef.current);
                }
                // Keep the latest attention projection after leaving this chat.
                const detailEpoch = checkedCurrentSession(data.conversation?.currentSession)?.observationOrder?.epoch || '';
                const detailEpochChanged = !!detailEpoch && !!managerEpochRef.current && detailEpoch !== managerEpochRef.current;
                if (detailEpoch) managerEpochRef.current = detailEpoch;
                if (detailEpochChanged) setReadRecoveryEpoch((n) => n + 1);
                setChats((old) => {
                  const base = detailEpochChanged ? old.map((x) => ({...x, currentSession: null})) : old;
                  return currentChatSnapshots(base, data.conversation);
                });
                const prevDetail = detailRef.current;
                const nextDetail = acceptWorkspaceDetail(prevDetail, data, receivedAt);
                if (!nextDetail?.taskFilterId) setTailTransitionPending(false);
                if (nextDetail !== prevDetail) {
                  const bridgeBroken = recordLiveTailIntoPendingBridge(prevDetail, nextDetail, pendingOlderBridgeRef.current);
                  if (bridgeBroken) {
                    taskHistoryEpochRef.current++;
                    pendingOlderBridgeRef.current = null;
                  }
                  setTaskOlder((prevOlder) => {
                    const next = reconcileTaskOlderOnLiveUpdate(prevDetail, nextDetail, prevOlder);
                    if (prevOlder && next === null) taskHistoryEpochRef.current++;
                    return next;
                  });
                  setDetail(nextDetail);
                }
              }
            }).catch((error: any) => {
              if (error?.staleEpoch === true) {
                if (detailRef.current) detailRef.current = {...detailRef.current, messageRevision: ''};
                refreshQueue.current?.request({list: true, detail: true}, true);
                return;
              }
              if (!controller.signal.aborted && selectedRef.current === id && version === refreshVersion.current)
                setDetailError(error.name === 'AbortError' || error.name === 'TimeoutError'
                  ? {kind: 'i18n', key: 'main.chatLoadDelayed'} : captureServerError(error, 'proxy'));
              throw error;
            })
          : undefined,
        work.detail && id && activityOpenRef.current
          ? read("/conversations/" + id + "/activity").then((data) => {
              if (
                selectedRef.current === id &&
                version === refreshVersion.current
              )
                setActivity(data.activity);
            })
          : undefined,
      ]);
      const failure = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (failure) throw failure.reason;
      if (version === refreshVersion.current) setConnectionError("");
    } catch (e: any) {
      if (!controller.signal.aborted && version === refreshVersion.current) {
        setConnectionError(
          e.name === "AbortError" || e.name === "TimeoutError"
            ? {kind: 'i18n', key: 'main.partialRefreshDelayed'}
            : captureServerError(e, 'proxy'),
        );
        clearTimeout(retryRefresh.current[lane]);
        retryRefresh.current[lane] = window.setTimeout(
          () => {
            if (!work.detail || (selectedRef.current === id && version === refreshVersion.current))
              refreshQueue.current?.request(work);
          },
          2000,
        );
      }
    } finally {
      controller.abort();
      if (fetchRef.current === controller) fetchRef.current = null;
    }
  }
  function refresh() {
    refreshQueue.current?.request({ list: true, detail: true }, true);
  }
  function acceptSavedSettings(id: string, saved: any) {
    const merge = (chat: any) => saved.engine==='gemini' && saved.schemaVersion===1
      ? boundGeminiSettings(chat,saved)?{...chat,model:saved.requested.model,effort:saved.requested.effort,geminiModelSelection:saved.requested.modelSelection||null}:chat
      : chat?.id === id &&
      chat.engine === saved.engine && chat.profile === saved.profile &&
      chat.nativeId === saved.nativeId
      ? {...chat, pool: saved.pool, quotaMode: saved.quotaMode,
          quotaReserve: saved.quotaReserve, autoContinue: saved.autoContinue} : chat;
    setChats(rows => rows.map(merge));
    setDetail((current: any) => current ? {...current, conversation: merge(current.conversation),
      ...(boundGeminiSettings(current.conversation,saved)?{geminiSettings:saved}:{})} : current);
    if (selectedRef.current === id) {
      // The ACK is newer than any read already in flight. Publish it before
      // reopening Settings, then obtain fresh server revisions for both views.
      refreshVersion.current++;
      activeFetch.current?.abort();
      generalFetch.current?.abort();
      refresh();
    }
  }
  useEffect(() => {
    const queue = new WorkspaceRefreshQueue(
      fetchUpdates,
      () => document.visibilityState === "visible",
    );
    refreshQueue.current = queue;
    queue.request({ catalog: true }, true);
    void refresh();
    const closeEvents = workspaceEvents((event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.connected) {
          return;
        }
        const ids = (Array.isArray(data.ids) ? data.ids : [data.id]).filter(
          (id: unknown): id is string => typeof id === 'string' && !!id,
        );
        const topics: string[] = Array.isArray(data.topics) ? data.topics : [];
        const taskIds: string[] = Array.isArray(data.taskIds) ? data.taskIds : [];
        const list = data.list ?? (topics.length ? topics.includes('conversations') : true);
        const catalogChanged = !!data.catalog || topics.includes('catalog');
        const insightsChanged = !!data.insights || topics.includes('insights');
        const workspaceChanged = !!data.workspace || topics.includes('workspace');
        const modelCatalogChanged = !!data.modelCatalog || topics.includes('model_catalog');
        if (modelCatalogChanged) {
          clearHeaderCatalogCache();
        }
        const selectedId = selectedRef.current;
        const hasBlockingIncoming = !!composerContextRef.current.currentSession?.laneView?.blockingIncomingWork;
        const selectedDetailChanged =
          !!selectedId &&
          (ids.includes(selectedId) ||
            topics.includes('chat:' + selectedId) ||
            (hasBlockingIncoming && (workspaceChanged || list)));
        if (selectedDetailChanged) {
          setProgressSignal((n) => n + 1);
        }
        if (
          selectedId &&
          (taskIds.includes(selectedId) || topics.includes('tasks:' + selectedId))
        ) {
          taskRefresh.current?.request();
        }
        publishResourceChange({
          seq: typeof data.seq === 'number' ? data.seq : undefined,
          topics,
          ids,
          list,
          catalog: catalogChanged,
          insights: insightsChanged,
          workspace: workspaceChanged,
          modelCatalog: modelCatalogChanged,
          ...(typeof data.modelCatalogVersion === 'number' ? { modelCatalogVersion: data.modelCatalogVersion } : {}),
          taskIds,
        });
        queue.request({
          list,
          detail: selectedDetailChanged,
          catalog: catalogChanged,
        });
      } catch {
        refresh();
      }
    }, (online, catchUp = true) => {
      publishResourceStream(online, catchUp);
      setOnline(online);
      if (online && catchUp) {
        setProgressSignal((n) => n + 1);
        taskRefresh.current?.request();
        queue.request({catalog: true});
        refresh();
      }
    });
    const catchUp = () => {
      if (document.visibilityState === "visible") {
        refresh();
        queue.request({ catalog: true });
      }
    };
    document.addEventListener("visibilitychange", catchUp);
    window.addEventListener("online", catchUp);
    return () => {
      closeEvents();
      queue.dispose();
      activeFetch.current?.abort();
      generalFetch.current?.abort();
      nativePrefetchRef.current?.cancel();
      clearTimeout(retryRefresh.current.detail);
      clearTimeout(retryRefresh.current.general);
      document.removeEventListener("visibilitychange", catchUp);
      window.removeEventListener("online", catchUp);
    };
  }, []);
  useEffect(() => {
    refreshVersion.current++;
    progressNavigation.version = refreshVersion.current;
    progressNavigation.cancelled = false;
    progressNavigation.seeded = false;
    progressNavigation.childPublished = false;
    setChatMenuOpen(false);
    setChatExtraOpen(false);
    activeFetch.current?.abort();
    clearTimeout(retryRefresh.current.detail);
    const savedTask = ''; // Reopen the full conversation and its own reading position.
    const savedReading = readLocal('aw-reading-' + selected + ':' + savedTask,
      readLocal("aw-reading-" + selected, {}));
    // Restore a bounded window around the exact saved SQL position. Native and
    // progress IDs stay visual anchors; they are never used as SQL positions.
    historyWindow.current = savedMessageWindow(savedReading);
    activityOpenRef.current = false;
    setActivityOpen(false);
    setActivity([]);
    setLoadingHistory(false);
    browserStorage.setItem("aw-selected", selected);
    setDetail(null);
    setDetailError('');
    nativePrefetchRef.current?.cancel();nativePrefetchRef.current=null;setNativePrefetch(null);
    if(selected && connection.snapshot().phase==='ready') {
      const knownChat = chatsRef.current.find((chat) => chat.id === selected);
      if (!knownChat) {
        // Cold URL boot before chat list arrives: overlap early detail read.
        nativePrefetchRef.current = prefetchNativePage(api, {id: selected});
      } else if (knownChat.engine !== 'gemini' && !knownChat.executionHostId && knownChat.nativeId && selectedNativeTail(knownChat)) {
        // Bound prefetch only when native tail is actually primary; avoids guaranteed 409 on managed/Gemini chats.
        nativePrefetchRef.current = prefetchNativePage(api, knownChat);
      }
      setNativePrefetch(nativePrefetchRef.current);
    }
    setNativeHistoryState(null);
    setProgressRows([]);
    restoreForChat(selected);
    // Dispatch the bounded message window before optional resource reads. The
    // previous lane is already aborted and its selection/version invalidated.
    if (selected) refreshQueue.current?.select();
    // Before the shared connection gate is ready no HTTP read can start. Do
    // not cache that local refusal as the first progress result after reconnect.
    const prefetched = selected && connection.snapshot().phase === 'ready'
      ? prefetchProgress(selected, api) : null;
    setProgressPrefetch(prefetched);
    // The head may already be ready before detail mounts ChatProgress. Publish
    // those same rows directly, without an intermediate SQL-only timeline.
    if (prefetched) void prefetched.result.then(result => {
      if (progressNavigation.cancelled || selectedRef.current !== progressNavigation.chat ||
          refreshVersion.current !== progressNavigation.version || !Array.isArray(result.data?.entries)) return;
      const rows = mergeProgress([], result.data.entries);
      progressNavigation.seeded = rows.length > 0;
      setProgressRows(rows);
    });
    return () => {
      progressNavigation.cancelled = true;
      prefetched?.cancel();
    };
  }, [selected]);
  const attachScroller=useCallback((box:HTMLDivElement|null)=>{
    scroller.current=box;
    if(box){const disconnect=observeFollowBottom(box,()=>scrollFollow.current);return ()=>{disconnect();if(scroller.current===box)scroller.current=null;};}
  },[]);
  const scrollInputAt = useRef(0);
  const scrollAnchor = useRef<(ReadingAnchor & {id:string}) | null>(null);
  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    if (anchor && anchor.id === selectedRef.current && scroller.current) {
      if(!restoreReadingAnchor(scroller.current,anchor))scroller.current.scrollTop=0;
      scrollAnchor.current = null;
      return;
    }
    if (scrollFollow.current)
      scroller.current?.scrollTo({
        top: scroller.current.scrollHeight,
        behavior: "instant",
      });
  }, [detail, taskOlder, progressRows, pendingInputs, contentReady]);
  const primarySession = useBoundConversationSession<Chat>({
    chatId: selected,
    chats,
    detail,
    requireDetail: true,
    sendMode,
  });
  const c = primarySession.chat;
  // Summary metadata is safe for the loading title only. Actions/composer keep
  // using c and cannot address a chat until its own detail has been confirmed.
  const selectedChat = primarySession.selectedChat;
  const headingChat = primarySession.headingChat;
  const settingsProfiles = catalog.profiles;
  const currentSpec=c && catalog.entities.find((e:any)=>sameLaneUI(c,e));
  const currentLane=useMemo(() => currentSpec && entityView(currentSpec,chats,[],workSummary), [currentSpec, chats, workSummary]);
  const currentSession=primarySession.currentSession;
  const currentExternalRun=primarySession.isExternalRun;
  const currentBoundHistory=selectedNativeTail(c) && !taskSelection;
  const prioritizeTail=historyWindow.current.direction==='tail' && scrollFollow.current &&
    !taskSelection && !focusEntry && !historyContext && !savedHistoryView;
  const primaryNative=!!c?.nativeId && !c.executionHostId &&
    (currentBoundHistory || !detail?.hasMore && !detail?.messages?.length);
  const expectedNative=c && nativePageBinding(c);
  const nativeReady=!!expectedNative && nativeHistoryState?.chat===c?.id &&
    nativeHistoryState.ready && sameNativePageBinding(nativeHistoryState.pageBinding,expectedNative);
  useEffect(() => {
    if (!selected || contentReady===selected) return;
    const failed=!!detailError || primaryNative && nativeHistoryState?.chat===selected && nativeHistoryState.failed;
    if (!failed && (!c || primaryNative && !nativeReady)) return;
    setContentReady(selected);
  },[selected,c,primaryNative,nativeReady,nativeHistoryState?.failed,detailError,contentReady]);
  const scopedCapability = primarySession.capability;
  const sendCapability = primarySession.sendCapability;
  const primaryAction=composerPrimary(c,recipient,sendCapability.allowed);
  composerContextRef.current = {
    currentChat: c,
    currentSession,
    currentExternalRun,
    primaryActionReason: primaryAction.reason,
  };
  const headerControl = c ? conversationControlState(c) : null;
  const headerStatusBanner = c ? describeStatusBanner(c, currentSession, locale) : null;
  const statusBannerVisible = !!c && isStatusBannerVisible(headerStatusBanner, dismissedStatusBanners, c.id);
  const switchVisible = !!c && !!currentSession && currentSession.identity.conversationId === c.id &&
    currentSession.execution.kind !== 'external_run' && !['historical','terminal','syncing'].includes(headerControl!.kind) &&
    !historyContext && !savedHistoryView;
  const switchDenied = headerControl?.laneView?.canSwitchEngine === false
    ? headerControl.laneView.switchEngineReason || t('main.switchUnavailable') : undefined;
  function acceptSwitch(result: Pick<SwitchEngineResult | RotateSessionResult, 'conversation' | 'currentSession'>) {
    const id = result.conversation.id;
    if (selectedRef.current === id) {
      refreshVersion.current++;
      activeFetch.current?.abort();
      generalFetch.current?.abort();
      const conversation = {...result.conversation,currentSession:result.currentSession};
      setChats(rows => currentChatSnapshots(rows,conversation));
      setDetail((previous:any) => previous?.conversation?.id === id
        ? {...previous,conversation:{...previous.conversation,...conversation}} : previous);
      refreshQueue.current?.request({list:true,detail:true,catalog:true},true);
    }
  }
  const stopAction = primarySession.stopAction;
  const stopCapability = primarySession.stopCapability;
  const observedActivity=currentLane?.chat?.id===c?.id && currentLane ? currentLane.activity : laneActivity(c);
  const displayedSettings=effectiveSettings(c,detail,networkState.phase==='ready');
  const continuation=resumeAction(c,detail?.pendingRequests?.length || 0);
  const resumeFailure=currentResumeFeedback(c,resumeFeedback[selected]);
  useEffect(() => {
    if (!c?.id) return;
    const saved = resumeFeedback[c.id];
    if (!saved?.review) return;
    const sessionChanged =
      saved.nativeSessionId !== c.nativeId ||
      (!!saved.engine && !!c.engine && saved.engine !== c.engine) ||
      (!!saved.profile && !!c.profile && saved.profile !== c.profile);
    if (sessionChanged || c.status === 'running' || resumeFeedbackSupersededByReady(c, saved)) {
      setResumeFeedback((old) => (old[c.id]?.review ? {...old, [c.id]: {}} : old));
    }
  }, [c, resumeFeedback]);
  const currentActivity=resumeFailure?.review && !['running','recovering','terminal','unavailable'].includes(observedActivity.kind)
    ? {...observedActivity,label:resumeFailure.title || observedActivity.label,detail:resumeFailure.error}:observedActivity;
  const resumeReady=!!continuation && !resumeFailure?.review;
  const resumeExecutable=resumeReady && (continuation?.kind==='step'?sendCapability.allowed:continuation?.kind==='resume' && scopedCapability('resume').allowed);
  const resuming=resumingChats.includes(selected);
  const activeTaskOlder =
    taskOlder &&
    taskOlder.chat === selected &&
    taskSelection &&
    taskOlder.taskId === taskSelection &&
    detail?.taskFilterId === taskSelection
      ? taskOlder
      : null;
  const effectiveDetail = useMemo(() => {
    if (!detail || !activeTaskOlder) return detail;
    const byId = new Map<string, any>();
    for (const m of activeTaskOlder.messages) byId.set(m.id, m);
    for (const m of detail.messages || []) byId.set(m.id, m);
    const messages = [...byId.values()].sort((a, b) => (a.position || 0) - (b.position || 0));
    return {
      ...detail,
      messages,
      attachments: {...activeTaskOlder.attachments, ...(detail.attachments || {})},
      oldestCursor: activeTaskOlder.oldestCursor,
      hasMore: activeTaskOlder.hasMore,
    };
  }, [detail, activeTaskOlder]);
  const earliest = effectiveDetail?.messages?.[0]?.createdAt || "";
  const progressChatId = c?.id || '';
  const receiveProgressFeedRows = useCallback((rows: any[]) => {
    if (!progressChatId || progressChatId !== selectedRef.current) return;
    receiveProgressRows(rows);
  }, [progressChatId, receiveProgressRows]);
  const receiveProgressFeedSummary = useCallback((summary: any) => {
    if (!progressChatId || summary?.chat !== progressChatId) return;
    setProgressSummary(summary);
  }, [progressChatId]);
  const progressFeed = useProgressFeed({
    chatId: progressChatId,
    api,
    revision: detail,
    signal: progressSignal,
    visible: eventLogOpen,
    live: isLiveProgressStatus(c?.status),
    timelineFrom: effectiveDetail?.hasMore ? earliest : c?.createdAt,
    initialPage: c && progressPrefetch?.chatId === c.id ? progressPrefetch : undefined,
    onEntries: receiveProgressFeedRows,
    onSummary: receiveProgressFeedSummary,
  });
  const timeline = useMemo(
    () => buildChatTimeline(progressRows, effectiveDetail, taskSelection),
    [progressRows, effectiveDetail, taskSelection],
  );
  const readingRestore = useRef("");
  const progressTasks = progressTaskData.chat === selected && c?.id === selected ? progressTaskData.tasks : null;
  const foldGroups = useMemo(
    () => completedProgressGroups(
      timeline,
      collapseProgress,
      progressTasks,
      new Set(progressRows.map(entry => entry.id)),
      expandedFoldIds,
    ),
    [timeline, collapseProgress, progressTasks, progressRows, expandedFoldIds],
  );
  const foldedProgress = foldGroups.folds;
  function rememberReading() {
    saveReadingPosition(scroller.current, selectedRef.current, detail, taskSelection, readingRestore.current, scrollFollow.current);
  }
  useLayoutEffect(() => {
    const key = selected + ":" + taskSelection,
      box = scroller.current;
    if (!box || !c || c.id !== selected || readingRestore.current === key) return;
    const saved = readLocal(
      "aw-reading-" + key,
      readLocal("aw-reading-" + selected, {}),
    );
    scrollFollow.current = saved.follow !== false;
    if (!scrollFollow.current) {
      const item = [
        ...box.querySelectorAll<HTMLElement>("[data-message-id]"),
      ].find((e) => e.dataset.messageId === saved.anchor&&e.getClientRects().length&&e.getBoundingClientRect().height>0);
      if (!item && saved.anchor?.startsWith("native:") && (nativeHistoryState?.chat !== c.id || !nativeHistoryState?.done)) return;
      // Progress and connection rows arrive independently of the message page.
      // Do not consume their saved anchor while that source is still loading.
      if (!item && saved.anchor && (progressSummary?.chat !== c.id || (!progressSummary.done && !progressSummary.failed))) return;
      box.scrollTop = item
        ? box.scrollTop +
          item.getBoundingClientRect().top -
          box.getBoundingClientRect().top -
          (saved.offset || 0)
        : saved.top || 0;
    } else box.scrollTop = box.scrollHeight;
    readingRestore.current = key;
  }, [selected, taskSelection, detail, nativeHistoryState, progressRows, progressSummary]);
  useEffect(() => {
    const save = () => rememberReading();
    window.addEventListener("pagehide", save);
    return () => window.removeEventListener("pagehide", save);
  }, [selected, taskSelection, detail]);
  function visitBatch({conversationId, batchId, cardMessageId}: NonNullable<typeof batchJump>) {
    setMonitorOpen(false);
    setSplitMobilePane('primary');
    setHistoryContext(null);
    setSavedHistoryView(null);
    if (conversationId !== selected) {
      setTaskSelection('');
      choose(conversationId);
      setBatchJump({conversationId, batchId, cardMessageId});
      return;
    }
    setBatchJump({conversationId, batchId, cardMessageId});
    const currentlyTaskFiltered = Boolean(
      taskSelection || detailRef.current?.taskFilterId || historyWindow.current.direction === 'task',
    );
    if (currentlyTaskFiltered) {
      void (cardMessageId ? jumpToMessage(cardMessageId) : filterChatByTask(''));
    }
  }
  useEffect(() => {
    if (!batchJump) return;
    if (batchJump.conversationId !== selected) {setBatchJump(null); return;}
    if (!c || !scroller.current || taskSelection || detail?.taskFilterId || historyWindow.current.direction === 'task' || contentReady !== selected) return;
    const {batchId, cardMessageId, requested} = batchJump;
    readingRestore.current = selected + ':';
    scrollFollow.current = false;
    scrollInputAt.current = 0;
    if (jumpToWorkerBatch(scroller.current, batchId)) {
      setBatchJump(null);
    } else if (!requested) {
      // The card may be outside a restored or paginated message window.
      historyWindow.current = cardMessageId ? {direction:'around', anchorId:cardMessageId} : tailWindow();
      scrollAnchor.current = null;
      setBatchJump({...batchJump, requested:true});
      refreshQueue.current?.request({detail:true}, true);
    }
  }, [batchJump, selected, c, detail, taskSelection, contentReady]);
  useEffect(() => {
    if (!batchJump) return;
    const timeout = window.setTimeout(() => setBatchJump(null), 30000);
    return () => clearTimeout(timeout);
  }, [batchJump]);
  function choose(id: string) {
    if (id && id === selectedRef.current) {
      setSidebar(false);
      if (!activeFetch.current) refreshQueue.current?.request({detail:true}, true);
      return;
    }
    pendingVisit.current = null;
    rememberReading();
    readingRestore.current = "";
    setFocusEntry(null);
    setSavedHistoryView(null);
    setHistoryContext(null);
    setRecipient("");
    browserStorage.removeItem("aw-focus");
    setFocusProject("");
    setFocusEntity("");
    refreshVersion.current++;
    activeFetch.current?.abort();
    scrollAnchor.current = null;
    clearTimeout(retryRefresh.current.detail);
    selectedRef.current = id;
    setSelected(id);
    const visited=chats.find(chat=>chat.id===id);
    if(visited?.project)browserStorage.setItem('aw-last-project-'+visited.project,JSON.stringify({chat:id}));
    setSidebar(false);
    setSwitchChat('');
    setRotateChat('');
    setAuditChat('');
    setSettings(false);
    syncRightPanelForChat(id);
    setError("");
    scrollFollow.current = readLocal("aw-reading-" + id, {}).follow !== false;
  }
  useEffect(() => {
    const open = (event: any) => {
      const s = event.detail;
      if (s.kind === "web") choose(s.id);
      else openProject(s.project, s.entity);
    };
    window.addEventListener("aw-open-session", open);
    return () => window.removeEventListener("aw-open-session", open);
  }, []);
  function openProject(project: string, entity = "") {
    choose("");
    setFocusProject(project);
    setFocusEntity(entity);
    browserStorage.setItem("aw-focus", JSON.stringify({ project, entity }));
    browserStorage.setItem('aw-last-project-'+project,JSON.stringify({entity}));
  }
  function openLastProject(project:string){
    const previous=readLocal('aw-last-project-'+project,{});
    if(previous.chat && chats.some(chat=>chat.id===previous.chat && chat.project===project)){choose(previous.chat);return;}
    openProject(project,previous.entity && catalog.entities.some((e:any)=>e.project===project && e.entity===previous.entity)?previous.entity:'');
  }
  function openEntity(spec: any, nextEngine?: string, snapshot?: any) {
    const choice = entityLaunchChoice(spec, catalog.profiles, nextEngine);
    setEntity(spec.project + "/" + spec.entity);
    setEngine(choice.engine);
    setTitle(spec.title);
    setProfile(choice.profile);
    setModel(choice.model);
    setCreationEffort(catalog.profiles.find((p:any)=>p.id===choice.profile)?.effort || "");
    setLaunchNotice(choice.notice);
    setLaunchCheck(null);
    setCreating(true);
    setError("");
  }
  useEffect(() => {
    setLaunchCheck(null);
    if (!creating || !entity) return;
    const spec = catalog.entities.find(
      (x: any) => x.project + "/" + x.entity === entity,
    );
    if (!spec) {
      setLaunchCheck({ error: t('main.entityUnavailable') });
      return;
    }
    const controller = new AbortController();
    let disposed = false;
    void api(
      "/entities/session?" +
        new URLSearchParams({
          project: spec.project,
          entity: spec.entity,
          engine,
        }),
      {
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15000),
        ]),
      },
    )
      .then((data) => {
        if (!disposed) setLaunchCheck(data);
      })
      .catch((e) => {
        if (!disposed) setLaunchCheck({ error: e.message });
      });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [creating, entity, engine]);
  async function moveHistory(direction:'before'|'after'|'tail') {
    if (loadingHistory) return;
    const id = selectedRef.current;
    if (direction === 'before' && historyWindow.current.direction === 'task') {
      const taskId = historyWindow.current.taskId;
      const prior = taskOlder && taskOlder.chat === id && taskOlder.taskId === taskId ? taskOlder : null;
      const cursor = prior ? prior.oldestCursor : detail?.oldestCursor;
      const canLoadMore = prior ? prior.hasMore : detail?.hasMore;
      if (!cursor || !canLoadMore) return;
      const version = refreshVersion.current;
      const startEpoch = taskHistoryEpochRef.current;
      const bridge: PendingOlderTaskBridge | null = prior
        ? null
        : {chat: id, taskId, epoch: startEpoch, evicted: new Map(), attachments: {}, broken: false};
      if (bridge) pendingOlderBridgeRef.current = bridge;
      setLoadingHistory(true);
      try {
        const page = await api(messageWindowRoute(id, {direction: 'task', taskId, before: cursor}));
        if (
          selectedRef.current !== id ||
          version !== refreshVersion.current ||
          startEpoch !== taskHistoryEpochRef.current ||
          bridge?.broken
        ) return;
        if (scroller.current) scrollAnchor.current = {id, ...captureReadingAnchor(scroller.current)};
        else scrollAnchor.current = null;
        scrollFollow.current = false;
        setTaskOlder((old) =>
          mergeOlderTaskPageWithBridge(id, taskId, page, old, bridge, detailRef.current),
        );
      } catch (e: any) {
        if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
      } finally {
        if (bridge && pendingOlderBridgeRef.current === bridge) pendingOlderBridgeRef.current = null;
        if (selectedRef.current === id) setLoadingHistory(false);
      }
      return;
    }
    if ((direction==='before'&&!detail?.hasMore) || (direction==='after'&&!detail?.hasNewer)) return;
    const window=direction==='tail'?tailWindow():adjacentMessageWindow(detail?.messages||[],direction);
    if(!window)return;
    const version=++refreshVersion.current;
    activeFetch.current?.abort();
    clearTimeout(retryRefresh.current.detail);
    setLoadingHistory(true);
    try {
      const page=await api(messageWindowRoute(id,window));
      if (selectedRef.current !== id || version !== refreshVersion.current)
        return;
      // A refresh may have started while this navigation awaited its response.
      // Invalidate that old window before accepting the new one.
      refreshVersion.current++;
      activeFetch.current?.abort();
      if(scroller.current&&direction!=='tail')scrollAnchor.current={id,...captureReadingAnchor(scroller.current)};
      else scrollAnchor.current=null;
      historyWindow.current=window;
      scrollFollow.current=direction==='tail';
      setDetail((current:any)=>acceptWorkspaceDetail(current,page,performance.now(),{navigation:true}));
      setDetailError('');
    } catch (e: any) {
      if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
    } finally {
      if (selectedRef.current === id) setLoadingHistory(false);
    }
  }
  const scrollChatToBottomActionRef = useRef<() => void>(() => {});
  scrollChatToBottomActionRef.current = () => {
    scrollInputAt.current = 0;
    scrollAnchor.current = null;
    scrollFollow.current = true;
    const canTailNav = !taskSelection && !historyContext && !savedHistoryView;
    if (canTailNav && detail?.hasNewer) {
      if (focusEntry) setFocusEntry(null);
      void moveHistory('tail');
      return;
    }
    if (canTailNav && !focusEntry && historyWindow.current.direction !== 'tail') {
      historyWindow.current = tailWindow();
      refreshQueue.current?.request({ detail: true });
    }
    scrollElementToBottom(scroller.current);
  };
  const scrollChatToBottom = useCallback(() => {
    scrollChatToBottomActionRef.current();
  }, []);
  function toggleActivity(open: boolean) {
    activityOpenRef.current = open;
    setActivityOpen(open);
    if (open) refreshQueue.current?.request({ detail: true }, true);
  }
  async function create() {
    if (
      openingChat ||
      (entity && entityWebLaunchBlocked(launchCheck, engine, profile))
    )
      return;
    if(engine==='gemini'&&creationSelection&&!validGeminiVariant(creationSelection,creationCatalog,profile)){
      setError({kind: 'i18n', key: 'main.modelsOutdated'});return;
    }
    setOpeningChat(true);
    setError("");
    try {
      const spec = catalog.entities.find(
        (x: any) => x.project + "/" + x.entity === entity,
      );
      const chat = await post("/conversations", {
        title: title.trim() || spec?.title || "New chat",
        engine,
        profile,
        ...(engine==='gemini'&&creationSelection?{geminiModelSelection:creationSelection}:{model:typeof model==='string'?model.trim():'',...(engine==='gemini'&&creationEffort?{effort:creationEffort}:{})}),
        ...(spec ? { project: spec.project, entity: spec.entity } : {}),
      });
      setCreating(false);
      unlistedChats.current.set(chat.id, chat);
      setChats(old => [...old.filter(c => c.id !== chat.id), chat]);
      choose(chat.id);
      refreshQueue.current?.request({catalog: true}, true);
      await refresh();
    } catch (e: any) {
      setError(captureServerError(e, 'command'));
    } finally {
      setOpeningChat(false);
    }
  }
  const [runningScheduledNow, setRunningScheduledNow] = useState(false);
  async function runScheduledNow(taskId: string, decisionKey?: string) {
    const id = selected;
    if (!id || runningScheduledNow) return;
    setRunningScheduledNow(true);
    setError("");
    try {
      await post("/conversations/" + id + "/scheduled-resume/now", {
        taskId,
        ...(decisionKey ? { decisionKey } : {}),
      });
      await refresh();
    } catch (e: any) {
      setError(captureServerError(e, 'command', {key: 'main.checkFailed'}));
    } finally {
      setRunningScheduledNow(false);
    }
  }
  async function action(name: string) {
    const id=selected;
    if(name==='resume' && resumeFeedback[id]?.review && resumeFeedback[id]?.nativeSessionId===c?.nativeId){
      setWorkInspection({conversationId:id,nativeSessionId:c!.nativeId!,blocker:workInspectionEligibility(resumeFeedback[id].eligibility)});return;
    }
    const choice=name==='resume'?resumeAction(c,detail?.pendingRequests?.length || 0):undefined;
    if(name==='resume'){
      if(!choice)return;
      if(navigateContinuationAction(choice,{
        compose:()=>document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus(),
        profile:()=>openChatSettings('model'),
        project:()=>openProject(c!.project),
        inspect:()=>setEventLogOpen(true),
        tasks:()=>openResults(),
        work:blocker=>setWorkInspection({conversationId:id,nativeSessionId:c!.nativeId!,blocker}),
      }))return;
      if(resumeInFlight.current.has(id))return;
      resumeInFlight.current.add(id);
      setResumingChats(ids=>[...ids,id]);
      setResumeFeedback(old=>({...old,[id]:{}}));
    }
    try {
      setError("");
      if(choice?.kind==='step') {
        let turnId=detail?.execution?.turnId || (c as any).currentExecution?.turnId;
        if(!turnId)try{turnId=JSON.parse((c as any).taskState || '{}').turnId;}catch{}
        await sendManualStep({id,activeTaskId:(c as any).activeTaskId,turnId:turnId || (c as any).updatedAt,
          controlRevision:currentSession?.controlRevision},post,browserStorage,newId);
        setResumeFeedback(old=>({...old,[id]:{text:t('main.manualStepQueued'),nativeSessionId:c?.nativeId}}));
      } else {
        if((name==='resume' || name==='stop') && !scopedCapability(name==='resume'?'resume':stopAction).allowed)
          throw Error(scopedCapability(name==='resume'?'resume':stopAction).reason);
        const result=await post("/conversations/" + id + "/" + name,{});
        if(name==='resume')setResumeFeedback(old=>({...old,[id]:resumeResponseFeedback(result,c)}));
      }
      await refresh();
    } catch (e: any) {
      const liveChat=chatsRef.current.find(row=>row.id===id);
      const sameSession=!!liveChat && liveChat.nativeId===c?.nativeId && liveChat.engine===c?.engine && liveChat.profile===c?.profile;
      const feedback=name==='resume'?resumeFailureFeedback(e,sameSession?liveChat:c,c):undefined;
      setError(feedback?.review ? null : (sameSession || name !== 'resume' ? captureServerError(e, 'command') : null));
      if(feedback)setResumeFeedback(old=>({...old,[id]:feedback}));
    } finally {
      if(name==='resume'){
        resumeInFlight.current.delete(id);
        setResumingChats(ids=>ids.filter(value=>value!==id));
      }
    }
  }
  const creationProfiles = catalog.profiles;
  const available = creationProfiles.filter(
    (x: any) => x.engine === engine && selectableProfile(x),
  );
  const activeProject = catalog.projects?.find(
    (p: any) => p.id === focusProject,
  );
  const activeEntity = activeProject?.entities.find(
    (e: any) => e.entity === focusEntity,
  );
  useEffect(() => {
    if (!available.some((x: any) => x.id === profile)) {
      const spec = catalog.entities.find(
        (x: any) => x.project + "/" + x.entity === entity,
      );
      const p =
        available.find((x: any) => x.id === spec?.engines[engine]?.profile) ||
        (engine!=='gemini' ? available.find((x: any) => !x.local && x.id.includes("test1")) || available.find((x: any) => !x.local) : undefined);
      setProfile(p?.id || "");
      setModel(p?.model || "");
      setCreationEffort(p?.effort || "");
    }
  }, [engine, catalog, entity]);
  const visibleChats = useMemo(() => chats
    .filter(
      (x) =>
        (x.title + " " + x.project + " " + x.entity)
          .toLowerCase()
          .includes(search.toLowerCase()) &&
        (filter === "all" ||
          (filter === "attention"
            ? needsAttention(x)
            : filter === "pinned"
              ? !!x.pinned
              : ['unread','colleague','deferred','history'].includes(filter) ? insights.items.some((i:any)=>i.chat===x.id && matchesUnreadFilter(i,filter)) : filter === "working" && (laneActivity(x).kind==='running' || Boolean(x.activeAudit) || Boolean(x.activeWorkers)))),
    )
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id)), [chats, search, filter, insights.items]);
  const visitEntity = (project: string, entity = "") => {
    const spec = catalog.entities.find(
      (e: any) => e.project === project && e.entity === entity,
    );
    const target = spec && entityVisitTarget(spec, chats, chatListReady);
    if (target?.kind === 'chat') choose(target.id);
    else if (target?.kind === 'pending') {
      // Wait for /conversations?view=summary without wiping aw-selected or
      // persisting an archive aw-focus into localStorage.
      pendingVisit.current = {project, entity};
      if (!chatListReady) refreshQueue.current?.request({list: true}, true);
    } else {
      openProject(project, entity);
    }
  };
  useEffect(() => {
    const pending = pendingVisit.current;
    if (!pending) return;
    const spec = catalog.entities.find((e: any) => e.project === pending.project && e.entity === pending.entity);
    if (!spec) return;
    const target = entityVisitTarget(spec, chats, chatListReady);
    if (target.kind === 'pending') return;
    pendingVisit.current = null;
    if (target.kind === 'chat') choose(target.id);
    else openProject(pending.project, pending.entity);
  }, [chatListReady, chats, catalog.entities]);
  const personalChats = useMemo(() => chats.filter(isPersonalConversation), [chats]);
  const archiveSearchQuery = search.trim().toLowerCase();
  const effectiveArchiveSearchOverride =
    archiveSearchQuery && archiveSearchOverride?.query === archiveSearchQuery
      ? archiveSearchOverride.open
      : null;
  const sidebarArchive = useMemo(
    () =>
      collectSidebarArchive({
        catalogReady,
        visibleChats,
        allChats: chats,
        catalogEntities: catalog.entities || [],
        catalogProjects: catalog.projects || [],
        filter,
        search,
        archiveOpen,
        searchArchiveOverride: effectiveArchiveSearchOverride,
      }),
    [catalogReady, visibleChats, chats, catalog.entities, catalog.projects, filter, search, archiveOpen, effectiveArchiveSearchOverride],
  );
  const entityStates = useMemo(() => catalog.entities.map((e: any) =>
    entityView(e, chats, [], workSummary),
  ), [catalog.entities, chats, workSummary]);
  const unreadGroups = useMemo(() => groupUnread(insights.items), [insights.items]);
  const attentionCount =
    entityStates.filter((s: any) => s.attention).length +
    personalChats.filter(requiresOwnerDecision).length;
  const workingCount =
    entityStates.filter((s: any) => s.working).length +
    personalChats.filter(x=>laneActivity(x).kind==='running' || Boolean(x.activeAudit) || Boolean(x.activeWorkers)).length;
  const monitorButton = <WorkerMonitorButton chats={chats} open={monitorOpen} onOpen={()=>setMonitorOpen(true)}/>;
  const uiUpdateChip = networkState.uiUpdateAvailable ? (
    <button
      type="button"
      className="ui-update-chip"
      aria-label={t('app.updateUiTitle')}
      title={t('app.updateUiTitle')}
      onClick={() => confirmAndReloadUi(t('app.reloadUnsavedConfirm'))}
    >
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
        <polyline points="21 3 21 9 15 9" />
      </svg>
      <span className="ui-update-label">{t('app.updateUi')}</span>
    </button>
  ) : null;
  const navigation = (
    <>
      <button
        className="mobile-menu icon"
        aria-label={t('app.openSidebar')}
        onClick={() => setSidebar(true)}
      >
        ☰
      </button>
      <button
        className="desktop-menu icon"
        aria-label={
          collapsed ? t('app.openSidebar') : t('app.closeSidebar')
        }
        title={
          collapsed ? t('main.showSidebar') : t('main.collapseSidebar')
        }
        onClick={() => setCollapsed(!collapsed)}
      >
        ☰
      </button>
    </>
  );
  const widthControl = (
    <button
      className="width-control"
      aria-label={t('main.wideModeAria')}
      aria-pressed={wide}
      title={
        wide
          ? t('main.switchToNarrowTitle')
          : t('main.switchToWideTitle')
      }
      onClick={() => setWide(!wide)}
    >
      ↔
    </button>
  );
  const splitCandidateChats = useMemo(() => {
    const out: Chat[] = [];
    const seen = new Set<string>();
    for (const s of entityStates as any[]) {
      if (s.chat && !seen.has(s.chat.id)) {
        seen.add(s.chat.id);
        out.push(s.chat);
      }
    }
    for (const pc of personalChats) {
      if (!seen.has(pc.id)) {
        seen.add(pc.id);
        out.push(pc);
      }
    }
    return out.length ? out : chats;
  }, [entityStates, personalChats, chats]);
  const splitChat = useMemo(
    () => (splitChatId && splitChatId !== selected ? chats.find((item) => item.id === splitChatId) || null : null),
    [splitChatId, selected, chats],
  );
  const splitPaneChats = useMemo(
    () =>
      !splitChat
        ? splitCandidateChats
        : splitCandidateChats.some((x) => x.id === splitChat.id)
          ? splitCandidateChats
          : [splitChat, ...splitCandidateChats],
    [splitCandidateChats, splitChat],
  );
  const splitActive = !!(selected && c && splitChat);
  const handleSplitSelectSecond = useCallback(
    (nextId: string) => {
      if (nextId && nextId !== selectedRef.current) setSplitChatId(nextId);
    },
    [setSplitChatId],
  );
  const handleSplitClose = useCallback(() => {
    setSplitChatId("");
    setSplitMobilePane("primary");
  }, [setSplitChatId]);
  function toggleSplit() {
    if (!selected) return;
    if (splitActive) {
      setSplitChatId("");
      setSplitMobilePane("primary");
      return;
    }
    const candidate = splitChatId && splitChatId !== selected && chats.some((x) => x.id === splitChatId)
      ? splitChatId
      : pickDefaultSplitChat(selected, splitCandidateChats, chats);
    if (!candidate) {
      setError({kind: 'i18n', key: 'main.splitNeedsSecondChat'});
      return;
    }
    setSplitChatId(candidate);
    setSplitMobilePane("primary");
  }
  function openSplitChat(targetId: string) {
    if (!targetId) return;
    if (!selected) {
      const other = pickDefaultSplitChat(targetId, splitCandidateChats, chats);
      choose(targetId);
      if (other) setSplitChatId(other);
      return;
    }
    if (targetId === selected) {
      toggleSplit();
      return;
    }
    setSplitChatId(targetId);
    setSplitMobilePane("secondary");
  }
  function swapSplitPanes(secondId: string) {
    if (!secondId || !selected || secondId === selected) return;
    const prevPrimary = selected;
    choose(secondId);
    setSplitChatId(prevPrimary);
    setSplitMobilePane("primary");
  }
  const openInsight = (item: any) => {
    if(item.searchDocumentId){rememberReading();setHistoryContext(item);return;}
    if (item.chat) choose(item.chat);
    else if (item.project && item.entity)
      openProject(item.project, item.entity);
    if (item.text) setFocusEntry(item);
  };
  function scrollToMessageId(messageId: string, smooth = true, focusTarget = false): boolean {
    const box = scroller.current;
    if (!box || !messageId) return false;
    const target = [
      ...box.querySelectorAll<HTMLElement>("[data-message-id]"),
    ].find((el) => el.dataset.messageId === messageId);
    if (!target) return false;
    scrollFollow.current = false;
    // This scroll is programmatic even immediately after a wheel or drag.
    scrollInputAt.current = 0;
    const top = box.scrollTop + target.getBoundingClientRect().top -
      box.getBoundingClientRect().top - box.clientTop - 16;
    box.scrollTo({top: Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight)), behavior: smooth ? 'smooth' : 'instant'});
    if (focusTarget) {
      if (target.tabIndex < 0) target.tabIndex = -1;
      target.focus({preventScroll: true});
    }
    target.classList.remove("history-jump", "message-jump-highlight");
    void target.offsetWidth;
    target.classList.add("history-jump", "message-jump-highlight");
    setTimeout(() => target.classList.remove("history-jump", "message-jump-highlight"), 2500);
    return true;
  }
  function isAcceptedJumpWindow(accepted: any, page: any, chatId: string, targetMessageId?: string) {
    if (!accepted || accepted.conversation?.id !== chatId) return false;
    if (accepted.taskFilterId) return false;
    if (page?.messageWindow && accepted.messageWindow !== page.messageWindow) return false;
    if (targetMessageId) {
      return Array.isArray(accepted.messages) && accepted.messages.some((m: any) => m.id === targetMessageId);
    }
    return true;
  }
  async function jumpToMessage(messageId: string) {
    const id = selectedRef.current;
    if (!id || !messageId) return;
    if (!taskSelection && !detailRef.current?.taskFilterId && historyWindow.current.direction !== 'task' && scrollToMessageId(messageId, true, true)) {
      dismissOverlayDrawerAfterNav(false);
      return;
    }
    const version = ++refreshVersion.current;
    activeFetch.current?.abort();
    clearTimeout(retryRefresh.current.detail);
    setLoadingHistory(true);
    try {
      const route = messageWindowRoute(id, {direction: 'around', anchorId: messageId});
      let page = await api(route);
      if (selectedRef.current !== id || version !== refreshVersion.current) return;
      let accepted = acceptWorkspaceDetail(detailRef.current, page, performance.now(), {navigation: true});
      if (!isAcceptedJumpWindow(accepted, page, id, messageId)) {
        page = await api(route);
        if (selectedRef.current !== id || version !== refreshVersion.current) return;
        accepted = acceptWorkspaceDetail(detailRef.current, page, performance.now(), {navigation: true});
      }
      if (!isAcceptedJumpWindow(accepted, page, id, messageId)) {
        throw Error(t('main.reconcileChatFailed'));
      }
      refreshVersion.current++;
      taskHistoryEpochRef.current++;
      pendingOlderBridgeRef.current = null;
      activeFetch.current?.abort();
      historyWindow.current = page.windowAnchor ? {direction: 'around', anchor: page.windowAnchor} : {direction: 'around', anchorId: messageId};
      scrollFollow.current = false;
      scrollAnchor.current = null;
      readingRestore.current = id + ':';
      setTailTransitionPending(false);
      setTaskSelection('');
      setTaskOlder(null);
      setFocusEntry(null);
      setHistoryContext(null);
      setSavedHistoryView(null);
      setDetail(accepted);
      setDetailError('');
      dismissOverlayDrawerAfterNav(false);
      setPendingJump({chat: id, messageId});
    } catch (e: any) {
      if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
    } finally {
      if (selectedRef.current === id) setLoadingHistory(false);
    }
  }
  async function jumpToTask(taskId: string, originMessageId?: string) {
    const id = selectedRef.current;
    if (!id || !taskId) return;
    if (!taskSelection && !detailRef.current?.taskFilterId && historyWindow.current.direction !== 'task' && originMessageId && scrollToMessageId(originMessageId, true, true)) {
      dismissOverlayDrawerAfterNav(false);
      return;
    }
    const version = ++refreshVersion.current;
    activeFetch.current?.abort();
    clearTimeout(retryRefresh.current.detail);
    setLoadingHistory(true);
    try {
      const route = messageWindowRoute(id, {direction: 'around', anchorTaskId: taskId});
      let page = await api(route);
      if (selectedRef.current !== id || version !== refreshVersion.current) return;
      let targetId = page.resolvedAnchorId || originMessageId || '';
      let accepted = acceptWorkspaceDetail(detailRef.current, page, performance.now(), {navigation: true});
      if (!isAcceptedJumpWindow(accepted, page, id, targetId || undefined)) {
        page = await api(route);
        if (selectedRef.current !== id || version !== refreshVersion.current) return;
        targetId = page.resolvedAnchorId || originMessageId || '';
        accepted = acceptWorkspaceDetail(detailRef.current, page, performance.now(), {navigation: true});
      }
      if (!isAcceptedJumpWindow(accepted, page, id, targetId || undefined)) {
        throw Error(t('main.reconcileChatFailed'));
      }
      refreshVersion.current++;
      taskHistoryEpochRef.current++;
      pendingOlderBridgeRef.current = null;
      activeFetch.current?.abort();
      historyWindow.current = page.windowAnchor ? {direction: 'around', anchor: page.windowAnchor} : tailWindow();
      scrollFollow.current = false;
      scrollAnchor.current = null;
      readingRestore.current = id + ':';
      setTailTransitionPending(false);
      setTaskSelection('');
      setTaskOlder(null);
      setFocusEntry(null);
      setHistoryContext(null);
      setSavedHistoryView(null);
      setDetail(accepted);
      setDetailError('');
      dismissOverlayDrawerAfterNav(false);
      if (targetId) setPendingJump({chat: id, messageId: targetId});
    } catch (e: any) {
      if (selectedRef.current === id) setError(captureServerError(e, 'proxy'));
    } finally {
      if (selectedRef.current === id) setLoadingHistory(false);
    }
  }
  useEffect(() => {
    if (!pendingJump) return;
    if (pendingJump.chat !== selected) {
      setPendingJump(null);
      return;
    }
    if (!c || !scroller.current || taskSelection) return;
    if (scrollToMessageId(pendingJump.messageId, true, true)) {
      setPendingJump(null);
    }
  }, [pendingJump, selected, c, effectiveDetail, taskSelection, contentReady]);
  useEffect(() => {
    if (!pendingJump) return;
    const timer = window.setTimeout(() => setPendingJump(null), 5000);
    return () => window.clearTimeout(timer);
  }, [pendingJump]);
  function jump(kind: string) {
    const nativeAnswer=kind==='result' && nativeReady && nativeHistoryState.readerKey===nativeReaderKey(c)
      ?nativeHistoryState.latestAnswerId:undefined;
    const m =
      kind === "task"
        ? detail?.messages.findLast((m: any) => m.role === "user")
        : detail?.messages.findLast((m: any) => m.role === "assistant");
    if (!nativeAnswer && !m) return;
    scrollToMessageId(nativeAnswer || m.id, false);
  }
  const renderQuestion = (q: any, id: string) => (
    <Question
      key={q.seq}
      activity={q}
      conversationId={id}
      post={post}
      onDone={() => {
        refresh();
        publishInsightsChange();
      }}
      onError={setError}
    />
  );
  const resultInsightsByMessage = useMemo(() => {
    const map = new Map<string, any>();
    for (const item of insights.items) {
      if (item.kind === "result" && item.messageId && !map.has(item.messageId)) {
        map.set(item.messageId, item);
      }
    }
    return map;
  }, [insights.items]);
  // Typing changes the composer, not thousands of already displayed rows.
  // Handlers below use stable setters/refs; row dependencies cover their content.
  const renderedTimeline = useMemo(() => {
    if (!c) return null;
    const sqlPositions=new Map((effectiveDetail?.messages||[]).map((m:any)=>[m.id,m.position]));
    const projects = catalog.projects || [];
    const directory = catalog.directory || [];
    const lanePres = resolveLanePresentation(c, projects, directory, engineLabel(c.engine));
    const assistantLabel = lanePres.displayName || c.entity || engineLabel(c.engine);
    const recipientSlug = lanePres.slug || c.entity || "";
    const recipientAliases = lanePres.recipientAliases;
    const resolveAuthor = (raw: string, eid?: string) => resolvePeerDisplayName(raw, eid, projects, directory);
    const returnedIds = new Set<string>(readLocal("aw-returned-" + selected, []));
    const turnAnchors = deferredTurnAnchors(timeline, foldedProgress);
    return timeline.map((m: any) => {
    const turnAnchor = turnAnchors.get(m.id);
    if (m.role === 'system' && m.engineSwitch?.from && m.engineSwitch?.to) {
      return <article key={m.id} data-message-id={m.id} data-message-position={sqlPositions.get(m.id) as number || undefined}>
        <EngineSwitchDivider value={m.engineSwitch}/>
      </article>;
    }
    if (m.role === 'system' && m.sessionRotation?.oldNativeId) {
      return <article key={m.id} data-message-id={m.id} data-message-position={sqlPositions.get(m.id) as number || undefined}>
        <SessionRotationDivider value={m.sessionRotation}/>
      </article>;
    }
    if (m.role === 'system' && m.sidecarAudit?.auditId) {
      return <article key={m.id} data-message-id={m.id} data-message-position={sqlPositions.get(m.id) as number || undefined}>
        <AuditCard
          value={m.sidecarAudit}
          chatId={c.id}
          post={post}
          onRefreshState={() => refreshQueue.current?.request({ detail: true }, true)}
          onInsertFixDraft={(draftText) => appendContext(draftText)}
        />
      </article>;
    }
    if (m.role === 'system' && m.workerBatch?.batchId) {
      return <article key={m.id} data-message-id={m.id} data-message-position={sqlPositions.get(m.id) as number || undefined}>
        <WorkerBatchCard
          value={m.workerBatch}
          chatId={c.id}
          post={post}
          onRefreshState={() => refreshQueue.current?.request({ detail: true }, true)}
        />
      </article>;
    }
    if (foldedProgress.has(m.id)) return foldedProgress.get(m.id) ? (
      <React.Fragment key={m.id}>
        {turnAnchor && <DeferredTurnDivider anchor={turnAnchor} onJump={(mid) => scrollToMessageId(mid, true)} />}
        <button
          type="button"
          className="folded-progress"
          aria-expanded={false}
          data-message-id={m.id}
          data-message-position={sqlPositions.get(m.id) as number || undefined}
          onClick={() => toggleFoldGroup(m.id)}
        >
          ☷ {t('main.foldedMessages', { title: completedStage(m, progressTasks)?.title || t('header.progress'), count: foldedProgress.get(m.id) || 0 })} · <ProgressTime value={m.createdAt} />
        </button>
      </React.Fragment>
    ) : null;
    const expandedFoldCount = expandedFoldIds.has(m.id) ? foldGroups.countByHead.get(m.id) : undefined;
    const presentation = messagePresentation(
      m,
      assistantLabel,
      recipientSlug,
      recipientAliases,
      { recipientEntityId: lanePres.entityId, resolveAuthor },
    );
    const system = presentation.kind === "system" && (context.messages[m.id]?.kind || m.authorKind) !== "child";
    const isChild = (context.messages[m.id]?.kind || m.authorKind) === "child";
    const resultSeen = (<ResultSeen
            related={linkedTaskResults.get(m.id)}
            item={resultInsightsByMessage.get(m.id)}
            post={post}
          />);
    const liveClockSince = m.turnProgress && c.status === "running"
      ? (effectiveDetail?.messages || []).findLast((x: any) => x.role !== "assistant" && "gemini-" + x.id === m.nativeTurnId)?.createdAt || m.createdAt
      : undefined;
    const itemNode = (
      <ChatMessageItem
        key={expandedFoldCount ? undefined : m.id}
        message={m}
        allMessages={effectiveDetail?.messages || []}
        attachmentsMap={effectiveDetail?.attachments}
        presentation={presentation}
        recipientSlug={recipientSlug}
        recipientAliases={recipientAliases}
        authorLabel={participant(context.messages[m.id] || m, presentation.author, assistantLabel || c.title)}
        authorTitle={context.messages[m.id]?.kind === "child" ? context.messages[m.id].author : undefined}
        position={sqlPositions.get(m.id) as number || undefined}
        chatId={selected}
        chatStatus={c.status}
        isSystem={system}
        isChild={isChild}
        systemSource={"main:" + selected}
        resultSeen={resultSeen}
        liveClockSince={liveClockSince}
        executionClock={executionClock}
        returned={returnedIds.has(m.id)}
        returning={!!returning}
        onReturnQueued={(mid) => void returnQueued(mid)}
        onSteerReviewed={(mid) => post("/conversations/" + selected + "/steer-reviewed", {id: mid})}
        onSteerRefresh={() => {
          refresh();
          publishInsightsChange();
        }}
        turnAnchor={turnAnchor}
        onJumpToMessage={(mid) => scrollToMessageId(mid, true)}
      />
    );
    if (expandedFoldCount) {
      return (
        <React.Fragment key={m.id}>
          <button
            type="button"
            className="folded-progress folded-progress-expanded"
            aria-expanded={true}
            onClick={() => toggleFoldGroup(m.id)}
          >
            ▾ {t('eventLog.collapseInline')} ({fmt.number(expandedFoldCount)})
          </button>
          {itemNode}
        </React.Fragment>
      );
    }
    return itemNode;
  });
  }, [timeline, foldedProgress, expandedFoldIds, foldGroups.countByHead, toggleFoldGroup, progressTasks, context, resultInsightsByMessage, linkedTaskResults,
      effectiveDetail?.attachments, effectiveDetail?.messages, catalog.projects, catalog.directory, c?.project, c?.entity, c?.entityId, c?.engine, c?.title, c?.status, selected, returning, t, fmt, locale]);
  return (
    <ActivityProvider chats={chats}>
    {monitorOpen && <ActiveWorkersModal api={api} post={post} onClose={()=>setMonitorOpen(false)} onOpenChat={visitBatch}/>}
    <DocumentScope.Provider value={c?.project || focusProject || ''}>
    <div
      className={`workspace${collapsed ? " sidebar-collapsed" : ""}${wide ? " wide-chat" : ""}${splitActive && splitMobilePane === "secondary" ? " split-mobile-viewing-secondary" : ""}`}
      style={{ "--sidebar-width": `${sidebarWidth}px` } as React.CSSProperties}
    >
      <aside className={sidebar ? "sidebar open" : "sidebar"}>
        <SidebarControls
          overviewSelected={!selected && !focusProject}
          onOverview={() => choose("")}
          onNewChat={() => {setEntity("");setTitle("");setCreating(true);setError("");}}
          onQuickSwitch={() => setQuickSwitch(true)}
          onHistorySearch={() => {
            historySearchTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            setHistorySearch(true);
          }}
          onTools={() => setToolsOpen(true)}
          toolsOpen={toolsOpen}
          toolsTriggerRef={toolsTriggerRef}
          search={search} onSearch={setSearch}
          filter={filter} onFilter={setFilter}
          attentionCount={catalogReady && chatListReady?attentionCount:'?'} workingCount={catalogReady && chatListReady?workingCount:'?'}
          unreadCount={unreadGroups.unread.length}
          colleagueCount={unreadGroups.colleague.length}
          deferredCount={unreadGroups.deferred.length}
          historyCount={unreadGroups.history.length}
        />
        <ToolsModal
          open={toolsOpen}
          onClose={closeToolsModal}
          openerRef={toolsTriggerRef}
          modelsTools={<>
            <button type="button" onClick={() => setGlobalHarnessOpen(true)}>{t('main.toolsHarness')}</button>
            <button type="button" onClick={() => setConnectionsOpen(true)}>{t('main.toolsConnections')}</button>
            <EngineButton api={api} post={post} />
            <CapacityButton />
            <WorkerPoolSettingsButton api={api} post={post} />
          </>}
          projectTools={<>
            <button type="button" onClick={() => openFoldersModal(toolsTriggerRef.current)}>{t('main.toolsFolders')}</button>
            <ProjectAppearanceButton
              project={c?.project || focusProject || ""}
              projectName={catalog.projects?.find((p: any) => p.id === (c?.project || focusProject))?.name || ""}
            />
            <WorkButton api={api} post={post} projects={catalog.projects || []} entities={catalog.entities || []} onChat={choose} />
            <PitfallsInboxButton api={api} post={post} projects={catalog.projects || []} defaultProjectId={c?.project || focusProject || ''} />
            <button type="button" onClick={() => {
              void post("/catalog/refresh")
                .then(() => refreshQueue.current?.request({catalog:true}, true))
                .catch((e) => setError(captureServerError(e, 'command')));
            }}>{t('main.toolsRefreshProjects')}</button>
          </>}
          dataTools={<>
            <LanguageSwitcher />
            <StorageUsageButton api={api} post={post} onOpenChat={choose} />
            <CompletionAlerts chats={chats} projects={catalog.projects || []} entities={catalog.entities || []} onOpen={choose} />
            <HelpButton openerRef={toolsTriggerRef}>{t('sidebar.help')}</HelpButton>
          </>}
        />
        <div className="chat-list">
          {filter === "all" && !search && (
            <div className="sidebar-section-header">
              <p className="eyebrow">{t('main.projectsAndEntities')}</p>
              <button
                type="button"
                className="sidebar-folders-trigger"
                title={t('main.manageFoldersTitle')}
                aria-label={t('main.toolsFolders')}
                onClick={(e) => openFoldersModal(e.currentTarget)}
              >
                {t('main.foldersButton')}
              </button>
            </div>
          )}
            <ProjectTree
              projects={catalog.projects || []}
              folders={catalog.projectFolders || []}
              catalogVersion={catalogVersion}
              insights={insights.items}
              chats={chats}
              selected={selected}
              search={search}
              workSummary={workSummary}
              focusProject={focusProject}
              focusEntity={focusEntity}
              filter={filter}
              onProject={openLastProject}
              onEntity={visitEntity}
              onOpenInsight={openInsight}
              api={api}
              post={post}
              onFoldersChanged={refreshCatalog}
              onChat={choose}
            />
          {filter === "all" && personalChats.length>0 && <p className="eyebrow">{t('main.personalChats')}</p>}
          {visibleChats
            .filter(isPersonalConversation)
            .map((chat) => {
              const activity = laneActivity(chat);
              return (
              <button
                key={chat.id}
                onClick={() => choose(chat.id)}
                className={
                  "chat-card " + (chat.id === selected ? "selected" : "")
                }
              >
                <span className="chat-title">
                  {chat.pinned && <span aria-label={t('main.pinnedAria')}>★ </span>}
                  {insights.items.some(
                    (i: any) =>
                      i.chat === chat.id && matchesUnreadFilter(i,'unread'),
                  ) && <span className="entity-unread">● </span>}
                  <bdi>{chat.title}</bdi>
                </span>
                <span className="chat-meta">
                  {catalog.projects?.find((p:any)=>p.id===chat.project)?.name || (chat.project?t('tree.projectFallback'):chat.engine.toUpperCase())}{" "}
                  <ActivityIndicator state={activity} chatId={chat.id}/>
                  {workerAccent(activity) && activity.kind !== 'running' ? null :
                  chat.activeAudit && activity.kind !== 'running' && canHighlightBackground(activity)
                    ? (chat.activeAudit.status === 'stopping' ? t('tree.auditStopping') : `${t('tree.auditBadge')} · ${chat.activeAudit.modelLabel}`)
                    : activity.label}
                  {chat.activeWorkers && <WorkerChip value={chat.activeWorkers}/>}
                  {chat.activeAudit && (
                    <span className={'lane-audit-chip' + (chat.activeAudit.status === 'stopping' ? ' is-stopping' : '')}>
                      <span className="lane-audit-chip-dot" aria-hidden="true" />
                      {chat.activeAudit.status === 'stopping' ? t('tree.auditStoppingShort') : t('tree.auditBadge')}
                    </span>
                  )}
                </span>
              </button>
            );})}
          {sidebarArchive.totalCount > 0 && (
            <section className="sidebar-archive" aria-label={t('sidebar.archive')}>
              <button
                type="button"
                className={"sidebar-archive-toggle" + (sidebarArchive.expanded ? " open" : "")}
                aria-expanded={sidebarArchive.expanded}
                onClick={() => {
                  if (archiveSearchQuery) {
                    setArchiveSearchOverride({query: archiveSearchQuery, open: !sidebarArchive.expanded});
                  } else {
                    setArchiveOpen((open) => !open);
                  }
                }}
              >
                <span className={"sidebar-archive-caret" + (sidebarArchive.expanded ? "" : " rtl-flip")} aria-hidden="true">
                  {sidebarArchive.expanded ? "▾" : "▸"}
                </span>
                <span className="sidebar-archive-label">{t('sidebar.archive')}</span>
                <span className="sidebar-archive-count" dir="ltr">{fmt.number(sidebarArchive.totalCount)}</span>
              </button>
              {sidebarArchive.expanded && (
                <div className="sidebar-archive-list">
                  {sidebarArchive.savedChats.map((chat) => (
                    <button
                      className={"chat-card" + (chat.id === selected ? " selected" : "")}
                      key={"saved:" + chat.id}
                      onClick={() => choose(chat.id)}
                    >
                      <span className="chat-title"><bdi>{chat.title}</bdi></span>
                      <small className="chat-meta">{t('main.savedConversation')}</small>
                    </button>
                  ))}
                  {sidebarArchive.historyLibraries.map((p: any) => (
                    <button
                      key={"library:" + p.id}
                      className={"chat-card" + (!selected && focusProject === p.id ? " selected" : "")}
                      onClick={() => openProject(p.id)}
                    >
                      <span className="chat-title"><bdi>{p.name || t('main.savedHistory')}</bdi></span>
                      <small className="chat-meta">{t('main.historyLibrary')}</small>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}
          {!visibleChats.length && !catalog.projects?.length && (
            <p className="muted empty-list">
              {chats.length
                ? t('main.noMatchingChats')
                : t('main.emptyWorkspace')}
            </p>
          )}
        </div>
        <div className="connection">
          <small>
            {t('sidebar.projectsCount', { count: catalog.projects?.length || 0 })} · {t('sidebar.entitiesCount', { count: catalog.entities.length })}
          </small>
          {catalog.sync?.error && (
            <small className="alert">{catalog.sync.error}</small>
          )}
          <span
            className={"dot " + (networkState.phase === 'ready' ? (online ? "completed" : "waiting_owner") : "failed")}
            title={networkState.phase === 'ready' ? (online ? t('app.connected') : t('app.reconnecting')) : networkState.message}
          />
          <span className="connection-label">
            {networkState.phase === 'ready' ? (online ? t('app.connected') : t('app.reconnecting')) : networkState.phase === 'paused' ? t('app.offline') : t('app.connecting')}
          </span>
        </div>
      </aside>
      <SidebarResize width={sidebarWidth} setWidth={setSavedWidth} />
      {sidebar && (
        <button
          className="shade"
          aria-label={t('app.closeSidebar')}
          onClick={() => setSidebar(false)}
        />
      )}
      <main className={historyContext || savedHistoryView?'reading-history':''}>
        {!activeEntity && (
          <header className={'workspace-header' + (selected ? ' has-chat' : '')}>
            {navigation}
            <div className="heading">
              <div className="chat-identity">
              {(() => {
                const headingTitle = headingChat
                  ? (headingChat.entity || headingChat.entityId
                      ? resolveLanePresentation(headingChat, catalog.projects || [], catalog.directory || [], headingChat.title).displayName || headingChat.title
                      : headingChat.title)
                  : (selected ? t('main.loadingChat') : activeProject?.name || (activeProject ? t('tree.projectFallback') : t('main.sessionsOverview')));
                return (
              <h1 title={headingTitle}>
                {headingChat?.project && (
                  <span className="breadcrumb"><bdi>{catalog.projects?.find((project:any)=>project.id===headingChat.project)?.name || t('tree.projectFallback')}</bdi> / </span>
                )}
                <bdi>{headingTitle}</bdi>
              </h1>
                );
              })()}
              {c && headerControl?.kind === 'running' && !headerControl.reason && (
                <div className="header-inline-controls" aria-label={t('main.workStatusAria')}>
                  <button
                    type="button"
                    className={'header-inline-status running' + (headerControl.laneView?.delegation?.runOrigin?.kind === 'colleague' ? ' delegated' : '')}
                    title={
                      headerControl.laneView?.delegation?.runOrigin?.kind === 'colleague'
                        ? t('main.runningByDelegation', { from: headerControl.laneView.delegation.runOrigin.fromEntity || t('main.otherLaneFallback') })
                        : t('main.runningByYou')
                    }
                    onClick={() => setSessionOpenRequest((n) => n + 1)}
                  >
                    <span className="header-inline-dot" aria-hidden="true" />
                    <span>{headerControl.label}</span>
                  </button>
                  {headerControl.laneView?.delegation?.runOrigin?.kind === 'colleague' && (
                    <button
                      type="button"
                      className="header-delegation-pill origin"
                      title={t('main.jumpToOriginTitle', { from: headerControl.laneView.delegation.runOrigin.fromEntity || '' })}
                      onClick={() => {
                        const parentChat = headerControl.laneView?.delegation?.runOrigin?.fromConversationId;
                        if (parentChat) choose(parentChat);
                        else setSessionOpenRequest((n) => n + 1);
                      }}
                    >
                      {t('main.fromOriginShort', { from: headerControl.laneView.delegation.runOrigin.fromEntity || t('tree.colleagueFallback') })}
                    </button>
                  )}
                  {stopCapability.allowed && (
                    <button
                      type="button"
                      className="header-inline-stop"
                      aria-label={t('main.stopNamed', { title: c.title })}
                      title={t('main.stopNamed', { title: c.title })}
                      onClick={() => void action('stop')}
                    >
                      {t('header.stopLane')}
                    </button>
                  )}
                </div>
              )}
              {c && headerStatusBanner?.hasBanner && (
                <div className="header-inline-controls" aria-label={t('main.statusNoticeAria')}>
                  <button
                    type="button"
                    className={`header-status-banner-toggle tone-${headerStatusBanner.tone}${statusBannerVisible ? ' is-open' : ''}`}
                    aria-expanded={statusBannerVisible}
                    aria-controls={`status-banner-${c.id}`}
                    title={
                      statusBannerVisible
                        ? t('main.statusBannerHideTitle', { label: headerStatusBanner.label })
                        : t('main.statusBannerShowTitle', { label: headerStatusBanner.label, reason: headerStatusBanner.reason ? ': ' + headerStatusBanner.reason.slice(0, 140) : '' })
                    }
                    onClick={() => toggleStatusBanner(c.id, headerStatusBanner.key, headerStatusBanner.defaultExpanded)}
                  >
                    <span className="header-status-dot" aria-hidden="true" />
                    <span className="header-status-label">{headerStatusBanner.pillLabel}</span>
                    <svg className="header-status-chevron" aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>
                  </button>
                </div>
              )}
              {c && !headerStatusBanner?.hasBanner && headerControl?.kind !== 'running' && !!headerControl?.laneView?.delegation?.waitingOn?.active && (
                <div className="header-inline-controls" aria-label={t('main.waitingLanesAria')}>
                  <button
                    type="button"
                    className="header-delegation-pill waiting"
                    title={headerControl.laneView.delegation.waitingOn.lanes.map((l) => l.entity || l.entityId).join(', ')}
                    onClick={() => setSessionOpenRequest((n) => n + 1)}
                  >
                    {t('main.waitingColleaguesCount', {
                      completed: headerControl.laneView.delegation.waitingOn.completed,
                      total: headerControl.laneView.delegation.waitingOn.total,
                    })}
                  </button>
                </div>
              )}
              {(() => {
                if (!c || detail?.conversation?.id !== c.id) return null;
                const liveAuditMsg = (detail?.messages || []).findLast(
                  (m: any) =>
                    m.role === 'system' &&
                    m.sidecarAudit?.auditId &&
                    (m.sidecarAudit.status === 'running' || m.sidecarAudit.status === 'stopping'),
                );
                if (!liveAuditMsg?.sidecarAudit) return null;
                return (
                  <div className="header-inline-controls" aria-label={t('main.activeAuditAria')}>
                    <ActiveAuditHeaderChip
                      value={liveAuditMsg.sidecarAudit}
                      onJump={(aid) => {
                        const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(aid) : aid.replace(/[^a-zA-Z0-9_-]/g, '');
                        const card = scroller.current?.querySelector<HTMLElement>(`[data-audit-id="${safeId}"]`);
                        if (card) {
                          card.scrollIntoView({behavior: 'smooth', block: 'center'});
                          card.classList.remove('is-flash');
                          void card.offsetWidth;
                          card.classList.add('is-flash');
                        }
                      }}
                    />
                  </div>
                );
              })()}
              {c && headingChat?.activeWorkers && (
                <div className="header-inline-controls" aria-label={t('workers.label')}>
                  <ActiveWorkersHeaderChip
                    value={headingChat.activeWorkers}
                    onJump={batchId=>visitBatch({conversationId:c.id,batchId,cardMessageId:headingChat.activeWorkers?.cardMessageId})}
                  />
                </div>
              )}
              {c && (
                <GeminiContextHintChip
                  chat={headingChat}
                  ready={!!c}
                  contextUsage={resolveHeaderGeminiContext(headingChat, detail)}
                  className="header-inline-controls header-context-mobile-only"
                />
              )}
              </div>
              {selected && <ChatHeaderControls chat={headingChat} ready={!!c} settings={displayedSettings} hostLabel="" onSettings={openChatSettings} profiles={catalog.profiles} api={api} post={post} onApplied={refresh} onError={setError} contextUsage={c ? resolveHeaderGeminiContext(headingChat, detail) : null}/>}
            </div>
            {c && !!headerTaskOptions.length && (
              <select
                className="task-picker"
                aria-label={t('main.taskFilterAria')}
                value={taskSelection}
                onChange={(e) => selectTask(e.target.value)}
              >
                <option value="">{t('main.allTasksOption')}</option>
                {headerTaskOptions.map((item: any) => (
                  <option key={item.id} value={item.id}>
                    {item.title || t('main.taskFallback')}
                  </option>
                ))}
              </select>
            )}
            <div className="header-actions">
              {monitorButton}
              {uiUpdateChip}
              {c && chats.length > 1 && (
                <button
                  type="button"
                  className="split-toggle"
                  title={splitActive ? t('split.close') : t('header.splitViewTitle')}
                  aria-label={t('header.splitView')}
                  aria-pressed={splitActive}
                  onClick={toggleSplit}
                >
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></svg>
                  <span className="split-label">{t('header.splitView')}</span>
                </button>
              )}
              {c && (
                <button
                  className="results-toggle" aria-label={t('header.tasks')} title={t('header.tasks')}
                  aria-expanded={filesOpen}
                  onClick={() => (filesOpen ? setRightPanel(null) : openResults())}
                >
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="m8 9 1.5 1.5L12 8m1 2h4M8 15h9"/></svg><span className="results-label">{t('header.tasks')}</span>
                </button>
              )}
              <details key={'chat-menu:' + selected} className="chat-actions-menu" onToggle={e => {
                if (e.target === e.currentTarget) setChatMenuOpen(e.currentTarget.open);
              }}>
                <summary aria-label={t('header.moreActions')} title={t('header.moreActions')}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg></summary>
                <div className="chat-menu-content">
                  <div className="chat-menu-top">
                    {(activeProject || (c && catalog.projects?.find((project:any)=>project.id===c.project))) && <HarnessProjectButton project={activeProject || catalog.projects.find((project:any)=>project.id===c!.project)} api={api} onSaved={()=>refreshQueue.current?.request({catalog:true},true)} selection={{entityId:currentSpec?.id,conversationId:c?.id,taskId:taskSelection || undefined}}/>}
                    {c && <div className="chat-menu-heading"><strong>{c.title}</strong><small>{c.profile} · {c.model}</small></div>}
                  </div>
                  {c && <section className="chat-menu-section" aria-label={t('main.menuSectionWork')}>
                    <h3>{t('main.menuSectionWork')}</h3>
                    <button onClick={()=>{document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');openProject(c.project);}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg><span>{t('main.menuProjectOverview')}</span></button>
                    <button onClick={() => {document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');void newTask();}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12h14"/></svg><span>{t('main.menuNewTask')}</span></button>
                    <button onClick={()=>{openChatSettings('model');document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg><span>{t('main.menuChatSettings')}</span></button>
                    {(currentSpec?.id || c.entityId) && (
                      <button onClick={() => {
                        document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');
                        setLaneHarnessTarget({
                          entityId: currentSpec?.id || c.entityId!,
                          projectId: c.project,
                          title: currentSpec?.title || c.entity || c.title,
                          conversationId: c.id,
                          defaultEngine: (c.engine === 'codex' || c.engine === 'claude' || c.engine === 'gemini') ? c.engine : 'claude',
                        });
                      }}>
                        <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M8 7h8M8 11h6"/></svg>
                        <span>{t('main.menuLaneHarness')}</span>
                      </button>
                    )}
                    {switchVisible && <button aria-haspopup="dialog" onClick={e=>{
                      e.currentTarget.closest('details')?.removeAttribute('open'); setSwitchChat(c.id);
                    }}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg><span>{t('main.menuSwitchEngine')}</span></button>}
                    {switchVisible && c.nativeId && <button aria-haspopup="dialog" onClick={e=>{
                      e.currentTarget.closest('details')?.removeAttribute('open'); setRotateChat(c.id);
                    }}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg><span>{t('main.menuRotateSession')}</span></button>}
                    {c && !c.executionHostId && <button aria-haspopup="dialog" onClick={e=>{
                      e.currentTarget.closest('details')?.removeAttribute('open'); setAuditChat(c.id);
                    }}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/><path d="m8 11 2 2 4-4"/></svg><span>{t('main.menuSidecarAudit')}</span></button>}
                    <button className="header-overflow-action" onClick={() => openResults()}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="3" width="16" height="18" rx="3"/><path d="m8 9 1.5 1.5L12 8m1 2h4M8 15h9"/></svg><span>{t('header.tasks')}</span></button>
                    {chats.length > 1 && <button className="header-overflow-split" onClick={() => {toggleSplit();document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></svg><span>{splitActive ? t('main.menuCloseSplit') : t('main.menuOpenSplit')}</span></button>}
                  </section>}
                  {c && <section className="chat-menu-section" aria-label={t('main.menuSectionChat')}>
                    <h3>{t('main.menuSectionChat')}</h3>
                    <button onClick={()=>{document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');rememberReading();setSavedHistoryView('messages');}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><span>{t('main.menuSavedMessages')}</span></button>
                    <button onClick={()=>{document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');rememberReading();setSavedHistoryView('progress');}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8v4l3 2"/><circle cx="12" cy="12" r="9"/></svg><span>{t('main.menuSavedProgress')}</span></button>
                    <div className="compact-history-menu">
                      {!!headerTaskOptions.length && <label>{t('main.taskFilterAria')}<select className="task-picker menu-task-picker" aria-label={t('main.taskFilterAria')} value={taskSelection} onChange={e=>selectTask(e.target.value)}>
                        <option value="">{t('main.allTasksOption')}</option>{headerTaskOptions.map((item:any)=><option key={item.id} value={item.id}>{item.title || t('main.taskFallback')}</option>)}
                      </select></label>}
                    </div>
                    <div className="chat-menu-pair"><button onClick={()=>jump('task')}>{t('main.menuJumpTask')}</button><button title={nativeReady&&nativeHistoryState.latestAnswerId?t('main.menuJumpResultNativeTitle'):t('main.menuJumpResultWebTitle')} onClick={()=>jump('result')}>{t('main.menuJumpResult')}</button></div>
                    <button disabled={!readReceipts.unreadCount || readReceipts.busy} title={t('main.menuMarkAllReadTitle')} onClick={()=>void readReceipts.markAllRead()}>
                      <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m2 12 5 5L18 6"/><path d="m7 12 5 5L22 7"/></svg>
                      <span>{readReceipts.unreadCount?t('main.menuMarkCountRead', { count: readReceipts.unreadCount }):t('main.menuAllRead')}</span></button>
                    {!!readReceipts.heldCount && <button disabled={readReceipts.busy} onClick={()=>{if(window.confirm(t('main.menuClearRemindersConfirm', { count: readReceipts.heldCount })))void readReceipts.markAllRead(true);}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span>{t('main.menuClearReminders', { count: readReceipts.heldCount })}</span></button>}
                    {readReceipts.error && <small className="menu-read-note" role="status">{readReceipts.error}</small>}
                    <button aria-haspopup="dialog" onClick={()=>{document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');setEventLogOpen(true);}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg><span>{t('eventLog.menuLabel')}</span></button>
                    <button aria-haspopup="dialog" onClick={()=>{document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');setLimitsDialogOpen(true);}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg><span>{t('taskLimitsDialog.menuLabel')}</span></button>
                    <button aria-label={c.pinned?t('main.menuUnpinChat'):t('main.menuPinChat')} aria-pressed={!!c.pinned}
                      onClick={()=>void post('/conversations/'+c.id+'/presentation',{pinned:!c.pinned}).then(refresh).catch(e=>setError(e.message))}>
                      <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill={c.pinned?'currentColor':'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
                      <span>{c.pinned?t('main.menuPinnedToggle'):t('main.menuPinChat')}</span></button>
                  </section>}
                  <section className="chat-menu-section" aria-label={t('main.menuSectionView')}>
                    <h3>{t('main.menuViewHeading')}</h3>
                    <ChatMode mode={chatMode} onChange={setChatMode}/>
                    <LanguageSwitcher className="chat-menu-language" />
                    <label className="check switch-row"><span>{t('main.menuFullWidth')}</span><input type="checkbox" role="switch" checked={wide} onChange={e=>setWide(e.target.checked)}/></label>
                    {c && <label className="check switch-row"><span>{t('main.menuCollapseStages')}</span><input type="checkbox" role="switch" checked={collapseProgress} onChange={e=>setCollapseProgress(e.target.checked)}/></label>}
                  </section>
                  {c && <section className="chat-menu-section" aria-label={t('main.menuSectionService')}>
                    <h3>{t('main.menuSectionService')}</h3>
                    <SaveRequest key={'save:'+c.id} chat={c.id} messages={detail?.messages} api={api} post={post} onRefresh={refresh}/>
                    {c.entity && <EntityDispatcher project={c.project} entity={c.entity} projects={catalog.projects || []} entities={catalog.entities || []} api={api} post={post} onChat={choose}/>}
                    {c.entity && <button onClick={()=>{document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');openProject(c.project,c.entity);}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg><span>{t('main.menuTerminalArchive')}</span></button>}
                    <button onClick={e=>{e.currentTarget.closest('.chat-actions-menu')?.removeAttribute('open');toggleActivity(true);}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg><span>{t('diagnostics.title')}</span></button>
                    {(!online || connectionError) && <small className="connection-warning">{connectionErrorText(connectionError,networkState.phase) || t('main.connectingEvents')}</small>}
                    {c.retryAt && <small>{t('header.nextAccessCheck', { time: fmt.time(c.retryAt, false, '') })}</small>}
                  </section>}
                  <button className="menu-new-chat" aria-label={t('sidebar.newChat')} onClick={()=>{document.querySelector('.chat-actions-menu[open]')?.removeAttribute('open');setEntity('');setTitle('');setCreating(true);setError('');}}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12h14"/></svg><span>{t('sidebar.newChat')}</span></button>
                </div>
              </details>
            </div>
          </header>
        )}
        <div className="workspace-stage">
        {c && currentSession && switchVisible && !activeEntity && switchChat === c.id &&
          <SwitchEngineDialog key={c.id} chatId={c.id} revision={currentSession.controlRevision} get={api} post={post} newId={newId}
            deniedReason={switchDenied}
            onResult={acceptSwitch} onClose={()=>setSwitchChat(id=>id===c.id?'':id)}/>}
        {c && currentSession && switchVisible && c.nativeId && !activeEntity && rotateChat === c.id &&
          <RotateSessionDialog key={'rotate:'+c.id} chatId={c.id} get={api} post={post}
            onResult={acceptSwitch} onClose={()=>setRotateChat(id=>id===c.id?'':id)}/>}
        {c && !c.executionHostId && !activeEntity && auditChat === c.id &&
          <AuditLaunchDialog key={'audit:'+c.id} chatId={c.id} currentEngine={c.engine} currentModel={c.model} currentCwd={detail?.conversation?.cwd}
            profiles={catalog.profiles || []} get={api} post={post}
            onStarted={() => void refresh()}
            onClose={()=>setAuditChat(id=>id===c.id?'':id)}/>}
        {c && !activeEntity && <SessionStatus key={'session-status:'+c.id} chat={c} api={api} post={post} openRequest={sessionOpenRequest} bannerVisible={statusBannerVisible} onDismissBanner={headerStatusBanner?.hasBanner ? () => dismissStatusBanner(c.id, headerStatusBanner.key) : undefined} onObservation={acceptCurrentObservation} onResume={()=>void action('resume')} onRunScheduledNow={runScheduledNow} runningScheduledNow={runningScheduledNow} onStop={()=>void action('stop')} onChanged={refresh} onOpenChat={choose} resumeAllowed={!!resumeExecutable} resumeReason={continuation?.description || scopedCapability('resume').reason} resuming={resuming} onTasks={()=>openResults()} onQuestion={()=>{setEventLogOpen(true);}}/>}
        {storageUnavailable && <div role="status" className="alert storage-warning">{t('app.storageWarning')}</div>}
        {error && (
          <div role="alert" className="alert">
            <span><ConnectionErrorText message={error}/></span>
            <button onClick={() => setError("")}>×</button>
          </div>
        )}
        {c && resumeFailure?.review && <ResumeBlockerFeedback chat={c} feedback={resumeFailure} onInspect={blocker=>setWorkInspection({conversationId:c.id,nativeSessionId:c.nativeId!,blocker})} onDismiss={()=>setResumeFeedback(old=>({...old,[c.id]:{}}))} onOpenProject={c.project?()=>openProject(c.project):undefined}/>}
        {c && workInspection?.conversationId===c.id && workInspection.nativeSessionId===c.nativeId && <WorkInspection key={c.id+':'+c.nativeId} chat={c} expected={workInspection.blocker} api={api} onClose={()=>setWorkInspection(null)} onObserved={(fresh: any)=>{
          if(selectedRef.current!==fresh.id)return;
          setChats(old=>currentChatSnapshots(old,fresh));
          setResumeFeedback(old=>({...old,[fresh.id]:{}}));
        }}/>}
        {!c ? (
          selected ? (
            <section className="chat-loading" aria-busy={!detailError} aria-label={t('main.loadingSelectedChatAria')}>
              <div role={detailError ? 'alert' : 'status'}>
                <p>{detailError ? <ConnectionErrorText message={detailError}/> : t('main.loadingMessages')}</p>
                {detailError && <button onClick={() => {setDetailError(''); refreshQueue.current?.request({detail:true}, true);}}>{t('main.retryLoad')}</button>}
                {detailError&&historyWindow.current.direction!=='task'&&(historyWindow.current.anchorId||historyWindow.current.anchorTaskId)&&<button onClick={()=>{
                  historyWindow.current=tailWindow();scrollFollow.current=true;readingRestore.current=selected+':'+taskSelection;
                  setDetailError('');refreshQueue.current?.request({detail:true},true);
                }}>{t('main.openLatestMessages')}</button>}
              </div>
            </section>
          ) : activeProject ? (
            <ProjectOverview
              key={activeProject.id + "/" + focusEntity}
              project={activeProject}
              folders={catalog.projectFolders || []}
              onFoldersChanged={refreshCatalog}
              onProjectChanged={()=>refreshQueue.current?.request({catalog:true},true)}
              entity={activeEntity}
              chats={chats}
              workSummary={workSummary}
              insights={insights}
              chatMode={chatMode}
              setChatMode={setChatMode}
              focusEntry={focusEntry}
              clearFocusEntry={() => setFocusEntry(null)}
              openInsight={openInsight}
              renderQuestion={renderQuestion}
              navigation={navigation}
              uiUpdateAction={<>{monitorButton}{uiUpdateChip}</>}
              recent={null}
              widthControl={widthControl}
              wide={wide}
              onWideChange={setWide}
              onProjectOverview={() => openProject(activeProject.id)}
              api={api}
              post={post}
              onOpen={openEntity}
              onChat={choose}
              onEntity={visitEntity}
              newId={newId}
              onCreated={(e: any, warning: string) => {
                refreshQueue.current?.request({ catalog: true }, true);
                openProject(e.project, e.entity);
                if (warning) setError(warning);
              }}
            />
          ) : (
            <div className="home-workspace">
              <SessionOverview
                projects={catalog.projects || []}
                entities={catalog.entities || []}
                chats={chats}
                workSummary={workSummary}
                onChat={choose}
                onSplitChat={openSplitChat}
                onProject={openProject}
                onEntity={visitEntity}
                onNew={() => {
                  setEntity("");
                  setTitle("");
                  setCreating(true);
                }}
              />
            </div>
          )
        ) : (
          <div className={'chat-body' + (splitActive ? ' split-active split-mobile-' + splitMobilePane : '')}>
            {splitActive && splitChat && (
              <div className="split-mobile-switcher" role="tablist" aria-label={t('main.splitMobileSwitcherAria')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={splitMobilePane === 'primary'}
                  className={splitMobilePane === 'primary' ? 'active' : ''}
                  onClick={() => setSplitMobilePane('primary')}
                >
                  {c.title}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={splitMobilePane === 'secondary'}
                  className={splitMobilePane === 'secondary' ? 'active' : ''}
                  onClick={() => setSplitMobilePane('secondary')}
                >
                  {splitChat.title}
                </button>
                <button
                  type="button"
                  className="split-mobile-close"
                  aria-label={t('main.closeSplitAria')}
                  onClick={() => setSplitChatId("")}
                >
                  ×
                </button>
              </div>
            )}
            <ChatErrorBoundary paneLabel={c.title || t('main.primaryPaneFallback')} resetKey={c.id} render={() => (
            <div className="conversation-column primary-pane">
              <div
                className="messages"
                ref={attachScroller}
                tabIndex={0}
                onWheel={() => {
                  scrollInputAt.current = Date.now();
                }}
                onPointerDown={(event) => {
                  if(event.target===event.currentTarget)scrollInputAt.current = Date.now();
                }}
                onTouchStart={() => {
                  scrollInputAt.current = Date.now();
                }}
                onKeyDown={(e) => {
                  if (
                    [
                      "ArrowUp",
                      "ArrowDown",
                      "PageUp",
                      "PageDown",
                      "Home",
                      "End",
                      " ",
                    ].includes(e.key)
                  )
                    scrollInputAt.current = Date.now();
                }}
                onScroll={() => {
                  const e = scroller.current!;
                  const bottom =
                    e.scrollHeight - e.scrollTop - e.clientHeight <= 2;
                  const top = e.scrollTop <= 60;
                  if (Date.now() - scrollInputAt.current < 1500) {
                    scrollFollow.current = bottom&&!detail.hasNewer;
                    // Reaching the visible boundary is a request to continue
                    // reading. Fetch the adjacent bounded page, keeping its
                    // overlapping anchor; only the actual tail resumes follow.
                    if(bottom && !taskSelection && !focusEntry && !historyContext && !savedHistoryView &&
                        (detail.hasNewer || historyWindow.current.direction!=='tail')) {
                      void moveHistory(detail.hasNewer?'after':'tail');
                      return;
                    }
                    if(top && effectiveDetail?.hasMore && !loadingHistory && !focusEntry && !historyContext && !savedHistoryView) {
                      void moveHistory('before');
                      return;
                    }
                  }
                  if(!scrollFollow.current&&historyWindow.current.direction==='tail'&&detail.messages?.length) {
                    const middle=detail.messages[Math.floor(detail.messages.length/2)];
                    historyWindow.current={direction:'around',anchor:middle.position};
                  }
                  rememberReading();
                }}
              >
                <div className="message-inner">
                  {taskSelection && <div className="task-filter-notice" role="status" tabIndex={-1}>
                    <span>{t('messages.taskFilterNotice', { title: headerTaskOptions.find((task: any) => task.id === taskSelection)?.title || t('messages.taskFilterFallback') })}</span>
                    <button onClick={() => selectTask("")}>{t('messages.showAllConversation')}</button>
                  </div>}
                  {focusEntry?.text && (
                    <article className="result-card history-jump">
                      <button onClick={() => setFocusEntry(null)}>
                        {t('messages.closeFoundMessage')}
                      </button>
                      <SearchMessageSource item={focusEntry}/>
                      <ChatMarkdown text={focusEntry.text} userText={focusEntry.role === 'user'} />
                    </article>
                  )}
                  {effectiveDetail?.hasMore && (
                    <button
                      className="older-messages"
                      disabled={loadingHistory}
                      onClick={() => void moveHistory('before')}
                    >
                      {loadingHistory
                        ? t('common.loading')
                        : t('messages.loadOlder')}
                    </button>
                  )}
                  {!taskSelection && <HistoryArchives key={'archives:'+c.id} project={c.project} api={api} expanded={!c.nativeId && !detail.messages?.length && !detail.hasMore}
                    scroller={scroller} onNavigate={()=>{scrollFollow.current=false;}}/>}
                  {!currentBoundHistory && !detail.hasMore && !taskSelection && (
                    <ChatHistory
                      key={"native-history:" + c.id}
                      chat={c}
                      projectName={catalog.projects?.find((p: any) => p.id === c.project)?.name || ""}
                      projects={catalog.projects || []}
                      directory={catalog.directory || []}
                      initialPage={nativePrefetch}
                      revision={currentSession?.history?.revision || currentSession?.revision || ''}
                      api={api}
                      scroller={scroller}
                      restoreTarget={readLocal("aw-reading-"+c.id+":", {}).anchor?.startsWith("native:") ? readLocal("aw-reading-"+c.id+":",{}).anchor : ""}
                      onChanged={setNativeHistoryState}
                      beforeOlder={() => {
                        scrollFollow.current = false;
                      }}
                    />
                  )}
                  {taskSelection && !timeline.length && (
                    <p className="muted">
                      {loadingHistory ? t('common.loading') : t('main.noMessagesForTask')}
                    </p>
                  )}
                  {context.partial && <details className="muted"><summary>{t('main.partialIndexSummary')}</summary>{t('main.partialIndexBody')}</details>}
                  {context.warning && !(c.executionHostId && context.warning === 'Authorship for some replies is not yet confirmed by native history.') && <p className="muted">{context.warning}</p>}
                  {currentBoundHistory && timeline.length>0 && <h3>{t('main.savedWebChatHeading')}</h3>}
                  {(!currentBoundHistory || !prioritizeTail || contentReady===selected) && renderedTimeline}
                  {!taskSelection && (
                    <GeminiEphemeralProgress
                      chat={c}
                      detail={detail}
                      timeline={timeline}
                      currentActivity={currentActivity}
                      clock={executionClock}
                    />
                  )}
                  {detail.hasNewer && <div className="history-controls">
                    <button disabled={loadingHistory} onClick={()=>void moveHistory('after')}>{loadingHistory?t('common.loading'):t('main.nextMessages')}</button>
                    <button disabled={loadingHistory} onClick={()=>void moveHistory('tail')}>{t('main.toLatestMessages')}</button>
                  </div>}
                  {detail.activity
                    .filter(
                      (a: any) =>
                        a.type === "question" &&
                        detail.pendingRequests?.includes(a.body.requestId),
                    )
                    .map((a: any) => (
                      <Question
                        key={a.seq}
                        activity={a}
                        conversationId={c.id}
                        post={post}
                        onDone={refresh}
                        onError={setError}
                      />
                    ))}
                  {currentBoundHistory && <section className="current-run-history" aria-label={currentExternalRun?t('main.currentRunHistory'):t('main.selectedSessionHistory')}>
                    <h3>{currentExternalRun?t('main.currentRunHistory'):t('main.selectedSessionHistory')}</h3>
                    <ChatHistory key={'current-native-history:'+c.id} chat={c} terminal
                      projectName={catalog.projects?.find((p: any) => p.id === c.project)?.name || ""}
                      projects={catalog.projects || []}
                      directory={catalog.directory || []}
                      terminalLabel={currentExternalRun?t('main.runTerminalLabel'):t('main.selectedSessionHistory')}
                      initialPage={nativePrefetch}
                      deferLeading={prioritizeTail && contentReady!==selected}
                      revision={currentSession?.history?.revision || currentSession?.revision || ''}
                      api={api} scroller={scroller}
                      restoreTarget={readLocal('aw-reading-'+c.id+':',{}).anchor?.startsWith('native:')?readLocal('aw-reading-'+c.id+':',{}).anchor:''}
                      onChanged={(state:any)=>{
                        setNativeHistoryState(state);
                        if(scrollFollow.current && state.chat===selectedRef.current)requestAnimationFrame(()=>{
                          if(scrollFollow.current && state.chat===selectedRef.current && scroller.current)scroller.current.scrollTop=scroller.current.scrollHeight;
                        });
                      }}
                      beforeOlder={()=>{scrollFollow.current=false;}}/>
                  </section>}
                  <PendingInputsSection
                    pendingInputs={pendingInputs}
                    chatId={c.id}
                    messages={detail.messages || []}
                    hiddenPendingIds={hiddenPendingIds}
                    onHide={hidePendingInput}
                    onDiscard={discardPendingInput}
                    onRevealHidden={revealHiddenPendingInputs}
                  />
                </div>
              </div>
              <ScrollToBottomButton
                key={'stb:' + c.id}
                scrollerRef={scroller}
                hasNewer={Boolean(detail.hasNewer && !taskSelection && !historyContext && !savedHistoryView)}
                loading={loadingHistory}
                unreadCount={readReceipts.unreadCount}
                enableHotkey
                onScrollToBottom={scrollChatToBottom}
              />
              <div className="composer-aux-stack">
                <ActiveRequestBar
                  key={'reqbar:' + c.id}
                  chat={c}
                  activity={currentActivity}
                  phase={networkState.phase}
                  execution={detail.execution}
                  serverNow={detail.serverNow}
                  clock={executionClock}
                  messages={detail.messages || []}
                  authors={context.messages}
                  activeOwnerRequest={detail.activeOwnerRequest ?? null}
                  onJumpToMessage={(mid) => void jumpToMessage(mid)}
                  pendingSnapshot={detail.pendingInputs}
                  revision={JSON.stringify([detail.messageRevision, c.updatedAt, detail.pendingRequests])}
                  api={api}
                  post={post}
                  onCancelled={() => refreshQueue.current?.request({list: true, detail: true}, true)}
                />
                {readReceipts.error && readReceipts.unreadCount > 0 && (
                  <div className="read-receipt-banner" role="status">
                    <span>{readReceipts.error}</span>
                    <button type="button" disabled={readReceipts.busy} onClick={() => void readReceipts.markAllRead()}>
                      {t('main.menuMarkCountRead', { count: readReceipts.unreadCount })}
                    </button>
                  </div>
                )}
                <BlockedChildDecisionsBar lane={primarySession.boundCurrentSession?.laneView}
                  project={c.project} post={post} onOpen={choose}
                  onRefresh={() => refreshQueue.current?.request({list:true,detail:true},true)} />
              </div>
              <ChatComposer
                chatId={c.id}
                chatTitle={c.title}
                subscribeDraft={subscribeDraft}
                getDraft={getDraft}
                files={files}
                recipient={recipient}
                sendMode={sendMode}
                continuationMode={continuationMode}
                interruptsActiveTurn={c.status === 'running' && c.engine !== 'codex'}
                steersActiveTurn={c.status === 'running' && c.engine === 'codex'}
                uploading={uploading}
                sending={sending}
                pasteHintVisible={pasteHintChat === c.id}
                currentExternalRun={currentExternalRun}
                primaryActionReason={primaryAction.reason}
                sendAllowed={sendCapability.allowed}
                sendDeniedReason={sendCapability.reason}
                hasCurrentSession={!!currentSession}
                {...blockingComposerProps(primarySession.blockingIncomingWork, choose)}
                onRotateSession={switchVisible && c.nativeId ? () => setRotateChat(c.id) : undefined}
                limits={limits}
                entities={catalog.entities}
                projects={catalog.projects || []}
                onEditDraft={editDraft}
                onEditFiles={editFiles}
                onRemoveFile={removeFile}
                onUpload={upload}
                onCancelUploads={() => cancelUploads(selected)}
                onRecipientChange={setRecipient}
                onSendModeChange={setSendMode}
                onContinuationModeChange={setContinuationMode}
                onSend={send}
                onDismissPasteHint={() => setPasteHintChat('')}
                onShowPasteHint={() => setPasteHintChat(c.id)}
                isSelectedChat={(targetId) => selectedRef.current === targetId}
              />
              <SelectionQuote
                key={'selection-quote:'+c.id}
                root={scroller}
                onQuote={appendContext}
              />
            </div>
            )} />
            {splitActive && splitChat && (
              <ChatErrorBoundary paneLabel={splitChat.title || t('main.secondaryPaneFallback')} resetKey={splitChat.id}>
              <SplitPane
                key={'split:' + splitChat.id}
                chatId={splitChat.id}
                primaryChatId={c.id}
                chats={splitPaneChats}
                projects={catalog.projects || []}
                directory={catalog.directory || []}
                insightsItems={insights.items}
                networkReady={networkState.phase === 'ready'}
                networkPhase={networkState.phase}
                readRecoveryEpoch={readRecoveryEpoch}
                paneVisible={!window.matchMedia('(max-width:900px)').matches || splitMobilePane === 'secondary'}
                api={api}
                post={post}
                newId={newId}
                onSelectSecond={handleSplitSelectSecond}
                onPromoteToPrimary={swapSplitPanes}
                onOpenProgress={(id: string) => {
                  pendingEventLogChat.current = id;
                  swapSplitPanes(id);
                }}
                onClose={handleSplitClose}
              />
              </ChatErrorBoundary>
            )}
            {filesOpen && <RightPanelResize />}
            {filesOpen && c && (
              <TasksDrawer
                docked
                taskId={taskSelection || ""}
                activeFilterTaskId={taskSelection || ""}
                taskSnapshot={taskData.chat === c.id ? taskData : null}
                chatSnapshot={c}
                onJumpToTask={(tid: string, originMessageId?: string) => void jumpToTask(tid, originMessageId)}
                onFilterTask={(tid: string) => void filterChatByTask(tid)}
                onDetailTaskChange={setDetailTaskId}
                onLoadMoreCompleted={() => void loadMoreCompletedTasks()}
                loadingMoreCompleted={loadingMoreCompleted}
                onTaskRefresh={refreshTasks}
                key={c.id}
                scope={{ chat: c.id }}
                api={api}
                post={post}
                insights={insights}
                onClose={() => {
                  setRightPanel(null);
                  document.querySelector<HTMLElement>(".results-toggle")?.focus({preventScroll:true});
                }}
              />
            )}
          </div>
        )}
        </div>
        {eventLogOpen && c && (
          <ChatEventLogDialog
            {...progressFeed}
            chatId={c.id}
            context={context}
            onClose={() => setEventLogOpen(false)}
          />
        )}
        {limitsDialogOpen && c && (() => {
          const liveActiveId = typeof c.activeTaskId === 'string' && c.activeTaskId ? c.activeTaskId : null;
          const snapshotReady = taskData.chat === c.id && taskData.ready;
          const snapshotActiveId = snapshotReady
            ? (typeof taskData.active === 'string' && taskData.active ? taskData.active : null)
            : undefined;
          const hasConflict = snapshotActiveId !== undefined && snapshotActiveId !== liveActiveId;
          const confirmedActiveId = hasConflict ? null : liveActiveId;
          const activeTaskForLimits = confirmedActiveId
            ? (detail?.activeTask?.id === confirmedActiveId ? detail.activeTask : null) ||
              (snapshotReady ? taskData.tasks.find((item: any) => item.id === confirmedActiveId) || null : null)
            : null;
          return (
            <TaskLimitsDialog
              chatId={c.id}
              activeTaskId={confirmedActiveId}
              task={activeTaskForLimits}
              api={api}
              post={post}
              onSaved={() => {
                refreshTasks();
                refresh();
              }}
              onClose={() => setLimitsDialogOpen(false)}
            />
          );
        })()}
        {historyContext && <SearchContext key={historyContext.searchDocumentId} item={historyContext} api={api} projects={catalog.projects || []} onReturn={()=>{setHistoryContext(null);setHistorySearch(true);}} onConversation={()=>{setHistoryContext(null);setHistorySearch(false);}}/>}
        {savedHistoryView && c && <section className="history-context-shell" aria-label={t('main.savedHistoryShellAria')}>
          <header><h1>{t('main.savedHistoryHeading', { title: c.title })}</h1><button onClick={()=>setSavedHistoryView(null)}>{t('main.backToConversation')}</button></header>
          <div className="history-context-scroll"><ConversationHistoryView chat={c.id} view={savedHistoryView} task={taskSelection} api={api}/></div>
          <footer><button className="primary" onClick={()=>setSavedHistoryView(null)}>{t('main.backToConversation')}</button></footer>
        </section>}
      </main>
      {activityOpen && c && (
        <Diagnostics
          activity={activity}
          error={error}
          onClose={() => toggleActivity(false)}
        />
      )}
      {quickSwitch && (
        <QuickSwitch
          projects={catalog.projects || []}
          chats={chats}
          onEntity={visitEntity}
          onChat={choose}
          onClose={() => setQuickSwitch(false)}
        />
      )}
      {historySearch && (
        <HistorySearch
          hidden={!!historyContext}
          api={api}
          projects={catalog.projects || []}
          onOpen={openInsight}
          onClose={() => {
            setHistorySearch(false);
            const el = historySearchTrigger.current;
            historySearchTrigger.current = null;
            if (el?.isConnected) requestAnimationFrame(() => { if (el.isConnected) el.focus({preventScroll: true}); });
          }}
        />
      )}
      {foldersModalOpen && (
        <ProjectFoldersModal
          folders={catalog.projectFolders || []}
          projects={catalog.projects || []}
          catalogVersion={catalogVersion}
          api={api}
          post={post}
          onFoldersChanged={refreshCatalog}
          onClose={closeFoldersModal}
          opener={foldersModalOpener.current}
        />
      )}
      {connectionsOpen && (
        <ModelConnections
          connections={catalog.connections || []}
          post={post}
          onClose={() => setConnectionsOpen(false)}
          onChange={() =>
            refreshQueue.current?.request({ catalog: true }, true)
          }
        />
      )}
      {settings && c && (
        <Settings
          key={c.id}
          chat={c}
          projectName={catalog.projects?.find((p: any) => p.id === c.project)?.name || ''}
          profiles={settingsProfiles}
          settingsView={displayedSettings}
          geminiSettings={detail?.geminiSettings}
          initialSection={settingsSection}
          get={api}
          post={post}
          onSavedSettings={(saved: any) => acceptSavedSettings(c.id, saved)}
          onClose={() => {
            setSettings(false);
            void refresh();
          }}
        />
      )}
      {creating && (
        <NewChatModal
          entity={entity}
          title={title}
          setTitle={setTitle}
          setEntity={setEntity}
          catalog={catalog}
          engine={engine}
          setEngine={setEngine}
          setModel={setModel}
          openEntity={openEntity}
          setProfile={setProfile}
          setError={setError}
          openingChat={openingChat}
          profile={profile}
          available={available}
          setCreationEffort={setCreationEffort}
          setLaunchCheck={setLaunchCheck}
          setLaunchNotice={setLaunchNotice}
          model={model}
          creationEffort={creationEffort}
          creationSelection={creationSelection}
          setCreationSelection={setCreationSelection}
          creationCatalog={creationCatalog}
          setCreationCatalog={setCreationCatalog}
          api={api}
          creationProfiles={creationProfiles}
          launchNotice={launchNotice}
          launchCheck={launchCheck}
          error={error}
          create={create}
          onClose={() => setCreating(false)}
        />
      )}
      {globalHarnessOpen && (
        <HarnessScopeDialog
          scope="global"
          api={api}
          onClose={() => setGlobalHarnessOpen(false)}
        />
      )}
      {laneHarnessTarget && (
        <HarnessScopeDialog
          key={laneHarnessTarget.entityId}
          scope="lane"
          projectId={laneHarnessTarget.projectId}
          entityId={laneHarnessTarget.entityId}
          title={laneHarnessTarget.title}
          conversationId={laneHarnessTarget.conversationId}
          defaultEngine={laneHarnessTarget.defaultEngine}
          api={api}
          onClose={() => setLaneHarnessTarget(null)}
        />
      )}
    </div>
    </DocumentScope.Provider>
    </ActivityProvider>
  );
}
const initialSearchParams = new URLSearchParams(location.search);
const initialPreviewParam = initialSearchParams.get('preview');
// P1-5: Lock preview frames synchronously BEFORE any async locale boot or render.
if (initialPreviewParam !== null) lockPreviewFrames(initialPreviewParam);
else {
  const selected = browserStorage.getItem('aw-selected');
  if (selected) connection.prefetchChat('/api' + messageWindowRoute(selected, savedMessageWindow(
    readLocal('aw-reading-' + selected + ':', readLocal('aw-reading-' + selected, {})))));
  // Start the same health probe before React's first shell commit. ConnectionGate
  // joins this promise and remains the sole readiness boundary for the UI.
  void connection.connect();
}
// P1-1 & P1-5: Load stored non-English locale in parallel with connect/prefetch;
// standalone preview stays autonomous without waiting for /api/health.
void bootstrapLocale().then((initialLocaleState) => {
  const rootEl = document.getElementById("root")!;
  const isPreview = initialSearchParams.has('preview');
  createRoot(rootEl).render(
    <I18nProvider initial={initialLocaleState}>
      <LocaleLoadBanner />
      {isPreview ? (
        <FilePreviewPage
          id={initialSearchParams.get('preview') || ''}
          name={initialSearchParams.get('name') || undefined}
        />
      ) : (
        <FilePreviewProvider>
          <DocumentPreviewProvider api={api}>
            <HelpProvider>
              <ConnectionGate>
                <CapacityProvider>
                  <ImagePreviewProvider>
                    <App />
                  </ImagePreviewProvider>
                </CapacityProvider>
              </ConnectionGate>
            </HelpProvider>
          </DocumentPreviewProvider>
        </FilePreviewProvider>
      )}
    </I18nProvider>,
  );
});

