import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {childEnv,type Config} from './config.ts';
import {guardPostExitPipeClose,killProcessTree} from './process-lifecycle.ts';
import {resolveEngineExecutable} from './engine-versions.ts';
import type {GeminiProfileBinding,GeminiModelSelection} from './types.ts';

function resolveGeminiExecutable(cfg: Config): string {
  if (cfg.runtime || cfg.engineRoot) {
    return resolveEngineExecutable(cfg, 'gemini').executable || cfg.gemini || '';
  }
  return cfg.gemini || '';
}

export type GeminiCliCatalog={schemaVersion:1;engine:'gemini';source:'cli_models';scope:'installation';profileId:string;
  revision:string;executableSha256:string;observedAt:string;expiresAt:string;variants:Array<{id:string;label:string}>;
  authStatus:'unknown';sessionAcknowledged:false};
const refused=(message:string)=>Object.assign(Error(message),{status:409,notAccepted:true});
const fingerprint=(file:string)=>{const s=fs.statSync(file);if(!s.isFile())throw refused('Gemini executable unavailable');return JSON.stringify([fs.realpathSync(file),s.size,s.mtimeMs,s.ctimeMs,s.ino]);};
export function parseGeminiModels(text:string) {
  const variants:Array<{id:string;label:string}>=[],seen=new Set<string>();
  for(const raw of text.split(/\r?\n/)){
    const line=raw;if(!line||line==='Fetching available models...')continue;
    const parts=line.split('\t');
    if(parts.length!==2||!parts[0]||/\s/.test(parts[0])||parts[0].length>240||!parts[1]||parts[1].length>500||/[\x00-\x1f\x7f]/.test(parts.join(''))||seen.has(parts[0]))throw refused('Gemini models returned an invalid or ambiguous catalog');
    seen.add(parts[0]);variants.push({id:parts[0],label:parts[1]});
  }
  if(!variants.length||variants.length>256)throw refused('Gemini model catalog is empty or exceeds the supported bound');
  return variants;
}
type CachedGeminiCatalog={fingerprint:string;sha:string;variants:GeminiCliCatalog['variants'];observed:number};
/** Explicit UI acquisition only. This command advertises installation variants;
 * it does not authenticate a profile or acknowledge session/inference settings. */
export class GeminiCliCatalogReader {
  private cached?:CachedGeminiCatalog;
  private inflight?:Promise<CachedGeminiCatalog>;private failure?:{until:number;error:Error};private gen=0;
  constructor(private cfg:Config,private io={spawn,now:Date.now},private timeout=10000,private ttl=1200000){}
  invalidate():void{this.gen++;this.cached=undefined;this.failure=undefined;}
  async probeExecutable(file:string,timeout=this.timeout):Promise<Array<{id:string;label:string}>>{
    if(!file)throw refused('Gemini executable is not configured');
    const scratchHome=fs.mkdtempSync(path.join(os.tmpdir(),'cohavero-gemini-smoke-'));
    try {
      const probeEnv:NodeJS.ProcessEnv={
        ...childEnv(this.cfg),
        USERPROFILE:scratchHome,
        HOME:scratchHome,
        APPDATA:path.join(scratchHome,'AppData','Roaming'),
        LOCALAPPDATA:path.join(scratchHome,'AppData','Local'),
      };
      if(process.platform==='win32'){
        const parsed=path.parse(scratchHome);
        if(parsed.root){
          probeEnv.HOMEDRIVE=parsed.root.replace(/[\\/]$/,'');
          probeEnv.HOMEPATH=scratchHome.slice(probeEnv.HOMEDRIVE.length)||'\\';
        }
      }
      const stdout=await new Promise<string>((resolve,reject)=>{
        const child=this.io.spawn(file,['models'],{env:probeEnv,windowsHide:true,stdio:['ignore','pipe','pipe']});
        let output='',bytes=0,problem:Error|undefined,settled=false;
        const finish=(code:number|null)=>{
          if(settled)return;
          settled=true;
          clearTimeout(timer);
          pipeGuard.dispose();
          if(problem)reject(problem);
          else if(code!==0)reject(refused('Gemini models failed; authentication and availability remain unknown'));
          else resolve(output);
        };
        const pipeGuard=guardPostExitPipeClose(child,{graceMs:500,onForcedClose:(code)=>finish(code),onUnconfirmedExit:()=>{if(settled)return;settled=true;clearTimeout(timer);reject(problem??refused('Gemini model catalog process termination could not be confirmed'));}});
        const fail=(message:string)=>{problem??=refused(message);pipeGuard.onTeardown(killProcessTree(child));};
        const timer=setTimeout(()=>fail('Gemini model catalog timed out; no session was requested'),timeout);
        timer.unref?.();
        child.stdout?.on('data',data=>{bytes+=data.length;if(bytes>256*1024)fail('Gemini model catalog exceeds output limit');else output+=data.toString();});
        child.stderr?.on('data',data=>{bytes+=data.length;if(bytes>256*1024)fail('Gemini model catalog exceeds output limit');});
        child.once('error',error=>{problem=error;});
        child.once('close',code=>finish(code));
      });
      return parseGeminiModels(stdout);
    } finally {
      for(let attempt=0;attempt<20;attempt++){
        try{await fs.promises.rm(scratchHome,{recursive:true,force:true});}catch{}
        if(!fs.existsSync(scratchHome))break;
        await new Promise(r=>setTimeout(r,100));
      }
    }
  }
  private async acquire(refresh = false):Promise<CachedGeminiCatalog>{
    const file=resolveGeminiExecutable(this.cfg);if(!file)throw refused('Gemini executable is not configured');
    const pin=fingerprint(file);
    if(!refresh&&this.cached?.fingerprint===pin&&this.io.now()-this.cached.observed<this.ttl)return this.cached;
    if(!refresh&&this.failure&&this.io.now()<this.failure.until)throw this.failure.error;
    if(!refresh&&this.inflight)return this.inflight;
    const myGen=++this.gen;
    if(refresh){this.cached=undefined;this.failure=undefined;}
    const run=(async():Promise<CachedGeminiCatalog>=>{
      const hash=createHash('sha256');for await(const chunk of fs.createReadStream(file))hash.update(chunk);
      const sha=hash.digest('hex');if(fingerprint(file)!==pin)throw refused('Gemini executable changed while reading its catalog');
      const scratchHome=fs.mkdtempSync(path.join(os.tmpdir(),'cohavero-gemini-catalog-'));
      let stdout:string;
      try {
        const probeEnv:NodeJS.ProcessEnv={
          ...childEnv(this.cfg),
          USERPROFILE:scratchHome,
          HOME:scratchHome,
          APPDATA:path.join(scratchHome,'AppData','Roaming'),
          LOCALAPPDATA:path.join(scratchHome,'AppData','Local'),
        };
        if(process.platform==='win32'){
          const parsed=path.parse(scratchHome);
          if(parsed.root){
            probeEnv.HOMEDRIVE=parsed.root.replace(/[\\/]$/,'');
            probeEnv.HOMEPATH=scratchHome.slice(probeEnv.HOMEDRIVE.length)||'\\';
          }
        }
        stdout=await new Promise<string>((resolve,reject)=>{
          const child=this.io.spawn(file,['models'],{env:probeEnv,windowsHide:true,stdio:['ignore','pipe','pipe']});
          let output='',bytes=0,problem:Error|undefined,settled=false;
          const finish=(code:number|null)=>{
            if(settled)return;
            settled=true;
            clearTimeout(timer);
            pipeGuard.dispose();
            if(problem)reject(problem);
            else if(code!==0)reject(refused('Gemini models failed; authentication and availability remain unknown'));
            else resolve(output);
          };
          const pipeGuard=guardPostExitPipeClose(child,{graceMs:500,onForcedClose:(code)=>finish(code),onUnconfirmedExit:()=>{if(settled)return;settled=true;clearTimeout(timer);reject(problem??refused('Gemini model catalog process termination could not be confirmed'));}});
          const fail=(message:string)=>{problem??=refused(message);pipeGuard.onTeardown(killProcessTree(child));};
          const timer=setTimeout(()=>fail('Gemini model catalog timed out; no session was requested'),this.timeout);
          timer.unref?.();
          child.stdout?.on('data',data=>{bytes+=data.length;if(bytes>256*1024)fail('Gemini model catalog exceeds output limit');else output+=data.toString();});
          child.stderr?.on('data',data=>{bytes+=data.length;if(bytes>256*1024)fail('Gemini model catalog exceeds output limit');});
          child.once('error',error=>{problem=error;});
          child.once('close',code=>finish(code));
        });
      } finally {
        for(let attempt=0;attempt<20;attempt++){
          try{await fs.promises.rm(scratchHome,{recursive:true,force:true});}catch{}
          if(!fs.existsSync(scratchHome))break;
          await new Promise(r=>setTimeout(r,100));
        }
      }
      if(fingerprint(file)!==pin)throw refused('Gemini executable changed while reading its catalog');
      const entry:CachedGeminiCatalog={fingerprint:pin,sha,variants:parseGeminiModels(stdout),observed:this.io.now()};
      if(this.gen===myGen){this.cached=entry;this.failure=undefined;}
      return entry;
    })().catch(error=>{
      if(this.gen===myGen){this.cached=undefined;this.failure={until:this.io.now()+30000,error};}
      throw error;
    }).finally(()=>{if(this.inflight===run)this.inflight=undefined;});
    this.inflight=run;
    return run;
  }
  private snapshot(profile:GeminiProfileBinding,c:CachedGeminiCatalog|undefined=this.cached):GeminiCliCatalog {
    const file=resolveGeminiExecutable(this.cfg);
    if(!c||!file||c.fingerprint!==fingerprint(file)||this.io.now()-c.observed>=this.ttl)throw refused('Gemini catalog expired; explicitly refresh the model list');
    const revision=createHash('sha256').update(JSON.stringify([c.sha,c.observed,c.variants,profile])).digest('hex');
    return {schemaVersion:1,engine:'gemini',source:'cli_models',scope:'installation',profileId:profile.id,revision,executableSha256:c.sha,
      observedAt:new Date(c.observed).toISOString(),expiresAt:new Date(c.observed+this.ttl).toISOString(),variants:structuredClone(c.variants),authStatus:'unknown',sessionAcknowledged:false};
  }
  async read(profile:GeminiProfileBinding,options:{refresh?:boolean}={}){const entry=await this.acquire(!!options.refresh);return this.snapshot(profile,entry);}
  /** Writes validate an already acquired exact catalog, never start a process. */
  selection(profile:GeminiProfileBinding,value:any):GeminiModelSelection {
    const c=this.snapshot(profile);
    if(!value||value.kind!=='cli_variant'||typeof value.id!=='string'||Object.keys(value).sort().join(',')!=='catalogRevision,id,kind'||
      value.catalogRevision!==c.revision||!c.variants.some(v=>v.id===value.id))throw refused('Gemini variant/catalog binding changed; refresh the explicit model list');
    return {kind:'cli_variant',id:value.id};
  }
}
