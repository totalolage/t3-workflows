// Waits until a pull request that somebody else owns is merged or closed. For await-release, which then follows the merge commit.
// It only reads GitHub. The github-pr subscription is the signal to look, never the proof: its selector takes no event, so checks,
// comments, reviews and pushes neither wake the run nor fill a backlog, and the connector ends it when the pull request does. Code also
// reads the pull request once an hour, so a lost signal costs an hour and not the watch.
// A read that failed says nothing: the pull request then counts as neither merged, closed nor open.
import { retryDelay } from "./reconnect-v1.ts";
import { exec, GH, listSubs } from "./exangelos.ts";
import { containsFix, subscribeV2, Sub2 } from "./v2g-xng.ts";
import { guardSubscribe, readLifecycle, recordCancel, upkeepRelease } from "./ml2-xng.ts";
import { actionBy, isCancelled, isHeld, stopWho, whoText } from "./ml2-pure.ts";

const MINUTE = 60_000, HOUR = 3_600_000;
// People close and reopen a pull request to start its checks again.
export const REOPEN = 10 * MINUTE;
// How long GitHub can stay unreadable before the owner hears of it, once.
export const TROUBLE = 24 * HOUR;
const RETRY = { times: 4, schedule: Schedule.exponential("10 seconds") };
const MAX_WAKES = 2000, SUBSCRIPTIONS = 5;
const SHA = /^[0-9a-f]{40}$/;

export const Pull = Schema.Struct({
  state: Schema.Literals(["open", "closed", "merged", "missing"]),
  url: Schema.String,
  commit: Schema.NullOr(Schema.String), // the merge commit. After a squash or a rebase it is not the head of the pull request
  base: Schema.String,
  into: Schema.NullOr(Schema.String), // the pull request whose branch it was merged into
  closedAt: Schema.NullOr(Schema.String),
  mergedAt: Schema.NullOr(Schema.String),
});
export type Pull = typeof Pull.Type;
const Health = Schema.Struct({ id: Schema.String, action: Schema.String, remaining: Schema.Number });

export const pullArgs = (repo: string, pr: number) => [`${repo}#${pr}`, "wakeOnCheckPass=(?!)", "--types", "check.passed"];
export const pullUrl = (repo: string, pr: number) => `https://github.com/${repo}/pull/${pr}`;
export const pullProblem = (p: { kind: string; repo?: string; pr?: number; sha?: string; jira?: string }) =>
  p.kind !== "repo" ? "pr needs kind repo"
  : !p.repo || !/^[\w.-]+\/[\w.-]+$/.test(p.repo) ? "pr needs `repo` as owner/name"
  : !Number.isSafeInteger(p.pr) || p.pr! < 1 ? "pr must be the number of a pull request"
  : p.sha || p.jira ? "give either pr or the commit, not both" : null;

const ONE = "query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { defaultBranchRef { name } pullRequest(number: $n) { url state closedAt mergedAt baseRefName mergeCommit { oid } } } }";
const FROM = "query($o: String!, $r: String!, $h: String!) { repository(owner: $o, name: $r) { pullRequests(headRefName: $h, states: [OPEN, MERGED], first: 50, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { url state mergedAt isCrossRepository } } } }";
const bad = (why: string) => Effect.fail(new Error(why));
const ask = (repo: string, query: string, more: string[]) => Effect.gen(function* () {
  const [o, r] = repo.split("/");
  const out = yield* exec(GH, ["api", "graphql", "-f", "query=" + query, "-f", "o=" + o, "-f", "r=" + r, ...more]);
  return yield* Effect.try({ try: () => JSON.parse(out)?.data?.repository, catch: (e) => e as Error });
});

export const readPull = (repo: string, pr: number) => Effect.gen(function* () {
  const none = { url: pullUrl(repo, pr), commit: null, base: "", into: null, closedAt: null, mergedAt: null };
  const seen = yield* Effect.catch(ask(repo, ONE, ["-F", "n=" + pr]), (e: Error) =>
    /Could not resolve to a (?:PullRequest|Repository)\b/.test(String(e.message)) ? Effect.succeed("missing") : Effect.fail(e));
  if (seen === "missing") return { ...none, state: "missing" } as Pull;
  const x = seen?.pullRequest, main = seen?.defaultBranchRef?.name;
  if (typeof x?.url !== "string" || typeof x.baseRefName !== "string") return yield* bad("GitHub sent no pull request");
  const now = { ...none, url: x.url, base: x.baseRefName };
  if (x.state === "OPEN") return { ...now, state: "open" } as Pull;
  if (x.state === "CLOSED") return Number.isFinite(Date.parse(x.closedAt)) ? { ...now, state: "closed", closedAt: x.closedAt } as Pull : yield* bad("GitHub did not say when the pull request was closed");
  const commit = x.mergeCommit?.oid;
  if (x.state !== "MERGED" || !SHA.test(commit) || !main) return yield* bad("GitHub did not name the merge commit");
  if (!Number.isFinite(Date.parse(x.mergedAt))) return yield* bad("GitHub did not say when the pull request was merged");
  const merged = { ...now, state: "merged", commit, mergedAt: x.mergedAt } as Pull;
  if (x.baseRefName === main || (yield* containsFix(repo, main, commit)).carries) return merged;
  // Merged into another branch. A release branch gets tags of its own. The branch of another pull request does not, and the commit is
  // gone when that one is squashed. A branch name can be used again, so an old merged one doesn't count.
  const nodes = (yield* ask(repo, FROM, ["-f", "h=" + x.baseRefName]))?.pullRequests?.nodes;
  if (!Array.isArray(nodes)) return yield* bad(`The pull requests from ${x.baseRefName} could not be read`);
  const own = nodes.filter((n: any) => n.isCrossRepository === false && n.url !== x.url);
  const next = own.find((n: any) => n.state === "OPEN") ?? own.find((n: any) => n.state === "MERGED" && Date.parse(n.mergedAt) >= Date.parse(x.mergedAt));
  return { ...merged, into: next ? String(next.url) : null };
});

// The connector's own ending is no fault. upkeepRelease would take "The pull request was closed" for a closed connection and subscribe
// again at once.
const ENDED = "ended";
const upkeep = (o: Parameters<typeof upkeepRelease>[0]) => Effect.gen(function* () {
  const { row } = yield* readLifecycle(o.id);
  if (row?.state?._tag === "Ended" && /^The pull request was (?:merged|closed)$/.test(String(row.state.reason?.reason))) return { id: o.id, action: ENDED, remaining: 0 };
  return yield* upkeepRelease(o);
});

// The watch after a reopen. When its step runs again, it finds the one it made, also one that has ended by then.
const subscribeAgain = (o: Parameters<typeof subscribeV2>[0], n: number) => Effect.gen(function* () {
  const marker = `[watch ${n} for ${o.runId}]`;
  const row = (yield* listSubs).find((s) => s.connector === o.connector && String(s.intent ?? "").includes(marker));
  if (row) return { id: String(row.id), created: false, subject: String(row.subject), duplicateOf: null };
  return yield* subscribeV2({ ...o, intent: `${o.intent} ${marker}` });
});

// Every ending without a merge goes through `end`, which tells the owner once and stops the run.
type Report = {
  step: any; wait: any; stop: any;
  status: (state: "waiting" | "working" | "blocked" | "done", now: string) => any;
  title: (text: string) => any;
  note: (name: string, headline: string, text: string) => any;
  trouble: (text: string) => any;
  end: (slug: string, headline: string, detail: string, now: string, reason: string) => any;
};
type Follow = { workflow: string; runId: string; channel: string; repo: string; pr: number; intent: string; until?: string; setup: any };

export const followPull = (o: Follow, r: Report) => Effect.gen(function* () {
  const { step } = r, name = `${o.repo}#${o.pr}`;
  const options = { runId: o.runId, workflow: o.workflow, channel: o.channel, connector: "github-pr", args: pullArgs(o.repo, o.pr), intent: o.intent, until: o.until };
  const sub = yield* step("pr-subscribe", { reconnect: o.setup, returns: Sub2, retry: RETRY },
    guardSubscribe({ workflow: o.workflow, runId: o.runId, connector: "github-pr" }, subscribeV2(options)));
  const until = o.until ? Date.parse(o.until) : Infinity;
  let current: string = sub.id, made = 1, recoveries = 0, quiet = 0, fails = 0, since = 0, told = false, read = false, holding = false;
  const closed = (pull: Pull) => r.end("pr-closed", `Closed without merging: ${name}`,
    `${pull.url} was closed without a merge, so its change is in no release. This watch has ended. If somebody opens it again, start a new watch.`,
    "Pull request closed without merging", "pull request closed without merging");

  for (let i = 1; i - quiet <= MAX_WAKES; i++) {
    const health = yield* step.try(`pr-upkeep-${i}`, { reconnect: false, returns: Health, retry: RETRY },
      upkeep({ ...options, iteration: i, id: current, subject: sub.subject, exhausted: recoveries >= 3 }));
    const action: string = health.outcome === "done" ? health.value.action : "unknown";
    if (health.outcome === "done" && health.value.id !== current) { current = health.value.id; recoveries++; }
    else if (action === "active") recoveries = 0;
    if (isCancelled(action)) {
      const by = actionBy(action);
      yield* step(`pr-record-cancel-${i}`, { returns: Schema.Void }, recordCancel(o.workflow, o.runId, { connector: "github-pr", subject: sub.subject, subscription: current, by }));
      yield* r.title(`Cancelled: ${name}`);
      yield* r.status("done", "Pull request watch cancelled");
      yield* r.note(`pr-cancelled-${i}`, `Pull request watch cancelled: ${name}`, `Exangelos subscription ${current} was cancelled by ${whoText(by)}. This watch will not subscribe again. To wait again, start a new watch.`);
      return yield* r.stop(`cancelled: Exangelos subscription ${current} was cancelled by ${stopWho(by)}`);
    }
    // Somebody paused the watch, so nothing is read either until it is resumed.
    const held = isHeld(action);
    if (held !== holding) yield* r.title(held ? `Paused by ${actionBy(action) === "human" ? "you" : "a session"}: ${name}` : `Waiting for the merge: ${name}`);
    holding = held;

    const got = held ? null : yield* step.try(`pr-read-${i}`, { reconnect: false, returns: Pull, retry: RETRY }, Effect.suspend(() => readPull(o.repo, o.pr)));
    const now = yield* step(`pr-clock-${i}`, { returns: Schema.Number }, Effect.sync(() => Date.now()));
    const left = until - now;
    // One that cannot be found at the start is a wrong number or a repository this account can't see. Later it is a failed read.
    const pull: Pull | null = got?.outcome === "done" && (got.value.state !== "missing" || !read) ? got.value : null;
    if (pull?.state === "missing") {
      return yield* r.end("pr-missing", `Pull request not found: ${name}`, `GitHub shows no such pull request to this account. Nobody watches it. Check the number and the access to ${o.repo}, then start a new watch.`,
        "Pull request not found", "pull request not found");
    }
    let interval = HOUR;
    if (pull) {
      read = true;
      if (pull.state === "merged" && Date.parse(pull.mergedAt!) > until) {
        return yield* r.end("pr-deadline", `Not merged by the deadline: ${name}`, `${pull.url} was merged as ${pull.commit}, but only after the deadline. Nobody looked for a release with it.`,
          "Watch period ended, merged later", "until passed without a merge");
      }
      if (pull.state === "merged") return pull;
      if (told) yield* r.note(`pr-readable-${i}`, `GitHub can be read again: ${name}`, "The watch goes on as before.");
      fails = 0; since = 0; told = false;
      if (pull.state === "closed") {
        const rest = Date.parse(pull.closedAt!) + REOPEN - now;
        if (rest <= 0 || left <= 0) return yield* closed(pull);
        interval = rest;
      } else if (action === ENDED && made < SUBSCRIPTIONS && left > 0) {
        // It was closed and opened again. The old subscription ended with the closing.
        const next = yield* step.try(`pr-subscribe-${i}`, { reconnect: false, returns: Sub2, retry: RETRY }, subscribeAgain(options, ++made));
        if (next.outcome === "done") current = next.value.id;
      }
    } else if (!held) {
      fails++;
      since ||= now;
      interval = retryDelay(fails);
      if (now - since >= TROUBLE && !told) {
        told = true;
        yield* r.trouble(`${pullUrl(o.repo, o.pr)} could not be read for a day. Nobody knows whether it was merged or closed meanwhile. This watch goes on trying.`);
      }
    }
    if (left <= 0) {
      return yield* (held ? r.end("pr-deadline", `Watch ended while paused: ${name}`, "The deadline passed while the watch was paused. The pull request was not read during the pause.", "Watch period ended while paused", "until passed while paused")
        : pull ? r.end("pr-deadline", `Not merged by the deadline: ${name}`, `${pull.url} is still open. This watch has ended.`, "Watch period ended, not merged", "until passed without a merge")
        : r.end("pr-deadline", `Watch ended, merge unknown: ${name}`, `${pullUrl(o.repo, o.pr)} could not be read at the deadline. It may be merged or closed. Check it yourself.`, "Watch period ended, merge unknown", "until passed and the pull request could not be read"));
    }
    yield* r.status("waiting", held ? "Pull request watch paused" : !pull ? "Waiting for GitHub access to recover" : pull.state === "closed" ? "Closed. Checking whether it is reopened" : "Waiting for the pull request to merge");
    // What the signal says doesn't matter: the next round reads the pull request itself.
    const woke = yield* r.wait(`pr-wake-${i}`, { channel: o.channel, returns: Schema.Unknown, timeout: Duration.millis(Math.max(1000, Math.min(interval, left))) });
    if (Option.isNone(woke) && i % 12 !== 0) quiet++;
  }
  return yield* r.end("pr-limit", `Watch limit reached: ${name}`, "This watch reached its limit of waits before the pull request was merged. Start a new watch if it is still needed.", "Watch limit reached", "wake limit");
});
