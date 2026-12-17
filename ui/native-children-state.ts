import {validActivity, validAttention} from './attention-state';
import {getActiveI18n} from './i18n/index.ts';

/** Display only: helpers never grant send/resume authority or enqueue a turn. */
export function nativeChildrenState(chat:any) {
  const raw=chat?.activity;
  if(!raw || !Object.hasOwn(raw,'nativeChildren') && raw.execution?.state!=='waiting_children')return;
  const {t}=getActiveI18n();
  const p=validActivity(chat,raw),n=p?.nativeChildren;
  if(!n || n.rootState==='unknown' || n.unknownCount>0)
    return {kind:'checking' as const,label:t('children.checkHelpers'),detail:t('children.checkHelpersDetail'),waitingChildren:true};
  if(n.rootState==='completed' && n.activeCount>0) {
    const total=n.completedCount+n.activeCount;
    return {kind:'waiting' as const,label:t('children.reportsProgress',{completed:n.completedCount,total}),detail:t('children.reportsHelpersDetail',{completed:n.completedCount,total,active:n.activeCount}),waitingChildren:true};
  }
}

/** Display only: Workspace child-work progress bound strictly to validated attention of the active parent task (fail-closed). */
export function workspaceChildrenState(chat:any) {
  const attRaw = chat?.currentSession?.attention ?? chat?.attention;
  if (!attRaw) return;
  const att = validAttention(chat, attRaw);
  const wf = att?.waitingFor;
  const s = wf?.summary;
  if (!wf || !s || s.totalCount <= 0) return;
  const activeTaskId =
    (typeof chat?.activeTaskId === 'string' && chat.activeTaskId) ||
    (typeof chat?.currentSession?.policy?.task?.activeTaskId === 'string' && chat.currentSession.policy.task.activeTaskId) ||
    '';
  if (!activeTaskId || wf.taskId !== activeTaskId) return;
  const {t} = getActiveI18n();
  if (s.unknownCount > 0) {
    return {
      kind: 'checking' as const,
      label: t('children.checkAssignments'),
      detail: t('children.reportsUnknownDetail', {completed: s.completedCount, total: s.totalCount, unknown: s.unknownCount}),
      waitingChildren: true,
    };
  }
  if (s.activeCount > 0) {
    return {
      kind: 'waiting' as const,
      label: t('children.reportsProgress', {completed: s.completedCount, total: s.totalCount}),
      detail: t('children.reportsActiveDetail', {completed: s.completedCount, total: s.totalCount, active: s.activeCount}),
      waitingChildren: true,
    };
  }
}
