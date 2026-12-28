// Shared server-to-client i18n machine allowlist & strict wire validator (F1 / F2).
// Pure TypeScript with zero UI dictionary imports so both manager/web and UI share one contract.

type Rule = 'count' | 'model' | 'effort' | 'apiSummary' | 'duration';

const rules = {
  'command.EMPTY_INPUT': {},
  'command.INVALID_INPUT': {},
  'command.INVALID_DELIVERY_MODE': {},
  'command.INVALID_TITLE': {},
  'command.WORK_TEXT_TOO_LONG': {},
  'command.RESOLUTION_TOO_LONG': {},
  'command.ATTACHMENT_NOT_FOUND': {},
  'command.ATTACHMENT_MISSING': {},
  'command.ATTACHMENT_METADATA_CORRUPT': {},
  'command.STEER_NOT_ALLOWED_WITH_OVERRIDE': {},
  'command.STEER_UNAVAILABLE': {},
  'command.HISTORICAL_CONVERSATION': {},
  'command.EXTERNAL_SESSION_ACTIVE': {},
  'command.STOPPED': {},
  'command.BUSY': {},
  'command.NEEDS_RECOVERY': {},
  'command.INCOMING_WORK_CHANGED': {},
  'command.INCOMING_WORK_UNCONFIRMED': {},
  'command.CONTINUATION_MODE_INVALID': {},
  'command.IMMEDIATE_SEND_BLOCKED': {},
  'command.SETTING_LIFECYCLE_CONFLICT': {},
  'command.PERMISSION_UNAVAILABLE': {},
  'command.RECIPIENT_WAITING_OWNER_BLOCKED': {},
  'command.REVISION_CHANGED': {},
  'command.CONFIRM_RECONCILE_DENIED': {},
  'command.RECONCILE_MESSAGES_CHANGED': {},
  'command.TASK_LIMITS_NOT_ACTIVE': {},
  'command.SQLITE_BUSY': {},
  'task.reason.natural_event_not_observed': {},
  'task.reason.natural_event_review_ready': {},
  'task.reason.observation_binding_unknown': {},
  'task.reason.authorized_obligation': {},
  'task.reason.exact_native_execution': {},
  'task.reason.bound_owner_dependency': {},
  'task.reason.registered_obligations_waiting_owner': {},
  'task.reason.bound_child_dependency': {},
  'task.reason.registered_obligations_waiting_children': {},
  'task.reason.bound_external_dependency': {},
  'task.reason.registered_obligations_waiting_external': {},
  'task.reason.owner_task_not_selected': {},
  'task.reason.owner_or_registry_pause': {},
  'task.reason.autocontinue_disabled': {},
  'task.reason.task_progress_limit': {},
  'task.reason.task_dispatch_limit': {},
  'task.reason.execution_unavailable': {},
  'task.reason.technical_waiting_quota': {},
  'task.reason.technical_retry_wait': {},
  'task.reason.technical_failed': {},
  'task.reason.technical_reconciling': {},
  'task.reason.run_binding_unknown': {},
  'task.reason.execution_binding_unknown': {},
  'task.reason.separate_execution_hold': {},
  'task.reason.result_awaits_successful_final': {},
  'task.reason.nonterminal_owner_task': {},
  'task.reason.obligation_result_accepted': {},
  'task.reason.owner_task_completed': {},
  'task.reason.owner_task_cancelled': {},
  'task.reason.owner_scope_unregistered': {},
  'task.reason.scope_registration_owed': {},
  'task.reason.obligation_unknown': {},
  'task.reason.owner_authority_unknown': {},
  'task.reason.dependency_unknown': {},
  'task.reason.mixed_bound_dependencies': {},
  'task.reason.no_verified_ready_obligation': {},
  'task.reason.completion_ledger_blocked': {},
  'task.reason.task_list_readback_unknown': {},
  'lane.READY.title': {},
  'lane.READY.reason': {},
  'lane.READY.action': {},
  'lane.OWNER_LANE_STOP.title': {},
  'lane.OWNER_LANE_STOP.reason': {},
  'lane.OWNER_LANE_STOP.action': {},
  'lane.OWNER_PROJECT_STOP.title': {},
  'lane.OWNER_PROJECT_STOP.reason': {},
  'lane.OWNER_PROJECT_STOP.action': {},
  'lane.LEGACY_PAUSE_UNKNOWN.title': {},
  'lane.LEGACY_PAUSE_UNKNOWN.reason': {},
  'lane.LEGACY_PAUSE_UNKNOWN.action': {},
  'lane.LEGACY_PROJECT_PAUSE_UNKNOWN.title': {},
  'lane.LEGACY_PROJECT_PAUSE_UNKNOWN.reason': {},
  'lane.LEGACY_PROJECT_PAUSE_UNKNOWN.action': {},
  'lane.SESSION_RELEASED.title': {},
  'lane.SESSION_RELEASED.reason': {},
  'lane.SESSION_RELEASED.action': {},
  'lane.MODEL_CHANGED.title': {},
  'lane.MODEL_CHANGED.reason': {},
  'lane.MODEL_CHANGED.action': {},
  'lane.TASK_AUTOCONTINUE_DISABLED.title': {},
  'lane.TASK_AUTOCONTINUE_DISABLED.reason': {},
  'lane.TASK_AUTOCONTINUE_DISABLED.action': {},
  'lane.BUSY.title': {},
  'lane.BUSY.reason': {},
  'lane.BUSY.action': {},
  'lane.RESULT_UNKNOWN.title': {},
  'lane.RESULT_UNKNOWN.reason': {},
  'lane.RESULT_UNKNOWN.action': {},
  'lane.APPLICATION_UNKNOWN.title': {},
  'lane.APPLICATION_UNKNOWN.reason': {},
  'lane.APPLICATION_UNKNOWN.action': {},
  'lane.APPLICATION_WAIT.title': {},
  'lane.APPLICATION_WAIT.reason': {},
  'lane.APPLICATION_WAIT.action': {},
  'lane.QUOTA_WAIT.title': {},
  'lane.QUOTA_WAIT.reason': {},
  'lane.QUOTA_WAIT.action': {},
  'lane.AUTH_REQUIRED.title': {},
  'lane.AUTH_REQUIRED.reason': {},
  'lane.AUTH_REQUIRED.action': {},
  'lane.HOST_UNAVAILABLE.title': {},
  'lane.HOST_UNAVAILABLE.reason': {},
  'lane.HOST_UNAVAILABLE.action': {},
  'lane.LEASE_BUSY.title': {},
  'lane.LEASE_BUSY.reason': {},
  'lane.LEASE_BUSY.action': {},
  'lane.OWNER_RESPONSE_REQUIRED.title': {},
  'lane.OWNER_RESPONSE_REQUIRED.reason': {},
  'lane.OWNER_RESPONSE_REQUIRED.action': {},
  'lane.TASK_BLOCKED.title': {},
  'lane.TASK_BLOCKED.reason': {},
  'lane.TASK_BLOCKED.action': {},
  'lane.DISPATCHER_STOPPED.title': {},
  'lane.DISPATCHER_STOPPED.reason': {},
  'lane.DISPATCHER_STOPPED.action': {},
  'lane.REGISTRY_ERROR.title': {},
  'lane.REGISTRY_ERROR.reason': {},
  'lane.REGISTRY_ERROR.action': {},
  'lane.REVISION_CHANGED.title': {},
  'lane.REVISION_CHANGED.reason': {},
  'lane.REVISION_CHANGED.action': {},
  'lane.AVAILABILITY_UNKNOWN.title': {},
  'lane.AVAILABILITY_UNKNOWN.reason': {},
  'lane.AVAILABILITY_UNKNOWN.action': {},
  'lane.inspectWork': {},
  'task.current': {},
  'task.mixed': {},
  'task.deferredAccepted': {},
  'task.held': {},
  'progress.INVALID_PROGRESS_CURSOR': {},
  'progress.RUN_CONFLICT': {},
  'progress.lastAttempt': {},
  'progress.cyberPolicy': {},
  'progress.thirdPartyQuota': {},
  'progress.thirdPartyQuotaReset': { resetIn: 'duration' },
  'progress.geminiApiError': { summary: 'apiSummary' },
  'progress.geminiApiErrorReset': { summary: 'apiSummary', resetIn: 'duration' },
  'progress.missing': {},
  'progress.native': {},
  'proxy.tooLarge': {},
  'proxy.length': {},
  'proxy.writeUnknown': {},
  'proxy.readTimeout': {},
  'proxy.unavailable': {},
  'proxy.incomplete': {},
  'web.local': {},
  'web.get': {},
  'web.document': {},
  'web.image': {},
  'web.method': {},
  'web.address': {},
  'document.relative': {},
  'document.DOCUMENT_UNAVAILABLE': {},
  'document.outside': {},
  'document.textSize': {},
  'document.download': {},
  'document.binary': {},
  'document.DOCUMENT_LINK_UNAVAILABLE': {},
  'document.link': {},
  'document.network': {},
  'document.scheme': {},
  'document.base': {},
  'document.project': {},
  'document.ambiguous': {},
  'document.outsideProjects': {},
  'document.DOCUMENT_PROTECTED': {},
  'document.backup': {},
  'document.private': {},
  'document.DOCUMENT_NOT_FOUND': {},
  'document.DOCUMENT_READ_FAILED': {},
  'document.integrity': {},
  'document.DOCUMENT_NOT_FILE': {},
  'document.DOCUMENT_TOO_LARGE': {},
  'document.DOCUMENT_DOWNLOAD_TOO_LARGE': {},
  'document.DOCUMENT_CHANGED': {},
  'document.DOCUMENT_INVALID_IMAGE': {},
  'document.DOCUMENT_UNSUPPORTED_RAW': {},
  'control.reconcileBusy': {},
  'control.ANSWER_DELIVERY_UNKNOWN': {},
  'control.INVALID_REQUEST': {},
  'settings.CONTINUATION_MOVED_TO_TASK': {},
  'settings.effort': { model: 'model', effort: 'effort' },
  'settings.fast': { model: 'model' },
  'guard.repetition': {},
  'guard.failed_turns': {},
  'progress.repeats': { count: 'count' },
  'task.steps': { completed: 'count', count: 'count' },
  'proxy.timeoutConfig': {},
  'web.INVALID_HOST': {},
  'web.INVALID_FORWARDED_HEADER': {},
  'web.HOST_NOT_ALLOWED': {},
  'web.ORIGIN_MISMATCH': {},
  'web.CROSS_SITE_FORBIDDEN': {},
  'web.NO_CORS_MUTATION_FORBIDDEN': {},
  'web.restarting': {},
  'web.post': {},
  'web.writing': {},
  'web.stopping': {},
  'web.invalidPath': {},
  'web.notBuilt': {},
  'web.outside': {},
  'web.encoding': {},
  'progress.runTitle': {},
  'progress.diagnostics': {},
  'wait.scheduled': {},
  'wait.paused_guard': {},
  'wait.paused_limit': {},
  'wait.single_step_pause': {},
  'wait.missing_report': {},
  'wait.gemini': {},
  'wait.third_party_quota': {},
  'wait.gemini.invalid_argument': { summary: 'apiSummary' },
  'wait.gemini.generic': { summary: 'apiSummary' },
  'wait.gemini.third_party_quota': {},
  'wait.gemini.third_party_quota_reset': { resetIn: 'duration' },
  'wait.gemini.quota': { summary: 'apiSummary' },
  'wait.gemini.quota_reset': { summary: 'apiSummary', resetIn: 'duration' },
  'wait.external': {},
  'wait.owner_decision': {},
  'settings.noEffort': { model: 'model' },
  'control.invalidTitle': {},
  'control.invalidPin': {},
  'control.confirmInput': {},
  'guard.repetitionTitle': {},
  'guard.failedTitle': {},
} as const satisfies Record<string, Readonly<Record<string, Rule>>>;

export type ServerMessageKey = keyof typeof rules;
export type ServerParams<K extends ServerMessageKey> = {
  readonly [N in keyof (typeof rules)[K]]: (typeof rules)[K][N] extends 'count' ? number : string;
};
export const serverMessageKeys = Object.freeze(Object.keys(rules) as ServerMessageKey[]);

export function isServerMessageKey(key: unknown): key is ServerMessageKey {
  return typeof key === 'string' && key.length <= 96 && Object.hasOwn(rules, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function isErrorContainer(value: unknown): value is object {
  return isPlainRecord(value) || value instanceof Error;
}

export function readOwnDataDescriptor(value: object, key: string, allowNonEnumerable = false) {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d && Object.hasOwn(d, 'value') && (allowNonEnumerable || d.enumerable) ? d : undefined;
}

function accepts(rule: Rule, value: unknown): value is string | number {
  if (rule === 'count') {
    return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0;
  }
  if (rule === 'apiSummary') {
    return typeof value === 'string' && value.length <= 64 && /^[A-Z][A-Z0-9_]{2,40}(?: \(HTTP \d{3}\))?$/u.test(value);
  }
  if (rule === 'duration') {
    return typeof value === 'string' && value.length > 0 && value.length <= 24 && /^(?:\d{1,3}[dhms]){1,4}$/u.test(value);
  }
  // Only short public identifiers. Opaque/private model IDs keep the legacy fallback.
  return (
    typeof value === 'string' &&
    value.length <= (rule === 'model' ? 240 : 32) &&
    /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u.test(value) &&
    !/[\r\n]/u.test(value)
  );
}

/** Return a detached, immutable null-prototype DTO. Null is a rejection, never an empty success. */
export function validateServerParams<K extends ServerMessageKey>(
  key: K,
  input: unknown,
): Readonly<Record<string, string | number>> | null {
  if (!isServerMessageKey(key)) return null;
  const spec: Readonly<Record<string, Rule>> = rules[key];
  const object = input === undefined ? {} : input;
  if (!isPlainRecord(object)) return null;
  const keys = Reflect.ownKeys(object);
  if (keys.length !== Object.keys(spec).length) return null;
  const clean: Record<string, number | string> = Object.create(null);
  for (const name of keys) {
    if (
      typeof name !== 'string' ||
      name === '__proto__' ||
      name === 'prototype' ||
      name === 'constructor' ||
      !Object.hasOwn(spec, name)
    ) {
      return null;
    }
    const d = readOwnDataDescriptor(object, name);
    if (!d || !accepts(spec[name], d.value)) return null;
    clean[name] = d.value;
  }
  if (key === 'task.steps' && Number(clean.completed) > Number(clean.count)) return null;
  return Object.freeze(clean);
}

export type ValidatedServerMessage = Readonly<{
  key: ServerMessageKey;
  params: Readonly<Record<string, string | number>>;
}>;

function isAllowedChannelKey(key: ServerMessageKey, channel: 'error' | 'event'): boolean {
  if (channel === 'event') {
    return [
      'progress.RUN_CONFLICT',
      'progress.cyberPolicy',
      'progress.thirdPartyQuota',
      'progress.thirdPartyQuotaReset',
      'progress.geminiApiError',
      'progress.geminiApiErrorReset',
      'progress.repeats',
      'progress.runTitle',
      'progress.lastAttempt',
      'progress.diagnostics',
    ].includes(key);
  }
  return (
    /^(?:command|control|settings|web|document|proxy)\./.test(key) ||
    ['progress.INVALID_PROGRESS_CURSOR', 'progress.missing', 'progress.native'].includes(key)
  );
}

/** Strict reader for plain-record wire/event payloads. Rejects non-plain prototypes and getters. */
export function readServerMessage(
  input: unknown,
  channel: 'error' | 'event' = 'error',
): ValidatedServerMessage | null {
  if (!isPlainRecord(input)) return null;
  return extractValidatedMessage(input, channel);
}

/**
 * Shared reader for Error instances OR plain objects on server egress and client ingress (F2).
 * Only reads own enumerable data descriptors; never follows prototype chains or invokes getters.
 */
export function readErrorDescriptor(input: unknown): ValidatedServerMessage | null {
  if (!isErrorContainer(input)) return null;
  return extractValidatedMessage(input, 'error');
}

function extractValidatedMessage(
  input: object,
  channel: 'error' | 'event',
): ValidatedServerMessage | null {
  const k = channel === 'error' ? 'errorKey' : 'key';
  const p = channel === 'error' ? 'errorParams' : 'params';
  const key = readOwnDataDescriptor(input, k)?.value;
  if (!isServerMessageKey(key)) return null;
  if (!isAllowedChannelKey(key, channel)) return null;
  const prop = readOwnDataDescriptor(input, p);
  if (!prop && Object.hasOwn(input, p)) return null;
  const params = validateServerParams(key, prop?.value);
  return params ? Object.freeze({ key, params }) : null;
}

export function reasonKey(code: unknown): ServerMessageKey | null {
  if (typeof code !== 'string' || code.length > 80) return null;
  const key = 'task.reason.' + code;
  return isServerMessageKey(key) ? key : null;
}

export function eligibilityKeys(code: unknown, inspectWork = false) {
  if (typeof code !== 'string' || code.length > 64) return null;
  const prefix = 'lane.' + code + '.';
  const title = prefix + 'title';
  const reason = prefix + 'reason';
  const action = prefix + 'action';
  if (!isServerMessageKey(title) || !isServerMessageKey(reason) || !isServerMessageKey(action)) return null;
  if (inspectWork && code !== 'TASK_BLOCKED' && code !== 'RESULT_UNKNOWN') return null;
  return { title, reason, action: inspectWork ? ('lane.inspectWork' as const) : action };
}

export type ErrorContext =
  | 'command'
  | 'confirm'
  | 'document'
  | 'proxy'
  | 'progress'
  | 'answer'
  | 'settings'
  | 'web';

const ALLOWED_STATUS_BY_KEY: Readonly<Partial<Record<ServerMessageKey, readonly number[]>>> = {
  'command.EMPTY_INPUT': [400, 422],
  'command.INVALID_INPUT': [400, 422],
  'command.INVALID_DELIVERY_MODE': [400, 422],
  'command.INVALID_TITLE': [400, 422],
  'command.WORK_TEXT_TOO_LONG': [400, 413, 422],
  'command.RESOLUTION_TOO_LONG': [400, 413, 422],
  'command.ATTACHMENT_NOT_FOUND': [400, 404],
  'command.ATTACHMENT_MISSING': [404],
  'command.ATTACHMENT_METADATA_CORRUPT': [422],
  'command.STOPPED': [409],
  'command.BUSY': [409],
  'command.NEEDS_RECOVERY': [409],
  'command.REVISION_CHANGED': [409],
  'command.EXTERNAL_SESSION_ACTIVE': [409],
  'command.HISTORICAL_CONVERSATION': [409],
  'command.RECONCILE_MESSAGES_CHANGED': [409],
  'command.CONFIRM_RECONCILE_DENIED': [409],
  'command.TASK_LIMITS_NOT_ACTIVE': [409],
  'command.SQLITE_BUSY': [503, 409],
  'control.reconcileBusy': [409],
  'control.ANSWER_DELIVERY_UNKNOWN': [409, 502],
  'settings.CONTINUATION_MOVED_TO_TASK': [409],
  'settings.effort': [400],
  'settings.noEffort': [400],
  'settings.fast': [400],
  'progress.INVALID_PROGRESS_CURSOR': [400],
  'progress.missing': [404],
  'proxy.tooLarge': [413],
  'proxy.length': [400],
  'proxy.readTimeout': [408, 504],
  'proxy.incomplete': [502],
  'proxy.unavailable': [503],
};

/**
 * Verifies that a server message key does not contradict an accompanying machine `code`,
 * HTTP `status`, or proxy `outcome` (F1).
 */
export function isErrorKeyConsistentWithEnvelope(
  key: ServerMessageKey,
  code: unknown,
  status: unknown,
  outcome: unknown,
): boolean {
  if (typeof status === 'number' && Number.isInteger(status)) {
    const allowed = ALLOWED_STATUS_BY_KEY[key];
    if (allowed && !allowed.includes(status)) return false;
  }
  const hasCode = typeof code === 'string' && code.length > 0;
  if (key.startsWith('command.')) {
    const suffix = key.slice('command.'.length);
    if (hasCode && code !== suffix) return false;
    return true;
  }
  if (key === 'control.reconcileBusy') return !hasCode || code === 'BUSY';
  if (key === 'control.ANSWER_DELIVERY_UNKNOWN') return !hasCode || code === 'ANSWER_DELIVERY_UNKNOWN';
  if (key === 'control.INVALID_REQUEST') return !hasCode || code === 'INVALID_REQUEST';
  if (key === 'settings.CONTINUATION_MOVED_TO_TASK') return !hasCode || code === 'CONTINUATION_MOVED_TO_TASK';
  if (key === 'settings.effort' || key === 'settings.noEffort' || key === 'settings.fast') {
    return !hasCode;
  }
  if (key === 'progress.INVALID_PROGRESS_CURSOR') return !hasCode || code === 'INVALID_PROGRESS_CURSOR';
  if (key === 'progress.missing' || key === 'progress.native') return !hasCode;
  if (key.startsWith('document.DOCUMENT_')) {
    const suffix = key.slice('document.'.length);
    return !hasCode || code === suffix;
  }
  if (key.startsWith('web.')) {
    const suffix = key.slice('web.'.length);
    if (/^[A-Z_]+$/.test(suffix)) return !hasCode || code === suffix;
    return !hasCode;
  }
  if (key === 'proxy.writeUnknown') {
    return (
      outcome === 'unknown' &&
      (!hasCode || ['upstream_timeout', 'upstream_unavailable', 'upstream_incomplete'].includes(code))
    );
  }
  if (key === 'proxy.readTimeout') {
    return (!hasCode || code === 'upstream_timeout') && outcome === 'unavailable';
  }
  if (key === 'proxy.incomplete') {
    return (!hasCode || code === 'upstream_incomplete') && outcome === 'unavailable';
  }
  if (key === 'proxy.unavailable') {
    return (!hasCode || code === 'upstream_unavailable') && outcome === 'unavailable';
  }
  if (key === 'proxy.tooLarge' || key === 'proxy.length') {
    return !hasCode;
  }
  return true;
}

export function legacyErrorKey(
  context: ErrorContext,
  code: unknown,
  outcome?: unknown,
  status?: unknown,
): ServerMessageKey | null {
  if (typeof code !== 'string' || code.length > 80) return null;
  let candidate: ServerMessageKey | null = null;
  if (context === 'proxy') {
    if (!['upstream_timeout', 'upstream_unavailable', 'upstream_incomplete'].includes(code)) return null;
    if (outcome === 'unknown') candidate = 'proxy.writeUnknown';
    else if (outcome !== 'unavailable') return null;
    else {
      candidate =
        code === 'upstream_timeout'
          ? 'proxy.readTimeout'
          : code === 'upstream_incomplete'
            ? 'proxy.incomplete'
            : 'proxy.unavailable';
    }
  } else if (context === 'progress') {
    candidate = code === 'INVALID_PROGRESS_CURSOR' ? 'progress.INVALID_PROGRESS_CURSOR' : null;
  } else if (context === 'answer') {
    candidate = code === 'ANSWER_DELIVERY_UNKNOWN' ? 'control.ANSWER_DELIVERY_UNKNOWN' : null;
  } else if (context === 'settings') {
    candidate = code === 'CONTINUATION_MOVED_TO_TASK' ? 'settings.CONTINUATION_MOVED_TO_TASK' : null;
  } else if (context === 'web') {
    const key = 'web.' + code;
    candidate = /^[A-Z_]+$/.test(code) && isServerMessageKey(key) ? key : null;
  } else if (context === 'document') {
    const key = 'document.' + code;
    candidate = code.startsWith('DOCUMENT_') && isServerMessageKey(key) ? key : null;
  } else if (context === 'command' || context === 'confirm') {
    if (code === 'BUSY') candidate = context === 'confirm' ? 'control.reconcileBusy' : null;
    else if (['INVALID_INPUT', 'CONFIRM_RECONCILE_DENIED', 'SETTING_LIFECYCLE_CONFLICT'].includes(code)) {
      candidate = null;
    } else {
      const key = 'command.' + code;
      candidate = isServerMessageKey(key) ? key : null;
    }
  }
  if (!candidate) return null;
  if (typeof status === 'number' && !isErrorKeyConsistentWithEnvelope(candidate, code, status, outcome)) {
    return null;
  }
  return candidate;
}
