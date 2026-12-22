// Monitor lifecycle, version 2: how a monitoring workflow reads a pause or cancel on its own subscription, and when it
// may resume one by itself. Pure: no T3 globals, so node:test imports it directly. Used by conversation-watch v12,
// await-release v5 and jira-dependency v2. Earlier versions never load it. Replaces ml1-pure.ts, which nothing loads.
// The T3 server caches imported helpers: a changed rule needs a new file name (ml3-pure.ts) or a server restart.
//
// Exangelos states (packages/domain/src/Subscription.ts at 02a57f6):
//   Paused { reason: BacklogCount | BacklogAge | Actor { actor: You | Session } }, Expired, Ended { reason },
//   Cancelled { actor: You | Session }, Active. A paused subscription still expires at its expiry; the change log then
//   keeps the pause as its last pause/resume change.

export type By = "human" | "session";
export type Lifecycle =
  | { kind: "active" }
  | { kind: "held"; by: By; expired: boolean }
  | { kind: "backlog"; after: number; last: number }
  | { kind: "cancelled"; by: By }
  | { kind: "other" };

export const byOf = (actor: any): By => (actor?._tag === "You" ? "human" : "session");

const lastControl = (changes: unknown) =>
  Array.isArray(changes) ? changes.filter((c: any) => c?.kind === "pause" || c?.kind === "resume").at(-1) : undefined;

const isBacklogPause = (state: any) => state?._tag === "Paused" && (state.reason?._tag === "BacklogCount" || state.reason?._tag === "BacklogAge");

// `changes` is the `changes` array of `exangelos show --json`. It is needed only for an Expired row; without it an
// Expired row is "other" and the caller decides (it never resumes a row whose last control it cannot read).
export const lifecycleOf = (row: any, changes?: unknown): Lifecycle => {
  const state = row?.state;
  switch (state?._tag) {
    case "Active":
      return { kind: "active" };
    case "Cancelled":
      return { kind: "cancelled", by: byOf(state.actor) };
    case "Paused": {
      const reason = state.reason;
      if (reason?._tag === "Actor") return { kind: "held", by: byOf(reason.actor), expired: false };
      if (isBacklogPause(state)) {
        const after = row.ackedThrough;
        const last = row.lastNumber;
        if (Number.isSafeInteger(after) && Number.isSafeInteger(last) && last > after) return { kind: "backlog", after, last };
      }
      return { kind: "other" };
    }
    case "Expired": {
      const control: any = lastControl(changes);
      if (control?.kind === "pause") return { kind: "held", by: byOf(control.actor), expired: true };
      return { kind: "other" };
    }
    default:
      return { kind: "other" };
  }
};

// What the run may resume by itself, and only through the daemon's checked resume (lib/ml2-ctl.ts): a backlog pause
// with nothing pending, or an expiry whose last pause/resume change is not a pause (an Expired row needs its change log,
// which must also show the create). Anything else is never resumed by the run.
export type Resumable = "backlog" | "expired" | null;
export const resumableOf = (row: any, changes?: unknown): Resumable => {
  const state = row?.state;
  if (isBacklogPause(state)) {
    const after = row.ackedThrough;
    const last = row.lastNumber;
    return Number.isSafeInteger(after) && Number.isSafeInteger(last) && last <= after ? "backlog" : null;
  }
  if (state?._tag === "Expired") {
    if (!Array.isArray(changes) || !changes.some((c: any) => c?.kind === "create")) return null;
    return (lastControl(changes) as any)?.kind === "pause" ? null : "expired";
  }
  return null;
};

// The upkeep action string a guarded step journals. Stable: the frontend contract and tests read it.
export const actionOf = (l: Lifecycle): string | null =>
  l.kind === "held" ? `held:${l.by}${l.expired ? ":expired" : ""}`
  : l.kind === "cancelled" ? `cancelled:${l.by}`
  : l.kind === "backlog" ? `backlog:${l.after}:${l.last}`
  : null;

// "resumed": the run resumed its own subscription through the checked resume (nothing was missed: a drained backlog).
// "stalled:<code>": the run would resume it, but the checked resume is unavailable or refused; the run holds.
export const RESUMED = "resumed";
export const isHeld = (action: string) => action.startsWith("held:");
export const isCancelled = (action: string) => action.startsWith("cancelled:");
export const isBacklog = (action: string) => action.startsWith("backlog:");
export const isStalled = (action: string) => action.startsWith("stalled:");
export const isLifecycle = (action: string) => isHeld(action) || isCancelled(action) || isBacklog(action) || isStalled(action);
export const actionBy = (action: string): By => (action.split(":")[1] === "session" ? "session" : "human");
export const backlogRange = (action: string) => {
  const [, after, last] = action.split(":");
  return { after: Number(after), last: Number(last) };
};

// Who did it, as owner-thread text.
export const whoText = (by: By) => (by === "human" ? "you (a person, through Exangelos)" : "an agent session");
export const stopWho = (by: By) => (by === "human" ? "a person" : "an agent session");

// Pending events read with `exangelos events <id> --after <after> --json`, turned into one wake the body already knows
// how to take. Refuses a gap, a foreign row or a short read: dropping or reordering a pending event must fail the step.
export type StoredEvent = { subscription?: string; number: number; type: string; summary?: string; occurredAt?: string; receivedAt?: string; link?: string; payload?: unknown };
export const backlogWake = (id: string, after: number, last: number, events: ReadonlyArray<StoredEvent>, max = 200) => {
  if (!Array.isArray(events)) throw new Error(`events for ${id} is not a list`);
  const want = Math.min(max, last - after);
  if (events.length < want) throw new Error(`incomplete backlog for ${id}: ${events.length} of ${want}`);
  const taken = events.slice(0, want).map((e, i) => {
    if (e?.subscription !== id || e.number !== after + i + 1) throw new Error(`unexpected backlog event on ${id}`);
    return {
      number: e.number,
      type: e.type,
      ...(e.summary !== undefined ? { summary: e.summary } : {}),
      ...(e.occurredAt ?? e.receivedAt ? { occurredAt: e.occurredAt ?? e.receivedAt } : {}),
      ...(e.link !== undefined ? { link: e.link } : {}),
      ...(e.payload !== undefined ? { payload: e.payload } : {}),
    };
  });
  return { source: "exangelos", reason: "Events", subscription: id, events: taken, through: after + taken.length };
};

// A cancellation this run recorded, kept in the workflow store at `monitor-control/<workflow>/<run>` so no replay,
// recovery or replacement path of that run subscribes again.
export type CancelRecord = { connector: string; subject: string; subscription: string; by: By };
export const controlKey = (workflow: string, runId: string) => `monitor-control/${workflow}/${runId}`;
export const addCancel = (current: ReadonlyArray<CancelRecord> | null, record: CancelRecord): CancelRecord[] => {
  const list = [...(current ?? [])];
  if (!list.some((r) => r.subscription === record.subscription)) list.push(record);
  return list;
};

// The run's first subscription for a connector, in any state, from one listing: the row that wakes this run (or, still
// pull-only, carries the run marker), excluding recovery replacements (`[replaces <id> for <run>]`). A retried subscribe
// step returns it, cancelled or not, instead of making another. More than one is an error.
export const initialRowOf = (rows: ReadonlyArray<any>, o: { workflow: string; runId: string; connector: string }) => {
  const marker = `[${o.workflow} ${o.runId}]`;
  const mine = rows.filter((s) => s?.connector === o.connector && !String(s.intent ?? "").includes("[replaces ") && (
    (s.wakeTarget?.harness === "t3-workflow" && String(s.wakeTarget.sessionId ?? "").startsWith(`${o.runId}/${o.workflow}/`)) ||
    String(s.intent ?? "").includes(marker)));
  if (mine.length > 1) throw new Error(`more than one ${o.connector} subscription for run ${o.runId}: ${mine.map((s) => s.id).join(", ")}`);
  return mine[0] ?? null;
};

// The local API answer (`GET /v1/subscriptions?target=...` or a control 409) as the run's next step.
// Returns "resume" when the row read is one the run may resume, else the action to report instead.
export const sameTarget = (a: any, b: { harness: string; sessionId: string }) => a?.harness === b.harness && a?.sessionId === b.sessionId;
export const resumeVerdict = (row: any, target: { harness: string; sessionId: string }, changes?: unknown): string => {
  if (!sameTarget(row?.wakeTarget, target)) return "missing or changed subscription";
  const life = lifecycleOf(row, changes);
  const action = actionOf(life);
  if (action) return action;
  if (life.kind === "active") return RESUMED;
  return resumableOf(row, changes) ? "resume" : row?.state?._tag === "Expired" ? "unverified subscription history" : String(row?.state?._tag ?? "missing");
};
