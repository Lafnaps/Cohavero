import path from 'node:path';
import fs from 'node:fs';
import type {Conversation,Profile} from './types.ts';

export type GeminiOption={value:string;name:string};
export type GeminiConfigOption={id:string;name:string;category?:string;type:'select';currentValue:string;options:GeminiOption[]};
export type GeminiSessionState={sessionId?:string;models?:{currentModelId:string;availableModels:Array<{modelId:string;name:string}>};configOptions:GeminiConfigOption[]};
export const geminiUnknownSetting={value:null,status:'unknown' as const,source:null};
export function geminiState(value:unknown):GeminiSessionState {
  if(!value||typeof value!=='object')throw Error('Gemini: missing session state');
  const state=value as GeminiSessionState;
  if(!Array.isArray(state.configOptions)||state.configOptions.length>64)throw Error('Gemini: config options unavailable');
  const ids=new Set<string>();
  for(const item of state.configOptions) {
    if(!item||typeof item.id!=='string'||ids.has(item.id)||item.type!=='select'||typeof item.currentValue!=='string'||
      !Array.isArray(item.options)||item.options.length>256||!item.options.every(o=>typeof o.value==='string'&&typeof o.name==='string')||
      !item.options.some(o=>o.value===item.currentValue))throw Error('Gemini: unsupported or ambiguous config option');
    ids.add(item.id);
  }
  return state;
}
export function geminiNativePath(profile:Pick<Profile,'path'> & {geminiAppDataDir?:string},sessionId:string) {
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId))throw Error('Gemini: exact native UUID required');
  const app=profile.geminiAppDataDir||'antigravity-cli';
  if(!path.isAbsolute(profile.path)||!app||/[\\/:]|^\.{1,2}$/.test(app))throw Error('Gemini: isolated profile paths required');
  const file=path.join(profile.path,app,'conversations',sessionId+'.db');
  return file;
}
export function requireGeminiHistory(profile:Pick<Profile,'path'> & {geminiAppDataDir?:string},sessionId:string) {
  const file=geminiNativePath(profile,sessionId),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink())throw Error('Gemini: exact native history unavailable');
  const resolved=fs.realpathSync(file),root=fs.realpathSync(profile.path);
  if(!resolved.toLowerCase().startsWith(root.toLowerCase()+path.sep))throw Error('Gemini: history outside profile');
  return file;
}
export function geminiIdentity(c:Conversation) {
  return JSON.stringify([c.id,c.engine,c.nativeId,c.profile,c.cwd,c.executionHostId||null,c.model,c.effort,c.profileBinding??null,c.geminiModelSelection??null]);
}
