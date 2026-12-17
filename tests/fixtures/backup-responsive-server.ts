import http from 'node:http';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {exportCanonicalStorage} from '../../src/storage-backup.ts';
import {exportCanonicalStorageWorker} from '../../src/backup-export-worker.ts';

const [mode,snapshot,root,dataRoot]=process.argv.slice(2);
fs.mkdirSync(root,{recursive:true});
let busy=false;
const server=http.createServer(async(req,res)=>{
  if(req.url==='/health'){res.end(JSON.stringify({ok:true,busy}));return;}
  if(req.url!=='/export'||busy){res.statusCode=409;res.end();return;}
  busy=true;
  try {
    let result;
    if(mode==='before') {
      const db=new DatabaseSync(snapshot,{readOnly:true});
      try{const inventory:any[]=[];result={canonicalStorage:exportCanonicalStorage(db,root,dataRoot,inventory),inventory};}
      finally{db.close();}
    } else result=await exportCanonicalStorageWorker({snapshot,root,dataRoot,inventory:[]});
    busy=false;res.end(JSON.stringify(result));
  }catch(error:any){busy=false;res.statusCode=500;res.end(JSON.stringify({error:error.message}));}
});
server.listen(0,'127.0.0.1',()=>process.send?.({port:(server.address() as any).port}));
process.on('message',message=>{if(message==='close')server.close(()=>process.exit(0));});
