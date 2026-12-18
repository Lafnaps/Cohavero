export type FolderMemberFilterMode = 'all' | 'selected' | 'unassigned';

export interface FolderAssignableProjectInput {
  id: string;
  name?: string;
  status?: string;
  folderId?: string | null;
}

export interface FolderAssignableProjectItem {
  project: FolderAssignableProjectInput;
  label: string;
  currentFolderId: string | null;
  inThisFolder: boolean;
  otherFolderName: string;
}

export interface FolderMemberPickerView {
  totalCount: number;
  selectedCount: number;
  unassignedCount: number;
  items: FolderAssignableProjectItem[];
  addableMatching: FolderAssignableProjectInput[];
}

export function safeFolderProjectLabel(project: {name?: string}, fallback: string): string {
  return project?.name?.trim() || fallback;
}

export function buildFolderMemberPickerView(options: {
  projects: ReadonlyArray<FolderAssignableProjectInput>;
  folderId: string;
  folderNameById: ReadonlyMap<string, string>;
  search: string;
  mode: FolderMemberFilterMode;
  fallbackLabel: string;
  intlLocale: string;
}): FolderMemberPickerView {
  const canonicalFolderId = options.folderId.toLowerCase();
  const query = options.search.trim().toLocaleLowerCase(options.intlLocale);

  const enriched: FolderAssignableProjectItem[] = options.projects
    .filter(project => project.status !== 'history')
    .map(project => {
      const currentFolderId = project.folderId ? project.folderId.toLowerCase() : null;
      const inThisFolder = currentFolderId === canonicalFolderId;
      const otherFolderName =
        currentFolderId && !inThisFolder ? options.folderNameById.get(currentFolderId) || '' : '';
      return {
        project,
        label: safeFolderProjectLabel(project, options.fallbackLabel),
        currentFolderId,
        inThisFolder,
        otherFolderName,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label, options.intlLocale));

  let selectedCount = 0;
  let unassignedCount = 0;
  for (const item of enriched) {
    if (item.inThisFolder) selectedCount++;
    if (!item.currentFolderId) unassignedCount++;
  }

  const items = enriched.filter(item => {
    if (options.mode === 'selected' && !item.inThisFolder) return false;
    if (options.mode === 'unassigned' && item.currentFolderId !== null) return false;
    if (!query) return true;
    const labelMatch = item.label.toLocaleLowerCase(options.intlLocale).includes(query);
    if (labelMatch) return true;
    return !!item.otherFolderName && item.otherFolderName.toLocaleLowerCase(options.intlLocale).includes(query);
  });

  const addableMatching = items.filter(item => !item.inThisFolder).map(item => item.project);

  return {
    totalCount: enriched.length,
    selectedCount,
    unassignedCount,
    items,
    addableMatching,
  };
}
