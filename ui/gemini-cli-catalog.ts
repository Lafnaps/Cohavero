import {getActiveI18n} from './i18n/index.ts';
export type GeminiVariantIdentity={kind:'cli_variant';id:string};
export type GeminiVariantSelection=GeminiVariantIdentity&{catalogRevision:string};
export type GeminiCliCatalog={schemaVersion:1;engine:'gemini';source:'cli_models';scope:'installation';profileId:string;revision:string;executableSha256:string;observedAt:string;expiresAt:string;variants:{id:string;label:string}[];authStatus:'unknown';sessionAcknowledged:false};
type Get=(url:string,init?:RequestInit)=>Promise<any>;
const text=(v:any):v is string=>typeof v==='string'&&!!v.trim();
export function geminiVariantSelection(v:any):v is GeminiVariantSelection {
  return !!v&&v.kind==='cli_variant'&&text(v.id)&&text(v.catalogRevision)&&Object.keys(v).every(k=>['kind','id','catalogRevision'].includes(k));
}
/** Persistence returns canonical identity; catalogRevision authorizes a write, not the stored choice. */
export function geminiStoredVariant(v:any):v is GeminiVariantIdentity {
  return !!v&&v.kind==='cli_variant'&&text(v.id)&&Object.keys(v).sort().join(',')==='id,kind';
}
export function sameGeminiSelection(a:any,b:any) {
  return !a&&!b||(geminiStoredVariant(a)||geminiVariantSelection(a))&&(geminiStoredVariant(b)||geminiVariantSelection(b))&&a.id===b.id;
}
export function readGeminiCatalogValue(v:any,profile:string,now=Date.now()):GeminiCliCatalog|null {
  const observed=Date.parse(v?.observedAt),expires=Date.parse(v?.expiresAt);
  return v?.schemaVersion===1&&v.engine==='gemini'&&v.source==='cli_models'&&v.scope==='installation'&&
    v.profileId===profile&&text(v.revision)&&/^[a-f0-9]{64}$/i.test(v.executableSha256)&&
    Number.isFinite(observed)&&observed<=now+30000&&Number.isFinite(expires)&&expires>now&&expires>observed&&
    v.authStatus==='unknown'&&v.sessionAcknowledged===false&&Array.isArray(v.variants)&&v.variants.length>0&&
    v.variants.every((x:any)=>text(x?.id)&&text(x?.label))&&new Set(v.variants.map((x:any)=>x.id)).size===v.variants.length?v:null;
}
export function validGeminiVariant(v:any,catalog:any,profile:string,now=Date.now()) {
  const c=readGeminiCatalogValue(catalog,profile,now);
  return geminiVariantSelection(v)&&!!c&&v.catalogRevision===c.revision&&c.variants.some(x=>x.id===v.id);
}
/** Shared only between explicit Gemini forms. No background polling or native session. */
export function createGeminiCatalogReader(get:Get,timeoutMs=10000) {
  const cache=new Map<string,GeminiCliCatalog>(),inflight=new Map<string,Promise<GeminiCliCatalog>>();
  return (profile:string,refresh=false):Promise<GeminiCliCatalog>=>{
    const pending=inflight.get(profile);if(pending)return pending;
    const old=cache.get(profile);if(!refresh&&readGeminiCatalogValue(old,profile))return Promise.resolve(old!);
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
    const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error(getActiveI18n().t('geminiCatalog.timeout')));},timeoutMs);});
    const promise=Promise.race([Promise.resolve().then(()=>get('/gemini/catalog?profile='+encodeURIComponent(profile),{signal:controller.signal})),deadline])
      .then(v=>{const parsed=readGeminiCatalogValue(v,profile);if(!parsed)throw Error(getActiveI18n().t('geminiCatalog.staleOrMismatch'));cache.set(profile,parsed);return parsed;})
      .finally(()=>{clearTimeout(timer!);inflight.delete(profile);});
    inflight.set(profile,promise);return promise;
  };
}
const readers=new WeakMap<Get,ReturnType<typeof createGeminiCatalogReader>>();
export function loadGeminiCliCatalog(get:Get,profile:string,refresh=false) {
  let read=readers.get(get);if(!read){read=createGeminiCatalogReader(get);readers.set(get,read);}return read(profile,refresh);
}
