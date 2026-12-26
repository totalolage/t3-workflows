#!/usr/bin/env node
import { join,resolve } from "node:path";
import { realpathSync,statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { serve } from "./run.mjs";
import { state, cli, prepare, checkSource, identity, create, read, openRuns, settings, version, loopbackPrimary } from "./prepare.mjs";
import { workerReady, workerIdle, t3home, address, verifyWorker, rows, workerHome, workerProcessExists, listening } from "../../lib/worker-v1.ts";
import { machineLoad } from "../../lib/machine-load.ts";
import { budget, initialLedger } from "../../lib/model-budget-v1.ts";
import { checkQuota, quotaPolicy } from "../../lib/quota-v1.ts";
import { registry } from "../../lib/retirement-registry.ts";
import { admissionRun } from "../../lib/worker-evidence-v1.ts";

// Only what is certainly not there counts as missing. A folder that may not be read says nothing.
const exists=path=>{ try {statSync(path);return true;} catch(e) {if(e.code==="ENOENT") return false; throw e;} };

// Whether the worker runs at all. Workflows that use only the main server do not need it. Its data folder can outlive it, and
// after a reboot another process can have its number, so its port decides.
export async function workerRuns(root, ready=listening) {
  const file=join(workerHome(root),"userdata/server-runtime.json");
  if(!exists(file)) return false;
  const {pid,port}=read(file)??{};
  // A file that says neither does not show that the worker is gone.
  if(!Number.isSafeInteger(pid) || pid<2 || !Number.isInteger(port) || port<1 || port>65535) throw Error("Unreadable worker descriptor");
  return workerProcessExists(pid) && await ready(port);
}
export function preflight(root,worker=true) {
  checkSource(undefined, root);
  const installed=join(root,"workflows");
  if (realpathSync(installed)!==realpathSync(fileURLToPath(new URL("../../",import.meta.url))))
    throw Error("Run the installed control tool");
  const retired=registry(root);
  const old=openRuns(root).filter(r=>retired.has(r.id));
  const link=worker?verifyWorker(root):null;
  // Desktop updates independently. Check the current local process and route.
  const primary=read(join(root,"userdata/server-runtime.json"));
  const {pid,port,origin}=primary;
  if(!loopbackPrimary(primary) || !Number.isSafeInteger(pid) || pid<2 ||
     !Number.isInteger(port) || port<1 || port>65535 || origin!==address(port) ||
     link && (port===link.port || port===link.workerPort || identity(root)===link.environment))
    throw Error("Incompatible main T3 runtime");
  process.kill(pid,0);
  const providers={};
  const file=join(state(root),"budget.json");
  const failed=exists(file)?budget(root).ledger().failedAt:{};
  const instances={Claude:"claudeAgent",Codex:"codex"};
  try { if (quotaPolicy(root).allowGemini) instances.Gemini="antigravity"; }
  catch(error) { providers.policy=error.message; }
  for (const [p,instance] of Object.entries(instances)) {
    try {checkQuota(root,[p],Date.now()/1000,failed[instance]??-1);providers[p]="ready";}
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
function checkedRelease(root,active,worker) {
  if(worker) {
    verifyWorker(root);
    workerIdle(root);
  }
  const run=admissionRun(root,active.step,active.token);
  const [terminal]=rows(root,"SELECT ended_at FROM workflow_runs WHERE run_id="+quote(run));
  if(!terminal?.ended_at) throw Error("Wait for the owning workflow to end or cancel it first.");
  if(active.spent && run!==active.run) throw Error("Run identity mismatch");
}
// The full stop: ends the turns of all workflow agents on the main server and the worker. Without `now` it only lists them.
// Runs are not cancelled. T3 takes a stopped turn as ended on purpose and does not start its step again by itself.
const OPEN = "('queued','preparing','starting','running','waiting')", DAY = 24 * 60 * 60_000;
const field = (path, of = "t.payload_json") => `CASE WHEN json_valid(${of}) THEN json_extract(${of},'$.${path}') END`;
const [RUNS, THREADS, ITEMS, REQUESTS, PROVIDERS] = ["runs", "threads", "turn_items", "runtime_requests", "provider_threads"].map(x => "orchestration_v2_projection_" + x);
const HELD = `(r.status='queued' AND coalesce(${field("queueHeld", "r.payload_json")},0))`; // in a workflow's own thread it goes only after a person sent something there
// The turn of a thread that ended last, as T3 picks it: a message that still waits, or was taken back unsent, does not count.
const last = thread => `(SELECT l.run_id FROM ${RUNS} l WHERE l.thread_id=${thread} AND l.status<>'queued'
  AND NOT (l.status='cancelled' AND ${field("startedAt", "l.payload_json")} IS NULL)
  ORDER BY l.completed_at IS NULL DESC, l.completed_at DESC, l.ordinal DESC, l.run_id DESC LIMIT 1)`;
// Failures that T3 may still resume, and work left behind by a turn that is over: its end starts another turn. Both are
// written so that T3's own indexes serve them. The databases are large.
const LIMITED = `SELECT i.thread_id, i.run_id, ${field("failure.resetAt", "i.payload_json")} AS reset FROM ${ITEMS} i WHERE i.type='error' AND i.status='failed'
  AND CASE WHEN json_valid(i.payload_json) THEN json_extract(i.payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END`;
const BEHIND = `SELECT p.thread_id FROM ${PROVIDERS} p JOIN ${THREADS} t ON t.thread_id=p.thread_id
    WHERE CASE WHEN json_valid(p.payload_json) THEN json_array_length(p.payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END
      AND coalesce(${field("activeProviderThreadId")},p.provider_thread_id)=p.provider_thread_id
  UNION SELECT i.thread_id FROM ${ITEMS} i JOIN ${RUNS} r ON r.run_id=i.run_id WHERE i.type IN ('command_execution','dynamic_tool','subagent')
    AND i.status IN ('pending','running','waiting') AND r.status<>'rolled_back' AND NOT coalesce(${field("input.persistent", "i.payload_json")},0)`;
// Turns that T3 will go on with later: after a restart it tries again one and then three minutes later when the provider did
// not take the turn. Nothing is open until then. A turn that was stopped on purpose is not started again.
const OWED = `SELECT r.run_id, r.thread_id, e.available_at AS at FROM orchestration_v2_effect_outbox e JOIN ${RUNS} r ON r.run_id=${field("sourceRunId", "e.payload_json")}
  WHERE e.effect_type='provider-runtime.continue' AND e.status IN ('pending','running') AND r.run_id=${last("r.thread_id")}
    AND NOT EXISTS (SELECT 1 FROM ${ITEMS} i WHERE i.run_id=r.run_id AND i.type='run_interrupt_request' AND i.status='completed')`;
// Which of these threads belong to a workflow: it opened them, or an agent of such a thread handed them on. A fork is a
// person's. On the worker every thread belongs to one.
const own = (worker, from) => worker ? `own(id) AS (${from})` : `up(id,at) AS (SELECT thread_id, thread_id FROM (${from}) UNION SELECT up.id, ${field("lineage.parentThreadId")}
    FROM up JOIN ${THREADS} t ON t.thread_id=up.at WHERE ${field("lineage.relationshipToParent")}='subagent'),
  own(id) AS (SELECT up.id FROM up JOIN ${THREADS} t ON t.thread_id=up.at WHERE ${field("workflowRun")} IS NOT NULL)`;
// A turn that T3 went on with in a new one, after a restart or a usage limit, is still the step's turn. The step keeps the first ID.
const WENT_ON = `coalesce(${["restart", "usageLimit"].map(x => field(x + "ContinuationOfRunId", "r.payload_json")).join()})`;
const steps = from => `went(id,at) AS (SELECT run_id, run_id FROM (${from}) UNION SELECT went.id, ${WENT_ON}
    FROM went JOIN ${RUNS} r ON r.run_id=went.at),
  step(id) AS (SELECT id FROM went WHERE at IN (SELECT turn_id FROM workflow_steps WHERE kind='agent'))`;
const FACTS = `r.run_id AS turn, r.thread_id AS thread, r.status, r.requested_at AS since, ${field("title")} AS title, ${field("workflowRun.workflow")} AS workflow`;
const JOINED = `FROM ${RUNS} r JOIN ${THREADS} t ON t.thread_id=r.thread_id`;

// What a server still does for workflows: turns that are not over, threads that T3 will resume after a usage limit or go on
// with after a restart, and threads whose agent left something running.
export function working({ root, worker }, now = Date.now()) {
  const turns = rows(root, `WITH RECURSIVE ${own(worker, `SELECT DISTINCT thread_id FROM ${RUNS} WHERE status IN ${OPEN}`)}
    SELECT ${FACTS} ${JOINED} WHERE r.status IN ${OPEN} AND r.thread_id IN (SELECT id FROM own) AND NOT ${HELD} ORDER BY r.requested_at;`)
    .map(x => ({ ...x, kind: "stop" }));
  // A step can continue a thread that is not the workflow's, for example the owner's. There only the step's own turn counts,
  // also while T3 holds its message: that goes by itself when the owner's turn completes.
  const borrowed = rows(root, `WITH RECURSIVE ${steps(`SELECT run_id FROM ${RUNS} WHERE status IN ${OPEN}`)}
    SELECT ${FACTS} ${JOINED} WHERE r.run_id IN (SELECT id FROM step) AND r.status IN ${OPEN} ORDER BY r.requested_at;`)
    .filter(x => !turns.some(y => y.turn === x.turn)).map(x => ({ ...x, borrowed: 1, kind: x.status === "queued" ? "cancel" : "interrupt" }));
  // Off is T3's default, and T3 leaves defaults out of the file. A thread already set to resume does so either way.
  const recovery = `${field("limitRecovery.runId")} IS r.run_id AND ${field("limitRecovery.resetAt")} IS f.reset`, on = settings(root).autoResumeLimitedThreads === true;
  const limited = rows(root, `WITH RECURSIVE f AS MATERIALIZED (${LIMITED} AND julianday(reset) > julianday('${new Date(now - 30 * DAY).toISOString()}')),
      ${own(worker, "SELECT DISTINCT thread_id FROM f")}, ${steps("SELECT run_id FROM f")}
    SELECT ${FACTS}, f.reset, (${recovery}) AS armed
    ${JOINED} JOIN f ON f.run_id=r.run_id WHERE (r.thread_id IN (SELECT id FROM own) OR r.run_id IN (SELECT id FROM step)) AND r.status='failed' AND r.run_id=${last("r.thread_id")}
      AND julianday(f.reset) > julianday(coalesce(r.completed_at,${field("updatedAt")})) AND t.archived_at IS NULL AND t.deleted_at IS NULL
      AND ${field("settledOverride")} IS NOT 'settled' AND CASE WHEN ${recovery} THEN ${field("limitRecovery.autoResume")} ELSE ${on ? 1 : 0} END
      AND NOT EXISTS (SELECT 1 FROM ${REQUESTS} q WHERE q.thread_id=r.thread_id AND q.status='pending') GROUP BY r.run_id ORDER BY r.requested_at;`)
    // T3 does not start on a reset that is over for more than a day.
    .filter(x => x.armed || Date.parse(x.reset) > now - DAY).map(x => ({ ...x, kind: "stay" }));
  const behind = rows(root, `WITH RECURSIVE ${own(worker, BEHIND)} SELECT ${FACTS} ${JOINED} WHERE r.thread_id IN (SELECT id FROM own)
      AND r.run_id=${last("r.thread_id")} AND r.status IN ('completed','failed','interrupted','cancelled') AND t.deleted_at IS NULL ORDER BY r.requested_at;`)
    .map(x => ({ ...x, kind: "stop", behind: 1 }));
  // These are waited for and stopped once they are there. A start that is prevented leaves the step's turn failed, and T3 would
  // notice that up to ten minutes later and start the step once more.
  const owed = rows(root, `WITH RECURSIVE o AS MATERIALIZED (${OWED}), ${own(worker, "SELECT thread_id FROM o")}, ${steps("SELECT run_id FROM o")}
    SELECT ${FACTS}, o.at, r.thread_id NOT IN (SELECT id FROM own) AS borrowed ${JOINED} JOIN o ON o.run_id=r.run_id
    WHERE (NOT borrowed OR r.run_id IN (SELECT id FROM step)) AND t.deleted_at IS NULL ORDER BY r.requested_at;`)
    .map(x => ({ ...x, kind: "wait" }));
  const seen = new Set();
  return [...turns, ...borrowed, ...limited, ...owed, ...behind].filter(x => !seen.has(x.turn) && seen.add(x.turn));
}

// Steps that T3 still counts as running although their turn is over without a result. T3 starts such a step once more, or asks
// its agent for the result, and holding back new agents prevents neither. With Workflows on (`soon`) that can take minutes: T3
// may be waiting for something that no longer comes. With Workflows off it happens when Workflows is switched on.
// T3's wait follows a turn over a restart, but not over a usage limit: there the first turn stays failed, whatever the resumed one did.
export function restarting({ root, worker }) {
  if (worker) return []; // the relay refuses them there
  const soon = settings(root).workflowsEnabled === true;
  return rows(root, `WITH RECURSIVE went(run,name,at) AS (SELECT s.run_id, s.name, s.turn_id FROM workflow_steps s JOIN workflow_runs w ON w.run_id=s.run_id
        WHERE s.kind='agent' AND s.status='running' AND w.ended_at IS NULL
      UNION SELECT went.run, went.name, r.run_id FROM went JOIN ${RUNS} p ON p.run_id=went.at JOIN ${RUNS} r ON r.thread_id=p.thread_id AND ${field("restartContinuationOfRunId", "r.payload_json")}=p.run_id)
    SELECT r.run_id AS turn, ${field("title")} AS title, w.workflow, w.run_id AS run, went.name AS step ${JOINED} JOIN went ON went.at=r.run_id JOIN workflow_runs w ON w.run_id=went.run
    WHERE r.ordinal=(SELECT max(l.ordinal) FROM went o JOIN ${RUNS} l ON l.run_id=o.at WHERE o.run=went.run AND o.name=went.name)
      AND (r.status='failed' OR r.status='completed' AND ${field("outputSchema", "r.payload_json")} IS NOT NULL AND ${field("output", "r.payload_json")} IS NULL)
    ORDER BY w.workflow, went.name;`).map(x => ({ ...x, soon }));
}

const command = x => ({ commandId: `command:full-stop:${randomUUID()}`, threadId: x.thread, ...({
  stop: { type: "thread.stop", reason: "All workflow agents were stopped" },
  interrupt: { type: "run.interrupt", runId: x.turn, reason: "All workflow agents were stopped" },
  cancel: { type: "queued-run.cancel", runId: x.turn },
  stay: { type: "thread.metadata.update", limitRecovery: { runId: x.turn, resetAt: x.reset, autoResume: false } },
})[x.kind] });

// Sends T3's own commands. What a server refuses shows in the next look.
export async function send({ root, main, worker }, items) {
  const host = read(join(root, "userdata/server-runtime.json"));
  if (!(worker ? host.host === "127.0.0.1" : loopbackPrimary(host)) || !Number.isInteger(host.port) || !workerProcessExists(host.pid)) throw Error("its T3 server is not running");
  const t3 = async (...args) => (await promisify(execFile)(cli(main), [...args, "--base-dir", root],
    { env: { HOME: homedir(), PATH: process.env.PATH, T3CODE_HOME: root }, cwd: root, timeout: 20_000 })).stdout;
  const session = JSON.parse(await t3("auth", "session", "issue", "--ttl", "60s", "--label", "Full stop", "--scope", "orchestration:operate", "--json"));
  try {
    await Promise.all(items.map(async x => {
      const response = await fetch(address(host.port) + "/api/auth/websocket-ticket/rpc", { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${session.token}`, "x-t3-orchestration-protocol": "2" } });
      const { ticket } = await response.json();
      const ws = new WebSocket(`ws://127.0.0.1:${host.port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`);
      await new Promise(done => {
        const timer = setTimeout(done, 10_000);
        for (const type of ["error", "close"]) ws.addEventListener(type, done);
        ws.addEventListener("open", () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload: command(x), headers: [] })));
        ws.addEventListener("message", e => { if ([JSON.parse(e.data)].flat().some(p => p._tag === "Exit" || p._tag === "Defect")) { clearTimeout(timer); done(); } });
      });
      ws.close();
    }));
  } finally { if (/^[^-]/.test(session.sessionId ?? "")) await t3("auth", "session", "revoke", session.sessionId).catch(() => {}); }
}

// A worker whose records may not be read stays in the list, so the full stop says that it is not complete.
const recorded = s => { try { return exists(join(s.root, "userdata/statev2.sqlite")); } catch { return true; } };
export const servers = (root = t3home()) => [{ name: "main server", root, main: root }, { name: "worker", root: workerHome(root), main: root, worker: true }]
  .filter(s => !s.worker || recorded(s));

const line = x => `  ${x.server.name}: ${x.title ?? x.thread}${x.workflow ? ` (${x.workflow})` : ""}, ` + (x.kind === "stay"
  ? `resumes after its usage limit, ${x.reset}` : x.behind ? "its turn is over, but it left something running" : `${x.at ? `T3 goes on with its turn after a restart, ${x.at}` : `${x.status} since ${x.since}`}${x.borrowed ? ", in a thread that is not the workflow's own" : ""}`);

const QUIET = 12_000; // T3 looks for threads to resume every 5 seconds
const LIMIT = 90_000;
const START = 30_000; // how much longer it waits after the time for which T3 planned a start
const AGAIN = 15_000; // a server that did not act on a command gets it again after this long
// Returns whether everything has ended. The last line says so too.
export async function fullStop({ now = false, disarm, on = {} }) {
  const { print, clock, pause, look, tell, list, later } = { print: console.log, clock: Date.now, pause: ms => new Promise(done => setTimeout(done, ms)),
    look: working, later: restarting, tell: send, list: servers(), ...on };
  const asked = new Map(), failed = new Map(); let end = clock() + LIMIT;
  const seen = () => {
    const left = [], steps = [], unread = [];
    for (const server of list) try { left.push(...look(server).map(x => ({ ...x, server }))); steps.push(...later(server)); } catch { unread.push(`${server.name}: its records could not be read`); }
    const over = steps.filter(x => !left.some(y => y.turn === x.turn));
    return { left, unread, soon: over.filter(x => x.soon), after: over.filter(x => !x.soon) };
  };
  const name = steps => { for (const x of steps) print(`  ${x.title} (${x.workflow}, ${x.step}), run ${x.run}`); };
  const comeBack = () => {
    if (soon.length) print("T3 can start these again by itself, also while new agents are held back:");
    name(soon);
    if (after.length) print("T3 starts these once more by itself when Workflows is switched on:");
    name(after);
  };
  let { left, unread, soon, after } = seen(), closed = true;
  if (!now) {
    print(left.length ? "Would stop:" : "No workflow agent is working or about to resume.");
    for (const x of left) print(line(x));
    for (const x of unread) print("  " + x);
    comeBack();
    print(unread.length ? "NOT COMPLETE: a server could not be read. Nothing was changed." : "Nothing was changed. `stop --now` also holds back new agents (disarm) and stops all of these.");
    return !unread.length;
  }
  try { disarm(); print("New agents are held back."); } catch (e) { closed = false; print("New agents could NOT be held back: " + e.message); }
  for (let since = clock(); ; { left, unread, soon, after } = seen()) {
    for (const x of left) {
      const key = x.kind + x.turn;
      if (!asked.has(key)) print((x.kind === "wait" ? "Waiting for" : "Stopping") + line(x));
      if (x.kind === "wait") { asked.set(key, Infinity); end = Math.max(end, Date.parse(x.at) + START); }
    }
    await Promise.all(list.map(async server => {
      const due = left.filter(x => x.server === server && !(asked.get(x.kind + x.turn) > clock() - AGAIN));
      for (const x of due) asked.set(x.kind + x.turn, clock());
      if (due.length) await tell(server, due).then(() => failed.delete(server), e => { failed.set(server, `${server.name}: ${e.message}`); });
    }));
    const busy = left.length || unread.length || soon.length;
    if (busy) since = clock();
    if (!busy && clock() - since >= QUIET) break;
    // What ended just before the limit still gets its quiet time.
    if (clock() >= end && busy) {
      for (const x of left) print("Still there" + line(x));
      for (const x of [...unread, ...failed.values()]) print("  " + x);
      break;
    }
    await pause(1000);
  }
  comeBack();
  if (soon.length) print("Run `stop --now` again once they have started, or end such a run with `t3 workflow cancel <run>`.");
  const good = closed && !left.length && !unread.length && !soon.length;
  print(good ? after.length ? "ALL STOPPED FOR NOW. Run `stop --now` again right after you switch Workflows on." : "ALL STOPPED. Nothing started again. `arm` lets agents start again."
    : `NOT ALL STOPPED: ${[left.length && `${left.length} did not end`, soon.length && `${soon.length} can start again`, unread.length && "a server could not be read", !closed && "new agents can still start"].filter(Boolean).join(", ")}. See above.`);
  return good;
}
export async function control([action,...args],root=t3home(),on={}) {
  const gate=budget(root);
  const file=join(state(root),"budget.json");
  const disarm=()=>{if(exists(file)) gate.setArmed(false);};
  if(action==="stop" && (!args.length || args.length===1 && args[0]==="--now")){
    if(!await fullStop({now:args.length===1,disarm,on:{list:servers(root),...on}})) process.exitCode=1;
    return;
  }
  if(action==="disarm" && !args.length){
    disarm();
    console.log("Admission closed. In-flight work may still complete.");
    return;
  }
  if(action==="inspect" && !args.length){
    const ledger=exists(file)?gate.ledger():initialLedger();
    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:ledger.armed,
      charged:ledger.calls.length, blocked:ledger.blocked.map(({provider,step})=>({provider,step})),
      leases:ledger.active.map(({step,run,spent,token,provider,uncertain})=>({
        step,run,spent,lease:token,provider,uncertain:!!uncertain
      }))},null,2));
    return;
  }
  const runtime=action==="prepare" && args[0]==="--runtime";
  if(runtime) args=args.slice(1);
  if(action==="prepare" && [0,2].includes(args.length)){
    checkSource(undefined, root);
    if(!exists(cli(root))) throw Error("Install the verified stock runtime first.");
    const [port,workerPort]=args.length?args.map(Number):[48731,48730];
    prepare(root,port,workerPort,{runtime});
    console.log("Worker data prepared. No models enabled.");
    return;
  }
  if(action==="serve") {
    const pairing=args[0]==="--pair";
    return serve(root,{ pairing, folders:pairing?args.slice(1):args });
  }
  if(action==="release" && args.length===1){
    const worker=await workerRuns(root);
    gate.release(args[0],active=>checkedRelease(root,active,worker));
    console.log("Released the inspected terminal lease. Admission is still closed.");
    return;
  }
  if((action==="check" || action==="arm") && !args.length){
    const worker=await workerRuns(root);
    const {link,providers,retiring,held}=preflight(root,worker);
    if(worker) await probe(link);
    const load=await machineLoad();
    const {running,current}=!worker?{running:0,current:exists(file)?gate.ledger():initialLedger()}
      :exists(file)?gate.inspect():{running:workerReady(root,[]),current:initialLedger()};
    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:current.armed,retiring,held,
      worker:worker?"ready":"not running",running,reservations:current.active.length,quotaStops:current.blocked.length,
      unconfirmed:current.active.filter(p=>p.uncertain).length,load,providers},null,2));
    if(action==="check") return;
    if(retiring || held) throw Error("Retire the historical runs with model dispatch closed first.");
    if(!Object.values(providers).includes("ready")) throw Error("No eligible quota readings");
    if(!exists(file)) create(file,initialLedger());
    gate.setArmed(true,()=>{
      if(worker) workerIdle(root);
      const current=preflight(root,worker);
      if(current.retiring || current.held) throw Error("Legacy runs still open");
    });
    console.log("Manual admission enabled. Each turn must pass its provider checks.");
    return;
  }
  throw Error("Use prepare [--runtime] [relayPort workerPort], serve [--pair] [project paths], check, inspect, stop [--now], disarm, release <inspected-lease> or arm.");
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  control(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
