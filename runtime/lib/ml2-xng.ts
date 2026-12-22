import { recoverableConnector } from "./reconnect-v1.ts";
// - A person's or session's pause holds the watch until someone resumes it. The run never resumes it: the only resume
//   the run makes is lib/ml2-ctl.ts resumeChecked (a drained backlog pause, or an expiry with no pause as the last
//   control), which the daemon refuses when the row changed after the read.
// - A cancel ends the logical watch for the run. Upkeep follows a verified replacement id, so a pause or cancel on the
//   replacement is reported with that id; the subscribe step returns the run's own row in any state.
// Run every helper here inside a step or onEnd only.
import { backlogAtEnd } from "./pending-v1.ts";
import { listSubs, xng } from "./exangelos.ts";
import { subscribePull, retargetToRun } from "./cw4-xng.ts";
import { subscribeV2 } from "./v2g-xng.ts";
import { leaseKey } from "./v2h-pure.ts";
import { resumeChecked } from "./ml2-ctl.ts";
import { actionOf, addCancel, backlogWake, controlKey, initialRowOf, isCancelled, isHeld, lifecycleOf, RESUMED, type CancelRecord, type Lifecycle } from "./ml2-pure.ts";

const CancelSchema = Schema.Struct({ connector: Schema.String, subject: Schema.String, subscription: Schema.String, by: Schema.String });
const cancelEntry = (workflow: string, runId: string) => T3.store.entry(controlKey(workflow, runId), Schema.Array(CancelSchema));
const targetOf = (runId: string, workflow: string, channel: string) => ({ harness: "t3-workflow", sessionId: [runId, workflow, channel].join("/") });

// The row and its lifecycle. An Expired row needs the change log, read with `show`.
export const readLifecycle = (id: string) =>
  Effect.gen(function* () {
    const row = (yield* listSubs).find((s) => String(s.id) === id);
    if (!row) return { row: null as any, life: { kind: "other" } as Lifecycle };
    if (row.state?._tag !== "Expired") return { row, life: lifecycleOf(row) };
    const shown = JSON.parse(yield* xng(["show", id, "--json"]));
    if (shown?.subscription?.id !== id) return { row, life: { kind: "other" } as Lifecycle };
    return { row: shown.subscription, life: lifecycleOf(shown.subscription, shown.changes) };
  });

// The cancellations this run recorded.
export const recordedCancels = (workflow: string, runId: string) =>
  Effect.map(cancelEntry(workflow, runId).get, (v: any) => (Option.isSome(v) ? (v.value as CancelRecord[]) : []));

export const recordCancel = (workflow: string, runId: string, record: CancelRecord) =>
  Effect.asVoid(cancelEntry(workflow, runId).update((c: any) => addCancel(Option.isSome(c) ? c.value : null, record)));

// Subscribes only when this run has no subscription for the connector yet. One listing decides: a recorded cancel, or
// the run's own first row in any state (cancelled, paused, ended), is returned as it is, so a retried or replayed step
// after a cancel never makes another. The create path's identity is run-scoped (the run's wake target, or the run
// marker on a pull-only subscription), so a create whose answer was lost is found by the retry.
export const guardSubscribe = <A>(o: { workflow: string; runId: string; connector: string }, subscribeEffect: any) =>
  Effect.gen(function* () {
    const recorded = (yield* recordedCancels(o.workflow, o.runId)).find((r) => r.connector === o.connector);
    if (recorded) return { id: recorded.subscription, created: false, subject: recorded.subject, duplicateOf: null };
    const own = initialRowOf(yield* listSubs, o);
    if (own) {
      if (typeof own.subject !== "string" || !own.subject) return yield* Effect.fail(new Error(`subscription ${own.id} lists no subject`));
      return { id: String(own.id), created: false, subject: own.subject, duplicateOf: null };
    }
    return (yield* subscribeEffect) as A;
  });

// Retargets the pull-only subscription to the run, unless it was cancelled in between.
export const retargetUnlessCancelled = (o: { sub: string; runId: string; workflow: string; channel: string }) =>
  Effect.gen(function* () {
    const { life } = yield* readLifecycle(o.sub);
    if (life.kind === "cancelled") return `cancelled:${life.by}`;
    yield* retargetToRun(o);
    return "retargeted";
  });

// `exangelos renew`, which the daemon allows only on an Active row. A refusal because the row changed (a pause or cancel
// that landed after the read) is reported as that change; any other failure fails the step as before.
const renewOrReport = (id: string, own: (row: any) => boolean) =>
  Effect.gen(function* () {
    const ok = yield* Effect.orElseSucceed(Effect.map(xng(["renew", id]), () => true), () => false);
    if (ok) return null;
    const { row, life } = yield* readLifecycle(id);
    const action = own(row) ? actionOf(life) : null;
    if (action) return action;
    return yield* Effect.fail(new Error(`exangelos renew ${id} failed`));
  });

const observation = (s: any) => {
  if (!s?.observation) return "active";
  return Date.now() - Date.parse(s.observation.since) < 15 * 60_000 ? "retrying" : "outage:" + s.observation.since;
};

export const Health = Schema.Struct({ id: Schema.String, action: Schema.String });
export const finalObservation = (id: string) =>
  Effect.map(listSubs, rows => {
    const sub = rows.find(s => s.id === id);
    if (!sub) return "missing";
    if (backlogAtEnd(sub)) return "backlog";
    if (sub.state?._tag === "Ended" && sub.state.reason?._tag === "Connector") return "connector-ended";
    return observation(sub);
  });

type CwOptions = Parameters<typeof subscribePull>[0] & { channel: string; subject: string; id: string; exhausted: boolean };
// conversation-watch upkeep: verify the route, lease and permission to resume. Returns { id, action }.
// `id` differs from o.id only for a verified replacement, whatever its state; the caller adopts it.
export const upkeepConversation = (o: CwOptions) =>
  Effect.gen(function* () {
    const result = (action: string, id = o.id) => ({ action, id });
    const target = targetOf(o.runId, o.workflow, o.channel);
    const owned = (s: any) => s?.subject === o.subject && s.connector === o.connector &&
      s.wakeTarget?.harness === "t3-workflow" && s.wakeTarget.sessionId === target.sessionId;
    const holdsLease = () => Effect.map(
      T3.store.entry(leaseKey(o.workflow, o.subject), Schema.Struct({ runId: Schema.String })).get,
      (held: any) => Option.isSome(held) && held.value.runId === o.runId,
    );
    const cap = o.until ? Date.parse(o.until) : Infinity;
    const guard = { until: cap, expired: "until passed", holdsLease };
    // held, cancelled or backlog on an owned row, as an action, else null.
    const lifeAction = (id: string) => Effect.map(readLifecycle(id), ({ row, life }) => ({ row, life, action: owned(row) ? actionOf(life) : null }));

    const first = yield* lifeAction(o.id);
    if (first.action && (isHeld(first.action) || isCancelled(first.action))) return result(first.action);
    if (!(yield* holdsLease())) return result("lease lost");
    const s = first.row;
    if (!owned(s)) return result("missing or changed subscription");
    if (!(Date.now() < cap)) return result("until passed");
    if (first.action) return result(first.action);
    const state = s.state;
    if (state._tag === "Active") {
      const expiry = Date.parse(s.expiresAt);
      if (expiry < cap && expiry - Date.now() < 3 * 86400_000) {
        const changed = yield* renewOrReport(o.id, owned);
        if (changed) return result(changed);
      }
      return result(observation(s));
    }
    if (state._tag === "Paused" && ["BacklogCount", "BacklogAge"].includes(state.reason?._tag)) {
      // Nothing pending (a pending backlog was reported above): resume through the checked route only.
      return result(yield* resumeChecked(o.id, target, guard));
    }
    if (o.exhausted) return result("recovery limit reached");
    if (state._tag === "Expired") {
      const r = yield* resumeChecked(o.id, target, guard);
      if (r !== RESUMED) return result(r === "unverified subscription history" ? "expired with manual pause or unverifiable history" : r);
      const check = (yield* listSubs).find((row) => row.id === o.id);
      return result(owned(check) && check.state._tag === "Active" ? "recovered" : "recovery unconfirmed");
    }
    if (state._tag === "Ended" && state.reason?._tag === "Connector" &&
        recoverableConnector(state.reason.reason, /couldn['’]t find this thread|timed?\s*out|timeout|temporarily unavailable/i)) {
      const marker = `[replaces ${o.id} for ${o.runId}]`;
      const prior = (yield* listSubs).filter((row) => String(row.intent ?? "").includes(marker));
      if (prior.length > 1) return result("replacement conflict");
      let id: string;
      if (prior.length) {
        id = String(prior[0].id);
      } else {
        const recorded = (yield* recordedCancels(o.workflow, o.runId)).find((r) => r.connector === o.connector);
        if (recorded) return result(`cancelled:${recorded.by}`, recorded.subscription);
        if (!(yield* holdsLease())) return result("lease lost");
        if (!(Date.now() < cap)) return result("until passed");
        const next = yield* subscribePull({ ...o, intent: o.intent + " " + marker });
        if (next.duplicateOf || next.subject !== o.subject || next.id === o.id) return result("replacement conflict");
        id = next.id;
      }
      const identity = (row: any) => row?.subject === o.subject && row.connector === o.connector && String(row.intent).includes(marker) &&
        (!row.wakeTarget || owned(row));
      let seen = yield* readLifecycle(id);
      if (!identity(seen.row)) return result("replacement unavailable");
      // From here the replacement is this run's: report its pause or cancel under its own id.
      if (seen.life.kind === "cancelled") return result(actionOf(seen.life)!, id);
      if (seen.row.state?._tag === "Expired" && seen.life.kind !== "held") {
        if (!owned(seen.row)) return result("replacement no longer active", id);
        if (!(yield* holdsLease())) return result("lease lost");
        if (!(Date.now() < cap)) return result("until passed");
        const r = yield* resumeChecked(id, target, guard);
        if (r !== RESUMED) return result(r, id);
        seen = yield* readLifecycle(id);
      }
      if (seen.life.kind !== "active" && seen.life.kind !== "held" && seen.life.kind !== "backlog") {
        return result(prior.length ? "replacement no longer active" : "replacement unavailable");
      }
      if (!(yield* holdsLease())) return result("lease lost");
      if (!(Date.now() < cap)) return result("until passed");
      if (!owned(seen.row)) yield* retargetToRun({ ...o, sub: id });
      const check = yield* lifeAction(id);
      if (!owned(check.row)) return result("recovery unconfirmed");
      if (check.action) return result(check.action, id);
      return check.life.kind === "active" ? result("recovered", id) : result("recovery unconfirmed");
    }
    return result(state._tag + (state.reason?._tag ? "/" + state.reason._tag : ""));
  });

type ReleaseOptions = Parameters<typeof subscribeV2>[0] & { id: string; subject: string; exhausted: boolean; iteration: number };
export const upkeepRelease = (o: ReleaseOptions) =>
  Effect.gen(function* () {
    const cap = o.until ? Date.parse(o.until) : Infinity;
    const guard = { until: cap, expired: "expired at deadline" };
    const result = (action: string, id = o.id) => ({ action, id, remaining: Math.max(0, Math.min(3600000, cap - Date.now())) });
    const target = targetOf(o.runId, o.workflow, o.channel);
    const own = (s: any) => s?.connector === o.connector && s.subject === o.subject &&
      s.wakeTarget?.harness === "t3-workflow" && s.wakeTarget.sessionId === target.sessionId;
    // Keep the intent through a failed readback or a crash before T3 journals the step.
    const resume = T3.store.entry(`await-release/resume/${o.runId}`, Schema.String);
    const token = (id: string) => `${o.iteration}/${id}`;
    const first = yield* readLifecycle(o.id);
    let s = first.row;
    if (!own(s)) return result("missing or changed subscription");
    const action = actionOf(first.life);
    if (action) return result(action);
    const pending = yield* resume.get;
    const resumed = Option.isSome(pending) && (pending as any).value === token(o.id);
    if (!(Date.now() < cap)) {
      if (s.observation) return result("outage:" + s.observation.since);
      if (resumed) return result("resume interrupted before confirmation");
      if (s.state._tag === "Expired") return result(Date.parse(s.expiresAt) >= cap ? "active" : "expired before deadline");
      if (s.state._tag === "Ended" && s.state.reason?._tag === "Connector") return result("connector ended at deadline");
      return result(s.state._tag === "Active" ? "active" : "subscription unavailable at deadline");
    }
    const outage = (row: any) => {
      if (!row.observation) return "active";
      const since = row.observation.since;
      return Date.now() - Date.parse(since) < 900000 ? "retrying" : "outage:" + since;
    };
    if (s.state._tag === "Active") {
      if (resumed) return result("recovered");
      const expiry = Date.parse(s.expiresAt);
      if (expiry < cap && expiry - Date.now() < 3 * 86400000) {
        const changed = yield* renewOrReport(o.id, own);
        if (changed) return result(changed);
      }
      return result(outage(s));
    }
    if (s.state._tag === "Paused" && ["BacklogCount", "BacklogAge"].includes(s.state.reason?._tag)) {
      // Nothing pending (a pending backlog was reported above): resume through the checked route only.
      return result(yield* resumeChecked(o.id, target, guard));
    }
    if (o.exhausted) return result("recovery limit reached");
    if (s.state._tag === "Ended" && s.state.reason?._tag === "Connector" &&
        recoverableConnector(s.state.reason.reason, /timed?\s*out|timeout|temporarily unavailable|connection reset|service unavailable/i)) {
      const marker = `[replaces ${o.id} for ${o.runId}]`;
      const prior = (yield* listSubs).filter((row) => String(row.intent ?? "").includes(marker));
      if (prior.length > 1) return result("ambiguous replacement");
      let id: string;
      if (prior.length) id = String(prior[0].id);
      else {
        const recorded = (yield* recordedCancels(o.workflow, o.runId)).find((r) => r.connector === o.connector);
        if (recorded) return result(`cancelled:${recorded.by}`, recorded.subscription);
        if (!(Date.now() < cap)) return result("expired at deadline");
        const next = yield* subscribeV2({ ...o, intent: o.intent + " " + marker });
        if (next.duplicateOf || next.subject !== o.subject) return result("replacement conflict");
        id = next.id;
      }
      const seen = yield* readLifecycle(id);
      s = seen.row;
      if (!own(s) || s.id === o.id || !String(s.intent).includes(marker)) return result("unverified replacement");
      // From here the replacement is this run's: report its pause, cancel or backlog under its own id.
      const replaced = actionOf(seen.life);
      if (replaced) return result(replaced, s.id);
    }
    const id = String(s.id);
    if (s.state._tag === "Expired" || (s.state._tag === "Paused" && ["BacklogCount", "BacklogAge"].includes(s.state.reason?._tag))) {
      if (!(Date.now() < cap)) return result("expired at deadline", id);
      yield* resume.set(token(id));
      const r = yield* resumeChecked(id, target, guard);
      if (r !== RESUMED) return result(r, id);
      s = (yield* listSubs).find((row) => row.id === id);
    } else if (s.state._tag === "Paused") return result("manual or unknown pause", id);
    if (!own(s) || s.state._tag !== "Active") return result("subscription unavailable: " + (s?.state?._tag ?? "missing"), id);
    return result("recovered", id);
  });

// Pending events of a backlog-paused subscription as one wake (at most 200; the next upkeep takes the rest).
export const pullBacklog = (id: string, after: number, last: number) =>
  Effect.gen(function* () {
    const events = JSON.parse(yield* xng(["events", id, "--after", String(after), "--json"]));
    return backlogWake(id, after, last, events);
  });
