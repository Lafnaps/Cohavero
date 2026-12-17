import type {LocalStore} from './local-store';
import type {StoredUiError} from './i18n/index.ts';
import {draftVersion, editDraftVersion} from './composer-intent';

type StorageLike = Pick<LocalStore, 'getItem' | 'setItem' | 'removeItem'>;

export interface DraftStore {
  getDraft: () => string;
  subscribe: (listener: () => void) => () => void;
  edit: (chatId: string, value: string) => void;
  setImmediate: (chatId: string, value: string) => void;
  readLatest: (chatId: string) => string;
  flush: (chatId?: string) => void;
  dispose: () => void;
  attachLifecycleFlush: () => () => void;
}

const DEFAULT_DEBOUNCE_MS = 250;

interface RegisteredDraftStore {
  store: DraftStore;
  activeChat: () => string;
  pendingChat: () => string | null;
  applyExternal: (chatId: string, value: string) => void;
}

export type DraftFileItem = {id: string; name: string; mime?: string; size?: number};

export type ComposerIntentSyncEvent = {
  source: 'primary' | 'split';
  instanceId?: string;
  chatId: string;
  id: string;
  phase: 'accepted' | 'rejected' | 'unknown' | 'discarded';
  error?: string;
  errorDescriptor?: StoredUiError;
  restored?: {text: string; files: DraftFileItem[]} | null;
};

type FilesListener = (chatId: string, files: DraftFileItem[]) => void;
type IntentSyncListener = (event: ComposerIntentSyncEvent) => void;

const storesByStorage = new WeakMap<StorageLike, Set<RegisteredDraftStore>>();
const filesListenersByStorage = new WeakMap<StorageLike, Set<FilesListener>>();
const filesCacheByStorage = new WeakMap<StorageLike, Map<string, {raw: string; items: DraftFileItem[]}>>();
const intentSyncListenersByStorage = new WeakMap<StorageLike, Set<IntentSyncListener>>();
const EMPTY_DRAFT_FILES: DraftFileItem[] = [];

function filesCacheFor(storage: StorageLike): Map<string, {raw: string; items: DraftFileItem[]}> {
  let map = filesCacheByStorage.get(storage);
  if (!map) {
    map = new Map();
    filesCacheByStorage.set(storage, map);
  }
  return map;
}

function registryFor(storage: StorageLike): Set<RegisteredDraftStore> {
  let set = storesByStorage.get(storage);
  if (!set) {
    set = new Set();
    storesByStorage.set(storage, set);
  }
  return set;
}

function filesRegistryFor(storage: StorageLike): Set<FilesListener> {
  let set = filesListenersByStorage.get(storage);
  if (!set) {
    set = new Set();
    filesListenersByStorage.set(storage, set);
  }
  return set;
}

function intentRegistryFor(storage: StorageLike): Set<IntentSyncListener> {
  let set = intentSyncListenersByStorage.get(storage);
  if (!set) {
    set = new Set();
    intentSyncListenersByStorage.set(storage, set);
  }
  return set;
}

export function formatDraftVersion(editedAt: number, id: string): string {
  return `ts:${editedAt}:${id}`;
}

/**
 * Extracts the underlying text-edit revision token from a draft version string.
 * Files-only mutations wrap the current text revision as `files:<textRev>|<id>`
 * so aw-draft-version still changes for composer-intent / /permission guards,
 * while debounced text edits in another tab can tell that text was untouched.
 */
export function extractTextRevision(version: string): string {
  if (!version.startsWith('files:')) return version;
  const sep = version.lastIndexOf('|');
  return sep >= 6 ? version.slice(6, sep) : version;
}

export function formatFilesDraftVersion(currentVersion: string, id: string): string {
  return `files:${extractTextRevision(currentVersion)}|${id}`;
}

export function parseDraftVersionTs(version: string): number | null {
  const m = /^ts:(\d+):/.exec(extractTextRevision(version));
  return m ? Number(m[1]) : null;
}

/** Flush pending debounced edits across ALL editors (Primary & Split) sharing the same storage. */
export function flushDraftStores(storage: StorageLike, chatId?: string): void {
  for (const entry of registryFor(storage)) {
    if (!chatId || entry.pendingChat() === chatId) {
      entry.store.flush(chatId);
    }
  }
}

/** Synchronize an authoritative draft update to all sibling editors viewing the same chat. */
export function syncDraftStores(storage: StorageLike, chatId: string, value: string, source?: DraftStore): void {
  if (!chatId) return;
  for (const entry of registryFor(storage)) {
    if (entry.store === source) continue;
    entry.applyExternal(chatId, value);
  }
}

/**
 * Referentially-stable per-chat draft file snapshot for useSyncExternalStore.
 * Scoped strictly to `chatId` so async mutations on chat A can never disturb chat B.
 */
export function readDraftFiles(storage: StorageLike, chatId: string): DraftFileItem[] {
  if (!chatId) return EMPTY_DRAFT_FILES;
  const raw = storage.getItem('aw-files-' + chatId) || '';
  if (!raw || raw === '[]') {
    filesCacheFor(storage).set(chatId, {raw: '', items: EMPTY_DRAFT_FILES});
    return EMPTY_DRAFT_FILES;
  }
  const cache = filesCacheFor(storage);
  const hit = cache.get(chatId);
  if (hit && hit.raw === raw) return hit.items;
  try {
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) && parsed.length > 0 ? (parsed as DraftFileItem[]) : EMPTY_DRAFT_FILES;
    cache.set(chatId, {raw: items.length ? raw : '', items});
    return items;
  } catch {
    cache.set(chatId, {raw: '', items: EMPTY_DRAFT_FILES});
    return EMPTY_DRAFT_FILES;
  }
}

/**
 * Persist and broadcast an authoritative per-chat draft file list.
 * Only updates `chatId`'s storage/cache slot and notifies panes viewing `chatId`.
 */
export function writeDraftFiles(
  storage: StorageLike,
  chatId: string,
  files: DraftFileItem[],
  options?: {removeWhenEmpty?: boolean; skipPersist?: boolean},
): void {
  if (!chatId) return;
  const snapshot = files.length > 0 ? files.slice() : EMPTY_DRAFT_FILES;
  const raw = snapshot.length > 0 ? JSON.stringify(snapshot) : '';
  if (!options?.skipPersist) {
    if (snapshot.length > 0) storage.setItem('aw-files-' + chatId, raw);
    else if (options?.removeWhenEmpty) storage.removeItem('aw-files-' + chatId);
    else storage.setItem('aw-files-' + chatId, '[]');
  }
  filesCacheFor(storage).set(chatId, {raw, items: snapshot});
  const set = filesListenersByStorage.get(storage);
  if (!set) return;
  for (const listener of set) listener(chatId, snapshot);
}

/** Subscribe to authoritative draft file-list updates across Primary & Split panes sharing storage. */
export function subscribeDraftFiles(storage: StorageLike, listener: FilesListener): () => void {
  const set = filesRegistryFor(storage);
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

/** Broadcast an authoritative draft file-list update to all panes viewing chatId. */
export function syncDraftFiles(storage: StorageLike, chatId: string, files: DraftFileItem[]): void {
  writeDraftFiles(storage, chatId, files, {skipPersist: true});
}

/** Subscribe to cross-pane composer intent settlement events (409 restore / rejection / ack). */
export function subscribeComposerIntentSync(storage: StorageLike, listener: IntentSyncListener): () => void {
  const set = intentRegistryFor(storage);
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

/** Broadcast a composer intent outcome to sibling panes sharing the same storage. */
export function syncComposerIntent(storage: StorageLike, event: ComposerIntentSyncEvent): void {
  if (!event.chatId) return;
  const set = intentSyncListenersByStorage.get(storage);
  if (!set) return;
  for (const listener of set) listener(event);
}

/**
 * Isolates rapid draft keystrokes from parent React trees and coalesces
 * synchronous localStorage writes while guaranteeing:
 *  - Cross-pane coordination (Primary <-> SplitPane) via shared per-storage registry
 *  - Cross-tab stale-flush protection (baseTextRev + strict newer-timestamp guard, unaffected by files-only edits)
 *  - Synchronous flush before send, rejection recovery, queue-return, chat switch, unload or hide.
 */
export function createDraftStore(
  storage: StorageLike,
  newId: () => string,
  initialChatId = '',
  debounceMs = DEFAULT_DEBOUNCE_MS,
  now: () => number = () => Date.now(),
): DraftStore {
  if (initialChatId) flushDraftStores(storage, initialChatId);
  let activeChatId = initialChatId;
  let currentValue = initialChatId ? storage.getItem('aw-draft-' + initialChatId) || '' : '';
  let pending: {chatId: string; value: string; baseTextRev: string; editedAt: number} | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const writeDraftIfFresh = (chatId: string, value: string, baseTextRev: string, editedAt: number) => {
    if (!chatId) return;
    const currentTextRev = extractTextRevision(draftVersion(storage, chatId));
    if (currentTextRev !== baseTextRev) {
      // Another tab or editor persisted a text revision (or cleared/restored draft) after our baseTextRev.
      // Only overwrite if that persisted text revision is explicitly timestamped AND strictly older.
      const savedTs = parseDraftVersionTs(currentTextRev);
      if (savedTs === null || editedAt <= savedTs) return;
    }
    editDraftVersion(storage, chatId, formatDraftVersion(editedAt, newId()));
    if (value) storage.setItem('aw-draft-' + chatId, value);
    else storage.removeItem('aw-draft-' + chatId);
  };

  const flush = (chatId?: string) => {
    if (!pending) return;
    if (chatId && pending.chatId !== chatId) return;
    clearTimer();
    const item = pending;
    pending = null;
    writeDraftIfFresh(item.chatId, item.value, item.baseTextRev, item.editedAt);
  };

  const edit = (chatId: string, value: string) => {
    if (pending && pending.chatId !== chatId) flush();
    activeChatId = chatId;
    const changed = currentValue !== value;
    currentValue = value;
    if (chatId) {
      const editedAt = now();
      const baseTextRev =
        pending && pending.chatId === chatId
          ? pending.baseTextRev
          : extractTextRevision(draftVersion(storage, chatId));
      pending = {chatId, value, baseTextRev, editedAt};
      clearTimer();
      timer = setTimeout(() => flush(), debounceMs);
    }
    if (changed) notify();
  };

  const setImmediate = (chatId: string, value: string) => {
    if (pending && pending.chatId !== chatId) flush();
    if (pending && pending.chatId === chatId) {
      clearTimer();
      pending = null;
    }
    activeChatId = chatId;
    const changed = currentValue !== value;
    currentValue = value;
    if (changed) notify();
  };

  const readLatest = (chatId: string) => {
    if (!chatId) return '';
    if (pending && pending.chatId === chatId) return pending.value;
    if (activeChatId === chatId) return currentValue;
    return storage.getItem('aw-draft-' + chatId) || '';
  };

  let entry: RegisteredDraftStore;
  const dispose = () => {
    flush();
    registryFor(storage).delete(entry);
  };

  const attachLifecycleFlush = () => {
    registryFor(storage).add(entry);
    const onUnload = () => flush();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flush();
    };
    const onStorage = (ev: StorageEvent) => {
      if (!pending || !ev.key) return;
      const versionKey = 'aw-draft-version-' + pending.chatId;
      if (ev.key !== versionKey || !ev.newValue) return;
      const nextTextRev = extractTextRevision(ev.newValue);
      if (nextTextRev === pending.baseTextRev) return;
      const savedTs = parseDraftVersionTs(nextTextRev);
      if (savedTs === null || pending.editedAt <= savedTs) {
        clearTimer();
        pending = null;
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onUnload);
      window.addEventListener('beforeunload', onUnload);
      window.addEventListener('storage', onStorage);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      dispose();
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onUnload);
        window.removeEventListener('beforeunload', onUnload);
        window.removeEventListener('storage', onStorage);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  };

  const store: DraftStore = {
    getDraft: () => currentValue,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    edit,
    setImmediate,
    readLatest,
    flush,
    dispose,
    attachLifecycleFlush,
  };

  entry = {
    store,
    activeChat: () => activeChatId,
    pendingChat: () => pending?.chatId ?? null,
    applyExternal: (chatId, value) => {
      if (pending && pending.chatId === chatId) {
        clearTimer();
        pending = null;
      }
      if (activeChatId === chatId) {
        const changed = currentValue !== value;
        currentValue = value;
        if (changed) notify();
      }
    },
  };
  registryFor(storage).add(entry);

  return store;
}
