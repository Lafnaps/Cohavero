import type {Engine} from './types.ts';
import {containsSensitiveText} from './worker-context-input.ts';
import {redactWorkerSecrets, type WorkerLiveTelemetry, type WorkerTelemetryPhase} from './worker-pool-schema.ts';

const LOG_BYTES = 64 * 1024;
const MAX_TEXT = 1024 * 1024;
const MAX_LINE = 8 * MAX_TEXT;
const MAX_TRACKED = 256;
const CODEX_TOOLS = new Set(['command_execution', 'tool_call', 'mcp_tool_call', 'file_change', 'web_search']);

type Fields = Record<string, unknown>;

function boundTracked<K>(entries: Set<K> | Map<K, unknown>): void {
  if (entries.size > MAX_TRACKED) entries.delete(entries.keys().next().value!);
}

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function usageTokens(value: unknown, preferTotal = true): number | null {
  const usage = fields(value);
  const total = count(usage.total_tokens);
  if (preferTotal && total !== null) return total;
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  return input === null && output === null ? total : (input ?? 0) + (output ?? 0);
}

// Only names and file basenames belong in the live view. Never pass command lines,
// tool output, prompts or model text to the activity log.
export function sanitizeTelemetryLabel(raw: string): string | null {
  const text = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
  if (!text || redactWorkerSecrets(text) !== text || containsSensitiveText(text) || containsSensitiveText(raw) ||
      /(?:\.env\b|auth\.json|credentials\.json|\.ssh\b|\.pem\b|\.key\b|id_rsa|id_ed25519|bearer|(?:token|secret|password|api[_-]?key)[\s:=]|:\/\/|@)/i.test(text)) {
    return null;
  }
  const name = text.split(/[\\/]/).pop()?.trim();
  if (!name || !/^[\w. :()+-]+$/.test(name) || name === '.' || name === '..') return null;
  return name.slice(0, 80);
}

function toolLabel(name: unknown, parameters?: unknown): string {
  const tool = typeof name === 'string' && /^[\w.:-]+$/.test(name) ? sanitizeTelemetryLabel(name) : null;
  const args = fields(parameters);
  const path = args.Path ?? args.path ?? args.AbsolutePath ?? args.file_path;
  const file = typeof path === 'string' ? sanitizeTelemetryLabel(path) : null;
  return (file ? (tool ?? 'tool') + ': ' + file : tool ?? 'tool').slice(0, 80);
}

export class WorkerStreamTelemetryTracker {
  private pending = '';
  private skippingLine = false;
  private fallback = '';
  private streaming = false;
  private finalAnswerText = '';
  private lastAgentMessageText = '';
  private accumulatedResponse = '';
  private readonly openToolIds = new Map<string, string>();
  private readonly stepTokens = new Map<number | string, number>();
  private readonly seenResponseSteps = new Set<number>();
  private readonly seenItemIds = new Set<string>();
  private readonly completedIds = new Set<string>();
  private seenUserInput = false;
  private readonly eventLog: string[] = [];
  private logBytes = 0;
  private phase: WorkerTelemetryPhase = 'starting';
  private lastActivityAt = new Date().toISOString();
  private activitySeq = 0;
  private steps = 0;
  private toolCalls = 0;
  private lastTool: string | null = null;
  private tokens: number | null = null;

  constructor(private readonly engine: Engine, private readonly onActivity?: (data: WorkerLiveTelemetry) => void) {}

  snapshot(): WorkerLiveTelemetry {
    return {
      phase: this.phase, lastActivityAt: this.lastActivityAt, activitySeq: this.activitySeq,
      steps: this.steps, toolCalls: this.toolCalls, openTools: this.openToolIds.size,
      lastTool: this.lastTool, tokens: this.tokens,
    };
  }

  hasOpenTools(): boolean {
    return this.openToolIds.size > 0;
  }

  isStreaming(): boolean {
    return this.streaming;
  }

  acceptsPlainOutput(): boolean {
    return !this.streaming && !this.skippingLine && !this.pending.trimStart().startsWith('{');
  }

  // Keep the original stdout for legacy callers. JSONL can contain tool inputs,
  // so expose only the sanitized log once a stream has been identified.
  diagnosticOutput(): string {
    return this.streaming ? this.formatActivityLog() : this.fallback;
  }

  feedChunk(chunk: string): boolean {
    const before = this.activitySeq;
    if (!this.streaming && this.fallback.length < MAX_TEXT) this.fallback += chunk.slice(0, MAX_TEXT - this.fallback.length);
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf('\n', offset);
      const end = newline < 0 ? chunk.length : newline;
      if (this.pending.length + end - offset > MAX_LINE) this.skippingLine = true;
      if (!this.skippingLine) this.pending += chunk.slice(offset, end);
      if (newline < 0) break;
      this.flush();
      offset = newline + 1;
    }
    return this.activitySeq !== before;
  }

  flush(): void {
    const line = this.skippingLine ? '' : this.pending.trim();
    this.pending = '';
    this.skippingLine = false;
    if (!line) return;
    let event: Fields;
    try {
      event = fields(JSON.parse(line));
    } catch {
      if (/^\{\s*"(?:type|event)"\s*:/.test(line)) {
        this.streaming = true;
        this.fallback = '';
      } else if (!this.streaming && !line.startsWith('{')) {
        this.recordProgress('plain output');
      }
      return;
    }
    const label = this.engine === 'codex' ? this.codex(event)
      : this.engine === 'gemini' ? this.gemini(event) : this.claude(event);
    if (!label) {
      if (typeof event.type !== 'string' && typeof event.event !== 'string') return;
      if (typeof event.response === 'string' || typeof event.result === 'string' || typeof event.text === 'string') return;
    }
    this.streaming = true;
    this.fallback = '';
    if (label === 'error' || label === 'turn.failed') this.logOnly(label);
    else if (label) this.recordProgress(label);
  }

  private logOnly(label: string, at = new Date().toISOString()): void {
    const line = at + ' ' + label;
    this.eventLog.push(line);
    this.logBytes += Buffer.byteLength(line) + 1;
    while (this.logBytes > LOG_BYTES) this.logBytes -= Buffer.byteLength(this.eventLog.shift()!) + 1;
  }

  private recordProgress(label: string): void {
    this.activitySeq++;
    this.lastActivityAt = new Date().toISOString();
    this.logOnly(label, this.lastActivityAt);
    this.onActivity?.(this.snapshot());
  }

  // Keep the cumulative total even when old per-step high water marks expire.
  private trackUsage(key: number | string, used: number | null): boolean {
    if (used === null) return false;
    const previous = this.stepTokens.get(key) ?? 0;
    if (used < previous) return false;
    this.tokens = (this.tokens ?? 0) + (used - previous);
    this.stepTokens.set(key, used);
    boundTracked(this.stepTokens);
    return used > previous;
  }

  private openTool(id: string, label: string, allowRename = false): boolean {
    id = id.slice(0, 128);
    if (!id || this.completedIds.has(id)) return false;
    const previous = this.openToolIds.get(id);
    if (previous !== undefined && (!allowRename || previous === label)) return false;
    if (previous === undefined) this.toolCalls++;
    this.openToolIds.set(id, label);
    boundTracked(this.openToolIds);
    this.lastTool = label;
    this.phase = 'tool';
    return true;
  }

  private closeTool(id: unknown): boolean {
    // Providers can omit the start, so only a prior completion proves a replay.
    if (typeof id === 'string' && id) {
      const normId = id.slice(0, 128);
      if (this.completedIds.has(normId)) return false;
      this.completedIds.add(normId);
      boundTracked(this.completedIds);
      this.openToolIds.delete(normId);
    }
    this.steps++;
    this.phase = this.hasOpenTools() ? 'tool' : 'thinking';
    return true;
  }

  private codex(event: Fields): string | null {
    const item = fields(event.item);
    const kind = typeof item.type === 'string' ? item.type : '';
    switch (event.type) {
      case 'thread.started':
      case 'turn.started':
        this.stepTokens.clear();
        this.phase = 'thinking';
        return event.type;
      case 'item.started': {
        if (typeof item.id !== 'string') return null;
        if (CODEX_TOOLS.has(kind)) {
          if (!this.openTool(item.id, toolLabel(item.tool ?? kind))) return null;
          return 'item.started ' + this.lastTool;
        }
        const id = item.id.slice(0, 128);
        if (!id || this.completedIds.has(id) || this.seenItemIds.has(id)) return null;
        this.seenItemIds.add(id);
        boundTracked(this.seenItemIds);
        return 'item.started';
      }
      case 'item.completed': {
        if (!this.closeTool(item.id)) return null;
        if (kind === 'agent_message' && typeof item.text === 'string' && item.text) {
          this.lastAgentMessageText = item.text.slice(0, MAX_TEXT);
          if (item.phase === 'final_answer') this.finalAnswerText = this.lastAgentMessageText;
          this.phase = this.hasOpenTools() ? 'tool' : 'responding';
        }
        if (kind === 'reasoning') this.phase = 'thinking';
        const type = CODEX_TOOLS.has(kind) || kind === 'agent_message' || kind === 'reasoning' ? ' ' + kind : '';
        const exit = Number.isSafeInteger(item.exit_code) ? ' exit=' + item.exit_code : '';
        return 'item.completed' + type + exit;
      }
      case 'turn.completed': {
        const increased = this.trackUsage('turn', usageTokens(event.usage, false));
        if (!increased && this.phase === 'responding' && !this.hasOpenTools()) return null;
        this.openToolIds.clear();
        this.phase = 'responding';
        return event.type;
      }
      case 'turn.failed':
      case 'error':
        return event.type;
      default:
        return null;
    }
  }

  private gemini(event: Fields): string | null {
    if (event.event === 'init') {
      this.phase = 'thinking';
      return 'init';
    }
    if (event.event === 'result') {
      const result = fields(event.result);
      if (typeof result.response === 'string') this.finalAnswerText = result.response.slice(0, MAX_TEXT);
      this.tokens = usageTokens(result.usage) ?? this.tokens;
      this.openToolIds.clear();
      this.phase = 'responding';
      return 'result';
    }
    if (event.event !== 'step_update') return null;
    const step = fields(event.step_update);
    const index = count(step.step_index);
    const increased = this.trackUsage(index ?? -1, usageTokens(step.usage));
    if (step.step_type === 'tool' && index !== null) {
      const id = 'step:' + index;
      if (step.state === 'ACTIVE') {
        const info = fields(step.tool_info);
        if (!this.openTool(id, toolLabel(step.tool_name ?? info.name, info.parameters), true)) return null;
        return 'tool ACTIVE ' + this.lastTool;
      }
      if (step.state === 'DONE') {
        if (!this.closeTool(id)) return null;
        return 'tool DONE';
      }
    }
    if (step.step_type === 'agent_response') {
      const newStep = index !== null && !this.seenResponseSteps.has(index);
      if (newStep) {
        this.seenResponseSteps.add(index);
        boundTracked(this.seenResponseSteps);
        this.steps++;
      }
      const delta = typeof step.text_delta === 'string' ? step.text_delta : '';
      if (!delta && !increased && !newStep && this.phase === 'responding') return null;
      this.phase = 'responding';
      this.accumulatedResponse += delta.slice(0, MAX_TEXT - this.accumulatedResponse.length);
      return 'agent_response';
    }
    if (step.step_type === 'user_input' && !this.seenUserInput) {
      this.seenUserInput = true;
      return 'user_input';
    }
    return null;
  }

  private claude(event: Fields): string | null {
    if (event.type === 'system' && event.subtype === 'init') {
      this.phase = 'thinking';
      return 'system init';
    }
    if (event.type === 'result') {
      if (typeof event.result === 'string') this.finalAnswerText = event.result.slice(0, MAX_TEXT);
      this.tokens = usageTokens(event.usage) ?? this.tokens;
      this.openToolIds.clear();
      this.phase = 'responding';
      return 'result';
    }
    if (event.type !== 'assistant' && event.type !== 'user') return null;
    const message = fields(event.message);
    const assistant = event.type === 'assistant';
    const messageId = typeof message.id === 'string' ? message.id.slice(0, 128) : -1;
    if (!assistant) this.stepTokens.delete(-1);
    const increased = assistant && this.trackUsage(messageId, usageTokens(message.usage));
    let label = null;
    let duplicateTool = false;
    for (const raw of Array.isArray(message.content) ? message.content : []) {
      const block = fields(raw);
      if (assistant && block.type === 'tool_use' && typeof block.id === 'string') {
        if (this.openTool(block.id, toolLabel(block.name, block.input))) label = 'tool_use ' + this.lastTool;
        else duplicateTool = true;
      } else if (assistant && block.type === 'text' && typeof block.text === 'string' && block.text) {
        this.lastAgentMessageText += block.text.slice(0, MAX_TEXT - this.lastAgentMessageText.length);
        this.phase = 'responding';
        label ??= 'assistant';
      } else if (!assistant && block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
        if (this.closeTool(block.tool_use_id)) label = 'tool_result';
      }
    }
    return label ?? (increased && !duplicateTool ? 'assistant' : null);
  }

  extractFinalText(): string {
    if (this.streaming) return this.finalAnswerText.trim() || this.accumulatedResponse.trim() || this.lastAgentMessageText.trim();
    const text = this.fallback.trim();
    try {
      const value = fields(JSON.parse(text));
      for (const key of ['response', 'result', 'text']) {
        const answer = value[key];
        if (typeof answer === 'string') return answer.trim();
      }
    } catch { /* Legacy plain text. */ }
    return text;
  }

  formatActivityLog(): string {
    return this.eventLog.join('\n');
  }
}
