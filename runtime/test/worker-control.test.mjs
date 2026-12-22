import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync,readFileSync,rmSync,chmodSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerFixture } from "./support/worker.mjs";
import { prepare, enroll, create, privateDir } from "../support/worker/prepare.mjs";
import { createHash } from "node:crypto";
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
