import type {Config} from './config.ts';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
export interface FileDigestControl {
  signal?: AbortSignal;
  deadline?: number;
}
function checkFileDigestControl(options?: FileDigestControl): void {
  if (options?.signal?.aborted) {
    throw Object.assign(Error('Backup request aborted by client'), {name: 'AbortError', code: 'BACKUP_ABORTED'});
  }
  if (options?.deadline !== undefined && Date.now() >= options.deadline) {
    throw Object.assign(Error('Backup export timeout'), {code: 'BACKUP_TIMEOUT'});
  }
}
export async function fileDigest(file:string, options?:FileDigestControl) {
  checkFileDigestControl(options);
  const hash=createHash('sha256');
  const stream=fs.createReadStream(file);
  const signal=options?.signal;
  let closed=false;
  const closedPromise=new Promise<void>((resolve)=>{
    stream.once('close',()=>{closed=true;resolve();});
  });
  const onAbort=()=>{
    stream.destroy(Object.assign(Error('Backup request aborted by client'),{name:'AbortError',code:'BACKUP_ABORTED'}));
  };
  if(signal){
    if(signal.aborted){onAbort();}
    else signal.addEventListener('abort',onAbort,{once:true});
  }
  try{
    for await(const chunk of stream){
      checkFileDigestControl(options);
      hash.update(chunk);
    }
    checkFileDigestControl(options);
    return hash.digest('hex');
  }finally{
    signal?.removeEventListener('abort',onAbort);
    if(!stream.destroyed)stream.destroy();
    if(!closed)await closedPromise;
  }
}
export function dataLimits(cfg:Partial<Pick<Config,'attachmentMaxMiB'|'historyReadConcurrency'>>) {
  const attachmentMiB=cfg.attachmentMaxMiB ?? 256;
  const historyReadConcurrency=cfg.historyReadConcurrency ?? 3;
  if(!Number.isSafeInteger(attachmentMiB)||attachmentMiB<1||!Number.isSafeInteger(attachmentMiB*1024*1024))
    throw Error('attachmentMaxMiB: must be a positive integer (MiB)');
  if(!Number.isSafeInteger(historyReadConcurrency)||historyReadConcurrency<1)
    throw Error('historyReadConcurrency: must be a positive integer');
  return {attachmentMiB,attachmentBytes:attachmentMiB*1024*1024,historyReadConcurrency};
}
