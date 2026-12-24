import type {Agent} from './types.ts';
import type {NativeQuestion} from './manager-types.ts';

export interface PumpAttempt {
  token: symbol;
  inputId: string;
}

export interface LaneState {
  agent?: Agent;
  starting?: Promise<Agent>;
  startingAgent?: Agent;
  startingInputId?: string;
  pumping: boolean;
  finishing: boolean;
  changing: boolean;
  recovering: boolean;
  assignment?: string;
  activePumpAttempt?: PumpAttempt;
}

export interface LaneBusyOptions {
  /** Exclude `changing` when the caller already owns the changing lock for this chat. */
  ignoreChanging?: boolean;
  /** Exclude `pumping` when the check runs inside pump/dispatching/returnInput admission. */
  ignorePumping?: boolean;
  /** Exclude `starting` when `startingInputId === allowStartingForInputId`. */
  allowStartingForInputId?: string;
  /** Include active profile `assignment` (default: false). */
  includeAssignment?: boolean;
  /** Include live `agent.turnId` (default: false). */
  includeLiveTurn?: boolean;
  /** Include pending native interactive `requests` for this chat (default: false). */
  includeRequests?: boolean;
  /** Include live connected `agent` presence (default: false). */
  includeAgent?: boolean;
}

export interface LaneFlags {
  starting: boolean;
  pumping: boolean;
  finishing: boolean;
  changing: boolean;
  recovering: boolean;
}

type Membership = {has(id: string): boolean};

/**
 * Single authoritative in-memory runtime registry for all conversation lanes.
 * Replaces the 10 scattered Set/Map collections (`agents`, `starting`, `startingAgents`,
 * `startingInputByChat`, `pumping`, `finishing`, `changing`, `recovering`, `assignments`,
 * `activePumpAttempts`) plus per-chat queries on `requests` with one cohesive `LaneState`
 * per active `chatId` and a single `isBusy()` predicate family.
 *
 * Idle `LaneState` records are pruned automatically when all fields clear.
 */
export class LaneRuntime {
  private readonly states = new Map<string, LaneState>();
  private readonly agentDeletedListeners = new Set<(id: string) => void>();
  readonly requests = new Map<string, NativeQuestion>();

  onAgentDeleted(listener: (id: string) => void): () => void {
    this.agentDeletedListeners.add(listener);
    return () => {
      this.agentDeletedListeners.delete(listener);
    };
  }

  private getOrCreate(id: string): LaneState {
    let state = this.states.get(id);
    if (!state) {
      state = {
        pumping: false,
        finishing: false,
        changing: false,
        recovering: false,
      };
      this.states.set(id, state);
    }
    return state;
  }

  private prune(id: string): void {
    const s = this.states.get(id);
    if (!s) return;
    if (
      !s.agent &&
      !s.starting &&
      !s.startingAgent &&
      !s.startingInputId &&
      !s.pumping &&
      !s.finishing &&
      !s.changing &&
      !s.recovering &&
      !s.assignment &&
      !s.activePumpAttempt
    ) {
      this.states.delete(id);
    }
  }

  activeLaneCount(): number {
    return this.states.size;
  }

  /**
   * Compact deterministic fingerprint of all live lane states and pending native requests
   * for zero-stale read cache invalidation.
   */
  stateFingerprint(): string {
    const parts: string[] = [];
    const ids = [...this.states.keys()].sort();
    for (const id of ids) {
      const s = this.states.get(id)!;
      const agent = s.agent as any;
      parts.push(
        `${id}:${agent ? 1 : 0}:${agent?.closed ? 1 : 0}:${agent?.turnId || ''}:${s.starting ? 1 : 0}:${s.pumping ? 1 : 0}:${s.finishing ? 1 : 0}:${s.changing ? 1 : 0}:${s.recovering ? 1 : 0}:${s.assignment || ''}`,
      );
    }
    if (this.requests.size) {
      const rids = [...this.requests.keys()].sort();
      parts.push('req=' + rids.join(','));
    }
    return parts.join(';');
  }

  // --- Connected & starting agents (preserves 102-P1-04 startup isolation) ---

  getAgent(id: string): Agent | undefined {
    return this.states.get(id)?.agent;
  }

  hasAgent(id: string): boolean {
    return Boolean(this.states.get(id)?.agent);
  }

  /**
   * True ONLY when a turn is actively starting, executing (`agent.turnId`), finishing, or
   * persisted as `running`. Distinguishes active execution from a merely open idle adapter
   * process so charter/permission guards never confuse an idle adapter with a live turn (116-V4-P1-02).
   */
  hasActiveTurn(id: string, conversationStatus?: string): boolean {
    const s = this.states.get(id);
    return Boolean(
      (s?.agent as any)?.turnId ||
        s?.starting ||
        s?.finishing ||
        conversationStatus === 'running',
    );
  }

  /** True when a connected adapter process is registered in memory with no active live turn. */
  hasIdleAdapter(id: string, conversationStatus?: string): boolean {
    const s = this.states.get(id);
    return Boolean(s?.agent && !this.hasActiveTurn(id, conversationStatus));
  }

  setAgent(id: string, agent: Agent): void {
    this.getOrCreate(id).agent = agent;
  }

  deleteAgent(id: string, expected?: Agent): boolean {
    const s = this.states.get(id);
    if (!s?.agent) return false;
    if (expected !== undefined && s.agent !== expected) return false;
    s.agent = undefined;
    this.prune(id);
    for (const listener of this.agentDeletedListeners) {
      try {
        listener(id);
      } catch {}
    }
    return true;
  }

  agentEntries(): Array<[string, Agent]> {
    const out: Array<[string, Agent]> = [];
    for (const [id, s] of this.states) {
      if (s.agent) out.push([id, s.agent]);
    }
    return out;
  }

  activeStorageRunIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const {agent, startingAgent} of this.states.values()) {
      for (const current of [agent, startingAgent]) {
        const run = (current as (Agent & {laneRunAllocation?: {runId: string} | null}) | undefined)?.laneRunAllocation;
        if (run?.runId) ids.add(run.runId);
      }
    }
    return ids;
  }

  agentIds(): string[] {
    const out: string[] = [];
    for (const [id, s] of this.states) {
      if (s.agent) out.push(id);
    }
    return out;
  }

  agents(): Agent[] {
    const out: Agent[] = [];
    for (const s of this.states.values()) {
      if (s.agent) out.push(s.agent);
    }
    return out;
  }

  getStarting(id: string): Promise<Agent> | undefined {
    return this.states.get(id)?.starting;
  }

  isStarting(id: string): boolean {
    return Boolean(this.states.get(id)?.starting);
  }

  setStarting(id: string, promise: Promise<Agent>, inputId?: string): void {
    const s = this.getOrCreate(id);
    s.starting = promise;
    if (inputId) s.startingInputId = inputId;
  }

  setStartingInputId(id: string, inputId: string): void {
    this.getOrCreate(id).startingInputId = inputId;
  }

  getStartingInputId(id: string): string | undefined {
    return this.states.get(id)?.startingInputId;
  }

  clearStarting(id: string, inputId?: string): void {
    const s = this.states.get(id);
    if (!s) return;
    s.starting = undefined;
    if (inputId && s.startingInputId === inputId) {
      s.startingInputId = undefined;
    }
    this.prune(id);
  }

  getStartingAgent(id: string): Agent | undefined {
    return this.states.get(id)?.startingAgent;
  }

  /** 102-P1-04: Isolate half-initialized adapter until `agent.start()` settles. */
  setStartingAgent(id: string, agent: Agent): void {
    this.getOrCreate(id).startingAgent = agent;
  }

  deleteStartingAgent(id: string, expected?: Agent): boolean {
    const s = this.states.get(id);
    if (!s?.startingAgent) return false;
    if (expected !== undefined && s.startingAgent !== expected) return false;
    s.startingAgent = undefined;
    this.prune(id);
    return true;
  }

  isOwnAgent(id: string, agent: Agent): boolean {
    const s = this.states.get(id);
    return Boolean(s && (s.agent === agent || s.startingAgent === agent));
  }

  promoteStartedAgent(id: string, agent: Agent): void {
    const s = this.getOrCreate(id);
    if (s.startingAgent === agent) s.startingAgent = undefined;
    s.agent = agent;
  }

  isOwnedOrStarting(id: string): boolean {
    const s = this.states.get(id);
    return Boolean(s && (s.agent || s.starting));
  }

  // --- Transition flags, profile assignments & pump attempt tokens ---

  isPumping(id: string): boolean {
    return Boolean(this.states.get(id)?.pumping);
  }

  setPumping(id: string, active: boolean): void {
    if (active) {
      this.getOrCreate(id).pumping = true;
    } else {
      const s = this.states.get(id);
      if (s) {
        s.pumping = false;
        this.prune(id);
      }
    }
  }

  isFinishing(id: string): boolean {
    return Boolean(this.states.get(id)?.finishing);
  }

  setFinishing(id: string, active: boolean): void {
    if (active) {
      this.getOrCreate(id).finishing = true;
    } else {
      const s = this.states.get(id);
      if (s) {
        s.finishing = false;
        this.prune(id);
      }
    }
  }

  isChanging(id: string): boolean {
    return Boolean(this.states.get(id)?.changing);
  }

  setChanging(id: string, active: boolean): void {
    if (active) {
      this.getOrCreate(id).changing = true;
    } else {
      const s = this.states.get(id);
      if (s) {
        s.changing = false;
        this.prune(id);
      }
    }
  }

  isRecovering(id: string): boolean {
    return Boolean(this.states.get(id)?.recovering);
  }

  setRecovering(id: string, active: boolean): void {
    if (active) {
      this.getOrCreate(id).recovering = true;
    } else {
      const s = this.states.get(id);
      if (s) {
        s.recovering = false;
        this.prune(id);
      }
    }
  }

  getAssignment(id: string): string | undefined {
    return this.states.get(id)?.assignment;
  }

  setAssignment(id: string, profile: string): void {
    this.getOrCreate(id).assignment = profile;
  }

  clearAssignment(id: string): void {
    const s = this.states.get(id);
    if (!s) return;
    s.assignment = undefined;
    this.prune(id);
  }

  /** 102-P1-07: Track per-attempt pump token so stale catches never clobber newer state. */
  getPumpAttempt(id: string): PumpAttempt | undefined {
    return this.states.get(id)?.activePumpAttempt;
  }

  setPumpAttempt(id: string, attempt: PumpAttempt): void {
    this.getOrCreate(id).activePumpAttempt = attempt;
  }

  clearPumpAttempt(id: string, token?: symbol): void {
    const s = this.states.get(id);
    if (!s?.activePumpAttempt) return;
    if (token !== undefined && s.activePumpAttempt.token !== token) return;
    s.activePumpAttempt = undefined;
    this.prune(id);
  }

  // --- Pending interactive native requests ---

  hasPendingRequests(id: string): boolean {
    for (const r of this.requests.values()) {
      if (r.conversationId === id) return true;
    }
    return false;
  }

  pendingRequestIds(id: string): string[] {
    const ids: string[] = [];
    for (const [rid, r] of this.requests) {
      if (r.conversationId === id) ids.push(rid);
    }
    return ids;
  }

  pendingRequestsFor(id: string): NativeQuestion[] {
    const out: NativeQuestion[] = [];
    for (const r of this.requests.values()) {
      if (r.conversationId === id) out.push(r);
    }
    return out;
  }

  clearRequests(id: string): void {
    for (const [rid, r] of this.requests) {
      if (r.conversationId === id) this.requests.delete(rid);
    }
  }

  // --- Unified busy / transition queries ---

  /**
   * Single authoritative busy predicate across all manager routes and loops.
   * By default checks all 5 lane transitions (`starting`, `pumping`, `finishing`,
   * `changing`, `recovering`); callers opt into narrower or wider checks explicitly.
   */
  isBusy(id: string, options: LaneBusyOptions = {}): boolean {
    const s = this.states.get(id);
    if (s) {
      if (!options.ignoreChanging && s.changing) return true;
      if (s.finishing || s.recovering) return true;
      if (!options.ignorePumping && s.pumping) return true;
      if (s.starting && (!options.allowStartingForInputId || s.startingInputId !== options.allowStartingForInputId)) {
        return true;
      }
      if (options.includeAgent && s.agent) return true;
      if (options.includeAssignment && s.assignment) return true;
      if (options.includeLiveTurn && Boolean((s.agent as any)?.turnId)) return true;
    }
    if (options.includeRequests && this.hasPendingRequests(id)) return true;
    return false;
  }

  /**
   * Full runtime-busy predicate used by stale-work closing, cancellation guards,
   * handover-freeze, auto-dispatch, and task disposition checks.
   */
  isRuntimeBusy(id: string): boolean {
    return this.isBusy(id, {
      includeAssignment: true,
      includeLiveTurn: true,
      includeRequests: true,
    });
  }

  /** True if ANY conversation currently has an active in-memory transition. */
  hasAnyTransition(): boolean {
    for (const s of this.states.values()) {
      if (s.starting || s.pumping || s.finishing || s.changing || s.recovering) {
        return true;
      }
    }
    return false;
  }

  flags(id: string): LaneFlags {
    const s = this.states.get(id);
    return {
      starting: Boolean(s?.starting),
      pumping: Boolean(s?.pumping),
      finishing: Boolean(s?.finishing),
      changing: Boolean(s?.changing),
      recovering: Boolean(s?.recovering),
    };
  }

  /** Zero-copy Membership adapters for `projectActivity()` (`ActivityRuntime`). */
  activityMembership(): {
    agents: Membership;
    starting: Membership;
    pumping: Membership;
    finishing: Membership;
    changing: Membership;
    recovering: Membership;
  } {
    return {
      agents: {has: (id) => this.hasAgent(id)},
      starting: {has: (id) => this.isStarting(id)},
      pumping: {has: (id) => this.isPumping(id)},
      finishing: {has: (id) => this.isFinishing(id)},
      changing: {has: (id) => this.isChanging(id)},
      recovering: {has: (id) => this.isRecovering(id)},
    };
  }
}

/** Standalone helper alias matching Phase 2 specification (`isLaneBusy`). */
export function isLaneBusy(lanes: LaneRuntime, id: string, options?: LaneBusyOptions): boolean {
  return lanes.isBusy(id, options);
}
