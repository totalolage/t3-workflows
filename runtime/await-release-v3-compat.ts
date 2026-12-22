import { disconnected, retryDelay } from "./lib/reconnect-v1.ts";
// Release evidence, uncertainty and manual follow-ups are journaled notes.
import { safeRuntime } from "./lib/runtime-v1.ts";
import { note as workflowNote } from "./lib/report1.ts";
// await-release, version 2. Version 1 stays in await-release.ts exactly as it was (the pilot run on version 1 keeps
// replaying); when no v1 run is left unfinished, delete that file.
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
import { ack, cancelOwn, upkeep, Wake, type WakeEvent } from "./lib/exangelos.ts";
import { subscribeV2, Sub2, retireLegacyOrFail, Retired, containsFix, refExists, publishedFor, Published } from "./lib/v2g-xng.ts";
import { acceptsWake, segmentAtCutoff } from "./lib/v2h-pure.ts";
import { acknowledge, checkBacklog, persistBatch, releaseEvidence } from "./lib/pending-v1.ts";
import { classify, planSubscription } from "./lib/v2g-release.ts";

const { workflow, step, wait, title, tags, stop, skip, store } = safeRuntime(T3);

const RETRY = { times: 4, schedule: Schedule.exponential("10 seconds") };
const NAME = "await-release";
const MAX_WAKES = 2000;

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
      project: Schema.optional(Schema.String), // legacy metadata for the manual handoff
      baseRef: Schema.optional(Schema.String), // worktree base, default origin/main
    }),
  ),
  replaces: Schema.optional(Schema.Array(Schema.String)),
});
type Payload = typeof Payload.Type;

const Found = Schema.Struct({ version: Schema.String, link: Schema.NullOr(Schema.String), event: Schema.String, at: Schema.String, real: Schema.Boolean });
type Found = typeof Found.Type;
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
  let watched: string | undefined;
  // Setup cannot proceed without a subscription. Later read timeouts
  // leave the channel available for dated events already delivered.
  const releaseRead = { until: p.until, returnNullOnDeadline: true };
  const setupRead = { until: p.until, onDeadline: (step: string) =>
    workflowNote({ workflow: NAME, runId: run.id, step: "offline-deadline", thread: p.then?.ownerThread },
      "Coverage gap for " + label(p) + (watched ? " on " + watched : "") + " during " + step +
      ". The connection did not recover before the deadline. Check the release source for missed events.", "warn") };
  const channel = `wake-${run.id}`;
  const spec = yield* step("spec", { returns: Spec }, specOf(p));
  const sub = yield* step(
    "subscribe",
    { reconnect: setupRead, returns: Sub2, retry: RETRY },
    subscribeV2({ runId: run.id, workflow: NAME, channel, connector: spec.connector, args: [...spec.args], intent: `${p.intent} (workflow ${NAME})`, until: p.until, similarOk: p.replaces ? [...p.replaces] : undefined }),
  );
  if (sub.duplicateOf) return yield* skip(`run ${sub.duplicateOf} already waits for ${label(p)}`);
  const owner = spec.ownerThread;
  const deliver = (name: string, text: string) =>
    workflowNote({ thread: owner, workflow: NAME, runId: run.id, step: name }, text.slice(0, 3500), name.startsWith("cancelled-") ? "warn" : "info");
  const monitorNote = (name: string, text: string) =>
    workflowNote({ workflow: NAME, runId: run.id, step: name, thread: owner }, text, "warn");

  yield* workflowNote({ workflow: NAME, runId: run.id, step: "announce", thread: owner },
    `Now waiting for ${label(p)} to ship (Exangelos ${sub.id}). Release evidence will appear in the workflow journal.`,
  );

  watched = sub.id;
  const handled = new Map<string, number>();
  const planned = new Map<string, boolean>(); // jira without sha: version a fixVersions change named -> a real event named it
  let found: Found | null = null;
  let heads = 0;
  let failures = 0;
  let quiet = 0;
  for (let i = 1; i - quiet <= MAX_WAKES && !found; i++) {
    // A disconnected upkeep must not strand the durable release channel.
    const health = yield* step.try(`upkeep-${i}`, { returns: Schema.String, retry: RETRY }, upkeep(sub.id, p.until));
    if (health.outcome !== "done") {
      if (!failures) yield* monitorNote("upkeep-gap-" + i, "Coverage gap on " + sub.id +
        ". Subscription checks failed. Check for releases during this interval.");
      if (!disconnected(health.reason)) return yield* stop("upkeep failed after retries");
      failures++;
    } else failures = 0;
    const evidence = releaseEvidence(p.until, sub.id, monitorNote);
    const polling = planned.size > 0 && !!p.repo;
    const interval = failures ? retryDelay(failures) : polling ? 3_600_000 : 12 * 3_600_000;
    const remaining = p.until ? yield* step(`remaining-${i}`, { returns: Schema.Number },
      Effect.sync(() => Date.parse(p.until!) - Date.now())) : interval;
    const woke = yield* wait(`wake-${i}`, { channel, returns: Wake,
      timeout: remaining <= 0 ? "1 second" : Duration.millis(Math.min(remaining, interval)) });
    if (Option.isNone(woke)) {
      if (remaining <= 0) {
        yield* checkBacklog(sub.id, monitorNote);
        return yield* stop("until passed without a release");
      }
      if (failures) { quiet++; continue; }
      const past = yield* step(`until-${i}`, { returns: Schema.Boolean }, Effect.sync(() => !!p.until && Date.now() >= Date.parse(p.until)));
      if (past) continue;
      if (polling) {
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
      }
      continue;
    }
    if (!acceptsWake(woke.value, sub.id, spec.connector, sub.subject)) continue;
    const late = p.until && (yield* step(`late-${i}`, { returns: Schema.Boolean },
      Effect.sync(() => Date.now() >= Date.parse(p.until!))));
    const { part: t, gap } = segmentAtCutoff(handled, woke.value, late ? p.until : undefined);
    // Process the confirmed prefix, but never advance past its first gap.
    if (gap) yield* monitorNote("cutoff-gap-" + i, gap);
    if (!t) {
      if (gap) return yield* stop("until passed without a release");
      continue;
    }
    if (t.ack) yield* persistBatch("release-" + i, sub.id, t.through, t.fresh);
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
    if (t.ack) {
      yield* acknowledge(String(i), sub.id, p.until,
        step(`ack-${i}`, { reconnect: true, returns: Schema.Void, retry: RETRY }, ack(woke.value.subscription, t.through)), monitorNote);
    }
    if (t.advance) handled.set(woke.value.subscription, t.through);
    if (gap && !found) return yield* stop("until passed without a release");
  }
  if (!found) {
    yield* monitorNote("limit-note", `Stopped waiting for ${label(p)}: this watch reached its wake limit (${MAX_WAKES} waits) without a release. Start a new watch if it is still needed.`);
    return yield* stop("wake limit");
  }

  const record: Found = found;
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
  return record;
});

export const awaitReleaseV2 = workflow(NAME, { version: 3, payload: Payload, onEnd }, body);
