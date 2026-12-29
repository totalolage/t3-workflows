import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { install } from "./support/mock.mjs";

install();
const HOME = process.env.T3CODE_HOME = mkdtempSync(join(tmpdir(), "run-end-"));
mkdirSync(join(HOME, "userdata"));
const { ENDS, endOf, endRun } = await import("../lib/run-end1.ts");
const db = new DatabaseSync(join(HOME, "userdata", "statev2.sqlite"));
db.exec("CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, status TEXT); CREATE TABLE workflow_steps (run_id TEXT, name TEXT, status TEXT, result_json TEXT)");
const run = (id, status, result, step = "completed", name = "run-end") => {
  db.prepare("INSERT INTO workflow_runs VALUES (?, ?)").run(id, status);
  if (result !== undefined) db.prepare("INSERT INTO workflow_steps VALUES (?, ?, ?, ?)").run(id, name, step, typeof result === "string" ? result : JSON.stringify(result));
};
const said = (end, reason = "why") => ({ schema: "t3wf/run-end", v: 1, end, reason });
beforeEach(() => { db.exec("DELETE FROM workflow_runs; DELETE FROM workflow_steps"); globalThis.__SC = { now: 0 }; globalThis.__LOG = []; });

test("a run records its word before it stops or skips, with the same sentence", async () => {
  for (const how of ["stop", "skip"]) {
    globalThis.__LOG = [];
    await assert.rejects(endRun("replaced", "run x has it", how).run(), (e) => e.kind === how && e.reason === "run x has it");
    assert.deepEqual(globalThis.__LOG.map((x) => [x.name, x.value]), [["run-end", said("replaced", "run x has it")]]);
  }
  await assert.rejects(endRun("declined", "no").run(), (e) => e.kind === "stop");
});

test("others read the word of a run that ended", async () => {
  for (const end of ENDS) { run(end, end === "replaced" ? "skipped" : "stopped", said(end)); assert.deepEqual(await endOf(end).run(), { end, reason: "why" }); }
});

test("a run that said nothing readable has no word, and is never taken for finished", async () => {
  run("old", "stopped"); run("live", "running", said("failed")); run("done", "completed", said("failed")); run("cancelled", "cancelled", said("failed"));
  run("tried", "stopped", said("failed"), "failed"); run("other", "stopped", said("failed"), "completed", "end");
  run("word", "stopped", said("gone")); run("later", "stopped", { ...said("failed"), v: 2 }); run("bare", "stopped", { end: "failed", reason: "x" });
  for (const id of ["old", "live", "done", "cancelled", "tried", "other", "word", "later", "bare", "unknown"]) assert.equal(await endOf(id).run(), null, id);
});

test("a database or a record that can't be read is an error, not an answer", async () => {
  run("torn", "stopped", "{");
  await assert.rejects(endOf("torn").run());
});
