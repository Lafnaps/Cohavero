import type {Store} from './store.ts';
import type {Conversation, SettingsIdentity, ExecutionSetting, ExecutionSettings, SessionSetting, SessionSettings, AgentCallbacks, ExecutionBinding} from './types.ts';

const fields = ['model', 'effort', 'serviceTier'] as const;
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 240 && !/[\x00-\x1f]/.test(v);
const unknown = (status: 'unknown' | 'conflict' = 'unknown'): ExecutionSetting => ({value: null, status, source: null});
export const settingsIdentity = (c: Conversation): SettingsIdentity => ({conversationId: c.id, nativeSessionId: c.nativeId || '', engine: c.engine, profile: c.profile, executionHostId: c.executionHostId || null});
export function sameSettingsIdentity(a: SettingsIdentity, b: SettingsIdentity): boolean {
  return !!a.nativeSessionId && a.conversationId === b.conversationId && a.nativeSessionId === b.nativeSessionId && a.engine === b.engine && a.profile === b.profile && a.executionHostId === b.executionHostId;
}
const identityOnly = (s: SettingsIdentity): SettingsIdentity => ({conversationId: s.conversationId, nativeSessionId: s.nativeSessionId, engine: s.engine, profile: s.profile, executionHostId: s.executionHostId});
function executionField(s?: ExecutionSetting): ExecutionSetting {
  if (s?.status === 'confirmed' && ['model_rerouted', 'provider_response'].includes(s.source || '') && text(s.value) ||
      s?.status === 'accepted' && ['turn_start_ack', 'inherited_session_ack'].includes(s.source || '') && text(s.value))
    return {value: s!.value, status: s!.status, source: s!.source};
  return unknown(s?.status === 'conflict' ? 'conflict' : 'unknown');
}
function sessionField(value: unknown, source: SessionSetting['source']): SessionSetting {
  return text(value) ? {value, status: 'confirmed', source} : {value: null, status: 'unknown', source: null};
}
type SettingsToken = {
  serial: number; inputId: string; active: string; newTurn: boolean;
  seen: Set<string>; defaults?: SessionSettings;
  revisions: Record<typeof fields[number], number>;
  values: Record<typeof fields[number], unknown>;
};

/** One adapter connection, only observes existing receipts. No RPC or config reads. */
export class CodexSettingsCapture {
  private session?: SessionSettings;
  private revisions = {model: 0, effort: 0, serviceTier: 0};
  private seen = new Set<string>();
  private terminal = new Set<string>();
  private serial = 0;
  private active = '';
  private idle: boolean;
  private reroutes = new Map<string, string>();
  // One prepared dispatch on this connection. Retain IDs and safe settings only,
  // never the ACK/items/body. Overflow loses evidence rather than guessing.
  private pending?: {token: SettingsToken; clients: Map<string, {matches: boolean; conflict: boolean}>; snapshot?: ExecutionSettings};
  constructor(readonly identity: SettingsIdentity, private callbacks: AgentCallbacks, private valid: () => boolean,
      previous?: Pick<ExecutionSettings, 'conversationId' | 'nativeSessionId' | 'turnId' | 'phase'> | null, idle = false) {
    this.idle = idle;
    if (previous?.nativeSessionId === identity.nativeSessionId && previous.conversationId === identity.conversationId) {
      this.seen.add(previous.turnId);
      if (previous.phase === 'running' && !idle) this.active = previous.turnId;
    }
  }
  observeSession(value: any, source: SessionSetting['source']) {
    if (!this.valid()) return;
    const next: SessionSettings = {...this.identity, version: 1, revision: new Date().toISOString(),
      model: sessionField(value?.model, source), effort: sessionField(value?.reasoningEffort, source), serviceTier: sessionField(value?.serviceTier, source)};
    for (const key of fields) if (this.session?.[key].value !== next[key].value || this.session?.[key].status !== next[key].status) this.revisions[key]++;
    this.session = next;
    try {this.callbacks.sessionSettings?.(next);} catch {}
  }
  event(method: string, p: any) {
    if (!this.valid() || p?.threadId !== this.identity.nativeSessionId) return;
    if (method === 'model/rerouted' && text(p.turnId) && text(p.toModel)) this.reroutes.set(p.turnId, p.toModel);
    if (method === 'thread/settings/updated') this.observeSession(p.threadSettings, 'thread_settings_updated');
    if (method === 'thread/status/changed') {
      if (p.status?.type === 'active') this.idle = false;
      if (p.status?.type === 'idle' && !this.active) this.idle = true;
    }
    if (method === 'turn/started' && text(p?.turn?.id)) {this.seen.add(p.turn.id); this.active = p.turn.id; this.idle = false;}
    if (method === 'turn/completed' && text(p?.turn?.id)) {
      this.seen.add(p.turn.id); this.terminal.add(p.turn.id);
      if (!this.active || this.active === p.turn.id) {this.active = ''; this.idle = true;}
    }
    if ((method === 'item/started' || method === 'item/completed') && p.item?.type === 'userMessage' &&
        text(p.turnId) && p.item.clientId != null && this.pending) {
      this.clientReceipt(p.turnId, p.item.clientId);
      this.publish();
    }
  }
  begin(params: any): SettingsToken | undefined {
    if (!this.valid() || params?.threadId !== this.identity.nativeSessionId || !text(params.clientUserMessageId)) return;
    const token = {serial: ++this.serial, inputId: params.clientUserMessageId as string, active: this.active, newTurn: this.idle && !this.active,
      seen: new Set(this.seen), defaults: this.session, revisions: {...this.revisions},
      values: {model: params.model, effort: params.effort, serviceTier: params.serviceTierForTurn}};
    this.pending = token.newTurn ? {token, clients: new Map()} : undefined;
    // Existing active turns can absorb turn/start as steer. Preserve their snapshot.
    if (!token.active) try {this.callbacks.settingsTurnStarting?.(this.identity, token.inputId);} catch {}
    return token;
  }
  acknowledged(token: ReturnType<CodexSettingsCapture['begin']>, result: any) {
    if (!token || !token.newTurn || !this.valid() || token.serial !== this.serial || this.pending?.token !== token) return;
    const turn = result?.turn;
    if (!text(turn?.id) || token.seen.has(turn.id) || token.active ||
        (result.threadId !== undefined && result.threadId !== this.identity.nativeSessionId) ||
        (result.clientUserMessageId !== undefined && result.clientUserMessageId !== token.inputId)) {this.pending = undefined; return;}
    const items = Array.isArray(turn.items) ? turn.items.filter((x: any) => x?.type === 'userMessage' && x.clientId != null) : [];
    if (items.some((x: any) => x.clientId !== token.inputId)) {this.pending = undefined; return;}
    // A different turn started while this RPC was pending: never overwrite it.
    if (!this.current(token, turn.id)) {this.pending = undefined; return;}
    const field = (key: typeof fields[number]): ExecutionSetting => {
      if (text(token.values[key])) return {value: token.values[key], status: 'accepted', source: 'turn_start_ack'};
      if (token.revisions[key] !== this.revisions[key]) return unknown('conflict');
      const prior = token.defaults?.[key];
      return prior?.status === 'confirmed' && text(prior.value)
        ? {value: prior.value, status: 'accepted', source: 'inherited_session_ack'} : unknown();
    };
    const finished = this.terminal.has(turn.id) || ['completed', 'failed', 'interrupted'].includes(turn.status);
    const snapshot: ExecutionSettings = {...this.identity, version: 1, inputId: token.inputId, turnId: turn.id,
      phase: finished ? 'finished' : 'running', model: field('model'), effort: field('effort'), serviceTier: field('serviceTier')};
    // Freeze request/default resolution at ACK, not at the later client event.
    this.pending.snapshot = snapshot;
    if (result.clientUserMessageId === token.inputId || items.some((x: any) => x.clientId === token.inputId))
      this.clientReceipt(turn.id, token.inputId);
    this.seen.add(turn.id);
    if (!finished) {this.active = turn.id; this.idle = false;}
    this.publish();
  }
  private current(token: SettingsToken, turnId: string) {
    return this.valid() && token.serial === this.serial && (!this.active || this.active === turnId) &&
      ![...this.seen].some(id => !token.seen.has(id) && id !== turnId);
  }
  private clientReceipt(turnId: string, clientId: unknown) {
    const p = this.pending;
    if (!p || p.token.seen.has(turnId)) return;
    if (!p.clients.has(turnId) && p.clients.size >= 16) {this.pending = undefined; return;}
    const prior = p.clients.get(turnId);
    p.clients.set(turnId, {matches: !!prior?.matches || clientId === p.token.inputId,
      conflict: !!prior?.conflict || clientId !== p.token.inputId});
  }
  private publish() {
    const p = this.pending, snapshot = p?.snapshot;
    if (!p || !snapshot) return;
    const receipt = p.clients.get(snapshot.turnId);
    if (!this.current(p.token, snapshot.turnId) || receipt?.conflict) {this.pending = undefined; return;}
    // Idle + unseen turn is insufficient. Require positive evidence from this
    // ACK or an exact root/turn user item, in either notification order.
    if (!receipt?.matches) return;
    if (this.terminal.has(snapshot.turnId)) snapshot.phase = 'finished';
    const rerouted = this.reroutes.get(snapshot.turnId);
    if (rerouted) snapshot.model = {value: rerouted, status: 'confirmed', source: 'model_rerouted'};
    this.pending = undefined; // At most one callback, including duplicate items.
    try {this.callbacks.executionSettings?.(snapshot);} catch {}
  }
}

/** Durable execution evidence; session defaults are deliberately connection-local. */
export class ExecutionSettingsState {
  private sessions = new Map<string, {connection: object; value: SessionSettings}>();
  private pending = new Map<string, {connection: object; identity: SettingsIdentity; inputId: string; previousTurnId?: string}>();
  constructor(private store: Store) {}
  beginDispatch(chat: string) {
    this.pending.delete(chat);
    this.store.update(chat, {executionSettings: null, ownerAttentionReport: undefined});
  }
  session(value: SessionSettings, connection: object) {
    const c = this.store.get(value.conversationId);
    if (sameSettingsIdentity({...settingsIdentity(c), nativeSessionId: c.nativeId || value.nativeSessionId}, value) && ['codex','claude','gemini'].includes(c.engine))
      this.sessions.set(c.id, {connection, value});
  }
  begin(identity: SettingsIdentity, inputId: string, connection: object) {
    const c = this.store.get(identity.conversationId), m = this.store.message(inputId);
    if (!sameSettingsIdentity(settingsIdentity(c), identity) || !m || m.conversationId !== c.id ||
        !['sending', 'accepted', 'queued'].includes(m.status)) return;
    // Repeated callback for the same dispatch must not erase its previous-turn fence.
    const prior = this.pending.get(c.id);
    if (prior?.connection === connection && prior.inputId === inputId) return;
    this.pending.set(c.id, {connection, identity, inputId,
      previousTurnId: c.executionSettings?.turnId || c.currentExecution?.turnId || c.executionBinding?.previousTurnId || m.nativeTurnId || undefined});
    this.store.update(c.id, {executionSettings: null});
  }
  acknowledged(value: ExecutionSettings, connection: object) {
    const c = this.store.get(value.conversationId), p = this.pending.get(c.id), m = value.inputId && this.store.message(value.inputId);
    if (!['codex', 'claude', 'gemini'].includes(c.engine) || !sameSettingsIdentity(settingsIdentity(c), value) ||
        !p || p.connection !== connection || !sameSettingsIdentity(p.identity, value) || p.inputId !== value.inputId ||
        !m || m.conversationId !== c.id || !['sending', 'accepted', 'queued', 'completed'].includes(m.status) ||
        m.nativeTurnId && m.nativeTurnId !== value.turnId || p.previousTurnId === value.turnId) return;
    const e = c.currentExecution;
    if (e && !(e.phase === 'finished' && e.turnId === p.previousTurnId) &&
        (e.nativeSessionId !== value.nativeSessionId || e.turnId !== value.turnId || e.inputId && e.inputId !== value.inputId)) return;
    const active = this.store.activeInput(c.id);
    if (active && active.id !== value.inputId) return;
    const terminal = this.store.db.prepare(`SELECT 1 FROM message_journal j LEFT JOIN message_streaming_drafts d ON d.id=j.id WHERE j.conversation_id=? AND json_extract(coalesce(d.data_json,j.data),'$.nativeTurnId')=?
      AND json_extract(coalesce(d.data_json,j.data),'$.role') IN ('user','system') AND j.id<>? LIMIT 1`).get(c.id, value.turnId, value.inputId!);
    if (terminal) return;
    const initialRequested = value.requestedModel !== undefined
      ? value.requestedModel
      : (value.model.status === 'accepted' ? value.model.value : null);
    this.store.update(c.id, {executionSettings: {...value, requestedModel: initialRequested, phase: m.status === 'completed' || e?.turnId === value.turnId && e.phase === 'finished' ? 'finished' : value.phase}});
    this.pending.delete(c.id);
  }
  finished(chat: string, turn: any, binding?: ExecutionBinding) {
    const c = this.store.get(chat), e = c.executionSettings;
    if (binding && !sameSettingsIdentity(settingsIdentity(c), {...binding, conversationId: chat})) return;
    if (e && sameSettingsIdentity(settingsIdentity(c), e) && e.turnId === turn?.id && ['completed', 'interrupted', 'failed'].includes(turn.status))
      this.store.update(chat, {executionSettings: {...e, phase: 'finished'}});
  }
  rerouted(chat: string, p: any, binding?: ExecutionBinding) {
    const c = this.store.get(chat), e = c.executionSettings;
    if (!binding || !sameSettingsIdentity(settingsIdentity(c), {...binding, conversationId: chat})) return;
    const src = p?.source === 'provider_response' ? 'provider_response' : 'model_rerouted';
    if (e && sameSettingsIdentity(settingsIdentity(c), e) && p?.threadId === e.nativeSessionId && p.turnId === e.turnId && text(p.toModel)) {
      const requestedModel = e.requestedModel !== undefined ? e.requestedModel : (e.model.status === 'accepted' ? e.model.value : null);
      this.store.update(chat, {executionSettings: {...e, requestedModel, model: {value: p.toModel, status: 'confirmed', source: src}}});
    }
  }
  detail(c: Conversation, connection?: object): {executionSettings: ExecutionSettings | null; sessionSettings: SessionSettings | null} {
    const identity = settingsIdentity(c), e = c.executionSettings, current = c.currentExecution;
    const s = this.sessions.get(c.id);
    let executionSettings: ExecutionSettings | null = null, sessionSettings: SessionSettings | null = null;
    const m = e?.inputId ? this.store.message(e.inputId) : undefined;
    const active = this.store.activeInput(c.id);
    const valid = e?.version === 1 && sameSettingsIdentity(identity, e) && text(e.turnId) && m?.conversationId === c.id &&
      ['sending', 'accepted', 'queued', 'completed', 'interrupted', 'failed'].includes(m.status) && (!m.nativeTurnId || m.nativeTurnId === e.turnId) &&
      (!active || active.id === e.inputId) && (!current || current.turnId === e.turnId || current.phase === 'finished' && active?.id === e.inputId);
    if (['codex', 'claude', 'gemini'].includes(c.engine) && valid) {
      executionSettings = {...identity, version: 1, inputId: e.inputId, turnId: e.turnId, phase: e.phase,
        ...(e.requestedModel !== undefined ? {requestedModel: e.requestedModel} : {}),
        model: executionField(e.model), effort: executionField(e.effort), serviceTier: executionField(e.serviceTier)};
    }
    if (['codex','gemini'].includes(c.engine) && current?.version === 1 && current.nativeSessionId === c.nativeId &&
        !executionSettings && current.conversationId === c.id && text(current.turnId) &&
        (!c.executionBinding || sameSettingsIdentity(identity, {...c.executionBinding, conversationId: c.id}))) {
      executionSettings = {...identity, version: 1, inputId: current.inputId, turnId: current.turnId, phase: current.phase,
        model: unknown(), effort: unknown(), serviceTier: unknown()};
    }
    if (s && connection === s.connection && !(connection as {closed?: boolean}).closed && sameSettingsIdentity(identity, s.value)) {
      sessionSettings = {...identityOnly(s.value), version: 1, revision: s.value.revision,
        model: sessionField(s.value.model.value, s.value.model.source), effort: sessionField(s.value.effort.value, s.value.effort.source), serviceTier: sessionField(s.value.serviceTier.value, s.value.serviceTier.source)};
    }
    return {executionSettings, sessionSettings};
  }
}
