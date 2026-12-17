import React,{useEffect,useRef,useState} from 'react';
import {SavedHistoryBody} from './conversation-history-view';
import {localCalendarBounds} from './interface-state';
import {SearchMessageSource} from "./search-source";
import {isImeComposing, useI18n} from "./i18n/index.ts";
export {SearchMessageSource} from "./search-source";
export function HistorySearch({api,projects,onOpen,onClose,hidden=false}:any) {
  const { fmt, t } = useI18n();
  const [query,setQuery]=useState(''),[project,setProject]=useState(''),[entity,setEntity]=useState(''),[kind,setKind]=useState(''),[after,setAfter]=useState(''),[before,setBefore]=useState('');
  const [data,setData]=useState<any>({items:[]}),[error,setError]=useState(''),[loading,setLoading]=useState(false),[more,setMore]=useState(false);
  const generation=useRef(0),box=useRef<HTMLDivElement>(null),savedScroll=useRef(0),opener=useRef<HTMLElement|null>(null);
  const triggerEl=useRef<HTMLElement|null>(null);
  const modal=useRef<HTMLElement>(null);
  useEffect(()=>{
    triggerEl.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    return()=>{
      const el=triggerEl.current;
      if(el?.isConnected)requestAnimationFrame(()=>{if(el.isConnected)el.focus({preventScroll:true});});
    };
  },[]);
  function closeSearch(){
    const el=triggerEl.current;
    onClose();
    if(el?.isConnected)requestAnimationFrame(()=>{if(el.isConnected)el.focus({preventScroll:true});});
  }
  useEffect(()=>{if(hidden)return;const key=(e:KeyboardEvent)=>{if(e.key!=='Tab')return;const nodes=[...modal.current!.querySelectorAll<HTMLElement>('button,input,select,a[href],[tabindex="0"]')].filter(n=>!n.hasAttribute('disabled') && !!n.getClientRects().length);if(!nodes.length)return;const first=nodes[0],last=nodes.at(-1)!;if(e.shiftKey && (document.activeElement===first || !modal.current?.contains(document.activeElement))){e.preventDefault();last.focus();}else if(!e.shiftKey && (document.activeElement===last || !modal.current?.contains(document.activeElement))){e.preventDefault();first.focus();}};document.addEventListener('keydown',key);return()=>document.removeEventListener('keydown',key);},[hidden]);
  const params=()=>new URLSearchParams({q:query,project,entity,kind,...localCalendarBounds(after,before)});
  const name=(id:string)=>projects.find((p:any)=>p.id===id)?.name || id || t('search.personalChat');
  useEffect(()=>{const abort=new AbortController(),version=++generation.current;setLoading(true);setError('');
    const timer=setTimeout(()=>{void api('/search?'+params(),{signal:abort.signal}).then((value:any)=>{if(version===generation.current){setData(value);if(box.current)box.current.scrollTop=0;}}).catch((e:any)=>{if(!abort.signal.aborted)setError(e.message);}).finally(()=>{if(version===generation.current)setLoading(false);});},200);
    return()=>{abort.abort();clearTimeout(timer);};
  },[query,project,entity,kind,after,before]);
  useEffect(()=>{if(!hidden){if(box.current)box.current.scrollTop=savedScroll.current;opener.current?.focus({preventScroll:true});}},[hidden]);
  async function older(){if(more || !data.nextCursor)return;const version=generation.current;setMore(true);try{const p=params();p.set('cursor',data.nextCursor);const value=await api('/search?'+p);if(version===generation.current)setData((old:any)=>({...value,items:[...old.items,...value.items]}));}catch(e:any){setError(e.message);}finally{setMore(false);}}
  function open(item:any,event:React.MouseEvent<HTMLButtonElement>){savedScroll.current=box.current?.scrollTop || 0;opener.current=event.currentTarget;onOpen({...item,searchDocumentId:item.id});}
  return <div className="modal-backdrop" hidden={hidden} style={hidden?{display:'none'}:undefined} onMouseDown={e=>{if(e.target===e.currentTarget)closeSearch();}}>
    <section ref={modal} className="history-search modal" role="dialog" aria-modal="true" aria-label={t('search.title')} onKeyDown={e=>{if(e.key==='Escape' && !isImeComposing(e)){e.preventDefault();e.stopPropagation();closeSearch();}}}>
      <div className="modal-title"><h2>{t('search.title')}</h2><button aria-label={t('search.closeAria')} onClick={closeSearch}>×</button></div>
      <input autoFocus aria-label={t('search.inputAria')} placeholder={t('search.inputPlaceholder')} value={query} onChange={e=>setQuery(e.target.value)}/>
      <div className="search-filters">
        <select aria-label={t('search.projectAria')} value={project} onChange={e=>{setProject(e.target.value);setEntity('');}}><option value="">{t('work.allProjects')}</option>{projects.map((p:any)=><option key={p.id} value={p.id}>{p.name || p.id}</option>)}</select>
        <select aria-label={t('search.entityAria')} value={entity} onChange={e=>setEntity(e.target.value)}><option value="">{t('search.allAssistants')}</option>{(projects.find((p:any)=>p.id===project)?.entities || []).map((x:any)=><option key={x.entity} value={x.entity}>{x.title || x.entity}</option>)}</select>
        <select aria-label={t('search.kindAria')} value={kind} onChange={e=>setKind(e.target.value)}><option value="">{t('search.kindAll')}</option><option value="message">{t('search.kindMessages')}</option><option value="result">{t('search.kindResults')}</option><option value="progress">{t('search.kindProgress')}</option><option value="work">{t('search.kindWork')}</option></select>
        <label>{t('search.dateFromLabel')}<input type="date" aria-label={t('search.dateFromAria')} value={after} onChange={e=>setAfter(e.target.value)}/></label>
        <label>{t('search.dateToLabel')}<input type="date" aria-label={t('search.dateToAria')} value={before} onChange={e=>setBefore(e.target.value)}/></label>
      </div>
      <small className="muted">{t('search.timezoneNote')}{loading?t('search.searching'):t('search.shownCount',{count:fmt.number(data.items.length)})}{data.hasMore?t('search.hasMoreSuffix'):''}</small>
      {error && <p role="alert">{error}</p>}
      {(data.indexing || data.searchCoverage?.upToDate===false) && <p role="status">{t('search.indexingStatus')}</p>}
      <div className="search-results" ref={box}>
        {!loading && !error && !data.items.length && <p>{t('search.empty')}</p>}
        {data.items.map((item:any)=><article key={item.id}><button className="search-result-title" onClick={e=>open(item,e)}><bdi>{name(item.project)}</bdi> / <bdi>{item.entity || item.title || t('search.conversationFallback')}</bdi></button>
          <small><span dir="ltr">{fmt.dateTime(item.createdAt,'dateTime','')}</span> · {item.kind==='result'?t('progress.completedAnswer'):item.kind==='progress'?t('progress.workProgress'):item.kind==='work'?t('progress.assignment'):t('progress.message')}</small>
          <p>{item.excerpt}</p><SearchMessageSource item={item}/><button onClick={e=>open(item,e)}>{t('search.openInContext')}</button></article>)}
        {data.hasMore && <button disabled={more || loading} onClick={()=>void older()}>{more?t('common.loading'):t('common.showMore')}</button>}
      </div>
    </section>
  </div>;
}
export function SearchContext({item,api,projects,onReturn,onConversation}:any) {
  const { fmt, t } = useI18n();
  const [data,setData]=useState<any>(null),[error,setError]=useState(''),[radius,setRadius]=useState(5),[busy,setBusy]=useState(false);
  const target=useRef<HTMLElement>(null),root=useRef<HTMLElement>(null),once=useRef(false);
  useEffect(()=>{root.current?.focus({preventScroll:true});},[]);
  useEffect(()=>{const controller=new AbortController();setBusy(true);setError('');void api('/search/context?'+new URLSearchParams({id:item.searchDocumentId || item.id,radius:String(radius)}),{signal:controller.signal}).then((value:any)=>{if(!controller.signal.aborted)setData(value);}).catch((e:any)=>{if(!controller.signal.aborted)setError(e.message);}).finally(()=>{if(!controller.signal.aborted)setBusy(false);});return()=>controller.abort();},[item.id,radius]);
  useEffect(()=>{if(data && !once.current){once.current=true;target.current?.scrollIntoView({block:'center'});}},[data]);
  const exact=(m:any)=>m.id===data?.target?.id && (!data.target.canonicalRef || m.canonicalRef?.version===data.target.canonicalRef.version);
  const rows=data?.mapping==='legacy_unresolved'?[data.target]:data?.items || [];
  return <section ref={root} tabIndex={-1} className="history-context-shell" aria-label={t('search.contextShellAria')}>
    <header><button onClick={onReturn}>{t('search.backToSearch')}</button><h1>{data?.conversation?.title || item.title || t('search.historyTitleFallback')}</h1><span>{t('search.historyBadge')}</span></header>
    <div className="history-context-scroll">
      <p className="muted">{t('search.contextReadOnlyNote',{project:projects.find((p:any)=>p.id===(data?.conversation?.project || item.project))?.name || t('search.savedConversationFallback')})}</p>
      {error && <p role="alert">{error}</p>}{!data && busy && <p role="status">{t('search.loadingContext')}</p>}
      {data?.mapping==='legacy_unresolved' && <p>{data.reason}</p>}
      {data?.beforeAvailable && <p>{t('search.earlierAvailable')}</p>}
      {rows.map((m:any)=><article key={m.id+':'+m.canonicalRef?.version} ref={exact(m)?target:undefined} className={'history-context-message'+(exact(m)?' target':'')} data-message-id={m.id}>
        <small>{exact(m)?t('progress.foundMessage')+' · ':''}{m.role==='user'?t('common.you'):m.role==='assistant'?t('common.assistant'):t('progress.workProgress')} · <span dir="ltr">{fmt.dateTime(m.createdAt,'dateTime','')}</span></small>
        <SavedHistoryBody item={m}/>
      </article>)}
      {data?.afterAvailable && <p>{t('search.laterAvailable')}</p>}
      {(data?.beforeAvailable || data?.afterAvailable) && radius<25 && <button disabled={busy} onClick={()=>setRadius(25)}>{t('search.expandContext')}</button>}
      {data && <details><summary>{t('search.exactAddressSummary')}</summary><pre>{JSON.stringify({mapping:data.mapping,target:data.target?.canonicalRef || data.target?.id,position:data.target?.position,conversation:data.conversation,sources:data.sources},null,2)}</pre></details>}
    </div>
    <footer><button className="primary" onClick={onConversation}>{t('search.returnToConversation')}</button><button onClick={onReturn}>{t('search.returnToResults')}</button></footer>
  </section>;
}
