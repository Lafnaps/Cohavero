import {createHash} from 'node:crypto';
export interface Ref {namespace: string; id: string}
export interface UsageGroup {
  key: string; scope: 'session_cumulative' | 'last_inference' | 'sdk_result' | 'model_breakdown';
  measurementKind: 'cumulative_snapshot' | 'last_request_snapshot' | 'result_snapshot_scope_unknown' | 'breakdown_snapshot';
  values: Record<string, number>; model?: string;
  accounting: 'do_not_sum_snapshots' | 'alternative_breakdown_do_not_add_to_result';
  semantics: {inputIncludesCache: boolean | 'unknown'; outputIncludesReasoning: boolean | 'unknown'; cacheReadIsSubset?: boolean; reasoningIsSubset?: boolean};
}
const number=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
function fields(value:unknown,mapping:Record<string,string>) {
  const source=value&&typeof value==='object'?value as Record<string,unknown>:{};
  return Object.fromEntries(Object.entries(mapping).filter(([from])=>number(source[from])).map(([from,to])=>[to,source[from] as number]));
}
/** Source snapshots only: deliberately no cumulative deltas, cost sums, or current-context inference. */
export function captureNativeUsage(engine:'codex'|'claude'|'gemini',method:string,raw:unknown,sourceOccurrence:Ref,observedAt:string) {
  if(!sourceOccurrence.namespace||!sourceOccurrence.id||!Number.isFinite(Date.parse(observedAt)))throw Error('Retained source identity and time required');
  const bytes=JSON.stringify(raw);if(bytes===undefined)throw Error('Native payload must be JSON serializable');
  const rawValue=JSON.parse(bytes);const payload=(rawValue&&typeof rawValue==='object'?rawValue:{}) as Record<string,any>;const groups:UsageGroup[]=[];
  const capacity: {model?:string;contextWindow?:number;maxOutputTokens?:number}[]=[];
  if(engine==='codex') {
    const usage=payload.tokenUsage;
    for(const [field,scope,measurementKind] of [['total','session_cumulative','cumulative_snapshot'],['last','last_inference','last_request_snapshot']] as const) {
      if(!usage?.[field]||typeof usage[field]!=='object')continue;
      groups.push({key:field,scope,measurementKind,values:fields(usage[field],{inputTokens:'inputTokens',cachedInputTokens:'cacheReadTokens',outputTokens:'outputTokens',reasoningOutputTokens:'reasoningTokens',totalTokens:'totalTokens'}),
        accounting:'do_not_sum_snapshots',semantics:{inputIncludesCache:true,outputIncludesReasoning:true,cacheReadIsSubset:true,reasoningIsSubset:true}});
    }
    if(number(usage?.modelContextWindow))capacity.push({contextWindow:usage.modelContextWindow});
  } else if(engine==='gemini') {
    // ACP reports a response snapshot; neither token scope nor cache inclusion
    // is inferred from its name. Keep the exact RPC payload beside the values.
    const usage=payload.payload?.usage;
    if(usage&&typeof usage==='object')groups.push({key:'usage',scope:'sdk_result',measurementKind:'result_snapshot_scope_unknown',
      values:fields(usage,{inputTokens:'inputTokens',outputTokens:'outputTokens',totalTokens:'totalTokens',cachedReadTokens:'cacheReadTokens',thoughtTokens:'reasoningTokens'}),
      accounting:'do_not_sum_snapshots',semantics:{inputIncludesCache:'unknown',outputIncludesReasoning:'unknown'}});
  } else {
    if(payload.usage&&typeof payload.usage==='object')groups.push({key:'usage',scope:'sdk_result',measurementKind:'result_snapshot_scope_unknown',
      values:fields(payload.usage,{input_tokens:'inputTokens',output_tokens:'outputTokens',cache_read_input_tokens:'cacheReadTokens',cache_creation_input_tokens:'cacheWriteTokens'}),
      accounting:'do_not_sum_snapshots',semantics:{inputIncludesCache:false,outputIncludesReasoning:'unknown'}});
    if(payload.modelUsage&&typeof payload.modelUsage==='object')for(const [model,v] of Object.entries(payload.modelUsage)) {
      groups.push({key:'modelUsage:'+model,scope:'model_breakdown',measurementKind:'breakdown_snapshot',model,
        values:fields(v,{inputTokens:'inputTokens',outputTokens:'outputTokens',cacheReadInputTokens:'cacheReadTokens',cacheCreationInputTokens:'cacheWriteTokens',costUSD:'estimatedCostUSD',webSearchRequests:'webSearchRequests'}),
        accounting:'alternative_breakdown_do_not_add_to_result',semantics:{inputIncludesCache:'unknown',outputIncludesReasoning:'unknown'}});
      const dimensions=fields(v,{contextWindow:'contextWindow',maxOutputTokens:'maxOutputTokens'});if(Object.keys(dimensions).length)capacity.push({model,...dimensions});
    }
  }
  const nativeSessionId=typeof payload.threadId==='string'?payload.threadId:typeof payload.session_id==='string'?payload.session_id:typeof payload.sessionId==='string'?payload.sessionId:null;
  return {schemaVersion:1,sourceOccurrence,observedAt,source:{surface:engine==='codex'?'codex-app-server':engine==='gemini'?'gemini-acp':'claude-agent-sdk',adapterVersion:'harness-usage-v1',method},
    scope:{nativeSessionId,turnId:typeof payload.turnId==='string'?payload.turnId:null,resultId:typeof payload.uuid==='string'?payload.uuid:null,
      ...(engine==='gemini'?{nativeTurnId:null,adapterTurnId:payload.turnId??null,identityQuality:'adapter_input_id'}:{})},
    completeness:groups.length?'partial' as const:'unknown' as const,rawPayload:{encoding:'json' as const,hash:'sha256:'+createHash('sha256').update(bytes).digest('hex'),bytesBase64:Buffer.from(bytes).toString('base64'),value:rawValue},
    groups,capacity,currentContext:{status:'unknown' as const,value:null,reason:'Last request input and cumulative usage are not an exact current-context snapshot'},
    ...(engine==='claude'&&number(payload.total_cost_usd)?{estimatedCostUSD:payload.total_cost_usd}:{}),
    aggregation:'select_one_scope_and_source_snapshot; never sum total+last or result+modelUsage',nativeOutcome:'not_modified'};
}
