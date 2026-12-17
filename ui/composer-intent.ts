import type {LocalStore} from './local-store';
import {getActiveI18n} from './i18n/index.ts';
type FileSnapshot={id:string;name:string;[key:string]:any};
export type ComposerIntent={id:string;text:string;attachments:string[];to?:string;mode?:string;continuationMode?:'continue'|'single_step';expectedTurnId?:string;
  draftSnapshot?:{chatId:string;version:string;clearedVersion:string;text:string;files:FileSnapshot[]};outcome?:'rejected';legacyStorage?:boolean};
type Store=Pick<LocalStore,'getItem'|'setItem'|'removeItem'> &
  Partial<Pick<LocalStore,'readLatest'|'dropPending'|'listKeys'|'trySetItem'|'tryRemoveItem'>>;
type PerIdRecord={version:3;chatId:string;seq:number;intent:ComposerIntent};
type LegacyTombstoneRecord={version:3;chatId:string;id:string;deleted:true};

const read=(store:Store,key:string,fallback:any)=>{try{return JSON.parse(store.getItem(key)||'null')??fallback;}catch{return fallback;}};
const legacyKey=(chat:string)=>'aw-intent-'+chat;
const itemPrefix=(chat:string)=>'aw-intent-item:'+encodeURIComponent(chat)+':';
const itemKey=(chat:string,id:string)=>itemPrefix(chat)+encodeURIComponent(id);
const donePrefix=(chat:string)=>'aw-intent-done:'+encodeURIComponent(chat)+':';
const doneKey=(chat:string,id:string)=>donePrefix(chat)+encodeURIComponent(id);

let lastIntentSeq=0;
function nextIntentSeq(existingSeqs:number[]):number {
  const maxExisting=existingSeqs.reduce((m,s)=>Number.isFinite(s)?Math.max(m,s):m,0);
  const next=Math.max(Date.now()*1000,lastIntentSeq+1,maxExisting+1);
  lastIntentSeq=next;
  return next;
}
function parseIntentsRaw(raw:string|null):ComposerIntent[]{
  try{
    const saved=JSON.parse(raw||'null');
    return saved?.version===2&&Array.isArray(saved.intents)?saved.intents:saved?.id?[saved]:[];
  }catch{return [];}
}
function parseItemRecord(raw:string|null,chat:string):PerIdRecord|null{
  try{
    const parsed=JSON.parse(raw||'null');
    if(parsed?.version===3&&parsed.chatId===chat&&parsed.intent&&typeof parsed.intent.id==='string'&&parsed.intent.id){
      return {
        version:3,
        chatId:chat,
        seq:typeof parsed.seq==='number'&&Number.isFinite(parsed.seq)?parsed.seq:0,
        intent:parsed.intent as ComposerIntent,
      };
    }
  }catch{}
  return null;
}
function parseDoneRecord(raw:string|null,chat:string):string|null{
  try{
    const parsed=JSON.parse(raw||'null') as Partial<LegacyTombstoneRecord>|null;
    if(parsed?.version===3&&parsed.chatId===chat&&parsed.deleted===true&&typeof parsed.id==='string'&&parsed.id){
      return parsed.id;
    }
  }catch{}
  return null;
}
function readLive(store:Store,key:string):{ok:boolean;value:string|null}{
  if(store.readLatest)return store.readLatest(key);
  return {ok:true,value:store.getItem(key)};
}
function trySet(store:Store,key:string,value:string):boolean{
  return store.trySetItem?store.trySetItem(key,value):store.setItem(key,value);
}
function tryRemove(store:Store,key:string):boolean{
  return store.tryRemoveItem?store.tryRemoveItem(key):store.removeItem(key);
}
function listKeys(store:Store,prefix:string):{ok:boolean;supported:boolean;keys:string[]}{
  return store.listKeys?store.listKeys(prefix):{ok:true,supported:false,keys:[]};
}
function readLegacyDeletedIds(store:Store,chat:string):Set<string>{
  const deleted=new Set<string>();
  const listing=listKeys(store,donePrefix(chat));
  if(!listing.supported)return deleted;
  for(const k of listing.keys){
    const id=parseDoneRecord(readLive(store,k).value,chat);
    if(id)deleted.add(id);
  }
  return deleted;
}
function isLegacyTombstoned(store:Store,chat:string,id:string):boolean{
  return parseDoneRecord(readLive(store,doneKey(chat,id)).value,chat)===id;
}
function writeLegacyIntents(store:Store,chat:string,intents:ComposerIntent[]):boolean{
  const key=legacyKey(chat);
  return intents.length?trySet(store,key,JSON.stringify({version:2,intents})):tryRemove(store,key);
}

export const draftVersion=(store:Store,chat:string)=>store.getItem('aw-draft-version-'+chat)||'';
export const editDraftVersion=(store:Store,chat:string,version:string)=>store.setItem('aw-draft-version-'+chat,version);

/** Returns all persisted intents for a chat in chronological order.
 * In Web Storage (listKeys supported), each new intent uses its own per-ID key (aw-intent-item:<chat>:<id>)
 * while the shared legacy aw-intent-<chat> key is strictly READ-ONLY and cleared via per-ID tombstones
 * (aw-intent-done:<chat>:<id>) so mixed G125-r3 / G126 tabs and concurrent deletions NEVER clobber each other (R5-P1-2). */
export function isLegacyStoredIntent(store:Store,chat:string,intentId:string):boolean{
  const listing=listKeys(store,itemPrefix(chat));
  if(!listing.supported)return false;
  const legacyList=parseIntentsRaw(readLive(store,legacyKey(chat)).value);
  return legacyList.some(item=>item.id===intentId)&&!isLegacyTombstoned(store,chat,intentId);
}
export function savedIntents(store:Store,chat:string):ComposerIntent[]{
  const listing=listKeys(store,itemPrefix(chat));
  const legacyRaw=readLive(store,legacyKey(chat)).value;
  const legacyList=parseIntentsRaw(legacyRaw);
  if(!listing.supported)return legacyList;
  const deletedLegacyIds=readLegacyDeletedIds(store,chat);
  const activeLegacyIds=new Set(legacyList.filter(item=>!deletedLegacyIds.has(item.id)).map(item=>item.id));
  const perIdRecords:PerIdRecord[]=[];
  const perIdIds=new Set<string>();
  for(const k of listing.keys){
    const rec=parseItemRecord(readLive(store,k).value,chat);
    if(rec){
      perIdRecords.push(rec);
      perIdIds.add(rec.intent.id);
    }
  }
  perIdRecords.sort((a,b)=>a.seq-b.seq||a.intent.id.localeCompare(b.intent.id));
  const merged:ComposerIntent[]=[];
  for(const item of legacyList){
    if(!deletedLegacyIds.has(item.id)&&!perIdIds.has(item.id))merged.push({...item,legacyStorage:true});
  }
  for(const rec of perIdRecords){
    merged.push(activeLegacyIds.has(rec.intent.id)?{...rec.intent,legacyStorage:true}:rec.intent);
  }
  return merged;
}
export function savedIntent(store:Store,chat:string):ComposerIntent|null{return savedIntents(store,chat).at(-1)||null;}

/** A durable copy precedes any UI clearing or network call.
 * Writes ONLY this intent's own per-ID key (never mutates sibling IDs or the shared legacy key)
 * when underlying Storage supports key enumeration (R4-P1-3 / R5-P1-2). */
export function beginComposerIntent(store:Store,chat:string,intent:ComposerIntent,files:FileSnapshot[],clearedVersion:string):ComposerIntent {
  const listing=listKeys(store,itemPrefix(chat));
  const snapshot=structuredClone({...intent,draftSnapshot:{chatId:chat,version:draftVersion(store,chat),clearedVersion,text:intent.text,files}});
  if(listing.supported){
    const ik=itemKey(chat,intent.id);
    const existingItem=parseItemRecord(readLive(store,ik).value,chat);
    const legacyList=parseIntentsRaw(readLive(store,legacyKey(chat)).value);
    const activeInLegacy=legacyList.some(item=>item.id===intent.id)&&!isLegacyTombstoned(store,chat,intent.id);
    if(existingItem||activeInLegacy){
      throw Error(getActiveI18n().t('composerAct.duplicateIntentId'));
    }
    const existingSeqs:number[]=[];
    for(const k of listing.keys){
      const rec=parseItemRecord(readLive(store,k).value,chat);
      if(rec)existingSeqs.push(rec.seq);
    }
    const record:PerIdRecord={version:3,chatId:chat,seq:nextIntentSeq(existingSeqs),intent:snapshot};
    if(!trySet(store,ik,JSON.stringify(record))){
      throw Error(getActiveI18n().t('composerAct.persistIntentFailed'));
    }
    if(!clearSentDraft(store,chat,snapshot)){
      acknowledgeComposerIntent(store,chat,snapshot.id);
      throw Error(getActiveI18n().t('composerAct.draftChanged'));
    }
    return snapshot;
  }
  const latest=readLive(store,legacyKey(chat));
  const old=latest.ok?parseIntentsRaw(latest.value):savedIntents(store,chat);
  if(old.some(item=>item.id===intent.id))throw Error(getActiveI18n().t('composerAct.duplicateIntentId'));
  if(!writeLegacyIntents(store,chat,[...old,snapshot])){
    throw Error(getActiveI18n().t('composerAct.persistIntentFailed'));
  }
  if(!clearSentDraft(store,chat,snapshot)){
    acknowledgeComposerIntent(store,chat,snapshot.id);
    throw Error(getActiveI18n().t('composerAct.draftChanged'));
  }
  return snapshot;
}

/** Handles partial draft persistence after a durable intent, including reload. */
export function clearSentDraft(store:Store,chat:string,intent:ComposerIntent) {
  const s=intent.draftSnapshot;if(!s||s.chatId!==chat||intent.outcome==='rejected')return false;
  const version=draftVersion(store,chat),text=store.getItem('aw-draft-'+chat)||'',files=read(store,'aw-files-'+chat,[]);
  if(![s.version,s.clearedVersion].includes(version)||![s.text,''].includes(text)||
    ![JSON.stringify(s.files.map(f=>f.id)),'[]'].includes(JSON.stringify(files.map((f:any)=>f.id))))return false;
  editDraftVersion(store,chat,s.clearedVersion);store.setItem('aw-draft-'+chat,'');store.setItem('aw-files-'+chat,'[]');return true;
}

export function rejectComposerIntent(store:Store,chat:string,intent:ComposerIntent,version:string) {
  const listing=listKeys(store,itemPrefix(chat));
  if(listing.supported){
    const ik=itemKey(chat,intent.id);
    const lk=legacyKey(chat);
    const perIdRec=parseItemRecord(readLive(store,ik).value,chat);
    const legacyList=parseIntentsRaw(readLive(store,lk).value);
    const legacyRec=!perIdRec&&!isLegacyTombstoned(store,chat,intent.id)
      ? legacyList.find(item=>item.id===intent.id)||null
      : null;
    const liveIntent=perIdRec?.intent||legacyRec;
    if(!liveIntent)return null;
    const markRejected=()=>{
      const seq=perIdRec?.seq??nextIntentSeq([]);
      const updated:PerIdRecord={version:3,chatId:chat,seq,intent:{...liveIntent,outcome:'rejected'}};
      // R5-P1-2: Never rewrite or delete the shared legacy aw-intent-<chat> key;
      // the per-ID key shadows legacy by ID until acknowledged via per-ID tombstone.
      return trySet(store,ik,JSON.stringify(updated));
    };
    const s=intent.draftSnapshot;
    if(s?.chatId===chat&&draftVersion(store,chat)===s.clearedVersion&&!(store.getItem('aw-draft-'+chat)||'')&&read(store,'aw-files-'+chat,[]).length===0){
      const revisionSaved=editDraftVersion(store,chat,version);
      const textSaved=store.setItem('aw-draft-'+chat,s.text),filesSaved=store.setItem('aw-files-'+chat,JSON.stringify(s.files));
      if(revisionSaved&&textSaved&&filesSaved)acknowledgeComposerIntent(store,chat,intent.id);
      else markRejected();
      return s;
    }
    markRejected();return null;
  }
  const lk=legacyKey(chat);
  const currentList=():ComposerIntent[]=>{const l=readLive(store,lk);return l.ok?parseIntentsRaw(l.value):savedIntents(store,chat);};
  if(!currentList().some(item=>item.id===intent.id))return null;
  const rejected=()=>writeLegacyIntents(store,chat,currentList().map(item=>item.id===intent.id?{...item,outcome:'rejected'}:item));
  const s=intent.draftSnapshot;
  if(s?.chatId===chat&&draftVersion(store,chat)===s.clearedVersion&&!(store.getItem('aw-draft-'+chat)||'')&&read(store,'aw-files-'+chat,[]).length===0){
    const revisionSaved=editDraftVersion(store,chat,version);
    const textSaved=store.setItem('aw-draft-'+chat,s.text),filesSaved=store.setItem('aw-files-'+chat,JSON.stringify(s.files));
    if(revisionSaved&&textSaved&&filesSaved)acknowledgeComposerIntent(store,chat,intent.id);
    else rejected();
    return s;
  }
  // Keep the rejected snapshot accessible without overwriting a newer draft.
  rejected();return null;
}

/** Removes ONLY intentId without mutating sibling intent keys OR the shared legacy G125-r3 key.
 * For pre-upgrade legacy records in aw-intent-<chat>, persists an independent per-ID tombstone
 * aw-intent-done:<chat>:<id> so concurrent G125-r3 writes or parallel r6 deletions never collide (R5-P1-2). */
export function acknowledgeComposerIntent(store:Store,chat:string,intentId:string):boolean {
  const listing=listKeys(store,itemPrefix(chat));
  const lk=legacyKey(chat);
  if(listing.supported){
    const legacyRead=readLive(store,lk);
    if(!legacyRead.ok)return false;
    if(legacyRead.value!==null){
      const legacyIntents=parseIntentsRaw(legacyRead.value);
      if(legacyIntents.some(item=>item.id===intentId)){
        const dk=doneKey(chat,intentId);
        const doneRead=readLive(store,dk);
        if(!doneRead.ok)return false;
        if(parseDoneRecord(doneRead.value,chat)!==intentId){
          const tombstone:LegacyTombstoneRecord={version:3,chatId:chat,id:intentId,deleted:true};
          if(!trySet(store,dk,JSON.stringify(tombstone)))return false;
        }
      }
    }
    const ik=itemKey(chat,intentId);
    const itemRead=readLive(store,ik);
    if(!itemRead.ok)return false;
    if(itemRead.value!==null){
      if(!tryRemove(store,ik))return false;
    }else{
      store.dropPending?.(ik);
    }
    return true;
  }
  const latest=readLive(store,lk);
  if(!latest.ok)return false;
  const liveIntents=parseIntentsRaw(latest.value);
  if(!liveIntents.some(item=>item.id===intentId)){
    store.dropPending?.(lk);
    return true;
  }
  return writeLegacyIntents(store,chat,liveIntents.filter(item=>item.id!==intentId));
}

/** Local recovery metadata never enters the server DTO. */
export function intentRequest(intent:ComposerIntent){const {draftSnapshot,outcome,legacyStorage,...request}=intent;return request;}
