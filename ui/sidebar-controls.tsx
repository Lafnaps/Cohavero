import React, {useRef} from 'react';
import {HelpButton} from './help';
import {CohaveroMark} from './cohavero-logo';
import './sidebar-controls.css';
import {useI18n} from './i18n/index.ts';

type FilterId = 'all' | 'attention' | 'working' | 'unread' | 'colleague' | 'deferred' | 'history' | 'pinned';
type IconName = 'projects' | 'plus' | 'search' | 'more' | 'tools' | 'filter' | 'history' | 'unread' | 'pinned';
export function SidebarIcon({name}: {name: IconName}) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {name === 'projects' && <><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></>}
    {name === 'plus' && <path d="M12 5v14M5 12h14"/>}
    {name === 'search' && <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>}
    {name === 'more' && <><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>}
    {name === 'tools' && <><path d="M4 7h10M18 7h2M4 17h4M12 17h8M4 12h16"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></>}
    {name === 'filter' && <><path d="M4 6h16M7 12h10M10 18h4"/></>}
    {name === 'history' && <><path d="M13 3H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h2l4 3v-3h2"/><circle cx="16" cy="10" r="5"/><path d="m20 14 3 3"/></>}
    {name === 'unread' && <><path d="M4 5h16v14H4zM4 6l8 6 8-6"/></>}
    {name === 'pinned' && <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9Z"/>}
  </svg>;
}

type Props = {
  overviewSelected: boolean;
  onOverview: () => void;
  onNewChat: () => void;
  onQuickSwitch: () => void;
  onHistorySearch: () => void;
  onTools?: () => void;
  toolsOpen?: boolean;
  toolsTriggerRef?: React.RefObject<HTMLButtonElement | null>;
  menu?: React.ReactNode;
  search: string;
  onSearch: (value: string) => void;
  filter: string;
  onFilter: (value: FilterId) => void;
  attentionCount: number | '?';
  workingCount: number | '?';
  unreadCount: number;
  colleagueCount?: number;
  deferredCount?: number;
  historyCount?: number;
};
type Filter = {id: FilterId; label: string; count: number | '?' | null; icon?: IconName};
const compactCount = (count: number | '?') => typeof count === 'number' && count > 999 ? '999+' : String(count);

export function SidebarControls(props: Props) {
  const {t} = useI18n();
  const filterMenu = useRef<HTMLDetailsElement>(null);
  const filters: Filter[] = [
    {id:'all', label:t('sidebar.filterAll'), count:null},
    {id:'attention', label:t('sidebar.filterDecisions'), count:props.attentionCount},
    {id:'working', label:t('sidebar.filterRunning'), count:props.workingCount},
    {id:'unread', label:t('status.waitingYou'), count:props.unreadCount, icon:'unread'},
    {id:'colleague', label:t('sidebar.assignments'), count:props.colleagueCount || 0},
    {id:'deferred', label:t('status.pausedByYou'), count:props.deferredCount || 0, icon:'pinned'},
    {id:'history', label:t('status.externalRun'), count:props.historyCount || 0, icon:'history'},
    {id:'pinned', label:t('sidebar.archive'), count:null, icon:'pinned'},
  ];
  const selected = filters.find(f => f.id === props.filter) || filters[0];
  const secondary = ['unread','colleague','deferred','history','pinned'].includes(selected.id);
  const visible = secondary ? [filters[0],selected] : filters.slice(0,3);
  const label = (f: Filter) => f.label + (f.count === null ? '' : ': ' + f.count);
  const choose = (id: FilterId) => {
    props.onFilter(id);
    if(filterMenu.current?.open) {
      filterMenu.current.open = false;
      filterMenu.current.querySelector<HTMLElement>(':scope > summary')?.focus();
    }
  };
  return <>
    <div className="brand sidebar-heading">
      <button className={'sidebar-overview' + (props.overviewSelected ? ' selected' : '')}
        aria-label={`${t('app.title')} - ${t('sidebar.projects')}`} aria-pressed={props.overviewSelected} title={`${t('app.title')} - ${t('sidebar.projects')}`} onClick={props.onOverview}>
        <CohaveroMark size={20}/><span>Cohavero</span>
      </button>
      <button className="new-chat" aria-label={t('sidebar.newChat')} title={t('sidebar.newChat')} onClick={props.onNewChat}><SidebarIcon name="plus"/></button>
      <button className="quick-switch-button" aria-label={t('sidebar.searchHistory')} title={t('sidebar.searchHistory')} onClick={props.onHistorySearch}><SidebarIcon name="search"/></button>
      {props.onTools ? (
        <button
          ref={props.toolsTriggerRef}
          type="button"
          className={'workspace-tools-trigger' + (props.toolsOpen ? ' selected' : '')}
          aria-label={t('sidebar.tools')}
          title={t('sidebar.tools')}
          aria-haspopup="dialog"
          aria-expanded={!!props.toolsOpen}
          onClick={props.onTools}
        >
          <SidebarIcon name="tools"/>
        </button>
      ) : (
        <details className="workspace-tools">
          <summary aria-label={t('sidebar.tools')} title={t('sidebar.tools')}><SidebarIcon name="more"/></summary>
          <div className="workspace-tools-menu">{props.menu}</div>
        </details>
      )}
    </div>
    <div className="sidebar-search-row">
      <SidebarIcon name="search"/>
      <input className="search" dir="auto" aria-label={t('sidebar.searchAria')} placeholder={t('sidebar.searchPlaceholder')} value={props.search} onChange={e=>props.onSearch(e.target.value)}/>
      <button className="history-search-button" aria-label={t('sidebar.searchHistory')} title={t('sidebar.searchHistory')} onClick={props.onHistorySearch}><SidebarIcon name="history"/></button>
    </div>
    <div className={'chat-filters sidebar-filter-row' + (secondary ? ' has-secondary-filter' : '')} aria-label={t('sidebar.filterAll')}>
      {visible.map(f=><button key={f.id} aria-pressed={props.filter===f.id} aria-label={label(f)} title={label(f)} onClick={()=>choose(f.id)}>
        {f.icon && <SidebarIcon name={f.icon}/>}<span className="sidebar-filter-label">{f.label}</span>
        {f.count !== null && <span className="sidebar-filter-count" aria-hidden="true" dir="ltr">{compactCount(f.count)}</span>}
      </button>)}
      <details className="workspace-tools sidebar-filter-menu" ref={filterMenu}>
        <summary aria-label={t('sidebar.moreFiltersAria', {label: label(selected)})} title={t('sidebar.moreFiltersTitle')}><SidebarIcon name="filter"/></summary>
        <div className="sidebar-filter-popover">
          <span className="sidebar-filter-heading">{t('sidebar.filtersHeading')}</span>
          {filters.map(f=><button key={f.id} aria-pressed={props.filter===f.id} onClick={()=>choose(f.id)}>
            <span>{f.label}</span>{f.count !== null && <span>{f.count}</span>}
          </button>)}
          <details className="status-legend">
            <summary aria-label={t('sidebar.legendSummary')} title={t('sidebar.legendSummary')}>{t('sidebar.legendSummary')}</summary>
            <div>
              <p><b className="legend-running">{t('status.running')}</b>: {t('sidebar.legendRunning')}</p>
              <p><b className="legend-audit">{t('tree.auditBadge')}</b>: {t('sidebar.legendAudit')}</p>
              <p><b className="legend-waiting">{t('sidebar.filterDecisions')}</b>: {t('sidebar.legendDecision')}</p>
              <p><b className="legend-waiting">{t('status.waitingYou')}</b>: {t('sidebar.legendWaiting')}</p>
              <p><b className="legend-waiting">{t('status.pausedByYou')}</b>: {t('sidebar.legendPaused')}</p>
              <p>{t('sidebar.legendReconnectPrefix')} <b className="legend-error">{t('status.failed')}</b>: {t('sidebar.legendError')}</p>
              <p>{t('sidebar.legendIdle')}</p>
              <p><b className="legend-terminal">{t('status.externalRun')}</b>: {t('sidebar.legendTerminal')}</p>
              <HelpButton topic="status">{t('sidebar.legendHelpLink')}</HelpButton>
            </div>
          </details>
        </div>
      </details>
    </div>
  </>;
}
