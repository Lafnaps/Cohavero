import React, {useEffect, useMemo, useRef, useState} from 'react';
import {isImeComposing, useI18n} from './i18n/index.ts';
import {createPortal} from 'react-dom';
import './project-folders.css';
import {
  useFolderRenameEditor,
  type ProjectFolderItem,
} from './project-disclosure';
import {
  buildFolderMemberPickerView,
  type FolderAssignableProjectInput,
  type FolderMemberFilterMode,
} from './project-folders-filter';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const MAX_ASSIGN_BATCH = 200;

interface DeleteConfirmState {
  folderId: string;
  folderName: string;
  expectedRevision: number;
  expectedMembershipRevision: number;
  totalMemberCount: number;
  hiddenMemberCount: number;
}

export function ProjectFoldersModal({
  folders,
  projects,
  catalogVersion,
  api,
  post,
  onFoldersChanged,
  onClose,
  opener,
}: {
  folders: ProjectFolderItem[];
  projects: Array<{id: string; name?: string; status?: string; folderId?: string | null}>;
  catalogVersion?: number;
  api: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, value?: unknown) => Promise<any>;
  onFoldersChanged: () => void;
  onClose: () => void;
  opener?: HTMLElement | null;
}) {
  const {t, fmt} = useI18n();
  const projectFallback = t('projects.projectFallback');
  const dialogRef = useRef<HTMLElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [actionBusy, setActionBusy] = useState<string>('');
  const [bannerError, setBannerError] = useState('');
  const [membersFolderId, setMembersFolderId] = useState<string | null>(null);
  const [memberSearch, setMemberSearch] = useState('');
  const [memberFilter, setMemberFilter] = useState<FolderMemberFilterMode>('all');
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const renameTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const deleteTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const memberSearchInputRef = useRef<HTMLInputElement>(null);
  const memberSearchRef = useRef(memberSearch);
  memberSearchRef.current = memberSearch;

  const orderedFolders = useMemo(
    () => [...folders].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)),
    [folders],
  );
  const folderNameById = useMemo(
    () => new Map(orderedFolders.map(f => [f.id.toLowerCase(), f.name])),
    [orderedFolders],
  );
  const openMemberPicker = useMemo(() => {
    if (!membersFolderId) return null;
    return buildFolderMemberPickerView({
      projects,
      folderId: membersFolderId,
      folderNameById,
      search: memberSearch,
      mode: memberFilter,
      fallbackLabel: projectFallback,
      intlLocale: fmt.intlLocale,
    });
  }, [projects, membersFolderId, folderNameById, memberSearch, memberFilter, projectFallback, fmt.intlLocale]);

  function openMembersFor(canonicalId: string | null) {
    setMembersFolderId(canonicalId);
    setMemberSearch('');
    setMemberFilter('all');
    if (canonicalId) {
      requestAnimationFrame(() => {
        memberSearchInputRef.current?.focus({preventScroll: true});
      });
    }
  }

  const renameEditor = useFolderRenameEditor({
    folders: orderedFolders,
    catalogVersion,
    api,
    post,
    onCatalogRefresh: onFoldersChanged,
  });
  const renameStateRef = useRef(renameEditor.state);
  renameStateRef.current = renameEditor.state;
  const deleteConfirmRef = useRef(deleteConfirm);
  deleteConfirmRef.current = deleteConfirm;

  useEffect(() => {
    const prev = opener || (document.activeElement as HTMLElement | null);
    (createInputRef.current || dialogRef.current)?.focus({preventScroll: true});

    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        const activeRename = renameStateRef.current;
        if (activeRename) {
          const targetId = activeRename.folderId;
          renameEditor.close();
          requestAnimationFrame(() => {
            renameTriggerRefs.current[targetId]?.focus({preventScroll: true});
          });
          return;
        }
        const activeDelete = deleteConfirmRef.current;
        if (activeDelete) {
          const targetId = activeDelete.folderId;
          setDeleteConfirm(null);
          requestAnimationFrame(() => {
            deleteTriggerRefs.current[targetId]?.focus({preventScroll: true});
          });
          return;
        }
        if (
          document.activeElement === memberSearchInputRef.current &&
          memberSearchRef.current.length > 0
        ) {
          setMemberSearch('');
          return;
        }
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
          el => el.offsetParent !== null || el.getClientRects().length > 0,
        );
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !dialogRef.current.contains(active)) {
            event.preventDefault();
            last.focus({preventScroll: true});
          }
        } else if (!active || active === last || !dialogRef.current.contains(active)) {
          event.preventDefault();
          first.focus({preventScroll: true});
        }
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      requestAnimationFrame(() => {
        if (prev?.isConnected && prev.getClientRects().length) {
          prev.focus({preventScroll: true});
        }
      });
    };
  }, [opener, renameEditor.close]);

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setBannerError('');
    try {
      const created = await post('/project-folders', {name: trimmed});
      setNewName('');
      if (typeof created?.folder?.id === 'string' && created.folder.id.trim()) {
        openMembersFor(created.folder.id.trim().toLowerCase());
      }
      onFoldersChanged();
    } catch (err: any) {
      setBannerError(err?.message || t('folders.createFailed'));
    } finally {
      setCreating(false);
    }
  }

  async function handleReorder(index: number, delta: -1 | 1) {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= orderedFolders.length || actionBusy) return;
    const expectedOrder = orderedFolders.map(f => f.id);
    const nextOrder = [...expectedOrder];
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIndex, 0, moved);
    setActionBusy('reorder:' + moved);
    setBannerError('');
    try {
      await post('/project-folders/reorder', {folderIds: nextOrder, expectedOrder});
      onFoldersChanged();
    } catch (err: any) {
      setBannerError(err?.message || t('folders.reorderFailed'));
      if (err?.status === 409) onFoldersChanged();
    } finally {
      setActionBusy('');
    }
  }

  async function handleToggleMembership(
    folder: ProjectFolderItem,
    project: {id: string; folderId?: string | null},
    checked: boolean,
  ) {
    if (actionBusy) return;
    const currentFolderId = project.folderId ? project.folderId.toLowerCase() : null;
    const targetFolderId = checked ? folder.id.toLowerCase() : null;
    setActionBusy('assign:' + project.id);
    setBannerError('');
    try {
      await post('/project-folders/assign', {
        folderId: targetFolderId,
        items: [{projectId: project.id, expectedCurrentFolderId: currentFolderId}],
      });
      onFoldersChanged();
    } catch (err: any) {
      setBannerError(err?.message || t('folders.assignFailed'));
      if (err?.status === 409) onFoldersChanged();
    } finally {
      setActionBusy('');
    }
  }

  async function handleBulkAssign(
    folder: ProjectFolderItem,
    targetProjects: ReadonlyArray<FolderAssignableProjectInput>,
  ) {
    if (actionBusy || targetProjects.length === 0) return;
    const targetFolderId = folder.id.toLowerCase();
    setActionBusy('bulk:' + targetFolderId);
    setBannerError('');
    try {
      for (let i = 0; i < targetProjects.length; i += MAX_ASSIGN_BATCH) {
        const chunk = targetProjects.slice(i, i + MAX_ASSIGN_BATCH);
        await post('/project-folders/assign', {
          folderId: targetFolderId,
          items: chunk.map(project => ({
            projectId: project.id,
            expectedCurrentFolderId: project.folderId ? project.folderId.toLowerCase() : null,
          })),
        });
      }
      onFoldersChanged();
    } catch (err: any) {
      setBannerError(err?.message || t('folders.assignFailed'));
      if (err?.status === 409) onFoldersChanged();
    } finally {
      setActionBusy('');
    }
  }

  async function handleConfirmDelete() {
    if (!deleteConfirm || actionBusy) return;
    const target = deleteConfirm;
    const idx = orderedFolders.findIndex(f => f.id.toLowerCase() === target.folderId.toLowerCase());
    const neighborId =
      orderedFolders[idx + 1]?.id || orderedFolders[idx - 1]?.id || null;

    setActionBusy('delete:' + target.folderId);
    setBannerError('');
    try {
      await post(`/project-folders/${encodeURIComponent(target.folderId)}/delete`, {
        expectedRevision: target.expectedRevision,
        expectedMembershipRevision: target.expectedMembershipRevision,
      });
      setDeleteConfirm(null);
      if (membersFolderId === target.folderId.toLowerCase()) openMembersFor(null);
      if (renameEditor.state?.folderId === target.folderId.toLowerCase()) renameEditor.close();
      onFoldersChanged();
      requestAnimationFrame(() => {
        const nextBtn = neighborId ? renameTriggerRefs.current[neighborId.toLowerCase()] : null;
        if (nextBtn?.isConnected) nextBtn.focus({preventScroll: true});
        else createInputRef.current?.focus({preventScroll: true});
      });
    } catch (err: any) {
      if (err?.status === 409 || err?.status === 404) {
        setDeleteConfirm(null);
        setBannerError(
          err?.message || t('folders.deleteConflict'),
        );
        onFoldersChanged();
        try {
          await api('/project-folders');
        } catch {}
      } else {
        setBannerError(err?.message || t('folders.deleteFailed'));
      }
    } finally {
      setActionBusy('');
    }
  }

  const content = (
    <div
      className="modal-backdrop project-folders-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="modal project-folders-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('folders.modalTitle')}
        tabIndex={-1}
      >
        <div className="project-folders-header">
          <div>
            <h2>{t('folders.modalTitle')}</h2>
            <small>
              {t('folders.modalSubtitle')}
            </small>
          </div>
          <button
            type="button"
            className="project-folders-close"
            aria-label={t('folders.closeAria')}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="project-folders-body">
          <form className="project-folders-create-form" onSubmit={handleCreate}>
            <input
              ref={createInputRef}
              type="text"
              value={newName}
              maxLength={80}
              placeholder={t('folders.newFolderPlaceholder')}
              aria-label={t('folders.newFolderPlaceholder')}
              disabled={creating}
              onChange={e => setNewName(e.target.value)}
            />
            <button type="submit" className="primary" disabled={creating || !newName.trim()}>
              {creating ? t('projects.creating') : t('folders.createBtn')}
            </button>
          </form>

          {bannerError && (
            <div role="alert" className="folder-editor-notice notice-danger">
              <span>{bannerError}</span>
              <button type="button" className="folder-inline-btn" onClick={() => setBannerError('')}>
                {t('folders.hideNotice')}
              </button>
            </div>
          )}

          {renameEditor.state &&
            !orderedFolders.some(f => f.id.toLowerCase() === renameEditor.state!.folderId) && (
              <div className="folder-inline-editor folder-deleted-editor" data-deleted-folder-editor="true">
                <div
                  role="alert"
                  className={
                    'folder-editor-notice ' +
                    (renameEditor.state.reconcileStatus === 'pending_verify' ||
                    renameEditor.state.reconcileStatus === 'submitting'
                      ? 'notice-warning'
                      : 'notice-danger')
                  }
                >
                  <span>
                    {renameEditor.state.reconcileStatus === 'pending_verify'
                      ? renameEditor.state.notice || t('folders.verifyingState')
                      : renameEditor.state.reconcileStatus === 'submitting'
                        ? t('folders.renamingFolder', {name: renameEditor.state.baseName})
                        : t('folders.deleted')}
                  </span>
                  {renameEditor.state.reconcileStatus === 'pending_verify' && (
                    <button
                      type="button"
                      className="folder-inline-btn"
                      onClick={() => void renameEditor.verifyNow()}
                    >
                      {t('folders.verifyNow')}
                    </button>
                  )}
                </div>
                <div className="folder-inline-editor-row">
                  <input
                    type="text"
                    className="folder-inline-input"
                    aria-label={t('folders.savedDraftAria', {name: renameEditor.state.baseName})}
                    value={renameEditor.state.draftName}
                    readOnly
                    onFocus={e => e.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="folder-inline-btn"
                    onClick={() => {
                      renameEditor.close();
                      requestAnimationFrame(() => {
                        createInputRef.current?.focus({preventScroll: true});
                      });
                    }}
                  >
                    {t('common.close')}
                  </button>
                </div>
              </div>
            )}

          {orderedFolders.length === 0 ? (
            <p className="muted">
              {t('folders.emptyList')}
            </p>
          ) : (
            <div className="project-folders-list">
              {orderedFolders.map((folder, index) => {
                const canonicalId = folder.id.toLowerCase();
                const isRenaming = renameEditor.state?.folderId === canonicalId;
                const isDeleting = deleteConfirm?.folderId.toLowerCase() === canonicalId;
                const isMembersOpen = membersFolderId === canonicalId;
                const rs = isRenaming ? renameEditor.state! : null;

                return (
                  <article
                    key={folder.id}
                    className={'project-folder-card' + (isMembersOpen ? ' is-members-open' : '')}
                    data-folder-id={folder.id}
                  >
                    <div className="project-folder-card-head">
                      <div className="project-folder-card-title">
                        <span className="project-folder-card-icon" aria-hidden="true">
                          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 6h6l2 2h10v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19Z" />
                          </svg>
                        </span>
                        <strong><bdi>{folder.name}</bdi></strong>
                        <span
                          className={
                            'project-folder-card-meta' +
                            (folder.totalMemberCount > 0 ? ' has-members' : '')
                          }
                        >
                          {t('folders.projectsCount', {count: fmt.number(folder.totalMemberCount)})}
                          {folder.hiddenMemberCount > 0 ? t('folders.hiddenCountSuffix', {count: fmt.number(folder.hiddenMemberCount)}) : ''}
                        </span>
                      </div>
                      <div className="project-folder-card-controls">
                        <button
                          type="button"
                          disabled={index === 0 || !!actionBusy}
                          aria-label={t('folders.moveUpAria', {name: folder.name})}
                          title={t('folders.moveUpTitle')}
                          onClick={() => void handleReorder(index, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          disabled={index === orderedFolders.length - 1 || !!actionBusy}
                          aria-label={t('folders.moveDownAria', {name: folder.name})}
                          title={t('folders.moveDownTitle')}
                          onClick={() => void handleReorder(index, 1)}
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          ref={el => {
                            renameTriggerRefs.current[canonicalId] = el;
                          }}
                          aria-label={t('folders.renameAria', {name: folder.name})}
                          onClick={() => {
                            setDeleteConfirm(null);
                            if (isRenaming) renameEditor.close();
                            else renameEditor.open(folder);
                          }}
                        >
                          {t('settings.renameBtn')}
                        </button>
                        <button
                          type="button"
                          className={'project-folder-members-toggle' + (isMembersOpen ? ' is-active' : '')}
                          aria-expanded={isMembersOpen}
                          aria-label={t('folders.membersAria', {name: folder.name})}
                          onClick={() => openMembersFor(isMembersOpen ? null : canonicalId)}
                        >
                          <span>{t('folders.membersBtn')}</span>
                          <svg
                            className="project-folder-members-chevron"
                            viewBox="0 0 16 16"
                            width="12"
                            height="12"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.9"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="m4 6 4 4 4-4" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="danger"
                          ref={el => {
                            deleteTriggerRefs.current[canonicalId] = el;
                          }}
                          aria-label={t('folders.deleteAria', {name: folder.name})}
                          onClick={() => {
                            if (isRenaming) renameEditor.close();
                            setDeleteConfirm({
                              folderId: canonicalId,
                              folderName: folder.name,
                              expectedRevision: folder.revision,
                              expectedMembershipRevision: folder.membershipRevision,
                              totalMemberCount: folder.totalMemberCount,
                              hiddenMemberCount: folder.hiddenMemberCount,
                            });
                          }}
                        >
                          {t('common.delete')}
                        </button>
                      </div>
                    </div>

                    {rs && (
                      <div className="folder-inline-editor">
                        <div className="folder-inline-editor-row">
                          <input
                            type="text"
                            className="folder-inline-input"
                            aria-label={t('folders.newNameAria', {name: rs.baseName})}
                            value={rs.draftName}
                            maxLength={80}
                            autoFocus
                            disabled={rs.reconcileStatus === 'submitting'}
                            readOnly={rs.reconcileStatus === 'deleted'}
                            onChange={e => renameEditor.setDraftName(e.target.value)}
                            onKeyDown={e => {
                              if (isImeComposing(e)) return;
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                e.stopPropagation();
                                void renameEditor.submit();
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                renameEditor.close();
                                requestAnimationFrame(() => {
                                  renameTriggerRefs.current[canonicalId]?.focus({preventScroll: true});
                                });
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="primary folder-inline-btn"
                            disabled={
                              rs.reconcileStatus === 'submitting' ||
                              rs.reconcileStatus === 'pending_verify' ||
                              rs.reconcileStatus === 'conflict' ||
                              rs.reconcileStatus === 'deleted' ||
                              !rs.draftName.trim()
                            }
                            onClick={() => void renameEditor.submit()}
                          >
                            {rs.reconcileStatus === 'submitting' ? t('projects.saving') : t('common.save')}
                          </button>
                          <button
                            type="button"
                            className="folder-inline-btn"
                            onClick={() => {
                              renameEditor.close();
                              requestAnimationFrame(() => {
                                renameTriggerRefs.current[canonicalId]?.focus({preventScroll: true});
                              });
                            }}
                          >
                            {t('common.cancel')}
                          </button>
                        </div>

                        {rs.notice && (
                          <div
                            role={rs.reconcileStatus === 'achieved' ? 'status' : 'alert'}
                            className={
                              'folder-editor-notice ' +
                              (rs.reconcileStatus === 'achieved'
                                ? 'notice-success'
                                : rs.reconcileStatus === 'deleted'
                                  ? 'notice-danger'
                                  : 'notice-warning')
                            }
                          >
                            <span>{rs.notice}</span>
                            {rs.reconcileStatus === 'pending_verify' && (
                              <button
                                type="button"
                                className="folder-inline-btn"
                                onClick={() => void renameEditor.verifyNow()}
                              >
                                {t('folders.verifyNow')}
                              </button>
                            )}
                            {rs.reconcileStatus === 'conflict' && rs.liveName !== null && (
                              <button
                                type="button"
                                className="folder-inline-btn"
                                onClick={() => renameEditor.rebaseToLive()}
                              >
                                {t('folders.rebaseToLive', {name: rs.liveName})}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {isDeleting && deleteConfirm && (
                      <div role="alertdialog" aria-label={t('folders.deleteConfirmAria', {name: deleteConfirm.folderName})} className="project-folder-delete-confirm">
                        <div>
                          {t('folders.deleteConfirmPrefix', {name: deleteConfirm.folderName})}
                          <strong>{fmt.number(deleteConfirm.totalMemberCount)}</strong>
                          {deleteConfirm.hiddenMemberCount > 0
                            ? t('folders.deleteConfirmHidden', {count: fmt.number(deleteConfirm.hiddenMemberCount)})
                            : ''}
                          {t('folders.deleteConfirmSuffix')}
                        </div>
                        <div className="project-folder-delete-actions">
                          <button
                            type="button"
                            className="danger"
                            disabled={!!actionBusy}
                            onClick={() => void handleConfirmDelete()}
                          >
                            {actionBusy ? t('folders.deleting') : t('folders.confirmDeleteBtn')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDeleteConfirm(null);
                              requestAnimationFrame(() => {
                                deleteTriggerRefs.current[canonicalId]?.focus({preventScroll: true});
                              });
                            }}
                          >
                            {t('common.cancel')}
                          </button>
                        </div>
                      </div>
                    )}

                    {isMembersOpen && openMemberPicker && (
                      <div className="project-folder-members-panel">
                        {folder.hiddenMemberCount > 0 && (
                          <small className="project-folder-members-note">
                            {t('folders.hiddenMembersNote', {count: fmt.number(folder.hiddenMemberCount)})}
                          </small>
                        )}
                        <div className="project-folder-members-toolbar">
                          <div className="project-folder-search-wrap">
                            <svg
                              className="project-folder-search-icon"
                              viewBox="0 0 16 16"
                              width="14"
                              height="14"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.7"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <circle cx="7" cy="7" r="4.6" />
                              <path d="m10.5 10.5 3.2 3.2" />
                            </svg>
                            <input
                              ref={memberSearchInputRef}
                              type="text"
                              className="project-folder-search-input"
                              value={memberSearch}
                              placeholder={t('folders.filterProjectsPlaceholder')}
                              aria-label={t('folders.filterProjectsAria', {name: folder.name})}
                              onChange={e => setMemberSearch(e.target.value)}
                            />
                            {memberSearch && (
                              <button
                                type="button"
                                className="project-folder-search-clear"
                                aria-label={t('folders.clearFilterAria')}
                                onClick={() => {
                                  setMemberSearch('');
                                  memberSearchInputRef.current?.focus({preventScroll: true});
                                }}
                              >
                                ×
                              </button>
                            )}
                          </div>
                          <div
                            className="project-folder-filter-tabs"
                            role="group"
                            aria-label={t('folders.filterGroupAria')}
                          >
                            <button
                              type="button"
                              className={
                                'project-folder-filter-tab' +
                                (memberFilter === 'all' ? ' is-active' : '')
                              }
                              aria-pressed={memberFilter === 'all'}
                              onClick={() => setMemberFilter('all')}
                            >
                              <span>{t('folders.filterAll')}</span>
                              <span className="project-folder-filter-count">
                                {fmt.number(openMemberPicker.totalCount)}
                              </span>
                            </button>
                            <button
                              type="button"
                              className={
                                'project-folder-filter-tab' +
                                (memberFilter === 'selected' ? ' is-active' : '')
                              }
                              aria-pressed={memberFilter === 'selected'}
                              onClick={() => setMemberFilter('selected')}
                            >
                              <span>{t('folders.filterSelected')}</span>
                              <span className="project-folder-filter-count">
                                {fmt.number(openMemberPicker.selectedCount)}
                              </span>
                            </button>
                            <button
                              type="button"
                              className={
                                'project-folder-filter-tab' +
                                (memberFilter === 'unassigned' ? ' is-active' : '')
                              }
                              aria-pressed={memberFilter === 'unassigned'}
                              onClick={() => setMemberFilter('unassigned')}
                            >
                              <span>{t('folders.filterUnassigned')}</span>
                              <span className="project-folder-filter-count">
                                {fmt.number(openMemberPicker.unassignedCount)}
                              </span>
                            </button>
                          </div>
                        </div>

                        <div className="project-folder-members-meta-row">
                          <span className="project-folder-members-hint">
                            {t('folders.membersHint')}
                          </span>
                          {memberSearch.trim().length > 0 &&
                            openMemberPicker.addableMatching.length >= 2 && (
                              <button
                                type="button"
                                className="project-folder-bulk-btn"
                                disabled={!!actionBusy}
                                onClick={() =>
                                  void handleBulkAssign(folder, openMemberPicker.addableMatching)
                                }
                              >
                                {actionBusy === 'bulk:' + canonicalId
                                  ? t('projects.saving')
                                  : t('folders.addMatchingBtn', {
                                      count: fmt.number(openMemberPicker.addableMatching.length),
                                    })}
                              </button>
                            )}
                        </div>

                        {openMemberPicker.items.length === 0 ? (
                          <div className="project-folder-members-empty">
                            <span>
                              {openMemberPicker.totalCount === 0
                                ? t('folders.noAssignableProjects')
                                : t('folders.noMatchingProjects')}
                            </span>
                            {(memberSearch.trim().length > 0 || memberFilter !== 'all') && (
                              <button
                                type="button"
                                className="folder-inline-btn"
                                onClick={() => {
                                  setMemberSearch('');
                                  setMemberFilter('all');
                                  memberSearchInputRef.current?.focus({preventScroll: true});
                                }}
                              >
                                {t('folders.resetFilterBtn')}
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="project-folder-members-grid">
                            {openMemberPicker.items.map(
                              ({project, label, inThisFolder, otherFolderName}) => {
                                const isSavingThis =
                                  actionBusy === 'assign:' + project.id ||
                                  (actionBusy === 'bulk:' + canonicalId && !inThisFolder);
                                return (
                                  <label
                                    key={project.id}
                                    className={
                                      'project-folder-member-row' +
                                      (inThisFolder ? ' is-selected' : '') +
                                      (otherFolderName ? ' is-other-folder' : '') +
                                      (isSavingThis ? ' is-busy' : '')
                                    }
                                    data-selected={inThisFolder ? 'true' : 'false'}
                                    title={
                                      otherFolderName
                                        ? `${label} (${t('folders.currentlyInFolder', {name: otherFolderName})})`
                                        : label
                                    }
                                  >
                                    <input
                                      type="checkbox"
                                      className="project-folder-member-checkbox"
                                      checked={inThisFolder}
                                      disabled={!!actionBusy}
                                      onChange={e =>
                                        void handleToggleMembership(
                                          folder,
                                          project,
                                          e.target.checked,
                                        )
                                      }
                                    />
                                    <span className="project-folder-member-name">
                                      <bdi>{label}</bdi>
                                    </span>
                                    {otherFolderName && (
                                      <span
                                        className="project-folder-member-tag"
                                        title={t('folders.currentlyInFolder', {
                                          name: otherFolderName,
                                        })}
                                      >
                                        <bdi>{otherFolderName}</bdi>
                                      </span>
                                    )}
                                  </label>
                                );
                              },
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
}
