import {useCallback, useEffect, useRef, useState} from 'react';
import {browserStorage} from './local-store';
import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';

const storageKey = 'aw-project-disclosure';
export const FOLDER_DISCLOSURE_PREFIX = 'aw-project-folder-open:';
let catalogOrderSeq = 0;
export function nextCatalogOrderSeq(): number {
  catalogOrderSeq += 1;
  return catalogOrderSeq;
}
type Disclosure = Record<string, boolean>;
const ownValue = (values: Disclosure, id: string, fallback: boolean) =>
  Object.hasOwn(values, id) ? values[id] : fallback;

function restored(): Disclosure {
  try {
    const value: unknown = JSON.parse(browserStorage.getItem(storageKey) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, open]) => typeof open === 'boolean')) : {};
  } catch { return {}; }
}

// Navigation reveals a project once, without closing its predecessors or
// overriding an explicit close. Search/filter reveals are temporary and can
// themselves be closed; leaving that view restores the browsing choices.
export function useProjectDisclosure(currentProject: string | undefined, query: string, filter: string) {
  const [saved, setSaved] = useState(restored);
  const scope = JSON.stringify([query, filter]), revealing = !!query || filter !== 'all';
  const [temporary, setTemporary] = useState<{scope: string; values: Disclosure}>({scope, values: {}});
  useEffect(() => { browserStorage.setItem(storageKey, JSON.stringify(saved)); }, [saved]);
  useEffect(() => {
    if (currentProject) setSaved(old => Object.hasOwn(old, currentProject) ? old : {...old, [currentProject]: true});
  }, [currentProject]);
  useEffect(() => { setTemporary(old => old.scope === scope ? old : {scope, values: {}}); }, [scope]);
  return {
    isOpen: (id: string) => revealing
      ? ownValue(temporary.scope === scope ? temporary.values : {}, id, true)
      : ownValue(saved, id, id === currentProject),
    toggle: (id: string, open: boolean) => {
      if (revealing) setTemporary(old => ({scope, values: {...(old.scope === scope ? old.values : {}), [id]: open}}));
      else setSaved(old => ({...old, [id]: open}));
    },
  };
}

export function folderDisclosureStorageKey(folderId: string): string {
  return FOLDER_DISCLOSURE_PREFIX + folderId.trim().toLowerCase();
}

function readStoredFolderOpen(folderId: string): boolean | undefined {
  const raw = browserStorage.getItem(folderDisclosureStorageKey(folderId));
  if (raw === '1') return true;
  if (raw === '0') return false;
  return undefined;
}

/**
 * Per-UUID folder disclosure stored under independent keys
 * `aw-project-folder-open:<folderId>` so concurrent tabs never overwrite
 * sibling folders and renames never reset disclosure.
 */
export function useFolderDisclosure(
  currentProject: string | undefined,
  currentFolderId: string | null | undefined,
  query: string,
  filter: string,
  hydrating = false,
) {
  const [overrides, setOverrides] = useState<Disclosure>({});
  const scope = JSON.stringify([query, filter]);
  const revealing = !!query || filter !== 'all';
  const [temporary, setTemporary] = useState<{scope: string; values: Disclosure}>({scope, values: {}});
  const initializedRef = useRef(false);
  const prevProjectRef = useRef<string>('');

  useEffect(() => {
    setTemporary(old => (old.scope === scope ? old : {scope, values: {}}));
  }, [scope]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === null) {
        setOverrides({});
        return;
      }
      if (!event.key.startsWith(FOLDER_DISCLOSURE_PREFIX)) return;
      const id = event.key.slice(FOLDER_DISCLOSURE_PREFIX.length).trim().toLowerCase();
      if (!id) return;
      setOverrides(old => {
        if (event.newValue === '1') return {...old, [id]: true};
        if (event.newValue === '0') return {...old, [id]: false};
        if (!Object.hasOwn(old, id)) return old;
        const next = {...old};
        delete next[id];
        return next;
      });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    if (hydrating) return;
    const normalizedProject = (currentProject || '').trim().toLowerCase();
    if (!initializedRef.current) {
      initializedRef.current = true;
      prevProjectRef.current = normalizedProject;
      return;
    }
    if (normalizedProject === prevProjectRef.current) return;
    prevProjectRef.current = normalizedProject;
    if (!normalizedProject || !currentFolderId) return;
    const canonicalFolder = currentFolderId.trim().toLowerCase();
    if (!canonicalFolder) return;
    browserStorage.setItem(folderDisclosureStorageKey(canonicalFolder), '1');
    setOverrides(old => (old[canonicalFolder] === true ? old : {...old, [canonicalFolder]: true}));
  }, [currentProject, currentFolderId, hydrating]);

  return {
    isOpen: (folderId: string) => {
      const canonical = folderId.trim().toLowerCase();
      if (revealing) {
        return ownValue(temporary.scope === scope ? temporary.values : {}, canonical, true);
      }
      if (Object.hasOwn(overrides, canonical)) return overrides[canonical];
      const stored = readStoredFolderOpen(canonical);
      return stored === undefined ? true : stored;
    },
    toggle: (folderId: string, open: boolean) => {
      const canonical = folderId.trim().toLowerCase();
      if (revealing) {
        setTemporary(old => ({
          scope,
          values: {...(old.scope === scope ? old.values : {}), [canonical]: open},
        }));
      } else {
        browserStorage.setItem(folderDisclosureStorageKey(canonical), open ? '1' : '0');
        setOverrides(old => ({...old, [canonical]: open}));
      }
    },
  };
}

export interface ProjectFolderItem {
  id: string;
  name: string;
  sortOrder: number;
  revision: number;
  membershipRevision: number;
  updatedAt: number;
  projectIds: string[];
  totalMemberCount: number;
  hiddenMemberCount: number;
}

export type FolderRenameReconcileStatus =
  | 'idle'
  | 'submitting'
  | 'pending_verify'
  | 'conflict'
  | 'deleted'
  | 'achieved';

export interface FolderRenameEditorState {
  sessionId?: number;
  reconcileOpId?: number;
  folderId: string;
  baseRevision: number;
  baseName: string;
  draftName: string;
  submittedDraft: string | null;
  reconcileStatus: FolderRenameReconcileStatus;
  notice: string;
  liveRevision: number | null;
  liveName: string | null;
}

export function isUnknownFolderWriteError(err: any): boolean {
  if (!err) return false;
  return (
    err.outcome === 'unknown' ||
    Boolean(err.requestFailure) ||
    err.status === 502 ||
    err.status === 504
  );
}

/**
 * Pure R4-P2-2 reconciliation transition for an open folder rename editor.
 * Evaluates `live.name === submittedDraft` FIRST (before revision comparison)
 * so successful `changed: false` responses with lost ACKs never claim failure.
 */
export function reconcileFolderRenameSnapshot(
  state: FolderRenameEditorState,
  folders: ReadonlyArray<ProjectFolderItem>,
  t: I18nContextValue['t'] = getActiveI18n().t,
): FolderRenameEditorState {
  const canonicalId = state.folderId.trim().toLowerCase();
  const live = folders.find(f => f.id.trim().toLowerCase() === canonicalId);

  if (!live) {
    return {
      ...state,
      reconcileStatus: 'deleted',
      submittedDraft: null,
      liveRevision: null,
      liveName: null,
      notice: t('folders.deleted'),
    };
  }

  if (state.submittedDraft !== null) {
    const submitted = state.submittedDraft;
    if (live.name === submitted) {
      if (state.draftName.trim() === live.name) {
        return {
          ...state,
          baseRevision: live.revision,
          baseName: live.name,
          liveRevision: live.revision,
          liveName: live.name,
          submittedDraft: null,
          reconcileStatus: 'achieved',
          notice: t('folders.desiredAlreadySet', {name: live.name}),
        };
      }
      if (live.revision === state.baseRevision) {
        return {
          ...state,
          baseName: live.name,
          liveRevision: live.revision,
          liveName: live.name,
          submittedDraft: null,
          reconcileStatus: 'achieved',
          notice: t('folders.desiredAlreadySetDraftKept', {name: live.name}),
        };
      }
      return {
        ...state,
        liveRevision: live.revision,
        liveName: live.name,
        submittedDraft: null,
        reconcileStatus: 'conflict',
        notice: t('folders.desiredAlreadySetRebase', {name: live.name}),
      };
    }

    if (live.revision === state.baseRevision) {
      return {
        ...state,
        liveRevision: live.revision,
        liveName: live.name,
        submittedDraft: null,
        reconcileStatus: 'idle',
        notice: t('folders.liveUnchangedRetry', {name: live.name}),
      };
    }

    return {
      ...state,
      liveRevision: live.revision,
      liveName: live.name,
      submittedDraft: null,
      reconcileStatus: 'conflict',
      notice: t('folders.liveInCatalog', {name: live.name}),
    };
  }

  return {
    ...state,
    liveRevision: live.revision,
    liveName: live.name,
    submittedDraft: null,
    reconcileStatus: 'conflict',
    notice: t('folders.liveInCatalog', {name: live.name}),
  };
}

export function useFolderRenameEditor(options: {
  folders: ReadonlyArray<ProjectFolderItem>;
  catalogVersion?: number;
  api?: (url: string, init?: RequestInit) => Promise<any>;
  post?: (url: string, value?: unknown) => Promise<any>;
  onCatalogRefresh?: () => void;
  onSuccess?: (result: {folder: {id: string; name: string; revision: number; updatedAt: number}; changed: boolean}) => void;
}) {
  const {folders, catalogVersion, api, post, onCatalogRefresh, onSuccess} = options;
  const [state, setState] = useState<FolderRenameEditorState | null>(null);
  const stateRef = useRef<FolderRenameEditorState | null>(null);
  stateRef.current = state;
  const sessionSeqRef = useRef(0);
  const opSeqRef = useRef(0);

  const verifyEnteredCatalogVersionRef = useRef<number | undefined>(undefined);
  const verifyEnteredFoldersRef = useRef<ReadonlyArray<ProjectFolderItem> | null>(null);
  const catalogVersionRef = useRef(catalogVersion);
  catalogVersionRef.current = catalogVersion;
  const foldersRef = useRef(folders);
  foldersRef.current = folders;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const open = useCallback((folder: ProjectFolderItem) => {
    sessionSeqRef.current += 1;
    opSeqRef.current += 1;
    const sessionId = sessionSeqRef.current;
    const reconcileOpId = opSeqRef.current;
    setState({
      sessionId,
      reconcileOpId,
      folderId: folder.id.trim().toLowerCase(),
      baseRevision: folder.revision,
      baseName: folder.name,
      draftName: folder.name,
      submittedDraft: null,
      reconcileStatus: 'idle',
      notice: '',
      liveRevision: folder.revision,
      liveName: folder.name,
    });
  }, []);

  const close = useCallback(() => {
    sessionSeqRef.current += 1;
    opSeqRef.current += 1;
    setState(null);
  }, []);

  const setDraftName = useCallback((draftName: string) => {
    setState(cur => {
      if (!cur) return cur;
      return {...cur, draftName};
    });
  }, []);

  const rebaseToLive = useCallback(() => {
    opSeqRef.current += 1;
    const nextOpId = opSeqRef.current;
    setState(cur => {
      if (!cur || cur.liveRevision === null || cur.liveName === null) return cur;
      return {
        ...cur,
        reconcileOpId: nextOpId,
        baseRevision: cur.liveRevision,
        baseName: cur.liveName,
        reconcileStatus: 'idle',
        submittedDraft: null,
        notice: '',
      };
    });
  }, []);

  const verifyNow = useCallback(async () => {
    const current = stateRef.current;
    if (!current || !api || current.reconcileStatus !== 'pending_verify') return;
    const requestSessionId = current.sessionId;
    opSeqRef.current += 1;
    const requestOpId = opSeqRef.current;
    setState(cur =>
      cur && cur.sessionId === requestSessionId && cur.reconcileStatus === 'pending_verify'
        ? {...cur, reconcileOpId: requestOpId}
        : cur,
    );
    try {
      const data = await api('/project-folders');
      if (!mountedRef.current || opSeqRef.current !== requestOpId) return;
      const list = Array.isArray(data?.folders) ? (data.folders as ProjectFolderItem[]) : [];
      let applied = false;
      setState(cur => {
        if (
          !cur ||
          cur.sessionId !== requestSessionId ||
          cur.reconcileOpId !== requestOpId ||
          cur.reconcileStatus !== 'pending_verify'
        ) {
          return cur;
        }
        applied = true;
        return reconcileFolderRenameSnapshot(cur, list);
      });
      if (applied) onCatalogRefresh?.();
    } catch {
      if (!mountedRef.current || opSeqRef.current !== requestOpId) return;
      setState(cur => {
        if (
          !cur ||
          cur.sessionId !== requestSessionId ||
          cur.reconcileOpId !== requestOpId ||
          cur.reconcileStatus !== 'pending_verify'
        ) {
          return cur;
        }
        return {
          ...cur,
          reconcileStatus: 'pending_verify',
          notice: getActiveI18n().t('folders.offlinePendingVerify'),
        };
      });
    }
  }, [api, onCatalogRefresh]);

  // Complete pending_verify automatically on the first fresh catalog update after reconnect,
  // and immediately surface confirmed deletion ('Folder deleted') even after an earlier name conflict.
  useEffect(() => {
    const cur = stateRef.current;
    if (!cur) return;
    if (cur.reconcileStatus === 'pending_verify') {
      const versionAdvanced =
        catalogVersion !== undefined
          ? verifyEnteredCatalogVersionRef.current !== undefined &&
            catalogVersion > verifyEnteredCatalogVersionRef.current
          : verifyEnteredFoldersRef.current !== null && folders !== verifyEnteredFoldersRef.current;
      if (!versionAdvanced) return;
      const expectedSessionId = cur.sessionId;
      const expectedOpId = cur.reconcileOpId;
      setState(latest => {
        if (
          !latest ||
          latest.sessionId !== expectedSessionId ||
          latest.reconcileOpId !== expectedOpId ||
          latest.reconcileStatus !== 'pending_verify'
        ) {
          return latest;
        }
        return reconcileFolderRenameSnapshot(latest, folders);
      });
      return;
    }
    if (cur.reconcileStatus !== 'submitting' && cur.reconcileStatus !== 'deleted') {
      const stillPresent = folders.some(f => f.id.trim().toLowerCase() === cur.folderId);
      if (!stillPresent) {
        const expectedSessionId = cur.sessionId;
        setState(latest => {
          if (
            !latest ||
            latest.sessionId !== expectedSessionId ||
            latest.reconcileStatus === 'submitting' ||
            latest.reconcileStatus === 'pending_verify' ||
            latest.reconcileStatus === 'deleted'
          ) {
            return latest;
          }
          return {
            ...latest,
            reconcileStatus: 'deleted',
            submittedDraft: null,
            liveRevision: null,
            liveName: null,
            notice: getActiveI18n().t('folders.deleted'),
          };
        });
      }
    }
  }, [folders, catalogVersion]);

  const submit = useCallback(async () => {
    const current = stateRef.current;
    if (!current || !post) return;
    if (
      current.reconcileStatus === 'submitting' ||
      current.reconcileStatus === 'pending_verify' ||
      current.reconcileStatus === 'deleted'
    ) {
      return;
    }
    const trimmed = current.draftName.trim();
    const requestSessionId = current.sessionId;
    if (!trimmed) {
      setState(cur => (cur && cur.sessionId === requestSessionId ? {...cur, notice: getActiveI18n().t('folders.enterFolderName')} : cur));
      return;
    }
    opSeqRef.current += 1;
    const requestOpId = opSeqRef.current;
    const targetId = current.folderId;
    const expectedRevision = current.baseRevision;
    setState(cur =>
      cur && cur.sessionId === requestSessionId
        ? {...cur, reconcileOpId: requestOpId, reconcileStatus: 'submitting', submittedDraft: trimmed, notice: ''}
        : cur,
    );
    try {
      const result = await post(`/project-folders/${encodeURIComponent(targetId)}/rename`, {
        name: trimmed,
        expectedRevision,
      });
      if (!mountedRef.current) return;
      const stillCurrent =
        stateRef.current?.sessionId === requestSessionId && opSeqRef.current === requestOpId;
      setState(cur =>
        cur && cur.sessionId === requestSessionId && cur.reconcileOpId === requestOpId ? null : cur,
      );
      onCatalogRefresh?.();
      if (stillCurrent) onSuccess?.(result);
    } catch (err: any) {
      if (!mountedRef.current || opSeqRef.current !== requestOpId) return;
      const code = typeof err?.code === 'string' ? err.code : '';
      const status = typeof err?.status === 'number' ? err.status : 0;

      if (code === 'FOLDER_NAME_CONFLICT' || code === 'INVALID_FOLDER_NAME') {
        setState(cur =>
          cur && cur.sessionId === requestSessionId && cur.reconcileOpId === requestOpId
            ? {
                ...cur,
                reconcileStatus: 'idle',
                submittedDraft: null,
                notice: err?.message || getActiveI18n().t('folders.nameExists'),
              }
            : cur,
        );
        return;
      }

      if (
        code === 'FOLDER_REVISION_CONFLICT' ||
        code === 'FOLDER_NOT_FOUND' ||
        status === 404 ||
        status === 409
      ) {
        if (stateRef.current?.sessionId !== requestSessionId || opSeqRef.current !== requestOpId) return;
        const verifyFloorSeq = nextCatalogOrderSeq();
        verifyEnteredCatalogVersionRef.current =
          catalogVersionRef.current !== undefined
            ? Math.max(catalogVersionRef.current, verifyFloorSeq)
            : undefined;
        verifyEnteredFoldersRef.current = foldersRef.current;
        setState(cur =>
          cur && cur.sessionId === requestSessionId && cur.reconcileOpId === requestOpId
            ? {
                ...cur,
                reconcileStatus: 'pending_verify',
                submittedDraft: null,
                notice: getActiveI18n().t('folders.verifyingState'),
              }
            : cur,
        );
        onCatalogRefresh?.();
        if (api) {
          try {
            const data = await api('/project-folders');
            if (!mountedRef.current || opSeqRef.current !== requestOpId) return;
            const list = Array.isArray(data?.folders) ? (data.folders as ProjectFolderItem[]) : [];
            setState(cur => {
              if (
                !cur ||
                cur.sessionId !== requestSessionId ||
                cur.reconcileOpId !== requestOpId ||
                cur.reconcileStatus !== 'pending_verify'
              ) {
                return cur;
              }
              return reconcileFolderRenameSnapshot(cur, list);
            });
          } catch {
            if (!mountedRef.current || opSeqRef.current !== requestOpId) return;
            setState(cur =>
              cur &&
              cur.sessionId === requestSessionId &&
              cur.reconcileOpId === requestOpId &&
              cur.reconcileStatus === 'pending_verify'
                ? {
                    ...cur,
                    reconcileStatus: 'pending_verify',
                    notice: getActiveI18n().t('folders.offlinePendingVerify'),
                  }
                : cur,
            );
          }
        }
        return;
      }

      if (isUnknownFolderWriteError(err)) {
        if (stateRef.current?.sessionId !== requestSessionId || opSeqRef.current !== requestOpId) return;
        const verifyFloorSeq = nextCatalogOrderSeq();
        verifyEnteredCatalogVersionRef.current =
          catalogVersionRef.current !== undefined
            ? Math.max(catalogVersionRef.current, verifyFloorSeq)
            : undefined;
        verifyEnteredFoldersRef.current = foldersRef.current;
        setState(cur =>
          cur && cur.sessionId === requestSessionId && cur.reconcileOpId === requestOpId
            ? {
                ...cur,
                reconcileStatus: 'pending_verify',
                submittedDraft: trimmed,
                notice: getActiveI18n().t('folders.renameUnconfirmed'),
              }
            : cur,
        );
        if (api) {
          try {
            const data = await api('/project-folders');
            if (!mountedRef.current || opSeqRef.current !== requestOpId) return;
            const list = Array.isArray(data?.folders) ? (data.folders as ProjectFolderItem[]) : [];
            let applied = false;
            setState(cur => {
              if (
                !cur ||
                cur.sessionId !== requestSessionId ||
                cur.reconcileOpId !== requestOpId ||
                cur.reconcileStatus !== 'pending_verify'
              ) {
                return cur;
              }
              applied = true;
              return reconcileFolderRenameSnapshot(cur, list);
            });
            if (applied) onCatalogRefresh?.();
          } catch {
            if (!mountedRef.current || opSeqRef.current !== requestOpId) return;
            setState(cur =>
              cur &&
              cur.sessionId === requestSessionId &&
              cur.reconcileOpId === requestOpId &&
              cur.reconcileStatus === 'pending_verify'
                ? {
                    ...cur,
                    reconcileStatus: 'pending_verify',
                    notice: getActiveI18n().t('folders.offlinePendingVerify'),
                  }
                : cur,
            );
          }
        }
        return;
      }

      setState(cur =>
        cur && cur.sessionId === requestSessionId && cur.reconcileOpId === requestOpId
          ? {
              ...cur,
              reconcileStatus: 'idle',
              submittedDraft: null,
              notice: err?.message || getActiveI18n().t('folders.renameFailed'),
            }
          : cur,
      );
    }
  }, [api, catalogVersion, folders, onCatalogRefresh, onSuccess, post]);

  return {
    state,
    open,
    close,
    setDraftName,
    rebaseToLive,
    verifyNow,
    submit,
  };
}
