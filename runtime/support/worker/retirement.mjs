// Read-only T3 and connector checks, followed only on explicit acceptance by
// one private receipt. No journal mutation, cancellation, subscription or ack.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { registry } from "../../lib/retirement-registry.ts";
import { rows } from "../../lib/worker-v1.ts";
import { read, create, state, checkSource } from "./prepare.mjs";

function connectors() {
  const cmd = ["/opt/homebrew/bin/exangelos", join(homedir(),".local/bin/exangelos"), "/usr/local/bin/exangelos"].find(p=>existsSync(p));
  if (!cmd) throw Error("The connector inventory is unavailable");
  return JSON.parse(execFileSync(cmd, ["list","--all","--json"], {
    stdio:["ignore","pipe","pipe"], encoding:"utf8", maxBuffer:64*1024*1024, timeout:30000,
  }));
}
function definitions() {
  return JSON.parse(execFileSync(process.execPath, ["audit/inventory.mjs","--cleanup"], {
    cwd:new URL("../../",import.meta.url), encoding:"utf8",
  }));
}

export function verifyRetirement(root, retired, registered, list=connectors) {
  const backup=read(join(state(root),"legacy.json"));
  if (retired.size !== Object.keys(backup.runs).length || !backup.subs) throw Error("Missing historical inventory");
  if (!retired.size) return;
  const watches=new Set(Object.keys(backup.subs));
  // Registry IDs have already passed the exact hex validation in registry().
  const ids=[...retired].map(id=>"'"+id+"'").join(",");
  const closed=rows(root, "SELECT r.run_id AS id, r.workflow,r.version,r.status,r.ended_at, " +
    "json_extract(r.input_json,'$.ownerWatch') AS extra, " +
    "(SELECT status FROM workflow_steps WHERE run_id=r.run_id AND name='onEnd') AS cleanup, " +
    "EXISTS(SELECT 1 FROM workflow_waits WHERE run_id=r.run_id) AS waiting, " +
    "EXISTS(SELECT 1 FROM workflow_pool_places WHERE run_id=r.run_id) AS pooled, " +
    "EXISTS(SELECT 1 FROM workflow_store WHERE (key LIKE '%/lease/%' AND json_extract(value_json,'$.runId')=r.run_id) " +
    " OR (key LIKE '%/owner-watch/%' AND json_extract(value_json,'$')=r.run_id)) AS leased " +
    "FROM workflow_runs r WHERE run_id IN ("+ids+")");
  if (closed.length!==retired.size) throw Error("Missing historical run");
  for (const r of closed) {
    const cleanup=registered[r.workflow+"@"+r.version];
    if (!r.ended_at || !["cancelled","stopped","completed"].includes(r.status) || backup.runs[r.id]!==r.workflow ||
        typeof cleanup!=="boolean" || (cleanup || r.cleanup!=null) && r.cleanup!=="completed" ||
        r.waiting || r.pooled || r.leased) throw Error("Historical work or cleanup still outstanding");
    if (r.workflow==="deliver-ticket" && r.extra) watches.add(r.extra);
  }
  const found=list();
  if (!Array.isArray(found)) throw Error("Invalid connector inventory");
  const seen=new Set();
  for (const s of found) {
    const target=s.wakeTarget;
    if (!watches.has(s.id) && !(target?.harness==="t3-workflow" && retired.has(target.sessionId?.split("/")[0]))) continue;
    if (seen.has(s.id) || !["Expired","Cancelled"].includes(s.state?._tag))
      throw Error("Retiring connector is not confirmed inactive");
    seen.add(s.id);
  }
  for (const id of watches) if (!seen.has(id)) throw Error("Cannot verify a historical connector");
}

export function acceptRetirement(root) {
  checkSource();
  const retired=registry(root);
  if (!retired.held) throw Error("No pending retirement");
  const file=join(state(root),"budget.json");
  if (existsSync(file)) {
    const ledger=read(file);
    if (ledger.armed!==false || ledger.active!==null || ledger.blocked) throw Error("Inspect and disarm the model budget first");
  }
  verifyRetirement(root,retired,definitions());
  create(join(state(root),"retirement-verified.json"), {environment:retired.environment,digest:retired.digest});
}
