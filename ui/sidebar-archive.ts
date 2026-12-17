import {sameLaneUI} from './lane-presentation';
import {getActiveI18n} from './i18n/index.ts';

export interface SidebarArchiveChat {
  id: string;
  project?: string;
  entity?: string;
  entityId?: string | null;
  title?: string;
}

export interface SidebarArchiveProject {
  id: string;
  name?: string;
  status?: string;
  manifestSource?: string;
}

export interface SidebarArchiveResult<
  TChat extends SidebarArchiveChat = SidebarArchiveChat,
  TProject extends SidebarArchiveProject = SidebarArchiveProject,
> {
  savedChats: TChat[];
  historyLibraries: TProject[];
  totalCount: number;
  expanded: boolean;
}

const PERSONAL_VIRTUAL_SOURCES = new Set(['runtime://personal', 'cohavero:personal']);

/**
 * Collects archived sidebar entries (retired entity conversations + non-empty history libraries)
 * for the single collapsible "Archive" section at the bottom of the sidebar.
 *
 * Excludes empty virtual Personal projects (`cohavero:personal` / `runtime://personal`) so
 * removing personal test chats leaves no empty placeholder in the sidebar.
 */
export function collectSidebarArchive<
  TChat extends SidebarArchiveChat,
  TProject extends SidebarArchiveProject,
>(options: {
  catalogReady: boolean;
  visibleChats: readonly TChat[];
  allChats: readonly TChat[];
  catalogEntities: readonly {id?: string | null; entityId?: string | null; project?: string; entity?: string}[];
  catalogProjects: readonly TProject[];
  filter: string;
  search: string;
  archiveOpen: boolean;
  searchArchiveOverride?: boolean | null;
}): SidebarArchiveResult<TChat, TProject> {
  const {
    catalogReady,
    visibleChats,
    allChats,
    catalogEntities,
    catalogProjects,
    filter,
    search,
    archiveOpen,
    searchArchiveOverride,
  } = options;
  const savedChats = catalogReady
    ? visibleChats.filter(
        (chat) =>
          Boolean(chat.entity) &&
          !catalogEntities.some((e) => sameLaneUI(chat, e)),
      )
    : [];

  const q = search.trim().toLowerCase();
  const historyLibraries =
    filter === 'all'
      ? catalogProjects.filter((p) => {
          if (p.status !== 'history') return false;
          if (p.manifestSource && PERSONAL_VIRTUAL_SOURCES.has(p.manifestSource)) return false;
          if (allChats.some((chat) => chat.project === p.id)) return false;
          if (!q) return true;
          const {t} = getActiveI18n();
          const label = (p.name || t('search.sourceCanonical')).toLowerCase();
          return label.includes(q) || t('archive.historyLibraryKeyword').toLowerCase().includes(q);
        })
      : [];

  const totalCount = savedChats.length + historyLibraries.length;
  const expanded = q
    ? searchArchiveOverride !== undefined && searchArchiveOverride !== null
      ? searchArchiveOverride
      : true
    : archiveOpen;
  return {savedChats, historyLibraries, totalCount, expanded};
}
