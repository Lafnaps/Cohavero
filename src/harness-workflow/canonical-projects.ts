import type {DatabaseSync} from 'node:sqlite';
import type {ProjectSpec} from '../catalog.ts';
import type {ProjectManifestRead} from '../harness-runtime/project-manifest.ts';
import {HistoryRepository} from '../harness-history/repository.ts';

/** Vault passports remain authored truth; SQL is the explicitly versioned projection used by History. */
export function updateProjectProjection(db:DatabaseSync,read:ProjectManifestRead) {
  if(read.status!=='known')throw Error('A readable project passport is required');
  const m=read.manifest,old=db.prepare('SELECT manifest_revision,manifest_source_hash FROM history_projects WHERE project_id=?').get(m.projectId) as any;
  return new HistoryRepository(db).project({projectId:m.projectId,name:m.name,description:m.description,
    manifestRevision:String(m.revision),manifestSource:read.sourcePath,manifestSourceHash:read.sourceHash.replace(/^sha256:/,'')},
    old?{revision:old.manifest_revision,sourceHash:old.manifest_source_hash}:undefined);
}
/** Personal/shared imported projects have no fictional Vault or runnable lane. */
export function canonicalProjectCatalog(db:DatabaseSync,files:ProjectSpec[]):ProjectSpec[] {
  const seen=new Set<string>();
  const working:ProjectSpec[]=[];
  for(const p of files) {
    const key=String(p.id||'').trim().toLowerCase();
    if(!key||seen.has(key))continue;
    seen.add(key);
    working.push(p);
  }
  const virtual:ProjectSpec[]=[];
  for(const p of (db.prepare('SELECT * FROM history_projects ORDER BY name,project_id').all() as any[])) {
    const key=String(p.project_id||'').trim().toLowerCase();
    if(!key||seen.has(key))continue;
    seen.add(key);
    virtual.push({
      id:p.project_id,name:p.name,description:p.description,manifestRevision:Number(p.manifest_revision)||1,
      manifestSourceHash:p.manifest_source_hash||'',manifestSource:p.manifest_source,status:'history',registered:true,available:true,
      entry:'',entities:[],warnings:['Saved history only; no binding to an active working lane.']});
  }
  return [...working,...virtual];
}
