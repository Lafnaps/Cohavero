import assert from 'node:assert/strict';
import test from 'node:test';
import {collectSidebarArchive} from '../ui/sidebar-archive.ts';

const activeEntities = [
  {project: 'proj-coh', entity: 'Advisor'},
  {project: 'proj-coh', entity: 'Orchestration'},
];

const allChats = [
  {id: 'c-adv', project: 'proj-coh', entity: 'Advisor', title: 'Advisor'},
  {id: 'c-ui', project: 'proj-coh', entity: 'Worker-UI', title: 'Worker-UI'},
  {id: 'c-rt', project: 'proj-coh', entity: 'Worker-Runtime', title: 'Worker-Runtime'},
];

const catalogProjects = [
  {id: 'proj-coh', name: 'Cohavero', status: 'active', manifestSource: 'C:/Vault/Projects/Cohavero'},
  {id: 'proj-net-hist', name: 'NetArchive', status: 'history', manifestSource: 'C:/Vault/Projects/NetArchive/.cohavero/project.json'},
  {id: 'proj-personal', name: 'Personal chats', status: 'history', manifestSource: 'runtime://personal'},
  {id: 'proj-shared', name: 'Shared history', status: 'history', manifestSource: 'runtime://shared'},
];

test('collectSidebarArchive collapses retired lanes and history libraries by default and hides empty runtime://personal', () => {
  const res = collectSidebarArchive({
    catalogReady: true,
    visibleChats: allChats,
    allChats,
    catalogEntities: activeEntities,
    catalogProjects,
    filter: 'all',
    search: '',
    archiveOpen: false,
  });

  assert.deepEqual(res.savedChats.map((c) => c.id), ['c-ui', 'c-rt']);
  assert.deepEqual(res.historyLibraries.map((p) => p.id), ['proj-net-hist', 'proj-shared']);
  assert.equal(res.totalCount, 4);
  assert.equal(res.expanded, false);
});

test('collectSidebarArchive expands when user toggles open or searches matching archive items', () => {
  const opened = collectSidebarArchive({
    catalogReady: true,
    visibleChats: allChats,
    allChats,
    catalogEntities: activeEntities,
    catalogProjects,
    filter: 'all',
    search: '',
    archiveOpen: true,
  });
  assert.equal(opened.expanded, true);

  const searched = collectSidebarArchive({
    catalogReady: true,
    visibleChats: [allChats[1]],
    allChats,
    catalogEntities: activeEntities,
    catalogProjects,
    filter: 'all',
    search: 'netarchive',
    archiveOpen: false,
  });
  assert.equal(searched.expanded, true);
  assert.deepEqual(searched.historyLibraries.map((p) => p.id), ['proj-net-hist']);
});

test('collectSidebarArchive omits history libraries under non-all filters and before catalogReady omits savedChats', () => {
  const activeFilter = collectSidebarArchive({
    catalogReady: true,
    visibleChats: [],
    allChats,
    catalogEntities: activeEntities,
    catalogProjects,
    filter: 'active',
    search: '',
    archiveOpen: false,
  });
  assert.equal(activeFilter.totalCount, 0);

  const notReady = collectSidebarArchive({
    catalogReady: false,
    visibleChats: allChats,
    allChats,
    catalogEntities: activeEntities,
    catalogProjects,
    filter: 'all',
    search: '',
    archiveOpen: false,
  });
  assert.equal(notReady.savedChats.length, 0);
  assert.equal(notReady.historyLibraries.length, 2);
});

test('115-P2-02/03/05: matches active lanes by durable entityId, hides cohavero:personal, and supports collapsing during search', () => {
  const alphaId = '11111111-1111-4111-8111-111111111111';
  const oldGammaId = '22222222-2222-4222-8222-222222222222';
  const newGammaId = '33333333-3333-4333-8333-333333333333';

  const entities = [
    {id: alphaId, project: 'proj-coh', entity: 'AlphaRenamed'},
    {id: newGammaId, project: 'proj-coh', entity: 'Gamma'},
  ];
  const chats = [
    {id: 'c-alpha-old-name', project: 'proj-coh', entity: 'Alpha', entityId: alphaId, title: 'Alpha'},
    {id: 'c-gamma-retired', project: 'proj-coh', entity: 'Gamma', entityId: oldGammaId, title: 'Gamma (old)'},
  ];
  const projects = [
    {id: 'proj-personal-canonical', name: 'Personal', status: 'history', manifestSource: 'cohavero:personal'},
    {id: 'proj-hist', name: 'RetiredLib', status: 'history', manifestSource: 'C:/Vault/Projects/Retired/.cohavero/project.json'},
  ];

  // Renamed active Alpha (same entityId) stays out of Archive; retired Gamma (different entityId, reused name) enters Archive;
  // empty cohavero:personal is hidden!
  const res = collectSidebarArchive({
    catalogReady: true,
    visibleChats: chats,
    allChats: chats,
    catalogEntities: entities,
    catalogProjects: projects,
    filter: 'all',
    search: '',
    archiveOpen: false,
  });
  assert.deepEqual(res.savedChats.map((c) => c.id), ['c-gamma-retired']);
  assert.deepEqual(res.historyLibraries.map((p) => p.id), ['proj-hist']);

  // During search, auto-expands by default, but explicit user toggle (searchArchiveOverride=false) collapses it cleanly!
  const searchOpen = collectSidebarArchive({
    catalogReady: true,
    visibleChats: chats,
    allChats: chats,
    catalogEntities: entities,
    catalogProjects: projects,
    filter: 'all',
    search: 'Retired',
    archiveOpen: false,
    searchArchiveOverride: null,
  });
  assert.equal(searchOpen.expanded, true);

  const searchCollapsed = collectSidebarArchive({
    catalogReady: true,
    visibleChats: chats,
    allChats: chats,
    catalogEntities: entities,
    catalogProjects: projects,
    filter: 'all',
    search: 'Retired',
    archiveOpen: false,
    searchArchiveOverride: false,
  });
  assert.equal(searchCollapsed.expanded, false);
});
