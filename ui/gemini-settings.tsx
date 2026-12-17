import React,{useEffect,useRef,useState} from 'react';
import {GeminiFields} from './gemini-fields';
import {boundGeminiSettings,geminiChoices,geminiSavedReceipt,geminiSessionAck} from './gemini-state';
import {sameGeminiSelection,validGeminiVariant,type GeminiCliCatalog,type GeminiVariantIdentity,type GeminiVariantSelection} from './gemini-cli-catalog';
import {useI18n} from './i18n/index.ts';
import './gemini-settings.css';

export function GeminiSettings({chat,profile,projection,get,post,onSaved}:{chat:any;profile:any;projection:any;get:any;post:any;onSaved?:(v:any)=>void}) {
  const { t } = useI18n();
  const [saved,setSaved]=useState(()=>boundGeminiSettings(chat,projection));
  const savedModel=saved?saved.requested.model||'':chat.model||'',savedEffort=saved?saved.requested.effort||'':chat.effort||'';
  const [model,setModel]=useState(savedModel),[effort,setEffort]=useState(savedEffort);
  const savedSelection=saved?.requested.modelSelection||null;
  const [selection,setSelection]=useState<GeminiVariantIdentity|GeminiVariantSelection|null>(savedSelection),[catalog,setCatalog]=useState<GeminiCliCatalog|null>(null);
  const [busy,setBusy]=useState(false),[uncertain,setUncertain]=useState(false),[message,setMessage]=useState('');
  const pending=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const options=geminiChoices(profile,model),ack=geminiSessionAck(chat,saved);
  const changes:Record<string,any>=selection
    ? sameGeminiSelection(selection,savedSelection)?{}:{modelSelection:selection}
    : {...(model!==savedModel||savedSelection?{model}:{}),...(effort!==savedEffort?{effort}:{})};
  const valid=selection?(!Object.keys(changes).length||validGeminiVariant(selection,catalog,chat.profile))
    : (!('model'in changes)||options.models.some(x=>x.value===model))&&(!('effort'in changes)||options.efforts.some(x=>x.value===effort));
  async function readback(){
    if(pending.current)return;pending.current=true;setBusy(true);
    try{
      const response=await get('/conversations/'+chat.id+'?view=chat');
      const value=boundGeminiSettings(chat,response.geminiSettings);
      if(!value)throw Error(t('gemini.settingsUnconfirmed'));
      if(alive.current){setSaved(value);setUncertain(false);onSaved?.(value);setMessage(t('gemini.readbackSuccess'));}
    }catch(e:any){if(alive.current)setMessage(e.message);}
    finally{pending.current=false;if(alive.current)setBusy(false);}
  }
  async function save(){
    if(pending.current||uncertain||!saved||!valid||!Object.keys(changes).length||selection&&!validGeminiVariant(selection,catalog,chat.profile))return;
    pending.current=true;setBusy(true);setMessage('');
    try{
      const response=await post('/conversations/'+chat.id+'/settings',{gemini:{...changes,expectedRevision:saved.revision,profile:chat.profile,nativeSessionId:chat.nativeId||null}});
      const value=geminiSavedReceipt(chat,saved,response,changes);
      if(!value)throw Error(t('gemini.saveNotConfirmed'));
      if(alive.current){setSaved(value);onSaved?.(value);setMessage(t('gemini.saveSuccess'));}
    }catch(e:any){if(alive.current){setUncertain(true);setMessage(t('gemini.saveUncertain', { error: e.message }));}}
    finally{pending.current=false;if(alive.current)setBusy(false);}
  }
  return <section aria-label={t('gemini.settingsAria')}>
    <p>{t('gemini.dataProfileNote', { profile: chat.profile || '' })}</p>
    <GeminiFields profile={profile} model={model} effort={effort} onModel={setModel} onEffort={setEffort} selection={selection} onSelection={setSelection} onCatalog={setCatalog} get={chat.executionHostId?undefined:get} disabled={busy}/>
    <p className="setting-hint">{t('gemini.nextTurnHint')}</p>
    <dl className="effective-settings gemini-observations" aria-label={t('gemini.observationsAria')}>
      <div><dt>{t('gemini.savedRequestTerm')}</dt><dd>{savedSelection?t('gemini.variantValue',{id:savedSelection.id}):t('gemini.modelEffortValue',{model:savedModel||t('effSet.notSelectedF'),effort:savedEffort||t('effSet.notSelectedN')})}</dd></div>
      <div><dt>{t('gemini.sessionConfirmedTerm')}</dt><dd>{t('gemini.sessionConfirmedValue',{variant:ack.variant||t('effSet.unknown'),model:ack.model||t('effSet.unknown'),effort:ack.effort||t('effSet.unknown')})}</dd></div>
      <div><dt>{t('gemini.actualExecTerm')}</dt><dd>{t('gemini.actualExecUnknown')}</dd></div>
    </dl>
    {!saved&&<p role="status">{t('gemini.revisionUnavailable')}</p>}
    <div className="setting-control-row">
      <button type="button" disabled={busy||uncertain||!saved||!valid||!Object.keys(changes).length} onClick={()=>void save()}>{t('gemini.saveBtn')}</button>
      <button type="button" disabled={busy} onClick={()=>void readback()}>{t('gemini.checkSavedBtn')}</button>
    </div>
    {message&&<p role="status">{message}</p>}
  </section>;
}
