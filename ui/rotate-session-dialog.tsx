import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {RotateSessionOptionsView, RotateSessionResult} from '../src/session-rotate';
import type {UnarchiveCodexSessionResult} from '../src/codex-unarchive';
import {engineLabel} from './gemini-state';
import {useImeSafeDialogProps, useModalDialogLifecycle} from './engine-dialog-shared';
import {useI18n} from './i18n/index.ts';
import './switch-engine.css';

export function RotateSessionDialog({
  chatId,
  get,
  post,
  onResult,
  onClose,
}: {
  chatId: string;
  get: (url: string, init?: RequestInit) => Promise<unknown>;
  post: (url: string, value: unknown) => Promise<RotateSessionResult | UnarchiveCodexSessionResult>;
  onResult: (result: Pick<RotateSessionResult | UnarchiveCodexSessionResult, 'conversation' | 'currentSession'>) => void;
  onClose: () => void;
}) {
  const {t, fmt} = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [data, setData] = useState<RotateSessionOptionsView>();
  const [error, setError] = useState('');
  const [action, setAction] = useState<'rotate-session' | 'unarchive-native-session'>();
  const busy = !!action;
  const [removeNativeFile, setRemoveNativeFile] = useState(true);

  useModalDialogLifecycle(ref, {restoreFocus: 'chat-actions-menu'});
  const dialogProps = useImeSafeDialogProps({onClose, canClose: () => !submitting.current, trapTab: true});

  useEffect(() => {
    const abort = new AbortController();
    setData(undefined);
    setError('');
    get('/conversations/' + encodeURIComponent(chatId) + '/rotate-session-options', {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    })
      .then((response) => {
        if (abort.signal.aborted) return;
        const value = response as RotateSessionOptionsView;
        setData(value);
        setRemoveNativeFile(!!value?.current?.canRemoveFile);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e?.message || t('rotate.loadFailed'));
      });
    return () => abort.abort();
  }, [chatId, get]);

  async function submit(operation: 'rotate-session' | 'unarchive-native-session') {
    const restore = operation === 'unarchive-native-session';
    if (submitting.current || !data || !(restore ? data.canUnarchive : data.allowed)) return;
    submitting.current = true;
    setAction(operation);
    setError('');
    try {
      const result = await post('/conversations/' + encodeURIComponent(chatId) + '/' + operation, {
        ...(!restore && {removeNativeFile: data.current.canRemoveFile && removeNativeFile, pruneSubagents: true}),
        expectedRevision: data.controlRevision,
        expectedEngine: data.current.engine,
        expectedProfile: data.current.profile,
        expectedNativeId: data.current.nativeId || undefined,
      });
      onResult(result);
      onClose();
    } catch (e) {
      setError(e instanceof Error && e.message || t(restore ? 'rotate.unarchiveFailed' : 'rotate.failed'));
    } finally {
      submitting.current = false;
      setAction(undefined);
    }
  }

  const blocked = data && !data.allowed && !data.canUnarchive ? data.reason || t('rotate.unavailable') : '';
  const cur = data?.current;
  const bytes = cur?.fileBytes;
  const size = typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? fmt.bytes(bytes) : '';
  const queuedMessagesCount = data?.queuedMessagesCount ?? 0;

  return createPortal(
    <dialog
      ref={ref}
      className="switch-engine-dialog rotate-session-dialog"
      aria-labelledby="rotate-session-title"
      {...dialogProps}
    >
      <header className="switch-engine-header">
        <div>
          <h2 id="rotate-session-title">{cur?.archivedInCodex ? t('rotate.archivedTitle') : t('rotate.title')}</h2>
          <p className="switch-engine-subtitle">
            {cur?.archivedInCodex ? t('rotate.archivedInCodexNotice') : t('rotate.subtitle')}
          </p>
        </div>
        <button type="button" className="icon-btn" aria-label={t('common.close')} disabled={busy} onClick={onClose}>
          &times;
        </button>
      </header>

      <div className="switch-engine-body">
        {!data && !error && <p className="switch-engine-loading">{t('projects.checkingSessionState')}</p>}
        {cur && (
          <div className="switch-engine-summary">
            <div>
              <strong>{t('rotate.currentSessionLabel')}</strong> {engineLabel(cur.engine)} &middot; <bdi>{cur.profile}</bdi>
              {cur.nativeId ? ` (${cur.nativeId.slice(0, 8)}\u2026)` : ''}
            </div>
            {cur.supportsFileArchive && (
              <div>
                <strong>{cur.archivedInCodex ? t('rotate.fileArchivedInCodex') : t('rotate.fileOnCLabel')}</strong>{' '}
                {cur.filePath || cur.archivedInCodex ? <>
                  {size || (cur.archivedInCodex ? '' : '-')}
                  {cur.compressed && t('rotate.compressedSuffix')}
                  {cur.fileAgeDays != null && t('rotate.ageDaysSuffix', {days: fmt.number(cur.fileAgeDays)})}
                </> : t('rotate.fileMissing')}
              </div>
            )}
            {cur.sharedWithChatIds.length > 0 && (
              <div className="switch-engine-warning">
                {t('rotate.sharedWarning', {count: cur.sharedWithChatIds.length})}
              </div>
            )}
            {cur.removeBlockedReason && cur.sharedWithChatIds.length === 0 && (
              <div className="switch-engine-warning">{cur.removeBlockedReason}</div>
            )}
          </div>
        )}

        {data?.allowed && data.recoveryMode === 'missing_native_file' && queuedMessagesCount > 0 && (
          <p className="switch-engine-note" role="status">
            {t('rotate.missingRecoveryQueuedHint', {count: queuedMessagesCount})}
          </p>
        )}

        {cur?.canRemoveFile && (
          <label className="check switch-row">
            <span>{t('rotate.archiveAndRemove')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={removeNativeFile}
              disabled={busy || !data?.allowed}
              onChange={(e) => setRemoveNativeFile(e.target.checked)}
            />
          </label>
        )}

        {!cur?.archivedInCodex && <p className="switch-engine-note">
          {t('rotate.historyNote')}
        </p>}

        {blocked && (
          <div role="alert" className="switch-engine-error">
            {blocked}
          </div>
        )}
        {error && (
          <div role="alert" className="switch-engine-error">
            {error}
          </div>
        )}
      </div>

      <footer className="switch-engine-footer">
        <button type="button" className="ghost" disabled={busy} onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={data?.canUnarchive ? 'ghost' : 'primary'}
          disabled={busy || !data?.allowed}
          onClick={() => void submit('rotate-session')}
        >
          {action === 'rotate-session' ? t('rotate.submitting') : t('rotate.submitBtn')}
        </button>
        {data?.canUnarchive && (
          <button type="button" className="primary" disabled={busy} onClick={() => void submit('unarchive-native-session')}>
            {action === 'unarchive-native-session' ? t('rotate.unarchiving') : t('rotate.unarchiveBtn')}
          </button>
        )}
      </footer>
    </dialog>,
    document.body,
  );
}
