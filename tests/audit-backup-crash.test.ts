import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';

test('a killed publisher leaves scratch; the next leased attempt recovers only its tracked files',async t=>{
  assert(process.env.AW_TEST_ROOT);
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'backup-kill-'));
  const cfg:any={testMode:true,work:path.join(root,'work'),cache:path.join(root,'cache'),runtime:path.join(root,'runtime'),
    assets:path.join(root,'assets'),projects:path.join(root,'projects'),userRoot:path.join(root,'profiles'),backupRoot:path.join(root,'backups')};
  for(const value of Object.values(cfg))if(typeof value==='string')fs.mkdirSync(value,{recursive:true});
  fs.writeFileSync(path.join(cfg.assets,'index.html'),'fixture');
  const store=new Store(path.join(cfg.runtime,'workspace.sqlite'));t.after(()=>store.close());
  store.create({engine:'codex',profile:'mock',cwd:root});
  const legacy=path.join(cfg.work,'backup-exports','legacy');fs.mkdirSync(legacy,{recursive:true});fs.writeFileSync(path.join(legacy,'keep'),'legacy');
  const prior=path.join(cfg.backupRoot,'accepted.zip');fs.writeFileSync(prior,'accepted sentinel');
  const server=http.createServer(async(req,res)=>{
    try{let body='';for await(const chunk of req)body+=chunk;const data=JSON.parse(body);
      const result=await (exportBackup as any)(cfg,store,data.recoveryOwner);
      res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(result));
    }catch(e){res.writeHead(500);res.end(JSON.stringify({error:String(e)}));}
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise<void>(r=>server.close(()=>r())));
  cfg.managerPort=(server.address() as any).port;
  const config=path.join(cfg.runtime,'config.json');fs.writeFileSync(config,JSON.stringify(cfg));
  const python=process.env.AW_TEST_PYTHON||(process.platform==='win32'?'C:/Program Files/Python314/python.exe':'python3');
  const child=spawn(python,['-B','-X','utf8','tests/backup-crash-fixture.py','--config',config],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let output='',error='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>error+=b);
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();});
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Crash fixture not ready: '+error)),30000);
    child.stdout.on('data',()=>{if(output.includes('AUDIT_ZIP_READY')){clearTimeout(timer);resolve();}});
    child.once('exit',()=>{clearTimeout(timer);reject(Error('Crash fixture exited before checkpoint: '+error));});
  });
  await new Promise<void>(r=>{child.once('exit',()=>r());child.kill('SIGKILL');});
  assert.equal(fs.readdirSync(cfg.backupRoot).filter(f=>f.endsWith('.upload')).length,1,'fixture must leave a partial ZIP');
  assert.equal(fs.readdirSync(path.join(cfg.work,'backup-exports')).filter(f=>f!=='legacy').length,1,'fixture must leave an export');
  const result=await promisify(execFile)(python,['-B','-X','utf8','scripts/backup.py','--config',config],{windowsHide:true,timeout:30000});
  const receipt=JSON.parse(result.stdout);assert(receipt.accepted);
  assert.deepEqual(fs.readdirSync(path.join(cfg.work,'backup-exports')),['legacy']);
  assert.equal(fs.readdirSync(cfg.backupRoot).filter(f=>f.endsWith('.upload')).length,0);
  assert.equal(fs.readFileSync(path.join(legacy,'keep'),'utf8'),'legacy');assert.equal(fs.readFileSync(prior,'utf8'),'accepted sentinel');
});

test('killing an exporter mid-snapshot is recoverable without touching untracked exports',async t=>{
  assert(process.env.AW_TEST_ROOT);const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,'export-kill-'));
  const cfg:any={testMode:true};for(const key of ['work','runtime','cache','backupRoot']){cfg[key]=path.join(root,key);fs.mkdirSync(cfg[key]);}
  const legacy=path.join(cfg.work,'backup-exports','legacy');fs.mkdirSync(legacy,{recursive:true});fs.writeFileSync(path.join(legacy,'keep'),'legacy');
  const config=path.join(cfg.runtime,'config.json');fs.writeFileSync(config,JSON.stringify(cfg));
  const child=spawn(process.execPath,['--import','tsx','tests/backup-export-crash-fixture.ts',config],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let error='';child.stderr.on('data',b=>error+=b);
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();});
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Exporter did not reach snapshot: '+error)),30000);
    child.stdout.on('data',b=>{if(b.toString().includes('AUDIT_EXPORT_READY')){clearTimeout(timer);resolve();}});
    child.once('exit',()=>{clearTimeout(timer);reject(Error('Exporter exited: '+error));});
  });
  await new Promise<void>(r=>{child.once('exit',()=>r());child.kill('SIGKILL');});
  assert.equal(fs.readdirSync(path.join(cfg.work,'backup-exports')).length,2);
  const python=process.env.AW_TEST_PYTHON||(process.platform==='win32'?'C:/Program Files/Python314/python.exe':'python3');
  const code="import sys,json;from pathlib import Path;sys.path.insert(0,str(Path('scripts').resolve()));from backup_recovery import recover;from guardian import Lease;cfg=json.loads(Path(sys.argv[1]).read_text());lease=Lease(str(Path(cfg['runtime'])/'backup-process.lock'));print(json.dumps(recover(cfg)));lease.close()";
  const result=await promisify(execFile)(python,['-B','-X','utf8','-c',code,config],{windowsHide:true});
  const receipt=JSON.parse(result.stdout);assert.equal(receipt.recovered.length,1);assert.deepEqual(receipt.retained,[]);
  assert.deepEqual(fs.readdirSync(path.join(cfg.work,'backup-exports')),['legacy']);assert.equal(fs.readFileSync(path.join(legacy,'keep'),'utf8'),'legacy');
});

test('Python recovery refuses live, replaced, unknown and final-archive targets',async()=>{
  const python=process.env.AW_TEST_PYTHON||(process.platform==='win32'?'C:/Program Files/Python314/python.exe':'python3');
  const result=await promisify(execFile)(python,['-B','-X','utf8','tests/audit_backup_recovery.py'],{windowsHide:true});
  assert.match(result.stderr,/Ran 7 tests/);assert.match(result.stderr,/OK/);
});
