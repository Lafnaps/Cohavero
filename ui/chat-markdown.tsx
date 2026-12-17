import React, { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {createPortal} from 'react-dom';
import Markdown, {defaultUrlTransform} from "react-markdown";
import remarkGfm from "remark-gfm";
import {documentFragment, isDocumentLink, stripInvisibleUrlChars} from '../src/document-links';
import {userQuoteBoundaries} from './user-quotes';
import {FileLink} from './file-preview';
import {fileIdFromUrl} from './file-preview-data';
import {useI18n, translateServerError} from './i18n/index.ts';

type DocumentRequest = {path:string; project:string; base:string};
type DocumentErrorInfo = {message:string; code?:string; errorKey?:string; errorParams?:Record<string,unknown>; localPath?:string};
export const DocumentScope = createContext('');
const DocumentOpen = createContext<((request:DocumentRequest)=>void)|null>(null);

function formatLocalDocumentPath(raw: string): string {
  if (!raw) return '';
  let value = raw.trim();
  try { value = decodeURIComponent(value); } catch { /* keep raw if malformed */ }
  const hash = value.indexOf('#');
  if (hash >= 0) value = value.slice(0, hash);
  value = value.replace(/:(\d+)(?::\d+)?$/, '');
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      if (!url.hostname) value = decodeURIComponent(url.pathname);
    } catch { /* keep value */ }
  }
  if (/^\/[a-z]:[\\/]/i.test(value)) value = value.slice(1);
  if (/^[a-z]:[\\/]/i.test(value)) return value.replaceAll('/', '\\');
  return value;
}

function titleFromDocumentPath(raw: string): string {
  const local = formatLocalDocumentPath(raw);
  const parts = local.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || '';
}

async function copyTextInDialog(text: string, container: HTMLElement | null): Promise<boolean> {
  if (!text) return false;
  if (typeof window !== 'undefined' && window.isSecureContext && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through to textarea */ }
  }
  try {
    const prev = document.activeElement as HTMLElement | null;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '0';
    ta.style.opacity = '0';
    (container || document.body).appendChild(ta);
    ta.focus({preventScroll: true});
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    if (prev?.isConnected) prev.focus({preventScroll: true});
    return ok;
  } catch {
    return false;
  }
}

function headingIds() {
  return (tree:any) => {
    const text=(node:any):string=>node.value || (node.children||[]).map(text).join('');
    const counts=new Map<string,number>();
    const walk=(node:any)=>{
      if(node.type==='heading') {
        const id=documentFragment(text(node)), count=counts.get(id)||0; counts.set(id,count+1);
        node.data={...node.data,hProperties:{...node.data?.hProperties,id:id+(count?'-'+count:'')}};
      }
      (node.children||[]).forEach(walk);
    };walk(tree);
  };
}

export function DocumentPreviewProvider({api,children}:{api:(url:string,init?:RequestInit)=>Promise<any>;children:React.ReactNode}) {
  const {locale, t, fmt} = useI18n();
  const [stack,setStack]=useState<DocumentRequest[]>([]), [data,setData]=useState<any>(null), [error,setError]=useState<DocumentErrorInfo|null>(null), [retry,setRetry]=useState(0);
  const [zoom,setZoom]=useState(false), [imageError,setImageError]=useState(false), [copyState,setCopyState]=useState<''|'ok'|'fail'>('');
  const dialog=useRef<HTMLDialogElement>(null), body=useRef<HTMLDivElement>(null), trigger=useRef<HTMLElement|null>(null), copyTimer=useRef<number|undefined>(undefined);
  const current=stack.at(-1), visible=!!current;
  const close=()=>setStack([]);
  const open=useCallback((request:DocumentRequest)=>setStack(old=>{
    if(!old.length)trigger.current=document.activeElement as HTMLElement;
    return [...old,request];
  }),[]);
  useEffect(()=>{
    if(!visible)return;
    dialog.current?.showModal();
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape' && dialog.current?.contains(document.activeElement)){e.preventDefault();e.stopImmediatePropagation();setStack([]);}};
    window.addEventListener('keydown',key,true);
    return()=>{window.removeEventListener('keydown',key,true);if(trigger.current?.isConnected)trigger.current.focus({preventScroll:true});};
  },[visible]);
  useEffect(()=>{
    setData(null);setError(null);setZoom(false);setImageError(false);setCopyState('');
    if(copyTimer.current!==undefined){window.clearTimeout(copyTimer.current);copyTimer.current=undefined;}
    if(!current)return;
    const controller=new AbortController();
    void api('/document?'+new URLSearchParams(current),{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])})
      .then(value=>{if(!controller.signal.aborted)setData(value);})
      .catch(e=>{
        if(!controller.signal.aborted) {
          setError({
            message: e?.message || '',
            ...(typeof e?.code==='string'?{code:e.code}:{}),
            ...(typeof e?.errorKey==='string'?{errorKey:e.errorKey}:{}),
            ...(e?.errorParams && typeof e.errorParams==='object'?{errorParams:e.errorParams}:{}),
            ...(typeof e?.localPath==='string'?{localPath:e.localPath}:{}),
          });
        }
      });
    return()=>controller.abort();
  },[current,api,retry]);
  useEffect(()=>()=>{if(copyTimer.current!==undefined)window.clearTimeout(copyTimer.current);},[]);
  useEffect(()=>{
    if(!data || !body.current)return;
    body.current.scrollTop=0;
    if(data.fragment && !/^L\d+$/i.test(data.fragment)) {
      const target=[...body.current.querySelectorAll('[id]')].find(n=>n.id===data.fragment || n.id===documentFragment(data.fragment));
      if(target)body.current.scrollTop=target.getBoundingClientRect().top-body.current.getBoundingClientRect().top+body.current.scrollTop;
    }
  },[data]);
  function download(){
    if(!data || data.kind==='image')return;
    const url=URL.createObjectURL(new Blob([data.text],{type:'text/plain;charset=utf-8'}));
    const a=document.createElement('a');a.href=url;a.download=data.name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  const isImage = data?.kind === 'image';
  const rawImageUrl = isImage && current ? '/api/document/raw?' + new URLSearchParams(current) : '';
  const downloadImageUrl = rawImageUrl ? rawImageUrl + '&download=1' : '';
  const protectedPath = error?.code === 'DOCUMENT_PROTECTED'
    ? (error.localPath || (current ? formatLocalDocumentPath(current.path) : ''))
    : '';
  const headerName = data?.name || (current ? titleFromDocumentPath(current.path) : '') || t('doc.fallbackTitle');
  const headerTitle = data?.path || protectedPath || current?.path || '';
  const localizedError = error ? translateServerError(error, 'document', locale, error.message || t('doc.readFailed')) : '';
  async function copyProtectedPath() {
    if (!protectedPath) return;
    const ok = await copyTextInDialog(protectedPath, dialog.current);
    setCopyState(ok ? 'ok' : 'fail');
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    if (ok) copyTimer.current = window.setTimeout(() => setCopyState(''), 2500);
  }
  return <DocumentOpen.Provider value={open}>{children}{current && createPortal(
    <dialog ref={dialog} className="document-preview" aria-label={t('doc.dialogAria')} onCancel={e=>{e.preventDefault();close();}} onClick={e=>{if(e.target===e.currentTarget)close();}}>
      <div className="document-preview-frame">
        <header>
          {stack.length>1 && <button aria-label={t('doc.backAria')} onClick={()=>setStack(old=>old.slice(0,-1))}><span className="rtl-flip" aria-hidden="true">←</span></button>}
          <strong title={headerTitle}>{headerName}</strong>
          {isImage && <button type="button" onClick={()=>setZoom(v=>!v)}>{zoom?t('img.fit'):t('img.fullSize')}</button>}
          {isImage ? <a className="document-download" href={downloadImageUrl} download={data.name}>{t('img.download')}</a>
            : data ? <button type="button" onClick={download}>{t('img.download')}</button> : null}
          <button type="button" aria-label={t('doc.closeAria')} onClick={close}>✕</button>
        </header>
        <div ref={body} className="document-preview-body">
          {error ? (error.code === 'DOCUMENT_PROTECTED' ? (
            <div className="document-protected-box" role="alert">
              <p className="document-protected-message">{localizedError}</p>
              {protectedPath && (
                <div className="document-protected-path-row">
                  <code className="document-protected-path">{protectedPath}</code>
                  <button type="button" onClick={()=>{void copyProtectedPath();}}>
                    {copyState==='ok' ? t('doc.pathCopied') : t('doc.copyPath')}
                  </button>
                </div>
              )}
              {copyState==='fail' && <p className="document-copy-hint">{t('doc.copyFallbackHint')}</p>}
            </div>
          ) : (
            <p role="alert">{localizedError} <button type="button" onClick={()=>setRetry(n=>n+1)}>{t('common.retry')}</button></p>
          )) : !data ? <p role="status">{t('doc.loading')}</p> : isImage ? <>
            <p className="document-path">{data.path}{typeof data.size==='number' && data.size>=0 ? ' · ' + fmt.bytes(data.size) : ''}</p>
            <div className={'document-preview-image'+(zoom?' zoomed':'')}>
              {imageError
                ? <p role="alert">{t('img.loadFailed')} <a href={downloadImageUrl} download={data.name}>{t('doc.downloadOriginal')}</a></p>
                : <img src={rawImageUrl} alt={data.name} onError={()=>setImageError(true)}/>}
            </div>
          </> : <>
            <p className="document-path">{data.path}{data.line ? ' · ' + t('doc.lineRef', {line: data.line}) : ''}</p>
            {data.markdown ? <ChatMarkdown text={data.text} base={data.path} project={current.project}/> : <pre>{data.text}</pre>}
          </>}
        </div>
      </div>
    </dialog>,document.body)}</DocumentOpen.Provider>;
}

const REMARK_PLUGINS = [remarkGfm, headingIds];

// Status polling and typing a draft should not reparse every unchanged reply.
export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  project,
  base = '',
  userText = false,
}: {
  text: string;
  project?: string;
  base?: string;
  userText?: boolean;
}) {
  const {t} = useI18n();
  const inheritedProject=useContext(DocumentScope), open=useContext(DocumentOpen);
  const owner=project ?? inheritedProject;
  const urlTransform = useCallback(
    (url: string, key: string) => {
      if (key === 'href') {
        const attachmentId = fileIdFromUrl(url);
        if (attachmentId) return '/api/files/' + attachmentId;
        const cleaned = stripInvisibleUrlChars(url).trim();
        if (isDocumentLink(cleaned) || (base && cleaned.startsWith('#'))) return cleaned;
        return defaultUrlTransform(cleaned);
      }
      return defaultUrlTransform(url);
    },
    [base],
  );
  const components = useMemo(
    () => ({
      p: ({children}: {children?: React.ReactNode}) => <p dir="auto">{children}</p>,
      li: ({children, className}: {children?: React.ReactNode; className?: string}) => (
        <li dir="auto" className={className}>{children}</li>
      ),
      h1: ({id, children}: {id?: string; children?: React.ReactNode}) => <h1 id={id} dir="auto">{children}</h1>,
      h2: ({id, children}: {id?: string; children?: React.ReactNode}) => <h2 id={id} dir="auto">{children}</h2>,
      h3: ({id, children}: {id?: string; children?: React.ReactNode}) => <h3 id={id} dir="auto">{children}</h3>,
      h4: ({id, children}: {id?: string; children?: React.ReactNode}) => <h4 id={id} dir="auto">{children}</h4>,
      h5: ({id, children}: {id?: string; children?: React.ReactNode}) => <h5 id={id} dir="auto">{children}</h5>,
      h6: ({id, children}: {id?: string; children?: React.ReactNode}) => <h6 id={id} dir="auto">{children}</h6>,
      blockquote: ({children}: {children?: React.ReactNode}) => <blockquote className="chat-quote" dir="auto">{children}</blockquote>,
      a: ({href, children, title}: {href?: string; children?: React.ReactNode; title?: string}) => {
        if (!href) return <span title={title}>{children}</span>;
        const attachmentId = fileIdFromUrl(href);
        if (attachmentId)
          return (
            <FileLink inline file={{id: attachmentId, name: typeof children === 'string' && /\.[a-z0-9]{1,10}$/i.test(children) ? children : undefined}}>
              {children}
            </FileLink>
          );
        if (isDocumentLink(href) || (base && href.startsWith('#'))) {
          const request = {path: href, project: owner, base};
          return (
            <a
              href={'/api/document?' + new URLSearchParams(request)}
              title={title || t('doc.openLinkTitle')}
              onClick={(e) => {
                e.preventDefault();
                open?.(request);
              }}
            >
              {children}
            </a>
          );
        }
        return (
          <a href={href} title={title} target={href.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">
            {children}
          </a>
        );
      },
    }),
    [owner, base, open, t],
  );
  return (
    <Markdown remarkPlugins={REMARK_PLUGINS} urlTransform={urlTransform} components={components}>
      {userText ? userQuoteBoundaries(text) : text}
    </Markdown>
  );
});
