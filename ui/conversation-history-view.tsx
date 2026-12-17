import React,{useEffect,useRef,useState} from 'react';
import {ChatMarkdown} from './chat-markdown';
import {ResultSeen} from './result-seen';
import {useI18n} from './i18n/index.ts';

export function SavedHistoryBody({item,project}:{item:any;project?:string}) {
  const { t } = useI18n();
  return <><ChatMarkdown text={item.text || ''} userText={item.role==='user'} project={project}/>
    {item.payloadURL && <a href={item.payloadURL} target="_blank" rel="noreferrer">{t('historyView.fullPayloadLink')}</a>}
    {item.projection?.status==='partial' && <p className="muted">{t('historyView.partialNote')}</p>}</>;
}

/** Shared saved-source scope for messages, finals, progress and real files. */
export function ConversationHistoryView({chat,view,task='',api,onContext,insights=[],post}:{chat:string;view:'messages'|'results'|'files'|'progress';task?:string;api:any;onContext?:(text:string)=>void;insights?:any[];post?:any}) {
  const { fmt, t } = useI18n();
  const [data,setData]=useState<any>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const identity=chat+':'+view+':'+task,active=useRef(identity);active.current=identity;
  const route=(cursor='')=>'/conversations/'+chat+'/history-view?'+new URLSearchParams({view,task,limit:'50',...(cursor?{cursor}:{})});
  useEffect(()=>{const controller=new AbortController();setData(null);setError('');setBusy(true);void api(route(),{signal:controller.signal}).then((value:any)=>{if(!controller.signal.aborted)setData(value);}).catch((e:any)=>{if(!controller.signal.aborted)setError(e.message);}).finally(()=>{if(!controller.signal.aborted)setBusy(false);});return()=>controller.abort();},[identity]);
  async function older(){if(!data?.nextCursor || busy)return;setBusy(true);try{const value=await api(route(data.nextCursor));if(active.current===identity)setData((old:any)=>({...value,items:[...value.items,...old.items]}));}catch(e:any){if(active.current===identity)setError(e.message);}finally{if(active.current===identity)setBusy(false);}}
  const limits=data?.scope?.limitations || [];
  const items=Array.isArray(data?.items) ? data.items : [];
  return <section className="conversation-history-view" aria-label={{messages:t('historyView.ariaMessages'),results:t('historyView.ariaResults'),files:t('historyView.ariaFiles'),progress:t('historyView.ariaProgress')}[view]}>
    {!data && busy && <p role="status">{t('historyView.loading')}</p>}{error && <p role="alert">{error}</p>}
    {data && <><p className="panel-purpose">{view==='results'?t('historyView.purposeResults'):view==='files'?t('historyView.purposeFiles'):t('historyView.purposeMessages')}</p>
      {!!limits.length && <details><summary>{t('historyView.partialSummary')}</summary><p>{task?t('historyView.taskFilterNote'):''}{data.scope.nativeCoverage==='unavailable' || data.scope.nativeCoverage==='ambiguous'?t('historyView.nativeUnconfirmed'):t('historyView.availableSourcesOnly')}</p><pre>{limits.join('\n')}</pre></details>}
      {data.hasMore && <button disabled={busy} onClick={()=>void older()}>{busy?t('common.loading'):t('historyView.earlierEntries')}</button>}
      {!items.length && <p>{limits.length?t('historyView.emptyPartial'):t('historyView.emptyArea')}</p>}
      {items.map((item:any)=>view==='files'?<article className="result-card" key={item.id} data-file-id={item.id}>
        {item.unavailable?<strong>{t('historyView.fileUnavailable',{name:item.name})}</strong>:<a href={item.url} target="_blank" rel="noreferrer">{item.name}</a>}
        <p>{item.publication==='published'?t('progress.publishedByAssistant'):t('progress.attachment')} · <span dir="ltr">{fmt.dateTime(item.createdAt,'dateTime','')}</span></p>
      </article>:<article className="result-card" key={item.id} data-message-id={item.id}>
        <small>{item.semanticKind==='result'?t('progress.completedAnswer'):item.semanticKind==='progress'?t('progress.workProgress'):item.role==='user'?t('common.you'):t('progress.message')} · <span dir="ltr">{fmt.dateTime(item.createdAt,'dateTime','')}</span></small>
        <SavedHistoryBody item={item} project={data.scope.project}/>
        {post && item.semanticKind==='result' && <ResultSeen post={post} item={insights.find((i:any)=>i.kind==='result' && (i.messageId===item.id || item.canonicalRef && i.canonicalRef?.namespace===item.canonicalRef.namespace && i.canonicalRef?.id===item.canonicalRef.id && i.canonicalRef?.version===item.canonicalRef.version))}/>}
        {onContext && <button onClick={()=>onContext(item.text || '')}>{t('historyView.addToDraft')}</button>}
        <details><summary>{t('historyView.sourceSummary')}</summary><p>{item.source==='canonical_history'?t('historyView.sourceTerminal'):t('historyView.sourceWebLog')}</p><code>{item.id}</code>{item.sourceURL && <p><a href={item.sourceURL} target="_blank" rel="noreferrer">{t('historyView.exactSourceLink')}</a></p>}</details>
      </article>)}
    </>}
  </section>;
}
