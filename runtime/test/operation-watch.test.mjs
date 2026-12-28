import { statusTrail } from "./support/status.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, routeExec, Effect } from "./support/mock.mjs";
import { identity, minute, interval, due } from "../lib/operation-watch-v1.ts";

const now = Date.parse("2026-12-15T16:00:00Z");
const ago = mins => new Date(now - mins * minute).toISOString();
const op = { workflow: "example-drive", step: "fix-1", run: "secret-run", attempt: 1, startedAt: ago(60),
  kind: "agent", thread: "secret-thread", turn: "secret-turn", lastActivityAt: ago(65),
  items: 15, failed: 1, running: 0, quietMinutes: null };
let active = [];
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith("/operation-progress-v2.ts")) return { url: "data:text/javascript,export const activeOperations=async()=>globalThis.readProgress()", shortCircuit: true };
    return next(specifier, context);
  },
});
let observations = [];
globalThis.readProgress = () => observations.length ? observations.shift() : active;
install();
T3.every = v => v;
const started = [];
T3.start = (wf, payload, options) => Effect.sync(() => started.push({ wf, payload, options }));
const { clock, check } = await import("../operation-watch.ts");
hooks.deregister();
const target = { id: identity(op) };
const reset = () => {
  active = [op];
  observations = [];
  started.length = 0;
  globalThis.__SC = { now, store: new Map([["operation-watch/enabled", true]]), agentValue: () => ({ verdict: "possible_stall" }) };
  globalThis.__LOG = [];
};
const end = (wf, kind) => assert.rejects(wf.body(target).run(), e => e.kind === kind);

test("per-attempt thresholds and repeat checks never race an active checker", () => {
  for (const field of ["thread","turn","run","step","attempt","startedAt"]) assert.notEqual(identity(op), identity({ ...op, [field]: "changed" }));
  assert.equal(due(op, now - 31 * minute, []), false);
  assert.equal(due(op, now - 30 * minute, []), true);
  assert.equal(due(op, now, [{ status: "skipped", startedAt: ago(29) }]), false);
  assert.equal(due(op, now, [{ status: "skipped", startedAt: ago(30) }]), true);
  for (const status of ["running","waiting","paused"]) assert.equal(due(op, now, [{ status, startedAt: ago(50) }]), false);
  const special = [{ workflow: "example-report", step: "report-", minutes: 5 }];
  assert.equal(interval({workflow:"example-report",step:"report-1"}, special), 5 * minute);
  assert.equal(interval({workflow:"example-report",step:"other"}, special), 30 * minute);
  assert.equal(interval({workflow:"example-report-2",step:"report-1"}, special), 30 * minute);
  assert.equal(interval({workflow:"example-report",step:"report-1"}), 30 * minute);
});

test("clock schedules checks only for eligible workers, using stable keys and excluding itself", async () => {
  reset();
  active.push({...op, workflow:"operation-watch"}, {...op,workflow:"operation-check"}, {...op,startedAt:ago(2)});
  assert.equal(await clock.body().run(), 1);
  assert.deepEqual(statusTrail(__LOG).map(s=>s.value.now),["Progress check scheduled"]);
  assert.equal(started.length, 1);
  assert.equal(started[0].wf, check);
  assert.deepEqual(started[0].payload, target);
  assert.equal(started[0].options.key, "operation-check/" + target.id + "/" + Math.floor(now / interval(op)));
  __SC.runs = () => [{ status:"waiting", startedAt:ago(45) }];
  await end(clock, "skip");
  assert.equal(started.length, 1);
  active = [];
  __SC.store.set("operation-watch/sample/old", {});
  await end(clock, "skip");
  assert.equal(__SC.store.has("operation-watch/sample/old"), false);
  assert.equal(statusTrail(__LOG).length,1);
});

test("repeated quiet observations alert once per episode without agents", async () => {
  reset();
  await end(check, "skip");
  await end(check, "stop");
  await end(check, "skip");
  active = [{...op, lastActivityAt: ago(1)}];
  await end(check, "skip");
  active = [op];
  await end(check, "stop");
  assert.equal(__LOG.some(e => e.kind === "agent"), false);
});

test("completion, a new attempt, or changing telemetry suppresses the warning", async () => {
  for (const next of [[],[{...op, attempt:2}],[{...op, items:21}],[{...op, failed:2}],[{...op, lastActivityAt:ago(0)}]]) {
    reset();
    await end(check, "skip");
    observations = [[op], next];
    await end(check, "skip");
  }
});

test("no alert without telemetry and no work when disabled", async () => {
  reset();
  active = [{...op, kind:"command", lastActivityAt:null}];
  await end(check, "skip");
  await end(check, "skip");
  __SC.store.clear();
  await end(clock, "skip");
  await end(check, "skip");
  assert.equal(__LOG.some(e => e.kind === "agent"), false);
});

test("validation heartbeat counts do not substitute for CPU and output telemetry", async () => {
  for (const quietMinutes of [0,45]) {
    reset();
    const validation = {...op, kind:"validation", quietMinutes:40};
    observations = [[validation], [{...validation, items:16, quietMinutes}]];
    await end(check, quietMinutes ? "stop" : "skip");
  }
});

test("unchanged observations are silent and a possible stall reveals no identifiers",async()=>{
  reset();
  await end(check,"skip");
  assert.equal(statusTrail(__LOG).length,0);
  await end(check,"stop");
  const [stamp] = statusTrail(__LOG);
  assert.equal(stamp.value.state,"blocked");
  assert.equal(stamp.value.now,"No recent activity detected");
  assert.doesNotMatch(JSON.stringify(stamp), /secret|fix-1|example-drive/);
  await end(check,"skip");
  assert.deepEqual(statusTrail(__LOG),[stamp]);
});

const THREAD = "thread-releases";
const LIST = "workflow-safety/accepted-hosts.json", SERVER = "userdata/server-runtime.json";
// A home with its two files, and a tick of the clock with nothing else to do. `answers` are T3's, one per message.
function home(t, answers = []) {
  reset();
  active = [];
  const root = mkdtempSync(join(tmpdir(), "host-notice-"));
  const before = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = root;
  t.after(() => {
    if (before === undefined) delete process.env.T3CODE_HOME; else process.env.T3CODE_HOME = before;
    rmSync(root, { recursive: true });
  });
  for (const dir of ["workflow-safety", "userdata"]) mkdirSync(join(root, dir));
  const world = { wakes: [], ownerWake: () => {
    const answer = answers.shift() ?? "queued";
    if (answer instanceof Error) throw answer;
    return answer;
  } };
  routeExec(world);
  const put = (file, value) => writeFileSync(join(root, file), typeof value === "string" ? value : JSON.stringify(value));
  put(LIST, [{ version: "0.1.17", commit: null }, { version: "0.1.18", commit: null }]);
  put(SERVER, { serverVersion: "0.1.19" });
  __SC.store.set("operation-watch/release-thread", THREAD);
  return { put, wakes: world.wakes, remove: file => rmSync(join(root, file)), tick: () => end(clock, "skip") };
}

test("an unknown T3 version is told once to the thread that manages releases", async t => {
  const { put, wakes, tick } = home(t);
  await tick();
  await tick();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].owner, THREAD);
  for (const part of [/T3 Code 0\.1\.19 runs/, /blocked until it is checked/, /already installed go on running/, /prepare_host\.py 0\.1\.19/])
    assert.match(wakes[0].text, part);
  put(SERVER, { serverVersion: "0.1.20" });
  await tick();
  put(SERVER, { serverVersion: "0.1.19" });
  await tick();
  assert.deepEqual(wakes.map(w => w.event), ["0.1.19", "0.1.20"]);
  // Nothing for a person: no question, note, status or stopped run.
  assert.equal(__LOG.some(e => e.kind === "ask" || /^(?:note|status)/.test(e.name)), false);
});

test("the notice also works while progress checks are off, and is off without a thread", async t => {
  const { wakes, tick } = home(t);
  __SC.store.delete("operation-watch/enabled");
  __SC.store.delete("operation-watch/release-thread");
  await tick();
  assert.equal(wakes.length, 0);
  __SC.store.set("operation-watch/release-thread", THREAD);
  await tick();
  assert.equal(wakes.length, 1);
});

test("an accepted version is silent, also one accepted later", async t => {
  const { put, wakes, tick } = home(t);
  put(SERVER, { serverVersion: "0.1.18" });
  await tick();
  put(SERVER, { serverVersion: "0.1.19" });
  put(LIST, [{ version: "0.1.18", commit: null }, { version: "0.1.19", commit: null }]);
  await tick();
  assert.equal(wakes.length, 0);
});

test("a check that cannot be read is quiet, does not stop the scan and is tried at the next tick", async t => {
  const { put, wakes, tick, remove } = home(t);
  for (const [file, values] of [[LIST, [null, "{", "[]", "{}", '["0.1.19"]', "null"]], [SERVER, [null, "{", "{}", "null", '{"serverVersion":["0.1.19"]}', '{"serverVersion":"/x"}']]]) {
    for (const value of values) {
      if (value === null) remove(file); else put(file, value);
      active = [op];
      started.length = 0;
      assert.equal(await clock.body().run(), 1, file + " " + value);
    }
    active = [];
    assert.equal(wakes.length, 0);
    put(file, file === LIST ? [{ version: "0.1.18", commit: null }] : { serverVersion: "0.1.19" });
  }
  await tick();
  assert.equal(wakes.length, 1);
});

test("a message that was not confirmed is repeated as the same message until it is", async t => {
  const { wakes, tick } = home(t, ["unconfirmed", "unavailable", Error("lost"), "queued"]);
  for (let n = 0; n < 6; n++) await tick();
  assert.equal(wakes.length, 4);
  // T3 knows a repeat by workflow, run, event and owner, which make the delivery ID.
  for (const wake of wakes) assert.deepEqual(wake, wakes[0]);
});
