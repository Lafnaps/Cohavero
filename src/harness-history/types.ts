/** Cohavero History v0.1.1. Contract only: no launch, resolver, queue or authorization code. */
export type Ref = Readonly<{ namespace: string; id: string }>;
export type MessageVersionRef = Ref & Readonly<{ version: number }>;
export type Completeness = 'complete' | 'partial' | 'unknown';
export type Block = Readonly<{ type: string; [providerField: string]: unknown }>;
export interface ProjectProjection {
  projectId: string; name: string; description: string;
  manifestRevision: string; manifestSource: string; manifestSourceHash: string | null;
}
export interface Conversation {
  ref: Ref; projectId: string; entityId: string | null; title: string;
  /** Explicit read-only source sharing; operational project ownership remains projectId. */
  shared?: boolean;
}
export interface Message {
  ref: Ref; conversation: Ref; position: number;
  kind: 'user' | 'assistant' | 'progress' | 'tool' | 'system';
  authorId: string | null; sourceCreatedAt: string | null; receivedAt: string | null;
}
export interface MessageVersion {
  ref: MessageVersionRef; blocks: readonly Block[];
  completeness: Completeness; editedAt: string | null;
}
export interface SourceOccurrence {
  sourceNamespace: string; occurrenceId: string; message: MessageVersionRef;
  sourceSurface: string; sourceSessionId: string | null; sourceMessageId: string | null;
  sourceOrdinal: number | null; observedAt: string | null;
  /** Reliable source identity/delivery evidence. Text similarity is not sufficient. */
  identityEvidence: string;
  /** Original metadata + optional payloadRef/hash/parserVersion/completeness; preserve unknown fields. */
  payload: Readonly<Record<string, unknown>>;
}
export interface ReplyLink {
  response: MessageVersionRef; input: MessageVersionRef;
  relation: 'answers' | 'incorporates';
  evidenceKind: 'protocol' | 'agent_attribution' | 'owner_assertion' | 'inferred';
  evidenceRef: string;
}
export type Scope = Ref & Readonly<{
  kind: 'message' | 'session' | 'turn' | 'request' | 'attempt' | 'tool' | 'bundle' | 'agent_tree' | 'account';
}>;
export interface Observation<T extends Record<string, unknown> = Record<string, unknown>> {
  ref: Ref; conversation: Ref;
  kind: 'delivery' | 'human_viewed' | 'run' | 'tool' | 'usage' | 'context_snapshot' | 'compaction' | 'context_bundle' | 'error' | 'legacy_event';
  scope: Scope; observedAt: string | null;
  source: { surface: string; adapterVersion: string }; payload: T;
}
export interface UsagePayload extends Record<string, unknown> {
  model: string;
  measurementKind: 'delta' | 'request_total' | 'cumulative_snapshot';
  completeness: Completeness;
  /** Missing key or null is unknown. Zero means an observed zero. */
  normalized: { inputTokens?: number | null; outputTokens?: number | null;
    totalTokens?: number | null; cacheReadTokens?: number | null; reasoningTokens?: number | null };
  semantics: { normalizationVersion: string; outputIncludesReasoning?: boolean;
    inputIncludesCache?: boolean; includedScopeRefs?: readonly Scope[] };
  rawUsage: Readonly<Record<string, unknown>>;
}
export interface ContextPayload extends Record<string, unknown> {
  model: string; contextRevision: string;
  measurementKind: 'reported' | 'counted' | 'estimated';
  inputTokens: number | null; inputLimitTokens: number | null;
  completeness: Completeness;
  /** Provider's own tokenizer/model; never a universal cross-provider token count. */
  measurementSource: string;
}
export interface DeliveryPayload extends Record<string, unknown> {
  input: MessageVersionRef;
  fact: 'server_received' | 'sent' | 'engine_accepted' | 'context_included';
  evidenceRef: string;
  /** Workflow-owned ID; a reference does not grant authority or recreate an input. */
  operationalInputRef: Ref | null;
}
export interface HistoryPage {
  contractVersion: '0.1.1'; items: readonly (Message & { current: MessageVersion })[];
  nextCursor: string | null; hasMore: boolean;
}
export interface ObservationPage {
  items: readonly Observation[]; nextCursor: string | null; hasMore: boolean;
}
export interface KeysetOptions {after?:string;limit?:number}
export interface KeysetPage<T> {items:readonly T[];hasMore:boolean;nextCursor:string|null}
export interface HistoryReadAPI {
  listConversations(projectId: string): Promise<readonly Conversation[]>;
  listMessages(conversation: Ref, options: { before?: string; limit: number }): Promise<HistoryPage>;
  getMessage(ref: Ref, version?: number): Promise<Message & { current: MessageVersion }>;
  getSources(ref: MessageVersionRef): Promise<readonly SourceOccurrence[]>;
  getReplyLinks(ref: MessageVersionRef): Promise<readonly ReplyLink[]>;
  getObservations(scope: Scope): Promise<readonly Observation[]>;
  getConversationObservations(conversation: Ref, options?: {before?:string;limit?:number}): Promise<ObservationPage>;
  listConversationsPage(projectId:string, options?:KeysetOptions):Promise<KeysetPage<Conversation>>;
  getSourcesPage(ref:MessageVersionRef, options?:KeysetOptions):Promise<KeysetPage<SourceOccurrence>>;
  getReplyLinksPage(ref:MessageVersionRef, options?:KeysetOptions):Promise<KeysetPage<ReplyLink>>;
}
export type AppendResult = 'inserted' | 'unchanged';
/** Internal repository seam, never an HTTP command to run a lane. All writes transactional. */
export interface HistoryWriteRepository {
  recordMessage(message: Message, version: MessageVersion, source: SourceOccurrence): Promise<AppendResult>;
  recordOccurrence(source: SourceOccurrence): Promise<AppendResult>;
  recordReply(link: ReplyLink): Promise<AppendResult>;
  recordObservation(observation: Observation): Promise<AppendResult>;
}
