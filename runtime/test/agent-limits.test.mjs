// The component against a scripted T3: a real database file in T3's shape, a fake clock and fake turns. Nothing is contacted.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Duration, Effect, Schema } from "./support/mock.mjs";

const run = async e => (typeof e?.run === "function" ? e.run() : e);
const lazy = f => ({ run: f, [Symbol.iterator]: function* () { return yield this; } });
Object.assign(globalThis, { Duration, Schema: { ...Schema, NullOr: () => ({}), Null: {} }, Effect: { ...Effect, all: list => lazy(() => Promise.all(list.map(run))) } });
const { limitedAgent, threadsOf, turnReceipt } = await import("../lib/agent-limits-v1.ts");

const RESTART = Error("T3 restarts");
const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.parse("2026-01-05T10:00:00Z");
const limit = (inMs, take = 100) => ({ failure: { class: "usage_limit", message: "limit", ...(inMs !== null && { resetIn: inMs }) }, take });
const crash = (kind = "transport_error", take = 100) => ({ failure: { class: kind, message: "broke" }, take });
const codex = { instanceId: "codex", model: "m" }, claude = { instanceId: "claudeAgent", model: "c" };

// Each step has the turns that T3 gives it: T3 starts a failed one once more, in a new thread unless the step continues one.
// A step without turns fails before T3 opened a thread.
async function scene(t, turns, { options = {}, quota = {}, on = {}, before = () => {}, after = () => {}, settleFails = () => false, call = "try", status } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agent-limits-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "userdata")); mkdirSync(join(root, "caches/delegation-quota"), { recursive: true });
  mkdirSync(join(root, "workflow-safety"));
  const db = new DatabaseSync(join(root, "userdata/statev2.sqlite"));
  t.after(() => db.close());
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, ordinal INT, status TEXT, requested_at TEXT, completed_at TEXT, provider_instance_id TEXT);
    CREATE TABLE orchestration_v2_projection_run_attempts (thread_id TEXT, status TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (run_id TEXT, type TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_effect_outbox (thread_id TEXT, effect_type TEXT, status TEXT);
    CREATE TABLE workflow_steps (run_id TEXT, name TEXT, kind TEXT, status TEXT, attempts INT, thread_id TEXT, result_json TEXT, ended_at TEXT);
    CREATE TABLE workflow_runs (run_id TEXT, ended_at TEXT); INSERT INTO workflow_runs VALUES ('run',NULL);`);
  const w = { arm: armed => writeFileSync(join(root, "workflow-safety/budget.json"), JSON.stringify({ version: 2, armed, active: [], blocked: [], calls: [], failedAt: {} })), root, now: T0, db, sent: [], sleeps: [], settled: [], keys: new Set(), stopped: null, restarts: 0 };
  w.arm(true);
  const iso = () => new Date(w.now).toISOString();
  w.thread = (id, step, path = "", parent, kind = "subagent", root = parent) => db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?)").run(id, iso(), JSON.stringify({ worktreePath: path || null, ...(step && { workflowRun: { runId: "run", step } }), ...(parent && { lineage: { parentThreadId: parent, rootThreadId: root, relationshipToParent: kind } }) }));
  w.turn = (thread, x, provider = "codex") => {
    const n = db.prepare("SELECT count(*) n FROM orchestration_v2_projection_runs WHERE thread_id=?").get(thread).n + 1, id = `${thread}:${n}`, started = iso();
    w.now += x.take ?? 100;
    const status = x.status ?? (x.failure ? "failed" : "completed");
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?,?,?,?,?,?,?)").run(id, thread, n, status, started, status === "running" ? null : iso(), provider);
    if (x.failure) { const { resetIn, ...failure } = x.failure; db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,?,?,?)").run(id, "error", iso(), JSON.stringify({ failure: { ...failure, ...(resetIn !== undefined && { resetAt: new Date(w.now + resetIn).toISOString() }) } })); }
    return id;
  };
  const quotas = () => { const s = w.now / 1000; writeFileSync(join(root, "caches/delegation-quota/windows-v2.json"), JSON.stringify({ data: { Codex: { weekly: [quota.codex?.(w.now) ?? 80, s + 9e5, s - (quota.age ?? 1)] }, Claude: { weekly: [80, s + 9e5, s - 1], "5h": [80, s + 9e3, s - 1] } } })); };
  const once = name => { assert.ok(!w.keys.has(name), "a step name is used twice: " + name); w.keys.add(name); };
  const record = (name, value) => db.prepare("INSERT INTO workflow_steps VALUES ('run',?,'step','completed',1,NULL,?,?)").run(name, JSON.stringify({ outcome: "done", value }), iso());
  const step = (name, _, body) => lazy(async () => { once(name); quotas(); before(name, w); const value = await run(body); after(name, w); return value; });
  // T3 records a step when it starts, which the starts that wait for room tell each other apart by. Only their pauses take time here.
  const open = name => { w.room = /^limits\/room\//.test(name) && name; if (w.room) db.prepare("INSERT INTO workflow_steps VALUES ('run',?,'step','running',1,NULL,NULL,NULL)").run(name); };
  const shut = name => { if (w.room) db.prepare("DELETE FROM workflow_steps WHERE name=? AND status='running'").run(name); w.room = false; };
  // A restart ends what the open step does and runs it anew, in the same row.
  const again = body => run(body).catch(e => { if (e !== RESTART) throw e; w.restarts++; return again(body); });
  step.try = (name, _, body) => lazy(async () => { once(name); quotas(); before(name, w); open(name); try { const value = await again(body).finally(() => shut(name)); record(name, value); after(name, w); return { outcome: "done", value }; } catch (e) { return { outcome: "failed", reason: e.message }; } });
  let opened = 0;
  const host = { step, stop: reason => lazy(async () => { w.stopped = reason; throw Error(reason); }),
    sleep: (name, d) => lazy(async () => { once(name); w.sleeps.push([name, d.ms]); w.now += d.ms; }),
    agent: { try: (name, o) => lazy(async () => {
      once(name); w.sent.push({ name, ...o, at: w.now });
      const mine = turns[name] ?? [{}];
      let thread = o.thread?.threadId;
      for (const [k, x] of mine.entries()) {
        db.prepare("DELETE FROM workflow_steps WHERE name=?").run(name); db.prepare("INSERT INTO workflow_steps VALUES ('run',?,'agent','running',?,NULL,NULL,NULL)").run(name, k + 1);
        if (!o.thread) w.thread(thread = `t${++opened}`, name, x.path);
        w.turn(thread, x, o.model?.instanceId ?? "codex");
        await new Promise(done => setTimeout(done, 2)); // the watcher reads in between
        await x.hold?.(w);
        const good = !x.failure && !x.status && !x.empty;
        db.prepare("UPDATE workflow_steps SET status=?, thread_id=?, ended_at=? WHERE name=?").run(good ? "completed" : "failed", thread, iso(), name);
        if (good) return { outcome: "done", value: 7, thread: { threadId: thread } };
      }
      return { outcome: "failed", reason: "cut short", ...(thread && { thread: { threadId: thread } }) };
    }) } };
  const live = { root, now: () => w.now, network: () => true, load: async () => ({ ready: true }), pause: ms => new Promise(done => setTimeout(done, 0)).then(() => { if (w.room) { w.now += ms; quotas(); } }),
    settle: async (thread, latest) => {
      if (settleFails(w, thread)) throw Error("Thread could not be settled");
      const newest = db.prepare("SELECT run_id id FROM orchestration_v2_projection_runs WHERE thread_id=? ORDER BY ordinal DESC LIMIT 1").get(thread).id;
      if (newest !== latest) throw Error("Thread could not be settled");
      w.settled.push(thread);
    }, ...on };
  const agent = limitedAgent(host, { id: "run" }, status?.(w), live), o = { project: "p", model: codex, brief: "TASK", returns: {}, ...options };
  w.result = await run((call === "try" ? agent.try : agent)("job", o)).catch(e => ({ error: e.message }));
  w.names = w.sent.map(s => s.name);
  return w;
}

test("a turn that works is sent once and carries its receipt", async t => {
  const w = await scene(t, {});
  assert.deepEqual(w.names, ["job"]);
  assert.deepEqual([w.result.outcome, w.result.value, w.result.receipt.state, w.result.receipt.end, w.result.receipt.thread, w.result.receipt.turn], ["done", 7, "finished", "done", "t1", "t1:1"]);
  assert.match(w.sent[0].brief, /^TASK\n\nWork alone/);
  assert.deepEqual([w.settled, w.sleeps], [["t1"], []]);
  const plain = await scene(t, {}, { call: "must" });
  assert.deepEqual([plain.result.value, plain.result.receipt.end], [7, "done"]);
});

test("a step may allow subagents and name its permission mode, also when it is continued", async t => {
  const plain = await scene(t, {});
  assert.deepEqual([plain.sent[0].runtimeMode, "delegates" in plain.sent[0]], ["auto", false]);
  const w = await scene(t, { job: [limit(HOUR, MIN)] }, { options: { delegates: true, runtimeMode: "full-access" } });
  assert.deepEqual(w.names, ["job", "job/continue-1"]);
  assert.deepEqual([w.sent[0].brief, w.sent[0].runtimeMode], ["TASK", "full-access"]);
  for (const s of w.sent) { assert.doesNotMatch(s.brief, /Work alone/); assert.ok(!("delegates" in s)); }
  assert.ok(!("runtimeMode" in w.sent[1]), "a continued thread keeps its mode");
});

test("a workflow checks again after a wait, right before the turn, and may refuse it", async t => {
  const checks = answer => { const seen = []; return [seen, x => lazy(async () => { seen.push(x); return answer(x); })]; };
  let [seen, recheck] = checks(() => "never asked");
  const direct = await scene(t, {}, { options: { recheck } });
  assert.deepEqual([direct.result.outcome, seen, "recheck" in direct.sent[0]], ["done", [], false], "no wait, no check");

  const low = { quota: { codex: now => (now < T0 + HOUR ? 0 : 80) } };
  [seen, recheck] = checks(() => "issue closed");
  const refused = await scene(t, {}, { ...low, options: { recheck } });
  assert.deepEqual([refused.sent, seen], [[], [{ step: "job", begun: false }]]);
  assert.deepEqual([refused.result.outcome, refused.result.reason, refused.result.refused, refused.result.receipt.state], ["failed", "issue closed", true, "unsent"]);

  [seen, recheck] = checks(() => "");
  const w = await scene(t, { job: [limit(HOUR, MIN)] }, { ...low, options: { recheck } });
  assert.deepEqual([w.result.outcome, w.names], ["done", ["job", "job/continue-1"]]);
  assert.deepEqual(seen, [{ step: "job", begun: false }, { step: "job/continue-1", begun: true }]);

  [seen, recheck] = checks(x => (x.begun ? "claim lost" : ""));
  const lost = await scene(t, { job: [limit(HOUR, MIN)] }, { options: { recheck } });
  assert.deepEqual([lost.names, lost.result.refused, lost.result.receipt.state, lost.result.thread], [["job"], true, "finished", { threadId: "t1" }]);

  [seen, recheck] = checks(() => "");
  await scene(t, { job: [limit(HOUR, MIN)] }, { options: { recheck, fallback: claude } });
  assert.deepEqual(seen, [{ step: "job/fallback", begun: true }]);
});

test("a check that outlasts the time for the step starts nothing", async t => {
  let world;
  const w = await scene(t, {}, { quota: { codex: now => (now < T0 + 30_000 ? 0 : 80) }, before: (_, x) => { world = x; },
    options: { notAfter: T0 + 2 * HOUR, recheck: () => lazy(async () => { world.now += 3 * HOUR; return ""; }) } });
  assert.deepEqual([w.sent, w.result.expired], [[], true]);
});

test("a start that the check delayed has to be allowed once more, and is checked again after another wait", async t => {
  const seen = [], order = [];
  let world;
  const w = await scene(t, {}, { quota: { codex: now => (now < T0 + 30_000 ? 0 : 80) },
    before: (name, x) => { world = x; if (name.startsWith("limits/ready/4/")) x.arm(true); },
    options: { recheck: x => lazy(async () => { seen.push(x.step); order.push(world.now); if (seen.length === 1) { world.now += HOUR; world.arm(false); } return ""; }) } });
  assert.deepEqual([w.result.outcome, w.names, seen], ["done", ["job"], ["job", "job/2"]]);
  assert.ok(w.sent[0].at >= order[1] && order[1] > order[0] + HOUR, "nothing is sent while agents are switched off");
});

test("a fallback keeps the options of the step, and one that is refused does not hide the work done", async t => {
  const w = await scene(t, { job: [limit(HOUR, MIN)] }, { options: { fallback: claude, delegates: true, runtimeMode: "full-access" } });
  assert.deepEqual([w.sent[1].name, w.sent[1].runtimeMode], ["job/fallback", "full-access"]);
  assert.doesNotMatch(w.sent[1].brief, /Work alone/);
  const refused = await scene(t, { job: [limit(HOUR, MIN)] }, { options: { fallback: claude, recheck: () => lazy(async () => "claim lost") } });
  assert.deepEqual([refused.names, refused.result.refused, refused.result.receipt.thread, refused.result.receipt.state, refused.result.thread], [["job"], true, "t1", "finished", { threadId: "t1" }]);
});

// T3 files a subagent's thread under the same run and step as the thread that started it.
for (const [end, first, wait] of [["limited", limit(2 * HOUR, MIN), 2 * HOUR], ["cut", crash("transport_error", MIN), 0]])
  test(`a ${end} step continues its own thread, not that of a subagent that worked longer`, async t => {
    const w = await scene(t, { job: [{ ...first, hold: x => { x.thread("reviewer", "job", "/r", "t1"); x.turn("reviewer", { take: 0 });
      x.db.prepare("UPDATE orchestration_v2_projection_runs SET requested_at=? WHERE thread_id='reviewer'").run(new Date(T0 - 9 * HOUR).toISOString()); } }] }, { options: { delegates: true } });
    assert.deepEqual([w.result.outcome, w.names, w.sent[1].thread], ["done", ["job", "job/continue-1"], { threadId: "t1" }]);
    assert.ok(w.sent[1].at - w.sent[0].at >= wait);
    assert.doesNotMatch(w.sent[1].brief, /also started in/);
    assert.equal(turnReceipt(w.root, { run: "run", step: "job" }).thread, "t1");
  });

for (const continued of [false, true])
  test(`a subagent at work holds the continuation back${continued ? " of a continued thread" : ""}, and one that hit a limit is settled`, async t => {
    let world;
    const begin = x => { world = x; x.thread("busy", "job", "", "t1"); x.turn("busy", { status: "running", take: 0 }); x.thread("spent", "job", "", "t1"); x.turn("spent", limit(HOUR, 0)); };
    const finish = name => { if (name === `limits/after/3/${continued ? "job/continue-1" : "job"}`) world.db.prepare("UPDATE orchestration_v2_projection_runs SET status='completed', completed_at=? WHERE thread_id='busy'").run(new Date(world.now).toISOString()); };
    const cut = { ...crash("transport_error", MIN), hold: begin };
    const w = await scene(t, continued ? { job: [crash("transport_error", MIN)], "job/continue-1": [cut] } : { job: [cut] }, { before: finish, options: { delegates: true } });
    const last = w.sent.at(-1);
    assert.deepEqual([w.result.outcome, last.name, last.thread], ["done", continued ? "job/continue-2" : "job/continue-1", { threadId: "t1" }]);
    assert.equal(w.sleeps.filter(([name]) => name.startsWith("limits/look/")).length, 2);
    assert.ok(w.settled.includes("spent"));
  });

for (const [who, busy] of [["a fork of the step's thread", "fork"], ["a subagent of such a fork", "forks"]]) test(`${who} is left alone`, async t => {
  const fork = turn => ({ hold: x => { x.thread("fork", "", "", "t1", "fork"); x.thread("forks", "", "", "fork", "subagent", "t1"); x.turn(busy, { ...turn, take: 0 }); } });
  const first = crash("transport_error", MIN);
  for (const turn of [{ status: "running" }, limit(HOUR)]) {
    const w = await scene(t, { job: [first], "job/continue-1": [{ ...first, ...fork(turn) }] });
    assert.deepEqual([w.result.outcome, w.names.length, w.settled], ["done", 3, ["t1"]]);
    assert.ok(!w.sleeps.some(([name]) => name.startsWith("limits/look/")));
    const direct = await scene(t, { job: [fork(turn)] });
    assert.deepEqual([direct.result.outcome, direct.settled], ["done", ["t1"]]);
  }
});

test("a subagent that hangs does not hold the step back for good", async t => {
  const w = await scene(t, { job: [{ ...crash("transport_error", MIN), hold: x => { x.thread("stuck", "job", "", "t1"); x.turn("stuck", { status: "running", take: 0 }); } }] },
    { before: (_, x) => { if (x.now > T0 + 20 * HOUR) throw Error("still waiting"); } });
  assert.deepEqual([w.result.outcome, w.names], ["done", ["job", "job/continue-1"]]);
  assert.ok(w.sent[1].at - w.sent[0].at >= 6 * HOUR && w.sent[1].at - w.sent[0].at < 7 * HOUR);
});

test("a workflow that waits for subagents itself hears at once of a turn that broke off, before anything starts again", async t => {
  const hang = x => { x.thread("stuck", "job", "", "t1"); x.turn("stuck", { status: "running", take: 0 }); };
  const go = async (options, first = crash("transport_error", MIN), more = {}) => {
    const seen = [], w = await scene(t, { job: [{ ...first, hold: hang }] }, { ...more, options: { delegates: true, ...options,
      ...(options.recheck !== false && { recheck: x => lazy(async () => { seen.push(x); return options.answer ?? ""; }) }) } });
    return { w, seen };
  };
  const { w, seen } = await go({ waitsForSubagents: true });
  assert.deepEqual([w.result.outcome, w.names, seen], ["done", ["job", "job/continue-1"], [{ step: "job/continue-1", begun: true }]]);
  assert.ok(w.sent[1].at - w.sent[0].at < 10 * MIN);
  assert.ok(!("waitsForSubagents" in w.sent[0]) && !("recheck" in w.sent[0]));
  const refused = await go({ waitsForSubagents: true, answer: "busy" });
  assert.deepEqual([refused.w.names, refused.w.result.refused, refused.w.result.receipt.end, refused.w.result.thread], [["job"], true, "cut", { threadId: "t1" }]);
  // Without the option, or without a check that could wait, everything stays as it was.
  for (const options of [{}, { waitsForSubagents: true, recheck: false }]) {
    const { w } = await go(options);
    assert.deepEqual([w.result.outcome, w.names], ["done", ["job", "job/continue-1"]]);
    assert.ok(w.sent[1].at - w.sent[0].at >= 6 * HOUR);
  }
  // Nor does a usage limit or another model skip the check.
  for (const [options, next] of [[{}, "job/continue-1"], [{ fallback: claude }, "job/fallback"], [{ fallback: claude, fallbackUnsentOnly: true }, "job/continue-1"]]) {
    const { w, seen } = await go({ waitsForSubagents: true, ...options }, limit(HOUR, MIN));
    assert.deepEqual([w.names, seen], [["job", next], [{ step: next, begun: true }]]);
  }
  // Quota that ran low after the turn broke off.
  const low = await go({ waitsForSubagents: true, fallback: claude }, undefined, { quota: { codex: now => (now > T0 + MIN ? 0 : 80) } });
  assert.deepEqual([low.w.names, low.seen], [["job", "job/fallback"], [{ step: "job/fallback", begun: true }]]);
});

test("the step's own thread still holds it back when the workflow waits for subagents itself", async t => {
  let world;
  const w = await scene(t, { job: [{ status: "running", take: MIN }] }, { options: { delegates: true, waitsForSubagents: true, recheck: () => lazy(async () => "") },
    before: (name, x) => { world = x; if (name === "limits/after/4/job") world.db.prepare("UPDATE orchestration_v2_projection_runs SET status='failed', completed_at=? WHERE thread_id='t1' AND status='running'").run(new Date(world.now).toISOString()); } });
  assert.deepEqual(w.names, ["job", "job/continue-1"]);
  assert.equal(w.sleeps.filter(([name]) => name.startsWith("limits/look/")).length, 3);
});

test("nor one that hangs while the continuation gets no turn", async t => {
  const stuck = { ...crash("transport_error", MIN), hold: x => { x.thread("stuck", "job", "", "t1"); x.turn("stuck", { status: "running", take: 0 }); } };
  const w = await scene(t, { job: [stuck], "job/continue-1": [] }, { before: (_, x) => { if (x.now > T0 + 20 * HOUR) throw Error("still waiting"); } });
  assert.deepEqual([w.result.outcome, w.names], ["done", ["job", "job/continue-1", "job/continue-2"]]);
  assert.ok(w.sent[2].at - w.sent[0].at >= 6 * HOUR && w.sent[2].at - w.sent[0].at < 7 * HOUR);
});

test("a subagent of a subagent holds its thread back as well", async t => {
  const w = await scene(t, { job: [crash("transport_error", MIN)], "job/continue-1": [{ ...crash("transport_error", MIN), hold: x => {
    x.thread("child", "", "", "t1"); x.turn("child", { take: 0 }); x.thread("grandchild", "", "", "child", "subagent", "t1"); x.turn("grandchild", { status: "running", take: 0 }); } }] },
    { before: (_, x) => { if (x.now > T0 + 20 * HOUR) throw Error("still waiting"); } });
  assert.equal(w.result.outcome, "done");
  assert.ok(w.sent[2].at - w.sent[1].at >= 6 * HOUR);
});

test("a limited subagent of a continued thread is settled, whatever step it is filed under", async t => {
  let before;
  const w = await scene(t, { job: [crash("transport_error", MIN)], "job/continue-1": [{ ...crash("transport_error", MIN), hold: x => { x.thread("spent", "", "", "t1"); x.turn("spent", limit(HOUR, 0)); } }],
    "job/continue-2": [{ hold: x => { before = x.settled.includes("spent"); } }] });
  assert.deepEqual([w.result.outcome, before], ["done", true], "settled before the thread goes on");
});

test("a turn that the thread got during the check is not taken for the step's own", async t => {
  let world;
  const w = await scene(t, { job: [crash("transport_error", MIN)] }, { before: (_, x) => { world = x; },
    options: { recheck: () => lazy(async () => { world.turn("t1", { take: 0 }); return ""; }), cuts: 1 } });
  assert.equal(w.result.outcome, "done");
  world.db.prepare("DELETE FROM orchestration_v2_projection_runs WHERE run_id='t1:3'").run();
  world.db.prepare("UPDATE workflow_steps SET status='failed' WHERE name='job/continue-1'").run();
  assert.equal(turnReceipt(w.root, { run: "run", step: "job/continue-1", thread: "t1" }).state, "unsent");
});

test("a usage limit settles both threads, waits for the reset and continues the one that worked", async t => {
  const w = await scene(t, { job: [limit(2 * HOUR, 5 * MIN), { ...limit(2 * HOUR), path: "/other" }] });
  assert.deepEqual(w.names, ["job", "job/continue-1"]);
  assert.deepEqual([...new Set(w.settled)].sort(), ["t1", "t2"]);
  assert.deepEqual(w.sent[1].thread, { threadId: "t1" });
  assert.ok(w.sent[1].at >= w.sent[0].at + 5 * MIN + 2 * HOUR && w.sent[1].at < w.sent[0].at + 5 * MIN + 2 * HOUR + MIN);
  assert.match(w.sent[1].brief, /usage limit cut off.*do not repeat it.*\/other.*TASK/s);
  assert.equal(w.sent[1].model, undefined);
  assert.deepEqual([w.result.outcome, w.result.receipt.thread, w.result.receipt.turn], ["done", "t1", "t1:2"]);
  // The second start can be the one that did the work.
  const second = await scene(t, { job: [limit(HOUR), limit(HOUR, 9 * MIN)] });
  assert.equal(second.sent[1].thread.threadId, "t2");
});

test("a limit longer than a day, one without a reset and one that comes back at once are waited for", async t => {
  const week = await scene(t, { job: [limit(100 * HOUR), limit(100 * HOUR)] });
  assert.ok(week.sleeps[0][1] > 99 * HOUR);
  const unknown = await scene(t, { job: [limit(null), limit(null)] });
  assert.deepEqual([unknown.sleeps[0][1], unknown.result.outcome], [HOUR, "done"]);
  const past = limit(-MIN), again = { job: [past, past] };
  for (let i = 1; i < 6; i++) again[`job/continue-${i}`] = [past, past];
  const loop = await scene(t, again);
  assert.deepEqual([loop.result.outcome, loop.sleeps.map(([, ms]) => ms)], ["done", [1000, MIN, 2 * MIN, 4 * MIN, 8 * MIN, 15 * MIN]]);
});

test("a first thread is settled while T3's own second start still works", async t => {
  let during = null;
  const w = await scene(t, { job: [limit(MIN), { take: HOUR }] }, { before: (name, w) => { if (name.startsWith("limits/after/")) during = [...w.settled]; } });
  assert.deepEqual([during, w.names, w.result.receipt.thread], [["t1"], ["job"], "t2"]);
});

test("the look for a second start ends with a cancelled run, because T3 cleans up only after every step", async t => {
  let ended;
  const hold = async w => { w.db.exec("UPDATE workflow_runs SET ended_at='x'"); for (let i = 0; i < 100 && !ended; i++) { await new Promise(done => setTimeout(done, 5)); ended = w.db.prepare("SELECT 1 FROM workflow_steps WHERE name='limits/watch/job'").get(); } };
  await scene(t, { job: [{ hold }] });
  assert.ok(ended, "it ended while the agent still worked");
});

test("a run cancelled right after T3's second start leaves no thread set to resume, and a refusal does not hold back its cleanup", async t => {
  for (const [refusals, settled] of [[0, ["t1"]], [2, ["t1"]], [Infinity, []]]) {
    let cancel, asked = 0, during; const cancelled = new Promise(done => { cancel = done; });
    const ended = w => w.db.prepare("SELECT 1 FROM workflow_steps WHERE name='limits/watch/job'").get();
    const hold = async w => { w.db.exec("UPDATE workflow_runs SET ended_at='x'"); cancel(); for (let i = 0; i < 100 && !ended(w); i++) await new Promise(done => setTimeout(done, 5)); during = [!!ended(w), [...w.settled]]; };
    // The first look comes before the second start, the next one after the cancel.
    await scene(t, { job: [limit(HOUR), { hold }] }, { on: { pause: async () => { await cancelled; await new Promise(done => setTimeout(done, 0)); } }, settleFails: () => !during && asked++ < refusals });
    assert.deepEqual(during, [true, settled]);
  }
});

test("in a continued thread only the turns of this step count", async t => {
  const w = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { options: { thread: { threadId: "old" }, model: undefined, project: undefined },
    before: (name, w) => { if (name === "limits/ready/1/job") { w.thread("old", "earlier"); w.turn("old", limit(9 * HOUR)); } } });
  assert.deepEqual([w.names, w.sent.map(s => s.thread.threadId), w.sleeps.length], [["job", "job/continue-1"], ["old", "old"], 1]);
  assert.ok(w.sleeps[0][1] < 2 * HOUR);
  const unsent = await scene(t, { job: [], "job/continue-1": [], "job/continue-2": [], "job/continue-3": [] }, { options: { thread: { threadId: "old" } }, before: (name, w) => { if (name === "limits/ready/1/job") { w.thread("old", "earlier"); w.turn("old", limit(9 * HOUR)); } } });
  assert.equal(unsent.result.outcome, "failed");
  assert.deepEqual([unsent.settled, unsent.result.receipt.end], [[], ""]);
});

test("a turn that was cut off is continued, a few times", async t => {
  const w = await scene(t, { job: [crash("transport_error", MIN), crash()] });
  assert.deepEqual([w.names, w.sent[1].thread.threadId, w.settled], [["job", "job/continue-1"], "t1", ["t1", "t2"]]);
  assert.match(w.sent[1].brief, /^An interruption cut off/);
  const empty = await scene(t, { job: [{ empty: true }] }); // ended without a result
  assert.deepEqual([empty.names.length, empty.result.outcome], [2, "done"]);
  const c = [crash(), crash()], never = await scene(t, { job: c, "job/continue-1": c, "job/continue-2": c, "job/continue-3": c });
  assert.deepEqual([never.names.length, never.result.outcome, never.result.receipt.state, never.result.receipt.end], [4, "failed", "finished", "cut"]);
  const none = await scene(t, { job: c }, { options: { cuts: 0 } });
  assert.deepEqual([none.names, none.result.receipt.error, none.result.thread], [["job"], "broke", { threadId: "t1" }]);
});

test("what starting again does not change ends the step", async t => {
  for (const x of [crash("permission_error"), crash("validation_error"), { status: "interrupted" }]) {
    const w = await scene(t, { job: [x] });
    assert.deepEqual([w.names, w.result.outcome, w.result.receipt.end, w.sleeps], [["job"], "failed", "halted", []]);
  }
  const must = await scene(t, { job: [crash("permission_error")] }, { call: "must" });
  assert.match(must.stopped, /Agent failed/);
});

test("a task that never reached an agent is sent again as it was", async t => {
  const w = await scene(t, { job: [] });
  assert.deepEqual([w.names, w.sent[1].thread, w.sent[1].model, w.result.outcome], [["job", "job/continue-1"], undefined, codex, "done"]);
  assert.match(w.sent[1].brief, /^TASK/);
  const none = Object.fromEntries(["job", "job/continue-1", "job/continue-2", "job/continue-3"].map(n => [n, []]));
  const never = await scene(t, none);
  assert.deepEqual([never.result.outcome, never.result.receipt.state, never.result.receipt.thread], ["failed", "unsent", ""]);
  // Not "unsent" when an earlier turn did reach it.
  const later = await scene(t, { ...none, job: [crash(), crash()] });
  assert.deepEqual([later.result.receipt.state, later.result.receipt.thread], ["finished", "t1"]);
});

const noWorktree = () => ({ failure: { class: "validation_error", code: "workspace_preparation_failed", message: "Workspace preparation failed: git fetch origin failed" }, take: 5000 });
test("a task whose worktree could not be made was not sent, and starts again as it was", async t => {
  const w = await scene(t, { job: [noWorktree(), noWorktree()] });
  assert.deepEqual([w.result.outcome, w.names], ["done", ["job", "job/continue-1"]]);
  assert.ok(w.sent.every(s => s.brief === w.sent[0].brief && !s.thread), "a new thread gets the original task");
  const never = await scene(t, { job: [noWorktree(), noWorktree()], "job/continue-1": [noWorktree(), noWorktree()] }, { options: { cuts: 1 } });
  const { outcome, thread, receipt } = never.result;
  assert.deepEqual([outcome, thread, receipt.state, receipt.end, receipt.thread, receipt.turn, never.names.length], ["failed", undefined, "unsent", "", "", "", 2]);
  assert.match(receipt.error, /git fetch origin failed/);
  assert.equal(turnReceipt(never.root, { run: "run", step: "job" }).state, "unsent");
});
test("T3's second start counts when only the first one had no worktree", async t => {
  const w = await scene(t, { job: [noWorktree(), crash()] });
  assert.deepEqual([w.names, w.sent[1].thread.threadId], [["job", "job/continue-1"], "t2"]);
  assert.match(w.sent[1].brief, /^An interruption cut off your work/);
});
test("a step that runs once is not started again without a worktree either", async t => {
  const w = await scene(t, { job: [noWorktree(), noWorktree()] }, { options: { once: true } });
  assert.deepEqual([w.result.outcome, w.result.receipt.state, w.names], ["failed", "unsent", ["job"]]);
});

test("a turn that still runs is waited for, never sent twice", async t => {
  let looks = 0;
  const finish = w => w.db.prepare("UPDATE orchestration_v2_projection_runs SET status='completed', completed_at=? WHERE status='running'").run(new Date(w.now).toISOString());
  const w = await scene(t, { job: [{ status: "running" }] }, { before: (name, w) => { if (name.startsWith("limits/after/") && ++looks === 4) finish(w); } });
  assert.deepEqual([w.names, w.result.outcome], [["job", "job/continue-1"], "done"]);
  assert.ok(w.sent[1].at - w.sent[0].at > 7 * MIN);
  const late = await scene(t, { job: [{ status: "running" }] }, { options: { notAfter: T0 + HOUR } });
  assert.deepEqual([late.names, late.result.outcome, late.result.receipt.state, late.result.receipt.thread], [["job"], "failed", "unknown", "t1"]);
});

test("T3 resumed a thread before it could be settled: its turn is waited for", async t => {
  let once = false;
  const w = await scene(t, { job: [limit(1), limit(1)] }, { settleFails: (w, thread) => {
    if (once || thread !== "t1") return false;
    once = true; w.turn("t1", { status: "running" }); return true;
  }, before: (name, w) => { if (name === "limits/after/3/job") w.db.prepare("UPDATE orchestration_v2_projection_runs SET status='completed', completed_at=? WHERE status='running'").run(new Date(w.now).toISOString()); } });
  assert.deepEqual([w.names, w.result.outcome], [["job", "job/continue-1"], "done"]);
});

test("threads that cannot be settled: a result is kept, and otherwise nothing is sent again", async t => {
  const done = await scene(t, { job: [limit(HOUR), {}] }, { settleFails: () => true });
  assert.deepEqual([done.result.outcome, done.result.receipt.state], ["done", "finished"]);
  const failed = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { settleFails: () => true });
  assert.deepEqual([failed.names, failed.result.outcome, failed.result.receipt.state], [["job"], "failed", "unknown"]);
});

test("no turn starts after its deadline", async t => {
  const w = await scene(t, { job: [limit(3 * HOUR), limit(3 * HOUR)] }, { options: { notAfter: T0 + HOUR } });
  assert.deepEqual([w.names, w.result.expired, w.result.receipt.end, w.sleeps, [...new Set(w.settled)].length], [["job"], true, "limit", [], 2]);
  const over = await scene(t, {}, { options: { notAfter: T0 } });
  assert.deepEqual([over.names, over.result.expired, over.result.receipt.state], [[], true, "unsent"]);
});

test("no turn starts when the deadline passes while the machine load is sampled", async t => {
  for (const ready of [true, false]) {
    let clock;
    const w = await scene(t, {}, { options: { notAfter: T0 + 100 }, before: (_, world) => { clock = world; }, on: { load: async () => { clock.now += 300; return { ready }; } } });
    assert.deepEqual([w.names, w.sleeps, w.result.outcome, w.result.expired], [[], [], "failed", true]);
  }
});

test("no turn starts when the deadline passes while the status goes back to normal", async t => {
  const start = async left => {
    let samples = 0;
    return scene(t, {}, { options: { notAfter: T0 + 2 * MIN }, on: { load: async () => ({ ready: ++samples > 1 }) },
      status: w => ({ hold: () => lazy(async () => {}), restore: () => lazy(async () => { w.now = T0 + 2 * MIN - left; }) }) });
  };
  const late = await start(-100), intime = await start(100);
  assert.deepEqual([late.names, late.result.outcome, late.result.expired, late.result.receipt.state], [[], "failed", true, "unsent"]);
  assert.deepEqual([intime.names, intime.result.outcome], [["job"], "done"]);
});

test("no turn starts when the deadline passes while T3 journals the last check", async t => {
  const start = (take, sent = false) => scene(t, {}, { options: { notAfter: T0 + 200, once: true, fallback: claude }, after: (name, w) => {
    if (name !== "limits/ready/1/job") return;
    w.now += take;
    if (sent) w.db.prepare("INSERT INTO workflow_steps VALUES ('run','job','agent','running',1,NULL,NULL,NULL)").run();
  } });
  const late = await start(300), intime = await start(100), replayed = await start(300, true);
  assert.deepEqual([late.names, late.result.outcome, late.result.expired, late.result.receipt.state], [[], "failed", true, "unsent"]);
  assert.deepEqual([intime.names, intime.result.outcome], [["job"], "done"]);
  assert.deepEqual([replayed.names, replayed.result.outcome], [["job"], "done"]); // T3 answers a step that it has started from its journal
});

test("a late start waits for T3's records when they cannot be read", async t => {
  for (const sent of [false, true]) {
    let world, pauses = 0;
    const table = (from, to) => world.db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
    const w = await scene(t, {}, { options: { notAfter: T0 + 200, once: true, fallback: claude }, after: (name, x) => {
      if (name !== "limits/ready/1/job") return;
      world = x; x.now += 300;
      if (sent) x.db.prepare("INSERT INTO workflow_steps VALUES ('run','job','agent','running',1,NULL,NULL,NULL)").run();
      table("workflow_steps", "hidden");
    }, on: { pause: async () => { await new Promise(done => setTimeout(done, 0)); if (++pauses === 3) table("hidden", "workflow_steps"); } } });
    assert.ok(pauses >= 3);
    assert.deepEqual([w.names, w.result.outcome, !!w.result.expired], sent ? [["job"], "done", false] : [[], "failed", true]);
  }
});

test("a new thread needs a model, and only this server is supported", async t => {
  // A continued one keeps its own model, as other tests show.
  const none = await scene(t, {}, { options: { model: undefined } });
  assert.deepEqual([none.names, none.stopped], [[], "An agent step in a new thread needs a model."]);
  const remote = await scene(t, {}, { options: { environment: "e" } });
  assert.deepEqual([remote.names, remote.stopped], [[], "An agent with a usage-limit wait runs on this server only."]);
});

test("a start waits for the network, the machine and the quota", async t => {
  const offline = await scene(t, {}, { on: { network: (() => { let n = 0; return () => ++n > 2; })() } });
  assert.deepEqual([offline.sleeps, offline.names], [[], ["job"]]);
  const busy = await scene(t, {}, { on: { load: (() => { let n = 0; return async () => ({ ready: ++n > 1 }); })() } });
  assert.deepEqual([busy.sleeps, busy.names], [[], ["job"]]);
  const low = await scene(t, {}, { quota: { codex: now => (now < T0 + 5 * HOUR ? 3 : 90) } });
  assert.ok(low.sent[0].at >= T0 + 5 * HOUR);
  // Readings that are old or missing hold nothing back, because a limit is handled anyway.
  const old = await scene(t, {}, { quota: { age: 3600 } });
  assert.deepEqual([old.sleeps, old.result.outcome], [[], "done"]);
  // A database that cannot be read for a moment delays it too.
  let n = 0;
  const locked = await scene(t, {}, { on: { network: () => { if (++n < 3) throw Error("database is locked"); return true; } } });
  assert.deepEqual([locked.sleeps.length, locked.result.outcome], [2, "done"]);
});

const ROOM = /^limits\/room\//, steps = w => [...w.keys].filter(x => x.startsWith("limits/ready/") || ROOM.test(x));
const loaded = (until, seen = []) => { let w; return { before: (_, x) => { w = x; }, on: { load: async () => { seen.push(w.now); return { ready: w.now >= T0 + until }; } } }; };

test("a start that was turned away for hours begins within about a minute once there is room, and its journal stays small", async t => {
  for (const wait of [20 * MIN, 5 * HOUR]) {
    const looks = [], w = await scene(t, {}, loaded(wait, looks));
    assert.equal(w.result.outcome, "done");
    assert.ok(w.sent[0].at - (T0 + wait) <= MIN, `it began ${(w.sent[0].at - T0 - wait) / 1000} seconds late`);
    assert.deepEqual([steps(w), w.sleeps], [["limits/ready/1/job", "limits/room/2/job"], []]);
    const gaps = looks.slice(1).map((at, i) => at - looks[i]);
    assert.ok(gaps.every(x => x >= 40_000 && x <= MIN), "each look comes 40 to 60 seconds after the one before");
    assert.ok(new Set(gaps).size > 1, "and not always after the same time, so several starts drift apart");
  }
});

test("a start tells what it waits for, and only a busy machine and a missing network are looked at each minute", async t => {
  const log = [], status = () => ({ hold: (x, details) => lazy(async () => { log.push(x); waitsFor.add(details?.waitsFor); }), restore: () => lazy(async () => { log.push("restore"); }) });
  const waitsFor = new Set();
  let world;
  const at = () => world.now - T0;
  const w = await scene(t, {}, { status, before: (_, x) => { world = x; }, on: { network: () => at() < 10 * MIN || at() > 30 * MIN, load: async () => ({ ready: at() > 60 * MIN }) } });
  assert.deepEqual(log, ["Waiting because the machine is busy", "Waiting for the network", "Waiting because the machine is busy", "restore"]);
  assert.deepEqual([w.result.outcome, w.sleeps, steps(w).length], ["done", [], 4]);
  log.length = 0;
  const off = await scene(t, {}, { status, before: (name, x) => { x.arm(+name.split("/")[2] > 5); } });
  assert.deepEqual([off.sleeps.map(([, ms]) => ms / MIN), new Set(log)], [[1, 2, 4, 8, 15], new Set(["Waiting because new agents are switched off", "restore"])]);
  // The quota runs low while the machine is busy: that wait goes on as it always did.
  log.length = 0;
  const low = await scene(t, {}, { status, ...loaded(5 * MIN), quota: { codex: now => (now > T0 + 3 * MIN && now < T0 + 2 * HOUR ? 3 : 90) } });
  assert.deepEqual([[...new Set(log)], low.sleeps.length > 0, low.result.outcome], [["Waiting because the machine is busy", "Waiting for the model's quota", "restore"], true, "done"]);
  assert.deepEqual([...waitsFor], ["machine"]);
});

test("the wait for room ends at the deadline, and soon after its run was cancelled", async t => {
  const late = await scene(t, {}, { ...loaded(HOUR), options: { notAfter: T0 + 10 * MIN } });
  assert.deepEqual([late.names, late.result.expired, late.now - T0 <= 10 * MIN + 5000], [[], true, true]);
  let world, ended, took;
  await scene(t, {}, { on: { load: async () => ({ ready: !!ended }), pause: async ms => {
    await new Promise(done => setTimeout(done, 0));
    world.now += ms;
    if (!ended && world.now > T0 + 5 * MIN) { ended = world.now; world.db.exec("UPDATE workflow_runs SET ended_at='now'"); }
  } }, before: (_, x) => { world = x; }, after: (name, x) => { if (ROOM.test(name)) took ??= x.now - ended; } });
  assert.ok(took <= 5000, `it ended after ${took} ms`);
});

test("records that cannot be read for a moment don't end the wait for room", async t => {
  let n = 0;
  const w = await scene(t, {}, { on: { load: async () => { if (++n > 2 && n < 6) throw Error("database is locked"); return { ready: n > 6 }; } } });
  assert.deepEqual([w.result.outcome, w.sleeps, steps(w).length], ["done", [], 2]);
  n = 0;
  const worse = await scene(t, {}, { on: { load: async () => { if (++n > 2 && n < 8) throw Error("database is locked"); return { ready: n > 8 }; } } });
  assert.deepEqual([worse.result.outcome, worse.sleeps.length], ["done", 1]);
});

test("the start that waits longest goes first, but one that never gets a look holds nobody back for good", async t => {
  const other = (w, step = "limits/room/2/theirs", status = "running", run = "other") => w.db.prepare("INSERT INTO workflow_steps VALUES (?,?,'step',?,1,NULL,NULL,NULL)").run(run, step, status);
  const runs = (w, ended = null) => w.db.prepare("INSERT INTO workflow_runs VALUES ('other',?)").run(ended);
  const scenario = (setup, more = {}) => { let begun = false; return scene(t, more.turns ?? {}, { ...more, before: (name, w) => { if (!begun) { begun = true; setup(w); } more.before?.(name, w); } }); };
  const began = w => (w.sent[0].at - T0) / MIN;
  // A newcomer waits behind it, and goes once that one has started.
  let gone;
  const newcomer = await scenario(w => { runs(w); other(w); }, { after: (name, w) => { if (name === "limits/ready/1/job") { gone = true; w.db.exec("UPDATE workflow_steps SET status='completed' WHERE run_id='other'"); } } });
  assert.deepEqual([gone, steps(newcomer).length, began(newcomer) <= 1, newcomer.sleeps], [true, 2, true, []]);
  // Behind one that stays it gives way twice in all, also when T3 restarts again and again, when what it waits for changes, and in the
  // starts that follow.
  const gave = w => w.db.prepare("SELECT name, result_json AS result FROM workflow_steps WHERE run_id='run' AND name GLOB 'limits/r*'").all().filter(x => JSON.parse(x.result ?? "null")?.value.kind === "behind").map(x => x.name);
  const stays = w => { runs(w); other(w); };
  const stuck = await scenario(stays);
  assert.deepEqual([gave(stuck), steps(stuck).length, stuck.result.outcome], [["limits/ready/1/job", "limits/room/2/job"], 3, "done"]);
  assert.ok(began(stuck) <= 2, `it began after ${began(stuck)} minutes`);
  let here, next = T0 + 75_000;
  const restarted = await scenario(w => { here = w; stays(w); }, { on: { pause: async ms => {
    await new Promise(done => setTimeout(done, 0));
    if (!here.room) return;
    here.now += ms;
    if (here.now >= next && here.restarts < 40) { next = here.now + 90_000; throw RESTART; }
  } } });
  assert.deepEqual([gave(restarted).length, restarted.result.outcome], [2, "done"]);
  assert.ok(restarted.restarts > 0 && began(restarted) <= 4, `it began after ${began(restarted)} minutes and ${restarted.restarts} restarts`);
  let look = 0;
  const flapping = await scenario(stays, { on: { network: () => ++look % 2 === 0 } });
  assert.deepEqual([gave(flapping).length, flapping.result.outcome], [2, "done"]);
  for (const [options, second] of [[{}, "job/continue-1"], [{ fallback: claude }, "job/fallback"]]) {
    const followed = await scenario(stays, { options, turns: { job: [limit(HOUR), limit(HOUR)] } });
    assert.deepEqual([followed.names, gave(followed)], [["job", second], ["limits/ready/1/job", "limits/room/2/job"]]);
  }
  // Also when the workflow checks again after the wait: that look gives way no further.
  let checks = 0;
  const checked = await scenario(w => { runs(w); other(w); }, { options: { notAfter: T0 + 30 * MIN, recheck: () => lazy(async () => { checks++; return ""; }) } });
  assert.deepEqual([checked.result.outcome, checks, gave(checked).length, steps(checked).length], ["done", 1, 2, 4]);
  // Neither one that has ended, nor one that waits for something else, nor a finished wait counts.
  for (const setup of [w => { runs(w, "now"); other(w); }, w => { runs(w); other(w, "limits/hold/2/theirs"); }, w => { runs(w); other(w, "limits/room/2/theirs", "completed"); }])
    assert.equal(began(await scenario(setup)), 0);
  // One that began to wait later does not come first, also when this start has to wait a second time.
  const busy = loaded(5 * MIN);
  let world;
  const older = await scene(t, {}, { ...busy, before: (name, w) => { busy.before(name, w); }, on: { ...busy.on, pause: async ms => {
    await new Promise(done => setTimeout(done, 0));
    world.now += ms;
    if (!world.joined) { world.joined = true; runs(world); other(world); }
  } }, after: (_, w) => { world = w; } });
  assert.ok(began(older) <= 6, `it began after ${began(older)} minutes`);
  const again = await scenario(w => { runs(w); w.db.exec("INSERT INTO workflow_steps VALUES ('run','limits/room/2/job','step','completed',1,NULL,NULL,NULL)"); other(w); });
  assert.equal(began(again), 0);
  // The wait of another step of the same run counts like any other.
  assert.ok(began(await scenario(w => other(w, "limits/room/2/job2", "running", "run"))) > 1);
});

test("a thread whose work is over is put away, whatever came of it", async t => {
  const settled = async (turns, more) => [...new Set((await scene(t, turns, more)).settled)].sort();
  assert.deepEqual(await settled({}), ["t1"]);
  assert.deepEqual(await settled({ job: [crash("permission_error"), crash("permission_error")] }), ["t1", "t2"]);
  assert.deepEqual(await settled({ job: [crash(), crash()], "job/continue-1": [limit(HOUR), limit(HOUR)], "job/fallback": [{}] }, { options: { fallback: claude } }), ["t1", "t2", "t3"]);
  // One that cannot be put away changes nothing about the result.
  assert.equal((await scene(t, {}, { settleFails: () => true })).result.outcome, "done");
  // A turn that may still run is left alone, also next to the one that gave the result.
  assert.deepEqual(await settled({ job: [{ status: "running" }, {}] }), ["t2"]);
  // So is a thread of another step, also when that step's name starts the same.
  const other = { before: (name, w) => { if (name === "limits/ready/1/job") {
    w.db.prepare("INSERT INTO workflow_steps VALUES ('run','job2','agent','completed',1,'other',NULL,NULL)").run(); w.thread("other", "job2"); w.turn("other", {});
  } } };
  assert.deepEqual(await settled({}, other), ["t1"]);
  assert.deepEqual((await scene(t, { job: [{ status: "running" }] }, { options: { notAfter: T0 + HOUR } })).settled, []);
});

test("the host's quota policy opens neither the switch nor a low quota here", async t => {
  const allow = w => writeFileSync(join(w.root, "workflow-safety/quota-policy.json"), JSON.stringify({ maxAgeSeconds: 21600, requireClaude5h: false, staleAction: "ask", allowGemini: true }), { mode: 0o600 });
  const off = await scene(t, {}, { before: (_, w) => { allow(w); w.arm(w.now >= T0 + 2 * HOUR); } });
  assert.ok(off.sent[0].at >= T0 + 2 * HOUR);
  const low = await scene(t, {}, { before: (_, w) => allow(w), quota: { codex: now => (now < T0 + 5 * HOUR ? 3 : 90) } });
  assert.ok(low.sent[0].at >= T0 + 5 * HOUR);
});

test("nothing starts while agents are switched off", async t => {
  // Until a time, or until the switch was set at all.
  const held = off => ({ before: (name, w) => { if (w.now < T0 + HOUR) off(w); else w.arm(true); } });
  const put = text => w => writeFileSync(join(w.root, "workflow-safety/budget.json"), text);
  for (const off of [w => w.arm(false), w => rmSync(join(w.root, "workflow-safety/budget.json"), { force: true }), put("{"), put('{"armed":true}'),
    put('{"version":3,"armed":true,"active":[],"blocked":[],"calls":[],"failedAt":{}}')]) {
    const w = await scene(t, {}, held(off));
    assert.deepEqual([w.names, w.result.outcome], [["job"], "done"]);
    assert.ok(w.sent[0].at >= T0 + HOUR);
  }
  // Neither the continuation after a reset nor the model that would take over.
  const off = { before: (name, w) => w.arm(!(w.sent.length === 1 && w.now < T0 + 5 * HOUR)) };
  const later = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, off);
  assert.deepEqual([later.names, new Set(later.settled).size], [["job", "job/continue-1"], 2]);
  assert.ok(later.sent[1].at >= T0 + 5 * HOUR);
  const other = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { ...off, options: { fallback: claude } });
  assert.deepEqual(other.names, ["job", "job/fallback"]);
  assert.ok(other.sent[1].at >= T0 + 5 * HOUR);
  // The deadline ends that wait too.
  const late = await scene(t, {}, { before: (_, w) => w.arm(false), options: { notAfter: T0 + HOUR } });
  assert.deepEqual([late.names, late.result.expired], [[], true]);
  // No wait goes past the deadline, also not the pause after a turn that was cut off.
  const cut = { job: [crash(), crash()], "job/continue-1": [crash(), crash("transport_error", 38.7 * MIN)] };
  for (const [turns, more] of [[{}, { before: (_, w) => w.arm(false) }], [{ job: [{ status: "running" }] }, {}], [cut, {}]]) {
    const w = await scene(t, turns, { ...more, options: { notAfter: T0 + 40 * MIN } });
    assert.ok(w.now >= T0 + 40 * MIN && w.now <= T0 + 41 * MIN, `ended after ${(w.now - T0) / MIN} minutes`);
  }
});

test("another model takes over where the caller allows it", async t => {
  const options = { fallback: claude }, low = { codex: () => 3 };
  const start = await scene(t, {}, { options, quota: low });
  assert.deepEqual([start.names, start.sent[0].model], [["job/fallback"], claude]);
  const mid = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { options });
  assert.deepEqual([mid.names, mid.sent[1].model, mid.sent[1].thread, [...new Set(mid.settled)].length], [["job", "job/fallback"], claude, undefined, 3]);
  const unsent = { ...options, fallbackUnsentOnly: true };
  assert.deepEqual((await scene(t, {}, { options: unsent, quota: low })).names, ["job/fallback"]);
  const stays = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { options: unsent });
  assert.deepEqual(stays.names, ["job", "job/continue-1"]);
});

test("a step that runs once is not started again, and only another model can take over", async t => {
  const once = { once: true }, both = { once: true, fallback: claude };
  // T3's own second start happens inside the first step. Nothing may follow it.
  for (const [turns, end] of [[[limit(HOUR), limit(HOUR)], "limit"], [[limit(null), limit(null)], "limit"], [[crash(), crash()], "cut"], [[{ empty: true }], "done"], [[], ""]]) {
    const w = await scene(t, { job: turns }, { options: once });
    assert.deepEqual([w.names, w.sleeps, w.result.outcome, w.result.receipt.end], [["job"], [], "failed", end]);
  }
  const cut = await scene(t, { job: [crash(), crash()] }, { options: both });
  assert.deepEqual([cut.names, cut.result.outcome], [["job"], "failed"]);
  const moved = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { options: both });
  assert.deepEqual([moved.names, moved.result.outcome], [["job", "job/fallback"], "done"]);
  const out = await scene(t, { job: [limit(HOUR), limit(HOUR)], "job/fallback": [limit(HOUR), limit(HOUR)] }, { options: both });
  assert.deepEqual([out.names, out.sleeps, out.result.outcome, [...new Set(out.settled)].length], [["job", "job/fallback"], [], "failed", 4]);
});

test("a later reader learns what became of a step", async t => {
  const w = await scene(t, { job: [crash("transport_error", MIN), crash()] }, { options: { cuts: 0 } });
  assert.deepEqual(turnReceipt(w.root, { run: "run", step: "job" }), w.result.receipt);
  assert.equal(turnReceipt(w.root, { run: "run", step: "other" }).state, "unsent");
  w.thread("bare", "bare");
  assert.deepEqual([turnReceipt(w.root, { run: "run", step: "bare" })].map(r => [r.state, r.thread]), [["unsent", "bare"]]);
  w.db.exec("INSERT INTO orchestration_v2_effect_outbox VALUES ('bare','provider-turn.start','pending')");
  assert.equal(turnReceipt(w.root, { run: "run", step: "bare" }).state, "unknown");
});

const none = Object.fromEntries(["", "/continue-1", "/continue-2", "/continue-3"].flatMap(x => [["job" + x, []], ["job/fallback" + x, []]]));
const earlier = (name, w) => { if (name === "limits/ready/1/job") { w.thread("old", "earlier"); w.turn("old", {}); } };
test("the receipt of a result names the turn that gave it", async t => {
  const w = await scene(t, { job: [crash("transport_error", HOUR), { take: MIN, path: "/two" }] });
  const { startedAt, endedAt, ...rest } = w.result.receipt;
  assert.deepEqual(rest, { state: "finished", end: "done", thread: "t2", turn: "t2:1", path: "/two", error: "" });
  assert.equal(Date.parse(endedAt) - Date.parse(startedAt), MIN);
  assert.deepEqual(turnReceipt(w.root, { run: "run", step: "job" }), w.result.receipt);
});

test("a model that takes over and never starts does not hide the work before it", async t => {
  const job = [limit(3 * HOUR, 10 * MIN), limit(3 * HOUR)];
  for (const [turns, options] of [[{ job }, { notAfter: T0 + 5 * MIN }], [{ ...none, job }, {}]]) {
    const w = await scene(t, turns, { options: { fallback: claude, ...options } });
    assert.deepEqual([w.result.outcome, w.result.receipt.state, w.result.receipt.end, w.result.receipt.turn, w.result.thread], ["failed", "finished", "limit", "t1:1", { threadId: "t1" }]);
  }
});

test("a later reader finds every start of a step", async t => {
  const same = w => assert.deepEqual(turnReceipt(w.root, { run: "run", step: "job", ...(w.sent[0].thread && { thread: "old" }) }), w.result.receipt);
  same(await scene(t, { job: [] }));
  same(await scene(t, {}, { options: { fallback: claude }, quota: { codex: () => 3 } }));
  same(await scene(t, { job: [limit(HOUR, MIN), limit(HOUR)] }, { options: { fallback: claude } }));
  const old = { options: { thread: { threadId: "old" } }, before: earlier };
  same(await scene(t, { job: [crash(), crash()] }, old));
  const unsent = await scene(t, none, old);
  assert.equal(turnReceipt(unsent.root, { run: "run", step: "job", thread: "old" }).state, "unsent");
  // The thread that a step continued is known from T3's record of the step.
  const continued = await scene(t, { job: [crash(), crash()] }, old);
  assert.deepEqual(turnReceipt(continued.root, { run: "run", step: "job" }), continued.result.receipt);
  // Recorded, but its thread does not exist yet.
  continued.db.exec("INSERT INTO workflow_steps VALUES ('run','new','agent','running',1,NULL,NULL,NULL)");
  assert.equal(turnReceipt(continued.root, { run: "run", step: "new" }).state, "unknown");
  // Another step whose name only begins the same is not this one.
  const w = await scene(t, {});
  assert.equal(turnReceipt(w.root, { run: "run", step: "jo" }).state, "unsent");
});

test("an attempt that a steering message replaced is over", async t => {
  const replaced = (w, thread) => w.db.prepare("INSERT INTO orchestration_v2_projection_run_attempts VALUES (?,'superseded')").run(thread);
  const w = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { before: (name, w) => { if (name === "limits/after/1/job") replaced(w, "t1"); } });
  assert.deepEqual([w.result.outcome, w.names.length, [...new Set(w.settled)].length], ["done", 2, 2]);
  assert.equal(turnReceipt(w.root, { run: "run", step: "job" }).state, "finished");
});

test("a reading from before the reset does not hold back the continuation", async t => {
  const file = (w, ...path) => join(w.db.location(), "..", ...path);
  const cached = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { before: (name, w) => {
    if (name.startsWith("limits/ready/") && w.sent.length) writeFileSync(file(w, "../caches/delegation-quota/windows-v2.json"), JSON.stringify({ data: { Codex: { weekly: [0, (T0 + HOUR) / 1000, T0 / 1000] } } }));
  } });
  assert.ok(cached.sent[1].at < T0 + 1.1 * HOUR);
  // One of another window that lasts longer still does.
  const week = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { quota: { codex: now => (now < T0 + 20 * HOUR ? 2 : 90) } });
  assert.ok(week.sent[1].at >= T0 + 20 * HOUR);
  const weekly = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { before: (name, w) => {
    if (name.startsWith("limits/ready/") && w.sent.length) writeFileSync(file(w, "../caches/delegation-quota/windows-v2.json"), JSON.stringify({ data: { Codex: { weekly: [2, (T0 + 90 * HOUR) / 1000, T0 / 1000] } } }));
  } });
  assert.ok(weekly.sent[1].at >= T0 + 90 * HOUR);
  const logged = await scene(t, { job: [limit(HOUR), limit(HOUR)] }, { before: (name, w) => {
    if (name !== "limits/after/1/job") return;
    mkdirSync(file(w, "logs/provider"), { recursive: true });
    writeFileSync(file(w, "logs/provider/events.x.log"), `[${new Date(w.now).toISOString()}] NTIVE: ` + JSON.stringify({ kind: "protocol", provider: "codex", protocol: "codex.app-server", event: { direction: "incoming", stage: "decoded", payload: { method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", rateLimitReachedType: "rate_limit_reached", primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: Math.floor((w.now + HOUR) / 1000) } } } } } }) + "\n");
  } });
  assert.ok(logged.sent[1].at < T0 + 1.1 * HOUR);
});

test("one thread that cannot be settled does not keep the other set to resume", async t => {
  const w = await scene(t, { job: [limit(3 * HOUR), limit(3 * HOUR)] }, { settleFails: (_, thread) => thread === "t1" });
  assert.deepEqual([w.names, w.settled.includes("t2"), w.result.receipt.state], [["job"], true, "unknown"]);
  const { thread, turn, end } = w.result.receipt;
  assert.deepEqual([thread, turn, end], ["t1", "t1:1", "limit"]);
  const done = await scene(t, { job: [limit(3 * HOUR), {}] }, { settleFails: () => true });
  assert.deepEqual([done.result.receipt.state, done.result.receipt.turn, done.result.receipt.endedAt !== ""], ["finished", "t2:1", true]);
});

test("a look that fails until the deadline still names the thread and its turn", async t => {
  const refuses = { settleFails: () => true };
  const limited = await scene(t, { job: [limit(3 * HOUR), limit(3 * HOUR)] }, { ...refuses, options: { notAfter: T0 + 2 * MIN } });
  const { state, thread, turn } = limited.result.receipt;
  assert.deepEqual([state, thread, turn, limited.names], ["unknown", "t1", "t1:1", ["job"]]);
  // The deadline is for starts, so a result can come after it.
  const result = await scene(t, { job: [limit(HOUR, 5 * MIN), {}] }, { ...refuses, options: { notAfter: T0 + MIN } });
  assert.deepEqual([result.result.outcome, result.result.receipt.turn, result.result.receipt.startedAt !== ""], ["done", "t2:1", true]);
  // A continued thread names its newest turn.
  const next = await scene(t, { job: [limit(HOUR), limit(HOUR)], "job/continue-1": [limit(3 * HOUR)] }, { settleFails: w => w.sent.length > 1, options: { notAfter: T0 + 2 * HOUR } });
  assert.equal(next.result.receipt.turn, "t1:2");
});

test("a step that may be started once more is not finished", async t => {
  let seen;
  await scene(t, { job: [crash(), {}] }, { before: (name, w) => { if (name !== "limits/after/1/job") return;
    w.db.prepare("UPDATE workflow_steps SET status='running' WHERE name='job'").run(); seen = turnReceipt(join(w.db.location(), "../.."), { run: "run", step: "job" }); } });
  assert.deepEqual([seen.state, seen.end], ["unknown", ""]);
});

test("the status goes back to normal and a continued thread keeps the caller's limits", async t => {
  let first = false; const log = [];
  const status = () => ({ hold: x => lazy(async () => { log.push(x); }), restore: () => lazy(async () => { log.push("restore"); }) });
  const w = await scene(t, { job: [limit(HOUR), {}] }, { settleFails: () => first, before: name => { if (name.startsWith("limits/after/")) first = name === "limits/after/1/job"; }, status });
  assert.deepEqual([w.result.outcome, log.at(-1), log.length > 1], ["done", "restore", true]);
  // Also after a hold that ends in another model or at the deadline.
  for (const more of [{ options: { fallback: claude }, quota: { codex: now => (now < T0 + MIN / 2 ? 80 : 3) } }, { options: { notAfter: T0 + MIN / 2 } }]) {
    log.length = 0;
    let k = 0;
    const x = await scene(t, {}, { status, on: { network: () => ++k > 1 }, ...more });
    assert.deepEqual([log.length, log.at(-1), x.names], [2, "restore", more.quota ? ["job/fallback"] : []]);
  }
  const old = await scene(t, {}, { options: { thread: { threadId: "old" }, timeout: "20 minutes", quiet: "10 minutes" }, before: earlier });
  assert.deepEqual([old.sent[0].timeout, old.sent[0].quiet, old.sent[0].model], ["20 minutes", "10 minutes", undefined]);
});

test("with T3's indexes, only the threads of the step are read", async t => {
  const expr = field => `CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.${field}') END`, table = "orchestration_v2_projection_threads";
  const asked = [{ run: "run", step: "job" }, { run: "run", step: "job", thread: "own", after: 0 }], plans = [];
  let found;
  await scene(t, { job: [{}] }, { before: (name, w) => { if (name !== "limits/after/1/job") return;
    w.db.exec(`CREATE UNIQUE INDEX by_id ON ${table}(thread_id); CREATE INDEX by_root ON ${table}(${expr("rootThreadId")}); CREATE INDEX by_kind ON ${table}(thread_id, ${expr("relationshipToParent")}, ${expr("rootThreadId")});`);
    w.thread("own", "job"); w.thread("part", "job", "", "own"); w.thread("deeper", "job", "", "part", "subagent", "own");
    w.thread("other", "next"); w.thread("other-part", "next", "", "other"); w.thread("nobody", ""); w.thread("nobody-part", "", "", "nobody");
    for (const id of ["own", "part", "deeper", "other-part", "nobody-part"]) w.turn(id, { status: "running" });
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      if (sql.includes(table)) plans.push(...prepare.call(this, "EXPLAIN QUERY PLAN " + sql).all(...Array((sql.match(/\?/g) ?? []).length).fill("x")).map(x => x.detail));
      return prepare.call(this, sql);
    };
    try { found = asked.map(x => threadsOf(w.root, x).map(y => y.id).filter(id => id !== "t1").sort()); } finally { DatabaseSync.prototype.prepare = prepare; }
  } });
  assert.deepEqual(found, [["deeper", "own", "part"], ["deeper", "own", "part"]]);
  const reads = plans.filter(x => x.includes(table));
  assert.ok(reads.length > 3);
  assert.deepEqual(reads.filter(x => !/^SEARCH/.test(x) && !/COVERING INDEX/.test(x)), []);
});
