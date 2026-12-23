import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync,readFileSync,rmSync,chmodSync,writeFileSync,cpSync,mkdirSync,appendFileSync } from "node:fs";
import { join } from "node:path";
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
  // First-time setup still needs the original primary.
  f.write("userdata/settings.json",{workflowsEnabled:false});
  assert.throws(()=>enroll(f.root),/Expected a local T3 0\.1\.16 server/);
  appendFileSync(join(installed,"support/worker/run.mjs"),"\n");
  assert.throws(()=>preflight(f.root),/source drift/);
});
