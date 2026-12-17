import type {DatabaseSync} from 'node:sqlite';
import type {StorageRef} from '../storage-codec.ts';

/** Existing main mappings only. A present malformed descriptor is an error,
 * never authority to try a stale sidecar/raw representation. */
export function mainEventBodyStorage(db:DatabaseSync,url:string):StorageRef|undefined {
 if(!/^\/api\/conversations\/[0-9a-f-]{36}\/event-body\/[0-9a-f-]{36}$/i.test(url))throw Error('Invalid event body URL');
 const exists=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name);
 let value:unknown;
 if(exists('history_artifacts')) {
  const rows=db.prepare("SELECT metadata_json FROM history_artifacts WHERE kind='event_body' AND json_extract(metadata_json,'$.path')=?").all(url) as any[];
  const refs=rows.map(row=>JSON.parse(row.metadata_json).storage).filter(ref=>ref!==undefined);
  if(refs.some(ref=>JSON.stringify(ref)!==JSON.stringify(refs[0])))throw Error('Ambiguous main event body storage');
  value=refs[0];
 }
 if(value===undefined&&exists('events')) {
  const row=db.prepare("SELECT json_extract(body,'$.fullBodyStorage') AS storage FROM events WHERE conversation_id=? AND json_extract(body,'$.fullBody')=? LIMIT 1").get(url.split('/')[3],url) as any;
  if(row?.storage!==null&&row?.storage!==undefined)value=typeof row.storage==='string'?JSON.parse(row.storage):row.storage;
 }
 if(value===undefined)return;
 if(!value||typeof value!=='object'||Array.isArray(value)||![1,2,3,4,5].includes((value as any).version)||!Number.isSafeInteger((value as any).logicalBytes)||!/^[a-f0-9]{64}$/.test((value as any).logicalSha256))throw Error('Invalid main event body storage');
 return value as StorageRef;
}
