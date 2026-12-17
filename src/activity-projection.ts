import type {Store} from './store.ts';
import {nativeChildrenActivity} from './manual-parent-wake.ts';
import type {WorkspaceMail, Work} from './workspace-mail.ts';
import type {ChatActivity, ChatAttention, Conversation, EntitySpec} from './types.ts';
import {bindingToken} from './catalog.ts';
import {nextQueued} from './delivery.ts';
import {continuationWait, resultHandlingWait} from './continuation-wait.ts';
import type {AnyLaneEligibility} from './lane-availability.ts';
import {findEntitySpec, laneEntityId, sameLane} from './lane-identity.ts';

type Membership = {has(id: string): boolean};
// Reused only within one synchronous list GET. Never retain across requests:
// enqueues and policy changes do not necessarily change conversation.updatedAt.
export type ActivitySnapshot = {conversations: Conversation[]; directory: ReturnType<WorkspaceMail['directory']>; specs?: EntitySpec[]};
export type ActivityRuntime = {
  agents: Membership; starting: Membership; pumping: Membership;
  finishing: Membership; changing: Membership; recovering: Membership;
  shuttingDown: boolean; dispatcherStopped: boolean; dispatcherEnabled: boolean; engineHeld: boolean;
  specs(): EntitySpec[];
  incomingEligibility?(conversation:Conversation):AnyLaneEligibility|undefined;
};

// All reads are local metadata. In particular, dispatcher.policy() can INSERT,
// account admission can refresh quota, and RUN discovery can scan processes.
// None belongs in a public GET or constitutes a promise of future admission.
export function projectActivity(store: Store, mail: WorkspaceMail, c: Conversation, attention: ChatAttention,
  runtime: ActivityRuntime, snapshot?: ActivitySnapshot): ChatActivity {
  const all = snapshot?.conversations ?? store.conversations();
  const cEntityId = laneEntityId(c);
  const related = store.readInputs.active
    ? (() => {
        const idx = store.readInputs.once('activity-conv-idx', () => {
          const byId = new Map<string, Conversation[]>();
          const byLegacy = new Map<string, Conversation[]>();
          for (const x of all) {
            const xid = laneEntityId(x);
            if (xid) {
              let list = byId.get(xid);
              if (!list) { list = []; byId.set(xid, list); }
              list.push(x);
            }
            if (x.entity) {
              const k = `${x.project}\0${x.entity}`;
              let list = byLegacy.get(k);
              if (!list) { list = []; byLegacy.set(k, list); }
              list.push(x);
            }
          }
          return {byId, byLegacy};
        });
        if (!cEntityId && !c.entity) return all.filter(x => x.id === c.id);
        const set = new Map<string, Conversation>();
        if (cEntityId) for (const x of idx.byId.get(cEntityId) ?? []) set.set(x.id, x);
        if (c.entity) for (const x of idx.byLegacy.get(`${c.project}\0${c.entity}`) ?? []) {
          if (sameLane(c, x)) set.set(x.id, x);
        }
        return [...set.values()];
      })()
    : all.filter(x => (!cEntityId && !c.entity ? x.id === c.id : sameLane(c, x)));
  const directory = snapshot?.directory ?? mail.directory();
  const target = store.readInputs.active
    ? (() => {
        const idx = store.readInputs.once('activity-dir-idx', () => {
          const byId = new Map<string, ReturnType<WorkspaceMail['directory']>[number]>();
          const byLegacy = new Map<string, ReturnType<WorkspaceMail['directory']>[number]>();
          for (const e of directory) {
            const eid = laneEntityId(e);
            if (eid && !byId.has(eid)) byId.set(eid, e);
            const k = `${e.project}\0${e.entity}`;
            if (!byLegacy.has(k)) byLegacy.set(k, e);
          }
          return {byId, byLegacy};
        });
        return (cEntityId ? idx.byId.get(cEntityId) : undefined) ?? (c.entity ? idx.byLegacy.get(`${c.project}\0${c.entity}`) : undefined);
      })()
    : (cEntityId ? directory.find(e => laneEntityId(e) === cEntityId) : undefined) ?? directory.find(e => e.project === c.project && e.entity === c.entity);
  const works = store.readInputs.active
    ? (() => {
        const idx = store.readInputs.once('activity-active-works-idx', () => {
          const byTarget = new Map<string, Work[]>();
          const byConv = new Map<string, Work[]>();
          for (const w of mail.activeWorks()) {
            let bt = byTarget.get(w.to);
            if (!bt) { bt = []; byTarget.set(w.to, bt); }
            bt.push(w);
            if (w.conversationId) {
              let bc = byConv.get(w.conversationId);
              if (!bc) { bc = []; byConv.set(w.conversationId, bc); }
              bc.push(w);
            }
          }
          return {byTarget, byConv};
        });
        const targetId = target?.id || '';
        const tList = targetId ? idx.byTarget.get(targetId) : undefined;
        const cList = idx.byConv.get(c.id);
        if (!tList && !cList) return [] as Work[];
        if (!tList) return cList!;
        if (!cList) return tList;
        const seen = new Set<string>();
        const merged: Work[] = [];
        for (const w of tList) { seen.add(w.id); merged.push(w); }
        for (const w of cList) if (!seen.has(w.id)) merged.push(w);
        return merged;
      })()
    : mail.activeWorks().filter(w => (!!target?.id && w.to === target.id) || w.conversationId === c.id);
  const incoming = target ? works.filter(w => w.to === target.id && w.origin !== 'chat' && w.status === 'queued') : [];
  const projectMode = mail.projectMode(c.project);
  const incomingEligibility=runtime.incomingEligibility?.(c);
  const mode = projectMode === 'paused' || c.status === 'paused_by_owner' || c.ownerStop?.stopped || c.released ? 'paused' : 'auto';
  const connected = related.find(x => runtime.agents.has(x.id));
  let recipient = connected || related.find(x => runtime.starting.has(x.id));
  if (incoming.length && !recipient) {
    const specs = snapshot ? (snapshot.specs ??= runtime.specs()) : runtime.specs();
    const spec = findEntitySpec(specs, c);
    const engine = spec?.lastEngine || spec?.defaultEngine || 'codex';
    if (spec) recipient = related.find(x => x.engine === engine && x.canonicalBinding === bindingToken(spec,engine));
  }
  const queued = store.queuedMessages(c.id).filter(m => m.role !== 'assistant');
  const next = nextQueued(store,c.id), reported = c.ownerAttentionReport && store.message(c.ownerAttentionReport.inputId);
  type Block = ChatActivity['queue'][number]['blockedBy'];
  const commonBlock = (): Block => runtime.shuttingDown ? 'shutdown' : runtime.engineHeld ? 'engine_hold'
    : c.status === 'paused_by_owner' ? 'owner_pause'
    : ['running','waiting_owner','waiting_quota','retry_wait','reconciling'].includes(c.status) ? 'current_state'
    : runtime.changing.has(c.id) || runtime.finishing.has(c.id) || runtime.recovering.has(c.id) ? 'transition' : null;
  const mailBlock = (legacy = false): Block => (legacy ? runtime.dispatcherStopped : mail.stopped) || !runtime.dispatcherEnabled ? 'dispatcher_stopped'
    : mail.registryError || !target?.present ? 'registry'
    : mode === 'paused' ? 'policy' : null;
  const observedAt=Date.now();
  // The actual admission observer owns this decision. The projection only
  // groups a recorded denial for older clients; it does not duplicate the test.
  const incomingBlock=():Block=>incomingEligibility
    ? incomingEligibility.allowed?null:'current_state'
    : commonBlock() || mailBlock();
  const queue: ChatActivity['queue'] = queued.map(m => {
    const w = m.workId ? works.find(w => w.id === m.workId) : undefined;
    const blockedBy: Block = (m.workId?incomingBlock():commonBlock())
      || (m.workId ? mailBlock() || (!w || w.messageId !== m.id || !['dispatched','running'].includes(w.status) ? 'work_binding' : null)
        : m.purpose === 'dispatcher_bootstrap' || c.dispatchActivation ? mailBlock(true) || (mode !== 'auto' ? 'policy' : null) : null);
    const wait=continuationWait(store,c,m,observedAt);
    return {source:'message',id:m.id,inputId:m.id,workId:m.workId || null,deliveryMode:m.deliveryMode==='immediate'?'immediate':'after_step',
      ...(wait ? {continuationWait:wait} : {}),
      answersOwnerWait:!blockedBy && attention.source==='task_report' && !!reported && !reported.workId && next?.id===m.id &&
        m.role==='user' && !m.sender && !m.purpose && !m.workId,
      eligibility:blockedBy ? 'blocked' : 'unverified',blockedBy};
  });
  if (recipient?.id === c.id) for (const w of incoming) {
    const blockedBy: Block = incomingBlock()
      || (w.kind === 'note' && !connected ? 'next_session' : null)
      || (works.some(other => other.id !== w.id && other.to === w.to && mail.blocksRecipient(other)) ? 'other_work' : null)
      || (queued.length || runtime.pumping.has(c.id) ||
        !incomingEligibility?.allowed && !['idle','completed'].includes(c.status) ? 'current_state' : null);
    queue.push({source:'work',id:w.id,inputId:null,workId:w.id,deliveryMode:null,answersOwnerWait:false,eligibility:blockedBy ? 'blocked' : 'unverified',blockedBy});
  }
  const binding = c.executionBinding, e = c.currentExecution, m = store.activeInput(c.id);
  const identity = !!c.nativeId && binding?.nativeSessionId === c.nativeId && binding.engine === c.engine &&
    binding.profile === c.profile && binding.executionHostId === (c.executionHostId || null);
  const activeInput = m && m.role !== 'assistant' && ['sending','accepted'].includes(m.status) ? m : undefined;
  const exactTurn = identity && e?.version === 1 && e.conversationId === c.id && e.nativeSessionId === c.nativeId &&
    !!e.turnId && e.phase === 'running' && e.inputId === activeInput?.id && e.turnId === activeInput?.nativeTurnId;
  const exactPending = identity && !e && activeInput && binding?.pendingInputId === activeInput.id && !activeInput.nativeTurnId;
  const active = c.status === 'running' && activeInput && (exactTurn || exactPending);
  const preparing = !active && c.status === 'queued' && queued.length > 0 && (runtime.pumping.has(c.id) || runtime.starting.has(c.id));
  const nativeChildren=nativeChildrenActivity(c,c.nativeChildren?store.message(c.nativeChildren.sourceInputId):undefined);
  const handling=resultHandlingWait(store,c,observedAt,{stopped:mail.stopped,registry:!!mail.registryError,projectPaused:projectMode==='paused'});
  return {
    version:1,conversationId:c.id,nativeSessionId:c.nativeId,engine:c.engine,profile:c.profile,executionHostId:c.executionHostId || null,
    revision:attention.revision,conversationUpdatedAt:c.updatedAt,status:c.status,autoContinue:c.autoContinue,
    ...(incomingEligibility?{incomingEligibility}:{}),
    ...(handling ? {resultHandlingWait:handling} : {}),
    ...(nativeChildren?{nativeChildren}:{}),
    execution:{state:active ? 'active' : preparing ? 'preparing' : nativeChildren?.rootState==='completed' && nativeChildren.activeCount>0 ? 'waiting_children' :
      nativeChildren?.rootState==='unknown' || nativeChildren?.unknownCount || c.status === 'running' || c.status === 'reconciling' ? 'unknown' : 'none',
      inputId:active ? activeInput.id : null,turnId:active && exactTurn ? e!.turnId : null},
    incomingQueue:{workIds:incoming.map(w=>w.id),recipientConversationId:recipient?.id || null,
      blockedBy:runtime.shuttingDown ? 'shutdown' : mail.stopped || !runtime.dispatcherEnabled ? 'dispatcher_stopped'
        : mail.registryError || target && !target.present ? 'registry' : mode==='paused' ? 'policy' : null},
    queue,
    openTasks:works.filter(w => w.conversationId === c.id).map(w => ({id:w.id,origin:w.origin === 'chat' ? 'owner' : 'incoming',status:w.status})),
  };
}
