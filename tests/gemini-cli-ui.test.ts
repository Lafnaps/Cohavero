import test from 'node:test';
import assert from 'node:assert/strict';
import {createGeminiCatalogReader,readGeminiCatalogValue,validGeminiVariant} from '../ui/gemini-cli-catalog.ts';
import {boundGeminiSettings,geminiSavedReceipt,geminiSessionAck} from '../ui/gemini-state.ts';
import {nextSettings} from '../ui/effective-settings.ts';
const now=Date.now(),profile='.gemini-fixture';
const catalog={schemaVersion:1,engine:'gemini',source:'cli_models',scope:'installation',profileId:profile,revision:'r1',executableSha256:'a'.repeat(64),observedAt:new Date(now-100).toISOString(),expiresAt:new Date(now+60000).toISOString(),variants:[{id:'opaque-id',label:'Model · advertised budget 512'}],authStatus:'unknown',sessionAcknowledged:false};
const selection={kind:'cli_variant',id:'opaque-id',catalogRevision:'r1'};
test('exact CLI provenance, freshness and variants; names never imply family/effort',()=>{
  assert(readGeminiCatalogValue(catalog,profile,now));assert(validGeminiVariant(selection,catalog,profile,now));
  for(const patch of [{source:'acp_session_state'},{scope:'profile'},{profileId:'foreign'},{executableSha256:''},{revision:''},{expiresAt:new Date(now).toISOString()},{observedAt:'never'},{authStatus:'ready'},{sessionAcknowledged:true},{variants:[catalog.variants[0],catalog.variants[0]]},{variants:[{id:'x',label:''}]}])assert.equal(readGeminiCatalogValue({...catalog,...patch},profile,now),null);
  assert(!validGeminiVariant({...selection,id:'opaque-id-high'},catalog,profile,now));assert(!validGeminiVariant({...selection,catalogRevision:'old'},catalog,profile,now));
  assert(!validGeminiVariant({kind:selection.kind,id:selection.id},catalog,profile,now)); // Stored identity alone never authorizes a new write.
});
test('one explicit GET for concurrent forms, cached until expiry, explicit refresh, no post or native fallback',async()=>{
  let calls=0;const seen:any[]=[];
  const load=createGeminiCatalogReader(async(url,init)=>{calls++;seen.push({url,init});return catalog;});
  const [a,b]=await Promise.all([load(profile),load(profile)]);assert.equal(calls,1);assert.deepEqual(a,b);
  await load(profile);assert.equal(calls,1);await load(profile,true);assert.equal(calls,2);
  assert(seen.every(x=>x.url==='/gemini/catalog?profile=.gemini-fixture'&&x.init.signal&&!x.init.method));
});
test('wrong profile and malformed replies are not cached; hanging GET has bounded timeout and no automatic retry',async()=>{
  let calls=0;const invalid=createGeminiCatalogReader(async()=>{calls++;return {...catalog,profileId:'foreign'};});
  await assert.rejects(invalid(profile),/does not match/);assert.equal(calls,1);
  let aborted=false,hits=0;const hang=createGeminiCatalogReader(async(_url,init)=>{hits++;init?.signal?.addEventListener('abort',()=>aborted=true);return new Promise(()=>{});},15);
  await assert.rejects(hang(profile),/in time/);assert.equal(hits,1);assert(aborted);
});
test('variant receipt preserves exact CAS request and separates requested, observed and effective evidence',()=>{
  const chat={id:'c',engine:'gemini',profile,nativeId:null};
  const saved={schemaVersion:1,engine:'gemini',conversationId:'c',profile,nativeSessionId:null,executionHostId:null,revision:'s1',requested:{model:'family',effort:'low',modelSelection:null}};
  const after={...saved,revision:'s2',requested:{model:null,effort:null,modelSelection:{kind:'cli_variant',id:selection.id}},observedSession:null};
  assert(boundGeminiSettings(chat,after));assert(geminiSavedReceipt(chat,saved,{ok:true,applies:'next_turn',geminiSettings:after},{modelSelection:structuredClone(selection)}));
  for(const requested of [{...after.requested,model:'guessed-family'},{...after.requested,modelSelection:{...selection,id:''}}])assert.equal(boundGeminiSettings(chat,{...after,requested}),null);
  assert.equal(geminiSavedReceipt(chat,saved,{ok:true,applies:'next_turn',geminiSettings:{...after,requested:{...after.requested,modelSelection:{...selection,id:'foreign'}}}},{modelSelection:selection}),null);
  assert.deepEqual(geminiSessionAck(chat,after),{model:null,effort:null,variant:null});
  const next=nextSettings({...chat,model:'family',effort:'low',geminiModelSelection:selection},null);assert.equal(next.model.value,'opaque-id');assert.equal(next.effort.value,null);
  const legacy={...after,revision:'s3',requested:{model:'family',effort:'high',modelSelection:null}};
  assert(geminiSavedReceipt(chat,after,{ok:true,applies:'next_turn',geminiSettings:legacy},{model:'family',effort:'high'}));
});
