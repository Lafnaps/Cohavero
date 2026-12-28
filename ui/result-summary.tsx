import React, {useEffect, useEffectEvent, useRef} from "react";
import {ProgressTime} from "./chat-progress";
import {ChatMarkdown} from "./chat-markdown";
import {LazyDetails} from "./lazy-details";
import {formatTaskTimeWindow} from "./task-time";
import {
  getActiveI18n,
  useI18n,
  translateServerKey,
  translateTaskReason,
  translateProgressEventI18n,
  type CoreMessageKey,
  type SupportedLocale,
} from "./i18n/index.ts";

const userTaskStateKeys = {
  pending: "taskState.pending",
  ready: "taskState.ready",
  running: "taskState.running",
  waiting_owner: "taskState.waiting_owner",
  waiting_external: "taskState.waiting_external",
  waiting_children: "taskState.waiting_children",
  blocked: "taskState.blocked",
  completed: "taskState.completed",
  cancelled: "taskState.cancelled",
  deferred: "taskState.deferred",
} as const satisfies Record<string, CoreMessageKey>;

type UserTaskStatus = keyof typeof userTaskStateKeys;
type UserTask = {
  id: string; workId: string; title: string; number?: number;
  status: UserTaskStatus; reason: string; reasonCode?: string; authoredReason?: string;
  stepProgress?: { completed: number; total: number };
  nextStep?: string; updatedAt: number; createdAt?: number; completedAt?: number; originMessageId?: string;
  section?: "unfinished" | "deferred" | "history";
  steps?: Omit<UserTask, "steps">[];
};
type UserTasks = {
  version: 1; revision: string; chatId?: string; activeId?: string; items: UserTask[];
  current?: { id: string; title: string; status: UserTaskStatus; reason: string; reasonCode?: string; authoredReason?: string };
};

// Optional server projection. Never infer execution eligibility from plan/stages.
export function readUserTasks(value: any, works: any[] = [], chatId?: string): UserTasks | null {
  const text = (v: any): v is string => typeof v === "string" && !!v.trim();
  const timestamp = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!value || value.version !== 1 || !text(value.revision) ||
    (value.chatId !== undefined && (!text(value.chatId) || chatId !== undefined && value.chatId !== chatId)) ||
    (value.activeId !== undefined && !text(value.activeId)) || !Array.isArray(value.items)) return null;
  const validItem = (item: any): boolean => item && text(item.id) && text(item.workId) && text(item.title) &&
    typeof item.status === "string" && Object.hasOwn(userTaskStateKeys, item.status) && typeof item.reason === "string" &&
    (item.nextStep === undefined || typeof item.nextStep === "string") &&
    (item.number === undefined || (Number.isSafeInteger(item.number) && item.number > 0)) &&
    (item.section === undefined || ["unfinished", "deferred", "history"].includes(item.section)) &&
    timestamp(item.updatedAt) && (item.createdAt === undefined || timestamp(item.createdAt)) &&
    (item.completedAt === undefined || timestamp(item.completedAt)) &&
    (item.originMessageId === undefined || text(item.originMessageId));
  if (!value.items.every((item: any) => validItem(item) && (item.steps === undefined ||
    Array.isArray(item.steps) && item.steps.every((step: any) => validItem(step) &&
      step.workId === item.workId && step.steps === undefined)))) return null;
  const ids = value.items.flatMap((item: UserTask) => [item.id, ...(item.steps || []).map(step => step.id)]);
  if (new Set(ids).size !== ids.length) return null;
  if (value.current !== undefined && (!text(value.current?.id) || !text(value.current?.title) ||
    value.current.status !== "running" || typeof value.current.reason !== "string")) return null;
  // Legacy completed tasks predate ownerScope. Their recorded terminal status
  // remains valid even when an older server projection reports an absent scope.
  // This is display compatibility only; it never changes execution eligibility.
  const legacy = new Map(works.filter(work => !work.ownerScope &&
    (work.status === "completed" || work.status === "cancelled"))
    .map(work => [work.id, work]));
  return {...value, items: value.items.map((item: UserTask) => {
    const work = item.id === item.workId ? legacy.get(item.workId) : undefined;
    if (!work) return item;
    return {...item, status: work.status,
      reason: translateServerKey(
        work.status === "completed" ? "task.reason.owner_task_completed" : "task.reason.owner_task_cancelled",
        undefined,
        getActiveI18n().locale,
      ),
      reasonCode: work.status === "completed" ? "owner_task_completed" : "owner_task_cancelled",
      section: "history", nextStep: undefined};
  })};
}

function userTaskTitle(item: Pick<UserTask, "number" | "title">): string {
  if (item.number === undefined) return item.title;
  return item.title.replace(new RegExp("^(?:#|\\u2116)\\s*" + item.number + "(?:[.\\s]+|$)"), "");
}

// This precise policy reason is an intentional pause, not an execution fault.
// Keep the server status unchanged; only the label and colour are presented here.
// Recognize both structured `reasonCode` and the English fallback reason text.
function userTaskPaused(item: Pick<UserTask, "status" | "reason" | "reasonCode">): boolean {
  if (item.status !== "blocked") return false;
  if (item.reasonCode === "autocontinue_disabled") return true;
  return /^(?:Steps: \d+ of \d+ completed\. )?Automatic continuation is (?:off|disabled)\.$/.test(item.reason);
}

const userTaskClass = (item: Pick<UserTask, "status" | "reason" | "reasonCode">) => userTaskPaused(item) ? "paused" : item.status;

function CompletedPagination({loaded, total, loading, onLoadMore}: {
  loaded: number; total: number; loading: boolean; onLoadMore: () => void;
}) {
  const {t, fmt} = useI18n();
  const sentinelRef = useRef<HTMLDivElement>(null);
  const loadVisible = useEffectEvent(() => {
    if (!loading) onLoadMore();
  });
  // Recheck visibility after appending a page, even if it still fits in the drawer.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && sentinel.isConnected) loadVisible();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [loaded]);
  return <>
    <div ref={sentinelRef} className="tasks-load-sentinel" aria-hidden="true" />
    <button type="button" className="tasks-load-more" disabled={loading} onClick={() => onLoadMore()}>
      {loading ? t("tasksDrawer.loadingMore") :
        t("tasksDrawer.loadMoreCompleted", {remaining: fmt.number(Math.max(1, total - loaded))})}
    </button>
  </>;
}

/** Viewing a goal or expanding its steps never issues an execution command. */
export function UserTaskGroups({
  tasks, selectedId, onSelect, current = true, totalCompletedCount, hasMoreCompleted = false,
  loadingMoreCompleted = false, onLoadMoreCompleted, hideCurrentBanner = true,
}: {
  tasks: UserTasks; selectedId?: string; onSelect?: (item: UserTask) => void; current?: boolean;
  totalCompletedCount?: number; hasMoreCompleted?: boolean; loadingMoreCompleted?: boolean;
  onLoadMoreCompleted?: () => void; hideCurrentBanner?: boolean;
}) {
  const { locale, t, fmt, dir } = useI18n();
  const userTaskLabel = (item: Pick<UserTask, "status" | "reason" | "reasonCode">) =>
    userTaskPaused(item) ? t("taskState.paused") : t(userTaskStateKeys[item.status]);
  const sectionOf = (item: UserTask) => item.status === "completed" || item.status === "cancelled"
    ? "history" : item.status === "deferred" ? "deferred" : "unfinished";
  const unfinished = tasks.items.filter(item => sectionOf(item) === "unfinished");
  const deferred = tasks.items.filter(item => sectionOf(item) === "deferred");
  const history = tasks.items.filter(item => sectionOf(item) === "history")
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const completedCount = Math.max(history.length, totalCompletedCount ?? history.length);
  const remainingCompleted = totalCompletedCount !== undefined
    ? Math.max(0, totalCompletedCount - history.length)
    : hasMoreCompleted ? 1 : 0;
  const rowReason = (item: UserTask) => {
    if (sectionOf(item) !== "history") return translateTaskReason(item, locale);
    if (item.reasonCode === "owner_task_completed" || item.reasonCode === "owner_task_cancelled") return "";
    const reason = translateTaskReason(item, locale);
    return reason === "Task completed." || reason === "Task cancelled." ? "" : reason;
  };
  const title = (item: Pick<UserTask, "number" | "title">) => <>
    {item.number !== undefined && <span className="user-task-number">#{fmt.number(item.number)} </span>}
    {userTaskTitle(item)}
  </>;
  const rows = (items: UserTask[]) => <ul className="user-task-list">
    {items.map(item => {
      const reasonText = rowReason(item);
      const terminal = sectionOf(item) === "history";
      const time = formatTaskTimeWindow(item.createdAt, terminal ? item.completedAt : undefined,
        {fmt, t, dir, terminal}) ||
        (terminal ? formatTaskTimeWindow(item.createdAt, undefined, {fmt, t, dir, terminal: false}) : "");
      return <li key={item.id} className={"user-task " + userTaskClass(item)}>
      <button type="button" className="user-task-select" aria-pressed={selectedId === item.id}
        disabled={!onSelect} onClick={() => onSelect?.(item)}>
        <span className="user-task-title">{title(item)}</span>
        <span className="user-task-status">{userTaskLabel(item)}</span>
      </button>
      {time && <p className="user-task-time">{time}</p>}
      {reasonText && <p className="user-task-reason">{reasonText}</p>}
      {item.nextStep && <p className="user-task-next"><strong>{t("taskGroup.nextPrefix")}</strong>{item.nextStep}</p>}
      {!!item.steps?.length && <LazyDetails className="user-task-steps" summary={<>{t("taskGroup.stepsHeading", {count: fmt.number(item.steps.length)})}</>}>
        {() => <ul>{item.steps!.map(step => {
          const stepReason = rowReason(step);
          return <li key={step.id} className={"user-task-step " + userTaskClass(step)}>
          <div className="user-task-step-heading"><strong>{title(step)}</strong>
            <span className="user-task-status">{userTaskLabel(step)}</span></div>
          {stepReason && <p>{stepReason}</p>}
          {step.nextStep && <p><strong>{t("taskGroup.nextPrefix")}</strong>{step.nextStep}</p>}
        </li>;})}</ul>}
      </LazyDetails>}
    </li>;})}
  </ul>;
  const banner = current && (!hideCurrentBanner || !unfinished.length) ? tasks.current : undefined;
  return <>
    {banner && <section className="user-task-current" aria-label={t("taskGroup.now")}>
      <h4>{t("taskGroup.now")}</h4><strong>{banner.title}</strong>
      <p>{translateTaskReason(banner, locale) || t("taskGroup.currentFallback")}</p>
    </section>}
    <section className="user-task-group" aria-label={t("taskGroup.unfinishedAria")}>
      <h4>{t("taskGroup.unfinishedHeading", {count: fmt.number(unfinished.length)})}</h4>
      {unfinished.length ? rows(unfinished) : <p className="muted">{t("taskGroup.noUnfinished")}</p>}
    </section>
    {!!deferred.length && <LazyDetails className="user-task-group user-task-deferred"
      summary={<>{t("taskGroup.deferredHeading", {count: fmt.number(deferred.length)})}</>}>{() => rows(deferred)}</LazyDetails>}
    {(completedCount > 0 || history.length > 0 || hasMoreCompleted) &&
      <LazyDetails className="user-task-group user-task-history"
        summary={t("taskGroup.completedHeading", {count: fmt.number(completedCount)})}>
        {() => <>
          {rows(history)}
          {hasMoreCompleted && onLoadMoreCompleted && remainingCompleted > 0 &&
            <CompletedPagination loaded={history.length} total={completedCount}
              loading={loadingMoreCompleted} onLoadMore={onLoadMoreCompleted} />}
        </>}
      </LazyDetails>}
  </>;
}

export function ChatMode({ mode, onChange }: any) {
  const { t } = useI18n();
  return (
    <label className="chat-mode">
      {t("chatMode.label")}{" "}
      <select
        aria-label={t("chatMode.aria")}
        value={mode}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="brief">{t("chatMode.brief")}</option>
        <option value="normal">{t("chatMode.normal")}</option>
        <option value="verbose">{t("chatMode.verbose")}</option>
      </select>
    </label>
  );
}
function formatFeedEventText(e: any, locale: SupportedLocale, t: (k: CoreMessageKey, p?: any) => string): string {
  const i18nText = e?.i18n ? translateProgressEventI18n(e.i18n, locale) : null;
  if (i18nText) return i18nText;
  const b = e?.body;
  if (typeof b?.text === 'string' && b.text.trim()) return b.text;
  if (typeof b?.message === 'string' && b.message.trim()) return b.message;
  if (typeof b?.summary === 'string' && b.summary.trim()) return b.summary;
  const err = b?.error;
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err && typeof err === 'object') {
    const msg = typeof err.message === 'string' ? err.message.trim() : '';
    const extra = typeof err.additionalDetails === 'string' ? err.additionalDetails.trim() : '';
    const code = typeof err.codexErrorInfo === 'string' ? err.codexErrorInfo.trim() : '';
    const errCode = typeof err.code === 'string' ? err.code.trim() : '';
    const errKind = typeof err.kind === 'string' ? err.kind.trim() : '';
    const resetIn = typeof err.resetIn === 'string' ? err.resetIn.trim() : '';
    const detail = extra && !msg.includes(extra) ? (msg ? `${msg} - ${extra}` : extra) : msg;
    if (code === 'cyberPolicy' || /possible cybersecurity risk/i.test(detail)) {
      return (
        translateServerKey('progress.cyberPolicy', undefined, locale) +
        (detail ? `\n${t('feed.providerDetails', {detail})}` : '')
      );
    }
    if (errKind === 'third_party_quota' || errCode === 'THIRD_PARTY_QUOTA') {
      const head =
        resetIn && /^(?:\d{1,3}[dhms]){1,4}$/.test(resetIn)
          ? translateServerKey('progress.thirdPartyQuotaReset', {resetIn}, locale)
          : translateServerKey('progress.thirdPartyQuota', undefined, locale);
      return head + (detail ? `\n${t('feed.providerDetails', {detail})}` : '');
    }
    if (detail) return code ? `(${code}) ${detail}` : detail;
    if (code) return code;
  }
  if (typeof b?.reason === 'string' && b.reason.trim()) return b.reason.trim();
  return String(e?.title || '');
}
export function ProgressFeed({ events = [], mode }: any) {
  const { locale, t, fmt } = useI18n();
  const errors = events.filter((e: any) =>
    ["error", "mail_error"].includes(e.type),
  );
  const shown = events.filter(
    (e: any) =>
      !["error", "mail_error"].includes(e.type) &&
      (mode !== "brief" || ["recovery", "task"].includes(e.type)),
  );
  return (
    <>
      {errors.map((e: any) => (
        <div className="alert" key={e.seq}>
          <ProgressTime value={e.createdAt} />
          <strong>{e.title}</strong>
          <ChatMarkdown text={formatFeedEventText(e, locale, t)} />
        </div>
      ))}
      {!!shown.length && (
        <LazyDetails className="progress-feed" open={mode !== "brief"} summary={<>{t("feed.progressSummary", {count: fmt.number(shown.length)})}</>}>
          {() => shown.map((e: any) => (
            <div className="progress-event" key={e.seq}>
              <small>{e.title}</small>
              <ProgressTime value={e.createdAt} />
              <ChatMarkdown text={formatFeedEventText(e, locale, t)} />
            </div>
          ))}
        </LazyDetails>
      )}
    </>
  );
}
