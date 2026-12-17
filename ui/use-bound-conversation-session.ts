import {useMemo} from 'react';
import type {CurrentSessionObservation} from '../src/current-session';
import type {BlockingIncomingWorkView} from '../src/lane-view';
import {currentSessionForChat, scopedChatCapability} from './current-session-state';

export type CapabilityKey =
  | 'history'
  | 'send'
  | 'steer'
  | 'interrupt'
  | 'pauseQueue'
  | 'resume'
  | 'transfer';

export interface BoundSessionChatLike {
  id: string;
  engine?: string;
  profile?: string;
  nativeId?: string | null;
  currentSession?: unknown;
}

export interface BoundConversationSessionInput<T extends BoundSessionChatLike = any> {
  chatId: string;
  chats: readonly T[];
  detail: any;
  /**
   * Primary pane (`true`): waits for `detail.conversation.id === chatId` before binding `chat`
   * for actions/composer, and prefers the merged list snapshot (preserving historical
   * `currentSession` merged via `currentChatSnapshots`).
   * Split pane (`false`): prefers `detail.conversation` once loaded for `chatId` and falls back
   * to the list snapshot while detail is loading.
   */
  requireDetail: boolean;
  sendMode?: string;
}

export interface BoundConversationSession<T extends BoundSessionChatLike = any> {
  chat: T | undefined;
  selectedChat: T | undefined;
  headingChat: T | undefined;
  currentSession: CurrentSessionObservation | null;
  boundCurrentSession: CurrentSessionObservation | null;
  isExternalRun: boolean;
  sendCapKey: 'send' | 'steer';
  sendCapability: {allowed: boolean; reason: string};
  sendCapabilityFor: (mode: string) => {allowed: boolean; reason: string};
  stopAction: 'pauseQueue' | 'interrupt';
  stopCapability: {allowed: boolean; reason: string};
  blockingIncomingWork: BlockingIncomingWorkView | null;
  capability: (key: CapabilityKey) => {allowed: boolean; reason: string};
}

/**
 * Single authoritative UI session-binding resolver shared by BOTH Primary (`ui/main.tsx`) and
 * SplitPane (`ui/split-pane.tsx`). Prevents Primary/Split divergence on historical conversations,
 * external runs, capability checks, and `blockingIncomingWork` projection (116-V3-P1-01).
 */
export function resolveBoundConversationSession<T extends BoundSessionChatLike = any>(
  input: BoundConversationSessionInput<T>,
): BoundConversationSession<T> {
  const {chatId, chats, detail, requireDetail, sendMode} = input;
  const selectedChat = chatId ? chats.find((item) => item.id === chatId) : undefined;
  const detailMatches = !!chatId && detail?.conversation?.id === chatId;
  const chat: T | undefined = requireDetail
    ? detailMatches
      ? selectedChat ?? (detail.conversation as T)
      : undefined
    : detailMatches
      ? (detail.conversation as T)
      : selectedChat;
  const headingChat = chat || selectedChat;
  const currentSession = currentSessionForChat(chat);
  const boundCurrentSession =
    currentSession && chat && currentSession.identity.conversationId === chat.id ? currentSession : null;
  const isExternalRun =
    !!chat &&
    currentSession?.execution.kind === 'external_run' &&
    currentSession.identity.conversationId === chat.id &&
    currentSession.identity.engine === chat.engine &&
    currentSession.identity.profile === chat.profile &&
    currentSession.identity.nativeSessionId === (chat.nativeId ?? null);
  const capability = (key: CapabilityKey) => scopedChatCapability(chat, currentSession, key);
  const sendCapabilityFor = (mode: string) =>
    capability(mode === 'steer' || (mode === 'immediate' && !!detail?.steerTurnId) ? 'steer' : 'send');
  const effectiveSendMode = sendMode ?? 'after_step';
  const sendCapKey: 'send' | 'steer' =
    effectiveSendMode === 'steer' || (effectiveSendMode === 'immediate' && !!detail?.steerTurnId) ? 'steer' : 'send';
  const sendCapability = capability(sendCapKey);
  const stopAction: 'pauseQueue' | 'interrupt' =
    boundCurrentSession?.ownership?.mode === 'external' ? 'pauseQueue' : 'interrupt';
  const stopCapability = capability(stopAction);
  const blockingIncomingWork = boundCurrentSession?.laneView?.blockingIncomingWork ?? null;
  return {
    chat,
    selectedChat,
    headingChat,
    currentSession,
    boundCurrentSession,
    isExternalRun,
    sendCapKey,
    sendCapability,
    sendCapabilityFor,
    stopAction,
    stopCapability,
    blockingIncomingWork,
    capability,
  };
}

export function useBoundConversationSession<T extends BoundSessionChatLike = any>(
  input: BoundConversationSessionInput<T>,
): BoundConversationSession<T> {
  const {chatId, chats, detail, requireDetail, sendMode} = input;
  return useMemo(
    () => resolveBoundConversationSession({chatId, chats, detail, requireDetail, sendMode}),
    [chatId, chats, detail, requireDetail, sendMode],
  );
}
