import type http from 'node:http';
import type {Config} from './config.ts';
import type {Store, MessageMetadata} from './store.ts';
import type {WorkspaceMail, Work} from './workspace-mail.ts';
import type {OwnerTasks} from './owner-tasks.ts';
import type {WorkspaceInsights} from './workspace-insights.ts';
import type {Dispatcher} from './dispatcher.ts';
import type {Capacity} from './capacity.ts';
import type {AccountResets} from './account-resets.ts';
import type {QuotaRefresh} from './quota-refresh.ts';
import type {BackupScheduler} from './backup-scheduler.ts';
import type {OwnerStopStore} from './owner-stop-store.ts';
import type {ProjectCatalog} from './catalog.ts';
import type {GeminiCliCatalogReader} from './gemini-cli-catalog.ts';
import type {LiveModelCatalogService} from './live-model-catalog.ts';
import type {EngineAutoUpdater} from './engine-auto-update.ts';
import type {SidecarAuditService} from './sidecar-audit.ts';
import type {WorkerPoolService} from './worker-pool.ts';
import type {ChatDeltaCache} from './chat-delta.ts';
import type {StreamingDeltaCoalescer} from './streaming-delta-coalescer.ts';
import type {NativeBootstrap} from './harness-workflow/native-bootstrap.ts';
import type {NetworkRecovery} from './network-recovery.ts';
import type {ReadQueue} from './read-queue.ts';
import type {ManagerStorageLocks} from './store-lock.ts';
import type {LaneRuntime} from './lane-runtime.ts';
import type {NativeQuestion} from './manager-types.ts';
import type {ActivitySnapshot} from './activity-projection.ts';
import type {RunSnapshot} from './entity-session.ts';
import type {ExternalProcessSample} from './external-session-observer.ts';
import type {ProjectRootReadScope} from './harness-runtime/project-manifest.ts';
import type {CurrentSessionObservation} from './current-session.ts';
import type {DrainMember} from './service-lifecycle.ts';
import type {CodexAgent} from './codex.ts';
import type {Agent, Conversation, Engine, EntitySpec, ExecutionBinding, Message, Profile} from './types.ts';
import type {PermissionPreview, SessionReadSnapshot} from './manager-session-projection.ts';
import type {ShutdownFailure} from './manager-shutdown.ts';

export interface ManagerRuntimeState {
  shuttingDown: boolean;
  shutdownFailure: ShutdownFailure | null;
  identityPublishing: boolean;
  backupRunning: boolean;
  handoverFrozen: boolean;
  activeStorageOps?: number;
  activeSettingsOps?: number;
  summaryListVersion: number;
  summaryListCache: {version: number; at: number; value: any[]} | null;
  notificationSeq: number;
}

export interface WorkspaceDispatch {
  accountChoice: (c: Conversation, background: boolean) => any;
  workspaceMode: (spec: Pick<EntitySpec, 'project' | 'entity'> & {id?: string; entityId?: string | null}) => string;
  workspaceBlocked: (c: Conversation, m: Message) => boolean;
  dispatchHeld: (c: Conversation, m?: Message) => boolean;
  workspaceConversation: (spec: EntitySpec, work?: Work) => Promise<Conversation>;
  assertCurrentEntity: (c: Conversation, readSpecs?: EntitySpec[]) => void;
  checkpointWorkspace: (id: string, explicitSettings?: boolean) => Promise<any>;
  incomingEnvironment: (
    c: Conversation,
    dispatching?: boolean,
    explicitManualWork?: boolean,
    ownChanging?: boolean,
  ) => any;
  incomingAdmission: (
    id: string,
    input?: Message,
    dispatching?: boolean,
    manualAction?: boolean,
    prior?: unknown,
    ownChanging?: boolean,
    accountSelection?: boolean,
  ) => any;
  nativeQuestionCurrent: (c: Conversation, r: NativeQuestion, allowRunning?: boolean) => boolean;
  workspaceTick: () => Promise<void>;
}

export interface SessionProjector {
  displayRunSnapshot: () => RunSnapshot;
  sessionReadSnapshot: (
    selected?: Conversation,
    knownSpec?: EntitySpec,
    projectRoots?: ProjectRootReadScope,
  ) => SessionReadSnapshot;
  currentSessionForSpec: (
    spec: EntitySpec,
    snapshot: RunSnapshot,
    fallback?: Conversation,
    read?: SessionReadSnapshot,
    options?: {ignoreOwnChanging?: boolean},
  ) => CurrentSessionObservation;
  personalSessionSpec: (c: Conversation) => EntitySpec;
  projectConversationSession: (
    c: Conversation,
    snapshot: RunSnapshot,
    options?: {ignoreOwnChanging?: boolean},
  ) => CurrentSessionObservation;
  chatSessionProjection: (c: Conversation) => {
    conversation: Conversation;
    currentSession: CurrentSessionObservation;
    attention: any;
    activity: any;
  };
  currentSessionForConversation: (
    c: Conversation,
    fresh?: boolean,
    preferValidReadCache?: boolean,
    options?: {ignoreOwnChanging?: boolean; observeExternalProcesses?: boolean},
  ) => Promise<CurrentSessionObservation>;
  currentSessionViews: (snapshot?: RunSnapshot, closed?: () => boolean) => Promise<any[]>;
  checkSettingLifecycle: (c: Conversation, data: any) => Promise<void>;
  continuationPermissions: (c: Conversation, current: CurrentSessionObservation) => PermissionPreview[];
  observeNativeSources: () => Promise<void>;
  closeNativeObservation: () => void;
  pendingNativeObservation: () => Promise<void> | null;
  semanticVersionFor?: (obs: CurrentSessionObservation) => number;
}

export interface AgentPool {
  ensureAgent: (
    id: string,
    ownerInputId?: string,
    options?: {refreshHarness?: boolean},
  ) => Promise<Agent>;
  createAgent: (id: string, ownerInputId?: string) => Promise<Agent>;
  closeIdleAgentsForEngine: (engine: Engine) => Promise<void>;
}

export interface TurnEngine {
  syncTurnModelSignatures: (chatId: string, turnId: string | null | undefined) => void;
  clearTurnTracking?: (chatId: string) => void;
  finish: (
    id: string,
    turn: any,
    timingIdentity?: ExecutionBinding,
    finishOptions?: {fromReconcile?: boolean},
  ) => Promise<void>;
  onEvent: (id: string, method: string, p: any, timingIdentity?: ExecutionBinding) => void;
  pump: (id: string, forceQuotaCheck?: boolean) => Promise<void>;
}

export interface AccountOps {
  prepareAccountBinding: (c: Conversation) => Promise<Partial<Conversation>>;
  applyAccountSelection: (
    c: Conversation,
    to: Profile,
    model: string,
    data: any,
    preservePool?: boolean,
  ) => Promise<void>;
  switchProfile: (id: string, targetId: string) => Promise<void>;
}

export interface Reconciler {
  recoveredOwnerContinuation: (c: Conversation, m: Message, turnId: string) => boolean;
  reconcile: (id: string, explicitOwner?: boolean, autoReadOnly?: boolean) => Promise<void>;
  reconcileOnStartup: () => void;
}

export interface ShutdownController {
  registeredDrainMembers: () => DrainMember[];
  shutdown: () => Promise<void>;
}

/**
 * Single typed composition context shared across all `src/manager-*.ts` domain
 * modules and route handlers. Eliminates 25-56 field callback bags, per-request
 * dependency object allocations, and all 6 circular lazy-getter closures.
 */
export interface ManagerContext {
  // Core configuration, stores & singleton services
  cfg: Config;
  observeExternalProcesses?: () => Promise<ExternalProcessSample>;
  managerEpoch: string;
  store: Store;
  workspaceMail: WorkspaceMail;
  ownerTasks: OwnerTasks;
  insights: WorkspaceInsights;
  dispatcher: Dispatcher;
  capacity: Capacity;
  accountResets: AccountResets;
  quotaRefresh: QuotaRefresh;
  backupScheduler: BackupScheduler;
  ownerStops: OwnerStopStore;
  projectCatalog: ProjectCatalog;
  geminiCliCatalog: GeminiCliCatalogReader;
  liveModelCatalog: LiveModelCatalogService;
  engineAutoUpdater?: EngineAutoUpdater;
  sidecarAudit?: SidecarAuditService;
  workerPool?: WorkerPoolService;
  chatDelta: ChatDeltaCache;
  streamingDeltas?: StreamingDeltaCoalescer;
  nativeBootstrap: NativeBootstrap | null;
  networkRecovery: NetworkRecovery;
  lanes: LaneRuntime;
  clients: Set<http.ServerResponse>;
  archiveListCache: Map<string, {rev: number; value: unknown}>;
  recentlyAnsweredRequests: Map<string, {conversationId: string; resultHash: string; at: number}>;
  historyReadQueue?: ReadQueue;
  managerLocks?: ManagerStorageLocks | null;

  // Mutable manager runtime flags & caches
  state: ManagerRuntimeState;

  // Shared manager operations
  body: (req: http.IncomingMessage) => Promise<any>;
  readProjection: <T>(project: () => T) => T;
  notify: (id: string, list?: boolean, catalog?: boolean) => void;
  notifyModelCatalog?: () => void;
  notifyInsights: () => void;
  event: (id: string, type: string, title: string, value?: any) => void;
  patch: (id: string, value: Partial<Conversation>, ownerResume?: boolean) => void;
  holdNativeWriter: (id: string, error: {message?: string; conflictKey?: string; runId?: string; locks?: readonly string[]}) => void;
  assertNotChanging: (id: string) => void;
  entitySpec: (
    c: Pick<Conversation, 'project' | 'entity'> & {entityId?: string | null; id?: string},
  ) => EntitySpec | undefined;
  conversationProfile: (c: Conversation) => Profile | undefined;
  isProjectStopped: (c: Pick<Conversation, 'id' | 'project'>) => boolean;
  continuationStopSnapshot: (c: Conversation, explicitManualWork?: boolean) => any;
  continuationStopRevision: (c: Conversation) => string | null;
  resumeExecutionBlocker: (
    c: Conversation,
    options?: {ownPreparation?: boolean; allowWaitingRun?: boolean; ignoreWorkIds?: ReadonlySet<string>},
  ) => any;
  laneStopDecision: (
    c: Conversation,
    explicitManualWork?: boolean,
    precomputedBlocker?: any,
    options?: {ownPreparation?: boolean},
  ) => any;
  ownerControlCommand: (c: Conversation, action: 'stop' | 'resume') => any;
  checkedOwnerControl: <T extends {status: string}>(result: T) => T;
  submitWorkspaceWork: (
    from: string,
    input: Parameters<WorkspaceMail['submit']>[1],
  ) => ReturnType<WorkspaceMail['submit']>;
  publicActivity: (c: Conversation, snapshot?: ActivitySnapshot) => {attention: any; activity: any};
  maintenanceInputPending: (c: Conversation) => boolean;
  accountSelectionPendingInput: (c: Conversation) => MessageMetadata | undefined;
  isExplicitlyAdmittedManualInput: (c: Conversation, input: Message) => boolean;
  setHandoverFrozen: (frozen: boolean) => void;
  onProjectStopped: (project: string) => void;
  onProfileSwitched: (chatId: string) => void;

  // Wired domain controllers (populated once during manager boot)
  dispatch: WorkspaceDispatch;
  sessions: SessionProjector;
  pool: AgentPool;
  turnEngine: TurnEngine;
  accountOps: AccountOps;
  reconciler: Reconciler;
  shutdown: ShutdownController;

  // Optional narrow seams for deterministic unit tests
  allProfiles?: () => Profile[];
  allEntities?: () => EntitySpec[];
  codexAgentClass?: typeof CodexAgent;
  schedulePump?: (id: string) => void;
}
