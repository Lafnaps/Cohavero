// Synthetic protocol peer. No model, network, profile credentials or commands.
const fs = require("node:fs"),
  readline = require("node:readline");
const mode = JSON.parse(fs.readFileSync("scenario.json", "utf8")).mode;
const output = (v) => process.stdout.write(JSON.stringify(v) + "\n");
let resumedPath;
readline
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    const req = JSON.parse(line);
    if (req.id === undefined) return;
    if(mode==='zst-resume') {
      fs.appendFileSync('rpc.jsonl',JSON.stringify(req)+'\n');
      if(req.method==='thread/resume') {
        resumedPath=req.params.path;
        output({id:req.id,result:{thread:{id:req.params.threadId,path:resumedPath,status:{type:'idle'},turns:[]},model:''}});return;
      }
      if(req.method==='turn/start') {
        fs.appendFileSync(resumedPath,JSON.stringify({type:'event_msg',payload:{type:'user_message',message:req.params.input[0].text}})+'\n');
        output({id:req.id,result:{turn:{id:'private-turn'}}});return;
      }
    }
    if (req.method === "initialize" && mode === "null") {
      output(null);
      return;
    }
    if (req.method === "thread/resume" && mode === "large-resume") {
      output({id: req.id, result: {thread: {id: req.params.threadId,
        path: req.params.path, turns: req.params.excludeTurns === true
          ? [] : [{items: [{text: "x".repeat(17*1024*1024)}]}]}, model: "mock"}});
      return;
    }
    if (req.method === "thread/start") {
      if (mode === "bad-thread") {
        output({ id: req.id, result: { thread: { id: 7, path: [] } } });
        return;
      }
      if (mode === "bad-notification")
        output({ method: "turn/started", params: {} });
      if (mode === "callback")
        output({ method: "fixture/callback", params: {} });
      output({
        id: req.id,
        result: {
          thread: { id: "synthetic-thread", path: "synthetic.jsonl" },
          model: "mock",
        },
      });
      return;
    }
    if (req.method === "fixture/hold") return;
    output({ id: req.id, result: {} });
  })
  .on("close", () => process.exit(0));
