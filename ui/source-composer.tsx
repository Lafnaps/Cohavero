import React,{useState} from 'react';
import {AutoTextarea} from './workbench';
import {browserStorage} from './local-store';
import {useI18n} from './i18n/index.ts';

/** Saved-source draft keeps its original address until the owner chooses a chat. */
export function SourceComposer({project,entity,external,onOpen,available}:{project:string;entity:string;external:boolean;onOpen:()=>void;available:boolean}) {
  const {t} = useI18n();
  const key='aw-terminal-'+project+'/'+entity;
  const [draft,setDraft]=useState<any>(()=>{try{return JSON.parse(browserStorage.getItem(key)||'{}');}catch{return {};}});
  return <footer className="source-composer"><div className="composer-wrap"><div className="composer"><div className="composer-entry">
    <AutoTextarea aria-label={t('sourceComposer.aria')} placeholder={t('sourceComposer.placeholder')} value={draft.text || ''} onChange={e=>{const next={...draft,text:e.target.value};setDraft(next);browserStorage.setItem(key,JSON.stringify(next));}}/>
    <button className="primary composer-primary" disabled={!available} title={t('sourceComposer.title')} onClick={onOpen}>{external?t('sourceComposer.continueWeb'):t('sourceComposer.openChat')}</button>
  </div></div></div></footer>;
}
