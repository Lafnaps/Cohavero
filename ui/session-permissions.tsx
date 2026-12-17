import React,{useState} from 'react';
import {useI18n} from './i18n/index.ts';

/** Each request is the exact server preview. Never retry an uncertain effect. */
export function SessionPermissions({permissions,chatId,post,onObserved}:{permissions:any[];chatId:string;post:any;onObserved:()=>Promise<any>;controlRevision?:string}) {
  const { t } = useI18n();
  const [confirm,setConfirm]=useState<any>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[uncertain,setUncertain]=useState(false);
  async function apply(){
    if(!confirm?.allowed || !confirm.request || uncertain || confirm.request.expectedConversationId!==chatId)return;
    setBusy(true);setError('');
    try{await post(`/conversations/${chatId}/permission`,confirm.request);setConfirm(null);await onObserved();}
    catch(e:any){setUncertain(true);setConfirm(null);setError(t('sessPerm.uncertainNote', { error: e.message }));}
    finally{setBusy(false);}
  }
  return <>{permissions.map(p=><section className="permission-preview" key={p.scope}>
    <h3>{p.scope==='released_gemini'?t('sessPerm.releasedGemini'):t('sessPerm.laneStop')}</h3>
    <p>{p.reason}</p>
    {confirm?.scope===p.scope?<><ul>{p.effects?.map((effect:string)=><li key={effect}>{effect}</li>)}</ul>
      <p>{t('sessPerm.noAutoStartNote')}</p>
      <button className="primary" disabled={busy || uncertain} onClick={()=>void apply()}>{t('sessPerm.confirmPermission')}</button>
      <button disabled={busy} onClick={()=>setConfirm(null)}>{t('common.cancel')}</button></>:
      <button disabled={busy || uncertain || !p.allowed || !p.request || p.request.expectedConversationId!==chatId} title={p.reason} onClick={()=>setConfirm(p)}>
        {p.scope==='released_gemini'?t('sessPerm.allowConnect'):t('sessPerm.clearStopNoRun')}</button>}
  </section>)}{error && <p role="alert">{error}</p>}</>;
}
