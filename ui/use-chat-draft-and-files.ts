import {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject} from 'react';
import {captureServerError, renderStoredUiError, useI18n, type StoredUiError} from './i18n/index.ts';
import {browserStorage} from './local-store';
import {
  createDraftStore,
  flushDraftStores,
  formatDraftVersion,
  formatFilesDraftVersion,
  readDraftFiles,
  subscribeDraftFiles,
  syncDraftFiles,
  syncDraftStores,
  writeDraftFiles,
  type DraftStore,
} from './draft-storage';
import {draftVersion, editDraftVersion} from './composer-intent';
import {readLocal} from './chat-reading-helpers';
import {prepareImageUploadFiles, validateUploadImageAttachments} from './gemini-attachments';

export type ComposerFileItem = {id: string; name: string; mime?: string; size?: number};

export type ComposerSource = 'primary' | 'split';

type PaneUploadEvent = {
  source: ComposerSource;
  chatId: string;
  count: number;
  error?: StoredUiError | string;
};

const activePaneUploads = new Map<string, number>();
const paneUploadListeners = new Set<(event: PaneUploadEvent) => void>();

function paneUploadKey(source: ComposerSource, chatId: string): string {
  return source + ':' + chatId;
}

export function getPaneUploadCount(source: ComposerSource, chatId: string): number {
  return chatId ? activePaneUploads.get(paneUploadKey(source, chatId)) || 0 : 0;
}

function emitPaneUpload(event: PaneUploadEvent): void {
  for (const listener of paneUploadListeners) listener(event);
}

export interface UseChatDraftAndFilesOptions {
  source: ComposerSource;
  selected: string;
  selectedRef: MutableRefObject<string>;
  detail: any;
  getContextRef: MutableRefObject<() => {currentChat: any}>;
  api: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, value?: unknown) => Promise<any>;
  idFactory: () => string;
  setLimits?: (value: any) => void;
  setError?: (value: string) => void;
  refresh?: () => void;
  abortUploadsOnUnmount: boolean;
}

export function useChatDraftAndFiles(opts: UseChatDraftAndFilesOptions) {
  const {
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
  } = opts;

  const draftStoreRef = useRef<DraftStore | null>(null);
  if (!draftStoreRef.current) draftStoreRef.current = createDraftStore(browserStorage, idFactory, selected);
  const draftStore = draftStoreRef.current;

  // Per-chat isolated files store via useSyncExternalStore: async mutations on chat A
  // can never mutate or clear visible attachments of chat B.
  const subscribeSelectedFiles = useCallback(
    (onStoreChange: () => void) => {
      const target = selected;
      const detach = subscribeDraftFiles(browserStorage, (chatId) => {
        if (!target || chatId === target) onStoreChange();
      });
      const onStorage = (ev: StorageEvent) => {
        if (target && ev.key === 'aw-files-' + target) onStoreChange();
      };
      if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
      return () => {
        detach();
        if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
      };
    },
    [selected],
  );
  const getSelectedFiles = useCallback(
    () => readDraftFiles(browserStorage, selected) as ComposerFileItem[],
    [selected],
  );
  const files = useSyncExternalStore(subscribeSelectedFiles, getSelectedFiles, getSelectedFiles);
  const filesRef = useRef<ComposerFileItem[]>(files);
  filesRef.current = files;

  const [returning, setReturning] = useState('');
  const [uploads, setUploads] = useState<Record<string, number>>(() => {
    const count = getPaneUploadCount(source, selected);
    return count > 0 ? {[selected]: count} : {};
  });
  const uploading = (uploads[selected] || 0) > 0 || getPaneUploadCount(source, selected) > 0;
  const uploadControllers = useRef(new Map<string, Set<AbortController>>());
  const {locale, t} = useI18n();
  const [composerErrorStates, setComposerErrorStates] = useState<Record<string, StoredUiError | string>>({});
  const composerErrors = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(composerErrorStates)) {
      const rendered = renderStoredUiError(v, locale, t);
      if (rendered) out[k] = rendered;
    }
    return out;
  }, [composerErrorStates, locale, t]);

  const composerError = useCallback((chat: string, value: StoredUiError | string) => {
    setComposerErrorStates((old) => {
      const next = {...old};
      if (value) next[chat] = value;
      else delete next[chat];
      return next;
    });
  }, []);

  useEffect(() => {
    const detachDraft = draftStore.attachLifecycleFlush();
    const onPaneUpload = (event: PaneUploadEvent) => {
      if (event.source !== source) return;
      setUploads((old) => {
        const next = {...old};
        if (event.count > 0) next[event.chatId] = event.count;
        else delete next[event.chatId];
        return next;
      });
      if (event.error !== undefined) composerError(event.chatId, event.error);
    };
    paneUploadListeners.add(onPaneUpload);
    return () => {
      detachDraft();
      paneUploadListeners.delete(onPaneUpload);
      if (abortUploadsOnUnmount) {
        for (const group of uploadControllers.current.values()) {
          for (const controller of group) controller.abort();
        }
      }
    };
  }, [draftStore, source, abortUploadsOnUnmount, composerError]);

  const syncUploadsForChat = useCallback(
    (chatId: string) => {
      const uploadCount = getPaneUploadCount(source, chatId);
      setUploads((old) => {
        if ((old[chatId] || 0) === uploadCount) return old;
        const next = {...old};
        if (uploadCount > 0) next[chatId] = uploadCount;
        else delete next[chatId];
        return next;
      });
    },
    [source],
  );

  const editDraft = useCallback(
    (value: string) => {
      draftStore.edit(selectedRef.current, value);
      if (selectedRef.current) composerError(selectedRef.current, '');
    },
    [draftStore, selectedRef, composerError],
  );

  const editFiles = useCallback(
    (value: ComposerFileItem[]) => {
      const target = selectedRef.current;
      if (target) composerError(target, '');
      flushDraftStores(browserStorage, target);
      editDraftVersion(browserStorage, target, formatFilesDraftVersion(draftVersion(browserStorage, target), idFactory()));
      writeDraftFiles(browserStorage, target, value, {removeWhenEmpty: true});
    },
    [selectedRef, idFactory, composerError],
  );

  const removeFile = useCallback(
    (fileId: string) => {
      const target = selectedRef.current;
      flushDraftStores(browserStorage, target);
      const next = (readDraftFiles(browserStorage, target) as ComposerFileItem[]).filter((x) => x.id !== fileId);
      editDraftVersion(browserStorage, target, formatFilesDraftVersion(draftVersion(browserStorage, target), idFactory()));
      writeDraftFiles(browserStorage, target, next, {removeWhenEmpty: true});
    },
    [selectedRef, idFactory],
  );

  const attachFile = useCallback(
    (file: ComposerFileItem) => {
      const target = selectedRef.current;
      flushDraftStores(browserStorage, target);
      const next = [...(readDraftFiles(browserStorage, target) as ComposerFileItem[]), file];
      editDraftVersion(browserStorage, target, formatFilesDraftVersion(draftVersion(browserStorage, target), idFactory()));
      writeDraftFiles(browserStorage, target, next);
    },
    [selectedRef, idFactory],
  );

  const cancelUploads = useCallback(
    (chatId = selected) => {
      for (const controller of uploadControllers.current.get(chatId) || []) controller.abort();
    },
    [selected],
  );

  async function upload(items: FileList | File[], id = selectedRef.current) {
    // FileList is live: resetting the picker after onChange empties it.
    const pendingFiles = Array.from(items);
    if (!pendingFiles.length || !id) return;
    const controller = new AbortController();
    const group = uploadControllers.current.get(id) || new Set<AbortController>();
    group.add(controller);
    uploadControllers.current.set(id, group);
    const key = paneUploadKey(source, id);
    const nextCount = (activePaneUploads.get(key) || 0) + 1;
    activePaneUploads.set(key, nextCount);
    emitPaneUpload({source, chatId: id, count: nextCount, error: ''});
    try {
      const chatEngine =
        (detail?.conversation?.id === id ? detail.conversation?.engine : undefined) ||
        (getContextRef.current().currentChat?.id === id ? getContextRef.current().currentChat?.engine : undefined);
      const existingFiles = readLocal('aw-files-' + id, []);
      const preparedFiles = await prepareImageUploadFiles(chatEngine, pendingFiles);
      const imageCheck = validateUploadImageAttachments(chatEngine, existingFiles, preparedFiles);
      if (!imageCheck.ok) {
        const uiError: StoredUiError =
          imageCheck.errorDescriptor ??
          (imageCheck.error
            ? {kind: 'text', text: imageCheck.error}
            : {kind: 'i18n', key: 'composerAct.unsupportedImage'});
        throw Object.assign(new Error(imageCheck.error || 'Unsupported image'), {uiError});
      }
      const currentLimits = await api('/limits', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      setLimits?.(currentLimits);
      for (const file of preparedFiles) {
        if (currentLimits?.attachmentBytes && file.size > currentLimits.attachmentBytes) {
          const uiError: StoredUiError = {
            kind: 'i18n',
            key: 'composerAct.uploadMaxSize',
            params: {name: file.name, mib: currentLimits.attachmentMiB},
          };
          throw Object.assign(new Error('File exceeds maximum upload size'), {uiError});
        }
        const saved = await api('/uploads', {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(file.name),
          },
          body: file,
          signal: controller.signal,
        });
        const next = [...(readDraftFiles(browserStorage, id) as ComposerFileItem[]), saved];
        flushDraftStores(browserStorage, id);
        editDraftVersion(browserStorage, id, formatFilesDraftVersion(draftVersion(browserStorage, id), idFactory()));
        writeDraftFiles(browserStorage, id, next);
      }
    } catch (e: any) {
      // F3: Emit a reactive StoredUiError so open upload failures re-translate on locale switch.
      const errDesc: StoredUiError = controller.signal.aborted
        ? {kind: 'i18n', key: 'composerAct.uploadCancelled'}
        : e?.uiError
          ? e.uiError
          : captureServerError(e, 'proxy', {key: 'composerAct.uploadFailed'});
      emitPaneUpload({source, chatId: id, count: activePaneUploads.get(key) || 1, error: errDesc});
    } finally {
      group.delete(controller);
      if (!group.size) uploadControllers.current.delete(id);
      const remaining = Math.max(0, (activePaneUploads.get(key) || 1) - 1);
      if (remaining === 0) activePaneUploads.delete(key);
      else activePaneUploads.set(key, remaining);
      emitPaneUpload({source, chatId: id, count: remaining});
    }
  }

  function transferDraftToChat(targetChatId: string): boolean {
    const id = selectedRef.current;
    if (!id || !targetChatId || id === targetChatId) return false;
    flushDraftStores(browserStorage, id);
    const currentText = draftStore.readLatest(id);
    const currentFiles = [...filesRef.current];
    if (!currentText.trim() && !currentFiles.length) return false;
    flushDraftStores(browserStorage, targetChatId);
    const existingTargetText = browserStorage.getItem('aw-draft-' + targetChatId) || '';
    const nextTargetText = currentText.trim()
      ? existingTargetText.trim()
        ? existingTargetText + '\n\n' + currentText
        : currentText
      : existingTargetText;
    const existingTargetFiles = readLocal('aw-files-' + targetChatId, []) as ComposerFileItem[];
    const nextTargetFiles = [...existingTargetFiles, ...currentFiles].filter(
      (f, i, a) => a.findIndex((x) => x.id === f.id) === i,
    );
    const ver = formatDraftVersion(Date.now(), idFactory());
    if (browserStorage.trySetItem) {
      if (!browserStorage.trySetItem('aw-draft-' + targetChatId, nextTargetText)) return false;
      if (!browserStorage.trySetItem('aw-files-' + targetChatId, JSON.stringify(nextTargetFiles))) return false;
    } else {
      browserStorage.setItem('aw-draft-' + targetChatId, nextTargetText);
      browserStorage.setItem('aw-files-' + targetChatId, JSON.stringify(nextTargetFiles));
    }
    editDraftVersion(browserStorage, targetChatId, ver);
    syncDraftStores(browserStorage, targetChatId, nextTargetText, draftStore);
    syncDraftFiles(browserStorage, targetChatId, nextTargetFiles);

    editDraftVersion(browserStorage, id, formatDraftVersion(Date.now(), idFactory()));
    browserStorage.setItem('aw-draft-' + id, '');
    draftStore.setImmediate(id, '');
    syncDraftStores(browserStorage, id, '', draftStore);
    writeDraftFiles(browserStorage, id, []);
    composerError(id, '');
    return true;
  }

  async function returnQueued(mid: string) {
    const target = selectedRef.current;
    setReturning(mid);
    try {
      const result = await post('/conversations/' + target + '/queue-return', {id: mid});
      if (readLocal('aw-returned-' + target, []).includes(mid)) return;
      flushDraftStores(browserStorage, target);
      const previous = browserStorage.getItem('aw-draft-' + target) || '';
      const next = previous + (previous ? '\n\n' : '') + result.message.text;
      const attached = [...readLocal('aw-files-' + target, []), ...(Array.isArray(result.files) ? result.files : [])].filter(
        (f: any, i: number, a: any[]) => a.findIndex((x) => x.id === f.id) === i,
      );
      editDraftVersion(browserStorage, target, formatDraftVersion(Date.now(), idFactory()));
      browserStorage.setItem('aw-draft-' + target, next);
      browserStorage.setItem('aw-returned-' + target, JSON.stringify([...readLocal('aw-returned-' + target, []), mid]));
      syncDraftStores(browserStorage, target, next, draftStore);
      writeDraftFiles(browserStorage, target, attached);
      if (selectedRef.current === target) {
        draftStore.setImmediate(target, next);
        refresh?.();
      }
    } catch (e: any) {
      setError?.(e.message);
    } finally {
      setReturning('');
    }
  }

  function appendContext(text: string) {
    const target = selectedRef.current;
    flushDraftStores(browserStorage, target);
    const previous = browserStorage.getItem('aw-draft-' + target) || '';
    const next = previous + (previous ? '\n\n' : '') + text;
    editDraftVersion(browserStorage, target, formatDraftVersion(Date.now(), idFactory()));
    browserStorage.setItem('aw-draft-' + target, next);
    draftStore.setImmediate(target, next);
    syncDraftStores(browserStorage, target, next, draftStore);
  }

  return {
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
  };
}
