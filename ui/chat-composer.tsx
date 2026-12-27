import React, {useEffect, useMemo, useRef, useSyncExternalStore} from 'react';
import {ComposerOptions} from './composer-options';
import {DeliverySend} from './delivery';
import {isImeComposing, useI18n} from './i18n/index.ts';
import {PreviewImage} from './image-preview';
import {MobileAttachments, MobilePasteHint} from './mobile-attachments';
import {buildEntityTree, formatEntityValueLabel} from './entity-tree-picker';
import {COMPOSER_RESIZED_EVENT} from './viewport';
import {AutoTextarea} from './workbench';
import type {BlockingIncomingWorkView} from '../src/lane-view';
import type {ComposerFileItem} from './use-chat-composer';

export interface ChatComposerProps {
  compact?: boolean;
  chatId: string;
  chatTitle?: string;
  subscribeDraft: (listener: () => void) => () => void;
  getDraft: () => string;
  files: ComposerFileItem[];
  recipient?: string;
  sendMode: string;
  continuationMode?: 'continue' | 'single_step';
  interruptsActiveTurn?: boolean;
  steersActiveTurn?: boolean;
  uploading: boolean;
  sending: boolean;
  pasteHintVisible?: boolean;
  currentExternalRun?: boolean;
  primaryActionReason?: string;
  sendAllowed: boolean;
  sendDeniedReason?: string;
  hasCurrentSession?: boolean;
  blockingIncomingWork?: BlockingIncomingWorkView | null;
  blockingPulse?: number;
  composerErrorText?: string;
  onDismissComposerError?: () => void;
  onOpenParentChat?: (conversationId: string, transferDraft: boolean) => void;
  onRotateSession?: () => void;
  onResumeBlockingWork?: () => void | Promise<void>;
  onQuickRetryFailure?: () => void | Promise<void>;
  onQuickRetryCyberPolicy?: () => void | Promise<void>;
  onCancelAndSendBlockingWork?: () => void | Promise<void>;
  onCancelBlockingWork?: () => void | Promise<void>;
  limits?: {attachmentMiB?: number} | null;
  entities?: any[];
  projects?: any[];
  onEditDraft: (value: string) => void;
  onEditFiles: (value: ComposerFileItem[]) => void;
  onRemoveFile?: (fileId: string) => void;
  onUpload: (items: FileList | File[], targetId?: string) => void | Promise<void>;
  onCancelUploads?: () => void;
  onRecipientChange?: (value: string) => void;
  onSendModeChange: (value: string) => void;
  onContinuationModeChange?: (value: 'continue' | 'single_step') => void;
  onSend: () => void | Promise<void>;
  onDismissPasteHint?: () => void;
  onShowPasteHint?: () => void;
  isSelectedChat?: (chatId: string) => boolean;
}

export const ChatComposer = React.memo(function ChatComposer(props: ChatComposerProps) {
  const {
    compact = false,
    chatId,
    chatTitle,
    subscribeDraft,
    getDraft,
    files,
    recipient = '',
    sendMode,
    continuationMode = 'continue',
    interruptsActiveTurn = false,
    steersActiveTurn = false,
    uploading,
    sending,
    pasteHintVisible = false,
    currentExternalRun = false,
    primaryActionReason = '',
    sendAllowed,
    sendDeniedReason,
    hasCurrentSession = true,
    blockingIncomingWork = null,
    blockingPulse = 0,
    composerErrorText = '',
    onDismissComposerError,
    onOpenParentChat,
    onRotateSession,
    onResumeBlockingWork,
    onQuickRetryFailure,
    onQuickRetryCyberPolicy,
    onCancelAndSendBlockingWork,
    onCancelBlockingWork,
    limits = null,
    entities = [],
    projects = [],
    onEditDraft,
    onEditFiles,
    onRemoveFile,
    onUpload,
    onCancelUploads,
    onRecipientChange,
    onSendModeChange,
    onContinuationModeChange,
    onSend,
    onDismissPasteHint,
    onShowPasteHint,
    isSelectedChat,
  } = props;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const desktopOpenedForRef = useRef('');
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const { t, fmt } = useI18n();
  const draft = useSyncExternalStore(subscribeDraft, getDraft, getDraft);
  useEffect(() => {
    if (typeof window !== 'undefined' && typeof Event === 'function') {
      window.dispatchEvent(new Event(COMPOSER_RESIZED_EVENT));
    }
  }, [chatId]);
  const recipientLabel = useMemo(
    () => (recipient ? formatEntityValueLabel(buildEntityTree(projects, entities), recipient, recipient) : ''),
    [projects, entities, recipient],
  );
  const toolsNode = useMemo(() => {
    if (compact) {
      return (
        <div className="composer-tools">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const picked = Array.from(e.target.files || []);
              e.target.value = '';
              if (picked.length) void onUpload(picked);
            }}
          />
          <button
            type="button"
            className="split-attach-btn"
            aria-label={t('composer.attachAria')}
            title={t('composer.attachTitle')}
            disabled={uploading || !sendAllowed}
            onClick={() => fileInputRef.current?.click()}
          >
            +
          </button>
        </div>
      );
    }
    return (
      <div className="composer-tools">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const target = desktopOpenedForRef.current;
            desktopOpenedForRef.current = '';
            const picked = Array.from(e.target.files || []);
            e.target.value = '';
            if (picked.length && target && (!isSelectedChat || isSelectedChat(target))) void onUpload(picked, target);
          }}
        />
        <button
          type="button"
          className="composer-desktop-attach"
          aria-label={t('composer.attachAria')}
          title={limits?.attachmentMiB ? t('composer.attachLimitTitle', {mib: limits.attachmentMiB}) : t('composer.attachAria')}
          disabled={uploading}
          onClick={() => {
            desktopOpenedForRef.current = chatId;
            if (fileInputRef.current) {
              fileInputRef.current.value = '';
              fileInputRef.current.click();
            }
          }}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        <ComposerOptions key={chatId}>
          {limits?.attachmentMiB !== undefined && <small className="muted">{t('composer.attachLimitNote', {mib: limits.attachmentMiB})}</small>}
          <MobileAttachments
            chatId={chatId}
            onFiles={(items, targetId) => {
              if (!isSelectedChat || isSelectedChat(targetId)) void onUpload(items, targetId);
            }}
          />
        </ComposerOptions>
      </div>
    );
  }, [
    compact,
    chatId,
    limits,
    uploading,
    sendAllowed,
    onUpload,
    isSelectedChat,
    t,
  ]);

  const activeBlocking = !recipient ? blockingIncomingWork : null;
  const hasPayload = Boolean(draft.trim() || files.length > 0);
  const overrideActions = activeBlocking?.overrideActions;
  const canResumeBlocking = overrideActions ? overrideActions.canResume : true;
  const canCancelBlocking = overrideActions ? overrideActions.canCancel : true;
  const canCancelAndSendBlocking = overrideActions ? overrideActions.canCancelAndSend : true;
  const resumeDeniedReason = !canResumeBlocking
    ? overrideActions?.resumeReason ||
      overrideActions?.cancelAndSendReason ||
      t('composer.resumeUnavailable')
    : '';
  const cancelDeniedReason = !canCancelBlocking
    ? overrideActions?.cancelReason ||
      overrideActions?.cancelAndSendReason ||
      t('composer.cancelUnavailable')
    : '';
  const cancelAndSendDeniedReason = !canCancelAndSendBlocking
    ? overrideActions?.cancelAndSendReason || t('composer.overrideUnavailable')
    : '';
  const visibleBlockingDenialReason = useMemo(() => {
    if (!activeBlocking) return '';
    const reasons: string[] = [];
    const addReason = (value: string) => {
      if (value && !reasons.includes(value)) reasons.push(value);
    };
    if (!canResumeBlocking) addReason(resumeDeniedReason);
    if (hasPayload && !canCancelAndSendBlocking) addReason(cancelAndSendDeniedReason);
    if (!hasPayload && !canCancelBlocking) addReason(cancelDeniedReason);
    return reasons.join(' ');
  }, [
    activeBlocking,
    hasPayload,
    canResumeBlocking,
    canCancelBlocking,
    canCancelAndSendBlocking,
    resumeDeniedReason,
    cancelDeniedReason,
    cancelAndSendDeniedReason,
  ]);
  const decision = activeBlocking?.status === 'waiting_owner';
  const isDirectOwnerDecisionReply = Boolean(decision && onResumeBlockingWork && canResumeBlocking && !currentExternalRun);
  const submit = isDirectOwnerDecisionReply ? onResumeBlockingWork! : onSend;
  const sendBlocked = currentExternalRun || (!isDirectOwnerDecisionReply &&
    (!!activeBlocking || (compact ? !sendAllowed : !recipient && hasCurrentSession && !sendAllowed)));
  const blockingTone = activeBlocking
    ? activeBlocking.status === 'uncertain'
      ? 'danger'
      : activeBlocking.parentOwned
        ? 'info'
        : 'warning'
    : 'info';
  const blockingFromSuffix = activeBlocking?.fromEntity
    ? t('composer.fromEntitySuffix', { entity: activeBlocking.fromEntity })
    : '';
  const isCyberPolicyBlocking = Boolean(
    activeBlocking && activeBlocking.status === 'uncertain' && activeBlocking.failureKind === 'cyberPolicy',
  );
  const isThirdPartyQuotaBlocking = Boolean(
    activeBlocking && activeBlocking.status === 'uncertain' && activeBlocking.failureKind === 'thirdPartyQuota',
  );
  const isGeminiApiErrorBlocking = Boolean(
    activeBlocking && activeBlocking.status === 'uncertain' && activeBlocking.failureKind === 'geminiApiError',
  );
  const quickRetryHandler =
    onQuickRetryFailure ?? (isCyberPolicyBlocking ? onQuickRetryCyberPolicy : undefined);
  const showQuickRetryFailure = Boolean(
    (isCyberPolicyBlocking || isThirdPartyQuotaBlocking || isGeminiApiErrorBlocking) &&
      !hasPayload &&
      quickRetryHandler,
  );
  const showRotateSessionAction = Boolean(
    (isCyberPolicyBlocking || isGeminiApiErrorBlocking) && onRotateSession,
  );
  const resetSuffix = (() => {
    const resetIn = activeBlocking?.failureDetail?.resetIn || '';
    if (!resetIn) return '';
    const resetAt = activeBlocking?.failureDetail?.resetAt;
    const resetTime =
      typeof resetAt === 'number' && Number.isFinite(resetAt) ? fmt.time(resetAt, false, '') : '';
    return resetTime
      ? t('composer.resetInWithTimeSuffix', { resetIn, time: resetTime })
      : t('composer.resetInSuffix', { resetIn });
  })();
  const apiErrorDetailSuffix = (() => {
    const summary = activeBlocking?.failureDetail?.summary || '';
    const summaryPart = summary ? t('composer.errorDetailSuffix', { detail: summary }) : '';
    return summaryPart + resetSuffix;
  })();
  const blockingText = activeBlocking
    ? isCyberPolicyBlocking
      ? activeBlocking.hadExternalToolCalls === false
        ? t('composer.blockingCyberPolicyClean', { from: blockingFromSuffix })
        : t('composer.blockingCyberPolicy', { from: blockingFromSuffix })
      : isThirdPartyQuotaBlocking
        ? activeBlocking.hadExternalToolCalls === false
          ? t('composer.blockingThirdPartyQuotaClean', { from: blockingFromSuffix, reset: resetSuffix })
          : t('composer.blockingThirdPartyQuota', { from: blockingFromSuffix, reset: resetSuffix })
        : isGeminiApiErrorBlocking
          ? activeBlocking.hadExternalToolCalls === false
            ? t('composer.blockingGeminiApiErrorClean', { from: blockingFromSuffix, detail: apiErrorDetailSuffix })
            : t('composer.blockingGeminiApiError', { from: blockingFromSuffix, detail: apiErrorDetailSuffix })
          : activeBlocking.status === 'uncertain'
            ? t('composer.blockingUncertain', { from: blockingFromSuffix })
            : activeBlocking.parentOwned && activeBlocking.fromEntity
              ? t('composer.blockingParentWaiting', { from: activeBlocking.fromEntity })
              : t('composer.blockingWaitingOwner', { from: blockingFromSuffix })
    : '';
  const quickRetryTitle = isThirdPartyQuotaBlocking
    ? t('composer.blockingThirdPartyQuotaRetryTitle')
    : isGeminiApiErrorBlocking
      ? t('composer.blockingGeminiApiErrorRetryTitle')
      : t('composer.blockingCyberPolicyRetryTitle');

  const blockingResumeInputHint =
    activeBlocking && onResumeBlockingWork && canResumeBlocking && !hasPayload && !showQuickRetryFailure
      ? t(decision ? 'composer.decisionHint' : 'composer.blockingEmptyHint')
      : '';

  return (
    <footer
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files?.length) void onUpload(e.dataTransfer.files);
      }}
    >
      <div className="composer-wrap">
        {composerErrorText && (
          <div className="composer-error-bar" role="alert">
            <span>{composerErrorText}</span>
            {onDismissComposerError && (
              <button type="button" aria-label={t('composer.dismissErrorAria')} onClick={onDismissComposerError}>
                ×
              </button>
            )}
          </div>
        )}
        {activeBlocking && (
          <div
            key={activeBlocking.id + ':' + blockingPulse}
            className={
              'composer-blocking-bar tone-' + blockingTone + (blockingPulse > 0 ? ' is-pulsed' : '')
            }
            role="status"
            data-blocking-work-id={activeBlocking.id}
            data-blocking-work-status={activeBlocking.status}
            data-blocking-failure-kind={activeBlocking.failureKind || undefined}
          >
            <p className="composer-blocking-text">
              {blockingText}
              {blockingPulse > 0 && t('composer.blockingPulseHint')}
            </p>
            {visibleBlockingDenialReason && (
              <p className="composer-blocking-reason" role="note" data-testid="blocking-override-reason">
                {visibleBlockingDenialReason}
              </p>
            )}
            {blockingResumeInputHint && (
              <p className="composer-blocking-hint" role="note" data-testid="blocking-resume-input-hint">
                {blockingResumeInputHint}
              </p>
            )}
            <div className="composer-blocking-actions">
              {activeBlocking.fromConversationId && onOpenParentChat && (
                <button
                  type="button"
                  disabled={sending || uploading}
                  onClick={() => onOpenParentChat(activeBlocking.fromConversationId!, !decision && hasPayload)}
                >
                  {!decision && hasPayload
                    ? t('composer.moveDraftToParent', { parent: activeBlocking.fromEntity || t('composer.parentFallback') })
                    : t('composer.openParent', { parent: activeBlocking.fromEntity || t('composer.parentFallback') })}
                </button>
              )}
              {showRotateSessionAction && (
                <button
                  type="button"
                  disabled={sending || uploading}
                  onClick={onRotateSession}
                >
                  {t('main.menuRotateSession')}
                </button>
              )}
              {showQuickRetryFailure ? (
                <button
                  type="button"
                  className="primary-override"
                  disabled={!canResumeBlocking || sending || uploading}
                  title={!canResumeBlocking ? resumeDeniedReason : quickRetryTitle}
                  onClick={() => {
                    if (canResumeBlocking) void quickRetryHandler!();
                  }}
                >
                  {t('composer.blockingCyberPolicyRetry')}
                </button>
              ) : onResumeBlockingWork ? (
                <button
                  type="button"
                  className="primary-override"
                  disabled={currentExternalRun || !canResumeBlocking || !hasPayload || sending || uploading}
                  title={
                    !canResumeBlocking
                      ? resumeDeniedReason
                      : !hasPayload
                        ? t('composer.enterReplyHint')
                        : t('composer.sendAsWorkReplyTitle')
                  }
                  onClick={() => {
                    if (canResumeBlocking) void onResumeBlockingWork();
                  }}
                >
                  {t(decision ? 'composer.replyResume' : 'composer.blockingResume')}
                </button>
              ) : null}
              {hasPayload && onCancelAndSendBlockingWork && (
                <button
                  type="button"
                  className="danger-override"
                  disabled={!canCancelAndSendBlocking || sending || uploading}
                  title={
                    !canCancelAndSendBlocking
                      ? cancelAndSendDeniedReason
                      : t('composer.cancelAndSendTitle')
                  }
                  onClick={() => {
                    if (canCancelAndSendBlocking) void onCancelAndSendBlockingWork();
                  }}
                >
                  {t('composer.blockingCancelAndSend')}
                </button>
              )}
              {!hasPayload && onCancelBlockingWork && (
                <button
                  type="button"
                  className="danger-override"
                  disabled={!canCancelBlocking || sending || uploading}
                  title={
                    !canCancelBlocking
                      ? cancelDeniedReason
                      : t('composer.cancelWorkTitle')
                  }
                  onClick={() => {
                    if (canCancelBlocking) void onCancelBlockingWork();
                  }}
                >
                  {t('composer.blockingCancel')}
                </button>
              )}
            </div>
          </div>
        )}
        <div className="composer">
          <div className="pending-files">
            {files.map((f) => (
              <span key={f.id}>
                {f.mime?.startsWith('image/') && <PreviewImage src={'/api/files/' + f.id} name={f.name} />} ▧ <bdi className="bidi-ltr">{f.name}</bdi>
                <button
                  type="button"
                  aria-label={t('composer.removeFile', { name: f.name })}
                  onClick={() => (onRemoveFile ? onRemoveFile(f.id) : onEditFiles(files.filter((x) => x.id !== f.id)))}
                >
                  ×
                </button>
              </span>
            ))}
            {uploading && (
              <>
                <span>{t('composer.uploading')}</span>
                {onCancelUploads && (
                  <button type="button" aria-label={t('composer.cancelUploads')} onClick={onCancelUploads}>
                    {t('common.cancel')}
                  </button>
                )}
              </>
            )}
          </div>
          {!compact && recipient && onRecipientChange && (
            <div className="recipient-chip">
              <span>{t('composer.recipientChip', { label: `\u2068${recipientLabel}\u2069` })}</span>
              <button aria-label={t('composer.clearRecipientAria')} onClick={() => onRecipientChange('')}>
                ×
              </button>
            </div>
          )}
          {!recipient && continuationMode === 'single_step' && onContinuationModeChange && (
            <div className="recipient-chip continuation-chip">
              <span>{t('composer.singleStepChip')}</span>
              <button type="button" aria-label={t('composer.clearSingleStepAria')} onClick={() => onContinuationModeChange('continue')}>
                ×
              </button>
            </div>
          )}
          {!compact && pasteHintVisible && onDismissPasteHint && <MobilePasteHint editorRef={editorRef} onDismiss={onDismissPasteHint} />}
          <div className="composer-entry">
            {toolsNode}
            <AutoTextarea
              ref={editorRef}
              dir="auto"
              aria-label={compact ? t('composer.placeholder', { target: `\u2068${chatTitle || t('header.splitView')}\u2069` }) : t('progress.message')}
              placeholder={
                currentExternalRun
                  ? t('composer.placeholderGeneric')
                  : activeBlocking && onResumeBlockingWork && canResumeBlocking
                    ? t(decision ? 'composer.decisionPlaceholder' : 'composer.placeholderResume')
                    : !compact && recipient
                      ? t('composer.placeholder', { target: `\u2068${recipient}\u2069` })
                      : chatTitle
                        ? t('composer.placeholder', { target: `\u2068${chatTitle}\u2069` })
                        : t('composer.placeholderGeneric')
              }
              title={
                currentExternalRun
                  ? primaryActionReason
                  : !sendAllowed && !isDirectOwnerDecisionReply
                    ? sendDeniedReason
                    : undefined
              }
              value={draft}
              onChange={(e) => {
                if (pasteHintVisible) onDismissPasteHint?.();
                onEditDraft(e.target.value);
              }}
              onPaste={(e) => {
                if (pasteHintVisible) onDismissPasteHint?.();
                const pasted = Array.from(e.clipboardData?.files || []);
                if (pasted.length) {
                  e.preventDefault();
                  void onUpload(pasted);
                }
              }}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !isImeComposing(e) &&
                  (isDirectOwnerDecisionReply || window.matchMedia('(pointer:fine)').matches)
                ) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <DeliverySend
              key={compact ? chatId : chatId + ':' + recipient}
              value={sendMode}
              onChange={onSendModeChange}
              onSend={() => void submit()}
              decisionLabel={isDirectOwnerDecisionReply ? t('composer.replyResume') : undefined}
              recipient={recipient}
              sending={sending}
              interruptsActiveTurn={interruptsActiveTurn}
              steersActiveTurn={steersActiveTurn}
              disabled={sending || uploading || (!draft.trim() && !files.length) || sendBlocked}
            />
          </div>
        </div>
      </div>
    </footer>
  );
});
