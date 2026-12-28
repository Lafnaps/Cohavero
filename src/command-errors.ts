import { readErrorDescriptor, readOwnDataDescriptor } from './server-i18n-schema.ts';

export type CommandRejectCode =
  | 'EMPTY_INPUT'
  | 'INVALID_INPUT'
  | 'INVALID_DELIVERY_MODE'
  | 'INVALID_TITLE'
  | 'WORK_TEXT_TOO_LONG'
  | 'RESOLUTION_TOO_LONG'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ATTACHMENT_MISSING'
  | 'ATTACHMENT_METADATA_CORRUPT'
  | 'STEER_NOT_ALLOWED_WITH_OVERRIDE'
  | 'STEER_UNAVAILABLE'
  | 'HISTORICAL_CONVERSATION'
  | 'EXTERNAL_SESSION_ACTIVE'
  | 'STOPPED'
  | 'BUSY'
  | 'NEEDS_RECOVERY'
  | 'INCOMING_WORK_CHANGED'
  | 'INCOMING_WORK_UNCONFIRMED'
  | 'CONTINUATION_MODE_INVALID'
  | 'IMMEDIATE_SEND_BLOCKED'
  | 'SETTING_LIFECYCLE_CONFLICT'
  | 'PERMISSION_UNAVAILABLE'
  | 'RECIPIENT_WAITING_OWNER_BLOCKED'
  | 'REVISION_CHANGED'
  | 'CONFIRM_RECONCILE_DENIED'
  | 'RECONCILE_MESSAGES_CHANGED'
  | 'TASK_LIMITS_NOT_ACTIVE'
  | 'SQLITE_BUSY';

export interface CommandRejectDetails {
  attachmentId?: string;
  retryable?: boolean;
  blockingWorkId?: string;
  errorKey?: string;
  errorParams?: Readonly<Record<string, string | number>>;
}

/**
 * Extracts schema-validated `errorKey` / `errorParams` from an error object for safe HTTP JSON
 * serialization (F2). Checks own enumerable data descriptors, allowlisted key, exact parameter
 * names, types, and length limits. Never copies arbitrary or private fields.
 */
export function sanitizeWireErrorDescriptor(
  e: unknown,
): {errorKey?: string; errorParams?: Readonly<Record<string, string | number>>} {
  const parsed = readErrorDescriptor(e);
  if (!parsed) return {};
  return {errorKey: parsed.key, errorParams: parsed.params};
}

/**
 * Single typed error for all pre-write command rejections (HTTP 400/404/409/422/503).
 * Guarantees `notAccepted: true` and an explicit machine-readable `code` so clients
 * reliably distinguish confirmed server refusals from transport loss ("Delivery unconfirmed").
 */
export class CommandRejectedError extends Error {
  readonly status: number;
  readonly code: CommandRejectCode;
  readonly notAccepted = true as const;
  readonly attachmentId?: string;
  readonly retryable?: boolean;
  readonly blockingWorkId?: string;
  readonly errorKey?: string;
  readonly errorParams?: Readonly<Record<string, string | number>>;

  constructor(code: CommandRejectCode, message: string, status = 409, details?: CommandRejectDetails) {
    super(message);
    this.name = 'CommandRejectedError';
    this.code = code;
    this.status = status;
    if (details?.attachmentId) this.attachmentId = details.attachmentId;
    if (details?.retryable === true) this.retryable = true;
    if (details?.blockingWorkId) this.blockingWorkId = details.blockingWorkId;
    const wire = sanitizeWireErrorDescriptor(details);
    if (wire.errorKey) {
      this.errorKey = wire.errorKey;
      this.errorParams = wire.errorParams;
    }
  }
}

export function isCommandRejectedError(err: unknown): err is CommandRejectedError {
  return err instanceof CommandRejectedError;
}

export function isUncertainDeliveryError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const obj = err as object;
  const ownUncertain = readOwnDataDescriptor(obj, 'uncertain')?.value;
  const ownOutcome = readOwnDataDescriptor(obj, 'outcome')?.value;
  return ownUncertain === true || ownOutcome === 'unknown';
}

export function commandRejectedBody(e: unknown): Record<string, unknown> {
  const obj = e && typeof e === 'object' ? (e as object) : null;
  const rawMsg = obj ? readOwnDataDescriptor(obj, 'message', obj instanceof Error)?.value : undefined;
  const code = obj ? readOwnDataDescriptor(obj, 'code')?.value : undefined;
  const attachmentId = obj ? readOwnDataDescriptor(obj, 'attachmentId')?.value : undefined;
  const blockingWorkId = obj ? readOwnDataDescriptor(obj, 'blockingWorkId')?.value : undefined;
  const retryable = obj ? readOwnDataDescriptor(obj, 'retryable')?.value : undefined;
  const ownUncertain = obj ? readOwnDataDescriptor(obj, 'uncertain')?.value : undefined;
  const ownOutcome = obj ? readOwnDataDescriptor(obj, 'outcome')?.value : undefined;
  const uncertain = ownUncertain === true;
  const outcome =
    ownOutcome === 'unknown' || ownOutcome === 'unavailable' || ownOutcome === 'rejected'
      ? ownOutcome
      : undefined;
  const isUnknownOutcome = uncertain || outcome === 'unknown';
  const rawWire = sanitizeWireErrorDescriptor(e);
  const wire =
    isUnknownOutcome &&
    rawWire.errorKey &&
    rawWire.errorKey !== 'control.ANSWER_DELIVERY_UNKNOWN' &&
    rawWire.errorKey !== 'proxy.writeUnknown'
      ? {}
      : rawWire;
  return {
    error: typeof rawMsg === 'string' ? rawMsg : String(e),
    ...(!isUnknownOutcome ? {notAccepted: true} : {}),
    ...(uncertain ? {uncertain: true} : {}),
    ...(outcome ? {outcome} : {}),
    ...(typeof code === 'string' && code ? {code} : {}),
    ...(typeof attachmentId === 'string' && attachmentId ? {attachmentId} : {}),
    ...(typeof blockingWorkId === 'string' && blockingWorkId ? {blockingWorkId} : {}),
    ...(!isUnknownOutcome && retryable === true ? {retryable: true} : {}),
    ...(wire.errorKey ? {errorKey: wire.errorKey, errorParams: wire.errorParams} : {}),
  };
}

export function rejectCommand(
  code: CommandRejectCode,
  message: string,
  status = 409,
  details?: CommandRejectDetails,
): never {
  throw new CommandRejectedError(code, message, status, details);
}

/**
 * Defense-in-depth normalizer at HTTP route boundaries: ensures any thrown refusal
 * (including from injected or legacy guards) carries `CommandRejectedError` invariants
 * (`notAccepted: true`, typed `code`, and `status`).
 */
export function ensureCommandRejected(
  err: unknown,
  defaultCode: CommandRejectCode,
  defaultMessage: string,
  defaultStatus = 409,
): CommandRejectedError {
  if (isCommandRejectedError(err)) return err;
  const obj = err && typeof err === 'object' ? (err as object) : null;
  const ownStatus = obj ? readOwnDataDescriptor(obj, 'status')?.value : undefined;
  const ownCode = obj ? readOwnDataDescriptor(obj, 'code')?.value : undefined;
  const ownMessage = obj ? readOwnDataDescriptor(obj, 'message', obj instanceof Error)?.value : undefined;
  const ownAttachmentId = obj ? readOwnDataDescriptor(obj, 'attachmentId')?.value : undefined;
  const ownBlockingWorkId = obj ? readOwnDataDescriptor(obj, 'blockingWorkId')?.value : undefined;
  const ownRetryable = obj ? readOwnDataDescriptor(obj, 'retryable')?.value : undefined;
  const status = typeof ownStatus === 'number' ? ownStatus : defaultStatus;
  const code = typeof ownCode === 'string' && ownCode ? (ownCode as CommandRejectCode) : defaultCode;
  const message = typeof ownMessage === 'string' && ownMessage ? ownMessage : defaultMessage;
  const attachmentId = typeof ownAttachmentId === 'string' && ownAttachmentId ? ownAttachmentId : undefined;
  const blockingWorkId = typeof ownBlockingWorkId === 'string' && ownBlockingWorkId ? ownBlockingWorkId : undefined;
  const retryable = ownRetryable === true ? true : undefined;
  const wire = sanitizeWireErrorDescriptor(err);
  const details: CommandRejectDetails | undefined =
    attachmentId || blockingWorkId || retryable || wire.errorKey
      ? {attachmentId, blockingWorkId, retryable, ...wire}
      : undefined;
  return new CommandRejectedError(code, message, status, details);
}

export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const obj = err as object;
  const code = readOwnDataDescriptor(obj, 'code')?.value;
  const msg = readOwnDataDescriptor(obj, 'message', obj instanceof Error)?.value;
  return code === 'SQLITE_BUSY' || (typeof msg === 'string' && /SQLITE_BUSY|database is locked/i.test(msg));
}

/**
 * Single server-side converter for pre-write attachment & transient storage-busy failures across
 * all write routes (`POST /messages` normal/steer/cancel_and_send, `POST /workspace/send`,
 * `POST /workspace/work/:id/resume`).
 * - Transient `SQLITE_BUSY` -> `503 SQLITE_BUSY` (`notAccepted: true`, `retryable: true`, NO `attachmentId`),
 *   so clients keep all healthy files intact and never misclassify storage contention as a missing file.
 * - Confirmed `ATTACHMENT_MISSING` (404) / `ATTACHMENT_METADATA_CORRUPT` (422) -> exact code + `attachmentId`
 *   + `notAccepted: true` + actionable Russian recovery message.
 * - Unrelated errors return `null` so callers rethrow them without misclassifying them.
 */
export function tryAttachmentOrBusyRejection(
  err: unknown,
  fallbackAttachmentId?: string,
): CommandRejectedError | null {
  if (isCommandRejectedError(err)) return err;
  const obj = err && typeof err === 'object' ? (err as object) : null;
  const ownCode = obj ? readOwnDataDescriptor(obj, 'code')?.value : undefined;
  const ownStatus = obj ? readOwnDataDescriptor(obj, 'status')?.value : undefined;
  const ownMessage = obj ? readOwnDataDescriptor(obj, 'message', obj instanceof Error)?.value : undefined;
  const ownAttachmentId = obj ? readOwnDataDescriptor(obj, 'attachmentId')?.value : undefined;
  if (isSqliteBusyError(err)) {
    return new CommandRejectedError(
      'SQLITE_BUSY',
      typeof ownMessage === 'string' && ownMessage
        ? ownMessage
        : 'Storage is temporarily busy; retry sending',
      typeof ownStatus === 'number' ? ownStatus : 503,
      {retryable: true, errorKey: 'command.SQLITE_BUSY', errorParams: {}},
    );
  }
  const attachmentId =
    typeof ownAttachmentId === 'string' && ownAttachmentId
      ? ownAttachmentId
      : fallbackAttachmentId || undefined;
  if (ownCode === 'ATTACHMENT_METADATA_CORRUPT') {
    return new CommandRejectedError(
      'ATTACHMENT_METADATA_CORRUPT',
      'Attachment metadata is corrupted. Re-attach the file and send the message again.',
      typeof ownStatus === 'number' ? ownStatus : 422,
      {...(attachmentId ? {attachmentId} : {}), errorKey: 'command.ATTACHMENT_METADATA_CORRUPT', errorParams: {}},
    );
  }
  if (ownCode === 'ATTACHMENT_MISSING' || ownStatus === 404) {
    return new CommandRejectedError(
      'ATTACHMENT_MISSING',
      'Attachment not found on the server. Re-attach the file and send the message again.',
      typeof ownStatus === 'number' ? ownStatus : 404,
      {...(attachmentId ? {attachmentId} : {}), errorKey: 'command.ATTACHMENT_MISSING', errorParams: {}},
    );
  }
  return null;
}

export function attachmentCommandRejected(
  err: unknown,
  fallbackAttachmentId?: string,
): CommandRejectedError {
  const mapped = tryAttachmentOrBusyRejection(err, fallbackAttachmentId);
  if (mapped) return mapped;
  const obj = err && typeof err === 'object' ? (err as object) : null;
  const ownStatus = obj ? readOwnDataDescriptor(obj, 'status')?.value : undefined;
  const ownMessage = obj ? readOwnDataDescriptor(obj, 'message', obj instanceof Error)?.value : undefined;
  const ownAttachmentId = obj ? readOwnDataDescriptor(obj, 'attachmentId')?.value : undefined;
  const attachmentId =
    typeof ownAttachmentId === 'string' && ownAttachmentId
      ? ownAttachmentId
      : fallbackAttachmentId || undefined;
  return new CommandRejectedError(
    'ATTACHMENT_NOT_FOUND',
    typeof ownMessage === 'string' && ownMessage
      ? ownMessage
      : 'Attachment is unavailable. Re-attach the file and send the message again.',
    typeof ownStatus === 'number' ? ownStatus : 400,
    {...(attachmentId ? {attachmentId} : {}), errorKey: 'command.ATTACHMENT_NOT_FOUND', errorParams: {}},
  );
}
