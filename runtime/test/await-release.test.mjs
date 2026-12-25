import test from "node:test";
import assert from "node:assert/strict";
import { install, makeWorld, names, routeExec, runWorkflow, wake } from "./support/mock.mjs";

install();
const AR = new URL("../await-release-v2.ts", import.meta.url).href;
T3.subject = () => Effect.succeed(undefined);
T3.step.try = (name, opts, eff) => Effect.orElseSucceed(
  Effect.map(T3.step(name, opts, eff), value => ({ outcome: "done", value })),
  () => ({ outcome: "failed" }),
);
const now = Date.parse("2026-12-10T10:00:00Z");
const watch = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "Release evidence" };
const brief = "Check on the deployment every hour.";
const tag = () => wake(1, "tag.created", { payload: { name: "v1.2.3" } });

for (const owner of [undefined, "owner1"]) {
  test(`await-release records a release brief as a workflow note (owner: ${!!owner})`, async () => {
    const world = makeWorld({ threads: { owner1: [] }, subscribeOutputHasSubject: true });
    routeExec(world);
    const result = await runWorkflow(AR, "awaitReleaseV16", {
      ...watch, then: { ownerThread: owner, project: "/fixture", brief },
    }, { now, wakes: [{ at: now + 1, wake: tag() }] });
    assert.equal(result.error, null);
    assert.equal(result.result.version, "v1.2.3");
    assert.deepEqual(names(result, "agent"), []);
    assert.match(result.log.find(l => l.name === "note/release-follow-up").value.text, /Check on the deployment every hour/);
    const release = result.log.find(l => l.name === "note/release").value;
    assert.match(release.text, /shipped in v1.2.3/);
    assert.equal(release.inbox, !owner);
    if (!owner) assert.match(release.text, /Follow-up: Check on the deployment every hour/);
    assert.deepEqual((world.wakes ?? []).map(w => [w.workflow, w.run, w.event, w.owner]), owner ? [["await-release", "run-A", "release", "owner1"]] : []);
    assert.equal(release.owner, owner ?? null);
    assert.equal(release.wake, false);
    assert.ok(!world.calls.some(c => c.startsWith("t3 thread ")));
  });
}

test("Jira plan verification stays deterministic when the published tag appears during a quiet wait", async () => {
  let publicationReads = 0;
  const world = makeWorld({
    threads: { owner1: [] },
    subscribeOutputHasSubject: true,
    gh(args) {
      if (String(args[1]).includes("releases?per_page")) return ++publicationReads >= 3 ? "v1.2.3\n" : "";
      return "";
    },
  });
  routeExec(world);
  const planned = wake(1, "field.changed", { payload: { fieldId: "fixVersions", field: "Fix Version", toString: "1.2.3" } });
  const result = await runWorkflow(AR, "awaitReleaseV16", {
    kind: "jira", jira: "ABC-1", repo: "o/r", intent: "Release evidence", then: { ownerThread: "owner1", brief },
  }, { now, wakes: [{ at: now + 1, wake: planned }] });
  assert.equal(result.error, null);
  assert.equal(result.result.version, "v1.2.3");
  assert.ok(names(result, "step").some(n => n.startsWith("poll-")));
  assert.deepEqual(names(result, "agent"), []);
  assert.equal(world.sendCount, 0);
});

test("v8 leaves unverified release claims pending and records the full manual brief for the owner", async () => {
  const world = makeWorld({ threads: { owner1: [] }, subscribeOutputHasSubject: true });
  routeExec(world);
  const event = wake(3, "tag.created", { payload: { name: "v1.2.3" } });
  const followUp = "\\n🚀\n".repeat(900);
  const result = await runWorkflow(AR, "awaitReleaseV16", {
    ...watch, then: { ownerThread: "owner1", brief: followUp },
  }, { now, wakes: [
    { at: now + 1, wake: { ...tag(), source: undefined } },
    { at: now + 2, wake: { ...wake(2, "tag.created", { payload: { name: "v1.2.2" } }), connector: "jira" } },
    { at: now + 3, wake: event },
  ] });
  assert.equal(result.error, null);
  assert.equal(result.result.version, "v1.2.3");
  assert.deepEqual(world.calls.filter(c => c.startsWith("exangelos ack")), ["exangelos ack sub_1 --through 3"]);
  const notes = result.log.filter(l => l.value?.slug?.startsWith("release-follow-up")).map(l => l.value);
  assert.ok(notes.length > 1);
  assert.ok(notes.every(n => n.wake === false && n.owner === "owner1" && JSON.stringify(n).length < 8000));
  assert.equal(notes.map(n => n.text.slice(n.text.indexOf("\n\n") + 2)).join(""), followUp);
  assert.deepEqual(names(result, "agent"), []);
  assert.ok(!world.calls.some(c => c.startsWith("t3 thread ")));
});

// ---------- owner wake-ups and the start check (synthetic data) ----------

const H = 3_600_000;
const until = hours => new Date(now + hours * H).toISOString();
const THEN = { ownerThread: "owner1", brief: "Record which release carries the fix." };
const notesOf = r => r.log.filter(l => l.value?.schema === "t3wf/note").map(l => l.value);
const go = async (payload, { wakes = [], ...options } = {}) => {
  const world = makeWorld({ threads: { owner1: [] }, ...options });
  if (options.ownerWake) world.ownerWake = options.ownerWake;
  if (options.setup) options.setup(world);
  routeExec(world);
  const r = await runWorkflow(AR, "awaitReleaseV16", { intent: "Know when the fix ships", then: THEN, ...payload },
    { now, wakes: wakes.map(([ms, w]) => ({ at: now + ms, wake: w })) });
  assert.equal(r.error, null);
  for (const n of notesOf(r)) {
    const [first, blank] = n.text.split("\n");
    assert.ok([...first].length <= 80, first);
    if (!n.slug.startsWith("release-follow-up")) assert.equal(blank ?? "", "");
  }
  assert.equal(new Set(names(r, "step")).size, names(r, "step").length);
  return { r, world, wakes: world.wakes ?? [], notes: notesOf(r), inbox: notesOf(r).filter(n => n.inbox).map(n => n.slug) };
};

test("the release wakes the owner once with version, link and brief; heads-ups and plans stay silent", async () => {
  const event = wake(2, "release.published", { payload: { tag: "v1.2.3" }, link: "https://example.test/v1.2.3" });
  const x = await go({ ...watch, workflows: ["release.yml"] }, { wakes: [[1, wake(1, "workflow.started")], [2, event]] });
  assert.ok(x.notes.some(n => n.slug.startsWith("heads-up-")));
  assert.equal(x.wakes.length, 1);
  assert.match(x.wakes[0].text, /shipped in v1\.2\.3/);
  assert.match(x.wakes[0].text, /https:\/\/example\.test\/v1\.2\.3/);
  assert.match(x.wakes[0].text, /Record which release carries the fix\./);
  assert.deepEqual(x.inbox, []);
});

for (const answer of ["unavailable", "unconfirmed"]) test(`a release whose owner wake is ${answer} goes to the inbox`, async () => {
  const x = await go(watch, { wakes: [[1, tag()]], ownerWake: () => answer });
  assert.equal(x.wakes.length, 1, "never sent twice");
  assert.deepEqual(x.inbox, ["release"]);
});

test("a watch started by another workflow leaves the inbox to its caller", async () => {
  const quiet = { then: undefined, invoked: true };
  const shipped = await go({ ...watch, ...quiet }, { wakes: [[1, tag()]] });
  assert.equal(shipped.r.result.version, "v1.2.3");
  assert.ok(shipped.notes.some(n => n.slug === "release"));
  const ended = await go({ ...watch, until: until(3), ...quiet });
  assert.ok(ended.notes.some(n => n.slug === "deadline"));
  for (const x of [shipped, ended]) assert.deepEqual([x.wakes, x.inbox], [[], []]);
});

test("a watch that gives up wakes the owner once, and a person's cancel wakes nobody", async () => {
  const ended = async (options, payload = {}) => {
    const x = await go({ ...watch, until: until(3), ...payload }, options);
    assert.ok(x.r.stopped);
    return x;
  };
  const lost = w => { const exec = w.exec; w.exec = (cmd, args) => {
    if (cmd === "exangelos" && args[0] === "list" && Date.now() > now) for (const s of w.subs) s.state = { _tag: "Ended", reason: { _tag: "Connector" } };
    return exec(cmd, args);
  }; };
  for (const options of [{}, { setup: lost }]) {
    const x = await ended(options);
    assert.deepEqual(x.wakes.map(w => w.event), ["gave-up"]);
    assert.match(x.wakes[0].text, /^No release found, watch ended/);
    assert.deepEqual(x.inbox, []);
  }
  assert.equal((await ended({ ownerWake: () => "unavailable" })).inbox.length, 1);
  const alone = await ended({}, { then: undefined });
  assert.deepEqual([alone.wakes, alone.inbox], [[], ["deadline"]]);
  const cancelled = await ended({ setup: w => { const exec = w.exec; w.exec = (cmd, args) => {
    if (cmd === "exangelos" && args[0] === "list" && Date.now() > now) for (const s of w.subs) s.state = { _tag: "Cancelled", actor: { _tag: "You" } };
    return exec(cmd, args);
  }; } });
  assert.match(cancelled.r.stopped.reason, /^cancelled/);
  assert.deepEqual([cancelled.wakes, cancelled.inbox], [[], []]);
});

// Run 77772da2: the fix was released, but nobody filled in fixVersions.
const PLAN = { kind: "jira", jira: "ABC-1", repo: "o/r" };
const published = args => (String(args[1]).includes("releases?per_page") ? "v1.2.3\n" : "");
test("jira without a sha and with empty fixVersions says that it depends on that field, then completes once it is filled in", async () => {
  const x = await go({ ...PLAN, until: until(5) }, { gh: published });
  const announce = x.notes.find(n => n.slug === "announce");
  assert.match(announce.text, /no fixVersions[\s\S]*depends on someone filling in that field/);
  assert.equal(announce.inbox, false);
  assert.deepEqual(x.wakes.map(w => w.event), ["gave-up"]);
  const filled = wake(1, "field.changed", { payload: { fieldId: "fixVersions", fromString: null, toString: "SDK 1.2.3" } });
  const y = await go(PLAN, { gh: published, wakes: [[2 * H, filled]] });
  assert.equal(y.r.result.version, "v1.2.3");
  assert.deepEqual(y.wakes.map(w => w.event), ["release"]);
  assert.match(y.wakes[0].text, /https:\/\/github\.com\/o\/r\/releases\/tag\/v1\.2\.3/);
});

test("jira without a sha treats the current fixVersions as planned: already published completes at once, otherwise it waits", async () => {
  const x = await go(PLAN, { gh: published, fixVersions: ["SDK 1.2.3"] });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.deepEqual(names(x.r, "wait"), []);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  assert.ok(!x.notes.some(n => n.slug === "announce"));
  const late = await go(PLAN, { fixVersions: ["SDK 1.2.3"], gh: args => (Date.now() >= now + 2 * H ? published(args) : "") });
  assert.equal(late.r.result.version, "v1.2.3");
  assert.ok(names(late.r, "wait").length >= 2);
  assert.equal(late.wakes.length, 1);
});

// Run 006c77cd: the repo has tags and production deployments but no GitHub releases, so release.found can never fire.
const SHA = "ab".repeat(20), HEAD = "cd".repeat(20);
const SHIPPED = { kind: "jira", jira: "ABC-2", repo: "o/r", sha: SHA };
const deployments = ({ from = 0, state = "success", carries = true, link = "https://example.test/deploy/7" } = {}) => args => {
  const path = String(args[1]);
  if (path.includes("/deployments?environment=production")) return path.includes("sha=") ? "" : `7\t${HEAD}\n`;
  if (path.includes("/compare/")) return carries && Date.now() >= now + from ? "behind\n" : "ahead\n";
  if (path.endsWith("/deployments/7/statuses")) return state === "success" ? `success ${link}\n` : "";
  if (path.includes("/tags")) assert.fail("a tag is not proof of a deployment");
  return "";
};
test("jira with a sha deployed before the run started completes at once from the production deployment", async () => {
  const x = await go(SHIPPED, { gh: deployments() });
  assert.equal(x.r.result.version, "production deployment cdcdcdcdcd");
  assert.deepEqual(names(x.r, "wait"), []);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  assert.match(x.wakes[0].text, /https:\/\/example\.test\/deploy\/7/);
  assert.ok(names(x.r, "step").indexOf("subscribe") < names(x.r, "step").indexOf("start-release"));
});

test("a successful deployment without a link still counts", async () => {
  const x = await go(SHIPPED, { gh: deployments({ link: "" }) });
  assert.equal(x.r.result.version, "production deployment cdcdcdcdcd");
  assert.equal(x.r.result.link, null);
});

test("a start check that failed is repeated every hour until GitHub answers", async () => {
  const later = deployments({ from: 3 * H });
  const x = await go(SHIPPED, { gh: args => { if (Date.now() < now + H) throw Error("HTTP 502"); return later(args); } });
  assert.match(x.r.result.version, /^production deployment/);
  assert.match(x.notes.find(n => n.slug === "announce").text, /repeated every hour/);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
});

// Exangelos has no baseline until its first poll of Jira works, and then sends no event for versions already there.
test("fixVersions that could not be read at the start are read again every hour", async () => {
  const unreadUntil = (hours, versions) => ({ gh: published, fixVersions: versions, setup: w => { const exec = w.exec; w.exec = (cmd, args) => {
    if (cmd === "exangelos" && args[0] === "show" && Date.now() < now + hours * H) throw Error("no baseline");
    return exec(cmd, args);
  }; } });
  const x = await go(PLAN, unreadUntil(2, ["SDK 1.2.3"]));
  assert.equal(x.r.result.version, "v1.2.3");
  assert.match(x.notes.find(n => n.slug === "announce").text, /repeated every hour/);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  const empty = await go({ ...PLAN, until: until(5) }, unreadUntil(2, []));
  assert.equal(empty.notes.filter(n => n.slug.startsWith("limits-")).length, 1);
  assert.match(empty.wakes[0].text, /has no fixVersions/);
  const never = await go({ ...PLAN, until: until(5) }, unreadUntil(99, ["SDK 1.2.3"]));
  assert.match(never.wakes[0].text, /The versions planned in Jira could not be read\./);
  // An event during the gap still counts.
  const named = wake(1, "field.changed", { payload: { fieldId: "fixVersions", fromString: null, toString: "SDK 1.2.3" } });
  assert.equal((await go({ ...PLAN, until: until(5) }, { ...unreadUntil(99, []), wakes: [[H / 2, named]] })).r.result.version, "v1.2.3");
});

test("a replacement whose planned versions could not be read says so when the watch ends", async () => {
  const setup = w => { const exec = w.exec; w.exec = (cmd, args) => {
    if (cmd !== "exangelos") return exec(cmd, args);
    if (args[0] === "show" && args[1] !== "sub_1") throw Error("no baseline");
    const out = exec(cmd, args);
    if (w.subs[0] && w.subs.length === 1 && Date.now() > now) w.subs[0].state = { _tag: "Ended", reason: { _tag: "Connector", reason: "Request timed out" } };
    return args[0] === "show" ? JSON.stringify({ ...JSON.parse(out), changes: [{ kind: "create" }] }) : out;
  }; };
  const x = await go({ ...PLAN, until: until(5) }, { gh: published, fixVersions: [], setup });
  assert.equal(x.world.subs.length, 2);
  assert.equal(x.r.log.find(l => l.name === "start-plan")?.failed, undefined, "the first read worked");
  assert.equal(x.wakes.length, 1);
  assert.match(x.wakes[0].text, /The versions planned in Jira could not be read\./);
  assert.doesNotMatch(x.wakes[0].text, /already released before the watch started|has no fixVersions/);
});

test("a pinned version that is already out completes at once; a glob says that existing matches were not counted", async () => {
  const tags = args => (String(args[1]).endsWith("/git/matching-refs/tags/v1.2.3") ? "refs/tags/v1.2.3-rc.1\nrefs/tags/v1.2.3\n" : "");
  const pinned = { ...watch, pattern: "v1.2.3" };
  const x = await go(pinned, { gh: tags });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.deepEqual(names(x.r, "wait"), []);
  assert.match(x.wakes[0].text, /releases\/tag\/v1\.2\.3/);
  const waits = await go({ ...pinned, until: until(2) }, { gh: args => tags(args).split("\n")[0] });
  assert.deepEqual(waits.wakes.map(w => w.event), ["gave-up"]);
  const glob = await go({ ...watch, until: until(2) });
  assert.match(glob.notes.find(n => n.slug === "announce").text, /already match v1\.\* were not counted/);
});

test("a later production deployment is noticed; a failed one or one without the commit is not", async () => {
  const later = await go(SHIPPED, { gh: deployments({ from: 3 * H }) });
  assert.match(later.r.result.version, /^production deployment/);
  assert.equal(later.wakes.length, 1);
  for (const options of [{ state: "failure" }, { carries: false }]) {
    const x = await go({ ...SHIPPED, until: until(3) }, { gh: deployments(options) });
    assert.deepEqual(x.wakes.map(w => w.event), ["gave-up"]);
  }
});

test("without releases or production deployments the announce note says the watch cannot tell", async () => {
  for (const [gh, said] of [[() => "", /cannot tell when the fix ships[\s\S]*tag alone does not prove/],
    [() => { throw Error("HTTP 403"); }, /could not be checked\. The check is repeated every hour/]]) {
    const x = await go({ ...SHIPPED, until: until(2) }, { gh });
    assert.match(x.notes.find(n => n.slug === "announce").text, said);
    assert.deepEqual(x.inbox, []);
  }
});

test("a published release that already contains the commit completes at once, within the watched pattern", async () => {
  const gh = args => {
    const path = String(args[1]);
    if (path.includes("releases?per_page")) return "v2.0.0\thttps://example.test/v2.0.0\nv1.2.0\thttps://example.test/v1.2.0\nv1.1.0\thttps://example.test/v1.1.0\n";
    if (path.includes("/compare/")) return path.includes("v1.1.0") ? "ahead\n" : "identical\n";
    return assert.fail("deployments are only read when a repo has no releases");
  };
  for (const [payload, version] of [[SHIPPED, "v2.0.0"], [{ kind: "repo", repo: "o/r", sha: SHA }, "v2.0.0"], [{ kind: "repo", repo: "o/r", pattern: "v1.*", sha: SHA }, "v1.2.0"]]) {
    const x = await go(payload, { gh });
    assert.equal(x.r.result.version, version);
    assert.equal(x.r.result.link, "https://example.test/" + version);
    assert.deepEqual(names(x.r, "wait"), []);
    assert.equal(x.wakes.length, 1);
  }
});
