export type GeminiApiErrorKind = 'api_error' | 'third_party_quota' | 'quota';

export interface GeminiApiErrorInfo {
  code: string;
  httpStatus?: number;
  kind?: GeminiApiErrorKind;
  resetIn?: string;
  resetAfterMs?: number;
  message: string;
  summary: string;
}

const GEMINI_UPSTREAM_CODES = new Set([
  'INVALID_ARGUMENT',
  'INTERNAL',
  'UNAVAILABLE',
  'RESOURCE_EXHAUSTED',
  'DEADLINE_EXCEEDED',
  'FAILED_PRECONDITION',
  'PERMISSION_DENIED',
  'ABORTED',
  'UNKNOWN',
]);

// Matches agy.exe standalone upstream error messages such as:
// "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument."
// Strict anchors and length/paragraph guards prevent false positives when
// an assistant merely discusses or quotes the error string in a normal reply.
const GEMINI_API_ERROR_RE =
  /^⚠\uFE0F?\s+([A-Z][A-Z0-9_]{2,40})(?:\s*\(code\s+(\d{3})\))?\s*:\s*([^\r\n]+)$/;

// Matches agy.exe standalone plain-text quota warnings where upstream HTTP 429
// RESOURCE_EXHAUSTED is rendered without the CODE (code 429): prefix, e.g.:
// "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 3h56m0s."
const GEMINI_THIRD_PARTY_QUOTA_RE =
  /^⚠\uFE0F?\s+((?:(?:\d{1,3}[- ]?(?:hour|hr|day|minute|min)|hourly|daily|weekly)\s+)?third[- ]party\s+(?:(?:usage|rate)\s+limit|quota)\s+(?:reached|exceeded|exhausted)\b[^\r\n]*)$/i;

const GEMINI_PLAIN_QUOTA_RE =
  /^⚠\uFE0F?\s+((?:(?:\d{1,3}[- ]?(?:hour|hr|day|minute|min)|hourly|daily|weekly)\s+)?(?:(?:usage|rate)\s+limit|quota)\s+(?:reached|exceeded|exhausted)\b[^\r\n]*)$/i;

const RESET_IN_RE =
  /\bResets?\s+in\s+(\d{1,3}\s*[dhms](?:\s*\d{1,3}\s*[dhms]){0,3})(?=$|[\s.,;!?)\]])/i;

const UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};

const MAX_RESET_MS = 30 * 86_400_000;

export function parseResetInDuration(
  text: string | null | undefined,
): {resetIn: string; resetAfterMs: number} | null {
  if (typeof text !== 'string' || !text) return null;
  const match = RESET_IN_RE.exec(text);
  if (!match) return null;
  const raw = match[1];
  const tokenRe = /(\d{1,3})\s*([dhms])/gi;
  const seenUnits = new Set<string>();
  const parts: string[] = [];
  let totalMs = 0;
  let token: RegExpExecArray | null;
  while ((token = tokenRe.exec(raw)) !== null) {
    const value = Number(token[1]);
    const unit = token[2].toLowerCase();
    if (!Number.isSafeInteger(value) || value < 0 || seenUnits.has(unit)) return null;
    seenUnits.add(unit);
    totalMs += value * UNIT_MS[unit];
    parts.push(`${value}${unit}`);
  }
  if (!parts.length || totalMs <= 0 || totalMs > MAX_RESET_MS) return null;
  const resetIn = parts.join('');
  if (resetIn.length > 24) return null;
  return {resetIn, resetAfterMs: totalMs};
}

export function isThirdPartyQuotaMessage(text: string | null | undefined): boolean {
  if (typeof text !== 'string' || !text.trim()) return false;
  return /\bthird[- ]party\b/i.test(text) && /\b(?:(?:usage|rate)\s+limit|quota)\b/i.test(text);
}

export function extractThirdPartyQuotaInfo(text: string | null | undefined): GeminiApiErrorInfo | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 2000 || !isThirdPartyQuotaMessage(trimmed)) return null;
  const reset = parseResetInDuration(trimmed);
  return {
    code: 'THIRD_PARTY_QUOTA',
    httpStatus: 429,
    kind: 'third_party_quota',
    ...(reset ? {resetIn: reset.resetIn, resetAfterMs: reset.resetAfterMs} : {}),
    message: trimmed,
    summary: 'THIRD_PARTY_QUOTA (HTTP 429)',
  };
}

export function detectGeminiApiErrorText(text: string | null | undefined): GeminiApiErrorInfo | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600 || /[\r\n]/.test(trimmed)) return null;
  const match = GEMINI_API_ERROR_RE.exec(trimmed);
  if (match) {
    const code = match[1];
    if (!GEMINI_UPSTREAM_CODES.has(code)) return null;
    const httpStatus = match[2] ? Number(match[2]) : undefined;
    const message = match[3].trim();
    if (!message) return null;
    const reset = parseResetInDuration(message);
    const kind: GeminiApiErrorKind | undefined =
      code === 'RESOURCE_EXHAUSTED' && isThirdPartyQuotaMessage(message)
        ? 'third_party_quota'
        : undefined;
    const summary = httpStatus !== undefined ? `${code} (HTTP ${httpStatus})` : code;
    return {
      code,
      ...(httpStatus !== undefined ? {httpStatus} : {}),
      ...(kind ? {kind} : {}),
      ...(reset ? {resetIn: reset.resetIn, resetAfterMs: reset.resetAfterMs} : {}),
      message,
      summary,
    };
  }
  const thirdPartyMatch = GEMINI_THIRD_PARTY_QUOTA_RE.exec(trimmed);
  if (thirdPartyMatch) {
    const message = thirdPartyMatch[1].trim();
    const reset = parseResetInDuration(message);
    return {
      code: 'THIRD_PARTY_QUOTA',
      httpStatus: 429,
      kind: 'third_party_quota',
      ...(reset ? {resetIn: reset.resetIn, resetAfterMs: reset.resetAfterMs} : {}),
      message,
      summary: 'THIRD_PARTY_QUOTA (HTTP 429)',
    };
  }
  const plainQuotaMatch = GEMINI_PLAIN_QUOTA_RE.exec(trimmed);
  if (plainQuotaMatch) {
    const message = plainQuotaMatch[1].trim();
    const reset = parseResetInDuration(message);
    return {
      code: 'RESOURCE_EXHAUSTED',
      httpStatus: 429,
      kind: 'quota',
      ...(reset ? {resetIn: reset.resetIn, resetAfterMs: reset.resetAfterMs} : {}),
      message,
      summary: 'RESOURCE_EXHAUSTED (HTTP 429)',
    };
  }
  return null;
}

export function formatGeminiApiInterruptionReason(
  info: Pick<GeminiApiErrorInfo, 'code' | 'summary' | 'kind' | 'resetIn'>,
): string {
  if (info.kind === 'third_party_quota' || info.code === 'THIRD_PARTY_QUOTA') {
    if (info.resetIn) {
      return `Turn interrupted by third-party model usage limit (resets in ${info.resetIn}). Switch to a Gemini model above or wait for the reset, then check which steps already completed before clicking "Continue".`;
    }
    return 'Turn interrupted by third-party model usage limit. Switch to a Gemini model above or wait for the reset, then check which steps already completed before clicking "Continue".';
  }
  if (info.kind === 'quota') {
    if (info.resetIn) {
      return `Turn interrupted by Gemini usage limit (${info.summary}, resets in ${info.resetIn}). Wait for the reset or switch models, then check which steps already completed before clicking "Continue".`;
    }
    return `Turn interrupted by Gemini usage limit (${info.summary}). Wait for the reset or switch models, then check which steps already completed before clicking "Continue".`;
  }
  if (info.code === 'INVALID_ARGUMENT') {
    return `Turn interrupted by Gemini API error (${info.summary}). You can safely click "Continue"; if it repeats, ask the agent to run MCP tools (update_task, send_work, report_task) in separate turns, or run /compact or open a new chat.`;
  }
  return `Turn interrupted by Gemini API error (${info.summary}). Check which steps already completed before clicking "Continue".`;
}

export function buildMissingReportDetails(
  unfinishedSteps: number,
  hasOpenAgentPlan: boolean,
  apiError?: GeminiApiErrorInfo,
  now = Date.now(),
): {
  reason: string;
  extra: {
    unfinishedSteps?: number;
    apiError?: {
      code: string;
      httpStatus?: number;
      kind?: GeminiApiErrorKind;
      resetIn?: string;
      resetAt?: number;
      summary: string;
    };
  };
} {
  const resetAt =
    apiError && typeof apiError.resetAfterMs === 'number' && Number.isFinite(apiError.resetAfterMs) && apiError.resetAfterMs > 0
      ? now + apiError.resetAfterMs
      : undefined;
  return {
    reason: apiError
      ? formatGeminiApiInterruptionReason(apiError)
      : 'Turn ended without report_task while the task plan is still open.',
    extra: {
      ...(hasOpenAgentPlan ? {unfinishedSteps} : {}),
      ...(apiError
        ? {
            apiError: {
              code: apiError.code,
              ...(apiError.httpStatus !== undefined ? {httpStatus: apiError.httpStatus} : {}),
              ...(apiError.kind ? {kind: apiError.kind} : {}),
              ...(apiError.resetIn ? {resetIn: apiError.resetIn} : {}),
              ...(resetAt !== undefined ? {resetAt} : {}),
              summary: apiError.summary,
            },
          }
        : {}),
    },
  };
}

export interface GeminiSilenceTimeoutPayload {
  sessionId?: string | null;
  inputId?: string | null;
  turnId?: string | null;
  timeoutMs?: number;
  mode?: 'idle' | 'tool_active' | string;
  openToolCount?: number;
  backgroundTaskCount?: number;
  openToolIds?: string[];
  backgroundTaskIds?: string[];
  livenessReason?: 'no_activity' | 'max_duration' | 'probe_unavailable';
  totalSilentMs?: number;
  maxDurationMs?: number;
  heartbeatCount?: number;
}

export interface GeminiToolHeartbeatPayload {
  sessionId?: string | null;
  inputId?: string | null;
  turnId?: string | null;
  silentMs?: number;
  maxDurationMs?: number;
  heartbeatCount?: number;
  reasons?: string[];
  backgroundTaskIds?: string[];
  openToolCount?: number;
  activeDescendantCount?: number;
  logDeltaBytes?: number;
  cpuDeltaMs?: number;
  ioDeltaBytes?: number;
}

export function formatShortGeminiTaskId(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const slashIdx = trimmed.lastIndexOf('/');
  return slashIdx >= 0 && slashIdx < trimmed.length - 1 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function formatTimeoutDuration(timeoutMs: unknown, useHours = true): string {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return 'timeout limit';
  if (useHours && ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${Math.round(ms / 60_000)} min`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1).replace(/\.0$/, '')} min`;
  return `${Math.max(1, Math.round(ms / 1000))} s`;
}

function formatHeartbeatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${Number(bytes.toFixed(1))} ${units[unit]}`;
}

function isPositiveMeasurement(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function formatGeminiToolHeartbeatSummary(payload: GeminiToolHeartbeatPayload): string {
  const {backgroundTaskIds, silentMs, logDeltaBytes, ioDeltaBytes, cpuDeltaMs} = payload;
  const parts: string[] = [];
  const ids = new Set<string>();
  for (const raw of Array.isArray(backgroundTaskIds) ? backgroundTaskIds : []) {
    const short = formatShortGeminiTaskId(raw);
    if (/^[\x21-\x7e]+$/.test(short)) ids.add(short);
    if (ids.size === 3) break;
  }
  if (ids.size) parts.push([...ids].join(', '));
  if (isPositiveMeasurement(silentMs)) parts.push(formatTimeoutDuration(silentMs));

  const deltas: string[] = [];
  if (isPositiveMeasurement(logDeltaBytes)) deltas.push(`log +${formatHeartbeatBytes(logDeltaBytes)}`);
  if (isPositiveMeasurement(ioDeltaBytes)) deltas.push(`I/O +${formatHeartbeatBytes(ioDeltaBytes)}`);
  if (isPositiveMeasurement(cpuDeltaMs)) {
    const cpu = cpuDeltaMs < 1000 ? `${cpuDeltaMs} ms` : `${Number((cpuDeltaMs / 1000).toFixed(1))} s`;
    deltas.push(`CPU +${cpu}`);
  }
  if (deltas.length) parts.push(deltas.join(', '));
  return `Active background work${parts.length ? ` (${parts.join('; ')})` : ''}`;
}

function formatSilenceContextDetails(
  payload: GeminiSilenceTimeoutPayload | null | undefined,
  extraBgTaskIds: readonly string[] = [],
): {dur: string; details: string} {
  // Legacy timeout events used minutes even for exact hours.
  const durMs = payload?.livenessReason === 'max_duration'
    ? (isPositiveMeasurement(payload.totalSilentMs)
      ? payload.totalSilentMs
      : isPositiveMeasurement(payload.maxDurationMs)
        ? payload.maxDurationMs
        : payload.timeoutMs)
    : payload?.timeoutMs;
  const dur = formatTimeoutDuration(durMs, payload?.livenessReason !== undefined);
  const parts: string[] = [];
  const rawBgIds = [
    ...(Array.isArray(payload?.backgroundTaskIds) ? payload.backgroundTaskIds : []),
    ...extraBgTaskIds,
  ];
  const bgIds: string[] = [];
  for (const raw of rawBgIds) {
    const short = formatShortGeminiTaskId(raw);
    if (short && !bgIds.includes(short)) bgIds.push(short);
  }
  if (bgIds.length === 1) {
    parts.push(`active background task: ${bgIds[0]}`);
  } else if (bgIds.length > 1) {
    parts.push(`active background tasks: ${bgIds.slice(0, 4).join(', ')}`);
  } else if (Number(payload?.backgroundTaskCount) > 0) {
    parts.push(`active background tasks: ${Number(payload?.backgroundTaskCount)}`);
  }
  if (Number(payload?.openToolCount) > 0) {
    parts.push(`open tools: ${Number(payload?.openToolCount)}`);
  }
  if (!parts.length && payload?.mode === 'idle') {
    parts.push('no active tools');
  }
  if (payload?.livenessReason === 'max_duration') {
    const limit = formatTimeoutDuration(payload.maxDurationMs ?? payload.totalSilentMs ?? payload.timeoutMs);
    parts.push(`max active tool limit (${limit}) reached`);
  } else if (payload?.livenessReason === 'no_activity') {
    parts.push('no task log, CPU, or I/O activity');
  }
  return {dur, details: parts.join('; ')};
}

export function formatGeminiSilenceTimeoutNotice(
  payload: GeminiSilenceTimeoutPayload | null | undefined,
): string {
  const {dur, details} = formatSilenceContextDetails(payload);
  return `Gemini did not respond for ${dur}${details ? ` (${details})` : ''}. Connection reset for state reconciliation.`;
}

export function formatGeminiSilenceTimeoutReconcileReason(
  payload: GeminiSilenceTimeoutPayload | null | undefined,
  extraBgTaskIds: readonly string[] = [],
  colleagueWake = false,
): string {
  const {dur, details} = formatSilenceContextDetails(payload, extraBgTaskIds);
  const subject = colleagueWake ? 'Turn after colleague wake' : 'Gemini turn';
  return `${subject} interrupted by silence timeout (${dur}${details ? `; ${details}` : ''}). Auto-retry stopped to avoid duplicating completed steps.`;
}

export function formatGeminiSilenceTimeoutMailReconcileReason(
  payload: GeminiSilenceTimeoutPayload | null | undefined,
  extraBgTaskIds: readonly string[] = [],
): string {
  const {dur, details} = formatSilenceContextDetails(payload, extraBgTaskIds);
  return `Mail turn was interrupted by Gemini silence timeout (${dur}${details ? `; ${details}` : ''}). Verify its receipt and actual outcome; automatic retry is disabled.`;
}
