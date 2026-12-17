import React, {useEffect, useRef} from 'react';
import {useI18n} from './i18n/index.ts';
import './composer-options.css';

/** A touch disclosure must not end the editor's existing IME session. */
export function ComposerOptions({children}:{children:React.ReactNode}) {
  const {t} = useI18n();
  const menu=useRef<HTMLDetailsElement>(null);
  const editor=useRef<HTMLTextAreaElement|null>(null);
  useEffect(()=>{
    const escape=(event:KeyboardEvent)=>{
      if(event.key!=='Escape'||event.isComposing||!menu.current?.open||!editor.current||document.activeElement!==editor.current)return;
      event.preventDefault();event.stopImmediatePropagation();menu.current.open=false;
    };
    const clear=()=>{editor.current=null;};
    document.addEventListener('keydown',escape,true);
    window.addEventListener('blur',clear);
    document.addEventListener('visibilitychange',clear);
    return ()=>{
      document.removeEventListener('keydown',escape,true);
      window.removeEventListener('blur',clear);
      document.removeEventListener('visibilitychange',clear);
    };
  },[]);
  return <details className="composer-options" ref={menu}>
    <summary aria-label={t('attach.moreOptionsAria')}
      onPointerDown={event=>{
        editor.current=null;
        if(!event.isPrimary||event.button!==0||!['touch','pen'].includes(event.pointerType))return;
        const active=document.activeElement;
        if(active instanceof HTMLTextAreaElement&&active.closest('.composer-entry')===event.currentTarget.closest('.composer-entry')){
          editor.current=active;
          // Suppress compatibility mouse focus, leaving the native details
          // click/toggle and all explicit menu actions intact.
          event.preventDefault();
        }
      }}
      onMouseDown={event=>{if(editor.current&&editor.current===document.activeElement)event.preventDefault();}}
      onPointerCancel={()=>{editor.current=null;}}
      onKeyDown={()=>{editor.current=null;}}
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M12 5v14M5 12h14"/></svg>
    </summary>
    <div>{children}</div>
  </details>;
}
