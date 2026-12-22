import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("each workflow has one version, disables pause retries and blocks retired runs", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const stub = new Proxy(function () { return stub }, {get: (_, k) => k === "then" ? undefined : stub});
  for (const key of ["Effect","Schema","Option","Schedule","Duration"]) globalThis[key] = stub;
  const { ids: legacyRunIds, setRegistry } = await import("./support/registry.mjs");
  setRegistry();
  const seen = new Set();
  const held = Symbol("retirement only");
  const stopped = Symbol("retired");
  function workflow(name, opts, body) {
    const key = name + "@" + opts.version;
    assert.deepEqual(opts.resumeAfter, [], key);
    assert.ok(!seen.has(key), key);
    seen.add(key);
    assert.equal(body({}, {id:"fresh"}), held, key);
    for (const id of legacyRunIds) assert.equal(body({}, {id}), stopped, key);
    return {name,version:opts.version};
  }
  globalThis.T3 = new Proxy({workflow, stop: () => stopped, skip: () => held, every:stub}, {get:(o,k)=>o[k] ?? stub});
  for (const f of readdirSync(root).filter(f => f.endsWith(".ts"))) await import("../" + f);
  const entries = JSON.parse(execFileSync(process.execPath, ["audit/inventory.mjs","--json"], {cwd:root}));
  const names = Object.values(entries).flatMap(e => Object.keys(e.definitions));
  assert.equal(new Set(names).size, names.length);
  const keys = Object.values(entries).flatMap(e => Object.entries(e.definitions).flatMap(([name,vs]) => vs.map(v => name+"@"+v)));
  assert.ok(keys.length > 0);
  assert.equal(names.length, keys.length);
  assert.deepEqual(seen, new Set(keys));
});
