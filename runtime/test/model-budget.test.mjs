import test from "node:test";
import assert from "node:assert/strict";
import { budget, initialLedger, guardedAgent, beforeThreadCommand } from "../lib/model-budget-v1.ts";
import { authorize } from "../support/worker/relay.mjs";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Schema, Stop, Duration } from "./support/mock.mjs";
import { workerFixture as fixture } from "./support/worker.mjs";
Object.assign(globalThis, { Effect, Option, Schema, Duration });
const { DRONE_RUN } = await import("../lib/drone1.ts"); // its schemas need the globals
const launch = "t3_thread_launch";
const packet = (name, args) => ({jsonrpc:"2.0",method:"tools/call",params:{name,arguments:args}});
test("missing and damaged state, unsupported choices and owner sends never dispatch", t => {
  const f = fixture(t);
  assert.throws(() => f.gate.reserve("agent",f.task));
  for (const bad of [null, {}, {armed:true,active:null,calls:[100001]}]) {
    f.write(f.state,bad);
    assert.throws(() => f.gate.reserve("agent",f.task));
  }
  for (const options of [{thread:{threadId:"local"}},{model:{instanceId:"other",model:"m"}},{environment:f.peer},{issue:{}},{notAfter:NaN}]) {
    f.arm();
    assert.throws(()=>f.gate.reserve("work",{...f.task,...options}));
    assert.equal(f.read().active.length,0);
  }
  for (const action of ["start","send"]) assert.throws(()=>beforeThreadCommand(["thread",action]),/disabled/);
  beforeThreadCommand(["thread","show"]);
  assert.throws(()=>authorize(packet("t3_project_create",{}), f.gate));
  assert.doesNotThrow(()=>authorize(packet("t3_thread_read",{}), f.gate));
});
test("weekly-only Codex is independent of low Claude and the primary's recovery preference", t => {
  const f=fixture(t);
  for (const row of [null,[5,100001,100000],[80,100001,99000],[92,100000,100000],["90",200000,100000]]) {
    f.arm();
    f.write(f.quota,{data:{Claude:{...f.windows,"5h":row}, Codex:{weekly:f.windows.weekly}}});
    const result=f.gate.reserve("agent",{...f.task,model:{instanceId:"claudeAgent",model:"haiku"}});
    assert.ok(result.blocked);
    assert.deepEqual(f.read().calls,[]);
    assert.equal(f.read().armed,true);
    assert.ok(f.gate.reserve("another",f.task).token);
  }
  f.arm();
  const a=f.gate.reserve("agent",f.task);
  const args=f.admit(a);
  f.gate.consume(launch,args);
  f.gate.finish(a.token,true);
  assert.deepEqual(f.read(),{...initialLedger([100000]),armed:true});
});
test("recovery, worker identity, primary link, expiry and telemetry are rechecked at handoff", t=>{
  for (const mutate of [
    f=>f.write(f.config,{autoResumeLimitedThreads:true}), f=>f.write(f.config,{}),
    f=>f.write(f.config,{autoResumeLimitedThreads:false,workflowsEnabled:true}),
    f=>f.write(f.config,{autoResumeLimitedThreads:false,fallbackModelSelection:{}}),
    f=>f.write("workflow-worker/userdata/environment-id","another"),
    f=>f.primary.exec("UPDATE peer_environment_links SET access='full-access'"),
    f=>f.primary.exec("UPDATE peer_environment_links SET fenced=0"),
    f=>f.primary.exec("UPDATE peer_environment_links SET urls_json='[\"http://127.0.0.1:31670\"]'"),
    f=>f.primary.exec("UPDATE peer_environment_links SET expires_at='2000-12-01'"),
    f=>f.write(f.config,{autoResumeLimitedThreads:false,idleCompaction:"onReturn"}),
    f=>f.write(f.config,{autoResumeLimitedThreads:false,idleCompaction:"off",snoozeLimitedThreads:true}),
    f=>f.write(f.config,{autoResumeLimitedThreads:false,idleCompaction:"off",providerInstances:{codex:{config:{idleCompaction:"beforeCacheExpires"}}}}),
    f=>f.secondary.exec("INSERT INTO scheduled_tasks VALUES(1)"),
    f=>f.secondary.exec("INSERT INTO orchestration_v2_projection_run_attempts(status) VALUES('queued')"),
    f=>f.secondary.exec("INSERT INTO orchestration_v2_effect_outbox(effect_type,status) VALUES('provider-turn.start','pending')"),
    f=>f.secondary.exec("DELETE FROM projection_projects"),
    f=>f.tick(181),f=>f.write(f.quota,{data:{}}),
    f=>f.write(f.quota,{data:{Codex:{...f.windows,"5h":[0,100300,100000]}}}),
  ]) {
    const f=fixture(t); f.arm();
    const a=f.gate.reserve("job",f.task),args=f.admit(a);
    mutate(f);
    assert.throws(()=>f.gate.consume(launch,args));
    assert.equal(f.read().active[0].spent,false);
    assert.throws(()=>f.gate.finish(a.token,true));
  }
});
test("relay spends exactly one permit for the run, peer, step, brief, project and provider",t=>{
  const f=fixture(t); f.arm();
  const a=f.gate.reserve("draft",f.task);
  const args=f.admit(a);
  for (const wrong of [{clientRequestId:"workflow:other"},{message:args.message+"Again"},{projectId:"unapproved"},
    {workflowRun:{...args.workflowRun,step:"another"}},{runtimeMode:"full-access"},{modelSelection:{instanceId:"claudeAgent",model:"other"}}])
    assert.throws(()=>authorize(packet(launch,{...args,...wrong}),f.gate));
  authorize(packet(launch,args),f.gate);
  assert.equal(f.read().active[0].spent,true);
  for (const command of [launch,"t3_thread_send"]) assert.throws(()=>authorize(packet(command,args),f.gate));
  assert.throws(()=>f.gate.finish("stale",true));
  f.gate.finish(a.token,true);
  assert.throws(()=>authorize(packet(launch,args),f.gate));
});
test("the manual quota decision requires a matching failure and new telemetry even before reset",t=>{
  const f=fixture(t); f.arm();
  const a=f.gate.reserve("one",f.task),args=f.admit(a);
  f.gate.consume(launch,args);
  f.failTurn(a,args);
  const evidence=f.gate.finish(a.token,false);
  assert.equal(evidence.turn,"turn-a");
  assert.ok(f.gate.reserve("two",f.task).blocked);
  assert.throws(()=>f.gate.reserve("two",f.task,"unrelated"));
  assert.equal(f.gate.reserve("two",f.task,a.token).blocked,a.token);
  f.tick(1);
  f.windows.weekly[2]++;
  f.publish();
  const b=f.gate.reserve("two",f.task,a.token);
  assert.ok(b.token && b.token !== a.token);
  assert.deepEqual(f.read().calls,[100000,100001]);
});
test("missing, ambiguous and superseded failures cannot unlock a retry", t=>{
  for (const mode of ["missing","later","superseded","other","auto"]) {
    const f=fixture(t); f.arm();
    const a=f.gate.reserve("one",f.task),args=f.admit(a);
    f.gate.consume(launch,args);
    if (mode!=="missing") f.failTurn(a,args,mode==="other"?"aborted":"usage_limit");
    if (mode==="auto") f.secondary.exec("UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.limitRecovery.autoResume',1)");
    if (mode==="superseded") f.secondary.exec("UPDATE orchestration_v2_projection_turn_items SET payload_json='{}' WHERE type='user_message'");
    const failure=f.gate.finish(a.token,false);
    assert.equal(!!failure,mode==="later");
    if(mode==="later") f.secondary.exec("INSERT INTO orchestration_v2_projection_runs VALUES('next','worker-a',2,'running',NULL)");
    assert.throws(()=>f.gate.reserve("two",f.task,a.token));
    assert.equal((f.read().active[0] ?? f.read().blocked[0].failure).spent,true);
  }
});
test("continuations target only the matching run's latest idle worker transcript", t=>{
  const f=fixture(t);f.arm();
  const a=f.gate.reserve("one",f.task),args=f.admit(a);
  f.gate.consume(launch,args);
  f.failTurn(a,args);
  f.secondary.exec("UPDATE orchestration_v2_projection_runs SET status='completed'");
  f.primary.exec("UPDATE workflow_steps SET status='completed' WHERE kind='agent'");
  f.gate.finish(a.token,true);
  const options={brief:f.task.brief,thread:{threadId:"worker-a",environment:f.peer}};
  const b=f.gate.reserve("follow",options);
  const next=f.admit(b);
  assert.throws(()=>f.gate.consume("t3_thread_send",{...next,threadId:"other"}));
  f.gate.consume("t3_thread_send",next);
  f.gate.finish(b.token,true);
  const c=f.gate.reserve("another",options);
  const wrongRun=f.admit(c,"run-b");
  assert.throws(()=>f.gate.consume("t3_thread_send",wrongRun));
});

function harness(f, opts={}) {
  const journal=new Map(), turns=[],briefs=[], decisions=[];
  const host={
    step:(name,_,action)=>Effect.promise(async()=>{
      if (name.startsWith("budget/readiness/")) opts.enter?.();
      if (!journal.has(name)) journal.set(name,await action.run());
      return journal.get(name);
    }),
    within:()=>assert.fail("Unexpected shared model pool"),
    sleep:(name,d)=>Effect.sync(()=>{
      assert.ok(opts.wake,"no unplanned retry");
      opts.wake(name,d.ms);
    }),
    ask:(name,data)=>Effect.sync(()=>{
      decisions.push(name);
      return {_tag:"Some",value:{choice:opts.answer?.(data)??data.choices[0]}};
    }),
    stop:reason=>Effect.sync(()=>{throw new Stop("stop",reason);}),
    agent:{try:(name,options)=>Effect.sync(()=>{
      const a=JSON.parse(journal.get("budget/admit/"+name));
      assert.equal(options.runtimeMode,"auto");
      assert.ok(!("fallback" in options || "fallbackUnsentOnly" in options),"T3 never sees the fallback choice");
      assert.equal(options.environment,f.peer);
      const args=f.admit(a);
      assert.equal(options.brief,args.message);
      f.gate.consume(launch,args);
      turns.push(name); briefs.push(options.brief);
      if (opts.failFirst && turns.length===1) {
        f.failTurn(a,args,opts.failure);
        return {outcome:"failed",reason:"lost"};
      }
      return {outcome:"done",value:"answer",thread:{threadId:"worker-a",environment:f.peer}};
    })},
  };
  return {host,agent:guardedAgent(host,f.gate,opts.status),journal,turns,briefs,decisions};
}
test("a completed receipt can replay, and an interrupted unspent reservation can never be sent itself",async t=>{
  const f=fixture(t);f.arm();
  const h=harness(f);
  const result=await h.agent("first",f.task).run();
  assert.equal(result.value,"answer");
  assert.deepEqual(await h.agent("first",f.task).run(),result);
  const a=f.gate.reserve("saved",f.task);
  h.journal.set("budget/readiness/1/saved",JSON.stringify({kind:"reserved",token:a.token}));
  h.journal.set("budget/admit/saved",JSON.stringify(a));
  assert.equal((await h.agent.try("saved",f.task).run()).outcome,"done");
  assert.deepEqual(h.turns,["first","saved/admission-retry-1"]);
  assert.equal(JSON.parse(h.journal.get("budget/finish/saved")).token,a.token);
  assert.deepEqual(f.read().active,[]);
});
test("the guard needs a fresh manual decision for each blocked attempt and never holds the pool while waiting",async t=>{
  const f=fixture(t);f.arm();
  const h=harness(f,{failFirst:true,answer:data=>{
    f.tick(2); f.windows.weekly[2]+=2; f.publish(); return data.choices[1];
  }});
  assert.equal((await h.agent.try("one",f.task).run()).outcome,"done");
  assert.deepEqual(h.turns,["one","one/quota-resume-1"]);
  assert.deepEqual(h.decisions,["budget/recovery/one"]);
  assert.equal(f.read().calls.length,2);
});
for (const allow of [false,true]) test("quota stop is passive under "+(allow?"default Keep stopped":"non-repeatable step policy"),async t=>{
  const f=fixture(t);f.arm();
  const h=harness(f,{failFirst:true});
  await assert.rejects(h.agent.try("one",{...f.task,quotaRecovery:allow}).run(),/Stopped|Usage limit/);
  assert.deepEqual(h.turns,["one"]);
  assert.equal(h.decisions.length,allow?1:0);
  assert.equal(f.read().armed,true);
  assert.equal(f.read().blocked.length,1);
});

test("worker starts after the host and a weekend-old healthy reading refreshes before the first reservation",async t=>{
  const f=fixture(t);
  const runtime="workflow-worker/userdata/server-runtime.json";
  const saved=readFileSync(join(f.root,runtime),"utf8");
  unlinkSync(join(f.root,runtime));
  f.arm();
  f.tick(3*86400);
  const delays=[];
  const h=harness(f,{wake:(name,ms)=>{
    assert.deepEqual(f.read(),{...initialLedger(),armed:true});
    assert.equal(h.turns.length,0);
    delays.push(ms/60000);
    if(delays.length===1) f.write(runtime,saved);
    else if(delays.length===2) {
      f.windows.weekly=[90,500000,100000+3*86400];
      f.publish();
    } else assert.fail("unexpected additional wait " + name);
  }});
  assert.equal((await h.agent("late",f.task).run()).value,"answer");
  assert.deepEqual(delays,[1,2]);
  assert.deepEqual(h.turns,["late"]);
  assert.deepEqual(h.decisions,[]);
  assert.equal(f.read().calls.length,1);
});

test("disarming and expiring a meeting while its worker is down prevent a delayed turn",async t=>{
  for (const reason of ["expired","disarmed"]) {
    const f=fixture(t);
    f.arm();
    unlinkSync(join(f.root,"workflow-worker/userdata/server-runtime.json"));
    let waits=0;
    const h=harness(f,{wake:(_name,ms)=>{
      assert.equal(++waits,1);
      assert.equal(ms,25000);
      if(reason==="expired") f.tick(25);
      else f.gate.setArmed(false);
    }});
    const work = () => h.agent.try("sheet",{...f.task,notAfter:100025000}).run();
    if (reason === "disarmed") await assert.rejects(work(),/budget closed/i);
    else {
      const result = await work();
      assert.equal(result.outcome, "failed");
      assert.equal(result.expired, true);
      assert.match(result.reason, /expired/);
    }
    assert.equal(waits,1);
    assert.deepEqual(h.turns,[]);
    assert.deepEqual(f.read(),{...initialLedger(),armed:reason==="expired"});
  }
});

test("no connection wait bypasses an actual quota limit, an unsafe profile or a lost handoff",async t=>{
  for (const reason of ["low","unsafe","spent permit"]) {
    const f=fixture(t);
    f.arm();
    const h=harness(f);
    if(reason==="low") {
      f.windows.weekly=[5,101000,99000]; f.publish();
    } else if (reason==="unsafe") {
      f.write(f.config,{autoResumeLimitedThreads:true});
      unlinkSync(join(f.root,"workflow-worker/userdata/server-runtime.json"));
    } else {
      const permit=f.gate.reserve("x",f.task);
      h.journal.set("budget/readiness/1/x",JSON.stringify({kind:"reserved",token:permit.token}));
      h.journal.set("budget/admit/x",JSON.stringify(permit));
      f.gate.consume(launch,f.admit(permit));
      unlinkSync(join(f.root,"workflow-worker/userdata/server-runtime.json"));
    }
    await assert.rejects(h.agent.try("x",f.task).run(),/Stopped|budget closed|Interrupted/);
    assert.equal(h.turns.length,0);
    assert.equal(h.decisions.length,reason==="low"?1:0);
  }
});

test("the OS releases a dead process lock without clearing any admission",async t=>{
  const {spawnSync}=await import("node:child_process");
  const {mkdirSync,rmdirSync}=await import("node:fs");
  const f=fixture(t);
  f.arm();
  const file=join(f.root,"workflow-safety","budget-mutex.sqlite");
  const child=spawnSync(process.execPath,["--input-type=module","-e",[
    'import {DatabaseSync} from "node:sqlite"',
    'const db=new DatabaseSync(process.argv[1])',
    'db.exec("BEGIN IMMEDIATE")',
    'process.kill(process.pid,"SIGKILL")'
  ].join(";"),file]);
  assert.equal(child.signal,"SIGKILL");
  for (const name of ["install.lock","lock"]) {
    const path=join(f.root,"workflow-safety",name);
    mkdirSync(path);
    assert.throws(()=>f.gate.reserve("x",f.task),/in progress/);
    rmdirSync(path);
  }
  const permit=f.gate.reserve("once",f.task);
  const second=budget(f.root,()=>100000).reserve("second",f.task);
  assert.equal(f.read().active[1].token,second.token);
  assert.equal(f.read().active[0].token,permit.token);
  assert.deepEqual(f.read().calls,[100000,100000]);
});

test("a listening probe waits for the local relay without sending a request",async t=>{
  const {createServer}=await import("node:net");
  const {once}=await import("node:events");
  const {listening,workerStarting}=await import("../lib/worker-v1.ts");
  const f=fixture(t);
  const bytes=[];
  const server=createServer(client=>client.on("data",chunk=>bytes.push(...chunk)));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const {port}=server.address();
  try {
    assert.equal(await listening(port),true);
  } finally { await new Promise(resolve=>server.close(resolve)); }
  assert.equal(bytes.length,0);
  assert.equal(await listening(port),false);
  assert.equal(await workerStarting(f.root,async p=>{ assert.equal(p,31671);return false; }),true);
  assert.equal(await workerStarting(f.root,async()=>true),false);
});

test("the worker can be up before networking and never consumes quota while offline",async t=>{
  const {hasNetwork}=await import("../lib/network-v1.ts");
  const nic=(address,internal=false)=>({internal,address});
  assert.equal(hasNetwork({lo:[nic("127.0.0.1",true)],en0:[nic("169.254.0.8"),nic("fe80::a")]}),false);
  assert.equal(hasNetwork({en0:[nic("192.0.2.1")]}),true);
  assert.equal(hasNetwork({en0:[nic("2001:db8::1")]}),true);
  const f=fixture(t);
  f.arm();
  let ready=false;
  const gate=budget(f.root,()=>100000,async()=>true,()=>ready,async()=>({ready:true}));
  const delays=[];
  const h=harness({...f,gate},{wake:(_name,ms)=>{
    assert.deepEqual(f.read(),{...initialLedger(),armed:true});
    assert.equal(h.turns.length,0);
    delays.push(ms);
    ready=true;
  }});
  await h.agent("launch",f.task).run();
  assert.deepEqual(delays,[60000]);
  assert.deepEqual(h.turns,["launch"]);
});

test("an interrupted workflow can span a weekend before the first admission without spending a permit or disarming",async t=>{
  for (const kind of ["expired","worker","quota","network"]) {
    const f=fixture(t);
    f.arm();
    const runtime="workflow-worker/userdata/server-runtime.json";
    const saved=readFileSync(join(f.root,runtime),"utf8");
    let online=true, entries=0, waits=0;
    const gate=budget(f.root,()=>100000+(entries ? 3*86400 : 0),async()=>true,()=>online,async()=>({ready:true}));
    const refresh=()=>{
      f.windows.weekly=[90,500000,100000+3*86400];
      f.publish();
    };
    const h=harness({...f,gate},{
      enter:()=>{
        if (++entries!==1) return;
        if(kind==="network") online=false;
        if(kind==="worker") unlinkSync(join(f.root,runtime));
        if(kind!=="quota") refresh();
      },
      wake:(_,ms)=>{
        assert.equal(ms,60000);
        assert.equal(++waits,1);
        assert.deepEqual(f.read(),{...initialLedger(),armed:true});
        if(kind==="worker") f.write(runtime,saved);
        if(kind==="quota") refresh();
        online=true;
      },
    });
    if(kind==="expired") {
      await assert.rejects(h.agent("todo",{...f.task,notAfter:100025000}).run(),/expired/i);
      assert.equal(waits,0);
      assert.deepEqual(f.read(),{...initialLedger(),armed:true});
      assert.deepEqual(h.turns,[]);
    } else {
      assert.equal((await h.agent("todo",f.task).run()).value,"answer");
      assert.equal(waits,1);
      assert.deepEqual(h.turns,["todo"]);
      assert.equal(f.read().calls.length,1);
    }
    assert.deepEqual(h.decisions,[]);
  }
});

test("expiry after a journaled worker wait preserves the ledger and returns the optional outcome on replay", async t => {
  const f=fixture(t); f.arm();
  const h=harness(f,{wake:()=>{}});
  h.journal.set("budget/readiness/1/late",JSON.stringify({kind:"wait",delay:5000,reason:"Offline."}));
  const work=()=>h.agent.try("late",{...f.task,notAfter:100000000}).run();
  const result=await work();
  assert.equal(result.outcome,"failed");
  assert.equal(result.expired,true);
  assert.deepEqual(f.read(),{...initialLedger(),armed:true});
  assert.deepEqual(await work(),result);
  assert.deepEqual(h.turns,[]);
  assert.deepEqual(h.decisions,[]);
  assert.equal((await h.agent("fresh",f.task).run()).value,"answer");
  assert.deepEqual(h.turns,["fresh"]);
});

test("a late manual decision does not dispatch, spend a second slot or clear a real quota stop", async t => {
  const f=fixture(t); f.arm();
  let stopped;
  const h=harness(f,{failFirst:true,answer:data=>{
    stopped=f.read();
    f.tick(25);
    f.windows.weekly[2]+=25; f.publish();
    return data.choices[1];
  }});
  const result=await h.agent.try("one",{...f.task,notAfter:100025000}).run();
  assert.equal(result.expired,true);
  assert.equal(stopped.blocked.length,1);
  assert.deepEqual(f.read(),stopped);
  assert.deepEqual(h.turns,["one"]);
  assert.deepEqual(h.decisions,["budget/recovery/one"]);
});

test("late optional evidence remains reportable with no budget or with an unrelated live lease",async t=>{
  const f=fixture(t);
  const h=harness(f);
  const task={...f.task,notAfter:100000000};
  assert.equal((await h.agent.try("absent",task).run()).expired,true);
  f.arm();
  f.gate.reserve("other",f.task);
  const previous=f.read();
  assert.equal((await h.agent.try("occupied",task).run()).expired,true);
  assert.deepEqual(f.read(),previous);
  assert.deepEqual(h.turns,[]);
  assert.deepEqual(h.decisions,[]);
});

test("a stale worker PID reused by another user waits for a new worker without closing admission",async t=>{
  const f=fixture(t); f.arm();
  const original=process.kill;
  let reused=true;
  t.mock.method(process,"kill",(pid,signal)=>{
    if(reused && pid===process.pid && signal===0) throw Object.assign(Error("old pid"),{code:"EPERM"});
    return original(pid,signal);
  });
  const h=harness(f,{wake:()=>{
    assert.equal(reused,true);
    assert.deepEqual(f.read(),{...initialLedger(),armed:true});
    reused=false;
  }});
  assert.equal((await h.agent("queued",f.task).run()).value,"answer");
  assert.deepEqual(h.turns,["queued"]);
  assert.equal(f.read().calls.length,1);
});

test("one approved quota resume can wait for the worker and still honors disarm",async t=>{
  for (const disarm of [false,true]) {
    const f=fixture(t); f.arm();
    const runtime="workflow-worker/userdata/server-runtime.json";
    const saved=readFileSync(join(f.root,runtime),"utf8");
    let waited=false;
    const h=harness(f,{failFirst:true,answer:data=>{
      unlinkSync(join(f.root,runtime));
      return data.choices[1];
    },wake:name=>{
      assert.match(name,/quota-resume-1/);
      assert.equal(waited,false);
      waited=true;
      assert.equal(f.read().blocked.length,1);
      assert.equal(f.read().calls.length,1);
      if(disarm) { f.gate.setArmed(false); assert.deepEqual(f.read().blocked,[]); }
      f.write(runtime,saved);
      f.tick(60); f.windows.weekly[2]+=60; f.publish();
    }});
    const result=h.agent.try("one",f.task).run();
    if(disarm) await assert.rejects(result,/budget closed/i);
    else assert.equal((await result).outcome,"done");
    assert.equal(waited,true);
    assert.deepEqual(h.turns,disarm?["one"]:["one","one/quota-resume-1"]);
    assert.deepEqual(h.decisions,["budget/recovery/one"]);
  }
});

test("CPU or memory pressure waits before reservation without tying up other work",async t=>{
  const f=fixture(t); f.arm();
  const events=[];
  const gate=budget(f.root,()=>100000,async()=>true,()=>true,async()=>{
    events.push("sample");
    if (events.length===1) throw Error("unavailable");
    return {ready:events.length>=5};
  });
  const h=harness({...f,gate},{wake:(_,ms)=>{
    events.push("wait");
    assert.equal(ms,30000);
    assert.deepEqual(f.read(),{...initialLedger(),armed:true});
    assert.deepEqual(h.turns,[]);
    assert.deepEqual(h.decisions,[]);
  }});
  const run=()=>h.agent.try("held",f.task).run();
  assert.equal((await run()).outcome,"done");
  assert.deepEqual(events,["sample","wait","sample","wait","sample"]);
  assert.deepEqual(h.turns,["held"]);
  assert.equal(f.read().calls.length,1);
});
test("machine wait respects a deadline, revocation and changed quota", async t=>{
  for (const reason of ["deadline","disarm","quota"]) {
    const f=fixture(t); f.arm();
    let now=100000;
    const gate=budget(f.root,()=>now,async()=>true,()=>true,async()=>({ready:false}));
    let waits=0;
    const h=harness({...f,gate},{wake:(_,ms)=>{
      assert.equal(++waits,1);
      assert.equal(ms,1800);
      if (reason==="deadline") now+=1.8;
      if (reason==="disarm") gate.setArmed(false);
      if (reason==="quota") { f.windows.weekly[0]=0; f.publish(); }
    }});
    const result=h.agent.try("due",{...f.task,notAfter:100001800}).run();
    if (reason==="deadline") assert.equal((await result).expired,true);
    else await assert.rejects(result,/budget closed|Stopped/);
    assert.equal(waits,1);
    assert.equal(h.decisions.length,reason==="quota"?1:0);
    assert.deepEqual(h.turns,[]);
    assert.equal(f.read().calls.length,0);
  }
});

test("a saved worker wait cannot authorize a turn after pressure rose during a restart", async t=>{
  const f=fixture(t); f.arm();
  let checks=0;
  const gate=budget(f.root,()=>100000,async()=>true,()=>true,async()=>{
    assert.deepEqual(f.read().calls,[]);
    return {ready:++checks>1};
  });
  const h=harness({...f,gate},{wake:()=>{}});
  h.journal.set("budget/readiness/1/held",JSON.stringify({kind:"wait",delay:5000,reason:"Offline."}));
  assert.equal((await h.agent.try("held",f.task).run()).outcome,"done");
  assert.equal(checks,2);
  assert.deepEqual(h.turns,["held"]);
  await h.agent.try("held",f.task).run();
  assert.equal(checks,2);
  assert.equal(f.read().calls.length,1);
});

test("repairing invalid admission between readiness and reserve cannot skip a load check",async t=>{
  const f=fixture(t);
  f.arm();
  f.windows.weekly[0]=0; f.publish();
  let samples=0;
  const gate=budget(f.root,()=>100000,async()=>true,()=>true,async()=>{
    samples++;
    return {ready:true};
  });
  const h=harness({...f,gate:{...gate,reserve(...args){
    f.windows.weekly[0]=95; f.publish();
    return gate.reserve(...args);
  }}},{wake(){
    assert.equal(samples,0);
    assert.deepEqual(f.read().calls,[]);
    assert.deepEqual(h.turns,[]);
  }});
  assert.equal((await h.agent.try("changed",f.task).run()).value,"answer");
  assert.match(h.journal.get("budget/readiness/1/changed"), /Rechecking machine load/);
  assert.equal(samples,1);
  assert.deepEqual(h.turns,["changed"]);
});

test("a permit issued above five percent cannot be spent at the reserve",t=>{
  const f=fixture(t);
  f.arm();
  f.windows.weekly[0]=5.001; f.publish();
  const a=f.gate.reserve("job",f.task);
  assert.ok(a.token);
  const args=f.admit(a);
  f.windows.weekly[0]=5; f.publish();
  assert.throws(()=>f.gate.consume(launch,args),/Low, expired or stale Codex/);
  assert.equal(f.read().active[0].spent,false);
});

test("a transient worker readiness failure waits without a permit and then samples again",async t=>{
  for (const problem of [Object.assign(Error("connection reset"),{code:"ECONNRESET"}),Error("database is locked")]) {
    const f=fixture(t);
    f.arm();
    let probes=0, measured=0, waits=0;
    const gate=budget(f.root,()=>100000,async()=>{
      if(++probes===1)throw problem;
      return true;
    },()=>true,async()=>{measured++;return {ready:true}});
    const h=harness({...f,gate},{wake:(_,ms)=>{
      assert.equal(++waits,1);
      assert.equal(ms,60000);
      assert.equal(f.read().active.length,0);
      assert.equal(f.read().calls.length,0);
    }});
    assert.equal((await h.agent.try("resume",f.task).run()).outcome,"done");
    assert.equal(measured,1);
    assert.deepEqual(h.turns,["resume"]);
    assert.equal(waits,1);
  }
});

test("readiness waits keep the task and restore it before admission without an extra dispatch",async t=>{
  const {createStatus}=await import("../lib/status1.ts");
  const f=fixture(t);
  f.arm();
  const status=createStatus("Build");
  let remaining=2;
  const real=f.gate.startupDelay;
  f.gate.startupDelay=(...args)=>remaining-- > 0 ? {kind:"wait",delay:60000,reason:"Offline."} : real(...args);
  const h=harness(f,{status,wake(){
    const latest=[...h.journal.values()].filter(row=>row?.schema==="t3wf/status").at(-1);
    assert.equal(latest.now,"Waiting for a worker to be ready");
    assert.equal(latest.state,"waiting");
    assert.equal(latest.about,"Build");
    assert.deepEqual(h.turns,[]);
    assert.equal(f.read().active.length,0);
  }});
  const previous=globalThis.T3;
  globalThis.T3=h.host;
  try {
    await status("working","Checking the build").run();
    await h.agent("build",f.task).run();
    const keys=[...h.journal.keys()];
    assert.deepEqual(keys.filter(n=>n.startsWith("status/")),["status/1","status/2","status/3"]);
    assert.equal(h.journal.get("status/3").now,"Checking the build");
    assert.ok(keys.indexOf("status/3")<keys.indexOf("budget/admit/build"));
    assert.deepEqual(h.turns,["build"]);
  } finally {globalThis.T3=previous;}
});
const claudeDrone = f => ({...f.task, ...DRONE_RUN});
for (const quotaRecovery of [undefined,false]) test("a drone refused by Claude quota runs once on Luna without a question, quotaRecovery "+quotaRecovery, async t => {
  const f=fixture(t); f.arm();
  f.write(f.quota,{data:{Claude:{...f.windows,"5h":[3,100300,100000]},Codex:{weekly:f.windows.weekly}}});
  const h=harness(f);
  const run=()=>h.agent.try("sort",{...claudeDrone(f),quotaRecovery}).run();
  assert.equal((await run()).outcome,"done");
  assert.deepEqual(h.turns,["sort/fallback"]);
  assert.equal(JSON.parse(h.journal.get("budget/admit/sort/fallback")).model.model,"gpt-6-luna");
  assert.deepEqual(h.decisions,[]);
  assert.deepEqual([f.read().blocked,f.read().active],[[],[]]);
});
test("a confirmed usage limit during a drone turn moves to Luna once", async t => {
  const f=fixture(t); f.arm();
  const h=harness(f,{failFirst:true});
  assert.equal((await h.agent.try("sort",{...claudeDrone(f),quotaRecovery:false}).run()).outcome,"done");
  assert.deepEqual(h.turns,["sort","sort/fallback"]);
  assert.deepEqual(h.briefs.map(b=>b.split("Work alone.").length-1),[1,1],"the fallback gets the instruction once");
  assert.deepEqual(h.decisions,[]);
  assert.deepEqual(f.read().blocked.map(b=>[b.step,b.provider]),[["sort","claudeAgent"]]);
  assert.deepEqual(f.read().active,[]);
  assert.equal(f.read().failedAt.claudeAgent,100000);
});
test("fallbackUnsentOnly: a start that quota refuses moves to the fallback", async t => {
  const f=fixture(t); f.arm();
  f.write(f.quota,{data:{Claude:{...f.windows,"5h":[3,100300,100000]},Codex:{weekly:f.windows.weekly}}});
  const h=harness(f);
  assert.equal((await h.agent.try("fix",{...claudeDrone(f),fallbackUnsentOnly:true}).run()).outcome,"done");
  assert.deepEqual([h.turns,h.decisions],[["fix/fallback"],[]]);
});
test("fallbackUnsentOnly: a usage limit in the middle asks and never starts the fallback", async t => {
  const f=fixture(t); f.arm();
  const h=harness(f,{failFirst:true});
  await assert.rejects(h.agent.try("fix",{...claudeDrone(f),fallbackUnsentOnly:true}).run(),/Stopped at the quota decision/);
  assert.deepEqual([h.turns,h.decisions],[["fix"],["budget/recovery/fix"]]);
});
for (const refusal of ["quota","relay, then quota"]) for (const last of ["Keep stopped","resume"])
test(`fallbackUnsentOnly: a turn resumed after a limit and refused by ${refusal} asks again, then ${last}`, async t => {
  const f=fixture(t); f.arm();
  let asked=0, at=100000;
  const later=left=>{f.tick(2); at+=2; f.write(f.quota,{data:{Claude:{weekly:[80,160000,at],"5h":[left,100600,at]},Codex:{weekly:[80,160000,at]}}});};
  const bodies=[];
  const h=harness(f,{failFirst:true,answer:data=>{
    bodies.push(data.data.body);
    if (asked++) {later(70); return data.choices[last==="resume" ? 1 : 0];}
    later(refusal==="quota" ? 3 : 70);
    return data.choices[1];
  }});
  const send=h.host.agent.try;
  h.host.agent.try=(name,options)=>refusal!=="quota" && name==="fix/quota-resume-1"
    ? Effect.sync(()=>{h.turns.push(name+" refused"); later(3); return {outcome:"failed",reason:"refused"};}) : send(name,options);
  const run=guardedAgent(h.host,f.gate).try("fix",{...claudeDrone(f),fallbackUnsentOnly:true}).run();
  const [turns,again]=refusal==="quota" ? [["fix"],"fix/quota-resume-1"]
    : [["fix","fix/quota-resume-1 refused"],"fix/quota-resume-1/admission-retry-1"];
  if (last==="resume") {
    assert.equal((await run).outcome,"done");
    turns.push("fix/quota-resume-2");
    assert.equal(JSON.parse(h.journal.get("budget/admit/fix/quota-resume-2")).model.instanceId,"claudeAgent","still the first model");
  } else await assert.rejects(run,/Stopped at the quota decision/);
  assert.deepEqual([h.turns,h.decisions],[turns,["budget/recovery/fix","budget/recovery/"+again]]);
  assert.match(bodies[1],/^Low, expired or stale Claude/);
});
test("an ordinary drone failure never starts a second model", async t => {
  const f=fixture(t); f.arm();
  const h=harness(f,{failFirst:true,failure:"provider_error"});
  assert.equal((await h.agent.try("sort",claudeDrone(f)).run()).outcome,"failed");
  assert.deepEqual(h.turns,["sort"]);
});
test("a limit on both providers asks once about Luna", async t => {
  const f=fixture(t); f.arm();
  f.write(f.quota,{data:{Claude:{...f.windows,"5h":[3,100300,100000]},Codex:{weekly:[2,160000,100000]}}});
  const h=harness(f);
  await assert.rejects(h.agent.try("sort",claudeDrone(f)).run(),/Stopped at the quota decision/);
  assert.deepEqual(h.turns,[]);
  assert.deepEqual(h.decisions,["budget/recovery/sort/fallback"]);
});
test("a relay refusal with an unspent permit does not move a drone to Luna", async t => {
  const f=fixture(t); f.arm();
  const h=harness(f);
  const sent=[];
  h.host.agent.try=name=>Effect.sync(()=>{sent.push(name);return {outcome:"failed",reason:"refused"};});
  h.host.stop=reason=>Effect.sync(()=>{throw new Stop("stop",reason);});
  const agent=guardedAgent(h.host,f.gate);
  assert.equal((await agent.try("sort",claudeDrone(f)).run()).outcome,"failed");
  assert.deepEqual(sent,["sort","sort/admission-retry-1","sort/admission-retry-2"],"retried on the same model only");
  assert.deepEqual(h.decisions,[]);
});
