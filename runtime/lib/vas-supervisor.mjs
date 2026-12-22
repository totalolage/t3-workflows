// Detached supervisor for one validate-at-sha check. Started by the workflow step; outlives the T3 server.
// argv: <dir> <cwd> <logPath> <thresholdMs> <sha>; the command comes from VAS_CMD.
//
// Exclusivity is a kernel lock held by the guardian (lib/vas-lock.py), which runs this supervisor while it holds
// flock on ~/.t3/validate-at-sha/lock and drains the check's process group after this supervisor ends, however it
// ends, before releasing the lock. Neither this supervisor nor the check holds the lock descriptor.
//
// Elapsed time never stops the check. Past <thresholdMs> the supervisor samples the check every VAS_SAMPLE_MS
// (default 5 minutes): log size, and the process count and summed CPU time of its process group from one `ps` call.
// A sample with no change in any of them since the last one marks the check "quiet" (no output and no CPU: a likely
// hang); the check still runs until it ends or the run is cancelled.
//
// Files in <dir>, in order: claim (O_EXCL; a second supervisor for the same job exits), pid, preflight.json
// ({head, dirty, reasons, startedAt, diagnoseAt}), pgid (the check's process group, before the command may start),
// progress.json past the threshold, kill-at / term-sent while stopping processes the check left behind, and exit.json
// last ({code, signal, timedOut: false, headAfter, cleanAfter, endedAt, progress, leftoversStopped}, or
// {precondition: true}).
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const GRACE_MS = 30_000;
const SAMPLE_MS = Number(process.env.VAS_SAMPLE_MS) || 5 * 60_000;
// Processes still in the check's group after its shell has exited: the result is already final, so they are given
// this long to finish, then stopped (TERM, KILL 30 s later), so a stray background process cannot hold the lock.
const LEFTOVER_MS = Number(process.env.VAS_LEFTOVER_MS) || 60_000;
const [dir, cwd, logPath, thresholdArg, sha] = process.argv.slice(2);
const thresholdMs = Math.max(0, Number(thresholdArg) || 0);
const command = process.env.VAS_CMD ?? "";
const put = (path, text) => { writeFileSync(path + ".tmp", text); renameSync(path + ".tmp", path); };
const here = (name) => join(dir, name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };
const groupAlive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch (e) { return e?.code === "EPERM"; } };
const read = (path) => { try { return readFileSync(path, "utf8").trim(); } catch { return null; } };
const readNum = (path) => { const t = read(path); return t !== null && /^\d+$/.test(t) ? Number(t) : NaN; };

// One supervisor per job: a replayed step may start a second one when it cannot tell whether the first was spawned;
// whichever creates the claim first runs, the other exits at once.
let claim;
try { claim = openSync(here("claim"), "wx"); } catch (error) {
  if (error.code === "EEXIST") process.exit(0);
  throw error;
}
// Persist the claim and directory entry before allowing the command to run.
try { fsyncSync(claim); } finally { closeSync(claim); }
const parent = openSync(dir, "r");
try { fsyncSync(parent); } finally { closeSync(parent); }
put(here("pid"), String(process.pid));
// A run cancelled while this supervisor was starting runs nothing.
if (existsSync(here("cancelled"))) process.exit(0);

// Preflight under the lock, so no other check can move or dirty the worktree between it and the run.
const git = (args) => execFileSync("/usr/bin/git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
let head = "", dirty = [];
const reasons = [];
try {
  head = git(["rev-parse", "HEAD"]).trim();
  const parts = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0").filter((p) => p !== "");
  for (let i = 0; i < parts.length; i++) { dirty.push(parts[i]); if (/^[RC]/.test(parts[i])) i++; }
  if (head !== sha) reasons.push(`HEAD is ${head}, not ${sha}`);
  if (dirty.length > 0) reasons.push(`tree is dirty: ${dirty.slice(0, 10).join(", ")}${dirty.length > 10 ? ` (+${dirty.length - 10})` : ""}`);
} catch (e) {
  reasons.push(`cannot read the worktree ${cwd}: ${String(e?.stderr || e?.message || e).trim().slice(0, 300)}`);
}
const startedMs = Date.now();
const startedAt = new Date(startedMs).toISOString();
const diagnoseAt = startedMs + thresholdMs;
put(here("preflight.json"), JSON.stringify({ head, dirty: dirty.slice(0, 200), reasons, startedAt, diagnoseAt }));
if (reasons.length > 0) {
  put(here("exit.json"), JSON.stringify({ precondition: true, code: null, signal: null, timedOut: false, endedAt: new Date().toISOString() }));
  process.exit(0);
}

const out = openSync(logPath, "w");
// The child waits for one line on its stdin pipe, so its process group is on disk before the command runs. If this
// supervisor dies first, the pipe closes and the child exits without running anything.
const gate = 'read -r _ || exit 125; exec /bin/bash -o pipefail -c "$VAS_CMD" < /dev/null';
const child = spawn("/bin/bash", ["-c", gate], { cwd, env: process.env, stdio: ["pipe", out, out], detached: true });
const pgid = child.pid;
put(here("pgid"), String(pgid));
child.stdin.end("go\n");

const kill = (sig) => { try { process.kill(-pgid, sig); } catch {} };
const minutes = (ms) => Math.round(ms / 6_000) / 10;

// ps prints CPU time as [[dd-]hh:]mm:ss[.cc].
const cpuSecondsOf = (t) => {
  const [days, rest] = t.includes("-") ? t.split("-") : ["0", t];
  return Number(days) * 86_400 + rest.split(":").reduce((acc, part) => acc * 60 + Number(part), 0);
};
const groupStats = () => {
  const out = execFileSync("/bin/ps", ["-A", "-o", "pgid=,time="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  let processes = 0, cpu = 0;
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (!m || Number(m[1]) !== pgid) continue;
    processes++;
    const c = cpuSecondsOf(m[2]);
    if (Number.isFinite(c)) cpu += c;
  }
  return { processes, cpuSeconds: Math.round(cpu * 100) / 100 };
};

let progress = null;
let nextSampleAt = diagnoseAt;
const sample = () => {
  const now = Date.now();
  let logBytes = null, stats = null;
  try { logBytes = fstatSync(out).size; } catch {}
  try { stats = groupStats(); } catch {}
  const prev = progress;
  const moved = prev === null || logBytes !== prev.logBytes || stats?.cpuSeconds !== prev.cpuSeconds || stats?.processes !== prev.processes;
  const lastActivityMs = moved ? now : prev.lastActivityMs;
  const quietMs = now - lastActivityMs;
  progress = {
    thresholdMinutes: minutes(thresholdMs),
    overThreshold: true,
    elapsedMinutes: minutes(now - startedMs),
    samples: (prev?.samples ?? 0) + 1,
    sampledAt: new Date(now).toISOString(),
    logBytes,
    cpuSeconds: stats?.cpuSeconds ?? null,
    processes: stats?.processes ?? null,
    lastActivityMs,
    lastActivityAt: new Date(lastActivityMs).toISOString(),
    state: moved ? "progressing" : "quiet",
    quietMinutes: minutes(quietMs),
    longestQuietMinutes: Math.max(prev?.longestQuietMinutes ?? 0, minutes(quietMs)),
  };
  put(here("progress.json"), JSON.stringify(progress));
};

let leftoverKillAt = null; // TERM sent to leftovers, KILL due at this time
let leftoversStopped = false;
let shellEndedAt = null;
// Runs every second: a diagnostic sample when one is due, and stopping leftovers once the shell has been gone for
// LEFTOVER_MS. Nothing here acts on the check itself while its shell runs.
const tick = setInterval(() => {
  const now = Date.now();
  if (now >= nextSampleAt && groupAlive(pgid)) {
    sample();
    nextSampleAt = now + SAMPLE_MS;
  }
  if (shellEndedAt === null || !groupAlive(pgid)) return;
  if (leftoverKillAt === null && now - shellEndedAt >= LEFTOVER_MS) {
    leftoversStopped = true;
    leftoverKillAt = now + GRACE_MS;
    put(here("kill-at"), String(leftoverKillAt));
    kill("SIGTERM");
    put(here("term-sent"), String(now));
  }
  if (leftoverKillAt !== null && now >= leftoverKillAt) kill("SIGKILL");
}, 1000);

let shellExit = null;
const publish = () => {
  clearInterval(tick);
  // HEAD and cleanliness after the run, read before the lock is released so the next check cannot change them first.
  let headAfter = null, dirtyAfter = null;
  try {
    headAfter = git(["rev-parse", "HEAD"]).trim();
    dirtyAfter = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0").filter((p) => p !== "").length;
  } catch {}
  const end = shellEndedAt ?? Date.now();
  let final = null;
  if (progress !== null || end > diagnoseAt) {
    const { lastActivityMs: _drop, ...last } = progress ?? { thresholdMinutes: minutes(thresholdMs), samples: 0, sampledAt: null, logBytes: null, cpuSeconds: null, processes: null, lastActivityAt: null, state: "progressing", quietMinutes: 0, longestQuietMinutes: 0 };
    final = { ...last, overThreshold: true, elapsedMinutes: minutes(end - startedMs) };
  }
  put(here("exit.json"), JSON.stringify({ code: shellExit.code, signal: shellExit.signal, timedOut: false, headAfter, cleanAfter: dirtyAfter === null ? null : dirtyAfter === 0, endedAt: new Date().toISOString(), progress: final, leftoversStopped }));
  process.exit(0);
};
const finish = (code, signal) => {
  shellExit = { code, signal };
  shellEndedAt = Date.now();
  if (!groupAlive(pgid)) return publish();
  const wait = setInterval(() => {
    if (!groupAlive(pgid)) { clearInterval(wait); publish(); }
  }, 250);
};
child.on("error", (e) => {
  writeFileSync(here("spawn-error"), String(e?.message ?? e));
  finish(null, null);
});
child.on("exit", (code, signal) => finish(code, signal));
