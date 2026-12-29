import React, {type RefObject} from 'react';
import {newId} from './chat-reading-helpers';
import {ConnectionErrorText} from './connection-gate';
import {useI18n} from './i18n/index.ts';
import {lazyPanel} from './lazy-panel';
import {tailWindow, type ChatWindow} from './message-window';
import type {WorkspaceRefreshQueue} from './refresh';

const ProjectOverview = lazyPanel(() => import('./projects').then(m => ({default: m.ProjectOverview})));
const SessionOverview = lazyPanel(() => import('./sessions').then(m => ({default: m.SessionOverview})));

interface MainEmptyStageProps {
  selected: string;
  detailError: string;
  setDetailError: (message: string) => void;
  taskSelection: string;
  historyWindow: RefObject<ChatWindow>;
  scrollFollow: RefObject<boolean>;
  readingRestore: RefObject<string>;
  refreshQueue: RefObject<Pick<WorkspaceRefreshQueue, 'request'> | null>;
  activeProject?: {id: string};
  activeEntity?: unknown;
  focusEntity: string;
  catalog: {projects?: unknown[]; entities?: unknown[]; projectFolders?: unknown[]};
  refreshCatalog: () => void;
  chats: {id: string}[];
  workSummary: unknown;
  insights: unknown;
  chatMode: string;
  setChatMode: (mode: string) => void;
  focusEntry: unknown;
  setFocusEntry: (entry: null) => void;
  openInsight: (item: unknown) => void;
  renderQuestion: (question: unknown, id: string) => React.ReactNode;
  navigation: React.ReactNode;
  uiUpdateAction: React.ReactNode;
  widthControl: React.ReactNode;
  wide: boolean;
  setWide: (wide: boolean) => void;
  api: (url: string, init?: RequestInit) => Promise<unknown>;
  post: (url: string, value?: unknown) => Promise<unknown>;
  openProject: (project: string, entity?: string) => void;
  openEntity: (spec: unknown, engine?: string, snapshot?: unknown) => void;
  choose: (chat: string) => void;
  visitEntity: (project: string, entity?: string) => void;
  openSplitChat: (chat: string) => void;
  onNew: () => void;
  setError: (message: string) => void;
}

export function MainEmptyStage({
  selected, detailError, setDetailError, taskSelection, historyWindow, scrollFollow, readingRestore,
  refreshQueue, activeProject, activeEntity, focusEntity, catalog, refreshCatalog, chats, workSummary,
  insights, chatMode, setChatMode, focusEntry, setFocusEntry, openInsight, renderQuestion,
  navigation, uiUpdateAction, widthControl, wide, setWide, api, post, openProject, openEntity,
  choose, visitEntity, openSplitChat, onNew, setError,
}: MainEmptyStageProps) {
  const {t} = useI18n();
  if (selected) {
    const retry = () => {
      setDetailError('');
      refreshQueue.current?.request({detail: true}, true);
    };
    return (
      <section className="chat-loading" aria-busy={!detailError} aria-label={t('main.loadingSelectedChatAria')}>
        <div role={detailError ? 'alert' : 'status'}>
          <p>{detailError ? <ConnectionErrorText message={detailError}/> : t('main.loadingMessages')}</p>
          {detailError && <button onClick={retry}>{t('main.retryLoad')}</button>}
          {detailError && historyWindow.current.direction !== 'task' &&
            (historyWindow.current.anchorId || historyWindow.current.anchorTaskId) && (
              <button onClick={() => {
                historyWindow.current = tailWindow();
                scrollFollow.current = true;
                readingRestore.current = selected + ':' + taskSelection;
                retry();
              }}>{t('main.openLatestMessages')}</button>
            )}
        </div>
      </section>
    );
  }
  if (activeProject) {
    return (
      <ProjectOverview
        key={activeProject.id + "/" + focusEntity}
        project={activeProject}
        folders={catalog.projectFolders || []}
        onFoldersChanged={refreshCatalog}
        onProjectChanged={() => refreshQueue.current?.request({catalog: true}, true)}
        entity={activeEntity}
        chats={chats}
        workSummary={workSummary}
        insights={insights}
        chatMode={chatMode}
        setChatMode={setChatMode}
        focusEntry={focusEntry}
        clearFocusEntry={() => setFocusEntry(null)}
        openInsight={openInsight}
        renderQuestion={renderQuestion}
        navigation={navigation}
        uiUpdateAction={uiUpdateAction}
        recent={null}
        widthControl={widthControl}
        wide={wide}
        onWideChange={setWide}
        onProjectOverview={() => openProject(activeProject.id)}
        api={api}
        post={post}
        onOpen={openEntity}
        onChat={choose}
        onEntity={visitEntity}
        newId={newId}
        onCreated={(e: {project: string; entity: string}, warning: string) => {
          refreshQueue.current?.request({catalog: true}, true);
          openProject(e.project, e.entity);
          if (warning) setError(warning);
        }}
      />
    );
  }
  return (
    <div className="home-workspace">
      <SessionOverview
        projects={catalog.projects || []}
        entities={catalog.entities || []}
        chats={chats}
        workSummary={workSummary}
        onChat={choose}
        onSplitChat={openSplitChat}
        onProject={openProject}
        onEntity={visitEntity}
        onNew={onNew}
      />
    </div>
  );
}
