import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';

export type TypedStorageRoot={table:string;key:string[];keyColumns:string[];column:string;rowSha256:string;valueSha256:string;jsonPath:string;ref:Record<string,unknown>};
const tableExists=(db:DatabaseSync,name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export const storageReferenceSources=[
 {table:'history_artifacts',keys:['namespace','id'],column:'metadata_json'},
 {table:'attachments',keys:['id'],column:'data'},
 {table:'harness_native_sources',keys:['id'],column:'data'},
 {table:'events',keys:['seq'],column:'body'},
 {table:'release_catalog',keys:['release_id'],column:'metadata_json'},
 {table:'release_catalog_files',keys:['release_id','relative'],column:'content_ref_json'},
 {table:'history_native_archive_appends',keys:['operation_id'],column:'ref_json'},
] as const;
function retainedReleaseClaim(ref:Record<string,unknown>,path:string,allowed:boolean) {
 return allowed&&path==='$["oldManifestClaim"]'&&ref.format==='cohavero-independent-release'&&
  typeof ref.commit==='string'&&ref.commit.length===40&&/^[a-f0-9]{40}$/.test(ref.commit)&&typeof ref.sha256==='string'&&ref.sha256.length===64&&/^[a-f0-9]{64}$/.test(ref.sha256)&&
  !['version','logicalBytes','logicalSha256','storeId','objectId','recipeId','contentId','archiveId','database','file','archiveOffset','archiveBytes'].some(k=>Object.hasOwn(ref,k));
}
function* walk(value:unknown,path='$',storageSlot=false,releaseClaim=false):Generator<{path:string;ref:Record<string,unknown>}> {
 if(!value||typeof value!=='object')return;
 if(!Array.isArray(value)) {
  const ref=value as Record<string,unknown>;
  if(retainedReleaseClaim(ref,path,releaseClaim)) {
   // Original manifest provenance, not a payload descriptor. Still visit children.
  } else if(typeof ref.format==='string'&&ref.format.startsWith('cohavero-')) {
   if(!['cohavero-blocks','cohavero-sqlite','cohavero-native-archive'].includes(ref.format))throw Error('Unsupported retained storage format at '+path);
   yield {path,ref};
  } else if((storageSlot&&Object.keys(ref).length>0)||(Object.hasOwn(ref,'storeId')&&Object.hasOwn(ref,'objectId'))||(['contentId','recipeId','objectId','archiveId'].some(key=>Object.hasOwn(ref,key))&&Object.hasOwn(ref,'logicalSha256')))throw Error('Unclassified typed storage reference at '+path);
 }
 for(const [key,child] of Object.entries(value))yield* walk(child,path+'['+JSON.stringify(key)+']',key==='storage'||key==='fullBodyStorage'||key==='contentStorage',releaseClaim);
}
/** RO roots from one caller-owned main snapshot. Physical dependencies belong
 * to the corresponding storage reader; canonical IDs are not duplicated here. */
export function* enumerateStorageReferences(db:DatabaseSync):Generator<TypedStorageRoot> {
 for(const source of storageReferenceSources) {
  if(!tableExists(db,source.table))continue;
  const filter=source.table==='events'?" WHERE json_type(body,'$.fullBodyStorage') IS NOT NULL OR EXISTS(SELECT 1 FROM json_tree(body) WHERE (key='format' AND type='text' AND atom GLOB 'cohavero-*') OR key IN ('storage','fullBodyStorage','contentStorage','storeId','contentId','recipeId','logicalSha256'))"
   :source.table==='history_native_archive_appends'?" WHERE state<>'committed'":'';
  for(const row of db.prepare(`SELECT ${source.keys.join(',')},${source.column} FROM ${source.table}${filter}`).iterate() as Iterable<Record<string,any>>) {
   if(row[source.column]===null)continue;
   const key=source.keys.map(k=>String(row[k])),raw=String(row[source.column]),sha=(s:string)=>createHash('sha256').update(s).digest('hex');
   const rowSha256=sha(JSON.stringify({column:source.column,key,value:raw}));
   const parsed=JSON.parse(raw),releaseClaim=source.table==='release_catalog'&&parsed?.releaseFormat==='observed-retained-snapshot'&&parsed?.releaseVerified===false;
   for(const value of walk(parsed,'$',false,releaseClaim))yield {table:source.table,key,keyColumns:[...source.keys],column:source.column,rowSha256,valueSha256:sha(raw),jsonPath:value.path,ref:value.ref};
  }
 }
 // Whole archive roots (including open prefixes without a whole SHA) are
 // separately enumerated by enumerateNativeArchives; never invent a v5 hash.
}
