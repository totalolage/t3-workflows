// Scenario tests: the version-2 workflow bodies run against a mock T3 runtime and mock CLIs (test/support/mock.mjs).
// Each test names the review finding it covers: F1..F10 are the round-1 findings, R2-1..R2-6 the round-2 ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { install, makeWorld, routeExec, runWorkflow, wake, manual, names, similarRefusal } from "./support/mock.mjs";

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
const runNotes = new WeakMap();
const run = async (mod, exp, payload, scenario, world, runId = "run-A") => {
  routeExec(world);
  const result = await runWorkflow(mod, exp, payload, scenario, runId);
  runNotes.set(world, result.log.filter(l => l.value?.schema === "t3wf/note").map(l => l.value));
  assert.equal(world.sendCount, 0, "workflows never send to an owner thread");
  return result;
};
const tagSets = (r) => r.log.filter((l) => l.kind === "tags").map((l) => l.tags);
const reports = (world, owner = "owner1") => (runNotes.get(world) ?? []).filter(n => n.owner === owner &&
  /^(?:deliver-|final-deliver|topic-deliver-|release$|heads-up-|retire-note)/.test(n.slug));
const reportTexts = (world, owner) => reports(world, owner).map(n => n.text);
const legacy = (ids) => ids.map((id) => ({ id, connector: "slack", subject: "slack:legacy", wakeTarget: { harness: "t3", sessionId: "x" }, state: { _tag: "Active" } }));
const sc = (t0, wakes, extra = {}) => ({ now: t0, wakes: wakes.map(([ms, w]) => ({ at: t0 + ms, wake: w })), ...extra });

// ---------- conversation-watch ----------

test("conversation-watch v6 replay and ownerless v7 and v8 keep the single canonical tag step", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const [exp, ownerThread] of [["conversationWatchV6", "owner1"], ["conversationWatchV7", undefined], ["conversationWatchV2", undefined]]) {
    const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123" });
    const r = await run(CW, exp, { ...SLACK, ownerThread, until: new Date(t0 + 1000).toISOString() }, sc(t0, []), world);
    assert.equal(r.error, null);
    assert.equal(r.opts.version, ownerThread ? 6 : exp === "conversationWatchV7" ? 7 : 8);
    assert.deepEqual(tagSets(r), [["conversation-watch", "slack", "conv:slack:abc123"]]);
    assert.ok(r.log.findIndex((l) => l.name === "subscribe") < r.log.findIndex((l) => l.kind === "tags"));
  }
});

test("F7 wakes buffered overnight are summarised once, in one batch", async () => {
  const t0 = at("2026-12-07T05:00:00Z"); // Mon 06:00 Prague, window opens 09:00
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, hours: HOURS, until: new Date(t0 + 24 * 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new")], [30 * 60e3, wake(2, "message.new")], [2 * 3600e3, wake(3, "message.new")]]), world);
  const summaries = r.log.filter((l) => l.kind === "agent" && l.name.startsWith("summary-"));
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].eventNumbersInBrief, [1, 2, 3]);
  assert.equal(reports(world).filter(n => n.slug.startsWith("deliver-")).length, 1);
  assert.ok(names(r, "sleep").some((n) => n.startsWith("window-")));
});

test("F6 Slack: 'stop watching' does not start a final reader", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(
    CW,
    "conversationWatchV2",
    { ...SLACK, until: new Date(t0 + 6 * 3600e3).toISOString() },
    sc(t0, [[1, wake(1, "message.new")]], {
      askChoice: () => "stop watching",
      agentValue: (name) => (name === "final-check" ? { report: true, summary: "x", questions: [], verified: false, detail: "Slack read tool refused" } : { report: true, summary: "Q", questions: [{ question: "Can you review?", author: "A", link: null }] }),
    }),
    world,
  );
  assert.deepEqual(r.stopped, { kind: "stop", reason: "Stopped by user" });
  assert.ok(!names(r, "agent").includes("final-check"));
  const note = r.log.find(l => l.name === "note/final-note");
  assert.equal(note, undefined);
});

test("F6 Slack: deadline summarises only buffered events", async () => {
  const t0 = at("2026-12-07T05:00:00Z"); // window closed; the run ends at 07:00 before it opens
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, hours: HOURS, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new")]]), world);
  assert.deepEqual(r.stopped, { kind: "stop", reason: "until passed" });
  const final = r.log.find((l) => l.name === "pending-events");
  assert.ok(final, "buffered events delivered");
  assert.match(final.brief, /"number": 1/);
  assert.doesNotMatch(final.brief, /check for messages since/);
  assert.equal(reports(world).filter(n => n.slug === "final-deliver").length, 1);
});

test("F6 Slack: quiet deadlines never launch readers", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [], { agentValue: (name) => (name === "final-check" ? { __fail: "agent timed out" } : undefined) }), world);
  assert.equal(r.stopped.reason, "until passed");
  assert.deepEqual(names(r, "agent"), []);
});

test("F6 Slack: the wake limit ends without a reader", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV2", SLACK, sc(t0, []), world);
  assert.deepEqual(r.stopped, { kind: "stop", reason: "wake limit" });
  assert.ok(!names(r, "agent").includes("final-check"));
});

test("F9 Teams: no direct read, no final check, one honest line in each delivered summary", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(
    CW,
    "conversationWatchV2",
    { ...SLACK, connector: "teams", selection: "scope-teams1", until: new Date(t0 + 3600e3).toISOString() },
    sc(t0, [[1, wake(1, "message.reply")]]),
    world,
  );
  const brief = r.log.find((l) => l.name === "summary-2").brief;
  assert.match(brief, /only the supplied excerpts/);
  assert.doesNotMatch(brief, /Microsoft 365|M365|connector for Teams/i);
  assert.ok(!names(r, "agent").includes("final-check"));
  const delivered = reports(world).find(n => n.slug === "deliver-2").text;
  assert.match(delivered, /Teams: summarised from the Exangelos event excerpts only; the full message text was not read\./);
});

test("F10 a hand-sent wake never retires a legacy subscription, a real one does and the cancellation is read back", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const payload = { ...SLACK, replaces: ["sub_legacy"], until: new Date(t0 + 3 * 3600e3).toISOString() };
  const w1 = makeWorld({ threads: { owner1: [] } });
  w1.subs.push(...legacy(["sub_legacy"]));
  const r1 = await run(CW, "conversationWatchV2", payload, sc(t0, [[1, manual(1, "message.new")]]), w1);
  assert.ok(reports(w1).some(n => n.slug === "deliver-2"), "the manual wake was delivered");
  assert.equal(names(r1, "step").filter((n) => n.startsWith("retire-legacy")).length, 0);
  assert.ok(!w1.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));

  const w2 = makeWorld({ threads: { owner1: [] } });
  w2.subs.push(...legacy(["sub_legacy"]));
  const r2 = await run(CW, "conversationWatchV2", payload, sc(t0, [[1, wake(1, "message.new")]]), w2);
  const step = r2.log.find((l) => l.kind === "step" && l.name === "retire-legacy-1");
  assert.deepEqual(step.value, [{ id: "sub_legacy", state: "Cancelled", cancelled: true, note: "" }]);
  const order = w2.calls.filter((c) => /exangelos (show|retarget|cancel) sub_legacy/.test(c)).map((c) => c.split(" ")[1]);
  assert.deepEqual(order, ["show", "retarget", "show", "cancel", "show"]);
  const deliverAt = r2.log.findIndex(l => l.name === "note/deliver-2");
  assert.ok(deliverAt >= 0 && deliverAt < r2.log.indexOf(step));
});

test("F10 the start notice alone never retires; nor does a real wake the agent judged not worth reporting", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  world.subs.push(...legacy(["sub_legacy"]));
  const r = await run(
    CW,
    "conversationWatchV2",
    { ...SLACK, replaces: ["sub_legacy"], until: new Date(t0 + 3600e3).toISOString() },
    sc(t0, [[1, wake(1, "message.new")]], { agentValue: () => ({ report: false, summary: "own message", questions: [] }) }),
    world,
  );
  assert.equal(world.sendCount, 0);
  assert.equal(names(r, "step").filter((n) => n.startsWith("retire-legacy")).length, 0);
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));
});

test("conversation notes do not read or wake the owner even with a legacy send ledger", async () => {
  const now = at("2026-12-07T10:00:00Z");
  for (const prior of ["sending", "sent"]) {
    const world = makeWorld();
    const store = new Map([["deliveries/conversation-watch/run-A/deliver-2", prior]]);
    const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(now + 3600000).toISOString() },
      sc(now, [[1, wake(1, "message.new")]], { store }), world);
    const note = r.log.find(l => l.name === "note/deliver-2").value;
    assert.equal(note.owner, "owner1");
    assert.equal(note.wake, false);
    assert.equal(store.get("deliveries/conversation-watch/run-A/deliver-2"), prior);
    assert.ok(!world.calls.some(c => c.startsWith("t3 thread ")));
  }
});

test("F8 Exangelos refusing a near-duplicate that another live run owns: this run skips and has nothing to cancel", async () => {
  const world = makeWorld({ threads: { owner1: [] }, refuseSubscribe: () => similarRefusal("sub_0") });
  world.subs.push({ id: "sub_0", connector: "slack", subject: "slack:abc123", wakeTarget: { harness: "t3-workflow", sessionId: "run-A/conversation-watch/wake-run-A" }, state: { _tag: "Active" } });
  const r = await run(CW, "conversationWatchV2", SLACK, sc(at("2026-12-07T10:00:00Z"), []), world, "run-B");
  assert.equal(r.stopped.kind, "skip");
  assert.match(r.stopped.reason, /run run-A already watches/);
  assert.deepEqual(tagSets(r), [["conversation-watch", "slack", "owner:owner1"]]);
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel")));
  assert.equal(world.sendCount, 0);
});

test("F8 a refusal naming some other subscription (a legacy watch not in `replaces`) is an error, not a skip", async () => {
  const world = makeWorld({ threads: { owner1: [] }, refuseSubscribe: () => similarRefusal("sub_9") });
  world.subs.push({ id: "sub_9", connector: "slack", subject: "slack:abc123", wakeTarget: { harness: "t3", sessionId: "thread-1" }, state: { _tag: "Active" } });
  const r = await run(CW, "conversationWatchV2", SLACK, sc(at("2026-12-07T10:00:00Z"), []), world, "run-B");
  assert.match(r.error, /exangelos subscribe .* failed: .*sub_9/);
});

test("F8 identity is the canonical subject: a link run and a scope-id run for one conversation are one", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123", runStatus: { "run-A": "running" } }); // link and scope id resolve alike
  world.subs.push({ id: "sub_0", connector: "slack", subject: "slack:abc123", wakeTarget: { harness: "t3-workflow", sessionId: "run-A/conversation-watch/wake-run-A" }, state: { _tag: "Active" } });
  const store = new Map([["conversation-watch/lease/slack:abc123", { runId: "run-A" }]]); // run-A holds the conversation
  const r = await run(CW, "conversationWatchV2", { ...SLACK, selection: "scope-abc123" }, sc(t0, [], { store }), world, "run-B");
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
  const r = await run(CW, "conversationWatchV2", SLACK, sc(at("2026-12-07T10:00:00Z"), [], { until: new Date(at("2026-12-07T10:00:00Z") + 1000).toISOString() }), world);
  assert.deepEqual(tagSets(r).at(-1), ["conversation-watch", "slack", "conv:slack:fromlist", "owner:owner1"]);
});

test("remindAfter shortens the reminder sleep; the default is one day", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const ask = (choice) => (name) => (name === "question-1" ? "remind tomorrow" : choice);
  const q = { report: true, summary: "Q", questions: [{ question: "Can you review?", author: "A", link: null }] };
  const go = async (extra) => {
    const world = makeWorld({ threads: { owner1: [] } });
    return run(CW, "conversationWatchV2", { ...SLACK, ...extra, until: new Date(t0 + 4 * 86400e3).toISOString() }, sc(t0, [[1, wake(1, "message.new")]], { askChoice: ask("handled"), agentValue: (n) => (n === "final-check" ? { report: false, summary: "", questions: [], verified: true, detail: "" } : q) }), world);
  };
  const short = await go({ remindAfter: "10 seconds" });
  assert.equal(short.log.find((l) => l.kind === "sleep" && l.name === "remind-1").ms, 10_000);
  assert.ok(short.log.some((l) => l.kind === "ask" && l.name === "question-1-again"), "the ask fires again after the short delay");
  const dflt = await go({});
  assert.equal(dflt.log.find((l) => l.kind === "sleep" && l.name === "remind-1").ms, 86_400_000);
});

// ---------- await-release ----------

const FIX = "abcdef1234567890abcdef1234567890abcdef12";
const THEN = { ownerThread: "owner1", brief: "go ahead" };
const REAL = (n, type, payload, link = "L") => wake(n, type, { payload, link });
const subscribeArgs = (world) => world.calls.find((c) => c.startsWith("exangelos subscribe"));

test("F3 jira + sha: only release.found completes; a fixVersions change does not", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const fv = { payload: { fieldId: "fixVersions", field: "Fix Version", from: null, fromString: null, to: "10001", toString: "11.70.0" } };
  const r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", sha: FIX, intent: "i", then: THEN, until: new Date(t0 + 4 * 3600e3).toISOString() }, sc(t0, [[1, wake(1, "field.changed", fv)], [2, wake(2, "release.found", { payload: { tag: "v11.70.0", url: "U", sha: FIX, repo: "o/r" }, link: "U" })]]), world);
  assert.equal(r.result.version, "v11.70.0");
  assert.match(subscribeArgs(world), /release\.found,github\.unavailable/);
  assert.deepEqual(tagSets(r), [["await-release", "jira", "ABC-1", "owner:owner1"]]);
  assert.ok(reportTexts(world).some((t) => t.includes("shipped in v11.70.0")));
});

test("F3 jira without sha needs repo, and without a release the run keeps waiting", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  let world = makeWorld({ threads: { owner1: [] } });
  const bad = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", intent: "i", then: THEN }, sc(t0, []), world);
  assert.match(bad.error, /kind jira without sha needs `repo`/);
  assert.equal(world.calls.filter((c) => c.startsWith("exangelos subscribe")).length, 0);

  world = makeWorld({ threads: { owner1: [] }, gh: () => "" }); // no release, no tag
  const fv = (to) => ({ payload: { fieldId: "fixVersions", field: "Fix Version", to: to ? "1" : null, toString: to } });
  const r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 5 * 3600e3).toISOString() }, sc(t0, [[1, wake(1, "field.changed", fv("SDK 11.70.0"))], [2, wake(2, "field.changed", fv(null))]]), world);
  assert.deepEqual(r.stopped, { kind: "stop", reason: "until passed without a release" });
  assert.equal(r.result, undefined);
  const notes = reportTexts(world);
  assert.ok(notes.some((t) => /plans 11\.70\.0 \(fixVersions\)\. That is not a release yet/.test(t)));
  assert.ok(!notes.some((t) => t.includes("shipped in")));
  assert.ok(names(r, "step").filter((n) => n.startsWith("poll-")).length >= 3, "re-checks the repo every hour while a version is planned");
});

test("F3 jira without sha completes once the repo publishes the planned version (found by the hourly check)", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  let polls = 0;
  const world = makeWorld({
    threads: { owner1: [] },
    gh: (args) => {
      if (String(args[1]).includes("releases?per_page")) return ++polls >= 3 ? "v11.69.0\nv11.70.0\n" : "v11.69.0\n";
      return "";
    },
  });
  const fv = { payload: { fieldId: "fixVersions", field: "Fix Version", to: "1", toString: "11.70.0" } };
  world.subs.push(...legacy(["sub_old"]));
  const r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, replaces: ["sub_old"] }, sc(t0, [[1, wake(1, "field.changed", fv)]]), world);
  assert.equal(r.result.version, "v11.70.0");
  assert.equal(r.result.real, true);
  assert.match(r.result.event, /Jira planned 11\.70\.0; o\/r has it as a release/);
  assert.ok(reportTexts(world).some((t) => t.includes("shipped in v11.70.0")));
});

test("F3 version names come from toString: a bare id in `to` is not a version", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const noName = { payload: { fieldId: "fixVersions", field: "Fix Version", to: "10001", toString: null } };
  const r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "field.changed", noName)]]), world);
  assert.ok(!reportTexts(world).some((t) => t.includes("plans")));
  assert.equal(r.result, undefined);
});

test("F4 branch globs: a branch head must contain the fix sha", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const compare = { "release/4.45": "behind", "release/4.46": "ahead" };
  const world = makeWorld({ threads: { owner1: [] }, gh: (args) => compare[decodeURIComponent(String(args[1]).split("/compare/")[1].split("...")[0])] + "\n" });
  const r = await run(
    AR,
    "awaitReleaseV2",
    { kind: "repo", repo: "o/r", branches: ["release/4.4*"], sha: FIX, intent: "i", then: THEN },
    sc(t0, [[1, wake(1, "branch.created", { payload: { name: "release/4.46", sha: "1" } })], [2, wake(2, "branch.moved", { payload: { name: "release/4.45", sha: "2", previous: "1" } })]]),
    world,
  );
  const args = subscribeArgs(world);
  assert.match(args, /branches=\["release\/4\.4\*"\]/);
  assert.match(args, /--types branch\.created,branch\.moved/);
  assert.doesNotMatch(args, /tags=/);
  assert.equal(r.result.version, "release/4.45");
  assert.deepEqual(names(r, "step").filter((n) => n.startsWith("contains-")), ["contains-1-0", "contains-2-0"]);
});

test("F4 repo + sha without a pattern watches every tag and release and checks containment", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, gh: (args) => (String(args[1]).includes("compare/v1.0.0...") ? "ahead\n" : "identical\n") });
  const r = await run(
    AR,
    "awaitReleaseV2",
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
  const r = await run(AR, "awaitReleaseV2", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN }, sc(t0, [[1, wake(1, "tag.created", { payload: { name: "v1.2.3", sha: "1" } })]]), world);
  assert.equal(r.result.version, "v1.2.3");
  assert.match(subscribeArgs(world), /tags=\["v1\.\*"\] releases=\["v1\.\*"\]/);
});

test("F5 an ownerless handoff stores a note and never starts a worktree", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const base = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i" };
  for (const project of [undefined, "proj-id", "/tmp/not-a-repo", "/repo"]) {
    const world = makeWorld();
    const r = await run(AR, "awaitReleaseV2", { ...base, then: { brief: "b", project } },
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
  const r1 = await run(AR, "awaitReleaseV2", payload, sc(t0, [[1, manual(1, "tag.created", ev)]]), w1);
  assert.equal(r1.result.real, false);
  assert.ok(!w1.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));
  assert.ok(reports(w1).some(n => n.slug === "release"), "delivered, but not retired");

  const w2 = makeWorld({ threads: { owner1: [] } });
  w2.subs.push(...legacy(["sub_legacy"]));
  const r2 = await run(AR, "awaitReleaseV2", payload, sc(t0, [[1, wake(1, "tag.created", ev)]]), w2);
  assert.equal(r2.result.real, true);
  assert.deepEqual(r2.log.find((l) => l.name === "retire-legacy").value, [{ id: "sub_legacy", state: "Cancelled", cancelled: true, note: "" }]);
});

test("a notice wake (paused, failing, ...) is neither processed nor acknowledged", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const notice = { ...wake(1, "tag.created", {}), reason: "Paused" }; // bare pending line, no payload
  const r = await run(AR, "awaitReleaseV2", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, notice]]), world);
  assert.equal(r.result, undefined);
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos ack")));
});

// ---------- review round 2 ----------

test("R2-1 jira + sha: a hand-sent release.found never completes, whatever GitHub says; the connector's own event does", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const base = { kind: "jira", jira: "ABC-1", repo: "o/r", sha: FIX, intent: "i", then: THEN, replaces: ["sub_legacy"], until: new Date(t0 + 4 * 3600e3).toISOString() };
  const claim = { payload: { tag: "v1.2.3", sha: FIX, repo: "o/r" } };
  // a hand-sent claim, even one GitHub would confirm: ignored, nothing delivered, nothing retired
  let world = makeWorld({ threads: { owner1: [] }, gh: () => "behind\n" });
  world.subs.push(...legacy(["sub_legacy"]));
  let r = await run(AR, "awaitReleaseV2", base, sc(t0, [[1, manual(1, "release.found", claim)]]), world);
  assert.equal(r.result, undefined, "not completed");
  assert.deepEqual(r.stopped, { kind: "stop", reason: "until passed without a release" });
  assert.ok(!reportTexts(world).some((t) => t.includes("shipped in")), "no shipped handoff");
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")), "nothing retired");
  assert.ok(!world.calls.some((c) => c.startsWith("gh ")), "GitHub is not consulted for a hand-sent claim");
  // the same event from the connector completes, with no extra GitHub call, and retires the legacy subscription
  world = makeWorld({ threads: { owner1: [] } });
  world.subs.push(...legacy(["sub_legacy"]));
  r = await run(AR, "awaitReleaseV2", base, sc(t0, [[1, wake(1, "release.found", claim)]]), world);
  assert.equal(r.result.version, "v1.2.3");
  assert.equal(r.result.real, true);
  assert.ok(!world.calls.some((c) => c.startsWith("gh ")));
  assert.ok(world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")));
  // a hand-sent event does not hide the real one that follows it
  world = makeWorld({ threads: { owner1: [] } });
  r = await run(AR, "awaitReleaseV2", { ...base, replaces: undefined }, sc(t0, [[1, manual(1, "release.found", claim)], [2, wake(1, "release.found", claim)]]), world);
  assert.equal(r.result.real, true);
});

test("R2-1 repo without sha: a hand-sent tag or branch event counts only when the ref exists", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const until = new Date(t0 + 3600e3).toISOString();
  let world = makeWorld({ threads: { owner1: [] }, gh: () => "" });
  let r = await run(AR, "awaitReleaseV2", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN, until }, sc(t0, [[1, manual(1, "tag.created", { payload: { name: "v1.2.3", sha: "1" } })]]), world);
  assert.equal(r.result, undefined);
  world = makeWorld({ threads: { owner1: [] }, gh: () => "refs/heads/release/4.45\n" });
  r = await run(AR, "awaitReleaseV2", { kind: "repo", repo: "o/r", branches: ["release/*"], intent: "i", then: THEN, until }, sc(t0, [[1, manual(1, "branch.created", { payload: { name: "release/4.45", sha: "1" } })]]), world);
  assert.equal(r.result.version, "release/4.45");
  assert.ok(world.calls.some((c) => c.includes("matching-refs/heads/release/4.45")));
});

test("R2-2 jira without sha: a version Jira withdrew or replaced is not announced as shipped", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const fv = (from, to) => ({ payload: { fieldId: "fixVersions", field: "Fix Version", from: null, fromString: from, to: null, toString: to } });
  // the release is published half an hour after the first events: the plan is already withdrawn by then
  const release = (names) => (args) => (String(args[1]).includes("releases?per_page") && Date.now() >= t0 + 30 * 60e3 ? names : "");
  const go = async (events, published) => {
    const world = makeWorld({ threads: { owner1: [] }, gh: release(published) });
    const r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 5 * 3600e3).toISOString() }, sc(t0, events.map((e, i) => [i + 1, wake(i + 1, "field.changed", e)])), world);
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
  let r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 3 * 3600e3).toISOString() }, sc(t0, [[1, together(fv(1, null, "v1.2.3"), fv(2, "v1.2.3", null))]]), world);
  assert.equal(r.result, undefined);
  assert.ok(!reportTexts(world).some((t) => t.includes("shipped in")));
  assert.equal(names(r, "step").filter((n) => n.startsWith("planned-") || n.startsWith("poll-")).length, 0, "no release lookup for a withdrawn version");
  assert.ok(!world.calls.some((c) => c.startsWith("gh ")));
  // the same two events, in the other order: withdrawn first (nothing to drop), then planned: that one is found
  world = makeWorld({ threads: { owner1: [] }, gh: published });
  r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN, until: new Date(t0 + 3 * 3600e3).toISOString() }, sc(t0, [[1, together(fv(1, "v1.2.3", null), fv(2, null, "v1.2.3"))]]), world);
  assert.equal(r.result.version, "v1.2.3");
});

test("R2-3 a paused notice with bare events does not hide the real event that follows (conversation-watch)", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const notice = { subscription: "sub_1", source: "exangelos", reason: "Paused", events: [{ number: 1, type: "message.new" }], through: 1 };
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, notice], [2, wake(1, "message.new", { summary: "the real one" })]]), world);
  const summaries = r.log.filter((l) => l.kind === "agent" && l.name.startsWith("summary-"));
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].eventNumbersInBrief, [1]);
  assert.match(summaries[0].brief, /the real one/);
  assert.equal(world.calls.filter((c) => c.startsWith("exangelos ack")).length, 1, "only the real wake is acknowledged");
});

test("R2-3 a hand-sent event with a high number does not hide a real event below it", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, manual(20, "message.new")], [2, wake(1, "message.new")]]), world);
  const summaries = r.log.filter((l) => l.kind === "agent" && l.name.startsWith("summary-"));
  const all = summaries.flatMap((s) => s.eventNumbersInBrief).sort((a, b) => a - b);
  assert.deepEqual(all, [1, 20], "both events were summarised");
  assert.deepEqual(world.calls.filter((c) => c.startsWith("exangelos ack")), ["exangelos ack sub_1 --through 1"], "the cursor moved only for the real event");
});

test("R2-4 two runs for one conversation: exactly one holds the lease, whatever order their steps interleave", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const store = new Map();
  const until = new Date(t0 + 1000).toISOString();
  const subjectOf = () => "slack:same";
  // the newer run reaches the lease first (the older run was slow to subscribe): it wins, the older run skips
  const wNew = makeWorld({ threads: { owner1: [] }, subjectOf });
  const rNew = await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), wNew, "run-NEW");
  assert.equal(rNew.stopped.reason, "until passed");
  assert.ok(names(rNew, "step").includes("note/announce"));
  // while run-NEW is live, the older run finds it and skips without announcing
  store.set("conversation-watch/lease/slack:same", { runId: "run-NEW" });
  const wOld = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-NEW": "waiting", "run-OLD": "running" } });
  const rOld = await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), wOld, "run-OLD");
  assert.deepEqual(rOld.stopped, { kind: "skip", reason: "run run-NEW already watches slack:same" });
  assert.equal(wOld.sendCount, 0);
  assert.ok(wOld.calls.some((c) => c.startsWith("exangelos cancel sub_1")), "the loser cancels its own subscription");
  // both can never lose: the holder's own claim succeeds again on a replay
  const wAgain = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-NEW": "waiting" } });
  const rAgain = await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), wAgain, "run-NEW");
  assert.ok(!rAgain.stopped || rAgain.stopped.kind !== "skip");
});

test("R2-4 a holder that is no longer live loses the lease; an ending run frees its own", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-DEAD" }]]);
  const subjectOf = () => "slack:same";
  const until = new Date(t0 + 1000).toISOString();
  const w1 = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-DEAD": "cancelled" } });
  const r1 = await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), w1, "run-B");
  assert.ok(r1.stopped.kind === "stop", "run-B took the lease over and watched");
  assert.equal(store.has("conversation-watch/lease/slack:same"), false, "and freed it when it ended");
  // a holder missing from the run list altogether is dead too
  store.set("conversation-watch/lease/slack:same", { runId: "run-GONE" });
  const w2 = makeWorld({ threads: { owner1: [] }, subjectOf }); // `t3 workflow show` says: not found
  const r2 = await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), w2, "run-C");
  assert.equal(r2.stopped.kind, "stop");
  // a skipped run frees nothing that belongs to somebody else
  store.set("conversation-watch/lease/slack:same", { runId: "run-LIVE" });
  const w3 = makeWorld({ threads: { owner1: [] }, subjectOf, runStatus: { "run-LIVE": "paused" } });
  await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), w3, "run-D");
  assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" });
});

test("R2-4 a holder lookup that fails for any reason but 'not found' fails the step: a live holder is never displaced on a guess", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-LIVE" }]]);
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: "database is locked" });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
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
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store, runs: () => crowd }), world, "run-D");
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
    const r = await run(AR, "awaitReleaseV2", payload, sc(t0, [[1, wake(1, "tag.created", ev)]]), w);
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
  const r = await run(CW, "conversationWatchV2", { ...SLACK, replaces: ["sub_legacy"], until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new")], [60e3, wake(2, "message.new")]]), w);
  assert.equal(r.log.filter((l) => l.kind === "step" && l.name.startsWith("retire-legacy-")).length, 2, "retried after the next real delivery");
  assert.equal(reports(w).filter(n => n.slug === "retire-note").length, 1, "one note");
  assert.match(reports(w).find(n => n.slug === "retire-note").text, /could not be cancelled and may deliver twice: sub_legacy \(Active\)/);
});

test("R2-6 the window drain takes every buffered wake, however many (no fixed cap)", async () => {
  const t0 = at("2026-12-07T05:00:00Z"); // window closed until 09:00 Prague
  const world = makeWorld({ threads: { owner1: [] } });
  const wakes = [[1, wake(1, "message.new")]];
  for (let n = 2; n <= 5100; n++) wakes.push([n, wake(n, "message.new")]);
  const r = await run(CW, "conversationWatchV2", { ...SLACK, hours: HOURS, until: new Date(t0 + 24 * 3600e3).toISOString() }, sc(t0, wakes), world);
  const summaries = r.log.filter((l) => l.kind === "agent" && l.name.startsWith("summary-"));
  assert.equal(summaries.length, 1, "one summary");
  assert.equal(summaries[0].eventNumbersInBrief.length, 5100);
  assert.deepEqual(summaries[0].eventNumbersInBrief.slice(0, 3), [1, 2, 3]);
});

// ---------- council follow-ups ----------

test("jira without sha: a published version is reported as such, not as proof that the fix is in it", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, gh: (args) => (String(args[1]).includes("releases?per_page") ? "v11.70.0\n" : "") });
  const fv = { payload: { fieldId: "fixVersions", field: "Fix Version", to: "1", toString: "SDK 11.70.0" } };
  const r = await run(AR, "awaitReleaseV2", { kind: "jira", jira: "ABC-1", repo: "o/r", intent: "i", then: THEN }, sc(t0, [[1, wake(1, "field.changed", fv)]]), world);
  assert.match(r.result.event, /The version is published; without a sha its contents are not checked for the fix/);
  assert.ok(reportTexts(world).some((t) => t.includes("without a sha its contents are not checked")));
});

test("await-release: the wake limit is recorded without waking an agent", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(AR, "awaitReleaseV2", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "i", then: THEN }, sc(t0, []), world);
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
  const r = await run(AR, "awaitReleaseV2", base, sc(t0, [[1, wake(1, "release.found", { ...claim, summary: "foreign" }, "sub_other")]]), world);
  assert.equal(r.result, undefined, "not completed by someone else's subscription");
  assert.ok(!reportTexts(world).some((t) => t.includes("shipped in")));
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos cancel sub_legacy")), "nothing retired");
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos ack")), "the foreign wake is not acknowledged");
  // control: the same event on this run's own subscription completes (different tag, so the result says which wake did it)
  const world2 = makeWorld({ threads: { owner1: [] } });
  world2.subs.push(...legacy(["sub_legacy"]));
  const r2 = await run(AR, "awaitReleaseV2", base, sc(t0, [[1, wake(1, "release.found", { payload: { ...claim.payload, tag: "v-foreign" } }, "sub_other")], [2, wake(1, "release.found", { payload: { ...claim.payload, tag: "v-own" } }, "sub_1")]]), world2);
  assert.equal(r2.result.version, "v-own");
});

test("R4-1 a wake that names another subscription is not summarised or acknowledged (conversation-watch)", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 3600e3).toISOString() }, sc(t0, [[1, wake(1, "message.new", { summary: "foreign" }, "sub_other")], [2, wake(1, "message.new", { summary: "mine" }, "sub_1")]]), world);
  const summaries = r.log.filter((l) => l.kind === "agent" && l.name.startsWith("summary-"));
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
    const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
    assert.match(r.error, /cannot read run run-LIVE/, message);
    assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" }, `${message}: the live holder keeps the lease`);
    assert.equal(world.sendCount, 0, `${message}: nothing announced`);
  }
  // the real message for the queried run does take the lease over
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-GONE" }]]);
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: "Workflow run run-GONE was not found." });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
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
    const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-D");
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
    const r = await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), world, "run-D");
    assert.match(r.error ?? "", /cannot read run run-LIVE/, label);
    assert.deepEqual(store.get("conversation-watch/lease/slack:same"), { runId: "run-LIVE" }, `${label}: the live holder keeps the lease`);
    assert.equal(world.sendCount, 0, label);
  }
  // the real CLI ends its sentence with a newline and exits 1
  const store = new Map([["conversation-watch/lease/slack:same", { runId: "run-GONE" }]]);
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:same", runShowError: { stdout: "", stderr: "Workflow run run-GONE was not found.\n", exit: 1 } });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until }, sc(t0, [], { store }), world, "run-D");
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
    const r = await run(CW, "conversationWatchV2", { ...SLACK, intent: "same chat as sub_0" }, sc(at("2026-12-07T10:00:00Z"), []), world, "run-B");
    assert.equal(r.stopped, null, `${label}: no skip`);
    assert.match(r.error ?? "", /exangelos subscribe .* failed/, label);
    assert.equal(world.sendCount, 0, label);
  }
});

test("R7-2 the same holds for await-release, and a structured answer for another run's subscription still skips it", async () => {
  const other = { id: "sub_0", connector: "github", subject: "github:o/r", wakeTarget: { harness: "t3-workflow", sessionId: "run-A/await-release/wake-run-A" }, state: { _tag: "Active" } };
  const payload = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "same as sub_0", then: THEN };
  const t0 = at("2026-12-07T10:00:00Z");
  const generic = makeWorld({ threads: { owner1: [] }, refuseSubscribe: () => ({ stdout: JSON.stringify({ error: { _tag: "ParametersInvalid", message: "no" } }), stderr: "", exit: 1 }) });
  generic.subs.push(other);
  const r1 = await run(AR, "awaitReleaseV2", payload, sc(t0, []), generic, "run-B");
  assert.equal(r1.stopped, null);
  assert.match(r1.error ?? "", /exangelos subscribe .* failed/);
  const similar = makeWorld({ threads: { owner1: [] }, refuseSubscribe: () => similarRefusal("sub_0") });
  similar.subs.push(other);
  const r2 = await run(AR, "awaitReleaseV2", payload, sc(t0, []), similar, "run-B");
  assert.equal(r2.stopped.kind, "skip");
  assert.match(r2.stopped.reason, /run run-A already waits/);
});

// ---------- v4: pull-only subscribe, lease, then retarget ----------

test("V4 subscribes pull-only, claims the lease and only then retargets to the run", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123" });
  const store = new Map();
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store }), world, "run-A");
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
  const r = await run(CW, "conversationWatchV2", SLACK, sc(t0, [], { store }), world, "run-B");
  assert.deepEqual(r.stopped, { kind: "skip", reason: "run run-A already watches slack:abc123" });
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos retarget")), "no wake target is ever set");
  assert.equal(world.subs.find((s) => s.id === "sub_1").state._tag, "Cancelled", "onEnd cancels the marked pull-only subscription");
});

test("V4 a retried subscribe reuses this run's marked pull-only subscription instead of making a second", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  world.subs.push({ id: "sub_7", connector: "slack", subject: "slack:mine", wakeTarget: null, intent: "i (workflow conversation-watch) [conversation-watch run-A]", state: { _tag: "Active" } });
  const r = await run(CW, "conversationWatchV2", { ...SLACK, until: new Date(t0 + 1000).toISOString() }, sc(t0, [], { store: new Map() }), world, "run-A");
  assert.ok(!world.calls.some((c) => c.startsWith("exangelos subscribe")), "nothing new subscribed");
  assert.ok(world.calls.includes("exangelos retarget sub_7 --target t3-workflow:run-A/conversation-watch/wake-run-A"));
  assert.deepEqual(tagSets(r).at(-1), ["conversation-watch", "slack", "conv:slack:mine", "owner:owner1"]);
});

test("V4 a pull-only watcher in its own gap does not block: subscribe next to it and let the lease decide", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] }, subjectOf: () => "slack:abc123", runStatus: { "run-T": "running" } });
  world.subs.push({ id: "sub_9", connector: "slack", subject: "slack:abc123", wakeTarget: null, intent: "[ticket-verify run-T slot 1]", state: { _tag: "Active" } });
  world.refuseSubscribe = (_c, args) => (args.includes("--similar-ok") && args[args.indexOf("--similar-ok") + 1].split(",").includes("sub_9") ? null : similarRefusal("sub_9"));
  const store = new Map([["conversation-watch/lease/slack:abc123", { runId: "run-T" }]]);
  const r = await run(CW, "conversationWatchV2", SLACK, sc(t0, [], { store }), world, "run-B");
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
    if (args[0] === "resume") world.subs.find(s => s.id === args[1]).state = { _tag: "Active" };
    hook(world, args, store);
    return out;
  };
  const now = at("2026-12-07T10:00:00Z");
  const r = await run(CW, "conversationWatchV2", { ...SLACK, ...payload, until: new Date(now + 3600000).toISOString() }, sc(now, wakes, { store }), world);
  assert.equal(r.error, null);
  assert.equal(r.opts.version, 8);
  return { world, r };
}

const coverageNotes = r => r.log.filter(l => l.name.startsWith("note/") && l.value?.wake === false).map(l => l.value.text);
test("expired resumes in place and retains the subscription", async () => {
  const { world, r } = await recover({ _tag: "Expired" });
  assert.equal(world.subs.length, 1);
  assert.ok(world.calls.includes("exangelos resume sub_1"));
  assert.ok(coverageNotes(r).some(t => t.includes("Recovered") && t.includes("sub_1")));
});

test("connector loss replaces pull-only, ignores stale wakes and deduplicates replacement events", async () => {
  const event = wake(1, "message.new", {}, "sub_2");
  const { world } = await recover(outage, { wakes: [[1, wake(30, "message.new")], [2, event], [3, event]] });
  assert.equal(world.subs.length, 2);
  assert.ok(world.subs[1].args.includes("--pull-only"));
  assert.deepEqual(world.calls.filter(c => c.startsWith("exangelos ack")), ["exangelos ack sub_2 --through 1"]);
  assert.equal(reports(world).filter(n => n.slug.startsWith("deliver-")).length, 1);
});

test("deliberate pauses, cancellations and nonrecoverable ends never rearm", async () => {
  for (const state of [{ _tag: "Cancelled" }, { _tag: "Paused", reason: { _tag: "Actor" } }, { _tag: "Ended", reason: { _tag: "MaxEvents" } }]) {
    const { world, r } = await recover(state);
    assert.equal(world.subs.length, 1);
    assert.ok(!world.calls.some(c => c.startsWith("exangelos resume")));
    assert.match(r.stopped.reason, /Watch stopped/);
    assert.ok(!names(r, "agent").includes("final-check"));
  }
});

test("persistent connector timeouts stop and tell the owner", async () => {
  const { world, r } = await recover(outage, { hook(w, args) {
    if (args[0] === "retarget" && args[1] !== "sub_1") w.subs.at(-1).state = { _tag: "Ended", reason: { _tag: "Connector", reason: "timed out" } };
  } });
  assert.match(r.stopped.reason, /recovery unconfirmed/);
  assert.ok(r.log.some(l => l.name.startsWith("note/failure-")));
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
    if (args[0] === "retarget") w.subs.push({ id: "sub_stopped", intent: "[replaces sub_1 for run-A]", state: { _tag: "Cancelled" } });
  } });
  assert.equal(world.calls.filter(c => c.startsWith("exangelos subscribe")).length, 1);
  assert.match(r.stopped.reason, /replacement no longer active/);
});

test("expiry preserves an actor pause until an explicit resume", async () => {
  for (const kinds of [[], ["create", "pause", "ack"], ["create", "pause", "resume"]]) {
    const { world } = await recover({ _tag: "Expired" }, { changes: kinds.map(kind => ({ kind })) });
    assert.equal(world.calls.includes("exangelos resume sub_1"), kinds.at(-1) === "resume");
  }
});

test("persistent Teams observation outage warns once while the active subscription retries", async () => {
  const { world, r } = await recover({ _tag: "Active" }, {
    payload: { connector: "teams" }, wakes: [[20 * 60000, wake(1, "message.new")]],
    hook(w, args) {
      if (args[0] === "retarget") w.subs[0].observation = { category: "unavailable", since: new Date(Date.now()).toISOString() };
    },
  });
  assert.equal(coverageNotes(r).filter(m => m.includes("Coverage impaired")).length, 1);
  assert.equal(world.subs.length, 1);
  assert.equal(r.stopped.reason, "until passed");
  assert.ok(world.calls.includes("exangelos ack sub_1 --through 1"));
});

test("replay of unjournaled upkeep after retarget resumes the exact expired replacement once", async () => {
  const original = T3.step.try;
  let interrupted = false;
  T3.step.try = (name, opts, eff) => original(name, opts, name !== "upkeep-1" ? eff : Effect.promise(async () => {
    await assert.rejects(eff.run(), /confirmation interrupted/);
    return eff.run();
  }));
  try {
    const { world, r } = await recover(outage, { hook(w, args) {
      if (!interrupted && args[0] === "list" && w.subs[1]?.wakeTarget) {
        interrupted = true;
        w.subs[1].state = { _tag: "Expired" };
        throw new Error("confirmation interrupted");
      }
    } });
    assert.ok(interrupted);
    assert.equal(world.subs.length, 2);
    assert.equal(world.calls.filter(c => c.startsWith("exangelos retarget sub_2")).length, 1);
    assert.equal(world.calls.filter(c => c === "exangelos resume sub_2").length, 1);
    assert.equal(coverageNotes(r).filter(m => m.includes("Recovered")).length, 1);
  } finally { T3.step.try = original; }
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
  const r = await run(CW, "conversationWatchV2", { ...SLACK, connector: "teams", until: new Date(beginning + 3600000).toISOString() }, sc(beginning, []), world);
  assert.equal(r.error, null);
  assert.equal(r.stopped.reason, "until passed");
  assert.equal(coverageNotes(r).filter(m => m.includes("Coverage impaired")).length, 1);
  assert.ok(names(r, "step").includes("final-observation"));
  assert.ok(!world.calls.some(c => c.startsWith("exangelos resume")));
});

test("lease transfer during history lookup blocks resume of original and replayed replacement", async () => {
  for (const replacement of [false, true]) {
    const { world, r } = await recover(replacement ? outage : { _tag: "Expired" }, { hook(w, args, store) {
      if (replacement && args[0] === "retarget") w.subs.push({
        ...w.subs[0], id: "sub_2", state: { _tag: "Expired" },
        intent: "i [replaces sub_1 for run-A] [conversation-watch run-A]",
      });
      if (args[0] === "show" && args[1] === (replacement ? "sub_2" : "sub_1")) {
        store.set("conversation-watch/lease/" + w.subs[0].subject, { runId: "other" });
      }
    } });
    assert.match(r.stopped.reason, /lease lost/);
    assert.equal(world.subs.at(-1).state._tag, "Expired");
    assert.ok(!world.calls.some(c => c.startsWith("exangelos resume")));
  }
});

test("terminal Teams failure with cleared observation warns once and never rearms at deadline", async () => {
  const start = at("2026-12-07T10:00:00Z");
  const end = start + 3600000;
  for (const alreadyWarned of [false, true]) {
    const world = makeWorld({ threads: { owner1: [] } });
    const exec = world.exec;
    world.exec = (cmd, args) => {
      if (cmd === "exangelos" && args[0] === "list" && world.subs[0]) {
        const sub = world.subs[0];
        if (Date.now() >= end - 10000) {
          sub.state = { _tag: "Ended", reason: { _tag: "Connector", reason: "timed out" } };
          delete sub.observation;
        } else if (alreadyWarned || Date.now() > start) {
          sub.observation = { category: "unavailable", since: new Date(start - 3600000).toISOString() };
        }
      }
      return exec(cmd, args);
    };
    const notice = { subscription: "sub_1", source: "exangelos", connector: "teams", reason: "ended", events: [] };
    const r = await run(CW, "conversationWatchV2", { ...SLACK, connector: "teams", until: new Date(end).toISOString() },
      sc(start, [[end - start - 10000, notice]]), world);
    assert.equal(r.error, null);
    assert.equal(r.stopped.reason, "until passed");
    assert.equal(r.log.find(l => l.name === "final-observation").value, "connector-ended");
    assert.equal(coverageNotes(r).filter(m => m.includes("Coverage impaired")).length, 1);
    assert.equal(world.subs.length, 1);
    assert.ok(!world.calls.some(c => c.startsWith("exangelos resume")));
  }
});

const releaseTimeout = { _tag: "Ended", reason: { _tag: "Connector", reason: "Request timed out" } };
async function releaseScenario({ state, changes = ["create"], events = [], payload = {}, hook, gh, duration = 3600000 }) {
  const start = at("2026-12-07T10:00:00Z");
  const w = makeWorld({ threads: { owner1: [] }, gh });
  const exec = w.exec;
  w.exec = (cmd, args) => {
    if (cmd !== "exangelos") return exec(cmd, args);
    hook?.(w, args, Date.now() - start);
    const out = exec(cmd, args);
    if (args[0] === "subscribe" && w.subs.length === 1 && state) w.subs[0].state = state;
    if (args[0] === "show") return JSON.stringify({ subscription: w.subs.find(s => s.id === args[1]), changes: changes.map(kind => ({ kind })) });
    if (args[0] === "resume") w.subs.find(s => s.id === args[1]).state = { _tag: "Active" };
    return out;
  };
  const r = await run(AR, "awaitReleaseV2", { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "release", then: THEN,
    until: new Date(start + duration).toISOString(), ...payload }, sc(start, events), w);
  assert.equal(r.error, null);
  assert.equal(r.opts.version, 4);
  const warnings = r.log.filter(l => l.name?.startsWith("note/") && l.value.level === "warn");
  assert.ok(warnings.every(l => l.value.wake === false));
  assert.doesNotMatch(reportTexts(w).join(" "), /Recovered|Coverage impaired|watch stopped/);
  return { w, r, messages: [...reportTexts(w), ...warnings.map(l => l.value.text)] };
}

test("release recovery resumes ordinary expiry, preserves explicit stops and fails closed on missing history", async () => {
  for (const [state, changes, resume] of [
    [{ _tag: "Expired" }, ["create"], true],
    [{ _tag: "Expired" }, ["create", "pause", "resume"], true],
    [{ _tag: "Expired" }, ["create", "pause", "ack"], false],
    [{ _tag: "Expired" }, [], false],
    [{ _tag: "Cancelled" }, ["create"], false],
    [{ _tag: "Paused", reason: { _tag: "Actor" } }, ["create"], false],
    [{ _tag: "Ended", reason: { _tag: "MaxEvents" } }, ["create"], false],
  ]) {
    const { w, messages } = await releaseScenario({ state, changes });
    assert.equal(w.calls.includes("exangelos resume sub_1"), resume);
    assert.equal(w.subs.length, 1);
    assert.ok(messages.some(m => m.includes(resume ? "Recovered" : "watch stopped")));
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
  for (const state of ["Active", "Expired", "Cancelled"]) {
    const { w, messages } = await releaseScenario({ state: releaseTimeout, hook(w, args) {
      if (args[0] === "list" && w.subs.length === 1) w.subs.push({ ...w.subs[0], id: "sub_2",
        intent: "release [replaces sub_1 for run-A]", state: { _tag: state } });
    } });
    assert.equal(w.calls.filter(c => c.startsWith("exangelos subscribe")).length, 1);
    assert.equal(w.calls.includes("exangelos resume sub_2"), state === "Expired");
    assert.equal(messages.filter(m => m.includes("Recovered")).length, state === "Cancelled" ? 0 : 1);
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

test("release recovery retries an interrupted subscribe without a second replacement", async () => {
  const original = T3.step.try;
  let interrupted = false;
  T3.step.try = (name, opts, eff) => original(name, opts, name !== "upkeep-1" ? eff : Effect.promise(async () => {
    await assert.rejects(eff.run(), /interrupted/);
    return eff.run();
  }));
  try {
    const { w, messages } = await releaseScenario({ state: releaseTimeout, hook(w, args) {
      if (!interrupted && args[0] === "list" && w.subs.length === 2) {
        interrupted = true;
        w.subs[1].state = { _tag: "Expired" };
        throw new Error("interrupted");
      }
    } });
    assert.ok(interrupted);
    assert.equal(w.subs.length, 2);
    assert.equal(w.calls.filter(c => c === "exangelos resume sub_2").length, 1);
    assert.equal(messages.filter(m => m.includes("Recovered")).length, 1);
  } finally { T3.step.try = original; }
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
  assert.equal(messages.filter(m => m.includes("watch stopped")).length, 1);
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

test("release resume survives an interrupted readback with one warning across later checks", async () => {
  const original = T3.step.try;
  let interrupted = false;
  T3.step.try = (name, opts, eff) => original(name, opts, name !== "upkeep-1" ? eff : Effect.promise(async () => {
    await assert.rejects(eff.run(), /interrupted/);
    return eff.run();
  }));
  try {
    const { w, messages } = await releaseScenario({ state: { _tag: "Expired" }, duration: 7200000, hook(w, args) {
      if (!interrupted && args[0] === "list" && w.calls.includes("exangelos resume sub_1")) {
        interrupted = true;
        throw new Error("interrupted");
      }
    } });
    assert.ok(interrupted);
    assert.equal(w.calls.filter(c => c.startsWith("exangelos resume")).length, 1);
    assert.equal(messages.filter(m => m.includes("Recovered")).length, 1);
  } finally { T3.step.try = original; }
});

test("decision cards explain the request and actual actions on first ask and reminder, preserving v7", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const context = "Casey needs three DEV tokens via 1Password. Staging access remains unanswered.";
  const q = { author: "Casey", question: "yes <@U123|Sam> please share them", link: "https://example.org/reply" };
  const go = async (version) => {
    const cards = [];
    await run(CW, version, { ...SLACK, label: "DEMO-123", remindAfter: "10 seconds", until: new Date(t0 + 86400e3).toISOString() },
      sc(t0, [[1, wake(1, "message.new")]], {
        agentValue: (n, opts) => {
          if (n === "final-check") return { report: false, summary: "", questions: [], verified: true, detail: "" };
          if (version === "conversationWatchV2") assert.match(opts.brief, /standalone decision card/);
          return { report: true, summary: "Batch with unrelated updates", questions: [version === "conversationWatchV2" ? { ...q, context } : q] };
        },
        askChoice: (name, opts) => { cards.push(opts); return name === "question-1" ? "remind tomorrow" : "handled"; },
      }), makeWorld({ threads: { owner1: [] } }));
    return cards;
  };
  const cards = await go("conversationWatchV2");
  assert.equal(cards.length, 2);
  for (const card of cards) {
    assert.ok(card.title.includes(context));
    assert.match(card.title, /DEMO-123.*without sending a reply.*ends monitoring/);
    assert.doesNotMatch(card.title + card.data.body, /U123|unrelated/);
    assert.ok(card.data.body.includes(q.link));
    assert.equal(card.data.ownerThread, "owner1");
  }
  assert.match(cards[0].title, /again in 10 seconds/);
  assert.deepEqual(cards[0].choices, ["handled", "remind tomorrow", "stop watching"]);
  assert.match(cards[1].title, /^Reminder/);
  assert.doesNotMatch(cards[1].title, /Remind tomorrow/);
  assert.deepEqual(cards[1].choices, ["handled", "stop watching"]);
  const old = await go("conversationWatchV7");
  assert.equal(old[0].title, "Casey asks in DEMO-123: " + q.question);
  assert.equal(old[1].data.body, undefined);
});

test("blank card context never borrows batch text or raw quotes, including reminder and final report", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const cards = [];
  const secret = "SYNTHETIC_TEST_VALUE_NOT_REAL";
  const result = await run(CW, "conversationWatchV2", { ...SLACK, label: "Vault", remindAfter: "10 seconds" },
    sc(t0, [[1, wake(1, "message.new")]], {
      agentValue: (name, opts) => {
        assert.match(opts.brief, /Do not fetch secrets/);
        if (name === "final-check") return { report: true, verified: true, detail: "", summary: "DEV token " + secret, questions: [] };
        return { report: true, summary: "Unrelated QA meeting. API key=" + secret, questions: [{
          author: "Casey", context: "  ", question: "Please rotate " + secret, link: "https://example.org/reply?token=" + secret,
        }] };
      },
      askChoice: (name, opts) => { cards.push(opts); return name === "question-1" ? "remind tomorrow" : "stop watching"; },
    }), world);
  assert.equal(result.error, null);
  assert.equal(cards.length, 2);
  for (const card of cards) {
    assert.match(card.title, /Casey.*unclear/);
    assert.equal("question" in card.data, false);
    assert.doesNotMatch(JSON.stringify(card), /Unrelated|SYNTHETIC|Please rotate/);
  }
  assert.doesNotMatch(reportTexts(world).join(" "), /Final check/);
  assert.ok(!reportTexts(world).join(" ").includes(secret));
});

const credentialCases = ["qa-token", "SYNTHETIC_TEST_VALUE_NOT_REAL"].flatMap(secret =>
  ["DEV token", "**DEV token:**", "__DEV token__:", "*DEV token:*", "`DEV token`:"].map(label => ({ label, secret, value: "`" + secret + "`" })));
for (const [label, secret] of [["**Bearer**", "qa-token"], ["**DEV token** is", "qa-token"], ["**DEV token**", "SYNTHETIC_TEST_VALUE_NOT_REAL"]]) {
  credentialCases.push({ label, secret, value: secret });
}
for (const { label, secret, value } of credentialCases) {
  test(`cards and owner reports redact ${label} (${secret.length} chars) and keep only validated link parameters`, async () => {
    const t0 = at("2026-12-07T10:00:00Z");
    const world = makeWorld({ threads: { owner1: [] } });
    const cards = [];
    const summary = "Casey asks you to rotate " + label + " " + value + " via 1Password.";
    const clean = "https://example.slack.com/archives/C12345678/p123?thread_ts=1700000000.000001&cid=C12345678";
    const result = await run(CW, "conversationWatchV2", { ...SLACK, label: "Vault", remindAfter: "10 seconds" },
      sc(t0, [[1, wake(1, "message.new")]], {
        agentValue: name => name === "final-check"
          ? { report: true, verified: true, detail: "", summary, questions: [] }
          : { report: true, summary, questions: [{ author: "Casey", context: summary, question: summary,
              link: clean + "&thread_ts=" + secret + "&cid=" + secret }] },
        askChoice: (name, opts) => { cards.push(opts); return name === "question-1" ? "remind tomorrow" : "stop watching"; },
      }), world);
    assert.equal(result.error, null);
    assert.deepEqual(cards.map(card => card.data.body), [clean, clean]);
    const reports = reportTexts(world).filter(text => text.includes("rotate "));
    assert.equal(reports.length, 1);
    for (const text of [...cards.map(card => card.title), ...reports]) assert.match(text, /(?:DEV token )?\[redacted\] via 1Password/);
    assert.ok(!JSON.stringify([cards, reportTexts(world)]).includes(secret));
  });
}

const topicKey = owner => "conversation-watch/topics/run-A/" + owner;
const topicRun = async (connector, extra = {}) => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [], owner2: [] } });
  const store = new Map([[topicKey("owner2"), { enabled: true, intent: "saved-chart Vault" }]]);
  const children = [];
  T3.start = (workflow, payload, opts) => Effect.sync(() => { children.push({ workflow, payload, opts }); return { runId: opts.key }; });
  const events = ["lunch", "Dashboard Builder and saved-chart Vault", "those three are ready"];
  const wakes = events.map((summary, i) => [1 + i * 60_000, wake(i + 1, "message.new", { summary })]);
  wakes.push([125000, wake(3, "message.new", { summary: events[2] })]);
  world.classify = (brief, args) => {

    assert.equal(args.runtimeMode, "auto");
    assert.equal(args.interactionMode, undefined);
    const final = brief.includes("Final direct Slack read");
    const current = brief.split("New events:").at(-1);
    const indirect = current.includes("those three are ready");
    if (extra.classify) return extra.classify(brief, current);
    const match = (topic, text) => ({ topic, source: text, summary: text + " https://share.1password.com/s/PRIVATE **Bearer** qa-token",
      questions: [{ author: "Casey", context: "Casey asks about " + text, link: "https://share.1password.com/s/PRIVATE" }] });
    if (extra.unsubscribe && !final && !indirect && !current.includes("lunch")) store.set(topicKey("owner2"), { enabled: false, intent: "saved-chart Vault" });
    return { verified: true, matches: final || current.includes("lunch") ? [] :
      indirect ? [match("T2", "Vault ready")] : [match("T1", "Builder update"), match("T2", "Vault update"), match("T2", "Vault update"), match("owner1", "invalid")] };
  };
  const result = await run(CW, extra.workflow ?? "conversationWatchV9", {
    ...SLACK, readOnly: false, connector, intent: "Dashboard Builder only", until: new Date(t0 + 300000).toISOString(),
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
    assert.ok(agents[0].model.model === "claude-haiku-5-5");
    assert.ok(agents.every(a => !/owner1|owner2/.test(a.brief)));
    assert.match(agents[2].brief, /Earlier excerpts.*saved-chart Vault/);
    assert.equal(reportTexts(world).length, 1); // overlap only
    assert.equal(reportTexts(world, "owner2").length, 2);
    assert.match(reportTexts(world, "owner2")[1], /Vault ready/);
    assert.doesNotMatch(reportTexts(world).join(" "), /Vault|PRIVATE|qa-token/);
    assert.doesNotMatch(reportTexts(world, "owner2").join(" "), /Builder|PRIVATE|qa-token/);
    assert.deepEqual(children.map(c => c.payload.owner), ["owner1", "owner2", "owner2"]);
    assert.equal(new Set(children.map(c => c.opts.key)).size, 3);
    assert.ok(children.every(c => !c.payload.source.includes("PRIVATE")));
    assert.equal(result.log.filter(x => x.name === "subscribe").length, 1);
  });
}
test("a topic removed while classifying receives no update or decision", async () => {
  const { world, children, result } = await topicRun("teams", { unsubscribe: true });
  const latest = result.log.filter(x => x.kind === "agent" && x.name.startsWith("route-events-")).at(-1);
  assert.match(latest.brief, /Earlier excerpts.*Dashboard Builder and saved-chart Vault/);
  assert.doesNotMatch(latest.brief, /"topic":"T2"/);
  assert.equal(reportTexts(world, "owner2").length, 0);
  assert.deepEqual(children.map(c => c.payload.owner), ["owner1"]);
});
test("stop watching disables only that registration and stale answers cannot disable changed interests", async () => {
  const { store, children } = await topicRun("teams");
  const answer = async payload => runWorkflow(CW, "conversationTopicQuestion", payload, {
    now: 0, store, askChoice: () => "stop watching",
  });
  const result = await answer(children[0].payload);
  assert.equal(result.error, null);
  assert.equal(store.get(topicKey("owner1")).enabled, false);
  assert.equal(store.get(topicKey("owner2")).enabled, true);
  store.set(topicKey("owner2"), { enabled: true, intent: "new topic" });
  assert.equal((await answer(children[1].payload)).stopped.kind, "skip");
  assert.equal(store.get(topicKey("owner2")).enabled, true);
});

test("all registered conversation versions stay quiet through an empty Slack deadline", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const [file, exp] of [
    ["conversation-watch", "conversationWatch"],
    ["conversation-watch-v3-compat", "conversationWatchV2"],
    ["conversation-watch-v5-compat", "conversationWatchV2"],
    ...[6,7,2,9,10,11,12,13,14].map(v => ["conversation-watch-v2", "conversationWatchV"+v]),
  ]) {
    const world = makeWorld({ threads: { owner1: [] } });
    const result = await run(new URL("../"+file+".ts", import.meta.url).href, exp,
      {...SLACK, until: new Date(t0 + 300000).toISOString()}, sc(t0, []), world);
    assert.equal(result.error, null, file + exp + " " + result.error);
    assert.equal(result.stopped.reason, "until passed");
    assert.deepEqual(names(result, "agent"), []);
  }
});

test("questions deduplicate across batches and final check, with two distinct asks and scheme-less secrets withheld", async () => {
  const hidden = "share.1password.com/s/PRIVATE";
  const { world, children } = await topicRun("slack", { classify: () => ({ verified: true, matches: [{
    topic: "T2", summary: "Check " + hidden, questions: [
      { author: "Casey", context: "Confirm " + hidden, link: hidden },
      { author: "Casey", context: "Check staging", link: "https://x.slack.com/archives/D123456789/p1765100012000000" },
    ],
  }] }) });
  assert.equal(children.length, 2);
  assert.doesNotMatch(JSON.stringify([reportTexts(world, "owner2"), children.map(c => c.payload)]), /PRIVATE/);
});

test("an unavailable classifier fails the journal step before any batch can be cleared or next wake consumed", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  world.classify = () => { throw new Error("provider unavailable"); };
  const scenario = sc(t0, [[1, wake(1, "message.new")], [80000, wake(2, "message.new")]]);
  const result = await run(CW, "conversationWatchV9", SLACK, scenario, world);
  assert.match(result.error, /provider unavailable/);
  assert.ok(!scenario.wakes[1].taken);
  assert.equal(reportTexts(world).length, 0);
});

test("review: Slack permalink variants identify one ask across batches", async () => {
  const base = "https://x.slack.com/archives/D123456789/p1765100012000000";
  const { children } = await topicRun("slack", { classify: (brief, current) => ({
    verified: true, matches: current.includes("Dashboard Builder") || current.includes("those three are ready") ? [{
      topic: "T2", summary: "Check staging", questions: [{ author: "Casey", context: "Check staging",
        link: current.includes("those three are ready") ? base : base + "?thread_ts=1765100000.000000&cid=D123456789" }],
    }] : [],
  }) });
  assert.equal(children.length, 1, JSON.stringify(children.map(c => c.payload.source)));
});

test("review: subset of same-message questions does not hide a distinct ask", async () => {
  const link = "https://x.slack.com/archives/D123456789/p1765100012000000";
  const { children } = await topicRun("slack", { classify: (brief, current) => ({
    verified: true, matches: current.includes("Dashboard Builder") || current.includes("those three are ready") ? [{
      topic: "T2", summary: "Check requests", questions: [{
        author: "Casey", context: current.includes("those three are ready") ? "Approve production" : "Check staging", link,
      }],
    }] : [],
  }) });
  assert.deepEqual(children.map(c => c.payload.request), ["Check staging", "Approve production"]);
});

test("review: report is not resent when another event repeats same message and ask", async () => {
  const link = "https://x.slack.com/archives/D123456789/p1765100012000000";
  const { world } = await topicRun("slack", { classify: (brief, current) => ({
    verified: true, matches: current.includes("Dashboard Builder") || current.includes("those three are ready") ? [{
      topic: "T2", summary: "Check staging", questions: [{ author: "Casey", context: "Check staging", link }],
    }] : [],
  }) });
  const updates = reportTexts(world, "owner2");
  assert.equal(updates.length, 1, JSON.stringify(updates));
});

test("review: no Slack reader on empty final batch", async () => {
  let finalReads = 0;
  const { world } = await topicRun("slack", { classify: brief => {
    if (!brief.includes("Final direct Slack read")) return { verified: true, matches: [] };
    finalReads++;
    return finalReads === 1 ? { verified: false, matches: [] } :
      { verified: true, matches: [{ topic: "T2", summary: "Missed staging update", questions: [] }] };
  } });
  assert.equal(finalReads, 0);
});

test("reordered requests and partially repeated reports are independent of summary wording", async () => {
  const link = "https://x.slack.com/archives/D123456789/p1765100012000000";
  let i = 0;
  const { world, children } = await topicRun("slack", { classify: () => {
    i++;
    const first = i === 1;
    const source = link + (first ? "?thread_ts=1765100000.000000&cid=D123456789" : "");
    const questions = (first ? ["check staging", "grant access"] : ["grant access", "check staging", "verify DEV"])
      .map(requestKey => ({ requestKey, context: requestKey + " please " + i, author: "Casey", link: source }));
    return { verified: true, matches: [
      { topic: "T2", source, summary: first ? "Initial update" : "Repeated update", questions },
      ...(!first ? [{ topic: "T2", source: "message-two", summary: "Additional update", questions: [] }] : []),
    ] };
  } });
  assert.equal(children.length, 3);
  assert.equal(reportTexts(world, "owner2").length, 2);
  assert.match(reportTexts(world, "owner2")[1], /Additional update/);
  assert.doesNotMatch(reportTexts(world, "owner2")[1], /Repeated update|grant access/);
});

test("independent review: an edited source without a question link keeps an unchanged action identity", async () => {
  const link = "https://x.slack.com/archives/D123456789/p1765100012000000";
  const { world, children } = await topicRun("slack", { classify: (brief, current) => {
    const final = current.includes("those three are ready");
    return { verified: true, matches: final || current.includes("Dashboard Builder") ? [{
      topic: "T2", source: final ? link + "#edit-1765100013.000000" : link,
      summary: final ? "Staging verification deadline clarified" : "Check staging",
      questions: [{ author: "Casey", context: "Check staging", requestKey: "Check staging", link: null }],
    }] : [] };
  } });
  assert.equal(reportTexts(world, "owner2").length, 2, "edited source should still report");
  assert.equal(children.length, 1, JSON.stringify(children.map(c => c.payload.source)));
});

test("ownerless v10 pins each excerpt summary to Haiku, v9 keeps its model default", async () => {
  const t0 = at("2026-12-07T10:00:00Z");
  for (const exp of ["conversationWatchV9", "conversationWatchV10", "conversationWatchV11"]) {
    for (const wakes of [[], [[1, wake(1, "message.new")], [60000, wake(2, "message.new")]]]) {
      const result = await run(CW, exp, { ...SLACK, ownerThread: undefined, until: new Date(t0 + 300000).toISOString() },
        sc(t0, wakes), makeWorld());
      assert.equal(result.error, null);
      const reads = result.log.filter(l => l.kind === "agent");
      assert.equal(reads.length, wakes.length);
      if (!wakes.length) continue;
      assert.deepEqual(reads[0].model, exp === "conversationWatchV9" ? undefined : {
        instanceId: "claudeAgent", model: "claude-haiku-5-5",
        ...(exp === "conversationWatchV11" ? { options: [{ id: "effort", value: "xhigh" }] } : {}),
      });
      for (const read of reads.slice(1)) {
        assert.equal(read.reuseThread, null);
        assert.deepEqual(read.model, reads[0].model);
      }
    }
  }
});

test("shared topic routing uses one visible T3 turn per event batch with no reader prompt", async () => {
  for (const connector of ["slack", "teams"]) {
    for (const version of [9, 10, 11, 12, 13, 14]) {
      const { result } = await topicRun(connector, { workflow: "conversationWatchV" + version });
      assert.equal(result.opts.version, version);
      const calls = result.log.filter(x => x.kind === "agent");
      assert.equal(calls.length, 3);
      for (const { name, brief, model, eventNumbersInBrief } of calls) {
        assert.match(name, /^route-events-/);
        assert.equal(model.model, "claude-haiku-5-5");
        assert.equal(model.options?.[0].value, version >= 11 ? "xhigh" : undefined);
        assert.match(brief, /Use only supplied excerpts/);
        assert.doesNotMatch(brief, /slack_read|Final direct Slack read/);
        assert.ok(eventNumbersInBrief.length);
      }
    }
  }
});

test("watch agents run without a time limit", () => {
  assert.ok(agentOptions.length > 0);
  assert.deepEqual(agentOptions.filter((o) => "timeout" in o), []);
});

test("v13 ignores unattributed events without advancing the cursor", async () => {
  const now = at("2026-12-07T10:00:00Z");
  const world = makeWorld({ threads: { owner1: [] } });
  const event = wake(9, "message.new");
  delete event.source;
  const r = await run(CW, "conversationWatchV13", { ...SLACK, until: new Date(now + 3600000).toISOString() }, sc(now, [[1,event]]), world);
  assert.equal(r.error, null);
  assert.deepEqual(names(r, "agent"), []);
  assert.ok(!world.calls.some(c => c.startsWith("exangelos ack")));
  assert.deepEqual(reportTexts(world), []);
});

test("v13 ownerless summary uses auto mode and supplied excerpts only", async () => {
  const now = at("2026-12-07T10:00:00Z");
  const calls = [];
  const r = await run(CW, "conversationWatchV13", { ...SLACK, ownerThread: undefined, until: new Date(now + 3600000).toISOString() },
    sc(now, [[1, wake(1, "message.new")]], { agentValue: (_, opts) => { calls.push(opts); } }), makeWorld());
  assert.equal(r.error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runtimeMode, "auto");
  assert.match(calls[0].brief, /only the supplied excerpts/);
  assert.doesNotMatch(calls[0].brief, /slack_read|behind the event links/);
});

test("v14 filters foreign, unattributed and empty wakes, projects excerpts, and journals before acknowledging", async () => {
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
    const r = await run(CW, "conversationWatchV14", { ...SLACK, ownerThread: undefined, until: new Date(now + 180000).toISOString() }, scenario, world);
    assert.equal(r.error, null);
    assert.deepEqual(options.map(o => o.project), ["/fixture/t3-home/scratch", "/fixture/t3-home/scratch"]);
    assert.ok(options.every(o => o.runtimeMode === "auto" && o.thread === undefined));
    assert.match(options[0].brief, /Deployment started/);
    assert.doesNotMatch(options[0].brief, /PAYLOAD_FIELD_MUST_STAY_PRIVATE|message.new9[012]|"number": 1[,\n]/);
    assert.match(options[1].brief, /Manual excerpt/);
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

test("v14 decision-only matches name their owner in a separate ask and produce no topic update", async () => {
  const { children, result } = await topicRun("teams", {
    workflow: "conversationWatchV14",
    classify: (_, current) => ({ verified: false, matches: current.includes("Dashboard Builder") ? [{
      topic: "T2", source: "message-two", summary: "", questions: [{
        author: "A", context: "Resolve the request", requestKey: "resolve", link: null,
      }],
    }] : [] }),
  });
  assert.equal(children.length, 1);
  assert.equal(children[0].payload.owner, "owner2");
  assert.ok(tagSets(result).some(ts => ts.includes("owner:owner1") && ts.includes("owner:owner2")));
  assert.ok(!result.log.some(l => l.value?.slug?.startsWith("topic-deliver-")));
  const card = await runWorkflow(CW, "conversationTopicQuestion", children[0].payload, {
    now: 0, store: new Map([[topicKey("owner2"), { enabled: true, intent: children[0].payload.intent }]]),
  });
  assert.equal(card.error, null);
  assert.deepEqual(names(card, "ask"), ["question"]);
  assert.deepEqual(names(card, "agent"), []);
});

test("v14 replay reuses pending evidence, cursor acknowledgement, classifier result and note keys", async () => {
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
  T3.agent = Object.assign(cached("agent", prior.agent), { try: prior.agent.try });
  try {
    const now = at("2026-12-07T10:00:00Z");
    const world = makeWorld();
    const module = CW + "?test=receipt-replay";
    const payload = { ...SLACK, ownerThread: undefined, until: new Date(now + 180000).toISOString() };
    const first = await run(module, "conversationWatchV14", payload, sc(now, [[1, wake(1, "message.new")]]), world);
    assert.equal(first.error, null);
    const noteSteps = [...journal.keys()].filter(k => k.startsWith("step/note/deliver-"));
    assert.equal(noteSteps.length, 1);
    const note = journal.get(noteSteps[0]);
    assert.equal(note.wake, false);
    const commandCount = world.calls.filter(c => c.startsWith("exangelos ack")).length;
    assert.equal(commandCount, 1);
    const replay = await run(module, "conversationWatchV14", payload, sc(now, []), world);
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
  const result = await run(CW,"conversationWatchV2",payload,sc(t0,[[1,wake(1,"message.new")]]),w);
  assert.equal(result.error,null);
  assert.equal(w.calls.some(c=>c.startsWith("exangelos cancel sub_legacy")),false);
  assert.equal(w.sendCount,0);
  assert.equal(result.log.find(l=>l.name==="retire-legacy-1").value[0].cancelled,false);
});

for (const version of ["conversationWatchV2","conversationWatchV14"]) {
  test(version+" drains the whole pre-cutoff batch exactly once after a window sleep", async () => {
    const t0 = at("2026-12-07T05:00:00Z");
    const until = "2026-12-07T06:00:00Z";
    const world = makeWorld({ threads: { owner1: [] } });
    world.classify = () => ({ matches: [] });
    const second = wake(2,"message.new",{occurredAt:"2026-12-07T06:30:00+01:00"});
    const r = await run(CW, version, {...SLACK, hours:HOURS, until},
      sc(t0, [[1,wake(1,"message.new")],[1800e3,second],[1810e3,second]]),world);
    assert.equal(r.error,null);
    assert.deepEqual(r.log.filter(l=>l.kind==="agent").map(l=>l.eventNumbersInBrief),[[1,2]]);
    assert.deepEqual(world.calls.filter(c=>c.startsWith("exangelos ack")),
      ["exangelos ack sub_1 --through 1","exangelos ack sub_1 --through 2"]);
    assert.equal(coverageNotes(r).some(text=>text.includes("Coverage gap")),false);
  });
  test(version+" keeps pre-cutoff events drained after the window sleep and never acknowledges past a gap", async () => {
    const t0 = at("2026-12-07T05:00:00Z");
    const until = "2026-12-07T06:00:00Z";
    const world = makeWorld({ threads: { owner1: [] } });
    world.classify = () => ({ matches: [] });
    const early = n => wake(n, "message.new", {occurredAt:"2026-12-07T05:30:00Z"});
    const mixed = { ...early(2), events:[early(2).events[0],wake(3,"message.new").events[0],
      wake(4,"message.new",{occurredAt:"2026-12-07T06:10:00Z"}).events[0]], through:4 };
    const r = await run(CW, version, {...SLACK, hours:HOURS, until},
      sc(t0, [[1,wake(1,"message.new")],[1800e3,mixed],[2000e3,early(5)]]), world);
    assert.equal(r.error,null);
    assert.deepEqual(r.log.filter(l=>l.kind==="agent").map(l=>l.eventNumbersInBrief),[[1,2]]);
    assert.deepEqual(world.calls.filter(c=>c.startsWith("exangelos ack")),
      ["exangelos ack sub_1 --through 1","exangelos ack sub_1 --through 2"]);
    const gaps=r.log.filter(l=>l.value?.schema==="t3wf/note" && l.value.text.includes("Coverage gap"));
    assert.deepEqual(gaps.map(l=>l.value.wake),[false]);
    assert.match(gaps[0].value.text,/sub_1/);
  });
}

for (const [file, version] of [
  ["conversation-watch", "conversationWatch"],
  ["conversation-watch-v3-compat", "conversationWatchV2"],
  ["conversation-watch-v5-compat", "conversationWatchV2"],
  ["conversation-watch-v2", "conversationWatchV2"],
  ["conversation-watch-v2", "conversationWatchV14"],
]) {
  test(file+" "+version+" drains buffered events when a reader crosses the deadline", async () => {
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
    const r = await run(new URL("../"+file+".ts",import.meta.url).href,version,{...SLACK,until},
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

for (const [file, version, backlog] of [
  ["conversation-watch", "conversationWatch"],
  ["conversation-watch-v3-compat", "conversationWatchV2"],
  ["conversation-watch-v5-compat", "conversationWatchV2"],
  ["conversation-watch-v2", "conversationWatchV2"],
  ["conversation-watch-v2", "conversationWatchV13"],
  ["conversation-watch-v2", "conversationWatchV14"],
  ["conversation-watch-v2", "conversationWatchV14", true],
]) {
  test(file+" "+version+" drains through an offline "+(backlog?"backlog":"upkeep")+" deadline",async()=>{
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
    const r=await run(new URL("../"+file+".ts",import.meta.url).href,version,{...SLACK,until},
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

for (const [file,version] of [
  ["await-release","awaitRelease"], ["await-release-v3-compat","awaitReleaseV2"],
  ["await-release-v2","awaitReleaseV2"], ["await-release-v2","awaitReleaseV5"],
  ["await-release-v2","awaitReleaseV6"],
]) test(file+" "+version+" reports an unconfirmed release deadline on a lost connection",async()=>{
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
  const r=await run(new URL("../"+file+".ts",import.meta.url).href,version,
    {kind:"repo",repo:"o/r",pattern:"v1.*",intent:"i",until},sc(start,[]),world);
  assert.ok(disconnected);
  assert.equal(r.error,null);
  assert.ok(r.log.some(l=>l.value?.schema==="t3wf/note" && /Coverage (impaired|gap)/.test(l.value.text)));
  assert.deepEqual(names(r,"agent"),[]);
});

const outageBodies = [
  ["conversation-watch","conversationWatch"],["conversation-watch-v3-compat","conversationWatchV2"],
  ["conversation-watch-v5-compat","conversationWatchV2"],["conversation-watch-v2","conversationWatchV2"],
  ["conversation-watch-v2","conversationWatchV13"],["conversation-watch-v2","conversationWatchV14"],
];
const releaseBodies = [
  ["await-release","awaitRelease"],["await-release-v3-compat","awaitReleaseV2"],
  ["await-release-v2","awaitReleaseV2"],["await-release-v2","awaitReleaseV5"],["await-release-v2","awaitReleaseV6"],
];
const offlineStart=at("2026-12-07T10:00:00Z");
const offlineEnd="2026-12-07T12:00:00Z";
const offlineRepo={kind:"repo",repo:"o/r",pattern:"v1.*",intent:"i",until:offlineEnd};
for(const [file, version] of [...outageBodies,...releaseBodies]) {
  const release=file.startsWith("await");
  test(file+" "+version+" reports an acknowledgement stalled beyond the cutoff",async()=>{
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
    const r=await run(new URL("../"+file+".ts",import.meta.url).href,version,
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
for(const [file,version] of outageBodies) {
  test(file+" "+version+" flags unread connector backlog on return after the deadline",async()=>{
    const w=makeWorld({threads:{owner1:[]}});
    const exec=w.exec;
    w.exec=(cmd,args)=>{
      if (cmd==="exangelos" && w.subs.length && Date.now()>=Date.parse(offlineEnd))
        Object.assign(w.subs[0],{state:{_tag:"Paused",reason:{_tag:"BacklogCount"}},ackedThrough:1,lastNumber:3});
      return exec(cmd,args);
    };
    const r=await run(new URL("../"+file+".ts",import.meta.url).href,version,
      {...SLACK,until:offlineEnd},sc(offlineStart,[]),w);
    assert.equal(r.error,null);
    assert.ok(coverageNotes(r).some(text=>/sub_1.*backlog/i.test(text)));
    assert.deepEqual(names(r,"agent"),[]);
    assert.equal(w.sendCount,0);
  });
  test(file+" "+version+" recomputes remaining wait after upkeep reconnects",async()=>{
    const w=makeWorld({threads:{owner1:[]}});
    const exec=w.exec;
    w.exec=(cmd,args)=>{
      if(cmd==="exangelos" && w.subs.length && Date.now()<offlineStart+105*60000)
        throw Error("no Exangelos daemon is running");
      return exec(cmd,args);
    };
    const scenario=sc(offlineStart,[]);
    const r=await run(new URL("../"+file+".ts",import.meta.url).href,version,
      {...SLACK,until:offlineEnd},scenario,w);
    assert.equal(r.error,null);
    assert.equal(r.stopped?.reason,"until passed");
    assert.ok(scenario.now <= Date.parse(offlineEnd)+2000);
    assert.deepEqual(names(r,"agent"),[]);
  });
}
for(const [file,version] of releaseBodies) {
  test(file+" "+version+" leaves an out of scope tag unconfirmed after shutdown",async()=>{
    const w=makeWorld({threads:{owner1:[]}});
    const r=await run(new URL("../"+file+".ts",import.meta.url).href,version,offlineRepo,
      sc(offlineStart,[[2*3600000,wake(1,"tag.created",{occurredAt:offlineEnd,summary:"v1.2",payload:{tag:"v1.2",ref:"v1.2",name:"v1.2"}})]]),w);
    assert.equal(r.error,null);
    assert.equal(w.sendCount,0);
    assert.ok(coverageNotes(r).some(text=>/Coverage gap on sub_1/.test(text)));
    assert.ok(!w.calls.some(c=>c.startsWith("exangelos ack")));
    assert.ok(!r.log.some(l=>l.name==="note/release"));
    assert.deepEqual(names(r,"agent"),[]);
  });
}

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
for (const [file,version] of releaseBodies) {
  const mod=new URL("../"+file+".ts",import.meta.url).href;
  test(file+" "+version+" preserves the matching release in a mixed cutoff batch",async()=>{
    const w=makeWorld();
    const mixed=preCutoffTag();
    mixed.events.push({number:2,type:"tag.created",occurredAt:"2026-12-07T12:00:05Z",payload:{tag:"v1.3",ref:"v1.3",name:"v1.3"}});
    mixed.through=2;
    const r=await run(mod,version,offlineRepo,sc(offlineStart,[[2*3600000,mixed]]),w);
    assert.equal(r.error,null);
    assert.match(r.log.find(l=>l.name==="note/release")?.value.text??"",/shipped in v1\.2/);
    assert.deepEqual(w.calls.filter(c=>c.startsWith("exangelos ack")),["exangelos ack sub_1 --through 1"]);
    assert.ok(coverageNotes(r).some(text=>/Coverage gap on sub_1.*2/.test(text)));
    assert.ok(r.log.some(l=>l.name.startsWith("pending/")&&l.value?.through===1));
    assert.deepEqual(names(r,"agent"),[]);
  });
  test(file+" "+version+" drains a buffered tag when offline upkeep expires",async()=>{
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
    const r=await run(mod,version,offlineRepo,scenario,w);
    assert.equal(r.error,null);
    assert.match(r.log.find(l=>l.name==="note/release")?.value.text??"",/shipped in v1\.2/);
    assert.ok(coverageNotes(r).some(text=>/Coverage (impaired|gap)/.test(text)));
    assert.deepEqual(names(r,"agent"),[]);
  });
  if(["awaitReleaseV5","awaitReleaseV6"].includes(version)) test(version+" takes a pre-pause buffered tag without resuming the paused watch",async()=>{
    const w=makeWorld();
    const scenario=sc(offlineStart,[[3600000,preCutoffTag()]]);
    jumpAfterCutoff(w,scenario,true);
    const r=await run(mod,version,offlineRepo,scenario,w);
    assert.equal(r.error,null);
    assert.match(r.log.find(l=>l.name==="note/release")?.value.text??"",/shipped in v1\.2/);
    assert.equal(w.calls.some(c=>/^exangelos (renew|resume)/.test(c)),false);
    assert.equal(w.sendCount,0);
  });
  for (const kind of (version==="awaitRelease"?["tag"]:["branch","plan"])) {
    for(const during of [false,true]) test(file+" "+version+" rejects a late "+kind+" check after shutdown "+(during?"during":"before")+" the lookup",async()=>{
      const plan=kind==="plan", branch=kind==="branch";
      const p=plan?{kind:"jira",jira:"AB-1",repo:"o/r",intent:"i",until:offlineEnd}:
        {...offlineRepo,sha:"abcdef1234567890",...(branch?{branches:["release/*"]}:{})};
      const event=plan?wake(1,"field.changed",{occurredAt:"2026-12-07T11:00:00Z",payload:{fieldId:"fixVersions",fromString:null,toString:"SDK 11.70.0"}}):
        branch?wake(1,"branch.moved",{occurredAt:"2026-12-07T11:00:00Z",payload:{name:"release/1"}}):preCutoffTag();
      const scenario=sc(offlineStart,[[3600000,event]]);
      let reads=0;
      const w=makeWorld({gh:a=>{
        reads++;
        scenario.now=offlineStart+5*3600000;
        return String(a[1]).includes("releases?per_page")?"v11.70.0\n":"behind\n";
      }});
      if(!during) jumpAfterCutoff(w,scenario);
      const r=await run(mod,version,p,scenario,w);
      assert.equal(r.error,null);
      assert.equal(r.log.some(l=>l.name==="note/release"),false);
      assert.ok(coverageNotes(r).some(t=>/Coverage gap on sub_1/.test(t)));
      assert.ok(during?reads>0:reads===0);
      assert.deepEqual(names(r,"agent"),[]);
    });
  }
}

// An optional read is not the lifetime of the watch. When it cannot finish in
// time, reports must still include confirmed releases from the durable channel.
for (const [file, version] of releaseBodies) {
  const mod = new URL("../"+file+".ts",import.meta.url).href;
  const cases = version === "awaitRelease" ? [] : ["manual"];
  if (["awaitReleaseV5", "awaitReleaseV6"].includes(version)) cases.push("backlog");
  for (const kind of cases) test(file+" "+version+" drains a genuine release after an offline "+kind+" read expires", async()=>{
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
    const r=await run(mod,version,offlineRepo,scenario,w);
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
}
