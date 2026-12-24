import React,{useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {currentSessionForChat,historyCoverageText,checkedCurrentSession,currentCapability,latestCurrentObservation} from './current-session-state';
import {SessionPermissions} from './session-permissions';
import {containModalTab} from './modal-focus';
import {continuationModes, getContinuationModes} from './lane-status-view';
import {describeStatusBanner} from './status-banner';
import {WorkerActivityCard} from './worker-pool-card';
import {WaitingLanes} from './waiting-lanes';
import {uiBuildId} from './build-info';
import {captureServerError, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';
import './run-conflict.css';

export function SessionStatus({chat,api,post,openRequest=0,bannerVisible=true,onDismissBanner,onResume,onRunScheduledNow,onQuestion,onTasks,onObservation,onStop,onChanged,onOpenChat,resumeAllowed=false,resumeReason='',resuming=false,runningScheduledNow=false}:{chat:any;api:any;post:any;openRequest?:number;bannerVisible?:boolean;onDismissBanner?:()=>void;onResume:()=>void;onRunScheduledNow?:(taskId:string,decisionKey?:string)=>void|Promise<void>;onQuestion:()=>void;onTasks:()=>void;onObservation?:(value:any)=>void;onStop:()=>void;onChanged:()=>void|Promise<any>;onOpenChat?:(conversationId:string)=>void;resumeAllowed?:boolean;resumeReason?:string;resuming?:boolean;runningScheduledNow?:boolean}) {
  const i18n = useI18n();
  const { locale, t, fmt } = i18n;
  const [open,setOpen]=useState(false),[data,setData]=useState<any>(null),[errorState,setErrorState]=useState<StoredUiError|string|null>(null),[busy,setBusy]=useState(false),[confirm,setConfirm]=useState(false);
  const [reconcilePending,setReconcilePending]=useState(false),[reconcileRequested,setReconcileRequested]=useState(false),[reconcileErrorState,setReconcileErrorState]=useState<StoredUiError|string|null>(null);
  const [confirmReconcilePending,setConfirmReconcilePending]=useState(false),[confirmReconcileErrorState,setConfirmReconcileErrorState]=useState<StoredUiError|string|null>(null);
  const error=renderStoredUiError(errorState,locale,t);
  const reconcileError=renderStoredUiError(reconcileErrorState,locale,t);
  const confirmReconcileError=renderStoredUiError(confirmReconcileErrorState,locale,t);
  const reconcileInFlight=useRef(false);
  const confirmReconcileInFlight=useRef(false);
  const lastOpenRequest=useRef(openRequest);
  const dialog=useRef<HTMLDialogElement>(null),trigger=useRef<HTMLButtonElement>(null),opener=useRef<HTMLElement|null>(null);
  const supplied=checkedCurrentSession(data?.currentSession),current=latestCurrentObservation([currentSessionForChat(chat),supplied?.identity.conversationId===chat.id?supplied:null]);
  useEffect(()=>{if(current && current.revision!==chat.currentSession?.revision)onObservation?.(current);},[current?.revision]);
  const banner=describeStatusBanner(chat,current,i18n);
  const {control,historical,taskWait,needsReconcile,label,isTransientToast}=banner;
  const meaningfulBlockers=control.meaningfulBlockers || [];
  const canResume=control.kind!=='terminal' && resumeAllowed;
  const stopAllowed=!historical && currentCapability(current,'interrupt').allowed;
  const showTaskWaitContinue=!!taskWait?.canContinue && !needsReconcile && !historical && canResume;
  const showRunScheduledNow=taskWait?.kind==='scheduled' && !!taskWait.canRunNow && !!taskWait.decisionKey && !historical && !!onRunScheduledNow;
  const ownerReconcileConfirm=control.laneView?.ownerReconcileConfirm;
  const canConfirmReconcile=!historical && control.kind!=='terminal' && !!ownerReconcileConfirm?.allowed && ownerReconcileConfirm.messageIds.length > 0 && !!current?.controlRevision;
  const confirmReconcileKey=ownerReconcileConfirm?.allowed ? ownerReconcileConfirm.messageIds.join(',') : '';
  useEffect(()=>{if(chat.status!=='reconciling'){setReconcileRequested(false);setReconcileErrorState(null);}},[chat.status]);
  useEffect(()=>{setConfirmReconcileErrorState(null);},[chat.id,confirmReconcileKey]);
  async function reconcileHistory(){
    if(!needsReconcile || reconcileInFlight.current || reconcileRequested)return;
    reconcileInFlight.current=true;setReconcilePending(true);setReconcileErrorState(null);
    try {
      const result=await post('/conversations/'+chat.id+'/reconcile');
      if(result?.ok!==true){setReconcileErrorState({kind:'i18n',key:'sessionStatus.reconcileNotConfirmed'});return;}
      setReconcileRequested(true);
      await onChanged();
    } catch(e:any) {setReconcileErrorState(captureServerError(e,'command',{text:String(e?.message || e)}));}
    finally {reconcileInFlight.current=false;setReconcilePending(false);}
  }
  async function confirmReconcile(closeDialogAfter=false){
    if(!canConfirmReconcile || confirmReconcileInFlight.current || !ownerReconcileConfirm || !current?.controlRevision)return;
    confirmReconcileInFlight.current=true;setConfirmReconcilePending(true);setConfirmReconcileErrorState(null);
    try {
      const result=await post('/conversations/'+chat.id+'/confirm-reconcile',{
        expectedMessageIds:ownerReconcileConfirm.messageIds,
        expectedControlRevision:current.controlRevision,
      });
      if(result?.ok!==true){setConfirmReconcileErrorState({kind:'i18n',key:'sessionStatus.unlockNotConfirmed'});return;}
      await onChanged();
      if(closeDialogAfter)close();
    } catch(e:any) {setConfirmReconcileErrorState(captureServerError(e,'confirm',{text:String(e?.message || e)}));}
    finally {confirmReconcileInFlight.current=false;setConfirmReconcilePending(false);}
  }
  async function check(){setBusy(true);setErrorState(null);try{setData(await api(`/conversations/${chat.id}/permission`));}catch(e:any){setErrorState(captureServerError(e,'command'));}finally{setBusy(false);}}
  useEffect(()=>{if(open){opener.current=document.activeElement instanceof HTMLElement?document.activeElement:null;dialog.current?.showModal();void check();}return()=>{if(open)(opener.current?.isConnected?opener.current:trigger.current)?.focus({preventScroll:true});};},[open]);
  useEffect(()=>{if(openRequest!==lastOpenRequest.current){lastOpenRequest.current=openRequest;setOpen(true);}},[openRequest]);
  function close(){setOpen(false);setConfirm(false);}
  const taskItems=current?.policy.task.items || [];
  const activeTaskTitle=taskItems[0]?.title || chat.task || t('sessionStatus.noActiveTask');
  const modes = getContinuationModes(t);
  const mode = modes[control.laneView?.mode ?? (chat.autoContinue ? 'until_done' : 'step')] || continuationModes.step;
  const executorSummary=[
    current?.identity.engine || chat.engine,
    current?.identity.profile || chat.profile,
  ].filter(Boolean).join(' · ') || t('sessionStatus.notSpecified');
  const queueCount=typeof chat.pendingCount==='number' ? chat.pendingCount : 0;
  const runSummary=control.laneView
    ? control.label
    : control.kind==='ready' && queueCount > 0 ? t('sessionStatus.queuedCount', { count: queueCount }) : control.label;
  const summaryText=historical
    ? t('sessionStatus.savedConversationNote')
    : control.reason || current?.execution.reason || t('sessionStatus.stateUnconfirmed');
  const hasAttention=meaningfulBlockers.length > 0 || control.ownerRequired || (chat.status==='waiting_owner' && !control.ownerRequired && !taskWait);
  return <>{banner.hasBanner && bannerVisible && <section id={'status-banner-' + chat.id} className={'conversation-controls tone-' + banner.tone + (isTransientToast ? ' is-toast' : '')} aria-label={t('sessionStatus.controlsAria')} data-control-state={control.phase?.kind || control.kind} data-task-wait={taskWait?.kind || undefined} data-banner-tone={banner.tone}>
    <span className="control-status" role="status"><span className="control-status-dot" aria-hidden="true" /><span>{label}</span></span>
    {control.reason && <p className="control-reason">{control.reason}</p>}
    {control.laneView?.blockingIncomingWork?.failureKind === 'cyberPolicy' && (
      <p className="control-reason" data-testid="cyberpolicy-status-hint">{t('sessionStatus.cyberPolicyHint')}</p>
    )}
    {control.laneView?.blockingIncomingWork?.failureKind === 'thirdPartyQuota' && (() => {
      const detail = control.laneView.blockingIncomingWork.failureDetail;
      const resetIn = detail?.resetIn || '';
      const resetTime = typeof detail?.resetAt === 'number' && Number.isFinite(detail.resetAt)
        ? fmt.time(detail.resetAt, false, '')
        : '';
      const resetText = resetIn ? (resetTime ? `${resetIn}, ~${resetTime}` : resetIn) : '';
      return (
        <p className="control-reason" data-testid="third-party-quota-status-hint">
          {resetText
            ? t('sessionStatus.thirdPartyQuotaResetHint', { reset: resetText })
            : t('sessionStatus.thirdPartyQuotaHint')}
        </p>
      );
    })()}
    {control.laneView?.blockingIncomingWork?.failureKind === 'geminiApiError' && (() => {
      const summary = control.laneView.blockingIncomingWork.failureDetail?.summary || '';
      return (
        <p className="control-reason" data-testid="gemini-api-error-status-hint">
          {summary
            ? t('sessionStatus.geminiApiErrorHint', { summary })
            : t('sessionStatus.geminiApiErrorHintNoSummary')}
        </p>
      );
    })()}
    {taskWait?.nextStep && taskWait.nextStep !== control.reason && <p className="control-reason">{t('sessionStatus.nextStepPrefix', { step: taskWait.nextStep })}</p>}
    {taskWait?.kind === 'missing_report' && typeof taskWait.unfinishedSteps === 'number' && taskWait.unfinishedSteps > 0 && (
      <p className="control-reason">{t('sessionStatus.unfinishedSteps', { count: taskWait.unfinishedSteps })}</p>
    )}
    {ownerReconcileConfirm?.detail && ownerReconcileConfirm.detail !== control.reason && (
      <p className="control-reason">{ownerReconcileConfirm.detail}</p>
    )}
    {needsReconcile && <p className="control-reason" role={reconcileError?'alert':'status'}>{reconcileError || (reconcileRequested?t('sessionStatus.reconcileRequested'):canConfirmReconcile?t('sessionStatus.reconcileConfirmPrompt'):t('sessionStatus.reconcileFirstPrompt'))}</p>}
    {!needsReconcile && canConfirmReconcile && !confirmReconcileError && (
      <p className="control-reason" role="status">{t('sessionStatus.confirmUnlockPrompt')}</p>
    )}
    {confirmReconcileError && <p className="control-reason" role="alert">{confirmReconcileError}</p>}
    <div className="control-actions">
      {control.kind==='syncing' && <button disabled={busy} onClick={()=>void onChanged()}>{busy?t('sessionStatus.refreshingEllipsis'):t('common.refresh')}</button>}
      {canConfirmReconcile && <button className="primary" disabled={confirmReconcilePending} title={t('sessionStatus.confirmUnlockTitle')} onClick={()=>void confirmReconcile(false)}>{confirmReconcilePending?t('sessionStatus.confirmingEllipsis'):t('header.confirmReconcile')}</button>}
      {needsReconcile && <button disabled={reconcilePending || reconcileRequested} onClick={()=>void reconcileHistory()}>{reconcilePending?t('sessionStatus.requestingReconcile'):t('header.reconcileHistory')}</button>}
      {showRunScheduledNow && <button disabled={runningScheduledNow} onClick={()=>void onRunScheduledNow!(taskWait!.taskId, taskWait!.decisionKey)}>{runningScheduledNow?t('sessionStatus.startingEllipsis'):t('sessionStatus.checkNow')}</button>}
      {['running','waiting'].includes(control.kind) && <button disabled={!stopAllowed} title={currentCapability(current,'interrupt').reason || t('sessionStatus.pauseLaneTitle')} onClick={onStop}>{t('header.stopLane')}</button>}
      {((!needsReconcile && !['terminal','running','ready','syncing','historical'].includes(control.kind) && canResume) || showTaskWaitContinue) && <button disabled={resuming} title={resumeReason || currentCapability(current,'resume').reason} onClick={onResume}>{resuming?t('activity.continuingEllipsis'):t('activity.continueLabel')}</button>}
      {!control.ownerRequired &&
        control.laneView?.blockingIncomingWork?.fromConversationId &&
        onOpenChat && (
          <button
            type="button"
            onClick={() => onOpenChat(control.laneView!.blockingIncomingWork!.fromConversationId!)}
          >
            {t('indicator.openParent', { name: control.laneView.blockingIncomingWork.fromEntity || t('indicator.parentFallback') })}
          </button>
        )}
      {control.ownerRequired && <button title={current?.attention?.waitKind==='owner_question'?t('sessionStatus.openQuestionTitle'):t('sessionStatus.openTaskTitle')} onClick={()=>current?.attention?.waitKind==='owner_question'?onQuestion():onTasks()}>{t('sessionStatus.replyAction')}</button>}
      <button ref={trigger} className="session-status-button" aria-haspopup="dialog" title={t('sessionStatus.detailsTitle')} data-current-session-revision={current?.revision} onClick={()=>setOpen(true)}>{t('sessionStatus.detailsAction')}</button>
    </div>
    {onDismissBanner && <button type="button" className="control-dismiss" aria-label={t('sessionStatus.dismissAria')} title={t('sessionStatus.dismissTitle')} onClick={onDismissBanner}><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>}
  </section>}
    {open && createPortal(<dialog ref={dialog} className="run-session-dialog status-dialog" aria-label={t('sessionStatus.dialogAria')} onKeyDown={containModalTab} onCancel={close} onClick={e=>{if(e.target===e.currentTarget)close();}}>
      <div className="run-session-dialog-heading">
        <div className="run-session-dialog-title">
          <strong><bdi>{chat.title}</bdi></strong>
          <span className={'session-state-label status-pill kind-' + (control.workerOnly ? 'running' : control.kind)} role="status">{label}</span>
        </div>
        <button aria-label={t('indicator.closeStatusAria')} onClick={close}>×</button>
      </div>
      <div className="status-dialog-body">
        {!control.workerOnly && <p className="status-summary">{summaryText}</p>}
        {chat.activeWorkers && <WorkerActivityCard value={chat.activeWorkers}/>}
        {chat.activeAudit && <p className="audit-active-card">{t('sessions.auditModel', {model:chat.activeAudit.modelLabel})}</p>}
        <div className="status-facts-grid">
          <div className="status-fact">
            <span className="status-fact-label">{t('sessionStatus.factTask')}</span>
            <span className="status-fact-value">{activeTaskTitle}</span>
          </div>
          <div className="status-fact">
            <span className="status-fact-label">{t('sessionStatus.factTaskMode')}</span>
            <span className="status-fact-value" title={mode.hint}>{mode.label}</span>
          </div>
          <div className="status-fact">
            <span className="status-fact-label">{t('sessionStatus.factStatus')}</span>
            <span className="status-fact-value">{runSummary}</span>
            {control.laneView?.runState === 'waiting_children' && !!control.laneView.childrenProgress?.unknown &&
              <small>{t('sessionStatus.needCheckCount', { count: control.laneView.childrenProgress.unknown })}</small>}
          </div>
          <div className="status-fact">
            <span className="status-fact-label">{t('sessionStatus.factExecutor')}</span>
            <span className="status-fact-value bidi-ltr">{executorSummary}</span>
          </div>
          {control.laneView?.delegation?.runOrigin && (
            <div className="status-fact">
              <span className="status-fact-label">{t('indicator.runOriginLabel')}</span>
              <span className="status-fact-value">
                {control.laneView.delegation.runOrigin.kind === 'colleague'
                  ? t('sessionStatus.byDelegationFrom', { from: control.laneView.delegation.runOrigin.fromEntity || t('tree.colleagueFallback') })
                  : t('sessionStatus.startedByYou')}
              </span>
              {control.laneView.delegation.runOrigin.kind === 'colleague' &&
                control.laneView.delegation.runOrigin.fromConversationId &&
                onOpenChat && (
                  <button
                    type="button"
                    onClick={() => {
                      close();
                      onOpenChat(control.laneView!.delegation!.runOrigin!.fromConversationId!);
                    }}
                  >
                    {t('indicator.openParent', { name: control.laneView.delegation.runOrigin.fromEntity || t('indicator.parentFallback') })} <span className="rtl-flip" aria-hidden="true">→</span>
                  </button>
                )}
            </div>
          )}
        </div>
        {(current?.attention?.waitingFor || control.laneView?.delegation?.waitingOn) && (
          <WaitingLanes
            waitingFor={
              current?.attention?.waitingFor ||
              (control.laneView?.delegation?.waitingOn
                ? {
                    taskId: control.laneView.delegation.waitingOn.taskId,
                    summary: {
                      completedCount: control.laneView.delegation.waitingOn.completed,
                      activeCount: control.laneView.delegation.waitingOn.active,
                      totalCount: control.laneView.delegation.waitingOn.total,
                      unknownCount: control.laneView.delegation.waitingOn.unknown,
                    },
                    lanes: control.laneView.delegation.waitingOn.lanes,
                  }
                : undefined)
            }
            expected={control.laneView?.runState === 'waiting_children'}
            onOpenChat={onOpenChat ? (id) => { close(); onOpenChat(id); } : undefined}
          />
        )}
        {hasAttention && (
          <section className={'status-attention-card' + (control.kind==='help' ? ' severity-help' : '')} aria-label={t('activity.needsAttention')}>
            <h4>{t('activity.needsAttention')}</h4>
            {ownerReconcileConfirm?.detail && <p className="status-attention-item"><strong>{t('sessionStatus.stopReasonHeading')}</strong> · {ownerReconcileConfirm.detail}</p>}
            {meaningfulBlockers.map((b:any)=><p className="status-attention-item" key={b.code+':'+b.targetId}><strong>{b.title}</strong>{b.reason && b.reason!==summaryText ? ' · ' + b.reason : ''}</p>)}
            {chat.status==='waiting_owner' && !control.ownerRequired && !canConfirmReconcile && <p className="status-attention-item">{t('sessionStatus.waitingNoQuestion')}</p>}
          </section>
        )}
        {confirmReconcileError && <p role="alert">{confirmReconcileError}</p>}
        {error && <p role="alert">{error}</p>}
        {control.kind!=='terminal' && <SessionPermissions key={current?.controlRevision} permissions={data?.permissions || []} controlRevision={current?.controlRevision} chatId={chat.id} post={post} onObserved={check}/>}
        {taskItems.length > 1 && (
          <details className="status-disclosure">
            <summary>{t('sessionStatus.savedTasksSummary', { count: fmt.number(taskItems.length) })}</summary>
            <div className="status-disclosure-content">
              {taskItems.map((item:any)=><p key={item.id}><strong>{item.title || t('main.taskFallback')}</strong>{item.reason?' · '+item.reason:''}</p>)}
            </div>
          </details>
        )}
        <details className="status-disclosure run-session-technical">
          <summary>{t('sessionStatus.historyTechSummary')}</summary>
          <div className="status-disclosure-content">
            <p>{historyCoverageText(current?.history, i18n)}</p>
            {current?.capabilities.send.reason && <p>{current.capabilities.send.reason}</p>}
            <p>{t('sessionStatus.uiVersionPrefix')} <code dir="ltr">{uiBuildId}</code></p>
          </div>
        </details>
      </div>
      <div className="status-dialog-footer">
        {confirm ? (
          <div className="run-transfer-confirm">
            <p>{t('sessionStatus.confirmResumeQueue')}</p>
            <button className="primary" disabled={!canResume || resuming} onClick={()=>{close();onResume();}}>{t('activity.continueLabel')}</button>
            <button onClick={()=>setConfirm(false)}>{t('common.cancel')}</button>
          </div>
        ) : (
          <div className="run-session-actions">
            {canConfirmReconcile && <button className="primary" disabled={confirmReconcilePending} title={t('sessionStatus.confirmUnlockTitle')} onClick={()=>void confirmReconcile(true)}>{confirmReconcilePending?t('sessionStatus.confirmingEllipsis'):t('header.confirmReconcile')}</button>}
            <button disabled={busy} onClick={()=>void check()}>{busy?t('sessionStatus.checkingEllipsis'):t('sessionStatus.refreshStatus')}</button>
            <button onClick={()=>{close();onTasks();}}>{t('sessionStatus.openTaskAction')}</button>
            {stopAllowed && control.kind==='running' && <button onClick={()=>{close();onStop();}}>{t('header.stopLane')}</button>}
            {canResume && <button onClick={()=>setConfirm(true)}>{t('sessionStatus.continueEllipsisBtn')}</button>}
            {control.ownerRequired && <button className="primary" onClick={()=>{close();current?.attention?.waitKind==='owner_question'?onQuestion():onTasks();}}>{t('sessionStatus.openDecisionRequest')}</button>}
          </div>
        )}
      </div>
    </dialog>,document.body)}
  </>;
}
