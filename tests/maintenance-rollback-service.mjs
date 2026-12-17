// Synthetic service solely for process/rollback failures. No workspace or CLI access.
import fs from 'node:fs';
import http from 'node:http';
import {spawn} from 'node:child_process';
const cfg=JSON.parse(fs.readFileSync(process.env.AW_CONFIG,'utf8'));
const role=process.argv.at(-1);let draining=false;
const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});
fs.writeFileSync(cfg.runtime+'/'+role+'-fixture-child.json',JSON.stringify({pid:grandchild.pid}));
const server=http.createServer((req,res)=>{
 if(req.url==='/internal/shutdown'){
  draining=true;fs.writeFileSync(cfg.runtime+'/'+role+'-stopping.json',JSON.stringify({pid:process.pid,token:process.env.AW_SUPERVISION_TOKEN}));
  res.setHeader('connection','close');res.end('{"ok":true}');
  if(!cfg.hangStop)server.close(()=>process.exit(0));
  return;
 }
 res.setHeader('content-type','application/json');res.statusCode=draining?503:200;
 res.end(JSON.stringify({ok:!draining,pid:process.pid,service:role,version:'version-1'}));
});
server.listen(role==='manager'?cfg.managerPort:cfg.port,'127.0.0.1');
