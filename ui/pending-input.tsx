import React from 'react';
import {getActiveI18n, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';

export type PendingInput={id:string;chatId:string;text:string;attachments:{id:string;name:string}[];phase:'sending'|'accepted'|'unknown'|'rejected';error?:string;errorDescriptor?:StoredUiError;to?:string;restored?:boolean;legacyStorage?:boolean};
export function pendingInput(intent:any,chatId:string,files:{id:string;name:string}[],phase:PendingInput['phase']):PendingInput|null {
  if(!chatId||!intent?.id||typeof intent.text!=='string'||!Array.isArray(intent.attachments))return null;
  const fallbackName = getActiveI18n().t('progress.attachment');
  return {
    id:intent.id,
    chatId,
    text:intent.text,
    phase,
    ...(intent.to?{to:intent.to}:{}),
    ...(intent.legacyStorage?{legacyStorage:true}:{}),
    attachments:intent.attachments.map((id:string)=>({id,name:files.find(f=>f.id===id)?.name||fallbackName})),
  };
}
export function inputObserved(input:PendingInput,chatId:string,messages:any[]):boolean {
  return !input.to && input.chatId===chatId && messages.some(m=>m.id===input.id&&m.role==='user');
}
export function pruneRestoredRejected(inputs:Record<string,PendingInput>,chatId:string):Record<string,PendingInput> {
  let changed=false;
  const next:Record<string,PendingInput>={};
  for(const [k,v] of Object.entries(inputs)) {
    if(v.chatId===chatId && v.phase==='rejected' && v.restored===true) {
      changed=true;
      continue;
    }
    next[k]=v;
  }
  return changed?next:inputs;
}
export function visiblePendingInputs(inputs:Record<string,PendingInput>,chatId:string,messages:any[]):PendingInput[] {
  return Object.values(inputs).filter(input=>input.chatId===chatId&&!inputObserved(input,chatId,messages));
}
export function PendingInputMessage({
  input,
  onHide,
  onDiscard,
  onDismiss,
}: {
  input: PendingInput;
  onHide?: (input: PendingInput) => void;
  onDiscard?: (input: PendingInput) => void;
  /** @deprecated legacy alias for restored-only dismiss */
  onDismiss?: (input: PendingInput) => void;
}) {
  const { locale, t } = useI18n();
  const errorText = input.errorDescriptor ? renderStoredUiError(input.errorDescriptor, locale, t) : input.error;
  const isRecoveryCopy = input.phase === 'rejected' && input.restored !== true;
  const isLegacyCopy = isRecoveryCopy && input.legacyStorage === true;
  const isUnknownLegacy = input.phase === 'unknown' && input.legacyStorage === true;
  const label = {
    sending: t('pendingIn.sending'),
    accepted: input.to ? t('pendingIn.acceptedWork') : t('pendingIn.acceptedMsg'),
    unknown: t('pendingIn.unknown'),
    rejected: isLegacyCopy
      ? t('pendingIn.rejectedLegacy')
      : isRecoveryCopy
        ? t('pendingIn.rejectedRecovery')
        : t('pendingIn.rejectedSaved'),
  }[input.phase];
  const hideHandler = onHide || (input.restored === true ? onDismiss : undefined);
  return <article className="message user local-input" data-pending-input-id={input.id} data-recovery-copy={isRecoveryCopy ? 'true' : undefined} data-legacy-storage={isLegacyCopy ? 'true' : undefined}>
    <div className="message-author">
      <span>{t('author.you')}{input.to?' → '+input.to:''} · <span role="status">{label}</span></span>
      {input.phase === 'rejected' && (hideHandler || (isRecoveryCopy && onDiscard)) && (
        <span className="pending-input-actions">
          {hideHandler && (
            <button
              type="button"
              className="pending-input-dismiss"
              aria-label={
                isRecoveryCopy
                  ? t('pendingIn.hideRecoveryAria')
                  : t('pendingIn.hideRejectedAria')
              }
              title={isRecoveryCopy ? t('pendingIn.hideRecoveryTitle') : t('pendingIn.hideAction')}
              onClick={() => hideHandler(input)}
            >
              {isRecoveryCopy ? t('pendingIn.hideAction') : '×'}
            </button>
          )}
          {isRecoveryCopy && onDiscard && (
            <button
              type="button"
              className="pending-input-discard"
              aria-label={
                isLegacyCopy
                  ? t('pendingIn.discardLegacyAria')
                  : t('pendingIn.discardRecoveryAria')
              }
              title={
                isLegacyCopy
                  ? t('pendingIn.discardLegacyTitle')
                  : t('pendingIn.discardRecoveryAria')
              }
              onClick={() => onDiscard(input)}
            >
              {isLegacyCopy ? t('pendingIn.removeThisVersion') : t('pendingIn.deleteCopy')}
            </button>
          )}
        </span>
      )}
      {input.phase === 'unknown' && onDiscard && (
        <span className="pending-input-actions">
          <button
            type="button"
            className="pending-input-discard"
            aria-label={
              isUnknownLegacy
                ? t('pendingIn.discardUnknownLegacyAria')
                : t('pendingIn.discardUnknownAria')
            }
            title={
              isUnknownLegacy
                ? t('pendingIn.discardLegacyTitle')
                : t('pendingIn.discardUnknownTitle')
            }
            onClick={() => onDiscard(input)}
          >
            {isUnknownLegacy ? t('pendingIn.removeThisVersion') : t('pendingIn.removeAction')}
          </button>
        </span>
      )}
    </div>
    <div className="message-body" dir="auto">
      <p style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{input.text}</p>
      {!!input.attachments.length&&<div className="attachments">{input.attachments.map(file=><span key={file.id}>▧ <bdi className="bidi-ltr">{file.name}</bdi></span>)}</div>}
      {errorText&&<div role="alert">{errorText}</div>}
    </div>
  </article>;
}

export function PendingInputsSection({
  pendingInputs,
  chatId,
  messages,
  hiddenPendingIds,
  onHide,
  onDiscard,
  onRevealHidden,
}: {
  pendingInputs: Record<string, PendingInput>;
  chatId: string;
  messages: any[];
  hiddenPendingIds: Record<string, true>;
  onHide: (input: PendingInput) => void;
  onDiscard: (input: PendingInput) => void;
  onRevealHidden: () => void;
}) {
  const { t } = useI18n();
  const allPending = visiblePendingInputs(pendingInputs, chatId, messages);
  const shownPending = allPending.filter((item) => !hiddenPendingIds[item.id]);
  const hiddenCount = allPending.length - shownPending.length;
  if (!shownPending.length && !hiddenCount) return null;
  return (
    <>
      {shownPending.map((input) => (
        <PendingInputMessage
          key={input.id}
          input={input}
          onHide={onHide}
          onDiscard={onDiscard}
        />
      ))}
      {hiddenCount > 0 && (
        <div className="hidden-pending-bar" role="status">
          <span>{t('pendingIn.hiddenCount', { count: hiddenCount })}</span>
          <button type="button" onClick={onRevealHidden}>{t('pendingIn.showAction')}</button>
        </div>
      )}
    </>
  );
}
