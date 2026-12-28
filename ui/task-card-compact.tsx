import React, { useEffect, useRef, useState } from "react";
import type { StoredTaskCheckReport } from '../src/checks-v1';
import {LazyDetails} from './lazy-details';
import { ChatMarkdown } from "./chat-markdown";
import { ProgressTime } from "./chat-progress";
import { ResultSeen } from "./result-seen";
import {executionNoticeText} from './activity-state';
import { formatPlanStepTiming, formatTaskTimeWindow } from "./task-time";
import { getActiveI18n, useI18n, type CoreMessageKey, type I18nContextValue } from "./i18n/index.ts";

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

type TaskCardProps = {
  task: any;
  chat?: string;
  api?: unknown;
  post?: (path: string, value: any) => Promise<unknown>;
  onRefresh?: () => void;
  insight?: any;
  onJumpToTask?: (taskId: string, originMessageId?: string) => void;
  onFilterTask?: (taskId: string) => void;
  isFiltered?: boolean;
};

function TaskCheckReport({report: r}: {report: StoredTaskCheckReport}) {
  const {t, fmt} = useI18n();
  const duration = r.durationMs < 1000
    ? t('checksV1.durationMs', {ms: fmt.number(r.durationMs)})
    : r.durationMs < 60_000
      ? t('audit.elapsedSec', {seconds: fmt.number(r.durationMs / 1000)})
      : t('taskTime.minutesOnly', {minutes: fmt.number(r.durationMs / 60_000, 2)});

  return <article className="task-check-report">
    <header className="task-check-header">
      <bdi className="task-check-id" dir="ltr">{r.checkId}</bdi>
      <span className={`task-check-pill status-${r.status}`}>{t(`checksV1.status.${r.status}`)}</span>
      <bdi className="task-check-sha" dir="ltr" title={r.headSha}>{r.headSha.slice(0, 8)}</bdi>
      {!r.revisionVerified && <span className="task-check-pill status-warn">{t('checksV1.revisionMismatch')}</span>}
      {r.verifyOk === false && <span className="task-check-pill status-fail">{t('checksV1.verifyCommandFailed')}</span>}
      <bdi className="task-check-duration" dir="ltr">{duration}</bdi>
    </header>
    {r.summary && <p dir="auto">{r.summary}</p>}
    {r.metrics.length > 0 && (
      <div className="task-check-metrics-scroll">
        <table className="task-check-metrics-table" aria-label={r.checkId}>
          <thead>
            <tr>
              <th scope="col">{t('checksV1.colMetric')}</th>
              <th scope="col">{t('checksV1.colValue')}</th>
              <th scope="col">{t('checksV1.colBaseline')}</th>
              <th scope="col">{t('checksV1.colDelta')}</th>
            </tr>
          </thead>
          <tbody>
            {r.metrics.map((metric, index) => (
              <tr key={index} className={metric.status && `status-${metric.status}`}>
                <th scope="row" aria-label={metric.status && `${metric.name} · ${t(`checksV1.status.${metric.status}`)}`}>
                  <bdi>{metric.name}</bdi>
                </th>
                {(['value', 'baseline', 'delta'] as const).map(field => (
                  <td key={field}>
                    <bdi dir="ltr">{metric[field] == null ? '-' :
                      fmt.number(metric[field], 20) + (metric.unit ? ' ' + metric.unit : '')}</bdi>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
    {r.artifactRefs.length > 0 && (
      <ul className="task-check-artifacts">
        {r.artifactRefs.map((ref, index) => (
          <li key={index}><bdi>{ref.label}</bdi> <bdi dir="ltr"><code dir="ltr">{ref.path}</code></bdi></li>
        ))}
      </ul>
    )}
  </article>;
}

export function TaskCard({
  task,
  chat,
  post,
  onRefresh,
  insight,
  onJumpToTask,
  onFilterTask,
  isFiltered = false,
}: TaskCardProps) {
  const { t, fmt, dir } = useI18n();
  const [editing, setEditing] = useState(false),
    [title, setTitle] = useState(""),
    [goal, setGoal] = useState(""),
    [error, setError] = useState(""),
    [saving, setSaving] = useState(false);
  const identity = JSON.stringify([chat, task?.id]),
    currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  useEffect(() => {
    setEditing(false);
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
  const isTerminal = task.status === "completed" || task.status === "cancelled";
  const time = formatTaskTimeWindow(task.createdAt, isTerminal ? task.completedAt : undefined,
    {fmt, t, dir, terminal: isTerminal});
  const startedOnly = !time && isTerminal
    ? formatTaskTimeWindow(task.createdAt, undefined, {fmt, t, dir, terminal: false})
    : "";
  const updated = !time && task.updatedAt != null ? new Date(task.updatedAt) : null;
  const plan = task.plan || [];
  const checks = task.checks || [];
  const checkReports: StoredTaskCheckReport[] = Array.isArray(task.checkReports) ? task.checkReports : [];
  const meta = task.checkReportsMeta;
  const validMeta = typeof meta?.truncated === 'boolean'
    && [meta.total, meta.passed, meta.shown].every(n => Number.isInteger(n) && n >= 0);
  const reportPassed = validMeta ? meta.passed
    : checkReports.filter(r => r.status === 'pass' && r.revisionVerified && r.verifyOk !== false).length;
  const reportTotal = validMeta ? meta.total : checkReports.length;
  const passed = checks.filter((c: any) => c.status === 'passed').length + reportPassed;
  const total = checks.length + reportTotal;
  const stateLabel = task.status === "waiting_owner" && task.report?.status === "waiting_owner"
    ? task.report.waitFor === "external" ? t('taskState.waiting_external')
      : task.report.waitFor === "owner" ? t('taskCard.state.waiting_owner_owner') : getTaskStateLabel("waiting_owner", t)
    : getTaskStateLabel(task.status, t);
  async function save(value: any) {
    if (saving || !chat || !post || isTerminal) return;
    setSaving(true);
    setError("");
    try {
      await post(`/conversations/${chat}/tasks`, { id: task.id, ...value });
      if (currentIdentity.current !== identity) return;
      setEditing(false);
      onRefresh?.();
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
          {time || (
            <>
              {startedOnly}
              {startedOnly && updated && Number.isFinite(updated.getTime()) ? " · " : null}
              {updated && Number.isFinite(updated.getTime()) && (
                <>
                  {t('taskCard.updatedPrefix')}
                  <ProgressTime value={updated.toISOString()} />
                </>
              )}
            </>
          )}
        </small>
        {chat && !isTerminal && (
          <button
            type="button"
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
      {(task.originPreview || task.originCreatedAt || task.originMessageId || onJumpToTask || onFilterTask) && (
        <section className="task-origin-box">
          {(task.originPreview || task.originCreatedAt) && (
            <h4>
              {t('taskCard.originHeading')}
              {task.originCreatedAt && <ProgressTime value={task.originCreatedAt} />}
            </h4>
          )}
          {task.originPreview && <p className="task-origin-preview" dir="auto">{task.originPreview}</p>}
          {(onJumpToTask || onFilterTask) && (
            <div className="task-chat-actions">
              {onJumpToTask && (
                <button type="button" onClick={() => onJumpToTask(task.id, task.originMessageId)}>
                  {t('taskCard.jumpToChat')}
                </button>
              )}
              {onFilterTask && (
                <button type="button" aria-pressed={!!isFiltered} onClick={() => onFilterTask(isFiltered ? "" : task.id)}>
                  {isFiltered ? t('taskCard.showingTaskOnly') : t('taskCard.filterTaskMessages')}
                </button>
              )}
            </div>
          )}
        </section>
      )}
      {editing && !isTerminal ? (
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
            {plan.map((p: any, i: number) => {
              const timing = formatPlanStepTiming(p, {fmt, t, dir});
              return (
                <li key={i} className={p.status}>
                  <span aria-hidden="true" className={p.status === "in_progress" ? "rtl-flip" : undefined}>
                    {p.status === "completed" ? "✓" : p.status === "in_progress" ? "→" : "○"}
                  </span>
                  <span>
                    {p.step}
                    {timing && <span className="task-plan-time">{timing}</span>}
                  </span>
                </li>
              );
            })}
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
      {total > 0 && (
        <details className="task-checks">
          <summary>{t('taskCard.checksHeading', {passed: fmt.number(passed), total: fmt.number(total)})}</summary>
          {checks.length > 0 && <ul className="task-checks-list">
            {checks.map((check: any, i: number) => (
              <li key={i} className={check.status}>
                <span>{check.status === "passed" ? "✓" : check.status === "failed" ? "✕" : "○"}</span>
                <span>{check.text}</span>
              </li>
            ))}
          </ul>}
          {validMeta && meta.truncated && (
            <p className="task-check-truncated" role="note">
              {t('checksV1.truncatedNotice', {shown: fmt.number(meta.shown), total: fmt.number(meta.total)})}
            </p>
          )}
          {checkReports.length > 0 && (
            <div className="task-check-reports">
              {checkReports.map(r => <TaskCheckReport key={r.id} report={r} />)}
            </div>
          )}
        </details>
      )}
      <ResultSeen item={insight} post={post} />
    </section>
  );
}
