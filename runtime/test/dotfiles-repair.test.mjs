import { statusTrail } from "./support/status.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { install } from "./support/mock.mjs";

test("only meaningful changes and repairs surface", async () => {
  install();
  const store = new Map();
  globalThis.__SC = { now: 0, store };
  T3.every = (duration) => duration;
  T3.store.transaction = (effect) => effect;
  Option.getOrElse = (o, fallback) => Option.isSome(o) ? o.value : fallback();
  const versions = new Map();
  T3.workflow = (_, opts, fn) => {
    assert.equal(opts.triggers, undefined);
    versions.set(opts.version, fn);
  };
  // Replace only the external reconcile step, never execute a live repair.
  const step = T3.step;
  let result;
  T3.step = (name, opts, effect) => step(name, opts,
    name === "reconcile" ? Effect.succeed(result) : effect);
  await import("../dotfiles-repair.ts");
  assert.deepEqual([...versions.keys()], [11]);
  const body = versions.get(11);
  async function check(value, kind) {
    globalThis.__LOG = [];
    result = value;
    if (kind) await assert.rejects(body().run(), e => e.kind === kind);
    else assert.equal(await body().run(), value);
    const trail = statusTrail(__LOG);
    assert.equal(trail[0].value.now, "Checking the local installation");
    const final = trail.at(-1).value;
    assert.equal(final.state, value.startsWith("blocked:") ? "blocked" : "done");
    assert.doesNotMatch(JSON.stringify(trail), /abc|usage unavailable|quota snapshot/);
    if (value.startsWith("repaired")) assert.equal(final.now, "Installation repaired");
    if (value.startsWith("deferred:")) assert.equal(final.now, "Repair deferred");
  }
  await check("disabled", "skip");
  await check("healthy abc");
  await check("deferred: sync in progress", "skip");
  await check("healthy abc (Claude usage unavailable)", "skip");
  await check("healthy abc (all usage unavailable)", "skip");
  await check("blocked: quota snapshot failed", "stop");
  await check("blocked: quota snapshot failed", "skip");
  await check("repaired abc");
  await check("repaired abc");
});
