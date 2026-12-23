import { test } from "node:test";
import assert from "node:assert/strict";
import { install, makeWorld, routeExec } from "./support/mock.mjs";

install();
const mockStep = T3.step;
let journal = new Map();
let ran = [];
let crashAfter = null;
T3.step = (name, opts, eff) => ({
  run: async () => {
    if (journal.has(name)) return journal.get(name);
    const v = await mockStep(name, opts, eff).run();
    ran.push(name);
    if (crashAfter === name) {
      crashAfter = null;
      throw new Error(`crashed after ${name} ran, before its result was journaled`);
    }
    journal.set(name, v);
    return v;
  },
  [Symbol.iterator]: function* () { return yield this; },
});
const { note, noteText, NOTE_SCHEMA } = await import("../lib/report1.ts");

const OWNER = { workflow: "demo", runId: "run-A", inbox: false };
const sent = (world, thread = "owner1") => (world.threads[thread] ?? []).map((m) => m.text);
const sends = (world) => world.calls.filter((c) => c.startsWith("t3 thread send"));
const setup = (threads = { owner1: [] }) => {
  journal = new Map();
  ran = [];
  crashAfter = null;
  globalThis.__SC = { now: Date.parse("2026-12-17T10:00:00Z"), wakes: [] };
  globalThis.__LOG = [];
  const world = makeWorld({ threads });
  routeExec(world);
  return world;
};
const drive = (effect) => effect.run();

const LEVELS = ["info", "warn", "done", "failed"];
const assertNoteShape = (r) => {
  assert.deepEqual(Object.keys(r).sort(), ["at", "inbox", "level", "owner", "schema", "slug", "text", "v", "wake"]);
  assert.equal(r.schema, NOTE_SCHEMA);
  assert.equal(NOTE_SCHEMA, "t3wf/note");
  assert.equal(r.v, 1);
  assert.equal(typeof r.slug, "string");
  assert.equal(typeof r.text, "string");
  assert.ok(LEVELS.includes(r.level));
  assert.equal(typeof r.wake, "boolean");
  assert.equal(typeof r.inbox, "boolean");
  assert.ok(r.owner === null || typeof r.owner === "string");
  assert.equal(new Date(r.at).toISOString(), r.at);
};

test("a note journals note/<slug> and makes no thread send", async () => {
  const world = setup();
  const r = await drive(note({ ...OWNER, step: "stage-1" }, "Stage 1 passed\n\nDetails in **Markdown**."));
  assertNoteShape(r);
  assert.deepEqual(r, { schema: "t3wf/note", v: 1, slug: "stage-1", text: "Stage 1 passed\n\nDetails in **Markdown**.", level: "info", wake: false, inbox: false, owner: null, at: "2026-12-17T10:00:00.000Z" });
  assert.deepEqual([...journal.keys()], ["note/stage-1"]);
  assert.deepEqual(journal.get("note/stage-1"), r);
  assert.equal(world.calls.length, 0, "no CLI call at all");
  assert.equal(world.sendCount, 0);
  assert.deepEqual(sent(world), []);
});

test("a note carries its level and, when the caller names one, the owner", async () => {
  setup();
  for (const level of LEVELS) assert.equal((await drive(note({ ...OWNER, step: `l-${level}` }, "t", level))).level, level);
  const r = await drive(note({ ...OWNER, step: "owned", thread: "owner1" }, "t"));
  assert.equal(r.owner, "owner1");
  assert.equal(r.wake, false);
});

test("a note replays from the journal without running again", async () => {
  const world = setup();
  const first = await drive(note({ ...OWNER, step: "once" }, "Run ended"));
  globalThis.__SC.now += 3600e3; // a replay an hour later must return the stored record, not a new one
  const again = await drive(note({ ...OWNER, step: "once" }, "Run ended"));
  assert.deepEqual(again, first);
  assert.deepEqual(ran, ["note/once"], "the step body ran once");
  assert.equal(world.calls.length, 0);
});

test("no report API can dispatch a thread turn", async () => {
  assert.deepEqual(Object.keys(await import("../lib/report1.ts")).sort(),["NOTE_SCHEMA","admissionNote","note","noteText"]);
});

test("oversized escaped notes round trip from a private file and preserve their title", async t => {
  const { mkdtempSync, lstatSync, readFileSync, readdirSync, rmSync, symlinkSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fitReport } = await import("../lib/report-file-v1.ts");
  const root = mkdtempSync(join(tmpdir(), "note-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  setup();
  const base = await drive(note({ ...OWNER, step: "../../demo" }, "short"));
  const text = "Title\n" + ('\n\t"🦊').repeat(4000);
  const original = { ...base, text };
  const brief = fitReport(original, "../unsafe", root);
  assertNoteShape(brief);
  assert.ok(JSON.stringify(brief).length < 8000);
  assert.match(brief.text, /^Title\n/);
  const file = brief.text.split("\n").at(-1);
  const dir = join(root, "workflow-reports");
  assert.ok(file.startsWith(dir + "/"));
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, "utf8"), text);
  assert.deepEqual(fitReport(original, "../unsafe", root), brief);
  assert.equal(readdirSync(dir).length, 1);
  rmSync(file);
  symlinkSync(join(root, "missing"), file);
  assert.throws(() => fitReport(original, "../unsafe", root));
  mkdirSync(join(root, "alt"));
  symlinkSync(dir, join(root, "alt", "workflow-reports"));
  assert.throws(() => fitReport(original, "../unsafe", join(root, "alt")));
});

test("a note that cannot be stored fails with the real reason", async t => {
  const { chmodSync, mkdirSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const home = process.env.T3CODE_HOME;
  const root = process.env.T3CODE_HOME = mkdtempSync(tmpdir() + "/report-open-");
  t.after(() => {
    if (home === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = home;
    rmSync(root, { recursive: true });
  });
  setup();
  mkdirSync(root + "/workflow-reports");
  chmodSync(root + "/workflow-reports", 0o755);
  await assert.rejects(note({ ...OWNER, step: "big" }, "x".repeat(9000)).run(), /must be a private directory/);
});

test("a note keeps the caller's inbox choice", async () => {
  setup();
  for (const inbox of [true, false]) assert.equal((await drive(note({ ...OWNER, step: "inbox-" + inbox, inbox }, "t"))).inbox, inbox);
  const { admissionNote } = await import("../lib/report1.ts");
  for (const inbox of [true, false]) assert.equal((await drive(admissionNote(T3, "stop-" + inbox, "t", "warn", inbox))).inbox, inbox);
});

test("noteText keeps the first line within 80 characters and the details below a blank line", () => {
  assert.equal(noteText("Merged"), "Merged");
  assert.equal(noteText("Merged", "", "one", false, "", null, "two"), "Merged\n\none\n\ntwo");
  assert.equal(noteText("Merged", "", false), "Merged");
  const long = noteText("🦊\n".repeat(90), "details");
  const [first, blank, details] = long.split("\n");
  assert.equal(Array.from(first).length, 80);
  assert.deepEqual([first.at(-1), blank, details], ["…", "", "details"]);
});

test("every note in every workflow and library states its inbox choice", async () => {
  const { omittedInboxIn } = await import("./support/notes.mjs");
  const { fileURLToPath } = await import("node:url");
  const { problems, writes } = omittedInboxIn(fileURLToPath(new URL("../", import.meta.url)));
  assert.ok(writes >= 10, `the scan found ${writes} note calls`); // the public tree alone has few
  assert.deepEqual(problems, []);
});

test("the inbox scan catches an omission in a direct call, a wrapper and a callback", async () => {
  const { omittedInbox } = await import("./support/notes.mjs");
  const head = 'import { note as write, admissionNote } from "./lib/report1.ts";\n';
  const wrapper = head + "const report = (step: string, text: string, inbox: boolean) => write({ step, inbox }, text);\n";
  const bad = {
    direct: head + 'write({ step: "a", text: "inbox: true" }, "inbox: true"); // inbox: true',
    nested: head + 'write({ step: "a", more: { inbox: true } }, "t");',
    object: head + 'write(owner, "t");',
    undefined: head + 'write({ step: "a", inbox: undefined }, "t");',
    admission: head + 'admissionNote(host, "a", "t", "warn");',
    wrapper: wrapper + 'report("a", `b ${report("c", "d", true)}`);',
    default: head + "const report = (step, inbox = false) => write({ step, inbox }, step);",
    curried: head + "const to = (run: string) =>\n  (step: string, inbox: boolean) => write({ run, step, inbox }, step);\nconst report = to(id);\nreport(name);",
    generator: head + 'const lost = Effect.fn(function* (step: string, inbox: boolean) { yield* write({ step, inbox }, "t"); });\nlost("a");',
    callback: wrapper + "acknowledge(key, report);",
  };
  for (const [name, source] of Object.entries(bad)) assert.equal(omittedInbox(source).problems.length, 1, name);
  const good = wrapper + 'report("a, (b", /[)/]"/.test(x) ? "c" : `d ${e(1, 2)}`, false);\nwrite({ step: "a", inbox: failed && i === 0 }, "t");\nadmissionNote(host, "a", "t", "warn", true);';
  assert.deepEqual(omittedInbox(good).problems, []);
});
