import test from "node:test";
import assert from "node:assert/strict";
import { install, makeWorld, names, routeExec, runWorkflow, wake, workflowOf } from "./support/mock.mjs";

install();
const AR = new URL("../await-release-v2.ts", import.meta.url).href;
const subjects = [];
T3.subject = s => (subjects.push(s), Effect.succeed(undefined));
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
    const result = await runWorkflow(AR, "awaitRelease", {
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
  const result = await runWorkflow(AR, "awaitRelease", {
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
  const result = await runWorkflow(AR, "awaitRelease", {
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
  const r = await runWorkflow(AR, "awaitRelease", { intent: "Know when the fix ships", then: THEN, ...payload },
    { now, ...(options.before ? { store: options.before } : {}), wakes: wakes.map(([ms, w]) => ({ at: now + ms, wake: w })) });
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
  const filled = wake(1, "field.changed", { payload: { fieldId: "fixVersions", fromString: null, toString: "Kit 1.2.3" } });
  const y = await go(PLAN, { gh: published, wakes: [[2 * H, filled]] });
  assert.equal(y.r.result.version, "v1.2.3");
  assert.deepEqual(y.wakes.map(w => w.event), ["release"]);
  assert.match(y.wakes[0].text, /https:\/\/github\.com\/o\/r\/releases\/tag\/v1\.2\.3/);
});

test("jira without a sha treats the current fixVersions as planned: already published completes at once, otherwise it waits", async () => {
  const x = await go(PLAN, { gh: published, fixVersions: ["Kit 1.2.3"] });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.deepEqual(names(x.r, "wait"), []);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  assert.ok(!x.notes.some(n => n.slug === "announce"));
  const late = await go(PLAN, { fixVersions: ["Kit 1.2.3"], gh: args => (Date.now() >= now + 2 * H ? published(args) : "") });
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
  const x = await go(PLAN, unreadUntil(2, ["Kit 1.2.3"]));
  assert.equal(x.r.result.version, "v1.2.3");
  assert.match(x.notes.find(n => n.slug === "announce").text, /repeated every hour/);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  const empty = await go({ ...PLAN, until: until(5) }, unreadUntil(2, []));
  assert.equal(empty.notes.filter(n => n.slug.startsWith("limits-")).length, 1);
  assert.match(empty.wakes[0].text, /has no fixVersions/);
  const never = await go({ ...PLAN, until: until(5) }, unreadUntil(99, ["Kit 1.2.3"]));
  assert.match(never.wakes[0].text, /The versions planned in Jira could not be read\./);
  // An event during the gap still counts.
  const named = wake(1, "field.changed", { payload: { fieldId: "fixVersions", fromString: null, toString: "Kit 1.2.3" } });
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

// ---------- a pull request as the start (synthetic data) ----------

const MIN = 60_000;
const PR = { kind: "repo", repo: "o/r", pr: 7, pattern: "v1.*" };
const COMMIT = "c".repeat(40);
const at = ms => ms === null ? null : new Date(now + ms).toISOString();
const elapsed = () => Date.now() - now;
// GitHub as the workflow asks it. `pull`, `tags` and `releases` are functions of the time since the start.
// A tag is [name, commit time, contains the commit, time of tagging when it is annotated]. The newest come first, as GitHub orders
// them: an annotated tag by the time of tagging, another one by its commit.
const github = ({ pull = () => ({ state: "OPEN" }), tags = () => [], releases = () => "", from = [], inMain = true, down = () => false, reads = {} } = {}) => args => {
  const text = args.join("\n"), count = what => (reads[what] = (reads[what] ?? 0) + 1);
  if (down(text)) throw Error("HTTP 500: broken");
  const variable = name => args.find(a => a.startsWith(name + "="))?.slice(name.length + 1);
  const answer = repository => JSON.stringify({ data: { repository } });
  if (text.includes("pullRequest(number:")) {
    count("pull");
    const x = pull(elapsed());
    if (x.state === "NONE") throw Error("gh: Could not resolve to a PullRequest with the number of 7.");
    return answer({ defaultBranchRef: { name: "main" }, pullRequest: { url: "https://github.com/o/r/pull/7", baseRefName: "main", closedAt: null, mergedAt: null, mergeCommit: null, ...x } });
  }
  if (text.includes("pullRequests(headRefName:")) return answer({ pullRequests: { nodes: from } });
  if (text.includes("orderBy: { field: TAG_COMMIT_DATE")) {
    count("tags");
    const all = tags(elapsed()), start = Number(variable("after") ?? 0), page = all.slice(start, start + 100);
    return answer({ object: { oid: COMMIT, committedDate: at(0) }, refs: { pageInfo: { hasNextPage: start + 100 < all.length, endCursor: String(start + 100) },
      nodes: page.map(([name, time, , tagged]) => ({ name, target: tagged === undefined ? { committedDate: at(time) } : { tagger: { date: at(tagged) }, target: { committedDate: at(time) } } })) } });
  }
  if (text.includes("compare(headRef:")) {
    count("compare");
    const all = tags(elapsed()), out = {};
    for (let i = 0; variable("t" + i); i++) {
      const tag = all.find(t => "refs/tags/" + t[0] === variable("t" + i));
      out["t" + i] = tag ? { compare: { status: tag[2] ? "BEHIND" : "DIVERGED" } } : null;
    }
    return answer(out);
  }
  if (text.includes("releases?per_page")) return releases(elapsed());
  if (text.includes("/compare/")) return text.includes("/compare/main...") ? (inMain ? "behind\n" : "diverged\n") : "behind\n";
  return assert.fail("unexpected request: " + text);
};
const merged = { state: "MERGED", mergedAt: at(0), mergeCommit: { oid: COMMIT } };
const closed = ms => ({ state: "CLOSED", closedAt: at(ms) });
const ended = (sub = "sub_1") => ({ subscription: sub, source: "exangelos", reason: "Ended", why: { reason: { _tag: "Connector", reason: "The pull request was merged" } }, events: [] });
// The connector ends its subscription when the pull request does.
const ending = (when, how = "closed") => world => {
  const exec = world.exec;
  world.exec = (cmd, args) => {
    for (const s of world.subs) if (s.connector === "github-pr" && s.state._tag === "Active" && elapsed() >= (s.end ??= when(world.subs.filter(x => x.connector === "github-pr").indexOf(s))))
      s.state = { _tag: "Ended", reason: { _tag: "Connector", reason: `The pull request was ${how}` } };
    return exec(cmd, args);
  };
};
const subscribed = world => world.calls.filter(c => c.startsWith("exangelos subscribe"));

test("pr: a merge is quiet, then the release of GitHub's merge commit wakes the owner once", async () => {
  subjects.length = 0;
  const x = await go(PR, { gh: github({ pull: t => t < 5 * H ? { state: "OPEN" } : merged }), setup: ending(() => 5 * H, "merged"),
    wakes: [[5 * H, ended()], [6 * H, wake(1, "tag.created", { payload: { name: "v1.2.3" } }, "sub_2")]] });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  assert.match(x.wakes[0].text, /Record which release carries the fix/);
  assert.equal(x.notes.find(n => n.slug === "merged").inbox, false);
  assert.deepEqual(x.inbox, []);
  assert.deepEqual(names(x.r, "agent"), []);
  const [first, second] = subscribed(x.world);
  assert.match(first, /subscribe github-pr o\/r#7 wakeOnCheckPass=\(\?!\) --types check\.passed --target t3-workflow:run-A\/await-release\/pr-run-A /);
  assert.match(second, /subscribe github-repo o\/r tags=\["v1\.\*"\]/);
  assert.ok(x.world.calls.some(c => c.includes(`...${COMMIT}`)), "the tag is compared with the merge commit");
  assert.ok(x.world.subs.every(s => s.state._tag !== "Active"));
  assert.deepEqual(subjects.splice(0), ["https://github.com/o/r/pull/7"]);
});

test("pr: one that was merged before the start needs no signal, and a tag from before the start counts", async () => {
  const x = await go(PR, { gh: github({ pull: () => merged, tags: () => [["v1.2.4", 2, true], ["v1.2.3", 1, true], ["v1.2.2", 0, false]] }) });
  assert.equal(x.r.result.version, "v1.2.3", "the oldest tag with the commit");
  assert.deepEqual(names(x.r, "wait"), []);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
});

test("pr: a lost signal costs at most an hour", async () => {
  const x = await go(PR, { gh: github({ pull: t => t < 90 * MIN ? { state: "OPEN" } : merged, tags: () => [["v1.2.3", 1, true]] }) });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.equal(names(x.r, "wait").length, 2);
});

test("pr: quiet days start nothing: no wake, no note, no agent, one read an hour", async () => {
  const reads = {};
  const x = await go({ ...PR, until: until(72) }, { gh: github({ reads }) });
  assert.deepEqual(x.wakes.map(w => w.event), ["gave-up"]);
  assert.match(x.wakes[0].text, /Not merged by the deadline: o\/r#7[\s\S]*still open/);
  assert.ok(reads.pull <= 74, String(reads.pull));
  assert.deepEqual(x.notes.map(n => n.slug), ["pr-deadline"]);
  assert.equal(x.r.stopped.kind, "stop");
});

test("pr: closed without a merge wakes the owner once, after ten minutes in which it can be reopened", async () => {
  const x = await go(PR, { gh: github({ pull: t => t < H ? { state: "OPEN" } : closed(H) }), setup: ending(() => H), wakes: [[H, ended()]] });
  assert.deepEqual(x.wakes.map(w => w.event), ["gave-up"]);
  assert.match(x.wakes[0].text, /Closed without merging: o\/r#7[\s\S]*opens it again, start a new watch/);
  assert.equal(x.r.stopped.kind, "stop");
  assert.ok(elapsed() >= H + 10 * MIN && elapsed() < H + 12 * MIN);
  const long = await go(PR, { gh: github({ pull: () => closed(-H) }) });
  assert.deepEqual(names(long.r, "wait"), []);
  assert.deepEqual(long.wakes.map(w => w.event), ["gave-up"]);
});

test("pr: closed and reopened to start the checks again goes on with a new subscription", async () => {
  const x = await go(PR, { gh: github({ pull: t => t < H ? { state: "OPEN" } : t < H + 5 * MIN ? closed(H) : t < 4 * H ? { state: "OPEN" } : merged, tags: () => [["v1.2.3", 1, true]] }),
    setup: ending(n => n ? 4 * H : H), wakes: [[H, ended()], [4 * H, ended("sub_2")]] });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  assert.equal(subscribed(x.world).filter(c => c.includes("github-pr")).length, 2);
});

test("pr: a failed read is never a merge, a close or an open pull request; a day of it wakes the owner once", async () => {
  for (const broken of ["down", "null", "nocommit"]) {
    const base = github({ pull: t => t < 60 * H ? broken === "nocommit" ? { ...merged, mergeCommit: null } : { state: "OPEN" } : merged, tags: () => [["v1.2.3", 1, true]],
      down: () => broken === "down" && elapsed() < 60 * H });
    const x = await go(PR, { gh: args => broken === "null" && elapsed() < 60 * H ? `{"data":{"repository":null}}` : base(args), wakes: [[1, ended()]] });
    assert.equal(x.r.result.version, "v1.2.3", broken);
    assert.deepEqual(x.wakes.map(w => w.event), ["trouble", "release"], broken);
    assert.match(x.wakes[0].text, /Nobody knows whether it was merged or closed/);
  }
  const short = await go(PR, { gh: github({ pull: () => merged, tags: () => [["v1.2.3", 1, true]], down: () => elapsed() < 20 * H }) });
  assert.deepEqual(short.wakes.map(w => w.event), ["release"]);
  const dark = await go({ ...PR, until: until(3) }, { gh: github({ down: () => true }) });
  assert.match(dark.wakes[0].text, /merge unknown[\s\S]*may be merged or closed/);
});

test("pr: Exangelos can be down as long as GitHub answers", async () => {
  const x = await go(PR, { gh: github({ pull: t => t < 30 * H ? { state: "OPEN" } : merged, tags: () => [["v1.2.3", 1, true]] }), setup: world => {
    const exec = world.exec;
    world.exec = (cmd, args) => { if (cmd === "exangelos" && args[0] === "list" && elapsed() > 0 && elapsed() < 30 * H) throw Error("daemon says no"); return exec(cmd, args); };
  } });
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
});

test("pr: merged into the branch of another pull request ends with one wake; a release branch is followed", async () => {
  const other = { url: "https://github.com/o/r/pull/6", state: "OPEN", mergedAt: null, isCrossRepository: false };
  const options = { pull: () => ({ ...merged, baseRefName: "feature" }), inMain: false, tags: () => [["v1.2.3", 1, true]] };
  const x = await go(PR, { gh: github({ ...options, from: [other] }) });
  assert.deepEqual(x.wakes.map(w => w.event), ["gave-up"]);
  assert.match(x.wakes[0].text, /branch of https:\/\/github\.com\/o\/r\/pull\/6/);
  assert.equal(x.r.stopped.kind, "stop");
  for (const from of [[], [{ ...other, isCrossRepository: true }], [{ ...other, state: "MERGED", mergedAt: at(-H) }]])
    assert.equal((await go(PR, { gh: github({ ...options, from }) })).r.result.version, "v1.2.3");
  assert.equal((await go(PR, { gh: github({ ...options, inMain: true, from: [other] }) })).r.result.version, "v1.2.3", "it reached the default branch");
});

test("pr: stopAtMerge wakes the owner at the merge, without a version and without a release watch", async () => {
  const x = await go({ ...PR, stopAtMerge: true }, { gh: github({ pull: () => merged }) });
  assert.deepEqual(x.wakes.map(w => w.event), ["merged"]);
  assert.match(x.wakes[0].text, /Whether it is released was not checked/);
  assert.equal(x.r.result.merged, COMMIT);
  assert.ok(!("version" in x.r.result));
  assert.equal(subscribed(x.world).length, 1);
});

test("pr: every ending of an invoked run is only its result", async () => {
  const cases = [{ gh: github({ pull: () => closed(-H) }) }, { gh: github({ pull: () => ({ state: "NONE" }) }) }, { gh: github(), until: until(2) }, { gh: github({ down: () => true }), until: until(40) },
    { gh: github({ pull: () => ({ ...merged, baseRefName: "feature" }), inMain: false, from: [{ url: "u", state: "OPEN", isCrossRepository: false }] }) }, { gh: github({ pull: () => merged }), until: until(2) },
    { gh: github({ pull: () => merged }), stopAtMerge: true }];
  for (const { gh, ...payload } of cases) for (const then of [THEN, undefined]) {
    const x = await go({ ...PR, ...payload, invoked: true, then }, { gh });
    assert.deepEqual([x.wakes, x.inbox], [[], []]);
    if (payload.stopAtMerge) assert.ok(!("version" in x.r.result)); else assert.equal(x.r.stopped.kind, "stop");
  }
});

test("pr: one live run per pull request and owner; other owners can follow it too", async () => {
  const run = (runStatus, holder, payload = PR) => go(payload, { gh: github({ pull: () => merged, tags: () => [["v1.2.3", 1, true]] }), runStatus,
    before: new Map([["await-release/lease/pr/o/r#7/owner1", { runId: holder }]]) });
  const second = await run({ other: "waiting" }, "other", { ...PR, repo: "O/r" });
  assert.deepEqual([second.r.stopped, second.world.subs, second.wakes], [{ kind: "skip", reason: "Already watched by other" }, [], []]);
  assert.equal((await run({ other: "completed" }, "other")).r.result.version, "v1.2.3");
  const elsewhere = await run({ other: "waiting" }, "other", { ...PR, then: { ...THEN, ownerThread: "owner2" } });
  assert.equal(elsewhere.r.result.version, "v1.2.3");
});

test("pr: a wrong number ends at once, and a wrong payload is refused before anything is watched", async () => {
  const x = await go(PR, { gh: github({ pull: () => ({ state: "NONE" }) }) });
  assert.match(x.wakes[0].text, /Pull request not found: o\/r#7/);
  assert.equal(x.wakes.length, 1);
  for (const payload of [{ ...PR, sha: COMMIT }, { ...PR, kind: "jira", jira: "A-1" }, { ...PR, repo: undefined }, { ...PR, pr: 0 }]) {
    const world = makeWorld({ threads: { owner1: [] }, gh: github() });
    routeExec(world);
    assert.match((await runWorkflow(AR, "awaitRelease", { intent: "i", ...payload }, { now, wakes: [] })).error, /pr |either pr/);
    assert.deepEqual(world.subs, []);
  }
  const { planSubscription } = await import("../lib/v2g-release.ts");
  assert.throws(() => planSubscription({ kind: "repo", repo: "o/r", pr: 7 }), /needs `pattern`, `branches` or `sha`/);
});

test("pr: a person's pause stops the reading, a cancel ends the run without a wake", async () => {
  const reads = {};
  const pause = state => world => { const exec = world.exec; world.exec = (cmd, args) => { if (world.subs[0]) world.subs[0].state = state; return exec(cmd, args); }; };
  const held = await go({ ...PR, until: until(5) }, { gh: github({ reads, pull: () => merged }), setup: pause({ _tag: "Paused", reason: { _tag: "Actor", actor: { _tag: "You" } } }) });
  assert.equal(reads.pull, undefined);
  assert.match(held.wakes[0].text, /Watch ended while paused/);
  const gone = await go(PR, { gh: github(), setup: pause({ _tag: "Cancelled", actor: { _tag: "You" } }) });
  assert.match(gone.r.stopped.reason, /^cancelled: /);
  assert.deepEqual([gone.wakes, gone.inbox], [[], []]);
});

test("pr: a crash at any step, with its result lost, changes neither the outcome nor the one wake", async () => {
  // The journal of the server: a step or wait that finished gives its stored result, the one that was cut off runs again.
  const { step, wait } = T3, journal = new Map(), Crash = class extends Error {};
  let left = Infinity;
  const kept = (name, effect) => ({ run: async () => {
    if (journal.has(name)) return journal.get(name);
    const value = await effect.run();
    if (left-- <= 0) throw new Crash(name);
    journal.set(name, value);
    return value;
  }, [Symbol.iterator]: function* () { return yield this; } });
  T3.step = (name, options, effect) => kept(name, step(name, options, effect));
  T3.step.try = (name, options, effect) => kept(name, { run: async () => {
    try { return { outcome: "done", value: await step(name, options, effect).run() }; }
    catch (e) { return { outcome: "failed", reason: e.message }; }
  } });
  T3.wait = (name, options) => kept(name, wait(name, options));
  try {
    const module = AR + "?replay", { opts } = workflowOf(await import(module), "awaitRelease"), { onEnd } = opts;
    const once = async crashAt => {
      journal.clear();
      const world = makeWorld({ threads: { owner1: [] }, gh: github({ pull: t => t < 2 * H ? { state: "OPEN" } : merged, tags: t => t > 5 * H ? [["v1.2.3", 9, true]] : [] }) });
      ending(() => 2 * H, "merged")(world);
      crowded()(world);
      routeExec(world);
      const scenario = { now, wakes: [{ at: now + 2 * H, wake: ended() }], store: new Map() };
      const payload = { ...PR, intent: "Know when the fix ships", then: THEN };
      left = crashAt;
      opts.onEnd = crashAt === Infinity ? onEnd : undefined; // a crash is not the end of the run
      let r = await runWorkflow(module, "awaitRelease", payload, scenario);
      const cut = !!r.error;
      left = Infinity;
      opts.onEnd = onEnd;
      if (cut) {
        r = await runWorkflow(module, "awaitRelease", payload, scenario);
      }
      assert.equal(r.error, null, `crash at ${crashAt}`);
      assert.equal(r.result?.version, "v1.2.3", `crash at ${crashAt}`);
      assert.deepEqual([...new Set(world.wakes.map(w => [w.run, w.event, w.owner].join()))], ["run-A,release,owner1"], `crash at ${crashAt}`);
      assert.equal(subscribed(world).length, 2, `crash at ${crashAt}`);
      return { cut, steps: journal.size };
    };
    const { steps } = await once(Infinity);
    assert.ok(steps > 40, String(steps));
    for (let n = 0; n < steps; n++) assert.ok((await once(n)).cut, String(n));
  } finally { T3.step = step; T3.wait = wait; }
});

test("pr: a merge after the deadline is no success, one before it is, also when GitHub is read later", async () => {
  const merge = ms => ({ ...merged, mergedAt: at(ms) });
  for (const stopAtMerge of [true, false]) {
    const late = await go({ ...PR, stopAtMerge, until: until(1) }, { gh: github({ pull: t => t < H ? { state: "OPEN" } : merge(H + 15_000) }) });
    assert.deepEqual([late.r.stopped?.reason, late.wakes.map(w => w.event)], ["until passed without a merge", ["gave-up"]]);
    assert.match(late.wakes[0].text, /only after the deadline/);
  }
  const x = await go({ ...PR, stopAtMerge: true, until: until(1) }, { gh: github({ pull: t => t < H ? { state: "OPEN" } : merge(H - 15_000) }) });
  assert.deepEqual([x.r.result.merged, x.wakes.map(w => w.event)], [COMMIT, ["merged"]]);
  const undated = await go({ ...PR, until: until(3) }, { gh: github({ pull: () => ({ ...merged, mergedAt: null }) }) });
  assert.match(undated.wakes[0].text, /could not be read at the deadline/);
});

test("pr: a repeated step after a reopen finds its subscription, also when that one has ended", async () => {
  const { step } = T3, original = step.try;
  let calls = 0, worldNow;
  // The first answer of the step is lost, and the pull request is merged before it runs again.
  T3.step.try = (name, options, effect) => ({ run: async () => {
    const again = /^pr-subscribe-/.test(name);
    if (again) {
      await effect.run();
      calls++;
      globalThis.__SC.now = now + 3 * H;
      worldNow.exec("exangelos", ["list"]);
    }
    try { return { outcome: "done", value: await step(name, options, effect).run() }; }
    catch (e) { return { outcome: "failed", reason: e.message }; }
  }, [Symbol.iterator]: function* () { return yield this; } });
  try {
    const x = await go({ ...PR, stopAtMerge: true }, { gh: github({ pull: t => t < H ? { state: "OPEN" } : t < H + 5 * MIN ? closed(H) : t < 2 * H ? { state: "OPEN" } : { ...merged, mergedAt: at(2 * H) } }),
      setup: world => { worldNow = world; ending(n => n ? 2 * H : H)(world); }, wakes: [[H, ended()]] });
    assert.equal(calls, 1);
    assert.equal(subscribed(x.world).length, 2);
    assert.deepEqual([x.r.result?.merged, x.wakes.map(w => w.event)], [COMMIT, ["merged"]]);
  } finally { T3.step.try = original; }
});

test("6a: a caller that reads the result wakes nobody for a tag from before the start", async () => {
  const x = await go({ ...BARE, invoked: true, then: THEN }, { gh: github({ tags: () => [["v1.2.3", 1, true]] }) });
  assert.deepEqual([x.r.result.version, x.wakes, x.inbox], ["v1.2.3", [], []]);
});

test("6a: a tag dated before the fix is compared all the same, and every limit is said", async () => {
  const x = await go({ ...BARE, then: THEN }, { gh: github({ tags: () => [["v1.2.3", -48 * H, true]] }) });
  assert.equal(x.r.result.version, "v1.2.3");
  const announced = async tags => (await go({ ...BARE, until: until(2) }, { gh: github({ tags: () => tags }) })).notes.find(n => n.slug === "announce")?.text ?? "";
  const both = await announced(Array.from({ length: 1001 }, (_, i) => ["v1." + i, 1002 - i, i === 101]));
  assert.match(both, /newest 1000 tags .* newest 100 matching tags/s);
  const dates = await announced([["v1.3.0", 5, false], ...Array.from({ length: 300 }, (_, i) => ["v1." + i, -90 * 24 * H - i, false])]);
  // To the second: a day alone would hide the tags from its first hours.
  assert.ok(dates.includes(`Not every tag of o/r from before ${at(-24 * H)} was checked.`), dates);
  assert.match(dates, /newest 100 matching tags/);
  assert.doesNotMatch(await announced([["v1.3.0", 5, false]]), /tags? of o/);
});

test("6b: a tag found at the deadline still says what was not compared", async () => {
  const many = [...Array.from({ length: 100 }, (_, i) => [`v1.${99 - i}`, 500 - i, true]), ["v0.9", 1, true]];
  const x = await go({ ...BARE, pattern: "v*", until: until(5.5) }, { setup: crowded(), gh: github({ tags: t => t > 5.4 * H ? many : [] }) });
  assert.equal(x.r.result?.version, "v1.0");
  assert.ok(x.notes.some(n => /Only the newest 100 matching tags/.test(n.text)));
});

test("6b: a lost answer to the change leaves the tags covered, and the change is sent again", async () => {
  let lost = 0;
  const x = await go({ ...BARE, until: until(5) }, { gh: github({ tags: t => t > 1.5 * H ? [["v1.2.3", 9, true]] : [] }), setup: world => {
    crowded()(world);
    const exec = world.exec;
    world.exec = (cmd, args) => {
      const out = exec(cmd, args);
      if (cmd === "exangelos" && args[0] === "update" && lost++ < 1) throw Error("connection reset");
      return out;
    };
  } });
  assert.equal(x.r.result?.version, "v1.2.3");
  assert.equal(lost, 2);
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
});

test("6b: the end after the longest time says when the tags could not be read", async () => {
  const x = await go(BARE, { setup: crowded(), gh: github({ down: text => text.includes("TAG_COMMIT_DATE") && elapsed() > 170 * 24 * H }) });
  const text = x.wakes.at(-1).text;
  assert.match(text, /could not be read at the end/);
  assert.doesNotMatch(text, /found none/);
});

test("pr: nothing but reads reaches GitHub", async () => {
  const x = await go(PR, { gh: github({ pull: () => merged, tags: () => [["v1.2.3", 1, true]] }) });
  for (const call of x.world.calls.filter(c => c.startsWith("gh"))) {
    assert.match(call, /^gh api (?:graphql -f query=query\(|repos\/)/);
    assert.doesNotMatch(call, /mutation|--method|-X |--input/);
  }
});

// ---------- tags of a repository without releases, and too many of them ----------

const BARE = { kind: "repo", repo: "o/r", sha: COMMIT, pattern: "v1.*" };
// The connector fails every read until the patterns change, as it does above 1,000 refs.
const crowded = ({ fail = false } = {}) => world => {
  const exec = world.exec, full = s => s.connector === "github-repo" && s.args.some(a => a.startsWith("tags="));
  const observation = { category: "unavailable", since: at(0), reason: `More than 1000 tags of o/r match "v1."; give a pattern with a longer literal start` };
  world.exec = (cmd, args) => {
    if (cmd === "exangelos" && args[0] === "update") {
      world.calls.push(["exangelos", ...args].join(" "));
      if (fail) throw Error("refused");
      const s = world.subs.find(x => x.id === args[1]);
      s.args = args.slice(2);
      return "{}";
    }
    const out = exec(cmd, args);
    if (cmd !== "exangelos" || !["list", "show"].includes(args[0]) || elapsed() < 1000) return out;
    const parsed = JSON.parse(out);
    for (const row of args[0] === "list" ? parsed : [parsed.subscription]) if (full(world.subs.find(s => s.id === row.id))) row.observation = observation;
    return JSON.stringify(parsed);
  };
};

test("6a: with a commit and no releases, a matching tag from before the start counts, also behind many tags of other packages", async () => {
  const others = Array.from({ length: 240 }, (_, i) => [`other-${i}`, 500 - i, true]);
  const x = await go({ ...BARE, then: THEN }, { gh: github({ tags: () => [...others, ["v1.2.3", 1, true]] }) });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.equal(x.r.result.link, "https://github.com/o/r/releases/tag/v1.2.3");
  const without = await go({ ...BARE, until: until(2) }, { gh: github({ tags: () => [["v1.2.4", 2, false], ["v1.2.3", 1, false]] }) });
  assert.match(without.wakes[0].text, /saw no matching release/);
});

test("6a: a new annotated tag on an old commit does not end the look at the tags", async () => {
  const YEAR = 365 * 24 * H, others = Array.from({ length: 99 }, (_, i) => [`other-${i}`, 500 - i, true]);
  for (const backup of ["backup-1", "v1.0.0-backup"]) for (const [time, tagged] of [[-2 * YEAR, 400], [null, null]]) { // null: GitHub names no date
    const reads = {}, tags = () => [...others, [backup, time, false, tagged], ["v1.2.3", 1, true]];
    const x = await go({ ...BARE, then: THEN }, { gh: github({ tags, reads }) });
    assert.equal(x.r.result.version, "v1.2.3", `${backup} ${time}`);
    assert.equal(reads.tags, 2);
  }
  // Pages of older tags do end it.
  const reads = {}, old = Array.from({ length: 300 }, (_, i) => [`v0.${i}`, -YEAR - i, false]);
  const x = await go({ ...BARE, then: THEN }, { gh: github({ tags: () => [["v1.2.3", 1, true], ...old], reads }) });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.equal(reads.tags, 2);
});

test("6a: a look that had to stop early says so instead of not released", async () => {
  const many = Array.from({ length: 130 }, (_, i) => [`v1.${i}`, 500 - i, false]);
  const x = await go({ ...BARE, until: until(2) }, { gh: github({ tags: () => many }) });
  assert.match(x.notes.find(n => n.slug === "announce").text, /Only the newest 100 matching tags/);
  assert.match(x.wakes[0].text, /An older one may already have the fix/);
});

test("6a: a failed read is repeated and never counts as no tag", async () => {
  const x = await go(BARE, { gh: github({ tags: () => [["v1.2.3", 1, true]], down: text => /TAG_COMMIT_DATE|compare\(/.test(text) && elapsed() < 2 * H }) });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.match(x.notes.find(n => n.slug === "announce").text, /could not be checked/);
});

test("6b: too many tags: the same subscription goes on without them and code looks at the tags once an hour", async () => {
  const reads = {};
  const x = await go({ ...BARE, branches: ["release/*"] }, { setup: crowded(), gh: github({ reads, tags: t => t > 5.5 * H ? [["v1.2.3", 9, true]] : [["v1.2.2", 1, false]] }) });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.deepEqual(x.wakes.map(w => w.event), ["release"]);
  assert.equal(subscribed(x.world).length, 1);
  assert.deepEqual(x.world.calls.filter(c => c.startsWith("exangelos update")),
    [`exangelos update sub_1 repository=o/r releases=["v1.*"] branches=["release/*"] --types release.published,branch.created,branch.moved`]);
  assert.ok(elapsed() < 7 * H && reads.tags <= 8, `${elapsed() / H} h, ${reads.tags} reads`);
  assert.ok(!x.notes.some(n => n.slug.startsWith("outage")));
});

test("6b: a replacement does not ask for the tags again", async () => {
  let dropped = false;
  const x = await go(BARE, { gh: github({ tags: t => t > 6 * H ? [["v1.2.3", 9, true]] : [] }), setup: world => {
    crowded()(world);
    const exec = world.exec;
    world.exec = (cmd, args) => {
      if (elapsed() > 3 * H && !dropped) { dropped = true; world.subs[0].state = { _tag: "Ended", reason: { _tag: "Connector", reason: "connection timed out" } }; }
      return exec(cmd, args);
    };
  } });
  assert.equal(x.r.result.version, "v1.2.3");
  const [, again] = subscribed(x.world);
  assert.match(again, /releases=\["v1\.\*"\] --types release\.published/);
  assert.doesNotMatch(again, /tags=|tag\.created/);
});

test("6b: steady release events do not postpone the look at the tags", async () => {
  const wakes = Array.from({ length: 40 }, (_, i) => [H + i * 10 * MIN, wake(i + 1, "release.published", { payload: { tag: `x${i}` } })]);
  const base = github({ tags: t => t > 3 * H ? [["v1.2.3", 9, true]] : [] });
  const x = await go(BARE, { setup: crowded(), wakes, gh: args => args.join().includes("/compare/x") ? "diverged\n" : base(args) });
  assert.equal(x.r.result.version, "v1.2.3");
  assert.ok(elapsed() < 4.5 * H, String(elapsed() / H));
});

test("6b: a tag that appears just before the deadline is found; unreadable tags are said, not counted as none", async () => {
  const tags = t => t > 5 * H - 60_000 ? [["v1.2.3", 9, true]] : [];
  const x = await go({ ...BARE, until: until(5) }, { setup: crowded(), gh: github({ tags }) });
  assert.equal(x.r.result.version, "v1.2.3");
  const dark = await go({ ...BARE, until: until(5) }, { setup: crowded(), gh: github({ tags, down: text => text.includes("TAG_COMMIT_DATE") && elapsed() > 4.5 * H }) });
  assert.match(dark.wakes[0].text, /tags could not be read at the deadline/);
});

test("6b: only that error changes the subscription; other outages and a watch without a commit stay as they were", async () => {
  const other = world => { const exec = world.exec; world.exec = (cmd, args) => {
    const out = exec(cmd, args);
    if (cmd !== "exangelos" || !["list", "show"].includes(args[0])) return out;
    const parsed = JSON.parse(out);
    for (const row of args[0] === "list" ? parsed : [parsed.subscription]) row.observation = { since: at(0), reason: "GitHub is unavailable" };
    return JSON.stringify(parsed);
  }; };
  for (const [payload, setup] of [[BARE, other], [{ kind: "repo", repo: "o/r", pattern: "v1.*" }, crowded()]]) {
    const x = await go({ ...payload, until: until(4) }, { setup, gh: github() });
    assert.ok(!x.world.calls.some(c => c.startsWith("exangelos update")));
    assert.ok(x.notes.some(n => n.slug.startsWith("outage")));
  }
});

test("6b: tags that stay unreadable for a day wake the owner once, and the timer ends in a visible message", async () => {
  const x = await go(BARE, { setup: crowded(), gh: github({ tags: t => t > 60 * H ? [["v1.2.3", 9, true]] : [], down: text => text.includes("TAG_COMMIT_DATE") && elapsed() > 2 * H && elapsed() < 50 * H }) });
  assert.deepEqual(x.wakes.map(w => w.event), ["trouble", "release"]);
  const reads = {};
  const never = await go(BARE, { setup: crowded(), gh: github({ reads }) });
  assert.match(never.wakes[0].text, /looked at the tags for 180 days/);
  assert.deepEqual(never.wakes.map(w => w.event), ["gave-up"]);
  assert.ok(reads.tags < 1100, String(reads.tags));
  const invoked = await go({ ...BARE, invoked: true }, { setup: crowded(), gh: github() });
  assert.deepEqual([invoked.wakes, invoked.inbox, invoked.r.stopped.kind], [[], [], "stop"]);
});

test("the status says that the watch waits for the pull request, and then for the release", async () => {
  const x = await go({ ...PR, until: until(30) }, { gh: github({ pull: t => t < 5 * H ? { state: "OPEN" } : merged }) });
  const seen = x.r.log.filter(l => l.value?.schema === "t3wf/status").map(l => [l.value.state, l.value.waitsFor]);
  assert.deepEqual([...new Set(seen.filter(([state]) => state === "waiting").map(([, waitsFor]) => waitsFor))], ["pull-request", "release"]);
  assert.ok(seen.every(([state, waitsFor]) => (state === "waiting") === !!waitsFor));
});
