import {engineLabel} from './gemini-state';
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {NativeMessages} from './native-messages';
import {resolveLanePresentation, resolvePeerDisplayName} from './lane-presentation';
import {mergeNativePage} from './native-history-state';
import {historyCoverageText} from './current-session-state';
import {useI18n} from './i18n/index.ts';
import {nativePageBinding,nativeReaderKey,nativeRequestCurrent,readBoundNativePage,initialNativeRows} from './native-reader';

const emptyPage={messages:[]};

export const GEMINI_OPAQUE_SQLITE_WARNING =
  'Native Gemini history is stored as SQLite. Managed turn messages are available in chat; anonymous replay does not restore turn bindings.';

export const NATIVE_SNAPSHOT_UNIMPORTED_UNAVAILABLE =
  'A snapshot of this native session has not been imported into unified history yet.';

function isOpaqueGeminiWarning(text: string): boolean {
  if (!text) return true;
  return (
    text === GEMINI_OPAQUE_SQLITE_WARNING ||
    (/gemini/i.test(text) && /sqlite/i.test(text) && /replay/i.test(text))
  );
}

function isUnimportedSnapshotNotice(text: string): boolean {
  if (!text) return true;
  return (
    text === NATIVE_SNAPSHOT_UNIMPORTED_UNAVAILABLE ||
    (/snapshot/i.test(text) && /native/i.test(text) && /not.*import/i.test(text))
  );
}

function isBenignNativeSource(source:any):boolean {
  if(!source)return true;
  if(typeof source!=='object')return false;
  const reason=typeof source.reason==='string'?source.reason.trim():'';
  const registered=typeof source.sourceId==='string'&&source.sourceId.trim().length>0;
  if(source.state==='current')return !reason && source.coverage?.hasGaps!==true;
  if(!registered && source.state==='unknown') {
    return !reason || reason==='source_not_registered' || reason==='native_session_unbound';
  }
  return false;
}

export function isOpaqueGeminiNativeNotice(chat:any,data:any,ingest?:any):boolean {
  if(!chat || !data || ingest?.warning)return false;
  if(data.reason!=='opaque_native_replay_not_projected' ||
    (chat.engine!=='gemini' && data.nativeFormat!=='sqlite'))return false;
  const topWarning=typeof data.warning==='string'?data.warning.trim():'';
  if(!isOpaqueGeminiWarning(topWarning))return false;
  const unavailable=typeof data.unavailable==='string'?data.unavailable.trim():'';
  if(!isUnimportedSnapshotNotice(unavailable))return false;
  return isBenignNativeSource(data.source);
}

export function shouldHideNativeHistorySection(params:{
  remote?:boolean;
  nativeId?:string|null;
  terminal:boolean;
  engine?:string;
  loading:boolean;
  error:string;
  warning?:string;
  ingestWarning?:string;
  readAction:unknown;
  indexingState?:string;
  messagesLength:number;
  hasMore:boolean;
  data:any;
}):boolean {
  if(params.remote || !params.nativeId)return true;
  if(params.terminal)return false;
  if(params.messagesLength>0 || params.hasMore || params.error || params.readAction || params.indexingState==='indexing')return false;
  const opaqueGeminiOnly=isOpaqueGeminiNativeNotice(
    {engine:params.engine},
    params.data,
    params.ingestWarning?{warning:params.ingestWarning}:undefined,
  );
  const rawWarning=typeof params.warning==='string'?params.warning.trim():'';
  const effectiveWarning=opaqueGeminiOnly && isOpaqueGeminiWarning(rawWarning)?'':rawWarning;
  const hasDiagnosticSource=!isBenignNativeSource(params.data?.source);
  const unavailable=typeof params.data?.unavailable==='string'?params.data.unavailable.trim():'';
  const hasDiagnosticUnavailable=!!unavailable && !opaqueGeminiOnly;
  const hasVisibleDiagnostics=!!effectiveWarning || hasDiagnosticSource || hasDiagnosticUnavailable;
  if(params.loading)return params.engine==='gemini' && !hasVisibleDiagnostics;
  return !hasVisibleDiagnostics;
}

export function ChatHistory({chat,api,scroller,beforeOlder,restoreTarget,onChanged,onMessageCount,endpoint='',terminal=false,terminalLabel,revision='',mode='normal',initialPage,deferLeading=false,projectName='',projects=[],directory=[]}:any) {
  const i18n = useI18n();
  const { fmt, t } = i18n;
  const resolvedTerminalLabel = terminalLabel || t('history.terminalTranscript');
  const key=nativeReaderKey(chat,endpoint),activeKey=useRef(key);activeKey.current=key;
  const [storedData,setStoredData]=useState<any>(emptyPage),
    [loadingState,setLoadingState]=useState({key,value:false}),
    [errorState,setErrorState]=useState({key,value:''});
  const data=storedData.readerKey===key?storedData:emptyPage,
    loading=loadingState.key===key&&loadingState.value,
    error=errorState.key===key?errorState.value:'';
  const setLoading=(value:boolean)=>{if(activeKey.current===key)setLoadingState({key,value});};
  const setError=(value:string)=>{if(activeKey.current===key)setErrorState({key,value});};
  const setData=(update:any)=>setStoredData((stored:any)=>{
    if(activeKey.current!==key)return stored;
    const previous=stored.readerKey===key?stored:emptyPage;
    return {...(typeof update==='function'?update(previous):update),readerKey:key};
  });
  const [nativeRead, setNativeRead] = useState<any>(null), [readingNative, setReadingNative] = useState(false);
  const nativeRequest = useRef<AbortController | null>(null);
  const request = useRef<AbortController | null>(null),
    generation = useRef(0);
  const anchor = useRef<{key:string;sequence:number;top:number;height:number} | null>(null);
  const ingest = nativeRead?.key === key && (!data.nativeIngest?.sourceId || nativeRead.result.sourceId === data.nativeIngest.sourceId) ? nativeRead.result : data.nativeIngest;
  const warning = ingest?.warning || data.warning;
  const action = ingest?.action;
  const readAction = action?.method === 'POST' && action.path === '/api/history/v1/native-refresh' && typeof action.body?.sourceId === 'string' && action.body.sourceId && action.body.budget === 'expanded' ? action : null;
  const restoredPages = useRef(0);
  const lastRevision = useRef(revision);
  useEffect(() => {
    onMessageCount?.(Array.isArray(data.messages) ? data.messages.length : 0);
  }, [data.messages?.length, onMessageCount]);
  async function load(older = false, refresh = false) {
    request.current?.abort();
    const controller = new AbortController(),
      version = ++generation.current;
    request.current = controller;
    setLoading(true);
    setError("");
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const current=()=>!controller.signal.aborted&&nativeRequestCurrent(key,version,activeKey.current,generation.current);
      const binding=nativePageBinding(chat);
      if(!endpoint&&!binding)throw Error(t('history.noSourceBinding'));
      const prefetched=!older&&!refresh&&!endpoint&&initialPage?.conversationId===chat.id&&(!initialPage.key||initialPage.key===key)?initialPage.take(chat):undefined;
      const first=prefetched?await prefetched:null;
      if(first?.error)throw first.error;
      if(!current())return;
      const page=first?.data || (endpoint
        ?await api(endpoint+(older?'&cursor='+encodeURIComponent(data.cursor):''),{signal:controller.signal})
        :await readBoundNativePage((route:string)=>api(route,{signal:controller.signal}),binding!,{cursor:older?data.cursor:undefined},current));
      if(!current()||!page)return;
      if (older && scroller.current) {
        beforeOlder();
        anchor.current = {
          key,sequence:version,
          top: scroller.current.scrollTop,
          height: scroller.current.scrollHeight,
        };
      }
      setData((previous:any)=>current()?mergeNativePage(previous,page,older,refresh):previous);
    } catch (e: any) {
      if (nativeRequestCurrent(key,version,activeKey.current,generation.current))
        setError(
          e.name === "AbortError"
            ? t('history.loadTimeout')
            : e.message,
        );
    } finally {
      clearTimeout(timer);
      if (nativeRequestCurrent(key,version,activeKey.current,generation.current)) setLoading(false);
    }
  }
  async function readLargeRecord() {
    if (!readAction || readingNative || loading) return;
    const controller = new AbortController(); nativeRequest.current = controller;
    const timer = setTimeout(() => controller.abort(), 20000);
    setReadingNative(true); setError('');
    try {
      const result = await api(readAction.path.replace(/^\/api/, ''), {method: 'POST', headers: {'Content-Type': 'application/json'}, signal: controller.signal,
        body: JSON.stringify({sourceId: readAction.body.sourceId, budget: 'expanded'})});
      if (controller.signal.aborted||activeKey.current!==key) return;
      if (result?.sourceId !== readAction.body.sourceId || result.expanded !== true) throw new Error(t('history.expandedReadUnconfirmed'));
      // Keep this explicit attempt's warning/action state: the following ordinary GET
      // has a smaller budget and must not replace a max-budget warning or offer replay.
      setNativeRead({key, result});
      await load(false, true);
    } catch (e: any) {
      if (nativeRequest.current === controller) setError(e.name === 'AbortError' ? t('history.expandedReadTimeout') : e.message);
    } finally {clearTimeout(timer); if (nativeRequest.current === controller) {nativeRequest.current = null; setReadingNative(false);}}
  }
  useEffect(() => {
    setData({ messages: [] });
    setNativeRead(null); setReadingNative(false);
    lastRevision.current=revision;restoredPages.current=0;
    anchor.current = null;
    if (chat.nativeId) void load();
    return () => {
      generation.current++;
      request.current?.abort();
      nativeRequest.current?.abort(); nativeRequest.current = null;
    };
  }, [key]);
  useEffect(()=>{
    if(!revision || !data.ready || loading || revision===lastRevision.current)return;
    lastRevision.current=revision;void load(false,true);
  },[revision,data.ready,loading]);
  useEffect(()=>{
    if(terminal || endpoint || loading || data.nativeIndex?.state!=='indexing')return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>,stopped=false;
    const poll=async()=>{
      // A lightweight status read never repeats the bounded transcript scan.
      if(document.hidden){timer=setTimeout(poll,5000);return;}
      try{
        const binding=nativePageBinding(chat);if(!binding)return;
        const version=generation.current,current=()=>!stopped&&!controller.signal.aborted&&nativeRequestCurrent(key,version,activeKey.current,generation.current);
        const page=await readBoundNativePage((route:string)=>api(route,{signal:controller.signal}),binding,{indexStatus:true},current);
        if(!current()||!page)return;
        if(page.nativeIndex?.state==='ready'){void load(false,true);return;}
        setData((previous:any)=>current()?{...previous,nativeIndex:page.nativeIndex}:previous);
        if(page.nativeIndex?.state==='indexing')timer=setTimeout(poll,3000);
      }catch{if(!stopped)timer=setTimeout(poll,5000);}
    };
    timer=setTimeout(poll,3000);
    return()=>{stopped=true;clearTimeout(timer);controller.abort();};
  },[key,loading,data.nativeIndex?.state,terminal,endpoint]);
  useLayoutEffect(() => {
    if(anchor.current&&!nativeRequestCurrent(anchor.current.key,anchor.current.sequence,activeKey.current,generation.current))anchor.current=null;
    if (anchor.current && scroller.current) {
      scroller.current.scrollTop =
        anchor.current.top +
        scroller.current.scrollHeight -
        anchor.current.height;
      anchor.current = null;
    }
  }, [data]);
  useEffect(()=>{
    if (!data.ready) return;
    const found = data.messages.some((m:any)=>m.id===restoreTarget);
    const indexing=data.nativeIndex?.state==='indexing';
    const done = !restoreTarget || found || (!indexing && (!data.hasMore || restoredPages.current >= 100));
    onChanged?.({chat:chat.id, readerKey:key, pageBinding:data.pageBinding, ready:true, done, count:data.messages.length,
      latestAnswerId:data.messages.findLast((m:any)=>m.role==='assistant'&&m.phase!=='commentary'&&!['commentary','progress','tool'].includes(m.status))?.id});
    if (!done && !indexing && !loading && !error) {restoredPages.current++;void load(true);}
  },[data,loading,error,restoreTarget]);
  useEffect(()=>{
    if(error && !data.ready)onChanged?.({chat:chat.id,readerKey:key,failed:true,done:false});
  },[key,error,data.ready]);
  if (
    shouldHideNativeHistorySection({
      nativeId: chat.nativeId,
      terminal,
      engine: chat.engine,
      loading,
      error,
      warning,
      ingestWarning: ingest?.warning,
      readAction,
      indexingState: data.nativeIndex?.state,
      messagesLength: data.messages.length,
      hasMore: !!data.hasMore,
      data,
    })
  )
    return null;
  return (
    <section className="chat-native-history" aria-label={terminal ? resolvedTerminalLabel : t('history.linkedSession')}>
      <div className="history-controls">
        <span className="muted">{terminal ? t('history.savedTranscript') : t('history.linkedSession')}</span>
        {data.source && <span className="muted" data-history-source={data.source.sourceId || ''}>{historyCoverageText(data.source, i18n)}</span>}
        {data.sourceProfile && data.sourceProfile!==chat.profile && <span className="muted" title={t('history.sourceProfileTitle')}>{t('history.sourceProfileBadge', {profile: data.sourceProfile})}</span>}
        {loading ? (
          <span role="status">{t('messages.loadingHistory')}</span>
        ) : error ? (
          <>
            <span role="alert">{error}</span>
            <button onClick={() => void load()}>{t('history.refresh')}</button>
          </>
        ) : (
          data.hasMore && (
            <button onClick={() => void load(true)}>
              {t('history.loadEarlier')}
            </button>
          )
        )}
      </div>
      {data.unavailable && <div className="entity-start-hint"><p>{data.unavailable}</p><details><summary>{t('history.sourceDetails')}</summary><p>{data.detail}</p></details></div>}
      {warning && <p role="status" className="muted">{warning}</p>}
      {readAction && <button disabled={loading || readingNative} onClick={() => void readLargeRecord()}>{readingNative ? t('history.readingLarge') : readAction.label || t('history.readLarge')}</button>}
      {data.nativeIndex?.state==='indexing' && <p role="status" className="muted">{t('progress.indexing',{scanned:fmt.number(Math.floor(data.nativeIndex.scannedBytes/1048576)),total:fmt.number(Math.ceil(data.nativeIndex.totalBytes/1048576))})}</p>}
      {(() => {
        const lanePres = resolveLanePresentation(chat, projects, directory, engineLabel(chat.engine));
        const aliases = lanePres.recipientAliases.length
          ? lanePres.recipientAliases
          : chat.entity
            ? [...(chat.project ? [`${chat.project}/${chat.entity}`] : []), ...(projectName ? [`${projectName}/${chat.entity}`] : [])]
            : [];
        return (
          <NativeMessages
            messages={initialNativeRows(data.messages,deferLeading,restoreTarget)}
            assistant={lanePres.displayName || chat.entity || engineLabel(chat.engine)}
            entity={lanePres.slug || chat.entity}
            entityId={lanePres.entityId}
            recipientAliases={aliases}
            resolveAuthor={(raw: string, eid?: string) => resolvePeerDisplayName(raw, eid, projects, directory)}
            mode={mode}
            restoreTarget={restoreTarget}
          />
        );
      })()}
      {terminal && data.ready && !data.messages.length && !data.unavailable && !data.hasMore && !warning && !['partial','limited','unknown'].includes(ingest?.status) && <p className="muted">{t('history.emptyPublic')}</p>}
      {!terminal && <div className="history-boundary muted">{t('history.continuesInWeb')}</div>}
    </section>
  );
}
