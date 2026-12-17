import {ownerInput as isDirectOwnerInput} from './dispatch-policy.ts';
import {latestOwnerInstructionId} from './manual-self-continue.ts';

export function resolveSameTaskOwnerId(deps: {
  input: any;
  task: any;
  work?: any;
  conversation: any;
  store: any;
  workspaceMail: any;
  laneStopDecision: (c: any, continuation?: boolean) => any;
  expectedActiveGeneration?: () => string | null;
}): string | undefined {
  const {input, task, conversation: c, store, workspaceMail, laneStopDecision, expectedActiveGeneration} = deps;
  if (!input || !task || isDirectOwnerInput(input)) return input?.id;
  const isHandoverResume =
    !(input.parentWake || input.taskDispatch || input.updateResumeRequest) &&
    input.selfContinue?.kind === 'handover_resume';
  const isAuditResume =
    !(input.parentWake || input.taskDispatch || input.updateResumeRequest) &&
    input.selfContinue?.kind === 'audit_resume';
  if (
    !['sending', 'accepted'].includes(input.status) ||
    !input.nativeTurnId ||
    input.taskId !== task.id ||
    c.activeTaskId !== task.id ||
    task.origin !== 'chat' ||
    !(input.parentWake || input.taskDispatch || input.updateResumeRequest || isHandoverResume || isAuditResume) ||
    laneStopDecision(c, true) ||
    workspaceMail.stopped ||
    workspaceMail.registryError ||
    workspaceMail.projectMode(c.project) === 'paused'
  ) {
    return undefined;
  }
  if (isHandoverResume) {
    const sc = input.selfContinue;
    if (!sc || sc.version !== 1 || sc.taskId !== task.id) return undefined;
    if (expectedActiveGeneration && sc.generation) {
      const activeGen = expectedActiveGeneration();
      if (!activeGen || sc.generation !== activeGen) return undefined;
    }
  }
  if (isAuditResume) {
    const sc = input.selfContinue;
    if (!sc || sc.version !== 1 || sc.taskId !== task.id || !sc.auditId) return undefined;
  }
  if (
    store
      .pendingInputMetadata(c.id, true)
      .some((x: any) => x.id !== input.id && x.purpose !== 'workspace_result')
  ) {
    return undefined;
  }
  const latestId = latestOwnerInstructionId(store, c.id, task.id);
  const latest = latestId ? store.message(latestId) : undefined;
  if (isHandoverResume && input.selfContinue?.ownerInputId && (!latest || input.selfContinue.ownerInputId !== latest.id)) {
    return undefined;
  }
  const latestSettled =
    !!latest &&
    ((latest.status === 'completed' && latest.completionPending === false) ||
      (latest.status === 'steered_completed' && latest.completionPending !== true));
  return latest && latest.taskId === task.id && latestSettled ? latest.id : undefined;
}

/**
 * Strict allowlist for external HTTP send_work / /api/workspace/send payload fields.
 */
export function sanitizeExternalWorkIntent(data: any): {
  to: any;
  key: any;
  text: any;
  kind?: any;
  attachments?: any;
} {
  const src = data && typeof data === 'object' ? data : {};
  return {
    to: src.to,
    key: src.key,
    text: src.text,
    ...(src.kind !== undefined ? {kind: src.kind} : {}),
    ...(src.attachments !== undefined ? {attachments: src.attachments} : {}),
  };
}

export function buildValidatedSendWorkInput(deps: {
  store: any;
  task: any;
  input?: any;
  data: any;
}): any {
  return sanitizeExternalWorkIntent(deps.data);
}

export function buildManagerHealthPayload(deps: {
  cfg: any;
  store: any;
  diagnostics: any;
  localHost: {localHostId?: string; localHostLabel?: string} & Record<string, unknown>;
  sqliteWrites: boolean;
  backupScheduler: {busy: boolean; error: string; retryAt?: number | null; completedAt?: string | null};
  managerEpoch?: string;
  eventSeq?: number;
}) {
  const {cfg, store, diagnostics, localHost, sqliteWrites, backupScheduler, managerEpoch, eventSeq} = deps;
  return {
    ok: true,
    version: '1.12.0',
    updateResumeProtocol: 2,
    ...(managerEpoch ? {managerEpoch} : {}),
    ...(typeof eventSeq === 'number' ? {eventSeq} : {}),
    diagnostics,
    ...localHost,
    storage: {
      format: 'cohavero-sqlite-v4',
      readableFormats: [
        'raw',
        'cohavero-blocks-v1',
        'cohavero-sqlite-v4',
        'cohavero-native-archive-v5',
      ],
      writer: sqliteWrites
        ? 'cohavero-sqlite-v4'
        : 'legacy-raw-or-cvo',
      sqliteWritesEnabled: sqliteWrites,
      contentStoreId: store.getContentStoreId() ?? null,
      eventBodyCompression: cfg.eventBodyCompression === true,
    },
    pid: process.pid,
    testMode: cfg.testMode,
    backup: {
      scheduled: cfg.backupScheduleEnabled === true,
      running: backupScheduler.busy,
      error: backupScheduler.error,
      retryAt: backupScheduler.retryAt ?? null,
      completedAt: backupScheduler.completedAt ?? null,
    },
  };
}
