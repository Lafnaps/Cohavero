import type {Config} from './config.ts';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
export async function fileDigest(file:string) {
  const hash=createHash('sha256');
  for await(const chunk of fs.createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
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
