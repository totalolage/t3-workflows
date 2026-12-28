#!/usr/bin/env node
// The control tool of an installation: may agents start, and the full stop.
// The installer publishes this file, quota.ts and quota-events.ts into the installation root. The lib/ and audit/ files there
// stay at the version of an earlier release, because the versions registered from the root load them. So import from those
// folders only what their earlier copies export as well (test/support/installed-root). Everything else belongs in this folder,
// and a new file here in TOOL of online.py.
import { join,resolve } from "node:path";
import { lstatSync,readFileSync,realpathSync,renameSync,statSync,writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { rows, t3home } from "../../lib/worker-v1.ts";
import { machineLoad } from "../../lib/machine-load.ts";
import { checkQuota,quotaPolicy } from "./quota.ts";
import { registry } from "../../lib/retirement-registry.ts";
import * as audit from "../../audit/check.mjs";

const read=file=>JSON.parse(readFileSync(file,"utf8"));
const state=root=>join(root,"workflow-safety");
const settings=root=>read(join(root,"userdata/settings.json"));
// stock.py puts an executable there on every platform: a Node wrapper for the macOS app bundle, or the copied Linux binary.
const cli=root=>join(state(root),"stock-0.1.16","t3");
const address=port=>"http://127.0.0.1:"+port;
const quote=s=>"'"+String(s).replaceAll("'","''")+"'";
// Only what is certainly not there counts as missing. A folder that may not be read says nothing.
const exists=path=>{ try {statSync(path);return true;} catch(e) {if(e.code==="ENOENT") return false; throw e;} };
// After a reboot the PID in a runtime file can belong to another user's process.
function alive(pid) {
  try {process.kill(pid,0);return true;}
  catch(e) {if(e.code==="ESRCH" || e.code==="EPERM") return false; throw e;}
}
// The server may listen on every interface, as a Linux service does, only while it publishes its own loopback origin.
export function loopbackPrimary({host,port,origin}) {
  return host==="127.0.0.1" || host==="0.0.0.0" && typeof origin==="string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) &&
    (port===undefined || origin===address(port));
}
function privateDir(dir) {
  const st=lstatSync(dir);
  if(!st.isDirectory() || (st.mode & 0o077) || st.uid!==process.getuid()) throw Error("Expected an owner-only directory: "+dir);
}

// ---------- the switch ----------
// workflow-safety/budget.json, format 2. `armed` says whether agents may start. The rest was the ledger of the second T3 server
// that earlier releases sent their agents to: `active` holds permits for turns, `blocked` turns that met a usage limit.
// Installed earlier releases still read this file, so nothing but `armed` is ever changed.
const file=root=>join(state(root),"budget.json");
const EMPTY={version:2,armed:false,active:[],blocked:[],calls:[],failedAt:{}};
function ledger(root,now=Date.now()/1000) {
  if(!exists(file(root))) return EMPTY;
  const value=read(file(root)), past=at=>Number.isFinite(at) && at>=0 && at<=now;
  // The format before 2 had one slot. It is taken over when that is empty and agents are held back.
  const book=value?.armed===false && value.active===null && !value.blocked && value.version===undefined && Array.isArray(value.calls)
    ? {...EMPTY,calls:value.calls} : value;
  if(book?.version!==2 || typeof book.armed!=="boolean" || !Array.isArray(book.active) || !Array.isArray(book.blocked) ||
     !book.failedAt || typeof book.failedAt!=="object" || Array.isArray(book.failedAt) || !Object.values(book.failedAt).every(past) ||
     !Array.isArray(book.calls) || !book.calls.every(past)) throw Error("Invalid workflow ledger");
  const tokens=new Set();
  for(const entry of [...book.active,...book.blocked]) {
    if(!entry?.token || !entry.step || !entry.provider || tokens.has(entry.token)) throw Error("Invalid workflow permit");
    tokens.add(entry.token);
  }
  return book;
}
// One writer at a time. The lock on this empty database ends with its process, also after a crash or a power loss.
function setArmed(root,armed,confirm=()=>{}) {
  const dir=state(root), db=new DatabaseSync(join(dir,"budget-mutex.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    if(exists(join(dir,"install.lock")) || exists(join(dir,"lock"))) throw Error("Workflow install or legacy budget change in progress");
    const book=ledger(root);
    confirm(book);
    const next=join(dir,randomUUID());
    writeFileSync(next,JSON.stringify({...book,armed}),{flag:"wx",mode:0o600,flush:true});
    renameSync(next,file(root));
  } finally {db.close();}
}
// The permits and quota stops still in the file, each with its run. `open`: whether that run is, null when it is not known
// which run an entry belongs to. It got its run only when a permit was used. Before that only the journal of the run has it:
// first in budget/readiness/<attempt>/<step>, as the token of the permit or of the quota stop, then in budget/admit/<step>.
function leftovers(root,book) {
  const journaled=({step,token})=>{
    const found=rows(root,`SELECT DISTINCT run_id FROM workflow_steps WHERE (name=${quote("budget/admit/"+step)}
      OR name>='budget/readiness/' AND name<'budget/readiness0' AND substr(name,-length(${quote("/"+step)}))=${quote("/"+step)})
      AND status='completed' AND instr(result_json,${quote(token)})>0 LIMIT 2`);
    return found.length===1 ? found[0].run_id : null;
  };
  const entry=(kind,{step,provider,token},run)=>{
    const [row]=run ? rows(root,`SELECT workflow, ended_at FROM workflow_runs WHERE run_id=${quote(run)}`) : [];
    return {kind,step,provider,token,run:run??null,workflow:row?.workflow??null,open:run ? !!row && !row.ended_at : null};
  };
  return [...book.active.map(x=>entry("permit",x,x.run || journaled(x))),
    ...book.blocked.map(x=>entry("quota stop",x,x.failure?.run || journaled(x)))];
}
function nothingOpen(root,book) {
  const left=leftovers(root,book), open=left.filter(x=>x.open), unknown=left.filter(x=>x.open===null);
  const problems=[...new Map(open.map(x=>[x.run,x])).values()].map(x=>`Run ${x.run} (${x.workflow}) is still open and has a ${x.kind} of the `+
    `second T3 server of earlier releases, for step ${x.step}. Let it end, or cancel it with \`t3 workflow cancel ${x.run}\`.`)
    .concat(unknown.map(x=>`The ${x.kind} ${x.token} for step ${x.step} names no run, and the journal does not show exactly one that it belongs to.`));
  if(problems.length) throw Error(problems.join("\n"));
}

export function preflight(root) {
  const installed=fileURLToPath(new URL("../../",import.meta.url));
  const receipt=join(state(root),"installed.json");
  const mode=exists(receipt) ? read(receipt).mode==="runtime" ? "runtime" : "full" : undefined;
  // Earlier copies of audit/check.mjs have no drift(). They are only in full installations.
  const drift=audit.drift ? audit.drift(installed,mode) : audit.changed(read(join(installed,"audit/runtime.json")),audit.inventory(installed));
  if(drift.length) throw Error("Workflow source drift. Review "+drift.join(", "));
  if(realpathSync(join(root,"workflows"))!==realpathSync(installed)) throw Error("Run the installed control tool");
  const retired=registry(root);
  const retiring=rows(root,"SELECT run_id FROM workflow_runs WHERE ended_at IS NULL").filter(r=>retired.has(r.run_id)).length;
  // Desktop updates independently. Check the current local process and route.
  const primary=read(join(root,"userdata/server-runtime.json")), {pid,port,origin}=primary;
  if(!loopbackPrimary(primary) || !Number.isSafeInteger(pid) || pid<2 || !Number.isInteger(port) || port<1 || port>65535 || origin!==address(port))
    throw Error("Incompatible main T3 runtime");
  process.kill(pid,0);
  const {failedAt}=ledger(root), providers={};
  const instances={Claude:"claudeAgent",Codex:"codex"};
  try {if(quotaPolicy(root).allowGemini) instances.Gemini="antigravity";}
  catch(error) {providers.policy=error.message;}
  for(const [name,id] of Object.entries(instances)) {
    try {checkQuota(root,[name],Date.now()/1000,failedAt[id]??-1);providers[name]="ready";}
    catch(error) {providers[name]=error.message;}
  }
  return {providers,retiring,held:retired.held};
}

// ---------- the full stop ----------
// Ends the turns of all workflow agents. Without `now` it only lists them.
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
// Since 0.1.18 T3 also tries a resumed turn again that met a limit without a later reset: 2, 5 and 15 minutes after its end, by
// how many such turns in a row there were. Then it gives up. `n` counts them, up to the one that is too many.
const RETRY = [2, 5, 15], ended = "coalesce(r.completed_at,r.requested_at)", source = field("usageLimitContinuationOfRunId", "r.payload_json");
const REFUSED = `r.status='failed' AND ${source} IS NOT NULL AND coalesce((SELECT ${field("failure.class", "e.payload_json")}='usage_limit'
    AND NOT coalesce(julianday(${field("failure.resetAt", "e.payload_json")}) > julianday(${ended}),0) FROM ${ITEMS} e
  WHERE e.thread_id=r.thread_id AND e.run_id=r.run_id AND e.type='error' AND e.status='failed' AND e.node_id IS ${field("rootNodeId", "r.payload_json")}
  ORDER BY e.updated_at DESC, e.ordinal DESC, e.turn_item_id DESC LIMIT 1),0)`;
const refusals = since => `l AS MATERIALIZED (${LIMITED}),
  f(run_id,thread_id,at,n) AS (SELECT r.run_id, r.thread_id, ${source}, 1 FROM ${RUNS} r WHERE r.run_id IN (SELECT run_id FROM l)
      AND julianday(${ended}) > julianday('${since}') AND r.run_id=${last("r.thread_id")} AND ${REFUSED}
    UNION ALL SELECT f.run_id, f.thread_id, ${source}, f.n+1 FROM f JOIN ${RUNS} r ON r.run_id=f.at AND r.thread_id=f.thread_id
      WHERE f.n<=${RETRY.length} AND ${REFUSED})`;
// A version that is not known counts as a new one: a thread too many is reported, one too few is not.
const retries = root => { try { return !["0.1.16", "0.1.17"].includes(read(join(root, "userdata/server-runtime.json")).serverVersion); } catch { return true; } };
// Turns that T3 will go on with later: after a restart it tries again one and then three minutes later when the provider did
// not take the turn. Nothing is open until then. A turn that was stopped on purpose is not started again.
const OWED = `SELECT r.run_id, r.thread_id, e.available_at AS at FROM orchestration_v2_effect_outbox e JOIN ${RUNS} r ON r.run_id=${field("sourceRunId", "e.payload_json")}
  WHERE e.effect_type='provider-runtime.continue' AND e.status IN ('pending','running') AND r.run_id=${last("r.thread_id")}
    AND NOT EXISTS (SELECT 1 FROM ${ITEMS} i WHERE i.run_id=r.run_id AND i.type='run_interrupt_request' AND i.status='completed')`;
// Which of these threads belong to a workflow: it opened them, or an agent of such a thread handed them on. A fork is a person's.
const own = from => `up(id,at) AS (SELECT thread_id, thread_id FROM (${from}) UNION SELECT up.id, ${field("lineage.parentThreadId")}
    FROM up JOIN ${THREADS} t ON t.thread_id=up.at WHERE ${field("lineage.relationshipToParent")}='subagent'),
  own(id) AS (SELECT up.id FROM up JOIN ${THREADS} t ON t.thread_id=up.at WHERE ${field("workflowRun")} IS NOT NULL)`;
// A turn that T3 went on with in a new one, after a restart or a usage limit, is still the step's turn. The step keeps the first ID.
const WENT_ON = `coalesce(${["restart", "usageLimit"].map(x => field(x + "ContinuationOfRunId", "r.payload_json")).join()})`;
const steps = from => `went(id,at) AS (SELECT run_id, run_id FROM (${from}) UNION SELECT went.id, ${WENT_ON}
    FROM went JOIN ${RUNS} r ON r.run_id=went.at),
  step(id) AS (SELECT id FROM went WHERE at IN (SELECT turn_id FROM workflow_steps WHERE kind='agent'))`;
const FACTS = `r.run_id AS turn, r.thread_id AS thread, r.status, r.requested_at AS since, ${field("title")} AS title, ${field("workflowRun.workflow")} AS workflow`;
const JOINED = `FROM ${RUNS} r JOIN ${THREADS} t ON t.thread_id=r.thread_id`;

// What the server still does for workflows: turns that are not over, threads that T3 will resume after a usage limit or go on
// with after a restart, and threads whose agent left something running.
export function working({ root }, now = Date.now()) {
  const turns = rows(root, `WITH RECURSIVE ${own(`SELECT DISTINCT thread_id FROM ${RUNS} WHERE status IN ${OPEN}`)}
    SELECT ${FACTS} ${JOINED} WHERE r.status IN ${OPEN} AND r.thread_id IN (SELECT id FROM own) AND NOT ${HELD} ORDER BY r.requested_at;`)
    .map(x => ({ ...x, kind: "stop" }));
  // A step can continue a thread that is not the workflow's, for example the owner's. There only the step's own turn counts,
  // also while T3 holds its message: that goes by itself when the owner's turn completes.
  const borrowed = rows(root, `WITH RECURSIVE ${steps(`SELECT run_id FROM ${RUNS} WHERE status IN ${OPEN}`)}
    SELECT ${FACTS} ${JOINED} WHERE r.run_id IN (SELECT id FROM step) AND r.status IN ${OPEN} ORDER BY r.requested_at;`)
    .filter(x => !turns.some(y => y.turn === x.turn)).map(x => ({ ...x, borrowed: 1, kind: x.status === "queued" ? "cancel" : "interrupt" }));
  // Off is T3's default, and T3 leaves defaults out of the file. A thread already set to resume does so either way.
  const known = `${field("limitRecovery.runId")} IS r.run_id`, resumes = field("limitRecovery.autoResume"), recovery = `${known} AND ${field("limitRecovery.resetAt")} IS f.reset`;
  const on = settings(root).autoResumeLimitedThreads === true;
  const since = new Date(now - 30 * DAY).toISOString(), ours = "(r.thread_id IN (SELECT id FROM own) OR r.run_id IN (SELECT id FROM step))";
  const resumable = `t.archived_at IS NULL AND t.deleted_at IS NULL AND ${field("settledOverride")} IS NOT 'settled'
      AND NOT EXISTS (SELECT 1 FROM ${REQUESTS} q WHERE q.thread_id=r.thread_id AND q.status='pending')`;
  // T3 does not start on a reset that is over for more than a day.
  const planned = x => x.armed || Date.parse(x.reset) > now - DAY;
  const limited = rows(root, `WITH RECURSIVE f AS MATERIALIZED (${LIMITED} AND julianday(reset) > julianday('${since}')),
      ${own("SELECT DISTINCT thread_id FROM f")}, ${steps("SELECT run_id FROM f")}
    SELECT ${FACTS}, f.reset, (${recovery}) AS armed
    ${JOINED} JOIN f ON f.run_id=r.run_id WHERE ${ours} AND r.status='failed' AND r.run_id=${last("r.thread_id")}
      AND julianday(f.reset) > julianday(coalesce(r.completed_at,${field("updatedAt")})) AND ${resumable}
      AND CASE WHEN ${recovery} THEN ${resumes} ELSE ${on ? 1 : 0} END GROUP BY r.run_id ORDER BY r.requested_at;`)
    .filter(planned).map(x => ({ ...x, kind: "stay" }));
  // T3 writes its time for the next try into the thread only at its next look, and takes no other time in a command. So the
  // time is worked out here as T3 does it. A resume that was set for the thread alone also holds for the next try.
  const refused = !retries(root) ? [] : rows(root, `WITH RECURSIVE ${refusals(since)}, ${own("SELECT thread_id FROM f")}, ${steps("SELECT run_id FROM f")}
    SELECT ${FACTS}, ${ended} AS ended, max(f.n) AS n, (${known}) AS armed
    ${JOINED} JOIN f ON f.run_id=r.run_id WHERE ${ours} AND ${resumable}
      AND CASE WHEN ${known} THEN ${resumes} WHEN ${field("limitRecovery.runId")} IS ${source} AND ${resumes} THEN 1 ELSE ${on ? 1 : 0} END
    GROUP BY r.run_id HAVING max(f.n)<=${RETRY.length} ORDER BY r.requested_at;`)
    .map(x => ({ ...x, reset: new Date(Date.parse(x.ended) + RETRY[x.n - 1] * 60_000).toISOString() }))
    .filter(planned).map(x => ({ ...x, kind: "stay" }));
  const behind = rows(root, `WITH RECURSIVE ${own(BEHIND)} SELECT ${FACTS} ${JOINED} WHERE r.thread_id IN (SELECT id FROM own)
      AND r.run_id=${last("r.thread_id")} AND r.status IN ('completed','failed','interrupted','cancelled') AND t.deleted_at IS NULL ORDER BY r.requested_at;`)
    .map(x => ({ ...x, kind: "stop", behind: 1 }));
  // These are waited for and stopped once they are there. A start that is prevented leaves the step's turn failed, and T3 would
  // notice that up to ten minutes later and start the step once more.
  const owed = rows(root, `WITH RECURSIVE o AS MATERIALIZED (${OWED}), ${own("SELECT thread_id FROM o")}, ${steps("SELECT run_id FROM o")}
    SELECT ${FACTS}, o.at, r.thread_id NOT IN (SELECT id FROM own) AS borrowed ${JOINED} JOIN o ON o.run_id=r.run_id
    WHERE (NOT borrowed OR r.run_id IN (SELECT id FROM step)) AND t.deleted_at IS NULL ORDER BY r.requested_at;`)
    .map(x => ({ ...x, kind: "wait" }));
  const seen = new Set();
  return [...turns, ...borrowed, ...refused, ...limited, ...owed, ...behind].filter(x => !seen.has(x.turn) && seen.add(x.turn));
}

// Steps that T3 still counts as running although their turn is over without a result. T3 starts such a step once more, or asks
// its agent for the result, and holding back new agents prevents neither. With Workflows on (`soon`) that can take minutes: T3
// may be waiting for something that no longer comes. With Workflows off it happens when Workflows is switched on.
// T3's wait follows a turn over a restart, but not over a usage limit: there the first turn stays failed, whatever the resumed one did.
export function restarting({ root }) {
  const soon = settings(root).workflowsEnabled === true;
  return rows(root, `WITH RECURSIVE went(run,name,at) AS (SELECT s.run_id, s.name, s.turn_id FROM workflow_steps s JOIN workflow_runs w ON w.run_id=s.run_id
        WHERE s.kind='agent' AND s.status='running' AND w.ended_at IS NULL
      UNION SELECT went.run, went.name, r.run_id FROM went JOIN ${RUNS} p ON p.run_id=went.at JOIN ${RUNS} r ON r.thread_id=p.thread_id AND ${field("restartContinuationOfRunId", "r.payload_json")}=p.run_id)
    SELECT r.run_id AS turn, ${field("title")} AS title, w.workflow, w.run_id AS run, went.name AS step ${JOINED} JOIN went ON went.at=r.run_id JOIN workflow_runs w ON w.run_id=went.run
    WHERE r.ordinal=(SELECT max(l.ordinal) FROM went o JOIN ${RUNS} l ON l.run_id=o.at WHERE o.run=went.run AND o.name=went.name)
      AND (r.status='failed' OR r.status='completed' AND ${field("outputSchema", "r.payload_json")} IS NOT NULL AND ${field("output", "r.payload_json")} IS NULL)
    ORDER BY w.workflow, went.name;`).map(x => ({ ...x, soon }));
}

export const command = x => ({ commandId: `command:full-stop:${randomUUID()}`, threadId: x.thread, ...({
  stop: { type: "thread.stop", reason: "All workflow agents were stopped" },
  interrupt: { type: "run.interrupt", runId: x.turn, reason: "All workflow agents were stopped" },
  cancel: { type: "queued-run.cancel", runId: x.turn },
  stay: { type: "thread.metadata.update", limitRecovery: { runId: x.turn, resetAt: x.reset, autoResume: false } },
})[x.kind] });

// Sends T3's own commands. What a server refuses shows in the next look.
export async function send({ root }, items) {
  const host = read(join(root, "userdata/server-runtime.json"));
  if (!loopbackPrimary(host) || !Number.isInteger(host.port) || !alive(host.pid)) throw Error("its T3 server is not running");
  const t3 = async (...args) => (await promisify(execFile)(cli(root), [...args, "--base-dir", root],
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

export const servers = (root = t3home()) => [{ name: "main server", root }];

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
  const disarm=()=>{if(exists(file(root))) setArmed(root,false);};
  if(action==="stop" && (!args.length || args.length===1 && args[0]==="--now")){
    if(!await fullStop({now:args.length===1,disarm,on:{list:servers(root),...on}})) process.exitCode=1;
    return;
  }
  if(action==="disarm" && !args.length){
    disarm();
    console.log("New agents are held back. Turns that already run go on.");
    return;
  }
  if(action==="inspect" && !args.length){
    const book=ledger(root);
    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:book.armed,leftovers:leftovers(root,book)},null,2));
    return;
  }
  if((action==="check" || action==="arm") && !args.length){
    const {providers,retiring,held}=preflight(root);
    console.log(JSON.stringify({enabled:settings(root).workflowsEnabled===true,armed:ledger(root).armed,retiring,held,
      load:await machineLoad(),providers},null,2));
    if(action==="check") return;
    if(retiring || held) throw Error("Retire the historical runs first, while agents are held back.");
    if(!Object.values(providers).includes("ready")) throw Error("No eligible quota readings");
    privateDir(state(root));
    setArmed(root,true,book=>{
      nothingOpen(root,book);
      const now=preflight(root);
      if(now.retiring || now.held) throw Error("Legacy runs still open");
    });
    console.log("Agents may start.");
    return;
  }
  throw Error("Use check, inspect, stop [--now], disarm or arm.");
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  control(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
}
