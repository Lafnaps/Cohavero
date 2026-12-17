import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';

async function run(parts:string[],end:boolean,delay=0) {
  assert(process.env.AW_TEST_ROOT);
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'bootstrap-'));
  fs.mkdirSync(path.join(root,'scripts'));fs.mkdirSync(path.join(root,'src'));
  const source=process.env.AW_BOOTSTRAP_SOURCE||'scripts/bootstrap.mjs';
  fs.copyFileSync(source,path.join(root,'scripts/bootstrap.mjs'));
  fs.writeFileSync(path.join(root,'package.json'),'{"type":"module"}');
  fs.writeFileSync(path.join(root,'src/manager.ts'),'import fs from "node:fs";fs.writeFileSync(process.env.AW_OWNERSHIP_PROBE,"started");');
  const marker=path.join(root,'started');
  const child=spawn(process.execPath,[path.join(root,'scripts/bootstrap.mjs'),'manager'],{cwd:root,windowsHide:true,stdio:'pipe',env:{...process.env,AW_OWNERSHIP_PROBE:marker}});
  child.stdin.on('error',()=>{});
  const exit=new Promise<number|null>(resolve=>child.once('exit',resolve));
  try{
    for(const part of parts){child.stdin.write(part);if(delay)await new Promise(r=>setTimeout(r,delay));}
    if(end)child.stdin.end();
    const code=await Promise.race([exit,new Promise<null>(r=>setTimeout(()=>r(null),11500).unref())]);
    return {code,started:fs.existsSync(marker)};
  } finally {if(child.exitCode===null&&child.signalCode===null){child.kill();await exit;}}
}
test('guardian ownership record may arrive in multiple pipe chunks',async()=>{
  assert.deepEqual(await run(['OW','NED\n'],true,100),{code:0,started:true});
});
test('EOF without ownership and malformed ownership never run application',async()=>{
  assert.deepEqual(await run(['OW'],true),{code:2,started:false});
  assert.deepEqual(await run(['OWNED\nextra'],true),{code:2,started:false});
});
test('silent open guardian pipe has a finite ownership deadline',async()=>{
  assert.deepEqual(await run([],false),{code:2,started:false});
});
