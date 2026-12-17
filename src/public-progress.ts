// Public work records only. Native reasoning and tool payloads are not inputs to
// this projection; a primary final remains a result in the conversation.
// Keep this module browser-pure (zero Node built-in imports) so Vite can bundle it cleanly.
const SYSTEM_SENDER_CONTINUATION = 'AgentWorkspace · continuation';
const SYSTEM_SENDER_TASK = 'AgentWorkspace · task';
const SYSTEM_SENDER_UPDATE = 'AgentWorkspace · update';
const SYSTEM_SENDER_HANDOVER = 'AgentWorkspace · handover';
const SYSTEM_SENDER_AUDIT = 'AgentWorkspace · audit';

const OPERATIONAL_ORIGIN_CODES = new Set([
  'owner_continuation',
  'task_continuation',
  'update_continuation',
  'handover_continuation',
  'audit_continuation',
]);

const scopeId = (value: unknown) => typeof value === 'string' && /^[\w-]{1,100}$/.test(value);
const entityLabel = (value: unknown) => typeof value === 'string' && /^[^/\r\n]{1,160}\/[^/\r\n]{1,160}$/.test(value);

function verifiedFactCode(row: any): string | null {
  if (typeof row?.factCode === 'string' && OPERATIONAL_ORIGIN_CODES.has(row.factCode)) return row.factCode;
  if (typeof row?.originCode === 'string' && OPERATIONAL_ORIGIN_CODES.has(row.originCode)) return row.originCode;
  return null;
}

function parseReceiptObject(value: unknown): Record<string, any> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>;
  if (typeof value !== 'string' || !value.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function taskStepContinuation(row: any): boolean {
  if (typeof row.id !== 'string' || !/^task-step-[0-9a-f]{24}$/i.test(row.id) || row.recipient) return false;
  const originCode = verifiedFactCode(row);
  if (originCode !== 'task_continuation' && row.sender !== SYSTEM_SENDER_TASK) return false;
  const td = parseReceiptObject(row.taskDispatch);
  if (!td || td.version !== 1 || td.id !== row.id || td.taskId !== row.taskId) return false;
  return td.kind === 'immediate' || td.kind === 'scheduled';
}

function handoverContinuation(row: any): boolean {
  if (typeof row.id !== 'string' || !/^[\w-]{8,100}$/.test(row.id) || row.recipient) return false;
  const originCode = verifiedFactCode(row);
  if (originCode !== 'handover_continuation' && row.sender !== SYSTEM_SENDER_HANDOVER) return false;
  const sc = parseReceiptObject(row.selfContinue);
  if (!sc || sc.version !== 1 || sc.kind !== 'handover_resume') return false;
  if (sc.taskId && sc.taskId !== row.taskId) return false;
  if (sc.resumeId && sc.resumeId !== row.id) return false;
  return true;
}

function auditContinuation(row: any): boolean {
  if (typeof row.id !== 'string' || !/^[\w-]{8,100}$/.test(row.id) || row.recipient) return false;
  const originCode = verifiedFactCode(row);
  if (originCode !== 'audit_continuation' && row.sender !== SYSTEM_SENDER_AUDIT) return false;
  const sc = parseReceiptObject(row.selfContinue);
  if (!sc || sc.version !== 1 || sc.kind !== 'audit_resume') return false;
  if (!scopeId(sc.auditId) || sc.taskId !== row.taskId) return false;
  if (sc.resumeId && sc.resumeId !== row.id) return false;
  return true;
}

// The manager persists this canonical v2 acceptance receipt. A sender label or
// UUID alone does not prove an updater continuation (legacy v1 stays unknown).
function updateContinuation(row: any) {
  const originCode = verifiedFactCode(row);
  const senderOk =
    originCode === 'update_continuation' ||
    row.sender === SYSTEM_SENDER_UPDATE;
  if (typeof row.updateResumeRequest !== 'string' || typeof row.id !== 'string' || !/^[\w-]{8,100}$/.test(row.id) ||
      !senderOk || row.deliveryMode !== 'after_step' || row.recipient) return false;
  try {
    const r = JSON.parse(row.updateResumeRequest), identity = r?.expectedIdentity;
    if (r?.deliveryProtocol !== 'update-resume-v2' || r.id !== row.id || r.expectedTask !== row.taskId ||
        !['expectedMessage','expectedTask','expectedWaitingReport','text','deploymentKey','outcome'].every(k => typeof r[k] === 'string' && r[k].length > 0) ||
        !['worker_verified','aborted_before_stop','interrupted_needs_reconciliation','bootstrap_verified'].includes(r.outcome) ||
        typeof r.proofSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(r.proofSha256) ||
        !identity || typeof identity !== 'object' ||
        !['nativeId','profile','model','effort'].every(k => typeof identity[k] === 'string') || !identity.nativeId || !identity.profile ||
        !Array.isArray(identity.pool) || !identity.pool.every((x: unknown) => typeof x === 'string') ||
        !['inherit','default','fast','ultrafast'].includes(identity.codexSpeed)) return false;
    return row.updateResumeRequest === JSON.stringify({deliveryProtocol:r.deliveryProtocol,id:r.id,expectedMessage:r.expectedMessage,
      expectedTask:r.expectedTask,expectedWaitingReport:r.expectedWaitingReport,text:r.text,
      expectedIdentity:{nativeId:identity.nativeId,profile:identity.profile,model:identity.model,pool:identity.pool,effort:identity.effort,codexSpeed:identity.codexSpeed},
      deploymentKey:r.deploymentKey,outcome:r.outcome,proofSha256:r.proofSha256});
  } catch { return false; }
}

// These are durable mailbox forms, including older rows written without kind.
// A permanent entity's report is not a native subagent message. Never infer a
// native parent from its timestamp, sender, or the currently selected task.
export function workspaceProgressType(row: any): 'result' | 'continuation' | null {
  if (row.role !== 'system' || !scopeId(row.taskId) || row.workId) return null;
  if (/^work-result-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id || '') &&
      row.purpose === 'workspace_result' && entityLabel(row.sender) && entityLabel(row.recipient) &&
      !row.nativeTurnId && !row.parentTurnId && !row.authorKind) return 'result';
  const originCode = verifiedFactCode(row);
  const continuationSenderOk =
    originCode === 'owner_continuation' ||
    row.sender === SYSTEM_SENDER_CONTINUATION;
  if (!row.purpose && scopeId(row.nativeTurnId) && !row.parentTurnId && !row.authorKind) {
    if (/^children-[0-9a-f]{40}$/i.test(row.id || '') && continuationSenderOk) return 'continuation';
    if (updateContinuation(row)) return 'continuation';
    if (taskStepContinuation(row)) return 'continuation';
    if (handoverContinuation(row)) return 'continuation';
    if (auditContinuation(row)) return 'continuation';
  }
  return null;
}

export function completedWorkspaceProgress(row: any) {
  return row.status === 'completed' && !row.completionPending && !!workspaceProgressType(row);
}

export function publicProgressKind(row: any): 'commentary' | 'helper_result' | 'notice' | 'error' | null {
  if (workspaceProgressType(row) && !completedWorkspaceProgress(row)) return row.kind === 'error' ? 'error' : null;
  if (row.role === 'system' && (row.kind === 'notice' || row.kind === 'error')) return row.kind;
  if (completedWorkspaceProgress(row)) return 'notice';
  if (row.role !== 'assistant') return null;
  if (row.status === 'commentary') return row.kind === 'error' ? 'error' : 'commentary';
  if (row.status === 'completed' && row.authorKind === 'child') return row.kind === 'error' ? 'error' : 'helper_result';
  return null;
}

// A helper's own native turn is retained for authorship. Only parentTurnId is
// the proven parent request; never manufacture it from the current chat/task.
export function progressRequestTurn(row: any, context?: any): string {
  const scoped = context?.messages?.[row.id];
  if (row.progressScopeConflict || scoped?.progressScopeConflict) return '';
  const parent = row.parentTurnId || scoped?.parentTurnId;
  if (parent) return parent;
  if (row.authorKind === 'child' || scoped?.kind === 'child') return '';
  return row.nativeTurnId || scoped?.turnId || '';
}

const identities = ['taskId', 'workId', 'nativeTurnId', 'parentTurnId'] as const;
const present = (value: unknown) => typeof value === 'string' && value.length > 0;
const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);

function mergeFields(preferred: any, fallback: any) {
  const merged = {...fallback};
  for (const [key, value] of Object.entries(preferred)) if (value !== undefined) merged[key] = value;
  for (const key of [...identities, 'authorKind', 'authorPath'])
    if (!present(preferred[key]) && present(fallback[key])) merged[key] = fallback[key];
  // A message must not lose an attachment when another public source contains
  // only its text. This also keeps attachment-bearing rows out of auto-folding.
  if (preferred.attachments?.length || fallback.attachments?.length)
    merged.attachments = [...new Set([...(preferred.attachments || []), ...(fallback.attachments || [])])];
  if (preferred.attachmentCount !== undefined || fallback.attachmentCount !== undefined)
    merged.attachmentCount = Math.max(Number(preferred.attachmentCount) || 0, Number(fallback.attachmentCount) || 0);
  if (preferred.progressScopeConflict || fallback.progressScopeConflict || [...identities, 'authorKind'].some(key =>
    present(preferred[key]) && present(fallback[key]) && preferred[key] !== fallback[key])) {
    merged.progressScopeConflict = true;
    delete merged.taskId;
    delete merged.workId;
    delete merged.parentTurnId;
  }
  return same(merged, preferred) ? preferred : same(merged, fallback) ? fallback : merged;
}

// Prefer native public text without dropping database/event identity enrichment.
// Conflicting confirmed identities stay visible and unbound until a fresh source
// snapshot replaces them, rather than being silently assigned to either task.
export function mergePublicProgress(old: any, incoming: any) {
  if (!old) return incoming;
  if (!incoming) return old;
  const native = old.source === 'native' ? old : incoming.source === 'native' ? incoming : undefined;
  const other = native === old ? incoming : old;
  if (native && other.source === 'database') {
    // Native progress records are tagged commentary by their reader. A saved
    // helper result can already be completed, so text precedence must not
    // silently downgrade its durable lifecycle or lose error/question metadata.
    const preferred = {...native};
    for (const key of ['role', 'status', 'kind']) if (present(other[key])) preferred[key] = other[key];
    return mergeFields(preferred, other);
  }
  return old.source === 'native' && incoming.source !== 'native' ? mergeFields(old, incoming) : mergeFields(incoming, old);
}

// The durable message remains authoritative for its displayed body and status.
// Its missing scope may be enriched by the read-only progress projection.
export function mergeProgressMessage(entry: any, message: any) {
  return entry ? mergeFields(message, entry) : message;
}
