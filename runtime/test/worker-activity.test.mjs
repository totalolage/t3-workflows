import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { workerActivity } from "../lib/worker-activity.ts";
import { workerReady } from "../lib/worker-v1.ts";
import { digest } from "../lib/worker-evidence-v1.ts";
import { workerFixture } from "./support/worker.mjs";

const parent = "mcp:launch:" + "a".repeat(64);
const other = "mcp:launch:" + "b".repeat(64);
const child = "thread:delegated-task:command%3Amcp%3Asynthetic_1-x";
const secret = "synthetic private text /fixture/private";

function setup(t) {
  const f = workerFixture(t);
  const put = (db, table, values) => db.prepare(`INSERT INTO ${table} VALUES(${values.map(() => "?").join(",")})`).run(...values);
  const peer = (table, ...values) => put(f.secondary, "orchestration_v2_" + table, values);
  const thread = (id, extra = {}) => peer("projection_threads", id, JSON.stringify({
    runtimeMode: "auto", modelSelection: f.model, title: secret,
    workflowRun: { environmentId: "primary", runId: "run-a", step: "review/one" }, ...extra }), null, null);
  const turn = (id, on, text, status = "running") => {
    peer("projection_runs", id, on, 1, status, status === "running" ? null : "2030-01-01");
    if (text !== undefined) peer("projection_turn_items", id, "user_message", JSON.stringify({ text }));
  };
  const lineage = (up = parent, top = up) => ({ lineage: { relationshipToParent: "subagent", parentThreadId: up, rootThreadId: top } });
  const journal = (id = parent, { run = "run-a", step = "review/one", env = f.peer, status = "completed" } = {}) =>
    put(f.primary, "workflow_steps", [run, step, status, null, "agent", id, "turn-parent", env]);
  const permit = (text, extra = {}) => ({ run: "run-a", step: "review/one", spent: true, provider: "codex", digest: digest(text), ...extra });
  const check = (permits = []) => {
    const result = workerActivity(f.root, permits);
    // Diagnosis and admission must never disagree, and never expose content.
    if (result.kind === "ready") workerReady(f.root, permits);
    else assert.throws(() => workerReady(f.root, permits));
    assert.doesNotMatch(JSON.stringify(result), /synthetic private|\/fixture|guard-/);
    return result;
  };
  const stops = (permits, reason = /./) => {
    const result = check(permits);
    assert.equal(result.kind, "stop");
    assert.match(result.reason, reason);
    return result;
  };
  return { ...f, peerRow: peer, thread, turn, lineage, journal, permit, check, stops };
}

test("an idle worker and healthy concurrent turns are ready", t => {
  const f = setup(t);
  assert.deepEqual(f.check(), { kind: "ready" });
  f.thread(parent); f.turn("turn-1", parent, "one");
  f.thread(other, { workflowRun: { environmentId: "primary", runId: "run-b", step: "review/one" } });
  f.turn("turn-2", other, "two");
  f.peerRow("projection_run_attempts", "running", "turn-1", parent);
  f.peerRow("effect_outbox", "provider-turn.start", "running", parent, JSON.stringify({ runId: "turn-1" }));
  assert.deepEqual(f.check([f.permit("two", { run: "run-b" }), f.permit("one")]), { kind: "ready" });
});

test("a subagent waits while its parent permit is live, before the journal knows the thread", t => {
  const f = setup(t);
  f.thread(parent); f.turn("turn-1", parent, "one");
  f.thread(child, f.lineage()); f.turn("turn-child", child, secret);
  assert.deepEqual(f.check([f.permit("one")]), {
    kind: "wait", reason: "A subagent of a verified workflow step is still running.",
    thread: child, turn: "turn-child", run: "run-a", step: "review/one" });
  f.stops([f.permit("one", { spent: false })]);
  f.stops([f.permit("one", { run: "run-b" })]);
});

test("a subagent waits on journal evidence after its parent finished and released the permit", t => {
  const f = setup(t);
  f.thread(parent); f.turn("turn-parent", parent, "one", "completed");
  f.thread(child, f.lineage()); f.turn("turn-child", child, secret);
  f.stops([], /not linked/);
  f.journal();
  assert.equal(f.check().kind, "wait");
  // Unrelated healthy work does not change the diagnosis.
  f.thread(other, { workflowRun: { environmentId: "primary", runId: "run-b", step: "two" } });
  f.turn("turn-2", other, "two");
  assert.equal(f.check([f.permit("two", { run: "run-b", step: "two" })]).kind, "wait");
});

test("a nested subagent is followed to its root", t => {
  const f = setup(t);
  const nested = child + "%253Anested";
  f.thread(parent); f.journal();
  f.thread(child, f.lineage());
  f.thread(nested, f.lineage(child, parent)); f.turn("turn-nested", nested, secret);
  assert.equal(f.check().thread, nested);
  f.secondary.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.lineage.parentThreadId',?) WHERE thread_id=?").run(nested, child);
  f.stops([], /not linked/);
});

for (const [name, extra, journal, id = child] of [
  ["another origin", { workflowRun: { environmentId: "elsewhere", runId: "run-a", step: "review/one" } }],
  ["another run", { workflowRun: { environmentId: "primary", runId: "run-b", step: "review/one" } }],
  ["another step", { workflowRun: { environmentId: "primary", runId: "run-a", step: "two" } }],
  ["no workflow", { workflowRun: undefined }],
  ["another runtime mode", { runtimeMode: "full-access" }],
  ["another relationship", { lineage: { relationshipToParent: "fork", parentThreadId: parent, rootThreadId: parent } }],
  ["an inconsistent root", { lineage: { relationshipToParent: "subagent", parentThreadId: parent, rootThreadId: other } }],
  ["a missing parent", { lineage: { relationshipToParent: "subagent", parentThreadId: other, rootThreadId: other } }],
  ["no lineage", { lineage: undefined }],
  ["a journal for another thread", {}, [other]],
  ["a journal for another environment", {}, [parent, { env: "elsewhere" }]],
  ["a journal for another run", {}, [parent, { run: "run-b" }]],
  ["an unexpected thread id", {}, undefined, "thread:lookalike"],
]) test("a claimed subagent stops with " + name, t => {
  const f = setup(t);
  f.thread(parent); f.journal(...(journal ?? []));
  f.thread(id, { ...f.lineage(), ...extra }); f.turn("turn-child", id, secret);
  const result = f.stops([], /not linked/);
  assert.equal(result.thread, id);
  assert.equal(result.run, undefined);
});

test("a journal for another thread overrides a permit that matches by step", t => {
  const f = setup(t);
  f.thread(parent); f.journal(other);
  f.thread(child, f.lineage()); f.turn("turn-child", child, secret);
  f.stops([f.permit("one")], /not linked/);
});

test("a notification turn on a known worker waits, but new input without a permit stops", t => {
  const f = setup(t);
  f.thread(parent); f.journal();
  f.thread(child, f.lineage()); f.turn("turn-child", child, secret, "completed");
  f.turn("turn-notify", parent);
  const result = f.check();
  assert.equal(result.kind, "wait");
  assert.equal(result.turn, "turn-notify");
  assert.match(result.reason, /without user input/);
  f.peerRow("projection_turn_items", "turn-notify", "user_message", JSON.stringify({ text: secret }));
  assert.equal(f.stops([], /without a matching spent permit/).step, "review/one");
});

test("a notification turn on an unknown worker stops", t => {
  const f = setup(t);
  f.thread(parent); f.turn("turn-notify", parent);
  f.stops([], /not linked/);
});

test("a worker turn stops when its permit is gone, and one permit covers one turn", t => {
  const f = setup(t);
  f.thread(parent); f.journal(); f.turn("turn-1", parent, "one");
  f.stops([], /without a matching spent permit/);
  assert.equal(f.check([f.permit("one")]).kind, "ready");
  f.turn("turn-2", parent, "one");
  f.stops([f.permit("one")], /without a matching spent permit/);
});

test("title generation waits only on a verified thread", t => {
  const f = setup(t);
  f.thread(parent); f.journal();
  f.peerRow("effect_outbox", "thread-title.generate", "pending", parent, "{}");
  assert.match(f.check().reason, /title/);
  f.peerRow("effect_outbox", "thread-title.generate", "pending", "unknown", "{}");
  f.stops([], /not linked/);
});

test("any unsafe activity wins over temporary work, whatever its order", t => {
  for (const id of ["a-unknown", "z-unknown"]) {
    const f = setup(t);
    f.thread(parent); f.journal();
    f.thread(child, f.lineage()); f.turn("turn-child", child, secret);
    assert.equal(f.check().kind, "wait");
    f.thread(id, { workflowRun: undefined }); f.turn("turn-unknown", id, secret);
    assert.equal(f.stops([]).thread, id);
  }
});

test("automatic recovery and schedules stop even beside temporary work", t => {
  const f = setup(t);
  f.thread(parent); f.journal();
  f.thread(child, f.lineage()); f.turn("turn-child", child, secret);
  f.secondary.exec("INSERT INTO scheduled_tasks VALUES(1)");
  f.stops([], /scheduled task/);
  f.thread(other, { limitRecovery: { autoResume: true } });
  assert.equal(f.stops([], /limit recovery/).thread, other);
});

test("missing and malformed records stop without exposing them", t => {
  for (const damage of [
    f => f.peerRow("projection_run_attempts", "running", "turn-lost", parent),
    f => f.peerRow("effect_outbox", "provider-turn.start", "pending", parent, "{}"),
    f => f.peerRow("effect_outbox", "provider-turn.start", "pending", parent, secret),
    f => f.peerRow("projection_threads", other, secret, null, null),
    f => { f.turn("turn-1", parent); f.peerRow("projection_turn_items", "turn-1", "user_message", "{}"); },
    f => { f.turn("turn-1", parent); f.peerRow("projection_turn_items", "turn-1", "user_message", secret); },
    f => f.turn(secret, secret),
    f => f.turn(null, parent),
    f => { f.thread(child, f.lineage()); f.turn("turn-child", child);
      f.secondary.prepare("UPDATE orchestration_v2_projection_threads SET archived_at='2030' WHERE thread_id=?").run(child); },
  ]) {
    const f = setup(t);
    f.thread(parent); f.journal();
    damage(f);
    f.stops([]);
  }
});

test("a free-form step name is matched but not returned", t => {
  const f = setup(t);
  const workflowRun = { environmentId: "primary", runId: "run-a", step: secret };
  f.thread(parent, { workflowRun }); f.journal(parent, { step: secret });
  f.thread(child, { workflowRun, ...f.lineage() }); f.turn("turn-child", child, secret);
  const result = f.check();
  assert.equal(result.kind, "wait");
  assert.equal(result.run, "run-a");
  assert.equal("step" in result, false);
});

test("database contention is thrown for the caller to retry", t => {
  for (const [name, busy] of [["worker", f => f.secondary], ["primary", f => f.primary]]) {
    const f = setup(t);
    f.thread(parent); f.journal();
    f.thread(child, f.lineage()); f.turn("turn-child", child, secret);
    busy(f).exec("BEGIN EXCLUSIVE");
    assert.throws(() => workerActivity(f.root, []), /database is locked/, name);
    busy(f).exec("ROLLBACK");
    assert.equal(f.check().kind, "wait");
  }
});

test("an unreadable worker stops with a fixed reason", t => {
  const f = setup(t);
  rmSync(join(f.root, "workflow-worker/userdata/environment-id"));
  assert.equal(f.check().kind, "ready");
  f.turn("turn-1", "unknown");
  assert.deepEqual(f.check(), { kind: "stop", reason: "Worker activity could not be read safely." });
});

test("diagnosis changes neither the databases nor the permits", t => {
  const f = setup(t);
  f.thread(parent); f.turn("turn-1", parent, "one"); f.journal();
  f.thread(child, f.lineage()); f.turn("turn-child", child, secret);
  const permits = Object.freeze([Object.freeze(f.permit("one"))]);
  const state = () => [f.primary, f.secondary].map(db => [db.prepare("PRAGMA data_version").get(),
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => db.prepare(`SELECT * FROM ${name}`).all())]);
  const before = state();
  assert.equal(f.check(permits).kind, "wait");
  assert.deepEqual(state(), before);
});
