// Scenario tests: conversation-watch and await-release run against a mock T3 runtime and mock CLIs (test/support/mock.mjs).
// Each test names the review finding it covers: F1..F10 are the round-1 findings, R2-1..R2-6 the round-2 ones.
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { install, makeWorld, routeExec, runWorkflow, wake, manual, names, similarRefusal } from "./support/mock.mjs";
import { statusTrail } from "./support/status.mjs";

// Temporary Reports storage also isolates the large window-drain and replay fixtures.
const initialHome = process.env.T3CODE_HOME;
const reportHome = mkdtempSync(join(tmpdir(), "watch-reports-"));
process.env.T3CODE_HOME = reportHome;
after(() => {
  if (initialHome === undefined) delete process.env.T3CODE_HOME;
  else process.env.T3CODE_HOME = initialHome;
  rmSync(reportHome, {recursive:true,force:true});
});
install();
T3.subject = () => Effect.succeed(undefined);
const agentOptions = [];
{
  const agent = T3.agent;
  T3.agent = Object.assign((n, o) => (agentOptions.push(o), agent(n, o)), { try: (n, o) => (agentOptions.push(o), agent.try(n, o)) });
}
T3.step.try = (name, opts, eff) => ({
  run: async () => {
    try {
      const v = await T3.step(name, opts, eff).run();
      return { outcome: "done", value: v };
    } catch (e) {
      globalThis.__LOG.push({ kind: "step", name, failed: String(e.message) });
      return { outcome: "failed", reason: String(e.message) };
    }
  },
  [Symbol.iterator]: function* () { return yield this; },
});
const CW = new URL("../conversation-watch-v2.ts", import.meta.url).href;
const AR = new URL("../await-release-v2.ts", import.meta.url).href;
const at = (iso) => Date.parse(iso);
const HOURS = { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00", timeZone: "Europe/Prague" };
const SLACK = { connector: "slack", selection: "https://x.slack.com/archives/D1/p1", intent: "i", ownerThread: "owner1" };
const { ownerThread: _owner, ...SOLO } = SLACK; // an ownerless watch summarises each batch with one agent
const eventsIn = (brief) => JSON.parse(brief.split("New events:\n```json\n").at(-1).split("\n```")[0]);
const classifyAll = (brief) => ({ matches: eventsIn(brief).map((e) =>
  ({ topic: "T1", event: e.event, summary: "update " + e.summary, uncertain: false })) });
const runNotes = new WeakMap();
// Every scenario must reach each wait with a current status, repeat nothing, and leave no controls on an ended run.
const checkStatus = (result) => {
  const trail = statusTrail(result.log);
  assert.ok(trail.length, "no status was recorded");
  for (const { value } of trail) if (value.watch) {
    assert.match(value.watch.channel, /^wake-run-/);
    assert.equal(value.watch.controls, value.state !== "done");
    assert.equal(value.watch.monitorOnly, true);
  }
  if (!result.error) assert.equal(trail.at(-1).value.state, "done", "the run ended with a live status");
  return trail.map((s) => s.value);
};
const run = async (mod, exp, payload, scenario, world, runId = "run-A") => {
  routeExec(world);
  world.classify ??= classifyAll;
  if (mod.startsWith(CW) && !payload.ownerThread) {
    const value = scenario.agentValue;
    scenario.agentValue = (name, opts, n) => value?.(name, opts, n) ?? classifyAll(opts.brief);
  }
  const result = await runWorkflow(mod, exp, payload, scenario, runId);
  runNotes.set(world, result.log.filter(l => l.value?.schema === "t3wf/note").map(l => l.value));
  assert.equal(world.sendCount, 0, "never use the thread CLI to send messages");
  checkStatus(result);
  return result;
};
const tagSets = (r) => r.log.filter((l) => l.kind === "tags").map((l) => l.tags);
const reports = (world, owner = "owner1") => (runNotes.get(world) ?? []).filter(n => n.owner === owner &&
  /^(?:deliver-|final-deliver|topic-deliver-|release$|heads-up-|retire-note)/.test(n.slug));
const reportTexts = (world, owner) => reports(world, owner).map(n => n.text);
const legacy = (ids) => ids.map((id) => ({ id, connector: "slack", subject: "slack:legacy", wakeTarget: { harness: "t3", sessionId: "x" }, state: { _tag: "Active" } }));
const sc = (t0, wakes, extra = {}) => ({ now: t0, wakes: wakes.map(([ms, w]) => ({ at: t0 + ms, wake: w })), ...extra });

// ---------- conversation-watch ----------

test("an ownerless watch keeps the single canonical tag step", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ subjectOf: () => "slack:abc123" });
  const r = await run(CW, "conversationWatchV44", { ...SOLO, until: new Date(t0 + 1000).toISOString() }, sc(t0, []), world);
  assert.equal(r.error, null);
  assert.equal(r.opts.version, 44);
  assert.deepEqual(tagSets(r), [["conversation-watch", "slack", "conv:slack:abc123"]]);
  assert.ok(r.log.findIndex((l) => l.name === "subscribe") < r.log.findIndex((l) => l.kind === "tags"));
});

test("F7 wakes buffered overnight are summarised once, in one batch", async () => {
  const t0 = at("2026-12-07T05:00:00Z"); // Mon 06:00 Prague, window opens 09:00
  for (const [payload, owner] of [[SLACK, "owner1"], [SOLO, null]]) {
    const world = makeWorld({ threads: { owner1: [] } });
    const r = await run(CW, "conversationWatchV44", { ...payload, hours: HOURS, until: new Date(t0 + 24 * 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new")], [30 * 60e3, wake(2, "message.new")], [2 * 3600e3, wake(3, "message.new")]]), world);
    assert.equal(r.error, null);
    assert.deepEqual(r.log.filter((l) => l.kind === "agent").map((l) => l.eventNumbersInBrief), [[1, 2, 3]]);
    assert.equal(reports(world, owner).length, 1);
    assert.ok(names(r, "sleep").some((n) => n.startsWith("window-")));
  }
});

test("a request goes to its owner once without starting a question or reminder", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const payload of [SLACK, SOLO]) {
    const world = makeWorld();
    const result = await run(CW, "conversationWatchV44", { ...payload, until: new Date(t0 + 2 * 86400e3).toISOString() },
      sc(t0, [[1, wake(1, "message.new", { summary: "Casey asks you to review the change" })]]), world);
    assert.equal(result.error, null);
    assert.deepEqual(names(result, "ask"), []);
    assert.deepEqual(names(result, "start"), []);
    assert.equal(result.log.some(l => l.name.startsWith("remind-")), false);
    assert.equal(world.deliveries?.length ?? 0, payload.ownerThread ? 1 : 0);
    assert.match(reportTexts(world, payload.ownerThread ?? null)[0], /Casey asks/);
    assert.equal(names(result, "agent").length, 1);
  }
});

test("F6 Slack: deadline summarises only buffered events", async () => {
  const t0 = at("2026-12-07T05:00:00Z"); // window closed; the run ends at 07:00 before it opens
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV44", { ...SOLO, hours: HOURS, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new")]]), world);
  assert.deepEqual(r.stopped, { kind: "stop", reason: "until passed" });
  const final = r.log.find((l) => l.name === "pending-events");
  assert.ok(final, "buffered events delivered");
  assert.equal(final.notAfter, Date.parse(final.t) + 30 * 60_000, "the last batch may be sorted after the end of the watch");
  assert.match(final.brief, /"number": 1/);
  assert.doesNotMatch(final.brief, /check for messages since/);
  assert.equal(reports(world, null).filter(n => n.slug === "final-deliver").length, 1);
});

test("F6 quiet deadlines never launch readers", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const connector of ["slack", "teams"]) for (const payload of [SLACK, SOLO]) {
    const world = makeWorld({ threads: { owner1: [] } });
    const r = await run(CW, "conversationWatchV44", { ...payload, connector, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, []), world);
    assert.equal(r.error, null);
    assert.equal(r.stopped.reason, "until passed");
    assert.deepEqual(names(r, "agent"), []);
  }
});

test("F6 Slack: the wake limit ends without a reader", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV44", SLACK, sc(t0, []), world);
  assert.deepEqual(r.stopped, { kind: "stop", reason: "wake limit" });
  assert.deepEqual(names(r, "agent"), []);
  const [note, ...more] = inboxNotes(r);
  assert.deepEqual([note.slug, more], ["wake-limit-0", []]);
  assert.match(note.text, /^Restart the watch, it reached its limit: .+\n\n/);
});

test("F9 Teams: one guarded read-only turn with bounded context, no final check", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(
    CW,
    "conversationWatchV44",
    { ...SOLO, connector: "teams", selection: "scope-teams1", until: new Date(t0 + 3600e3).toISOString() },
    sc(t0, [[1, wake(1, "message.reply")]]),
    world,
  );
  const brief = r.log.find((l) => l.name === "summary-2").brief;
  assert.match(brief, /Use only supplied excerpts, plus the lookups/);
  assert.doesNotMatch(brief, /Microsoft 365|M365|connector for Teams/i);
  assert.deepEqual(names(r, "agent"), ["summary-2"]);
  const delivered = reports(world, null).find(n => n.slug === "deliver-2").text;
  assert.match(delivered, /message.reply1/);
  assert.doesNotMatch(delivered, /full message text was not read/);
});

test("F10 a hand-sent wake never retires a legacy subscription, a real one does and the cancellation is read back", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const payload = { ...SLACK, replaces: ["sub_legacy"], until: new Date(t0 + 3 * 3600e3).toISOString() };
  const w1 = makeWorld({ threads: { owner1: [] } });
  w1.subs.push(...legacy(["sub_legacy"]));
  const r1 = await run(CW, "conversationWatchV44", payload, sc(t0, [[1, manual(1, "message.new")]]), w1);
  assert.deepEqual(names(r1, "agent"), []);
  assert.deepEqual(w1.deliveries ?? [], []);
  assert.deepEqual(reports(w1), []);
  assert.equal(names(r1, "step").filter((n) => n.startsWith("retire-legacy")).length, 0);
  assert.ok(!w1.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));

  const w2 = makeWorld({ threads: { owner1: [] } });
  w2.subs.push(...legacy(["sub_legacy"]));
  const r2 = await run(CW, "conversationWatchV44", payload, sc(t0, [[1, wake(1, "message.new")]]), w2);
  const step = r2.log.find((l) => l.kind === "step" && l.name === "retire-legacy-1");
  assert.deepEqual(step.value, [{ id: "sub_legacy", state: "Cancelled", cancelled: true, note: "" }]);
  const order = w2.calls.filter((c) => /exangelos (show|retarget|cancel) sub_legacy/.test(c)).map((c) => c.split(" ")[1]);
  assert.deepEqual(order, ["show", "retarget", "show", "cancel", "show"]);
  const deliverAt = r2.log.findIndex(l => l.name === "note/topic-deliver-2-0");
  assert.ok(deliverAt >= 0 && deliverAt < r2.log.indexOf(step));
});

test("F10 the start notice alone never retires; nor does a real wake the agent judged not worth reporting", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  world.subs.push(...legacy(["sub_legacy"]));
  world.classify = () => ({ verified: false, matches: [] });
  const r = await run(
    CW,
    "conversationWatchV44",
    { ...SLACK, replaces: ["sub_legacy"], until: new Date(t0 + 3600e3).toISOString() },
    sc(t0, [[1, wake(1, "message.new")]]),
    world,
  );
  assert.equal(r.error, null);
  assert.equal(names(r, "agent").length, 1);
  assert.equal(names(r, "step").filter((n) => n.startsWith("retire-legacy")).length, 0);
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));
});

test("conversation notes neither read nor wake the owner", async () => {
  const now = at("2026-12-07T10:00:00Z");
  const world = makeWorld();
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(now + 3600000).toISOString() }, sc(now, [[1, wake(1, "message.new")]]), world);
  assert.equal(r.error, null);
  const note = r.log.find(l => l.name === "note/topic-deliver-2-0").value;
  assert.equal(note.owner, "owner1");
  assert.equal(note.wake, false);
  assert.equal(note.inbox, false);
  assert.ok(!world.calls.some(c => c.startsWith("t3 thread ")));
});

// Exangelos refuses only beside a subscription with the same wake target, and a new watch has none. So sub_0 has none either when it
// is in the way, and gets one right after the refusal, before the new run looks at it.
const refusedBeside = (target, options = {}) => {
  const world = makeWorld({ threads: { owner1: [] }, ...options });
  const sub = { id: "sub_0", connector: "slack", subject: "slack:abc123", wakeTarget: null, state: { _tag: "Active" } };
  world.subs.push(sub);
  world.refuseSubscribe = () => {
    if (sub.wakeTarget) return null;
    world.exec("exangelos", ["retarget", sub.id, "--target", target]);
    return similarRefusal(sub.id);
  };
  return world;
};
const RUN_A = "t3-workflow:run-A/conversation-watch/wake-run-A";

test("F8 Exangelos refusing a near-duplicate that another live run owns: this run skips and has nothing to cancel", async () => {
  const world = refusedBeside(RUN_A, { runStatus: { "run-A": "running" } });
  const r = await run(CW, "conversationWatchV44", SLACK, sc(at("2026-12-07T10:00:00Z"), []), world, "run-B");
  assert.equal(r.stopped.kind, "skip");
  assert.match(r.stopped.reason, /run run-A already watches/);
  assert.deepEqual(tagSets(r), [["conversation-watch", "slack", "owner:owner1"]]);
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel")));
  assert.equal(world.sendCount, 0);
});

test("F8 when the state of that run can't be read, the new run does not give way", async () => {
  const world = refusedBeside(RUN_A, { runShowError: "the server is busy" });
  const r = await run(CW, "conversationWatchV44", SLACK, sc(at("2026-12-07T10:00:00Z"), []), world, "run-B");
  assert.match(r.error, /cannot read run run-A/);
});

test("F8 a refusal naming some other subscription (a legacy watch not in `replaces`) is an error, not a skip", async () => {
  const world = refusedBeside("t3:thread-1");
  const r = await run(CW, "conversationWatchV44", SLACK, sc(at("2026-12-07T10:00:00Z"), []), world, "run-B");
  assert.match(r.error, /exangelos subscribe .* failed: .*sub_0/);
});

test("F8 identity is the canonical subject: a link run and a scope-id run for one conversation are one", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123", runStatus: { "run-A": "running" } }); // link and scope id resolve alike
  world.subs.push({ id: "sub_0", connector: "slack", subject: "slack:abc123", wakeTarget: { harness: "t3-workflow", sessionId: "run-A/conversation-watch/wake-run-A" }, state: { _tag: "Active" } });
  const store = new Map([["conversation-watch/lease/slack:abc123", { runId: "run-A" }]]); // run-A holds the conversation
  const r = await run(CW, "conversationWatchV44", { ...SLACK, selection: "scope-abc123" }, sc(t0, [], { store }), world, "run-B");
  assert.deepEqual(r.stopped, { kind: "skip", reason: "run run-A already watches slack:abc123" });
  assert.ok(world.calls.includes("t3 workflow show run-A --json"), "the holder is looked up by id");
  assert.deepEqual(store.get("conversation-watch/lease/slack:abc123"), { runId: "run-A" }, "the winner keeps its lease");
  assert.deepEqual(tagSets(r), [
    ["conversation-watch", "slack", "owner:owner1"],
    ["conversation-watch", "slack", "conv:slack:abc123", "owner:owner1"],
  ]);
  // the loser cancels only its own subscription
  assert.ok(world.calls.some((c) => c.startsWith("exangelos cancel sub_1")));
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel sub_0")));
  assert.equal(world.sendCount, 0, "the skipped run announced nothing");
});

test("F8 the subject is read from the subscription list when subscribe prints only an id", async () => {
  const world = makeWorld({ threads: { owner1: [] }, subscribeOutputHasSubject: false, subjectOf: () => "slack:fromlist" });
  const r = await run(CW, "conversationWatchV44", SLACK, sc(at("2026-12-07T10:00:00Z"), [], { until: new Date(at("2026-12-07T10:00:00Z") + 1000).toISOString() }), world);
  assert.deepEqual(tagSets(r).at(-1), ["conversation-watch", "slack", "conv:slack:fromlist", "owner:owner1"]);
});

// ---------- await-release ----------

const FIX = "abcdef1234567890abcdef1234567890abcdef12";
const THEN = { ownerThread: "owner1", brief: "go ahead" };
const REAL = (n, type, payload, link = "L") => wake(n, type, { payload, link });
const subscribeArgs = (world) => world.calls.find((c) => c.startsWith("exangelos subscribe"));

test("F3 jira + sha: only release.found completes; a fixVersions change does not", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const fv = { payload: { fieldId: "fixVersions", field: "Fix Version", from: null, fromString: null, to: "10001", toString: "42.70.0" } };
  const r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", sha: FIX, intent: "i", then: THEN, until: new Date(t0 + 4 * 3600e3).toISOString() }, sc(t0, [[1, wake(1, "field.changed", fv)], [2, wake(2, "release.found", { payload: { tag: "v42.70.0", url: "U", sha: FIX, repo: "o/r" }, link: "U" })]]), world);
  assert.equal(r.result.version, "v42.70.0");
  assert.match(subscribeArgs(world), /release\.found,github\.unavailable/);
  assert.deepEqual(tagSets(r), [["await-release", "jira", "ABC-1", "owner:owner1"]]);
  assert.ok(reportTexts(world).some((t) => t.includes("shipped in v42.70.0")));
});

test("F3 jira without sha needs repo, and without a release the run keeps waiting", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  let world = makeWorld({ threads: { owner1: [] } });
  const bad = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", intent: "i", then: THEN }, sc(t0, []), world);
  assert.match(bad.error, /kind jira without sha needs `repo`/);
  assert.equal(world.calls.filter((c) => c.startsWith("exangelos subscribe")).length, 0);

  world = makeWorld({ threads: { owner1: [] }, gh: () => "" }); // no release, no tag
  const fv = (to) => ({ payload: { fieldId: "fixVersions", field: "Fix Version", to: to ? "1" : null, toString: to } });
  const r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 5 * 3600e3).toISOString() }, sc(t0, [[1, wake(1, "field.changed", fv("Kit 42.70.0"))], [2, wake(2, "field.changed", fv(null))]]), world);
  assert.deepEqual(r.stopped, { kind: "stop", reason: "until passed without a release" });
  assert.equal(r.result, undefined);
  const notes = reportTexts(world);
  assert.ok(notes.some((t) => /plans 42\.70\.0 \(fixVersions\)\. That is not a release yet/.test(t)));
  assert.ok(!notes.some((t) => t.includes("shipped in")));
  assert.ok(names(r, "step").filter((n) => n.startsWith("poll-")).length >= 3, "re-checks the repo every hour while a version is planned");
});

test("F3 jira without sha completes once the repo publishes the planned version (found by the hourly check)", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  let polls = 0;
  const world = makeWorld({
    threads: { owner1: [] },
    gh: (args) => {
      if (String(args[1]).includes("releases?per_page")) return ++polls >= 3 ? "v42.69.0\nv42.70.0\n" : "v42.69.0\n";
      return "";
    },
  });
  const fv = { payload: { fieldId: "fixVersions", field: "Fix Version", to: "1", toString: "42.70.0" } };
  world.subs.push(...legacy(["sub_old"]));
  const r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, replaces: ["sub_old"] }, sc(t0, [[1, wake(1, "field.changed", fv)]]), world);
  assert.equal(r.result.version, "v42.70.0");
  assert.equal(r.result.real, true);
  assert.match(r.result.event, /Jira planned 42\.70\.0; o\/r has it as a release/);
  assert.ok(reportTexts(world).some((t) => t.includes("shipped in v42.70.0")));
});

test("F3 version names come from toString: a bare id in `to` is not a version", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const noName = { payload: { fieldId: "fixVersions", field: "Fix Version", to: "10001", toString: null } };
  const r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "field.changed", noName)]]), world);
  assert.ok(!reportTexts(world).some((t) => t.includes("plans")));
  assert.equal(r.result, undefined);
});

test("F4 branch globs: a branch head must contain the fix sha", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const compare = { "release/1.45": "behind", "release/1.46": "ahead" };
  const world = makeWorld({ threads: { owner1: [] }, gh: (args) => compare[decodeURIComponent(String(args[1]).split("/compare/")[1].split("...")[0])] + "\n" });
  const r = await run(
    AR,
    "awaitReleaseV27",
    { kind: "repo", repo: "o/r", branches: ["release/1.4*"], sha: FIX, intent: "i", then: THEN },
    sc(t0, [[1, wake(1, "branch.created", { payload: { name: "release/1.46", sha: "1" } })], [2, wake(2, "branch.moved", { payload: { name: "release/1.45", sha: "2", previous: "1" } })]]),
    world,
  );
  const args = subscribeArgs(world);
  assert.match(args, /branches=\["release\/1\.4\*"\]/);
  assert.match(args, /--types branch\.created,branch\.moved/);
  assert.doesNotMatch(args, /tags=/);
  assert.equal(r.result.version, "release/1.45");
  assert.deepEqual(names(r, "step").filter((n) => n.startsWith("contains-")), ["contains-1-0", "contains-2-0"]);
});

test("F4 repo + sha without a pattern watches every tag and release and checks containment", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, gh: (args) => (String(args[1]).includes("/compare/") ? (String(args[1]).includes("compare/v1.0.0...") ? "ahead\n" : "identical\n") : "") });
  const r = await run(
    AR,
    "awaitReleaseV27",
    { kind: "repo", repo: "o/r", sha: FIX, intent: "i", then: THEN },
    sc(t0, [[1, wake(1, "tag.created", { payload: { name: "v1.0.0", sha: "1" } })], [2, wake(2, "release.published", { payload: { id: 7, tag: "v1.1.0", name: "v1.1.0", prerelease: false, url: "U" } })]]),
    world,
  );
  assert.match(subscribeArgs(world), /tags=\["\*"\] releases=\["\*"\] --types tag\.created,release\.published/);
  assert.equal(r.result.version, "v1.1.0");
});

test("F4 a pattern without a sha completes on the first matching tag, as before", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(AR, "awaitReleaseV27", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN }, sc(t0, [[1, wake(1, "tag.created", { payload: { name: "v1.2.3", sha: "1" } })]]), world);
  assert.equal(r.result.version, "v1.2.3");
  assert.match(subscribeArgs(world), /tags=\["v1\.\*"\] releases=\["v1\.\*"\]/);
});

test("F5 an ownerless handoff stores a note and never starts a worktree", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const base = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i" };
  for (const project of [undefined, "proj-id", "/tmp/not-a-repo", "/repo"]) {
    const world = makeWorld();
    const r = await run(AR, "awaitReleaseV27", { ...base, then: { brief: "b", project } },
      sc(t0, [[1, wake(1, "tag.created", { payload: { name: "v1.2.3", sha: "1" } })]]), world);
    assert.equal(r.error, null);
    assert.deepEqual(names(r, "agent"), []);
    const note = r.log.find(l => l.name === "note/release-follow-up").value;
    assert.equal(note.wake, false);
    assert.match(note.text, /^Manual follow-up[\s\S]*\n\nb$/);
  }
});

test("F10 await-release retires a legacy subscription only for a real event", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const payload = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN, replaces: ["sub_legacy"] };
  const ev = { payload: { name: "v1.2.3", sha: "1" } };
  const w1 = makeWorld({ threads: { owner1: [] }, gh: () => "refs/tags/v1.2.3\n" }); // GitHub confirms the hand-sent tag
  w1.subs.push(...legacy(["sub_legacy"]));
  const r1 = await run(AR, "awaitReleaseV27", payload, sc(t0, [[1, manual(1, "tag.created", ev)]]), w1);
  assert.equal(r1.result.real, false);
  assert.ok(!w1.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));
  assert.ok(reports(w1).some(n => n.slug === "release"), "delivered, but not retired");

  const w2 = makeWorld({ threads: { owner1: [] } });
  w2.subs.push(...legacy(["sub_legacy"]));
  const r2 = await run(AR, "awaitReleaseV27", payload, sc(t0, [[1, wake(1, "tag.created", ev)]]), w2);
  assert.equal(r2.result.real, true);
  assert.deepEqual(r2.log.find((l) => l.name === "retire-legacy").value, [{ id: "sub_legacy", state: "Cancelled", cancelled: true, note: "" }]);
});

test("a notice wake (paused, failing, ...) is neither processed nor acknowledged", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const notice = { ...wake(1, "tag.created", {}), reason: "Paused" }; // bare pending line, no payload
  const r = await run(AR, "awaitReleaseV27", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, notice]]), world);
  assert.equal(r.result, undefined);
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos ack")));
});

// ---------- review round 2 ----------

test("R2-1 jira + sha: a hand-sent release.found never completes, whatever GitHub says; the connector's own event does", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const base = { kind: "jira", jira: "ABC-1", repo: "o/r", sha: FIX, intent: "i", then: THEN, replaces: ["sub_legacy"], until: new Date(t0 + 4 * 3600e3).toISOString() };
  const claim = { payload: { tag: "v1.2.3", sha: FIX, repo: "o/r" } };
  // a hand-sent claim, even one GitHub would confirm: ignored, nothing delivered, nothing retired
  const startReads = (world) => world.calls.filter((c) => c.startsWith("gh ") && !/\/(releases\?|deployments\?)/.test(c));
  let world = makeWorld({ threads: { owner1: [] }, gh: (args) => (String(args[1]).includes("/compare/") ? "behind\n" : "") });
  world.subs.push(...legacy(["sub_legacy"]));
  let r = await run(AR, "awaitReleaseV27", base, sc(t0, [[1, manual(1, "release.found", claim)]]), world);
  assert.equal(r.result, undefined, "not completed");
  assert.deepEqual(r.stopped, { kind: "stop", reason: "until passed without a release" });
  assert.ok(!reportTexts(world).some((t) => t.includes("shipped in")), "no shipped handoff");
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")), "nothing retired");
  assert.deepEqual(startReads(world), [], "GitHub is not consulted for a hand-sent claim, only for the start check");
  // the same event from the connector completes, with no extra GitHub call, and retires the legacy subscription
  world = makeWorld({ threads: { owner1: [] } });
  world.subs.push(...legacy(["sub_legacy"]));
  r = await run(AR, "awaitReleaseV27", base, sc(t0, [[1, wake(1, "release.found", claim)]]), world);
  assert.equal(r.result.version, "v1.2.3");
  assert.equal(r.result.real, true);
  assert.deepEqual(startReads(world), []);
  assert.ok(world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));
  // a hand-sent event does not hide the real one that follows it
  world = makeWorld({ threads: { owner1: [] } });
  r = await run(AR, "awaitReleaseV27", { ...base, replaces: undefined }, sc(t0, [[1, manual(1, "release.found", claim)], [2, wake(1, "release.found", claim)]]), world);
  assert.equal(r.result.real, true);
});

test("R2-1 repo without sha: a hand-sent tag or branch event counts only when the ref exists", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const until = new Date(t0 + 3600e3).toISOString();
  let world = makeWorld({ threads: { owner1: [] }, gh: () => "" });
  let r = await run(AR, "awaitReleaseV27", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN, until }, sc(t0, [[1, manual(1, "tag.created", { payload: { name: "v1.2.3", sha: "1" } })]]), world);
  assert.equal(r.result, undefined);
  world = makeWorld({ threads: { owner1: [] }, gh: () => "refs/heads/release/1.45\n" });
  r = await run(AR, "awaitReleaseV27", { kind: "repo", repo: "o/r", branches: ["release/*"], intent: "i", then: THEN, until }, sc(t0, [[1, manual(1, "branch.created", { payload: { name: "release/1.45", sha: "1" } })]]), world);
  assert.equal(r.result.version, "release/1.45");
  assert.ok(world.calls.some((c) => c.includes("matching-refs/heads/release/1.45")));
});

test("R2-2 jira without sha: a version Jira withdrew or replaced is not announced as shipped", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const fv = (from, to) => ({ payload: { fieldId: "fixVersions", field: "Fix Version", from: null, fromString: from, to: null, toString: to } });
  // the release is published half an hour after the first events: the plan is already withdrawn by then
  const release = (names) => (args) => (String(args[1]).includes("releases?per_page") && Date.now() >= t0 + 30 * 60e3 ? names : "");
  const go = async (events, published) => {
    const world = makeWorld({ threads: { owner1: [] }, gh: release(published) });
    const r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 5 * 3600e3).toISOString() }, sc(t0, events.map((e, i) => [i + 1, wake(i + 1, "field.changed", e)])), world);
    return { r, world };
  };
  // v1.2.3 planned, then removed; v1.2.3 is published afterwards
  let x = await go([fv(null, "v1.2.3"), fv("v1.2.3", null)], "v1.2.3\n");
  assert.equal(x.r.result, undefined);
  assert.ok(!reportTexts(x.world).some((t) => t.includes("shipped in")));
  assert.ok(reportTexts(x.world).some((t) => /Jira dropped 1\.2\.3 from fixVersions/.test(t)));
  assert.equal(names(x.r, "step").filter((n) => n.startsWith("poll-")).length, 0, "nothing planned is left to poll for");
  // v1.2.3 replaced by v2.0.0: only v2.0.0 is waited for
  x = await go([fv(null, "v1.2.3"), fv("v1.2.3", "v2.0.0")], "v1.2.3\n");
  assert.equal(x.r.result, undefined);
  assert.ok(!reportTexts(x.world).some((t) => t.includes("shipped in")));
  x = await go([fv(null, "v1.2.3"), fv("v1.2.3", "v2.0.0")], "v2.0.0\n");
  assert.equal(x.r.result.version, "v2.0.0");
  // a version that stays planned while another is added still counts
  x = await go([fv(null, "v1.2.3"), fv("v1.2.3", "v1.2.3, v2.0.0")], "v1.2.3\n");
  assert.equal(x.r.result.version, "v1.2.3");
});

test("R2-2 a version added and withdrawn within one wake is never announced, even when its release already exists", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const fv = (n, from, to) => ({ number: n, type: "field.changed", summary: "fixVersions", payload: { fieldId: "fixVersions", field: "Fix Version", from: null, fromString: from, to: null, toString: to } });
  const together = (...events) => ({ subscription: "sub_1", source: "exangelos", reason: "Events", events, through: events.at(-1).number });
  const published = (args) => (String(args[1]).includes("releases?per_page") ? "v1.2.3\n" : ""); // the release exists from the start
  let world = makeWorld({ threads: { owner1: [] }, gh: published });
  let r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 3 * 3600e3).toISOString() }, sc(t0, [[1, together(fv(1, null, "v1.2.3"), fv(2, "v1.2.3", null))]]), world);
  assert.equal(r.result, undefined);
  assert.ok(!reportTexts(world).some((t) => t.includes("shipped in")));
  assert.equal(names(r, "step").filter((n) => n.startsWith("planned-") || n.startsWith("poll-")).length, 0, "no release lookup for a withdrawn version");
  assert.ok(!world.calls.some((c) => c.startsWith("gh ")));
  // the same two events, in the other order: withdrawn first (nothing to drop), then planned: that one is found
  world = makeWorld({ threads: { owner1: [] }, gh: published });
  r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 3 * 3600e3).toISOString() }, sc(t0, [[1, together(fv(1, "v1.2.3", null), fv(2, null, "v1.2.3"))]]), world);
  assert.equal(r.result.version, "v1.2.3");
});

test("R2-3 a paused notice with bare events does not hide the real event that follows (conversation-watch)", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const notice = { subscription: "sub_1", source: "exangelos", reason: "Paused", events: [{ number: 1, type: "message.new" }], through: 1 };
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, notice], [2, wake(1, "message.new", { summary: "the real one" })]]), world);
  const summaries = r.log.filter((l) => l.kind === "agent");
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].eventNumbersInBrief, [1]);
  assert.match(summaries[0].brief, /the real one/);
  assert.equal(world.calls.filter((c) => c.startsWith("exangelos ack")).length, 1, "only the real wake is acknowledged");
});

test("R2-3 a hand-sent event with a high number does not hide a real event below it", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, manual(20, "message.new")], [2, wake(1, "message.new")]]), world);
  const summaries = r.log.filter((l) => l.kind === "agent");
  const all = summaries.flatMap((s) => s.eventNumbersInBrief).sort((a, b) => a - b);
  assert.deepEqual(all, [1], "the manual event never enters the summary");
  assert.deepEqual(world.calls.filter((c) => c.startsWith("exangelos ack")), ["exangelos ack sub_1 --through 1"], "the cursor moved only for the real event");
});

test("R2-4 two runs for one conversation: exactly one holds the lease, whatever order their steps interleave", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const store = new Map();
  const until = new Date(t0 + 1000).toISOString();
  const subjectOf = () => "slack:same";
  // the newer run reaches the lease first (the older run was slow to subscribe): it wins, the older run skips
  const wNew = makeWorld({ threads: { owner1: [] }, subjectOf });
  const rNew = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), wNew, "run-NEW");
  assert.equal(rNew.stopped.reason, "until passed");
  assert.equal(rNew.log.find((l) => l.name === "original-owner").value, "owner1");
  // while run-NEW is live, the older run finds it and skips without announcing
  store.set("conversation-watch/lease/slack:same", { runId: "run-NEW" });
  const wOld = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-NEW": "waiting", "run-OLD": "running" } });
  const rOld = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), wOld, "run-OLD");
  assert.deepEqual(rOld.stopped, { kind: "skip", reason: "run run-NEW already watches slack:same" });
  assert.equal(wOld.sendCount, 0);
  assert.ok(wOld.calls.some((c) => c.startsWith("exangelos cancel sub_1")), "the loser cancels its own subscription");
  // both can never lose: the holder's own claim succeeds again on a replay
  const wAgain = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-NEW": "waiting" } });
  const rAgain = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), wAgain, "run-NEW");
  assert.ok(!rAgain.stopped || rAgain.stopped.kind !== "skip");
});

test("R2-4 a holder that is no longer live loses the lease; an ending run frees its own", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-DEAD" }]]);
  const subjectOf = () => "slack:same";
  const until = new Date(t0 + 1000).toISOString();
  const w1 = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-DEAD": "cancelled" } });
  const r1 = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), w1, "run-B");
  assert.ok(r1.stopped.kind === "stop", "run-B took the lease over and watched");
  assert.equal(store.has("conversation-watch/lease/slack:same"), false, "and freed it when it ended");
  // a holder missing from the run list altogether is dead too
  store.set("conversation-watch/lease/slack:same", { runId: "run-GONE" });
  const w2 = makeWorld({ threads: { owner1: [] }, subjectOf }); // `t3 workflow show` says: not found
  const r2 = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), w2, "run-C");
  assert.equal(r2.stopped.kind, "stop");
  // a skipped run frees nothing that belongs to somebody else
  store.set("conversation-watch/lease/slack:same", { runId: "run-LIVE" });
  const w3 = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-LIVE": "paused" } });
  await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), w3, "run-D");
  assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" });
});

test("R2-4 a holder lookup that fails for any reason but 'not found' fails the step: a live holder is never displaced on a guess", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-LIVE" }]]);
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: "database is locked" });
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
  assert.match(r.error, /cannot read run run-LIVE: .*database is locked/);
  assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" }, "the lease stays with the holder");
  assert.equal(world.sendCount, 0, "nothing announced");
});

test("R2-4 the lookup does not depend on a list of runs, so any number of other runs on the conversation changes nothing", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-LIVE" }]]);
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runStatus: { "run-LIVE": "waiting" } });
  // a run list saturated with 600 newer skipped runs, none of them the holder
  const crowd = Array.from({ length: 600 }, (_, n) => ({ id: `run-skipped-${n}`, status: "skipped" }));
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store, runs: () => crowd }), world, "run-D");
  assert.equal(r.stopped.kind, "skip");
  assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" });
  assert.equal(world.sendCount, 0);
});

test("R2-5 a legacy subscription that stays active fails the retire step instead of completing the run", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const payload = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN, replaces: ["sub_legacy"] };
  const ev = { payload: { name: "v1.2.3", sha: "1" } };
  for (const mode of ["cancel-fails", "show-fails"]) {
    const w = makeWorld({ threads: { owner1: [] } });
    w.subs.push(...legacy(["sub_legacy"]));
    const orig = w.exec;
    w.exec = (cmd, args) => {
      if (cmd === "exangelos" && args[0] === "cancel" && mode === "cancel-fails") { w.calls.push(["exangelos", ...args].join(" ")); throw new Error("cancel boom"); }
      if (cmd === "exangelos" && args[0] === "show" && args[1] === "sub_legacy" && mode === "show-fails") { w.calls.push(["exangelos", ...args].join(" ")); throw new Error("show boom"); }
      return orig(cmd, args);
    };
    const r = await run(AR, "awaitReleaseV27", payload, sc(t0, [[1, wake(1, "tag.created", ev)]]), w);
    assert.equal(r.result, undefined, `${mode}: the run did not complete`);
    assert.match(r.error, /legacy subscription not cancelled: sub_legacy is (Active|unknown)/, mode);
    assert.ok(reportTexts(w).some((t) => t.includes("shipped in v1.2.3")), "the owner was told first");
  }
});

test("R2-5 conversation-watch tells the owner once when a legacy subscription could not be cancelled", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const w = makeWorld({ threads: { owner1: [] } });
  w.subs.push(...legacy(["sub_legacy"]));
  const orig = w.exec;
  w.exec = (cmd, args) => (cmd === "exangelos" && args[0] === "cancel" ? (w.calls.push(["exangelos", ...args].join(" ")), "") : orig(cmd, args)); // cancel silently does nothing
  const r = await run(CW, "conversationWatchV44", { ...SLACK, replaces: ["sub_legacy"], until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new")], [60e3, wake(2, "message.new")]]), w);
  assert.equal(r.error, null);
  assert.equal(r.log.filter((l) => l.kind === "step" && l.name.startsWith("retire-legacy-")).length, 2, "retried after the next real delivery");
  assert.equal(reports(w).filter(n => n.slug.startsWith("retire-note")).length, 1, "one note");
  assert.match(reports(w).find(n => n.slug.startsWith("retire-note")).text, /could not be cancelled and may deliver twice: sub_legacy \(Active\)/);
});

test("R2-6 the window drain takes every buffered wake, however many (no fixed cap)", async () => {
  const t0 = at("2026-12-07T05:00:00Z"); // window closed until 09:00 Prague
  const world = makeWorld({ threads: { owner1: [] } });
  const wakes = [[1, wake(1, "message.new")]];
  for (let n = 2; n <= 5100; n++) wakes.push([n, wake(n, "message.new")]);
  const r = await run(CW, "conversationWatchV44", { ...SLACK, hours: HOURS, until: new Date(t0 + 24 * 3600e3).toISOString() }, sc(t0, wakes), world);
  const summaries = r.log.filter((l) => l.kind === "agent");
  assert.equal(summaries.length, 1, "one summary");
  assert.equal(summaries[0].eventNumbersInBrief.length, 5100);
  assert.deepEqual(summaries[0].eventNumbersInBrief.slice(0, 3), [1, 2, 3]);
});

// ---------- council follow-ups ----------

test("jira without sha: a published version is reported as such, not as proof that the fix is in it", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, gh: (args) => (String(args[1]).includes("releases?per_page") ? "v42.70.0\n" : "") });
  const fv = { payload: { fieldId: "fixVersions", field: "Fix Version", to: "1", toString: "Kit 42.70.0" } };
  const r = await run(AR, "awaitReleaseV27", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN }, sc(t0, [[1, wake(1, "field.changed", fv)]]), world);
  assert.match(r.result.event, /The version is published; without a sha its contents are not checked for the fix/);
  assert.ok(reportTexts(world).some((t) => t.includes("Without a commit, its contents were not checked for the fix.")));
});

test("await-release: the wake limit is recorded without waking an agent", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(AR, "awaitReleaseV27", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN }, sc(t0, []), world);
  assert.deepEqual(r.stopped, { kind: "stop", reason: "wake limit" });
  assert.match(r.log.find(l => l.name === "note/limit-note").value.text, /reached its wake limit \(2000 waits\) without a release/);
});

// ---------- review round 4 ----------

test("R4-1 a wake that names another subscription is neither processed nor acknowledged (await-release)", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const claim = { payload: { tag: "v1.2.3", sha: FIX, repo: "o/r" } };
  const base = { kind: "jira", jira: "ABC-1", repo: "o/r", sha: FIX, intent: "i", then: THEN, replaces: ["sub_legacy"], until: new Date(t0 + 3 * 3600e3).toISOString() };
  const world = makeWorld({ threads: { owner1: [] } });
  world.subs.push(...legacy(["sub_legacy"]));
  const r = await run(AR, "awaitReleaseV27", base, sc(t0, [[1, wake(1, "release.found", { ...claim, summary: "foreign" }, "sub_other")]]), world);
  assert.equal(r.result, undefined, "not completed by someone else's subscription");
  assert.ok(!reportTexts(world).some((t) => t.includes("shipped in")));
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")), "nothing retired");
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos ack")), "the foreign wake is not acknowledged");
  // control: the same event on this run's own subscription completes (different tag, so the result says which wake did it)
  const world2 = makeWorld({ threads: { owner1: [] } });
  world2.subs.push(...legacy(["sub_legacy"]));
  const r2 = await run(AR, "awaitReleaseV27", base, sc(t0, [[1, wake(1, "release.found", { payload: { ...claim.payload, tag: "v-foreign" } }, "sub_other")], [2, wake(1, "release.found", { payload: { ...claim.payload, tag: "v-own" } }, "sub_1")]]), world2);
  assert.equal(r2.result.version, "v-own");
});

test("R4-1 a wake that names another subscription is not summarised or acknowledged (conversation-watch)", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new", { summary: "foreign" }, "sub_other")], [2, wake(1, "message.new", { summary: "mine" }, "sub_1")]]), world);
  const summaries = r.log.filter((l) => l.kind === "agent");
  assert.equal(summaries.length, 1);
  assert.match(summaries[0].brief, /mine/);
  assert.doesNotMatch(summaries[0].brief, /foreign/);
  assert.deepEqual(world.calls.filter((c) => c.startsWith("exangelos ack")), ["exangelos ack sub_1 --through 1"]);
});

test("R4-2 only the CLI's 'Workflow run <id> was not found.' means the holder is missing; any other message fails the step", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const long = `Could not read the run state.${" ".repeat(600)}Workflow run run-LIVE was not found.`; // the sentence is last, its prefix is far before it
  for (const message of [long, "T3 server endpoint was not found", "Workflow run run-OTHER was not found.", "database is locked", "Could not establish whether Workflow run run-LIVE was not found.", "Workflow run run-LIVE was not found. Retry later.", "Error: Workflow run run-LIVE was not found."]) {
    const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-LIVE" }]]);
    const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: message });
    const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
    assert.match(r.error, /cannot read run run-LIVE/, message);
    assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" }, `${message}: the live holder keeps the lease`);
    assert.equal(world.sendCount, 0, `${message}: nothing announced`);
  }
  // the real message for the queried run does take the lease over
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-GONE" }]]);
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: "Workflow run run-GONE was not found." });
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
  assert.equal(r.stopped.kind, "stop");
});

// R7-1: the holder lookup reads the whole result of the process, not text. Only an ordinary exit 1 with nothing on stdout
// and exactly the sentence on stderr says "absent"; every other shape, whatever it contains, fails the step.
const SENTENCE = "Workflow run run-LIVE was not found.";
const LOOKUPS = {
  "killed by SIGKILL after the sentence": { stdout: "", stderr: SENTENCE, exit: null, signal: "SIGKILL", killed: true },
  "timed out (SIGTERM) after the sentence": { stdout: "", stderr: SENTENCE, exit: null, signal: "SIGTERM", killed: true },
  "timed out, the process trapped SIGTERM and exited 1 (killed, no signal)": { stdout: "", stderr: SENTENCE, exit: 1, signal: null, killed: true },
  "output cap hit after the sentence": { stdout: "", stderr: SENTENCE, exit: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", signal: null, killed: true },
  "sentence split across the two streams": { stdout: "Workflow run run-LIVE", stderr: " was not found.", exit: 1 },
  "sentence on stdout, nothing on stderr": { stdout: SENTENCE, stderr: "", exit: 1 },
  "sentence on both streams": { stdout: SENTENCE, stderr: SENTENCE, exit: 1 },
  "sentence followed by a warning on stderr": { stdout: "", stderr: `${SENTENCE}\nwarning: stale cache`, exit: 1 },
  "sentence with a JSON document on stdout": { stdout: "{}", stderr: SENTENCE, exit: 1 },
  "exit 2 with the sentence": { stdout: "", stderr: SENTENCE, exit: 2 },
  "no exit code at all": { stdout: "", stderr: SENTENCE, exit: null },
};
test("R7-1 a holder lookup that was killed, timed out, hit the output cap, mixed or split its streams fails the step", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const [label, shape] of Object.entries(LOOKUPS)) {
    const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-LIVE" }]]);
    const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: shape });
    const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
    assert.match(r.error ?? "", /cannot read run run-LIVE/, label);
    assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" }, `${label}: the live holder keeps the lease`);
    assert.equal(world.sendCount, 0, `${label}: nothing announced`);
  }
});

test("R7-1 a lookup that succeeds but is not a record of the queried run fails the step; the CLI's own sentence (with its newline) still frees a dead holder", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const until = new Date(t0 + 1000).toISOString();
  const answers = {
    "another run's record": () => JSON.stringify({ run: { runId: "run-OTHER", status: "completed" } }),
    "a record without a run id": () => JSON.stringify({ run: { status: "completed" } }),
    "output that is not JSON": () => "Workflow run run-LIVE was not found.",
  };
  for (const [label, raw] of Object.entries(answers)) {
    const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-LIVE" }]]);
    const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runStatus: { "run-LIVE": "waiting" }, runShowRaw: raw });
    const r = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), world, "run-D");
    assert.match(r.error ?? "", /cannot read run run-LIVE/, label);
    assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" }, `${label}: the live holder keeps the lease`);
    assert.equal(world.sendCount, 0, label);
  }
  // the real CLI ends its sentence with a newline and exits 1
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-GONE" }]]);
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: { stdout: "", stderr: "Workflow run run-GONE was not found.\n", exit: 1 } });
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), world, "run-D");
  assert.equal(r.stopped.kind, "stop", "the dead holder lost the lease");
});

// R7-2: a subscription refusal makes this run skip only when the daemon's structured SimilarSubscriptions answer names a
// live subscription of another run of the same workflow. Subscription ids that merely appear elsewhere in the failure
// (the echoed command line, another refusal, a killed process) never do.
test("R7-2 a refusal that is not a SimilarSubscriptions answer fails the subscribe step, whatever ids its text mentions (conversation-watch)", async () => {
  const other = { id: "sub_0", connector: "slack", subject: "slack:abc123", wakeTarget: { harness: "t3-workflow", sessionId: "run-A/conversation-watch/wake-run-A" }, state: { _tag: "Active" } };
  const refusals = {
    "ParametersInvalid on stdout, no stderr": { stdout: JSON.stringify({ error: { _tag: "ParametersInvalid", reason: "bad url", message: "The connector refused the parameters: bad url." } }), stderr: "", exit: 1 },
    "plain text on stderr naming the subscription": { stdout: "", stderr: "refused: similar to sub_0", exit: 1 },
    "similar answer from a process that was killed": { ...similarRefusal("sub_0"), exit: null, signal: "SIGTERM", killed: true },
    "similar answer from a timed-out process that trapped SIGTERM and exited 1": { ...similarRefusal("sub_0"), exit: 1, signal: null, killed: true },
    "similar answer cut short by the output cap": { ...similarRefusal("sub_0"), exit: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true },
    "half a JSON document": { stdout: '{"error":{"_tag":"SimilarSubscriptions","similar":[{"id":"sub_0"', stderr: "", exit: 1 },
    "similar answer with no ids": { stdout: JSON.stringify({ error: { _tag: "SimilarSubscriptions", similar: [], message: "sub_0" } }), stderr: "", exit: 1 },
  };
  for (const [label, refusal] of Object.entries(refusals)) {
    const world = makeWorld({ threads: { owner1: [] }, refuseSubscribe: () => refusal });
    world.subs.push(other);
    // the intent names sub_0 as well: Node's error message echoes the command line, intent included
    const r = await run(CW, "conversationWatchV44", { ...SLACK, intent: "same chat as sub_0" }, sc(at("2026-12-07T10:00:00Z"), []), world, "run-B");
    assert.equal(r.stopped, null, `${label}: no skip`);
    assert.match(r.error ?? "", /exangelos subscribe .* failed/, label);
    assert.equal(world.sendCount, 0, label);
  }
});

test("R7-2 a refusal fails the subscribe step of await-release too", async () => {
  const other = { id: "sub_0", connector: "github", subject: "github:o/r", wakeTarget: { harness: "t3-workflow", sessionId: "run-A/await-release/wake-run-A" }, state: { _tag: "Active" } };
  const payload = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "same as sub_0", then: THEN };
  const t0 = at("2026-12-07T10:00:00Z");
  const generic = makeWorld({ threads: { owner1: [] }, refuseSubscribe: () => ({ stdout: JSON.stringify({ error: { _tag: "ParametersInvalid", message: "no" } }), stderr: "", exit: 1 }) });
  generic.subs.push(other);
  const r1 = await run(AR, "awaitReleaseV27", payload, sc(t0, []), generic, "run-B");
  assert.equal(r1.stopped, null);
  assert.match(r1.error ?? "", /exangelos subscribe .* failed/);
});

// ---------- pull-only subscribe, lease, then retarget ----------

test("V4 subscribes pull-only, claims the lease and only then retargets to the run", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123" });
  const store = new Map();
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-A");
  const sub = world.calls.find((c) => c.startsWith("exangelos subscribe"));
  assert.match(sub, /--pull-only/);
  assert.doesNotMatch(sub, /--target/);
  assert.match(sub, /\[conversation-watch run-A\]/, "the pull-only subscription carries the run marker");
  const steps = names(r, "step");
  assert.ok(steps.indexOf("admit") < steps.indexOf("retarget"), "lease before retarget");
  assert.ok(world.calls.some((c) => c === "exangelos retarget sub_1 --target t3-workflow:run-A/conversation-watch/wake-run-A"));
});

test("V4 a run that loses the lease never retargets and cancels its pull-only subscription", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123", runStatus: { "run-A": "running" } });
  const store = new Map([["conversation-watch/lease/slack:abc123", { runId: "run-A" }]]);
  const r = await run(CW, "conversationWatchV44", SLACK, sc(t0, [], { store }), world, "run-B");
  assert.deepEqual(r.stopped, { kind: "skip", reason: "run run-A already watches slack:abc123" });
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos retarget")), "no wake target is ever set");
  assert.equal(world.subs.find((s) => s.id === "sub_1").state._tag, "Cancelled", "onEnd cancels the marked pull-only subscription");
});

test("V4 a retried subscribe reuses this run's marked pull-only subscription instead of making a second", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  world.subs.push({ id: "sub_7", connector: "slack", subject: "slack:mine", wakeTarget: null, intent: "i (workflow conversation-watch) [conversation-watch run-A]", state: { _tag: "Active" } });
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store: new Map() }), world, "run-A");
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos subscribe")), "nothing new subscribed");
  assert.ok(world.calls.includes("exangelos retarget sub_7 --target t3-workflow:run-A/conversation-watch/wake-run-A"));
  assert.deepEqual(tagSets(r).at(-1), ["conversation-watch", "slack", "conv:slack:mine", "owner:owner1"]);
});

test("V4 a pull-only watcher in its own gap does not block: subscribe next to it and let the lease decide", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123", runStatus: { "run-T": "running" } });
  world.subs.push({ id: "sub_9", connector: "slack", subject: "slack:abc123", wakeTarget: null, intent: "[another-watcher run-T slot 1]", state: { _tag: "Active" } });
  world.refuseSubscribe = (_c, args) => (args.includes("--similar-ok") && args[args.indexOf("--similar-ok") + 1].split(",").includes("sub_9") ? null : similarRefusal("sub_9"));
  const store = new Map([["conversation-watch/lease/slack:abc123", { runId: "run-T" }]]);
  const r = await run(CW, "conversationWatchV44", SLACK, sc(t0, [], { store }), world, "run-B");
  assert.deepEqual(r.stopped, { kind: "skip", reason: "run run-T already watches slack:abc123" }, "the lease holder keeps the conversation");
  assert.ok(world.calls.some((c) => c.startsWith("exangelos subscribe") && c.includes("--similar-ok sub_9")));
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos retarget")));
  assert.equal(world.subs.find((s) => s.id === "sub_1").state._tag, "Cancelled");
  assert.equal(world.subs.find((s) => s.id === "sub_9").state._tag, "Active", "the other watcher's subscription is untouched");
});

const outage = { _tag: "Ended", reason: { _tag: "Connector", reason: "Couldn't find this thread. Please check the thread ID or link." } };
async function recover(state, { wakes = [], hook = () => {}, store = new Map(), changes = [{ kind: "create" }], payload = {} } = {}) {
  const world = makeWorld({ threads: { owner1: [] } });
  const exec = world.exec;
  world.exec = (cmd, args) => {
    const out = exec(cmd, args);
    if (args[0] === "retarget" && args[1] === "sub_1") world.subs[0].state = state;
    if (cmd === "exangelos" && args[0] === "show") {
      hook(world, args, store);
      return JSON.stringify({ subscription: world.subs.find(s => s.id === args[1]), changes });
    }
    hook(world, args, store);
    return out;
  };
  const now = at("2026-12-07T10:00:00Z");
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(now + 3600000).toISOString(), ...payload }, sc(now, wakes, { store }), world);
  assert.equal(r.error, null);
  return { world, r };
}

const inboxNotes = r => r.log.filter(l => l.value?.schema === "t3wf/note" && l.value.inbox).map(l => l.value);
// The end of a watch that may have missed messages asks a person once.
const asksToCheck = (r, slug) => {
  const [note, ...more] = inboxNotes(r);
  assert.deepEqual([note?.slug, more], [slug, []]);
  assert.match(note.text, /^Check for missed messages yourself: .+\n\n/);
};
const coverageNotes = r => r.log.filter(l => l.name.startsWith("note/") && l.value?.wake === false).map(l => l.value.text);

test("connector loss replaces pull-only, ignores stale wakes and deduplicates replacement events", async () => {
  const event = wake(1, "message.new", {}, "sub_2");
  const { world } = await recover(outage, { wakes: [[1, wake(30, "message.new")], [2, event], [3, event]] });
  assert.equal(world.subs.length, 2);
  assert.ok(world.subs[1].args.includes("--pull-only"));
  assert.deepEqual(world.calls.filter(c => c.startsWith("exangelos ack")), ["exangelos ack sub_2 --through 1"]);
  assert.equal(reports(world).filter(n => n.slug.startsWith("topic-deliver-")).length, 1);
});

test("a replacement subscription asks a person once to check, because it cannot report earlier messages", async () => {
  const { r } = await recover(outage);
  asksToCheck(r, "recovered-1-0");
});

test("a second replacement without a message in between does not ask again", async () => {
  const { world, r } = await recover(outage, { payload: { until: "2026-12-07T13:00:00Z" }, hook(w) {
    if (w.subs.length === 2 && Date.now() >= at("2026-12-07T10:20:00Z")) w.subs[1].state = outage;
  } });
  assert.equal(world.subs.length, 3);
  asksToCheck(r, "recovered-1-0");
});

test("a second replacement after a real message asks again", async () => {
  const { world, r } = await recover(outage, { payload: { until: "2026-12-07T13:00:00Z" }, wakes: [[5 * 60e3, wake(1, "message.new", {}, "sub_2")]], hook(w) {
    if (w.subs.length === 2 && Date.now() >= at("2026-12-07T10:20:00Z")) w.subs[1].state = outage;
  } });
  assert.equal(world.subs.length, 3);
  const asked = inboxNotes(r);
  assert.equal(asked.length, 2);
  assert.match(asked[0].text, /replaced by sub_2/);
  assert.match(asked[1].text, /replaced by sub_3/);
});

// ---------- closing reports ----------

test("a new watch closes the restart requests of earlier watches of the same conversation, and nothing else", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const subject = "slack:same", other = "slack:other", link = SLACK.selection;
  const folder = join(reportHome, "userdata"), file = join(folder, "statev2.sqlite");
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, workflow TEXT, subject_url TEXT, subject_key TEXT, tags_json TEXT);
      CREATE TABLE workflow_steps (run_id TEXT, name TEXT, status TEXT, started_at TEXT, result_json TEXT)`);
    let n = 0;
    const earlier = (id, about, conversation, ...slugs) => {
      db.prepare("INSERT INTO workflow_runs VALUES (?, ?, ?, ?, ?)").run(id, "conversation-watch", about?.startsWith("https:") ? about : null, about, JSON.stringify(["conversation-watch", "conv:" + conversation]));
      for (const slug of slugs) db.prepare("INSERT INTO workflow_steps VALUES (?, ?, 'completed', ?, ?)").run(id, "note/" + slug, String(++n).padStart(4, "0"), JSON.stringify({ schema: "t3wf/note", v: 1, slug, inbox: true }));
    };
    earlier("linked", link, subject, "failure-3-0", "recovered-1-0", "setup-gap", "final-outage-0", "resume-needed-2-0");
    earlier("limit", link, subject, "wake-limit-0");
    earlier("scoped", "owner1", subject, "failure-7-0");
    earlier("elsewhere", "owner1", other, "failure-2-0"); // the same thread watched another conversation
    earlier("alone", null, subject, "failure-1", "wake-limit");
    earlier("alone-elsewhere", null, other, "failure-1");
    const until = new Date(t0 + 1000).toISOString();
    for (const [payload, closes] of [
      [SLACK, [["linked", "note/failure-3-0"], ["limit", "note/wake-limit-0"]]],
      [{ ...SLACK, selection: "scope-abc" }, [["scoped", "note/failure-7-0"]]],
      [SOLO, [["alone", "note/failure-1"], ["alone", "note/wake-limit"]]],
    ]) {
      const r = await run(CW, "conversationWatchV44", { ...payload, until }, sc(t0, []), makeWorld({ subjectOf: () => subject }));
      assert.equal(r.error, null);
      const [closed, ...more] = r.log.filter((l) => l.name.startsWith("note-closed/"));
      assert.deepEqual([closed.name, more], ["note-closed/restarted", []]);
      assert.deepEqual(closed.value.closes, closes.map(([id, step]) => ({ run: id, step })));
    }
    // A run that finds a live holder does not watch, so it closes nothing.
    const store = new Map([["conversation-watch/lease/" + subject, { runId: "holder" }]]);
    const skipped = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, [], { store }), makeWorld({ subjectOf: () => subject, runStatus: { holder: "waiting" } }));
    assert.equal(skipped.stopped.kind, "skip");
    assert.ok(!skipped.log.some((l) => l.name.startsWith("note-closed/")));
    // A retried start can find its subscription paused. Until it is active nobody watches, so the requests stay.
    for (const resumed of [false, true]) {
      const world = makeWorld({ subjectOf: () => subject });
      const exec = world.exec;
      world.exec = (cmd, args) => {
        if (world.subs[0]) world.subs[0].state = resumed && Date.now() >= t0 + 90 * 60e3 ? { _tag: "Active" } : { _tag: "Paused", reason: { _tag: "Actor", actor: { _tag: "You" } } };
        return exec(cmd, args);
      };
      const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 6 * 3600e3).toISOString() }, sc(t0, []), world);
      assert.deepEqual([r.error, r.stopped.reason], [null, "until passed"]);
      const closed = r.log.filter((l) => l.name.startsWith("note-closed/"));
      assert.equal(closed.length, resumed ? 1 : 0);
      if (resumed) assert.ok(Date.parse(closed[0].t) >= t0 + 90 * 60e3);
    }
    // If the earlier reports can't be read, they stay and the watch goes on.
    db.exec("ALTER TABLE workflow_steps RENAME TO gone");
    const blind = await run(CW, "conversationWatchV44", { ...SLACK, until }, sc(t0, []), makeWorld({ subjectOf: () => subject }));
    assert.deepEqual([blind.error, blind.stopped.reason], [null, "until passed"]);
    assert.ok(!blind.log.some((l) => l.name.startsWith("note-closed/")));
  } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
});

test("deliberate pauses, cancellations and nonrecoverable ends never rearm", async () => {
  for (const [state, reason] of [
    [{ _tag: "Cancelled" }, /^cancelled: .*sub_1/],
    [{ _tag: "Paused", reason: { _tag: "Actor" } }, /^until passed$/],
    [{ _tag: "Ended", reason: { _tag: "MaxEvents" } }, /^Watch stopped .*Ended\/MaxEvents/],
  ]) {
    const { world, r } = await recover(state);
    assert.equal(world.subs.length, 1);
    assert.ok(!world.calls.some(c => c.startsWith("exangelos resume")));
    assert.match(r.stopped.reason, reason);
    assert.deepEqual(names(r, "agent"), []);
  }
});

test("persistent connector timeouts stop and tell the owner", async () => {
  const { world, r } = await recover(outage, { hook(w, args) {
    if (args[0] === "retarget" && args[1] !== "sub_1") w.subs.at(-1).state = { _tag: "Ended", reason: { _tag: "Connector", reason: "timed out" } };
  } });
  assert.match(r.stopped.reason, /recovery unconfirmed/);
  const failures = r.log.filter(l => l.name.startsWith("note/failure-"));
  assert.deepEqual(failures.map(l => l.value.inbox), [true]);
  assert.match(failures[0].value.text, /^Restart the watch, it stopped early: /);
});

test("lost lease prevents replacement", async () => {
  const { world, r } = await recover(outage, { hook(w, args, store) {
    if (args[0] === "retarget") store.set("conversation-watch/lease/" + w.subs[0].subject, { runId: "other" });
  } });
  assert.equal(world.subs.length, 1);
  assert.match(r.stopped.reason, /lease lost/);
});

test("replay respects cancellation after replacement was created", async () => {
  const { world, r } = await recover(outage, { hook(w, args) {
    if (args[0] === "retarget") w.subs.push({ ...w.subs[0], id: "sub_stopped", intent: "[replaces sub_1 for run-A]", state: { _tag: "Cancelled" } });
  } });
  assert.equal(world.calls.filter(c => c.startsWith("exangelos subscribe")).length, 1);
  assert.match(r.stopped.reason, /^cancelled: .*sub_stopped/);
});

test("persistent Teams observation outage is only a status while the subscription retries, and asks for a check at the end", async () => {
  const { world, r } = await recover({ _tag: "Active" }, {
    payload: { connector: "teams" }, wakes: [[20 * 60000, wake(1, "message.new")]],
    hook(w, args) {
      if (args[0] === "retarget") w.subs[0].observation = { category: "unavailable", since: new Date(Date.now()).toISOString() };
    },
  });
  assert.deepEqual(coverageNotes(r).filter(m => m.includes("Coverage impaired")).map(m => /still retrying|reached its deadline/.exec(m)?.[0]),
    ["reached its deadline"]);
  asksToCheck(r, "final-outage-0");
  assert.equal(world.subs.length, 1);
  assert.equal(r.stopped.reason, "until passed");
  assert.ok(world.calls.includes("exangelos ack sub_1 --through 1"));
});

test("a quiet Teams outage starting after upkeep is journaled at the deadline", async () => {
  const beginning = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const exec = world.exec;
  world.exec = (cmd, args) => {
    if (cmd === "exangelos" && args[0] === "list" && Date.now() >= beginning + 60_000) {
      world.subs[0].observation = { category: "unavailable", since: new Date(beginning + 60_000).toISOString() };
    }
    return exec(cmd, args);
  };
  const r = await run(CW, "conversationWatchV44", { ...SLACK, connector: "teams", until: new Date(beginning + 3600000).toISOString() }, sc(beginning, []), world);
  assert.equal(r.error, null);
  assert.equal(r.stopped.reason, "until passed");
  assert.equal(coverageNotes(r).filter(m => m.includes("Coverage impaired")).length, 1);
  asksToCheck(r, "final-outage-0");
  assert.ok(names(r, "step").includes("final-observation"));
  assert.ok(!world.calls.some(c => c.startsWith("exangelos resume")));
});

for (const payload of [SLACK, SOLO]) test(`a backlog or an unreadable subscription at the deadline asks for one check (owner: ${!!payload.ownerThread})`, async () => {
  const start = at("2026-12-07T10:00:00Z");
  const end = start + 3600000;
  for (const [change, slug] of [
    [s => { s.state = { _tag: "Paused", reason: { _tag: "BacklogCount", limit: 1 } }; s.lastNumber = 5; s.ackedThrough = 0; }, "final-backlog"],
    [() => { throw Error("unreadable"); }, "final-outage"],
  ]) {
    const world = makeWorld({ threads: { owner1: [] } });
    const exec = world.exec;
    world.exec = (cmd, args) => {
      if (cmd === "exangelos" && ["list", "show"].includes(args[0]) && Date.now() >= end) change(world.subs[0]);
      return exec(cmd, args);
    };
    const r = await run(CW, "conversationWatchV44", { ...payload, until: new Date(end).toISOString() }, sc(start, []), world);
    assert.equal(r.stopped.reason, "until passed");
    asksToCheck(r, slug + (payload.ownerThread ? "-0" : ""));
  }
});

test("lease transfer during history lookup blocks resume", async () => {
  const { world, r } = await recover({ _tag: "Expired" }, { hook(w, args, store) {
    if (args[0] === "show") store.set("conversation-watch/lease/" + w.subs[0].subject, { runId: "other" });
  } });
  assert.match(r.stopped.reason, /lease lost/);
  assert.equal(world.subs[0].state._tag, "Expired");
  assert.ok(!world.calls.some(c => /^exangelos (resume|settings)/.test(c)), "no resume is attempted");
});

test("terminal Teams failure with cleared observation warns once and never rearms at deadline", async () => {
  const start = at("2026-12-07T10:00:00Z");
  const end = start + 3600000;
  for (const alreadyDown of [false, true]) {
    const world = makeWorld({ threads: { owner1: [] } });
    const exec = world.exec;
    world.exec = (cmd, args) => {
      if (cmd === "exangelos" && args[0] === "list" && world.subs[0]) {
        const sub = world.subs[0];
        if (Date.now() >= end - 10000) {
          sub.state = { _tag: "Ended", reason: { _tag: "Connector", reason: "timed out" } };
          delete sub.observation;
        } else if (alreadyDown || Date.now() > start) {
          sub.observation = { category: "unavailable", since: new Date(start - 3600000).toISOString() };
        }
      }
      return exec(cmd, args);
    };
    const notice = { subscription: "sub_1", source: "exangelos", connector: "teams", reason: "ended", events: [] };
    const r = await run(CW, "conversationWatchV44", { ...SLACK, connector: "teams", until: new Date(end).toISOString() },
      sc(start, [[end - start - 10000, notice]]), world);
    assert.equal(r.error, null);
    assert.equal(r.stopped.reason, "until passed");
    assert.equal(r.log.find(l => l.name === "final-observation").value, "connector-ended");
    assert.equal(coverageNotes(r).filter(m => m.includes("Coverage impaired")).length, 1);
    asksToCheck(r, "final-outage-0");
    assert.equal(world.subs.length, 1);
    assert.ok(!world.calls.some(c => c.startsWith("exangelos resume")));
  }
});

const releaseTimeout = { _tag: "Ended", reason: { _tag: "Connector", reason: "Request timed out" } };
async function releaseScenario({ state, events = [], payload = {}, hook, gh, duration = 3600000 }) {
  const start = at("2026-12-07T10:00:00Z");
  const w = makeWorld({ threads: { owner1: [] }, gh });
  const exec = w.exec;
  w.exec = (cmd, args) => {
    if (cmd !== "exangelos") return exec(cmd, args);
    hook?.(w, args, Date.now() - start);
    const out = exec(cmd, args);
    if (args[0] === "subscribe" && w.subs.length === 1 && state) w.subs[0].state = state;
    if (args[0] === "show") return JSON.stringify({ subscription: w.subs.find(s => s.id === args[1]), changes: [{ kind: "create" }] });
    return out;
  };
  const r = await run(AR, "awaitReleaseV27", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "release", then: THEN,
    until: new Date(start + duration).toISOString(), ...payload }, sc(start, events), w);
  assert.equal(r.error, null);
  assert.equal(r.opts.version, 27);
  const warnings = r.log.filter(l => l.name?.startsWith("note/") && l.value.level === "warn");
  assert.ok(warnings.every(l => l.value.wake === false));
  assert.doesNotMatch(reportTexts(w).join(" "), /Recovered|Coverage impaired|watch stopped/);
  return { w, r, messages: [...reportTexts(w), ...warnings.map(l => l.value.text)] };
}

test("release recovery preserves explicit stops", async () => {
  for (const [state, reason] of [
    [{ _tag: "Cancelled" }, /^cancelled: .*sub_1/],
    [{ _tag: "Paused", reason: { _tag: "Actor" } }, /^until passed while paused$/],
    [{ _tag: "Ended", reason: { _tag: "MaxEvents" } }, /^Release watch stopped .*Ended/],
  ]) {
    const { w, r, messages } = await releaseScenario({ state });
    assert.match(r.stopped.reason, reason);
    assert.equal(w.subs.length, 1);
    assert.ok(!w.calls.some(c => c.startsWith("exangelos resume")));
    assert.ok(!messages.some(m => m.includes("Recovered")));
  }
});

test("release replacement keeps the selector, ignores stale events and accepts a fresh cursor once", async () => {
  const tag = (id, name) => wake(1, "tag.created", { payload: { name } }, id);
  const { w, r, messages } = await releaseScenario({ state: releaseTimeout,
    events: [[1, tag("sub_1", "v1.old")], [2, tag("sub_2", "v1.new")]] });
  assert.equal(r.result.version, "v1.new");
  assert.deepEqual(w.calls.filter(c => c.startsWith("exangelos ack")), ["exangelos ack sub_2 --through 1"]);
  assert.equal(w.subs.length, 2);
  assert.deepEqual(w.subs[0].wakeTarget, w.subs[1].wakeTarget);
  assert.ok(w.subs[1].args.includes('tags=["v1.*"]'));
  assert.equal(messages.filter(m => m.includes("shipped in")).length, 1);
});

test("release replay reconciles the exact replacement and respects cancellation after creation", async () => {
  for (const state of ["Active", "Cancelled"]) {
    const { w, r, messages } = await releaseScenario({ state: releaseTimeout, hook(w, args) {
      if (args[0] === "list" && w.subs.length === 1) w.subs.push({ ...w.subs[0], id: "sub_2",
        intent: "release [replaces sub_1 for run-A]", state: { _tag: state } });
    } });
    assert.equal(w.calls.filter(c => c.startsWith("exangelos subscribe")).length, 1);
    assert.equal(messages.filter(m => m.includes("Recovered")).length, state === "Cancelled" ? 0 : 1);
    assert.match(r.stopped.reason, state === "Cancelled" ? /^cancelled: .*sub_2/ : /^until passed/);
  }
});

test("quiet release outage and terminal failure at the deadline warn once without rearming", async () => {
  for (const duration of [3600000, 7200000]) {
    const { w, messages } = await releaseScenario({ duration, hook(w, args, elapsed) {
      if (args[0] !== "list" || !w.subs.length || !elapsed) return;
      if (elapsed < duration) w.subs[0].observation = { since: new Date(Date.now() - 1800000).toISOString() };
      else { delete w.subs[0].observation; w.subs[0].state = releaseTimeout; }
    } });
    assert.equal(messages.filter(m => m.includes("Coverage impaired")).length, 1);
    assert.equal(w.subs.length, 1);
    assert.ok(!w.calls.some(c => c.startsWith("exangelos resume")));
  }
});

test("Jira replacement cannot ship on a plan withdrawn during a gap", async () => {
  let published = false;
  const { r, messages } = await releaseScenario({ duration: 10800000, payload: { kind: "jira", jira: "ABC-1" },
    events: [[1, wake(1, "field.changed", { payload: { fieldId: "fixVersions", toString: "1.2.3" } })]],
    gh: () => published ? "v1.2.3" : "", hook(w, args, elapsed) {
      if (args[0] === "list" && elapsed >= 3600000) { w.subs[0].state = releaseTimeout; published = true; }
    } });
  assert.equal(r.stopped.reason, "until passed without a release");
  assert.ok(messages.some(m => m.includes("Recovered")));
  assert.ok(!messages.some(m => m.includes("shipped in")));
});

test("repeated connector ends stop release recovery without an infinite replacement loop", async () => {
  const { w, messages, r } = await releaseScenario({ state: releaseTimeout, hook(w, args) {
    if (args[0] === "list" && w.subs.length > 1) {
      const current = w.subs.at(-1);
      if (current.checked) current.state = releaseTimeout;
      current.checked = true;
    }
  } });
  assert.match(r.stopped.reason, /recovery limit/);
  assert.equal(w.subs.length, 4);
  assert.equal(messages.filter(m => m.includes("watch ended")).length, 1);
});

test("Jira SHA recovery requires real release evidence from the replacement", async () => {
  const evidence = { payload: { tag: "v1.2.3", repo: "o/r", sha: FIX } };
  const { w, r } = await releaseScenario({ state: releaseTimeout, payload: { kind: "jira", jira: "ABC-1", sha: FIX },
    events: [[1, wake(1, "release.found", evidence)], [2, { ...manual(1, "release.found", evidence), subscription: "sub_2" }],
      [3, wake(1, "release.found", evidence, "sub_2")]] });
  assert.equal(r.result.real, true);
  assert.deepEqual(w.calls.filter(c => c.startsWith("exangelos ack")), ["exangelos ack sub_2 --through 1"]);
});

test("release deadline reports unresolved outages and early expiry but accepts scheduled expiry", async () => {
  for (const kind of ["recent outage", "early expiry", "scheduled expiry"]) {
    const { w, messages } = await releaseScenario({ hook(w, args, elapsed) {
      if (args[0] !== "list" || elapsed < 3600000) return;
      const s = w.subs[0];
      if (kind === "recent outage") s.observation = { since: new Date(Date.now() - 300000).toISOString() };
      else {
        s.state = { _tag: "Expired" };
        s.expiresAt = new Date(Date.now() - (kind === "early expiry" ? 300000 : 0)).toISOString();
      }
    } });
    assert.equal(messages.filter(m => m.includes("Coverage impaired")).length, kind === "scheduled expiry" ? 0 : 1);
    assert.ok(!w.calls.some(c => c.startsWith("exangelos resume")));
  }
});

test("ownerless release replacement leaves a visible gap warning on the run", async () => {
  const { r } = await releaseScenario({ state: releaseTimeout, payload: { then: undefined } });
  assert.match(names(r, "title").at(-1), /missed releases/);
});

const credentialCases = ["qa-token", "SYNTHETIC_TEST_VALUE_NOT_REAL"].flatMap(secret =>
  ["DEV token", "**DEV token:**", "__DEV token__:", "*DEV token:*", "`DEV token`:"].map(label => ({ label, secret, value: "`" + secret + "`" })));
for (const [label, secret] of [["**Bearer**", "qa-token"], ["**DEV token** is", "qa-token"], ["**DEV token**", "SYNTHETIC_TEST_VALUE_NOT_REAL"]]) {
  credentialCases.push({ label, secret, value: secret });
}
for (const { label, secret, value } of credentialCases) {
  test(`matched updates and reports redact ${label} (${secret.length} chars) and keep the original safe link`, async () => {
    const t0 = at("2026-12-07T10:00:00Z");
    const world = makeWorld();
    const summary = "Casey asks you to rotate " + label + " " + value + " via 1Password.";
    const clean = "https://example.slack.com/archives/C12345678/p123?thread_ts=1700000000.000001&cid=C12345678";
    world.classify = () => ({ matches: [{topic:"T1", event:1, summary, uncertain:false}] });
    const result = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 3600000).toISOString() },
      sc(t0, [[1, wake(1,"message.new",{payload:{permalink:clean+"&secret=hidden"}})]]), world);
    assert.equal(result.error, null);
    for (const text of [world.deliveries[0].summary, ...reportTexts(world)]) {
      assert.ok(text.includes(clean));
      assert.ok(!text.includes(secret) && !text.includes("hidden"));
      assert.match(text, /(?:DEV token )?\[redacted\] via 1Password/);
    }
  });
}

const topicKey = owner => "conversation-watch/topics/run-A/" + owner;
const topicRun = async (connector, extra = {}) => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [], owner2: [] } });
  const store = new Map([[topicKey("owner2"), { enabled: true, intent: "potted-herb Shelf" }]]);
  const children = [];
  T3.start = (workflow, payload, opts) => Effect.sync(() => { children.push({ workflow, payload, opts }); return { runId: opts.key }; });
  const events = ["lunch", "Gardening Planner and potted-herb Shelf", "those three are ready"];
  const wakes = events.map((summary, i) => [1 + i * 60_000, wake(i + 1, "message.new", { summary })]);
  wakes.push([125000, wake(3, "message.new", { summary: events[2] })]);
  world.classify = (brief, args) => {

    assert.equal(args.runtimeMode, "auto");
    assert.equal(args.interactionMode, undefined);
    const final = brief.includes("Final direct Slack read");
    const current = brief.split("New events:").at(-1);
    const indirect = current.includes("those three are ready");
    if (extra.classify) return extra.classify(brief, current);
    const match = (topic, text) => ({ topic, event: 1, uncertain: indirect,
      summary: text + " https://share.1password.com/s/PRIVATE **Bearer** qa-token" });
    if (extra.unsubscribe && !final && !indirect && !current.includes("lunch")) store.set(topicKey("owner2"), { enabled: false, intent: "potted-herb Shelf" });
    return { verified: true, matches: final || current.includes("lunch") ? [] :
      indirect ? [match("T2", "Shelf ready")] : [match("T1", "Planner update"), match("T2", "Shelf update"), match("T2", "Shelf update"), match("owner1", "invalid")] };
  };
  const result = await run(CW, "conversationWatchV44", {
    ...SLACK, readOnly: false, connector, intent: "Gardening Planner only", until: new Date(t0 + 300000).toISOString(),
  }, sc(t0, wakes, { store }), world);
  assert.equal(result.error, null);
  return { world, children, store, result };
};
for (const connector of ["slack", "teams"]) {
  test(connector + " shared watch routes overlapping, noisy and indirect batches once per matching owner", async () => {
    const { world, children, result } = await topicRun(connector);
    const agents = result.log.filter(x => x.kind === "agent" && x.name.startsWith("route-events-"));
    assert.equal(agents.length, 3);
    assert.ok(agents.every(a => a.brief.includes("READ ONLY") && a.brief.includes("without a ticket number")));
    assert.ok(agents.every(a => a.model.model === "claude-haiku-5-5" && a.fallback?.model === "gpt-6-luna"));
    assert.ok(agents.every(a => !/owner1|owner2/.test(a.brief)));
    assert.match(agents[2].brief, /Earlier excerpts.*potted-herb Shelf/);
    assert.equal(reportTexts(world).length, 1);
    assert.equal(reportTexts(world, "owner2").length, 2);
    assert.deepEqual(children, []);
    assert.deepEqual(names(result, "ask"), []);
    assert.deepEqual(world.deliveries.map(d => d.owner), ["owner1","owner2","owner2"]);
    const [one, two, last] = world.deliveries;
    assert.match(one.summary,/Planner update/);
    assert.doesNotMatch(one.summary,/Shelf|PRIVATE|qa-token/);
    assert.match(two.summary,/Shelf update/);
    assert.doesNotMatch(two.summary,/Planner|PRIVATE|qa-token/);
    assert.match(last.summary,/Possible match.*Shelf ready/);
    assert.equal(result.log.filter(x => x.name === "subscribe").length, 1);
  });
}
test("a topic removed while classifying receives no update or decision", async () => {
  const { world, children, result } = await topicRun("teams", { unsubscribe: true });
  const latest = result.log.filter(x => x.kind === "agent" && x.name.startsWith("route-events-")).at(-1);
  assert.match(latest.brief, /Earlier excerpts.*Gardening Planner and potted-herb Shelf/);
  assert.doesNotMatch(latest.brief, /"topic":"T2"/);
  assert.equal(reportTexts(world, "owner2").length, 0);
  assert.deepEqual(children, []);
  assert.deepEqual(world.deliveries.map(d => d.owner), ["owner1"]);
});

test("same source in multiple batches, later details and a real edit have distinct routing rules", async () => {
  const start = at("2026-12-07T10:00:00Z");
  const link = "https://example.slack.com/archives/C0123456789/p1700000000123456";
  const origin = {messageTs: "1700000000.123456"};
  const world = makeWorld();
  const wakes = [
    [1, wake(1, "message.new", {summary:"Initial",payload:origin})],
    [60000,wake(2, "message.new", {summary:"Same message",payload:{...origin,permalink:link,delivery:"details"}})],
    [120000,wake(3, "message.edited", {summary:"Correction",payload:{...origin,permalink:link}})],
    [180000,wake(3, "message.edited", {summary:"Replay",payload:{...origin,permalink:link}})],
    [240000,wake(4, "message.new", {summary:"Other message",payload:{permalink:link.replace(/56$/,"57")}})],
    [300000,wake(5, "message.new", {summary:"Other message again",payload:{permalink:link.replace(/56$/,"57")+"?cid=C0123456789"}})],
  ];
  const r = await run(CW,"conversationWatchV44",{...SLACK,until:new Date(start+3600000).toISOString()},sc(start,wakes),world);
  assert.equal(r.error,null);
  assert.deepEqual(world.deliveries.map(d=>d.summary.split("\n")[0]), ["update Initial","update Correction","update Other message"]);
  assert.deepEqual(names(r,"ask"),[]);
});

test("messages that could not be sorted go to every subscribed thread, and the next batch is sorted again", async () => {
  let n=0;
  const {world,result} = await topicRun("slack",{ classify(brief) {
    return n++ ? classifyAll(brief) : { __fail:"unavailable" };
  }});
  assert.equal(names(result,"agent").length,3);
  const unsorted = world.deliveries.filter(d=>d.summary.includes("lunch"));
  assert.deepEqual(unsorted.map(d=>d.owner),["owner1","owner2"]);
  for (const d of unsorted) assert.match(d.summary,/^These new messages could not be sorted\. .+\n\nlunch$/);
  assert.equal(world.deliveries.filter(d=>/could not be sorted/.test(d.summary)).length,2,"later batches are sorted");
  assert.deepEqual(inboxNotes(result),[],"a delivered message asks no person");
  assert.ok(result.log.some(l=>l.name.startsWith("pending/")));
});

test("a batch too large for one journal entry is complete in the journal before the cursor moves", async () => {
  const t0 = at("2026-12-07T10:00:00Z"), world = makeWorld({ threads: { owner1: [] } });
  const reply = wake(1, "thread.reply", { payload: { text: '🌳\\"'.repeat(5000), id: "msg-1" } });
  let restored;
  world.onExec = (_, args) => {
    if (args[0] !== "ack") return;
    const { name, value: { parts, sha256 } } = __LOG.filter(l => l.name.startsWith("pending/")).at(-1);
    const chunks = Array.from({ length: parts }, (_, i) => __LOG.find(l => l.name === `pending-part/${name.slice("pending/".length)}/${i}`).value);
    assert.ok(parts > 1 && chunks.every(item => JSON.stringify(item).length < 8000));
    const data = Buffer.from(chunks.join(""), "base64");
    assert.equal(createHash("sha256").update(data).digest("hex"), sha256);
    restored = JSON.parse(data);
  };
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, reply]]), world);
  assert.equal(r.error, null);
  assert.deepEqual(restored, { subscription: "sub_1", through: 1, events: reply.events });
});

test("sorting waits at most half an hour, and not past the end of the watch", async () => {
  // The model has no quota until then, so nothing sorts the messages.
  const t0 = at("2026-12-07T10:00:00Z"), HALF = 30 * 60_000;
  const watched = async (minutes, from) => {
    const world = makeWorld(); world.classify = () => ({ __fail: "The time for this step passed before it could start." });
    const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + minutes * 60_000).toISOString() }, sc(t0, [[from, wake(1, "message.new", { summary: "Shelf is ready" })]]), world);
    assert.equal(r.error, null);
    return { world, sorted: r.log.filter(l => l.kind === "agent"), clock: name => r.log.find(l => l.name === name) };
  };
  const long = await watched(120, 60_000);
  assert.equal(long.sorted[0].notAfter, long.clock("sort-until-" + long.sorted[0].name.replace("route-events-", "")).value);
  assert.equal(long.sorted[0].notAfter, Date.parse(long.sorted[0].t) + HALF);
  assert.equal(long.world.deliveries.length, 1);
  assert.match(long.world.deliveries[0].summary, /could not be sorted[^]*Shelf is ready/);
  const ending = await watched(20, 60_000);
  assert.equal(ending.sorted[0].notAfter, t0 + 20 * 60_000);
  assert.equal(ending.world.deliveries.length, 1);
});

test("unsorted messages that no thread received ask a person, with the messages",async()=>{
  const t0 = at("2026-12-07T10:00:00Z");
  const world=makeWorld();
  world.classify=()=>({ __fail:"unavailable" });
  world.delivery=()=>"unavailable";
  const r=await run(CW,"conversationWatchV44",{...SLACK,until:new Date(t0+3600000).toISOString()},
    sc(t0,[[1,wake(1,"message.new",{summary:"Shelf is ready"})]]),world);
  assert.equal(r.error,null);
  const [note,...more]=inboxNotes(r);
  assert.deepEqual(more,[]);
  assert.match(note.text,/could not be sorted[^]*Shelf is ready/);
});

test("an ownerless watch has no thread to send unsorted messages to, so it asks a person once",async()=>{
  const t0 = at("2026-12-07T10:00:00Z");
  const world=makeWorld();
  const r=await run(CW,"conversationWatchV44",{...SOLO,until:new Date(t0+3600000).toISOString()},
    sc(t0,[[1,wake(1,"message.new")],[60000,wake(2,"message.new")]],{agentValue:()=>({ __fail:"unavailable" })}),world);
  assert.equal(r.error,null);
  assert.deepEqual(r.log.filter(l=>l.name.startsWith("note/classifier-failed-")).map(l=>l.value.inbox),[true,false]);
});

test("noise, an invalid event, or an invented topic cannot choose a delivery",async()=>{
  const {world,children} = await topicRun("teams",{classify:()=>({matches:[
    {topic:"owner2",event:1,summary:"Noise",uncertain:false},
    {topic:"T1",event:2,summary:"Unknown event",uncertain:false},
  ]})});
  assert.equal(world.deliveries,undefined);
  assert.deepEqual(children,[]);
});

test("a failed delivery never falls back to another owner or repeats the send",async()=>{
  const t0 = at("2026-12-07T10:00:00Z");
  const world=makeWorld();
  world.delivery=()=>"unconfirmed";
  const r=await run(CW,"conversationWatchV44",{...SLACK,until:new Date(t0+3600000).toISOString()},
    sc(t0,[[1,wake(1,"message.new")],[2,wake(2,"message.new")]]),world);
  assert.equal(r.error,null);
  assert.deepEqual(world.deliveries.map(d=>d.owner),["owner1"]);
  assert.equal(world.deliveries[0].sources.length,2);
  const [note]=reports(world);
  assert.equal(note.level,"warn");
  assert.match(note.text,/could not be confirmed/);
  assert.ok(!note.wake);
});

test("ownerless summaries pin Haiku with xhigh effort in a fresh thread per batch", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const result = await run(CW, "conversationWatchV44", { ...SOLO, until: new Date(t0 + 300000).toISOString() },
    sc(t0, [[1, wake(1, "message.new")], [60000, wake(2, "message.new")]]), makeWorld());
  assert.equal(result.error, null);
  const reads = result.log.filter(l => l.kind === "agent");
  assert.equal(reads.length, 2);
  for (const read of reads) {
    assert.equal(read.reuseThread, null);
    assert.deepEqual(read.model, { instanceId: "claudeAgent", model: "claude-haiku-5-5", options: [{ id: "effort", value: "xhigh" }] });
    assert.deepEqual(read.fallback, { instanceId: "codex", model: "gpt-6-luna", options: [{ id: "reasoningEffort", value: "max" }] });
  }
});

test("shared topic routing uses one visible T3 turn per event batch with no reader prompt", async () => {
  for (const connector of ["slack", "teams"]) {
    const { result } = await topicRun(connector);
    assert.equal(result.opts.version, 44);
    const calls = result.log.filter(x => x.kind === "agent");
    assert.equal(calls.length, 3);
    for (const { name, brief, model, eventNumbersInBrief } of calls) {
      assert.match(name, /^route-events-/);
      assert.equal(model.model, "claude-haiku-5-5");
      assert.equal(model.options?.[0].value, "xhigh");
      assert.match(brief, /Use only supplied excerpts/);
      assert.doesNotMatch(brief, /slack_read|Final direct Slack read/);
      assert.ok(eventNumbersInBrief.length);
    }
    assert.ok(!names(result, "step").some(n => n.startsWith("classify-")));
  }
});

test("watch agents run without a time limit", () => {
  assert.ok(agentOptions.length > 0);
  assert.deepEqual(agentOptions.filter((o) => "timeout" in o), []);
});

test("an owned watch ignores unattributed events without advancing the cursor", async () => {
  const now = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const event = wake(9, "message.new");
  delete event.source;
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(now + 3600000).toISOString() }, sc(now, [[1,event]]), world);
  assert.equal(r.error, null);
  assert.deepEqual(names(r, "agent"), []);
  assert.ok(!world.calls.some(c => c.startsWith("exangelos ack")));
  assert.deepEqual(reportTexts(world), []);
});

test("an ownerless summary uses auto mode with bounded read-only context", async () => {
  const now = at("2026-12-07T10:00:00Z");
  const calls = [];
  const r = await run(CW, "conversationWatchV44", { ...SLACK, ownerThread: undefined, until: new Date(now + 3600000).toISOString() },
    sc(now, [[1, wake(1, "message.new")]], { agentValue: (_, opts) => { calls.push(opts); } }), makeWorld());
  assert.equal(r.error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runtimeMode, "auto");
  assert.match(calls[0].brief, /Use only supplied excerpts, plus the lookups/);
  assert.doesNotMatch(calls[0].brief, /slack_read|behind the event links/);
});

test("v15 filters foreign, unattributed and empty wakes, projects excerpts, and journals before acknowledging", async () => {
  const now = at("2026-12-07T10:00:00Z");
  const world = makeWorld();
  const options = [];
  const previous = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = "/fixture/t3-home";
  try {
    const concrete = wake(2, "message.new", { summary: "Update", payload: {
      excerpt: "Deployment started", internal: "PAYLOAD_FIELD_MUST_STAY_PRIVATE",
    } });
    const scenario = sc(now, [
      [1, { ...wake(90, "message.new"), connector: "teams" }],
      [2, { ...wake(91, "message.new"), subject: "slack:other" }],
      [3, { ...wake(92, "message.new"), source: undefined }],
      [4, wake(1, "message.new", { summary: "" })],
      [5, concrete],
      [6, concrete],
      [60000, manual(100, "message.new", { summary: "Manual excerpt" })],
    ], { agentValue: (_, opts) => { options.push(opts); } });
    const r = await run(CW, "conversationWatchV44", { ...SLACK, ownerThread: undefined, until: new Date(now + 180000).toISOString() }, scenario, world);
    assert.equal(r.error, null);
    assert.deepEqual(options.map(o => o.project), ["/fixture/t3-home/scratch"]);
    assert.ok(options.every(o => o.runtimeMode === "auto" && o.thread === undefined));
    assert.match(options[0].brief, /Deployment started/);
    assert.doesNotMatch(options[0].brief, /PAYLOAD_FIELD_MUST_STAY_PRIVATE|message.new9[012]|"number": 1[,\n]/);
    assert.doesNotMatch(options[0].brief, /Manual excerpt/);
    assert.deepEqual(world.calls.filter(c => c.startsWith("exangelos ack")), [
      "exangelos ack sub_1 --through 1", "exangelos ack sub_1 --through 2",
    ]);
    for (const acked of r.log.filter(l => l.name.startsWith("ack-"))) {
      const pending = r.log.find(l => l.name === `pending/${acked.name.slice(4)}`);
      assert.ok(pending && r.log.indexOf(pending) < r.log.indexOf(acked));
    }
    assert.ok(r.log.some(l => l.value?.schema === "t3wf/note" && l.value.owner === null && l.value.slug.startsWith("deliver-")));
    assert.ok(!world.calls.some(c => c.startsWith("t3 thread ")));
  } finally {
    if (previous === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = previous;
  }
});

test("v15 replay reuses pending evidence, cursor acknowledgement, classifier result and note keys", async () => {
  const prior = { step: T3.step, wait: T3.wait, agent: T3.agent };
  const journal = new Map();
  const receipts = [];
  const cached = (kind, primitive) => (name, ...args) => Effect.gen(function* () {
    const key = `${kind}/${name}`;
    if (journal.has(key)) return journal.get(key);
    const value = yield* primitive(name, ...args);
    journal.set(key, value);
    if (kind === "agent") receipts.push(key);
    return value;
  });
  T3.step = Object.assign(cached("step", prior.step), { try: prior.step.try });
  T3.wait = cached("wait", prior.wait);
  T3.agent = Object.assign(cached("agent", prior.agent), { try: cached("agent", prior.agent.try) });
  try {
    const now = at("2026-12-07T10:00:00Z");
    const world = makeWorld();
    const module = CW + "?test=receipt-replay";
    const payload = { ...SLACK, ownerThread: undefined, until: new Date(now + 180000).toISOString() };
    const first = await run(module, "conversationWatchV44", payload, sc(now, [[1, wake(1, "message.new")]]), world);
    assert.equal(first.error, null);
    const noteSteps = [...journal.keys()].filter(k => k.startsWith("step/note/deliver-"));
    assert.equal(noteSteps.length, 1);
    const note = journal.get(noteSteps[0]);
    assert.equal(note.wake, false);
    const commandCount = world.calls.filter(c => c.startsWith("exangelos ack")).length;
    assert.equal(commandCount, 1);
    const replay = await runWorkflow(module, "conversationWatchV44", payload, sc(now, []));
    assert.equal(world.sendCount, 0);
    assert.equal(replay.error, null);
    assert.equal(replay.stopped.reason, first.stopped.reason);
    assert.deepEqual([...journal.keys()].filter(k => k.startsWith("step/note/deliver-")), noteSteps);
    assert.equal(journal.get(noteSteps[0]), note);
    assert.equal(receipts.length, 1);
    assert.equal(world.calls.filter(c => c.startsWith("exangelos ack")).length, commandCount);
  } finally {
    Object.assign(T3, prior);
  }
});

test("a legacy thread target must be verifiably silent before cancellation", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const w = makeWorld({ threads: { owner1: [] } });
  w.subs.push(...legacy(["sub_legacy"]));
  const exec = w.exec;
  w.exec = (cmd, args) => args[0]==="retarget" && args[1]==="sub_legacy" ? "{}" : exec(cmd,args);
  const payload = { ...SLACK, replaces: ["sub_legacy"], until: new Date(t0 + 3 * 3600e3).toISOString() };
  const result = await run(CW,"conversationWatchV44",payload,sc(t0,[[1,wake(1,"message.new")]]),w);
  assert.equal(result.error,null);
  assert.equal(w.calls.some(c=>c.startsWith("exangelos cancel sub_legacy")),false);
  assert.equal(w.sendCount,0);
  assert.equal(result.log.find(l=>l.name==="retire-legacy-1").value[0].cancelled,false);
});

test("conversation-watch drains the whole pre-cutoff batch exactly once after a window sleep", async () => {
  const t0 = at("2026-12-07T05:00:00Z");
  const until = "2026-12-07T06:00:00Z";
  const world = makeWorld({ threads: { owner1: [] } });
  world.classify = () => ({ matches: [] });
  const second = wake(2,"message.new",{occurredAt:"2026-12-07T06:30:00+01:00"});
  const r = await run(CW, "conversationWatchV44", {...SLACK, hours:HOURS, until},
    sc(t0, [[1,wake(1,"message.new")],[1800e3,second],[1810e3,second]]),world);
  assert.equal(r.error,null);
  assert.deepEqual(r.log.filter(l=>l.kind==="agent").map(l=>l.eventNumbersInBrief),[[1,2]]);
  assert.deepEqual(world.calls.filter(c=>c.startsWith("exangelos ack")),
    ["exangelos ack sub_1 --through 1","exangelos ack sub_1 --through 2"]);
  assert.equal(coverageNotes(r).some(text=>text.includes("Coverage gap")),false);
});
test("conversation-watch keeps pre-cutoff events drained after the window sleep and never acknowledges past a gap", async () => {
  const t0 = at("2026-12-07T05:00:00Z");
  const until = "2026-12-07T06:00:00Z";
  const world = makeWorld({ threads: { owner1: [] } });
  world.classify = () => ({ matches: [] });
  const early = n => wake(n, "message.new", {occurredAt:"2026-12-07T05:30:00Z"});
  const mixed = { ...early(2), events:[early(2).events[0],wake(3,"message.new").events[0],
    wake(4,"message.new",{occurredAt:"2026-12-07T06:10:00Z"}).events[0]], through:4 };
  const r = await run(CW, "conversationWatchV44", {...SLACK, hours:HOURS, until},
    sc(t0, [[1,wake(1,"message.new")],[1800e3,mixed],[2000e3,early(5)]]), world);
  assert.equal(r.error,null);
  assert.deepEqual(r.log.filter(l=>l.kind==="agent").map(l=>l.eventNumbersInBrief),[[1,2]]);
  assert.deepEqual(world.calls.filter(c=>c.startsWith("exangelos ack")),
    ["exangelos ack sub_1 --through 1","exangelos ack sub_1 --through 2"]);
  const gaps=r.log.filter(l=>l.value?.schema==="t3wf/note" && l.value.text.includes("Coverage gap"));
  assert.deepEqual(gaps.map(l=>l.value.wake),[false]);
  assert.match(gaps[0].value.text,/sub_1/);
});

for (const [name, payload] of [["owned", SLACK], ["ownerless", SOLO]]) {
  test("conversation-watch ("+name+") drains buffered events when a reader crosses the deadline", async () => {
    const start = at("2026-12-07T10:00:00Z");
    const until = "2026-12-07T12:00:00Z";
    const world = makeWorld({ threads: { owner1: [] } });
    const pause = () => {
      globalThis.__SC.now = start + 3*3600e3;
      return { summary:"ok", report:true, questions:[], matches:[] };
    };
    world.classify = pause;
    const early = wake(2,"message.new",{occurredAt:"2026-12-07T10:30:00Z"});
    const mixed = { ...early, through:3, events:[...early.events, ...wake(3,"message.new",{occurredAt:until}).events] };
    const r = await run(CW,"conversationWatchV44",{...payload,until},
      sc(start,[[1,wake(1,"message.new")],[1800e3,mixed],[1900e3,early],[2000e3,manual(4,"message.new")]],{agentValue:pause}),world);
    assert.equal(r.error,null);
    assert.equal(r.stopped?.reason,"until passed");
    assert.deepEqual(r.log.filter(l=>l.kind==="agent").map(l=>l.eventNumbersInBrief),[[1],[2]]);
    assert.deepEqual(world.calls.filter(c=>c.startsWith("exangelos ack")),
      ["exangelos ack sub_1 --through 1","exangelos ack sub_1 --through 2"]);
    assert.ok(r.log.some(l=>l.name.startsWith("pending/") && l.value?.events?.[0]?.number===2));
    assert.ok(r.log.some(l=>l.value?.text?.includes("Coverage gap on sub_1")));
  });
}

for (const [name, payload] of [["owned", SLACK], ["ownerless", SOLO]]) for (const backlog of [false, true]) {
  test("conversation-watch ("+name+") drains through an offline "+(backlog?"backlog":"upkeep")+" deadline",async()=>{
    const start=at("2026-12-07T10:00:00Z"), until="2026-12-07T12:00:00Z";
    const world=makeWorld({threads:{owner1:[]}});
    let reading=false, failures=0;
    const read=()=>{
      if (!reading) {
        reading=true;
        globalThis.__SC.now=start+600e3;
        if(backlog) Object.assign(world.subs[0],{state:{_tag:"Paused",reason:{_tag:"BacklogCount"}},ackedThrough:1,lastNumber:3});
      }
      return {summary:"ok",report:true,questions:[],matches:[]};
    };
    world.classify=read;
    const exec=world.exec;
    world.exec=(cmd,args)=>{
      if(cmd==="exangelos" && reading && (!backlog || args[0]==="events") && Date.now()<Date.parse(until)) {
        failures++;
        throw Error("no Exangelos daemon is running");
      }
      return exec(cmd,args);
    };
    const early=wake(2,"message.new",{occurredAt:"2026-12-07T10:05:00Z"});
    const r=await run(CW,"conversationWatchV44",{...payload,until},
      sc(start,[[1,wake(1,"message.new")],[300e3,early]],{agentValue:read}),world);
    assert.ok(failures>0);
    assert.equal(r.error,null);
    assert.equal(r.stopped?.reason,"until passed");
    assert.deepEqual(r.log.filter(l=>l.kind==="agent").map(l=>l.eventNumbersInBrief),[[1],[2]]);
    assert.ok(r.log.some(l=>l.name.startsWith("pending/") && l.value?.events?.[0]?.number===2));
    assert.deepEqual(world.calls.filter(c=>c.startsWith("exangelos ack")),
      ["exangelos ack sub_1 --through 1","exangelos ack sub_1 --through 2"]);
    if (backlog) assert.ok(r.log.some(l=>l.value?.text?.includes("Coverage gap on sub_1") && l.value?.text.includes("backlog")));
  });
}

test("await-release reports an unconfirmed release deadline on a lost connection",async()=>{
  const start=at("2026-12-07T10:00:00Z"), until="2026-12-07T10:02:00Z";
  const world=makeWorld({threads:{owner1:[]}});
  const exec=world.exec;
  let disconnected=false;
  world.exec=(cmd,args)=>{
    if(cmd==="exangelos" && world.subs.length && Date.now()<Date.parse(until)) {
      disconnected=true;throw Error("no Exangelos daemon is running");
    }
    return exec(cmd,args);
  };
  const r=await run(AR,"awaitReleaseV27",
    {kind:"repo",repo:"o/r",pattern:"v1.*",intent:"i",until},sc(start,[]),world);
  assert.ok(disconnected);
  assert.equal(r.error,null);
  assert.ok(r.log.some(l=>l.value?.schema==="t3wf/note" && /Coverage (impaired|gap)/.test(l.value.text)));
  assert.deepEqual(names(r,"agent"),[]);
});

const offlineStart=at("2026-12-07T10:00:00Z");
const offlineEnd="2026-12-07T12:00:00Z";
const offlineRepo={kind:"repo",repo:"o/r",pattern:"v1.*",intent:"i",until:offlineEnd};
for(const release of [false,true]) {
  test((release?"await-release":"conversation-watch")+" reports an acknowledgement stalled beyond the cutoff",async()=>{
    const world=makeWorld({threads:{owner1:[]}});
    const exec=world.exec;
    let down=false;
    world.exec=(cmd,args)=>{
      if(cmd==="exangelos" && (down || args[0]==="ack") && Date.now()<offlineStart+4*3600000) {
        down=true;
        throw Error("no Exangelos daemon is running");
      }
      return exec(cmd,args);
    };
    world.classify=()=>({matches:[]});
    const wakes=[[300000,wake(1,release?"workflow.started":"message.new",{occurredAt:"2026-12-07T10:05:00Z"})]];
    if(release) wakes.push([301000,wake(2,"tag.created",{occurredAt:"2026-12-07T10:05:01Z",summary:"v1.2",payload:{tag:"v1.2",ref:"v1.2",name:"v1.2"}})]);
    const r=await run(release?AR:CW,release?"awaitReleaseV27":"conversationWatchV44",
      release?offlineRepo:{...SLACK,until:offlineEnd},sc(offlineStart,wakes),world);
    assert.ok(down);
    assert.equal(r.error,null);
    assert.equal(world.sendCount,0);
    assert.ok(coverageNotes(r).some(text=>/Coverage gap on sub_1.*acknowledg/i.test(text)));
    if(release) {
      assert.ok(coverageNotes(r).some(text=>text.includes("shipped in v1.2") || text.includes("tag.created #2")));
      assert.deepEqual(names(r,"agent"),[]);
    }
  });
}
for(const [name, payload] of [["owned", SLACK], ["ownerless", SOLO]]) {
  test("conversation-watch ("+name+") flags unread connector backlog on return after the deadline",async()=>{
    const w=makeWorld({threads:{owner1:[]}});
    const exec=w.exec;
    w.exec=(cmd,args)=>{
      if (cmd==="exangelos" && w.subs.length && Date.now()>=Date.parse(offlineEnd))
        Object.assign(w.subs[0],{state:{_tag:"Paused",reason:{_tag:"BacklogCount"}},ackedThrough:1,lastNumber:3});
      return exec(cmd,args);
    };
    const r=await run(CW,"conversationWatchV44",
      {...payload,until:offlineEnd},sc(offlineStart,[]),w);
    assert.equal(r.error,null);
    assert.ok(coverageNotes(r).some(text=>/sub_1.*backlog/i.test(text)));
    assert.deepEqual(names(r,"agent"),[]);
    assert.equal(w.sendCount,0);
  });
  test("conversation-watch ("+name+") recomputes remaining wait after upkeep reconnects",async()=>{
    const w=makeWorld({threads:{owner1:[]}});
    const exec=w.exec;
    w.exec=(cmd,args)=>{
      if(cmd==="exangelos" && w.subs.length && Date.now()<offlineStart+105*60000)
        throw Error("no Exangelos daemon is running");
      return exec(cmd,args);
    };
    const scenario=sc(offlineStart,[]);
    const r=await run(CW,"conversationWatchV44",
      {...payload,until:offlineEnd},scenario,w);
    assert.equal(r.error,null);
    assert.equal(r.stopped?.reason,"until passed");
    assert.ok(scenario.now <= Date.parse(offlineEnd)+2000);
    assert.deepEqual(names(r,"agent"),[]);
  });
}
test("await-release leaves an out of scope tag unconfirmed after shutdown",async()=>{
  const w=makeWorld({threads:{owner1:[]}});
  const r=await run(AR,"awaitReleaseV27",offlineRepo,
    sc(offlineStart,[[2*3600000,wake(1,"tag.created",{occurredAt:offlineEnd,summary:"v1.2",payload:{tag:"v1.2",ref:"v1.2",name:"v1.2"}})]]),w);
  assert.equal(r.error,null);
  assert.equal(w.sendCount,0);
  assert.ok(coverageNotes(r).some(text=>/Coverage gap on sub_1/.test(text)));
  assert.ok(!w.calls.some(c=>c.startsWith("exangelos ack")));
  assert.ok(!r.log.some(l=>l.name==="note/release"));
  assert.deepEqual(names(r,"agent"),[]);
});

const preCutoffTag = (n=1) => wake(n,"tag.created",{occurredAt:"2026-12-07T11:00:00Z",
  summary:"v1.2",payload:{tag:"v1.2",ref:"v1.2",name:"v1.2"}});
const jumpAfterCutoff = (w,scenario,paused=false) => {
  const exec=w.exec;
  let jumped=false;
  w.exec=(cmd,args)=>{
    if(!jumped && cmd==="exangelos" && args[0]==="list" && w.subs.length){
      jumped=true;
      scenario.now=offlineStart+5*3600000;
      if(paused) Object.assign(w.subs[0],{state:{_tag:"Paused",reason:{_tag:"Actor",actor:{_tag:"Human"}}},ackedThrough:0,lastNumber:1});
    }
    if(jumped && paused && cmd==="exangelos" && args[0]==="show")
      return JSON.stringify({subscription:w.subs[0],changes:[{kind:"create"},{kind:"pause",by:"human",actor:{_tag:"Human"}}]});
    return exec(cmd,args);
  };
};
test("await-release preserves the matching release in a mixed cutoff batch",async()=>{
  const w=makeWorld();
  const mixed=preCutoffTag();
  mixed.events.push({number:2,type:"tag.created",occurredAt:"2026-12-07T12:00:05Z",payload:{tag:"v1.3",ref:"v1.3",name:"v1.3"}});
  mixed.through=2;
  const r=await run(AR,"awaitReleaseV27",offlineRepo,sc(offlineStart,[[2*3600000,mixed]]),w);
  assert.equal(r.error,null);
  assert.match(r.log.find(l=>l.name==="note/release")?.value.text??"",/shipped in v1\.2/);
  assert.deepEqual(w.calls.filter(c=>c.startsWith("exangelos ack")),["exangelos ack sub_1 --through 1"]);
  assert.ok(coverageNotes(r).some(text=>/Coverage gap on sub_1.*2/.test(text)));
  assert.ok(r.log.some(l=>l.name.startsWith("pending/")&&l.value?.through===1));
  assert.deepEqual(names(r,"agent"),[]);
});
test("await-release drains a buffered tag when offline upkeep expires",async()=>{
  const w=makeWorld(), exec=w.exec;
  const scenario=sc(offlineStart,[[300000,wake(1,"workflow.started",{occurredAt:"2026-12-07T10:05:00Z"})],[3600000,preCutoffTag(2)]]);
  let first=false;
  w.exec=(cmd,args)=>{
    if(cmd==="exangelos") {
      if(args[0]==="ack") first=true;
      else if(first&&Date.now()<Date.parse(offlineEnd)) {
        scenario.now+=60000;
        throw Error("no Exangelos daemon is running");
      }
    }
    return exec(cmd,args);
  };
  const r=await run(AR,"awaitReleaseV27",offlineRepo,scenario,w);
  assert.equal(r.error,null);
  assert.match(r.log.find(l=>l.name==="note/release")?.value.text??"",/shipped in v1\.2/);
  assert.ok(coverageNotes(r).some(text=>/Coverage (impaired|gap)/.test(text)));
  assert.deepEqual(names(r,"agent"),[]);
});
test("await-release takes a pre-pause buffered tag without resuming the paused watch",async()=>{
  const w=makeWorld();
  const scenario=sc(offlineStart,[[3600000,preCutoffTag()]]);
  jumpAfterCutoff(w,scenario,true);
  const r=await run(AR,"awaitReleaseV27",offlineRepo,scenario,w);
  assert.equal(r.error,null);
  assert.match(r.log.find(l=>l.name==="note/release")?.value.text??"",/shipped in v1\.2/);
  assert.equal(w.calls.some(c=>/^exangelos (renew|resume)/.test(c)),false);
  assert.equal(w.sendCount,0);
});
for (const kind of ["tag","branch","plan"]) {
  for(const during of [false,true]) test("await-release rejects a late "+kind+" check after shutdown "+(during?"during":"before")+" the lookup",async()=>{
    const plan=kind==="plan", branch=kind==="branch";
    const p=plan?{kind:"jira",jira:"AB-1",repo:"o/r",intent:"i",until:offlineEnd}:
      {...offlineRepo,sha:"abcdef1234567890",...(branch?{branches:["release/*"]}:{})};
    const event=plan?wake(1,"field.changed",{occurredAt:"2026-12-07T11:00:00Z",payload:{fieldId:"fixVersions",fromString:null,toString:"Kit 42.70.0"}}):
      branch?wake(1,"branch.moved",{occurredAt:"2026-12-07T11:00:00Z",payload:{name:"release/1"}}):preCutoffTag();
    const scenario=sc(offlineStart,[[3600000,event]]);
    let reads=0;
    const w=makeWorld({gh:a=>{
      if(a.at(-1).includes("html_url")) return ""; // the start check, long before the cutoff
      if(a[1]==="graphql") return JSON.stringify({data:{repository:{object:{oid:"a".repeat(40),committedDate:offlineEnd},refs:{pageInfo:{hasNextPage:false},nodes:[]}}}}); // and its tags
      reads++;
      scenario.now=offlineStart+5*3600000;
      return String(a[1]).includes("releases?per_page")?"v42.70.0\n":"behind\n";
    }});
    if(!during) jumpAfterCutoff(w,scenario);
    const r=await run(AR,"awaitReleaseV27",p,scenario,w);
    assert.equal(r.error,null);
    assert.equal(r.log.some(l=>l.name==="note/release"),false);
    assert.ok(coverageNotes(r).some(t=>/Coverage gap on sub_1/.test(t)));
    assert.ok(during?reads>0:reads===0);
    assert.deepEqual(names(r,"agent"),[]);
  });
}

// An optional read is not the lifetime of the watch. When it cannot finish in
// time, reports must still include confirmed releases from the durable channel.
for (const kind of ["manual","backlog"]) test("await-release drains a genuine release after an offline "+kind+" read expires", async()=>{
  let failures = 0;
  const w=makeWorld({gh:()=>{failures++;throw Error("error connecting to api.github.com")}});
  const exec=w.exec;
  w.exec=(cmd,args)=>{
    if (kind==="backlog" && cmd==="exangelos") {
      if(args[0]==="list" && w.subs.length && !failures)
        Object.assign(w.subs[0],{state:{_tag:"Paused",reason:{_tag:"BacklogCount"}},ackedThrough:0,lastNumber:1});
      if(args[0]==="events"){failures++;throw Error("no Exangelos daemon is running");}
    }
    return exec(cmd,args);
  };
  const wakes=[[3600000,preCutoffTag()]];
  if(kind==="manual") wakes.unshift([1,manual(7,"tag.created",{occurredAt:"2026-12-07T10:00:00Z",payload:{name:"v1.1"}})]);
  const scenario=sc(offlineStart,wakes);
  const r=await run(AR,"awaitReleaseV27",offlineRepo,scenario,w);
  assert.equal(r.error,null);
  assert.ok(failures>0);
  assert.ok(scenario.now>=Date.parse(offlineEnd));
  assert.ok(coverageNotes(r).some(text=>text.includes("Coverage gap")));
  assert.match(r.log.find(l=>l.name==="note/release")?.value.text??"",/shipped in v1\.2/);
  assert.ok(r.log.some(l=>l.name.startsWith("pending/release-")&&l.value?.events?.[0]?.number===1));
  assert.deepEqual(w.calls.filter(c=>c.startsWith("exangelos ack")),["exangelos ack sub_1 --through 1"]);
  assert.deepEqual(names(r,"agent"),[]);
  assert.equal(w.sendCount,0);
});

// ---------- status v1 ----------

const saidBy = (r) => statusTrail(r.log).map(({ value: v }) => [v.state, v.now]);
const REPO = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN };
const PLAN = { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN };
const planned = (n, change) => wake(n, "field.changed", { payload: { fieldId: "fixVersions", ...change } });

test("status: quiet watches record one waiting status across hourly waits", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const until = new Date(t0 + 48 * 3600e3).toISOString();
  for (const [mod, exp, payload, about, now, ended, connector] of [
    [CW, "conversationWatchV44", SLACK, "Slack conversation", "Waiting for new messages", "Watch period ended", "slack"],
    [CW, "conversationWatchV44", { ...SOLO, label: "Sample chat" }, "Sample chat", "Waiting for new messages", "Watch period ended", "slack"],
    [AR, "awaitReleaseV27", REPO, "o/r v1.*", "Waiting for a matching release", "Watch period ended, no release found", "github-repo"],
    [AR, "awaitReleaseV27", { ...REPO, pattern: undefined, sha: "a".repeat(40) }, "o/r", "Waiting for a release with the fix", "Watch period ended, no release found", "github-repo"],
    [AR, "awaitReleaseV27", { ...REPO, pattern: undefined, branches: ["release/*"] }, "o/r release/*", "Waiting for a matching branch", "Watch period ended, no release found", "github-repo"],
    [AR, "awaitReleaseV27", PLAN, "ABC-1", "Waiting for Jira to plan a version", "Watch period ended, no release found", "jira"],
  ]) {
    const r = await run(mod, exp, { ...payload, until }, sc(t0, []), makeWorld({ threads: { owner1: [] } }));
    const [start, waiting, last, end, ...rest] = checkStatus(r);
    assert.ok(names(r, "wait").filter((n) => n.startsWith("wake-")).length >= 47);
    assert.deepEqual(rest, []);
    assert.equal(start.watch, undefined, "nothing is claimed before the subscription is confirmed");
    assert.deepEqual([waiting.about, waiting.state, waiting.now, waiting.facts], [about, "waiting", now, undefined]);
    assert.deepEqual(waiting.watch, { channel: "wake-run-A", controls: true, monitorOnly: true, cancelStopsRun: true, connector });
    assert.equal(last.state, "working");
    assert.equal(end.now, ended);
    // The start of a conversation watch is no news. Topic tooling reads its owner from a step. A release watch notes only what it cannot see, and its end.
    const notes = r.log.filter((l) => l.value?.schema === "t3wf/note").map((l) => [l.name, l.value.owner]);
    const limited = payload.sha || payload.kind === "jira" || payload.pattern;
    if (mod === CW) assert.deepEqual(r.log.filter((l) => l.name === "original-owner").map((l) => l.value), payload.ownerThread ? ["owner1"] : []);
    assert.deepEqual(notes, mod === CW ? []
      : [...(limited ? [["note/announce", "owner1"]] : []), ["note/deadline", "owner1"]]);
    assert.deepEqual(names(r, "agent"), []);
  }
});

test("status: later waits return to the same waiting status and watch after messages", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const r = await run(CW, "conversationWatchV44", { ...SLACK, until: new Date(t0 + 8 * 3600e3).toISOString() },
    sc(t0, [[1, wake(1, "message.new")], [3 * 3600e3, wake(2, "message.new")]]), makeWorld({ threads: { owner1: [] } }));
  const batch = [["working", "Collecting new messages"], ["working", "Sorting new messages"], ["waiting", "Waiting for new messages"]];
  assert.deepEqual(saidBy(r), [["working", "Starting the conversation watch"], ["waiting", "Waiting for new messages"], ...batch, ...batch,
    ["working", "Checking for final messages"], ["done", "Watch period ended"]]);
  const waiting = checkStatus(r).filter((v) => v.state === "waiting");
  for (const v of waiting) assert.deepEqual(v.watch, waiting[0].watch);
});

for (const mode of ["reopens", "unsubscribed", "reworded", "expired"]) {
  test("a match when hours close during classification: " + mode, async () => {
    const start = at("2026-12-11T16:58:00Z"); // Friday evening in Prague
    const monday = at("2026-12-14T08:00:00Z");
    const until = mode === "expired" ? start + 3600000 : monday + 600000;
    const store = new Map(), world = makeWorld();
    const scenario = sc(start, [[1, wake(1,"message.new")]], {store});
    world.classify = brief => {
      scenario.now += 3 * 60000;
      return classifyAll(brief);
    };
    const seen = [];
    world.delivery = () => { seen.push(Date.now()); return "queued"; };
    const get = store.entries.bind(store);
    const disable = () => {
      if (mode === "reworded" && Date.now() >= monday) {
        store.set("conversation-watch/topics/run-A/owner1", {enabled:true, intent:"new criteria"});
      }
      if (mode === "unsubscribed" && Date.now() >= monday) {
        store.set("conversation-watch/topics/run-A/owner1", {enabled:false, intent:SLACK.intent});
      }
    };
    store.entries = function() { disable(); return get(); };
    store[Symbol.iterator] = store.entries;
    const r = await run(CW,"conversationWatchV44",{...SLACK,hours:HOURS,until:new Date(until).toISOString()},scenario,world);
    assert.equal(r.error,null);
    assert.equal(names(r,"agent").length,1);
    assert.equal(world.calls.filter(c=>c.startsWith("exangelos ack")).length,1);
    assert.deepEqual(seen,mode === "reopens" ? [monday] : []);
    if (mode !== "expired") assert.ok(names(r,"sleep").some(k=>k.startsWith("delivery-window-")));
    if (mode === "unsubscribed") assert.equal(reports(world).length,0);
    if (mode === "reworded") {
      assert.equal(reports(world).length,1);
      assert.match(reportTexts(world)[0],/topic changed/i);
    }
    if (mode === "expired") assert.match(reportTexts(world)[0],/working hours/);
  });
}

test("a topic edited while authenticating keeps every matched part in Reports without retrying", async () => {
  const start = at("2026-12-07T10:00:00Z");
  const w = wake(1,"message.new");
  w.events = Array.from({length:150},(_,i) => wake(i+1,"message.new").events[0]);
  w.through = w.events.length;
  const store = new Map(), world = makeWorld();
  world.classify = brief => ({matches:eventsIn(brief).map(e => ({
    topic:"T1",event:e.event, summary:"Request " + e.event + " " + "x".repeat(240),uncertain:false,
  }))});
  let attempts = 0;
  world.delivery = () => {
    attempts++;
    store.set("conversation-watch/topics/run-A/owner1", {enabled:true, intent:"new criteria"});
    return "reworded";
  };
  const result = await run(CW,"conversationWatchV44",{...SLACK,until:new Date(start+300000).toISOString()},
    sc(start,[[1,w]],{store}),world);
  assert.equal(result.error,null);
  assert.equal(attempts,1);
  assert.equal(names(result,"agent").length,1);
  assert.equal(world.calls.filter(c=>c.startsWith("exangelos ack")).length,1);
  const saved = reportTexts(world).map(text => {
    const file = text.split("\n\nFull report on the workflow host\n\n")[1];
    if (!file) return text;
    assert.ok(file.startsWith(join(reportHome,"workflow-reports") + "/"));
    return readFileSync(file,"utf8");
  });
  assert.ok(saved.length>1 && saved.every(t=>/topic changed/i.test(t)));
  assert.deepEqual(saved.flatMap(t=>[...t.matchAll(/Request (\d+)/g)].map(m=>Number(m[1]))),w.events.map(e=>e.number));
  assert.match(saidBy(result).at(-1)[1],/may be missing/);
});

for (const crosses of [false,true]) test("a large batch is delivered once across replay, closing mid-batch: "+crosses, async () => {
  const prior = {step:T3.step, wait:T3.wait, agent:T3.agent};
  const journal = new Map();
  const cached = (kind, fn) => (name, ...args) => Effect.gen(function* () {
    const key = kind + "/" + name;
    if (journal.has(key)) return journal.get(key);
    const result = yield* fn(name, ...args);
    journal.set(key, result);
    return result;
  });
  T3.step = Object.assign(cached("step",prior.step),{try:prior.step.try});
  T3.wait = cached("wait",prior.wait);
  T3.agent = Object.assign(cached("agent",prior.agent),{try:cached("agent",prior.agent.try)});
  try {
    const start = at("2026-12-11T16:58:00Z");
    const open = at("2026-12-14T08:00:00Z");
    const w = wake(1,"message.new");
    w.events = Array.from({length:150},(_,i) => wake(i+1,"message.new").events[0]);
    w.through = w.events.length;
    const world = makeWorld();
    world.classify = brief => ({matches:eventsIn(brief).map(e => ({
      topic:"T1",event:e.event, summary:"Request " + e.event + " " + "x".repeat(240),uncertain:false,
    }))});
    const mod = CW + "?test=chunk-replay-" + crosses;
    const payload = {...SLACK, hours:HOURS, until:new Date(crosses ? open+300000 : start+300000).toISOString()};
    const scenario = sc(start,[[1,w]]);
    const times=[];
    world.delivery = () => {
      times.push(Date.now());
      if (crosses && times.length===1) scenario.now+=3*60000;
      return "queued";
    };
    const first = await run(mod,"conversationWatchV44",payload,scenario,world);
    assert.ok(times[0]<start+120000);
    if (crosses) assert.ok(times.slice(1).every(t=>t===open));
    assert.equal(names(first,"sleep").filter(n=>n.startsWith("delivery-window")).length,crosses ? 1 : 0);
    assert.equal(first.error,null);
    assert.equal(names(first,"agent").length,1);
    const deliveries = structuredClone(world.deliveries);
    assert.ok(deliveries.length>=2 && deliveries.length<=3);
    assert.ok(deliveries.every(d=>d.summary.length<=31000 && d.sources.length && d.owner===SLACK.ownerThread));
    assert.deepEqual(deliveries.flatMap(d=>d.sources),w.events.map(e=>JSON.stringify([w.subscription,e.number])));
    assert.deepEqual(deliveries.flatMap(d=>[...d.summary.matchAll(/Request (\d+)/g)].map(m=>Number(m[1]))),w.events.map(e=>e.number));
    assert.equal(reports(world).length,deliveries.length);
    assert.equal(new Set(reports(world).map(n=>n.slug)).size,deliveries.length);
    const keys = [...journal.keys()];
    const replay = await runWorkflow(mod,"conversationWatchV44",payload,sc(start+24*3600000,[]));
    assert.equal(replay.error,null);
    assert.deepEqual([...journal.keys()],keys);
    assert.deepEqual(world.deliveries,deliveries);
    assert.equal(world.calls.filter(c=>c.startsWith("exangelos ack")).length,1);
  } finally { Object.assign(T3,prior); }
});

test("status: an outside-hours cutoff preserves the report without an owner wake", async () => {
  const t0 = at("2026-12-07T05:00:00Z");
  const world = makeWorld();
  const r = await run(CW, "conversationWatchV44", { ...SLACK, hours:HOURS, until:new Date(t0+3600000).toISOString() },
    sc(t0, [[1,wake(1,"message.new")]]), world);
  assert.deepEqual(names(r,"ask"),[]);
  assert.equal(world.deliveries,undefined);
  assert.ok(saidBy(r).some(([,text])=>text.includes("Holding new messages")));
  assert.match(reportTexts(world)[0], /working hours/);
});

test("status: a run that finds another watcher claims no subscription", async () => {
  const world = makeWorld({ runStatus: { "run-live": "running" } });
  const store = new Map([["conversation-watch/lease/slack:shared", { runId: "run-live" }]]);
  world.subjectOf = () => "slack:shared";
  const r = await run(CW, "conversationWatchV44", SLACK, sc(at("2026-12-07T10:00:00Z"), [], { store }), world, "run-B");
  assert.equal(r.stopped.kind, "skip");
  assert.deepEqual(saidBy(r), [["working", "Starting the conversation watch"], ["done", "Already watched by another run"]]);
  assert.ok(checkStatus(r).every((v) => !v.watch));
});

test("status: a planned version is a neutral fact, dropped with the plan, and never shown as a checked fix", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  let published = false;
  const world = makeWorld({ threads: { owner1: [] }, gh: () => published ? "v1.2.3" : "" });
  world.onExec = () => { published = globalThis.__SC.now > t0 + 9 * 3600e3; };
  const r = await run(AR, "awaitReleaseV27", PLAN, sc(t0, [
    [1, planned(1, { toString: "1.2.3" })], [4 * 3600e3, planned(2, { fromString: "1.2.3", toString: "" })],
    [8 * 3600e3, planned(3, { toString: "1.2.3" })],
  ]), world);
  assert.equal(r.result.version, "v1.2.3");
  const fact = [{ label: "Planned version", value: "1.2.3", ok: null }];
  assert.deepEqual(checkStatus(r).map((v) => [v.now, v.facts]), [
    ["Starting the release watch", undefined], ["Waiting for Jira to plan a version", undefined],
    ["Waiting for the planned version to ship", fact], ["Waiting for Jira to plan a version", undefined],
    ["Waiting for the planned version to ship", fact], ["Recording the release", fact],
    ["Found v1.2.3", [{ label: "Fix", value: "Not checked", ok: null }]]]);
});

test("status: only a release checked for the commit says the fix is included", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const [compare, last] of [["behind", ["done", "Fix found in v1.2.3"]], ["ahead", ["done", "Watch period ended, no release found"]]]) {
    const world = makeWorld({ threads: { owner1: [] }, gh: () => compare });
    const r = await run(AR, "awaitReleaseV27", { ...REPO, sha: "a".repeat(40), until: new Date(t0 + 3 * 3600e3).toISOString() },
      sc(t0, [[1, wake(1, "tag.created", { payload: { name: "v1.2.3" } })]]), world);
    assert.deepEqual(saidBy(r).at(-1), last);
    assert.deepEqual(checkStatus(r).at(-1).facts, compare === "behind" ? [{ label: "Fix", value: "Included", ok: true }] : undefined);
  }
});

test("status: an outage and its recovery are shown once, and only a release watch calls it a gap", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const [mod, exp, payload, down, goal, ended] of [
    [CW, "conversationWatchV44", SLACK, "Waiting for Slack access to recover", "Waiting for new messages", "Watch period ended"],
    [AR, "awaitReleaseV27", REPO, "Waiting for GitHub access to recover", "Waiting for a matching release", "Watch ended; releases may be missing"],
  ]) {
    const w = makeWorld({ threads: { owner1: [] } });
    w.onExec = () => {
      const hour = (globalThis.__SC.now - t0) / 3600e3;
      if (w.subs[0]) w.subs[0].observation = hour >= 2 && hour < 6 ? { since: new Date(t0 + 1.5 * 3600e3).toISOString() } : undefined;
    };
    const r = await run(mod, exp, { ...payload, until: new Date(t0 + 12 * 3600e3).toISOString() }, sc(t0, []), w);
    const said = saidBy(r);
    assert.deepEqual(said.slice(1, 4), [["waiting", goal], ["waiting", down], ["waiting", goal]]);
    assert.equal(said.length, 6);
    assert.deepEqual(said.at(-1), ["done", ended]);
    if (mod === CW) assert.deepEqual(r.log.filter((l) => l.name.startsWith("note/")), [], "an outage without a loss is no news");
  }
});

test("status: a full replay requests the same steps in order and keeps every recorded status and time", async () => {
  const prior = { step: T3.step, wait: T3.wait, agent: T3.agent, sleep: T3.sleep, ask: T3.ask, start: T3.start };
  let journal, asked;
  const cached = (kind, primitive) => (name, ...args) => Effect.gen(function* () {
    const key = kind + "/" + name;
    asked.push(key);
    if (!journal.has(key)) journal.set(key, yield* primitive(name, ...args));
    return journal.get(key);
  });
  for (const kind of ["step", "wait", "agent"]) T3[kind] = Object.assign(cached(kind, prior[kind]), { try: kind === "agent" ? cached(kind, prior.agent.try) : prior[kind].try });
  for (const kind of ["sleep", "ask"]) T3[kind] = cached(kind, prior[kind]);
  try {
    const t0 = at("2026-12-07T05:00:00Z");
    const until = new Date(t0 + 12 * 3600e3).toISOString();
    const messages = () => [[1, wake(1, "message.new")], [6 * 3600e3, wake(2, "message.new")]];
    for (const [mod, exp, payload, wakes] of [
      [CW, "conversationWatchV44", { ...SLACK, hours: HOURS, until }, messages],
      [CW, "conversationWatchV44", { ...SOLO, until }, messages],
      [AR, "awaitReleaseV27", { ...REPO, until }, () => [[5 * 3600e3, wake(1, "tag.created", { payload: { name: "v1.2.3" } })]]],
      [AR, "awaitReleaseV27", { ...PLAN, until }, () => [[1, planned(1, { toString: "1.2.3" })]]],
    ]) {
      journal = new Map();
      asked = [];
      const world = makeWorld({ threads: { owner1: [] } });
      const first = await run(mod + "?test=status-replay", exp, payload, sc(t0, wakes()), world);
      assert.equal(first.error, null);
      const order = asked;
      const dispatches = structuredClone(world.deliveries);
      const recorded = JSON.stringify([...journal]);
      assert.ok([...journal.keys()].filter((k) => k.startsWith("step/status/")).length >= 4);
      asked = [];
      routeExec(world);
      const replay = await runWorkflow(mod + "?test=status-replay", exp, payload, sc(t0 + 48 * 3600e3, []));
      assert.deepEqual(asked, order);
      assert.deepEqual(world.deliveries, dispatches);
      assert.equal(JSON.stringify([...journal]), recorded);
      assert.deepEqual([replay.stopped, replay.result, replay.error], [first.stopped, first.result, null]);
      // This harness journals no failed attempt, so the read of T3's records, which don't exist here, is tried again.
      assert.deepEqual(replay.log.filter((l) => ["step", "wait", "agent", "sleep", "ask"].includes(l.kind) && l.name !== "earlier-reports"), []);
    }
  } finally {
    Object.assign(T3, prior);
  }
});

test("a later Slack detail record cannot resend an uncertain delivery mixed with a new message",async()=>{
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld();
  world.delivery = () => "unconfirmed";
  const payload = {messageTs:"1700000000.123456"};
  const r = await run(CW,"conversationWatchV44",{...SLACK,until:new Date(t0+3600000).toISOString()},
    sc(t0,[[1,wake(1,"message.new",{payload})],
      [60000,wake(2,"message.new",{payload:{...payload,delivery:"details"}})],
      [60001,wake(3,"message.new")]]),world);
  assert.equal(r.error,null);
  assert.deepEqual(world.deliveries.map(d => d.summary),["update message.new1","update message.new3"]);
});
