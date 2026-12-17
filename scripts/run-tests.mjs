// A normal `npm test` must not depend on an undocumented machine environment,
// or inherit the production runtime/profile roots from the developer's shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const repo=fileURLToPath(new URL('..',import.meta.url));
const parent=path.resolve(process.env.AW_TEST_ROOT || os.tmpdir());
fs.mkdirSync(parent,{recursive:true});
const canonicalParent = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(parent) : fs.realpathSync(parent);
const root=fs.mkdtempSync(path.join(canonicalParent,'agent-workspace-tests-'));
const config={testMode:true,engineUpdatesEnabled:false,backupScheduleEnabled:false,
  runtime:path.join(root,'runtime'),work:path.join(root,'work'),cache:path.join(root,'cache'),
  projects:path.join(root,'projects'),userRoot:path.join(root,'profiles'),kit:path.join(root,'kit')};
for(const field of ['runtime','work','cache','projects','userRoot','kit'])fs.mkdirSync(config[field],{recursive:true});
const configFile=path.join(root,'config.json');fs.writeFileSync(configFile,JSON.stringify(config));
function findNestedTests(dir, relPrefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const rel = relPrefix ? path.join(relPrefix, entry.name) : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...findNestedTests(full, rel));
    else if (entry.isFile() && entry.name.endsWith('.test.ts')) out.push(rel);
  }
  return out.sort();
}
const files=[
  ...fs.readdirSync(path.join(repo,'tests')).filter(f=>f.endsWith('.test.ts')).sort().map(f=>path.join('tests',f)),
  ...fs.readdirSync(path.join(repo,'ui')).filter(f=>f.endsWith('.test.ts')).sort().map(f=>path.join('ui',f)),
  ...findNestedTests(path.join(repo,'src'), 'src'),
];
console.log('Isolated unit tests: '+root);
function detectTestPython() {
  if (process.env.AW_TEST_PYTHON) return process.env.AW_TEST_PYTHON;
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['-c', 'import sys; print(sys.executable)'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  return '';
}
const detectedPython = detectTestPython();
const env={...process.env,AW_TEST_ROOT:root,AW_ROOT:root,AW_CONFIG:configFile,
  ...(detectedPython ? {AW_TEST_PYTHON: detectedPython} : {}),
  TSX_DISABLE_CACHE:'1',TEMP:config.cache,TMP:config.cache};
delete env.COHAVERO_SQLITE_STORAGE_WRITE;
function run(args){
  const result=spawnSync(process.execPath,args,{cwd:repo,windowsHide:true,stdio:'inherit',env});
  if(result.error)console.error(result.error.message);
  return result.status ?? 1;
}
let code=0;
if(!env.AW_UI_CANDIDATE){
  env.AW_UI_CANDIDATE=path.join(root,'ui');
  code=run(['node_modules/vite/bin/vite.js','build','--configLoader','native','--outDir',env.AW_UI_CANDIDATE]);
}
const extraArgs=process.argv.slice(2);
const hasConcurrency=extraArgs.some(a=>a==='--test-concurrency'||a.startsWith('--test-concurrency='));
if(code===0)code=run(['--import','tsx','--import','./scripts/test-loader.mjs','--test',...(hasConcurrency?[]:['--test-concurrency=4']),...extraArgs,...files]);
if(code===0 && process.env.AW_KEEP_TEST_ARTIFACTS!=='1'){
  // Delete only the directory exclusively created above, never a supplied root.
  const resolved = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(root) : fs.realpathSync(root);
  if(resolved!==root || path.dirname(resolved)!==canonicalParent || fs.lstatSync(root).isSymbolicLink())
    throw Error('Test cleanup target changed; artifacts preserved: '+root);
  fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}else console.log('Test artifacts preserved: '+root);
process.exitCode=code;
