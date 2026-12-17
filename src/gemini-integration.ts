import fs from 'node:fs';
import {createHash} from 'node:crypto';
import type {Config} from './config.ts';
import type {Conversation,EntitySpec,GeminiProfileBinding} from './types.ts';
import {configuredGeminiProfiles, resolveGeminiProfileById, type ResolveGeminiProfileResult} from './gemini-profiles.ts';
import {bindingToken} from './catalog.ts';
import {geminiNativePath,type GeminiSessionState} from './gemini-protocol.ts';
import type {GeminiCliCatalogReader} from './gemini-cli-catalog.ts';

/** Non-throwing per-profile Gemini binding resolver for startup/reconcile isolation (Q3.4). */
export function tryResolveGeminiProfileBinding(
  cfg: Pick<Config, 'gemini' | 'geminiProfiles'>,
  c: Pick<Conversation, 'engine' | 'profile' | 'executionHostId'>,
): ResolveGeminiProfileResult {
  if (c.engine !== 'gemini' || c.executionHostId) {
    return {ok: false, code: 'profile_missing', reason: 'Gemini requires an explicit local profile'};
  }
  try {
    return resolveGeminiProfileById(cfg, c.profile);
  } catch (err: any) {
    return {ok: false, code: 'profile_inaccessible', reason: String(err?.message || err)};
  }
}

/** Trusted configuration only; a profile name is not a native storage identity. */
export function geminiProfileBinding(cfg:Config,c:Pick<Conversation,'engine'|'profile'|'executionHostId'>):GeminiProfileBinding {
  if(c.engine!=='gemini'||c.executionHostId)throw Error('Gemini requires an explicit local profile');
  const profile=configuredGeminiProfiles(cfg).find(p=>p.id===c.profile);
  if(!profile)throw Error('Gemini profile is not configured');
  return {id:profile.id,path:fs.realpathSync(profile.path),appDataDir:profile.geminiAppDataDir!};
}
export const sameGeminiProfile=(a:any,b:any)=>!!a&&!!b&&a.id===b.id&&a.path===b.path&&a.appDataDir===b.appDataDir;
export function geminiWebBinding(cfg:Config,c:Conversation,spec:EntitySpec,project:string) {
  const profileBinding=geminiProfileBinding(cfg,c),saved=spec.engines.gemini;
  if(!c.entity||spec.id!==c.entityId||spec.project!==c.project||spec.entity!==c.entity||spec.cwd!==c.cwd||
    (saved.sessionId||null)!==c.nativeId||(saved.profile&&saved.profile!==c.profile)||c.canonicalBinding!==bindingToken(spec,'gemini'))
    throw Error('Gemini web preparation: exact charter binding required');
  if(c.profileBinding&&!sameGeminiProfile(c.profileBinding,profileBinding))throw Error('Gemini profile roots changed');
  return {version:1,kind:'workspace-web-save',project,entity:c.entity,entityId:c.entityId,conversationId:c.id,
    engine:'gemini',profile:c.profile,nativeId:c.nativeId,canonicalBinding:c.canonicalBinding,
    resolvedWorkdir:fs.realpathSync(c.cwd),profileBinding,
    executionBinding:{nativeSessionId:c.nativeId,engine:'gemini',profile:c.profile,executionHostId:null,profileBinding}};
}
export function validateGeminiReceipt(result:any,expected:any,phase:'prepare'|'bind'|'checkpoint',nativeId=expected.nativeId) {
  if(result?.ContextKind!=='web'||result.EntityId!==expected.entityId||result.ConversationId!==expected.conversationId||
    result.Engine!=='gemini'||result.Profile!==expected.profile||result.SessionId!==nativeId||
    !sameGeminiProfile(result.ProfileBinding,expected.profileBinding)||
    !(phase==='prepare'?['Prepared','AlreadyBound']:['Bound','AlreadyBound']).includes(result.BindingStatus))
    throw Error('Gemini web receipt identity mismatch; no automatic replay');
  if(nativeId){
    const source=result.NativeSource,expectedPath=geminiNativePath({path:expected.profileBinding.path,geminiAppDataDir:expected.profileBinding.appDataDir},nativeId);
    if(source?.kind!=='sqlite'||source.path!==expectedPath)throw Error('Gemini native SQLite receipt mismatch');
    if(phase==='checkpoint'&&(source.consistency!=='sqlite-backup-read-transaction'||source.integrity!=='ok'||
      typeof source.snapshotPath!=='string'||!source.snapshotPath||!Number.isSafeInteger(source.bytes)||source.bytes<=0||
      !/^[a-f0-9]{64}$/i.test(source.sha256)))throw Error('Gemini native snapshot not verified');
  } else if(result.NativeSource!==null)throw Error('Gemini unbound session has a native source');
}
function boundCatalog(c:Conversation) {
  const cached=c.geminiCatalog;
  const bound=cached?.sessionId===c.nativeId&&!!c.nativeId&&sameGeminiProfile(cached?.profileBinding,c.profileBinding);
  return bound&&cached?.settings&&Number.isFinite(Date.parse(cached.observedAt||''))?cached:null;
}
/** Existing HTTP read surfaces expose saved observations only, with no process start. */
export function geminiSettingsView(c:Conversation) {
  const cached=boundCatalog(c);
  return {schemaVersion:1,engine:'gemini',conversationId:c.id,profile:c.profile,nativeSessionId:c.nativeId||null,
    executionHostId:c.executionHostId||null,
    revision:createHash('sha256').update(JSON.stringify([c.id,c.profile,c.nativeId,c.executionHostId||null,c.profileBinding||null,
      c.model,c.effort,c.geminiSettingsRevision||null,c.geminiModelSelection||null])).digest('hex'),
    requested:{model:c.geminiModelSelection?null:c.model||null,effort:c.geminiModelSelection?null:c.effort||null,modelSelection:c.geminiModelSelection||null},
    observedSession:cached?{sessionId:cached.sessionId,observedAt:cached.observedAt,
      modelVariant:cached.settings!.models?.currentModelId||null,
      configValues:Object.fromEntries(cached.settings!.configOptions.filter(o=>['model','thought_level'].includes(o.id)).map(o=>[o.id,o.currentValue]))}:null,
    effectiveInference:{model:null,effort:null,quality:'unknown'}};
}
export function geminiProfileCatalog(conversations:Conversation[],profileBinding:GeminiProfileBinding) {
  const observations=conversations.filter(c=>c.engine==='gemini'&&c.profile===profileBinding.id&&!c.executionHostId&&
    sameGeminiProfile(c.profileBinding,profileBinding)).map(boundCatalog).filter((c):c is NonNullable<typeof c>=>!!c)
    .sort((a,b)=>Date.parse(a.observedAt!)-Date.parse(b.observedAt!));
  const latest=observations.at(-1);if(!latest)return undefined;
  const byModel:Record<string,NonNullable<typeof latest.settings>['configOptions']>={};
  for(const observation of observations){const options=observation.settings!.configOptions,model=options.find(o=>o.id==='model')?.currentValue;
    if(model)byModel[model]=options;}
  return {schemaVersion:1,engine:'gemini',profileId:profileBinding.id,source:'acp_session_state',observedAt:latest.observedAt,
    configOptions:latest.settings!.configOptions,byModel};
}
export function geminiRequestedPatch(c:Conversation,data:any,catalog:ReturnType<typeof geminiProfileCatalog>,cli?:{reader:GeminiCliCatalogReader;profile:GeminiProfileBinding}) {
  const view=geminiSettingsView(c),conflict=()=>Object.assign(Error('Gemini settings binding changed; read back before another write'),{status:409,notAccepted:true});
  if(c.engine!=='gemini'||!data||typeof data!=='object'||Array.isArray(data)||data.profile!==c.profile||
    data.nativeSessionId!==(c.nativeId||null)||data.expectedRevision!==view.revision)throw conflict();
  if(data.modelSelection!==undefined){
    if(c.agentLaneBinding)throw Object.assign(Error('Gemini variant requires updating this lane binding explicitly'),{status:409,notAccepted:true});
    if(!cli||Object.keys(data).some(key=>!['modelSelection','profile','nativeSessionId','expectedRevision'].includes(key)))throw conflict();
    return {geminiModelSelection:cli.reader.selection(cli.profile,data.modelSelection)};
  }
  if(Object.keys(data).some(key=>!['model','effort','profile','nativeSessionId','expectedRevision'].includes(key))||
    (data.model===undefined&&data.effort===undefined))throw Error('Invalid Gemini settings fields');
  const change:Partial<Conversation>={},model=data.model??c.model;
  // Moving back to a session-family setting is explicit, never a reinterpretation
  // of a CLI ID. An independent effort cannot silently override a selected preset.
  if(c.geminiModelSelection){if(data.model===undefined)throw conflict();change.geminiModelSelection=null;}
  if(data.model!==undefined)change.model=validateGeminiSelection(catalog?{configOptions:catalog.configOptions}:null,'model',data.model);
  if(data.effort!==undefined){
    const options=catalog&&catalog.configOptions.find(o=>o.id==='model')?.currentValue===model?catalog.configOptions:catalog?.byModel[model];
    if(!options||options.find(o=>o.id==='model')?.currentValue!==model)throw Error('Gemini effort has not been observed for the selected model');
    change.effort=validateGeminiSelection({configOptions:options},'thought_level',data.effort);
  }
  return change;
}
/** A browser preference is not evidence of inference. Unknown catalogs remain unknown. */
export function validateGeminiSelection(state:GeminiSessionState|null|undefined,key:'model'|'thought_level',value:unknown) {
  if(typeof value!=='string'||!value||value.length>240||/[\x00-\x1f]/.test(value))throw Error('Invalid Gemini setting');
  const option=state?.configOptions.find(o=>o.id===key);
  if(!option||!option.options.some(o=>o.value===value))throw Error('Gemini setting is not advertised by this session');
  return value;
}
