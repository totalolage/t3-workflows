#!/usr/bin/env node
import { join,resolve } from "node:path";
import { existsSync,realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "./run.mjs";
import { state, cli, prepare, checkSource, identity, create, read, openRuns, settings, version } from "./prepare.mjs";
import { workerReady, workerIdle, t3home, address, verifyWorker, rows } from "../../lib/worker-v1.ts";
import { machineLoad } from "../../lib/machine-load.ts";
import { budget, initialLedger } from "../../lib/model-budget-v1.ts";
import { checkQuota } from "../../lib/quota-v1.ts";
import { registry } from "../../lib/retirement-registry.ts";
import { admissionRun } from "../../lib/worker-evidence-v1.ts";

export function preflight(root) {
  checkSource();
  const installed=join(root,"workflows");
  if (realpathSync(installed)!==realpathSync(fileURLToPath(new URL("../../",import.meta.url))))
    throw Error("Run the installed control tool");
  const retired=registry(root);
  const old=openRuns(root).filter(r=>retired.has(r.id));
  const link=verifyWorker(root);
  // Desktop updates independently. Check the current local process and route.
  const {host,pid,port,origin}=read(join(root,"userdata/server-runtime.json"));
  if(host!=="127.0.0.1" || !Number.isSafeInteger(pid) || pid<2 ||
     !Number.isInteger(port) || port<1 || port>65535 || origin!==address(port) ||
     port===link.port || port===link.workerPort || identity(root)===link.environment)
    throw Error("Incompatible main T3 runtime");
  process.kill(pid,0);
  const providers={};
  const file=join(state(root),"budget.json");
  const failed=existsSync(file)?budget(root).ledger().failedAt:{};
  for (const p of ["Claude","Codex"]) {
    try {checkQuota(root,[p],Date.now()/1000,failed[p==="Claude"?"claudeAgent":"codex"]??-1);providers[p]="ready";}
    catch(error) {providers[p]=error.message;}
  }
  return {link,providers,retiring:old.length,held:retired.held};
}

async function probe(link) {
  const response=await fetch(address(link.port)+"/.well-known/t3/environment",
    {signal:AbortSignal.timeout(3000),redirect:"error"});
  const data=await response.json();
  if (!response.ok || data.environmentId!==link.environment || data.serverVersion!==version)
    throw Error("Unexpected worker descriptor");
}
const quote=s=>"'"+s.replaceAll("'","''")+"'";
function checkedRelease(root,active) {
  verifyWorker(root);
  workerIdle(root);
  const run=admissionRun(root,active.step,active.token);
  const [terminal]=rows(root,"SELECT ended_at FROM workflow_runs WHERE run_id="+quote(run));
  if(!terminal?.ended_at) throw Error("Wait for the owning workflow to end or cancel it first.");
  if(active.spent && run!==active.run) throw Error("Run identity mismatch");
}
export async function control([action,...args],root=t3home()) {
  const gate=budget(root);
  const file=join(state(root),"budget.json");
  if(action==="disarm" && !args.length){
    if(existsSync(file)) gate.setArmed(false);
    console.log("Admission closed. In-flight work may still complete.");
    return;
  }
  if(action==="inspect" && !args.length){
    const ledger=existsSync(file)?gate.ledger():initialLedger();
    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:ledger.armed,
      charged:ledger.calls.length, blocked:ledger.blocked.map(({provider,step})=>({provider,step})),
      leases:ledger.active.map(({step,run,spent,token,provider,uncertain})=>({
        step,run,spent,lease:token,provider,uncertain:!!uncertain
      }))},null,2));
    return;
  }
  if(action==="prepare" && [0,2].includes(args.length)){
    checkSource();
    if(!existsSync(cli(root))) throw Error("Install the verified stock runtime first.");
    prepare(root,...(args.length?args.map(Number):[48731,48730]));
    console.log("Worker data prepared. No models enabled.");
    return;
  }
  if(action==="serve") {
    const pairing=args[0]==="--pair";
    return serve(root,{ pairing, folders:pairing?args.slice(1):args });
  }
  if(action==="release" && args.length===1){
    gate.release(args[0],active=>checkedRelease(root,active));
    console.log("Released the inspected terminal lease. Admission is still closed.");
    return;
  }
  if((action==="check" || action==="arm") && !args.length){
    const {link,providers,retiring,held}=preflight(root);
    await probe(link);
    const load=await machineLoad();
    const {running,current}=existsSync(file)?gate.inspect():{running:workerReady(root,[]),current:initialLedger()};
    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:current.armed,retiring,held,
      worker:"ready",running,reservations:current.active.length,quotaStops:current.blocked.length,
      unconfirmed:current.active.filter(p=>p.uncertain).length,load,providers},null,2));
    if(action==="check") return;
    if(retiring || held) throw Error("Retire the historical runs with model dispatch closed first.");
    if(!Object.values(providers).includes("ready")) throw Error("No eligible quota readings");
    if(!existsSync(file)) create(file,initialLedger());
    gate.setArmed(true,()=>{
      workerIdle(root);
      const current=preflight(root);
      if(current.retiring || current.held) throw Error("Legacy runs still open");
    });
    console.log("Manual admission enabled. Each turn must pass its provider checks.");
    return;
  }
  throw Error("Use prepare [relayPort workerPort], serve [--pair] [project paths], check, inspect, disarm, release <inspected-lease> or arm.");
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  control(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
