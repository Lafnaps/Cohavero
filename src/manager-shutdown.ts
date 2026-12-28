import type http from 'node:http';
import {json} from './http.ts';
import {isDirectLoopback} from './http-security.ts';
import {ClaudeAgent} from './claude-sdk.ts';
import {CodexAgent} from './codex.ts';
import {GeminiAgent} from './gemini.ts';
import {MockAgent} from './mock-agent.ts';
import {markServiceStopping, type DrainMember} from './service-lifecycle.ts';
import {closeStallDiagnostics, diagnosticEvent, diagnosticMeasure} from './stall-diagnostics.ts';
import {drainOutstandingProcessTreeKills} from './process-lifecycle.ts';
import {getStorageJobManager} from './storage-jobs.ts';
import type {ManagerContext} from './manager-context.ts';

export function drainLoopback(req: http.IncomingMessage) {
  if (!isDirectLoopback(req)) {
    throw Object.assign(Error('Drain is available only via direct loopback'), {status: 403, notAccepted: true});
  }
}

export function shutdownCause(error: unknown): string {
  try {
    const value = error as {code?: unknown; name?: unknown} | null;
    const codes = ['EACCES', 'EPERM', 'EIO', 'ENOSPC', 'EDQUOT', 'EROFS', 'EBUSY', 'ENOENT', 'ERR_SQLITE_ERROR'];
    const names = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError'];
    return codes.includes(String(value?.code))
      ? String(value?.code)
      : names.includes(String(value?.name))
        ? String(value?.name)
        : 'UnknownError';
  } catch {
    return 'UnknownError';
  }
}

export interface ShutdownFailure {
  state: 'failed';
  phase: string;
  cause: string;
  automaticReplay: false;
}

/**
 * R2-06: Top-level shutdown failure handler that preserves the structured
 * 503 MANAGER_SHUTTING_DOWN + notAccepted contract for settings writes while
 * keeping full shutdown diagnostics.
 */
export function writeShutdownFailureResponse(
  req: Pick<http.IncomingMessage, 'method'>,
  res: http.ServerResponse,
  url: URL,
  shutdownFailure: ShutdownFailure,
): void {
  if (req.method === 'POST' && url.pathname === '/api/worker-pool/settings') {
    json(res, 503, {
      ok: false,
      pid: process.pid,
      service: 'manager',
      error: 'Manager is shutting down; settings cannot be modified.',
      code: 'MANAGER_SHUTTING_DOWN',
      notAccepted: true,
      shutdown: shutdownFailure,
    });
    return;
  }
  json(res, 503, {
    ok: false,
    pid: process.pid,
    service: 'manager',
    shutdown: shutdownFailure,
  });
}

export function createShutdownController(
  ctx: ManagerContext,
  server: http.Server,
  clearTimers: () => void,
) {
  let shutdownAttempt: Promise<void> | null = null;
  let shutdownPhase = 'idle';

  function registeredDrainMembers(): DrainMember[] {
    if (ctx.state.shuttingDown) throw Error('Manager is shutting down');
    const members: DrainMember[] = [];
    for (const [id, agent] of ctx.lanes.agentEntries()) {
      if (agent instanceof MockAgent) continue;
      if (agent instanceof ClaudeAgent) {
        if (agent.active || agent.running) {
          throw Error('Active Claude turn has not finished for drain');
        }
        continue;
      }
      if (
        !(agent instanceof CodexAgent || agent instanceof GeminiAgent) ||
        !agent.child ||
        !agent.drainChild ||
        agent.drainChild.child !== agent.child
      ) {
        throw Error('Native drain registration is not verified for agent');
      }
      if (agent.child.exitCode !== null || agent.child.signalCode !== null) {
        throw Error('Registered drain process has exited');
      }
      members.push({kind: 'agent', id, owner: agent, registration: agent.drainChild});
    }
    if (ctx.sidecarAudit) {
      members.push(...ctx.sidecarAudit.drainMembers());
    }
    if (ctx.workerPool) {
      members.push(...ctx.workerPool.drainMembers());
    }
    return members;
  }

  async function performShutdown() {
    shutdownPhase = 'stopping_marker';
    markServiceStopping(ctx.cfg.runtime, 'manager');
    clearTimers();
    ctx.sessions.closeNativeObservation();
    ctx.accountResets.accepting = false;
    ctx.quotaRefresh.accepting = false;
    ctx.state.shuttingDown = true;
    ctx.streamingDeltas?.flushAll();
    shutdownPhase = 'native_observer';
    const pendingObs = ctx.sessions.pendingNativeObservation();
    if (pendingObs) {
      try {
        await diagnosticMeasure('shutdown.native_observation', () => pendingObs);
      } catch (error) {
        diagnosticEvent('shutdown.native_observation.failed.' + shutdownCause(error).toLowerCase());
      }
    }
    shutdownPhase = 'native_bootstrap';
    await ctx.nativeBootstrap?.close();
    shutdownPhase = 'backup_scheduler';
    await ctx.backupScheduler.stop();
    shutdownPhase = 'server';
    server.close();
    shutdownPhase = 'dispatcher';
    await ctx.dispatcher.stop();
    ctx.workspaceMail.stopped = true;
    shutdownPhase = 'pending_work';
    getStorageJobManager(ctx.state).cancelAll();
    while (
      ctx.workspaceMail.busy ||
      ctx.state.identityPublishing ||
      (ctx.state.activeStorageOps || 0) > 0 ||
      (ctx.state.activeSettingsOps || 0) > 0 ||
      ctx.lanes.hasAnyTransition() ||
      ctx.insights.indexing
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await getStorageJobManager(ctx.state).drainAll();
    shutdownPhase = 'clients';
    for (const res of ctx.clients) res.end();
    const shutdownStartedAt = Date.now();
    const overallManagerBudgetMs = Math.max(
      5_000,
      Number(process.env.COHAVERO_SHUTDOWN_MANAGER_TIMEOUT_MS || 45_000) - 3_000,
    );
    shutdownPhase = 'sidecar_audits';
    if (ctx.sidecarAudit) await ctx.sidecarAudit.shutdown();
    shutdownPhase = 'worker_pool';
    if (ctx.workerPool) await ctx.workerPool.shutdown();
    shutdownPhase = 'agents';
    for (const agent of ctx.lanes.agents()) await agent.close();
    shutdownPhase = 'process_trees';
    const remainingDrainMs = Math.max(
      1_000,
      Math.min(15_000, overallManagerBudgetMs - (Date.now() - shutdownStartedAt)),
    );
    await drainOutstandingProcessTreeKills(remainingDrainMs);
    shutdownPhase = 'flush_streams';
    ctx.streamingDeltas?.flushAll();
    shutdownPhase = 'store';
    ctx.insights.close();
    ctx.store.close();
    shutdownPhase = 'storage_locks';
    if (ctx.managerLocks) {
      await ctx.managerLocks.close();
    }
    shutdownPhase = 'diagnostics';
    await closeStallDiagnostics();
    shutdownPhase = 'exit';
    process.exit(0);
  }

  function shutdown(): Promise<void> {
    if (shutdownAttempt) return shutdownAttempt;
    shutdownAttempt = performShutdown().catch(async (error) => {
      const failure: ShutdownFailure = {
        state: 'failed',
        phase: shutdownPhase,
        cause: shutdownCause(error),
        automaticReplay: false,
      };
      ctx.state.shutdownFailure = failure;
      process.exitCode = 1;
      try {
        diagnosticEvent('shutdown.failed.' + shutdownPhase);
      } catch {}
      try {
        console.error('Manager shutdown failed:', JSON.stringify(failure));
      } catch {}
      try {
        await closeStallDiagnostics();
      } catch (cleanup) {
        try {
          console.error('Manager shutdown diagnostics close failed:', shutdownCause(cleanup));
        } catch {}
      }
    });
    return shutdownAttempt;
  }

  return {registeredDrainMembers, shutdown};
}
