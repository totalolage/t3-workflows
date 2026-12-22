// All model turns go to one local stock T3 peer with automatic recovery off.
// The master instance owns workflow journals and keeps its normal preferences.
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { hasNetwork } from "./network-v1.ts";
import { retryDelay } from "./reconnect-v1.ts";
import { checkQuota, OldObservation } from "./quota-v1.ts";
import { t3home, registeredProject, workerIdle, verifyWorker, workerStarting, listening } from "./worker-v1.ts";

import { checkLaunch, digest, priorTurn, quotaFailure } from "./worker-evidence-v1.ts";
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const windowSeconds = 5 * 3600;
const marker = (id: string) => "\n\nWorkflow dispatch " + id + ". Do this task once. Do not monitor, schedule or delegate it.";
const providers = (provider?: string) => {
  if (provider === "codex") return ["Codex"];
  if (provider === "claudeAgent") return ["Claude"];
  if (provider === undefined) return ["Claude", "Codex"];
  throw Error("Unsupported provider");
};
// This outcome is available only before a permit is issued. Neither provider
// failures nor ambiguous handoffs can be converted into a missed deadline.
class ExpiredBeforeDispatch extends Error {}
type Admission = {
  token: string; peer: string; project?: string; model?: any; nonce: string; digest: string;
  step: string; thread?: string; prior?: string; provider: string; issued: number; spent: boolean; notAfter?: number;
};

export function budget(root: string, clock = () => Date.now() / 1000, ready = listening, connected = hasNetwork) {
  const dir = join(root, "workflow-safety");
  const mutex = join(dir, "budget-mutex.sqlite");
  const state = join(dir, "budget.json");
  function save(value: object) {
    const tmp = join(dir, randomUUID());
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, state);
  }
  function change<T>(fn: () => T) {
    // A directory lock survives a power loss. An empty, dedicated SQLite
    // transaction holds the OS lock only while this process is alive. The
    // JSON ledger stays authoritative, including every ambiguous permit.
    const db = new DatabaseSync(mutex);
    try {
      db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      if (existsSync(join(dir, "install.lock")) || existsSync(join(dir, "lock")))
        throw Error("Workflow install or legacy budget change in progress");
      return fn();
    } finally { db.close(); }
  }
  function ledger(value: any, now: number): number[] {
    if (!Number.isFinite(now) || !Array.isArray(value.calls) ||
        value.calls.some((at: number) => !Number.isFinite(at) || at < 0 || at > now))
      throw Error("Invalid workflow ledger");
    return value.calls.filter((at: number) => now - at < windowSeconds);
  }
  // Read only. No permit exists during a boot wait. A disarm, real limit,
  // conflicting lease or changed configuration takes the ordinary guarded path.
  async function startupDelay(options: any, delay: number, recovery?: string): Promise<number> {
    try {
      // No admission is needed to report evidence after a deadline, even
      // when the budget is closed or a different turn holds the lease.
      const now = clock();
      if (Number.isFinite(options.notAfter)) {
        const left = options.notAfter - now * 1000;
        if (left <= 0) return -1;
        delay = Math.min(delay, Math.ceil(left));
      }
      const current = read(state);
      if (recovery) {
        // Only the already approved stop can wait for this worker. Disarm
        // invalidates the answer. Reserve rechecks the failure and fresh quota.
        if (current.armed !== false || current.blocked !== recovery ||
            (current.active !== null && current.active.token !== recovery)) return 0;
        return (await workerStarting(root, ready)) || !connected() ? delay : 0;
      }
      if (current.armed !== true || current.active !== null || current.blocked ||
          ledger(current, now).length >= 10) return 0;
      if (await workerStarting(root, ready)) return delay;
      const provider = options.thread?.threadId
        ? priorTurn(root, options.thread.threadId).provider
        : (options.model ?? read(join(root, "userdata/settings.json")).defaultModelSelection)?.instanceId;
      try { checkQuota(root, providers(provider), now); }
      catch (error) {
        // A healthy but old reading must be replaced by the existing cache
        // writer. No workflow refresh, provider request or limit recovery.
        if (error instanceof OldObservation) return delay;
        return 0;
      }
      if (!connected()) return delay;
    } catch { /* reserve performs every identity and safety check again */ }
    return 0;
  }
  function reserve(name: string, options: any, recovery?: string) {
    return change(() => {
      const now = clock();
      // Admission may race with the deadline after the queued readiness check,
      // including a wake from a human quota decision. Preserve all prior leases.
      if (Number.isFinite(options.notAfter) && options.notAfter <= now * 1000)
        throw new ExpiredBeforeDispatch("Task expired before dispatch");
      const current = read(state);
      const calls = ledger(current, now);
      let failedAt = -1;
      if (recovery) {
        const failure = current.active && quotaFailure(root, current.active);
        if (current.armed !== false || current.blocked !== recovery ||
            (current.active !== null && (current.active.token !== recovery || !failure)))
          throw Error("Recovery no longer matches an unresolved quota stop");
        failedAt = failure?.failedAt ?? -1;
      } else if (current.armed !== true || current.active !== null) throw Error("Workflow budget closed or occupied");
      try {
        const { environment: peer } = verifyWorker(root);
        workerIdle(root);
        if (!name || typeof options.brief !== "string" || !options.brief.trim() || options.environment != null || options.issue != null)
          throw Error("Invalid workflow dispatch");
        const thread = options.thread?.threadId;
        if (options.thread !== undefined && (!thread || options.thread.environment !== peer || options.model || options.project))
          throw Error("Continuation must belong to this worker");
        const model = thread ? undefined : options.model ?? read(join(root, "userdata/settings.json")).defaultModelSelection;
        if (!thread && (!model?.instanceId || !model.model)) throw Error("Explicit model required");
        const previous = thread && priorTurn(root, thread);
        const provider = previous?.provider ?? model?.instanceId;
        if (!provider) throw Error("Unknown workflow provider");
        const needed = providers(provider);
        if (options.notAfter != null && !Number.isFinite(options.notAfter))
          throw Error("Invalid task deadline");
        try {
          if (calls.length >= 10) throw Error("Five-hour dispatch cap reached");
          checkQuota(root, needed, now, failedAt);
        } catch (error) {
          const blocked = recovery || randomUUID();
          save({ ...current, armed: false, calls, blocked });
          return { blocked, problem: (error as Error).message };
        }
        const nonce = randomUUID();
        const active: Admission = {
          token: randomUUID(), peer, project: thread ? undefined : registeredProject(root, options.project),
          provider, model, prior: previous?.turn, notAfter: options.notAfter, nonce, digest: digest(options.brief + marker(nonce)), step: name, thread, issued: now, spent: false,
        };
        save({ armed: true, calls: [...calls, now], active });
        return active;
      } catch (error) {
        save({ ...current, armed: false, calls });
        throw error;
      }
    });
  }
  function allowed(current: any): Admission {
    const active: Admission = current.active;
    const now = clock();
    if (current.armed !== true || !active || active.spent !== false ||
        (active.notAfter != null && active.notAfter <= now * 1000) ||
        !(active.issued <= now && now - active.issued < 180) ||
        ledger(current, now).length > 10 || current.calls.at(-1) !== active.issued ||
        verifyWorker(root).environment !== active.peer)
      throw Error("No live workflow permit");
    workerIdle(root);
    checkQuota(root, providers(active.provider), now);
    return active;
  }
  function consume(name: string, args: any) {
    return change(() => {
      const current = read(state);
      const active = allowed(current);
      const run = checkLaunch(root, active, name, args);
      // Spend before forwarding. A lost reply, host retry or correction cannot launch again.
      save({ ...current, active: { ...active, spent: true, request: args.clientRequestId, run } });
    });
  }
  // An Effect agent wait can suspend and replay the whole function. Only an
  // already spent permit may rejoin it. The peer filter refuses a second send.
  function mayRejoin(admission: Admission) {
    try {
      const active = read(state).active;
      return active?.token === admission.token && active?.spent === true &&
        verifyWorker(root).environment === admission.peer;
    } catch { return false; }
  }
  function finish(token: string, ok: boolean) {
    return change(() => {
      const current = read(state);
      if (current.active?.token !== token || (ok && current.active.spent !== true))
        throw Error("No matching spent workflow lease");
      // A failure may hide a queued or accepted write. Keep its identity for inspection.
      let failure;
      try { if (!ok) failure = quotaFailure(root, current.active); } catch { /* Missing evidence leaves the lease locked. */ }
      save({ armed: current.armed === true && ok, calls: current.calls,
        active: !ok && current.active.spent ? current.active : null, ...(failure ? {blocked: token} : {}) });
      return failure;
    });
  }
  function setArmed(armed: boolean, confirm?: () => void) {
    return change(() => {
      const current = read(state);
      if (armed) {
        if (current.active !== null || current.blocked) throw Error("Resolve open permits and quota stops first");
        const calls = ledger(current, clock());
        if (calls.length >= 10) throw Error("Workflow budget exhausted");
        if (!confirm) throw Error("Missing admission checks");
        confirm();
        save({ armed: true, active: null, calls });
      } else {
        // Revocation also invalidates a delayed manual quota answer.
        save({ ...current, armed: false, blocked: undefined });
      }
    });
  }
  function release(token: string, confirm: (a: any) => void) {
    return change(() => {
      const current = read(state);
      if (current.armed !== false || !token || current.active?.token !== token)
        throw Error("Disarm and inspect the exact outstanding permit first");
      confirm(current.active);
      save({ armed:false, active:null, calls:ledger(current, clock()) });
    });
  }
  return { reserve, consume, mayRejoin, finish, setArmed, release, startupDelay };
}

// A production owner turn is independently recoverable and has no one-shot
// receipt. Workflow entry points must never bypass the isolated agent path.
export function beforeThreadCommand(args: string[]) {
  if (args.some((arg, i) => arg === "thread" && ["send", "start"].includes(args[i + 1])))
    throw Error("Direct workflow thread dispatch is disabled. Use a report, decision or worker step.");
}

export function guardedAgent(host: typeof T3, gate = budget(t3home())) {
  // Check readiness after queueing. The host can sleep while a different
  // workflow holds the pool. Return the place before any wait or question.
  const attempt = (name: string, options: any, i: number, recovery?: string) =>
    host.within("workflow-agents-v1", { limit: 1 }, Effect.gen(function* () {
      const delay = yield* host.step("budget/readiness/" + i + "/" + name, { returns: Schema.Number },
        Effect.promise(() => gate.startupDelay(options, retryDelay(i), recovery)));
      if (delay < 0) return { expired: true };
      if (delay > 0) return { delay };
      let acquired: string | undefined;
      const saved = yield* host.step("budget/admit/" + name, { returns: Schema.String }, Effect.sync(() => {
        try {
          const permit = gate.reserve(name, options, recovery);
          if ("token" in permit) acquired = permit.token;
          return JSON.stringify(permit);
        } catch (error) {
          return error instanceof ExpiredBeforeDispatch ? JSON.stringify({ expired: true }) : "";
        }
      }));
      if (!saved) return yield* host.stop("Model budget closed. Inspect quota, worker and outstanding leases.");
      const record = JSON.parse(saved);
      if (record.blocked || record.expired) return record;
      if (!record.token) return yield* host.stop("Incomplete model admission.");
      const canDispatch = acquired === record.token || (yield* Effect.sync(() => gate.mayRejoin(record)));
      const { runtimeMode, interactionMode, workspace, notAfter, quotaRecovery, ...task } = options;
      const opts = record.thread
        ? { ...task, brief: options.brief + marker(record.nonce), thread: { threadId: record.thread, environment: record.peer } }
        : { ...task, brief: options.brief + marker(record.nonce), model: record.model, project: record.project,
            environment: record.peer, title: options.title?.trim() || "Workflow " + name, runtimeMode: "auto", ...(workspace && {workspace}), ...(interactionMode && {interactionMode}) };
      const turn = canDispatch ? yield* host.agent.try(name, opts) : undefined;
      const receipt = yield* host.step("budget/finish/" + name, { returns: Schema.String }, Effect.try(() => {
        if (!turn) return "";
        const failure = gate.finish(record.token, turn.outcome === "done");
        return JSON.stringify({ token: record.token, turn, failure });
      }));
      if (!receipt) return yield* host.stop("Interrupted model admission. Inspect the turn and lease before recovery.");
      const result = JSON.parse(receipt);
      if (result.token !== record.token) return yield* host.stop("Model receipt did not match its lease.");
      return result.failure ? { blocked: record.token, failure: result.failure } : result;
    }));
  const dispatch = (optional: boolean) => (name: string, options: any) => Effect.gen(function* () {
    let retry: string | undefined;
    for (let n = 0; ; n++) {
      const step = n ? name + "/quota-resume-" + n : name;
      let result;
      for (let i = 1; ; i++) {
        result = yield* attempt(step, options, i, retry);
        if (!result.delay) break;
        yield* host.sleep("budget/offline/" + i + "/" + step, Duration.millis(result.delay));
      }
      if (result.expired) {
        const reason = "Work expired before dispatch. No new turn was sent.";
        if (optional) return { outcome: "failed" as const, expired: true, reason };
        return yield* host.stop(reason);
      }
      if (!result.blocked) {
        if (optional) return result.turn;
        if (result.turn.outcome !== "done") return yield* host.stop("Agent failed. Workflow model budget closed.");
        return { value: result.turn.value, thread: result.turn.thread };
      }
      if (result.failure && options.quotaRecovery === false)
        return yield* host.stop("Usage limit during a non-repeatable step. Check its journal and partial work before starting again.");
      const detail = result.failure
        ? "The worker reported a usage limit. Reset " + (result.failure.reset || "unknown") +
          ". Check the original agent and any external changes first. Retrying repeats the step."
        : result.problem + ". No new turn was sent.";
      const answer = yield* host.ask("budget/recovery/" + step, {
        title: "Quota paused · " + (options.title || name).slice(0, 130),
        data: { body: detail + " Resume checks the latest local quota and dispatch budget again. No automatic retry." },
        choices: ["Keep stopped", "I verified it is safe to resume once"],
      });
      if (Option.isNone(answer) || answer.value.choice !== "I verified it is safe to resume once")
        return yield* host.stop("Stopped at the quota decision. No new dispatch.");
      retry = result.blocked;
    }
  });
  return Object.assign(dispatch(false), { try: dispatch(true) });
}
