import React from 'react';
import {isEmptyFinalTurnMessage} from '../src/lane-view';
import {compactMail, MessageContent} from './workbench';
import {ProgressTime} from './chat-progress';
import {MessageModelSignature} from './message-model-signature';
import {FileAttachment} from './image-preview';
import {HelperContent} from './participants';
import {SystemMessage} from './system-message';
import {GeminiLiveTurnClock} from './gemini-live-status';
import {cancellationLabel, queuedDeliveryLabel} from './deferred-delivery';
import {SteerReview} from './steer-review';
import type {ExecutionClock} from './execution-clock';
import type {messagePresentation} from './message-author';
import type {DeferredTurnAnchor} from './chat-reading-helpers';
import {getActiveI18n, useI18n} from './i18n/index.ts';

function formatAnchorClock(iso: string): string {
  if (!iso) return '';
  return getActiveI18n().fmt.time(iso, true, '');
}

function scrollMessageInClosestPane(trigger: HTMLElement, messageId: string) {
  const box = trigger.closest('.messages');
  if (!box) return;
  const target = [...box.querySelectorAll<HTMLElement>('[data-message-id]')].find(
    (el) => el.dataset.messageId === messageId,
  );
  if (!target) return;
  const top =
    box.scrollTop + target.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientTop - 16;
  box.scrollTo({top: Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight)), behavior: 'smooth'});
  target.classList.add('history-jump');
  window.setTimeout(() => target.classList.remove('history-jump'), 2000);
}

export function DeferredTurnDivider({
  anchor,
  onJump,
}: {
  anchor: DeferredTurnAnchor;
  onJump?: (messageId: string) => void;
}) {
  const {t} = useI18n();
  const clock = formatAnchorClock(anchor.createdAt);
  const prefix = anchor.inProgress ? t('msg.inProgressPrefix') : t('msg.replyToPrefix');
  return (
    <div
      className={'deferred-turn-divider' + (anchor.inProgress ? ' is-live' : '')}
      role="note"
      data-deferred-anchor-for={anchor.inputId}
    >
      <button
        type="button"
        className="deferred-turn-anchor"
        title={t('msg.jumpToSourceTitle')}
        onClick={(e) => {
          if (onJump) onJump(anchor.inputId);
          else scrollMessageInClosestPane(e.currentTarget, anchor.inputId);
        }}
      >
        <span className="deferred-turn-glyph" aria-hidden="true">↳</span>
        <span className="deferred-turn-meta">
          {prefix}
          {clock ? t('msg.atClock', {clock}) : ''}:
        </span>
        <span className="deferred-turn-snippet">«{anchor.snippet}»</span>
        <span className="deferred-turn-jump" aria-hidden="true">↗</span>
      </button>
    </div>
  );
}

type MessagePresentation = ReturnType<typeof messagePresentation>;

export interface ChatMessageItemProps {
  message: any;
  allMessages: any[];
  attachmentsMap?: Record<string, any>;
  presentation: MessagePresentation;
  recipientSlug: string;
  recipientAliases?: string[];
  authorLabel?: string;
  authorTitle?: string;
  position?: number;
  chatId?: string;
  chatStatus?: string;
  isSystem?: boolean;
  isChild?: boolean;
  systemSource?: string;
  resultSeen?: React.ReactNode;
  liveClockSince?: string;
  executionClock?: ExecutionClock;
  returned?: boolean;
  returning?: boolean;
  onReturnQueued?: (id: string) => void;
  onSteerReviewed?: (id: string) => Promise<unknown>;
  onSteerRefresh?: () => void;
  turnAnchor?: DeferredTurnAnchor;
  onJumpToMessage?: (messageId: string) => void;
}

export function ChatMessageItem({
  message: m,
  allMessages,
  attachmentsMap,
  presentation,
  recipientSlug,
  recipientAliases,
  authorLabel,
  authorTitle,
  position,
  chatId,
  chatStatus,
  isSystem = false,
  isChild = false,
  systemSource,
  resultSeen,
  liveClockSince,
  executionClock,
  returned = false,
  returning = false,
  onReturnQueued,
  onSteerReviewed,
  onSteerRefresh,
  turnAnchor,
  onJumpToMessage,
}: ChatMessageItemProps) {
  const {t} = useI18n();
  const text = m.displayText || m.text || '';
  const isPeer = !isSystem && !isChild && presentation.kind === 'peer';
  const useCollapsibleCard = Boolean(systemSource && (isSystem || isPeer));
  const peerMail = isPeer ? compactMail(text, recipientSlug, recipientAliases) : null;
  const collapsiblePreviewText = peerMail ? peerMail.body : text;
  const attachmentsNode = m.attachments?.length > 0 && (
    <div className="attachments">
      {m.attachments.map((aid: string) => (
        <FileAttachment key={aid} file={attachmentsMap?.[aid] || {id: aid, name: t('attach.fileFallback')}} />
      ))}
    </div>
  );

  return (
    <>
    {turnAnchor && <DeferredTurnDivider anchor={turnAnchor} onJump={onJumpToMessage} />}
    <article
      className={
        'message ' +
        presentation.kind +
        (m.status === 'commentary' ? ' commentary' : '') +
        (m.status === 'cancelled' ? ' message-cancelled' : '')
      }
      data-message-id={m.id}
      data-message-position={position || undefined}
    >
      <div className="message-author">
        {m.status === 'cancelled' && <span className="message-cancelled-label">{t('msg.cancelled')}</span>}
        <span title={authorTitle}>
          {authorLabel ?? presentation.author}
          {m.status === 'commentary' ? t('msg.commentarySuffix') : ''}
          {m.turnProgress && chatStatus === 'running' && executionClock && liveClockSince && (
            <GeminiLiveTurnClock since={liveClockSince} clock={executionClock} />
          )}
        </span>
        <ProgressTime value={m.createdAt} />
        {m.role === 'assistant' && m.status === 'completed' && m.modelSignature && (
          <MessageModelSignature signature={m.modelSignature} />
        )}
      </div>
      <div className="message-body" dir="auto">
        {useCollapsibleCard && systemSource ? (
          <SystemMessage
            source={systemSource}
            messageId={m.id}
            text={collapsiblePreviewText}
            allowTechnicalCollapse={isSystem}
            attachmentCount={m.attachments?.length || 0}
            attachments={attachmentsNode}
            afterText={resultSeen}
          >
            <MessageContent
              text={text}
              peer={isPeer}
              recipient={recipientSlug}
              recipientAliases={recipientAliases}
            />
          </SystemMessage>
        ) : isChild ? (
          <HelperContent text={m.text}>
            <MessageContent
              text={text}
              peer={false}
              recipient={recipientSlug}
              recipientAliases={recipientAliases}
            />
          </HelperContent>
        ) : (
          <MessageContent
            text={text}
            peer={presentation.kind === 'peer'}
            userText={presentation.kind === 'user'}
            recipient={recipientSlug}
            recipientAliases={recipientAliases}
          />
        )}
        {!useCollapsibleCard && resultSeen}
        {!useCollapsibleCard && attachmentsNode}
        {isEmptyFinalTurnMessage(m, allMessages) && (
          <div
            className="turn-empty-final-outcome"
            role="status"
            data-empty-final-input={m.id}
            data-empty-final-turn={(m as any).adapterTurnId || m.nativeTurnId}
          >
            {t('msg.emptyFinalOutcome')}
          </div>
        )}
      </div>
      {['queued', 'sending', 'accepted'].includes(m.status) && presentation.kind === 'user' && (
        <small className="delivery">
          {m.status === 'queued'
            ? <span>{queuedDeliveryLabel(m, chatStatus || '')}</span>
            : m.status === 'sending'
              ? t('msg.sendingToEngine')
              : t('msg.acceptedByEngine')}
          {onReturnQueued &&
            ['queued', 'cancelled'].includes(m.status) &&
            !m.workId &&
            !m.purpose &&
            !returned && (
              <button
                className="queue-return"
                title={t('msg.returnToEditorTitle')}
                aria-label={t('msg.returnToEditorAria')}
                disabled={returning}
                onClick={() => onReturnQueued(m.id)}
              >
                {t('msg.returnToEditor')}
              </button>
            )}
        </small>
      )}
      {m.status === 'cancelled' && (
        <small className="message-cancelled-note">{cancellationLabel(m)}</small>
      )}
      {['steering', 'steered', 'steered_completed'].includes(m.status) && (
        <small className="delivery">
          {m.status === 'steering'
            ? t('msg.steerChecking')
            : t('msg.steerDelivered')}
        </small>
      )}
      {chatId &&
        onSteerReviewed &&
        onSteerRefresh &&
        ['steer_uncertain', 'steer_reviewed'].includes(m.status) && (
          <SteerReview
            key={chatId + ':' + m.id}
            conversationId={chatId}
            messageId={m.id}
            status={m.status}
            mark={() => onSteerReviewed(m.id)}
            refresh={onSteerRefresh}
          />
        )}
    </article>
    </>
  );
}
