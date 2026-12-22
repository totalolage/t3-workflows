import type { StatusReporter } from "./status1.ts";
// Independent model turns run concurrently in a local T3 peer with automatic recovery off.
// The master instance owns workflow journals and keeps its normal preferences.
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { hasNetwork } from "./network-v1.ts";
import { machineLoad } from "./machine-load.ts";
import { disconnected, retryDelay } from "./reconnect-v1.ts";
import { checkQuota, OldObservation } from "./quota-v1.ts";
import { t3home, registeredProject, workerReady, verifyWorker, workerStarting, listening } from "./worker-v1.ts";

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
// No sample was taken. Revalidate so a genuine quota stop can still ask its
// question. Even if the policy changed in between, this cannot grant a turn.
const rejectOnly = -2;
type Admission = {
  token: string; peer: string; project?: string; model?: any; nonce: string; digest: string;
  step: string; thread?: string; prior?: string; provider: string; issued: number; spent: boolean; notAfter?: number;
  run?: string; request?: string; retryRun?: string; uncertain?: boolean;
};

type Blocked = { token: string; provider: string; step: string; failure?: Admission };
type Ledger = {
  version: 2; armed: boolean; active: Admission[]; blocked: Blocked[];
  calls: number[]; failedAt: Record<string,number>;
};
export const initialLedger = (calls: number[] = []): Ledger =>
  ({version:2,armed:false,active:[],blocked:[],calls,failedAt:{}});

export function budget(root: string, clock = () => Date.now() / 1000, ready = listening,
                       connected = hasNetwork, sample: () => Promise<{ready:boolean}> = machineLoad) {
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
  function ledger(now = clock()): Ledger {
    const value = read(state);
    // Migrate only a drained, deliberately disarmed single-slot deployment.
    const book: Ledger = value.armed === false && value.active === null && !value.blocked &&
      value.version === undefined && Array.isArray(value.calls) ? initialLedger(value.calls) : value;
    if (book.version !== 2 || typeof book.armed !== "boolean" || !Array.isArray(book.active) ||
        !Array.isArray(book.blocked) || !book.failedAt || typeof book.failedAt !== "object" || Array.isArray(book.failedAt) ||
        Object.values(book.failedAt).some(at => !Number.isFinite(at) || at < 0 || at > now) ||
        !Number.isFinite(now) || !Array.isArray(book.calls) ||
        book.calls.some(at => !Number.isFinite(at) || at < 0 || at > now))
      throw Error("Invalid workflow ledger");
    const keys = new Set<string>();
    for (const entry of [...book.active, ...book.blocked]) {
      if (!entry?.token || !entry.step || !entry.provider || keys.has(entry.token)) throw Error("Invalid workflow permit");
      keys.add(entry.token);
    }
    // Diagnostic history only. No turn-count ceiling.
    book.calls = book.calls.filter(at => now - at < windowSeconds);
    return book;
  }
  function inspect() {
    return change(() => {
      const current = ledger();
      const running = workerReady(root,current.active);
      return { running, current };
    });
  }
  function quota(current: Ledger, provider: string, now: number) {
    checkQuota(root,providers(provider),now,current.failedAt[provider] ?? -1);
  }
  // All waits happen before admission. Only a journalled work item can reach
  // this path. Never sample load under the ledger lock or during a model turn.
  async function startupDelay(options: any, delay: number, recovery?: string): Promise<number> {
    const bound = (ms: number) => {
      if (!Number.isFinite(options.notAfter)) return ms;
      const left = options.notAfter - clock() * 1000;
      return left <= 0 ? -1 : Math.min(ms, Math.ceil(left));
    };
    if (bound(delay) < 0) return -1;
    try {
      const current = ledger();
      if (!current.armed || (recovery && !current.blocked.some(b=>b.token === recovery))) return rejectOnly;
      if (await workerStarting(root,ready)) return bound(delay);
      const provider = options.thread?.threadId
        ? priorTurn(root,options.thread.threadId).provider
        : (options.model ?? read(join(root,"userdata/settings.json")).defaultModelSelection)?.instanceId;
      if (!recovery) {
        try { quota(current,provider,clock()); }
        catch (error) { return error instanceof OldObservation ? bound(delay) : rejectOnly; }
      }
      if (!connected()) return bound(delay);
    } catch (error) {
      // A transport failure or busy local database during readiness is safe
      // to retry. Permission, identity and configuration errors still stop.
      if (disconnected(error) || /\b(?:SQLITE_BUSY|database is locked)\b/i.test(String(error)))
        return bound(delay);
      return rejectOnly;
    }
    try {
      if ((await sample()).ready === true) return bound(0);
    } catch { /* Missing pressure evidence is a temporary hold. */ }
    return bound(Math.min(delay, 30_000));
  }
  function reserve(name: string, options: any, recovery?: string, sampled = true) {
    return change(() => {
      const now = clock();
      if (Number.isFinite(options.notAfter) && options.notAfter <= now * 1000)
        throw new ExpiredBeforeDispatch("Task expired before dispatch");
      const current = ledger(now);
      if (!current.armed) throw Error("Workflow budget closed");
      const { environment: peer } = verifyWorker(root);
      workerReady(root,current.active);
      if (!name || typeof options.brief !== "string" || !options.brief.trim() || options.environment != null || options.issue != null)
        throw Error("Invalid workflow dispatch");
      const thread = options.thread?.threadId;
      if (options.thread !== undefined && (!thread || options.thread.environment !== peer || options.model || options.project))
        throw Error("Continuation must belong to this worker");
      if (thread && current.active.some(a => a.thread === thread)) throw Error("Continuation already reserved");
      const model = thread ? undefined : options.model ?? read(join(root,"userdata/settings.json")).defaultModelSelection;
      if (!thread && (!model?.instanceId || !model.model)) throw Error("Explicit model required");
      const previous = thread && priorTurn(root,thread);
      const provider = previous?.provider ?? model?.instanceId;
      if (!provider) throw Error("Unknown workflow provider");
      providers(provider);
      if (options.notAfter != null && !Number.isFinite(options.notAfter)) throw Error("Invalid task deadline");
      const stopped = current.blocked.find(b => b.token === recovery);
      let retryRun: string | undefined;
      if (recovery) {
        if (!stopped || stopped.provider !== provider ||
            (stopped.failure && !quotaFailure(root,stopped.failure)))
          throw Error("Recovery no longer matches an unresolved quota stop");
        retryRun = stopped.failure?.run;
      }
      try { quota(current,provider,now); }
      catch (error) {
        const blocked = recovery ?? randomUUID();
        if (!stopped) current.blocked.push({token: blocked, provider, step: name});
        save(current);
        return { blocked, problem: (error as Error).message };
      }
      if (!sampled) throw Error("Admission changed before machine load was measured");
      const nonce = randomUUID();
      const active: Admission = {
        token: randomUUID(), peer, project: thread ? undefined : registeredProject(root,options.project),
        provider, model, prior: previous?.turn, notAfter: options.notAfter, nonce, retryRun,
        digest: digest(options.brief + marker(nonce)), step: name, thread, issued: now, spent: false,
      };
      current.active.push(active);
      current.calls.push(now);
      if (stopped) current.blocked.splice(current.blocked.indexOf(stopped),1);
      save(current);
      return active;
    });
  }
  function consume(name: string, args: any) {
    return change(() => {
      const now = clock();
      const current = ledger(now);
      const hash = typeof args?.message === "string" && digest(args.message);
      const permit = current.active.find(a => a.digest === hash);
      if (!current.armed || !permit || permit.spent !== false ||
          (permit.notAfter != null && permit.notAfter <= now * 1000) ||
          !(permit.issued <= now && now - permit.issued < 180) ||
          verifyWorker(root).environment !== permit.peer)
        throw Error("No live workflow permit");
      workerReady(root,current.active);
      quota(current,permit.provider,now);
      const run = checkLaunch(root,permit,name,args);
      if ((permit.retryRun && permit.retryRun !== run) ||
          current.active.some(a=>a.request === args.clientRequestId))
        throw Error("Duplicate or mismatched workflow action");
      // Persist only this permit's consumption before forwarding the request.
      Object.assign(permit,{ spent:true, request:args.clientRequestId, run });
      save(current);
    });
  }
  function mayRejoin(admission: Admission) {
    try {
      const a = ledger().active.find(p => p.token === admission.token);
      return a?.spent === true && !a.uncertain && a.digest === admission.digest &&
        verifyWorker(root).environment === admission.peer;
    } catch { return false; }
  }
  function finish(token: string, ok: boolean) {
    return change(() => {
      const current = ledger();
      const a = current.active.find(p=>p.token === token);
      if (!a || a.uncertain || (ok && !a.spent)) throw Error("No matching spent workflow lease");
      let failure;
      try { if (!ok) failure = quotaFailure(root,a); } catch { /* preserve unconfirmed receipts */ }
      if (!ok && a.spent && !failure) a.uncertain = true;
      else current.active.splice(current.active.indexOf(a),1);
      if (failure) {
        current.failedAt[a.provider] = Math.max(current.failedAt[a.provider] ?? -1, failure.failedAt);
        if (current.armed) current.blocked.push({token, provider:a.provider, step:a.step, failure:a});
      }
      save(current);
      return failure;
    });
  }
  function setArmed(armed: boolean, confirm?: () => void) {
    return change(() => {
      const current = ledger();
      if (armed) {
        if (current.active.length || current.blocked.length) throw Error("Resolve open permits and quota stops first");
        if (!confirm) throw Error("Missing admission checks");
        confirm();
      } else {
        // Revocation invalidates delayed answers. Never clear a live permit.
        current.blocked = [];
      }
      current.armed = armed;
      save(current);
    });
  }
  function release(token: string, confirm: (a: Admission) => void) {
    return change(() => {
      const current = ledger();
      const a = current.active.find(p=>p.token===token);
      if (current.armed || !token || !a) throw Error("Disarm and inspect the exact outstanding permit first");
      confirm(a);
      current.active.splice(current.active.indexOf(a),1);
      save(current);
    });
  }
  return { reserve, consume, mayRejoin, finish, setArmed, release, startupDelay, inspect, ledger };
}

// A production owner turn is independently recoverable and has no one-shot
// receipt. Workflow entry points must never bypass the isolated agent path.
export function beforeThreadCommand(args: string[]) {
  if (args.some((arg, i) => arg === "thread" && ["send", "start"].includes(args[i + 1])))
    throw Error("Direct workflow thread dispatch is disabled. Use a report, decision or worker step.");
}

export function guardedAgent(host: typeof T3, gate = budget(t3home()), status?: StatusReporter) {
  // Independent steps have independent permits. Only ledger writes serialize.
  const attempt = (name: string, options: any, i: number, recovery?: string) =>
    Effect.gen(function* () {
      let observed: number | undefined;
      const readiness = () => Effect.promise(async () => {
        const delay = await gate.startupDelay(options, retryDelay(i), recovery);
        observed = Date.now();
        return delay;
      });
      const delay = yield* host.step("budget/readiness/" + i + "/" + name, { returns: Schema.Number }, readiness());
      if (i > 1 && delay <= 0 && status) yield* status.restore();
      if (delay === -1) return { expired: true };
      if (delay > 0) return { delay };
      let acquired: string | undefined;
      const saved = yield* host.step("budget/admit/" + name, { returns: Schema.String }, Effect.gen(function* () {
        // A restart between the two journal entries can replay "ready". Check
        // again inside the still-uncommitted step. No lock or permit is held
        // while asleep. A completed admission never enters this effect again.
        let checked = delay;
        if (observed === undefined || Math.abs(Date.now() - observed) > 5000) {
          for (;;) {
            checked = yield* readiness();
            if (checked === -1) return JSON.stringify({ expired: true });
            if (checked <= 0) break;
            yield* Effect.sleep(Duration.millis(checked));
          }
        }
        try {
          const permit = gate.reserve(name, options, recovery, checked === 0);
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
    });
  const dispatch = (optional: boolean) => (name: string, options: any) => Effect.gen(function* () {
    let retry: string | undefined;
    for (let n = 0; ; n++) {
      const step = n ? name + "/quota-resume-" + n : name;
      let result;
      for (let i = 1; ; i++) {
        result = yield* attempt(step, options, i, retry);
        if (!result.delay) break;
        if (status) yield* status.hold("Waiting for a worker to be ready");
        yield* host.sleep("budget/offline/" + i + "/" + step, Duration.millis(result.delay));
      }
      if (result.expired) {
        const reason = "Work expired before dispatch. No new turn was sent.";
        if (optional) return { outcome: "failed" as const, expired: true, reason };
        return yield* host.stop(reason);
      }
      if (!result.blocked) {
        if (optional) return result.turn;
        if (result.turn.outcome !== "done") return yield* host.stop("Agent failed. Inspect this step and its receipt.");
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
        data: { body: detail + " Resume checks the latest local quota and machine load. No automatic retry." },
        choices: ["Keep stopped", "I verified it is safe to resume once"],
      });
      if (Option.isNone(answer) || answer.value.choice !== "I verified it is safe to resume once")
        return yield* host.stop("Stopped at the quota decision. No new dispatch.");
      retry = result.blocked;
    }
  });
  return Object.assign(dispatch(false), { try: dispatch(true) });
}
