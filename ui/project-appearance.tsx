import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { browserStorage } from "./local-store";
import { detectLaneIcon, detectModelVendor, type LaneIconKind, type ModelVendor } from "./ui-format-helpers";
import { useI18n, type CoreMessageKey } from "./i18n/index.ts";
import "./project-appearance.css";
export { detectLaneIcon, detectModelVendor, type LaneIconKind, type ModelVendor };

const icons = [
  ["folder", "appearance.icon.folder"], ["code", "appearance.icon.code"], ["server", "appearance.icon.server"],
  ["network", "appearance.icon.network"], ["chat", "appearance.icon.chat"], ["book", "appearance.icon.book"],
  ["image", "appearance.icon.image"], ["chart", "appearance.icon.chart"], ["tools", "appearance.icon.tools"],
  ["layers", "appearance.icon.layers"], ["globe", "appearance.icon.globe"], ["spark", "appearance.icon.spark"],
] as const satisfies ReadonlyArray<readonly [string, CoreMessageKey]>;
const colors = [
  ["default", "appearance.color.default", "#9eb5c4"], ["blue", "appearance.color.blue", "#83cce9"],
  ["teal", "appearance.color.teal", "#8fcac9"], ["green", "appearance.color.green", "#a5c5a8"],
  ["violet", "appearance.color.violet", "#bcacd8"], ["sand", "appearance.color.sand", "#d8bf96"],
  ["rose", "appearance.color.rose", "#d8a5b6"],
] as const satisfies ReadonlyArray<readonly [string, CoreMessageKey, string]>;
type IconName = (typeof icons)[number][0];
type ColorName = (typeof colors)[number][0];
type Appearance = { icon: IconName; color: ColorName };
type ProjectRef = string | { id: string; name?: string };
const defaults: Appearance = { icon: "folder", color: "default" };
const changes = new Set<() => void>();
const storageKey = (project: string) => "aw-project-appearance:" + encodeURIComponent(project);

function readAppearance(raw: string | null): Appearance {
  try {
    const saved = JSON.parse(raw || "null");
    return {
      icon: icons.some(([id]) => id === saved?.icon) ? saved.icon : defaults.icon,
      color: colors.some(([id]) => id === saved?.color) ? saved.color : defaults.color,
    };
  } catch { return defaults; }
}

function useAppearance(project: string) {
  const raw = useSyncExternalStore(
    listener => {
      changes.add(listener);
      const changed = (event: StorageEvent) => {
        if (event.key === null || event.key === storageKey(project)) listener();
      };
      window.addEventListener("storage", changed);
      return () => { changes.delete(listener); window.removeEventListener("storage", changed); };
    },
    () => browserStorage.getItem(storageKey(project)),
    () => null,
  );
  return readAppearance(raw);
}

function ProjectIcon({ name }: { name: IconName }) {
  const shapes: Record<IconName, React.ReactNode> = {
    folder: <path d="M3 6h6l2 2h10v12H3Z" />,
    code: <><path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16" /></>,
    server: <><rect x="3" y="4" width="18" height="6" rx="1.5" /><rect x="3" y="14" width="18" height="6" rx="1.5" /><path d="M6 7h.01M6 17h.01m4-10h8m-8 10h8" /></>,
    network: <><rect x="8" y="3" width="8" height="6" rx="1" /><path d="M12 9v5M5 17v-3h14v3" /><rect x="2" y="17" width="6" height="4" rx="1" /><rect x="16" y="17" width="6" height="4" rx="1" /></>,
    chat: <path d="M4 4h16v12H9l-5 4Zm4 4h8m-8 4h5" />,
    book: <><path d="M12 5c-3-2-6-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1Zm0 0v15" /></>,
    image: <><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8" cy="8" r="1.5" /><path d="m3 17 6-5 4 3 4-5 4 5" /></>,
    chart: <path d="M4 3v18h17M8 17v-5m5 5V8m5 9V4" />,
    tools: <><path d="m14 6 4-3a6 6 0 0 1-7 8L4 20a2 2 0 0 1-3-3l9-7a6 6 0 0 1 4-8Z" /></>,
    layers: <path d="m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5" />,
    globe: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>,
    spark: <path d="m12 2 2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5Z" />,
  };
  return <svg className="project-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{shapes[name]}</svg>;
}

export type FolderDisclosureState = "empty" | "collapsed" | "expanded";

export function FolderDisclosureIcon({
  state,
  className = "project-icon folder-disclosure-icon",
}: {
  state: FolderDisclosureState;
  className?: string;
}) {
  const fillOpacity = state === "expanded" ? 0.15 : state === "collapsed" ? 0.07 : 0;
  return (
    <svg
      className={`${className} state-${state}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M2.5 6.4a2 2 0 0 1 2-2h4.7l2 2.1h8.3a2 2 0 0 1 2 2v9.4a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2Z"
        fill="currentColor"
        fillOpacity={fillOpacity}
      />
      {state !== "empty" && (
        <path
          className="folder-disclosure-arrow"
          d="M9.9 10.2 L15.0 13.3 L9.9 16.4 Z"
          fill="currentColor"
          stroke="none"
        />
      )}
    </svg>
  );
}

export function ProjectGlyph({
  project,
  pinned = false,
  disclosure,
  className = "",
}: {
  project: ProjectRef;
  pinned?: boolean;
  disclosure?: FolderDisclosureState;
  className?: string;
}) {
  const { t } = useI18n();
  const id = typeof project === "string" ? project : project.id;
  const appearance = useAppearance(id);
  const useFolderDisclosure = Boolean(disclosure && appearance.icon === "folder");
  const showCornerDisclosure = Boolean(
    disclosure && disclosure !== "empty" && appearance.icon !== "folder",
  );
  return (
    <span
      className={
        "project-appearance-glyph" +
        (useFolderDisclosure ? " has-folder-disclosure" : "") +
        (className ? " " + className : "")
      }
      style={{ color: colors.find(([color]) => color === appearance.color)![2] }}
      data-project-icon={appearance.icon}
      data-project-color={appearance.color}
      data-disclosure-state={disclosure}
      aria-hidden="true"
    >
      {useFolderDisclosure ? (
        <FolderDisclosureIcon state={disclosure!} />
      ) : (
        <ProjectIcon name={appearance.icon} />
      )}
      {showCornerDisclosure && (
        <span className={"project-glyph-disclosure-badge state-" + disclosure}>
          <svg viewBox="0 0 10 10" width="8" height="8" aria-hidden="true" focusable="false">
            <path className="folder-disclosure-arrow" d="M3 2 L8 5 L3 8 Z" fill="currentColor" />
          </svg>
        </span>
      )}
      {pinned && <span className="project-pinned-glyph" title={t('appearance.pinned')}>★</span>}
    </span>
  );
}

function VendorIcon({ vendor }: { vendor: LaneIconKind }) {
  if (vendor === "gemini") {
    // Official Google Gemini 4-point star sparkle mark
    return (
      <svg className="project-icon vendor-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
        <path d="M12 1.8c.55 5.45 4.75 9.65 10.2 10.2-5.45.55-9.65 4.75-10.2 10.2-.55-5.45-4.75-9.65-10.2-10.2 5.45-.55 9.65-4.75 10.2-10.2Z" />
      </svg>
    );
  }
  if (vendor === "google") {
    // Crisp geometric letter "G" (kept for Opus / Sonnet via Google)
    return (
      <svg className="project-icon vendor-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
        <path d="M21.35 11.1h-9.18v2.92h5.35c-.24 1.38-1.02 2.55-2.18 3.33-.98.65-2.22 1.03-3.64 1.03-2.8 0-5.18-1.89-6.03-4.44a6.26 6.26 0 0 1 0-3.88c.85-2.55 3.23-4.44 6.03-4.44 1.54 0 2.91.53 4 1.56l2.19-2.19C16.36 3.55 14.3 2.7 11.7 2.7 7.12 2.7 3.24 5.83 2.26 10.03a9.28 9.28 0 0 0 0 3.94c.98 4.2 4.86 7.33 9.44 7.33 2.72 0 5-.9 6.66-2.44 1.88-1.74 2.97-4.3 2.97-7.33 0-.49-.05-.96-.13-1.43Z" />
      </svg>
    );
  }
  if (vendor === "openai") {
    // Canonical 6-petal OpenAI Blossom mark
    return (
      <svg className="project-icon vendor-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
        <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
      </svg>
    );
  }
  if (vendor === "anthropic") {
    // Anthropic / Claude starburst mark
    return (
      <svg className="project-icon vendor-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true" focusable="false">
        <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" />
        <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (vendor === "local") {
    // Local Model chip mark
    return (
      <svg className="project-icon vendor-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <rect x="6" y="6" width="12" height="12" rx="2" />
        <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" />
        <path d="M9 2v4m6-4v4M9 18v4m6-4v4M2 9h4m-4 6h4M18 9h4m-4 6h4" />
      </svg>
    );
  }
  return <ProjectIcon name="chat" />;
}

/** Entities show their model vendor logo, while parent projects keep the chosen project icon. */
export function EntityGlyph({
  pinned = false,
  className = "",
  model,
  engine,
}: {
  pinned?: boolean;
  className?: string;
  model?: string | null;
  engine?: string | null;
}) {
  const { t } = useI18n();
  const iconKind = detectLaneIcon(model, engine);
  return <span className={`project-appearance-glyph entity-appearance-glyph vendor-${iconKind} ${className}`} data-entity-icon={iconKind === "default" ? "chat" : iconKind} data-entity-vendor={iconKind} aria-hidden="true">
    <VendorIcon vendor={iconKind} />
    {pinned && <span className="project-pinned-glyph" title={t('appearance.pinned')}>★</span>}
  </span>;
}

/** A small menu entry; its dialog lives outside the sidebar clipping area. */
export function ProjectAppearanceButton({ project, projectName }: { project?: ProjectRef | null; projectName?: string }) {
  const { t } = useI18n();
  const projectId = typeof project === "string" ? project : project?.id || "";
  const projectLabel =
    (typeof project === "object" && project?.name?.trim()) ||
    projectName?.trim() ||
    t('projects.projectFallback');
  const appearance = useAppearance(projectId);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Appearance>(defaults);
  const [savedInMemory, setSavedInMemory] = useState(false);
  const storageWarning = useSyncExternalStore(browserStorage.subscribe, browserStorage.warning);
  const dialog = useRef<HTMLDialogElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId(), scopeId = useId();
  useEffect(() => { setOpen(false); setSavedInMemory(false); }, [projectId]);
  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    dialog.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
    return () => {
      const button = trigger.current;
      // A click inside the portal can close the sidebar's disclosure menu.
      // Return to its visible summary instead of focusing a hidden menu item.
      const closedMenu = button?.closest<HTMLDetailsElement>("details:not([open])");
      (closedMenu?.querySelector<HTMLElement>("summary") || button)?.focus();
    };
  }, [open]);
  const save = () => {
    browserStorage.setItem(storageKey(projectId), JSON.stringify(draft));
    for (const listener of changes) listener();
    if (browserStorage.warning()) setSavedInMemory(true);
    else setOpen(false);
  };
  return <>
    <button type="button" className="project-appearance-button" ref={trigger} disabled={!projectId} aria-haspopup="dialog" title={projectId ? t('appearance.buttonTitle', { project: projectLabel }) : t('appearance.selectProjectFirst')} onClick={() => { setDraft(appearance); setSavedInMemory(false); setOpen(true); }}>
      <ProjectIcon name={appearance.icon} /><span>{t('appearance.buttonLabel')}</span>
    </button>
    {open && createPortal(<dialog className="project-appearance-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={scopeId} onCancel={event => { event.preventDefault(); setOpen(false); }} onClick={event => { if (event.target === event.currentTarget) setOpen(false); }}>
      <div className="project-appearance-heading"><h2 id={titleId}>{t('appearance.dialogTitle')}</h2><button type="button" aria-label={t('appearance.closeAria')} onClick={() => setOpen(false)}>×</button></div>
      <div className="project-appearance-preview" style={{ color: colors.find(([color]) => color === draft.color)![2] }}><ProjectIcon name={draft.icon} /><strong><bdi>{projectLabel}</bdi></strong></div>
      <p id={scopeId} className="project-appearance-scope">{t('appearance.scopeNote')}</p>
      <fieldset><legend>{t('appearance.iconLegend')}</legend><div className="project-icon-options">{icons.map(([icon, labelKey]) => { const label = t(labelKey); return <button type="button" key={icon} aria-label={label} aria-pressed={draft.icon === icon} title={label} onClick={() => setDraft(old => ({ ...old, icon }))}><ProjectIcon name={icon} /><span>{label}</span></button>; })}</div></fieldset>
      <fieldset><legend>{t('appearance.colorLegend')}</legend><div className="project-color-options">{colors.map(([color, labelKey, hex]) => { const label = t(labelKey); return <button type="button" key={color} aria-label={label} aria-pressed={draft.color === color} title={label} onClick={() => setDraft(old => ({ ...old, color }))}><span className="project-color-swatch" style={{ background: hex }} aria-hidden="true" />{draft.color === color && <span className="project-color-check" aria-hidden="true">✓</span>}</button>; })}</div></fieldset>
      {storageWarning && <p className="project-appearance-warning" role="status">{savedInMemory ? t('appearance.savedInTabPrefix') : ""}{t('appearance.storageWarning')}</p>}
      <div className="project-appearance-actions"><button type="button" onClick={() => setDraft(defaults)}>{t('appearance.reset')}</button><span /><button type="button" onClick={() => setOpen(false)}>{savedInMemory ? t('common.close') : t('common.cancel')}</button><button type="button" className="primary" onClick={save}>{t('common.save')}</button></div>
    </dialog>, document.body)}
  </>;
}
