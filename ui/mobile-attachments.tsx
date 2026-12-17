import React, {useEffect, useRef} from 'react';
import {useI18n} from './i18n/index.ts';
import './mobile-attachments.css';

type PickerKind='images'|'files';
function composerEditor(element:HTMLElement) {
  return element.closest('.composer')?.querySelector<HTMLTextAreaElement>('textarea') || null;
}

/** Distinct native pickers keep the browser's own activation/permission flow. */
export function MobileAttachments({chatId,onFiles}:{
  chatId:string;
  onFiles:(files:File[],chatId:string)=>void;
  onPasteHelp?:()=>void;
}) {
  const {t} = useI18n();
  const inputs=useRef<Partial<Record<PickerKind,HTMLInputElement|null>>>({});
  const openedFor=useRef<Partial<Record<PickerKind,string>>>({});
  const alive=useRef(true);
  useEffect(()=>{
    alive.current=true;
    const cancellations=(['images','files'] as const).map(kind=>{
      const input=inputs.current[kind],cancel=()=>{delete openedFor.current[kind];};
      input?.addEventListener('cancel',cancel);
      return ()=>input?.removeEventListener('cancel',cancel);
    });
    return ()=>{alive.current=false;openedFor.current={};cancellations.forEach(remove=>remove());};
  },[]);
  const choose=(kind:PickerKind,trigger?:HTMLElement | null)=>{
    const input=inputs.current[kind];
    if(!input)return;
    const menu=trigger?.closest('details');
    if(menu)menu.open=false;
    openedFor.current[kind]=chatId;
    input.value='';
    input.click();
  };
  const picked=(kind:PickerKind,input:HTMLInputElement)=>{
    const target=openedFor.current[kind];
    delete openedFor.current[kind];
    const files=Array.from(input.files || []);
    input.value='';
    if(alive.current&&target&&files.length)onFiles(files,target);
  };
  return <>
    {(['images','files'] as const).map(kind=><input key={kind}
      ref={element=>{inputs.current[kind]=element;}}
      type="file" hidden data-attachment-kind={kind}
      accept={kind==='files'?undefined:'image/*'} multiple
      onChange={event=>picked(kind,event.currentTarget)}
    />)}
    <div className="mobile-attachment-options" role="group" aria-label={t('attach.addGroupAria')}>
      <button type="button" data-attachment-action="images" onClick={event=>choose('images',event.currentTarget)}>
        <span className="attachment-name">{t('attach.photosTitle')}</span><small>{t('attach.photosDesc')}</small>
      </button>
      <button type="button" data-attachment-action="files" onClick={event=>choose('files',event.currentTarget)}>
        <span className="attachment-name">{t('attach.filesTitle')}</span><small>{t('attach.filesDesc')}</small>
      </button>
    </div>
  </>;
}

/** Native paste works on the current LAN HTTP address without clipboard reads. */
export function MobilePasteHint({onDismiss,editorRef}:{onDismiss:()=>void;editorRef?:React.RefObject<HTMLTextAreaElement|null>}) {
  const {t} = useI18n();
  const findEditor = (element: HTMLElement) => editorRef?.current || composerEditor(element);
  return <div className="composer-paste-hint">
    <span role="status">{t('attach.pasteHint')}</span>
    <button type="button" aria-label={t('attach.dismissPasteHintAria')}
      onPointerDown={event=>{
        const editor=findEditor(event.currentTarget);
        if(['touch','pen'].includes(event.pointerType)&&editor&&document.activeElement===editor)event.preventDefault();
      }}
      onMouseDown={event=>{const editor=findEditor(event.currentTarget);if(editor&&document.activeElement===editor)event.preventDefault();}}
      onClick={event=>{
        const editor=findEditor(event.currentTarget);
        if(editor&&document.activeElement!==editor)editor.focus({preventScroll:true});
        onDismiss();
      }}>×</button>
  </div>;
}
