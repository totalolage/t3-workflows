import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync,readFileSync,rmSync,chmodSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerFixture } from "./support/worker.mjs";
import { prepare, enroll, create, privateDir } from "../support/worker/prepare.mjs";
import { verifyRetirement } from "../support/worker/retirement.mjs";
import { registry } from "../lib/retirement-registry.ts";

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
  f.primary.exec("UPDATE workflow_runs SET workflow='other'");
  assert.throws(()=>prepare(f.root,41234,41235),/inventory/);
  assert.equal(existsSync(join(f.root,"workflow-safety/cutover.json")),false);
  f.primary.exec("UPDATE workflow_runs SET workflow='deliver-ticket'");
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
  f.primary.exec("UPDATE workflow_runs SET run_id='new'");
  assert.throws(()=>enroll(f.root),/Unreviewed/);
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
test("acceptance requires every enrolled cleanup and no remaining routes, waits or leases", t=>{
  const f=legacy(t),queue=enroll(f.root);
  const routes=[{id:"earlier",state:{_tag:"Expired"}},{id:"external",state:{_tag:"Cancelled"}}];
  const check=(defs={"deliver-ticket@3":true})=>verifyRetirement(f.root,queue,defs,()=>routes);
  assert.throws(()=>check(),/outstanding/);
  f.primary.exec("UPDATE workflow_runs SET status='cancelled',ended_at='2026-01-01'");
  assert.throws(()=>check(),/outstanding/);
  f.primary.prepare("INSERT INTO workflow_steps(run_id,name,status) VALUES (?,'onEnd','failed')").run(id);
  assert.throws(()=>check(),/outstanding/);
  f.primary.exec("UPDATE workflow_steps SET status='completed'");
  assert.doesNotThrow(check);
  assert.throws(()=>check({}),/outstanding/);
  for (const table of ["workflow_waits","workflow_pool_places"]) {
    f.primary.prepare("INSERT INTO "+table+" VALUES (?)").run(id);
    assert.throws(()=>check(),/outstanding/);
    f.primary.exec("DELETE FROM "+table);
  }
  for(const [key,val] of [["p/lease/q",{runId:id}],["p/owner-watch/q",id]]) {
    f.primary.prepare("INSERT INTO workflow_store VALUES (?,?)").run(key,JSON.stringify(val));
    assert.throws(()=>check(),/outstanding/);
    f.primary.exec("DELETE FROM workflow_store");
  }
  routes[1].state._tag="Paused";
  assert.throws(()=>check(),/inactive/);
  routes.pop();
  assert.throws(()=>check(),/Cannot verify/);
  routes.push({id:"external",state:{_tag:"Cancelled"}},{id:"missed",wakeTarget:{harness:"t3-workflow",sessionId:id+"/a/b"},state:{_tag:"Active"}});
  assert.throws(()=>check(),/inactive/);
  routes.pop();
  assert.doesNotThrow(check);
  create(join(f.root,"workflow-safety/retirement-verified.json"),{environment:queue.environment,digest:queue.digest});
  assert.equal(registry(f.root).held,false);
  assert.ok(registry(f.root).has(id));
  writeFileSync(join(f.root,"workflow-safety/retirement-verified.json"),"{}");
  assert.equal(registry(f.root).held,true);
});
