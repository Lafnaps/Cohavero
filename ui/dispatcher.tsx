import React, { useEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { lazyPanel } from "./lazy-panel";
import { isImeComposing, useI18n } from "./i18n/index.ts";
const WorkBoard = lazyPanel(() => import("./work").then((m) => ({ default: m.WorkBoard })));
export function EntityDispatcher({ project, entity, projects = [], entities = [], api, post, onChat }: any) {
  const { t, fmt } = useI18n();
  const [row, setRow] = useState<any>(null),
    [autoDispatch, setAutoDispatch] = useState<{ enabled: boolean; since?: number } | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [open, setOpen] = useState(false);
  const identity = useRef("");
  const container = useRef<HTMLElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  identity.current = JSON.stringify([project, entity]);
  useEffect(() => {
    setRow(null);
    setError("");
    setOpen(false);
    setBusy(false);
  }, [project, entity]);
  useEffect(() => {
    if (!open) return;
    let current = true,
      pending = false;
    const controller = new AbortController();
    const expectedIdentity = JSON.stringify([project, entity]);
    const read = async () => {
      if (pending || document.visibilityState !== 'visible') return;
      pending = true;
      try {
        const data = await api("/dispatcher", {signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])});
        if (current && identity.current === expectedIdentity) {
          setRow(
            data.entities.find(
              (r: any) => r.project === project && r.entity === entity,
            ),
          );
          if (data.autoDispatch && typeof data.autoDispatch.enabled === "boolean") {
            setAutoDispatch(data.autoDispatch);
          }
          setError(data.error || "");
        }
      } catch (e: any) {
        if (current && identity.current === expectedIdentity) setError(e.message);
      } finally {
        pending = false;
      }
    };
    void read();
    const timer = setInterval(read, 3000);
    document.addEventListener('visibilitychange', read);
    return () => {
      current = false;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [project, entity, open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isImeComposing(e)) {
        if (document.querySelector("dialog[open]")) return;
        setOpen(false);
        container.current
          ?.querySelector<HTMLButtonElement>(".dispatcher-line button")
          ?.focus();
      }
    };
    const outside = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.("dialog.entity-tree-picker-dialog")) return;
      if (!container.current?.contains(target as Node) && !drawerRef.current?.contains(target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("keydown", close);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);
  const toggleAutoDispatch = async (enabled: boolean) => {
    const target = identity.current;
    setBusy(true);
    setError("");
    try {
      const updated = await post("/dispatcher/auto-dispatch", { enabled });
      const result = await api("/dispatcher");
      if (identity.current === target) {
        if (updated && typeof updated.enabled === "boolean") setAutoDispatch(updated);
        else if (result.autoDispatch) setAutoDispatch(result.autoDispatch);
        setRow(
          result.entities.find(
            (r: any) => r.project === project && r.entity === entity,
          ),
        );
        setError(result.error || "");
      }
    } catch (e: any) {
      if (identity.current === target) setError(e.message);
    } finally {
      if (identity.current === target) setBusy(false);
    }
  };
  const drawer = open ? (
    <div className="work-overlay dispatcher-overlay" onClick={() => setOpen(false)}>
      <div
        ref={drawerRef}
        className="dispatcher-details"
        role="dialog"
        aria-modal="true"
        aria-label={t('dispatcher.title')}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="inspector-heading">
          <strong>{t('dispatcher.title')}</strong>
          <button aria-label={t('dispatcher.closeAria')} onClick={() => setOpen(false)}>
            ×
          </button>
        </div>
        <p>{error || row?.reason || t('dispatcher.checkingQueue')}</p>
        {row?.workReason && row.workReason !== row?.reason && (
          <p className="muted">{t('dispatcher.activeWorkReason', { reason: row.workReason })}</p>
        )}
        {error && <p role="alert">{error}</p>}
        {autoDispatch && (
          <label className="auto-dispatch-toggle">
            <input
              type="checkbox"
              disabled={busy}
              checked={!!autoDispatch.enabled}
              onChange={(e) => void toggleAutoDispatch(e.target.checked)}
            />
            <span>{t('dispatcher.autoDispatchColleagues')}</span>
          </label>
        )}
        <p className="muted">
          {t('dispatcher.autoDispatchHint')}
        </p>
        {row?.conversationId && (
          <button onClick={() => { setOpen(false); onChat(row.conversationId); }}>
            {t('dispatcher.openRecipientChat')}
          </button>
        )}
        <WorkBoard
          key={project + "/" + entity}
          project={project}
          entity={entity}
          projects={projects}
          entities={entities}
          api={api}
          post={post}
          onChat={(id: string) => { setOpen(false); onChat(id); }}
          compact
        />
      </div>
    </div>
  ) : null;
  return (
    <section
      ref={container}
      className={
        "dispatcher-status" +
        (error || row?.state === "waiting_owner" || row?.state === "ambiguous"
          ? " attention"
          : "")
      }
      aria-label={t('dispatcher.sectionAria')}
    >
      <div className="dispatcher-line">
        <button
          aria-label={t('dispatcher.title')}
          title={error || row?.reason || t('dispatcher.buttonTitle')}
          aria-expanded={open}
          onClick={() => {
            const next = !open;
            if (next) container.current?.closest<HTMLDetailsElement>(".chat-actions-menu[open]")?.removeAttribute("open");
            setOpen(next);
          }}
        >
          <svg className="menu-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>
          <span className="desktop-label">{t('dispatcher.title')}</span>
          {row?.pending ? ` · ${fmt.number(row.pending)}` : ""}
          {error ? " !" : ""}
        </button>
      </div>
      {drawer && (typeof document !== "undefined" && document.body ? createPortal(drawer, document.body) : drawer)}
    </section>
  );
}
