// Linux host support: the optional quota policy, a primary bound to
// every interface with a loopback origin, runtime-only source checks and the
// stock executable.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { drift, inventory } from "../audit/check.mjs";
import { allowsGemini, loopbackPrimary, send } from "../support/worker/control.mjs";

function home(t) {
  const root = mkdtempSync(join(tmpdir(), "workflow-linux-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "workflow-safety"), { mode: 0o700 });
  const policyFile = join(root, "workflow-safety/quota-policy.json");
  return {
    root, policyFile,
    policy: (value, mode = 0o600) => {
      rmSync(policyFile, { force: true });
      writeFileSync(policyFile, typeof value === "string" ? value : JSON.stringify(value), { mode });
      chmodSync(policyFile, mode);
    },
  };
}

test("the quota policy must be a private, owned regular file with a strict schema", t => {
  const h = home(t);
  assert.equal(allowsGemini(h.root), false);
  for (const [value, expected] of [[{}, false], [{ allowGemini: false }, false], [{ allowGemini: true }, true]]) {
    h.policy(value);
    assert.equal(allowsGemini(h.root), expected);
    // Files of earlier releases stay valid.
    h.policy({ maxAgeSeconds: 21600, requireClaude5h: false, staleAction: "ask", ...value });
    assert.equal(allowsGemini(h.root), expected);
  }
  for (const mode of [0o640, 0o604, 0o660]) {
    h.policy({ allowGemini: true }, mode);
    assert.throws(() => allowsGemini(h.root), /private file/);
  }
  const target = join(h.root, "elsewhere.json");
  writeFileSync(target, "{}", { mode: 0o600 });
  rmSync(h.policyFile);
  symlinkSync(target, h.policyFile);
  assert.throws(() => allowsGemini(h.root), /private file/);
  rmSync(target);
  assert.throws(() => allowsGemini(h.root), /private file/, "a link to nothing is not a missing file");
  rmSync(h.policyFile);
  mkdirSync(h.policyFile, { mode: 0o700 });
  assert.throws(() => allowsGemini(h.root), /private file/);
  rmSync(h.policyFile, { recursive: true });
  execFileSync("mkfifo", ["-m", "600", h.policyFile]);
  const pipe = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e",
    `const { allowsGemini } = await import(${JSON.stringify(new URL("../support/worker/control.mjs", import.meta.url).href)}); allowsGemini(${JSON.stringify(h.root)});`],
    { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
  assert.equal(pipe.status, 1, "a pipe without a writer must not hold up the tool");
  assert.match(pipe.stderr, /private file/);
  rmSync(h.policyFile);
  for (const bad of ["", "[]", "null", "not json", "1", JSON.stringify({ extra: true }), JSON.stringify({ allowGemini: 1 }), JSON.stringify({ allowGemini: null })]) {
    h.policy(bad);
    assert.throws(() => allowsGemini(h.root), /Invalid quota policy/);
  }
});

test("a primary on every interface is local only with its own loopback origin", () => {
  const base = { serverVersion: "0.1.16", pid: 2 };
  for (const host of [{ host: "127.0.0.1" }, { host: "0.0.0.0", origin: "http://127.0.0.1:3773", port: 3773 },
    { host: "0.0.0.0", origin: "http://127.0.0.1:3773" }])
    assert.ok(loopbackPrimary({ ...base, ...host }), JSON.stringify(host));
  for (const host of [{ host: "0.0.0.0" }, { host: "0.0.0.0", origin: "http://10.0.0.5:3773" },
    { host: "0.0.0.0", origin: "http://localhost:3773" }, { host: "0.0.0.0", origin: "https://127.0.0.1:3773" },
    { host: "0.0.0.0", origin: "http://127.0.0.1:3773/" }, { host: "0.0.0.0", origin: "http://127.0.0.1:3773", port: 3774 },
    { host: "0.0.0.0", origin: "http://127.0.0.1" }, { host: "::", origin: "http://127.0.0.1:3773" },
    { host: "192.168.1.5", origin: "http://127.0.0.1:3773" }, { host: "localhost" }])
    assert.equal(loopbackPrimary({ ...base, ...host }), false, JSON.stringify(host));
});

function sharedTree(t) {
  const root = mkdtempSync(join(tmpdir(), "workflow-shared-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put("lib/a.ts", "export const a = 1;\n");
  put("lib/nested/b.ts", "export const b = 2;\n");
  put("support/worker/control.mjs", "export {};\n");
  put("conversation-watch-support/c.ts", "export {};\n");
  put("support/other.py", "print('unowned')\n");
  put("sample-alert-inbox.ts", "repo owned\n");
  put("sample-alert-inbox-lib/x.ts", "repo owned\n");
  put(".issue-pool-1/state.json", "{}\n");
  const baseline = {};
  for (const path of ["lib/a.ts", "lib/nested/b.ts", "support/worker/control.mjs", "conversation-watch-support/c.ts"])
    baseline[path] = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
  put("audit/runtime.json", JSON.stringify(baseline, null, 2) + "\n");
  return { root, put, baseline };
}

test("a runtime-only baseline verifies its subtrees beside unrelated workflows", t => {
  const s = sharedTree(t);
  assert.deepEqual(drift(s.root), []);
  s.put("another-repo-workflow.ts", "new\n");
  s.put("support/elsewhere.mjs", "new\n");
  assert.deepEqual(drift(s.root), []);
  s.put("lib/a.ts", "tampered\n");
  assert.deepEqual(drift(s.root), ["lib/a.ts"]);
  s.put("lib/a.ts", "export const a = 1;\n");
  s.put("lib/extra.ts", "extra\n");
  s.put("support/worker/extra.mjs", "extra\n");
  assert.deepEqual(drift(s.root).sort(), ["lib/extra.ts", "support/worker/extra.mjs"]);
  rmSync(join(s.root, "lib/extra.ts"));
  rmSync(join(s.root, "support/worker/extra.mjs"));
  rmSync(join(s.root, "lib/nested/b.ts"));
  assert.deepEqual(drift(s.root), ["lib/nested/b.ts"]);
  s.put("lib/nested/b.ts", "export const b = 2;\n");
  symlinkSync(join(s.root, "lib/a.ts"), join(s.root, "lib/link.ts"));
  assert.throws(() => drift(s.root), /symlink/);
  rmSync(join(s.root, "lib/link.ts"));
  assert.deepEqual(drift(s.root), []);
});

test("a runtime subtree cannot be replaced by a link or a missing directory", t => {
  const s = sharedTree(t);
  mkdirSync(join(s.root, "elsewhere"));
  writeFileSync(join(s.root, "elsewhere/control.mjs"), "export {};\n");
  rmSync(join(s.root, "support/worker"), { recursive: true });
  symlinkSync(join(s.root, "elsewhere"), join(s.root, "support/worker"));
  assert.throws(() => drift(s.root), /Review runtime path/);
  rmSync(join(s.root, "support/worker"));
  assert.throws(() => drift(s.root), /ENOENT/);
});

test("a full baseline still covers every top-level workflow", t => {
  const s = sharedTree(t);
  const full = inventory(s.root);
  assert.ok(Object.keys(full).includes("sample-alert-inbox.ts"));
  writeFileSync(join(s.root, "audit/runtime.json"), JSON.stringify(full));
  assert.deepEqual(drift(s.root), []);
  s.put("new-workflow.ts", "unreviewed\n");
  assert.deepEqual(drift(s.root), ["new-workflow.ts"]);
});

test("the full stop runs the stock executable and accepts a primary on every interface", async t => {
  const { root } = home(t), calls = join(root, "calls");
  mkdirSync(join(root, "userdata"));
  mkdirSync(join(root, "workflow-safety/stock-0.1.16"), { mode: 0o700 });
  // Not JavaScript, like the Linux binary.
  writeFileSync(join(root, "workflow-safety/stock-0.1.16/t3"),
    `#!/bin/sh\necho "$3" >>"${calls}"\necho '{"sessionId":"s1","token":"t"}'\n`, { mode: 0o700 });
  const serve = more => writeFileSync(join(root, "userdata/server-runtime.json"),
    JSON.stringify({ serverVersion: "0.1.16", host: "0.0.0.0", pid: process.pid, port: 41230, origin: "http://127.0.0.1:41230", ...more }));
  for (const host of ["127.0.0.1", "0.0.0.0"]) { serve({ host }); await send({ root }, []); }
  assert.equal(readFileSync(calls, "utf8"), "issue\nrevoke\nissue\nrevoke\n");
  serve({ origin: "http://192.168.0.10:41230" });
  await assert.rejects(send({ root }, []), /not running/);
});
