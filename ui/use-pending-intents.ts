import {useCallback, useEffect, useRef, useState, type MutableRefObject} from 'react';
import {getActiveI18n, type StoredUiError} from './i18n/index.ts';
import {browserStorage} from './local-store';
import {
  subscribeComposerIntentSync,
  syncComposerIntent,
  syncDraftFiles,
  type DraftStore,
} from './draft-storage';
import {
  acknowledgeComposerIntent,
  clearSentDraft,
  savedIntent,
  savedIntents,
  type ComposerIntent,
} from './composer-intent';
import {inputObserved, pendingInput, type PendingInput} from './pending-input';
import type {ComposerFileItem, ComposerSource} from './use-chat-draft-and-files';

function hydrateSavedIntents(chatId: string): Record<string, PendingInput> {
  const out: Record<string, PendingInput> = {};
  if (!chatId) return out;
  for (const intent of savedIntents(browserStorage, chatId)) {
    const restored = pendingInput(
      intent,
      chatId,
      intent.draftSnapshot?.files || [],
      intent.outcome === 'rejected' ? 'rejected' : 'unknown',
    );
    if (restored) out[restored.id] = restored;
  }
  return out;
}

export interface UsePendingIntentsOptions {
  source: ComposerSource;
  instanceId: string;
  selected: string;
  selectedRef: MutableRefObject<string>;
  detail: any;
  draftStore: DraftStore;
  sendingNowRef: MutableRefObject<Set<string>>;
  sendingChats: Record<string, boolean>;
  composerError: (chat: string, value: StoredUiError | string) => void;
  onIntentAcceptedSync: (chatId: string) => void;
}

export function usePendingIntents(opts: UsePendingIntentsOptions) {
  const {
    source,
    instanceId,
    selected,
    selectedRef,
    detail,
    draftStore,
    sendingNowRef,
    sendingChats,
    composerError,
    onIntentAcceptedSync,
  } = opts;

  const sendIntent = useRef<ComposerIntent | null>(null);
  const [hiddenPendingIds, setHiddenPendingIds] = useState<Record<string, true>>({});
  const [pendingInputs, setPendingInputs] = useState<Record<string, PendingInput>>(() =>
    source === 'split' ? hydrateSavedIntents(selected) : {},
  );
  const onAcceptedRef = useRef(onIntentAcceptedSync);
  onAcceptedRef.current = onIntentAcceptedSync;

  useEffect(() => {
    const detachIntents = subscribeComposerIntentSync(browserStorage, (event) => {
      if (event.instanceId ? event.instanceId === instanceId : event.source === source) return;
      if (source === 'split' && event.chatId !== selectedRef.current) return;
      if (event.phase === 'discarded') {
        setPendingInputs((old) => {
          if (!old[event.id]) return old;
          const next = {...old};
          delete next[event.id];
          return next;
        });
        setHiddenPendingIds((old) => {
          if (!old[event.id]) return old;
          const next = {...old};
          delete next[event.id];
          return next;
        });
        if (selectedRef.current === event.chatId && sendIntent.current?.id === event.id) {
          sendIntent.current = savedIntent(browserStorage, event.chatId);
        }
        return;
      }
      const phase = event.phase;
      setPendingInputs((old) => {
        if (phase === 'rejected') {
          if (event.restored) {
            if (!old[event.id]) return old;
            const next = {...old};
            delete next[event.id];
            return next;
          }
          const existing =
            old[event.id] ||
            (() => {
              const found = savedIntents(browserStorage, event.chatId).find((item) => item.id === event.id);
              return found
                ? pendingInput(found, event.chatId, found.draftSnapshot?.files || [], 'rejected')
                : null;
            })();
          return existing
            ? {...old, [event.id]: {...existing, phase: 'rejected', error: event.error, ...(event.errorDescriptor ? {errorDescriptor: event.errorDescriptor} : {}), restored: false}}
            : old;
        }
        const existing =
          old[event.id] ||
          (phase === 'unknown'
            ? (() => {
                const found = savedIntents(browserStorage, event.chatId).find((item) => item.id === event.id);
                return found ? pendingInput(found, event.chatId, found.draftSnapshot?.files || [], 'unknown') : null;
              })()
            : null);
        return existing
          ? {...old, [event.id]: {...existing, phase, error: event.error, ...(event.errorDescriptor ? {errorDescriptor: event.errorDescriptor} : {})}}
          : old;
      });
      if (selectedRef.current === event.chatId) {
        if (event.phase === 'rejected') {
          sendIntent.current = savedIntent(browserStorage, event.chatId);
          if (event.restored) {
            draftStore.setImmediate(event.chatId, event.restored.text);
            syncDraftFiles(browserStorage, event.chatId, event.restored.files as ComposerFileItem[]);
            if (event.errorDescriptor || event.error) composerError(event.chatId, event.errorDescriptor || event.error || '');
          } else if (source === 'split' && (event.errorDescriptor || event.error)) {
            composerError(event.chatId, event.errorDescriptor || event.error || '');
          }
        } else if (event.phase === 'accepted' && (source === 'split' || sendIntent.current?.id === event.id)) {
          if (sendIntent.current?.id === event.id) sendIntent.current = null;
          onAcceptedRef.current(event.chatId);
        }
      }
    });
    return () => {
      detachIntents();
    };
  }, [draftStore, selectedRef, source, instanceId, composerError]);

  useEffect(() => {
    if (detail?.conversation?.id !== selected || !Array.isArray(detail.messages)) return;
    const confirmedIds = new Set(detail.messages.map((m: any) => m.id));
    for (const intent of savedIntents(browserStorage, selected)) {
      if (confirmedIds.has(intent.id)) {
        acknowledgeComposerIntent(browserStorage, selected, intent.id);
      }
    }
    setPendingInputs((old) => {
      const remove = Object.values(old).filter(
        (input) => !sendingNowRef.current.has(input.chatId) && inputObserved(input, selected, detail.messages || []),
      );
      if (!remove.length) return old;
      const next = {...old};
      for (const input of remove) {
        delete next[input.id];
        acknowledgeComposerIntent(browserStorage, input.chatId, input.id);
        if (sendIntent.current?.id === input.id) sendIntent.current = null;
      }
      return next;
    });
  }, [detail, selected, sendingChats, sendingNowRef]);

  const restoreIntentsForChat = useCallback(
    (chatId: string): ComposerIntent | null => {
      const latest = savedIntent(browserStorage, chatId);
      sendIntent.current = latest;
      const restoredIntents = savedIntents(browserStorage, chatId);
      for (const intent of restoredIntents) clearSentDraft(browserStorage, chatId, intent);
      setHiddenPendingIds({});
      setPendingInputs((old) => {
        const next = source === 'split' ? {} : {...old};
        for (const intent of restoredIntents) {
          const restored = pendingInput(
            intent,
            chatId,
            intent.draftSnapshot?.files || [],
            intent.outcome === 'rejected' ? 'rejected' : 'unknown',
          );
          if (restored && !next[restored.id]) next[restored.id] = restored;
        }
        return next;
      });
      return latest;
    },
    [source],
  );

  // Hiding a restored banner removes the in-memory notification; hiding an un-restored
  // recovery copy only collapses it in this pane while keeping the durable localStorage copy intact.
  const hidePendingInput = useCallback((input: PendingInput) => {
    if (input.restored === true) {
      setPendingInputs((old) => {
        if (!old[input.id]) return old;
        const next = {...old};
        delete next[input.id];
        return next;
      });
      return;
    }
    setHiddenPendingIds((old) => (old[input.id] ? old : {...old, [input.id]: true}));
  }, []);

  const revealHiddenPendingInputs = useCallback(() => {
    setHiddenPendingIds({});
  }, []);

  // Only clear UI state and broadcast 'discarded' AFTER storage removal succeeds;
  // on failure retain access to the copy, show an error, and allow retry.
  const discardPendingInput = useCallback(
    (input: PendingInput) => {
      const removed = acknowledgeComposerIntent(browserStorage, input.chatId, input.id);
      if (!removed) {
        const errDesc: StoredUiError = {kind: 'i18n', key: 'composerAct.discardStorageFailed'};
        const msg = getActiveI18n().t('composerAct.discardStorageFailed');
        setHiddenPendingIds((old) => {
          if (!old[input.id]) return old;
          const next = {...old};
          delete next[input.id];
          return next;
        });
        setPendingInputs((old) =>
          old[input.id] ? {...old, [input.id]: {...old[input.id], error: msg, errorDescriptor: errDesc}} : old,
        );
        composerError(input.chatId, errDesc);
        return false;
      }
      setPendingInputs((old) => {
        if (!old[input.id]) return old;
        const next = {...old};
        delete next[input.id];
        return next;
      });
      setHiddenPendingIds((old) => {
        if (!old[input.id]) return old;
        const next = {...old};
        delete next[input.id];
        return next;
      });
      composerError(input.chatId, '');
      syncComposerIntent(browserStorage, {source, instanceId, chatId: input.chatId, id: input.id, phase: 'discarded'});
      if (sendIntent.current?.id === input.id) sendIntent.current = savedIntent(browserStorage, input.chatId);
      return true;
    },
    [source, instanceId, composerError],
  );

  return {
    sendIntent,
    pendingInputs,
    setPendingInputs,
    hiddenPendingIds,
    hidePendingInput,
    revealHiddenPendingInputs,
    discardPendingInput,
    restoreIntentsForChat,
  };
}
