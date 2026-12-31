// A status is the current situation. Reports with lasting detail belong in note().
// Instantiate inside the workflow body. Write from its serial coordinator, never
// from a step. Independent parallel writers need distinct, stable branch names.
export type StatusState = "working" | "waiting" | "blocked" | "done";
export type StatusFact = { label: string; value: string; ok: boolean | null };
export type StatusWatch = {
  channel: string;
  controls: boolean;
  monitorOnly: boolean;
  cancelStopsRun?: boolean;
  connector?: string;
};
// needsPerson: the run waits for something only the person it belongs to can do, and no question about it is open.
// Leave it out while a question is open or when somebody else is awaited.
type Details = { about?: string; facts?: readonly StatusFact[]; watch?: StatusWatch; needsPerson?: boolean };
const Status = Schema.Struct({
  schema: Schema.Literals(["t3wf/status"]),
  v: Schema.Literals([1]),
  about: Schema.String,
  now: Schema.String,
  state: Schema.Literals(["working", "waiting", "blocked", "done"]),
  facts: Schema.optional(Schema.Array(Schema.Struct({
    label: Schema.String, value: Schema.String, ok: Schema.NullOr(Schema.Boolean),
  }))),
  watch: Schema.optional(Schema.Struct({
    channel: Schema.String, controls: Schema.Boolean, monitorOnly: Schema.Boolean,
    cancelStopsRun: Schema.optional(Schema.Boolean), connector: Schema.optional(Schema.String),
  })),
  needsPerson: Schema.optional(Schema.Literals([true])),
  at: Schema.String,
});

// Bound the escaped record as well as the visible text. Never shorten a routing key.
function line(text: string, limit: number) {
  // Even a human-provided title or a release ref can contain a pasted ID.
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, " ").trim().toWellFormed()
    .replace(/\bsub_[a-z0-9_-]+/gi, "subscription")
    .replace(/[0-9a-f]{32,64}|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "reference");
  return clean.length <= limit ? clean : clean.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…";
}

function binding(w?: StatusWatch) {
  if (!w || !w.channel || w.channel.length > 256 || /[\s\u0000-\u001f]/u.test(w.channel) ||
      (w.connector !== undefined && !/^[\w.-]{1,64}$/.test(w.connector))) return undefined;
  return {
    channel: w.channel, controls: w.controls === true, monitorOnly: w.monitorOnly === true,
    ...(w.cancelStopsRun === undefined ? {} : { cancelStopsRun: w.cancelStopsRun }),
    ...(w.connector === undefined ? {} : { connector: w.connector }),
  };
}

export function createStatus(about: string, branch?: string) {
  if (branch !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(branch)) throw Error("Invalid status branch");
  const prefix = branch ? "status/" + branch + "-" : "status/";
  let previous = "";
  let changes = 0;
  type Snapshot = { state: StatusState; now: string; about: string; facts?: StatusFact[]; watch?: StatusWatch; needsPerson?: true };
  let current: Snapshot | undefined;
  let beforeWait: Snapshot | undefined;
  const write = Effect.fn(function* (snapshot: Snapshot) {
    const key = JSON.stringify(snapshot);
    if (previous === key) return;
    yield* T3.step(prefix + ++changes, { returns: Status }, Effect.sync(() => ({
      schema: "t3wf/status" as const, v: 1 as const, ...snapshot, at: new Date(Date.now()).toISOString(),
    })));
    previous = key;
    current = snapshot;
  });
  const report = Effect.fn(function* (state: StatusState, now: string, details: Details = {}) {
    const facts = details.facts?.slice(0, 8).map(f => ({
      label: line(f.label, 32), value: line(f.value, 96), ok: f.ok,
    }));
    const watch = binding(details.watch);
    beforeWait = undefined;
    yield* write({
      about: line(details.about ?? about, 96) || "Workflow", now: line(now, 96) || state, state,
      ...(facts?.length ? { facts } : {}), ...(watch ? { watch } : {}),
      ...(details.needsPerson === true ? { needsPerson: true as const } : {}),
    });
  });
  // A durable retry may suspend any business phase. Keep its known facts and
  // watch, and resume the phase once, even after several identical waits. Such
  // a wait ends by itself, so nobody is needed until the phase is back.
  return Object.assign(report, {
    hold: Effect.fn(function* (now: string) {
      if (!current) return;
      beforeWait ??= current;
      const { needsPerson: _, ...known } = current;
      yield* write({ ...known, state: "waiting", now: line(now, 96) });
    }),
    restore: Effect.fn(function* () {
      if (beforeWait) yield* write(beforeWait);
      beforeWait = undefined;
    }),
  });
}
export type StatusReporter = ReturnType<typeof createStatus>;
