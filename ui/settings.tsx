import {GeminiSettings} from './gemini-settings';
import { CapacityBadge } from "./capacity";
import React, { useEffect, useRef, useState } from "react";
import {effortLevels} from "../src/effort";
import {HelpButton} from './help';
import {CodexSpeedSetting} from './codex-speed';
import './settings-compact.css';
import {currentSessionForChat} from './current-session-state';
import {nativeBranchChoices,modelChoiceBinding,branchChoiceAllowed,accountResumeInput,type NativeBranchContinuation,type NativeBranchStrategy} from './native-branch-choice';
import {disambiguateModelOptionLabels, formatModelOptionLabel} from './model-picker-options';
import {subscribeTopic} from './resource-refresh';
import {LanguageSwitcher, isImeComposing, useI18n} from './i18n/index.ts';

type SettingsTab = 'model' | 'accounts' | 'chat';
function tabForSection(section: string): SettingsTab {
  if (section === 'accounts') return 'accounts';
  if (section === 'chat' || section === 'history') return 'chat';
  return 'model';
}

function EmergencyRunBox({ chatId, get }: { chatId: string; get: (url: string) => Promise<any> }) {
  const { t } = useI18n();
  const [info, setInfo] = useState<{ command: string; note: string; nativeId: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState('');

  async function load() {
    setLoading(true);
    setErr('');
    try {
      const res = await get(`/conversations/${chatId}/emergency-run`);
      setInfo(res);
    } catch (e: any) {
      setErr(e?.message || t('settings.emergencyRunError'));
    } finally {
      setLoading(false);
    }
  }

  async function copy() {
    if (!info?.command) return;
    try {
      await navigator.clipboard.writeText(info.command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  }

  return (
    <div className="settings-maintenance-card" style={{ marginTop: 12 }}>
      <div className="setting-operation">
        <div>
          <strong>{t('settings.emergencyRunTitle')}</strong>
          <small>{t('settings.emergencyRunDesc')}</small>
        </div>
        {!info && (
          <button type="button" className="settings-apply-btn" disabled={loading} onClick={() => void load()}>
            {loading ? t('common.loading') : t('settings.emergencyRunShow')}
          </button>
        )}
      </div>
      {err && <small role="alert" style={{ color: 'var(--danger, #c43)' }}>{err}</small>}
      {info && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <code dir="ltr" style={{ display: 'block', padding: '6px 8px', fontSize: 12, wordBreak: 'break-all', background: 'var(--bg-soft, rgba(127,127,127,.12))', borderRadius: 6 }}>
            {info.command}
          </code>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <small>{info.note}</small>
            <button type="button" className="settings-apply-btn" onClick={() => void copy()}>
              {copied ? t('common.copied') : t('common.copy')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function Settings({ chat, projectName = '', profiles, settingsView, geminiSettings, initialSection = 'model', get, post, onClose, onSavedSettings }: any) {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => tabForSection(initialSection));
  const current=currentSessionForChat(chat);
  const lifecycleBlocked=!current || current.identity.conversationId!==chat.id || current.execution.state==='unknown';
  const [quotaMode, setQuotaMode] = useState(chat.quotaMode || "pool");
  const [quotaReserve, setQuotaReserve] = useState(chat.quotaReserve !== false);
  const [pool, setPool] = useState<string[]>(chat.pool);
  const [title, setTitle] = useState(chat.title);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [branch,setBranch]=useState<{request:any;binding:string;selection:string;targets:NativeBranchContinuation[]}|null>(null);
  const branchRef=useRef<HTMLElement>(null);
  const [accountSelection,setAccountSelection]=useState<any>(null);
  const [resumeInput,setResumeInput]=useState(false);
  const pending = useRef(false);
  const policy = (c: any) => ({engine:c.engine,profile:c.profile,nativeId:c.nativeId,
    pool:c.pool,quotaMode:c.quotaMode || 'pool',quotaReserve:c.quotaReserve !== false});
  const [saved, setSaved] = useState(() => policy(chat));
  const [saveResult, setSaveResult] = useState({kind:'',text:''});
  const resultRef = useRef<HTMLDivElement>(null);
  const [model, setModel] = useState(chat.model || "");
  const [modelProfile, setModelProfile] = useState(chat.profile);
  const [effort, setEffort] = useState(chat.effort || "medium");
  const [liveModels, setLiveModels] = useState<any[]>([]);
  const [liveCatalogLocal, setLiveCatalogLocal] = useState(false);
  const [catalogRev, setCatalogRev] = useState(0);
  useEffect(() => subscribeTopic(['model_catalog'], () => setCatalogRev((n) => n + 1)), []);
  const selectedProfileObj = profiles.find((p: any) => p.id === modelProfile);
  const isLocalProfile = !!selectedProfileObj?.local || liveCatalogLocal;
  const selectedLiveModel = liveModels.find((m: any) => m.id === (model || chat.model)) || null;
  const availableEfforts: string[] = selectedLiveModel
    ? Array.isArray(selectedLiveModel.efforts) ? selectedLiveModel.efforts : []
    : isLocalProfile
      ? []
      : effortLevels(chat.engine);
  const modelChanged = model !== chat.model || modelProfile !== chat.profile;
  const sameProfileModelOnly = modelChanged && modelProfile === chat.profile && !resumeInput;
  const selection=JSON.stringify([modelProfile,model]);
  const canChooseBranch=(strategy:NativeBranchStrategy)=>!!branch&&branch.selection===selection&&
    branchChoiceAllowed(chat,branch.binding,strategy,branch.request.resumeInputId,accountSelection);
  const resumableInputId=accountResumeInput(chat,accountSelection),resumeAvailable=!!resumableInputId;
  useEffect(()=>{if(branch){branchRef.current?.scrollIntoView({block:'start'});branchRef.current?.focus({preventScroll:true});}},[branch]);
  useEffect(()=>{
    let active=true;setAccountSelection(null);setResumeInput(false);
    if(chat.engine!=='gemini')void get('/conversations/'+chat.id+'/account-selection').then((value:any)=>{if(active)setAccountSelection(value);}).catch(()=>{});
    return()=>{active=false;};
  },[chat.id,current?.controlRevision,chat.engine,get]);
  useEffect(()=>{
    let active=true;
    if(chat.id) {
      void get(`/conversations/${chat.id}/model-catalog?profile=${encodeURIComponent(modelProfile)}`)
        .then((res:any)=>{
          if(!active) return;
          if(Array.isArray(res?.catalog?.models)) setLiveModels(res.catalog.models);
          setLiveCatalogLocal(!!res?.catalog?.local);
        })
        .catch(()=>{});
    }
    return()=>{active=false;};
  },[chat.id,modelProfile,get,catalogRev]);

  const settingsChanged =
    quotaMode !== saved.quotaMode || quotaReserve !== saved.quotaReserve ||
    [...pool].sort().join('\0') !== [...saved.pool].sort().join('\0');
  const allowedProfiles = profiles.filter((p: any) => p.engine === chat.engine && p.hasLogin &&
    p.provider === profiles.find((x: any) => x.id === chat.profile)?.provider);
  useEffect(() => {
    setActiveTab(tabForSection(initialSection));
    const field = document.querySelector<HTMLElement>(`.chat-inspector [data-setting-section="${initialSection}"] select`);
    field?.focus({preventScroll:true});
    field?.scrollIntoView({block:'nearest'});
  }, [initialSection]);
  async function settingPost(url: string, value: any) {
    if (pending.current) throw Error(t('settings.waitSaving'));
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      return await post(url, value);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function appliedSetting() {
    if (settingsChanged) {
      setSaveResult({kind:'saved',text:t('settings.appliedWithUnsaved')});
    } else onClose();
  }
  async function act(name: string, value: any = {}) {
    if (pending.current) return;
    if(name==='switch-profile'){name='model';value={...value,model:chat.model};}
    if(['model','profile','switch-profile'].includes(name)){
      if(lifecycleBlocked){setError(t('settings.switchBlockedLifecycle'));return;}
      if(!window.confirm(t('settings.confirmSwitchModel')))return;
    }
    const request={...value,
      ...(name==='model'&&resumeInput&&resumeAvailable?{resumeInputId:resumableInputId}:{})};
    const binding=modelChoiceBinding(chat);
    setBranch(null);
    try {
      await settingPost("/conversations/" + chat.id + "/" + name, request);
      appliedSetting();
    } catch (e: any) {
      const targets=name==='model'&&e.code==='NATIVE_BRANCH_CONFLICT'?nativeBranchChoices(e,request.profile,request.resumeInputId):[];
      if(targets.length)setBranch({request,binding,selection,targets});
      else setError(e.message);
    }
  }
  async function chooseBranch(strategy:NativeBranchStrategy){
    const target=branch?.targets.find(item=>item.strategy===strategy);
    if(pending.current||!branch||!target||!canChooseBranch(strategy))return;
    const choice=branch;setBranch(null);
    try{
      await settingPost('/conversations/'+chat.id+'/model',{...choice.request,nativeBranchChoice:{strategy,fingerprint:target.fingerprint}});
      appliedSetting();
    }catch(e:any){setError(t('settings.branchNoAutoRetry',{message:String(e.message || e)}));}
  }
  function close() {
    if (pending.current) return;
    if (settingsChanged && !window.confirm(t('settings.confirmCloseUnsaved'))) return;
    onClose();
  }
  useEffect(() => { if (saveResult.text) resultRef.current?.scrollIntoView({block:'nearest'}); }, [saveResult]);
  async function saveSettings(checkOnly = false) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setSaveResult({kind:'',text:''});
    try {
      let value: any;
      if (checkOnly) value = policy((await get('/conversations/'+chat.id+'?view=chat')).conversation);
      else {
        const changes: any = {previous:saved};
        if (pool.join('\0') !== saved.pool.join('\0')) changes.pool = pool;
        if (quotaMode !== saved.quotaMode) changes.quotaMode = quotaMode;
        if (quotaReserve !== saved.quotaReserve) changes.quotaReserve = quotaReserve;
        const response = await post('/conversations/'+chat.id+'/settings', changes);
        if (response?.ok !== true || response.applies !== 'future_policy') throw Error(t('settings.saveUnconfirmed'));
        value = response.settings;
      }
      if (!value || !Array.isArray(value.pool) || !value.pool.every((p:any)=>typeof p==='string') ||
          !['pool','fixed'].includes(value.quotaMode) || typeof value.quotaReserve!=='boolean' ||
          ['engine','profile','nativeId'].some(key=>value[key]!==saved[key as keyof typeof saved]))
        throw Error(t('settings.sessionOrFormatChanged'));
      const normalizedSaved = policy(value);
      setSaved(normalizedSaved);
      onSavedSettings?.(value);
      // Readback retains the owner's edits, while untouched controls adopt the
      // fresh server policy rather than becoming accidental edits on retry.
      const nextPool = checkOnly && pool.slice().sort().join('\0')!==saved.pool.slice().sort().join('\0') ? pool : normalizedSaved.pool;
      const nextMode = checkOnly && quotaMode!==saved.quotaMode ? quotaMode : normalizedSaved.quotaMode;
      const nextReserve = checkOnly && quotaReserve!==saved.quotaReserve ? quotaReserve : normalizedSaved.quotaReserve;
      setPool(nextPool);setQuotaMode(nextMode);setQuotaReserve(nextReserve);
      const matches = normalizedSaved.pool.slice().sort().join('\0')===nextPool.slice().sort().join('\0') && normalizedSaved.quotaMode===nextMode &&
        normalizedSaved.quotaReserve===nextReserve;
      setSaveResult({kind:'saved',text:checkOnly && !matches
        ? t('settings.readbackDiffers')
        : t('settings.policySaved')});
    } catch (e:any) {
      setSaveResult({kind:'error',text:t('settings.saveErrorSuffix',{message:String(e.message || e)})});
    } finally {pending.current = false;setBusy(false);}
  }
  useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape" && !isImeComposing(e)) close(); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  });
  const summaryRows = ([
    {
      key: 'model',
      label: t('settings.model'),
      currentText: settingsView?.current?.model?.text || chat.model || t('settings.defaultValue'),
      currentTitle: settingsView?.current?.model?.title || chat.model || '',
      nextText: settingsView?.next?.model?.text || (model || chat.model || t('settings.defaultValue')),
      nextTitle: settingsView?.next?.model?.title || model || '',
    },
    ...(availableEfforts.length > 0 ? [{
      key: 'effort',
      label: t('settings.effort'),
      currentText: settingsView?.current?.effort?.text || chat.effort || 'medium',
      currentTitle: settingsView?.current?.effort?.title || chat.effort || '',
      nextText: settingsView?.next?.effort?.text || effort || 'medium',
      nextTitle: settingsView?.next?.effort?.title || effort || '',
    }] : []),
    ...(chat.engine === 'codex' && !isLocalProfile ? [{
      key: 'serviceTier',
      label: t('newChat.speed'),
      currentText: settingsView?.current?.serviceTier?.text || chat.codexSpeed || t('settings.fromSession'),
      currentTitle: settingsView?.current?.serviceTier?.title || '',
      nextText: (chat.codexSpeed || 'inherit') === 'inherit'
        ? t('settings.fromSessionPrefix', { value: settingsView?.next?.serviceTier?.text || chat.codexSpeed || 'standard' })
        : (settingsView?.next?.serviceTier?.text || chat.codexSpeed || 'standard'),
      nextTitle: settingsView?.next?.serviceTier?.title || '',
    }] : []),
  ]);
  const tabs: Array<{id: SettingsTab; label: string; badge?: string}> = [
    {id: 'model', label: t('settings.tabModel')},
    {id: 'accounts', label: t('settings.tabAccountsQuota'), badge: chat.engine !== 'gemini' ? String(pool.length) : undefined},
    {id: 'chat', label: t('settings.tabChatHistory')},
  ];
  return <div className="modal-backdrop inspector-backdrop settings-modal-backdrop" onMouseDown={e => {
    if (e.target === e.currentTarget) close();
  }}>
    <section className="modal chat-inspector compact-settings settings-modal" role="dialog" aria-modal="true" aria-label={t('settings.title')}>
      <div className="modal-title settings-modal-title">
        <div className="settings-modal-heading">
          <h2>{t('settings.title')}</h2>
          <small>{(projectName || chat.project) ? <><bdi>{projectName || chat.project}</bdi> / </> : ''}<bdi>{chat.title}</bdi> · <bdi>{chat.profile}</bdi></small>
        </div>
        <HelpButton topic="models">{t('settings.help')}</HelpButton>
        <button type="button" className="settings-modal-close" disabled={busy} aria-label={t('settings.closeAria')} onClick={close}>×</button>
      </div>
      <div className="settings-tabs" role="tablist" aria-label={t('settings.tabsAria')}>
        {tabs.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={'settings-tab' + (activeTab === tab.id ? ' active' : '')}
            onClick={() => setActiveTab(tab.id)}
          >
            <span>{tab.label}</span>
            {tab.badge && <span className="settings-tab-badge">{tab.badge}</span>}
          </button>
        ))}
      </div>
      <div className="settings-modal-body">
        {error && <div role="alert" className="alert">{error}</div>}
        {branch&&<section className="native-branch-choice" ref={branchRef} tabIndex={-1} role="alertdialog" aria-label={t('settings.branchDialogAria')}>
          <h3>{t('settings.branchTitle')}</h3>
          <p>{t('settings.branchDesc', { profile: branch.request.profile })}</p>
          {branch.targets.some(target=>target.strategy==='current_source')&&<div className="native-branch-option">
            <p>{t('settings.branchCurrentDesc')}</p>
            <button disabled={busy||!canChooseBranch('current_source')} onClick={()=>void chooseBranch('current_source')}>{t('settings.branchCurrentBtn')}</button>
          </div>}
          {branch.targets.some(target=>target.strategy==='existing_target')&&<div className="native-branch-option">
            <p>{t('settings.branchExistingDesc')}</p>
            <button disabled={busy||!canChooseBranch('existing_target')} onClick={()=>void chooseBranch('existing_target')}>{t('settings.branchExistingBtn')}</button>
          </div>}
          {!branch.targets.some(target=>canChooseBranch(target.strategy))&&<p role="status">{t('settings.branchStale')}</p>}
          <button disabled={busy} onClick={()=>setBranch(null)}>{t('settings.branchCancel')}</button>
        </section>}

        <div className="settings-tab-panel" role="tabpanel" aria-label={t('settings.tabModel')} hidden={activeTab !== 'model'}>
            {chat.engine === 'gemini' ? (
              <GeminiSettings key={JSON.stringify([chat.id,chat.profile,chat.nativeId])} chat={chat} profile={profiles.find((p:any)=>p.id===chat.profile)} projection={geminiSettings} get={get} post={settingPost} onSaved={onSavedSettings}/>
            ) : activeTab === 'model' ? (
              <>
                <dl className="effective-settings settings-summary-grid" aria-label={t('settings.summaryAria')}>
                  <div className="effective-settings-head" aria-hidden="true">
                    <span>{t('settings.summaryParam')}</span>
                    <span>{t('settings.summaryNow')}</span>
                    <span>{t('settings.summaryNext')}</span>
                  </div>
                  {summaryRows.map(row => (
                    <div key={row.key} className="effective-settings-row">
                      <dt>{row.label}</dt>
                      <dd title={row.currentTitle}>{row.currentText}</dd>
                      <dd title={row.nextTitle}>{row.nextText}</dd>
                    </div>
                  ))}
                </dl>
                <label className="setting-field">
                  {t('settings.accountOrLocal')}
                  <select value={modelProfile} onChange={e => {
                    setModelProfile(e.target.value);
                    setModel(profiles.find((p:any) => p.id === e.target.value)?.model || '');
                  }}>
                    {profiles.filter((p:any) => p.engine === chat.engine && p.hasLogin).map((p:any) =>
                      <option key={p.id} value={p.id}>{p.label || p.id}</option>)}
                  </select>
                </label>
                <div className="setting-field" data-setting-section="model">
                  <label htmlFor="settings-model">{t('settings.model')}</label>
                  <div className="setting-control-row">
                    <select id="settings-model" aria-label={t('settings.model')} value={model} onChange={e => setModel(e.target.value)}>
                      {(() => {
                        const seen = new Set<string>();
                        const opts: Array<{id: string; label: string}> = [];
                        for (const m of liveModels) {
                          if (m?.id && !seen.has(m.id)) {
                            seen.add(m.id);
                            opts.push({id: m.id, label: formatModelOptionLabel(m.id, m.displayName)});
                          }
                        }
                        for (const fallback of [model, chat.profile === modelProfile ? chat.model : '', profiles.find((p:any) => p.id === modelProfile)?.model].filter(Boolean)) {
                          if (!seen.has(fallback)) {
                            seen.add(fallback);
                            opts.push({id: fallback, label: fallback});
                          }
                        }
                        return disambiguateModelOptionLabels(opts).map(o => <option key={o.id} value={o.id}>{o.label}</option>);
                      })()}
                    </select>
                    <button
                      type="button"
                      className={'settings-apply-btn' + (model && modelChanged ? ' primary' : '')}
                      aria-label={t('settings.applyModelAria')}
                      disabled={busy || !model || !modelChanged || (!sameProfileModelOnly && lifecycleBlocked)}
                      onClick={() => void (sameProfileModelOnly ? act('next-model', {model}) : act('model', {profile:modelProfile, model}))}
                    >
                      {t('common.apply')}
                    </button>
                  </div>
                  {!sameProfileModelOnly && lifecycleBlocked && <small className="setting-change-note">{t('settings.switchAccountNeedsControl')}</small>}
                  {sameProfileModelOnly && <small className="setting-change-note">{t('settings.sameProfileModelNote')}</small>}
                  {modelChanged && !sameProfileModelOnly && <small className="setting-change-note">{t('settings.accountChangeNote')}</small>}
                  {resumeAvailable&&<label className="check switch-row"><span>{t('settings.resumeWorkSwitch')}</span><input type="checkbox" role="switch" checked={resumeInput} disabled={busy} onChange={e=>{setResumeInput(e.target.checked);setBranch(null);}}/></label>}
                  {resumeAvailable&&<small className="setting-hint">{t('settings.resumeWorkHint')}</small>}
                  {!resumeAvailable&&accountSelection?.reason&&<small className="setting-change-note">{accountSelection.reason}</small>}
                </div>
                {availableEfforts.length > 0 && <div className="setting-field" data-setting-section="effort">
                  <label htmlFor="settings-effort">{t('settings.effortLabel')} <span className="setting-term">effort</span></label>
                  <div className="setting-control-row">
                    <select id="settings-effort" aria-label={t('settings.effortLabel')} value={effort} onChange={e => setEffort(e.target.value)}>
                      {availableEfforts.map(value => <option key={value} value={value}>{value}</option>)}
                    </select>
                    <button
                      type="button"
                      className={'settings-apply-btn' + (effort !== (chat.effort || 'medium') ? ' primary' : '')}
                      aria-label={t('settings.applyEffortAria')}
                      disabled={busy || effort === (chat.effort || 'medium')}
                      onClick={() => void act('effort', {effort})}
                    >
                      {t('common.apply')}
                    </button>
                  </div>
                </div>}
                {chat.engine === 'codex' && !isLocalProfile && <div data-setting-section="speed">
                  <fieldset className="settings-operation-group" disabled={busy}>
                    <CodexSpeedSetting compact chat={chat} profiles={profiles} get={get} post={settingPost} onSaved={appliedSetting} inheritedTier={settingsView?.inherited}/>
                  </fieldset>
                </div>}
                <details className="model-advanced setting-help"><summary>{t('settings.advancedSummary')}</summary>
                  <label>{t('settings.modelIdLabel')}<input value={model} onChange={e => setModel(e.target.value)} /></label>
                  <p>{t('settings.advancedLine1')}</p>
                  <p>{t('settings.advancedLine2')}</p>
                  <p>{t('settings.advancedLine3')}</p>
                </details>
              </>
            ) : null}
          </div>

        {activeTab === 'accounts' && (
          <div className="settings-tab-panel" role="tabpanel" aria-label={t('settings.tabAccountsQuota')} id="settings-accounts">
            {chat.engine === 'gemini' ? (
              <div className="remote-chat-info">
                <span className="setting-caption">{t('settings.geminiProfile')}</span>
                <strong><bdi>{chat.profile}</bdi></strong>
                <small>{t('settings.geminiProfileDesc', { profile: chat.profile })}</small>
                <div style={{marginTop: 10}}>
                  <CapacityBadge profile={chat.profile} model={chat.model} />
                </div>
              </div>
            ) : (
              <div className="settings-disclosure-body quota-preferences" style={{marginTop: 0}}>
                <fieldset className="quota-policy" disabled={busy}>
                  <legend>{t('settings.quotaWhenExhausted')}</legend>
                  <div className="quota-policy-choices">
                    {[
                      ['pool', t('settings.quotaModePoolTitle'), t('settings.quotaModePoolDesc')],
                      ['fixed', t('settings.quotaModeFixedTitle'), t('settings.quotaModeFixedDesc')],
                    ].map(([val, heading, desc]) => (
                      <label key={val}>
                        <input
                          type="radio"
                          name="chat-quota-mode"
                          checked={quotaMode === val}
                          onChange={() => {
                            setQuotaMode(val);
                            setSaveResult({kind: '', text: ''});
                          }}
                        />
                        <span>
                          <strong>{heading}</strong>
                          <small>{desc}</small>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <label className="quota-reserve">
                  <span>{t('settings.quotaReserveOwner')}</span>
                  <input
                    type="checkbox"
                    role="switch"
                    disabled={busy}
                    checked={quotaReserve}
                    onChange={e => {
                      setQuotaReserve(e.target.checked);
                      setSaveResult({kind: '', text: ''});
                    }}
                  />
                </label>
                <h3>{t('settings.poolHeading')}</h3>
                <p className="setting-hint">{t('settings.poolHint')}</p>
                <div className="settings-accounts-list">
                  {allowedProfiles.map((p:any) => (
                    <div className="account-row" key={p.id} data-current={p.id === chat.profile ? '' : undefined}>
                      <label className="check" title={p.label || p.id}>
                        <input
                          type="checkbox"
                          checked={pool.includes(p.id)}
                          disabled={busy || p.id === chat.profile}
                          onChange={e => {
                            setPool(e.target.checked ? [...pool, p.id] : pool.filter(x => x !== p.id));
                            setSaveResult({kind: '', text: ''});
                          }}
                        />
                        <span><bdi>{p.label || p.id}</bdi></span>
                      </label>
                      <CapacityBadge compact profile={p.id} model={chat.model}/>
                      <div className="account-action">
                        {p.id === chat.profile ? (
                          <span className="account-current">{t('settings.accountCurrent')}</span>
                        ) : saved.pool.includes(p.id) ? (
                          <button
                            type="button"
                            className="settings-apply-btn"
                            disabled={busy || lifecycleBlocked}
                            aria-label={t('settings.switchAccountAria', { account: p.label || p.id })}
                            onClick={() => void act('switch-profile', {profile: p.id})}
                          >
                            {t('settings.switchAccountBtn')}
                          </button>
                        ) : (
                          <span className="account-availability">{pool.includes(p.id) ? t('settings.afterSave') : t('settings.outsidePool')}</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                <small className="setting-hint">{t('settings.manualSwitchHint')}</small>
              </div>
            )}
          </div>
        )}

        {activeTab === 'chat' && (
          <div className="settings-tab-panel" role="tabpanel" aria-label={t('settings.tabChatHistory')}>
            <div className="settings-name">
              <label htmlFor="settings-chat-title">{t('settings.chatTitle')}</label>
              <div className="setting-control-row">
                <input id="settings-chat-title" value={title} maxLength={120} onChange={e => setTitle(e.target.value)} />
                <button
                  type="button"
                  className={'settings-apply-btn' + (title.trim() && title.trim() !== chat.title ? ' primary' : '')}
                  disabled={busy || !title.trim() || title.trim() === chat.title}
                  onClick={() => void act('presentation', {title})}
                >
                  {t('settings.renameBtn')}
                </button>
              </div>
            </div>
            <div className="settings-maintenance-card">
              <div className="setting-operation">
                <div>
                  <strong>{t('settings.reconcileTitle')}</strong>
                  <small>{t('settings.reconcileDesc')}</small>
                </div>
                <button type="button" className="settings-apply-btn" disabled={busy} onClick={() => void act('reconcile')}>{t('settings.reconcileBtn')}</button>
              </div>
            </div>
            <div className="settings-maintenance-card" style={{ marginTop: 12 }}>
              <div className="setting-operation">
                <div>
                  <strong>{t('lang.label')}</strong>
                  <small>{t('settings.languageHelp')}</small>
                  <small className="setting-hint" style={{ display: 'block', marginTop: 4 }}>{t('lang.pilotNotice')}</small>
                </div>
                <LanguageSwitcher compact />
              </div>
            </div>
            <EmergencyRunBox chatId={chat.id} get={get} />
          </div>
        )}
      </div>

      {(activeTab === 'accounts' || settingsChanged || saveResult.text) && (
        <div className="settings-save-row settings-modal-footer">
          <small>{settingsChanged ? t('settings.unsavedPolicy') : t('settings.policyActiveNote')}</small>
          <button type="button" className="primary" disabled={busy || !settingsChanged} onClick={() => void saveSettings()}>{t('settings.saveSettingsBtn')}</button>
          {saveResult.text && <div ref={resultRef} className="settings-save-result" role={saveResult.kind==='error'?'alert':'status'}>
            <span>{saveResult.text}</span>
            {saveResult.kind==='error' && <button type="button" disabled={busy} onClick={()=>void saveSettings(true)}>{t('settings.checkSavedBtn')}</button>}
          </div>}
        </div>
      )}
    </section>
  </div>;
}
