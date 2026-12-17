export interface GeminiApiErrorInfo {
  code: string;
  httpStatus?: number;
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
  /^⚠\s+([A-Z][A-Z0-9_]{2,40})(?:\s*\(code\s+(\d{3})\))?\s*:\s*([^\r\n]+)$/;

export function detectGeminiApiErrorText(text: string | null | undefined): GeminiApiErrorInfo | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600 || /[\r\n]/.test(trimmed)) return null;
  const match = GEMINI_API_ERROR_RE.exec(trimmed);
  if (!match) return null;
  const code = match[1];
  if (!GEMINI_UPSTREAM_CODES.has(code)) return null;
  const httpStatus = match[2] ? Number(match[2]) : undefined;
  const message = match[3].trim();
  if (!message) return null;
  const summary = httpStatus !== undefined ? `${code} (HTTP ${httpStatus})` : code;
  return {
    code,
    ...(httpStatus !== undefined ? {httpStatus} : {}),
    message,
    summary,
  };
}

export function formatGeminiApiInterruptionReason(info: Pick<GeminiApiErrorInfo, 'code' | 'summary'>): string {
  if (info.code === 'INVALID_ARGUMENT') {
    return `Turn interrupted by Gemini API error (${info.summary}). You can safely click "Continue"; if it repeats, ask the agent to run MCP tools (update_task, send_work, report_task) in separate turns, or run /compact or open a new chat.`;
  }
  return `Turn interrupted by Gemini API error (${info.summary}). Check which steps already completed before clicking "Continue".`;
}

export function buildMissingReportDetails(
  unfinishedSteps: number,
  hasOpenAgentPlan: boolean,
  apiError?: GeminiApiErrorInfo,
): {
  reason: string;
  extra: {
    unfinishedSteps?: number;
    apiError?: {code: string; httpStatus?: number; summary: string};
  };
} {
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
}

export function formatShortGeminiTaskId(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const slashIdx = trimmed.lastIndexOf('/');
  return slashIdx >= 0 && slashIdx < trimmed.length - 1 ? trimmed.slice(slashIdx + 1) : trimmed;
}

function formatTimeoutDuration(timeoutMs: unknown): string {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return 'timeout limit';
  if (ms >= 60_000 && ms % 60_000 === 0) return `${Math.round(ms / 60_000)} min`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1).replace(/\.0$/, '')} min`;
  return `${Math.max(1, Math.round(ms / 1000))} s`;
}

function formatSilenceContextDetails(
  payload: GeminiSilenceTimeoutPayload | null | undefined,
  extraBgTaskIds: readonly string[] = [],
): string {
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
  return parts.join('; ');
}

export function formatGeminiSilenceTimeoutNotice(
  payload: GeminiSilenceTimeoutPayload | null | undefined,
): string {
  const dur = formatTimeoutDuration(payload?.timeoutMs);
  const details = formatSilenceContextDetails(payload);
  return `Gemini did not respond for ${dur}${details ? ` (${details})` : ''}. Connection reset for state reconciliation.`;
}

export function formatGeminiSilenceTimeoutReconcileReason(
  payload: GeminiSilenceTimeoutPayload | null | undefined,
  extraBgTaskIds: readonly string[] = [],
  colleagueWake = false,
): string {
  const dur = formatTimeoutDuration(payload?.timeoutMs);
  const details = formatSilenceContextDetails(payload, extraBgTaskIds);
  const subject = colleagueWake ? 'Turn after colleague wake' : 'Gemini turn';
  return `${subject} interrupted by silence timeout (${dur}${details ? `; ${details}` : ''}). Auto-retry stopped to avoid duplicating completed steps.`;
}
