import fs from 'node:fs';
import path from 'node:path';
import type {CurrentExecution, GeminiProfileBinding, Message, Profile} from './types.ts';

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DEFAULT_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_TAIL_BYTES = 32 * 1024 * 1024;
const TIME_SLACK_BEFORE_MS = 10_000;
const DISPATCH_WINDOW_AFTER_MS = 180_000;
const TAIL_LOOKBACK_MARGIN_MS = 10 * 60_000;

const BG_LAUNCH_RE =
  /(?:^|\n)Tool is running as a background task with task id:\s*([^\s"'`<>()[\]{};,]+)/i;
const SYSTEM_BG_FINISH_RE =
  /Task id "([^"]+)" finished with result:/i;
const SYSTEM_SENDER_RE =
  /\bsender=([^\s]+)/i;
const TASK_STATUS_RE =
  /(?:^|\n)Task:\s*([^\s\r\n]+)\r?\nStatus:\s*([A-Z_]+)/gi;
const TASK_KILL_ERR_RE =
  /cannot kill task "([^"]+)":\s*task is not running/i;
const TASK_KILLED_RE =
  /(?:Killed|Stopped|Cancelled|Terminated)\s+task\s+"?([^\s"'`.,;()[\]{}]+)"?/gi;
const EMPTY_BG_LIST_RE =
  /\b(?:no (?:active |running )?background tasks|0 (?:active |running )?tasks)\b/i;

export interface GeminiTranscriptTurnItem {
  type: 'userMessage' | 'agentMessage' | 'toolCall';
  id: string;
  clientId?: string;
  content?: Array<{type: string; text: string}>;
  text?: string;
  phase?: 'commentary' | 'final_answer';
  status?: 'inProgress' | 'completed';
  name?: string;
  textTruncated?: boolean;
}

export interface GeminiTranscriptTurn {
  id: string;
  status: 'completed' | 'interrupted';
  items: GeminiTranscriptTurnItem[];
  source: 'gemini_transcript';
  transcriptFile: string;
}

export interface GeminiTranscriptReadOptions {
  currentExecution?: CurrentExecution | null;
  profileBinding?: GeminiProfileBinding | null;
  maxTailBytes?: number;
  chunkBytes?: number;
}

export interface GeminiTranscriptReadResult {
  turns: GeminiTranscriptTurn[];
  file: string | null;
  reason?: string;
}

interface RawTranscriptRecord {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: unknown;
  tool_calls?: Array<{name?: unknown; args?: Record<string, unknown>}>;
  truncated_fields?: unknown;
}

interface ParsedSegment {
  index: number;
  userCreatedAtMs: number;
  userRequestText: string | null;
  userTruncated: boolean;
  observedTurnIds: Set<string>;
  finalReportTurnIds: Set<string>;
  activeBackgroundTasks: Set<string>;
  bgTasksStartedAfterFinalReport: Set<string>;
  pendingToolCalls: number;
  hasPlannerError: boolean;
  lastModelRecord: RawTranscriptRecord | null;
  assistantTextCount: number;
  finalAssistantText: string;
  finalAssistantTruncated: boolean;
}

function normalizeTaskId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[.,;:!?)'"`]+$/, '');
  if (!cleaned || cleaned.length > 200 || /\s/.test(cleaned)) return null;
  return cleaned;
}

function parseTranscriptArg(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

export function extractGeminiUserRequestText(rawContent: unknown): string | null {
  if (typeof rawContent !== 'string') return null;
  const normalized = rawContent.replace(/\r\n/g, '\n');
  const openTag = '<USER_REQUEST>\n';
  if (normalized.startsWith(openTag)) {
    const bodyStart = openTag.length;
    const metaMarker = '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n';
    const metaIdx = normalized.lastIndexOf(metaMarker);
    if (metaIdx >= bodyStart) {
      return normalized.slice(bodyStart, metaIdx).trim();
    }
    const closeMarker = '\n</USER_REQUEST>';
    const closeIdx = normalized.lastIndexOf(closeMarker);
    if (closeIdx >= bodyStart && normalized.slice(closeIdx + closeMarker.length).trim() === '') {
      return normalized.slice(bodyStart, closeIdx).trim();
    }
    // Truncated USER_REQUEST without a matching closing tag must not be treated as exact text.
    return null;
  }
  if (normalized.includes('<USER_REQUEST>')) return null;
  return normalized.trim();
}

function isInsideRoot(resolvedFile: string, resolvedRoot: string): boolean {
  const normFile = process.platform === 'win32' ? resolvedFile.toLowerCase() : resolvedFile;
  const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normFile.startsWith(prefix);
}

/**
 * Resolve a safe non-symlink local Antigravity CLI transcript file strictly inside the
 * configured Gemini profile root. Prefers `transcript_full.jsonl` over `transcript.jsonl`.
 */
export function resolveSafeGeminiTranscriptFile(
  profile: Pick<Profile, 'path'> & {geminiAppDataDir?: string},
  sessionId: string,
  profileBinding?: GeminiProfileBinding | null,
): {file: string; isCompact: boolean} | null {
  if (!UUID_RE.test(sessionId)) return null;
  const app = profile.geminiAppDataDir || 'antigravity-cli';
  if (!profile.path || !path.isAbsolute(profile.path) || !app || /[\\/:]|^\.{1,2}$/.test(app)) {
    return null;
  }
  let resolvedRoot: string;
  try {
    const rootStat = fs.lstatSync(profile.path);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    resolvedRoot = fs.realpathSync(profile.path);
  } catch {
    return null;
  }
  if (profileBinding) {
    const expectedRoot =
      process.platform === 'win32'
        ? profileBinding.path.toLowerCase()
        : profileBinding.path;
    const actualRoot =
      process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    if (actualRoot !== expectedRoot || profileBinding.appDataDir !== app) return null;
  }

  const dirSegments = [app, 'brain', sessionId, '.system_generated', 'logs'];
  let cur = profile.path;
  for (const seg of dirSegments) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (!st.isDirectory() || st.isSymbolicLink()) return null;
    } catch {
      return null;
    }
  }

  for (const candidate of [
    {name: 'transcript_full.jsonl', isCompact: false},
    {name: 'transcript.jsonl', isCompact: true},
  ]) {
    const fullPath = path.join(cur, candidate.name);
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const resolvedFile = fs.realpathSync(fullPath);
      if (!isInsideRoot(resolvedFile, resolvedRoot)) return null;
      return {file: fullPath, isCompact: candidate.isCompact};
    } catch {
      continue;
    }
  }
  return null;
}

function readTailRecords(
  file: string,
  earliestNeededMs: number | null,
  maxTailBytes: number,
  chunkBytes: number,
): {records: RawTranscriptRecord[]; corrupt: boolean; reason?: string} {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return {records: [], corrupt: false, reason: 'not_a_file'};
    const fileSize = st.size;
    if (fileSize === 0) return {records: [], corrupt: false, reason: 'empty_file'};

    const chunks: Buffer[] = [];
    let offset = fileSize;
    let totalRead = 0;
    const lookbackCutoffMs =
      earliestNeededMs !== null ? earliestNeededMs - TAIL_LOOKBACK_MARGIN_MS : null;
    let coveredBeforeCutoff = false;

    while (offset > 0 && totalRead < maxTailBytes) {
      const toRead = Math.min(chunkBytes, offset, maxTailBytes - totalRead);
      offset -= toRead;
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const slice = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
      chunks.unshift(slice);
      totalRead += bytesRead;

      if (lookbackCutoffMs !== null && slice.includes('"USER_INPUT"')) {
        const text = slice.toString('utf8');
        const lines = text.split('\n');
        // Skip first and last fragment inside this chunk because they may be split across chunk boundaries.
        const startIdx = offset === 0 ? 0 : 1;
        const endIdx = lines.length - 1;
        for (let i = startIdx; i < endIdx; i++) {
          const line = lines[i].trim();
          if (!line.includes('"USER_INPUT"')) continue;
          try {
            const parsed = JSON.parse(line) as RawTranscriptRecord;
            if (parsed?.type === 'USER_INPUT' && typeof parsed.created_at === 'string') {
              const ms = Date.parse(parsed.created_at);
              if (Number.isFinite(ms) && ms <= lookbackCutoffMs) {
                coveredBeforeCutoff = true;
                break;
              }
            }
          } catch {
            // Line may still parse once concatenated or will be caught in strict parse below.
          }
        }
        if (coveredBeforeCutoff) break;
      }
    }

    const raw = Buffer.concat(chunks).toString('utf8');
    const lines = raw.split(/\r?\n/);
    let startLine = 0;
    if (offset > 0) {
      // Drop the potentially split leading line fragment when starting mid-file.
      startLine = 1;
    }

    let firstUserIndex = -1;
    for (let i = startLine; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      if (trimmed.includes('"USER_INPUT"')) {
        try {
          const rec = JSON.parse(trimmed) as RawTranscriptRecord;
          if (rec && typeof rec === 'object' && rec.type === 'USER_INPUT') {
            firstUserIndex = i;
            break;
          }
        } catch {
          // Wait until strict scan below if we haven't entered a segment yet.
        }
      }
    }
    if (firstUserIndex === -1) {
      return {records: [], corrupt: false, reason: 'no_user_input_in_tail'};
    }

    const records: RawTranscriptRecord[] = [];
    for (let i = firstUserIndex; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return {records: [], corrupt: true, reason: 'corrupt_jsonl_line'};
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {records: [], corrupt: true, reason: 'non_object_jsonl_line'};
      }
      records.push(parsed as RawTranscriptRecord);
    }
    return {records, corrupt: false};
  } catch {
    return {records: [], corrupt: false, reason: 'read_error'};
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function tryExtractReportPayload(content: string): {turnId: string; finalAfterTurn: boolean} | null {
  const normalized = content.replace(/\r\n/g, '\n');
  // MCP tool outputs in Antigravity CLI begin with Created At / Completed At headers followed by JSON.
  // Reject shell command outputs to prevent stdout spoofing.
  if (/(?:^|\n)Command exited with code\b/i.test(normalized)) return null;
  if (BG_LAUNCH_RE.test(normalized)) return null;
  const braceIdx = normalized.indexOf('{');
  if (braceIdx < 0) return null;
  const prefix = normalized.slice(0, braceIdx).trim();
  if (prefix) {
    const headerLines = prefix.split('\n').map((l) => l.trim()).filter(Boolean);
    const validHeaders = headerLines.every(
      (l) => l.startsWith('Created At:') || l.startsWith('Completed At:'),
    );
    if (!validHeaders) return null;
  }
  let obj: any;
  try {
    obj = JSON.parse(normalized.slice(braceIdx).trim());
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const effTurnId =
    typeof obj.effectiveReport?.turnId === 'string' && obj.effectiveReport.turnId.startsWith('gemini-')
      ? obj.effectiveReport.turnId
      : typeof obj.task?.report?.turnId === 'string' && obj.task.report.turnId.startsWith('gemini-')
        ? obj.task.report.turnId
        : null;
  if (!effTurnId) return null;
  const finalAfterTurn =
    obj.recorded === true &&
    obj.finalAfterTurn === true &&
    typeof obj.effectiveReport?.turnId === 'string' &&
    obj.effectiveReport.turnId === effTurnId;
  return {turnId: effTurnId, finalAfterTurn};
}

function parseSegments(records: RawTranscriptRecord[], isCompact: boolean): ParsedSegment[] {
  const rawSegments: RawTranscriptRecord[][] = [];
  for (const r of records) {
    if (r.type === 'USER_INPUT') {
      rawSegments.push([r]);
    } else if (rawSegments.length) {
      rawSegments[rawSegments.length - 1].push(r);
    }
  }

  return rawSegments.map((segRecords, index) => {
    const userRec = segRecords[0];
    const userTruncated =
      Array.isArray(userRec.truncated_fields) && userRec.truncated_fields.includes('content');
    const userCreatedAtMs =
      typeof userRec.created_at === 'string' ? Date.parse(userRec.created_at) : Number.NaN;
    const userRequestText = userTruncated ? null : extractGeminiUserRequestText(userRec.content);

    const observedTurnIds = new Set<string>();
    const finalReportTurnIds = new Set<string>();
    const activeBackgroundTasks = new Set<string>();
    const bgTasksStartedAfterFinalReport = new Set<string>();
    let pendingToolCalls = 0;
    let hasPlannerError = false;
    let lastModelRecord: RawTranscriptRecord | null = null;
    let assistantTextCount = 0;
    let finalAssistantText = '';
    let finalAssistantTruncated = false;

    // Context of the latest PLANNER_RESPONSE wave so GENERIC outputs can be matched to trusted tools.
    let waveHasAgentWorkspaceReportCall = false;
    let waveHasManageTaskCall = false;
    let waveManageTaskKillIds = new Set<string>();
    let waveHasManageTaskList = false;

    for (let i = 1; i < segRecords.length; i++) {
      const r = segRecords[i];
      const content = typeof r.content === 'string' ? r.content : '';

      if (r.source === 'SYSTEM' && r.type === 'SYSTEM_MESSAGE') {
        const mFinish = SYSTEM_BG_FINISH_RE.exec(content);
        const finishedId = normalizeTaskId(mFinish?.[1]);
        if (finishedId) {
          activeBackgroundTasks.delete(finishedId);
          bgTasksStartedAfterFinalReport.delete(finishedId);
        } else {
          const mSender = SYSTEM_SENDER_RE.exec(content);
          const senderId = normalizeTaskId(mSender?.[1]);
          if (senderId && activeBackgroundTasks.has(senderId) && /finished with result/i.test(content)) {
            activeBackgroundTasks.delete(senderId);
            bgTasksStartedAfterFinalReport.delete(senderId);
          }
        }
        continue;
      }

      if (r.source !== 'MODEL') continue;
      lastModelRecord = r;

      if (r.type === 'PLANNER_RESPONSE') {
        if (r.status !== 'DONE') {
          hasPlannerError = true;
        }
        const tcs = Array.isArray(r.tool_calls) ? r.tool_calls : [];
        if (tcs.length > 0) {
          pendingToolCalls += tcs.length;
          waveHasAgentWorkspaceReportCall = false;
          waveHasManageTaskCall = false;
          waveManageTaskKillIds = new Set<string>();
          waveHasManageTaskList = false;
          for (const tc of tcs) {
            const name = typeof tc?.name === 'string' ? tc.name : '';
            const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
            if (name === 'call_mcp_tool') {
              const server = parseTranscriptArg(args.ServerName);
              const tool = parseTranscriptArg(args.ToolName);
              if (
                server === 'agent_workspace' &&
                (tool === 'report_task' || tool === 'report_work' || tool === 'update_task')
              ) {
                waveHasAgentWorkspaceReportCall = true;
              }
            } else if (name === 'manage_task') {
              waveHasManageTaskCall = true;
              const action = parseTranscriptArg(args.Action).toLowerCase();
              if (action === 'kill') {
                const tid = normalizeTaskId(parseTranscriptArg(args.TaskId));
                if (tid) waveManageTaskKillIds.add(tid);
              } else if (action === 'list') {
                waveHasManageTaskList = true;
              }
            }
          }
        }
        if (content.trim().length > 0) {
          assistantTextCount++;
          finalAssistantText = content;
          finalAssistantTruncated =
            isCompact &&
            Array.isArray(r.truncated_fields) &&
            r.truncated_fields.includes('content');
        }
        continue;
      }

      if (r.type === 'GENERIC') {
        if (pendingToolCalls > 0) pendingToolCalls--;
        const statusUpper = typeof r.status === 'string' ? r.status.toUpperCase() : '';

        if (statusUpper === 'RUNNING') {
          const bgMatch = BG_LAUNCH_RE.exec(content);
          const tid = normalizeTaskId(bgMatch?.[1]);
          if (tid) {
            activeBackgroundTasks.add(tid);
            if (finalReportTurnIds.size > 0) {
              bgTasksStartedAfterFinalReport.add(tid);
            }
          }
          continue;
        }

        if (waveHasAgentWorkspaceReportCall && statusUpper === 'DONE') {
          const payload = tryExtractReportPayload(content);
          if (payload) {
            observedTurnIds.add(payload.turnId);
            if (payload.finalAfterTurn) {
              finalReportTurnIds.add(payload.turnId);
              // Clear any previous post-report tracker for earlier reports in the same turn.
              bgTasksStartedAfterFinalReport.clear();
            }
          }
        }

        if (waveHasManageTaskCall) {
          for (const m of content.matchAll(TASK_STATUS_RE)) {
            const tid = normalizeTaskId(m[1]);
            if (!tid) continue;
            if (m[2].toUpperCase() === 'RUNNING') {
              activeBackgroundTasks.add(tid);
            } else {
              activeBackgroundTasks.delete(tid);
              bgTasksStartedAfterFinalReport.delete(tid);
            }
          }
          const killErr = TASK_KILL_ERR_RE.exec(content);
          const killErrId = normalizeTaskId(killErr?.[1]);
          if (killErrId) {
            activeBackgroundTasks.delete(killErrId);
            bgTasksStartedAfterFinalReport.delete(killErrId);
          }
          if (statusUpper === 'DONE') {
            for (const m of content.matchAll(TASK_KILLED_RE)) {
              const tid = normalizeTaskId(m[1]);
              if (tid) {
                activeBackgroundTasks.delete(tid);
                bgTasksStartedAfterFinalReport.delete(tid);
              }
            }
            if (waveManageTaskKillIds.size === 1 && /kill|stop|cancel|terminat|success/i.test(content)) {
              for (const tid of waveManageTaskKillIds) {
                activeBackgroundTasks.delete(tid);
                bgTasksStartedAfterFinalReport.delete(tid);
              }
            }
            if (waveHasManageTaskList && EMPTY_BG_LIST_RE.test(content)) {
              activeBackgroundTasks.clear();
              bgTasksStartedAfterFinalReport.clear();
            }
          }
        }
      }
    }

    return {
      index,
      userCreatedAtMs,
      userRequestText,
      userTruncated,
      observedTurnIds,
      finalReportTurnIds,
      activeBackgroundTasks,
      bgTasksStartedAfterFinalReport,
      pendingToolCalls,
      hasPlannerError,
      lastModelRecord,
      assistantTextCount,
      finalAssistantText,
      finalAssistantTruncated,
    };
  });
}

function matchSegmentForMessage(
  segments: ParsedSegment[],
  message: Message,
  currentExecution?: CurrentExecution | null,
): ParsedSegment | null {
  const expectedTurnId = 'gemini-' + message.id;

  // 1. Exact cryptographic-grade turnId match via verified agent_workspace MCP report/update output.
  const byTurnId = segments.filter(
    (s) => s.finalReportTurnIds.has(expectedTurnId) || s.observedTurnIds.has(expectedTurnId),
  );
  if (byTurnId.length === 1) return byTurnId[0];
  if (byTurnId.length > 1) return null;

  // 2. Fallback: exact unambiguous <USER_REQUEST> text + time-window match (when no report_task was emitted).
  const normalizedMsgText = normalizeText(message.text || '');
  if (!normalizedMsgText) return null;
  const msgCreatedMs = Date.parse(message.createdAt || '');
  if (!Number.isFinite(msgCreatedMs)) return null;

  const execMatchesMsg =
    currentExecution &&
    currentExecution.inputId === message.id &&
    (currentExecution.dispatchedAt || currentExecution.startedAt);
  const dispatchRefMs = execMatchesMsg
    ? Date.parse(currentExecution.dispatchedAt || currentExecution.startedAt || '')
    : Number.NaN;

  const candidates = segments.filter((s) => {
    if (s.userTruncated || s.userRequestText === null) return false;
    if (s.userRequestText !== normalizedMsgText) return false;
    if (!Number.isFinite(s.userCreatedAtMs)) return false;
    // Never match a segment that is already proven to belong to a different turnId.
    if (s.observedTurnIds.size > 0 && !s.observedTurnIds.has(expectedTurnId)) return false;
    if (s.userCreatedAtMs < msgCreatedMs - TIME_SLACK_BEFORE_MS) return false;
    if (Number.isFinite(dispatchRefMs)) {
      // Gemini's currentExecution.dispatchedAt is stamped on turn/started (first model
      // event/thought), which on large 400k+ contexts with xhigh thinking can lag
      // USER_INPUT.created_at by >15-60s. Never reject segments between msgCreatedMs
      // and dispatchRefMs; keep strict upper bound relative to dispatchRefMs.
      const lowerBoundMs = Math.min(msgCreatedMs, dispatchRefMs) - TIME_SLACK_BEFORE_MS;
      const upperBoundMs = Math.max(msgCreatedMs, dispatchRefMs) + DISPATCH_WINDOW_AFTER_MS;
      if (s.userCreatedAtMs < lowerBoundMs || s.userCreatedAtMs > upperBoundMs) {
        return false;
      }
    }
    return true;
  });

  return candidates.length === 1 ? candidates[0] : null;
}

function buildTurnFromSegment(
  seg: ParsedSegment,
  message: Message,
  transcriptFile: string,
): GeminiTranscriptTurn {
  const turnId = 'gemini-' + message.id;
  const items: GeminiTranscriptTurnItem[] = [
    {
      type: 'userMessage',
      id: turnId + '-user',
      clientId: message.id,
      content: [{type: 'text', text: message.text || ''}],
    },
  ];

  const lastIsFinalDone =
    seg.lastModelRecord?.type === 'PLANNER_RESPONSE' &&
    seg.lastModelRecord?.status === 'DONE' &&
    (!Array.isArray(seg.lastModelRecord.tool_calls) || seg.lastModelRecord.tool_calls.length === 0) &&
    typeof seg.lastModelRecord.content === 'string' &&
    seg.lastModelRecord.content.trim().length > 0;

  const hasConfirmedFinalReport = seg.finalReportTurnIds.has(turnId);
  const onlyPreReportBgTasks =
    hasConfirmedFinalReport && seg.bgTasksStartedAfterFinalReport.size === 0;
  const hasBlockingBgTasks =
    seg.activeBackgroundTasks.size > 0 && !onlyPreReportBgTasks;
  const hasUnfinishedSync = seg.pendingToolCalls > 0;

  if (lastIsFinalDone && !hasUnfinishedSync && !hasBlockingBgTasks) {
    const suffix =
      seg.assistantTextCount > 1 ? `-assistant-${seg.assistantTextCount}` : '-assistant';
    items.push({
      type: 'agentMessage',
      id: turnId + suffix,
      text: seg.finalAssistantText,
      phase: 'final_answer',
      ...(seg.finalAssistantTruncated ? {textTruncated: true} : {}),
    });
    return {
      id: turnId,
      status: 'completed',
      items,
      source: 'gemini_transcript',
      transcriptFile,
    };
  }

  // Turn was confirmed in native transcript, but did NOT reach a safe final boundary.
  if (hasUnfinishedSync) {
    items.push({
      type: 'toolCall',
      id: turnId + '-unfinished-tool',
      status: 'inProgress',
      name: 'unfinished_sync_tool',
    });
  }
  if (hasBlockingBgTasks) {
    let idx = 0;
    for (const bgId of seg.activeBackgroundTasks) {
      items.push({
        type: 'toolCall',
        id: `${turnId}-bg-${++idx}`,
        status: 'inProgress',
        name: bgId,
      });
    }
  }
  return {
    id: turnId,
    status: 'interrupted',
    items,
    source: 'gemini_transcript',
    transcriptFile,
  };
}

/**
 * Safely inspect a local Antigravity CLI transcript (`transcript_full.jsonl` / `transcript.jsonl`)
 * to recover confirmed turn outcomes for uncertain Gemini messages during `reconcile()`.
 *
 * Fail-closed guarantees:
 * - Rejects non-UUID session IDs, symlinks/junctions, or paths escaping the Gemini profile root.
 * - Rejects corrupt or mid-write truncated JSONL tails.
 * - Matches each message only via exact `agent_workspace` `turnId` proof or a unique exact
 *   `<USER_REQUEST>` text + timestamp match (never guesses, enforces 1-to-1 uniqueness).
 * - Preserves `hasUnfinishedTools` whenever synchronous tools or background tasks remain open
 *   without a confirmed `report_task(finalAfterTurn=true)` followed by a final `PLANNER_RESPONSE`.
 */
export function readGeminiTranscriptTurns(
  profile: Pick<Profile, 'path'> & {geminiAppDataDir?: string},
  sessionId: string,
  uncertainMessages: Message[],
  options: GeminiTranscriptReadOptions = {},
): GeminiTranscriptReadResult {
  if (!uncertainMessages.length) return {turns: [], file: null, reason: 'no_uncertain_messages'};
  const resolved = resolveSafeGeminiTranscriptFile(profile, sessionId, options.profileBinding);
  if (!resolved) return {turns: [], file: null, reason: 'transcript_unavailable'};

  const createdTimes = uncertainMessages
    .map((m) => Date.parse(m.createdAt || ''))
    .filter((ms) => Number.isFinite(ms));
  const earliestNeededMs = createdTimes.length ? Math.min(...createdTimes) : null;

  const tail = readTailRecords(
    resolved.file,
    earliestNeededMs,
    options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES,
    options.chunkBytes ?? DEFAULT_CHUNK_BYTES,
  );
  if (tail.corrupt || !tail.records.length) {
    return {turns: [], file: resolved.file, reason: tail.reason || 'no_records'};
  }

  const segments = parseSegments(tail.records, resolved.isCompact);
  if (!segments.length) return {turns: [], file: resolved.file, reason: 'no_segments'};

  // Enforce strict 1-to-1 segment-to-message mapping (fail-closed on any collision).
  const matchedPairs: Array<{message: Message; segment: ParsedSegment}> = [];
  const segmentClaimCount = new Map<number, number>();
  for (const message of uncertainMessages) {
    const seg = matchSegmentForMessage(segments, message, options.currentExecution);
    if (!seg) continue;
    matchedPairs.push({message, segment: seg});
    segmentClaimCount.set(seg.index, (segmentClaimCount.get(seg.index) || 0) + 1);
  }

  const turns: GeminiTranscriptTurn[] = [];
  for (const {message, segment} of matchedPairs) {
    if ((segmentClaimCount.get(segment.index) || 0) !== 1) continue;
    turns.push(buildTurnFromSegment(segment, message, resolved.file));
  }

  return {
    turns,
    file: resolved.file,
    ...(turns.length ? {} : {reason: 'no_unambiguous_match'}),
  };
}
