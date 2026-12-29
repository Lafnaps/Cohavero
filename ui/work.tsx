import { createPortal } from "react-dom";
import React, { useEffect, useRef, useState } from "react";
import {FileLink} from './file-preview';
import {EntityTreePicker} from './entity-tree-picker';
import {browserStorage} from './local-store';
import {sameWorkInspection,type WorkInspectionEligibility} from './connection';
import {currentWorkInspection,getResumeInspectionUnknown} from './activity-state';
import {validActivity} from './attention-state';
import {formatProjectName,formatWorkAddress,ResumeBlockerFeedback,WorkButton} from './work-controls';
import {getActiveI18n, isImeComposing, useI18n, type CoreMessageKey, type I18nContextValue} from './i18n/index.ts';
export {formatProjectName,formatWorkAddress,ResumeBlockerFeedback,WorkButton};

const workStateKeys: Record<string, CoreMessageKey> = {
  queued: 'work.state.queued',
  dispatched: 'work.state.dispatched',
  running: 'work.state.running',
  waiting_children: 'work.state.waiting_children',
  waiting_owner: 'work.state.waiting_owner',
  uncertain: 'work.state.uncertain',
  completed: 'work.state.completed',
  cancelled: 'work.state.cancelled',
};

function workStateLabel(status: string, t: I18nContextValue['t']): string {
  const key = workStateKeys[status];
  return key ? t(key) : '';
}

type WorkRead={state:'ready';blocker:WorkInspectionEligibility;work:any}|{state:'changed';reason:string;blocker?:WorkInspectionEligibility}|{state:'clear';reason:string;chat:any};
// Three bounded GETs, no POST/callback capable of changing execution. A changed
// observation requires a new explicit read, never a speculative target or resume.
export async function readBlockingWork(api:(url:string)=>Promise<any>,chat:any,expected?:WorkInspectionEligibility,t:I18nContextValue['t']=getActiveI18n().t):Promise<WorkRead> {
  const route='/conversations/'+encodeURIComponent(chat.id)+'?view=chat&window=bounded&direction=tail';
  const fresh=(await api(route))?.conversation;
  if(fresh?.id!==chat.id || fresh.nativeId!==chat.nativeId)return {state:'changed',reason:getResumeInspectionUnknown()};
  if(validActivity(fresh,fresh.activity) && fresh.activity.incomingEligibility?.allowed===true)return {state:'clear',chat:fresh,
    reason:t('work.blockerCleared')};
  const b=currentWorkInspection(fresh);
  if(!b)return {state:'changed',reason:validActivity(fresh,fresh.activity)?.incomingEligibility?.reason || getResumeInspectionUnknown()};
  if(!expected || !sameWorkInspection(expected,b))return {state:'changed',blocker:b,
    reason:t('work.blockerUpdated')};
  if(typeof fresh.project!=='string' || !fresh.project || typeof fresh.entity!=='string' || !fresh.entity)
    return {state:'changed',reason:getResumeInspectionUnknown()};
  const result=await api('/workspace?entity='+encodeURIComponent(fresh.project+'/'+fresh.entity));
  const matches=Array.isArray(result?.work)?result.work.filter((w:any)=>w.id===b.action.workId):[];
  const work=matches.length===1?matches[0]:null;
  if(!work || work.conversationId!==fresh.id || work.origin==='chat' || !Number.isSafeInteger(work.updatedAt) || String(work.updatedAt)!==b.action.workRevision)
    return {state:'changed',reason:t('work.blockerMissingOrChanged')};
  const confirmed=(await api(route))?.conversation,next=currentWorkInspection(confirmed);
  if(!next || !sameWorkInspection(b,next))return {state:'changed',reason:t('work.stateChangedDuringRead')};
  return {state:'ready',blocker:b,work};
}

export function WorkInspection({chat,expected,api,onClose,onObserved}:{chat:any;expected?:WorkInspectionEligibility;api:(url:string)=>Promise<any>;onClose:()=>void;onObserved?:(chat:any)=>void}) {
  const {t} = useI18n();
  const [request,setRequest]=useState<{blocker?:WorkInspectionEligibility;serial:number}>({blocker:expected,serial:0});
  const [read,setRead]=useState<WorkRead|null>(null),[error,setError]=useState('');
  const dialog=useRef<HTMLDivElement>(null),close=useRef(onClose);close.current=onClose;
  const current=currentWorkInspection(chat),identity=JSON.stringify([chat.id,chat.nativeId,chat.ownerStop?.revision,current]);
  useEffect(()=>{
    let active=true;setRead(null);setError('');
    void readBlockingWork(api,chat,request.blocker,t).then(r=>{if(active){setRead(r);if(r.state==='clear')onObserved?.(r.chat);}}).catch(e=>{if(active)setError(e.message || getResumeInspectionUnknown());});
    return ()=>{active=false;};
  },[identity,request]);
  useEffect(()=>{
    const previous=document.activeElement as HTMLElement|null;
    const selection=previous instanceof HTMLTextAreaElement?{start:previous.selectionStart,end:previous.selectionEnd,direction:previous.selectionDirection}:null;
    dialog.current?.querySelector<HTMLButtonElement>('button')?.focus({preventScroll:true});
    const key=(e:KeyboardEvent)=>{
      if(e.key==='Escape' && !isImeComposing(e)){e.preventDefault();close.current();}
      if(e.key==='Tab'){
        const all=[...dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),summary,a[href]') || []].filter(n=>n.getClientRects().length);
        const first=all[0],last=all.at(-1);
        if(e.shiftKey && (document.activeElement===first || !dialog.current?.contains(document.activeElement))){e.preventDefault();last?.focus();}
        else if(!e.shiftKey && (document.activeElement===last || !dialog.current?.contains(document.activeElement))){e.preventDefault();first?.focus();}
      }
    };
    window.addEventListener('keydown',key);
    return ()=>{window.removeEventListener('keydown',key);if(previous?.isConnected){previous.focus({preventScroll:true});if(selection && previous instanceof HTMLTextAreaElement)previous.setSelectionRange(selection.start,selection.end,selection.direction);}};
  },[]);
  return createPortal(<div className="work-overlay" onClick={onClose}>
    <div ref={dialog} className="work-dialog" role="dialog" aria-modal="true" aria-label={t('work.inspectionAria')} onClick={e=>e.stopPropagation()}>
      <div className="work-dialog-head"><strong>{t('work.inspectionHeading')}</strong><button onClick={onClose}>{t('common.close')}</button></div>
      <section className="work-board">
        <p>{t('work.inspectionReadOnlyNote')}</p>
        {!read && !error && <p role="status">{t('work.checkingDetails')}</p>}
        {error && <p role="alert">{error}</p>}
        {read?.state==='changed' && <p role="status">{read.reason}</p>}
        {read?.state==='clear' && <p role="status">{read.reason}</p>}
        {(error || read?.state==='changed') && <button onClick={()=>setRequest(r=>({blocker:read?.state==='changed'?read.blocker:r.blocker,serial:r.serial+1}))}>
          {read?.state==='changed' && read.blocker?t('work.openCurrentWork'):t('work.refreshDetails')}</button>}
        {read?.state==='ready' && <article>
          <p>{read.blocker.reason}</p>
          <h3>{t('work.previousWorkHeading')}</h3>
          <p style={{whiteSpace:'pre-wrap'}}>{typeof read.work.text==='string'?read.work.text:t('work.textUnavailable')}</p>
          <p>{read.work.status==='uncertain'?t('work.outcomeNeedsCheck'):read.work.status==='waiting_owner'?t('work.waitingContinuation'):workStateLabel(read.work.status, t) || t('work.stateNeedsCheck')}</p>
          {typeof read.work.reason==='string' && <p style={{whiteSpace:'pre-wrap'}}>{read.work.reason}</p>}
          <details><summary>{t('work.detailsSummary')}</summary><p>{t('work.idLabel',{id:read.work.id})}</p>
            {typeof read.work.report?.summary==='string' && <p style={{whiteSpace:'pre-wrap'}}>{read.work.report.summary}</p>}
          </details>
        </article>}
      </section>
    </div>
  </div>,document.body);
}
export function workResumePermission(
  work: any,
  entities: readonly any[] = [],
  t: I18nContextValue['t'] = getActiveI18n().t,
): { canResume: boolean; reason: string } {
  if (work?.overrideActions && typeof work.overrideActions.canResume === "boolean") {
    return {
      canResume: work.overrideActions.canResume,
      reason: String(work.overrideActions.resumeReason || ""),
    };
  }
  const match = entities.find(
    (e: any) =>
      (work?.conversationId && e?.currentSession?.identity?.conversationId === work.conversationId) ||
      (work?.to && e?.id === work.to) ||
      (work?.toLabel && e?.project && e?.entity && `${e.project}/${e.entity}` === work.toLabel),
  );
  const blocking = match?.currentSession?.laneView?.blockingIncomingWork;
  if (blocking && blocking.id === work?.id && blocking.overrideActions) {
    return {
      canResume: Boolean(blocking.overrideActions.canResume),
      reason: String(blocking.overrideActions.resumeReason || ""),
    };
  }
  if (match?.currentSession?.laneView?.paused) {
    return {
      canResume: false,
      reason: t('work.pausedByOwner'),
    };
  }
  return { canResume: true, reason: "" };
}

export function WorkBoard({
  api,
  post,
  project = "",
  entity = "",
  projects = [],
  entities = [],
  onChat,
  compact = false,
}: any) {
  const { t, fmt, dir } = useI18n();
  const projectNames = new Map<string, string>(
    (projects || []).map((p: any) => [p.id, p.name?.trim() || p.id]),
  );
  const [data, setData] = useState<any>({ entities: [], work: [] }),
    [autoDispatch, setAutoDispatch] = useState<{ enabled: boolean; since?: number } | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [to, setTo] = useState(project && entity ? project + "/" + entity : ""),
    [text, setText] = useState(""),
    [filter, setFilter] = useState("active"),
    [resolution, setResolution] = useState("");
  const [reopening, setReopening] = useState("");
  const [projectFilter, setProjectFilter] = useState(project);
  const identity = project + "/" + entity,
    current = useRef(identity);
  current.current = identity;
  const intent = useRef<{ to: string; text: string; key: string; kind: "task" } | null>(null);
  const draftKey = "aw-work-intent:" + identity;
  function restoreDraft() {
    const listed = browserStorage.listKeys(draftKey + ":");
    const key = [...listed.keys].sort()[0];
    if (!key) return;
    const saved = browserStorage.getItem(key);
    if (saved === null) return;
    try {
      const draft = JSON.parse(saved);
      if (typeof draft?.to !== "string" || typeof draft.text !== "string" ||
          typeof draft.key !== "string" || !draft.key || key !== draftKey + ":" + draft.key ||
          draft.kind !== "task") {
        throw Error(t('work.verifyPriorSendFirst'));
      }
      intent.current = draft;
      setTo(draft.to);
      setText(draft.text);
    } catch (e) {
      setError(t('work.restoreDraftFailed', { error: e instanceof Error ? e.message : String(e) }));
    }
  }
  const route =
    "/workspace" + (entity ? "?entity=" + encodeURIComponent(identity) : "");
  const reload = async () => {
    const expected = current.current;
    const result = await api(route);
    if (current.current === expected) setData(result);
  };
  useEffect(() => {
    let mounted = true,
      pending = false;
    setData({ entities: [], work: [] });
    setError("");
    setBusy(false);
    setTo(entity ? identity : "");
    setText("");
    intent.current = null;
    restoreDraft();
    const read = async () => {
      if (pending) return;
      pending = true;
      try {
        const [d, disp] = await Promise.all([
          api(route),
          compact ? Promise.resolve(null) : api("/dispatcher").catch(() => null),
        ]);
        if (mounted) {
          setData(d);
          if (disp?.autoDispatch && typeof disp.autoDispatch.enabled === "boolean") {
            setAutoDispatch(disp.autoDispatch);
          }
        }
      } catch (e: any) {
        if (mounted) setError(e.message);
      } finally {
        pending = false;
      }
    };
    void read();
    const timer = setInterval(read, 3000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [identity]);
  async function send() {
    if (busy || !to || !text.trim()) return;
    setBusy(true);
    setError("");
    const expected = current.current;
    try {
      const createdFreshIntent = !intent.current;
      intent.current ??= {
        to,
        text: text.trim(),
        key: crypto.randomUUID(),
        kind: "task",
      };
      if (intent.current.to !== to || intent.current.text !== text.trim())
        throw Error(t('work.verifyPriorSendFirst'));
      // Persist the exact intent before every POST, including retries after lost ACK.
      const sending = intent.current,
        recordKey = draftKey + ":" + sending.key;
      if (!browserStorage.trySetItem(recordKey, JSON.stringify(sending))) {
        if (createdFreshIntent) intent.current = null;
        throw Error(t('app.storageWarning'));
      }
      await post("/workspace/send", sending);
      browserStorage.removeItem(recordKey);
      if (current.current === expected && intent.current?.key === sending.key) {
        intent.current = null;
        setText("");
        restoreDraft();
        await reload();
      }
    } catch (e: any) {
      if (current.current === expected) {
        if (e.notAccepted && intent.current) {
          browserStorage.removeItem(draftKey + ":" + intent.current.key);
          intent.current = null;
        }
        setError(e.message);
      }
    } finally {
      if (current.current === expected) setBusy(false);
    }
  }
  async function act(w: any, action: string) {
    if (action === "resume") {
      const perm = workResumePermission(w, data.entities, t);
      if (!perm.canResume) {
        setError(perm.reason || t('composer.resumeUnavailable'));
        return;
      }
    }
    setBusy(true);
    setError("");
    const expected = current.current;
    try {
      const payload =
        action === "resume"
          ? {
              resolution,
              ...(w.conversationId ? { expectedConversationId: w.conversationId } : {}),
              ...(Number.isSafeInteger(w.updatedAt)
                ? {
                    expected: {
                      updatedAt: w.updatedAt,
                      key: w.key,
                      root: w.root,
                      reportStatus: w.report?.status || "",
                      reportMessageId: w.report?.messageId || "",
                      nextStep: w.report?.nextStep || "",
                    },
                  }
                : {}),
            }
          : { resolution };
      await post(`/workspace/work/${w.id}/${action}`, payload);
      if (current.current === expected) {
        setReopening("");
        setResolution("");
        await reload();
      }
    } catch (e: any) {
      if (current.current === expected) {
        setError(e.message);
        if (
          [
            "STOPPED",
            "BUSY",
            "INCOMING_WORK_CHANGED",
            "HISTORICAL_CONVERSATION",
            "EXTERNAL_SESSION_ACTIVE",
            "NEEDS_RECOVERY",
          ].includes(e?.code)
        ) {
          void reload();
        }
      }
    } finally {
      if (current.current === expected) setBusy(false);
    }
  }
  async function toggleAutoDispatch(enabled: boolean) {
    setBusy(true);
    setError("");
    const expected = current.current;
    try {
      const updated = await post("/dispatcher/auto-dispatch", { enabled });
      if (current.current === expected && updated) {
        setAutoDispatch(updated);
      }
    } catch (e: any) {
      if (current.current === expected) setError(e.message);
    } finally {
      if (current.current === expected) setBusy(false);
    }
  }
  const allEntities = [
    ...(Array.isArray(entities) ? entities : []),
    ...(Array.isArray(data.entities) ? data.entities : []),
  ];
  const work = data.work
    .filter(
      (w: any) =>
        (!projectFilter ||
          w.toLabel?.startsWith(projectFilter + "/") ||
          w.fromLabel?.startsWith(projectFilter + "/")) &&
        (filter === "all" ||
          (filter === "attention"
            ? ["waiting_owner", "uncertain"].includes(w.status)
            : !["completed", "cancelled"].includes(w.status))),
    )
    .slice()
    .reverse();
  return (
    <section
      className={"work-board" + (compact ? " compact" : "")}
      aria-label={t('work.boardAria')}
    >
      {(error || data.error) && <p role="alert">{error || data.error}</p>}
      {!compact && (
        <div className="work-controls">
          <label>
            {t('projects.projectFallback')}{" "}
            <select
              aria-label={t('projects.projectFallback')}
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
            >
              <option value="">{t('work.allProjects')}</option>
              {[...new Set<string>(data.entities.map((e: any) => e.project))]
                .sort((a, b) =>
                  (projectNames.get(a) || a).localeCompare(projectNames.get(b) || b, fmt.intlLocale),
                )
                .map((p) => (
                  <option key={p} value={p}>{projectNames.get(p) || p}</option>
                ))}
            </select>
          </label>
          {projectFilter && (
            <label>
              {t('work.projectLaunchLabel')}{" "}
              <select
                aria-label={t('work.projectLaunchLabel')}
                disabled={busy}
                value={
                  data.entities.find((e: any) => e.project === projectFilter)
                    ?.projectMode || "auto"
                }
                onChange={async (e) => {
                  setBusy(true);
                  try {
                    await post("/workspace/project-policy", {
                      project: projectFilter,
                      mode: e.target.value,
                    });
                    await reload();
                  } catch (err: any) {
                    setError(err.message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <option value="auto">{t('work.projectModeAuto')}</option>
                <option value="paused">{t('work.projectModePaused')}</option>
              </select>
            </label>
          )}
          {autoDispatch && (
            <label className="auto-dispatch-toggle">
              <input
                type="checkbox"
                disabled={busy}
                checked={!!autoDispatch.enabled}
                onChange={(e) => void toggleAutoDispatch(e.target.checked)}
              />
              <span>{t('work.autoDispatchToggle')}</span>
            </label>
          )}
        </div>
      )}
      <div className="work-controls">
        <label>
          {t('work.showLabel')}{" "}
          <select
            aria-label={t('work.showLabel')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="active">{t('work.filterActive')}</option>
            <option value="attention">{t('work.filterAttention')}</option>
            <option value="all">{t('work.filterAll')}</option>
          </select>
        </label>
        <span>{fmt.number(work.length)}</span>
      </div>
      {work.map((w: any) => {
        const resumePerm = workResumePermission(w, data.entities, t);
        return (
        <article className="work-item" key={w.id}>
          <div>
            <strong>
              <bdi>{formatWorkAddress(w.fromLabel, projects, allEntities)}</bdi>{" "}
              <span aria-hidden="true">{dir === 'rtl' ? '←' : '→'}</span>{" "}
              <bdi>{formatWorkAddress(w.toLabel, projects, allEntities)}</bdi>
            </strong>
            <span className={"work-state " + w.status}>
              {workStateLabel(w.status, t) || w.status}
            </span>
          </div>
          <p>{w.text}</p>
          <small>{w.reason}</small>
          {(w.parent || w.children?.length > 0) && (
            <small>
              {w.parent ? t('work.linkedTaskPrefix') : ""}
              {t('work.childAssignmentsCount', { count: fmt.number(w.children?.length || 0) })}
            </small>
          )}
          {w.result && (
            <details>
              <summary>{t('work.resultSummary')}</summary>
              <p>{w.result}</p>
              {w.resultAttachments?.map((id: string) => (
                <FileLink key={id} file={{id}}>{t('work.openResultLink')}</FileLink>
              ))}
            </details>
          )}
          <div className="work-actions">
            {w.conversationId && (
              <button onClick={() => onChat(w.conversationId)}>
                {t('projects.openChatBtn')}
              </button>
            )}
            {["queued", "dispatched", "waiting_owner", "uncertain"].includes(w.status) && (
              <button disabled={busy} onClick={() => void act(w, "cancel")}>
                {t('work.cancelAssignment')}
              </button>
            )}
            {w.status === "running" && w.canCloseStale && (
              <button disabled={busy} onClick={() => void act(w, "cancel")}>
                {t('work.closeStale')}
              </button>
            )}
            {["waiting_owner", "uncertain"].includes(w.status) && (
              <button
                disabled={busy || !resumePerm.canResume}
                title={!resumePerm.canResume ? resumePerm.reason : undefined}
                onClick={() => {
                  if (!resumePerm.canResume) return;
                  setReopening(w.id);
                  setResolution("");
                }}
              >
                {t('work.resumeAfterCheck')}
              </button>
            )}
          </div>
          {["waiting_owner", "uncertain"].includes(w.status) &&
            !resumePerm.canResume &&
            resumePerm.reason && (
              <p className="muted" role="status">
                {resumePerm.reason}
              </p>
            )}
          {reopening === w.id && (
            <div className="work-resolution">
              <label>
                {t('work.resolutionLabel')}
                <textarea
                  value={resolution}
                  onChange={(e) => setResolution(e.target.value)}
                />
              </label>
              <button
                disabled={busy || !resolution.trim() || !resumePerm.canResume}
                title={!resumePerm.canResume ? resumePerm.reason : undefined}
                onClick={() => void act(w, "resume")}
              >
                {t('work.sendResolution')}
              </button>
            </div>
          )}
        </article>
        );
      })}
      {!work.length && <p className="muted">{t('work.emptyList')}</p>}
      <details className="work-compose">
        <summary>{t('work.composeSummary')}</summary>
        <label>
          {t('work.recipientLabel')}
          <EntityTreePicker
            value={to}
            onChange={setTo}
            projects={projects}
            entities={data.entities.filter((e: any) => e.present)}
            emptyOption={{ label: t('pickerTree.selectEntity'), clearable: false }}
            title={t('work.recipientDialogTitle')}
            ariaLabel={t('work.recipientLabel')}
            disabled={busy || !!intent.current}
          />
        </label>
        <label>
          {t('work.taskAndOutcomeLabel')}
          <textarea
            maxLength={64000}
            value={text}
            disabled={busy || !!intent.current}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <button
          disabled={busy || !to || !text.trim()}
          onClick={() => void send()}
        >
          {intent.current
            ? t('work.retrySend')
            : t('work.sendAssignment')}
        </button>
        {intent.current && (
          <p className="muted">
            {t('work.pendingAckNote')}
          </p>
        )}
      </details>
    </section>
  );
}
