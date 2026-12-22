import {LaneRuntime} from '../src/lane-runtime.ts';
import type {
  AccountOps,
  AgentPool,
  ManagerContext,
  ManagerRuntimeState,
  Reconciler,
  SessionProjector,
  ShutdownController,
  TurnEngine,
  WorkspaceDispatch,
} from '../src/manager-context.ts';
import type {Conversation} from '../src/types.ts';

export interface TestManagerContextOverrides
  extends Omit<
    Partial<ManagerContext>,
    'state' | 'dispatch' | 'sessions' | 'pool' | 'turnEngine' | 'accountOps' | 'reconciler' | 'shutdown'
  > {
  state?: Partial<ManagerRuntimeState>;
  dispatch?: Partial<WorkspaceDispatch>;
  sessions?: Partial<SessionProjector>;
  pool?: Partial<AgentPool>;
  turnEngine?: Partial<TurnEngine>;
  accountOps?: Partial<AccountOps>;
  reconciler?: Partial<Reconciler>;
  shutdown?: Partial<ShutdownController>;
}

/**
 * Clean test builder for `ManagerContext` backed by a real `LaneRuntime`.
 * Tests pass only the specific services/overrides under test instead of
 * constructing 40-55 field callback bags.
 */
export function createTestManagerContext(overrides: TestManagerContextOverrides = {}): ManagerContext {
  const lanes = overrides.lanes ?? new LaneRuntime();
  const state: ManagerRuntimeState = {
    shuttingDown: false,
    shutdownFailure: null,
    identityPublishing: false,
    backupRunning: false,
    handoverFrozen: false,
    summaryListVersion: 0,
    summaryListCache: null,
    notificationSeq: 0,
    ...(overrides.state ?? {}),
  };
  const store = overrides.store as any;

  const dispatch: WorkspaceDispatch = {
    accountChoice: () => ({profile: null, reason: 'test'}),
    workspaceMode: () => 'auto',
    workspaceBlocked: () => false,
    dispatchHeld: () => false,
    workspaceConversation: async () => {
      throw Error('workspaceConversation not mocked');
    },
    assertCurrentEntity: () => {},
    checkpointWorkspace: async () => null,
    incomingEnvironment: () => ({revision: null, stopped: null, code: undefined}),
    incomingAdmission: () => ({allowed: true, eligibility: {code: 'READY'}}),
    nativeQuestionCurrent: () => false,
    workspaceTick: async () => {},
    ...(overrides.dispatch ?? {}),
  };

  const sessions: SessionProjector = {
    displayRunSnapshot: () => ({checkedAt: new Date().toISOString(), runs: [], error: ''} as any),
    sessionReadSnapshot: () => ({conversations: [], specs: [], projectRoots: {} as any}),
    currentSessionForSpec: () => ({} as any),
    personalSessionSpec: (c) => ({project: c.project, entity: c.entity || ''} as any),
    projectConversationSession: () => ({} as any),
    chatSessionProjection: (c: Conversation) => ({
      conversation: c,
      currentSession: null as any,
      attention: null,
      activity: null,
    }),
    currentSessionForConversation: async (c: Conversation) =>
      ({
        identity: {conversationId: c.id, engine: c.engine, nativeSessionId: c.nativeId || null},
        execution: {kind: 'saved', state: 'absent', reason: ''},
        ownership: {mode: 'saved', reason: ''},
      }) as any,
    currentSessionViews: async () => [],
    checkSettingLifecycle: async () => {},
    continuationPermissions: () => [],
    observeNativeSources: async () => {},
    closeNativeObservation: () => {},
    pendingNativeObservation: () => null,
    ...(overrides.sessions ?? {}),
  };

  const pool: AgentPool = {
    ensureAgent: async () => {
      throw Error('ensureAgent not mocked');
    },
    createAgent: async () => {
      throw Error('createAgent not mocked');
    },
    closeIdleAgentsForEngine: async () => {},
    ...(overrides.pool ?? {}),
  };

  const turnEngine: TurnEngine = {
    syncTurnModelSignatures: () => {},
    finish: async () => {},
    onEvent: () => {},
    pump: async () => {},
    ...(overrides.turnEngine ?? {}),
  };

  const accountOps: AccountOps = {
    prepareAccountBinding: async () => ({}),
    applyAccountSelection: async () => {},
    switchProfile: async () => {},
    ...(overrides.accountOps ?? {}),
  };

  const reconciler: Reconciler = {
    recoveredOwnerContinuation: () => false,
    reconcile: async () => {},
    reconcileOnStartup: () => {},
    ...(overrides.reconciler ?? {}),
  };

  const shutdown: ShutdownController = {
    registeredDrainMembers: () => [],
    shutdown: async () => {},
    ...(overrides.shutdown ?? {}),
  };

  const {
    state: _stateOverride,
    lanes: _lanesOverride,
    dispatch: _dispatchOverride,
    sessions: _sessionsOverride,
    pool: _poolOverride,
    turnEngine: _turnEngineOverride,
    accountOps: _accountOpsOverride,
    reconciler: _reconcilerOverride,
    shutdown: _shutdownOverride,
    ...restOverrides
  } = overrides;

  const ctx: ManagerContext = {
    cfg: ({work: '.', runtime: '.', projects: '.', userRoot: '.', cache: '.', kit: '.', testMode: true} as any),
    managerEpoch: 'test-epoch',
    store,
    workspaceMail: ({} as any),
    ownerTasks: ({} as any),
    insights: ({} as any),
    dispatcher: ({stopped: false, autoDispatchState: () => ({enabled: false, cutoffWorkRowId: 0, since: '', updatedAt: ''})} as any),
    capacity: ({account: () => ({windows: []})} as any),
    accountResets: ({busy: new Set(), accepting: true, list: () => []} as any),
    quotaRefresh: ({busy: new Set(), accepting: true, refresh: async () => false} as any),
    backupScheduler: ({busy: false} as any),
    ownerStops: ({project: () => null} as any),
    projectCatalog: ({value: {entities: [], projects: [], revision: 0, checkedAt: '', error: ''}, refresh: () => false} as any),
    geminiCliCatalog: ({} as any),
    liveModelCatalog: ({} as any),
    chatDelta: ({} as any),
    nativeBootstrap: null,
    networkRecovery: ({observe: () => null, forget: () => {}} as any),
    clients: new Set(),
    archiveListCache: new Map(),
    recentlyAnsweredRequests: new Map(),
    body: async () => ({}),
    readProjection: (fn) => fn(),
    notify: () => {},
    notifyInsights: () => {},
    event: () => {},
    patch: (id, value) => {
      store?.update?.(id, value);
    },
    holdNativeWriter: () => {},
    assertNotChanging: (id) => {
      if (lanes.isChanging(id)) {
        throw Object.assign(Error('Session is updating settings or releasing; wait for it to finish'), {
          status: 409,
          notAccepted: true,
          code: 'BUSY',
        });
      }
    },
    entitySpec: () => undefined,
    conversationProfile: () => undefined,
    isProjectStopped: () => false,
    continuationStopSnapshot: () => ({}),
    continuationStopRevision: () => null,
    resumeExecutionBlocker: () => null,
    laneStopDecision: () => null,
    ownerControlCommand: (conv, action) => ({
      scope: 'lane',
      targetId: conv.id,
      expectedRevision: conv.ownerStop?.revision || 0,
      operationId: 'op',
      action,
      at: new Date().toISOString(),
    }),
    checkedOwnerControl: (r) => r,
    submitWorkspaceWork: () => ({} as any),
    publicActivity: () => ({attention: null, activity: null}),
    maintenanceInputPending: () => false,
    accountSelectionPendingInput: () => undefined,
    isExplicitlyAdmittedManualInput: () => false,
    setHandoverFrozen: (frozen) => {
      state.handoverFrozen = frozen;
    },
    onProjectStopped: () => {},
    onProfileSwitched: () => {},
    ...restOverrides,
    state,
    lanes,
    dispatch,
    sessions,
    pool,
    turnEngine,
    accountOps,
    reconciler,
    shutdown,
  };

  return ctx;
}
