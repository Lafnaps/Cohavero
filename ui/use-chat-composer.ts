import {useCallback, useEffect, useRef, useState, type MutableRefObject} from 'react';
import {browserStorage} from './local-store';
import {flushDraftStores, readDraftFiles} from './draft-storage';
import type {ChatWindow} from './message-window';
import {defaultSendModeForChat} from './delivery';
import {newId} from './chat-reading-helpers';
import type {WorkspaceRefreshQueue} from './refresh';
import {
  useChatDraftAndFiles,
  type ComposerFileItem,
  type ComposerSource,
} from './use-chat-draft-and-files';
import {usePendingIntents} from './use-pending-intents';
import {useComposerActions} from './use-composer-actions';

export type {ComposerFileItem, ComposerSource};

export interface UseChatComposerOptions {
  source?: ComposerSource;
  selected: string;
  selectedRef: MutableRefObject<string>;
  detail: any;
  getContext: () => {
    currentChat: any;
    currentSession: any;
    currentExternalRun: boolean;
    primaryActionReason: string;
  };
  historyWindow: MutableRefObject<ChatWindow>;
  scrollFollow: MutableRefObject<boolean>;
  onNavigateTail?: () => void;
  refreshQueue?: MutableRefObject<WorkspaceRefreshQueue | null>;
  api: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, value?: unknown) => Promise<any>;
  idFactory?: () => string;
  setLimits?: (value: any) => void;
  setError?: (value: string) => void;
  refresh?: () => void;
  acceptCurrentObservation?: (value: any) => void;
  abortUploadsOnUnmount?: boolean;
}

/**
 * Thin composer orchestrator combining:
 * - `useChatDraftAndFiles` (per-chat draft/files store, uploads, transfer & queue-return),
 * - `usePendingIntents` (durable cross-pane/cross-tab pending intents & recovery copies),
 * - `useComposerActions` (`send`, `resumeBlockingWork`, `cancelBlockingWork`, override bar props).
 */
export function useChatComposer(opts: UseChatComposerOptions) {
  const {
    source = 'primary',
    selected,
    selectedRef,
    detail,
    getContext,
    historyWindow,
    scrollFollow,
    refreshQueue,
    api,
    post,
    idFactory = newId,
    setLimits,
    setError,
    refresh,
    acceptCurrentObservation,
    abortUploadsOnUnmount = source === 'primary',
  } = opts;

  const instanceIdRef = useRef<string>('');
  if (!instanceIdRef.current) instanceIdRef.current = idFactory();
  const instanceId = instanceIdRef.current;

  const getContextRef = useRef(getContext);
  getContextRef.current = getContext;

  const allowRecipient = source === 'primary';
  const [recipient, setRecipient] = useState('');
  const chooseRecipient = useCallback(
    (value: string) => {
      setRecipient(allowRecipient ? value : '');
    },
    [allowRecipient],
  );
  const [sendMode, setSendMode] = useState('immediate');
  const [continuationMode, setContinuationMode] = useState<'continue' | 'single_step'>('continue');
  const manualSendModeRef = useRef(false);
  const chooseSendMode = useCallback((mode: string) => {
    manualSendModeRef.current = true;
    setSendMode(mode);
  }, []);
  const [pasteHintChat, setPasteHintChat] = useState('');
  const [sendingChats, setSendingChats] = useState<Record<string, boolean>>({});
  const sending = !!sendingChats[selected];
  const sendingNowRef = useRef(new Set<string>());

  const {
    draftStore,
    files,
    filesRef,
    returning,
    uploading,
    composerErrors,
    composerError,
    syncUploadsForChat,
    editDraft,
    editFiles,
    removeFile,
    attachFile,
    upload,
    cancelUploads,
    transferDraftToChat,
    returnQueued,
    appendContext,
  } = useChatDraftAndFiles({
    source,
    selected,
    selectedRef,
    detail,
    getContextRef,
    api,
    post,
    idFactory,
    setLimits,
    setError,
    refresh,
    abortUploadsOnUnmount,
  });

  const handleIntentAcceptedSync = useCallback((chatId: string) => {
    manualSendModeRef.current = false;
    const nextHasFiles = readDraftFiles(browserStorage, chatId).length > 0;
    setSendMode(defaultSendModeForChat(getContextRef.current().currentChat, nextHasFiles));
  }, []);

  const {
    sendIntent,
    pendingInputs,
    setPendingInputs,
    hiddenPendingIds,
    hidePendingInput,
    revealHiddenPendingInputs,
    discardPendingInput,
    restoreIntentsForChat,
  } = usePendingIntents({
    source,
    instanceId,
    selected,
    selectedRef,
    detail,
    draftStore,
    sendingNowRef,
    sendingChats,
    composerError,
    onIntentAcceptedSync: handleIntentAcceptedSync,
  });

  const {
    blockingPulse,
    setBlockingPulse,
    send,
    resumeBlockingWork,
    cancelBlockingWork,
    blockingComposerProps,
  } = useComposerActions({
    source,
    instanceId,
    selected,
    selectedRef,
    detail,
    getContext,
    historyWindow,
    scrollFollow,
    onNavigateTail: opts.onNavigateTail,
    refreshQueue,
    api,
    post,
    idFactory,
    refresh,
    acceptCurrentObservation,
    allowRecipient,
    recipient,
    sendMode,
    setSendMode,
    manualSendModeRef,
    continuationMode,
    setContinuationMode,
    draftStore,
    files,
    filesRef,
    uploading,
    composerErrors,
    composerError,
    transferDraftToChat,
    sendIntent,
    setPendingInputs,
    sendingNowRef,
    setSendingChats,
  });

  const activeChat = detail?.conversation?.id === selected ? detail.conversation : getContext().currentChat;
  const activeChatStatus = activeChat?.status;
  const activeChatEngine = activeChat?.engine;
  const hasFiles = files.length > 0;
  useEffect(() => {
    if (activeChatStatus !== 'running') manualSendModeRef.current = false;
    if (manualSendModeRef.current || sendIntent.current?.mode) return;
    setSendMode(
      defaultSendModeForChat(
        {status: activeChatStatus, engine: activeChatEngine},
        hasFiles,
      ),
    );
  }, [selected, activeChatStatus, activeChatEngine, hasFiles, sendIntent]);

  const restoreForChat = useCallback(
    (chatId: string) => {
      flushDraftStores(browserStorage);
      setPasteHintChat('');
      setBlockingPulse(0);
      const restoredIntent = restoreIntentsForChat(chatId);
      draftStore.setImmediate(chatId, browserStorage.getItem('aw-draft-' + chatId) || '');
      const restoredFiles = readDraftFiles(browserStorage, chatId) as ComposerFileItem[];
      syncUploadsForChat(chatId);
      const matchingIntent = allowRecipient || !restoredIntent?.to ? restoredIntent : null;
      setRecipient(allowRecipient ? matchingIntent?.to || '' : '');
      setContinuationMode(matchingIntent?.continuationMode === 'single_step' ? 'single_step' : 'continue');
      manualSendModeRef.current = Boolean(matchingIntent?.mode);
      setSendMode(
        matchingIntent?.mode === 'steer'
          ? 'immediate'
          : matchingIntent?.mode === 'queue'
            ? 'after_step'
            : matchingIntent?.mode || defaultSendModeForChat(getContextRef.current().currentChat, restoredFiles.length > 0),
      );
    },
    [draftStore, allowRecipient, restoreIntentsForChat, syncUploadsForChat, setBlockingPulse],
  );

  return {
    subscribeDraft: draftStore.subscribe,
    getDraft: draftStore.getDraft,
    flushDraft: draftStore.flush,
    files,
    recipient: allowRecipient ? recipient : '',
    setRecipient: chooseRecipient,
    returning,
    sendMode,
    setSendMode: chooseSendMode,
    continuationMode,
    setContinuationMode,
    uploading,
    composerErrors,
    blockingPulse,
    pasteHintChat,
    setPasteHintChat,
    sending,
    pendingInputs,
    hiddenPendingIds,
    hidePendingInput,
    revealHiddenPendingInputs,
    discardPendingInput,
    editDraft,
    editFiles,
    removeFile,
    attachFile,
    composerError,
    upload,
    cancelUploads,
    send,
    resumeBlockingWork,
    cancelBlockingWork,
    transferDraftToChat,
    blockingComposerProps,
    returnQueued,
    appendContext,
    restoreForChat,
  };
}
