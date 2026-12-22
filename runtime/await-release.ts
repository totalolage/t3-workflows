import { disconnected, retryDelay } from "./lib/reconnect-v1.ts";
// Release evidence, uncertainty and manual follow-ups are journaled notes.
import { safeRuntime } from "./lib/runtime-v1.ts";
import { note as workflowNote } from "./lib/report1.ts";
// Wait for a release that carries a fix, record which version carries it, then hand off and end.
// kind "jira": Exangelos jira release.found (needs repo + sha), or fixVersions changes when no sha is given.
// kind "repo": Exangelos github-repo tag.created / release.published matching `pattern`; with `sha`, a matching tag
// counts only when it contains that commit. workflow.started on `workflows` is passed on as an early heads-up.
// Start with key `release/<jira or repo>/<sha or pattern>/`.
import { acceptsWake, segmentAtCutoff } from "./lib/v2h-pure.ts";
import { acknowledge, checkBacklog, persistBatch, releaseEvidence } from "./lib/pending-v1.ts";
import { ack, cancelOwn, xng, exec, GH, subscribe, Sub, upkeep, Wake, type WakeEvent } from "./lib/exangelos.ts";

const { workflow, step, wait, title, tags, stop, store } = safeRuntime(T3);

const RETRY = { times: 4, schedule: Schedule.exponential("10 seconds") };
const NAME = "await-release";
const MAX_WAKES = 2000;

const Payload = Schema.Struct({
  kind: Schema.Literals(["jira", "repo"]),
  jira: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String), // owner/repo
  pattern: Schema.optional(Schema.String), // tag/release glob, e.g. "v11.7?.?"
  sha: Schema.optional(Schema.String), // the fix commit
  workflows: Schema.optional(Schema.Array(Schema.String)), // release workflow files for an early workflow.started
  intent: Schema.String,
  until: Schema.optional(Schema.String),
  then: Schema.optional(
    Schema.Struct({
      ownerThread: Schema.optional(Schema.String),
      brief: Schema.String,
      project: Schema.optional(Schema.String), // legacy handoff option; accepted for replay
      baseRef: Schema.optional(Schema.String), // worktree base, default origin/main
    }),
  ),
  replaces: Schema.optional(Schema.Array(Schema.String)),
});
type Payload = typeof Payload.Type;

const Found = Schema.Struct({ version: Schema.String, link: Schema.NullOr(Schema.String), event: Schema.String, at: Schema.String });
const Verdict = Schema.Struct({ carries: Schema.Boolean, detail: Schema.String });

const label = (p: Payload) => (p.kind === "jira" ? `${p.jira}${p.sha ? ` fix ${p.sha.slice(0, 10)}` : ""}` : `${p.repo} ${p.pattern ?? ""}${p.sha ? ` with ${p.sha.slice(0, 10)}` : ""}`);
const foundEntry = (runId: string) => store.entry(`${NAME}/found/${runId}`, Found);

const subscription = (p: Payload): { connector: string; args: string[] } => {
  if (p.kind === "jira") {
    if (!p.jira) throw new Error("kind jira needs `jira`");
    if (p.sha) {
      if (!p.repo) throw new Error("kind jira with sha needs `repo`");
      return { connector: "jira", args: [p.jira, `githubRepo=${p.repo}`, `sha=${p.sha}`, "--types", "release.found,github.unavailable"] };
    }
    return { connector: "jira", args: [p.jira, `fields=["fixVersions"]`, "--types", "field.changed"] };
  }
  if (!p.repo || !p.pattern) throw new Error("kind repo needs `repo` and `pattern`");
  const types = ["tag.created", "release.published", ...(p.workflows?.length ? ["workflow.started"] : [])];
  return {
    connector: "github-repo",
    args: [p.repo, `tags=${JSON.stringify([p.pattern])}`, `releases=${JSON.stringify([p.pattern])}`, ...(p.workflows?.length ? [`workflows=${JSON.stringify(p.workflows)}`] : []), "--types", types.join(",")],
  };
};

const pl = (e: WakeEvent) => (e.payload ?? {}) as Record<string, any>;
const versionOf = (e: WakeEvent): string | null => {
  const x = pl(e);
  if (e.type === "field.changed") return (x.toString ?? x.to ?? null) || null;
  return x.release?.tagName ?? x.release?.tag ?? x.release?.name ?? x.tagName ?? x.tag ?? x.name ?? x.version ?? null;
};

// Does tag `ref` contain `sha`? identical/behind means the sha is an ancestor of (or equal to) the tag.
const contains = (repo: string, ref: string, sha: string) =>
  Effect.map(exec(GH, ["api", `repos/${repo}/compare/${encodeURIComponent(ref)}...${sha}`, "--jq", ".status"]), (out) => {
    const status = out.trim();
    return { carries: status === "identical" || status === "behind", detail: `compare ${ref}...${sha.slice(0, 10)}: ${status}` };
  });

const retire = (ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => Effect.orElseSucceed(Effect.map(xng(["cancel", id]), () => `${id} cancelled`), () => `${id} not cancelled`));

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
  const spec = yield* step("spec", { returns: Schema.Struct({ connector: Schema.String, args: Schema.Array(Schema.String) }) }, Effect.try(() => subscription(p)));
  const sub = yield* step(
    "subscribe",
    { reconnect: setupRead, returns: Sub, retry: RETRY },
    subscribe({ runId: run.id, workflow: NAME, channel, connector: spec.connector, args: [...spec.args], intent: `${p.intent} (workflow ${NAME})`, until: p.until, similarOk: p.replaces ? [...p.replaces] : undefined }),
  );

  yield* workflowNote({ workflow: NAME, runId: run.id, step: "announce", thread: p.then?.ownerThread }, `Monitoring with Exangelos ${sub.id}.`);

  watched = sub.id;
  const monitorNote = (step: string, text: string) =>
    workflowNote({ workflow: NAME, runId: run.id, step, thread: p.then?.ownerThread }, text, "warn");
  const handled = new Map<string, number>();
  let found: typeof Found.Type | null = null;
  let heads = 0;
  let real = false;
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
    const interval = failures ? retryDelay(failures) : 12 * 3_600_000;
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
      continue;
    }
    const evidence = releaseEvidence(p.until, sub.id, monitorNote);
    if (!acceptsWake(woke.value, sub.id, spec.connector) || woke.value.source !== "exangelos") continue;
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
    const { fresh, through } = t;
    for (const [k, e] of fresh.entries()) {
      const v = versionOf(e);
      if (e.type === "workflow.started" || e.type === "github.unavailable") {
        heads++;
        if (heads <= 5) {
          yield* workflowNote({ workflow: NAME, runId: run.id, step: `heads-up-${i}-${k}`, thread: p.then?.ownerThread }, `[${NAME} ${run.id}] ${label(p)}: ${e.summary ?? e.type}${e.link ? ` (${e.link})` : ""}. Still waiting for the release; no action needed yet.`);
        }
        continue;
      }
      if (!v) continue;
      if (p.kind === "repo" && e.type !== "tag.created" && e.type !== "release.published") continue;
      if (p.kind === "jira" && (!p.sha || e.type !== "release.found")) {
        yield* workflowNote({ workflow: NAME, runId: run.id, step: `plan-${i}-${k}`, thread: p.then?.ownerThread },
          `Jira version plan for ${label(p)}: ${v}. Check the published reference for release evidence.`);
        continue;
      }
      if (p.kind === "repo" && p.sha) {
        const verdict = yield* evidence(`contains-${i}-${k}`, step(`contains-${i}-${k}`, { reconnect: releaseRead, returns: Verdict }, contains(p.repo!, v, p.sha)));
        if (!verdict?.carries) continue;
      }
      found = { version: v, link: e.link ?? null, event: `${e.type} #${e.number}: ${e.summary ?? ""}`, at: e.occurredAt ?? "" };
      real = t.real;
      break;
    }
    if (t.ack) {
      yield* acknowledge(String(i), sub.id, p.until,
        step(`ack-${i}`, { reconnect: true, returns: Schema.Void, retry: RETRY }, ack(woke.value.subscription, through)), monitorNote);
      handled.set(woke.value.subscription, through);
    }
    if (gap && !found) return yield* stop("until passed without a release");
  }
  if (!found) return yield* stop("wake limit");

  const record = found;
  yield* step("record", { returns: Schema.Void }, foundEntry(run.id).set(record));
  const news = `[${NAME} ${run.id}] ${label(p)} shipped in ${record.version}${record.link ? ` (${record.link})` : ""}. Event: ${record.event}${record.at ? ` at ${record.at}` : ""}.\nWhy this was watched: ${p.intent}`;
  yield* workflowNote({ workflow: NAME, runId: run.id, step: "release", thread: p.then?.ownerThread }, news.slice(0, 3500), "done");
  if (p.then) {
    // Limit each note's serialized size without dropping any of the manual brief.
    const brief = Array.from(p.then.brief);
    for (let offset = 0; offset < Math.max(brief.length, 1); offset += 1000) {
      const part = offset === 0 ? "" : ` continued (${offset / 1000 + 1})`;
      const slug = offset === 0 ? "release-follow-up" : `release-follow-up-${offset / 1000 + 1}`;
      yield* workflowNote({ workflow: NAME, runId: run.id, step: slug, thread: p.then.ownerThread },
        `Manual follow-up for ${label(p).slice(0, 200)} ${record.version.slice(0, 100)}${part}\n\n${brief.slice(offset, offset + 1000).join("")}`);
    }
  }
  if (p.then?.ownerThread && p.replaces?.length && real) {
    yield* step("retire-legacy", { returns: Schema.Array(Schema.String) }, retire(p.replaces));
  }
  return record;
});

export const awaitRelease = workflow(NAME, { version: 1, payload: Payload, onEnd }, body);
