import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync,mkdtempSync,readFileSync,rmSync,chmodSync,writeFileSync,cpSync,mkdirSync,appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { command,control,fullStop,restarting,servers,working } from "../support/worker/control.mjs";
import { createHash } from "node:crypto";
import { registry } from "../lib/retirement-registry.ts";
import { fileURLToPath,pathToFileURL } from "node:url";
import { inventory,RUNTIME_SCOPES } from "../audit/check.mjs";

const id="a".repeat(32), here=path=>fileURLToPath(new URL(path,import.meta.url));
const LEDGER={version:2,armed:false,active:[],blocked:[],calls:[],failedAt:{}};
// A T3 home with this release installed. `root`: the installation keeps the library copies of an earlier release, as after an update.
async function installation(t,{root:earlier=false,ids=[]}={}) {
  const root=mkdtempSync(join(tmpdir(),"control-")); t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const dir of ["userdata","workflow-safety","workflows","caches/delegation-quota"]) mkdirSync(join(root,dir),{recursive:true,mode:0o700});
  const write=(path,value)=>writeFileSync(join(root,path),JSON.stringify(value),{mode:0o600});
  const db=new DatabaseSync(join(root,"userdata/statev2.sqlite")); t.after(()=>db.close());
  db.exec("CREATE TABLE workflow_runs(run_id,workflow,status,ended_at); CREATE TABLE workflow_steps(run_id,name,status,result_json);");
  const tree=join(root,"workflows"), folder=path=>join(tree,path);
  for(const dir of ["lib","support","audit"]) cpSync(here("../"+dir),folder(dir),{recursive:true});
  if(earlier) { rmSync(folder("lib"),{recursive:true}); cpSync(here("support/installed-root"),tree,{recursive:true}); }
  const seal=()=>write("workflows/audit/runtime.json",inventory(tree)); seal();
  const host={pid:process.pid,host:"127.0.0.1",port:41230,origin:"http://127.0.0.1:41230",serverVersion:"0.1.17"};
  writeFileSync(join(root,"userdata/environment-id"),"primary"); write("userdata/settings.json",{workflowsEnabled:true}); write("userdata/server-runtime.json",host);
  const digest=createHash("sha256").update(JSON.stringify(["primary",ids])).digest("hex"); write("workflow-safety/cutover.json",{environment:"primary",ids,digest});
  const at=Date.now()/1000, windows={weekly:[80,at+60000,at],"5h":[70,at+600,at]};
  const quota=data=>write("caches/delegation-quota/windows-v2.json",{data}); quota({Claude:windows,Codex:{weekly:windows.weekly}});
  const tool=await import(pathToFileURL(folder("support/worker/control.mjs"))), said=[];
  const run=async(...args)=>{ const log=console.log; console.log=x=>said.push(x); try {await tool.control(args,root);} finally {console.log=log;} return said.at(-1); };
  const file=join(root,"workflow-safety/budget.json");
  return {root,db,write,folder,seal,host,quota,windows,digest,tool,run,file,json:async action=>JSON.parse(await run(action)),
    ledger:()=>JSON.parse(readFileSync(file,"utf8")), put:more=>write("workflow-safety/budget.json",{...LEDGER,...more}),
    open:(run,ended=null)=>db.prepare("INSERT INTO workflow_runs VALUES(?,'flow','waiting',?)").run(run,ended),
    ready:(run,step,saved,attempt=1)=>db.prepare("INSERT INTO workflow_steps VALUES(?,?,'completed',?)").run(run,`budget/readiness/${attempt}/${step}`,JSON.stringify(JSON.stringify(saved))),
    admitted:(run,step,token,status="completed")=>db.prepare("INSERT INTO workflow_steps VALUES(?,?,?,?)").run(run,"budget/admit/"+step,status,JSON.stringify(JSON.stringify({token})))};
}
const permit=(token,more={})=>({token,step:"build",provider:"codex",issued:1,spent:false,...more});
const stop=(token,run)=>({token,step:"sort",provider:"claudeAgent",...(run&&{failure:permit(token,{run,spent:true})})});

test("a previous retirement receipt must match this set and environment", async t=>{
  const f=await installation(t,{ids:[id]});
  const queue=registry(f.root);
  assert.equal(queue.held,true); assert.ok(queue.has(id));
  f.write("workflow-safety/retirement-verified.json",{environment:queue.environment,digest:queue.digest});
  assert.equal(registry(f.root).held,false);
  assert.ok(registry(f.root).has(id));
  f.write("workflow-safety/retirement-verified.json",{});
  assert.equal(registry(f.root).held,true);
});
test("check and arm need the installed tool, its reviewed sources and the main server on this computer", async t=>{
  const f=await installation(t), {preflight}=f.tool, primary=value=>f.write("userdata/server-runtime.json",{...f.host,...value});
  for(const serverVersion of ["0.1.16","0.1.17","0.1.18","1.2.3-beta.1",undefined]) {
    primary({serverVersion});
    assert.deepEqual(preflight(f.root),{providers:{Claude:"ready",Codex:"ready"},retiring:0,held:false});
  }
  primary({host:"0.0.0.0"});
  assert.equal(preflight(f.root).providers.Claude,"ready");
  for(const value of [
    {host:"192.168.0.10"}, {host:"0.0.0.0",origin:"http://192.168.0.10:41230"}, {host:"0.0.0.0",origin:"http://127.0.0.1:41231"}, {pid:1}, {pid:undefined}, {pid:"1234"}, {origin:"http://example.invalid:41230"},
    {port:0,origin:"http://127.0.0.1:0"}, {port:65536,origin:"http://127.0.0.1:65536"}
  ]) {
    primary(value);
    for(const action of ["check","arm"]) await assert.rejects(f.run(action),/Incompatible main T3 runtime/);
  }
  const exited=spawnSync(process.execPath,["-e","process.exit(0)"]);
  primary({pid:exited.pid});
  await assert.rejects(f.run("arm"),{code:"ESRCH"});
  primary({});
  await assert.rejects(control(["arm"],f.root),/source drift|Run the installed control tool/);
  appendFileSync(f.folder("support/worker/quota.ts"),"\n");
  await assert.rejects(f.run("arm"),/source drift.*support\/worker\/quota\.ts/);
  assert.equal(existsSync(f.file),false);
});
test("Gemini counts for check and arm only when the host policy allows it", async t=>{
  const f=await installation(t);
  f.quota({Gemini:f.windows});
  await assert.rejects(f.run("arm"),/No eligible quota readings/);
  assert.deepEqual(Object.keys((await f.json("check")).providers),["Claude","Codex"]);
  f.write("workflow-safety/quota-policy.json",{allowGemini:true});
  assert.equal((await f.json("check")).providers.Gemini,"ready");
  await f.run("arm"); assert.equal(f.ledger().armed,true);
  f.put({failedAt:{antigravity:f.windows.weekly[2]}});
  await assert.rejects(f.run("arm"),/No eligible quota readings/);
  f.write("workflow-safety/quota-policy.json",{unknown:true});
  assert.match((await f.json("check")).providers.policy,/Invalid quota policy/);
});
test("a runtime-only installation checks its own folders, a full one every file", async t=>{
  const f=await installation(t), {preflight}=f.tool;
  mkdirSync(f.folder("conversation-watch-support")); writeFileSync(f.folder("conversation-watch-support/a.ts"),"");
  writeFileSync(f.folder("support/extra.py"),""); writeFileSync(f.folder("own-workflow.ts"),"");
  f.write("workflows/audit/runtime.json",inventory(f.folder("."),RUNTIME_SCOPES));
  f.write("workflow-safety/installed.json",{mode:"runtime",files:{}});
  assert.equal(preflight(f.root).held,false);
  f.write("workflow-safety/installed.json",{files:{}});
  assert.throws(()=>preflight(f.root),/narrowed to runtime-only/);
  f.seal(); assert.equal(preflight(f.root).held,false);
  f.write("workflow-safety/installed.json",{mode:"runtime",files:{}});
  assert.throws(()=>preflight(f.root),/not runtime-only/);
  f.write("workflows/audit/runtime.json",inventory(f.folder("."),RUNTIME_SCOPES));
  appendFileSync(f.folder("lib/hours.ts"),"\n");
  assert.throws(()=>preflight(f.root),/source drift.*lib\/hours\.ts/);
});
test("a fresh setup is armed without any file of the second server, and one ready provider is enough", async t=>{
  const f=await installation(t);
  assert.deepEqual(await f.json("inspect"),{enabled:true,armed:false,leftovers:[]});
  f.quota({});
  await assert.rejects(f.run("arm"),/No eligible quota readings/);
  assert.equal(existsSync(f.file),false);
  f.quota({Codex:{weekly:f.windows.weekly}});
  assert.equal(await f.run("arm"),"Agents may start.");
  assert.deepEqual(f.ledger(),{...LEDGER,armed:true});
  const seen=await f.json("check");
  assert.deepEqual(Object.keys(seen),["enabled","armed","retiring","held","load","providers"]);
  assert.deepEqual([seen.armed,seen.providers.Codex],[true,"ready"]); assert.match(seen.providers.Claude,/Missing Claude quota/);
  // A reading from before the last failure does not count.
  f.put({failedAt:{codex:f.windows.weekly[2]}});
  await assert.rejects(f.run("arm"),/No eligible quota readings/);
  for(const old of ["prepare","serve","release"]) await assert.rejects(f.run(old,...old==="release"?["left"]:[]),/^Error: Use check, inspect/);
});
test("arm waits for the retirement of the historical runs", async t=>{
  const f=await installation(t,{ids:[id]});
  await assert.rejects(f.run("arm"),/Retire the historical runs/);
  f.write("workflow-safety/retirement-verified.json",{environment:"primary",digest:f.digest});
  f.open(id);
  await assert.rejects(f.run("arm"),/Retire the historical runs/);
  f.db.exec("UPDATE workflow_runs SET ended_at='x'");
  await f.run("arm"); assert.equal(f.ledger().armed,true);
});
test("disarm and arm change the switch and nothing else in the file", async t=>{
  const f=await installation(t), now=Math.floor(Date.now()/1000);
  await f.run("disarm"); assert.equal(existsSync(f.file),false,"nothing to hold back yet");
  f.open("ended","x"); f.ready("ended","sort",{kind:"blocked",blocked:"c"});
  const before={...LEDGER,armed:true,active:[permit("a",{run:"ended",spent:true,uncertain:true})],blocked:[stop("b","ended"),stop("c")],calls:[1,now-10],failedAt:{claudeAgent:now-9000},later:{note:"kept"}};
  f.put(before);
  await f.run("disarm"); assert.deepEqual(f.ledger(),{...before,armed:false});
  await f.run("arm"); assert.deepEqual(f.ledger(),before);
  assert.deepEqual((await f.json("inspect")).leftovers.map(x=>[x.kind,x.token,x.run,x.open]),[["permit","a","ended",false],["quota stop","b","ended",false],["quota stop","c","ended",false]]);
});
test("permits of the second server stop arm only while their run is open or not known", async t=>{
  const f=await installation(t);
  const armed=async more=>{ f.put(more); await f.run("arm"); assert.deepEqual(f.ledger(),{...LEDGER,...more,armed:true}); };
  const refused=async(more,...patterns)=>{ f.put(more); await assert.rejects(f.run("arm"),e=>patterns.every(x=>x.test(e.message))); assert.deepEqual(f.ledger(),{...LEDGER,...more}); };
  f.open("ended","x"); f.open("open"); f.open("other");
  await armed({active:[permit("a",{run:"ended",spent:true}),permit("b",{run:"gone",spent:true})]});
  await refused({active:[permit("a",{run:"ended",spent:true}),permit("b",{run:"open",spent:true})]},/Run open \(flow\) is still open and has a permit/,/t3 workflow cancel open/);
  await refused({active:[permit("a",{run:"open"}),permit("b",{run:"other"})]},/Run open /,/Run other /);
  // One that was never used names no run. The journal tells whose it is.
  f.admitted("ended","build","one"); f.admitted("open","build","two"); f.admitted("gone","build","three");
  await armed({active:[permit("one"),permit("three")]});
  await refused({active:[permit("two")]},/Run open .* permit/);
  await refused({active:[permit("none")]},/permit none for step build names no run/);
  await refused({active:[permit("one",{step:"other"})]},/permit one for step other/);
  f.admitted("ended","build","half","running"); await refused({active:[permit("half")]},/permit half/);
  f.admitted("ended","build","twice"); f.admitted("gone","build","twice"); await refused({active:[permit("twice")]},/permit twice/);
  // The attempt that got the permit is recorded before the permit itself.
  f.ready("open","build",{kind:"reserved",token:"early"},3); f.ready("ended","build",{kind:"reserved",token:"late"},2);
  await refused({active:[permit("early")]},/Run open .* permit/); await armed({active:[permit("late")]});
  f.ready("ended","build",{kind:"reserved",token:"one"}); await armed({active:[permit("one")]});
  f.ready("open","re/build",{kind:"reserved",token:"other"}); await refused({active:[permit("other",{step:"re/build"})]},/Run open /);
  const [own,unknown]=(f.put({active:[permit("two"),permit("none")]}),(await f.json("inspect")).leftovers);
  assert.deepEqual([own.run,own.workflow,own.open,unknown.run,unknown.open],["open","flow",true,null,null]);
});
test("quota stops of the second server stop arm only while their run is open or not known", async t=>{
  const f=await installation(t); f.open("ended","x"); f.open("open");
  f.ready("ended","sort",{kind:"blocked",blocked:"first"}); f.ready("open","sort",{kind:"blocked",blocked:"second"});
  const blocked=[stop("first"),stop("b","ended"),stop("c","gone")];
  f.put({blocked}); await f.run("arm"); assert.deepEqual(f.ledger(),{...LEDGER,armed:true,blocked});
  f.put({blocked:[...blocked,stop("d","open")]});
  await assert.rejects(f.run("arm"),/Run open \(flow\) is still open and has a quota stop/);
  f.put({blocked:[...blocked,stop("second")]}); await assert.rejects(f.run("arm"),/Run open \(flow\) is still open and has a quota stop/);
  f.put({blocked:[...blocked,stop("third")]}); await assert.rejects(f.run("arm"),/The quota stop third for step sort names no run/);
  // Holding agents back needs none of this.
  f.put({armed:true,active:[permit("e",{run:"open"})],blocked:[stop("d","open")]}); await f.run("disarm"); assert.equal(f.ledger().armed,false);
});
test("a damaged file is not overwritten, and only an empty one of the first format is taken over", async t=>{
  const f=await installation(t), future=Date.now()/1000+1000;
  for(const bad of [null,{},{armed:true,active:null,calls:[]},{...LEDGER,version:3},{...LEDGER,active:null},{...LEDGER,failedAt:{codex:future}},{...LEDGER,calls:[future]},
    {...LEDGER,active:[{token:"a"}]},{...LEDGER,active:[permit("a")],blocked:[stop("a")]},...[{active:{token:"old"}},{blocked:"old"}].map(x=>({armed:false,active:null,calls:[],...x}))]) {
    f.write("workflow-safety/budget.json",bad);
    for(const action of ["disarm","arm"]) await assert.rejects(f.run(action),/Invalid workflow (ledger|permit)/,JSON.stringify(bad));
    assert.deepEqual(f.ledger(),bad);
  }
  f.write("workflow-safety/budget.json",{armed:false,active:null,calls:[1,2]});
  await f.run("arm"); assert.deepEqual(f.ledger(),{...LEDGER,armed:true,calls:[1,2]});
});
test("one writer at a time, private to this user, and a dead process holds nothing", async t=>{
  const f=await installation(t), dir=join(f.root,"workflow-safety");
  const child=spawnSync(process.execPath,["--input-type=module","-e",'import {DatabaseSync} from "node:sqlite"; const db=new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE"); process.kill(process.pid,"SIGKILL")',join(dir,"budget-mutex.sqlite")]);
  assert.equal(child.signal,"SIGKILL");
  for(const name of ["install.lock","lock"]) { mkdirSync(join(dir,name)); await assert.rejects(f.run("arm"),/in progress/); rmSync(join(dir,name),{recursive:true}); }
  chmodSync(dir,0o755); await assert.rejects(f.run("arm"),/owner-only/); chmodSync(dir,0o700);
  await f.run("arm");
  const other=new DatabaseSync(join(dir,"budget-mutex.sqlite")); other.exec("BEGIN IMMEDIATE");
  try {await assert.rejects(f.run("disarm"),/locked/);} finally {other.close();}
  assert.equal(f.ledger().armed,true);
  chmodSync(dir,0); try {await assert.rejects(f.run("disarm"),{code:"EACCES"});} finally {chmodSync(dir,0o700);}
});
test("the published tool works with the library copies that an updated installation keeps", async t=>{
  const f=await installation(t,{root:true});
  assert.match(readFileSync(f.folder("lib/worker-v1.ts"),"utf8"),/verifyWorker/,"these are the earlier copies");
  assert.equal(existsSync(f.folder("lib/quota-events.ts")),false,"the earlier quota reader, which also reads the logs of the second server, is not used");
  f.open("ended","x"); f.put({armed:true,active:[permit("a",{run:"ended"})]});
  assert.equal((await f.json("check")).armed,true);
  await f.run("disarm"); assert.equal(f.ledger().armed,false);
  await f.run("arm"); assert.equal(f.ledger().armed,true);
  assert.equal((await f.json("inspect")).leftovers.length,1);
  assert.deepEqual(f.tool.servers(f.root),[{name:"main server",root:f.root}]);
});

// ---------- the full stop ----------
const RESET="2026-12-25T12:00:00.000Z", NOON=Date.parse(RESET), LIMIT={failure:{class:"usage_limit",resetAt:RESET}};
function stopScene(t,on=true) {
  const root=mkdtempSync(join(tmpdir(),"full-stop-")); t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,"userdata")); mkdirSync(join(root,"workflow-safety"),{mode:0o700});
  const db=new DatabaseSync(join(root,"userdata/statev2.sqlite")); t.after(()=>db.close());
  const T="orchestration_v2_projection_";
  db.exec(`CREATE TABLE ${T}threads(thread_id PRIMARY KEY,payload_json,archived_at,deleted_at); CREATE TABLE ${T}runs(run_id PRIMARY KEY,thread_id,ordinal,status,requested_at,completed_at,payload_json);
    CREATE INDEX a ON ${T}runs(thread_id,ordinal); CREATE TABLE ${T}turn_items(run_id,thread_id,type,status,payload_json,node_id,updated_at,ordinal,turn_item_id); CREATE TABLE ${T}runtime_requests(thread_id,status);
    CREATE TABLE ${T}provider_threads(provider_thread_id,thread_id,payload_json); CREATE TABLE orchestration_v2_effect_outbox(effect_type,status,payload_json,available_at); CREATE TABLE workflow_steps(run_id,name,kind,status,thread_id,turn_id); CREATE TABLE workflow_runs(run_id,workflow,ended_at);`);
  // T3 leaves out what is at its default, and off is the default for both.
  const settings=value=>writeFileSync(join(root,"userdata/settings.json"),JSON.stringify(value)); settings({...(on?{workflowsEnabled:true}:{}),autoResumeLimitedThreads:true});
  const thread=(id,payload,...turns)=>{
    db.prepare(`INSERT INTO ${T}threads VALUES(?,?,?,NULL)`).run(id,JSON.stringify({title:id,...payload}),payload.archivedAt??null);
    turns.forEach(([status,{item,...more}={}],i)=>{
      const over=["completed","failed","interrupted","cancelled"].includes(status), at=`2026-12-25T0${i}:00:00.000Z`;
      db.prepare(`INSERT INTO ${T}runs VALUES(?,?,?,?,?,?,?)`).run(`${id}:${i+1}`,id,i+1,status,at,over?at:null,JSON.stringify({startedAt:at,...more}));
      for(const [n,x] of [item??[]].flat().entries()) db.prepare(`INSERT INTO ${T}turn_items VALUES(?,?,?,?,?,?,?,?,?)`).run(`${id}:${i+1}`,id,x.type??"error",x.status??"failed",JSON.stringify(x),x.nodeId??null,at,n,`${id}:${i+1}:${n}`);
    });
  };
  const step=(id,turn=`${id}:1`,name="job",status="running")=>{
    db.prepare("INSERT INTO workflow_runs VALUES(?,?,NULL)").run("run-"+id,"flow"); db.prepare("INSERT INTO workflow_steps VALUES(?,?,'agent',?,?,?)").run("run-"+id,name,status,id,turn);
  };
  const version=serverVersion=>writeFileSync(join(root,"userdata/server-runtime.json"),JSON.stringify({serverVersion}));
  return {root,db,thread,step,settings,version,kinds:(now=NOON)=>Object.fromEntries(working({root},now).map(x=>[x.turn,x.kind]))};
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
  s.db.prepare("INSERT INTO orchestration_v2_projection_turn_items(run_id,thread_id,type,status,payload_json) VALUES('stopped:2','stopped','run_interrupt_request','completed','{}')").run();
  assert.deepEqual(s.kinds(),{"agent:2":"wait","task:2":"wait","taken:2":"wait","owner:3":"wait"});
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
  assert.deepEqual(s.kinds(NOON+25*3600_000),{"armed:1":"stay"},"T3 plans no resume a day after the reset, but keeps one it planned");
  for(const off of [{},{autoResumeLimitedThreads:false}]) { s.settings(off); assert.deepEqual(s.kinds(),{"armed:1":"stay"}); }
});
// Turn `n` of a thread resumed the one before it and met the limit again, without a later reset. It ended at n-1 o'clock.
const again=(id,n,more={})=>["failed",{usageLimitContinuationOfRunId:`${id}:${n-1}`,item:{failure:{class:"usage_limit"}},...more}];
const resets=(s,now=NOON)=>Object.fromEntries(working(s,now).map(x=>[x.turn,command(x).limitRecovery]));
const kept=(runId,time)=>({[runId]:{runId,resetAt:`2026-12-25T${time}:00.000Z`,autoResume:false}});
test("the full stop keeps a resumed turn that met the limit again from its next try, with the time that T3 works out", t=>{
  const s=stopScene(t), failed=["failed",{item:LIMIT}], chain=(id,n)=>s.thread(id,own,failed,...Array.from({length:n},(_,i)=>again(id,i+2)));
  chain("first",1); chain("second",2); chain("third",3); chain("given-up",4); chain("long-given-up",6);
  const tries={...kept("first:2","01:02"),...kept("second:3","02:05"),...kept("third:4","03:15")};
  for(const version of ["0.1.18","1.2.3-beta.1",undefined]) { s.version(version); assert.deepEqual(resets(s),tries,version); }
  for(const version of ["0.1.16","0.1.17"]) { s.version(version); assert.deepEqual(resets(s),{},version+" does not try again"); }
});
test("only turns in a row that met the limit without a later reset count for the next try", t=>{
  const s=stopScene(t), failed=["failed",{item:LIMIT}], none={failure:{class:"usage_limit"}}, past={failure:{class:"usage_limit",resetAt:"2026-12-25T00:30:00.000Z"}};
  s.thread("no-resume",own,["failed",{item:none}]);
  s.thread("past-reset",own,failed,again("past-reset",2,{item:past}));
  s.thread("later-reset",own,failed,again("later-reset",2),again("later-reset",3,{item:LIMIT}));
  s.thread("after-later-reset",own,failed,again("after-later-reset",2,{item:LIMIT}),again("after-later-reset",3));
  s.thread("other-error",own,failed,again("other-error",2,{item:{failure:{class:"provider_error"}}}));
  s.thread("went-on",own,failed,again("went-on",2),["completed"]);
  // The last failure of the turn itself counts, not one of a task inside it.
  s.thread("inner",own,failed,again("inner",2,{rootNodeId:"root",item:[{...LIMIT,nodeId:"root"},{...none,nodeId:"root"},{...LIMIT,nodeId:"task"}]}));
  s.thread("inner-only",own,failed,again("inner-only",2,{rootNodeId:"root",item:[{...none,nodeId:"task"},{failure:{class:"provider_error"},nodeId:"root"}]}));
  assert.deepEqual(resets(s),{...kept("past-reset:2","01:02"),...kept("later-reset:3","12:00"),...kept("after-later-reset:3","02:02"),...kept("inner:2","01:02")});
});
test("a next try is found before and after T3 wrote its time into the thread, and only where T3 would start it", t=>{
  const s=stopScene(t), failed=["failed",{item:LIMIT}], recovery=(runId,resetAt,autoResume)=>({limitRecovery:{runId,resetAt,autoResume}}), at="2026-12-25T01:02:00.000Z";
  const add=(id,more={},...turns)=>s.thread(id,{...own,...more},failed,again(id,2),...turns);
  add("unwritten");
  add("written",recovery("written:2",at,true));
  add("thread-only",recovery("thread-only:1",RESET,true));
  add("thread-off",recovery("thread-off:1",RESET,false));
  add("refused",recovery("refused:2",at,false));
  add("settled",{settledOverride:"settled"}); add("archived",{archivedAt:"2026-12-25"});
  add("asks"); s.db.exec("INSERT INTO orchestration_v2_projection_runtime_requests VALUES('asks','pending')");
  add("held-message",{},["queued",{queueHeld:true}]);
  s.thread("task",under("unwritten"),failed,again("task",2));
  s.thread("person",{},failed,again("person",2));
  s.thread("owner",{},failed,again("owner",2)); s.step("owner");
  const stay=(...ids)=>Object.fromEntries(ids.map(id=>[id+":2","stay"]));
  assert.deepEqual(s.kinds(),stay("unwritten","written","thread-only","thread-off","held-message","task","owner"));
  assert.deepEqual(s.kinds(Date.parse(at)+25*3600_000),stay("written"),"T3 plans no try a day after its time, but keeps one it planned");
  s.settings({}); assert.deepEqual(s.kinds(),stay("written","thread-only"),"a resume set for the thread alone goes on for the next try");
});
test("stop --now ends the next tries as T3 accepts it", async t=>{
  const s=stopScene(t), failed=["failed",{item:LIMIT}], T="orchestration_v2_projection_threads", at={"first:2":"2026-12-25T01:02:00.000Z","second:3":"2026-12-25T02:05:00.000Z"};
  s.thread("first",own,failed,again("first",2)); s.thread("second",{...own,limitRecovery:{runId:"second:3",resetAt:at["second:3"],autoResume:true}},failed,again("second",2),again("second",3));
  let now=0; const said=[], good=await fullStop({now:true,disarm:()=>{},on:{list:[{name:"main server",root:s.root}],print:x=>said.push(x),clock:()=>now,pause:async ms=>{now+=ms;},look:x=>working(x,NOON),
    tell:async(_,items)=>{ for(const {type,threadId,limitRecovery} of items.map(command)) if(type==="thread.metadata.update" && limitRecovery.resetAt===at[limitRecovery.runId])
      s.db.prepare(`UPDATE ${T} SET payload_json=json_set(payload_json,'$.limitRecovery',json(?)) WHERE thread_id=?`).run(JSON.stringify(limitRecovery),threadId); }}});
  assert.equal(good,true); assert.match(said.join("\n"),/first \(flow\), resumes after its usage limit, 2026-12-25T01:02/); assert.match(said.at(-1),/^ALL STOPPED\. /);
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
});
test("the command lists without changing anything, and stops only with --now", async t=>{
  const s=stopScene(t), file=join(s.root,"workflow-safety/budget.json"), armed=()=>JSON.parse(readFileSync(file,"utf8")).armed;
  writeFileSync(file,JSON.stringify({version:2,armed:true,active:[],blocked:[],calls:[],failedAt:{}}),{mode:0o600});
  s.thread("agent",own,["running"]);
  const code=process.exitCode; t.after(()=>{process.exitCode=code;});
  let at=0; const said=[],sent=[],on={print:x=>said.push(x),clock:()=>at,pause:async ms=>{at+=ms;},tell:async(server,items)=>{sent.push([server.root,items.map(x=>x.turn)]); s.db.exec("UPDATE orchestration_v2_projection_runs SET status='interrupted'");}};
  await control(["stop"],s.root,on);
  assert.deepEqual([sent,armed(),process.exitCode],[[],true,code]); assert.match(said.join("\n"),/Would stop:\n  main server: agent \(flow\), running/);
  await assert.rejects(control(["stop","--yes"],s.root,on),/Use check/);
  await control(["stop","--now"],s.root,on);
  assert.deepEqual([sent,armed(),process.exitCode],[[[s.root,["agent:1"]]],false,code]); assert.match(said.at(-1),/^ALL STOPPED\. /);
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
  const unread=await stopRun(()=>{throw Error("locked");});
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
