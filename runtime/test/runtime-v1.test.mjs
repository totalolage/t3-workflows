import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install } from "./support/mock.mjs";

install();
globalThis.__SC = { now: 0 };
const { safeRuntime } = await import("../lib/runtime-v1.ts");

test("a registration reaches the host as it is, without pause retries and with a cleanup that waits for the network", async t => {
  // A home without any file of an earlier release.
  const before = process.env.T3CODE_HOME, home = mkdtempSync(join(tmpdir(), "runtime-"));
  process.env.T3CODE_HOME = home;
  t.after(() => { rmSync(home, { recursive: true }); if (before === undefined) delete process.env.T3CODE_HOME; else process.env.T3CODE_HOME = before; });
  const calls = [], handle = {}, payload = { value: "kept" }, run = { id: "fresh", extra: true }, result = {};
  const runtime = safeRuntime({ ...T3, workflow(...args) { calls.push(args); return handle; } });
  const cleaned = [];
  const options = Object.freeze({ version: 2, payload: {}, triggers: [{}], resumeAfter: ["1 minute"], onEnd(...args) {
    cleaned.push([this, ...args]);
    return cleaned.length === 1 ? Effect.fail(new Error("fetch failed")) : Effect.succeed(undefined);
  } });
  assert.equal(runtime.workflow("test", options, (...args) => { assert.deepEqual(args, [payload, run]); return Effect.succeed(result); }), handle);
  const [[name, given, body]] = calls;
  assert.equal(name, "test");
  assert.deepEqual({ ...given, onEnd: 0 }, { ...options, onEnd: 0, resumeAfter: [] });
  assert.equal(await body(payload, run).run(), result);
  const receiver = {}, end = { id: "fresh", outcome: "cancelled" };
  await given.onEnd.call(receiver, payload, end).run();
  assert.deepEqual(cleaned, [[receiver, payload, end], [receiver, payload, end]], "once more after the network was away");
  const { onEnd, ...plain } = options;
  runtime.workflow("test", plain, () => {});
  assert.equal("onEnd" in calls[1][1], false, "a workflow without a cleanup gets none");
});

test("the shared runtime hands out no agent, whatever host it wraps", () => {
  assert.equal(typeof T3.agent.try, "function", "the host has one");
  for (const host of [T3, { ...T3, __proto__: T3 }, Object.create(T3)]) {
    const runtime = safeRuntime(host);
    assert.deepEqual([runtime.agent, { ...runtime }.agent, Object.keys(runtime.tracking({}))], [undefined, undefined, ["step"]]);
    assert.equal(runtime.stop, T3.stop, "the rest of the host passes through");
  }
});
