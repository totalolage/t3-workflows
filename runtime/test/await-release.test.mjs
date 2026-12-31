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

test("jira with a sha: only the newest releases count, and drafts alone leave the deployments as the proof", async () => {
  const deployed = deployments(), asked = [];
  // As GitHub answers: a full page of drafts, and an older release of something else behind it.
  const gh = args => {
    if (!args.join(" ").includes("/releases?")) return deployed(args);
    asked.push(args[1]);
    return args[1].includes("&page=") ? "other-1\thttps://example.test/other-1" : args.join(" ").includes('"~"') ? Array(100).fill("~").join("\n") : "";
  };
  const x = await go({ ...SHIPPED, until: until(2) }, { gh });
  assert.equal(x.r.result?.version, "production deployment cdcdcdcdcd");
  assert.deepEqual(asked, ["repos/o/r/releases?per_page=100"]);
  const released = await go({ ...SHIPPED, until: until(2) }, { gh: args => args.join(" ").includes("/releases?") ? "v1.2.3\thttps://example.test/v1.2.3" : deployed(args) });
  assert.deepEqual([released.r.result.version, released.r.result.link], ["v1.2.3", "https://example.test/v1.2.3"]);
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
// `published` lists the GitHub releases as [tag, time, commit]. `runs` lists the workflow runs of COMMIT.
const github = ({ pull = () => ({ state: "OPEN" }), tags = () => [], published = () => [], runs = () => [], releases = t => published(t).map(([name, ms, , draft, undated]) => draft ? "~" : `${name}\thttps://example.test/${name}${undated ? "" : `\t${at(ms)}`}`).join("\n"),
  contains = () => true, gone = () => false, from = [], inMain = true, down = () => false, reads = {} } = {}) => args => {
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
  if (text.includes("object(expression: $s) { ... on Commit { oid } } }")) return answer({ object: { oid: COMMIT } });
  if (/\/actions\/workflows\/[^/]+\/runs\?/.test(text)) {
    count("runs");
    const [, workflow] = /workflows\/([^/]+)\/runs/.exec(text), start = (Number(/&page=(\d+)/.exec(text)?.[1] ?? 1) - 1) * 100;
    assert.equal(/head_sha=(\w+)/.exec(text)[1], COMMIT);
    return JSON.stringify({ workflow_runs: runs(elapsed()).filter(r => r.workflow === workflow).slice(start, start + 100) });
  }
  if (/\/actions\/workflows\/[^/]+$/m.test(text)) return "1\n";
  if (text.includes("release(tagName:")) {
    const x = published(elapsed()).find(([name]) => name === variable("t"));
    return answer({ own: x ? { isDraft: !!x[3], url: `https://example.test/${x[0]}`, publishedAt: x[4] ? null : at(x[1]) } : null });
  }
  if (text.includes("/git/matching-refs/tags/")) {
    const name = decodeURIComponent(/refs\/tags\/(\S+)/.exec(text)[1]);
    return gone(name) ? "" : `refs/tags/${name}\n`;
  }
  if (text.includes("releases?per_page")) {
    count("releases");
    const size = Number(/per_page=(\d+)/.exec(text)[1]), from = (Number(/&page=(\d+)/.exec(text)?.[1] ?? 1) - 1) * size;
    return releases(elapsed()).split("\n").slice(from, from + size).filter(l => l !== "~" || text.includes('"~"')).join("\n");
  }
  if (text.includes("/compare/") && gone(/compare\/(.+)\.\.\./.exec(text)[1])) throw Error("HTTP 404: Not Found");
  if (text.includes("/compare/")) return text.includes("/compare/main...") ? (inMain ? "behind\n" : "diverged\n") : contains(/compare\/(.+)\.\.\./.exec(text)[1]) ? "behind\n" : "diverged\n";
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

const crashes = [["release", () => ({ gh: github({ pull: t => t < 2 * H ? { state: "OPEN" } : merged, tags: t => t > 5 * H ? [["v1.2.3", 9, true]] : [] }), setup: crowded(), wakes: [] })],
  ["publish-failed-9-1,publish-failed-9-2,tag-without-release,release", () => ({ named: true, gh: github({ ...PUBLISHES, pull: t => t < 2 * H ? { state: "OPEN" } : merged, runs: () => [run({ id: 9 })] }), setup: () => {},
    wakes: [[3 * H, finished(1, { attempt: 2 }, "sub_2")], [4 * H, wake(2, "tag.created", { payload: { name: "v1.2.3" } }, "sub_2")], [8 * H, wake(3, "release.published", { payload: { tag: "v1.2.3" } }, "sub_2")]] })],
  // The last look shows two failures. A third, a repeated attempt, is known only from an event after the deadline.
  ["publish-failed-8-1,publish-failed-9-1,publish-failed-9-2,gave-up", () => {
    const parts = [finished(1, {}, "sub_2"), finished(2, { attempt: 2 }, "sub_2"), finished(3, { sha: OLD }, "sub_2")];
    parts.forEach((w, i) => { w.events[0].occurredAt = at(i < 2 ? 3 * H : 4 * H + 100); });
    return { named: true, until: until(4), gh: github({ ...PUBLISHES, pull: t => t < 2 * H ? { state: "OPEN" } : merged, runs: t => t > 4 * H - MIN ? [run({ id: 8, to: 1 }), run({ id: 9, to: 1 })] : [] }), setup: () => {}, wakes: [[4 * H + 200, { ...parts[0], events: parts.flatMap(w => w.events), through: 3 }]] };
  }]];
for (const [events, scene] of crashes) test(`pr: a crash at any step, with its result lost, changes neither the outcome nor the wakes: ${events}`, async () => {
  // The journal of the server: a step or wait that finished gives its stored result, the one that was cut off runs again.
  const { step, wait } = T3, journal = new Map(), Crash = class extends Error {};
  let left = Infinity;
  const kept = (name, effect, undo = () => {}) => ({ run: async () => {
    if (journal.has(name)) return journal.get(name);
    const value = await effect.run();
    if (left-- <= 0) { undo(); throw new Crash(name); }
    journal.set(name, value);
    return value;
  }, [Symbol.iterator]: function* () { return yield this; } });
  T3.step = (name, options, effect) => kept(name, step(name, options, effect));
  T3.step.try = (name, options, effect) => kept(name, { run: async () => {
    try { return { outcome: "done", value: await step(name, options, effect).run() }; }
    catch (e) { return { outcome: "failed", reason: e.message }; }
  } });
  // The server keeps a delivered event until the wait that took it is stored.
  T3.wait = (name, options) => {
    const open = globalThis.__SC.wakes.filter(w => !w.taken);
    return kept(name, wait(name, options), () => open.forEach(w => { w.taken = false; }));
  };
  try {
    const module = AR + "?replay-" + events.length, { opts } = workflowOf(await import(module), "awaitRelease"), { onEnd } = opts;
    const once = async crashAt => {
      journal.clear();
      const { gh, setup, wakes, until, named } = scene();
      const world = makeWorld({ threads: { owner1: [] }, gh });
      ending(() => 2 * H, "merged")(world);
      setup(world);
      routeExec(world);
      const scenario = { now, wakes: [[2 * H, ended()], ...wakes].map(([ms, w]) => ({ at: now + ms, wake: w })), store: new Map() };
      const payload = { ...PR, intent: "Know when the fix ships", then: THEN, ...(until && { until }), ...(named && { workflows: ["release.yml"] }) };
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
      assert.equal(r.result?.version, events.endsWith("release") ? "v1.2.3" : undefined, `crash at ${crashAt}`);
      assert.deepEqual([...new Set(world.wakes.map(w => [w.run, w.event, w.owner].join()))], events.split(",").map(e => `run-A,${e},owner1`), `crash at ${crashAt}`);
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

// ---------- a named workflow fails for the commit, and a tag without its release ----------

const OLD = "d".repeat(40);
const run = ({ id = 1, attempt = 1, workflow = "release.yml", name = "Release", conclusion = "failure", to = 1, ...more } = {}) => ({ id, run_attempt: attempt, run_number: 40, workflow,
  name, status: "completed", conclusion, updated_at: at(to), html_url: `https://example.test/runs/${id}`, ...more });
const unreadable = text => text.includes("releases?per_page") || text.includes("release(tagName:");
const NAMED = { ...BARE, workflows: ["release.yml"] };
const PUBLISHES = { published: () => [["v1.2.2", -29 * H, OLD]], contains: ref => ref !== "v1.2.2" };
const finished = (number, { attempt = 1, sha = COMMIT, conclusion = "failure", runId = 9, workflow = "release.yml", to = number } = {}, sub) => wake(number, "workflow.completed",
  { occurredAt: at(to), payload: { workflow, name: "Release", runId, attempt, runNumber: 40, branch: "main", sha, event: "push", url: `https://example.test/runs/${runId}`, conclusion } }, sub);
const shipped = (number, tag = "v1.2.3") => wake(number, "release.published", { payload: { tag } });
const events = x => x.wakes.map(w => w.event);

// An event after the deadline cuts the last drain short.
const lateEvents = D => {
  const event = (n, t) => { const w = wake(n, "workflow.started"); w.events[0].occurredAt = at(t); return w; };
  return [event(1, D + 100), { ...event(1, 2 * MIN), events: [...event(1, 2 * MIN).events, ...event(2, D + 100).events], through: 2 }].map(w => [[D + 200, w]]);
};

test("7c: a release published after the deadline does not count, one before it does, however the watch ends", async () => {
  const D = 4 * MIN;
  const said = (time, wakes, setup, tagged = 0) => go({ ...BARE, until: at(D) }, { setup, wakes, gh: github({ ...PUBLISHES, tags: t => t >= tagged ? [["v1.2.3", 1, true]] : [],
    published: t => [...(t >= time ? [["v1.2.3", time, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]] }) });
  for (const setup of [() => {}, crowded()]) for (const wakes of [[], ...lateEvents(D)]) {
    for (const time of [D, D + 100]) {
      const x = await said(time, wakes, setup);
      assert.deepEqual([events(x), x.r.result ?? null], [["gave-up"], null]);
      assert.match(x.wakes[0].text, /The tag v1\.2\.3 has the fix, but this watch saw no release for it/);
    }
    // The timer sees this tag for the first time in the last look.
    assert.deepEqual(events(await said(D + 100, wakes, crowded(), D - 50)), ["gave-up"]);
    const y = await said(D - 50, wakes, setup);
    assert.deepEqual([events(y), y.r.result?.version], [["release"], "v1.2.3"]);
  }
  // A paused watch looks at nothing.
  const reads = {}, pause = world => { const exec = world.exec; world.exec = (cmd, args) => { if (world.subs[0]) world.subs[0].state = { _tag: "Paused", reason: { _tag: "Actor", actor: { _tag: "You" } } }; return exec(cmd, args); }; };
  const held = await go({ ...BARE, until: at(D) }, { setup: pause, wakes: lateEvents(D)[0], gh: github({ ...PUBLISHES, reads, tags: () => [["v1.2.3", 1, true]] }) });
  assert.deepEqual([events(held), reads.releases], [["gave-up"], 2]);
});

test("7c: where only tags count, the last look takes no tag that nobody had seen before", async () => {
  const lists = text => text.includes("releases?per_page") && elapsed() < H;
  for (const wakes of [[], ...lateEvents(H)]) {
    const x = await go({ ...BARE, until: until(1) }, { wakes, gh: github({ tags: t => t >= H ? [["v1.2.3", 1, true]] : [], down: lists }) });
    assert.deepEqual([events(x), x.r.result ?? null], [["gave-up"], null]);
    assert.match(x.wakes[0].text, /The tag v1\.2\.3 has the fix/);
  }
  // Its event came in time, and GitHub could not be read until the end.
  const seen = await go({ ...BARE, until: until(1) }, { wakes: [[H / 2, tag()]], gh: github({ tags: t => t >= H / 2 ? [["v1.2.3", 1, true]] : [], down: lists }) });
  assert.deepEqual([events(seen), seen.r.result?.version], [["release"], "v1.2.3"]);
  // It is gone at the end, and only a tag that an event had shown takes its place.
  const other = wake(2, "tag.created", { payload: { name: "v1.2.4" } }), gone = name => name === "v1.2.3" && elapsed() >= H;
  for (const [more, result] of [[[], undefined], [[[H * 3 / 4, other]], "v1.2.4"]]) {
    const x = await go({ ...BARE, until: until(1) }, { wakes: [[H / 2, tag()], ...more], gh: github({ tags: t => t >= H ? [["v1.2.4", 1, true]] : [["v1.2.3", 1, true]], gone, down: lists }) });
    assert.deepEqual([events(x), x.r.result?.version], [[result ? "release" : "gave-up"], result]);
  }
  // An older tag has the commit too: the known one counts.
  const both = await go({ ...BARE, until: until(1) }, { wakes: [[H / 2, tag()]], gh: github({ tags: () => [["v1.2.3", 2, true], ["v1.2.0", 1, true]], down: lists }) });
  assert.deepEqual([events(both), both.r.result?.version], [["release"], "v1.2.3"]);
});

test("7c: releases of another package say nothing about the watched tags", async () => {
  for (const [pattern, own, other] of [["v1.*", "v1.2.3", "vendor-v1.2.2"], ["kit2-v1.*", "kit2-v1.2.3", "kit1-v1.2.2"], ["kit-2-v1.2.3", "kit-2-v1.2.3", "kit-1-v1.2.2"], ["kit-2-v*", "kit-2-v1.2.3", "kit-1-v1.2.2"], ["kit-*", "kit-2-v1.2.3", "kit-1-v1.2.2"], [undefined, "v1.2.3", "vendor-v1.2.2"]]) {
    const gh = github({ published: () => [[other, -29 * H, OLD]], contains: ref => ref === own, tags: t => t >= H ? [[own, 1, true]] : [] });
    const x = await go({ ...BARE, pattern }, { gh, wakes: [[H, wake(1, "tag.created", { payload: { name: own } })]] });
    assert.deepEqual([events(x), x.r.result?.version, elapsed()], [["release"], own, H]);
    // Every character of a tag counts.
    const spaced = github({ published: () => [["\u00a0" + own.replace("1.2.3", "0.9.10"), -29 * H, OLD]], contains: ref => ref === own, tags: t => t >= H ? [[own, 1, true]] : [] });
    assert.deepEqual(events(await go({ ...BARE, pattern }, { gh: spaced, wakes: [[H, wake(1, "tag.created", { payload: { name: own } })]] })), ["release"]);
    // An older release of the same package does.
    const same = github({ published: () => [[own.replace("1.2.3", "0.9.10"), -29 * H, OLD]], contains: ref => ref === own, tags: t => t >= H ? [[own, 1, true]] : [] });
    const y = await go({ ...BARE, pattern, until: until(5) }, { gh: same, wakes: [[H, wake(1, "tag.created", { payload: { name: own } })]] });
    assert.deepEqual(events(y), ["tag-without-release", "gave-up"]);
  }
});

test("7c: beside releases that match, a tag of another kind counts only by its event, as before", async () => {
  const tags = () => [["backup-1", 1, true]], event = wake(1, "tag.created", { payload: { name: "backup-1" } });
  for (const [wakes, result] of [[[], undefined], [[[H, event]], "backup-1"]]) {
    const x = await go({ ...BARE, pattern: undefined, until: until(4) }, { gh: github({ ...PUBLISHES, tags }), wakes });
    assert.deepEqual([events(x), x.r.result?.version], [[result ? "release" : "gave-up"], result]);
  }
});

test("7c: a waiting tag hides no other one that needs no release", async () => {
  const other = "v1.2.4-rc.1", tags = from => t => [...(t >= from ? [[other, 2, true]] : []), ...(t >= H ? [["v1.2.3", 1, true]] : [])];
  const event = [1.5 * H, wake(2, "tag.created", { payload: { name: other } })];
  // Its event comes while GitHub cannot be read, for a moment or until the end.
  for (const [end, at_] of [[1.6 * H, 2.5 * H], [4 * H, 4 * H + 1000]]) {
    const x = await go({ ...BARE, until: until(4) }, { wakes: [[H, tag()], event], gh: github({ ...PUBLISHES, tags: tags(1.5 * H), down: text => unreadable(text) && elapsed() >= 1.5 * H && elapsed() < end }) });
    assert.deepEqual([events(x), x.r.result?.version, elapsed()], [["release"], other, at_]);
  }
  // The timer finds it beside the first one, or in its place, during the watch and at the deadline.
  for (const gone of [() => false, name => name === "v1.2.3" && elapsed() >= 1.5 * H]) for (const [from, end] of [[1.5 * H, 9], [4 * H - MIN, 4]]) {
    const x = await go({ ...BARE, until: until(end) }, { setup: crowded(), gh: github({ ...PUBLISHES, gone, tags: t => tags(from)(t).filter(([name]) => !gone(name)) }) });
    assert.deepEqual([x.r.result?.version, elapsed() <= from + H + MIN], [other, true]);
    assert.equal(events(x).at(-1), "release");
  }
  // The timer also notices a tag that was deleted and came back.
  const there = t => t >= H && (t < 2 * H || t >= 6 * H);
  const back = await go({ ...BARE, until: until(12) }, { setup: crowded(), gh: github({ ...PUBLISHES, gone: () => !there(elapsed()), tags: t => there(t) ? [["v1.2.3", 1, true]] : [] }) });
  assert.deepEqual(events(back), ["tag-without-release", "gave-up"]);
});

test("7c: any number of releases of other packages does not hide that a release has to follow", async () => {
  const crowd = others => ({ ...PUBLISHES, published: () => [...Array.from({ length: others }, (_, i) => [`kit-${i}`, -i - 1, "f".repeat(40)]), ["v1.2.2", -29 * H, OLD]] });
  for (const others of [40, 150, 450]) {
    const x = await go(BARE, { gh: github(crowd(others)), wakes: [[H, tag()], [2 * H, shipped(2)]] });
    assert.deepEqual([events(x), elapsed()], [["release"], 2 * H], String(others));
  }
  // All of them are of other packages: then the tag is the release.
  const alone = await go(BARE, { gh: github({ ...crowd(0), published: () => crowd(150).published().slice(0, 150) }), wakes: [[H, tag()]] });
  assert.deepEqual([events(alone), elapsed()], [["release"], H]);
  // As many as are read, and all of other packages.
  const full = await go(BARE, { gh: github({ ...crowd(0), published: () => crowd(1000).published().slice(0, 1000) }), wakes: [[H, tag()]] });
  assert.deepEqual([events(full), elapsed()], [["release"], H]);
  // More than are read: a tag alone is no proof then.
  assert.deepEqual(events(await go({ ...BARE, until: until(9) }, { gh: github(crowd(1000)), wakes: [[H, tag()]] })), ["tag-without-release", "gave-up"]);
  // A draft of the awaited release is not published yet. Drafts are no releases, but they fill a page.
  const draft = { ...PUBLISHES, published: () => [["v1.2.3", 1, COMMIT, true], ["v1.2.2", -29 * H, OLD]] };
  const drafts = Array.from({ length: 100 }, () => "~").join("\n") + "\nv1.2.2\thttps://example.test/v1.2.2";
  for (const options of [draft, { ...PUBLISHES, releases: () => drafts }]) {
    assert.deepEqual(events(await go({ ...BARE, until: until(5) }, { gh: github(options), wakes: [[H, tag()]] })), ["tag-without-release", "gave-up"]);
  }
  const every = await go({ ...BARE, pattern: undefined, until: until(5) }, { gh: github({ ...PUBLISHES, releases: () => "~", tags: () => [["v1.2.3", 1, true]] }) });
  assert.deepEqual(events(every), ["release"]);
  // A commit that shipped long ago: its tag has a release that is not among the newest five.
  const old = { ...PUBLISHES, published: () => [...Array.from({ length: 6 }, (_, i) => [`v1.9.${i}`, -i - 1, "f".repeat(40)]), ["v1.2.3", -29 * H, OLD]], contains: () => false, tags: () => [["v1.2.3", 1, true]] };
  const long = await go(BARE, { gh: github(old) });
  assert.deepEqual([long.r.result.version, elapsed()], ["v1.2.3", 0]);
});

test("7c: a caller that reads the result, and an owner who cannot be told, leave a quiet note", async () => {
  for (const options of [{ invoked: true }, { then: undefined }]) {
    const x = await go({ ...BARE, ...options, until: until(5) }, { gh: github(PUBLISHES), wakes: [[H, tag()]] });
    assert.ok(!events(x).includes("tag-without-release"));
    assert.equal(x.notes.find(n => n.slug === "tag-without-release").inbox, false);
  }
});

test("7c: a tag that replaces the waiting one gets its own two hours", async () => {
  const x = await go({ ...BARE, until: until(6) }, { gh: github({ ...PUBLISHES, tags: t => [[t < 1.95 * H ? "v1.2.3" : "v1.2.4", 2, true]], gone: name => name === "v1.2.3" && elapsed() >= 1.95 * H }) });
  assert.deepEqual(events(x), ["tag-without-release", "gave-up"]);
  assert.match(x.wakes[0].text, /The tag v1\.2\.4 has the fix/);
  assert.equal(Date.parse(x.r.log.find(l => l.name === "note/tag-without-release").t), now + 4 * H);
});

test("7c: a failed look at a new tag ends nothing, and the next regular look finds what is there", async () => {
  const down = text => unreadable(text) && elapsed() >= H && elapsed() < H + 5 * MIN;
  const said = options => go({ ...BARE, until: until(6) }, { wakes: [[H, tag()]], gh: github({ ...PUBLISHES, tags: t => t >= H ? [["v1.2.3", 1, true]] : [], down, ...options }) });
  const there = await said({ published: t => [...(t >= H ? [["v1.2.3", H, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]] });
  assert.deepEqual([events(there), there.r.result?.version, elapsed()], [["release"], "v1.2.3", 2 * H]);
  const only = await said({ published: () => [] });
  assert.deepEqual([events(only), only.r.result?.version], [["release"], "v1.2.3"]);
  const missing = await said({});
  assert.deepEqual(events(missing), ["tag-without-release", "gave-up"]);
  assert.equal(Date.parse(missing.r.log.find(l => l.name === "note/tag-without-release").t), now + 3 * H);
});

test("7c: every read of a look has to work, and none of them alone says anything", async () => {
  const published = t => [...(t >= 2.5 * H ? [["v1.2.3", 2.5 * H, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]], tags = t => t >= H ? [["v1.2.3", 1, true]] : [];
  for (const read of ["releases?per_page", "release(tagName:", "TAG_COMMIT_DATE", "/compare/v1.2.3", "/compare/v1.2.2"]) {
    const said = (end, until_) => go({ ...BARE, until: until(until_) }, { wakes: [[H, tag()]], gh: github({ ...PUBLISHES, published, tags, down: text => text.includes(read) && elapsed() >= H + MIN && elapsed() < end }) });
    const back = await said(4.5 * H, 9);
    assert.deepEqual([events(back), back.r.result?.version], [["release"], "v1.2.3"], read);
    // Its own release is asked for first, so what fails after that no longer matters.
    if (elapsed() < 4 * H) continue;
    const dark = await said(99 * H, 6);
    assert.deepEqual(events(dark), ["gave-up"], read);
    assert.match(dark.wakes[0].text, /The tag v1\.2\.3 has the fix, but this watch saw no release for it\. The releases that already exist could not be read, so the fix may be out/, read);
  }
});

test("7c: a comparison that failed is repeated every hour, also while a tag waits", async () => {
  const published = () => [["v1.2.4", -1, COMMIT], ["v1.2.2", -29 * H, OLD]], tags = () => [["v1.2.3", -2, true]];
  const said = (from, to, end = 6) => go({ ...BARE, until: until(end) }, { gh: github({ ...PUBLISHES, published, tags, down: text => text.includes("/compare/v1.2.4") && elapsed() >= from && elapsed() < to }) });
  const early = await said(0, H / 2);
  assert.deepEqual([events(early), early.r.result?.version, elapsed() <= 1.5 * H], [["release"], "v1.2.4", true]);
  assert.match(early.notes.find(n => n.slug === "announce").text, /already exist could not be checked/);
  const late = await said(0, 2.5 * H);
  assert.deepEqual([events(late), late.r.result?.version], [["release"], "v1.2.4"]);
  const never = await said(0, 9 * H);
  assert.match(never.wakes.at(-1).text, /releases that already exist could not be read/);
  // The last look is the first one that works, and finds nothing: then everything was checked.
  const blind = to => go({ ...BARE, until: until(3.75) }, { gh: github({ ...PUBLISHES, published, tags, contains: name => name === "v1.2.3", down: text => text.includes("/compare/v1.2.4") && elapsed() < to }) });
  assert.match((await blind(9 * H)).wakes.at(-1).text, /releases that already exist could not be read/);
  assert.doesNotMatch((await blind(3.7 * H)).wakes.at(-1).text, /releases that already exist could not be read/);
});

test("7c: a tag that was gone and came back has two hours of its own", async () => {
  const there = t => t < H || t >= 2.5 * H;
  const x = await go({ ...BARE, until: until(6) }, { wakes: [[2.5 * H, tag()]], gh: github({ ...PUBLISHES, tags: t => there(t) ? [["v1.2.3", 0, true]] : [], gone: name => name === "v1.2.3" && !there(elapsed()) }) });
  assert.equal(Date.parse(x.r.log.find(l => l.name === "note/tag-without-release").t), now + 4.5 * H);
});

test("7c: a comparison that fails only when the two hours are over is repeated an hour later", async () => {
  const published = t => [...(t >= H ? [["v1.2.4", H, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]];
  for (const wakes of [[], [[2.9 * H, wake(1, "workflow.started")], [3.8 * H, wake(2, "workflow.started")]]]) {
    const x = await go({ ...BARE, workflows: ["release.yml"], until: until(8) }, { wakes, gh: github({ ...PUBLISHES, published, tags: () => [["v1.2.3", 0, true]], down: text => text.includes("/compare/v1.2.4") && elapsed() < 2.5 * H }) });
    assert.deepEqual([x.r.result?.version, elapsed() <= 3 * H], ["v1.2.4", true]);
  }
});

test("7c: other events do not hold up the hourly look at what already exists", async () => {
  const at = new Set();
  const x = await go({ ...BARE, workflows: ["release.yml"], until: until(7) }, { wakes: Array.from({ length: 13 }, (_, i) => [(i + 1) * H / 2, wake(i + 1, "workflow.started")]),
    gh: github({ ...PUBLISHES, published: () => [["v1.2.4", -1, COMMIT], ["v1.2.2", -29 * H, OLD]], down: text => text.includes("/compare/v1.2.4") && !!at.add(elapsed()) && elapsed() < 2.1 * H }) });
  assert.deepEqual([events(x), elapsed() <= 3.5 * H], [["release"], true]);
  // They come shortly before every full hour here: the look still comes at the hour.
  const steady = new Set();
  await go({ ...BARE, workflows: ["release.yml"], until: until(5) }, { wakes: [58, 117, 176, 235].map((m, i) => [m * MIN, wake(i + 1, "workflow.started")]),
    gh: github({ ...PUBLISHES, published: () => [["v1.2.4", -1, COMMIT], ["v1.2.2", -29 * H, OLD]], down: text => text.includes("/compare/v1.2.4") && !!steady.add(elapsed()) }) });
  assert.ok([...steady].every((t, i, all) => !i || t - all[i - 1] <= H), String([...steady]));
  const looks = [...at].filter(t => t > 5 * MIN);
  assert.ok(looks.length >= 2 && looks.every((t, i) => !i || t - looks[i - 1] >= H / 2), String(looks));
});

test("7c: where tags get a GitHub release, the tag alone does not end the watch", async () => {
  const x = await go(BARE, { gh: github(PUBLISHES), wakes: [[H, tag()], [H + 40 * MIN, shipped(2)]] });
  assert.deepEqual(events(x), ["release"]);
  assert.match(x.wakes[0].text, /release\.published #2/);
  // The release can be there before the event of its tag is read.
  const quick = await go(BARE, { gh: github({ ...PUBLISHES, published: t => [...(t > MIN ? [["v1.2.3", MIN, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]] }), wakes: [[H / 2, tag()]] });
  assert.deepEqual([events(quick), quick.r.result.version], [["release"], "v1.2.3"]);
  // A repository that only tags ends at the tag.
  const bare = await go(BARE, { gh: github(), wakes: [[H, tag()]] });
  assert.deepEqual([events(bare), elapsed()], [["release"], H]);
});

test("7c: the first release of a pinned version or a new line is judged by the earlier ones", async () => {
  for (const pattern of ["v1.3.0", "v1.3.*", "v?.3.0"]) {
    const before = { ...PUBLISHES, tags: t => t > -1 ? [["v1.3.0", 1, true]] : [] };
    const x = await go({ ...BARE, pattern }, { gh: github({ ...before }), wakes: [[H, shipped(1, "v1.3.0")]] });
    assert.deepEqual([events(x), elapsed()], [["release"], H], pattern);
  }
  // The same for a tag that appears during the watch.
  const pinned = await go({ ...BARE, pattern: "v1.3.0" }, { gh: github(PUBLISHES), wakes: [[H, wake(1, "tag.created", { payload: { name: "v1.3.0" } })], [2 * H, shipped(2, "v1.3.0")]] });
  assert.deepEqual([events(pinned), elapsed()], [["release"], 2 * H]);
  // Releases of another package say nothing about this one.
  const other = await go({ ...BARE, pattern: "kit-v1.3.0" }, { gh: github({ ...PUBLISHES, tags: () => [["kit-v1.3.0", 1, true]] }) });
  assert.deepEqual([other.r.result.version, elapsed()], ["kit-v1.3.0", 0]);
});

test("7c: a tag that gets no release is told once after two hours, and the watch goes on", async () => {
  const x = await go({ ...BARE, until: until(50) }, { gh: github(PUBLISHES), wakes: [[H, tag()], [5 * H, wake(2, "tag.created", { payload: { name: "v1.2.4" } })]] });
  assert.deepEqual(events(x), ["tag-without-release", "gave-up"]);
  assert.match(x.wakes[0].text, /^Tag without a release: o\/r v1\.\*[\s\S]*The tag v1\.2\.3 has the fix, but GitHub shows no release for it[\s\S]*tag\/v1\.2\.3[\s\S]*goes on[\s\S]*t3 workflow cancel run-A/);
  const told = x.r.log.find(l => l.name === "note/tag-without-release").t;
  assert.equal(Date.parse(told), now + 3 * H);
  assert.match(x.wakes[1].text, /The tag v1\.2\.3 has the fix/);
  assert.deepEqual(x.inbox, []);
  const invoked = await go({ ...BARE, invoked: true, until: until(9) }, { gh: github(PUBLISHES), wakes: [[H, tag()]] });
  assert.ok(!events(invoked).includes("tag-without-release") && invoked.notes.some(n => n.slug === "tag-without-release" && !n.inbox));
  const later = await go(BARE, { gh: github(PUBLISHES), wakes: [[H, tag()], [9 * H, shipped(2, "v1.3.0")]] });
  assert.deepEqual([events(later), later.r.result.version], [["tag-without-release", "release"], "v1.3.0"]);
});

test("7c: a hand-sent event proves neither a release nor another tag than the watched one", async () => {
  const there = { ...PUBLISHES, tags: t => t > 0 ? [["v1.2.3", 1, true], ["v9.0.0", 2, true]] : [] };
  const sent = async (event, options = {}) => { const x = await go({ ...BARE, until: until(5) }, { gh: github({ ...there, ...options }), wakes: [[H, { ...event, source: "manual" }]] }); return [events(x), elapsed()]; };
  const other = { tags: t => t > 0 ? [["v9.0.0", 2, true]] : [] };
  assert.deepEqual(await sent(shipped(1)), [["tag-without-release", "gave-up"], 5 * H + 1000]);
  assert.deepEqual(await sent(shipped(1, "v9.0.0"), other), [["gave-up"], 5 * H + 1000]);
  assert.deepEqual(await sent(wake(1, "tag.created", { payload: { name: "v9.0.0" } }), other), [["gave-up"], 5 * H + 1000]);
  assert.deepEqual(await sent(shipped(1), { published: t => [...(t > MIN ? [["v1.2.3", MIN, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]] }), [["release"], H]);
});

test("7c: a release that came after the warning is found at the deadline, also without its event", async () => {
  const late = t => [...(t > 5 * H ? [["v1.2.3", 5 * H, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]];
  for (const setup of [() => {}, crowded()]) {
    const x = await go({ ...BARE, until: until(8) }, { setup, gh: github({ ...PUBLISHES, published: late, tags: () => [["v1.2.3", 1, true]] }) });
    assert.deepEqual([events(x), x.r.result?.version], [["tag-without-release", "release"], "v1.2.3"]);
  }
});

test("7c: the release of the waiting tag itself counts, whatever older tag has the commit too", async () => {
  // v1.0.9 has the commit but never got a release, and five newer releases without the commit hide the one of v1.2.3.
  const line = Array.from({ length: 5 }, (_, i) => [`v1.9.${i}`, -i - 1, "f".repeat(40)]);
  for (const from of [2 * H, 5 * H]) for (const setup of [() => {}, crowded()]) {
    const x = await go({ ...BARE, until: until(8) }, { setup, wakes: [[H, tag()]], gh: github({ contains: ref => ref === "v1.2.3", published: t => [...line, ...(t > from ? [["v1.2.3", from, COMMIT]] : [])],
      tags: t => t > 1.5 * H ? [["v1.2.3", 9, true], ["v1.0.9", 1, true]] : [] }) });
    assert.deepEqual([events(x), x.r.result?.version], [from < 3 * H ? ["release"] : ["tag-without-release", "release"], "v1.2.3"]);
  }
});

test("7c: a waiting tag that was moved off the commit or deleted proves nothing any more", async () => {
  const out = from => t => [...(t > from ? [["v1.2.3", from, OLD]] : []), ["v1.2.2", -29 * H, OLD]];
  // Moved before the time is over, and moved after the owner heard of it.
  for (const [moved, told] of [[2 * H, []], [4 * H, ["tag-without-release"]]]) for (const deleted of [false, true]) {
    const x = await go({ ...BARE, until: until(8) }, { wakes: [[H, tag()], ...(deleted ? [] : [[moved + MIN, shipped(2)]])], gh: github({ ...PUBLISHES, published: deleted ? PUBLISHES.published : out(moved),
      contains: ref => ref === "v1.2.3" && elapsed() < moved, gone: ref => ref === "v1.2.3" && deleted && elapsed() >= moved }) });
    assert.deepEqual(events(x), [...told, "gave-up"], `${moved / H} ${deleted}`);
    assert.doesNotMatch(x.wakes.at(-1).text, /v1\.2\.3/);
  }
  // Another tag that has the commit now waits in its place, for its own two hours.
  const next = await go({ ...BARE, until: until(8) }, { wakes: [[H, tag()]], gh: github({ ...PUBLISHES, contains: ref => ref === "v1.2.4" || (ref === "v1.2.3" && elapsed() < 2 * H), tags: t => t > 2 * H ? [["v1.2.4", 9, true]] : [] }) });
  assert.deepEqual(events(next), ["tag-without-release", "gave-up"]);
  assert.match(next.wakes[0].text, /The tag v1\.2\.4 has the fix/);
  assert.equal(Date.parse(next.r.log.find(l => l.name === "note/tag-without-release").t), now + 5 * H);
});

test("7c: a release that could not be looked up is never called missing", async () => {
  const dark = { ...PUBLISHES, tags: t => t > 5 * H - MIN ? [["v1.2.3", 9, true]] : [], down: text => unreadable(text) && elapsed() >= 5 * H - MIN };
  const x = await go({ ...BARE, until: until(5) }, { setup: crowded(), gh: github(dark) });
  assert.match(x.wakes[0].text, /The tag v1\.2\.3 has the fix, but this watch saw no release for it\. The releases that already exist could not be read/);
  const y = await go({ ...BARE, until: until(4) }, { gh: github({ ...PUBLISHES, down: text => unreadable(text) && elapsed() > 2 * H }), wakes: [[H, tag()]] });
  assert.deepEqual(events(y), ["gave-up"]);
  assert.match(y.wakes[0].text, /could not be read, so the fix may be out/);
});

test("7c: a tag from before the start waits the same way; a missed event is caught when the time is over", async () => {
  const old = { ...PUBLISHES, tags: () => [["v1.2.3", 1, true]] };
  assert.deepEqual(events(await go({ ...BARE, until: until(9) }, { gh: github(old) })), ["tag-without-release", "gave-up"]);
  const x = await go(BARE, { gh: github({ ...old, published: t => [...(t > H ? [["v1.2.3", H, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]] }) });
  assert.deepEqual([events(x), x.r.result.version, elapsed()], [["release"], "v1.2.3", 2 * H]);
  // An unreadable GitHub is never a missing release.
  const dark = await go({ ...BARE, until: until(6) }, { gh: github({ ...old, down: text => unreadable(text) && elapsed() > H && elapsed() < 4 * H }) });
  assert.deepEqual(events(dark), ["tag-without-release", "gave-up"]);
  assert.ok(Date.parse(dark.r.log.find(l => l.name === "note/tag-without-release").t) >= now + 4 * H);
});

test("7c: the same holds when code looks at the tags on a timer", async () => {
  const tags = t => t > 1.5 * H ? [["v1.2.3", 9, true]] : [];
  const x = await go({ ...BARE, until: until(9) }, { setup: crowded(), gh: github({ ...PUBLISHES, tags }) });
  assert.deepEqual(events(x), ["tag-without-release", "gave-up"]);
  const y = await go(BARE, { setup: crowded(), gh: github({ ...PUBLISHES, tags }), wakes: [[4 * H, shipped(1)]] });
  assert.deepEqual([events(y), y.r.result.version], [["release"], "v1.2.3"]);
  const last = await go({ ...BARE, until: until(5) }, { setup: crowded(), gh: github({ ...PUBLISHES, tags: t => t > 5 * H - MIN ? [["v1.2.3", 9, true]] : [] }) });
  assert.match(last.wakes[0].text, /The tag v1\.2\.3 has the fix, but this watch saw no release/);
});

test("7a: each failed attempt to publish the commit wakes the owner once, and a later success only says shipped", async () => {
  const x = await go(NAMED, { gh: github(PUBLISHES), wakes: [[H, finished(1)], [2 * H, finished(1)], [3 * H, finished(2, { attempt: 2, conclusion: "timed_out" })], [4 * H, finished(3, { attempt: 3, conclusion: "success" })], [4 * H + 1, shipped(4)]] });
  assert.deepEqual(events(x), ["publish-failed-9-1", "publish-failed-9-2", "release"]);
  assert.match(subscribed(x.world)[0], / workflows=\["release\.yml"\] --types tag\.created,release\.published,workflow\.started,workflow\.completed /);
  const { text } = x.wakes[0];
  for (const said of [/^Publishing failed: o\/r v1\.\*/, /Release run #40, attempt 1,.*"failure"/, /https:\/\/example\.test\/runs\/9/, /As far as this watch can see, no release/, /goes on/, /starts nothing again: whether to rerun is your decision/]) assert.match(text, said);
  assert.match(x.wakes[1].text, /attempt 2,.*"timed_out"/);
  assert.deepEqual(x.inbox, []);
  assert.ok(x.world.calls.every(c => !/rerun|dispatch|--method|-X /.test(c)));
});

test("7a: a run that had failed before the start counts, also with a short commit, and quiet hours repeat nothing", async () => {
  const reads = {};
  const x = await go({ ...NAMED, sha: COMMIT.slice(0, 9), until: until(60) }, { gh: github({ ...PUBLISHES, reads, runs: () => [run({ id: 9 }), run({ id: 8, conclusion: "success" })] }) });
  assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"]);
  assert.equal(reads.runs, 3, "one at the start, one after the first poll of the connector and one at the deadline");
  // A newer run, one still going and one that failed for another workflow say nothing.
  for (const mine of [[run({ id: 9 }), run({ id: 10, conclusion: "success", to: 2 })], [run({ id: 9, attempt: 2, status: "in_progress", conclusion: null })], [run({ workflow: "tests.yml", name: "Publish tests" })]])
    assert.deepEqual(events(await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, runs: () => mine }) })), ["gave-up"]);
});

test("7a: a run that failed between the start and the first poll is found by the second look", async () => {
  const x = await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, runs: t => t > MIN ? [run({ id: 9 })] : [] }) });
  assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"]);
});

const toldAt = (x, id = "9-1") => Date.parse(x.r.log.find(l => l.name === `note/publish-failed-${id}`).t) - now;
test("7a: an early event or a replaced subscription does not use up the second look", async () => {
  const early = await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, runs: t => t > MIN ? [run({ id: 9 })] : [] }), wakes: [[1000, finished(1, { sha: OLD })], [2000, finished(2, { sha: OLD })]] });
  assert.deepEqual(events(early), ["publish-failed-9-1", "gave-up"]);
  assert.equal(toldAt(early), 5 * MIN);
  // Nor does a tag that waits for its release hold it up.
  const waiting = await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, tags: () => [["v1.2.3", 1, true]], runs: () => [run({ id: 9 })], down: text => /\/runs\?/.test(text) && elapsed() < 10 * MIN }) });
  assert.ok(toldAt(waiting) < 20 * MIN, String(toldAt(waiting) / MIN));
  // The replacement starts with a new baseline: what failed before it, or right after it, is still found. A look that fails is repeated.
  for (const from of [2.5 * H, 3 * H + MIN]) for (const dark of [false, true]) {
    let dropped = false;
    const x = await go({ ...NAMED, until: until(9) }, { gh: github({ ...PUBLISHES, runs: t => t > from ? [run({ id: 9 })] : [], down: text => dark && /actions\/.*runs\?/.test(text) && elapsed() >= 3 * H && elapsed() < 4 * H }),
      wakes: [[3 * H + 1000, finished(1, { sha: OLD }, "sub_2")]], setup: world => {
        const exec = world.exec;
        world.exec = (cmd, args) => {
          if (elapsed() >= 3 * H && !dropped) { dropped = true; world.subs[0].state = { _tag: "Ended", reason: { _tag: "Connector", reason: "connection timed out" } }; }
          return exec(cmd, args);
        };
      } });
    assert.equal(x.world.subs.length, 2);
    assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"], `${from / H} ${dark}`);
    assert.ok(toldAt(x) < (dark ? 4.5 : 3.5) * H, `${from / H} ${dark} ${toldAt(x) / H}`);
  }
});

test("7a: tags or releases that cannot be read do not hide a failed run", async () => {
  const down = text => text.includes("TAG_COMMIT_DATE");
  const x = await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, down, runs: () => [run({ id: 9 })] }) });
  assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"]);
  assert.match(x.wakes[0].text, /could not read the releases that already exist/);
  assert.match(x.wakes[0].text, /goes on/);
  // Nor does a connector that cannot reach GitHub.
  const outage = world => { const exec = world.exec; world.exec = (cmd, args) => {
    const out = exec(cmd, args);
    if (cmd !== "exangelos" || args[0] !== "list" || elapsed() >= 3 * H) return out;
    return JSON.stringify(JSON.parse(out).map(row => ({ ...row, observation: { since: at(0), reason: "GitHub is unavailable" } })));
  }; };
  const y = await go({ ...NAMED, until: until(6) }, { setup: outage, gh: github({ ...PUBLISHES, runs: t => [run({ id: 9 }), ...(t > H ? [run({ id: 10 })] : [])] }) });
  assert.deepEqual(events(y), ["publish-failed-9-1", "publish-failed-10-1", "gave-up"]);
  assert.ok(toldAt(y) < 5 * MIN && toldAt(y, "10-1") >= 3 * H && toldAt(y, "10-1") < 4.5 * H, String(toldAt(y, "10-1") / H));
});

test("7a: a deadline before the second look brings that look forward", async () => {
  const short = async (to, options = {}) => go({ ...NAMED, until: at(4 * MIN) }, { gh: github({ ...PUBLISHES, runs: t => t > to ? [run({ id: 9, to })] : [], ...options }) });
  const x = await short(1000);
  assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"]);
  assert.match(x.wakes[0].text, /was published before the deadline\.[\s\S]*reached its deadline and ends now/);
  assert.doesNotMatch(x.wakes[0].text, /goes on|has been published/);
  // What failed after the deadline is no longer this watch's business.
  assert.deepEqual(events(await short(4 * MIN + 1, { runs: t => t >= 4 * MIN ? [run({ id: 9, to: 5 * MIN })] : [] })), ["gave-up"]);
  const dark = await short(1000, { down: text => /workflows\/.*runs\?/.test(text) && elapsed() > 1 });
  assert.match(dark.wakes[0].text, /runs of release\.yml could not be read/);
});

test("7a: a late event during the last drain does not skip the last looks", async () => {
  const D = 4 * MIN;
  const event = (number, options, t) => { const w = finished(number, options); w.events[0].occurredAt = at(t); return w; };
  const late = event(1, { sha: OLD }, D + 100);
  const mixed = { ...event(1, { sha: OLD }, 2 * MIN), events: [...event(1, { sha: OLD }, 2 * MIN).events, ...event(2, { sha: OLD }, D + 100).events], through: 2 };
  const fails = { ...PUBLISHES, runs: t => t > 1000 ? [run({ id: 9, to: 1000 })] : [] };
  const said = (gh, wakes, options = {}) => go({ ...NAMED, until: at(D) }, { gh: github(gh), wakes, ...options });
  for (const last of [late, mixed]) {
    const x = await said(fails, [[D + 200, last]]);
    assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"]);
    assert.match(x.wakes[0].text, /reached its deadline and ends now/);
    assert.match(x.wakes[1].text, /late events could not be dated/);
    // The release of a waiting tag is looked up as well.
    const waiting = { ...PUBLISHES, tags: () => [["v1.2.3", 1, true]] };
    const y = await said({ ...waiting, published: t => [...(t > MIN ? [["v1.2.3", MIN, COMMIT]] : []), ["v1.2.2", -29 * H, OLD]] }, [[D + 200, last]]);
    assert.deepEqual([events(y), y.r.result?.version], [["release"], "v1.2.3"]);
    const alone = await said(waiting, [[D + 200, last]]);
    assert.match(alone.wakes.at(-1).text, /The tag v1\.2\.3 has the fix, but this watch saw no release for it/);
  }
  // A paused watch looks at nothing, here either.
  const reads = {};
  const pause = world => { const exec = world.exec; world.exec = (cmd, args) => { if (world.subs[0]) world.subs[0].state = { _tag: "Paused", reason: { _tag: "Actor", actor: { _tag: "You" } } }; return exec(cmd, args); }; };
  assert.deepEqual(events(await said({ ...fails, reads }, [[D + 200, late]], { setup: pause })), ["gave-up"]);
  assert.equal(reads.runs, undefined);
});

test("7a: at the deadline only the last look tells of a failure, and not of one that a later success made up for", async () => {
  const D = 4 * MIN, event = finished(1);
  event.events[0].occurredAt = at(2 * MIN);
  const said = async runs => events(await go({ ...NAMED, workflows: ["release.yml", "tests.yml"], until: at(D) }, { wakes: [[D + 100, event]], gh: github({ ...PUBLISHES, runs: t => t >= 3 * MIN ? runs : [] }) }));
  const failure = run({ id: 9, to: 2 * MIN }), success = { conclusion: "success", to: 3 * MIN };
  assert.deepEqual(await said([failure]), ["publish-failed-9-1", "gave-up"]);
  assert.deepEqual(await said([failure, run({ id: 10, ...success })]), ["gave-up"]);
  assert.deepEqual(await said([run({ id: 9, attempt: 2, ...success })]), ["gave-up"]);
  // An older success and one of another workflow make up for nothing.
  assert.deepEqual(await said([run({ id: 8, ...success, to: MIN }), failure, run({ id: 11, workflow: "tests.yml", ...success })]), ["publish-failed-9-1", "gave-up"]);
});

test("7a: a failure that is reported only after the deadline is told, whatever the last look shows", async () => {
  const D = 4 * MIN, failed = finished(1, { to: 2 * MIN }), wakes = [[D + 100, failed]], again = [run({ id: 9, attempt: 2, status: "in_progress", conclusion: null })];
  const said = (gh, options = {}) => go({ ...NAMED, until: at(D) }, { gh: github({ ...PUBLISHES, ...gh }), wakes, ...options });
  const pause = world => { const exec = world.exec; world.exec = (cmd, args) => { if (world.subs[0]) world.subs[0].state = { _tag: "Paused", reason: { _tag: "Actor", actor: { _tag: "You" } } }; return exec(cmd, args); }; };
  const undated = { ...failed, events: [...failed.events, ...finished(2, { sha: OLD, to: D + 100 }).events], through: 2 };
  for (const x of [await said({ runs: t => t > MIN ? again : [] }), await said({ down: text => /\/runs\?/.test(text) && elapsed() > MIN }), await said({}, { setup: pause }), await said({}, { wakes: [[D + 100, undated]] })]) {
    assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"]);
    assert.match(x.wakes[0].text, /reached its deadline and ends now/);
  }
  // Events come in another order than the runs ended, so one from after the deadline can stand before or between them.
  const batch = (...parts) => [[D + 100, { ...failed, events: parts.flatMap((w, i) => w.events.map(e => ({ ...e, number: i + 1 }))), through: parts.length }]];
  const after = finished(1, { runId: 20, sha: OLD, to: D }), tooLate = finished(1, { runId: 21, to: D + 1 }), success = finished(1, { runId: 10, conclusion: "success", to: 3 * MIN });
  const dark = { down: text => /\/runs\?/.test(text) && elapsed() > MIN };
  for (const [parts, told] of [[[after, failed], true], [[failed, after], true], [[failed, after, success], false], [[after, success, failed], false], [[tooLate, after], false]])
    assert.deepEqual(events(await said(dark, { wakes: batch(...parts) })), [...(told ? ["publish-failed-9-1"] : []), "gave-up"]);
  assert.deepEqual(events(await said(dark, { wakes: batch(after, failed).map(([ms, w]) => [ms, { ...w, source: "manual" }]) })), ["gave-up"]);
  // Unless its success is reported as well before the end.
  const made = finished(2, { attempt: 2, conclusion: "success", to: 3 * MIN });
  assert.deepEqual(events(await said({}, { wakes: [...wakes, [D + 200, made]] })), ["gave-up"]);
});

test("7a: a failure that arrives after its successful retry was seen is not told, whatever showed the retry", async () => {
  const D = 4 * MIN, success = { attempt: 2, conclusion: "success", to: 1.5 * MIN }, first = finished(1, { to: MIN });
  // A look at the runs, or an earlier event, showed the success.
  const looked = await go({ ...NAMED, until: until(2) }, { wakes: [[H, first]], gh: github({ ...PUBLISHES, runs: () => [run({ id: 9, ...success })] }) });
  const event = await go({ ...NAMED, until: until(4) }, { wakes: [[H, finished(1, success)], [2 * H, finished(2, { to: MIN })]], gh: github(PUBLISHES) });
  assert.deepEqual([events(looked), events(event)], [["gave-up"], ["gave-up"]]);
  // It stays known when a later look shows only the third attempt.
  const third = await go({ ...NAMED, until: at(D) }, { wakes: [[D + 200, first]], gh: github({ ...PUBLISHES, runs: t => [t < 2 * MIN ? run({ id: 9, ...success }) : run({ id: 9, attempt: 3, to: 3 * MIN })] }) });
  assert.deepEqual(events(third), ["publish-failed-9-3", "gave-up"]);
});

test("7a: a look at the runs that fails or ends halfway counts as not made, and is made again", async () => {
  const skipped = Array.from({ length: 100 }, (_, i) => run({ id: 200 + i, conclusion: "skipped", from: -4, to: -3 }));
  for (const [workflows, part] of [[["release.yml", "second.yml"], "/workflows/second.yml/"], [["release.yml"], "&page=2"]]) {
    const said = end => go({ ...NAMED, workflows, until: until(3) }, { gh: github({ ...PUBLISHES, runs: () => [run({ id: 900, from: -2, to: -1 }), ...skipped], down: text => text.includes(part) && elapsed() < end }) });
    const never = await said(9 * H);
    assert.deepEqual(events(never), ["gave-up"]);
    assert.match(never.wakes[0].text, /runs of release\.yml(, second\.yml)? could not be read, so a failed one may not have been reported/);
    const looks = names(never.r, "step").filter(n => /^runs-clock-\d+$/.test(n)).length;
    assert.ok(looks > 4 && looks < 20, String(looks));
    const back = await said(H);
    assert.deepEqual(events(back), ["publish-failed-900-1", "gave-up"]);
    assert.ok(Date.parse(back.r.log.find(l => l.name === "note/publish-failed-900-1").t) <= now + 1.25 * H);
    assert.doesNotMatch(back.wakes[1].text, /could not be read/);
  }
});

test("7a: an earlier successful attempt, or a newer success for another commit, does not hide a failure", async () => {
  const earlier = await go({ ...NAMED, until: until(4) }, { wakes: [[H, finished(1, { attempt: 2 })]], gh: github({ ...PUBLISHES, runs: () => [run({ id: 9, conclusion: "success", from: -2, to: -1 })] }) });
  assert.deepEqual(events(earlier), ["publish-failed-9-2", "gave-up"]);
  const other = await go({ ...NAMED, until: until(4) }, { wakes: [[H, finished(1, { runId: 10, conclusion: "success", sha: OLD })], [2 * H, finished(2)]], gh: github(PUBLISHES) });
  assert.deepEqual(events(other), ["publish-failed-9-1", "gave-up"]);
});

test("7a: a success after the deadline does not hide a failure before it", async () => {
  const D = 4 * MIN;
  for (const setup of [() => {}, crowded()]) {
    const runs = t => t >= D - 5000 ? [run({ id: 10, conclusion: "success", to: D + 500 }), run({ id: 9, to: D - 5000 })] : [];
    const x = await go({ ...NAMED, until: at(D) }, { setup, gh: github({ ...PUBLISHES, runs }) });
    assert.deepEqual(events(x), ["publish-failed-9-1", "gave-up"]);
  }
  const before = t => t >= D - 5000 ? [run({ id: 10, conclusion: "success", to: D - 1000 }), run({ id: 9, to: D - 5000 })] : [];
  assert.deepEqual(events(await go({ ...NAMED, until: at(D) }, { gh: github({ ...PUBLISHES, runs: before }) })), ["gave-up"]);
});

test("7a: a run that failed just before the deadline is told, although the connector did not report it", async () => {
  const runs = t => t > 3 * H - MIN ? [run({ id: 9, to: 3 * H - MIN })] : [];
  assert.deepEqual(events(await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, runs }) })), ["publish-failed-9-1", "gave-up"]);
});

test("7a: every failed attempt counts, also when two are read together, unless a later success made up for it", async () => {
  const together = (...list) => ({ ...finished(1), events: list.flatMap((x, i) => finished(i + 1, x).events), through: list.length });
  const said = async (options, wakes = []) => events(await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, ...options }), wakes }));
  assert.deepEqual(await said({}, [[H, together({}, { attempt: 2 })]]), ["publish-failed-9-1", "publish-failed-9-2", "gave-up"]);
  const release = { ...finished(1), events: [...shipped(1).events, ...finished(2).events], through: 2 };
  assert.deepEqual(await said({}, [[H, release]]), ["release"]);
  assert.deepEqual(await said({}, [[H, together({}, { runId: 10 })]]), ["publish-failed-9-1", "publish-failed-10-1", "gave-up"]);
  assert.deepEqual(await said({}, [[H, together({}, { runId: 10, conclusion: "success" }, { runId: 11 })]]), ["publish-failed-11-1", "gave-up"]);
  assert.deepEqual(await said({}, [[H, together({ conclusion: "success" }, { attempt: 2 })]]), ["publish-failed-9-2", "gave-up"]);
  assert.deepEqual(await said({ runs: () => [run({ id: 9, to: 3 }), run({ id: 8, to: 3 }), run({ id: 7, conclusion: "success", to: 2 }), run({ id: 6 })] }), ["publish-failed-8-1", "publish-failed-9-1", "gave-up"]);
});

test("7a: other commits, skipped runs, hand-sent events and an attempt that was already repeated wake nobody", async () => {
  const both = { ...finished(6), events: [...finished(6).events, ...finished(7, { attempt: 2, conclusion: "success" }).events], through: 7 };
  const quiet = [finished(1, { sha: OLD }), finished(2, { conclusion: "skipped" }), finished(3, { conclusion: "neutral" }), finished(4, { conclusion: null }), { ...finished(5), source: "manual" }, both];
  const x = await go({ ...NAMED, until: until(9) }, { gh: github(PUBLISHES), wakes: quiet.map((w, i) => [(i + 1) * H, w]) });
  assert.deepEqual(events(x), ["gave-up"]);
});

test("7a: an owner who cannot be told, and a caller that reads the result, leave a quiet note", async () => {
  for (const [payload, options, told] of [[{}, { ownerWake: w => w.event === "release" ? "queued" : "unavailable" }, 1], [{ then: undefined }, {}, 0], [{ invoked: true }, {}, 0]]) {
    const x = await go({ ...NAMED, ...payload }, { gh: github(PUBLISHES), wakes: [[H, finished(1)], [2 * H, shipped(2)]], ...options });
    assert.equal(events(x).filter(e => e.startsWith("publish-failed")).length, told);
    assert.equal(x.notes.find(n => n.slug === "publish-failed-9-1").inbox, false);
    assert.equal(x.r.result.version, "v1.2.3");
  }
});

test("7a: more runs than GitHub lists are said, not guessed", async () => {
  const all = Array.from({ length: 1000 }, (_, i) => run({ id: 2000 + i, conclusion: "success", to: -39 * H }));
  const x = await go({ ...NAMED, until: until(3) }, { gh: github({ ...PUBLISHES, runs: () => all }) });
  assert.match(x.wakes[0].text, /runs of release\.yml could not be read/);
});

test("7b: only the workflows in `workflows` count, each once, and without them or a commit nothing is read", async () => {
  const both = () => [run({ id: 9 }), run({ id: 10, workflow: "ship.yml", name: "Ship" })];
  const said = async (payload, options) => { const reads = {}; return Object.assign(await go({ ...BARE, until: until(3), ...payload }, { gh: github({ ...PUBLISHES, reads, runs: both, ...options }) }), { reads }); };
  const none = await said({});
  assert.deepEqual([events(none), none.reads.runs], [["gave-up"], undefined]);
  assert.doesNotMatch(subscribed(none.world)[0], /workflows=|workflow\./);
  const named = await said({ workflows: ["ship.yml", "ship.yml"] });
  assert.match(subscribed(named.world)[0], / workflows=\["ship\.yml"\] /);
  assert.deepEqual([events(named), named.reads.runs], [["publish-failed-10-1", "gave-up"], 3]);
  // The same in a repository that only tags.
  assert.deepEqual(events(await said({ workflows: ["ship.yml"] }, { published: () => [] })), ["publish-failed-10-1", "gave-up"]);
  const loose = await go({ ...watch, workflows: ["ship.yml"], until: until(2) }, { wakes: [[1, finished(1)]] });
  assert.doesNotMatch(subscribed(loose.world)[0], /workflow\.completed/);
  assert.deepEqual(events(loose), ["gave-up"]);
  assert.ok(!names(loose.r, "step").some(n => n.startsWith("runs-")));
});

test("7b: many runs for other commits do not use up the watch", async () => {
  const others = Array.from({ length: 2100 }, (_, i) => [(i + 1) * MIN, finished(i + 1, { sha: OLD, runId: 100 + i })]);
  const x = await go({ ...NAMED, until: until(48) }, { gh: github(PUBLISHES), wakes: [...others, [40 * H, shipped(3000)]] });
  assert.deepEqual([events(x), elapsed()], [["release"], 40 * H]);
});

test("7b: an event of a workflow that the watch does not name says nothing, for its subscription can be changed", async () => {
  const x = await go(NAMED, { gh: github(PUBLISHES), wakes: [[H, finished(1, { workflow: "checks.yml" })], [2 * H, finished(2)], [3 * H, shipped(3)]] });
  assert.deepEqual([events(x), toldAt(x)], [["publish-failed-9-1", "release"], 2 * H]);
});

test("7b: a short commit that cannot be read in full is said, and read again", async () => {
  const down = end => text => text.includes("... on Commit { oid } } }") && elapsed() < end;
  const short = { ...NAMED, sha: COMMIT.slice(0, 9), until: until(3) }, gh = end => github({ ...PUBLISHES, runs: () => [run({ id: 9 })], down: down(end) });
  const never = await go(short, { gh: gh(9 * H) }), later = await go(short, { gh: gh(H) }), full = await go({ ...NAMED, until: until(3) }, { gh: gh(9 * H) });
  assert.match(never.wakes[0].text, /runs of release\.yml could not be read/);
  assert.deepEqual([never, later, full].map(events), [["gave-up"], ["publish-failed-9-1", "gave-up"], ["publish-failed-9-1", "gave-up"]]);
  // The events name the commit in full.
  for (const sha of [short.sha, COMMIT.toUpperCase()]) {
    const x = await go({ ...short, sha }, { gh: github(PUBLISHES), wakes: [[H, finished(1)]] });
    assert.deepEqual([events(x), toldAt(x)], [["publish-failed-9-1", "gave-up"], H]);
  }
});

test("7b: an attempt that failed while a short or upper-case commit cannot be read in full is told at once", async () => {
  const down = text => /\/runs\?|\.\.\. on Commit/.test(text) && elapsed() < 4 * H, runs = () => [run({ id: 9, attempt: 2, status: "in_progress", conclusion: null })];
  for (const sha of [COMMIT.slice(0, 9), COMMIT.slice(0, 9).toUpperCase(), COMMIT.toUpperCase(), COMMIT]) {
    const x = await go({ ...NAMED, sha, until: until(9) }, { gh: github({ ...PUBLISHES, runs, down }), wakes: [[H, finished(1, { sha: OLD, runId: 8 })], [2 * H, finished(2)]] });
    assert.deepEqual([events(x), toldAt(x)], [["publish-failed-9-1", "gave-up"], 2 * H], sha);
  }
});

test("7b: an older run that is started again and fails after a newer one succeeded is told", async () => {
  const success = { conclusion: "success", to: H }, again = { attempt: 2, to: 2 * H };
  const wakes = [[H, finished(1, { runId: 10, ...success })], [2 * H, finished(2, again)]];
  const event = await go({ ...NAMED, until: until(4) }, { gh: github(PUBLISHES), wakes });
  const looked = await go({ ...NAMED, until: until(4) }, { gh: github({ ...PUBLISHES, runs: t => t < 3 * H ? [] : [run({ id: 10, ...success }), run({ id: 9, ...again })] }) });
  const order = await go({ ...NAMED, until: until(4) }, { gh: github(PUBLISHES), wakes: [[3 * H, { ...wakes[0][1], events: wakes.flatMap(([, w]) => w.events), through: 2 }]] });
  assert.deepEqual([event, looked, order].map(events), Array(3).fill(["publish-failed-9-2", "gave-up"]));
  // An end in the same second, or one without a time, proves no later success.
  for (const timed of [true, false]) {
    const same = [finished(1, { runId: 10, conclusion: "success", to: again.to }), finished(2, again)];
    if (!timed) delete same[0].events[0].occurredAt;
    assert.deepEqual(events(await go({ ...NAMED, until: until(4) }, { gh: github(PUBLISHES), wakes: same.map((w, i) => [(2 + i) * H, w]) })), ["publish-failed-9-2", "gave-up"]);
  }
});

test("7b: a workflow that does not exist is refused at the start, also with a pull request; an unreadable one is not", async () => {
  const inner = github({ ...PUBLISHES, pull: () => merged }), asks = text => /\/actions\/workflows\/[^/]+$/m.test(text);
  for (const payload of [NAMED, { ...PR, workflows: ["release.yml"] }]) for (const [error, refused] of [["gh: Not Found (HTTP 404)", true], ["gh: broken (HTTP 502)", false]]) {
    const world = makeWorld({ threads: { owner1: [] }, gh: args => { if (asks(args.join("\n"))) throw Error(error); return inner(args); } });
    ending(() => 0, "merged")(world);
    routeExec(world);
    const r = await runWorkflow(AR, "awaitRelease", { intent: "i", until: until(1), ...payload }, { now, wakes: [{ at: now + 1000, wake: ended() }], store: new Map() });
    if (refused) assert.match(r.error, /o\/r has no workflow release\.yml/); else assert.equal(r.error, null);
    assert.equal(world.subs.length > 0, !refused);
  }
});
