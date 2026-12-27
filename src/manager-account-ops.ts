import fs from 'node:fs';
import {bindingToken, entities, profilesForEngine} from './catalog.ts';
import {findEntitySpec} from './lane-identity.ts';
import {bindEntitySession, prepareEntitySession, updateCharterFrontmatter} from './entity-session.ts';
import {accountQueuedInput} from './account-queued-input.ts';
import {
  hasUnfinishedTools,
  inspectNativeContinuation,
  prepareNativeContinuation,
  verifyNativeContinuation,
} from './native-history.ts';
import {nextQueued} from './delivery.ts';
import {assertNoHygieneBarrier} from './hygiene-lock.ts';
import {CommandRejectedError, type CommandRejectCode} from './command-errors.ts';
import {laneResumeBlocker} from './incoming-admission.ts';
import {isCyberPolicyIncomingWork} from './workflow/cyber-policy.ts';
import type {Conversation, Profile} from './types.ts';
import type {ManagerContext} from './manager-context.ts';

export function createAccountOps(ctx: ManagerContext) {
  const {
    cfg,
    store,
    capacity,
    lanes,
    assertNotChanging,
    accountSelectionPendingInput,
    continuationStopRevision,
    laneStopDecision,
    resumeExecutionBlocker,
    notify,
    event,
    onProfileSwitched,
  } = ctx;

  async function prepareAccountBinding(c: Conversation): Promise<Partial<Conversation>> {
    const spec = findEntitySpec(entities(cfg), c);
    if (!spec) throw Error('Entity charter not found; turn was not started.');
    const prepared = prepareEntitySession(cfg, c, spec);
    const bound = c.nativeId ? bindEntitySession(cfg, c, spec, c.nativeId) : null;
    const freshSpec = findEntitySpec(entities(cfg), c);
    const b = freshSpec?.engines[c.engine];
    if (!freshSpec || b?.profile !== c.profile || b.sessionId !== (c.nativeId || '') || b.model !== c.model) {
      throw Error('Entity binding changed during account selection; reconciliation required.');
    }
    return {
      runFile: null,
      bootstrap: prepared.bootstrap,
      nativePath: c.nativePath,
      canonicalBinding: bound?.CanonicalBinding || bindingToken(freshSpec, c.engine),
      newNative: false,
    };
  }

  async function syncCharterAfterProfileChange(id: string): Promise<boolean> {
    if (cfg.testMode) return false;
    const current = store.get(id);
    if (!current.entity || current.executionHostId) return false;
    let changed = false;
    try {
      if (current.nativeId) {
        const prevCanonical = current.canonicalBinding;
        const bound = await ctx.dispatch.checkpointWorkspace(id, true);
        if (bound && (bound.Status === 'Bound' || prevCanonical !== bound.CanonicalBinding)) {
          changed = true;
        }
      } else {
        const spec = findEntitySpec(entities(cfg), current);
        const saved = spec?.engines[current.engine];
        if (spec && saved && !saved.sessionId && spec.charter && fs.existsSync(spec.charter)) {
          const updated = updateCharterFrontmatter(spec.charter, {
            [`${current.engine}_home_profile`]: current.profile,
            [`${current.engine}_model`]: current.model || '',
            last_engine: current.engine,
          });
          const nextSpec = {
            ...spec,
            lastEngine: current.engine,
            engines: {
              ...spec.engines,
              [current.engine]: {
                ...saved,
                profile: current.profile,
                model: current.model || '',
              },
            },
          };
          const nextToken = bindingToken(nextSpec, current.engine);
          if (current.canonicalBinding !== nextToken) {
            store.update(id, {canonicalBinding: nextToken});
            changed = true;
          }
          if (updated) changed = true;
        }
      }
      if (changed) {
        ctx.projectCatalog?.refresh();
        setImmediate(() => void ctx.sessions?.observeNativeSources?.().catch(() => {}));
      }
    } catch {
      /* Best-effort charter metadata sync after verified switch; next turn re-binds atomically. */
    }
    return changed;
  }

  async function applyAccountSelection(
    c: Conversation,
    to: Profile,
    model: string,
    data: any,
    preservePool = false,
  ) {
    if (c.profile === to.id && c.model === model && !data.resumeInputId) {
      assertNotChanging(c.id);
      ctx.dispatch.assertCurrentEntity(c);
      lanes.setChanging(c.id, true);
      try {
        if (await syncCharterAfterProfileChange(c.id)) {
          notify(c.id, true);
        }
      } finally {
        lanes.setChanging(c.id, false);
      }
      return;
    }
    assertNotChanging(c.id);
    const from = profilesForEngine(cfg, c.engine).find((p) => p.id === c.profile);
    if (!from || from.engine !== to.engine || to.engine !== c.engine || c.executionHostId || c.agentLaneBinding) {
      throw Object.assign(Error('Exact local account binding is not verified.'), {status: 409});
    }
    const identity = (v: Conversation) =>
      JSON.stringify([
        v.id,
        v.project,
        v.entityId,
        v.entity,
        v.engine,
        v.profile,
        v.nativeId,
        v.nativePath,
        v.cwd,
        v.model,
        v.pool,
        v.canonicalBinding,
        v.executionBinding,
        v.currentExecution,
        v.activeTaskId,
        v.runFile,
        v.ownerStop,
        v.status,
        v.released,
        v.autoContinue,
        continuationStopRevision(v),
        store.messageControlSummary(v.id),
      ]);
    const expected = identity(c);
    const queued = accountQueuedInput(store, c, data.resumeInputId, continuationStopRevision(c));
    if (queued && model !== c.model) {
      throw Object.assign(Error('For the current input, only an account with the same model can be selected.'), {status: 409});
    }
    if (queued && data.nativeBranchChoice && data.nativeBranchChoice.strategy !== 'current_source') {
      throw Object.assign(
        Error('The current input continues the source branch. Selecting a different branch requires a separate decision after the queue clears.'),
        {status: 409},
      );
    }
    let transferSessions: string[] = [];
    const guard = () => {
      assertNoHygieneBarrier(lanes, {engine: c.engine, profile: c.profile, sessionId: c.nativeId});
      assertNoHygieneBarrier(lanes, {engine: to.engine, profile: to.id, sessionId: c.nativeId});
      const actual = store.get(c.id);
      if (identity(actual) !== expected) {
        throw Object.assign(Error('Account, Stop, or incoming messages changed; selection was not applied.'), {status: 409});
      }
      ctx.dispatch.assertCurrentEntity(actual);
      if (accountSelectionPendingInput(actual)) {
        throw Object.assign(Error('Previous input has no confirmed worker completion; account change held.'), {
          status: 409,
        });
      }
      const binding = actual.executionBinding;
      if (
        binding &&
        (binding.nativeSessionId !== (actual.nativeId || '') ||
          binding.profile !== actual.profile ||
          binding.engine !== actual.engine ||
          binding.executionHostId)
      ) {
        throw Object.assign(Error('Execution binding changed; account selection refused.'), {status: 409});
      }
      if (actual.nativeChildren?.children.some((child) => child.state !== 'completed')) {
        throw Object.assign(Error('Native children are still active or unknown; account selection refused.'), {status: 409});
      }
      const hasUncertainIncomingWork = () =>
        !actual.networkRecovery &&
        actual.status !== 'reconciling' &&
        !lanes.pendingRequestsFor(actual.id).some((r) => r.delivery === 'unknown') &&
        (ctx.workspaceMail?.activeWorksForConversation?.(actual.id) ?? []).some(
          (w) => w.origin !== 'chat' && w.conversationId === actual.id && w.status === 'uncertain',
        );
      const rejectCodeForHold = (h: any): CommandRejectCode => {
        if (h?.code === 'OWNER_LANE_STOP' || h?.code === 'OWNER_PROJECT_STOP') return 'STOPPED';
        if (h?.code === 'BUSY') return 'BUSY';
        if (
          h?.code === 'RESULT_UNKNOWN' &&
          ((h?.action && 'workId' in h.action && typeof h.action.workId === 'string') ||
            hasUncertainIncomingWork())
        ) {
          return 'INCOMING_WORK_UNCONFIRMED';
        }
        if (h?.code === 'RESULT_UNKNOWN' || h?.code === 'APPLICATION_UNKNOWN') return 'NEEDS_RECOVERY';
        return 'BUSY';
      };
      let hold = laneStopDecision(actual, true);
      if (queued) {
        const current = accountQueuedInput(store, actual, queued.id, continuationStopRevision(actual));
        if (current?.id !== queued.id) throw Object.assign(Error('Current input changed'), {status: 409});
        const admission = ctx.dispatch.incomingAdmission(actual.id, current, false, false, undefined, true, true);
        if (!admission.allowed) hold = hold || admission.eligibility;
      } else {
        hold = hold || resumeExecutionBlocker(actual, {ownPreparation: true});
        const allActiveWorks = ctx.workspaceMail?.activeWorksForConversation?.(actual.id) ?? [];
        const activeBlocks = allActiveWorks.filter(
          (w) => w.status === 'uncertain' || (w.origin !== 'chat' && w.status === 'waiting_owner'),
        );
        const isCyberPolicyOnly =
          activeBlocks.length > 0 &&
          activeBlocks.every((w) => isCyberPolicyIncomingWork(w, actual, activeBlocks));
        const pendingInputs = store.pendingInputMetadata(actual.id, true);
        const callbacks = lanes.pendingRequestsFor(actual.id);
        const hasUnknownCallback = callbacks.some((r) => r.delivery === 'unknown');
        const allowCyberPolicySameProfile =
          actual.status === 'waiting_owner' &&
          !actual.networkRecovery &&
          !actual.executionBinding?.pendingInputId &&
          actual.currentExecution?.phase !== 'running' &&
          c.profile === to.id &&
          !data.resumeInputId &&
          !lanes.isBusy(actual.id, {ignoreChanging: true, includeRequests: true}) &&
          !lanes.hasPendingRequests(actual.id) &&
          !store.hasActiveOrQueuedMessage(actual.id) &&
          pendingInputs.length === 0 &&
          isCyberPolicyOnly;
        if (hold?.code === 'RESULT_UNKNOWN' && allowCyberPolicySameProfile) {
          const cyberPolicyIds = new Set(activeBlocks.map((w) => w.id));
          const holdActionWorkId =
            hold.action && 'workId' in hold.action && typeof hold.action.workId === 'string'
              ? hold.action.workId
              : '';
          const holdMatchesCyberPolicyWork = holdActionWorkId
            ? cyberPolicyIds.has(holdActionWorkId)
            : activeBlocks.some((w) => w.origin !== 'chat' && w.status === 'uncertain');
          if (holdMatchesCyberPolicyWork) {
            const stopHold = laneStopDecision(actual, true, null);
            const remainingFromCtx = resumeExecutionBlocker(actual, {
              ownPreparation: true,
              ignoreWorkIds: cyberPolicyIds,
            });
            const remainingWorks = allActiveWorks.filter((w) => !cyberPolicyIds.has(w.id));
            const remainingDirect = laneResumeBlocker(
              actual,
              pendingInputs,
              remainingWorks,
              continuationStopRevision(actual),
              {
                busy: lanes.isBusy(actual.id, {ignoreChanging: true, includeRequests: true}),
                callback: hasUnknownCallback ? 'unknown' : callbacks[0]?.delivery,
              },
            );
            hold = stopHold || remainingFromCtx || remainingDirect;
          }
        }
        if (actual.status === 'waiting_owner' && activeBlocks.length > 0 && !allowCyberPolicySameProfile) {
          const directStop = laneStopDecision(actual, true, null);
          if (directStop) {
            throw new CommandRejectedError(rejectCodeForHold(directStop), directStop.reason, 409);
          }
          if (actual.executionBinding?.pendingInputId || actual.networkRecovery || hasUnknownCallback) {
            throw new CommandRejectedError(
              'NEEDS_RECOVERY',
              'Previous input or worker response is unconfirmed; account or model change held.',
              409,
            );
          }
          if (
            actual.currentExecution?.phase === 'running' ||
            lanes.isBusy(actual.id, {ignoreChanging: true, includeRequests: true}) ||
            lanes.hasPendingRequests(actual.id) ||
            store.hasActiveOrQueuedMessage(actual.id) ||
            pendingInputs.length > 0
          ) {
            throw new CommandRejectedError(
              'BUSY',
              'Finish the current turn and queued messages first',
              409,
            );
          }
          throw new CommandRejectedError(
            'INCOMING_WORK_UNCONFIRMED',
            'Incoming work outcome is unconfirmed; account or model change held.',
            409,
          );
        }
        if (hold) {
          throw new CommandRejectedError(rejectCodeForHold(hold), hold.reason, 409);
        }
      }
      if (hold) throw new CommandRejectedError(rejectCodeForHold(hold), hold.reason, 409);
      if (c.nativeId) {
        for (const other of store.conversations()) {
          if (
            other.id === c.id ||
            other.engine !== c.engine ||
            !other.nativeId ||
            ![c.nativeId, ...transferSessions].includes(other.nativeId) ||
            other.executionHostId ||
            ![from.id, to.id].includes(other.profile)
          ) {
            continue;
          }
          if (
            lanes.isBusy(other.id, {includeAgent: true}) ||
            other.status === 'running' ||
            other.status === 'reconciling' ||
            other.networkRecovery ||
            other.currentExecution?.phase === 'running' ||
            other.executionBinding?.pendingInputId ||
            resumeExecutionBlocker(other, {ownPreparation: true}) ||
            store.pendingInputMetadata(other.id).length > 0
          ) {
            throw Object.assign(Error('Another worker is using this native session or its outcome is unknown.'), {
              status: 409,
            });
          }
        }
      }
    };
    guard();
    lanes.setChanging(c.id, true);
    try {
      await ctx.sessions.checkSettingLifecycle(store.get(c.id), data);
      guard();
      if (c.nativeId && c.profile !== to.id && !cfg.testMode) {
        await inspectNativeContinuation(c, from, to, cfg.work, {
          assertCurrent: guard,
          branchChoice: data.nativeBranchChoice,
          contextFingerprint: expected,
          assertSessionsIdle: (ids) => {
            transferSessions = ids;
            guard();
          },
        });
        guard();
      }
      if (c.entity && c.nativeId && !cfg.testMode) {
        await ctx.dispatch.checkpointWorkspace(c.id, true);
        guard();
      }
      const agent = lanes.getAgent(c.id);
      if (agent?.read) {
        const observed = await agent.read();
        guard();
        if (hasUnfinishedTools(observed.thread)) {
          throw Object.assign(Error('Native tool actions have not finished; account change held.'), {status: 409});
        }
      }
      await agent?.close();
      guard();
      lanes.deleteAgent(c.id);
      ctx.turnEngine?.clearTurnTracking?.(c.id);
      let nativePath = c.nativePath;
      let transfer: Awaited<ReturnType<typeof prepareNativeContinuation>> | undefined;
      if (c.nativeId && c.profile !== to.id && !cfg.testMode) {
        const receipt = await prepareNativeContinuation(c, from, to, cfg.work, {
          assertCurrent: guard,
          branchChoice: data.nativeBranchChoice,
          contextFingerprint: expected,
          assertSessionsIdle: (ids) => {
            transferSessions = ids;
            guard();
          },
        });
        guard();
        if (receipt.sessionId !== c.nativeId || receipt.source !== from.id || receipt.target !== to.id || !receipt.destination) {
          throw Error('Exact history transfer receipt is missing; automatic retry is disabled.');
        }
        nativePath = receipt.destination;
        transfer = receipt;
      }
      await ctx.sessions.checkSettingLifecycle(store.get(c.id), {});
      guard();
      if (transfer) {
        await verifyNativeContinuation(transfer, guard);
        guard();
      }
      store.transaction(() => {
        guard();
        const latest = store.get(c.id);
        const preserveIncomingBlock =
          !queued &&
          latest.status === 'waiting_owner' &&
          (ctx.workspaceMail?.blockingIncomingWorks?.(c.id) ?? []).some(
            (w) =>
              w.origin !== 'chat' &&
              w.conversationId === c.id &&
              (w.status === 'waiting_owner' || w.status === 'uncertain'),
          );
        store.update(c.id, {
          profile: to.id,
          model,
          pool: preservePool ? c.pool : [to.id],
          runFile: null,
          nativePath,
          newNative: false,
          released: false,
          status: queued ? 'queued' : preserveIncomingBlock ? 'waiting_owner' : 'idle',
          error: preserveIncomingBlock ? latest.error : null,
          retryAt: null,
          ...(transfer ? {lastProfileSwitchAt: new Date().toISOString()} : {}),
          nativeHistoryProfiles: [...new Set([...(c.nativeHistoryProfiles || []), c.profile, to.id])],
          currentExecution: preserveIncomingBlock ? latest.currentExecution : null,
          executionSettings: null,
          executionBinding:
            preserveIncomingBlock && latest.executionBinding && c.profile === to.id
              ? latest.executionBinding
              : {
                  nativeSessionId: c.nativeId || '',
                  engine: c.engine,
                  profile: to.id,
                  executionHostId: null,
                  pendingInputId: null,
                  previousTurnId: c.currentExecution?.turnId || null,
                },
        });
        store.event(c.id, 'model', 'Account and model selected; conversation preserved', {
          from: {
            profile: c.profile,
            model: c.model,
            nativePath: c.nativePath,
            canonicalBinding: c.canonicalBinding,
            executionBinding: c.executionBinding,
            currentExecution: c.currentExecution,
          },
          to: {profile: to.id, model, nativePath},
          nativeStarted: false,
        });
        if (transfer && transfer.mode !== 'existing_target') {
          const seq = store.event(c.id, 'profile', 'History transferred to account ' + to.id, {
            nativeId: c.nativeId,
            sha256: transfer.sha256,
            mode: transfer.mode,
            evidence: transfer.evidence,
            quarantined: transfer.quarantined,
          });
          const proof = store.db.prepare('SELECT created_at FROM events WHERE seq=?').get(seq) as {created_at: string};
          store.update(c.id, {lastProfileSwitchAt: proof.created_at});
        }
      });
      await syncCharterAfterProfileChange(c.id);
      onProfileSwitched(c.id);
      notify(c.id, true);
    } finally {
      lanes.setChanging(c.id, false);
    }
    if (queued && data.resumeInputId === queued.id && nextQueued(store, c.id)?.id === queued.id) {
      void ctx.turnEngine.pump(c.id);
    }
  }

  async function switchProfile(id: string, targetId: string) {
    if (store.get(id).executionHostId) throw Error('Remote LAN hosts are deprecated');
    assertNotChanging(id);
    if (store.get(id).engine === 'gemini') {
      throw Error('Gemini cross-profile native migration is not verified');
    }
    lanes.setChanging(id, true);
    try {
      let c = store.get(id);
      if (c.profile === targetId) return;
      if (!c.pool.includes(targetId)) throw new Error('Account is not in the selected pool');
      const all = profilesForEngine(cfg, c.engine);
      const from = all.find((p) => p.id === c.profile)!;
      const to = all.find((p) => p.id === targetId && p.engine === c.engine);
      if (!from || !to || !to.hasLogin) throw new Error('Profile is unavailable');
      if (from.provider !== to.provider) {
        throw Error('Switch providers via model selection, not the account pool');
      }
      const agent = lanes.getAgent(id);
      if (agent?.read) {
        const history = await agent.read();
        if (hasUnfinishedTools(history.thread)) {
          throw new Error('Native history has unfinished tool calls; verify their outcome first');
        }
      }
      await ctx.sessions.checkSettingLifecycle(store.get(id), {});
      if (c.entity && c.nativeId && !cfg.testMode) await ctx.dispatch.checkpointWorkspace(c.id);
      lanes.deleteAgent(id);
      await agent?.close();
      let nativePath = c.nativePath;
      if (c.nativeId && !cfg.testMode) {
        const pin = JSON.stringify([c.nativeId, c.profile, c.model, c.cwd, c.ownerStop, continuationStopRevision(c)]);
        let transferSessions: string[] = [];
        const guard = () => {
          assertNoHygieneBarrier(lanes, {engine: c.engine, profile: c.profile, sessionId: c.nativeId});
          assertNoHygieneBarrier(lanes, {engine: to.engine, profile: to.id, sessionId: c.nativeId});
          const current = store.get(id);
          if (
            JSON.stringify([
              current.nativeId,
              current.profile,
              current.model,
              current.cwd,
              current.ownerStop,
              continuationStopRevision(current),
            ]) !== pin ||
            laneStopDecision(current, true) ||
            current.networkRecovery ||
            current.executionBinding?.pendingInputId ||
            current.currentExecution?.phase === 'running' ||
            current.nativeChildren?.children.some((x) => x.state !== 'completed') ||
            !!store.anyPendingControlMetadata(id)
          ) {
            throw Object.assign(Error('Account transfer lost its current input/native ownership'), {status: 409});
          }
          if (
            store
              .conversations()
              .some(
                (other) =>
                  other.id !== id &&
                  !!other.nativeId &&
                  [c.nativeId, ...transferSessions].includes(other.nativeId) &&
                  other.engine === c.engine &&
                  [from.id, to.id].includes(other.profile) &&
                  (lanes.hasAgent(other.id) ||
                    other.status === 'running' ||
                    other.status === 'reconciling' ||
                    other.networkRecovery ||
                    other.executionBinding?.pendingInputId),
              )
          ) {
            throw Object.assign(Error('Native destination has another writer'), {status: 409});
          }
        };
        const copied = await prepareNativeContinuation(c, from, to, cfg.work, {
          assertCurrent: guard,
          assertSessionsIdle: (ids) => {
            transferSessions = ids;
            guard();
          },
        });
        nativePath = copied.destination;
        event(id, 'profile', 'History transferred to account ' + targetId, {
          nativeId: c.nativeId,
          sha256: copied.sha256,
        });
      }
      assertNoHygieneBarrier(lanes, {engine: c.engine, profile: c.profile, sessionId: c.nativeId});
      assertNoHygieneBarrier(lanes, {engine: to.engine, profile: targetId, sessionId: c.nativeId});
      c = store.update(id, {
        profile: targetId,
        nativePath,
        runFile: null,
        lastProfileSwitchAt: new Date().toISOString(),
        ...(c.executionBinding ? {executionBinding: {...c.executionBinding, profile: targetId}} : {}),
      });
      await syncCharterAfterProfileChange(id);
      capacity.audit('switch', targetId, `${c.title}: ${from.id} -> ${targetId}; model ${c.model} preserved`);
      onProfileSwitched(id);
      notify(id, false, true);
    } finally {
      lanes.setChanging(id, false);
    }
  }

  return {prepareAccountBinding, applyAccountSelection, switchProfile};
}
