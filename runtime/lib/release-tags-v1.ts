// Which tag of a repository already contains a commit. For repositories that publish no GitHub releases, and for those with more
// matching tags than the github-repo connector can list. Also which runs for a commit failed. Everything here only reads, inside a step.
import { exec, GH, xng } from "./exangelos.ts";
import { globMatches, publishFailed, sameKind } from "./v2g-release.ts";

// `tag`: the oldest matching tag with the commit. `limit`: what could not be checked. Without a tag, a limit never means "not released".
export const TagLook = Schema.Struct({ tag: Schema.NullOr(Schema.String), limit: Schema.NullOr(Schema.String) });

const PAGES = 10, MOST = 100, BATCH = 25, DAY = 86_400_000;
const NAMES = `query($o: String!, $r: String!, $s: String!, $after: String) { repository(owner: $o, name: $r) { object(expression: $s) { ... on Commit { oid committedDate } }
  refs(refPrefix: "refs/tags/", first: 100, after: $after, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) { pageInfo { hasNextPage endCursor }
    nodes { name target { ... on Commit { committedDate } ... on Tag { tagger { date } target { ... on Commit { committedDate } } } } } } } }`;
const compareQuery = (n: number) => {
  const at = Array.from({ length: n }, (_, i) => i);
  return `query($o: String!, $r: String!, $s: String!, ${at.map((i) => `$t${i}: String!`).join(", ")}) { repository(owner: $o, name: $r) { ${
    at.map((i) => `t${i}: ref(qualifiedName: $t${i}) { compare(headRef: $s) { status } }`).join(" ")} } }`;
};
const bad = (what: string) => Effect.fail(new Error(what));

const ask = (repo: string, query: string, vars: Record<string, string>) => Effect.gen(function* () {
  const [o, r] = repo.split("/");
  const out = yield* exec(GH, ["api", "graphql", "-f", "query=" + query, ...Object.entries({ o, r, ...vars }).flatMap(([k, v]) => ["-f", `${k}=${v}`])]);
  const answer = yield* Effect.try({ try: () => JSON.parse(out)?.data?.repository, catch: (e) => e as Error });
  return answer ?? (yield* bad(`GitHub sent no data about ${repo}`));
});

// A tag that contains the commit points to it or to a later one. So the listing, newest commit first, ends a day before the commit:
// clocks differ. The pattern comes before the cut, because a repository can tag many packages.
// `except`: tags that were looked at already.
export const tagWith = (repo: string, sha: string, pattern = "*", except: ReadonlySet<string> = new Set()) => Effect.gen(function* () {
  const names: string[] = [];
  let after = "", oid = "", floor = 0, more = true, ended = false;
  for (let page = 0; more && page < PAGES; page++) {
    const seen = yield* ask(repo, NAMES, { s: sha, ...(after ? { after } : {}) });
    oid = String(seen.object?.oid ?? "");
    floor = Date.parse(seen.object?.committedDate) - DAY;
    if (!/^[0-9a-f]{40}$/.test(oid) || !Number.isFinite(floor)) return yield* bad(`The commit could not be read in ${repo}`);
    if (!Array.isArray(seen.refs?.nodes) || typeof seen.refs.pageInfo?.hasNextPage !== "boolean") return yield* bad(`The tags of ${repo} could not be read`);
    // GitHub orders an annotated tag by the time of tagging, which can be years after its commit, and is not exact within one push.
    // Clocks can be wrong too. So a date rules out no tag that was listed: only a whole page of older ones ends the listing.
    let dated = 0, old = 0;
    for (const node of seen.refs.nodes) {
      const at = Date.parse(node?.target?.tagger?.date ?? node?.target?.committedDate ?? node?.target?.target?.committedDate);
      if (Number.isFinite(at)) dated++;
      if (at < floor) old++;
      if (typeof node?.name === "string" && globMatches(pattern, node.name)) names.push(node.name);
    }
    after = String(seen.refs.pageInfo.endCursor ?? "");
    more = seen.refs.pageInfo.hasNextPage;
    ended = more && dated > 0 && old === dated;
    if (ended) break;
    if (more && !after) return yield* bad(`The tags of ${repo} could not be read`);
  }
  const limit = [
    more && !ended && `Only the newest ${PAGES * 100} tags of ${repo} could be listed. An older one may already have the fix.`,
    names.length > MOST && `Only the newest ${MOST} matching tags of ${repo} were checked. An older one may already have the fix.`,
    ended && `Not every tag of ${repo} from before ${new Date(floor).toISOString()} was checked.`,
  ].filter(Boolean).join(" ") || null;
  const oldestFirst = names.slice(0, MOST).reverse().filter((name) => !except.has(name));
  for (let i = 0; i < oldestFirst.length; i += BATCH) {
    const some = oldestFirst.slice(i, i + BATCH);
    const answer = yield* ask(repo, compareQuery(some.length), { s: oid, ...Object.fromEntries(some.map((name, n) => [`t${n}`, "refs/tags/" + name])) });
    for (const [n, name] of some.entries()) {
      const ref = answer[`t${n}`];
      if (ref === null) continue; // deleted meanwhile
      const status = ref?.compare?.status;
      if (!["IDENTICAL", "BEHIND", "AHEAD", "DIVERGED"].includes(status)) return yield* bad(`A tag of ${repo} could not be compared`);
      if (status === "IDENTICAL" || status === "BEHIND") return { tag: name, limit };
    }
  }
  return { tag: null as string | null, limit };
});

// The published GitHub releases, newest first: one page of them, or with `tag` as many as it takes to see one of its kind. `expected`: there is
// one, or there are more releases than were read, so nobody knows.
const RELEASE_PAGES = 10;
const releaseRows = (repo: string, size: number, page: number) => Effect.map(
  exec(GH, ["api", `repos/${repo}/releases?per_page=${size}${page > 1 ? `&page=${page}` : ""}`, "--jq", '.[] | if .draft then "~" else ([.tag_name, .html_url, .published_at] | @tsv) end']),
  (out: string) => out.split("\n").filter((l) => l !== ""));
export const releasesOf = (repo: string, tag?: string) => Effect.gen(function* () {
  // "~", which no tag can contain, stands for a draft, so that a full page is known as one.
  const all: Array<{ tag: string; link: string; at: string }> = [];
  let more = true, expected = false;
  for (let page = 1; more && !expected && page <= (tag ? RELEASE_PAGES : 1); page++) {
    const rows: string[] = yield* releaseRows(repo, 100, page);
    for (const [name, link, at] of rows.map((l) => l.split("\t"))) if (name !== "~") all.push({ tag: name, link: link ?? `https://github.com/${repo}/releases/tag/${encodeURIComponent(name)}`, at: at ?? "" });
    expected = !!tag && all.some((r) => sameKind(tag, r.tag));
    more = rows.length >= 100;
  }
  if (tag && more && !expected) more = (yield* releaseRows(repo, 1, RELEASE_PAGES * 100 + 1)).length > 0;
  return { all, expected: expected || more };
});

// A tag of a repository that gives its tags a GitHub release proves only that a release was begun.
// `expected`: this repository publishes releases for tags of this kind, or that could not be ruled out. `link`: the release this tag already
// has. One that did not come before `until` does not count.
export const TagRelease = Schema.Struct({ expected: Schema.Boolean, link: Schema.NullOr(Schema.String) });
export const inTime = (at: unknown, until?: string) => !until || Date.parse(String(at)) < Date.parse(until);
export const releaseOfTag = (repo: string, tag: string, until?: string) => Effect.gen(function* () {
  const { expected } = yield* releasesOf(repo, tag);
  if (!expected) return { expected, link: null };
  const { own } = yield* ask(repo, `query($o: String!, $r: String!, $t: String!) { repository(owner: $o, name: $r) { own: release(tagName: $t) { isDraft url publishedAt } } }`, { t: tag });
  if (own === undefined) return yield* bad(`The release of a tag of ${repo} could not be read`);
  return { expected, link: own && !own.isDraft && inTime(own.publishedAt, until) ? String(own.url) : null };
});

const RUNS = "{workflow_runs: [.workflow_runs[] | {id, name, run_attempt, run_number, conclusion, updated_at, html_url}]}";
const runsOf = (repo: string, workflow: string, commit: string) => Effect.gen(function* () {
  const runs: any[] = [];
  // GitHub lists at most 1,000 runs.
  for (let page = 1; page <= 10; page++) {
    const out = yield* exec(GH, ["api", `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=100&head_sha=${commit}${page > 1 ? `&page=${page}` : ""}`, "--jq", RUNS]);
    const some = yield* Effect.try({ try: () => JSON.parse(out)?.workflow_runs, catch: (e) => e as Error });
    if (!Array.isArray(some)) return yield* bad(`The workflow runs of ${repo} could not be read`);
    runs.push(...some);
    if (some.length < 100) return runs;
  }
  return yield* bad(`${repo} has more workflow runs than can be listed`);
});
// The full name of a commit, as the events and the runs give it.
const commitNamed = (repo: string, sha: string) => Effect.gen(function* () {
  const seen = yield* ask(repo, "query($o: String!, $r: String!, $s: String!) { repository(owner: $o, name: $r) { object(expression: $s) { ... on Commit { oid } } } }", { s: sha });
  const oid = String(seen.object?.oid ?? "");
  return /^[0-9a-f]{40}$/.test(oid) ? oid : yield* bad(`The commit could not be read in ${repo}`);
});

// The failed runs of these workflows for the commit, and in `made` the successful ones, which can have made up for a failure.
// The connector tells nothing about a run that was over before its first poll. Only the newest attempt of a run counts: whoever repeated an
// earlier one had seen it. With `until`, neither a failure nor a success after it counts.
export const FailedRun = Schema.Struct({ id: Schema.Number, attempt: Schema.Number, workflow: Schema.String, at: Schema.String, number: Schema.Number, name: Schema.String, conclusion: Schema.String, link: Schema.String });
export const FailedRuns = Schema.Struct({ commit: Schema.String, failed: Schema.Array(FailedRun), made: Schema.Array(Schema.Struct({ workflow: Schema.String, at: Schema.String })) });
export const failedRuns = (repo: string, sha: string, workflows: ReadonlyArray<string>, until?: string) => Effect.gen(function* () {
  const commit = /^[0-9a-f]{40}$/.test(sha) ? sha : yield* commitNamed(repo, sha);
  const runs: any[] = [];
  for (const workflow of workflows) {
    for (const run of yield* runsOf(repo, workflow, commit)) {
      if (inTime(run.updated_at, until)) runs.push({ ...run, ended: { workflow, at: String(run.updated_at) } });
    }
  }
  return {
    commit,
    made: runs.filter((run) => run.conclusion === "success").map((run) => run.ended),
    failed: runs.filter((run) => publishFailed(run.conclusion)).sort((a, b) => a.id - b.id)
      .map((run) => ({ ...run.ended, id: run.id, attempt: run.run_attempt ?? 1, number: run.run_number, name: String(run.name ?? run.ended.workflow), conclusion: String(run.conclusion), link: String(run.html_url) })),
  };
});

// The connector lists at most 1,000 refs, and GitHub narrows a pattern by its text anywhere in the name. It then fails every read with
// this reason until the patterns change. No other failure counts.
export const tooManyTags = (id: string) => Effect.gen(function* () {
  const raw = yield* xng(["show", id, "--json"]);
  const row = yield* Effect.try({ try: () => JSON.parse(raw)?.subscription, catch: (e) => e as Error });
  if (row?.id !== id) return yield* bad("Exangelos answered about another subscription");
  return /^More than \d+ tags of \S+ match "/.test(String(row.observation?.reason ?? ""));
});

// The same watch without its tags. A replacement needs the arguments of `subscribe`, the running one those of `update`.
export const withoutTags = (args: ReadonlyArray<string>) => {
  const at = args.indexOf("--types");
  const params = args.slice(1, at).filter((a) => !a.startsWith("tags="));
  const types = ["--types", args[at + 1].split(",").filter((t) => t !== "tag.created").join(",")];
  return { subscribe: [args[0], ...params, ...types], update: ["repository=" + args[0], ...params, ...types] };
};
