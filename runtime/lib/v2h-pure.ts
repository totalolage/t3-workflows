import type { Wake } from "./exangelos.ts";
// Pure logic for the version-2 workflows. Uses no T3 globals, so node:test can import it directly.
// The T3 server does not reload imported helpers: a changed helper needs a new file name (this one replaced v2g-pure.ts, v2-pure.ts, v2b-pure.ts, v2c-pure.ts, v2d-pure.ts and v2e-pure.ts)
// or a server restart.

export type WakeEventLike = { number: number; type: string; summary?: string; occurredAt?: string; link?: string; payload?: unknown };
export type WakeLike = { source?: string; subscription: string; events: ReadonlyArray<WakeEventLike>; through?: number };

// Splits a wake into events not handled yet. `handled` maps subscription -> last acked event number.
export const freshEvents = <E extends WakeEventLike>(handled: ReadonlyMap<string, number>, wake: { subscription: string; events: ReadonlyArray<E>; through?: number }) => {
  const seen = handled.get(wake.subscription) ?? 0;
  const fresh = wake.events.filter((e) => e.number > seen);
  const through = Math.max(seen, wake.through ?? 0, ...wake.events.map((e) => e.number));
  return { fresh, through, seen };
};

// A hand-signalled wake (source "manual": a test or a re-check) carries no Exangelos events to acknowledge and is never
// proof that the connector delivered anything.
export const isManual = (wake: { source?: string }) => wake.source === "manual";
// Exangelos wakes a workflow with source "exangelos" and a reason: "events" for new events, otherwise a notice about
// the subscription itself (paused, expired, suspended, failing, recovered, ended, cancelled). A notice lists the
// unacknowledged events as bare lines without payloads. The daemon sends the reason capitalised ("Events", "Paused").
export const isNotice = (wake: { reason?: string }) => wake.reason !== undefined && wake.reason.toLowerCase() !== "events";

// What to do with one wake.
//  - A notice (paused, failing, ...) carries bare lines without payloads: nothing is taken from it and nothing is
//    acknowledged, so the events wake that follows still delivers them in full.
//  - A hand-sent wake (source "manual") contributes its events but never moves the acknowledged cursor: its event
//    numbers are not the connector's, and a high one must not hide real events below it.
//  - A real wake acknowledges what it carried (`ack`) and moves the cursor (`advance`); only it may retire a legacy
//    subscription (`real`).
export const takeWake = <E extends WakeEventLike>(handled: ReadonlyMap<string, number>, wake: { source?: string; reason?: string; subscription: string; events: ReadonlyArray<E>; through?: number }) => {
  if (wake.source !== "exangelos" && !isManual(wake)) {
    const seen = handled.get(wake.subscription) ?? 0;
    return { fresh: [] as E[], through: seen, seen, notice: false, manual: false, ack: false, advance: false, real: false };
  }
  const { fresh, through, seen } = freshEvents(handled, wake);
  if (isNotice(wake)) return { fresh: [] as E[], through: seen, seen, notice: true, manual: false, ack: false, advance: false, real: false };
  const manual = isManual(wake);
  const moves = through > seen && !manual;
  return { fresh, through, seen, notice: false, manual, ack: moves, advance: moves, real: wake.source === "exangelos" && fresh.length > 0 };
};

export const acceptsWake = (wake: Wake, id: string, connector: string, subject?: string) =>
  wake.subscription === id &&
  (wake.source === "exangelos" || wake.source === "manual") &&
  (wake.connector === undefined || wake.connector === connector) &&
  (subject === undefined || wake.subject === undefined || wake.subject === subject) &&
  wake.events.every(event => Number.isSafeInteger(event.number) && event.number > 0) &&
  (wake.source === "manual" || wake.through === undefined ||
    (Number.isSafeInteger(wake.through) && wake.events.some(event => event.number === wake.through)));

// After a restart a reader, upkeep or an hours window may have crossed the
// cutoff with messages still on the channel. Keep the confirmed prefix only.
// Do not let a later delivery advance past a gap in the same subscription.
export function segmentAtCutoff(handled: ReadonlyMap<string, number>, wake: Wake, cutoff?: string) {
  const part = takeWake(handled, wake);
  if (part.notice) return {};
  if (!cutoff) return { part };
  if (!part.real) return {};
  const end = Date.parse(cutoff);
  const firstUnknown = part.fresh.reduce((n, e) => {
    const time = e.occurredAt;
    return time && /(?:Z|[+-]\d\d:\d\d)$/i.test(time) && Date.parse(time) < end
      ? n : Math.min(n, e.number);
  }, Infinity);
  if (!Number.isFinite(firstUnknown)) return { part };
  const prefix = part.fresh.filter(e => e.number < firstUnknown);
  return {
    gap: "Coverage gap on " + wake.subscription + " at the deadline. Events from " +
      firstUnknown + " onward could not be confirmed as in scope and were left unacknowledged.",
    part: prefix.length ? takeWake(handled, { ...wake, events: prefix, through: undefined }) : undefined,
  };
}

// One run per conversation. The run that claims the conversation's lease (a workflow-store entry keyed by the canonical
// Exangelos subject, claimed with an atomic update) watches it; a later run finds a live holder and skips. A holder
// that has ended (completed, cancelled, stopped, skipped) or no longer exists does not keep the lease. Anything else
// (running, waiting, paused, a status this file does not know) counts as live: only positive evidence ends a lease.
export const ENDED_RUN_STATES = ["completed", "cancelled", "stopped", "skipped"];
// `status` is the run's status from `t3 workflow show`, or null when the run does not exist.
export const runEnded = (status: string | null) => status === null || ENDED_RUN_STATES.includes(status);
export type Lease = { runId: string };
export const leasePrefix = (workflow: string) => `${workflow}/lease/`;
export const leaseKey = (workflow: string, subject: string) => `${leasePrefix(workflow)}${subject}`;
// The lease after a claim by `runId`: it takes an empty lease and keeps a held one.
export const claimNext = (current: Lease | null, runId: string): Lease => current ?? { runId };
// The lease after `runId` finds the holder dead: it replaces that holder only, never a lease someone else took since.
export const takeoverNext = (current: Lease | null, deadHolder: string, runId: string): Lease => (current === null || current.runId === deadHolder ? { runId } : current);
// The lease after a run ends: its own lease goes away, anyone else's stays (null = delete the entry).
export const releaseNext = (current: Lease | null, runId: string): Lease | null => (current && current.runId !== runId ? current : null);
// Identity tag of a conversation: the Exangelos subject ("slack:<hash>"), never the raw selection a caller typed.
export const conversationTag = (subject: string) => `conv:${subject}`;

export const defaultTypes = (connector: "slack" | "teams", scope?: string) =>
  connector === "slack"
    ? scope === "replies"
      ? ["thread.reply", "message.edited"]
      : ["message.new", "thread.reply", "message.edited"]
    : ["message.new", "message.reply", "message.edited"];

export const conversationArgs = (p: { selection: string; scope?: string; types?: ReadonlyArray<string>; connector: "slack" | "teams" }) => [
  p.selection,
  ...(p.scope ? [`scope=${p.scope}`] : []),
  "--types",
  (p.types ?? defaultTypes(p.connector, p.scope)).join(","),
];

export const TEAMS_NOTE = "Teams: summarised from the Exangelos event excerpts only; the full message text was not read.";
