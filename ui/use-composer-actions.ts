import {useState, type Dispatch, type MutableRefObject, type SetStateAction} from 'react';
import {captureServerError, getActiveI18n, renderStoredUiError, type StoredUiError} from './i18n/index.ts';
import {browserStorage} from './local-store';
import {
  flushDraftStores,
  formatDraftVersion,
  readDraftFiles,
  syncComposerIntent,
  syncDraftFiles,
  syncDraftStores,
  writeDraftFiles,
  type DraftStore,
} from './draft-storage';
import {
  acknowledgeComposerIntent,
  beginComposerIntent,
  draftVersion,
  editDraftVersion,
  intentRequest,
  rejectComposerIntent,
  savedIntent,
  type ComposerIntent,
} from './composer-intent';
import {checkedCurrentSession, scopedChatCapability} from './current-session-state';
import {tailWindow, type ChatWindow} from './message-window';
import {pendingInput, pruneRestoredRejected, type PendingInput} from './pending-input';
import {defaultSendModeForChat} from './delivery';
import {readLocal} from './chat-reading-helpers';
import type {WorkspaceRefreshQueue} from './refresh';
import type {BlockingIncomingWorkView} from '../src/lane-view';
import {validateUploadImageAttachments} from './gemini-attachments';
import {getPaneUploadCount, type ComposerFileItem, type ComposerSource} from './use-chat-draft-and-files';

export function classifySendFailure(e: any): {uncertainDelivery: boolean; definiteRefusal: boolean} {
  // F1: Explicit delivery uncertainty ALWAYS takes precedence over a conflicting `notAccepted`
  // flag so the original intent & ID stay preserved in `unknown` until reconciliation.
  const uncertainDelivery = e?.uncertain === true || e?.outcome === 'unknown';
  const definiteRefusal = !uncertainDelivery && (e?.notAccepted === true || e?.localGateBlocked === true);
  return {uncertainDelivery, definiteRefusal};
}

export const STALE_STATE_REFRESH_CODES = new Set([
  'INCOMING_WORK_UNCONFIRMED',
  'INCOMING_WORK_CHANGED',
  'HISTORICAL_CONVERSATION',
  'BUSY',
  'NEEDS_RECOVERY',
  'STOPPED',
]);

export const MISSING_ATTACHMENT_CODES = new Set([
  'ATTACHMENT_MISSING',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_METADATA_CORRUPT',
]);

/**
 * Pure handler for confirmed server attachment rejections (`404 ATTACHMENT_MISSING`,
 * `404 ATTACHMENT_NOT_FOUND`, `422 ATTACHMENT_METADATA_CORRUPT`): strips ONLY the rejected
 * `attachmentId` from the live file list so concurrent user edits (added/removed files) and
 * healthy sibling attachments are always preserved, and produces a clear Russian recovery prompt
 * naming the affected file for both 404 and 422.
 */
export function resolveAttachmentRejection(
  err: {code?: string; status?: number; retryable?: boolean; attachmentId?: string; message?: string} | null | undefined,
  currentFiles: readonly ComposerFileItem[],
  lookupFiles?: readonly ComposerFileItem[],
): {isAttachmentError: boolean; nextFiles: ComposerFileItem[]; changed: boolean; message: string; errorDescriptor: StoredUiError} {
  const isAttachmentError = Boolean(
    err?.code &&
      MISSING_ATTACHMENT_CODES.has(err.code) &&
      err?.retryable !== true &&
      !(typeof err?.status === 'number' && err.status >= 500),
  );
  const {locale, t} = getActiveI18n();
  if (!isAttachmentError) {
    const errorDescriptor = captureServerError(err, 'command', {key: 'composerAct.notSent'});
    return {
      isAttachmentError: false,
      nextFiles: [...currentFiles],
      changed: false,
      message: renderStoredUiError(errorDescriptor, locale, t),
      errorDescriptor,
    };
  }
  const pool = lookupFiles ? [...currentFiles, ...lookupFiles] : currentFiles;
  const missingFile =
    (err?.attachmentId ? pool.find((f) => f.id === err.attachmentId) : undefined) ||
    (currentFiles.length === 1
      ? currentFiles[0]
      : lookupFiles?.length === 1
        ? lookupFiles[0]
        : undefined);
  const nextFiles = err?.attachmentId
    ? currentFiles.filter((f) => f.id !== err.attachmentId)
    : currentFiles.length === 1
      ? []
      : [...currentFiles];
  const changed = nextFiles.length !== currentFiles.length;
  const errorDescriptor: StoredUiError =
    err?.code === 'ATTACHMENT_METADATA_CORRUPT'
      ? missingFile?.name
        ? {kind: 'i18n', key: 'composerAct.attCorruptNamed', params: {name: missingFile.name}}
        : {kind: 'i18n', key: 'composerAct.attCorrupt'}
      : missingFile?.name
        ? {kind: 'i18n', key: 'composerAct.attMissingNamed', params: {name: missingFile.name}}
        : {kind: 'i18n', key: 'composerAct.attMissing'};
  return {isAttachmentError: true, nextFiles, changed, message: renderStoredUiError(errorDescriptor, locale, t), errorDescriptor};
}

export interface UseComposerActionsOptions {
  source: ComposerSource;
  instanceId: string;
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
  idFactory: () => string;
  refresh?: () => void;
  acceptCurrentObservation?: (value: any) => void;
  allowRecipient: boolean;
  recipient: string;
  sendMode: string;
  setSendMode: (mode: string) => void;
  manualSendModeRef: MutableRefObject<boolean>;
  continuationMode: 'continue' | 'single_step';
  setContinuationMode: (mode: 'continue' | 'single_step') => void;
  draftStore: DraftStore;
  files: ComposerFileItem[];
  filesRef: MutableRefObject<ComposerFileItem[]>;
  uploading: boolean;
  composerErrors: Record<string, string>;
  composerError: (chat: string, value: StoredUiError | string) => void;
  transferDraftToChat: (targetChatId: string) => boolean;
  sendIntent: MutableRefObject<ComposerIntent | null>;
  setPendingInputs: Dispatch<SetStateAction<Record<string, PendingInput>>>;
  sendingNowRef: MutableRefObject<Set<string>>;
  setSendingChats: Dispatch<SetStateAction<Record<string, boolean>>>;
}

export function useComposerActions(opts: UseComposerActionsOptions) {
  const {
    source,
    instanceId,
    selected,
    selectedRef,
    detail,
    getContext,
    historyWindow,
    scrollFollow,
    onNavigateTail,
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
  } = opts;

  const [blockingPulse, setBlockingPulse] = useState(0);

  async function send(sendOpts?: {
    overrideIncomingWork?: {workId: string; action: 'cancel_and_send'; expectedUpdatedAt?: number};
  }) {
    if (!selected || sendingNowRef.current.has(selected) || uploading || getPaneUploadCount(source, selected) > 0) return;
    const id = selected;
    flushDraftStores(browserStorage, id);
    const currentDraft = draftStore.readLatest(id);
    if (!currentDraft.trim() && !files.length) return;
    const initialDraftVersion = draftVersion(browserStorage, id);
    const initialFileIds = JSON.stringify(files.map((f) => f.id));
    sendingNowRef.current.add(id);
    setSendingChats((old) => ({...old, [id]: true}));
    composerError(id, '');
    let intent: ComposerIntent | null = null;
    try {
      const {currentChat, currentSession, currentExternalRun, primaryActionReason} = getContext();
      if (currentExternalRun) throw Error(primaryActionReason);
      const effectiveRecipient = allowRecipient ? recipient : '';
      let effectiveSession = currentSession;
      const overrideIncomingWork = !effectiveRecipient ? sendOpts?.overrideIncomingWork : undefined;
      const capabilityKey =
        !overrideIncomingWork && (sendMode === 'steer' || (sendMode === 'immediate' && !!detail?.steerTurnId))
          ? 'steer'
          : 'send';
      let awaitedPermission = false;
      if (!effectiveRecipient && !effectiveSession && currentChat && Object.hasOwn(currentChat, 'currentSession')) {
        awaitedPermission = true;
        // Recover seamlessly if manager just restarted and currentSession wasn't synced yet.
        try {
          const fresh = await api('/conversations/' + id + '/permission');
          const obs = checkedCurrentSession(fresh?.currentSession);
          if (obs) {
            effectiveSession = obs;
            acceptCurrentObservation?.(obs);
          }
        } catch {}
      }
      if (awaitedPermission) {
        flushDraftStores(browserStorage, id);
        const latestVersion = draftVersion(browserStorage, id);
        const latestDraft = draftStore.readLatest(id);
        const latestFileIds = JSON.stringify(readLocal('aw-files-' + id, []).map((f: any) => f.id));
        if (
          selectedRef.current !== id ||
          latestVersion !== initialDraftVersion ||
          latestDraft !== currentDraft ||
          latestFileIds !== initialFileIds
        ) {
          throw Object.assign(new Error(getActiveI18n().t('composerAct.draftChanged')), {
            uiError: {kind: 'i18n', key: 'composerAct.draftChanged'} as StoredUiError,
          });
        }
      }
      // An owner reply is a work decision, never a new message or steer intent.
      const blocking = effectiveSession?.laneView?.blockingIncomingWork;
      if (!effectiveRecipient && !overrideIncomingWork && blocking) {
        if (blocking.status === 'waiting_owner' && blocking.overrideActions?.canResume !== false &&
            effectiveSession.identity.conversationId === id && !effectiveSession.laneView.historical &&
            !effectiveSession.laneView.externalTerminal && effectiveSession.execution?.kind !== 'external_run') {
          return await resumeUnderLock(id, blocking);
        }
        setBlockingPulse((n) => n + 1);
        return;
      }
      if (!effectiveRecipient) {
        if (overrideIncomingWork) {
          // Server-authoritative blockingIncomingWork.overrideActions is the SSOT for cancel_and_send permission.
          const blockingView = effectiveSession?.laneView?.blockingIncomingWork;
          const matchingOverride =
            !!effectiveSession &&
            effectiveSession.identity.conversationId === id &&
            blockingView?.id === overrideIncomingWork.workId;
          if (matchingOverride && blockingView?.overrideActions) {
            if (!blockingView.overrideActions.canCancelAndSend) {
              const reason = blockingView.overrideActions.cancelAndSendReason;
              throw Object.assign(
                new Error(reason || getActiveI18n().t('composerAct.overrideUnavailable')),
                reason ? {} : {uiError: {kind: 'i18n', key: 'composerAct.overrideUnavailable'} as StoredUiError},
              );
            }
          } else {
            const cap = scopedChatCapability(currentChat, effectiveSession, capabilityKey);
            if (!cap.allowed) throw Error(cap.reason);
          }
        } else {
          const cap = scopedChatCapability(currentChat, effectiveSession, capabilityKey);
          if (!cap.allowed) throw Error(cap.reason);
        }
        const sendImageCheck = validateUploadImageAttachments(currentChat?.engine, [], files);
        if (!sendImageCheck.ok) {
          const uiError: StoredUiError =
            sendImageCheck.errorDescriptor ??
            (sendImageCheck.error
              ? {kind: 'text', text: sendImageCheck.error}
              : {kind: 'i18n', key: 'composerAct.unsupportedImage'});
          throw Object.assign(new Error(sendImageCheck.error || getActiveI18n().t('composerAct.unsupportedImage')), {
            uiError,
          });
        }
      }
      const mode = effectiveRecipient
        ? 'after_step'
        : overrideIncomingWork && sendMode === 'steer'
          ? 'after_step'
          : sendMode;
      flushDraftStores(browserStorage, id);
      intent = beginComposerIntent(
        browserStorage,
        id,
        {
          id: idFactory(),
          text: currentDraft,
          attachments: files.map((f) => f.id),
          to: effectiveRecipient,
          mode,
          ...(!effectiveRecipient ? {continuationMode} : {}),
          ...(!overrideIncomingWork && ['immediate', 'steer'].includes(mode) && detail?.steerTurnId
            ? {expectedTurnId: detail.steerTurnId}
            : {}),
        },
        files,
        idFactory(),
      );
      sendIntent.current = intent;
      const local = pendingInput(intent, id, files, 'sending');
      if (local) {
        historyWindow.current = tailWindow();
        scrollFollow.current = true;
        onNavigateTail?.();
        setPendingInputs((old) => ({...pruneRestoredRejected(old, id), [local.id]: local}));
      }
      // Same React event batch as the pending bubble, after durable intent and before POST.
      draftStore.setImmediate(id, '');
      syncDraftStores(browserStorage, id, '', draftStore);
      syncDraftFiles(browserStorage, id, []);
      const request = intentRequest(intent);
      if (intent.to) await post('/workspace/send', {...request, key: intent.id, kind: 'task'});
      else
        await post('/conversations/' + id + '/messages', {
          ...request,
          ...(overrideIncomingWork ? {overrideIncomingWork} : {}),
        });
      const sentId = intent.id;
      setPendingInputs((old) => (old[sentId] ? {...old, [sentId]: {...old[sentId], phase: 'accepted'}} : old));
      acknowledgeComposerIntent(browserStorage, id, sentId);
      syncComposerIntent(browserStorage, {source, instanceId, chatId: id, id: sentId, phase: 'accepted'});
      if (selectedRef.current === id && sendIntent.current?.id === sentId) {
        sendIntent.current = null;
        manualSendModeRef.current = false;
        setContinuationMode('continue');
        const nextHasFiles = filesRef.current.length > 0 || (readLocal('aw-files-' + id, []) as any[]).length > 0;
        setSendMode(defaultSendModeForChat(getContext().currentChat, nextHasFiles));
      }
      // Never clear a newer draft or move the reader on a late acknowledgment.
      refreshQueue?.current?.request({list: true, ...(selectedRef.current === id ? {detail: true} : {})}, true);
    } catch (e: any) {
      if (intent) {
        const sentId = intent.id;
        const {definiteRefusal} = classifySendFailure(e);
        if (definiteRefusal) {
          flushDraftStores(browserStorage, id);
          const restored = rejectComposerIntent(browserStorage, id, intent, formatDraftVersion(Date.now(), idFactory()));
          const liveFiles = readDraftFiles(browserStorage, id) as ComposerFileItem[];
          const attRejection = restored
            ? resolveAttachmentRejection(e, (restored.files as ComposerFileItem[]) || [])
            : resolveAttachmentRejection(e, liveFiles, (intent.draftSnapshot?.files as ComposerFileItem[]) || []);
          if (restored) {
            setPendingInputs((old) => {
              if (!old[sentId]) return old;
              const next = {...old};
              delete next[sentId];
              return next;
            });
            syncDraftStores(browserStorage, id, restored.text, draftStore);
            if (attRejection.isAttachmentError) {
              if (attRejection.changed) {
                writeDraftFiles(browserStorage, id, attRejection.nextFiles);
              } else {
                syncDraftFiles(browserStorage, id, attRejection.nextFiles);
              }
            } else {
              syncDraftFiles(browserStorage, id, attRejection.nextFiles);
            }
            composerError(id, attRejection.errorDescriptor);
          } else {
            if (attRejection.isAttachmentError && attRejection.changed) {
              writeDraftFiles(browserStorage, id, attRejection.nextFiles);
            }
            setPendingInputs((old) =>
              old[sentId]
                ? {...old, [sentId]: {...old[sentId], phase: 'rejected', error: attRejection.message, errorDescriptor: attRejection.errorDescriptor, restored: false}}
                : old,
            );
            if (attRejection.isAttachmentError) composerError(id, attRejection.errorDescriptor);
          }
          // Re-read current state immediately on ALL stale-state refusal codes even without SSE.
          if (STALE_STATE_REFRESH_CODES.has(e?.code)) {
            refreshQueue?.current?.request({list: true, detail: true}, true);
            refresh?.();
          }
          syncComposerIntent(browserStorage, {
            source,
            instanceId,
            chatId: id,
            id: sentId,
            phase: 'rejected',
            error: attRejection.message,
            errorDescriptor: attRejection.errorDescriptor,
            restored: restored ? {text: restored.text, files: attRejection.nextFiles} : null,
          });
          if (selectedRef.current === id) {
            sendIntent.current = savedIntent(browserStorage, id);
            if (restored) {
              draftStore.setImmediate(id, restored.text);
            }
          }
        } else {
          const unknownContext = typeof e?.code === 'string' && e.code.startsWith('upstream_') ? 'proxy' : 'command';
          const unknownDesc = captureServerError(e, unknownContext);
          setPendingInputs((old) =>
            old[sentId] ? {...old, [sentId]: {...old[sentId], phase: 'unknown', error: e?.message, errorDescriptor: unknownDesc}} : old,
          );
          syncComposerIntent(browserStorage, {
            source,
            instanceId,
            chatId: id,
            id: sentId,
            phase: 'unknown',
            error: e?.message,
            errorDescriptor: unknownDesc,
          });
        }
      } else {
        composerError(id, e?.uiError ?? captureServerError(e, 'command', {key: 'composerAct.sendFailed'}));
      }
    } finally {
      sendingNowRef.current.delete(id);
      setSendingChats((old) => {
        const next = {...old};
        delete next[id];
        return next;
      });
    }
  }

  async function resumeBlockingWork(work: BlockingIncomingWorkView, overrideResolution?: string) {
    if (!selected || sendingNowRef.current.has(selected) || uploading || getPaneUploadCount(source, selected) > 0) return;
    const id = selected;
    sendingNowRef.current.add(id);
    setSendingChats((old) => ({...old, [id]: true}));
    try {
      await resumeUnderLock(id, work, overrideResolution);
    } finally {
      sendingNowRef.current.delete(id);
      setSendingChats((old) => {
        const next = {...old};
        delete next[id];
        return next;
      });
    }
  }

  async function resumeUnderLock(id: string, work: BlockingIncomingWorkView, overrideResolution?: string) {
    const {currentChat, currentSession, currentExternalRun} = getContext();
    if (currentExternalRun || selectedRef.current !== id) return;
    const effectiveWork =
      currentSession?.identity?.conversationId === id &&
      currentSession.laneView?.blockingIncomingWork?.id === work.id
        ? currentSession.laneView.blockingIncomingWork
        : work;
    if (effectiveWork.status !== work.status || effectiveWork.updatedAt !== work.updatedAt) {
      setBlockingPulse((n) => n + 1);
      return;
    }
    if (effectiveWork.overrideActions && !effectiveWork.overrideActions.canResume) {
      composerError(
        id,
        effectiveWork.overrideActions.resumeReason ||
          effectiveWork.overrideActions.cancelAndSendReason ||
          {kind: 'i18n', key: 'composerAct.resumeUnavailable'},
      );
      return;
    }
    const useOverrideResolution = typeof overrideResolution === 'string' && overrideResolution.trim().length > 0;
    let currentDraft = '';
    if (!useOverrideResolution) {
      flushDraftStores(browserStorage, id);
      currentDraft = draftStore.readLatest(id);
      if (!currentDraft.trim() && !files.length) {
        composerError(id, {kind: 'i18n', key: 'composerAct.enterReplyToResume'});
        return;
      }
      const sendImageCheck = validateUploadImageAttachments(currentChat?.engine, [], files);
      if (!sendImageCheck.ok) {
        composerError(
          id,
          sendImageCheck.errorDescriptor ??
            (sendImageCheck.error
              ? {kind: 'text', text: sendImageCheck.error}
              : {kind: 'i18n', key: 'composerAct.unsupportedImage'}),
        );
        return;
      }
    }
    const resolutionText = useOverrideResolution ? overrideResolution!.trim() : currentDraft;
    const initialDraftVersion = useOverrideResolution ? '' : draftVersion(browserStorage, id);
    const sentFilesSnapshot = useOverrideResolution ? [] : [...files];
    const initialFileIds = JSON.stringify(sentFilesSnapshot.map((f) => f.id));
    composerError(id, '');
    try {
      await post('/workspace/work/' + encodeURIComponent(effectiveWork.id) + '/resume', {
        resolution: resolutionText,
        attachments: sentFilesSnapshot.map((f) => f.id),
        rearmParent: true,
        expectedConversationId: id,
        expected: {
          updatedAt: effectiveWork.updatedAt,
          key: effectiveWork.key,
          root: effectiveWork.root,
          reportStatus: effectiveWork.reportStatus,
          reportMessageId: effectiveWork.reportMessageId,
          nextStep: effectiveWork.nextStep,
        },
      });
      if (!useOverrideResolution) {
        flushDraftStores(browserStorage, id);
        const latestVersion = draftVersion(browserStorage, id);
        const latestDraft = draftStore.readLatest(id);
        const latestFileIds = JSON.stringify(readLocal('aw-files-' + id, []).map((f: any) => f.id));
        if (latestVersion === initialDraftVersion && latestDraft === currentDraft && latestFileIds === initialFileIds) {
          editDraftVersion(browserStorage, id, formatDraftVersion(Date.now(), idFactory()));
          browserStorage.setItem('aw-draft-' + id, '');
          syncDraftStores(browserStorage, id, '', draftStore);
          writeDraftFiles(browserStorage, id, []);
          if (selectedRef.current === id) {
            draftStore.setImmediate(id, '');
          }
        }
      }
      refreshQueue?.current?.request({list: true, detail: true}, true);
      refresh?.();
    } catch (e: any) {
      // 117-V2-P1-02: Always read the LIVE draft files list from storage (not the stale closure
      // snapshot from click time) so concurrent file additions/removals during an in-flight resume
      // are preserved and ONLY the rejected attachmentId is stripped.
      const liveFiles = readDraftFiles(browserStorage, id) as ComposerFileItem[];
      const attRejection = resolveAttachmentRejection(e, liveFiles, sentFilesSnapshot);
      if (attRejection.isAttachmentError) {
        if (attRejection.changed) {
          writeDraftFiles(browserStorage, id, attRejection.nextFiles);
        }
        composerError(id, attRejection.errorDescriptor);
      } else {
        composerError(id, captureServerError(e, 'command', {key: 'composerAct.resumeFailed'}));
      }
      if (STALE_STATE_REFRESH_CODES.has(e?.code)) {
        refreshQueue?.current?.request({list: true, detail: true}, true);
        refresh?.();
      }
    }
  }

  async function cancelBlockingWork(work: BlockingIncomingWorkView) {
    if (!selected || sendingNowRef.current.has(selected) || uploading || getPaneUploadCount(source, selected) > 0) return;
    const id = selected;
    const {currentSession} = getContext();
    const effectiveWork =
      currentSession?.identity?.conversationId === id &&
      currentSession.laneView?.blockingIncomingWork?.id === work.id
        ? currentSession.laneView.blockingIncomingWork
        : work;
    if (effectiveWork.overrideActions && !effectiveWork.overrideActions.canCancel) {
      composerError(
        id,
        effectiveWork.overrideActions.cancelReason ||
          effectiveWork.overrideActions.cancelAndSendReason ||
          {kind: 'i18n', key: 'composerAct.cancelUnavailable'},
      );
      return;
    }
    sendingNowRef.current.add(id);
    setSendingChats((old) => ({...old, [id]: true}));
    composerError(id, '');
    try {
      await post('/workspace/work/' + encodeURIComponent(effectiveWork.id) + '/cancel', {
        reason: getActiveI18n().t('composerAct.cancelledByOwnerInChat'),
        expectedConversationId: id,
        expectedUpdatedAt: effectiveWork.updatedAt,
        expectedStatus: effectiveWork.status,
      });
      refreshQueue?.current?.request({list: true, detail: true}, true);
      refresh?.();
    } catch (e: any) {
      composerError(id, captureServerError(e, 'command', {key: 'composerAct.cancelFailed'}));
      if (STALE_STATE_REFRESH_CODES.has(e?.code)) {
        refreshQueue?.current?.request({list: true, detail: true}, true);
        refresh?.();
      }
    } finally {
      sendingNowRef.current.delete(id);
      setSendingChats((old) => {
        const next = {...old};
        delete next[id];
        return next;
      });
    }
  }

  function blockingComposerProps(
    work: BlockingIncomingWorkView | null | undefined,
    onOpenChat?: (conversationId: string) => void,
  ) {
    const active = work || null;
    return {
      blockingIncomingWork: active,
      blockingPulse,
      composerErrorText: (selected && composerErrors[selected]) || '',
      onDismissComposerError: () => {
        if (selected) composerError(selected, '');
      },
      onOpenParentChat: onOpenChat
        ? (parentConvId: string, transferDraft: boolean) => {
            if (transferDraft) transferDraftToChat(parentConvId);
            onOpenChat(parentConvId);
          }
        : undefined,
      onResumeBlockingWork: active ? () => resumeBlockingWork(active) : undefined,
      onQuickRetryFailure:
        active?.failureKind === 'cyberPolicy'
          ? () =>
              resumeBlockingWork(
                active,
                active.hadExternalToolCalls === false
                  ? 'Retry after OpenAI cyberPolicy false positive (no external commands executed). Continue the assignment in neutral phrasing.'
                  : 'Retry after verifying receipt following OpenAI cyberPolicy false positive. Continue the assignment in neutral phrasing without repeating completed steps.',
              )
          : active?.failureKind === 'thirdPartyQuota'
            ? () =>
                resumeBlockingWork(
                  active,
                  active.hadExternalToolCalls === false
                    ? 'Retry after third-party model usage limit (no external commands executed). Continue the assignment.'
                    : 'Retry after checking saved progress following third-party model usage limit. Continue the assignment without repeating completed steps.',
                )
            : active?.failureKind === 'geminiApiError'
              ? () => {
                  const tag = active.failureDetail?.summary ? ` (${active.failureDetail.summary})` : '';
                  return resumeBlockingWork(
                    active,
                    active.hadExternalToolCalls === false
                      ? `Retry after Gemini API error${tag} (no external commands executed). Continue the assignment.`
                      : `Retry after checking saved progress following Gemini API error${tag}. Continue the assignment without repeating completed steps.`,
                  );
                }
              : undefined,
      onQuickRetryCyberPolicy:
        active?.failureKind === 'cyberPolicy'
          ? () =>
              resumeBlockingWork(
                active,
                active.hadExternalToolCalls === false
                  ? 'Retry after OpenAI cyberPolicy false positive (no external commands executed). Continue the assignment in neutral phrasing.'
                  : 'Retry after verifying receipt following OpenAI cyberPolicy false positive. Continue the assignment in neutral phrasing without repeating completed steps.',
              )
          : undefined,
      onCancelAndSendBlockingWork: active
        ? () =>
            send({
              overrideIncomingWork: {
                workId: active.id,
                action: 'cancel_and_send',
                expectedUpdatedAt: active.updatedAt,
              },
            })
        : undefined,
      onCancelBlockingWork: active ? () => cancelBlockingWork(active) : undefined,
    };
  }

  return {
    blockingPulse,
    setBlockingPulse,
    send,
    resumeBlockingWork,
    cancelBlockingWork,
    blockingComposerProps,
  };
}
