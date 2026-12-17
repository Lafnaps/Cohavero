import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { readConfig, workspaceDatabase } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { chatMessageState, chatContext } from "../src/chat-context.ts";
import { chatProgress } from "../src/chat-progress.ts";
import { receiveAttachment, sendAttachment } from "../src/attachment-storage.ts";

test("split data and state roots keep the writer and read projections on one database", async (t) => {
  assert(process.env.AW_TEST_ROOT);
  const root = fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT, "split-storage-"));
  const configFile = path.join(root, "config", "config.json");
  fs.mkdirSync(path.dirname(configFile), {recursive:true});
  const saved = {
    runtime:path.join(root,"state"), databasePath:path.join(root,"data","workspace.sqlite"),
    attachmentsPath:path.join(root,"data","attachments"), logsPath:path.join(root,"logs"),
    work:path.join(root,"work"),cache:path.join(root,"cache"),userRoot:path.join(root,"users"),
    projects:path.join(root,"projects"),kit:path.join(root,"kit"),testMode:true,
    manualMode:true,automaticIntervention:false,dispatcherEnabled:false,
  };
  fs.writeFileSync(configFile,JSON.stringify(saved));
  const previous=process.env.AW_CONFIG;
  process.env.AW_CONFIG=configFile;
  t.after(()=>{if(previous===undefined)delete process.env.AW_CONFIG;else process.env.AW_CONFIG=previous;});
  const cfg=readConfig();
  const store=new Store(workspaceDatabase(cfg),cfg);
  t.after(()=>store.close());
  const conversation=store.create({engine:"codex",profile:".codex-fixture",cwd:root});
  const messageId=randomUUID();
  store.enqueue(conversation.id,messageId,"preserved input",[]);
  const message=store.message(messageId)!;
  assert.equal(chatMessageState(cfg,conversation.id,message.id).message?.id,message.id);
  assert.deepEqual((await chatContext(cfg,conversation.id)).messages,{});
  assert(Array.isArray((await chatProgress(cfg,conversation.id)).entries));
  assert.equal(path.dirname(path.dirname(store.eventBodyFile(conversation.id,randomUUID()))),path.join(root,"data","event-bodies"));
  assert.equal(fs.existsSync(path.join(cfg.runtime,"workspace.sqlite")),false);
  assert(fs.existsSync(saved.logsPath));
  assert.equal(workspaceDatabase({runtime:cfg.runtime}),path.join(cfg.runtime,"workspace.sqlite"));
});

test("explicit attachment storage serves the same bytes and retains the root boundary", async (t) => {
  assert(process.env.AW_TEST_ROOT);
  const root=fs.mkdtempSync(path.join(process.env.AW_TEST_ROOT,"split-attachments-"));
  const work=path.join(root,"work"),storageRoot=path.join(root,"data","attachments");
  const store=new Store(":memory:");
  t.after(()=>store.close());
  const content=Buffer.from("exact attachment bytes\n");
  const item=await receiveAttachment(store,work,"fixture.txt","text/plain",1000,Readable.from([content]),storageRoot);
  assert.equal(path.dirname(path.dirname(item.path)),storageRoot);
  assert.equal(fs.existsSync(path.join(work,"attachments")),false);
  const outside=path.join(root,"outside.txt");fs.writeFileSync(outside,content);
  const server=http.createServer((req,res)=>{
    const target=req.url==="/outside"?{...item,path:outside}:item;
    void sendAttachment(res,work,target,{},storageRoot).catch(error=>{res.writeHead(error.status||500);res.end();});
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
  const address=server.address() as {port:number};
  const response=await fetch(`http://127.0.0.1:${address.port}/file`);
  assert.equal(response.status,200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),content);
  const denied=await fetch(`http://127.0.0.1:${address.port}/outside`);
  assert.equal(denied.status,403);await denied.arrayBuffer();
});
