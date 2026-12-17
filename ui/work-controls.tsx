import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { sameWorkInspection, workInspectionEligibility, type WorkInspectionEligibility } from "./connection";
import { currentWorkInspection, currentResumeFeedback, type ResumeFeedback } from "./activity-state";
import { lazyPanel } from "./lazy-panel";
import { translateLaneEligibility, useI18n } from "./i18n/index.ts";

const LazyWorkBoard = lazyPanel(() => import("./work").then((m) => ({ default: m.WorkBoard })));

export function formatProjectName(raw: string, projects: any[] = []): string {
  if (!raw || typeof raw !== "string") return "";
  const match = projects.find((p: any) => p?.id === raw || p?.name === raw);
  return match?.name?.trim() || raw;
}

export function formatWorkAddress(raw: string, projects: any[] = [], entities: any[] = []): string {
  if (!raw || typeof raw !== "string") return "";
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return formatProjectName(raw, projects);
  const projectKey = raw.slice(0, slash);
  const entityKey = raw.slice(slash + 1);
  const project = projects.find((p: any) => p?.id === projectKey || p?.name === projectKey);
  const searchPool = [
    ...entities,
    ...(Array.isArray(project?.entities) ? project.entities : []),
  ];
  const ent = searchPool.find(
    (e: any) =>
      e &&
      (e.project === projectKey || (project?.id && e.project === project.id) || !e.project) &&
      (e.entity === entityKey || e.slug === entityKey || e.id === entityKey),
  );
  if (!project && !ent) return raw;
  const projectLabel = project?.name?.trim() || projectKey;
  const entityLabel = ent?.title?.trim() || entityKey;
  return `${projectLabel}/${entityLabel}`;
}

export function ResumeBlockerFeedback({
  chat,
  feedback,
  onInspect,
  onDismiss,
}: {
  chat: any;
  feedback: ResumeFeedback;
  onInspect: (blocker?: WorkInspectionEligibility) => void;
  onDismiss?: () => void;
  onOpenProject?: () => void;
}) {
  const { t, locale } = useI18n();
  const shown = currentResumeFeedback(chat, feedback);
  if (!shown?.review) return null;
  const b = currentWorkInspection(chat),
    target = workInspectionEligibility(shown.eligibility),
    matched = b && target && sameWorkInspection(b, target);
  const localizedAction = matched ? translateLaneEligibility(b, locale)?.action || b.action.label : t('activity.refreshStartInfo');
  return (
    <section role="alert" className="alert" style={{ display: "block" }}>
      <div className="resume-blocker-head">
        <strong>{shown.title || t('workCtrl.launchUnconfirmed')}</strong>
        {onDismiss && (
          <button type="button" className="resume-blocker-close" aria-label={t('alerts.dismissNoticeAria')} onClick={onDismiss}>
            ×
          </button>
        )}
      </div>
      <p>{shown.error}</p>
      <div className="resume-blocker-actions">
        <button type="button" onClick={() => onInspect(target)}>
          {localizedAction}
        </button>
      </div>
    </section>
  );
}

export function WorkButton({ api, post, onChat, project = "", entity = "", projects = [], entities = [] }: any) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) setOpen(false);
    };
    if (open) window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);
  return (
    <>
      <button onClick={() => setOpen(true)}>{t('workCtrl.workButton')}</button>
      {open &&
        createPortal(
          <div className="work-overlay" onClick={() => setOpen(false)}>
            <div
              role="dialog"
              aria-label={t('workCtrl.dialogAria')}
              className="work-dialog"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="work-dialog-head">
                <strong>{t('workCtrl.dialogHeading')}</strong>
                <button onClick={() => setOpen(false)}>{t('common.close')}</button>
              </div>
              <LazyWorkBoard
                api={api}
                post={post}
                project={project}
                entity={entity}
                projects={projects}
                entities={entities}
                onChat={(id: string) => {
                  setOpen(false);
                  onChat(id);
                }}
              />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
