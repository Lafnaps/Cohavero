import type {Conversation,EntitySpec,Engine,GeminiProfileBinding} from './types.ts';
import {bindingToken} from './catalog.ts';
import {normalizeEntityId, sameLane} from './lane-identity.ts';

/** Reopening the charter's native history must not fork a web chat merely
 * because its historical profile/model/binding changed. Return saved identity
 * unchanged; normal assertCurrentEntity/Stop/UNKNOWN/lease guards own sending. */
export function existingEntityConversation(spec:EntitySpec,engine:Engine,conversations:readonly Conversation[]) {
  const binding=spec.engines[engine];
  const candidates=conversations.filter(c=>sameLane(c,spec)&&c.engine===engine&&
    c.cwd===spec.cwd&&(c.nativeId||'')===(binding.sessionId||''));
  const exact=candidates.filter(c=>c.profile===binding.profile);
  const selected=exact.length?exact:candidates;
  if(selected.length>1)throw Object.assign(Error('Ambiguous existing chat binding; no new session was created.'),{status:409,notAccepted:true});
  return selected[0];
}

function stableCheckpointIdentity(v:any) {
  if(!v||typeof v!=='object')return null;
  return JSON.stringify({
    kind:v.kind,
    project:v.project,
    entityId:normalizeEntityId(v.entityId),
    conversationId:v.conversationId,
    engine:v.engine,
    profile:v.profile,
    nativeId:v.nativeId,
    canonicalBinding:v.canonicalBinding,
    resolvedWorkdir:v.resolvedWorkdir,
    ...(v.profileBinding?{profileBinding:v.profileBinding}:{}),
    executionBinding:v.executionBinding,
  });
}

/** Uses only manager-owned conversation and fresh charter values, never a
 * request body's identity or a latest-session lookup. Emits version 2 envelope
 * anchored by immutable entityId so lane title/slug renames retain memoryBaseline. */
export function webCheckpointBinding(c:Conversation,spec:EntitySpec,project:string,resolvedWorkdir:string,profileBinding?:GeminiProfileBinding) {
  const execution=c.executionBinding,binding=spec.engines[c.engine];
  const specId=normalizeEntityId(spec.id),chatId=normalizeEntityId(c.entityId);
  if(!(c.entity||chatId)||!specId||specId!==chatId||
    spec.project!==c.project||spec.cwd!==c.cwd||!c.nativeId||
    binding.sessionId!==c.nativeId||!c.canonicalBinding||c.canonicalBinding!==bindingToken(spec,c.engine)||
    !execution||execution.nativeSessionId!==c.nativeId||execution.engine!==c.engine||
    execution.profile!==c.profile)
    throw Error('Web save: exact entity/session/profile binding is not confirmed.');
  if(c.engine==='gemini'&&(!profileBinding||profileBinding.id!==c.profile||
    JSON.stringify(c.profileBinding)!==JSON.stringify(profileBinding)||JSON.stringify(execution.profileBinding)!==JSON.stringify(profileBinding)))
    throw Error('Web save: Gemini profile roots changed');
  const identity={version:2,kind:'workspace-web-save',project,entity:spec.entity,entityId:spec.id,
    conversationId:c.id,engine:c.engine,profile:c.profile,nativeId:c.nativeId,
    canonicalBinding:c.canonicalBinding,resolvedWorkdir,...(profileBinding?{profileBinding}:{}),
    executionBinding:{nativeSessionId:c.nativeId,engine:c.engine,profile:c.profile,executionHostId:null,...(profileBinding?{profileBinding}:{})}};
  const pin=JSON.stringify(identity);
  let baselineMatches=c.webCheckpoint?.binding===pin;
  if(!baselineMatches && c.webCheckpoint?.binding && c.webCheckpoint.memoryBaseline) {
    try {
      const prev=JSON.parse(c.webCheckpoint.binding);
      baselineMatches=(prev.version===1||prev.version===2) && stableCheckpointIdentity(prev)===stableCheckpointIdentity(identity);
    } catch {}
  }
  return {pin,webBinding:{...identity,...(baselineMatches&&c.webCheckpoint?.memoryBaseline
    ?{memoryBaseline:c.webCheckpoint.memoryBaseline}:{})}};
}
