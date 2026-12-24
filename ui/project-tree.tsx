import type {ActiveWorkerPoolSummary} from '../src/worker-pool-schema';
import React,{useEffect,useMemo,useRef,useState} from "react";
import {getActiveI18n, isImeComposing, useI18n} from "./i18n/index.ts";
import {entityView} from "./workbench";
import {sameLaneUI} from "./lane-presentation";
import {ActivityDetailsButton} from "./activity-indicator";
import {EntityGlyph,FolderDisclosureIcon,ProjectGlyph,type FolderDisclosureState} from "./project-appearance";
import {groupUnread,matchesUnreadFilter,readyForOwner,resultBucket} from "./unread-groups";
import {ReadMarkIcon,UnreadSummary} from "./unread-summary";
import {WorkerChip} from './worker-pool-card';
import {canHighlightBackground, workerAccent, workerHint} from './worker-activity';
import {projectActivity} from "./activity-state";
import {
  useFolderDisclosure,
  useFolderRenameEditor,
  useProjectDisclosure,
  type ProjectFolderItem,
} from "./project-disclosure";
import {waitingLaneStatus} from "./waiting-lanes";
import "./project-folders.css";
const EMPTY_TERMINALS: any[] = [];
const EMPTY_WORK_SUMMARY: Record<string, any> = {};
const EMPTY_INSIGHTS: any[] = [];
const EMPTY_FOLDERS: ProjectFolderItem[] = [];

function safeProjectName(project: any): string {
  return project?.name?.trim() || getActiveI18n().t('tree.projectFallback');
}

function safeEntityName(entity: any, fallbackProject?: any): string {
  const fallback = getActiveI18n().t('tree.laneFallback');
  return (entity?.title || entity?.entity || safeProjectName(fallbackProject) || fallback).trim() || fallback;
}

export function ProjectTree({
  projects,
  folders = EMPTY_FOLDERS,
  catalogVersion,
  chats,
  selected,
  search,
  terminals = EMPTY_TERMINALS,
  focusProject,
  focusEntity,
  onProject,
  onEntity,
  onChat,
  filter = "all",
  workSummary = EMPTY_WORK_SUMMARY,
  insights = EMPTY_INSIGHTS,
  onOpenInsight,
  api,
  post,
  onFoldersChanged,
}: any) {
  const {t, fmt} = useI18n();
  const [hoveredChatId, setHoveredChatId] = useState<string | null>(null);
  const renameTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const returnFocusFolderRef = useRef<string | null>(null);

  // A draft edit does not change entity status. Reuse each projection for
  // filtering, the project summary and the row until its inputs change.
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      const label = safeProjectName(p);
      if (p?.id) {
        map.set(p.id, label);
        map.set(String(p.id).toLowerCase(), label);
      }
    }
    return map;
  }, [projects]);

  const duplicateEntityNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of projects) {
      for (const e of p.entities || []) {
        const key = String(e.entity || '').toLowerCase();
        if (key) counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  }, [projects]);

  const peerLabel = (entityName?: string, projectId?: string, currentProjectId?: string) => {
    const name = (entityName || '').trim();
    if (!name) return '';
    const needProject =
      !!projectId &&
      (duplicateEntityNames.has(name.toLowerCase()) ||
        (!!currentProjectId && projectId.toLowerCase() !== currentProjectId.toLowerCase()));
    if (!needProject) return name;
    const projLabel =
      projectNameById.get(projectId!) ||
      projectNameById.get(projectId!.toLowerCase()) ||
      t('tree.projectFallback');
    return `${projLabel} / ${name}`;
  };

  const entityStates = useMemo(() => new Map<any, ReturnType<typeof entityView>>(
    projects.flatMap((p: any) => p.entities.map((e: any) =>
      [e, entityView(e, chats, terminals, workSummary)])),
  ), [projects, chats, terminals, workSummary]);

  // Bidirectional active delegation links for hover highlighting (parent <-> running/awaited peer).
  const delegationLinks = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const link = (a?: string | null, b?: string | null) => {
      if (!a || !b || a === b) return;
      if (!map.has(a)) map.set(a, new Set());
      if (!map.has(b)) map.set(b, new Set());
      map.get(a)!.add(b);
      map.get(b)!.add(a);
    };
    for (const state of entityStates.values()) {
      const chatId = state.chat?.id;
      const delegation = state.activity.delegation;
      if (!chatId || !delegation) continue;
      if (delegation.runOrigin?.kind === 'colleague') {
        link(chatId, delegation.runOrigin.fromConversationId);
      }
      if (delegation.waitingOn?.lanes?.length) {
        for (const peer of delegation.waitingOn.lanes) {
          link(chatId, peer.conversationId);
        }
      }
    }
    return map;
  }, [entityStates]);

  const unreadByLane = useMemo(() => {
    const byId = new Map<string, any[]>();
    const byLane = new Map<string, any[]>();
    for (const item of insights) {
      if (!resultBucket(item)) continue;
      if (item.entityId) {
        const idKey = String(item.entityId).toLowerCase();
        const bucket = byId.get(idKey);
        if (bucket) bucket.push(item);
        else byId.set(idKey, [item]);
      } else {
        const key = JSON.stringify([item.project, item.entity]);
        const items = byLane.get(key);
        if (items) items.push(item);
        else byLane.set(key, [item]);
      }
    }
    return new Map([...entityStates].map(([entity,state]) => {
      const idItems = entity.id ? byId.get(String(entity.id).toLowerCase()) || [] : [];
      const legacyItems = byLane.get(JSON.stringify([entity.project, entity.entity])) || [];
      const items = idItems.length && legacyItems.length ? [...idItems, ...legacyItems] : (idItems.length ? idItems : legacyItems);
      const groups = groupUnread(items);
      const current = state.currentSession;
      const ready = (!current || current.identity.conversationId === state.chat?.id) &&
        readyForOwner(groups.unread.length,current?.laneView,state.activity.kind,state.chat?.status === 'paused_by_owner');
      return [entity,{items, ownerCount:groups.unread.length, colleagueCount:groups.colleague.length, ready}];
    }));
  }, [insights,entityStates]);

  const q = search.trim().toLowerCase();
  const selectedChat = chats.find((c: any) => c.id === selected);
  const currentProject = focusProject || selectedChat?.project;
  const currentEntity = focusEntity || selectedChat?.entity;
  const hydrating = Boolean(selected && !selectedChat && !focusProject);

  const orderedFolders = useMemo(
    () =>
      [...(folders as ProjectFolderItem[])].sort(
        (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
      ),
    [folders],
  );
  const folderIdSet = useMemo(
    () => new Set(orderedFolders.map(f => f.id.toLowerCase())),
    [orderedFolders],
  );

  const currentProjectObj = currentProject
    ? projects.find((p: any) => String(p.id || '').toLowerCase() === String(currentProject).toLowerCase())
    : null;
  const currentFolderId = currentProjectObj?.folderId ? String(currentProjectObj.folderId).toLowerCase() : null;

  const disclosure = useProjectDisclosure(currentProject, q, filter);
  const folderDisclosure = useFolderDisclosure(currentProject, currentFolderId, q, filter, hydrating);
  const treeRootRef = useRef<HTMLDivElement>(null);
  const renameEditor = useFolderRenameEditor({
    folders: orderedFolders,
    catalogVersion,
    api,
    post,
    onCatalogRefresh: onFoldersChanged,
  });

  useEffect(() => {
    if (!renameEditor.state && returnFocusFolderRef.current) {
      const targetId = returnFocusFolderRef.current;
      returnFocusFolderRef.current = null;
      renameTriggerRefs.current[targetId]?.focus({preventScroll: true});
    }
  }, [renameEditor.state]);

  const sortedProjects = useMemo(
    () =>
      [...projects]
        .filter((p: any) => !(p.status === "history" && !p.entry && !p.entities.length))
        .sort((a: any, b: any) =>
          safeProjectName(a).localeCompare(safeProjectName(b), "ru") || String(a.id || '').localeCompare(String(b.id || '')),
        ),
    [projects],
  );

  const renderProjectNode = (p: any, folderMatchedBySearch = false) => {
    const projectLabel = safeProjectName(p);
    const projectMatch =
      folderMatchedBySearch ||
      ((p.name || "") + " " + (p.description || "")).toLowerCase().includes(q);
    const entities = [...p.entities]
      .sort((a: any, b: any) => a.entity.localeCompare(b.entity))
      .filter((e: any) => {
        const state = entityStates.get(e)!;
        const matches =
          !q ||
          projectMatch ||
          (e.title + " " + e.entity).toLowerCase().includes(q) ||
          chats.some(
            (c: any) =>
              sameLaneUI(c, e) &&
              c.title.toLowerCase().includes(q),
          );
        return (
          matches &&
          (filter === "all" ||
            (filter === "attention" && state.attention) ||
            (filter === "working" && state.working) ||
            (filter === "pinned" && state.pinned) ||
            (['unread','colleague','deferred','history'].includes(filter) &&
              insights.some(
                (i: any) =>
                  sameLaneUI(i, e) &&
                  matchesUnreadFilter(i,filter),
              )))
        );
      });
    if (
      (!entities.length && (filter !== "all" || !projectMatch)) ||
      (!p.entities.length && q && !projectMatch)
    )
      return null;

    const single = p.entities.length === 1;
    const states = p.entities.map((e: any) => entityStates.get(e)!);
    const working = states.filter((s: any) => s.working).length;
    const auditingStates = states.filter((s: any) => Boolean(s.activeAudit));
    const auditingCount = auditingStates.length;
    const pools: ActiveWorkerPoolSummary[] = states.flatMap((s: ReturnType<typeof entityView>) => s.activeWorkers ? [s.activeWorkers] : []);
    const projectPool = pools.length ? pools.reduce((a, b) => ({
      ...a, status: a.status === 'stopping' && b.status === 'stopping' ? 'stopping' : 'running',
      running: a.running + b.running, queued: a.queued + b.queued, failed: a.failed + b.failed,
      completed: a.completed + b.completed, total: a.total + b.total,
    })) : null;
    const projectStates = states;
    const groupActivity = projectActivity(projectStates);
    const ownerWaits = projectStates.filter((s: any) => s.activity.ownerRequired || s.activity.waitKind === 'owner').length;
    const projectAttention = states.some((state: any) => state.attention);
    const ProjectGroup = single ? "div" : "details";
    const expanded = disclosure.isOpen(p.id);
    const collapsed = !single && !expanded;
    const laneResults = collapsed ? p.entities.map((e: any) => unreadByLane.get(e)!) : [];
    const ownerCount = laneResults.reduce((n: number, lane: any) => n + lane.ownerCount, 0);
    const colleagueCount = laneResults.reduce((n: number, lane: any) => n + lane.colleagueCount, 0);
    const hasReady = laneResults.some((lane: any) => lane.ready);
    const projectAuditTitle = auditingStates
      .map((s: any) => t('tree.auditTooltip', {
        state: s.activeAudit.status === 'stopping' ? t('tree.auditStopping') : t('tree.auditRunning'),
        model: s.activeAudit.modelLabel,
        round: s.activeAudit.round,
        max: s.activeAudit.maxRounds,
      }))
      .join('\n');

    return (
      <ProjectGroup
        className={(single ? "single-entity-project " : "") + (ownerWaits || projectAttention ? "project-attention" : working && canHighlightBackground(groupActivity) ? "project-working" : "") + (auditingCount > 0 && !ownerWaits && canHighlightBackground(groupActivity) ? " project-auditing" : "")}
        key={p.id}
        open={single ? undefined : expanded}
      >
        {!single && (
          <summary
            className={currentProject === p.id && !currentEntity ? "selected" : ""}
            aria-label={t('tree.projectEntitiesAria', {name: projectLabel})}
            title={t('tree.projectEntitiesTitle')}
            onClick={event => {
              if ((event.target as Element).closest('button, a')) return;
              event.preventDefault();
              disclosure.toggle(p.id, !expanded);
            }}
          >
            <button
              type="button"
              className="project-disclosure-trigger"
              aria-expanded={expanded}
              aria-label={t('tree.projectEntitiesAria', {name: projectLabel})}
              title={t('tree.projectEntitiesTitle')}
              onClick={event => {
                event.preventDefault();
                event.stopPropagation();
                disclosure.toggle(p.id, !expanded);
              }}
            >
              <ProjectGlyph project={p.id} disclosure={expanded ? "expanded" : "collapsed"} />
            </button>
            <button
              className={
                "project-group-name " + (currentProject === p.id && !currentEntity ? "selected" : "")
              }
              title={projectLabel}
              onClick={event => { event.preventDefault(); event.stopPropagation(); onProject(p.id); }}
            >
              <span className="project-name-text">{projectLabel}</span>
              {collapsed && projectPool && <WorkerChip value={projectPool} compact/>}
              {collapsed && auditingCount > 0 && (
                <span
                  className="project-audit-chip"
                  title={projectAuditTitle}
                  aria-label={t('tree.auditingCountAria', {count: fmt.number(auditingCount)})}
                >
                  <span className="lane-audit-chip-dot" aria-hidden="true" />
                  {auditingCount > 1 ? t('tree.auditBadgeCount', {count: fmt.number(auditingCount)}) : t('tree.auditBadge')}
                </span>
              )}
              {hasReady && <span className="project-ready-indicator" role="img" aria-label={t('tree.readyIndicator')} title={t('tree.readyIndicator')}/>}
              {ownerCount > 0 && <span className="project-result-count" title={t('tree.ownerRepliesTitle')} aria-label={t('tree.ownerRepliesAria', {count: fmt.number(ownerCount)})}>
                <ReadMarkIcon kind="unread"/>{ownerCount}
              </span>}
              {colleagueCount > 0 && auditingCount === 0 && <span className="project-result-count result-colleague-count" title={t('tree.colleagueUnreadTitle')} aria-label={t('tree.colleagueUnreadAria', {count: fmt.number(colleagueCount)})}><ReadMarkIcon kind="colleague"/>{colleagueCount}</span>}
            </button>
            <ActivityDetailsButton
              name={projectLabel}
              state={groupActivity}
              chatIds={states.filter((s: any) => !s.run).map((s: any) => s.chat?.id).filter(Boolean)}
              count={ownerWaits ? undefined : working || undefined}
              title={[t('tree.summaryEntities', {count: fmt.number(p.entities.length)}), projectPool ? workerHint(projectPool, t) : '', ownerWaits ? t('tree.summaryOwnerWaits', {count: fmt.number(ownerWaits)}) : '', auditingCount ? t('tree.summaryAuditing', {count: fmt.number(auditingCount)}) : '', working > auditingCount ? t('tree.summaryWorking', {count: fmt.number(working - auditingCount)}) : !auditingCount && !ownerWaits ? groupActivity.label : '', projectAttention ? t('tree.summaryAttention') : ''].filter(Boolean).join(' · ')}
            />
          </summary>
        )}
        <div className="entity-tree">
          {entities.map((e: any) => {
            const state = entityStates.get(e)!;
            const results = unreadByLane.get(e)!;
            const isSelected = currentProject === p.id && currentEntity === e.entity;
            const chatId = state.chat?.id || null;
            const runOrigin = state.activity.delegation?.runOrigin;
            const waitingOn = state.activity.delegation?.waitingOn;
            const isDelegatedRunning = state.activity.kind === 'running' && runOrigin?.kind === 'colleague';
            const isWaitingChildren = state.activity.kind === 'waiting' && (state.activity.waitKind === 'children' || !!waitingOn?.active);
            const isPeerHighlighted = !!chatId && !!hoveredChatId && delegationLinks.get(hoveredChatId)?.has(chatId) === true;
            const hasDelegationLink = !!chatId && delegationLinks.has(chatId);
            const waitingSummaryTitle = waitingOn?.lanes?.length
              ? t('tree.waitingLanesHeader') + '\n' + waitingOn.lanes.map((l) => `• ${peerLabel(l.entity, l.project, p.id) || t('tree.laneFallback')} - ${waitingLaneStatus(l)}`).join('\n')
              : '';
            const originLabel = peerLabel(runOrigin?.fromEntity, runOrigin?.fromProject, p.id);
            const originHint = isDelegatedRunning
              ? t('tree.startedByLane', {name: originLabel || t('tree.colleagueFallback')})
              : state.activity.kind === 'running' && runOrigin?.kind === 'owner'
                ? t('tree.startedByYou')
                : '';
            const sanitizeWaitingLane = (l: any) => {
              const projName =
                (l.project && (projectNameById.get(l.project) || projectNameById.get(String(l.project).toLowerCase()))) ||
                t('tree.projectFallback');
              const entName = (l.entity || '').trim() || t('tree.laneFallback');
              return {...l, project: projName, entity: entName, entityId: entName};
            };
            const detailActivity = {
              ...state.activity,
              ...(waitingSummaryTitle ? {detail: waitingSummaryTitle} : {}),
              ...(state.activity.waitingFor
                ? {
                    waitingFor: {
                      ...state.activity.waitingFor,
                      lanes: (state.activity.waitingFor.lanes || []).map(sanitizeWaitingLane),
                    },
                  }
                : {}),
              ...(state.activity.delegation?.runOrigin
                ? {
                    delegation: {
                      ...state.activity.delegation,
                      runOrigin: {
                        ...state.activity.delegation.runOrigin,
                        ...(originLabel ? {fromEntity: originLabel} : {}),
                      },
                    },
                  }
                : {}),
            };
            const activeWorkers = state.activeWorkers;
            const activeAudit = state.activeAudit || null;
            const auditStopping = activeAudit?.status === 'stopping';
            const auditHint = activeAudit
              ? t('tree.auditTooltip', {
                  state: auditStopping ? t('tree.auditStopping') : t('tree.auditRunning'),
                  model: activeAudit.modelLabel,
                  round: activeAudit.round,
                  max: activeAudit.maxRounds,
                })
              : '';
            const hasWaitingChip = !isDelegatedRunning && isWaitingChildren && Boolean(waitingOn && waitingOn.total > 0);
            const hasSublineChips = Boolean(activeWorkers || activeAudit || isDelegatedRunning || hasWaitingChip);
            const rowClasses = [
              "entity-row",
              "state-" + state.activity.kind,
              isDelegatedRunning ? "state-running-delegated" : "",
              isWaitingChildren ? "state-waiting-children" : "",
              activeAudit && canHighlightBackground(state.activity) ? "has-active-audit" : "",
              workerAccent(state.activity) && !state.attention ? "has-active-workers" : "",
              hasSublineChips ? "has-subline-chips" : "",
              isPeerHighlighted ? "delegation-peer-highlight" : "",
              results.ready ? "ready-for-owner" : "",
              isSelected ? "selected" : "",
            ].filter(Boolean).join(" ");
            const entityDisplayName = safeEntityName(e, p);
            const rowTitle = [
              `${entityDisplayName} · ${state.activity.label}${state.profile ? " · " + state.profile : ""}${state.pending ? ` · ${t('tree.pendingAssignments', {count: fmt.number(state.pending)})}` : ""}`,
              activeWorkers ? workerHint(activeWorkers, t) : "",
              auditHint,
              originHint,
              waitingSummaryTitle || state.activity.detail,
            ].filter(Boolean).join('\n');
            return (
              <div
                key={e.entity}
                className={rowClasses}
                data-delegation-linked={hasDelegationLink ? "true" : undefined}
                data-workers-active={activeWorkers ? "true" : undefined}
                data-audit-active={activeAudit ? "true" : undefined}
                onMouseEnter={hasDelegationLink ? () => setHoveredChatId(chatId) : undefined}
                onMouseLeave={hasDelegationLink ? () => setHoveredChatId((prev) => (prev === chatId ? null : prev)) : undefined}
              >
                <button
                  className={
                    "entity-link state-" + state.activity.kind + " " +
                    (isSelected ? "selected" : "")
                  }
                  title={rowTitle}
                  onClick={() => onEntity(p.id, e.entity)}
                >
                  {single
                    ? <ProjectGlyph project={p.id} pinned={state.pinned} disclosure="empty" className="project-symbol"/>
                    : <EntityGlyph pinned={state.pinned} model={state.model} engine={state.chat?.engine || state.run?.engine || e.lastEngine || e.defaultEngine} className="project-symbol"/>}
                  <span className="entity-name">
                    {single ? projectLabel : entityDisplayName}
                  </span>
                  {hasSublineChips && (
                    <span className="entity-subline">
                      {activeWorkers && <WorkerChip value={activeWorkers}/>}
                      {activeAudit && (
                        <span
                          className={'lane-audit-chip' + (auditStopping ? ' is-stopping' : '')}
                          title={auditHint}
                          aria-label={auditHint}
                        >
                          <span className="lane-audit-chip-dot" aria-hidden="true" />
                          {auditStopping ? t('tree.auditStoppingShort') : t('tree.auditBadge')}
                        </span>
                      )}
                      {isDelegatedRunning && (
                        <span className="lane-delegation-chip chip-origin" title={originHint} aria-label={originHint}>
                          ↳ {originLabel || t('tree.colleagueFallback')}
                        </span>
                      )}
                      {hasWaitingChip && waitingOn && (
                        <span className="lane-delegation-chip chip-waiting" title={waitingSummaryTitle || state.activity.label} aria-label={t('tree.reportsProgressAria', {completed: fmt.number(waitingOn.completed), total: fmt.number(waitingOn.total)})}>
                          {waitingOn.completed}/{waitingOn.total}
                        </span>
                      )}
                    </span>
                  )}
                </button>
                <div className="entity-row-badges">
                  <UnreadSummary
                    items={results.items}
                    ready={results.ready}
                    label={entityDisplayName}
                    onOpen={onOpenInsight}
                    post={post}
                  />
                </div>
                <ActivityDetailsButton
                  name={entityDisplayName}
                  state={detailActivity}
                  chatId={state.run ? undefined : state.chat?.id}
                  onOpenChat={onChat}
                />
              </div>
            );
          })}
        </div>
      </ProjectGroup>
    );
  };

  const orphanedRenameState =
    renameEditor.state && !folderIdSet.has(renameEditor.state.folderId)
      ? renameEditor.state
      : null;

  const closeOrphanedRename = () => {
    renameEditor.close();
    requestAnimationFrame(() => {
      const nextTarget =
        treeRootRef.current?.querySelector<HTMLElement>(
          'summary.project-folder-summary, button.project-folder-rename-btn, summary, button, a, input',
        ) ||
        document.querySelector<HTMLElement>('button.sidebar-folders-trigger') ||
        document.querySelector<HTMLElement>('.sidebar-search input, .sidebar button');
      nextTarget?.focus({preventScroll: true});
    });
  };

  const renderOrphanedRenameBanner = () => {
    if (!orphanedRenameState) return null;
    const isPending = orphanedRenameState.reconcileStatus === 'pending_verify';
    const isSubmitting = orphanedRenameState.reconcileStatus === 'submitting';
    const message = isPending
      ? orphanedRenameState.notice || t('tree.folderChecking')
      : isSubmitting
        ? t('tree.folderRenaming', {name: orphanedRenameState.baseName})
        : t('tree.folderDeleted');
    return (
      <div
        className="folder-inline-editor folder-deleted-editor"
        data-deleted-folder-editor="true"
        onKeyDown={e => {
          if (isImeComposing(e)) return;
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            closeOrphanedRename();
          }
        }}
      >
        <div
          role="alert"
          className={'folder-editor-notice ' + (isPending || isSubmitting ? 'notice-warning' : 'notice-danger')}
        >
          <span>{message}</span>
          {isPending && (
            <button
              type="button"
              className="folder-inline-btn"
              onClick={() => void renameEditor.verifyNow()}
            >
              {t('tree.checkNow')}
            </button>
          )}
        </div>
        <div className="folder-inline-editor-row">
          <input
            type="text"
            className="folder-inline-input"
            aria-label={t('tree.savedFolderDraftAria', {name: orphanedRenameState.baseName})}
            value={orphanedRenameState.draftName}
            readOnly
            onFocus={e => e.currentTarget.select()}
          />
          <button
            type="button"
            className="folder-inline-btn"
            aria-label={t('tree.dismissDeletedFolderAria')}
            onClick={closeOrphanedRename}
          >
            {t('common.close')}
          </button>
        </div>
      </div>
    );
  };

  if (orderedFolders.length === 0) {
    return (
      <div className="project-tree" ref={treeRootRef}>
        {renderOrphanedRenameBanner()}
        {sortedProjects.map((p: any) => renderProjectNode(p, false))}
      </div>
    );
  }

  const unassignedProjects = sortedProjects.filter(
    (p: any) => !p.folderId || !folderIdSet.has(String(p.folderId).toLowerCase()),
  );
  const renderedUnassigned = unassignedProjects
    .map((p: any) => renderProjectNode(p, false))
    .filter(Boolean);

  const renderedFolders = orderedFolders
    .map(folder => {
      const canonicalId = folder.id.toLowerCase();
      const memberProjects = sortedProjects.filter(
        (p: any) => p.folderId && String(p.folderId).toLowerCase() === canonicalId,
      );
      const folderNameMatch = !!q && folder.name.toLowerCase().includes(q);
      const renderedMembers = memberProjects
        .map((p: any) => renderProjectNode(p, folderNameMatch))
        .filter(Boolean);

      if (q || filter !== 'all') {
        const allowEmptyMatch = folderNameMatch && filter === 'all' && memberProjects.length === 0;
        if (!renderedMembers.length && !allowEmptyMatch) return null;
      }

      const folderExpanded = folderDisclosure.isOpen(canonicalId);
      const folderEntities = memberProjects.flatMap((p: any) => p.entities || []);
      const folderStates = folderEntities.map((e: any) => entityStates.get(e)!).filter(Boolean);
      const folderWorking = folderStates.filter((s: any) => s.working).length;
      const folderActivity = projectActivity(folderStates);
      const folderOwnerWaits = folderStates.filter(
        (s: any) => s.activity.ownerRequired || s.activity.waitKind === 'owner',
      ).length;
      const folderAttention = folderStates.some((s: any) => s.attention);

      const collapsedResults = !folderExpanded
        ? folderEntities.map((e: any) => unreadByLane.get(e)!).filter(Boolean)
        : [];
      const ownerCount = collapsedResults.reduce((n: number, lane: any) => n + lane.ownerCount, 0);
      const colleagueCount = collapsedResults.reduce((n: number, lane: any) => n + lane.colleagueCount, 0);
      const hasReady = collapsedResults.some((lane: any) => lane.ready);

      const isEditing = renameEditor.state?.folderId === canonicalId;
      const rs = isEditing ? renameEditor.state! : null;
      const folderIconState: FolderDisclosureState =
        renderedMembers.length === 0 ? "empty" : folderExpanded ? "expanded" : "collapsed";

      return (
        <details
          key={folder.id}
          data-folder-id={folder.id}
          className={
            "project-folder-group" +
            (folderOwnerWaits || folderAttention ? " folder-attention" : folderWorking && canHighlightBackground(folderActivity) ? " folder-working" : "")
          }
          open={folderExpanded}
        >
          <summary
            className="project-folder-summary"
            aria-label={t('tree.folderAria', {name: folder.name})}
            title={t('tree.folderToggleTitle')}
            onClick={event => {
              if ((event.target as Element).closest('button, a, input, form, .folder-inline-editor')) {
                return;
              }
              event.preventDefault();
              folderDisclosure.toggle(canonicalId, !folderExpanded);
            }}
          >
            <span className="project-folder-icon" aria-hidden="true">
              <FolderDisclosureIcon state={folderIconState} />
            </span>

            {rs ? (
              <div
                className="folder-inline-editor"
                onClick={e => e.stopPropagation()}
                onKeyUp={e => {
                  if (e.key === ' ') e.preventDefault();
                }}
              >
                <div className="folder-inline-editor-row">
                  <input
                    type="text"
                    className="folder-inline-input"
                    aria-label={t('tree.newFolderNameAria', {name: rs.baseName})}
                    value={rs.draftName}
                    maxLength={80}
                    autoFocus
                    disabled={rs.reconcileStatus === 'submitting'}
                    readOnly={rs.reconcileStatus === 'deleted'}
                    onChange={e => renameEditor.setDraftName(e.target.value)}
                    onKeyDown={e => {
                      if (isImeComposing(e)) {
                        if (e.key === 'Escape' || e.key === 'Enter') e.stopPropagation();
                        return;
                      }
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        void renameEditor.submit();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        returnFocusFolderRef.current = canonicalId;
                        renameEditor.close();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="primary folder-inline-btn"
                    disabled={
                      rs.reconcileStatus === 'submitting' ||
                      rs.reconcileStatus === 'pending_verify' ||
                      rs.reconcileStatus === 'conflict' ||
                      rs.reconcileStatus === 'deleted' ||
                      !rs.draftName.trim()
                    }
                    onClick={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      void renameEditor.submit();
                    }}
                  >
                    {rs.reconcileStatus === 'submitting' ? '…' : t('tree.okShort')}
                  </button>
                  <button
                    type="button"
                    className="folder-inline-btn"
                    aria-label={t('tree.cancelRenameAria')}
                    onClick={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      returnFocusFolderRef.current = canonicalId;
                      renameEditor.close();
                    }}
                  >
                    ×
                  </button>
                </div>
                {rs.notice && (
                  <div
                    role={rs.reconcileStatus === 'achieved' ? 'status' : 'alert'}
                    className={
                      'folder-editor-notice ' +
                      (rs.reconcileStatus === 'achieved'
                        ? 'notice-success'
                        : rs.reconcileStatus === 'deleted'
                          ? 'notice-danger'
                          : 'notice-warning')
                    }
                  >
                    <span>{rs.notice}</span>
                    {rs.reconcileStatus === 'pending_verify' && (
                      <button
                        type="button"
                        className="folder-inline-btn"
                        onClick={e => {
                          e.preventDefault();
                          e.stopPropagation();
                          void renameEditor.verifyNow();
                        }}
                      >
                        {t('tree.checkNow')}
                      </button>
                    )}
                    {rs.reconcileStatus === 'conflict' && rs.liveName !== null && (
                      <button
                        type="button"
                        className="folder-inline-btn"
                        onClick={e => {
                          e.preventDefault();
                          e.stopPropagation();
                          renameEditor.rebaseToLive();
                        }}
                      >
                        {t('tree.rebindFolder', {name: rs.liveName})}
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <>
                <span className="project-folder-title-wrap">
                  <span className="project-folder-name" title={folder.name}>
                    {folder.name}
                  </span>
                  <span
                    className="project-folder-count"
                    aria-label={t('tree.projectsInFolderAria', {count: fmt.number(renderedMembers.length)})}
                  >
                    {renderedMembers.length}
                  </span>
                  {hasReady && (
                    <span
                      className="project-ready-indicator"
                      role="img"
                      aria-label={t('tree.readyIndicator')}
                      title={t('tree.readyIndicator')}
                    />
                  )}
                  {ownerCount > 0 && (
                    <span
                      className="project-result-count"
                      title={t('tree.ownerRepliesTitle')}
                      aria-label={t('tree.ownerRepliesAria', {count: fmt.number(ownerCount)})}
                    >
                      <ReadMarkIcon kind="unread" />
                      {ownerCount}
                    </span>
                  )}
                  {colleagueCount > 0 && (
                    <span
                      className="project-result-count result-colleague-count"
                      title={t('tree.colleagueUnreadTitle')}
                      aria-label={t('tree.colleagueUnreadAria', {count: fmt.number(colleagueCount)})}
                    >
                      <ReadMarkIcon kind="colleague" />
                      {colleagueCount}
                    </span>
                  )}
                </span>
                <span className="project-folder-actions">
                  {post && (
                    <button
                      type="button"
                      className="project-folder-rename-btn"
                      ref={el => {
                        renameTriggerRefs.current[canonicalId] = el;
                      }}
                      aria-label={t('tree.renameFolderAria', {name: folder.name})}
                      title={t('tree.renameFolderTitle')}
                      onClick={e => {
                        e.preventDefault();
                        e.stopPropagation();
                        renameEditor.open(folder);
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 20h9" />
                        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                      </svg>
                    </button>
                  )}
                </span>
                {folderEntities.length > 0 && (
                  <ActivityDetailsButton
                    name={folder.name}
                    state={folderActivity}
                    chatIds={folderStates
                      .filter((s: any) => !s.run)
                      .map((s: any) => s.chat?.id)
                      .filter(Boolean)}
                    count={folderOwnerWaits ? undefined : folderWorking || undefined}
                    title={[
                      t('tree.summaryProjects', {count: fmt.number(memberProjects.length)}),
                      folderOwnerWaits ? t('tree.summaryOwnerWaits', {count: fmt.number(folderOwnerWaits)}) : '',
                      folderWorking ? t('tree.summaryWorking', {count: fmt.number(folderWorking)}) : !folderOwnerWaits ? folderActivity.label : '',
                      folderAttention ? t('tree.summaryAttention') : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  />
                )}
              </>
            )}
          </summary>
          <div className="project-folder-children">
            {renderedMembers.length > 0 ? (
              renderedMembers
            ) : (
              <p className="project-folder-empty">{t('tree.folderEmpty')}</p>
            )}
          </div>
        </details>
      );
    })
    .filter(Boolean);

  return (
    <div className="project-tree" ref={treeRootRef}>
      {renderOrphanedRenameBanner()}
      {renderedFolders}
      {renderedFolders.length > 0 && renderedUnassigned.length > 0 && (
        <div className="project-folder-unassigned-label">{t('tree.unassignedFolder')}</div>
      )}
      {renderedUnassigned}
    </div>
  );
}
