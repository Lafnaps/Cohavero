import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';
import {createStorageReadStream} from '../src/storage-codec.ts';
for(const layout of ['legacy','split'])test('backup inventory includes immutable full event bodies with '+layout+' data roots',async()=>{
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT!,'backup-events-'));
  const cfg:any={testMode:true,work:path.join(root,'work'),runtime:path.join(root,'runtime'),assets:path.join(root,'assets'),userRoot:path.join(root,'users')};
  for(const dir of [cfg.work,cfg.runtime,cfg.assets,cfg.userRoot])fs.mkdirSync(dir,{recursive:true});
  if(layout==='split'){
    cfg.databasePath=path.join(root,'data','workspace.sqlite');
    fs.mkdirSync(path.dirname(cfg.databasePath),{recursive:true});
  }
  fs.writeFileSync(path.join(cfg.assets,'index.html'),'fixture');
  const store=new Store(cfg.databasePath||path.join(cfg.runtime,'workspace.sqlite'),{sqliteStorageWrites:false});
  try {
    const c=store.create({engine:'codex',profile:'mock',cwd:root});
    const body={text:'Historical output '.repeat(3000)};store.event(c.id,'tool','Full body',body);
    const e:any=store.events(c.id)[0],file=store.eventBodyFile(c.id,e.body.fullBody.split('/').at(-1));
    const backup=await exportBackup(cfg,store);
    const map=JSON.parse(fs.readFileSync(path.join(backup.root,'restore-map.json'),'utf8'));
    assert.equal(map.canonicalStorage.eventBodies.length,1);
    assert.equal(map.canonicalStorage.eventBodies[0].url,e.body.fullBody);
    const event=map.canonicalStorage.eventBodies[0],entry=map.files.find((f:any)=>f.original===(event.storage?.file??file));assert(entry);
    const physical=path.join(backup.root,entry.relative),storage=event.storage?{...event.storage,file:physical}:undefined;
    const chunks:Buffer[]=[];for await(const chunk of createStorageReadStream(physical,storage))chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks),Buffer.from(JSON.stringify(body)));
    const manifest=JSON.parse(fs.readFileSync(path.join(backup.root,'manifest.json'),'utf8'));
    assert(manifest.files.some((f:any)=>f.path===entry.relative.replaceAll('\\','/')));
  }finally{store.close();}
});
