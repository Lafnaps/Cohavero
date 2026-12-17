import {parentPort,workerData} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
import {register} from 'tsx/esm/api';

const unregister=register();
try {
  if(!parentPort||workerData?.backupExport!==true)throw Error('Backup worker ownership missing');
  const request=workerData.request;
  let value;
  if(request.operation==='canonical') {
    const {exportCanonicalStorage}=await import('./storage-backup.ts');
    const {exportSqliteStorage}=await import('./sqlite-storage-backup.ts');
    const db=new DatabaseSync(request.snapshot,{readOnly:true});
    try {
      db.exec('PRAGMA query_only=ON');
      const inventory=request.inventory;
      const sqliteStorage=await exportSqliteStorage(db,request.root,request.dataRoot,request.deadline);
      value={canonicalStorage:exportCanonicalStorage(db,request.root,request.dataRoot,inventory),sqliteStorage,inventory};
    } finally {db.close();}
  } else throw Error('Unknown backup worker operation');
  parentPort.postMessage({kind:'result',value});
} catch(error) {
  parentPort?.postMessage({kind:'failure',message:String(error?.message||error)});
  process.exitCode=1;
} finally {await unregister();}
