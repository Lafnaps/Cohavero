import React, { useEffect, useRef, useState } from "react";
import { TaskCard } from "./task-card";
import { readUserTasks, UserTaskGroups } from "./result-summary";
import { useI18n } from "./i18n/index.ts";
import "./tasks-drawer.css";

export function TasksDrawer(props: any) {
  return <TasksPanel key={props.scope.chat} {...props} />;
}

function TasksPanel({
  scope,
  api,
  post,
  onClose,
  insights = { items: [] },
  docked = true,
  taskId = "",
  activeFilterTaskId = "",
  taskSnapshot = null,
  chatSnapshot = null,
  onJumpToTask,
  onFilterTask,
  onDetailTaskChange,
  onLoadMoreCompleted,
  loadingMoreCompleted = false,
  onTaskRefresh = () => {},
}: any) {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<"list" | "detail">("list");
  const [selectedWorkId, setSelectedWorkId] = useState("");
  const [selectedUserTaskId, setSelectedUserTaskId] = useState("");
  const detailChangeRef = useRef(onDetailTaskChange);
  detailChangeRef.current = onDetailTaskChange;
  const activeDetailWorkId = viewMode === "detail" ? selectedWorkId : "";

  useEffect(() => {
    detailChangeRef.current?.(activeDetailWorkId);
  }, [activeDetailWorkId]);
  useEffect(() => () => { detailChangeRef.current?.(""); }, []);

  const ownerSnapshot = taskSnapshot?.chat === scope.chat ? taskSnapshot : null;
  const tasks = ownerSnapshot?.tasks || [];
  const userTasks = ownerSnapshot?.userTasks
    ? readUserTasks(ownerSnapshot.userTasks, tasks, scope.chat)
    : null;
  const userTasksCurrent = !!ownerSnapshot?.ready && !ownerSnapshot.error && ownerSnapshot.userTasksFresh !== false;
  const detail = viewMode === "detail";
  const selectedTask = detail
    ? tasks.find((task: any) => task.id === selectedWorkId) ?? null
    : tasks.find((task: any) => task.id === taskId) ?? tasks.at(-1) ?? null;
  const selectedRow = userTasks?.items.find(item => item.id === selectedUserTaskId)
    ?? userTasks?.items.find(item => item.id === userTasks.activeId)
    ?? userTasks?.items.find(item => item.workId === selectedTask?.id)
    ?? userTasks?.items[0];

  const panel = (
    <section
      className={"result-drawer task-workspace-panel" + (docked ? " docked" : "")}
      aria-label={t('tasksDrawer.title')}
    >
      <div className="result-drawer-heading">
        <strong>{t('tasksDrawer.title')}</strong>
        <button type="button" className="ghost" aria-label={t('tasksDrawer.closeAria')} onClick={onClose}>
          ×
        </button>
      </div>
      <div className="result-drawer-body" key={viewMode}>
        {detail ? (
          <div className="tasks-detail-nav">
            <button type="button" className="tasks-back-btn" onClick={() => setViewMode("list")}>
              <span className="rtl-flip" aria-hidden="true">&larr;</span> {t('tasksDrawer.backToList')}
            </button>
          </div>
        ) : ownerSnapshot && (
          <section className="user-tasks" aria-label={t('tasksDrawer.userTasksAria')}>
            <h3>
              {chatSnapshot?.entity || chatSnapshot?.title
                ? t('tasksDrawer.headingNamed', { name: chatSnapshot.entity || chatSnapshot.title })
                : t('tasksDrawer.headingLane')}
            </h3>
            {(!userTasksCurrent || !userTasks) && (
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
                tasks={userTasks}
                current={userTasksCurrent}
                selectedId={selectedRow?.id}
                totalCompletedCount={ownerSnapshot.totalCompletedItemCount ?? ownerSnapshot.totalCompletedCount}
                hasMoreCompleted={ownerSnapshot.hasMoreCompleted}
                loadingMoreCompleted={loadingMoreCompleted}
                onLoadMoreCompleted={onLoadMoreCompleted}
                onSelect={item => {
                  // The legacy onSelectTask changes the conversation filter.
                  setSelectedUserTaskId(item.id);
                  setSelectedWorkId(item.workId);
                  setViewMode("detail");
                }}
              />
            )}
          </section>
        )}
        {(detail || !userTasks) && (
          <TaskCard
            api={api}
            task={selectedTask}
            chat={scope.chat}
            post={post}
            onRefresh={onTaskRefresh}
            onJumpToTask={onJumpToTask}
            onFilterTask={onFilterTask}
            isFiltered={Boolean(activeFilterTaskId && selectedTask && activeFilterTaskId === selectedTask.id)}
            insight={insights.items.find((i: any) => i.topic === "work:" + selectedTask?.id)}
          />
        )}
      </div>
    </section>
  );
  return docked ? panel : <div className="modal-backdrop">{panel}</div>;
}
