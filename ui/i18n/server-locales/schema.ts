import type { MessageParams } from '../types.ts';
import {
  eligibilityKeys,
  isErrorKeyConsistentWithEnvelope,
  isServerMessageKey,
  legacyErrorKey,
  readErrorDescriptor,
  readOwnDataDescriptor,
  readServerMessage,
  reasonKey,
  serverMessageKeys,
  validateServerParams as validateRawServerParams,
  type ErrorContext,
  type ServerMessageKey,
  type ServerParams,
  type ValidatedServerMessage,
} from '../../../src/server-i18n-schema.ts';

export function validateServerParams<K extends ServerMessageKey>(
  key: K,
  input: unknown,
): (ServerParams<K> & MessageParams) | null {
  return validateRawServerParams(key, input) as (ServerParams<K> & MessageParams) | null;
}

export type ValidatedMessage = Readonly<{ key: ServerMessageKey; params: MessageParams }>;

export {
  eligibilityKeys,
  isErrorKeyConsistentWithEnvelope,
  isServerMessageKey,
  legacyErrorKey,
  readErrorDescriptor,
  readOwnDataDescriptor,
  readServerMessage,
  reasonKey,
  serverMessageKeys,
  type ErrorContext,
  type ServerMessageKey,
  type ServerParams,
  type ValidatedServerMessage,
};
