import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync,mkdtempSync,readFileSync,rmSync,chmodSync,writeFileSync,cpSync,mkdirSync,appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { control,fullStop,restarting,working } from "../support/worker/control.mjs";
import { workerFixture } from "./support/worker.mjs";
import { prepare, enroll, create, privateDir } from "../support/worker/prepare.mjs";
import { createHash } from "node:crypto";
import { registry } from "../lib/retirement-registry.ts";
import { fileURLToPath,pathToFileURL } from "node:url";
import { inventory } from "../audit/check.mjs";

const id="a".repeat(32);
function legacy(t) {
  const f=workerFixture(t);
  f.primary.exec("ALTER TABLE workflow_runs ADD COLUMN workflow; ALTER TABLE workflow_runs ADD COLUMN version; ALTER TABLE workflow_runs ADD COLUMN input_json; "+
    "CREATE TABLE workflow_store(key,value_json);CREATE TABLE workflow_waits(run_id);CREATE TABLE workflow_pool_places(run_id);");
  f.primary.prepare("UPDATE workflow_runs SET run_id=?,workflow='deliver-ticket',version=3,input_json=?").run(id,JSON.stringify({ownerWatch:"external"}));
  f.write("userdata/server-runtime.json",{serverVersion:"0.1.16",pid:process.pid,host:"127.0.0.1"});
  f.write("workflow-safety/legacy.json",{runs:{[id]:"deliver-ticket"},subs:{earlier:[]}});
  return f;
}
test("setup does not touch primary settings or enroll unexpected IDs", t=>{
  const f=legacy(t);
  rmSync(join(f.root,"workflow-worker"),{recursive:true});
  f.write("userdata/settings.json",{workflowsEnabled:true,autoResumeLimitedThreads:true});
  assert.throws(()=>prepare(f.root,41234,41235),/Turn off/);
  const primary={workflowsEnabled:false,autoResumeLimitedThreads:true};
  f.write("userdata/settings.json",primary);

  assert.throws(()=>prepare(f.root,41234,41235),/open runs/);
  assert.equal(existsSync(join(f.root,"workflow-safety/cutover.json")),false);
  f.primary.exec("UPDATE workflow_runs SET ended_at='2026-01-01'");
  assert.throws(()=>prepare(f.root,41234,41235),/registry missing/);
  const digest=createHash("sha256").update(JSON.stringify(["primary",[id]])).digest("hex");
  create(join(f.root,"workflow-safety/cutover.json"),{environment:"primary",ids:[id],digest});
  prepare(f.root,41234,41235);
  prepare(f.root,41234,41235);
  const held=registry(f.root);
  assert.equal(held.held,true);
  assert.ok(held.has(id));
  assert.deepEqual(JSON.parse(readFileSync(join(f.root,"userdata/settings.json"))),primary);
  assert.equal(JSON.parse(readFileSync(join(f.root,f.config))).autoResumeLimitedThreads,false);
  assert.throws(()=>prepare(f.root,41234,41234));
  assert.throws(()=>prepare(f.root,41234,41236));
  f.write(f.config,{autoResumeLimitedThreads:true});
  assert.throws(()=>prepare(f.root,41234,41235));
  f.primary.exec("UPDATE workflow_runs SET run_id='new',ended_at=NULL");
  assert.throws(()=>enroll(f.root),/open runs/);
});
test("fresh empty installations and exclusive files are idempotent and private", t=>{
  const f=legacy(t);
  f.primary.exec("DELETE FROM workflow_runs");
  rmSync(join(f.root,"workflow-safety/legacy.json"));
  assert.equal(enroll(f.root).held,false);
  const dir=join(f.root,"workflow-safety");
  assert.throws(()=>create(join(dir,"cutover.json"),{}));
  chmodSync(dir,0o755);
  assert.throws(()=>privateDir(dir),/owner-only/);
});
test("a previous retirement receipt must match this set and environment", t=>{
  const f=legacy(t);
  const digest=createHash("sha256").update(JSON.stringify(["primary",[id]])).digest("hex");
  create(join(f.root,"workflow-safety/cutover.json"),{environment:"primary",ids:[id],digest});
  const queue=registry(f.root);
  assert.equal(queue.held,true);
  create(join(f.root,"workflow-safety/retirement-verified.json"),{environment:queue.environment,digest:queue.digest});
  assert.equal(registry(f.root).held,false);
  assert.ok(registry(f.root).has(id));
  writeFileSync(join(f.root,"workflow-safety/retirement-verified.json"),"{}");
  assert.equal(registry(f.root).held,true);
});
test("launcher checks the local primary and pins only the worker version", async t=>{
  const f=legacy(t);
  f.primary.exec("DELETE FROM workflow_runs");
  const digest=createHash("sha256").update(JSON.stringify(["primary",[]])).digest("hex");
  create(join(f.root,"workflow-safety/cutover.json"),{environment:"primary",ids:[],digest});
  // The preflight runs only from the installed directory with a matching audit.
  const installed=join(f.root,"workflows");
  mkdirSync(installed,{mode:0o700});
  for(const dir of ["lib","support","audit"])
    cpSync(fileURLToPath(new URL("../"+dir,import.meta.url)),join(installed,dir),{recursive:true});
  f.write("workflows/audit/runtime.json",inventory(installed));
  const {preflight}=await import(pathToFileURL(join(installed,"support/worker/control.mjs")));
  const host={pid:process.pid,host:"127.0.0.1",port:41230,origin:"http://127.0.0.1:41230"};
  const primary=value=>f.write("userdata/server-runtime.json",{...host,...value});
  for(const serverVersion of ["0.1.16","0.1.17","0.1.18","1.2.3-beta.1",undefined]) {
    primary({serverVersion});
    assert.equal(preflight(f.root).link.environment,f.peer);
  }
  primary({serverVersion:"0.1.17",host:"0.0.0.0"});
  assert.equal(preflight(f.root).link.environment,f.peer);
  for(const value of [
    {host:"192.168.0.10"}, {host:"0.0.0.0",origin:"http://192.168.0.10:41230"},
    {host:"0.0.0.0",origin:"http://127.0.0.1:41231"},
    {pid:1}, {pid:undefined}, {pid:"1234"}, {origin:"http://example.invalid:41230"},
    {port:0,origin:"http://127.0.0.1:0"}, {port:65536,origin:"http://127.0.0.1:65536"},
    {port:31670,origin:"http://127.0.0.1:31670"}, {port:31671,origin:"http://127.0.0.1:31671"}
  ]) {
    primary({serverVersion:"0.1.16",...value});
    assert.throws(()=>preflight(f.root),/Incompatible main T3 runtime/);
  }
  const exited=spawnSync(process.execPath,["-e","process.exit(0)"]);
  assert.equal(exited.status,0);
  primary({pid:exited.pid});
  assert.throws(()=>preflight(f.root),{code:"ESRCH"});
  primary({serverVersion:"0.1.17"});
  const path="workflow-worker/userdata/server-runtime.json";
  const peer=JSON.parse(readFileSync(join(f.root,path)));
  for(const serverVersion of ["0.1.17","0.1.18"]) {
    f.write(path,{...peer,serverVersion});
    assert.throws(()=>preflight(f.root),/tested T3 version/);
  }
  f.write(path,{...peer,host:"0.0.0.0"});
  assert.throws(()=>preflight(f.root),/unsafe/);
  f.write(path,peer);
  preflight(f.root);
  // Without the worker: no process, another process with its number, or no data at all. The main server is checked all the same.
  const {workerRuns,control:installedControl}=await import(pathToFileURL(join(installed,"support/worker/control.mjs")));
  const runs=(ready=true)=>workerRuns(f.root,async()=>ready);
  assert.deepEqual([await runs(),await runs(false)],[true,false]);
  for(const value of [null,{},{pid:peer.pid},{...peer,pid:"1234"},{...peer,pid:1},{...peer,port:0},{...peer,port:"31671"}]) {
    f.write(path,value);
    await assert.rejects(runs(),/Unreadable worker descriptor/);
    await assert.rejects(installedControl(["check"],f.root),/Unreadable worker descriptor/);
  }
  // A folder that may not be read, the worker's or the switch's, is no proof either.
  const {servers,fullStop}=await import(pathToFileURL(join(installed,"support/worker/control.mjs")));
  const locked=async(folder,look)=>{ const dir=join(f.root,folder); chmodSync(dir,0); try {await look();} finally {chmodSync(dir,0o700);} };
  writeFileSync(join(f.root,"workflow-worker/userdata/statev2.sqlite"),"",{flag:"a"});
  await locked("workflow-worker/userdata",async()=>{
    await assert.rejects(runs(),{code:"EACCES"});
    for(const action of ["check","arm"]) await assert.rejects(installedControl([action],f.root),{code:"EACCES"});
    const worker=servers(f.root).filter(x=>x.worker), lines=[];
    assert.equal(worker.length,1);
    assert.equal(await fullStop({on:{print:x=>lines.push(x),list:worker}}),false);
    assert.match(lines.at(-1),/^NOT COMPLETE: a server could not be read/);
  });
  await locked("workflow-safety",()=>assert.rejects(installedControl(["disarm"],f.root),{code:"EACCES"}));
  f.write(path,{...peer,pid:exited.pid});
  assert.equal(await runs(),false);
  assert.throws(()=>preflight(f.root),{code:"ESRCH"});
  assert.equal(preflight(f.root,false).link,null);
  primary({host:"0.0.0.0"});
  assert.equal(preflight(f.root,false).link,null);
  primary({host:"192.168.0.10"});
  assert.throws(()=>preflight(f.root,false),/Incompatible main T3 runtime/);
  primary({serverVersion:"0.1.17"});
  const said=[], log=console.log; console.log=x=>said.push(x);
  try {
    const armed=()=>JSON.parse(readFileSync(join(f.root,"workflow-safety/budget.json"),"utf8")).armed;
    const at=Date.now()/1000, windows={weekly:[80,at+60000,at],"5h":[70,at+600,at]};
    f.write(f.quota,{data:{Claude:windows,Codex:{weekly:windows.weekly}}});
    const lease={token:"left",step:"old",provider:"codex",run:id,spent:true};
    f.primary.prepare("INSERT INTO workflow_runs(run_id,ended_at) VALUES(?,'2026-01-01')").run(id);
    f.primary.prepare("INSERT INTO workflow_steps VALUES(?,'budget/admit/old','completed',?,'step',NULL,NULL,NULL)").run(id,JSON.stringify(JSON.stringify(lease)));
    f.write("workflow-safety/budget.json",{version:2,armed:true,active:[lease],blocked:[{token:"b",step:"old",provider:"codex"}],calls:[],failedAt:{}});
    for(const gone of [false,true]) {
      if(gone) rmSync(join(f.root,"workflow-worker"),{recursive:true});
      await installedControl(["check"],f.root);
      const seen=JSON.parse(said.at(-1));
      assert.deepEqual([seen.worker,seen.armed,seen.running],["not running",true,0]);
      await installedControl(["disarm"],f.root);
      assert.equal(armed(),false);
      if(!gone) {
        await assert.rejects(installedControl(["arm"],f.root),/open permits/);
        await installedControl(["release","left"],f.root); // what an old run left there does not close the switch for good
      }
      await installedControl(["arm"],f.root);
      assert.equal(armed(),true);
    }
  } finally { console.log=log; }
  // First-time setup still needs the original primary.
  f.write("userdata/settings.json",{workflowsEnabled:false});
  assert.throws(()=>enroll(f.root),/Expected a local T3 0\.1\.16 server/);
  appendFileSync(join(installed,"support/worker/run.mjs"),"\n");
  assert.throws(()=>preflight(f.root),/source drift/);
});

// ---------- the full stop ----------
const RESET="2026-12-25T12:00:00.000Z", NOON=Date.parse(RESET), LIMIT={failure:{class:"usage_limit",resetAt:RESET}};
function stopScene(t,on=true) {
  const root=mkdtempSync(join(tmpdir(),"full-stop-")); t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,"userdata")); mkdirSync(join(root,"workflow-safety"),{mode:0o700});
  const db=new DatabaseSync(join(root,"userdata/statev2.sqlite")); t.after(()=>db.close());
  const T="orchestration_v2_projection_";
  db.exec(`CREATE TABLE ${T}threads(thread_id PRIMARY KEY,payload_json,archived_at,deleted_at); CREATE TABLE ${T}runs(run_id PRIMARY KEY,thread_id,ordinal,status,requested_at,completed_at,payload_json);
    CREATE INDEX a ON ${T}runs(thread_id,ordinal); CREATE TABLE ${T}turn_items(run_id,thread_id,type,status,payload_json); CREATE TABLE ${T}runtime_requests(thread_id,status);
    CREATE TABLE ${T}provider_threads(provider_thread_id,thread_id,payload_json); CREATE TABLE orchestration_v2_effect_outbox(effect_type,status,payload_json,available_at); CREATE TABLE workflow_steps(run_id,name,kind,status,thread_id,turn_id); CREATE TABLE workflow_runs(run_id,workflow,ended_at);`);
  // T3 leaves out what is at its default, and off is the default for both.
  const settings=value=>writeFileSync(join(root,"userdata/settings.json"),JSON.stringify(value)); settings({...(on?{workflowsEnabled:true}:{}),autoResumeLimitedThreads:true});
  const thread=(id,payload,...turns)=>{
    db.prepare(`INSERT INTO ${T}threads VALUES(?,?,?,NULL)`).run(id,JSON.stringify({title:id,...payload}),payload.archivedAt??null);
    turns.forEach(([status,{item,...more}={}],i)=>{
      const over=["completed","failed","interrupted","cancelled"].includes(status), at=`2026-12-25T0${i}:00:00.000Z`;
      db.prepare(`INSERT INTO ${T}runs VALUES(?,?,?,?,?,?,?)`).run(`${id}:${i+1}`,id,i+1,status,at,over?at:null,JSON.stringify({startedAt:at,...more}));
      if(item) db.prepare(`INSERT INTO ${T}turn_items VALUES(?,?,?,?,?)`).run(`${id}:${i+1}`,id,item.type??"error",item.status??"failed",JSON.stringify(item));
    });
  };
  const step=(id,turn=`${id}:1`,name="job",status="running")=>{
    db.prepare("INSERT INTO workflow_runs VALUES(?,?,NULL)").run("run-"+id,"flow"); db.prepare("INSERT INTO workflow_steps VALUES(?,?,'agent',?,?,?)").run("run-"+id,name,status,id,turn);
  };
  return {root,db,thread,step,settings,kinds:(worker=false,now=NOON)=>Object.fromEntries(working({root,worker},now).map(x=>[x.turn,x.kind]))};
}
const own={workflowRun:{runId:"r",workflow:"flow",step:"job"}}, under=(parentThreadId,relationshipToParent="subagent")=>({lineage:{parentThreadId,relationshipToParent}});
test("the full stop finds the workflows' own agents and what they handed on, and no thread of a person", t=>{
  const s=stopScene(t);
  s.thread("agent",own,["completed"],["running"]);
  s.thread("task",under("agent"),["starting"]);
  s.thread("deeper",under("task"),["waiting"]);
  s.thread("waiting-message",own,["interrupted"],["queued"]);
  s.thread("held-message",own,["interrupted"],["queued",{queueHeld:true}]);
  s.thread("finished",own,["completed"]);
  s.thread("person",{},["running"]);
  s.thread("person-task",under("person"),["running"]);
  s.thread("person-fork",under("agent","fork"),["running"]);
  s.thread("fork-task",under("person-fork"),["running"]);
  assert.deepEqual(s.kinds(),{"agent:2":"stop","task:1":"stop","deeper:1":"stop","waiting-message:2":"stop"});
  assert.equal(Object.keys(s.kinds(true)).length,8,"every open turn on the worker, except the held message");
});
test("in a thread that a step only continues, the full stop ends that step's turn and nothing else", t=>{
  const s=stopScene(t), failed=["failed",{item:LIMIT}];
  s.thread("owner",{},["completed"],["running"],["queued"]); s.step("owner","owner:2");
  s.thread("busy-owner",{},["running"],["queued"],["queued"]); s.step("busy-owner","busy-owner:2");
  s.thread("former-owner",{},["completed"],["running"]); s.step("former-owner","former-owner:1","job","completed");
  s.thread("held-owner",{},["cancelled"],["running"],["queued",{queueHeld:true}],["queued",{queueHeld:true}]); s.step("held-owner","held-owner:3");
  s.thread("limited-owner",{},["completed"],failed); s.step("limited-owner","limited-owner:2","job","failed");
  s.thread("limited-person",{},["completed"],failed); s.step("limited-person","limited-person:1","job","completed");
  assert.deepEqual(s.kinds(),{"owner:2":"interrupt","busy-owner:2":"cancel","held-owner:3":"cancel","limited-owner:2":"stay"});
});
test("a turn that T3 went on with after a restart or a limit is still the step's turn", t=>{
  const s=stopScene(t), after=(id,more={})=>({restartContinuationOfRunId:id,...more}), resumed=(id,more={})=>({usageLimitContinuationOfRunId:id,...more});
  s.thread("restarted",{},["completed"],["cancelled"],["running",after("restarted:2")],["queued"]); s.step("restarted","restarted:2");
  s.thread("resumed",{},["failed",{item:LIMIT}],["running",resumed("resumed:1")]); s.step("resumed");
  s.thread("both",{},["failed",{item:LIMIT}],["cancelled",resumed("both:1")],["queued",after("both:2")]); s.step("both");
  s.thread("limited-again",{},["cancelled"],["failed",after("limited-again:1",{item:LIMIT})]); s.step("limited-again");
  s.thread("person",{},["completed"],["cancelled"],["running",after("person:2")]); s.step("person","person:1","job","completed");
  s.thread("person-limited",{},["completed"],["cancelled"],["failed",after("person-limited:2",{item:LIMIT})]); s.step("person-limited","person-limited:1","job","completed");
  assert.deepEqual(s.kinds(),{"restarted:3":"interrupt","resumed:2":"interrupt","both:3":"cancel","limited-again:2":"stay"});
});
test("the full stop finds a turn that T3 will go on with later, although nothing is open", t=>{
  const s=stopScene(t), again=["failed",{restartContinuationOfRunId:"x"}];
  const plan=(run,status="pending",type="provider-runtime.continue")=>s.db.prepare("INSERT INTO orchestration_v2_effect_outbox VALUES(?,?,?,?)").run(type,status,JSON.stringify({sourceRunId:run}),RESET);
  for(const id of ["agent","taken","started","stopped","went-on","captured"]) s.thread(id,own,["cancelled"],again,...(id==="went-on"?[["completed"]]:[]));
  s.thread("task",under("agent"),["cancelled"],again); s.thread("person",{},["cancelled"],again); s.thread("fork",under("agent","fork"),["cancelled"],again);
  s.thread("owner",{},["completed"],["cancelled"],["failed",{restartContinuationOfRunId:"owner:2"}]); s.step("owner","owner:2");
  for(const id of ["agent","task","person","fork","stopped","went-on"]) plan(id+":2");
  plan("owner:3"); plan("taken:2","running"); plan("started:2","succeeded"); plan("captured:2","pending","checkpoint.capture");
  s.db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES('stopped:2','stopped','run_interrupt_request','completed','{}')").run();
  assert.deepEqual(s.kinds(),{"agent:2":"wait","task:2":"wait","taken:2":"wait","owner:3":"wait"});
  assert.deepEqual(Object.keys(s.kinds(true)).sort(),["agent:2","fork:2","owner:3","person:2","taken:2","task:2"],"all of them on the worker");
});
test("the full stop finds exactly the threads that T3 would resume after a limit", t=>{
  const s=stopScene(t), failed=["failed",{item:LIMIT}], recovery=(runId,autoResume)=>({limitRecovery:{runId,resetAt:RESET,autoResume}});
  s.thread("fresh",own,failed);
  s.thread("armed",{...own,...recovery("armed:1",true)},failed);
  s.thread("held-message",own,failed,["queued",{queueHeld:true}]);
  s.thread("taken-back",own,failed,["cancelled",{startedAt:null}]);
  s.thread("refused",{...own,...recovery("refused:1",false)},failed);
  s.thread("settled",{...own,settledOverride:"settled"},failed);
  s.thread("archived",{...own,archivedAt:"2026-12-25"},failed);
  s.thread("asks",own,failed); s.db.exec("INSERT INTO orchestration_v2_projection_runtime_requests VALUES('asks','pending')");
  s.thread("went-on",own,failed,["completed"]);
  s.thread("other-error",own,["failed",{item:{failure:{class:"provider_error"}}}]);
  s.thread("person",{},failed);
  assert.deepEqual(s.kinds(),{"fresh:1":"stay","armed:1":"stay","held-message:1":"stay","taken-back:1":"stay"});
  assert.deepEqual(s.kinds(false,NOON+25*3600_000),{"armed:1":"stay"},"T3 plans no resume a day after the reset, but keeps one it planned");
  for(const off of [{},{autoResumeLimitedThreads:false}]) { s.settings(off); assert.deepEqual(s.kinds(),{"armed:1":"stay"}); }
});
test("the full stop ends what an agent left running after its turn", t=>{
  const s=stopScene(t), left=(more={})=>["completed",{item:{type:"command_execution",status:"running",...more}}];
  s.thread("command",own,left());
  s.thread("person",{},left());
  s.thread("done",own,left({status:"completed"}));
  s.thread("tool",own,left({type:"dynamic_tool",input:{persistent:true}}));
  s.thread("rewound",own,["rolled_back",{item:{type:"command_execution",status:"running"}}],["completed"]);
  s.thread("tasks",{...own,activeProviderThreadId:"p1"},["completed"]); s.thread("old-tasks",{...own,activeProviderThreadId:"p3"},["completed"]);
  for(const [p,id] of [["p1","tasks"],["p2","old-tasks"]]) s.db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES(?,?,?)").run(p,id,'{"pendingBackgroundTasks":[{"taskId":"1"}]}');
  s.thread("working",own,left(),["running"]);
  assert.deepEqual(s.kinds(),{"command:1":"stop","tasks:1":"stop","working:2":"stop"});
});
test("the full stop reads a database as large as the real one", t=>{
  const s=stopScene(t);
  s.db.exec("BEGIN"); for(let i=0;i<20_000;i++) s.thread("t"+i,i%5?under("t"+(i-i%5)):i%10?own:{},["completed"]); s.db.exec("COMMIT");
  s.thread("agent",own,["running"]); s.thread("task",under("agent"),["running"]);
  assert.deepEqual(s.kinds(),{"agent:1":"stop","task:1":"stop"});
});
test("a step whose turn failed while Workflows was off is named, because T3 starts it once more", t=>{
  const s=stopScene(t,false), failed=["failed",{item:LIMIT}];
  for(const [id,...turns] of [["limited",failed],["stopped",["interrupted"]],["resumed",["failed"],["running",{usageLimitContinuationOfRunId:"resumed:1"}]],["held",failed,["queued",{queueHeld:true}]]]) { s.thread(id,own,...turns); s.step(id); }
  const names=()=>restarting(s).map(x=>[x.title,x.workflow,x.step]).sort();
  assert.deepEqual(names(),[["held","flow","job"],["limited","flow","job"],["resumed","flow","job"]]);
  s.settings({workflowsEnabled:false}); assert.equal(names().length,3);
  assert.deepEqual(restarting({root:s.root,worker:true}),[]);
  s.settings({workflowsEnabled:true}); assert.deepEqual(restarting(s).map(x=>x.soon),[true,true,true]);
});
test("a step that T3 still counts as running although its turn is over is named, whatever ended the turn", t=>{
  const s=stopScene(t), asks={outputSchema:{type:"object"}}, after=id=>({restartContinuationOfRunId:id});
  const at=(id,number,...turns)=>{s.thread(id,own,...turns); s.step(id,`${id}:${number}`);};
  at("declined",1,["cancelled"],["failed",after("declined:1")]);
  at("no-result",1,["completed",asks]);
  at("result",1,["completed",{...asks,output:{flag:true}}]);
  at("message",1,["completed"]);
  at("stopped",1,["cancelled"],["interrupted",after("stopped:1")]);
  at("works",1,["cancelled"],["running",after("works:1")]);
  // T3 resumed these after a limit, but the step still waits for the first turn.
  at("resumed-stopped",1,["failed"],["interrupted",{usageLimitContinuationOfRunId:"resumed-stopped:1"}]);
  at("resumed-done",1,["failed"],["completed",{...asks,output:{flag:true},usageLimitContinuationOfRunId:"resumed-done:1"}]);
  // The owner went on in a borrowed thread. That does not end the step.
  at("owner",2,["completed"],["failed"],["completed"]);
  s.thread("ended",own,["failed"]); s.step("ended"); s.db.exec("UPDATE workflow_runs SET ended_at='x' WHERE run_id='run-ended'");
  s.thread("done",own,["failed"]); s.step("done","done:1","job","failed");
  assert.deepEqual(restarting(s).map(x=>[x.title,x.turn,x.run,x.soon]).sort(),[["declined","declined:2","run-declined",true],["no-result","no-result:1","run-no-result",true],["owner","owner:2","run-owner",true],["resumed-done","resumed-done:1","run-resumed-done",true],["resumed-stopped","resumed-stopped:1","run-resumed-stopped",true]]);
  assert.deepEqual(restarting({root:s.root,worker:true}),[]);
});
test("the command lists without changing anything, and stops only with --now", async t=>{
  const s=stopScene(t), file=join(s.root,"workflow-safety/budget.json"), armed=()=>JSON.parse(readFileSync(file,"utf8")).armed;
  writeFileSync(file,JSON.stringify({version:2,armed:true,active:[],blocked:[],calls:[],failedAt:{}}),{mode:0o600});
  s.thread("agent",own,["running"]);
  const code=process.exitCode; t.after(()=>{process.exitCode=code;});
  let at=0; const said=[],sent=[],on={print:x=>said.push(x),clock:()=>at,pause:async ms=>{at+=ms;},tell:async(server,items)=>{sent.push([server.root,server.main,items.map(x=>x.turn)]); s.db.exec("UPDATE orchestration_v2_projection_runs SET status='interrupted'");}};
  await control(["stop"],s.root,on);
  assert.deepEqual([sent,armed(),process.exitCode],[[],true,code]); assert.match(said.join("\n"),/Would stop:\n  main server: agent \(flow\), running/);
  await assert.rejects(control(["stop","--yes"],s.root,on),/Use prepare/);
  await control(["stop","--now"],s.root,on);
  assert.deepEqual([sent,armed(),process.exitCode],[[[s.root,s.root,["agent:1"]]],false,code]); assert.match(said.at(-1),/^ALL STOPPED\. /);
  s.db.exec("UPDATE orchestration_v2_projection_runs SET status='running'");
  await control(["stop","--now"],s.root,{...on,tell:async()=>{}});
  assert.equal(process.exitCode,1); assert.match(said.at(-1),/^NOT ALL STOPPED/);
});
// `world(second)`: what is active on the main server at that second.
async function stopRun(world,{now=true,disarm=()=>{},tell=async()=>{},later=()=>[],list=[{name:"main server"}]}={}) {
  let at=0; const said=[],sent=[],order=[];
  const good=await fullStop({now,disarm:()=>{order.push("disarm");disarm();},on:{print:x=>said.push(x),clock:()=>at,pause:async ms=>{at+=ms;},later,list,
    look:server=>world(at/1000,server),tell:async(server,items)=>{order.push("tell");sent.push([at/1000,items.map(x=>x.turn)]);await tell(server);}}});
  return {good,said,sent,order,last:said.at(-1),seconds:at/1000};
}
const turn=id=>({turn:id,thread:id,kind:"stop",title:id,status:"running",since:"now"});
test("without --now the full stop only lists", async()=>{
  const r=await stopRun(()=>[turn("a")],{now:false});
  assert.deepEqual([r.good,r.sent,r.order],[true,[],[]]);
  assert.match(r.said.join("\n"),/Would stop:\n  main server: a, running[\s\S]*Nothing was changed/);
  const broken=await stopRun(()=>{throw Error("locked");},{now:false});
  assert.equal(broken.good,false); assert.match(broken.last,/^NOT COMPLETE/);
  for(const now of [false,true]) {
    const r=await stopRun(()=>[],{now,later:()=>{throw Error("locked");}});
    assert.equal(r.good,false); assert.match(r.last,now?/^NOT ALL STOPPED: a server could not be read/:/^NOT COMPLETE/,"a read error does not hide the verdict");
  }
});
test("the full stop holds back new agents first and catches what starts afterwards", async()=>{
  const r=await stopRun(s=>s<2?[turn("a")]:s>=8&&s<10?[turn("b")]:[]);
  assert.deepEqual([r.good,r.order[0],r.sent],[true,"disarm",[[0,["a"]],[8,["b"]]]]);
  assert.ok(r.seconds>=21,"twelve quiet seconds after the last one"); assert.match(r.last,/^ALL STOPPED\. /);
  assert.equal((await stopRun(()=>[])).sent.length,0);
});
test("the last line and the result say when something did not end", async()=>{
  const deaf=await stopRun(()=>[turn("a")]);
  assert.equal(deaf.good,false); assert.match(deaf.last,/^NOT ALL STOPPED: 1 did not end/); assert.match(deaf.said.at(-2),/Still there  main server: a/);
  assert.ok(deaf.sent.length>3&&deaf.sent.length<8,"asked again, but not every second");
  const down=await stopRun(()=>[turn("a")],{tell:async()=>{throw Error("its T3 server is not running");}});
  assert.equal(down.good,false); assert.match(down.said.join("\n"),/main server: its T3 server is not running/); assert.match(down.last,/^NOT ALL STOPPED/);
  const unread=await stopRun((_,s)=>{if(s.name==="worker") throw Error("locked"); return [];},{list:[{name:"main server"},{name:"worker"}]});
  assert.equal(unread.good,false); assert.match(unread.last,/^NOT ALL STOPPED: a server could not be read/);
  const open=await stopRun(s=>s<2?[turn("a")]:[],{disarm:()=>{throw Error("busy");}});
  assert.equal(open.good,false); assert.equal(open.sent.length,1,"agents are stopped all the same"); assert.match(open.last,/new agents can still start/);
  const late=await stopRun(s=>s<88||s>=91&&s<95?[turn("a")]:[]);
  assert.equal(late.good,false,"what comes back in the quiet time after the limit counts"); assert.match(late.last,/^NOT ALL STOPPED/);
  const justInTime=await stopRun(s=>s<88?[turn("a")]:[]);
  assert.equal(justInTime.good,true); assert.ok(justInTime.seconds>=99,"twelve quiet seconds here too");
  const planned={...turn("a"),kind:"wait",at:new Date(170_000).toISOString()};
  const waited=await stopRun(s=>s<170?[planned]:s<172?[turn("b")]:[]);
  assert.deepEqual([waited.good,waited.sent],[true,[[170,["b"]]]],"a start that T3 planned is waited for, and stopped once it is there"); assert.match(waited.said.join("\n"),/Waiting for  main server: a, T3 goes on/);
  const never=await stopRun(()=>[planned]);
  assert.deepEqual([never.good,never.sent,never.seconds],[false,[],200]); assert.match(never.last,/^NOT ALL STOPPED/);
  const step={title:"x",workflow:"flow",step:"job",run:"r1",turn:"a"};
  const soon=await stopRun(()=>[],{later:()=>[{...step,soon:true}]});
  assert.equal(soon.good,false); assert.match(soon.last,/^NOT ALL STOPPED: 1 can start again/); assert.match(soon.said.join("\n"),/x \(flow, job\), run r1\n.*workflow cancel/);
  const listed=await stopRun(()=>[],{now:false,later:()=>[{...step,soon:true}]});
  assert.equal(listed.good,true); assert.match(listed.said.join("\n"),/T3 can start these again[^]*run r1/);
  let looks=0; const noticed=await stopRun(()=>[],{later:()=>++looks<20?[{...step,soon:true}]:[]});
  assert.equal(noticed.good,true,"T3 noticed in time that the turn is over"); assert.match(noticed.last,/^ALL STOPPED\. /);
  assert.doesNotMatch((await stopRun(()=>[turn("a")],{now:false,later:()=>[{...step,soon:true}]})).said.join("\n"),/can start these again/,"a turn that is listed is not named twice");
  const back=await stopRun(()=>[],{later:()=>[step]});
  assert.equal(back.good,true); assert.match(back.last,/^ALL STOPPED FOR NOW\. Run `stop --now` again/); assert.match(back.said.join("\n"),/x \(flow, job\)/);
});
