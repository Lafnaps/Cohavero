import React, {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {isImeComposing, useI18n, type I18nContextValue} from './i18n/index.ts';
import {
  engineFilterLabels,
  harnessBaseUrl,
  type GlobalHarnessResponse,
  type HarnessApi,
  type HarnessEngine,
  type HarnessEngineFilter,
  type HarnessPolicy,
  type HarnessPreviewResponse,
  type HarnessRule,
  type HarnessScope,
  type HarnessSkill,
  type LaneHarnessResponse,
  type ProjectHarnessResponse,
  type SkillCompanionFileRead,
} from './harness-data';
import './harness-project.css';
import './harness-v2.css';

const ENGINES: readonly HarnessEngine[] = ['codex', 'claude', 'gemini'];
const ENGINE_NAMES: Record<HarnessEngine, string> = {codex: 'Codex', claude: 'Claude', gemini: 'Gemini'};
const scopeLabel = (scope: HarnessScope, t: I18nContextValue['t']) =>
  scope === 'global' ? t('harness.scope.global') : scope === 'project' ? t('harness.scope.project') : t('harness.scope.lane');

const errMsg = (error: unknown) => (error instanceof Error ? error.message : String(error));

function isExcluded(list: readonly string[] | undefined, scope: HarnessScope, key: string): boolean {
  if (!list) return false;
  return list.includes(`${scope}:${key}`) || list.includes(key);
}

function toggleQualifiedId(list: readonly string[], scope: HarnessScope, key: string, disable: boolean): string[] {
  const qualified = `${scope}:${key}`;
  const cleaned = list.filter((item) => item !== qualified && item !== key);
  if (disable) cleaned.push(qualified);
  return cleaned.sort();
}

function SharedKnowledge({data, saving, patchPolicy}: {
  data: ProjectHarnessResponse;
  saving: boolean;
  patchPolicy: (patch: Partial<HarnessPolicy>) => Promise<void>;
}) {
  const {t} = useI18n();
  const selected = data.policy.sharedKbTopics ?? [];
  const available = (data.availableSharedKbTopics ?? []).map(item => item.topic);
  const topics = [...new Set([...selected, ...available])];
  if (!topics.length) return null;
  return (
    <section className="hv2-section hv2-shared" aria-label={t('harness.sharedKnowledge')}>
      <div className="hv2-section-head"><h3>{t('harness.sharedKnowledge')}</h3></div>
      <div className="hv2-policy-grid">
        {topics.map(topic => {
          const checked = selected.includes(topic);
          const missing = !available.includes(topic);
          const duplicate = selected.some(s => s.toLowerCase() === topic.toLowerCase());
          return (
            <label key={topic} className="hv2-switch-row">
              <span>
                <bdi dir="ltr">{topic}</bdi>
                {missing && <span className="hv2-badge">{t('harness.topicMissing')}</span>}
                <small dir="ltr">KB/{topic}/INDEX.md</small>
              </span>
              <input type="checkbox" role="switch" checked={checked}
                disabled={saving || (!checked && (selected.length >= 16 || duplicate))}
                onChange={() => void patchPolicy({sharedKbTopics: checked
                  ? selected.filter(s => s !== topic) : [...selected, topic]})} />
            </label>
          );
        })}
      </div>
    </section>
  );
}

function EngineFilterPicker({
  value,
  onChange,
  disabled,
}: {
  value: HarnessEngineFilter;
  onChange: (next: HarnessEngineFilter) => void;
  disabled?: boolean;
}) {
  const {t} = useI18n();
  const isAll = value === 'all';
  const selected = isAll ? new Set<HarnessEngine>(ENGINES) : new Set<HarnessEngine>(value);

  function toggleAll() {
    onChange('all');
  }

  function toggleEngine(engine: HarnessEngine) {
    if (isAll) {
      // Switching from "all" by clicking one engine keeps just that engine? Better: uncheck that engine -> keep other 2.
      const next = ENGINES.filter((e) => e !== engine);
      onChange(next.length ? next : [engine]);
      return;
    }
    const next = new Set(selected);
    if (next.has(engine)) {
      if (next.size <= 1) return; // keep at least one engine selected
      next.delete(engine);
    } else {
      next.add(engine);
    }
    if (next.size === ENGINES.length) onChange('all');
    else onChange(ENGINES.filter((e) => next.has(e)));
  }

  return (
    <div className="hv2-engine-picker" role="group" aria-label={t('harness.enginesAria')}>
      <label className={`hv2-engine-chip${isAll ? ' active' : ''}`}>
        <input type="checkbox" checked={isAll} disabled={disabled} onChange={toggleAll} />
        <span>{t('harness.allEngines')}</span>
      </label>
      {ENGINES.map((engine) => {
        const active = !isAll && selected.has(engine);
        return (
          <label key={engine} className={`hv2-engine-chip${active ? ' active' : ''}`}>
            <input
              type="checkbox"
              checked={isAll || selected.has(engine)}
              disabled={disabled}
              onChange={() => toggleEngine(engine)}
            />
            <span>{ENGINE_NAMES[engine]}</span>
          </label>
        );
      })}
    </div>
  );
}

interface RuleDraft {
  isNew: boolean;
  id: string;
  title: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  applyToWorkers?: boolean;
  order: number;
  body: string;
  expectedHash?: string;
}

interface SkillDraft {
  isNew: boolean;
  name: string;
  description: string;
  enabled: boolean;
  engines: HarnessEngineFilter;
  locked: boolean;
  body: string;
  expectedHash?: string;
  files: HarnessSkill['files'];
}

export function HarnessScopeDialog({
  scope,
  projectId,
  entityId,
  title,
  conversationId,
  defaultEngine,
  api,
  onClose,
}: {
  scope: 'global' | 'lane';
  projectId?: string;
  entityId?: string;
  title?: string;
  conversationId?: string;
  defaultEngine?: HarnessEngine;
  api: HarnessApi;
  onClose: () => void;
}) {
  const {t} = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const composingRef = useRef(false);
  const headingId = useId();
  useEffect(() => {
    const box = dialog.current;
    if (!box) return;
    const prev = document.activeElement as HTMLElement | null;
    if (!box.open) box.showModal();
    return () => {
      if (box.open) box.close();
      prev?.focus?.();
    };
  }, []);

  const heading =
    scope === 'global'
      ? t('harness.globalDialogTitle')
      : t('harness.laneDialogTitle', {title: title || entityId || t('harness.scope.lane')});
  const subtitle =
    scope === 'global' ? t('harness.globalDialogSubtitle') : t('harness.laneDialogSubtitle');

  return (
    <dialog
      ref={dialog}
      className="harness-dialog"
      aria-labelledby={headingId}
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
          <h2 id={headingId}>{heading}</h2>
          <p>{subtitle}</p>
        </div>
        <button type="button" autoFocus onClick={onClose} aria-label={t('harness.closeDialogAria')}>
          ×
        </button>
      </header>
      <div className="harness-dialog-body">
        <HarnessScopePanel
          scope={scope}
          projectId={projectId}
          entityId={entityId}
          conversationId={conversationId}
          defaultEngine={defaultEngine}
          api={api}
        />
      </div>
    </dialog>
  );
}

export function HarnessScopePanel({
  scope,
  projectId,
  entityId,
  conversationId,
  defaultEngine,
  api,
}: {
  scope: HarnessScope;
  projectId?: string;
  entityId?: string;
  conversationId?: string;
  defaultEngine?: HarnessEngine;
  api: HarnessApi;
}) {
  const {fmt, t} = useI18n();
  const targetId = scope === 'project' ? projectId : scope === 'lane' ? entityId : undefined;
  const baseUrl = useMemo(() => harnessBaseUrl(scope, targetId), [scope, targetId]);

  const [subTab, setSubTab] = useState<'rules' | 'skills' | 'preview'>('rules');
  const [data, setData] = useState<GlobalHarnessResponse | ProjectHarnessResponse | LaneHarnessResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null);
  const [skillDraft, setSkillDraft] = useState<SkillDraft | null>(null);

  // Companion file editor state inside SkillDraft
  const [activeFilePath, setActiveFilePath] = useState<string>('');
  const [newFilePath, setNewFilePath] = useState<string>('references/guide.md');
  const [fileContent, setFileContent] = useState<string>('');
  const [fileHash, setFileHash] = useState<string | undefined>(undefined);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileCreating, setFileCreating] = useState(false);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const next = await api(baseUrl, {signal});
      if (!signal?.aborted) setData(next);
    } catch (e) {
      if (!signal?.aborted) setError(errMsg(e));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [api, baseUrl]);

  useEffect(() => {
    const abort = new AbortController();
    void loadData(abort.signal);
    return () => abort.abort();
  }, [loadData, reloadTick]);

  const refresh = useCallback(() => setReloadTick((n) => n + 1), []);

  async function patchPolicy(patch: Partial<HarnessPolicy>) {
    if (!data || data.scope === 'global' || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api(`${baseUrl}/policy`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({...patch, expectedHash: data.policy.hash}),
      });
      setNotice(t('harness.policySaved'));
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function quickToggleRule(rule: HarnessRule) {
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api(`${baseUrl}/rules/${encodeURIComponent(rule.id)}`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          title: rule.title,
          enabled: !rule.enabled,
          engines: rule.engines,
          locked: rule.locked, applyToWorkers: rule.applyToWorkers,
          order: rule.order,
          body: rule.body,
          expectedHash: rule.hash,
        }),
      });
      setNotice(t(!rule.enabled ? 'harness.ruleEnabled' : 'harness.ruleDisabled', {title: rule.title}));
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function saveRuleDraft(event: React.FormEvent) {
    event.preventDefault();
    if (!ruleDraft || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      if (ruleDraft.isNew) {
        await api(`${baseUrl}/rules`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            ...(ruleDraft.id.trim() ? {id: ruleDraft.id.trim()} : {}),
            title: ruleDraft.title.trim(),
            enabled: ruleDraft.enabled,
            engines: ruleDraft.engines,
            locked: ruleDraft.locked, applyToWorkers: ruleDraft.applyToWorkers,
            order: ruleDraft.order,
            body: ruleDraft.body,
          }),
        });
        setNotice(t('harness.ruleCreated', {title: ruleDraft.title.trim()}));
      } else {
        await api(`${baseUrl}/rules/${encodeURIComponent(ruleDraft.id)}`, {
          method: 'PUT',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            title: ruleDraft.title.trim(),
            enabled: ruleDraft.enabled,
            engines: ruleDraft.engines,
            locked: ruleDraft.locked, applyToWorkers: ruleDraft.applyToWorkers,
            order: ruleDraft.order,
            body: ruleDraft.body,
            expectedHash: ruleDraft.expectedHash,
          }),
        });
        setNotice(t('harness.ruleSaved', {title: ruleDraft.title.trim()}));
      }
      setRuleDraft(null);
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function removeRule(rule: HarnessRule) {
    if (saving || !window.confirm(t('harness.confirmDeleteRule', {title: rule.title, id: rule.id}))) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api(`${baseUrl}/rules/${encodeURIComponent(rule.id)}?expectedHash=${encodeURIComponent(rule.hash)}`, {
        method: 'DELETE',
      });
      if (ruleDraft?.id === rule.id) setRuleDraft(null);
      setNotice(t('harness.ruleDeleted', {title: rule.title}));
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function quickToggleSkill(skill: HarnessSkill) {
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api(`${baseUrl}/skills/${encodeURIComponent(skill.name)}`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          description: skill.description,
          enabled: !skill.enabled,
          engines: skill.engines,
          locked: skill.locked,
          body: skill.body,
          expectedHash: skill.hash,
        }),
      });
      setNotice(t(!skill.enabled ? 'harness.skillEnabled' : 'harness.skillDisabled', {name: skill.name}));
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function saveSkillDraft(event: React.FormEvent) {
    event.preventDefault();
    if (!skillDraft || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      if (skillDraft.isNew) {
        const res = await api(`${baseUrl}/skills`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            name: skillDraft.name.trim(),
            description: skillDraft.description.trim(),
            enabled: skillDraft.enabled,
            engines: skillDraft.engines,
            locked: skillDraft.locked,
            body: skillDraft.body,
          }),
        });
        setNotice(t('harness.skillCreated', {name: res.skill.name}));
      } else {
        await api(`${baseUrl}/skills/${encodeURIComponent(skillDraft.name)}`, {
          method: 'PUT',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            description: skillDraft.description.trim(),
            enabled: skillDraft.enabled,
            engines: skillDraft.engines,
            locked: skillDraft.locked,
            body: skillDraft.body,
            expectedHash: skillDraft.expectedHash,
          }),
        });
        setNotice(t('harness.skillSaved', {name: skillDraft.name}));
      }
      setSkillDraft(null);
      setActiveFilePath('');
      setFileCreating(false);
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function removeSkill(skill: HarnessSkill) {
    if (saving || !window.confirm(t('harness.confirmDeleteSkill', {name: skill.name}))) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await api(`${baseUrl}/skills/${encodeURIComponent(skill.name)}?expectedHash=${encodeURIComponent(skill.hash)}`, {
        method: 'DELETE',
      });
      if (skillDraft?.name === skill.name) {
        setSkillDraft(null);
        setActiveFilePath('');
      }
      setNotice(t('harness.skillDeleted', {name: skill.name}));
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  async function openCompanionFile(skillName: string, relativePath: string) {
    setFileBusy(true);
    setFileCreating(false);
    setError('');
    try {
      const res: SkillCompanionFileRead = await api(
        `${baseUrl}/skills/${encodeURIComponent(skillName)}/file?path=${encodeURIComponent(relativePath)}`,
      );
      setActiveFilePath(res.relativePath);
      setFileContent(res.content);
      setFileHash(res.hash);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setFileBusy(false);
    }
  }

  async function saveCompanionFile() {
    if (!skillDraft || skillDraft.isNew || fileBusy) return;
    const relPath = fileCreating ? newFilePath.trim() : activeFilePath;
    if (!relPath) return;
    if (!fileCreating && !fileHash) {
      setError(t('harness.fileHashMissing'));
      return;
    }
    setFileBusy(true);
    setError('');
    setNotice('');
    try {
      const saved: SkillCompanionFileRead = await api(`${baseUrl}/skills/${encodeURIComponent(skillDraft.name)}/file`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          path: relPath,
          content: fileContent,
          expectedHash: fileCreating ? 'sha256:absent' : fileHash,
        }),
      });
      setActiveFilePath(saved.relativePath);
      setFileHash(saved.hash);
      setFileCreating(false);
      setSkillDraft((prev) =>
        prev
          ? {
              ...prev,
              files: [
                ...prev.files.filter((f) => f.relativePath !== saved.relativePath),
                {relativePath: saved.relativePath, folder: saved.folder, bytes: saved.bytes, hash: saved.hash},
              ].sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
            }
          : prev,
      );
      setNotice(t('harness.fileSaved', {path: saved.relativePath}));
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setFileBusy(false);
    }
  }

  async function removeCompanionFile(skillName: string, relativePath: string) {
    if (fileBusy || !window.confirm(t('harness.confirmDeleteFile', {path: relativePath}))) return;
    setFileBusy(true);
    setError('');
    setNotice('');
    try {
      await api(
        `${baseUrl}/skills/${encodeURIComponent(skillName)}/file?path=${encodeURIComponent(relativePath)}${fileHash ? `&expectedHash=${encodeURIComponent(fileHash)}` : ''}`,
        {method: 'DELETE'},
      );
      setActiveFilePath('');
      setFileContent('');
      setFileHash(undefined);
      setSkillDraft((prev) =>
        prev ? {...prev, files: prev.files.filter((f) => f.relativePath !== relativePath)} : prev,
      );
      setNotice(t('harness.fileDeleted', {path: relativePath}));
      refresh();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setFileBusy(false);
    }
  }

  const ownRuleCount = data?.rules.length ?? 0;
  const ownSkillCount = data?.skills.length ?? 0;
  const inheritedRuleCount =
    data && data.scope === 'project'
      ? data.inheritedGlobal.rules.length
      : data && data.scope === 'lane'
        ? data.inheritedGlobal.rules.length + data.inheritedProject.rules.length
        : 0;
  const inheritedSkillCount =
    data && data.scope === 'project'
      ? data.inheritedGlobal.skills.length
      : data && data.scope === 'lane'
        ? data.inheritedGlobal.skills.length + data.inheritedProject.skills.length
        : 0;

  const rulesCountLabel = `${ownRuleCount}${inheritedRuleCount ? ` + ${inheritedRuleCount}` : ''}`;
  const skillsCountLabel = `${ownSkillCount}${inheritedSkillCount ? ` + ${inheritedSkillCount}` : ''}`;

  return (
    <div className="hv2-root">
      <div className="hv2-subtabs">
        <div className="hv2-subtab-buttons" role="group" aria-label={t('harness.sectionsAria')}>
          <button
            type="button"
            aria-pressed={subTab === 'rules'}
            onClick={() => setSubTab('rules')}
          >
            {t('harness.tabRules', {count: rulesCountLabel})}
          </button>
          <button
            type="button"
            aria-pressed={subTab === 'skills'}
            onClick={() => setSubTab('skills')}
          >
            {t('harness.tabSkills', {count: skillsCountLabel})}
          </button>
          {scope === 'lane' && (
            <button
              type="button"
              aria-pressed={subTab === 'preview'}
              onClick={() => setSubTab('preview')}
            >
              {t('harness.tabPreview')}
            </button>
          )}
        </div>
        {data?.storageDir && (
          <span className="hv2-storage-path" title={data.storageDir}>
            <code>{data.storageDir}</code>
          </span>
        )}
      </div>

      {error && (
        <div className="hv2-alert" role="alert">
          <span>{error}</span>
          <button type="button" onClick={refresh} disabled={loading}>
            {t('common.refresh')}
          </button>
        </div>
      )}
      {notice && (
        <div className="hv2-notice" role="status">
          {notice}
        </div>
      )}
      {data?.warnings?.map((w, idx) => (
        <div className="hv2-warn-banner" role="status" key={idx}>
          {w}
        </div>
      ))}

      {loading && !data && <p className="hv2-empty">{t('harness.loading')}</p>}

      {data && subTab === 'rules' && (
        <>
          {data.scope === 'project' && <SharedKnowledge data={data} saving={saving} patchPolicy={patchPolicy} />}
          {data.scope !== 'global' && (
            <section className="hv2-section" aria-label={t('harness.ruleInheritanceHeading')}>
              <div className="hv2-section-head">
                <h3>{t('harness.ruleInheritanceHeading')}</h3>
              </div>
              <div className="hv2-policy-grid">
                <label className="hv2-switch-row">
                  <span>
                    {t('harness.inheritGlobalRules')}
                    <small>{t('harness.inheritGlobalRulesHint')}</small>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={data.policy.inheritGlobalRules}
                    disabled={saving}
                    onChange={(e) => void patchPolicy({inheritGlobalRules: e.target.checked})}
                  />
                </label>
                {data.scope === 'lane' && (
                  <label className="hv2-switch-row">
                    <span>
                      {t('harness.inheritProjectRules')}
                      <small>{t('harness.inheritProjectRulesHint')}</small>
                    </span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={data.policy.inheritProjectRules ?? true}
                      disabled={saving}
                      onChange={(e) => void patchPolicy({inheritProjectRules: e.target.checked})}
                    />
                  </label>
                )}
              </div>

              {/* Inherited rules list */}
              {(() => {
                const inherited: Array<{rule: HarnessRule; upstreamDisabledReason?: string}> = [];
                if (data.scope === 'project') {
                  for (const r of data.inheritedGlobal.rules) inherited.push({rule: r});
                } else {
                  for (const r of data.inheritedGlobal.rules) {
                    let upstreamDisabledReason: string | undefined;
                    if (!r.locked) {
                      if (!data.inheritedProject.policy.inheritGlobalRules) {
                        upstreamDisabledReason = t('harness.upstreamInheritOff');
                      } else if (isExcluded(data.inheritedProject.policy.disabledRuleIds, 'global', r.id)) {
                        upstreamDisabledReason = t('harness.upstreamRuleOff');
                      }
                    }
                    inherited.push({rule: r, upstreamDisabledReason});
                  }
                  for (const r of data.inheritedProject.rules) inherited.push({rule: r});
                }
                if (inherited.length === 0) {
                  return <p className="hv2-empty">{t('harness.noInheritedRules')}</p>;
                }
                return (
                  <div className="hv2-list">
                    {inherited.map(({rule, upstreamDisabledReason}) => {
                      const bulkOff =
                        !rule.locked &&
                        ((rule.scope === 'global' && !data.policy.inheritGlobalRules) ||
                          (rule.scope === 'project' && data.scope === 'lane' && data.policy.inheritProjectRules === false));
                      const excludedHere = !rule.locked && isExcluded(data.policy.disabledRuleIds, rule.scope, rule.id);
                      const effectiveOn = rule.enabled && !upstreamDisabledReason && !bulkOff && !excludedHere;
                      return (
                        <article className={`hv2-card${effectiveOn ? '' : ' hv2-dimmed'}`} key={`${rule.scope}:${rule.id}`}>
                          <div className="hv2-card-top">
                            <div>
                              <div className="hv2-card-title">
                                <strong>{rule.title}</strong>
                                <span className="hv2-badge hv2-badge-scope">{scopeLabel(rule.scope, t)}</span>
                                {rule.applyToWorkers && <span className="hv2-badge">{t('harness.applyToWorkers')}</span>}
                                {rule.locked && <span className="hv2-badge hv2-badge-locked">{t('harness.mandatoryBadge')}</span>}
                                {!rule.enabled && <span className="hv2-badge hv2-badge-off">{t('harness.offInSource')}</span>}
                                {upstreamDisabledReason && <span className="hv2-badge hv2-badge-off">{upstreamDisabledReason}</span>}
                                {bulkOff && <span className="hv2-badge hv2-badge-off">{t('harness.offByInheritance')}</span>}
                              </div>
                              <div className="hv2-badges" style={{marginTop: 5}}>
                                {engineFilterLabels(rule.engines, t).map((lbl) => (
                                  <span className="hv2-badge" key={lbl}>
                                    {lbl}
                                  </span>
                                ))}
                                <span className="hv2-card-meta">id: {rule.id}</span>
                              </div>
                            </div>
                            <label className="hv2-inline-check" title={rule.locked ? t('harness.lockedCannotDisable') : ''}>
                              <input
                                type="checkbox"
                                role="switch"
                                checked={!excludedHere && !bulkOff}
                                disabled={saving || rule.locked || bulkOff || !rule.enabled || !!upstreamDisabledReason}
                                onChange={(e) => {
                                  const nextDisabled = toggleQualifiedId(
                                    data.policy.disabledRuleIds,
                                    rule.scope,
                                    rule.id,
                                    !e.target.checked,
                                  );
                                  void patchPolicy({disabledRuleIds: nextDisabled});
                                }}
                              />
                              <span>{rule.locked ? t('harness.mandatoryShort') : excludedHere || bulkOff ? t('harness.disabledShort') : t('harness.activeShort')}</span>
                            </label>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                );
              })()}
            </section>
          )}

          {/* Own rules */}
          <section className="hv2-section" aria-label={t('harness.ownRulesAria')}>
            <div className="hv2-section-head">
              <div>
                <h3>
                  {scope === 'global'
                    ? t('harness.globalRulesHeading')
                    : scope === 'project'
                      ? t('harness.projectRulesHeading')
                      : t('harness.laneRulesHeading')}
                </h3>
                <p className="hv2-section-desc">
                  {t('harness.ownRulesDesc')}
                </p>
              </div>
              <button
                type="button"
                className="hv2-btn-primary"
                disabled={saving}
                onClick={() =>
                  setRuleDraft({
                    isNew: true,
                    id: '',
                    title: '',
                    enabled: true,
                    engines: 'all',
                    locked: false,
                    order: 100,
                    body: '',
                  })
                }
              >
                {t('harness.newRuleBtn')}
              </button>
            </div>

            {ruleDraft && (
              <form className="hv2-editor" onSubmit={saveRuleDraft}>
                <h4>{ruleDraft.isNew ? t('harness.newRuleHeading') : t('harness.editRuleHeading', {id: ruleDraft.id})}</h4>
                <div className="hv2-editor-grid">
                  <label className="hv2-field">
                    {t('harness.titleRequired')}
                    <input
                      required
                      maxLength={160}
                      value={ruleDraft.title}
                      onChange={(e) => setRuleDraft({...ruleDraft, title: e.target.value})}
                      placeholder={t('harness.ruleTitlePlaceholder')}
                    />
                  </label>
                  <label className="hv2-field">
                    {t('harness.fileIdLabel')}
                    <input
                      value={ruleDraft.id}
                      disabled={!ruleDraft.isNew}
                      onChange={(e) => setRuleDraft({...ruleDraft, id: e.target.value})}
                      placeholder={t('harness.fileIdPlaceholder')}
                    />
                  </label>
                  <label className="hv2-field">
                    {t('harness.orderLabel')}
                    <input
                      type="number"
                      value={ruleDraft.order}
                      onChange={(e) => setRuleDraft({...ruleDraft, order: Number(e.target.value) || 0})}
                    />
                  </label>
                </div>

                <div className="hv2-field">
                  <span>{t('harness.applyToEngines')}</span>
                  <EngineFilterPicker
                    value={ruleDraft.engines}
                    disabled={saving}
                    onChange={(engines) => setRuleDraft({...ruleDraft, engines})}
                  />
                </div>

                <div className="hv2-checks-row">
                  <label className="hv2-inline-check">
                    <input
                      type="checkbox"
                      checked={ruleDraft.enabled}
                      onChange={(e) => setRuleDraft({...ruleDraft, enabled: e.target.checked})}
                    />
                    <span>{t('harness.enabledLabel')}</span>
                  </label>
                  {scope !== 'lane' && (
                    <>
                      <label className="hv2-inline-check">
                        <input type="checkbox" checked={!!ruleDraft.applyToWorkers}
                          onChange={(e) => setRuleDraft({...ruleDraft, applyToWorkers: e.target.checked})} />
                        <span>{t('harness.applyToWorkers')}</span>
                      </label>
                      <label className="hv2-inline-check">
                        <input type="checkbox" checked={ruleDraft.locked}
                          onChange={(e) => setRuleDraft({...ruleDraft, locked: e.target.checked})} />
                        <span>{t('harness.lockedRuleOption')}</span>
                      </label>
                    </>
                  )}
                </div>

                <label className="hv2-field">
                  {t('harness.ruleBodyLabel')}
                  <textarea
                    className="hv2-code-textarea"
                    value={ruleDraft.body}
                    onChange={(e) => setRuleDraft({...ruleDraft, body: e.target.value})}
                    placeholder={t('harness.ruleBodyPlaceholder')}
                  />
                </label>

                <div className="harness-actions">
                  <button type="submit" className="hv2-btn-primary" disabled={saving || !ruleDraft.title.trim()}>
                    {saving ? t('projects.saving') : t('harness.saveRuleBtn')}
                  </button>
                  <button type="button" disabled={saving} onClick={() => setRuleDraft(null)}>
                    {t('common.cancel')}
                  </button>
                </div>
              </form>
            )}

            {data.rules.length === 0 ? (
              <p className="hv2-empty">{t('harness.noOwnRules')}</p>
            ) : (
              <div className="hv2-list">
                {data.rules.map((rule) => (
                  <article className={`hv2-card${rule.enabled ? '' : ' hv2-dimmed'}`} key={rule.id}>
                    <div className="hv2-card-top">
                      <div>
                        <div className="hv2-card-title">
                          <strong>{rule.title}</strong>
                          {rule.applyToWorkers && <span className="hv2-badge">{t('harness.applyToWorkers')}</span>}
                          {rule.locked && <span className="hv2-badge hv2-badge-locked">{t('harness.mandatoryBadge')}</span>}
                          {!rule.enabled && <span className="hv2-badge hv2-badge-off">{t('harness.offBadge')}</span>}
                        </div>
                        <div className="hv2-badges" style={{marginTop: 5}}>
                          {engineFilterLabels(rule.engines, t).map((lbl) => (
                            <span className="hv2-badge" key={lbl}>
                              {lbl}
                            </span>
                          ))}
                          <span className="hv2-card-meta">
                            id: {rule.id} · order: {rule.order}
                          </span>
                        </div>
                      </div>
                      <div className="hv2-card-actions">
                        <button type="button" disabled={saving} onClick={() => void quickToggleRule(rule)}>
                          {rule.enabled ? t('harness.turnOff') : t('harness.turnOn')}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() =>
                            setRuleDraft({
                              isNew: false,
                              id: rule.id,
                              title: rule.title,
                              enabled: rule.enabled,
                              engines: rule.engines,
                              locked: rule.locked, applyToWorkers: rule.applyToWorkers,
                              order: rule.order,
                              body: rule.body,
                              expectedHash: rule.hash,
                            })
                          }
                        >
                          {t('harness.editBtn')}
                        </button>
                        <button
                          type="button"
                          className="hv2-btn-danger"
                          disabled={saving}
                          onClick={() => void removeRule(rule)}
                        >
                          {t('common.delete')}
                        </button>
                      </div>
                    </div>
                    {rule.body && <p className="hv2-card-preview">{rule.body}</p>}
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {data && subTab === 'skills' && (
        <>
          {data.scope !== 'global' && (
            <section className="hv2-section" aria-label={t('harness.skillInheritanceHeading')}>
              <div className="hv2-section-head">
                <h3>{t('harness.skillInheritanceHeading')}</h3>
              </div>
              <div className="hv2-policy-grid">
                <label className="hv2-switch-row">
                  <span>
                    {t('harness.inheritGlobalSkills')}
                    <small>{t('harness.inheritGlobalSkillsHint')}</small>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={data.policy.inheritGlobalSkills}
                    disabled={saving}
                    onChange={(e) => void patchPolicy({inheritGlobalSkills: e.target.checked})}
                  />
                </label>
                {data.scope === 'lane' && (
                  <label className="hv2-switch-row">
                    <span>
                      {t('harness.inheritProjectSkills')}
                      <small>{t('harness.inheritProjectSkillsHint')}</small>
                    </span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={data.policy.inheritProjectSkills ?? true}
                      disabled={saving}
                      onChange={(e) => void patchPolicy({inheritProjectSkills: e.target.checked})}
                    />
                  </label>
                )}
              </div>

              {(() => {
                const ownSkillNames = new Set(data.skills.filter((s) => s.enabled).map((s) => s.name));
                const inherited: Array<{skill: HarnessSkill; upstreamDisabledReason?: string}> = [];
                if (data.scope === 'project') {
                  for (const s of data.inheritedGlobal.skills) inherited.push({skill: s});
                } else {
                  for (const s of data.inheritedGlobal.skills) {
                    let upstreamDisabledReason: string | undefined;
                    if (!s.locked) {
                      if (!data.inheritedProject.policy.inheritGlobalSkills) {
                        upstreamDisabledReason = t('harness.upstreamInheritOff');
                      } else if (isExcluded(data.inheritedProject.policy.disabledSkillNames, 'global', s.name)) {
                        upstreamDisabledReason = t('harness.upstreamSkillOff');
                      }
                    }
                    inherited.push({skill: s, upstreamDisabledReason});
                  }
                  for (const s of data.inheritedProject.skills) inherited.push({skill: s});
                }
                if (inherited.length === 0) {
                  return <p className="hv2-empty">{t('harness.noInheritedSkills')}</p>;
                }
                return (
                  <div className="hv2-list">
                    {inherited.map(({skill, upstreamDisabledReason}) => {
                      const bulkOff =
                        !skill.locked &&
                        ((skill.scope === 'global' && !data.policy.inheritGlobalSkills) ||
                          (skill.scope === 'project' && data.scope === 'lane' && data.policy.inheritProjectSkills === false));
                      const excludedHere = !skill.locked && isExcluded(data.policy.disabledSkillNames, skill.scope, skill.name);
                      const shadowed = !skill.locked && ownSkillNames.has(skill.name);
                      const effectiveOn = skill.enabled && !upstreamDisabledReason && !bulkOff && !excludedHere && !shadowed;
                      return (
                        <article className={`hv2-card${effectiveOn ? '' : ' hv2-dimmed'}`} key={`${skill.scope}:${skill.name}`}>
                          <div className="hv2-card-top">
                            <div>
                              <div className="hv2-card-title">
                                <strong>{skill.name}</strong>
                                <span className="hv2-badge hv2-badge-scope">{scopeLabel(skill.scope, t)}</span>
                                {skill.locked && <span className="hv2-badge hv2-badge-locked">{t('harness.mandatoryBadge')}</span>}
                                {shadowed && <span className="hv2-badge hv2-badge-warn">{t('harness.overriddenBelow')}</span>}
                                {!skill.enabled && <span className="hv2-badge hv2-badge-off">{t('harness.offInSource')}</span>}
                                {upstreamDisabledReason && <span className="hv2-badge hv2-badge-off">{upstreamDisabledReason}</span>}
                                {bulkOff && <span className="hv2-badge hv2-badge-off">{t('harness.offByInheritance')}</span>}
                              </div>
                              <p className="hv2-card-preview" style={{marginTop: 4}}>
                                {skill.description}
                              </p>
                              <div className="hv2-badges" style={{marginTop: 5}}>
                                {engineFilterLabels(skill.engines, t).map((lbl) => (
                                  <span className="hv2-badge" key={lbl}>
                                    {lbl}
                                  </span>
                                ))}
                                {skill.files.length > 0 && (
                                  <span className="hv2-card-meta">{t('harness.filesCountMeta', {count: skill.files.length})}</span>
                                )}
                              </div>
                            </div>
                            <label className="hv2-inline-check">
                              <input
                                type="checkbox"
                                role="switch"
                                checked={!excludedHere && !bulkOff}
                                disabled={saving || skill.locked || bulkOff || !skill.enabled || !!upstreamDisabledReason}
                                onChange={(e) => {
                                  const nextDisabled = toggleQualifiedId(
                                    data.policy.disabledSkillNames,
                                    skill.scope,
                                    skill.name,
                                    !e.target.checked,
                                  );
                                  void patchPolicy({disabledSkillNames: nextDisabled});
                                }}
                              />
                              <span>{skill.locked ? t('harness.mandatoryShort') : excludedHere || bulkOff ? t('harness.disabledShort') : t('harness.activeShort')}</span>
                            </label>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                );
              })()}
            </section>
          )}

          {/* Own skills */}
          <section className="hv2-section" aria-label={t('harness.ownSkillsAria')}>
            <div className="hv2-section-head">
              <div>
                <h3>
                  {scope === 'global'
                    ? t('harness.globalSkillsHeading')
                    : scope === 'project'
                      ? t('harness.projectSkillsHeading')
                      : t('harness.laneSkillsHeading')}
                </h3>
                <p className="hv2-section-desc">
                  {t('harness.ownSkillsDescPre')}<code>&lt;name&gt;/SKILL.md</code>{t('harness.ownSkillsDescMid')}<code>scripts/</code>, <code>references/</code>, <code>assets/</code>{t('harness.ownSkillsDescEnd')}
                </p>
              </div>
              <button
                type="button"
                className="hv2-btn-primary"
                disabled={saving}
                onClick={() => {
                  setActiveFilePath('');
                  setFileCreating(false);
                  setSkillDraft({
                    isNew: true,
                    name: '',
                    description: '',
                    enabled: true,
                    engines: 'all',
                    locked: false,
                    body: t('harness.newSkillTemplate'),
                    files: [],
                  });
                }}
              >
                {t('harness.newSkillBtn')}
              </button>
            </div>

            {skillDraft && (
              <form className="hv2-editor" onSubmit={saveSkillDraft}>
                <h4>{skillDraft.isNew ? t('harness.newSkillHeading') : t('harness.editSkillHeading', {name: skillDraft.name})}</h4>
                <div className="hv2-editor-grid">
                  <label className="hv2-field">
                    {t('harness.skillNameLabel')}
                    <input
                      required
                      disabled={!skillDraft.isNew}
                      value={skillDraft.name}
                      onChange={(e) => setSkillDraft({...skillDraft, name: e.target.value.toLowerCase()})}
                      placeholder={t('harness.skillNamePlaceholder')}
                    />
                    <small>{t('harness.skillNameHint')}</small>
                  </label>
                </div>

                <label className="hv2-field">
                  {t('harness.skillDescLabel')}
                  <textarea
                    required
                    rows={2}
                    maxLength={1024}
                    value={skillDraft.description}
                    onChange={(e) => setSkillDraft({...skillDraft, description: e.target.value})}
                    placeholder={t('harness.skillDescPlaceholder')}
                  />
                  <small>{t('harness.skillDescHint')}</small>
                </label>

                <div className="hv2-field">
                  <span>{t('harness.applyToEngines')}</span>
                  <EngineFilterPicker
                    value={skillDraft.engines}
                    disabled={saving}
                    onChange={(engines) => setSkillDraft({...skillDraft, engines})}
                  />
                </div>

                <div className="hv2-checks-row">
                  <label className="hv2-inline-check">
                    <input
                      type="checkbox"
                      checked={skillDraft.enabled}
                      onChange={(e) => setSkillDraft({...skillDraft, enabled: e.target.checked})}
                    />
                    <span>{t('harness.enabledLabel')}</span>
                  </label>
                  {scope !== 'lane' && (
                    <label className="hv2-inline-check">
                      <input
                        type="checkbox"
                        checked={skillDraft.locked}
                        onChange={(e) => setSkillDraft({...skillDraft, locked: e.target.checked})}
                      />
                      <span>{t('harness.lockedSkillOption')}</span>
                    </label>
                  )}
                </div>

                <label className="hv2-field">
                  {t('harness.skillBodyLabel')}
                  <textarea
                    className="hv2-code-textarea"
                    value={skillDraft.body}
                    onChange={(e) => setSkillDraft({...skillDraft, body: e.target.value})}
                  />
                </label>

                {!skillDraft.isNew && (
                  <div className="hv2-files-box">
                    <div className="hv2-section-head">
                      <strong>{t('harness.companionFilesHeading')}</strong>
                      <button
                        type="button"
                        disabled={fileBusy}
                        onClick={() => {
                          setFileCreating(true);
                          setActiveFilePath('');
                          setFileContent('');
                          setFileHash(undefined);
                        }}
                      >
                        {t('harness.addFileBtn')}
                      </button>
                    </div>
                    {skillDraft.files.length > 0 ? (
                      <div className="hv2-file-list">
                        {skillDraft.files.map((f) => (
                          <button
                            type="button"
                            key={f.relativePath}
                            className={`hv2-file-chip${activeFilePath === f.relativePath ? ' active' : ''}`}
                            disabled={fileBusy}
                            onClick={() => void openCompanionFile(skillDraft.name, f.relativePath)}
                          >
                            <code>{f.relativePath}</code>
                            <small dir="ltr">{fmt.bytes(f.bytes)}</small>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <p className="hv2-empty">{t('harness.noCompanionFiles')}</p>
                    )}

                    {(fileCreating || activeFilePath) && (
                      <div style={{display: 'grid', gap: 8}}>
                        {fileCreating ? (
                          <label className="hv2-field">
                            {t('harness.relativePathLabel')}
                            <input
                              value={newFilePath}
                              onChange={(e) => setNewFilePath(e.target.value)}
                              placeholder="scripts/check.py"
                            />
                          </label>
                        ) : (
                          <div className="hv2-card-meta">
                            {t('harness.fileLabel')}<code>{activeFilePath}</code>
                          </div>
                        )}
                        <textarea
                          className="hv2-code-textarea"
                          style={{minHeight: 130}}
                          value={fileContent}
                          disabled={fileBusy}
                          onChange={(e) => setFileContent(e.target.value)}
                        />
                        <div className="harness-actions">
                          <button type="button" className="hv2-btn-primary" disabled={fileBusy} onClick={() => void saveCompanionFile()}>
                            {fileBusy ? t('projects.saving') : t('harness.saveFileBtn')}
                          </button>
                          {!fileCreating && activeFilePath && (
                            <button
                              type="button"
                              className="hv2-btn-danger"
                              disabled={fileBusy}
                              onClick={() => void removeCompanionFile(skillDraft.name, activeFilePath)}
                            >
                              {t('harness.deleteFileBtn')}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={fileBusy}
                            onClick={() => {
                              setFileCreating(false);
                              setActiveFilePath('');
                            }}
                          >
                            {t('harness.closeFileBtn')}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="harness-actions">
                  <button
                    type="submit"
                    className="hv2-btn-primary"
                    disabled={saving || !skillDraft.name.trim() || !skillDraft.description.trim()}
                  >
                    {saving ? t('projects.saving') : t('harness.saveSkillBtn')}
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setSkillDraft(null);
                      setActiveFilePath('');
                      setFileCreating(false);
                    }}
                  >
                    {t('common.cancel')}
                  </button>
                </div>
              </form>
            )}

            {data.skills.length === 0 ? (
              <p className="hv2-empty">{t('harness.noOwnSkills')}</p>
            ) : (
              <div className="hv2-list">
                {data.skills.map((skill) => (
                  <article className={`hv2-card${skill.enabled ? '' : ' hv2-dimmed'}`} key={skill.name}>
                    <div className="hv2-card-top">
                      <div>
                        <div className="hv2-card-title">
                          <strong>{skill.name}</strong>
                          {skill.locked && <span className="hv2-badge hv2-badge-locked">{t('harness.mandatoryBadge')}</span>}
                          {!skill.enabled && <span className="hv2-badge hv2-badge-off">{t('harness.offBadge')}</span>}
                        </div>
                        <p className="hv2-card-preview" style={{marginTop: 4}}>
                          {skill.description}
                        </p>
                        <div className="hv2-badges" style={{marginTop: 5}}>
                          {engineFilterLabels(skill.engines, t).map((lbl) => (
                            <span className="hv2-badge" key={lbl}>
                              {lbl}
                            </span>
                          ))}
                          <span className="hv2-card-meta">{t('harness.filesCountMeta', {count: skill.files.length})}</span>
                        </div>
                      </div>
                      <div className="hv2-card-actions">
                        <button type="button" disabled={saving} onClick={() => void quickToggleSkill(skill)}>
                          {skill.enabled ? t('harness.turnOff') : t('harness.turnOn')}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => {
                            setActiveFilePath('');
                            setFileCreating(false);
                            setSkillDraft({
                              isNew: false,
                              name: skill.name,
                              description: skill.description,
                              enabled: skill.enabled,
                              engines: skill.engines,
                              locked: skill.locked,
                              body: skill.body,
                              expectedHash: skill.hash,
                              files: skill.files,
                            });
                          }}
                        >
                          {t('harness.editBtn')}
                        </button>
                        <button
                          type="button"
                          className="hv2-btn-danger"
                          disabled={saving}
                          onClick={() => void removeSkill(skill)}
                        >
                          {t('common.delete')}
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {scope === 'lane' && entityId && subTab === 'preview' && (
        <LanePromptPreview
          entityId={entityId}
          conversationId={conversationId}
          initialEngine={defaultEngine || (data && data.scope === 'lane' ? data.defaultEngine : 'claude')}
          api={api}
        />
      )}
    </div>
  );
}

function LanePromptPreview({
  entityId,
  conversationId,
  initialEngine,
  api,
}: {
  entityId: string;
  conversationId?: string;
  initialEngine: HarnessEngine;
  api: HarnessApi;
}) {
  const {fmt, t} = useI18n();
  const [engine, setEngine] = useState<HarnessEngine>(initialEngine);
  const [preview, setPreview] = useState<HarnessPreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError('');
    const qs = new URLSearchParams({engine});
    if (conversationId) qs.set('conversationId', conversationId);
    api(`/harness/entities/${encodeURIComponent(entityId)}/preview?${qs}`, {signal: abort.signal})
      .then((next: HarnessPreviewResponse) => {
        if (!abort.signal.aborted) setPreview(next);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(errMsg(e));
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [api, entityId, conversationId, engine, tick]);

  async function copyFull() {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview.fullPromptText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  }

  return (
    <div className="hv2-root" aria-label={t('harness.previewAria')}>
      <div className="hv2-preview-bar">
        <div className="hv2-engine-seg" role="group" aria-label={t('harness.previewEngineAria')}>
          {ENGINES.map((e) => (
            <button key={e} type="button" aria-pressed={engine === e} onClick={() => setEngine(e)}>
              {ENGINE_NAMES[e]}
            </button>
          ))}
        </div>
        <div className="harness-actions">
          <button type="button" disabled={loading || !preview} onClick={() => void copyFull()}>
            {copied ? t('common.copied') : t('harness.copyPromptBtn')}
          </button>
          <button type="button" disabled={loading} onClick={() => setTick((n) => n + 1)}>
            {t('common.refresh')}
          </button>
        </div>
      </div>

      {error && (
        <div className="hv2-alert" role="alert">
          <span>{error}</span>
        </div>
      )}
      {loading && !preview && <p className="hv2-empty">{t('harness.buildingPreview')}</p>}

      {preview && (
        <>
          <div className="hv2-budget-card">
            <div className="hv2-budget-stats">
              <strong>{t('harness.budgetHeading', {engine: ENGINE_NAMES[preview.engine]})}</strong>
              <span
                className={`hv2-badge ${
                  preview.budget.level === 'high'
                    ? 'hv2-badge-high'
                    : preview.budget.level === 'warn'
                      ? 'hv2-badge-warn'
                      : 'hv2-badge-ok'
                }`}
              >
                {preview.budget.level === 'high' ? t('harness.budgetHigh') : preview.budget.level === 'warn' ? t('harness.budgetWarn') : t('harness.budgetOk')}
              </span>
              <span>
                {t('harness.budgetHarnessLabel')}<strong dir="ltr">{fmt.number(preview.budget.harnessChars)}</strong>{t('harness.charsUnit')}
                <span dir="ltr">{fmt.number(preview.budget.harnessApproxTokens)}</span>{t('harness.tokensUnit')}
              </span>
              <span className="hv2-card-meta">
                {t('harness.budgetTotalLabel')}<span dir="ltr">{fmt.number(preview.budget.totalChars)}</span>{t('harness.charsUnit')}
                <span dir="ltr">{fmt.number(preview.budget.totalApproxTokens)}</span>{t('harness.tokensUnit')}
              </span>
            </div>
            {preview.sharedKnowledgeIndex && (
              <div className="hv2-shared-summary">
                {t('harness.sharedSummary', {
                  topics: fmt.number(preview.sharedKnowledgeIndex.topics.filter(topic => !topic.missing).length),
                  chars: fmt.number(preview.sharedKnowledgeIndex.totalChars),
                })}
                {preview.sharedKnowledgeIndex.truncated && <span className="hv2-badge">{t('harness.sharedClipped')}</span>}
              </div>
            )}
            {preview.appliedHash && (
              <div className="hv2-card-meta">
                {t('harness.sessionStatusPrefix')}
                {preview.appliedHash === preview.appendHash ? (
                  <span className="hv2-badge hv2-badge-ok">{t('harness.appliedInSession')}</span>
                ) : (
                  <span className="hv2-badge hv2-badge-warn">{t('harness.appliesNextTurn')}</span>
                )}
              </div>
            )}
            {preview.budget.warning && <div className="hv2-warn-banner">{preview.budget.warning}</div>}
          </div>

          <section className="hv2-section">
            <h3>{t('harness.compositionHeading', {engine: ENGINE_NAMES[preview.engine]})}</h3>
            <div className="hv2-badges">
              <span className="hv2-badge hv2-badge-ok">
                {t('harness.activeRulesCount', {count: preview.rules.filter((r) => r.status === 'active').length})}
              </span>
              <span className="hv2-badge hv2-badge-ok">
                {t('harness.activeSkillsCount', {count: preview.skills.filter((s) => s.status === 'active').length})}
              </span>
              <span className="hv2-badge hv2-badge-off">
                {t('harness.excludedCount', {count: preview.rules.filter((r) => r.status !== 'active').length + preview.skills.filter((s) => s.status !== 'active').length})}
              </span>
            </div>
            {(preview.rules.length > 0 || preview.skills.length > 0) && (
              <details>
                <summary>{t('harness.breakdownSummary')}</summary>
                <ul className="hv2-native-list" style={{marginTop: 8}}>
                  {preview.rules.map((item) => (
                    <li key={`r:${item.qualifiedId}`}>
                      <strong>[{t('harness.ruleTag')} · {scopeLabel(item.rule.scope, t)}] {item.rule.title}</strong>:{' '}
                      {item.status === 'active' ? t('harness.activeShort') : item.reason || item.status}
                    </li>
                  ))}
                  {preview.skills.map((item) => (
                    <li key={`s:${item.qualifiedName}`}>
                      <strong>[{t('harness.skillTag')} · {scopeLabel(item.skill.scope, t)}] {item.skill.name}</strong>:{' '}
                      {item.status === 'active' ? t('harness.activeShort') : item.reason || item.status}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>

          <section className="hv2-section">
            <h3>{t('harness.appendBlockHeading')}</h3>
            {preview.appendText ? (
              <pre className="hv2-prompt-pre">{preview.appendText}</pre>
            ) : (
              <p className="hv2-empty">{t('harness.noActiveAppend')}</p>
            )}
            <details>
              <summary>{t('harness.layer0Summary')}</summary>
              <pre className="hv2-prompt-pre" style={{marginTop: 8}}>
                {preview.layer0Text}
              </pre>
            </details>
          </section>

          <section className="hv2-section" aria-label={t('harness.nativeFilesAria')}>
            <h3>{t('harness.nativeFilesHeading', {engine: ENGINE_NAMES[preview.engine]})}</h3>
            <p className="hv2-section-desc">
              {t('harness.nativeFilesDescPre')}<code>AGENTS.md</code>, <code>CLAUDE.md</code>, <code>GEMINI.md</code>{t('harness.nativeFilesDescEnd')}
            </p>
            {preview.nativeDiskFiles.length === 0 ? (
              <p className="hv2-empty">{t('harness.noNativeFiles', {engine: ENGINE_NAMES[preview.engine]})}</p>
            ) : (
              <ul className="hv2-native-list">
                {preview.nativeDiskFiles.map((item) => (
                  <li key={item.path}>
                    <code>{item.path}</code>{' '}
                    <span className="hv2-badge">{item.kind === 'instructions' ? t('harness.kindInstructions') : item.kind === 'rule' ? t('harness.kindRule') : t('harness.kindSkill')}</span>{' '}
                    <span className="hv2-card-meta">
                      ({item.scope === 'profile' ? t('progress.scopeProfile') : t('progress.scopeWorkdir')}, <span dir="ltr">{fmt.bytes(item.bytes)}</span>)
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
