// Local setup and read-only checks. Never write primary settings or journals.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, linkSync, lstatSync, unlinkSync, mkdirSync, existsSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registry } from "../../lib/retirement-registry.ts";
import { quotaPolicy } from "../../lib/quota-v1.ts";
import { rows, workerHome, assertProfile } from "../../lib/worker-v1.ts";
import { drift } from "../../audit/check.mjs";

export const version = "0.1.16";
export const read = f => JSON.parse(readFileSync(f,"utf8"));
export const state = root => join(root,"workflow-safety");
export const settings = root => read(join(root,"userdata/settings.json"));
export const identity = root => readFileSync(join(root,"userdata/environment-id"),"utf8").trim();
// stock.py places an executable here on every platform: a Node wrapper for
// the macOS app bundle or the snapshotted Linux binary.
export const cli = root => join(state(root),"stock-"+version,"t3");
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

export function checkSource(dir = fileURLToPath(new URL("../../",import.meta.url)), root) {
  let mode;
  if (root) {
    const receipt = join(state(root), "installed.json");
    if (existsSync(receipt)) mode = runtimeMode(root) ? "runtime" : "full";
  }
  const delta = drift(dir, mode);
  if (delta.length) throw Error("Workflow source drift. Review "+delta.join(", "));
}
// The primary may listen on every interface (a Linux service with
// T3CODE_HOST=0.0.0.0) only while it publishes its own loopback origin. The
// worker and relay still bind and require 127.0.0.1 exactly.
export function loopbackPrimary(host) {
  if (host?.host === "127.0.0.1") return true;
  return host?.host === "0.0.0.0" && typeof host.origin === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(host.origin) &&
    (host.port === undefined || host.origin === "http://127.0.0.1:"+host.port);
}
export function disabled(root) {
  const host=read(join(root,"userdata/server-runtime.json"));
  if (!loopbackPrimary(host) || host.serverVersion !== version || !Number.isInteger(host.pid) || host.pid<2)
    throw Error("Expected a local T3 "+version+" server");
  process.kill(host.pid,0);
  if ((settings(root).workflowsEnabled ?? false)!==false) throw Error("Turn off Workflows before setup.");
}
export function openRuns(root) {
  return rows(root,"SELECT run_id AS id,workflow,status FROM workflow_runs WHERE ended_at IS NULL ORDER BY run_id");
}
// A runtime-only installation shares the workflow directory with workflows
// it does not own. Their open runs are not retirement candidates.
export function runtimeMode(root, explicit=false) {
  const file=join(state(root),"installed.json");
  if (!existsSync(file)) return explicit;
  const st=lstatSync(file);
  const runtime=st.isFile() && read(file).mode==="runtime";
  if (runtime && (st.uid !== process.getuid() || (st.mode & 0o077))) throw Error("Expected a private installation receipt");
  if (explicit && !runtime) throw Error("This home has a full package installation. Prepare it without --runtime.");
  return runtime;
}
export function enroll(root,{runtime=false}={}) {
  disabled(root);
  privateDir(state(root));
  const file=join(state(root),"cutover.json");
  const shared=runtimeMode(root,runtime);
  const history=existsSync(join(state(root),"legacy.json")) || existsSync(join(state(root),"retirement-verified.json"));
  // Only a fresh or empty runtime-only registry skips the open-run check. A
  // migration with retired IDs keeps the strict cutover rules.
  const unrelated=shared && !history && (!existsSync(file) || registry(root).size===0);
  if (!unrelated && openRuns(root).length) throw Error("Finish open runs on the previous release before setup.");
  if (!existsSync(file)) {
    if (history)
      throw Error("Historical registry missing. Restore the original cutover record.");
    const environment=identity(root);
    const ids=[];
    const digest=createHash("sha256").update(JSON.stringify([environment,ids])).digest("hex");
    create(file,{environment,ids,digest});
  }
  return registry(root);
}

export const workerSettings = (allowGemini = false) => ({
  projectSettingsFolded: true, providerDisplayNamesMigrated: true, workflowsEnabled:false,
  idleCompaction:"off", compactIdleThreads:false, autoResumeLimitedThreads:false,
  snoozeLimitedThreads:false, fallbackModelSelection:null,
  providerInstances: {
    codex:{driver:"codex",enabled:true},
    claudeAgent:{driver:"claudeAgent",enabled:true},
    ...(allowGemini ? { antigravity:{driver:"antigravity",enabled:true} } : {}),
  },
});
export function prepare(root,port,workerPort,options={}) {
  enroll(root,options);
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
  const allowGemini=quotaPolicy(root).allowGemini;
  if (!existsSync(file)) {
    if (existsSync(join(local,"userdata/statev2.sqlite"))) throw Error("Worker settings missing");
    create(file,workerSettings(allowGemini));
  } else if (allowGemini) {
    const current=settings(local);
    if (current.providerInstances?.antigravity?.driver !== "antigravity" ||
        current.providerInstances?.antigravity?.enabled !== true) {
      assertProfile(current);
      const next={
        ...current,
        providerInstances:{ ...(current.providerInstances ?? {}), antigravity:{driver:"antigravity",enabled:true} },
      };
      assertProfile(next);
      const temp=file+"."+randomUUID();
      writeFileSync(temp, JSON.stringify(next)+"\n", {flag:"wx",mode:0o600,flush:true});
      renameSync(temp, file);
    }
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
