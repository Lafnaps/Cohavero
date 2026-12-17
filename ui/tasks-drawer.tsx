import React, { useEffect, useId, useState } from "react";
import { TaskCard } from "./task-card";
import { readUserTasks, UserTaskGroups } from "./result-summary";
import { ConversationHistoryView } from "./conversation-history-view";
import { useI18n } from "./i18n/index.ts";
import "./tasks-drawer.css";

export function TasksDrawer({
  scope,
  api,
  post,
  onClose,
  onContext,
  insights = { items: [] },
  initialTab = "task",
  docked = true,
  requestKey = 0,
  taskId = "",
  taskSnapshot = null,
  chatSnapshot = null,
  onSelectTask,
  onShowAllCompleted,
  onTaskRefresh = () => {},
  onTabChange = () => {},
}: any) {
  const { t, fmt } = useI18n();
  const tabsId = useId();
  const normalizeTab = (t: string) => (t === "files" ? "files" : "task");
  const [tab, setTab] = useState(() => normalizeTab(initialTab));
  const [selectedUserTaskId, setSelectedUserTaskId] = useState("");

  useEffect(() => {
    setTab(normalizeTab(initialTab));
  }, [initialTab, requestKey]);

  const ownerSnapshot = taskSnapshot?.chat === scope.chat ? taskSnapshot : null;
  const tasks = ownerSnapshot?.tasks || [];
  const userTasks = ownerSnapshot?.userTasks
    ? readUserTasks(ownerSnapshot.userTasks, tasks, scope.chat)
    : null;
  const userTasksCurrent = !!ownerSnapshot?.ready && !ownerSnapshot?.error && !!userTasks;
  const selectedTask = tasks.find((t: any) => t.id === taskId) || tasks.at(-1) || null;
  const allUserTasks = userTasks?.items || [];
  const selectedUserTask =
    allUserTasks.find((t) => t.id === selectedUserTaskId) ||
    allUserTasks.find((t) => t.id === userTasks?.activeId) ||
    allUserTasks.find((t) => t.workId === selectedTask?.id) ||
    allUserTasks[0] ||
    null;

  const panel = (
    <section
      className={"result-drawer task-workspace-panel" + (docked ? " docked" : "")}
      aria-label={t('tasksDrawer.aria')}
    >
      <div className="result-drawer-heading">
        <strong>{t('tasksDrawer.title')}</strong>
        <button
          type="button"
          className="ghost"
          aria-label={t('tasksDrawer.closeAria')}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="insight-tabs" role="tablist" aria-label={t('tasksDrawer.tabsAria')}>
        {[
          ["task", t('tasksDrawer.tabTasks')],
          ["files", t('tasksDrawer.tabFiles')],
        ].map(([id, label]) => (
          <button
            key={id}
            id={tabsId + "-" + id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-controls={tabsId + "-body"}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => {
              setTab(id);
              onTabChange(id);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        className="result-drawer-body"
        role="tabpanel"
        id={tabsId + "-body"}
        aria-labelledby={tabsId + "-" + tab}
      >
        {tab === "files" && scope.chat && (
          <ConversationHistoryView
            key={scope.chat + ":files"}
            chat={scope.chat}
            view="files"
            task={taskId}
            api={api}
            onContext={onContext}
            insights={insights.items}
            post={post}
          />
        )}
        {tab === "task" && ownerSnapshot && (
          <section className="user-tasks" aria-label={t('tasksDrawer.userTasksAria')}>
            <h3>
              {chatSnapshot?.entity || chatSnapshot?.title
                ? t('tasksDrawer.headingNamed', { name: chatSnapshot.entity || chatSnapshot.title })
                : t('tasksDrawer.headingLane')}
            </h3>
            {!userTasksCurrent && (
              <p className="muted" role="status">
                {!ownerSnapshot.ready
                  ? t('tasksDrawer.loading')
                  : userTasks
                    ? t('tasksDrawer.stale')
                    : t('tasksDrawer.unavailable')}
              </p>
            )}
            {userTasks && (
              <UserTaskGroups
                key={scope.chat}
                tasks={userTasks}
                current={userTasksCurrent}
                selectedId={selectedUserTask?.id}
                onSelect={
                  onSelectTask
                    ? (item: any) => {
                        setSelectedUserTaskId(item.id);
                        onSelectTask(item.workId);
                      }
                    : undefined
                }
              />
            )}
            {ownerSnapshot.hasMoreCompleted && onShowAllCompleted && (
              <button
                type="button"
                className="quiet-action tasks-show-all-completed"
                onClick={() => onShowAllCompleted()}
              >
                {t('tasksDrawer.showAllCompleted', { count: fmt.number(ownerSnapshot.totalCompletedCount) })}
              </button>
            )}
          </section>
        )}
        {tab === "task" && (
          <section className="task-work-details" aria-label={t('tasksDrawer.planAria')}>
            {ownerSnapshot && <h3>{t('tasksDrawer.planHeading')}</h3>}
            <TaskCard
              api={api}
              task={selectedTask}
              chat={scope.chat}
              post={post}
              onRefresh={onTaskRefresh}
              insight={insights.items.find((i: any) => i.topic === "work:" + selectedTask?.id)}
            />
          </section>
        )}
      </div>
    </section>
  );

  return docked ? panel : <div className="modal-backdrop">{panel}</div>;
}
