import React,{useEffect} from 'react';
import {geminiChoices} from './gemini-state';
import {useGeminiCliCatalog} from './gemini-catalog-hook';
import {type GeminiCliCatalog,type GeminiVariantIdentity,type GeminiVariantSelection,geminiStoredVariant,validGeminiVariant} from './gemini-cli-catalog';
import {useI18n} from './i18n/index.ts';

export function GeminiFields({profile,model,effort,onModel,onEffort,selection=null,onSelection,onCatalog,get,disabled=false}:{profile:any;model:string;effort:string;onModel:(v:string)=>void;onEffort:(v:string)=>void;selection?:GeminiVariantIdentity|GeminiVariantSelection|null;onSelection?:(v:GeminiVariantSelection|null)=>void;onCatalog?:(v:GeminiCliCatalog|null)=>void;get?:any;disabled?:boolean}) {
  const { t } = useI18n();
  const c=geminiChoices(profile,model);
  const cli=useGeminiCliCatalog(profile?.id||'',get),variants=cli.catalog?.variants||[];
  useEffect(()=>{onCatalog?.(cli.catalog);},[cli.catalog,onCatalog]);
  const stored=geminiStoredVariant(selection);
  const fresh=!!selection&&(stored?variants.some(v=>v.id===selection.id):validGeminiVariant(selection,cli.catalog,profile?.id||''));
  const value=selection?(fresh?'cli:':'saved:')+selection.id:model;
  const known=selection?fresh:c.models.some(v=>v.value===model);
  const authNote = profile?.authStatus==='ready' ? t('gemini.authReady') : profile?.authStatus==='required' ? t('gemini.authRequired') : t('gemini.authUnchecked');
  return <>
    <p className="setting-hint">{t('gemini.profileAuthNote', { auth: authNote })}</p>
    <label className="setting-field" data-setting-section="model">{t('gemini.modelLabel')}
      <select aria-label={t('gemini.modelLabel')} value={value} disabled={disabled||!c.models.length&&!variants.length} onChange={e=>{
        if(e.target.value.startsWith('cli:')){const id=e.target.value.slice(4);if(cli.catalog?.variants.some(v=>v.id===id))onSelection?.({kind:'cli_variant',id,catalogRevision:cli.catalog.revision});}
        else {onSelection?.(null);onModel(e.target.value);}
      }}>
        {!known&&<option value={value}>{selection?selection.id+t('gemini.savedVariantSuffix'):model?model+t('gemini.savedRequestSuffix'):t('gemini.notSelected')}</option>}
        {!!c.models.length&&<optgroup label={t('gemini.confirmedSessionGroup')}>{c.models.map(v=><option key={v.value} value={v.value}>{v.name}</option>)}</optgroup>}
        {!!variants.length&&<optgroup label={t('gemini.installedVariantsGroup')}>{variants.map(v=><option key={v.id} value={'cli:'+v.id}>{v.label}</option>)}</optgroup>}
      </select>
    </label>
    {cli.loading&&<p role="status">{t('gemini.readingVariants')}</p>}
    {cli.error&&<p role="status">{cli.error}</p>}
    {get&&profile?.id&&<button type="button" disabled={disabled||cli.loading} onClick={cli.reload}>{t('headerCtrl.refreshModels')}</button>}
    {!c.catalogKnown&&!cli.catalog&&!cli.loading&&!cli.error&&<p role="status">{t('gemini.listNotLoaded')}</p>}
    {selection&&<p className="setting-hint">{t('gemini.selectedVariantHint', { label: variants.find(v=>v.id===selection.id)?.label||t('gemini.savedVariantFallback') })}</p>}
    {selection&&!stored&&cli.catalog&&!validGeminiVariant(selection,cli.catalog,profile.id)&&<p role="status">{t('gemini.staleSelectionHint')}</p>}
    <label className="setting-field" data-setting-section="effort">{t('gemini.effortLabel')}
      <select aria-label={t('gemini.effortLabel')} value={selection?'':effort} disabled={disabled||!!selection||!c.efforts.length} onChange={e=>onEffort(e.target.value)}>
        {selection&&<option value="">{t('gemini.separateEffortUnknown')}</option>}
        {!c.efforts.some(v=>v.value===effort)&&<option value={effort}>{effort?effort+t('gemini.savedRequestSuffix'):t('gemini.notSelected')}</option>}
        {c.efforts.map(v=><option key={v.value} value={v.value}>{v.name}</option>)}
      </select>
    </label>
    {selection?<p role="status">{t('effSet.nextEffortVariantTitle')}</p>:!c.effortKnown&&<p role="status">{t('gemini.effortUnknownHint')}</p>}
  </>;
}
