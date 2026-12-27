// operation-progress-v2 against a fixture statev2.sqlite and validate-at-sha job files in a temporary T3CODE_HOME.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "op-progress-"));
process.env.T3CODE_HOME = HOME;
const { activeOperations } = await import("../lib/operation-progress-v2.ts");

// What an overlay adds for a workflow of its own.
const { rules, readRules } = await import("../lib/operation-rules-v1.ts");
const commands = { ...rules.commands, "example-drive": ["post-push-", "restack-push-", "ci-push-", "merge-do-"] };

const DB = join(HOME, "userdata", "statev2.sqlite");
const ROOT = join(HOME, "validate-at-sha");
const now = Date.now();
const ago = mins => new Date(now - mins * 60_000).toISOString();
const q = v => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const sql = text => execFileSync("/usr/bin/sqlite3", [DB, text]);

mkdirSync(join(HOME, "userdata"), { recursive: true });
sql(`
CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, workflow TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE workflow_steps (run_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, detail TEXT, thread_id TEXT, started_at TEXT NOT NULL, ended_at TEXT,
  environment_id TEXT, result_json TEXT, said TEXT, turn_id TEXT, PRIMARY KEY (run_id, name));
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER);
INSERT INTO orchestration_v2_projection_runs VALUES ('turn-old','th-a',1),('turn-a','th-a',2),('continued','th-a',3),('other','th-other',4);
CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT,
  node_id TEXT, provider_thread_id TEXT, provider_turn_id TEXT, parent_item_id TEXT, ordinal INTEGER NOT NULL,
  type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL,
  inline_work_output INTEGER NOT NULL DEFAULT 0);`);

const runs = [], steps = [], items = [];
const run = (id, workflow, status = "running", ended = null) => runs.push([id, workflow, status, ago(120), ended]);
const step = (runId, name, kind, o = {}) => steps.push([runId, name, kind, o.status ?? "running", o.attempts ?? 1,
  o.thread ?? null, o.started ?? ago(60), o.ended ?? null, o.turn ?? null]);
let n = 0;
const item = (thread, turn, status, updated) => items.push([`i${n++}`, thread, turn, n, "command_execution", status, updated,
  JSON.stringify({ command: "SECRET-COMMAND", text: "SECRET-MESSAGE" })]);

run("r-agent", "example-drive");
step("r-agent", "fix-1", "agent", { thread: "th-a", turn: "turn-a", attempts: 2, started: ago(50) });
item("th-a", "turn-a", "completed", ago(40));
item("th-a", "turn-a", "failed", ago(30));
item("th-a", "turn-a", "running", ago(20));
item("th-a", "turn-a", "pending", ago(25));
item("th-a", "continued", "running", ago(2));
item("th-other", "other", "running", ago(1));
item("th-a", "turn-old", "completed", ago(1)); // same thread, earlier turn
item("th-other", "turn-a", "completed", ago(1)); // same turn id, other thread
run("r-wait", "example-check", "waiting");
step("r-wait", "verify-1", "agent", { thread: "th-w", turn: null, started: ago(45) });
step("r-wait", "wake-3", "wait");
run("r-paused", "example-check", "paused");
step("r-paused", "verify-1", "agent", { thread: "th-p", turn: "t" });
run("r-done", "example-drive", "completed", ago(1));
step("r-done", "fix-1", "agent", { thread: "th-d", turn: "t" });
run("r-ended", "example-drive", "running", ago(1));
step("r-ended", "fix-1", "agent", { thread: "th-e", turn: "t" });
run("r-mixed", "example-drive");
step("r-mixed", "fix-0", "agent", { status: "completed", thread: "th-m", turn: "t", ended: ago(10) });
step("r-mixed", "fix-2", "agent", { status: "running", thread: "th-m", turn: "t2" });
step("r-mixed", "fix-3", "agent", { status: "running", thread: "th-m", turn: "t3", ended: ago(5) });
run("r-self1", "operation-watch");
step("r-self1", "check-1", "agent", { thread: "th-s", turn: "t" });
run("r-self2", "operation-check");
step("r-self2", "assess", "agent", { thread: "th-s2", turn: "t" });
run("r-cmd", "example-drive");
for (const name of ["post-push-4-1", "restack-push-6-2", "ci-push-2", "merge-do-9", "fetch-pr-1", "classify-1"]) step("r-cmd", name, "step", { attempts: 6 });
step("r-cmd", "merge-do-wait", "wait");
run("r-emoji", "example-launch");
for (const name of ["🚀deploy-1", "🚀check-1", "re-🚀deploy-1"]) step("r-emoji", name, "step");
run("r-cw", "conversation-watch", "waiting");
step("r-cw", "classify-3", "step");
step("r-cw", "post-push-1", "step");
run("r-dot", "dotfiles-repair");
step("r-dot", "reconcile", "step");
run("r-cmd-done", "example-drive", "completed", ago(1));
step("r-cmd-done", "merge-do-1", "step");

const values = rows => rows.map(r => `(${r.map(q).join(",")})`).join(",");
sql(`INSERT INTO workflow_runs VALUES ${values(runs)};
INSERT INTO workflow_steps (run_id, name, kind, status, attempts, thread_id, started_at, ended_at, turn_id) VALUES ${values(steps)};
INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES ${values(items)};`);

// validate-at-sha job directories.
const deadPid = spawnSync("/usr/bin/true").pid;
const job = (id, files, status = "running") => {
  sql(`INSERT INTO workflow_runs VALUES (${q(id)}, 'validate-at-sha', ${q(status)}, ${q(ago(90))}, NULL)`);
  const dir = join(ROOT, id);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
};
const { bootId } = await import("../lib/boot-v1.ts");
const launched = (startedAt, extra = {}) => ({
  "job.json": {boot:bootId()},
  "preflight.json": { head: "a".repeat(40), dirty: [], reasons: [], startedAt, diagnoseAt: 0 },
  pgid: "4242", pid: String(process.pid), ...extra,
});
const progress = (sampledAt, o = {}) => ({ thresholdMinutes: 30, overThreshold: true, elapsedMinutes: 40, samples: 3, sampledAt,
  logBytes: 1234, cpuSeconds: 9, processes: 5, lastActivityAt: ago(7), state: "quiet", quietMinutes: 7, longestQuietMinutes: 7, ...o });
job("v-fresh", launched(ago(80), { "progress.json": progress(ago(2)) }));
job("v-noprogress", launched(ago(10)));
job("v-stale", launched(ago(80), { "progress.json": progress(ago(30)) }));
job("v-early", launched(ago(5), { "progress.json": progress(ago(6)) })); // sample predates this job's start
job("v-waiting", { claim: "", pid: String(process.pid) }, "waiting"); // supervisor waits for the lock
job("v-guardian", {}, "running"); // nothing launched yet
job("v-precondition", { ...launched(ago(5)), "preflight.json": { head: "", dirty: [], reasons: ["HEAD is x"], startedAt: ago(5) } });
job("v-exited", launched(ago(20), { "exit.json": { code: 0 } }));
job("v-old-boot", launched(ago(12), {"job.json": {boot:"other-boot"}}));
job("v-dead", launched(ago(20), { pid: String(deadPid) }));
job("v-nopgid", (({ pgid, ...rest }) => rest)(launched(ago(20))));
job("v-completed", launched(ago(20)), "completed");

const digest = () => createHash("sha256").update(readFileSync(DB)).digest("hex");

test("lists exactly the active agent, command and validation operations", async () => {
  const before = digest();
  const ops = await activeOperations(commands);
  assert.equal(digest(), before, "the database is unchanged");
  const keys = ops.map(o => `${o.workflow}/${o.run}/${o.step}`).sort();
  assert.deepEqual(keys, [
    "dotfiles-repair/r-dot/reconcile",
    "example-check/r-wait/verify-1",
    "example-drive/r-agent/fix-1",
    "example-drive/r-cmd/ci-push-2",
    "example-drive/r-cmd/merge-do-9",
    "example-drive/r-cmd/post-push-4-1",
    "example-drive/r-cmd/restack-push-6-2",
    "example-drive/r-mixed/fix-2",
    "validate-at-sha/v-early/validation",
    "validate-at-sha/v-fresh/validation",
    "validate-at-sha/v-noprogress/validation",
    "validate-at-sha/v-stale/validation",
  ]);
  for (const o of ops) assert.deepEqual(Object.keys(o).sort(), ["attempt", "failed", "items", "kind", "lastActivityAt", "quietMinutes",
    "run", "running", "startedAt", "step", "thread", "turn", "workflow"]);
  assert.doesNotMatch(JSON.stringify(ops), /SECRET/);
});

test("without a rule, a shell step of another workflow is not listed", async () => {
  const listed = (await activeOperations()).filter(o => o.kind === "command").map(o => o.workflow);
  assert.deepEqual(listed, ["dotfiles-repair"]);
});

test("a prefix with an emoji finds its running step", async () => {
  const listed = (await activeOperations({ "example-launch": ["🚀deploy-"] })).filter(o => o.kind === "command").map(o => o.step);
  assert.deepEqual(listed, ["🚀deploy-1"]);
});

test("an overlay adds its rules in a file, and a wrong file is refused", () => {
  const file = new URL(`file://${join(HOME, "operation-rules.json")}`);
  const read = body => { writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body)); return readRules(file); };
  const none = { commands: { "dotfiles-repair": ["reconcile"] }, intervals: [] };
  assert.deepEqual(readRules(new URL("./missing.json", file)), none);
  assert.deepEqual(read({}), none);
  const intervals = [{ workflow: "example-drive", step: "report-", minutes: 5 }];
  assert.deepEqual(read({ commands: { "example-drive": ["push-"] }, intervals }), { commands: { ...none.commands, "example-drive": ["push-"] }, intervals });
  for (const wrong of ["{", [], null, { command: {} }, { commands: [] }, { commands: { "example-drive": "push-" } }, { commands: { "example-drive": [] } },
    { commands: { "example-drive": [""] } }, { commands: { "dotfiles-repair": ["other"] } }, { intervals: {} }, { intervals: [null] },
    { intervals: [{ workflow: "example-drive", step: "", minutes: 5 }] }, { intervals: [{ workflow: "example-drive", step: "a", minutes: 0 }] }])
    assert.throws(() => read(wrong), JSON.stringify(wrong));
});

test("agent counters include continuation turns and exclude earlier and unrelated turns", async () => {
  const ops = await activeOperations();
  const a = ops.find(o => o.run === "r-agent");
  assert.deepEqual(a, { workflow: "example-drive", run: "r-agent", step: "fix-1", attempt: 2, thread: "th-a", turn: "turn-a",
    startedAt: ago(50), kind: "agent", lastActivityAt: ago(2), items: 5, failed: 1, running: 3, quietMinutes: null });
  const w = ops.find(o => o.run === "r-wait");
  assert.deepEqual([w.kind, w.thread, w.turn, w.items, w.failed, w.running, w.lastActivityAt], ["agent", "th-w", null, 0, 0, 0, null]);
});

test("long commands carry step identity and no activity", async () => {
  const c = (await activeOperations(commands)).find(o => o.step === "restack-push-6-2");
  assert.deepEqual(c, { workflow: "example-drive", run: "r-cmd", step: "restack-push-6-2", attempt: 6, thread: null, turn: null,
    startedAt: ago(60), kind: "command", lastActivityAt: null, items: 0, failed: 0, running: 0, quietMinutes: null });
});

test("validation uses preflight start and only fresh supervisor samples", async () => {
  const ops = await activeOperations();
  const by = id => ops.find(o => o.run === id);
  assert.deepEqual(by("v-fresh"), { workflow: "validate-at-sha", run: "v-fresh", step: "validation", attempt: 1, thread: null, turn: null,
    startedAt: ago(80), kind: "validation", lastActivityAt: ago(7), items: 3, failed: 0, running: 5, quietMinutes: 7 });
  for (const id of ["v-noprogress", "v-stale", "v-early"]) {
    const v = by(id);
    assert.deepEqual([v.lastActivityAt, v.quietMinutes, v.items, v.running], [null, null, 0, 0], id);
  }
  assert.equal(by("v-noprogress").startedAt, ago(10));
});

test("a missing database rejects instead of reporting nothing", async () => {
  const saved = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = join(HOME, "nowhere");
  try { await assert.rejects(activeOperations(), /sqlite3 failed/); } finally { process.env.T3CODE_HOME = saved; }
});

test("a step that ran on another server has no activity, and nothing of that server is read", async () => {
  const peer = join(HOME, "workflow-worker/userdata"), config = join(HOME, "workflow-safety");
  mkdirSync(peer, { recursive:true }); mkdirSync(config, { recursive:true });
  writeFileSync(join(HOME,"userdata/environment-id"),"local");
  writeFileSync(join(peer,"environment-id"),"peer");
  writeFileSync(join(config,"worker.json"),JSON.stringify({environment:"peer"}));
  execFileSync("/usr/bin/sqlite3",[join(peer,"statev2.sqlite"),`CREATE TABLE orchestration_v2_projection_threads(thread_id,payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items(thread_id,run_id,status,updated_at);
    INSERT INTO orchestration_v2_projection_threads VALUES('th-a','{"workflowRun":{"runId":"r-agent","environmentId":"local"}}');
    INSERT INTO orchestration_v2_projection_turn_items VALUES('th-a','turn-a','running','2026-01-02T00:00:00Z');`]);
  const read = async () => (await activeOperations()).find(op => op.run==="r-agent");
  const here = await read();
  try {
    sql("UPDATE workflow_steps SET environment_id='peer' WHERE run_id='r-agent'");
    const there = await read();
    assert.deepEqual([there.lastActivityAt,there.items,there.running,there.failed],[null,0,0,0]);
    sql("UPDATE workflow_steps SET environment_id='local' WHERE run_id='r-agent'");
    assert.deepEqual(await read(),here);
  } finally { sql("UPDATE workflow_steps SET environment_id=NULL WHERE run_id='r-agent'"); }
});
