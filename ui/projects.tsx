import {workerAccent, workerLabel} from './worker-activity';
import {engineLabel} from './gemini-state';
import { ChatMode } from "./result-summary";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MessageContent, entityView } from "./workbench";
import { sameLaneUI } from "./lane-presentation";
import {ChatHistory} from './chat-history';
import {LanguageSwitcher, isImeComposing, useI18n} from './i18n/index.ts';
import { EntityDispatcher } from "./dispatcher";
import { HistoryArchives } from './history-archives';
import {ActivityIndicator} from './activity-indicator';
import {HarnessProjectButton} from './harness-project-button';
import {lazyPanel} from './lazy-panel';
const HarnessScopeDialog=lazyPanel(()=>import('./harness-v2').then(m=>({default:m.HarnessScopeDialog})));
import {CurrentSessionDetails,currentSessionActivity,checkedCurrentSession} from './current-session';
import {SearchMessageSource} from './search-source';
import {SourceComposer} from './source-composer';
import {describeEntitySessionActions, describeEntitySessionSource} from './project-session-copy';
const EMPTY_CHATS: any[] = [];
const EMPTY_TERMINALS: any[] = [];
const EMPTY_WORK_SUMMARY: Record<string, any> = {};
const EMPTY_INSIGHTS_OBJ = { items: [] as any[] };
export {ProjectTree} from "./project-tree";
export function ProjectOverview({
  insights = EMPTY_INSIGHTS_OBJ,
  openInsight,
  renderQuestion,
  chatMode = "normal",
  setChatMode,
  onResults,
  focusEntry,
  clearFocusEntry,
  project,
  folders = [],
  onFoldersChanged,
  onProjectChanged,
  entity,
  api,
  post,
  onOpen,
  onEntity,
  onCreated,
  onChat,
  newId,
  chats = EMPTY_CHATS,
  terminals = EMPTY_TERMINALS,
  navigation,
  uiUpdateAction,
  recent,
  widthControl,
  wide = false,
  onWideChange,
  onProjectOverview,
  workSummary = EMPTY_WORK_SUMMARY,
}: any) {
  const { t, fmt } = useI18n();
  const [creating, setCreating] = useState(false),
    [renaming, setRenaming] = useState(false),
    [renameTitle, setRenameTitle] = useState(""),
    [renameCharterTitle, setRenameCharterTitle] = useState(""),
    [renameError, setRenameError] = useState(""),
    [renameBusy, setRenameBusy] = useState(false),
    [laneHarnessOpen, setLaneHarnessOpen] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [name, setName] = useState(""),
    [title, setTitle] = useState(""),
    [purpose, setPurpose] = useState("");
  const [engine, setEngine] = useState("auto"),
    [newEngine, setNewEngine] = useState("codex"),
    [snapshot, setSnapshot] = useState<any>(null);
  const intent = useRef<any>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const toolbar = useRef<HTMLDivElement>(null);
  const infoButton = useRef<HTMLButtonElement>(null);
  const pollHistory = useRef<() => void>(() => {});
  const history = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const scrollInputAt = useRef(0);
  const previousHistory = useRef({ identity: "", last: "" });
  const anchor = useRef<{ id: string; offset: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [hasNew, setHasNew] = useState(false);
  const [archiveMessageCount, setArchiveMessageCount] = useState(0);
  useEffect(() => {
    setArchiveMessageCount(0);
  }, [project.id, entity?.entity, snapshot?.sessionId]);
  const latest = () => {
    follow.current = true;
    setAtBottom(true);
    setHasNew(false);
    history.current?.scrollTo({
      top: history.current.scrollHeight,
      behavior: "instant",
    });
  };
  const rememberScroll = () => {
    const box = history.current;
    if (!box) return;
    const bottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 2;
    if (bottom || Date.now() - scrollInputAt.current < 1500)
      follow.current = bottom;
    setAtBottom(follow.current);
    if (follow.current) setHasNew(false);
    const top = box.getBoundingClientRect().top;
    const item = [
      ...box.querySelectorAll<HTMLElement>("[data-message-id]"),
    ].find((el) => el.getBoundingClientRect().bottom > top);
    anchor.current = item
      ? {
          id: item.dataset.messageId!,
          offset: item.getBoundingClientRect().top - top,
        }
      : null;
  };
  const historyIdentity = [project.id, entity?.entity, snapshot?.engine, snapshot?.profile, snapshot?.sessionId].join('/');
  const sessionObservation=checkedCurrentSession(snapshot?.currentSession);
  const historicalSource=!!sessionObservation && !!snapshot?.sessionId &&
    (snapshot.engine!==sessionObservation.identity.engine || snapshot.profile!==sessionObservation.identity.profile || snapshot.sessionId!==sessionObservation.identity.nativeSessionId);
  const selectedSourceUnregistered =
    !historicalSource && sessionObservation?.history?.reason === "source_not_registered";
  const lastHistoryMessage = snapshot?.messages?.at(-1);
  const historyLast = lastHistoryMessage ? lastHistoryMessage.id + ':' + lastHistoryMessage.text : '';
  const historyRevision = snapshot?.revision || historyLast;
  useLayoutEffect(() => {
    const box = history.current;
    if (!box || !snapshot) return;
    const identity = historyIdentity;
    const last = historyLast;
    if (identity !== previousHistory.current.identity) latest();
    else if (follow.current) latest();
    else {
      if (last !== previousHistory.current.last) setHasNew(true);
      const item = [
        ...box.querySelectorAll<HTMLElement>("[data-message-id]"),
      ].find((el) => el.dataset.messageId === anchor.current?.id);
      if (item && anchor.current)
        box.scrollTop +=
          item.getBoundingClientRect().top -
          box.getBoundingClientRect().top -
          anchor.current.offset;
    }
    previousHistory.current = { identity, last };
  }, [historyIdentity, historyRevision]);
  useEffect(() => {
    const box = history.current;
    if (!box || !entity) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) latest();
    });
    observer.observe(box);
    if (box.firstElementChild) observer.observe(box.firstElementChild);
    return () => observer.disconnect();
  }, [entity?.entity]);
  useEffect(() => {
    if (!infoOpen) return;
    const outside = (event: PointerEvent) => {
      if (
        !infoButton.current?.contains(event.target as Node) &&
        !document.getElementById("session-info")?.contains(event.target as Node)
      )
        setInfoOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event)) {
        setInfoOpen(false);
        infoButton.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [infoOpen]);
  useEffect(() => {
    setEngine("auto");
  }, [project.id, entity?.entity]);
  useEffect(() => {
    setSnapshot(null);
    setError("");
    if (!entity) return;
    let disposed = false,
      pending = false;
    let revision = "";
    const controller = new AbortController();
    const poll = async () => {
      if (pending || document.visibilityState !== "visible") return;
      pending = true;
      try {
        const data = await api(
          "/entities/session?" +
            new URLSearchParams({
              project: project.id,
              entity: entity.entity,
              engine,
              ...(revision ? { historyRevision: revision } : {}),
            }),
          {
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(10000),
            ]),
          },
        );
        if (!disposed) {
          revision = data.error ? "" : data.revision || "";
          setSnapshot((old: any) =>
            data.unchanged && old?.revision === data.revision
              ? { ...data, messages: old.messages }
              : data,
          );
          setError("");
        }
      } catch (e: any) {
        if (!disposed) setError(e.message);
      } finally {
        pending = false;
      }
    };
    void poll();
    pollHistory.current = () => void poll();
    const timer = setInterval(() => void poll(), 5000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      disposed = true;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [project.id, entity?.entity, engine]);
  async function openRename() {
    if (!entity?.id) return;
    setInfoOpen(false);
    setRenaming(true);
    setRenameTitle(entity.title || entity.entity);
    setRenameCharterTitle(entity.title || entity.entity);
    setRenameError("");
    try {
      const info = await api(`/entities/${encodeURIComponent(entity.id)}/rename-info`);
      if (info.title) setRenameTitle(info.title);
      if (info.charterTitle) setRenameCharterTitle(info.charterTitle);
    } catch (e: any) {
      setRenameError(e.message || t('projects.renameReadFailed'));
    }
  }
  async function submitRename(reset = false) {
    if (!entity?.id) return;
    setRenameBusy(true);
    setRenameError("");
    try {
      await post(`/entities/${encodeURIComponent(entity.id)}/display-name`, reset ? { reset: true } : { displayName: renameTitle.trim() });
      setRenaming(false);
      onProjectChanged?.();
    } catch (e: any) {
      setRenameError(e.message || t('projects.renameFailed'));
    } finally {
      setRenameBusy(false);
    }
  }
  async function create() {
    setBusy(true);
    setError("");
    try {
      const data = {
        project: project.id,
        entity: name,
        title: title || name,
        purpose,
        engine: newEngine,
      };
      if (
        !intent.current ||
        JSON.stringify(intent.current.data) !== JSON.stringify(data)
      )
        intent.current = { id: newId(), data };
      const result = await post("/entities", {
        id: intent.current.id,
        ...data,
      });
      setCreating(false);
      onCreated(result.entity, result.warning);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if(project.status==='history' && !project.entry && !project.entities.length && !entity)return <div className="virtual-conversations">
    <h2>{project.name || t('projects.savedConversations')}</h2><p>{t('projects.savedConversationsDesc')}</p>
    {chats.filter((c:any)=>c.project===project.id).map((c:any)=><button key={c.id} onClick={()=>onChat(c.id)}><strong><bdi>{c.title}</bdi></strong><small><bdi>{c.profile}</bdi></small></button>)}
    <HistoryArchives project={project.id} api={api} expanded={!chats.some((c:any)=>c.project===project.id)}/>
  </div>;
  return (
    <div className={"project-overview" + (entity ? " entity-overview" : "")}>
      {!entity && (
        <div className="overview-heading">
          <div>
            <h2>
              {t('projects.assistantsHeading')} <span className="muted">{fmt.number(project.entities.length)}</span>
            </h2>
            {!!project.description?.trim() && (
              <details className="project-description">
                <summary>{t('projects.aboutProject')}</summary>
                <p>{project.description}</p>
              </details>
            )}
          </div>
          <div className="overview-heading-actions">
            {project.status !== 'history' && Array.isArray(folders) && folders.length > 0 && (
              <label className="project-folder-select-label">
                <span>{t('projects.folderLabel')}</span>
                <select
                  className="project-folder-select"
                  aria-label={t('projects.projectFolderAria')}
                  value={project.folderId ? String(project.folderId).toLowerCase() : ""}
                  disabled={busy}
                  onChange={async (e) => {
                    const nextFolderId = e.target.value || null;
                    const currentFolderId = project.folderId ? String(project.folderId).toLowerCase() : null;
                    if (nextFolderId === currentFolderId) return;
                    setBusy(true);
                    setError("");
                    try {
                      await post("/project-folders/assign", {
                        folderId: nextFolderId,
                        projectId: project.id,
                        expectedCurrentFolderId: currentFolderId,
                      });
                      onFoldersChanged?.();
                      onProjectChanged?.();
                    } catch (err: any) {
                      setError(err?.message || t('projects.folderAssignFailed'));
                      if (err?.status === 409) {
                        onFoldersChanged?.();
                        onProjectChanged?.();
                      }
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <option value="">{t('projects.noFolderOption')}</option>
                  {folders.map((f: any) => (
                    <option key={f.id} value={String(f.id).toLowerCase()}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              onClick={() => setCreating(true)}
              disabled={!project.registered || !project.available}
            >
              {t('projects.addEntityBtn')}
            </button>
          </div>
        </div>
      )}
      {!entity && !!project.warnings?.length && <details className="project-warning-history"><summary>{t('projects.warningsSummary', { count: fmt.number(project.warnings.length) })}</summary>{project.warnings?.map((w: string) => (
          <p className="alert" key={w}>
            {w}
          </p>
        ))}</details>}
      {!entity && error && (
        <p role="alert" className="alert">
          {error}
        </p>
      )}
      {!entity ? (
        <>
          <div className="entity-grid">
            {project.entities.map((e: any) => {
              const state = entityView(e, chats, terminals, workSummary);
              return (
                <button
                  key={e.entity}
                  className="entity-panel"
                  onClick={() => onEntity(project.id, e.entity)}
                >
                  <strong>◇ {e.title}</strong>
                  <span
                    className="entity-role"
                    title={state.task || e.description}
                  >
                    {state.task || e.description || e.entity}
                  </span>
                  <span className={"entity-state " + state.status}>
                    <ActivityIndicator state={state.activity} chatId={state.run?undefined:state.chat?.id}/>
                    {(() => {
                      const lv = state.currentSession?.laneView;
                      const isPaused = Boolean(lv?.paused);
                      const canShowAuditLabel =
                        Boolean(state.activeAudit) &&
                        !state.attention &&
                        !state.activity.ownerRequired &&
                        !isPaused &&
                        (state.activity.kind === "idle" ||
                          state.activity.kind === "completed" ||
                          (state.activity.kind === "waiting" &&
                            (state.activity.waitKind === "children" ||
                              (lv !== undefined &&
                                lv.runState === "waiting_children" &&
                                !lv.taskWait &&
                                state.chat?.status === "waiting_children"))));
                      if (state.activeWorkers && !state.attention && !isPaused && workerAccent(state.activity)) {
                        return workerLabel(state.activeWorkers, t);
                      }
                      return canShowAuditLabel
                        ? (state.activeAudit!.status === "stopping"
                          ? t('sessions.auditStopping')
                          : t('sessions.auditModel', { model: state.activeAudit!.modelLabel }))
                        : state.activity.label;
                    })()}
                    {state.pending ? ` · ${state.pending}` : ""}
                  </span>
                  <small>
                    {[state.model, state.profile].filter(Boolean).join(" · ") ||
                      t('projects.noModelSelected')}
                    {state.updatedAt && (
                      <time
                        className="last-activity"
                        dateTime={state.updatedAt}
                        dir="ltr"
                        title={t('projects.lastChatChangeTitle')}
                      >
                        {fmt.dateTime(state.updatedAt, 'monthDayTime', '')}
                      </time>
                    )}
                  </small>
                </button>
              );
            })}
          </div>
        </>
      ) : (() => {
        const laneChats = chats.filter((c: any) => sameLaneUI(c, entity));
        const boundLiveChat = entityView(entity, chats, EMPTY_TERMINALS, workSummary).chat;
        const liveChat =
          boundLiveChat ||
          laneChats
            .slice()
            .sort((a: any, b: any) =>
              String(b.updatedAt || b.createdAt || "").localeCompare(
                String(a.updatedAt || a.createdAt || ""),
              ),
            )[0];
        const hasArchiveMessages =
          !!snapshot?.sessionId &&
          !snapshot?.error &&
          !error &&
          !selectedSourceUnregistered &&
          archiveMessageCount > 0;
        const statusLabel =
          snapshot?.currentSession !== undefined
            ? currentSessionActivity(snapshot.currentSession).label
            : snapshot
              ? snapshot.activeRun
                ? `Terminal · ${snapshot.profile || snapshot.engine}`
                : t('projects.notRunning')
              : t('projects.checking');
        const entityMeta =
          [
            snapshot?.profile || liveChat?.profile,
            snapshot?.model || liveChat?.model,
          ]
            .filter(Boolean)
            .join(" · ") || t('projects.webChatNotOpened');
        const jumpToLastRequest = () => {
          const nodes = [
            ...(history.current?.querySelectorAll<HTMLElement>("[data-message-id]") || []),
          ];
          const last = nodes.findLast((n) => n.classList.contains("user"));
          follow.current = false;
          last?.scrollIntoView({ block: "start" });
        };
        const closeMenu = (el: HTMLElement | null) => {
          el?.closest("details")?.removeAttribute("open");
        };
        return (
        <>
          <div className="session-toolbar" ref={toolbar}>
            {navigation}
            <div className="session-heading">
              <h2 aria-label={entity.title}>
                <span className="breadcrumb"><bdi>{project.name || t('projects.projectFallback')}</bdi> / </span>
                <bdi>{entity.title}</bdi>
              </h2>
              <button
                type="button"
                className="session-status-button"
                ref={infoButton}
                aria-expanded={infoOpen}
                aria-controls="session-info"
                title={t('projects.aboutLaneTitle')}
                onClick={() => setInfoOpen(!infoOpen)}
              >
                <span className="session-status-label">{statusLabel}</span>
                <svg
                  className="session-status-chevron"
                  aria-hidden="true"
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            </div>
            <div className="session-tools">
              {uiUpdateAction}
              {liveChat ? (
                <button
                  type="button"
                  className="entity-open-chat primary"
                  onClick={() => onChat(liveChat.id)}
                >
                  <svg
                    aria-hidden="true"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                  <span>{t('projects.webChatBtn')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="entity-open-chat primary"
                  disabled={
                    entity.available === false ||
                    !snapshot ||
                    !!snapshot.discoveryError ||
                    !!error
                  }
                  onClick={() => onOpen(entity, snapshot.engine, snapshot)}
                >
                  <svg
                    aria-hidden="true"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                  <span>{t('projects.openChatBtn')}</span>
                </button>
              )}
              <details
                key={"entity-menu:" + project.id + "/" + entity.entity}
                className="chat-actions-menu"
              >
                <summary aria-label={t('projects.laneActionsAria')} title={t('projects.laneActionsAria')}>
                  <svg
                    aria-hidden="true"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <circle cx="5" cy="12" r="1" />
                    <circle cx="12" cy="12" r="1" />
                    <circle cx="19" cy="12" r="1" />
                  </svg>
                </summary>
                <div className="chat-menu-content">
                  <div className="chat-menu-top">
                    <HarnessProjectButton
                      project={project}
                      api={api}
                      onSaved={onProjectChanged}
                      selection={{ entityId: entity.id }}
                    />
                    <div className="chat-menu-heading">
                      <strong><bdi>{entity.title}</bdi></strong>
                      <small>{entityMeta}</small>
                    </div>
                  </div>
                  <section className="chat-menu-section" aria-label={t('projects.sectionLane')}>
                    <h3>{t('projects.sectionLane')}</h3>
                    {onProjectOverview && (
                      <button
                        type="button"
                        onClick={(e) => {
                          closeMenu(e.currentTarget);
                          onProjectOverview();
                        }}
                      >
                        <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
                        <span>{t('projects.projectOverview')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        closeMenu(e.currentTarget);
                        setInfoOpen(true);
                      }}
                    >
                      <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>
                      <span>{t('projects.aboutLaneMenu')}</span>
                    </button>
                    {entity.id && (
                      <button
                        type="button"
                        disabled={!project.registered || !project.available}
                        onClick={(e) => {
                          closeMenu(e.currentTarget);
                          setInfoOpen(false);
                          setLaneHarnessOpen(true);
                        }}
                      >
                        <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/><path d="M8 7h8M8 11h6"/></svg>
                        <span>{t('projects.laneRulesMenu')}</span>
                      </button>
                    )}
                    {entity.id && (
                      <button
                        type="button"
                        disabled={!project.registered || !project.available}
                        onClick={(e) => {
                          closeMenu(e.currentTarget);
                          void openRename();
                        }}
                      >
                        <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                        <span>{t('projects.renameLaneMenu')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!project.registered || !project.available}
                      onClick={(e) => {
                        closeMenu(e.currentTarget);
                        setInfoOpen(false);
                        setCreating(true);
                      }}
                    >
                      <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12h14"/></svg>
                      <span>{t('projects.addEntityBtn')}</span>
                    </button>
                  </section>
                  {hasArchiveMessages && (
                    <section className="chat-menu-section" aria-label={t('projects.sectionConversation')}>
                      <h3>{t('projects.sectionConversation')}</h3>
                      <div className="chat-menu-pair">
                        <button
                          type="button"
                          onClick={(e) => {
                            closeMenu(e.currentTarget);
                            jumpToLastRequest();
                          }}
                        >
                          {t('projects.toRequest')}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            closeMenu(e.currentTarget);
                            latest();
                          }}
                        >
                          {t('projects.toAnswer')}
                        </button>
                      </div>
                    </section>
                  )}
                  <section className="chat-menu-section" aria-label={t('projects.sectionView')}>
                    <h3>{t('projects.sectionView')}</h3>
                    {hasArchiveMessages && (
                      <ChatMode mode={chatMode} onChange={setChatMode} />
                    )}
                    <LanguageSwitcher className="chat-menu-language" />
                    {typeof onWideChange === "function" && (
                      <label className="check switch-row">
                        <span>{t('projects.fullWidth')}</span>
                        <input
                          type="checkbox"
                          role="switch"
                          checked={!!wide}
                          onChange={(e) => onWideChange(e.target.checked)}
                        />
                      </label>
                    )}
                  </section>
                  <section className="chat-menu-section" aria-label={t('projects.sectionService')}>
                    <h3>{t('projects.sectionService')}</h3>
                    <EntityDispatcher
                      project={project.id}
                      entity={entity.entity}
                      projects={[project]}
                      entities={project.entities || []}
                      api={api}
                      post={post}
                      onChat={onChat}
                    />
                  </section>
                </div>
              </details>
            </div>
            {infoOpen && (
              <section
                id="session-info"
                className="session-details"
                role="region"
                aria-label={t('projects.sessionInfoRegionAria')}
              >
                <div className="inspector-heading">
                  <strong>{t('projects.aboutLaneHeading')}</strong>
                  <button
                    type="button"
                    aria-label={t('projects.closeInfoAria')}
                    onClick={() => {
                      setInfoOpen(false);
                      infoButton.current?.focus();
                    }}
                  >
                    ×
                  </button>
                </div>
                {!!(entity.description || project.description)?.trim() && (
                  <p className="session-info-desc">
                    {entity.description || project.description}
                  </p>
                )}
                {snapshot && <CurrentSessionDetails value={snapshot.currentSession} />}
                {!!laneChats.length && (
                  <div className="session-info-section">
                    <label className="history-picker">
                      <span>{t('projects.laneWebChats')}</span>
                      <select
                        value=""
                        onChange={(e) => {
                          if (e.target.value) {
                            setInfoOpen(false);
                            onChat(e.target.value);
                          }
                        }}
                      >
                        <option value="">{t('projects.openWebChatOption')}</option>
                        {laneChats.map((c: any) => (
                          <option key={c.id} value={c.id}>
                            {c.title} · {c.profile} · {c.model}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
                <div className="session-info-section">
                  <label className="history-picker">
                    <span>{t('projects.historySourceLabel')}</span>
                    <select
                      aria-label={t('projects.engineHistoryAria')}
                      value={engine}
                      onChange={(e) => setEngine(e.target.value)}
                    >
                      <option value="auto">{t('projects.currentSessionOption')}</option>
                      <option value="codex">Codex</option>
                      <option value="claude">Claude Code</option>
                      <option value="gemini">Gemini</option>
                    </select>
                  </label>
                  <p className="muted" data-testid="session-source">
                    {describeEntitySessionSource(snapshot, engineLabel, t)}
                  </p>
                  <p className="muted">
                    {snapshot?.sessionId
                      ? `${snapshot.profile} · ${snapshot.model || t('projects.profileModelFallback')} · ${snapshot.sessionId}`
                      : t('projects.sessionNotBound')}
                  </p>
                  <p className="muted" data-testid="session-actions-note">
                    {describeEntitySessionActions(
                      snapshot,
                      entity.currentSession ?? liveChat?.currentSession,
                      t,
                    )}
                  </p>
                  <div className="entity-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={
                        !liveChat &&
                        (entity.available === false ||
                          !snapshot ||
                          !!snapshot.discoveryError ||
                          !!error)
                      }
                      onClick={() => {
                        setInfoOpen(false);
                        if (liveChat) onChat(liveChat.id);
                        else onOpen(entity, snapshot.engine, snapshot);
                      }}
                    >
                      {liveChat ? t('projects.goToWebChat') : t('newChat.openWebChat')}
                    </button>
                  </div>
                </div>
                <details className="paths">
                  <summary>{t('projects.vaultPathsSummary')}</summary>
                  <p>{t('projects.pathCharter', { path: entity.charter || '' })}</p>
                  <p>{t('projects.pathMemory', { path: entity.memory || '' })}</p>
                  <p>{t('projects.pathState', { path: entity.restore || '' })}</p>
                  <p>{t('projects.pathWorkdir', { path: entity.cwd || '' })}</p>
                </details>
              </section>
            )}
          </div>
          {recent}
          <div className="entity-history-area">
            <div
              className="entity-history-scroll"
              ref={history}
              tabIndex={0}
              onWheel={() => {
                scrollInputAt.current = Date.now();
              }}
              onPointerDown={() => {
                scrollInputAt.current = Date.now();
              }}
              onTouchStart={() => {
                scrollInputAt.current = Date.now();
              }}
              onKeyDown={(e) => {
                if (
                  [
                    "ArrowUp",
                    "ArrowDown",
                    "PageUp",
                    "PageDown",
                    "Home",
                    "End",
                    " ",
                  ].includes(e.key)
                )
                  scrollInputAt.current = Date.now();
              }}
              onScroll={rememberScroll}
            >
              {project.warnings?.map((w: string) => (
                <p className="alert" key={w}>
                  {w}
                </p>
              ))}
              {error && (
                <p role="alert" className="alert">
                  {error}
                </p>
              )}
              <div className="native-history">
                {historicalSource && <p className="current-session-historical">{t('projects.otherSourceNotice', { engine: snapshot.engine, profile: snapshot.profile })}</p>}
                <HistoryArchives key={project.id} project={project.id} api={api} expanded={!!snapshot && !snapshot.activeRun && !snapshot.error && !snapshot.discoveryError && !snapshot.messages?.length}
                  scroller={history} onNavigate={()=>{follow.current=false;setAtBottom(false);setHasNew(false);}}/>
                <h3>{t('projects.terminalArchiveHeading')}</h3>
                {(() => {
                  const loadingSnapshot = !snapshot && !error;
                  const readError = error || snapshot?.error || snapshot?.discoveryError || "";
                  const confirmedNoArchive =
                    !!snapshot &&
                    !readError &&
                    (!snapshot.sessionId || selectedSourceUnregistered);
                  if (loadingSnapshot) {
                    return <p className="muted">{t('projects.readingHistory')}</p>;
                  }
                  if (readError) {
                    return (
                      <>
                        {snapshot?.error && <p role="alert" className="alert">{snapshot.error}</p>}
                        {snapshot?.discoveryError && <p role="alert" className="alert">{snapshot.discoveryError}</p>}
                        {liveChat && (
                          <div className="result-card" style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:"12px",flexWrap:"wrap",marginBottom:"12px"}}>
                            <span>{t('projects.archiveReadFailedHint')}</span>
                            <button type="button" className="primary" onClick={() => onChat(liveChat.id)}>{t('projects.returnToWebChat')}</button>
                          </div>
                        )}
                      </>
                    );
                  }
                  if (confirmedNoArchive && liveChat) {
                    const meta = liveChat.profile ? ` (${liveChat.profile}${liveChat.model ? ` · ${liveChat.model}` : ""})` : "";
                    return (
                      <div
                        className="result-card"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "12px",
                          flexWrap: "wrap",
                          marginBottom: "12px",
                        }}
                      >
                        <span>
                          {t('projects.noTerminalArchiveWithChat', { meta })}
                        </span>
                        <button
                          type="button"
                          className="primary"
                          onClick={() => onChat(liveChat.id)}
                        >
                          {t('projects.returnToWebChat')}
                        </button>
                      </div>
                    );
                  }
                  return null;
                })()}
                {focusEntry?.text && (
                  <article className="result-card history-jump">
                    <button onClick={clearFocusEntry}>
                      {t('messages.closeFoundMessage')}
                    </button>
                    <SearchMessageSource item={focusEntry}/>
                    <MessageContent text={focusEntry.text} peer={false} userText={focusEntry.role==='user'}/>
                  </article>
                )}
                {snapshot?.sessionId && !snapshot?.error && !error && !(boundLiveChat && selectedSourceUnregistered) && <ChatHistory
                  chat={{id:'terminal:'+project.id+'/'+entity.entity,project:project.id,nativeId:snapshot.sessionId,profile:snapshot.profile,engine:snapshot.engine,entity:entity.entity}}
                  projectName={project.name || ''}
                  api={api} scroller={history} terminal mode={chatMode} revision={snapshot.revision || ''}
                  endpoint={'/entities/history?'+new URLSearchParams({project:project.id,entity:entity.entity,engine:snapshot.engine,session:snapshot.sessionId,profile:snapshot.profile})}
                  beforeOlder={()=>{follow.current=false;}}
                  onChanged={()=>{if(follow.current)latest();}}
                  onMessageCount={setArchiveMessageCount}
                />}
                {snapshot && !snapshot.error && !snapshot.discoveryError && !error && !snapshot.sessionId && !liveChat && (
                  <p className="muted">
                    {t('projects.noTerminalArchiveNoChat')}
                  </p>
                )}
              </div>
            </div>
            {!atBottom && (
              <button className="history-latest" onClick={latest}>
                {hasNew ? t('projects.newMessagesDown') : t('projects.latestMessagesDown')}
              </button>
            )}
          </div>
          {!boundLiveChat && (
            <SourceComposer
              key={project.id + "/" + entity.entity}
              project={project.id}
              entity={entity.entity}
              external={sessionObservation?.execution.kind === "external_run"}
              available={
                !!liveChat ||
                (!!snapshot &&
                  entity.available !== false &&
                  !snapshot.discoveryError &&
                  !error)
              }
              onOpen={() => {
                const current =
                  chats.find(
                    (c: any) =>
                      c.id === sessionObservation?.identity.conversationId,
                  ) || liveChat;
                if (current) onChat(current.id);
                else onOpen(entity, snapshot.engine, snapshot);
              }}
            />
          )}
        </>
        );
      })()}
      {renaming && entity && (
        <div className="modal-backdrop">
          <section className="modal" role="dialog" aria-label={t('projects.renameDialogTitle')}>
            <div className="modal-title">
              <h2>{t('projects.renameDialogTitle')}</h2>
              <button onClick={() => setRenaming(false)}>×</button>
            </div>
            <label>
              {t('projects.displayNameLabel')}
              <input
                value={renameTitle}
                maxLength={120}
                onChange={(e) => setRenameTitle(e.target.value)}
                placeholder={renameCharterTitle || entity.entity}
              />
            </label>
            <p className="muted">
              {t('projects.renameSafeHint', { slug: entity.entity })}
            </p>
            {renameError && <p className="alert">{renameError}</p>}
            <div className="entity-actions">
              <button
                className="primary"
                disabled={renameBusy || !renameTitle.trim()}
                onClick={() => void submitRename(false)}
              >
                {renameBusy ? t('projects.saving') : t('common.save')}
              </button>
              {renameCharterTitle && renameTitle.trim() !== renameCharterTitle && (
                <button
                  type="button"
                  disabled={renameBusy}
                  onClick={() => void submitRename(true)}
                >
                  {t('projects.resetToCharter', { name: renameCharterTitle })}
                </button>
              )}
            </div>
          </section>
        </div>
      )}
      {laneHarnessOpen && entity?.id && (
        <HarnessScopeDialog
          key={entity.id}
          scope="lane"
          projectId={project.id}
          entityId={entity.id}
          title={entity.title || entity.entity}
          defaultEngine={entity.defaultEngine}
          api={api}
          onClose={() => setLaneHarnessOpen(false)}
        />
      )}
      {creating && (
        <div className="modal-backdrop">
          <section className="modal" role="dialog" aria-label={t('projects.newEntityDialogAria')}>
            <div className="modal-title">
              <h2>{t('projects.newEntityHeading', { project: project.name || project.id })}</h2>
              <button onClick={() => setCreating(false)}>×</button>
            </div>
            <label>
              {t('projects.runNameLabel')}
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Project-Research"
              />
            </label>
            <label>
              {t('projects.entityTitleLabel')}
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('projects.entityTitlePlaceholder')}
              />
            </label>
            <label>
              {t('projects.purposeLabel')}
              <input
                value={purpose}
                maxLength={2000}
                onChange={(e) => setPurpose(e.target.value)}
                placeholder={t('projects.purposePlaceholder')}
              />
            </label>
            <label>
              {t('projects.firstEngineLabel')}
              <select
                value={newEngine}
                onChange={(e) => setNewEngine(e.target.value)}
              >
                <option value="codex">Codex</option>
                <option value="claude">Claude Code</option>
                    <option value="gemini">Gemini</option>
              </select>
            </label>
            <p className="muted">
              {t('projects.createEntityHint')}
            </p>
            {error && <p className="alert">{error}</p>}
            <button
              className="primary"
              disabled={busy || !name || !purpose}
              onClick={() => void create()}
            >
              {busy ? t('projects.creating') : t('projects.createEntityBtn')}
            </button>
          </section>
        </div>
      )}
    </div>
  );
}

export function ModelConnections({
  connections,
  post,
  onClose,
  onChange,
}: any) {
  const { t } = useI18n();
  const [form, setForm] = useState({
    id: "qwen",
    label: t('projects.qwenLocalLabel'),
    model: "qwen-local",
    baseUrl: "http://127.0.0.1:8081/v1",
    contextWindow: 32768,
  });
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [states, setStates] = useState<any>({});
  async function add() {
    setBusy(true);
    setError("");
    try {
      await post("/models", form);
      onChange();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function check(id: string) {
    setStates((s: any) => ({ ...s, [id]: { checking: true } }));
    try {
      const result = await post("/models/probe", { id });
      setStates((s: any) => ({ ...s, [id]: result }));
    } catch (e: any) {
      setError(e.message);
    }
  }
  const fieldLabels = [
    t('projects.fieldConnId'),
    t('projects.fieldConnLabel'),
    t('projects.fieldBaseUrl'),
    t('projects.fieldModelId'),
    t('projects.fieldContextWindow'),
  ];
  return (
    <div className="modal-backdrop">
      <section className="modal" role="dialog" aria-label={t('projects.modelConnectionsTitle')}>
        <div className="modal-title">
          <h2>{t('projects.modelConnectionsTitle')}</h2>
          <button onClick={onClose}>×</button>
        </div>
        <p>
          {t('projects.modelConnectionsIntro')}
        </p>
        {connections.map((c: any) => (
          <div className="connection-row" key={c.id}>
            <strong><bdi>{c.label}</bdi></strong>
            <small>
              <bdi>{c.baseUrl}</bdi> · <bdi>{c.model}</bdi>
            </small>
            <button onClick={() => void check(c.id)}>
              {t('projects.checkAvailability')}
            </button>
            <small>
              {states[c.id]?.checking
                ? t('projects.checking')
                : states[c.id]?.available
                  ? t('projects.modelLoaded')
                  : states[c.id]?.error || t('projects.availabilityNotChecked')}
            </small>
          </div>
        ))}
        <h3>{t('projects.addModelServerHeading')}</h3>
        <div className="entity-actions">
          <button
            onClick={() =>
              setForm({
                ...form,
                id: "qwen",
                label: t('projects.qwenLocalLabel'),
                model: "qwen-local",
              })
            }
          >
            Qwen
          </button>
          <button
            onClick={() =>
              setForm({
                ...form,
                id: "glm",
                label: t('projects.glmLocalLabel'),
                model: "glm-local",
              })
            }
          >
            GLM
          </button>
        </div>
        {(["id", "label", "baseUrl", "model", "contextWindow"] as const).map(
          (key, i) => (
            <label key={key}>
              {fieldLabels[i]}
              <input
                value={form[key]}
                onChange={(e) =>
                  setForm({
                    ...form,
                    [key]:
                      key === "contextWindow"
                        ? Number(e.target.value)
                        : e.target.value,
                  })
                }
              />
            </label>
          ),
        )}
        <p className="muted">
          {t('projects.localServerHint')}
        </p>
        {error && <p className="alert">{error}</p>}
        <button className="primary" disabled={busy} onClick={() => void add()}>
          {t('projects.addConnectionBtn')}
        </button>
      </section>
    </div>
  );
}
