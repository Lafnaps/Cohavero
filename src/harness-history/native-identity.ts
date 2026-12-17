import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import type {MessageVersionRef} from './types.ts';
import {historyVersionsTable,rehydrateColdVersion} from './shared-content.ts';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const knownTables=new WeakMap<DatabaseSync,Set<string>>();
const exists=(db:DatabaseSync,name:string)=>{
  let set=knownTables.get(db);
  if(set?.has(name))return true;
  const ok=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if(ok){if(!set){set=new Set();knownTables.set(db,set);}set.add(name);}
  return ok;
};
export function installNativeIdentity(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS history_logical_messages(logical_id TEXT PRIMARY KEY,identity_json TEXT NOT NULL CHECK(json_valid(identity_json)));
    CREATE TABLE IF NOT EXISTS history_message_aliases(
      message_namespace TEXT NOT NULL,message_id TEXT NOT NULL,message_version INTEGER NOT NULL,
      logical_id TEXT NOT NULL REFERENCES history_logical_messages(logical_id),variant_id TEXT NOT NULL,evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
      PRIMARY KEY(message_namespace,message_id,message_version),
      FOREIGN KEY(message_namespace,message_id,message_version) REFERENCES history_message_versions(message_namespace,message_id,version));
    CREATE INDEX IF NOT EXISTS history_aliases_logical ON history_message_aliases(logical_id,variant_id);
    CREATE TABLE IF NOT EXISTS history_web_native_links(
      native_namespace TEXT NOT NULL,native_id TEXT NOT NULL,native_version INTEGER NOT NULL,
      web_namespace TEXT NOT NULL,web_id TEXT NOT NULL,web_version INTEGER NOT NULL,evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
      PRIMARY KEY(native_namespace,native_id,native_version),
      FOREIGN KEY(native_namespace,native_id,native_version) REFERENCES history_message_versions(message_namespace,message_id,version),
      FOREIGN KEY(web_namespace,web_id,web_version) REFERENCES history_message_versions(message_namespace,message_id,version));
    CREATE INDEX IF NOT EXISTS history_web_native_web ON history_web_native_links(web_namespace,web_id,web_version);`);
}
export function logicalIdentity(db:DatabaseSync,ref:MessageVersionRef) {
  if(!exists(db,'history_message_aliases'))return undefined;
  const row=db.prepare('SELECT logical_id,variant_id FROM history_message_aliases WHERE message_namespace=? AND message_id=? AND message_version=?').get(ref.namespace,ref.id,ref.version) as any;
  return row?{id:row.logical_id,variant:row.variant_id}:undefined;
}
export function logicalIdentityRefKey(ref:MessageVersionRef):string {
  return JSON.stringify([ref.namespace,ref.id,ref.version]);
}
export function logicalIdentities(db:DatabaseSync,refs:MessageVersionRef[]):Map<string,{id:string;variant:string}> {
  const out=new Map<string,{id:string;variant:string}>();
  if(!refs.length||!exists(db,'history_message_aliases'))return out;
  const byNs=new Map<string,MessageVersionRef[]>();
  for(const r of refs){let list=byNs.get(r.namespace);if(!list){list=[];byNs.set(r.namespace,list);}list.push(r);}
  for(const [ns,list] of byNs){
    for(let i=0;i<list.length;i+=200){
      const chunk=list.slice(i,i+200);
      const ids=[...new Set(chunk.map(r=>r.id))];
      const wanted=new Set(chunk.map(r=>JSON.stringify([r.id,r.version])));
      const placeholders=ids.map(()=>'?').join(',');
      const rows=db.prepare(`SELECT message_id,message_version,logical_id,variant_id FROM history_message_aliases WHERE message_namespace=? AND message_id IN (${placeholders})`).all(ns,...ids) as any[];
      for(const row of rows){
        if(wanted.has(JSON.stringify([row.message_id,row.message_version])))
          out.set(logicalIdentityRefKey({namespace:ns,id:row.message_id,version:row.message_version}),{id:row.logical_id,variant:row.variant_id});
      }
    }
  }
  return out;
}
type NativeProof={engine:string;sessionId:string;providerId:string|null;rawSha256:string;turnId?:string|null;forwardedId?:string|null;inputTextSha256?:string|null};
/** The provider's session is the source origin; a profile/file/offset is only a
 * representation. No text, timestamp or content hash establishes identity.
 * Different exact raw records remain separate variants, including opaque data. */
export function identifyNativeMessage(db:DatabaseSync,ref:MessageVersionRef,proof:NativeProof,options:{directWebLink?:boolean}={}) {
  if(!['codex','claude'].includes(proof.engine)||!proof.providerId||typeof proof.providerId!=='string'||!proof.providerId.trim()||
    !/^[a-f0-9-]{36}$/i.test(proof.sessionId)||!/^[a-f0-9]{64}$/.test(proof.rawSha256))return {identified:false};
  if(!exists(db,'history_message_aliases'))installNativeIdentity(db);
  rehydrateColdVersion(db,ref.namespace,ref.id,ref.version);
  const row=db.prepare(`SELECT m.kind,m.conversation_id,c.project_id,v.blocks_json FROM history_messages m
    JOIN history_conversations c ON c.namespace=m.conversation_namespace AND c.id=m.conversation_id
    JOIN ${historyVersionsTable(db)} v ON v.message_namespace=m.namespace AND v.message_id=m.id AND v.version=? WHERE m.namespace=? AND m.id=?`).get(ref.version,ref.namespace,ref.id) as any;
  if(!row||row.conversation_id!==proof.sessionId||!ref.namespace.startsWith('native:'+proof.engine+':'))return {identified:false};
  const identity={kind:'native-provider-message-v1',engine:proof.engine,project:row.project_id,session:proof.sessionId,role:row.kind,providerId:proof.providerId};
  const id=hash(identity),variant=proof.rawSha256;
  db.prepare('INSERT OR IGNORE INTO history_logical_messages VALUES(?,?)').run(id,JSON.stringify(identity));
  const evidence=JSON.stringify({kind:'provider-id-and-session-origin',...proof});
  const old=logicalIdentity(db,ref);
  if(old&&(old.id!==id||old.variant!==variant))throw Error('Native logical identity conflict');
  db.prepare('INSERT OR IGNORE INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(ref.namespace,ref.id,ref.version,id,variant,evidence);
  if(proof.forwardedId&&proof.inputTextSha256) {
    const verifiedInput={forwardedId:proof.forwardedId,textSha256:proof.inputTextSha256,sourceRecordSha256:proof.rawSha256};
    const stored=JSON.parse((db.prepare('SELECT evidence_json FROM history_message_aliases WHERE message_namespace=? AND message_id=? AND message_version=?').get(ref.namespace,ref.id,ref.version) as any).evidence_json);
    if(stored.verifiedInput&&JSON.stringify(stored.verifiedInput)!==JSON.stringify(verifiedInput))throw Error('Native input proof conflict');
    if(!stored.verifiedInput)db.prepare('UPDATE history_message_aliases SET evidence_json=? WHERE message_namespace=? AND message_id=? AND message_version=?').run(JSON.stringify({...stored,verifiedInput}),ref.namespace,ref.id,ref.version);
  }

  // A marker by itself is not a delivery receipt. Require the existing durable
  // web ID, engine/session/project and the same confirmed native turn. Preserve
  // an edited or image-bearing public representation independently.
  if(options.directWebLink!==false&&row.kind==='user'&&proof.forwardedId&&proof.turnId&&exists(db,'message_journal')&&exists(db,'conversations')) {
    const web=db.prepare(`SELECT j.*,c.data AS conversation_data,v.blocks_json FROM message_journal j
      JOIN conversations c ON c.id=j.conversation_id JOIN ${historyVersionsTable(db)} v ON v.message_namespace=j.history_namespace AND v.message_id=j.history_id AND v.version=j.history_version
      WHERE j.id=?`).get(proof.forwardedId) as any;
    if(web) {
      const metadata=JSON.parse(web.data),conversation=JSON.parse(web.conversation_data),blocks=JSON.parse(web.blocks_json),native=JSON.parse(row.blocks_json);
      const text=(b:any[])=>b.filter(x=>x.type==='text').map(x=>x.text).join('\n');
      const simple=(b:any[])=>b.every(x=>['text','native_source'].includes(x.type));
      if((metadata.role==='user'||metadata.role==='system')&&metadata.nativeTurnId===proof.turnId&&conversation.nativeId===proof.sessionId&&conversation.engine===proof.engine&&conversation.project===row.project_id&&
        simple(blocks)&&simple(native)&&text(blocks)===text(native)) {
        const webRef={namespace:web.history_namespace,id:web.history_id,version:web.history_version},prior=logicalIdentity(db,webRef);
        if(!prior||prior.id===id) {
          db.prepare('INSERT OR IGNORE INTO history_message_aliases VALUES(?,?,?,?,?,?)').run(webRef.namespace,webRef.id,webRef.version,id,'web:'+hash(blocks),evidence);
          db.prepare('INSERT OR IGNORE INTO history_web_native_links VALUES(?,?,?,?,?,?,?)').run(ref.namespace,ref.id,ref.version,webRef.namespace,webRef.id,webRef.version,evidence);
        }
      }
    }
  }
  return {identified:true,logicalId:id,variant};
}
/** One exact forwarded ID only. This is candidate evidence; the identity writer
 * still requires a matching persisted web delivery turn before hiding a copy. */
export function forwardedMessageId(row:any):string|null {
  const structured=row.clientUserMessageId??row.payload?.clientUserMessageId;
  const content=row.payload?.content??row.message?.content;
  const text=typeof content==='string'?content:Array.isArray(content)?content.filter((b:any)=>['text','input_text'].includes(b.type)).map((b:any)=>b.text??'').join('\n'):'';
  const matches=[...text.matchAll(/(?:^|\n)\[AgentWorkspace message_id=([^\]\r\n]+)\]\r?(?=\n)/g)].map(m=>m[1]);
  if(matches.length>1)return null;
  if(structured!==undefined&&(typeof structured!=='string'||!structured||matches.length&&matches[0]!==structured))return null;
  return structured??matches[0]??null;
}
/** Explicit bounded migration over retained occurrence evidence. Does not open
 * native files or reinterpret raw bytes. Missing provider/session proof stays
 * unknown. Replay only adds absent aliases; original rows remain byte-identical. */
export function backfillNativeIdentities(db:DatabaseSync,options:{after?:number;limit?:number}={}) {
  const after=options.after??0,limit=options.limit??256;
  if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>4096)throw Error('Invalid identity migration bound');
  installNativeIdentity(db);
  const rows=db.prepare(`SELECT rowid AS cursor,* FROM history_source_occurrences WHERE rowid>? AND source_surface IN ('codex-jsonl','claude-jsonl') ORDER BY rowid LIMIT ?`).all(after,limit) as any[];
  let identified=0,unknown=0;
  db.exec('SAVEPOINT native_identity_backfill');
  try {
    for(const row of rows) {
      const source=JSON.parse(row.payload_json);
      if(row.identity_evidence!=='provider-id-and-exact-source-range'||!source.artifact||source.nativeId!==row.source_message_id||
        !db.prepare("SELECT 1 FROM history_artifacts WHERE namespace=? AND id=? AND kind='native_original'").get(source.artifact.namespace,source.artifact.id)) {unknown++;continue;}
      const result=identifyNativeMessage(db,{namespace:row.message_namespace,id:row.message_id,version:row.message_version},
        {engine:row.source_surface.split('-')[0],sessionId:row.source_session_id,providerId:row.source_message_id,rawSha256:source.sha256,turnId:source.nativeTurnId,forwardedId:source.forwardedMessageId});
      result.identified?identified++:unknown++;
    }
    db.exec('RELEASE native_identity_backfill');
  } catch(error){db.exec('ROLLBACK TO native_identity_backfill; RELEASE native_identity_backfill');throw error;}
  return {after:rows.at(-1)?.cursor??after,complete:rows.length<limit,processed:rows.length,identified,unknown};
}
