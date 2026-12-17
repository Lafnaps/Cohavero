/** First installation only. Existing databases always require a separate reviewed migration. */
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {canonicalStoreVersion} from '../src/harness-workflow/canonical-store.ts';
import {updateProjectProjection} from '../src/harness-workflow/canonical-projects.ts';
import {loadProjectManifest} from '../src/harness-runtime/project-manifest.ts';

const args=process.argv.slice(2);
if(args.length!==2)throw Error('Expected fresh instance root and initialization nonce');
const root=fs.realpathSync(args[0]),nonce=args[1];
const read=(file:string)=>JSON.parse(fs.readFileSync(path.join(root,file),'utf8').replace(/^\uFEFF/,''));
const request=read('initializing.json'),cfg=read('config.json');
if(request.version!==1 || request.mode!=='new-instance' || request.nonce!==nonce ||
   !/^[0-9a-f-]{36}$/i.test(nonce) || !/^[A-Za-z][A-Za-z0-9_.-]*$/.test(request.project))
  throw Error('Fresh initialization authority is missing');
if(fs.existsSync(path.join(root,'initialization.json')) || fs.existsSync(path.join(root,'database-bootstrap.json')))
  throw Error('Instance initialization was already committed');
const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const data=path.join(root,'data'),database=path.join(data,'workspace.sqlite'),vault=path.join(root,'vault');
for(const [value,expected] of [[cfg.databasePath,database],[cfg.runtime,path.join(root,'state')],[cfg.projects,vault]])
  if(typeof value!=='string' || !samePath(path.resolve(value),expected))throw Error('Fresh instance paths do not match');
if(cfg.testMode!==false)
  throw Error('Starter requires testMode disabled');
for(const directory of [data,vault,path.join(vault,request.project)])
  if(fs.lstatSync(directory).isSymbolicLink() || !samePath(fs.realpathSync(directory),directory))
    throw Error('Fresh instance directories must be canonical');
if(fs.readdirSync(data).length)throw Error('Data directory is not empty; existing files are never migrated or overwritten');
const project=loadProjectManifest(path.join(vault,request.project));
if(project.status!=='known' || project.manifest.projectId!==request.projectId)throw Error('Starter project passport changed');
// Reserve the final path exclusively; content-store bindings embed this directory.
// On failure leave evidence in place. A later Init refuses this nonempty root.
fs.closeSync(fs.openSync(database,'wx'));
const personalId=randomUUID(),namespace='workspace:'+randomUUID();
const seed=new Store(database,{testMode:false,personalProjectId:personalId,namespace});
const migration={version:canonicalStoreVersion,namespace,messages:0};
try {
  updateProjectProjection(seed.db,project);
} finally {seed.close();}
const verified=new Store(database,{testMode:false});
try {
  if(!verified.canonical || verified.canonical.defaultProjectId()!==personalId || verified.conversations().length)
    throw Error('Canonical bootstrap readback failed');
  if(verified.db.prepare('SELECT count(*) AS n FROM messages').get()!.n!==0)throw Error('Unexpected initial messages');
  const projects=verified.db.prepare('SELECT project_id FROM history_projects ORDER BY project_id').all().map(x=>x.project_id);
  if(projects.length!==2 || !projects.includes(personalId) || !projects.includes(request.projectId))throw Error('Initial project identities differ');
} finally {verified.close();}
const receipt={version:1,mode:'new-instance',database,canonical:true,migration,personalProjectId:personalId,projectId:request.projectId,messages:0,conversations:0};
fs.writeFileSync(path.join(root,'database-bootstrap.json'),JSON.stringify(receipt,null,2)+'\n',{encoding:'utf8',flag:'wx'});
console.log(JSON.stringify(receipt));
