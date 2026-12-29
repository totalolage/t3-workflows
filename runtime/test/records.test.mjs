// Reads of T3's records against real SQLite files: what a failed read is called, and what is known about a thread's activity.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import { Duration, Effect } from "./support/mock.mjs";
import { failedRead, projectPath, reading, RecordsError, rows, rowsLater, soonAgain } from "../lib/worker-v1.ts";
import { activity } from "../lib/thread-activity-v1.ts";

const slept = [];
globalThis.Effect = { ...Effect, sleep: d => Effect.sync(() => { slept.push(d.ms); }) };
globalThis.Duration = Duration;

const roots = [];
after(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));
const P = "orchestration_v2_projection_";
const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "records-"));
  roots.push(root);
  mkdirSync(join(root, "userdata"));
  const db = new DatabaseSync(join(root, "userdata", "statev2.sqlite"));
  db.exec(`CREATE TABLE ${P}threads(thread_id, deleted_at);
    CREATE TABLE ${P}runs(thread_id, status, completed_at);
    CREATE TABLE ${P}run_attempts(thread_id, status);
    CREATE TABLE ${P}subagents(thread_id, child_thread_id, origin, status, started_at, updated_at, completion_delivery_state, payload_json);
    CREATE TABLE orchestration_v2_effect_outbox(thread_id, effect_type, status);`);
  return { root, db };
};
const caught = f => { try { f(); } catch (e) { return e; } assert.fail("nothing was thrown"); };
// The real commands, with one of them replaced while `use` runs.
const replacing = async (name, fake, use) => {
  const real = cp[name];
  cp[name] = fake; syncBuiltinESMExports();
  try { return await use(); } finally { cp[name] = real; syncBuiltinESMExports(); }
};

test("a failed read says whether the records were busy or cannot be read, and never repeats the query", async () => {
  const { root, db } = setup();
  assert.deepEqual(rows(root, "SELECT 1 AS one"), [{ one: 1 }]);
  assert.deepEqual(rows(root, "SELECT 1 WHERE 0"), []);
  assert.deepEqual(await rowsLater(root, "SELECT 1 AS one").run(), [{ one: 1 }]);

  const broken = caught(() => rows(root, "SELECT missing_column, 'timed out ETIMEDOUT'"));
  assert.ok(broken instanceof RecordsError);
  assert.deepEqual([broken.kind, /missing_column/.test(broken.message)], ["unreadable", true]);
  const absent = caught(() => rows(join(root, "nowhere"), "SELECT 'private words'"));
  assert.deepEqual([absent.kind, absent.message.includes("private words")], ["unreadable", false]);
  slept.length = 0;
  await assert.rejects(rowsLater(root, "SELECT missing_column").run(), e => e.kind === "unreadable");
  assert.deepEqual(slept, [], "it would fail again");

  // Another connection writes for longer than SQLite waits.
  db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; INSERT INTO " + P + "runs VALUES ('t','running',NULL)");
  assert.equal(caught(() => rows(root, `SELECT * FROM ${P}runs`)).kind, "busy");
  db.exec("ROLLBACK");
  db.close();

  const late = () => { throw Object.assign(Error("spawnSync /usr/bin/sqlite3 ETIMEDOUT"), { code: "ETIMEDOUT", stderr: "" }); };
  await replacing("execFileSync", late, () => {
    const error = caught(() => rows(root, "SELECT 1"));
    assert.deepEqual([error.kind, /ETIMEDOUT/.test(error.message)], ["busy", false]);
    assert.throws(() => projectPath(root, "some-project"), e => failedRead(e) === "busy");
  });
  await replacing("execFileSync", () => '[{"cut', () => assert.equal(caught(() => rows(root, "SELECT 1")).kind, "unreadable"));
});

test("a busy read is tried again within seconds, and any other failure at once ends it", async () => {
  slept.length = 0;
  let calls = 0;
  assert.equal(await reading(() => { if (++calls < 4) throw new RecordsError("busy"); return "read"; }).run(), "read");
  assert.deepEqual(slept, [2_000, 5_000, 15_000]);
  calls = 0; slept.length = 0;
  await assert.rejects(reading(() => { calls++; throw new RecordsError("busy"); }).run(), e => e.kind === "busy");
  assert.deepEqual([calls, slept.length], [4, 3]);
  for (const error of [new RecordsError("unreadable"), Error("ETIMEDOUT")]) {
    calls = 0; slept.length = 0;
    await assert.rejects(soonAgain(Effect.try({ try: () => { calls++; throw error; }, catch: e => e })).run(), error);
    assert.deepEqual([calls, slept], [1, []]);
  }
  assert.equal(await reading(() => null).run(), null, "an empty answer is an answer");
});

test("a thread's activity names every part, for its subagents at any depth", async () => {
  const { root, db } = setup();
  const T = "2026-01-05T10:00:00.000Z", U = "2026-01-05T11:00:00.000Z";
  const helper = (thread, child, status, delivery = "delivered", origin = "app_owned", started = T) =>
    db.prepare(`INSERT INTO ${P}subagents VALUES (?,?,?,?,?,?,?,?)`).run(thread, child, origin, status, started, U, delivery, JSON.stringify({ title: `${thread}>${child}` }));
  for (const [id, deleted] of [["it's top", null], ["child", null], ["grandchild", T], ["other", null]]) db.prepare(`INSERT INTO ${P}threads VALUES (?,?)`).run(id, deleted);
  helper("it's top", "child", "completed", "pending");
  helper("it's top", null, "running", null, "provider_native", null);
  helper("child", "grandchild", "running");
  helper("grandchild", "it's top", "completed"); // a circle ends
  helper("other", "unrelated", "running");
  db.exec(`INSERT INTO ${P}runs VALUES ('it''s top','completed','${T}'),('it''s top','superseded','${T}'),('child','completed',NULL),('child','queued',NULL),('other','running',NULL);
    INSERT INTO ${P}run_attempts VALUES ('grandchild','running'),('grandchild','rolled_back');
    INSERT INTO orchestration_v2_effect_outbox VALUES ('child','provider-turn.start','pending'),('child','thread.title','running'),('child','provider-turn.start','succeeded');`);
  db.close();
  const seen = await activity(root, "it's top").run();
  assert.equal(seen[0].thread, "it's top");
  const of = id => { const { helpers, ...rest } = seen.find(x => x.thread === id); return rest; };
  assert.deepEqual(seen.map(x => x.thread).sort(), ["child", "grandchild", "it's top"]);
  assert.deepEqual(of("it's top"), { thread: "it's top", gone: false, turns: 0, attempts: 0, effects: [] });
  assert.deepEqual(of("child"), { thread: "child", gone: false, turns: 2, attempts: 0, effects: ["provider-turn.start", "thread.title"] });
  assert.deepEqual(of("grandchild"), { thread: "grandchild", gone: true, turns: 0, attempts: 1, effects: [] });
  assert.deepEqual(seen[0].helpers.toSorted((a, b) => b.title.length - a.title.length), [
    { title: "it's top>child", at: Date.parse(T), open: false, waits: true }, { title: "it's top>null", at: Date.parse(U), open: true, waits: false }]);
  assert.deepEqual(await activity(root, "unknown").run(), [{ thread: "unknown", gone: true, turns: 0, attempts: 0, effects: [], helpers: [] }]);
  writeFileSync(join(root, "userdata", "statev2.sqlite"), "no database");
  await assert.rejects(activity(root, "other").run(), e => failedRead(e) === "unreadable");
});
