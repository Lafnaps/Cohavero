import React, {useState} from 'react';
import {useI18n} from './i18n/index.ts';
import type {ProjectIdentity, HarnessApi, HarnessSelection} from './harness-data';
import {lazyPanel} from './lazy-panel';
import './harness-project.css';

const HarnessProjectDialog = lazyPanel(() => import('./harness-project').then((m) => ({default: m.HarnessProjectDialog})));

export function HarnessProjectButton({
  project,
  api,
  onSaved,
  selection,
}: {
  project: ProjectIdentity;
  api: HarnessApi;
  onSaved?: () => void;
  selection?: HarnessSelection;
}) {
  const {t} = useI18n();
  const [open, setOpen] = useState(false);
  const label = project.name?.trim() || project.id || t('projects.projectFallback');
  return (
    <>
      <button
        type="button"
        className="harness-project-button"
        aria-label={t('harness.projectBtnAria')}
        title={t('harness.projectBtnTitle', {name: label})}
        onClick={() => setOpen(true)}
      >
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </svg>
        <span>{label}</span>
      </button>
      {open && (
        <HarnessProjectDialog
          key={project.id}
          project={project}
          api={api}
          onSaved={onSaved}
          selection={selection}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
