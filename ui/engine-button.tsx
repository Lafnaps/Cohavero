import React,{useEffect,useState} from "react";
import {createPortal} from "react-dom";
import {lazyPanel} from "./lazy-panel";
import {useI18n} from "./i18n/index.ts";
const EnginePanel=lazyPanel(()=>import("./engines").then(m=>({default:m.EnginePanel})));
export function EngineButton({ api, post }: any) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    if (open) window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [open]);
  return (
    <>
      <button onClick={() => setOpen(true)}>{t('sidebar.engines')}</button>
      {open &&
        createPortal(
          <div className="work-overlay" onClick={() => setOpen(false)}>
            <div
              className="work-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={t('sidebar.engines')}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="work-dialog-head">
                <strong>{t('sidebar.engines')}</strong>
                <button onClick={() => setOpen(false)}>{t('common.close')}</button>
              </div>
              <EnginePanel api={api} post={post} />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
