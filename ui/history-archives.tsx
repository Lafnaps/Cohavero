import React, {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {PreviewImage} from './image-preview';
import {ChatMarkdown} from './chat-markdown';
import {archiveSourceSummary} from './archive-source';
import {useI18n} from './i18n/index.ts';

// Archives are a read-only project library, never an engine's live conversation.
export function HistoryArchives({project,api,expanded=false,scroller,onNavigate}:any) {
  const { fmt, t } = useI18n();
  const [sessions,setSessions]=useState<any[]>([]),[error,setError]=useState(''),[warning,setWarning]=useState('');
  const [open,setOpen]=useState(expanded),[selected,setSelected]=useState('');
  const [helpers,setHelpers]=useState(false),[data,setData]=useState<any>(null);
  const [query,setQuery]=useState(''),[search,setSearch]=useState(''),[busy,setBusy]=useState(false);
  const generation=useRef(0), section=useRef<HTMLElement>(null), positionPage=useRef(false);
  useEffect(()=>{
    let alive=true;
    setSessions([]);setSelected('');setData(null);setError('');setWarning('');setOpen(expanded);
    setQuery('');setSearch('');setHelpers(false);
    if(project) api('/history-archives?'+new URLSearchParams({project})).then((r:any)=>{
      if(!alive)return;
      const list=Array.isArray(r?.sessions)?r.sessions:[];
      setSessions(list);setWarning(typeof r?.warning==='string'?r.warning:'');setSelected(list[0] ? list[0].archive+'/'+list[0].id : '');
    }).catch((e:any)=>alive && setError(e.message));
    return()=>{alive=false;};
  },[project,api]);
  useEffect(()=>{if(expanded)setOpen(true);},[expanded]);
  async function read(before='', token=generation.current) {
    onNavigate?.();
    setBusy(true);setError('');
    try {
      const r=await api('/history-archives/'+selected+'?'+new URLSearchParams({before,q:search}));
      if(token!==generation.current)return;
      positionPage.current=true;setData(r);
    } catch(e:any) {if(token===generation.current)setError(e.message);}
    finally {if(token===generation.current)setBusy(false);}
  }
  useEffect(()=>{
    const token=++generation.current;positionPage.current=false;setData(null);setBusy(false);
    if(open && selected)void read('',token);
    return()=>{generation.current++;};
  },[selected,search,open]);
  useLayoutEffect(()=>{
    const box=scroller?.current, heading=section.current;
    if(!data || !positionPage.current || !box || !heading)return;
    positionPage.current=false;onNavigate?.();
    box.scrollTo({top:box.scrollTop+heading.getBoundingClientRect().top-box.getBoundingClientRect().top,behavior:'instant'});
  },[data]);
  if(!sessions.length) return error ? <p className="muted">{t('archive.errorPrefix',{error})}</p> : warning ? <p className="muted" role="status">{warning}</p> : null;
  const mains=sessions.filter(s=>s.kind==='main');
  const sourceSummary = archiveSourceSummary(data?.session, t);
  return <section ref={section} className="history-archives" aria-label={t('archive.sectionAria')}>
    {warning&&<p className="muted" role="status">{warning}</p>}
    <button className="archive-toggle" onClick={()=>setOpen(!open)} aria-expanded={open}>
      {open?'▾':'▸'} {t('archive.toggleHeader',{count:mains.length})}
    </button>
    {open && <>
      <div className="archive-controls">
        <label>{t('archive.conversationLabel')}<select aria-label={t('archive.selectAria')} value={selected} onChange={e=>{setSelected(e.target.value);setQuery('');setSearch('');}}>
          {sessions.filter(s=>helpers || s.kind==='main').map(s=><option key={s.archive+'/'+s.id} value={s.archive+'/'+s.id}>{t('archive.optionMeta',{prefix:s.kind==='main'?'':t('archive.helperPrefix'),title:s.title,count:fmt.number(s.messages),dates:s.dates})}</option>)}
        </select></label>
        <label className="archive-helpers switch-row"><span>{t('archive.helperBranches')}</span><input type="checkbox" role="switch" checked={helpers} onChange={e=>{setHelpers(e.target.checked);if(!e.target.checked && !mains.some(s=>s.archive+'/'+s.id===selected))setSelected(mains[0]?.archive+'/'+mains[0]?.id);}}/></label>
        <form onSubmit={e=>{e.preventDefault();setSearch(query);}}><input aria-label={t('archive.searchAria')} placeholder={t('archive.searchPlaceholder')} value={query} onChange={e=>setQuery(e.target.value)}/><button disabled={busy}>{t('archive.searchBtn')}</button></form>
      </div>
      <small>{t('archive.historicalNote',{label:data?.session?.label || sessions[0]?.label || ''})}</small>
      {sourceSummary&&<p className="muted">{sourceSummary}</p>}
      {error && <p role="alert">{error} <button onClick={()=>void read()}>{t('common.retry')}</button></p>}
      {busy && <p role="status">{t('archive.reading')}</p>}
      {data && <>
        <div className="archive-paging"><span>{search ? t('archive.entriesFound',{count:data.total}) : t('archive.entriesTotal',{count:data.total})}</span>
          {data.before && <button disabled={busy} onClick={()=>void read(data.before)}>{t('archive.earlier')}</button>}
          {data.after && <button disabled={busy} onClick={()=>void read(data.after)}>{t('archive.later')}</button>}
          <button disabled={busy} onClick={()=>void read('first')}>{t('archive.toStart')}</button>
          <button disabled={busy} onClick={()=>void read()}>{t('archive.toLatest')}</button>
        </div>
        <div className="archive-messages">
          {data.messages.map((m:any)=><article key={m.id} className={'archive-message '+m.role}>
            <small>{m.author} · <time dateTime={m.createdAt} dir="ltr">{fmt.dateTime(m.createdAt, 'dateTime', t('common.dateUnknown'))}</time></small>
            {m.role==='summary' ? <details><summary>{t('archive.contextSummary')}</summary><p>{m.text}</p></details> : <div className="archive-body"><ChatMarkdown text={m.text} project={project} userText={m.role==='user'}/></div>}
            {!!m.images.length && <div className="archive-images">{m.images.map((name:string)=><PreviewImage key={name} src={'/api/history-archives/'+data.session.archive+'/images/'+name} name={t('archive.imageAlt')}/>)}</div>}
          </article>)}
          {!data.messages.length && <p>{t('archive.noMatches')}</p>}
        </div>
      </>}
    </>}
  </section>;
}
