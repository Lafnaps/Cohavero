import type {HistoryRepository} from '../harness-history/repository.ts';
import type {Ref} from '../harness-history/types.ts';
import type {captureNativeUsage} from '../harness-runtime/native-usage.ts';

/** One canonical projection. Full SDK/native envelopes are retained lazily, never returned in the usage list. */
export function recordNativeUsage(repo:HistoryRepository,conversation:Ref,captured:ReturnType<typeof captureNativeUsage>,configuredModel:string) {
  const ref={namespace:captured.sourceOccurrence.namespace+':raw',id:captured.sourceOccurrence.id};
  const {value:rawValue,...retained}=captured.rawPayload;
  repo.transaction(()=>{
    repo.artifact(ref,'source_snapshot',{nativePayload:retained,source:captured.source,scope:captured.scope});
    for(const group of captured.groups) {
      const normalized=Object.fromEntries(Object.entries(group.values).filter(([key])=>['inputTokens','outputTokens','totalTokens','cacheReadTokens','reasoningTokens'].includes(key)));
      const sourceGroup=captured.source.surface==='codex-app-server'?(rawValue as any)?.tokenUsage?.[group.key]
        :captured.source.surface==='gemini-acp'?(rawValue as any)?.payload?.usage:group.key==='usage'?(rawValue as any)?.usage:(rawValue as any)?.modelUsage?.[group.model||''];
      repo.recordObservation({ref:{namespace:captured.sourceOccurrence.namespace,id:captured.sourceOccurrence.id+':'+group.key},conversation,
        kind:'usage',scope:{kind:'session',namespace:captured.source.surface,id:captured.scope.nativeSessionId||conversation.id},
        observedAt:captured.observedAt,source:captured.source,payload:{model:group.model||'unknown',configuredModel,
          measurementKind:group.measurementKind==='last_request_snapshot'?'request_total':'cumulative_snapshot',completeness:'partial',normalized,
          semantics:{normalizationVersion:'native-usage-canonical-v1',
            ...(typeof group.semantics.inputIncludesCache==='boolean'?{inputIncludesCache:group.semantics.inputIncludesCache}:{}),
            ...(typeof group.semantics.outputIncludesReasoning==='boolean'?{outputIncludesReasoning:group.semantics.outputIncludesReasoning}:{})},
          rawUsage:sourceGroup??{},rawPayloadRef:ref,sourceScope:group.scope,sourceMeasurementKind:group.measurementKind,
          accounting:group.accounting,aggregation:captured.aggregation,sourceOccurrence:captured.sourceOccurrence,
          nativeOutcome:'not_modified',currentContext:captured.currentContext}});
    }
    for(const [index,capacity] of captured.capacity.entries())repo.recordObservation({ref:{namespace:captured.sourceOccurrence.namespace,id:captured.sourceOccurrence.id+':context:'+index},conversation,
      kind:'context_snapshot',scope:{kind:'session',namespace:captured.source.surface,id:captured.scope.nativeSessionId||conversation.id},observedAt:captured.observedAt,
      source:captured.source,payload:{model:capacity.model||'unknown',configuredModel,contextRevision:captured.sourceOccurrence.id,
        measurementKind:'reported',measurementSource:captured.source.surface+':'+captured.source.method,inputTokens:null,inputLimitTokens:capacity.contextWindow??null,
        maxOutputTokens:capacity.maxOutputTokens??null,completeness:'unknown',reason:captured.currentContext.reason,
        lastInferenceInputTokens:captured.groups.find(g=>g.scope==='last_inference')?.values.inputTokens??null,rawPayloadRef:ref}});
  });
  return {rawPayloadRef:ref,usageObservations:captured.groups.length,contextObservations:captured.capacity.length};
}
