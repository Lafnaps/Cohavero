import React, { useEffect, useRef, useState } from "react";
import {LazyDetails} from './lazy-details';
import { ChatMarkdown } from "./chat-markdown";
import { ProgressTime } from "./chat-progress";
import { ResultSeen } from "./result-seen";
import {executionNoticeText} from './activity-state';
import {
  taskLimits,
  taskLimitLabels,
  type TaskLimits,
} from "../src/task-limits";
import { getActiveI18n, useI18n, type CoreMessageKey, type I18nContextValue } from "./i18n/index.ts";

function snapshotTaskBudget(task: any) {
  return task?.limits && typeof task.limits === 'object' && !Array.isArray(task.limits) &&
    task?.limitUsage && typeof task.limitUsage === 'object' && !Array.isArray(task.limitUsage) ? task : null;
}

const taskStateKeys: Record<string, CoreMessageKey> = {
  running: "taskCard.state.running",
  waiting_children: "taskCard.state.waiting_children",
  waiting_owner: "taskCard.state.waiting_owner",
  completed: "taskCard.state.completed",
  cancelled: "taskCard.state.cancelled",
  uncertain: "taskCard.state.uncertain",
};

export function getTaskStateLabel(status: string, t: I18nContextValue['t'] = getActiveI18n().t): string {
  const key = taskStateKeys[status];
  return key ? t(key) : status;
}

export const taskStates: Record<string, string> = new Proxy({} as Record<string, string>, {
  get(_target, prop) {
    if (typeof prop !== 'string') return undefined;
    const key = taskStateKeys[prop];
    return key ? getActiveI18n().t(key) : undefined;
  },
});

const limitHelpKeys: Record<keyof TaskLimits, CoreMessageKey> = {
  maxDepth: "taskCard.limitHelp.maxDepth",
  maxOpenTasks: "taskCard.limitHelp.maxOpenTasks",
  maxCreatedPerMinute: "taskCard.limitHelp.maxCreatedPerMinute",
  maxNoProgress: "taskCard.limitHelp.maxNoProgress",
  maxFailures: "taskCard.limitHelp.maxFailures",
  maxDispatches: "taskCard.limitHelp.maxDispatches",
  maxStages: "taskCard.limitHelp.maxStages",
};

const limitNameKeys: Record<keyof TaskLimits, CoreMessageKey> = {
  maxDepth: "taskCard.limitName.maxDepth",
  maxOpenTasks: "taskCard.limitName.maxOpenTasks",
  maxCreatedPerMinute: "taskCard.limitName.maxCreatedPerMinute",
  maxNoProgress: "taskCard.limitName.maxNoProgress",
  maxFailures: "taskCard.limitName.maxFailures",
  maxDispatches: "taskCard.limitName.maxDispatches",
  maxStages: "taskCard.limitName.maxStages",
};

export function TaskCard({
  task,
  chat,
  post,
  api,
  onRefresh,
  insight,
  onChecks,
}: any) {
  const { t, fmt } = useI18n();
  const [editing, setEditing] = useState(false),
    [title, setTitle] = useState(""),
    [goal, setGoal] = useState(""),
    [error, setError] = useState(""),
    [saving, setSaving] = useState(false);
  const [budget, setBudget] = useState<any>(null),
    [editingLimits, setEditingLimits] = useState(false),
    [limits, setLimits] = useState(taskLimits());
  const identity = JSON.stringify([chat, task?.id]),
    currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const suppliedBudget = snapshotTaskBudget(task);
  useEffect(() => {
    setBudget(null);
    if (suppliedBudget || !chat || !task?.id || !api) return;
    const controller = new AbortController();
    void api(`/conversations/${chat}/tasks`, { signal: controller.signal })
      .then((d: any) => {
        if (!controller.signal.aborted)
          setBudget(d.tasks?.find((t: any) => t.id === task.id) || null);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [chat, task?.id, task?.updatedAt, api, !!suppliedBudget]);
  useEffect(() => {
    setEditing(false);
    setEditingLimits(false);
    setError("");
    setSaving(false);
  }, [identity]);
  if (!task)
    return (
      <div className="result-empty">
        <strong>{t('taskCard.emptyTitle')}</strong>
        <p>
          {t('taskCard.emptyDesc')}
        </p>
      </div>
    );
  const currentBudget = suppliedBudget || (budget?.id === task.id ? budget : null);
  const activeLimits = taskLimits(currentBudget?.limits || task.limits),
    usage = currentBudget?.limitUsage;
  const plan = task.plan || [],
    checks = task.checks || [],
    passed = checks.filter((c: any) => c.status === "passed").length;
  const stateLabel = task.status === "waiting_owner" && task.report?.status === "waiting_owner"
    ? task.report.waitFor === "external" ? t('taskState.waiting_external')
      : task.report.waitFor === "owner" ? t('taskCard.state.waiting_owner_owner') : getTaskStateLabel("waiting_owner", t)
    : getTaskStateLabel(task.status, t);
  async function save(value: any) {
    if (saving || !chat || ['completed','cancelled'].includes(task.status)) return;
    setSaving(true);
    setError("");
    try {
      await post(`/conversations/${chat}/tasks`, { id: task.id, ...value });
      if (currentIdentity.current !== identity) return;
      setEditing(false);
      setEditingLimits(false);
      onRefresh();
    } catch (e: any) {
      if (currentIdentity.current === identity) setError(e.message);
    } finally {
      if (currentIdentity.current === identity) setSaving(false);
    }
  }
  return (
    <section className="task-card">
      <div className="task-card-heading">
        <strong>{task.title || t('taskCard.fallbackTitle')}</strong>
        <span className={"task-state " + task.status}>
          {stateLabel}
        </span>
      </div>
      <div className="task-meta">
        <small>
          {t('taskCard.updatedPrefix')}
          <ProgressTime value={new Date(task.updatedAt).toISOString()} />
        </small>
        {chat && !['completed','cancelled'].includes(task.status) && (
          <button
            className="quiet-action"
            aria-label={t('taskCard.editAria')}
            aria-expanded={editing}
            onClick={() => {
              setTitle(task.title || "");
              setGoal(task.text || "");
              setEditing((v) => !v);
            }}
          >
            {t('taskCard.editBtn')}
          </button>
        )}
      </div>
      {editing && !['completed','cancelled'].includes(task.status) ? (
        <form
          className="task-edit"
          onSubmit={(e) => {
            e.preventDefault();
            void save({ title, goal });
          }}
        >
          <p className="muted">
            {t('taskCard.editHint')}
          </p>
          <label>
            {t('taskCard.titleLabel')}
            <input
              aria-label={t('taskCard.titleAria')}
              value={title}
              maxLength={160}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label>
            {t('taskCard.goalLabel')}
            <textarea
              aria-label={t('taskCard.goalAria')}
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
            />
          </label>
          <div className="task-form-actions">
            <button
              disabled={saving || !title.trim() || !goal.trim()}
              type="submit"
            >
              {saving ? t('projects.saving') : t('common.save')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => setEditing(false)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </form>
      ) : (
        <div className="task-goal">
          <ChatMarkdown
            text={task.text || t('taskCard.goalEmpty')}
            project={task.project}
          />
        </div>
      )}
      {error && (
        <p className="alert" role="alert">
          {error}
        </p>
      )}
      {task.reason && (
        <section className="task-section task-outcome">
          <h4>{task.status === "completed" ? t('taskCard.outcomeHeading') : t('taskCard.nowHeading')}</h4>
          <ChatMarkdown
            text={task.result || executionNoticeText(task.reason)}
            project={task.project}
          />
        </section>
      )}
      {task.report?.nextStep && task.status !== "completed" && (
        <p className="task-next">
          <strong>{t('taskCard.nextStepPrefix')}</strong>
          {task.report.nextStep}
        </p>
      )}
      <section className="task-section">
        <h4>
          {t('taskCard.planHeading')}{" "}
          <small>
            {fmt.number(plan.filter((p: any) => p.status === "completed").length)} /{" "}
            {fmt.number(plan.length)}
          </small>
        </h4>
        {plan.length ? (
          <ol className="task-plan">
            {plan.map((p: any, i: number) => (
              <li key={i} className={p.status}>
                <span aria-hidden="true">
                  {p.status === "completed"
                    ? "✓"
                    : p.status === "in_progress"
                      ? "→"
                      : "○"}
                </span>
                <span>{p.step}</span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="muted">
            {t('taskCard.planEmpty')}
          </p>
        )}
      </section>
      {!!task.stages?.length && (
        <LazyDetails className="task-stages" summary={<>
            {t('taskCard.stagesHeading')}{" "}
            <span>
              {fmt.number(task.stages.filter((s: any) => s.status === "completed").length)}{" "}
              / {fmt.number(task.stages.length)}
            </span>
          </>}>
          {() => task.stages.map((s: any) => (
            <LazyDetails key={s.id} className={"task-stage " + s.status} summary={<>
                <span aria-hidden="true">
                  {s.status === "completed" ? "✓" : "→"}
                </span>{" "}
                {s.title}
                <small>
                  {s.status === "completed"
                    ? t('taskCard.stageCompleted')
                    : s.status === "closing"
                      ? t('taskCard.stageClosing')
                      : t('taskCard.stageRunning')}
                </small>
              </>}>
              {() => <>
              {s.summary && (
                <ChatMarkdown text={s.summary} project={task.project} />
              )}
              <small>
                {t('taskCard.stageStarted')}
                <ProgressTime value={new Date(s.startedAt).toISOString()} />
                {s.completedAt && (
                  <>
                    {t('taskCard.stageFinished')}
                    <ProgressTime
                      value={new Date(s.completedAt).toISOString()}
                    />
                  </>
                )}
              </small>
              {s.branch && <small>{t('taskCard.stageBranch', { branch: s.branch })}</small>}
              </>}
            </LazyDetails>
          ))}
        </LazyDetails>
      )}
      {!!checks.length && (
        <button className="task-check-link" onClick={onChecks}>
          {t('taskCard.checksPassed', { passed: fmt.number(passed), total: fmt.number(checks.length) })}{" "}
          <span aria-hidden="true">→</span>
        </button>
      )}
      <LazyDetails className="task-limits" summary={<>
          {t('taskCard.automationSummary')}{" "}
          <span className="muted">{t('taskCard.loopGuard')}</span>
        </>}>
        {() => <>
        <p className="muted">
          {t('taskCard.limitsHint')}
        </p>
        {usage && (
          <div className="task-usage">
            <span>
              {t('taskCard.limitName.maxOpenTasks')} <b>{fmt.number(usage.openTasks)}</b>
            </span>
            <span>
              {t('taskCard.limitName.maxFailures')} <b>{fmt.number(usage.failures)}</b>
            </span>
            <span>
              {t('taskCard.limitName.maxNoProgress')} <b>{fmt.number(usage.repeated)}</b>
            </span>
            <span>
              {t('taskCard.limitName.maxCreatedPerMinute')} <b>{fmt.number(usage.createdLastMinute)}</b>
            </span>
            <span>
              {t('taskCard.usageDispatches')} <b>{fmt.number(usage.dispatches)}</b>
            </span>
          </div>
        )}
        <div className="task-limit-grid">
          {Object.keys(taskLimitLabels).map((key) => {
            const k = key as keyof TaskLimits;
            const limitLabel = t(limitNameKeys[k]);
            return (
            <label key={key} className="task-limit-row">
              <span title={t(limitHelpKeys[k])}>
                {limitLabel}
              </span>
              {editingLimits && !['completed','cancelled'].includes(task.status) ? (
                <input
                  type="number"
                  min="0"
                  step="1"
                  required
                  aria-label={limitLabel}
                  value={
                    Number.isNaN(limits[k])
                      ? ""
                      : limits[k]
                  }
                  onChange={(e) =>
                    setLimits({
                      ...limits,
                      [key]:
                        e.target.value === "" ? NaN : Number(e.target.value),
                    })
                  }
                />
              ) : (
                <output>
                  {activeLimits[k] ? fmt.number(activeLimits[k]) : t('taskCard.unlimited')}
                </output>
              )}
            </label>
            );
          })}
        </div>
        <p className="muted">
          {t('taskCard.limitsZeroHint')}
        </p>
        {chat && !['completed','cancelled'].includes(task.status) &&
          (editingLimits ? (
            <div className="task-form-actions">
              <button
                disabled={
                  saving ||
                  Object.values(limits).some(
                    (n) => !Number.isSafeInteger(n) || n < 0,
                  )
                }
                onClick={() => void save({ limits })}
              >
                {saving ? t('projects.saving') : t('taskCard.saveLimits')}
              </button>
              <button disabled={saving} onClick={() => setEditingLimits(false)}>
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <button
              className="quiet-action"
              onClick={() => {
                setLimits(activeLimits);
                setEditingLimits(true);
              }}
            >
              {t('taskCard.editLimits')}
            </button>
          ))}
        <details className="task-limit-help">
          <summary>{t('taskCard.whatLimitsDo')}</summary>
          <dl>
            {(Object.keys(limitHelpKeys) as Array<keyof TaskLimits>).map((key) => (
              <React.Fragment key={key}>
                <dt>{t(limitNameKeys[key])}</dt>
                <dd>{t(limitHelpKeys[key])}</dd>
              </React.Fragment>
            ))}
          </dl>
        </details>
        </>}
      </LazyDetails>
      <ResultSeen item={insight} post={post} />
    </section>
  );
}
