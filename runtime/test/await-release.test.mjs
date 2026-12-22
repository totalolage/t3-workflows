import test from "node:test";
import assert from "node:assert/strict";
import { install, makeWorld, names, routeExec, runWorkflow, wake } from "./support/mock.mjs";

install();
T3.subject = () => Effect.succeed(undefined);
T3.step.try = (name, opts, eff) => Effect.orElseSucceed(
  Effect.map(T3.step(name, opts, eff), value => ({ outcome: "done", value })),
  () => ({ outcome: "failed" }),
);
const now = Date.parse("2026-12-10T10:00:00Z");
const watch = { kind: "repo", repo: "o/r", pattern: "v1.*", intent: "Release evidence" };
const brief = "Check on the deployment every hour.";
const tag = () => wake(1, "tag.created", { payload: { name: "v1.2.3" } });

for (const [file, version] of [
  ["await-release.ts", "awaitRelease"],
  ["await-release-v3-compat.ts", "awaitReleaseV2"],
  ["await-release-v2.ts", "awaitReleaseV2"],
  ["await-release-v2.ts", "awaitReleaseV5"],
  ["await-release-v2.ts", "awaitReleaseV6"],
]) {
  for (const owner of [undefined, "owner1"]) {
    test(`${file} ${version} records a release brief as a workflow note (owner: ${!!owner})`, async () => {
      const world = makeWorld({ threads: { owner1: [] }, subscribeOutputHasSubject: true });
      routeExec(world);
      const result = await runWorkflow(new URL(`../${file}`, import.meta.url).href, version, {
        ...watch, then: { ownerThread: owner, project: "/fixture", brief },
      }, { now, wakes: [{ at: now + 1, wake: tag() }] });
      assert.equal(result.error, null);
      assert.equal(result.result.version, "v1.2.3");
      assert.deepEqual(names(result, "agent"), []);
      assert.match(result.log.find(l => l.name === "note/release-follow-up").value.text, /Check on the deployment every hour/);
      const release = result.log.find(l => l.name === "note/release").value;
      assert.match(release.text, /shipped in v1.2.3/);
      assert.equal(release.owner, owner ?? null);
      assert.equal(release.wake, false);
      assert.ok(!world.calls.some(c => c.startsWith("t3 thread ")));
    });
  }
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
  const result = await runWorkflow(new URL("../await-release-v2.ts", import.meta.url).href, "awaitReleaseV2", {
    kind: "jira", jira: "ABC-1", repo: "o/r", intent: "Release evidence", then: { ownerThread: "owner1", brief },
  }, { now, wakes: [{ at: now + 1, wake: planned }] });
  assert.equal(result.error, null);
  assert.equal(result.result.version, "v1.2.3");
  assert.ok(names(result, "step").some(n => n.startsWith("poll-")));
  assert.deepEqual(names(result, "agent"), []);
  assert.equal(world.sendCount, 0);
});

test("v6 leaves unverified release claims pending and records the full manual brief for the owner", async () => {
  const world = makeWorld({ threads: { owner1: [] }, subscribeOutputHasSubject: true });
  routeExec(world);
  const event = wake(3, "tag.created", { payload: { name: "v1.2.3" } });
  const followUp = "\\n🚀\n".repeat(900);
  const result = await runWorkflow(new URL("../await-release-v2.ts", import.meta.url).href, "awaitReleaseV6", {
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
