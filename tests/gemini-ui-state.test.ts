import test from 'node:test';
import assert from 'node:assert/strict';
import {boundGeminiSettings,geminiChoices,geminiSavedReceipt,geminiSessionAck,selectableProfile} from '../ui/gemini-state.ts';
import {nativePageBinding,readBoundNativePage} from '../ui/native-reader.ts';
import {entityLaunchChoice} from '../ui/entity-launch.ts';
import {nextSettings,effectiveSettings} from '../ui/effective-settings.ts';

const profile={id:'.gemini-fixture',engine:'gemini',hasLogin:false,authStatus:'unknown',geminiCatalog:{schemaVersion:1,engine:'gemini',profileId:'.gemini-fixture',source:'acp_session_state',observedAt:'2026-11-16T01:00:00Z',configOptions:[
  {id:'model',type:'select',currentValue:'family-a',options:[{value:'family-a',name:'Family A'},{value:'family-b',name:'Family B'}]},
  {id:'thought_level',type:'select',currentValue:'low',options:[{value:'low',name:'Low'},{value:'high',name:'High'}]},
]}};
const chat={id:'fixture',engine:'gemini',profile:profile.id,nativeId:'native-fixture'};
const saved={schemaVersion:1,engine:'gemini',conversationId:chat.id,profile:profile.id,nativeSessionId:chat.nativeId,executionHostId:null,revision:'r1',requested:{model:'family-a',effort:null},observedSession:{sessionId:chat.nativeId,configValues:{model:'family-a',thought_level:'low'},observedAt:'2026-11-16T01:00:00Z'}};
test('unknown auth allows an explicit profile, explicit denial does not',()=>{
  assert(selectableProfile(profile));for(const override of [{available:false},{canAttempt:false},{authStatus:'required'},{authStatus:'unavailable'}])assert(!selectableProfile({...profile,...override}));
  assert(!selectableProfile({engine:'codex',hasLogin:false}));
});
test('only exact observed configOptions, independent model-specific effort',()=>{
  assert.equal(geminiChoices(profile,'family-a').models.length,2);assert.deepEqual(geminiChoices(profile,'family-a').efforts.map(x=>x.value),['low','high']);
  assert.deepEqual(geminiChoices(profile,'family-b').efforts,[]);
  for(const p of [{...profile,geminiCatalog:null},{...profile,geminiCatalog:{...profile.geminiCatalog,profileId:'foreign'}}])assert.deepEqual(geminiChoices(p,'family-a').models,[]);
  const cache=structuredClone(profile) as any;cache.geminiCatalog.byModel={'family-b':[{id:'model',type:'select',currentValue:'family-b'}, {id:'thought_level',type:'select',options:[{value:'minimal',name:'Minimal'}]}]};
  assert.deepEqual(geminiChoices(cache,'family-b').efforts.map(x=>x.value),['minimal']);
  cache.geminiCatalog.byModel['family-b'][0].currentValue='wrong';assert.deepEqual(geminiChoices(cache,'family-b').efforts,[]);
  cache.geminiCatalog.configOptions[0].options.push({value:'family-a',name:'duplicate'});assert.equal(geminiChoices(cache,'family-a').catalogKnown,false);
});
test('foreign and malformed settings cannot become session evidence',()=>{
  assert(boundGeminiSettings(chat,saved));assert.equal(geminiSessionAck(chat,saved).effort,'low');
  for(const patch of [{profile:'foreign'},{conversationId:'foreign'},{nativeSessionId:'foreign'},{executionHostId:'foreign'},{revision:''},{requested:{model:'a'}}])assert.equal(boundGeminiSettings(chat,{...saved,...patch}),null);
  assert.equal(geminiSessionAck(chat,{...saved,observedSession:{...saved.observedSession,sessionId:'foreign'}}).model,null);
  assert.equal(geminiSessionAck({...chat,nativeId:null},{...saved,nativeSessionId:null}).model,null);
  assert.equal(boundGeminiSettings({...chat,id:undefined},{...saved,conversationId:undefined}),null);
});
test('save requires exact changed values, target, new revision and next-turn receipt',()=>{
  const result={ok:true,applies:'next_turn',geminiSettings:{...saved,revision:'r2',requested:{...saved.requested,effort:'high'}}};
  assert(geminiSavedReceipt(chat,saved,result,{effort:'high'}));
  for(const value of [{...result,ok:false},{...result,applies:'started'},{...result,geminiSettings:saved},{...result,geminiSettings:{...result.geminiSettings,profile:'foreign'}}])assert.equal(geminiSavedReceipt(chat,saved,value,{effort:'high'}),null);
});
test('explicit Gemini profile selection and unknown requested values do not inherit Codex defaults',()=>{
  assert.equal(entityLaunchChoice({defaultEngine:'gemini',engines:{}},[profile]).profile,'');
  assert.equal(entityLaunchChoice({defaultEngine:'gemini',engines:{gemini:{profile:profile.id}}},[profile]).profile,profile.id);
  const next=nextSettings(chat,null);assert.equal(next.effort.value,null);assert.equal(next.model.value,null);
  const running=effectiveSettings({...chat,status:'running',model:'family-a',effort:'high'},{geminiSettings:saved});assert.equal(running.current.model.value,null);assert.equal(running.current.effort.value,null);
});
test('Gemini archive reader preserves five-field identity and rejects foreign page',async()=>{
  const binding=nativePageBinding(chat)!;assert.equal(binding.engine,'gemini');
  assert(await readBoundNativePage(async()=>({pageBinding:binding,messages:[]}),binding,{},()=>true));
  await assert.rejects(()=>readBoundNativePage(async()=>({pageBinding:{...binding,profile:'foreign'}}),binding,{},()=>true));
});
