import { test } from "node:test";
import assert from "node:assert/strict";
import { carriesFix, classify, globMatches, matchingTag, planSubscription, sameKind, tagMatchesVersion, versionToken } from "../lib/v2g-release.ts";

const ev = (type: string, payload: Record<string, unknown>) => ({ number: 1, type, payload });

test("planSubscription: jira needs a repo; with a sha only release.found completes, without one only fixVersions is watched", () => {
  assert.throws(() => planSubscription({ kind: "jira", jira: "DEMO-1" }), /needs `repo`/);
  assert.throws(() => planSubscription({ kind: "jira", jira: "DEMO-1", sha: "abc" }), /needs `repo`/);
  assert.throws(() => planSubscription({ kind: "jira" }), /needs `jira`/);
  const withSha = planSubscription({ kind: "jira", jira: "DEMO-1", repo: "o/r", sha: "abc123" });
  assert.equal(withSha.connector, "jira");
  assert.deepEqual(withSha.args.slice(-2), ["--types", "release.found,github.unavailable"]);
  const noSha = planSubscription({ kind: "jira", jira: "DEMO-1", repo: "o/r" });
  assert.deepEqual(noSha.args.slice(-2), ["--types", "field.changed"]);
});

test("planSubscription: repo supports a pattern, branches, both, and a bare sha", () => {
  assert.throws(() => planSubscription({ kind: "repo", repo: "o/r" }), /needs `pattern`, `branches` or `sha`/);
  assert.throws(() => planSubscription({ kind: "repo", pattern: "v*" }), /needs `repo`/);
  const tags = planSubscription({ kind: "repo", repo: "o/r", pattern: "v1.*" });
  assert.equal(tags.args.at(-1), "tag.created,release.published");
  const branches = planSubscription({ kind: "repo", repo: "o/r", branches: ["main", "release/*"], sha: "abc" });
  assert.equal(branches.args.at(-1), "branch.created,branch.moved");
  assert.ok(branches.args.some((a) => a.startsWith("branches=") && a.includes("release/*")));
  assert.ok(!branches.args.some((a) => a.startsWith("tags=")));
  const both = planSubscription({ kind: "repo", repo: "o/r", pattern: "v*", branches: ["main"] });
  assert.equal(both.args.at(-1), "tag.created,release.published,branch.created,branch.moved");
  const bare = planSubscription({ kind: "repo", repo: "o/r", sha: "abc" });
  assert.equal(bare.args.at(-1), "tag.created,release.published");
  assert.ok(bare.args.includes(`tags=["*"]`));
  const wf = planSubscription({ kind: "repo", repo: "o/r", pattern: "v*", workflows: ["release.yml"] });
  assert.match(wf.args.at(-1) ?? "", /workflow\.started$/);
  const fails = planSubscription({ kind: "repo", repo: "o/r", sha: "abc", workflows: ["release.yml", "release.yml"] });
  assert.equal(fails.args.at(-1), "tag.created,release.published,workflow.started,workflow.completed");
  assert.ok(fails.args.includes(`workflows=["release.yml"]`));
});

test("versionToken and tagMatchesVersion: the version inside a name, never a prerelease of it", () => {
  assert.equal(versionToken("Kit 42.70.0"), "42.70.0");
  assert.equal(versionToken("42.70.0-rc.1"), "42.70.0-rc.1");
  assert.equal(versionToken("next"), "next");
  for (const tag of ["v1.2.3", "1.2.3", "pkg@1.2.3", "release/1.2.3", "example-lib_v1.2.3"]) assert.equal(tagMatchesVersion(tag, "1.2.3"), true, tag);
  for (const tag of ["1.2.3-rc.1", "v1.2.30", "11.2.3", "1.2.4", "x1.2.3"]) assert.equal(tagMatchesVersion(tag, "1.2.3"), false, tag);
  assert.equal(tagMatchesVersion("v1.2.3", ""), false);
  assert.equal(matchingTag("1.2.3", ["v1.2.2", "v1.2.3-rc.1", "v1.2.3"]), "v1.2.3");
  assert.equal(matchingTag("1.2.3", ["v1.2.2"]), null);
});

test("classify (jira with sha): only release.found completes; a fixVersions change is ignored", () => {
  const p = { kind: "jira", jira: "DEMO-1", repo: "o/r", sha: "abc" } as const;
  assert.deepEqual(classify(p, ev("release.found", { tag: "v1.2.3", url: "u", sha: "abc", repo: "o/r" })), { do: "found", version: "v1.2.3", ref: { kind: "tag", name: "v1.2.3" } });
  assert.deepEqual(classify(p, ev("release.found", {})), { do: "ignore" });
  assert.deepEqual(classify(p, ev("field.changed", { fieldId: "fixVersions", toString: "1.2.3" })), { do: "ignore" });
  assert.deepEqual(classify(p, ev("github.unavailable", {})), { do: "heads-up" });
});

test("classify (jira without sha): a fixVersions change is a plan, never a release; dropped versions are named", () => {
  const p = { kind: "jira", jira: "DEMO-1", repo: "o/r" } as const;
  const fv = (fromString: string | null, toString: string | null) => ev("field.changed", { fieldId: "fixVersions", fromString, toString });
  assert.deepEqual(classify(p, fv(null, "Kit 42.70.0")), { do: "plan", added: ["42.70.0"], removed: [] });
  assert.deepEqual(classify(p, fv("v1.2.3", null)), { do: "plan", added: [], removed: ["1.2.3"] }); // withdrawn
  assert.deepEqual(classify(p, fv("v1.2.3", "v2.0.0")), { do: "plan", added: ["2.0.0"], removed: ["1.2.3"] }); // replaced
  assert.deepEqual(classify(p, fv("v1.2.3", "v1.2.3, v2.0.0")), { do: "plan", added: ["2.0.0"], removed: [] }); // a full list
  assert.deepEqual(classify(p, fv("v1.2.3", "v1.2.3")), { do: "ignore" });
  assert.deepEqual(classify(p, fv(null, null)), { do: "ignore" });
  assert.deepEqual(classify(p, ev("field.changed", { fieldId: "status", toString: "Done" })), { do: "ignore" });
  // `toString` is read as a string only: the inherited Object.prototype.toString and an id in `to` must not become a version.
  assert.deepEqual(classify(p, ev("field.changed", { fieldId: "fixVersions", to: "10234" })), { do: "ignore" });
  assert.deepEqual(classify(p, ev("release.found", { tag: "v9" })), { do: "ignore" });
});

test("classify (repo): a pattern completes on the tag, a sha asks for a containment check, branches count", () => {
  const pattern = { kind: "repo", repo: "o/r", pattern: "v*" } as const;
  assert.deepEqual(classify(pattern, ev("tag.created", { name: "v1.0.0", sha: "s" })), { do: "found", version: "v1.0.0", ref: { kind: "tag", name: "v1.0.0" } });
  assert.deepEqual(classify(pattern, ev("release.published", { tag: "v1.0.0" })), { do: "found", version: "v1.0.0", ref: { kind: "tag", name: "v1.0.0" } });
  assert.deepEqual(classify({ kind: "repo", repo: "o/r", branches: ["main"] }, ev("branch.created", { name: "main", sha: "s" })), { do: "found", version: "main", ref: { kind: "branch", name: "main" } });
  assert.deepEqual(classify(pattern, ev("tag.created", {})), { do: "ignore" });
  const withSha = { kind: "repo", repo: "o/r", pattern: "v*", sha: "abc" } as const;
  assert.deepEqual(classify(withSha, ev("tag.created", { name: "v1.0.0" })), { do: "contains", ref: "v1.0.0" });
  assert.deepEqual(classify(withSha, ev("branch.moved", { name: "main", sha: "z" })), { do: "contains", ref: "main" });
  assert.deepEqual(classify(withSha, ev("workflow.started", {})), { do: "heads-up" });
  assert.deepEqual(classify(withSha, ev("something.else", { name: "x" })), { do: "ignore" });
});

test("carriesFix: behind and identical contain the sha; ahead and diverged do not", () => {
  assert.equal(carriesFix("behind"), true);
  assert.equal(carriesFix("identical"), true);
  assert.equal(carriesFix("ahead"), false);
  assert.equal(carriesFix("diverged"), false);
  assert.equal(carriesFix(""), false);
});

test("globMatches follows the connector: * is any run, ? is one character, the rest is literal", () => {
  for (const [glob, name] of [["*", "release/1.2"], ["v42.7?.?", "v42.74.0"], ["release/*", "release/4/x"]]) assert.equal(globMatches(glob, name), true, glob);
  for (const [glob, name] of [["v1.*", "v11.0"], ["v42.7?.?", "v42.7.0"], ["v1", "v1.0"]]) assert.equal(globMatches(glob, name), false, glob);
});

test("sameKind: only the numbers from the version on may differ, the rest of the name has to match", () => {
  for (const [a, b] of [["v1.2.3", "v2.0.10"], ["kit2-v1.0", "kit2-v0.9"], ["pkg@1.2.3", "pkg@1.10.0"], ["4.1.0", "3.9.1"], ["v1.2.3-rc.1", "v1.2.4-rc.12"], ["v1", "v22"], ["release-2026.1", "release-2025.12"],
    ["kit-1-v1.0", "kit-1-v7.2"], ["@s/kit2@v1.2.0", "@s/kit2@v1.0.0"], ["app-v2-1.2.3", "app-v2-1.3.0"], ["v1.2.3-rc.1.2", "v2.0.0-rc.3.4"], ["nightly", "nightly"]]) assert.ok(sameKind(a, b), `${a} ${b}`);
  for (const [a, b] of [["v1.2.3", "vendor-v1.2.2"], ["kit2-v1.0", "kit1-v1.0"], ["kit-2-v1.2.3", "kit-1-v1.2.2"], ["v1.2.3", "x1.2.3"], ["4.1.0", "v4.1.0"], ["lib64-1.0", "lib32-1.0"], ["app-v2-1.0", "app-v3-1.0"],
    ["v1.2.3", "v1.2.3-rc.1"], ["backup-1", "backup-2"], ["py3.11-v1.0", "py3.12-v1.0"], ["v1.2.3", "v1.2.#"], ["v1.2.3", "v1.2.*"]]) assert.ok(!sameKind(a, b), `${a} ${b}`);
});
