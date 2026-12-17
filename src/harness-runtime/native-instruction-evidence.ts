import {pathToFileURL} from 'node:url';

export interface Ref {namespace: string; id: string}
export interface NativeInventoryIdentity {
  engine: 'codex' | 'claude' | 'gemini';
  nativeSessionId: string;
  profile: string;
  cwd: string;
}
export interface NativeResourceEvidence {
  identity: NativeInventoryIdentity;
  kind: 'autoload_file';
  canonicalSourceUri: string;
  sourceOccurrence: Ref;
  rawPayloadRef: Ref;
}

export type CodexDeveloperBase = {state: 'known'; value: string; sourceRef: Ref} | {state: 'unknown'; reason: string};
/** config/read result shape is documented; absence/null is not a verified empty effective base. */
export function readCodexDeveloperBase(result: unknown, sourceRef: Ref): CodexDeveloperBase {
  if (!sourceRef.namespace || !sourceRef.id) throw new Error('Retained config source receipt required');
  if (!result || typeof result !== 'object' || !('config' in result)) return {state: 'unknown', reason: 'config/read response has no config object'};
  const config = (result as {config: unknown}).config;
  if (!config || typeof config !== 'object' || !('developer_instructions' in config)) return {state: 'unknown', reason: 'Effective developer_instructions was not reported'};
  const value = (config as {developer_instructions: unknown}).developer_instructions;
  return typeof value === 'string' ? {state: 'known', value, sourceRef} : {state: 'unknown', reason: 'Effective developer_instructions is not an explicit string'};
}
export function composeCodexDeveloperInstructions(base: CodexDeveloperBase, workspace: string, harnessAppend: string) {
  if (base.state === 'unknown') return {text: workspace, harnessState: 'pending_unknown_base' as const};
  return {text: [base.value, workspace].filter(Boolean).join('\n\n') + harnessAppend, harnessState: 'prepared' as const};
}
/** SDK InstructionsLoaded proves path presence, not consumed bytes. Never hash today's file as native evidence. */
export function claudeInstructionsLoadedEvidence(input: unknown, expected: NativeInventoryIdentity, sourceOccurrence: Ref, rawPayloadRef: Ref): NativeResourceEvidence | null {
  if (!input || typeof input !== 'object') return null;
  const value = input as Record<string, unknown>;
  if (value.hook_event_name !== 'InstructionsLoaded' || value.session_id !== expected.nativeSessionId || value.cwd !== expected.cwd || value.agent_id || typeof value.file_path !== 'string') return null;
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(value.file_path)) return null;
  return {identity: {...expected}, kind: 'autoload_file', canonicalSourceUri: pathToFileURL(value.file_path).href, sourceOccurrence, rawPayloadRef};
}
