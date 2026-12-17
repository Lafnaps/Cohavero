import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {groupUnread, type ResultBucket} from './unread-groups';
import {sendReadReceipts, receiptKey, type ReadReceipt} from './chat-read-receipt';
import {publishInsightsChange} from './resource-refresh';
import './unread-summary.css';
import {useI18n, type I18nContextValue} from './i18n/index.ts';

function bucketLabels(t: I18nContextValue['t']): Record<ResultBucket, string> {
  return {
    unread: t('unread.bucketUnread'),
    colleague: t('unread.bucketColleague'),
    deferred: t('unread.bucketDeferred'),
    history: t('unread.bucketHistory'),
  };
}
function bucketDescriptions(t: I18nContextValue['t']): Record<ResultBucket, string> {
  return {
    unread: t('unread.descUnread'),
    colleague: t('unread.descColleague'),
    deferred: t('unread.descDeferred'),
    history: t('unread.descHistory'),
  };
}
export function ReadMarkIcon({kind}: {kind: ResultBucket}) {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind==='unread' ? <><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="m3 4 5 4 5-4"/></>
      : kind==='colleague' ? <><path d="M3 4.5h9a1.2 1.2 0 0 1 1.2 1.2v5.6a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 11.3V4.5Z"/><path d="M1.8 7.5v4.8A1.5 1.5 0 0 0 3.3 13.8h7.2"/><path d="m4.2 6.2 3.3 2.5 3.3-2.5"/></>
      : kind==='deferred' ? <path d="M4 2h8v12l-4-3-4 3z"/>
      : <><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="m4 6 2 2-2 2m4 0h4"/></>}
  </svg>;
}

export function UnreadSummary({items, label, ready=false, onOpen, post}: {items: any[]; label: string; ready?: boolean; onOpen: (item:any)=>void; post:(url:string,data:any)=>Promise<any>}) {
  const { t, fmt } = useI18n();
  const labels = bucketLabels(t);
  const [open,setOpen]=useState(false), trigger=useRef<HTMLButtonElement>(null);
  const running=useRef(false);
  const [busy,setBusy]=useState<{kind:string; done:number; total:number}|null>(null);
  const [uncertain,setUncertain]=useState<Record<string,boolean>>({});
  const [notice,setNotice]=useState('');
  const groups=groupUnread(items);
  const count=groups.unread.length+groups.colleague.length+groups.deferred.length+groups.history.length;
  const summary=t('unread.summaryLine', {
    unread: groups.unread.length,
    colleague: groups.colleague.length,
    deferred: groups.deferred.length,
    history: groups.history.length,
  });
  // Keep uncertainty across closing/reopening the dialog. A later exact read
  // refresh removes confirmed versions from this scoped unread list.
  useEffect(()=>{
    const current=new Set(items.map(receiptKey));
    if(Object.keys(uncertain).some(key=>!current.has(key))) {
      const next=Object.fromEntries(Object.entries(uncertain).filter(([key])=>current.has(key)));
      setUncertain(next);
      if(!Object.keys(next).length) setNotice(t('unread.reconcileDone'));
    }
  },[items,uncertain,t]);
  async function read(selected:any[],kind='single') {
    if(running.current) return;
    const snapshot:ReadReceipt[]=[...new Map(selected.filter(item=>!uncertain[receiptKey(item)])
      .map(item=>[receiptKey(item),{topic:item.topic,seq:item.seq}])).values()];
    if(!snapshot.length) return;
    running.current=true;setNotice('');setBusy({kind,done:0,total:snapshot.length});
    let inFlight:ReadReceipt[]=[];
    try {
      for(let offset=0;offset<snapshot.length;offset+=500) {
        inFlight=snapshot.slice(offset,offset+500);
        await sendReadReceipts(post,inFlight,{preserveHeld:kind!=='reminder',clearReminders:kind==='reminder'});
        setBusy({kind,done:offset+inFlight.length,total:snapshot.length});
        inFlight=[];
      }
      setNotice(kind==='single'?t('unread.savedSingle'):t('unread.savedBatch'));
    } catch {
      setUncertain(old=>({...old,...Object.fromEntries(inFlight.map(item=>[receiptKey(item),true]))}));
      setNotice(t('unread.saveUncertain'));
      publishInsightsChange();
    } finally {running.current=false;setBusy(null);}
  }
  // Keep an already open list visible when the last item is acknowledged.
  if (!count && !open && !busy) return null;
  const close=()=>{setOpen(false);trigger.current?.focus();};
  return <>
    <button ref={trigger} type="button" className="unread-summary-trigger"
      aria-label={t('unread.triggerAria', { summary, ready: ready ? t('unread.readySuffix') : '' })}
      title={t('unread.triggerTitle', { summary })} aria-haspopup="dialog" onClick={()=>setOpen(true)}>
      {(Object.keys(groups) as ResultBucket[]).filter(kind=>groups[kind].length).map(kind=><span key={kind}
        className={'result-'+(kind==='deferred'?'held':kind)+'-count'} aria-hidden="true"
        title={kind==='colleague'?t('unread.colleagueTooltip'):ready && kind==='unread'?t('tree.readyIndicator'):labels[kind]}>
        <ReadMarkIcon kind={kind}/>{fmt.number(groups[kind].length)}
      </span>)}
    </button>
    {open && createPortal(<UnreadDialog groups={groups} label={label} read={read} busy={busy} uncertain={uncertain} notice={notice} onClose={close} onOpen={item=>{close();onOpen(item);}}/>,document.body)}
  </>;
}

function UnreadDialog({groups,label,read,busy,uncertain,notice,onClose,onOpen}: {groups:ReturnType<typeof groupUnread>;label:string;read:(items:any[],kind?:string)=>Promise<void>;busy:{kind:string;done:number;total:number}|null;uncertain:Record<string,boolean>;notice:string;onClose:()=>void;onOpen:(item:any)=>void}) {
  const { fmt, t } = useI18n();
  const labels = bucketLabels(t);
  const descriptions = bucketDescriptions(t);
  const dialog=useRef<HTMLDialogElement>(null);
  useEffect(()=>{const element=dialog.current;element?.showModal();return()=>element?.close();},[]);
  return <dialog ref={dialog} className="unread-summary-dialog" aria-label={t('unread.dialogAria', { label })}
    onCancel={event=>{event.preventDefault();onClose();}}
    onClick={event=>{if(event.target===dialog.current){const box=dialog.current.getBoundingClientRect();if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)onClose();}}}>
    <div className="unread-summary-heading"><h2>{t('unread.dialogHeading', { label })}</h2><button type="button" onClick={onClose} aria-label={t('unread.closeAria')}>×</button></div>
    {(busy || notice) && <p className="unread-summary-notice" role={Object.keys(uncertain).length && !busy?'alert':'status'}>{busy?t('unread.savingProgress', { done: busy.done, total: busy.total }):notice}</p>}
    {(Object.keys(groups) as ResultBucket[]).map(kind=><section key={kind} className={'unread-summary-group group-'+kind}>
      <div className="unread-summary-group-heading">
        <h3><ReadMarkIcon kind={kind}/>{labels[kind]} <span>{fmt.number(groups[kind].length)}</span></h3>
        {kind!=='deferred' && groups[kind].length>0 && <button type="button" className="unread-summary-read-all"
          disabled={!!busy || groups[kind].some(item=>uncertain[receiptKey(item)])}
          aria-label={t('unread.markAllAria', { count: groups[kind].length })}
          title={t('unread.markAllTitle', { count: groups[kind].length, bucket: labels[kind], label })}
          onClick={()=>void read(groups[kind],kind)}>
          <svg viewBox="0 0 20 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m1 8 4 4 8-9m-4 7 2 2 8-9"/></svg>
          {t('unread.markAllBtn', { count: groups[kind].length })}
        </button>}
      </div>
      <p>{descriptions[kind]}</p>
      {groups[kind].length>100 && <p>{t('unread.first100Note', { count: groups[kind].length, tail: kind!=='deferred'?t('unread.first100TailAll'):t('unread.first100TailDeferred') })}</p>}
      {groups[kind].slice(0,100).map(item=><article key={item.topic}>
        <div><strong><bdi>{item.title || label}</bdi></strong><time dir="ltr">{fmt.dateTime(item.createdAt, 'dateTime', t('common.dateUnknown'))}</time></div>
        <p className="unread-summary-preview" dir="auto">{item.text || t('unread.textInConversation')}</p>
        <div className="unread-summary-actions">
          <button type="button" title={t('unread.openSnippetTitle')} onClick={()=>onOpen(item)}>{kind==='history'?t('unread.showTerminalEntry'):item.chat?t('unread.openChat'):t('unread.openResult')}</button>
          <button type="button" disabled={!!busy || uncertain[receiptKey(item)]} onClick={()=>void read([item],kind==='deferred'?'reminder':'single')}>{kind==='deferred'?t('unread.clearReminder'):t('unread.markRead')}</button>
        </div>
      </article>)}
    </section>)}
  </dialog>;
}
