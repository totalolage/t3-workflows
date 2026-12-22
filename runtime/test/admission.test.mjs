import {test} from "node:test";
import assert from "node:assert/strict";
import { budget, guardedAgent } from "../lib/model-budget-v1.ts";
import { workerFixture } from "./support/worker.mjs";
import { Effect, Option, Schema, Stop, Duration } from "./support/mock.mjs";
Object.assign(globalThis, { Effect, Option, Schema, Duration });

const parent = "mcp:launch:" + "a".repeat(64);
const child = "thread:delegated-task:command%3Amcp%3Afixture%3Adelegate-task%3A1";
const secret = "untrusted private string /private/file";
function scenario(t, opt={}) {
  const f=workerFixture(t);
  f.arm();
  const gate = opt.gate?.(f) ?? f.gate;
  const journal=new Map(), turns=[], waits=[], reports=[];
  const busy=(id=child, text=secret, linked=true)=>{
    const row=(thread,metadata)=>f.secondary.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,?,NULL,NULL)").run(thread,JSON.stringify({
      runtimeMode:"auto",modelSelection:f.model, title:secret,
      workflowRun:{environmentId:linked?"primary":"wrong",runId:"other-run",step:"fix-one"},...metadata
    }));
    row(parent,{});
    if (id!==parent) row(id,{lineage:{relationshipToParent:"subagent",parentThreadId:parent,rootThreadId:parent}});
    f.primary.prepare("INSERT INTO workflow_steps VALUES('other-run','fix-one','completed',NULL,'agent',?,'parent-turn',?)").run(parent,f.peer);
    f.secondary.prepare("INSERT INTO orchestration_v2_projection_runs VALUES('busy',?,1,'running',NULL)").run(id);
    if(text!==null) f.secondary.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES('busy','user_message',?)").run(JSON.stringify({text}));
  };
  const drain=()=>f.secondary.exec("UPDATE orchestration_v2_projection_runs SET status='completed',completed_at='2030' WHERE run_id='busy'");
  const persist=(name,body)=>Effect.promise(async()=>{
    if(!journal.has(name)) {
      const row=await body.run();
      journal.set(name,row);
      if(name.startsWith("note/")) reports.push(row);
      opt.afterStep?.(name,row);
    }
    return journal.get(name);
  });
  const host={
    step:(name,_,action)=>persist(name,action),
    sleep:(name,d)=>persist(name,Effect.sync(()=>{
      assert.ok(opt.wake,"unexpected wait: "+name);
      assert.equal(f.read().active.length,0);
      assert.equal(f.read().calls.length,0);
      waits.push(d.ms);
      assert.ok(waits.length<5,"unbounded wait");
      opt.wake(waits.length,f,drain);
    })),
    stop:reason=>Effect.sync(()=>{throw new Stop("stop",reason)}),
    agent:{try:(name,opts)=>persist("agent/"+name,Effect.sync(()=>{
      const a=JSON.parse(journal.get("budget/admit/"+name));
      assert.equal(opts.brief,f.task.brief+"\n\nWorkflow dispatch "+a.nonce+". Do this task once. Do not monitor, schedule or delegate it.");
      const args=f.admit(a);
      if (opt.reject) {
        busy();
        assert.throws(()=>gate.consume("t3_thread_launch",args),/unconfirmed work/);
        return {outcome:"failed",reason:"relay refused"};
      }
      gate.consume("t3_thread_launch",args);
      turns.push(name);
      return {outcome:"done",value:"answer",thread:{threadId:"worker-a",environment:f.peer}};
    }))},
  };
  const run=(opts={})=>{
    const action=guardedAgent(host,gate);
    return (opt.required ? action : action.try)("new-work",{...f.task,...opts}).run();
  };
  const safe=()=>{
    assert.doesNotMatch(JSON.stringify([...journal]),/untrusted private|\/private\/file/);
    for(const n of reports) {
      assert.equal(n.schema,"t3wf/note");
      assert.equal(n.wake,false);
      assert.equal(n.owner,null);
      assert.match(n.at,/Z$/);
    }
  };
  return {...f,gate,journal,turns,waits,reports,busy,drain,run,safe};
}

for (const kind of ["child","notification","reserve race"]) test(kind+" holds before admission, then sends once across replay",async t=>{
  const h=scenario(t,{wake:(n,f,drain)=>{ if(n===2)drain(); }});
  if (kind==="reserve race") {
    const real=h.gate.reserve;
    let first=true;
    h.gate.reserve=(...args)=>{if(first){h.busy();first=false;} return real(...args);};
  } else if (kind==="notification") h.busy(parent,null);
  else h.busy();
  const done=await h.run();
  assert.equal(done.value,"answer");
  assert.deepEqual(h.waits,[60000,120000]);
  assert.equal(h.reports.length,1,"identical holds should not flood Reports");
  const report=h.reports[0];
  assert.equal(report.level,"warn");
  for (const id of [kind==="notification"?parent:child,"other-run","fix-one","busy"])
    assert.ok(report.text.includes(id),id);
  assert.match(report.text, /subagent|without user input/i);
  assert.equal(h.read().active.length,0);
  assert.equal(h.read().calls.length,1);
  const original=[...h.journal];
  assert.deepEqual(await h.run(),done);
  assert.deepEqual([...h.journal],original);
  assert.deepEqual(h.turns,["new-work"]);
  h.safe();
});
for (const kind of ["unknown","unmatched","unsafe","disarmed","permission","undisclosed"]) test("refuse "+kind+" with safe report and stable reason",async t=>{
  const h=scenario(t);
  const expected={
    unknown:/not linked/, unmatched:/without a matching spent permit/,
    unsafe:/Unsafe worker settings/, disarmed:/budget closed/i,
    permission:/permission/i, undisclosed:/reservation/i,
  }[kind];
  if(kind==="unknown") h.busy(child,secret,false);
  if(kind==="unmatched") h.busy(parent);
  if(kind==="unsafe") h.write(h.config,{autoResumeLimitedThreads:true});
  if(kind==="disarmed") h.gate.setArmed(false);
  if(kind==="permission"||kind==="undisclosed") h.gate.reserve=()=>{throw Object.assign(Error(secret),kind==="permission"?{code:"EACCES"}:{})};
  const check=async()=>{
    await assert.rejects(h.run(),error=>{
      assert.match(error.message,expected);
      assert.doesNotMatch(error.message,/untrusted private/);
      assert.equal(h.reports.length,1);
      const note=h.reports[0];
      assert.equal(note.level,"failed");
      assert.equal(note.text,error.message);
      if(kind==="unknown")assert.ok(note.text.includes(child));
      if(kind==="unmatched")for(const id of [parent,"other-run","fix-one","busy"])assert.ok(note.text.includes(id));
      return true;
    });
  };
  await check();
  await check();
  assert.deepEqual(h.turns,[]);
  assert.equal(h.read().calls.length,0);
  assert.ok([...h.journal].some(([name,v])=>name.startsWith("budget/") && expected.test(JSON.stringify(v))));
  h.safe();
});

test("a verified child does not conceal an unsafe setting or an expired deadline",async t=>{
  for(const disarm of [true,false]){
    const h=scenario(t,{wake:(_n,f)=>{if(disarm)f.gate.setArmed(false);else f.tick(3);}});
    h.busy();
    const run=()=>h.run({notAfter:100003000});
    if(disarm)await assert.rejects(run(),/budget closed/i);
    else assert.equal((await run()).expired,true);
    assert.deepEqual(h.waits,[3000]);
    assert.deepEqual(h.turns,[]);
    h.safe();
  }
});
test("transient reservation failure retries before an attempt, never after it",async t=>{
  const h=scenario(t,{wake:()=>{}});
  const real=h.gate.reserve;
  let once=true;
  h.gate.reserve=(...args)=>{
    if(once){once=false;throw Object.assign(Error("database is locked"),{code:"ERR_SQLITE_ERROR",errcode:5});}
    return real(...args);
  };
  assert.equal((await h.run()).value,"answer");
  assert.deepEqual(h.turns,["new-work"]);
  assert.deepEqual(h.waits,[60000]);
  assert.equal(h.read().calls.length,1);
  h.safe();
});
test("a bookkeeping error that names a network failure must not resend a model turn",async t=>{
  const h=scenario(t);
  h.gate.finish=()=>{throw Error("connection reset "+secret)};
  await assert.rejects(h.run(),/receipt/i);
  assert.equal(h.reports.length,1);
  assert.equal(h.reports[0].level,"failed");
  assert.deepEqual(h.turns,["new-work"]);
  assert.equal(h.read().active.length,1);
  h.safe();
});

for (const at of ["budget/readiness/1/", "budget/admit/"]) test("interrupt after " + at + " never resends an unspent reservation", async t => {
  const h=scenario(t,{afterStep(name){
    if (name===at+"new-work") throw Error("synthetic process exit");
  }});
  await assert.rejects(h.run(), /synthetic process exit/);
  const original=h.read();
  assert.equal(original.active.length,1);
  assert.equal(original.active[0].spent,false);
  for (let i=0;i<2;i++) await assert.rejects(h.run(), /Interrupted model admission/);
  assert.deepEqual(h.read(),original);
  assert.deepEqual(h.turns,[]);
  assert.equal(h.reports.length,1);
  const receipt=JSON.parse(h.journal.get("budget/admit/new-work"));
  assert.equal(receipt.token,original.active[0].token);
  h.safe();
});

test("a stopped worker reason wins over an otherwise valid waiting descendant",async t=>{
  const h=scenario(t);
  h.busy();
  h.secondary.exec("INSERT INTO scheduled_tasks VALUES(1)");
  await assert.rejects(h.run(), /scheduled task/i);
  assert.deepEqual(h.waits,[]);
  assert.deepEqual(h.turns,[]);
  assert.equal(h.reports.length,1);
  assert.match(h.reports[0].text,/scheduled task/i);
  h.safe();
});

test("a failed reservation is rechecked even when the child already finished",async t=>{
  const h=scenario(t,{wake:()=>{}});
  const real=h.gate.reserve;
  let once=true;
  h.gate.reserve=(...args)=>{
    if(!once) return real(...args);
    once=false;
    h.busy();
    try { return real(...args); } finally { h.drain(); }
  };
  assert.equal((await h.run()).value,"answer");
  assert.match(h.journal.get("budget/readiness/1/new-work"),/activity changed/);
  assert.deepEqual(h.waits,[60000]);
  assert.deepEqual(h.turns,["new-work"]);
  h.safe();
});

test("a worker that goes offline between probes is allowed to recover",async t=>{
  const h=scenario(t,{wake:()=>{}});
  const real=h.gate.reserve;
  let once=true;
  h.gate.reserve=(...args)=>{
    if (!once) return real(...args);
    once=false;
    throw Object.assign(Error(secret),{code:"ESRCH"});
  };
  assert.equal((await h.run()).value,"answer");
  assert.match(h.journal.get("budget/readiness/1/new-work"),/went offline/);
  assert.deepEqual(h.waits,[60000]);
  assert.deepEqual(h.turns,["new-work"]);
  h.safe();
});

for (const hold of ["offline relay", "a different turn"]) test("a hold separated by "+hold+" reports each peer only once",async t=>{
  let online=true;
  const h=scenario(t,{
    gate:f=>budget(f.root,()=>100000,async()=>online,()=>true,async()=>({ready:true})),
    wake:(n,f,drain)=>{
      if(n===3)return drain();
      if(hold==="offline relay") online=n!==1;
      else {
        const turn=n===1?"another":"busy";
        f.secondary.prepare("UPDATE orchestration_v2_projection_runs SET run_id=?").run(turn);
        f.secondary.prepare("UPDATE orchestration_v2_projection_turn_items SET run_id=?").run(turn);
      }
    },
  });
  h.busy();
  assert.equal((await h.run()).value,"answer");
  assert.deepEqual(h.waits,[60000,120000,240000]);
  assert.equal(h.reports.length,hold==="offline relay"?1:2);
  assert.equal(new Set(h.reports.map(x=>x.text)).size,h.reports.length);
  assert.ok(h.reports[0].text.includes("turn busy"));
  if(hold==="a different turn")assert.ok(h.reports[1].text.includes("turn another"));
  const before=[...h.journal];
  assert.equal((await h.run()).value,"answer");
  assert.deepEqual([...h.journal],before);
  assert.deepEqual(h.turns,["new-work"]);
  h.safe();
});

for (const required of [true,false]) test("a refusal after reservation records an unspent permit without a second attempt, required="+required,async t=>{
  const h=scenario(t,{reject:true,required});
  for (let i=0;i<2;i++) {
    if(required) await assert.rejects(h.run(),err=>{
      assert.match(err.message,/unspent/);
      assert.equal(err.message,h.reports[0].text);
      return true;
    });
    else assert.deepEqual(await h.run(),{outcome:"failed",reason:"relay refused"});
    assert.equal(h.reports.length,1);
    assert.equal(h.reports[0].level,"failed");
    assert.match(h.reports[0].text,/unspent/);
    assert.deepEqual(h.turns,[]);
    assert.deepEqual(h.waits,[]);
    assert.equal(h.read().active.length,0);
    assert.equal(h.read().calls.length,1);
    h.safe();
  }
});
