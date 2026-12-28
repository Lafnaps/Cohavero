export type Engine = "codex" | "claude" | "gemini";
export interface OwnerResolution {
  text: string;
  attachments?: string[];
  at: number;
  source: 'owner_ui';
}

export type ContinuationMode = "continue" | "single_step";
export type NativeChildObservation={threadId:string;turnId:string|null;state:'running'|'completed'|'unknown'};
export type NativeChildEvent=NativeChildObservation & {rootThreadId:string;rootTurnId:string;registered:boolean};
export type NativeChildren={version:1;taskId:string;sourceInputId:string;rootTurnId:string;nativeSessionId:string;
  ownerInputId:string;authority:string;stopRevision:string;children:NativeChildObservation[]};
export type SettingsIdentity = {
  conversationId: string; nativeSessionId: string; engine: string;
  profile: string; executionHostId: string | null;
};
export type ExecutionSetting = {
  value: string | null; status: 'accepted' | 'confirmed' | 'unknown' | 'conflict';
  source: 'turn_start_ack' | 'inherited_session_ack' | 'model_rerouted' | 'provider_response' | null;
};
export type ExecutionSettings = SettingsIdentity & {
  version: 1; inputId: string | null; turnId: string; phase: 'running' | 'finished';
  requestedModel?: string | null;
  model: ExecutionSetting; effort: ExecutionSetting; serviceTier: ExecutionSetting;
};
export type SessionSetting = {
  value: string | null; status: 'confirmed' | 'unknown' | 'conflict';
  source: 'thread_start_ack' | 'thread_resume_ack' | 'thread_settings_updated' | 'acp_session_config' | null;
};
export type SessionSettings = SettingsIdentity & {
  version: 1; revision: string;
  model: SessionSetting; effort: SessionSetting; serviceTier: SessionSetting;
};
export type ChatAttention = {
  version: 1; conversationId: string; nativeSessionId: string | null; revision: string;
  ownerAction: 'required' | 'none' | 'unknown';
  waitKind: 'owner_question' | 'owner_decision' | 'children' | 'quota' | 'run_lock' | 'retry' | 'external' | 'unknown' | null;
  source: 'live_request' | 'task_report' | 'runtime_state' | null;
  pendingQuestionCount: number;
  reason?: string;
  waitingFor?: WaitingLanes;
};
// A read projection, never a persisted scheduler state or an admission promise.
export type ContinuationWait = {inputId:string;taskId:string;sampledAt:string;noticeAfterMs:120000} & (
  {state:'known';priorInputId:string;priorTurnId:string;queuedAt:string;ageMs:number;overdue:boolean} |
  {state:'unknown';reason:'binding'|'time'}
);
export type ChatActivity = {
  nativeChildren?: {taskId:string;sourceInputId:string;rootTurnId:string;rootState:'running'|'completed'|'unknown';
    activeCount:number;completedCount:number;unknownCount:number;children:NativeChildObservation[]};
  incomingEligibility?: import('./lane-availability.ts').AnyLaneEligibility;
  version: 1; conversationId: string; nativeSessionId: string | null;
  engine: string; profile: string; executionHostId: string | null; revision: string; conversationUpdatedAt: string;
  status: Status; autoContinue: boolean;
  execution: {state: 'active' | 'preparing' | 'waiting_children' | 'none' | 'unknown'; inputId: string | null; turnId: string | null};
  // Local observations only. Neither a handling receipt nor a retry deadline.
  resultHandlingWait?: {
    taskId:string; inputId:string; turnId:string; sampledAt:string;
    phase:'before_enqueue'|'after_start'|'unknown'; handling:'unknown'; reportObserved:boolean;
    reason:'unverified'|'dispatcher_stopped'|'registry'|'project_paused'|'owner_pause'|'binding'|'time';
    age?: {source:'result_receipt'|'native_start'; since:string; elapsedMs:number};
  };
  // Undelivered Work is entity-scoped until attach; this is a current selection,
  // not an immutable delivery binding to a historical chat.
  incomingQueue: {workIds: string[]; recipientConversationId: string | null; blockedBy: 'shutdown' | 'dispatcher_stopped' | 'registry' | 'policy' | null};
  queue: Array<{
    source: 'message' | 'work'; id: string; inputId: string | null; workId: string | null;
    answersOwnerWait: boolean;
    deliveryMode: 'immediate' | 'after_step' | null;
    eligibility: 'blocked' | 'unverified';
    continuationWait?: ContinuationWait;
    blockedBy: 'shutdown' | 'engine_hold' | 'owner_pause' | 'current_state' | 'transition' |
      'dispatcher_stopped' | 'registry' | 'policy' | 'work_binding' | 'next_session' | 'other_work' | null;
  }>;
  openTasks: Array<{id: string; origin: 'owner' | 'incoming'; status: import('./workspace-mail.ts').WorkState}>;
};
export type WaitingLanes = {
  taskId: string;
  summary?: {
    completedCount: number;
    activeCount: number;
    totalCount: number;
    unknownCount: number;
  };
  lanes: Array<{
    workId: string; entityId: string; project: string; entity: string;
    conversationId: string | null; status: import('./workspace-mail.ts').WorkState;
    reason: string; executionStatus: string | null;
    waitFor?: WaitFor;
  }>;
};
export type WaitFor = 'owner' | 'external';
export type WaitReportBinding = {waitFor?: WaitFor; settingsIdentity?: SettingsIdentity; turnId?: string | null};
export type CurrentExecution = {
  turnIdentity?: {quality:'adapter_input_id';nativeTurnId:null;adapterTurnId:string;inputId:string};
  version: 1;
  conversationId: string;
  inputId: string | null;
  nativeSessionId: string;
  turnId: string;
  phase: "running" | "finished";
  startedAt: string | null;
  dispatchedAt?: string | null;
  startStatus: "known" | "unavailable" | "unconfirmed" | "conflict";
  startSource: "native_turn_started_at" | "native_task_started_at" | "native_task_started_event" | null;
  precision: "seconds" | "milliseconds" | null;
};
export type GeminiProfileBinding = {id:string;path:string;appDataDir:string};
export type GeminiModelSelection = {kind:'cli_variant';id:string};
export type ExecutionBinding = {
  profileBinding?: GeminiProfileBinding;
  nativeSessionId: string;
  engine: Engine;
  profile: string;
  executionHostId: string | null;
  pendingInputId?: string | null;
  previousTurnId?: string | null;
};
export type Status =
  | "idle"
  | "queued"
  | "running"
  | "waiting_owner"
  | "waiting_children"
  | "waiting_quota"
  | "retry_wait"
  | "completed"
  | "failed"
  | "paused_by_owner"
  | "reconciling";
export interface SavedEngineSession {
  profile: string;
  model: string;
  effort?: string;
  nativeId: string | null;
  savedAt: string;
  historyProfiles?: string[];
}
export interface RotatedNativeSession {
  engine: Engine;
  profile: string;
  nativeId: string;
  rotatedAt: string;
  archiveFile?: string;
  sourceBytes?: number;
  logicalBytes?: number;
  sha256?: string;
  containerSha256?: string;
  fileRemoved?: boolean;
  preservedSources?: Array<{namespace: string; id: string}>;
}

export interface Conversation {
  nativeChildren?: NativeChildren;
  geminiModelSelection?: GeminiModelSelection | null;
  profileBinding?: GeminiProfileBinding;
  geminiSettingsRevision?: string;
  geminiCatalog?: {engine:"gemini";source:"acp_session_state";sessionId:string|null;observedAt?:string;profileBinding?:GeminiProfileBinding;settings:import("./gemini-protocol.ts").GeminiSessionState|null;effectiveModel:null;effectiveEffort:null};
  harnessContext?: import('./harness-v2/types.ts').HarnessPromptContext | null;
  ownerStop?: import('./lane-availability.ts').OwnerStopRecord;
  agentLaneBinding?: unknown;
  laneStartReceipt?: {nativeSessionId: string; model: string | null; status: 'matched' | 'unknown' | 'conflict'};
  executionSettings?: ExecutionSettings | null;
  ownerAttentionReport?: WaitReportBinding & {taskId: string; inputId: string};
  currentExecution?: CurrentExecution | null;
  executionBinding?: ExecutionBinding;
  engineHistory?: Array<{
    engine: Engine;
    profile: string;
    model: string;
    nativeId: string | null;
    switchedAt: string;
    archivedReason: string;
  }>;
  savedSessionsByEngine?: Partial<Record<Engine, SavedEngineSession>>;
  rotatedNativeSessions?: RotatedNativeSession[];
  pendingEngineSwitch?: null;
  webCheckpoint?: {binding:string;snapshot:string;savedAt:string;memoryBaseline?:Record<string,string>};
  executionHostId?: string;
  entityId?: string;
  id: string;
  title: string;
  project: string;
  entity: string;
  cwd: string;
  engine: Engine;
  profile: string;
  model: string;
  effort: string;
  codexSpeed?: "inherit" | "default" | "fast" | "ultrafast";
  nativeId: string | null;
  nativePath: string | null;
  // Explicit retained sources of this same native session after an account
  // transition. Read-only history scope, never execution/admission authority.
  nativeHistoryProfiles?: string[];
  status: Status;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  pool: string[];
  autoContinue: boolean;
  // R7-P1-01: Monotonic counter bumped whenever owner explicitly updates autoContinue via POST /settings.
  autoContinueRevision?: number;
  retryAt: string | null;
  runFile: string | null;
  bootstrap: string;
  task: string;
  taskState: string;
  testSession: boolean;
  newNative?: boolean;
  released?: boolean;
  pinned?: boolean;
  canonicalBinding?: string;
  quotaMode?: "fixed" | "pool";
  quotaReserve?: boolean;
  lastProfileSwitchAt?: string;
  dispatchActivation?: boolean;
  engineReleaseId?: string;
  activeTaskId?: string;
  activeAudit?: import('./sidecar-audit-schema.ts').ActiveSidecarAuditSummary | null;
  activeWorkers?: import('./worker-pool-schema.ts').ActiveWorkerPoolSummary | null;
  networkRecovery?: { since: number; attempts: number };
  transientAttempts?: number;
}
export interface MessageModelSignature {
  engine: Engine;
  profile: string;
  requestedModel: string | null;
  sentModel: string | null;
  observedModel: string | null;
  effort: string | null;
  serviceTier: string | null;
}
export interface Message {
  modelSignature?: MessageModelSignature;
  engineSwitch?: {
    from: {engine: Engine; profile: string; model: string; nativeId: string | null};
    to: {engine: Engine; profile: string; model: string; nativeId: string | null};
    switchedAt: string;
    charterUpdated: boolean;
  };
  sessionRotation?: {
    engine: Engine;
    profile: string;
    oldNativeId: string;
    rotatedAt: string;
    archiveFile?: string | null;
    sourceBytes?: number | null;
    fileRemoved: boolean;
    charterUpdated: boolean;
  };
  clearCheckCancelled?: {
    previousStatus: string;
    hadNativeTurn: boolean;
    clearedAt: string;
  };
  sidecarAudit?: import('./sidecar-audit-schema.ts').SidecarAuditCardSummary;
  workerBatch?: import('./worker-pool-schema.ts').WorkerBatchCardSummary;
  selfContinue?: import('./manual-self-continue.ts').SelfContinueReceipt;
  turnProgress?: boolean;
  turnIdentity?: {quality:'adapter_input_id';nativeTurnId:null;adapterTurnId:string;inputId:string};
  // Server-owned publication provenance captured before upload and rechecked
  // atomically with reply publication; not tool-caller turn authentication.
  publicationBinding?: {version:1;inputId:string;turnId:string;taskId:string;nativeSessionId:string};
  // Server-owned ordinary-queue receipt. Neither queue nor ACK proves native start.
  taskDispatch?: {version:1;taskId:string;id:string;sourceInputId:string;sourceTurnId:string;
    decisionKey?:string;kind?:'immediate'|'scheduled';ownerInputId?:string;authRevision?:number;
    stopRevision?:string|null;settingsIdentity?:SettingsIdentity;
    state?:'owed'|'queued'|'sending'|'native_accepted'|'native_started'|'settled'|'cancelled'|'unknown';
    counted?:boolean;nativeTurnId?:string;nativeStartConfirmed?:boolean;reason?:string};
  // Owner-selected continuation scope for this direct owner input (SEQ 109).
  continuationMode?: ContinuationMode;
  parentWake?: import('./manual-parent-wake.ts').ParentWake;
  lanOperationId?: string;
  steerRefusalError?: string;
  // R4-P1-01: Turn finished while steer RPC was still unconfirmed; keep status='steering' until proof of delivery.
  steerTurnFinished?: boolean;
  // R6-P1-01 / SEQ 109: Records that this steer already applied its one-time continuation revocation so late echo/ACK cannot overwrite a newer owner policy.
  steerAutoContinueReset?: boolean;
  // R7-P1-01: Conversation autoContinueRevision captured when this steer was accepted.
  steerAutoContinueRev?: number;
  // SEQ 109: Task continuationAuth revision captured when steer was submitted and one-time application guard.
  steerAuthRev?: number;
  steerAuthApplied?: boolean;
  // Canonical immutable request for supervised update continuation protocol v2.
  updateResumeRequest?: string;
  // Atomic diagnostic queue receipt; shares the application's existing resume ID.
  applicationWatchdog?: string;
  // Native completion is confirmed; the manager still owes final disposition.
  completionPending?: boolean;
  // Terminal end_turn confirmed with zero non-whitespace assistant final text (K14).
  emptyFinalResponse?: boolean;
  deliveryMode?: "immediate" | "after_step";
  interruptTurnId?: string;
  purpose?: "dispatcher_bootstrap" | "workspace_work" | "workspace_result";
  displayText?: string;
  workId?: string;
  taskId?: string;
  authorKind?: "primary" | "child";
  authorPath?: string;
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  sender?: string;
  originCode?: string;
  recipient?: string;
  senderEntityId?: string;
  recipientEntityId?: string;
  text: string;
  attachments: string[];
  status: string;
  // Legacy operational dispatcher key. For Gemini it is adapter correlation;
  // turnIdentity is mandatory provenance, and public/native history expose null.
  nativeTurnId: string | null;
  createdAt: string;
}
export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  path: string;
  storage?: import('./storage-codec.ts').StorageRef;
  createdAt: string;
}
export interface Activity {
  seq: number;
  conversationId: string;
  type: string;
  title: string;
  body: unknown;
  createdAt: string;
}
export interface Profile {
  // Gemini paths isolate data; native cached authentication is not a separate account proof.
  geminiAppDataDir?: string;
  authStatus?: "unknown";
  id: string;
  engine: Engine;
  path: string;
  hasLogin: boolean;
  model: string;
  effort: string;
  provider?: string;
  label?: string;
  local?: boolean;
}
export interface EntitySpec {
  id?: string;
  archived?: boolean;
  project: string;
  entity: string;
  title: string;
  cwd: string;
  charter: string;
  memory: string;
  restore: string;
  description?: string;
  defaultEngine?: Engine;
  lastEngine?: Engine;
  available?: boolean;
  engines: Record<
    Engine,
    { sessionId: string; profile: string; model: string; filter: string }
  >;
}
export interface AgentCallbacks {
  sessionSettings?(value: SessionSettings): void;
  settingsTurnStarting?(identity: SettingsIdentity, inputId: string): void;
  executionSettings?(value: ExecutionSettings): void;
  // Metadata from an existing send ACK; never starts another native request.
  turnAcknowledged?(inputId: string, threadId: string, turn: unknown): void;
  event(method: string, params: any): void;
  request(method: string, params: any, respond: (value: unknown) => void): void;
  exit(error: string): void;
}
export interface Agent {
  start(
    conversation: Conversation,
    profile: Profile,
    callbacks: AgentCallbacks,
  ): Promise<{ id: string; path?: string; model?: string }>;
  send(message: Message, attachments: Attachment[]): Promise<string>;
  interrupt(expectedTurnId?: string): Promise<void>;
  close(): Promise<void>;
  read?(options?: {
    uncertainMessages?: Message[];
    attachmentsByMessageId?: ReadonlyMap<string, readonly Attachment[]>;
  }): Promise<any>;
  quiescent?(): Promise<any>;
}
