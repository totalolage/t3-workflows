// Linux host support: optional quota policy, Gemini admission, a primary bound
// to every interface with a loopback origin, runtime-only source checks and
// preparing a runtime-only home beside unrelated workflow runs.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { checkQuota, OldObservation, quotaPolicy, DEFAULT_POLICY } from "../lib/quota-v1.ts";
import { guardedAgent } from "../lib/model-budget-v1.ts";
import { quotaDetail } from "../lib/admission-v1.ts";
import { drift, inventory } from "../audit/check.mjs";
import { cli, disabled, enroll, prepare, loopbackPrimary, checkSource } from "../support/worker/prepare.mjs";
import { control, send } from "../support/worker/control.mjs";
import { Effect, Option, Schema, Stop, Duration } from "./support/mock.mjs";
import { workerFixture } from "./support/worker.mjs";
Object.assign(globalThis, { Effect, Option, Schema, Duration });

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
  h.policy({ maxAgeSeconds: 21600, requireClaude5h: true, staleAction: "ask", allowGemini: true });
  assert.deepEqual(quotaPolicy(h.root), { maxAgeSeconds: 21600, requireClaude5h: true, staleAction: "ask", allowGemini: true });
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

test("maxAgeSeconds bounds observation age and staleAction ask surfaces a decision", t => {
  const h = home(t);
  const old = age => ({ Claude: { weekly: [80, now + 60_000, now - age] } });
  h.policy({ requireClaude5h: false, maxAgeSeconds: 3600 });
  h.cache(old(3600));
  assert.doesNotThrow(() => checkQuota(h.root, ["Claude"], now));
  h.cache(old(3601));
  assert.throws(() => checkQuota(h.root, ["Claude"], now), OldObservation);
  h.policy({ requireClaude5h: false, maxAgeSeconds: 3600, staleAction: "ask" });
  deny(() => checkQuota(h.root, ["Claude"], now), /Stale Claude quota window/);
  h.cache(old(10));
  assert.doesNotThrow(() => checkQuota(h.root, ["Claude"], now));
  // Low quota stays a denial, never a stale question, under either action.
  h.cache({ Claude: { weekly: [4, now + 60_000, now - 9000] } });
  deny(() => checkQuota(h.root, ["Claude"], now), /Low, expired or stale/);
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

const gemini = { instanceId: "antigravity", model: "gemini-3.5-pro" };
function geminiFixture(t, policy) {
  const f = workerFixture(t);
  if (policy) f.write("workflow-safety/quota-policy.json", policy);
  f.write(f.quota, { data: { Claude: f.windows, Codex: { weekly: f.windows.weekly }, Gemini: f.windows } });
  return f;
}

test("model admission maps antigravity to Gemini only when the policy allows it", t => {
  const f = geminiFixture(t);
  f.arm();
  assert.throws(() => f.gate.reserve("agent", { ...f.task, model: gemini }), /Unsupported provider/);
  assert.equal(f.read().active.length, 0);
  f.write("workflow-safety/quota-policy.json", { allowGemini: true });
  const permit = f.gate.reserve("agent", { ...f.task, model: gemini });
  assert.equal(permit.provider, "antigravity");
  f.gate.consume("t3_thread_launch", f.admit(permit));
  f.gate.finish(permit.token, true);
  f.write(f.quota, { data: { Gemini: { weekly: f.windows.weekly } } });
  const blocked = f.gate.reserve("next", { ...f.task, model: gemini });
  assert.match(blocked.problem, /Missing Gemini quota window/);
});

test("a stale reading waits by default and asks a person under staleAction ask", async t => {
  const stale = f => {
    f.windows.weekly[2] = 100000 - 601;
    f.publish();
  };
  const wait = workerFixture(t);
  wait.arm();
  stale(wait);
  assert.deepEqual(await wait.gate.startupDelay(wait.task, 60_000),
    { kind: "wait", reason: "Waiting for a fresh provider quota reading.", delay: 60_000 });

  const ask = workerFixture(t);
  ask.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  ask.arm();
  stale(ask);
  assert.deepEqual(await ask.gate.startupDelay(ask.task, 60_000), { kind: "quota" });
  const decisions = [];
  const journal = new Map();
  const host = {
    step: (name, _, action) => Effect.promise(async () => {
      if (!journal.has(name)) journal.set(name, await action.run());
      return journal.get(name);
    }),
    sleep: () => assert.fail("A stale reading under staleAction ask must not sleep"),
    ask: (name, data) => Effect.sync(() => { decisions.push([name, data.data.body]); return { _tag: "None" }; }),
    stop: reason => Effect.sync(() => { throw new Stop("stop", reason); }),
    agent: { try: () => assert.fail("No turn without fresh quota") },
  };
  await assert.rejects(guardedAgent(host, ask.gate).try("late", ask.task).run(), /Stopped at the quota decision/);
  assert.equal(decisions.length, 1);
  assert.match(decisions[0][1], /Stale Codex quota window/);
  assert.equal(ask.read().active.length, 0);
  assert.equal(ask.read().calls.length, 0);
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

test("setup accepts the Linux service primary and rejects a non-loopback origin", t => {
  const f = workerFixture(t);
  const runtime = "userdata/server-runtime.json";
  f.write(runtime, { serverVersion: "0.1.16", pid: process.pid, host: "0.0.0.0", port: 3773, origin: "http://127.0.0.1:3773" });
  assert.doesNotThrow(() => disabled(f.root));
  f.write(runtime, { serverVersion: "0.1.16", pid: process.pid, host: "0.0.0.0", port: 3773, origin: "http://10.1.2.3:3773" });
  assert.throws(() => disabled(f.root), /Expected a local T3/);
  f.write(runtime, { serverVersion: "0.1.16", pid: process.pid, host: "0.0.0.0", port: 3773 });
  assert.throws(() => disabled(f.root), /Expected a local T3/);
});

test("the worker itself must still be on 127.0.0.1 exactly", async t => {
  const f = workerFixture(t);
  f.arm();
  f.write("workflow-worker/userdata/server-runtime.json",
    { origin: "http://127.0.0.1:31670", host: "0.0.0.0", port: 31670, pid: process.pid, serverVersion: "0.1.16" });
  assert.throws(() => f.gate.reserve("agent", f.task), /unsafe/);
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
  put("support/worker/run.mjs", "export {};\n");
  put("conversation-watch-support/c.ts", "export {};\n");
  put("support/other.py", "print('unowned')\n");
  put("sample-alert-inbox.ts", "repo owned\n");
  put("sample-alert-inbox-lib/x.ts", "repo owned\n");
  put(".issue-pool-1/state.json", "{}\n");
  const baseline = {};
  for (const path of ["lib/a.ts", "lib/nested/b.ts", "support/worker/run.mjs", "conversation-watch-support/c.ts"])
    baseline[path] = createHash("sha256").update(readFileSync(join(root, path))).digest("hex");
  put("audit/runtime.json", JSON.stringify(baseline, null, 2) + "\n");
  return { root, put, baseline };
}

test("a runtime-only baseline verifies its subtrees beside unrelated workflows", t => {
  const s = sharedTree(t);
  assert.deepEqual(drift(s.root), []);
  assert.doesNotThrow(() => checkSource(s.root));
  s.put("another-repo-workflow.ts", "new\n");
  s.put("support/elsewhere.mjs", "new\n");
  assert.deepEqual(drift(s.root), []);
  s.put("lib/a.ts", "tampered\n");
  assert.deepEqual(drift(s.root), ["lib/a.ts"]);
  assert.throws(() => checkSource(s.root), /source drift/);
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
  writeFileSync(join(s.root, "elsewhere/run.mjs"), "export {};\n");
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

function runtimeHome(t) {
  const f = workerFixture(t);
  rmSync(join(f.root, "workflow-worker"), { recursive: true });
  f.primary.exec("ALTER TABLE workflow_runs ADD COLUMN workflow");
  f.primary.prepare("UPDATE workflow_runs SET run_id=?,workflow='sample-issue-pool'").run("b".repeat(32));
  f.write("userdata/server-runtime.json",
    { serverVersion: "0.1.16", pid: process.pid, host: "0.0.0.0", port: 3773, origin: "http://127.0.0.1:3773" });
  f.write("userdata/settings.json", { workflowsEnabled: false, autoResumeLimitedThreads: true });
  return f;
}
const cutover = f => JSON.parse(readFileSync(join(f.root, "workflow-safety/cutover.json"), "utf8"));

test("a fresh runtime-only home gets an empty registry despite unrelated open runs", t => {
  const f = runtimeHome(t);
  assert.throws(() => prepare(f.root, 41234, 41235), /open runs/);
  assert.equal(existsSync(join(f.root, "workflow-safety/cutover.json")), false);
  prepare(f.root, 41234, 41235, { runtime: true });
  assert.deepEqual(cutover(f).ids, []);
  assert.equal(cutover(f).environment, "primary");
  prepare(f.root, 41234, 41235, { runtime: true });
  assert.equal(enroll(f.root, { runtime: true }).held, false);
  // The full-package rules still refuse the same open run.
  assert.throws(() => enroll(f.root), /open runs/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, "userdata/settings.json"), "utf8")),
    { workflowsEnabled: false, autoResumeLimitedThreads: true });
});

test("a runtime-only receipt selects the runtime rules without a flag", t => {
  const f = runtimeHome(t);
  f.write("workflow-safety/installed.json", { mode: "runtime", files: {}, previous: "previous-x" });
  enroll(f.root);
  assert.deepEqual(cutover(f).ids, []);
  chmodSync(join(f.root, "workflow-safety/installed.json"), 0o644);
  assert.throws(() => enroll(f.root), /private installation receipt/);
});

test("runtime preparation keeps strict checks for a full package or a migration", t => {
  const full = runtimeHome(t);
  full.write("workflow-safety/installed.json", { files: {}, previous: "previous-x" });
  assert.throws(() => enroll(full.root, { runtime: true }), /full package/);
  assert.throws(() => enroll(full.root), /open runs/);
  // A full receipt is not newly required to be private: the original rules apply.
  chmodSync(join(full.root, "workflow-safety/installed.json"), 0o644);
  assert.throws(() => enroll(full.root), /open runs/);

  const migration = runtimeHome(t);
  migration.write("workflow-safety/legacy.json", { runs: {}, subs: {} });
  assert.throws(() => enroll(migration.root, { runtime: true }), /open runs/);
  migration.primary.exec("UPDATE workflow_runs SET ended_at='2026-01-01'");
  assert.throws(() => enroll(migration.root, { runtime: true }), /registry missing/);

  const retired = runtimeHome(t);
  const id = "c".repeat(32);
  const digest = createHash("sha256").update(JSON.stringify(["primary", [id]])).digest("hex");
  retired.write("workflow-safety/cutover.json", { environment: "primary", ids: [id], digest });
  assert.throws(() => enroll(retired.root, { runtime: true }), /open runs/);

  const disabledOnly = runtimeHome(t);
  disabledOnly.write("userdata/settings.json", { workflowsEnabled: true });
  assert.throws(() => enroll(disabledOnly.root, { runtime: true }), /Turn off/);
});

test("control prepare --runtime needs the stock executable and writes no primary settings", async t => {
  const f = runtimeHome(t);
  assert.match(cli(f.root), /workflow-safety\/stock-0\.1\.16\/t3$/);
  await assert.rejects(control(["prepare", "--runtime"], f.root), /stock runtime/);
  mkdirSync(join(f.root, "workflow-safety/stock-0.1.16"), { mode: 0o700 });
  writeFileSync(cli(f.root), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await assert.rejects(control(["prepare"], f.root), /open runs/);
  await control(["prepare", "--runtime", "41234", "41235"], f.root);
  assert.deepEqual(cutover(f).ids, []);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, "workflow-safety/ports.json"), "utf8")),
    { port: 41234, workerPort: 41235, primary: "primary" });
  assert.equal(JSON.parse(readFileSync(join(f.root, "workflow-worker/userdata/settings.json"), "utf8")).workflowsEnabled, false);
  await assert.rejects(control(["prepare", "--runtime", "41234"], f.root), /Use prepare/);
});

test("the full stop runs the stock executable and accepts a primary on every interface", async t => {
  const f = runtimeHome(t), calls = join(f.root, "calls");
  mkdirSync(join(f.root, "workflow-safety/stock-0.1.16"), { mode: 0o700 });
  // Not JavaScript, like the Linux binary.
  writeFileSync(cli(f.root), `#!/bin/sh\necho "$3" >>"${calls}"\necho '{"sessionId":"s1","token":"t"}'\n`, { mode: 0o700 });
  const serve = more => f.write("userdata/server-runtime.json", { serverVersion: "0.1.16", host: "0.0.0.0", pid: process.pid, port: 41230, origin: "http://127.0.0.1:41230", ...more });
  const main = { root: f.root, main: f.root };
  for (const host of ["127.0.0.1", "0.0.0.0"]) { serve({ host }); await send(main, []); }
  assert.equal(readFileSync(calls, "utf8"), "issue\nrevoke\nissue\nrevoke\n");
  await assert.rejects(send({ ...main, worker: true }, []), /not running/, "the worker listens on 127.0.0.1 only");
  serve({ origin: "http://192.168.0.10:41230" });
  await assert.rejects(send(main, []), /not running/);
});

test("disarm takes back an approved stale reading", t => {
  const f = workerFixture(t);
  f.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  f.arm();
  f.windows.weekly[2] = 100000 - 601;
  f.publish();
  const asked = f.gate.reserve("stale-step", f.task), permit = f.gate.reserve("stale-step", f.task, asked.blocked);
  const waiting = f.gate.reserve("other-step", f.task);
  f.gate.setArmed(false);
  assert.throws(() => f.gate.consume("t3_thread_launch", f.admit(permit)), /No live workflow permit/);
  assert.throws(() => f.gate.reserve("other-step", f.task, waiting.blocked), /budget closed/);
});

test("approving a staleAction ask decision admits one turn while still rejecting low or expired quota", t => {
  const f = workerFixture(t);
  f.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  f.arm();
  f.windows.weekly[2] = 100000 - 601;
  f.publish();

  const blocked = f.gate.reserve("stale-step", f.task);
  assert.ok("blocked" in blocked);
  assert.match(blocked.problem, /Stale Codex quota window/);

  // Explicit human recovery admits one turn when balance is healthy and reset is in the future.
  const permit = f.gate.reserve("stale-step", f.task, blocked.blocked);
  assert.ok("token" in permit);
  assert.equal(permit.staleOverride, true);
  f.gate.consume("t3_thread_launch", f.admit(permit));
  f.gate.finish(permit.token, true);

  // If balance drops below reserve before recovery, recovery is still blocked.
  const blocked2 = f.gate.reserve("stale-low", f.task);
  assert.ok("blocked" in blocked2);
  f.windows.weekly[0] = 5;
  f.publish();
  const stillBlocked = f.gate.reserve("stale-low", f.task, blocked2.blocked);
  assert.ok("blocked" in stillBlocked);
  assert.match(stillBlocked.problem, /Low, expired or stale/);

  // Expired reset cannot be overridden by stale recovery.
  const f2 = workerFixture(t);
  f2.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  f2.arm();
  f2.windows.weekly = [80, 100000, 100000 - 601];
  f2.publish();
  const expBlocked = f2.gate.reserve("expired-step", f2.task);
  assert.ok("blocked" in expBlocked);
  assert.match(expBlocked.problem, /Expired Codex quota window/);
  const expRetry = f2.gate.reserve("expired-step", f2.task, expBlocked.blocked);
  assert.ok("blocked" in expRetry);
});

test("prepare enables antigravity on the worker only when quota-policy allows Gemini", t => {
  const without = runtimeHome(t);
  prepare(without.root, 41234, 41235, { runtime: true });
  const withoutSettings = JSON.parse(readFileSync(join(without.root, "workflow-worker/userdata/settings.json"), "utf8"));
  assert.equal(withoutSettings.providerInstances.antigravity, undefined);

  // Adding allowGemini:true after initial prepare enables antigravity on the next prepare.
  without.write("workflow-safety/quota-policy.json", { allowGemini: true });
  prepare(without.root, 41234, 41235, { runtime: true });
  const updated = JSON.parse(readFileSync(join(without.root, "workflow-worker/userdata/settings.json"), "utf8"));
  assert.deepEqual(updated.providerInstances.antigravity, { driver: "antigravity", enabled: true });
  assert.equal(updated.workflowsEnabled, false);
  assert.equal(updated.autoResumeLimitedThreads, false);

  const withGemini = runtimeHome(t);
  withGemini.write("workflow-safety/quota-policy.json", { allowGemini: true });
  prepare(withGemini.root, 41234, 41235, { runtime: true });
  const withSettings = JSON.parse(readFileSync(join(withGemini.root, "workflow-worker/userdata/settings.json"), "utf8"));
  assert.deepEqual(withSettings.providerInstances.antigravity, { driver: "antigravity", enabled: true });
});

test("checkSource rejects a narrowed runtime-only baseline in a full-package installation", t => {
  const s = sharedTree(t);
  const f = runtimeHome(t);
  f.write("workflow-safety/installed.json", { files: {}, previous: "previous-x" });
  assert.throws(() => checkSource(s.root, f.root), /narrowed to runtime-only/);
  f.write("workflow-safety/installed.json", { mode: "runtime", files: {}, previous: "previous-x" });
  assert.doesNotThrow(() => checkSource(s.root, f.root));
});

test("staleOverride at consume still rejects low, expired, policy-changed, rejected, and post-failure quota", t => {
  // 1. Low balance between reserve and consume
  const low = workerFixture(t);
  low.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  low.arm();
  low.windows.weekly[2] = 100000 - 601;
  low.publish();
  const b1 = low.gate.reserve("low-at-consume", low.task);
  const p1 = low.gate.reserve("low-at-consume", low.task, b1.blocked);
  low.windows.weekly[0] = 5;
  low.publish();
  assert.throws(() => low.gate.consume("t3_thread_launch", low.admit(p1)), /Low, expired or stale/);

  // 2. Reset passing between reserve and consume
  const exp = workerFixture(t);
  exp.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  exp.arm();
  exp.windows.weekly = [80, 100005, 100000 - 601];
  exp.publish();
  const b2 = exp.gate.reserve("exp-at-consume", exp.task);
  const p2 = exp.gate.reserve("exp-at-consume", exp.task, b2.blocked);
  exp.windows.weekly = [80, 99999, 100000 - 601];
  exp.publish();
  assert.throws(() => exp.gate.consume("t3_thread_launch", exp.admit(p2)), /Expired Codex quota window/);

  // 3. Policy changed back to staleAction:"wait" before consume
  const changed = workerFixture(t);
  changed.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  changed.arm();
  changed.windows.weekly[2] = 100000 - 601;
  changed.publish();
  const b3 = changed.gate.reserve("policy-change", changed.task);
  const p3 = changed.gate.reserve("policy-change", changed.task, b3.blocked);
  changed.write("workflow-safety/quota-policy.json", { staleAction: "wait" });
  assert.throws(() => changed.gate.consume("t3_thread_launch", changed.admit(p3)), /Low, expired or stale/);

  // 4. Provider rejection in local logs blocks stale recovery
  const rej = workerFixture(t);
  rej.write("workflow-safety/quota-policy.json", { staleAction: "ask", requireClaude5h: false });
  rej.arm();
  const claudeTask = { ...rej.task, model: { instanceId: "claudeAgent", model: "claude-haiku-5-5" } };
  rej.windows.weekly[2] = 100000 - 601;
  rej.publish();
  const b4 = rej.gate.reserve("rej-check", claudeTask);
  const logDir = join(rej.root, "userdata/logs/provider");
  mkdirSync(logDir, { recursive: true });
  const stamp = new Date((100000 - 10) * 1000).toISOString();
  writeFileSync(join(logDir, "events.rej.log"), `[${stamp}] NTIVE: ${JSON.stringify({
    kind: "protocol", provider: "claudeAgent", protocol: "claude-agent-sdk.query",
    event: { direction: "incoming", stage: "decoded", payload: {
      type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 1, resetsAt: 160000, status: "rejected" } } },
    } },
  })}\n`);
  const r4 = rej.gate.reserve("rej-check", claudeTask, b4.blocked);
  assert.ok("blocked" in r4);

  // 5. Post-failure quota stop cannot use staleOverride
  const failed = workerFixture(t);
  failed.write("workflow-safety/quota-policy.json", { staleAction: "ask" });
  failed.arm();
  const first = failed.gate.reserve("fail-step", failed.task);
  const args = failed.admit(first);
  failed.gate.consume("t3_thread_launch", args);
  failed.failTurn(first, args, "usage_limit", 100000);
  failed.gate.finish(first.token, false);
  const afterFail = failed.gate.reserve("fail-step", failed.task, first.token);
  assert.ok("blocked" in afterFail);
  assert.match(afterFail.problem, /Low, expired or stale/);
});

test("quota questions name Gemini and stale-ask readings but never echo policy contents", () => {
  for (const message of [
    "Missing Gemini quota window", "Low, expired or stale Gemini quota window",
    "Stale Claude quota window. No cache refresh is expected",
    "Expired Codex quota window. No cache refresh is expected",
    "Quota policy unavailable or not a private file", "Quota policy must be a private file owned by this user",
    "Invalid quota policy",
  ]) assert.equal(quotaDetail(message), message);
  for (const message of ['Invalid quota policy "PATH-SECRET"', "Stale Other quota window. No cache refresh is expected"])
    assert.equal(quotaDetail(message), "Provider quota could not be verified");
});
