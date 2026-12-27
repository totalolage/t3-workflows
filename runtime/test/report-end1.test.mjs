import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { install } from "./support/mock.mjs";

install();
const HOME = process.env.T3CODE_HOME = mkdtempSync(join(tmpdir(), "report-end-"));
mkdirSync(join(HOME, "userdata"));
const { closeNotes, openNotes } = await import("../lib/report-end1.ts");
const db = new DatabaseSync(join(HOME, "userdata", "statev2.sqlite"));
db.exec(`CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, workflow TEXT, subject_url TEXT, subject_key TEXT);
  CREATE TABLE workflow_steps (run_id TEXT, name TEXT, status TEXT, started_at TEXT, result_json TEXT)`);
const PR = "https://github.com/o/r/pull/7", OTHER = "https://github.com/o/r/pull/70";
let n = 0;
const run = (id, workflow, url = null, key = url) => db.prepare("INSERT INTO workflow_runs VALUES (?, ?, ?, ?)").run(id, workflow, url, key);
const step = (id, name, result, status = "completed") => db.prepare("INSERT INTO workflow_steps VALUES (?, ?, ?, ?, ?)").run(id, name, status, String(++n).padStart(4, "0"), result && JSON.stringify(result));
const report = (id, slug, inbox = true) => step(id, `note/${slug}`, { schema: "t3wf/note", v: 1, slug, inbox });
const open = (q) => openNotes({ workflow: "drive", slug: "stop-*", ...q }).run();
beforeEach(() => {
  for (const t of ["runs", "steps"]) db.exec(`DELETE FROM workflow_${t}`);
  globalThis.__SC = { now: Date.parse("2026-12-26T15:00:00Z") };
  globalThis.__LOG = [];
});

test("a run closes its own reports in one step, in the form the frontend reads", async () => {
  const r = await closeNotes({ runId: "run-A", slug: "stop-1" }, ["stop-1", { run: "run-0", step: "note/stop-9" }], " PR #7 was merged ").run();
  assert.deepEqual(r, { schema: "t3wf/note-closed", v: 1, closes: [{ run: "run-A", step: "note/stop-1" }, { run: "run-0", step: "note/stop-9" }], reason: "PR #7 was merged", at: "2026-12-26T15:00:00.000Z" });
  assert.deepEqual(globalThis.__LOG.map((x) => x.name), ["note-closed/stop-1"]);
});

test("nothing to close journals nothing, and a closing that the frontend could not use fails", async () => {
  await closeNotes({ runId: "run-A", slug: "x" }, [], "merged").run();
  assert.deepEqual(globalThis.__LOG, []);
  await assert.rejects(closeNotes({ runId: "run-A", slug: "x" }, ["a"], " ").run(), /needs a reason/);
  await assert.rejects(closeNotes({ runId: "", slug: "y" }, ["a"], "merged").run(), /named run/);
  await assert.rejects(closeNotes({ runId: "run-A", slug: "z" }, [{ run: "run-0", step: "decide" }], "merged").run(), /Only a report/);
});

test("open reports are those in the inbox, of that workflow, slug and pull request, oldest first", async () => {
  run("a", "drive", PR); report("a", "stop-1"); report("a", "stop-2", false); report("a", "other"); step("a", "note/stop-3", null, "failed");
  run("b", "drive", OTHER); report("b", "stop-1");
  run("c", "verify", PR); report("c", "stop-1");
  run("d", "drive"); report("d", "stop-1");
  run("e", "drive", PR); report("e", "stop-1");
  assert.deepEqual(await open({ about: PR, except: "e" }), [{ run: "a", step: "note/stop-1" }]);
  assert.deepEqual((await open({ about: PR, slug: "other" })).map((x) => x.run), ["a"]);
  assert.deepEqual((await open({})).map((x) => x.run), ["d"], "without a subject, only runs that have none");
  await assert.rejects(open({ about: "" }), /empty subject/);
  run("t", "drive", null, "workflow-ticket:TICKET-1"); report("t", "stop-1");
  assert.deepEqual((await open({ about: "workflow-ticket:TICKET-1" })).map((x) => x.run), ["t"], "a thread as the subject");
  assert.deepEqual((await open({})).map((x) => x.run), ["d"]);
});

test("a report that any run has closed is not open, and a broken closing closes nothing", async () => {
  run("a", "drive", PR); report("a", "stop-1"); report("a", "stop-2");
  run("z", "deliver");
  step("z", "note-closed/bad", { schema: "other", v: 1, closes: [{ run: "a", step: "note/stop-2" }] });
  const whole = { schema: "t3wf/note-closed", v: 1, closes: [{ run: "a", step: "note/stop-2" }], reason: "merged", at: "2026-12-26T15:00:00Z" };
  for (const [i, change] of [{ reason: undefined }, { at: undefined }, { at: "2026-12-26T15:00:00" }, { at: "2026-13-45T15:00:00Z" }, { closes: [...whole.closes, { run: "a" }] }, { v: 2 }].entries())
    step("z", `note-closed/broken-${i}`, { ...whole, ...change });
  step("z", "note-closed/failed", { schema: "t3wf/note-closed", v: 1, closes: [{ run: "a", step: "note/stop-2" }] }, "failed");
  step("z", "note-closed/ok", await closeNotes({ runId: "z", slug: "ok" }, [{ run: "a", step: "note/stop-1" }], "merged").run());
  assert.deepEqual(await open({ about: PR }), [{ run: "a", step: "note/stop-2" }]);
  step("z", "note-closed/zone", { ...whole, at: "2026-12-26T16:00:00.5+01:00" });
  assert.deepEqual(await open({ about: PR }), []);
});

test("when T3's records can't be read, the lookup fails and does not say that nothing is open", async () => {
  process.env.T3CODE_HOME = join(HOME, "missing");
  try { await assert.rejects(open({ about: PR })); } finally { process.env.T3CODE_HOME = HOME; }
  db.exec("ALTER TABLE workflow_steps RENAME TO gone");
  try { await assert.rejects(open({ about: PR }), /no such table/); } finally { db.exec("ALTER TABLE gone RENAME TO workflow_steps"); }
});
