import React, { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {createPortal} from 'react-dom';
import Markdown, {defaultUrlTransform} from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  documentFragment, documentLinkPath, isDirectDownloadDocumentLink,
  isDocumentLink, isLineReferenceFragment, stripInvisibleUrlChars,
} from '../src/document-links';
import type {readDocument} from '../src/document-reader';
import {userQuoteBoundaries} from './user-quotes';
import {FileLink} from './file-preview';
import {fileIdFromUrl} from './file-preview-data';
import {useI18n, translateServerError} from './i18n/index.ts';

type DocumentRequest = {path:string; project:string; base:string};
type DocumentOpenRequest = DocumentRequest & {directDownload:boolean; downloadName?:string};
type DocumentErrorInfo = {message:string; code?:string; errorKey?:string; errorParams?:Record<string,unknown>; localPath?:string; downloadable?:boolean};
type DocumentResult = {request:DocumentRequest} & (
  {data:ReturnType<typeof readDocument>; error?:never} | {error:DocumentErrorInfo; data?:never}
);

export function isDownloadableDocumentResult(
  result: {data?: {kind?: string}; error?: {code?: string; downloadable?: boolean}},
): boolean {
  if (result.data?.kind === 'download') return true;
  return Boolean(
    result.error &&
    (result.error.code === 'textSize' || result.error.code === 'DOCUMENT_TOO_LARGE') &&
    result.error.downloadable === true,
  );
}
export const DocumentScope = createContext('');
const DocumentOpen = createContext<((request:DocumentOpenRequest)=>void)|null>(null);

function formatLocalDocumentPath(raw: string): string {
  const value = documentLinkPath(raw);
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
  const [stack,setStack]=useState<DocumentRequest[]>([]), [loaded,setLoaded]=useState<DocumentResult|null>(null);
  const [zoom,setZoom]=useState(false), [imageError,setImageError]=useState(false), [copyState,setCopyState]=useState<''|'ok'|'fail'>('');
  const dialog=useRef<HTMLDialogElement>(null), body=useRef<HTMLDivElement>(null), trigger=useRef<HTMLElement|null>(null), copyTimer=useRef<number|undefined>(undefined);
  const probes=useRef(new Map<string,{controller:AbortController;seq:number}>());
  const navSeq=useRef(0);
  const current=stack.at(-1), visible=!!current;
  const result=loaded?.request===current ? loaded : null;
  const data=result?.data, error=result?.error;
  const cancelProbes=useCallback(()=>{
    navSeq.current+=1;
    for (const entry of probes.current.values()) entry.controller.abort();
    probes.current.clear();
  },[]);
  useEffect(()=>cancelProbes,[cancelProbes]);
  const close=useCallback(()=>{
    cancelProbes();
    setLoaded(null);
    setStack([]);
  },[cancelProbes]);
  const load=useCallback(async (request:DocumentRequest, signal:AbortSignal):Promise<DocumentResult>=>{
    try {
      const data=await api('/document?'+new URLSearchParams(request),{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
      if (!['text','image','download','directory'].includes(data?.kind)) return {request,error:{message:''}};
      return {request,data};
    } catch (e:any) {
      return {request,error:{
        message: e?.message || '',
        ...(typeof e?.code==='string'?{code:e.code}:{}),
        ...(typeof e?.errorKey==='string'?{errorKey:e.errorKey}:{}),
        ...(e?.errorParams && typeof e.errorParams==='object'?{errorParams:e.errorParams}:{}),
        ...(typeof e?.localPath==='string'?{localPath:e.localPath}:{}),
        ...(e?.downloadable===true?{downloadable:true}:{}),
      }};
    }
  },[api]);
  const show=useCallback((request:DocumentRequest, initial:DocumentResult|null=null)=>{
    setLoaded(initial);
    setStack(old=>{
      if(!old.length)trigger.current=document.activeElement as HTMLElement;
      return [...old,request];
    });
  },[]);
  const open=useCallback(async ({directDownload,downloadName,...request}:DocumentOpenRequest)=>{
    const seq=++navSeq.current;
    if (!directDownload) return show(request);
    const params=new URLSearchParams(request).toString();
    const existing=probes.current.get(params);
    if (existing) {
      existing.seq=seq;
      return;
    }
    const controller=new AbortController();
    const probeEntry={controller,seq};
    probes.current.set(params,probeEntry);
    try {
      const probe=await load(request,controller.signal);
      if (controller.signal.aborted) return;
      if (isDownloadableDocumentResult(probe)) {
        const fileName =
          probe.data?.kind === 'download'
            ? probe.data.name
            : downloadName || titleFromDocumentPath(request.path);
        const link=document.createElement('a');
        link.href='/api/document/download?'+params;
        link.download=fileName;
        link.hidden=true;
        (dialog.current || document.body).appendChild(link);
        try { link.click(); } finally { link.remove(); }
        return;
      }
      if (probeEntry.seq!==navSeq.current) return;
      show(request,probe);
    } finally {
      if (probes.current.get(params)===probeEntry) probes.current.delete(params);
    }
  },[load,show]);
  useEffect(()=>{
    if(!visible)return;
    dialog.current?.showModal();
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape' && dialog.current?.contains(document.activeElement)){e.preventDefault();e.stopImmediatePropagation();close();}};
    window.addEventListener('keydown',key,true);
    return()=>{window.removeEventListener('keydown',key,true);if(trigger.current?.isConnected)trigger.current.focus({preventScroll:true});};
  },[visible,close]);
  useEffect(()=>{
    setZoom(false);setImageError(false);setCopyState('');
    if(copyTimer.current!==undefined){window.clearTimeout(copyTimer.current);copyTimer.current=undefined;}
  },[current]);
  useEffect(()=>{
    if(!current || result)return;
    const controller=new AbortController();
    void load(current,controller.signal).then(value=>{if(!controller.signal.aborted)setLoaded(value);});
    return()=>controller.abort();
  },[current,load,result]);
  useEffect(()=>()=>{if(copyTimer.current!==undefined)window.clearTimeout(copyTimer.current);},[]);
  useEffect(()=>{
    if(!data || !body.current)return;
    body.current.scrollTop=0;
    if(data.fragment && !isLineReferenceFragment(data.fragment)) {
      const target=[...body.current.querySelectorAll('[id]')].find(n=>n.id===data.fragment || n.id===documentFragment(data.fragment));
      if(target)body.current.scrollTop=target.getBoundingClientRect().top-body.current.getBoundingClientRect().top+body.current.scrollTop;
    }
  },[data]);
  const isImage = data?.kind === 'image';
  const isDownload = data?.kind === 'download';
  const isDirectory = data?.kind === 'directory';
  const isText = data?.kind === 'text';
  const isOversizedDownloadable =
    (error?.code === 'textSize' || error?.code === 'DOCUMENT_TOO_LARGE') &&
    error.downloadable === true;
  const downloadUrl = (isDownload || isText || isOversizedDownloadable) && current
    ? '/api/document/download?' + new URLSearchParams(current)
    : '';
  const rawImageUrl = isImage && current ? '/api/document/raw?' + new URLSearchParams(current) : '';
  const downloadImageUrl = rawImageUrl ? rawImageUrl + '&download=1' : '';
  const protectedPath = error?.code === 'DOCUMENT_PROTECTED'
    ? (error.localPath || (current ? formatLocalDocumentPath(current.path) : ''))
    : '';
  const copyablePath = isDirectory ? data.path : protectedPath;
  const headerName = data?.name || (current ? titleFromDocumentPath(current.path) : '') || t('doc.fallbackTitle');
  const headerTitle = data?.path || protectedPath || current?.path || '';
  const localizedError = error ? translateServerError(error, 'document', locale, error.message || t('doc.readFailed')) : '';
  async function copyCurrentPath() {
    if (!copyablePath) return;
    const ok = await copyTextInDialog(copyablePath, dialog.current);
    setCopyState(ok ? 'ok' : 'fail');
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    if (ok) copyTimer.current = window.setTimeout(() => setCopyState(''), 2500);
  }
  return <DocumentOpen.Provider value={open}>{children}{current && createPortal(
    <dialog ref={dialog} className="document-preview" aria-label={t('doc.dialogAria')} onCancel={e=>{e.preventDefault();close();}} onClick={e=>{if(e.target===e.currentTarget)close();}}>
      <div className="document-preview-frame">
        <header>
          {stack.length>1 && <button aria-label={t('doc.backAria')} onClick={()=>{navSeq.current+=1;setStack(old=>old.slice(0,-1));}}><span className="rtl-flip" aria-hidden="true">&larr;</span></button>}
          <strong title={headerTitle}>{headerName}</strong>
          {isImage && <button type="button" onClick={()=>setZoom(v=>!v)}>{zoom?t('img.fit'):t('img.fullSize')}</button>}
          {isDirectory && copyablePath && (
            <button type="button" onClick={()=>{void copyCurrentPath();}}>
              {copyState==='ok' ? t('doc.pathCopied') : t('doc.copyPath')}
            </button>
          )}
          {isImage ? <a className="document-download" href={downloadImageUrl} download={data.name}>{t('img.download')}</a>
            : downloadUrl ? <a className="document-download" href={downloadUrl} download={headerName}>{t('img.download')}</a>
            : null}
          <button type="button" aria-label={t('doc.closeAria')} onClick={close}>✕</button>
        </header>
        <div ref={body} className="document-preview-body">
          {error ? (error.code === 'DOCUMENT_PROTECTED' ? (
            <div className="document-protected-box" role="alert">
              <p className="document-protected-message">{localizedError}</p>
              {protectedPath && (
                <div className="document-protected-path-row">
                  <code className="document-protected-path">{protectedPath}</code>
                  <button type="button" onClick={()=>{void copyCurrentPath();}}>
                    {copyState==='ok' ? t('doc.pathCopied') : t('doc.copyPath')}
                  </button>
                </div>
              )}
              {copyState==='fail' && <p className="document-copy-hint">{t('doc.copyFallbackHint')}</p>}
            </div>
          ) : (
            <p role="alert">
              {localizedError}{' '}
              {isOversizedDownloadable && downloadUrl && (
                <>
                  <a href={downloadUrl} download={headerName}>{t('preview.downloadOriginal')}</a>{' '}
                </>
              )}
              <button type="button" onClick={()=>setLoaded(null)}>{t('common.retry')}</button>
            </p>
          )) : !data ? <p role="status">{t('doc.loading')}</p> : isDirectory ? <>
            <div className="document-dir-meta">
              <p className="document-path" dir="ltr">{data.path}</p>
              <span className="document-dir-count">{t('doc.dirSummary', {count: data.entries.length})}</span>
            </div>
            {copyState==='fail' && <p className="document-copy-hint">{t('doc.copyFallbackHint')}</p>}
            {data.truncated && <p className="document-dir-notice">{t('doc.dirTruncated', {count: data.entries.length})}</p>}
            {(data.parentTarget || data.entries.length > 0) && (
            <ul className="document-dir-list" aria-label={t('doc.dirListAria')}>
              {data.parentTarget && (
                <li>
                  <a
                    className="document-dir-entry is-dir is-parent"
                    href={'/api/document?' + new URLSearchParams({path: data.parentTarget, project: current.project, base: ''})}
                    title={data.parentPath || t('doc.dirParent')}
                    onClick={(e) => {
                      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                      e.preventDefault();
                      open({path: data.parentTarget!, project: current.project, base: '', directDownload: false});
                    }}
                  >
                    <span className="document-dir-icon" aria-hidden="true">
                      <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M1.8 4.2A1.2 1.2 0 0 1 3 3h3l1.4 1.5H13a1.2 1.2 0 0 1 1.2 1.2v6.1A1.2 1.2 0 0 1 13 13H3a1.2 1.2 0 0 1-1.2-1.2z"/>
                      </svg>
                    </span>
                    <span className="document-dir-name">..</span>
                    <span className="document-dir-trailing">{t('doc.dirParent')}</span>
                  </a>
                </li>
              )}
              {data.entries.map((entry) => {
                const isChildDir = entry.kind === 'directory';
                const isDirectDl = !isChildDir && entry.previewKind === 'download';
                const reqParams = {path: entry.target, project: current.project, base: ''};
                return (
                  <li key={entry.path}>
                    <a
                      className={'document-dir-entry' + (isChildDir ? ' is-dir' : ' is-file')}
                      href={(isDirectDl ? '/api/document/download?' : '/api/document?') + new URLSearchParams(reqParams)}
                      download={isDirectDl ? entry.name : undefined}
                      title={entry.path}
                      onClick={(e) => {
                        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                        e.preventDefault();
                        open({...reqParams, directDownload: !isChildDir, downloadName: isChildDir ? undefined : entry.name});
                      }}
                    >
                      <span className="document-dir-icon" aria-hidden="true">
                        {isChildDir ? (
                          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M1.8 4.2A1.2 1.2 0 0 1 3 3h3l1.4 1.5H13a1.2 1.2 0 0 1 1.2 1.2v6.1A1.2 1.2 0 0 1 13 13H3a1.2 1.2 0 0 1-1.2-1.2z"/>
                          </svg>
                        ) : (
                          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M4 2h5.2L13 5.8V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"/>
                            <path d="M9 2v4h4"/>
                          </svg>
                        )}
                      </span>
                      <span className="document-dir-name" dir="auto">{entry.name}</span>
                      {isChildDir ? (
                        <span className="document-dir-trailing" aria-hidden="true">
                          <span className="document-dir-chevron rtl-flip">
                            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M6 3.5L10.5 8 6 12.5"/>
                            </svg>
                          </span>
                        </span>
                      ) : (
                        <span className="document-dir-trailing" dir="ltr">
                          {typeof entry.size === 'number' ? fmt.bytes(entry.size) : ''}
                          {isDirectDl ? ' ↓' : ''}
                        </span>
                      )}
                    </a>
                  </li>
                );
              })}
            </ul>
            )}
            {data.entries.length === 0 && <p className="document-dir-empty">{t('doc.dirEmpty')}</p>}
          </> : isDownload ? <>
            <p className="document-path">{data.path} - {fmt.bytes(data.size)}</p>
            <p>{t('preview.unsupportedBody')} <a href={downloadUrl} download={data.name}>{t('preview.downloadOriginal')}</a></p>
          </> : isImage ? <>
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
          const directDownload = isDirectDownloadDocumentLink(href);
          return (
            <a
              href={(directDownload ? '/api/document/download?' : '/api/document?') + new URLSearchParams(request)}
              download={directDownload ? titleFromDocumentPath(href) || true : undefined}
              title={title || (directDownload ? t('preview.download') : t('doc.openLinkTitle'))}
              onClick={(e) => {
                if (!open || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                open({...request, directDownload});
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
