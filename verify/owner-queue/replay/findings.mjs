// The findings of the model, replayed on the real code: conversation-watch-v2.ts, delivery.ts and owner-queue.ts.
// The harness simulates T3 (its workflow runtime, database, login and socket), Exangelos and the classifier. The workflow
// runtime and Exangelos are in runtime/test/support/mock.mjs.
//   node --test verify/owner-queue/replay/findings.mjs
// Each test states what should hold. The findings are corrected, and each of their tests fails on the code before that. A test
// for a new finding that is still open gets `{ todo: "open" }`, so that it does not fail the suite, until the correction.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Effect, install, makeWorld, routeExec, runWorkflow, similarRefusal, Stop, wake } from "../../../runtime/test/support/mock.mjs";

install();
const { deliverMatch } = await import("../../../runtime/conversation-watch-support/delivery.ts");
globalThis.__deliverConversation = deliverMatch; // the mock of the scenario tests replaces it. Here the real one runs
const WATCH = new URL("../../../runtime/conversation-watch-v2.ts", import.meta.url).href;
const now = Date.parse("2026-12-10T10:00:00Z");
const RUN = "run-A", OWNER = "owner", SUBJECT = "slack:scope", TOPIC = `conversation-watch/topics/${RUN}/${OWNER}`;
const LINK = "https://example.slack.com/archives/D1/p1";
const plainStep = T3.step, plainTry = T3.step.try;

// T3's database, with what the code reads of it. `box` is what the owner's thread has received.
function server(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "owner-queue-replay-")));
  const stock = join(root, "workflow-safety", "stock-0.1.16");
  mkdirSync(join(root, "userdata"), { mode: 0o700 });
  mkdirSync(stock, { recursive: true, mode: 0o700 });
  const session = { token: "token", sessionId: "session", scopes: ["orchestration:operate"] };
  writeFileSync(join(stock, "t3"), `#!/bin/sh\n[ "$3" = issue ] && echo '${JSON.stringify(session)}'\nexit 0\n`, { mode: 0o700 });
  writeFileSync(join(root, "userdata", "server-runtime.json"),
    JSON.stringify({ host: "127.0.0.1", port: 41999, pid: process.pid, origin: "http://127.0.0.1:41999" }), { mode: 0o600 });
  const db = new DatabaseSync(join(root, "userdata", "statev2.sqlite"));
  db.exec(`
    CREATE TABLE workflow_runs (run_id TEXT, workflow TEXT, status TEXT, ended_at TEXT, tags_json TEXT, subject_url TEXT, subject_key TEXT);
    CREATE TABLE workflow_steps (run_id TEXT, name TEXT, status TEXT, result_json TEXT, started_at TEXT);
    CREATE TABLE workflow_store (key TEXT PRIMARY KEY, value_json TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    INSERT INTO orchestration_v2_projection_threads VALUES ('${OWNER}', NULL, NULL, '{"lineage":{"rootThreadId":"${OWNER}"}}');
    CREATE TABLE orchestration_command_receipts (command_id TEXT PRIMARY KEY, aggregate_kind TEXT, aggregate_id TEXT, command_type TEXT, status TEXT);`);
  const before = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = root;
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
    if (before === undefined) delete process.env.T3CODE_HOME; else process.env.T3CODE_HOME = before;
    globalThis.T3.step = Object.assign(plainStep, { try: plainTry });
  });
  const box = [];
  const s = {
    db, box,
    run: (id, status = "running") => db.prepare("INSERT INTO workflow_runs VALUES (?, 'conversation-watch', ?, ?, ?, ?, NULL)")
      .run(id, status, status === "running" ? null : "earlier", JSON.stringify([`conv:${SUBJECT}`]), LINK),
    // T3 carries a command out: receipt and message together. A known id changes nothing.
    apply(command) {
      const { changes } = db.prepare("INSERT OR IGNORE INTO orchestration_command_receipts VALUES (?, 'thread', ?, ?, 'accepted')")
        .run(command.commandId, command.threadId, command.type);
      if (changes) box.push(command.text);
    },
    archive: on => db.prepare("UPDATE orchestration_v2_projection_threads SET archived_at = ?").run(on ? "now" : null),
    // What the server does with a request. "ok" is its answer, "lost" a connection that closes without one.
    request: command => { s.apply(command); return "ok"; },
  };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ticket: "ticket" }) });
  globalThis.WebSocket = class extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    send(text) {
      const { id, payload } = JSON.parse(text);
      const answer = s.request(payload);
      queueMicrotask(() => this.dispatchEvent(answer === "lost" ? new Event("close") : Object.assign(new Event("message"),
        { data: JSON.stringify({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value: { sequence: 1 } } }) })));
    }
    close() {}
  };
  // The workflow store and T3's table are one thing.
  s.store = new (class extends Map {
    set(key, value) { db.prepare("INSERT OR REPLACE INTO workflow_store VALUES (?, ?)").run(key, JSON.stringify(value)); return super.set(key, value); }
    delete(key) { db.prepare("DELETE FROM workflow_store WHERE key = ?").run(key); return super.delete(key); }
  })();
  s.run(RUN);
  s.topic = change => s.store.set(TOPIC, { ...s.store.get(TOPIC), ...change });
  return s;
}

// The step `name` runs, the server stops before it has stored the result, and after `meanwhile` the whole step runs again.
const crashAfter = (name, meanwhile) => {
  let done = false;
  T3.step.try = (step, options, body) => {
    if (done || !step.startsWith(name)) return plainTry(step, options, body);
    done = true;
    return plainTry(step, options, Effect.gen(function* () {
      yield* body;
      meanwhile();
      return yield* body;
    }));
  };
};
// `work` happens right before the first step whose name starts with `name`.
const beforeStep = (name, work) => {
  const steps = T3.step, once = T3.step.try;
  let done = false;
  T3.step = Object.assign((step, options, body) => {
    if (!done && step.startsWith(name)) { done = true; work(); }
    return steps(step, options, body);
  }, { try: once });
};

const event = (n, message) => wake(n, "message.new", { summary: "The build is green", payload: { text: `Message ${message}`, messageTs: `170000000${message}.000100` } });
// The connector sends message 1 again, with message 2. Their delivery has another key than the one of message 1 alone.
const together = () => {
  const again = event(2, 1);
  again.events.push(...event(3, 2).events);
  again.through = 3;
  return again;
};
const PAYLOAD = { connector: "slack", selection: LINK, intent: "The state of the build", ownerThread: OWNER, until: new Date(now + 6 * 3600_000).toISOString() };
const start = (s, wakes, run = RUN) => runWorkflow(WATCH, "conversationWatchV44", PAYLOAD,
  { now, store: s.store, wakes: wakes.map(([minutes, wake]) => ({ at: now + minutes * 60_000, wake })) }, run);
function outside(options) {
  const world = makeWorld({ threads: { [OWNER]: [] }, subjectOf: () => SUBJECT, ...options });
  world.classify = brief => ({ matches: JSON.parse(/```json\n([\s\S]*?)\n```/.exec(brief)[1])
    .map(e => ({ topic: "T1", event: e.event, summary: e.summary.replace(/\s+/g, " "), uncertain: false })) });
  routeExec(world);
  return world;
}
async function watch(s, wakes) {
  outside();
  const result = await start(s, wakes);
  assert.equal(result.error, null, String(result.error));
  const reports = result.log.filter(l => l.name.startsWith("note/topic-deliver")).map(l => l.value.text);
  return Object.assign(reports, { closed: result.log.filter(l => l.name.startsWith("note-closed/")).flatMap(l => l.value.closes) });
}
const times = (s, message) => s.box.filter(text => text.includes(`Message ${message}`)).length;
const NOT_RECEIVED = /no thread received it/;

test("without a disturbance both messages arrive once and are reported as sent", async t => {
  const s = server(t);
  const reports = await watch(s, [[1, event(1, 1)], [90, event(2, 2)]]);
  assert.deepEqual([times(s, 1), times(s, 2)], [1, 1]);
  assert.equal(reports.length, 2);
  for (const report of reports) assert.match(report, /message sent to the subscribed thread/);
});

test("finding 1: a message that the thread has is not reported as received by nobody", async t => {
  const s = server(t);
  crashAfter("topic-deliver-", () => s.topic({ intent: "The state of the release" }));
  const reports = await watch(s, [[1, event(1, 1)]]);
  assert.equal(times(s, 1), 1);
  assert.doesNotMatch(reports.join("\n"), NOT_RECEIVED);
});

test("finding 1: a message does not arrive twice when its owner left and came back", async t => {
  const s = server(t);
  crashAfter("topic-deliver-", () => s.topic({ enabled: false }));
  // The owner is back before the next batch, which brings the first message again, with another one.
  beforeStep("clock-3", () => s.topic({ enabled: true }));
  await watch(s, [[1, event(1, 1)], [90, together()]]);
  assert.equal(times(s, 2), 1, "the second message arrives");
  assert.equal(times(s, 1), 1, "the first message arrives once");
});

test("finding 2: a message that is on its way is not reported as received by nobody", async t => {
  const s = server(t);
  s.request = command => {
    // T3 is slow. It has archived the thread, and will bring it back and take the message after the time limit.
    s.archive(true);
    beforeStep("note/topic-deliver", () => { s.archive(false); s.apply(command); });
    return "lost";
  };
  const reports = await watch(s, [[1, event(1, 1)]]);
  assert.equal(times(s, 1), 1);
  assert.doesNotMatch(reports.join("\n"), NOT_RECEIVED);
});

test("finding 2: a message that was on its way when its owner left does not arrive twice", async t => {
  const s = server(t);
  s.request = command => {
    s.request = next => { s.apply(next); return "ok"; };
    s.topic({ enabled: false });
    beforeStep("clock-3", () => { s.apply(command); s.topic({ enabled: true }); });
    return "lost";
  };
  await watch(s, [[1, event(1, 1)], [90, together()]]);
  assert.equal(times(s, 2), 1, "the second message arrives");
  assert.equal(times(s, 1), 1, "the first message arrives once");
});

const denies = (reports, message) => reports.some(text => NOT_RECEIVED.test(text) && text.includes(`Message ${message}`));

test("finding 4: after a lost answer, no report denies a message that the thread got in an earlier delivery", async t => {
  const s = server(t);
  s.request = command => {
    s.topic({ enabled: false });
    beforeStep("clock-3", () => { s.apply(command); s.topic({ enabled: true }); s.archive(true); });
    return "lost";
  };
  const reports = await watch(s, [[1, event(1, 1)], [90, together()]]);
  assert.equal(times(s, 1), 1, "the thread has the first message");
  assert.equal(denies(reports, 1), false, "no report denies it");
});

test("finding 4: after a crash, no report denies a message that the thread got in an earlier delivery", async t => {
  const s = server(t);
  crashAfter("topic-deliver-", () => s.topic({ enabled: false }));
  beforeStep("clock-3", () => { s.topic({ enabled: true }); s.archive(true); });
  const reports = await watch(s, [[1, event(1, 1)], [90, together()]]);
  assert.equal(times(s, 1), 1, "the thread has the first message");
  assert.equal(denies(reports, 1), false, "no report denies it");
});

test("T3 does not resume a paused run of the watch by itself", async t => {
  const s = server(t);
  outside();
  assert.deepEqual((await start(s, [])).opts.resumeAfter, []);
});

test("the next run closes the request to restart the watch, and no report about a message", async t => {
  const s = server(t);
  s.run("run-0", "stopped");
  for (const slug of ["failure-3-0", "topic-deliver-2-0"]) {
    s.db.prepare("INSERT INTO workflow_steps VALUES ('run-0', ?, 'completed', '{\"inbox\":true}', 'earlier')").run(`note/${slug}`);
  }
  assert.deepEqual((await watch(s, [[1, event(1, 1)]])).closed, [{ run: "run-0", step: "note/failure-3-0" }]);
});

// A restart is outside the model. Exangelos refuses a second live subscription for a conversation only when it wakes the same target.
// The watch subscribes without one, so only another subscription without one is in its way.
const exangelos = () => {
  const world = outside({ refuseSubscribe: (connector, args) => {
    const allowed = args.includes("--similar-ok") ? args[args.indexOf("--similar-ok") + 1].split(",") : [];
    const others = world.subs.filter(x => x.state._tag === "Active" && !x.wakeTarget && !allowed.includes(x.id)).map(x => x.id);
    return others.length ? similarRefusal(...others) : null;
  } });
  return world;
};
const cancel = (s, world) => {
  world.runStatus[RUN] = "cancelled";
  s.db.prepare("UPDATE workflow_runs SET status = 'cancelled', ended_at = 'now' WHERE run_id = ?").run(RUN);
};
// The run is cancelled while its delivery step runs. `during` happens in that step, and the run's cleanup comes only after it.
async function cancelled(s, world, during) {
  T3.step.try = (step, options, body) => Effect.gen(function* () {
    if (!step.startsWith("topic-deliver-")) return yield* plainTry(step, options, body);
    cancel(s, world);
    const kept = [globalThis.__SC, globalThis.__LOG];
    yield* Effect.promise(during);
    [globalThis.__SC, globalThis.__LOG] = kept;
    yield* plainTry(step, options, body);
    throw new Stop("stop", "cancelled");
  });
  const { stopped } = await start(s, [[1, event(1, 1)]]);
  assert.equal(stopped.reason, "cancelled");
  assert.equal(world.subs.find(x => x.id === "sub_1").state._tag, "Cancelled", "the cleanup ends the run's subscription");
}

test("a watch that starts again after the cancelled run is over watches the conversation", async t => {
  const s = server(t), world = exangelos();
  await cancelled(s, world, async () => {});
  s.run("run-B");
  assert.equal((await start(s, [], "run-B")).stopped.reason, "until passed");
});

test("a watch that starts again while the cancelled run still ends watches the conversation", async t => {
  const s = server(t), world = exangelos();
  let second;
  await cancelled(s, world, async () => {
    s.run("run-B");
    second = await start(s, [], "run-B");
  });
  assert.equal(second.error, null);
  assert.deepEqual(second.stopped, { kind: "stop", reason: "until passed" });
});

// Right after the refusal the ended run's last step gives its subscription a target.
test("a watch that starts again while the cancelled run still sets its wake target watches the conversation", async t => {
  const s = server(t), world = exangelos(), refuse = world.refuseSubscribe;
  world.subs.push({ id: "sub_0", connector: "slack", subject: SUBJECT, intent: `watch [conversation-watch ${RUN}]`, state: { _tag: "Active" } });
  s.store.set(`conversation-watch/lease/${SUBJECT}`, { runId: RUN });
  cancel(s, world);
  s.run("run-B");
  world.refuseSubscribe = (connector, args) => {
    const refusal = refuse(connector, args);
    if (refusal) world.exec("exangelos", ["retarget", "sub_0", "--target", `t3-workflow:${RUN}/conversation-watch/wake-${RUN}`]);
    return refusal;
  };
  // T3 tries a failed step again. The stand-in for its runtime does not.
  const failed = [];
  T3.step = Object.assign((step, options, body) => step !== "subscribe" ? plainStep(step, options, body) : Effect.gen(function* () {
    assert.ok(options.retry.times > 0);
    try { return yield* plainStep(step, options, body); } catch (error) { failed.push(error.message); }
    return yield* plainStep(step, options, body);
  }), { try: plainTry });
  const { stopped, error } = await start(s, [], "run-B");
  assert.equal(error, null);
  assert.equal(stopped.reason, "until passed");
  assert.equal(failed.length, 1);
  assert.match(failed[0], /exangelos subscribe .* failed: .*SimilarSubscriptions.*sub_0/);
});
