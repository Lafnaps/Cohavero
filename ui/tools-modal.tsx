import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isImeComposing, useI18n, type I18nContextValue } from "./i18n/index.ts";

type CategoryId = "models" | "project" | "data";

function buildCategories(t: I18nContextValue['t']): Array<{ id: CategoryId; label: string; description: string }> {
  return [
    {
      id: "models",
      label: t('toolsModal.modelsLabel'),
      description: t('toolsModal.modelsDesc'),
    },
    {
      id: "project",
      label: t('toolsModal.projectLabel'),
      description: t('toolsModal.projectDesc'),
    },
    {
      id: "data",
      label: t('toolsModal.dataLabel'),
      description: t('toolsModal.dataDesc'),
    },
  ];
}

function CategoryIcon({ id }: { id: CategoryId }) {
  if (id === "models") {
    return (
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 7h10M18 7h2M4 17h4M12 17h8M4 12h16" />
        <circle cx="16" cy="7" r="2" />
        <circle cx="10" cy="17" r="2" />
      </svg>
    );
  }
  if (id === "project") {
    return (
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 6h6l2 2h10v12H3Z" />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <ellipse cx="12" cy="6" rx="8" ry="3" />
      <path d="M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6" />
      <path d="M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
    </svg>
  );
}

export function ToolsModal({
  open,
  onClose,
  openerRef,
  modelsTools,
  projectTools,
  dataTools,
}: {
  open: boolean;
  onClose: () => void;
  openerRef?: React.RefObject<HTMLElement | null>;
  modelsTools: React.ReactNode;
  projectTools: React.ReactNode;
  dataTools: React.ReactNode;
}) {
  const { t } = useI18n();
  const categories = buildCategories(t);
  const [category, setCategory] = useState<CategoryId>("models");
  const dialogRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prev = openerRef?.current || (document.activeElement as HTMLElement | null);
    dialogRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isImeComposing(e)) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      // Only return focus to the Tools trigger if a sub-dialog did not already claim focus.
      requestAnimationFrame(() => {
        const active = document.activeElement;
        const focusLost = !active || active === document.body || (dialogRef.current && dialogRef.current.contains(active));
        if (focusLost) {
          const target = openerRef?.current || prev;
          if (target?.isConnected && target.getClientRects().length) {
            target.focus({ preventScroll: true });
          }
        }
      });
    };
  }, [open, openerRef]);

  const activeMeta = categories.find((c) => c.id === category) || categories[0];

  // Keep portal-owning tool components mounted when closed (hidden via CSS) so
  // CompletionAlerts stays active and sub-dialogs (Work/Engines/Appearance) survive closing ToolsModal.
  return createPortal(
    <div
      className="modal-backdrop tools-modal-backdrop"
      hidden={!open}
      aria-hidden={!open}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="modal tools-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('sidebar.tools')}
        tabIndex={-1}
      >
        <div className="tools-modal-header">
          <div className="tools-modal-heading">
            <h2>{t('sidebar.tools')}</h2>
            <small>{activeMeta.description}</small>
          </div>
          <button
            type="button"
            className="tools-modal-close"
            aria-label={t('toolsModal.closeAria')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="tools-modal-body">
          <nav className="tools-modal-nav" role="tablist" aria-label={t('toolsModal.categoriesAria')}>
            {categories.map((cat) => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={category === cat.id}
                className={"tools-modal-tab" + (category === cat.id ? " active" : "")}
                onClick={() => setCategory(cat.id)}
              >
                <CategoryIcon id={cat.id} />
                <span>{cat.label}</span>
              </button>
            ))}
          </nav>
          <div
            className="tools-modal-panel"
            role="tabpanel"
            aria-label={activeMeta.label}
            onClick={(e) => {
              const btn = (e.target as HTMLElement | null)?.closest("button");
              if (btn && !btn.disabled) {
                // Let the clicked tool's own handler run first, then hide ToolsModal cleanly.
                queueMicrotask(() => onClose());
              }
            }}
          >
            <h3 className="tools-modal-section-title">{activeMeta.label}</h3>
            <div className="tools-modal-group" hidden={category !== "models"}>
              {modelsTools}
            </div>
            <div className="tools-modal-group" hidden={category !== "project"}>
              {projectTools}
            </div>
            <div className="tools-modal-group" hidden={category !== "data"}>
              {dataTools}
            </div>
          </div>
        </div>
      </section>
    </div>,
    document.body,
  );
}
