// Synthetic stdio only. Invoked by Node as ./app-server, never a model CLI.
const fs = require('node:fs');
const rl = require('node:readline').createInterface({input:process.stdin});
const out = v => process.stdout.write(JSON.stringify(v)+'\n');
rl.on('line',line=>{
 const q=JSON.parse(line);if(q.id===undefined)return;
 fs.appendFileSync('requests.jsonl',JSON.stringify(q)+'\n');
 let result={};
 if(q.method==='initialize')result={userAgent:'synthetic/0.163.0 (Windows)'};
 if(q.method==='thread/start')result={thread:{id:'root-thread'},model:'mock'};
 if(q.method==='fixture/emit')for(const e of q.params.events)out(e);
 if(q.method==='turn/start'){
  out({method:'turn/started',params:{threadId:'root-thread',turn:{id:'root-turn'}}});
  result={turn:{id:'root-turn'}};
 }
 if(q.method==='turn/steer'||q.method==='turn/interrupt'){
  const turn=q.params.expectedTurnId||q.params.turnId;
  if(q.params.threadId!=='root-thread'||turn!=='root-turn'){
   out({id:q.id,error:{code:-32600,message:'expected active turn id '+turn+' but found root-turn'}});return;
  }
  result={turnId:'root-turn'};
 }
 out({id:q.id,result});
}).on('close',()=>process.exit(0));
