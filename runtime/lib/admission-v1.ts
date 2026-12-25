// Primary-only admission. No sleeps, reports, model calls or mutations here.
// Keep the reason vocabulary closed: Node, SQLite and provider errors can
// include the failed command, private paths or an excerpt of a broken record.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { disconnected, refused } from "./reconnect-v1.ts";
import { OldObservation } from "./quota-v1.ts";
import { priorTurn } from "./worker-evidence-v1.ts";
import { workerHome, workerStarting } from "./worker-v1.ts";
import type { WorkerActivity } from "./worker-activity.ts";

type Context<Ledger> = {
  root: string;
  clock: () => number;
  ready: (port: number) => Promise<boolean>;
  connected: () => boolean;
  sample: () => Promise<{ready:boolean; pressure?:string; cpuPercent?:number|null}>;
  ledger: () => Ledger;
  quota: (current: Ledger, provider: string, now: number) => void;
  activity: () => WorkerActivity;
};

type Trouble = Exclude<WorkerActivity,{kind:"ready"}>;
export type Decision = { kind:"ready"|"expired"|"quota" } | (Trouble & { delay?:number });

const known = new Set([
  "Workflow worker identity, routing or recovery settings are unsafe.",
  "The T3 worker must use a single, current, guarded local link.",
  "Workflow worker must be running the tested T3 version.",
  "Unsafe worker settings. No automatic changes were made.",
  "Missing workflow project.", "Workflow project is not registered.",
  "Register one matching project on the worker before dispatch.",
  "Invalid workflow ledger", "Invalid workflow permit", "Workflow budget closed",
  "Invalid workflow dispatch", "Continuation must belong to this worker",
  "Continuation already reserved", "Explicit model required", "Unknown workflow provider",
  "Unsupported provider", "Invalid task deadline", "Not an idle local workflow thread",
  "Recovery no longer matches an unresolved quota stop",
]);

export function quotaDetail(message: unknown) {
  return typeof message === "string" &&
    /^(?:(?:Missing|Invalid|Low, expired or stale) (?:Claude|Codex|Gemini) quota(?: window)?|(?:Stale|Expired) (?:Claude|Codex|Gemini) quota window\. No cache refresh is expected|Quota cache unavailable or invalid|Invalid quota cache|Invalid quota check|Unsupported quota provider|Quota policy unavailable or not a private file|Quota policy must be a private file owned by this user|Invalid quota policy)$/.test(message)
    ? message : "Provider quota could not be verified";
}

const stop = (reason: string): Decision => ({ kind:"stop",reason });
function permanent(error: any, phase: string) {
  if (known.has(error?.message)) return stop(error.message);
  if (error?.code === "EACCES" || error?.code === "EPERM") return stop("Permission denied during "+phase+".");
  if (error?.code === "ENOENT") return stop("Missing local file during "+phase+".");
  if (error instanceof SyntaxError) return stop("Invalid local record during "+phase+".");
  return stop("Could not verify "+phase+".");
}

export function detail(record: Trouble) {
  const ids = [["thread",record.thread],["run",record.run],["step",record.step],["turn",record.turn]]
    .filter(([,v])=>v).map(([k,v])=>k+" "+v);
  return [record.reason,...ids].join("\n");
}

// Recheck the deadline after each slow probe, including diagnosis of a refusal
// between a clean preflight and the guarded reservation. Do not retry writes.
export async function admission<L extends {armed:boolean;blocked: {token:string}[]}>(
  ctx: Context<L>, options: any, delay: number, recovery?: string, race?: {error:unknown},
): Promise<Decision> {
  const {root, clock} = ctx;
  const left = () => options.notAfter == null ? Infinity : options.notAfter - clock() * 1000;
  const expired: Decision = {kind:"expired"};
  const wait = (reason: string, ms=delay, evidence?: Trouble): Decision => {
    const bound = Math.min(ms,Math.ceil(left()));
    return bound>0 ? {...evidence,kind:"wait",reason,delay:bound} : expired;
  };
  if (options.notAfter != null && !Number.isFinite(options.notAfter)) return stop("Invalid task deadline");
  if (left() <= 0) return expired;
  let phase = race ? "worker reservation" : "the workflow ledger";
  try {
    if (race) {
      // Only a known pre-write refusal is eligible for another reservation.
      const error = race.error as NodeJS.ErrnoException;
      if (error?.message === "Admission changed before machine load was measured")
        return wait("Provider quota changed. Rechecking machine load.");
      if (error?.message === "Worker has unconfirmed work or automatic recovery. Inspect it before changing admission.") {
        const activity=ctx.activity();
        if (activity.kind==="stop") return activity;
        return activity.kind==="wait" ? wait(activity.reason,delay,activity)
          : wait("Worker activity changed during reservation. Rechecking before dispatch.");
      }
      if (error?.code==="ESRCH" || (error?.code==="ENOENT" && error.path===join(workerHome(root),"userdata/server-runtime.json")))
        return wait("The workflow worker went offline before reservation.");
      throw error;
    }
    const current=ctx.ledger();
    if (!current.armed) return stop("Workflow budget closed");
    if (recovery && !current.blocked.some(b=>b.token===recovery))
      return stop("Recovery no longer matches an unresolved quota stop");
    phase="the local worker link";
    if (await workerStarting(root,ctx.ready)) return wait("The workflow worker or relay is offline.");
    phase="worker activity";
    const activity=ctx.activity();
    if (activity.kind==="stop") return activity;
    if (activity.kind==="wait") return wait(activity.reason,delay,activity);

    phase="the workflow provider";
    const provider=options.thread?.threadId ? priorTurn(root,options.thread.threadId).provider
      : (options.model ?? JSON.parse(readFileSync(join(root,"userdata/settings.json"),"utf8")).defaultModelSelection)?.instanceId;
    if (!recovery) {
      try { ctx.quota(current,provider,clock()); }
      catch (error) {
        if (error instanceof OldObservation) return wait("Waiting for a fresh provider quota reading.");
        if (error instanceof Error && error.message==="Unsupported provider") return stop(error.message);
        // Only reserve() can journal a real quota stop. With no machine
        // sample it can never issue a permit, even if quota just recovered.
        return {kind:"quota"};
      }
    }
    phase="network readiness";
    if (!ctx.connected()) return wait("The network is offline.");
  } catch (error) {
    const e=error as NodeJS.ErrnoException & {errcode?:number};
    if (e?.message==="Workflow install or legacy budget change in progress") return wait(e.message);
    if (!refused(e) && ((e?.code==="ERR_SQLITE_ERROR" && [5,6].includes((e.errcode??0)&255)) ||
        /^(?:SQLITE_BUSY\b|database is locked\b)/i.test(e?.message??"") ||
        (e?.message?.startsWith("Command failed: /usr/bin/sqlite3 ") && /database is locked/i.test(String((e as any).stderr)))))
      return wait("A local database is busy during "+phase+".");
    if (!race && !(e instanceof SyntaxError) && disconnected(e)) return wait("Connection interrupted during "+phase+".");
    return permanent(error,phase);
  }
  try {
    const load=await ctx.sample();
    if (load.ready===true) return left()>0 ? {kind:"ready"} : expired;
    if (load.pressure==="critical" || load.pressure==="warning")
      return wait("Memory pressure is high.",Math.min(delay,30000));
    if (load.pressure==="normal" && Number.isFinite(load.cpuPercent))
      return wait("CPU usage is high.",Math.min(delay,30000));
  } catch { /* Missing pressure evidence is a temporary hold. */ }
  return wait("Machine load could not be measured.",Math.min(delay,30000));
}
