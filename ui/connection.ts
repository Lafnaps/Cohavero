import {validLaneEligibilityAny,type AnyLaneEligibility} from '../src/lane-availability';
import {getActiveI18n} from './i18n/index.ts';
// Same shared server contract; a target is navigation data, never permission.
export type WorkInspectionEligibility=AnyLaneEligibility & {allowed:false;action:AnyLaneEligibility['action'] & {
  kind:'inspect';workId:string;conversationId:string;nativeSessionId:string;workRevision:string;effect:'read_only'}};
export function parseEligibility(value:unknown):AnyLaneEligibility|undefined {
  return validLaneEligibilityAny(value)?value:undefined;
}
export function workInspectionEligibility(value:unknown):WorkInspectionEligibility|undefined {
  const e=parseEligibility(value);
  return e && !e.allowed && ['RESULT_UNKNOWN','TASK_BLOCKED'].includes(e.code) && e.action.kind==='inspect' &&
    e.action.effect==='read_only' && e.action.workId && e.action.conversationId && e.action.nativeSessionId && e.action.workRevision
    ?e as WorkInspectionEligibility:undefined;
}
function stableDetailParams(params:Record<string,string|number>|null|undefined):string {
  if(!params)return '';
  return JSON.stringify(Object.keys(params).sort().map(k=>[k,params[k]]));
}
export function sameWorkInspection(a:WorkInspectionEligibility,b:WorkInspectionEligibility):boolean {
  if(a.version!==b.version)return false;
  const sameBase=a.code===b.code && a.stopRevision===b.stopRevision && a.reason===b.reason &&
    a.action.workId===b.action.workId && a.action.conversationId===b.action.conversationId &&
    a.action.nativeSessionId===b.action.nativeSessionId && a.action.workRevision===b.action.workRevision;
  if(!sameBase)return false;
  if(a.version===2 && b.version===2) {
    return a.detail===b.detail && a.detailKey===b.detailKey &&
      stableDetailParams(a.detailParams)===stableDetailParams(b.detailParams);
  }
  return true;
}
export type ResumeRequestError=Error & {resumeRejected?:boolean;eligibility?:AnyLaneEligibility};

export class StaleManagerEpochError extends Error {
  readonly code = 'STALE_MANAGER_EPOCH';
  readonly staleEpoch = true;
  constructor(
    readonly responseEpoch: string | null,
    readonly currentEpoch: string | null,
  ) {
    super(getActiveI18n().t('conn.staleEpoch'));
    this.name = 'StaleManagerEpochError';
  }
}

export type ConnectionState = {
  phase: 'idle' | 'connecting' | 'ready' | 'recovering' | 'paused';
  everReady: boolean;
  message: string;
  uiUpdateAvailable?: boolean;
  server?: {localHostId?: string; localHostLabel?: string};
};

export type ConnectionDiagnostic = {
  time: number;
  source: 'health' | 'request' | 'events';
  cause: string;
  route?: string;
  method?: string;
  status?: number;
  durationMs?: number;
  health?: 'available' | 'unavailable' | 'not_ready';
};
type DiagnosticStorage = Pick<Storage, 'getItem' | 'setItem'>;
const diagnosticKey = 'aw-connection-diagnostics';
const diagnosticLimit = 32;
const diagnosticCauses = new Set(['ready', 'http_error', 'not_ready', 'timeout', 'transport', 'response_format',
  'failed_but_api_available', 'cancelled', 'opened', 'interrupted', 'open_failed']);
const routeWords = new Set(['api', 'health', 'events', 'catalog', 'conversations', 'workspace', 'work', 'tasks',
  'activity', 'messages', 'settings', 'progress', 'files', 'uploads', 'sessions', 'entities', 'history',
  'session', 'limits', 'capacity', 'models', 'connections', 'read', 'presentation', 'summary']);
function diagnosticRoute(url: string) {
  try {
    return new URL(url, 'http://workspace.invalid').pathname.split('/').map(part =>
      !part || routeWords.has(part) ? part : ':id').join('/');
  } catch { return '/:unknown'; }
}
function sessionDiagnostics(): DiagnosticStorage | null {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}

// Keep persisted request errors true after a later reconnect. Instructions and
// buttons belong to ConnectionGate, which renders them from the current phase.
export const connectionUnavailableMessage = 'Action unconfirmed: server connection was unavailable during the request.';
const LEGACY_UNAVAILABLE_MESSAGES = new Set([
  connectionUnavailableMessage,
]);
export function connectionErrorText(message: string, phase: ConnectionState['phase']): string {
  const { t } = getActiveI18n();
  if (message !== t('conn.unavailable') && !LEGACY_UNAVAILABLE_MESSAGES.has(message)) return message;
  if (phase === 'ready') return t('conn.restoredNoRepeat');
  if (phase === 'connecting' || phase === 'recovering' || phase === 'idle') return t('conn.recoveringNoRepeat');
  return t('conn.pausedNoRepeat');
}

/** All API consumers share a permission gate. A failed request is never replayed. */
export class WorkspaceConnection {
  private state: ConnectionState = {phase: 'idle', everReady: false, message: ''};
  private listeners = new Set<() => void>();
  private pending: Promise<void> | null = null;
  private probeController: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private backoff = 2000;
  private epoch = 0;
  private successes = 0;
  private transportReady = false;
  private history: ConnectionDiagnostic[] = [];
  // Memory-only, exact-URL cache. Validation still reaches the server on every GET.
  private reads = new Map<string,{tag:string;data:any;bytes:number;order:number;managerEpoch:string|null}>();
  private readBytes = 0;
  private readOrder = 0;
  private managerEpoch: string | null = null;
  private managerEpochGen = 0;
  private retiredManagerEpochs = new Set<string>();
  private managerEpochListeners = new Set<(epoch: string) => void>();
  private initialUiVersion: string | null = null;
  private uiUpdateAvailable = false;
  private healthEventSeq: number | null = null;
  private lastStreamSeq: number | null = null;
  private everStreamConnected = false;
  private preStreamRead = false;
  private prefetchedBeforeHealth = false;
  private prefetchGen = 0;
  private prefetchResolved = false;
  private prefetchEventSeq: number | null = null;
  private initialChat?: {url:string;response:Promise<Response>;controller:AbortController;claimed?:boolean};
  private initialNative?: {url:string;response:Promise<Response>;controller:AbortController;claimed?:boolean};
  constructor(private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    private readonly diagnosticStorage: DiagnosticStorage | null = sessionDiagnostics()) {
    try {
      const saved = diagnosticStorage?.getItem(diagnosticKey);
      if (!saved || saved.length > 32768) return;
      const rows: unknown = JSON.parse(saved);
      if (!Array.isArray(rows)) return;
      for (const row of rows.slice(-diagnosticLimit)) {
        if (!row || !Number.isFinite(row.time) || !['health', 'request', 'events'].includes(row.source)
          || !diagnosticCauses.has(row.cause)) continue;
        this.history.push({time: row.time, source: row.source, cause: row.cause,
          ...(typeof row.route === 'string' ? {route: diagnosticRoute(row.route)} : {}),
          ...(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(row.method) ? {method: row.method} : {}),
          ...(Number.isInteger(row.status) && row.status >= 100 && row.status <= 599 ? {status: row.status} : {}),
          ...(Number.isFinite(row.durationMs) && row.durationMs >= 0 ? {durationMs: row.durationMs} : {}),
          ...(['available', 'unavailable', 'not_ready'].includes(row.health) ? {health: row.health} : {}),
        });
      }
    } catch { /* Diagnostics must never prevent connecting. */ }
  }
  snapshot = () => this.state;
  /** One exact saved-page GET may overlap health; no response escapes json's ready gate. */
  prefetchChat(url:string) {
    const parsed=new URL(url,'http://workspace.invalid');
    if(this.state.phase!=='idle' || !/^\/api\/conversations\/[^/]+$/.test(parsed.pathname) ||
      parsed.searchParams.get('view')!=='chat' || parsed.searchParams.get('window')!=='bounded')return;
    this.cancelInitialChat();
    this.preStreamRead = true;
    this.prefetchedBeforeHealth = true;
    const gen = ++this.prefetchGen;
    this.prefetchResolved = false;
    this.prefetchEventSeq = null;
    const controller=new AbortController();
    const response=this.fetcher(url,{cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
    void response.then((res) => {
      if (this.prefetchGen !== gen) return;
      this.prefetchResolved = true;
      const raw = res.headers?.get('x-event-seq')?.trim() || '';
      if (/^\d+$/.test(raw)) {
        const parsedSeq = Number(raw);
        if (Number.isSafeInteger(parsedSeq) && parsedSeq >= 0) this.prefetchEventSeq = parsedSeq;
      }
    }).catch(()=>{}); // The ordinary reader handles this same failure after health.
    this.initialChat={url,response,controller};
    // The bounded page resolves its saved tuple on the server. It remains
    // private until native-reader matches the confirmed detail's exact binding.
    const nativeUrl=parsed.pathname+'/native-history?progress=1&view=page';
    const nativeResponse=this.fetcher(nativeUrl,{cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])});
    void nativeResponse.catch(()=>{});
    this.initialNative={url:nativeUrl,response:nativeResponse,controller};
  }
  private cancelInitialChat() {
    this.prefetchGen++;
    this.prefetchResolved = false;
    this.prefetchEventSeq = null;
    this.initialChat?.controller.abort();
    this.initialNative?.controller.abort();
    this.initialChat=undefined;
    this.initialNative=undefined;
  }
  diagnostics = (): readonly ConnectionDiagnostic[] => this.history.map(row => ({...row}));
  private record(row: Omit<ConnectionDiagnostic, 'time'>) {
    this.history.push({time: Date.now(), ...row});
    this.history = this.history.slice(-diagnosticLimit);
    try { this.diagnosticStorage?.setItem(diagnosticKey, JSON.stringify(this.history)); } catch { /* Optional. */ }
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  currentManagerEpoch = (): string | null => this.managerEpoch;
  onManagerEpochChange = (listener: (epoch: string) => void) => {
    this.managerEpochListeners.add(listener);
    return () => { this.managerEpochListeners.delete(listener); };
  };
  private observeUiVersion(version: string | null | undefined) {
    const clean = typeof version === 'string' ? version.trim() : '';
    if (!clean) return;
    if (!this.initialUiVersion) {
      this.initialUiVersion = clean;
      return;
    }
    if (clean !== this.initialUiVersion && !this.uiUpdateAvailable) {
      this.uiUpdateAvailable = true;
      this.state = {...this.state, uiUpdateAvailable: true};
      for (const listener of this.listeners) listener();
    }
  }
  /** Advance manager read epoch (Q4.4 / K25 + 102-P1-08), retiring previous epochs permanently, clearing ETag cache, and notifying panes to re-read full windows. */
  private observeManagerEpoch(nextEpoch: string | null): boolean {
    const clean = typeof nextEpoch === 'string' && nextEpoch.trim() ? nextEpoch.trim() : null;
    if (!clean) return false;
    if (this.retiredManagerEpochs.has(clean)) return false;
    if (!this.managerEpoch) {
      this.managerEpoch = clean;
      return false;
    }
    if (this.managerEpoch === clean) return false;
    this.retiredManagerEpochs.add(this.managerEpoch);
    this.managerEpoch = clean;
    this.managerEpochGen++;
    this.reads.clear();
    this.readBytes = 0;
    this.lastStreamSeq = null;
    this.cancelInitialChat();
    for (const listener of this.managerEpochListeners) {
      try { listener(clean); } catch {}
    }
    return true;
  }
  /** Observe SSE handshake `{connected: true, seq, managerEpoch}` and decide whether a catch-up refresh is needed. */
  observeStreamHandshake(seq?: number, epoch?: string | null): boolean {
    const epochChanged = this.observeManagerEpoch(epoch ?? null);
    const hasSeq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0;
    if (!this.everStreamConnected) {
      this.everStreamConnected = true;
      const hadPreRead = this.preStreamRead;
      const hadPreHealthPrefetch = this.prefetchedBeforeHealth;
      const prefetchSeq = this.prefetchResolved ? this.prefetchEventSeq : null;
      this.preStreamRead = false;
      this.prefetchedBeforeHealth = false;
      this.prefetchResolved = false;
      this.prefetchEventSeq = null;
      const healthSeq = this.healthEventSeq;
      if (hasSeq) this.lastStreamSeq = seq;
      if (epochChanged) return true;
      if (hadPreHealthPrefetch) {
        if (hasSeq && prefetchSeq !== null && healthSeq !== null) {
          return seq > Math.min(prefetchSeq, healthSeq);
        }
        return true;
      }
      if (hasSeq && healthSeq !== null) return seq > healthSeq;
      return hadPreRead;
    }
    const prevSeq = this.lastStreamSeq;
    if (hasSeq) this.lastStreamSeq = seq;
    if (epochChanged) return true;
    // Reconnect after a drop: skip catch-up only when server proves identical seq in the same epoch.
    if (hasSeq && prevSeq !== null) return seq !== prevSeq;
    return true;
  }
  /** Track monotonic SSE event seq; returns true when a skipped sequence gap requires catch-up. */
  observeStreamSeq(seq?: number): boolean {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return false;
    const gap = this.lastStreamSeq !== null && seq > this.lastStreamSeq + 1;
    if (this.lastStreamSeq === null || seq > this.lastStreamSeq) this.lastStreamSeq = seq;
    return gap;
  }
  private set(phase: ConnectionState['phase'], message = '') {
    this.epoch++;
    this.state = {...this.state, phase, message, everReady: this.state.everReady || phase === 'ready'};
    for (const listener of this.listeners) listener();
  }
  private clearTimer() { clearTimeout(this.timer); this.timer = undefined; }
  private scheduleProbe() {
    this.clearTimer();
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 30000);
    this.timer = setTimeout(() => { this.timer = undefined; void this.connect(); }, delay);
  }
  private probe(background: boolean): Promise<void> {
    if (this.pending) return this.pending;
    this.clearTimer();
    if (!background) this.set('connecting', this.state.everReady ? getActiveI18n().t('conn.reconnecting') : getActiveI18n().t('conn.connecting'));
    const epoch = this.epoch, successes = this.successes, started = Date.now();
    const controller = new AbortController();
    this.probeController = controller;
    const current = () => this.probeController === controller && this.epoch === epoch;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const bound = () => {
      if (deadline === undefined) deadline = setTimeout(() =>
        controller.abort(new DOMException('Health probe timed out', 'TimeoutError')), 10000);
    };
    // Initial headers can be waiting for browser permission. Once HTTP has
    // responded, both reconnect headers and response-body reads have a deadline.
    if (this.transportReady) bound();
    const failed = (cause: string, health: 'unavailable' | 'not_ready', status?: number) => {
      if (!current()) return;
      if (background && this.successes !== successes) {
        // A later API response or SSE open is stronger evidence than an older
        // failed probe. Do not close a connection that is demonstrably usable.
        this.record({source: 'health', cause: 'failed_but_api_available', route: '/api/health',
          method: 'GET', status, durationMs: Date.now() - started, health: 'available'});
        return;
      }
      this.cancelInitialChat();
      this.record({source: 'health', cause, route: '/api/health', method: 'GET', status,
        durationMs: Date.now() - started, health});
      if (!this.transportReady) { this.pause(); return; }
      this.set('recovering', health === 'not_ready'
        ? getActiveI18n().t('conn.serverNotReady')
        : getActiveI18n().t('conn.serverUnavailable'));
      this.scheduleProbe();
    };
    const pending = (async () => {
      try {
        const response = await this.fetcher('/api/health', {cache: 'no-store', signal: controller.signal});
        if (!current() || controller.signal.aborted) return;
        this.transportReady = true;
        bound();
        if (!response.ok) { failed('http_error', 'unavailable', response.status); return; }
        const data = await response.json();
        if (!current() || controller.signal.aborted) return;
        if (!data || data.ok !== true) { failed('not_ready', 'not_ready', response.status); return; }
        this.observeUiVersion(response.headers?.get('x-web-ui-version'));
        const healthEpoch = response.headers?.get('x-manager-epoch') || (typeof data.managerEpoch === 'string' ? data.managerEpoch : null);
        this.observeManagerEpoch(healthEpoch);
        if (typeof data.eventSeq === 'number' && Number.isSafeInteger(data.eventSeq) && data.eventSeq >= 0) {
          this.healthEventSeq = data.eventSeq;
        }
        const server = {
          ...(typeof data.localHostId === 'string' && data.localHostId.trim() ? {localHostId: data.localHostId} : {}),
          ...(typeof data.localHostLabel === 'string' && data.localHostLabel.trim() ? {localHostLabel: data.localHostLabel} : {})};
        this.state = {...this.state, server};
        this.backoff = 2000;
        this.record({source: 'health', cause: 'ready', route: '/api/health', method: 'GET',
          status: response.status, durationMs: Date.now() - started, health: 'available'});
        if (!background) this.set('ready');
        else for (const listener of this.listeners) listener();
      } catch (error: any) {
        if (!current()) return;
        if (controller.signal.aborted && controller.signal.reason?.name !== 'TimeoutError') return;
        failed(controller.signal.reason?.name === 'TimeoutError' ? 'timeout'
          : error?.name === 'SyntaxError' ? 'response_format' : 'transport', 'unavailable');
      }
    })().finally(() => {
      clearTimeout(deadline);
      if (this.pending === pending) this.pending = null;
      if (this.probeController === controller) this.probeController = null;
    });
    this.pending = pending;
    return pending;
  }
  connect = (): Promise<void> => {
    if (this.pending) return this.pending;
    if (this.state.phase === 'ready') return Promise.resolve();
    return this.probe(false);
  };
  pause() {
    this.cancelInitialChat();
    this.clearTimer();
    this.probeController?.abort();
    this.probeController = null;
    this.pending = null;
    this.everStreamConnected = false;
    this.lastStreamSeq = null;
    this.preStreamRead = false;
    this.prefetchedBeforeHealth = false;
    this.set('paused', getActiveI18n().t('conn.pausedAutoRefresh'));
  }
  cancel = () => { this.pause(); };
  /** Confirm reachability immediately; one failed API or SSE must not close the gate. */
  recover = (): Promise<void> => this.state.phase === 'ready' ? this.probe(true) : Promise.resolve();
  stable = () => { this.backoff = 2000; };
  online = () => {
    // An explicit Cancel pauses even automatic online events until Connect.
    if (this.state.everReady && !['ready', 'paused'].includes(this.state.phase)) void this.connect();
  };
  streamEvent(cause: 'opened' | 'interrupted' | 'open_failed') {
    if (cause === 'opened' && this.state.phase === 'ready') this.successes++;
    this.record({source: 'events', cause, route: '/api/events', method: 'GET'});
  }
  async json(url: string, init?: RequestInit): Promise<any> {
    if (this.state.phase !== 'ready') {
      // Only a server receipt may claim notSent/notAccepted. A local gate cannot
      // resolve an earlier request with an uncertain acknowledgement, though it
      // can mark localGateBlocked so a fresh pre-fetch composer intent restores cleanly.
      throw Object.assign(new Error(connectionUnavailableMessage), { localGateBlocked: true });
    }
    const epoch = this.epoch, started = Date.now();
    const startManagerEpoch = this.managerEpoch;
    const startManagerEpochGen = this.managerEpochGen;
    const method = (init?.method || 'GET').toUpperCase();
    const headers=new Headers(init?.headers);
    const canCache=method==='GET' && !headers.has('If-None-Match') && !headers.has('Authorization');
    const cached=canCache?this.reads.get(url):undefined;
    const order=++this.readOrder;
    if(cached && (!cached.managerEpoch || !this.managerEpoch || cached.managerEpoch === this.managerEpoch)) {
      headers.set('If-None-Match',cached.tag);
    }
    const request=canCache?{...init,headers,cache:'no-store' as RequestCache}:init;
    const diagnosticMethod = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method) ? method : undefined;
    const record = (cause: string, status?: number) => this.record({source: 'request', cause,
      route: diagnosticRoute(url), method: diagnosticMethod, status, durationMs: Date.now() - started});
    let response: Response | undefined, data: any;
    const initial=method==='GET'?(this.initialChat?.url===url&&!this.initialChat.claimed?this.initialChat:
      this.initialNative?.url===url&&!this.initialNative.claimed?this.initialNative:undefined):undefined;
    const cancelInitial=()=>initial?.controller.abort(init?.signal?.reason);
    let claimed=false;
    try {
      init?.signal?.throwIfAborted();
      if(initial) {
        // Claim before any await: catch-up must fetch fresh data, not reuse this response.
        initial.claimed=true;claimed=true;
        init?.signal?.addEventListener('abort',cancelInitial,{once:true});
      }
      if (method === 'GET' && !this.everStreamConnected) {
        this.preStreamRead = true;
      }
      init?.signal?.throwIfAborted();
      if (this.state.phase !== 'ready') throw Object.assign(new Error(connectionUnavailableMessage), { localGateBlocked: true });
      if(initial) {
        response=await initial.response;
        if (initial === this.initialChat && !this.prefetchResolved) {
          this.prefetchResolved = true;
          const raw = response.headers?.get('x-event-seq')?.trim() || '';
          if (/^\d+$/.test(raw)) {
            const parsedSeq = Number(raw);
            if (Number.isSafeInteger(parsedSeq) && parsedSeq >= 0) this.prefetchEventSeq = parsedSeq;
          }
        }
        init?.signal?.throwIfAborted();initial.controller.signal.throwIfAborted();
      } else response = await this.fetcher(url, request);
      if ([502, 503, 504].includes(response.status) && epoch === this.epoch) void this.recover();
      if (response.status < 500) {
        this.observeUiVersion(response.headers?.get('x-web-ui-version'));
      }
      const respEpoch = response.headers?.get('x-manager-epoch')?.trim() || null;
      if (method === 'GET') {
        // Q4.4 / K25 + 102-P1-08: Reject any 200/304 from a permanently retired epoch even on requests started after epoch advance.
        if (respEpoch && this.retiredManagerEpochs.has(respEpoch)) {
          throw new StaleManagerEpochError(respEpoch, this.managerEpoch);
        }
        if (this.managerEpochGen !== startManagerEpochGen) {
          if (!respEpoch || respEpoch !== this.managerEpoch) {
            throw new StaleManagerEpochError(respEpoch, this.managerEpoch);
          }
        } else if (respEpoch && startManagerEpoch && respEpoch !== startManagerEpoch) {
          // First signal of a manager restart to a NEW epoch.
          this.observeManagerEpoch(respEpoch);
          if (response.status === 304) {
            throw new StaleManagerEpochError(startManagerEpoch, respEpoch);
          }
        } else if (respEpoch && !this.managerEpoch) {
          this.observeManagerEpoch(respEpoch);
        }
      }
      if(response.status===304 && cached){
        if (
          (respEpoch && this.retiredManagerEpochs.has(respEpoch)) ||
          (cached.managerEpoch && this.managerEpoch && cached.managerEpoch !== this.managerEpoch) ||
          this.managerEpochGen !== startManagerEpochGen
        ) {
          throw new StaleManagerEpochError(respEpoch || cached.managerEpoch, this.managerEpoch);
        }
        if(epoch===this.epoch && this.state.phase==='ready')this.successes++;
        return cached.data;
      }
      data = await response.json();
      if (method === 'GET') {
        const postEpoch = response.headers?.get('x-manager-epoch')?.trim() || null;
        if (
          (postEpoch && this.retiredManagerEpochs.has(postEpoch)) ||
          (postEpoch && this.managerEpoch && postEpoch !== this.managerEpoch) ||
          (!postEpoch && this.managerEpochGen !== startManagerEpochGen)
        ) {
          throw new StaleManagerEpochError(postEpoch, this.managerEpoch);
        }
      }
      if(initial) {
        init?.signal?.throwIfAborted();initial.controller.signal.throwIfAborted();
        if(epoch!==this.epoch || this.state.phase!=='ready')throw new Error(connectionUnavailableMessage);
      }
    } catch (error: any) {
      const timeout = init?.signal?.reason?.name === 'TimeoutError' || error?.name === 'TimeoutError';
      if (init?.signal?.aborted && !timeout) { record('cancelled', response?.status); throw error; }
      const format = error?.name === 'SyntaxError';
      const transport = error instanceof TypeError || ['NetworkError', 'SecurityError'].includes(error?.name);
      if (timeout || format || transport) {
        const cause = timeout ? 'timeout' : format ? 'response_format' : 'transport';
        record(cause, response?.status);
        if (!format && epoch === this.epoch) void this.recover();
        const { t } = getActiveI18n();
        const message = !['GET', 'HEAD'].includes(method)
          ? t('conn.writeUnconfirmed')
          : timeout ? t('conn.readTimeout')
          : format ? t('conn.badFormat')
          : t('conn.noResponse');
        throw Object.assign(new Error(message), {requestFailure: cause});
      }
      throw error;
    } finally {
      if(claimed) {
        init?.signal?.removeEventListener('abort',cancelInitial);
        // Keep the claimed controller reachable by pause through the body read.
        if(this.initialChat===initial)this.initialChat=undefined;
        if(this.initialNative===initial)this.initialNative=undefined;
      }
    }
    if (!response.ok) {
      record('http_error', response.status);
      const resumeRejected=response.status===409 && data?.ok===false && data?.status==='blocked';
      const eligibility=resumeRejected?parseEligibility(data.eligibility):undefined;
      const nativeRead=response.status===409 && method==='GET' && (()=>{
        const route=new URL(url,'http://workspace.invalid');
        return /^\/api\/conversations\/[0-9a-f-]{36}\/native-history$/i.test(route.pathname)&&route.searchParams.has('binding');
      })();
      throw Object.assign(new Error(data?.error || response.statusText), {
        status: response.status,
        notAccepted: data?.notAccepted === true, notSent: data?.notSent === true,
        uncertain: data?.uncertain === true,
        ...(typeof data?.code === 'string' ? {code: data.code} : {}),
        ...(typeof data?.reason === 'string' ? {reason: data.reason} : {}),
        ...(typeof data?.errorKey === 'string' ? {errorKey: data.errorKey} : {}),
        ...(data?.errorParams && typeof data.errorParams === 'object' && !Array.isArray(data.errorParams) ? {errorParams: data.errorParams} : {}),
        ...(typeof data?.blockingWorkId === 'string' ? {blockingWorkId: data.blockingWorkId} : {}),
        ...(typeof data?.attachmentId === 'string' ? {attachmentId: data.attachmentId} : {}),
        ...(typeof data?.outcome === 'string' ? {outcome: data.outcome} : {}),
        ...(typeof data?.retryable === 'boolean' ? {retryable: data.retryable} : {}),
        ...(typeof data?.localPath === 'string' ? {localPath: data.localPath} : {}),
        ...(data?.downloadable === true ? {downloadable: true} : {}),
        ...(response.status===409 && method==='POST' && /\/conversations\/[^/]+\/model$/.test(url) && data?.code==='NATIVE_BRANCH_CONFLICT'
          ?{code:data.code,continuation:data.continuation,continuations:data.continuations}:{}),
        ...(resumeRejected?{resumeRejected:true,...(eligibility?{eligibility}:{})}:{}),
        ...(nativeRead?{pageOnlyUnavailable:data?.pageOnlyUnavailable===true,bindingChanged:data?.bindingChanged===true}:{}),
      });
    }
    if (epoch === this.epoch && this.state.phase === 'ready') this.successes++;
    const tag=response.headers?.get('etag'),bytes=Number(response.headers?.get('x-json-bytes'));
    const cacheEpoch=response.headers?.get('x-manager-epoch')?.trim() || this.managerEpoch;
    if(canCache && tag && bytes>0 && bytes<=4*1024*1024 && Number.isSafeInteger(bytes)
      && epoch===this.epoch && !init?.signal?.aborted && (!cacheEpoch || !this.managerEpoch || cacheEpoch===this.managerEpoch) && (!this.reads.has(url)||this.reads.get(url)!.order<order)){
      const old=this.reads.get(url);if(old)this.readBytes-=old.bytes;
      this.reads.delete(url);this.reads.set(url,{tag,data,bytes,order,managerEpoch:cacheEpoch});this.readBytes+=bytes;
      while(this.reads.size>32||this.readBytes>8*1024*1024){
        const key=this.reads.keys().next().value!;this.readBytes-=this.reads.get(key)!.bytes;this.reads.delete(key);
      }
    }
    return data;
  }
}

export const connection = new WorkspaceConnection();
export const workspaceJson = (url: string, init?: RequestInit) => connection.json(url, init);

export function workspaceEvents(message: (event: MessageEvent) => void, online: (value: boolean, catchUp?: boolean) => void,
  http = connection, createStream: (url: string) => EventSource = url => new EventSource(url)) {
  let stream: EventSource | null = null;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 2000, disposed = false;
  const close = () => {
    clearTimeout(stableTimer);
    stableTimer = undefined;
    if (stream) { stream.onopen = null; stream.onerror = null; stream.onmessage = null; stream.close(); stream = null; }
    online(false, true);
  };
  const retry = () => {
    if (disposed || retryTimer !== undefined || http.snapshot().phase !== 'ready') return;
    const delay = backoff;
    backoff = Math.min(backoff * 2, 30000);
    retryTimer = setTimeout(() => { retryTimer = undefined; sync(); }, delay);
  };
  const sync = () => {
    if (disposed) return;
    if (http.snapshot().phase !== 'ready') {
      clearTimeout(retryTimer); retryTimer = undefined; close(); return;
    }
    if (stream || retryTimer !== undefined) return;
    let current: EventSource;
    try { current = createStream('/api/events'); }
    catch { http.streamEvent('open_failed'); online(false, true); void http.recover(); retry(); return; }
    stream = current;
    let confirmed = false;
    current.onmessage = event => {
      if (disposed || stream !== current) return;
      try {
        const parsed = JSON.parse(event.data);
        if (!confirmed && parsed?.connected === true) {
          confirmed = true;
          const catchUp = http.observeStreamHandshake(
            typeof parsed.seq === 'number' ? parsed.seq : undefined,
            typeof parsed.managerEpoch === 'string' ? parsed.managerEpoch : null,
          );
          online(true, catchUp);
        } else if (parsed && !parsed.connected && typeof parsed.seq === 'number') {
          if (http.observeStreamSeq(parsed.seq)) {
            online(true, true);
          }
        }
      } catch { /* The existing consumer handles malformed notifications. */ }
      message(event);
    };
    current.onopen = () => {
      if (disposed || stream !== current) return;
      http.streamEvent('opened');
      clearTimeout(stableTimer);
      stableTimer = setTimeout(() => { backoff = 2000; http.stable(); }, 10000);
    };
    current.onerror = () => {
      if (disposed || stream !== current) return;
      http.streamEvent('interrupted'); close(); void http.recover(); retry();
    };
  };
  const unsubscribe = http.subscribe(sync);
  sync();
  return () => { disposed = true; clearTimeout(retryTimer); unsubscribe(); close(); };
}
