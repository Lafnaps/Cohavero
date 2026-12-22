import {entities} from './catalog.ts';
import {CommandRejectedError} from './command-errors.ts';
import {assertLaneActionAllowed} from './lane-action-guards.ts';
import {findEntitySpec} from './lane-identity.ts';
import {isLaneEffectivelyStopped} from './owner-stop-store.ts';
import type {ManagerContext} from './manager-context.ts';
import type {Conversation} from './types.ts';

export interface ObservedDispatchedLane {
  conversationId: string;
  nativeId: string | null;
  engine: Conversation['engine'];
  profile: string;
  project: string;
  entity: string | null;
  entityId: string | null;
  externalActive: boolean;
  discoveryError?: string;
  historicalError?: string;
}

/**
 * Validate `conv` against its own charter without scanning unrelated projects in `cfg.projects`.
 * Falls back to `ctx.dispatch.assertCurrentEntity(conv)` when no live catalog is attached
 * (e.g. minimal unit-test harnesses).
 */
export function assertScopedCurrentEntity(ctx: ManagerContext, conv: Conversation): void {
  if (!conv.entity && !conv.entityId) return;
  const catalogEntities = ctx.projectCatalog?.value?.entities;
  if (!Array.isArray(catalogEntities) || catalogEntities.length === 0) {
    ctx.dispatch.assertCurrentEntity(conv);
    return;
  }
  const spec = findEntitySpec(catalogEntities, conv);
  const readSpecs = spec ? entities(ctx.cfg, spec) : [];
  ctx.dispatch.assertCurrentEntity(conv, readSpecs);
}

/**
 * Perform real asynchronous external-process observation (`observeExternalProcesses: true`)
 * and scoped current-entity validation before opening a cancellation SQLite transaction or
 * advertising `canCancelWork` in pending-input projections.
 *
 * Fail-closed: if external process observation fails or returns an unknown execution state,
 * `discoveryError` is populated so cancellation is neither advertised nor accepted.
 */
export async function observeDispatchedLaneAvailability(
  ctx: ManagerContext,
  conv: Conversation,
  options?: {ignoreChanging?: boolean},
): Promise<ObservedDispatchedLane> {
  const base: ObservedDispatchedLane = {
    conversationId: conv.id,
    nativeId: conv.nativeId || null,
    engine: conv.engine,
    profile: conv.profile,
    project: conv.project,
    entity: conv.entity || null,
    entityId: conv.entityId || null,
    externalActive: false,
  };

  try {
    assertScopedCurrentEntity(ctx, conv);
  } catch (err: any) {
    base.historicalError = err?.message || 'Conversation is no longer the current session of this entity';
  }

  try {
    const obs = await ctx.sessions.currentSessionForConversation(conv, true, false, {
      ignoreOwnChanging: options?.ignoreChanging,
      observeExternalProcesses: true,
    });
    if (!obs || !obs.execution || !obs.ownership) {
      base.discoveryError = 'External process observation is unavailable; cancelling dispatched work is unavailable.';
    } else if (obs.execution.kind === 'external_run') {
      base.externalActive = true;
    } else if (obs.execution.kind === 'unknown' || obs.ownership.mode === 'unknown') {
      base.discoveryError =
        obs.execution.reason || 'External process observation failed; cancelling dispatched work is unavailable.';
    }
  } catch (err: any) {
    base.discoveryError =
      err?.message || 'External process observation failed; cancelling dispatched work is unavailable.';
  }

  return base;
}

/**
 * Synchronously revalidate conversation identity, external-process observation, scoped charter,
 * busy/running/reconciling guards inside the cancellation SQLite transaction.
 */
export function assertObservedDispatchedLane(
  ctx: ManagerContext,
  cid: string,
  observed: ObservedDispatchedLane | null | undefined,
  options?: {ignoreChanging?: boolean},
): void {
  const conv = ctx.store.get(cid);
  if (
    !observed ||
    conv.id !== observed.conversationId ||
    (conv.nativeId || null) !== observed.nativeId ||
    conv.engine !== observed.engine ||
    conv.profile !== observed.profile ||
    conv.project !== observed.project ||
    (conv.entity || null) !== observed.entity ||
    (conv.entityId || null) !== observed.entityId
  ) {
    throw new CommandRejectedError(
      'INCOMING_WORK_CHANGED',
      'Conversation session identity changed during verification. Refresh state and try again.',
      409,
    );
  }
  if (observed.discoveryError && !observed.externalActive) {
    throw new CommandRejectedError('INCOMING_WORK_UNCONFIRMED', observed.discoveryError, 409);
  }
  let historicalError: string | undefined;
  try {
    assertScopedCurrentEntity(ctx, conv);
  } catch (err: any) {
    historicalError = err?.message || 'Conversation is no longer the current session of this entity';
  }
  assertLaneActionAllowed('cancel_incoming_work', {
    externalActive: observed.externalActive,
    historicalError,
    busy: ctx.lanes.isBusy(cid, {includeRequests: true, ignoreChanging: options?.ignoreChanging}),
    conversationStatus: conv.status,
    stopped: isLaneEffectivelyStopped(ctx.store.db, conv),
    lanePaused: conv.status === 'paused_by_owner' || Boolean(conv.ownerStop?.stopped),
  });
}
