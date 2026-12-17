import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {GeminiCliCatalogReader,parseGeminiModels} from '../src/gemini-cli-catalog.ts';
import {geminiRequestedPatch,geminiSettingsView} from '../src/gemini-integration.ts';
const raw='Fetching available models...\nexact-variant-high\tNative advertised label (High)\nother.id\tOther label\n';
function fixture(output=raw,timeout=1000){
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'gemini-catalog-')),exe=path.join(root,'private.exe');fs.writeFileSync(exe,'synthetic executable fingerprint');
  let calls=0,now=Date.now();const children:any[]=[];
  const reader=new GeminiCliCatalogReader({gemini:exe} as any,{now:()=>now,spawn:((_exe:any,args:any,options:any)=>{
    assert.equal(_exe,exe);assert.deepEqual(args,['models']);assert.equal(options.windowsHide,true);calls++;
    const child=spawn(process.execPath,['-e',output==='HANG'?'setInterval(()=>{},1000)':`process.stdout.write(${JSON.stringify(output)})`],options);children.push(child);return child;
  }) as typeof spawn},timeout,5000);
  const profile={id:'.gemini-private',path:root,appDataDir:'private'};
  return {root,exe,reader,profile,calls:()=>calls,children,advance:()=>now+=6000};
}
test('exact CLI variants preserve IDs/labels; malformed, duplicate and empty lists fail closed',()=>{
 const captured=fs.readFileSync(new URL('./fixtures/gemini-models-1.5.9.txt',import.meta.url),'utf8');const actual=parseGeminiModels(captured);
 assert.equal(actual.length,22);assert.deepEqual(actual.find(v=>v.id==='gemini-4-carbon-high'),{id:'gemini-4-carbon-high',label:'Gemini 4 Carbon (High)'});
 assert.deepEqual(parseGeminiModels(raw),[{id:'exact-variant-high',label:'Native advertised label (High)'},{id:'other.id',label:'Other label'}]);
 for(const value of ['', 'Fetching available models...','x\tLabel\nx\tOther','x Label','x\tOne\tTwo','x\tBad\u0000label',' x\tLabel','x \tLabel'])assert.throws(()=>parseGeminiModels(value));
});
test('explicit acquisition deduplicates subprocess and validates exact profile/executable/revision without spawning on writes',async()=>{
 const f=fixture();assert.throws(()=>f.reader.selection(f.profile,{kind:'cli_variant',id:'exact-variant-high',catalogRevision:'none'}));assert.equal(f.calls(),0);
 const [a,b]=await Promise.all([f.reader.read(f.profile),f.reader.read(f.profile)]);assert.deepEqual(a,b);assert.equal(f.calls(),1);
 assert.equal(a.authStatus,'unknown');assert.equal(a.sessionAcknowledged,false);assert.equal(a.scope,'installation');assert.match(a.executableSha256,/^[a-f0-9]{64}$/);
 const request={kind:'cli_variant',id:'exact-variant-high',catalogRevision:a.revision};assert.deepEqual(f.reader.selection(f.profile,request),{kind:'cli_variant',id:request.id});
 for(const value of [{...request,catalogRevision:'stale'},{...request,id:'exact-variant'},{...request,effort:'high'}])assert.throws(()=>f.reader.selection(f.profile,value),(e:any)=>e.status===409&&e.notAccepted);
 assert.throws(()=>f.reader.selection({...f.profile,appDataDir:'foreign'},request));assert.equal(f.calls(),1);
 fs.writeFileSync(f.exe,'changed executable');assert.throws(()=>f.reader.selection(f.profile,request));assert.equal(f.calls(),1);
});
test('expired catalog requires explicit refresh; bounded child timeout closes process and cools down failures',async()=>{
 const f=fixture();const c=await f.reader.read(f.profile);f.advance();assert.throws(()=>f.reader.selection(f.profile,{kind:'cli_variant',id:c.variants[0].id,catalogRevision:c.revision}));assert.equal(f.calls(),1);
 const hanging=fixture('HANG',50);await assert.rejects(hanging.reader.read(hanging.profile),/timed out/);assert.ok(hanging.children[0].exitCode!==null||hanging.children[0].signalCode!==null);
 await assert.rejects(hanging.reader.read(hanging.profile),/timed out/);assert.equal(hanging.calls(),1);
});
test('new-chat variant settings use existing CAS, requested != native/effective, and no native process is created',async()=>{
 const f=fixture(),catalog=await f.reader.read(f.profile),c:any={id:'chat',engine:'gemini',profile:f.profile.id,nativeId:null,model:'legacy-family',effort:'low'};
 const selection={kind:'cli_variant',id:catalog.variants[0].id,catalogRevision:catalog.revision},view=geminiSettingsView(c);
 const data={profile:c.profile,nativeSessionId:null,expectedRevision:view.revision,modelSelection:selection};
 const patch=geminiRequestedPatch(c,data,undefined,{reader:f.reader,profile:f.profile});assert.deepEqual(patch.geminiModelSelection,{kind:'cli_variant',id:selection.id});
 const after=geminiSettingsView({...c,...patch});assert.deepEqual(after.requested,{model:null,effort:null,modelSelection:patch.geminiModelSelection});assert.equal(after.observedSession,null);assert.equal(after.effectiveInference.quality,'unknown');assert.notEqual(after.revision,view.revision);
 assert.throws(()=>geminiRequestedPatch({...c,...patch},data,undefined,{reader:f.reader,profile:f.profile}));
 assert.throws(()=>geminiRequestedPatch(c,{...data,effort:'high'},undefined,{reader:f.reader,profile:f.profile}));assert.equal(f.calls(),1);
 assert.throws(()=>geminiRequestedPatch({...c,agentLaneBinding:{version:1}} as any,data,undefined,{reader:f.reader,profile:f.profile}),(e:any)=>e.status===409&&e.notAccepted);
});
