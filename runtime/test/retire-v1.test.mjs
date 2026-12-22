import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { install, routeExec, Stop } from "./support/mock.mjs";

import { ids as legacyRunIds, setRegistry } from "./support/registry.mjs";
import { writeFileSync, readFileSync, chmodSync } from "node:fs";
const {file, accepted, release} = setRegistry();
install({liveRegistry:true});
globalThis.__SC = { now: 0 };
const { wrapWorkflow } = await import("../lib/retire-v1.ts");
const workflow = wrapWorkflow(T3.workflow);

test("the complete read-only snapshot stops before calling the original body", async () => {
  for (const id of legacyRunIds) {
    for (let replay = 0; replay < 2; replay++) {
      const entry = workflow("sample", { version: 1 }, () => assert.fail("original body called"));
      await assert.rejects(entry.body({}, { id }).run(), (e) => e instanceof Stop && e.kind === "stop");
    }
  }
});

test("while the old runs are being retired even a fresh scheduled tick cannot reach its body", async () => {
  const entry = workflow("sample", { version: 1 }, () => assert.fail("original body called"));
  for (const receipt of [null, '{}', '{"environment":"fixture","digest":"stale"}']) {
    if (receipt) writeFileSync(accepted, receipt, {mode:0o600});
    await assert.rejects(entry.body({}, {id:"new"}).run(), e => e instanceof Stop && e.kind === "skip");
  }
  release();
  await assert.rejects(entry.body({}, {id:legacyRunIds[0]}).run(), e => e instanceof Stop && e.kind === "stop");
});

test("registration, payload, context and cleanup pass through for fresh runs", async () => {
  release();
  const calls = [];
  const handle = {};
  const receiver = { register(name, options, body) {
    calls.push({ name, options, body, receiver: this });
    return handle;
  } };
  receiver.register = wrapWorkflow(receiver.register);
  const payload = { value: "kept" };
  const id = randomBytes(16).toString("hex");
  const run = { id, extra: true };
  const result = {};
  const opts = Object.freeze({ version: 2, payload: {}, triggers: [{}], onEnd() {} });
  assert.equal(receiver.register("test", opts, function (p, r) {
    assert.equal(this, receiver);
    assert.equal(p, payload);
    assert.equal(r, run);
    return Effect.succeed(result);
  }), handle);
  assert.equal(calls[0].name, "test");
  assert.equal(calls[0].options, opts);
  assert.equal(calls[0].receiver, receiver);
  assert.equal(await calls[0].body.call(receiver, payload, run).run(), result);
});

const id = legacyRunIds[0];

async function endOf(entry, payload) {
  try {
    await entry.body(payload, { id }).run();
  } catch (e) {
    assert.ok(e instanceof Stop && e.kind === "stop");
    return { id, outcome: "stopped", reason: e.reason };
  }
  assert.fail("expected retirement stop");
}

test("PR review retirement uses cancellation cleanup only for the retirement stop", async () => {
  const payload = {};
  const actions = [];
  const entry = workflow("pr-review-rounds", { version: 1, onEnd(p, end) {
    assert.equal(p, payload);
    return Effect.sync(() => {
      actions.push("release");
      if (end.outcome !== "cancelled") actions.push("settle");
    });
  } }, () => assert.fail("original body called"));
  const retired = await endOf(entry, payload);
  await entry.opts.onEnd(payload, retired).run();
  assert.deepEqual(actions, ["release"]);
  await entry.opts.onEnd(payload, { ...retired, reason: "ordinary stop" }).run();
  await entry.opts.onEnd(payload, { ...retired, id: "fresh" }).run();
  assert.deepEqual(actions, ["release", "release", "settle", "release", "settle"]);
});

test("delivery cleanup detaches only the retiring run's claimed watch, then keeps original cleanup", async () => {
  const watch = "sub_1234";
  const key = "deliver-ticket/owner-watch/" + watch;
  const log = [];
  let wakeTarget = { harness: "t3", sessionId: "owner" };
  let failDetach = true;
  const sub = () => ({ id: watch, state: { _tag: "Active" }, wakeTarget });
  routeExec({ exec(cmd, args) {
    assert.equal(cmd, "exangelos");
    assert.equal(args[1], watch);
    log.push(args[0]);
    if (args[0] === "show") return JSON.stringify({ subscription: sub() });
    assert.deepEqual(args, ["retarget", watch, "--pull-only", "--json"]);
    if (!failDetach) wakeTarget = undefined;
    return JSON.stringify(sub());
  } });
  const payload = { ownerWatch: watch };
  const entry = workflow("deliver-ticket", { version: 3, onEnd(p, end) {
    assert.equal(p, payload);
    assert.ok(["stopped", "cancelled"].includes(end.outcome));
    return Effect.sync(() => log.push("cleanup"));
  } }, () => assert.fail("original body called"));
  const retired = await endOf(entry, payload);
  globalThis.__SC.store = new Map([[key, "someone-else"]]);
  await entry.opts.onEnd(payload, retired).run();
  assert.deepEqual(log.splice(0), ["cleanup"]);
  globalThis.__SC.store.set(key, id);
  await assert.rejects(entry.opts.onEnd(payload, retired).run(), /Could not detach/);
  assert.deepEqual(log.splice(0), ["show", "retarget"]);
  failDetach = false;
  await entry.opts.onEnd(payload, retired).run();
  assert.deepEqual(log.splice(0), ["show", "retarget", "cleanup"]);
  await entry.opts.onEnd(payload, retired).run();
  assert.deepEqual(log.splice(0), ["show", "cleanup"]);
  wakeTarget = {harness:"t3",sessionId:"owner"};
  await entry.opts.onEnd(payload, {...retired,outcome:"cancelled",reason:"manual retirement"}).run();
  assert.deepEqual(log, ["show", "retarget", "cleanup"]);
});

test("a missing, corrupt, public or foreign registry cannot admit a run", async () => {
  const source = readFileSync(file, "utf8");
  const entry = workflow("sample", {version:1}, () => Effect.succeed("unsafe"));
  try {
    for (const bad of ["", "{}", source.replace("fixture","another"), source.replace(legacyRunIds[0],legacyRunIds[1])]) {
      writeFileSync(file, bad);
      assert.throws(() => entry.body({}, {id:"fresh"}));
    }
    writeFileSync(file, source);
    chmodSync(file,0o644);
    assert.throws(() => entry.body({}, {id:"fresh"}));
  } finally { chmodSync(file,0o600); writeFileSync(file,source); }
});
