import React, {useEffect, useId, useRef, useState} from 'react';
import {taskLimits, taskLimitLabels, type TaskLimits} from '../src/task-limits';
import type {WorkUsage} from '../src/workflow/workspace-mail-reads';
import {captureServerError, isImeComposing, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';
import {containModalTab} from './modal-focus';
import './task-limits-dialog.css';

type LimitTask = {
  id: string;
  title?: string;
  status?: string;
  updatedAt?: number | string;
  depth?: number;
  limits?: Partial<TaskLimits>;
  limitUsage?: Partial<WorkUsage> & {depth?: number};
};

type DialogProps = {
  chatId: string;
  task?: LimitTask | null;
  activeTaskId?: string | null;
  api?: (url: string, init?: RequestInit) => Promise<any>;
  post?: (url: string, value: unknown) => Promise<unknown>;
  onSaved?: () => void;
  onClose: () => void;
};

const usageKeys: Record<keyof TaskLimits, keyof NonNullable<LimitTask['limitUsage']>> = {
  maxDepth: 'depth',
  maxOpenTasks: 'openTasks',
  maxCreatedPerMinute: 'createdLastMinute',
  maxNoProgress: 'repeated',
  maxFailures: 'failures',
  maxDispatches: 'dispatches',
  maxStages: 'stages',
};

const limitKeys = Object.keys(taskLimitLabels) as (keyof TaskLimits)[];

function hasBudget(task?: LimitTask | null) {
  return !!task?.limits && typeof task.limits === 'object' && !Array.isArray(task.limits) &&
    !!task.limitUsage && typeof task.limitUsage === 'object' && !Array.isArray(task.limitUsage);
}

function finished(task?: LimitTask | null) {
  return task?.status === 'completed' || task?.status === 'cancelled';
}

export function TaskLimitsDialog(props: DialogProps) {
  return <LimitsModal key={JSON.stringify([props.chatId, props.task?.id])} {...props}/>;
}

function LimitsModal({chatId, task, activeTaskId, api, post, onSaved, onClose}: DialogProps) {
  const {t, fmt, locale, dir} = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [fetched, setFetched] = useState<LimitTask>();
  const [fetchedActiveId, setFetchedActiveId] = useState<string | null | undefined>(undefined);
  const [conflictInvalidated, setConflictInvalidated] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  const [retry, setRetry] = useState(0);
  const [loadError, setLoadError] = useState<StoredUiError | null>(null);
  const [saveError, setSaveError] = useState<StoredUiError | null>(null);
  const [draft, setDraft] = useState<TaskLimits | null>(null);
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(false);
  const supplied = hasBudget(task);
  const endpoint = '/conversations/' + encodeURIComponent(chatId) + '/tasks';
  const taskId = task?.id;

  useEffect(() => {
    const box = dialog.current!;
    const opener = document.activeElement as HTMLElement | null;
    mounted.current = true;
    box.showModal();
    return () => {
      mounted.current = false;
      box.close();
      const trigger = opener?.isConnected && opener !== document.body && opener.getClientRects().length
        ? opener : document.querySelector<HTMLElement>('.chat-actions-menu > summary');
      trigger?.focus({preventScroll: true});
    };
  }, []);

  useEffect(() => {
    setFetched(undefined);
    setFetchedActiveId(undefined);
    setLoadError(null);
    const needsFetch = Boolean(taskId && api && chatId && (!supplied || conflictInvalidated || retry > 0 || activeTaskId === undefined));
    if (!needsFetch) {
      setRevalidating(false);
      return;
    }
    setRevalidating(true);
    const controller = new AbortController();
    void api!(endpoint, {signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])})
      .then(data => {
        if (controller.signal.aborted) return;
        setFetchedActiveId(typeof data.active === 'string' && data.active ? data.active : null);
        const match = data.tasks?.find((row: LimitTask) => row.id === taskId);
        if (hasBudget(match)) setFetched(match);
        else setLoadError({kind: 'i18n', key: 'main.invalidTaskList'});
        setRevalidating(false);
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setLoadError(captureServerError(error, 'web', {key: 'main.invalidTaskList'}));
          setRevalidating(false);
        }
      });
    return () => controller.abort();
  }, [api, endpoint, chatId, taskId, task?.updatedAt, supplied, activeTaskId, conflictInvalidated, retry]);

  const budget = fetched ?? (!conflictInvalidated && supplied ? task : undefined);
  const confirmedActiveId = conflictInvalidated
    ? fetchedActiveId
    : fetchedActiveId !== undefined
      ? fetchedActiveId
      : activeTaskId;
  const isConfirmedActive = Boolean(taskId && typeof confirmedActiveId === 'string' && confirmedActiveId === taskId);
  const readOnly = finished(task) || finished(budget) || !isConfirmedActive;
  const editable = !readOnly && !revalidating && !!post && !!chatId && !!budget;
  const limits = taskLimits(budget?.limits ?? task?.limits);
  const usage = budget?.limitUsage ?? task?.limitUsage;
  const editing = editable && !!draft;
  const valid = draft && limitKeys.every(key => Number.isSafeInteger(draft[key]) && draft[key] >= 0);
  const error = renderStoredUiError(loadError || saveError, locale, t);

  async function save() {
    if (!editing || !valid || !taskId || !post || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await post(endpoint, {id: taskId, limits: draft});
    } catch (reason: any) {
      if (mounted.current) {
        if (reason?.status === 409 || reason?.code === 'TASK_LIMITS_NOT_ACTIVE') {
          setConflictInvalidated(true);
          setDraft(null);
          setFetched(undefined);
          setFetchedActiveId(undefined);
          onSaved?.();
          if (api) setRetry(n => n + 1);
        }
        setSaveError(captureServerError(reason, 'command', {key: 'engines.actionFailed'}));
      }
      return;
    } finally {
      submitting.current = false;
      if (mounted.current) setSaving(false);
    }
    if (!mounted.current) return;
    onSaved?.();
    onClose();
  }

  return <dialog ref={dialog} className="task-limits-dialog" dir={dir} role="dialog" aria-modal="true" aria-labelledby={titleId}
    onCancel={event => {event.preventDefault(); onClose();}}
    onClick={event => {if (event.target === event.currentTarget) onClose();}}
    onKeyDown={event => {
      if (event.key === 'Escape' && isImeComposing(event)) {
        event.preventDefault();
        event.stopPropagation();
      } else containModalTab(event);
    }}>
    <form onSubmit={event => {event.preventDefault(); void save();}}>
      <header>
        <div>
          <h2 id={titleId}>{t('taskLimitsDialog.title')}</h2>
          {task?.title && <div className="limits-task-name" dir="auto">{task.title}</div>}
        </div>
        <button type="button" aria-label={t('taskLimitsDialog.closeAria')} onClick={onClose}>×</button>
      </header>
      <div className="limits-body">
        {!taskId ? <p>{t('taskLimitsDialog.noActiveTask')}</p> : <>
          {readOnly && <p role="status">{t('taskLimitsDialog.readOnlyNotice')}</p>}
          {!budget && api && !loadError && <p role="status">{t('common.loading')}</p>}
          {(budget || (!api && task?.limits)) && <>
            <table>
              <colgroup><col/><col className="limits-used"/><col className="limits-max"/></colgroup>
              <thead><tr>
                <th scope="col">{t('taskLimitsDialog.colLimit')}</th>
                <th scope="col">{t('taskLimitsDialog.colUsed')}</th>
                <th scope="col">{t('taskLimitsDialog.colMax')}</th>
              </tr></thead>
              <tbody>{limitKeys.map(key => {
                const label = t(`taskCard.limitName.${key}`);
                const used = usage?.[usageKeys[key]];
                const max = limits[key];
                const tracked = typeof used === 'number' && Number.isFinite(used);
                const warning = tracked && max > 0 && used >= max * .8;
                const status = tracked ? t(warning ? 'taskLimitsDialog.statusWarning' : 'taskLimitsDialog.statusNormal') : undefined;
                return <tr key={key} data-limit={key}>
                  <th scope="row">{label}<small id={titleId + key}>{t(`taskCard.limitHelp.${key}`)}</small></th>
                  <td className={warning ? 'limits-warning' : undefined} title={status}>
                    {tracked ? fmt.number(used) : t('taskLimitsDialog.notTracked')}
                    {warning && <small>{status}</small>}
                  </td>
                  <td>{editing ? <input type="number" dir="ltr" inputMode="numeric" min="0" step="1" required
                    aria-label={label} aria-describedby={titleId + key} disabled={saving}
                    value={Number.isNaN(draft[key]) ? '' : draft[key]}
                    onChange={event => setDraft({...draft, [key]: event.currentTarget.valueAsNumber})}/>
                    : <output>{max === 0 ? t('taskCard.unlimited') : fmt.number(max)}</output>}</td>
                </tr>;
              })}</tbody>
            </table>
            <p className="limits-hint">{t('taskCard.limitsZeroHint')}</p>
          </>}
        </>}
        {error && <p role="alert">{error} {loadError &&
          <button type="button" onClick={() => setRetry(n => n + 1)}>{t('common.retry')}</button>}</p>}
      </div>
      {editable && <footer>
        {editing ? <>
          <button type="button" disabled={saving} onClick={() => {setDraft(null); setSaveError(null);}}>{t('common.cancel')}</button>
          <button type="submit" className="primary" disabled={!valid || saving}>
            {saving ? t('projects.saving') : t('taskCard.saveLimits')}
          </button>
        </> : <button type="button" onClick={() => setDraft(limits)}>{t('taskCard.editLimits')}</button>}
      </footer>}
    </form>
  </dialog>;
}
