import { createHash } from "node:crypto";
import { listSubs, WakeEvent } from "./exangelos.ts";

// Keep each accepted segment in the private run journal before advancing its
// connector cursor. The record survives a budget stop and onEnd cancellation.
// Segments are keyed like their ack steps so recovery can use subscription and
// event number to deduplicate against delivered markers, even after replacement.
const Pending = Schema.Struct({
  subscription: Schema.String,
  through: Schema.Number,
  events: Schema.Array(WakeEvent),
});

export function persistBatch(key: string, subscription: string, through: number, events: readonly WakeEvent[]) {
  const batch = {subscription, through, events};
  const json = JSON.stringify(batch);
  if (json.length <= 7900) return T3.step("pending/" + key, { returns: Pending }, Effect.succeed(batch));

  // A step result over 8,000 characters is truncated in the persistent
  // inspection surface. Write ordered, bounded pieces before committing
  // their manifest. No acknowledgement is safe without the complete set.
  return Effect.gen(function* () {
    const bytes = Buffer.from(json);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const data = bytes.toString("base64");
    let parts = 0;
    for (let i=0; i<data.length; i+=7600) {
      const part = data.slice(i, i+7600);
      const saved = yield* T3.step("pending-part/" + key + "/" + parts, { returns: Schema.String }, Effect.succeed(part));
      if (saved !== part) throw Error("Stored connector segment does not match");
      parts++;
    }
    const manifest = { subscription, through, sha256, parts };
    if (JSON.stringify(manifest).length>7900) throw Error("Cannot preserve oversized connector identifier");
    const result = yield* T3.step("pending/" + key, { returns: Schema.Struct({
      subscription: Schema.String, through: Schema.Number, sha256: Schema.String, parts: Schema.Number,
    }) }, Effect.succeed(manifest));
    if (result.sha256 !== sha256 || result.parts !== parts) throw Error("Connector manifest does not match");
    return batch;
  });
}

// An ack is idempotent and must be allowed to finish after the deadline.
// Its receipt proves only that cursor, never coverage of the intervening gap.
// Both sides of the wait are journaled so replay cannot invent a new outage.
type Warn = (slug: string, text: string) => any;
export const acknowledge = (key: string, id: string, until: string | undefined, send: any, warn: Warn) =>
  Effect.gen(function* () {
    if (!until) return yield* send;
    const time = (side: string) =>
      T3.step("clock/ack/" + key + "/" + side, { returns: Schema.Number }, Effect.sync(() => Date.now()));
    const start = yield* time("start");
    yield* send;
    const end = yield* time("end");
    if (end >= Date.parse(until) && (start < Date.parse(until) || end - start >= 15_000))
      yield* warn("ack-gap-" + key, "Coverage gap on " + id +
        ". The acknowledgement completed after the deadline. Check the source for events missed while waiting.");
  });

// The workflow channel can be empty even while the daemon holds unread events.
export const backlogAtEnd = (row: any) => row?.lastNumber > row?.ackedThrough ||
  (row?.state?._tag === "Paused" && String(row.state.reason?._tag).startsWith("Backlog"));

export const checkBacklog = (id: string, warn: Warn) =>
  Effect.gen(function* () {
    const read = yield* T3.step.try("final-backlog", { returns: Schema.String }, Effect.map(listSubs, rows => {
      const row = rows.find(s => s.id === id);
      return !row ? "unknown" : backlogAtEnd(row) ? "pending" : "clear";
    }));
    if (read.outcome !== "done" || read.value !== "clear")
      yield* warn("final-backlog", "Coverage gap on " + id + (read.outcome === "done" && read.value === "pending"
        ? ". The connector still reports a backlog. Check for events missing from this report."
        : ". The connector backlog could not be verified at the deadline."));
  });

// A current branch, compare result or publication is not historical evidence.
// Bound each read on both sides. A sleeping host can return after the cutoff
// even when the lookup started in time. Keep real, dated events independent.
export const releaseEvidence = (until: string | undefined, id: string, warn: Warn) =>
  (key: string, read: any) => Effect.gen(function* () {
    if (!until) return yield* read;
    const inTime = (side: string) => T3.step("clock/evidence/" + key + "/" + side,
      { returns: Schema.Boolean }, Effect.sync(() => Date.now() < Date.parse(until)));
    if (yield* inTime("start")) {
      const result = yield* read;
      if (yield* inTime("end")) return result;
    }
    yield* warn("unconfirmed-" + key, "Coverage gap on " + id +
      ". Repository evidence was not confirmed by the deadline. The current repository cannot establish an earlier shipment.");
    return null;
  });
