// Wakes the owner thread once when the release is found, or once when the watch gives up without it. With a known commit also once when
// its tag stays without a release, and once for each failed run of a workflow in `workflows` for it.
// Plans, heads-ups, recovering gaps and a person's cancel stay quiet notes.
import { retryDelay } from "./lib/reconnect-v1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
import { note as workflowNote } from "./lib/report1.ts";
import { createStatus, type StatusFact } from "./lib/status1.ts";
import { wakeOwner } from "./lib/owner-wake-v1.ts";
// await-release.
// Records its situation in plain words (lib/status1.ts), only from results already journaled. A person's pause is not a
// status: the subscription shows it.
// Monitor lifecycle (lib/ml2-xng.ts): a pause by a person holds the watch until a person resumes it (a deadline that
// passes meanwhile stops with "until passed while paused"); a cancel records itself under
// monitor-control/await-release/<run>, records a report once and stops with reason "cancelled: ..." (a parent can then
// handle the stopped run); a backlog pause hands the stored events to the run, then resumes it through the daemon's
// checked resume only (lib/ml2-ctl.ts); without that route the run holds. A failed upkeep step is retried with capped
// backoff until it works or the deadline passes.
//
// Wait for a release that carries a fix, record which version carries it, then hand off and end.
// Start check, after subscribing so nothing falls in between:
//   - with a sha, a release that already contains the commit completes the run at once. Same meaning as the connector's
//     release.found: one of the newest five published GitHub releases. That event also fires on the first poll, but never
//     for a repo without GitHub releases. There, for kind "jira", a successful GitHub deployment to
//     `production` that contains the commit counts, now and every hour. A tag alone never does.
//   - for kind "repo" with a sha and no GitHub release that matches, the oldest matching tag with the commit (lib/release-tags-v1.ts).
//     Where tags of its kind (sameKind) get GitHub releases, it waits for its release like a new one (below).
//   - for kind "jira" without a sha, the fixVersions the connector read as its baseline count as planned.
//   - for kind "repo" without a sha, the tag of one exact version. Existing matches of a glob do not count.
//   A check that fails is repeated every hour. What this cannot establish is said in the announce note.
//
// kind "jira" + sha (+ repo): Exangelos jira `release.found`, or the production deployment above.
// kind "jira" without sha (needs repo): a fixVersions change is a plan, not a release. It is passed on as a heads-up;
//   the run completes once `repo` has a published GitHub release or a tag standing for a version that is still planned
//   (checked with gh when the change arrives and every hour while a planned version waits). A version Jira drops again
//   (removed, or replaced by another) is no longer waited for. Otherwise it keeps waiting.
// kind "repo": Exangelos github-repo events.
//   - tags and releases: `pattern` (a glob), or every tag and release when only `sha` is given;
//   - `branches` (globs): branch.created and branch.moved. With `sha`, a tag, release or branch head counts only when it
//     contains that commit (gh compare). Tags and releases are watched with `pattern`, or, without `branches`, with `sha`.
//   workflow.started on `workflows` is passed on as an early heads-up.
//   With a sha, a failed run of one of these `workflows` for exactly that commit wakes the owner once per attempt, and the watch goes on. It
//   never starts a run again. A run started on another commit is not noticed.
//   With a sha, a tag ends the watch only where tags of its kind get no GitHub releases. Elsewhere the release has to follow. When it has not
//   after TAG_GRACE, the owner hears once of the tag without a release, and the watch goes on.
//   A look at tags, releases or runs of which one read fails counts as not made: it says nothing, and is made again.
//   With a sha, when more tags match than the connector can list, the watch goes on without them and code looks at the newest tags on
//   a timer, and once more at the deadline.
// `pr` instead of `sha` (kind "repo"): first waits until that pull request merges (lib/pr-merge-v1.ts), then goes on with the merge
//   commit GitHub names, in the same run. A merge is a quiet note. Closed without a merge, or merged into another pull request's
//   branch: the owner is woken once and the run stops. A later reopen needs a new watch. `stopAtMerge` wakes the owner at the merge
//   and ends there, without a version. One live run per pull request and owner. When GitHub or the watch stays unreadable for a day,
//   the owner hears of it once and the run goes on.
// Only a real Exangelos event completes a run on its own word. A hand-sent wake (source "manual") never completes a
// Jira release.found watch; for a repo watch without a sha it counts only when GitHub says the tag or branch exists.
// The owner's wake carries the version, the link and the follow-up brief. The run records the brief too. When no owner was
// woken, the release or end note goes to the inbox instead.
//
// Start key: `release/<jira key or repo>/<sha or pattern or branches>/`, or `release/pr/<owner/repo>#<number>/<owner thread>/`.
//
import { ack, cancelOwn, exec, GH, Wake, xng, type WakeEvent } from "./lib/exangelos.ts";
import { subscribeV2, Sub2, retireLegacyOrFail, Retired, containsFix, refExists, publishedFor, Published, Admission, releaseLease } from "./lib/v2g-xng.ts";
import { acceptsWake, segmentAtCutoff, takeWake } from "./lib/v2h-pure.ts";
import { acknowledge, checkBacklog, persistBatch, releaseEvidence } from "./lib/pending-v1.ts";
import { classify, failedRunsOf, globMatches, madeUpFor, planSubscription, succeededRunsOf, versionToken } from "./lib/v2g-release.ts";
import { followPull, pullProblem, pullUrl, TROUBLE } from "./lib/pr-merge-v1.ts";
import { FailedRun, FailedRuns, failedRuns, inTime, releaseOfTag, releasesOf, TagLook, TagRelease, tagWith, tooManyTags, withoutTags } from "./lib/release-tags-v1.ts";
import { claimLeaseStrict } from "./lib/lease-strict.ts";
import { guardSubscribe, pullBacklog, recordCancel, upkeepRelease } from "./lib/ml2-xng.ts";
import { actionBy, backlogRange, isBacklog, isCancelled, isHeld, isLifecycle, isStalled, RESUMED, stopWho, whoText } from "./lib/ml2-pure.ts";

const { workflow, tracking, wait, title, tags, stop, skip, store } = safeRuntime(T3);

const RETRY = { times: 4, schedule: Schedule.exponential("10 seconds") };
const NAME = "await-release";
const MAX_WAKES = 2000;
const HOUR = 3_600_000;
const FIRST_LOOK = 5 * 60_000; // the connector's first poll is over by then
const TAG_GRACE = 2 * HOUR; // how long a tag may wait for its release before the owner hears of it
const TAG_DAYS = 180; // how long the timer looks at tags, once an hour and after two weeks every six hours
const CUTOFF = "The deadline passed, and some late events could not be dated. A release may have been missed, so check whether it is out.";
const ENDED_WITH_GAP = "Watch ended; releases may be missing";

const Payload = Schema.Struct({
  kind: Schema.Literals(["jira", "repo"]),
  jira: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String), // owner/repo
  pattern: Schema.optional(Schema.String), // tag/release glob, e.g. "v42.7?.?"
  branches: Schema.optional(Schema.Array(Schema.String)), // branch globs, e.g. ["release/1.45*"]
  sha: Schema.optional(Schema.String), // the fix commit
  pr: Schema.optional(Schema.Number), // or the pull request that brings it, by its number in `repo`
  stopAtMerge: Schema.optional(Schema.Boolean), // with `pr`: the merge is all the owner waits for
  workflows: Schema.optional(Schema.Array(Schema.String)), // release workflow files: an early workflow.started, and with a commit the failures
  intent: Schema.String,
  until: Schema.optional(Schema.String),
  invoked: Schema.optional(Schema.Boolean), // a calling workflow reads the result and tells the owner itself
  then: Schema.optional(
    Schema.Struct({
      ownerThread: Schema.optional(Schema.String),
      brief: Schema.String,
      project: Schema.optional(Schema.String), // metadata for the manual handoff
      baseRef: Schema.optional(Schema.String), // worktree base, default origin/main
    }),
  ),
  replaces: Schema.optional(Schema.Array(Schema.String)),
});
type Payload = typeof Payload.Type;

const Found = Schema.Struct({ version: Schema.String, link: Schema.NullOr(Schema.String), event: Schema.String, at: Schema.String, real: Schema.Boolean });
type Found = typeof Found.Type;
const Health = Schema.Struct({ id: Schema.String, action: Schema.String, remaining: Schema.Number });
const Verdict = Schema.Struct({ carries: Schema.Boolean, detail: Schema.String });
const Spec = Schema.Struct({
  connector: Schema.String,
  args: Schema.Array(Schema.String),
  mode: Schema.Literals(["owner", "agent", "none"]),
  ownerThread: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
  baseRef: Schema.optional(Schema.String),
  note: Schema.String,
});

const label = (p: Payload) =>
  p.pr !== undefined ? [`${p.repo}#${p.pr}`, p.pattern, p.branches?.length && `branches ${p.branches.join(",")}`].filter(Boolean).join(" ")
  : p.kind === "jira"
    ? `${p.jira}${p.sha ? ` fix ${p.sha.slice(0, 10)}` : ""}`
    : `${p.repo} ${[p.pattern, ...(p.branches?.length ? [`branches ${p.branches.join(",")}`] : [])].filter(Boolean).join(" ")}${p.sha ? ` with ${p.sha.slice(0, 10)}` : ""}`.replace(/\s+/g, " ").trim();
// Status text carries no commit: a ref can be named after one.
const plain = (ref: string) => ref.replace(/\b[\da-f]{32,64}\b/gi, "a commit build");
const aboutOf = (p: Payload) => p.kind === "jira" ? p.jira?.trim() || "Release"
  : plain([p.pr === undefined ? p.repo : `${p.repo}#${p.pr}`, p.pattern, ...(p.branches ?? [])].filter(Boolean).join(" ")) || "Release";
const goalOf = (p: Payload, planned: ReadonlyMap<string, boolean>) => {
  if (p.kind === "jira" && !p.sha) return planned.size ? "Waiting for the planned version to ship" : "Waiting for Jira to plan a version";
  const what = p.kind === "repo" && p.branches?.length ? (p.pattern ? "release or branch" : "branch") : "release";
  return p.sha ? `Waiting for a ${what} with the fix` : `Waiting for a matching ${what}`;
};
const clip = (text: string, max: number) => { const c = [...text]; return c.length <= max ? text : c.slice(0, max - 1).join("") + "…"; };
// A note: the outcome in at most 80 characters, then the details.
const noteText = (headline: string, ...rest: Array<string | false | null | undefined>) =>
  [clip(headline, 80), rest.filter(Boolean).join("\n")].filter(Boolean).join("\n\n");
const releaseLink = (repo: string, tag: string) => `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;

const lines = (out: string) => out.split("\n").map((l) => l.trim()).filter(Boolean);
// `basis`: what this repo offers as proof of a release. "none" means neither a GitHub release nor a production deployment.
// `limit`: what the look at existing tags could not cover.
const Existing = Schema.Struct({
  basis: Schema.Literals(["release", "deployment", "tag", "none"]), version: Schema.NullOr(Schema.String), link: Schema.NullOr(Schema.String),
  limit: Schema.optional(Schema.NullOr(Schema.String)),
  tag: Schema.optional(Schema.NullOr(Schema.String)), // it has the commit, but no release yet
});
const productionDeployment = (repo: string, sha: string) =>
  Effect.gen(function* () {
    const recent = (query: string) => Effect.map(
      exec(GH, ["api", `repos/${repo}/deployments?environment=production&${query}`, "--jq", ".[] | [.id, .sha] | @tsv"]), lines);
    const all = yield* recent("per_page=5");
    if (!all.length) return { basis: "none" as const, version: null, link: null };
    for (const row of [...(yield* recent(`sha=${sha}`)), ...all]) {
      const [id, head] = row.split("\t");
      if (!(yield* containsFix(repo, head, sha)).carries) continue;
      const [log] = lines(yield* exec(GH, ["api", `repos/${repo}/deployments/${id}/statuses`, "--jq", `.[] | select(.state == "success") | "success " + (.log_url // "")`]));
      if (log) return { basis: "deployment" as const, version: `production deployment ${head.slice(0, 10)}`, link: log.slice(8).trim() || null };
    }
    return { basis: "deployment" as const, version: null, link: null };
  });
// `known`: tags that had the commit. They can have been moved or deleted since.
// A read that fails, fails the look as a whole: nothing of it counts, and it is made again.
const alreadyReleased = (p: Payload, known: ReadonlySet<string> = new Set()) =>
  Effect.gen(function* () {
    // One pinned version: its tag is the release, as it is for a new event.
    if (!p.sha) return { basis: "release" as const, version: (yield* refExists(p.repo!, "tag", p.pattern!)).carries ? p.pattern! : null, link: releaseLink(p.repo!, p.pattern!) };
    if (p.kind === "jira") {
      const releases = lines(yield* exec(GH, ["api", `repos/${p.repo}/releases?per_page=100`, "--jq", ".[] | select(.draft | not) | [.tag_name, .html_url] | @tsv"]));
      if (!releases.length) return yield* productionDeployment(p.repo!, p.sha!);
      for (const [tag, link] of releases.map((l) => l.split("\t")).filter(([name]) => globMatches(p.pattern ?? "*", name)).slice(0, 5)) {
        if ((yield* containsFix(p.repo!, tag, p.sha!)).carries) return { basis: "release" as const, version: tag, link: link ?? releaseLink(p.repo!, tag) };
      }
      return { basis: "release" as const, version: null, link: null };
    }
    // A release can outlive its tag. Such a tag cannot be compared, and it has nothing to say.
    const contains = (tag: string) => Effect.catch(containsFix(p.repo!, tag, p.sha!), (error: any) =>
      Effect.gen(function* () { return (yield* refExists(p.repo!, "tag", tag)).carries ? yield* Effect.fail(error) : { carries: false }; }));
    let waiting: string | null = null, bare = "";
    for (const tag of known) {
      if (!(yield* contains(tag)).carries) continue;
      const { expected, link } = yield* releaseOfTag(p.repo!, tag, p.until);
      if (link) return { basis: "release" as const, version: tag, link };
      if (expected) waiting ??= tag;
      else bare ||= tag;
    }
    const matching = (yield* releasesOf(p.repo!)).all.filter((r) => globMatches(p.pattern ?? "*", r.tag));
    for (const { tag, link } of matching.filter((r) => inTime(r.at, p.until)).slice(0, 5)) {
      if ((yield* contains(tag)).carries) return { basis: "release" as const, version: tag, link };
    }
    if (bare) return { basis: "tag" as const, version: bare, link: releaseLink(p.repo!, bare) };
    const { tag, limit } = yield* tagWith(p.repo!, p.sha, p.pattern, known);
    const release = tag ? yield* releaseOfTag(p.repo!, tag, p.until) : null;
    if (release?.link) return { basis: "release" as const, version: tag, link: release.link };
    if (release?.expected) waiting ??= tag;
    // Beside releases that match, only an event makes a tag of another kind count.
    else if (tag && !matching.length) return { basis: "tag" as const, version: tag, link: releaseLink(p.repo!, tag), limit };
    return matching.length || waiting ? { basis: "release" as const, version: null, link: null, tag: waiting } : { basis: "tag" as const, version: null, link: null, limit };
  });
// The connector's own baseline, so nothing falls between it and the first fixVersions event. Fails until its first poll.
const currentPlan = (id: string) =>
  Effect.gen(function* () {
    const raw = yield* xng(["show", id, "--json"]);
    const names = yield* Effect.try(() => JSON.parse(JSON.parse(JSON.parse(raw).subscription.cursor).values.fixVersions));
    if (!Array.isArray(names)) return yield* Effect.fail(new Error("no fixVersions baseline on " + id));
    return names.map((n) => versionToken(String(n)));
  });

const foundEntry = (runId: string) => store.entry(`${NAME}/found/${runId}`, Found);

const specOf = (p: Payload) =>
  Effect.gen(function* () {
    const plan = yield* Effect.try({ try: () => planSubscription(p), catch: (e) => e as Error }); // keep the reason readable
    // The connector could read nothing at all with a name that does not exist.
    for (const name of p.kind === "repo" ? new Set(p.workflows) : []) {
      yield* Effect.catch(exec(GH, ["api", `repos/${p.repo}/actions/workflows/${encodeURIComponent(name)}`, "--jq", ".id"]),
        (e) => /HTTP 404/.test(String(e)) ? Effect.fail(new Error(`${p.repo} has no workflow ${name}`)) : Effect.succeed(""));
    }
    const h = p.then;
    return {
      connector: plan.connector,
      args: plan.args,
      mode: h?.ownerThread ? "owner" as const : h ? "agent" as const : "none" as const,
      note: h ? "The follow-up brief will be recorded on this run." : "",
      ...(h?.ownerThread ? { ownerThread: h.ownerThread } : {}),
      ...(h?.project ? { project: h.project } : {}),
      ...(h?.baseRef ? { baseRef: h.baseRef } : {}),
    };
  });

const onEnd = (p: Payload, end: { id: string }) => p.pr === undefined ? cancelOwn(end.id)
  : Effect.gen(function* () {
      yield* cancelOwn(end.id);
      yield* releaseLease(NAME, end.id);
    });

const body = Effect.fn(function* (input: Payload, run: { id: string }) {
  let p = input; // with `pr`, the merge commit joins it once GitHub names it
  yield* title(p.pr === undefined ? `Release: ${label(p)}` : `Waiting for the merge: ${label(p)}`);
  yield* tags(["await-release", p.kind, p.jira ?? p.repo ?? "", ...(p.then?.ownerThread ? [`owner:${p.then.ownerThread}`] : [])]);
  if (p.repo && /^[\w.-]+\/[\w.-]+$/.test(p.repo)) yield* T3.subject(p.pr === undefined ? `https://github.com/${p.repo}` : pullUrl(p.repo, p.pr));
  else if (p.then?.ownerThread) yield* T3.subject({ threadId: p.then.ownerThread });
  const status = createStatus(aboutOf(p));
  const { step } = tracking(status);
  yield* status("working", "Starting the release watch");
  const why = `Why this was watched: ${p.intent}`;
  // True only when the owner's thread has the message. Otherwise the caller's note goes to the inbox.
  let reduced = false; // more tags match than the connector lists: code looks at them on a timer
  let started = false; // a tag from before the start has the fix
  const tellOwner = (event: string, text: string) => Effect.gen(function* () {
    const owner = p.then?.ownerThread;
    if (!owner || (p.invoked && (p.pr !== undefined || reduced || started))) return false;
    const sent = yield* step.try(`owner-wake-${event}`, { returns: Schema.String },
      Effect.promise(() => wakeOwner({ workflow: NAME, run: run.id, event, owner, text })));
    return sent.outcome === "done" && sent.value === "queued";
  });
  // The watch ends without the release: one wake, one note.
  const reportEnd = (slug: string, detail: string, headline = `No release found, watch ended: ${label(p)}`) => Effect.gen(function* () {
    const text = noteText(headline, detail, why);
    const woken = yield* tellOwner("gave-up", text + (p.then ? `\n\nThis follow-up was waiting for the ${p.stopAtMerge ? "merge" : "release"}:\n${p.then.brief}` : ""));
    yield* workflowNote({ workflow: NAME, runId: run.id, step: slug, thread: p.then?.ownerThread, inbox: !woken && !p.invoked }, text, "warn");
  });
  // Setup cannot proceed without a subscription. Later read timeouts
  // leave the channel available for dated events already delivered.
  const releaseRead = { until: p.until, returnNullOnDeadline: true };
  const setupRead = { until: p.until, onDeadline: () => Effect.gen(function* () {
    yield* reportEnd("offline-deadline", "The watch could not start: the connection did not recover before the deadline. Check whether the release is out.");
    yield* status("done", "Could not start the watch before its deadline");
  }) };
  // A fault that lasts a day: the owner hears of it once, and the run goes on.
  let faults = 0;
  const reportTrouble = (detail: string) => Effect.gen(function* () {
    const text = noteText(`Watch cannot read its source: ${label(p)}`, detail, why);
    const event = faults++ ? `trouble-${faults}` : "trouble";
    const woken = yield* tellOwner(event, text);
    yield* workflowNote({ workflow: NAME, runId: run.id, step: event, thread: p.then?.ownerThread, inbox: !woken && !p.invoked }, text, "warn");
  });
  if (p.pr !== undefined) {
    // What would be refused after the merge is refused now.
    yield* step("pr-check", { returns: Schema.Void }, Effect.suspend(() => {
      const problem = pullProblem(input);
      return problem ? Effect.fail(new Error(problem)) : Effect.asVoid(specOf({ ...input, sha: "0".repeat(40) }));
    }));
    const place = `pr/${p.repo!.toLowerCase()}#${p.pr}/${p.then?.ownerThread ?? ""}`;
    const claim = yield* step("pr-claim", { reconnect: setupRead, returns: Admission, retry: RETRY }, claimLeaseStrict({ workflow: NAME, subject: place, runId: run.id }));
    if (!claim.admitted) {
      yield* status("done", "Already watched by another run");
      return yield* skip(`Already watched by ${claim.holder}`);
    }
    const about = { workflow: NAME, runId: run.id, thread: p.then?.ownerThread };
    const channel = `pr-${run.id}`;
    const situation = (state: "waiting" | "working" | "blocked" | "done", now: string) => status(state, now, {
      waitsFor: "pull-request", watch: { channel, controls: state !== "done", monitorOnly: true, cancelStopsRun: true, connector: "github-pr" } });
    const end = (slug: string, headline: string, detail: string, now: string, reason: string) => Effect.gen(function* () {
      yield* reportEnd(slug, detail, headline);
      yield* situation("done", now);
      return yield* stop(reason);
    });
    const pull = yield* followPull(
      { workflow: NAME, runId: run.id, channel, repo: p.repo!, pr: p.pr, intent: `${p.intent} (workflow ${NAME})`, until: p.until, setup: setupRead },
      { step, wait, stop, title, status: situation, end, trouble: reportTrouble,
        note: (name, headline, text) => workflowNote({ ...about, step: name, inbox: false }, noteText(headline, text), "warn") });
    const merged = `${pull.url} was merged into ${pull.base} as ${pull.commit}.`;
    if (p.stopAtMerge) {
      const text = noteText(`Merged: ${label(p)}`, merged, pull.into && `That is the branch of ${pull.into}.`, "Whether it is released was not checked.", why);
      const woken = yield* tellOwner("merged", text + (p.then ? `\n\nFollow-up recorded when this watch was started:\n${p.then.brief}` : ""));
      yield* workflowNote({ ...about, step: "merged", inbox: !woken && !p.invoked }, text + (!woken && p.then ? `\nFollow-up: ${clip(p.then.brief, 600)}` : ""), "done");
      yield* situation("done", "Merged");
      return { merged: pull.commit, base: pull.base, link: pull.url };
    }
    if (pull.into) {
      return yield* end("pr-elsewhere", `Merged into another branch: ${label(p)}`,
        `${merged} That is the branch of ${pull.into}, so no release may ever contain this commit. Follow that pull request instead. If releases are tagged from ${pull.base} itself, start a watch with the commit and a tag pattern.`,
        "Merged into another pull request's branch", "merged into another pull request's branch");
    }
    const over = p.until && (yield* step("pr-late", { returns: Schema.Boolean }, Effect.sync(() => Date.now() >= Date.parse(input.until!))));
    if (over) {
      return yield* end("pr-late", `Merged, release not checked: ${label(p)}`, `${merged} The deadline had passed by then, so nobody looked for a release with it.`,
        "Merged, watch period ended", "until passed without a release");
    }
    yield* workflowNote({ ...about, step: "merged", inbox: false }, noteText(`Merged, now waiting for the release: ${label(p)}`, merged));
    yield* title(`Release: ${label(p)}`);
    p = { ...input, sha: pull.commit! };
  }
  const channel = `wake-${run.id}`;
  const spec = yield* step("spec", { returns: Spec }, specOf(p));
  const publishers = p.kind === "repo" && p.sha ? [...new Set(p.workflows)] : [];
  let commit = p.sha ?? ""; // the first look at the runs gives it in full
  let options = { runId: run.id, workflow: NAME, channel, connector: spec.connector, args: [...spec.args], intent: `${p.intent} (workflow ${NAME})`, until: p.until, similarOk: p.replaces ? [...p.replaces] : undefined };
  const sub = yield* step("subscribe", { reconnect: setupRead, returns: Sub2, retry: RETRY },
    guardSubscribe({ workflow: NAME, runId: run.id, connector: spec.connector }, subscribeV2(options)));
  const owner = spec.ownerThread;
  // A limit is said once, also when the same look found a tag.
  const noteTagLimit = (name: string, limit: string | null) => Effect.gen(function* () {
    if (limit && limit !== tagLimit) yield* quietNote(name, noteText(`Release watch has limits: ${label(p)}`, limit), "warn");
    tagLimit = limit ?? "";
  });
  const quietNote = (name: string, text: string, level: "info" | "warn" = "info") =>
    workflowNote({ thread: owner, workflow: NAME, runId: run.id, step: name, inbox: false }, text, level);
  let gap = false; // a coverage warning was recorded, so the end must not read as a complete watch
  const monitorNote = (name: string, text: string) => {
    gap = true;
    return quietNote(name, noteText(`Release watch interrupted: ${label(p)}`, text), "warn");
  };

  const handled = new Map<string, number>();
  const planned = new Map<string, boolean>(); // jira without sha: version a fixVersions change named -> a real event named it
  const situation = (state: "waiting" | "working" | "blocked" | "done", now: string, facts?: StatusFact[]) => status(state, now, {
    waitsFor: "release",
    facts: facts ?? (planned.size ? [{ label: "Planned version", value: plain([...planned.keys()].join(", ")), ok: null }] : []),
    // An ended run stays joined to its subscription but no longer honours the controls.
    watch: { channel, controls: state !== "done", monitorOnly: true, cancelStopsRun: true, connector: spec.connector },
  });
  const giveUp = (slug: string, detail: string, now: string, reason: string) => Effect.gen(function* () {
    for (const failed of lateFailures) yield* tellFailed(failed, true);
    yield* reportEnd(slug, detail);
    yield* situation("done", now);
    return yield* stop(reason);
  });
  let found: Found | null = null;
  let heads = 0;
  let current = sub.id;
  let recoveries = 0;
  let warned = "";
  let pollDue = false;
  let backlogExpired = false;
  let quiet = 0;
  let holding = "";
  let stalls = 0; // checks in a row that could not resume the watch
  let failures = 0;
  let firstFailed = 0;
  let byDeployment = false; // the repo publishes no GitHub releases: look for its production deployment every hour
  let unchecked = false; // what already exists could not be read: try again every hour
  let planUnread = false; // the same for the versions Jira already plans
  const byTag = p.kind === "repo" && !!p.sha && (p.pattern !== undefined || !p.branches?.length); // tags are asked for the commit
  let tagsOff: ReturnType<typeof withoutTags> | null = null; // the same watch without its tags
  let untagged = false; // the connector confirmed it
  let tagsDue = 0; // when the timer looks at the tags next
  let tagsFrom = 0;
  let tagsNow = 0;
  let tagFails = 0;
  let tagLimit = "";
  let faultSince = 0;
  let faultTold = false;
  let noProof = ""; // the repo offers nothing that proves a release
  const limits: string[] = [];
  const tagsKnown = new Set<string>(); // every tag with the commit that an event or a look showed
  const toldRuns = new Set<string>();
  const lateFailures: Array<typeof FailedRun.Type> = []; // reported after the deadline. The last look may show their success, so they are told at the end
  const succeeded: Array<typeof FailedRuns.Type["made"][number]> = []; // every successful attempt that was seen: a failure that ended before one is not told
  let looked = ""; // the subscription whose earlier runs were looked at
  let looks = 0;
  let looksAt = 0; // when the next look is due
  let runsUnread = false;
  let tagWaiting = ""; // it has the commit, but its release is missing
  let tagSeen = ""; // the tag that waits since `tagSince`
  let tagSince = 0;
  let tagTold = false;
  // What the end has to say about the way there.
  const leftOpen = () => [tagWaiting && `The tag ${tagWaiting} has the fix, but this watch saw no release for it.`,
    byTag && unchecked && "The releases that already exist could not be read, so the fix may be out.",
    runsUnread && `The runs of ${publishers.join(", ")} could not be read, so a failed one may not have been reported.`].filter(Boolean).join(" ");
  const tellFailed = (failed: typeof FailedRun.Type, last = false) => Effect.gen(function* () {
    const id = `${failed.id}-${failed.attempt}`;
    if (toldRuns.has(id) || succeeded.some((made) => madeUpFor(failed, made))) return;
    toldRuns.add(id);
    const text = noteText(`Publishing failed: ${label(p)}`,
      `${failed.name} run #${failed.number}, attempt ${failed.attempt}, for the awaited commit ended with "${failed.conclusion}".`, failed.link,
      `As far as this watch can see, no release with the fix ${last ? "was published before the deadline" : "has been published"}.` + (unchecked ? " It could not read the releases that already exist." : ""),
      `${last ? "This watch has reached its deadline and ends now." : "This watch goes on and tells you when the release is out."} It starts nothing again: whether to rerun is your decision.`, why);
    if (!p.invoked) yield* tellOwner(`publish-failed-${id}`, text);
    yield* quietNote(`publish-failed-${id}`, text, "warn");
  });
  // One look at the runs the connector may have missed.
  const lookAtRuns = (name: string, last = false) => Effect.gen(function* () {
    const look = yield* step.try(name, { reconnect: false, returns: FailedRuns, retry: RETRY }, Effect.suspend(() => failedRuns(p.repo!, commit, publishers, p.until)));
    runsUnread = look.outcome !== "done";
    if (look.outcome !== "done") return;
    commit = look.value.commit;
    succeeded.push(...look.value.made);
    for (const failed of look.value.failed) yield* tellFailed(failed, last);
  });
  const startEvidence = releaseEvidence(p.until, current, monitorNote);
  const released = (hit: typeof Existing.Type): Found | null => hit.version
    ? { version: hit.version, link: hit.link, event: `${p.repo} already has ${p.sha ? `the commit in ${hit.version}` : `the tag ${hit.version}`}`, at: "", real: true } : null;
  const byTagFound = (tag: string): Found => ({ version: tag, link: releaseLink(p.repo!, tag), event: `${p.repo} has the commit in the tag ${tag}`, at: "", real: true });
  const judgeExisting = (existing: typeof Existing.Type) => {
    found = released(existing);
    started = existing.basis === "tag" && !!found;
    unchecked = false;
    tagWaiting = existing.tag ?? "";
    if (!found) tagsKnown.clear(); // the others are gone, or wait as well and are found again
    if (tagWaiting) tagsKnown.add(tagWaiting);
    byDeployment = p.kind === "jira" && existing.basis === "deployment";
    noProof = existing.basis === "tag" ? existing.limit ?? "" : existing.basis !== "none" ? ""
      : `${p.repo} publishes no GitHub releases or production deployments, so this watch cannot tell when the fix ships. Existing tags were not counted: a tag alone does not prove a deployment.`;
    return noProof ? [noProof] : [];
  };
  // Every end at the deadline comes through here, also when a late event cuts the drain short.
  const lastLooks = () => Effect.gen(function* () {
    let unseen = "";
    if (reduced) {
      const look = yield* step.try("tags-final", { reconnect: false, returns: TagLook, retry: RETRY }, Effect.suspend(() => tagWith(p.repo!, p.sha!, p.pattern, tagsKnown)));
      if (look.outcome === "done") yield* noteTagLimit("tags-limit-final", look.value.limit);
      if (look.outcome === "done" && look.value.tag) { // whether it has its release, or needs none, is looked up below
        tagWaiting ||= look.value.tag;
        tagsKnown.add(look.value.tag);
      }
      unseen = look.outcome === "done" ? look.value.limit ?? "" : "The tags could not be read at the deadline, so the fix may already be in one.";
    }
    if (byTag && (tagsKnown.size || unchecked)) {
      const read = yield* step.try("existing-final", { reconnect: false, returns: Existing, retry: RETRY }, alreadyReleased(p, tagsKnown));
      if (read.outcome === "done") judgeExisting(read.value);
      else unchecked = true;
      // A tag has no time of its own. One that nobody saw before may be younger than the deadline.
      if (found && read.outcome === "done" && read.value.basis === "tag" && !tagsKnown.has(found.version)) {
        tagWaiting = found.version;
        found = null;
      }
      if (found) return "";
    }
    // The connector may not have reported a run that failed shortly before the deadline.
    if (publishers.length) yield* lookAtRuns("runs-final", true);
    return unseen;
  });
  const endAtCutoff = (held: boolean) => Effect.gen(function* () {
    const unseen = held ? "" : yield* lastLooks();
    if (found) return null;
    return yield* giveUp("deadline", [CUTOFF, unseen, leftOpen()].filter(Boolean).join(" "), ENDED_WITH_GAP, "until passed without a release");
  });
  // The versions Jira plans now count like those an event names. The loop then looks each one up.
  // A failed read is repeated every hour. Versions that events named meanwhile stay until it works.
  const readPlan = (slug: string, repeat = false) => Effect.gen(function* () {
    if (!repeat) planned.clear();
    pollDue = false;
    if (p.kind !== "jira" || p.sha) return null;
    const read = yield* step.try(slug, { reconnect: false, returns: Schema.Array(Schema.String), retry: RETRY }, Effect.suspend(() => currentPlan(current)));
    planUnread = read.outcome !== "done";
    if (read.outcome !== "done") return null;
    planned.clear();
    for (const version of read.value) planned.set(version, true);
    pollDue = planned.size > 0;
    return planned.size;
  });
  const noVersions = `${p.jira} has no fixVersions. This watch depends on someone filling in that field in Jira: until then it cannot see a release, even one that is already out.`;
  if (p.kind === "jira" && !p.sha) {
    const count = yield* readPlan("start-plan");
    if (count === null) limits.push("The versions already in Jira's fixVersions could not be read. The read is repeated every hour.");
    else if (!count) limits.push(noVersions);
  } else if (p.sha ? p.kind === "jira" || p.pattern !== undefined || !p.branches?.length : p.pattern && !/[*?]/.test(p.pattern)) {
    const read = yield* startEvidence("start", step.try("start-release", { reconnect: false, returns: Existing, retry: RETRY }, alreadyReleased(p)));
    if (read?.outcome === "done") limits.push(...judgeExisting(read.value));
    else {
      unchecked = true;
      limits.push("Releases that already exist could not be checked. The check is repeated every hour.");
    }
  } else if (!p.sha && p.pattern) limits.push(`Releases that already match ${p.pattern} were not counted. Only new ones are noticed.`);
  if (!found && p.sha && p.branches?.length) limits.push("Branches that already exist were not checked for the fix. Only new or moved ones count.");
  if (limits.length) yield* quietNote("announce", noteText(`Release watch has limits: ${label(p)}`, ...limits), "warn");
  for (let i = 1; i - quiet <= MAX_WAKES && !found; i++) {
    // A retry keeps the first failed iteration, so a resume whose confirmation was lost is still reported as a recovery.
    const upkeepOptions = { ...options, iteration: firstFailed || i, id: current, subject: sub.subject, exhausted: recoveries >= 3 };
    const health = yield* step.try(`upkeep-${i}`, { reconnect: false, returns: Health, retry: RETRY },
      Effect.suspend(() => upkeepRelease(upkeepOptions)));
    const raw = health.outcome === "done" ? health.value.action : "upkeep failed after retries";
    const failed = health.outcome !== "done";
    if (failed) {
      failures++;
      if (failures === 1) {
        firstFailed = i;
        yield* monitorNote(`upkeep-failed-${i}`, `Coverage impaired for ${label(p)} (${current}). The subscription could not be checked. This watch waits up to 15 minutes between attempts. Check for releases during this gap.`);
        if (!owner) yield* title(`Coverage impaired: ${label(p)}`);
      }
    } else if (failures) {
      yield* monitorNote(`upkeep-restored-${i}`, `Subscription checks work again for ${label(p)} (${current}) after ${failures} failed ${failures === 1 ? "check" : "checks"}. Check for releases missed during the gap.`);
      if (!owner && !raw.startsWith("outage:")) {
        yield* title(`Release: ${label(p)}. Check for missed releases during the outage.`);
        holding = "";
      }
      failures = 0;
      firstFailed = 0;
    }
    // The run resumed its drained backlog through the checked resume: nothing was missed, so it is simply active.
    let action = raw === RESUMED ? "active" : raw;
    if (byTag && !reduced && (action === "retrying" || action.startsWith("outage:"))) {
      const many = yield* step.try(`tags-many-${i}`, { reconnect: false, returns: Schema.Boolean }, tooManyTags(current));
      if (many.outcome === "done" && many.value) {
        reduced = true;
        tagsOff = withoutTags(options.args);
        options = { ...options, args: tagsOff.subscribe };
        yield* quietNote(`tags-timer-${i}`, noteText(`Too many tags to watch: ${label(p)}`, `${p.repo} has more matching tags than Exangelos can list. This run looks at the newest tags itself, about once an hour, for up to ${TAG_DAYS} days.`));
      }
    }
    // The change can arrive although its answer is lost. So the timer never waits for it, and it is sent until it is confirmed.
    if (tagsOff && !untagged && health.outcome === "done" && health.value.id === current && (action === "active" || action === "retrying" || action.startsWith("outage:"))) {
      const args = ["update", current, ...tagsOff.update];
      const cut = yield* step.try(`tags-off-${i}`, { reconnect: false, returns: Schema.Void, retry: RETRY }, Effect.asVoid(xng(args)));
      if (cut.outcome === "done") {
        untagged = true;
        action = "active"; // nothing else was wrong with it
      }
    }
    let pulled: Wake | null = null;
    if (health.outcome === "done" && health.value.id !== current && isLifecycle(action)) {
      // A verified replacement that is paused, cancelled or backlogged: it is the run's subscription from now on.
      current = health.value.id;
      recoveries++;
      warned = "";
      if (isCancelled(action)) planned.clear();
      else yield* readPlan(`plan-${i}`);
      if (!isCancelled(action)) yield* monitorNote(`recovered-${i}`, `Recovered the release watch for ${label(p)} on ${current}. Check for missed releases or Jira plan changes during the gap.`);
    }
    if (isCancelled(action)) {
      // A person (or a session) cancelled this watch: record it so no path of this run subscribes again, say so once,
      // and end without a release. A parent can see the recorded stop.
      const by = actionBy(action);
      yield* step(`record-cancel-${i}`, { returns: Schema.Void }, recordCancel(NAME, run.id, { connector: spec.connector, subject: sub.subject, subscription: current, by }));
      yield* title(`Cancelled: ${label(p)}`);
      yield* situation("done", "Release watch cancelled");
      yield* quietNote(`cancelled-${i}`, noteText(`Release watch cancelled: ${label(p)}`, `Exangelos subscription ${current} was cancelled by ${whoText(by)}. No release was recorded and this watch will not subscribe again. To wait again, start a new watch.`), "warn");
      return yield* stop(`cancelled: Exangelos subscription ${current} was cancelled by ${stopWho(by)}`);
    }
    if (isBacklog(action) && !backlogExpired) {
      // Exangelos paused the subscription for its backlog. Take the stored events as one wake (acknowledged once taken,
      // like any wake) so the next upkeep can resume it. Nothing pending is skipped.
      const { after, last } = backlogRange(action);
      yield* situation("working", "Reading saved release events");
      pulled = yield* step(`backlog-${i}`, { reconnect: releaseRead, returns: Wake, retry: RETRY }, pullBacklog(current, after, last));
      if (!pulled) {
        // Do not block the final channel drain on another backlog read.
        backlogExpired = true;
        yield* monitorNote("backlog-gap-" + i, "Coverage gap on " + current +
          ". The stored backlog was unavailable by the deadline. Check the source for missing releases.");
      }
    }
    if (isHeld(action) || isStalled(action)) {
      // Paused by a person or a session: no resume, renew or replacement until someone resumes it. Not a coverage failure.
      // Stalled: the run would resume a drained backlog or an expiry, but the checked resume is unavailable; it holds the
      // same way, records a report once and tries again every 15 minutes.
      const heading = isHeld(action) ? `Paused by ${actionBy(action) === "human" ? "you" : "a session"}: ${label(p)}` : `Resume blocked: ${label(p)}`;
      if (holding !== heading) yield* title(heading);
      holding = heading;
      stalls = isStalled(action) ? stalls + 1 : 0;
      if (stalls === 1) {
        yield* monitorNote(`resume-blocked-${i}`, `Waiting for ${label(p)}: Exangelos subscription ${current} is paused or expired and this watch could not resume it safely (${action.slice(8)}). It is holding and does not watch releases until the subscription is resumed. If no person paused it, resume it in Exangelos.`);
      }
      // It was tried again 15 minutes later: only a person can resume it now.
      if (stalls === 2) yield* workflowNote({ thread: owner, workflow: NAME, runId: run.id, step: `resume-needed-${i}`, inbox: !p.invoked },
        noteText(`Resume the release watch: ${label(p)}`, `Exangelos subscription ${current} is paused or expired and could not be resumed (${action.slice(8)}). Releases are not seen until you resume it in Exangelos.`), "warn");
    } else if (holding && !pulled && !failed) {
      yield* title(`Release: ${label(p)}`);
      holding = "";
      stalls = 0;
    }
    const outage = action.startsWith("outage:");
    if (outage && warned !== action) {
      yield* monitorNote(`outage-${i}`, `Coverage impaired for ${label(p)} (${current}). Connector reads have failed since ${action.slice(7)}. Check for releases during this gap.`);
      if (!owner) yield* title(`Coverage impaired: ${label(p)}`);
      warned = action;
    }
    const expired = health.outcome === "done" && health.value.remaining === 0;
    if (expired && !isHeld(action) && !pulled && !warned && !outage && action !== "active") {
      if (!owner) yield* title(`Coverage impaired: ${label(p)}. Check for missed releases.`);
      yield* monitorNote("deadline-gap-" + i, `Coverage impaired for ${label(p)} at the deadline (${action}). Check for missed releases.`);
    }
    if (health.outcome === "done" && action === "recovered") {
      const replaced = current !== health.value.id;
      current = health.value.id;
      if (!owner) yield* title(`Release: ${label(p)}. Recovered on ${current}. Check for missed releases.`);
      recoveries++;
      warned = "";
      // A replacement starts a fresh Jira cursor. Do not ship on a plan withdrawn during the gap.
      if (replaced) yield* readPlan(`plan-${i}`);
      else pollDue = false;
      yield* monitorNote(`recovered-${i}`, `Recovered the release watch for ${label(p)} on ${current}. Check for missed releases or Jira plan changes during the gap.`);
      continue;
    }
    const lifecycleAction = isHeld(action) || isBacklog(action) || isStalled(action);
    if (!expired && !failed && !lifecycleAction && !outage && action !== "retrying" && action !== "active") {
      return yield* giveUp("failure", [`The Exangelos subscription ${current} stopped (${action}). Releases may have been missed.`, leftOpen(), "Check whether it is out, then start a new watch if needed."].filter(Boolean).join(" "),
        "Watch stopped; releases may be missing", `Release watch stopped for ${label(p)} (${current}): ${action}. Check coverage before relying on this watch.`);
    }
    if (!failed && !outage && warned) {
      if (!owner) yield* title(`Release: ${label(p)}. Check for missed releases during the outage.`);
      warned = "";
    }
    if (reduced && !isHeld(action)) {
      const now = yield* step(`tags-clock-${i}`, { returns: Schema.Number }, Effect.sync(() => Date.now()));
      tagsNow = now;
      tagsFrom ||= now;
      // The last look at a deadline comes below, when the channel is empty.
      if (now >= tagsDue && !expired) {
        const look = yield* step.try(`tags-${i}`, { reconnect: false, returns: TagLook, retry: RETRY }, Effect.suspend(() => tagWith(p.repo!, p.sha!, p.pattern, tagsKnown)));
        const tag = look.outcome === "done" ? look.value.tag : null;
        const release = tag ? yield* step.try(`tags-release-${i}`, { reconnect: false, returns: TagRelease, retry: RETRY }, releaseOfTag(p.repo!, tag, p.until)) : null;
        if (look.outcome === "done" && (!release || release.outcome === "done")) {
          tagFails = 0;
          tagsDue = now + (now - tagsFrom < 14 * 24 * HOUR ? HOUR : 6 * HOUR);
          yield* noteTagLimit(`tags-limit-${i}`, look.value.limit);
          if (tag && release?.value.expected && !release.value.link) {
            tagWaiting ||= tag;
            tagsKnown.add(tag);
          } else if (tag) found = byTagFound(tag);
        } else tagsDue = now + retryDelay(++tagFails);
        if (found) break;
      }
      if (now - tagsFrom >= TAG_DAYS * 24 * HOUR) {
        return yield* giveUp("tags-limit", [tagFails ? `This watch ended after ${TAG_DAYS} days. The tags could not be read at the end, so the fix may already be in one.`
          : !tagWaiting && `This watch looked at the tags for ${TAG_DAYS} days and found none with the fix.`, leftOpen(), tagLimit,
          (gap || action !== "active") && "The watch for releases was interrupted on the way.", "Check whether the fix is out. If it is not, start a new watch."].filter(Boolean).join(" "),
          "Watch limit reached, no release found", "tag timer limit");
      }
    }
    let dueIn = Infinity; // until the next look at the runs, or until the tag has waited long enough for its release
    if (looked !== current) {
      looked = current;
      looks = 2; // now, and once more after the connector's first poll
      looksAt = 0;
    }
    // The first look asks GitHub itself, so it needs no connector. The second one only counts once the connector works.
    if (publishers.length && looks && !expired && (action === "active" || (looks === 2 && !isHeld(action)))) {
      const now = yield* step(`runs-clock-${i}`, { returns: Schema.Number }, Effect.sync(() => Date.now()));
      if (now >= looksAt) {
        yield* lookAtRuns(`runs-${i}`);
        looksAt = now + (runsUnread ? 900_000 : FIRST_LOOK);
        if (!runsUnread) looks--;
      }
      if (looks) dueIn = Math.max(1000, looksAt - now);
    }
    let overdue = false;
    if (tagWaiting && !tagTold && !expired && action === "active") {
      const now = yield* step(`tag-clock-${i}`, { returns: Schema.Number }, Effect.sync(() => Date.now()));
      if (tagSeen !== tagWaiting) {
        tagSeen = tagWaiting;
        tagSince = now;
      }
      overdue = now >= tagSince + TAG_GRACE;
      if (overdue) pollDue = true;
      else dueIn = Math.min(dueIn, tagSince + TAG_GRACE - now);
    }
    if (!tagWaiting) tagSeen = "";
    if (p.pr !== undefined || reduced) {
      if (!failed && !outage && !tagFails && !unchecked) {
        if (faultTold) yield* quietNote(`readable-${i}`, noteText(`Watch can read its source again: ${label(p)}`, "It goes on as before. Check for releases during the gap."));
        faultSince = 0;
        faultTold = false;
      } else if (!faultTold) {
        const now = yield* step(`fault-clock-${i}`, { returns: Schema.Number }, Effect.sync(() => Date.now()));
        faultSince ||= now;
        if (now - faultSince >= TROUBLE) {
          faultTold = true;
          yield* reportTrouble("The releases of " + p.repo + " could not be watched for a day. A release may already be out. This watch goes on trying.");
        }
      }
    }
    const evidence = releaseEvidence(p.until, current, monitorNote);
    const polling = byDeployment || unchecked || overdue || planUnread || (planned.size > 0 && !!p.repo);
    if (!expired && pollDue && polling && action === "active") {
      pollDue = false;
      if (unchecked || overdue) {
        const read = yield* evidence(`existing-${i}`, step.try(`existing-${i}`, { reconnect: false, returns: Existing, retry: RETRY }, alreadyReleased(p, tagsKnown)));
        if (read?.outcome === "done") {
          const limit = judgeExisting(read.value);
          if (limit.length) yield* quietNote(`limits-${i}`, noteText(`Release watch has limits: ${label(p)}`, ...limit), "warn");
        } else unchecked = true;
        if (found) break;
        if (tagWaiting !== tagSeen) continue; // another tag waits, and its time starts now
        if (overdue && !unchecked) {
          tagTold = true;
          const text = noteText(`Tag without a release: ${label(p)}`, `The tag ${tagWaiting} has the fix, but GitHub shows no release for it. It has been waiting for one for at least ${TAG_GRACE / HOUR} hours.`, releaseLink(p.repo!, tagWaiting),
            "This watch goes on until a release with the fix is out. If the tag is all you need, or this repository gives not every tag a release, cancel the watch: " + `t3 workflow cancel ${run.id}`, why);
          if (!p.invoked) yield* tellOwner("tag-without-release", text);
          yield* quietNote("tag-without-release", text, "warn");
        }
      } else if (planUnread) {
        if ((yield* readPlan(`replan-${i}`, true)) === 0) yield* quietNote(`limits-${i}`, noteText(`Release watch has limits: ${label(p)}`, noVersions), "warn");
        pollDue = false; // the versions are looked up right below
      } else if (byDeployment) {
        const read = yield* evidence(`deployed-${i}`, step.try(`deployed-${i}`, { reconnect: false, returns: Existing, retry: RETRY }, productionDeployment(p.repo!, p.sha!)));
        if (read?.outcome === "done") found = released(read.value);
        if (found) break;
      }
      // A planned fixVersion is not a release: look at the repo again.
      const hit = yield* evidence(`poll-${i}`, step(
        `poll-${i}`,
        { reconnect: releaseRead, returns: Schema.NullOr(Schema.Struct({ version: Schema.String, tag: Schema.String, via: Schema.String })) },
        Effect.gen(function* () {
          for (const version of planned.keys()) {
            const r = yield* publishedFor(p.repo!, version);
            if (r.published && r.tag) return { version, tag: r.tag, via: r.via };
          }
          return null;
        }),
      ));
      if (hit) found = { version: hit.tag, link: releaseLink(p.repo!, hit.tag), event: `Jira planned ${hit.version}; ${p.repo} has it as a ${hit.via} (${hit.tag}). The version is published; without a sha its contents are not checked for the fix`, at: "", real: planned.get(hit.version) === true };
      if (found) break;
    }
    let taken: Wake | null = pulled;
    if (!pulled) {
      const interval = failed ? retryDelay(failures) : action === "retrying" || isStalled(action) ? 900000
        : reduced && !isHeld(action) ? Math.min(HOUR, Math.max(1000, tagsDue - tagsNow)) : byTag && !reduced && i === 1 ? FIRST_LOOK : 3600000;
      const remaining = p.until ? yield* step(`remaining-${i}`, { returns: Schema.Number },
        Effect.sync(() => Date.parse(p.until!) - Date.now())) : interval;
      // A wake already in the channel can predate the cutoff even when
      // upkeep or an acknowledgement recovered after it. Drain before cleanup.
      const draining = expired || remaining <= 0;
      if (draining) yield* situation("working", "Checking for final release events");
      else if (failed) yield* situation("waiting", "Waiting to recheck the release watch");
      else if (isStalled(action)) yield* situation("blocked", "Release watch needs to be resumed");
      else if (outage || action === "retrying") yield* situation("waiting", `Waiting for ${spec.connector === "jira" ? "Jira" : "GitHub"} access to recover`);
      else yield* situation("waiting", goalOf(p, planned));
      const woke = yield* wait(`wake-${i}`, { channel, returns: Wake,
        timeout: draining ? "1 second" : Duration.millis(Math.min(interval, remaining, dueIn)) });
      if (Option.isNone(woke)) {
        if (draining) {
          if (isHeld(action)) {
            return yield* giveUp("deadline-held", ["The deadline passed while the watch was paused. Releases during the pause were not watched.", leftOpen()].filter(Boolean).join(" "),
              "Watch period ended while paused", "until passed while paused");
          }
          const unseen = yield* lastLooks();
          if (found) break;
          yield* checkBacklog(current, monitorNote);
          const missed = gap || action !== "active";
          const blind = unseen ? unseen : unchecked && !byTag ? "What was already released before the watch started could not be checked."
            : planUnread ? "The versions planned in Jira could not be read."
            : noProof || (p.kind === "jira" && !p.sha && !planned.size ? noVersions : "");
          return yield* giveUp("deadline", (missed ? "The deadline passed, and the watch was interrupted on the way. A release may have been missed, so check whether it is out." : "The deadline passed. The watch saw no matching release.") + [blind, leftOpen()].filter(Boolean).map((text) => " " + text).join(""),
            missed ? ENDED_WITH_GAP : "Watch period ended, no release found", "until passed without a release");
        }
        pollDue = polling;
        if (failed || (!polling && i % 12 !== 0)) quiet++;
        continue;
      }
      taken = woke.value;
    }
    const wakeIn: Wake = taken!;
    if (!acceptsWake(wakeIn, current, spec.connector, sub.subject)) continue;
    const late = p.until && (yield* step(`late-${i}`, { returns: Schema.Boolean },
      Effect.sync(() => Date.now() >= Date.parse(p.until!))));
    const whole = takeWake(handled, wakeIn);
    if (late && whole.real) { // runs end in another order than their events come, so one from after the deadline hides none behind it
      const before = whole.fresh.filter((e) => inTime(e.occurredAt, p.until));
      succeeded.push(...succeededRunsOf(before, commit, publishers));
      lateFailures.push(...failedRunsOf(before, commit, publishers));
    }
    const { part: t, gap: cutoff } = segmentAtCutoff(handled, wakeIn, late ? p.until : undefined);
    // Process the confirmed prefix, but never advance past its first gap.
    if (cutoff) yield* monitorNote("cutoff-gap-" + i, cutoff);
    if (!t) {
      if (!cutoff) continue;
      const ended = yield* endAtCutoff(isHeld(action));
      if (found) break;
      return ended;
    }
    if (t.ack) yield* persistBatch("release-" + i, current, t.through, t.fresh);
    if (t.real) recoveries = 0;
    // Jira fixVersions: apply every change in this wake first. A version added and withdrawn within the same wake is
    // then never looked up, and one that is still planned afterwards is checked once, below.
    const justPlanned = new Map<string, WakeEvent>();
    for (const e of t.fresh) {
      const a = classify(p, e);
      if (a.do !== "plan") continue;
      for (const v of a.removed) {
        planned.delete(v);
        justPlanned.delete(v);
      }
      for (const v of a.added) {
        planned.set(v, (planned.get(v) ?? false) || t.real);
        justPlanned.set(v, e);
      }
    }
    // Runs for other commits can come often and say nothing about this one.
    if (t.fresh.every((e) => e.type === "workflow.completed")) quiet++;
    // Events can also come more often than every hour, and the wait for the hourly look then never runs out.
    if (byTag && unchecked) pollDue = true;
    for (const [k, e] of t.fresh.entries()) {
      const a = classify(p, e);
      if (a.do === "heads-up") {
        heads++;
        if (heads <= 5) {
          yield* quietNote(`heads-up-${i}-${k}`, noteText(`Still waiting for a release: ${label(p)}`, clip(e.summary ?? e.type, 300), e.link));
        }
      } else if (a.do === "found") {
        if (p.kind === "jira") {
          // Only the connector's own release.found says a release contains the fix: a hand-sent one is ignored.
          if (t.real) found = { version: a.version, link: e.link ?? null, event: `${e.type} #${e.number}: ${e.summary ?? ""}`, at: e.occurredAt ?? "", real: true };
        } else {
          // A real connector event is trusted. A hand-sent one counts only when GitHub says the tag or branch exists.
          const proof = t.real ? null : yield* evidence(`verify-${i}-${k}`, step(`verify-${i}-${k}`, { reconnect: releaseRead, returns: Verdict }, refExists(p.repo!, a.ref.kind, a.ref.name)));
          if (t.real || proof?.carries) found = { version: a.version, link: e.link ?? null, event: `${e.type} #${e.number}: ${e.summary ?? ""}${proof ? ` (hand-sent; ${proof.detail})` : ""}`, at: e.occurredAt ?? "", real: t.real };
        }
      } else if (a.do === "contains") {
        const verdict = yield* evidence(`contains-${i}-${k}`, step(`contains-${i}-${k}`, { reconnect: releaseRead, returns: Verdict }, containsFix(p.repo!, a.ref, p.sha!)));
        const tag = byTag && verdict?.carries && !e.type.startsWith("branch.") && !(t.real && e.type === "release.published") ? a.ref : null;
        const release = tag ? yield* evidence(`tagged-${i}-${k}`, step.try(`tagged-${i}-${k}`, { reconnect: false, returns: TagRelease, retry: RETRY }, releaseOfTag(p.repo!, tag, p.until))) : null;
        if (tag && (release?.outcome !== "done" || (release.value.expected && !release.value.link))) {
          if (t.real) {
            tagWaiting ||= tag;
            tagsKnown.add(tag);
          }
          if (!t.real || release?.outcome !== "done") unchecked = true; // the hourly look finds out
        } else if (verdict?.carries) found = { version: a.ref, link: e.link ?? null, event: `${e.type} #${e.number}: ${e.summary ?? ""} (${verdict.detail})`, at: e.occurredAt ?? "", real: t.real };
      } else if (a.do === "plan") {
        const added = a.added.filter((v) => planned.has(v)); // still planned after the whole wake
        const dropped = a.removed.length ? `Jira dropped ${a.removed.join(", ")} from fixVersions.` : "";
        if (added.length || dropped) {
          const now = [...planned.keys()];
          yield* quietNote(`heads-up-${i}-${k}`, noteText(`Planned version changed: ${label(p)}`, dropped,
            added.length
              ? `Jira plans ${added.join(", ")} (fixVersions). That is not a release yet; waiting until ${p.repo} publishes it.`
              : now.length ? `Still waiting for ${now.join(", ")}.` : "Nothing is planned now; still waiting for Jira to plan a version."));
        }
      }
      if (found) break;
    }
    if (!found) {
      for (const [version, e] of justPlanned) {
        const check = yield* evidence(`planned-${i}-${version}`, step(`planned-${i}-${version}`, { reconnect: releaseRead, returns: Published }, publishedFor(p.repo!, version)));
        if (check?.published && check.tag) {
          found = { version: check.tag, link: releaseLink(p.repo!, check.tag), event: `${e.type} #${e.number}: ${e.summary ?? ""}; ${p.repo} has it as a ${check.via} (${check.tag}). The version is published; without a sha its contents are not checked for the fix`, at: e.occurredAt ?? "", real: planned.get(version) === true };
          break;
        }
      }
    }
    if (!found && !late && t.real && publishers.length) {
      succeeded.push(...succeededRunsOf(t.fresh, commit, publishers));
      for (const failed of failedRunsOf(t.fresh, commit, publishers)) yield* tellFailed(failed);
    }
    if (found) yield* situation("working", "Recording the release");
    if (t.ack) {
      yield* acknowledge(String(i), current, p.until,
        step(`ack-${i}`, { reconnect: true, returns: Schema.Void, retry: RETRY }, ack(wakeIn.subscription, t.through)), monitorNote);
    }
    if (t.advance) handled.set(wakeIn.subscription, t.through);
    if (cutoff && !found) {
      const ended = yield* endAtCutoff(isHeld(action));
      if (found) break;
      return ended;
    }
  }
  if (!found) return yield* giveUp("limit-note", [`This watch reached its wake limit (${MAX_WAKES} waits) without a release. Start a new watch if it is still needed.`,
    leftOpen(), tagFails && "The tags could not be read at the end, so the fix may already be in one.", tagLimit].filter(Boolean).join(" "),
    "Watch limit reached, no release found", "wake limit");

  const record: Found = found;
  yield* situation("working", "Recording the release");
  yield* step("record", { returns: Schema.Void }, Effect.suspend(() => foundEntry(run.id).set(record)));
  const news = noteText(`${clip(label(p), 40)} shipped in ${record.version}`,
    [...`${clip(label(p), 40)} shipped in ${record.version}`].length > 80 && `Version: ${record.version}`, record.link,
    p.kind === "jira" && !p.sha && "The version is published. Without a commit, its contents were not checked for the fix.", why);
  const woken = yield* tellOwner("release", `${news}\nEvidence: ${record.event}${record.at ? ` at ${record.at}` : ""}.` +
    (p.then ? `\n\nFollow-up recorded when this watch was started:\n${p.then.brief}` : ""));
  yield* workflowNote({ workflow: NAME, runId: run.id, step: "release", thread: owner, inbox: !woken && !p.invoked },
    news + (!woken && p.then ? `\nFollow-up: ${clip(p.then.brief, 600)}` : ""), "done");
  if (p.then) {
    // Limit each note's serialized size without dropping any of the manual brief.
    const brief = Array.from(p.then.brief);
    for (let offset = 0; offset < Math.max(brief.length, 1); offset += 1000) {
      const part = offset === 0 ? "" : ` continued (${offset / 1000 + 1})`;
      const slug = offset === 0 ? "release-follow-up" : `release-follow-up-${offset / 1000 + 1}`;
      yield* workflowNote({ workflow: NAME, runId: run.id, step: slug, thread: owner, inbox: false },
        `Manual follow-up for ${label(p).slice(0, 200)} ${record.version.slice(0, 100)}${part}\n\n${brief.slice(offset, offset + 1000).join("")}`);
    }
  }
  if (p.replaces?.length && owner && record.real) {
    yield* step("retire-legacy", { returns: Schema.Array(Retired), retry: RETRY }, retireLegacyOrFail(p.replaces));
  }
  // Without a commit only the publication is known, not that it carries the fix.
  yield* situation("done", `${p.sha ? "Fix found in" : "Found"} ${plain(record.version)}`,
    p.sha ? [{ label: "Fix", value: "Included", ok: true }]
      : p.kind === "jira" ? [{ label: "Fix", value: "Not checked", ok: null }] : []);
  return record;
});

export const awaitReleaseV37 = workflow(NAME, { version: 37, payload: Payload, onEnd }, body);
