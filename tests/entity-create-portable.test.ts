import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createEntity} from '../src/entity-create.ts';

function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT || os.tmpdir(), 'portable-entity-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const cfg:any = Object.fromEntries(['runtime','work','cache','projects','userRoot'].map(k=>[k,path.join(root,k)]));
  cfg.kit = path.join(root,'missing-legacy-kit');
  for (const dir of Object.values(cfg) as string[]) if (dir !== cfg.kit) fs.mkdirSync(dir,{recursive:true});
  const project = randomUUID(), projectRoot = path.join(cfg.projects,'SampleProject');
  fs.mkdirSync(path.join(projectRoot,'.cohavero'),{recursive:true});
  fs.mkdirSync(path.join(projectRoot,'Entities'));
  fs.writeFileSync(path.join(projectRoot,'.cohavero','project.json'),JSON.stringify({schemaVersion:1,projectId:project,name:'SampleProject',description:'Fixture',revision:1}));
  fs.writeFileSync(path.join(projectRoot,'Handoff.md'),'# Fixture\n');
  fs.writeFileSync(path.join(projectRoot,'Inbox.md'),'# Inbox\n');
  fs.writeFileSync(path.join(cfg.projects,'PROJECT-MAP.md'),'| [[Projects/SampleProject/Handoff\\|SampleProject]] | active | Fixture |\n');
  const request = {id:randomUUID(),project,entity:'Worker-Example',title:'Example',purpose:'Synthetic fixture',engine:'codex'};
  return {cfg,projectRoot,request};
}

test('web entity creation is self-contained without a legacy kit or terminal launcher',t=>{
  const {cfg,projectRoot,request}=fixture(t);
  const result=createEntity(cfg,request);
  assert.equal(result.duplicate,false);
  assert.equal(result.entity?.entity,request.entity);
  assert.equal(result.entity?.project,request.project);
  assert.equal(result.warning,'');
  assert.equal(fs.existsSync(cfg.kit),false);
  assert.equal(fs.existsSync(path.join(projectRoot,'RUN')),false);
  const receiptPath=path.join(cfg.runtime,'entity-creations',request.id+'.json');
  const receipt=JSON.parse(fs.readFileSync(receiptPath,'utf8'));
  assert.equal(receipt.complete,true);
  assert.equal(receipt.files.length,5);
  const saved=new Map<string,string>();
  for(const {file} of receipt.files){
    const content=fs.readFileSync(file,'utf8');saved.set(file,content);
    assert.doesNotMatch(content,/Start-Entity\.ps1|RUN[\\/]_kit|current run RunFile/);
  }
  const charter=fs.readFileSync(path.join(projectRoot,'Entities',request.entity+'.md'),'utf8');
  assert.match(charter,/Save-WorkspaceEntity\.ps1/);
  assert.match(charter,/No terminal RunFile is required/);
  assert.equal(createEntity(cfg,request).duplicate,true);
  for(const [file,content] of saved)assert.equal(fs.readFileSync(file,'utf8'),content);
});

test('legacy launcher collision stays a deterministic conflict with no replacement',t=>{
  const {cfg,projectRoot,request}=fixture(t);
  const shim=path.join(projectRoot,'RUN','RUN-'+request.entity+'.cmd');
  fs.mkdirSync(path.dirname(shim));fs.writeFileSync(shim,'retained legacy launcher');
  assert.throws(()=>createEntity(cfg,request),(e:any)=>e.status===409);
  assert.equal(fs.readFileSync(shim,'utf8'),'retained legacy launcher');
  assert.equal(fs.existsSync(path.join(projectRoot,'Entities',request.entity+'.md')),false);
});

test('an incomplete legacy receipt cannot be replayed with the new web-only file set',t=>{
  const {cfg,projectRoot,request}=fixture(t);
  createEntity(cfg,request);
  const receiptPath=path.join(cfg.runtime,'entity-creations',request.id+'.json');
  const receipt=JSON.parse(fs.readFileSync(receiptPath,'utf8'));
  const shim=path.join(projectRoot,'RUN','RUN-'+request.entity+'.cmd');
  fs.mkdirSync(path.dirname(shim));fs.writeFileSync(shim,'retained legacy launcher');
  receipt.complete=false;receipt.files.push({file:shim,sha256:'0'.repeat(64)});
  fs.writeFileSync(receiptPath,JSON.stringify(receipt));
  const before=fs.readFileSync(receiptPath,'utf8');
  assert.throws(()=>createEntity(cfg,request),(e:any)=>e.status===409);
  assert.equal(fs.readFileSync(receiptPath,'utf8'),before);
  assert.equal(fs.readFileSync(shim,'utf8'),'retained legacy launcher');
});

test('web entity creation supports gemini engine and writes gemini frontmatter fields',t=>{
  const {cfg,projectRoot,request}=fixture(t);
  const geminiReq={...request,id:randomUUID(),entity:'Worker-Gemini',title:'Gemini Helper',engine:'gemini'};
  const result=createEntity(cfg,geminiReq);
  assert.equal(result.duplicate,false);
  assert.equal(result.entity?.entity,'Worker-Gemini');
  assert.equal(result.entity?.defaultEngine,'gemini');
  const charter=fs.readFileSync(path.join(projectRoot,'Entities','Worker-Gemini.md'),'utf8');
  assert.match(charter,/^engine: gemini$/m);
  assert.match(charter,/^default_engine: gemini$/m);
  assert.match(charter,/^gemini_session_id: $/m);
  assert.match(charter,/^gemini_home_profile: $/m);
  assert.match(charter,/^gemini_model: $/m);
  assert.equal(createEntity(cfg,geminiReq).duplicate,true);
});
