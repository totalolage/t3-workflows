// Release evidence, uncertainty and manual follow-ups are journaled notes.
import { retryDelay } from "./lib/reconnect-v1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
import { note as workflowNote } from "./lib/report1.ts";
import { createStatus, type StatusFact } from "./lib/status1.ts";
// await-release, version 7.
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
// kind "jira" + sha (+ repo): Exangelos jira `release.found`. Only that event completes the run.
// kind "jira" without sha (needs repo): a fixVersions change is a plan, not a release. It is passed on as a heads-up;
//   the run completes once `repo` has a published GitHub release or a tag standing for a version that is still planned
//   (checked with gh when the change arrives and every hour while a planned version waits). A version Jira drops again
//   (removed, or replaced by another) is no longer waited for. Otherwise it keeps waiting.
// kind "repo": Exangelos github-repo events.
//   - tags and releases: `pattern` (a glob), or every tag and release when only `sha` is given;
//   - `branches` (globs): branch.created and branch.moved. With `sha`, a tag, release or branch head counts only when it
//     contains that commit (gh compare). Tags and releases are watched with `pattern`, or, without `branches`, with `sha`.
//   workflow.started on `workflows` is passed on as an early heads-up.
// Only a real Exangelos event completes a run on its own word. A hand-sent wake (source "manual") never completes a
// Jira release.found watch; for a repo watch without a sha it counts only when GitHub says the tag or branch exists.
// A release handoff records the follow-up brief in the run. The report is attributed to the owner when supplied.
//
// Start key: `release/<jira key or repo>/<sha or pattern or branches>/`.
//
import { ack, cancelOwn, Wake, type WakeEvent } from "./lib/exangelos.ts";
import { subscribeV2, Sub2, retireLegacyOrFail, Retired, containsFix, refExists, publishedFor, Published } from "./lib/v2g-xng.ts";
import { acceptsWake, segmentAtCutoff } from "./lib/v2h-pure.ts";
import { acknowledge, checkBacklog, persistBatch, releaseEvidence } from "./lib/pending-v1.ts";
import { classify, planSubscription } from "./lib/v2g-release.ts";
import { guardSubscribe, pullBacklog, recordCancel, upkeepRelease } from "./lib/ml2-xng.ts";
import { actionBy, backlogRange, isBacklog, isCancelled, isHeld, isLifecycle, isStalled, RESUMED, stopWho, whoText } from "./lib/ml2-pure.ts";

const { workflow, tracking, wait, title, tags, stop, skip, store } = safeRuntime(T3);

const RETRY = { times: 4, schedule: Schedule.exponential("10 seconds") };
const NAME = "await-release";
const MAX_WAKES = 2000;
const ENDED_WITH_GAP = "Watch ended; releases may be missing";

const Payload = Schema.Struct({
  kind: Schema.Literals(["jira", "repo"]),
  jira: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String), // owner/repo
  pattern: Schema.optional(Schema.String), // tag/release glob, e.g. "v11.7?.?"
  branches: Schema.optional(Schema.Array(Schema.String)), // branch globs, e.g. ["release/4.45*"]
  sha: Schema.optional(Schema.String), // the fix commit
  workflows: Schema.optional(Schema.Array(Schema.String)), // release workflow files for an early workflow.started
  intent: Schema.String,
  until: Schema.optional(Schema.String),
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
  p.kind === "jira"
    ? `${p.jira}${p.sha ? ` fix ${p.sha.slice(0, 10)}` : ""}`
    : `${p.repo} ${[p.pattern, ...(p.branches?.length ? [`branches ${p.branches.join(",")}`] : [])].filter(Boolean).join(" ")}${p.sha ? ` with ${p.sha.slice(0, 10)}` : ""}`.replace(/\s+/g, " ").trim();
// Status text carries no commit: a ref can be named after one.
const plain = (ref: string) => ref.replace(/\b[\da-f]{32,64}\b/gi, "a commit build");
const aboutOf = (p: Payload) => p.kind === "jira" ? p.jira?.trim() || "Release"
  : plain([p.repo, p.pattern, ...(p.branches ?? [])].filter(Boolean).join(" ")) || "Release";
const goalOf = (p: Payload, planned: ReadonlyMap<string, boolean>) => {
  if (p.kind === "jira" && !p.sha) return planned.size ? "Waiting for the planned version to ship" : "Waiting for Jira to plan a version";
  const what = p.kind === "repo" && p.branches?.length ? (p.pattern ? "release or branch" : "branch") : "release";
  return p.sha ? `Waiting for a ${what} with the fix` : `Waiting for a matching ${what}`;
};
const foundEntry = (runId: string) => store.entry(`${NAME}/found/${runId}`, Found);

const specOf = (p: Payload) =>
  Effect.gen(function* () {
    const plan = yield* Effect.try(() => planSubscription(p));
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

const onEnd = (_p: Payload, end: { id: string }) => cancelOwn(end.id);

const body = Effect.fn(function* (p: Payload, run: { id: string }) {
  yield* title(`Release: ${label(p)}`);
  yield* tags(["await-release", p.kind, p.jira ?? p.repo ?? "", ...(p.then?.ownerThread ? [`owner:${p.then.ownerThread}`] : [])]);
  if (p.repo && /^[\w.-]+\/[\w.-]+$/.test(p.repo)) yield* T3.subject(`https://github.com/${p.repo}`);
  else if (p.then?.ownerThread) yield* T3.subject({ threadId: p.then.ownerThread });
  const status = createStatus(aboutOf(p));
  const { step } = tracking(status);
  yield* status("working", "Starting the release watch");
  let watched: string | undefined;
  // Setup cannot proceed without a subscription. Later read timeouts
  // leave the channel available for dated events already delivered.
  const releaseRead = { until: p.until, returnNullOnDeadline: true };
  const setupRead = { until: p.until, onDeadline: (step: string) => Effect.gen(function* () {
    yield* workflowNote({ workflow: NAME, runId: run.id, step: "offline-deadline", thread: p.then?.ownerThread },
      "Coverage gap for " + label(p) + (watched ? " on " + watched : "") + " during " + step +
      ". The connection did not recover before the deadline. Check the release source for missed events.", "warn");
    yield* status("done", "Could not start the watch before its deadline");
  }) };
  const channel = `wake-${run.id}`;
  const spec = yield* step("spec", { returns: Spec }, specOf(p));
  const options = { runId: run.id, workflow: NAME, channel, connector: spec.connector, args: [...spec.args], intent: `${p.intent} (workflow ${NAME})`, until: p.until, similarOk: p.replaces ? [...p.replaces] : undefined };
  const sub = yield* step("subscribe", { reconnect: setupRead, returns: Sub2, retry: RETRY },
    guardSubscribe({ workflow: NAME, runId: run.id, connector: spec.connector }, subscribeV2(options)));
  if (sub.duplicateOf) {
    yield* status("done", "Already watched by another run");
    return yield* skip(`run ${sub.duplicateOf} already waits for ${label(p)}`);
  }
  const owner = spec.ownerThread;
  const deliver = (name: string, text: string) =>
    workflowNote({ thread: owner, workflow: NAME, runId: run.id, step: name }, text.slice(0, 3500), name.startsWith("cancelled-") ? "warn" : "info");
  let gap = false; // a coverage warning was recorded, so the end must not read as a complete watch
  const monitorNote = (name: string, text: string) => {
    gap = true;
    return workflowNote({ workflow: NAME, runId: run.id, step: name, thread: owner }, text, "warn");
  };

  const handled = new Map<string, number>();
  const planned = new Map<string, boolean>(); // jira without sha: version a fixVersions change named -> a real event named it
  const situation = (state: "waiting" | "working" | "blocked" | "done", now: string, facts?: StatusFact[]) => status(state, now, {
    facts: facts ?? (planned.size ? [{ label: "Planned version", value: plain([...planned.keys()].join(", ")), ok: null }] : []),
    // An ended run stays joined to its subscription but no longer honours the controls.
    watch: { channel, controls: state !== "done", monitorOnly: true, cancelStopsRun: true, connector: spec.connector },
  });
  let found: Found | null = null;
  let heads = 0;
  let current = sub.id;
  watched = current;
  let recoveries = 0;
  let warned = "";
  let pollDue = false;
  let backlogExpired = false;
  let quiet = 0;
  let holding = "";
  let stalledNoted = false;
  let failures = 0;
  let firstFailed = 0;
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
    const action = raw === RESUMED ? "active" : raw;
    let pulled: Wake | null = null;
    if (health.outcome === "done" && health.value.id !== current && isLifecycle(action)) {
      // A verified replacement that is paused, cancelled or backlogged: it is the run's subscription from now on.
      current = health.value.id;
      watched = current;
      recoveries++;
      warned = "";
      planned.clear();
      pollDue = false;
      if (!isCancelled(action)) yield* monitorNote(`recovered-${i}`, `Recovered the release watch for ${label(p)} on ${current}. Check for missed releases or Jira plan changes during the gap.`);
    }
    if (isCancelled(action)) {
      // A person (or a session) cancelled this watch: record it so no path of this run subscribes again, say so once,
      // and end without a release. A parent can see the recorded stop.
      const by = actionBy(action);
      yield* step(`record-cancel-${i}`, { returns: Schema.Void }, recordCancel(NAME, run.id, { connector: spec.connector, subject: sub.subject, subscription: current, by }));
      yield* title(`Cancelled: ${label(p)}`);
      yield* situation("done", "Release watch cancelled");
      yield* deliver(`cancelled-${i}`, `Stopped waiting for ${label(p)}: Exangelos subscription ${current} was cancelled by ${whoText(by)}. No release was recorded and this watch will not subscribe again. To wait again, start a new watch.`);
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
      if (isStalled(action) && !stalledNoted) {
        yield* monitorNote(`resume-blocked-${i}`, `Waiting for ${label(p)}: Exangelos subscription ${current} is paused or expired and this watch could not resume it safely (${action.slice(8)}). It is holding and does not watch releases until the subscription is resumed. If no person paused it, resume it in Exangelos.`);
        stalledNoted = true;
      }
    } else if (holding && !pulled && !failed) {
      yield* title(`Release: ${label(p)}`);
      holding = "";
      stalledNoted = false;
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
      watched = current;
      if (!owner) yield* title(`Release: ${label(p)}. Recovered on ${current}. Check for missed releases.`);
      recoveries++;
      warned = "";
      // A replacement starts a fresh Jira cursor. Do not ship on a plan withdrawn during the gap.
      if (replaced) planned.clear();
      pollDue = false;
      yield* monitorNote(`recovered-${i}`, `Recovered the release watch for ${label(p)} on ${current}. Check for missed releases or Jira plan changes during the gap.`);
      continue;
    }
    const lifecycleAction = isHeld(action) || isBacklog(action) || isStalled(action);
    if (!expired && !failed && !lifecycleAction && !outage && action !== "retrying" && action !== "active") {
      const reason = `Release watch stopped for ${label(p)} (${current}): ${action}. Check coverage before relying on this watch.`;
      yield* monitorNote("failure", reason);
      yield* situation("done", "Watch stopped; releases may be missing");
      return yield* stop(reason);
    }
    if (!failed && !outage && warned) {
      if (!owner) yield* title(`Release: ${label(p)}. Check for missed releases during the outage.`);
      warned = "";
    }
    const evidence = releaseEvidence(p.until, current, monitorNote);
    const polling = planned.size > 0 && !!p.repo;
    if (!expired && pollDue && polling && action === "active") {
      pollDue = false;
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
      if (hit) found = { version: hit.tag, link: null, event: `Jira planned ${hit.version}; ${p.repo} has it as a ${hit.via} (${hit.tag}). The version is published; without a sha its contents are not checked for the fix`, at: "", real: planned.get(hit.version) === true };
      if (found) break;
    }
    let taken: Wake | null = pulled;
    if (!pulled) {
      const interval = failed ? retryDelay(failures) : action === "retrying" || isStalled(action) ? 900000 : 3600000;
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
        timeout: draining ? "1 second" : Duration.millis(Math.min(interval, remaining)) });
      if (Option.isNone(woke)) {
        if (draining) {
          if (isHeld(action)) {
            yield* monitorNote("deadline-held", `Stopped waiting for ${label(p)}: the deadline passed while Exangelos subscription ${current} was paused. Releases during the pause were not watched.`);
            yield* situation("done", "Watch period ended while paused");
            return yield* stop("until passed while paused");
          }
          yield* checkBacklog(current, monitorNote);
          yield* situation("done", gap || action !== "active" ? ENDED_WITH_GAP : "Watch period ended, no release found");
          return yield* stop("until passed without a release");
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
    const { part: t, gap: cutoff } = segmentAtCutoff(handled, wakeIn, late ? p.until : undefined);
    // Process the confirmed prefix, but never advance past its first gap.
    if (cutoff) yield* monitorNote("cutoff-gap-" + i, cutoff);
    if (!t) {
      if (cutoff) {
        yield* situation("done", ENDED_WITH_GAP);
        return yield* stop("until passed without a release");
      }
      continue;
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
    for (const [k, e] of t.fresh.entries()) {
      const a = classify(p, e);
      if (a.do === "heads-up") {
        heads++;
        if (heads <= 5) {
          yield* workflowNote({ workflow: NAME, runId: run.id, step: `heads-up-${i}-${k}`, thread: owner }, `${label(p)}: ${e.summary ?? e.type}${e.link ? ` (${e.link})` : ""}. Still waiting for the release; no action needed yet.`);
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
        if (verdict?.carries) found = { version: a.ref, link: e.link ?? null, event: `${e.type} #${e.number}: ${e.summary ?? ""} (${verdict.detail})`, at: e.occurredAt ?? "", real: t.real };
      } else if (a.do === "plan") {
        const added = a.added.filter((v) => planned.has(v)); // still planned after the whole wake
        const dropped = a.removed.length ? `Jira dropped ${a.removed.join(", ")} from fixVersions. ` : "";
        if (added.length || dropped) {
          const now = [...planned.keys()];
          yield* deliver(
            `heads-up-${i}-${k}`,
            added.length
              ? `${label(p)}: ${dropped}Jira plans ${added.join(", ")} (fixVersions). That is not a release yet; waiting until ${p.repo} publishes it.`
              : `${label(p)}: ${dropped}${now.length ? `Still waiting for ${now.join(", ")}.` : "Nothing is planned now; still waiting for Jira to plan a version."}`,
          );
        }
      }
      if (found) break;
    }
    if (!found) {
      for (const [version, e] of justPlanned) {
        const check = yield* evidence(`planned-${i}-${version}`, step(`planned-${i}-${version}`, { reconnect: releaseRead, returns: Published }, publishedFor(p.repo!, version)));
        if (check?.published && check.tag) {
          found = { version: check.tag, link: e.link ?? null, event: `${e.type} #${e.number}: ${e.summary ?? ""}; ${p.repo} has it as a ${check.via} (${check.tag}). The version is published; without a sha its contents are not checked for the fix`, at: e.occurredAt ?? "", real: planned.get(version) === true };
          break;
        }
      }
    }
    if (found) yield* situation("working", "Recording the release");
    if (t.ack) {
      yield* acknowledge(String(i), current, p.until,
        step(`ack-${i}`, { reconnect: true, returns: Schema.Void, retry: RETRY }, ack(wakeIn.subscription, t.through)), monitorNote);
    }
    if (t.advance) handled.set(wakeIn.subscription, t.through);
    if (cutoff && !found) {
      yield* situation("done", ENDED_WITH_GAP);
      return yield* stop("until passed without a release");
    }
  }
  if (!found) {
    yield* monitorNote("limit-note", `Stopped waiting for ${label(p)}: this watch reached its wake limit (${MAX_WAKES} waits) without a release. Start a new watch if it is still needed.`);
    yield* situation("done", "Watch limit reached, no release found");
    return yield* stop("wake limit");
  }

  const record: Found = found;
  yield* situation("working", "Recording the release");
  yield* step("record", { returns: Schema.Void }, Effect.suspend(() => foundEntry(run.id).set(record)));
  const news = `${label(p)} shipped in ${record.version}${record.link ? ` (${record.link})` : ""}. Event: ${record.event}${record.at ? ` at ${record.at}` : ""}.\nWhy this was watched: ${p.intent}`;
  yield* workflowNote({ workflow: NAME, runId: run.id, step: "release", thread: owner }, news.slice(0, 3500), "done");
  if (p.then) {
    // Limit each note's serialized size without dropping any of the manual brief.
    const brief = Array.from(p.then.brief);
    for (let offset = 0; offset < Math.max(brief.length, 1); offset += 1000) {
      const part = offset === 0 ? "" : ` continued (${offset / 1000 + 1})`;
      const slug = offset === 0 ? "release-follow-up" : `release-follow-up-${offset / 1000 + 1}`;
      yield* workflowNote({ workflow: NAME, runId: run.id, step: slug, thread: owner },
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

export const awaitReleaseV10 = workflow(NAME, { version: 10, payload: Payload, onEnd }, body);
