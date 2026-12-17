import React from 'react';
import {checkedCurrentSession,currentSessionActivity,historicalCurrentScope,historyCoverageText} from './current-session-state';
import {useI18n} from './i18n/index.ts';
export * from './current-session-state';
import './current-session.css';

/** All surfaces render the same observation. A historical chat is an explicit
 * reading scope; its status never becomes the current RUN's execution state. */
export function CurrentSessionDetails({value,chat,compact=false}:{value:any;chat?:any;compact?:boolean}) {
  const i18n = useI18n();
  const { t } = i18n;
  if(value===undefined)return null; // Legacy server compatibility only.
  const observation=checkedCurrentSession(value),activity=currentSessionActivity(value,chat);
  if(!observation)return <aside className="current-session-state" role="status">{activity.label}</aside>;
  const {identity,policy}=observation,control=policy?.control;
  const task=policy?.task.items.find(item=>item.id===policy.task.activeTaskId);
  const historical=historicalCurrentScope(observation,chat);
  return <details className={'current-session-state'+(compact?' current-session-compact':'')}
    aria-label={t('currSess.aria')} data-current-session-revision={observation.revision}
    data-current-session-id={identity.runId || identity.conversationId || ''}>
    <summary>{t('currSess.summary')}</summary>
    {historical && <p className="current-session-historical">{t('currSess.otherWebChat', { profile: chat.profile || '' })}</p>}
    <p><strong>{activity.label}</strong><span className="bidi-ltr"> · {[identity.engine,identity.profile].filter(Boolean).join(' · ')}</span></p>
    {!compact && <p>{observation.execution.reason}</p>}
    {control && control.state!=='open' && <p className="current-session-control"><strong>{t('currSess.launchControl', { title: control.title })}</strong>{!compact && <>. {control.reason}</>}</p>}
    <p className="current-session-history">{historyCoverageText(observation.history, i18n)}</p>
    {!compact && observation.capabilities.send.status!=='supported' && <p>{observation.capabilities.send.reason}</p>}
    {!compact && policy?.task && identity.conversationId && <p className="current-session-task">
      {policy.task.activeTaskId?<>{task?.title?t('currSess.webChatTaskPrefix', { title: task.title }):''}{t('currSess.savedTaskSeparate')}</>:t('currSess.noLinkedTask')}
    </p>}
  </details>;
}
