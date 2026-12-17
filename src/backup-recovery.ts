import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {Config} from './config.ts';

export type BackupRecoveryOwner={id:string;pid:number};
export function trackBackupExport(cfg:Config,root:string,owner?:BackupRecoveryOwner) {
  if(!owner)return;
  if(!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(owner.id)||!Number.isSafeInteger(owner.pid)||owner.pid<1)
    throw Error('Invalid backup recovery owner');
  const folder=path.join(cfg.runtime,'backup-attempts-v1');
  if(fs.existsSync(folder)&&fs.lstatSync(folder).isSymbolicLink())throw Error('Linked backup attempt directory');
  fs.mkdirSync(folder,{recursive:true});
  const file=path.join(folder,owner.id+'.json'),st=fs.lstatSync(root,{bigint:true});
  const record={format:'agent-workspace-backup-attempt-v1',id:owner.id,publisherPid:owner.pid,exporterPid:process.pid,exporting:true,
    resources:{export:{path:path.resolve(root),dev:String(st.dev),ino:String(st.ino),identityFormat:'node-stat-v1'}}};
  fs.writeFileSync(file,JSON.stringify(record),{flag:'wx',flush:true});
  return {
    ready(){
      record.exporting=false;const tmp=file+'.'+randomUUID()+'.tmp';
      try{fs.writeFileSync(tmp,JSON.stringify(record),{flag:'wx',flush:true});fs.renameSync(tmp,file);}
      finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
    },
    discard(){fs.unlinkSync(file);},
  };
}
