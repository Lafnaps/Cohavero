/** Explicit categorized release registry, compiled entrypoints, optional versioned ops bundle, and real tsx loader closure; no unpack-on-start cache. */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRequire,builtinModules} from 'node:module';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const hash=b=>createHash('sha256').update(b).digest('hex');
const slash=v=>v.replaceAll('\\','/');
const entries=['src/manager.ts','src/web.ts','src/storage-backup.ts',
  'src/codex-native-write.ts'];

/** Explicit categorized release registry (service / ops / dev) replacing wildcard script discovery. */
export const RELEASE_REGISTRY=Object.freeze({
  version:1,
  serviceCoreEntrypoints:Object.freeze([...entries]),
  // New backup adapters may need to be imported by the existing owned worker.
  serviceOptionalEntrypoints:Object.freeze(['src/sqlite-storage-backup.ts']),
  serviceScriptEntrypoints:Object.freeze([
    'scripts/engine-smoke.ts',
    'scripts/initialize-starter-database.ts',
    'scripts/managed-cache-quarantine.ts',
  ]),
  // Standalone operator migration CLIs: one-off historical migrations retired in S1.
  opsCliEntrypoints:Object.freeze([]),
  serviceRuntimeSources:Object.freeze([
    'examples/starter-vault/.cohavero/project.json',
    'examples/starter-vault/AGENTS.md',
    'examples/starter-vault/Docs/product-state.md',
    'examples/starter-vault/Docs/task-board.md',
    'examples/starter-vault/Entities/Backend.md',
    'examples/starter-vault/Entities/Backend/Handoff.md',
    'examples/starter-vault/Entities/Frontend.md',
    'examples/starter-vault/Entities/Frontend/Handoff.md',
    'examples/starter-vault/Entities/Orchestration.md',
    'examples/starter-vault/Entities/Release.md',
    'examples/starter-vault/Entities/Release/Handoff.md',
    'examples/starter-vault/Entities/Storage.md',
    'examples/starter-vault/Entities/Storage/Handoff.md',
    'examples/starter-vault/Handoff.md',
    'examples/starter-vault/Inbox.md',
    'examples/starter-vault/Memory/Backend/MEMORY.md',
    'examples/starter-vault/Memory/Frontend/MEMORY.md',
    'examples/starter-vault/Memory/MEMORY.md',
    'examples/starter-vault/Memory/Orchestration/MEMORY.md',
    'examples/starter-vault/Memory/Release/MEMORY.md',
    'examples/starter-vault/Memory/Storage/MEMORY.md',
    'package-lock.json',
    'package.json',
    'scripts/Bootstrap-WorkspaceManager.ps1',
    'scripts/Emergency-Run.ps1',
    'scripts/Entity.Common.ps1',
    'scripts/Init-CohaveroInstance.ps1',
    'scripts/Install-Workspace.ps1',
    'scripts/Invoke-ManagerHandover.ps1',
    'scripts/Invoke-WorkspaceMaintenance.ps1',
    'scripts/Prune-WorkspaceArtifacts.ps1',
    'scripts/Publish-WebOnly.ps1',
    'scripts/Recover-WorkspaceServices.ps1',
    'scripts/Save-WorkspaceEntity.ps1',
    'scripts/Start-WorkspaceMaintenance.ps1',
    'scripts/Test-WorkspaceGeneration.ps1',
    'scripts/Workspace.Binding.ps1',
    'scripts/Workspace.Files.ps1',
    'scripts/Workspace.Gemini.ps1',
    'scripts/Workspace.Generations.ps1',
    'scripts/Workspace.NativeTranscript.ps1',
    'scripts/Workspace.Processes.ps1',
    'scripts/Workspace.Recovery.ps1',
    'scripts/Workspace.WebSave.ps1',
    'scripts/backup.py',
    'scripts/backup_recovery.py',
    'scripts/backup_storage.py',
    'scripts/bootstrap.mjs',
    'scripts/codex-native-file.mjs',
    'scripts/codex-session-hygiene.py',
    'scripts/engine-archive.py',
    'scripts/gemini_sqlite_snapshot.py',
    'scripts/guarded_publication.py',
    'scripts/guardian.py',
    'scripts/init-instance.mjs',
    'scripts/maintenance_child.py',
    'scripts/maintenance_recovery.py',
    'scripts/maintenance_recovery_validation.py',
    'scripts/recovery_process.py',
    'scripts/restore.py',
    'scripts/run-cohavero.mjs',
    'scripts/scheduled_entry.py',
    'scripts/sqlite_storage_backup.py',
    'scripts/storage_backup.py',
    'scripts/supervision.py',
    'scripts/task-mcp.mjs',
    'src/backup-export-worker.mjs',
    'src/harness-history/delta-schema.sql',
    'src/harness-history/read-indexes.sql',
    'src/harness-history/schema.sql',
    'src/stall-diagnostics-worker.mjs',
    'tsconfig.json',
  ]),
  opsRuntimeResources:Object.freeze([
    'package.json',
    'src/harness-history/delta-schema.sql',
    'src/harness-history/read-indexes.sql',
    'src/harness-history/schema.sql',
  ]),
  devExcludedScripts:Object.freeze([
    'scripts/check-public-hygiene.mjs',
    'scripts/code-health.mjs',
    'scripts/coverage-diff.mjs',
    'scripts/gen-helpers-index.mjs',
    'scripts/package_compact_release.mjs',
    'scripts/playwright-i18n-matrix.mjs',
    'scripts/run-tests.mjs',
    'scripts/task-context.mjs',
    'scripts/test-loader.mjs',
    'scripts/verify-worker.mjs',
  ]),
});

function plain(file){for(let p=path.resolve(file);;p=path.dirname(p)){if(fs.existsSync(p)&&fs.lstatSync(p).isSymbolicLink())throw Error('Linked package path: '+p);if(path.dirname(p)===p)break;}}
function safe(relative){if(!relative||path.isAbsolute(relative)||relative.includes('\\')||relative.includes(':')||relative.split('/').some(p=>!p||p==='.'||p==='..'))throw Error('Unsafe package member');return relative;}
function canonicalPathForContainment(target){
  let current=path.resolve(target);const tail=[];
  while(!fs.existsSync(current)){const parent=path.dirname(current);if(parent===current)break;tail.unshift(path.basename(current));current=parent;}
  if(fs.existsSync(current))current=fs.realpathSync.native(current);
  let resolved=tail.length?path.join(current,...tail):current;
  if(process.platform==='win32'){
    if(/^\\\\\?\\[a-zA-Z]:\\/.test(resolved))resolved=resolved.slice(4);
    const {root}=path.parse(resolved);
    const segments=resolved.slice(root.length).split(/[\\/]+/).filter(Boolean).map(s=>s.replace(/[. ]+$/,''));
    resolved=(root+segments.join(path.sep)).toLowerCase();
  }else{
    const {root}=path.parse(resolved);
    if(resolved.length>root.length)resolved=resolved.replace(/\/+$/,'');
  }
  return resolved;
}
function pathsOverlap(a,b){
  const na=canonicalPathForContainment(a),nb=canonicalPathForContainment(b);
  if(na===nb)return true;
  const pa=na.endsWith(path.sep)?na:na+path.sep,pb=nb.endsWith(path.sep)?nb:nb+path.sep;
  return nb.startsWith(pa)||na.startsWith(pb);
}

/** Fail-closed verification that every tracked script is explicitly categorized into service, ops, or dev. */
export function classifyTrackedScripts(tracked) {
  const trackedSet=new Set(tracked);
  const serviceScripts=new Set(RELEASE_REGISTRY.serviceScriptEntrypoints);
  const opsScripts=new Set(RELEASE_REGISTRY.opsCliEntrypoints);
  const runtimeScripts=new Set(RELEASE_REGISTRY.serviceRuntimeSources.filter(n=>n.startsWith('scripts/')));
  const devScripts=new Set(RELEASE_REGISTRY.devExcludedScripts);

  const seen=new Map();
  for(const [category,set] of [['service-compiled',serviceScripts],['ops-cli',opsScripts],['service-runtime',runtimeScripts],['dev-excluded',devScripts]]) {
    for(const item of set) {
      if(seen.has(item))throw Error(`Duplicate registry script classification (${seen.get(item)} & ${category}): ${item}`);
      seen.set(item,category);
      if(!trackedSet.has(item))throw Error(`Missing registered script in git tracked files: ${item}`);
    }
  }
  for(const item of RELEASE_REGISTRY.serviceRuntimeSources) {
    if(!trackedSet.has(item))throw Error(`Missing registered runtime source in git tracked files: ${item}`);
  }
  for(const item of RELEASE_REGISTRY.opsRuntimeResources) {
    if(!trackedSet.has(item))throw Error(`Missing registered ops resource in git tracked files: ${item}`);
  }
  const unclassified=tracked.filter(n=>n.startsWith('scripts/')&&!seen.has(n));
  if(unclassified.length)throw Error('Unclassified tracked script in compact release registry: '+unclassified.join(', '));
  return {
    serviceCompiled:[...serviceScripts],
    opsCli:[...opsScripts],
    serviceRuntime:RELEASE_REGISTRY.serviceRuntimeSources.filter(n=>trackedSet.has(n)),
    devExcluded:[...devScripts],
  };
}

async function compileEntrypoints({source,destination,dependencies,selected,publish,esbuild}) {
  const builds=[],inputPins=new Map();
  const builtins=new Set([...builtinModules,...builtinModules.map(n=>'node:'+n)]);
  for(const entry of selected) {
    const out=path.join(destination,entry),entryDirectory=path.dirname(path.join(source,entry));
    const result=await esbuild.build({absWorkingDir:source,entryPoints:[entry],outfile:out,bundle:true,write:false,metafile:true,
      platform:'node',format:'esm',target:'node24',nodePaths:[dependencies],sourcemap:false,logLevel:'silent',
      banner:{js:"import {createRequire as __cohaveroCreateRequire} from 'node:module'; const require=__cohaveroCreateRequire(import.meta.url);"},
      plugins:[{name:'preserve-local-resource-bases',setup(build){build.onLoad({filter:/\.(?:ts|tsx|mts|mjs|js|cjs|json)$/},args=>{
        const bytes=fs.readFileSync(args.path),pin=hash(bytes),prior=inputPins.get(args.path);
        if(prior&&prior.sha256!==pin)throw Error('Build input changed during compilation: '+args.path);
        inputPins.set(args.path,{path:slash(path.relative(source,args.path)),bytes:bytes.length,sha256:pin});
        let contents=bytes.toString('utf8');const rel=path.relative(source,args.path);
        const loader=args.path.endsWith('.json')?'json':args.path.endsWith('.tsx')?'tsx':/\.(?:ts|mts)$/.test(args.path)?'ts':'js';
        if(rel.startsWith('..')||path.isAbsolute(rel)||rel.split(path.sep).includes('node_modules'))return {contents,loader,resolveDir:path.dirname(args.path)};
        const original=slash(path.relative(entryDirectory,args.path));
        // Bundled code keeps its original resource base. Generated entrypoint bytes
        // are explicitly marked compiled in the release manifest, not source copies.
        if(path.resolve(args.path)!==path.resolve(source,entry))contents=contents.replace(/\bimport\.meta\.url\b/g,`new URL(${JSON.stringify(original)}, import.meta.url).href`);
        return {contents,loader,resolveDir:path.dirname(args.path)};
      });}}]});
    for(const output of Object.values(result.metafile.outputs))for(const imported of output.imports)
      if(imported.external&&!builtins.has(imported.path))throw Error('Unaccounted compact runtime dependency: '+imported.path);
    if(result.outputFiles.length!==1)throw Error('Unexpected bundle sidecar');
    publish(entry,Buffer.from(result.outputFiles[0].contents),'compiled-entrypoint',{sourcePath:entry,sourceSha256:hash(fs.readFileSync(path.join(source,entry)))});
    builds.push({entry,inputs:Object.keys(result.metafile.inputs).sort(),warnings:result.warnings.map(w=>w.text)});
  }
  return {builds,buildInputs:[...inputPins.values()].sort((a,b)=>a.path.localeCompare(b.path))};
}

function makePublisher(destination,records) {
  return function publish(relative,bytes,category,extra={}) {
    safe(relative);const target=path.join(destination,...relative.split('/'));plain(target);fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,bytes,{flag:'wx'});
    if(hash(fs.readFileSync(target))!==hash(bytes))throw Error('Compact readback mismatch');
    records.push({path:relative,bytes:bytes.length,sha256:hash(bytes),category,...extra});
  };
}

/** Build a standalone versioned ops bundle containing the 6 compiled operator migration CLIs + SQL resources. */
export async function buildOpsBundle(options) {
  const source=path.resolve(options.source),destination=path.resolve(options.destination),dependencies=path.resolve(options.dependencies);
  plain(destination);plain(dependencies);
  if(fs.existsSync(destination))throw Error('Ops bundle destination exists; inspect, do not replay');
  const git=(...args)=>execFileSync('git',['-C',source,...args],{encoding:'utf8'}).trim();
  if(!options.fixture&&git('status','--porcelain'))throw Error('Ops bundle requires committed clean source');
  const commit=git('rev-parse','HEAD'),tracked=git('ls-files').split('\n').map(safe);
  classifyTrackedScripts(tracked);
  const require=createRequire(path.join(dependencies,'esbuild','package.json')),esbuild=require('./lib/main.js');
  const packageJson=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
  fs.mkdirSync(destination,{recursive:true});
  fs.writeFileSync(path.join(destination,'OPS-INCOMPLETE.json'),JSON.stringify({commit,fixture:!!options.fixture}));
  const records=[],publish=makePublisher(destination,records);
  const selected=[...RELEASE_REGISTRY.opsCliEntrypoints];
  const {builds,buildInputs}=await compileEntrypoints({source,destination,dependencies,selected,publish,esbuild});
  for(const name of RELEASE_REGISTRY.opsRuntimeResources)publish(name,fs.readFileSync(path.join(source,name)),'ops-resource');
  const manifest={kind:'cohavero-ops-bundle',format:1,registryVersion:RELEASE_REGISTRY.version,commit,version:packageJson.version,fixture:!!options.fixture,
    ...(options.mainReleaseManifestSha256?{mainReleaseManifestSha256:options.mainReleaseManifestSha256}:{}),
    compiledEntrypoints:selected.length,files:records,builds,buildInputs,
    executionContract:'Run with the matching compact release tsx loader (cwd=<compact-release>, node --import tsx <ops-bundle>/scripts/<cli>.ts).'};
  fs.writeFileSync(path.join(destination,'ops-manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  fs.renameSync(path.join(destination,'OPS-INCOMPLETE.json'),path.join(destination,'ops-copy-start.json'));
  const payloadBytes=records.reduce((n,r)=>n+r.bytes,0),metadataBytes=fs.statSync(path.join(destination,'ops-manifest.json')).size+fs.statSync(path.join(destination,'ops-copy-start.json')).size;
  return {destination,commit,files:records.length+2,logicalBytes:payloadBytes+metadataBytes,payloadBytes,metadataBytes,
    compiledEntrypoints:selected.length,manifestSha256:hash(fs.readFileSync(path.join(destination,'ops-manifest.json')))};
}

export async function buildCompactRelease(options) {
  const source=path.resolve(options.source),destination=path.resolve(options.destination),dependencies=path.resolve(options.dependencies);
  const opsDestination=options.opsDestination?path.resolve(options.opsDestination):null;
  plain(destination);plain(dependencies);
  if(fs.existsSync(destination))throw Error('Compact destination exists; inspect, do not replay');
  if(opsDestination) {
    plain(opsDestination);
    if(fs.existsSync(opsDestination))throw Error('Ops bundle destination exists; inspect, do not replay');
    if(pathsOverlap(destination,opsDestination))
      throw Error('Ops bundle destination must be distinct from compact release destination');
  }
  const git=(...args)=>execFileSync('git',['-C',source,...args],{encoding:'utf8'}).trim();
  if(!options.fixture&&git('status','--porcelain'))throw Error('Compact release requires committed clean source');
  const commit=git('rev-parse','HEAD'),tracked=git('ls-files').split('\n').map(safe);
  const classified=classifyTrackedScripts(tracked);
  const require=createRequire(path.join(dependencies,'esbuild','package.json')),esbuild=require('./lib/main.js');
  const lock=JSON.parse(fs.readFileSync(path.join(source,'package-lock.json'),'utf8'));
  const packageJson=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
  fs.mkdirSync(destination,{recursive:true});
  fs.writeFileSync(path.join(destination,'COMPACT-INCOMPLETE.json'),JSON.stringify({commit,fixture:!!options.fixture}));
  const records=[],packages=[],publish=makePublisher(destination,records);

  const includeOps=options.includeOpsEntrypoints===true;
  const selected=[...entries,...classified.serviceCompiled,...(includeOps?classified.opsCli:[])];
  for(const name of RELEASE_REGISTRY.serviceOptionalEntrypoints)if(fs.existsSync(path.join(source,name)))selected.push(name);
  const {builds,buildInputs}=await compileEntrypoints({source,destination,dependencies,selected,publish,esbuild});
  for(const name of classified.serviceRuntime)publish(name,fs.readFileSync(path.join(source,name)),'runtime-source');
  // Keep the actual installed loader packages, with their platform-specific esbuild.
  // All other application JS dependencies are included in the compiled entrypoints.
  const pending=['tsx'],seen=new Set();
  while(pending.length){
    const name=pending.pop();if(seen.has(name))continue;seen.add(name);
    const root=path.join(dependencies,...name.split('/'));plain(root);
    const descriptor=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
    if(descriptor.version!==lock.packages?.['node_modules/'+name]?.version)throw Error('Runtime dependency lock mismatch: '+name);
    packages.push({name,version:descriptor.version});
    for(const dependency of Object.keys(descriptor.dependencies||{}))pending.push(dependency);
    for(const dependency of Object.keys(descriptor.optionalDependencies||{}))if(fs.existsSync(path.join(dependencies,dependency,'package.json')))pending.push(dependency);
    const visit=(directory,relative='')=>{for(const item of fs.readdirSync(directory,{withFileTypes:true})){
      const file=path.join(directory,item.name),child=relative?relative+'/'+item.name:item.name;plain(file);
      if(item.isDirectory()){if(item.name==='node_modules')throw Error('Nested runtime package requires explicit closure');visit(file,child);}
      else if(item.isFile())publish('node_modules/'+name+'/'+child,fs.readFileSync(file),'loader-dependency');
      else throw Error('Special runtime package entry');
    }};visit(root);
  }
  if(options.assets){
    const assets=path.resolve(options.assets);plain(assets);
    const composition=JSON.parse(fs.readFileSync(options.composition,'utf8'));
    for(const row of composition.activeAssets||[]){const relative=safe(row.relative),file=path.join(assets,relative);plain(file);const bytes=fs.readFileSync(file);if(hash(bytes)!==row.imageSha256)throw Error('Accepted asset drift');publish('web/'+relative,bytes,'web');}
    if(!records.some(r=>r.path==='web/index.html'))throw Error('Missing accepted web index');
  }
  const manifest={kind:'cohavero-compact-release',format:1,registryVersion:RELEASE_REGISTRY.version,commit,version:packageJson.version,fixture:!!options.fixture,
    packageLockSha256:hash(fs.readFileSync(path.join(source,'package-lock.json'))),loaderPackages:packages,
    excludedOpsEntrypoints:includeOps?[]:[...classified.opsCli],
    files:records,builds,buildInputs,entryContract:['--import','tsx','scripts/bootstrap.mjs','<role>'],
    sourceAndCompiledDistinguished:true,noRuntimeExtraction:true,commonToolchainsExternal:true,
    externalExecutablePolicy:'Configured Node/Python/PowerShell/Codex/Claude remain external; package manifest lists every materialized loader executable.'};
  const manifestBytes=Buffer.from(JSON.stringify(manifest,null,2)+'\n','utf8');
  const manifestSha256=hash(manifestBytes);
  // Build the paired ops bundle BEFORE publishing release-manifest.json or removing COMPACT-INCOMPLETE.json
  // so any stage-2 ops failure leaves the main package explicitly incomplete.
  let opsBundle;
  if(opsDestination) {
    if(typeof options._beforeOpsBundle==='function')await options._beforeOpsBundle({destination,opsDestination,manifestSha256});
    opsBundle=await buildOpsBundle({source,destination:opsDestination,dependencies,fixture:options.fixture,mainReleaseManifestSha256:manifestSha256});
  }
  fs.writeFileSync(path.join(destination,'release-manifest.json'),manifestBytes,{flag:'wx'});
  fs.renameSync(path.join(destination,'COMPACT-INCOMPLETE.json'),path.join(destination,'package-copy-start.json'));
  const payloadBytes=records.reduce((n,r)=>n+r.bytes,0),metadataBytes=manifestBytes.length+fs.statSync(path.join(destination,'package-copy-start.json')).size;
  const result={destination,commit,files:records.length+2,logicalBytes:payloadBytes+metadataBytes,payloadBytes,metadataBytes,loaderPackages:packages,
    compiledEntrypoints:selected.length,excludedOpsEntrypoints:includeOps?0:classified.opsCli.length,manifestSha256};
  if(opsBundle)result.opsBundle=opsBundle;
  return result;
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args={};for(let i=2;i<process.argv.length;i+=2){if(!process.argv[i].startsWith('--')||!process.argv[i+1])throw Error('Expected --name value');args[process.argv[i].slice(2)]=process.argv[i+1];}
  for(const key of ['source','destination','dependencies','assets','composition'])if(!args[key])throw Error('Missing --'+key);
  if('fixture' in args)throw Error('Fixture mode is not a publication CLI option');
  if(args['ops-destination'])args.opsDestination=args['ops-destination'];
  console.log(JSON.stringify(await buildCompactRelease(args)));
}
