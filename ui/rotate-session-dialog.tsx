import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {RotateSessionOptionsView, RotateSessionResult} from '../src/session-rotate';
import {engineLabel} from './gemini-state';
import {containModalTab} from './modal-focus';
import {isImeComposing, useI18n} from './i18n/index.ts';
import './switch-engine.css';

export function RotateSessionDialog({
  chatId,
  get,
  post,
  onResult,
  onClose,
}: {
  chatId: string;
  get: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, value: unknown) => Promise<RotateSessionResult>;
  onResult: (result: RotateSessionResult) => void;
  onClose: () => void;
}) {
  const {t, fmt} = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const [data, setData] = useState<RotateSessionOptionsView>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removeNativeFile, setRemoveNativeFile] = useState(true);

  useEffect(() => {
    const opener = document.querySelector<HTMLElement>('.chat-actions-menu > summary');
    const dialog = ref.current;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener?.isConnected && !document.querySelector('dialog[open]')) opener.focus({preventScroll: true});
    };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    setData(undefined);
    setError('');
    get('/conversations/' + encodeURIComponent(chatId) + '/rotate-session-options', {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    })
      .then((value: RotateSessionOptionsView) => {
        if (abort.signal.aborted) return;
        setData(value);
        setRemoveNativeFile(!!value?.current?.canRemoveFile);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e?.message || t('rotate.loadFailed'));
      });
    return () => abort.abort();
  }, [chatId, get]);

  async function submit() {
    if (submitting.current || !data?.allowed) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await post('/conversations/' + encodeURIComponent(chatId) + '/rotate-session', {
        removeNativeFile: data.current.canRemoveFile ? removeNativeFile : false,
        pruneSubagents: true,
        expectedRevision: data.controlRevision,
        expectedEngine: data.current.engine,
        expectedProfile: data.current.profile,
        expectedNativeId: data.current.nativeId || undefined,
      });
      onResult(result);
      onClose();
    } catch (e: any) {
      setError(e?.message || t('rotate.failed'));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const blocked = data && !data.allowed ? data.reason || t('rotate.unavailable') : '';
  const cur = data?.current;
  const queuedMessagesCount = data?.queuedMessagesCount ?? 0;

  return createPortal(
    <dialog
      ref={ref}
      className="switch-engine-dialog rotate-session-dialog"
      aria-labelledby="rotate-session-title"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && isImeComposing(e)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        containModalTab(e);
      }}
    >
      <header className="switch-engine-header">
        <div>
          <h2 id="rotate-session-title">{t('rotate.title')}</h2>
          <p className="switch-engine-subtitle">
            {t('rotate.subtitle')}
          </p>
        </div>
        <button type="button" className="icon-btn" aria-label={t('common.close')} disabled={busy} onClick={onClose}>
          ×
        </button>
      </header>

      <div className="switch-engine-body">
        {!data && !error && <p className="switch-engine-loading">{t('projects.checkingSessionState')}</p>}
        {cur && (
          <div className="switch-engine-summary">
            <div>
              <strong>{t('rotate.currentSessionLabel')}</strong> {engineLabel(cur.engine)} · <bdi>{cur.profile}</bdi>
              {cur.nativeId ? ` (${cur.nativeId.slice(0, 8)}…)` : ''}
            </div>
            {cur.supportsFileArchive && (
              <div>
                <strong>{t('rotate.fileOnCLabel')}</strong>{' '}
                {cur.filePath
                  ? `${typeof cur.fileBytes === 'number' && Number.isFinite(cur.fileBytes) && cur.fileBytes >= 0 ? fmt.bytes(cur.fileBytes) : '-'}${cur.compressed ? t('rotate.compressedSuffix') : ''}${cur.fileAgeDays != null ? t('rotate.ageDaysSuffix', {days: fmt.number(cur.fileAgeDays)}) : ''}`
                  : t('rotate.fileMissing')}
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

        <p className="switch-engine-note">
          {t('rotate.historyNote')}
        </p>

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
          className="primary"
          disabled={busy || !data?.allowed}
          onClick={() => void submit()}
        >
          {busy ? t('rotate.submitting') : t('rotate.submitBtn')}
        </button>
      </footer>
    </dialog>,
    document.body,
  );
}
