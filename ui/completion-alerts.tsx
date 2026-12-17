import React,{useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {CompletionTracker} from './completion-state';
import {useI18n} from './i18n/index.ts';

export function CompletionAlerts({chats,projects=[],entities=[],onOpen}:any) {
  const { t } = useI18n();
  const tracker=useRef(new CompletionTracker()),audio=useRef<AudioContext|null>(null);
  const projectNames=new Map((projects||[]).map((p:any)=>[p.id,p.name?.trim()||p.id]));
  const entityCounts=new Map<string,number>();
  const sourceList=(entities&&entities.length)?entities:(chats||[]);
  for(const item of sourceList){
    const key=String(item.entity||'').toLowerCase();
    if(key)entityCounts.set(key,(entityCounts.get(key)||0)+1);
  }
  const formatChatLabel=(c:any)=>{
    const name=c.entity||c.title;
    if(c.entity && c.project && (entityCounts.get(String(c.entity).toLowerCase())||0)>1){
      const proj=projectNames.get(c.project)||c.project;
      return `${proj} / ${name}`;
    }
    return name;
  };
  const [open,setOpen]=useState(false),[enabled,setEnabled]=useState(false);
  const [sound,setSound]=useState(true),[vibration,setVibration]=useState(true);
  const [notice,setNotice]=useState<any[]>([]),[error,setError]=useState('');
  const canVibrate=typeof navigator.vibrate==='function' && !/Firefox\//.test(navigator.userAgent);
  const canSound=typeof window.AudioContext==='function';
  async function signal() {
    const results:string[]=[];
    if(vibration && canVibrate) {
      try {results.push(navigator.vibrate([140,80,140]) ? t('alerts.vibSent') : t('alerts.vibRejected'));}
      catch {results.push(t('alerts.vibUnavailable'));}
    }
    if(sound && canSound) {
      try {
        if(!audio.current)audio.current=new AudioContext();
        await audio.current.resume();
        if(audio.current.state!=='running')throw Error('blocked');
        const tone=audio.current.createOscillator(),gain=audio.current.createGain(),now=audio.current.currentTime;
        tone.frequency.value=740;gain.gain.setValueAtTime(0,now);gain.gain.linearRampToValueAtTime(.06,now+.015);gain.gain.exponentialRampToValueAtTime(.001,now+.24);
        tone.connect(gain);gain.connect(audio.current.destination);tone.start(now);tone.stop(now+.25);
        tone.onended=()=>{tone.disconnect();gain.disconnect();};
        results.push(t('alerts.soundSent'));
      } catch {results.push(t('alerts.soundBlocked'));}
    }
    return results.join(' ') || t('alerts.visualOnly');
  }
  useEffect(()=>{
    const finished=tracker.current.update(chats);
    if(enabled && finished.length && document.visibilityState==='visible') {
      setNotice(finished);
      void signal().then(setError);
    }
  },[chats,enabled,sound,vibration]);
  useEffect(()=>()=>{void audio.current?.close();},[]);
  return <>
    <button onClick={()=>setOpen(!open)}>{t('alerts.btnLabel')}{enabled?t('alerts.btnOnSuffix'):''}</button>
    {open && createPortal(<section className="completion-settings" aria-label={t('alerts.sectionAria')}>
      <strong>{t('alerts.heading')}</strong>
      <p>{t('alerts.tabOnlyNote')}</p>
      <label className="switch-row"><span>{t('alerts.shortSound')}</span><input type="checkbox" role="switch" checked={sound} disabled={!canSound} onChange={e=>setSound(e.target.checked)}/></label>
      <label className="switch-row"><span>{t('alerts.vibration')}</span><input type="checkbox" role="switch" checked={vibration && canVibrate} disabled={!canVibrate} onChange={e=>setVibration(e.target.checked)}/></label>
      {!canVibrate && <p>{t('alerts.noVibrationBrowser')}</p>}
      <p>{t('alerts.androidPushNote')}</p>
      <button onClick={()=>{setEnabled(!enabled);if(!enabled)void signal().then(setError);}}>{enabled?t('alerts.turnOff'):t('alerts.enableTab')}</button>
      <button onClick={()=>void signal().then(setError)}>{t('alerts.testSignal')}</button>
      {error && <small role="status">{t('alerts.verifyOnDevice', { error })}</small>}
      <button onClick={()=>setOpen(false)}>{t('common.close')}</button>
    </section>,document.body)}
    {!!notice.length && createPortal(<aside className="completion-notice" aria-live="polite">
      {notice.map(c=><button key={c.id} onClick={()=>{onOpen(c.id);setNotice([]);}}>{t('alerts.answerReady', { label: formatChatLabel(c) })}</button>)}
      <button aria-label={t('alerts.dismissNoticeAria')} onClick={()=>setNotice([])}>×</button>
    </aside>,document.body)}
  </>;
}
