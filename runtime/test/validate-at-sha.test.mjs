import { statusTrail } from "./support/status.mjs";
// validate-at-sha: log parsing (pure) and the workflow body against a real temporary git repo, with the mock runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, makeWorld, routeExec, runWorkflow } from "./support/mock.mjs";

const HOME = mkdtempSync(join(tmpdir(), "vas-home-"));
process.env.HOME = HOME;
process.env.T3CODE_HOME = join(HOME, ".t3");
process.env.VAS_POLL_MS = "1500";
process.env.VAS_SAMPLE_MS = "1000";
process.env.VAS_LEFTOVER_MS = "2000";
install();
globalThis.T3.within = (_pool, _o, body) => { globalThis.__LOG.push({ kind: "within", name: _pool, limit: _o.limit }); return body; };
const { parseLog, verdictOf, dirtyPaths, masksExit } = await import("../lib/vas4-pure.ts");
const WF = new URL("../validate-at-sha.ts", import.meta.url).href;

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "vas-repo-"));
  const g = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
  g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "a\n"); g("add", "."); g("commit", "-qm", "init");
  return { dir, sha: g("rev-parse", "HEAD") };
};
const go = (payload, scenario = {}, world = makeWorld({ threads: { owner1: [] } }), id = "run-" + Math.random().toString(36).slice(2, 8)) => {
  routeExec(world);
  return runWorkflow(WF, "validateAtSha", payload, { now: 1_800_000_000_000, wakes: [], ...scenario }, id).then((r) => ({ ...r, world }));
};

test("parse: vitest, jest, node --test, playwright counts add up", () => {
  const p = parseLog(" Test Files  2 passed (2)\n      Tests  12 passed | 1 failed | 2 skipped (15)\nTests:       1 failed, 3 passed, 4 total\n# tests 5\n# pass 4\n# fail 1\n  3 passed (1.2m)\n");
  assert.deepEqual(p.tests, { passed: 22, failed: 3, skipped: 2, total: 27 });
});
test("parse: nx and turbo task counts", () => {
  assert.deepEqual(parseLog("Successfully ran target test for 4 projects (and 2 tasks they depend on)").tasks, { passed: 6, failed: 0, skipped: 0, total: 6 });
  assert.deepEqual(parseLog("  ✖  1/6 failed").tasks, { passed: 5, failed: 1, skipped: 0, total: 6 });
  assert.deepEqual(parseLog(" Tasks:    5 successful, 6 total").tasks, { passed: 5, failed: 1, skipped: 0, total: 6 });
});
test("false passes: no projects matched, ignored lint targets, missing exit code", () => {
  const np = parseLog("No projects matched the filters in \"/x\"");
  assert.equal(verdictOf({ exitCode: 0, parsed: np }).verdict, "fail");
  const ig = parseLog("/x/a.ts\n  0:0  warning  File ignored because of a matching ignore pattern. Use \"--no-ignore\" to override");
  assert.equal(verdictOf({ exitCode: 0, parsed: ig }).verdict, "fail");
  assert.match(verdictOf({ exitCode: null, parsed: parseLog("") }).reasons[0], /missing exit code/);
  assert.equal(verdictOf({ exitCode: 0, parsed: parseLog("Tests  3 passed (3)") }).verdict, "pass");
});
// A full check of a monorepo in which two packages run vitest with --passWithNoTests, cut down to the lines that count.
const emptyPackage = (name, extra = []) => [
  "> vitest run --passWithNoTests", "", " RUN  v4.1.10 /work/apps/" + name, "",
  "No test files found, exiting with code 0", "", ...extra,
  "include: **/*.{test,spec}.?(c|m)[jt]s?(x)", "exclude:  **/node_modules/**, **/.git/**", "",
].map((l) => `@example/${name}:test-once: ${l}`);
const fullLog = (extra) => [
  "   • Running lint-check, ts-check, test-once in 24 packages",
  "@example/ui:test-once:  Test Files  17 passed (17)",
  "@example/ui:test-once:       Tests  133 passed (133)",
  ...emptyPackage("app-one"),
  "@example/app-one:lint-check: cache hit, replaying logs 0123456789abcdef",
  "//:root:test-once: ✔ a review from a deleted account is ignored (0.05725ms)",
  ...emptyPackage("app-two", extra),
  "//:root:test-once: ℹ tests 507", "//:root:test-once: ℹ pass 507", "//:root:test-once: ℹ fail 0",
  "", " Tasks:    87 successful, 87 total", "Cached:    74 cached, 87 total", "",
  "validate passed at tree 0123456789ab",
].join("\n");
const verdict = (log, exitCode = 0) => verdictOf({ exitCode, parsed: parseLog(log) });
test("packages without tests: a full check that passed is a pass and names them", () => {
  assert.deepEqual(verdict(fullLog()), { verdict: "pass", reasons: [], withoutTests: ["@example/app-one:test-once", "@example/app-two:test-once"] });
  assert.deepEqual(parseLog(fullLog()).tests, { passed: 640, failed: 0, skipped: 0, total: 640 });
  const empty = " RUN  v4.1.10 /work/empty\nNo test files found, exiting with code 0";
  for (const other of ["NX Successfully ran target lint for 1 project", " Tasks: 3 successful, 3 total",
    "NX Successfully ran target test for 1 project\n Tasks: 1 successful, 1 total",
    "ℹ pass 10", "Tests:  1 passed, 1 total", "  2 passed (1.2m)", " Tests  0 passed | 1 skipped (1)"]) {
    for (const log of [empty + "\n" + other, other + "\n" + empty]) assert.equal(verdict(log).verdict, "fail", log);
  }
  for (const log of [empty + "\n Tests  1 passed (1)", " Tests  1 passed (1)\n" + empty]) {
    assert.deepEqual(verdict(log), { verdict: "pass", reasons: [], withoutTests: ["/work/empty"] });
    assert.equal(verdict(log + "\nfilter: missing.test.ts").verdict, "fail");
  }
  assert.deepEqual(verdict("apps/x test: No test files found, exiting with code 0\napps/y test:  Tests  2 passed (2)").withoutTests, ["apps/x test"]);
  assert.deepEqual(verdict(" RUN  v4.1.10 /work/x\n\u001b[2mNo test files found, exiting with code 0\u001b[22m\n  Tests  2 passed (2)").withoutTests, ["/work/x"]);
});
test("packages without tests: nothing tested, a named target without a match and a real failure stay a fail", () => {
  const nothing = verdict(emptyPackage("app-one").join("\n"));
  assert.equal(nothing.verdict, "fail");
  assert.deepEqual(nothing.reasons, ["no tests found: @example/app-one:test-once: No test files found, exiting with code 0"]);
  assert.equal(verdict([...emptyPackage("app-one"), " Tasks:    1 successful, 1 total"].join("\n")).verdict, "fail");
  assert.equal(verdict([...emptyPackage("app-one"), "x:test:  Tests  2 skipped (2)"].join("\n")).verdict, "fail");
  for (const line of ["filter: src/missing.test.ts", "projects: browser"]) {
    const target = verdict(fullLog([line]));
    assert.equal(target.verdict, "fail", line);
    assert.deepEqual(target.reasons, ["no tests found: @example/app-two:test-once: No test files found, exiting with code 0"]);
    assert.deepEqual(target.withoutTests, ["@example/app-one:test-once"]);
    assert.equal(verdict(`${line}\nNo test files found, exiting with code 0\n  Tests  2 passed (2)`).verdict, "fail", line);
  }
  for (const line of ["No projects matched the filters in \"/x\"", "x:test: No test files found, exiting with code 1", "No tests found, exiting with code 0", "No files matching the pattern \"x\" were found", "x:test:  Tests  1 failed (1)"])
    assert.equal(verdict(`${fullLog()}\n${line}`).verdict, "fail", line);
  for (const code of [1, null]) {
    const r = verdict(fullLog(), code);
    assert.equal(r.verdict, "fail");
    assert.equal(r.reasons.length, 3);
    assert.deepEqual(r.withoutTests, []);
  }
});
test("dirtyPaths reads renames as one entry", () => {
  assert.deepEqual(dirtyPaths(" M a\0R  new\0old\0?? u\0"), [" M a", "R  new", "?? u"]);
});

test("pass: real exit 0 through a pipe, counts, log kept, inside the limit-1 pool", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "echo '      Tests  3 passed (3)' | cat", label: "unit" });
  assert.equal(r.error, null);
  assert.equal(r.result.verdict, "pass");
  assert.equal(r.result.exitCode, 0);
  const trail = statusTrail(r.log);
  assert.ok(r.log.findIndex(l=>l.name==="status/1") < r.log.findIndex(l=>l.kind==="within"));
  assert.equal(trail[0].value.now,"Waiting for a validation slot");
  assert.equal(trail[0].value.waitsFor, "machine");
  assert.equal(trail.at(-1).value.now,"Validation passed");
  assert.equal(trail.at(-1).value.state,"done");
  assert.equal(trail.find(e=>e.value.now==="Checking the revision")?.value.state,"working");
  assert.equal(r.result.head, sha);
  assert.equal(r.result.clean, true);
  assert.deepEqual(r.result.tests, { passed: 3, failed: 0, skipped: 0, total: 3 });
  assert.ok(existsSync(r.result.logPath) && r.result.logPath.startsWith(HOME));
  assert.deepEqual(r.log.find((l) => l.kind === "within"), { kind: "within", name: "validate-at-sha", limit: 1 });
  assert.equal(r.log.filter((l) => l.kind === "agent").length, 0);
});

test("fail: a pipe to tee cannot hide the exit code; triage agent gets the log and is told not to rerun", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "(echo 'FAIL src/x.test.ts > adds'; exit 3) | tee /dev/null" }, { agentValue: () => ({ summary: "x fails", failingTests: ["src/x.test.ts > adds"], errors: [] }) });
  assert.equal(r.result.verdict, "fail");
  assert.equal(r.result.exitCode, 3);
  const trail = statusTrail(r.log);
  const idx = r.log.findIndex(l=>l.name==="triage");
  assert.equal(statusTrail(r.log.slice(0,idx)).at(-1).value.now,"Investigating validation failures");
  assert.equal(trail.at(-1).value.now,"Validation failed");
  const a = r.log.find((l) => l.kind === "agent" && l.name === "triage");
  assert.match(a.brief, /Do NOT rerun/);
  assert.deepEqual(a.model, { instanceId: "claudeAgent", model: "claude-haiku-5-5", options: [{ id: "effort", value: "xhigh" }] });
  assert.deepEqual(a.fallback, { instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "max" }] });
  assert.match(a.brief, /FAIL src\/x.test.ts > adds/);
  assert.deepEqual(r.result.triage.failingTests, ["src/x.test.ts > adds"]);
});

test("fail: exit 0 with 'No projects matched the filters'", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "echo 'No projects matched the filters in \"/x\"'" });
  assert.equal(r.result.verdict, "fail");
  assert.equal(r.result.exitCode, 0);
});

test("pass: the result and the report name the packages without tests", async () => {
  const { dir, sha } = repo();
  const log = join(HOME, "full.log");
  writeFileSync(log, fullLog());
  const r = await go({ worktree: dir, sha, command: `cat ${log}`, label: "full", ownerThread: "owner1" });
  assert.equal(r.result.verdict, "pass");
  assert.deepEqual(r.result.reasons, []);
  assert.deepEqual(r.result.withoutTests, ["@example/app-one:test-once", "@example/app-two:test-once"]);
  assert.equal(r.world.wakes, undefined);
  assert.match(r.log.find((l) => l.name === "note/report").value.text, /- no test files in: @example\/app-one:test-once, @example\/app-two:test-once\n/);
});

test("threshold: a check past timeoutMinutes runs to its own end and passes; the threshold is diagnostic only", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "sleep 4; echo '  Tests  1 passed (1)'", timeoutMinutes: 0.02 });
  assert.equal(r.result.verdict, "pass");
  assert.deepEqual(r.result.reasons, []);
  assert.equal(r.result.exitCode, 0);
  assert.equal(r.result.signal, null);
  assert.equal(r.result.timedOut, false);
  assert.equal(r.result.progress.overThreshold, true);
  assert.equal(r.result.progress.thresholdMinutes, 0);
  assert.ok(r.result.progress.elapsedMinutes >= 0.05, JSON.stringify(r.result.progress));
  assert.ok(r.result.progress.samples >= 1);
  assert.equal(r.result.leftoversStopped, false);
  assert.ok(r.log.some((l) => l.kind === "title" && /past 0 min/.test(l.name)), "the title says the check is past its threshold");
});
test("threshold: a check inside the threshold has no progress record", async () => {
  const { dir, sha } = repo();
  // callers once passed timeoutMinutes 360; that payload is still accepted
  const r = await go({ worktree: dir, sha, command: "true", timeoutMinutes: 360 });
  assert.equal(r.result.verdict, "pass");
  assert.equal(r.result.progress, null);
  assert.equal(r.log.filter((l) => l.kind === "title").length, 1);
});

test("precondition: wrong HEAD or dirty tree runs nothing", async () => {
  const { dir, sha } = repo();
  const other = "0".repeat(40);
  const r1 = await go({ worktree: dir, sha: other, command: "touch ran" });
  assert.equal(r1.result.verdict, "precondition");
  assert.match(r1.result.reasons[0], /HEAD is/);
  writeFileSync(join(dir, "u.txt"), "x");
  const r2 = await go({ worktree: dir, sha, command: "touch ran" });
  assert.equal(r2.result.verdict, "precondition");
  assert.deepEqual(r2.result.dirty, ["?? u.txt"]);
  assert.equal(existsSync(join(dir, "ran")), false);
  const r3 = await go({ worktree: join(dir, "nope"), sha, command: "true" });
  assert.equal(r3.result.verdict, "precondition");
});

test("short sha stops the run", async () => {
  const { dir } = repo();
  const r = await go({ worktree: dir, sha: "abc123", command: "true" });
  assert.deepEqual(r.log.filter((l) => l.kind === "tags").map((l) => l.tags), [["validation"]]);
  assert.equal(r.stopped.kind, "stop");
  const owned = await go({ worktree: dir, sha: "abc123", command: "true", ownerThread: "owner1" });
  assert.equal(owned.stopped.kind, "stop");
  assert.match(owned.world.wakes[0].text, /^Fix the validation request: true needs a full commit\n\n/);
});

test("reports: a pass is a quiet done note, and a check that did not pass wakes its owner once or reaches the inbox", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "true", label: "lint", ownerThread: "owner1" }, {}, undefined, "run-R");
  assert.deepEqual(r.log.filter((l) => l.kind === "tags").map((l) => l.tags), [["validation", "owner:owner1"]]);
  assert.equal((r.world.threads.owner1 ?? []).length, 0);
  assert.equal(r.world.wakes, undefined, "a pass wakes nobody");
  const n = r.log.find((l) => l.kind === "step" && l.name === "note/report").value;
  assert.equal(n.schema, "t3wf/note");
  assert.equal(n.level, "done");
  assert.equal(n.wake, false);
  assert.equal(n.owner, "owner1");
  assert.match(n.text, /^Validation passed: lint at [0-9a-f]{10}\n\n/);
  assert.equal(n.inbox, false);
  const f = await go({ worktree: dir, sha, command: "exit 4", label: "unit", ownerThread: "owner1" }, {}, undefined, "run-F");
  assert.deepEqual(f.world.wakes.map(({ text, ...w }) => w), [{ workflow: "validate-at-sha", run: "run-F", event: "not-passed", owner: "owner1" }]);
  assert.match(f.world.wakes[0].text, /^Fix the failed validation: unit at [0-9a-f]{10}\n\n[\s\S]*workflow run run-F/);
  assert.equal((f.world.threads.owner1 ?? []).length, 0);
  const fn = f.log.find((l) => l.kind === "step" && l.name === "note/report").value;
  assert.equal(fn.level, "failed");
  assert.ok(fn.text.length < 8000);
  assert.match(fn.text, /^Fix the failed validation: unit at [0-9a-f]{10}\n\n/);
  assert.equal(fn.inbox, false, "the owner thread has the message");
  for (const [extra, inbox] of [[{ invoked: true }, false], [{ invoked: true, ownerThread: "owner1" }, false], [{}, true]]) {
    const other = await go({ worktree: dir, sha, command: "exit 4", label: "unit", ...extra });
    assert.equal(other.log.find((l) => l.name === "note/report").value.inbox, inbox);
    assert.equal(other.world.wakes, undefined);
  }
  for (const answer of ["unavailable", "unconfirmed"]) {
    const world = makeWorld({ threads: { owner1: [] } });
    world.ownerWake = () => answer;
    const lost = await go({ worktree: dir, sha: "0".repeat(40), command: "true", label: "unit", ownerThread: "owner1" }, {}, world);
    assert.equal(lost.result.verdict, "precondition");
    assert.equal(world.wakes.length, 1, "never sent twice");
    assert.equal(lost.log.find((l) => l.name === "note/report").value.inbox, true);
  }
});

// ---- review round 1 ----
test("R1 parse: pnpm-prefixed failed summary, jest 'No tests found', eslint no-config ignore, playwright did not run", () => {
  assert.equal(verdictOf({ exitCode: 0, parsed: parseLog("apps/x test:       Tests  1 failed (1)") }).verdict, "fail");
  assert.equal(verdictOf({ exitCode: 0, parsed: parseLog("x:test:  Tests  1 failed (1)") }).verdict, "fail");
  assert.equal(verdictOf({ exitCode: 0, parsed: parseLog("No tests found, exiting with code 0") }).verdict, "fail");
  assert.equal(verdictOf({ exitCode: 0, parsed: parseLog("  0:0  warning  File ignored because no matching configuration was supplied") }).verdict, "fail");
  assert.deepEqual(parseLog("  2 did not run\n  3 passed (4s)").tests, { passed: 3, failed: 0, skipped: 2, total: 5 });
});
test("R1 masked exit status is refused", () => {
  for (const c of ["pnpm test || true", "check | cat; true", "x; exit 0", "y || :"]) assert.equal(masksExit(c), true, c);
  for (const c of ["pnpm test", "a && b", "a | tee log", "pnpm -r test && true"]) assert.equal(masksExit(c), false, c);
});
test("R1 precondition: a masking command runs nothing", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "touch ran || true" });
  assert.equal(r.result.verdict, "precondition");
  assert.equal(existsSync(join(dir, "ran")), false);
});
test("R1 HEAD moved during the run is a fail", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "git commit -q --allow-empty -m moved" });
  assert.equal(r.result.exitCode, 0);
  assert.equal(r.result.verdict, "fail");
  assert.match(r.result.reasons.join(" "), /HEAD after the run/);
});
test("R1 a replayed step reattaches and never starts the check twice", async () => {
  const { dir, sha } = repo();
  const count = join(HOME, "count-" + Math.random().toString(36).slice(2));
  const payload = { worktree: dir, sha, command: `echo x >> ${count}; echo '  Tests  1 passed (1)'`, label: "replay" };
  const a = await go(payload, {}, undefined, "run-replay");
  const b = await go(payload, {}, undefined, "run-replay");
  assert.equal(readFileSync(count, "utf8"), "x\n");
  assert.equal(a.result.verdict, "pass");
  assert.equal(b.result.verdict, "pass");
});

// ---- review round 2 ----
test("R2 a replay while the check runs reattaches even though the check dirtied the tree", async () => {
  const { dir, sha } = repo();
  const count = join(HOME, "count2-" + Math.random().toString(36).slice(2));
  const payload = { worktree: dir, sha, command: `echo x >> ${count}; touch made.txt; sleep 4; echo '  Tests  1 passed (1)'`, label: "replay2" };
  const a = go(payload, {}, undefined, "run-replay2");
  await new Promise((r) => setTimeout(r, 2500));
  const b = await go(payload, {}, undefined, "run-replay2");
  const ra = await a;
  assert.equal(readFileSync(count, "utf8"), "x\n");
  assert.equal(b.result.verdict, "pass");
  assert.equal(b.result.clean, true);
  assert.equal(b.result.cleanAfter, false);
  assert.equal(ra.result.verdict, "pass");
});
test("R2 a check killed by a signal reports the signal, not a number", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "kill -TERM $$" });
  assert.equal(r.result.exitCode, null);
  assert.equal(r.result.signal, "SIGTERM");
  assert.equal(r.log.some(l=>l.kind==="agent"),false);
  assert.equal(r.result.verdict, "fail");
});
test("R2 a TERM-ignoring check past the threshold is never signalled and finishes its work", async () => {
  const { dir, sha } = repo();
  const marker = join(HOME, "late-" + Math.random().toString(36).slice(2));
  const r = await go({ worktree: dir, sha, command: `trap '' TERM; sleep 4; touch ${marker}`, timeoutMinutes: 0.01 });
  assert.equal(r.result.verdict, "pass");
  assert.equal(r.result.timedOut, false);
  assert.equal(r.result.signal, null);
  assert.equal(existsSync(marker), true);
});

// ---- review round 3 ----
test("R3 a check that would exit 7 on TERM keeps running past the threshold and reports its own exit code", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: `trap 'exit 7' TERM; sleep 3 & wait; exit 3`, timeoutMinutes: 0.01 });
  assert.equal(r.result.timedOut, false);
  assert.equal(r.result.exitCode, 3);
  assert.equal(r.result.verdict, "fail");
  assert.deepEqual(r.result.reasons, ["exit code 3"]);
});
test("R3 a killed supervisor: the step stops the check's group before giving the slot back", async () => {
  const { dir, sha } = repo();
  const marker = join(HOME, "orphan-" + Math.random().toString(36).slice(2));
  const id = "run-orphan-" + Math.random().toString(36).slice(2, 6);
  const jobDir = join(HOME, ".t3", "validate-at-sha", id);
  const pending = go({ worktree: dir, sha, command: `sleep 20; touch ${marker}` }, {}, undefined, id);
  for (let i = 0; i < 1200 && !existsSync(join(jobDir, "pgid")); i++) await new Promise((r) => setTimeout(r, 100));
  const pid = Number(readFileSync(join(jobDir, "pid"), "utf8"));
  const pgid = Number(readFileSync(join(jobDir, "pgid"), "utf8"));
  process.kill(pid, "SIGKILL");
  const r = await pending;
  assert.equal(r.result.verdict, "fail");
  assert.match(r.result.reasons.join(" | "), /supervisor ended without recording an exit code/);
  assert.equal(r.log.some(l=>l.kind==="agent"),false);
  assert.throws(() => process.kill(-pgid, 0));
  await new Promise((res) => setTimeout(res, 500));
  assert.equal(existsSync(marker), false);
});

// ---- review round 4 ----
test("R4 a cancelled run's check is stopped by onEnd, and a new run waits for a recorded check still running", async () => {
  const { dir, sha } = repo();
  const marker = join(HOME, "cancelled-" + Math.random().toString(36).slice(2));
  const idA = "run-cancel-" + Math.random().toString(36).slice(2, 6);
  const jobA = join(HOME, ".t3", "validate-at-sha", idA);
  // run A starts a long check; the test stands in for a cancel by not awaiting it
  const pendingA = go({ worktree: dir, sha, command: `sleep 6; touch ${marker}` }, {}, undefined, idA);
  for (let i = 0; i < 1200 && !existsSync(join(jobA, "pgid")); i++) await new Promise((r) => setTimeout(r, 100));
  // run B gets the pool place (the mock pool lets it in) and must wait for A's check before starting its own
  const t0 = Date.now.call ? performance.now() : 0;
  const b = await go({ worktree: dir, sha, command: "true" }, {}, undefined, "run-after-cancel-" + Math.random().toString(36).slice(2, 6));
  assert.ok(existsSync(join(jobA, "exit.json")), "B started only after A's check had finished");
  assert.equal(b.result.verdict, "pass");
  await pendingA;
  // onEnd for a cancelled run stops a still-running check
  const { validateAtSha } = await import(WF);
  const idC = "run-cancel-c-" + Math.random().toString(36).slice(2, 6);
  const jobC = join(HOME, ".t3", "validate-at-sha", idC);
  const markerC = join(HOME, "cancelled-c-" + Math.random().toString(36).slice(2));
  const pendingC = go({ worktree: dir, sha, command: `sleep 30; touch ${markerC}` }, {}, undefined, idC);
  for (let i = 0; i < 1200 && !existsSync(join(jobC, "pgid")); i++) await new Promise((r) => setTimeout(r, 100));
  const pgid = Number(readFileSync(join(jobC, "pgid"), "utf8"));
  await validateAtSha.opts.onEnd({}, { id: idC, outcome: "cancelled", reason: "test" }).run();
  assert.throws(() => process.kill(-pgid, 0));
  await pendingC;
  assert.equal(existsSync(markerC), false);
});

// ---- review round 5 ----
test("R5 two supervisors never overlap: the second waits on the lock even outside the pool, then checks HEAD under it", async () => {
  const { dir, sha } = repo();
  const log = join(HOME, "overlap-" + Math.random().toString(36).slice(2));
  const cmd = (tag) => `echo start-${tag} >> ${log}; sleep 3; echo end-${tag} >> ${log}`;
  const [a, b] = await Promise.all([
    go({ worktree: dir, sha, command: cmd("a") }, {}, undefined, "run-ov-a-" + Math.random().toString(36).slice(2, 6)),
    go({ worktree: dir, sha, command: cmd("b") }, {}, undefined, "run-ov-b-" + Math.random().toString(36).slice(2, 6)),
  ]);
  const lines = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^start-/);
  assert.equal(lines[1], lines[0].replace("start", "end"));
  assert.equal(a.result.verdict, "pass");
  assert.equal(b.result.verdict, "pass");
});
test("R5 a check that moves HEAD makes the next waiting run a precondition, read under the lock", async () => {
  const { dir, sha } = repo();
  const [a, b] = await Promise.all([
    go({ worktree: dir, sha, command: "sleep 2; git commit -q --allow-empty -m moved" }, {}, undefined, "run-mv-a-" + Math.random().toString(36).slice(2, 6)),
    (async () => { await new Promise((r) => setTimeout(r, 1500)); return go({ worktree: dir, sha, command: "true" }, {}, undefined, "run-mv-b-" + Math.random().toString(36).slice(2, 6)); })(),
  ]);
  assert.equal(a.result.verdict, "fail");
  assert.equal(b.result.verdict, "precondition");
  assert.match(b.result.reasons[0], /HEAD is/);
});

// ---- review round 7 ----
test("R7/R8 the guardian keeps the lock until a killed supervisor's group is drained; a setsid daemon never holds it", async () => {
  const { dir, sha } = repo();
  const probe = `import fcntl,os\nfd=os.open(os.path.join(os.environ["HOME"],".t3","validate-at-sha","lock"),os.O_RDWR)\ntry:\n  fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); print("free")\nexcept BlockingIOError: print("held")`;
  const lock = () => execFileSync("/usr/bin/python3", ["-c", probe], { encoding: "utf8", env: { ...process.env, HOME } }).trim();
  const id = "run-guard-" + Math.random().toString(36).slice(2, 6);
  const jobDir = join(HOME, ".t3", "validate-at-sha", id);
  const pending = go({ worktree: dir, sha, command: `/usr/bin/python3 -c "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('ready', flush=True); time.sleep(12)"` }, {}, undefined, id);
  const logOf = () => { try { return readFileSync(JSON.parse(readFileSync(join(jobDir, "job.json"), "utf8")).logPath, "utf8"); } catch { return ""; } };
  for (let i = 0; i < 1200 && !logOf().includes("ready"); i++) await new Promise((r) => setTimeout(r, 100));
  process.kill(Number(readFileSync(join(jobDir, "pid"), "utf8")), "SIGKILL");
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(lock(), "held");
  const r = await pending;
  assert.equal(r.result.verdict, "fail");
  for (let i = 0; i < 100 && lock() !== "free"; i++) await new Promise((res) => setTimeout(res, 200));
  assert.equal(lock(), "free");
  // a daemon that leaves the group does not keep the lock after its check ends
  const d = await go({ worktree: dir, sha, command: `/usr/bin/python3 -c "import os,time,sys; os.fork() and sys.exit(0); os.setsid(); time.sleep(20)" ; true && echo '  Tests  1 passed (1)'` });
  assert.equal(d.result.verdict, "pass");
  for (let i = 0; i < 50 && lock() !== "free"; i++) await new Promise((res) => setTimeout(res, 200));
  assert.equal(lock(), "free");
});

// ---- review round 10 ----
test("R10 cancelling right after launch, before the supervisor claims, runs nothing and never relaunches", async () => {
  const { dir, sha } = repo();
  const marker = join(HOME, "never-" + Math.random().toString(36).slice(2));
  const id = "run-early-cancel-" + Math.random().toString(36).slice(2, 6);
  const jobDir = join(HOME, ".t3", "validate-at-sha", id);
  const pending = go({ worktree: dir, sha, command: `touch ${marker}` }, {}, undefined, id);
  for (let i = 0; i < 200 && !existsSync(join(jobDir, "job.json")); i++) await new Promise((r) => setTimeout(r, 10));
  const { validateAtSha } = await import(WF);
  await validateAtSha.opts.onEnd({}, { id, outcome: "cancelled", reason: "test" }).run();
  const r = await pending;
  await new Promise((res) => setTimeout(res, 5000));
  assert.equal(existsSync(marker), false);
  assert.notEqual(r.result.verdict, "pass");
  assert.ok((JSON.parse(readFileSync(join(jobDir, "job.json"), "utf8")).launches ?? 0) <= 1);
});

// ---- review round 11 ----
test("R11 a running check is awaited in short poll steps, so a T3 cancel reaches onEnd within one poll", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "sleep 5" });
  const polls = r.log.filter((l) => l.kind === "step" && /^poll-\d+$/.test(l.name));
  assert.ok(polls.length >= 3, `expected several polls, got ${polls.length}`);
  assert.ok(polls.slice(0, -1).every((l) => l.value.ran === null));
  assert.ok(polls.at(-1).value.ran !== null);
  const stamps = statusTrail(r.log);
  assert.deepEqual(stamps.map(s=>s.value.now),["Waiting for a validation slot","Checking the revision","Validation passed"]);
});

// ---- version 15: elapsed time is diagnostic only ----
test("V15 a check with no output and no CPU past the threshold is reported quiet, not stopped", async () => {
  const { dir, sha } = repo();
  // Keep the command in one process. A shell waiting on a child changes
  // the group size at exit, which is real activity in the final sample.
  const r = await go({ worktree: dir, sha, command: "exec /bin/sleep 8.5", timeoutMinutes: 0 });
  assert.equal(r.result.verdict, "pass");
  assert.equal(r.result.exitCode, 0);
  assert.equal(r.result.progress.state, "quiet");
  assert.ok(statusTrail(r.log).some(s=>s.value.now==="No recent validation activity"));
  assert.ok(r.result.progress.longestQuietMinutes >= 0.1, JSON.stringify(r.result.progress));
  assert.equal(r.result.progress.processes, 1);
  assert.ok(r.log.some((l) => l.kind === "title" && /no output or CPU since \d\d:\d\dZ/.test(l.name)), "the title names the quiet stretch");
});
test("V15 a busy check past the threshold stays progressing", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "/usr/bin/perl -e '$e = time + 6; 1 while time < $e'", timeoutMinutes: 0 });
  assert.equal(r.result.verdict, "pass");
  assert.equal(r.result.progress.state, "progressing");
  // Group CPU measures processes still present at that sample. The busy
  // child can exit just before the last sample, leaving only its idle shell.
  const samples = r.log.filter(l => l.kind === "step" && /^poll-\d+$/.test(l.name))
    .map(l => l.value.progress).filter(Boolean).concat(r.result.progress);
  assert.ok(samples.some(p => p.state === "progressing" && p.cpuSeconds > 0.2), JSON.stringify(samples));
  assert.ok(r.result.progress.longestQuietMinutes < 0.1);
  assert.ok(!r.log.some((l) => l.kind === "title" && /no output or CPU/.test(l.name)));
});
test("V15 the report note says the check ran past the threshold without calling it a failure", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "sleep 3", timeoutMinutes: 0, ownerThread: "owner1" });
  assert.equal(r.result.verdict, "pass");
  assert.equal((r.world.threads.owner1 ?? []).length, 0);
  const text = r.log.find((l) => l.kind === "step" && l.name === "note/report").value.text;
  assert.match(text, /past the 0 min diagnostic threshold \(not a failure\)/);
});
test("V15 processes left in the group after the shell exits are stopped once the grace passes; the result stands", async () => {
  const { dir, sha } = repo();
  const marker = join(HOME, "leftover-" + Math.random().toString(36).slice(2));
  const id = "run-leftover-" + Math.random().toString(36).slice(2);
  const t0 = performance.now();
  // A killed sleep must never be treated as a completed timer by the subshell.
  const r = await go({ worktree: dir, sha, command: `(sleep 30 && touch ${marker}) & echo '  Tests  2 passed (2)'` }, {}, undefined, id);
  assert.equal(r.result.verdict, "pass");
  assert.equal(r.result.exitCode, 0);
  assert.equal(r.result.leftoversStopped, true);
  assert.ok(performance.now() - t0 < 20_000);
  await new Promise((res) => setTimeout(res, 500));
  assert.equal(existsSync(marker), false);
  const pgid = Number(readFileSync(join(HOME, ".t3", "validate-at-sha", id, "pgid"), "utf8"));
  assert.ok(Number.isInteger(pgid) && pgid > 1);
  assert.throws(() => process.kill(-pgid, 0), { code: "ESRCH" });
});
test("V15 an explicit cancel still stops a check that is past its threshold", async () => {
  const { dir, sha } = repo();
  const marker = join(HOME, "cancel-past-" + Math.random().toString(36).slice(2));
  const id = "run-cancel-past-" + Math.random().toString(36).slice(2, 6);
  const jobDir = join(HOME, ".t3", "validate-at-sha", id);
  const pending = go({ worktree: dir, sha, command: `sleep 30; touch ${marker}`, timeoutMinutes: 0 }, {}, undefined, id);
  for (let i = 0; i < 1200 && !existsSync(join(jobDir, "progress.json")); i++) await new Promise((r) => setTimeout(r, 100));
  const pgid = Number(readFileSync(join(jobDir, "pgid"), "utf8"));
  assert.doesNotThrow(() => process.kill(-pgid, 0));
  const { validateAtSha } = await import(WF);
  await validateAtSha.opts.onEnd({}, { id, outcome: "cancelled", reason: "test" }).run();
  assert.throws(() => process.kill(-pgid, 0));
  const r = await pending;
  assert.notEqual(r.result.verdict, "pass");
  await new Promise((res) => setTimeout(res, 500));
  assert.equal(existsSync(marker), false);
});
test("V15 the triage agent has no time limit", async () => {
  const { dir, sha } = repo();
  const r = await go({ worktree: dir, sha, command: "exit 2" });
  const a = r.log.find((l) => l.kind === "agent" && l.name === "triage");
  assert.ok(a);
  assert.equal(a.timeout, undefined);
  // It may start for half an hour. After that the result goes out without it.
  assert.equal(a.notAfter, r.log.find((l) => l.name === "triage-deadline").value);
  assert.ok(a.notAfter >= 1_800_000_000_000 + 30 * 60_000);
  assert.equal(a.project, join(HOME, ".t3", "scratch"));
  assert.equal(a.model.instanceId, "claudeAgent");
});
test("V15 a legacy exit.json with timedOut still fails (verdictOf)", () => {
  const v = verdictOf({ exitCode: null, timedOut: true, parsed: parseLog("") , sha: "x", headAfter: "x" });
  assert.equal(v.verdict, "fail");
});
test("V15 a check survives more than threshold + the old 30 s kill grace and is never signalled", async () => {
  const { dir, sha } = repo();
  const marker = join(HOME, "survive-" + Math.random().toString(36).slice(2));
  const id = "run-survive-" + Math.random().toString(36).slice(2, 6);
  const jobDir = join(HOME, ".t3", "validate-at-sha", id);
  const r = await go({ worktree: dir, sha, command: `sleep 36; touch ${marker}; echo '  Tests  1 passed (1)'`, timeoutMinutes: 0.01 }, {}, undefined, id);
  assert.equal(r.result.verdict, "pass");
  assert.equal(r.result.signal, null);
  assert.equal(r.result.exitCode, 0);
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(join(jobDir, "term-sent")), false);
  assert.equal(existsSync(join(jobDir, "kill-at")), false);
  assert.ok(r.result.progress.elapsedMinutes >= 0.6);
});

test("host restart after claim leaves an inconclusive check without another command or triage", async () => {
  const { mkdirSync } = await import("node:fs");
  const { dir, sha } = repo();
  const id = "run-past-boot";
  const jobDir = join(HOME,".t3","validate-at-sha",id);
  const marker = join(HOME,"ran-again");
  mkdirSync(jobDir,{recursive:true});
  writeFileSync(join(jobDir,"claim"),"");
  writeFileSync(join(jobDir,"log"),"interrupted output");
  writeFileSync(join(jobDir,"job.json"),JSON.stringify({boot:"another-boot",logPath:join(jobDir,"log"),supervisorPid:99999999}));
  writeFileSync(join(jobDir,"pid"),"99999999");
  const r = await go({worktree:dir,sha,command:"touch "+marker}, {}, undefined, id);
  assert.equal(r.error,null);
  assert.equal(r.result.verdict,"precondition");
  assert.match(r.result.reasons.join(" "),/host restart/);
  assert.equal(r.result.logPath,join(jobDir,"log"));
  assert.equal(existsSync(marker),false);
  assert.equal(r.log.some(x=>x.kind==="agent"),false);
});

test("host restart before the launch handshake may start the requested command once", async () => {
  const { mkdirSync } = await import("node:fs");
  const { dir, sha } = repo();
  const id = "run-past-boot-ready";
  const jobDir = join(HOME,".t3","validate-at-sha",id);
  const marker = join(HOME,"count-after-boot");
  mkdirSync(jobDir,{recursive:true});
  writeFileSync(join(jobDir,"job.json"),JSON.stringify({boot:"another-boot",logPath:join(jobDir,"log"),supervisorPid:99999999}));
  const payload = {worktree:dir,sha,command:"echo ran >> "+marker};
  for (let n=0;n<2;n++) {
    const r=await go(payload,{},undefined,id);
    assert.equal(r.error,null);
    assert.equal(r.result.verdict,"pass");
  }
  assert.equal(readFileSync(marker,"utf8"),"ran\n");
});

test("a transport-only exit never starts an agent to diagnose the network or reruns a command",async()=>{
  const { dir, sha } = repo();
  const marker = join(HOME,"count-net");
  const r=await go({worktree:dir,sha,command:"echo once >> "+marker+"; echo 'fatal: Could not resolve host: example.invalid'; exit 128"});
  assert.equal(r.error,null);
  assert.equal(r.result.verdict,"precondition");
  assert.match(r.result.reasons.join(" "),/connection/);
  assert.equal(readFileSync(marker,"utf8"),"once\n");
  assert.equal(r.log.some(x=>x.kind==="agent"),false);
});

test("only a final transport diagnostic can override a recorded nonzero validation exit",async()=>{
  const { dir, sha }=repo();
  for(const [log,verdict] of [
    ["AssertionError: connection refused\nFAILED (failures=1)","fail"],
    ["AssertionError: connection refused","fail"],
    ["Remote caching disabled\ngetaddrinfo ENOTFOUND example.invalid","precondition"],
    ["Remote caching disabled\nnpm ERR! code ENOTFOUND","precondition"],
    ["npm error code ECONNREFUSED\nnpm error syscall connect\nnpm error errno ECONNREFUSED\nnpm error FetchError: request to http://127.0.0.1:1/pkg failed, reason: connect ECONNREFUSED 127.0.0.1:1\nnpm error If you are behind a proxy, check the proxy config.\nnpm error A complete log of this run can be found in: /tmp/debug-0.log","precondition"],
    ["Tests: 1 failed, 4 passed, 5 total\nfatal: Could not resolve host: example.invalid","fail"],
  ]) {
    const r=await go({worktree:dir,sha,command:"printf '%s\\n' '"+log+"'; exit 1"});
    assert.equal(r.error,null);
    assert.equal(r.result.verdict,verdict,log);
    assert.equal(r.result.exitCode,1);
    assert.ok(existsSync(r.result.logPath));
    assert.equal(r.log.some(l=>l.kind==="agent"),verdict==="fail",log);
  }
});
