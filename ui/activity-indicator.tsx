import React,{createContext,useContext,useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {createPortal} from 'react-dom';
import {connection} from './connection';
import {ActivityTransitions,laneActivity,executionNoticeText,waitingExcerpt,resumeAction,displayedProgressGuard,type ActivityState} from './activity-state';
import {executionDispatchedStart, executionMatches, executionStart, type ExecutionClock} from './execution-clock';
import {useExecutionClock} from './use-execution-clock';
import {workElapsedState} from './work-elapsed-state';
import './activity-indicator.css';
import {WorkerActivityCard} from './worker-pool-card';
import {workerAccent, canHighlightBackground, workerHint} from './worker-activity';
import {WaitingLanes} from './waiting-lanes';
import {observeActivityIntersection} from './activity-intersection';
import {useI18n, type I18nContextValue} from './i18n/index.ts';

const ActivityContext=createContext({phase:'ready',visible:true,finished:[] as string[]});
export function ActivityProvider({chats,children}:{chats:any[];children:React.ReactNode}) {
  const {phase}=useSyncExternalStore(connection.subscribe,connection.snapshot);
  const [visible,setVisible]=useState(document.visibilityState==='visible');
  const [finished,setFinished]=useState<string[]>([]);
  const transitions=useRef(new ActivityTransitions()), expiry=useRef(new Map<string,number>());
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  useEffect(()=>{const changed=()=>setVisible(document.visibilityState==='visible');document.addEventListener('visibilitychange',changed);return()=>document.removeEventListener('visibilitychange',changed);},[]);
  useEffect(()=>{
    const fresh=transitions.current.update(chats,phase==='ready' && visible);
    const now=Date.now();
    if (phase!=='ready' || !visible) expiry.current.clear();
    for(const id of fresh)expiry.current.set(id,now+4000);
    const sweep=()=>{
      clearTimeout(timer.current);
      for(const [id,until] of expiry.current)if(until<=Date.now() || !chats.some(c=>c.id===id && c.status==='completed'))expiry.current.delete(id);
      const ids=[...expiry.current.keys()];
      setFinished(old=>old.join('|')===ids.join('|') ? old : ids);
      if(expiry.current.size)timer.current=setTimeout(sweep,Math.max(20,Math.min(...expiry.current.values())-Date.now()));
    };
    sweep();return()=>clearTimeout(timer.current);
  },[chats,phase,visible]);
  return <ActivityContext.Provider value={{phase,visible,finished}}>{children}</ActivityContext.Provider>;
}

function observed(state:ActivityState,phase:string,t:I18nContextValue['t']):ActivityState {
  if(phase==='ready')return state;
  return {kind:'offline',label:phase==='paused'?t('indicator.offline'):t('indicator.checkingConnection'),detail:t('indicator.offlineDetail',{label:state.label})};
}

export function ActivityIndicator({state,chatId,chatIds=[],count,className='',title}:{state:ActivityState;chatId?:string;chatIds?:string[];count?:number;className?:string;title?:string}) {
  const { t } = useI18n();
  const env=useContext(ActivityContext),actual=observed(state,env.phase,t);
  const indicator=useRef<HTMLSpanElement>(null),[inViewport,setInViewport]=useState(true);
  const workersActive = workerAccent(actual) && actual.kind !== 'running';
  const auditActive = !workersActive && !!actual.activeAudit && canHighlightBackground(actual) && actual.kind !== 'running';
  const rotating=actual.kind==='running' || actual.kind==='recovering' || auditActive || workersActive;
  useEffect(()=>{
    if(!rotating || !indicator.current)return;
    return observeActivityIntersection(indicator.current,setInViewport);
  },[rotating]);
  const flash=env.phase==='ready' && (actual.kind==='completed' || chatIds.length>0) && env.finished.some(id=>id===chatId || chatIds.includes(id));
  const auditTitle = actual.activeAudit
    ? t('tree.auditTooltip', {
        state: actual.activeAudit.status==='stopping' ? t('tree.auditStopping') : t('tree.auditRunning'),
        model: actual.activeAudit.modelLabel,
        round: actual.activeAudit.round,
        max: actual.activeAudit.maxRounds,
      })
    : '';
  const workerTitle = actual.activeWorkers ? workerHint(actual.activeWorkers, t) : '';
  const defaultTitle = [workerTitle, auditTitle, actual.label, actual.detail].filter(Boolean).join('\n');
  return <span ref={indicator} className={`activity-indicator activity-${actual.kind} ${workersActive?'activity-workers':auditActive?'activity-auditing':''} ${flash?'activity-finished':''} ${!env.visible || (rotating && !inViewport)?'activity-hidden':''} ${className}`} data-activity={actual.kind} data-workers-active={workersActive?'true':undefined} data-audit-active={auditActive ? 'true' : undefined} data-current-session-revision={actual.currentSessionRevision} data-current-session-id={actual.currentSessionId} data-wait-kind={actual.kind==='waiting' ? actual.waitKind || 'unknown' : undefined} data-run-origin={actual.kind==='running' ? actual.delegation?.runOrigin?.kind : undefined} title={env.phase==='ready'?(title || defaultTitle):actual.detail} aria-label={env.phase==='ready'?(title || defaultTitle):actual.label}>
    {workersActive ? (
      <svg className="activity-glyph activity-workers-glyph" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <circle cx="8" cy="3" r="2.4"/><circle cx="3.5" cy="11" r="2.4"/><circle cx="12.5" cy="11" r="2.4"/>
      </svg>
    ) : auditActive ? (
      <svg className="activity-glyph activity-audit-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <circle cx="7" cy="7" r="4.5"/>
        <path d="m10.4 10.4 3.3 3.3"/>
        <circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" className="activity-audit-core"/>
      </svg>
    ) : actual.kind==='waiting' || actual.kind==='paused' || actual.kind==='checking'
      ? <svg className="activity-glyph" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          {actual.kind==='paused' ? <path d="M5 3v10M11 3v10"/>
            : actual.kind==='checking' ? <><circle cx="8" cy="8" r="6.7" strokeWidth="1.4"/><path d="M6.1 6.1a2 2 0 0 1 3.85.65c0 1.25-1.95 1.35-1.95 2.45" strokeWidth="1.5"/><circle cx="8" cy="11.85" r="0.95" fill="currentColor" stroke="none"/></>
            : actual.waitKind==='owner' ? <><path d="M3 2h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H7l-4 3v-3H2V3a1 1 0 0 1 1-1Z"/><path d="M8 4.5v2.5"/><circle cx="8" cy="9" r=".35"/></>
            : actual.waitKind==='children' ? <><circle cx="4" cy="4.5" r="1.8" strokeWidth="1.6"/><circle cx="12" cy="4.5" r="1.8" strokeWidth="1.6"/><circle cx="12" cy="11.5" r="1.8" strokeWidth="1.6"/><path d="M5.8 4.5h4.4M4 6.3v3.2a2 2 0 0 0 2 2h4.2" strokeWidth="1.5"/></>
            : actual.waitKind==='technical' ? <><circle cx="8" cy="8" r="5.5"/><path d="M8 4.5V8l2.5 1.5"/></>
            : <><circle cx="8" cy="8" r="5.5"/><path d="M5 8h.1M8 8h.1M11 8h.1"/></>}
        </svg>
      : <span className="activity-glyph" aria-hidden="true"/>}
    {actual.ownerRequired && actual.waitKind!=='owner' && <svg className="owner-action-marker" data-owner-required="true" aria-label={t('indicator.ownerRequired')} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M2 2h12v9H7l-4 3v-3H2ZM8 4v3m0 2v.5"/></svg>}
    {count!==undefined && env.phase==='ready' && <span className="activity-count">{count}</span>}
  </span>;
}

/** A separate sidebar control: inspecting state never selects a lane or changes it. */
export function ActivityDetailsButton({state,name,chatId,chatIds=[],count,title,onOpenChat}:{state:ActivityState;name:string;chatId?:string;chatIds?:string[];count?:number;title?:string;onOpenChat?:(conversationId:string)=>void}) {
  const { t } = useI18n();
  const env=useContext(ActivityContext),actual=observed(state,env.phase,t);
  const [open,setOpen]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null),trigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!open)return;
    dialog.current?.showModal();
    return()=>{if(trigger.current?.isConnected)trigger.current.focus();};
  },[open]);
  const runOrigin = env.phase==='ready' ? actual.delegation?.runOrigin : undefined;
  const activeAudit = env.phase==='ready' ? actual.activeAudit : null;
  const showAuditLabel = activeAudit && !workerAccent(actual) && actual.kind!=='running' && canHighlightBackground(actual);
  const openLinkedChat = (targetId:string)=>{setOpen(false);onOpenChat?.(targetId);};
  const auditAriaSuffix = activeAudit ? ` · ${activeAudit.status==='stopping' ? t('tree.auditStopping') : t('tree.auditRunning')}: ${activeAudit.modelLabel}` : '';
  const hasCount = count !== undefined && env.phase === 'ready';
  return <>
    <button type="button" ref={trigger} className={'project-status-button' + (hasCount ? ' has-count' : '')} aria-haspopup="dialog" aria-label={`${t('indicator.statusAria', { name, label: actual.label })}${auditAriaSuffix}${actual.ownerRequired && actual.waitKind!=='owner'?' · '+t('indicator.ownerRequired'):''}`} title={env.phase==='ready'?(title || [actual.label,actual.detail,actual.ownerDetail].filter(Boolean).join('\n')):actual.detail}
      onClick={event=>{event.preventDefault();event.stopPropagation();setOpen(true);}}
      onKeyDown={event=>{if(event.key==='Enter' || event.key===' ')event.stopPropagation();}}>
      <ActivityIndicator className="project-indicator" state={state} chatId={chatId} chatIds={chatIds} count={count} title={title}/>
    </button>
    {open && createPortal(<dialog ref={dialog} className="activity-details project-status-details status-dialog" aria-label={t('indicator.statusDialogAria', { name })}
      onCancel={event=>{event.preventDefault();event.stopPropagation();setOpen(false);}}
      onClick={event=>{event.stopPropagation();if(event.target===event.currentTarget)setOpen(false);}}>
      <div className="activity-details-heading">
        <div className="activity-details-title">
          <strong><bdi>{name}</bdi></strong>
          <span className={'status-pill kind-' + (showAuditLabel || workerAccent(actual) ? 'running' : actual.kind)}>
            {showAuditLabel
              ? (activeAudit.status==='stopping' ? t('tree.auditStopping') : t('tree.auditRunning'))
              : actual.label}
          </span>
        </div>
        <button type="button" onClick={()=>setOpen(false)} aria-label={t('indicator.closeStatusAria')}>×</button>
      </div>
      <div className="activity-details-body">
        {actual.activeWorkers && <WorkerActivityCard value={actual.activeWorkers}/>}
        {activeAudit && (
          <div className="audit-active-card">
            <span className="audit-active-label">
              {activeAudit.status==='stopping' ? t('indicator.sidecarStopping') : t('indicator.sidecarRunning')}
            </span>
            <div className="audit-active-value">
              <strong className="bidi-ltr">{activeAudit.modelLabel}</strong>
              <span>
                {t('indicator.sidecarMeta', {
                  round: activeAudit.round,
                  max: activeAudit.maxRounds,
                  initiator: activeAudit.initiator==='owner' ? t('indicator.initiatorOwner') : t('indicator.initiatorAgent'),
                })}
              </span>
            </div>
          </div>
        )}
        {runOrigin && (
          <div className={'delegation-origin-card origin-' + runOrigin.kind}>
            <span className="delegation-origin-label">{t('indicator.runOriginLabel')}</span>
            <div className="delegation-origin-value">
              <span>{runOrigin.kind==='colleague'
                ? t('indicator.startedByColleague', { from: runOrigin.fromEntity || t('tree.colleagueFallback') })
                : t('indicator.startedDirectly')}</span>
              {runOrigin.kind==='colleague' && runOrigin.fromConversationId && onOpenChat && (
                <button type="button" className="waiting-lane-link" onClick={()=>openLinkedChat(runOrigin.fromConversationId!)}>
                  {t('indicator.openParent', { name: runOrigin.fromEntity || t('indicator.parentFallback') })} <span className="rtl-flip" aria-hidden="true">→</span>
                </button>
              )}
            </div>
          </div>
        )}
        {actual.detail && <p className="activity-reason">{actual.detail}</p>}
        <WaitingLanes waitingFor={actual.waitingFor} expected={actual.waitingChildren} onOpenChat={onOpenChat ? openLinkedChat : undefined}/>
        {actual.ownerRequired && <p className="owner-action-note">{t('indicator.ownerActionNote', { detail: actual.ownerDetail || actual.detail || '' })}</p>}
        {title && env.phase==='ready' && <small>{title}</small>}
      </div>
      <div className="activity-details-footer">
        <button type="button" onClick={()=>setOpen(false)}>{t('common.close')}</button>
      </div>
    </dialog>,document.body)}
  </>;
}

// Only this small component ticks. Chat/history/list never rerender on a clock
// and no requests are made for animations or elapsed-time updates.
export function ActivityStatus({chat,messages=[],authors={},execution,serverNow,clock,latest,ownerInput=false,activity,onProgress,openRequest=0,onOpenRequestHandled,onResume,pendingRequests=(ownerInput?1:0),resuming=false,resumeResult='',resumeError=''}:{chat:any;messages?:any[];authors?:Record<string,{kind?:string;turnId?:string}>;execution?:any;serverNow?:unknown;clock?:ExecutionClock;latest?:any;ownerInput?:boolean;activity?:ActivityState;onProgress:()=>void;openRequest?:number;onOpenRequestHandled?:()=>void;onResume?:()=>void;pendingRequests?:number;resuming?:boolean;resumeResult?:string;resumeError?:string}) {
  const { fmt, t } = useI18n();
  const env=useContext(ActivityContext),resolved=activity || laneActivity(chat,{ownerInput});
  const {now}=useExecutionClock(clock, env.phase==='ready' && resolved.kind==='running' && (!!executionStart(chat,execution,serverNow) || !!executionDispatchedStart(chat,execution,serverNow)));
  const timing=workElapsedState({chat,activity:resolved,phase:env.phase,execution,serverNow,messages,authors,now,t});
  const state=timing ? {...timing,...(env.phase==='ready'?{ownerRequired:resolved.ownerRequired,ownerDetail:resolved.ownerDetail}:{})} : observed(resolved,env.phase,t);
  const [open,setOpen]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null),trigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>setOpen(false),[chat.id]);
  useEffect(()=>{if(openRequest){setOpen(true);onOpenRequestHandled?.();}},[openRequest]);
  useEffect(()=>{if(open)dialog.current?.showModal();return()=>{if(open)trigger.current?.focus();};},[open]);
  const duration=timing?.hasBothClocks ? `${timing.elapsed} / ${timing.dispatchedElapsed}` : (timing?.elapsed || ''),start=timing?.startedAt;
  const label=state.label;
  // Timing is separate from result handling. Keep only the current bound lane detail.
  const boundLane=env.phase==='ready' && timing?.kind==='running' &&
    executionMatches(chat,execution) && executionMatches(chat,chat.currentExecution) &&
    execution.phase==='running' && chat.currentExecution.phase==='running' &&
    execution.inputId===chat.currentExecution.inputId && execution.turnId===chat.currentExecution.turnId
      ? laneActivity(chat,{ownerInput}) : undefined;
  const detail=[state.detail,boundLane?.kind==='running'?boundLane.detail:undefined].filter((value,index,all)=>value && all.indexOf(value)===index).join('\n\n');
  const rawError=env.phase==='ready' ? String(chat.error || '').trim() : '';
  const guard=env.phase==='ready'?displayedProgressGuard(chat):undefined;
  const humanDetail=executionNoticeText(detail || rawError);
  const excerpt=state.kind==='waiting' ? waitingExcerpt(humanDetail) : humanDetail;
  const reason=guard?.detail || (excerpt.length>320 ? excerpt.slice(0,317).replace(/\s+\S*$/u,'')+'…' : excerpt);
  const action=onResume && env.phase==='ready' ? resumeAction(chat,pendingRequests) : undefined;
  const technicalDetail=rawError && rawError!==reason ? rawError : '';
  return <>
    <button ref={trigger} className="activity-status" data-activity={state.kind} aria-label={`${t('indicator.laneStatusAria', { label })}${state.ownerRequired?' · '+t('indicator.ownerRequired'):''}`} title={state.ownerRequired?t('indicator.ownerActionNote',{detail:state.ownerDetail||''}):t('indicator.laneStatusTitle')} onClick={()=>setOpen(true)}>
      <ActivityIndicator state={state} chatId={chat.id}/>
      <span className="activity-copy"><span className="activity-label">{label}</span>{state.kind==='waiting' && <small className="activity-more">{t('indicator.why')}</small>}</span>{duration && <span className="activity-duration" dir="ltr">· {duration}</span>}
    </button>
    {open && createPortal(<dialog ref={dialog} className="activity-details status-dialog" aria-label={t('indicator.laneDialogAria')} onCancel={()=>setOpen(false)} onClick={e=>{if(e.target===e.currentTarget)setOpen(false);}}>
      <div className="activity-details-heading">
        <div className="activity-details-title">
          <strong><bdi>{chat.entity || chat.title}</bdi></strong>
          <span className={'status-pill kind-' + (workerAccent(state) ? 'running' : state.kind)}>{guard?.title || state.label}</span>
        </div>
        <button onClick={()=>setOpen(false)} aria-label={t('indicator.closeLaneDialogAria')}>×</button>
      </div>
      <div className="activity-details-body">
        {state.ownerRequired && <p className="owner-action-note">{t('indicator.ownerActionNote', { detail: state.ownerDetail || '' })}</p>}
        {reason && <p className="activity-reason">{reason}</p>}
        {env.phase==='ready' && resolved.activeWorkers && <WorkerActivityCard value={resolved.activeWorkers}/>}
        {env.phase==='ready' && resolved.activeAudit && <p className="audit-active-card">{t('sessions.auditModel',{model:resolved.activeAudit.modelLabel})}</p>}
        <WaitingLanes waitingFor={state.waitingFor} expected={state.waitingChildren}/>
        {state.kind==='running' && <p>{duration?t('progress.currentStep',{duration,start:fmt.dateTime(start!,'dateTime')}):t('progress.stepNoStartTime')}</p>}
        {timing?.messageAge && <small>{t('indicator.lastAgentMessage', { age: timing.messageAge })}</small>}
        {action && <div className="activity-action">
          <p>{action.description}</p>
          <button disabled={resuming} onClick={()=>{
            if(action.kind!=='resume' && action.kind!=='step'){
              dialog.current?.close();setOpen(false);
              requestAnimationFrame(()=>onResume?.());
            } else onResume?.();
          }}>{resuming?action.pendingLabel:action.label}</button>
        </div>}
        {resumeResult && <p role="status">{resumeResult}</p>}
        {resumeError && <p role="alert">{resumeError}</p>}
        {latest && <details className="status-disclosure activity-last-entry"><summary>{t('indicator.lastProgressEntry')}</summary>
          <div className="status-disclosure-content"><p className="activity-latest">{latest.text}</p><small dir="ltr">{fmt.dateTime(latest.createdAt,'dateTime')}</small></div>
        </details>}
        {technicalDetail && <details className="status-disclosure activity-technical"><summary>{t('indicator.technicalDetails')}</summary><div className="status-disclosure-content"><p className="activity-reason">{technicalDetail}</p></div></details>}
      </div>
      <div className="activity-details-footer">
        <button onClick={()=>{setOpen(false);onProgress();}}>{t('activity.openProgress')}</button>
        <button onClick={()=>setOpen(false)}>{t('common.close')}</button>
      </div>
    </dialog>,document.body)}
  </>;
}
