// A status is the current situation. Reports with lasting detail belong in note().
// Instantiate inside the workflow body. Write from its serial coordinator, never
// from a step. Independent parallel writers need distinct, stable branch names.
import { statusIcon, type StatusIcon } from "./status-icons1.ts";

export type StatusState = "working" | "waiting" | "blocked" | "done";
export type StatusFact = { label: string; value: string; ok: boolean | null };
export type StatusWatch = {
  channel: string;
  controls: boolean;
  monitorOnly: boolean;
  cancelStopsRun?: boolean;
  connector?: string;
};
// What a waiting run waits for. lib/status-icons1.ts has the icon for each word.
const WAITS_FOR = [
  "review", // somebody's review of a change
  "approval", // a person's yes or decision
  "checks", // automatic checks of a change
  "pull-request", // a pull request that has to be merged, reopened or changed
  "dependency", // other work that has to be finished first
  "release", // a version or a deployment
  "qa", // a tester's result
  "reply", // an answer or a message
  "meeting", // a meeting to start or to end, or its record
  "machine", // a busy machine, the network, a quota or a free agent. It ends by itself
  "other", // none of these
] as const;
export type WaitsFor = typeof WAITS_FOR[number];
// needsPerson: the run waits for something only the person it belongs to can do, and no question about it is open.
// Leave it out while a question is open or when somebody else is awaited. An open question has no waitsFor either.
// waitsFor counts only in the state "waiting". In any other state, and for an unknown word, it is left out.
// at: when the record was written. since: when the wait began, if that was earlier.
// icon: a Lucide name for a situation that none of the words fits. Without it, or when it is no such name, the record gets the icon of
// `waitsFor`, or the one for the state "working".
type Details = { about?: string; facts?: readonly StatusFact[]; watch?: StatusWatch; needsPerson?: boolean; waitsFor?: WaitsFor; icon?: string };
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
  waitsFor: Schema.optional(Schema.Literals(WAITS_FOR)),
  icon: Schema.optional(Schema.Struct({ kind: Schema.Literals(["lucide"]), name: Schema.String })),
  at: Schema.String,
  since: Schema.optional(Schema.String),
});

// A wait that comes back within this time is still the same one, whatever came in between: a check, a busy machine, another short wait, or
// a new run that took over. Known limit: a wait for a review that begins again after such a quick fix counts from before the fix.
const SAME_WAIT = 15 * 60_000;
type Wait = Pick<typeof Status.Type, "state" | "now" | "waitsFor" | "needsPerson"> & { since: string; seen?: number }; // seen: when it was last on
// A run that waits without a word for it may have a question open, and a question neither keeps nor passes on a time.
const isWait = (w: Pick<Wait, "state" | "waitsFor" | "needsPerson">) => w.state === "waiting" && !!(w.waitsFor || w.needsPerson);
// Texts change between versions, so they count only where no word tells the wait.
const sameWait = (earlier: Omit<Wait, "since">, next: Omit<Wait, "since">) => isWait(next) && !!earlier.needsPerson === !!next.needsPerson &&
  (!earlier.waitsFor || earlier.waitsFor === next.waitsFor) && (!!earlier.waitsFor && earlier.waitsFor !== "other" || earlier.now === next.now);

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

const kindOfWork = (state: StatusState, details: Pick<Details, "waitsFor" | "icon">) => {
  const waitsFor = state === "waiting" && details.waitsFor && WAITS_FOR.includes(details.waitsFor) ? details.waitsFor : undefined;
  const icon = statusIcon(state === "working" ? state : waitsFor, details.icon);
  return { ...(waitsFor ? { waitsFor } : {}), ...(icon ? { icon } : {}) };
};

export function createStatus(about: string, branch?: string) {
  if (branch !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(branch)) throw Error("Invalid status branch");
  const prefix = branch ? "status/" + branch + "-" : "status/";
  let previous = "";
  let changes = 0;
  type Snapshot = { state: StatusState; now: string; about: string; facts?: StatusFact[]; watch?: StatusWatch; needsPerson?: true; waitsFor?: WaitsFor; icon?: StatusIcon };
  let current: Snapshot | undefined;
  let beforeWait: Snapshot | undefined;
  let begun = 0; // when this run wrote its first status
  let waits: Wait[] = [];
  let on: Wait | undefined; // the wait on record now
  const write = Effect.fn(function* (snapshot: Snapshot) {
    const key = JSON.stringify(snapshot);
    if (previous === key) return;
    const recent = (at: number) => waits.filter((w) => w === on || at - (w.seen ?? (begun || at)) <= SAME_WAIT);
    const record = yield* T3.step(prefix + ++changes, { returns: Status }, Effect.sync(() => {
      const now = Date.now(), at = new Date(now).toISOString(), since = recent(now).filter((w) => sameWait(w, snapshot)).map((w) => w.since).sort()[0];
      return { schema: "t3wf/status" as const, v: 1 as const, ...snapshot, at, ...(since < at ? { since } : {}) };
    }));
    const at = Date.parse(record.at);
    begun ||= at;
    waits = recent(at);
    if (on) on.seen = at;
    on = isWait(snapshot) ? { ...snapshot, since: record.since ?? record.at } : undefined;
    if (on) waits.push(on);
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
      ...kindOfWork(state, details),
    });
  });
  // A durable retry may suspend any business phase. Keep its known facts and
  // watch, and resume the phase once, even after several identical waits. Such
  // a wait ends by itself, so nobody is needed until the phase is back. It
  // waits for something of its own.
  return Object.assign(report, {
    // For a run that takes over from another: `earlier` is the last status of that one apart from "working", read in a step. When this run
    // reports the same wait within SAME_WAIT of its first status, the wait began when it did there. Anything else is ignored.
    continues: (earlier: unknown) => {
      const e = (earlier ?? {}) as Partial<typeof Status.Type>, start: unknown = e.since ?? e.at;
      const began = typeof start === "string" ? Date.parse(start) : NaN;
      if (e.state !== "waiting" || typeof e.now !== "string" || !Number.isFinite(began) || new Date(began).toISOString() !== start) return;
      const wait: Wait = { state: e.state, now: e.now, waitsFor: e.waitsFor, needsPerson: e.needsPerson, since: start };
      waits.push(wait);
      if (on && sameWait(wait, on) && wait.since < on.since) previous = ""; // the next report of it writes the earlier time
    },
    hold: Effect.fn(function* (now: string, details: Pick<Details, "waitsFor" | "icon"> = {}) {
      if (!current) return;
      beforeWait ??= current;
      const { needsPerson: _, waitsFor: __, icon: ___, ...known } = current;
      yield* write({ ...known, state: "waiting", now: line(now, 96), ...kindOfWork("waiting", details) });
    }),
    restore: Effect.fn(function* () {
      if (beforeWait) yield* write(beforeWait);
      beforeWait = undefined;
    }),
  });
}
export type StatusReporter = ReturnType<typeof createStatus>;
