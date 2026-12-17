import type {Store} from './store.ts';
import type {Conversation, CurrentExecution, ExecutionBinding} from './types.ts';

type Timing = Pick<CurrentExecution, 'startedAt' | 'startStatus' | 'startSource' | 'precision'>;
const minimum = Date.UTC(2000, 0, 1);
const id = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,100}$/.test(v);
const empty = (startStatus: Timing['startStatus'] = 'unavailable'): Timing =>
  ({startedAt: null, startStatus, startSource: null, precision: null});
const timingOnly = ({startedAt, startStatus, startSource, precision}: Timing): Timing =>
  ({startedAt, startStatus, startSource, precision});

function known(value: Timing, now: number): boolean {
  if (value.startStatus !== 'known' || typeof value.startedAt !== 'string') return false;
  const at = Date.parse(value.startedAt);
  if (!Number.isFinite(at) || at < minimum || at > now || new Date(at).toISOString() !== value.startedAt) return false;
  return value.startSource === 'native_task_started_event' ? value.precision === 'milliseconds'
    : ['native_turn_started_at', 'native_task_started_at'].includes(value.startSource || '') && value.precision === 'seconds' && at % 1000 === 0;
}

function nativeStart(value: unknown, now: number): Timing {
  // The protocol's number is Unix seconds (i64), not milliseconds or a string.
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum / 1000 || value > Math.floor(now / 1000)) return empty();
  return {startedAt: new Date(value * 1000).toISOString(), startStatus: 'known', startSource: 'native_turn_started_at', precision: 'seconds'};
}

export function mergeExecutionStart(previous: Timing | undefined, incoming: Timing, now: number): Timing {
  if (previous?.startStatus === 'conflict') return empty('conflict');
  const a = previous && known(previous, now) ? timingOnly(previous) : undefined;
  const b = known(incoming, now) ? timingOnly(incoming) : undefined;
  if (!a) return b || empty(incoming.startStatus === 'conflict' ? 'conflict' : 'unavailable');
  if (!b) return a; // A later null ACK must not erase a confirmed start.
  const x = Date.parse(a.startedAt!), y = Date.parse(b.startedAt!);
  const compatible = a.precision === 'seconds' || b.precision === 'seconds'
    ? Math.floor(x / 1000) === Math.floor(y / 1000) : x === y;
  if (!compatible) return empty('conflict');
  // A second-wide observation never becomes a fabricated millisecond instant.
  return a.precision === 'seconds' ? a : b.precision === 'seconds' ? b : a;
}

/** Metadata only. Never chooses, sends, steers, completes, or requeues an input. */
export class ExecutionTiming {
  constructor(private store: Store, private now = Date.now) {}

  identity(c: Conversation): ExecutionBinding {
    return {nativeSessionId: c.nativeId || '', engine: c.engine, profile: c.profile, executionHostId: c.executionHostId || null, ...(c.engine==='gemini'?{profileBinding:c.profileBinding}:{})};
  }
  private matches(c: Conversation, binding?: ExecutionBinding): boolean {
    return !!binding && binding.nativeSessionId === c.nativeId && binding.engine === c.engine &&
      binding.profile === c.profile && binding.executionHostId === (c.executionHostId || null) &&
      (c.engine!=="gemini" || !!c.profileBinding && JSON.stringify(binding.profileBinding)===JSON.stringify(c.profileBinding));
  }
  private current(c: Conversation): CurrentExecution | undefined {
    const e = c.currentExecution;
    return id(c.nativeId) && e?.version === 1 && e.conversationId === c.id && e.nativeSessionId === c.nativeId && id(e.turnId) &&
      (e.phase === 'running' || e.phase === 'finished') && this.matches(c, c.executionBinding) ? e : undefined;
  }
  private save(c: Conversation, execution: CurrentExecution, pendingInputId: string | null = null) {
    this.store.update(c.id, {currentExecution: execution, executionBinding: {
      ...this.identity(c), pendingInputId,
      previousTurnId: this.matches(c, c.executionBinding) ? c.executionBinding?.previousTurnId : null,
    }});
  }
  begin(chat: string, inputId: string) {
    const c = this.store.get(chat), previous = this.current(c);
    this.store.update(chat, {currentExecution: null, executionBinding: {
      ...this.identity(c), pendingInputId: inputId, previousTurnId: previous?.turnId || c.executionBinding?.previousTurnId || null,
    }});
  }
  private terminalTurn(chat: string, turnId: string): boolean {
    return !!this.store.db.prepare(`SELECT 1 FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.conversation_id=? AND
      json_extract(coalesce(d.data_json,j.data),'$.nativeTurnId')=? AND json_extract(coalesce(d.data_json,j.data),'$.role') IN ('user','system') AND
      json_extract(coalesce(d.data_json,j.data),'$.status') IN ('completed','interrupted','failed','cancelled') LIMIT 1`).get(chat, turnId);
  }
  private input(chat: string, inputId: string) {
    const m = this.store.message(inputId);
    return m && m.conversationId === chat && m.role !== 'assistant' ? m : undefined;
  }
  private observe(c: Conversation, turn: any, inputId: string | null, finished = false) {
    const previous = this.current(c), same = previous?.turnId === turn.id;
    const now = this.now();
    const timing = c.engine === 'codex' && !c.executionHostId
      ? mergeExecutionStart(same ? previous : undefined, nativeStart(turn.startedAt, now), now) : empty();
    const dispatchedAt =
      same && typeof previous?.dispatchedAt === 'string' && Number.isFinite(Date.parse(previous.dispatchedAt))
        ? previous.dispatchedAt
        : new Date(now).toISOString();
    this.save(c, {
      version: 1, conversationId: c.id, nativeSessionId: c.nativeId!, turnId: turn.id,
      inputId: inputId || (same ? previous?.inputId || null : null),
      phase: finished || (same && previous?.phase === 'finished') ? 'finished' : 'running', ...timing,
      dispatchedAt,
      ...(c.engine==='gemini'&&inputId?{turnIdentity:{quality:'adapter_input_id' as const,nativeTurnId:null,adapterTurnId:turn.id,inputId}}:{}),
    });
  }
  started(chat: string, threadId: unknown, turn: any, binding?: ExecutionBinding) {
    const c = this.store.get(chat);
    if (binding && !this.matches(c, binding)) return;
    if (!id(c.nativeId) || !id(turn?.id) || (c.engine === 'codex' && threadId !== c.nativeId)) return;
    const previous = this.current(c), same = previous?.turnId === turn.id;
    if (same) { this.observe(c, turn, previous?.inputId || null); return; }
    // Inspect BEFORE the manager's existing delivery callback patches a message.
    if (this.terminalTurn(chat, turn.id) || (this.matches(c, c.executionBinding) && c.executionBinding?.previousTurnId === turn.id)) return;
    const pending = this.matches(c, c.executionBinding) && c.executionBinding?.pendingInputId;
    const m = pending ? this.input(chat, pending) : undefined;
    if (pending && (!m || !['sending', 'accepted'].includes(m.status))) return;
    if (previous?.phase === 'running' && !pending) {
      this.save(c, {...previous, ...empty('conflict')}); return;
    }
    this.observe(c, turn, m?.id || null);
  }
  bind(chat: string, threadId: unknown, turnId: unknown, inputId: unknown, binding?: ExecutionBinding) {
    const c = this.store.get(chat), e = this.current(c);
    if (binding && !this.matches(c, binding)) return;
    if (!e || e.phase !== 'running' || e.turnId !== turnId || !id(inputId) || (c.engine === 'codex' && threadId !== c.nativeId)) return;
    const m = this.input(chat, inputId);
    if (!m || ['steering', 'steered', 'steer_uncertain', 'steered_completed'].includes(m.status)) return;
    if (!['sending', 'accepted', 'queued', 'mail_pending'].includes(m.status)) return;
    if (e.inputId && e.inputId !== inputId) { this.save(c, {...e, ...empty('conflict')}); return; }
    this.save(c, {...e, inputId});
  }
  acknowledged(chat: string, binding: ExecutionBinding, inputId: string, turn: any) {
    const c = this.store.get(chat), e = this.current(c), m = this.input(chat, inputId);
    if (!this.matches(c, binding) || !id(turn?.id) || !m) return;
    const pending = this.matches(c, c.executionBinding) && c.executionBinding?.pendingInputId;
    if (pending ? pending !== inputId : !e || e.turnId !== turn.id || (e.inputId !== null && e.inputId !== inputId)) return;
    if (e && e.turnId !== turn.id || !['sending', 'accepted', 'completed'].includes(m.status)) return;
    if (m.nativeTurnId && m.nativeTurnId !== turn.id) return;
    if (this.terminalTurn(chat, turn.id) && e?.turnId !== turn.id) return;
    this.observe(c, turn, inputId, m.status === 'completed' || ['completed', 'failed', 'interrupted'].includes(turn.status));
  }
  recovered(chat: string, binding: ExecutionBinding, inputId: string, turn: any) {
    const c = this.store.get(chat), e = this.current(c), m = this.input(chat, inputId);
    if (!this.matches(c, binding) || !id(turn?.id) || !m ||
        !['sending', 'accepted', 'uncertain', 'completed', 'interrupted'].includes(m.status) ||
        (m.nativeTurnId && m.nativeTurnId !== turn.id)) return;
    // findMessageTurn also supports legacy prompt-text matches for delivery.
    // A quoted marker alone is not an exact input binding for timing.
    if (m.nativeTurnId !== turn.id && !turn.items?.some((item: any) =>
        item.type === 'userMessage' && item.clientId === inputId)) return;
    if (e && e.turnId !== turn.id || c.executionBinding?.pendingInputId && c.executionBinding.pendingInputId !== inputId) return;
    const finished = ['completed', 'failed', 'interrupted'].includes(turn.status);
    if (!finished && !['inProgress', 'in_progress', 'running'].includes(turn.status)) return;
    this.observe(c, turn, inputId, finished);
  }
  finished(chat: string, turn: any, binding?: ExecutionBinding) {
    const c = this.store.get(chat), e = this.current(c);
    if (binding && !this.matches(c, binding)) return;
    if (!e || e.turnId !== turn?.id || !['completed', 'failed', 'interrupted'].includes(turn.status)) return;
    this.observe(c, turn, e.inputId, true);
  }
  detail(c: Conversation): {execution: CurrentExecution | null; serverNow: string} {
    const now = this.now(), serverNow = new Date(now).toISOString(), e = this.current(c);
    if (!e || (e.phase === 'running' && c.status !== 'running')) return {execution: null, serverNow};
    let timing: Timing = e.startStatus === 'known' && known(e, now) ? e : empty(
      ['unconfirmed', 'conflict'].includes(e.startStatus) ? e.startStatus : 'unavailable');
    if (c.engine !== 'codex' || c.executionHostId) timing = empty();
    if (e.phase === 'running') {
      const conflict = this.store.db.prepare(`SELECT 1 FROM message_journal INDEXED BY message_journal_status WHERE conversation_id=? AND json_extract(data,'$.status') IN ('sending','accepted')
        AND json_extract(data,'$.role') IN ('user','system')
        AND json_extract(data,'$.nativeTurnId') IS NOT NULL AND json_extract(data,'$.nativeTurnId')<>? LIMIT 1`).get(c.id, e.turnId);
      if (conflict) timing = empty('conflict');
      else if (e.inputId && !['sending', 'accepted'].includes(this.input(c.id, e.inputId)?.status || '')) timing = empty('unconfirmed');
    }
    const dispatchedAt =
      typeof e.dispatchedAt === 'string' && Number.isFinite(Date.parse(e.dispatchedAt)) && Date.parse(e.dispatchedAt) <= now
        ? e.dispatchedAt
        : null;
    // Explicit projection prevents private fencing or malformed extra fields escaping.
    return {serverNow, execution: {
      version: 1, conversationId: c.id, inputId: id(e.inputId) ? e.inputId : null,
      nativeSessionId: e.nativeSessionId, turnId: e.turnId, phase: e.phase,
      ...(e.turnIdentity?{turnIdentity:e.turnIdentity}:{}),
      startedAt: timing.startedAt,
      ...(dispatchedAt ? {dispatchedAt} : {}),
      startStatus: timing.startStatus, startSource: timing.startSource, precision: timing.precision,
    }};
  }
}
