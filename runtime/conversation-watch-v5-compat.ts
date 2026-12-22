// Reports and coverage changes are journaled notes. Decisions use Desktop ask cards.
import { acceptsWake, segmentAtCutoff, excerpts, scratchProject, summaryBrief, topicText, topicLink } from "./conversation-watch-support/events.ts";
import { acknowledge, persistBatch, checkBacklog } from "./lib/pending-v1.ts";
import { note as workflowNote } from "./lib/report1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
// conversation-watch, version 2. Version 1 stays in conversation-watch.ts exactly as it was (the pilot run on version 1
// keeps replaying); when no v1 run is left unfinished, delete that file.
//
// Watch one Slack or Teams conversation (DM, channel or thread) through Exangelos and report new messages. Each wake
// runs a summary turn in one agent thread, delivers the summary to ownerThread (when given), and turns a question aimed
// at the requester into an ask.
//
// Start key: `<connector>/<selection as the caller has it>/`, e.g. `slack/https://example.slack.com/archives/D…/`. A
// key only stops an identical start twice. A link and a scope id for one conversation have different keys, so identity
// is decided inside the run: it subscribes pull-only, takes the connector's canonical subject (`slack:<hash>`, the subscription's
// `subject`), tags itself `conv:<subject>` and claims the conversation's lease (`conversation-watch/lease/<subject>` in
// the workflow store, claimed with an atomic update, so two runs that start together cannot both hold it). A run that
// finds a live holder skips, and its onEnd cancels its own subscription. The holder's onEnd frees the lease; a holder
// that is no longer live loses it to the next claimant. Runs of version 1 do not use leases, so they are not seen.
//
import { ack, cancelOwn, upkeep, Wake, type WakeEvent } from "./lib/exangelos.ts";
import { Sub2, retireLegacy, Retired, releaseLease, Admission } from "./lib/v2g-xng.ts";
import { claimLeaseStrict } from "./lib/lease-strict.ts";
import { msUntilOpen } from "./lib/hours.ts";
import { subscribePull, retargetToRun, cancelMarked } from "./lib/cw4-xng.ts";
import { conversationArgs, conversationTag, TEAMS_NOTE } from "./lib/v2h-pure.ts";

const { workflow, step, agent, ask, wait, sleep, title, tags, stop, skip, store } = safeRuntime(T3);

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
  readOnly: Schema.optional(Schema.Boolean), // legacy option; classification only
  hours: Schema.optional(HoursSchema),
  ownerThread: Schema.optional(Schema.String),
  until: Schema.optional(Schema.String), // ISO time
  project: Schema.optional(Schema.String), // project for the summary agent; default "No project"
  replaces: Schema.optional(Schema.Array(Schema.String)), // legacy subscription ids on the same subject (migration)
  remindAfter: Schema.optional(Schema.String), // how long "remind tomorrow" waits; default "1 day"
});
type Payload = typeof Payload.Type;

const Question = Schema.Struct({ question: Schema.String, author: Schema.String, link: Schema.NullOr(Schema.String) });
const Summary = Schema.Struct({
  report: Schema.Boolean, // false when nothing new is worth reporting (e.g. only his own messages)
  summary: Schema.String,
  questions: Schema.Array(Question),
});
const Clock = Schema.Struct({ now: Schema.Number, untilMs: Schema.NullOr(Schema.Number), openInMs: Schema.Number });

const what = (p: Payload) => p.label ?? `${p.connector} ${p.selection}`;
const lastSummary = (runId: string) => store.entry(`${NAME}/last/${runId}`, Schema.String);

const onEnd = (_p: Payload, end: { id: string }) =>
  Effect.gen(function* () {
    yield* releaseLease(NAME, end.id);
    yield* cancelOwn(end.id);
    yield* cancelMarked(NAME, end.id);
  });

const body = Effect.fn(function* (p: Payload, run: { id: string }) {
  yield* title(`Watch: ${what(p)}`);
  const admission = { until: p.until, onDeadline: (step: string) =>
    workflowNote({ workflow: NAME, runId: run.id, step: "setup-gap", thread: p.ownerThread },
      "Coverage gap during " + step + ". The connection did not recover before the watch deadline. Check the conversation for missed messages.", "warn") };
  const channel = `wake-${run.id}`;

  const sub = yield* step(
    "subscribe",
    { reconnect: admission, returns: Sub2, retry: RETRY },
    subscribePull({ runId: run.id, workflow: NAME, connector: p.connector, args: conversationArgs(p), intent: `${p.intent} (workflow ${NAME})`, until: p.until, similarOk: p.replaces ? [...p.replaces] : undefined }),
  );
  // Exangelos refused the subscription as a near-duplicate of another live run's: that run watches the conversation.
  if (sub.duplicateOf) return yield* skip(`run ${sub.duplicateOf} already watches ${what(p)}`);
  const tag = conversationTag(sub.subject);
  yield* tags(["conversation-watch", p.connector, tag, ...(p.ownerThread ? [`owner:${p.ownerThread}`] : [])]);
  // One watcher per conversation: the run that claims the lease first watches it; a run that finds a live holder skips.
  const admit = yield* step("admit", { reconnect: admission, returns: Admission, retry: RETRY }, claimLeaseStrict({ workflow: NAME, subject: sub.subject, runId: run.id }));
  if (!admit.admitted) return yield* skip(`run ${admit.holder} already watches ${sub.subject}`);
  // The subscription was made pull-only so it wakes nobody until this run holds the lease: another lease user that
  // checks in between finds no delivering watcher it would have to step aside for. Only now does it wake this run.
  yield* step("retarget", { reconnect: admission, returns: Schema.Void, retry: RETRY }, retargetToRun({ sub: sub.id, runId: run.id, workflow: NAME, channel }));

  yield* step("started", { returns: Schema.Number }, Effect.sync(() => Date.now()));
  const deliver = (name: string, text: string) =>
    workflowNote({ thread: p.ownerThread, workflow: NAME, runId: run.id, step: name }, text.slice(0, 3500));
  yield* workflowNote({ workflow: NAME, runId: run.id, step: "announce", thread: p.ownerThread }, `Now watching ${what(p)} (Exangelos ${sub.id}). Updates will appear in the workflow journal.`);

  const handled = new Map<string, number>();
  const warn = (step: string, text: string) =>
    workflowNote({ workflow: NAME, runId: run.id, step, thread: p.ownerThread }, text, "warn");
  const cutoffGaps = new Set<string>();
  let batch: WakeEvent[] = [];
  let batchReal = false; // the batch holds an event that a real Exangelos wake brought
  let questionNo = 0;
  let retireNo = 0;
  let retired = false;

  const absorb = (wake: Wake, at: string) =>
    Effect.gen(function* () {
      // Only this run's own subscription speaks here: a wake that names another subscription is not taken or acknowledged.
      if (!acceptsWake(wake, sub.id, p.connector, sub.subject)) return;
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
      // A hand-sent wake (source "manual", e.g. a test or a re-check) has no Exangelos events to acknowledge, and its
      // event numbers must not move the cursor that real events are judged by.
      if (t.ack) yield* persistBatch(at, wake.subscription, t.through, t.fresh);
      if (t.ack) yield* acknowledge(at, wake.subscription, p.until,
        step(`ack-${at}`, { reconnect: true, returns: Schema.Void, retry: RETRY }, ack(wake.subscription, t.through)), warn);
      if (t.advance) handled.set(wake.subscription, t.through);
    });

  // Take wakes from the channel until a read finds none, or `max` reads when given (the gather after a wake is bounded
  // so a steady trickle cannot postpone the summary; the window drain is not).
  const drain = (at: string, max: number | null, timeout: string) =>
    Effect.gen(function* () {
      for (let j = 1; max === null || j <= max; j++) {
        if (cutoffGaps.has(sub.id)) return;
        const more = yield* wait(`drain-${at}-${j}`, { channel, returns: Wake, timeout });
        if (Option.isNone(more)) return;
        yield* absorb(more.value, `${at}-${j}`);
      }
    });

  // A deadline alone must never start a reader.
  const finish = Effect.fn(function* (reason: string) {
    if (reason === "until passed") {
      yield* drain("final", null, "1 second");
      yield* checkBacklog(sub.id, warn);
    }
    if (batch.length) {
      const brief = summaryBrief(p.intent, batch);
      const final = yield* agent("pending-events", { runtimeMode: "auto",
        project: p.project ?? scratchProject(), title: `Watch: ${what(p)}`, brief, returns: Summary,
      });
      if (final.value.report) yield* deliver("final-deliver", `Pending events for ${what(p)} (${reason}):\n\n${topicText(final.value.summary)}`);
    }
    return yield* stop(reason);
  });
  const reconnectWatch = { until: p.until, onDeadline: (step: string) => Effect.gen(function* () {
    const message = "Coverage gap on " + sub.id + " during " + step +
      ". The connection did not recover before the deadline. Messages in the connector backlog may be missing.";
    yield* workflowNote({ workflow: NAME, runId: run.id, step: "offline-deadline", thread: p.ownerThread }, message, "warn");
    return yield* finish("until passed");
  }) };


  for (let i = 1; i <= MAX_WAKES; i++) {
    const clock = yield* step(
      `clock-${i}`,
      { returns: Clock },
      Effect.sync(() => ({ now: Date.now(), untilMs: p.until ? Date.parse(p.until) : null, openInMs: p.hours ? msUntilOpen(Date.now(), p.hours) : 0 })),
    );
    const left = clock.untilMs === null ? null : clock.untilMs - clock.now;
    if (left !== null && left <= 0) return yield* finish("until passed");

    // Batch until the window opens; wakes keep buffering on the channel meanwhile, and are taken in before summarising.
    if (batch.length && clock.openInMs > 0) {
      yield* sleep(`window-${i}`, Duration.millis(left === null ? clock.openInMs : Math.min(clock.openInMs, left)));
      yield* drain(`late-${i}`, null, "1 second");
      continue;
    }

    if (batch.length) {
      const brief = summaryBrief(p.intent, batch);
      const done = yield* agent(`summary-${i}`, { runtimeMode: "auto", project: p.project ?? scratchProject(), title: `Watch: ${what(p)}`, brief, returns: Summary });
      const real = batchReal;
      batch = [];
      batchReal = false;
      yield* step(`remember-${i}`, { returns: Schema.Void }, Effect.suspend(() => lastSummary(run.id).set(topicText(done.value.summary))));
      if (done.value.report) {
        const note = p.connector === "teams" ? `${TEAMS_NOTE}\n\n` : "";
        yield* deliver(`deliver-${i}`, `${what(p)}:\n\n${note}${topicText(done.value.summary)}`);
        // Retire a legacy subscription only after a delivery that a real connector event caused.
        if (p.replaces?.length && real && !retired) {
          retireNo++;
          const done2 = yield* step(`retire-legacy-${retireNo}`, { returns: Schema.Array(Retired) }, retireLegacy(p.replaces));
          retired = done2.every((r) => r.cancelled);
          // A legacy watcher that could not be cancelled keeps delivering next to this one: record a report once.
          if (!retired && retireNo === 1) {
            const left = done2.filter((r) => !r.cancelled).map((r) => `${r.id} (${r.state}${r.note ? `: ${r.note}` : ""})`);
            yield* deliver("retire-note", `${what(p)}: the old Exangelos subscription could not be cancelled and may deliver twice: ${left.join(", ")}. Cancel it by hand (exangelos cancel <id>). This watch retries after its next delivery.`);
          }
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
          yield* sleep(`remind-${questionNo}`, p.remindAfter ?? "1 day");
          answer = yield* ask(`question-${questionNo}-again`, {
            title: `Reminder: ${topicText(q.author)} asks in ${what(p)}: ${topicText(q.question)}`.slice(0, 300),
            kind: "question",
            choices: ["handled", "stop watching"],
            data: { link: topicLink(q.link), run: run.id },
            timeout: "2 days",
          });
        }
        if (Option.isSome(answer) && answer.value.choice === "stop watching") return yield* finish("Stopped by user");
      }
      continue;
    }

    yield* step(`upkeep-${i}`, { reconnect: reconnectWatch, returns: Schema.String, retry: RETRY }, upkeep(sub.id, p.until));
    const remaining = clock.untilMs === null ? null :
      yield* step(`remaining-${i}`, { returns: Schema.Number }, Effect.sync(() => clock.untilMs! - Date.now()));
    if (remaining !== null && remaining <= 0) return yield* finish("until passed");
    const timeout = remaining === null ? "12 hours" : Duration.millis(Math.min(remaining, 12 * 3_600_000));
    const woke = yield* wait(`wake-${i}`, { channel, returns: Wake, timeout });
    if (Option.isNone(woke)) continue;
    yield* absorb(woke.value, `${i}-0`);
    // Gather wakes that arrived together into one batch.
    yield* drain(`${i}`, 20, "20 seconds");
  }
  return yield* finish("wake limit");
});

export const conversationWatchV2 = workflow(NAME, { version: 5, payload: Payload, onEnd, asks: { question: "Question for you" } }, body);
