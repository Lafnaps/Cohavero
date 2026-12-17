import fs from 'node:fs';
import path from 'node:path';
import type {Config} from './config.ts';
import type {GeminiProfileBinding, Profile} from './types.ts';
import {geminiNativePath} from './gemini-protocol.ts';

export type ResolveGeminiProfileResult =
  | {ok: true; binding: GeminiProfileBinding}
  | {
      ok: false;
      code: 'profile_missing' | 'profile_inaccessible' | 'profile_ambiguous' | 'profile_alias_unverifiable';
      reason: string;
    };

function normalizeProfilePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Per-profile resolution with strict root-separation checks (Q3.4):
 * - Sibling ENOENT/ENOTDIR confirms non-aliasing without breaking this chat.
 * - Sibling EACCES/EPERM/EIO/EBUSY fails closed with 'profile_alias_unverifiable' for this chat only.
 * - Duplicate ID or matching canonical root fails closed with 'profile_ambiguous'.
 */
export function resolveGeminiProfileById(
  cfg: Pick<Config, 'gemini' | 'geminiProfiles'>,
  profileId: string,
): ResolveGeminiProfileResult {
  if (!cfg.gemini || !path.isAbsolute(cfg.gemini)) {
    return {ok: false, code: 'profile_missing', reason: 'Gemini executable is not configured'};
  }
  try {
    if (!fs.statSync(cfg.gemini).isFile()) {
      return {ok: false, code: 'profile_missing', reason: 'Gemini executable is missing'};
    }
  } catch (err: any) {
    const code = err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'profile_missing' : 'profile_inaccessible';
    return {ok: false, code, reason: `Gemini executable check failed (${err?.code || 'ERR'})`};
  }

  if (typeof profileId !== 'string' || !/^\.gemini(?:-[A-Za-z0-9_-]+)?$/.test(profileId)) {
    return {ok: false, code: 'profile_missing', reason: 'Invalid Gemini profile id format'};
  }
  const list = Array.isArray(cfg.geminiProfiles) ? cfg.geminiProfiles : [];
  if (!list.length) {
    return {ok: false, code: 'profile_missing', reason: 'No Gemini profiles configured'};
  }

  const seenIds = new Set<string>();
  for (const entry of list) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) {
      return {ok: false, code: 'profile_ambiguous', reason: 'Gemini profile inventory contains invalid id'};
    }
    if (seenIds.has(entry.id)) {
      return {ok: false, code: 'profile_ambiguous', reason: `Duplicate Gemini profile id: ${entry.id}`};
    }
    seenIds.add(entry.id);
  }

  const target = list.find((p) => p.id === profileId);
  if (!target) {
    return {ok: false, code: 'profile_missing', reason: `Gemini profile not found: ${profileId}`};
  }
  if (!target.model || !target.effort || typeof target.appDataDir !== 'string' || !target.appDataDir || !target.path) {
    return {ok: false, code: 'profile_ambiguous', reason: 'Gemini target profile fields are incomplete'};
  }
  try {
    geminiLaunchOptions(target);
    geminiNativePath({path: target.path, geminiAppDataDir: target.appDataDir}, '00000000-0000-0000-0000-000000000000');
  } catch (err: any) {
    return {ok: false, code: 'profile_inaccessible', reason: String(err?.message || err)};
  }

  let targetRoot: string;
  try {
    targetRoot = fs.realpathSync(target.path);
    if (!fs.statSync(targetRoot).isDirectory()) {
      return {ok: false, code: 'profile_inaccessible', reason: 'Gemini target profile path is not a directory'};
    }
  } catch (err: any) {
    const code = err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'profile_missing' : 'profile_inaccessible';
    return {ok: false, code, reason: `Gemini target profile root unavailable (${err?.code || 'ERR'})`};
  }
  const targetKey = normalizeProfilePathKey(targetRoot);
  const requestedTargetKey = normalizeProfilePathKey(target.path);
  if (targetKey !== requestedTargetKey) {
    return {ok: false, code: 'profile_ambiguous', reason: 'Gemini target profile root must be canonical'};
  }

  for (const other of list) {
    if (other === target) continue;
    if (typeof other.path !== 'string' || !other.path.trim()) {
      return {ok: false, code: 'profile_alias_unverifiable', reason: `Sibling Gemini profile ${other.id} has empty path`};
    }
    const otherRequestedKey = normalizeProfilePathKey(other.path);
    if (otherRequestedKey === targetKey) {
      return {ok: false, code: 'profile_ambiguous', reason: `Gemini profile ${other.id} shares root with ${target.id}`};
    }
    try {
      const otherReal = fs.realpathSync(other.path);
      if (normalizeProfilePathKey(otherReal) === targetKey) {
        return {ok: false, code: 'profile_ambiguous', reason: `Gemini profile ${other.id} aliases root of ${target.id}`};
      }
    } catch (err: any) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        continue;
      }
      return {
        ok: false,
        code: 'profile_alias_unverifiable',
        reason: `Cannot verify root separation for sibling Gemini profile ${other.id} (${err?.code || 'ERR'})`,
      };
    }
  }

  return {
    ok: true,
    binding: {id: target.id, path: targetRoot, appDataDir: target.appDataDir},
  };
}

type ProfileOptions=Pick<NonNullable<Config['geminiProfiles']>[number],'addDirs'|'sandbox'|'mode'>;
/** Trusted profile opt-ins, never values from a prompt or permission request. */
export function geminiLaunchOptions(options:ProfileOptions={}) {
  if(options.sandbox!==undefined&&typeof options.sandbox!=='boolean')throw Error('Gemini sandbox must be boolean');
  if(options.mode!==undefined&&!['manual','auto'].includes(options.mode))throw Error('Gemini permission mode must be manual or auto');
  if(options.addDirs!==undefined&&(!Array.isArray(options.addDirs)||options.addDirs.length>32))throw Error('Gemini addDirs must be a bounded array');
  const seen=new Set<string>(),addDirs=(options.addDirs||[]).map(dir=>{
    if(typeof dir!=='string'||!dir||/[\x00-\x1f]/.test(dir)||!path.isAbsolute(dir)||
      process.platform==='win32'&&!/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+[\\/])/.test(dir))throw Error('Gemini addDirs requires absolute directories');
    const requested=path.resolve(dir),resolved=fs.realpathSync(dir),key=process.platform==='win32'?resolved.toLowerCase():resolved;
    if(!fs.statSync(resolved).isDirectory()||key!==(process.platform==='win32'?requested.toLowerCase():requested)||seen.has(key))
      throw Error('Gemini addDirs directory is missing, aliased or duplicated');
    seen.add(key);return resolved;
  });
  return {addDirs,sandbox:options.sandbox!==false,mode:options.mode||'manual'};
}

/** Revalidate the selected inventory at start; no profile/permission fallback. */
export function geminiProfileLaunchOptions(cfg:Pick<Config,'geminiProfiles'>,profile:Profile) {
  const entries=(cfg.geminiProfiles||[]).filter(p=>p.id===profile.id);
  if(entries.length>1)throw Error('Gemini profile launch binding is ambiguous');
  const entry=entries[0];
  if(entry){
    const key=(p:string)=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
    if(!path.isAbsolute(entry.path)||key(entry.path)!==key(profile.path)||key(fs.realpathSync(entry.path))!==key(entry.path)||
      entry.appDataDir!==(profile.geminiAppDataDir||'antigravity-cli'))throw Error('Gemini profile launch binding changed');
  }
  return geminiLaunchOptions(entry);
}

/** Explicit trusted inventory only. No credential reads, discovery, creation or process start. */
export function configuredGeminiProfiles(cfg: Pick<Config,'gemini'|'geminiProfiles'>):Profile[] {
  if(!cfg.geminiProfiles?.length)return [];
  if(!cfg.gemini||!path.isAbsolute(cfg.gemini)||!fs.statSync(cfg.gemini).isFile())throw Error('Gemini executable is not configured');
  const ids=new Set<string>(),roots=new Set<string>();
  return cfg.geminiProfiles.map(p=>{
    geminiLaunchOptions(p);
    if(!/^\.gemini(?:-[A-Za-z0-9_-]+)?$/.test(p.id)||ids.has(p.id)||!p.model||!p.effort||typeof p.appDataDir!=='string'||!p.appDataDir)
      throw Error('Gemini profile/model/effort binding is missing or ambiguous');
    geminiNativePath({path:p.path,geminiAppDataDir:p.appDataDir},'00000000-0000-0000-0000-000000000000');
    const root=fs.realpathSync(p.path),key=process.platform==='win32'?root.toLowerCase():root;
    const requested=path.resolve(p.path);if(key!==(process.platform==='win32'?requested.toLowerCase():requested))throw Error('Gemini configured profile root must be canonical');
    if(!fs.statSync(root).isDirectory()||roots.has(key))throw Error('Gemini profile data root is missing or aliased');
    roots.add(key);ids.add(p.id);
    return {id:p.id,engine:'gemini',path:root,geminiAppDataDir:p.appDataDir,model:p.model,effort:p.effort,
      provider:'gemini',hasLogin:false,authStatus:'unknown'};
  });
}

/** Selecting an explicit Gemini data profile permits trying native cached auth, not claiming a login. */
export function profileCanAttempt(profile:Profile|undefined):boolean {
  return !!profile && (profile.hasLogin===true || profile.engine==='gemini' && profile.authStatus==='unknown');
}
