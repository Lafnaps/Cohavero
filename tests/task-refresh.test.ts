import test from 'node:test';
import assert from 'node:assert/strict';
import {TaskRefresh, taskRefreshKey} from '../ui/task-refresh.ts';
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('large snapshots do not poll every five seconds, and panel uses a bounded safety interval', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:0});
  let reads=0, panel=false;
  const q=new TaskRefresh(async()=>{reads++;},()=>true,()=>panel?30000:60000);
  q.request();t.mock.timers.tick(0);await tick();assert.equal(reads,1);
  t.mock.timers.tick(15000);await tick();assert.equal(reads,1);
  panel=true;q.request();t.mock.timers.tick(0);await tick();assert.equal(reads,2);
  t.mock.timers.tick(29999);await tick();assert.equal(reads,2);
  t.mock.timers.tick(1);await tick();assert.equal(reads,3);q.dispose();
});

test('changes during a read coalesce into one follow-up without overlap', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:0});
  let reads=0, release!:()=>void;
  const q=new TaskRefresh(async()=>{reads++;if(reads===1)await new Promise<void>(r=>release=r);},()=>true,()=>60000);
  q.request();t.mock.timers.tick(0);await tick();
  for(let n=0;n<20;n++)q.request();
  t.mock.timers.tick(2000);assert.equal(reads,1);
  release();await tick();t.mock.timers.tick(0);await tick();assert.equal(reads,2);
  t.mock.timers.tick(5000);await tick();assert.equal(reads,2);q.dispose();
});

test('hidden tab does not read; catch-up resumes, disposal prevents late refresh', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:0});
  let reads=0, visible=false;
  const q=new TaskRefresh(async()=>{reads++;},()=>visible,()=>60000);
  q.request();t.mock.timers.tick(120000);await tick();assert.equal(reads,0);
  visible=true;q.request();t.mock.timers.tick(0);await tick();assert.equal(reads,1);
  visible=false;t.mock.timers.tick(60000);await tick();assert.equal(reads,1);
  visible=true;q.request();q.dispose();t.mock.timers.tick(120000);await tick();assert.equal(reads,1);
});

test('late old-chat completion cannot schedule more reads', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:0});
  let reads=0, release!:()=>void;
  const q=new TaskRefresh(async()=>{reads++;await new Promise<void>(r=>release=r);},()=>true,()=>60000);
  q.request();t.mock.timers.tick(0);await tick();q.request();q.dispose();release();await tick();
  t.mock.timers.tick(120000);await tick();assert.equal(reads,1);
});

test('task completion and pause invalidate snapshots, streaming text does not', () => {
  const c={id:'chat',activeTaskId:'task',taskState:'report-1',status:'running',autoContinue:false,task:'goal'};
  assert.equal(taskRefreshKey(c),taskRefreshKey({...c,updatedAt:'now',text:'new token',elapsed:12}));
  for(const change of [{taskState:'report-2'},{status:'completed'},{activeTaskId:'next'},{autoContinue:true},{task:'new goal'}])
    assert.notEqual(taskRefreshKey(c),taskRefreshKey({...c,...change}));
});
