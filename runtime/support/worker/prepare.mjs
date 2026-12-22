// Local setup and read-only checks. Never write primary settings or journals.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, linkSync, lstatSync, unlinkSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registry } from "../../lib/retirement-registry.ts";
import { rows, workerHome, assertProfile } from "../../lib/worker-v1.ts";
import { inventory, changed } from "../../audit/check.mjs";

export const version = "0.1.16";
export const read = f => JSON.parse(readFileSync(f,"utf8"));
export const state = root => join(root,"workflow-safety");
export const settings = root => read(join(root,"userdata/settings.json"));
export const identity = root => readFileSync(join(root,"userdata/environment-id"),"utf8").trim();
export const cli = root => join(state(root),"stock-"+version,"apps/server/dist/bin.mjs");
export function privateDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, {mode:0o700});
  const st = lstatSync(dir);
  if (!st.isDirectory() || (st.mode & 0o077) || st.uid !== process.getuid())
    throw Error("Expected an owner-only directory: "+dir);
}
export function create(path,value) {
  const temp=path+"."+randomUUID();
  writeFileSync(temp, JSON.stringify(value)+"\n", {flag:"wx",mode:0o600,flush:true});
  try { linkSync(temp,path); } finally { unlinkSync(temp); }
}

export function checkSource(dir = fileURLToPath(new URL("../../",import.meta.url))) {
  const delta = changed(read(join(dir,"audit/runtime.json")),inventory(dir));
  if (delta.length) throw Error("Workflow source drift. Review "+delta.join(", "));
}
export function disabled(root) {
  const host=read(join(root,"userdata/server-runtime.json"));
  if (host.host !== "127.0.0.1" || host.serverVersion !== version || !Number.isInteger(host.pid) || host.pid<2)
    throw Error("Expected a local T3 "+version+" server");
  process.kill(host.pid,0);
  if ((settings(root).workflowsEnabled ?? false)!==false) throw Error("Turn off Workflows before setup.");
}
export function openRuns(root) {
  return rows(root,"SELECT run_id AS id,workflow,status FROM workflow_runs WHERE ended_at IS NULL ORDER BY run_id");
}
export function enroll(root) {
  disabled(root);
  privateDir(state(root));
  const file=join(state(root),"cutover.json");
  const live=openRuns(root);
  if (!existsSync(file)) {
    const old=join(state(root),"legacy.json");
    const backup=existsSync(old) ? read(old).runs : {};
    const ids=Object.keys(backup).sort();
    if (ids.length!==live.length || live.some(({id,workflow},i)=> !/^[a-f0-9]{32}$/.test(id) || id!==ids[i] || workflow!==backup[id]))
      throw Error("Open workflows do not match the saved inventory. Refusing automatic enrollment.");
    const environment=identity(root);
    const digest=createHash("sha256").update(JSON.stringify([environment,ids])).digest("hex");
    create(file,{environment,ids,digest});
  }
  const retired=registry(root);
  if (live.some(({id})=>!retired.has(id))) throw Error("Unreviewed open run at cutover");
  return retired;
}

export const workerSettings = () => ({
  projectSettingsFolded: true, providerDisplayNamesMigrated: true, workflowsEnabled:false,
  idleCompaction:"off", compactIdleThreads:false, autoResumeLimitedThreads:false,
  snoozeLimitedThreads:false, fallbackModelSelection:null,
  providerInstances: {
    codex:{driver:"codex",enabled:true},
    claudeAgent:{driver:"claudeAgent",enabled:true},
  },
});
export function prepare(root,port,workerPort) {
  enroll(root);
  if (![port,workerPort].every(v=>Number.isSafeInteger(v) && v>1023 && v<65536) || port===workerPort)
    throw Error("Expected two available loopback ports");
  const local=workerHome(root);
  const marker=join(state(root),"ports.json");
  if (!existsSync(marker)) {
    if (existsSync(local)) throw Error("Existing data directory has no setup record");
    create(marker,{port,workerPort,primary:identity(root)});
  }
  const saved=read(marker);
  if (saved.port!==port || saved.workerPort!==workerPort || saved.primary!==identity(root)) throw Error("Existing worker configuration differs");
  privateDir(local);
  privateDir(join(local,"userdata"));
  const file=join(local,"userdata/settings.json");
  if (!existsSync(file)) {
    if (existsSync(join(local,"userdata/statev2.sqlite"))) throw Error("Worker settings missing");
    create(file,workerSettings());
  }
  assertProfile(settings(local));
}
export function projects(root,paths) {
  return paths.map(path=>{
    if (!path || resolve(path)!==path || !lstatSync(path).isDirectory()) throw Error("Expected an absolute project folder");
    const lit="'"+path.replaceAll("'","''")+"'";
    const matches=rows(root,"SELECT project_id FROM projection_projects WHERE workspace_root="+lit+" AND deleted_at IS NULL AND archived_at IS NULL");
    // Explicit folders may also be worker-only, e.g. a folder supplied as an
    // absolute project path. Nothing here creates projects on the primary.
    if (matches.length>1) throw Error("Duplicate primary project path: "+path);
    return path;
  });
}
