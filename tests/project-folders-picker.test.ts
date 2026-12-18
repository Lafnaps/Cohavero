import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {buildFolderMemberPickerView} from '../ui/project-folders-filter.ts';
import {enDialogs} from '../ui/i18n/locales/en/dialogs.ts';
import {ruDialogs} from '../ui/i18n/locales/ru/dialogs.ts';
import {arDialogs} from '../ui/i18n/locales/ar/dialogs.ts';
import {zhCNDialogs} from '../ui/i18n/locales/zh-CN/dialogs.ts';

test('buildFolderMemberPickerView filters, counts, searches by name or folder, and keeps stable order', () => {
  const folders = new Map([
    ['f-comp', 'Servers'],
    ['f-net', 'Network'],
  ]);
  const projects = [
    {id: 'p-hist', name: 'ArchivedHost', status: 'history', folderId: null},
    {id: 'p-node2', name: 'NodeTwo', status: 'active', folderId: null},
    {id: 'p-node', name: 'Node', status: 'active', folderId: 'F-COMP'},
    {id: 'p-router', name: 'Router', status: 'active', folderId: 'f-net'},
    {id: 'p-node1', name: 'NodeOne', status: 'active', folderId: null},
    {id: 'p-blank', name: '   ', status: 'active', folderId: null},
  ];

  const allView = buildFolderMemberPickerView({
    projects,
    folderId: 'f-comp',
    folderNameById: folders,
    search: '',
    mode: 'all',
    fallbackLabel: 'Project',
    intlLocale: 'en',
  });

  assert.equal(allView.totalCount, 5);
  assert.equal(allView.selectedCount, 1);
  assert.equal(allView.unassignedCount, 3);
  assert.deepEqual(
    allView.items.map(i => i.label),
    ['Node', 'NodeOne', 'NodeTwo', 'Project', 'Router'],
  );
  assert.equal(allView.items[0].inThisFolder, true);
  assert.equal(allView.items[4].otherFolderName, 'Network');
  assert.equal(allView.addableMatching.length, 4);

  // Selected tab keeps global counts intact and shows only members of this folder
  const selectedView = buildFolderMemberPickerView({
    projects,
    folderId: 'f-comp',
    folderNameById: folders,
    search: '',
    mode: 'selected',
    fallbackLabel: 'Project',
    intlLocale: 'en',
  });
  assert.equal(selectedView.totalCount, 5);
  assert.equal(selectedView.selectedCount, 1);
  assert.deepEqual(
    selectedView.items.map(i => i.project.id),
    ['p-node'],
  );
  assert.deepEqual(selectedView.addableMatching, []);

  // Unassigned tab excludes projects in this folder and in other folders
  const unassignedView = buildFolderMemberPickerView({
    projects,
    folderId: 'f-comp',
    folderNameById: folders,
    search: '',
    mode: 'unassigned',
    fallbackLabel: 'Project',
    intlLocale: 'en',
  });
  assert.deepEqual(
    unassignedView.items.map(i => i.project.id),
    ['p-node1', 'p-node2', 'p-blank'],
  );

  // Search by project prefix narrows items and computes addableMatching for bulk add
  const nodeSearch = buildFolderMemberPickerView({
    projects,
    folderId: 'f-comp',
    folderNameById: folders,
    search: '  node ',
    mode: 'all',
    fallbackLabel: 'Project',
    intlLocale: 'en',
  });
  assert.deepEqual(
    nodeSearch.items.map(i => i.label),
    ['Node', 'NodeOne', 'NodeTwo'],
  );
  assert.deepEqual(
    nodeSearch.addableMatching.map(p => p.id),
    ['p-node1', 'p-node2'],
  );

  // Search also matches another folder's name so users can quickly move projects across folders
  const byOtherFolder = buildFolderMemberPickerView({
    projects,
    folderId: 'f-comp',
    folderNameById: folders,
    search: 'network',
    mode: 'all',
    fallbackLabel: 'Project',
    intlLocale: 'en',
  });
  assert.deepEqual(
    byOtherFolder.items.map(i => i.project.id),
    ['p-router'],
  );
});

test('project-folders.css beats global .modal label/input specificity and preserves RTL logical properties', () => {
  const css = fs.readFileSync(path.resolve('ui/project-folders.css'), 'utf8');

  // Modal container beats .modal in base.css (even when project-folders.css loads earlier via project-tree.tsx)
  assert.match(css, /\.modal\.project-folders-modal\s*\{[^}]*padding:\s*0;/s);
  assert.match(css, /\.modal\.project-folders-modal\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(css, /@media\s*\(max-width:\s*780px\)\s*\{\s*\.modal\.project-folders-modal\s*\{\s*padding:\s*0;/s);

  // Member rows explicitly override .modal label vertical column layout and 15px vertical margin
  assert.match(
    css,
    /\.modal\.project-folders-modal\s+label\.project-folder-member-row\s*\{[^}]*flex-direction:\s*row;[^}]*margin:\s*0;/s,
  );

  // Member checkbox beats .modal input { width: 100% } and does not conflict with theme.css ::after checkmark
  assert.match(
    css,
    /\.modal\.project-folders-modal\s+input\.project-folder-member-checkbox\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;/s,
  );
  assert.doesNotMatch(css, /project-folder-member-checkbox[^}]*::after/);

  // Search box uses logical properties for RTL mirroring
  assert.match(css, /inset-inline-start:\s*10px;/);
  assert.match(css, /inset-inline-end:\s*4px;/);
  assert.match(css, /padding-inline-start:\s*30px;/);
  assert.match(css, /padding-inline-end:\s*26px;/);
});

test('folder member picker i18n keys exist across all four locales without long dashes', () => {
  const catalogs = {en: enDialogs, ru: ruDialogs, ar: arDialogs, 'zh-CN': zhCNDialogs};
  const keys = [
    'folders.modalSubtitle',
    'folders.currentlyInFolder',
    'folders.filterProjectsPlaceholder',
    'folders.filterProjectsAria',
    'folders.clearFilterAria',
    'folders.filterGroupAria',
    'folders.filterAll',
    'folders.filterSelected',
    'folders.filterUnassigned',
    'folders.membersHint',
    'folders.addMatchingBtn',
    'folders.noAssignableProjects',
    'folders.noMatchingProjects',
    'folders.resetFilterBtn',
  ] as const;

  for (const [locale, catalog] of Object.entries(catalogs)) {
    for (const key of keys) {
      const val = catalog[key];
      assert.equal(typeof val, 'string', `${locale}.${key} must be a string`);
      assert.ok(val.trim().length > 0, `${locale}.${key} must be non-empty`);
      assert.doesNotMatch(val, /[\u2013\u2014]/, `${locale}.${key} must not contain em/en dashes`);
    }
    assert.ok(catalog['folders.filterProjectsAria'].includes('{name}'), `${locale} missing {name}`);
    assert.ok(catalog['folders.currentlyInFolder'].includes('{name}'), `${locale} missing {name}`);
    assert.ok(catalog['folders.addMatchingBtn'].includes('{count}'), `${locale} missing {count}`);
  }
});

test('LanguageSwitcher is removed from sidebar footer and placed in View section of chat actions menu', () => {
  const mainSrc = fs.readFileSync(path.resolve('ui/main.tsx'), 'utf8');
  const projectsSrc = fs.readFileSync(path.resolve('ui/projects.tsx'), 'utf8');
  const themeCss = fs.readFileSync(path.resolve('ui/theme.css'), 'utf8');

  const connMatch = mainSrc.match(/<div className="connection">[\s\S]*?<\/div>/);
  assert.ok(connMatch, 'sidebar .connection footer must exist in ui/main.tsx');
  assert.doesNotMatch(
    connMatch[0],
    /LanguageSwitcher/,
    'LanguageSwitcher must not render in the left sidebar footer',
  );

  const mainViewMatch = mainSrc.match(
    /<section className="chat-menu-section" aria-label=\{t\('main\.menuSectionView'\)\}>[\s\S]*?<\/section>/,
  );
  assert.ok(mainViewMatch, 'View section must exist in main .chat-actions-menu');
  assert.match(
    mainViewMatch[0],
    /<LanguageSwitcher\s+className="chat-menu-language"\s*\/>/,
    'LanguageSwitcher must render inside View section of main .chat-actions-menu',
  );

  const projViewMatch = projectsSrc.match(
    /<section className="chat-menu-section" aria-label=\{t\('projects\.sectionView'\)\}>[\s\S]*?<\/section>/,
  );
  assert.ok(projViewMatch, 'View section must exist in entity .chat-actions-menu');
  assert.match(
    projViewMatch[0],
    /<LanguageSwitcher\s+className="chat-menu-language"\s*\/>/,
    'LanguageSwitcher must render inside View section of entity .chat-actions-menu',
  );

  assert.match(themeCss, /\.chat-menu-content\s+\.i18n-switcher\.chat-menu-language\s*\{/);
});

test('sidebar tree uses unified arrow-inside-folder icon, compact status column, hover rename, and subline chips', () => {
  const treeSrc = fs.readFileSync(path.resolve('ui/project-tree.tsx'), 'utf8');
  const appearanceSrc = fs.readFileSync(path.resolve('ui/project-appearance.tsx'), 'utf8');
  const appearanceCss = fs.readFileSync(path.resolve('ui/project-appearance.css'), 'utf8');
  const indicatorSrc = fs.readFileSync(path.resolve('ui/activity-indicator.tsx'), 'utf8');
  const baseCss = fs.readFileSync(path.resolve('ui/base.css'), 'utf8');
  const foldersCss = fs.readFileSync(path.resolve('ui/project-folders.css'), 'utf8');

  // FolderDisclosureIcon supports empty (no arrow), collapsed, and expanded states
  assert.match(appearanceSrc, /export function FolderDisclosureIcon\(/);
  assert.match(appearanceSrc, /state !== "empty" &&[\s\S]*?folder-disclosure-arrow/);
  assert.match(appearanceSrc, /project-glyph-disclosure-badge/);

  // RTL mirroring and expanded rotation rules exist in project-appearance.css
  assert.match(appearanceCss, /\[dir="rtl"\]\s+\.folder-disclosure-icon\.state-collapsed\s+\.folder-disclosure-arrow/);
  assert.match(appearanceCss, /\.folder-disclosure-icon\.state-expanded\s+\.folder-disclosure-arrow/);

  // ProjectTree removes separate right-hand .project-disclosure span and uses FolderDisclosureIcon + project-disclosure-trigger
  assert.doesNotMatch(treeSrc, /className="project-disclosure"/);
  assert.match(treeSrc, /className="project-disclosure-trigger"/);
  assert.match(treeSrc, /<FolderDisclosureIcon state=\{folderIconState\} \/>/);
  assert.match(treeSrc, /disclosure="empty"/);
  assert.match(treeSrc, /className="entity-subline"/);
  assert.match(treeSrc, /has-subline-chips/);

  // ActivityDetailsButton marks counted indicators with has-count so idle buttons stay compact (24px)
  assert.match(indicatorSrc, /project-status-button'\s*\+\s*\(hasCount \? ' has-count' : ''\)/);
  assert.match(baseCss, /\.project-tree\s+\.project-status-button\s*\{[^}]*width:\s*var\(--project-status-icon\);/s);
  assert.match(baseCss, /\.project-tree\s+\.project-status-button\.has-count\s*\{/);

  // Folder rename pencil is hover/focus overlay rather than permanently occupying row width
  assert.match(foldersCss, /\.project-folder-actions\s*\{[^}]*position:\s*absolute;[^}]*opacity:\s*0;/s);
  assert.match(foldersCss, /summary\.project-folder-summary:hover\s+\.project-folder-actions/);
  assert.match(foldersCss, /summary\.project-folder-summary:focus-within\s+\.project-folder-actions/);
});
