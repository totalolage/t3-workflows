import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { relay } from "./relay.mjs";
import { cli, state, read, create, identity, settings, projects, disabled, checkSource } from "./prepare.mjs";
import { assertProfile, workerIdle, workerHome, rows, verifyWorker, workerProcessExists, address } from "../../lib/worker-v1.ts";

function launch(root,base,args) {
  const keys=["HOME","USER","LOGNAME","PATH","LANG","SHELL","SSH_AUTH_SOCK","TMPDIR","TERM","TZ","LC_ALL"];
  const env = Object.fromEntries(keys.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const server=args[0]==="serve";
  // A stock server may print pairing data. Never forward or log that output.
  // The stock executable is a private, verified copy from stock.py.
  return spawn(cli(root),[...args,"--base-dir",base],{
    env:{...env,T3CODE_HOME:base},cwd:base,stdio:server?"ignore":["pipe","pipe","ignore"],
  });
}
async function call(root,base,args,input) {
  const child=launch(root,base,args);
  const done=once(child,"exit");
  const timer=setTimeout(()=>child.kill("SIGTERM"),30000);
  try {
    let output="";
    child.stdout.on("data", chunk=>{if(output.length<1000000) output+=chunk;});
    child.stdin.on("error",()=>{});
    child.stdin.end(input);
    const [code]=await done;
    if(code!==0) throw Error("Stock T3 command failed: "+args.slice(0,2).join(" "));
    return output;
  } finally {clearTimeout(timer);}
}
async function openRelay(root,pairing){
  const server=relay(root,pairing);
  await once(server,"listening");
  return server;
}
async function close(server) {
  const done = once(server,"close");
  server.close();
  server.closeAllConnections();
  await done;
}
async function pair(root,port,local) {
  disabled(root);
  workerIdle(root);
  const host=await openRelay(root,true);
  try {
    const result=await call(root,local,["auth","pairing","create","--ttl","1 minute","--label","Workflow worker",
      "--scope","orchestration:read","--scope","orchestration:operate","--json"]);
    const code=JSON.parse(result).credential;
    if(typeof code!=="string" || !code || /\s/.test(code)) throw Error("Stock pairing response unavailable");
    // Code flows only between local stock processes, never through argv, a file or a log.
    await call(root,root,["environment","link","--access","auto","--from","-"],address(port)+" "+code+"\n");
  } finally {await close(host);}
}

export async function serve(root,{pairing=false,folders=[]}={}) {
  checkSource(undefined, root);
  const local=workerHome(root);
  const marker=read(join(state(root),"ports.json"));
  if(marker.primary!==identity(root)) throw Error("Setup belongs to another installation");
  if(pairing || folders.length) disabled(root);
  const selected=projects(root,folders);
  assertProfile(settings(local));
  const runtime=join(local,"userdata/server-runtime.json");
  if(existsSync(runtime)) {
    const p=read(runtime).pid;
    if(Number.isInteger(p) && p>1 && workerProcessExists(p))
      throw Error("A worker already owns this directory");
  }
  const proc=launch(root,local,["serve","--host","127.0.0.1","--port",String(marker.workerPort),"--no-browser"]);
  let server,requested=false;
  const onSignal=()=>{requested=true;proc.kill("SIGTERM");};
  const exit=once(proc,"exit");
  process.on("SIGTERM",onSignal);
  process.on("SIGINT",onSignal);
  try{
    // Bounded readiness check on the process we just launched. No T3 run or provider query.
    let ready=false;
    for(let i=0;i<200 && proc.exitCode===null && proc.signalCode===null;i++){
      if(existsSync(runtime) && read(runtime).pid===proc.pid){ ready=true; break; }
      await delay(100);
    }
    if(!ready) throw Error("Local stock T3 worker did not start");
    const environment=identity(local);
    const file=join(state(root),"worker.json");
    if(!existsSync(file)) create(file,{environment,port:marker.port,workerPort:marker.workerPort});
    const config=verifyWorker(root,false);
    if(config.environment!==environment || config.port!==marker.port || config.workerPort!==marker.workerPort)
      throw Error("Unexpected worker identity or port");
    if(selected.length){
      workerIdle(root);
      const known=()=>rows(local,"SELECT workspace_root FROM projection_projects WHERE archived_at IS NULL AND deleted_at IS NULL").map(row=>row.workspace_root);
      for(const path of selected) {
        if(!known().includes(path)) await call(root,local,["project","add",path]);
        if(!known().includes(path)) throw Error("The stock worker could not register project "+path);
      }
    }
    if(pairing) {
      const known=rows(root,"SELECT environment_id FROM peer_environment_links");
      if(!known.some(r=>r.environment_id===environment)) await pair(root,marker.port,local);
    }
    verifyWorker(root);
    server=await openRelay(root,false);
    console.log("The loopback workflow worker is ready. This command does not arm it or enable Workflows.");
    await exit;
    if(!requested) throw Error("Worker server stopped. Inspect open permits before restarting it.");
  } finally {
    if(server) await close(server);
    if(proc.exitCode===null && proc.signalCode===null) proc.kill("SIGTERM");
    await exit;
    process.off("SIGTERM",onSignal);
    process.off("SIGINT",onSignal);
  }
}
