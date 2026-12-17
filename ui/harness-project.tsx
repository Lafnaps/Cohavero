import React, {useEffect, useId, useRef, useState} from 'react';
import {isImeComposing, useI18n} from './i18n/index.ts';
import {projectUuid, type HarnessApi, type HarnessSelection, type ProjectIdentity, type ProjectProperties} from './harness-data';
import {HarnessScopePanel} from './harness-v2';
import './harness-project.css';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export {HarnessProjectButton} from './harness-project-button';

export function HarnessProjectDialog({
  project,
  api,
  onSaved,
  onClose,
}: {
  project: ProjectIdentity;
  api: HarnessApi;
  onSaved?: () => void;
  onClose: () => void;
  selection?: HarnessSelection;
}) {
  const {t} = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const composingRef = useRef(false);
  const title = useId();
  const [tab, setTab] = useState<'properties' | 'harness'>('properties');
  const id = projectUuid(project);

  useEffect(() => {
    const box = dialog.current!;
    const previous = document.activeElement as HTMLElement | null;
    if (!box.open) box.showModal();
    return () => {
      if (box.open) box.close();
      previous?.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialog}
      className="harness-dialog"
      aria-labelledby={title}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && (composingRef.current || isImeComposing(event))) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (composingRef.current) return;
        onClose();
      }}
    >
      <header>
        <div>
          <h2 id={title}>{project.name || project.id}</h2>
          <p>{t('harness.projectDialogSubtitle')}</p>
        </div>
        <button type="button" autoFocus onClick={onClose} aria-label={t('harness.closeProjectPropsAria')}>
          ×
        </button>
      </header>
      <nav aria-label={t('harness.projectSectionNavAria')}>
        <button type="button" aria-pressed={tab === 'properties'} onClick={() => setTab('properties')}>
          {t('harness.tabProperties')}
        </button>
        <button type="button" aria-pressed={tab === 'harness'} onClick={() => setTab('harness')}>
          {t('harness.tabRulesAndSkills')}
        </button>
      </nav>
      <div className="harness-dialog-body">
        {!id ? (
          <p role="status">{t('harness.uuidUnconfirmed')}</p>
        ) : tab === 'properties' ? (
          <ProjectPropertiesForm projectId={id} api={api} onSaved={onSaved} />
        ) : (
          <HarnessScopePanel scope="project" projectId={id} api={api} />
        )}
      </div>
    </dialog>
  );
}

function ProjectPropertiesForm({projectId, api, onSaved}: {projectId: string; api: HarnessApi; onSaved?: () => void}) {
  const {t} = useI18n();
  const [value, setValue] = useState<ProjectProperties | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    setBusy(true);
    setError('');
    setNotice('');
    api(`/projects/${encodeURIComponent(projectId)}/properties`, {signal: abort.signal})
      .then((read: ProjectProperties) => {
        if (abort.signal.aborted) return;
        if (read.status === 'known' && read.manifest.projectId !== projectId) {
          throw new Error(t('harness.uuidMismatch'));
        }
        setValue(read);
        setConflict(false);
        if (read.status === 'known') {
          setName(read.manifest.name);
          setDescription(read.manifest.description);
        }
      })
      .catch((error) => {
        if (!abort.signal.aborted) setError(errorText(error));
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false);
      });
    return () => abort.abort();
  }, [api, projectId, reload]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || value?.status !== 'known' || conflict) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next: ProjectProperties = await api(`/projects/${encodeURIComponent(projectId)}/properties`, {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: name.trim(),
          description,
          expectedRevision: value.manifest.revision,
          expectedSourceHash: value.sourceHash,
        }),
      });
      if (next.status !== 'known' || next.manifest.projectId !== projectId) {
        throw new Error(t('harness.saveNotConfirmed'));
      }
      setValue(next);
      setName(next.manifest.name);
      setDescription(next.manifest.description);
      setNotice(t('harness.propsSaved'));
      onSaved?.();
    } catch (error) {
      setConflict(true);
      setError(t('harness.propsConflictSuffix', {error: errorText(error)}));
    } finally {
      setBusy(false);
    }
  }

  const dirty = value?.status === 'known' && (name.trim() !== value.manifest.name || description !== value.manifest.description);
  const manifestStatusLabel = (status: 'missing' | 'invalid' | 'unavailable' | 'conflict') =>
    status === 'missing'
      ? t('harness.manifest.missing')
      : status === 'invalid'
        ? t('harness.manifest.invalid')
        : status === 'unavailable'
          ? t('harness.manifest.unavailable')
          : t('harness.manifest.conflict');
  return (
    <section aria-label={t('harness.propsSectionAria')} aria-busy={busy}>
      <p className="harness-id">
        UUID: <code>{projectId}</code>
      </p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {busy && !value && <p role="status">{t('harness.loadingProps')}</p>}
      {value?.status === 'known' ? (
        <form onSubmit={save} className="harness-properties">
          <label>
            {t('projects.fieldConnLabel')}
            <input
              aria-label={t('projects.fieldConnLabel')}
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={200}
              required
              disabled={busy}
            />
          </label>
          <label>
            {t('harness.descriptionLabel')}
            <textarea
              aria-label={t('harness.descriptionLabel')}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              rows={4}
              maxLength={8000}
              disabled={busy}
            />
          </label>
          <p className="muted">
            {t('harness.revisionLabel', {rev: value.manifest.revision})}<code>{value.sourcePath}</code>
          </p>
          <details>
            <summary>{t('harness.sourceHashSummary')}</summary>
            <code>{value.sourceHash}</code>
          </details>
          <div className="harness-actions">
            <button type="submit" disabled={busy || conflict || !dirty || !name.trim()}>
              {t('harness.savePropsBtn')}
            </button>
            <button type="button" disabled={busy} onClick={() => setReload((n) => n + 1)}>
              {conflict ? t('harness.loadCurrentVersion') : t('harness.reloadProps')}
            </button>
          </div>
        </form>
      ) : (
        value && (
          <>
            <p role="status">
              {manifestStatusLabel(value.status)}{' '}
              {value.reason}
            </p>
            <p>
              <code>{value.sourcePath}</code>
            </p>
          </>
        )
      )}
      {value?.status !== 'known' && !busy && (
        <button type="button" onClick={() => setReload((n) => n + 1)}>
          {t('harness.retryLoadProps')}
        </button>
      )}
    </section>
  );
}
