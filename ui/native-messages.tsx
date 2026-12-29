import React from 'react';
import {compactMail, MessageContent} from './workbench';
import {SystemMessage} from './system-message';
import {messagePresentation} from './message-author';
import {ProgressTime} from './chat-progress';
import {PreviewImage} from './image-preview';
import {nativeGroups} from './native-groups';
import {useI18n} from './i18n/index.ts';
import './native-messages.css';

function NativeProgressGroup({rows,mode,restoreTarget,render}:any) {
  const {t, fmt} = useI18n();
  const reveal=rows.some((m:any)=>m.id===restoreTarget)?restoreTarget:'';
  const [state,setState]=React.useState(()=>({mode,reveal,open:mode==='verbose'||!!reveal}));
  // Reveal a saved anchor in the same render, before the parent's scroll restore.
  // A later user collapse is retained until the mode or target actually changes.
  const changed=state.mode!==mode||state.reveal!==reveal;
  const open=changed?mode==='verbose'||!!reveal:state.open;
  if(changed)setState({mode,reveal,open});
  return <details className="native-progress-group" open={open}
    onToggle={e=>{const next=e.currentTarget.open;setState(current=>current.open===next?current:{...current,open:next});}}>
    <summary>{t('native.progressGroup', {count: fmt.number(rows.length)})}</summary>{open&&rows.map(render)}
  </details>;
}

export const NativeMessages = React.memo(function NativeMessages({messages,assistant,entity,entityId,recipientAliases=[],resolveAuthor,mode='normal',restoreTarget=''}:any) {
  const {t, fmt} = useI18n();
  const render=(m:any)=>{
    const display=messagePresentation(m,assistant,entity,recipientAliases,{recipientEntityId:entityId,resolveAuthor});
    const isSystem=display.kind==='system';
    const isPeer=display.kind==='peer';
    const collapsible=isSystem||isPeer;
    const peerMail=isPeer?compactMail(m.text||'',entity,recipientAliases):null;
    const previewText=peerMail?peerMail.body:(m.text||'');
    const images=!!m.images?.length&&<div className="attachments">{m.images.map((src:string,i:number)=><PreviewImage key={i} src={src} name={t('native.imageName', {index: fmt.number(i+1)})}/>)}</div>;
    return <article key={m.id} className={'message native-message '+display.kind+(m.phase==='commentary'?' commentary':'')}
      data-native-message-id={m.id} data-message-id={m.id}>
      <div className="message-author"><span>{display.author}</span>
        {Number.isFinite(Date.parse(m.createdAt))&&<ProgressTime value={m.createdAt}/>}
      </div>
      <div className="message-body" dir="auto">{collapsible
        ? <SystemMessage source="native" messageId={m.id} text={previewText} allowTechnicalCollapse={isSystem} attachmentCount={m.images?.length || 0} attachments={images}>
            <MessageContent text={m.text} peer={isPeer} recipient={entity} recipientAliases={recipientAliases}/>
          </SystemMessage>
        : <MessageContent text={m.text} peer={false} userText={display.kind==='user'} recipient={entity} recipientAliases={recipientAliases}/>}</div>
      {!collapsible&&images}
    </article>;
  };
  return <>{messages.some((m:any)=>!Number.isFinite(Date.parse(m.createdAt)))&&<p className="muted">{t('native.missingDates')}</p>}
    {nativeGroups(messages).map(group=>group.progress&&group.completed
      ?<NativeProgressGroup key={group.rows[0].id} rows={group.rows} mode={mode} restoreTarget={restoreTarget} render={render}/>
      :<React.Fragment key={group.rows[0].id}>{group.rows.map(render)}</React.Fragment>)}
  </>;
});
