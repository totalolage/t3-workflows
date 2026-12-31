import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, join, matchesGlob, resolve } from "node:path";

const root = resolve("../.."), suite = basename(process.cwd());
const task = JSON.parse(readFileSync("turbo.json", "utf8")).tasks.test;
const inputs = task.inputs.map(path => path.replace(/^\$TURBO_ROOT\$\//, ""));
const folder = mkdtempSync(join(tmpdir(), "suite-reads-"));
const log = join(folder, "reads");
const preload = "--import=" + new URL("record.mjs", import.meta.url);
const env = {
  ...process.env, SUITE_ROOT: root, SUITE_READS: log, SUITE_ID: "root", SUITE_IMPORT: preload,
  NODE_OPTIONS: process.env.NODE_OPTIONS === undefined ? preload : process.env.NODE_OPTIONS + " " + preload,
  PYTHONPATH: [import.meta.dirname, process.env.PYTHONPATH].filter(Boolean).join(":"),
};
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function completedReads() {
  const deadline = performance.now() + 200;
  for (;;) {
    if (!existsSync(log)) throw Error("Incomplete suite read trace");
    const trace = readFileSync(log);
    if (trace.length && trace.at(-1) !== 0) throw Error("Incomplete suite read trace");
    const reads = new Set(trace.toString().split("\0"));
    const ready = new Set();
    let running;
    for (const entry of reads) {
      if (!entry.startsWith("@ready ")) continue;
      const [, id, pid] = entry.split(" ");
      ready.add(id);
      // A reaped child's PID may already belong to another process in a long suite.
      if (!reads.has("@done " + id) && !reads.has("@signal " + id) && alive(Number(pid))) running = pid;
    }
    if (running) {
      if (performance.now() >= deadline) throw Error(`${suite} left recorded process ${running} still running. Wait for it before the suite ends.`);
      await delay(20);
      continue;
    }
    // A child could have appended reads between the snapshot and the liveness check.
    if (statSync(log).size !== trace.length) continue;
    reads.add("@launch root");
    for (const entry of reads) {
      if (!entry.startsWith("@launch ")) continue;
      const id = entry.slice(8);
      if (!ready.has(id) && !reads.has("@signal " + id) && !reads.has("@failed " + id)) {
        throw Error("Missing suite read recorder for launch " + id);
      }
    }
    return reads;
  }
}

try {
  writeFileSync(log, "");
  const result = spawnSync(process.argv[2], { shell: true, cwd: root, stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  if (result.status !== null) process.exitCode = result.status;
  if (result.status === 0) {
    const reads = await completedReads();
    if (env.T3WF_READ_LOGS) copyFileSync(log, join(env.T3WF_READ_LOGS, suite));
    for (const entry of reads) {
      if (entry === "@worker") throw Error("Suite read recording does not support worker threads");
      if (!entry.startsWith("/") && !entry.startsWith("@untraced ")) continue;
      const path = entry.startsWith("/") ? entry.slice(1) : entry;
      if (entry.startsWith("@untraced ")) {
        if (!inputs.some(glob => glob === "**" || glob.endsWith("/**") || glob === "*.mjs")) {
          console.error(`${suite} launched ${path.slice(10)} without recording. Declare its input directories in suites.json and run ./test.sh --generate.`);
          process.exitCode = 1;
        }
        continue;
      }
      if (path === "." || /^(?:\.git|\.turbo|node_modules|\.test\/(?:home|reads))(?:\/|$)/.test(path) || path.includes("__pycache__/")) continue;
      const listing = path.endsWith("/**");
      if (inputs.some(glob => glob === path || glob === "**" ||
        (glob.endsWith("/**") && (path === glob.slice(0, -3) || path.startsWith(glob.slice(0, -2)))) ||
        (!listing && matchesGlob(path, glob)))) continue;
      console.error(`${suite} read undeclared input ${path}. Add it to extraInputs["${suite}"] in suites.json and run ./test.sh --generate.`);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
