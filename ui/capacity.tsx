import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import "./capacity.css";
import {browserStorage} from './local-store';
import {workspaceJson} from './connection';
import {subscribeTopic} from './resource-refresh';
import {quotaSummary as summary, quotaWindowFresh as fresh} from './quota-presentation';
import {getActiveI18n, isImeComposing, useI18n, type I18nContextValue} from './i18n/index.ts';
const Context = createContext<any>(null);
const when = (v: any, i18n: Pick<I18nContextValue, 't' | 'fmt'> = getActiveI18n()) =>
  v
    ? i18n.fmt.dateTime(v, 'monthDayTime', i18n.t('common.unknown'))
    : i18n.t('common.unknown');
const age = (v: number, i18n: Pick<I18nContextValue, 't' | 'fmt'> = getActiveI18n()) =>
  !v
    ? i18n.t('capacity.noData')
    : i18n.t('capacity.minAgo', { minutes: i18n.fmt.number(Math.max(0, Math.floor((Date.now() - v) / 60000))) });
const duration = (w: any, i18n: Pick<I18nContextValue, 't' | 'fmt'> = getActiveI18n()) =>
  w.duration === 10080
    ? i18n.t('capacity.days7')
    : w.duration === 300
      ? i18n.t('capacity.hours5')
      : w.duration
        ? w.duration >= 1440
          ? i18n.t('capacity.unitDays', { count: i18n.fmt.number(w.duration / 1440) })
          : w.duration >= 60
            ? i18n.t('capacity.unitHours', { count: i18n.fmt.number(w.duration / 60) })
            : i18n.t('capacity.unitMinutes', { count: i18n.fmt.number(w.duration) })
        : w.window;
const uuid = () =>
  globalThis.crypto?.randomUUID?.() ||
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (
      Number(c) ^
      (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))
    ).toString(16),
  );
async function post(url: string, value: any) {
  return workspaceJson("/api" + url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
}
export function CapacityProvider({ children }: any) {
  const [data, setData] = useState<any>({
      accounts: [],
      resets: [],
      history: [],
    }),
    [error, setError] = useState(""),
    [panel, setPanel] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useRef<(force?: boolean) => void>(() => {});
  useEffect(() => {
    let live = true,
      busy = false,
      again = false;
    const controller = new AbortController();
    const refresh = async (forceRefresh = false) => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const v = await workspaceJson(forceRefresh ? "/api/capacity?refresh=1" : "/api/capacity", { signal: controller.signal });
        if (
          !Array.isArray(v.accounts) ||
          !Array.isArray(v.resets) ||
          !Array.isArray(v.history)
        )
          throw Error(getActiveI18n().t('capacity.incompleteSnapshot'));
        if (live) {
          setData(v);
          setError("");
        }
      } catch (e: any) {
        if (live) setError(e.message);
      } finally {
        busy = false;
        if (live && again) {
          again = false;
          void refresh();
        }
      }
    };
    reload.current = (force = false) => void refresh(force);
    const visible = () => {
      if (document.visibilityState === "visible") {
        setTick((x) => x + 1);
        void refresh();
      }
    };
    void refresh();
    const timer = setInterval(visible, 30000);
    const unsubCatalog = subscribeTopic(["catalog"], visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      live = false;
      controller.abort();
      clearInterval(timer);
      unsubCatalog();
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
  return (
    <Context.Provider
      value={{
        data,
        error,
        open: (value:string) => {setPanel(value);},
        refresh: (force = false) => reload.current(force),
        tick,
      }}
    >
      {children}
      {panel !== null && (
        <CapacityPanel profile={panel} onClose={() => setPanel(null)} />
      )}
    </Context.Provider>
  );
}
export function CapacityButton() {
  const { t } = useI18n();
  const ctx = useContext(Context);
  return <button onClick={() => ctx?.open("")}>{t('capacity.button')}</button>;
}
export function CapacityBadge({ profile, model = "", compact = false }: any) {
  const i18n = useI18n();
  const { t } = i18n;
  const ctx = useContext(Context);
  const a = ctx?.data.accounts.find((x: any) => x.id === profile);
  const s = ctx?.error
    ? { text: t('capacity.connectionLost'), state: "unknown" }
    : summary(a, model || a?.model, undefined, i18n);
  return (
    <button
      className={"quota-badge " + s.state}
      aria-label={t('capacity.badgeAria', { profile, text: s.text })}
      title={t('capacity.badgeTitle', { profile, text: s.text }) + ("detail" in s ? " · " + s.detail : "")}
      onClick={() => ctx?.open(profile)}
    >
      {compact && "compact" in s ? s.compact : s.text}
    </button>
  );
}
function QuotaRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const filled = (clamped / 100) * circumference;
  return (
    <svg
      className="header-quota-ring"
      width="16"
      height="16"
      viewBox="0 0 18 18"
      aria-hidden="true"
    >
      <circle
        className="header-quota-ring-track"
        cx="9"
        cy="9"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        opacity="0.22"
      />
      <circle
        className="header-quota-ring-arc"
        cx="9"
        cy="9"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeDasharray={`${filled.toFixed(2)} ${circumference.toFixed(2)}`}
        transform="rotate(-90 9 9)"
      />
    </svg>
  );
}
export function HeaderAccount({profile, model, hostLabel='', remote=false, disabled=false, expanded=false, onSettings}: {
  profile:string; model:string; hostLabel?:string; remote?:boolean; disabled?:boolean; expanded?:boolean; onSettings:()=>void;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const ctx=useContext(Context);
  const account=remote ? null : ctx?.data.accounts.find((a:any)=>a.id===profile);
  const quota=remote ? {text:t('capacity.remoteUnavailable'),state:'unknown'}
    : ctx?.error ? {text:t('capacity.noConnection'),state:'unknown'} : summary(account,model,undefined,i18n);
  const text='compact' in quota ? quota.compact : account?.local ? 'Local' : t('capacity.quotaDash');
  const remaining = !disabled && 'remaining' in quota && typeof quota.remaining === 'number' ? quota.remaining : null;
  return <div className="header-account header-account-chip" aria-label={t('capacity.headerGroupAria')}>
    <button type="button" className="header-account-name" disabled={disabled} aria-expanded={expanded} aria-label={t('capacity.accountModelAria')} onClick={onSettings} title={t('capacity.connectionTitle', { profile }) + (hostLabel ? ' · ' + hostLabel : '')}>
      <span><bdi>{profile}</bdi></span>
      <span className="header-chip-caret" aria-hidden="true">▾</span>
    </button>
    <button type="button" className={'header-account-quota '+quota.state} disabled={disabled} onClick={()=>ctx?.open(profile)}
      aria-label={t('capacity.badgeAria', { profile, text: quota.text })} title={quota.text+('detail' in quota?' · '+quota.detail:'')}>
      {remaining !== null && <QuotaRing percent={remaining} />}
      <span>{disabled?'…':text}</span>
    </button>
  </div>;
}
function CapacityPanel({ profile, onClose }: any) {
  const i18n = useI18n();
  const { t, fmt } = i18n;
  const ctx = useContext(Context),
    box = useRef<HTMLElement>(null);
  const [filter, setFilter] = useState(profile);
  useEffect(() => {
    const prior = document.activeElement as HTMLElement;
    box.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isImeComposing(e)) {
        e.stopPropagation();
        onClose();
      }
      if (e.key === "Tab") {
        const nodes = Array.from(
          box.current?.querySelectorAll<HTMLElement>(
            "button:not([disabled]),input:not([disabled]),select:not([disabled]),summary",
          ) || [],
        ).filter((n) => n.getClientRects().length);
        const first = nodes[0],
          last = nodes.at(-1);
        if (
          e.shiftKey &&
          (document.activeElement === first ||
            document.activeElement === box.current)
        ) {
          e.preventDefault();
          last?.focus();
        } else if (
          !e.shiftKey &&
          (document.activeElement === last ||
            document.activeElement === box.current)
        ) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      prior?.focus();
    };
  }, []);
  return (
    <div className="capacity-backdrop" onClick={onClose}>
      <section
        className="capacity-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t('capacity.panelTitle')}
        tabIndex={-1}
        ref={box}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="capacity-heading">
          <div className="capacity-heading-main">
            <h2>{t('capacity.panelTitle')}</h2>
            <small>
              {t('capacity.monitoring', { age: age(Date.parse(ctx.data.checkedAt), i18n) })}
            </small>
          </div>
          <div className="capacity-heading-actions">
            <button
              type="button"
              className="capacity-refresh-btn"
              title={t('capacity.refreshTitle')}
              onClick={() => ctx.refresh(true)}
            >
              {t('capacity.refreshBtn')}
            </button>
            <button
              type="button"
              className="capacity-close-btn"
              aria-label={t('capacity.closeAria')}
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </div>
        {!!ctx.data.accounts.length && (
          <div className="capacity-tabs" role="tablist" aria-label={t('capacity.tabsAria')}>
            <button
              type="button"
              role="tab"
              aria-selected={filter === ""}
              className={"capacity-tab" + (filter === "" ? " active" : "")}
              onClick={() => setFilter("")}
            >
              <span>{t('capacity.tabAll')}</span>
              <span className="capacity-tab-meta">{fmt.number(ctx.data.accounts.length)}</span>
            </button>
            {ctx.data.accounts.map((a: any) => {
              const s = summary(a, a.model, undefined, i18n);
              const shortMetric = a.local
                ? "Local"
                : "compact" in s && s.compact
                  ? String(s.compact).split("·")[0].trim()
                  : "";
              return (
                <button
                  key={a.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === a.id}
                  className={"capacity-tab" + (filter === a.id ? " active" : "")}
                  onClick={() => setFilter(a.id)}
                >
                  <span className={"capacity-tab-dot " + s.state} aria-hidden="true" />
                  <span><bdi>{a.id}</bdi></span>
                  {shortMetric && <span className="capacity-tab-meta">{shortMetric}</span>}
                </button>
              );
            })}
          </div>
        )}
        <div className="capacity-content">
          {(ctx.error || ctx.data.sourceError) && (
            <p role="alert" className="alert">
              {t('capacity.snapshotFallback', { error: ctx.error || ctx.data.sourceError })}
            </p>
          )}
          {ctx.data.discoveryError && (
            <p className="alert">{t('capacity.discoveryIncomplete')}</p>
          )}
          {!ctx.data.accounts.length && <p className="capacity-empty">{t('capacity.noProfiles')}</p>}
          {ctx.data.accounts
            .filter((a: any) => !filter || a.id === filter)
            .map((a: any) => (
              <AccountCard key={a.id} account={a} onClose={onClose} />
            ))}
          <details className="capacity-history">
            <summary>{t('capacity.historySummary', { count: fmt.number(ctx.data.history.length) })}</summary>
            <div className="capacity-history-list">
              {ctx.data.history.map((h: any, i: number) => (
                <p key={i}>
                  <small>
                    {when(h.at, i18n)} · <bdi>{h.profile}</bdi>
                  </small>
                  <span>{h.message}</span>
                </p>
              ))}
              {!ctx.data.history.length && <p className="muted">{t('capacity.historyEmpty')}</p>}
            </div>
          </details>
          <p className="capacity-footnote muted">
            {t('capacity.footnote')}
          </p>
        </div>
      </section>
    </div>
  );
}
function AccountCard({ account: a, onClose }: any) {
  const i18n = useI18n();
  const { t, fmt } = i18n;
  const ctx = useContext(Context),
    [editing, setEditing] = useState(false),
    [sessionsOpen, setSessionsOpen] = useState(false),
    [policy, setPolicy] = useState(a.policy),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState(""),
    [probe, setProbe] = useState<any>(null);
  const storage = "aw-reset-" + a.id;
  const [intent, setIntent] = useState<any>(() => {
    try {
      return JSON.parse(browserStorage.getItem(storage) || "null");
    } catch {
      return null;
    }
  });
  const pending = ctx.data.resets.find(
    (r: any) =>
      r.profile === a.id && ["sending", "uncertain"].includes(r.status),
  );
  const receipt =
    intent && ctx.data.resets.find((r: any) => r.id === intent.id);
  useEffect(() => {
    if (receipt && ["completed", "unavailable"].includes(receipt.status)) {
      browserStorage.removeItem(storage);
      setIntent(null);
      setResult(
        receipt.status === "completed"
          ? t('capacity.resetConfirmed')
          : t('capacity.resetNotApplied', { outcome: String(receipt.outcome ?? '') }),
      );
    }
  }, [receipt?.id, receipt?.status]);
  useEffect(() => {
    if (!editing) setPolicy(a.policy);
  }, [a.policy, editing]);
  async function save() {
    setBusy(true);
    setError("");
    try {
      await post("/accounts/" + encodeURIComponent(a.id) + "/policy", policy);
      setEditing(false);
      ctx.refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function reset() {
    const request = intent ||
      pending || { id: uuid(), group: a.provider + "/" + a.policy.group };
    setBusy(true);
    setError("");
    setResult("");
    try {
      const saved = browserStorage.trySetItem(
        storage,
        JSON.stringify({ id: request.id, group: request.group }),
      );
      if (!saved) throw Error(t('app.storageWarning'));
      setIntent(request);
      const { receipt: r } = await post(
        "/accounts/" + encodeURIComponent(a.id) + "/reset",
        { id: request.id, group: request.group },
      );
      if (["completed", "unavailable"].includes(r.status)) {
        browserStorage.removeItem(storage);
        setIntent(null);
        setResult(
          r.status === "completed"
            ? (r.refreshPending ? t('capacity.resetConfirmedRefreshPending') : t('capacity.resetConfirmed'))
            : t('capacity.resetNotApplied', { outcome: String(r.outcome ?? '') }),
        );
      } else
        setError(
          r.error ||
            t('capacity.resetUnknown'),
        );
      ctx.refresh();
    } catch (e: any) {
      if (e.notSent) {
        browserStorage.removeItem(storage);
        setIntent(null);
      }
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function checkLocal() {
    setBusy(true);
    setError("");
    try {
      setProbe(
        await post("/models/probe", { id: a.provider.replace(/^local:/, "") }),
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const s = summary(a, a.model, undefined, i18n),
    resetFresh =
      a.resets.observedAt > 0 && Date.now() - a.resets.observedAt < 600000;
  return (
    <article className="capacity-card" data-profile={a.id}>
      <div className="capacity-title">
        <div className="capacity-title-info">
          <h3><bdi>{a.label}</bdi></h3>
          <small>
            <bdi>{a.id}</bdi> ·{" "}
            {a.local
              ? t('quota.localModel')
              : a.engine.toUpperCase() + " · " + (a.plan || t('capacity.planUnknown'))}
          </small>
        </div>
        <span className={"quota-badge " + (ctx.error ? "unknown" : s.state)}>
          {ctx.error ? t('capacity.snapshotNotUpdated') : s.text}
        </span>
      </div>
      {a.local ? (
        <>
          <p>
            {t('capacity.localNoLimit')}
          </p>
          <p>
            <bdi>{a.model}</bdi> ·{" "}
            {probe
              ? probe.available
                ? t('capacity.apiAvailable', { when: when(probe.checkedAt, i18n) })
                : t('capacity.apiUnavailable')
              : t('capacity.apiNotChecked')}
          </p>
          <button disabled={busy} onClick={() => void checkLocal()}>
            {t('capacity.probeApi')}
          </button>
        </>
      ) : (
        <div className="quota-windows">
          {a.windows.map((w: any) => (
            <div className="quota-window" key={w.key}>
              <div>
                <b>
                  {duration(w, i18n)}
                  {w.scopeType === "model"
                    ? " · " + w.scope
                    : w.bucket === "gemini"
                      ? " · Gemini"
                      : w.bucket === "gemini_3p"
                        ? " · Claude / GPT"
                        : w.bucket && w.bucket !== "codex"
                          ? " · " + w.bucket
                          : ""}
                </b>
                <span>
                  {fresh(w)
                    ? `${fmt.number(Math.round((100 - w.used) * 10) / 10)}%`
                    : t('capacity.noDataCap')}
                </span>
              </div>
              <progress
                max={100}
                value={fresh(w) ? 100 - w.used : undefined}
                aria-label={t('capacity.remainingAria', { duration: duration(w, i18n) })}
              />
              <small>
                {!fresh(w) && w.used !== null
                  ? t('capacity.lastUsedPrefix', { used: fmt.number(w.used) })
                  : ""}
                {t('capacity.resetAndAge', { reset: when(w.resetAt, i18n), age: age(w.observedAt, i18n) })}
              </small>
            </div>
          ))}
          {!a.windows.length && <p className="muted">{t('capacity.noWindows')}</p>}
        </div>
      )}
      {!a.local && a.engine === "codex" && (
        <div className="reset-credit">
          <p>
            {t('capacity.resetsAvailable', { count: a.resets.count ?? t('common.unknown') })}
            {!resetFresh ? t('capacity.staleSuffix') : ""}
            {a.resets.expiresAt
              ? t('capacity.expiresSuffix', { when: when(a.resets.expiresAt, i18n) })
              : ""}
          </p>
          {(a.resets.count > 0 || intent || pending) && (
            <>
              <small>
                {t('capacity.resetWarning')}
              </small>
              <button
                disabled={
                  busy || (!intent && !pending && (!resetFresh || !a.hasLogin))
                }
                onClick={() => void reset()}
              >
                {busy
                  ? t('capacity.checking')
                  : intent || pending
                    ? t('capacity.recheckReset')
                    : t('capacity.useOneReset')}
              </button>
            </>
          )}
        </div>
      )}
      {result && <p role="status">{result}</p>}
      {error && (
        <p role="alert" className="alert">
          {error}
        </p>
      )}
      <div className="capacity-card-footer">
        <button
          type="button"
          className="capacity-section-toggle"
          aria-expanded={sessionsOpen}
          onClick={() => setSessionsOpen((v) => !v)}
        >
          {t('capacity.sessionsBtn', { count: fmt.number(a.sessions.length) })}
        </button>
        <button
          type="button"
          className="capacity-section-toggle capacity-policy-toggle"
          aria-expanded={editing}
          onClick={() => setEditing((v) => !v)}
        >
          {t('capacity.autoSelectToggle', { state: a.policy.enabled ? t('capacity.stateOn') : t('capacity.stateOff'), group: a.policy.group })}
        </button>
      </div>
      {sessionsOpen && (
        <div className="capacity-subpanel">
          <div className="capacity-sessions">
            {a.sessions.map((s: any) => (
              <button
                key={s.kind + s.id}
                onClick={() => {
                  window.dispatchEvent(
                    new CustomEvent("aw-open-session", { detail: s }),
                  );
                  onClose();
                }}
              >
                <bdi>{s.entity || s.title || s.id}</bdi> ·{" "}
                {s.kind === "web" ? t('capacity.kindWeb') : "Terminal"}
                {s.released ? t('capacity.releasedSuffix') : ""}
              </button>
            ))}
            {!a.sessions.length && <small>{t('capacity.noActiveSessions')}</small>}
          </div>
        </div>
      )}
      {editing && (
        <div className="capacity-subpanel capacity-policy">
          <label className="check switch-row">
            <span>{t('capacity.allowAutoSelect')}</span>
            <input
              type="checkbox"
              role="switch"
              checked={policy.enabled}
              onChange={(e) =>
                setPolicy({ ...policy, enabled: e.target.checked })
              }
            />
          </label>
          <label>
            {t('capacity.groupLabel')}
            <input
              value={policy.group}
              maxLength={80}
              onChange={(e) => setPolicy({ ...policy, group: e.target.value })}
            />
          </label>
          <small>
            {t('capacity.groupHint')}
          </small>
          <div className="capacity-numbers">
            {[
              ["reservePercent", t('capacity.reservePercent')],
              ["warnPercent", t('capacity.warnPercent')],
              ["criticalPercent", t('capacity.criticalPercent')],
              [
                "maxBackground",
                t('capacity.maxBackground'),
              ],
            ]
              .filter(([k]) => !a.local || k === "maxBackground")
              .map(([k, label]) => (
                <label key={k}>
                  {label}
                  <input
                    type="number"
                    min={0}
                    max={k === "maxBackground" ? undefined : 100}
                    value={policy[k]}
                    onChange={(e) =>
                      setPolicy({ ...policy, [k]: Number(e.target.value) })
                    }
                  />
                </label>
              ))}
          </div>
          <button disabled={busy} onClick={() => void save()}>
            {t('capacity.savePolicy')}
          </button>
        </div>
      )}
    </article>
  );
}
