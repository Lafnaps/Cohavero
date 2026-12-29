import React, { useEffect, useRef, useState } from "react";
import { browserStorage } from "./local-store";
import { chatLabels, needsAttention, inProgress } from "./session-helpers";
import { readPreference } from "./workbench";
import {ResourceRefresh, stableSnapshot} from './resource-refresh';
import {EntityTreePicker} from './entity-tree-picker';
import {isImeComposing, useI18n} from './i18n/index.ts';

export function useChatContext(chat: string, api: any, enabled = true) {
  const [state, setState] = useState<any>({ chat, ready: false, messages: {}, tasks: [] });
  useEffect(() => {
    if (!chat || !enabled) return;
    const c = new AbortController(); let busy = false;
    async function refresh() {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      try { const data = await api(`/conversations/${chat}/context`, { signal: AbortSignal.any([c.signal, AbortSignal.timeout(15000)]) }); if (!c.signal.aborted) setState((old: any) => stableSnapshot(old, { ...data, chat, ready: true })); }
      catch { /* Keep confirmed identities; never guess on a transport failure. */ }
      finally { busy = false; }
    }
    const scheduler = new ResourceRefresh(refresh, {chat, topics: [`chat:${chat}`], poll: false});
    return () => { c.abort(); scheduler.dispose(); };
  }, [chat, api, enabled]);
  return state.chat === chat ? state : { chat, ready: false, messages: {}, tasks: [] };
}

// Native dialog supplies focus containment, Escape, and restoration for keyboard users.
export function Picker({ title, onClose, children }: any) {
  const { t } = useI18n();
  const box = useRef<HTMLDialogElement>(null);
  const composingRef = useRef(false);
  useEffect(() => { const prior = document.activeElement as HTMLElement; box.current?.showModal(); return () => { prior?.focus(); }; }, []);
  return <dialog ref={box} className="quick-picker" aria-label={title}
    onCompositionStart={() => { composingRef.current = true; }}
    onCompositionEnd={() => { composingRef.current = false; }}
    onKeyDown={e => { if (e.key === "Escape" && (isImeComposing(e) || composingRef.current)) e.stopPropagation(); }}
    onCancel={e => { e.preventDefault(); if (!composingRef.current) onClose(); }}
    onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="picker-heading"><strong>{title}</strong><button aria-label={t('picker.closeAria')} onClick={onClose}>×</button></div>{children}
  </dialog>;
}
export function RecipientPicker({ value, entities, projects = [], onChange, compact = false, menu = false }: any) {
  const { t } = useI18n();
  return <EntityTreePicker
    value={value || ""}
    onChange={onChange}
    projects={projects}
    entities={entities}
    emptyOption={{ label: t('recipient.currentChat') }}
    title={t('recipient.title')}
    ariaLabel={t('recipient.aria')}
    renderTrigger={({ label, open }) => (
      <button
        type="button"
        className={"recipient-button" + (value ? " chosen" : "")}
        title={value ? t('recipient.chosenTitle', { label }) : t('recipient.chooseTitle')}
        onClick={open}
        aria-label={t('recipient.aria')}
      >
        {menu ? t('recipient.menuLabel') : value && !compact ? `→ ${label}` : "@"}
      </button>
    )}
  />;
}
export function QuickSwitch({ projects, chats, onEntity, onChat, onClose }: any) {
  const { t } = useI18n();
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const rows = [
    ...projects.flatMap((p: any) => {
      const projectName = p.name || p.id;
      return (p.entities || []).map((e: any) => {
        const entityName = e.title || e.entity;
        const title = projectName && projectName !== entityName ? `${projectName} / ${entityName}` : entityName;
        return { key: `${p.id}/${e.entity}`, title, action: () => onEntity(p.id, e.entity) };
      });
    }),
    ...chats.filter((c: any) => !c.entity).map((c: any) => ({ key: c.id, title: c.title, action: () => onChat(c.id) })),
  ].filter((r: any) => !needle || r.title.toLowerCase().includes(needle));
  return <Picker title={t('quickSwitch.title')} onClose={onClose}>
    <input autoFocus aria-label={t('quickSwitch.searchAria')} placeholder={t('quickSwitch.placeholder')} value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (!isImeComposing(e) && e.key === "Enter" && rows.length) { rows[0].action(); onClose(); } }} />
    <div className="picker-list">{rows.map((r: any) => <button key={r.key} onClick={() => { r.action(); onClose(); }}>{r.title}</button>)}{!rows.length && <p>{t('quickSwitch.empty')}</p>}</div>
  </Picker>;
}
export function PriorityChats({ chats, insights, selected, onOpen }: any) {
  const { t } = useI18n();
  const seen = new Set<string>();
  const groups = [[t('priority.pinned'), (c: any) => c.pinned], [t('priority.decisions'), needsAttention], [t('priority.newResults'), (c: any) => insights.some((i: any) => i.chat === c.id && i.unread && i.kind === "result")], [t('priority.running'), inProgress]] as const;
  return <div className="priority-chats">{groups.map(([title, match]) => {
    const rows = chats.filter((c: any) => !seen.has(c.id) && match(c)); rows.forEach((c: any) => seen.add(c.id));
    return !!rows.length && <section key={title}><p className="eyebrow">{title}</p>{rows.map((c: any) => <button className={c.id === selected ? "selected" : ""} key={c.id} onClick={() => onOpen(c.id)}><span>{c.entity || c.title}</span><small>{c.entity && c.project !== c.entity ? c.project + " · " : ""}{chatLabels[c.status] || c.status}</small></button>)}</section>;
  })}</div>;
}

export function SaveRequest({ chat, messages = [], post, api, onRefresh }: any) {
  const { t } = useI18n();
  const storage = "aw-save-request-" + chat;
  const [intent, setIntent] = useState<any>(() => readPreference(storage, null));
  const [receipt, setReceipt] = useState<any>(null), [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const pending = useRef(false);
  const message = receipt?.id === intent?.id ? receipt : messages.find((m: any) => m.id === intent?.id);
  const terminal = message && ["completed", "steered_completed", "cancelled", "failed", "interrupted", "owner_reconciled"].includes(message.status);
  const accepted = !!message || !!intent?.acknowledged;
  useEffect(() => {
    if (!intent?.id) return;
    const controller = new AbortController(); let loading = false, done = false;
    async function read() {
      if (loading || done) return; loading = true;
      try {
        const data = await api(`/conversations/${chat}/message-state?message=${encodeURIComponent(intent.id)}`, {signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])});
        if (!controller.signal.aborted) { setReceipt(data.message); setChecked(true); done = ["completed", "steered_completed", "cancelled", "failed", "interrupted", "owner_reconciled"].includes(data.message?.status); }
      } catch { /* A transport failure does not prove that a request was lost. */ }
      finally { loading = false; }
    }
    void read(); const timer = setInterval(read, 3000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [chat, intent?.id, api]);
  async function request() {
    if (pending.current) return; pending.current = true; setBusy(true); setError("");
    let value = intent;
    if (!value || terminal) value = { id: (globalThis.crypto?.randomUUID?.() || "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16))), text: "Save state", attachments: [], mode: "queue" };
    try {
      if (!browserStorage.trySetItem(storage, JSON.stringify(value))) throw Error(t('app.storageWarning'));
      setIntent(value); setReceipt(null); setChecked(false);
      await post(`/conversations/${chat}/messages`, { id: value.id, text: value.text, attachments: [], mode: "queue", continuationMode: "single_step" });
      value = { ...value, acknowledged: true };
      browserStorage.setItem(storage, JSON.stringify(value));
      setIntent(value); onRefresh();
    } catch (e) {
      const error = e as { message: string; notAccepted?: boolean };
      setError(error.message);
      if (error.notAccepted) { browserStorage.removeItem(storage); setIntent(null); }
    }
    finally { pending.current = false; setBusy(false); }
  }
  const status = message?.status === "completed" || message?.status === "steered_completed" ? t('saveReq.completed')
    : message?.status === "cancelled" ? t('saveReq.cancelled')
    : message?.status === "interrupted" || message?.status === "owner_reconciled" ? t('saveReq.interrupted')
    : message?.status === "failed" ? t('saveReq.failed')
    : message?.status === "queued" ? t('saveReq.queued')
    : message ? t('saveReq.sent')
    : accepted ? t('saveReq.accepted') : "";
  return <div className="save-request"><button disabled={busy || (!!message && !terminal) || (accepted && !checked)} onClick={() => void request()}><svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg><span>{busy ? t('saveReq.sending') : error && intent ? t('saveReq.retry') : accepted && checked && !message ? t('saveReq.check') : t('saveReq.action')}</span></button>
    {status && <small role="status">{status}</small>}
    {error && <small role="alert">{error}{intent ? t('saveReq.retrySameHint') : ""}</small>}
  </div>;
}
