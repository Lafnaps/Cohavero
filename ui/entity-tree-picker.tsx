import React, {useEffect, useMemo, useRef, useState} from 'react';
import {isImeComposing, useI18n} from './i18n/index.ts';
import {createPortal} from 'react-dom';
import './entity-tree-picker.css';

export type TreePickerProject = {id: string; name?: string};
export type TreePickerEntity = {project: string; entity: string; title?: string; id?: string};

export interface EntityTreeItem {
  key: string;
  value: string;
  projectId: string;
  projectLabel: string;
  entity: string;
  entityLabel: string;
}

export interface EntityTreeGroup {
  projectId: string;
  projectLabel: string;
  single: boolean;
  items: EntityTreeItem[];
}

export function buildEntityTree(
  projects: readonly TreePickerProject[] | undefined,
  entities: readonly TreePickerEntity[] | undefined,
): EntityTreeGroup[] {
  const projectNames = new Map(
    (projects || []).map((p) => [p.id, p.name?.trim() || p.id]),
  );
  const byProject = new Map<string, EntityTreeGroup>();
  for (const x of entities || []) {
    if (!x?.project || !x?.entity) continue;
    const projectLabel = projectNames.get(x.project) || x.project;
    const entityLabel = x.title?.trim() || x.entity;
    const key = `${x.project}/${x.entity}`;
    let group = byProject.get(x.project);
    if (!group) {
      group = {projectId: x.project, projectLabel, single: true, items: []};
      byProject.set(x.project, group);
    }
    group.items.push({
      key,
      value: key,
      projectId: x.project,
      projectLabel,
      entity: x.entity,
      entityLabel,
    });
  }
  const groups = [...byProject.values()];
  for (const g of groups) {
    g.items.sort((a, b) => a.entityLabel.localeCompare(b.entityLabel, 'ru'));
    g.single = g.items.length === 1;
  }
  groups.sort((a, b) => a.projectLabel.localeCompare(b.projectLabel, 'ru'));
  return groups;
}

export function filterEntityTree(
  groups: readonly EntityTreeGroup[],
  query: string,
): {groups: EntityTreeGroup[]; autoExpand: boolean} {
  const needle = query.trim().toLowerCase();
  if (!needle) return {groups: [...groups], autoExpand: false};
  const matched: EntityTreeGroup[] = [];
  for (const g of groups) {
    const projectMatch =
      g.projectLabel.toLowerCase().includes(needle) ||
      g.projectId.toLowerCase().includes(needle);
    if (projectMatch) {
      matched.push(g);
      continue;
    }
    const items = g.items.filter(
      (item) =>
        item.entityLabel.toLowerCase().includes(needle) ||
        item.entity.toLowerCase().includes(needle),
    );
    if (items.length) {
      matched.push({...g, items});
    }
  }
  return {groups: matched, autoExpand: true};
}

export function formatEntityValueLabel(
  groups: readonly EntityTreeGroup[],
  value: string,
  emptyLabel: string,
): string {
  if (!value) return emptyLabel;
  for (const g of groups) {
    const item = g.items.find((x) => x.value === value);
    if (item) {
      if (g.single && g.projectLabel.toLowerCase() === item.entityLabel.toLowerCase()) {
        return g.projectLabel;
      }
      return `${g.projectLabel} · ${item.entityLabel}`;
    }
  }
  return value;
}

export function EntityTreePicker({
  value,
  onChange,
  projects,
  entities,
  emptyOption,
  title,
  ariaLabel,
  disabled = false,
  triggerClassName = '',
  renderTrigger,
}: {
  value: string;
  onChange: (value: string) => void;
  projects?: readonly TreePickerProject[];
  entities?: readonly TreePickerEntity[];
  emptyOption?: {label: string; clearable?: boolean};
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
  triggerClassName?: string;
  renderTrigger?: (props: {label: string; open: () => void; disabled: boolean}) => React.ReactNode;
}) {
  const { t } = useI18n();
  const effectiveTitle = title ?? t('pickerTree.defaultTitle');
  const effectiveAriaLabel = ariaLabel ?? t('pickerTree.defaultAria');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);

  const groups = useMemo(() => buildEntityTree(projects, entities), [projects, entities]);
  const selectedLabel = useMemo(
    () => formatEntityValueLabel(groups, value, emptyOption?.label || t('pickerTree.selectEntity')),
    [groups, value, emptyOption?.label, t],
  );
  const {groups: visibleGroups, autoExpand} = useMemo(
    () => filterEntityTree(groups, query),
    [groups, query],
  );

  function openDialog() {
    if (disabled) return;
    setQuery('');
    const initial = new Set<string>();
    if (value) {
      const selectedGroup = groups.find((g) => !g.single && g.items.some((i) => i.value === value));
      if (selectedGroup) initial.add(selectedGroup.projectId);
    }
    setExpanded(initial);
    setOpen(true);
  }

  useEffect(() => {
    if (!open) return;
    const prior = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    searchRef.current?.focus({preventScroll: true});
    return () => {
      dialog?.close();
      if (prior?.isConnected) prior.focus({preventScroll: true});
    };
  }, [open]);

  function visibleTreeButtons(): HTMLButtonElement[] {
    if (!treeRef.current) return [];
    return [...treeRef.current.querySelectorAll<HTMLButtonElement>('button.entity-tree-row')];
  }

  function handleTreeKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const buttons = visibleTreeButtons();
    if (!buttons.length) return;
    const active = document.activeElement as HTMLButtonElement | null;
    const idx = active ? buttons.indexOf(active) : -1;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[(idx + 1) % buttons.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (idx <= 0) searchRef.current?.focus();
      else buttons[idx - 1]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (e.key === 'ArrowRight' && active?.dataset.treeFolder) {
      e.preventDefault();
      const pid = active.dataset.treeFolder;
      const isOpen = autoExpand || expanded.has(pid);
      if (!isOpen) {
        setExpanded((old) => {
          const next = new Set(old);
          next.add(pid);
          return next;
        });
      } else {
        const nextBtn = buttons[idx + 1];
        if (nextBtn?.dataset.treeParent === pid) nextBtn.focus();
      }
    } else if (e.key === 'ArrowLeft') {
      if (active?.dataset.treeFolder) {
        const pid = active.dataset.treeFolder;
        if (!autoExpand && expanded.has(pid)) {
          e.preventDefault();
          setExpanded((old) => {
            const next = new Set(old);
            next.delete(pid);
            return next;
          });
        }
      } else if (active?.dataset.treeParent) {
        e.preventDefault();
        const pid = active.dataset.treeParent;
        buttons.find((b) => b.dataset.treeFolder === pid)?.focus();
      }
    }
  }

  function choose(nextValue: string) {
    onChange(nextValue);
    setOpen(false);
  }

  function toggleGroup(projectId: string) {
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  const showEmptyOption =
    !!emptyOption &&
    emptyOption.clearable !== false &&
    (!query.trim() || emptyOption.label.toLowerCase().includes(query.trim().toLowerCase()));

  const firstSelectable = visibleGroups[0]?.items[0]?.value;

  return (
    <>
      {renderTrigger ? (
        renderTrigger({label: selectedLabel, open: openDialog, disabled})
      ) : (
        <button
          type="button"
          className={'entity-tree-trigger' + (triggerClassName ? ' ' + triggerClassName : '')}
          aria-label={effectiveAriaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={openDialog}
        >
          <span className="entity-tree-trigger-label">{selectedLabel}</span>
          <svg
            aria-hidden="true"
            className="entity-tree-trigger-chevron"
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m4 6 4 4 4-4" />
          </svg>
        </button>
      )}
      {open &&
        createPortal(
          <dialog
            ref={dialogRef}
            className="quick-picker entity-tree-picker-dialog"
            aria-label={effectiveTitle}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (isImeComposing(e) || composingRef.current) {
                  e.stopPropagation();
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
              }
            }}
            onCancel={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (composingRef.current) return;
              setOpen(false);
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) setOpen(false);
            }}
          >
            <div className="picker-heading">
              <strong>{effectiveTitle}</strong>
              <button type="button" aria-label={t('pickerTree.closeAria')} onClick={() => setOpen(false)}>
                ×
              </button>
            </div>
            <input
              ref={searchRef}
              autoFocus
              aria-label={t('pickerTree.searchAria')}
              placeholder={t('pickerTree.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e) || composingRef.current) {
                  if (e.key === 'Escape' || e.key === 'Enter') e.stopPropagation();
                  return;
                }
                if (e.key === 'ArrowDown') {
                  const first = visibleTreeButtons()[0];
                  if (first) {
                    e.preventDefault();
                    first.focus();
                  }
                } else if (e.key === 'Enter' && query.trim() && firstSelectable) {
                  e.preventDefault();
                  choose(firstSelectable);
                }
              }}
            />
            <div
              ref={treeRef}
              className="entity-tree-picker-list"
              role="tree"
              aria-label={effectiveTitle}
              onKeyDown={handleTreeKeyDown}
            >
              {showEmptyOption && emptyOption && (
                <button
                  type="button"
                  role="treeitem"
                  aria-selected={!value}
                  className={'entity-tree-row entity-tree-empty' + (!value ? ' selected' : '')}
                  onClick={() => choose('')}
                >
                  <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                  <span className="entity-tree-row-text">{emptyOption.label}</span>
                  {!value && <span className="entity-tree-check" aria-hidden="true">✓</span>}
                </button>
              )}
              {visibleGroups.map((g) => {
                if (g.single) {
                  const item = g.items[0];
                  const isSelected = item.value === value;
                  const showSubtitle =
                    item.entityLabel.toLowerCase() !== g.projectLabel.toLowerCase();
                  return (
                    <button
                      type="button"
                      key={item.key}
                      role="treeitem"
                      aria-selected={isSelected}
                      className={'entity-tree-row entity-tree-single' + (isSelected ? ' selected' : '')}
                      onClick={() => choose(item.value)}
                    >
                      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                      </svg>
                      <span className="entity-tree-row-text">
                        {g.projectLabel}
                        {showSubtitle && <small className="entity-tree-sub"> · {item.entityLabel}</small>}
                      </span>
                      {isSelected && <span className="entity-tree-check" aria-hidden="true">✓</span>}
                    </button>
                  );
                }
                const isOpen = autoExpand || expanded.has(g.projectId);
                const hasSelectedChild = g.items.some((i) => i.value === value);
                return (
                  <div
                    key={g.projectId}
                    className={'entity-tree-group' + (isOpen ? ' open' : '')}
                    role="treeitem"
                    aria-expanded={isOpen}
                  >
                    <button
                      type="button"
                      data-tree-folder={g.projectId}
                      className={
                        'entity-tree-row entity-tree-folder' + (hasSelectedChild ? ' has-selected' : '')
                      }
                      onClick={() => toggleGroup(g.projectId)}
                    >
                      <svg
                        aria-hidden="true"
                        className="entity-tree-chevron"
                        width="14"
                        height="14"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m6 4 4 4-4 4" />
                      </svg>
                      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                      </svg>
                      <span className="entity-tree-row-text">{g.projectLabel}</span>
                      <span className="entity-tree-count">{g.items.length}</span>
                    </button>
                    {isOpen && (
                      <div className="entity-tree-children" role="group">
                        {g.items.map((item) => {
                          const isSelected = item.value === value;
                          return (
                            <button
                              type="button"
                              key={item.key}
                              role="treeitem"
                              aria-selected={isSelected}
                              data-tree-parent={g.projectId}
                              className={
                                'entity-tree-row entity-tree-child' + (isSelected ? ' selected' : '')
                              }
                              onClick={() => choose(item.value)}
                            >
                              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                                <circle cx="12" cy="12" r="4" />
                              </svg>
                              <span className="entity-tree-row-text">{item.entityLabel}</span>
                              {isSelected && <span className="entity-tree-check" aria-hidden="true">✓</span>}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
              {!visibleGroups.length && !showEmptyOption && (
                <p className="entity-tree-empty-state">{t('pickerTree.empty')}</p>
              )}
            </div>
          </dialog>,
          document.body,
        )}
    </>
  );
}
