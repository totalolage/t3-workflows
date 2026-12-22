// Reports and coverage changes are journaled notes. Decisions use Desktop ask cards.
import { acceptsWake, segmentAtCutoff, excerpts, scratchProject, summaryBrief, topicText, topicLink } from "./conversation-watch-support/events.ts";
import { acknowledge, persistBatch, checkBacklog } from "./lib/pending-v1.ts";
import { note as workflowNote } from "./lib/report1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
// Watch one Slack or Teams conversation (DM, channel or thread) through Exangelos and report new messages.
// One run per conversation: start it with key `<connector>/<selection>/` (see bin/start-conversation-watch.sh);
// a second run on the same conversation skips itself. Each wake runs a read-only summary turn in one agent thread,
// delivers the summary in the workflow journal, and turns a decision request into an ask.
import { ack, cancelOwn, xng, subscribe, Sub, upkeep, Wake, type WakeEvent } from "./lib/exangelos.ts";
import { msUntilOpen } from "./lib/hours.ts";

const { workflow, step, agent, ask, wait, sleep, title, tags, stop, skip, runs, store } = safeRuntime(T3);

const RETRY = { times: 4, schedule: Schedule.exponential("10 seconds") };
const NAME = "conversation-watch";
const MAX_WAKES = 2000;

const HoursSchema = Schema.Struct({
  days: Schema.Array(Schema.Number), // 0 = Sunday
  start: Schema.String, // "09:00"
  end: Schema.String, // "18:00"
  timeZone: Schema.String, // IANA time zone
});

const Payload = Schema.Struct({
  connector: Schema.Literals(["slack", "teams"]),
  selection: Schema.String, // the connector's main parameter: a conversation/thread link or an existing scope-<hash>
  scope: Schema.optional(Schema.String), // e.g. "replies" for a Slack thread
  label: Schema.optional(Schema.String), // human name, e.g. "Slack project discussion"
  types: Schema.optional(Schema.Array(Schema.String)),
  intent: Schema.String,
  readOnly: Schema.optional(Schema.Boolean), // default true
  hours: Schema.optional(HoursSchema),
  ownerThread: Schema.optional(Schema.String),
  until: Schema.optional(Schema.String), // ISO time
  project: Schema.optional(Schema.String), // project for the summary agent; default "No project"
  replaces: Schema.optional(Schema.Array(Schema.String)), // legacy subscription ids on the same subject (migration)
});
type Payload = typeof Payload.Type;

const Question = Schema.Struct({ question: Schema.String, author: Schema.String, link: Schema.NullOr(Schema.String) });
const Summary = Schema.Struct({
  report: Schema.Boolean, // false when nothing new is worth reporting (e.g. only his own messages)
  summary: Schema.String,
  questions: Schema.Array(Question),
});
const Clock = Schema.Struct({ now: Schema.Number, untilMs: Schema.NullOr(Schema.Number), openInMs: Schema.Number });

const defaultTypes = (c: Payload["connector"], scope?: string) =>
  c === "slack"
    ? scope === "replies"
      ? ["thread.reply", "message.edited"]
      : ["message.new", "thread.reply", "message.edited"]
    : ["message.new", "message.reply", "message.edited"];

const convTag = (p: Payload) => `conv:${p.connector}:${p.selection}`;
const what = (p: Payload) => p.label ?? `${p.connector} ${p.selection}`;
// Cancel the legacy subscriptions this run replaces, once its first delivery reached the owner thread.
const retire = (ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => Effect.orElseSucceed(Effect.map(xng(["cancel", id]), () => `${id} cancelled`), () => `${id} not cancelled`));
const lastSummary = (runId: string) => store.entry(`${NAME}/last/${runId}`, Schema.String);

const onEnd = (_p: Payload, end: { id: string }) => cancelOwn(end.id);

const body = Effect.fn(function* (p: Payload, run: { id: string }) {
  yield* title(`Watch: ${what(p)}`);
  yield* tags(["conversation-watch", p.connector, convTag(p), ...(p.ownerThread ? [`owner:${p.ownerThread}`] : [])]);
  const admission = { until: p.until, onDeadline: (step: string) =>
    workflowNote({ workflow: NAME, runId: run.id, step: "setup-gap", thread: p.ownerThread },
      "Coverage gap during " + step + ". The connection did not recover before the watch deadline. Check the conversation for missed messages.", "warn") };
  const channel = `wake-${run.id}`;

  const twin = yield* step(
    "single-run",
    { returns: Schema.NullOr(Schema.String) },
    Effect.map(runs({ workflow: NAME, tag: convTag(p) }), (rs) => {
      // The oldest live run on the conversation wins, so two runs started together never both skip.
      const live = rs
        .filter((r) => r.id === run.id || ["running", "waiting", "paused"].includes(r.status))
        .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)) || a.id.localeCompare(b.id));
      return live[0] && live[0].id !== run.id ? live[0].id : null;
    }),
  );
  if (twin) return yield* skip(`run ${twin} already watches ${p.connector} ${p.selection}`);

  const args = [p.selection, ...(p.scope ? [`scope=${p.scope}`] : []), "--types", (p.types ?? defaultTypes(p.connector, p.scope)).join(",")];
  const sub = yield* step(
    "subscribe",
    { reconnect: admission, returns: Sub, retry: RETRY },
    subscribe({ runId: run.id, workflow: NAME, channel, connector: p.connector, args, intent: `${p.intent} (workflow ${NAME})`, until: p.until, similarOk: p.replaces ? [...p.replaces] : undefined }),
  );
  yield* workflowNote({ workflow: NAME, runId: run.id, step: "announce", thread: p.ownerThread }, `Monitoring with Exangelos ${sub.id}.`);

  const handled = new Map<string, number>();
  const warn = (step: string, text: string) =>
    workflowNote({ workflow: NAME, runId: run.id, step, thread: p.ownerThread }, text, "warn");
  const cutoffGaps = new Set<string>();
  let batch: WakeEvent[] = [];
  let questionNo = 0;
  let retired = false;
  let batchReal = false;

  const takeWake = (wake: Wake, i: number | "final", j: number) =>
    Effect.gen(function* () {
      if (!acceptsWake(wake, sub.id, p.connector)) return;
      const at = `${i}-${j}`;
      if (cutoffGaps.has(sub.id)) return;
      const late = p.until && (yield* step(`late-${at}`, { returns: Schema.Boolean }, Effect.sync(() => Date.now() >= Date.parse(p.until!))));
      const { part: t, gap } = segmentAtCutoff(handled, wake, late ? p.until : undefined);
      if (gap) {
        cutoffGaps.add(sub.id);
        yield* workflowNote({ workflow: NAME, runId: run.id, step: "cutoff-gap-" + at, thread: p.ownerThread }, gap, "warn");
      }
      if (!t) return;
      batch = batch.concat(excerpts(t.fresh, p));
      if (t.real) batchReal = true;
      if (t.ack) {
        yield* persistBatch(`${i}-${j}`, wake.subscription, t.through, t.fresh);
        yield* acknowledge(at, wake.subscription, p.until,
        step(`ack-${i}-${j}`, { reconnect: true, returns: Schema.Void, retry: RETRY }, ack(wake.subscription, t.through)), warn);
      }
      if (t.advance) handled.set(wake.subscription, t.through);
    });

  const finish = Effect.fn(function* () {
    for (let j = 1; !cutoffGaps.has(sub.id); j++) {
      const last = yield* wait(`drain-final-${j}`, { channel, returns: Wake, timeout: "1 second" });
      if (Option.isNone(last)) break;
      yield* takeWake(last.value, "final", j);
    }
    yield* checkBacklog(sub.id, warn);
    if (batch.length) {
      const brief = summaryBrief(p.intent, batch);
      const final = yield* agent("pending-events", { runtimeMode: "auto", project: p.project ?? scratchProject(), title: `Watch: ${what(p)}`, brief, returns: Summary });
      if (final.value.report) yield* workflowNote({ workflow: NAME, runId: run.id, step: "final-deliver", thread: p.ownerThread }, `Pending updates for ${what(p)}\n\n${topicText(final.value.summary)}`.slice(0, 3500));
    }
    return yield* stop("until passed");
  });
  const reconnectWatch = { until: p.until, onDeadline: (step: string) => Effect.gen(function* () {
    const message = "Coverage gap on " + sub.id + " during " + step +
      ". The connection did not recover before the deadline. Messages in the connector backlog may be missing.";
    yield* workflowNote({ workflow: NAME, runId: run.id, step: "offline-deadline", thread: p.ownerThread }, message, "warn");
    return yield* finish();
  }) };


  for (let i = 1; i <= MAX_WAKES; i++) {
    const clock = yield* step(
      `clock-${i}`,
      { returns: Clock },
      Effect.sync(() => ({ now: Date.now(), untilMs: p.until ? Date.parse(p.until) : null, openInMs: p.hours ? msUntilOpen(Date.now(), p.hours) : 0 })),
    );
    const left = clock.untilMs === null ? null : clock.untilMs - clock.now;
    if (left !== null && left <= 0) return yield* finish();

    // Batch until the window opens; wakes keep buffering on the channel meanwhile.
    if (batch.length && clock.openInMs > 0) {
      yield* sleep(`window-${i}`, Duration.millis(left === null ? clock.openInMs : Math.min(clock.openInMs, left)));
      continue;
    }

    if (batch.length) {
      const brief = summaryBrief(p.intent, batch);
      const done = yield* agent(`summary-${i}`, { runtimeMode: "auto", project: p.project ?? scratchProject(), title: `Watch: ${what(p)}`, brief, returns: Summary });
      const real = batchReal;
      batch = [];
      batchReal = false;
      yield* step(`remember-${i}`, { returns: Schema.Void }, lastSummary(run.id).set(topicText(done.value.summary)));
      if (done.value.report) {
        yield* workflowNote({ workflow: NAME, runId: run.id, step: `deliver-${i}`, thread: p.ownerThread },
          `${what(p)}\n\n${topicText(done.value.summary)}`.slice(0, 3500));
        if (p.replaces?.length && real && !retired) {
          yield* step(`retire-legacy`, { returns: Schema.Array(Schema.String) }, retire(p.replaces));
          retired = true;
        }
      }
      for (const q of done.value.questions) {
        questionNo++;
        let answer = yield* ask(`question-${questionNo}`, {
          title: `${topicText(q.author)} asks in ${what(p)}: ${topicText(q.question)}`.slice(0, 300),
          kind: "question",
          choices: ["handled", "remind tomorrow", "stop watching"],
          data: { link: topicLink(q.link), run: run.id, ownerThread: p.ownerThread ?? null },
          timeout: "1 day",
        });
        if (Option.isSome(answer) && answer.value.choice === "remind tomorrow") {
          yield* sleep(`remind-${questionNo}`, "1 day");
          answer = yield* ask(`question-${questionNo}-again`, {
            title: `Reminder: ${topicText(q.author)} asks in ${what(p)}: ${topicText(q.question)}`.slice(0, 300),
            kind: "question",
            choices: ["handled", "stop watching"],
            data: { link: topicLink(q.link), run: run.id },
            timeout: "2 days",
          });
        }
        if (Option.isSome(answer) && answer.value.choice === "stop watching") return yield* stop("Stopped by user");
      }
      continue;
    }

    yield* step(`upkeep-${i}`, { reconnect: reconnectWatch, returns: Schema.String, retry: RETRY }, upkeep(sub.id, p.until));
    const remaining = clock.untilMs === null ? null :
      yield* step(`remaining-${i}`, { returns: Schema.Number }, Effect.sync(() => clock.untilMs! - Date.now()));
    if (remaining !== null && remaining <= 0) return yield* finish();
    const timeout = remaining === null ? "12 hours" : Duration.millis(Math.min(remaining, 12 * 3_600_000));
    const woke = yield* wait(`wake-${i}`, { channel, returns: Wake, timeout });
    if (Option.isNone(woke)) continue;
    yield* takeWake(woke.value, i, 0);
    // Gather wakes that arrived together into one batch.
    for (let j = 1; j <= 20; j++) {
      const more = yield* wait(`drain-${i}-${j}`, { channel, returns: Wake, timeout: "20 seconds" });
      if (Option.isNone(more)) break;
      yield* takeWake(more.value, i, j);
    }
  }
  return yield* stop("wake limit");
});

export const conversationWatch = workflow(NAME, { version: 1, payload: Payload, onEnd, asks: { question: "Question for you" } }, body);
