import type { StatusReporter } from "./status1.ts";
// Runs an agent on this T3 server and takes care of a usage limit inside the run: it settles the limited threads, so that
// T3 does not resume them by itself, sleeps until the reset and continues the thread that did the work. A turn that was
// cut off is continued the same way. Every result carries a receipt that tells what became of the turn.
//
// T3 starts a failed agent step once more by itself, in the same thread when the step continues one and in a new thread
// with the same brief otherwise. An agent that changes something outside its worktree has to look for earlier work first.
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { settleThread } from "../conversation-watch-support/owner-queue.ts";
import { machineLoad } from "./machine-load.ts";
import { hasNetwork } from "./network-v1.ts";
import { readLocalReadings, RESERVE_PERCENT, type Reading } from "../support/worker/quota-events.ts";
import { retryDelay } from "./reconnect-v1.ts";
import { workAlone } from "./work-alone.ts";
import { t3home } from "./worker-v1.ts";

// state: whether the agent got the task at all. It did not when its worktree could not be made. "unknown" when a turn may still run or T3's records could not be read.
// end: how the last turn ended. done: by itself, which for a failed step means without a result. limit: on a usage limit.
// cut: for a reason that passes.
// halted: for a reason that starting again does not change.
export const Receipt = Schema.Struct({
  state: Schema.Literals(["unsent", "unknown", "finished"]),
  end: Schema.Literals(["", "done", "limit", "cut", "halted"]),
  thread: Schema.String, turn: Schema.String, path: Schema.String,
  startedAt: Schema.String, endedAt: Schema.String, // of that turn
  error: Schema.String, // as T3 recorded it, not for people
});
export type Receipt = typeof Receipt.Type;

type Turn = { id: string; status: string; started: string; ended: string | null; failure: any };
type Thread = { id: string; path: string; live: boolean; turns: Turn[]; sub: boolean; ended: number }; // ended: its last turn that is over, also one before `after`
export type Asked = { run: string; step: string; thread?: string; after?: number }; // after: the turns the thread had before

const OVER = "('completed','failed','cancelled','interrupted','rolled_back','superseded')";
const SWITCH = "workflow-safety/budget.json";
const open = (root: string) => new DatabaseSync(join(root, "userdata", "statev2.sqlite"), { readOnly: true, timeout: 2500 });
const read = <A>(root: string, use: (db: DatabaseSync) => A): A => {
  const db = open(root);
  try { db.exec("BEGIN"); return use(db); } finally { db.close(); }
};
const turnsBefore = (root: string, thread: string) => read(root, db =>
  Number((db.prepare("SELECT max(ordinal) AS n FROM orchestration_v2_projection_runs WHERE thread_id=?").get(thread) as any)?.n ?? 0));
// The provider of the last turn in a thread, "" when it had none.
export const providerOf = (root: string, thread: string) => read(root, db =>
  String((db.prepare("SELECT provider_instance_id AS p FROM orchestration_v2_projection_runs WHERE thread_id=? ORDER BY ordinal DESC LIMIT 1").get(thread) as any)?.p ?? ""));

const rowsOf = (root: string, run: string) => read(root, db => db.prepare("SELECT name, kind, status, thread_id AS thread, result_json AS result, ended_at AS ended FROM workflow_steps WHERE run_id=? ORDER BY rowid").all(run) as any[]);
// Whether agents may start: the switch that `arm` and `disarm` of support/worker/control.mjs set. One that was never set counts as off.
const armed = (root: string) => existsSync(join(root, SWITCH)) && JSON.parse(readFileSync(join(root, SWITCH), "utf8")).armed === true;
// The starts that wait for room, by the step they are for. The one that began to wait first is the oldest, also after a restart, which
// runs its open step anew in the same row.
const ROOM = /^limits\/room\/\d+\/(.*)$/s;
// Whether a start that waits longer for room is still waiting. `step` counts from its own first wait, or as the newest when it has none.
function behind(root: string, run: string, step: string) {
  return read(root, db => {
    const waits = (id: string) => db.prepare("SELECT rowid AS at, name, status FROM workflow_steps WHERE run_id=? AND name GLOB 'limits/room/*' ORDER BY rowid").all(id) as { at: number; name: string; status: string }[];
    const since = (rows: ReturnType<typeof waits>, name: string) => rows.find(x => ROOM.exec(x.name)?.[1] === name)?.at ?? Infinity;
    const mine = since(waits(run), step);
    return (db.prepare("SELECT run_id AS id FROM workflow_runs WHERE ended_at IS NULL").all() as { id: string }[]).some(({ id }) => {
      const rows = waits(id);
      return rows.some(x => { const name = ROOM.exec(x.name)?.[1]; return x.status === "running" && name !== undefined && !(id === run && name === step) && since(rows, name) < mine; });
    });
  });
}
const runOver = (root: string, run: string) => read(root, db => !!(db.prepare("SELECT ended_at AS at FROM workflow_runs WHERE run_id=?").get(run) as any)?.at);
const json = (file: string) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } };

// Whether a reading that still counts shows too little quota: the newest one of a window whose reset has not passed. One
// without a reset counts for an hour. Everything else lets the agent start, because a limit it meets is taken care of.
// `since`: the end of a limit that was just waited for, which a window that ended by then no longer tells anything about.
function low(root: string, provider: string, now: number, since: number) {
  const windows = new Map<string, Reading>(readLocalReadings(root, now).get(provider) ?? []);
  for (const [name, row] of Object.entries(json(join(root, "caches/delegation-quota/windows-v2.json"))?.data?.[provider] ?? {})) {
    if (!Array.isArray(row)) continue;
    const [remaining, reset, observed] = row as any[];
    if (typeof remaining === "number" && !(windows.get(name)?.observed! > observed)) windows.set(name, { remaining, reset, observed });
  }
  return [...windows.values()].some(w => w.remaining <= RESERVE_PERCENT && (w.reset ?? w.observed) > since && (w.reset ?? w.observed + NO_RESET / 1000) > now);
}

// Whether an agent on this provider, "Codex" or "Claude", would wait for its quota now.
export const quotaLow = (root: string, provider: string, now = Date.now() / 1000) => low(root, provider, now, 0);

// The threads that worked on a step, oldest first: the one it continues, or those it opened. `sub`: a subagent of one of them.
// A fork or side chat is somebody's own conversation and is left alone. T3 files a subagent under the same step. Of a
// continued thread only those that still matter are told: at work, or set to resume.
export const threadsOf = (root: string, asked: Asked): Thread[] => read(root, db => {
  const at = (field: string) => `json_extract(payload_json,'$.${field}')`, child = `${at("lineage.relationshipToParent")}='subagent'`;
  const threads = "orchestration_v2_projection_threads", mine = `${at("workflowRun.runId")}=? AND ${at("workflowRun.step")}=?`;
  // Most threads are subagents, and reading them all takes seconds on a busy machine. The exact expressions of T3's indexes tell
  // them apart without reading them, and find those of one tree.
  const indexed = (field: string) => `CASE WHEN json_valid(payload_json) THEN ${at(field)} END`, inTree = (root: string) => `${indexed("lineage.rootThreadId")}=${root}`;
  const ids = asked.thread ? `SELECT ? AS id UNION SELECT thread_id FROM ${threads} WHERE ${child}
        AND ${inTree(`(SELECT coalesce(${at("lineage.rootThreadId")},thread_id) FROM ${threads} WHERE thread_id=?)`)}`
    : `SELECT id FROM opened UNION SELECT thread_id FROM opened CROSS JOIN ${threads} WHERE ${inTree("+opened.id")} AND ${mine}`;
  const rows = db.prepare(`WITH ${asked.thread ? "" : `own AS MATERIALIZED (SELECT thread_id AS id FROM ${threads} WHERE ${indexed("lineage.relationshipToParent")} IS NOT 'subagent'),
      opened AS MATERIALIZED (SELECT id FROM own CROSS JOIN ${threads} ON thread_id=own.id WHERE ${mine}), `}ids AS MATERIALIZED (${ids})
    SELECT thread_id AS id, coalesce(${at("worktreePath")},'') AS path, ${child} AS child, ${at("lineage.parentThreadId")} AS parent, ${at("settledAt")} AS settled
    FROM ids CROSS JOIN ${threads} ON thread_id=ids.id ORDER BY created_at, thread_id`)
    .all(...(asked.thread ? [asked.thread, asked.thread] : [asked.run, asked.step, asked.run, asked.step])) as any[];
  // A fork shares the root of its source, and so do the subagents that it starts. Only a chain of subagents leads to the thread.
  const parents = new Map(rows.map(x => [x.id, x.id === asked.thread ? null : x.parent]));
  const under = (id: string) => { const seen = new Set<string>(); for (let x = id; parents.has(x) && !seen.has(x); x = parents.get(x)) { if (x === asked.thread) return true; seen.add(x); } return false; };
  const found = asked.thread ? rows.filter(x => under(x.id)) : rows;
  return found.flatMap(({ id, path, child, settled }) => {
    const sub = asked.thread ? id !== asked.thread : !!child;
    const live = !!db.prepare(`SELECT 1 FROM orchestration_v2_projection_runs WHERE thread_id=? AND (completed_at IS NULL OR status NOT IN ${OVER})
      UNION ALL SELECT 1 FROM orchestration_v2_projection_run_attempts WHERE thread_id=? AND status NOT IN ${OVER}
      UNION ALL SELECT 1 FROM orchestration_v2_effect_outbox WHERE thread_id=? AND effect_type='provider-turn.start'
        AND status NOT IN ('succeeded','failed','cancelled') LIMIT 1`).get(id, id, id);
    if (asked.thread && sub && settled && !live) return [];
    const turns = db.prepare(`SELECT r.run_id AS id, r.status, r.requested_at AS started, r.completed_at AS ended,
        (SELECT json_extract(i.payload_json,'$.failure') FROM orchestration_v2_projection_turn_items i
          WHERE i.run_id=r.run_id AND i.type='error' AND r.status='failed' ORDER BY i.updated_at DESC, i.rowid DESC LIMIT 1) AS failure
      FROM orchestration_v2_projection_runs r WHERE r.thread_id=? AND r.ordinal>? ORDER BY r.ordinal`)
      .all(id, sub ? 0 : asked.after ?? 0).map((t: any) => ({ ...t, failure: t.failure ? JSON.parse(t.failure) : null })) as Turn[];
    const ended = Date.parse((db.prepare("SELECT max(completed_at) AS at FROM orchestration_v2_projection_runs WHERE thread_id=?").get(id) as any)?.at ?? "") || 0;
    return [{ id, path, live, turns, sub, ended }];
  }).filter(t => !asked.thread || !t.sub || t.live || limited(t));
});

const last = (t: Thread) => t.turns.at(-1);
const limited = (t: Thread) => !t.live && last(t)?.status === "failed" && last(t)!.failure?.class === "usage_limit";
const worked = (t: Thread) => t.turns.reduce((ms, x) => ms + (x.ended ? Date.parse(x.ended) - Date.parse(x.started) : 0), 0);
const SUBAGENT = 6 * 60 * 60_000; // how long after its last turn a thread is held back by the subagents it left at work
const HALTED = ["permission_error", "validation_error"];
// T3 opens the thread first and then makes its worktree. When that fails, such as on a git fetch without a network, T3 ends
// the turn before any agent has the task.
const unprepared = (t: Thread) => !t.live && t.turns.length > 0 && t.turns.every(x => x.status === "failed" && x.failure?.code === "workspace_preparation_failed");

// The thread to judge a step by, and to continue: the one that worked longest. T3's own second start usually ends at once.
const main = (threads: Thread[]) => threads.filter(t => t.turns.length).sort((a, b) => worked(b) - worked(a))[0];
// `result`: the thread that returned the step's result, when there is one.
// `held`: how long a subagent that is still at work holds the step back.
function receiptOf(threads: Thread[], result = "", now = Date.now(), held = SUBAGENT): Receipt {
  const none = { end: "" as const, thread: "", turn: "", path: "", startedAt: "", endedAt: "", error: "" };
  // A subagent's thread is never the step's own. While one is at work the step is too, as T3 wakes the thread that started it.
  // One that hangs does not hold the step back for good.
  const mains = threads.filter(t => !t.sub), own = threads.find(t => t.id === result && last(t));
  const ended = Math.max(0, ...mains.map(t => t.ended));
  const live = !own && threads.some(t => t.live && (!t.sub || now - ended < held));
  const t = own ?? mains.find(t => t.live) ?? main(mains.filter(t => !unprepared(t))), turn = t && last(t);
  const failed = mains.findLast(unprepared);
  if (!t && failed) return { ...none, state: live ? "unknown" : "unsent", error: live ? "" : String(last(failed)!.failure.message ?? "").slice(0, 500) }; // nothing goes on in such a thread
  if (!t) return { ...none, state: live ? "unknown" : "unsent", thread: mains[0]?.id ?? "", path: mains[0]?.path ?? "" }; // at most an empty thread
  const at = { thread: t.id, path: t.path, turn: turn?.id ?? "", startedAt: turn?.started ?? "", endedAt: turn?.ended ?? "" };
  if (live || !turn) return { ...none, ...at, endedAt: "", state: "unknown" };
  if (own) return { ...at, state: "finished", end: "done", error: "" };
  const end = limited(t) ? "limit" : HALTED.includes(turn.failure?.class) || ["interrupted", "rolled_back"].includes(turn.status) ? "halted" : turn.status === "completed" ? "done" : "cut";
  return { ...at, state: "finished", end, error: end === "done" ? "" : String(turn.failure?.message ?? turn.status).slice(0, 500) };
}
// For a workflow that has to know later what became of a step, under whatever names the component started it.
// `thread`: the one the step was to continue, needed only when T3 may not have recorded it.
export function turnReceipt(root: string, { run, step, thread }: { run: string; step: string; thread?: string }): Receipt {
  const rows = rowsOf(root, run), part = (base: string, name: string) => name === base || (name.startsWith(base + "/continue-") && /^\d+$/.test(name.slice(base.length + 10)));
  const names = (base: string) => [...new Set([base, ...rows.map(x => x.name).filter(name => part(base, name))])];
  // The turns that a continued thread had before are in the record of the start.
  const before = (name: string) => rows.map(x => [/^limits\/(?:ready|room)\/\d+\/(.*)$/s.exec(x.name)?.[1], x.status === "completed" ? JSON.parse(x.result ?? "null") : null] as const)
    .findLast(([at, x]) => at === name && x?.value?.kind === "ready")?.[1].value.after;
  const judge = (base: string, continued?: string): Receipt => {
    const starts = rows.filter(x => x.kind === "agent" && part(base, x.name));
    // A thread that no start of this step opened is one it continued.
    const opened = names(base).flatMap(name => threadsOf(root, { run, step: name }));
    continued ??= opened.length ? undefined : starts.find(x => x.thread)?.thread;
    const after = continued ? before(base) : 0;
    const threads = continued ? (after === undefined ? [] : threadsOf(root, { run, step: base, thread: continued, after }))
      : opened;
    const receipt = receiptOf(threads, starts.find(x => x.status === "completed")?.thread ?? "");
    // T3 records a start before its thread exists, and may still start a step that failed once more.
    return starts.some(x => x.status === "running") ? { ...receipt, state: "unknown", end: "", endedAt: "", error: "" } : receipt;
  };
  const other = judge(step + "/fallback");
  return other.state === "unsent" ? judge(step, thread) : other;
}

const Look = Schema.Struct({ receipt: Receipt, reset: Schema.NullOr(Schema.Number), others: Schema.Array(Schema.String) });
const Ready = Schema.Struct({ kind: Schema.String, after: Schema.Number, at: Schema.Number });
const NO_RESET = 60 * 60_000; // a limit whose end the provider does not tell is tried again after this long
const WATCH = 5_000; // as often as T3 looks for threads to resume
const LOOKS = 5; // how often a look that failed is repeated
const YIELDS = 2; // how often a start lets one that waits longer go first, in all. That one may not get a look at all, so not for good.
const BUSY = "Waiting because the Mac is busy", SOON: Record<string, string> = { busy: BUSY, behind: BUSY, offline: "Waiting for the network" };
export type Live = {
  root: string; now(): number; network(): boolean; load(): Promise<{ ready: boolean }>; pause(ms: number): Promise<void>;
  settle(thread: string, latestTurn: string): Promise<void>;
};
const live = (): Live => ({ root: t3home(), now: Date.now, network: hasNetwork, load: machineLoad, pause: ms => new Promise(done => setTimeout(done, ms)), settle: settleThread });

// One that T3 refuses does not keep the others from being settled.
async function settleAll(on: Live, asked: Asked) {
  let refused: unknown;
  for (const t of threadsOf(on.root, asked).filter(limited)) await on.settle(t.id, last(t)!.id).catch(e => { refused ??= e; });
  if (refused) throw refused;
}
// Settles what stopped on a limit, then tells how the step stands. T3 refuses to settle a thread in which something newer
// started, and the caller looks again.
// `settle` false: only tells.
async function look(on: Live, asked: Asked, result: string, held: number, settle = true): Promise<typeof Look.Type> {
  if (settle) await settleAll(on, asked);
  const threads = threadsOf(on.root, asked), receipt = receiptOf(threads, result, on.now(), held), mains = threads.filter(t => !t.sub);
  const resets = mains.filter(limited).map(t => Date.parse(last(t)!.failure.resetAt ?? "")).filter(Number.isFinite);
  return { receipt, reset: resets.length ? Math.max(...resets) : null,
    others: mains.filter(t => t.id !== receipt.thread && t.path && t.path !== receipt.path).map(t => t.path) };
}

// When T3's own second start gets through, the first thread is still set to resume at the reset, next to it. So that thread is
// settled while the step still runs. This only reads one row until a second start happens. It ends with a cancelled run, whose
// cleanup T3 holds back until every step under way is over. No look follows then, so it settles first, with a few tries at most.
async function watch(on: Live, asked: Asked, over: () => boolean) {
  for (let left = LOOKS; !over() && left; await on.pause(WATCH)) {
    let ended = false;
    try {
      ended = runOver(on.root, asked.run);
      const tries = read(on.root, db => (db.prepare("SELECT attempts FROM workflow_steps WHERE run_id=? AND name=?").get(asked.run, asked.step) as any)?.attempts);
      if (!ended && !(tries > 1)) continue;
      await settleAll(on, asked);
      return;
    } catch { if (ended) left--; /* The look after the step settles what is left. */ }
  }
}

// Whether T3 has started a step, which it records first. Records that cannot be read say neither, so it reads them until they can.
async function started(on: Live, run: string, step: string, signal?: AbortSignal) {
  for (;;) {
    try { return rowsOf(on.root, run).some(x => x.name === step); } catch (e) { if (signal?.aborted) throw e; }
    await on.pause(WATCH);
  }
}

const again = (brief: string, end: string, others: ReadonlyArray<string>) => [
  `${end === "limit" ? "A usage limit" : "An interruption"} cut off your work on the task below before you returned a result. Check first what already took effect, here and in every other system the task touches, and do not repeat it. Then finish the task.`,
  ...(others.length ? [`The same task was also started in ${others.join(", ")}. Check whether anything there is worth keeping.`] : []),
  "The task:", brief].join("\n\n");

// `model`: required for a new thread. `cuts`: how often a turn that was cut off or not sent is started again, 3 by
// default. `fallback`: a model that takes over in a new thread when the quota is low or used up; with
// `fallbackUnsentOnly` never once the work has begun. `notAfter`: no turn starts later than this time.
// `delegates`: the task needs subagents, such as an independent review, so it is not told to work alone. `runtimeMode`: "auto"
// unless the workflow names another one for its new threads. `recheck`: runs in the workflow after every wait, right before
// the turn starts, as what was true before a long wait may no longer be. It gets the step and whether work on the task has begun,
// and returns why the turn may not start, or "". The step then fails with `refused`. Its own steps need names made from `step`,
// which differs each time.
// `waitsForSubagents`: the workflow waits for subagents itself, in `recheck` and after the step, so without `recheck` it does
// nothing. A turn that broke off is then told as soon as the step's own threads have ended, whatever subagents they left at work.
// `once`: a model that got this far is never started again here, whatever became of its turn. Only `fallback` can still take over,
// also after a usage limit cut off work that has begun, unless `fallbackUnsentOnly`. So the brief must be safe to repeat, as it must be
// for T3's own second start: it looks for what is already there before it writes, and writes nothing when it cannot look.
export function limitedAgent(host: typeof T3, run: { id: string }, status?: StatusReporter, on: Live = live()) {
  const attempt = <A>(f: (signal?: AbortSignal) => Promise<A> | A) => Effect.tryPromise({ try: async (signal?: AbortSignal) => f(signal), catch: e => e as Error });
  // `earlier`: what happened before a fallback took over. `gave`: how often it let another start go first.
  const start = (name: string, input: any, earlier = { waited: false, begun: false, gave: 0 }): any => Effect.gen(function* () {
    const { cuts = 3, once, fallback, fallbackUnsentOnly, notAfter, quotaRecovery, delegates, recheck, waitsForSubagents, ...options } = input;
    const patience = waitsForSubagents && recheck ? 0 : SUBAGENT;
    // A continued thread keeps its model and its place.
    const { model: _m, project: _p, workspace: _w, title: _t, runtimeMode: _r, interactionMode: _i, ...inThread } = options;
    const task = String(options.brief ?? "").trim(), alone = delegates === true ? "" : workAlone;
    if (!task) return yield* host.stop("An agent step has no brief.");
    if (options.environment) return yield* host.stop("An agent with a usage-limit wait runs on this server only.");
    // Without one, T3 takes its own fallback once the project's default is used up, and nothing here has checked that one.
    if (!options.thread?.threadId && !options.model) return yield* host.stop("An agent step in a new thread needs a model.");
    const late = (at: number) => Number.isFinite(notAfter) && at >= notAfter;
    // The wait before look `i`, which ends when the time for this step does.
    const pause = (i: number, at: number) => Duration.millis(Number.isFinite(notAfter) ? Math.min(retryDelay(i), Math.max(1000, notAfter - at)) : retryDelay(i));
    let thread: string = options.thread?.threadId ?? "", brief = task, step = name, stops = 0, limits = 0, since = 0, after = 0, gave = earlier.gave;
    let receipt: Receipt = { state: "unsent", end: "", thread, turn: "", path: "", startedAt: "", endedAt: "", error: "" };
    // A model that takes over but never gets the task does not undo what the first one was sent.
    const other = (waited: boolean) => Effect.map(start(name + "/fallback", { ...input, model: fallback, fallback: undefined, thread: undefined },
      { waited: earlier.waited || waited, begun: earlier.begun || receipt.state === "finished", gave }), (r: any) =>
      r.receipt.state === "unsent" && receipt.state !== "unsent" ? { ...r, receipt, ...(receipt.thread && { thread: { threadId: receipt.thread } }) } : r);
    const failed = (reason: string, more = {}) => ({ outcome: "failed" as const, reason, receipt, ...more });
    for (let n = 1; ; n++, step = `${name}/continue-${n - 1}`) {
      let held = false, waiting = false, checked = false, checks = 0, soon = ""; // soon: what the next look waits for, "busy" or "offline"
      for (let i = 1; ; i++) {
        // Read-only, so what goes wrong here only delays the start.
        // One that has just been checked again has given way already.
        const yielding = gave < YIELDS && !checked;
        const gateNow = async () => {
          const at = { kind: "wait", after: thread ? turnsBefore(on.root, thread) : 0, at: on.now() };
          if (late(at.at)) return { ...at, kind: "late" };
          if (!armed(on.root)) return { ...at, kind: "off" };
          if (!on.network()) return { ...at, kind: "offline" };
          const provider = ({ codex: "Codex", claudeAgent: "Claude" } as Record<string, string>)[thread ? providerOf(on.root, thread) : options.model.instanceId];
          if (provider && low(on.root, provider, on.now() / 1000, since)) return { ...at, kind: "low" };
          const { ready } = await on.load();
          const then = on.now(); // the sample takes a moment, in which the deadline can pass
          return { ...at, at: then, kind: late(then) ? "late" : !ready ? "busy" : yielding && behind(on.root, run.id, step) ? "behind" : "ready" };
        };
        // Room can come back at any moment and nothing tells of it. So a start that found none looks again within a minute, however
        // long it has waited, all inside one step: the journal stays small, and after a restart T3 runs an open step again. The
        // looks of several starts drift apart. T3 lets a step of a cancelled run finish, so this one ends by itself.
        // It also ends when it gives way: the journal keeps the count, which a restart would lose here.
        const room = async (signal?: AbortSignal) => {
          for (let broken = 0; ;) {
            for (let left = 8 + Math.floor(Math.random() * 5); left; left--) {
              await on.pause(WATCH);
              if (signal?.aborted || Number.isFinite(notAfter) && late(on.now())) break;
              try { if (runOver(on.root, run.id)) return { kind: "wait", after: 0, at: on.now() }; } catch { /* The look tells when the records stay unreadable. */ }
            }
            if (signal?.aborted) throw Error("The wait was ended.");
            try {
              const gate = await gateNow();
              broken = 0;
              if (gate.kind !== soon) return gate;
            } catch (e) { if (++broken >= LOOKS) throw e; }
          }
        };
        const tried = yield* host.step.try(`limits/${soon ? "room" : "ready"}/${i}/${step}`, { returns: Ready }, attempt(soon ? room : gateNow));
        soon = "";
        let gate = tried.outcome === "done" ? tried.value : undefined;
        if (!gate) {
          const at = yield* host.step(`limits/time/${i}/ready/${step}`, { returns: Schema.Number }, Effect.sync(on.now));
          gate = { kind: late(at) ? "late" : "wait", after: 0, at };
        }
        after = gate.after;
        if (gate.kind === "behind") gave++;
        if (gate.kind === "ready") {
          if (!recheck || checked || !(held || n > 1 || earlier.waited)) break;
          if (waiting && status) yield* status.restore();
          waiting = false;
          const refused: string = yield* recheck({ step: checks++ ? `${step}/${checks}` : step, begun: earlier.begun || receipt.state === "finished" });
          if (refused) return failed(refused, { refused: true, ...(receipt.thread && { thread: { threadId: receipt.thread } }) });
          checked = true; // It may have taken long, so all of the above has to hold once more.
          continue;
        }
        const instead = gate.kind === "low" && fallback && (n === 1 || !fallbackUnsentOnly);
        if (waiting && status && (instead || gate.kind === "late")) yield* status.restore();
        if (gate.kind === "late") return failed("The time for this step passed before it could start.", { expired: true });
        if (instead) return yield* other(held || n > 1);
        if (status) yield* status.hold(gate.kind === "off" ? "Waiting because new agents are switched off" : gate.kind === "low" ? "Waiting for the model's quota" : SOON[gate.kind] ?? "Waiting until an agent can start");
        held = waiting = true;
        checked = false;
        if (SOON[gate.kind]) { soon = gate.kind === "behind" ? "busy" : gate.kind; continue; }
        yield* host.sleep(`limits/hold/${i}/${step}`, pause(i, gate.at));
      }
      if (waiting && status) yield* status.restore();
      // T3's journal and the status take a moment to write, and the deadline can pass meanwhile. This look at the clock is not
      // journaled, as that would take a moment too. A replay still ends the same way: a turn that was sent is kept, and one that
      // was refused here is refused again, as the clock only moves on.
      if (late(on.now()) && !(yield* attempt(signal => started(on, run.id, step, signal)))) return failed("The time for this step passed before it could start.", { expired: true });
      const asked = { run: run.id, step, thread, after }, opened = !thread;
      let over = false;
      const sent = host.agent.try(step, thread
        ? { ...inThread, brief: brief + alone, thread: { threadId: thread } }
        : { ...options, brief: brief + alone, title: options.title?.trim() || "Workflow " + name, runtimeMode: options.runtimeMode ?? "auto" });
      const [turn] = opened ? yield* Effect.all([Effect.map(sent, (t: any) => { over = true; return t; }),
        host.step.try(`limits/watch/${step}`, { returns: Schema.Null }, attempt(async signal => { await watch(on, asked, () => over || !!signal?.aborted); return null; }))],
      { concurrency: 2 }) : [yield* sent];
      const done = turn.outcome === "done";
      let seen: typeof Look.Type | undefined;
      const result = done ? turn.thread?.threadId ?? "" : "";
      let paused = false;
      for (let i = 1, broken = 0; ; i++) {
        const r = yield* host.step.try(`limits/after/${i}/${step}`, { returns: Look }, attempt(() => look(on, asked, result, patience)));
        if (r.outcome === "done") seen = r.value;
        // A result is not held back by a second thread that still runs. T3 may also continue a thread by itself after a restart.
        if (r.outcome === "done" && (done || seen!.receipt.state !== "unknown")) break;
        const at = yield* host.step(`limits/time/${i}/${step}`, { returns: Schema.Number }, Effect.sync(on.now)), expired = late(at);
        if (r.outcome !== "done" && (++broken >= LOOKS || expired)) {
          // A thread may still be set to resume, so nothing is sent again. What is known of it is told all the same.
          const only = yield* host.step.try(`limits/seen/${step}`, { returns: Look }, attempt(() => look(on, asked, result, patience, false)));
          if (only.outcome === "done") seen = done ? only.value : { ...only.value, receipt: { ...only.value.receipt, state: "unknown" as const } };
          break;
        }
        if (expired) break;
        if (status) yield* status.hold("Waiting for the agent's last turn to end");
        paused = true;
        yield* host.sleep(`limits/look/${i}/${step}`, pause(i, at));
      }
      if (status && paused) yield* status.restore();
      if (done) {
        receipt = { ...(seen?.receipt ?? { ...receipt, turn: "", path: "", startedAt: "", endedAt: "" }), state: "finished", end: "done", thread: result, error: "" };
        return { outcome: "done" as const, value: turn.value, thread: turn.thread, receipt };
      }
      if (!seen || seen.receipt.state === "unknown") {
        receipt = { ...(seen?.receipt ?? receipt), state: "unknown" };
        return failed("The agent's turn ended without a result, and what became of it is not known.");
      }
      // Once a turn was sent, a later start that did not get through does not make the step unsent.
      if (seen.receipt.state === "finished" || n === 1) receipt = seen.receipt;
      const { end } = seen.receipt;
      if (end === "halted") return failed(String(turn.reason ?? "The agent's turn was stopped."), { thread: { threadId: receipt.thread } });
      if (end === "limit") {
        if (fallback && !fallbackUnsentOnly) return yield* other(true);
        if (once) return failed("A usage limit cut off the agent.", { thread: { threadId: receipt.thread } });
        const now = yield* host.step(`limits/time/reset/${step}`, { returns: Schema.Number }, Effect.sync(on.now));
        // A reset that is over and still limited does not turn into a loop.
        const wait = seen.reset === null ? NO_RESET : Math.max(seen.reset - now + 1000, limits ? retryDelay(limits) : 1000);
        limits++;
        if (late(now + wait)) return failed("The usage limit ends after the time for this step.", { expired: true, thread: { threadId: receipt.thread } });
        if (status) yield* status.hold("Waiting until the usage limit resets");
        since = (now + wait) / 1000;
        yield* host.sleep(`limits/reset/${step}`, Duration.millis(wait));
        if (status) yield* status.restore();
      } else {
        if (once || ++stops > cuts) return failed(String(turn.reason ?? "The agent's turn was cut off."), receipt.thread ? { thread: { threadId: receipt.thread } } : {});
        const at = yield* host.step(`limits/time/cut/${step}`, { returns: Schema.Number }, Effect.sync(on.now));
        yield* host.sleep(`limits/cut/${step}`, pause(stops, at));
      }
      if (seen.receipt.state === "finished") { thread = receipt.thread; brief = again(task, end, seen.others); }
    }
  });
  // T3 leaves the threads of a step open. They are put away once its work is over, and a later turn opens one again.
  const tidy = (name: string, options: any) => Effect.gen(function* () {
    const r = yield* start(name, options);
    if (r.receipt.state === "finished") yield* host.step.try(`limits/settle/${name}`, { returns: Schema.Null }, attempt(async () => {
      const steps = rowsOf(on.root, run.id).filter(x => x.kind === "agent" && x.name.startsWith(name) && /^(\/fallback|\/continue-\d+)*$/.test(x.name.slice(name.length)));
      const ids = new Set([r.receipt.thread, ...steps.flatMap(x => threadsOf(on.root, { run: run.id, step: x.name }).map(t => t.id))]);
      const threads = [...ids].flatMap(thread => threadsOf(on.root, { run: run.id, step: name, thread }));
      for (const t of threads) if (!t.live && last(t)) await on.settle(t.id, last(t)!.id).catch(() => {});
      return null;
    }));
    return r;
  });
  const must = (name: string, options: any) => Effect.gen(function* () {
    const r = yield* tidy(name, options);
    return r.outcome === "done" ? { value: r.value, thread: r.thread, receipt: r.receipt } : yield* host.stop("Agent failed. Inspect this step and its receipt.");
  });
  return Object.assign(must, { try: tidy });
}
