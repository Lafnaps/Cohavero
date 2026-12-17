import React, { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { usePreference } from "./workbench";
import { Picker } from "./usability";
import { ProgressTime } from "./chat-progress";
import { ConnectionDiagnostics } from './connection-gate';
import { useI18n } from './i18n/index.ts';

/** The same preferred width is shared by progress and results; a narrow window only clamps it. */
export function RightPanelResize() {
  const { dir, t } = useI18n();
  const [savedWidth, setWidth] = usePreference("aw-right-panel-width", 304);
  const handle = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; width: number } | null>(null);
  const [available, setAvailable] = useState(672);
  const max = Math.max(280, available - 368);
  const width = Math.max(280, Math.min(max, Number.isFinite(savedWidth) ? savedWidth : 304));
  const dirSign = dir === "rtl" ? -1 : 1;
  useEffect(() => { start.current = null; }, [dir]);
  useLayoutEffect(() => {
    const parent = handle.current?.parentElement;
    if (!parent) return;
    const read = () => setAvailable(parent.clientWidth);
    read(); const observer = new ResizeObserver(read); observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => { handle.current?.parentElement?.style.setProperty("--right-panel-width", width + "px"); }, [width]);
  const change = (value: number) => setWidth(Math.round(Math.max(280, Math.min(max, value))));
  return <div ref={handle} className="right-panel-resize" role="separator" tabIndex={0}
    aria-label={t('header.detailsPanelResizeAria')} aria-orientation="vertical" aria-valuemin={280} aria-valuemax={max} aria-valuenow={width}
    title={t('header.detailsPanelResizeTitle')}
    onPointerDown={e => { if (e.button !== 0) return; start.current = { x: e.clientX, width }; e.currentTarget.setPointerCapture(e.pointerId); e.preventDefault(); }}
    onPointerMove={e => { if (start.current) change(start.current.width + (start.current.x - e.clientX) * dirSign); }}
    onPointerUp={e => { start.current = null; if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }}
    onPointerCancel={() => { start.current = null; }} onLostPointerCapture={() => { start.current = null; }}
    onDoubleClick={() => setWidth(304)}
    onKeyDown={e => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault(); change(e.key === "Home" ? 280 : e.key === "End" ? max : width + (e.key === "ArrowLeft" ? 16 : -16) * dirSign);
    }} />;
}

export function SelectionQuote({ root, onQuote }: { root: RefObject<HTMLDivElement | null>; onQuote: (text: string) => void }) {
  const { dir, locale, t } = useI18n();
  const btnRef = useRef<HTMLButtonElement>(null);
  const [selection, setSelection] = useState<{
    text: string;
    left: number;
    top: number;
    anchorLeft: number;
    anchorRight: number;
    anchorBottom: number;
  } | null>(null);
  useEffect(() => {
    const clear = () => setSelection(null);
    const update = () => {
      const selected = window.getSelection();
      const body = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest(".message-body");
      const first = body(selected?.anchorNode || null), last = body(selected?.focusNode || null);
      if (!selected?.rangeCount || selected.isCollapsed || !first || first !== last || !root.current?.contains(first)) { clear(); return; }
      const text = selected.toString().trim();
      if (!text) { clear(); return; }
      const rects = selected.getRangeAt(0).getClientRects();
      const rect = rects[rects.length - 1];
      const viewport = root.current.getBoundingClientRect();
      if (!rect || rect.bottom < viewport.top || rect.top > viewport.bottom) { clear(); return; }
      const measured = btnRef.current?.getBoundingClientRect();
      const estW = measured?.width || 96;
      const estH = measured?.height || 36;
      const minLeft = Math.max(4, viewport.left + 4);
      const maxLeft = Math.max(minLeft, Math.min(window.innerWidth - estW - 4, viewport.right - estW - 4));
      const desiredLeft = dir === 'rtl' ? rect.left : rect.right - estW;
      const minTop = Math.max(4, viewport.top + 4);
      const maxTop = Math.max(minTop, Math.min(window.innerHeight - estH - 4, viewport.bottom - estH - 4));
      setSelection({
        text: text.slice(0, 4000),
        left: Math.max(minLeft, Math.min(maxLeft, desiredLeft)),
        top: Math.max(minTop, Math.min(maxTop, rect.bottom + 4)),
        anchorLeft: rect.left,
        anchorRight: rect.right,
        anchorBottom: rect.bottom,
      });
    };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") clear(); };
    document.addEventListener("selectionchange", update);
    document.addEventListener("keydown", key);
    document.addEventListener("scroll", clear, true);
    window.addEventListener("resize", clear);
    return () => { document.removeEventListener("selectionchange", update); document.removeEventListener("keydown", key); document.removeEventListener("scroll", clear, true); window.removeEventListener("resize", clear); };
  }, [root, dir]);
  // Re-clamp BOTH axes with actual rendered button dimensions on locale/font/zoom/resize changes (P1-7 / P2-3).
  useLayoutEffect(() => {
    if (!selection || !btnRef.current || !root.current) return;
    const remeasure = () => {
      if (!btnRef.current || !root.current) return;
      const rect = btnRef.current.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const viewport = root.current.getBoundingClientRect();
      const minLeft = Math.max(4, viewport.left + 4);
      const maxLeft = Math.max(minLeft, Math.min(window.innerWidth - rect.width - 4, viewport.right - rect.width - 4));
      const desiredLeft = dir === 'rtl' ? selection.anchorLeft : selection.anchorRight - rect.width;
      const nextLeft = Math.max(minLeft, Math.min(maxLeft, desiredLeft));
      const minTop = Math.max(4, viewport.top + 4);
      const maxTop = Math.max(minTop, Math.min(window.innerHeight - rect.height - 4, viewport.bottom - rect.height - 4));
      const nextTop = Math.max(minTop, Math.min(maxTop, selection.anchorBottom + 4));
      setSelection((prev) =>
        prev && (Math.abs(nextLeft - prev.left) > 1 || Math.abs(nextTop - prev.top) > 1)
          ? { ...prev, left: nextLeft, top: nextTop }
          : prev,
      );
    };
    remeasure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(remeasure) : null;
    observer?.observe(btnRef.current);
    observer?.observe(root.current);
    return () => observer?.disconnect();
  }, [selection, dir, locale, root]);
  return selection && <button ref={btnRef} type="button" className="selection-quote" style={{ left: selection.left, top: selection.top }}
    onMouseDown={e => e.preventDefault()} onClick={() => {
      onQuote("> " + selection.text.replaceAll("\n", "\n> ") + "\n\n");
      window.getSelection()?.removeAllRanges(); setSelection(null);
      const pane = root.current?.closest('.conversation-column, .split-pane') || root.current?.parentElement;
      pane?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    }}>{t('messages.quote')}</button>;
}

export function Diagnostics({ activity, error, onClose }: any) {
  const { t } = useI18n();
  return <Picker title={t('diagnostics.title')} onClose={onClose}>
    <p className="muted">{t('diagnostics.desc')}</p>
    <ConnectionDiagnostics />
    <div className="diagnostics-events">
      {error && <p role="alert">{error}</p>}
      {!activity.length && !error && <p>{t('diagnostics.loading')}</p>}
      {activity.map((a: any) => <details key={a.seq} className="activity-item">
        <summary><span>{a.title}</span><ProgressTime value={a.createdAt} /></summary>
        {a.body?.truncated && <p>{t('diagnostics.truncated')} {a.body.fullBody ? <a href={a.body.fullBody} download>{t('diagnostics.downloadFull')}</a> : t('diagnostics.nativeHint')}</p>}
        <pre dir="ltr">{typeof a.body === "string" ? a.body : JSON.stringify(a.body, null, 2)}</pre>
      </details>)}
    </div>
  </Picker>;
}
