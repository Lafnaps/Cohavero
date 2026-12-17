import React from 'react';
import type {ChatAttention} from '../src/types';
import {getActiveI18n, useI18n, type I18nContextValue} from './i18n/index.ts';

type WaitingFor = NonNullable<ChatAttention['waitingFor']>;
type Lane = WaitingFor['lanes'][number];

export function waitingLaneStatus(lane:Lane, t: I18nContextValue['t'] = getActiveI18n().t):string {
  const execution:Record<string,string>={
    paused_by_owner: t('waiting.pausedByOwner'),
    waiting_quota: t('waiting.waitingQuota'),
    retry_wait: t('waiting.retryWait'),
    failed: t('waiting.execFailed'),
    reconciling: t('waiting.reconciling'),
  };
  if (lane.executionStatus && execution[lane.executionStatus]) return execution[lane.executionStatus];
  if (lane.status==='waiting_children') return t('waiting.waitingChildren');
  if (lane.status==='waiting_owner') return lane.waitFor==='owner' ? t('waiting.needsOwnerReply') : lane.waitFor==='external' ? t('waiting.waitingExternal') : t('waiting.reasonUnspecified');
  if (lane.status==='uncertain') return t('waiting.uncertainResult');
  if (lane.status==='queued') return t('status.queued');
  if (lane.executionStatus==='running') return t('status.running');
  if (lane.status==='dispatched') return t('waiting.dispatched');
  return t('waiting.noReplyYet');
}

export function waitingDependencyState(waitingFor?:WaitingFor, t: I18nContextValue['t'] = getActiveI18n().t) {
  const lanes=waitingFor?.lanes;
  if (!lanes) return {label: t('waiting.waitingColleagues'), detail: t('waiting.depsUnavailable'), owner:false};
  const s=waitingFor?.summary;
  const progressPrefix=s && s.totalCount>0 ? t('waiting.reportsProgress', { completed: s.completedCount, total: s.totalCount }) : '';
  if (!lanes.length) return {label:progressPrefix || t('waiting.assignmentsDone'), detail: t('waiting.noOpenAssignments'), owner:false};
  const owner=lanes.some(l=>l.status==='waiting_owner' && l.waitFor==='owner');
  const detail=(progressPrefix ? progressPrefix + '\n' : '') + lanes.map(l=>`${l.project && l.entity ? l.project+' / '+l.entity : l.entityId}: ${waitingLaneStatus(l, t)}${l.reason ? ' - '+l.reason : ''}`).join('\n');
  const label=owner ? t('waiting.colleagueNeedsReply')
    : progressPrefix ? progressPrefix
    : lanes.some(l=>l.status==='running' && l.executionStatus==='running') ? t('waiting.colleaguesRunning')
    : lanes.every(l=>l.status==='waiting_owner' && l.waitFor==='external') ? t('waiting.waitingExternal')
    : lanes.every(l=>l.executionStatus==='paused_by_owner') ? t('waiting.colleaguesPaused')
    : lanes.every(l=>l.executionStatus==='waiting_quota') ? t('waiting.colleaguesQuota')
    : lanes.every(l=>l.status==='queued' && !l.executionStatus || l.executionStatus==='queued') ? t('waiting.colleaguesQueued')
    : t('waiting.waitingDeps');
  return {label,detail,owner};
}

export function WaitingLanes({waitingFor,expected=false,onOpenChat}:{waitingFor?:WaitingFor;expected?:boolean;onOpenChat?:(conversationId:string)=>void}) {
  const { t } = useI18n();
  if (!waitingFor) return expected ? <p className="muted">{t('waiting.listUnavailable')}</p> : null;
  const s = waitingFor.summary;
  return <section className="waiting-lanes" aria-label={t('waiting.sectionAria')}>
    <strong>{s && s.totalCount > 0 ? t('waiting.headingWithProgress', { completed: s.completedCount, total: s.totalCount }) : t('waiting.heading')}</strong>
    {waitingFor.lanes.length ? <ul>{waitingFor.lanes.map(lane=>{
      const label = lane.project && lane.entity ? `${lane.project} / ${lane.entity}` : t('waiting.unknownLane', { id: lane.entityId });
      return <li key={lane.workId}>
        <div className="waiting-lane-head">
          {lane.conversationId && onOpenChat
            ? <button type="button" className="waiting-lane-link" onClick={()=>onOpenChat(lane.conversationId!)}><bdi>{label}</bdi> <span className="rtl-flip" aria-hidden="true">→</span></button>
            : <span className="waiting-lane-name"><bdi>{label}</bdi></span>}
          <span className="waiting-lane-status">{waitingLaneStatus(lane, t)}</span>
        </div>
        {lane.reason && <span className="waiting-lane-reason">{lane.reason}</span>}
      </li>;
    })}</ul> : <p>{t('waiting.noOpenAssignments')}</p>}
  </section>;
}
