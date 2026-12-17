import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Store} from '../src/store.ts';
import {exportBackup} from '../src/backup.ts';
assert(process.env.AW_TEST_ROOT);
const config=path.resolve(process.argv[2]);assert(config.startsWith(path.resolve(process.env.AW_TEST_ROOT)+path.sep));
const cfg=JSON.parse(fs.readFileSync(config,'utf8'));assert(cfg.testMode);
const store=new Store(path.join(cfg.runtime,'workspace.sqlite'));
store.snapshot=async(destination:string)=>{
  fs.writeFileSync(destination,'synthetic incomplete snapshot');process.stdout.write('AUDIT_EXPORT_READY\n');
  process.stdin.resume();await new Promise(()=>{});
};
await exportBackup(cfg,store,{id:randomUUID(),pid:process.pid});
