import {executionMatches, utcTime} from './execution-clock';
import type {ExecutionSettings, SessionSettings} from '../src/types';
import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';

export type SettingView = {text:string; title:string; value:string|null; status:string};
type Field = 'model' | 'effort' | 'serviceTier';
const FIELD_KEYS: readonly Field[] = ['model', 'effort', 'serviceTier'];
function fieldName(field: Field, t: I18nContextValue['t']) {
  return field === 'model' ? t('effSet.fieldModel') : field === 'effort' ? t('effSet.fieldEffort') : t('effSet.fieldSpeed');
}
export const speedLabel=(value:string)=>value==='priority'||value==='fast'?'fast':value==='default'?'standard':value;
export const speedChoiceLabel=(value:string, t: I18nContextValue['t'] = getActiveI18n().t)=>value==='inherit'?t('effSet.inheritSession'):speedLabel(value);
export function settingsIdentity(chat:any, value:any) {
  return value?.version===1 && typeof chat?.id==='string' && !!chat.id && typeof chat.nativeId==='string' && !!chat.nativeId &&
    typeof chat.engine==='string' && !!chat.engine && typeof chat.profile==='string' && !!chat.profile &&
    value.conversationId===chat.id && value.nativeSessionId===chat.nativeId &&
    value.engine===chat.engine && value.profile===chat.profile && value.executionHostId===(chat.executionHostId || null);
}
export function exactSettings(chat:any, detail:any) {
  const value=detail?.executionSettings,execution=detail?.execution;
  if (chat?.status!=='running' || !settingsIdentity(chat,value) || value.phase!=='running' ||
      typeof value.turnId!=='string' || !value.turnId.trim() || typeof value.inputId!=='string' || !value.inputId.trim()) return null;
  // The server validates this ACK independently of the optional timing tuple.
  // A conflicting live tuple is contrary evidence; missing start evidence is not.
  if (execution != null && (!executionMatches(chat,execution) ||
      execution.phase==='running' && (value.turnId!==execution.turnId || value.inputId!==execution.inputId) ||
      execution.phase==='finished' && value.turnId===execution.turnId ||
      !['running','finished'].includes(execution.phase))) return null;
  return value as ExecutionSettings;
}
export function provenSession(chat:any, value:any) {
  return settingsIdentity(chat,value) && Number.isFinite(utcTime(value.revision)) ? value as SessionSettings : null;
}
function observation(field:Field, setting:any, session=false, t: I18nContextValue['t'] = getActiveI18n().t):SettingView {
  const conflict=setting?.status==='conflict';
  const sources=session ? ['thread_start_ack','thread_resume_ack','thread_settings_updated','acp_session_config']
    : setting?.status==='accepted' ? ['turn_start_ack','inherited_session_ack'] : field==='model' ? ['model_rerouted','provider_response'] : [];
  const valid=(session ? setting?.status==='confirmed' : ['accepted','confirmed'].includes(setting?.status)) &&
    sources.includes(setting.source) && typeof setting.value==='string' && !!setting.value.trim();
  if (!valid) return {text:conflict?t('effSet.unconfirmed'):t('effSet.unknown'),value:null,status:conflict?'conflict':'unknown',
    title:conflict?t('effSet.conflictTitle'):t('effSet.unknownTitle')};
  const text=field==='serviceTier'?speedLabel(setting.value):setting.value;
  return {text,value:setting.value,status:setting.status,title:session?t('effSet.confirmedSessionTitle')
    : setting.status==='accepted'?(setting.source==='inherited_session_ack'?t('effSet.acceptedInheritedTitle'):t('effSet.acceptedTurnTitle'))
    : setting.source==='provider_response'?t('effSet.confirmedProviderTitle')
    :t('effSet.reroutedTitle')};
}
export function nextSettings(chat:any, sessionSettings:any, t: I18nContextValue['t'] = getActiveI18n().t) {
  const session=provenSession(chat,sessionSettings);
  const inherited=observation('serviceTier',session?.serviceTier,true,t);
  const speed=chat?.codexSpeed || 'inherit';
  const variant=chat?.engine==='gemini'&&chat.geminiModelSelection?.kind==='cli_variant'?chat.geminiModelSelection.id:null;
  return {
    model:{text:variant || chat?.model || (chat?.engine==='gemini'?t('effSet.notSelectedF'):t('effSet.fromSession')),value:variant || chat?.model || null,status:'next',title:variant?t('effSet.nextVariantTitle'):t('effSet.nextModelTitle')},
    effort:{text:variant?t('effSet.unknown'):chat?.effort || (chat?.engine==='gemini'?t('effSet.notSelectedN'):'medium'),value:variant?null:chat?.effort || (chat?.engine==='gemini'?null:'medium'),status:'next',title:variant?t('effSet.nextEffortVariantTitle'):t('effSet.nextEffortTitle')},
    serviceTier:{text:speed==='inherit' ? inherited.value ? inherited.text : t('effSet.fromSession') : speedLabel(speed),
      value:speed==='inherit'?inherited.value:speed,status:'next',
      title:speed==='inherit'
        ? (inherited.value ? t('effSet.nextSpeedInheritConfirmed', { value: inherited.text, title: inherited.title }) : t('effSet.nextSpeedInheritUnknown'))
        : t('effSet.nextSpeedSelected', { value: speedLabel(speed) })},
  } satisfies Record<Field,SettingView>;
}
export function effectiveSettings(chat:any, detail:any, connected=true, t: I18nContextValue['t'] = getActiveI18n().t) {
  const next=nextSettings(chat,connected?detail?.sessionSettings:null,t);
  const running=chat?.status==='running';
  const execution=connected ? exactSettings(chat,detail) : null;
  const current={} as Record<Field,SettingView>;
  for(const field of FIELD_KEYS) {
    const item=running ? observation(field,execution?.[field],false,t) : next[field];
    current[field]={...item,title:fieldName(field,t)+': '+item.text+'. '+item.title+
      (running?t('effSet.nextTurnSuffix',{prefix:field==='serviceTier' && (chat?.codexSpeed || 'inherit')==='inherit'?t('effSet.inheritPrefix'):'',text:next[field].text}):'')};
  }
  return {running,current,next,inherited:nextSettings({...chat,codexSpeed:'inherit'},connected?detail?.sessionSettings:null,t).serviceTier};
}
