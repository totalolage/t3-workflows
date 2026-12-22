import { test } from "node:test";
import assert from "node:assert/strict";
import { budget, guardedAgent } from "../lib/model-budget-v1.ts";
import { workerFixture } from "./support/worker.mjs";
import { Effect, Option, Schema, Duration } from "./support/mock.mjs";
Object.assign(globalThis, { Effect, Option, Schema, Duration });
const launch = "t3_thread_launch";
const claude = {instanceId:"claudeAgent", model:"haiku"};

function running(f, a, args, suffix) {
  const thread = "thread-" + suffix, turn = "turn-" + suffix;
  const insert = (table, values) => f.secondary.prepare("INSERT INTO "+table+" VALUES("+values.map(()=>"?").join(",")+")").run(...values);
  insert("orchestration_v2_projection_threads",[thread, JSON.stringify({
    workflowRun:args.workflowRun,modelSelection:a.model,runtimeMode:"auto"}), null, null]);
  insert("orchestration_v2_projection_runs",[turn,thread,1,"running",null]);
  insert("orchestration_v2_projection_turn_items",[turn,"user_message",JSON.stringify({text:args.message})]);
  insert("orchestration_v2_projection_run_attempts",["running",turn,thread]);
  insert("orchestration_v2_effect_outbox",["provider-turn.start","running",thread,JSON.stringify({runId:turn})]);
}
test("a real in-progress peer turn permits unrelated work, including a same-named step", t=>{
  const f=workerFixture(t); f.arm();
  const a=f.gate.reserve("review-1",f.task), first=f.admit(a);
  f.gate.consume(launch,first);
  running(f,a,first,1);
  const gate=budget(f.root,()=>100000);
  const b=gate.reserve("review-1",f.task),second=f.admit(b,"run-b");
  assert.throws(()=>gate.consume(launch,{...first,message:second.message}));
  gate.consume(launch,second);
  running(f,b,second,2);
  assert.throws(()=>f.gate.consume(launch,second));
  assert.equal(f.gate.mayRejoin(a),true);
  assert.equal(gate.mayRejoin(b),true);
  assert.equal(f.read().active.length,2);
  f.secondary.exec("UPDATE orchestration_v2_projection_turn_items SET payload_json='{}' WHERE run_id='turn-1'");
  assert.throws(()=>gate.reserve("unsafe",f.task));
});
test("no global turn pool or artificial limit, even with multiple pending admissions",async t=>{
  const f=workerFixture(t); f.arm();
  const jobs = Array.from({length:12},(_,i)=> {
    const a=f.gate.reserve("action",f.task);
    return {a, args:f.admit(a,"run-"+i)};
  });
  assert.equal(f.read().active.length,jobs.length);
  for (const {args} of jobs.toReversed()) f.gate.consume(launch,args);
  for (const {a} of jobs) f.gate.finish(a.token,true);
  assert.equal(f.read().active.length,0);
  assert.equal(f.read().armed,true);
});
test("a stopped provider cannot disarm or release another provider's permits", t=>{
  const f=workerFixture(t); f.arm();
  const a=f.gate.reserve("one",f.task), args=f.admit(a);
  const b=f.gate.reserve("one",{...f.task,model:claude}), request=f.admit(b,"run-b");
  f.gate.consume(launch,args);
  f.failTurn(a,args);
  assert.ok(f.gate.finish(a.token,false));
  assert.equal(f.read().armed,true);
  assert.ok(f.gate.reserve("stale",f.task).blocked);
  f.gate.consume(launch,request);
  f.gate.finish(b.token,true);
  assert.ok(f.read().blocked.some(x=>x.token===a.token));
  f.tick(1);
  f.windows.weekly[2]++; f.publish();
  const c=f.gate.reserve("one/quota-resume-1",f.task,a.token);
  assert.ok(c.token);
  assert.throws(()=>f.gate.reserve("one/quota-resume-1",f.task,a.token));
  assert.equal(f.read().active.length,1);
});
test("the actual agent wrapper runs overlapping jobs and journals independent receipts",async t=>{
  const f=workerFixture(t); f.arm();
  let active=0, peak=0;
  const run = async id => {
    const steps=new Map();
    const host={
      within:()=>assert.fail("no worker-wide pool"),
      step:(name,_,action)=>Effect.promise(async()=>{
        if (!steps.has(name)) steps.set(name,await action.run());
        return steps.get(name);
      }),
      agent:{try:(name,options)=>Effect.promise(async()=>{
        const permit=JSON.parse(steps.get("budget/admit/"+name));
        const args=f.admit(permit,id);
        assert.equal(args.message,options.brief);
        f.gate.consume(launch,args);
        peak=Math.max(peak,++active);
        await new Promise(resolve=>setImmediate(resolve));
        active--;
        return {outcome:"done",value:id,thread:{threadId:id,environment:f.peer}};
      })},
      stop:why=>assert.fail(why),
    };
    const agent=guardedAgent(host,f.gate);
    for(let i=0;i<2;i++) assert.equal((await agent("review-1",f.task).run()).value,id);
  };
  await Promise.all(["a","b","c"].map(run));
  assert.equal(peak,3);
  assert.equal(f.read().calls.length,3);
});

test("disarm revokes every unsent permit and late finishes cannot reopen it",t=>{
  const f=workerFixture(t); f.arm();
  const a=f.gate.reserve("one",f.task), b=f.gate.reserve("two",f.task);
  const x=f.admit(a), y=f.admit(b,"run-b");
  f.gate.consume(launch,x);
  f.gate.setArmed(false);
  assert.throws(()=>f.gate.consume(launch,y));
  f.gate.finish(a.token,true);
  assert.equal(f.read().armed,false);
  assert.deepEqual(f.read().active.map(a=>a.token),[b.token]);
  assert.throws(()=>f.gate.setArmed(true,()=>{}));
  assert.throws(()=>f.gate.release(a.token,()=>{}));
  f.gate.release(b.token,permit=>assert.equal(permit.step,"two"));
  f.gate.setArmed(true,()=>{});
  assert.equal(f.read().armed,true);
});
test("only an explicitly disabled, empty old ledger can migrate",t=>{
  const f=workerFixture(t);
  for(const delta of [{armed:true},{active:{token:"old"}},{blocked:"old"},{version:2},{version:9}]) {
    f.write(f.state,{armed:false,active:null,calls:[],...delta});
    assert.throws(()=>f.gate.setArmed(true,()=>{}));
  }
  f.write(f.state,{armed:false,active:null,calls:Array(14).fill(99000)});
  f.gate.setArmed(true,()=>{});
  assert.equal(f.read().version,2);
  assert.equal(f.read().calls.length,14);
  assert.ok(f.gate.reserve("fresh",f.task).token);
});
