import {canHighlightBackground, workerAccent, workerLabel} from './worker-activity';
import React, { useMemo, useState } from "react";
import { isPersonalConversation } from "./interface-state";
import { laneActivity } from "./activity-state";
import { EntityGlyph, ProjectGlyph } from "./project-appearance";
import { entityView } from "./workbench";
import { chatLabels, getChatStatusLabel, inProgress, needsAttention } from "./session-helpers";
import { useI18n } from "./i18n/index.ts";
export { chatLabels, inProgress, needsAttention };

type OverviewFilter = "all" | "attention" | "working";

type LaneItem = {
  key: string;
  title: string;
  chatId?: string;
  projectId: string;
  entityName?: string;
  profile: string;
  model: string;
  engine: string;
  statusKind: string;
  statusLabel: string;
  attention: boolean;
  working: boolean;
  pinned: boolean;
  error?: string;
};

type ProjectCardGroup = {
  id: string;
  name: string;
  project?: any;
  lanes: LaneItem[];
  workingCount: number;
  attentionCount: number;
  chatCount: number;
};

export function SessionOverview({
  projects = [],
  entities = [],
  chats = [],
  workSummary = {},
  onChat,
  onSplitChat,
  onProject,
  onEntity,
  onNew,
}: any) {
  const { t, fmt, locale } = useI18n();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<OverviewFilter>("all");
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const { groups, personalLanes, totalWorking, totalAttention } = useMemo(() => {
    const projectMap = new Map<string, any>();
    for (const p of projects) projectMap.set(p.id, p);

    const grouped = new Map<string, ProjectCardGroup>();
    const ensureGroup = (id: string) => {
      let g = grouped.get(id);
      if (!g) {
        const proj = projectMap.get(id);
        g = {
          id,
          name: proj?.name || id,
          project: proj,
          lanes: [],
          workingCount: 0,
          attentionCount: 0,
          chatCount: 0,
        };
        grouped.set(id, g);
      }
      return g;
    };

    const usedChatIds = new Set<string>();

    // Build lanes from catalog entities first so every project lane has live status & binding
    for (const ent of entities) {
      const view = entityView(ent, chats, [], workSummary);
      if (view.chat?.id) usedChatIds.add(view.chat.id);
      const group = ensureGroup(ent.project);
      const lane: LaneItem = {
        key: `entity:${ent.project}/${ent.entity}`,
        title: ent.title || ent.entity,
        chatId: view.chat?.id,
        projectId: ent.project,
        entityName: ent.entity,
        profile: view.profile || "",
        model: view.model || "",
        engine: view.chat?.engine || ent.lastEngine || ent.defaultEngine || "codex",
        statusKind: view.activity.kind || view.status || "idle",
        statusLabel: view.attention
          ? t('sessions.needsDecision')
          : view.activeWorkers && workerAccent(view.activity)
            ? workerLabel(view.activeWorkers, t)
          : view.activity.kind === "running"
            ? t('status.running')
            : view.activeAudit && canHighlightBackground(view.activity)
              ? (view.activeAudit.status === "stopping" ? t('sessions.auditStopping') : t('sessions.auditModel', { model: view.activeAudit.modelLabel }))
              : view.activity.label || view.label || t('status.idle'),
        attention: !!view.attention,
        working: !!view.working,
        pinned: !!view.pinned,
        error: view.chat?.error,
      };
      group.lanes.push(lane);
      if (view.chat) group.chatCount++;
      if (lane.working) group.workingCount++;
      if (lane.attention) group.attentionCount++;
    }

    // Add any remaining non-personal project chats not matched to a primary entity binding
    const personal: LaneItem[] = [];
    for (const chat of chats) {
      if (usedChatIds.has(chat.id)) continue;
      const act = laneActivity(chat);
      const attention = needsAttention(chat);
      const working = inProgress(chat);
      const lane: LaneItem = {
        key: `chat:${chat.id}`,
        title: chat.title || chat.entity || chat.id,
        chatId: chat.id,
        projectId: chat.project || "",
        entityName: chat.entity || "",
        profile: chat.profile || "",
        model: chat.model || "",
        engine: chat.engine || "codex",
        statusKind: act.kind || chat.status || "idle",
        statusLabel: attention
          ? t('sessions.needsDecision')
          : act.activeWorkers && workerAccent(act)
            ? workerLabel(act.activeWorkers, t)
          : act.kind === "running"
            ? t('status.running')
            : chat.activeAudit && canHighlightBackground(act)
              ? (chat.activeAudit.status === "stopping" ? t('sessions.auditStopping') : t('sessions.auditModel', { model: chat.activeAudit.modelLabel }))
              : act.label || getChatStatusLabel(chat.status, t) || t('status.idle'),
        attention,
        working,
        pinned: !!chat.pinned,
        error: chat.error,
      };
      if (isPersonalConversation(chat) || !chat.project) {
        personal.push(lane);
      } else {
        const group = ensureGroup(chat.project);
        group.lanes.push(lane);
        group.chatCount++;
        if (working) group.workingCount++;
        if (attention) group.attentionCount++;
      }
    }

    const q = query.trim().toLowerCase();
    const matchLane = (lane: LaneItem, projectName: string) => {
      if (filter === "attention" && !lane.attention) return false;
      if (filter === "working" && !lane.working) return false;
      if (!q) return true;
      return (
        lane.title.toLowerCase().includes(q) ||
        projectName.toLowerCase().includes(q) ||
        lane.profile.toLowerCase().includes(q) ||
        lane.model.toLowerCase().includes(q)
      );
    };

    const priority = (l: LaneItem) => (l.attention ? 3 : l.working ? 2 : l.pinned ? 1 : 0);

    const allGroups = [...grouped.values()];
    const totalW =
      allGroups.reduce((s, g) => s + g.workingCount, 0) +
      personal.filter((l) => l.working).length;
    const totalA =
      allGroups.reduce((s, g) => s + g.attentionCount, 0) +
      personal.filter((l) => l.attention).length;

    const filteredGroups = allGroups
      .map((g) => ({
        ...g,
        lanes: g.lanes
          .filter((l) => matchLane(l, g.name))
          .sort((a, b) => priority(b) - priority(a) || a.title.localeCompare(b.title)),
      }))
      .filter((g) => g.lanes.length > 0 || (!q && filter === "all" && g.chatCount > 0))
      .sort(
        (a, b) =>
          b.attentionCount - a.attentionCount ||
          b.workingCount - a.workingCount ||
          b.chatCount - a.chatCount ||
          a.name.localeCompare(b.name),
      );

    const filteredPersonal = personal
      .filter((l) => matchLane(l, t('sessions.personalTitle')))
      .sort((a, b) => priority(b) - priority(a) || a.title.localeCompare(b.title));

    return {
      groups: filteredGroups,
      personalLanes: filteredPersonal,
      totalWorking: totalW,
      totalAttention: totalA,
    };
  }, [projects, entities, chats, workSummary, query, filter, t, locale]);

  const isExpanded = (g: ProjectCardGroup, index: number) => {
    if (query.trim() || filter !== "all") return true;
    if (Object.hasOwn(collapsedProjects, g.id)) return !collapsedProjects[g.id];
    return g.workingCount > 0 || g.attentionCount > 0 || index < 3;
  };

  const toggleProject = (id: string, currentlyOpen: boolean) => {
    setCollapsedProjects((old) => ({ ...old, [id]: currentlyOpen }));
  };

  const openLane = (lane: LaneItem) => {
    if (lane.chatId) onChat?.(lane.chatId);
    else if (lane.projectId && lane.entityName && onEntity) onEntity(lane.projectId, lane.entityName);
    else if (lane.projectId && onProject) onProject(lane.projectId, lane.entityName || "");
  };

  return (
    <div className="project-overview sessions-overview overview-projects-column">
      <div className="overview-heading">
        <div>
          <h2>{t('sessions.title')}</h2>
          <p className="overview-status-summary">
            <span className={totalWorking > 0 ? "overview-metric working" : "overview-metric"}>
              {t('sessions.workingLanes', { count: totalWorking })}
            </span>
            <span className="overview-summary-sep" aria-hidden="true">·</span>
            <span className={totalAttention > 0 ? "overview-metric attention" : "overview-metric"}>
              {t('sessions.needsAttentionCount', { count: fmt.number(totalAttention) })}
            </span>
          </p>
        </div>
        <button type="button" className="primary overview-new-chat" onClick={onNew}>
          {t('sessions.newChatBtn')}
        </button>
      </div>

      <div className="overview-controls">
        <div className="overview-search-box">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m16 16 5 5" />
          </svg>
          <input
            type="search"
            aria-label={t('sessions.searchAria')}
            placeholder={t('sessions.searchPlaceholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="overview-filter-pills" role="group" aria-label={t('sessions.filterAria')}>
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            {t('sessions.filterAll')}
          </button>
          <button type="button" aria-pressed={filter === "attention"} onClick={() => setFilter("attention")}>
            {t('sessions.filterDecisions')} {totalAttention > 0 && <span>{fmt.number(totalAttention)}</span>}
          </button>
          <button type="button" aria-pressed={filter === "working"} onClick={() => setFilter("working")}>
            {t('sessions.filterWorking')} {totalWorking > 0 && <span>{fmt.number(totalWorking)}</span>}
          </button>
        </div>
      </div>

      <div className="overview-project-list">
        {groups.map((g, index) => {
          const open = isExpanded(g, index);
          return (
            <section
              key={g.id}
              className={
                "overview-project-card" +
                (g.attentionCount > 0 ? " has-attention" : g.workingCount > 0 ? " has-working" : "")
              }
            >
              <div className="overview-project-card-head">
                <button
                  type="button"
                  className="overview-project-toggle"
                  aria-expanded={open}
                  onClick={() => toggleProject(g.id, open)}
                >
                  <span className={"overview-chevron" + (open ? " open" : "")} aria-hidden="true">›</span>
                  <ProjectGlyph project={g.id} />
                  <span className="overview-project-title-wrap">
                    <strong><bdi>{g.name}</bdi></strong>
                    <small>
                      {t('sessions.lanesCount', { count: fmt.number(g.lanes.length) })}
                      {g.workingCount > 0 ? t('sessions.workingSuffix', { count: fmt.number(g.workingCount) }) : ""}
                      {g.attentionCount > 0 ? t('sessions.decisionsSuffix', { count: fmt.number(g.attentionCount) }) : ""}
                    </small>
                  </span>
                </button>
                {onProject && (
                  <button
                    type="button"
                    className="overview-project-open"
                    title={t('sessions.openProjectTitle', { name: g.name })}
                    onClick={() => onProject(g.id)}
                  >
                    {t('sessions.projectBtn')}
                  </button>
                )}
              </div>
              {open && (
                <div className="overview-lane-list">
                  {g.lanes.map((lane) => (
                    <div
                      key={lane.key}
                      className={
                        "overview-lane-row" +
                        (lane.attention ? " state-attention" : lane.working ? " state-working" : "")
                      }
                    >
                      <button
                        type="button"
                        className="overview-lane-main"
                        onClick={() => openLane(lane)}
                      >
                        <EntityGlyph model={lane.model} engine={lane.engine} pinned={lane.pinned} />
                        <span className="overview-lane-text">
                          <span className="overview-lane-title"><bdi>{lane.title}</bdi></span>
                          <small className="overview-lane-sub">
                            {[lane.profile, lane.model || lane.engine].filter(Boolean).join(" · ")}
                          </small>
                          {lane.error && <span className="overview-error">{lane.error}</span>}
                        </span>
                        <span className={"overview-lane-status " + (lane.attention ? "attention" : lane.working && !["checking","failed","paused"].includes(lane.statusKind) ? "working" : lane.statusKind)}>
                          {lane.statusLabel}
                        </span>
                      </button>
                      {lane.chatId && onSplitChat && (
                        <button
                          type="button"
                          className="overview-lane-split"
                          title={t('sessions.openSplitTitle', { title: lane.title })}
                          aria-label={t('sessions.openSplitAria', { title: lane.title })}
                          onClick={() => onSplitChat(lane.chatId)}
                        >
                          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <rect x="3" y="4" width="18" height="16" rx="2" />
                            <path d="M12 4v16" />
                          </svg>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          );
        })}

        {personalLanes.length > 0 && (
          <section className="overview-project-card">
            <div className="overview-project-card-head">
              <div className="overview-project-toggle static">
                <span className="overview-project-title-wrap">
                  <strong>{t('sessions.personalTitle')}</strong>
                  <small>{t('sessions.chatsCount', { count: fmt.number(personalLanes.length) })}</small>
                </span>
              </div>
            </div>
            <div className="overview-lane-list">
              {personalLanes.map((lane) => (
                <div
                  key={lane.key}
                  className={
                    "overview-lane-row" +
                    (lane.attention ? " state-attention" : lane.working ? " state-working" : "")
                  }
                >
                  <button
                    type="button"
                    className="overview-lane-main"
                    onClick={() => openLane(lane)}
                  >
                    <EntityGlyph model={lane.model} engine={lane.engine} pinned={lane.pinned} />
                    <span className="overview-lane-text">
                      <span className="overview-lane-title"><bdi>{lane.title}</bdi></span>
                      <small className="overview-lane-sub">
                        {[lane.profile, lane.model || lane.engine].filter(Boolean).join(" · ")}
                      </small>
                    </span>
                    <span className={"overview-lane-status " + (lane.attention ? "attention" : lane.working && !["checking","failed","paused"].includes(lane.statusKind) ? "working" : lane.statusKind)}>
                      {lane.statusLabel}
                    </span>
                  </button>
                  {lane.chatId && onSplitChat && (
                    <button
                      type="button"
                      className="overview-lane-split"
                      title={t('sessions.openSplitTitle', { title: lane.title })}
                      aria-label={t('sessions.openSplitAria', { title: lane.title })}
                      onClick={() => onSplitChat(lane.chatId)}
                    >
                      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="4" width="18" height="16" rx="2" />
                        <path d="M12 4v16" />
                      </svg>
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {groups.length === 0 && personalLanes.length === 0 && (
          <p className="muted overview-empty">
            {query || filter !== "all"
              ? t('sessions.emptyFiltered')
              : t('sessions.emptyInitial')}
          </p>
        )}
      </div>
    </div>
  );
}
