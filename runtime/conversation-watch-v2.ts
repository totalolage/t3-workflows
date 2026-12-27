// Only a real message matched to an active subscriber can wake a working thread.
// Status, coverage reports, idle checks and ownerless watches remain passive.
import { acceptsWake, segmentAtCutoff, excerpts, scratchProject, topicText, type Excerpt } from "./conversation-watch-support/events.ts";
import { classificationBrief, deliveryParts, resolveMatches } from "./conversation-watch-support/context.ts";
import { deliverMatch, type Delivery } from "./conversation-watch-support/delivery.ts";
import { openRestarts } from "./conversation-watch-support/earlier.ts";
import { limitedAgent } from "./lib/agent-limits-v1.ts";
import { DRONE_RUN } from "./lib/drone1.ts";
import { acknowledge, persistBatch } from "./lib/pending-v1.ts";
import { retryDelay } from "./lib/reconnect-v1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
// Exangelos supplies events and T3 classifies their excerpts.
// Records its situation in plain words (lib/status1.ts), only from results already journaled. A person's pause is not a
// status: the subscription shows it. A start or an interruption is only a status too: a restored subscription continues
// from its cursor. The step "original-owner" stays: topic tooling reads it.
// Monitor lifecycle (lib/ml2-xng.ts): a pause by a person holds the watch with no resume, renew or replacement until a
// person resumes it; a cancel records itself under monitor-control/conversation-watch/<run>, records a report once and
// stops with reason "cancelled: ..."; a backlog pause is drained from the stored events, acknowledged, then resumed
// through the daemon's checked resume only (lib/ml2-ctl.ts). A failed upkeep step is retried with capped backoff until
// it works or the deadline passes.
//
// Watch one Slack or Teams conversation (DM, channel or thread) through Exangelos and report new messages. Each wake
// uses one read-only classifier for all enabled topics on an owned run. Only the workflow knows the delivery map.
// The first owner and each later subscriber have one store entry at conversation-watch/topics/<run>/<owner>.
// Unsubscribing disables just that entry. A match is queued after active work, never used to answer a question.
// This workflow never starts a question card or a reminder for incoming conversation messages.
//
// Start key: `<connector>/<selection as the caller has it>/`, e.g. `slack/https://example.slack.com/archives/D…/`. A
// key only stops an identical start twice. A link and a scope id for one conversation have different keys, so identity
// is decided inside the run: it subscribes pull-only, takes the connector's canonical subject (`slack:<hash>`, the subscription's
// `subject`), tags itself `conv:<subject>` and claims the conversation's lease (`conversation-watch/lease/<subject>` in
// the workflow store, claimed with an atomic update, so two runs that start together cannot both hold it). A run that
// finds a live holder skips, and its onEnd cancels its own subscription. The holder's onEnd frees the lease; a holder
// that is no longer live loses it to the next claimant.
//
import { note as workflowNote, noteText } from "./lib/report1.ts";
import { closeNotes, NoteRef } from "./lib/report-end1.ts";
import { createStatus } from "./lib/status1.ts";
import { ack, cancelOwn, Wake } from "./lib/exangelos.ts";
import { Sub2, retireLegacy, Retired, releaseLease, Admission } from "./lib/v2g-xng.ts";
import { claimLeaseStrict } from "./lib/lease-strict.ts";
import { msUntilOpen } from "./lib/hours.ts";
import { subscribePull, cancelMarked } from "./lib/cw4-xng.ts";
import { conversationArgs, conversationTag } from "./lib/v2h-pure.ts";
import { Health, finalObservation, guardSubscribe, pullBacklog, readLifecycle, recordCancel, retargetUnlessCancelled, upkeepConversation } from "./lib/ml2-xng.ts";
import { actionBy, backlogRange, isBacklog, isCancelled, isHeld, isLifecycle, isStalled, RESUMED, stopWho, whoText } from "./lib/ml2-pure.ts";

const { workflow, tracking, wait, sleep, title, tags, stop, skip, store } = safeRuntime(T3);

const RETRY = { times: 4, schedule: Schedule.exponential("10 seconds") };
const NAME = "conversation-watch";
const MAX_WAKES = 2000;
const UNSORTED = "These new messages could not be sorted. Check whether any of them concerns this thread and ignore the rest.";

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
});
type Payload = typeof Payload.Type;

const Clock = Schema.Struct({ now: Schema.Number, untilMs: Schema.NullOr(Schema.Number), openInMs: Schema.Number });

const what = (p: Payload) => p.label ?? `${p.connector} ${p.selection}`;
const service = (connector: string) => connector === "teams" ? "Teams" : "Slack";
const aboutOf = (p: Payload) => topicText(p.label ?? "").trim() || `${service(p.connector)} conversation`;
const lastSummary = (runId: string) => store.entry(`${NAME}/last/${runId}`, Schema.String);

const Topic = Schema.Struct({ intent: Schema.String, enabled: Schema.Boolean });
const Route = Schema.Struct({ owner: Schema.String, intent: Schema.String });
const topicPrefix = (id: string) => `conversation-watch/topics/${id}/`;
const routes = (id: string) => Effect.gen(function* () {
  const prefix = topicPrefix(id);
  const owners = new Map<string, string>();
  for (const { key, value } of yield* store.entries(prefix, Topic)) {
    const owner = key.slice(prefix.length);
    if (!owner || owner.includes("/")) continue;
    if (value.enabled && value.intent.trim()) owners.set(owner, value.intent);
    else owners.delete(owner);
  }
  return [...owners].map(([owner, intent]) => ({ owner, intent }));
});
// Older parents reference this name. Keep the name closed to new requests while
// their original, version-pinned handlers drain on online installations.
export const conversationTopicQuestion = workflow("conversation-topic-question", {
  version: 23, payload: Schema.Struct({}),
}, Effect.fn(function* () {
  const status = createStatus("Conversation watch");
  yield* status("done", "Incoming messages no longer create reminders");
  return yield* skip("Conversation reminders are retired");
}));

const SORT_WAIT_MS = 30 * 60_000;
const TopicResult = Schema.Struct({
  matches: Schema.Array(Schema.Struct({
    topic: Schema.String, event: Schema.Number, summary: Schema.String, uncertain: Schema.Boolean,
  })),
});

const onEnd = (_p: Payload, end: { id: string }) =>
  Effect.gen(function* () {
    yield* releaseLease(NAME, end.id);
    yield* cancelOwn(end.id);
    yield* cancelMarked(NAME, end.id);
  });

const body = Effect.fn(function* (p: Payload, run: { id: string }) {
  yield* title(`Watch: ${what(p)}`);
  const status = createStatus(aboutOf(p));
  const { step } = tracking(status);
  yield* status("working", "Starting the conversation watch");
  const shared = !!p.ownerThread;
  const link = /^https:\/\//i.test(p.selection) ? p.selection : "";
  const ownerTags = p.ownerThread ? [`owner:${p.ownerThread}`] : [];
  if (ownerTags.length) yield* tags([NAME, p.connector, ...ownerTags]);
  if (p.ownerThread) yield* T3.subject(link || { threadId: p.ownerThread });
  const admission = { until: p.until, onDeadline: (step: string) => Effect.gen(function* () {
    yield* workflowNote({ workflow: NAME, runId: run.id, step: "setup-gap", thread: p.ownerThread, inbox: true },
      noteText(`The watch never started, check yourself: ${aboutOf(p)}`, link, "", "The connection did not recover before the watch deadline (" + step + ")."), "warn");
    yield* status("done", "Could not start the watch before its deadline");
  }) };
  const channel = `wake-${run.id}`;

  const options = { runId: run.id, workflow: NAME, connector: p.connector, args: conversationArgs(p), intent: `${p.intent} (workflow ${NAME})`, until: p.until, similarOk: p.replaces ? [...p.replaces] : undefined };
  const sub = yield* step(
    "subscribe",
    { reconnect: admission, returns: Sub2, retry: RETRY },
    guardSubscribe({ workflow: NAME, runId: run.id, connector: p.connector }, subscribePull(options)),
  );
  // Exangelos refused the subscription as a near-duplicate of another live run's: that run watches the conversation.
  if (sub.duplicateOf) {
    yield* status("done", "Already watched by another run");
    return yield* skip(`run ${sub.duplicateOf} already watches ${what(p)}`);
  }
  const tag = conversationTag(sub.subject);
  yield* tags([NAME, p.connector, tag, ...ownerTags]);
  // One watcher per conversation: the run that claims the lease first watches it; a run that finds a live holder skips.
  const admit = yield* step("admit", { reconnect: admission, returns: Admission, retry: RETRY }, claimLeaseStrict({ workflow: NAME, subject: sub.subject, runId: run.id }));
  if (!admit.admitted) {
    yield* status("done", "Already watched by another run");
    return yield* skip(`run ${admit.holder} already watches ${sub.subject}`);
  }
  // The subscription was made pull-only so it wakes nobody until this run holds the lease: another lease user that
  // checks in between finds no delivering watcher it would have to step aside for. Only now does it wake this run.
  const target = yield* step("retarget", { reconnect: admission, returns: Schema.String, retry: RETRY }, retargetUnlessCancelled({ sub: sub.id, runId: run.id, workflow: NAME, channel }));
  if (isCancelled(target)) {
    const by = actionBy(target);
    yield* step("record-cancel", { returns: Schema.Void }, recordCancel(NAME, run.id, { connector: p.connector, subject: sub.subject, subscription: sub.id, by }));
    yield* workflowNote({ workflow: NAME, runId: run.id, step: "cancelled-before-start", thread: p.ownerThread, inbox: false },
      noteText(`The watch was cancelled before it started: ${aboutOf(p)}`, `Exangelos subscription ${sub.id} was cancelled by ${whoText(by)}.`), "warn");
    yield* status("done", "Watch cancelled before it started");
    return yield* stop(`cancelled: Exangelos subscription ${sub.id} was cancelled by ${stopWho(by)} before the watch started`);
  }

  // Only now does the subscription wake this run's channel.
  const situation = (state: "waiting" | "working" | "blocked" | "done", now: string) => status(state, now, {
    // An ended run stays joined to its subscription but no longer honours the controls.
    watch: { channel, controls: state !== "done", monitorOnly: true, cancelStopsRun: true, connector: p.connector },
  });
  let gap = false; // a coverage warning was recorded, so the end must not read as a complete watch
  yield* step("started", { returns: Schema.Number }, Effect.sync(() => Date.now()));
  if (p.ownerThread) {
    const owner = store.entry(topicPrefix(run.id) + p.ownerThread, Topic);
    yield* step("initial-topic", { returns: Schema.Void }, Effect.asVoid(owner.update(v =>
      Option.isSome(v) ? v.value : { intent: p.intent, enabled: true })));
    yield* step("original-owner", { returns: Schema.String }, Effect.succeed(p.ownerThread));
  }
  const direct = (name: string, text: string, level: "info" | "warn", inbox: boolean) =>
    workflowNote({ workflow: NAME, runId: run.id, step: name, thread: p.ownerThread, inbox }, text.slice(0, 3500), level);
  // Returns the slug of the inbox entry, if there is one.
  const statusNote = (name: string, text: string, inbox: boolean) => Effect.gen(function* () {
    if (!shared) {
      yield* direct(name, text, "warn", inbox);
      return inbox ? name : null;
    }
    const topics = yield* step(`notify-${name}`, { returns: Schema.Array(Route) }, routes(run.id));
    for (const [i, topic] of topics.entries()) {
      yield* workflowNote({ workflow: NAME, runId: run.id, step: `${name}-${i}`, thread: topic.owner, inbox: inbox && i === 0 }, // one inbox entry, not one per owner
        text.slice(0, 3500), "warn");
    }
    return inbox && topics.length ? `${name}-0` : null;
  });
  const gapNote = (name: string, text: string, inbox: boolean) => {
    gap = true;
    return statusNote(name, text, inbox);
  };
  const missing = `The last messages may be missing: ${aboutOf(p)}`;
  // The watch ends here, so nothing catches up later. Ask a person once per run, and not next to an open request to resume it.
  let missedTold = false;
  const missedNote = (name: string, text: string) => {
    const first = !missedTold && !resumeAsked;
    if (first) missedTold = true;
    return gapNote(name, noteText(`Check for missed messages yourself: ${aboutOf(p)}`, link, "", text), first);
  };
  const conversation = shared ? `the ${p.connector} conversation` : what(p);
  // Once this run is seen to watch the conversation, what earlier runs asked for is done. If they can't be read, their reports stay.
  let watching = false;
  const restartsOver = Effect.gen(function* () {
    if (watching) return;
    watching = true;
    const restarts = yield* step.try("earlier-reports", { returns: Schema.Array(NoteRef), retry: RETRY },
      openRestarts({ workflow: NAME, runId: run.id, subject: sub.subject, about: p.ownerThread && (link || p.ownerThread) }));
    if (restarts.outcome === "done") yield* closeNotes({ runId: run.id, slug: "restarted" }, restarts.value, "The conversation is watched again");
  });

  let current = sub.id;
  let recoveries = 0;
  // An interrupted subscription continues where it stopped, so its messages only arrive late. A replacement reports
  // nothing older than itself: only a person can find those. Ask once until a message arrives (see absorb).
  let replacedTold = false;
  const replacedNote = (name: string) => {
    const first = !replacedTold;
    replacedTold = true;
    return gapNote(name, noteText(`Check for missed messages yourself: ${aboutOf(p)}`, link, "",
    `The subscription ended and was replaced by ${current}, which cannot report earlier messages. The watch continues.`), first);
  };
  const handled = new Map<string, number>();
  let batch: Array<Excerpt & { source: string }> = [];
  let retireNo = 0;
  let retired = false;

  const retire = Effect.fn(function* () {
    if (p.replaces?.length && !retired) {
      retireNo++;
      const done2 = yield* step(`retire-legacy-${retireNo}`, { returns: Schema.Array(Retired) }, retireLegacy(p.replaces));
      retired = done2.every((r) => r.cancelled);
      // A legacy watcher that could not be cancelled keeps delivering next to this one: record a report once.
      if (!retired && retireNo === 1) {
        const left = done2.filter((r) => !r.cancelled).map((r) => `${r.id} (${r.state}${r.note ? `: ${r.note}` : ""})`);
        yield* statusNote("retire-note", noteText(`Updates may arrive twice: ${aboutOf(p)}`, `The old Exangelos subscription could not be cancelled and may deliver twice: ${left.join(", ")}. Cancel it by hand (exangelos cancel <id>). This watch retries after its next delivery.`), false);
      }
    }
  });
  // Rebuild these from journaled batches and results on replay. A Slack details
  // record can clarify an unseen match, but cannot notify the same owner twice.
  const reported = new Set<string>();
  // Only wait on a confirmed pre-dispatch veto. The classifier's result is
  // already journaled. Do not start it again or send to an obsolete route.
  const queueMatch = Effect.fn(function* (slug: string, match: Delivery, final: boolean) {
    for (let check = 0; ; check++) {
      const key = check ? `${slug}-reopen-${check}` : slug;
      const receipt = yield* step.try(key, { returns: Schema.String }, Effect.gen(function* () {
        const active = yield* routes(run.id);
        const subscriber = active.find(r => r.owner === match.owner);
        if (!subscriber) return "changed";
        if (subscriber.intent !== match.intent) return "reworded";
        return yield* Effect.promise(() => deliverMatch(match));
      }));
      const outcome = receipt.outcome === "done" ? receipt.value : "unconfirmed";
      if (outcome !== "closed" || final || !p.hours) return outcome;
      const hours = p.hours;
      const delay = yield* step(`delivery-clock-${key}`, { returns: Schema.Number }, Effect.sync(() => {
        const now = Date.now(), next = msUntilOpen(now, hours);
        return p.until && now + next >= Date.parse(p.until) ? -1 : next;
      }));
      if (delay < 0) return "closed";
      if (delay > 0) {
        yield* situation("waiting", "Holding matched messages until working hours");
        yield* sleep(`delivery-window-${key}`, Duration.millis(delay));
        yield* situation("working", "Delivering matched messages");
      }
    }
  });

  let recent: string[] = [];
  let unsortedTold = false;
  const routeBatch = Effect.fn(function* (name: string) {
    if (!batch.length) return false;
    const topics = shared
      ? yield* step(`topics-${name}`, { returns: Schema.Array(Route) }, routes(run.id))
      : [{ owner: "", intent: p.intent }];
    if (!topics.length) return false;
    if (shared) yield* tags([NAME, p.connector, tag, ...new Set([...ownerTags, ...topics.map(t => `owner:${t.owner}`)])]);
    const brief = classificationBrief(p.connector, topics.map(t => t.intent), recent, batch,
      { lookup: true, selection: p.selection });
    const final = name === "final";
    yield* situation("working", shared ? "Sorting new messages" : final ? "Summarizing the final messages" : "Summarizing new messages");
    // A match must wake its thread, so sorting waits only this long for quota. After that the messages go out unsorted.
    const notAfter = yield* step(`sort-until-${name}`, { returns: Schema.Number }, Effect.sync(() =>
      Math.min(Date.now() + SORT_WAIT_MS, p.until && !final ? Date.parse(p.until) : Infinity)));
    const result = yield* limitedAgent(T3, run, status).try(shared ? `route-events-${name}` : final ? "pending-events" : `summary-${name}`, {
      project: p.project ?? scratchProject(), title: `Classify ${service(p.connector)} updates`, brief, returns: TopicResult, notAfter, runtimeMode: "auto", ...DRONE_RUN,
    });
    recent = [...recent, ...batch.map(event => event.summary.slice(0, 800))].slice(-12);
    const unsorted = result.outcome !== "done";
    if (unsorted && !shared) {
      // Nothing sorts this batch again and no thread is subscribed. Say so once per watch.
      yield* gapNote(`classifier-failed-${name}`, noteText(`Check the unsorted new messages: ${aboutOf(p)}`, link, "",
        "The new messages could not be classified. The original batch is in the journal."), !unsortedTold);
      unsortedTold = true;
      return false;
    }
    // Nothing sorts a failed batch again, so every subscribed thread gets its messages and decides for itself.
    const matches = unsorted
      ? topics.flatMap((_, topic) => batch.map((e, event) => ({ topic, event, summary: e.summary.replaceAll("\0", " ").toWellFormed(), uncertain: false })))
      : resolveMatches(batch, result.value.matches, topics.length);
    let delivered = false;
    for (const [index, topic] of topics.entries()) {
      const updates = new Map<string, string>();
      for (const match of matches) {
        if (match.topic !== index) continue;
        const { source, link } = batch[match.event];
        if (reported.has(JSON.stringify([topic.owner, source]))) continue;
        const line = (match.uncertain ? "Possible match — please verify. " : "") + match.summary;
        // The summary is bounded. An impractically long link must not
        // displace its source's entire update or break a transport chunk.
        updates.set(source, link && link.length <= 4096 ? line + "\n" + link : line);
      }
      if (!updates.size) continue;
      const remember = (sources: Iterable<string>) => {
        for (const source of sources) reported.add(JSON.stringify([topic.owner, source]));
      };
      if (!shared) {
        const text = [...updates.values()].join("\n\n");
        if (!final) yield* step(`remember-${name}`, { returns: Schema.Void }, Effect.suspend(() => lastSummary(run.id).set(text)));
        remember(updates.keys());
        yield* direct(final ? "final-deliver" : `deliver-${name}`, noteText(`New messages: ${aboutOf(p)}`, text), "info", false);
        delivered = true;
        continue;
      }
      let part = 0;
      for (const { sources, text: messages } of deliveryParts(updates)) {
        const text = (unsorted ? UNSORTED + "\n\n" : "") + messages;
        const suffix = ++part === 1 ? "" : `-part-${part}`;
        const slug = `topic-deliver-${name}-${index}${suffix}`;
        const outcome = yield* queueMatch(slug, {
          run: run.id, subject: sub.subject, owner: topic.owner, intent: topic.intent,
          service: service(p.connector), hours: p.hours, sources, summary: text,
        }, final);
        if (outcome === "changed") break;
        const sent = outcome === "queued";
        const title = sent ? "message sent to the subscribed thread"
          : outcome === "unconfirmed" ? "check whether the thread received this message" : "read this message, no thread received it";
        const why = outcome === "reworded" ? "The topic changed before delivery. This earlier match is saved here for review."
          : outcome === "closed" ? "Matched outside working hours. Saved here without waking the thread."
          : outcome === "unavailable" ? "The subscribed thread is unavailable."
          : outcome === "unconfirmed" && "Delivery could not be confirmed. Check the subscribed thread before acting.";
        yield* workflowNote({ thread: topic.owner, workflow: NAME, runId: run.id, step: slug, inbox: !sent },
          noteText(`${service(p.connector)}: ${title}`, why && why + "\n", text), sent ? "info" : "warn");
        // Even an unconfirmed request can have reached its destination.
        // A later details record must not become a second attempt.
        remember(sources);
        if (sent) delivered = true;
        else gap = true;
      }
    }
    return delivered;
  });

  // A later wake must never acknowledge over an unresolved cutoff.
  const cutoffGaps = new Set<string>();
  const absorb = (wake: Wake, at: string) =>
    Effect.gen(function* () {
      // Only this run's own subscription speaks here: a wake that names another subscription is not taken or acknowledged.
      if (!acceptsWake(wake, current, p.connector, sub.subject)) return;
      if (cutoffGaps.has(current)) return;
      const late = p.until && (yield* step(`late-${at}`, { returns: Schema.Boolean }, Effect.sync(() => Date.now() >= Date.parse(p.until!))));
      const { part: t, gap: cutoff } = segmentAtCutoff(handled, wake, late ? p.until : undefined);
      if (cutoff) {
        cutoffGaps.add(current);
        yield* gapNote("cutoff-gap-" + at, noteText(missing, cutoff), false);
      }
      if (!t?.real) return;
      const kept = excerpts(t.fresh, p).map(event => ({
        ...event, source: event.identity ?? JSON.stringify([wake.subscription, event.number]),
      }));
      batch = batch.concat(kept);
      if (kept.length) yield* situation("working", "Collecting new messages");
      recoveries = 0;
      replacedTold = false;
      if (t.ack) yield* persistBatch(at, wake.subscription, t.through, t.fresh);
      if (t.ack) yield* acknowledge(at, wake.subscription, p.until,
        step(`ack-${at}`, { reconnect: true, returns: Schema.Void, retry: RETRY }, ack(wake.subscription, t.through)),
        (slug, text) => gapNote(slug, noteText(missing, text), false));
      if (t.advance) handled.set(wake.subscription, t.through);
    });

  // Take wakes from the channel until a read finds none, or `max` reads when given (the gather after a wake is bounded
  // so a steady trickle cannot postpone the summary; the window drain is not).
  const drain = (at: string, max: number | null, timeout: string) =>
    Effect.gen(function* () {
      for (let j = 1; max === null || j <= max; j++) {
        if (cutoffGaps.has(current)) return;
        const more = yield* wait(`drain-${at}-${j}`, { channel, returns: Wake, timeout });
        if (Option.isNone(more)) return;
        yield* absorb(more.value, `${at}-${j}`);
      }
    });

  // A deadline alone must never start a reader.
  const finish = Effect.fn(function* (reason: string) {
    if (reason === "until passed") {
      yield* situation("working", "Checking for final messages");
      yield* drain("final", null, "1 second");
    }
    // Whatever ends the watch: nothing woke the run if a person resumed or cancelled the subscription after the last check.
    // So look before leaving a request to resume it open, or saying that it is blocked.
    let paused = false; // by a person, which is no gap
    if (stalls || resumeAsked) {
      const now = yield* step.try("final-lifecycle", { returns: Schema.String, retry: RETRY }, Effect.map(readLifecycle(current), ({ life }) => life.kind));
      const state = now.outcome === "done" ? now.value : "unknown";
      paused = state === "held";
      if (state === "active" || state === "cancelled") {
        yield* resumeOver("final", state === "active" ? "The subscription is active again" : "The watch was cancelled");
        stalls = 0;
      }
    }
    if (reason === "until passed") {
      const last = yield* step.try("final-observation", { returns: Schema.String, retry: RETRY }, finalObservation(current));
      if (last.outcome !== "done" || last.value !== "active") gap = true;
      if (last.outcome !== "done" || last.value === "missing") {
        yield* missedNote("final-outage", `Could not verify connector coverage for ${conversation} at the deadline.`);
      } else if (last.value === "backlog") {
        yield* missedNote("final-backlog", "Coverage gap on " + current +
          ". The connector still reports a backlog. Check for messages missing from this report.");
      } else if (last.value === "connector-ended") {
        yield* missedNote("final-outage", `Coverage impaired for ${conversation} (${current}). The connector stopped before the deadline. Messages may have been missed.`);
      } else if (last.value.startsWith("outage:")) {
        yield* missedNote("final-outage", `Coverage impaired for ${conversation} (${current}). Connector reads have failed since ${last.value.slice(7)}. The watch has reached its deadline.`);
      } else if (stalls && !paused) {
        yield* missedNote("final-blocked", `The subscription ${current} was paused or expired at the deadline and could not be resumed. Later messages were not seen.`);
      }
    }
    const ended = () => situation("done", gap ? "Watch ended; messages may be missing"
      : reason === "wake limit" ? "Watch limit reached" : "Watch period ended");
    if (batch.length) yield* routeBatch("final");
    yield* ended();
    return yield* stop(reason);
  });
  const reconnectWatch = { until: p.until, onDeadline: (step: string) => Effect.gen(function* () {
    const message = "Coverage gap on " + current + " during " + step +
      ". The connection did not recover before the deadline. Messages in the connector backlog may be missing.";
    yield* missedNote("offline-deadline", message);
    return yield* finish("until passed");
  }) };

  let idleChecks = 0;
  let holding = "";
  let stalls = 0; // checks in a row that could not resume the watch
  let resumeAsked: string | null = null; // the open report that asks a person to resume it
  const resumeOver = (at: number | "final", reason: string) => Effect.gen(function* () {
    if (!resumeAsked) return;
    yield* closeNotes({ runId: run.id, slug: `resume-needed-${at}` }, [resumeAsked], reason);
    resumeAsked = null;
  });
  let failures = 0;
  for (let i = 1; i - idleChecks <= MAX_WAKES; i++) {
    const clock = yield* step(
      `clock-${i}`,
      { returns: Clock },
      Effect.sync(() => ({ now: Date.now(), untilMs: p.until ? Date.parse(p.until) : null, openInMs: p.hours ? msUntilOpen(Date.now(), p.hours) : 0 })),
    );
    let left = clock.untilMs === null ? null : clock.untilMs - clock.now;
    if (left !== null && left <= 0) return yield* finish("until passed");

    // Batch until the window opens; wakes keep buffering on the channel meanwhile, and are taken in before summarising.
    if (batch.length && clock.openInMs > 0) {
      yield* situation("waiting", "Holding new messages until working hours");
      yield* sleep(`window-${i}`, Duration.millis(left === null ? clock.openInMs : Math.min(clock.openInMs, left)));
      yield* drain(`late-${i}`, null, "1 second");
      continue;
    }

    if (batch.length) {
      if (yield* routeBatch(String(i))) yield* retire();
      batch = [];
      continue;
    }

    const maintainOptions = { ...options, channel, subject: sub.subject, id: current, exhausted: recoveries >= 3 };
    const health = yield* step.try(`upkeep-${i}`, { reconnect: false, returns: Health, retry: RETRY },
      Effect.suspend(() => upkeepConversation(maintainOptions)));
    const raw = health.outcome === "done" ? health.value.action : "upkeep failed after retries";
    const failed = health.outcome !== "done";
    if (failed) {
      failures++;
    } else failures = 0;
    // The run resumed its drained backlog through the checked resume: nothing was missed, so it is simply active.
    const action = raw === RESUMED ? "active" : raw;
    if (action === "until passed") return yield* finish(action);
    if (health.outcome === "done" && health.value.id !== current && isLifecycle(action)) {
      // A verified replacement that is paused, cancelled or backlogged: it is the run's subscription from now on.
      recoveries++;
      current = health.value.id;
      if (!isCancelled(action)) yield* replacedNote(`recovered-${i}`);
    }
    if (isCancelled(action)) {
      // A person (or a session) cancelled this watch: record it so no path of this run subscribes again, say so once,
      // and end. No final read, no replacement.
      const by = actionBy(action);
      yield* step(`record-cancel-${i}`, { returns: Schema.Void }, recordCancel(NAME, run.id, { connector: p.connector, subject: sub.subject, subscription: current, by }));
      yield* statusNote(`cancelled-${i}`, noteText(`The watch was cancelled: ${aboutOf(p)}`, `Exangelos subscription ${current} was cancelled by ${whoText(by)}. This watch has ended and will not subscribe again. To watch again, start a new watch.`), false);
      yield* resumeOver(i, "The watch was cancelled");
      yield* situation("done", "Conversation watch cancelled");
      return yield* stop(`cancelled: Exangelos subscription ${current} was cancelled by ${stopWho(by)}`);
    }
    if (clock.untilMs !== null) {
      left = yield* step(`remaining-${i}`, { returns: Schema.Number }, Effect.sync(() => clock.untilMs! - Date.now()));
      if (left <= 0) return yield* finish("until passed");
    }
    if (isBacklog(action)) {
      // Exangelos paused the subscription for its backlog. Take the stored events as one wake (acknowledged once taken,
      // like any wake) so the next upkeep can resume it. Nothing pending is skipped.
      const { after, last } = backlogRange(action);
      yield* situation("working", "Reading saved messages");
      const pulled = yield* step(`backlog-${i}`, { reconnect: reconnectWatch, returns: Wake, retry: RETRY }, pullBacklog(current, after, last));
      yield* absorb(pulled, `backlog-${i}`);
      continue;
    }
    if (isHeld(action) || isStalled(action)) {
      // Paused by a person or a session: no resume, renew or replacement until someone resumes it. Not a coverage failure,
      // so the owner is not told. Stalled: the run would resume a drained backlog or an expiry, but the checked resume
      // is unavailable; it holds the same way, journals the problem once and checks again every 15 minutes.
      // Wakes (events from before the pause, a cancel notice) are still taken.
      const heading = isHeld(action) ? `Paused by ${actionBy(action) === "human" ? "you" : "a session"}: ${what(p)}` : `Resume blocked: ${what(p)}`;
      if (holding !== heading) yield* title(heading);
      holding = heading;
      stalls = isStalled(action) ? stalls + 1 : 0;
      // The first blocked check is only a status. It was tried again 15 minutes later: only a person can resume it now.
      if (stalls === 2 && !resumeAsked) resumeAsked = yield* statusNote(`resume-needed-${i}`, noteText(`Resume the watch: ${aboutOf(p)}`, link, "", `Exangelos subscription ${current} is paused or expired and could not be resumed (${action.slice(8)}). New messages are not seen until you resume it in Exangelos.`), true);
      yield* (isStalled(action) ? situation("blocked", "Conversation watch needs to be resumed") : situation("waiting", "Waiting for new messages"));
      const hold = isStalled(action) ? 900_000 : 3_600_000;
      const woke = yield* wait(`wake-${i}`, { channel, returns: Wake, timeout: Duration.millis(Math.min(left ?? hold, hold)) });
      if (Option.isNone(woke)) {
        if (i % 12 !== 0) idleChecks++;
        continue;
      }
      yield* absorb(woke.value, `${i}-0`);
      yield* drain(`${i}`, 20, "20 seconds");
      continue;
    }
    if (holding && !failed) {
      yield* title(`Watch: ${what(p)}`);
      holding = "";
      stalls = 0;
    }
    // Active, also while its connector can't be read: the subscription continues where it stopped.
    if (/^(active|retrying|recovered|outage:)/.test(action)) {
      yield* restartsOver;
      yield* resumeOver(i, "The subscription is active again");
    }
    if (health.outcome === "done" && action === "recovered") {
      recoveries++;
      const replaced = health.value.id !== current;
      current = health.value.id;
      if (replaced) yield* replacedNote(`recovered-${i}`);
      continue;
    }
    const outage = action.startsWith("outage:");
    if (!failed && !outage && action !== "retrying" && action !== "active") {
      const reason = `Watch stopped for ${conversation} (${current}): ${action}. Check coverage before relying on this watch.`;
      yield* gapNote(`failure-${i}`, noteText(`Restart the watch, it stopped early: ${aboutOf(p)}`, link, "", reason), true);
      return yield* finish(reason);
    }
    yield* situation("waiting", failed ? "Waiting to recheck the conversation watch"
      : outage || action === "retrying" ? `Waiting for ${service(p.connector)} access to recover` : "Waiting for new messages");
    const interval = failed ? retryDelay(failures) : action === "retrying" ? 15 * 60_000 : 3_600_000;
    const timeout = Duration.millis(Math.min(left ?? interval, interval));
    const woke = yield* wait(`wake-${i}`, { channel, returns: Wake, timeout });
    if (Option.isNone(woke)) {
      // Keep the original quiet-watch lifetime despite hourly health checks. Failed checks never use it up.
      if (failed || i % 12 !== 0) idleChecks++;
      continue;
    }
    yield* absorb(woke.value, `${i}-0`);
    // Gather wakes that arrived together into one batch.
    yield* drain(`${i}`, 20, "20 seconds");
  }
  yield* statusNote("wake-limit", noteText(`Restart the watch, it reached its limit: ${aboutOf(p)}`, link, "",
    `This watch ended after ${MAX_WAKES} waits. New messages are no longer seen. Start a new watch if you still need it.`), true);
  return yield* finish("wake limit");
});

export const conversationWatchV36 = workflow(NAME, {
  version: 36, payload: Payload, onEnd,
}, body);
