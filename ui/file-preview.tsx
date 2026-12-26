import React, {createContext, useContext, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import Markdown, {defaultUrlTransform} from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {stripInvisibleUrlChars} from '../src/document-links';
import {fileIdFromUrl,fileKind,imageMime,loadPreview,previewFrameUrl,previewUrl,validFileId,type FileRef} from './file-preview-data';
import './file-preview.css';
import {useI18n} from './i18n/index.ts';

const OpenFile = createContext<((file:FileRef)=>void)|null>(null);
export function FileLink({file,className='',children,inline=false}:{file:FileRef;className?:string;children?:React.ReactNode;inline?:boolean}) {
  const { t } = useI18n();
  const open = useContext(OpenFile), name = file.name || t('progress.attachment');
  if (!validFileId(file.id)) return <span>{children || name}</span>;
  const directDownload = Boolean((file.name || file.mime) && fileKind(file.name, file.mime) === 'unsupported');
  const separate = !file.name || fileKind(file.name,file.mime)==='html';
  return <span className={'file-attachment-actions'+(inline?' file-link-inline':'')}>
    {!directDownload && <a className={className} href={previewUrl(file)} target="_blank" rel="noopener noreferrer" aria-label={`${t('common.open')} ${name}`}
      onClick={e=>{if(open && !separate && e.button===0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey){e.preventDefault();open(file);}}}>
      {children || <span dir="ltr">{name}{separate?' ↗':''}</span>}
    </a>}
    <a className={directDownload ? className : 'file-download'} href={'/api/files/'+file.id} download={file.name || true}
      aria-label={`${t('preview.download')} ${name}`} title={t('preview.download')}>
      {directDownload ? children || <span dir="ltr">{name}</span> : <span aria-hidden="true">&darr;</span>}
    </a>
  </span>;
}
function FileContent({file,close}:{file:FileRef;close?:()=>void}) {
  const { t } = useI18n();
  const [data,setData] = useState<Awaited<ReturnType<typeof loadPreview>>|null>(null), [error,setError] = useState(''), [attempt,setAttempt]=useState(0);
  const [url,setUrl] = useState(''), [raw,setRaw] = useState(false), [zoom,setZoom] = useState(false), [imageError,setImageError]=useState(false), [frameVersion,setFrameVersion]=useState(0);
  useEffect(()=>{
    const controller = new AbortController(); let objectUrl='';
    setData(null);setError('');setUrl('');setRaw(false);setZoom(false);setImageError(false);
    void loadPreview(file,AbortSignal.any([controller.signal,AbortSignal.timeout(20000)])).then(value=>{
      if(controller.signal.aborted)return;
      if(value.kind==='image'){objectUrl=URL.createObjectURL(new Blob([value.bytes],{type:imageMime(value.name,value.mime)}));setUrl(objectUrl);}
      setData(value);
    }).catch(e=>{if(!controller.signal.aborted)setError(e.name==='TimeoutError'?t('preview.timeout'):e.message || t('preview.readFailed'));});
    return()=>{controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};
  },[file.id,attempt,t]);
  const name=data?.name || file.name || t('preview.fileFallback'), text=data && data.kind!=='image'?new TextDecoder().decode(data.bytes):'';
  return <div className="file-preview-frame">
    <header><strong title={name}><bdi className="bidi-ltr">{name}</bdi></strong><div className="file-preview-tools">
      {data?.kind==='image' && <button onClick={()=>setZoom(v=>!v)}>{zoom?t('preview.fitImage'):t('preview.fullSize')}</button>}
      {data?.kind==='markdown' && <button onClick={()=>setRaw(v=>!v)}>{raw?t('preview.renderedView'):t('preview.rawTextView')}</button>}
      {data?.kind==='html' && !close && <button onClick={()=>setFrameVersion(v=>v+1)} title={t('preview.reloadHtmlTitle')}>{t('preview.reloadHtml')}</button>}
      {close && <a href={previewUrl({...file,name})} target="_blank" rel="noopener noreferrer" aria-label={t('preview.openNewTabAria')} title={t('preview.openNewTabTitle')}>↗</a>}
      <a href={'/api/files/'+file.id} download={name}>{t('preview.download')}</a>
      {close && <button aria-label={t('common.close')} onClick={close}>✕</button>}
    </div></header>
    <div className={'file-preview-body'+(data?.kind==='image'?' file-preview-image':'')+(zoom?' zoomed':'')}>
      {error ? <p role="alert">{error} <button onClick={()=>setAttempt(n=>n+1)}>{t('common.retry')}</button></p> : !data ? <p role="status">{t('preview.loading')}</p> :
        data.kind==='image' ? imageError?<p role="alert">{t('preview.notFound')}</p>:<img src={url} alt={name} onError={()=>setImageError(true)}/> :
        data.kind==='html' ? close ? <p><a href={previewUrl({...file,name})} target="_blank" rel="noopener noreferrer">{t('preview.openOriginal')} ↗</a></p> : <><p className="file-preview-note">{t('preview.sandboxNotice')}</p><iframe key={frameVersion} title={t('preview.title')} sandbox="allow-scripts" referrerPolicy="no-referrer" src={previewFrameUrl(file.id)}/></> :
        data.kind==='markdown' && !raw ? <div className="file-preview-markdown"><Markdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={(url,key)=>{if(key==='href'){const id=fileIdFromUrl(url);if(id)return '/api/files/'+id;return defaultUrlTransform(stripInvisibleUrlChars(url).trim());}return defaultUrlTransform(url);}} components={{
          a:({href,children})=>{const id=href?fileIdFromUrl(href):null;return id?<FileLink file={{id}} inline>{children}</FileLink>:<a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;},
          img:({alt})=><span className="muted">{t('preview.imageAltPlaceholder', { alt: alt ? ': ' + alt : '' })}</span>,
        }}>{text}</Markdown></div> :
        data.kind==='text' || data.kind==='markdown' ? <pre dir="auto">{text}</pre> : <p>{t('preview.unsupportedBody')} <a href={'/api/files/'+file.id} download={name}>{t('preview.downloadOriginal')}</a></p>}
    </div>
  </div>;
}
export function FilePreviewProvider({children}:{children:React.ReactNode}) {
  const { t } = useI18n();
  const [file,setFile]=useState<FileRef|null>(null), dialog=useRef<HTMLDialogElement>(null), trigger=useRef<HTMLElement|null>(null);
  const visible=!!file;
  useEffect(()=>{
    if(!visible)return;dialog.current?.showModal();
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape' && dialog.current?.contains(document.activeElement)){e.preventDefault();e.stopImmediatePropagation();setFile(null);}};
    window.addEventListener('keydown',key,true);
    return()=>{window.removeEventListener('keydown',key,true);if(trigger.current?.isConnected)trigger.current.focus({preventScroll:true});};
  },[visible]);
  return <OpenFile.Provider value={next=>{if(!visible)trigger.current=document.activeElement as HTMLElement;setFile(next);}}>{children}{file && createPortal(
    <dialog ref={dialog} className="file-preview" aria-label={t('preview.title')} onCancel={e=>{e.preventDefault();setFile(null);}} onClick={e=>{if(e.currentTarget===e.target)setFile(null);}}>
      <FileContent file={file} close={()=>setFile(null)}/>
    </dialog>,document.body)}</OpenFile.Provider>;
}
export function FilePreviewPage({id,name}:{id:string;name?:string}) {
  const { t } = useI18n();
  useEffect(()=>{document.title=(name || t('progress.attachment'))+' - '+t('preview.title');},[name, t]);
  return <main className="file-preview-page">{validFileId(id)?<FileContent file={{id,name}}/>:<p role="alert">{t('preview.notFound')}</p>}</main>;
}
