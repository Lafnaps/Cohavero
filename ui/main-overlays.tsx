import React from 'react';
import {Diagnostics} from './compact';
import type {GeminiCliCatalog, GeminiVariantSelection} from './gemini-cli-catalog';
import {useI18n} from './i18n/index.ts';
import {lazyPanel} from './lazy-panel';
import type {ProjectFolderItem} from './project-disclosure';
import {QuickSwitch} from './usability';
import type {useWorkspacePanels} from './use-workspace-panels';

const ProjectFoldersModal = lazyPanel(() => import('./project-folders-modal').then(m => ({default: m.ProjectFoldersModal})));
const Settings = lazyPanel(() => import('./settings').then(m => ({default: m.Settings})));
const HarnessScopeDialog = lazyPanel(() => import('./harness-v2').then(m => ({default: m.HarnessScopeDialog})));
const ModelConnections = lazyPanel(() => import('./projects').then(m => ({default: m.ModelConnections})));
const HistorySearch = lazyPanel(() => import('./search').then(m => ({default: m.HistorySearch})));
const SearchContext = lazyPanel(() => import('./search').then(m => ({default: m.SearchContext})));
const ConversationHistoryView = lazyPanel(() => import('./conversation-history-view').then(m => ({default: m.ConversationHistoryView})));
const NewChatModal = lazyPanel(() => import('./new-chat-modal').then(m => ({default: m.NewChatModal})));

type Panels = ReturnType<typeof useWorkspacePanels>;
type Api = (url: string, init?: RequestInit) => Promise<unknown>;
type Project = {id: string; name?: string};
type HistoryContext = {searchDocumentId: string} | null;

interface MainHistoryShellProps {
  historyContext: HistoryContext;
  setHistoryContext: (context: null) => void;
  setHistorySearch: Panels['setHistorySearch'];
  savedHistoryView: 'messages' | 'progress' | null;
  setSavedHistoryView: (view: null) => void;
  chat?: {id: string; title: string};
  taskSelection: string;
  api: Api;
  projects: Project[];
}

export function MainHistoryShellOverlay({
  historyContext, setHistoryContext, setHistorySearch, savedHistoryView, setSavedHistoryView,
  chat, taskSelection, api, projects,
}: MainHistoryShellProps) {
  const {t} = useI18n();
  return <>
    {historyContext && <SearchContext
      key={historyContext.searchDocumentId}
      item={historyContext}
      api={api}
      projects={projects}
      onReturn={() => {setHistoryContext(null); setHistorySearch(true);}}
      onConversation={() => {setHistoryContext(null); setHistorySearch(false);}}
    />}
    {savedHistoryView && chat && (
      <section className="history-context-shell" aria-label={t('main.savedHistoryShellAria')}>
        <header>
          <h1>{t('main.savedHistoryHeading', {title: chat.title})}</h1>
          <button onClick={() => setSavedHistoryView(null)}>{t('main.backToConversation')}</button>
        </header>
        <div className="history-context-scroll">
          <ConversationHistoryView chat={chat.id} view={savedHistoryView} task={taskSelection} api={api}/>
        </div>
        <footer><button className="primary" onClick={() => setSavedHistoryView(null)}>{t('main.backToConversation')}</button></footer>
      </section>
    )}
  </>;
}

interface NewChatProps {
  entity: string;
  title: string;
  setTitle: (value: string) => void;
  setEntity: (value: string) => void;
  engine: string;
  setEngine: (value: string) => void;
  setModel: (value: string) => void;
  openEntity: (spec: unknown, engine?: string, snapshot?: unknown) => void;
  setProfile: (value: string) => void;
  setError: (value: string) => void;
  openingChat: boolean;
  profile: string;
  available: unknown[];
  setCreationEffort: (value: string) => void;
  setLaunchCheck: (value: unknown) => void;
  setLaunchNotice: (value: string) => void;
  model: string;
  creationEffort: string;
  creationSelection: GeminiVariantSelection | null;
  setCreationSelection: (value: GeminiVariantSelection | null) => void;
  creationCatalog: GeminiCliCatalog | null;
  setCreationCatalog: (value: GeminiCliCatalog | null) => void;
  creationProfiles: unknown[];
  launchNotice: string;
  launchCheck: unknown;
  create: () => void;
  onClose: () => void;
}

interface MainOverlaysProps {
  panels: Pick<Panels,
    'quickSwitch' | 'setQuickSwitch' | 'historySearch' | 'setHistorySearch' | 'historySearchTrigger' |
    'foldersModalOpen' | 'foldersModalOpener' | 'closeFoldersModal' | 'connectionsOpen' | 'setConnectionsOpen' |
    'settings' | 'setSettings' | 'settingsSection' | 'globalHarnessOpen' | 'setGlobalHarnessOpen' |
    'laneHarnessTarget' | 'setLaneHarnessTarget'>;
  chat?: {id: string; project: string};
  chats: {id: string; title: string; entity?: string}[];
  catalog: {projects?: Project[]; projectFolders?: ProjectFolderItem[]; connections?: unknown[]};
  catalogVersion: number;
  api: Api;
  post: (url: string, value?: unknown) => Promise<unknown>;
  error: string;
  activityOpen: boolean;
  activity: unknown[];
  toggleActivity: (open: boolean) => void;
  visitEntity: (project: string, entity?: string) => void;
  choose: (chat: string) => void;
  historyContext: HistoryContext;
  openInsight: (item: unknown) => void;
  refreshCatalog: () => void;
  settingsProfiles: unknown[];
  displayedSettings: unknown;
  geminiSettings: unknown;
  acceptSavedSettings: (chat: string, saved: unknown) => void;
  refresh: () => void;
  newChat: NewChatProps | null;
}

export function MainOverlays({
  panels, chat, chats, catalog, catalogVersion, api, post, error, activityOpen, activity, toggleActivity,
  visitEntity, choose, historyContext, openInsight, refreshCatalog, settingsProfiles, displayedSettings,
  geminiSettings, acceptSavedSettings, refresh, newChat,
}: MainOverlaysProps) {
  const {historySearchTrigger, laneHarnessTarget} = panels;
  return <>
    {activityOpen && chat && (
      <Diagnostics activity={activity} error={error} onClose={() => toggleActivity(false)} />
    )}
    {panels.quickSwitch && (
      <QuickSwitch
        projects={catalog.projects || []}
        chats={chats}
        onEntity={visitEntity}
        onChat={choose}
        onClose={() => panels.setQuickSwitch(false)}
      />
    )}
    {panels.historySearch && (
      <HistorySearch
        hidden={!!historyContext}
        api={api}
        projects={catalog.projects || []}
        onOpen={openInsight}
        onClose={() => {
          panels.setHistorySearch(false);
          const el = historySearchTrigger.current;
          historySearchTrigger.current = null;
          if (el?.isConnected) requestAnimationFrame(() => { if (el.isConnected) el.focus({preventScroll: true}); });
        }}
      />
    )}
    {panels.foldersModalOpen && (
      <ProjectFoldersModal
        folders={catalog.projectFolders || []}
        projects={catalog.projects || []}
        catalogVersion={catalogVersion}
        api={api}
        post={post}
        onFoldersChanged={refreshCatalog}
        onClose={panels.closeFoldersModal}
        opener={panels.foldersModalOpener.current}
      />
    )}
    {panels.connectionsOpen && (
      <ModelConnections
        connections={catalog.connections || []}
        post={post}
        onClose={() => panels.setConnectionsOpen(false)}
        onChange={() => refreshCatalog()}
      />
    )}
    {panels.settings && chat && (
      <Settings
        key={chat.id}
        chat={chat}
        projectName={catalog.projects?.find(p => p.id === chat.project)?.name || ''}
        profiles={settingsProfiles}
        settingsView={displayedSettings}
        geminiSettings={geminiSettings}
        initialSection={panels.settingsSection}
        get={api}
        post={post}
        onSavedSettings={(saved: unknown) => acceptSavedSettings(chat.id, saved)}
        onClose={() => {
          panels.setSettings(false);
          void refresh();
        }}
      />
    )}
    {newChat && <NewChatModal {...newChat} catalog={catalog} api={api} error={error} />}
    {panels.globalHarnessOpen && (
      <HarnessScopeDialog
        scope="global"
        api={api}
        onClose={() => panels.setGlobalHarnessOpen(false)}
      />
    )}
    {laneHarnessTarget && (
      <HarnessScopeDialog
        key={laneHarnessTarget.entityId}
        scope="lane"
        projectId={laneHarnessTarget.projectId}
        entityId={laneHarnessTarget.entityId}
        title={laneHarnessTarget.title}
        conversationId={laneHarnessTarget.conversationId}
        defaultEngine={laneHarnessTarget.defaultEngine}
        api={api}
        onClose={() => panels.setLaneHarnessTarget(null)}
      />
    )}
  </>;
}
