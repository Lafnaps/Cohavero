import {diagnosticEvent,currentDiagnosticTraceId,diagnosticTraceHeader} from './stall-diagnostics.ts';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type {Config} from './config.ts';
import {json} from './http.ts';
import {stripHopByHopHeaders} from './http-security.ts';
import {dataLimits} from './data-limits.ts';

export const WEB_UI_VERSION_HEADER = 'x-web-ui-version';

/**
 * Computes a stable short fingerprint of the live web UI bundle from `index.html`.
 * Changes whenever Vite emits new hashed JS/CSS assets; stays identical across
 * restarts with the same assets so open tabs never show false update prompts.
 */
export function readWebUiVersion(assetsDir: string): string | null {
  try {
    const html = fs.readFileSync(path.join(assetsDir, 'index.html'));
    if (!html.length) return null;
    return createHash('sha256').update(html).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

export function proxyTimeouts(cfg:Pick<Config,'webProxyHeaderTimeoutMs'|'webProxyIdleTimeoutMs'> & Partial<Pick<Config,'attachmentMaxMiB'>>){
  const value=(n:number|undefined,fallback:number)=>{
    if(n===undefined)return fallback;
    if(!Number.isSafeInteger(n)||n<1||n>2147483647)throw Error('Web proxy timeout must be a positive integer in milliseconds');
    return n;
  };
  const maxBodyBytes=Math.max(dataLimits(cfg).attachmentBytes+1024*1024,64*1024*1024);
  return {headers:value(cfg.webProxyHeaderTimeoutMs,30000),idle:value(cfg.webProxyIdleTimeoutMs,60000),maxBodyBytes};
}

// One forward only. A lost acknowledgement cannot authorize replaying a write.
export function proxyApi(
  req:http.IncomingMessage,
  res:http.ServerResponse,
  port:number,
  limits:ReturnType<typeof proxyTimeouts>,
  extraHeaders?:Record<string,string>,
){
  diagnosticEvent('proxy.received');
  const rawLength=req.headers['content-length'];
  if(rawLength!==undefined){
    const declared=Number(Array.isArray(rawLength)?rawLength[0]:rawLength);
    if(!Number.isFinite(declared)||declared<0||declared>limits.maxBodyBytes){
      res.setHeader('Connection','close');
      const tooLarge=declared>limits.maxBodyBytes;
      json(res,tooLarge?413:400,{error:tooLarge?'Request entity too large':'Invalid Content-Length',notAccepted:true,errorKey:tooLarge?'proxy.tooLarge':'proxy.length',errorParams:{}});
      return;
    }
  }
  let timer:ReturnType<typeof setTimeout>|undefined,upstream:http.IncomingMessage|undefined,done=false;
  let phase:'upload'|'headers'|'body'='upload';
  const write=!['GET','HEAD','OPTIONS'].includes(req.method||'GET');
  const clear=()=>{clearTimeout(timer);timer=undefined;};
  const close=()=>{clear();req.unpipe(forward);forward.destroy();upstream?.destroy();};
  const fail=(status:number,code:string)=>{
    if(done)return;done=true;diagnosticEvent(status===504?'proxy.timeout':'proxy.error',{status});
    close();
    if(res.destroyed)return;
    if(res.headersSent){res.destroy();return;}
    // Do not keep a partially consumed upload socket around after rejecting it.
    res.setHeader('Connection','close');
    const errorKey=write?'proxy.writeUnknown':code==='upstream_timeout'?'proxy.readTimeout':code==='upstream_incomplete'?'proxy.incomplete':'proxy.unavailable';
    json(res,status,{code,outcome:write?'unknown':'unavailable',retryable:false,errorKey,errorParams:{},error:write
      ?'Action confirmation was not received. Check its state before retrying.'
      :status===504?'Manager did not respond in time. No response received.'
      :'Session manager is unavailable. No response received.'});
  };
  const arm=(ms:number)=>{clear();timer=setTimeout(()=>fail(phase==='upload'?408:504,'upstream_timeout'),ms);timer.unref();};
  // Strip hop-by-hop headers (HTTP/2 safety) and strip `origin` (already validated by web.ts)
  // so manager can strictly forbid direct cross-origin browser requests.
  const forwardedReqHeaders=stripHopByHopHeaders(req.headers,['origin']);
  const forward=http.request({hostname:'127.0.0.1',port,path:req.url,method:req.method,headers:{...forwardedReqHeaders,host:`127.0.0.1:${port}`,...(currentDiagnosticTraceId()?{[diagnosticTraceHeader]:currentDiagnosticTraceId()}:{} )}},response=>{
    diagnosticEvent('proxy.upstream_headers',{status:response.statusCode});
    upstream=response;
    if(done||res.destroyed){close();return;}
    phase='body';arm(limits.idle);
    response.on('error',()=>fail(502,'upstream_incomplete'));
    response.once('aborted',()=>fail(502,'upstream_incomplete'));
    response.once('close',()=>{if(!response.complete)fail(502,'upstream_incomplete');});
    response.on('data',()=>{if(!done)arm(limits.idle);});
    response.once('end',clear);
    const cleanedHeaders=stripHopByHopHeaders(response.headers);
    const lowerKeys=new Set(Object.keys(cleanedHeaders).map(k=>k.toLowerCase()));
    if(!lowerKeys.has('x-content-type-options'))cleanedHeaders['x-content-type-options']='nosniff';
    if(!lowerKeys.has('x-frame-options'))cleanedHeaders['x-frame-options']='DENY';
    if(!lowerKeys.has('referrer-policy'))cleanedHeaders['referrer-policy']='no-referrer';
    if(extraHeaders){
      for(const [k,v] of Object.entries(extraHeaders)){
        if(v)cleanedHeaders[k.toLowerCase()]=v;
      }
    }
    res.writeHead(response.statusCode||502,cleanedHeaders);
    response.pipe(res);
  });
  forward.on('error',()=>fail(503,'upstream_unavailable'));
  // The final-header deadline starts after upload, not at the first upload byte.
  forward.once('finish',()=>{diagnosticEvent('proxy.upstream_sent');if(!done&&phase==='upload'){phase='headers';arm(req.url?.split('?')[0]==='/api/health'?Math.min(limits.headers,10000):limits.headers);}});
  req.on('data',()=>{if(!done&&phase==='upload')arm(limits.idle);});
  forward.on('drain',()=>{if(!done&&phase==='upload')arm(limits.idle);});
  req.once('aborted',()=>{done=true;close();res.destroy();});
  req.on('error',()=>{done=true;close();res.destroy();});
  res.once('close',()=>{diagnosticEvent('proxy.downstream_closed');done=true;close();});
  res.once('finish',clear);
  arm(limits.idle);req.pipe(forward);
}
