import { createStatus } from "./lib/status1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
// Enable after review with t3 workflow store set operation-watch/enabled true.
// The clock only schedules assessments. A slow checker cannot block checks of other workers.
// A stopped check is advisory. No action targets the underlying run, its thread or its approvals.
import { activeOperations } from "./lib/operation-progress-v2.ts";
import { minute, due, eligible, identity, interval, sample } from "./lib/operation-watch-v1.ts";
import { wakeOwner } from "./lib/owner-wake-v1.ts";
import { hostNotice, unacceptedHost } from "./lib/host-notice-v1.ts";
const { workflow, step, store, start, runs, title, skip, stop, Tick, every } = safeRuntime(T3);
const enabled = store.entry("operation-watch/enabled", Schema.Boolean);
const Sample = Schema.Struct({
  kind: Schema.Literals(["agent", "validation", "command"]), elapsedMinutes: Schema.Number,
  quietMinutes: Schema.NullOr(Schema.Number), items: Schema.Number, failed: Schema.Number, running: Schema.Number,
});
const State = Schema.Struct({ sample: Sample, alerted: Schema.Boolean, unavailable: Schema.Boolean });
const Target = Schema.Struct({ id: Schema.String });
const Reading = Schema.Struct({
  label: Schema.String, period: Schema.Number, current: Sample, previous: Schema.NullOr(State),
});
const inventory = () => Effect.tryPromise({ try: () => activeOperations(), catch: () => new Error("Cannot read local workflow progress") });
const on = () => Effect.map(enabled.get, v => Option.isSome(v) && v.value);

export const check = workflow("operation-check", { version: 16, payload: Target }, Effect.fn(function* (p: typeof Target.Type) {
  const state = store.entry("operation-watch/sample/" + p.id, State);
  const reading = yield* step("observe", { returns: Schema.NullOr(Reading) }, Effect.gen(function* () {
    if (!(yield* on())) return null;
    const op = (yield* inventory()).find(x => identity(x) === p.id);
    const now = Date.now();
    if (!op || !eligible(op, now)) return null;
    const before = yield* state.get;
    return { label: `${op.workflow} · ${op.step} · run ${op.run}`, period: interval(op),
      current: sample(op, now), previous: Option.isSome(before) ? before.value : null };
  }));
  if (!reading) return yield* skip("Operation ended or monitoring disabled");
  yield* title("Checking " + reading.label);
  const quietMinutes = yield* step("confirm", { returns: Schema.NullOr(Schema.Number) }, Effect.gen(function* () {
    if (!(yield* on())) return null;
    const op = (yield* inventory()).find(x => identity(x) === p.id);
    if (!op) return null;
    const latest = sample(op, Date.now());
    const previous = reading.previous?.sample ?? null;
    const stalled = latest.kind === "validation"
      ? latest.quietMinutes !== null && latest.quietMinutes >= reading.period / minute
      : previous !== null && previous.quietMinutes !== null && latest.quietMinutes !== null &&
        latest.quietMinutes >= 2 * reading.period / minute &&
        [previous, reading.current].every(observation => observation.quietMinutes !== null &&
          latest.items === observation.items && latest.failed === observation.failed &&
          latest.running === observation.running);
    yield* state.set({ sample: latest, alerted: stalled, unavailable: false });
    return stalled && !reading.previous?.alerted ? latest.quietMinutes : null;
  }));
  if (quietMinutes !== null) {
    yield* title("Possible stall · " + reading.label);
    // Quiet observations are skipped. Only surface the first indication of a stall.
    const status = createStatus("Operation progress");
    yield* status("blocked", "No recent activity detected", {
      facts: [{label: "Minutes without activity", value: String(quietMinutes), ok: null}],
    });
    return yield* stop(`${reading.label} has shown no recorded activity for ${quietMinutes} minutes. Check the original run for a pending tool or delegate before intervening. The operation continues.` +
      (reading.current.kind === "validation" ? " It holds the shared validation slot." : ""));
  }
  return yield* skip("No new stall indication");
}));

// T3 updates itself, and the installer refuses a version that nobody checked. Tell the thread that manages workflow releases once
// per version, never a person. Off until t3 workflow store set operation-watch/release-thread '"<thread ID>"'.
const releaseThread = store.entry("operation-watch/release-thread", Schema.String);
const tellRelease = Effect.gen(function* () {
  const owner = yield* releaseThread.get;
  if (Option.isNone(owner)) return null;
  const version = yield* Effect.try(() => unacceptedHost());
  if (version === null) return null;
  const told = store.entry("operation-watch/told-host/" + version, Schema.Boolean);
  if (Option.isSome(yield* told.get)) return null;
  // Not this run's ID: the next tick repeats an unconfirmed message under the same delivery ID, and T3 keeps the first.
  const result = yield* Effect.tryPromise({ try: () => wakeOwner(hostNotice(version, owner.value)), catch: () => new Error("Notice failed") });
  if (result === "queued") yield* told.set(true);
  return result;
});

export const clock = workflow("operation-watch", {
  version: 16, concurrency: 1, payload: Tick, triggers: [every("5 minutes")],
}, Effect.fn(function* () {
  // A check that fails says nothing and is tried again at the next tick.
  yield* step.try("host", { returns: Schema.NullOr(Schema.String) }, Effect.orElseSucceed(tellRelease, () => null));
  const scheduled = yield* step("scan", { returns: Schema.Number }, Effect.gen(function* () {
    if (!(yield* on())) return 0;
    const active = yield* inventory();
    const ids = new Set(active.map(identity));
    const prefix = "operation-watch/sample/";
    for (const { key } of yield* store.entries(prefix, State)) {
      if (!ids.has(key.slice(prefix.length))) yield* store.entry(key, State).delete;
    }
    const now = Date.now();
    let count = 0;
    for (const op of active) {
      if (!eligible(op, now)) continue;
      const id = identity(op);
      const keyPrefix = "operation-check/" + id + "/";
      if (!due(op, now, yield* runs({ workflow: check, keyPrefix }))) continue;
      yield* start(check, { id }, { key: keyPrefix + Math.floor(now / interval(op)) });
      count++;
    }
    return count;
  }));
  if (!scheduled) return yield* skip("No progress checks due");
  const status = createStatus("Operation progress");
  yield* status("done", scheduled === 1 ? "Progress check scheduled" : "Progress checks scheduled", {
    facts: [{label: "Checks scheduled", value: String(scheduled), ok: null}],
  });
  return scheduled;
}));
