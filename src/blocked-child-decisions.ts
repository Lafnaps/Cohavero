import type {ManagerContext} from './manager-context.ts';
import type {RunSnapshot} from './entity-session.ts';
import type {BlockedChildDecisionView, BlockingIncomingWorkOverrideActions} from './lane-view.ts';
import {projectBlockingOverrideActions} from './lane-action-guards.ts';
import {findEntitySpec} from './lane-identity.ts';
import {assertScopedCurrentEntity} from './dispatched-lane-guard.ts';
import {isLaneEffectivelyStopped} from './owner-stop-store.ts';
import type {Work} from './workspace-mail.ts';

function childActions(ctx: ManagerContext, work: Work, snapshot: RunSnapshot): BlockingIncomingWorkOverrideActions {
  const unavailable = {canResume: false, canCancel: false, canCancelAndSend: false};
  if (!work.conversationId) return unavailable;
  try {
    const child = ctx.store.get(work.conversationId);
    let historicalError = snapshot.error || undefined;
    try {
      assertScopedCurrentEntity(ctx, child);
    } catch {
      historicalError = 'The assignment is bound to an earlier session.';
    }
    const sid = (child.nativeId || findEntitySpec(ctx.projectCatalog.value.entities || [], child)
      ?.engines[child.engine]?.sessionId)?.trim().toLowerCase();
    return projectBlockingOverrideActions({
      externalActive: !!sid && snapshot.processes?.some((p) =>
        p.sessionId?.toLowerCase() === sid && (!p.engine || p.engine === child.engine)),
      historicalError,
      busy: ctx.lanes.isBusy(child.id, {includeRequests: true}) ||
        (child.currentExecution?.phase === 'running' && ctx.lanes.hasAgent(child.id)),
      conversationStatus: child.status,
      stopped: isLaneEffectivelyStopped(ctx.store.db, child),
      lanePaused: child.status === 'paused_by_owner' || Boolean(child.ownerStop?.stopped),
      blockingIncomingCount: ctx.workspaceMail.blockingIncomingWorks(child.id).length,
    });
  } catch {
    return unavailable;
  }
}

// Reuse the active work snapshot. Never walk completed history or recursively project a child session.
export function blockedChildDecisions(
  ctx: ManagerContext, conversationId: string, parentId: string, snapshot: RunSnapshot,
): BlockedChildDecisionView[] {
  const {workspaceMail, store, projectCatalog} = ctx;
  const byParent = store.readInputs.memo('owner-decision-children', () => {
    const groups = new Map<string, Work[]>();
    const active = workspaceMail.activeWorks();
    const parents = new Map(active.map((work) => [work.id, work.conversationId]));
    for (const w of active) {
      if (!w.parent || w.origin === 'chat' || w.status !== 'waiting_owner' || w.report?.waitFor === 'external') continue;
      const owner = parents.get(w.parent);
      if (!owner) continue;
      const id = owner + '\0' + w.parent;
      const group = groups.get(id) || [];
      group.push(w);
      groups.set(id, group);
    }
    return groups;
  });
  const children = byParent.get(conversationId + '\0' + parentId);
  if (!children) return [];
  return children.slice().sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, 10).map((child) => {
      const target = store.db.prepare("SELECT json_extract(data,'$.project') AS project, json_extract(data,'$.entity') AS entity FROM workspace_entities WHERE id=?")
        .get(child.to) as {project: string; entity: string} | undefined;
      const project = target?.project || '';
      const summary = String(child.report?.summary || child.reason || '')
        .replace(/[\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
      return {
        workId: child.id, conversationId: child.conversationId || null,
        targetEntity: target?.entity || child.to, targetProject: project,
        targetProjectName: projectCatalog.value.projects.find((item) => item.id === project)?.name,
        summary: summary.length > 240 ? summary.slice(0, 239).replace(/[\ud800-\udbff]$/, '') + '…' : summary,
        updatedAt: child.updatedAt, key: child.key, root: child.root,
        reportStatus: child.report?.status || '', reportMessageId: child.report?.messageId || '',
        nextStep: child.report?.nextStep || '', overrideActions: childActions(ctx, child, snapshot),
      };
    });
}
