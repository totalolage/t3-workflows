import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { install, Stop } from "./support/mock.mjs";

import { ids as legacyRunIds, setRegistry } from "./support/registry.mjs";
import { writeFileSync, readFileSync, chmodSync } from "node:fs";
const {file, accepted, release} = setRegistry();
install({liveRegistry:true});
globalThis.__SC = { now: 0 };
const { wrapWorkflow } = await import("../lib/retire-v1.ts");
const { safeRuntime } = await import("../lib/runtime-v1.ts");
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
  assert.equal(calls[0].options.version, opts.version);
  assert.equal(calls[0].options.payload, opts.payload);
  assert.equal(calls[0].options.triggers, opts.triggers);
  assert.equal(calls[0].receiver, receiver);
  assert.equal(await calls[0].body.call(receiver, payload, run).run(), result);
});

test("retired IDs cannot repeat cleanup, current cancellations still clean up once", async () => {
  release();
  const cleaned = [];
  const entry = workflow("sample", {
    version: 3,
    onEnd(p, end) { return Effect.sync(() => cleaned.push([p, end.id, end.outcome])); },
  }, () => assert.fail("unexpected launch"));
  for (const id of [legacyRunIds[0], "fresh"]) {
    await entry.opts.onEnd("input", { id, outcome: "cancelled" }).run();
  }
  assert.deepEqual(cleaned, [["input", "fresh", "cancelled"]]);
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

test("the shared runtime hands out no agent, whatever host it wraps", () => {
  assert.equal(typeof T3.agent.try, "function", "the host has one");
  for (const host of [T3, { ...T3, __proto__: T3 }, Object.create(T3)]) {
    const runtime = safeRuntime(host);
    assert.deepEqual([runtime.agent, { ...runtime }.agent, Object.keys(runtime.tracking({}))], [undefined, undefined, ["step"]]);
    assert.equal(runtime.stop, T3.stop, "the rest of the host passes through");
  }
});
