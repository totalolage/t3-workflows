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
import { checkQuota, OldObservation, StaleObservationAsk, quotaPolicy, quotaProviders } from "./quota-v1.ts";
import { t3home, registeredProject, workerReady, verifyWorker, workerStarting, listening } from "./worker-v1.ts";

import { checkLaunch, digest, priorTurn, quotaFailure } from "./worker-evidence-v1.ts";
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const windowSeconds = 5 * 3600;
const marker = (id: string) => "\n\nWorkflow dispatch " + id + ". Do this task once. Do not monitor, schedule or delegate it.";
// Gemini is admitted only by an explicit host policy. Without the policy file
// this is the original Claude and Codex mapping.
const providers = (root: string, provider?: string) =>
  quotaProviders(provider, provider === "antigravity" ? quotaPolicy(root) : undefined);
// This outcome is available only before a permit is issued. Neither provider
// failures nor ambiguous handoffs can be converted into a missed deadline.
class ExpiredBeforeDispatch extends Error {}
// No sample was taken. Revalidate so a genuine quota stop can still ask its
// question. Even if the policy changed in between, this cannot grant a turn.
const rejectOnly = -2;
type Admission = {
  token: string; peer: string; project?: string; model?: any; nonce: string; digest: string;
  step: string; thread?: string; prior?: string; provider: string; issued: number; spent: boolean; notAfter?: number;
  run?: string; request?: string; retryRun?: string; uncertain?: boolean; staleOverride?: boolean;
};

type Blocked = { token: string; provider: string; step: string; failure?: Admission; stale?: boolean };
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
  function quota(current: Ledger, provider: string, now: number, allowStale = false) {
    checkQuota(root,providers(root,provider),now,current.failedAt[provider] ?? -1,{ allowStale });
  }
  // All waits happen before admission. Only a journalled work item can reach
  // this path. Never sample load under the ledger lock or during a model turn.
  async function startupDelay(options: any, delay: number, recovery?: string, race?: {error:unknown}) {
    const { admission } = await import("./admission-v1.ts");
    const { workerActivity } = await import("./worker-activity.ts");
    return admission({
      root, clock, ready, connected, sample, ledger, quota,
      activity: () => change(() => workerActivity(root, ledger().active)),
    }, options, delay, recovery, race);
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
      providers(root,provider);
      if (options.notAfter != null && !Number.isFinite(options.notAfter)) throw Error("Invalid task deadline");
      const stopped = current.blocked.find(b => b.token === recovery);
      let retryRun: string | undefined;
      if (recovery) {
        if (!stopped || stopped.provider !== provider ||
            (stopped.failure && !quotaFailure(root,stopped.failure)))
          throw Error("Recovery no longer matches an unresolved quota stop");
        retryRun = stopped.failure?.run;
      }
      const allowStale = Boolean(stopped && stopped.stale === true && !stopped.failure && quotaPolicy(root).staleAction === "ask");
      try { quota(current,provider,now,allowStale); }
      catch (error) {
        const blocked = recovery ?? randomUUID();
        const isStale = error instanceof StaleObservationAsk;
        if (!stopped) current.blocked.push({token: blocked, provider, step: name, ...(isStale ? { stale: true } : {})});
        else if (!stopped.failure) stopped.stale = isStale || undefined;
        save(current);
        return { blocked, problem: (error as Error).message };
      }
      if (!sampled) throw Error("Admission changed before machine load was measured");
      const nonce = randomUUID();
      const active: Admission = {
        token: randomUUID(), peer, project: thread ? undefined : registeredProject(root,options.project),
        provider, model, prior: previous?.turn, notAfter: options.notAfter, nonce, retryRun,
        digest: digest(options.brief + marker(nonce)), step: name, thread, issued: now, spent: false,
        ...(allowStale ? { staleOverride: true } : {}),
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
      quota(current,permit.provider,now,permit.staleOverride === true);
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
  // The relay requires one durable budget/admit/<step> receipt. Prepare
  // inside the numbered step so a temporary refusal can sleep in workflow
  // context without consuming the one receipt or changing the action name.
  // The stop ends the run and nothing restarts it, so a person has to. Their own answer to the quota question needs no reminder.
  const halt = (name:string, reason:string, inbox:boolean) => Effect.gen(function* () {
    yield* admissionNote(host,"admission-stop/" + name,
      noteText(inbox ? "Check a stopped workflow: its agent step could not run" : "Workflow stopped at the quota question",
        reason, "Step " + name),"failed",inbox);
    return yield* host.stop(reason);
  });
  const attempt = (name: string, options: any, i: number, recovery?: string) =>
    Effect.gen(function* () {
      let acquired: Admission | undefined;
      const saved = yield* host.step("budget/readiness/" + i + "/" + name, { returns: Schema.String }, Effect.promise(async () => {
        const check = await gate.startupDelay(options, retryDelay(i), recovery);
        if (check.kind !== "ready" && check.kind !== "quota") return JSON.stringify(timed(check));
        // Another provider takes over an unsent start, so there is no quota stop to record.
        if (check.kind === "quota" && options.fallback) return JSON.stringify({kind:"blocked", blocked:"unsent"});
        try {
          const permit = gate.reserve(name, options, recovery, check.kind === "ready");
          if ("blocked" in permit) return JSON.stringify({kind:"blocked", blocked:permit.blocked, problem:quotaDetail(permit.problem)});
          acquired = permit;
          return JSON.stringify({ kind:"reserved", token:permit.token });
        } catch (error) {
          if (error instanceof ExpiredBeforeDispatch) return JSON.stringify({ kind:"expired" });
          return JSON.stringify(timed(await gate.startupDelay(options,retryDelay(i),recovery,{error})));
        }
      }));
      const decision = JSON.parse(saved);
      if (decision.kind === "wait") return {delay:decision.delay, detail:detail(decision), peer:!!decision.thread, timed:!!decision.timed};
      if (i > 1 && status) yield* status.restore();
      if (decision.kind === "expired") return { expired:true };
      if (decision.kind === "blocked") return decision;
      if (decision.kind === "stop") return yield* halt(name,"Stopped before model dispatch. " + detail(decision),true);
      if (decision.kind !== "reserved" || !decision.token) return yield* halt(name,"Incomplete model admission.",true);
      // Reconstruct a missing receipt for inspection only. A replay never
      // acquires an unsent permit or calls reserve() a second time.
      const admission = yield* host.step("budget/admit/" + name, { returns: Schema.String }, Effect.sync(() => {
        try {
          const permit = acquired ?? gate.ledger().active.find(p => p.token === decision.token && p.step === name);
          if (permit) return JSON.stringify(permit);
        } catch { /* No dispatch without evidence. */ }
        return JSON.stringify({ problem:"Interrupted model admission. Inspect the reservation before recovery." });
      }));
      const record = JSON.parse(admission);
      if (record.problem) return yield* halt(name,record.problem,true);
      if (record.token !== decision.token || record.step !== name)
        return yield* halt(name,"Model receipt did not match its reservation.",true);
      const canDispatch = acquired?.token === record.token || (yield* Effect.sync(() => gate.mayRejoin(record)));
      const { runtimeMode, interactionMode, workspace, notAfter, quotaRecovery, fallback, fallbackUnsentOnly, ...task } = options;
      const opts = record.thread
        ? { ...task, brief: options.brief + marker(record.nonce), thread: { threadId: record.thread, environment: record.peer } }
        : { ...task, brief: options.brief + marker(record.nonce), model: record.model, project: record.project,
            environment: record.peer, title: options.title?.trim() || "Workflow " + name, runtimeMode: "auto", ...(workspace && {workspace}), ...(interactionMode && {interactionMode}) };
      const turn = canDispatch ? yield* host.agent.try(name, opts) : undefined;
      const receipt = yield* host.step("budget/finish/" + name, { returns: Schema.String }, Effect.promise(async () => {
        const held = () => gate.ledger().active.find(p => p.token === record.token);
        if (!turn) {
          // The run resumed without its turn. An unspent permit that finish()
          // removes was never forwarded and never can be. Any other state
          // proves nothing and stops for inspection.
          try {
            if (held()?.spent === false && !gate.finish(record.token, false) && !held())
              return JSON.stringify({ token: record.token, unspent: true, retry: true, interrupted: true,
                turn: { outcome: "failed", reason: "The run was interrupted before the launch was sent." } });
          } catch { /* No retry without evidence. */ }
          return JSON.stringify({ problem:"Interrupted model admission. Inspect the turn and lease before recovery." });
        }
        try {
          // A last-moment refusal by the live relay leaves the permit
          // unspent. finish() removes a failed permit without a quota failure
          // only if it is still unspent under the ledger lock. A permit spent
          // after this first read stays in the ledger as uncertain. So a
          // permit gone after finish was never forwarded and never can be.
          const failed = turn.outcome !== "done";
          const before = failed && held()?.spent === false;
          const failure = gate.finish(record.token, !failed);
          const unspent = before && !failure && !held();
          return JSON.stringify({ token: record.token, turn, failure, unspent, ...(unspent && { retry: true, hold: await relayHold(gate, options) }) });
        } catch {
          return JSON.stringify({ problem:"Cannot verify the model receipt. Inspect the turn and lease before recovery." });
        }
      }));
      const result = JSON.parse(receipt);
      if (result.problem) return yield* halt(name,result.problem,true);
      if (result.token !== record.token) return yield* halt(name,"Model receipt did not match its lease.",true);
      return result.failure ? { blocked: record.token, failure: result.failure } : result;
    });
  const dispatch = (optional: boolean) => (name: string, input: any): any => Effect.gen(function* () {
    // Added here, before reservation, so the permit digest covers it and the
    // relay's shared code stays as installed. An invalid brief stays invalid.
    const options = typeof input.brief === "string" && input.brief.trim()
      ? { ...input, brief: input.brief + workAlone } : input;
    let retry: string | undefined;
    for (let n = 0; ; n++) {
      const base = n ? name + "/quota-resume-" + n : name;
      // n counts the resumes a person approved after a quota stop. With fallbackUnsentOnly that stop was a limit in the
      // middle of the work, so from then on no start may move to the other model, which does not know what is done.
      const task = n && options.fallbackUnsentOnly ? { ...options, fallback: undefined } : options;
      let result: any, step = base;
      const reported = new Set<string>();
      // Totals count finished sleeps from journaled decisions only, so a replay
      // reaches the same note at the same place. Decisions and receipts of the
      // previous guard lack `timed` and `retry` and keep their old outcome.
      let waited = 0, noted = false, refusals = 0, told = false;
      for (let k = 0; ; k++) {
        step = k ? base + "/admission-retry-" + k : base;
        for (let i = 1; ; i++) {
          result = yield* attempt(step, task, i, retry);
          if (!result.delay) break;
          if (result.peer && !reported.has(result.detail)) {
            reported.add(result.detail);
            yield* admissionNote(host,"admission-wait/" + i + "/" + step,
              noteText("Waiting for other worker activity to finish", result.detail),"warn",false);
          }
          if (!noted && waited >= HOLD_NOTICE_MS) {
            noted = true;
            yield* admissionNote(host,"admission-hold/" + base,
              noteText("An agent step has waited over " + Math.round(waited / 60_000) + " minutes to start",
                (options.title || name).slice(0, 130),
                "Last reason: " + String(result.detail).replaceAll("\n", "; "),
                "The run keeps waiting until it can start or its deadline passes. Check node support/worker/control.mjs inspect."),"warn",false);
          }
          if (status) yield* status.hold(result.peer ? "Waiting for related worker activity to finish" : "Waiting for a worker to be ready");
          yield* host.sleep("budget/offline/" + i + "/" + step, Duration.millis(result.delay));
          if (result.timed) waited += result.delay;
        }
        const explained = !!(result.hold || result.interrupted);
        if (!result.expired && !result.blocked && result.retry && (explained || refusals < RELAY_RETRIES)) {
          if (!explained) refusals++;
          if (!explained || !told) yield* admissionNote(host,"admission-refusal/" + step,
            noteText("An agent step did not start, trying again",
              (result.interrupted ? "The run was interrupted before the launch was sent."
                : "The worker relay refused the launch before forwarding it." + (result.hold ? " " + result.hold : "")) +
              " No turn was sent. Admission restarts as " + base + "/admission-retry-" + (k + 1) + "."),"warn",false);
          if (explained) told = true;
          // The refused permit already used up an approved quota recovery.
          retry = undefined;
          continue;
        }
        break;
      }
      if (result.expired) {
        const reason = "Work expired before dispatch. No new turn was sent.";
        if (optional) return { outcome: "failed" as const, expired: true, reason };
        return yield* host.stop(reason);
      }
      if (!result.blocked) {
        if (result.unspent) {
          const reason = result.retry ? "The worker relay refused the launch " + (refusals + 1) +
            " times without a known cause. No turn was sent. Inspect the worker and relay before retrying."
            : "The agent step failed with an unspent workflow permit. Inspect the relay and step before retrying.";
          if (!optional) return yield* halt(step,reason,true);
          yield* admissionNote(host,"admission-refusal/" + step,
            noteText("An agent step was refused before it started", reason, "Step " + step),"failed",false);
        }
        if (optional) return result.turn;
        if (result.turn.outcome !== "done") return yield* host.stop("Agent failed. Inspect this step and its receipt.");
        return { value: result.turn.value, thread: result.turn.thread };
      }
      // Only an unsent start or a confirmed usage limit gets here, never a relay
      // refusal. The limited thread cannot resume by itself on the worker. Its
      // quota stop stays in the ledger as evidence until the next disarm.
      // With fallbackUnsentOnly a limit in the middle of the work asks instead: the other model would start over without
      // knowing what is already done.
      if (task.fallback && !(result.failure && options.fallbackUnsentOnly)) {
        return yield* dispatch(optional)(name + "/fallback", { ...input, model: input.fallback, fallback: undefined });
      }
      if (result.failure && options.quotaRecovery === false)
        return yield* halt(step,"Usage limit during a non-repeatable step. Check its journal and partial work before starting again.",true);
      const quotaReason = result.failure
        ? "The worker reported a usage limit. Reset " + (result.failure.reset || "unknown") +
          ". Check the original agent and any external changes first. Retrying repeats the step."
        : result.problem + ". No new turn was sent.";
      const answer = yield* host.ask("budget/recovery/" + step, {
        title: "Quota paused · " + (options.title || name).slice(0, 130),
        data: { body: quotaReason + " Resume checks the latest local quota and machine load. No automatic retry." },
        choices: ["Keep stopped", "I verified it is safe to resume once"],
      });
      if (Option.isNone(answer) || answer.value.choice !== "I verified it is safe to resume once")
        return yield* halt(step,"Stopped at the quota decision. No new dispatch. " + quotaReason,false);
      retry = result.blocked;
    }
  });
  return Object.assign(dispatch(false), { try: dispatch(true) });
}

// Host-only settings. Keep them below guardedAgent: the installer pins all code
// above it to the running relay.
// One passive note when admission has waited this long for the same task.
export const HOLD_NOTICE_MS = 30 * 60_000;
// A launch the relay refused before forwarding it reached no worker. Retry it
// under a new agent step: the relay accepts budget/admit/<step> only once.
// Worker activity that explains a refusal is a hold and does not count.
const RELAY_RETRIES = 2;
// Marks a wait that counts toward the long-hold note.
const timed = (check: any) => check.kind === "wait" ? { ...check, timed: true } : check;
// The relay only answers that it refused. Ask the admission check that already
// diagnoses this refusal at reservation. A thread means verified activity.
async function relayHold(gate: ReturnType<typeof budget>, options: any) {
  try {
    const error = Error("Worker has unconfirmed work or automatic recovery. Inspect it before changing admission.");
    const check = await gate.startupDelay(options, retryDelay(1), undefined, { error });
    if (check.kind === "wait" && check.thread) return detail(check).replaceAll("\n", " ");
  } catch { /* unexplained */ }
}

// Only workflow entry points instantiate the presentation layer.
import { detail, quotaDetail } from "./admission-v1.ts";
import { admissionNote, noteText } from "./report1.ts";
import { workAlone } from "./work-alone.ts";
