// Stage 3A/B release gates (integrated from Orchestration Wave 2 with W2-02/W2-03 adaptations).
// No live endpoints, native sessions or default Store.
// The legacy UI oracle is the frozen projection of cac416a749d6/connection.ts:500-519.
// Missing Stage 3 exports are failing tests, never a reason to silently skip a gate.
import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {createHash} from 'node:crypto';
import type {ServerResponse} from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.ts';
import {chatProgress} from '../src/chat-progress.ts';
import {progressEvents,progressEventEntry,recordNativeWriterHold} from '../src/progress-events.ts';
import {CommandRejectedError,commandRejectedBody,ensureCommandRejected,isSqliteBusyError} from '../src/command-errors.ts';
import {failure,json,revisionJson,semanticEtag,writeManagerRouteError} from '../src/http.ts';
import {resolveStaticAsset} from '../src/http-encoding.ts';
import {eligibilityDecision,validLaneEligibility,workEligibility,type LaneEligibilityCode} from '../src/lane-availability.ts';
import {projectOwnerTaskList} from '../src/owner-task-list.ts';
import {WorkspaceConnection,parseEligibility} from '../ui/connection.ts';
import {beginComposerIntent,rejectComposerIntent,savedIntents} from '../ui/composer-intent.ts';
import {classifySendFailure} from '../ui/use-composer-actions.ts';
import {validateGeminiImageAttachments,validateUploadImageAttachments} from '../ui/gemini-attachments.ts';
import {resumeAction} from '../ui/activity-state.ts';
import {manualStepText} from '../ui/manual-continuation.ts';
import {createTranslator} from '../ui/i18n/engine.ts';
import {enCore} from '../ui/i18n/locales/en/core.ts';
import {ruCore} from '../ui/i18n/locales/ru/core.ts';
import {arCore} from '../ui/i18n/locales/ar/core.ts';
import {zhCNCore} from '../ui/i18n/locales/zh-CN/core.ts';
import {ruServer} from '../ui/i18n/server-locales/ru.ts';

const catalogs={en:enCore,ru:ruCore,ar:arCore,'zh-CN':zhCNCore};
type Language=keyof typeof catalogs;
const locales=Object.keys(catalogs) as Language[];
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const taskId='task', stamp='2026-11-06T14:00:00.000Z';
const legacyCursor='Invalid progress cursor';
function temp(t:TestContext){
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'stage3-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}

const codes=[
  'READY','OWNER_LANE_STOP','OWNER_PROJECT_STOP','LEGACY_PAUSE_UNKNOWN','LEGACY_PROJECT_PAUSE_UNKNOWN',
  'SESSION_RELEASED','MODEL_CHANGED','TASK_AUTOCONTINUE_DISABLED','BUSY','RESULT_UNKNOWN','APPLICATION_UNKNOWN',
  'APPLICATION_WAIT','QUOTA_WAIT','AUTH_REQUIRED','HOST_UNAVAILABLE','LEASE_BUSY','OWNER_RESPONSE_REQUIRED',
  'TASK_BLOCKED','DISPATCHER_STOPPED','REGISTRY_ERROR','REVISION_CHANGED','AVAILABILITY_UNKNOWN'
] as const satisfies readonly LaneEligibilityCode[];
test('P1-2 frozen LaneEligibility v2 bytes, including inspect variants',()=>{
  const wire=codes.flatMap(code=>{
    const d=eligibilityDecision(code,'rev');
    return [eligibilityDecision(code),d,workEligibility(d,{id:'work',conversationId:'c',updatedAt:9},{id:'c',nativeId:'n'})];
  });
  assert.equal(wire.length,66);
  assert.equal(sha(JSON.stringify(wire)),'bc1db5c54e6b7739cba42533fce2b1db013720f972429db20ff5ada0a13d03e5');
  for(const entry of wire){
    assert.ok(validLaneEligibility(entry));
    const raw=JSON.stringify(entry);
    assert.equal(JSON.stringify(parseEligibility(JSON.parse(raw))),raw);
    assert.equal(validLaneEligibility({...entry,version:1}),false);
    assert.equal(validLaneEligibility({...entry,version:3}),false);
    assert.equal(validLaneEligibility({...entry,title:'translated'}),false);
  }
  assert.equal(manualStepText,'Continue only the current task: execute the next authorized step and report the result. Do not resume other tasks. Do not enable automatic continuation; respect prior actions and constraints.');
});

// Same valid execution projection as tests/manual-continuation.test.ts. Keep the
// existing production decision function. Translation is an extra final argument.
function manualChat(){
  const c={id:'chat',nativeId:'native',engine:'codex',profile:'profile',updatedAt:stamp,status:'waiting_owner',
    autoContinue:false,activeTaskId:taskId,error:'Continuation held: autocontinue_disabled'};
  return {...c,activity:{version:1,conversationId:c.id,nativeSessionId:c.nativeId,engine:c.engine,profile:c.profile,
    executionHostId:null,revision:stamp,conversationUpdatedAt:stamp,status:c.status,autoContinue:false,
    execution:{state:'none',inputId:null,turnId:null},queue:[],openTasks:[{id:taskId,origin:'owner',status:'waiting_owner'}],
    incomingQueue:{workIds:[],recipientConversationId:c.id,blockedBy:null}}};
}
for(const locale of locales) test('P1-2 step vs owner resume / '+locale,()=>{
  const c=manualChat(), catalog=catalogs[locale];
  const tr=createTranslator(locale,catalog);
  const action=(chat:unknown,n=0)=>Reflect.apply(resumeAction,undefined,[chat,n,tr.t]);
  const step=action(c), resume=action({...c,status:'paused_by_owner'});
  assert.equal(step?.kind,'step');
  assert.equal(resume?.kind,'resume');
  assert.equal(action(c,1),undefined);
  assert.equal(action({...c,activity:undefined})?.kind,'compose');
  assert.equal(action({...c,activity:{...c.activity,conversationId:'foreign'}}),undefined);
  assert.equal(action({...c,status:'waiting_children'}),undefined);
  assert.equal(action({...c,error:'Waiting for colleague result.',taskState:JSON.stringify({
    status:'waiting_owner',summary:'Waiting for colleague result.',turnId:'turn'})}),undefined);
  assert.deepEqual([step.label,resume.label],[catalog['status.continueOneStep'],catalog['header.resumeLane']]);
  assert.notEqual(step.label,resume.label);
});

test('3A owner tasks keep machine reasons, counts and non-Russian author text separate',()=>{
  const work={id:'w',title:'用户任务',status:'running',createdAt:1,updatedAt:2,
    ownerScope:{obligations:[{kind:'task',id:'g',title:'Goal',priority:0},
      ...['a','b'].map(id=>({kind:'step',parentTaskId:'g',title:id,id}))]}};
  const inspect=(_w:unknown,id?:string)=>id==='a'?{status:'completed' as const,reason:'owner_task_completed'}:
    {status:'running' as const,reason:'exact_native_execution',active:true,nextStep:'检查 1'};
  const list=projectOwnerTaskList([work as any],inspect);
  const row:any=list.items[0];
  assert.equal(row.reasonCode,'exact_native_execution');
  assert.deepEqual(row.stepProgress,{completed:1,total:2});
  assert.equal((list.current as any)?.reasonCode,'exact_native_execution');
  assert.equal(row.steps[0].reasonCode,'owner_task_completed');
  assert.equal(row.nextStep,'检查 1');
  assert.equal(row.title,'Goal');
  assert.equal(row.status,'running');
  assert.equal(row.section,'unfinished');
  const authored='Review required - 需要确认';
  const extra=projectOwnerTaskList([{...work,ownerScope:{obligations:[],deferredTasks:[
    {id:'later',title:'Later',reason:authored}]}} as any],()=>({status:'waiting_owner',reason:authored}));
  for(const item of extra.items){
    assert.equal(item.reason,authored);
    assert.ok(!(item as any).reasonCode,'unrecognized free text classified as a machine reason');
  }
  assert.equal(extra.items.length,2);
});

// A synchronous response sink. We exercise the actual HTTP encoders with
// identity, so there is no async compression or network server in these tests.
function response(method='POST',headers:Record<string,string>={},epoch='m1'){
  let status=0,bytes=Buffer.alloc(0),ended=false;
  const h=new Headers({'X-Manager-Epoch':epoch});
  const res:any={req:{method,headers:{'accept-encoding':'identity',...headers}},getHeader:(k:string)=>h.get(k)??undefined,
    setHeader:(k:string,v:string)=>h.set(k,String(v)),
    writeHead(n:number,values:Record<string,string>){status=n;for(const [k,v] of Object.entries(values))h.set(k,String(v));},
    end(data?:Buffer){ended=true;bytes=Buffer.from(data??'');}};
  return {res:res as ServerResponse,h,finish(){
    assert.ok(ended,'HTTP response was not ended');
    return {status,body:bytes.length?JSON.parse(bytes.toString('utf8')):null,bytes:bytes.length};
  }};
}
function fromFailure(err:unknown){
  const reply=response();failure(reply.res,err);return reply.finish();
}
function fromManagerError(err:unknown){
  const reply=response();writeManagerRouteError(reply.res,err);return reply.finish();
}
function busy(){
  return new CommandRejectedError('BUSY','Lane is busy',409,
    {retryable:true,errorKey:'command.BUSY',errorParams:{}} as any);
}
function stopped(){
  return new CommandRejectedError('STOPPED','Execution stopped',409,
    {errorKey:'command.STOPPED',errorParams:{}} as any);
}
const oldReceipt={error:'Lane is busy',code:'BUSY',notAccepted:true,retryable:true};
const descriptor={errorKey:'command.BUSY',errorParams:{}};
const busyText={en:'Another operation is in progress.',ru:ruServer['command.BUSY'],
  ar:'هناك عملية أخرى قيد التنفيذ.','zh-CN':'另一项操作正在进行。'};
const oldStoppedReceipt={error:'Execution stopped',code:'STOPPED',notAccepted:true};
const stoppedDescriptor={errorKey:'command.STOPPED',errorParams:{}};
const stoppedText={en:'Execution has been stopped.',ru:ruServer['command.STOPPED'],
  ar:'أُوقف التنفيذ.','zh-CN':'执行已停止。'};
async function rejectAtClient(body:unknown,status=409,endpoint='/api/conversations/chat/messages',method='POST'){
  let calls=0;
  const client=new WorkspaceConnection(async url=>{
    if(String(url).includes('/health'))return Response.json({ok:true});
    calls++;return Response.json(body,{status});
  },null);
  await client.connect();
  const err:any=await client.json(endpoint,{method}).then(()=>null,e=>e);
  assert.equal(calls,1,'no retry/replay');
  assert.ok(err instanceof Error);
  assert.equal((err as any).status,status);
  return err as any;
}
type Translate=(error:unknown,locale:Language,context:'command'|'progress'|'settings'|'proxy')=>string;
let cachedRenderer:Promise<Translate>|undefined;
function renderer():Promise<Translate>{
  if(!cachedRenderer){
    cachedRenderer=(async()=>{
      const url=new URL('../ui/i18n/server-messages.ts',import.meta.url);
      assert.ok(fs.existsSync(url),'3A requires ui/i18n/server-messages.ts');
      const mod=await import(url.href);
      assert.equal(typeof mod.translateServerError,'function');
      assert.equal(typeof mod.loadServerCatalog,'function');
      await Promise.all(locales.map(l=>mod.loadServerCatalog(l)));
      return (error,locale,context)=>mod.translateServerError(error,context,locale);
    })();
  }
  return cachedRenderer;
}

test('P1-3 confirmed command refusal survives BOTH manager and generic HTTP paths',async()=>{
  const err=busy(), receipt=commandRejectedBody(err);
  assert.equal((err as any).errorKey,descriptor.errorKey);
  assert.deepEqual(Object.entries((err as any).errorParams),[]);
  assert.deepEqual(JSON.parse(JSON.stringify(receipt)),{...oldReceipt,...descriptor});
  // manager sends commandRejectedBody with json. failure is a parallel handler,
  // not a function accepting an already-serialized receipt.
  const sink=response();json(sink.res,err.status,receipt);
  const direct=sink.finish(), generic=fromFailure(err);
  assert.equal(direct.status,409);
  assert.deepEqual(generic,direct);
  const client=await rejectAtClient(generic.body);
  assert.equal(client.code,'BUSY');assert.equal(client.message,oldReceipt.error);
  assert.equal(client.notAccepted,true);assert.equal(client.retryable,true);assert.equal(client.uncertain,false);
  assert.equal(client.errorKey,descriptor.errorKey);assert.deepEqual(Object.entries(client.errorParams),[]);
  const translate=await renderer();
  for(const locale of locales) assert.equal(translate(client,locale,'command'),busyText[locale]);
});
test('P1-3 wrapper preserves rejection metadata but not private fields',async()=>{
  const incoming=Object.assign(new Error(oldReceipt.error),{status:409,code:'BUSY',attachmentId:'file-id',
    ...descriptor,secret:'never ship me'});
  const wrapped=ensureCommandRejected(incoming,'INVALID_INPUT','other');
  const body=JSON.parse(JSON.stringify(commandRejectedBody(wrapped)));
  assert.equal(body.errorKey,descriptor.errorKey);assert.deepEqual(body.errorParams,{});
  assert.equal(body.attachmentId,'file-id');assert.equal(body.code,'BUSY');assert.equal(body.notAccepted,true);
  assert.ok(!JSON.stringify(body).includes(incoming.secret));
  const client=await rejectAtClient(body);
  assert.equal(client.attachmentId,'file-id');assert.equal(client.errorKey,descriptor.errorKey);
});
test('P1-3 nonempty validated parameters travel intact, untrusted descriptors cannot change meaning',async()=>{
  const params={model:'model-X',effort:'effort-Y'};
  const err=Object.assign(new Error('Unsupported settings'),{status:400,errorKey:'settings.effort',errorParams:params});
  const reply=fromFailure(err);
  assert.equal(reply.status,400);
  const client=await rejectAtClient(reply.body,400,'/api/conversations/chat/model');
  assert.equal(client.errorKey,'settings.effort');
  assert.deepEqual({...client.errorParams},params);
  const translate=await renderer();
  for(const l of locales){
    const value=translate(client,l,'settings');
    assert.ok(value.includes(params.model)&&value.includes(params.effort));
    assert.ok(!value.includes('{model}'));
  }
  for(const bad of [Object.create(params),{...params,model:'x'.repeat(10000)},{...params,model:Infinity},
      {...params,extra:'x'},JSON.parse('{"__proto__":{},"effort":"a","model":"b"}')]){
    assert.equal(translate(Object.assign(new Error(err.message),{status:400,errorKey:err.errorKey,errorParams:bad}),'en','settings'),err.message);
  }
  // Mismatched domain key on command context: rejected; unambiguous legacy code (STOPPED) falls back to its
  // canonical translation, while multi-presentation legacy BUSY preserves its specific original text (schema.ts:332).
  const mismatchStopped=Object.assign(new Error(oldStoppedReceipt.error),oldStoppedReceipt,{status:409,errorKey:'settings.effort',errorParams:params});
  assert.equal(translate(mismatchStopped,'en','command'),stoppedText.en);
  const mismatchBusy=Object.assign(new Error(oldReceipt.error),oldReceipt,{status:409,errorKey:'settings.effort',errorParams:params});
  assert.equal(translate(mismatchBusy,'en','command'),oldReceipt.error);
});
test('P1-3 uncertain delivery stays distinct from a definite denial or an offline gate',async()=>{
  const lost=await rejectAtClient({error:'lost ACK',code:'ANSWER_DELIVERY_UNKNOWN',uncertain:true,outcome:'unknown'},502);
  assert.equal(lost.uncertain,true);assert.equal(lost.outcome,'unknown');assert.equal(lost.notAccepted,false);
  assert.equal(lost.notSent,false);
  const gate=new WorkspaceConnection(async()=>assert.fail('offline transport used'),null);
  await assert.rejects(gate.json('/api/chat',{method:'POST'}),e=>(e as any).localGateBlocked===true &&
    !(e as any).notAccepted && !(e as any).notSent);
  const denied=await rejectAtClient({...oldReceipt,outcome:'rejected'});
  assert.equal(denied.outcome,'rejected');assert.equal(denied.notAccepted,true);assert.equal(denied.uncertain,false);
});

test('P1-3 upstream_timeout separates unknown writes and unavailable reads even with a mismatched key',async()=>{
  const proxy={code:'upstream_timeout',error:'fallback',retryable:false};
  const write=await rejectAtClient({...proxy,outcome:'unknown',errorKey:'proxy.readTimeout',errorParams:{}},504);
  const read=await rejectAtClient({...proxy,outcome:'unavailable'},504,'/api/conversations','GET');
  assert.equal(write.outcome,'unknown');assert.equal(read.outcome,'unavailable');
  assert.ok(!write.notAccepted&&!write.notSent&&!write.retryable);
  const translate=await renderer();
  assert.equal(translate(write,'en','proxy'),'Result unconfirmed. Check the action before trying again.');
  assert.equal(translate(read,'en','proxy'),'The manager did not respond in time.');
});
function fixture(t:TestContext){
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'stage3-db-'));
  let store:Store|undefined;
  t.after(()=>{store?.close();fs.rmSync(root,{recursive:true,force:true});});
  const cfg:any={runtime:root,databasePath:path.join(root,'workspace.sqlite'),userRoot:path.join(root,'users')};
  store=new Store(cfg.databasePath);
  const c=store.create({engine:'codex',profile:'.fixture',cwd:root,createdAt:stamp} as any);
  const db=store.db,id=c.id;
  const insert=db.prepare('INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)');
  let i=0;
  const add=(body:unknown,type='error',title='RUN')=>Number(insert.run(id,type,title,JSON.stringify(body),
    new Date(Date.parse(stamp)+1000*(++i)).toISOString()).lastInsertRowid);
  const page=(cursor='')=>chatProgress(cfg,id,cursor,db);
  const raw=()=>db.prepare('SELECT seq,type,title,hex(body) AS bytes,created_at FROM events WHERE conversation_id=? ORDER BY seq').all(id);
  // Match the activity endpoint, src/manager-conversation-read-routes.ts:401.
  const exported=()=>JSON.stringify({activity:store!.events(id)});
  const snapshot=()=>({raw:raw(),exported:exported()});
  return {db,id,add,page,snapshot,exported};
}
test('P1-3 invalid cursor carries explicit numeric 400, stable code and old client sentinel',async t=>{
  const f=fixture(t);
  const source=(await f.page()).source;
  const encode=(o:object)=>Buffer.from(JSON.stringify(o)).toString('base64url');
  for(const cursor of ['!', 'A'.repeat(8193), encode({source:'foreign',native:null,db:null,event:1}),
    encode({source,db:null,event:0,native:null}),encode({source,db:-1,event:null,native:null}),encode({source,db:1,event:null,native:123})]){
    const error:any=await f.page(cursor).then(()=>null,e=>e);
    assert.equal(error?.status,400);
    assert.equal(error.code,'INVALID_PROGRESS_CURSOR');
    const r=fromFailure(error);
    assert.equal(r.status,400);
    assert.deepEqual(r.body,{error:legacyCursor,code:'INVALID_PROGRESS_CURSOR',errorKey:'progress.INVALID_PROGRESS_CURSOR',errorParams:{}});
    const client=await rejectAtClient(r.body,400,'/api/conversations/chat/progress','GET');
    assert.equal(client.code,error.code);assert.equal(client.message,legacyCursor);
    assert.equal(client.errorKey,r.body.errorKey);
    assert.equal((await renderer())(client,'en','progress'),'Invalid progress cursor.');
  }
});

const oldRun={message:'Entity is already open in RUN. test'};
const runMessage={key:'progress.RUN_CONFLICT',params:{}};
const run=(conflictKey:string,attempt:number)=>({
  source:'manager',code:'RUN_CONFLICT',conflictKey,attempt,i18n:runMessage,
  message:'RUN is busy, attempt '+attempt,
});
function episodes(f:ReturnType<typeof fixture>,before=0){
  return progressEvents(f.db,f.id,before).map(r=>[r.seq,r.lastSeq,r.repeats,Boolean(r.runConflict)]);
}
test('P1-4 historical RUN repeats, progress splits and cursor inside an episode preserve the raw export',async t=>{
  const f=fixture(t), a=f.add(oldRun),b=f.add(oldRun),c=f.add(oldRun);
  f.add({text:'break'},'progress');
  const d=f.add(oldRun),e=f.add(oldRun), w=f.add(oldRun,'run_wait');
  const frozen=f.snapshot();
  assert.ok(JSON.parse(frozen.exported).activity.some((x:any)=>x.body.message===oldRun.message));
  f.db.exec('PRAGMA query_only=ON');
  assert.deepEqual(episodes(f),[[w,w,1,false],[d,e,2,true],[a,c,3,true]]);
  assert.deepEqual(episodes(f,b),[[a,c,3,true]]);
  assert.deepEqual(episodes(f,a),[]);
  const page=await f.page();
  assert.equal(page.entries.find((r:any)=>r.id==='event:'+a)?.repeats,3);
  assert.equal(page.entries.find((r:any)=>r.id==='event:'+a)?.lastAt,new Date(Date.parse(stamp)+3000).toISOString());
  assert.deepEqual(f.snapshot(),frozen);
});
test('P1-4 old + new, different keys and progress are distinct, raw bytes and Store.events unchanged',async t=>{
  const f=fixture(t), a=f.add(oldRun),b=f.add(oldRun);
  const c=f.add(run('lane-1',1)),d=f.add(run('lane-1',2),'error','changed caption');
  const e=f.add(run('lane-2',3));
  f.add({text:'boundary'},'progress');
  const g=f.add(run('lane-2',4)),h=f.add(run('lane-2',5));
  const original=f.snapshot();
  f.db.exec('PRAGMA query_only=ON');
  try {
    assert.deepEqual(episodes(f),[[g,h,2,true],[e,e,1,true],[c,d,2,true],[a,b,2,true]]);
    assert.deepEqual(episodes(f,d),[[c,d,2,true],[a,b,2,true]]);
    const [row]=progressEvents(f.db,f.id);
    assert.deepEqual(JSON.parse(JSON.stringify(progressEventEntry(row))).i18n,runMessage);
    const page=await f.page(),entry:any=page.entries.find((r:any)=>r.id==='event:'+g);
    assert.deepEqual(JSON.parse(JSON.stringify(entry)).i18n,runMessage);
    assert.equal(entry.lastAt,new Date(Date.parse(stamp)+8000).toISOString());
    assert.equal(entry.repeats,2);
  } finally {assert.deepEqual(f.snapshot(),original);}
});
test('P1-4 an arbitrary provider code, untrusted source or incomplete id cannot forge a trusted episode',t=>{
  const f=fixture(t);
  for(const body of [{code:'RUN_CONFLICT',message:'tool output'},
    {...run('lane-1',1),source:'provider',message:oldRun.message},
    {...run('',1),message:oldRun.message}]){
    f.add(body);f.add(body);
  }
  const rows=progressEvents(f.db,f.id);
  assert.equal(rows.length,6);
  for(const row of rows){
    assert.equal(Boolean(row.runConflict),false);
    assert.equal((progressEventEntry(row) as any).i18n,undefined);
    assert.equal(progressEventEntry(row).text,JSON.parse(row.body).message);
  }
});
for(const size of [60,61]) for(const modern of [false,true]) test(
  'P1-4 '+size+' episodes, oldest full episode across cursor / '+(modern?'structured':'legacy'),async t=>{
    const f=fixture(t),ids:number[]=[];
    for(let i=0;i<size;i++){
      const body=(j:number)=>modern?run('conflict-'+i,j):{...oldRun,message:oldRun.message+' '+i};
      ids.push(f.add(body(1)));f.add(body(2));
    }
    const original=f.snapshot();
    f.db.exec('PRAGMA query_only=ON');
    try{
      const head=await f.page();
      assert.equal(head.entries.length,60);
      assert.equal(head.hasMore,size===61);assert.equal(Boolean(head.cursor),size===61);
      let all=head.entries;
      if(head.cursor){
        const tail=await f.page(head.cursor);
        assert.equal(tail.hasMore,false);assert.equal(tail.entries.length,1);
        assert.equal(tail.entries[0].id,'event:'+ids[0]);
        all=all.concat(tail.entries);
      }
      assert.equal(all.length,size);
      assert.deepEqual(all.map((e:any)=>e.id).sort(),ids.map(i=>'event:'+i).sort());
      assert.ok(all.every((e:any)=>e.repeats===2));
    }finally{assert.deepEqual(f.snapshot(),original);}
  });

for(const ext of ['js','css'])test('P1-5 missing '+ext+' is HTTP 404, non-asset SPA route survives',t=>{
  const dir=temp(t);
  fs.mkdirSync(path.join(dir,'assets'));
  fs.writeFileSync(path.join(dir,'index.html'),'<!doctype html>');
  const valid='/assets/core-abcd1234.'+ext;
  fs.writeFileSync(path.join(dir,valid),'/* valid */');
  const found=resolveStaticAsset(dir,valid,'identity');
  assert.equal(path.basename(found.file),path.basename(valid));
  assert.equal(path.basename(resolveStaticAsset(dir,'/chat/a','identity').file),'index.html');
  for(const accept of ['identity','br, gzip']){
    let err:any;
    try{resolveStaticAsset(dir,'/assets/missing-12345678.'+ext,accept);}catch(e){err=e;}
    assert.equal(err?.status,404);
    assert.equal(fromFailure(err).status,404);
  }
});

for(const mode of ['semantic','revision']) test('G170 '+mode+' 200 → 304 shared by four languages until epoch changes',()=>{
  let serializations=0,reads=0;
  const revision={chat:'chat',revision:73}, payload={toJSON(){serializations++;return {...revision,serverNow:'volatile'};}};
  function send(locale:Language,epoch:string,tag?:string){
    const r=response('GET',{'accept-language':locale,...(tag?{'if-none-match':tag}:{})},epoch);
    if(mode==='semantic')json(r.res,200,payload,semanticEtag(r.res,revision));
    else revisionJson(r.res,revision,()=>{reads++;return payload;});
    const result=r.finish();
    assert.equal(r.h.get('vary')?.toLowerCase(),'accept-encoding');
    assert.equal(r.h.get('x-manager-epoch'),epoch);
    const etag=r.h.get('etag');assert.ok(etag);
    return {...result,etag};
  }
  const first=send('en','a');
  assert.equal(first.status,200);assert.equal(first.body.revision,73);
  for(const lang of locales){
    const next=send(lang,'a',first.etag);
    assert.equal(next.status,304);assert.equal(next.bytes,0);assert.equal(next.etag,first.etag);
  }
  assert.equal(serializations,1);assert.equal(reads,mode==='revision'?1:0);
  const changed=send('ar','b',first.etag);
  assert.equal(changed.status,200);assert.notEqual(changed.etag,first.etag);
  assert.equal(serializations,2);
  // A matching validator does not override an unacceptable representation.
  const refused=response('GET',{'accept-language':'zh-CN','if-none-match':changed.etag,
    'accept-encoding':'identity;q=0, br;q=0, gzip;q=0'},'b');
  if(mode==='semantic')json(refused.res,200,payload,semanticEtag(refused.res,revision));
  else revisionJson(refused.res,revision,()=>payload);
  assert.equal(refused.finish().status,406);
  assert.equal(refused.h.get('vary')?.toLowerCase(),'accept-encoding');
});
test('G170 WorkspaceConnection reuses exactly the same decoded object on 304 and separates manager epochs',async()=>{
  let epoch='manager-a', serializations=0;
  const statuses:number[]=[];
  const conn=new WorkspaceConnection(async (url,init)=>{
    if(String(url).includes('/health'))return Response.json({ok:true,managerEpoch:epoch});
    const request=new Headers(init?.headers);
    const r=response('GET',Object.fromEntries(request.entries()),epoch);
    json(r.res,200,{toJSON(){serializations++;return {id:123};}},semanticEtag(r.res,{revision:1}));
    const {status,body}=r.finish();statuses.push(status);
    return new Response(body===null?null:JSON.stringify(body),{status,headers:r.h});
  },null);
  await conn.connect();
  const url='/api/conversations', obj=await conn.json(url);
  for(const locale of locales) assert.equal(await conn.json(url,{headers:{'Accept-Language':locale}}),obj);
  assert.deepEqual(statuses,[200,304,304,304,304]);assert.equal(serializations,1);
  epoch='manager-b';
  const after=await conn.json(url);
  assert.notEqual(after,obj);assert.equal(statuses.at(-1),200);
  assert.equal(serializations,2);
});

// Transport compatibility, not an assertion that two real releases were deployed.
// Old consumer only knows these fields. New producer always goes through production code.
function legacyView(data:any){
  return {message:data.error,notAccepted:data.notAccepted===true,code:data.code,
    uncertain:data.uncertain===true,retryable:data.retryable===true};
}
for(const ui of ['old','new'])for(const server of ['old','new'])
  test('3B compatibility (unambiguous STOPPED) / UI '+ui+' × server '+server,async()=>{
    const wire=server==='old'?oldStoppedReceipt:commandRejectedBody(stopped());
    const body=JSON.parse(JSON.stringify(wire));
    if(server==='new')assert.deepEqual(body,{...oldStoppedReceipt,...stoppedDescriptor});
    if(ui==='old')assert.deepEqual(legacyView(body),legacyView(oldStoppedReceipt));
    else{
      const error=await rejectAtClient(body);
      assert.equal(error.notAccepted,true);assert.equal(error.code,oldStoppedReceipt.code);
      const translate=await renderer();
      for(const lang of locales)assert.equal(translate(error,lang,'command'),stoppedText[lang]);
    }
  });
for(const ui of ['old','new'])for(const server of ['old','new'])
  test('3B compatibility (multi-presentation BUSY) / UI '+ui+' × server '+server,async()=>{
    const wire=server==='old'?oldReceipt:commandRejectedBody(busy());
    const body=JSON.parse(JSON.stringify(wire));
    if(server==='new')assert.deepEqual(body,{...oldReceipt,...descriptor});
    if(ui==='old')assert.deepEqual(legacyView(body),legacyView(oldReceipt));
    else{
      const error=await rejectAtClient(body);
      assert.equal(error.notAccepted,true);assert.equal(error.code,oldReceipt.code);
      const translate=await renderer();
      // New server supplies explicit errorKey -> translates cleanly; old server omits errorKey -> preserves specific legacy BUSY text.
      for(const lang of locales){
        assert.equal(translate(error,lang,'command'),server==='new'?busyText[lang]:oldReceipt.error);
      }
    }
  });
test('3B rollback / same new client against new → old → new responses, old UI still sees fallback',async()=>{
  const modernStopped=commandRejectedBody(stopped());
  assert.equal(modernStopped.errorKey,stoppedDescriptor.errorKey);
  const stream=[modernStopped,oldStoppedReceipt,modernStopped];
  const conn=new WorkspaceConnection(async url=>String(url).includes('/health')?Response.json({ok:true}):
    Response.json(stream.shift(),{status:409}),null);
  await conn.connect();
  const translate=await renderer();
  for(const key of [stoppedDescriptor.errorKey,undefined,stoppedDescriptor.errorKey]){
    const error=await conn.json('/api/conversations/chat/messages',{method:'POST'}).catch(e=>e);
    assert.equal(error.errorKey,key);assert.equal(error.notAccepted,true);
    assert.equal(translate(error,'ar','command'),stoppedText.ar);
  }
  assert.equal(stream.length,0);
  assert.deepEqual(legacyView(modernStopped),legacyView(oldStoppedReceipt));

  // Also verify BUSY rollback preserves specific legacy text when server rolls back and resumes translation on roll-forward.
  const modernBusy=commandRejectedBody(busy());
  const busyStream=[modernBusy,oldReceipt,modernBusy];
  const connBusy=new WorkspaceConnection(async url=>String(url).includes('/health')?Response.json({ok:true}):
    Response.json(busyStream.shift(),{status:409}),null);
  await connBusy.connect();
  for(const [key,expected] of [[descriptor.errorKey,busyText.ar],[undefined,oldReceipt.error],[descriptor.errorKey,busyText.ar]] as const){
    const error=await connBusy.json('/api/conversations/chat/messages',{method:'POST'}).catch(e=>e);
    assert.equal(error.errorKey,key);assert.equal(error.notAccepted,true);
    assert.equal(translate(error,'ar','command'),expected);
  }
  assert.equal(busyStream.length,0);
  assert.deepEqual(legacyView(modernBusy),legacyView(oldReceipt));
});

test('F1: unknown/uncertain outcome takes precedence over both wire and legacy branches; contradictory code/status rejected; failure preserves delivery flags',async()=>{
  const translate=await renderer();
  // 1. WorkspaceConnection -> command, uncertain=true, STOPPED, command.STOPPED
  const probe1=await rejectAtClient({error:'Result unconfirmed',code:'STOPPED',uncertain:true,errorKey:'command.STOPPED',errorParams:{}},409);
  assert.equal(probe1.uncertain,true);assert.equal(probe1.notAccepted,false);
  assert.equal(translate(probe1,'en','command'),'Result unconfirmed');
  assert.notEqual(translate(probe1,'en','command'),stoppedText.en);

  // 2. WorkspaceConnection -> settings, outcome='unknown', CONTINUATION_MOVED_TO_TASK
  const probe2=await rejectAtClient({error:'Result unconfirmed',code:'CONTINUATION_MOVED_TO_TASK',outcome:'unknown'},409,'/api/conversations/chat/settings');
  assert.equal(probe2.outcome,'unknown');assert.equal(probe2.notAccepted,false);
  assert.equal(translate(probe2,'en','settings'),'Result unconfirmed');

  // 3. WorkspaceConnection -> settings, uncertain=true, outcome='unavailable', upstream_timeout, proxy.readTimeout
  const probe3=await rejectAtClient({error:'Result unconfirmed',code:'upstream_timeout',uncertain:true,outcome:'unavailable',errorKey:'proxy.readTimeout',errorParams:{}},504,'/api/conversations/chat/settings');
  assert.equal(probe3.uncertain,true);assert.equal(probe3.outcome,'unavailable');assert.equal(probe3.notAccepted,false);
  assert.equal(translate(probe3,'en','settings'),'Result unconfirmed');

  // 4. Direct call: command, status 409, code STOPPED, contradictory same-domain errorKey command.EMPTY_INPUT
  const probe4=Object.assign(new Error('Result unconfirmed'),{status:409,code:'STOPPED',errorKey:'command.EMPTY_INPUT',errorParams:{}});
  assert.equal(translate(probe4,'en','command'),'Result unconfirmed');
  assert.notEqual(translate(probe4,'en','command'),'Enter a message.');

  // 5. Generic failure() preserves explicit uncertain and outcome flags without inferring from text
  const answerErr=Object.assign(new Error('Answer uncertain'),{
    status:409,code:'ANSWER_DELIVERY_UNKNOWN',uncertain:true,outcome:'unknown',
    errorKey:'control.ANSWER_DELIVERY_UNKNOWN',errorParams:{},
  });
  const reply=fromFailure(answerErr);
  assert.equal(reply.status,409);
  assert.equal(reply.body.uncertain,true);
  assert.equal(reply.body.outcome,'unknown');
  assert.equal(reply.body.code,'ANSWER_DELIVERY_UNKNOWN');
  assert.equal(reply.body.errorKey,'control.ANSWER_DELIVERY_UNKNOWN');
  assert.equal(reply.body.notAccepted,undefined);

  // 6. F1 R2/R3: BOTH generic failure() AND real manager catch dispatcher (writeManagerRouteError)
  // AND direct commandRejectedBody() refuse to downgrade uncertain/unknown outcome into notAccepted=true or command.STOPPED.
  const conflictingServerErr=Object.assign(new Error('Result unconfirmed'),{
    status:409,code:'STOPPED',notAccepted:true,uncertain:true,outcome:'unknown',
    errorKey:'command.STOPPED',errorParams:{},
  });
  const conflictingRejected=Object.assign(stopped(),{uncertain:true,outcome:'unknown'});
  const uncertainOnlyErr=Object.assign(new Error('Result unconfirmed'),{
    status:409,code:'STOPPED',notAccepted:true,uncertain:true,errorKey:'command.STOPPED',errorParams:{},
  });
  const unknownOutcomeOnlyErr=Object.assign(new Error('Result unconfirmed'),{
    status:409,code:'STOPPED',notAccepted:true,outcome:'unknown',errorKey:'command.STOPPED',errorParams:{},
  });
  for(const errCase of [conflictingServerErr,conflictingRejected,uncertainOnlyErr,unknownOutcomeOnlyErr]){
    for(const replyCase of [fromFailure(errCase),fromManagerError(errCase)]){
      assert.equal(replyCase.status,409);
      assert.equal(replyCase.body.notAccepted,undefined);
      assert.equal(replyCase.body.retryable,undefined);
      assert.equal(replyCase.body.errorKey,undefined);
      assert.equal(replyCase.body.errorParams,undefined);
      assert.ok(replyCase.body.uncertain===true || replyCase.body.outcome==='unknown');
    }
    const directBody=commandRejectedBody(errCase);
    assert.equal(directBody.notAccepted,undefined);
    assert.equal(directBody.errorKey,undefined);
    assert.ok(directBody.uncertain===true || directBody.outcome==='unknown');
  }

  // Manager special ANSWER_DELIVERY_UNKNOWN envelope stays intact (even if notAccepted was set)
  const mgrAnswer=fromManagerError(Object.assign(new Error('Answer uncertain'),{
    status:409,code:'ANSWER_DELIVERY_UNKNOWN',notAccepted:true,uncertain:true,outcome:'unknown',
  }));
  assert.equal(mgrAnswer.status,409);
  assert.equal(mgrAnswer.body.code,'ANSWER_DELIVERY_UNKNOWN');
  assert.equal(mgrAnswer.body.uncertain,true);
  assert.equal(mgrAnswer.body.outcome,'unknown');
  assert.equal(mgrAnswer.body.errorKey,'control.ANSWER_DELIVERY_UNKNOWN');
  assert.equal(mgrAnswer.body.notAccepted,undefined);

  // Confirmed refusal without uncertainty still routes through commandRejectedBody with notAccepted=true
  const mgrConfirmed=fromManagerError(stopped());
  assert.equal(mgrConfirmed.status,409);
  assert.equal(mgrConfirmed.body.notAccepted,true);
  assert.equal(mgrConfirmed.body.code,'STOPPED');
  assert.equal(mgrConfirmed.body.errorKey,'command.STOPPED');

  // End-to-end R3 F1 chain: real writeManagerRouteError -> real WorkspaceConnection -> real classifySendFailure
  // preserves BOTH primary and split composer intent IDs with empty drafts until reconciliation.
  const mgrWire=fromManagerError(conflictingServerErr);
  const clientErr=await rejectAtClient(mgrWire.body,mgrWire.status,'/api/conversations/c-primary/messages');
  assert.equal(clientErr.uncertain,true);
  assert.equal(clientErr.outcome,'unknown');
  assert.equal(clientErr.notAccepted,false);
  assert.equal(clientErr.errorKey,undefined);
  const classification=classifySendFailure(clientErr);
  assert.equal(classification.uncertainDelivery,true);
  assert.equal(classification.definiteRefusal,false);
  const mem=new Map<string,string>();
  const storage={
    getItem:(k:string)=>mem.get(k)??null,
    setItem:(k:string,v:string)=>{mem.set(k,v);return true;},
    removeItem:(k:string)=>{mem.delete(k);return true;},
    trySetItem:(k:string,v:string)=>{mem.set(k,v);return true;},
    tryRemoveItem:(k:string)=>{mem.delete(k);return true;},
    listKeys:(prefix:string)=>({ok:true,supported:true,keys:[...mem.keys()].filter(k=>k.startsWith(prefix))}),
  };
  const primaryIntent=beginComposerIntent(storage,'c-primary',{id:'intent-primary-1',text:'Primary draft',attachments:[]},[],'v1');
  const splitIntent=beginComposerIntent(storage,'c-split',{id:'intent-split-2',text:'Split draft',attachments:[]},[],'v2');
  for(const [chatId,intent] of [['c-primary',primaryIntent],['c-split',splitIntent]] as const){
    const perPaneErr=await rejectAtClient(mgrWire.body,mgrWire.status,`/api/conversations/${chatId}/messages`);
    const decision=classifySendFailure(perPaneErr);
    assert.equal(decision.definiteRefusal,false);
    if(decision.definiteRefusal) rejectComposerIntent(storage,chatId,intent,'restore');
    assert.deepEqual(savedIntents(storage,chatId).map(i=>i.id),[intent.id],'original intent ID must stay preserved');
    assert.equal(storage.getItem('aw-draft-'+chatId)??'','','draft must stay empty while delivery is uncertain');
  }
  const confirmedClientErr=await rejectAtClient(mgrConfirmed.body,mgrConfirmed.status,'/api/conversations/c-confirmed/messages');
  assert.equal(classifySendFailure(confirmedClientErr).definiteRefusal,true);

  // 7. F1 R2: Contradictory settings codes and proxy.writeUnknown with unavailable outcome are rejected
  const mod=await import('../ui/i18n/server-messages.ts');
  const trEn=createTranslator('en',enCore).t;
  const badSettings1=mod.captureServerError(
    Object.assign(new Error('Original 1'),{status:400,code:'STOPPED',errorKey:'settings.noEffort',errorParams:{model:'X'}}),
    'settings',
  );
  assert.equal(mod.renderStoredUiError(badSettings1,'en',trEn),'Original 1');
  const badSettings2=mod.captureServerError(
    Object.assign(new Error('Original 2'),{status:400,code:'CONTINUATION_MOVED_TO_TASK',errorKey:'settings.fast',errorParams:{model:'X'}}),
    'settings',
  );
  assert.equal(mod.renderStoredUiError(badSettings2,'en',trEn),'Original 2');
  const badProxy=mod.captureServerError(
    Object.assign(new Error('Original read timeout'),{status:504,code:'upstream_timeout',outcome:'unavailable',errorKey:'proxy.writeUnknown',errorParams:{}}),
    'proxy',
  );
  assert.equal(mod.renderStoredUiError(badProxy,'en',trEn),'Original read timeout');
});

test('F2: server & client reject extra errorParams, oversized values, unknown keys, inherited descriptors and getters',async()=>{
  const translate=await renderer();
  // 1. Extra fields inside errorParams for empty-schema command.BUSY must never serialize
  const noisyBusy=new CommandRejectedError('BUSY','Lane is busy',409,{
    retryable:true,
    errorKey:'command.BUSY',
    errorParams:{token:'EXAMPLE_ONLY',trace:'sample',arbitrary:2} as any,
  });
  const bodyDirect=JSON.parse(JSON.stringify(commandRejectedBody(noisyBusy)));
  const bodyGeneric=fromFailure(noisyBusy).body;
  for(const b of [bodyDirect,bodyGeneric]){
    assert.equal(b.errorKey,undefined);
    assert.equal(b.errorParams,undefined);
    assert.ok(!JSON.stringify(b).includes('EXAMPLE_ONLY'));
    assert.ok(!JSON.stringify(b).includes('trace'));
  }

  // 2. Unknown key x.OTHER with 10000-char param is omitted by failure()
  const unknownKeyErr=Object.assign(new Error('Raw fallback'),{status:400,errorKey:'x.OTHER',errorParams:{a:'x'.repeat(10000)}});
  const unknownReply=fromFailure(unknownKeyErr).body;
  assert.equal(unknownReply.errorKey,undefined);
  assert.equal(unknownReply.errorParams,undefined);

  // 3. Oversized valid key param is omitted by failure()
  const longParamErr=Object.assign(new Error('Raw fallback'),{status:400,errorKey:'settings.effort',errorParams:{model:'x'.repeat(10000),effort:'high'}});
  const longReply=fromFailure(longParamErr).body;
  assert.equal(longReply.errorKey,undefined);
  assert.equal(longReply.errorParams,undefined);

  // 4. Prototype-inherited errorKey rejected on BOTH server and client
  const inherited=Object.create({errorKey:'command.EMPTY_INPUT',errorParams:{}});
  inherited.message='Inherited fallback';
  assert.equal(commandRejectedBody(inherited).errorKey,undefined);
  assert.equal(fromFailure(inherited).body.errorKey,undefined);
  assert.equal(translate(inherited,'en','command'),'Inherited fallback');

  // 5. Getters on errorKey or errorParams are never invoked
  let touched=false;
  const getterErr={message:'Getter fallback',get errorKey(){touched=true;return 'command.EMPTY_INPUT';}};
  assert.equal(commandRejectedBody(getterErr).errorKey,undefined);
  assert.equal(fromFailure(getterErr).body.errorKey,undefined);
  assert.equal(translate(getterErr,'en','command'),'Getter fallback');
  const getterParam={message:'Getter param fallback',status:400,errorKey:'settings.effort',errorParams:{get model(){touched=true;return 'm';},effort:'high'}};
  assert.equal(fromFailure(getterParam).body.errorKey,undefined);
  assert.equal(translate(getterParam,'en','settings'),'Getter param fallback');
  assert.equal(touched,false);

  // 6. F2 R2: failure() and isSqliteBusyError() ignore prototype-inherited status/code/message and never invoke getters
  const protoErr=Object.create({status:409,code:'STOPPED',message:'synthetic',uncertain:true,outcome:'unknown'});
  const protoReply=fromFailure(protoErr);
  assert.equal(protoReply.status,400);
  assert.equal(protoReply.body.code,undefined);
  assert.equal(protoReply.body.error,'Request failed');
  assert.equal(isSqliteBusyError(protoErr),false);

  const getterHits={status:0,code:0,message:0,notAccepted:0,uncertain:0,outcome:0,errorKey:0,errorParams:0};
  const allGetters={
    get status(){getterHits.status++;return 409;},
    get code(){getterHits.code++;return 'SQLITE_BUSY';},
    get message(){getterHits.message++;return 'SQLITE_BUSY: database is locked';},
    get notAccepted(){getterHits.notAccepted++;return true;},
    get uncertain(){getterHits.uncertain++;return true;},
    get outcome(){getterHits.outcome++;return 'unknown';},
    get errorKey(){getterHits.errorKey++;return 'command.STOPPED';},
    get errorParams(){getterHits.errorParams++;return {};},
  };
  assert.equal(isSqliteBusyError(allGetters),false);
  const getterReply=fromFailure(allGetters);
  assert.equal(getterReply.status,400);
  assert.equal(getterReply.body.code,undefined);
  assert.deepEqual(getterHits,{status:0,code:0,message:0,notAccepted:0,uncertain:0,outcome:0,errorKey:0,errorParams:0});

  // Standard Error instance with non-enumerable own message still classifies SQLITE_BUSY cleanly
  const realBusy=new Error('SQLITE_BUSY: database is locked');
  assert.equal(isSqliteBusyError(realBusy),true);
  const busyReply=fromFailure(realBusy);
  assert.equal(busyReply.status,503);
  assert.equal(busyReply.body.code,'SQLITE_BUSY');
  assert.equal(busyReply.body.retryable,true);
});

test('F3: captured UI error descriptors re-translate reactively across all 4 locales without new requests',async()=>{
  const mod=await import('../ui/i18n/server-messages.ts');
  await Promise.all(locales.map(l=>mod.loadServerCatalog(l)));
  const rawErr=Object.assign(new Error('Local model model-X does not support effort settings'),{
    status:400,errorKey:'settings.noEffort',errorParams:{model:'model-X'},secret:'never-store',
  });
  const stored=mod.captureServerError(rawErr,'settings');
  assert.ok(!JSON.stringify(stored).includes('never-store'));
  const rendered=Object.fromEntries(locales.map(l=>{
    const tr=createTranslator(l,catalogs[l]);
    return [l,mod.renderStoredUiError(stored,l,tr.t)];
  }));
  assert.equal(rendered.en,'Model model-X does not support effort settings.');
  assert.equal(rendered.ru,ruServer['settings.noEffort'].replace('{model}','model-X'));
  assert.notEqual(rendered.ar,rendered.en);assert.ok(rendered.ar.includes('model-X'));
  assert.notEqual(rendered['zh-CN'],rendered.en);assert.ok(rendered['zh-CN'].includes('model-X'));

  // Confirm-reconcile BUSY descriptor re-translates cleanly across locales
  const reconcileErr=Object.assign(new Error('Wait for completion'),{status:409,code:'BUSY',errorKey:'control.reconcileBusy',errorParams:{}});
  const storedConfirm=mod.captureServerError(reconcileErr,'confirm');
  const confirmEn=mod.renderStoredUiError(storedConfirm,'en',createTranslator('en',enCore).t);
  const confirmRu=mod.renderStoredUiError(storedConfirm,'ru',createTranslator('ru',ruCore).t);
  assert.equal(confirmEn,'Wait for the current operation to finish before confirming.');
  assert.notEqual(confirmRu,confirmEn);

  // R3 F3: Image validation errors return reactive StoredUiError (key + params + paramKeys)
  // while keeping formatted `error` text for external diagnostics.
  const tiffCheck=validateUploadImageAttachments('codex',[],[{name:'test.tiff',mime:'image/tiff',size:24}]);
  assert.equal(tiffCheck.ok,false);
  assert.equal(tiffCheck.code,'UNSUPPORTED_IMAGE_FORMAT');
  assert.ok(tiffCheck.error && tiffCheck.error.includes('test.tiff'));
  assert.ok(tiffCheck.errorDescriptor && tiffCheck.errorDescriptor.kind==='i18n');
  const tiffRendered=Object.fromEntries(locales.map(l=>[l,mod.renderStoredUiError(tiffCheck.errorDescriptor,l,createTranslator(l,catalogs[l]).t)]));
  assert.equal(new Set(Object.values(tiffRendered)).size,4,'test.tiff error must translate distinctly across all 4 locales');
  for(const l of locales){
    assert.ok(tiffRendered[l].includes('test.tiff'),`missing filename in ${l}`);
    assert.ok(tiffRendered[l].includes('image/tiff'),`missing mime in ${l}`);
    assert.ok(tiffRendered[l].includes('Codex'),`missing engine in ${l}`);
  }
  // Missing name & unknown engine fallbacks also re-translate via paramKeys
  const fallbackImg=validateUploadImageAttachments(undefined,[],[{type:'image/tiff'}]);
  assert.equal(fallbackImg.ok,false);
  assert.ok(fallbackImg.errorDescriptor?.kind==='i18n');
  const fallbackRendered=Object.fromEntries(locales.map(l=>[l,mod.renderStoredUiError(fallbackImg.errorDescriptor,l,createTranslator(l,catalogs[l]).t)]));
  assert.equal(new Set(Object.values(fallbackRendered)).size,4);
  assert.ok(!fallbackRendered.ru.includes('the engine') && !fallbackRendered.ru.includes('Image:'));
  // Gemini unsupported format & 20 MiB budget return reactive descriptors with Western digits in ar
  const gemFmt=validateGeminiImageAttachments('gemini',[],[{name:'anim.gif',mime:'image/gif',size:128}]);
  assert.equal(gemFmt.ok,false);assert.equal(gemFmt.code,'GEMINI_UNSUPPORTED_IMAGE_FORMAT');
  assert.equal(new Set(locales.map(l=>mod.renderStoredUiError(gemFmt.errorDescriptor,l,createTranslator(l,catalogs[l]).t))).size,4);
  const gemBudget=validateGeminiImageAttachments('gemini',[{name:'a.png',mime:'image/png',size:15*1024*1024}],[{name:'big.png',mime:'image/png',size:10*1024*1024}]);
  assert.equal(gemBudget.ok,false);assert.equal(gemBudget.code,'GEMINI_IMAGE_BUDGET_EXCEEDED');
  const gemBudgetAr=mod.renderStoredUiError(gemBudget.errorDescriptor,'ar',createTranslator('ar',arCore).t);
  assert.equal(new Set(locales.map(l=>mod.renderStoredUiError(gemBudget.errorDescriptor,l,createTranslator(l,catalogs[l]).t))).size,4);
  assert.ok(gemBudgetAr.includes('big.png') && !/[\u0660-\u0669]/.test(gemBudgetAr),'Arabic budget error must use Western digits');
});

test('F4: real trusted producer recordNativeWriterHold emits structured RUN_CONFLICT, preserves Stop, and SQLite/JS reject tab/CRLF/oversized conflictKey identically',async t=>{
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT||os.tmpdir(),'stage3-f4-'));
  let store:Store|undefined;
  t.after(()=>{store?.close();fs.rmSync(root,{recursive:true,force:true});});
  const cfg:any={runtime:root,databasePath:path.join(root,'workspace.sqlite'),userRoot:path.join(root,'users')};
  store=new Store(cfg.databasePath);
  const c=store.create({engine:'codex',profile:'.fixture',cwd:root,createdAt:stamp} as any);
  const patch=(cid:string,val:any)=>store!.update(cid,val);
  const emit=(cid:string,type:string,title:string,body?:unknown)=>store!.event(cid,type,title,body);

  // Real producer fires twice on runBusy contention -> waiting_owner + 2 structured RUN_CONFLICT events -> 1 collapsed episode with i18n
  assert.equal(recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c.id,{message:'Private writer lock is held',locks:['private.lock']}),true);
  assert.equal(store.get(c.id).status,'waiting_owner');
  assert.equal(recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c.id,{message:'Private writer lock is held',locks:['private.lock']}),true);
  const rows=progressEvents(store.db,c.id);
  assert.equal(rows.length,1);
  assert.equal(Boolean(rows[0].runConflict),true);
  assert.equal(rows[0].repeats,2);
  assert.deepEqual(progressEventEntry(rows[0]).i18n,runMessage);
  const page=await chatProgress(cfg,c.id,'',store.db);
  const entry:any=page.entries.find((e:any)=>e.id==='event:'+rows[0].seq);
  assert.deepEqual(entry?.i18n,runMessage);
  assert.equal(entry?.repeats,2);

  // Stop preservation: paused_by_owner must not change status or write any event
  store.update(c.id,{status:'paused_by_owner'});
  const countBefore=store.events(c.id).length;
  assert.equal(recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c.id,{message:'still busy',locks:['private.lock']}),false);
  assert.equal(store.get(c.id).status,'paused_by_owner');
  assert.equal(store.events(c.id).length,countBefore);

  // SQLite/JS parity on invalid whitespace/control-char/NUL/oversized conflictKey
  const c2=store.create({engine:'codex',profile:'.fixture',cwd:root,createdAt:stamp} as any);
  const insert=store.db.prepare('INSERT INTO events(conversation_id,type,title,body,created_at) VALUES(?,?,?,?,?)');
  let seq=0;
  for(const badKey of ['','   ','\t\t','\r\n','lane\n1','lane with space','lane\u0000!','k'.repeat(161)]){
    const body=JSON.stringify({...run(badKey,1),conflictKey:badKey});
    insert.run(c2.id,'error','RUN',body,new Date(Date.parse(stamp)+1000*(++seq)).toISOString());
    insert.run(c2.id,'error','RUN',body,new Date(Date.parse(stamp)+1000*(++seq)).toISOString());
  }
  // F4 R2/R3: Distinct valid/non-valid/long/lock identities AND mixed explicit vs runId provenance
  const c3=store.create({engine:'codex',profile:'.fixture',cwd:root,createdAt:stamp} as any);
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{conflictKey:'_A',message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{conflictKey:'A',message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{locks:['C:\\secret\\a b.lock'],message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{locks:['C:\\secret\\a_b.lock'],message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{conflictKey:'x'.repeat(160)+'A',message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{conflictKey:'x'.repeat(160)+'B',message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{conflictKey:'A-3',message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c3.id,{conflictKey:'A-3',message:'m'});

  // R3 F4: explicit `{conflictKey:'run:A', runId:'B'}` vs derived `{runId:'A'}` stay separate,
  // literal `'run:A'` is preserved, two identical `{runId:'A'}` collapse, old v2 rows without
  // conflictKeySource stay readable, and malformed conflictKeySource rows never collapse.
  const c4=store.create({engine:'codex',profile:'.fixture',cwd:root,createdAt:stamp} as any);
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c4.id,{conflictKey:'run:A',runId:'B',message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c4.id,{runId:'A',message:'m'});
  recordNativeWriterHold({get:cid=>store!.get(cid),patch,event:emit},c4.id,{runId:'A',message:'m'});
  // Old v2 rows stored before conflictKeySource existed
  const oldV2Body=JSON.stringify({source:'manager',code:'RUN_CONFLICT',conflictKey:'run:legacy-v2',i18n:runMessage,message:'m'});
  insert.run(c4.id,'error','RUN',oldV2Body,new Date(Date.parse(stamp)+20000).toISOString());
  insert.run(c4.id,'error','RUN',oldV2Body,new Date(Date.parse(stamp)+21000).toISOString());
  // Malformed conflictKeySource values must be rejected identically by SQLite and JS
  const bogusSrc=JSON.stringify({source:'manager',code:'RUN_CONFLICT',conflictKey:'run:bogus',conflictKeySource:'bogus',i18n:runMessage,message:'m'});
  const nullSrc=JSON.stringify({source:'manager',code:'RUN_CONFLICT',conflictKey:'run:null',conflictKeySource:null,i18n:runMessage,message:'m'});
  insert.run(c4.id,'error','RUN',bogusSrc,new Date(Date.parse(stamp)+22000).toISOString());
  insert.run(c4.id,'error','RUN',bogusSrc,new Date(Date.parse(stamp)+23000).toISOString());
  insert.run(c4.id,'error','RUN',nullSrc,new Date(Date.parse(stamp)+24000).toISOString());
  insert.run(c4.id,'error','RUN',nullSrc,new Date(Date.parse(stamp)+25000).toISOString());

  store.db.exec('PRAGMA query_only=ON');
  const badRows=progressEvents(store.db,c2.id);
  assert.equal(badRows.length,16,'no invalid conflictKey (including embedded NUL) may collapse into a RUN_CONFLICT episode');
  for(const r of badRows){
    assert.equal(Boolean(r.runConflict),false);
    assert.equal(r.repeats,1);
    assert.equal((progressEventEntry(r) as any).i18n,undefined);
  }
  const distinctRows=progressEvents(store.db,c3.id);
  assert.equal(distinctRows.length,7,'6 distinct conflicts + 1 collapsed A-3 pair = 7 episodes');
  const a3=distinctRows[0];
  assert.equal(a3.repeats,2);
  assert.equal(JSON.parse(a3.body).conflictKey,'A-3');
  assert.deepEqual(progressEventEntry(a3).i18n,runMessage);
  for(const r of distinctRows.slice(1)){
    assert.equal(r.repeats,1);
    assert.equal(Boolean(r.runConflict),true);
    assert.deepEqual(progressEventEntry(r).i18n,runMessage);
    assert.ok(!r.body.includes('C:\\\\secret'), 'private lock path must not leak into conflictKey');
  }
  const keys3=distinctRows.map(r=>JSON.parse(r.body).conflictKey);
  assert.ok(keys3.includes('_A') && keys3.includes('A'), '_A and A must stay distinct verbatim keys');

  const mixedRows=progressEvents(store.db,c4.id);
  // Ordered DESC by seq: 4 malformed (null x2, bogus x2), 1 old v2 pair (repeats=2), 1 derived runId:'A' pair (repeats=2), 1 explicit conflictKey:'run:A' (repeats=1)
  assert.equal(mixedRows.length,7,'explicit run:A, derived runId:A x2, legacy v2 x2, plus 4 malformed ungrouped rows = 7');
  for(const bad of mixedRows.slice(0,4)){
    assert.equal(Boolean(bad.runConflict),false);
    assert.equal(bad.repeats,1);
    assert.equal((progressEventEntry(bad) as any).i18n,undefined);
  }
  const legacyV2Row=mixedRows[4];
  assert.equal(Boolean(legacyV2Row.runConflict),true);
  assert.equal(legacyV2Row.repeats,2);
  assert.equal(JSON.parse(legacyV2Row.body).conflictKey,'run:legacy-v2');
  assert.deepEqual(progressEventEntry(legacyV2Row).i18n,runMessage);
  const derivedRunRow=mixedRows[5];
  assert.equal(Boolean(derivedRunRow.runConflict),true);
  assert.equal(derivedRunRow.repeats,2);
  assert.equal(JSON.parse(derivedRunRow.body).conflictKey,'run:A');
  assert.equal(JSON.parse(derivedRunRow.body).conflictKeySource,'run');
  assert.deepEqual(progressEventEntry(derivedRunRow).i18n,runMessage);
  const explicitRunRow=mixedRows[6];
  assert.equal(Boolean(explicitRunRow.runConflict),true);
  assert.equal(explicitRunRow.repeats,1);
  assert.equal(JSON.parse(explicitRunRow.body).conflictKey,'run:A');
  assert.equal(JSON.parse(explicitRunRow.body).conflictKeySource,'explicit');
  assert.deepEqual(progressEventEntry(explicitRunRow).i18n,runMessage);
});

test('F5: aggregated free-form author reason never duplicates step progress and deferred code-name text stays literal',async()=>{
  const mod=await import('../ui/i18n/server-messages.ts');
  await Promise.all(locales.map(l=>mod.loadServerCatalog(l)));
  for(const freeText of ['Review','原文','كتابة','Résumé']){
    const work={id:'w',title:'T',status:'running',createdAt:1,updatedAt:2,
      ownerScope:{obligations:[
        {kind:'task',id:'g',title:'Goal',priority:0},
        {kind:'step',parentTaskId:'g',title:'s1',id:'s1'},
      ]}};
    const list=projectOwnerTaskList([work as any],(_w,id)=>id==='s1'
      ?{status:'completed',reason:'owner_task_completed'}
      :{status:'waiting_owner',reason:freeText});
    const row:any=list.items[0];
    assert.equal(row.reason,'Steps: 1 of 1 completed. '+freeText);
    assert.equal(row.authoredReason,freeText);
    assert.equal(row.reasonCode,undefined);
    assert.deepEqual(row.stepProgress,{completed:1,total:1});
    const renderedEn=mod.translateTaskReason(row,'en');
    assert.equal(renderedEn,'Completed 1 of 1 step. '+freeText);
    assert.ok(!renderedEn.includes('Steps:'));
  }
  // Deferred author reason literally equal to a known machine code name must NOT be classified as reasonCode
  const deferredWork={id:'w2',title:'T2',status:'waiting_owner',createdAt:1,updatedAt:2,
    ownerScope:{obligations:[],deferredTasks:[{id:'d1',title:'Later',reason:'exact_native_execution'}]}};
  const list2=projectOwnerTaskList([deferredWork as any],()=>({status:'waiting_owner',reason:'author note'}));
  const defItem:any=list2.items.find(i=>i.id==='w2:d1');
  assert.equal(defItem.reasonCode,undefined);
  assert.equal(defItem.authoredReason,'exact_native_execution');
  assert.equal(mod.translateTaskReason(defItem,'en'),'exact_native_execution');
});
