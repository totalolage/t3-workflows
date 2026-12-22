import { backlogAtEnd } from "./pending-v1.ts";
import { recoverableConnector } from "./reconnect-v1.ts";
import { listSubs, xng } from "./exangelos.ts";
import { subscribePull, retargetToRun } from "./cw4-xng.ts";
import { leaseKey } from "./v2h-pure.ts";

export const Health = Schema.Struct({ id: Schema.String, action: Schema.String });
type Options = Parameters<typeof subscribePull>[0] & { channel: string; subject: string; id: string; exhausted: boolean };

const observation = (s: any) => {
  if (!s?.observation) return "active";
  return Date.now() - Date.parse(s.observation.since) < 15 * 60_000 ? "retrying" : "outage:" + s.observation.since;
};

export const finalObservation = (id: string) =>
  Effect.map(listSubs, rows => {
    const sub = rows.find(s => s.id === id);
    if (!sub) return "missing";
    if (backlogAtEnd(sub)) return "backlog";
    if (sub.state?._tag === "Ended" && sub.state.reason?._tag === "Connector") return "connector-ended";
    return observation(sub);
  });

export const maintain = (o: Options) => Effect.gen(function* () {
  const result = (action: string, id = o.id) => ({ action, id });
  const holdsLease = () => Effect.map(
    T3.store.entry(leaseKey(o.workflow, o.subject), Schema.Struct({ runId: Schema.String })).get,
    held => Option.isSome(held) && held.value.runId === o.runId,
  );
  if (!(yield* holdsLease())) return result("lease lost");
  const lookup = (id: string) => Effect.map(listSubs, (rows) => rows.find(s => s.id === id));
  const owned = (s: any) => s?.subject === o.subject && s.connector === o.connector &&
    s.wakeTarget?.harness === "t3-workflow" && s.wakeTarget.sessionId === [o.runId, o.workflow, o.channel].join("/");
  // Exangelos expires paused subscriptions too. Its change log is in insertion order.
  const resumeExpired = (id: string) => Effect.gen(function* () {
    const { subscription, changes } = JSON.parse(yield* xng(["show", id, "--json"]));
    if (subscription?.id !== id || !owned(subscription) || subscription.state?._tag !== "Expired" ||
        !Array.isArray(changes) || !changes.some(c => c.kind === "create")) return "expired with manual pause or unverifiable history";
    const control = changes.filter(c => c.kind === "pause" || c.kind === "resume").at(-1);
    if (control?.kind === "pause") return "expired with manual pause or unverifiable history";
    if (!(yield* holdsLease())) return "lease lost";
    if (!(Date.now() < cap)) return "until passed";
    yield* xng(["resume", id]);
    return null;
  });
  const s = yield* lookup(o.id);
  if (!owned(s)) return result("missing or changed subscription");
  const cap = o.until ? Date.parse(o.until) : Infinity;
  if (!(Date.now() < cap)) return result("until passed");
  const state = s.state;
  if (state._tag === "Active") {
    const expiry = Date.parse(s.expiresAt);
    if (expiry < cap && expiry - Date.now() < 3 * 86400_000) yield* xng(["renew", o.id]);
    return result(observation(s));
  }
  if (o.exhausted) return result("recovery limit reached");
  let id = o.id;
  if (state._tag === "Expired") {
    const refusal = yield* resumeExpired(id);
    if (refusal) return result(refusal);
  } else if (state._tag === "Paused" && ["BacklogCount", "BacklogAge"].includes(state.reason?._tag)) {
    if (!(yield* holdsLease())) return result("lease lost");
    yield* xng(["resume", id]);
  } else if (state._tag === "Ended" && state.reason?._tag === "Connector" &&
      recoverableConnector(state.reason.reason, /couldn['’]t find this thread|timed?\s*out|timeout|temporarily unavailable/i)) {
    // A replay after retarget must respect a stop on the replacement itself.
    const marker = `[replaces ${o.id} for ${o.runId}]`;
    const prior = (yield* listSubs).filter(row => String(row.intent ?? "").includes(marker));
    if (prior.length > 1) return result("replacement conflict");
    if (prior.length) {
      id = prior[0].id;
      if (prior[0].state?._tag === "Expired") {
        const refusal = yield* resumeExpired(id);
        if (refusal) return result(refusal);
      } else if (prior[0].state?._tag !== "Active") return result("replacement no longer active");
    } else {
      const next = yield* subscribePull({ ...o, intent: o.intent + " " + marker });
      if (next.duplicateOf || next.subject !== o.subject || next.id === id) return result("replacement conflict");
      id = next.id;
    }
    const candidate = yield* lookup(id);
    if (candidate?.subject !== o.subject || candidate.connector !== o.connector ||
        !String(candidate.intent).includes(marker) || candidate.state._tag !== "Active" ||
        (candidate.wakeTarget && !owned(candidate))) return result("replacement unavailable");
    if (!(yield* holdsLease())) return result("lease lost");
    if (!(Date.now() < cap)) return result("until passed");
    yield* retargetToRun({ ...o, sub: id });
  } else return result(state._tag + (state.reason?._tag ? "/" + state.reason._tag : ""));
  const check = yield* lookup(id);
  if (!owned(check) || check.state._tag !== "Active") return result("recovery unconfirmed");
  return result("recovered", id);
});
