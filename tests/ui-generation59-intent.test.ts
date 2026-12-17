import test from 'node:test';import assert from 'node:assert/strict';
import {LocalStore} from '../ui/local-store.ts';
import {beginComposerIntent,clearSentDraft,rejectComposerIntent,acknowledgeComposerIntent,editDraftVersion,intentRequest,savedIntent,savedIntents} from '../ui/composer-intent.ts';
function fixture(){const map=new Map<string,string>();let fail='';const store=new LocalStore(()=>({getItem:k=>map.get(k)??null,setItem:(k,v)=>{if(k.startsWith(fail)&&fail)throw Error('full');map.set(k,v);},removeItem:k=>{map.delete(k);}}));
 const files=[{id:'file-1',name:'report.txt',type:'text/plain',bytes:12}];store.setItem('aw-draft-a','Original');store.setItem('aw-files-a',JSON.stringify(files));editDraftVersion(store,'a','v0');
 const begin=()=>beginComposerIntent(store,'a',{id:'intent-1',text:'Original',attachments:['file-1']},files,'clear-1');return {map,store,files,begin,fail:(s:string)=>fail=s};}
test('durable complete snapshot precedes empty composer; recovery metadata never enters HTTP',()=>{const f=fixture(),i=f.begin();assert.equal(f.map.get('aw-draft-a'),'');assert.equal(f.map.get('aw-files-a'),'[]');assert.equal(savedIntent(f.store,'a')!.draftSnapshot!.files[0].name,'report.txt');f.files[0].name='changed';assert.equal(i.draftSnapshot!.files[0].name,'report.txt');assert.deepEqual(intentRequest(i),{id:'intent-1',text:'Original',attachments:['file-1']});});
test('storage failure preserves the only draft and forbids an optimistic send',()=>{const f=fixture();f.fail('aw-intent');assert.throws(f.begin,/safely save/);assert.equal(f.store.getItem('aw-draft-a'),'Original');assert.equal(JSON.parse(f.store.getItem('aw-files-a')!)[0].name,'report.txt');assert.equal(savedIntent(f.store,'a'),null);});
test('notAccepted restores own untouched text and complete attachment metadata',()=>{const f=fixture(),i=f.begin();assert(rejectComposerIntent(f.store,'a',i,'restore'));assert.equal(f.store.getItem('aw-draft-a'),'Original');assert.equal(JSON.parse(f.store.getItem('aw-files-a')!)[0].bytes,12);assert.equal(savedIntent(f.store,'a'),null);});
test('new text then empty (ABA) cannot be overwritten by old rejection',()=>{const f=fixture(),i=f.begin();editDraftVersion(f.store,'a','user-new');f.store.setItem('aw-draft-a','');assert.equal(rejectComposerIntent(f.store,'a',i,'restore'),null);assert.equal(f.store.getItem('aw-draft-a'),'');assert.equal(savedIntent(f.store,'a')?.outcome,'rejected');});
test('new attachment or draft survives both late rejection and acknowledgment',()=>{for(const reject of [true,false]){const f=fixture(),i=f.begin();editDraftVersion(f.store,'a','new-file');f.store.setItem('aw-files-a',JSON.stringify([{id:'new'}]));if(reject)assert.equal(rejectComposerIntent(f.store,'a',i,'restore'),null);else acknowledgeComposerIntent(f.store,'a',i.id);assert.equal(f.store.getItem('aw-files-a'),'[{"id":"new"}]');}});
test('chat switch restores only original chat; foreign and stale receipts do nothing',()=>{const f=fixture(),i=f.begin();f.store.setItem('aw-draft-b','B');assert.equal(rejectComposerIntent(f.store,'b',i,'restore'),null);assert.equal(rejectComposerIntent(f.store,'a',{...i,id:'foreign'},'restore'),null);assert(rejectComposerIntent(f.store,'a',i,'restore'));assert.equal(f.store.getItem('aw-draft-b'),'B');});
test('unknown intent cannot be sent twice or replaced on reload',()=>{const f=fixture();f.begin();assert.throws(f.begin,/ID is already saved/);assert.equal(f.map.get('aw-draft-a'),'');const restored=savedIntent(f.store,'a')!;assert(clearSentDraft(f.store,'a',restored));assert.equal(savedIntent(f.store,'a')?.id,'intent-1');});
test('durable intent repairs partial clearing on reload, never erases new edits',()=>{const f=fixture(),i=f.begin();f.map.set('aw-draft-a','Original');f.map.set('aw-files-a',JSON.stringify(f.files));f.map.set('aw-draft-version-a','v0');assert(clearSentDraft(f.store,'a',i));assert.equal(f.store.getItem('aw-draft-a'),'');editDraftVersion(f.store,'a','new');f.store.setItem('aw-draft-a','New');assert(!clearSentDraft(f.store,'a',i));assert.equal(f.store.getItem('aw-draft-a'),'New');});
test('a replaced intent cannot be deleted by an older acknowledgement',()=>{const f=fixture();f.begin();f.store.setItem('aw-intent-a',JSON.stringify({id:'new-intent'}));acknowledgeComposerIntent(f.store,'a','intent-1');assert.equal(savedIntent(f.store,'a')?.id,'new-intent');});

test('failed restore keeps the durable rejected snapshot as recovery copy',()=>{const f=fixture(),i=f.begin();f.fail('aw-draft-');assert(rejectComposerIntent(f.store,'a',i,'restore'));const durable=savedIntent(f.store,'a')!;assert.equal(durable.outcome,'rejected');assert.equal(durable.draftSnapshot!.text,'Original');assert.equal(durable.draftSnapshot!.files[0].name,'report.txt');});
test('failed replacement does not delete a previous rejected recovery copy',()=>{const f=fixture(),i=f.begin();editDraftVersion(f.store,'a','changed');rejectComposerIntent(f.store,'a',i,'restore');const old=f.map.get('aw-intent-a');f.fail('aw-intent');assert.throws(()=>beginComposerIntent(f.store,'a',{id:'next',text:'New',attachments:[]},[],'next-clear'),/safely save/);assert.equal(f.map.get('aw-intent-a'),old);assert.equal(savedIntent(f.store,'a')?.id,'intent-1');});

test('new explicit intents coexist with unknown forward, unknown chat and rejected snapshots after reload',()=>{
 const f=fixture(),first=f.begin();
 const add=(id:string,to?:string)=>{editDraftVersion(f.store,'a',id+'-draft');f.store.setItem('aw-draft-a',id);return beginComposerIntent(f.store,'a',{id,text:id,attachments:[],to},[],id+'-clear');};
 const forwarded=add('unknown-forward','Other/Agent');const rejected=add('rejected');
 editDraftVersion(f.store,'a','new-owner-edit');rejectComposerIntent(f.store,'a',rejected,'restore');
 const latest=add('new-intent');
 const reload=new LocalStore(()=>({getItem:k=>f.map.get(k)??null,setItem:(k,v)=>{f.map.set(k,v);},removeItem:k=>{f.map.delete(k);}}));
 assert.deepEqual(savedIntents(reload,'a').map(i=>i.id),[first.id,forwarded.id,rejected.id,latest.id]);
 assert.equal(savedIntents(reload,'a')[2].outcome,'rejected');
 acknowledgeComposerIntent(reload,'a',latest.id);
 assert.deepEqual(savedIntents(reload,'a').map(i=>i.id),[first.id,forwarded.id,rejected.id]);
 assert.equal(rejectComposerIntent(reload,'a',first,'late-restore'),null);
 assert.equal(reload.getItem('aw-draft-a'),'');
 assert.equal(savedIntents(reload,'a')[1].to,'Other/Agent');
});
test('legacy unknown migrates without replacement; ID reuse is rejected and failed append preserves all snapshots',()=>{
 const f=fixture();f.map.set('aw-intent-a',JSON.stringify({id:'legacy',text:'old',attachments:[]}));
 f.begin();assert.deepEqual(savedIntents(f.store,'a').map(i=>i.id),['legacy','intent-1']);
 assert.throws(f.begin,/ID is already saved/);const durable=f.map.get('aw-intent-a');
 f.fail('aw-intent-');assert.throws(()=>beginComposerIntent(f.store,'a',{id:'next',text:'',attachments:[]},[],'clear-next'),/safely save/);
 assert.equal(f.map.get('aw-intent-a'),durable);assert.equal(savedIntents(f.store,'a').length,2);
});
