import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {backupNativeHistory} from '../src/backup.ts';
import type {Config} from '../src/config.ts';
import type {Conversation,Profile} from '../src/types.ts';
const digest=(file:string)=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function fixture(){
 assert(process.env.AW_TEST_ROOT);const root=path.join(process.env.AW_TEST_ROOT,'backup-history-'+randomUUID());
 const cfg={userRoot:root+'/profiles',cache:root+'/cache'} as Config;
 const all=['.codex-source','.codex-selected'].map(id=>({id,engine:'codex',path:path.join(cfg.userRoot,id),hasLogin:false,model:'',effort:''} as Profile));
 for(const p of all)fs.mkdirSync(path.join(p.path,'sessions'),{recursive:true});
 const id=randomUUID(),c={id:randomUUID(),nativeId:id,engine:'codex',profile:all[1].id,project:'P',entity:'E',canonicalBinding:JSON.stringify(['/cwd',id,all[0].id,''])} as Conversation;
 const file=path.join(all[0].path,'sessions','rollout-'+id+'.jsonl');
 const write=(dest:string,session:string,parent='')=>fs.writeFileSync(dest,JSON.stringify({type:'session_meta',payload:{id:session,parent_thread_id:parent}})+'\n'+JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'History'}]}})+'\n');
 write(file,id);const child=randomUUID(),childFile=path.join(all[0].path,'sessions','rollout-'+child+'.jsonl');write(childFile,child,id);
 return{cfg,all,c,root,file,childFile};
}
test('backup of an unstarted account transfer preserves selected profile, original bytes and child history',async()=>{
 const f=fixture(),before=digest(f.file),childBefore=digest(f.childFile),original=JSON.stringify(f.c),exportRoot=f.root+'/export';
 const result=await backupNativeHistory(f.cfg,f.c,f.all,exportRoot);
 assert(result.destination.startsWith(path.join(exportRoot,'native',f.c.profile)));assert.equal(digest(result.destination),before);
 assert.equal(digest(path.join(path.dirname(result.destination),path.basename(f.childFile))),childBefore);
 assert.equal(digest(f.file),before);assert.equal(digest(f.childFile),childBefore);assert.equal(JSON.stringify(f.c),original);
 assert.equal(fs.readdirSync(path.join(f.all[1].path,'sessions')).length,0);assert(!fs.existsSync(path.join(exportRoot,'native',f.all[0].id)));
});
test('backup refuses fallback for started/mismatched chats and prefers a real selected-profile file',async()=>{
 const f=fixture();
 await assert.rejects(backupNativeHistory(f.cfg,{...f.c,runFile:'already-started'},f.all,f.root+'/started'),/missing/);
 await assert.rejects(backupNativeHistory(f.cfg,{...f.c,canonicalBinding:'[]'},f.all,f.root+'/invalid'),/missing/);
 const selected=path.join(f.all[1].path,'sessions',path.basename(f.file));fs.copyFileSync(f.file,selected);fs.appendFileSync(selected,'{"type":"event_msg"}\n');
 const result=await backupNativeHistory(f.cfg,f.c,f.all,f.root+'/selected');assert.equal(digest(result.destination),digest(selected));assert.notEqual(digest(selected),digest(f.file));
});
