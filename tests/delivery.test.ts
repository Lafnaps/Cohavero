import test from "node:test";
import assert from "node:assert/strict";
import {Store} from "../src/store.ts";
import {WorkspaceMail} from "../src/workspace-mail.ts";
import {OwnerTasks} from "../src/owner-tasks.ts";
import {deliveryMode,deliveryReady,nextQueued,interruptedByInput} from "../src/delivery.ts";
function fixture(){
  const store=new Store(":memory:"), mail=new WorkspaceMail(store), tasks=new OwnerTasks(store,mail);
  const c=store.create({engine:"codex",profile:"mock",cwd:"."});
  const work=tasks.create(c.id,"initial-task");
  return {store,mail,tasks,c,work};
}
test("immediate messages take priority over after_step and child continuations; interruptedByInput matches turn",()=>{
  const {store,c,work}=fixture();try{
    store.enqueue(c.id,"step-input","step",[],{deliveryMode:"after_step"});
    store.enqueue(c.id,"urgent-input","now",[],{deliveryMode:"immediate",interruptTurnId:"turn-current"});
    assert.equal(nextQueued(store,c.id)?.id,"urgent-input");
    assert.equal(interruptedByInput(store,c.id,"turn-old"),undefined);
    assert.equal(interruptedByInput(store,c.id,"turn-current")?.id,"urgent-input");
    store.patchMessage("urgent-input",{status:"completed"});assert.equal(nextQueued(store,c.id)?.id,"step-input");
    store.patchMessage("step-input",{status:"completed"});
    store.enqueue(c.id,"child-continuation","continue",[]);store.patchMessage("child-continuation",{role:"system",taskId:work.id});
    // Unadmitted system messages must stay blocked by Store.inputDispatchAllowed
    assert.equal(nextQueued(store,c.id),undefined);
    assert.equal(deliveryReady(store,store.message("step-input")!),true);
  }finally{store.close();}
});
test("delivery receipt is idempotent and immutable; historical after_task normalizes to after_step",()=>{
  const {store,c}=fixture();try{
    const fields={deliveryMode:"after_step" as const};
    store.enqueue(c.id,"later-input","next",[],fields);
    const duplicate=store.enqueue(c.id,"later-input","next",[],fields);
    assert.equal(duplicate.duplicate,true);
    assert.throws(()=>store.enqueue(c.id,"later-input","next",[],{deliveryMode:"immediate"}));
    assert.equal(deliveryMode("after_task"),"after_step");
    assert.equal(deliveryMode("queue"),"after_step");
    assert.equal(deliveryMode("steer"),"immediate");
    assert.throws(()=>deliveryMode("surprise"));
  }finally{store.close();}
});
