import { test } from "node:test";
import assert from "node:assert/strict";
import { isOpen, msUntilOpen } from "../lib/hours.ts";
import {
  conversationArgs,
  conversationTag,
  defaultTypes,
  freshEvents,
  isManual,
  claimNext,
  runEnded,
  leaseKey,
  releaseNext,
  takeoverNext,
  takeWake,
} from "../lib/v2h-pure.ts";

const HOURS = { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00", timeZone: "Europe/Prague" };
const at = (iso: string) => Date.parse(iso);

test("hours: closed before opening, open inside, closed after, weekend rolls to Monday", () => {
  assert.equal(isOpen(at("2026-12-07T05:00:00Z"), HOURS), false); // Mon 06:00 Prague
  assert.equal(msUntilOpen(at("2026-12-07T05:00:00Z"), HOURS), 3 * 3_600_000); // opens 09:00 Prague = 08:00Z
  assert.equal(isOpen(at("2026-12-07T10:00:00Z"), HOURS), true);
  assert.equal(msUntilOpen(at("2026-12-07T10:00:00Z"), HOURS), 0);
  assert.equal(isOpen(at("2026-12-07T17:00:00Z"), HOURS), false); // 18:00 Prague is outside [09:00, 18:00)
  // Friday 18:00 Prague -> Monday 09:00 Prague is 3 days minus 9 hours
  assert.equal(msUntilOpen(at("2026-12-11T17:00:00Z"), HOURS), (3 * 24 - 9) * 3_600_000);
  assert.equal(isOpen(at("2026-12-12T10:00:00Z"), HOURS), false); // Saturday
});

test("hours: the window is read in its own time zone across a DST change", () => {
  const h = { ...HOURS, timeZone: "Europe/Prague" };
  assert.equal(isOpen(at("2026-07-06T07:00:00Z"), h), true); // Mon 09:00 CEST (UTC+2)
  assert.equal(isOpen(at("2026-07-06T06:59:00Z"), h), false);
  assert.equal(isOpen(at("2026-12-07T08:00:00Z"), h), true); // Mon 09:00 CET (UTC+1)
});

test("freshEvents: events at or below the acked number are dropped, through only moves forward", () => {
  const handled = new Map([["sub1", 3]]);
  const wake = { subscription: "sub1", events: [{ number: 3, type: "a" }, { number: 4, type: "b" }, { number: 5, type: "c" }], through: 5 };
  const r = freshEvents(handled, wake);
  assert.deepEqual(r.fresh.map((e) => e.number), [4, 5]);
  assert.equal(r.through, 5);
  assert.equal(r.seen, 3);
  assert.deepEqual(freshEvents(new Map(), { subscription: "s", events: [] }).fresh, []);
  assert.equal(freshEvents(handled, { subscription: "sub1", events: [] }).through, 3);
});

test("takeWake: real wakes are acked, manual wakes are recorded but never acked and never count as real", () => {
  const handled = new Map<string, number>();
  const real = takeWake(handled, { source: "exangelos", subscription: "s", events: [{ number: 1, type: "message.new" }], through: 1 });
  assert.deepEqual({ ack: real.ack, real: real.real, n: real.fresh.length, advance: real.advance }, { ack: true, real: true, n: 1, advance: true });
  const manual = takeWake(handled, { source: "manual", subscription: "s", events: [{ number: 2, type: "message.new" }], through: 2 });
  assert.deepEqual({ ack: manual.ack, real: manual.real, n: manual.fresh.length, advance: manual.advance }, { ack: false, real: false, n: 1, advance: false });
  assert.equal(isManual({ source: "manual" }), true);
  assert.equal(isManual({}), false);
  // only source "exangelos" proves the connector delivered it: a hand-sent wake without a source is not real either
  assert.equal(takeWake(handled, { subscription: "s", events: [{ number: 1, type: "x" }] }).real, false);
  // a notice about the subscription (paused, failing, ...) is not a connector event, even with pending lines attached
  const notice = takeWake(handled, { source: "exangelos", reason: "paused", subscription: "s", events: [{ number: 1, type: "x" }], through: 1 });
  assert.deepEqual({ notice: notice.notice, real: notice.real, ack: notice.ack, advance: notice.advance, n: notice.fresh.length }, { notice: true, real: false, ack: false, advance: false, n: 0 }); // left pending: no events taken, no ack, no cursor move
  // a hand-sent event with a high number never moves the cursor, so a real event below it is still fresh
  const hidden = takeWake(new Map([["s", 0]]), { source: "exangelos", subscription: "s", events: [{ number: 1, type: "x" }], through: 1 });
  assert.equal(hidden.fresh.length, 1);
  assert.equal(takeWake(handled, { source: "exangelos", reason: "events", subscription: "s", events: [{ number: 1, type: "x" }] }).notice, false);
  // a wake whose events were all handled before is not real and needs no ack
  handled.set("s", 1);
  const again = takeWake(handled, { source: "exangelos", subscription: "s", events: [{ number: 1, type: "x" }], through: 1 });
  assert.deepEqual({ ack: again.ack, real: again.real, n: again.fresh.length }, { ack: false, real: false, n: 0 });
});

test("batching: wakes buffered overnight fold into one batch, each event once", () => {
  const handled = new Map<string, number>();
  let batch: { number: number; type: string }[] = [];
  const wakes = [
    { subscription: "s", events: [{ number: 1, type: "a" }], through: 1 },
    { subscription: "s", events: [{ number: 1, type: "a" }, { number: 2, type: "b" }], through: 2 }, // overlaps the first
    { subscription: "s", events: [{ number: 3, type: "c" }], through: 3 },
  ];
  for (const w of wakes) {
    const t = takeWake(handled, { ...w, source: "exangelos" });
    batch = batch.concat(t.fresh);
    handled.set(w.subscription, t.through);
  }
  assert.deepEqual(batch.map((e) => e.number), [1, 2, 3]);
});

test("lease: the first claim holds it, later claims find the holder, a dead holder is replaced only by the run that saw it dead", () => {
  assert.equal(leaseKey("conversation-watch", "slack:abc"), "conversation-watch/lease/slack:abc");
  assert.deepEqual(claimNext(null, "run-A"), { runId: "run-A" });
  assert.deepEqual(claimNext({ runId: "run-A" }, "run-B"), { runId: "run-A" }); // held: B finds A
  assert.deepEqual(claimNext({ runId: "run-A" }, "run-A"), { runId: "run-A" }); // a replay of the holder
  // B saw A dead and replaces it; if C already replaced A in between, B does not take C's lease
  assert.deepEqual(takeoverNext({ runId: "run-A" }, "run-A", "run-B"), { runId: "run-B" });
  assert.deepEqual(takeoverNext({ runId: "run-C" }, "run-A", "run-B"), { runId: "run-C" });
  assert.deepEqual(takeoverNext(null, "run-A", "run-B"), { runId: "run-B" });
  // an ending run frees its own lease and nobody else's
  assert.equal(releaseNext({ runId: "run-A" }, "run-A"), null);
  assert.deepEqual(releaseNext({ runId: "run-C" }, "run-A"), { runId: "run-C" });
  assert.equal(releaseNext(null, "run-A"), null);
  // a run has ended only on positive evidence: completed, cancelled, stopped, skipped, or no such run
  for (const status of ["completed", "cancelled", "stopped", "skipped"]) assert.equal(runEnded(status), true, status);
  assert.equal(runEnded(null), true);
  for (const status of ["running", "waiting", "paused", "failed", "queued", "something-new"]) assert.equal(runEnded(status), false, status);
});

test("conversation identity is the Exangelos subject, so a link and its scope id are one conversation", () => {
  assert.equal(conversationTag("slack:1234abcdef00"), "conv:slack:1234abcdef00");
  assert.equal(conversationTag("teams:ab12"), "conv:teams:ab12");
});

test("subscription arguments for a conversation", () => {
  assert.deepEqual(conversationArgs({ connector: "slack", selection: "https://x.slack.com/archives/D1/p1" }), [
    "https://x.slack.com/archives/D1/p1",
    "--types",
    "message.new,thread.reply,message.edited",
  ]);
  assert.deepEqual(conversationArgs({ connector: "slack", selection: "scope-abc", scope: "replies" }), ["scope-abc", "scope=replies", "--types", "thread.reply,message.edited"]);
  assert.deepEqual(conversationArgs({ connector: "teams", selection: "scope-t", types: ["message.reply"] }), ["scope-t", "--types", "message.reply"]);
  assert.deepEqual(defaultTypes("teams"), ["message.new", "message.reply", "message.edited"]);
});

test("an Exangelos events wake (reason capitalised as the daemon sends it) is taken and acknowledged", () => {
  for (const reason of ["Events", "events"]) {
    const t = takeWake(new Map(), { source: "exangelos", reason, subscription: "s", events: [{ number: 1, type: "message.new" }], through: 1 });
    assert.equal(t.notice, false);
    assert.equal(t.ack, true);
    assert.equal(t.fresh.length, 1);
  }
  assert.equal(takeWake(new Map(), { source: "exangelos", reason: "Paused", subscription: "s", events: [{ number: 1, type: "message.new" }], through: 1 }).notice, true);
});

test("missing and foreign wake sources cannot authorize work or move the cursor", () => {
  for (const source of [undefined, "", "other"]) {
    for (const reason of ["Events", "Suspended", undefined]) {
      const item = takeWake(new Map([["s", 2]]), { subscription:"s", source, reason,
        events:[{number:55, type:"message.new"}], through:99 });
      assert.deepEqual(item, { fresh:[], through:2, seen:2, notice:false, manual:false, ack:false, advance:false, real:false });
    }
  }
});
