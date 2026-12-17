import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { FileLink } from './file-preview';
import { useI18n } from './i18n/index.ts';

type Picture = { src: string; name: string };
const PreviewContext = createContext<(picture: Picture) => void>(() => {});

export function ImagePreviewProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [picture, setPicture] = useState<Picture | null>(null);
  const [zoom, setZoom] = useState(false);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const close = () => setPicture(null);
  useEffect(() => {
    if (!picture) return;
    dialog.current?.showModal();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && dialog.current?.contains(document.activeElement)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      if (trigger.current?.isConnected) trigger.current.focus();
    };
  }, [picture]);
  return (
    <PreviewContext.Provider
      value={(next) => {
        trigger.current = document.activeElement as HTMLElement;
        setZoom(false);
        setFailed(false);
        setPicture(next);
      }}
    >
      {children}
      {picture &&
        createPortal(
          <dialog
            ref={dialog}
            className="image-preview"
            aria-label={t('img.dialogAria')}
            onCancel={(e) => {
              e.preventDefault();
              close();
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) close();
            }}
          >
            <div className="image-preview-frame">
              <header>
                <strong>{picture.name}</strong>
                <button onClick={() => setZoom(!zoom)}>
                  {zoom ? t('img.fit') : t('img.fullSize')}
                </button>
                <a href={picture.src} download={picture.name}>
                  {t('img.download')}
                </a>
                <button aria-label={t('img.closeAria')} onClick={close}>
                  ✕
                </button>
              </header>
              <div
                className={"image-preview-canvas" + (zoom ? " zoomed" : "")}
                onClick={(e) => {
                  if (e.target === e.currentTarget) close();
                }}
              >
                {failed ? (
                  <p role="alert">
                    {t('img.loadFailed')}
                  </p>
                ) : (
                  <img
                    src={picture.src}
                    alt={picture.name}
                    onError={() => setFailed(true)}
                  />
                )}
              </div>
            </div>
          </dialog>,
          document.body,
        )}
    </PreviewContext.Provider>
  );
}

export function PreviewImage({
  src,
  name,
  className = "",
}: Picture & { name: string; className?: string }) {
  const open = useContext(PreviewContext);
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={"image-thumbnail " + className}
      aria-label={t('img.viewAria', { name })}
      onClick={() => open({ src, name })}
    >
      <img src={src} alt={name} loading="lazy" decoding="async" />
    </button>
  );
}

export function FileAttachment({
  file,
  className = "attachment",
}: {
  file: any;
  className?: string;
}) {
  const { t } = useI18n();
  return <FileLink file={file} className={className + (file.mime?.startsWith('image/')?' image-attachment':'')}>
    {file.mime?.startsWith('image/') && <img src={'/api/files/'+file.id} alt={file.name} loading="lazy" decoding="async"/>}
    <span>{file.name || t('attach.fileFallback')}{file.name && /\.html?$/i.test(file.name)?' ↗':''}</span>
  </FileLink>;
}
