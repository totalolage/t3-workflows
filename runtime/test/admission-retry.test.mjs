// End to end through the guard and a relay gate: worker activity that belongs
// to a verified workflow step holds admission, a launch the relay refused
// before forwarding it is retried under a new agent step, and a long hold is
// surfaced once. Journals written by the previous guard replay unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { budget, guardedAgent, HOLD_NOTICE_MS } from "../lib/model-budget-v1.ts";
import { digest } from "../lib/worker-evidence-v1.ts";
import { Effect, Option, Schema, Stop, Duration } from "./support/mock.mjs";
import { workerFixture } from "./support/worker.mjs";
Object.assign(globalThis, { Effect, Option, Schema, Duration });

const MIN = 60_000;
const secret = "synthetic private brief /fixture/private";
// The guard of the release this one replaces: T3WF_PREVIOUS_GUARD, or the scratch layout's baseline copy.
const previous = process.env.T3WF_PREVIOUS_GUARD ? new URL("file://" + process.env.T3WF_PREVIOUS_GUARD)
  : new URL("../../baseline/releases/da42e073127bd9f98bdd372249fc9b2b159b1fb1bd15fc9056ddf1314022e1be/lib/model-budget-v1.ts", import.meta.url);

function world(t) {
  const f = workerFixture(t);
  f.arm();
  let now = 100000;
  const clock = () => now;
  const make = (factory) => factory(f.root, clock, async () => true, () => true, async () => ({ ready: true }));
  const w = {
    f, clock, make, guard: make(budget), relay: make(budget), journals: {}, subagents: 0,
    advance(ms) { now += ms / 1000; f.windows.weekly[2] = now; f.publish(); },
    workerRow(table, ...values) {
      f.secondary.prepare(`INSERT INTO orchestration_v2_${table} VALUES(${values.map(() => "?").join(",")})`).run(...values);
    },
    turn(id, thread, text) {
      w.workerRow("projection_runs", id, thread, 1, "running", null);
      w.workerRow("projection_turn_items", id, "user_message", JSON.stringify({ text }));
    },
    end(id) { f.secondary.prepare("UPDATE orchestration_v2_projection_runs SET status='completed', completed_at='2030-01-01' WHERE run_id=?").run(id); },
    spawn(run, step) {
      const n = ++w.subagents, id = "thread:delegated-task:command%3Amcp%3Asub-" + n, root = rootOf(run, step);
      w.workerRow("projection_threads", id, JSON.stringify({ runtimeMode: "auto", modelSelection: f.model, title: secret,
        workflowRun: { environmentId: "primary", runId: run, step },
        lineage: { relationshipToParent: "subagent", parentThreadId: root, rootThreadId: root } }), null, null);
      w.turn("sub-turn-" + n, id, secret);
      return "sub-turn-" + n;
    },
  };
  return w;
}
const rootOf = (run, step) => "mcp:launch:" + digest(run + "/" + step);

function harness(w, run, opts = {}, guard = guardedAgent) {
  const journal = (w.journals[run] ??= new Map());
  const log = [], turns = [], notes = () => [...journal.keys()].filter(k => k.startsWith("note/"));
  const host = {
    step: (name, _, action) => Effect.promise(async () => {
      if (!journal.has(name)) { await opts.before?.(name); journal.set(name, await action.run()); log.push(name); }
      return journal.get(name);
    }),
    sleep: (name, d) => Effect.promise(async () => {
      if (journal.has(name)) return;
      journal.set(name, d.ms); log.push(name);
      assert.ok(opts.wake, "unplanned wait " + name);
      w.advance(d.ms);
      await opts.wake(name, d.ms);
    }),
    ask: (name) => Effect.sync(() => assert.fail("unexpected decision " + name)),
    stop: reason => Effect.sync(() => { throw new Stop("stop", reason); }),
    agent: { try: (name, options) => Effect.promise(async () => {
      if (journal.has("agent:" + name)) return journal.get("agent:" + name);
      const result = await launch(w, run, name, options, opts, journal);
      if (result.outcome === "done") turns.push(name);
      journal.set("agent:" + name, result); log.push("agent:" + name);
      return result;
    }) },
  };
  return { host, journal, log, turns, notes, agent: guard(host, opts.gate ?? w.guard) };
}

async function launch(w, run, name, options, opts, journal) {
  const { f } = w;
  const admission = journal.get("budget/admit/" + name);
  const permit = JSON.parse(admission);
  f.primary.prepare("INSERT INTO workflow_steps VALUES(?,?,'completed',?,'step',NULL,NULL,NULL)")
    .run(run, "budget/admit/" + name, JSON.stringify(admission));
  assert.equal(digest(options.brief), permit.digest, "dispatched brief must match its permit");
  await opts.beforeConsume?.(name);
  const args = { clientRequestId: "workflow:" + digest(run + "/" + name + "/0"), message: options.brief,
    workflowRun: { runId: run, step: name, environmentId: "primary" }, modelSelection: options.model,
    runtimeMode: options.runtimeMode, projectId: "other-project" };
  try { if (opts.refuse) throw Error("refused"); w.relay.consume("t3_thread_launch", args); }
  catch { return { outcome: "failed", reason: "No eligible workflow permit. Inspect the worker and previous turn." }; }
  if (opts.forwardThenFail) return { outcome: "failed", reason: "connection lost after the relay forwarded the launch" };
  const thread = rootOf(run, name), id = "turn-" + digest(run + name).slice(0, 8);
  w.workerRow("projection_threads", thread, JSON.stringify({ runtimeMode: "auto", modelSelection: options.model, title: secret,
    workflowRun: { environmentId: "primary", runId: run, step: name } }), null, null);
  w.turn(id, thread, options.brief);
  f.primary.prepare("INSERT INTO workflow_steps VALUES(?,?,'running',NULL,'agent',?,?,?)").run(run, name, thread, id, f.peer);
  await opts.during?.(name, thread);
  w.end(id);
  f.primary.prepare("UPDATE workflow_steps SET status='completed' WHERE run_id=? AND name=? AND kind='agent'").run(run, name);
  return { outcome: "done", value: "answer:" + name, thread: { threadId: thread, environment: f.peer } };
}

const task = (w, extra = {}) => ({ ...w.f.task, brief: secret, ...extra });
const stopReason = async (effect) => {
  try { await effect.run(); } catch (error) { assert.ok(error instanceof Stop, String(error)); return error.reason; }
  assert.fail("expected a stop");
};
async function reviewerOutlivesParent(w) {
  const a = harness(w, "run-a", { during: (name) => { if (name === "review-2") w.reviewer = w.spawn("run-a", "review-2"); } });
  assert.equal((await a.agent("review-2", task(w)).run()).value, "answer:review-2");
  assert.equal(w.f.read().active.length, 0);
}

test("a subagent outliving its parent holds an unrelated run, which proceeds once it ends", async t => {
  const w = world(t);
  await reviewerOutlivesParent(w);
  const waits = [];
  const b = harness(w, "run-b", { wake: (name, ms) => { waits.push([name, ms / MIN]); if (waits.length === 2) w.end(w.reviewer); } });
  assert.equal((await b.agent("fix-1", task(w)).run()).value, "answer:fix-1");
  assert.deepEqual(waits, [["budget/offline/1/fix-1", 1], ["budget/offline/2/fix-1", 2]]);
  assert.deepEqual(b.notes(), ["note/admission-wait/1/fix-1"]);
  assert.deepEqual(b.turns, ["fix-1"]);
});

test("a subagent starting between readiness and reservation waits in the same step name", async t => {
  const w = world(t);
  await reviewerOutlivesParent(w);
  w.end(w.reviewer);
  let late;
  const reserve = w.guard.reserve;
  w.guard.reserve = (...args) => { late ??= w.spawn("run-a", "review-2"); return reserve(...args); };
  const b = harness(w, "run-b", { wake: () => w.end(late) });
  assert.equal((await b.agent("fix-1", task(w)).run()).value, "answer:fix-1");
  assert.equal(JSON.parse(b.journal.get("budget/readiness/1/fix-1")).kind, "wait");
  assert.deepEqual(b.turns, ["fix-1"]);
});

test("a subagent starting between reservation and the relay: the refused launch is retried, never stopped", async t => {
  const w = world(t);
  await reviewerOutlivesParent(w);
  w.end(w.reviewer);
  let late;
  const b = harness(w, "run-b", {
    beforeConsume: (name) => { if (name === "fix-1") late = w.spawn("run-a", "review-2"); },
    wake: () => w.end(late),
  });
  assert.equal((await b.agent("fix-1", task(w)).run()).value, "answer:fix-1/admission-retry-1");
  assert.equal(JSON.parse(b.journal.get("budget/finish/fix-1")).unspent, true);
  assert.deepEqual(b.notes(), ["note/admission-refusal/fix-1", "note/admission-wait/1/fix-1/admission-retry-1"]);
  assert.deepEqual(b.turns, ["fix-1/admission-retry-1"]);
  assert.equal(w.f.read().active.length, 0);
  // Replay reaches the same result without consulting the worker.
  w.spawn("run-a", "review-2");
  const keys = [...b.journal.keys()];
  const replay = harness(w, "run-b");
  assert.equal((await replay.agent("fix-1", task(w)).run()).value, "answer:fix-1/admission-retry-1");
  assert.deepEqual(replay.log, []);
  assert.deepEqual([...b.journal.keys()], keys);
});

for (const optional of [false, true]) test("a relay that keeps refusing stops after two retries with its reason" + (optional ? " (optional step reports it)" : ""), async t => {
  const w = world(t);
  const b = harness(w, "run-b", { refuse: true });
  const work = optional ? b.agent.try("fix-1", task(w)) : b.agent("fix-1", task(w));
  if (optional) assert.equal((await work.run()).outcome, "failed");
  else assert.match(await stopReason(work), /relay refused the launch 3 times without a known cause\. No turn was sent/);
  assert.deepEqual(b.notes(), ["note/admission-refusal/fix-1", "note/admission-refusal/fix-1/admission-retry-1",
    optional ? "note/admission-refusal/fix-1/admission-retry-2" : "note/admission-stop/fix-1/admission-retry-2"]);
  assert.equal(w.f.read().active.length, 0);
});

test("a hold with no end is surfaced once after thirty minutes and keeps waiting", async t => {
  const w = world(t);
  await reviewerOutlivesParent(w);
  const waits = [], began = w.clock();
  let noticed;
  const b = harness(w, "run-b", { wake: (_name, ms) => { waits.push(ms / MIN); if (waits.length === 7) w.end(w.reviewer); } });
  const set = b.journal.set.bind(b.journal);
  b.journal.set = (k, v) => { if (k === "note/admission-hold/fix-1") noticed = (w.clock() - began) / 60; return set(k, v); };
  assert.equal((await b.agent("fix-1", task(w, { title: "Fix review drafts" })).run()).value, "answer:fix-1");
  assert.deepEqual(waits, [1, 2, 4, 8, 15, 15, 15]);
  assert.deepEqual(b.notes(), ["note/admission-wait/1/fix-1", "note/admission-hold/fix-1"]);
  assert.equal(noticed, 30, "the note reports time that has passed");
  const note = b.journal.get("note/admission-hold/fix-1");
  assert.equal(note.level, "warn");
  assert.equal(note.inbox, false);
  assert.match(note.text, /^An agent step has waited over 30 minutes to start\n\nFix review drafts\nLast reason: A subagent of a verified workflow step is still running\.; thread /);
  assert.doesNotMatch(note.text, /synthetic private|\/fixture/);
  assert.equal(HOLD_NOTICE_MS, 30 * MIN);
});

test("a real fault still stops with its reason recorded", async t => {
  const w = world(t);
  w.f.secondary.exec("INSERT INTO scheduled_tasks VALUES(1)");
  const b = harness(w, "run-b");
  const stop = await stopReason(b.agent("fix-1", task(w)));
  assert.equal(stop, "Stopped before model dispatch. A scheduled task is enabled on the worker.");
  const note = b.journal.get("note/admission-stop/fix-1");
  assert.equal(note.text, `Check a stopped workflow: its agent step could not run\n\n${stop}\nStep fix-1`);
  assert.equal(note.inbox, true);
  assert.deepEqual(b.turns, []);
});

test("new permits carry the subagent rule and the digest of the text actually sent", async t => {
  const w = world(t);
  const a = harness(w, "run-a");
  await a.agent("one", task(w)).run();
  const permit = JSON.parse(a.journal.get("budget/admit/one"));
  const sent = JSON.parse(w.f.secondary.prepare("SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE type='user_message'").get().payload_json).text;
  assert.match(sent, /Work alone\. Do not start subagents/);
  assert.equal(digest(sent), permit.digest);
});

test("journals written by the previous guard replay unchanged, including a stop and a wait", { skip: !existsSync(previous) && "previous release not present" }, async t => {
  const { budget: oldBudget, guardedAgent: oldGuard } = await import(previous.href);
  const w = world(t);
  const oldGate = w.make(oldBudget);
  // The previous brief had no subagent rule: let the relay accept its digest.
  let down = true;
  const runtime = "workflow-worker/userdata/server-runtime.json";
  unlinkSync(join(w.f.root, runtime));
  const a = harness(w, "run-a", { gate: oldGate, wake: () => { if (down) { down = false; w.f.write(runtime,
    { origin: "http://127.0.0.1:31670", host: "127.0.0.1", port: 31670, pid: process.pid, serverVersion: "0.1.16" }); } } }, oldGuard);
  const done = await a.agent("one", task(w)).run();
  w.f.secondary.exec("INSERT INTO scheduled_tasks VALUES(1)");
  const b = harness(w, "run-b", { gate: oldGate }, oldGuard);
  const stopped = await stopReason(b.agent("fix-1", task(w)));
  const keysA = [...a.journal.keys()], keysB = [...b.journal.keys()];
  const replayA = harness(w, "run-a");
  const replayB = harness(w, "run-b");
  assert.deepEqual(await replayA.agent("one", task(w)).run(), done);
  assert.equal(await stopReason(replayB.agent("fix-1", task(w))), stopped);
  assert.deepEqual(replayA.log, []);
  assert.deepEqual(replayB.log, []);
  assert.deepEqual([...a.journal.keys()], keysA);
  assert.deepEqual([...b.journal.keys()], keysB);
});

for (const optional of [false, true]) test("a refusal and a long wait finished by the previous guard replay without a new launch or note" + (optional ? " (optional)" : ""), { skip: !existsSync(previous) && "previous release not present" }, async t => {
  const { budget: oldBudget, guardedAgent: oldGuard } = await import(previous.href);
  const w = world(t), gate = w.make(oldBudget);
  const outcome = async h => {
    const work = optional ? h.agent.try("one", task(w)) : h.agent("one", task(w));
    return optional ? await work.run() : await stopReason(work);
  };
  const refused = harness(w, "run-a", { gate, refuse: true }, oldGuard);
  const before = await outcome(refused);
  assert.equal(JSON.parse(refused.journal.get("budget/finish/one")).unspent, true);

  const runtime = "workflow-worker/userdata/server-runtime.json";
  unlinkSync(join(w.f.root, runtime));
  let waited = 0;
  const slow = harness(w, "run-b", { gate, wake: (_name, ms) => { waited += ms; if (waited > 2 * HOLD_NOTICE_MS && !existsSync(join(w.f.root, runtime)))
    w.f.write(runtime, { origin: "http://127.0.0.1:31670", host: "127.0.0.1", port: 31670, pid: process.pid, serverVersion: "0.1.16" }); } }, oldGuard);
  const done = await slow.agent("two", task(w)).run();
  assert.ok(waited > 2 * HOLD_NOTICE_MS);

  const keysA = [...refused.journal.keys()], keysB = [...slow.journal.keys()];
  const replayA = harness(w, "run-a"), replayB = harness(w, "run-b");
  assert.deepEqual(await outcome(replayA), before);
  assert.deepEqual(await replayB.agent("two", task(w)).run(), done);
  assert.deepEqual([replayA.log, replayA.turns, replayB.log, replayB.turns], [[], [], [], []]);
  assert.deepEqual([...refused.journal.keys()], keysA);
  assert.deepEqual([...slow.journal.keys()], keysB);
});

for (const at of ["before the launch", "after a relay refusal"]) test("a crash " + at + " retires the unspent permit and sends once under a new step", async t => {
  const w = world(t);
  const crash = () => { throw Error("synthetic process exit"); };
  const b = harness(w, "run-b", at === "before the launch" ? { beforeConsume: crash }
    : { refuse: true, before: name => { if (name === "budget/finish/fix-1") crash(); } });
  await assert.rejects(b.agent("fix-1", task(w)).run(), /synthetic process exit/);
  const [left] = w.f.read().active;
  assert.equal(left.spent, false);
  const resumed = harness(w, "run-b");
  assert.equal((await resumed.agent("fix-1", task(w)).run()).value, "answer:fix-1/admission-retry-1");
  assert.deepEqual(resumed.turns, ["fix-1/admission-retry-1"]);
  const receipt = JSON.parse(b.journal.get("budget/finish/fix-1"));
  assert.deepEqual([receipt.token, receipt.unspent, receipt.interrupted], [left.token, true, true]);
  assert.deepEqual(resumed.notes(), ["note/admission-refusal/fix-1"]);
  assert.deepEqual(w.f.read().active, []);
  // The first launch can no longer pass the relay, however late it arrives.
  assert.throws(() => w.relay.consume("t3_thread_launch", w.f.admit(left, "run-b")), /No live workflow permit/);
  const replay = harness(w, "run-b");
  assert.equal((await replay.agent("fix-1", task(w)).run()).value, "answer:fix-1/admission-retry-1");
  assert.deepEqual(replay.log, []);
});

test("a crash after the relay spent the permit never retires or re-sends it, even if the turn cannot be rejoined", async t => {
  const w = world(t);
  const a = harness(w, "run-a", { during: () => { throw Error("synthetic process exit"); } });
  await assert.rejects(a.agent("one", task(w)).run(), /synthetic process exit/);
  const before = w.f.read().active;
  assert.equal(before[0].spent, true);
  w.guard.mayRejoin = () => false;
  const replay = harness(w, "run-a");
  assert.match(await stopReason(replay.agent("one", task(w))), /Interrupted model admission/);
  assert.deepEqual(w.f.read().active, before);
  assert.deepEqual(replay.turns, []);
  assert.deepEqual([...a.journal.keys()].filter(k => k.includes("admission-retry")), []);
});

test("refusals explained by worker activity do not count towards the limit and leave one refusal note", async t => {
  const w = world(t);
  await reviewerOutlivesParent(w);
  w.end(w.reviewer);
  let late, refused = 0;
  const b = harness(w, "run-b", {
    beforeConsume: () => { if (refused < 5) { refused++; late = w.spawn("run-a", "review-2"); } },
    wake: () => w.end(late),
  });
  assert.equal((await b.agent("fix-1", task(w)).run()).value, "answer:fix-1/admission-retry-5");
  assert.deepEqual(b.turns, ["fix-1/admission-retry-5"]);
  assert.deepEqual(b.notes().filter(n => n.includes("refusal")), ["note/admission-refusal/fix-1"]);
  assert.match(b.journal.get("note/admission-refusal/fix-1").text, /A subagent of a verified workflow step is still running\. .*run run-a step review-2/);
  assert.equal(w.f.read().active.length, 0);
});

test("after an explained refusal the run holds until its deadline, with the long-hold note", async t => {
  const w = world(t);
  await reviewerOutlivesParent(w);
  w.end(w.reviewer);
  const waits = [];
  const b = harness(w, "run-b", {
    beforeConsume: () => { w.spawn("run-a", "review-2"); },
    wake: (_name, ms) => waits.push(ms / MIN),
  });
  const options = task(w, { notAfter: (w.clock() + 60 * 60) * 1000 });
  assert.equal((await b.agent.try("fix-1", options).run()).expired, true);
  assert.equal(waits.reduce((a, c) => a + c, 0), 60);
  assert.deepEqual(b.notes().filter(n => !n.includes("admission-wait")), ["note/admission-refusal/fix-1", "note/admission-hold/fix-1"]);
  assert.deepEqual(b.turns, []);
  assert.equal(w.f.read().active.length, 0);
});

test("a refusal after an approved quota recovery restarts without the used-up approval", async t => {
  const w = world(t);
  w.f.windows.weekly[0] = 5; w.f.publish();
  const reserve = w.guard.reserve, recoveries = [];
  w.guard.reserve = (...args) => { recoveries.push(!!args[2]); return reserve(...args); };
  const lock = join(w.f.root, "workflow-safety/install.lock");
  let refuse = true;
  const b = harness(w, "run-b", { beforeConsume: () => { if (refuse) { refuse = false; w.f.write("workflow-safety/install.lock", ""); } } });
  // The relay refuses while the lock exists. Remove it before the receipt.
  const step = b.host.step;
  b.host.step = (name, opts, action) => Effect.gen(function* () {
    if (name.startsWith("budget/finish/")) try { unlinkSync(lock); } catch { /* gone */ }
    return yield* step(name, opts, action);
  });
  b.host.ask = (_name, card) => Effect.sync(() => { w.f.windows.weekly[0] = 80; w.f.publish(); return { _tag: "Some", value: { choice: card.choices[1] } }; });
  assert.equal((await b.agent("fix-1", task(w)).run()).value, "answer:fix-1/quota-resume-1/admission-retry-1");
  assert.deepEqual(recoveries, [false, true, false]);
  assert.deepEqual(w.f.read().blocked, []);
});

for (const optional of [false, true]) test("a launch the relay forwarded is never retried, even when the agent step fails" + (optional ? " (optional)" : ""), async t => {
  const w = world(t);
  const b = harness(w, "run-b", { forwardThenFail: true });
  const work = optional ? b.agent.try("fix-1", task(w)) : b.agent("fix-1", task(w));
  if (optional) assert.equal((await work.run()).outcome, "failed");
  else assert.match(await stopReason(work), /Agent failed/);
  assert.equal(JSON.parse(b.journal.get("budget/finish/fix-1")).unspent ?? false, false);
  assert.deepEqual([...b.journal.keys()].filter(k => k.includes("admission-retry")), []);
  assert.equal(w.f.read().active[0].uncertain, true, "the forwarded permit is kept for inspection");
});
