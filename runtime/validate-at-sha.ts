import { createStatus } from "./lib/status1.ts";
import { bootId } from "./lib/boot-v1.ts";
import { validationDisconnected } from "./lib/reconnect-v1.ts";
import { safeRuntime } from "./lib/runtime-v1.ts";
// validate-at-sha: run one check at an exact commit and return evidence a caller can trust.
// Replaces the validate / scoped-check / rerun child threads. Calling workflows use `invoke`.
//
// Reports (~/.t3/workflow-reports-spec.md), classified:
//   report  note, level done on pass and failed on fail or precondition. Journaled as `note/report` (lib/report1.ts).
//   A run that did not pass wakes its owner thread once (lib/owner-wake-v1.ts). Without an owner or a confirmed wake the
//   note goes to the inbox. A pass, a cancel and an `invoked` run stay quiet. There are no asks.
//
// Payload (ValidateAtShaPayload):
//   worktree     string   absolute path of a git worktree; nothing in it is changed
//   sha          string   full 40-hex commit the worktree's HEAD must be (a short sha is refused)
//   command      string   shell command, run with `bash -o pipefail -c` from the worktree root. Its exit status is the
//                         result, so it must not swallow the check's status (`|| true`, `; true` are refused; a pipe
//                         whose last stage also fails reports that stage's status)
//   label?       string   short name of the check, used in the title, log name and report
//   ownerThread? string   T3 thread that owns the run (tagged `owner:<thread>`). It gets one message when the
//                         check did not pass
//   project?     string   T3 project id or folder for the failure-triage agent (default is the registered scratch project)
//   invoked?     boolean  the calling workflow reads the result, so a failure neither wakes the owner nor fills the inbox
//   timeoutMinutes? number  diagnostic threshold only (default 180). Elapsed time never stops or fails the check: past
//                         this many minutes the supervisor samples its progress (see `progress`). The name is kept so
//                         callers that still pass it keep working; callers should omit it.
//
// Result (ValidateAtShaResult), returned as the run's value:
//   verdict      "pass" | "fail" | "precondition"   precondition covers a refused start or an interrupted, inconclusive check. Inspect before repeating.
//   reasons      string[]  why it is not a pass (empty on pass)
//   label, worktree, sha, command
//   head         string    HEAD read just before the run (inside the lock)
//   clean        boolean   tree clean before the run (`git status --porcelain`, untracked files included)
//   dirty        string[]  dirty paths before the run
//   cleanAfter   boolean | null   tree still clean after the run (null when nothing ran)
//   headAfter    string | null    HEAD after the run
//   exitCode     number | null    exit code of the command itself (bash with pipefail, so a `| tee` cannot hide it);
//                                 null when it was killed or ended by a signal
//   signal       string | null    signal that ended the check's shell, if any
//   timedOut     boolean          always false since version 15 (no deadline); kept for callers that read it
//   progress     {...} | null     only when the check ran past the threshold: thresholdMinutes, elapsedMinutes, samples,
//                                 state ("progressing" | "quiet": no log growth, no CPU, no process change since the last
//                                 sample), quietMinutes, longestQuietMinutes, lastActivityAt, logBytes, cpuSeconds,
//                                 processes, sampledAt. Diagnostic only, never part of the verdict
//   leftoversStopped boolean      processes the check left in its group after its shell exited were stopped 60 s later
//                                 (the check's result was already final)
//   tests, tasks {passed, failed, skipped, total} | null   summed from vitest, jest, playwright, node --test, nx, turbo lines
//   withoutTests string[]         packages that had no test files while the rest of the check passed Vitest tests, as the
//                                 log names them. Information, never a reason
//   logPath      string | null    the command's combined stdout+stderr only (metadata in job.json beside it): ~/.t3/validate-at-sha/<runId>/<label>.log
//   startedAt, endedAt  string | null
//   triage       {summary, failingTests[], errors[]} | null   only on "fail"; read from the log, the check is not rerun
//   triageError  string | null    reason an attempted triage failed
//
// A pass needs exit code 0, HEAD still at sha after the run, no failed tests or tasks in the log, and none of: "No projects matched the filters",
// ESLint "File ignored ..." / "No files matching the pattern", "No test files found". A missing exit code is a fail.
// One exception: packages without test files that exit 0 are listed in withoutTests when the rest of the command passed
// at least one Vitest test. It does not cover a run that was given a file name or project and matched nothing.
// Only an explicit cancel stops a running check. While it runs past the threshold, the run title says so and names a
// quiet stretch (from journaled poll results); the live numbers are in ~/.t3/validate-at-sha/<runId>/progress.json.
// One validation at a time: the run sits in `within("validate-at-sha", {limit: 1})`, and the supervisor also holds a
// kernel flock on ~/.t3/validate-at-sha/lock, held by a guardian process from preflight until the check's process group
// has drained (daemons that leave the group with setsid are neither stopped nor able to hold the lock).
// Callers must not invoke this while holding that pool.
// Known limit: a deliberate SIGKILL of the guardian (lib/vas-lock.py) in the instant after it starts the supervisor and
// before the supervisor publishes its process group can let that check overlap the next one. Cancellation uses SIGTERM,
// which the guardian handles.
import { spawn } from "node:child_process";
import { closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, renameSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { t3home } from "./lib/worker-v1.ts";
import { DRONE_RUN } from "./lib/drone1.ts";
import { limitedAgent } from "./lib/agent-limits-v1.ts";
import { join } from "node:path";
import { createParser, logTail, masksExit, slug, verdictOf } from "./lib/vas4-pure.ts";
import { note, noteText } from "./lib/report1.ts";
import { wakeOwner } from "./lib/owner-wake-v1.ts";

const { workflow, step, title, tags, within, stop } = safeRuntime(T3);
const NAME = "validate-at-sha";
const POOL = "validate-at-sha";

export const ValidateAtShaPayload = Schema.Struct({
  worktree: Schema.String,
  sha: Schema.String,
  command: Schema.String,
  label: Schema.optional(Schema.String),
  ownerThread: Schema.optional(Schema.String),
  invoked: Schema.optional(Schema.Boolean),
  project: Schema.optional(Schema.String),
  timeoutMinutes: Schema.optional(Schema.Number),
});
const ProgressS = Schema.NullOr(Schema.Struct({
  thresholdMinutes: Schema.Number,
  overThreshold: Schema.Boolean,
  elapsedMinutes: Schema.Number,
  samples: Schema.Number,
  sampledAt: Schema.NullOr(Schema.String),
  state: Schema.Literals(["progressing", "quiet"]),
  quietMinutes: Schema.Number,
  longestQuietMinutes: Schema.Number,
  lastActivityAt: Schema.NullOr(Schema.String),
  logBytes: Schema.NullOr(Schema.Number),
  cpuSeconds: Schema.NullOr(Schema.Number),
  processes: Schema.NullOr(Schema.Number),
}));
const CountsS = Schema.NullOr(Schema.Struct({ passed: Schema.Number, failed: Schema.Number, skipped: Schema.Number, total: Schema.Number }));
const Triage = Schema.Struct({ summary: Schema.String, failingTests: Schema.Array(Schema.String), errors: Schema.Array(Schema.String) });
const Ran = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail", "precondition"]),
  reasons: Schema.Array(Schema.String),
  head: Schema.String,
  clean: Schema.Boolean,
  dirty: Schema.Array(Schema.String),
  cleanAfter: Schema.NullOr(Schema.Boolean),
  headAfter: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  signal: Schema.NullOr(Schema.String),
  timedOut: Schema.Boolean,
  progress: ProgressS,
  leftoversStopped: Schema.Boolean,
  tests: CountsS,
  tasks: CountsS,
  withoutTests: Schema.Array(Schema.String),
  logPath: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  endedAt: Schema.NullOr(Schema.String),
});
export const ValidateAtShaResult = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail", "precondition"]),
  reasons: Schema.Array(Schema.String),
  label: Schema.String,
  worktree: Schema.String,
  sha: Schema.String,
  command: Schema.String,
  head: Schema.String,
  clean: Schema.Boolean,
  dirty: Schema.Array(Schema.String),
  cleanAfter: Schema.NullOr(Schema.Boolean),
  headAfter: Schema.NullOr(Schema.String),
  exitCode: Schema.NullOr(Schema.Number),
  signal: Schema.NullOr(Schema.String),
  timedOut: Schema.Boolean,
  progress: ProgressS,
  leftoversStopped: Schema.Boolean,
  tests: CountsS,
  tasks: CountsS,
  withoutTests: Schema.Array(Schema.String),
  logPath: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  endedAt: Schema.NullOr(Schema.String),
  triage: Schema.NullOr(Triage),
  triageError: Schema.NullOr(Schema.String),
});

// The check runs under a detached Node supervisor (lib/vas-supervisor.mjs, launched by lib/vas-lock.py) that outlives
// the T3 server. It holds a machine-wide kernel lock before it reads the worktree, so at most one check runs at a time even when T3 gives a cancelled
// run's pool place back early; it checks HEAD and cleanliness under that lock, starts the diagnostic clock then, and writes
// exit.json only after the check's whole process group is gone. This step only polls files: a replayed step
// reattaches to the job recorded in job.json and never starts a second supervisor.
const TRIAGE_WAIT_MS = 30 * 60_000;
const SUPERVISOR = fileURLToPath(new URL("./lib/vas-supervisor.mjs", import.meta.url));
const ROOT = join(t3home(), "validate-at-sha");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
const readJson = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const readNum = (f: string) => { const t = existsSync(f) ? readFileSync(f, "utf8").trim() : ""; return /^\d+$/.test(t) ? Number(t) : NaN; };
const POLL_MS = Number(process.env.VAS_POLL_MS) || 60_000;
const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const LOCKER = fileURLToPath(new URL("./lib/vas-lock.py", import.meta.url));
const startJob = (dir: string, cwd: string, command: string, logPath: string, thresholdMs: number, sha: string) => {
  const err = openSync(join(dir, "supervisor.err"), "a");
  const child = spawn("/usr/bin/python3", ["-I", LOCKER, dir, process.execPath, SUPERVISOR, dir, cwd, logPath, String(thresholdMs), sha], { cwd: dir, env: { ...process.env, CI: process.env.CI ?? "1", FORCE_COLOR: "0", VAS_CMD: command }, stdio: ["pipe", "ignore", err], detached: true });
  closeSync(err);
  child.on("error", () => {});
  child.stdin?.on("error", () => {});
  child.unref();
  // The guardian waits for this line; it is sent only after the caller has recorded the pid, so a crash in between
  // leaves a guardian that exits on EOF instead of an untracked one.
  return { pid: child.pid ?? null, go: () => { child.stdin?.end("go\n"); (child.stdin as any)?.unref?.(); } };
};

// The supervisor died: stop what is left of its check's process group (TERM unless already sent, KILL at the recorded
// time or 30 s on) and wait for it to drain. The supervisor's lock then counts as stale for the next one.
const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
const drainGroup = async (dir: string) => {
  const pgid = readNum(join(dir, "pgid"));
  if (!Number.isFinite(pgid) || pgid <= 1 || !groupAlive(pgid)) return "";
  if (!existsSync(join(dir, "term-sent"))) { try { process.kill(-pgid, "SIGTERM"); } catch {} }
  const recorded = readNum(join(dir, "kill-at"));
  const killAt = Number.isFinite(recorded) ? recorded : Date.now() + 30_000;
  while (groupAlive(pgid)) {
    if (Date.now() >= killAt) { try { process.kill(-pgid, "SIGKILL"); } catch {} }
    await sleepMs(250);
  }
  return "; its leftover processes were stopped";
};
// onEnd for a cancelled run: a supervisor still waiting for the lock is killed before anything ran; one that holds it
// is killed and its check drained.
// A running supervisor is killed and its guardian drains the check; a guardian still waiting (for its go line or the
// lock) is killed before anything ran. The step drains too, in case the guardian is gone.
const stopJob = async (dir: string) => {
  if (!existsSync(join(dir, "job.json")) || existsSync(join(dir, "exit.json"))) return;
  // Recorded first: no launch or relaunch happens after it, and a supervisor that finds it exits without running.
  writeFileSync(join(dir, "cancelled"), new Date().toISOString());
  if (!bootId() || readJson(join(dir, "job.json"))?.boot !== bootId()) return;
  const supervisor = readNum(join(dir, "pid"));
  const guardian = Number(readJson(join(dir, "job.json"))?.supervisorPid);
  // The supervisor is killed outright; without one yet, the guardian gets SIGTERM so it can reap and drain a
  // supervisor it is just starting.
  if (Number.isFinite(supervisor) && supervisor > 0 && alive(supervisor)) { try { process.kill(supervisor, "SIGKILL"); } catch {} }
  else if (Number.isFinite(guardian) && guardian > 0 && alive(guardian)) { try { process.kill(guardian, "SIGTERM"); } catch {} }
  await drainGroup(dir);
};

type Launch = { dir: string; cwd: string; command: string; logPath: string; thresholdMs: number; sha: string };
const recordSpawn = (l: Launch) => {
  if (existsSync(join(l.dir, "cancelled"))) return;
  const jobFile = join(l.dir, "job.json");
  const prev = readJson(jobFile) ?? {};
  const boot = bootId();
  if (!boot) return;
  const started = startJob(l.dir, l.cwd, l.command, l.logPath, l.thresholdMs, l.sha);
  const job = { ...prev, boot, logPath: l.logPath, launches: (prev.launches ?? 0) + 1, supervisorPid: started.pid };
  writeFileSync(jobFile + ".tmp", JSON.stringify(job));
  renameSync(jobFile + ".tmp", jobFile);
  started.go();
};

// progress.json / exit.progress as the supervisor wrote it, cut to the result's fields; anything malformed is null.
const progressOf = (x: any): typeof ProgressS.Type => {
  if (!x || typeof x !== "object" || typeof x.elapsedMinutes !== "number") return null;
  const num = (v: any) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const str = (v: any) => (typeof v === "string" ? v : null);
  return {
    thresholdMinutes: num(x.thresholdMinutes) ?? 0,
    overThreshold: x.overThreshold === true,
    elapsedMinutes: x.elapsedMinutes,
    samples: num(x.samples) ?? 0,
    sampledAt: str(x.sampledAt),
    state: x.state === "quiet" ? "quiet" : "progressing",
    quietMinutes: num(x.quietMinutes) ?? 0,
    longestQuietMinutes: num(x.longestQuietMinutes) ?? 0,
    lastActivityAt: str(x.lastActivityAt),
    logBytes: num(x.logBytes),
    cpuSeconds: num(x.cpuSeconds),
    processes: num(x.processes),
  };
};

// Waits for exit.json. The supervisor creates `claim` then `pid` as its first acts, so: no claim and no live spawned
// supervisor means none ever got going (a crash before or right at spawn), and one is started; the claim lets only
// one supervisor run even if an earlier spawn was merely slow. A supervisor that died after claiming leaves a missing
// exit code, after its group is drained.
// Returns null when `budgetMs` passes first, so each poll step ends quickly and a T3 cancel (which waits for the
// in-flight step before onEnd runs) reaches onEnd within one poll.
const awaitJob = async (l: Launch, budgetMs: number) => {
  const { dir } = l;
  const exitFile = join(dir, "exit.json");
  const until = new Date().getTime() + budgetMs;
  let noPidSince: number | null = null;
  for (;;) {
    if (new Date().getTime() > until) return null;
    const exit = readJson(exitFile);
    if (exit) {
      const spawnError = existsSync(join(dir, "spawn-error")) ? readFileSync(join(dir, "spawn-error"), "utf8") : null;
      const note = spawnError ? `the check could not start: ${spawnError}` : exit.signal ? `ended by signal ${exit.signal}` : null;
      return { precondition: exit.precondition === true, exitCode: typeof exit.code === "number" ? exit.code : null, signal: exit.signal ?? null, timedOut: exit.timedOut === true, headAfter: (exit.headAfter ?? null) as string | null, cleanAfter: (exit.cleanAfter ?? null) as boolean | null, endedAt: (exit.endedAt ?? null) as string | null, note, progress: progressOf(exit.progress), leftoversStopped: exit.leftoversStopped === true };
    }
    const job = readJson(join(dir, "job.json"));
    const boot = bootId();
    if (!boot || job?.boot !== boot) {
      // The supervisor takes an exclusive claim before touching the worktree.
      // Only a known prior boot with absolutely no launch evidence may restart.
      const untouched = ["claim", "pid", "pgid", "preflight.json", "exit.json", "spawn-error", "cancelled"]
        .every(file => !existsSync(join(dir, file)));
      if (boot && job?.boot && untouched && !existsSync(l.logPath)) {
        recordSpawn(l);
        continue;
      }
      return { precondition: true, exitCode: null, signal: null, timedOut: false, headAfter: null, cleanAfter: null, endedAt: null, progress: null, leftoversStopped: false,
        note: "Validation interrupted by host restart or unknown process identity. No confirmed result. The command was not repeated." };
    }
    const pid = readNum(join(dir, "pid"));
    if (!Number.isFinite(pid) && existsSync(join(dir, "cancelled"))) {
      return { precondition: false, exitCode: null, signal: null, timedOut: false, headAfter: null, cleanAfter: null, endedAt: null, progress: progressOf(readJson(join(dir, "progress.json"))), leftoversStopped: false, note: "cancelled before the check started" };
    }
    if (Number.isFinite(pid)) {
      noPidSince = null;
      if (!alive(pid)) {
        await sleepMs(1000);
        if (readJson(exitFile)) continue;
        const drained = await drainGroup(dir);
        return { precondition: false, exitCode: null, signal: null, timedOut: false, headAfter: null, cleanAfter: null, endedAt: null, progress: progressOf(readJson(join(dir, "progress.json"))), leftoversStopped: false, note: `the check's supervisor ended without recording an exit code${drained}` };
      }
    } else {
      const spawned = Number(readJson(join(dir, "job.json"))?.supervisorPid);
      const spawnedAlive = Number.isFinite(spawned) && spawned > 0 && alive(spawned);
      if (!spawnedAlive) {
        noPidSince ??= Date.now();
        if (existsSync(join(dir, "claim"))) {
          if (Date.now() - noPidSince > 10_000) return { precondition: false, exitCode: null, signal: null, timedOut: false, headAfter: null, cleanAfter: null, endedAt: null, progress: progressOf(readJson(join(dir, "progress.json"))), leftoversStopped: false, note: "the check's supervisor died while starting; nothing ran" };
        } else if (Date.now() - noPidSince > 3_000) {
          // A supervisor that cannot even start (bad interpreter, missing file) is tried three times, then reported.
          if ((readJson(join(dir, "job.json"))?.launches ?? 0) >= 3) {
            const why = existsSync(join(dir, "supervisor.err")) ? readFileSync(join(dir, "supervisor.err"), "utf8").trim().slice(-400) : "";
            return { precondition: false, exitCode: null, signal: null, timedOut: false, headAfter: null, cleanAfter: null, endedAt: null, progress: progressOf(readJson(join(dir, "progress.json"))), leftoversStopped: false, note: `the check's supervisor failed to start three times${why ? `: ${why}` : ""}` };
          }
          recordSpawn(l);
          noPidSince = null;
        }
      }
    }
    await sleepMs(1000);
  }
};

const parseFile = async (path: string) => {
  const p = createParser();
  if (existsSync(path)) {
    const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) p.feed(line);
  }
  return p.result();
};
const readTail = (path: string, bytes: number) => {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size, len = Math.min(size, bytes), buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally { closeSync(fd); }
};

export const validateAtSha = workflow(
  NAME,
  {
    version: 51,
    payload: ValidateAtShaPayload,
    returns: ValidateAtShaResult,
    // Only a cancel stops a running check: kill its supervisor and drain its process group. Elapsed time never does.
    // A cancelled run's check must not keep running: kill its supervisor and drain its process group.
    onEnd: (_p, end) => Effect.promise(() => (end.outcome === "cancelled" ? stopJob(join(ROOT, end.id)) : Promise.resolve())),
  },
  Effect.fn(function* (p, run) {
    const label = p.label ?? slug(p.command);
    yield* title(`${label} @ ${p.sha.slice(0, 10)}`);
    yield* tags(["validation", ...(p.ownerThread ? [`owner:${p.ownerThread}`] : [])]);
    const report = (passed: boolean, text: string) => Effect.gen(function* () {
      const owner = p.ownerThread;
      const tell = !passed && !p.invoked;
      let woken = false;
      if (tell && owner) {
        const sent = yield* step.try("owner-wake", { returns: Schema.String }, Effect.promise(() => wakeOwner({
          workflow: NAME, run: run.id, event: "not-passed", owner,
          text: `${text}\n\nThe full result is in workflow run ${run.id}. Do not repeat the check before you know why it did not pass.`,
        })));
        woken = sent.outcome === "done" && sent.value === "queued";
      }
      yield* note({ workflow: NAME, runId: run.id, step: "report", ...(owner ? { thread: owner } : {}), inbox: tell && !woken }, text, passed ? "done" : "failed");
    });
    if (!/^[0-9a-f]{40}$/.test(p.sha)) {
      yield* report(false, noteText(`Fix the validation request: ${label} needs a full commit`, `The sha must have 40 hex characters, got ${p.sha.slice(0, 100)}. Nothing ran.`));
      return yield* stop(`sha must be a full 40-hex commit, got ${p.sha}`);
    }

    const dir = join(ROOT, run.id);
    const thresholdMinutes = typeof p.timeoutMinutes === "number" && Number.isFinite(p.timeoutMinutes) && p.timeoutMinutes >= 0 ? p.timeoutMinutes : 180;
    const launch: Launch = { dir, cwd: p.worktree, command: p.command, logPath: "", thresholdMs: thresholdMinutes * 60_000, sha: p.sha };
    const finish = async (logPath: string, done: NonNullable<Awaited<ReturnType<typeof awaitJob>>>): Promise<typeof Ran.Type> => {
      // HEAD and cleanliness as the supervisor read them under the lock, right before the check started.
      const pre = readJson(join(dir, "preflight.json"));
      const base = { head: (pre?.head ?? "") as string, clean: Array.isArray(pre?.dirty) && pre.dirty.length === 0 && pre.head !== "", dirty: (pre?.dirty ?? []) as string[] };
      if (done.precondition) return { ...base, verdict: "precondition" as const, reasons: done.note ? [done.note] : pre?.reasons ?? ["preflight failed"], cleanAfter: null, headAfter: null, exitCode: null, signal: null, timedOut: false, progress: null, leftoversStopped: false, tests: null, tasks: null, withoutTests: [], logPath: existsSync(logPath) ? logPath : null, startedAt: null, endedAt: null };
      const parsed = await parseFile(logPath);
      // A command may have produced side effects. An isolated transport error
      // is inconclusive, and never authorizes an automatic rerun or paid triage.
      const offline = !!done.exitCode && !done.signal && !parsed.tests?.failed && !parsed.tasks?.failed &&
        !parsed.falsePasses.length && !parsed.noTests.length && validationDisconnected(readTail(logPath, 8192));
      const v = offline
        ? { verdict: "precondition" as const, reasons: ["Lost the connection during validation. No confirmed result. The command was not repeated."], withoutTests: [] }
        : verdictOf({ exitCode: done.exitCode, timedOut: done.timedOut, parsed, sha: p.sha, headAfter: done.headAfter });
      return {
        ...base,
        verdict: v.verdict,
        reasons: done.note ? [done.note, ...v.reasons] : v.reasons,
        cleanAfter: done.cleanAfter,
        headAfter: done.headAfter,
        exitCode: done.exitCode,
        signal: done.signal,
        timedOut: done.timedOut,
        progress: done.progress,
        leftoversStopped: done.leftoversStopped,
        tests: parsed.tests,
        tasks: parsed.tasks,
        withoutTests: v.withoutTests,
        logPath,
        startedAt: (pre?.startedAt ?? null) as string | null,
        endedAt: done.endedAt,
      };
    };

    // The label may be a command or contain a private path. Keep it in the detailed report.
    const status = createStatus("Validation");
    yield* status("waiting", "Waiting for a validation slot", { waitsFor: "machine" });
    const ran = yield* within(
      POOL,
      { limit: 1 },
      Effect.gen(function* () {
        yield* status("working", "Checking the revision");
        const started = yield* step(
          "launch",
          { returns: Schema.Struct({ logPath: Schema.String, refused: Schema.NullOr(Ran) }) },
          Effect.sync(() => {
            // A replayed step reattaches to the job it already started.
            const job = readJson(join(dir, "job.json"));
            if (job && typeof job.logPath === "string") return { logPath: job.logPath, refused: null };
            const boot = bootId();
            if (!boot || existsSync(dir) && ["job.json", "claim", "pid", "pgid", "preflight.json", "exit.json", "cancelled"].some(f => existsSync(join(dir, f))))
              return { logPath: "", refused: { verdict: "precondition" as const, reasons: ["Cannot establish the previous validation's launch state. No command was started."], head: "", clean: false, dirty: [], cleanAfter: null, headAfter: null, exitCode: null, signal: null, timedOut: false, progress: null, leftoversStopped: false, tests: null, tasks: null, withoutTests: [], logPath: null, startedAt: null, endedAt: null } };
            if (masksExit(p.command)) return { logPath: "", refused: { verdict: "precondition" as const, reasons: ["the command ends by discarding its status (|| true, ; true, ; exit 0), so its exit code would not be the check's"], head: "", clean: false, dirty: [], cleanAfter: null, headAfter: null, exitCode: null, signal: null, timedOut: false, progress: null, leftoversStopped: false, tests: null, tasks: null, withoutTests: [], logPath: null, startedAt: null, endedAt: null } };
            mkdirSync(dir, { recursive: true });
            const logPath = join(dir, `${slug(label)}.log`);
            const jobFile = join(dir, "job.json");
            writeFileSync(jobFile + ".tmp", JSON.stringify({ logPath, boot, supervisorPid: null }));
            renameSync(jobFile + ".tmp", jobFile);
            recordSpawn({ ...launch, logPath });
            return { logPath, refused: null };
          }),
        );
        if (started.refused) return started.refused;
        // Short polls, each its own journaled step: cancelling waits for the in-flight step, so a long one would let a
        // cancelled check run on until it ended. Past the threshold a poll also returns the supervisor's latest
        // progress sample; the title changes only when that state does, from journaled values, so a replay matches.
        let shown = "";
        for (let i = 1; ; i++) {
          const r = yield* step(
            `poll-${i}`,
            { returns: Schema.Struct({ ran: Schema.NullOr(Ran), progress: ProgressS }) },
            Effect.promise(async () => {
              const done = await awaitJob({ ...launch, logPath: started.logPath }, POLL_MS);
              return done ? { ran: await finish(started.logPath, done), progress: null } : { ran: null, progress: progressOf(readJson(join(dir, "progress.json"))) };
            }),
          );
          if (r.ran) return r.ran;
          const pr = r.progress;
          const note = !pr ? "" : pr.state === "quiet" && pr.lastActivityAt ? `past ${pr.thresholdMinutes} min, no output or CPU since ${pr.lastActivityAt.slice(11, 16)}Z` : `past ${pr.thresholdMinutes} min, progressing`;
          if (note !== shown) {
            shown = note;
            yield* status("working", pr?.state === "quiet" ? "No recent validation activity"
              : pr?.state === "progressing" ? "Validation is making progress" : "Checking the revision");
            yield* title(`${label} @ ${p.sha.slice(0, 10)}${note ? ` (${note})` : ""}`);
          }
        }
      }),
    );

    let triage: typeof Triage.Type | null = null;
    let triageError: string | null = null;
    const confirmedFailure = (typeof ran.exitCode === "number" && ran.exitCode !== 0) ||
      (ran.tests?.failed ?? 0) > 0 || (ran.tasks?.failed ?? 0) > 0;
    if (ran.verdict === "fail" && ran.logPath && confirmedFailure) {
      const tail = yield* step("log-tail", { returns: Schema.String }, Effect.sync(() => existsSync(ran.logPath!) ? logTail(readTail(ran.logPath!, 120_000), 60_000) : "(no log)"));
      yield* status("working", "Investigating validation failures");
      // The result is known already, so it waits at most this long for the triage to start.
      const notAfter = yield* step("triage-deadline", { returns: Schema.Number }, Effect.sync(() => Date.now() + TRIAGE_WAIT_MS));
      // It runs on this server. It only reads, so a second start by T3 does no harm.
      const t = yield* limitedAgent(T3, run, status).try("triage", {
        notAfter,
        // Transient validation worktrees are not registered projects.
        project: p.project ?? join(t3home(), "scratch"),
        title: `Triage: ${label} @ ${p.sha.slice(0, 10)}`,
        // Reading a log tail and listing what failed is mechanical: a small model, never the project default.
        ...DRONE_RUN,
        returns: Triage,
        brief: [
          `A validation failed. Read its log and report exactly which tests failed and which errors caused it.`,
          `Do NOT rerun the command, any test, build, lint or install: the run is costly and is already recorded. Do not change any file.`,
          `You may read the full log at ${ran.logPath} and source files in ${p.worktree}. The check was asked to run at ${p.sha}; HEAD was ${ran.head} before and ${ran.headAfter ?? "unreadable"} after the run. When they differ, read source at ${p.sha} with "git -C ${p.worktree} show ${p.sha}:<path>", not from the working tree.`,
          ``,
          `Command: ${p.command}`,
          `Exit code: ${ran.exitCode ?? "none (killed or signalled)"}; reasons: ${ran.reasons.join("; ")}`,
          ``,
          `Return failingTests as "<file> > <test name>" exactly as the log names them, errors as the exact error lines`,
          `(file:line when the log gives it), and a 2-3 sentence summary. Use empty arrays when the log shows none.`,
          ``,
          `Last part of the log:`,
          "```",
          tail,
          "```",
        ].join("\n"),
      });
      if (t.outcome === "done") triage = t.value;
      else triageError = t.reason;
    }

    const result = { ...ran, label, worktree: p.worktree, sha: p.sha, command: p.command, triage, triageError };

    {
      const counts = (c: typeof ran.tests, what: string) => (c ? `${what} ${c.passed}/${c.total} passed, ${c.failed} failed, ${c.skipped} skipped` : `${what}: no summary in log`);
      const at = `${label} at ${p.sha.slice(0, 10)}`;
      // Triage is agent output and stays in its own step.
      yield* report(result.verdict === "pass", noteText(
        result.verdict === "pass" ? `Validation passed: ${at}` : result.verdict === "fail" ? `Fix the failed validation: ${at}` : `Check the unconfirmed validation: ${at}`,
        ...result.reasons.map((r) => `- ${r.slice(0, 500)}`),
        `- HEAD ${ran.head.slice(0, 12)}, clean ${ran.clean}${ran.cleanAfter === false ? " (dirty after the run)" : ""}, exit ${ran.exitCode ?? "none"}`,
        `- ${counts(ran.tests, "tests")}; ${counts(ran.tasks, "tasks")}`,
        ran.withoutTests.length > 0 && `- no test files in: ${ran.withoutTests.join(", ").slice(0, 2000)}`,
        ran.progress && `- ran ${ran.progress.elapsedMinutes} min, past the ${ran.progress.thresholdMinutes} min diagnostic threshold (not a failure); longest stretch with no output or CPU: ${ran.progress.longestQuietMinutes} min`,
        ran.leftoversStopped && "- processes the check left running after it ended were stopped",
        triageError && "- the failure triage did not finish",
        ran.logPath && `\nLog: ${ran.logPath}`,
      ));
    }
    const passed = ran.verdict === "pass";
    const unconfirmed = ran.verdict === "precondition" ||
      (ran.verdict === "fail" && ran.exitCode === null && !confirmedFailure);
    yield* status(unconfirmed ? "blocked" : "done", unconfirmed ? "Validation could not be confirmed"
      : passed ? "Validation passed" : "Validation failed", {
      facts: [{ label: "Result", value: unconfirmed ? "Inconclusive" : passed ? "Passed" : "Failed",
        ok: unconfirmed ? null : passed }],
    });
    return result;
  }),
);
