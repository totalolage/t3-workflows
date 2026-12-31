// Pure release-watch logic for await-release version 2. Uses no T3 globals, so node:test can import it directly.
// The T3 server does not reload imported helpers: a changed helper needs a new file name (this one replaced
// v2-release.ts) or a server restart.
import type { WakeEventLike } from "./v2h-pure.ts";

export type ReleaseInput = {
  kind: "jira" | "repo";
  jira?: string;
  repo?: string;
  pattern?: string;
  branches?: ReadonlyArray<string>;
  sha?: string;
  workflows?: ReadonlyArray<string>;
};

export type Plan = { connector: string; args: string[] };

const has = (xs?: ReadonlyArray<string>) => !!xs && xs.length > 0;

// The Exangelos subscription for a watch. Throws (in the spec step) when the payload cannot describe one.
export const planSubscription = (p: ReleaseInput): Plan => {
  if (p.kind === "jira") {
    if (!p.jira) throw new Error("kind jira needs `jira`");
    if (!p.repo) {
      throw new Error(
        p.sha
          ? "kind jira with sha needs `repo`"
          : "kind jira without sha needs `repo`: a fixVersions change is only a plan, and the run completes once that repo has a published release or tag for the version",
      );
    }
    if (p.sha) return { connector: "jira", args: [p.jira, `githubRepo=${p.repo}`, `sha=${p.sha}`, "--types", "release.found,github.unavailable"] };
    return { connector: "jira", args: [p.jira, `fields=["fixVersions"]`, "--types", "field.changed"] };
  }
  if (!p.repo) throw new Error("kind repo needs `repo`");
  const branchesOn = has(p.branches);
  // Tags and releases: the glob when given; every tag and release (checked for containment) for a bare fix sha.
  const tagsOn = p.pattern !== undefined || (!!p.sha && !branchesOn);
  if (!tagsOn && !branchesOn) throw new Error("kind repo needs `pattern`, `branches` or `sha`");
  const globs = JSON.stringify([p.pattern ?? "*"]);
  const types = [...(tagsOn ? ["tag.created", "release.published"] : []), ...(branchesOn ? ["branch.created", "branch.moved"] : []), ...(has(p.workflows) ? ["workflow.started", ...(p.sha ? ["workflow.completed"] : [])] : [])];
  return {
    connector: "github-repo",
    args: [
      p.repo,
      ...(tagsOn ? [`tags=${globs}`, `releases=${globs}`] : []),
      ...(branchesOn ? [`branches=${JSON.stringify(p.branches)}`] : []),
      ...(has(p.workflows) ? [`workflows=${JSON.stringify([...new Set(p.workflows)])}`] : []),
      "--types",
      types.join(","),
    ],
  };
};

const str = (x: unknown): string | null => (typeof x === "string" && x.trim() !== "" ? x : null);
const pl = (e: WakeEventLike) => (e.payload && typeof e.payload === "object" ? (e.payload as Record<string, unknown>) : {});

// The version a Jira fixVersions name stands for: "Kit 42.70.0" -> "42.70.0".
export const versionToken = (name: string) => name.match(/\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?/)?.[0] ?? name.trim();

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The connector's tag globs: "*" is any run of characters, "/" included, and "?" is one character.
export const globMatches = (glob: string, name: string) =>
  new RegExp(`^${escapeRe(glob).replaceAll("\\*", ".*").replaceAll("\\?", ".")}$`).test(name);
// Are these two tags of the same kind, so that only the numbers from the version on differ? "kit2-v1.0" and "kit2-v1.10" are, "kit1-v1.0" is of
// another kind. A name without a clear version, such as "nightly-3", is of a kind of its own.
const kindOf = (tag: string) => {
  const version = [...tag.matchAll(/(?<![a-z\d.])(?:v\d|\d+\.\d)/gi)].at(-1)?.index ?? tag.length;
  return tag.slice(0, version) + tag.slice(version).replace(/\d+/g, "~"); // "~" is in no tag
};
export const sameKind = (a: string, b: string) => kindOf(a) === kindOf(b);
// Does a tag or release name stand for this version? "v1.2.3", "1.2.3", "pkg@1.2.3", "release/1.2.3"; never "1.2.3-rc.1".
export const tagMatchesVersion = (tag: string, version: string) => {
  const v = version.trim().replace(/^[vV]/, "");
  if (!v) return false;
  const t = tag.trim();
  return t.replace(/^[vV]/, "") === v || new RegExp(`[@/_-][vV]?${escapeRe(v)}$`).test(t);
};
export const matchingTag = (version: string, names: ReadonlyArray<string>) => names.find((n) => tagMatchesVersion(n, version)) ?? null;

// How a run ends that published nothing and should have. A skipped or neutral one had nothing to publish.
export const publishFailed = (conclusion: unknown) => typeof conclusion === "string" && !["success", "skipped", "neutral"].includes(conclusion);
// `at`: when it ended.
type Ended = { readonly workflow: string; readonly at: string };
// Whether `made`, a successful attempt, ended after the failed one. The numbers of the runs do not tell: an older run can be started again.
export const madeUpFor = (failed: Ended, made: Ended) => made.workflow === failed.workflow && Date.parse(made.at) > Date.parse(failed.at);
// The finished runs of these workflows for this commit among the events of one wake. The events name it in full and in lower case, the caller perhaps
// not. The selectors of a subscription can be changed.
const finishedRuns = (events: ReadonlyArray<WakeEventLike & { link?: string | null }>, commit: string, workflows: ReadonlyArray<string>, counts: (conclusion: unknown) => boolean) => events
  .filter((e) => e.type === "workflow.completed" && String(pl(e).sha).startsWith(commit.toLowerCase()) && workflows.includes(String(pl(e).workflow)) && counts(pl(e).conclusion))
  .map((e) => ({ e, x: pl(e), id: Number(pl(e).runId), attempt: Number(pl(e).attempt), workflow: String(pl(e).workflow), at: e.occurredAt ?? "" }));
export const succeededRunsOf = (events: ReadonlyArray<WakeEventLike>, commit: string, workflows: ReadonlyArray<string>): Ended[] =>
  finishedRuns(events, commit, workflows, (c) => c === "success").map(({ workflow, at }) => ({ workflow, at }));
export const failedRunsOf = (events: ReadonlyArray<WakeEventLike & { link?: string | null }>, commit: string, workflows: ReadonlyArray<string>) =>
  finishedRuns(events, commit, workflows, publishFailed)
    .map(({ e, x, id, attempt, workflow, at }) => ({ id, attempt, workflow, at, number: Number(x.runNumber), name: String(x.name), conclusion: String(x.conclusion), link: str(x.url) ?? e.link ?? "" }));

// A name list of a Jira field as the connector prints it ("v1.2.3" or "v1.2.3, v2.0.0"); null and "" are empty.
const names = (x: unknown): string[] =>
  (typeof x === "string" ? x.split(",") : []).map((s) => s.trim()).filter(Boolean);

export type Action =
  // Completes the run when the claim holds. `ref` says what a hand-sent event claims exists (see needsProof).
  | { do: "found"; version: string; ref: { kind: "tag" | "branch"; name: string } }
  | { do: "contains"; ref: string } // a tag, release or branch head: complete only when it contains the fix sha
  // jira fixVersions changed: versions it now names (added) and versions it dropped (removed). Not a release.
  | { do: "plan"; added: string[]; removed: string[] }
  | { do: "heads-up" }
  | { do: "ignore" };

export const classify = (p: ReleaseInput, e: WakeEventLike): Action => {
  if (e.type === "workflow.started" || e.type === "github.unavailable") return { do: "heads-up" };
  const x = pl(e);
  if (p.kind === "jira") {
    if (p.sha) {
      // Only the connector's own release.found completes: it says a release contains the fix commit.
      if (e.type !== "release.found") return { do: "ignore" };
      const version = str(x.tag);
      return version ? { do: "found", version, ref: { kind: "tag", name: version } } : { do: "ignore" };
    }
    if (e.type !== "field.changed") return { do: "ignore" };
    const field = String(x.fieldId ?? x.field ?? "");
    if (!/^fixversions$/i.test(field) && !/^fix version/i.test(field)) return { do: "ignore" };
    // Names come from fromString/toString only (`to` is an id; a bare `toString` is Object.prototype's).
    const before = names(typeof x.fromString === "string" ? x.fromString : null);
    const after = names(typeof x.toString === "string" ? x.toString : null);
    const added = after.filter((n) => !before.includes(n)).map(versionToken);
    const removed = before.filter((n) => !after.includes(n)).map(versionToken);
    return added.length || removed.length ? { do: "plan", added, removed } : { do: "ignore" };
  }
  const isRelease = e.type === "release.published";
  if (!isRelease && !["tag.created", "tag.moved", "branch.created", "branch.moved"].includes(e.type)) return { do: "ignore" };
  const ref = str(isRelease ? x.tag : x.name);
  if (!ref) return { do: "ignore" };
  return p.sha ? { do: "contains", ref } : { do: "found", version: ref, ref: { kind: e.type.startsWith("branch.") ? "branch" : "tag", name: ref } };
};

// compare <ref>...<sha>: "behind" or "identical" means the sha is an ancestor of (or equal to) the ref's head.
export const carriesFix = (compareStatus: string) => ["identical", "behind"].includes(compareStatus.trim());
