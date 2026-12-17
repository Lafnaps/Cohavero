import {getActiveI18n} from './i18n/index.ts';

type Storage = {getItem(key:string):string|null;setItem(key:string,value:string):void;removeItem(key:string):void};
export const manualStepText='Continue only the current task: execute the next authorized step and report the result. Do not resume other tasks. Do not enable automatic continuation; respect prior actions and constraints.';

// A lost HTTP acknowledgement reuses the same ordinary message id. The
// command and its result stay in the chat; drafts and settings are untouched.
export async function sendManualStep(chat:{id:string;activeTaskId:string;turnId?:string;controlRevision?:string},post:(path:string,data:any)=>Promise<any>,storage:Storage,newId:()=>string) {
  const key='aw-manual-step-'+chat.id;
  let saved:any;
  try {saved=JSON.parse(storage.getItem(key)||'null');}catch{}
  if(saved?.accepted && (saved.taskId!==chat.activeTaskId || saved.turnId!==chat.turnId))saved=null;
  if(saved && (saved.taskId!==chat.activeTaskId || saved.turnId!==chat.turnId))
    throw Error(getActiveI18n().t('composerAct.prevCommandUnconfirmed'));
  if(saved?.accepted)return;
  const intent=saved || {taskId:chat.activeTaskId,turnId:chat.turnId,payload:{id:newId(),text:manualStepText,attachments:[],mode:'after_step',continuationMode:'single_step' as const}};
  storage.setItem(key,JSON.stringify(intent));
  try {
    await post('/conversations/'+chat.id+'/messages',intent.payload);
    storage.setItem(key,JSON.stringify({...intent,accepted:true}));
  }catch(error:any){
    if(error?.notAccepted===true || error?.notSent===true)storage.removeItem(key);
    throw error;
  }
}
