import React, { useEffect, useRef } from "react";
import { HelpButton } from './help';
import './delivery-touch.css';
import { getActiveI18n, useI18n, type I18nContextValue } from './i18n/index.ts';
export const deliveryModes = [
  ["immediate", "Now", "Clarification during work. Codex receives it directly in the current turn; Claude and Gemini interrupt their current reply before the new message."],
  ["after_step", "After step", "After the agent’s current response, including its tool calls. A task may span multiple turns."],
] as const;
export function defaultSendModeForChat(
  chat: { status?: string; engine?: string } | null | undefined,
  _hasAttachments = false,
): "immediate" | "after_step" {
  if (chat?.status !== "running") return "immediate";
  if (chat.engine !== "codex") return "after_step";
  return "immediate";
}

export interface DeliveryActionDescription {
  readonly shortLabel: string;
  readonly label: string;
  readonly sendAriaLabel: string;
  readonly sendTitle: string;
  readonly hint: string;
}

/**
 * Single source of truth for delivery pill, menu option, send button aria-label, and tooltip (P1-1).
 * Explicitly distinguishes Interrupt & send (running Claude/Gemini), current-turn steer (running Codex),
 * queued after-step, and delegated assignment.
 */
export function describeDeliveryAction(
  t: I18nContextValue['t'],
  mode: string,
  opts?: {
    recipient?: string;
    interruptsActiveTurn?: boolean;
    steersActiveTurn?: boolean;
  },
): DeliveryActionDescription {
  const hasRecipient = Boolean(opts?.recipient);
  if (hasRecipient) {
    const label = t('progress.assignment');
    return {
      shortLabel: label,
      label,
      sendAriaLabel: `${t('composer.send')}: ${label}`,
      sendTitle: t('composer.send'),
      hint: label,
    };
  }
  const normalized = mode === 'immediate' ? 'immediate' : 'after_step';
  if (normalized === 'immediate') {
    if (opts?.interruptsActiveTurn) {
      const label = t('delivery.interruptSend');
      return {
        shortLabel: t('delivery.interruptShort'),
        label,
        sendAriaLabel: label,
        sendTitle: `${label} (Alt+↓)`,
        hint: t('delivery.sendInterruptHint'),
      };
    }
    if (opts?.steersActiveTurn) {
      const label = t('delivery.steerCurrentTurn');
      return {
        shortLabel: t('composer.modeNow'),
        label,
        sendAriaLabel: `${t('composer.send')}: ${label}`,
        sendTitle: `${label} (Alt+↓)`,
        hint: t('composer.modeNowHint'),
      };
    }
    const label = t('composer.modeNow');
    return {
      shortLabel: label,
      label,
      sendAriaLabel: `${t('composer.send')}: ${label}`,
      sendTitle: `${label} (Alt+↓)`,
      hint: t('composer.modeNowHint'),
    };
  }
  const label = t('composer.modeAfterStep');
  return {
    shortLabel: label,
    label,
    sendAriaLabel: `${t('composer.send')}: ${label}`,
    sendTitle: `${label} (Alt+↓)`,
    hint: t('composer.modeAfterStepHint'),
  };
}

export function deliveryLabel(
  mode: string,
  interruptsActiveTurn = false,
  t: I18nContextValue['t'] = getActiveI18n().t,
) {
  if (mode === "immediate" && interruptsActiveTurn) return t('delivery.interruptSend');
  return mode === "immediate" ? t('delivery.immediateLabel') : t('delivery.afterStepLabel');
}
export function DeliveryPicker({value,onChange,interruptsActiveTurn=false,steersActiveTurn=false,detailsRef,editorRef,returnFocusRef}: {value:string;onChange:(value:string)=>void;interruptsActiveTurn?:boolean;steersActiveTurn?:boolean;detailsRef?:React.RefObject<HTMLDetailsElement|null>;editorRef?:React.RefObject<HTMLTextAreaElement|null>;returnFocusRef?:React.RefObject<HTMLButtonElement|null>}) {
  const { t } = useI18n();
  const mode=value==='immediate'?'immediate':'after_step';
  const current = describeDeliveryAction(t, mode, { interruptsActiveTurn, steersActiveTurn });
  const optionDesc = (id: string) =>
    describeDeliveryAction(t, id, { interruptsActiveTurn, steersActiveTurn });
  const returnFocus = (details:HTMLDetailsElement) => {
    if(editorRef?.current===document.activeElement)return;
    const summary=details.querySelector<HTMLElement>('summary');
    (summary?.getClientRects().length ? summary : returnFocusRef?.current)?.focus({preventScroll:true});
  };
  return <details className="delivery-picker" ref={detailsRef} onKeyDown={e=>{if(e.key==='Escape'){e.preventDefault();e.currentTarget.open=false;returnFocus(e.currentTarget);e.stopPropagation();}}}>
    <summary aria-label={`${t('composer.deliveryMode')}: ${current.label}`} title={`${t('composer.deliveryMode')}: ${current.label}`} data-mode={mode} data-interrupts={mode === 'immediate' && interruptsActiveTurn ? 'true' : undefined}>
      <span>{current.shortLabel}</span>
      <svg className="delivery-caret" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>
    </summary>
    <div role="group" aria-label={t('composer.deliveryMode')}>
      <small className="delivery-caption">{t('composer.deliveryMode')}</small>
      {deliveryModes.map(([id])=>{
        const opt = optionDesc(id);
        return <button key={id} type="button" aria-pressed={mode===id} title={opt.hint}
          onPointerDown={e=>{
            if((e.pointerType==='touch'||e.pointerType==='pen') && editorRef?.current===document.activeElement)e.preventDefault();
            else if(editorRef)editorRef.current=null;
          }}
          onMouseDown={e=>{if(editorRef?.current===document.activeElement)e.preventDefault();}}
          onClick={e=>{onChange(id);const details=e.currentTarget.closest('details');if(details){details.open=false;returnFocus(details);}}}>
          <span className="delivery-radio" aria-hidden="true"/>
          <strong>{opt.label}</strong>
        </button>;
      })}
      <HelpButton topic="delivery" openerRef={returnFocusRef}>{t('sidebar.help')}</HelpButton>
    </div>
  </details>;
}

/** Touch hold selects delivery timing; only a subsequent ordinary click sends. */
export function DeliverySend({value,onChange,onSend,disabled,sending,recipient,decisionLabel,interruptsActiveTurn=false,steersActiveTurn=false}: {
  decisionLabel?:string;
  value:string;onChange:(value:string)=>void;onSend:()=>void;disabled:boolean;sending:boolean;recipient:string;interruptsActiveTurn?:boolean;steersActiveTurn?:boolean;
}) {
  const { t } = useI18n();
  const action = describeDeliveryAction(t, value, { recipient, interruptsActiveTurn, steersActiveTurn });
  const picker = useRef<HTMLDetailsElement>(null), button = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement|null>(null);
  const gesture = useRef<{id:number;x:number;y:number;timer:ReturnType<typeof setTimeout>|null}|null>(null);
  const suppressClick = useRef(false), touchPointer = useRef(false), ownsPointer = useRef(false);
  const cancel = (suppress=true) => {
    if (gesture.current?.timer) clearTimeout(gesture.current.timer);
    if (gesture.current && suppress) suppressClick.current=true;
    gesture.current=null;
  };
  useEffect(()=>{
    const stop=()=>{cancel();editor.current=null;ownsPointer.current=false;};
    const escape=(e:KeyboardEvent)=>{
      if(e.key==='Escape' && !e.isComposing && picker.current?.open && editor.current && document.activeElement===editor.current){
        e.preventDefault();e.stopImmediatePropagation();picker.current.open=false;
      }
    };
    const otherPointer=(e:PointerEvent)=>{if(gesture.current && gesture.current.id!==e.pointerId)cancel();};
    window.addEventListener('blur',stop);
    document.addEventListener('visibilitychange',stop);
    document.addEventListener('keydown',escape,true);
    document.addEventListener('pointerdown',otherPointer,true);
    return ()=>{cancel();window.removeEventListener('blur',stop);document.removeEventListener('visibilitychange',stop);document.removeEventListener('keydown',escape,true);document.removeEventListener('pointerdown',otherPointer,true);};
  },[]);
  useEffect(()=>{if(sending||recipient)cancel();},[sending,recipient]);
  return <>
    {!recipient && !decisionLabel && <DeliveryPicker value={value} onChange={onChange} interruptsActiveTurn={interruptsActiveTurn} steersActiveTurn={steersActiveTurn} detailsRef={picker} editorRef={editor} returnFocusRef={button}/>}
    <button ref={button} type="button" className="send" disabled={sending || (disabled && Boolean(recipient))}
      aria-disabled={disabled ? "true" : undefined}
      aria-label={decisionLabel || action.sendAriaLabel}
      title={decisionLabel || action.sendTitle}
      onPointerDown={e=>{
        if(!e.isPrimary||e.button!==0){cancel();ownsPointer.current=false;return;}
        cancel();suppressClick.current=false;editor.current=null;ownsPointer.current=true;
        touchPointer.current=e.pointerType==='touch'||e.pointerType==='pen';
        if(!touchPointer.current||sending||recipient)return;
        const active=document.activeElement;
        if(active instanceof HTMLTextAreaElement && active.closest('.composer-entry')===e.currentTarget.closest('.composer-entry')){
          editor.current=active;
          // Keep the existing IME/editor session. Cancelling pointerdown's
          // compatibility mouse focus does not cancel the separate click.
          e.preventDefault();
        }
        const record={id:e.pointerId,x:e.clientX,y:e.clientY,timer:null as ReturnType<typeof setTimeout>|null};
        gesture.current=record;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
        record.timer=setTimeout(()=>{
          if(gesture.current!==record||!picker.current||sending||recipient)return;
          if(editor.current && document.activeElement!==editor.current){cancel();return;}
          record.timer=null;suppressClick.current=true;picker.current.open=true;
          if(!editor.current)
            picker.current.querySelector<HTMLButtonElement>('button[aria-pressed=true]')?.focus({preventScroll:true});
        },420);
      }}
      onMouseDown={e=>{if(touchPointer.current && editor.current===document.activeElement)e.preventDefault();}}
      onPointerMove={e=>{
        const current=gesture.current;
        if(current&&current.id===e.pointerId&&Math.hypot(e.clientX-current.x,e.clientY-current.y)>12)cancel();
      }}
      onPointerUp={e=>{if(gesture.current?.id===e.pointerId)cancel(false);if(suppressClick.current)e.preventDefault();}}
      onPointerCancel={()=>cancel()}
      onLostPointerCapture={()=>cancel()}
      onContextMenu={e=>{if(!recipient)e.preventDefault();}}
      onKeyDown={e=>{
        if(!recipient && !sending && (e.altKey&&e.key==='ArrowDown'||e.key==='ContextMenu'||e.shiftKey&&e.key==='F10')){
          e.preventDefault();cancel();editor.current=null;suppressClick.current=true;
          if(picker.current){picker.current.open=true;picker.current.querySelector<HTMLButtonElement>('button[aria-pressed=true]')?.focus({preventScroll:true});}
        }else if(e.key==='Enter'||e.key===' '){cancel();suppressClick.current=false;}
      }}
      onClick={e=>{
        // A release from a chat that just unmounted must not send in the new
        // composer. Keyboard and assistive activation have no pointer detail.
        const orphanedPointer=e.detail>0&&!ownsPointer.current;
        ownsPointer.current=false;
        if(disabled||suppressClick.current||orphanedPointer){e.preventDefault();return;}onSend();
      }}
    >{sending?<span aria-hidden="true">…</span>:<svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5m-6 6 6-6 6 6"/></svg>}</button>
  </>;
}
