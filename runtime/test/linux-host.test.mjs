// Linux host support: optional quota policy, Gemini readings, a primary bound to
// every interface with a loopback origin, runtime-only source checks and the
// stock executable.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { checkQuota, OldObservation, quotaPolicy, DEFAULT_POLICY } from "../support/worker/quota.ts";
import { drift, inventory } from "../audit/check.mjs";
import { loopbackPrimary, send } from "../support/worker/control.mjs";

const now = 100_000;
const weekly = [80, now + 60_000, now];
const fiveHours = [70, now + 600, now];

function home(t) {
  const root = mkdtempSync(join(tmpdir(), "workflow-linux-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "caches/delegation-quota"), { recursive: true });
  mkdirSync(join(root, "workflow-safety"), { mode: 0o700 });
  const policyFile = join(root, "workflow-safety/quota-policy.json");
  return {
    root, policyFile,
    cache: data => writeFileSync(join(root, "caches/delegation-quota/windows-v2.json"), JSON.stringify({ at: now, data })),
    policy: (value, mode = 0o600) => {
      rmSync(policyFile, { force: true });
      writeFileSync(policyFile, typeof value === "string" ? value : JSON.stringify(value), { mode });
      chmodSync(policyFile, mode);
    },
  };
}
const deny = (fn, pattern) => assert.throws(fn, e => !(e instanceof OldObservation) && pattern.test(e.message));
const claudeLog = (sec, unifiedWindows) => `[${new Date(sec * 1000).toISOString()}] NTIVE: ${JSON.stringify({
  kind: "protocol", provider: "claudeAgent", protocol: "claude-agent-sdk.query",
  event: { direction: "incoming", stage: "decoded", payload: { type: "rate_limit_event", rate_limit_info: { unifiedWindows } } },
})}`;

test("without a policy file the defaults are exactly the original rules", t => {
  const h = home(t);
  assert.deepEqual(quotaPolicy(h.root), DEFAULT_POLICY);
  h.cache({ Claude: { weekly }, Gemini: { weekly, "5h": fiveHours } });
  deny(() => checkQuota(h.root, ["Claude"], now), /Missing Claude quota window/);
  deny(() => checkQuota(h.root, ["Gemini"], now), /Unsupported quota provider/);
  h.cache({ Claude: { weekly: [80, now + 60_000, now - 601], "5h": fiveHours } });
  assert.throws(() => checkQuota(h.root, ["Claude"], now), OldObservation);
});

test("the policy must be a private, owned regular file with a strict schema", t => {
  const h = home(t);
  h.cache({ Claude: { weekly, "5h": fiveHours } });
  h.policy({ requireClaude5h: false });
  assert.deepEqual(quotaPolicy(h.root), { ...DEFAULT_POLICY, requireClaude5h: false });
  for (const mode of [0o640, 0o604, 0o660]) {
    h.policy({ requireClaude5h: false }, mode);
    deny(() => quotaPolicy(h.root), /private file/);
    deny(() => checkQuota(h.root, ["Claude"], now), /private file/);
  }
  const target = join(h.root, "elsewhere.json");
  writeFileSync(target, "{}", { mode: 0o600 });
  rmSync(h.policyFile);
  symlinkSync(target, h.policyFile);
  deny(() => quotaPolicy(h.root), /not a private file/);
  rmSync(h.policyFile);
  mkdirSync(h.policyFile, { mode: 0o700 });
  deny(() => quotaPolicy(h.root), /private file/);
  rmSync(h.policyFile, { recursive: true });
  for (const bad of ["[]", "null", "not json", "1", JSON.stringify({ extra: true }),
    JSON.stringify({ maxAgeSeconds: 0 }), JSON.stringify({ maxAgeSeconds: -1 }), JSON.stringify({ maxAgeSeconds: 21601 }),
    JSON.stringify({ maxAgeSeconds: "600" }), JSON.stringify({ maxAgeSeconds: null }), JSON.stringify({ requireClaude5h: "false" }),
    JSON.stringify({ requireClaude5h: 0 }), JSON.stringify({ staleAction: "skip" }), JSON.stringify({ staleAction: null }),
    JSON.stringify({ allowGemini: 1 })]) {
    h.policy(bad);
    deny(() => quotaPolicy(h.root), /Invalid quota policy/);
    deny(() => checkQuota(h.root, ["Claude"], now), /Invalid quota policy/);
  }
  h.policy({ maxAgeSeconds: 21600, requireClaude5h: true, allowGemini: true });
  assert.deepEqual(quotaPolicy(h.root), { maxAgeSeconds: 21600, requireClaude5h: true, allowGemini: true });
  h.policy({});
  assert.deepEqual(quotaPolicy(h.root), DEFAULT_POLICY);
});

test("weekly-only Claude is allowed by policy but any reported five-hour window still counts", t => {
  const h = home(t);
  h.policy({ requireClaude5h: false });
  h.cache({ Claude: { weekly } });
  assert.doesNotThrow(() => checkQuota(h.root, ["Claude"], now));
  deny(() => checkQuota(h.root, ["Claude", "Codex"], now), /Missing Codex quota/);
  h.cache({ Claude: { "5h": fiveHours } });
  deny(() => checkQuota(h.root, ["Claude"], now), /Missing Claude quota window/);
  for (const row of [[5, now + 600, now], [80, now - 2, now - 1], [80, now + 600, now + 1], "bad"]) {
    h.cache({ Claude: { weekly, "5h": row } });
    deny(() => checkQuota(h.root, ["Claude"], now), /Low, expired or stale|Invalid Claude/);
  }
  h.cache({ Claude: { weekly, "5h": [80, now + 600, now - 601] } });
  assert.throws(() => checkQuota(h.root, ["Claude"], now), OldObservation);
  // A low five-hour reading that exists only in the local provider log denies too.
  h.cache({ Claude: { weekly } });
  const logs = join(h.root, "userdata/logs/provider");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "events.claude.log"),
    claudeLog(now - 10, { five_hour: { utilization: 0.97, resetsAt: now + 3000, status: "allowed" } }) + "\n");
  deny(() => checkQuota(h.root, ["Claude"], now), /Low, expired or stale Claude/);
  writeFileSync(join(logs, "events.claude.log"),
    claudeLog(now - 10, { five_hour: { utilization: 0.2, resetsAt: now + 3000, status: "allowed" } }) + "\n");
  assert.doesNotThrow(() => checkQuota(h.root, ["Claude"], now));
});

test("maxAgeSeconds bounds observation age, and the old staleAction key changes nothing", t => {
  const h = home(t);
  for (const more of [{}, { staleAction: "wait" }, { staleAction: "ask" }]) {
    h.policy({ requireClaude5h: false, maxAgeSeconds: 3600, ...more });
    assert.deepEqual(quotaPolicy(h.root), { ...DEFAULT_POLICY, requireClaude5h: false, maxAgeSeconds: 3600 });
    h.cache({ Claude: { weekly: [80, now + 60_000, now - 3600] } });
    assert.doesNotThrow(() => checkQuota(h.root, ["Claude"], now));
    h.cache({ Claude: { weekly: [80, now + 60_000, now - 3601] } });
    assert.throws(() => checkQuota(h.root, ["Claude"], now), OldObservation);
    // Low quota stays a denial, however old the reading is.
    h.cache({ Claude: { weekly: [4, now + 60_000, now - 9000] } });
    deny(() => checkQuota(h.root, ["Claude"], now), /Low, expired or stale/);
  }
});

test("Gemini is admitted only by policy and needs fresh weekly and five-hour windows", t => {
  const h = home(t);
  h.cache({ Gemini: { weekly, "5h": fiveHours } });
  deny(() => checkQuota(h.root, ["Gemini"], now), /Unsupported quota provider/);
  h.policy({ allowGemini: true });
  assert.doesNotThrow(() => checkQuota(h.root, ["Gemini"], now));
  h.cache({ Gemini: { weekly } });
  deny(() => checkQuota(h.root, ["Gemini"], now), /Missing Gemini quota window/);
  h.cache({ Gemini: { "5h": fiveHours } });
  deny(() => checkQuota(h.root, ["Gemini"], now), /Missing Gemini quota window/);
  h.cache({ Claude: { weekly, "5h": fiveHours } });
  deny(() => checkQuota(h.root, ["Gemini"], now), /Missing Gemini quota/);
  h.cache({ Gemini: { weekly, "5h": [5, now + 600, now] } });
  deny(() => checkQuota(h.root, ["Gemini"], now), /Low, expired or stale Gemini/);
  h.cache({ Gemini: { weekly, "5h": [70, now + 600, now - 601] } });
  assert.throws(() => checkQuota(h.root, ["Gemini"], now), OldObservation);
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
