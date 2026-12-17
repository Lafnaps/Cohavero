import React, {useEffect, useState} from "react";
import {codexSpeeds, requestedTier, type CodexSpeed, type SpeedCatalog} from "../src/codex-speed";
import './codex-speed.css';
import {speedChoiceLabel} from './effective-settings';
import {useI18n} from './i18n/index.ts';

export function CodexSpeedSetting({chat, profiles, get, post, onSaved, compact = false, inheritedTier}: any) {
  const { t } = useI18n();
  const [speed, setSpeed] = useState<CodexSpeed>(chat.codexSpeed ?? "inherit");
  const [baseline] = useState({speed: chat.codexSpeed ?? "inherit", model: chat.model, profile: chat.profile});
  const [info, setInfo] = useState<SpeedCatalog>({status: "unverified", tiers: []});
  const [checking, setChecking] = useState(true), [saving, setSaving] = useState(false), [error, setError] = useState("");
  const local = !!profiles.find((p: any) => p.id === chat.profile)?.local;
  const stale = baseline.speed !== (chat.codexSpeed ?? "inherit") || baseline.model !== chat.model || baseline.profile !== chat.profile;
  useEffect(() => {
    let current = true;
    setChecking(true);
    Promise.resolve().then(() => get("/conversations/" + chat.id + "/speed")).then((data: any) => {
      if (!current) return;
      if (data.profile !== chat.profile || data.model !== chat.model || !Array.isArray(data.tiers) || !["advertised", "unverified", "local"].includes(data.status))
        throw Error(t('speed.paramsChanged'));
      setInfo(data);
    }).catch((e: any) => {if (current) setInfo({status: "unverified", tiers: [], reason: e.message});})
      .finally(() => {if (current) setChecking(false);});
    return () => {current = false;};
  }, [chat.id, chat.profile, chat.model, get, t]);
  function unavailable(value: CodexSpeed) {
    if (value === "inherit" || value === "default") return false;
    if (!local && info.status === "unverified") return false;
    try {requestedTier(value, local ? {status: "local", tiers: []} : info);return false;}
    catch {return true;}
  }
  async function save() {
    setSaving(true);setError("");
    try {
      await post("/conversations/" + chat.id + "/speed", {
        codexSpeed: speed, previous: baseline.speed, profile: baseline.profile, model: baseline.model,
      });
      onSaved();
    } catch (e: any) {setError(e.message);}
    finally {setSaving(false);}
  }
  const status = checking ? t('speed.checkingModes') : local ? t('speed.localUnsupported') : info.status === "advertised"
    ? t('speed.advertisedNote')
    : t('speed.unverifiedNote');
  const speedControl = <select id={compact ? 'settings-speed' : undefined} aria-label={t('speed.ariaLabel')} value={speed} onChange={e => setSpeed(e.target.value as CodexSpeed)} disabled={saving}>
    {codexSpeeds.map(value => <option key={value} value={value} disabled={unavailable(value)}>
      {speedChoiceLabel(value, t)}{value==='inherit' && inheritedTier?.value?' ('+inheritedTier.text+')':''}{unavailable(value) ? t('speed.unavailableSuffix') : ""}
    </option>)}
  </select>;
  const saveButton = <button aria-label={t('speed.applyAria')} disabled={checking || saving || stale || unavailable(speed) || speed === baseline.speed}
    onClick={() => void save()}>{saving ? t('speed.saving') : compact ? t('common.apply') : t('speed.applySpeed')}</button>;
  if (compact) return <section aria-label={t('speed.ariaLabel')} className="codex-speed-setting compact-speed">
    <label htmlFor="settings-speed">{t('speed.ariaLabel')}</label>
    <div className="setting-control-row">{speedControl}{saveButton}</div>
    {speed==='inherit' && <small className="setting-hint">{inheritedTier?.title || t('speed.inheritFallback')}</small>}
    {checking && <p role="status">{t('speed.checkingModes')}</p>}
    <details className="setting-help"><summary>{t('speed.quotaHelpSummary')}</summary>
      <p>{status}</p>
      {info.reason && <small>{info.reason}</small>}
      <p>{t('speed.quotaUsageNote')}</p>
      <p>{t('speed.scopeNote')}</p>
    </details>
    {error && <p role="alert">{error}</p>}
    {stale && <p role="alert">{t('speed.staleAlert')}</p>}
  </section>;
  return <section aria-label={t('speed.ariaLabel')} className="codex-speed-setting">
    <label>{t('speed.ariaLabel')}
      {speedControl}
    </label>
    <small>{t('speed.fullHint', { model: chat.model || t('speed.sessionModelFallback'), profile: chat.profile || '' })}</small>
    <p role="status">{status}</p>
    {info.reason && <small>{info.reason}</small>}
    <p><small>{t('speed.quotaUsageNote')} {t('speed.scopeNote')}</small></p>
    {error && <p role="alert">{error}</p>}
    {stale && <p role="alert">{t('speed.staleAlert')}</p>}
    {saveButton}
  </section>;
}
