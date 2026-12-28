// Validate the public timing tuple at the UI boundary, including old servers.
// Neither catalog ordering nor receipt/queue dates are evidence of a start.
export function utcTime(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time < Date.UTC(2000, 0, 1)) return NaN;
  const canonical = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction = '') => `.${fraction.padEnd(3, '0')}Z`);
  return new Date(time).toISOString() === canonical ? time : NaN;
}

export function provenStart(value: any) {
  const at = utcTime(value?.startedAt);
  const seconds = ['native_turn_started_at', 'native_task_started_at'].includes(value?.startSource);
  const milliseconds = value?.startSource === 'native_task_started_event';
  if (!Number.isFinite(at) || !(seconds && value.precision === 'seconds' && at % 1000 === 0 ||
    milliseconds && value.precision === 'milliseconds')) return null;
  return {at, uncertainty: seconds ? 999 : 0};
}

export function executionMatches(chat: any, execution: any): boolean {
  return execution?.version === 1 && typeof chat?.id === 'string' && !!chat.id &&
    execution.conversationId === chat.id && typeof chat.nativeId === 'string' && !!chat.nativeId &&
    execution.nativeSessionId === chat.nativeId && typeof execution.turnId === 'string' && !!execution.turnId.trim() &&
    (execution.inputId === null || typeof execution.inputId === 'string' && !!execution.inputId.trim());
}

export function executionStart(chat: any, execution: any, serverNow: unknown) {
  if (!executionMatches(chat, execution) || execution.phase !== 'running' || execution.startStatus !== 'known') return null;
  const start = provenStart(execution), sample = utcTime(serverNow);
  // Validate against the original sample, never against an advancing client clock.
  if (!start || !Number.isFinite(sample) || start.at > sample) return null;
  return start;
}

export function executionDispatchedStart(chat: any, execution: any, serverNow: unknown) {
  if (!executionMatches(chat, execution) || execution.phase !== 'running') return null;
  const at = utcTime(execution?.dispatchedAt), sample = utcTime(serverNow);
  if (!Number.isFinite(at) || !Number.isFinite(sample) || at > sample) return null;
  return {at, uncertainty: 0};
}

export type ClockSample = {serverNow: unknown; receivedAt: number};

// One store per accepted detail sample. Both tiny indicators see the same tick;
// the transcript does not subscribe. Transport latency is not added to the age.
export class ExecutionClock {
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private value: number;
  constructor(readonly sample?: ClockSample, private monotonic = () => performance.now()) {
    this.value = this.read();
  }
  private read() {
    const base = utcTime(this.sample?.serverNow), elapsed = this.monotonic() - (this.sample?.receivedAt ?? NaN);
    return Number.isFinite(elapsed) && elapsed >= 0 ? base + elapsed : NaN;
  }
  snapshot = () => this.value;
  tick = () => {
    const next = this.read();
    if (Object.is(next, this.value)) return;
    this.value = next;
    for (const listener of this.listeners) listener();
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.timer) { this.tick(); this.timer = setInterval(this.tick, 1000); }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { clearInterval(this.timer); this.timer = undefined; }
    };
  };
}

// A late response must not restore an earlier turn/session or earlier phase.
// Navigation is fenced by main's selected ID and request generation as well.
export function acceptExecutionDetail(
  previous: any,
  incoming: any,
  receivedAt: number,
  options?: {navigation?: boolean},
) {
  if (previous?.conversation?.id === incoming?.conversation?.id) {
    const oldRevision = utcTime(previous.conversation.updatedAt), revision = utcTime(incoming.conversation.updatedAt);
    const oldSample = utcTime(previous.serverNow), sample = utcTime(incoming.serverNow);
    if (revision < oldRevision) return previous;
    if (sample < oldSample) {
      if (options?.navigation || incoming.messageWindow !== previous.messageWindow) {
        return {
          ...incoming,
          serverNow: previous.serverNow,
          execution: previous.execution,
          clockSample: previous.clockSample,
        };
      }
      return previous;
    }
    if (sample === oldSample && previous.clockSample) {
      return {...incoming, clockSample: previous.clockSample};
    }
  }
  return {...incoming, clockSample: {serverNow: incoming.serverNow, receivedAt}};
}
