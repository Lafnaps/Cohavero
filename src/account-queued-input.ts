import type {Store} from './store.ts';
import type {Conversation, Message} from './types.ts';
import {autoAdmittedInput} from './harness-workflow/manual-work.ts';
import {nextQueued} from './delivery.ts';
import {parseWorkRow, type RawWorkRow} from './workflow/work-row.ts';

/** Evidence for changing the account of ONE already auto-dispatched, never attempted Work input. */
export function accountQueuedInput(
  store: Store,
  c: Conversation,
  expectedId: string | undefined,
  stopRevision: string | null,
): Message | undefined {
  if (c.status !== 'waiting_quota' && !expectedId) return;
  const refuse = () => {
    throw Object.assign(Error('Current pending input and its admission are unconfirmed; queue preserved.'), {
      status: 409,
      code: 'ACCOUNT_INPUT_UNCONFIRMED',
    });
  };
  const m = nextQueued(store, c.id);
  const isAuto = !!m && autoAdmittedInput(store.db, m);
  if (
    !m ||
    (expectedId && m.id !== expectedId) ||
    m.status !== 'queued' ||
    m.nativeTurnId !== null ||
    m.turnIdentity ||
    m.completionPending ||
    !m.workId ||
    !isAuto ||
    m.applicationWatchdog ||
    m.updateResumeRequest ||
    !stopRevision ||
    c.executionBinding?.pendingInputId ||
    c.currentExecution?.phase === 'running'
  )
    return refuse();
  const row = store.db.prepare('SELECT status, data FROM workspace_work WHERE id=?').get(m.workId) as RawWorkRow | undefined;
  const attempt = store.db.prepare('SELECT data FROM workspace_attempts WHERE id=? AND work_id=?').get(m.id, m.workId) as
    | {data: string}
    | undefined;
  const w = row && parseWorkRow(row),
    a = attempt && JSON.parse(attempt.data);
  const ar = w?.autoDispatch?.inputId === m.id ? w.autoDispatch : undefined;
  if (
    w?.status !== 'dispatched' ||
    w.messageId !== m.id ||
    w.conversationId !== c.id ||
    !a ||
    a.id !== m.id ||
    a.workId !== w.id ||
    a.conversationId !== c.id ||
    a.status !== 'queued' ||
    a.startedAt != null ||
    a.finishedAt != null ||
    a.nativeTurnId != null ||
    a.autoDispatch !== true ||
    !Number.isFinite(a.createdAt) ||
    a.createdAt <= 0 ||
    !ar ||
    !ar.admittedAt ||
    !Number.isFinite(Date.parse(ar.admittedAt)) ||
    ar.expectedStopRevision !== stopRevision ||
    c.currentExecution?.inputId === m.id
  )
    return refuse();
  return m;
}
