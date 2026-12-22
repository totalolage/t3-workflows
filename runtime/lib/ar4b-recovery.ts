import { recoverableConnector } from "./reconnect-v1.ts";
import { listSubs, xng } from "./exangelos.ts";
import { subscribeV2 } from "./v2g-xng.ts";

export const Health = Schema.Struct({ id: Schema.String, action: Schema.String, remaining: Schema.Number });
type Options = Parameters<typeof subscribeV2>[0] & { id: string; subject: string; exhausted: boolean; iteration: number };

// Release watches are keyed by selector. Different patterns on one repo may legitimately coexist.
// Only the exact run/channel and canonical subject identify a subscription we can resume.
export const maintainRelease = (o: Options) => Effect.gen(function* () {
  const cap = o.until ? Date.parse(o.until) : Infinity;
  const result = (action: string, id = o.id) => ({
    action, id, remaining: Math.max(0, Math.min(3600000, cap - Date.now())),
  });
  const own = (s: any) => s?.connector === o.connector && s.subject === o.subject &&
    s.wakeTarget?.harness === "t3-workflow" && s.wakeTarget.sessionId === [o.runId, o.workflow, o.channel].join("/");
  // Keep the intent through a failed readback or a crash before T3 journals the step.
  // The next upkeep iteration has a different token, even for the same subscription.
  const resume = T3.store.entry(`await-release/resume/${o.runId}`, Schema.String);
  const token = (id: string) => `${o.iteration}/${id}`;
  const rows = yield* listSubs;
  let s = rows.find(row => row.id === o.id);
  if (!own(s)) return result("missing or changed subscription");
  const outage = (row: any) => {
    if (!row.observation) return "active";
    const since = row.observation.since;
    return Date.now() - Date.parse(since) < 900000 ? "retrying" : "outage:" + since;
  };
  const pending = yield* resume.get;
  const resumed = Option.isSome(pending) && pending.value === token(o.id);
  if (!(Date.now() < cap)) {
    if (s.observation) return result("outage:" + s.observation.since);
    if (resumed) return result("resume interrupted before confirmation");
    if (s.state._tag === "Expired") return result(Date.parse(s.expiresAt) >= cap ? "active" : "expired before deadline");
    if (s.state._tag === "Ended" && s.state.reason?._tag === "Connector") return result("connector ended at deadline");
    return result(s.state._tag === "Active" ? "active" : "subscription unavailable at deadline");
  }
  if (s.state._tag === "Active") {
    if (resumed) return result("recovered");
    const expiry = Date.parse(s.expiresAt);
    if (expiry < cap && expiry - Date.now() < 3 * 86400000) yield* xng(["renew", o.id]);
    return result(outage(s));
  }
  if (o.exhausted) return result("recovery limit reached");
  if (s.state._tag === "Ended" && s.state.reason?._tag === "Connector" &&
      recoverableConnector(s.state.reason.reason, /timed?\s*out|timeout|temporarily unavailable|connection reset|service unavailable/i)) {
    const marker = `[replaces ${o.id} for ${o.runId}]`;
    const prior = rows.filter(row => String(row.intent ?? "").includes(marker));
    if (prior.length > 1) return result("ambiguous replacement");
    if (prior.length) {
      s = prior[0];
    } else {
      const next = yield* subscribeV2({ ...o, intent: o.intent + " " + marker });
      if (next.duplicateOf || next.subject !== o.subject) return result("replacement conflict");
      s = (yield* listSubs).find(row => row.id === next.id);
    }
    if (!own(s) || s.id === o.id || !String(s.intent).includes(marker)) return result("unverified replacement");
  }
  const id = s.id;
  if (s.state._tag === "Expired" || s.state._tag === "Paused") {
    const { subscription, changes } = JSON.parse(yield* xng(["show", id, "--json"]));
    if (!own(subscription) || subscription.id !== id || subscription.state._tag !== s.state._tag ||
        !Array.isArray(changes) || !changes.some(c => c.kind === "create")) return result("unverified subscription history");
    const control = changes.filter(c => c.kind === "pause" || c.kind === "resume").at(-1);
    if (control?.kind === "pause" || (subscription.state._tag === "Paused" &&
        !["BacklogCount", "BacklogAge"].includes(subscription.state.reason?._tag))) return result("manual or unknown pause");
    if (!(Date.now() < cap)) return result("expired at deadline");
    yield* resume.set(token(id));
    if (!(Date.now() < cap)) return result("expired at deadline");
    yield* xng(["resume", id]);
    s = (yield* listSubs).find(row => row.id === id);
  }
  if (!own(s) || s.state._tag !== "Active") return result("subscription unavailable: " + (s?.state?._tag ?? "missing"));
  return result("recovered", id);
});
