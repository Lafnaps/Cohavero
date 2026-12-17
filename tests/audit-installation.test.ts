import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
const pwsh=process.env.AW_TEST_PWSH||(fs.existsSync('C:/Program Files/PowerShell/7/pwsh.exe')?'C:/Program Files/PowerShell/7/pwsh.exe':'pwsh'),python=process.env.AW_TEST_PYTHON||(process.platform==='win32'?'C:/Program Files/Python314/python.exe':'python3');
const root=process.env.AW_TEST_ROOT!;assert(root);fs.mkdirSync(root,{recursive:true});
const scripts=path.resolve(process.env.AW_INSTALLER_SCRIPTS || 'scripts');
async function run(args:string[],env:NodeJS.ProcessEnv={}){
  return new Promise<{code:number|null,out:string}>((resolve,reject)=>{
    const ch=spawn(pwsh,['-NoProfile','-NonInteractive','-File',...args],{windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,...env}});let out='';ch.stdout.on('data',b=>out+=b);ch.stderr.on('data',b=>out+=b);ch.on('error',reject);ch.on('exit',code=>resolve({code,out}));
  });
}
function dir(name:string){return fs.mkdtempSync(path.join(root,'install-'+name+'-'));}
function evidence(name:string,data:unknown){if(process.env.AW_EVIDENCE){fs.mkdirSync(process.env.AW_EVIDENCE,{recursive:true});fs.writeFileSync(path.join(process.env.AW_EVIDENCE,'install-'+name+'.json'),JSON.stringify(data,null,2));}}
for(const mode of ['launch-ack-error','duplicate-launch'])test('maintenance launch: '+mode,async()=>{
  const r=await run(['tests/audit-installation-fixture.ps1','-Root',dir(mode),'-Case',mode,'-Scripts',scripts,'-Node',process.execPath,'-Python',python]);evidence(mode,r);assert.equal(r.code,0,r.out);const proof=JSON.parse(r.out.trim().split(/\r?\n/).at(-1)!);assert.equal(proof.Accepted,true);assert.equal(proof.RealTaskChanges,0);assert.equal(proof.ConfigUnchanged,true);
});

test('maintenance: simultaneous workers execute a single durable intent once',async()=>{
  const d=dir('workers'),script=path.join(d,'fixture.py'),launch=path.join(d,'maintenance-launch.json');
  fs.writeFileSync(script,"from pathlib import Path\nimport os, time\np=Path(__file__).with_name('executions.log')\nf=os.open(p,os.O_CREAT|os.O_APPEND|os.O_WRONLY)\nos.write(f,b'once\\n');os.close(f)\ntime.sleep(.2)\n");
  fs.writeFileSync(launch,JSON.stringify({work:d,python,script,scriptSha256:createHash('sha256').update(fs.readFileSync(script)).digest('hex'),taskName:'fixture-only',key:'single-intent'}));
  const wrapper=path.join(d,'race.ps1');
  fs.writeFileSync(wrapper,`param($Source,$Launch,$Token)\n$ErrorActionPreference='Stop'\nfunction Test-Path { param($LiteralPath,$Path)\n$target=if($LiteralPath){$LiteralPath}else{$Path}\nif($target -eq (Join-Path $PSScriptRoot 'maintenance-result.json')) {\n[IO.File]::WriteAllText((Join-Path $PSScriptRoot ('ready-'+$Token)), 'ready')\n$end=[DateTime]::UtcNow.AddSeconds(5)\nwhile(@(Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'ready-*').Count -lt 2 -and [DateTime]::UtcNow -lt $end){Start-Sleep -Milliseconds 20}\nreturn $false\n}\nMicrosoft.PowerShell.Management\\Test-Path -LiteralPath $target\n}\n& $Source -LaunchFile $Launch\n`);
  const rs=await Promise.all(['a','b'].map(token=>run([wrapper,'-Source',path.join(scripts,'Invoke-WorkspaceMaintenance.ps1'),'-Launch',launch,'-Token',token])));
  const executions=fs.existsSync(path.join(d,'executions.log'))?fs.readFileSync(path.join(d,'executions.log'),'utf8').trim().split(/\r?\n/):[];
  const receipt=JSON.parse(fs.readFileSync(path.join(d,'maintenance-result.json'),'utf8').replace(/^\uFEFF/,''));evidence('workers',{rs,executions,receipt,root:d});
  assert.equal(executions.length,1,JSON.stringify({rs,executions}));assert.equal(receipt.state,'completed');assert.equal(receipt.exitCode,0);assert.equal(rs.filter(r=>r.code===0).length,1);
});
for(const mode of ['changed-script','failed-child','removed-receipt'])test('maintenance: '+mode,async()=>{
  const d=dir(mode),script=path.join(d,'fixture.py'),launch=path.join(d,'maintenance-launch.json');
  fs.writeFileSync(script,"from pathlib import Path\np=Path(__file__).with_name('ran.txt')\np.write_text('executed')\n"+(mode==='failed-child'?'raise SystemExit(7)\n':''));
  fs.writeFileSync(launch,JSON.stringify({work:d,python,script,scriptSha256:createHash('sha256').update(fs.readFileSync(script)).digest('hex'),taskName:'fixture-only',key:mode}));
  if(mode==='changed-script')fs.appendFileSync(script,'# changed after review\n');
  const first=await run([path.join(scripts,'Invoke-WorkspaceMaintenance.ps1'),'-LaunchFile',launch]);
  const receipt=JSON.parse(fs.readFileSync(path.join(d,'maintenance-result.json'),'utf8').replace(/^\uFEFF/,''));
  if(mode==='changed-script'){assert.equal(fs.existsSync(path.join(d,'ran.txt')),false);assert.equal(receipt.state,'failed');assert.match(receipt.error,/changed/);}
  if(mode==='failed-child'){assert.equal(first.code,7);assert.equal(receipt.state,'failed');assert.equal(receipt.exitCode,7);}
  if(mode==='removed-receipt'){
    assert.equal(receipt.state,'completed');const ran=fs.statSync(path.join(d,'ran.txt')).mtimeMs;fs.unlinkSync(path.join(d,'maintenance-result.json'));
    const repeated=await run([path.join(scripts,'Invoke-WorkspaceMaintenance.ps1'),'-LaunchFile',launch]);assert.notEqual(repeated.code,0);assert.equal(fs.statSync(path.join(d,'ran.txt')).mtimeMs,ran);assert.equal(fs.existsSync(path.join(d,'maintenance-result.json')),false);
  }
  evidence(mode,{first,receipt,root:d,realTasks:0});
});
